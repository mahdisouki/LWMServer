const axios = require('axios');
const ThreadClassification = require('../models/ThreadClassification');
const {
  getSuggestReplyThreadContext,
  getLatestMessageIdInThread,
} = require('./gmailService');
const { classifyAndStoreThread } = require('./emailClassifierService');
const { detectItemsFromGmailMessage } = require('./detectionAiService');
const {
  getKnownItemNames,
  recordSuggestedItems,
  normalizeQuoteItems,
  enrichDetectionPricesFromCatalogue,
} = require('./threadQuoteItemsService');
const { runPythonHigh, runPythonLow, runUrgent } = require('./pythonPriorityQueue');

const PYTHON_SERVER = (
  process.env.PYTHON_SERVER || 'http://localhost:8001'
).replace(/\/$/, '');

const SUGGEST_REPLY_URL = `${PYTHON_SERVER}/suggest_reply`;

// Longer than Python's own 120 s limit for the model. Giving up earlier does not stop
// Python: it keeps the model busy while the queue already sends it the next request.
const SUGGEST_REPLY_TIMEOUT_MS =
  Number(process.env.SUGGEST_REPLY_TIMEOUT_MS) || 150000;

/** Trailing vision note Node used to append — vision belongs in detectedItems. */
const PHOTO_NOTE_RE = /\s*\d+\s+photos?\s+have\s+been\s+sent\.?\s*$/i;

/**
 * Cut from email sign-off onward (name, title, LLP, formerly…).
 * Prefer dedicated closings; bare Thanks/Cheers/Regards only as their own line.
 */
const SIGN_OFF_RE =
  /(?:^|\n)[ \t]*(?:kind\s+regards|best\s+regards|warm\s+regards|kind\s+rgds|many\s+thanks|thanks\s+and\s+regards|yours\s+sincerely|yours\s+faithfully|regards|cheers|thanks)\s*[,.!]?\s*(?:\n|$)/i;

const LEGAL_FOOTER_RE =
  /(?:^|\n)[ \t]*(?:this email and any attachments are confidential|unless otherwise expressly stated|the information contained in this (?:message|email)|please avoid printing me|confidential(?:ity)? notice|this message is intended only for)/i;

const SEPARATOR_FOOTER_RE = /(?:^|\n)[ \t]*[–—\-_]{5,}[ \t]*(?:\n|$)/;

function stripSuggestReplyNoise(contentMain) {
  let text = String(contentMain || '');

  text = text.replace(PHOTO_NOTE_RE, '');

  const signOffAt = text.search(SIGN_OFF_RE);
  if (signOffAt >= 0) {
    text = text.slice(0, signOffAt);
  }

  const legalAt = text.search(LEGAL_FOOTER_RE);
  if (legalAt >= 0) {
    text = text.slice(0, legalAt);
  }

  const sepAt = text.search(SEPARATOR_FOOTER_RE);
  if (sepAt >= 0) {
    text = text.slice(0, sepAt);
  }

  return text.replace(/\n{3,}/g, '\n\n').trim();
}

/** Body text for Python: main content only (no photo note / signature / legal). */
function buildContentMainForSuggest(contentMain, _photoCount) {
  return stripSuggestReplyNoise(contentMain);
}

async function callPythonSuggestReply(pythonPayload, fallbackCategory, messageContext) {
  // High priority on shared Python gate (ahead of classify).
  const queuedAt = Date.now();
  let startedAt = queuedAt;
  const res = await runPythonHigh(() => {
    startedAt = Date.now();
    return axios.post(SUGGEST_REPLY_URL, pythonPayload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: SUGGEST_REPLY_TIMEOUT_MS,
    });
  });
  console.log(
    `[Suggest Reply] queue ${startedAt - queuedAt} ms, python ${Date.now() - startedAt} ms`
  );

  // Raw Python engine body — before any Node normalize / merge.
  console.log(
    '[Suggest Reply] Python engine raw response:',
    JSON.stringify(res.data, null, 2)
  );

  const data = res.data || {};
  const category = data.category ?? fallbackCategory;
  const threadId = data.threadId || pythonPayload.message?.threadId;
  const messageId = data.messageId || pythonPayload.message?.messageId;
  const from = messageContext?.from || null;

  // Quote items-only: return only pricing/item fields (no reply drafts).
  if (category === 'quote') {
    return {
      category,
      phase: data.phase ?? null,
      reason: data.reason ?? null,
      draft_source: data.draft_source ?? null,
      items: Array.isArray(data.items) ? data.items : [],
      collection_side: data.collection_side ?? null,
      needs_dismantling: Boolean(data.needs_dismantling),
      extraction_method: data.extraction_method ?? null,
      withdrawn_items: data.withdrawn_items || [],
      unmatched_items: Array.isArray(data.unmatched_items)
        ? data.unmatched_items
        : [],
      llm_error: data.llm_error ?? null,
      threadId,
      messageId,
      from,
    };
  }

  const suggestedReplies = Array.isArray(data.suggested_replies)
    ? data.suggested_replies.filter((x) => typeof x === 'string' && x.trim())
    : [];

  return {
    category,
    phase: data.phase ?? null,
    missing_slots: Array.isArray(data.missing_slots) ? data.missing_slots : [],
    suggested_replies: suggestedReplies,
    suggested_price_gbp:
      typeof data.suggested_price_gbp === 'number'
        ? data.suggested_price_gbp
        : null,
    price_type: data.price_type ?? null,
    reason: data.reason ?? null,
    draft_source: data.draft_source ?? null,
    customer_name: data.customer_name ?? null,
    order_ref: data.order_ref ?? null,
    is_service_failure:
      typeof data.is_service_failure === 'boolean'
        ? data.is_service_failure
        : null,
    is_follow_up:
      typeof data.is_follow_up === 'boolean' ? data.is_follow_up : null,
    language: data.language ?? null,
    threadId,
    messageId,
    from,
  };
}

async function getCategoryForThread(adminId, threadId, { classifyIfMissing }) {
  const classification = await ThreadClassification.findOne({
    threadId,
    status: 'done',
  }).lean();
  if (classification?.aiCategory) return classification.aiCategory;
  if (!classifyIfMissing) return 'other';

  // A quote sent as "other" would get no items and prices, so this one cannot wait.
  try {
    const stored = await classifyAndStoreThread(adminId, threadId, {
      urgent: true,
    });
    return stored?.aiCategory || 'other';
  } catch (err) {
    console.warn(
      `[Suggest Reply] classification failed for thread ${threadId}, using "other":`,
      err.message
    );
    return 'other';
  }
}

const OUTBOUND_FROM_LABEL = 'LWM / Support';

function formatFromForSuggestReply(fromHeader, fromAddress, direction) {
  const email = (fromAddress || extractEmailAddressFromHeader(fromHeader) || '')
    .trim()
    .toLowerCase();

  if (direction === 'outbound') {
    return email ? `${OUTBOUND_FROM_LABEL} (${email})` : OUTBOUND_FROM_LABEL;
  }

  const header = String(fromHeader || '').trim();
  if (header) return header;
  return email;
}

function detectQuotationForm(subject, contentMain) {
  const text = `${subject || ''} ${contentMain || ''}`.toLowerCase();
  return (
    text.includes('new quotation request') ||
    (text.includes('quotation request') && text.includes('first name:'))
  );
}

function normalizeToForSuggest(toHeader) {
  const raw = String(toHeader || '').trim();
  return raw || null;
}

function buildThreadHistoryForPython(threadHistory, targetPhotoCount = null) {
  if (!Array.isArray(threadHistory) || !threadHistory.length) return [];

  return threadHistory.map((row, index) => {
    const isTarget = index === threadHistory.length - 1;
    const photoCount =
      isTarget && targetPhotoCount != null ? targetPhotoCount : row.photoCount;
    return {
      direction: row.direction,
      from: formatFromForSuggestReply(
        row.fromHeader,
        row.from_address,
        row.direction
      ),
      subject: row.subject || '',
      contentMain: buildContentMainForSuggest(row.contentMain, photoCount),
      sent_at: row.internalDate || null,
    };
  });
}

function buildPythonSuggestPayload({
  threadId,
  messageId,
  target,
  threadHistory,
  category,
  businessEmail,
  detectedItems = [],
}) {
  const fromAddress = extractEmailAddressFromHeader(target.from);
  const direction = isOutboundFromAddress(fromAddress, businessEmail)
    ? 'outbound'
    : 'inbound';
  const fromDisplay = formatFromForSuggestReply(
    target.from,
    fromAddress,
    direction
  );

  const contentMain = buildContentMainForSuggest(
    target.contentMain,
    target.photoCount
  );

  return {
    message: {
      id: target.id,
      messageId: target.id,
      threadId,
      from: fromDisplay,
      to: normalizeToForSuggest(target.to),
      subject: target.subject || '',
      contentMain,
      direction,
      is_quotation_form: detectQuotationForm(target.subject, contentMain),
      aiCategory: category,
    },
    thread: buildThreadHistoryForPython(threadHistory, target.photoCount),
    detectedItems,
  };
}

function extractEmailAddressFromHeader(fromHeader) {
  if (!fromHeader) return '';
  const m = String(fromHeader).match(/<([^>]+)>/);
  if (m) return m[1].trim().toLowerCase();
  if (/@/.test(fromHeader)) return String(fromHeader).trim().toLowerCase();
  return '';
}

function isOutboundFromAddress(fromAddress, businessEmail) {
  const addr = (fromAddress || '').toLowerCase().trim();
  if (!addr) return false;
  if (businessEmail && addr === businessEmail) return true;
  const domain = addr.split('@')[1] || '';
  return domain.includes('londonwaste');
}

async function buildSuggestReplyPythonPayloadForThread(
  adminId,
  threadId,
  messageId,
  { classifyIfMissing = false, photoMessageIds = [messageId] } = {}
) {
  const ctx = await getSuggestReplyThreadContext(adminId, threadId, messageId);
  const category = await getCategoryForThread(adminId, ctx.threadId, {
    classifyIfMissing,
  });

  const photoMessages = (ctx.messagesThroughTarget || []).filter((m) =>
    photoMessageIds.includes(m.id)
  );

  const detectedItems = [];
  const visionItems = [];
  let detectionImageCount = Number(ctx.target?.photoCount) || 0;

  for (const message of photoMessages) {
    const detection = await detectItemsFromGmailMessage(adminId, message);
    // Slim shape for Python (name/count only).
    detectedItems.push(
      ...(detection.items?.length
        ? detection.items
        : (detection.labels || []).map((name) => ({ name, count: 1 })))
    );
    visionItems.push(
      ...(Array.isArray(detection.visionItems) ? detection.visionItems : [])
    );
    detectionImageCount = Math.max(
      detectionImageCount,
      Number(detection.imageCount) || 0
    );
  }

  const payload = buildPythonSuggestPayload({
    ...ctx,
    target: {
      ...ctx.target,
      photoCount: detectionImageCount,
    },
    category,
    businessEmail: ctx.businessEmail,
    detectedItems,
  });

  return {
    payload,
    ctx,
    category,
    detectedItems,
    visionItems,
  };
}

function tagPythonItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    if (item?.source === 'detection_ai') {
      return {
        ...item,
        source: 'detection_ai',
        imageUrl: item.imageUrl || null,
      };
    }
    const typeFromLegacySource =
      item?.source === 'standard' || item?.source === 'custom'
        ? item.source
        : null;
    return {
      ...item,
      type: item?.type || typeFromLegacySource || null,
      source: 'python',
      imageUrl: null,
    };
  });
}

/**
 * One deduped list for the front: python rows + detection_ai rows (with imageUrl).
 * Persistence uses the same merged set.
 */
async function mergeItemsForClient(pythonItems, visionItems) {
  const merged = normalizeQuoteItems([
    ...tagPythonItems(pythonItems),
    ...(Array.isArray(visionItems) ? visionItems : []),
  ]);
  return enrichDetectionPricesFromCatalogue(merged);
}

async function suggestReplyForTargetMessage(adminId, threadId, messageId) {
  const startedAt = Date.now();
  const { payload, ctx, category, visionItems } =
    await buildSuggestReplyPythonPayloadForThread(adminId, threadId, messageId, {
      classifyIfMissing: true,
    });
  console.log(`[Suggest Reply] gmail + category + photos ${Date.now() - startedAt} ms`);

  if (category === 'quote') payload.knownItems = await getKnownItemNames(ctx.threadId);

  const suggestion = await callPythonSuggestReply(payload, category, {
    from: payload.message.from,
    threadId: ctx.threadId,
    id: ctx.messageId,
  });

  const resolvedCategory = suggestion.category || category;

  // Quote: fill an empty list, else return the staff list with the customer's changes beside it.
  if (resolvedCategory === 'quote') {
    const pythonItems = Array.isArray(suggestion.items) ? suggestion.items : [];
    let items = await mergeItemsForClient(pythonItems, visionItems);
    let quoteChanges = [];
    let listFilled = false;
    try {
      const saved = await recordSuggestedItems(ctx.threadId, {
        messageId: ctx.messageId,
        messageAt: newestMessageAt(ctx),
        items: [...tagPythonItems(pythonItems), ...visionItems],
        incomplete: Boolean(suggestion.llm_error),
        withdrawn: suggestion.withdrawn_items,
      });
      if (saved?.quoteItems) {
        items = saved.quoteItems;
        quoteChanges = saved.quoteChanges;
        listFilled = saved.listFilled;
      }
    } catch (err) {
      console.warn(
        `[Suggest Reply] Failed to persist quote items for thread ${ctx.threadId}:`,
        err.message
      );
    }

    return {
      ...suggestion,
      items,
      quoteChanges,
      listFilled,
      inReplyToMessageId: ctx.messageId,
    };
  }

  return {
    ...suggestion,
    inReplyToMessageId: ctx.messageId,
    suggestReplyContext: payload.thread,
    detectedItems: visionItems,
  };
}

function isCustomerMessage(message) {
  const address = extractEmailAddressFromHeader(message.from);
  return Boolean(address) && !isOutboundFromAddress(address);
}

/** Date of the newest email in the conversation sent to Python. */
function newestMessageAt(ctx) {
  return Number(ctx.threadHistory?.at(-1)?.internalDate) || 0;
}

/**
 * Background check of a whole quote thread. Python and the queue let staff requests go
 * first. `photoMessageIds`: new emails whose photos were not looked at yet.
 */
async function checkQuoteThread(adminId, threadId, photoMessageIds) {
  const messageId = await getLatestMessageIdInThread(adminId, threadId);
  const { payload, ctx, visionItems } =
    await buildSuggestReplyPythonPayloadForThread(adminId, threadId, messageId, {
      photoMessageIds,
    });
  payload.knownItems = await getKnownItemNames(ctx.threadId);
  const { data } = await runPythonLow((signal) =>
    axios.post(
      SUGGEST_REPLY_URL,
      { ...payload, background: true },
      { signal, timeout: SUGGEST_REPLY_TIMEOUT_MS }
    )
  );
  if (!Array.isArray(data?.items)) {
    throw new Error(`no item list in the answer (category ${data?.category})`);
  }
  return recordSuggestedItems(ctx.threadId, {
    messageAt: newestMessageAt(ctx),
    items: [...tagPythonItems(data.items), ...visionItems],
    incomplete: Boolean(data.llm_error),
    withdrawn: data.withdrawn_items || [],
  });
}

/** Uses messageId when provided; otherwise newest message in thread. */
async function suggestReplyForThread(adminId, threadId, messageId) {
  const targetMessageId =
    messageId || (await getLatestMessageIdInThread(adminId, threadId));
  return runUrgent(() =>
    suggestReplyForTargetMessage(adminId, threadId, targetMessageId)
  );
}

/** Suggest reply for a specific message + all prior messages in thread. */
async function suggestReplyForMessage(adminId, threadId, messageId) {
  if (!messageId) {
    const err = new Error('messageId is required');
    err.status = 400;
    throw err;
  }
  return runUrgent(() =>
    suggestReplyForTargetMessage(adminId, threadId, messageId)
  );
}

module.exports = {
  suggestReplyForThread,
  suggestReplyForMessage,
  checkQuoteThread,
  isCustomerMessage,
  buildSuggestReplyPythonPayloadForThread,
};

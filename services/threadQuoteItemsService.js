const ThreadClassification = require('../models/ThreadClassification');
const StandardItem = require('../models/StandardItem');
const { createQuoteItemChanges } = require('./quoteItemChanges');

function optionalTrimmedString(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s ? s : null;
}

function optionalNumber(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function resolveSource(item) {
  if (item?.source === 'detection_ai') return 'detection_ai';
  if (item?.source === 'standard' || item?.source === 'custom') return 'python';
  if (item?.source === 'python') return 'python';
  return 'python';
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLookupName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/matress/g, 'mattress')
    .replace(/\s+/g, ' ');
}

const ITEM_POSITIONS = ['Outside', 'Inside', 'InsideWithDismantling'];

/**
 * `position` is only kept together with `base_price`: without it, `price` may already
 * include the position fee and the client would add the fee a second time.
 */
function savedPositionFields(item) {
  const basePrice = optionalNumber(item?.base_price);
  if (basePrice == null) return {};
  return {
    base_price: basePrice,
    position: ITEM_POSITIONS.includes(item.position)
      ? item.position
      : 'Outside',
  };
}

/** Copy pricing from python/catalogue onto detection when missing. */
function mergePricingOntoDetection(detection, from) {
  if (!detection || !from) return detection;
  // Pricing saved from the UI wins over a fresh detection.
  if (
    optionalNumber(from.base_price) != null &&
    optionalNumber(detection.base_price) == null
  ) {
    return slimDetectionItem({
      ...detection,
      price: from.price,
      final_price: from.final_price,
      inside: from.inside,
      inside_with_dismantling: from.inside_with_dismantling,
      ...savedPositionFields(from),
    });
  }
  const merged = {
    ...detection,
    quantity: Number(detection.quantity) || Number(from.quantity) || 1,
    type:
      optionalTrimmedString(detection.type) || optionalTrimmedString(from.type),
  };
  const price = optionalNumber(detection.price) ?? optionalNumber(from.price);
  const finalPrice =
    optionalNumber(detection.final_price) ??
    optionalNumber(from.final_price) ??
    optionalNumber(from.price);
  const inside =
    optionalNumber(detection.inside) ?? optionalNumber(from.inside);
  const insideWith =
    optionalNumber(detection.inside_with_dismantling) ??
    optionalNumber(from.inside_with_dismantling);

  if (price != null) merged.price = price;
  else delete merged.price;
  if (finalPrice != null) merged.final_price = finalPrice;
  else delete merged.final_price;
  if (inside != null) merged.inside = inside;
  else delete merged.inside;
  if (insideWith != null) merged.inside_with_dismantling = insideWith;
  else delete merged.inside_with_dismantling;
  if (!merged.type) delete merged.type;

  return slimDetectionItem(merged);
}

/** Detection rows only keep useful fields (no status/item_id/nulls). */
function slimDetectionItem(item) {
  const out = {
    item_name: item.item_name,
    phrase: item.phrase || item.item_name,
    quantity: Number(item.quantity) || 1,
    source: 'detection_ai',
    type: 'standard',
    imageUrl: item.imageUrl || null,
  };
  if (optionalNumber(item.price) != null)
    out.price = optionalNumber(item.price);
  if (optionalNumber(item.final_price) != null) {
    out.final_price = optionalNumber(item.final_price);
  } else if (out.price != null) {
    out.final_price = out.price;
  }
  if (optionalNumber(item.inside) != null)
    out.inside = optionalNumber(item.inside);
  if (optionalNumber(item.inside_with_dismantling) != null) {
    out.inside_with_dismantling = optionalNumber(item.inside_with_dismantling);
  }
  Object.assign(out, savedPositionFields(item));
  return out;
}

function normalizeQuoteItem(item) {
  if (!item || typeof item !== 'object') return null;

  const itemName = optionalTrimmedString(item.item_name);
  const phrase = optionalTrimmedString(item.phrase) || itemName || '';
  const quantity =
    typeof item.quantity === 'number'
      ? item.quantity
      : Number(item.quantity) || 0;

  const legacyType =
    item.source === 'standard' || item.source === 'custom' ? item.source : null;

  const source = resolveSource(item);

  if (!itemName && !phrase) return null;

  if (source === 'detection_ai') {
    return slimDetectionItem({
      item_name: itemName || phrase,
      phrase,
      quantity,
      price: item.price,
      final_price: item.final_price,
      inside: item.inside,
      inside_with_dismantling: item.inside_with_dismantling,
      base_price: item.base_price,
      position: item.position,
      type: optionalTrimmedString(item.type) || legacyType,
      imageUrl: item.imageUrl,
    });
  }

  return {
    item_name: itemName || phrase || '',
    phrase,
    quantity,
    price: optionalNumber(item.price) ?? optionalNumber(item.final_price),
    final_price: optionalNumber(item.final_price) ?? optionalNumber(item.price),
    inside: optionalNumber(item.inside),
    inside_with_dismantling: optionalNumber(item.inside_with_dismantling),
    ...savedPositionFields(item),
    type: optionalTrimmedString(item.type) || legacyType,
    source: 'python',
    imageUrl: null,
  };
}

/** Unique by item name (case-insensitive). Detection wins over python. */
function itemMatchKey(item) {
  const name = (
    optionalTrimmedString(item?.item_name) ||
    optionalTrimmedString(item?.phrase) ||
    ''
  ).toLowerCase();
  if (!name) return null;
  return `name:${name}`;
}

/**
 * Collapse into a set by name.
 * Same name → keep detection_ai (with imageUrl) and take price fields from python.
 */
function dedupeQuoteItems(items) {
  if (!Array.isArray(items)) return [];
  const byKey = new Map();

  for (const raw of items) {
    const item = normalizeQuoteItem(raw);
    if (!item) continue;
    const key = itemMatchKey(item);
    if (!key) continue;

    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, item);
      continue;
    }

    if (item.source === 'detection_ai') {
      if (existing.source !== 'detection_ai') {
        byKey.set(key, mergePricingOntoDetection(item, existing));
        continue;
      }
      existing.quantity =
        (Number(existing.quantity) || 0) + (Number(item.quantity) || 0);
      if (!existing.imageUrl && item.imageUrl) {
        existing.imageUrl = item.imageUrl;
      }
      continue;
    }

    if (existing.source === 'detection_ai') {
      byKey.set(key, mergePricingOntoDetection(existing, item));
      continue;
    }
  }

  return [...byKey.values()];
}

function normalizeQuoteItems(items) {
  if (!Array.isArray(items)) return [];
  return dedupeQuoteItems(items);
}

/**
 * Fill missing detection prices from StandardItem catalogue (name match).
 */
async function enrichDetectionPricesFromCatalogue(items) {
  if (!Array.isArray(items) || !items.length) return items;

  const needsPrice = items.filter(
    (item) =>
      item?.source === 'detection_ai' && optionalNumber(item.price) == null,
  );
  if (!needsPrice.length) return items.map(formatItemForClient);

  const names = [
    ...new Set(
      needsPrice
        .map((item) => optionalTrimmedString(item.item_name) || item.phrase)
        .filter(Boolean),
    ),
  ];

  const orClauses = [];
  for (const name of names) {
    const fixed = normalizeLookupName(name);
    orClauses.push({ itemName: new RegExp(`^${escapeRegex(name)}$`, 'i') });
    if (fixed !== name.toLowerCase()) {
      orClauses.push({
        itemName: new RegExp(`^${escapeRegex(fixed)}$`, 'i'),
      });
    }
  }

  const byNormalizedName = new Map();
  if (orClauses.length) {
    const catalogue = await StandardItem.find({
      isHidden: { $ne: true },
      $or: orClauses,
    })
      .select('itemName price insidePrice insideWithDismantlingPrice')
      .lean();

    for (const row of catalogue) {
      byNormalizedName.set(normalizeLookupName(row.itemName), row);
    }
  }

  return items.map((item) => {
    if (item?.source !== 'detection_ai') return formatItemForClient(item);
    if (optionalNumber(item.price) != null) return slimDetectionItem(item);

    const hit = byNormalizedName.get(normalizeLookupName(item.item_name));
    if (!hit) return slimDetectionItem(item);

    return slimDetectionItem({
      ...item,
      price: hit.price,
      final_price: hit.price,
      inside: hit.insidePrice,
      inside_with_dismantling: hit.insideWithDismantlingPrice,
      type: 'standard',
    });
  });
}

function formatItemForClient(item) {
  if (!item || typeof item !== 'object') return item;
  const source = resolveSource(item);
  if (source === 'detection_ai') {
    return slimDetectionItem({ ...item, source: 'detection_ai' });
  }
  const typeFromLegacySource =
    item.source === 'standard' || item.source === 'custom' ? item.source : null;
  return {
    item_name: item.item_name,
    phrase: item.phrase,
    quantity: item.quantity,
    price: item.price ?? null,
    final_price: item.final_price ?? null,
    inside: item.inside ?? null,
    inside_with_dismantling: item.inside_with_dismantling ?? null,
    ...savedPositionFields(item),
    type: item.type || typeFromLegacySource || null,
    source: 'python',
    imageUrl: null,
  };
}

function formatQuoteItemsResult(doc) {
  if (!doc) {
    return {
      threadId: null,
      quoteItems: [],
      quoteChanges: [],
      messageId: null,
      updatedAt: null,
    };
  }
  const plain = typeof doc.toObject === 'function' ? doc.toObject() : doc;
  const quoteItems = Array.isArray(plain.quoteItems) ? plain.quoteItems : [];
  return {
    threadId: plain.threadId,
    quoteItems: quoteItems.map(formatItemForClient),
    quoteChanges: changes
      .listChanges(plain.aiItems, quoteItems)
      .map((change) => ({ ...change, item: formatItemForClient(change.item) })),
    messageId: plain.messageId || null,
    updatedAt: plain.updatedAt || null,
  };
}

async function getQuoteItemsForThread(threadId) {
  const tid = String(threadId || '').trim();
  if (!tid) return formatQuoteItemsResult(null);
  const doc = await ThreadClassification.findOne({ threadId: tid })
    .select('threadId messageId quoteItems updatedAt +aiItems')
    .lean();
  if (!doc) return { ...formatQuoteItemsResult(null), threadId: tid };
  return formatQuoteItemsResult(doc);
}

/** Names of all items staff or the AI have for this thread. */
async function getKnownItemNames(threadId) {
  const doc = await ThreadClassification.findOne({ threadId: requireThreadId(threadId) })
    .select('quoteItems +aiItems')
    .lean();
  const items = [
    ...(doc?.quoteItems || []),
    ...(doc?.aiItems?.text || []),
    ...(doc?.aiItems?.photos || []),
  ];
  return [...new Set(items.map((item) => item.item_name).filter(Boolean))];
}

function requireThreadId(threadId) {
  const tid = String(threadId || '').trim();
  if (tid) return tid;
  const err = new Error('threadId is required');
  err.status = 400;
  throw err;
}

/**
 * Read, change and write one thread. Starts again when somebody else wrote in between, so
 * a staff save and a suggest-reply at the same moment cannot undo each other.
 */
async function updateThreadItems(tid, change) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const doc = await ThreadClassification.findOne({ threadId: tid })
      .select('threadId messageId quoteItems updatedAt +aiItems')
      .lean();
    const update = await change(doc || { threadId: tid, quoteItems: [] });
    let written;
    try {
      written = await ThreadClassification.findOneAndUpdate(
        { threadId: tid, updatedAt: doc?.updatedAt ?? null },
        { $set: update, $setOnInsert: { threadId: tid } },
        { new: true, upsert: !doc, setDefaultsOnInsert: true },
      ).lean();
    } catch (err) {
      if (err.code !== 11000) throw err; // created by somebody else in between
    }
    if (written) {
      return formatQuoteItemsResult({ ...doc, ...written, ...update });
    }
  }
  const err = new Error('The quote items are being changed by somebody else, please try again');
  err.status = 409;
  throw err;
}

/** Add the photo to items staff already have. Name, quantity and price stay as they are. */
function attachPhotos(quoteItems, photos) {
  const byKey = new Map(photos.map((photo) => [itemMatchKey(photo), photo]));
  return quoteItems.map((item) => {
    const imageUrl = byKey.get(itemMatchKey(item))?.imageUrl;
    if (!imageUrl || item.imageUrl || item.type === 'custom') return item;
    return { ...item, source: 'detection_ai', imageUrl };
  });
}

/**
 * After suggest-reply. Fills the list the first time; afterwards the staff list is never
 * changed and the differences are returned as `quoteChanges`.
 */
async function recordSuggestedItems(
  threadId,
  { messageId, messageAt, items, incomplete = false, withdrawn = [] },
) {
  const tid = requireThreadId(threadId);
  const incoming = await enrichDetectionPricesFromCatalogue(items);
  let listFilled = false;

  const result = await updateThreadItems(tid, (doc) => {
    let state = changes.readSuggestion(doc.aiItems, {
      items: incoming,
      messageAt,
      incomplete,
      withdrawn,
    });
    let quoteItems = doc.quoteItems || [];
    listFilled = !quoteItems.length && !state.reviewed.length;

    if (listFilled) {
      const wanted = changes.wantedItems(state);
      quoteItems = [...wanted.values()];
      state = changes.markReviewed(state, wanted.keys());
    } else {
      if (!doc.aiItems) state = changes.reviewExistingList(state, quoteItems);
      quoteItems = attachPhotos(quoteItems, state.photos);
    }
    return { quoteItems, aiItems: state, ...(messageId ? { messageId } : {}) };
  });
  return { ...result, listFilled };
}

/** Staff accept or ignore one proposed change. `to` is the quantity they saw. */
async function resolveQuoteItemChange(threadId, { key, to, action }) {
  const tid = requireThreadId(threadId);
  if (!key || !['accept', 'ignore'].includes(action)) {
    const err = new Error('key and action (accept or ignore) are required');
    err.status = 400;
    throw err;
  }
  return updateThreadItems(tid, (doc) => {
    const quoteItems = doc.quoteItems || [];
    const change = changes
      .listChanges(doc.aiItems, quoteItems)
      .find((c) => c.key === key && c.to === Number(to));
    if (!change) {
      const err = new Error('This change is out of date, please check the current ones');
      err.status = 409;
      err.current = formatQuoteItemsResult(doc);
      throw err;
    }
    return {
      quoteItems: action === 'accept' ? changes.applyChange(quoteItems, change) : quoteItems,
      aiItems: changes.markReviewed(doc.aiItems, [key]),
    };
  });
}

/** Same email for Gmail attachments (their attachment ids can change), else the same URL. */
function photoSourceKey(item) {
  const url = optionalTrimmedString(item?.imageUrl);
  if (!url) return null;
  return url.match(/gmail\/messages\/([^/]+)\/attachments\//)?.[1] ?? url;
}

function mergeNewQuoteItems(existingItems, incomingItems) {
  const existing = normalizeQuoteItems(existingItems);
  // Detecting the same photos again must not add their quantities a second time.
  const alreadyDetected = new Set(
    existing
      .filter((item) => item.source === 'detection_ai' && photoSourceKey(item))
      .map((item) => `${itemMatchKey(item)}|${photoSourceKey(item)}`),
  );
  const incoming = normalizeQuoteItems(incomingItems).filter(
    (item) =>
      item.source !== 'detection_ai' ||
      !alreadyDetected.has(`${itemMatchKey(item)}|${photoSourceKey(item)}`),
  );
  return normalizeQuoteItems([...existing, ...incoming]);
}

const changes = createQuoteItemChanges({
  itemMatchKey,
  normalizeQuoteItems,
  mergeNewQuoteItems,
});

/** Explicit UI save — replace quoteItems on the classification doc. */
async function saveQuoteItemsForThread(threadId, messageId, items) {
  const tid = requireThreadId(threadId);
  const quoteItems = await enrichDetectionPricesFromCatalogue(normalizeQuoteItems(items));
  return updateThreadItems(tid, (doc) => ({
    quoteItems,
    ...(doc.aiItems ? { aiItems: changes.markMatching(doc.aiItems, quoteItems) } : {}),
    ...(messageId ? { messageId } : {}),
  }));
}

module.exports = {
  getQuoteItemsForThread,
  getKnownItemNames,
  recordSuggestedItems,
  resolveQuoteItemChange,
  saveQuoteItemsForThread,
  mergeNewQuoteItems,
  normalizeQuoteItems,
  dedupeQuoteItems,
  formatItemForClient,
  enrichDetectionPricesFromCatalogue,
};

/**
 * In-memory cache of Gmail list-row metadata (headers, snippet, labels).
 *
 * Headers never change, but labels do (read, star, trash). Every lookup therefore
 * first asks Gmail for the changes since the previous lookup (history.list) and
 * applies them, so cached labels are never older than the request.
 */
const { mapWithConcurrency } = require('../utils/mapWithConcurrency');

const MAX_MESSAGES_PER_MAILBOX = 2000;
const FETCH_CONCURRENCY = 8;
const HISTORY_PAGE_SIZE = 500;
/** Past this backlog, starting again is cheaper than replaying the changes. */
const MAX_HISTORY_PAGES = 5;

/** adminId -> { historyId, entries, inflight, running, queued } */
const mailboxes = new Map();

function getMailbox(adminId) {
  const key = String(adminId);
  let mailbox = mailboxes.get(key);
  if (!mailbox) {
    mailbox = {
      historyId: null,
      entries: new Map(),
      inflight: new Map(),
      running: null,
      queued: null,
    };
    mailboxes.set(key, mailbox);
  }
  return mailbox;
}

function isNotFound(error) {
  return Number(error?.code || error?.response?.status) === 404;
}

async function fetchEntry(gmail, messageId) {
  const { data } = await gmail.users.messages.get({
    userId: 'me',
    id: messageId,
    format: 'metadata',
    metadataHeaders: ['From', 'To', 'Subject', 'Date', 'Cc'],
  });
  const headers = data.payload?.headers || [];
  const header = (name) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value || '';

  return {
    historyId: data.historyId,
    meta: {
      id: data.id,
      threadId: data.threadId,
      snippet: data.snippet || '',
      labelIds: data.labelIds || [],
      internalDate: data.internalDate != null ? String(data.internalDate) : '',
      from: header('from'),
      to: header('to'),
      cc: header('cc'),
      subject: header('subject') || '(no subject)',
      date: header('date'),
    },
  };
}

/** Uncached metadata for one message. */
async function getMessageListItemMetadata(gmail, messageId) {
  return (await fetchEntry(gmail, messageId)).meta;
}

/** A fetch started before a change may return old labels: do not store or share it. */
function discardInflight(mailbox, messageId) {
  const flight = mailbox.inflight.get(messageId);
  if (!flight) return;
  flight.discarded = true;
  mailbox.inflight.delete(messageId);
}

async function resetMailbox(mailbox, gmail) {
  const profile = await gmail.users.getProfile({ userId: 'me' });
  mailbox.entries.clear();
  for (const id of [...mailbox.inflight.keys()]) discardInflight(mailbox, id);
  mailbox.historyId = profile.data.historyId;
}

function sameLabels(a = [], b = []) {
  return a.length === b.length && a.every((label) => b.includes(label));
}

function applyHistoryRecord(mailbox, record) {
  const changes = [
    ...(record.messagesAdded || []),
    ...(record.labelsAdded || []),
    ...(record.labelsRemoved || []),
  ];
  for (const { message } of changes) {
    discardInflight(mailbox, message.id);
    const entry = mailbox.entries.get(message.id);
    if (!entry) continue;
    if (BigInt(record.id) > BigInt(entry.historyId || 0)) {
      entry.meta.labelIds = message.labelIds || [];
      entry.historyId = record.id;
    } else if (!sameLabels(entry.meta.labelIds, message.labelIds)) {
      // A message's historyId runs slightly ahead of its records, so either side
      // may be the newer one here: read the message again.
      mailbox.entries.delete(message.id);
    }
  }
  for (const { message } of record.messagesDeleted || []) {
    discardInflight(mailbox, message.id);
    mailbox.entries.delete(message.id);
  }
}

async function applyChangesSinceLastSync(mailbox, gmail) {
  if (!mailbox.historyId) return resetMailbox(mailbox, gmail);

  let pageToken;
  let latestHistoryId = mailbox.historyId;
  for (let page = 0; page < MAX_HISTORY_PAGES; page += 1) {
    let data;
    try {
      ({ data } = await gmail.users.history.list({
        userId: 'me',
        startHistoryId: mailbox.historyId,
        maxResults: HISTORY_PAGE_SIZE,
        pageToken,
      }));
    } catch (error) {
      // Gmail only keeps history for a limited time.
      if (isNotFound(error)) return resetMailbox(mailbox, gmail);
      throw error;
    }

    for (const record of data.history || [])
      applyHistoryRecord(mailbox, record);
    latestHistoryId = data.historyId || latestHistoryId;
    pageToken = data.nextPageToken;

    if (!pageToken) {
      // History ids only grow, so a lower one means another mailbox was connected.
      if (BigInt(latestHistoryId) < BigInt(mailbox.historyId)) {
        return resetMailbox(mailbox, gmail);
      }
      mailbox.historyId = latestHistoryId;
      return undefined;
    }
  }
  return resetMailbox(mailbox, gmail);
}

/**
 * Bring cached labels up to date. A sync that is already running may have missed
 * a change made just before this call, so callers wait for one that starts later;
 * all callers waiting at the same time share it.
 */
function syncMailbox(mailbox, gmail) {
  if (!mailbox.running) {
    mailbox.running = applyChangesSinceLastSync(mailbox, gmail).finally(() => {
      mailbox.running = null;
    });
    return mailbox.running;
  }
  if (!mailbox.queued) {
    const startNext = () => {
      mailbox.queued = null;
      return syncMailbox(mailbox, gmail);
    };
    mailbox.queued = mailbox.running.then(startNext, startNext);
  }
  return mailbox.queued;
}

function storeEntry(mailbox, entry) {
  mailbox.entries.delete(entry.meta.id);
  mailbox.entries.set(entry.meta.id, entry);
  if (mailbox.entries.size > MAX_MESSAGES_PER_MAILBOX) {
    mailbox.entries.delete(mailbox.entries.keys().next().value);
  }
}

function loadEntry(mailbox, gmail, messageId) {
  const cached = mailbox.entries.get(messageId);
  if (cached) {
    storeEntry(mailbox, cached); // most recently used goes last
    return cached;
  }

  const shared = mailbox.inflight.get(messageId);
  if (shared) return shared.promise;

  const flight = { discarded: false, promise: null };
  flight.promise = fetchEntry(gmail, messageId)
    .then((entry) => {
      if (!flight.discarded) storeEntry(mailbox, entry);
      return entry;
    })
    .finally(() => {
      if (mailbox.inflight.get(messageId) === flight) {
        mailbox.inflight.delete(messageId);
      }
    });
  mailbox.inflight.set(messageId, flight);
  return flight.promise;
}

/**
 * Metadata for several messages, in the given order.
 * `messageIds` may be a promise, so the id list and the change check run together.
 * `onError(error, id)` may return a replacement value; without it, errors propagate.
 */
async function getMessageMetas(adminId, gmail, messageIds, { onError } = {}) {
  const mailbox = getMailbox(adminId);
  const [ids] = await Promise.all([messageIds, syncMailbox(mailbox, gmail)]);

  return mapWithConcurrency(ids, FETCH_CONCURRENCY, async (id) => {
    try {
      const { meta } = await loadEntry(mailbox, gmail, id);
      return { ...meta, labelIds: [...meta.labelIds] };
    } catch (error) {
      if (!onError) throw error;
      return onError(error, id);
    }
  });
}

/** Call after changing messages in Gmail, so the next list reads them again. */
function forgetMessages(messageIds = []) {
  for (const mailbox of mailboxes.values()) {
    for (const id of messageIds) {
      discardInflight(mailbox, id);
      mailbox.entries.delete(id);
    }
  }
}

/** Same as forgetMessages, for every message of a thread. */
function forgetThread(threadId) {
  for (const mailbox of mailboxes.values()) {
    // The thread of a message still being fetched is unknown: discard them all.
    for (const id of [...mailbox.inflight.keys()]) discardInflight(mailbox, id);
    for (const [id, entry] of mailbox.entries) {
      if (entry.meta.threadId === threadId) mailbox.entries.delete(id);
    }
  }
}

module.exports = {
  getMessageListItemMetadata,
  getMessageMetas,
  forgetMessages,
  forgetThread,
};

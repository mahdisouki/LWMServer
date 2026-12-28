/**
 * Customer replies in a quote that already has a list are checked in the background.
 * Run with: node --test --test-force-exit tests/quoteCheck.test.js
 */
process.env.QUOTE_CHECK_RETRY_MS = '40';
const test = require('node:test');
const assert = require('node:assert/strict');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const copy = (x) => (x == null ? x : structuredClone(x));
const query = (value) => ({ select: () => query(value), lean: async () => copy(value) });
const fake = (id, exports) => {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};

let threads, jobs, calls, events, gmail, python, clock = 1;

fake('axios', {
  post: async (url, body, options = {}) => {
    const call = { path: new URL(url).pathname, body, aborted: false };
    calls.push(call);
    return new Promise((resolve, reject) => {
      options.signal?.addEventListener('abort', () => {
        call.aborted = true;
        reject(new Error('canceled'));
      });
      Promise.resolve(python(body)).then((data) => resolve({ data }), reject);
    });
  },
});
fake('../models/ThreadClassification', {
  findOne: ({ threadId }) => query(threads[threadId]),
  find: ({ threadId }) => query(threadId.$in.map((id) => threads[id]).filter(Boolean)),
  findOneAndUpdate: ({ threadId, updatedAt }, { $set }) => {
    if (threads[threadId].updatedAt !== updatedAt) return query(null);
    threads[threadId] = { ...threads[threadId], ...copy($set), updatedAt: ++clock };
    return query(threads[threadId]);
  },
});
const jobMatches = (job, q) =>
  (!q._id || job._id === q._id) &&
  (!q.threadId || job.threadId === q.threadId) &&
  (!q.status || job.status === q.status) &&
  (!q.nextAttemptAt || job.nextAttemptAt <= q.nextAttemptAt.$lte);
fake('../models/PendingQuoteCheck', {
  findOneAndUpdate: async (q, { $set, $setOnInsert, $addToSet }, options = {}) => {
    let job = jobs.find((j) => jobMatches(j, q));
    if (!job) {
      if (!options.upsert) return null;
      job = { _id: ++clock, messageIds: [], ...$setOnInsert };
      jobs.push(job);
    }
    Object.assign(job, $set);
    for (const id of $addToSet?.messageIds?.$each || []) {
      if (!job.messageIds.includes(id)) job.messageIds.push(id);
    }
    return copy(job);
  },
  updateOne: async (q, { $set }) => Object.assign(jobs.find((j) => jobMatches(j, q)) || {}, $set),
  updateMany: async (q, { $set }) => jobs.filter((j) => jobMatches(j, q)).forEach((j) => Object.assign(j, $set)),
  deleteOne: async (q) => {
    jobs = jobs.filter((j) => !jobMatches(j, q));
  },
  exists: async (q) => jobs.some((j) => jobMatches(j, q)),
});
fake('../models/StandardItem', { find: () => query([]) });
fake('../models/Admin', {});
fake('../services/gmailAuthHelper', {});
fake('../services/labelingService', {});
fake('../socket', {
  emitToAllOnlineAdmins: async (name, payload) => events.push([name, payload]),
});
fake('../services/detectionAiService', {
  detectItemsFromGmailMessage: async (_a, message) => ({ visionItems: message.photos || [] }),
});
fake('../services/gmailService', {
  getLatestMessageIdInThread: async () => {
    if (gmail.error) throw gmail.error;
    return gmail.messages.at(-1).id;
  },
  getSuggestReplyThreadContext: async (_a, threadId, messageId) => ({
    threadId,
    messageId,
    target: gmail.messages.at(-1),
    threadHistory: gmail.messages.map((m) => ({ ...m, fromHeader: m.from, internalDate: m.at })),
    messagesThroughTarget: gmail.messages,
  }),
});

const { enqueueQuoteChecks, startQuoteCheckWorker } = require('../services/quoteCheckWorker');
const { runUrgent } = require('../services/pythonPriorityQueue');

const item = (name, quantity = 1) => ({ item_name: name, phrase: name, quantity, price: 10 });
const photo = (name, email) => ({
  ...item(name), source: 'detection_ai', imageUrl: `/api/gmail/messages/${email}/attachments/a`,
});
const mail = (id, at, extra = {}) => ({
  id, at, threadId: 't1', from: 'Ann <ann@x.test>', subject: 'Quote', contentMain: id, ...extra,
});
const settle = async () => {
  for (let i = 0; i < 60 && jobs.some((j) => j.status !== 'failed'); i += 1) await sleep(10);
};
const seen = () => events.map(([name, p]) => [name, p.threadId, p.quoteChanges.map((c) => c.itemName)]);

test.beforeEach(() => {
  for (const name of ['log', 'warn', 'error']) {
    if (!console[name].mock) test.mock.method(console, name, () => {});
  }
  threads = {
    t1: { threadId: 't1', aiCategory: 'quote', status: 'done', quoteItems: [item('Sofa')], updatedAt: 1 },
  };
  jobs = [];
  calls = [];
  events = [];
  gmail = { messages: [mail('m1', 1), mail('m2', 2)] };
  python = () => ({ category: 'quote', items: [item('Sofa'), item('Rug')] });
});

test('a customer reply proposes the change and leaves the staff list alone', async () => {
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.deepEqual(threads.t1.quoteItems.map((i) => i.item_name), ['Sofa']);
  assert.deepEqual(seen(), [['gmail:quote-changes', 't1', ['Rug']]]);
  assert.equal(calls[0].body.background, true);
  assert.deepEqual(calls[0].body.thread.map((m) => m.contentMain), ['m1', 'm2']);
  assert.deepEqual(jobs, []);
});

test('only customer replies in quotes that already have a list are checked', async () => {
  threads.empty = { threadId: 'empty', aiCategory: 'quote', quoteItems: [] };
  threads.other = { threadId: 'other', aiCategory: 'complaint', quoteItems: [item('Sofa')] };
  await enqueueQuoteChecks('adm', [
    mail('a', 2, { from: 'LWM <hello@londonwastemanagement.com>' }),
    mail('b', 2, { threadId: 'empty' }),
    mail('c', 2, { threadId: 'other' }),
    mail('d', 2, { threadId: 'unknown' }),
  ]);
  assert.deepEqual(jobs, []);
});

test('a list emptied by staff is still checked but never refilled', async () => {
  threads.t1.quoteItems = [];
  threads.t1.aiItems = {
    messageAt: 1, text: [item('Sofa')], photos: [], overrides: [],
    reviewed: [{ key: 'name:sofa', quantity: 1 }],
  };
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.deepEqual(threads.t1.quoteItems, []);
  assert.deepEqual(seen()[0][2], ['Rug']);
});

test('photos of every new reply are read, also when staff answered since', async () => {
  gmail.messages = [
    mail('m1', 1),
    mail('m2', 2, { photos: [photo('Lamp', 'm2')] }),
    mail('m3', 3, { photos: [photo('Fan', 'm3')] }),
    mail('m4', 4, { from: 'LWM <hello@londonwastemanagement.com>' }),
  ];
  python = () => ({ category: 'quote', items: [item('Sofa')] });
  await enqueueQuoteChecks('adm', [mail('m2', 2), mail('m3', 3)]);
  await settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(seen()[0][2].sort(), ['Fan', 'Lamp']);
});

test('a reply that arrives during the check is checked too', async () => {
  python = async () => {
    if (calls.length === 1) {
      gmail.messages.push(mail('m3', 3));
      await enqueueQuoteChecks('adm', [mail('m3', 3)]);
    }
    return { category: 'quote', items: [item('Sofa'), item(calls.length === 1 ? 'Rug' : 'Piano')] };
  };
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.equal(calls.length, 2);
  // The rug was asked for too and never withdrawn, so it stays
  assert.deepEqual(seen().at(-1)[2].sort(), ['Piano', 'Rug']);
});

test('only an item the AI service reports as withdrawn is proposed for removal', async () => {
  let answer = { items: [item('Sofa'), item('Rug')] };
  python = async () => ({ category: 'quote', ...answer });
  const customerWrites = async (id, at) => {
    gmail.messages.push(mail(id, at));
    await enqueueQuoteChecks('adm', [mail(id, at)]);
    await settle();
    return seen().at(-1)[2].sort();
  };
  assert.deepEqual(await customerWrites('m3', 3), ['Rug']);
  assert.deepEqual(calls[0].body.knownItems, ['Sofa']);

  answer = { items: [item('Rug')], withdrawn_items: [] };
  assert.deepEqual(await customerWrites('m4', 4), ['Rug']);
  assert.deepEqual(calls[1].body.knownItems, ['Sofa', 'Rug']);

  answer = { items: [item('Rug')], withdrawn_items: ['Sofa'] };
  assert.deepEqual(await customerWrites('m5', 5), ['Rug', 'Sofa']);
});

test('a staff request stops the check, which then runs again', async () => {
  python = async () => {
    await sleep(60);
    return { category: 'quote', items: [item('Sofa'), item('Rug')] };
  };
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  while (!calls.length) await sleep(5);
  await runUrgent(() => sleep(10));
  await settle();
  assert.deepEqual(calls.map((c) => c.aborted), [true, false]);
  assert.equal(events.length, 1);
});

test('model down: waits without giving up', async () => {
  let down = 8; // more than the allowed attempts
  python = () => {
    if (down) {
      down -= 1;
      throw Object.assign(new Error('503'), { response: { status: 503 } });
    }
    return { category: 'quote', items: [item('Sofa'), item('Rug')] };
  };
  const wrapped = python;
  python = async (body) => wrapped(body);
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.equal(calls.length, 9);
  assert.deepEqual([jobs, events.length], [[], 1]);
});

test('other errors stop after five attempts and a new reply starts again', async () => {
  python = async () => {
    throw Object.assign(new Error('422'), { response: { status: 422 } });
  };
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.deepEqual([calls.length, jobs[0].status, jobs[0].lastError], [5, 'failed', '422']);
  python = async () => ({ category: 'quote', items: [item('Sofa'), item('Rug')] });
  await enqueueQuoteChecks('adm', [mail('m3', 3)]);
  await settle();
  assert.deepEqual([jobs, events.length], [[], 1]);
});

test('thread deleted or no longer a quote: the check is dropped', async () => {
  gmail.error = Object.assign(new Error('Thread not found'), { status: 404 });
  await enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await settle();
  assert.deepEqual([jobs, calls], [[], []]);

  gmail.error = null;
  const enqueued = enqueueQuoteChecks('adm', [mail('m2', 2)]);
  await enqueued;
  threads.t1.aiCategory = 'complaint';
  await settle();
  assert.deepEqual([jobs, calls], [[], []]);
});

test('checks interrupted by a restart run again', async () => {
  jobs = [{
    _id: 1, threadId: 't1', adminId: 'adm', messageIds: ['m2'], status: 'processing',
    attempts: 0, nextAttemptAt: new Date(0),
  }];
  await startQuoteCheckWorker();
  await settle();
  assert.deepEqual([jobs, events.length], [[], 1]);
});

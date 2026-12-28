/**
 * Staff requests (suggest-reply, order) stop a running classification.
 * Classification waits, without giving up, while the model is down.
 * Run with: node --test tests/pythonPriority.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const services = require.resolve('../services/pythonPriorityQueue').replace(
  /pythonPriorityQueue\.js$/,
  ''
);
process.env.PENDING_CLASSIFY_OUTAGE_RETRY_MS = '40';
process.env.PENDING_CLASSIFY_DRAIN_GAP_MS = '0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Load the real services with fake Gmail, Mongo and Python. */
function setup({ stored = null, classifyMs = 0 } = {}) {
  const calls = [];
  const state = { stored, classifyMs, conflictOnce: false, down: false, jobs: [] };
  const matches = (job, { status, _id }) =>
    job.status === status && !_id?.$nin?.includes(job._id);

  const post = (url, body, { signal } = {}) =>
    new Promise((resolve, reject) => {
      const path = new URL(url).pathname;
      const call = { path, body, aborted: false };
      calls.push(call);
      signal?.addEventListener('abort', () => {
        call.aborted = true;
        reject(new Error('canceled'));
      });
      if (path !== '/tools/classify_email') {
        return resolve({ data: { category: body.message.aiCategory, items: [] } });
      }
      if (state.conflictOnce) {
        state.conflictOnce = false;
        return reject(Object.assign(new Error('409'), { response: { status: 409 } }));
      }
      // Rules in Python need no model, so they work while it is down
      if (state.down && !body.subject.startsWith('rule')) {
        return reject(Object.assign(new Error('503'), { response: { status: 503 } }));
      }
      return setTimeout(
        () => resolve({ data: { category: 'quote', confidence: 0.9 } }),
        state.classifyMs
      );
    });

  const message = { id: 'm1', from: 'a@b.test', subject: 's', contentMain: 'a sofa' };
  const fakes = {
    axios: { post },
    '../models/Admin': {},
    './gmailAuthHelper': {},
    './labelingService': { enqueueQuoteEmailImages: async () => {} },
    './detectionAiService': {
      detectItemsFromGmailMessage: async () => ({}),
      extractUploadedItemImageUrlsFromHtml: () => [],
    },
    './threadQuoteItemsService': {
      normalizeQuoteItems: (x) => x,
      enrichDetectionPricesFromCatalogue: async (x) => x,
      recordSuggestedItems: async () => null,
      getKnownItemNames: async () => [],
    },
    './gmailService': {
      getThreadClassifyPayload: async (_a, threadId) => ({
        ...message,
        subject: threadId,
        messageId: 'm1',
        listSnapshot: {},
      }),
      getSuggestReplyThreadContext: async (_a, threadId) => ({
        threadId,
        messageId: 'm1',
        target: message,
        threadHistory: [],
        messagesThroughTarget: [message],
      }),
      collectOrderAttachmentsFromMessages: () => [],
      getMessageMainHtml: () => '',
    },
    '../models/ThreadClassification': {
      findOne: ({ threadId, status }) => ({
        lean: async () =>
          state.stored?.threadId === threadId && (!status || state.stored.status === status)
            ? state.stored
            : null,
      }),
      findOneAndUpdate: async (_q, doc) => (state.stored = doc),
    },
    '../models/PendingClassification': {
      findOneAndUpdate: async (query, { $set }) => {
        const job = state.jobs.find((j) => matches(j, query));
        return job ? { ...Object.assign(job, $set) } : null;
      },
      updateOne: async ({ _id }, { $set }) =>
        Object.assign(state.jobs.find((j) => j._id === _id), $set),
      deleteOne: async ({ _id }) => {
        state.jobs = state.jobs.filter((j) => j._id !== _id);
      },
      exists: async (query) => state.jobs.some((j) => matches(j, query)),
    },
  };

  const cache = new Map();
  const load = (name) => {
    if (cache.has(name)) return cache.get(name).exports;
    const file = `${services}${name}.js`;
    const m = new Module(file);
    m.filename = file;
    m.paths = Module._nodeModulePaths(services);
    m.require = (id) => {
      if (fakes[id]) return fakes[id];
      if (id.startsWith('./')) return load(id.slice(2));
      return require(id.startsWith('../') ? `${services}${id}` : id);
    };
    cache.set(name, m);
    m._compile(require('node:fs').readFileSync(file, 'utf8'), file);
    return m.exports;
  };

  return {
    calls,
    state,
    paths: () => calls.map((c) => c.path),
    classify: load('emailClassifierService').classifyAndStoreThread,
    suggest: load('suggestReplyService').suggestReplyForMessage,
    order: load('llmOrderService').llmOrderForThread,
    drain: load('pendingClassificationWorker').drainPendingClassifications,
  };
}

test.before(() => {
  test.mock.method(console, 'log', () => {});
  test.mock.method(console, 'warn', () => {});
});

const CLASSIFY = '/tools/classify_email';

for (const [name, path] of [['suggest', '/suggest_reply'], ['order', '/order_llm']]) {
  test(`${name} stops a running classification, which then finishes by itself`, async () => {
    const app = setup({ stored: { threadId: 'staff', status: 'done', aiCategory: 'quote' } });
    app.state.classifyMs = 150;
    const background = app.classify('adm', 'other-thread', { force: true });
    await sleep(20);
    const start = Date.now();
    await app[name]('adm', 'staff', 'm1');
    assert.ok(Date.now() - start < 100, 'staff request waited for the classification');
    assert.equal((await background).aiCategory, 'quote');
    assert.deepEqual(app.paths(), [CLASSIFY, path, CLASSIFY]);
    assert.deepEqual(app.calls.map((c) => c.aborted), [true, false, false]);
  });
}

test('clicked email without a category is classified first', async () => {
  const app = setup();
  const result = await app.suggest('adm', 't1', 'm1');
  assert.deepEqual(app.paths(), [CLASSIFY, '/suggest_reply']);
  assert.equal(app.calls[0].body.urgent, true);
  assert.equal(result.category, 'quote');
});

test('order does not spend time on a category it does not use', async () => {
  const app = setup();
  await app.order('adm', 't1', 'm1');
  assert.deepEqual(app.paths(), ['/order_llm']);
});

test('stopped classification of the clicked email is not repeated', async () => {
  const app = setup({ classifyMs: 60 });
  const background = app.classify('adm', 't1');
  await sleep(10);
  await app.suggest('adm', 't1', 'm1');
  assert.equal((await background).aiCategory, 'quote');
  assert.deepEqual(app.paths(), [CLASSIFY, CLASSIFY, '/suggest_reply']);
});

test('classification stopped by Python (409) is tried again', async () => {
  const app = setup();
  app.state.conflictOnce = true;
  const doc = await app.classify('adm', 't1');
  assert.equal(doc.aiCategory, 'quote');
  assert.deepEqual(app.paths(), [CLASSIFY, CLASSIFY]);
});

test('model down: emails wait without failing, then finish when it is back', async () => {
  const app = setup();
  app.state.down = true;
  app.state.jobs = ['t1', 'rule-1'].map((id) => ({
    _id: id,
    threadId: id,
    adminId: 'adm',
    status: 'pending',
    attempts: 0,
  }));
  await app.drain();
  await sleep(300); // more rounds than the 5 attempts allowed for real failures
  // The email that needs no model is not held up by the one that does
  assert.deepEqual(app.state.jobs.map((j) => j._id), ['t1']);
  assert.ok(app.calls.length > 6);
  assert.equal(app.state.jobs[0].attempts, 0);
  assert.notEqual(app.state.jobs[0].status, 'failed');

  app.state.down = false;
  await sleep(120);
  assert.deepEqual(app.state.jobs, []);
  assert.equal(app.state.stored.aiCategory, 'quote');
});

test('model down: reclassify keeps the category the email already has', async () => {
  const stored = { threadId: 't1', status: 'done', aiCategory: 'complaint' };
  const app = setup({ stored });
  app.state.down = true;
  await assert.rejects(app.classify('adm', 't1', { force: true }));
  assert.equal(app.state.stored, stored);
});

test('model down: suggest-reply answers but stores no category', async () => {
  const app = setup();
  app.state.down = true;
  assert.equal((await app.suggest('adm', 't1', 'm1')).category, 'other');
  assert.equal(app.state.stored, null);
});

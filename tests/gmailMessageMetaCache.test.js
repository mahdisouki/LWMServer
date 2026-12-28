/**
 * Mailbox list cache: labels must always match Gmail, with as few calls as possible.
 * Run with: node --test tests/gmailMessageMetaCache.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const modulePath = require.resolve('../services/gmailMessageMetaCache');

function freshCache() {
  delete require.cache[modulePath];
  return require(modulePath);
}

/** Small in-memory Gmail: messages, change history and call counts. */
function fakeGmail(count = 3) {
  let historyId = 100;
  const messages = new Map();
  const history = [];
  const calls = { get: 0, history: 0, profile: 0 };
  const hooks = {};
  for (let i = 1; i <= count; i += 1) {
    messages.set(`m${i}`, { labels: ['INBOX', 'UNREAD'], historyId: 50 + i, threadId: `t${i}` });
  }
  return {
    calls,
    hooks,
    setHistoryId: (id) => { historyId = id; },
    /** `record: false` = Gmail has not published the change in its history yet. */
    setLabels(id, labels, { record = true, ahead = 0 } = {}) {
      const message = messages.get(id);
      message.labels = labels;
      historyId += 1;
      message.historyId = historyId + ahead;
      const entry = { id: String(historyId), labelsAdded: [{ message: { id, labelIds: [...labels] } }] };
      if (record) history.push(entry);
      return entry;
    },
    history,
    users: {
      getProfile: async () => {
        calls.profile += 1;
        return { data: { historyId: String(historyId) } };
      },
      history: {
        list: async ({ startHistoryId }) => {
          calls.history += 1;
          if (hooks.history) await hooks.history();
          const records = history.filter((r) => Number(r.id) > Number(startHistoryId));
          return { data: { history: records, historyId: String(historyId) } };
        },
      },
      messages: {
        get: async ({ id }) => {
          calls.get += 1;
          const m = messages.get(id);
          if (!m) throw Object.assign(new Error('Not found'), { code: 404 });
          const data = {
            id, threadId: m.threadId, labelIds: [...m.labels], historyId: String(m.historyId),
            internalDate: '1', payload: { headers: [{ name: 'Subject', value: `Subject ${id}` }] },
          };
          if (hooks.get) await hooks.get(id);
          return { data };
        },
      },
    },
  };
}

const labels = (metas) => metas.map((m) => m.labelIds.join());
const ids = ['m1', 'm2', 'm3'];

test('second load fetches no message and keeps the order', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  await cache.getMessageMetas('a', gmail, ids);
  const metas = await cache.getMessageMetas('a', gmail, Promise.resolve(['m3', 'm1']));
  assert.deepEqual(metas.map((m) => m.id), ['m3', 'm1']);
  assert.equal(metas[0].subject, 'Subject m3');
  assert.deepEqual(gmail.calls, { get: 3, history: 1, profile: 1 });
});

test('a change made directly in Gmail shows on the next load', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  await cache.getMessageMetas('a', gmail, ids);
  gmail.setLabels('m2', ['INBOX', 'STARRED']);
  const metas = await cache.getMessageMetas('a', gmail, ids);
  assert.deepEqual(labels(metas), ['INBOX,UNREAD', 'INBOX,STARRED', 'INBOX,UNREAD']);
  assert.equal(gmail.calls.get, 3);
});

test('a late history record does not bring old labels back', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  await cache.getMessageMetas('a', gmail, ids);
  // Starred in Gmail, then unstarred from the back office; history lags behind both.
  const starred = gmail.setLabels('m1', ['INBOX', 'STARRED'], { record: false });
  gmail.setLabels('m1', ['INBOX'], { record: false });
  cache.forgetMessages(['m1']);
  gmail.setHistoryId(100);
  assert.equal(labels(await cache.getMessageMetas('a', gmail, ids))[0], 'INBOX');
  gmail.history.push(starred);
  gmail.setHistoryId(101);
  assert.equal(labels(await cache.getMessageMetas('a', gmail, ids))[0], 'INBOX');
});

test('a change numbered below the stored copy is read again, not skipped', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  gmail.setLabels('m1', ['INBOX', 'UNREAD'], { record: false, ahead: 50 });
  await cache.getMessageMetas('a', gmail, ids);
  gmail.setLabels('m1', ['INBOX']);
  assert.equal(labels(await cache.getMessageMetas('a', gmail, ids))[0], 'INBOX');
  assert.equal(gmail.calls.get, 4);
});

test('a message changed while it is being fetched is not cached with old labels', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  let release;
  gmail.hooks.get = (id) => (id === 'm1' ? new Promise((r) => { release = r; }) : null);
  const slow = cache.getMessageMetas('a', gmail, ['m1']);
  while (!release) await new Promise((r) => setImmediate(r));
  gmail.hooks.get = null;
  gmail.setLabels('m1', ['INBOX']);
  const during = await cache.getMessageMetas('a', gmail, ['m1']);
  release();
  await slow;
  const after = await cache.getMessageMetas('a', gmail, ['m1']);
  assert.deepEqual([labels(during)[0], labels(after)[0]], ['INBOX', 'INBOX']);
});

test('a load started during another check still sees a change made in between', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  await cache.getMessageMetas('a', gmail, ids);
  const realList = gmail.users.history.list;
  let release;
  gmail.users.history.list = async (args) => {
    const answer = await realList(args); // answered before the change below
    await new Promise((r) => { release = r; });
    return answer;
  };
  const first = cache.getMessageMetas('a', gmail, ids);
  while (!release) await new Promise((r) => setImmediate(r));
  gmail.users.history.list = realList;
  gmail.setLabels('m3', ['TRASH']);
  const second = cache.getMessageMetas('a', gmail, ids);
  release();
  await first;
  assert.equal(labels(await second)[2], 'TRASH');
});

test('expired history or another connected mailbox starts again', async () => {
  for (const breakIt of [
    (gmail) => { gmail.hooks.history = () => { throw Object.assign(new Error('gone'), { code: 404 }); }; },
    (gmail) => gmail.setHistoryId(7),
  ]) {
    const cache = freshCache();
    const gmail = fakeGmail();
    await cache.getMessageMetas('a', gmail, ids);
    gmail.setLabels('m1', ['INBOX'], { record: false });
    breakIt(gmail);
    assert.equal(labels(await cache.getMessageMetas('a', gmail, ids))[0], 'INBOX');
    assert.equal(gmail.calls.get, 6);
  }
});

test('forgetThread, separate mailboxes, and safe copies', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  const [first] = await cache.getMessageMetas('a', gmail, ids);
  first.labelIds.push('CHANGED BY CALLER');
  cache.forgetThread('t2');
  assert.equal(labels(await cache.getMessageMetas('a', gmail, ids))[0], 'INBOX,UNREAD');
  assert.equal(gmail.calls.get, 4);
  await cache.getMessageMetas('b', gmail, ids);
  assert.equal(gmail.calls.get, 7);
});

test('errors are reported, or replaced when the caller asks for it', async () => {
  const cache = freshCache();
  const gmail = fakeGmail();
  await assert.rejects(cache.getMessageMetas('a', gmail, ['m1', 'gone']), /Not found/);
  const metas = await cache.getMessageMetas('a', gmail, ['m1', 'gone'], { onError: () => null });
  assert.equal(metas[1], null);
  gmail.hooks.history = () => { throw new Error('Quota exceeded'); };
  await assert.rejects(cache.getMessageMetas('a', gmail, ids), /Quota/);
  gmail.hooks.history = null;
  assert.equal((await cache.getMessageMetas('a', gmail, ids)).length, 3);
});

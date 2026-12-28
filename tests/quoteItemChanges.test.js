/**
 * The saved quote list belongs to staff: suggest-reply fills an empty list once, then only
 * proposes what the customer changed.
 * Run with: node --test tests/quoteItemChanges.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');

let doc = null;
let beforeUpdate = null;
let clock = 1;
const copy = (x) => (x == null ? x : structuredClone(x));
const query = (value) => ({
  select: () => query(value),
  lean: async () => copy(value),
});
const fake = (id, exports) => {
  const file = require.resolve(id);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
fake('../models/ThreadClassification', {
  findOne: () => query(doc),
  findOneAndUpdate: (filter, { $set, $setOnInsert }) => {
    beforeUpdate?.();
    if (doc && 'updatedAt' in filter && filter.updatedAt !== doc.updatedAt) return query(null);
    doc = { ...(doc || $setOnInsert), ...copy($set), updatedAt: ++clock };
    return query(doc);
  },
});
fake('../models/StandardItem', { find: () => query([]) });

const {
  recordSuggestedItems,
  saveQuoteItemsForThread,
  resolveQuoteItemChange,
  getQuoteItemsForThread,
  getKnownItemNames,
} = require('../services/threadQuoteItemsService');

const item = (name, quantity = 1, extra = {}) => ({
  item_name: name, phrase: name, quantity, price: 10, final_price: 10, source: 'python', ...extra,
});
const photo = (name, quantity, email) =>
  item(name, quantity, {
    source: 'detection_ai',
    imageUrl: `/api/gmail/messages/${email}/attachments/a`,
  });
const suggest = (items, messageAt = 1, extra = {}) =>
  recordSuggestedItems('t1', { messageId: `m${messageAt}`, messageAt, items, ...extra });
const list = (r) => Object.fromEntries(r.quoteItems.map((i) => [i.item_name, i.quantity]));
const changes = (r) => r.quoteChanges.map((c) => [c.kind, c.itemName, c.from, c.to]);
const save = (items) => saveQuoteItemsForThread('t1', null, items);
const resolve = (key, to, action) => resolveQuoteItemChange('t1', { key: `name:${key}`, to, action });

test.beforeEach(() => {
  doc = null;
  beforeUpdate = null;
});

test('first click fills an empty list', async () => {
  const r = await suggest([item('Sofa'), item('Chair', 2)]);
  assert.deepEqual(list(r), { Sofa: 1, Chair: 2 });
  assert.equal(r.listFilled, true);
  assert.deepEqual(changes(r), []);
});

test('later changes are proposed and the list stays the same', async () => {
  await suggest([item('Sofa'), item('Chair', 2)]);
  const r = await suggest([item('Rug'), item('Chair', 3)], 2, { withdrawn: ['Sofa'] });
  assert.deepEqual(list(r), { Sofa: 1, Chair: 2 });
  assert.equal(r.listFilled, false);
  assert.deepEqual(changes(r).sort(), [
    ['added', 'Rug', 0, 1], ['quantity', 'Chair', 2, 3], ['removed', 'Sofa', 1, 0],
  ]);
  assert.deepEqual(changes(await getQuoteItemsForThread('t1')).length, 3); // survives a reload
});

test('staff work is never proposed back when the customer wrote nothing new', async () => {
  await suggest([item('Sofa'), item('Chair', 2)]);
  await save([item('Chair', 5, { price: 25, base_price: 25 }), item('Piano')]);
  const r = await suggest([item('Sofa'), item('Chair', 2)], 2);
  assert.deepEqual(list(r), { Chair: 5, Piano: 1 });
  assert.equal(r.quoteItems[0].price, 25);
  assert.deepEqual(changes(r), []);
});

test('staff emptying the list does not refill it', async () => {
  await suggest([item('Sofa')]);
  await save([]);
  const r = await suggest([item('Sofa')], 2);
  assert.deepEqual([list(r), changes(r), r.listFilled], [{}, [], false]);
});

test('accept changes only that item and keeps the staff price', async () => {
  await suggest([item('Sofa'), item('Chair', 2)]);
  await save([item('Sofa'), item('Chair', 2, { price: 25, base_price: 25, final_price: 50 })]);
  await suggest([item('Chair', 3), item('Rug')], 2, { withdrawn: ['Sofa'] });
  let r = await resolve('chair', 3, 'accept');
  assert.deepEqual(list(r), { Sofa: 1, Chair: 3 });
  assert.deepEqual([r.quoteItems[1].price, r.quoteItems[1].final_price], [25, 75]);
  r = await resolve('rug', 1, 'accept');
  r = await resolve('sofa', 0, 'accept');
  assert.deepEqual(list(r), { Chair: 3, Rug: 1 });
  assert.deepEqual(changes(r), []);
});

test('ignored change does not come back until the customer changes it again', async () => {
  await suggest([item('Chair', 2)]);
  await suggest([item('Chair', 3)], 2);
  const ignored = await resolve('chair', 3, 'ignore');
  assert.deepEqual([list(ignored), changes(ignored)], [{ Chair: 2 }, []]);
  assert.deepEqual(changes(await suggest([item('Chair', 3)], 3)), []);
  assert.deepEqual(changes(await suggest([item('Chair', 4)], 4)), [['quantity', 'Chair', 2, 4]]);
});

test('a change staff already made by hand is done, even if they edit again', async () => {
  await suggest([item('Chair', 2)]);
  await suggest([item('Chair', 3)], 2);
  assert.deepEqual(changes(await save([item('Chair', 3)])), []);
  assert.deepEqual(changes(await save([item('Chair', 4)])), []);
});

test('clicking an older email proposes nothing', async () => {
  await suggest([item('Sofa'), item('Rug')], 5);
  assert.deepEqual(changes(await suggest([item('Sofa')], 1)), []);
  assert.deepEqual(changes(await suggest([item('Sofa')], 6, { withdrawn: ['rug'] })), [['removed', 'Rug', 1, 0]]);
});

test('an item missing from the new reading is not removed unless the customer withdrew it', async () => {
  await suggest([item('Office Desk', 6), item('Whiteboard', 2)]);
  let r = await suggest([item('Microwave'), item('Whiteboard', 2)], 2);
  assert.deepEqual(changes(r), [['added', 'Microwave', 0, 1]]);
  // A suggestion staff have not answered yet also survives a reading that misses it
  r = await suggest([item('Office Desk', 6)], 3);
  assert.deepEqual(changes(r), [['added', 'Microwave', 0, 1]]);
  r = await suggest([item('Whiteboard', 2)], 4, { withdrawn: ['Office Desk'] });
  assert.deepEqual(changes(r).sort(), [['added', 'Microwave', 0, 1], ['removed', 'Office Desk', 6, 0]]);
});

test('removals stored before withdrawals were checked are no longer proposed', async () => {
  await suggest([item('Sofa'), item('Rug')]);
  doc.aiItems = { ...doc.aiItems, text: [item('Rug')], overrides: [{ key: 'name:sofa', quantity: 0 }] };
  assert.deepEqual(changes(await getQuoteItemsForThread('t1')), []);
});

test('names of all items we know are sent to the AI service', async () => {
  assert.deepEqual(await getKnownItemNames('t1'), []);
  await suggest([item('Sofa'), photo('Lamp', 1, 'e1')]);
  await save([item('Sofa'), item('Piano')]);
  assert.deepEqual((await getKnownItemNames('t1')).sort(), ['Lamp', 'Piano', 'Sofa']);
});

test('a failed or empty reading never proposes removals', async () => {
  await suggest([item('Sofa'), item('Rug')]);
  assert.deepEqual(changes(await suggest([item('Sofa')], 2, { incomplete: true })), []);
  assert.deepEqual(changes(await suggest([], 3, { incomplete: true })), []);
});

test('list saved before this feature: staff items are not proposed for removal', async () => {
  doc = { threadId: 't1', quoteItems: [item('Sofa'), item('Piano')], updatedAt: 1 };
  const r = await suggest([item('Sofa'), item('Rug')]);
  assert.deepEqual(list(r), { Sofa: 1, Piano: 1 });
  assert.deepEqual(changes(r), [['added', 'Rug', 0, 1]]);
});

test('photos: same email counted once, other emails kept', async () => {
  await suggest([photo('Fan', 1, 'e1')], 1);
  assert.deepEqual(changes(await suggest([photo('Fan', 1, 'e1')], 1)), []);
  const r = await suggest([item('Rug'), photo('Lamp', 1, 'e2')], 2);
  assert.deepEqual(changes(r).sort(), [['added', 'Lamp', 0, 1], ['added', 'Rug', 0, 1]]);
});

test('text wins over the photo when the customer changes an item', async () => {
  await suggest([item('Chair', 2), photo('Chair', 2, 'e1'), item('Sofa'), photo('Sofa', 1, 'e1')]);
  const r = await suggest([item('Chair', 3)], 2, { withdrawn: ['Sofa'] });
  assert.deepEqual(changes(r).sort(), [['quantity', 'Chair', 2, 3], ['removed', 'Sofa', 1, 0]]);
});

test('a photo is attached to the staff item without changing it', async () => {
  await suggest([item('Fan', 2)]);
  const r = await suggest([item('Fan', 2), photo('Fan', 1, 'e2')], 2);
  assert.match(r.quoteItems[0].imageUrl, /e2/);
  assert.equal(r.quoteItems[0].quantity, 2);
});

test('accepting an outdated change is refused with the current ones', async () => {
  await suggest([item('Chair', 2)]);
  await suggest([item('Chair', 3)], 2);
  await suggest([item('Chair', 4)], 3);
  await assert.rejects(resolve('chair', 3, 'accept'), (err) => {
    assert.equal(err.status, 409);
    assert.deepEqual(changes(err.current), [['quantity', 'Chair', 2, 4]]);
    return true;
  });
  await assert.rejects(resolve('chair', 4, 'maybe'), { status: 400 });
});

test('a save by another admin at the same moment is not lost', async () => {
  await suggest([item('Sofa')]);
  beforeUpdate = () => {
    beforeUpdate = null;
    doc = { ...doc, quoteItems: [...doc.quoteItems, item('Piano')], updatedAt: ++clock };
  };
  const r = await suggest([item('Sofa'), item('Rug')], 2);
  assert.deepEqual(list(r), { Sofa: 1, Piano: 1 });
  assert.deepEqual(changes(r), [['added', 'Rug', 0, 1]]);
});

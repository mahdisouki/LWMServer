/**
 * One saved income per owner, unit and day. No database: collections are small arrays in memory.
 * Run with: node --test tests/driverIncomeService.test.js
 */
process.env.CANCELLED_VAN_TRUCK_ID = 'f'.repeat(24);
const test = require('node:test');
const assert = require('node:assert/strict');
const Task = require('../models/Task');
const Range = require('../models/UnitAssignmentLogRange');
const Truck = require('../models/Truck');
const Expense = require('../models/Expense');
const Fuel = require('../models/Fuel');
const TippingRequest = require('../models/TippingRequest');
const PcnDamage = require('../models/PcnDamage');
const Payroll = require('../models/Payroll');
const { User } = require('../models/User');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const { saveDriverIncomes } = require('../services/driverIncomeService');

const DAY = '2027-01-04';
DriverIncome.updateOne = async () => {}; // the difference kept for the next invoice
const at = (time, day = DAY) => new Date(`${day}T${time}:00.000Z`);
const before = at('08:00', '2026-12-01');
// Readable names for ids: id('ali') is always the same 24 characters
const id = (name) => Buffer.from(name.padEnd(12, '.')).toString('hex');
const ALI = id('ali'), SAM = id('sam'), BOB = id('bob'), UNIT = id('unit'), UNIT2 = id('unit2'), VAN = id('van');

const plain = (v) => (v instanceof Date ? v.getTime() : v == null ? null : typeof v === 'object' && v._bsontype ? String(v) : v);
const tests = {
  $gte: (v, x) => v != null && plain(v) >= plain(x),
  $lte: (v, x) => v != null && plain(v) <= plain(x),
  $gt: (v, x) => v != null && plain(v) > plain(x),
  $ne: (v, x) => plain(v) !== plain(x),
  $in: (v, x) => x.map(plain).includes(plain(v)),
};
const read = (row, path) => path.split('.').reduce(
  (v, key) => (Array.isArray(v) ? v.map((item) => item[key]) : v?.[key]), row);
function matches(row, filter) {
  return Object.entries(filter).every(([key, want]) => {
    if (key === '$or') return want.some((f) => matches(row, f));
    const values = [].concat(read(row, key) ?? null);
    if (want && typeof want === 'object' && !(want instanceof Date) && !want._bsontype) {
      return values.some((v) => Object.entries(want).every(([op, x]) => {
        assert.ok(tests[op], `the fake database does not know ${op}`);
        return tests[op](v, x);
      }));
    }
    return values.some((v) => plain(v) === plain(want));
  });
}
function collection(Model, rows) {
  Model.find = (filter) => ({
    select() { return this; },
    sort(by) { this.by = by; return this; },
    async lean() {
      const found = rows.filter((row) => matches(row, filter));
      const [key] = Object.keys(this.by || {});
      return structuredClone(key ? found.sort((a, b) => a[key] - b[key]) : found);
    },
  });
}

let incomes;
let dayNotes;
function given(data) {
  collection(Task, data.tasks || []);
  collection(Range, data.ranges || []);
  collection(Truck, data.trucks || []);
  collection(Expense, data.expenses || []);
  collection(Fuel, data.fuel || []);
  collection(TippingRequest, data.tips || []);
  collection(PcnDamage, data.fines || []);
  collection(Payroll, data.shifts || []);
  collection(User, data.users || [owner(ALI, VAN)]);
  incomes = data.incomes || [];
  dayNotes = [];
  DriverIncomeDay.updateOne = async (filter, { $set }) => { dayNotes.push({ ...filter, ...$set }); };
  collection(DriverIncome, incomes);
  DriverIncome.findOneAndUpdate = async (filter, { $set, $setOnInsert }, options) => {
    assert.deepEqual(options, { upsert: true, runValidators: true });
    const found = incomes.find((row) => matches(row, filter));
    if (found) return Object.assign(found, $set);
    const { ownerId, truckId, dateKey } = filter;
    if (incomes.some((row) => matches(row, { ownerId, truckId, dateKey }))) {
      throw Object.assign(new Error('duplicate'), { code: 11000 });
    }
    const row = { ...filter, ...$setOnInsert, ...$set };
    assert.ifError(new DriverIncome(row).validateSync());
    incomes.push(row);
    return row;
  };
}
const owner = (_id, subcontractorVan, more) => ({ _id, staffType: 'subcontractor_owner', subcontractorVan, ...more });
const range = (type, refId, startAt = before, endAt = null, truckId = UNIT) => ({ truckId, type, refId, startAt, endAt });
const aliVan = [range('van', VAN), range('driver', ALI), range('helper', SAM)];
const job = (name, more) => ({
  _id: id(name), orderNumber: name, truckId: UNIT, taskStatus: 'Completed', totalPrice: 1200,
  date: at('00:00'), finishDate: at('10:00'), createdByType: 'public', ...more,
});
const by = (ownerId, rows = incomes) => rows.find((row) => String(row.ownerId) === ownerId);

test('the report example: 50% of 1,000 minus every cost of the van, whoever paid or took it', async () => {
  given({
    ranges: aliVan,
    tasks: [job('a', { cashReceived: 100, cashReceivedBy: SAM })],
    expenses: [{ _id: id('e1'), driverId: ALI, amount: 10, date: at('00:00') }, { _id: id('e2'), driverId: SAM, amount: 5, date: at('11:00') }],
    fuel: [{ _id: id('f1'), driverId: ALI, truckId: UNIT, amount: 20, date: at('00:00'), time: at('09:00') }],
    tips: [{ _id: id('t1'), userId: SAM, status: 'Accepted', price: 15, tipdate: at('12:00') }],
    fines: [{ _id: id('p1'), deductedFromUserId: SAM, amount: 10, createdAt: at('13:00') }],
  });
  const result = await saveDriverIncomes(DAY);
  assert.equal(incomes.length, 1);
  const saved = by(ALI);
  assert.equal(saved.routeValue, 1000);
  assert.equal(saved.share, 500);
  assert.deepEqual(saved.costs.map((c) => [c.kind, c.amount]), [
    ['expense', 10], ['expense', 5], ['fuel', 20], ['tipping', 15], ['pcn', 10], ['cash', 100],
  ]);
  assert.equal(saved.income, 340);
  assert.equal(saved.status, 'open');
  assert.equal(saved.payable, true);
  assert.deepEqual(result.unassigned, { jobs: [], costs: [] });
});

test('running it twice gives one identical record', async () => {
  given({ ranges: aliVan, tasks: [job('a')], expenses: [{ _id: id('e'), driverId: ALI, amount: 60, date: at('00:00') }] });
  await saveDriverIncomes(DAY);
  const first = structuredClone(incomes);
  await saveDriverIncomes(DAY);
  assert.deepEqual(incomes, first);
  assert.equal(incomes[0].income, 440);
});

test('the percentage, VAT choice and who is really paid stay as they were that day', async () => {
  const users = [owner(ALI, VAN, { routePercentage: 40, routeValueIncludesVat: true })];
  given({ ranges: aliVan, tasks: [job('a')], users });
  await saveDriverIncomes(DAY);
  assert.equal(incomes[0].income, 480);
  Object.assign(users[0], { routePercentage: 60, routeValueIncludesVat: false, staffType: 'lwm_staff' });
  await saveDriverIncomes(DAY);
  assert.equal(incomes.length, 1);
  assert.equal(incomes[0].income, 480);
  assert.equal(incomes[0].payable, true);
});

test('an invoiced, paid or debt record is never changed', async () => {
  for (const status of ['invoiced', 'paid', 'debt']) {
    const locked = { ownerId: ALI, truckId: UNIT, dateKey: DAY, status, percentage: 50, includesVat: false, income: 1 };
    given({ ranges: aliVan, tasks: [job('a')], incomes: [{ ...locked }] });
    const result = await saveDriverIncomes(DAY);
    assert.deepEqual(incomes, [locked]);
    assert.equal(result.locked.length, 1);
  }
});

test('a record invoiced while it was being calculated is not changed either', async () => {
  const locked = { ownerId: ALI, truckId: UNIT, dateKey: DAY, status: 'invoiced', income: 1 };
  given({ ranges: aliVan, tasks: [job('a')], incomes: [{ ...locked }] });
  DriverIncome.find = () => ({ async lean() { return []; } });
  const result = await saveDriverIncomes(DAY);
  assert.deepEqual(incomes, [locked]);
  assert.equal(result.locked.length, 1);
});

test('normal staff get a record to compare with, which is not paid', async () => {
  given({ ranges: [range('driver', BOB)], tasks: [job('a')], users: [{ _id: BOB, staffType: 'lwm_staff' }] });
  await saveDriverIncomes(DAY);
  assert.equal(by(BOB).income, 500);
  assert.equal(by(BOB).payable, false);
});

test('after a handover each owner has their own jobs and costs, also for costs without a time', async () => {
  given({
    users: [],
    ranges: [range('driver', ALI, before, at('12:00')), range('driver', BOB, at('12:00'))],
    tasks: [job('a'), job('b', { finishDate: at('15:00') })],
    expenses: [{ _id: id('e1'), driverId: ALI, amount: 10, date: at('00:00') }, { _id: id('e2'), driverId: BOB, amount: 20, date: at('00:00') }],
  });
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, 490);
  assert.equal(by(BOB).income, 480);
});

test('a fine on a day off goes to the last van, and gets its own record', async () => {
  given({
    ranges: [range('van', VAN), range('driver', ALI), range('helper', SAM, before, at('18:00', '2027-01-02'))],
    fines: [{ _id: id('p'), deductedFromUserId: SAM, amount: 65, createdAt: at('13:00') }],
  });
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, -65);
});

test('an owner who is on no van still gets their costs', async () => {
  given({ fines: [{ _id: id('p'), deductedFromUserId: ALI, amount: 65, createdAt: at('13:00') }] });
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).truckId, null);
  assert.equal(by(ALI).income, -65);
});

test('an extra driver counts for the van they were added to', async () => {
  given({
    ranges: aliVan,
    trucks: [{ _id: UNIT, extraDrivers: [{ driverId: BOB }], extraHelpers: [] }],
    expenses: [{ _id: id('e'), driverId: BOB, amount: 10, date: at('11:00') }],
  });
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, -10);
});

test('a worked day without completed jobs has a record of zero', async () => {
  given({ ranges: aliVan, shifts: [{ _id: id('s'), userId: SAM, startTime: at('07:00') }] });
  await saveDriverIncomes(DAY);
  assert.equal(incomes.length, 1);
  assert.equal(by(ALI).income, 0);
});

test('a job moved to another van leaves the first record', async () => {
  const tasks = [job('a')];
  given({ users: [], ranges: [range('driver', ALI), range('driver', BOB, before, null, UNIT2)], tasks });
  await saveDriverIncomes(DAY);
  tasks[0].truckId = UNIT2;
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, 0);
  assert.deepEqual(by(ALI).jobs, []);
  assert.equal(by(BOB).income, 500);
});

test('only accepted tips, and amounts above zero, are costs; an old fine without amount is skipped', async () => {
  given({
    ranges: aliVan,
    tips: [
      { _id: id('t1'), userId: ALI, truckId: UNIT, status: 'Denied', price: 15, tipdate: at('12:00') },
      { _id: id('t2'), userId: ALI, truckId: UNIT, status: 'Accepted', price: 7, createdAt: at('12:00') },
    ],
    fuel: [{ _id: id('f'), driverId: ALI, amount: 0, date: at('00:00') }],
    fines: [{ _id: id('p'), deductedFromUserId: ALI, createdAt: at('13:00') }],
  });
  await saveDriverIncomes(DAY);
  assert.deepEqual(by(ALI).costs.map((c) => c.kind), ['tipping']);
});

test('one wrong price stops only its own van', async () => {
  given({
    users: [],
    ranges: [range('driver', ALI), range('driver', BOB, before, null, UNIT2)],
    tasks: [job('a', { totalPrice: undefined }), job('b', { truckId: UNIT2 })],
  });
  const result = await saveDriverIncomes(DAY);
  assert.equal(by(BOB).income, 500);
  assert.equal(by(ALI), undefined);
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].reason, /Job price/);
});

test('costs of somebody who was never on a van are reported', async () => {
  given({ users: [], expenses: [{ _id: id('e'), driverId: BOB, amount: 10, date: at('11:00') }] });
  const result = await saveDriverIncomes(DAY);
  assert.equal(result.unassigned.costs.length, 1);
  assert.deepEqual(incomes, []);
});

test('an old day keeps its owner when the van belongs to somebody else later', async () => {
  const users = [owner(ALI, VAN)];
  const expenses = [{ _id: id('e1'), driverId: BOB, amount: 10, date: at('11:00') }];
  given({ users, expenses, tasks: [job('a')], ranges: [range('van', VAN), range('driver', BOB)] });
  await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, 490);
  users[0].staffType = 'lwm_staff';
  users.push(owner(SAM, VAN));
  expenses[0].amount = 30;
  await saveDriverIncomes(DAY);
  assert.equal(incomes.length, 1);
  assert.equal(by(ALI).income, 470);
});

test('a van that gets an owner later does not change the days before', async () => {
  const users = [];
  given({ users, tasks: [job('a')], ranges: [range('van', VAN), range('driver', BOB)] });
  await saveDriverIncomes(DAY);
  users.push(owner(ALI, VAN));
  await saveDriverIncomes(DAY);
  assert.equal(incomes.length, 1);
  assert.equal(by(BOB).income, 500);
});

test('the cost of an extra driver stays with the van after they were taken off', async () => {
  const trucks = [{ _id: UNIT, extraDrivers: [{ driverId: BOB }], extraHelpers: [] }];
  given({ ranges: aliVan, trucks, expenses: [{ _id: id('e'), driverId: BOB, amount: 10, date: at('11:00') }] });
  await saveDriverIncomes(DAY);
  trucks[0].extraDrivers = [];
  const result = await saveDriverIncomes(DAY);
  assert.equal(by(ALI).income, -10);
  assert.deepEqual(result.unassigned.costs, []);
});

test('a change after the invoice is reported with both amounts', async () => {
  const locked = { ownerId: ALI, truckId: UNIT, dateKey: DAY, status: 'invoiced', percentage: 50, includesVat: false, income: 490 };
  given({ ranges: aliVan, tasks: [job('a')], incomes: [locked] });
  let corrections = 0;
  DriverIncome.updateOne = async () => { corrections += 1; };
  const result = await saveDriverIncomes(DAY);
  assert.equal(incomes[0].income, 490);
  assert.deepEqual([result.locked[0].income, result.locked[0].newIncome, corrections], [490, 500, 1]);
  incomes[0].corrected = 10; // a later invoice has added it
  assert.equal((await saveDriverIncomes(DAY)).locked[0].newIncome, undefined);
});

test('everybody who worked on the van that day is kept, for the comparison with the salaries', async () => {
  const shift = (name, userId) => ({ _id: id(name), userId, startTime: at('07:00') });
  given({ ranges: aliVan, tasks: [job('a')], shifts: [shift('s1', ALI), shift('s2', SAM)] });
  await saveDriverIncomes(DAY);
  assert.deepEqual(by(ALI).crewIds, [ALI, SAM]);
});

test('what needs attention is saved for the office, and cleared when it is solved', async () => {
  const tasks = [job('a', { totalPrice: undefined })];
  given({ ranges: aliVan, tasks });
  await saveDriverIncomes(DAY);
  assert.equal(dayNotes[0].dateKey, DAY);
  assert.equal(dayNotes[0].failed.length, 1);
  tasks[0].totalPrice = 1200;
  await saveDriverIncomes(DAY);
  assert.deepEqual(dayNotes[1].failed, []);
});

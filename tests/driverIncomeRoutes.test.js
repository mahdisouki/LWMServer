/**
 * Who can read which income. The real routes, login check and queries run, without a database.
 * Run with: node --test tests/driverIncomeRoutes.test.js
 */
process.env.JWT_SECRET = 'test-only';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const jwt = require('jsonwebtoken');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const Payroll = require('../models/Payroll');
const { User } = require('../models/User');
const incomeService = require('../services/driverIncomeService');

const id = (n) => String(n).repeat(24);
const [ALI, SAM, BOB, BOSS, BROKER] = [1, 2, 3, 4, 5].map(id);
const person = (_id, roleType, role = [roleType]) => ({ _id, roleType, role, username: `user ${_id[0]}` });
const people = [
  person(ALI, 'Driver'), person(SAM, 'Helper'), person(BOB, 'Driver'),
  person(BOSS, 'Admin', ['HR']), person(BROKER, 'Broker'),
];
User.findById = async (_id) => people.find((user) => user._id === _id);

const income = (_id, ownerId, dateKey, more) => ({
  _id, ownerId, dateKey, payable: true, status: 'open', crewIds: [ownerId],
  routeValue: 1000, share: 500, costsTotal: 160.1, income: 339.9, jobs: [], costs: [], ...more,
});
let rows;
let filters;
const query = (found) => {
  const q = { lean: async () => structuredClone(found) };
  for (const name of ['select', 'sort', 'populate']) q[name] = () => q;
  q.skip = (n) => { found = found.slice(n); return q; };
  q.limit = (n) => { found = found.slice(0, n); return q; };
  return q;
};
const matches = (row, filter) => Object.entries(filter).every(([key, want]) => (want?.$gte
  ? row[key] >= want.$gte && row[key] <= want.$lte
  : String(row[key]) === String(want)));
DriverIncome.find = (filter) => { filters.push(filter); return query(rows.filter((row) => matches(row, filter))); };
DriverIncome.findById = (_id) => query(rows.filter((row) => row._id === _id)[0] || null);
DriverIncomeDay.find = () => query([{ dateKey: '2027-01-04', failed: [{ reason: 'Job price' }] }]);
Payroll.find = () => query([
  { userId: { _id: ALI, username: 'ali' }, startTime: new Date('2027-01-04T07:00:00Z'), totalSalary: 120.1 },
  { userId: { _id: SAM, username: 'sam' }, startTime: new Date('2027-01-04T07:00:00Z'), totalSalary: 90.2 },
  { userId: { _id: ALI, username: 'ali' }, startTime: new Date('2027-01-05T07:00:00Z'), totalSalary: 100 },
]);

const app = express();
app.use(express.json());
app.use('/api', require('../routes/driverIncome'));
let base;
test.before(async () => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  server.unref();
  base = `http://127.0.0.1:${server.address().port}/api`;
});
test.beforeEach(() => {
  filters = [];
  rows = [
    income(id('a'), ALI, '2027-01-04', { crewIds: [ALI, SAM] }),
    income(id('b'), ALI, '2027-01-05'),
    income(id('c'), ALI, '2027-02-01'),
    income(id('d'), BOB, '2027-01-04', { payable: false, crewIds: [] }),
  ];
});
async function call(who, path, method = 'GET') {
  const headers = who ? { authorization: `Bearer ${jwt.sign({ userId: who }, 'test-only')}` } : {};
  const res = await fetch(base + path, { method, headers });
  return { status: res.status, ...(await res.json()) };
}
const JAN = 'from=2027-01-01&to=2027-01-31';

test('only the office sees everybody, and only the crew has an own page', async () => {
  for (const [who, all, own, redo] of [
    [null, 401, 401, 401], [ALI, 403, 200, 403], [SAM, 403, 200, 403], [BROKER, 403, 403, 403], [BOSS, 200, 403, 200],
  ]) {
    incomeService.refreshDriverIncomes = async () => ({});
    assert.equal((await call(who, `/driver-income?${JAN}`)).status, all);
    assert.equal((await call(who, `/driver-income/me?${JAN}`)).status, own);
    assert.equal((await call(who, `/driver-income/${id('a')}/recalculate`, 'POST')).status, redo);
  }
});

test('an owner sees their own days and the total of the month', async () => {
  const body = await call(ALI, `/driver-income/me?${JAN}`);
  assert.deepEqual(body.incomes.map((row) => row.dateKey), ['2027-01-04', '2027-01-05']);
  assert.deepEqual(body.totals, { routeValue: 2000, share: 1000, costsTotal: 320.2, income: 679.8 });
});

test('asking for somebody else has no effect, and their staff see nothing', async () => {
  assert.equal((await call(SAM, `/driver-income/me?${JAN}&ownerId=${ALI}`)).incomes.length, 0);
  assert.ok(filters.every((filter) => String(filter.ownerId) === SAM && filter.payable === true));
});

test('a day that is only for comparison is not shown to the driver', async () => {
  assert.equal((await call(BOB, `/driver-income/me?${JAN}`)).incomes.length, 0);
});

test('the office sees the salaries of the van beside the income', async () => {
  const body = await call(BOSS, `/driver-income?${JAN}&ownerId=${ALI}`);
  assert.deepEqual(body.incomes[0].salaries.map((s) => s.totalSalary), [120.1, 90.2]);
  assert.equal(body.incomes[0].salaryTotal, 210.3);
  assert.equal(body.totals.income, 679.8);
  assert.equal(body.totals.salaryTotal, 310.3);
  assert.equal(body.needsAttention[0].dateKey, '2027-01-04');
});

test('the totals are of every page, not only the one shown', async () => {
  const body = await call(BOSS, `/driver-income?${JAN}&limit=1&page=2`);
  assert.equal(body.incomes.length, 1);
  assert.deepEqual(body.meta, { currentPage: 2, limit: 1, total: 3, count: 1 });
  assert.equal(body.totals.routeValue, 3000);
});

test('the office can filter paid and comparison days', async () => {
  assert.equal((await call(BOSS, `/driver-income?${JAN}&payable=false`)).incomes[0].ownerId, BOB);
  assert.equal((await call(BOSS, `/driver-income?${JAN}&status=paid`)).incomes.length, 0);
});

test('wrong input is refused', async () => {
  for (const query of [
    '', 'from=2027-01-01', 'from=x&to=y', 'from=2027-02-30&to=2027-03-01', 'from=2027-02-01&to=2027-01-01',
    'from=2026-01-01&to=2027-01-31', 'from[$gt]=1&to=2027-01-01', `${JAN}&status=x`, `${JAN}&ownerId=x`,
    `${JAN}&ownerId[$ne]=x`, `${JAN}&payable=x`,
  ]) {
    assert.equal((await call(BOSS, `/driver-income?${query}`)).status, 400, query);
  }
});

test('the office can calculate an open day again, but not an invoiced one', async () => {
  const days = [];
  incomeService.refreshDriverIncomes = async (day) => { days.push(day); return { failed: [] }; };
  assert.equal((await call(BOSS, `/driver-income/${id('a')}/recalculate`, 'POST')).status, 200);
  assert.deepEqual(days, ['2027-01-04']);
  rows[0].status = 'invoiced';
  assert.equal((await call(BOSS, `/driver-income/${id('a')}/recalculate`, 'POST')).status, 409);
  assert.equal((await call(BOSS, `/driver-income/${id('f')}/recalculate`, 'POST')).status, 404);
  assert.equal((await call(BOSS, '/driver-income/x/recalculate', 'POST')).status, 400);
  rows[0].status = 'open';
  incomeService.refreshDriverIncomes = async () => null;
  assert.equal((await call(BOSS, `/driver-income/${id('a')}/recalculate`, 'POST')).status, 500);
});

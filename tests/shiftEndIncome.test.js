/**
 * The income is calculated when a shift ends, and can never stop it from ending.
 * Run with: node --test tests/shiftEndIncome.test.js
 */
process.env.TZ = 'UTC'; // like the server
process.env.STRIPE_SECRET_KEY ||= 'test-only';
const test = require('node:test');
const assert = require('node:assert/strict');

const replace = (path, exports) => {
  const file = require.resolve(path);
  require.cache[file] = { id: file, filename: file, loaded: true, exports };
};
const scheduled = [];
replace('node-cron', { schedule: (...args) => scheduled.push(args) });
replace('../socket', { emitNotificationToUser: async () => {} });

const Payroll = require('../models/Payroll');
const Task = require('../models/Task');
const Expense = require('../models/Expense');
const PcnDamage = require('../models/PcnDamage');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const EndShiftRequest = require('../models/EndShiftRequest');
const Driver = require('../models/Driver');
const { User } = require('../models/User');
const endTimes = require('../services/payrollEndTimeService');
const routes = require('../services/routeOptimizerService');
const units = require('../services/unitAssignmentLogService');
const routeValues = require('../services/routeValueService');

const end = new Date('2027-01-04T17:00:00.000Z');
endTimes.resolvePayrollEndTimeFromJobs = async () => ({ ok: true, end });
endTimes.assertNoRemainingTasksOnTruckForDateKey = async () => ({ ok: true });
endTimes.getLastCompletedFinishDateForTruckDay = async () => ({ ok: true, end });
routes.getMapboxRouteWithTraffic = async () => ({ durationMin: 30 });
units.getAssignedForDayFromRanges = async () => ({});
// The income starts by reading the jobs of a day. This records which day, and can be made to fail.
let days = [];
let readJobs;
routeValues.getRouteValues = async (date) => {
  days.push(date.toISOString().slice(0, 10));
  return readJobs();
};

const { refreshDriverIncomes } = require('../services/driverIncomeService');
const payrollCtrl = require('../controllers/payrollCtrl');
const { autoEndShifts } = require('../cron/autoEndShifts');

const USER = '64b000000000000000000001';
const UNIT = '64b000000000000000000002';
const list = (rows = []) => ({
  select() { return this; },
  sort() { return this; },
  lean: async () => rows,
  then: (resolve) => resolve(rows),
});
let shift;
let openShifts;
test.beforeEach(() => {
  days = [];
  readJobs = async () => ({ routes: [], unassigned: [] });
  shift = {
    _id: 'p1', userId: { equals: () => true }, truckId: UNIT, pcnDamages: [],
    startTime: new Date('2027-01-04T07:00:00.000Z'),
    async save() { this.saved = true; },
    async populate() {},
  };
  openShifts = [];
  for (const Model of [Task, Expense, PcnDamage, DriverIncome, User]) Model.find = () => list();
  for (const name of ['../models/Fuel', '../models/TippingRequest', '../models/UnitAssignmentLogRange', '../models/Truck']) {
    require(name).find = () => list();
  }
  Payroll.find = (filter) => (filter.endTime === null ? list(openShifts.filter(
    ({ startTime }) => startTime >= filter.startTime.$gte && startTime <= filter.startTime.$lte)) : list());
  Payroll.findOne = async () => shift;
  DriverIncomeDay.updateOne = async () => {};
  User.findById = async () => ({ regularHours: 8, hourPrice: 100, extraHourPrice: 10, async save() {} });
  const coordinates = [0, 51];
  Driver.findById = () => list({ end_location: { coordinates } });
  Task.findOne = () => ({ sort() { return this; }, select: async () => ({ finishDate: end, location: { coordinates } }) });
});

async function call(action, req) {
  const res = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
  await action(req, res);
  return res;
}
const endShift = () => call(payrollCtrl.logEndTime, { user: { _id: USER }, body: { endTime: end.toISOString() } });
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test('a driver who ends the shift gets the same salary and answer, and the income is calculated', async () => {
  const res = await endShift();
  await settle();
  assert.equal(res.code, 200);
  assert.equal(res.body.message, 'End time logged and salary calculated successfully.');
  assert.deepEqual(Object.keys(res.body), ['message', 'payroll']);
  assert.equal(shift.totalSalary, 120);
  assert.deepEqual(days, ['2027-01-04']);
});

test('the office accepting a request the next day calculates the day of the shift', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-06T09:00:00.000Z') });
  EndShiftRequest.findById = async () => ({ status: 'Pending', payrollId: 'p1', userId: USER, truckId: UNIT, dateKey: '2027-01-04', async save() {} });
  const res = await call(payrollCtrl.acceptEndShiftRequest, { params: { requestId: 'r' }, user: { _id: USER } });
  await settle();
  assert.equal(res.code, 200);
  assert.deepEqual(days, ['2027-01-04']);
});

test('the shift still ends when the income fails', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  readJobs = async () => { throw new Error('no database'); };
  const res = await endShift();
  await settle();
  assert.equal(res.code, 200);
  assert.equal(shift.saved, true);
  assert.match(String(log.mock.calls[0].arguments), /2027-01-04.*no database/);
});

test('the shift does not wait for a slow income', async () => {
  let finish;
  readJobs = () => new Promise((resolve) => { finish = () => resolve({ routes: [], unassigned: [] }); });
  const res = await endShift();
  assert.equal(res.code, 200);
  await settle();
  finish();
});

test('a refused shift end does not calculate an income', async () => {
  shift.startTime = new Date('2027-01-04T18:00:00.000Z');
  assert.equal((await endShift()).code, 400);
  await settle();
  assert.deepEqual(days, []);
});

test('runs of one day follow each other, so that an older one never overwrites a newer one', async () => {
  let running = 0;
  readJobs = async () => {
    assert.equal(++running, 1);
    await settle();
    running -= 1;
    return { routes: [], unassigned: [] };
  };
  const first = refreshDriverIncomes('2027-01-04');
  await new Promise(setImmediate);
  await Promise.all([first, ...Array.from({ length: 5 }, () => refreshDriverIncomes('2027-01-04'))]);
  // One that was running, and one for everybody who asked after it had started
  assert.deepEqual(days, ['2027-01-04', '2027-01-04']);
});

test('what needs the attention of the office is logged', async (t) => {
  const log = t.mock.method(console, 'warn', () => {});
  readJobs = async () => ({ routes: [], unassigned: [{ taskId: 't1', orderNumber: '55' }] });
  await refreshDriverIncomes('2027-01-04');
  assert.match(String(log.mock.calls[0].arguments), /2027-01-04.*55/);
});

test('open shifts are closed at 23:00 London time, on their own day', async (t) => {
  assert.deepEqual(scheduled.map(([time, , options]) => [time, options]), [['0 23 * * *', { timezone: 'Europe/London' }]]);
  process.env.MAPBOX_API_KEY = 'test-only';
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T23:00:00.000Z') });
  openShifts = [shift, { ...shift, _id: 'yesterday', startTime: new Date('2027-01-03T07:00:00.000Z') }];
  const ended = t.mock.method(payrollCtrl, 'logEndTime');
  await autoEndShifts();
  assert.equal(ended.mock.callCount(), 1);
  assert.equal(shift.saved, true);
  assert.deepEqual([...new Set(days)], ['2027-01-04']);
});

test('the nightly run calculates the day also when no shift was open', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2027-01-04T23:00:00.000Z') });
  await autoEndShifts();
  assert.deepEqual(days, ['2027-01-04']);
});

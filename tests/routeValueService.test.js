/**
 * Which jobs count for which company van. No database: the model queries are replaced.
 * Run with: node --test tests/routeValueService.test.js
 */
process.env.CANCELLED_VAN_TRUCK_ID = 'holding';
const test = require('node:test');
const assert = require('node:assert/strict');
const Task = require('../models/Task');
const Range = require('../models/UnitAssignmentLogRange');
const { User } = require('../models/User');
const { getRouteValues } = require('../services/routeValueService');
const { calculateDriverIncome } = require('../services/driverIncomeCalc');

const DAY = '2027-01-04';
const at = (time, day = DAY) => new Date(`${day}T${time}:00.000Z`);
const query = (rows) => ({
  select() { return this; },
  sort() { return this; },
  lean: async () => rows,
});

let taskFilter;
function given({ tasks, ranges, owners = [] }) {
  Task.find = (filter) => { taskFilter = filter; return query(tasks); };
  Range.find = () => query([...ranges].sort((a, b) => a.startAt - b.startAt));
  User.find = () => query(owners);
}
const job = (_id, more) => ({
  _id, orderNumber: _id, truckId: 'unit1', taskStatus: 'Completed', totalPrice: 120, ...more,
});
const range = (type, refId, startAt, endAt = null, truckId = 'unit1') => ({
  truckId, type, refId, startAt, endAt,
});
const before = at('08:00', '2026-12-01');
const summary = ({ routes }) =>
  Object.fromEntries(routes.map((r) => [r.ownerId, r.jobs.map((j) => j.taskId)]));

test('a driver change at midday gives each owner only their own jobs', async () => {
  given({
    tasks: [job('a', { finishDate: at('10:00') }), job('b', { finishDate: at('15:00') })],
    ranges: [range('driver', 'ali', before, at('12:00')), range('driver', 'bob', at('12:00'))],
  });
  assert.deepEqual(summary(await getRouteValues(DAY)), { ali: ['a'], bob: ['b'] });
});

test('a driver replaced without being taken off no longer counts', async () => {
  // Changing the driver on the unit leaves the old assignment open
  given({
    tasks: [job('a', { finishDate: at('10:00') })],
    ranges: [
      range('driver', 'ali', before),
      range('driver', 'bob', at('08:00', '2026-12-10'), at('18:00', '2026-12-20')),
    ],
  });
  const result = await getRouteValues(DAY);
  assert.deepEqual(result.routes, []);
  assert.equal(result.unassigned.length, 1);
});

test('the company that owns the van gets the jobs, whoever drives it', async () => {
  given({
    tasks: [job('a', { finishDate: at('10:00') })],
    ranges: [range('driver', 'sam', before), range('van', 'van1', before)],
    owners: [{ _id: 'ali', subcontractorVan: 'van1' }],
  });
  const { routes } = await getRouteValues(DAY);
  assert.equal(routes[0].ownerId, 'ali');
  assert.equal(routes[0].jobs[0].driverId, 'sam');
});

test('a cancelled job with a fee counts for its original van', async () => {
  given({
    tasks: [
      job('a', {
        taskStatus: 'Cancelled', truckId: 'holding', cancelledFromTruckId: 'unit1',
        cancellationFee: 60, totalPrice: 1200, cancelledAt: at('10:00'),
      }),
    ],
    ranges: [range('driver', 'ali', before, at('12:00')), range('driver', 'bob', at('12:00'))],
  });
  const { routes } = await getRouteValues(DAY);
  assert.equal(routes[0].ownerId, 'ali');
  assert.equal(routes[0].jobs[0].kind, 'cancellation');
  assert.equal(routes[0].jobs[0].incVat, 60);
  assert.equal(calculateDriverIncome({ jobs: routes[0].jobs }).income, 25);
  assert.equal(calculateDriverIncome({ jobs: routes[0].jobs, includesVat: true }).income, 30);
});

test('a completed job whose failed payment was paid later keeps its van', async () => {
  given({
    tasks: [job('a', { truckId: undefined, cancelledFromTruckId: 'unit1', finishDate: at('10:00') })],
    ranges: [range('driver', 'ali', before)],
  });
  assert.deepEqual(summary(await getRouteValues(DAY)), { ali: ['a'] });
});

test('a job whose driver is unknown is reported, not lost', async () => {
  given({
    tasks: [
      job('a', { truckId: 'holding' }),
      job('b', { truckId: undefined }),
      job('c', { finishDate: at('10:00') }),
    ],
    ranges: [],
  });
  const result = await getRouteValues(DAY);
  assert.deepEqual(result.unassigned.map((j) => j.taskId), ['a', 'b', 'c']);
});

test('a job finished before the first driver of the day was entered goes to that driver', async () => {
  given({
    tasks: [job('a', { finishDate: at('08:30') })],
    ranges: [range('driver', 'ali', at('09:00'))],
  });
  assert.deepEqual(summary(await getRouteValues(DAY)), { ali: ['a'] });
});

test('a job completed on another day, or without a time, goes to the last driver of its day', async () => {
  given({
    tasks: [job('a', { finishDate: at('09:00', '2027-01-06') }), job('b')],
    ranges: [range('driver', 'ali', before, at('12:00')), range('driver', 'bob', at('12:00'))],
  });
  assert.deepEqual(summary(await getRouteValues(DAY)), { bob: ['a', 'b'] });
});

test('a refund does not change the value, and one unit can be asked for', async () => {
  given({
    tasks: [
      job('a', { paymentStatus: 'refunded', finishDate: at('10:00') }),
      job('b', { truckId: 'unit2', finishDate: at('10:00') }),
    ],
    ranges: [range('driver', 'ali', before), range('driver', 'bob', before, null, 'unit2')],
  });
  const { routes } = await getRouteValues(DAY, { truckId: 'unit1' });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].jobs[0].incVat, 120);
});

test('only completed jobs and cancellation fees of that day are read, without broker jobs', async () => {
  given({ tasks: [], ranges: [] });
  await getRouteValues(DAY);
  assert.deepEqual(taskFilter, {
    date: { $gte: at('00:00'), $lte: new Date(`${DAY}T23:59:59.999Z`) },
    createdByType: { $ne: 'broker' },
    brokerId: null,
    $or: [
      { taskStatus: 'Completed' },
      { taskStatus: { $in: ['Cancelled', 'Cancelled_Attended'] }, cancellationFee: { $gt: 0 } },
    ],
  });
});

/**
 * The cancellation fee, and the van a cancelled job came from. No database.
 * Run with: node --test tests/cancellationFee.test.js
 */
process.env.CANCELLED_VAN_TRUCK_ID = 'holding';
const test = require('node:test');
const assert = require('node:assert/strict');
const Task = require('../models/Task');
const Truck = require('../models/Truck');
const { parseCancellationFee, prepareStatusChange } = require('../services/cancellationFeeService');
const { syncCancelledVanAssignment } = require('../services/cancelledVanAssignment');

test('the fee is optional, and must be an amount in pounds', () => {
  for (const empty of [undefined, null, '', ' ']) assert.equal(parseCancellationFee(empty), undefined);
  assert.equal(parseCancellationFee(0), 0);
  assert.equal(parseCancellationFee('60.50'), 60.5);
  for (const wrong of [-1, 'abc', NaN, Infinity, true, [60], {}]) {
    assert.throws(() => parseCancellationFee(wrong), /Cancellation fee/, String(wrong));
  }
});

test('a new cancellation gets a time and drops an old fee; a repeated one keeps both', async () => {
  const calls = [];
  Task.updateMany = async (...args) => calls.push(args);
  await prepareStatusChange(['a'], 'Cancelled');
  const [filter, update] = calls[0];
  assert.deepEqual(filter.taskStatus, { $nin: ['Cancelled', 'Cancelled_Attended'] });
  assert.ok(update.$set.cancelledAt instanceof Date);
  assert.deepEqual(update.$unset, { cancellationFee: 1 });
});

test('a job that is no longer cancelled loses its fee', async () => {
  const calls = [];
  Task.updateMany = async (...args) => calls.push(args);
  await prepareStatusChange(['a'], 'New');
  assert.deepEqual(calls, [
    [{ _id: { $in: ['a'] } }, { $unset: { cancellationFee: 1, cancelledAt: 1 } }],
  ]);
});

const fakeTruck = (tasks = {}) => ({
  tasks: new Map(Object.entries(tasks)), markModified() {}, async save() {},
});

test('the original van is saved when the job is parked, and cleared when it leaves', async () => {
  const trucks = {
    holding: fakeTruck(),
    unit1: fakeTruck({ '2027-01-04': [{ taskId: 'parked', type: 'task', order: 0 }] }),
  };
  const updates = [];
  Truck.findById = async (id) => trucks[id];
  Task.updateOne = async (_, update) => updates.push(update);
  require('../controllers/dailySheetController').updateExistingDailySheets = async () => {};

  const task = { _id: 'parked', taskStatus: 'Cancelled', truckId: 'unit1', date: new Date('2027-01-04') };
  await syncCancelledVanAssignment(task);
  assert.deepEqual(updates.pop(), { $set: { truckId: 'holding', cancelledFromTruckId: 'unit1' } });
  assert.equal(task.truckId, 'holding');

  await syncCancelledVanAssignment(task);
  assert.equal(updates.length, 0, 'a second cancel must not overwrite the original van');

  task.taskStatus = 'New';
  await syncCancelledVanAssignment(task);
  assert.deepEqual(updates.pop(), { $unset: { truckId: 1, cancelledFromTruckId: 1 } });
  assert.equal(task.truckId, null);

  // A failed payment that is paid later: the crew did this job
  await syncCancelledVanAssignment({ ...task, taskStatus: 'Completed', truckId: 'holding' });
  assert.deepEqual(updates.pop(), { $unset: { truckId: 1 } });
});

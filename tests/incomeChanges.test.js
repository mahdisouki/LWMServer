/**
 * A change to a job, a cost or a van updates the saved income of its day.
 * The database is replaced below mongoose, so that the real hooks run.
 * Run with: node --test tests/incomeChanges.test.js
 */
process.env.STRIPE_SECRET_KEY ||= 'test-only';
const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Task = require('../models/Task');
const Expense = require('../models/Expense');
const Fuel = require('../models/Fuel');
const PcnDamage = require('../models/PcnDamage');
const TippingRequest = require('../models/TippingRequest');
const UnitAssignmentLogRange = require('../models/UnitAssignmentLogRange');
const DriverIncome = require('../models/DriverIncome');
const incomes = require('../services/driverIncomeService');
const changes = require('../services/incomeChanges');

const ID = new mongoose.Types.ObjectId();
const day = (d) => new Date(`2027-01-0${d}T00:00:00.000Z`);
let refreshed;
let stored;
let saved; // the days that have an income

function replaceDatabase(Model) {
  Object.assign(Model.collection, {
    find: () => ({ toArray: async () => stored.map((row) => ({ ...row, _id: ID })) }),
    findOne: async () => ({ ...stored[0], _id: ID }),
    insertOne: async (row) => { stored = [row]; return { insertedId: row._id }; },
    updateOne: async (_, { $set }) => { Object.assign(stored[0], $set); return { matchedCount: 1, modifiedCount: 1 }; },
    updateMany: async (_, { $set }) => { Object.assign(stored[0], $set); return { matchedCount: 1, modifiedCount: 1 }; },
    findOneAndUpdate: async (_, { $set }) => { Object.assign(stored[0], $set); return { ...stored[0], _id: ID }; },
    findOneAndDelete: async () => stored.pop(),
    deleteMany: async () => { stored = []; return { deletedCount: 1 }; },
  });
}
[Task, Expense, Fuel, PcnDamage, TippingRequest, UnitAssignmentLogRange].forEach(replaceDatabase);
DriverIncome.exists = async ({ dateKey }) => (saved.includes(dateKey) ? { _id: 1 } : null);
incomes.refreshDriverIncomes = async (key) => { refreshed.push(key); };

test.beforeEach(() => {
  refreshed = [];
  saved = ['2027-01-04', '2027-01-06'];
  stored = [{ date: day(4), createdAt: day(4), taskStatus: 'Completed' }];
});
const updated = async () => { await changes.flush(); return refreshed.sort(); };

test('changing what a job is worth, its status, van or cash updates its day', async () => {
  for (const update of [
    { totalPrice: 10 }, { $set: { taskStatus: 'Cancelled' } }, { $set: { cancellationFee: 5 } },
    { truckId: ID }, { $unset: { cashReceivedBy: '' } }, { $inc: { cashReceived: 5 } },
  ]) {
    refreshed = [];
    await Task.findByIdAndUpdate(ID, update);
    assert.deepEqual(await updated(), ['2027-01-04'], JSON.stringify(update));
  }
});

test('other job changes, and refunds, do nothing', async () => {
  await Task.updateOne({ _id: ID }, { $set: { paymentStatus: 'Refunded', 'paidAmount.amount': 5 } });
  await Task.updateMany({}, { $push: { clientObjectPhotos: 'x' } });
  assert.deepEqual(await updated(), []);
});

test('moving a job or a cost to another day updates both days', async () => {
  await Task.updateOne({ _id: ID }, { date: day(6) });
  assert.deepEqual(await updated(), ['2027-01-04', '2027-01-06']);

  refreshed = [];
  stored = [{ driverId: ID, amount: 5, reason: 'x', date: day(4) }];
  const expense = await Expense.findById(ID);
  expense.date = day(6);
  await expense.save();
  assert.deepEqual(await updated(), ['2027-01-04', '2027-01-06']);
});

test('adding, changing and deleting a cost updates its day', async () => {
  await Expense.create({ driverId: ID, amount: 5, reason: 'x', date: day(4) });
  assert.deepEqual(await updated(), ['2027-01-04']);
  refreshed = [];
  stored = [{ driverId: ID, amount: 5, date: day(4) }];
  const fuel = await Fuel.findById(ID).select('amount');
  fuel.amount = 9;
  await fuel.save();
  assert.deepEqual(await updated(), ['2027-01-04']);
  refreshed = [];
  await Fuel.findByIdAndDelete(ID);
  assert.deepEqual(await updated(), ['2027-01-04']);
});

test('a fine counts on the day it was entered, and a tip on its own day', async () => {
  stored = [{ deductedFromUserId: ID, reason: 'x', amount: 5, createdAt: day(4) }];
  const fine = await PcnDamage.findById(ID);
  fine.amount = 65;
  await fine.save();
  assert.deepEqual(await updated(), ['2027-01-04']);
  refreshed = [];
  stored = [{ status: 'Pending', createdAt: day(4), tipdate: day(6) }];
  await TippingRequest.findByIdAndUpdate(ID, { status: 'Accepted' });
  assert.deepEqual(await updated(), ['2027-01-06']);
});

test('a van change updates the day it happened', async () => {
  await UnitAssignmentLogRange.create({ truckId: ID, type: 'driver', refId: ID, startAt: day(4) });
  assert.deepEqual(await updated(), ['2027-01-04']);
});

test('a day without a saved income is left alone', async () => {
  stored = [{ date: day(5) }];
  await Task.updateOne({ _id: ID }, { totalPrice: 1 });
  assert.deepEqual(await updated(), []);
});

test('many changes of one day are one update', async () => {
  for (let i = 0; i < 5; i += 1) await Task.updateOne({ _id: ID }, { totalPrice: i });
  assert.deepEqual(await updated(), ['2027-01-04']);
});

test('a job or cost is still saved when the income cannot be updated', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const { find } = Task.collection;
  Task.collection.find = () => { throw new Error('read failed'); };
  await Task.updateOne({ _id: ID }, { totalPrice: 77 });
  Task.collection.find = find;
  assert.equal(stored[0].totalPrice, 77);
  assert.equal(log.mock.callCount() > 0, true);
});

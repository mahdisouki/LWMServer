const Task = require('../models/Task');
const Expense = require('../models/Expense');
const Fuel = require('../models/Fuel');
const TippingRequest = require('../models/TippingRequest');
const PcnDamage = require('../models/PcnDamage');
const Payroll = require('../models/Payroll');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const { User, STAFF_TYPES } = require('../models/User');
const { getDayBounds } = require('./unitAssignmentLogService');
const { getRouteValues } = require('./routeValueService');
const { calculateDriverIncome, DEFAULT_PERCENTAGE } = require('./driverIncomeCalc');
const { idOf, timeOnDay, loadVanDay } = require('./vanDayService');

/** Exact to the penny. */
const addUp = (values) => values.reduce((sum, value) => sum + Math.round(value * 100), 0) / 100;

/**
 * Everything that is taken off the income of a day: what LWM paid for the van, fines, and the
 * customer cash that somebody in the van kept. Fines count on the day they were entered, like in
 * the payroll. Tips use the same rule as the Blue Sheet.
 */
async function findCosts(day) {
  const onDay = { $gte: day.startOfDay, $lte: day.endOfDay };
  const [expenses, fuel, tips, fines, cashJobs] = await Promise.all([
    Expense.find({ date: onDay, amount: { $ne: 0 } }).lean(),
    Fuel.find({ date: onDay, amount: { $ne: 0 } }).lean(),
    TippingRequest.find({
      status: 'Accepted',
      price: { $gt: 0 },
      $or: [{ tipdate: onDay }, { tipdate: null, createdAt: onDay }],
    }).lean(),
    PcnDamage.find({ createdAt: onDay, amount: { $gt: 0 } }).lean(),
    Task.find({ date: onDay, cashReceived: { $gt: 0 }, cashReceivedBy: { $ne: null } })
      .select('cashReceived cashReceivedBy finishDate')
      .lean(),
  ]);

  const cost = (kind, row, { amount, userId, truckId, times }) => ({
    kind,
    refId: idOf(row._id),
    amount,
    userId: idOf(userId),
    truckId: idOf(truckId),
    time: timeOnDay(times, day),
  });
  return [
    ...expenses.map((row) =>
      cost('expense', row, { amount: row.amount, userId: row.driverId, times: [row.date] }),
    ),
    ...fuel.map((row) =>
      cost('fuel', row, {
        amount: row.amount,
        userId: row.driverId,
        truckId: row.truckId,
        times: [row.date, row.time],
      }),
    ),
    ...tips.map((row) =>
      cost('tipping', row, {
        amount: row.price,
        userId: row.userId,
        truckId: row.truckId,
        times: [row.tipdate, row.createdAt],
      }),
    ),
    ...fines.map((row) =>
      cost('pcn', row, {
        amount: row.amount,
        userId: row.deductedFromUserId,
        times: [row.createdAt],
      }),
    ),
    ...cashJobs.map((row) =>
      cost('cash', row, {
        amount: row.cashReceived,
        userId: row.cashReceivedBy,
        times: [row.finishDate],
      }),
    ),
  ];
}

/** The jobs and costs of each owner and unit, including those who worked without either. */
async function groupDay(day, { vanOwners, unitOf }) {
  const [{ routes, unassigned }, costs, shifts] = await Promise.all([
    getRouteValues(day.startOfDay, { vanOwners }),
    findCosts(day),
    Payroll.find({ startTime: { $gte: day.startOfDay, $lte: day.endOfDay } })
      .select('userId startTime')
      .lean(),
  ]);
  const people = [...costs, ...shifts].map(({ userId }) => idOf(userId)).filter(Boolean);
  const truckIds = [...new Set(costs.map(({ truckId }) => truckId).filter(Boolean))];
  const userIds = [...new Set(people)];
  const vanDay = await loadVanDay(day, { truckIds, userIds, vanOwners });
  const owners = new Set(
    (
      await User.find({ _id: { $in: userIds }, staffType: STAFF_TYPES.SUBCONTRACTOR_OWNER })
        .select('_id')
        .lean()
    ).map(({ _id }) => idOf(_id)),
  );

  const groups = new Map();
  const groupOf = (ownerId, truckId, vanId = null) => {
    const key = `${ownerId}:${truckId}`;
    if (!groups.has(key)) {
      groups.set(key, { ownerId, truckId, vanId, crew: new Set(), jobs: [], costs: [] });
    }
    const group = groups.get(key);
    group.vanId = group.vanId || vanId;
    return group;
  };
  routes.forEach(({ ownerId, truckId, jobs }) =>
    groupOf(ownerId, truckId, jobs[0].vanId).jobs.push(...jobs),
  );

  for (const { userId, startTime } of shifts) {
    const van = vanDay.ownerOfPerson(idOf(userId), startTime);
    if (van?.onDay && van.ownerId) {
      groupOf(van.ownerId, van.truckId, van.vanId).crew.add(idOf(userId));
    }
  }

  const unassignedCosts = [];
  for (const { userId, truckId, time, ...cost } of costs) {
    const onUnit = truckId && vanDay.ownerOfUnit(truckId, time);
    let van = onUnit?.ownerId ? onUnit : vanDay.ownerOfPerson(userId, time);
    // An extra driver who was taken off the unit later is no longer in the history
    if (!onUnit?.ownerId && !van?.onDay) van = unitOf.get(userId) || van;

    const item = { ...cost, userId };
    if (van?.ownerId) groupOf(van.ownerId, van.truckId, van.vanId).costs.push(item);
    else if (owners.has(userId)) groupOf(userId, null).costs.push(item);
    else unassignedCosts.push(item);
  }
  return { groups, groupOf, unassigned: { jobs: unassigned, costs: unassignedCosts } };
}

/** What the saved records know about the day, and today's profiles and units may not. */
function readHistory(records) {
  const vanOwners = new Map();
  const unitOf = new Map();
  for (const { vanId, payable, ownerId, truckId, costs } of records) {
    const van = { ownerId: idOf(ownerId), truckId: idOf(truckId), vanId: idOf(vanId) };
    if (vanId && (payable || !vanOwners.has(van.vanId))) {
      vanOwners.set(van.vanId, payable ? van.ownerId : null);
    }
    if (truckId) (costs || []).forEach(({ userId }) => unitOf.set(idOf(userId), van));
  }
  return { vanOwners, unitOf };
}

async function findProfiles(ownerIds) {
  const users = await User.find({ _id: { $in: ownerIds } })
    .select('staffType routePercentage routeValueIncludesVat')
    .lean();
  return new Map(
    users.map((user) => [
      idOf(user._id),
      {
        percentage: user.routePercentage ?? DEFAULT_PERCENTAGE,
        includesVat: user.routeValueIncludesVat === true,
        payable: user.staffType === STAFF_TYPES.SUBCONTRACTOR_OWNER,
      },
    ]),
  );
}

/** Returns false when the record is no longer open. */
async function saveOpenRecord(van, terms, amounts, isRetry = false) {
  const { crewIds, jobs, routeValue, share, costs, costsTotal, income } = amounts;
  try {
    await DriverIncome.findOneAndUpdate(
      { ...van, status: 'open' },
      {
        $set: { crewIds, jobs, routeValue, share, costs, costsTotal, income },
        $setOnInsert: terms,
      },
      { upsert: true, runValidators: true },
    );
    return true;
  } catch (error) {
    if (error.code !== 11000) throw error;
    // The record exists already. Either another run has just made it, and then it can be updated,
    // or it is no longer open.
    return isRetry ? false : saveOpenRecord(van, terms, amounts, true);
  }
}

/** Keeps the difference for the next invoice. Counted by the database, from what it has now. */
async function saveCorrection(record, newIncome) {
  const settled = { $add: ['$income', { $ifNull: ['$corrected', 0] }] };
  await DriverIncome.updateOne({ _id: record._id, status: { $ne: 'open' } }, [
    { $set: { correction: { $round: [{ $subtract: [newIncome, settled] }, 2] } } },
  ]);
}

/** Keeps what the office must look at, so that it is shown beside the income. */
async function saveAttention({ dateKey, locked, failed, unassigned }) {
  const lists = {
    failed,
    unassignedJobs: unassigned.jobs,
    unassignedCosts: unassigned.costs,
    changedAfterInvoice: locked.filter(({ newIncome }) => newIncome !== undefined),
  };
  const needsAttention = Object.values(lists).some((list) => list.length > 0);
  if (needsAttention) {
    console.warn(`[Driver Income] ${dateKey} needs attention:`, JSON.stringify(lists));
  }
  await DriverIncomeDay.updateOne(
    { dateKey },
    { $set: { ...lists, needsAttention } },
    { upsert: true },
  );
}

/**
 * Calculates and saves the income of every van on a day. It can be run again at any time: open
 * records are updated, and invoiced, paid and debt records never change.
 *
 * @param {string|Date} date
 * @returns {Promise<object>} what was saved, and what needs attention: `locked` records that did
 *   not change, `failed` vans with a wrong amount, and `unassigned` jobs and costs without an
 *   owner. The last two must be shown to the office. So must a locked record with a
 *   `newIncome`: something changed after the invoice.
 */
async function saveDriverIncomes(date) {
  const day = getDayBounds(date);
  const dateKey = day.startOfDay.toISOString().slice(0, 10);
  const records = await DriverIncome.find({ dateKey }).lean();
  const { groups, groupOf, unassigned } = await groupDay(day, readHistory(records));
  const existing = new Map();
  for (const record of records) {
    const group = groupOf(idOf(record.ownerId), idOf(record.truckId), idOf(record.vanId));
    existing.set(group, record); // also clears a record whose jobs moved to another van
  }
  const profiles = await findProfiles([...groups.values()].map(({ ownerId }) => ownerId));

  const result = { dateKey, saved: [], locked: [], failed: [], unassigned };
  for (const group of groups.values()) {
    const { ownerId, truckId, vanId, crew, jobs, costs } = group;
    const van = { ownerId, truckId, dateKey };
    const record = existing.get(group);
    const { percentage, includesVat, payable } = record || profiles.get(ownerId) || {};
    let amounts;
    try {
      amounts = calculateDriverIncome({ jobs, costs, percentage, includesVat });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      result.failed.push({ ...van, reason: error.message });
      continue;
    }
    amounts.crewIds = [...crew];
    amounts.costs.forEach((cost, index) => Object.assign(cost, { userId: costs[index].userId }));
    if (record && record.status !== 'open') {
      const income = addUp([record.income, record.corrected || 0]);
      const correction = addUp([amounts.income, -income]);
      if (correction !== (record.correction || 0)) await saveCorrection(record, amounts.income);
      result.locked.push({ ...van, income, ...(correction && { newIncome: amounts.income }) });
      continue;
    }
    const terms = {
      vanId,
      percentage: amounts.percentage,
      includesVat: amounts.includesVat,
      payable: payable === true,
    };
    const isSaved = await saveOpenRecord(van, terms, amounts);
    if (isSaved) result.saved.push({ ...van, income: amounts.income });
    else result.locked.push(van);
  }
  await saveAttention(result);
  return result;
}

const waiting = new Map();
let lastRun = Promise.resolve();

/**
 * Brings the income of a day up to date in the background. It never throws, so it can be called
 * from anything that must not fail because of the income. Runs follow each other, so that an
 * older one cannot overwrite a newer one. Calls share a run that has not started yet.
 *
 * @param {string|Date} date
 * @returns {Promise<object|null>} see saveDriverIncomes, or null when it failed
 */
function refreshDriverIncomes(date) {
  const day = getDayBounds(date).startOfDay;
  const key = day.getTime();
  if (waiting.has(key)) return waiting.get(key);

  const run = lastRun.then(async () => {
    waiting.delete(key);
    try {
      const result = await saveDriverIncomes(day);
      const { dateKey, saved, locked } = result;
      console.log(`[Driver Income] ${dateKey}: saved=${saved.length}, locked=${locked.length}`);
      return result;
    } catch (error) {
      console.error(
        `[Driver Income] Failed for ${day.toJSON()?.slice(0, 10)}: ${error.message}`,
        error,
      );
      return null;
    }
  });
  waiting.set(key, run);
  lastRun = run;
  return run;
}

module.exports = { saveDriverIncomes, refreshDriverIncomes };

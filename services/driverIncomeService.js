const Task = require('../models/Task');
const Expense = require('../models/Expense');
const Fuel = require('../models/Fuel');
const TippingRequest = require('../models/TippingRequest');
const PcnDamage = require('../models/PcnDamage');
const Payroll = require('../models/Payroll');
const DriverIncome = require('../models/DriverIncome');
const { User, STAFF_TYPES } = require('../models/User');
const { getDayBounds } = require('./unitAssignmentLogService');
const { getRouteValues } = require('./routeValueService');
const { calculateDriverIncome, DEFAULT_PERCENTAGE } = require('./driverIncomeCalc');
const { idOf, timeOnDay, loadVanDay } = require('./vanDayService');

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
async function groupDay(day) {
  const [{ routes, unassigned }, costs, shifts] = await Promise.all([
    getRouteValues(day.startOfDay),
    findCosts(day),
    Payroll.find({ startTime: { $gte: day.startOfDay, $lte: day.endOfDay } })
      .select('userId startTime')
      .lean(),
  ]);
  const people = [...costs, ...shifts].map(({ userId }) => idOf(userId)).filter(Boolean);
  const truckIds = [...new Set(costs.map(({ truckId }) => truckId).filter(Boolean))];
  const userIds = [...new Set(people)];
  const vanDay = await loadVanDay(day, { truckIds, userIds });
  const owners = new Set(
    (
      await User.find({ _id: { $in: userIds }, staffType: STAFF_TYPES.SUBCONTRACTOR_OWNER })
        .select('_id')
        .lean()
    ).map(({ _id }) => idOf(_id)),
  );

  const groups = new Map();
  const groupOf = (ownerId, truckId) => {
    const key = `${ownerId}:${truckId}`;
    if (!groups.has(key)) groups.set(key, { ownerId, truckId, jobs: [], costs: [] });
    return groups.get(key);
  };
  routes.forEach(({ ownerId, truckId, jobs }) => groupOf(ownerId, truckId).jobs.push(...jobs));

  for (const { userId, startTime } of shifts) {
    const van = vanDay.ownerOfPerson(idOf(userId), startTime);
    if (van?.onDay && van.ownerId) groupOf(van.ownerId, van.truckId);
  }

  const unassignedCosts = [];
  for (const { userId, truckId, time, ...cost } of costs) {
    const onUnit = truckId && vanDay.ownerOfUnit(truckId, time);
    const van = onUnit?.ownerId ? onUnit : vanDay.ownerOfPerson(userId, time);
    if (van?.ownerId) groupOf(van.ownerId, van.truckId).costs.push(cost);
    else if (owners.has(userId)) groupOf(userId, null).costs.push(cost);
    else unassignedCosts.push({ ...cost, userId });
  }
  return { groups, groupOf, unassigned: { jobs: unassigned, costs: unassignedCosts } };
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
async function saveOpenRecord({ ownerId, truckId, dateKey }, terms, amounts, isRetry = false) {
  const { jobs, routeValue, share, costs, costsTotal, income } = amounts;
  try {
    await DriverIncome.findOneAndUpdate(
      { ownerId, truckId, dateKey, status: 'open' },
      {
        $set: { jobs, routeValue, share, costs, costsTotal, income },
        $setOnInsert: terms,
      },
      { upsert: true, runValidators: true },
    );
    return true;
  } catch (error) {
    if (error.code !== 11000) throw error;
    // The record exists already. Either another run has just made it, and then it can be updated,
    // or it is no longer open.
    return isRetry ? false : saveOpenRecord({ ownerId, truckId, dateKey }, terms, amounts, true);
  }
}

/**
 * Calculates and saves the income of every van on a day. It can be run again at any time: open
 * records are updated, and invoiced, paid and debt records never change.
 *
 * @param {string|Date} date
 * @returns {Promise<object>} what was saved, and what needs attention: `locked` records that did
 *   not change, `failed` vans with a wrong amount, and `unassigned` jobs and costs without an
 *   owner. The last two must be shown to the office.
 */
async function saveDriverIncomes(date) {
  const day = getDayBounds(date);
  const dateKey = day.startOfDay.toISOString().slice(0, 10);
  const existing = new Map();
  const { groups, groupOf, unassigned } = await groupDay(day);
  for (const record of await DriverIncome.find({ dateKey }).lean()) {
    const group = groupOf(idOf(record.ownerId), idOf(record.truckId));
    existing.set(group, record); // also clears a record whose jobs moved to another van
  }
  const profiles = await findProfiles([...groups.values()].map(({ ownerId }) => ownerId));

  const result = { dateKey, saved: [], locked: [], failed: [], unassigned };
  for (const group of groups.values()) {
    const { ownerId, truckId, jobs, costs } = group;
    const van = { ownerId, truckId, dateKey };
    const record = existing.get(group);
    if (record && record.status !== 'open') {
      result.locked.push(van);
      continue;
    }
    const { percentage, includesVat, payable } = record || profiles.get(ownerId) || {};
    let amounts;
    try {
      amounts = calculateDriverIncome({ jobs, costs, percentage, includesVat });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      result.failed.push({ ...van, reason: error.message });
      continue;
    }
    const terms = {
      percentage: amounts.percentage,
      includesVat: amounts.includesVat,
      payable: payable === true,
    };
    const isSaved = await saveOpenRecord(van, terms, amounts);
    if (isSaved) result.saved.push({ ...van, income: amounts.income });
    else result.locked.push(van);
  }
  return result;
}

module.exports = { saveDriverIncomes };

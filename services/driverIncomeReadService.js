const mongoose = require('mongoose');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const Payroll = require('../models/Payroll');
const { getDayBounds } = require('./unitAssignmentLogService');
const driverIncomeService = require('./driverIncomeService');
const { idOf } = require('./vanDayService');

const STATUSES = DriverIncome.schema.path('status').enumValues;
const MAX_DAYS = 366;
const MAX_PAGE_SIZE = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const AMOUNTS = ['routeValue', 'share', 'costsTotal', 'income'];

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Exact to the penny. */
const addUp = (values) => values.reduce((sum, value) => sum + Math.round(value * 100), 0) / 100;

const sumAmounts = (rows) =>
  Object.fromEntries(AMOUNTS.map((name) => [name, addUp(rows.map((row) => row[name]))]));

const isDateKey = (value) =>
  typeof value === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  getDayBounds(value).startOfDay.toJSON()?.slice(0, 10) === value;

function readPeriod({ from, to }) {
  if (!isDateKey(from) || !isDateKey(to) || from > to) {
    throw httpError(400, 'from and to must be dates in YYYY-MM-DD format, with from first');
  }
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS >= MAX_DAYS) {
    throw httpError(400, `The period cannot be longer than ${MAX_DAYS} days`);
  }
  return { $gte: from, $lte: to };
}

function readFilter({ from, to, ownerId, payable, status }) {
  const filter = { dateKey: readPeriod({ from, to }) };
  if (ownerId !== undefined) {
    if (typeof ownerId !== 'string' || !mongoose.isValidObjectId(ownerId)) {
      throw httpError(400, 'ownerId is not valid');
    }
    filter.ownerId = ownerId;
  }
  if (payable !== undefined) {
    if (!['true', 'false'].includes(payable)) throw httpError(400, 'payable must be true or false');
    filter.payable = payable === 'true';
  }
  if (status !== undefined) {
    if (!STATUSES.includes(status)) {
      throw httpError(400, `status must be one of: ${STATUSES.join(', ')}`);
    }
    filter.status = status;
  }
  return filter;
}

/**
 * The income of one owner. Days that are only calculated to compare with the salary are left
 * out, so that nobody expects to be paid for them.
 */
async function getOwnIncome(ownerId, { from, to }) {
  const incomes = await DriverIncome.find({
    dateKey: readPeriod({ from, to }),
    ownerId,
    payable: true,
  })
    .select('-crewIds -payable -costs.userId')
    .sort({ dateKey: 1, _id: 1 })
    .populate('truckId', 'name')
    .lean();
  return { from, to, incomes, totals: sumAmounts(incomes) };
}

/** Finds what the payroll says for the people who were on the van that day. */
async function loadSalaries({ from, to }) {
  const shifts = await Payroll.find({
    startTime: { $gte: getDayBounds(from).startOfDay, $lte: getDayBounds(to).endOfDay },
  })
    .select('userId startTime totalSalary')
    .populate('userId', 'username')
    .lean();

  const byPersonAndDay = new Map();
  for (const { userId: user, startTime, totalSalary } of shifts) {
    const key = `${idOf(user?._id)}:${startTime.toISOString().slice(0, 10)}`;
    const salaries = byPersonAndDay.get(key) || [];
    salaries.push({ userId: user?._id, username: user?.username, totalSalary: totalSalary || 0 });
    byPersonAndDay.set(key, salaries);
  }
  return ({ crewIds = [], dateKey }) =>
    crewIds.flatMap((userId) => byPersonAndDay.get(`${idOf(userId)}:${dateKey}`) || []);
}

const readNumber = (value, fallback) => Math.max(1, Math.floor(Number(value)) || fallback);

/** Every van, with the salaries of its crew beside the income. The totals are of all pages. */
async function getAllIncome(query) {
  const filter = readFilter(query);
  const currentPage = readNumber(query.page, 1);
  const limit = Math.min(readNumber(query.limit, 50), MAX_PAGE_SIZE);

  const [all, incomes, salariesOf, needsAttention] = await Promise.all([
    DriverIncome.find(filter).select(['dateKey', 'crewIds', ...AMOUNTS].join(' ')).lean(),
    DriverIncome.find(filter)
      .sort({ dateKey: -1, _id: 1 })
      .skip((currentPage - 1) * limit)
      .limit(limit)
      .populate('ownerId', 'username')
      .populate('truckId', 'name')
      .populate('vanId', 'matricule')
      .lean(),
    loadSalaries(query),
    DriverIncomeDay.find({ dateKey: filter.dateKey, needsAttention: true })
      .sort({ dateKey: -1 })
      .lean(),
  ]);

  const salaryTotal = (salaries) => addUp(salaries.map((salary) => salary.totalSalary));
  return {
    incomes: incomes.map((income) => {
      const salaries = salariesOf(income);
      return { ...income, salaries, salaryTotal: salaryTotal(salaries) };
    }),
    totals: { ...sumAmounts(all), salaryTotal: salaryTotal(all.flatMap(salariesOf)) },
    needsAttention,
    meta: { currentPage, limit, total: all.length, count: incomes.length },
  };
}

/** Calculates the day of an open record again. */
async function recalculate(incomeId) {
  if (!mongoose.isValidObjectId(incomeId)) throw httpError(400, 'The income id is not valid');
  const record = await DriverIncome.findById(incomeId).lean();
  if (!record) throw httpError(404, 'Income not found');
  if (record.status !== 'open') {
    throw httpError(409, `This income is already ${record.status} and cannot change`);
  }
  const result = await driverIncomeService.refreshDriverIncomes(record.dateKey);
  if (!result) throw new Error(`The income of ${record.dateKey} could not be calculated`);
  return { income: await DriverIncome.findById(incomeId).lean(), failed: result.failed };
}

module.exports = { getOwnIncome, getAllIncome, recalculate };

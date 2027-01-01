const mongoose = require('mongoose');
const Counter = require('../models/Counter');
const DriverIncome = require('../models/DriverIncome');
const DriverIncomeDay = require('../models/DriverIncomeDay');
const DriverInvoice = require('../models/DriverInvoice');
const { User } = require('../models/User');
const driverIncomeService = require('./driverIncomeService');
const { idOf } = require('./vanDayService');

const KINDS = DriverInvoice.schema.path('kind').enumValues;
const STATUSES = DriverInvoice.schema.path('status').enumValues;
const MAX_PAGE_SIZE = 200;

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** Exact to the penny. */
const addUp = (values) => values.reduce((sum, value) => sum + Math.round(value * 100), 0) / 100;

const daysOf = (month) => ({ $gte: `${month}-01`, $lte: `${month}-31` });

const getLondonMonth = (now = new Date()) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit' })
    .format(now)
    .slice(0, 7);

function assertMonth(month) {
  if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    throw httpError(400, 'month must be in YYYY-MM format');
  }
}

function assertId(value, name) {
  if (typeof value !== 'string' || !mongoose.isValidObjectId(value)) {
    throw httpError(400, `${name} is not valid`);
  }
}

/** The lines and totals of a month. */
function summarise(days, corrections) {
  const kinds = new Map();
  days.forEach(({ costs }) =>
    (costs || []).forEach(({ kind, amount }) =>
      kinds.set(kind, addUp([kinds.get(kind) || 0, amount])),
    ),
  );
  const sumOf = (name) => addUp(days.map((day) => day[name]));
  const adjustments = corrections.map(({ _id, dateKey, correction }) => ({
    incomeId: _id,
    dateKey,
    amount: correction,
  }));
  const adjusted = addUp(adjustments.map(({ amount }) => amount));
  const total = addUp([sumOf('income'), adjusted]);
  return {
    kind: total < 0 ? 'debt' : 'invoice',
    lines: days.map((day) => ({
      incomeId: day._id,
      dateKey: day.dateKey,
      unit: day.truckId?.name,
      routeValue: day.routeValue,
      includesVat: day.includesVat,
      percentage: day.percentage,
      share: day.share,
      costsTotal: day.costsTotal,
      income: day.income,
    })),
    adjustments,
    costs: [...kinds].map(([kind, amount]) => ({ kind, amount })),
    totals: {
      routeValue: sumOf('routeValue'),
      share: sumOf('share'),
      costsTotal: sumOf('costsTotal'),
      adjustments: adjusted,
      total,
    },
  };
}

const PROFILE = 'username firstName lastName company AccountName AccountNumber SortNumber';

function readSupplier(user) {
  const { company = {} } = user;
  return {
    name: company.name,
    companyNumber: company.number,
    vatNumber: company.vatRegistered ? company.vatNumber : undefined,
    address: company.address,
    postcode: company.postcode,
    accountName: user.AccountName,
    accountNumber: user.AccountNumber,
    sortCode: user.SortNumber,
  };
}

/** What the profile must have before the system can write an invoice. */
function findMissing(user) {
  const supplier = readSupplier(user);
  return Object.entries({
    name: 'company name',
    address: 'company address',
    accountNumber: 'bank account number',
    sortCode: 'sort code',
    ...(user.company?.vatRegistered && { vatNumber: 'VAT number' }),
  })
    .filter(([field]) => !supplier[field]?.trim())
    .map(([, label]) => label);
}

/**
 * The open days of the month, and the changes to days that were already paid. A day that only
 * got an income after its own month was closed comes with the next month. A change to an invoice
 * that is not paid yet waits, because the office can still reject that invoice.
 */
async function loadMonth(ownerId, month, session = null) {
  const closedMonths = await DriverInvoice.distinct('month', {
    ownerId,
    isLive: true,
    month: { $lt: month },
  }).session(session);
  const own = { ownerId, payable: true };
  const days = await DriverIncome.find({
    ...own,
    status: 'open',
    $or: [month, ...closedMonths].map((key) => ({ dateKey: daysOf(key) })),
  })
    .sort({ dateKey: 1, _id: 1 })
    .populate('truckId', 'name')
    .session(session)
    .lean();
  const corrections = await DriverIncome.find({
    ...own,
    status: 'paid',
    correction: { $nin: [0, null] },
  })
    .sort({ dateKey: 1, _id: 1 })
    .session(session)
    .lean();
  return { days, corrections };
}

/** Days whose income could not be calculated. They would be left off the invoice. */
async function findFailedDays(ownerId, month) {
  const found = await DriverIncomeDay.find({
    dateKey: daysOf(month),
    'failed.ownerId': idOf(ownerId),
  })
    .select('dateKey')
    .sort({ dateKey: 1 })
    .lean();
  return found.map(({ dateKey }) => dateKey);
}

/** What closing the month would give. Nothing is saved. */
async function preview(ownerId, month) {
  assertMonth(month);
  const [user, loaded, failedDays, existing] = await Promise.all([
    User.findById(ownerId).select(PROFILE).lean(),
    loadMonth(ownerId, month),
    findFailedDays(ownerId, month),
    DriverInvoice.exists({ ownerId, month, isLive: true }),
  ]);
  if (!user) throw httpError(404, 'Driver not found');
  return {
    owner: { _id: user._id, username: user.username },
    month,
    isFinished: month < getLondonMonth(),
    isClosed: Boolean(existing),
    missing: findMissing(user),
    failedDays,
    ...summarise(loaded.days, loaded.corrections),
  };
}

/** Every owner who still has something to close in the month. */
async function previewAll(month) {
  assertMonth(month);
  const [withDays, closed] = await Promise.all([
    DriverIncome.distinct('ownerId', { payable: true, status: 'open', dateKey: daysOf(month) }),
    DriverInvoice.distinct('ownerId', { month, isLive: true }),
  ]);
  const isClosed = new Set(closed.map(idOf));
  return Promise.all(
    withDays.filter((ownerId) => !isClosed.has(idOf(ownerId))).map((ownerId) => preview(ownerId, month)),
  );
}

async function nextNumber(ownerId, session) {
  const counter = await Counter.findByIdAndUpdate(
    `driverInvoice:${idOf(ownerId)}`,
    { $inc: { sequence_value: 1 } },
    { new: true, upsert: true, session },
  );
  return `INV-${String(counter.sequence_value).padStart(4, '0')}`;
}

async function refreshDays(rows) {
  const days = [...new Set(rows.map(({ dateKey }) => dateKey))];
  await Promise.all(days.map((day) => driverIncomeService.refreshDriverIncomes(day)));
}

/**
 * Closes a month: an invoice, or a debt when it is below zero. All or nothing, so a day can
 * never be on two invoices.
 *
 * @param {object} input
 * @param {Buffer} [input.file] the owner's own invoice, as a PDF
 * @param {string} [input.ownNumber] the number on it
 */
async function create({ ownerId, month, createdBy, file, ownNumber }) {
  assertMonth(month);
  assertId(idOf(ownerId), 'ownerId');
  if (ownNumber !== undefined && (typeof ownNumber !== 'string' || ownNumber.length > 50)) {
    throw httpError(400, 'number must be a text of at most 50 characters');
  }
  if (month >= getLondonMonth()) {
    throw httpError(409, 'This month is not finished yet');
  }
  const [user, failedDays] = await Promise.all([
    User.findById(ownerId).select(PROFILE).lean(),
    findFailedDays(ownerId, month),
  ]);
  if (!user) throw httpError(404, 'Driver not found');
  if (failedDays.length) {
    throw httpError(409, `The office must first correct the prices of: ${failedDays.join(', ')}`);
  }

  let invoice;
  try {
    await mongoose.connection.transaction(async (session) => {
      const { days, corrections } = await loadMonth(ownerId, month, session);
      if (!days.length && !corrections.length) {
        if (await DriverInvoice.exists({ ownerId, month, isLive: true }).session(session)) {
          throw httpError(409, 'This month already has an invoice or a debt');
        }
        throw httpError(409, 'There is no income to invoice for this month');
      }
      const summary = summarise(days, corrections);
      const isDebt = summary.kind === 'debt';
      if (isDebt && file) {
        throw httpError(409, 'This month is below zero, so there is nothing to invoice');
      }
      const missing = isDebt || file ? [] : findMissing(user);
      if (missing.length) {
        throw httpError(409, `The profile has no ${missing.join(', ')}`);
      }

      [invoice] = await DriverInvoice.create(
        [
          {
            ownerId,
            month,
            ...summary,
            status: isDebt ? 'open' : 'sent',
            supplier: readSupplier(user),
            createdBy,
            ...(file && { source: 'uploaded', file }),
          },
        ],
        { session },
      );
      if (!isDebt) {
        invoice.number = (file && ownNumber?.trim()) || (await nextNumber(ownerId, session));
        await invoice.save({ session });
      }

      const { modifiedCount } = await DriverIncome.updateMany(
        { _id: { $in: days.map(({ _id }) => _id) }, status: 'open' },
        { $set: { status: isDebt ? 'debt' : 'invoiced', invoiceId: invoice._id, correction: 0 } },
        { session },
      );
      if (modifiedCount !== days.length) throw httpError(409, 'The income changed. Please try again');
      for (const { _id, correction } of corrections) {
        await DriverIncome.updateOne(
          { _id },
          { $inc: { corrected: correction }, $set: { correction: 0 } },
          { session },
        );
      }
    });
  } catch (error) {
    if (error.code === 11000) {
      throw httpError(409, 'This month already has an invoice or a debt');
    }
    throw error;
  }
  await refreshDays(invoice.adjustments); // takes them off the attention list
  return withoutFile(invoice);
}

function withoutFile(invoice) {
  const plain = invoice.toObject();
  delete plain.file;
  return plain;
}

/** Changes the status only when the invoice is still in one of the expected states. */
async function move(invoiceId, expected, change, session) {
  assertId(invoiceId, 'The invoice id');
  const invoice = await DriverInvoice.findOneAndUpdate(
    { _id: invoiceId, $or: expected },
    { $set: change },
    { new: true, session },
  );
  if (invoice) return invoice;
  const current = await DriverInvoice.findById(invoiceId).session(session).lean();
  if (!current) throw httpError(404, 'Invoice not found');
  throw httpError(409, `This ${current.kind} is ${current.status}, so this is not possible`);
}

async function approve(invoiceId, by) {
  const change = { status: 'approved', approvedAt: new Date(), approvedBy: by };
  return withoutFile(await move(invoiceId, [{ status: 'sent' }], change, null));
}

/** LWM paid the invoice, or the owner paid the debt back. */
async function markPaid(invoiceId, by) {
  let invoice;
  await mongoose.connection.transaction(async (session) => {
    const change = { status: 'paid', paidAt: new Date(), paidBy: by };
    invoice = await move(invoiceId, [{ status: 'approved' }, { status: 'open' }], change, session);
    await DriverIncome.updateMany(
      { _id: { $in: invoice.lines.map(({ incomeId }) => incomeId) } },
      { $set: { status: 'paid' } },
      { session },
    );
  });
  return withoutFile(invoice);
}

/** Opens the days again, so that the month can be corrected and closed once more. */
async function reject(invoiceId, by, reason) {
  if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) {
    throw httpError(400, 'A reason of at most 500 characters is required');
  }
  let invoice;
  await mongoose.connection.transaction(async (session) => {
    invoice = await move(
      invoiceId,
      [{ status: 'sent' }, { status: 'approved' }, { status: 'open' }],
      {
        status: 'rejected',
        isLive: false,
        rejectReason: reason.trim(),
        rejectedAt: new Date(),
        rejectedBy: by,
      },
      session,
    );
    await DriverIncome.updateMany(
      { _id: { $in: invoice.lines.map(({ incomeId }) => incomeId) } },
      { $set: { status: 'open', correction: 0 }, $unset: { invoiceId: 1 } },
      { session },
    );
    for (const { incomeId, amount } of invoice.adjustments) {
      await DriverIncome.updateOne(
        { _id: incomeId },
        { $inc: { corrected: -amount, correction: amount } },
        { session },
      );
    }
  });
  await refreshDays([...invoice.lines, ...invoice.adjustments]); // brings them up to date
  return withoutFile(invoice);
}

const getOwn = (ownerId) =>
  DriverInvoice.find({ ownerId })
    .select('-createdBy -approvedBy -rejectedBy -paidBy')
    .sort({ month: -1, _id: -1 })
    .lean();

function readFilter({ month, ownerId, kind, status }) {
  const filter = {};
  if (month !== undefined) {
    assertMonth(month);
    filter.month = month;
  }
  if (ownerId !== undefined) {
    assertId(ownerId, 'ownerId');
    filter.ownerId = ownerId;
  }
  for (const [name, value, allowed] of [
    ['kind', kind, KINDS],
    ['status', status, STATUSES],
  ]) {
    if (value === undefined) continue;
    if (!allowed.includes(value)) {
      throw httpError(400, `${name} must be one of: ${allowed.join(', ')}`);
    }
    filter[name] = value;
  }
  return filter;
}

const readNumber = (value, fallback) => Math.max(1, Math.floor(Number(value)) || fallback);

async function getAll(query) {
  const filter = readFilter(query);
  const currentPage = readNumber(query.page, 1);
  const limit = Math.min(readNumber(query.limit, 50), MAX_PAGE_SIZE);
  const [total, invoices] = await Promise.all([
    DriverInvoice.countDocuments(filter),
    DriverInvoice.find(filter)
      .sort({ month: -1, _id: -1 })
      .skip((currentPage - 1) * limit)
      .limit(limit)
      .populate('ownerId', 'username')
      .lean(),
  ]);
  return { invoices, meta: { currentPage, limit, total, count: invoices.length } };
}

/** The invoice with its uploaded file. Somebody else's looks the same as one that does not exist. */
async function getForPdf(invoiceId, { userId, isOffice }) {
  assertId(invoiceId, 'The invoice id');
  const invoice = await DriverInvoice.findById(invoiceId).select('+file');
  if (!invoice || (!isOffice && idOf(invoice.ownerId) !== idOf(userId))) {
    throw httpError(404, 'Invoice not found');
  }
  if (invoice.kind === 'debt') throw httpError(409, 'A debt has no invoice');
  return invoice;
}

module.exports = {
  approve,
  create,
  findMissing,
  getAll,
  getForPdf,
  getLondonMonth,
  getOwn,
  markPaid,
  preview,
  previewAll,
  reject,
  summarise,
};

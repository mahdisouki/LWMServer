const mongoose = require('mongoose');
const DriverAvailability = require('../models/DriverAvailability');
const Dayoff = require('../models/Dayoff');
const { User, STAFF_TYPES } = require('../models/User');
const {
  getWeekDays,
  isValidWeekStart,
  getNextWeekStart,
  isSubmissionOpen,
  normalizeDays,
  getDayOffKeys,
} = require('../utils/availabilityWeek');

// Owners submit on Saturday only. Set to false to test submissions on another day.
const SATURDAY_ONLY = true;

const DAY_MS = 24 * 60 * 60 * 1000;
// Same rule as the isSubcontractorOwner middleware. The owner can be a driver or a helper.
const ACTIVE_OWNER = {
  staffType: STAFF_TYPES.SUBCONTRACTOR_OWNER,
  role: { $in: ['Driver', 'Helper'] },
  isStillWorking: { $ne: false },
};

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function assertWeekStart(weekStart) {
  if (!isValidWeekStart(weekStart)) {
    throw httpError(400, 'weekStart must be a Monday in YYYY-MM-DD format');
  }
}

function parseDays(weekStart, days) {
  const normalized = normalizeDays(weekStart, days);
  if (!normalized) {
    throw httpError(
      400,
      'days must contain all seven days of the week, each with available true or false',
    );
  }
  return normalized;
}

function getName(user) {
  return (
    user.username || `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Driver'
  );
}

/** Approved days off that may touch the week. One spare day each side; getDayOffKeys is exact. */
function findApprovedDayOffs(userId, weekStart) {
  const monday = Date.parse(`${weekStart}T00:00:00Z`);
  return Dayoff.find({
    userId,
    status: 'Approved',
    startDate: { $lte: new Date(monday + 8 * DAY_MS) },
    endDate: { $gte: new Date(monday - DAY_MS) },
  })
    .select('userId startDate endDate')
    .lean();
}

function getDayStatus(available, isDayOff) {
  if (isDayOff) return 'day_off';
  if (available === null) return 'not_submitted';
  return available ? 'available' : 'not_available';
}

function buildWeek(weekStart, record, dayOffs) {
  const ticks = new Map((record?.days || []).map((day) => [day.dateKey, day.available]));
  const dayOffKeys = getDayOffKeys(weekStart, dayOffs);
  return {
    weekStart,
    submitted: Boolean(record),
    submittedAt: record?.submittedAt || null,
    updatedBy: record?.updatedBy || null,
    lockedByOffice: Boolean(record?.updatedBy),
    days: getWeekDays(weekStart).map((dateKey) => {
      const available = ticks.get(dateKey) ?? null;
      return { dateKey, available, status: getDayStatus(available, dayOffKeys.has(dateKey)) };
    }),
  };
}

async function getWeek(driverId, weekStart) {
  assertWeekStart(weekStart);
  const [record, dayOffs] = await Promise.all([
    DriverAvailability.findOne({ driverId, weekStart }).lean(),
    findApprovedDayOffs(driverId, weekStart),
  ]);
  return buildWeek(weekStart, record, dayOffs);
}

const hasSameDays = (record, days) => {
  const saved = new Map(record.days.map((day) => [day.dateKey, day.available]));
  return days.every((day) => saved.get(day.dateKey) === day.available);
};

/**
 * A driver submits a week once. The unique index refuses a second insert (11000), so this holds
 * even when two requests, or the driver and the office, save at the same moment.
 */
async function createDriverWeek(driverId, weekStart, days, now) {
  try {
    await DriverAvailability.create({ driverId, weekStart, days, submittedAt: now });
    return { submittedAt: now, isNew: true };
  } catch (error) {
    if (error.code !== 11000) throw error;
  }

  const existing = await DriverAvailability.findOne({ driverId, weekStart }).lean();
  if (existing?.updatedBy) {
    throw httpError(
      409,
      'The office has updated this week. Please contact the office to change it',
    );
  }
  // A double tap or a retry sends the same days again: answer as saved, not as an error.
  if (existing && hasSameDays(existing, days)) {
    return { submittedAt: existing.submittedAt, isNew: false };
  }
  throw httpError(
    409,
    'You have already submitted this week. Please contact the office to change it',
  );
}

async function submitWeek(driverId, weekStart, days, now = new Date()) {
  assertWeekStart(weekStart);
  if (SATURDAY_ONLY && !isSubmissionOpen(weekStart, now)) {
    throw httpError(403, "You can only submit next week's availability on Saturday");
  }
  if (weekStart !== getNextWeekStart(now)) {
    throw httpError(403, "You can only submit next week's availability");
  }
  const normalized = parseDays(weekStart, days);
  const { submittedAt, isNew } = await createDriverWeek(driverId, weekStart, normalized, now);
  const dayOffs = await findApprovedDayOffs(driverId, weekStart);
  return {
    week: buildWeek(weekStart, { days: normalized, submittedAt }, dayOffs),
    isNew,
  };
}

async function officeUpdateWeek(driverId, weekStart, days, adminId) {
  assertWeekStart(weekStart);
  const normalized = parseDays(weekStart, days);
  const driver =
    mongoose.isValidObjectId(driverId) &&
    (await User.findOne({ _id: driverId, ...ACTIVE_OWNER }).select('_id').lean());
  if (!driver) throw httpError(404, 'Subcontractor owner not found');

  const save = () =>
    DriverAvailability.findOneAndUpdate(
      { driverId, weekStart },
      { $set: { days: normalized, updatedBy: adminId } },
      { upsert: true, new: true },
    ).lean();
  const record = await save().catch((error) => {
    // The driver's first submission landed at the same moment: update that record.
    if (error.code === 11000) return save();
    throw error;
  });
  return buildWeek(weekStart, record, await findApprovedDayOffs(driverId, weekStart));
}

async function getTeamWeek(weekStart) {
  assertWeekStart(weekStart);
  const users = await User.find(ACTIVE_OWNER).select('username firstName lastName').lean();
  const ids = users.map((user) => user._id);
  const [records, dayOffs] = await Promise.all([
    DriverAvailability.find({ driverId: { $in: ids }, weekStart }).lean(),
    findApprovedDayOffs({ $in: ids }, weekStart),
  ]);

  const drivers = users.map((user) => {
    const driverId = String(user._id);
    return {
      driverId,
      name: getName(user),
      ...buildWeek(
        weekStart,
        records.find((record) => String(record.driverId) === driverId),
        dayOffs.filter((dayOff) => String(dayOff.userId) === driverId),
      ),
    };
  });
  const missing = drivers
    .filter((driver) => !driver.submitted)
    .map(({ driverId, name }) => ({ driverId, name }));
  return { weekStart, drivers, missing };
}

async function getMissingDrivers(weekStart) {
  return (await getTeamWeek(weekStart)).missing;
}

module.exports = {
  getName,
  getWeek,
  submitWeek,
  officeUpdateWeek,
  getTeamWeek,
  getMissingDrivers,
};

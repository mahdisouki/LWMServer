const Admin = require('../models/Admin');
const { emitNotificationToUser } = require('../socket');
const { getMissingDrivers, getName } = require('./driverAvailabilityService');
const { getNextWeekStart } = require('../utils/availabilityWeek');

const NOTIFICATION_TYPE = 'Driver_Availability';
const SENDER_NAME = 'System';

async function notifyAll(userIds, message, weekStart) {
  const results = await Promise.allSettled(
    userIds.map((userId) =>
      emitNotificationToUser(String(userId), NOTIFICATION_TYPE, message, SENDER_NAME, {
        type: NOTIFICATION_TYPE,
        weekStart,
      }),
    ),
  );
  for (const { status, reason } of results) {
    if (status === 'rejected') console.error('[Availability Reminder] Send failed:', reason);
  }
  return results.filter((result) => result.status === 'fulfilled').length;
}

async function notifyOffice(message, weekStart) {
  const admins = await Admin.find({ isStillWorking: { $ne: false } }).select('_id').lean();
  return notifyAll(
    admins.map((admin) => admin._id),
    message,
    weekStart,
  );
}

/** Tells the office that a driver has submitted a week. */
function notifyWeekSubmitted(driver, weekStart) {
  return notifyOffice(
    `${getName(driver)} submitted availability for the week starting ${weekStart}.`,
    weekStart,
  );
}

/** Reminds each active subcontractor owner who has no record for next week. */
async function remindMissingDrivers(now = new Date()) {
  const weekStart = getNextWeekStart(now);
  const missing = await getMissingDrivers(weekStart);
  const notified = await notifyAll(
    missing.map((driver) => driver.driverId),
    `Please submit your availability for next week (starting ${weekStart}) before midnight tonight.`,
    weekStart,
  );
  return { missing: missing.length, notified };
}

/** Sends the office the names still missing, so it can contact them and fill in their week. */
async function alertOffice(now = new Date()) {
  const weekStart = getNextWeekStart(now);
  const missing = await getMissingDrivers(weekStart);
  if (!missing.length) return { missing: 0, notified: 0 };

  const names = missing.map((driver) => driver.name).join(', ');
  const notified = await notifyOffice(
    `${missing.length} subcontractor(s) have not submitted availability for the week starting ${weekStart}: ${names}.`,
    weekStart,
  );
  return { missing: missing.length, notified };
}

module.exports = { notifyWeekSubmitted, remindMissingDrivers, alertOffice };

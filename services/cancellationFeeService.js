const Task = require('../models/Task');

const CANCELLED_STATUSES = ['Cancelled', 'Cancelled_Attended'];

/** The fee in pounds including VAT, or undefined when the office did not enter one. */
function parseCancellationFee(value) {
  const isText = typeof value === 'string';
  if (value === undefined || value === null || (isText && !value.trim())) return undefined;
  const fee = isText || typeof value === 'number' ? Number(value) : NaN;
  if (!Number.isFinite(fee) || fee < 0) {
    throw Object.assign(new Error('Cancellation fee must be 0 or more'), { status: 400 });
  }
  return fee;
}

/**
 * Call before the new status is saved. A new cancellation gets its time, which tells who had the
 * van, and starts without a fee. A job that is no longer cancelled loses both.
 */
async function prepareStatusChange(taskIds, taskStatus) {
  const _id = { $in: taskIds };
  if (!CANCELLED_STATUSES.includes(taskStatus)) {
    await Task.updateMany({ _id }, { $unset: { cancellationFee: 1, cancelledAt: 1 } });
    return;
  }
  await Task.updateMany(
    { _id, taskStatus: { $nin: CANCELLED_STATUSES } },
    { $set: { cancelledAt: new Date() }, $unset: { cancellationFee: 1 } },
  );
}

module.exports = { CANCELLED_STATUSES, parseCancellationFee, prepareStatusChange };

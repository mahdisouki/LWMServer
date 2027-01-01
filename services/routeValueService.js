const Task = require('../models/Task');
const UnitAssignmentLogRange = require('../models/UnitAssignmentLogRange');
const { User, STAFF_TYPES } = require('../models/User');
const { getDayBounds } = require('./unitAssignmentLogService');
const { isCancelledVan } = require('./cancelledVanAssignment');
const { CANCELLED_STATUSES } = require('./cancellationFeeService');

const idOf = (value) => (value ? String(value) : null);

/** Completed jobs and cancellation fees of a day. Broker jobs are left out for now. */
function findJobs({ startOfDay, endOfDay }) {
  return Task.find({
    date: { $gte: startOfDay, $lte: endOfDay },
    createdByType: { $ne: 'broker' },
    brokerId: null,
    $or: [
      { taskStatus: 'Completed' },
      { taskStatus: { $in: CANCELLED_STATUSES }, cancellationFee: { $gt: 0 } },
    ],
  })
    .select(
      'orderNumber truckId cancelledFromTruckId taskStatus totalPrice cancellationFee startDate finishDate cancelledAt',
    )
    .lean();
}

/** The moment that decides who had the van. Times on another day say nothing about this one. */
function jobTime(task, { startOfDay, endOfDay }) {
  const times = CANCELLED_STATUSES.includes(task.taskStatus)
    ? [task.cancelledAt, task.startDate]
    : [task.finishDate, task.startDate];
  return times.find((time) => time && time >= startOfDay && time <= endOfDay) || endOfDay;
}

/**
 * Who or what was on the unit at that time. Ranges are sorted by start.
 * Replacing a driver on a unit leaves the old range open, so only the newest one counts: an
 * older open range must not come back when the newest one has ended. An assignment entered after
 * the job started still counts for that day.
 */
function assignedAt(ranges, time, { startOfDay }) {
  const current = ranges.filter(({ startAt }) => startAt <= time).pop();
  if (current && (!current.endAt || current.endAt >= startOfDay)) return idOf(current.refId);
  return idOf(ranges.find(({ startAt }) => startAt > time)?.refId);
}

async function findRanges(truckIds, { endOfDay }) {
  const rows = await UnitAssignmentLogRange.find({
    truckId: { $in: truckIds },
    type: { $in: ['driver', 'van'] },
    startAt: { $lte: endOfDay },
  })
    .sort({ startAt: 1 })
    .lean();
  return (truckId, type) =>
    rows.filter((row) => idOf(row.truckId) === truckId && row.type === type);
}

/** One van is one company: its owner gets the jobs, whoever drives it. */
async function findVanOwners(vanIds) {
  const owners = await User.find({
    staffType: STAFF_TYPES.SUBCONTRACTOR_OWNER,
    subcontractorVan: { $in: vanIds },
  })
    .select('subcontractorVan')
    .lean();
  return new Map(owners.map((owner) => [idOf(owner.subcontractorVan), idOf(owner._id)]));
}

/**
 * The jobs that make up the route value of each owner and unit on a day.
 * For a van that is not a company van, the "owner" is its main driver, so that the income can be
 * compared with the salary. A job with more than one unit counts for its main unit only.
 *
 * Prices include VAT. Refunds do not change them. The jobs can be given as they are to
 * calculateDriverIncome, which applies the driver's VAT choice and percentage.
 *
 * @param {string|Date} date the collection day
 * @param {{ truckId?: string }} [options] only this unit
 * @returns {Promise<{ routes: object[], unassigned: object[] }>} `unassigned` holds the jobs
 *   whose driver could not be found. They must be shown, not ignored.
 */
async function getRouteValues(date, { truckId } = {}) {
  const day = getDayBounds(date);
  const jobs = (await findJobs(day))
    .map((task) => {
      const isCompleted = task.taskStatus === 'Completed';
      return {
        // A job that was moved to the cancelled van counts for the van it came from
        truckId: idOf(
          task.truckId && !isCancelledVan(task.truckId) ? task.truckId : task.cancelledFromTruckId,
        ),
        time: jobTime(task, day),
        taskId: idOf(task._id),
        orderNumber: task.orderNumber,
        kind: isCompleted ? 'job' : 'cancellation',
        incVat: isCompleted ? task.totalPrice : task.cancellationFee,
      };
    })
    .filter((job) => !truckId || job.truckId === idOf(truckId));

  const truckIds = [...new Set(jobs.map((job) => job.truckId).filter(Boolean))];
  const rangesOf = await findRanges(truckIds, day);
  for (const job of jobs) {
    job.driverId = assignedAt(rangesOf(job.truckId, 'driver'), job.time, day);
    job.vanId = assignedAt(rangesOf(job.truckId, 'van'), job.time, day);
  }
  const owners = await findVanOwners([...new Set(jobs.map((job) => job.vanId).filter(Boolean))]);

  const routes = new Map();
  const unassigned = [];
  for (const { truckId: unitId, time, ...job } of jobs) {
    const ownerId = owners.get(job.vanId) || job.driverId;
    if (!ownerId) {
      unassigned.push({ ...job, truckId: unitId });
      continue;
    }
    const key = `${ownerId}:${unitId}`;
    if (!routes.has(key)) routes.set(key, { ownerId, truckId: unitId, jobs: [] });
    routes.get(key).jobs.push(job);
  }
  return { routes: [...routes.values()], unassigned };
}

module.exports = { getRouteValues };

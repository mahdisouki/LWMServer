const Task = require('../models/Task');
const { getDayBounds } = require('./unitAssignmentLogService');
const { isCancelledVan } = require('./cancelledVanAssignment');
const { CANCELLED_STATUSES } = require('./cancellationFeeService');
const { idOf, timeOnDay, loadVanDay } = require('./vanDayService');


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

/** The moment that decides who had the van. */
function jobTime(task, day) {
  const times = CANCELLED_STATUSES.includes(task.taskStatus)
    ? [task.cancelledAt, task.startDate]
    : [task.finishDate, task.startDate];
  return timeOnDay(times, day);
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
 * @param {object} [options]
 * @param {string} [options.truckId] only this unit
 * @param {Map<string, string|null>} [options.vanOwners] see loadVanDay
 * @returns {Promise<{ routes: object[], unassigned: object[] }>} `unassigned` holds the jobs
 *   whose driver could not be found. They must be shown, not ignored.
 */
async function getRouteValues(date, { truckId, vanOwners } = {}) {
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
  const vanDay = await loadVanDay(day, { truckIds, vanOwners });

  const routes = new Map();
  const unassigned = [];
  for (const { truckId: unitId, time, ...job } of jobs) {
    const { ownerId, driverId, vanId } = vanDay.ownerOfUnit(unitId, time);
    job.driverId = driverId;
    job.vanId = vanId;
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

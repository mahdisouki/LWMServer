const mongoose = require('mongoose');
const Task = require('../../models/Task');
const Truck = require('../../models/Truck');
const yeastar = require('./yeastarService');

const REPEAT_MS = 15 * 1000;

/** When each user last asked for a call, so that a second tap does not start another one. */
const lastCalls = new Map();

/**
 * Number to dial, or null. At least 9 digits: a shorter one could be an
 * extension of the office.
 */
function phoneToDial(value) {
  const digits = String(value || '')
    .replace(/[^\d+]/g, '')
    .replace(/^\+/, '00')
    .replace(/^44(?=\d{10,11}$)/, '0044')
    .replace(/^00440/, '0044')
    .replace(/^7(?=\d{9}$)/, '07');
  return /^\d{9,20}$/.test(digits) ? digits : null;
}

/** The job, only when it is on a van of this user. */
async function findJobOfUser(userId, taskId) {
  if (!mongoose.isValidObjectId(taskId)) return null;
  const [task, trucks] = await Promise.all([
    Task.findById(taskId).select('truckId assistingTruckIds phoneNumber').lean(),
    Truck.find({
      $or: [
        { driverId: userId },
        { helperId: userId },
        { 'extraDrivers.driverId': userId },
        { 'extraHelpers.helperId': userId },
      ],
    })
      .select('tasks')
      .lean(),
  ]);
  if (!task) return null;

  const taskTrucks = [task.truckId, ...(task.assistingTruckIds || [])].filter(Boolean).map(String);
  const isTheirs = trucks.some(
    (truck) =>
      taskTrucks.includes(String(truck._id)) ||
      Object.values(truck.tasks || {})
        .flat()
        .some((stop) => String(stop?.taskId) === String(taskId)),
  );
  return isTheirs ? task : null;
}

/**
 * Yeastar rings the user's own phone. When they answer, it rings the client of
 * the job and connects both. The client's number comes from the job, never from
 * the request, so nobody can use the office line for other numbers.
 */
async function callClient({ user, taskId }) {
  const userId = String(user._id);
  const task = await findJobOfUser(user._id, taskId);
  if (!task) throw yeastar.apiError('This job is not on your van.', 404);

  const caller = phoneToDial(user.phoneNumber);
  if (!caller) {
    throw yeastar.apiError('The phone number in your profile cannot be called. Ask the office to correct it.', 400);
  }
  const callee = phoneToDial(task.phoneNumber);
  if (!callee) throw yeastar.apiError('The phone number of this client cannot be called.', 400);

  if (Date.now() - (lastCalls.get(userId) || 0) < REPEAT_MS) {
    throw yeastar.apiError('A call was just started. Wait for your phone to ring.', 429);
  }
  lastCalls.set(userId, Date.now());

  try {
    const { extension } = yeastar.getConfig();
    await yeastar.dial({
      caller,
      callee,
      dialPermission: String(process.env.YEASTAR_DRIVER_EXTENSION || extension).trim(),
    });
  } catch (err) {
    lastCalls.delete(userId);
    // The reason is for the office, not for the driver.
    console.error('[Yeastar] driver call failed:', err.message);
    throw yeastar.apiError('The office phone line did not answer.', 502);
  }
}

module.exports = { callClient };

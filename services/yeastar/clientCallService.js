const mongoose = require('mongoose');
const Task = require('../../models/Task');
const Truck = require('../../models/Truck');
const yeastar = require('./yeastarService');

/** Long enough to sign in; an established call does not need the login any more. */
const SESSION_SECONDS = 5 * 60;

/** The port of Yeastar's phone apps. Its website uses another one. */
const LINKUS_PORT = 8111;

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

/** The client's number, only for a job on a van of this user. */
async function findClientNumber(user, taskId) {
  const task = await findJobOfUser(user._id, taskId);
  if (!task) throw yeastar.apiError('This job is not on your van.', 404);
  const number = phoneToDial(task.phoneNumber);
  if (!number) throw yeastar.apiError('The phone number of this client cannot be called.', 400);
  return number;
}

/**
 * The extension the app signs in with. Until drivers have their own, it is the one
 * of the office: a driver's call can then get in the way of the office's calls.
 */
async function findDriverLogin() {
  const own = String(process.env.YEASTAR_DRIVER_SOFTPHONE || '').trim();
  if (own) return own;
  const { extension, match } = await yeastar.findConfiguredExtension();
  return String(match?.email_addr || '').trim() || extension;
}

/** Lets the app call the client over the internet, with a short login. */
async function createCallSession({ user, taskId }) {
  const number = await findClientNumber(user, taskId);
  const config = yeastar.getConfig();
  try {
    const username = await findDriverLogin();
    const { secret } = await yeastar.createSoftphoneSession({
      extension: username,
      expireTime: Math.floor(Date.now() / 1000) + SESSION_SECONDS,
    });
    return { username, secret, host: new URL(config.baseUrl).hostname, port: LINKUS_PORT, number };
  } catch (err) {
    console.error('[Yeastar] driver login failed:', err.message);
    throw yeastar.apiError('The office phone line did not answer.', 502);
  }
}

/**
 * Yeastar rings the user's own phone. When they answer, it rings the client of
 * the job and connects both. The client's number comes from the job, never from
 * the request, so nobody can use the office line for other numbers.
 */
async function callClient({ user, taskId }) {
  const userId = String(user._id);
  const callee = await findClientNumber(user, taskId);

  const caller = phoneToDial(user.phoneNumber);
  if (!caller) {
    throw yeastar.apiError('The phone number in your profile cannot be called. Ask the office to correct it.', 400);
  }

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

module.exports = { callClient, createCallSession };

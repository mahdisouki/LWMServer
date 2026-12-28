/**
 * Shared gate for PYTHON_SERVER calls.
 * High priority (suggest_reply, order_llm) always runs before low (classify).
 * runUrgent (staff are waiting) stops in-flight low jobs; they go back to the front
 * of the queue and run again by themselves, so callers never see the interruption.
 */

/** Pause before retrying when Python itself refused a low job (409). */
const REFUSED_RETRY_MS = 2000;

function resolveConcurrency() {
  const n = Number(process.env.PYTHON_QUEUE_CONCURRENCY);
  if (Number.isFinite(n) && n >= 1) return Math.floor(n);
  return 1;
}

const state = {
  concurrency: resolveConcurrency(),
  active: 0,
  urgent: 0,
  runningLow: new Set(),
  high: [],
  low: [],
};

function pump() {
  while (state.active < state.concurrency) {
    const task =
      state.high.shift() || (state.urgent ? null : state.low.shift());
    if (!task) return;
    start(task);
  }
}

function start(task) {
  const controller = new AbortController();
  state.active += 1;
  if (task.low) state.runningLow.add(controller);

  Promise.resolve()
    .then(() => task.fn(controller.signal))
    .then(task.resolve, (err) => {
      if (task.low && controller.signal.aborted) {
        state.low.unshift(task);
      } else if (task.low && err?.response?.status === 409) {
        setTimeout(() => {
          state.low.unshift(task);
          pump();
        }, REFUSED_RETRY_MS);
      } else {
        task.reject(err);
      }
    })
    .finally(() => {
      state.runningLow.delete(controller);
      state.active -= 1;
      pump();
    });
}

/**
 * Run a whole staff request: stops low jobs now and holds new ones until it ends.
 * @param {() => Promise<any>} fn
 */
async function runUrgent(fn) {
  state.urgent += 1;
  for (const controller of state.runningLow) controller.abort();
  try {
    return await fn();
  } finally {
    state.urgent -= 1;
    pump();
  }
}

/**
 * @param {'high'|'low'} priority
 * @param {(signal: AbortSignal) => Promise<any>} fn low jobs must pass the signal on
 */
function runPython(priority, fn) {
  const bucket = priority === 'high' ? 'high' : 'low';
  return new Promise((resolve, reject) => {
    state[bucket].push({ fn, resolve, reject, low: bucket === 'low' });
    pump();
  });
}

function runPythonHigh(fn) {
  return runPython('high', fn);
}

function runPythonLow(fn) {
  return runPython('low', fn);
}

function getPythonQueueStats() {
  return {
    concurrency: state.concurrency,
    active: state.active,
    highWaiting: state.high.length,
    lowWaiting: state.low.length,
  };
}

module.exports = {
  runPython,
  runPythonHigh,
  runPythonLow,
  runUrgent,
  getPythonQueueStats,
};

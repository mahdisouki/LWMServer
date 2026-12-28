/**
 * Automatic item check: when a customer replies in a quote that already has a list, read the
 * conversation again and propose what changed. The staff list itself is never touched.
 * Runs with low priority, one thread at a time; staff requests always go first.
 */
const PendingQuoteCheck = require('../models/PendingQuoteCheck');
const ThreadClassification = require('../models/ThreadClassification');
const { isModelUnavailable } = require('./emailClassifierService');
const { checkQuoteThread, isCustomerMessage } = require('./suggestReplyService');

const MAX_ATTEMPTS = 5;

/** Pause before trying again after an error or while the model is down. */
const RETRY_MS = (() => {
  const n = Number(process.env.QUOTE_CHECK_RETRY_MS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 60000;
})();

let draining = false;
let drainTimer = null;

function scheduleDrain(delayMs) {
  clearTimeout(drainTimer);
  drainTimer = setTimeout(() => {
    drain().catch((err) => {
      console.error('[Quote check] worker error:', err.message);
      scheduleDrain(RETRY_MS);
    });
  }, delayMs);
}

/** Staff already received a list, even if they emptied it since. */
function hasQuoteList(doc) {
  return (
    doc?.aiCategory === 'quote' &&
    Boolean(doc.quoteItems?.length || doc.aiItems?.reviewed?.length)
  );
}

/** Called for every batch of new inbox emails. */
async function enqueueQuoteChecks(adminId, messages = []) {
  const byThread = new Map();
  for (const message of messages) {
    if (!message?.id || !message.threadId || !isCustomerMessage(message)) continue;
    byThread.set(message.threadId, [...(byThread.get(message.threadId) || []), message.id]);
  }
  if (!byThread.size) return;

  const docs = await ThreadClassification.find({
    threadId: { $in: [...byThread.keys()] },
    aiCategory: 'quote',
  })
    .select('threadId aiCategory quoteItems +aiItems')
    .lean();

  const threadIds = docs.filter(hasQuoteList).map((doc) => doc.threadId);
  for (const threadId of threadIds) {
    // Also when a check of this thread is running: it has not seen this email
    await PendingQuoteCheck.findOneAndUpdate(
      { threadId },
      {
        $set: {
          adminId,
          status: 'pending',
          attempts: 0,
          nextAttemptAt: new Date(),
          lastError: null,
        },
        $setOnInsert: { threadId },
        $addToSet: { messageIds: { $each: byThread.get(threadId) } },
      },
      { upsert: true, new: true },
    );
  }
  if (threadIds.length) scheduleDrain(0);
}

async function notifyStaff(threadId, quoteChanges) {
  try {
    const { emitToAllOnlineAdmins } = require('../socket');
    await emitToAllOnlineAdmins('gmail:quote-changes', { threadId, quoteChanges });
  } catch (err) {
    // Already saved: staff see the changes when they open the thread
    console.error(`[Quote check] could not notify staff, thread=${threadId}:`, err.message);
  }
}

async function runCheck({ adminId, threadId, messageIds }) {
  const doc = await ThreadClassification.findOne({ threadId })
    .select('threadId aiCategory quoteItems +aiItems')
    .lean();
  if (!hasQuoteList(doc)) return; // staff reclassified it since

  const { quoteChanges } = await checkQuoteThread(adminId, threadId, messageIds);
  console.log(`[Quote check] done thread=${threadId} changes=${quoteChanges.length}`);
  await notifyStaff(threadId, quoteChanges);
}

async function processJob(job) {
  // Only while still "processing": a newer email sets it back to "pending" meanwhile
  const thisRun = { _id: job._id, status: 'processing' };
  try {
    await runCheck(job);
    await PendingQuoteCheck.deleteOne(thisRun);
  } catch (err) {
    if (err.status === 404) {
      console.warn(`[Quote check] thread=${job.threadId} no longer in Gmail, check dropped`);
      await PendingQuoteCheck.deleteOne(thisRun);
      return;
    }
    // An outage is not the email's fault, so it does not use up the attempts
    const attempts = (job.attempts || 0) + (isModelUnavailable(err) ? 0 : 1);
    const failed = attempts >= MAX_ATTEMPTS;
    console.warn(
      `[Quote check] ${failed ? 'failed' : 'will retry'} thread=${job.threadId} attempts=${attempts}:`,
      err.message,
    );
    await PendingQuoteCheck.updateOne(thisRun, {
      $set: {
        status: failed ? 'failed' : 'pending',
        attempts,
        nextAttemptAt: new Date(Date.now() + RETRY_MS),
        lastError: err.message || String(err),
      },
    });
  }
}

async function drain() {
  if (draining) return;
  draining = true;
  try {
    let job;
    do {
      job = await PendingQuoteCheck.findOneAndUpdate(
        { status: 'pending', nextAttemptAt: { $lte: new Date() } },
        { $set: { status: 'processing' } },
        { sort: { nextAttemptAt: 1 }, new: true },
      );
      if (job) await processJob(job);
    } while (job);
  } finally {
    draining = false;
  }
  if (await PendingQuoteCheck.exists({ status: 'pending' })) scheduleDrain(RETRY_MS);
}

/** On boot: run interrupted and waiting checks. */
async function startQuoteCheckWorker() {
  await PendingQuoteCheck.updateMany(
    { status: 'processing' },
    { $set: { status: 'pending' } },
  );
  scheduleDrain(0);
}

module.exports = { enqueueQuoteChecks, startQuoteCheckWorker };

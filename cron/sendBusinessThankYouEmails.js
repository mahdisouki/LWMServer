const cron = require('node-cron');
const Task = require('../models/Task');
const sendBusinessThankYouEmail = require('../utils/sendBusinessThankYouEmail');

/**
 * Sends the business thank-you to customers an admin has ticked in the
 * business emails list. Runs every Wednesday at 11:00 Europe/London.
 * A row is included when "Send thank-you" is ticked and that address has not already
 * received this message.
 */
const LONDON_TZ = 'Europe/London';
const PAGE_SIZE = 50;
const EMAIL_FIELDS =
  'email firstName lastName orderNumber bussinessName businessThankYouSent collectionAddress postcode date';

function normalizeEmail(email) {
  return email ? String(email).trim().toLowerCase() : '';
}

function pendingFilter(afterId) {
  const filter = {
    isBusinessEmail: true,
    businessThankYou: true,
    businessThankYouSent: { $ne: true },
    email: { $exists: true, $nin: [null, ''] },
  };

  if (afterId) filter._id = { $gt: afterId };
  return filter;
}

async function findEmailsAlreadySent(emails) {
  if (!emails.length) return new Set();

  const rows = await Task.aggregate([
    { $match: { businessThankYouSent: true, email: { $type: 'string', $ne: '' } } },
    // Trim + lowercase so stored emails with stray spaces compare like normalizeEmail().
    { $project: { emailNorm: { $toLower: { $trim: { input: '$email' } } } } },
    { $match: { emailNorm: { $in: emails } } },
  ]);

  return new Set(rows.map((row) => row.emailNorm));
}

// Case-insensitive match that tolerates leading/trailing spaces in the stored email.
function emailMatch(emailNormalized) {
  const escaped = emailNormalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escaped}\\s*$`, 'i');
}

/**
 * Claim-before-send: mark every ticked, not-yet-sent row for this address as sent
 * BEFORE the email goes out, so a crash after sending can't cause a second send.
 * Returns the ids this run claimed (empty = another run already claimed them).
 */
async function claimEmail(emailNormalized, sentAt) {
  const candidates = await Task.find({
    email: emailMatch(emailNormalized),
    businessThankYou: true,
    businessThankYouSent: { $ne: true },
  }).select('_id').lean();
  if (!candidates.length) return [];

  const ids = candidates.map((doc) => doc._id);
  const result = await Task.updateMany(
    { _id: { $in: ids }, businessThankYouSent: { $ne: true } },
    { $set: { businessThankYouSent: true, businessThankYouSentAt: sentAt } },
  );
  if (!result.modifiedCount) return [];

  const owned = await Task.find({ _id: { $in: ids }, businessThankYouSentAt: sentAt })
    .select('_id')
    .lean();
  return owned.map((doc) => doc._id);
}

// Undo this run's claim after a failed send, so the address retries next Wednesday.
async function releaseClaim(claimedIds, sentAt) {
  await Task.updateMany(
    { _id: { $in: claimedIds }, businessThankYouSentAt: sentAt },
    { $set: { businessThankYouSent: false }, $unset: { businessThankYouSentAt: 1 } },
  );
}

async function sendScheduledBusinessThankYouEmails() {
  try {

    let emailsSent = 0;
    let emailsSkipped = 0;
    let scanned = 0;
    const processedCustomers = new Set();
    const alreadyReceived = new Set();
    let afterId = null;

    while (true) {
      const page = await Task.find(pendingFilter(afterId))
        .sort({ _id: 1 })
        .limit(PAGE_SIZE)
        .select(EMAIL_FIELDS);

      if (!page.length) break;

      afterId = page[page.length - 1]._id;
      scanned += page.length;

      const emailsToCheck = [];
      for (const task of page) {
        const emailNormalized = normalizeEmail(task.email);
        if (
          !emailNormalized
          || processedCustomers.has(emailNormalized)
          || alreadyReceived.has(emailNormalized)
        ) {
          continue;
        }
        emailsToCheck.push(emailNormalized);
      }

      const sentOnPage = await findEmailsAlreadySent([...new Set(emailsToCheck)]);
      for (const emailNormalized of sentOnPage) {
        alreadyReceived.add(emailNormalized);
      }

      for (const task of page) {
        const emailNormalized = normalizeEmail(task.email);
        if (!emailNormalized) {
          emailsSkipped++;
          continue;
        }

        if (processedCustomers.has(emailNormalized) || alreadyReceived.has(emailNormalized)) {
          await Task.updateOne(
            { _id: task._id, businessThankYouSent: { $ne: true } },
            { $set: { businessThankYouSent: true, businessThankYouSentAt: new Date() } },
          );
          emailsSkipped++;
          continue;
        }

        const sentAt = new Date();
        let claimedIds;
        try {
          claimedIds = await claimEmail(emailNormalized, sentAt);
        } catch (error) {
          // A DB hiccup on one address must not stop the whole run.
          console.error(`[Business Thank You] Error claiming ${task.email} for task ${task.orderNumber}:`, error);
          continue;
        }

        if (!claimedIds.length) {
          // Another run claimed this address first; it will send it.
          emailsSkipped++;
          continue;
        }

        try {
          // Use the order the admin ticked. Rows ticked before that was recorded
          // have no picked order, so they fall back to the current one.
          const pickedTask = await Task.findOne({
            _id: { $in: claimedIds },
            businessThankYouPicked: true,
          }).select(EMAIL_FIELDS);
          const emailTask = pickedTask || task;

          await sendBusinessThankYouEmail(emailTask);
          processedCustomers.add(emailNormalized);
          emailsSent++;
          console.log(`[Business Thank You] Sent to ${emailTask.email} for task ${emailTask.orderNumber}`);
        } catch (error) {
          console.error(`[Business Thank You] Error sending to ${task.email} for task ${task.orderNumber}:`, error);
          try {
            await releaseClaim(claimedIds, sentAt);
          } catch (releaseError) {
            console.error(`[Business Thank You] Error releasing claim for ${task.email} (rows stay marked sent):`, releaseError);
          }
        }
      }

      if (page.length < PAGE_SIZE) break;
    }

    console.log(`[Business Thank You] Completed: ${emailsSent} emails sent, ${emailsSkipped} skipped, ${scanned} scanned`);
  } catch (error) {
    console.error('[Business Thank You] Error in sendScheduledBusinessThankYouEmails:', error);
  }
}

// Wednesday 11:00, UK time (GMT or BST).
let running = false;
cron.schedule('0 11 * * 3', async () => {
  if (running) return; // skip if the previous run is still sending
  running = true;
  try {
    await sendScheduledBusinessThankYouEmails();
  } finally {
    running = false;
  }
}, {
  timezone: LONDON_TZ,
});

console.log('[Business Thank You] Scheduler running - will send ticked business thank-you emails Wednesdays at 11:00 Europe/London');

module.exports = { sendScheduledBusinessThankYouEmails };

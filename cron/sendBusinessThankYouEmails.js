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
    { $project: { emailNorm: { $toLower: '$email' } } },
    { $match: { emailNorm: { $in: emails } } },
  ]);

  return new Set(rows.map((row) => row.emailNorm));
}

async function markEmailSent(emailNormalized, sentAt) {
  const escaped = emailNormalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  await Task.updateMany(
    {
      email: new RegExp(`^${escaped}$`, 'i'),
      businessThankYou: true,
      businessThankYouSent: { $ne: true },
    },
    { $set: { businessThankYouSent: true, businessThankYouSentAt: sentAt } },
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
        .select(
          'email firstName lastName orderNumber bussinessName businessThankYouSent collectionAddress postcode date',
        );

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

        try {
          await sendBusinessThankYouEmail(task);
          const sentAt = new Date();
          await markEmailSent(emailNormalized, sentAt);
          processedCustomers.add(emailNormalized);
          emailsSent++;
          console.log(`[Business Thank You] Sent to ${task.email} for task ${task.orderNumber}`);
        } catch (error) {
          console.error(`[Business Thank You] Error sending to ${task.email} for task ${task.orderNumber}:`, error);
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

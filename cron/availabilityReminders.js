const cron = require('node-cron');
const { remindMissingDrivers, alertOffice } = require('../services/availabilityReminderService');

// Set to false to stop the Saturday reminders.
const REMINDERS_ENABLED = true;

const LONDON = { timezone: 'Europe/London' };

const run = (label, job) => async () => {
  try {
    console.log(`[Availability Reminder] ${label}:`, JSON.stringify(await job()));
  } catch (error) {
    console.error(`[Availability Reminder] ${label} failed:`, error);
  }
};

if (REMINDERS_ENABLED) {
  // Saturday 10:00 and 16:00: drivers who have not submitted. Saturday 18:00: the office.
  cron.schedule('0 10,16 * * 6', run('Drivers', () => remindMissingDrivers()), LONDON);
  cron.schedule('0 18 * * 6', run('Office', () => alertOffice()), LONDON);
  console.log('[Availability Reminder] Scheduler running (Saturday 10:00, 16:00, 18:00 London).');
} else {
  console.log('[Availability Reminder] Off.');
}

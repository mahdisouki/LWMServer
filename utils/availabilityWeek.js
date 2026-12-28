const DAY_MS = 24 * 60 * 60 * 1000;

const londonFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** London calendar day of an instant, as YYYY-MM-DD. */
function londonDateKey(date) {
  const parts = Object.fromEntries(
    londonFormatter.formatToParts(new Date(date)).map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
}

// Date keys are calendar days, so the arithmetic is done in UTC, where every day has 24 hours.
function addDays(dateKey, count) {
  return new Date(Date.parse(`${dateKey}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10);
}

function dayOfWeek(dateKey) {
  return new Date(`${dateKey}T00:00:00Z`).getUTCDay(); // 0 = Sunday
}

function getWeekDays(weekStart) {
  return Array.from({ length: 7 }, (_, index) => addDays(weekStart, index));
}

function isValidWeekStart(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return false;
  return parsed.getUTCDay() === 1;
}

/** First Monday after today's London date. */
function getNextWeekStart(now) {
  const today = londonDateKey(now);
  return addDays(today, (8 - dayOfWeek(today)) % 7 || 7);
}

/** Drivers submit next week's availability on Saturday only, London time. */
function isSubmissionOpen(weekStart, now) {
  return dayOfWeek(londonDateKey(now)) === 6 && weekStart === getNextWeekStart(now);
}

/** The seven days in order, or null unless each day appears once with a true/false value. */
function normalizeDays(weekStart, days) {
  if (!Array.isArray(days) || days.length !== 7) return null;
  const byKey = new Map();
  for (const day of days) {
    if (!day || typeof day.available !== 'boolean') return null;
    byKey.set(day.dateKey, day.available);
  }
  const keys = getWeekDays(weekStart);
  if (!keys.every((dateKey) => byKey.has(dateKey))) return null;
  return keys.map((dateKey) => ({ dateKey, available: byKey.get(dateKey) }));
}

/** Days of the week covered by the given day-off records, first and last day included. */
function getDayOffKeys(weekStart, dayOffs) {
  const ranges = dayOffs.map(({ startDate, endDate }) => [
    londonDateKey(startDate),
    londonDateKey(endDate),
  ]);
  return new Set(
    getWeekDays(weekStart).filter((key) => ranges.some(([from, to]) => key >= from && key <= to)),
  );
}

module.exports = {
  londonDateKey,
  getWeekDays,
  isValidWeekStart,
  getNextWeekStart,
  isSubmissionOpen,
  normalizeDays,
  getDayOffKeys,
};

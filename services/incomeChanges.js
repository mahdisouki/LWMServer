/**
 * Keeps the saved driver income up to date. Jobs, costs and van changes are written from many
 * places, so this listens to the models instead: see trackIncome at the end.
 *
 * insertMany and bulkWrite are not covered. Nothing uses them for these models.
 */

/** Long enough for an action that writes several times to finish. */
const DELAY_MS = 2000;

const days = new Set();
let timer = null;

const logError = (error) =>
  console.error(`[Driver Income] Could not follow a change: ${error.message}`, error);

/**
 * Updates the days that changed. A day without an income is left alone: it is calculated when
 * its first shift ends.
 */
async function flush() {
  clearTimeout(timer);
  timer = null;
  const keys = [...days];
  days.clear();
  // Loaded here, because these need the models, and the models need this file
  const DriverIncome = require('../models/DriverIncome');
  const driverIncomeService = require('./driverIncomeService');
  await Promise.all(
    keys.map(async (dateKey) => {
      try {
        if (await DriverIncome.exists({ dateKey })) {
          await driverIncomeService.refreshDriverIncomes(dateKey);
        }
      } catch (error) {
        logError(error);
      }
    }),
  );
}

function noteDays(dates) {
  for (const date of dates) {
    const time = new Date(date ?? NaN);
    if (!Number.isNaN(time.getTime())) days.add(time.toISOString().slice(0, 10));
  }
  if (days.size && !timer) {
    timer = setTimeout(flush, DELAY_MS);
    timer.unref();
  }
}

const rootOf = (path) => path.split('.')[0];

function changedFields(update) {
  return Object.entries(update || {}).flatMap(([key, value]) =>
    key.startsWith('$') ? Object.keys(value || {}).map(rootOf) : [rootOf(key)],
  );
}

/**
 * Adds the hooks to a schema. An error in them is logged and never stops the change itself.
 *
 * @param {import('mongoose').Schema} schema
 * @param {object} options
 * @param {string[]} options.fields the fields that can change an income
 * @param {string[]} options.dayFields what daysOf needs
 * @param {(doc: object) => Date[]} options.daysOf the days a document counts for
 */
function trackIncome(schema, { fields, dayFields, daysOf }) {
  const readDays = async (model, filter) => {
    const docs = await model.find(filter).select(dayFields.join(' ')).lean();
    return { ids: docs.map(({ _id }) => _id), dates: docs.flatMap(daysOf) };
  };

  schema.pre('save', async function noteOldDay() {
    this.$locals.incomeDates = null;
    try {
      if (this.isNew) this.$locals.incomeDates = [];
      else if (fields.some((field) => this.isModified(field))) {
        // From the database: it is the old day, and it is there when the field was not selected
        this.$locals.incomeDates = (await readDays(this.constructor, { _id: this._id })).dates;
      }
    } catch (error) {
      logError(error);
    }
  });
  schema.post('save', function noteNewDay() {
    const { incomeDates } = this.$locals;
    if (incomeDates) noteDays([...incomeDates, ...daysOf(this)]);
  });

  const updates = ['updateOne', 'updateMany', 'findOneAndUpdate'];
  const deletes = ['deleteOne', 'deleteMany', 'findOneAndDelete'];
  schema.pre([...updates, ...deletes], { query: true, document: false }, async function noteOldDays() {
    this.incomeChange = null;
    try {
      const isRelevant =
        deletes.includes(this.op) ||
        changedFields(this.getUpdate()).some((field) => fields.includes(field));
      if (isRelevant) this.incomeChange = await readDays(this.model, this.getFilter());
    } catch (error) {
      logError(error);
    }
  });
  schema.post([...updates, ...deletes], { query: true, document: false }, async function noteNewDays() {
    if (!this.incomeChange) return;
    const { ids, dates } = this.incomeChange;
    noteDays(dates);
    if (deletes.includes(this.op) || !ids.length) return;
    try {
      noteDays((await readDays(this.model, { _id: { $in: ids } })).dates);
    } catch (error) {
      logError(error);
    }
  });
}

module.exports = { trackIncome, flush };

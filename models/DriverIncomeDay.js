const mongoose = require('mongoose');
const { Schema } = mongoose;

/** What the office must look at after the income of a day was calculated. Replaced by each run. */
const driverIncomeDaySchema = new Schema(
  {
    dateKey: { type: String, required: true, unique: true },
    /** False when all lists are empty. */
    needsAttention: { type: Boolean, default: false },
    /** Vans with a wrong amount, which have no new income. */
    failed: [Schema.Types.Mixed],
    /** Jobs and costs without an owner. */
    unassignedJobs: [Schema.Types.Mixed],
    unassignedCosts: [Schema.Types.Mixed],
    /** Records that would have another income now, but cannot change any more. */
    changedAfterInvoice: [Schema.Types.Mixed],
  },
  { timestamps: true },
);

module.exports = mongoose.model('DriverIncomeDay', driverIncomeDaySchema);

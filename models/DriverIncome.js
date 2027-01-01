const mongoose = require('mongoose');
const { Schema } = mongoose;
const { JOB_KINDS, COST_KINDS } = require('../services/driverIncomeCalc');

/**
 * What one owner earned with one unit on one day. Separate from Payroll, which does not change.
 * Everybody gets a record, so that it can be compared with the salary. Only `payable` ones are
 * really paid. All amounts are in pounds.
 */
const driverIncomeSchema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    /** Null for the costs of an owner who was on no unit. */
    truckId: { type: Schema.Types.ObjectId, ref: 'Truck', default: null },
    /** The van on the unit. With `payable`, it tells who owned this van on this day. */
    vanId: { type: Schema.Types.ObjectId, ref: 'Van', default: null },
    dateKey: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },

    // As they were when the record was made. Later changes to the profile do not change them.
    payable: { type: Boolean, required: true },
    percentage: { type: Number, required: true, min: 0, max: 100 },
    includesVat: { type: Boolean, required: true },

    /** Everybody who had a shift on the unit, to compare the income with their salaries. */
    crewIds: [{ type: Schema.Types.ObjectId, ref: 'User' }],
    jobs: [
      {
        _id: false,
        taskId: { type: Schema.Types.ObjectId, ref: 'Task' },
        orderNumber: { type: String },
        kind: { type: String, enum: JOB_KINDS },
        incVat: { type: Number },
        exVat: { type: Number },
      },
    ],
    routeValue: { type: Number, required: true },
    share: { type: Number, required: true },
    costs: [
      {
        _id: false,
        kind: { type: String, enum: COST_KINDS },
        /** The expense, fuel log, tipping request or fine; for cash, the job. */
        refId: { type: Schema.Types.ObjectId },
        /** Who it is from. */
        userId: { type: Schema.Types.ObjectId, ref: 'User' },
        amount: { type: Number },
      },
    ],
    costsTotal: { type: Number, required: true },
    /** Below zero when the costs are higher than the share. */
    income: { type: Number, required: true },

    /** Only an open record can change. */
    status: { type: String, enum: ['open', 'invoiced', 'paid', 'debt'], default: 'open' },
    /** The invoice or debt this day is on. */
    invoiceId: { type: Schema.Types.ObjectId, ref: 'DriverInvoice' },
    /** What changed after that and is on no invoice yet. Once paid, it goes on the next one. */
    correction: { type: Number, default: 0 },
    /** What later invoices already added or took off. */
    corrected: { type: Number, default: 0 },
  },
  { timestamps: true },
);

driverIncomeSchema.index({ ownerId: 1, truckId: 1, dateKey: 1 }, { unique: true });
driverIncomeSchema.index({ dateKey: 1 });

module.exports = mongoose.model('DriverIncome', driverIncomeSchema);

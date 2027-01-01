const mongoose = require('mongoose');
const { Schema } = mongoose;

const amount = { type: Number, required: true };

/**
 * One month of a subcontractor owner, closed: either an invoice to LWM, or a debt when the costs
 * were higher than the share. Everything on it is a copy, so later changes never alter it.
 * All amounts are in pounds.
 */
const driverInvoiceSchema = new Schema(
  {
    ownerId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    month: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    kind: { type: String, enum: ['invoice', 'debt'], required: true },
    /** Counts up per owner and is never used twice. A debt has none. */
    number: { type: String },

    /** An invoice: sent, approved, paid. A debt: open, paid. Both can be rejected. */
    status: { type: String, enum: ['sent', 'approved', 'open', 'paid', 'rejected'], required: true },
    /** False once rejected, so that the month can be invoiced again. */
    isLive: { type: Boolean, default: true },
    rejectReason: { type: String },

    lines: [
      {
        _id: false,
        incomeId: { type: Schema.Types.ObjectId, ref: 'DriverIncome' },
        dateKey: { type: String },
        unit: { type: String },
        routeValue: amount,
        includesVat: { type: Boolean },
        percentage: { type: Number },
        share: amount,
        costsTotal: amount,
        income: amount,
      },
    ],
    /** Days that were already paid, and changed after that. Below zero is taken off. */
    adjustments: [
      {
        _id: false,
        incomeId: { type: Schema.Types.ObjectId, ref: 'DriverIncome' },
        dateKey: { type: String },
        amount,
      },
    ],
    /** What was taken off, by kind. */
    costs: [{ _id: false, kind: { type: String }, amount }],
    totals: {
      routeValue: amount,
      share: amount,
      costsTotal: amount,
      adjustments: amount,
      /** To pay to the owner. Below zero for a debt: what the owner pays back. */
      total: amount,
    },

    supplier: {
      name: { type: String },
      companyNumber: { type: String },
      vatNumber: { type: String },
      address: { type: String },
      postcode: { type: String },
      accountName: { type: String },
      accountNumber: { type: String },
      sortCode: { type: String },
    },

    /** Uploaded when the owner attached an invoice from their accountant. */
    source: { type: String, enum: ['system', 'uploaded'], default: 'system' },
    file: { type: Buffer, select: false },

    createdBy: { type: Schema.Types.ObjectId, ref: 'User' },
    approvedAt: { type: Date },
    approvedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    rejectedAt: { type: Date },
    rejectedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    paidAt: { type: Date },
    paidBy: { type: Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

// The database itself refuses a second invoice for the same month.
driverInvoiceSchema.index(
  { ownerId: 1, month: 1 },
  { unique: true, partialFilterExpression: { isLive: true } },
);
driverInvoiceSchema.index({ month: 1 });

module.exports = mongoose.model('DriverInvoice', driverInvoiceSchema);

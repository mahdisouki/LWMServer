const mongoose = require('mongoose');

/**
 * Quote threads with a new customer reply, waiting for the background item check.
 * One job per thread; survives Node restarts. See services/quoteCheckWorker.js.
 */
const pendingQuoteCheckSchema = new mongoose.Schema(
  {
    threadId: { type: String, required: true, trim: true, unique: true },
    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Admin',
      required: true,
    },
    /** New customer emails, for their photos (the text is read from the whole thread). */
    messageIds: { type: [String], default: [] },
    status: {
      type: String,
      enum: ['pending', 'processing', 'failed'],
      default: 'pending',
    },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, required: true },
    lastError: { type: String, default: null },
  },
  { timestamps: true },
);

pendingQuoteCheckSchema.index({ status: 1, nextAttemptAt: 1 });

module.exports = mongoose.model('PendingQuoteCheck', pendingQuoteCheckSchema);

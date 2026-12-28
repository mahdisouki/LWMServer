const mongoose = require('mongoose');

const quoteItemSchema = new mongoose.Schema(
  {
    item_name: { type: String, default: '' },
    phrase: { type: String, default: '' },
    quantity: { type: Number, default: 0 },
    price: { type: Number, default: null },
    final_price: { type: Number, default: null },
    /** Unit price before the position fee; set with `position` when saved from the UI. */
    base_price: { type: Number },
    position: {
      type: String,
      enum: ['Outside', 'Inside', 'InsideWithDismantling'],
    },
    inside: { type: Number, default: null },
    inside_with_dismantling: { type: Number, default: null },
    type: { type: String, default: null },
    source: {
      type: String,
      enum: ['python', 'detection_ai'],
      default: 'python',
    },
    imageUrl: { type: String, default: null },
  },
  { _id: false },
);

const itemQuantitySchema = new mongoose.Schema(
  { key: { type: String, required: true }, quantity: { type: Number, default: 0 } },
  { _id: false },
);

/** The AI's own reading of the quote, see services/quoteItemChanges.js. */
const aiItemsSchema = new mongoose.Schema(
  {
    messageAt: { type: Number, default: 0 },
    text: { type: [quoteItemSchema], default: [] },
    photos: { type: [quoteItemSchema], default: [] },
    overrides: { type: [itemQuantitySchema], default: [] },
    reviewed: { type: [itemQuantitySchema], default: [] },
  },
  { _id: false },
);

const threadClassificationSchema = new mongoose.Schema(
  {
    threadId: { type: String, required: true, trim: true, unique: true },
    messageId: { type: String, default: null },
    aiCategory: { type: String, default: null },
    confidence: { type: Number, default: null },
    reason: { type: String, default: null },
    status: {
      type: String,
      enum: ['pending', 'done', 'failed'],
      default: 'pending',
    },
    classifiedAt: { type: Date, default: null },
    latestMessageId: { type: String, default: null },
    snippet: { type: String, default: '' },
    from: { type: String, default: '' },
    to: { type: String, default: '' },
    cc: { type: String, default: '' },
    subject: { type: String, default: '' },
    date: { type: String, default: '' },
    internalDate: { type: String, default: null },
    threadMessageCount: { type: Number, default: 1 },
    labelIds: { type: [String], default: [] },
    /** The staff list. The AI fills it once, afterwards it only proposes changes. */
    quoteItems: { type: [quoteItemSchema], default: [] },
    aiItems: { type: aiItemsSchema, select: false },
  },
  { timestamps: true },
);

threadClassificationSchema.index({ aiCategory: 1 });
threadClassificationSchema.index({ aiCategory: 1, internalDate: -1 });
threadClassificationSchema.index({
  status: 1,
  aiCategory: 1,
  internalDate: -1,
});

module.exports = mongoose.model(
  'ThreadClassification',
  threadClassificationSchema,
);

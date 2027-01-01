const mongoose = require('mongoose');
const { Schema } = mongoose;

const tippingRequestSchema = new Schema({
    userId: {
        type: Schema.Types.ObjectId,
        ref: 'User',
        required: true
    },
    truckId: {
        type: Schema.Types.ObjectId,
        ref: 'Truck',
        required: false
    },
    notes: {
        type: String
    },
    status: {
        type: String,
        enum: ['Pending', 'Accepted', 'Denied'],
        default: 'Pending',
        required: true
    },
    isShipped: {
        type: Boolean,
        default: false
    },
    emptyTipping: {
        type: Boolean,
        default: false
    },
    tippingProof: {
        type: [String]
    },
    price: {
        type: Number
    },
    tipdate: {
        type: Date
    },
    tippingPlace: {
        type: Schema.Types.ObjectId,
        ref: "TippingPlace"
    },
    storagePlace: {
        type: Schema.Types.ObjectId,
        ref: "StoragePlace"
    },
    isAiGenerated: { type: Boolean, default: false },
    aiGeneratedAt: { type: Date, required: false },
    createdBy: {
        type: Schema.Types.ObjectId,
        ref: "User"
    },
    createdAt: {
        type: Date,
        default: Date.now
    }
}, { timestamps: true });

// A change updates the driver income of that day
require('../services/incomeChanges').trackIncome(tippingRequestSchema, {
  fields: ['status', 'price', 'tipdate', 'userId', 'truckId'],
  dayFields: ['tipdate', 'createdAt'],
  daysOf: ({ tipdate, createdAt }) => [tipdate || createdAt],
});

const TippingRequest = mongoose.model('TippingRequest', tippingRequestSchema);

module.exports = TippingRequest;
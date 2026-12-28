const mongoose = require('mongoose');

const yeastarCallRecordingSchema = new mongoose.Schema(
  {
    extension: { type: String, required: true, trim: true, index: true },
    peerNumber: { type: String, required: true, trim: true },
    peerName: { type: String, trim: true, default: '' },
    callId: { type: String, trim: true, default: '' },
    startedAt: { type: Date, required: true, index: true },
    endedAt: { type: Date, required: true },
    durationSec: { type: Number, default: 0 },
    source: { type: String, enum: ['yeastar', 'local'], required: true },
    yeastarRecordingId: { type: Number },
    yeastarFile: { type: String, trim: true, default: '' },
    audioUrl: { type: String, trim: true, default: '' },
    cloudinaryPublicId: { type: String, trim: true, default: '' },
    mimeType: { type: String, trim: true, default: '' },
  },
  { timestamps: true },
);

yeastarCallRecordingSchema.index(
  { yeastarRecordingId: 1 },
  { unique: true, sparse: true },
);
yeastarCallRecordingSchema.index({ extension: 1, startedAt: -1 });

module.exports = mongoose.model('YeastarCallRecording', yeastarCallRecordingSchema);

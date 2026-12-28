const mongoose = require('mongoose');
const { Schema } = mongoose;

const driverAvailabilitySchema = new Schema(
  {
    driverId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    weekStart: { type: String, required: true }, // Monday, YYYY-MM-DD
    days: [
      {
        _id: false,
        dateKey: { type: String, required: true }, // YYYY-MM-DD
        available: { type: Boolean, required: true },
      },
    ],
    submittedAt: { type: Date, default: null }, // when the driver submitted; once only
    // Last office user who edited the week.
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

// One record per driver per week. The one-submission rule in driverAvailabilityService relies on it.
driverAvailabilitySchema.index({ driverId: 1, weekStart: 1 }, { unique: true });

module.exports = mongoose.model('DriverAvailability', driverAvailabilitySchema);

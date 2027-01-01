const mongoose = require('mongoose');
const { Schema } = mongoose;

const fuelSchema = new Schema(
  {
    driverId: {
      type: Schema.Types.ObjectId,
      ref: 'Driver',
      required: true,
    },
    dailySheetId: {
      type: Schema.Types.ObjectId,
      ref: 'DailySheet',
      required: false,
    },
    truckId: {
      type: Schema.Types.ObjectId,
      ref: 'Truck',
      required: false,
    },
    vanId: {
      type: Schema.Types.ObjectId,
      ref: 'Van',
      required: false,
    },
    truckName: { type: String },
    fuelNumber: { type: String },
    amount: { type: Number, required: true },
    litres: { type: Number },
    time: { type: Date, default: Date.now },
    station: { type: String },
    addedBy: { type: String },
    imageProof: { type: String },
    date: { type: Date, default: Date.now },
    linkedToDailySheet: { type: Boolean, default: false },
  },
  { timestamps: true },
);

// A change updates the driver income of that day
require('../services/incomeChanges').trackIncome(fuelSchema, {
  fields: ['driverId', 'truckId', 'amount', 'date', 'time'],
  dayFields: ['date'],
  daysOf: ({ date }) => [date],
});

const Fuel = mongoose.model('Fuel', fuelSchema);
module.exports = Fuel;

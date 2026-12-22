/**
 * Backfill truck, van, and fuel card on Fuel documents that do not have a truck yet.
 *
 * Linked logs use the daily sheet truck and van for that day.
 * Unlinked logs use the driver assignment range for that date.
 *
 * Run: node scripts/backfillFuelUnit.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
require('../models/DailySheet');
const Fuel = require('../models/Fuel');
const DailySheet = require('../models/DailySheet');
const { resolveFuelUnit, applyFuelUnit } = require('../services/fuelUnitService');

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI;
if (!MONGO_URI) {
  console.error('MONGO_URI or MONGODB_URI not set in .env');
  process.exit(1);
}

const run = async () => {
  await mongoose.connect(MONGO_URI);

  const fuels = await Fuel.find({
    $or: [{ truckId: { $exists: false } }, { truckId: null }],
  });

  let updated = 0;
  let unresolved = 0;

  for (const fuel of fuels) {
    const dailySheet = fuel.dailySheetId
      ? await DailySheet.findById(fuel.dailySheetId).select('truckId vanId date').lean()
      : null;
    const unit = await resolveFuelUnit({
      driverId: fuel.driverId,
      date: dailySheet?.date || fuel.date,
      dailySheet,
    });

    if (!unit.truckId) {
      unresolved += 1;
      continue;
    }

    applyFuelUnit(fuel, unit);
    await fuel.save();
    updated += 1;
  }

  console.log(JSON.stringify({ scanned: fuels.length, updated, unresolved }));
  await mongoose.disconnect();
};

run().catch(async (error) => {
  console.error(error.message);
  await mongoose.disconnect();
  process.exit(1);
});

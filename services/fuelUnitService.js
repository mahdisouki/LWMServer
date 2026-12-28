const DailySheet = require('../models/DailySheet');
const Truck = require('../models/Truck');
const Van = require('../models/Van');
const UnitAssignmentLogRange = require('../models/UnitAssignmentLogRange');

function localDayBounds(date) {
  const value = date instanceof Date ? date : new Date(date);
  const start = new Date(value);
  start.setHours(0, 0, 0, 0);
  const end = new Date(value);
  end.setHours(23, 59, 59, 999);
  return { start, end };
}

async function findDailySheetForDriverDate(driverId, date) {
  const { start, end } = localDayBounds(date);
  return DailySheet.findOne({
    driverId,
    date: { $gte: start, $lte: end },
  })
    .select('truckId vanId date')
    .lean();
}

async function findRangeRefOnDate({ truckId, type, refId, date }) {
  const { start, end } = localDayBounds(date);
  const filter = {
    type,
    startAt: { $lte: end },
    $or: [{ endAt: null }, { endAt: { $gte: start } }],
  };
  if (truckId) filter.truckId = truckId;
  if (refId) filter.refId = refId;
  return UnitAssignmentLogRange.findOne(filter).sort({ startAt: -1 }).lean();
}

async function resolveFuelUnit({ driverId, date, dailySheet }) {
  const sheet = dailySheet || (driverId && date ? await findDailySheetForDriverDate(driverId, date) : null);
  let truckId = sheet?.truckId || null;
  let vanId = sheet?.vanId || null;

  if (!truckId && driverId && date) {
    const driverRange = await findRangeRefOnDate({ type: 'driver', refId: driverId, date });
    truckId = driverRange?.truckId || null;
    if (truckId) {
      const vanRange = await findRangeRefOnDate({ truckId, type: 'van', date });
      vanId = vanRange?.refId || vanId;
    }
  }

  const truck = truckId ? await Truck.findById(truckId).select('name').lean() : null;
  const van = vanId ? await Van.findById(vanId).select('fuelNumber').lean() : null;

  return {
    truckId: truckId || undefined,
    vanId: vanId || undefined,
    truckName: truck?.name || undefined,
    fuelNumber: van?.fuelNumber ? String(van.fuelNumber) : undefined,
  };
}

function applyFuelUnit(target, unit) {
  target.truckId = unit.truckId || null;
  target.vanId = unit.vanId || null;
  target.truckName = unit.truckName || null;
  target.fuelNumber = unit.fuelNumber || null;
}

module.exports = {
  resolveFuelUnit,
  applyFuelUnit,
};

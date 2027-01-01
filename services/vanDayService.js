const UnitAssignmentLogRange = require('../models/UnitAssignmentLogRange');
const Truck = require('../models/Truck');
const { User, STAFF_TYPES } = require('../models/User');

const idOf = (value) => (value ? String(value) : null);
const PEOPLE = ['driver', 'helper'];

/**
 * The first time that is on this day, or the end of the day. Midnight means that only a date was
 * entered, so it must not be read as "before the morning handover".
 */
function timeOnDay(times, { startOfDay, endOfDay }) {
  return times.find((time) => time && time > startOfDay && time <= endOfDay) || endOfDay;
}

/**
 * Replacing somebody on a unit leaves their range open. It ends when the next one starts, so
 * that an old open range does not come back when the newest one has ended.
 */
function closeReplacedRanges(rows) {
  const next = new Map();
  return [...rows]
    .sort((a, b) => a.startAt - b.startAt)
    .reverse()
    .map((row) => {
      const truckId = idOf(row.truckId);
      const key = `${truckId}:${row.type}`;
      const ends = [row.endAt, next.get(key)].filter(Boolean);
      next.set(key, row.startAt);
      return {
        truckId,
        type: row.type,
        refId: idOf(row.refId),
        startAt: row.startAt,
        endAt: ends.length ? new Date(Math.min(...ends)) : null,
      };
    })
    .reverse();
}

const isOnDay = ({ endAt }, { startOfDay }) => !endAt || endAt >= startOfDay;

/** The newest range at that time if it was still used that day, or else the next one that day. */
function rangeAt(ranges, time, day) {
  const current = ranges.filter(({ startAt }) => startAt <= time).pop();
  if (current && isOnDay(current, day)) return current;
  return ranges.find(({ startAt }) => startAt > time);
}

/** One van is one company: its owner gets everything, whoever drives it. */
async function findVanOwners(vanIds) {
  const owners = await User.find({
    staffType: STAFF_TYPES.SUBCONTRACTOR_OWNER,
    subcontractorVan: { $in: vanIds },
  })
    .select('subcontractorVan')
    .lean();
  return new Map(owners.map((owner) => [idOf(owner.subcontractorVan), idOf(owner._id)]));
}

/**
 * Who had which unit on a day, from the assignment history.
 *
 * @param {{ startOfDay: Date, endOfDay: Date }} day
 * @param {object} about
 * @param {string[]} [about.truckIds] the units to look up
 * @param {string[]} [about.userIds] the people to look up
 * @param {Map<string, string|null>} [about.vanOwners] the owners of vans on that day, when they
 *   are already known. The profiles only have the owner of today.
 */
async function loadVanDay(day, { truckIds = [], userIds = [], vanOwners: knownOwners = [] }) {
  const startAt = { $lte: day.endOfDay };
  const [own, trucks] = userIds.length
    ? await Promise.all([
        UnitAssignmentLogRange.find({
          type: { $in: PEOPLE },
          refId: { $in: userIds },
          startAt,
        }).lean(),
        Truck.find({
          $or: [
            { 'extraDrivers.driverId': { $in: userIds } },
            { 'extraHelpers.helperId': { $in: userIds } },
          ],
        })
          .select('extraDrivers extraHelpers')
          .lean(),
      ])
    : [[], []];

  const units = new Set([...truckIds, ...own.map((r) => r.truckId), ...trucks.map((t) => t._id)].map(idOf));
  const ranges = closeReplacedRanges(
    await UnitAssignmentLogRange.find({
      truckId: { $in: [...units] },
      type: { $in: [...PEOPLE, 'van'] },
      startAt,
    })
      .sort({ startAt: 1 })
      .lean(),
  );
  const currentOwners = await findVanOwners([
    ...new Set(ranges.filter(({ type }) => type === 'van').map(({ refId }) => refId)),
  ]);
  const vanOwners = new Map([...currentOwners, ...knownOwners]);

  /**
   * The owner of the unit at that time. For a van that is not a company van, this is its main
   * driver, so that the income can be compared with the salary.
   */
  function ownerOfUnit(truckId, time) {
    const find = (type) =>
      rangeAt(ranges.filter((r) => r.truckId === truckId && r.type === type), time, day)?.refId ||
      null;
    const driverId = find('driver');
    const vanId = find('van');
    return { truckId, vanId, driverId, ownerId: vanOwners.get(vanId) || driverId };
  }

  function findExtraUnit(userId, time) {
    const isActive = ({ startDate, endDate }) =>
      (!startDate || startDate <= time) && (!endDate || endDate >= day.startOfDay);
    const truck = trucks.find(
      ({ extraDrivers = [], extraHelpers = [] }) =>
        extraDrivers.some((e) => idOf(e.driverId) === userId && isActive(e)) ||
        extraHelpers.some((e) => idOf(e.helperId) === userId && isActive(e)),
    );
    return truck && idOf(truck._id);
  }

  /** The owner of the unit this person was on. Without a unit that day, the last one they had. */
  function ownerOfPerson(userId, time) {
    const mine = ranges.filter((r) => PEOPLE.includes(r.type) && r.refId === userId);
    const range = rangeAt(mine, time, day);
    const extraUnit = !range && findExtraUnit(userId, time);
    if (extraUnit) return { ...ownerOfUnit(extraUnit, time), onDay: true };

    const last = range || mine[mine.length - 1];
    if (!last) return null;
    // Just before a handover, and not after it
    const own = new Date(Math.min(Math.max(time, last.startAt), last.endAt ? last.endAt - 1 : time));
    const unit = range
      ? ownerOfUnit(last.truckId, own)
      : ownerAtPastTime(last.truckId, own);
    return { ...unit, onDay: Boolean(range) };
  }

  function ownerAtPastTime(truckId, time) {
    const find = (type) =>
      ranges
        .filter((r) => r.truckId === truckId && r.type === type && r.startAt <= time)
        .filter((r) => !r.endAt || r.endAt > time)
        .pop()?.refId;
    const vanId = find('van') || null;
    return { truckId, vanId, ownerId: vanOwners.get(vanId) || find('driver') || null };
  }

  return { ownerOfUnit, ownerOfPerson };
}

module.exports = { idOf, timeOnDay, loadVanDay };

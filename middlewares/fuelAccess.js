const Fuel = require('../models/Fuel');

const isAdmin = ({ roleType, role }) => roleType === 'Admin' || Boolean(role?.includes('Admin'));
const dayOf = (date) => new Date(date).toDateString();

/** The office, or the person whose fuel it is. Use after isAuth, with :driverId in the path. */
exports.isAdminOrSelf = (req, res, next) => {
  if (isAdmin(req.user) || String(req.user._id) === req.params.driverId) return next();
  return res.status(403).json({ success: false, message: 'Forbidden: Insufficient permissions' });
};

/**
 * Fuel is taken off a driver's income. Drivers can record and correct their own fuel, but only
 * the office enters the amount, and a fuel log with an amount stays on its day.
 */
exports.protectFuelAmount = async (req, res, next) => {
  try {
    if (isAdmin(req.user)) return next();
    const { amount, ...body } = req.body || {};
    req.body = body;

    const { fuelLogId, date } = req.params;
    const isMoved = fuelLogId && body.date !== undefined && dayOf(body.date) !== dayOf(date);
    if (isMoved && (await Fuel.exists({ _id: fuelLogId, amount: { $gt: 0 } }))) {
      return res.status(403).json({
        success: false,
        message: 'The office has already entered the amount. Ask the office to change the date.',
      });
    }
    return next();
  } catch (error) {
    return res.status(500).json({ message: 'Failed to check the fuel log', error: error.message });
  }
};

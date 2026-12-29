const { STAFF_TYPES } = require('../models/User');

/** A driver or helper whose staff type is subcontractor owner, and who still works with us. */
exports.isSubcontractorOwner = (req, res, next) => {
  const { staffType, role, isStillWorking } = req.user;
  const isOwner =
    staffType === STAFF_TYPES.SUBCONTRACTOR_OWNER &&
    ['Driver', 'Helper'].some((name) => role?.includes(name)) &&
    isStillWorking !== false;

  if (!isOwner) {
    return res.status(403).json({
      success: false,
      message: 'Availability is only for subcontractor owners',
    });
  }

  next();
};

exports.checkRole = (...allowedRoles) => (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ success: false, message: 'Unauthorized' });
  }

  const roles = allowedRoles.flat().filter(Boolean);
  if (!roles.length) {
    return res.status(500).json({ success: false, message: 'Role check misconfigured' });
  }

  const roleType = req.user.roleType;
  const userRoles = Array.isArray(req.user.role) ? req.user.role : [];
  const hasRole =
    roles.includes(roleType) || roles.some((r) => userRoles.includes(r));

  if (!hasRole) {
    return res.status(403).json({
      success: false,
      message: 'Forbidden: Insufficient permissions',
    });
  }

  next();
};

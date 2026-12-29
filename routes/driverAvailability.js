const express = require('express');
const router = express.Router();
const driverAvailabilityCtrl = require('../controllers/driverAvailabilityCtrl');
const { isAuth } = require('../middlewares/auth');
const { checkRole, isSubcontractorOwner } = require('../middlewares/role');

// Subcontractor owner. The /me routes stay first, so "me" is never read as a driver id.
router.get('/availability/me/:weekStart', isAuth, isSubcontractorOwner, driverAvailabilityCtrl.getMyWeek);
router.put('/availability/me/:weekStart', isAuth, isSubcontractorOwner, driverAvailabilityCtrl.submitMyWeek);

// Office
router.get('/availability', isAuth, checkRole('Admin'), driverAvailabilityCtrl.getTeamWeek);
router.put('/availability/:driverId/:weekStart', isAuth, checkRole('Admin'), driverAvailabilityCtrl.officeUpdateWeek);

module.exports = router;

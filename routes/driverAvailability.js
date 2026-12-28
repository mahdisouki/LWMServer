const express = require('express');
const router = express.Router();
const driverAvailabilityCtrl = require('../controllers/driverAvailabilityCtrl');
const { isAuth } = require('../middlewares/auth');

// The /me routes stay first, so "me" is never read as a driver id.
router.get('/availability/me/:weekStart', isAuth, driverAvailabilityCtrl.getMyWeek);
router.put('/availability/me/:weekStart', isAuth, driverAvailabilityCtrl.submitMyWeek);

// TODO before release: office only. Any logged-in user can call these until roles are added.
router.get('/availability', isAuth, driverAvailabilityCtrl.getTeamWeek);
router.put('/availability/:driverId/:weekStart', isAuth, driverAvailabilityCtrl.officeUpdateWeek);

module.exports = router;

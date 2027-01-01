const express = require('express');
const router = express.Router();
const driverIncomeCtrl = require('../controllers/driverIncomeCtrl');
const { isAuth } = require('../middlewares/auth');
const { checkRole } = require('../middlewares/role');

// Every driver and helper can ask, and gets only what LWM pays to them as a company. An owner who
// went back to a salary can still see the months before.
router.get('/driver-income/me', isAuth, checkRole('Driver', 'Helper'), driverIncomeCtrl.getMine);

// Office
router.get('/driver-income', isAuth, checkRole('Admin'), driverIncomeCtrl.getAll);
router.post('/driver-income/:incomeId/recalculate', isAuth, checkRole('Admin'), driverIncomeCtrl.recalculate);

module.exports = router;

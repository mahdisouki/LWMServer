const express = require("express");
const router = express.Router();
const dailySheetController = require("../controllers/dailySheetController");
const parser = require('../middlewares/multer'); // adjust path if needed
const { isAuth } = require('../middlewares/auth');
const { checkRole } = require('../middlewares/role');
const { isAdminOrSelf, protectFuelAmount } = require('../middlewares/fuelAccess');

const isOffice = [isAuth, checkRole('Admin')];
const isOwnFuel = [isAuth, isAdminOrSelf];

// Generate daily sheets for all drivers
router.post("/generate", dailySheetController.generateDailySheetsForAllDrivers);

// Update existing daily sheets when there are changes
router.post("/update-existing", dailySheetController.updateExistingDailySheets);

// Get daily sheets for all drivers by date
router.get("/sheets/:date", dailySheetController.getDailySheetsForAllDrivers);

// Update daily sheet for a specific driver by date
router.put(
  "/sheets/:driverId/:date",
  dailySheetController.updateDailySheetForDriver
);
router.get(
  "/sheets/:driverId/:date",
  dailySheetController.getDailySheetsbyId
);
router.post('/:driverId/:date/fuel', isOwnFuel, parser.single('imageProof'), protectFuelAmount, dailySheetController.addFuelLog);
router.get('/fuel/logs', isOffice, dailySheetController.getAllFuelLogs);
router.get('/:driverId/fuel', isOwnFuel, dailySheetController.getFuelLogsForDriver);
router.get('/:driverId/:date/fuel', isOwnFuel, dailySheetController.getFuelLogs);
router.patch('/:driverId/:date/fuel/:fuelLogId', isOwnFuel, protectFuelAmount, dailySheetController.updateFuelLog);
router.delete('/:driverId/:date/fuel/:fuelLogId', isOffice, dailySheetController.deleteFuelLog);
router.put('/update-price/:tippingRequestId', isOffice, dailySheetController.updateTippingPrice);
router.post('/:driverId/:date/expense', isOffice, parser.single('receipt'), dailySheetController.addExpense);
router.put('/:driverId/:date/expense/:expenseId', isOffice, parser.single('receipt'), dailySheetController.updateExpense);
router.delete('/:driverId/:date/expense/:expenseId', isOffice, dailySheetController.deleteExpense);
module.exports = router;

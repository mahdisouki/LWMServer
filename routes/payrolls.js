const express = require('express');
const PayrollCtrl = require('../controllers/payrollCtrl');
const router = express.Router();

// Middleware to protect routes if needed
const { isAuth } = require('../middlewares/auth');
const { checkRole } = require('../middlewares/role');

// Log start time for the day
router.post('/payroll/log-start-time', isAuth, PayrollCtrl.logStartTime);

// Log end time for the day
router.post('/payroll/log-end-time', isAuth, PayrollCtrl.logEndTime);

// Get individual payroll records for the logged-in user (?date= or ?startDate=&endDate= on startTime)
router.get('/payroll', isAuth, PayrollCtrl.getIndividualPayrollRecords);

// Update payroll record by payroll ID for the logged-in user
router.put('/payroll/:payrollId', isAuth, PayrollCtrl.updatePayrollRecord);

// Get total worked hours and salary for the logged-in user
router.get('/payroll/total', isAuth, PayrollCtrl.getTotalWorkedHoursAndSalaryForUser);

// Get worked hours and salary for all users (Admin access)
router.get('/payroll/all-users', isAuth, checkRole('Admin'), PayrollCtrl.getAllWorkedHoursAndSalaryForAllUsers);

// Reset payroll for a specific user
router.put('/payroll/reset/:userId', isAuth, checkRole('Admin'), PayrollCtrl.resetPayroll);

// Admin - Get all payroll records
router.get('/payroll/admin/all', isAuth, checkRole('Admin'), PayrollCtrl.getAllPayrolls);

// Admin - Get payroll records for a specific user by user ID
router.get('/payroll/admin/user/:userId', isAuth, checkRole('Admin'), PayrollCtrl.getPayrollsByUserId);

// Admin - Update 
// a payroll record for a user by payroll ID
router.put('/payroll/admin/update/:payrollId', isAuth, checkRole('Admin'), PayrollCtrl.updatePayrollAdmin);

// Admin - Create a payroll record for a user
router.post('/payroll/admin/create', isAuth, checkRole('Admin'), PayrollCtrl.createPayrollAdmin);

// Admin - Delete a payroll record for a user by payroll ID
router.delete('/payroll/admin/delete/:payrollId', isAuth, checkRole('Admin'), PayrollCtrl.deletePayroll);

// Mark payroll as paid
router.put('/payroll/mark-paid/:payrollId', isAuth, checkRole('Admin'), PayrollCtrl.markPayrollAsPaid);
router.get('/payroll/topExtra', isAuth, checkRole('Admin'), PayrollCtrl.getTopExtraHoursThisWeek);
router.get('/payroll/topExtraMonth', isAuth, checkRole('Admin'), PayrollCtrl.getTopExtraHoursThisMonth);

// Admin — process driver end-shift requests (incomplete jobs flow)
router.put(
  '/payroll/admin/end-shift-request/:requestId/accept',
  isAuth,
  checkRole('Admin'),
  PayrollCtrl.acceptEndShiftRequest
);
router.put(
  '/payroll/admin/end-shift-request/:requestId/reject',
  isAuth,
  checkRole('Admin'),
  PayrollCtrl.rejectEndShiftRequest
);
module.exports = router;

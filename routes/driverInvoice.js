const express = require('express');
const multer = require('multer');
const router = express.Router();
const ctrl = require('../controllers/driverInvoiceCtrl');
const { isAuth } = require('../middlewares/auth');
const { checkRole } = require('../middlewares/role');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
}).single('file');

/** The owner's own invoice. It has bank details, so it stays in the database, not on a public link. */
const readPdf = (req, res, next) =>
  upload(req, res, (error) => {
    if (error) {
      const isTooLarge = error.code === 'LIMIT_FILE_SIZE';
      return res
        .status(400)
        .json({ message: isTooLarge ? 'The PDF must be 5 MB or smaller' : 'The file is not valid' });
    }
    if (req.file && req.file.buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      return res.status(400).json({ message: 'The invoice must be a PDF' });
    }
    next();
  });

const crew = [isAuth, checkRole('Driver', 'Helper')];
const office = [isAuth, checkRole('Admin')];

// An owner who went back to a salary can still invoice and see the months before.
router.get('/driver-invoices/me', crew, ctrl.getMine);
router.get('/driver-invoices/me/preview', crew, ctrl.previewMine);
router.post('/driver-invoices/me', crew, readPdf, ctrl.createMine);
router.get('/driver-invoices/me/:invoiceId/pdf', crew, ctrl.getPdf);

// Office
const fromOffice = (req, res, next) => {
  req.isOffice = true;
  next();
};
router.get('/driver-invoices', office, ctrl.getAll);
router.get('/driver-invoices/preview', office, ctrl.previewAll);
router.post('/driver-invoices', office, readPdf, ctrl.createForOwner);
router.get('/driver-invoices/:invoiceId/pdf', office, fromOffice, ctrl.getPdf);
router.put('/driver-invoices/:invoiceId/approve', office, ctrl.approve);
router.put('/driver-invoices/:invoiceId/reject', office, ctrl.reject);
router.put('/driver-invoices/:invoiceId/paid', office, ctrl.markPaid);

module.exports = router;

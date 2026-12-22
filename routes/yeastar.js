const express = require('express');
const multer = require('multer');
const router = express.Router();
const yeastarCtrl = require('../controllers/yeastarCtrl');
const { isAuth } = require('../middlewares/auth');
const { checkRole } = require('../middlewares/role');

const admin = [isAuth, checkRole('Admin')];
const recordingUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

router.get('/status', ...admin, yeastarCtrl.getStatus);
router.get('/extensions', ...admin, yeastarCtrl.listExtensions);
router.get('/softphone-session', ...admin, yeastarCtrl.getSoftphoneSession);
router.post('/call', ...admin, yeastarCtrl.dial);
router.get('/recordings', ...admin, yeastarCtrl.listRecordings);
router.post('/recordings/settle', ...admin, yeastarCtrl.settleRecording);
router.post('/recordings/local', ...admin, recordingUpload.single('recording'), yeastarCtrl.uploadLocalRecording);
router.get('/recordings/:id/audio', ...admin, yeastarCtrl.streamRecording);

module.exports = router;

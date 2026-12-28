const yeastar = require('../services/yeastar/yeastarService');
const yeastarRecordings = require('../services/yeastar/yeastarRecordingService');
const { callClient, createCallSession } = require('../services/yeastar/clientCallService');

function handleError(res, err, fallback = 'Yeastar error') {
  const status = err.status || err.statusCode || 500;
  console.error('[Yeastar]', err.message);
  return res.status(status).json({
    success: false,
    message: err.message || fallback,
  });
}

exports.getStatus = async (req, res) => {
  try {
    const config = yeastar.getConfig();
    const softphoneConfigured = yeastar.isSoftphoneConfigured();
    return res.json({
      success: true,
      configured: yeastar.isConfigured(),
      softphoneConfigured,
      baseUrl: config.baseUrl,
      extension: config.extension,
      extensionName: config.extensionName,
      softphoneExtension: config.softphoneExtension,
      setupHint: yeastar.isConfigured()
        ? null
        : 'Set YEASTAR_CLIENT_ID and YEASTAR_CLIENT_SECRET in the server environment',
      softphoneHint: softphoneConfigured
        ? null
        : 'Set YEASTAR_LINKUS_ACCESS_ID and YEASTAR_LINKUS_ACCESS_KEY from Integrations → Linkus SDK, then restart',
    });
  } catch (err) {
    return handleError(res, err);
  }
};

/** Short-lived Linkus Web SDK login for the browser softphone. */
exports.getSoftphoneSession = async (req, res) => {
  try {
    const session = await yeastar.createSoftphoneSession({
      extension: req.query?.extension || req.body?.extension,
    });
    return res.json({ success: true, session });
  } catch (err) {
    return handleError(res, err, 'Yeastar softphone session failed');
  }
};

exports.listExtensions = async (req, res) => {
  try {
    const result = await yeastar.listExtensions();
    const config = yeastar.getConfig();
    const selected = result.extensions.find((row) => String(row.number) === config.extension) || null;
    return res.json({
      success: true,
      extension: config.extension,
      extensionName: config.extensionName,
      selected,
      total: result.total,
      extensions: result.extensions,
    });
  } catch (err) {
    return handleError(res, err);
  }
};

/** A driver or helper calls the client of one of their jobs. */
exports.callClient = async (req, res) => {
  try {
    await callClient({ user: req.user, taskId: req.params.taskId });
    return res.json({ success: true });
  } catch (err) {
    return handleError(res, err);
  }
};

/** The login with which the app calls the client of a job over the internet. */
exports.clientCallSession = async (req, res) => {
  try {
    const session = await createCallSession({ user: req.user, taskId: req.params.taskId });
    res.set('Cache-Control', 'no-store');
    return res.json({ success: true, session });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.dial = async (req, res) => {
  try {
    const callee = req.body?.callee || req.body?.phoneNumber || req.body?.number;
    const call = await yeastar.dial({
      callee,
      caller: req.body?.caller,
      autoAnswer: req.body?.autoAnswer === true || req.body?.autoAnswer === 'yes',
    });
    return res.json({ success: true, call });
  } catch (err) {
    return handleError(res, err);
  }
};

exports.listRecordings = async (req, res) => {
  try {
    const recordings = await yeastarRecordings.listRecordings(req.query?.limit);
    return res.json({ success: true, recordings });
  } catch (err) {
    return handleError(res, err, 'Failed to list recordings');
  }
};

exports.settleRecording = async (req, res) => {
  try {
    const result = await yeastarRecordings.settleRecording(req.body || {});
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err, 'Failed to settle recording');
  }
};

exports.uploadLocalRecording = async (req, res) => {
  try {
    const recording = await yeastarRecordings.saveLocalRecording({
      file: req.file,
      peerNumber: req.body?.peerNumber,
      peerName: req.body?.peerName,
      callId: req.body?.callId,
      startedAt: req.body?.startedAt,
      endedAt: req.body?.endedAt,
    });
    return res.json({ success: true, recording });
  } catch (err) {
    return handleError(res, err, 'Failed to save local recording');
  }
};

exports.streamRecording = async (req, res) => {
  try {
    const audio = await yeastarRecordings.openRecordingAudio(req.params.id);
    res.setHeader('Content-Type', audio.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${audio.fileName}"`);
    audio.stream.on('error', (streamError) => {
      console.error('[Yeastar]', streamError.message);
      if (!res.headersSent) {
        res.status(502).json({ success: false, message: 'Failed to stream recording' });
      } else {
        res.end();
      }
    });
    return audio.stream.pipe(res);
  } catch (err) {
    return handleError(res, err, 'Failed to stream recording');
  }
};

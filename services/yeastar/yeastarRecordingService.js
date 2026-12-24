const axios = require('axios');
const cloudinary = require('../../helper/cloudinaryConfig');
const YeastarCallRecording = require('../../models/YeastarCallRecording');
const yeastar = require('./yeastarService');

const SEARCH_PAD_BEFORE_SEC = 90;
const SEARCH_PAD_AFTER_SEC = 180;
const SEARCH_ATTEMPTS = 4;
const SEARCH_RETRY_MS = 2000;
const MATCH_WINDOW_MS = 3 * 60 * 1000;
const LOCAL_FOLDER = 'yeastar-recordings';

function digitsOnly(value) {
  return String(value || '').replace(/\D/g, '');
}

function numbersMatch(left, right) {
  const a = digitsOnly(left);
  const b = digitsOnly(right);
  if (!a || !b) return false;
  return a === b || a.endsWith(b) || b.endsWith(a);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function currentExtension() {
  const config = yeastar.getConfig();
  return String(config.softphoneExtension || config.extension).trim();
}

function parseCallWindow(startedAt, endedAt) {
  const startMs = Number(startedAt);
  const endMs = Number(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw yeastar.apiError('startedAt and endedAt must be valid timestamps', 400);
  }
  return { startMs, endMs };
}

function recordingInvolvesCall(row, extension, peerNumber) {
  const from = row.call_from_number || row.call_from;
  const to = row.call_to_number || row.call_to;
  const extensionOnCall = numbersMatch(from, extension) || numbersMatch(to, extension);
  const peerOnCall = numbersMatch(from, peerNumber) || numbersMatch(to, peerNumber);
  return extensionOnCall && peerOnCall;
}

function recordingTimeMs(row) {
  const raw = String(row.time || '').trim();
  if (!raw) return null;
  const normalized = raw.includes('T') ? raw : raw.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function pickClosestRecording(rows, startMs) {
  if (!rows.length) return null;
  return rows
    .map((row) => ({ row, timeMs: recordingTimeMs(row) }))
    .sort((a, b) => {
      const aDelta = a.timeMs == null ? Number.MAX_SAFE_INTEGER : Math.abs(a.timeMs - startMs);
      const bDelta = b.timeMs == null ? Number.MAX_SAFE_INTEGER : Math.abs(b.timeMs - startMs);
      return aDelta - bDelta;
    })[0].row;
}

async function searchYeastarRecordings({ startMs, endMs, peerNumber }) {
  const startSec = Math.floor(startMs / 1000) - SEARCH_PAD_BEFORE_SEC;
  const endSec = Math.ceil(endMs / 1000) + SEARCH_PAD_AFTER_SEC;
  const body = await yeastar.yeastarRequest({
    method: 'get',
    endpoint: '/recording/search',
    params: {
      page: 1,
      page_size: 50,
      sort_by: 'time',
      order_by: 'desc',
      start_time: startSec,
      end_time: endSec,
    },
  });
  const rows = Array.isArray(body.data) ? body.data : [];
  const extension = currentExtension();
  return rows.filter((row) => recordingInvolvesCall(row, extension, peerNumber));
}

// Two calls with different call IDs are different calls, however close together.
function belongsToOtherCall(doc, callId) {
  return Boolean(callId && doc.callId && doc.callId !== callId);
}

// Drop PBX recordings already saved for another call to the same number.
async function withoutOtherCallsRecordings(rows, callId) {
  if (!rows.length || !callId) return rows;
  const savedDocs = await YeastarCallRecording.find({
    yeastarRecordingId: { $in: rows.map((row) => row.id) },
  });
  const takenIds = new Set(
    savedDocs
      .filter((doc) => belongsToOtherCall(doc, callId))
      .map((doc) => Number(doc.yeastarRecordingId)),
  );
  return rows.filter((row) => !takenIds.has(Number(row.id)));
}

async function findYeastarRecording({ startMs, endMs, peerNumber, callId }) {
  for (let attempt = 1; attempt <= SEARCH_ATTEMPTS; attempt += 1) {
    const rows = await searchYeastarRecordings({ startMs, endMs, peerNumber });
    const available = await withoutOtherCallsRecordings(rows, callId);
    const match = pickClosestRecording(available, startMs);
    if (match) return match;
    if (attempt < SEARCH_ATTEMPTS) await sleep(SEARCH_RETRY_MS);
  }
  return null;
}

function toPublicRecording(doc) {
  return {
    id: String(doc._id),
    extension: doc.extension,
    peerNumber: doc.peerNumber,
    peerName: doc.peerName || '',
    callId: doc.callId || '',
    startedAt: doc.startedAt,
    endedAt: doc.endedAt,
    durationSec: doc.durationSec || 0,
    source: doc.source,
    mimeType: doc.mimeType || '',
  };
}

async function findExistingLocalOrYeastar({ extension, peerNumber, startMs, callId }) {
  if (callId) {
    const byCallId = await YeastarCallRecording.findOne({ extension, callId });
    if (byCallId) return byCallId;
  }
  const from = new Date(startMs - MATCH_WINDOW_MS);
  const to = new Date(startMs + MATCH_WINDOW_MS);
  const candidates = await YeastarCallRecording.find({
    extension,
    startedAt: { $gte: from, $lte: to },
  }).sort({ startedAt: -1 });
  return candidates.find(
    (row) => numbersMatch(row.peerNumber, peerNumber) && !belongsToOtherCall(row, callId),
  ) || null;
}

async function saveYeastarRecording({ match, extension, peerNumber, peerName, callId, startMs, endMs }) {
  const existing = await YeastarCallRecording.findOne({ yeastarRecordingId: match.id });
  if (existing) return existing;

  return YeastarCallRecording.create({
    extension,
    peerNumber,
    peerName: peerName || '',
    callId: callId || '',
    startedAt: new Date(startMs),
    endedAt: new Date(endMs),
    durationSec: Number(match.duration) || Math.max(0, Math.round((endMs - startMs) / 1000)),
    source: 'yeastar',
    yeastarRecordingId: match.id,
    yeastarFile: match.file || '',
    mimeType: String(match.file || '').toLowerCase().endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav',
  });
}

async function settleRecording(payload) {
  const peerNumber = String(payload.peerNumber || '').trim();
  if (!peerNumber) throw yeastar.apiError('peerNumber is required', 400);

  const { startMs, endMs } = parseCallWindow(payload.startedAt, payload.endedAt);
  const extension = currentExtension();
  const callId = String(payload.callId || '').trim();
  const peerName = String(payload.peerName || '').trim();

  const existing = await findExistingLocalOrYeastar({ extension, peerNumber, startMs, callId });
  if (existing) {
    return { saved: true, needsUpload: false, recording: toPublicRecording(existing) };
  }

  let match = null;
  let yeastarLookupError = null;
  try {
    match = await findYeastarRecording({ startMs, endMs, peerNumber, callId });
  } catch (err) {
    // The call audio must not be lost just because the PBX lookup failed.
    yeastarLookupError = err.message || 'Yeastar recording lookup failed';
  }
  if (!match) {
    return { saved: false, needsUpload: true, recording: null, yeastarLookupError };
  }

  const saved = await saveYeastarRecording({
    match,
    extension,
    peerNumber,
    peerName,
    callId,
    startMs,
    endMs,
  });
  return { saved: true, needsUpload: false, recording: toPublicRecording(saved) };
}

function uploadBufferToCloudinary(buffer, mimeType) {
  const format = mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mp4') ? 'mp4' : 'webm';
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: LOCAL_FOLDER,
        resource_type: 'video',
        format,
        overwrite: false,
      },
      (error, result) => {
        if (error) reject(error);
        else resolve(result);
      },
    );
    stream.end(buffer);
  });
}

async function saveLocalRecording({ file, peerNumber, peerName, callId, startedAt, endedAt }) {
  if (!file?.buffer?.length) throw yeastar.apiError('Recording file is required', 400);
  const mimeType = String(file.mimetype || '');
  if (!mimeType.startsWith('audio/') && mimeType !== 'application/octet-stream') {
    throw yeastar.apiError('Recording file must be audio', 400);
  }

  const peer = String(peerNumber || '').trim();
  if (!peer) throw yeastar.apiError('peerNumber is required', 400);
  const { startMs, endMs } = parseCallWindow(startedAt, endedAt);
  const extension = currentExtension();
  const normalizedCallId = String(callId || '').trim();

  const existing = await findExistingLocalOrYeastar({
    extension,
    peerNumber: peer,
    startMs,
    callId: normalizedCallId,
  });
  if (existing) return toPublicRecording(existing);

  const uploaded = await uploadBufferToCloudinary(file.buffer, mimeType || 'audio/webm');
  const saved = await YeastarCallRecording.create({
    extension,
    peerNumber: peer,
    peerName: String(peerName || '').trim(),
    callId: normalizedCallId,
    startedAt: new Date(startMs),
    endedAt: new Date(endMs),
    durationSec: Math.max(0, Math.round((endMs - startMs) / 1000)),
    source: 'local',
    audioUrl: uploaded.secure_url,
    cloudinaryPublicId: uploaded.public_id,
    mimeType: mimeType || 'audio/webm',
  });
  return toPublicRecording(saved);
}

async function listRecordings(limit = 40) {
  const extension = currentExtension();
  const rows = await YeastarCallRecording.find({ extension })
    .sort({ startedAt: -1 })
    .limit(Math.min(Number(limit) || 40, 100));
  return rows.map(toPublicRecording);
}

async function getRecordingById(id) {
  const recording = await YeastarCallRecording.findById(id);
  if (!recording) throw yeastar.apiError('Recording not found', 404);
  if (recording.extension !== currentExtension()) {
    throw yeastar.apiError('Recording not found', 404);
  }
  return recording;
}

async function openYeastarAudio(recording) {
  const params = recording.yeastarRecordingId
    ? { id: recording.yeastarRecordingId }
    : { file: recording.yeastarFile };
  const body = await yeastar.yeastarRequest({
    method: 'get',
    endpoint: '/recording/download',
    params,
  });
  if (!body.download_resource_url) {
    throw yeastar.apiError('Yeastar did not return a recording download URL', 502, body);
  }

  const accessToken = await yeastar.ensureAccessToken();
  const { baseUrl } = yeastar.getConfig();
  const downloadPath = String(body.download_resource_url).replace(/^\/+/, '');
  const response = await axios.get(`${baseUrl}/${downloadPath}`, {
    params: { access_token: accessToken },
    responseType: 'stream',
    headers: { 'User-Agent': 'OpenAPI' },
    timeout: 30000,
  });
  return {
    stream: response.data,
    contentType: response.headers['content-type'] || recording.mimeType || 'audio/wav',
    fileName: body.file || recording.yeastarFile || `recording-${recording._id}.wav`,
  };
}

async function openLocalAudio(recording) {
  if (!recording.audioUrl) throw yeastar.apiError('Local recording file is missing', 404);
  const response = await axios.get(recording.audioUrl, {
    responseType: 'stream',
    timeout: 30000,
  });
  return {
    stream: response.data,
    contentType: response.headers['content-type'] || recording.mimeType || 'audio/webm',
    fileName: `recording-${recording._id}.webm`,
  };
}

async function openRecordingAudio(id) {
  const recording = await getRecordingById(id);
  if (recording.source === 'yeastar') return openYeastarAudio(recording);
  return openLocalAudio(recording);
}

module.exports = {
  settleRecording,
  saveLocalRecording,
  listRecordings,
  openRecordingAudio,
};

const util = require('util');
const axios = require('axios');
const FormData = require('form-data');
const {
  listPhotoAttachmentsFromGmailMessage,
  downloadAttachmentBuffer,
  getMessageMainHtml,
} = require('./gmailService');

const DETECTION_AI_URL =
  process.env.DETECTION_AI_URL || 'https://detectionai.duckdns.org/detect';

const DETECTION_AI_TIMEOUT_MS =
  Number(process.env.DETECTION_AI_TIMEOUT_MS);

const DETECTION_AI_CONFIDENCE_THRESHOLD =
  Number(process.env.DETECTION_AI_CONFIDENCE_THRESHOLD);

/** Photos processed at the same time. */
const DETECTION_CONCURRENCY = 3;

const VIDEO_URL_RE =
  /\.(mp4|mov|avi|mkv|webm|flv|wmv)(?:$|\?)/i;

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function isProbablyVideoUrl(url) {
  const lower = String(url || '').toLowerCase();
  return VIDEO_URL_RE.test(lower) || lower.includes('/video/');
}

/**
 * Quotation / contact emails embed uploaded photos as:
 *   <a href="https://res.cloudinary.com/...">Item 1 - View Image</a>
 * not as Gmail MIME attachments.
 */
function extractUploadedItemImageUrlsFromHtml(html) {
  if (!html || typeof html !== 'string') return [];

  const urls = [];
  const seen = new Set();

  const linkRe =
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;

  let match;
  while ((match = linkRe.exec(html)) !== null) {
    const href = decodeHtmlEntities(match[1]).trim();
    const label = String(match[2] || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!/^https?:\/\//i.test(href)) continue;
    if (!/view\s+(image|photo)/i.test(label)) continue;
    if (isProbablyVideoUrl(href)) continue;

    const key = href.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(href);
  }

  return urls;
}

function parseDetectionConfidence(entry) {
  if (!entry || typeof entry !== 'object') return null;

  const raw =
    entry.confidence ??
    entry.score ??
    entry.probability ??
    entry.conf;

  if (raw == null || raw === '') return null;

  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function extractLabelFromDetectionEntry(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (!entry || typeof entry !== 'object') return '';

  return String(
    entry.label ||
      entry.class ||
      entry.name ||
      entry.item ||
      entry.classe ||
      entry.category ||
      ''
  ).trim();
}

function meetsConfidenceThreshold(confidence) {
  return (
    confidence !== null &&
    confidence >= DETECTION_AI_CONFIDENCE_THRESHOLD
  );
}

function extractDetectionsFromResponse(data) {
  if (!data || typeof data !== 'object') return [];

  const entries = Array.isArray(data.detections) ? data.detections : [];

  return entries
    .map((entry) => {
      const label = extractLabelFromDetectionEntry(entry);
      const confidence = parseDetectionConfidence(entry);
      if (!label || confidence === null) return null;

      return {
        label,
        confidence,
        accepted: meetsConfidenceThreshold(confidence),
      };
    })
    .filter(Boolean);
}

function extractLabelsFromDetectionResponse(data) {
  return extractDetectionsFromResponse(data)
    .filter((entry) => entry.accepted)
    .map((entry) => entry.label);
}

function addLabelsToCountMap(countMap, labels) {
  for (const label of labels) {
    const key = String(label || '').trim();
    if (!key) continue;
    countMap.set(key, (countMap.get(key) || 0) + 1);
  }
}

function countMapToItems(countMap) {
  return [...countMap.entries()].map(([name, count]) => ({ name, count }));
}

function attachmentDownloadUrl(messageId, attachmentId) {
  return `/api/gmail/messages/${messageId}/attachments/${encodeURIComponent(attachmentId)}`;
}

/** One client row per accepted detection, with photo URL + source (no confidence). */
function visionItemFromDetection(detection, imageMeta) {
  const name = String(detection.label || '').trim();
  if (!name) return null;
  return {
    item_name: name,
    phrase: name,
    quantity: 1,
    source: 'detection_ai',
    type: 'standard',
    imageUrl: imageMeta.imageUrl || null,
  };
}

/** Unique set by item name; sum quantities; keep first imageUrl. */
function dedupeVisionItems(visionItems) {
  if (!Array.isArray(visionItems) || !visionItems.length) return [];
  const byName = new Map();
  for (const row of visionItems) {
    const name = String(row?.item_name || row?.phrase || '')
      .trim()
      .toLowerCase();
    if (!name) continue;
    const existing = byName.get(name);
    if (!existing) {
      byName.set(name, {
        item_name: row.item_name || row.phrase,
        phrase: row.phrase || row.item_name,
        quantity: Number(row.quantity) || 1,
        source: 'detection_ai',
        type: 'standard',
        imageUrl: row.imageUrl || null,
      });
      continue;
    }
    existing.quantity += Number(row.quantity) || 1;
    if (!existing.imageUrl && row.imageUrl) existing.imageUrl = row.imageUrl;
  }
  return [...byName.values()];
}

async function detectItemsInImageBuffer(buffer, filename, mimeType) {
  const form = new FormData();
  form.append('image', buffer, {
    filename: filename || 'photo.jpg',
    contentType: mimeType || 'image/jpeg',
  });

  const res = await axios.post(DETECTION_AI_URL, form, {
    headers: form.getHeaders(),
    timeout: DETECTION_AI_TIMEOUT_MS,
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });

  const detections = extractDetectionsFromResponse(res.data);
  const labels = detections
    .filter((entry) => entry.accepted)
    .map((entry) => entry.label);

  return { labels, count: labels.length, detections };
}

async function downloadImageFromUrl(url) {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: DETECTION_AI_TIMEOUT_MS,
    maxContentLength: 25 * 1024 * 1024,
    maxBodyLength: 25 * 1024 * 1024,
  });

  const buffer = Buffer.from(res.data);
  const mimeType = String(
    res.headers['content-type'] || 'image/jpeg'
  )
    .split(';')[0]
    .trim();

  let filename = 'uploaded-item.jpg';
  try {
    const pathname = new URL(url).pathname;
    const base = pathname.split('/').pop();
    if (base) filename = decodeURIComponent(base);
  } catch {
    // keep default
  }

  return { buffer, mimeType, filename };
}

/** Run async jobs a few at a time; results keep the order of the jobs. */
async function runLimited(jobs, limit) {
  const results = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, jobs.length) }, worker)
  );
  return results;
}

/** One Gmail attachment. Null when it is empty; a failure is kept in the log. */
async function detectAttachment(adminId, messageId, photo) {
  const log = { source: 'attachment', filename: photo.filename };
  try {
    const buffer = await downloadAttachmentBuffer(
      adminId,
      messageId,
      photo.attachmentId
    );
    if (!buffer?.length) return null;

    const { labels, detections } = await detectItemsInImageBuffer(
      buffer,
      photo.filename,
      photo.mimeType
    );
    const imageMeta = {
      messageId,
      attachmentId: photo.attachmentId,
      filename: photo.filename,
      imageUrl: attachmentDownloadUrl(messageId, photo.attachmentId),
    };
    return { labels, detections, imageMeta, log: { ...log, detections } };
  } catch (err) {
    return { log: { ...log, error: err.response?.data || err.message } };
  }
}

/** One "View Image" link. Null when it is empty or not an image. */
async function detectUploadedUrl(messageId, url) {
  const log = { source: 'viewImageLink', url };
  try {
    const { buffer, mimeType, filename } = await downloadImageFromUrl(url);
    if (!buffer?.length) return null;
    if (!String(mimeType).toLowerCase().startsWith('image/')) return null;

    const { labels, detections } = await detectItemsInImageBuffer(
      buffer,
      filename,
      mimeType
    );
    const imageMeta = { messageId, attachmentId: null, filename, imageUrl: url };
    return { labels, detections, imageMeta, log: { ...log, filename, detections } };
  } catch (err) {
    return { log: { ...log, error: err.response?.data || err.message } };
  }
}

/**
 * Run detection on:
 * 1) Gmail MIME image attachments
 * 2) Quotation / contact "View Image" HTML links (Cloudinary etc.)
 *
 * Returns:
 *  - items / labels: aggregated for Python ({ name, count })
 *  - visionItems: per accepted detection with source + imageUrl for the front
 */
async function detectItemsFromGmailMessage(adminId, gmailMessage) {
  const empty = {
    labels: [],
    items: [],
    visionItems: [],
    imageCount: 0,
  };

  if (!gmailMessage?.id) return empty;

  const messageId = gmailMessage.id;
  const photos = listPhotoAttachmentsFromGmailMessage(gmailMessage);
  const mainHtml = getMessageMainHtml(gmailMessage);
  const uploadedUrls = extractUploadedItemImageUrlsFromHtml(mainHtml);
  const imageCount = photos.length + uploadedUrls.length;

  if (!imageCount) {
    return empty;
  }

  const jobs = [
    ...photos.map((photo) => () => detectAttachment(adminId, messageId, photo)),
    ...uploadedUrls.map((url) => () => detectUploadedUrl(messageId, url)),
  ];
  const results = (await runLimited(jobs, DETECTION_CONCURRENCY)).filter(Boolean);

  // Results keep the photo order, so quantities and first imageUrl stay the same.
  const countMap = new Map();
  const visionItems = [];
  for (const { labels: found, detections, imageMeta } of results) {
    addLabelsToCountMap(countMap, found || []);
    for (const det of detections || []) {
      if (!det.accepted) continue;
      const row = visionItemFromDetection(det, imageMeta);
      if (row) visionItems.push(row);
    }
  }
  const imageResults = results.map((r) => r.log);

  const items = countMapToItems(countMap);
  const labels = items.map((item) => item.name);
  const uniqueVisionItems = dedupeVisionItems(visionItems);

  const logDetails = {
    messageId,
    threshold: DETECTION_AI_CONFIDENCE_THRESHOLD,
    images: imageResults,
  };
  console.log(
    '[Detection AI]',
    util.inspect(logDetails, { depth: null, maxArrayLength: null })
  );

  return { labels, items, visionItems: uniqueVisionItems, imageCount };
}

module.exports = {
  detectItemsInImageBuffer,
  detectItemsFromGmailMessage,
  extractLabelsFromDetectionResponse,
  extractUploadedItemImageUrlsFromHtml,
  downloadImageFromUrl,
};

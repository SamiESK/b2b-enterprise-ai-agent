'use strict';

const MAX_ATTACHMENTS = 5;
const MAX_IMAGES = 35;
const MAX_THUMBS = 5;
const { ATTACH_ORIGINALS_TOTAL_BYTES, REQUEST_BODY_BUDGET_BYTES } = require('./attachLimits');

function _imagesOf(a) {
  const list = Array.isArray(a._allImages) && a._allImages.length ? a._allImages : [a];
  return list
    .filter((i) => i && typeof i.base64 === 'string' && i.base64)
    .map((i) => ({ data: i.base64, mimeType: i.mimeType || 'image/jpeg' }));
}

function normalize({ attachments, fileContext } = {}) {
  const list = Array.isArray(attachments) ? attachments : (fileContext ? [fileContext] : []);
  return list.filter((a) => a && typeof a === 'object').slice(0, MAX_ATTACHMENTS);
}

function docsForSending(docs, totalBytes = ATTACH_ORIGINALS_TOTAL_BYTES) {
  let left = totalBytes;
  return (Array.isArray(docs) ? docs : []).map((d) => {
    const out = { name: String(d.name || 'file'), content: d.content };
    const whole = typeof d.originalBase64 === 'string' ? d.originalBase64 : '';
    const size = Math.floor(whole.length * 3 / 4);
    if (whole && size <= left) { out.data = whole; left -= size; }
    else if (whole || d.originalLeftOut === 'too_large') out.dataLeftOut = 'too_large';
    return out;
  });
}

function build(input) {
  const list = normalize(input);
  const images = [];
  const docs = [];
  const imageItems = [];
  const fileMetas = [];
  for (const a of list) {
    if (a.type === 'image') {
      const imgs = _imagesOf(a);
      if (imgs.length) { images.push(...imgs); imageItems.push(a); }
    } else if (typeof a.content === 'string' && a.content.trim()) {
      const name = String(a.name || 'file');
      docs.push({ name, content: a.content, originalBase64: a.originalBase64, originalLeftOut: a.originalLeftOut });
      fileMetas.push({ name, type: a.type || 'file' });
    }
  }
  return {
    images: images.slice(0, MAX_IMAGES),
    docs: docsForSending(docs),
    imageItems: imageItems.slice(0, MAX_THUMBS),
    fileMetas,
    hasImage: images.length > 0,
    hasDoc: docs.length > 0,
    count: list.length,
  };
}

function applyToPayload(payload, built) {
  if (built.images.length) payload.attachImages = built.images;
  if (built.docs.length) {
    payload.files = built.docs;
    if (built.docs.length === 1) {
      payload.fileText = built.docs[0].content;
      payload.fileName = built.docs[0].name;
    }
  }
  return payload;
}

function sizeOf(v, depth = 0) {
  if (v == null || depth > 40) return 4;
  if (typeof v === 'string') return Buffer.byteLength(v, 'utf8') + 2;
  if (typeof v === 'number' || typeof v === 'boolean') return 8;
  if (Buffer.isBuffer(v)) return Math.ceil(v.length / 3) * 4 + 2;
  if (Array.isArray(v)) return v.reduce((n, x) => n + sizeOf(x, depth + 1) + 1, 2);
  if (typeof v === 'object') return Object.keys(v).reduce((n, k) => n + k.length + 4 + sizeOf(v[k], depth + 1), 2);
  return 0;
}

function _codeTasksOn() {
  try { return require('./serverFeatures').isSet('codeTasks'); } catch { return false; }
}

function fitOriginals(payload, { originals = _codeTasksOn(), budget = REQUEST_BODY_BUDGET_BYTES } = {}) {
  const files = payload && Array.isArray(payload.files) ? payload.files : null;
  const out = { sent: 0, leftOut: 0, dropped: 0 };
  if (!files || !files.some((f) => f && (f.data || f.dataLeftOut))) return out;
  if (!originals) {
    for (const f of files) {
      if (!f) continue;
      if (f.data) out.dropped++;
      delete f.data;
      delete f.dataLeftOut;
    }
    if (out.dropped) console.log(`[attach] ${out.dropped} whole file(s) not sent: code tasks are off for this organization`);
    return out;
  }
  const held = files.map((f) => (f && typeof f.data === 'string' ? f.data : ''));
  for (const f of files) if (f) delete f.data;
  let left = budget - sizeOf(payload);
  files.forEach((f, i) => {
    if (!f || !held[i]) return;
    const cost = held[i].length + 12;
    if (cost <= left) { f.data = held[i]; left -= cost; out.sent++; }
    else { f.dataLeftOut = 'too_large'; out.leftOut++; }
  });
  if (out.leftOut) console.log(`[attach] whole files: ${out.sent} sent, ${out.leftOut} left out to keep the request under ${Math.round(budget / (1024 * 1024))} MB`);
  return out;
}

function summary(built) {
  return `attachments=${built.count} images=${built.images.length} documents=${built.docs.length}`;
}

module.exports = { MAX_ATTACHMENTS, MAX_IMAGES, MAX_THUMBS, normalize, build, docsForSending, applyToPayload, fitOriginals, sizeOf, summary };

'use strict';

/**
 * driveUpload — save a file QuickMind generated into the user's Google Drive.
 *
 * Scope: drive.file — QuickMind can create files and see only the files it
 * created. Nothing else in the user's Drive is writable, and the scope is not
 * a restricted one. (Reading the user's existing files is drive.readonly, a
 * separate grant: googleTools.js searchDrive/readDriveFile.)
 *
 * Always an explicit user act: the Save to Drive button, or a save_to_drive
 * action the user confirmed on its card. Never automatic.
 */

const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink';
const RESUMABLE_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink';
// What Drive itself takes: 5,120 GB a file (files.create). It was 15 MB, a
// limit of QuickMind's own (2026-11-08: "raise the save and send limits to
// what Drive … actually allow[s]").
const MAX_BYTES = 5120 * 1024 * 1024 * 1024;
// Google's guidance: one multipart request for a file of 5 MB or less, its
// resumable upload above that.
const MULTIPART_MAX = 5 * 1024 * 1024;
const TIMEOUT_MS = 20000;
/** A big file's transfer gets longer: 20 s, and a second more per MB. */
const _timeoutFor = (bytes) => TIMEOUT_MS + Math.ceil(bytes / (1024 * 1024)) * 1000;

// Only the types QuickMind generates. A name whose extension is not here is
// given one, so md must be (a "notes.md" became "notes.pdf" without it).
const MIME_BY_EXT = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv',
  md: 'text/markdown',
};

/** A filename safe to hand Drive: no path, no control chars, a known extension. */
function safeName(name, mime) {
  let n = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '').trim().slice(0, 180);
  const ext = (n.match(/\.([a-z0-9]+)$/i) || [])[1];
  if (!n || !ext || !MIME_BY_EXT[ext.toLowerCase()]) {
    const want = Object.keys(MIME_BY_EXT).find((k) => MIME_BY_EXT[k] === mime) || 'pdf';
    n = `${(n || 'QuickMind file').replace(/\.[a-z0-9]+$/i, '')}.${want}`;
  }
  return n;
}

function mimeFor(name, given) {
  const ext = (String(name).match(/\.([a-z0-9]+)$/i) || [])[1];
  return (ext && MIME_BY_EXT[ext.toLowerCase()]) || (Object.values(MIME_BY_EXT).includes(given) ? given : 'application/octet-stream');
}

/** multipart/related body: JSON metadata + the file bytes. */
function buildMultipart(meta, buffer, mime, boundary = 'qm' + Math.random().toString(16).slice(2)) {
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`
    + `--${boundary}\r\nContent-Type: ${mime}\r\n\r\n`, 'utf8');
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, buffer, tail]), contentType: `multipart/related; boundary=${boundary}` };
}

/**
 * Upload. Resolves { ok: true, id, name, link } or { ok: false, error, reconnect? }.
 * Never throws. `fetchImpl` injectable for tests.
 */
async function uploadToDrive(token, { filename, mime, buffer }, { fetchImpl = globalThis.fetch } = {}) {
  if (!token) return { ok: false, error: 'Google is not connected' };
  if (!Buffer.isBuffer(buffer) || !buffer.length) return { ok: false, error: 'Nothing to save' };
  if (buffer.length > MAX_BYTES) return { ok: false, error: 'That file is larger than Google Drive takes (5,120 GB)' };
  const name = safeName(filename, mime);
  const type = mimeFor(name, mime);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), _timeoutFor(buffer.length));
  try {
    let res;
    if (buffer.length <= MULTIPART_MAX) {
      const { body, contentType } = buildMultipart({ name, mimeType: type }, buffer, type);
      res = await fetchImpl(UPLOAD_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType, 'Content-Length': String(body.length) },
        body,
        signal: ctrl.signal,
      });
    } else {
      // Resumable: the metadata opens a session, then the bytes go to it.
      const open = await fetchImpl(RESUMABLE_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=UTF-8',
          'X-Upload-Content-Type': type, 'X-Upload-Content-Length': String(buffer.length),
        },
        body: JSON.stringify({ name, mimeType: type }),
        signal: ctrl.signal,
      });
      const session = open.ok && open.headers && typeof open.headers.get === 'function' ? open.headers.get('location') : null;
      res = session
        ? await fetchImpl(session, { method: 'PUT', headers: { 'Content-Type': type, 'Content-Length': String(buffer.length) }, body: buffer, signal: ctrl.signal })
        : open;
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 || res.status === 403) {
      const why = driveErrorReason(data);
      if (why === 'api_disabled') {
        return { ok: false, apiDisabled: true, reason: why, error: 'Saving to Drive isn\u2019t switched on for QuickMind yet (the Google Drive API is disabled in its Google Cloud project)' };
      }
      if (res.status === 401 || why === 'scope') {
        return { ok: false, reconnect: true, reason: why || 'unauthorized', error: 'Reconnect Google in QuickMind (Settings → Connect) to allow saving to Drive' };
      }
      const msg = data && data.error && data.error.message;
      return { ok: false, reason: why || 'forbidden', error: msg ? `Google Drive refused the upload: ${String(msg).slice(0, 160)}` : 'Google Drive refused the upload' };
    }
    if (!res.ok || !data.id) return { ok: false, error: `Google Drive refused the upload (HTTP ${res.status})` };
    return { ok: true, id: data.id, name: data.name || name, link: data.webViewLink || `https://drive.google.com/file/d/${data.id}/view` };
  } catch (e) {
    return { ok: false, error: e && e.name === 'AbortError' ? 'Saving to Drive timed out' : 'Could not reach Google Drive' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Why Google said no, from its error body: 'scope' (the grant lacks
 * drive.file — reconnect fixes it), 'api_disabled' (the Drive API is off in the
 * Cloud project — no user action fixes it), or null (something else). Every
 * 403 used to read as "reconnect", which is wrong for a disabled API.
 */
function driveErrorReason(body) {
  const e = body && body.error;
  if (!e) return null;
  const reasons = [
    ...(Array.isArray(e.errors) ? e.errors.map((x) => x && x.reason) : []),
    ...(Array.isArray(e.details) ? e.details.map((x) => x && x.reason) : []),
    e.status,
  ].filter(Boolean).map(String);
  if (reasons.some((r) => /accessNotConfigured|SERVICE_DISABLED/i.test(r)) || /has not been used in project|is disabled/i.test(e.message || '')) return 'api_disabled';
  if (reasons.some((r) => /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT|insufficient.?scope/i.test(r))) return 'scope';
  return null;
}

/** Configured scopes this connection's grant is missing (space-separated grant). */
function missingScopes(granted, wanted) {
  const have = new Set(String(granted || '').split(/\s+/).filter(Boolean));
  const ignore = new Set(['openid', 'profile', 'email']);
  return (wanted || []).filter((s) => !ignore.has(s) && !have.has(s)
    && !(s.endsWith('userinfo.email') || s.endsWith('userinfo.profile')));
}

module.exports = { DRIVE_FILE_SCOPE, MAX_BYTES, MULTIPART_MAX, MIME_BY_EXT, safeName, mimeFor, buildMultipart, uploadToDrive, missingScopes, driveErrorReason };

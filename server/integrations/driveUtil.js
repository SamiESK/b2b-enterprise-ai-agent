'use strict';


const DRIVE_EXPORT = {
  'application/vnd.google-apps.document':     'text/plain',
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.spreadsheet':  'text/csv',
};
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|markdown|javascript))/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

function driveQuery(words) {
  const w = String(words || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
  const esc = w.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `(name contains '${esc}' or fullText contains '${esc}') and trashed = false`;
}

function driveKind(mime) {
  const m = String(mime || '');
  if (m.endsWith('google-apps.document')) return 'Google Doc';
  if (m.endsWith('google-apps.spreadsheet')) return 'Google Sheet';
  if (m.endsWith('google-apps.presentation')) return 'Google Slides';
  if (m.endsWith('google-apps.folder')) return 'folder';
  if (m === 'application/pdf') return 'PDF';
  if (/wordprocessingml|msword/.test(m)) return 'Word document';
  if (/spreadsheetml|ms-excel/.test(m)) return 'Excel file';
  if (/presentationml|ms-powerpoint/.test(m)) return 'PowerPoint';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('text/')) return 'text file';
  return 'file';
}

module.exports = { DRIVE_EXPORT, TEXT_MIME_RE, DRIVE_ID_RE, driveQuery, driveKind };

'use strict';

/**
 * driveUtil — the pure half of the Google Drive read tools (googleTools.js):
 * building a safe Drive query from the user's words, naming file types, and
 * which types can be read as text. No network, no DB — tested directly.
 */

// Google-native files have no bytes of their own — they are exported. Anything
// else is read as-is only when it is text.
const DRIVE_EXPORT = {
  'application/vnd.google-apps.document':     'text/plain',
  'application/vnd.google-apps.presentation': 'text/plain',
  'application/vnd.google-apps.spreadsheet':  'text/csv',
};
const TEXT_MIME_RE = /^(text\/|application\/(json|xml|csv|x-yaml|yaml|markdown|javascript))/i;
const DRIVE_ID_RE = /^[A-Za-z0-9_-]{10,200}$/;

/** A Drive `q` for the user's words: name or full text, not in the trash.
 *  Quotes and backslashes are escaped — the words are data, not query syntax. */
function driveQuery(words) {
  const w = String(words || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
  const esc = w.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `(name contains '${esc}' or fullText contains '${esc}') and trashed = false`;
}

/** A short, human label for a MIME type. */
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

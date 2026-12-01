'use strict';

/**
 * integrations/googleScopes.js — the switch for Google's RESTRICTED scopes.
 *
 * Google classes `gmail.readonly` and `drive.readonly` as RESTRICTED. An app
 * that requests either must pass a paid CASA security assessment every year
 * before verification (the "unverified app" warning) can clear. Everything else
 * QuickMind asks for is sensitive or non-sensitive, which Google reviews for
 * free:
 *
 *   gmail.send, calendar.readonly, calendar.events   sensitive
 *   drive.file (Save to Drive)                       non-sensitive
 *
 * So the restricted READS are switched off, not deleted (2026-09). While this
 * is false:
 *   - the Google connect flow does not request the two scopes (config.js)
 *   - the Gmail/Drive read tools are not offered to the model (googleTools.js,
 *     toolLoop.js), and the inbox prefetch is skipped (dataFetchers.js)
 *   - the Gmail thread routes answer 403, so the desktop reads a thread off
 *     the screen instead, which it already falls back to (routes/integrations.js)
 *   - the model is told it cannot read the inbox or search Drive
 *
 * Sending email, Calendar and Save to Drive are unaffected.
 *
 * To turn the reads back on: set this to true, add the two scopes back in
 * Google Cloud Console → Google Auth Platform → Data Access, and complete the
 * CASA assessment (docs/google-verification.md, Part 5). Users must reconnect
 * Google to grant the scopes, since a token only carries what was asked for.
 */
const GOOGLE_RESTRICTED_READS = false;

const GOOGLE_RESTRICTED_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

// The read tools that need a restricted scope (googleTools.js).
const RESTRICTED_READ_TOOLS = new Set(['searchGmail', 'searchDrive', 'readDriveFile']);

module.exports = { GOOGLE_RESTRICTED_READS, GOOGLE_RESTRICTED_SCOPES, RESTRICTED_READ_TOOLS };

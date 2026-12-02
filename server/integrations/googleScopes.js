'use strict';

const GOOGLE_RESTRICTED_READS = false;

const GOOGLE_RESTRICTED_SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
];

const RESTRICTED_READ_TOOLS = new Set(['searchGmail', 'searchDrive', 'readDriveFile']);

module.exports = { GOOGLE_RESTRICTED_READS, GOOGLE_RESTRICTED_SCOPES, RESTRICTED_READ_TOOLS };

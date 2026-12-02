'use strict';


const { SCREEN_TEXT_MAX } = require('./contextBudget');

const ATTACH_MAX_BYTES = 100 * 1024 * 1024;

const ATTACH_TEXT_MAX = SCREEN_TEXT_MAX;

const XLSX_STREAM_ABOVE = 5 * 1024 * 1024;

const megabytes = (n) => `${Math.round(n / (1024 * 1024))} MB`;

module.exports = { ATTACH_MAX_BYTES, ATTACH_TEXT_MAX, XLSX_STREAM_ABOVE, megabytes };

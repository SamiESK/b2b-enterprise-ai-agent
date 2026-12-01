'use strict';

/**
 * attachLimits.js — how big a file can be attached, and how much of its text
 * goes with a command. One place for the picker's check (ipc/files.js) and
 * the reader (lib/fileParse.js, in the file reader's own process).
 *
 * 2026-11-08: "so what if someone wants to send a file that is greater than
 * 25mb?" A file over 20 MB was refused, Word and Excel over 5 MB, and only
 * the first 60,000 characters of any file's text went, without saying so.
 *
 * The file itself never travels: the reader sends its text (or a scanned
 * PDF's pages as pictures), so a big file is no bigger a request. 100 MB is
 * what the reader handles in its 60-second window; Excel past 5 MB is read as
 * a stream, and every reader stops once it has the text it will send.
 */

const { SCREEN_TEXT_MAX } = require('./contextBudget');

/** The largest file that can be attached. */
const ATTACH_MAX_BYTES = 100 * 1024 * 1024;

/** The most of one file's text sent with a command: the screen's budget
 *  (ADR 0032, "whole text first"), cut with a note saying how much was left. */
const ATTACH_TEXT_MAX = SCREEN_TEXT_MAX;

/** Excel files above this are read as a stream (the whole workbook in memory
 *  takes many times the file's size). */
const XLSX_STREAM_ABOVE = 5 * 1024 * 1024;

/** "100 MB" for the refusal's sentence. */
const megabytes = (n) => `${Math.round(n / (1024 * 1024))} MB`;

module.exports = { ATTACH_MAX_BYTES, ATTACH_TEXT_MAX, XLSX_STREAM_ABOVE, megabytes };

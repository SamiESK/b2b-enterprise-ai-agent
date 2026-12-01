'use strict';

/**
 * appleEventsRefusal.js — what a browser's AppleScript refusal means, for the
 * code that still scripts a browser on purpose (lib/safariSetup.js; the same
 * two patterns live in macCapture.js and browserMediaMac.js, kept equal by
 * src/overlay/__tests__/chrome-jsae-probe.test.js).
 *
 * They lived in the Meet name reader (speakerDrivers/meetMac.js), which ran a
 * page script in the call's tab through AppleScript. That reader is retired:
 * Meet is now read through Accessibility like every other call (ADR 0012
 * addendum, 2026-10-29), so the patterns moved here.
 */

// The ONE error string that means "Allow JavaScript from Apple Events" is off.
const JS_AE_OFF_RE = /Apple Events|JavaScript through AppleScript is turned off/i;
// macOS refused to let QuickMind send the browser Apple events at all (System
// Settings ▸ Privacy & Security ▸ Automation), error -1743. Checked BEFORE
// JS_AE_OFF_RE: its text ("not authorized to send Apple events") contains
// "Apple Events" too, and the two need different fixes.
const AUTOMATION_DENIED_RE = /-1743|not authori[sz]ed|not allowed to send/i;

module.exports = { JS_AE_OFF_RE, AUTOMATION_DENIED_RE };

'use strict';

/**
 * companyFeatures.js — what a company's own app (ADR 0037) leaves out.
 *
 * 2026-11-08, the owner: "company apps only will have the quickdot and
 * meetings removed. including the whisper.cpp models from the package and
 * libraries … keep notes and transforms. for transforms, just remove the
 * quickdot options. keep the custom transforms."
 *
 *   meetings  recording a call, the meeting engine (whisper.cpp, its models
 *             and helper, the Mac transcriber: scripts/company-build.js leaves
 *             them out of the package), call detection, voice profiles, the
 *             Meetings page and every way into it, meeting notes in the tray
 *             and the Dock. In their place ipc/meetingOff.js answers the pages'
 *             questions with "no meetings".
 *   quickDot  the dot beside selected text (MagicDot there), its picker, its
 *             preset hotkeys and right-click presets, its page and its switch.
 *             The prompt list stays: a custom Notes transform is one (ADR 0041),
 *             saved and listed through the same calls.
 *
 * ONE LIST for the whole app. The main process asks has(); the pages read the
 * brand's `off` (lib/brand.js), which is this list in a company's app and
 * empty in QuickMind's; brand-preload.js hides what it names. QuickMind's own
 * app has everything, exactly as before.
 */

const FEATURES = Object.freeze(['meetings', 'quickDot']);
const OFF_IN_COMPANY_APPS = Object.freeze(['meetings', 'quickDot']);

// What the meeting engine adds to a package: package.json's build.mac and
// build.win extraResources, by where they land (`to`). A company's build
// leaves every one out (scripts/company-build.js companyConfig).
const MEETING_ENGINE_RESOURCES = Object.freeze(['whisper-transcriber', 'whisper-models', 'mac-transcriber']);

const _brandSaysEnterprise = () => { try { return require('./brand').isEnterprise(); } catch { return false; } };
let _isEnterprise = _brandSaysEnterprise;

/** Pure: the features an app leaves out, given whether it is a company's. */
function offIn(enterprise) { return enterprise ? OFF_IN_COMPANY_APPS.slice() : []; }

/** The features this app leaves out. */
function off() { return offIn(_isEnterprise()); }

/** Does this app have `feature`? Always, in QuickMind's own app. */
function has(feature) {
  if (!FEATURES.includes(feature)) throw new Error(`companyFeatures: no feature named ${feature}`);
  return !off().includes(feature);
}

/**
 * The meetings IPC module this app uses: the recorder (ipc/meeting.js), or the
 * one that answers "no meetings" (ipc/meetingOff.js). Both export the same
 * calls, so a caller (the tray, the updater, sign-out, Wipe all data) never
 * loads the recorder and its engine in an app that has none.
 */
function meetingsIpc() {
  return has('meetings') ? require('../ipc/meeting') : require('../ipc/meetingOff');
}

/** For tests: who decides whether this is a company's app (null: the brand again). */
function _setEnterpriseForTests(fn) { _isEnterprise = typeof fn === 'function' ? fn : _brandSaysEnterprise; }

module.exports = { FEATURES, OFF_IN_COMPANY_APPS, MEETING_ENGINE_RESOURCES, offIn, off, has, meetingsIpc, _setEnterpriseForTests };

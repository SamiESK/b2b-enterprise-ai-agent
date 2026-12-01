'use strict';

/**
 * dictationState.js — one place that flips "is dictation running", and tells
 * the windows about it.
 *
 * `state.floatingPillRecording` was assigned directly in five places across two
 * files, and nothing was ever notified. Main knew; no renderer did. The overlay
 * even has an `onDictationStart` binding in preload.js for a `dictation-start`
 * channel that NOTHING HAS EVER SENT — a listener wired to silence, which is
 * worse than a missing one, because it reads as a feature that exists.
 *
 * That is why dictating into a note showed nothing: not an oversight in the
 * Notes UI, but an absence of any signal for it to draw. A boolean that five
 * places can set and no one can subscribe to will grow a sixth setter before it
 * grows a listener, so the flag and the broadcast live together here.
 */

const state = require('./appState');

/** Windows that should hear about it.
 *
 * BOTH, because Notes exists twice. The main window has one editor and the
 * strip has another (mini-strip.html, src/strip/notes-panel.js), and the one
 * people actually dictate into is usually the strip's — it is the surface that
 * is already floating over whatever they are working on. Sending only to the
 * main window is how the indicator got built, shipped, and still showed
 * nothing where it was being looked for. */
function _targets() {
  return [state.mainWindow, state.miniStripWindow];
}

/** What the recording is for, as the pill tells them apart: 'command' (a
 *  command or a follow-up, which the pill lights blue) or 'dictation'. null
 *  while nothing records. The notes editors light their listening chip the
 *  same way, so a command spoken over a note is not mistaken for dictation
 *  into it. */
let _mode = null;

function _modeOf(mode) {
  return mode === 'command' || mode === 'follow-up' ? 'command' : 'dictation';
}

/**
 * Set dictation-recording state and notify the renderers.
 * No-ops when nothing changed, so the redundant `= false` on paths that
 * were already idle cost nothing.
 */
function setDictationRecording(recording, mode) {
  const next = !!recording;
  const nextMode = next ? _modeOf(mode) : null;
  if (state.floatingPillRecording === next && _mode === nextMode) return next;
  state.floatingPillRecording = next;
  _mode = nextMode;
  for (const win of _targets()) {
    if (!win || win.isDestroyed?.()) continue;
    try { state.sendToWindow(win, 'dictation:state', { recording: next, mode: nextMode }); } catch {}
  }
  return next;
}

/** Current value — for a renderer that mounts mid-dictation and needs to catch up. */
function isDictationRecording() {
  return !!state.floatingPillRecording;
}

/** 'command' | 'dictation' while recording, else null. */
function dictationMode() {
  return state.floatingPillRecording ? _mode : null;
}

module.exports = { setDictationRecording, isDictationRecording, dictationMode };

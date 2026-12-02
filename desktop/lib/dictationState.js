'use strict';


const state = require('./appState');

function _targets() {
  return [state.mainWindow, state.miniStripWindow];
}

let _mode = null;

function _modeOf(mode) {
  return mode === 'command' || mode === 'follow-up' ? 'command' : 'dictation';
}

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

function isDictationRecording() {
  return !!state.floatingPillRecording;
}

function dictationMode() {
  return state.floatingPillRecording ? _mode : null;
}

module.exports = { setDictationRecording, isDictationRecording, dictationMode };

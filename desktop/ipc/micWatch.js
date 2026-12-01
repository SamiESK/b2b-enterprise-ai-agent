'use strict';
/**
 * ipc/micWatch.js — "AirPods Pro connected — switch to it?"
 *
 * The overlay notices a new microphone (src/overlay/microphone.js, rules in
 * src/shared/mic-watch.js) and asks here. This says it on the pill, the app's
 * one notification surface, and sends the answer back: Switch sets the
 * microphone QuickMind records with (the same choice as Settings and the menu
 * bar's Microphone menu); Not now is remembered, and after two of them that
 * microphone is not offered again.
 *
 * Never in the middle of a recording: a notice over a dictation or a meeting
 * is an interruption, and the choice can always be made from the menu bar.
 */

const { ipcMain } = require('electron');
const state = require('../lib/appState');

function _busy() {
  return !!(state.meetingRecording || state.stripMicRecording || state.floatingPillRecording);
}

function _name(v) {
  return String(v || 'A microphone').replace(/\s+/g, ' ').trim().slice(0, 60) || 'A microphone';
}

function register() {
  ipcMain.on('mic:devices-changed', () => {
    // The menu bar's Microphone menu lists what is plugged in now.
    try { require('../lib/trayController').refresh('mics'); } catch {}
  });

  ipcMain.on('mic:connected', (_e, p) => {
    if (!p || typeof p.id !== 'string' || !p.id) return;
    if (_busy()) { console.log('[mic-watch] a microphone connected mid-recording — not interrupting'); return; }
    const name = _name(p.name);
    let pill;
    try { pill = require('./pill'); } catch { return; }

    if (p.kind === 'following') {
      // On "system default", and the system moved to it: QuickMind follows.
      pill.notify({ tier: 'informational', key: 'mic-connected', title: `Now using ${name}`, em: name });
      return;
    }
    pill.notify({
      tier: 'actionable',
      key: 'mic-connected',
      // One line on the pill: a long device name drops "connected".
      title: name.length > 22 ? `Switch to ${name}?` : `${name} connected — switch to it?`,
      em: name,
      actions: [
        { id: 'use', label: 'Switch', primary: true },
        { id: 'no', label: 'Not now' },
      ],
      // A waiting notice must not wedge the queue behind it.
      expiresIn: 20000,
    }, (action) => {
      if (action === 'use') {
        state.sendToWindow(state.mainWindow, 'mic:switch', { id: p.id });
        pill.notify({ tier: 'informational', key: 'mic-connected', title: `Now using ${name}`, em: name });
        try { setTimeout(() => require('../lib/trayController').refresh('mics'), 300); } catch {}
      } else if (action === 'no') {
        state.sendToWindow(state.mainWindow, 'mic:declined', { id: p.id });
      }
    });
  });
}

module.exports = { register };

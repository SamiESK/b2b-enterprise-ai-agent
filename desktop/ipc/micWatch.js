'use strict';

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
    try { require('../lib/trayController').refresh('mics'); } catch {}
  });

  ipcMain.on('mic:connected', (_e, p) => {
    if (!p || typeof p.id !== 'string' || !p.id) return;
    try { if (!require('../lib/companyFeatures').has('voice')) return; } catch {}
    if (_busy()) { console.log('[mic-watch] a microphone connected mid-recording — not interrupting'); return; }
    const name = _name(p.name);
    let pill;
    try { pill = require('./pill'); } catch { return; }

    if (p.kind === 'following') {
      pill.notify({ tier: 'informational', key: 'mic-connected', title: `Now using ${name}`, em: name });
      return;
    }
    pill.notify({
      tier: 'actionable',
      key: 'mic-connected',
      title: name.length > 22 ? `Switch to ${name}?` : `${name} connected — switch to it?`,
      em: name,
      actions: [
        { id: 'use', label: 'Switch', primary: true },
        { id: 'no', label: 'Not now' },
      ],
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

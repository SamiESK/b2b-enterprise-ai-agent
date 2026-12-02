'use strict';


const _promptedThisBoot = new Set();

const PROMPTS = {
  accessibility: {
    pane: 'Privacy_Accessibility',
    message: 'Turn on Accessibility to use voice commands',
    detail: 'QuickMind uses Accessibility to notice when you release the hotkey — that\'s what stops the recording.\n\nSystem Settings → Privacy & Security → Accessibility → enable QuickMind, then relaunch QuickMind.',
  },
  microphone: {
    pane: 'Privacy_Microphone',
    message: 'Turn on Microphone access',
    detail: 'QuickMind needs the microphone for voice commands, dictation, and meeting capture.\n\nSystem Settings → Privacy & Security → Microphone → enable QuickMind.',
  },
  screen: {
    pane: 'Privacy_ScreenCapture',
    message: 'Turn on Screen & System Audio Recording',
    detail: 'QuickMind needs this to hear the other participants in meetings, and to see your screen when you ask about it.\n\nSystem Settings → Privacy & Security → Screen & System Audio Recording → enable QuickMind, then relaunch QuickMind.',
  },
  automation: {
    pane: 'Privacy_Automation',
    message: 'Turn on App Control (Automation)',
    detail: 'QuickMind pastes results into the app you\'re working in and reads the active browser tab — macOS gates that behind Automation permission, per app.\n\nSystem Settings → Privacy & Security → Automation → QuickMind → enable System Events and your browser, then try again. You can also fix this any time from QuickMind Settings → Permissions.',
  },
  fullDisk: {
    pane: 'Privacy_AllFiles',
    message: 'Let QuickMind read Messages and WhatsApp',
    detail: 'To answer questions about your texts and WhatsApp chats, QuickMind reads their history on this Mac. macOS calls this Full Disk Access.\n\nSystem Settings → Privacy & Security → Full Disk Access → turn on QuickMind, then restart QuickMind.',
  },
};

function status(kind) {
  if (process.platform !== 'darwin') return 'granted';
  try {
    const { systemPreferences } = require('electron');
    if (kind === 'accessibility') {
      return systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied';
    }
    const st = systemPreferences.getMediaAccessStatus(kind === 'screen' ? 'screen' : 'microphone');
    return st === 'granted' ? 'granted' : (st === 'not-determined' ? 'not-determined' : 'denied');
  } catch { return 'granted'; }
}

function _showExplainer(kind) {
  if (_promptedThisBoot.has(kind)) {
    console.warn(`[perm] ${kind} not granted — explainer already shown this boot`);
    return;
  }
  _promptedThisBoot.add(kind);
  const { dialog, shell, systemPreferences } = require('electron');
  if (kind === 'accessibility') { try { systemPreferences.isTrustedAccessibilityClient(true); } catch {} }
  const p = PROMPTS[kind];
  dialog.showMessageBox({
    type: 'info',
    title: 'Permission needed',
    message: require('./brand').text(p.message),
    detail: require('./brand').text(p.detail),
    buttons: ['Open System Settings', 'Not Now'],
    defaultId: 0,
    cancelId: 1,
  }).then(({ response }) => {
    if (response === 0) {
      require('./settingsPane').openPrivacyPane(p.pane);
      try { require('./permissionCoach').showPermissionCoach(kind); } catch {}
    }
  }).catch(() => {});
}

const COACH_KINDS = new Set(['screen', 'accessibility']);

function _showCoach(kind) {
  if (_promptedThisBoot.has(kind)) {
    console.warn(`[perm] ${kind} not granted — already coached/explained this boot`);
    return false;
  }
  _promptedThisBoot.add(kind);
  if (kind === 'accessibility') { try { require('electron').systemPreferences.isTrustedAccessibilityClient(true); } catch {} }
  console.log(`[perm] ${kind}: opening Settings pane with the drag-to-grant bar`);
  require('./settingsPane').openPrivacyPane(PROMPTS[kind].pane);
  try { require('./permissionCoach').showPermissionCoach(kind); } catch (e) { console.warn(`[perm] coach failed: ${e && e.message}`); }
  return true;
}

function guard(kind) {
  if (process.platform !== 'darwin') return true;
  const st = status(kind);
  if (st === 'granted') return true;
  if (kind === 'microphone' && st === 'not-determined') {
    try { require('electron').systemPreferences.askForMediaAccess('microphone').catch(() => {}); } catch {}
    return true;
  }
  _showExplainer(kind);
  return false;
}

function coach(kind) {
  if (process.platform !== 'darwin' || !COACH_KINDS.has(kind)) return false;
  return _showCoach(kind);
}

function explain(kind) {
  if (process.platform !== 'darwin') return;
  _showExplainer(kind);
}

module.exports = { guard, status, explain, coach };

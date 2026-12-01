'use strict';

/**
 * permissionGuard.js — just-in-time macOS permission checks.
 *
 * Philosophy (see also onboarding permissions screen): permissions are asked
 * for at the MOMENT a feature needs them, never as a launch-time barrage. Every
 * feature that depends on a TCC grant calls guard() on its way in:
 *
 *   - granted            → proceed silently
 *   - mic not-determined → proceed (the native macOS consent fires from the
 *                          first getUserMedia/capture itself — true JIT)
 *   - denied/revoked     → show ONE explainer dialog naming the permission,
 *                          why the feature needs it, and an Open System
 *                          Settings button — then report "don't proceed"
 *
 * The explainer fires ONCE PER BOOT per permission (in-memory Set, resets on
 * relaunch by construction). That's deliberate: most grants only take effect
 * after a relaunch anyway, so the next boot either passes the check silently
 * or re-arms the single reminder. It can never fire on every keypress.
 *
 * Non-mac platforms: always 'granted' (Windows has no TCC equivalent here).
 */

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
  // Automation (Apple Events) — per-TARGET-app consent ("control Google
  // Chrome" / "control System Events"). macOS asks once per target and a
  // "Don't Allow" never re-prompts; paste and tab-context then fail silently
  // (-1743). Status/repair lives in lib/automationPermission.js + the settings
  // Permissions page; this entry powers the JIT explainer when a paste dies.
  automation: {
    pane: 'Privacy_Automation',
    message: 'Turn on App Control (Automation)',
    detail: 'QuickMind pastes results into the app you\'re working in and reads the active browser tab — macOS gates that behind Automation permission, per app.\n\nSystem Settings → Privacy & Security → Automation → QuickMind → enable System Events and your browser, then try again. You can also fix this any time from QuickMind Settings → Permissions.',
  },
  // Full Disk Access — the Messages history (~/Library/Messages/chat.db)
  // behind a question about your texts. Asked the first time such a question
  // cannot read it (lib/macCapture.js), never during setup (docs/adr/0030).
  // No prompt API: the pane opens with the drag helper over it, and the helper
  // offers the restart macOS needs to apply it.
  // Also WhatsApp's own message store, behind a question about a WhatsApp
  // chat (lib/whatsappStore.js, ADR 0034): one grant covers both.
  fullDisk: {
    pane: 'Privacy_AllFiles',
    message: 'Let QuickMind read Messages and WhatsApp',
    detail: 'To answer questions about your texts and WhatsApp chats, QuickMind reads their history on this Mac. macOS calls this Full Disk Access.\n\nSystem Settings → Privacy & Security → Full Disk Access → turn on QuickMind, then restart QuickMind.',
  },
};

/** Raw status for one permission kind: 'granted' | 'denied' | 'not-determined'. */
function status(kind) {
  if (process.platform !== 'darwin') return 'granted';
  try {
    const { systemPreferences } = require('electron');
    if (kind === 'accessibility') {
      return systemPreferences.isTrustedAccessibilityClient(false) ? 'granted' : 'denied';
    }
    const st = systemPreferences.getMediaAccessStatus(kind === 'screen' ? 'screen' : 'microphone');
    return st === 'granted' ? 'granted' : (st === 'not-determined' ? 'not-determined' : 'denied');
  } catch { return 'granted'; } // can't query → never block a feature on a guess
}

/**
 * Synchronous gate for feature entry points. Returns true = proceed.
 * When it returns false it has (at most once this boot) shown the explainer.
 */
function _showExplainer(kind) {
  if (_promptedThisBoot.has(kind)) {
    console.warn(`[perm] ${kind} not granted — explainer already shown this boot`);
    return;
  }
  _promptedThisBoot.add(kind);
  const { dialog, shell, systemPreferences } = require('electron');
  // Accessibility: also register the app in the Settings pane so the user
  // finds a ready-made toggle instead of hunting with the "+" button.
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
      // /usr/bin/open, NOT shell.openExternal — routing this Apple-private
      // scheme through Chromium's URL handling reached a NOTREACHED() and took
      // the packaged app down with a SIGTRAP. See lib/settingsPane.js.
      require('./settingsPane').openPrivacyPane(p.pane);
      // Manual-add panes get the drag-to-grant coach bar (accessibility /
      // screen); showPermissionCoach itself ignores popup-style kinds.
      try { require('./permissionCoach').showPermissionCoach(kind); } catch {}
    }
  }).catch(() => {});
}

// The grants with NO prompt API: the user must add the app to a list in System
// Settings by hand. For these the drag-to-grant bar (lib/permissionCoach.js)
// IS the explanation — it names the permission, shows the app to drag, and
// offers the restart the grant needs — so a dialog in front of it is one more
// thing to dismiss. `coach(kind)` goes straight to the pane with the bar over
// it. Popup-style kinds (mic, Automation) are refused: the OS dialog is the
// UX there.
const COACH_KINDS = new Set(['screen', 'accessibility']);

/**
 * Open the Settings pane for a manual-add grant with the drag-to-grant bar
 * over it. Once per boot, like the explainer, and for the same reason: the
 * pane opening steals focus from whatever the user is doing — during a call,
 * that is the call — so a missing grant costs one interruption per boot, not
 * one per Record press.
 */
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
  // Mic that's never been asked: actively fire the native consent from the
  // main process (reliable attribution, esp. for dev runs) and proceed — the
  // user answers the OS prompt while the recording UI is already up.
  if (kind === 'microphone' && st === 'not-determined') {
    try { require('electron').systemPreferences.askForMediaAccess('microphone').catch(() => {}); } catch {}
    return true;
  }
  _showExplainer(kind);
  return false;
}

/**
 * The pane + drag-to-grant bar for a manual-add grant, whatever the status
 * query says — the meeting pre-flight uses it instead of guard() so the user
 * lands on the list with the app to drag, and it also serves the case where a
 * capture FAILED on a permission the query reports as granted (a TCC row bound
 * to a previous build). Once per boot; returns whether it showed anything.
 */
function coach(kind) {
  if (process.platform !== 'darwin' || !COACH_KINDS.has(kind)) return false;
  return _showCoach(kind);
}

/** A renderer's capture FAILED with a permission error — that's ground truth,
 *  even when the main-process status query disagrees (terminal-launched dev
 *  runs consult the parent app's grant while the renderer gets refused). Show
 *  the explainer unconditionally, same once-per-boot flag. */
function explain(kind) {
  if (process.platform !== 'darwin') return;
  _showExplainer(kind);
}

module.exports = { guard, status, explain, coach };

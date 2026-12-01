'use strict';

const { ipcMain, clipboard, app } = require('electron');
const { uIOhook } = require('uiohook-napi');
const state = require('../lib/appState');
const { STRIP_DEFAULTS } = require('../lib/windowManager');
const { DEFAULT_MAIN_SHORTCUT, DEFAULT_DICTATION_SHORTCUT } = require('../lib/shortcuts');
const { currentPick } = require('../lib/modelPicks');

// The strip's settings as its page gets them: the defaults under what was
// saved, and the model pick as today's choice (a pick an earlier version
// stored, or another computer synced, would leave its dropdown blank).
function _stripSettingsOut(saved) {
  const out = { ...STRIP_DEFAULTS, ...(saved || {}) };
  out.preferredModel = currentPick(out.preferredModel);
  return out;
}
// QuickMind Assistant is unreleased (lib/assistant/availability.js).
const _assistantAvailable = () => require('../lib/assistant/availability').assistantAvailable();

// Per-user settings: these are reset to defaults on logout and overwritten with
// the user's cloud settings on login. Machine-level prefs (e.g. window bounds,
// and onboardingComplete — the OS permissions + UI tour are per-machine, so a
// returning user who logs out and back in must NOT be re-onboarded) are
// intentionally excluded.
const USER_SETTINGS_DEFAULTS = {
  userName:         "",
  useCases:         [],
  alwaysOnTop:      false,
  opacity:          1.0,
  startMinimized:   false,
  shortcut:         DEFAULT_MAIN_SHORTCUT,
  dictationShortcut:DEFAULT_DICTATION_SHORTCUT,
  vadSilenceMs:     2500,
  vadMaxSeconds:    12,
  floatingBtnEnabled: true,
  theme:            "dark",
  styleSettings:    {},
  writingRules:     [],
  stripSettings:    {},
  stripChips:       ["Summarize","Explain","Rewrite professionally","Fix grammar","Make it shorter","Draft a reply"],
  // ── ADDED: preferences that used to die with the install ──────────────────
  // This object is a WHITELIST — collectUserSettings only uploads keys that
  // appear here — and `ipc/conversations.js` keeps a SECOND list of what counts
  // as a setting (the "wipe data" keep-list, which deliberately preserves
  // config while deleting content). The two drifted: the keep-list protects
  // preferredModel, magicDotEnabled, stripAutoDismiss and stripAlwaysShow as
  // settings, while this one never uploaded them. So they survived a wipe and
  // did NOT survive a reinstall, which is the harder thing to notice.
  //
  // Defaults below match what the reading code already assumes when the key is
  // absent — the toggles are checked as `=== false`, so undefined means ON, and
  // seeding `true` here changes nothing for an existing install.
  preferredModel:       "auto",
  // The acrylic's alpha, 0..1 — how much tint sits over the desktop behind the
  // glass. Portable: it is a taste judgement about the material, not about the
  // machine. Seeded from backdrop.js so the default lives in ONE place.
  //
  // TWO KEYS, ONE SLIDER. Windows and macOS mean genuinely different things by
  // this number — WCA's GradientColor alpha (default 0.349) versus the CSS
  // shade over the vibrancy — so a single portable key would sync one
  // platform's taste onto the other as a value that is not merely different but
  // wrong: 0.349 reads as no shade at all on macOS, and 0.86 as near-opaque on
  // Windows. Each platform reads and writes its own; BOTH SYNC, so the same Mac
  // keeps its number across a reinstall and a second Mac inherits it on sign-in.
  //
  // Both defaults are the slider's own start position, 0 on macOS and 60 on
  // Windows, NOT the material constants they used to borrow — those are
  // load-bearing elsewhere (the --bg-base pin, the strip's density ratio, the
  // acrylic's own value). See
  // MAC_OVERLAY_ALPHA_USER_DEFAULT and GLASS_TINT_USER_DEFAULT_A in lib/backdrop.js.
  glassTint:            require('../lib/backdrop').GLASS_TINT_USER_DEFAULT_A,
  glassTintMac:         require('../lib/backdrop').MAC_OVERLAY_ALPHA_USER_DEFAULT,
  // ^ which of the two this platform actually reads/writes:
  //   GLASS_TINT_KEY (below the object, so the comment above stays with them).
  // Whether the person ever moved the slider. Syncs with the tint itself, so a
  // choice made on one machine counts on the next (see glassTintFor).
  glassTintChosen:      false,
  notificationSound:    true,
  magicDotEnabled:      true,
  screenContextEnabled: true,
  // A company's app only (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06):
  // whether the + menu lists running apps, and WHEN the person last flipped
  // each of the three switches an admin can set. Synced so a flip on one
  // computer counts on the next; QuickMind's own app never reads either.
  runningAppsEnabled:   true,
  settingChosenAt:      {},
  stripAutoDismiss:     true,
  //
  // DELIBERATELY STILL LOCAL, and each for its own reason — this is not the
  // full remainder of the keep-list:
  //   launchAtLogin      not a stored setting at all; get-settings reads it
  //                      back from the OS (app.getLoginItemSettings), so the
  //                      machine already IS the source of truth.
  //   meeting*Disclosure a consent record. Consent given on one machine is not
  //                      consent given on another.
  //   uiScaleMode        interacts with the display it was chosen on.
  //   window/pill/strip geometry, onboardingComplete, permission flags — see
  //   the note at the top of this block.
};

// Which glass key this platform speaks. One name, resolved once, so no call
// site has to remember the platform split — and a future third platform is a
// change here rather than a hunt for `=== 'darwin'`.
const GLASS_TINT_KEY = process.platform === 'darwin' ? 'glassTintMac' : 'glassTint';

/**
 * The glass alpha for this platform: the person's choice, or the default. A
 * stored value equal to an old default was most likely never chosen (every
 * sign-in stored the default of its day), so until the slider is moved it
 * reads as today's (lib/glassTintPref.js).
 */
function glassTintFor(store) {
  return require('../lib/glassTintPref').effectiveTint(
    GLASS_TINT_KEY, store.get(GLASS_TINT_KEY), store.get('glassTintChosen', false) === true,
    USER_SETTINGS_DEFAULTS[GLASS_TINT_KEY]);
}

// The one door to the cloud (defined in register()), reachable from
// applyUserSettings so a "local is newer" pull can push instead of just
// shrugging. Null until register() runs — every pull path runs after it.
let _pushSettingsToCloud = null;

function resetUserSettings(store) {
  for (const [key, val] of Object.entries(USER_SETTINGS_DEFAULTS)) {
    store.set(key, val);
  }
  store.set("chatHistory", []);
  store.set("importedConversations", []);
  store.delete("dbUserId");
  store.delete("activeConversationId");
  // Clear the sync watermark too. Otherwise a stale (global, not per-user)
  // _settingsModifiedAt survives logout and makes applyUserSettings() skip the
  // returning/next user's cloud blob (the local>cloud guard) — so their saved
  // writingRules (and everything else) never restore after sign-out/in.
  store.delete("_settingsModifiedAt");
  // The in-memory Screen Context switch follows the reset (the capture paths
  // read state, not the store) — the next user starts from the default.
  if (Object.prototype.hasOwnProperty.call(USER_SETTINGS_DEFAULTS, 'screenContextEnabled')) {
    state.screenContextEnabled = USER_SETTINGS_DEFAULTS.screenContextEnabled !== false;
  }
  // In a company's app the next person starts from what the admins decided
  // (lib/companyPolicy.js); QuickMind's own app reads the default above.
  const _policy = require('../lib/companyPolicy');
  if (_policy.active()) {
    state.screenContextEnabled = _policy.isOn('screenContext');
    _policy.recheck('signed out');
  }
  // QuickMind Assistant (ADR 0025) acts in this computer's apps on the word of
  // whoever turned it on. The next person to sign in here turns it on for
  // themselves.
  store.set("assistantEnabled", false);
}

function collectUserSettings(store) {
  const out = {};
  for (const key of Object.keys(USER_SETTINGS_DEFAULTS)) {
    out[key] = store.get(key);
  }
  return out;
}

function applyUserSettings(store, settings, { windowManager, shortcuts, clipboardAndCapture }) {
  if (!settings || typeof settings !== 'object') return;

  // ── PULLING EARNS THE PUSH, AND READING IS THE PULL ─────────────────────────
  // Marked HERE, not at the call sites, because there are THREE pulls — sign-in
  // (ipc/auth.js), the startup sync for a session that was ALREADY signed in
  // (main.js), and the focus resync — and only the sign-in one used to mark it.
  // Launching an app you are already signed into is the common case, and it left
  // the gate shut for the entire session: every hotkey and rule change logged
  //     [SYNC] push (save-settings) SKIPPED — not hydrated from cloud yet
  // so the cloud kept a months-old blob while this machine's local copy drifted
  // ahead. The next install then pulled that blob and the user got the DEFAULT
  // hotkeys back. Same reinstall wipe as before, one path further along.
  //
  // Set before the skip below: it is READING the cloud that makes a push safe,
  // not applying what was read. A skipped apply still means this session knows
  // what the cloud holds.
  state.settingsHydrated = true;

  // Only apply cloud settings if user hasn't modified them locally since last sync.
  // We track a local "settingsModifiedAt" timestamp, updated on every save-settings call.
  // If cloud settings are older, skip the overwrite.
  const localModified = store.get('_settingsModifiedAt', 0);
  const cloudModified = settings._settingsModifiedAt || 0;
  if (localModified > cloudModified && cloudModified > 0) {
    console.log(`[SYNC] Skipping cloud settings — local is newer (local=${localModified}, cloud=${cloudModified})`);
    // …and last-writer-wins means the newer side PROPAGATES. Without this the
    // divergence is permanent until the user happens to edit a setting again:
    // this machine skips the cloud forever (local newer) and the cloud never
    // learns why, so every other machine and every reinstall reads the old blob.
    // Healing it is exactly one push of what we already decided is authoritative.
    if (_pushSettingsToCloud) _pushSettingsToCloud('local-newer-than-cloud');
    return;
  }
  for (const [key, val] of Object.entries(settings)) {
    if (!Object.prototype.hasOwnProperty.call(USER_SETTINGS_DEFAULTS, key)) continue;
    if (val === null || val === undefined) {
      store.delete(key);
    } else {
      store.set(key, val);
    }
  }
  // Mark this machine as in sync with the cloud snapshot we just applied, so a
  // later local change (Date.now(), newer) correctly wins over this one and the
  // skip-check above doesn't keep re-applying the same blob.
  if (cloudModified > 0) store.set('_settingsModifiedAt', cloudModified);
  // Apply live side effects so settings take effect immediately without a restart
  applyUserSettingsSideEffects(store, { windowManager, shortcuts, clipboardAndCapture });
}

function applyUserSettingsSideEffects(store, { windowManager, shortcuts, clipboardAndCapture }) {
  const s = collectUserSettings(store);
  // Theme
  if (s.theme) state.currentAppTheme = s.theme;
  // Window opacity & always-on-top
  if (state.mainWindow && !state.mainWindow.isDestroyed()) {
    if (s.opacity !== undefined) state.mainWindow.setOpacity(Math.min(1, Math.max(0.1, s.opacity)));
    if (s.alwaysOnTop !== undefined) state.mainWindow.setAlwaysOnTop(s.alwaysOnTop);
  }
  // Floating pill — hide/show the collapsed pill in place (setPillVisible),
  // not destroy/recreate: the window is the persistent singleton now, and
  // destroying it would also take the strip's availability down with it.
  if (s.floatingBtnEnabled === false) windowManager.setPillVisible(false, store);
  else if (s.floatingBtnEnabled === true) windowManager.setPillVisible(true, store);
  // Strip settings (AI voice mode, preferred model, dismiss behavior, …) — push to
  // an OPEN strip so a change synced from another machine takes effect live instead
  // of only on next strip open. The renderer's onSettingsUpdated applies the CFG.
  if (state.miniStripWindow && !state.miniStripWindow.isDestroyed() && s.stripSettings && typeof s.stripSettings === 'object') {
    state.miniStripWindow.webContents.send('strip-settings-updated', _stripSettingsOut(s.stripSettings));
  }
  // Glass tint — repaint both surfaces so a value synced from another machine
  // lands without a restart, same as opacity and always-on-top above. Read the
  // key for THIS platform: the two are not interchangeable (see the defaults).
  // Through glassTintFor: an old default synced in reads as today's default.
  const _tint = s[GLASS_TINT_KEY];
  if (_tint !== undefined) {
    try { windowManager.applyGlassTint(glassTintFor(store)); } catch {}
  }
  // Screen Context on/off — the in-memory switch every capture path reads
  // (state.screenContextEnabled, ipc/contextPicker.js) was loaded from the store
  // ONCE at startup. A value synced from another machine (or reset at sign-out)
  // landed in the store and changed nothing until a restart — and the switch now
  // governs the strip, voice and the hotkey pre-capture, not just the overlay.
  // In a company's app that is the admins' decision and the person's own flip
  // together (lib/companyPolicy.js), not the stored switch alone.
  const _policy = require('../lib/companyPolicy');
  if (_policy.active()) _policy.recheck('settings pulled from the cloud');
  if (s.screenContextEnabled !== undefined || _policy.active()) {
    const _on = _policy.active() ? _policy.isOn('screenContext') : s.screenContextEnabled !== false;
    if (state.screenContextEnabled !== _on) {
      state.screenContextEnabled = _on;
      for (const w of [state.miniStripWindow, state.mainWindow]) {
        if (w && !w.isDestroyed()) { try { w.webContents.send('screen-context:changed', _on); } catch {} }
      }
    }
  }
  // Shortcuts (re-register with loaded values)
  shortcuts.registerShortcut(store, clipboardAndCapture);
}

function register(deps) {
  const { store, windowManager, shortcuts, saveUserSettings, loadUserSettings, mergeUserSettings, clipboardAndCapture } = deps;

  // ── PRIME THE ALPHA BEFORE ANY WINDOW EXISTS ────────────────────────────────
  // register() runs before createOverlayWindow/createPillWindow (main.js order),
  // and _glassTint.a is what every first paint reads: the Windows accent policy
  // applied at window create, and the mac native strip-tint seed at first
  // material. Left unprimed, both painted the DEFAULT alpha and switched to the
  // saved one when settings applied later — the boot "jitter to a different
  // colour" on both platforms. One line, and the first native paint is already
  // the user's number.
  try { require('../lib/backdrop').setGlassAlpha(glassTintFor(store)); } catch {}

  // ── ONE-TIME: "ALWAYS SHOW" WAS ON BY ACCIDENT ──────────────────────────────
  // STRIP_DEFAULTS said alwaysShow: true while every other default said false,
  // and each strip save merged the defaults in, so the stored value is true for
  // nearly everyone without anyone choosing it, and it blocks auto-dismiss.
  // Reset it once. Stamping _settingsModifiedAt makes this machine the newer
  // side, so the next sync pushes the fix instead of pulling the old value
  // back. Anyone who really wants it turns it on again in Settings.
  try {
    if (!store.get('_stripAlwaysShowReset1')) {
      const ss = store.get('stripSettings', {});
      if (ss && ss.alwaysShow === true) store.set('stripSettings', { ...ss, alwaysShow: false });
      if (store.get('stripAlwaysShow', false) === true) store.set('stripAlwaysShow', false);
      store.set('_stripAlwaysShowReset1', true);
      store.set('_settingsModifiedAt', Date.now());
      console.log('[settings] strip "always show" reset to off (one-time; it was on by a wrong default)');
    }
  } catch {}

  // ── THE ONE DOOR TO THE CLOUD ───────────────────────────────────────────────
  // Every settings push goes through here, and none goes through before this
  // session has hydrated FROM the cloud (state.settingsHydrated, set by
  // postAuthSync when the pull lands). A push is collectUserSettings(store) —
  // the FULL local snapshot — and the server merge overwrites every key it is
  // sent, so an early push ships whatever the store happens to hold: on a fresh
  // install, defaults. That single behaviour was the reinstall/second-device
  // wipe for hotkeys and writing rules. The watermark always rides along so the
  // server's last-writer-wins guard can compare pushes from different machines.
  const pushSettingsToCloud = (reason) => {
    const userId = store.get("dbUserId");
    if (!userId) return;
    if (!state.settingsHydrated) {
      console.warn(`[SYNC] push (${reason}) SKIPPED — not hydrated from cloud yet`);
      return;
    }
    const payload = collectUserSettings(store);
    payload._settingsModifiedAt = store.get('_settingsModifiedAt');
    console.log(`[SYNC] push (${reason}) → cloud`);
    saveUserSettings(userId, payload).catch(e => console.error(`[SYNC] Settings save error (${reason}):`, e.message));
  };
  _pushSettingsToCloud = pushSettingsToCloud;
  // A person's flip of a switch an admin can set (company apps): stamped and
  // pushed like any other settings change, so last-writer-wins keeps it.
  require('../lib/companyPolicy').setPersist((reason) => {
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud(reason);
  });
  // The glass slider stamps on every drag frame; one push, shortly after the
  // last one. Stamping WITHOUT pushing was its own quiet bug: local went
  // "newer" forever, so pulls skipped the cloud on this machine while other
  // machines never learned the new value at all.
  let _tintPushTimer = null;
  const pushSettingsDebounced = (reason, ms) => {
    clearTimeout(_tintPushTimer);
    _tintPushTimer = setTimeout(() => pushSettingsToCloud(reason), ms);
  };

  // Pre-save hotkey validation for the shortcut recorder — catches duplicates
  // of other QuickMind hotkeys and OS-level conflicts before they're saved.
  // ── THE GLASS SLIDER ──────────────────────────────────────────────────────
  // One-way and unthrottled on purpose: this is a drag, the renderer coalesces
  // to one send per frame, and a repaint needs nothing back. An invoke here
  // would cap the tick rate at IPC latency and the glass would step rather
  // than slide — the same mistake the strip-scale slider already made once.
  ipcMain.on('glass:set-tint-live', (_e, { alpha } = {}) => {
    try {
      const applied = windowManager.applyGlassTint(alpha);
      store.set(GLASS_TINT_KEY, applied);
      // A choice now, whatever the value: it stands even if it matches an old default.
      store.set('glassTintChosen', true);
      store.set('_settingsModifiedAt', Date.now());
      pushSettingsDebounced('glass-tint', 1500);
    } catch (e) { console.warn('[glass] tint set failed:', e.message); }
  });

  ipcMain.handle('shortcuts:validate', (_, { target, value }) => {
    try { return shortcuts.validateHotkey(store, target, value); }
    catch (e) { return { ok: true, _error: e?.message }; } // fail open — validation must never block saving entirely
  });

  // What the pill needs to decide whether to keep its mic open between takes
  // (lib/readyMic.js readyPolicy). Never a guess at access: macOS asks the
  // system, and an open before setup asked would raise the system's own
  // prompt from nowhere. On Windows a mic turned off in Privacy reads denied.
  ipcMain.handle("mic:ready-inputs", () => {
    let access = 'granted';
    try {
      if (process.platform === 'darwin') access = require('../lib/permissionGuard').status('microphone');
      else if (process.platform === 'win32') access = require('electron').systemPreferences.getMediaAccessStatus('microphone') === 'denied' ? 'denied' : 'granted';
    } catch { access = 'unknown'; }
    return {
      // "Keep the microphone ready" left Settings on 2026-10-30 ("not needed"):
      // the mic opens on the press and closes after, always. Off here whatever
      // was saved, so an old "on" cannot hold a mic open with no switch left.
      enabled: false,
      access,
      onboarded: !!store.get("onboardingComplete"),
    };
  });

  ipcMain.handle("get-settings", () => ({
    userName: store.get("userName"),
    useCases: store.get("useCases"),
    onboardingComplete: store.get("onboardingComplete"),
    alwaysOnTop: store.get("alwaysOnTop"),
    opacity: store.get("opacity"),
    startMinimized: store.get("startMinimized"),
    // Liquid Glass trial (macOS 26): the stored choice, whether this Mac can
    // show it at all (the row is hidden otherwise), and what the open window
    // is actually using, so the row can say a restart is pending.
    // The toggle shows what this Mac gets: in automatic mode (never chosen),
    // on wherever it works; otherwise the user's own choice. `liquidGlassNote`
    // says why automatic is off here when a safety net turned it off.
    ...(() => {
      try {
        const lg = require('../lib/liquidGlass');
        const d = lg.decide(store);
        return {
          liquidGlass: d.mode === 'on' || (d.mode === 'auto' && d.use),
          liquidGlassNote: d.mode === 'auto' && !d.use && lg.isSupported() ? d.reason : null,
        };
      } catch { return { liquidGlass: false, liquidGlassNote: null }; }
    })(),
    liquidGlassSupported: (() => { try { const lg = require('../lib/liquidGlass'); return lg.isSupported() && !!lg.load(); } catch { return false; } })(),
    liquidGlassActive: !!state.mainWindowLiquidGlass,
    // The keys that work HERE (lib/shortcuts.js usableHotkey): a Mac's Fn synced
    // to Windows shows, and works, as Windows' default.
    shortcut: shortcuts.usableHotkey(store.get("shortcut"), 'main'),
    dictationShortcut: shortcuts.usableHotkey(store.get("dictationShortcut"), 'dictation'),
    // This computer's defaults (a Windows layout with AltGr has its own), and
    // what setup offers a keyboard without the default's key.
    defaultShortcut: shortcuts.DEFAULT_MAIN_SHORTCUT,
    defaultDictationShortcut: shortcuts.DEFAULT_DICTATION_SHORTCUT,
    hotkeyAlternatives: shortcuts.hotkeyAlternatives(process.platform),
    vadSilenceMs: store.get("vadSilenceMs"),
    vadMaxSeconds: store.get("vadMaxSeconds"),
    floatingBtnEnabled: store.get("floatingBtnEnabled", true),
    // ON unless explicitly turned off: QuickDot itself only stops on `=== false`
    // (ipc/magicDot.js), and the synced default is true. Reporting a missing
    // value as false showed the toggle OFF while QuickDot was running.
    magicDotEnabled: require('../lib/companyPolicy').isOn('magicDot'),
    // A company's app (lib/companyPolicy.js): the three switches an admin can
    // set, each { on, locked }, for the rows that show "Set by your admin".
    companyPolicy: require('../lib/companyPolicy').snapshot(),
    // meetingAutoDetect / meetingSttMode / telemetryEnabled are no longer
    // settings: detection and analytics are always on, meetings always
    // transcribe on-device (ipc/meeting.js, lib/analytics.js).
    theme: store.get("theme", "dark"),
    // Canonical AI model choice — single source of truth for every request
    // path (strip typed commands, pill voice, overlay chat). The strip's own
    // stripSettings.preferredModel is kept mirrored for its settings panel.
    // Read as today's choice (lib/modelPicks.js), so a pick an earlier version
    // stored shows selected in Settings.
    preferredModel: currentPick(store.get("preferredModel", store.get("stripSettings", {}).preferredModel || "auto")),
    // The glass slider seeds its handle from this — without it the handle
    // starts at the markup's placeholder and the first drag jumps. ALWAYS the
    // key for this platform: the renderer asks "what is the shade here", not
    // "what is the Windows shade". The strip seeds its own tint from it too.
    glassTint: glassTintFor(store),
    styleSettings: store.get("styleSettings", {}),
    writingRules: store.get("writingRules", []),
    launchAtLogin: app.isPackaged ? app.getLoginItemSettings().openAtLogin : false,
    // QuickMind Assistant (ADR 0025). Machine-level, like liquidGlass: it lets
    // QuickMind act in THIS computer's apps, so it is never synced, and it is
    // off until turned on here. Its first slice runs on macOS only.
    // Unreleased (lib/assistant/availability.js): unsupported and off, so
    // Settings never shows it, whatever was saved.
    assistantEnabled: _assistantAvailable() && store.get("assistantEnabled") === true,
    assistantSpeakQuestions: store.get("assistantSpeakQuestions") !== false,
    assistantMicAnswers: store.get("assistantMicAnswers") !== false,
    assistantSupported: _assistantAvailable() && process.platform === "darwin",
  }));

  // The installed version and the commit it was built from — for the
  // Settings footer, next to the update control. BUILD_COMMIT is stamped into
  // the client env at build time (scripts/make-client-env.js); a dev run has none.
  // Help → System status: is the QuickMind API up, and which build is serving?
  // GET /health answers 200 {status:'ok', version, commit} or 503 'degraded'.
  ipcMain.handle("get-server-health", async () => {
    const base = (process.env.API_BASE_URL || 'http://localhost:5050').replace(/\/$/, '');
    const t0 = Date.now();
    try {
      const res = await fetch(base + '/health', { signal: AbortSignal.timeout(6000) });
      let body = null;
      try { body = await res.json(); } catch {}
      return { ok: res.ok && body && body.status === 'ok', status: (body && body.status) || `http ${res.status}`, ms: Date.now() - t0, version: body && body.version, commit: body && body.commit };
    } catch (e) {
      return { ok: false, status: 'unreachable', ms: Date.now() - t0, error: (e && e.name === 'TimeoutError') ? 'timed out' : ((e && e.message) || 'no connection') };
    }
  });

  ipcMain.handle("get-app-version", () => ({
    version: app.getVersion(),
    commit: (process.env.BUILD_COMMIT || '').slice(0, 7) || null,
    packaged: !!app.isPackaged,
    platform: process.platform,
  }));

  ipcMain.handle("save-settings", (_, settings) => {
    if (settings.theme !== undefined) store.set("theme", settings.theme);
    if (settings.styleSettings !== undefined && typeof settings.styleSettings === 'object')
      store.set("styleSettings", settings.styleSettings);
    if (settings.writingRules !== undefined && Array.isArray(settings.writingRules)) {
      store.set("writingRules", settings.writingRules);
      // Rules are written from the Rules page, the Memory map, a chat's rule
      // card and the strip; the overlay's sidebar count follows all of them.
      state.sendToWindow(state.mainWindow, 'writing-rules-changed');
    }
    if (settings.userName !== undefined) store.set("userName", settings.userName);
    if (settings.useCases !== undefined) store.set("useCases", settings.useCases);
    if (settings.alwaysOnTop !== undefined) {
      store.set("alwaysOnTop", settings.alwaysOnTop);
      if (state.mainWindow) state.mainWindow.setAlwaysOnTop(settings.alwaysOnTop);
    }
    if (settings.opacity !== undefined) {
      const opacity = Math.min(1, Math.max(0.1, settings.opacity));
      store.set("opacity", opacity);
      if (state.mainWindow) state.mainWindow.setOpacity(opacity);
    }
    if (settings.startMinimized !== undefined)
      store.set("startMinimized", settings.startMinimized);
    // Machine-level (it depends on this Mac's macOS), so not in
    // USER_SETTINGS_DEFAULTS and never synced. Takes effect at the next start.
    if (settings.liquidGlass !== undefined) store.set("liquidGlass", !!settings.liquidGlass);
    // QuickMind Assistant (ADR 0025): machine-level too, never synced. While
    // it is unreleased nothing can turn it on (availability.js).
    if (settings.assistantEnabled !== undefined) store.set("assistantEnabled", _assistantAvailable() && settings.assistantEnabled === true);
    if (settings.assistantSpeakQuestions !== undefined) store.set("assistantSpeakQuestions", !!settings.assistantSpeakQuestions);
    if (settings.assistantMicAnswers !== undefined) store.set("assistantMicAnswers", !!settings.assistantMicAnswers);
    if (settings.vadSilenceMs !== undefined)
      store.set("vadSilenceMs", settings.vadSilenceMs);
    if (settings.vadMaxSeconds !== undefined)
      store.set("vadMaxSeconds", settings.vadMaxSeconds);
    if (settings.floatingBtnEnabled !== undefined) {
      store.set("floatingBtnEnabled", settings.floatingBtnEnabled);
      windowManager.setPillVisible(!!settings.floatingBtnEnabled, store);
    }
    if (settings.preferredModel !== undefined) {
      // One vocabulary for both pickers: the Settings cards and the strip's
      // dropdown use the same choice ids (lib/modelPicks.js), and anything
      // else (a settings sync from an older version) is stored as today's.
      const canonical = currentPick(settings.preferredModel);
      store.set("preferredModel", canonical);
      // Mirror into stripSettings so the strip's dropdown shows the same pick,
      // and push live so an open strip uses it immediately.
      const _ss = { ...store.get("stripSettings", {}), preferredModel: canonical };
      store.set("stripSettings", _ss);
      if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
        state.miniStripWindow.webContents.send("strip-settings-updated", { ...STRIP_DEFAULTS, ..._ss });
      }
    }
    const _policy = require('../lib/companyPolicy');
    if (settings.magicDotEnabled !== undefined && _policy.active()) {
      // A company's app: the admins may have locked it (refused, and both
      // windows are told what it stays at). companyPolicy's listener tells
      // the windows about a change (ipc/companyPolicy.js).
      const r = _policy.setMine('magicDot', settings.magicDotEnabled !== false, { persist: false });
      if (!r.ok) {
        state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', r.on);
        state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', r.on);
      }
    } else if (settings.magicDotEnabled !== undefined) {
      store.set("magicDotEnabled", settings.magicDotEnabled);
      // Sync to strip if open
      state.sendToWindow(state.miniStripWindow, 'settings:magic-dot-changed', settings.magicDotEnabled);
      // Sync to overlay if open
      state.sendToWindow(state.mainWindow, 'settings:magic-dot-changed', settings.magicDotEnabled);
    }
    if (settings.runningAppsEnabled !== undefined && _policy.active()) {
      _policy.setMine('runningApps', settings.runningAppsEnabled !== false, { persist: false });
    }
    if (settings.launchAtLogin !== undefined && app.isPackaged) {
      // Persist the intent (main.js reconciles the OS to it on every launch) and
      // apply it through the shared helper so it's one stable, non-duplicating entry.
      store.set('launchAtLogin', !!settings.launchAtLogin);
      require('../lib/loginItem').setLoginItem(app, !!settings.launchAtLogin);
    }
    if (settings.shortcut !== undefined)
      store.set("shortcut", shortcuts.normalizeShortcutTypo(settings.shortcut));
    if (settings.dictationShortcut !== undefined)
      store.set("dictationShortcut", shortcuts.normalizeShortcutTypo(settings.dictationShortcut));
    if (settings.shortcut !== undefined || settings.dictationShortcut !== undefined) {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('save-settings');
    return true;
  });

  ipcMain.handle("get-theme", () => {
    const t = store.get("theme", "dark");
    // console.log("[QuickMind] get-theme called, returning:", t);
    return t;
  });

  ipcMain.handle("get-strip-settings", () => _stripSettingsOut(store.get("stripSettings", {})));

  // ── Mini-strip SIZE, live ────────────────────────────────────────────────
  // Fired on every `input` of the Settings size slider, so the panel grows
  // under the user's cursor — the only way to judge a size is to watch it
  // change. windowManager persists the scale and resizes the open strip in
  // place, holding whichever edge the strip is anchored to. `preview` opens
  // the strip first when it is collapsed, since a size control you cannot see
  // the effect of is the request backwards. Returns the CLAMPED value so the
  // slider can snap back if it asked for something out of range.
  // `commit` ends the gesture in this same turn — it is sent from the slider's
  // `change` event, i.e. the moment the drag actually ends. Without it the
  // settle came off a 260ms idle timer and landed after the user had stopped
  // moving, which reads as the panel resizing itself for no reason.
  ipcMain.handle("strip:set-scale", (_, { scale, preview, commit } = {}) => {
    try { return windowManager.setStripScale(store, scale, { preview: !!preview, commit: !!commit }); }
    catch { return windowManager.STRIP_SCALE_DEFAULT; }
  });

  // ── LIVE TICKS ARE ONE-WAY ────────────────────────────────────────────────
  //
  // `handle`/`invoke` is a promise ROUND TRIP, and the renderer's coalescer
  // holds the next value until the previous one resolves. That capped the send
  // rate at the round-trip latency rather than the frame rate: ~40Hz on a good
  // trip, half that whenever main was busy doing the resize the last tick
  // asked for. The panel chased the thumb at a variable, latency-dependent
  // rate, which is what was left of the jitter after the layout fix.
  //
  // A live tick needs nothing back. STRIP_SCALE_MIN/MAX are 0.8/1.4 and the
  // sliders are min="80" max="140", so the clamp can never bite mid-drag —
  // the only reply that ever mattered is the one on commit, which still goes
  // through `handle` above.
  //
  // Coalesced on THIS side too: if main cannot keep up, the queued messages
  // must collapse to the newest rather than replaying a backlog of stale
  // resizes after the user has stopped moving.
  let _livePending = null;
  let _liveScheduled = false;
  ipcMain.on("strip:set-scale-live", (_, { scale } = {}) => {
    _livePending = scale;
    if (_liveScheduled) return;
    _liveScheduled = true;
    setImmediate(() => {
      _liveScheduled = false;
      const s = _livePending;
      _livePending = null;
      if (s == null) return;
      try { windowManager.setStripScale(store, s, {}); } catch {}
    });
  });
  ipcMain.handle("strip:get-scale", () => {
    try { return store.get('stripScale', windowManager.STRIP_SCALE_DEFAULT); }
    catch { return windowManager.STRIP_SCALE_DEFAULT; }
  });

  // Interface size for the main window. 'auto' derives it from the display the
  // window is on (see lib/uiScale.js); a number pins it. Returns the zoom that
  // was actually applied so the UI can show the real figure for 'auto'.
  ipcMain.handle("ui:set-scale", (_, { mode } = {}) => {
    try { return windowManager.setUiScaleMode(store, mode); }
    catch { return 1; }
  });
  ipcMain.handle("ui:get-scale", () => {
    try {
      return {
        mode: store.get('uiScaleMode', 'auto'),
        applied: windowManager.applyUiScale(state.mainWindow, store),
      };
    } catch { return { mode: 'auto', applied: 1 }; }
  });

  ipcMain.handle("save-strip-settings", (_, settings) => {
    const current = store.get("stripSettings", {});
    const merged = { ...STRIP_DEFAULTS, ...current, ...settings };
    if (merged.preferredModel !== undefined) merged.preferredModel = currentPick(merged.preferredModel);
    store.set("stripSettings", merged);
    // Mirror the model pick to the canonical top-level key (see get-settings)
    if (settings.preferredModel !== undefined) store.set("preferredModel", merged.preferredModel);
    // Also mirror alwaysShow separately for startup check
    if (settings.alwaysShow !== undefined) store.set("stripAlwaysShow", settings.alwaysShow);
    // NOTE: deliberately do NOT touch window opacity here. The mini strip is
    // always 100% opaque (its opacity slider was removed) and stays pinned to
    // setOpacity(1) with native acrylic. The settings panel saves the WHOLE CFG
    // object — which still carries a stale `opacity` default — on every change,
    // so re-applying win.setOpacity(<1) here was wiping the Windows acrylic
    // backdrop on every unrelated toggle. The window owns its own opacity.
    // If strip is open, push updated settings to it immediately
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-settings-updated", merged);
    }
    // Re-register global shortcuts if any hotkey changed
    if (settings.stripHotkey !== undefined) {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    }

    // Expand or collapse the strip based on alwaysShow — only act when the
    // value actually changed. Collapse (not close/destroy) now that the
    // window is the persistent singleton — see the report for how this
    // changes what re-enabling alwaysShow shows (previously a fresh
    // destroy/recreate; now whatever was left on screen when it collapsed).
    const prevAlwaysShow = current.alwaysShow ?? STRIP_DEFAULTS.alwaysShow;
    if (settings.alwaysShow === true && !prevAlwaysShow) {
      windowManager.expandStrip(store, { screenContext: "", mode: "command" });
    } else if (settings.alwaysShow === false && prevAlwaysShow === true) {
      // Only close if alwaysShow was explicitly turned off (was true, now false)
      windowManager.collapseStrip(store);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('strip-settings');
    return merged;
  });

  // ── User data sync (stats, favs, mic device) ───────────────────────────────
  // Merges only the user-data keys into user_settings JSONB without touching app settings.

  ipcMain.handle("user-data:sync", async (_, patch) => {
    const userId = store.get("dbUserId");
    if (!userId || !patch || typeof patch !== 'object') return;
    await mergeUserSettings(userId, patch).catch(e => console.warn('[SYNC] user-data:sync error:', e.message));
  });

  ipcMain.handle("user-data:load", async () => {
    const userId = store.get("dbUserId");
    if (!userId) return {};
    try {
      const settings = await loadUserSettings(userId);
      return {
        _stats:       settings._stats       || null,
        _favs:        settings._favs        || null,
        _activeConvId: settings._activeConvId || null,
      };
    } catch (e) {
      console.warn('[SYNC] user-data:load error:', e.message);
      return {};
    }
  });

  ipcMain.handle("get-clipboard", () => clipboard.readText());
  // Snap the window opaque BEFORE minimizing so the shrink-to-taskbar animation
  // (during which DWM suspends acrylic) plays over solid instead of raw
  // transparency. Awaited so the solid paint lands before the animation starts.
  const _minimizeMain = async () => {
    if (!state.mainWindow) return;
    try { if (state._shieldMainWindowSolid) await state._shieldMainWindowSolid(); } catch {}
    if (state.mainWindow && !state.mainWindow.isDestroyed()) state.mainWindow.minimize();
  };
  ipcMain.handle("hide-window", async () => {
    if (!state.mainWindow) return;
    if (process.platform === "win32") await _minimizeMain();
    else state.mainWindow.hide();
  });
  ipcMain.handle("minimize-window", () => _minimizeMain());

  // ── Edge/corner resize handles ─────────────────────────────────────────
  // The renderer's 8px `.win-gutter` strips (overlay.html) drive this: begin
  // snapshots the bounds, every move re-derives the whole rectangle from that
  // snapshot plus the pointer's screen-space delta (so a dropped event can
  // never accumulate drift), end clears. Left/top edges move the origin and
  // shrink; the minimum size is enforced HERE so those edges stop cleanly
  // instead of sliding the window once the size floor is hit.
  const RESIZE_MIN_W = 720, RESIZE_MIN_H = 500;
  let _resize = null; // { edge, start: {x,y,width,height} }
  ipcMain.on("window-resize-begin", (_, edge) => {
    const win = state.mainWindow;
    if (!win || win.isFullScreen() || win.isMaximized() || typeof edge !== 'string') { _resize = null; return; }
    _resize = { edge, start: win.getBounds() };
  });
  ipcMain.on("window-resize-move", (_, dx, dy) => {
    const win = state.mainWindow;
    if (!_resize || !win || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const { edge, start } = _resize;
    let { x, y, width, height } = start;
    if (edge.includes('r')) width = Math.max(RESIZE_MIN_W, start.width + dx);
    if (edge.includes('b')) height = Math.max(RESIZE_MIN_H, start.height + dy);
    if (edge.includes('l')) { width = Math.max(RESIZE_MIN_W, start.width - dx); x = start.x + start.width - width; }
    if (edge.includes('t')) { height = Math.max(RESIZE_MIN_H, start.height - dy); y = start.y + start.height - height; }
    try { win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, false); } catch {}
  });
  ipcMain.on("window-resize-end", () => { _resize = null; });
  // Same order as minimize: the solid ground is PAINTED before the window
  // moves. Otherwise the 'maximize'/'unmaximize' event (which Windows sends as
  // the animation starts) asks for it, and it lands a frame or two into the
  // animation: glass, then a dark flash mid-grow. The event handler still
  // schedules the fade back to glass (windowManager's _onStateChange).
  ipcMain.handle("maximize-window", async () => {
    if (!state.mainWindow) return;
    try { if (state._shieldMainWindowSolid) await state._shieldMainWindowSolid(); } catch {}
    if (!state.mainWindow || state.mainWindow.isDestroyed()) return;
    if (state.mainWindow.isMaximized()) state.mainWindow.unmaximize();
    else state.mainWindow.maximize();
  });
  // The ×: on Windows off the taskbar, still running in the tray
  // (windowManager.hideMainToTray, 2026-11-09); it minimized before, like –.
  ipcMain.handle("close-window", async () => {
    if (!state.mainWindow) return;
    if (process.platform === "win32") await windowManager.hideMainToTray(store);
    else state.mainWindow.hide();
  });

  ipcMain.handle("onboarding:minimize", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      state.onboardingWindow.minimize();
    }
  });
  ipcMain.handle("onboarding:maximize", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      if (state.onboardingWindow.isMaximized()) {
        state.onboardingWindow.unmaximize();
      } else {
        state.onboardingWindow.maximize();
      }
    }
  });
  ipcMain.handle("onboarding:close", () => {
    if (state.onboardingWindow && !state.onboardingWindow.isDestroyed()) {
      state.onboardingWindow.close();
    }
  });

  ipcMain.on("window-drag", (_, { dx, dy }) => {
    if (!state.mainWindow) return;
    const [x, y] = state.mainWindow.getPosition();
    state.mainWindow.setPosition(x + dx, y + dy);
  });

  let _captureWebContents = null;
  let _captureMouseListener = null;
  let _captureFnOff = null;

  ipcMain.on("shortcut-capture-begin", (event) => {
    // Unregister ALL global shortcuts so they don't consume keystrokes during capture.
    // Without this, pressing an already-assigned combo (e.g. Shift+1) gets swallowed
    // by Electron and never reaches the capture modal's keydown listener.
    const { globalShortcut } = require('electron');
    globalShortcut.unregisterAll();
    state.shortcutCaptureActive = true;
    _captureWebContents = event.sender;
    // Forward uiohook mouse events to the capture window so Chromium interception is bypassed
    _captureMouseListener = (e) => {
      if (!_captureWebContents || _captureWebContents.isDestroyed()) return;
      _captureWebContents.send('shortcut-mouse-capture', { button: e.button });
    };
    uIOhook.on('mousedown', _captureMouseListener);
    // …and the Fn (🌐) key, which no page and no uiohook sees (lib/fnKey.js).
    // Watched, and kept from the emoji picker, while a shortcut is recorded.
    try {
      const fnKey = require('../lib/fnKey');
      if (fnKey.available()) {
        if (_captureFnOff) _captureFnOff();
        _captureFnOff = fnKey.onChange(({ down }) => {
          if (!_captureWebContents || _captureWebContents.isDestroyed()) return;
          _captureWebContents.send('shortcut-fn-capture', { down });
        });
        fnKey.want('capture', true);
      }
    } catch (e) { console.warn(`[settings] Fn capture: ${e && e.message}`); }
  });

  ipcMain.on("shortcut-capture-end", () => {
    state.shortcutCaptureActive = false;
    if (_captureMouseListener) {
      uIOhook.off('mousedown', _captureMouseListener);
      _captureMouseListener = null;
    }
    if (_captureFnOff) { _captureFnOff(); _captureFnOff = null; }
    _captureWebContents = null;
    try {
      shortcuts.registerShortcut(store, clipboardAndCapture);
    } catch (e) {
      console.error("Failed to resume shortcuts:", e.message);
    }
    // After the hotkeys: when Fn was just recorded, they already want the key,
    // and its watch carries on instead of stopping and starting again.
    try { require('../lib/fnKey').want('capture', false); } catch { /* not on this platform */ }
    // globalShortcut.unregisterAll() above wiped EVERYTHING, not just the
    // main/dictation/strip-toggle shortcut re-registered above — QuickDot's
    // own preset hotkeys (Alt+1/2/3, any custom ones) live in the same
    // Electron registry and were silently left unregistered until the next
    // app restart without this.
    try {
      if (typeof state.registerQuickDotShortcuts === 'function') state.registerQuickDotShortcuts();
    } catch (e) {
      console.error("Failed to resume QuickDot shortcuts:", e.message);
    }
  });

  ipcMain.on("push-theme-to-strip", (_, { theme }) => {
    // console.log("[QuickMind] push-theme-to-strip:", theme);
    state.currentAppTheme = theme; // in-memory — always reflects overlay's live theme
    store.set("theme", theme);
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.webContents.send("strip-theme-changed", theme);
    }
    // No-op on Windows — titleBarOverlay removed for acrylic support.
  });

  // Strip changed theme — forward to overlay so both stay in sync
  ipcMain.on("strip-set-theme", (_, { theme }) => {
    state.currentAppTheme = theme;
    store.set("theme", theme);
    if (state.mainWindow && !state.mainWindow.isDestroyed()) {
      state.mainWindow.webContents.send("theme-changed", theme);
    }
    store.set('_settingsModifiedAt', Date.now());
    pushSettingsToCloud('strip-theme');
  });

  // Called when Always Show Mini Strip is toggled in settings
  ipcMain.on("set-always-show-strip", (_, { enabled }) => {
    // Persist so it survives app restarts
    store.set("stripAlwaysShow", !!enabled);

    if (enabled) {
      // Expand immediately if not already expanded
      windowManager.expandStrip(store, { screenContext: "", mode: "command" });
    } else {
      // Collapse it (not close/destroy — the window is the persistent
      // singleton now)
      windowManager.collapseStrip(store);
    }
  });

  ipcMain.on("strip-request-focus", () => {
    // Don't call app.focus({ steal: true }) — on Windows that steals focus at the OS
    // level and causes visible flicker in both the strip and the main window.
    // The strip is focusable:true so keyboard input works without forcing app foreground.
    if (state.miniStripWindow && !state.miniStripWindow.isDestroyed()) {
      state.miniStripWindow.focus();
    }
  });

  // releaseFocus is no longer needed (strip stays focusable).
  // Kept as a no-op so the renderer-side IPC call doesn't error.
  ipcMain.on("strip-release-focus", () => {});
}

module.exports = { register, resetUserSettings, collectUserSettings, applyUserSettings, USER_SETTINGS_DEFAULTS, glassTintFor };

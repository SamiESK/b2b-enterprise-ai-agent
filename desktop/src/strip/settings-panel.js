/* ══ STRIP SETTINGS PANEL ══ */
import { CFG, applySettings, applyOpacity } from './state.js';
import { adjustHeight, _closeAllPanels, _anyPanelOpen, _syncMinimizeBtn, clearFadeTimer } from './fade.js';

const settingsPanel = document.getElementById('settingsPanel');
const gearBtn       = document.getElementById('gearBtn');

function _updateSliderFill(slider) {
  const min = +slider.min;
  const max = +slider.max;
  const pct = ((+slider.value - min) / (max - min)) * 100;
  slider.style.background = `linear-gradient(to right, #2563EB 0%, #2563EB ${pct}%, rgba(255,255,255,0.75) ${pct}%, rgba(255,255,255,0.75) 100%)`;
}

export function openSettings() {
  _closeAllPanels(); // mutual exclusion — closes history / viewer if open

  document.getElementById('setAutoDismiss').checked      = CFG.autoDismiss;
  document.getElementById('setAutoReplace').checked      = CFG.autoReplace;
  document.getElementById('setAutoCopy').checked         = CFG.autoCopy;
  { const v = document.getElementById('setAiVoiceMode'); if (v) v.checked = !!CFG.aiVoiceMode; }
  document.getElementById('setDismissDelay').value       = CFG.dismissDelay;
  document.getElementById('dismissDelayVal').textContent = CFG.dismissDelay + 's';
  const descEl = document.getElementById('dismissDelayDesc');
  if (descEl) descEl.textContent = `Hide after ${CFG.dismissDelay} seconds`;
  _updateSliderFill(document.getElementById('setDismissDelay'));
  document.getElementById('timerRow').style.opacity      = CFG.autoDismiss ? '1' : '0.35';
  document.getElementById('timerRow').style.pointerEvents = CFG.autoDismiss ? '' : 'none';
  document.getElementById('setStripHotkey').value        = CFG.stripHotkey || '';
  const modelEl = document.getElementById('setPreferredModel');
  if (modelEl) modelEl.value = CFG.preferredModel || 'auto';

  // Load Magic Dot + Start at login from main settings
  try {
    window.stripAPI.getSettings().then(s => {
      document.getElementById('setMagicDot').checked      = s.magicDotEnabled === true;
      // `launchAtLogin` is the key main reads and writes (ipc/settings.js,
      // lib/loginItem.js). This panel used `startAtLogin`, which nothing knows,
      // so the toggle always read off and never changed anything.
      document.getElementById('setStartAtLogin').checked  = s.launchAtLogin === true;
      _paintMagicDotLock(s.companyPolicy);
    }).catch(() => {});
  } catch {}

  settingsPanel.classList.add('open');
  gearBtn.classList.add('active');
  clearFadeTimer();
  _syncMinimizeBtn();
  adjustHeight();
}

export function closeSettings() {
  settingsPanel.classList.remove('open');
  gearBtn.classList.remove('active');
  _syncMinimizeBtn();
  adjustHeight();
}

gearBtn.addEventListener('click', () => {
  if (settingsPanel.classList.contains('open')) closeSettings();
  else openSettings();
});

document.getElementById('settingsBackBtn').addEventListener('click', closeSettings);

// ── Auto saved toast ──────────────────────────────────────────────────────────
let _autoSavedTimer = null;
function showAutoSaved() {
  const el = document.getElementById('settingsAutoSaved');
  if (!el) return;
  el.classList.add('show');
  clearTimeout(_autoSavedTimer);
  _autoSavedTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

// ── Auto-save: persist strip settings immediately on any change ───────────────
let _stripSaveDebounce = null;
function autoSaveStripSettings() {
  clearTimeout(_stripSaveDebounce);
  _stripSaveDebounce = setTimeout(() => {
    CFG.autoDismiss    = document.getElementById('setAutoDismiss').checked;
    CFG.autoReplace    = document.getElementById('setAutoReplace').checked;
    CFG.autoCopy       = document.getElementById('setAutoCopy').checked;
    { const v = document.getElementById('setAiVoiceMode'); if (v) CFG.aiVoiceMode = v.checked; }
    CFG.dismissDelay   = parseInt(document.getElementById('setDismissDelay').value, 10);
    CFG.stripHotkey    = document.getElementById('setStripHotkey').value.trim();
    const modelEl = document.getElementById('setPreferredModel');
    if (modelEl) CFG.preferredModel = modelEl.value;
    try { window.stripAPI.saveStripSettings(CFG); } catch {}
    showAutoSaved();
  }, 300);
}

document.getElementById('setDismissDelay').addEventListener('input', e => {
  document.getElementById('dismissDelayVal').textContent = e.target.value + 's';
  const descEl = document.getElementById('dismissDelayDesc');
  if (descEl) descEl.textContent = `Hide after ${e.target.value} seconds`;
  _updateSliderFill(e.target);
  autoSaveStripSettings();
});


// ── NO STRIP-SIZE SLIDER HERE ───────────────────────────────────────────────
// It used to live in this panel, on the reasoning that this was the better
// place for it: the thing being resized is the window the slider sits in. That
// is exactly what makes it the WORSE place. The row travels as the panel grows,
// so the thumb slides out from under the cursor holding it — at 140% this row
// is somewhere it is not at 80%. No amount of smoothing fixes a target that
// moves while you aim at it, and every remaining complaint about this control
// was a symptom of that.
//
// It lives in Settings → Assistant → Strip size (src/overlay/settings.js),
// where it resizes a DIFFERENT window and holds still while it does.

document.getElementById('setPreferredModel')?.addEventListener('change', () => autoSaveStripSettings());

document.getElementById('setAutoDismiss').addEventListener('change', e => {
  const on = e.target.checked;
  document.getElementById('timerRow').style.opacity      = on ? '1' : '0.35';
  document.getElementById('timerRow').style.pointerEvents = on ? '' : 'none';
  autoSaveStripSettings();
});

document.getElementById('setAutoReplace').addEventListener('change', () => autoSaveStripSettings());
document.getElementById('setAutoCopy').addEventListener('change', () => autoSaveStripSettings());
document.getElementById('setAiVoiceMode')?.addEventListener('change', () => autoSaveStripSettings());
document.getElementById('setStripHotkey').addEventListener('change', () => autoSaveStripSettings());

// Magic Dot toggle — saves directly to main settings (not strip settings)
document.getElementById('setMagicDot').addEventListener('change', async () => {
  const enabled = document.getElementById('setMagicDot').checked;
  try { await window.stripAPI.saveSettings({ magicDotEnabled: enabled }); } catch {}
  showAutoSaved();
});

// Start at login toggle — saves to main settings
document.getElementById('setStartAtLogin').addEventListener('change', async () => {
  const enabled = document.getElementById('setStartAtLogin').checked;
  try { await window.stripAPI.saveSettings({ launchAtLogin: enabled }); } catch {}
  showAutoSaved();
});

// Live sync Magic Dot toggle from main app
try {
  window.stripAPI.onMagicDotChanged((enabled) => {
    const el = document.getElementById('setMagicDot');
    if (el) el.checked = enabled;
  });
} catch {}

// A company's app whose admins locked MagicDot (lib/companyPolicy.js, ADR
// 0037 addendum 2026-11-06): the switch shows what it is and cannot change,
// and its line says who set it. QuickMind's own app: untouched.
function _paintMagicDotLock(snap) {
  const el = document.getElementById('setMagicDot');
  if (!el) return;
  const locked = !!(snap && snap.active && snap.magicDot && snap.magicDot.locked);
  if (snap && snap.active && snap.magicDot) el.checked = !!snap.magicDot.on;
  el.disabled = locked;
  const label = el.closest('.setting-row')?.querySelector('.setting-row-label small');
  if (label) {
    if (!label.dataset.plain) label.dataset.plain = label.textContent;
    label.textContent = locked ? 'Set by your admin' : label.dataset.plain;
  }
  const tog = el.closest('.tog');
  if (tog) tog.style.opacity = locked ? '0.5' : '';
}
try {
  window.stripAPI.companyPolicyGet?.().then(_paintMagicDotLock).catch(() => {});
  window.stripAPI.onCompanyPolicyChanged?.(_paintMagicDotLock);
} catch {}

// Global Escape key — closes any open panel
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;

  const viewerOpen = document.getElementById('historyViewerPanel')?.classList.contains('open');
  if (viewerOpen) {
    // closeHistoryViewer is exposed on window from history.js
    if (typeof window._qm_closeHistoryViewer === 'function') window._qm_closeHistoryViewer();
    e.preventDefault();
    return;
  }

  if (_anyPanelOpen()) {
    _closeAllPanels();
    e.preventDefault();
  }
});

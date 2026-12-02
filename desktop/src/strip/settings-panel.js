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
  _closeAllPanels();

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

  try {
    window.stripAPI.getSettings().then(s => {
      document.getElementById('setMagicDot').checked      = s.magicDotEnabled === true;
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

let _autoSavedTimer = null;
function showAutoSaved() {
  const el = document.getElementById('settingsAutoSaved');
  if (!el) return;
  el.classList.add('show');
  clearTimeout(_autoSavedTimer);
  _autoSavedTimer = setTimeout(() => el.classList.remove('show'), 1800);
}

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

document.getElementById('setMagicDot').addEventListener('change', async () => {
  const enabled = document.getElementById('setMagicDot').checked;
  try { await window.stripAPI.saveSettings({ magicDotEnabled: enabled }); } catch {}
  showAutoSaved();
});

document.getElementById('setStartAtLogin').addEventListener('change', async () => {
  const enabled = document.getElementById('setStartAtLogin').checked;
  try { await window.stripAPI.saveSettings({ launchAtLogin: enabled }); } catch {}
  showAutoSaved();
});

try {
  window.stripAPI.onMagicDotChanged((enabled) => {
    const el = document.getElementById('setMagicDot');
    if (el) el.checked = enabled;
  });
} catch {}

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

document.addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;

  const viewerOpen = document.getElementById('historyViewerPanel')?.classList.contains('open');
  if (viewerOpen) {
    if (typeof window._qm_closeHistoryViewer === 'function') window._qm_closeHistoryViewer();
    e.preventDefault();
    return;
  }

  if (_anyPanelOpen()) {
    _closeAllPanels();
    e.preventDefault();
  }
});

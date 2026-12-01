/* ══ MINI STRIP SETTINGS ══ */
import { State } from './state.js';
import { $, showOk } from './utils.js';

const MS_KEY = 'qm_strip_settings';
export const MS_DEFAULTS = {
  autoDismiss: true, dismissDelay: 5,
  autoReplace: false, autoCopy: false,
  alwaysShow: true,
  opacity: 96,
  size: 'comfortable',
  position: 'bottom-center',
};

let _msCached = null;

async function msLoadAsync() {
  try {
    const s = await window.electronAPI.getStripSettings();
    _msCached = { ...MS_DEFAULTS, ...s };
  } catch {
    _msCached = { ...MS_DEFAULTS };
  }
  return _msCached;
}

export function msLoad() {
  return _msCached || { ...MS_DEFAULTS };
}

export async function msSave(cfg) {
  try { await window.electronAPI.saveStripSettings(cfg); _msCached = cfg; } catch {}
}

function msUpdateDismissUI() {
  const alwaysOn = $('msToggleAlwaysShow').classList.contains('on');
  const dismissOn = $('msToggleAutoDismiss').classList.contains('on');

  const dismissRowEl = $('msToggleAutoDismiss').closest('.toggle-row');
  if (dismissRowEl) {
    dismissRowEl.style.opacity = alwaysOn ? '0.38' : '1';
    dismissRowEl.style.pointerEvents = alwaysOn ? 'none' : '';
  }

  const timerLocked = alwaysOn || !dismissOn;
  $('msTimerRow').style.opacity = timerLocked ? '0.38' : '1';
  $('msTimerRow').style.pointerEvents = timerLocked ? 'none' : '';
}

export async function msRenderTab() {
  try {
    const fresh = await window.electronAPI.getStripSettings();
    _msCached = { ...MS_DEFAULTS, ...fresh };
  } catch {}
  const cfg = msLoad();

  $('msToggleAutoDismiss').classList.toggle('on', cfg.autoDismiss);
  $('msToggleAutoReplace').classList.toggle('on', cfg.autoReplace);
  $('msToggleAutoCopy').classList.toggle('on', cfg.autoCopy);
  $('msToggleAlwaysShow').classList.toggle('on', cfg.alwaysShow);

  msUpdateDismissUI();

  $('msDismissDelay').value = cfg.dismissDelay;
  $('msDismissDelayVal').textContent = cfg.dismissDelay + 's';

  document.querySelectorAll('.ms-size-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.size === (cfg.size || 'comfortable'));
  });
}

// Live slider feedback
$('msDismissDelay').addEventListener('input', e => {
  $('msDismissDelayVal').textContent = e.target.value + 's';
});

// Size picker
document.querySelectorAll('.ms-size-btn').forEach(b => {
  b.addEventListener('click', () => {
    document.querySelectorAll('.ms-size-btn').forEach(x => x.classList.remove('active'));
    b.classList.add('active');
  });
});

// Mini strip toggles
['msToggleAutoDismiss', 'msToggleAutoReplace', 'msToggleAutoCopy', 'msToggleAlwaysShow'].forEach(id => {
  $(id).addEventListener('click', e => {
    e.stopPropagation();
    $(id).classList.toggle('on');
    msUpdateDismissUI();
  });
});

// Save
$('saveMiniStripBtn').addEventListener('click', async () => {
  const cfg = msLoad();
  cfg.autoDismiss = $('msToggleAutoDismiss').classList.contains('on');
  cfg.autoReplace = $('msToggleAutoReplace').classList.contains('on');
  cfg.autoCopy = $('msToggleAutoCopy').classList.contains('on');
  cfg.alwaysShow = $('msToggleAlwaysShow').classList.contains('on');
  cfg.dismissDelay = parseInt($('msDismissDelay').value, 10);
  cfg.size = document.querySelector('.ms-size-btn.active')?.dataset.size || 'comfortable';
  cfg.position = 'bottom-center';  // position picker removed — strip is always bottom-center
  await msSave(cfg);
  // saveStripSettings (above) already opens/closes the strip when alwaysShow
  // actually changes. Don't also call setAlwaysShowStrip — it unconditionally
  // re-shows the strip on every save, popping it open after any settings edit.
  showOk('Assistant settings saved');
});

// Global toggle handler for NON-mini-strip toggles only
document.querySelectorAll('.toggle').forEach(t => {
  if (['msToggleAutoDismiss', 'msToggleAutoReplace', 'msToggleAutoCopy', 'msToggleAlwaysShow', 'toggleFloatingBtn', 'toggleMagicDot'].includes(t.id)) return;
  t.addEventListener('click', () => {
    t.classList.toggle('on');
  });
});

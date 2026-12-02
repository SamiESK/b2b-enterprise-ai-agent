import { $ } from './utils.js';

const api = () => window.electronAPI || {};
let _snap = null;

const ROWS = {
  screenContext: { row: 'qmRowScreenContext', toggle: 'qmToggleScreenContext', lock: 'qmLockScreenContext' },
  magicDot:      { row: null,                 toggle: 'qmToggleMagicDot',      lock: 'qmLockMagicDot' },
  runningApps:   { row: 'qmRowRunningApps',   toggle: 'qmToggleRunningApps',   lock: 'qmLockRunningApps' },
};

function paintOne(key, state) {
  const ids = ROWS[key];
  const t = $(ids.toggle);
  if (!t || !state) return;
  t.classList.toggle('is-on', !!state.on);
  t.setAttribute('aria-checked', state.on ? 'true' : 'false');
  t.disabled = !!state.locked;
  const lock = $(ids.lock);
  if (lock) lock.hidden = !state.locked;
}

export function paintCompanyPolicy(snap) {
  _snap = snap || null;
  const active = !!(snap && snap.active);
  for (const ids of Object.values(ROWS)) {
    if (ids.row) { const r = $(ids.row); if (r) r.hidden = !active; }
    if (!active) { const l = $(ids.lock); if (l) l.hidden = true; }
  }
  if (!active) {
    const t = $(ROWS.magicDot.toggle);
    if (t) t.disabled = false;
    return;
  }
  for (const key of Object.keys(ROWS)) paintOne(key, snap[key]);
}

async function refresh() {
  try { paintCompanyPolicy(await api().companyPolicyGet?.()); } catch {}
}

async function flip(key) {
  const t = $(ROWS[key].toggle);
  if (!t || t.disabled || !(_snap && _snap.active)) return;
  const want = !t.classList.contains('is-on');
  t.classList.toggle('is-on', want);
  t.setAttribute('aria-checked', want ? 'true' : 'false');
  let r = null;
  try { r = await api().companyPolicySetMine?.(key, want); } catch {}
  if (!r || !r.ok) refresh();
}

let _wired = false;
function wire() {
  if (_wired) return;
  _wired = true;
  $(ROWS.screenContext.toggle)?.addEventListener('click', () => flip('screenContext'));
  $(ROWS.runningApps.toggle)?.addEventListener('click', () => flip('runningApps'));
  try { api().onCompanyPolicyChanged?.((snap) => paintCompanyPolicy(snap)); } catch {}
  try { api().onScreenContextChanged?.(() => { refresh(); }); } catch {}
}

export function loadCompanySettings() {
  wire();
  return refresh();
}

if (typeof document !== 'undefined') {
  const go = () => { loadCompanySettings().catch(() => {}); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
  else go();
}

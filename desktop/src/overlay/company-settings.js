/* ══ SETTINGS: THE SWITCHES A COMPANY'S ADMINS CAN SET ══
 * (a company's app only — lib/companyPolicy.js, ADR 0037 addendum 2026-11-06)
 *
 * Screen context, Quick Dot (MagicDot in a company's app) and the open apps
 * and tabs in the + menu. Each shows what this person gets; one an admin
 * locked is shown, cannot be flipped, and says "Set by your admin".
 * QuickMind's own app: the two extra rows stay hidden and the Quick Dot row
 * works as it always has.
 */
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

/** Draw the three switches from main's snapshot ({ active, screenContext, magicDot, runningApps }). */
export function paintCompanyPolicy(snap) {
  _snap = snap || null;
  const active = !!(snap && snap.active);
  for (const ids of Object.values(ROWS)) {
    if (ids.row) { const r = $(ids.row); if (r) r.hidden = !active; }
    if (!active) { const l = $(ids.lock); if (l) l.hidden = true; }
  }
  if (!active) {
    // QuickMind's own app: the Quick Dot switch is never disabled by this.
    const t = $(ROWS.magicDot.toggle);
    if (t) t.disabled = false;
    return;
  }
  for (const key of Object.keys(ROWS)) paintOne(key, snap[key]);
}

async function refresh() {
  try { paintCompanyPolicy(await api().companyPolicyGet?.()); } catch {}
}

// The person's own flip. Main refuses a locked switch and answers with what it
// stays at; the change event repaints either way.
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
  // The chip and the menu bar flip screen context too.
  try { api().onScreenContextChanged?.(() => { refresh(); }); } catch {}
}

/** Called when Settings loads; safe to call again. */
export function loadCompanySettings() {
  wire();
  return refresh();
}

if (typeof document !== 'undefined') {
  const go = () => { loadCompanySettings().catch(() => {}); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go, { once: true });
  else go();
}

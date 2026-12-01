/* ══ INIT ══ */
import { applyTheme } from './theme.js';
import { State } from './state.js';
import { updateHome } from './home.js';

async function init() {
  applyTheme();
  try {
    window.electronAPI.onThemeChanged(() => applyTheme());
  } catch (e) { console.warn('[init] onThemeChanged register failed:', e); }

  try {
    const s = await window.electronAPI.getSettings();
    State.userName = s.userName || '';
    State.vadSilenceMs = s.vadSilenceMs || State.vadSilenceMs;
    State.vadMaxSeconds = s.vadMaxSeconds || State.vadMaxSeconds;
  } catch (e) { console.warn('[init] getSettings failed:', e); }

  try {
    const ud = await window.electronAPI.loadUserData();
    if (ud._stats) localStorage.setItem('qm_stats', JSON.stringify(ud._stats));
    if (ud._favs)  localStorage.setItem('qm_favs', JSON.stringify(ud._favs));
    if (ud._activeConvId) localStorage.setItem('qm_active_conv_id', ud._activeConvId);
  } catch (e) { console.warn('[init] loadUserData failed:', e); }

  // Set platform data attribute for CSS
  if (navigator.platform.startsWith('Win')) {
    document.documentElement.setAttribute('data-platform', 'win32');
  }

  updateHome();
  setTimeout(updateHome, 600);
}

init();

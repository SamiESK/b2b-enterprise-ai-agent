/* ══ STRIP THEME — dark only ══ */
import { CFG, applyOpacity } from './state.js';

export function applyStripTheme() {
  document.documentElement.setAttribute('data-theme', 'dark');
  applyOpacity(CFG.opacity);
}

export async function loadThemeFromStore() {
  applyStripTheme();
}

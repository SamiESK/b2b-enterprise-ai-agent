/* ══ SIDEBAR COUNTS ══
 * The number beside a page in the sidebar (on hover, and on the open page).
 * Chats and Tasks had one; Dictionary, Snippets, Meetings and Rules have one
 * too. Each page keeps its own count current as it changes; Home's first
 * render fills Chats, Dictionary and Snippets, and Tasks' first poll fills
 * Tasks. This fills Meetings and Rules at start, before either page is opened.
 */
import { $ } from './utils.js';

/** One rule for every count: the number, or nothing at all for none. */
export function setNavCount(id, n) {
  const el = $(id);
  if (el) el.textContent = n > 0 ? String(n) : '';
}

/** The rules the Rules page lists: an entry needs a name and instructions (style.js _loadRules). */
export function countRules(rules) {
  return Array.isArray(rules) ? rules.filter((r) => r && r.name && r.instructions).length : 0;
}

export async function refreshRulesCount() {
  try {
    const s = await window.electronAPI.getSettings();
    setNavCount('navCountRules', countRules(s && s.writingRules));
  } catch { /* the count waits for the next change */ }
}

export async function refreshMeetingsCount() {
  try {
    const n = await window.electronAPI.meetingGetCount();
    // null is "not known" (offline, or a server that does not count yet), not none.
    if (typeof n === 'number') setNavCount('navCountMeetings', n);
  } catch { /* the Meetings page sets it when it loads */ }
}

refreshMeetingsCount();
refreshRulesCount();
try {
  // Saved anywhere: the Rules page, the Memory map, a chat's rule card, the
  // strip (ipc/settings.js). Restored with the account's settings at sign-in.
  window.electronAPI.onWritingRulesChanged(() => refreshRulesCount());
  window.electronAPI.onSettingsUpdated(() => refreshRulesCount());
} catch { /* no bridge: the counts stay as they are */ }

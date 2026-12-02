import { $ } from './utils.js';

export function setNavCount(id, n) {
  const el = $(id);
  if (el) el.textContent = n > 0 ? String(n) : '';
}

export function countRules(rules) {
  return Array.isArray(rules) ? rules.filter((r) => r && r.name && r.instructions).length : 0;
}

export async function refreshRulesCount() {
  try {
    const s = await window.electronAPI.getSettings();
    setNavCount('navCountRules', countRules(s && s.writingRules));
  } catch { }
}

export async function refreshMeetingsCount() {
  try {
    const n = await window.electronAPI.meetingGetCount();
    if (typeof n === 'number') setNavCount('navCountMeetings', n);
  } catch { }
}

refreshMeetingsCount();
refreshRulesCount();
try {
  window.electronAPI.onWritingRulesChanged(() => refreshRulesCount());
  window.electronAPI.onSettingsUpdated(() => refreshRulesCount());
} catch { }

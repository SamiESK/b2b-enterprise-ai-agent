/* ══ THEME — dark only ══ */
import { qmConfirm } from './dialog.js';
import { State } from './state.js';
import { $ } from './utils.js';

/* ══ PLATFORM ══ */
try { document.documentElement.setAttribute('data-platform', window.electronAPI.platform); } catch {}

export function applyTheme() {
  State.currentTheme = 'dark';
  document.documentElement.setAttribute('data-theme', 'dark');
  localStorage.setItem('qm_theme', 'dark');
  try { window.electronAPI.pushThemeToStrip('dark'); } catch {}
}

/* ══ PROFILE DROPDOWN ══ */
(async () => {
  try {
    const user = await window.electronAPI.getAuthUser();
    if (user) {
      const initials = (user.name || user.email || '?')
        .split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
      try { $('profileAvatarSmall')  && ($('profileAvatarSmall').textContent = initials); } catch {}
      try { $('profileAvatarLg')     && ($('profileAvatarLg').textContent = initials); } catch {}
      try { $('profileName')         && ($('profileName').textContent = user.name || user.email || '—'); } catch {}
      try { $('profileEmail')        && ($('profileEmail').textContent = user.email || ''); } catch {}
    }
  } catch {}
})();

// Profile dropdown removed — these are safe no-ops if elements don't exist
try { $('profileBtn')?.addEventListener('click', (e) => { e.stopPropagation(); $('profileDropdown')?.classList.toggle('open'); }); } catch {}
try { document.addEventListener('click', (e) => { $('profileDropdown')?.classList.remove('open'); }); } catch {}
try {
  $('logoutBtn')?.addEventListener('click', async () => {
    // Warn if a meeting is recording — logging out stops and discards it.
    try {
      if (await window.electronAPI.meetingIsRecording()) {
        const proceed = await qmConfirm({
          title: 'Stop and discard this recording?',
          body: 'You’re currently recording a meeting. Logging out will stop and discard it. Continue?',
          confirmText: 'Stop & log out',
          icon: 'logout',
        });
        if (!proceed) return;
      }
    } catch {}
    await window.electronAPI.authLogout();
  });
} catch {}

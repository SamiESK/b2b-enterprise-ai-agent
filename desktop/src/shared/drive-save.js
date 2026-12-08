import { cardButton, setButton } from './action-cards.js';

export const DRIVE_ICON = '<svg width="13" height="13" viewBox="0 0 87.3 78" aria-hidden="true"><path d="m6.6 66.85 3.85 6.65c.8 1.4 1.95 2.5 3.3 3.3l13.75-23.8h-27.5c0 1.55.4 3.1 1.2 4.5z" fill="#0066da"/><path d="m43.65 25-13.75-23.8c-1.35.8-2.5 1.9-3.3 3.3l-25.4 44a9.06 9.06 0 0 0 -1.2 4.5h27.5z" fill="#00ac47"/><path d="m73.55 76.8c1.35-.8 2.5-1.9 3.3-3.3l1.6-2.75 7.65-13.25c.8-1.4 1.2-2.95 1.2-4.5h-27.502l5.852 11.5z" fill="#ea4335"/><path d="m43.65 25 13.75-23.8c-1.35-.8-2.9-1.2-4.5-1.2h-18.5c-1.6 0-3.15.45-4.5 1.2z" fill="#00832d"/><path d="m59.8 53h-32.3l-13.75 23.8c1.35.8 2.9 1.2 4.5 1.2h50.8c1.6 0 3.15-.45 4.5-1.2z" fill="#2684fc"/><path d="m73.4 26.5-12.7-22c-.8-1.4-1.95-2.5-3.3-3.3l-13.75 23.8 16.15 28h27.45c0-1.55-.4-3.1-1.2-4.5z" fill="#ffba00"/></svg>';
const CHECK_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>';

export const BYTES_IN_REQUEST_MAX = 24 * 1024 * 1024;

export function drivePayload(f) {
  if (!f) return null;
  const spec = f.spec && typeof f.spec === 'object' ? f.spec : null;
  if (f.base64 && (!spec || f.base64.length <= BYTES_IN_REQUEST_MAX)) {
    return { filename: f.filename || (spec && spec.filename) || 'QuickMind file', mime: f.mime || '', base64: f.base64 };
  }
  if (spec) return { spec };
  return null;
}

export function driveErrorText(r) {
  const code = r && r.code;
  if (code === 'google_not_connected') return 'Connect Google in Settings → Connect to save to Drive';
  if (code === 'google_reconnect') return 'Google needs one more permission to save files — click Reconnect Google';
  if (code === 'drive_api_disabled') return 'Saving to Drive isn’t switched on yet — the Google Drive API is disabled for QuickMind';
  return 'Couldn’t save to Drive' + (r && r.error ? ': ' + r.error : '');
}

export function addDriveButton(card, api, onError) {
  const slot = card && card.querySelector('.qmac-cact');
  if (!slot || !api || typeof api.saveToDrive !== 'function') return null;
  const btn = cardButton({ label: 'Save to Drive', icon: DRIVE_ICON });
  btn.dataset.driveSave = '1';
  slot.appendChild(btn);
  btn.addEventListener('click', async () => {
    if (btn.dataset.driveLink) { try { api.openExternalUrl(btn.dataset.driveLink); } catch {} return; }
    if (btn.dataset.driveReconnect) {
      try { await api.connectIntegration('google'); } catch {}
      delete btn.dataset.driveReconnect;
      setTimeout(() => setButton(btn, { label: 'Save to Drive', icon: DRIVE_ICON }), 1500);
      return;
    }
    const payload = drivePayload(card._driveFile);
    if (!payload) return;
    btn.disabled = true; btn.textContent = 'Saving…';
    let r = null;
    try { r = await api.saveToDrive(payload); } catch (e) { r = { error: e && e.message }; }
    btn.disabled = false;
    if (r && r.ok) {
      if (r.link) btn.dataset.driveLink = r.link;
      setButton(btn, { label: 'Open in Drive', icon: CHECK_ICON, variant: 'done' });
      if (r.note) { try { onError && onError(String(r.note)); } catch {} }
    } else if (r && (r.code === 'google_reconnect' || r.code === 'google_not_connected') && typeof api.connectIntegration === 'function') {
      btn.dataset.driveReconnect = '1';
      setButton(btn, { label: r.code === 'google_reconnect' ? 'Reconnect Google' : 'Connect Google', icon: DRIVE_ICON });
      try { onError && onError(driveErrorText(r)); } catch {}
    } else {
      setButton(btn, { label: 'Save to Drive', icon: DRIVE_ICON });
      try { onError && onError(driveErrorText(r)); } catch {}
    }
  });
  return btn;
}

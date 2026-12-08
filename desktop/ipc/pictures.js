'use strict';

const SHOWN_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function register({ ipcMain, api, clipboard, nativeImage }) {
  ipcMain.handle('picture:fetch', async (_e, id) => {
    if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, gone: true };
    const f = await api.getGeneratedFile(id);
    if (!f || !f.ok) return { ok: false, gone: !!(f && f.gone) };
    if (!SHOWN_TYPES.has(f.mime)) return { ok: false, gone: false };
    return { ok: true, id, name: f.filename, mime: f.mime, base64: f.base64 };
  });

  ipcMain.handle('picture:copy', (_e, base64) => {
    try {
      const img = nativeImage.createFromBuffer(Buffer.from(String(base64 || ''), 'base64'));
      if (!img || img.isEmpty()) return { ok: false };
      clipboard.writeImage(img);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
}

function tracker() {
  const list = [];
  return {
    list,
    add(picture) {
      if (!picture || typeof picture.id !== 'string' || !picture.id) return false;
      if (list.some((p) => p.id === picture.id)) return false;
      list.push(picture);
      return true;
    },
    attach(answer, ...conversations) {
      if (!list.length) return;
      for (const arr of conversations) {
        const last = Array.isArray(arr) ? arr[arr.length - 1] : null;
        if (last && last.role === 'assistant' && last.content === answer) last.pictures = list.slice();
      }
    },
  };
}

module.exports = { register, tracker, SHOWN_TYPES };

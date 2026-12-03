export const MAX_ATTACHMENTS = 5;

function _hash(str) {
  let h = 5381;
  const step = Math.max(1, Math.floor(str.length / 8192));
  for (let i = 0; i < str.length; i += step) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export function attachmentKey(a) {
  if (!a || typeof a !== 'object') return '';
  if (a.path) return `path:${String(a.path).replace(/\\/g, '/').toLowerCase()}`;
  const body = typeof a.base64 === 'string' && a.base64 ? a.base64 : (typeof a.content === 'string' ? a.content : '');
  return `${a.type || 'file'}:${body.length}:${_hash(body)}`;
}

export function createAttachmentList({ max = MAX_ATTACHMENTS, onChange } = {}) {
  let items = [];
  const changed = () => { if (typeof onChange === 'function') { try { onChange(items.slice()); } catch {} } };
  return {
    add(item) {
      if (!item || typeof item !== 'object') return { ok: false, reason: 'empty' };
      const key = attachmentKey(item);
      if (items.some((i) => i._key === key)) return { ok: false, reason: 'duplicate' };
      if (items.length >= max) return { ok: false, reason: 'limit' };
      items = [...items, { ...item, _key: key }];
      changed();
      return { ok: true, key };
    },
    remove(key) {
      const before = items.length;
      items = items.filter((i) => i._key !== key);
      if (items.length !== before) changed();
      return items.length !== before;
    },
    clear() {
      if (!items.length) return;
      items = [];
      changed();
    },
    items() { return items.slice(); },
    count() { return items.length; },
  };
}

export function forSending(items) {
  return (Array.isArray(items) ? items : []).map(({ _key, path, ...rest }) => rest);
}

export function refusalMessage(reason, name = 'This file') {
  if (reason === 'limit') return `You can attach up to ${MAX_ATTACHMENTS} files`;
  if (reason === 'duplicate') return `${name} is already attached`;
  return `Couldn't attach ${name}`;
}

export function readErrorMessage(err, name = 'the file') {
  const raw = String((err && err.message) || err || '')
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  if (/^Access denied/i.test(raw)) return `Couldn't attach ${name}: the app is not allowed to read that folder.`;
  if (/^File too large/i.test(raw)) return `Couldn't attach ${name}: ${raw.replace(/:\s*[^:]*$/, '')}.`;
  if (/^File not found/i.test(raw)) return `Couldn't attach ${name}: the file was not found.`;
  if (/^Couldn't read this PDF/i.test(raw)) return raw;
  return `Couldn't attach ${name}: the file could not be read.`;
}

export function chipsFor(items) {
  return (Array.isArray(items) ? items : []).map((a) => {
    const imageData = a.type === 'image' && a.base64 ? `data:${a.mimeType || 'image/jpeg'};base64,${a.base64}` : null;
    return { key: a._key, label: a.name || 'File', icon: imageData, imageData };
  });
}

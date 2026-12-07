'use strict';

const MAX_NAME = 120;

function _meta(kept, src) {
  return {
    id: kept.id,
    name: String(kept.name || 'picture.png').slice(0, MAX_NAME),
    mime: kept.mime,
    size: kept.size,
    kind: typeof src.kind === 'string' && src.kind ? src.kind.slice(0, 40) : 'chart',
    ...(typeof src.alt === 'string' && src.alt ? { alt: src.alt.slice(0, 300) } : {}),
  };
}

async function send(list, { userId, write, keep } = {}) {
  const _keep = keep || require('./generatedFiles').keepPicture;
  const shown = [];
  for (const src of Array.isArray(list) ? list : []) {
    if (!src || !Buffer.isBuffer(src.buffer) || !src.buffer.length) continue;
    const kept = await _keep(userId, { name: src.name, mime: src.mime || 'image/png', buffer: src.buffer });
    if (!kept || !kept.id) continue;
    const picture = _meta(kept, src);
    write({ type: 'picture', picture });
    shown.push(picture);
  }
  return shown;
}

function forHistory(value) {
  const out = [];
  for (const p of Array.isArray(value) ? value : []) {
    if (!p || typeof p.id !== 'string' || !p.id) continue;
    out.push({
      id: p.id,
      name: String(p.name || 'picture.png').slice(0, MAX_NAME),
      mime: String(p.mime || 'image/png'),
      size: Number.isFinite(p.size) ? p.size : 0,
      kind: String(p.kind || 'chart'),
      ...(typeof p.alt === 'string' && p.alt ? { alt: p.alt } : {}),
    });
  }
  return out;
}

module.exports = { send, forHistory };

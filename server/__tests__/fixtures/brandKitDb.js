'use strict';

function brandKitDb() {
  const rows = new Map();
  const audits = [];
  const shown = (r) => (r ? { ...r, logo_bytes: r.logo ? r.logo.length : null } : r);
  async function query(sql, p = []) {
    const insert = sql.match(/INSERT INTO company_brand_kits \(company_id, updated_by, ([^)]+)\)/);
    if (insert) {
      const cols = insert[1].split(',').map((c) => c.trim());
      const before = rows.get(p[0]) || { company_id: p[0], enabled: true, logo_every_slide: false };
      const next = { ...before, updated_by: p[1], updated_at: new Date('2026-12-07T10:00:00Z') };
      cols.forEach((c, i) => { next[c] = p[i + 2]; });
      rows.set(p[0], next);
      return { rows: [shown(next)], rowCount: 1 };
    }
    if (/FROM company_brand_kits WHERE company_id = \$1 AND enabled/.test(sql)) {
      const r = rows.get(p[0]);
      return { rows: r && r.enabled ? [r] : [] };
    }
    if (/^SELECT .* FROM company_brand_kits WHERE company_id = \$1$/s.test(sql)) {
      const r = rows.get(p[0]);
      return { rows: r ? [shown(r)] : [] };
    }
    if (/^DELETE FROM company_brand_kits WHERE company_id = \$1$/.test(sql)) {
      return { rows: [], rowCount: rows.delete(p[0]) ? 1 : 0 };
    }
    if (/INSERT INTO company_audit/.test(sql)) {
      audits.push({ companyId: p[0], sub: p[1], action: p[2], summary: p[3], meta: JSON.parse(p[4]) });
      return { rows: [] };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  }
  return { rows, audits, query };
}

function png(w, h, rgb = [26, 79, 139]) {
  const zlib = require('zlib');
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = ~0; for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'latin1'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ih = Buffer.alloc(13); ih.writeUInt32BE(w, 0); ih.writeUInt32BE(h, 4); ih[8] = 8; ih[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(rgb, y * (1 + w * 3) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function jpeg(w, h) {
  const data = Buffer.alloc(w * h * 4, 255);
  for (let i = 0; i < data.length; i += 4) { data[i] = 184; data[i + 1] = 69; data[i + 2] = 31; }
  return require('jpeg-js').encode({ data, width: w, height: h }, 90).data;
}

module.exports = { brandKitDb, png, jpeg };

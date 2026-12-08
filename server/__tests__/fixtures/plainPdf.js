'use strict';

const zlib = require('zlib');

const bytes = (x) => (Buffer.isBuffer(x) ? x : Buffer.from(x, 'latin1'));

function pdfFile(objects, { trailer = '/Root 1 0 R', head = '%PDF-1.7\n', prev = null } = {}) {
  let out = bytes(head);
  const offsets = [];
  for (const body of objects) {
    offsets.push(out.length);
    out = Buffer.concat([out, bytes(body), bytes('\n')]);
  }
  const table = out.length;
  const rows = offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  return Buffer.concat([out, bytes(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}`
    + `trailer\n<< /Size ${objects.length + 1} ${trailer}${prev == null ? '' : ` /Prev ${prev}`} >>\nstartxref\n${table}\n%%EOF\n`)]);
}

function packedPdf({ streamType = '', tableType = '', inside = '<< /S /JavaScript /JS (app.alert(1)) >>' } = {}) {
  const catalog = '<< /Type /Catalog /Pages 4 0 R /OpenAction 3 0 R >>';
  const index = `2 0 3 ${catalog.length + 1} `;
  const packed = zlib.deflateSync(bytes(`${index}${catalog} ${inside}`));
  const at = {};
  let out = bytes('%PDF-1.5\n');
  const add = (n, ...parts) => { at[n] = out.length; out = Buffer.concat([out, ...parts.map(bytes)]); };
  add(1, `1 0 obj\n<< ${streamType}/N 2 /First ${index.length} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, packed, '\nendstream\nendobj\n');
  add(4, '4 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n');
  at[5] = out.length;
  const rows = [[0, 0, 255], [1, at[1], 0], [2, 1, 0], [2, 1, 1], [1, at[4], 0], [1, at[5], 0]];
  const table = zlib.deflateSync(Buffer.concat(rows.map(([kind, where, gen]) => { const b = Buffer.alloc(4); b.writeUInt8(kind, 0); b.writeUInt16BE(where, 1); b.writeUInt8(gen, 3); return b; })));
  add(5, `5 0 obj\n<< ${tableType}/W [1 2 1] /Size 6 /Root 2 0 R /Filter /FlateDecode /Length ${table.length} >>\nstream\n`, table, '\nendstream\nendobj\n');
  return Buffer.concat([out, bytes(`startxref\n${at[5]}\n%%EOF\n`)]);
}

module.exports = { pdfFile, packedPdf };

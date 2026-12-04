'use strict';

function makePdf(pages, { visualRtl = true } = {}) {
  const chars = [];
  const gid = (ch) => {
    let i = chars.indexOf(ch);
    if (i < 0) { chars.push(ch); i = chars.length - 1; }
    return (i + 1).toString(16).padStart(4, '0');
  };
  const rtl = /[֐-ࣿ]/;
  const contents = pages.map((lines) => {
    const ops = ['BT', '/F1 12 Tf', '14 TL', '72 720 Td'];
    for (const line of [].concat(lines)) {
      const shown = visualRtl && rtl.test(line) ? (line.match(/[0-9\u0660-\u0669]+|[^]/gu) || []).reverse().flatMap((t) => (/^[0-9\u0660-\u0669]+$/.test(t) ? [...t] : [t])) : [...line];
      ops.push(`<${shown.map(gid).join('')}> Tj T*`);
    }
    ops.push('ET');
    return ops.join('\n');
  });
  const bf = chars.map((c, i) => `<${(i + 1).toString(16).padStart(4, '0')}> <${c.codePointAt(0).toString(16).padStart(4, '0')}>`);
  const cmap = ['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap',
    '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def',
    '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def',
    '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange'];
  for (let i = 0; i < bf.length; i += 100) {
    const part = bf.slice(i, i + 100);
    cmap.push(`${part.length} beginbfchar`, ...part, 'endbfchar');
  }
  cmap.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
  const cmapText = cmap.join('\n');

  const objs = [];
  const n = pages.length;
  const pageIds = pages.map((_, i) => 7 + i * 2);
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${n} >>`;
  objs[3] = '<< /Type /Font /Subtype /Type0 /BaseFont /Fixture /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>';
  objs[4] = '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fixture /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor 6 0 R /DW 500 /CIDToGIDMap /Identity >>';
  objs[5] = `<< /Length ${Buffer.byteLength(cmapText)} >>\nstream\n${cmapText}\nendstream`;
  objs[6] = '<< /Type /FontDescriptor /FontName /Fixture /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>';
  pages.forEach((_, i) => {
    const id = pageIds[i];
    objs[id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${id + 1} 0 R >>`;
    objs[id + 1] = `<< /Length ${Buffer.byteLength(contents[i])} >>\nstream\n${contents[i]}\nendstream`;
  });
  let out = '%PDF-1.7\n%âãÏÓ\n';
  const offsets = [];
  for (let id = 1; id < objs.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objs[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objs.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

module.exports = { makePdf };

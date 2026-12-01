'use strict';

// A PNG read the way a program that ignores premultiplication reads it: every
// byte as stored (8-bit RGBA or RGB, not interlaced), so a transparent pixel
// keeps whatever colour the file gave it. A canvas's own decoder premultiplies
// and turns every transparent pixel black, which is the very thing
// company-icon-windows.test.js has to see past.

const zlib = require('zlib');

function decodePng(buf) {
  let off = 8;
  let width = 0, height = 0, type = 0;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const t = buf.toString('ascii', off + 4, off + 8);
    const d = buf.subarray(off + 8, off + 8 + len);
    if (t === 'IHDR') {
      width = d.readUInt32BE(0);
      height = d.readUInt32BE(4);
      type = d[9];
      if (d[8] !== 8 || d[12] !== 0) throw new Error('only 8-bit, non-interlaced PNGs');
    }
    if (t === 'IDAT') idat.push(d);
    off += 12 + len;
  }
  const bpp = type === 6 ? 4 : type === 2 ? 3 : 0;
  if (!bpp) throw new Error(`PNG colour type ${type}`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const data = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1);
    const f = raw[row];
    for (let x = 0; x < stride; x++) {
      const v = raw[row + 1 + x];
      const a = x >= bpp ? cur[x - bpp] : 0;
      const b = prev[x];
      const c = x >= bpp ? prev[x - bpp] : 0;
      let p;
      if (f === 0) p = v;
      else if (f === 1) p = v + a;
      else if (f === 2) p = v + b;
      else if (f === 3) p = v + ((a + b) >> 1);
      else {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        p = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
      }
      cur[x] = p & 255;
    }
    for (let x = 0; x < width; x++) {
      for (let k = 0; k < 3; k++) data[(y * width + x) * 4 + k] = cur[x * bpp + k];
      data[(y * width + x) * 4 + 3] = bpp === 4 ? cur[x * 4 + 3] : 255;
    }
    prev.set(cur);
  }
  return { width, height, data };
}

/**
 * Shrink straight (not premultiplied) RGBA by averaging each box, transparent
 * pixels' colours included: the worst a program that scales an icon can do.
 */
function naiveShrink({ width, data }, size) {
  const k = width / size;
  const out = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sum = [0, 0, 0, 0];
      let n = 0;
      for (let sy = Math.floor(y * k); sy < Math.floor((y + 1) * k); sy++) {
        for (let sx = Math.floor(x * k); sx < Math.floor((x + 1) * k); sx++) {
          const i = (sy * width + sx) * 4;
          for (let c = 0; c < 4; c++) sum[c] += data[i + c];
          n++;
        }
      }
      for (let c = 0; c < 4; c++) out[(y * size + x) * 4 + c] = Math.round(sum[c] / n);
    }
  }
  return { width: size, height: size, data: out };
}

/** Straight RGBA over an opaque background colour: [[r, g, b], …] per pixel. */
function over({ data }, bg) {
  const px = [];
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3] / 255;
    px.push([0, 1, 2].map((c) => data[i + c] * a + bg[c] * (1 - a)));
  }
  return px;
}

module.exports = { decodePng, naiveShrink, over };

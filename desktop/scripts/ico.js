'use strict';

/**
 * Windows icon files, written and read without a dependency: a multi-size .ico
 * of PNG frames (Windows Vista and later read PNG at every size), and a PNG
 * encoder for RGBA pixels as they are, so a transparent pixel keeps the colour
 * it was given (a canvas's own encoder stores every one of them black).
 *
 * Used by scripts/generate-win-icons.js (QuickMind's icon) and
 * scripts/company-build.js (a company's, ADR 0037).
 */

const zlib = require('zlib');

/** A multi-size ICO from [{ size, buf }], each buf a PNG of size × size. */
function buildIco(frames) {
  const HEADER_SIZE = 6;
  const DIR_ENTRY = 16;
  const dirSize = HEADER_SIZE + frames.length * DIR_ENTRY;
  const total = dirSize + frames.reduce((s, f) => s + f.buf.length, 0);
  const out = Buffer.alloc(total);

  out.writeUInt16LE(0, 0); // reserved
  out.writeUInt16LE(1, 2); // type: icon
  out.writeUInt16LE(frames.length, 4); // count

  let offset = dirSize;
  frames.forEach((f, i) => {
    const base = HEADER_SIZE + i * DIR_ENTRY;
    const s = f.size >= 256 ? 0 : f.size; // 0 means 256 in the ICO spec
    out.writeUInt8(s, base); // width
    out.writeUInt8(s, base + 1); // height
    out.writeUInt8(0, base + 2); // colour count
    out.writeUInt8(0, base + 3); // reserved
    out.writeUInt16LE(1, base + 4); // colour planes
    out.writeUInt16LE(32, base + 6); // bits per pixel
    out.writeUInt32LE(f.buf.length, base + 8); // image size
    out.writeUInt32LE(offset, base + 12); // offset
    f.buf.copy(out, offset);
    offset += f.buf.length;
  });
  return out;
}

/** The frames of an ICO: [{ size, bpp, png, buf }]. */
function readIco(buf) {
  if (buf.length < 6 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) throw new Error('Not an .ico');
  const n = buf.readUInt16LE(4);
  const frames = [];
  for (let i = 0; i < n; i++) {
    const base = 6 + 16 * i;
    const size = buf.readUInt8(base) || 256;
    const len = buf.readUInt32LE(base + 8);
    const off = buf.readUInt32LE(base + 12);
    const data = buf.subarray(off, off + len);
    frames.push({ size, bpp: buf.readUInt16LE(base + 6), png: data.readUInt32BE(0) === 0x89504e47, buf: data });
  }
  return frames;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** An 8-bit RGBA PNG of `pixels` (width × height × 4, not premultiplied), every byte as given. */
function pngFromRgba(pixels, width, height) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.from(pixels.buffer, pixels.byteOffset, width * height * 4);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    src.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  const chunk = (type, data) => {
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

module.exports = { buildIco, readIco, pngFromRgba, crc32 };

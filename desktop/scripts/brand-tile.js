'use strict';

const TOP = { r: 78, g: 78, b: 84 };
const BOTTOM = { r: 40, g: 40, b: 44 };

const rgb = (c) => `rgb(${c.r},${c.g},${c.b})`;

function tileSvg(size, { inset = 0, radius = 0.225 } = {}) {
  const w = size - inset * 2;
  const r = Math.round(w * radius);
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">`
    + '<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">'
    + `<stop offset="0" stop-color="${rgb(TOP)}"/><stop offset="1" stop-color="${rgb(BOTTOM)}"/>`
    + '</linearGradient></defs>'
    + `<rect x="${inset}" y="${inset}" width="${w}" height="${w}" rx="${r}" ry="${r}" fill="url(#g)"/></svg>`
  );
}

module.exports = { TOP, BOTTOM, tileSvg };

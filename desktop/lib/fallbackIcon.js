'use strict';

// Simple gray window glyph, 32x32, base64-encoded SVG.
const FALLBACK_ICON_DATA_URL = 'data:image/svg+xml;base64,' + Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
  <rect x="4" y="6" width="24" height="20" rx="2" fill="#9ca3af" stroke="#6b7280" stroke-width="1.5"/>
  <line x1="4" y1="11" x2="28" y2="11" stroke="#6b7280" stroke-width="1.5"/>
</svg>`).toString('base64');

module.exports = { FALLBACK_ICON_DATA_URL };

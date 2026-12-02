'use strict';

async function fillMissingIcons(rows, { resolve, persist, onIcon, takeStale } = {}) {
  const want = [...new Set((rows || []).filter((r) => r && r.iconPath && !r.iconDataUrl).map((r) => r.iconPath))];
  let landed = 0;
  await Promise.all(want.map(async (iconPath) => {
    let got = null;
    try { got = await resolve(iconPath); } catch { got = null; }
    if (!got || !got.dataUrl) return;
    landed++;
    try { persist(iconPath, got.dataUrl); } catch { }
    try { onIcon(iconPath, got.dataUrl); } catch { }
  }));
  let stale = [];
  try { stale = (takeStale && takeStale()) || []; } catch { stale = []; }
  for (const iconPath of stale) {
    try { onIcon(iconPath, null); } catch { }
  }
  return landed;
}

module.exports = { fillMissingIcons };

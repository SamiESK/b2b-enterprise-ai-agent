'use strict';
/**
 * openAppIcons.js — icons for the open-apps list, without holding the list.
 *
 * The context picker's list of open apps (ipc/strip.js _enumerateOpenApps)
 * used to answer only once EVERY app's icon was resolved. After a launch or an
 * update nothing is cached (an update that bumps the icon cache's version
 * throws the file away), and many apps go through AppleScript three at a time
 * (macCapture.resolveMacAppIcon), so the list — and the browser tabs, which
 * wait for it to know which browsers are open — sat behind every icon.
 *
 * Now the list goes out with the icons it already has. The rest are resolved
 * here behind it: each one that lands is saved to disk (they were kept in
 * memory only, so the next launch did all of them again) and reported, so the
 * row on screen can wear it. An icon later found to be the system's stand-in
 * is reported as null: the row goes back to its letter tile.
 */

/**
 * @param {{iconPath?: string, iconDataUrl?: string|null}[]} rows
 * @param {object} deps
 * @param {(iconPath: string) => Promise<{dataUrl: string}|null>} deps.resolve
 * @param {(iconPath: string, dataUrl: string) => void} deps.persist
 * @param {(iconPath: string, dataUrl: string|null) => void} deps.onIcon
 * @param {() => string[]} [deps.takeStale]  paths condemned as placeholders
 * @returns {Promise<number>} how many icons landed
 */
async function fillMissingIcons(rows, { resolve, persist, onIcon, takeStale } = {}) {
  const want = [...new Set((rows || []).filter((r) => r && r.iconPath && !r.iconDataUrl).map((r) => r.iconPath))];
  let landed = 0;
  await Promise.all(want.map(async (iconPath) => {
    let got = null;
    try { got = await resolve(iconPath); } catch { got = null; }
    if (!got || !got.dataUrl) return;
    landed++;
    try { persist(iconPath, got.dataUrl); } catch { /* the row still gets it */ }
    try { onIcon(iconPath, got.dataUrl); } catch { /* a closed window */ }
  }));
  let stale = [];
  try { stale = (takeStale && takeStale()) || []; } catch { stale = []; }
  for (const iconPath of stale) {
    try { onIcon(iconPath, null); } catch { /* a closed window */ }
  }
  return landed;
}

module.exports = { fillMissingIcons };

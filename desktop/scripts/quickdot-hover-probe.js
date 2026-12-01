'use strict';

/**
 * quickdot-hover-probe.js — does moving the cursor onto QuickDot open it, on
 * Windows? Run on a Windows runner by .github/workflows/quickdot-hover-probe.yml.
 *
 * Reported 2026-10-29: on Windows, hovering the dot did not open it, except at
 * "a certain point" of it. Earlier versions of this probe found why:
 *   · the picker header's window-drag area (-webkit-app-region: drag) spanned
 *     the window's top ~24px even while the picker was hidden, and the dot sits
 *     there. No mouse event reached the page over the dot except along its
 *     bottom edge, below the header: the "certain point".
 *   · where one did, the page made the window clickable on mouseenter and
 *     Windows reported a mouseleave at once, which cancelled the open; it
 *     recovered only if the cursor kept moving.
 *   · (a dot window loaded twice gets no forwarded moves at all: Electron 43
 *     keeps posting them to the first page's render widget window, which the
 *     second load destroyed. The app loads each dot once.)
 * Now main answers the hover from the real cursor (lib/quickDotHover.js) and
 * the header has no drag area while the picker is closed (magic-dot.html).
 *
 * This opens the REAL page (magic-dot.html, magic-dot.js and the preload) in a
 * window made the way ipc/magicDot.js _showDot makes it on Windows, wires main's
 * side the way magicDot.js does (set-interactive, expanded, collapsed,
 * set-height, and the hover watch), and moves the REAL cursor onto a grid of
 * points around the dot — from a worker thread, through the input stream, so
 * the main thread is as free as it is for a real mouse — then prints which
 * points opened the picker.
 *
 *   npx electron scripts/quickdot-hover-probe.js
 *
 * Env: QD_PROBE_VARIANTS=app,reload   (reload: the page loaded a second time)
 *      QD_PROBE_FLIP=1 / QD_PROBE_FLIPX=1   (the dot in another corner)
 *      QD_PROBE_GRID=small   (5×5 points instead of 7×7)
 * Exit code 1 unless every point on the dot opened it and none off it did.
 */

const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');
const { dotCentre, watchDotHover } = require('../lib/quickDotHover');

const D = path.resolve(__dirname, '..');
const DOT_W = 300, DOT_H = 500;            // ipc/magicDot.js
const WIN_X = 300, WIN_Y = 120;            // DIP
const CORNER = { flip: process.env.QD_PROBE_FLIP === '1', flipx: process.env.QD_PROBE_FLIPX === '1' };
const VARIANTS = (process.env.QD_PROBE_VARIANTS || 'app').split(',').filter(Boolean);
// Offsets from the dot's centre. The dot is a 20px box; on it = within 8px of
// the centre on both axes, off it = 13px or more on either (past the 12px the
// hover covers).
const OFFSETS = process.env.QD_PROBE_GRID === 'small' ? [-13, -8, 0, 8, 13] : [-13, -8, -4, 0, 4, 8, 13];
const onDot = (dx, dy) => Math.abs(dx) <= 8 && Math.abs(dy) <= 8;
const offDot = (dx, dy) => Math.abs(dx) >= 13 || Math.abs(dy) >= 13;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[probe]', ...a);

// ── Real input, from a worker thread ────────────────────────────────────────
let injector = null, injectSeq = 0;
const injectWaits = new Map();
function startInjector() {
  const { Worker } = require('worker_threads');
  injector = new Worker(`
    const { parentPort } = require('worker_threads');
    const koffi = require(${JSON.stringify(require.resolve('koffi'))});
    const u32 = koffi.load('user32.dll');
    // VOID mouse_event(DWORD dwFlags, DWORD dx, DWORD dy, DWORD dwData, ULONG_PTR dwExtraInfo)
    const mouse_event = u32.func('void __stdcall mouse_event(uint32 dwFlags, uint32 dx, uint32 dy, uint32 dwData, uintptr extra)');
    const GetSystemMetrics = u32.func('int __stdcall GetSystemMetrics(int nIndex)');
    parentPort.on('message', ({ id, x, y }) => {
      // MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, in physical pixels
      const w = GetSystemMetrics(0), h = GetSystemMetrics(1);
      mouse_event(0x0001 | 0x8000, Math.round((x * 65535) / (w - 1)), Math.round((y * 65535) / (h - 1)), 0, 0);
      parentPort.postMessage(id);
    });
  `, { eval: true });
  injector.on('message', (id) => { const done = injectWaits.get(id); injectWaits.delete(id); if (done) done(); });
  injector.on('error', (e) => log(`injector error: ${e && e.message}`));
}
function moveDip(x, y) {
  let p = { x: Math.round(x), y: Math.round(y) };
  try { p = screen.dipToScreenPoint(p); } catch {}
  const id = ++injectSeq;
  return new Promise((resolve) => { injectWaits.set(id, resolve); injector.postMessage({ id, x: p.x, y: p.y }); });
}

// ── Main's side, as ipc/magicDot.js has it ──────────────────────────────────
let win = null, expanded = false, t0 = 0;
const events = [];
const note = (kind, v) => events.push({ t: Date.now() - t0, e: `${kind}:${v}` });

function wireIpc() {
  ipcMain.on('magic-dot:set-interactive', (_e, val) => {
    note('set-interactive', !!val);
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(!val, { forward: !val });
  });
  ipcMain.on('magic-dot:expanded', () => {
    note('expanded', true);
    expanded = true;
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(false);
  });
  ipcMain.on('magic-dot:collapsed', () => {
    note('collapsed', true);
    expanded = false;
    if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(true, { forward: true });
  });
  ipcMain.handle('magic-dot:cursor-inside', () => {
    if (!win || win.isDestroyed()) return false;
    const b = win.getBounds(), c = screen.getCursorScreenPoint(), M = 8;
    return c.x >= b.x - M && c.x <= b.x + b.width + M && c.y >= b.y - M && c.y <= b.y + b.height + M;
  });
  ipcMain.on('magic-dot:set-height', (_e, { h, flip } = {}) => {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    const nh = Math.max(72, Math.min(800, Math.round(h || 280)));
    const ny = flip ? b.y + b.height - nh : b.y;
    try { win.setBounds({ x: b.x, y: Math.round(ny), width: b.width, height: nh }); } catch {}
  });
  ipcMain.handle('quickdot:get-prompts-filtered', () => ({
    editable: true,
    prompts: [
      { id: 'polish', name: 'Polish', description: 'Polish it', kind: 'replace', isBuiltin: true },
      { id: 'shorten', name: 'Shorten', description: 'Shorten it', kind: 'replace', isBuiltin: true },
      { id: 'explain', name: 'Explain', description: 'Explain it', kind: 'read', isBuiltin: true },
    ],
  }));
  for (const ch of ['magic-dot:dismiss', 'magic-dot:dismiss-animated', 'magic-dot:set-running', 'magic-dot:drag-start', 'magic-dot:resize-start']) {
    ipcMain.on(ch, () => note(ch, true));
  }
}

// The hover watch, as _watchDotHover starts it for every new dot on Windows.
function watchHover(w) {
  return watchDotHover({
    getWindow: () => (win === w && !w.isDestroyed() ? w : null),
    getCorner: () => CORNER,
    getCursor: () => screen.getCursorScreenPoint(),
    paused: () => expanded || w.getOpacity() === 0,
    send: (ww, over) => { note('hover', over); try { ww.webContents.send('magic-dot:hover', over); } catch {} },
  });
}

function load(w) {
  return new Promise((resolve) => {
    w.webContents.once('did-finish-load', resolve);
    w.loadFile(path.join(D, 'magic-dot.html'));
  });
}

// A fresh window per trial, as every dot in the app is one.
let watch = null;
async function makeWindow(variant) {
  if (watch) { watch.stop(); watch = null; }
  if (win && !win.isDestroyed()) win.destroy();
  expanded = false;
  win = new BrowserWindow({
    width: DOT_W, height: DOT_H, x: WIN_X, y: WIN_Y,
    minWidth: 220, minHeight: 72,
    frame: false, transparent: true, backgroundColor: '#00000000',
    alwaysOnTop: true, skipTaskbar: true, resizable: false, fullscreenable: false,
    focusable: false, minimizable: false, maximizable: false,
    show: false, hasShadow: false,
    webPreferences: {
      preload: path.join(D, 'preload-magic-dot.js'),
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  const w = win;
  w.setAlwaysOnTop(true, 'screen-saver', 1);
  w.setIgnoreMouseEvents(true, { forward: true });
  w.showInactive();
  const loaded = load(w);
  watch = watchHover(w);
  await loaded;
  if (variant === 'reload') await load(w);
  if (CORNER.flip) w.webContents.send('magic-dot:flip');
  if (CORNER.flipx) w.webContents.send('magic-dot:flipx');
  await sleep(450);   // the dot's entrance animation and the first fit
  return w;
}

// Glide from outside the window, on the dot's side, onto (dx, dy) from the
// dot's centre; dwell; read.
async function trial(w, variant, dx, dy) {
  events.length = 0;
  const b = w.getBounds();
  const c = dotCentre(b, CORNER);
  const target = { x: c.x + dx, y: c.y + dy };
  const start = { x: CORNER.flipx ? b.x + b.width + 40 : b.x - 40, y: target.y };
  await moveDip(start.x, start.y);
  await sleep(120);
  t0 = Date.now();
  for (let i = 1; i <= 10; i++) {
    await moveDip(start.x + ((target.x - start.x) * i) / 10, start.y + ((target.y - start.y) * i) / 10);
    await sleep(16);
  }
  const arrived = Date.now() - t0;
  await sleep(550);
  const opened = await w.webContents.executeJavaScript(`document.getElementById('picker').classList.contains('open')`);
  const open = events.find((e) => e.e === 'expanded:true');
  return { variant, dx, dy, opened, openMs: open ? open.t - arrived : null, ev: events.map((e) => `+${e.t} ${e.e}`) };
}

async function run() {
  wireIpc();
  if (process.platform !== 'win32') {
    // Off Windows only the set-up can be checked: say what loaded and stop.
    const w = await makeWindow('app');
    const r = await w.webContents.executeJavaScript(`(() => { const r = document.getElementById('dot').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; })()`);
    const b = w.getBounds();
    log(`dry run on ${process.platform}: dot element ${JSON.stringify(r)}, hover centre ${JSON.stringify(dotCentre({ x: 0, y: 0, width: b.width, height: b.height }, CORNER))}`);
    return true;
  }
  startInjector();
  const disp = screen.getPrimaryDisplay();
  log(`electron ${process.versions.electron}, scaleFactor ${disp.scaleFactor}, corner ${CORNER.flip ? 'bottom' : 'top'}-${CORNER.flipx ? 'right' : 'left'}`);

  const results = [];
  for (const variant of VARIANTS) {
    for (const dy of OFFSETS) {
      for (const dx of OFFSETS) {
        const w = await makeWindow(variant);
        results.push(await trial(w, variant, dx, dy));
      }
    }
  }
  if (watch) watch.stop();
  if (win && !win.isDestroyed()) win.destroy();
  if (injector) { try { await injector.terminate(); } catch {} }

  let pass = true;
  for (const variant of VARIANTS) {
    const rows = results.filter((r) => r.variant === variant);
    console.log(`\n[probe] ${variant}: hover onto each point (E opened · . did not), offsets from the dot's centre`);
    console.log('        ' + OFFSETS.map((x) => String(x).padStart(4)).join(''));
    for (const dy of OFFSETS) {
      console.log(`   ${String(dy).padStart(4)} ${OFFSETS.map((dx) => (rows.find((q) => q.dx === dx && q.dy === dy).opened ? 'E' : '.').padStart(4)).join('')}`);
    }
    const on = rows.filter((r) => onDot(r.dx, r.dy)), off = rows.filter((r) => offDot(r.dx, r.dy));
    const missed = on.filter((r) => !r.opened), stray = off.filter((r) => r.opened);
    const times = on.filter((r) => r.openMs != null).map((r) => r.openMs).sort((a, b) => a - b);
    log(`${variant}: on the dot ${on.length - missed.length} of ${on.length} opened; off it ${stray.length} of ${off.length} did${times.length ? `; opened ${times[0]}–${times[times.length - 1]}ms after the cursor arrived` : ''}`);
    for (const r of [...missed, ...stray].slice(0, 6)) log(`${variant}: wrong at ${r.dx},${r.dy}: ${r.ev.join(', ') || 'no events'}`);
    if (missed.length || stray.length) pass = false;
  }
  log(`RESULT ${pass ? 'PASS' : 'FAIL'} corner=${CORNER.flip ? 'bottom' : 'top'}-${CORNER.flipx ? 'right' : 'left'} scale=${disp.scaleFactor}`);
  return pass;
}

// Every trial closes its window before making the next, and Electron quits
// when the last window closes unless someone listens.
app.on('window-all-closed', () => {});
app.whenReady().then(() => run()
  .then((pass) => setTimeout(() => app.exit(pass ? 0 : 1), 200))
  .catch((e) => { console.error('[probe] error', e && e.stack || e); setTimeout(() => app.exit(1), 200); }));

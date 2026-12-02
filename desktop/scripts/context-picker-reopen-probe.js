'use strict';


const { app, BrowserWindow, ipcMain, screen } = require('electron');
const path = require('path');

const D = path.resolve(__dirname, '..');
const APP = process.env.CP_PROBE_APP || 'company';
const BRAND_FILE = process.env.CP_PROBE_BRAND_FILE ? path.resolve(process.env.CP_PROBE_BRAND_FILE) : path.join(D, 'brand-preload.js');
const FRONT = process.env.CP_PROBE_FRONT || 'maximized';
const OPENS = 4;
const WIN_X = 420, WIN_Y = 180;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[probe]', ...a);

let injector = null, injectSeq = 0;
const injectWaits = new Map();
function startInjector() {
  if (process.platform !== 'win32') return;
  const { Worker } = require('worker_threads');
  injector = new Worker(`
    const { parentPort } = require('worker_threads');
    const koffi = require(${JSON.stringify(require.resolve('koffi'))});
    const u32 = koffi.load('user32.dll');
    const mouse_event = u32.func('void __stdcall mouse_event(uint32 dwFlags, uint32 dx, uint32 dy, uint32 dwData, uintptr extra)');
    const GetSystemMetrics = u32.func('int __stdcall GetSystemMetrics(int nIndex)');
    parentPort.on('message', ({ id, kind, x, y }) => {
      const w = GetSystemMetrics(0), h = GetSystemMetrics(1);
      if (kind === 'move') mouse_event(0x0001 | 0x8000, Math.round((x * 65535) / (w - 1)), Math.round((y * 65535) / (h - 1)), 0, 0);
      if (kind === 'down') mouse_event(0x0002, 0, 0, 0, 0);
      if (kind === 'up') mouse_event(0x0004, 0, 0, 0, 0);
      parentPort.postMessage(id);
    });
  `, { eval: true });
  injector.on('message', (id) => { const done = injectWaits.get(id); injectWaits.delete(id); if (done) done(); });
  injector.on('error', (e) => log(`injector error: ${e && e.message}`));
}
function inject(msg) {
  const id = ++injectSeq;
  return new Promise((resolve) => { injectWaits.set(id, resolve); injector.postMessage({ id, ...msg }); });
}

const exe = (n) => `C:\\Program Files\\${n}\\${n}.exe`;
const apps = ['Medal', 'Deadlock', 'Steam', 'Discord', 'Claude', 'Spotify Premium', 'Snipping Tool']
  .map((n, i) => ({ id: exe(n), name: n, appName: n, displayName: n, exePath: exe(n), hwnd: 1000 + i }));
const chrome = { id: exe('chrome'), name: 'Google Chrome', appName: 'Google Chrome', displayName: 'Google Chrome', exePath: exe('chrome'), hwnd: 4391174 };
const tabs = [
  ['YouTube', 'https://www.youtube.com/'],
  ['Top DBD Streamer Plays Deadlock - YouTube', 'https://www.youtube.com/watch?v=hBqRVdjsoEE'],
  ['QuickMind Admin', 'https://tryquickmind.com/admin.html'],
  ['Company app (enterprise build) · SamiESK/QuickMi', 'https://github.com/SamiESK/QuickMind/actions'],
  ['ReelHunter', 'https://clipshunter.com/#reels'],
  ['Steam Charts · Live Player Count Statistics · St', 'https://steamdb.info/charts/'],
  ['QuickMind Licenses', 'https://tryquickmind.com/licenses.html'],
].map(([title, url]) => ({ title, url, favicon: null }));
const ANSWERS = {
  'app-context:get-all-apps': apps,
  'app-context:get-displays': [{ id: 1, label: 'Display 1 (Main)' }, { id: 2, label: 'Display 2' }],
  'app-context:get-recent-apps': [],
  'app-context:get-open-apps': [...apps, chrome],
  'app-context:get-browser-tabs': tabs,
  'app-context:browser-tabs-access': 'ok',
  'app-context:get-favicon': null,
  'meeting:get-list': { meetings: [] },
  'company-policy:get': APP === 'company'
    ? { active: true, screenContext: { on: false, locked: false }, magicDot: { on: false, locked: false }, runningApps: { on: true, locked: false } }
    : { active: false, runningApps: { on: true, locked: false } },
};
let heights = 0, selects = 0, pendingReveal = null;
let asked = {};
function wireIpc() {
  for (const [ch, v] of Object.entries(ANSWERS)) ipcMain.handle(ch, () => { asked[ch] = (asked[ch] || 0) + 1; return v; });
  ipcMain.on('ctx:set-height', () => { heights++; if (pendingReveal) pendingReveal('first-height'); });
  ipcMain.on('ctx:select', () => { selects++; });
  ipcMain.on('ctx:pointer-inside', () => {});
  ipcMain.on('ctx:dismiss', () => {});
}

function wireBrand() {
  if (APP !== 'company') return null;
  const { session } = require('electron');
  if (typeof session.defaultSession.registerPreloadScript === 'function') session.defaultSession.registerPreloadScript({ type: 'frame', filePath: BRAND_FILE });
  else session.defaultSession.setPreloads([...session.defaultSession.getPreloads(), BRAND_FILE]);
  ipcMain.on('brand:get', (e) => { e.returnValue = { enterprise: true, name: 'MODHS AI Agent', logoDataUrl: null, updates: true }; });
  return BRAND_FILE;
}

async function ask(win, js, ms = 1500) {
  return Promise.race([win.webContents.executeJavaScript(js).catch((e) => `error: ${e.message}`), sleep(ms).then(() => 'NO ANSWER')]);
}

async function open(win) {
  heights = 0;
  asked = {};
  const how = await new Promise((resolve) => {
    pendingReveal = (why) => { pendingReveal = null; resolve(why); };
    win.webContents.send('ctx:init', { selectedApps: [], selectedMeetings: [] });
    setTimeout(() => { if (pendingReveal) { pendingReveal = null; resolve('timeout'); } }, 250);
  });
  win.showInactive();
  win.moveTop();
  if (process.platform === 'darwin') {
    win.setAlwaysOnTop(true, 'screen-saver', 2);
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }
  return how;
}
async function close(win) {
  win.webContents.send('ctx:closing');
  await sleep(130);
  win.hide();
}

async function clickRow(win) {
  const r = await ask(win, `(() => {
    const l = document.querySelector('.ctx-list').getBoundingClientRect();
    const it = [...document.querySelectorAll('.ctx-item')].find((e) => { const b = e.getBoundingClientRect(); return b.top >= l.top && b.bottom <= l.bottom; });
    if (!it) return null;
    const b = it.getBoundingClientRect();
    return JSON.stringify({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  })()`);
  if (!r || r === 'NO ANSWER' || String(r).startsWith('error')) return `no row (${r})`;
  const { x, y } = JSON.parse(r);
  const wb = win.getContentBounds();
  const before = selects;
  if (injector) {
    let p = { x: Math.round(wb.x + x), y: Math.round(wb.y + y) };
    try { p = screen.dipToScreenPoint(p); } catch { }
    await inject({ kind: 'move', x: p.x, y: p.y });
    await sleep(120);
    await inject({ kind: 'down' });
    await sleep(40);
    await inject({ kind: 'up' });
  } else {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
    win.webContents.sendInputEvent({ type: 'mouseUp', x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1 });
  }
  await sleep(400);
  return selects > before ? 'reached' : 'NOT reached';
}

app.whenReady().then(async () => {
  wireIpc();
  const brandFile = wireBrand();
  startInjector();

  let front = null;
  if (FRONT === 'maximized') {
    front = new BrowserWindow({ show: false, backgroundColor: '#f4f4f4', webPreferences: { contextIsolation: true } });
    await front.loadURL('data:text/html,<body style="margin:0;background:%23f4f4f4;font:20px sans-serif">a maximised app</body>');
    front.maximize();
    front.show();
    front.focus();
    await sleep(800);
  }

  const MAC = process.platform === 'darwin';
  const win = new BrowserWindow(require('../lib/contextPickerWindow').options({ material: MAC ? { vibrancy: 'hud', visualEffectState: 'active' } : {} }));
  win.webContents.on('render-process-gone', (_e, d) => log(`the page's process ended: ${d && d.reason}`));
  win.setAlwaysOnTop(true, 'screen-saver', 2);
  if (MAC) win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  win.setPosition(WIN_X, WIN_Y);
  await win.loadFile(path.join(D, 'context-picker.html'));
  log(`${brandFile ? `a company's app (brand script ${path.relative(D, brandFile)})` : 'QuickMind\'s app'}, in front: ${FRONT}, ${process.platform}`);

  let failed = 0;
  for (let n = 1; n <= OPENS; n++) {
    if (n > 1) {
      await close(win);
      if (front) { front.focus(); }
      await sleep(900);
    }
    const how = await open(win);
    await sleep(700);
    const vis = await ask(win, 'document.visibilityState');
    const raf = await ask(win, 'new Promise((r) => requestAnimationFrame(() => r("drew")))', 1500);
    const sized = heights > 0;
    const rows = await ask(win, 'document.querySelectorAll(".ctx-item").length');
    const loaded = asked['app-context:get-open-apps'] || 0;
    const click = await clickRow(win);
    const ok = vis !== 'NO ANSWER' && raf === 'drew' && sized && loaded > 0 && click === 'reached';
    if (!ok) failed++;
    log(`${ok ? 'PASS' : 'FAIL'}  open ${n}${n === 1 ? ' (new window)' : ' (reused)'}: page ${vis === 'NO ANSWER' ? 'DID NOT ANSWER' : `answered (${vis})`}; frame=${raf}; sized itself=${sized}; loaded the list ${loaded}x; rows=${rows}; click ${click}; revealed by ${how}`);
  }

  log(failed ? `${failed} of ${OPENS} opens did not work` : `all ${OPENS} opens answered, drew, sized themselves, loaded the list and took the click`);
  try { injector && injector.terminate(); } catch { }
  app.exit(failed ? 1 : 0);
});

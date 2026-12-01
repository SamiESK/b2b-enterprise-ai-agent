'use strict';

/**
 * quickdot-place-probe.js — where does QuickDot think a selection ENDS, in a
 * chat app, on Windows? Run on a Windows runner by
 * .github/workflows/quickdot-place-probe.yml.
 *
 * Reported 2026-10-29: the dot should sit just past the end of the selected
 * text, and in chat apps (Slack, Discord, WhatsApp, Teams) it sometimes lands
 * in the middle of the screen instead, after a double-click, a drag or Ctrl+A.
 *
 * This opens a chat-like page (a message list, and a message box at the bottom
 * that has the focus, as it does while you are chatting) in an Electron window
 * (Slack, Discord and Teams are Chromium too), makes the selection with the
 * REAL mouse and keyboard (from a worker thread, through the input stream),
 * and asks every probe ipc/magicDot.js asks on Windows, through the real
 * QuickMindUIA.exe:
 *
 *   selection-rect   UIA TextPattern selection (focused element, then documents)
 *   caret-rect       the window's caret (GetGUIThreadInfo)
 *   ia2-selrect      IAccessible2 selection of the focused element
 *   findtext-rect    the selected text searched for in the document
 *
 * and prints, per gesture, the true end of the selection (from the page's own
 * selection), each probe's answer, the one the app takes and how far off it
 * is. The app's choice is made by the app's own rule (lib/quickDotPlace.js):
 * selection-rect, then ia2, then caret-rect, each only if the gesture vouches
 * for it; else findtext, searched near the double-click or the drag's end.
 *
 *   node scripts/build-uia-helper.js && npx electron scripts/quickdot-place-probe.js
 *
 * Env: QD_PLACE_LEGACY=1 runs the page with Chromium's UIA provider off
 *      (--disable-features=UiaProvider), as an older Electron app has it.
 * Exit code 1 if the app's choice is off the true end in any gesture.
 */

const { app, BrowserWindow, screen } = require('electron');

if (process.env.QD_PLACE_LEGACY === '1') app.commandLine.appendSwitch('disable-features', 'UiaProvider');

const WIN = { x: 160, y: 60, width: 720, height: 640 };
const TOL_X = 24, TOL_Y = 16;   // DIP: "at the end of the text"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[place]', ...a);

// ── The chat page ───────────────────────────────────────────────────────────
const MESSAGES = [
  ['Maya', 'Morning! Did the launch checklist get signed off?'],
  ['Sam', 'Hey, did you get a chance to look at the quarterly numbers before the call?'],
  ['Maya', 'Not yet. I can look at the quarterly numbers after lunch.'],
  ['Jordan', 'Quick note: the design review moved to Thursday at 3pm, same room as last time.'],
  ['Sam', 'I spent the morning reviewing the onboarding flow and there are a few rough edges we should fix before the release: the permission screen repeats itself, the welcome email arrives twice, and the empty state on the dashboard still shows placeholder text from the prototype.'],
  ['Maya', 'Sounds good.'],
  ['Jordan', 'Sounds good to me too, let us sync tomorrow.'],
  ['Sam', 'Also, the quarterly numbers look better than expected.'],
];
const pageHtml = (focusable) => `<!doctype html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; height: 100%; font: 15px "Segoe UI", system-ui, sans-serif; color: #1d1c1d; }
  body { display: flex; flex-direction: column; }
  #list { flex: 1; overflow: auto; padding: 12px 18px; }
  .msg { padding: 6px 0; outline: none; }
  .msg b { display: block; font-size: 14px; }
  .msg p { margin: 2px 0 0; line-height: 22px; }
  #composer { border-top: 1px solid #ccc; padding: 12px 18px; min-height: 44px; outline: none; }
</style></head><body>
  <div id="list">${MESSAGES.map(([who, text]) => `<div class="msg"${focusable ? ' tabindex="-1"' : ''}><b>${who}</b><p>${text}</p></div>`).join('')}</div>
  <div id="composer" contenteditable="true">Thanks, I will reply after the call</div>
<script>
  // Every word of message i: its text and client rect.
  window.__words = (i) => {
    const t = document.querySelectorAll('.msg p')[i].firstChild;
    const out = [], re = /\\S+/g; let m;
    while ((m = re.exec(t.data))) {
      const r = document.createRange(); r.setStart(t, m.index); r.setEnd(t, m.index + m[0].length);
      const b = r.getBoundingClientRect();
      out.push({ w: m[0], left: b.left, top: b.top, right: b.right, bottom: b.bottom });
    }
    return out;
  };
  window.__composerEnd = () => {
    const c = document.getElementById('composer'), r = document.createRange();
    r.selectNodeContents(c); const rs = r.getClientRects(); const b = rs[rs.length - 1];
    return { right: b.right, top: b.top, bottom: b.bottom };
  };
  // The selection's true end: the right edge and middle of the LAST selected
  // character that has a box, in document order, as the page lays it out. Per
  // character, not the range's client rects: a select-all's range holds whole
  // elements, whose boxes are the elements' (it read "none" for Ctrl+A).
  window.__truth = () => {
    const s = getSelection();
    if (!s || !s.rangeCount || s.isCollapsed) return null;
    const r = s.getRangeAt(0), tops = new Set();
    const tw = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let last = null;
    for (let n = tw.nextNode(); n; n = tw.nextNode()) {
      if (!r.intersectsNode(n)) continue;
      const from = n === r.startContainer ? r.startOffset : 0;
      const to = n === r.endContainer ? r.endOffset : n.data.length;
      for (let i = from; i < to; i++) {
        const c = document.createRange(); c.setStart(n, i); c.setEnd(n, i + 1);
        const b = c.getBoundingClientRect();
        if (b.width < 1 || b.height < 4) continue;
        tops.add(Math.round(b.top)); last = b;
      }
    }
    if (!last) return null;
    return { x: last.right, y: (last.top + last.bottom) / 2, text: s.toString(), lines: tops.size };
  };
</script></body></html>`;
// Slack, Discord and Teams let a message take the focus (arrow keys move between
// them); where a message cannot, a click on it leaves the focus on the page itself,
// and the probe starts from the document.
const PAGE = pageHtml(true), PAGE_NOFOCUS = pageHtml(false);

// ── Real input, from a worker thread ────────────────────────────────────────
let injector = null, seq = 0;
const waits = new Map();
function startInjector() {
  const { Worker } = require('worker_threads');
  injector = new Worker(`
    const { parentPort } = require('worker_threads');
    const koffi = require(${JSON.stringify(require.resolve('koffi'))});
    const u32 = koffi.load('user32.dll');
    const mouse_event = u32.func('void __stdcall mouse_event(uint32 dwFlags, uint32 dx, uint32 dy, uint32 dwData, uintptr extra)');
    const keybd_event = u32.func('void __stdcall keybd_event(uint8 vk, uint8 scan, uint32 flags, uintptr extra)');
    const GetSystemMetrics = u32.func('int __stdcall GetSystemMetrics(int nIndex)');
    parentPort.on('message', ({ id, op, x, y, vk }) => {
      if (op === 'move') {
        const w = GetSystemMetrics(0), h = GetSystemMetrics(1);
        mouse_event(0x0001 | 0x8000, Math.round((x * 65535) / (w - 1)), Math.round((y * 65535) / (h - 1)), 0, 0);
      } else if (op === 'down') mouse_event(0x0002, 0, 0, 0, 0);
      else if (op === 'up') mouse_event(0x0004, 0, 0, 0, 0);
      else if (op === 'keydown') keybd_event(vk, 0, 0, 0);
      else if (op === 'keyup') keybd_event(vk, 0, 0x0002, 0);
      parentPort.postMessage(id);
    });
  `, { eval: true });
  injector.on('message', (id) => { const done = waits.get(id); waits.delete(id); if (done) done(); });
  injector.on('error', (e) => log(`injector error: ${e && e.message}`));
}
function send(msg) {
  const id = ++seq;
  return new Promise((resolve) => { waits.set(id, resolve); injector.postMessage({ id, ...msg }); });
}
const phys = (p) => { try { return screen.dipToScreenPoint({ x: Math.round(p.x), y: Math.round(p.y) }); } catch { return p; } };
const move = (p) => { const q = phys(p); return send({ op: 'move', x: q.x, y: q.y }); };
async function click(p) { await move(p); await sleep(40); await send({ op: 'down' }); await sleep(40); await send({ op: 'up' }); }
async function doubleClick(p) { await click(p); await sleep(70); await send({ op: 'down' }); await sleep(30); await send({ op: 'up' }); }
async function drag(a, b) {
  await move(a); await sleep(60); await send({ op: 'down' }); await sleep(60);
  for (let i = 1; i <= 12; i++) { await move({ x: a.x + ((b.x - a.x) * i) / 12, y: a.y + ((b.y - a.y) * i) / 12 }); await sleep(20); }
  await sleep(60); await send({ op: 'up' });
}
async function ctrlA() {
  await send({ op: 'keydown', vk: 0x11 }); await send({ op: 'keydown', vk: 0x41 });
  await send({ op: 'keyup', vk: 0x41 }); await send({ op: 'keyup', vk: 0x11 });
}

// ── The probes, as the app runs them (lib/winFocus.js → QuickMindUIA.exe) ───
const uia = require('../lib/uiaHelper');
function parseRect(out) {
  if (!out) return null;
  const p = out.split(',').map((n) => parseInt(n, 10));
  if (p.length !== 4 || !p.every(Number.isFinite) || p[3] <= 0) return null;
  const [left, top, width, height] = p;
  const phys = { x: left + width, y: top + Math.round(height / 2) };
  // Physical px → DIP, as _checkSelection does with screenToDipPoint.
  let d = phys;
  try { d = screen.screenToDipPoint(phys); } catch {}
  return { x: d.x, y: d.y, phys };
}
const { firstPlausible, implausibleEnd } = require('../lib/quickDotPlace');
async function probes(text, g) {
  const [sel, caret, ia2] = await Promise.all([
    uia.run('selection-rect', [], { timeout: 3000, maxBuffer: 256 }).then(parseRect),
    uia.run('caret-rect', [], { timeout: 1500, maxBuffer: 256 }).then(parseRect),
    uia.run('ia2-selrect', [], { timeout: 1800, maxBuffer: 256 }).then(parseRect),
  ]);
  let find = null;
  if (text) {
    const tail = text.length > 200 ? text.slice(-200) : text;
    // As lib/winFocus.js findTextRect: near the gesture, except for Ctrl+A.
    const args = [Buffer.from(tail, 'utf8').toString('base64')];
    if (g.source !== 'ctrla' && g.gesture) args.push(String(Math.round(g.gesture.x)), String(Math.round(g.gesture.y)));
    find = parseRect(await uia.run('findtext-rect', args, { timeout: 2500, maxBuffer: 256 }));
  }
  // ipc/magicDot.js _checkSelection on Windows: selection-rect, then ia2, then
  // caret-rect, each only if the gesture vouches for it (in physical px, as the
  // app checks); findtext only when none is left.
  let displays = null;
  try { displays = screen.getAllDisplays().map((d) => screen.dipToScreenRect(null, d.bounds)); } catch {}
  const ctx = { source: g.source, bounds: g.bounds, gesture: g.gesture, displays, window: null };
  const as = (r, via) => (r ? { end: r.phys, via, at: r } : null);
  const { pick, rejected } = firstPlausible([as(sel, 'selection-rect'), as(ia2, 'ia2'), as(caret, 'caret-rect')], ctx);
  let pickName = pick ? pick.via : null, at = pick ? pick.at : null;
  if (!pick && find) {
    const why = implausibleEnd(find.phys, ctx);
    if (why) rejected.push({ via: 'findtext', why });
    else { pickName = 'findtext'; at = find; }
  }
  return { sel, caret, ia2, find, pickName, pick: at, rejected };
}

// ── Gestures ────────────────────────────────────────────────────────────────
let win = null;
const js = (code) => win.webContents.executeJavaScript(code);
const toScreen = (p) => { const c = win.getContentBounds(); return { x: c.x + p.x, y: c.y + p.y }; };
const mid = (r) => ({ x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2 });

// Each starts from a fresh page with the caret in the message box, as while chatting.
async function fresh(page = PAGE) {
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  win.show(); win.focus();
  await sleep(500);
  const end = await js('__composerEnd()');
  await click(toScreen({ x: end.right - 2, y: (end.top + end.bottom) / 2 }));
  await sleep(250);
}

// What the app knows of a gesture, in physical px as uiohook reports it: the
// click or release point, and a drag's box (ipc/magicDot.js mouseup handler).
const clickOf = (p) => ({ source: 'mouse', gesture: phys(p), bounds: null });
function dragOf(a, b) {
  const pa = phys(a), pb = phys(b);
  return {
    source: 'mouse', gesture: pb,
    bounds: { leftX: Math.min(pa.x, pb.x), rightX: Math.max(pa.x, pb.x), topY: Math.min(pa.y, pb.y), bottomY: Math.max(pa.y, pb.y) },
  };
}
const GESTURES = [
  {
    name: 'double-click a word in a message',
    run: async () => {
      const w = (await js('__words(1)')).find((q) => q.w === 'quarterly');
      const p = toScreen(mid(w));
      await doubleClick(p);
      return clickOf(p);
    },
  },
  {
    name: 'drag across part of a line',
    run: async () => {
      const ws = await js('__words(1)');
      const a = ws.find((q) => q.w === 'look'), b = ws.find((q) => q.w === 'numbers');
      const pa = toScreen({ x: a.left + 1, y: mid(a).y }), pb = toScreen({ x: b.right - 1, y: mid(b).y });
      await drag(pa, pb);
      return dragOf(pa, pb);
    },
  },
  {
    name: 'drag down two lines, ending at the left',
    run: async () => {
      const ws = await js('__words(4)');
      const lines = [...new Set(ws.map((q) => Math.round(q.top)))];
      const first = ws.filter((q) => Math.round(q.top) === lines[0]);
      const third = ws.filter((q) => Math.round(q.top) === lines[Math.min(2, lines.length - 1)]);
      const a = first[first.length - 2], b = third[1];
      const pa = toScreen(mid(a)), pb = toScreen({ x: b.right - 1, y: mid(b).y });
      await drag(pa, pb);
      return dragOf(pa, pb);
    },
  },
  {
    name: 'drag up, ending at a word start',
    run: async () => {
      const ws = await js('__words(3)');
      const a = ws.find((q) => q.w === 'Thursday'), b = ws.find((q) => q.w === 'design');
      const pa = toScreen({ x: a.right - 1, y: mid(a).y }), pb = toScreen({ x: b.left + 1, y: mid(b).y });
      await drag(pa, pb);
      return dragOf(pa, pb);
    },
  },
  {
    name: 'double-click a word that repeats further down',
    run: async () => {
      const w = (await js('__words(5)')).find((q) => q.w === 'Sounds');
      const p = toScreen(mid(w));
      await doubleClick(p);
      return clickOf(p);
    },
  },
  {
    name: 'click a message, Ctrl+A',
    run: async () => {
      const w = (await js('__words(3)')).find((q) => q.w === 'review');
      await click(toScreen(mid(w)));
      await sleep(150);
      await ctrlA();
      return { source: 'ctrla', gesture: null, bounds: null };
    },
    // Chromium's getSelection() cannot say where this ends: it answers a
    // collapsed range at the first text, with the whole page highlighted
    // (checked in Chromium). The highlight's last text is the message box's;
    // the accessibility selection ends at the last message. Either is the end.
    ends: async () => {
      const last = (await js(`__words(${MESSAGES.length - 1})`)).pop();
      const c = await js('__composerEnd()');
      return [
        { x: last.right, y: (last.top + last.bottom) / 2, label: 'the last message' },
        { x: c.right, y: (c.top + c.bottom) / 2, label: 'the message box' },
      ];
    },
  },
  {
    name: 'Ctrl+A in the message box',
    run: async () => { await ctrlA(); return { source: 'ctrla', gesture: null, bounds: null }; },
  },
  {
    name: 'double-click a word in a message that takes no focus',
    page: PAGE_NOFOCUS,
    run: async () => {
      const w = (await js('__words(2)')).find((q) => q.w === 'lunch.');
      const p = toScreen(mid(w));
      await doubleClick(p);
      return clickOf(p);
    },
  },
  {
    name: 'drag down two lines in a message that takes no focus',
    page: PAGE_NOFOCUS,
    run: async () => {
      const ws = await js('__words(4)');
      const lines = [...new Set(ws.map((q) => Math.round(q.top)))];
      const first = ws.filter((q) => Math.round(q.top) === lines[0]);
      const second = ws.filter((q) => Math.round(q.top) === lines[1]);
      const a = first[2], b = second[second.length - 3];
      const pa = toScreen({ x: a.left + 1, y: mid(a).y }), pb = toScreen({ x: b.right - 1, y: mid(b).y });
      await drag(pa, pb);
      return dragOf(pa, pb);
    },
  },
];

// The app's FIRST selection: Chromium builds its accessibility tree only once
// something asks, asynchronously. How long until IA2 sees a double-clicked word,
// asking as the app does (each ask may itself wait ~0.5 s for the tree)? After
// this the gestures below run against a warm tree, as every later selection does.
async function coldStart() {
  await fresh();
  const w = (await js('__words(1)')).find((q) => q.w === 'quarterly');
  await doubleClick(toScreen(mid(w)));
  await sleep(300);
  const t0 = Date.now();
  for (let ask = 1; ask <= 20; ask++) {
    const r = await uia.run('ia2-selrect', [], { timeout: 1800, maxBuffer: 256 }).then(parseRect).catch(() => null);
    if (r) { log(`cold start: IA2 saw the first selection on ask ${ask}, ${Date.now() - t0} ms after the first ask`); return; }
    await sleep(100);
  }
  log(`cold start: IA2 did not see the first selection in ${Date.now() - t0} ms`);
}

const fmt = (p) => (p ? `${Math.round(p.x)},${Math.round(p.y)}` : '-');
const off = (p, t) => (p && t ? { dx: Math.round(p.x - t.x), dy: Math.round(p.y - t.y) } : null);
const near = (o) => !!o && Math.abs(o.dx) <= TOL_X && Math.abs(o.dy) <= TOL_Y;

async function run() {
  if (process.platform !== 'win32') {
    // Off Windows only the page can be checked: select a word by script and
    // say where the page puts its end.
    win = new BrowserWindow({ ...WIN, show: false, webPreferences: { contextIsolation: true } });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE));
    const t = await js(`(() => { const t = document.querySelectorAll('.msg p')[1].firstChild, i = t.data.indexOf('quarterly');
      const r = document.createRange(); r.setStart(t, i); r.setEnd(t, i + 9); getSelection().removeAllRanges(); getSelection().addRange(r);
      return __truth(); })()`);
    log(`dry run on ${process.platform}: words in message 4 span ${new Set((await js('__words(4)')).map((q) => Math.round(q.top))).size} lines; a selected "quarterly" ends at ${fmt(t)} (page) ${JSON.stringify(t && t.text)}`);
    return true;
  }
  if (!uia.available()) { log('QuickMindUIA.exe not found — run node scripts/build-uia-helper.js first'); return false; }
  startInjector();
  win = new BrowserWindow({ ...WIN, show: false, webPreferences: { contextIsolation: true } });
  log(`electron ${process.versions.electron}, uia provider ${process.env.QD_PLACE_LEGACY === '1' ? 'OFF (legacy)' : 'on'}, scale ${screen.getPrimaryDisplay().scaleFactor}`);

  await coldStart();

  let pass = true;
  for (const g of GESTURES) {
    await fresh(g.page);
    const known = await g.run();
    await sleep(300);   // the app waits SELECTION_DELAY_MS (200) after the gesture
    const t = await js('__truth()');
    // The true end, or the ends the gesture allows when the page cannot say.
    const ends = t ? [toScreen(t)] : g.ends ? (await g.ends()).map((e) => ({ ...toScreen(e), label: e.label })) : [];
    const p = await probes(t && t.text, known);
    const offs = ends.map((e) => off(p.pick, e)).filter(Boolean);
    const o = offs.find(near) || offs[0] || null;
    const truth = ends[Math.max(0, offs.indexOf(o))] || null;
    const ok = ends.length ? near(o) : !p.pick;
    if (!ok) pass = false;
    log(`${ok ? 'ok  ' : 'OFF '} ${g.name}`);
    log(`       selection: ${t ? `${JSON.stringify(t.text.slice(0, 50))}${t.text.length > 50 ? '…' : ''} (${t.lines} line${t.lines === 1 ? '' : 's'}), ends at ${fmt(truth)}`
      : ends.length ? `not readable from the page; ends at ${ends.map((e) => `${e.label} ${fmt(e)}`).join(' or ')}` : 'none'}`);
    for (const [name, v] of [['selection-rect', p.sel], ['caret-rect', p.caret], ['ia2', p.ia2], ['findtext', p.find]]) {
      const d = off(v, truth);
      const no = p.rejected.find((r) => r.via === name);
      log(`       ${(p.pickName === name ? '→ ' : '  ') + name.padEnd(15)} ${fmt(v).padEnd(10)} ${d ? `off ${d.dx},${d.dy}${near(d) ? '' : '  ✗'}` : ''}${no ? `  (passed over: ${no.why})` : ''}`);
    }
  }
  log(`RESULT ${pass ? 'PASS' : 'FAIL'}${process.env.QD_PLACE_LEGACY === '1' ? ' (uia provider off)' : ''}`);
  if (injector) { try { await injector.terminate(); } catch {} }
  return pass;
}

app.on('window-all-closed', () => {});
app.whenReady().then(() => run()
  .then((pass) => setTimeout(() => app.exit(pass ? 0 : 1), 200))
  .catch((e) => { console.error('[place] error', e && e.stack || e); setTimeout(() => app.exit(1), 200); }));

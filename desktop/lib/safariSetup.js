'use strict';


const cp = require('child_process');
const { JS_AE_OFF_RE, AUTOMATION_DENIED_RE } = require('./appleEventsRefusal');

const PROBE_TIMEOUT_MS = 4000;
const WALK_TIMEOUT_MS = 20000;
const STATUS_TTL_MS = 30000;
const POLL_MS = 1000;
const POINT_TIMEOUT_MS = 120000;
const STEPS_TIMEOUT_MS = 180000;
const DONE_HOLD_MS = 1800;

const PROBE_SCRIPT = `if application "Safari" is not running then return "QMERR:notrunning"
tell application "Safari"
  set qmTarget to missing value
  try
    repeat with w in (every window)
      try
        repeat with t in (every tab of w)
          try
            if (URL of t) starts with "http" then
              set qmTarget to contents of t
              exit repeat
            end if
          end try
        end repeat
      end try
      if qmTarget is not missing value then exit repeat
    end repeat
  end try
  if qmTarget is missing value then
    try
      set qmTarget to current tab of front window
    on error
      return "QMERR:nowindow"
    end try
  end if
  try
    do JavaScript "1" in qmTarget
    return "OK"
  on error errMsg number errNum
    return "QMERR:" & errNum & " " & errMsg
  end try
end tell`;

function stateFromProbe(err, out) {
  if (err) return 'unknown';
  const s = String(out || '').trim();
  if (s.startsWith('OK')) return 'on';
  if (s === 'QMERR:notrunning') return 'not-running';
  if (!s.startsWith('QMERR:')) return 'unknown';
  if (AUTOMATION_DENIED_RE.test(s)) return 'automation';
  if (JS_AE_OFF_RE.test(s)) return 'off';
  return 'unknown';
}

function _osascript(args, timeoutMs) {
  return new Promise((resolve) => {
    try {
      cp.execFile('/usr/bin/osascript', args, { timeout: timeoutMs, maxBuffer: 1 << 20 }, (err, out) => {
        resolve({ err: err || null, out: String(out || '').trim() });
      });
    } catch (e) { resolve({ err: e, out: '' }); }
  });
}

async function probeSafariJs() {
  if (process.platform !== 'darwin') return 'unknown';
  const { err, out } = await _osascript(['-e', PROBE_SCRIPT], PROBE_TIMEOUT_MS);
  return stateFromProbe(err, out);
}

let _statusCache = { st: null, at: 0 };

async function safariJsAeStatus() {
  if (process.platform !== 'darwin') return 'granted';
  const now = Date.now();
  if (_statusCache.at && now - _statusCache.at < STATUS_TTL_MS) return _statusCache.st;
  let st = null;
  try {
    const auto = require('./automationPermission');
    const a = auto.check(auto.TARGETS.safari.bundleId);
    if (a === 'not-running') st = 'not-running';
    else if (a === 'denied' || a === 'not-determined') st = 'unknown';
  } catch {}
  if (!st) {
    const s = await probeSafariJs();
    st = s === 'on' ? 'granted' : s === 'off' ? 'off' : s === 'not-running' ? 'not-running' : 'unknown';
  }
  _statusCache = { st, at: now };
  return st;
}

function _remember(st) { _statusCache = { st, at: Date.now() }; }

const JXA_HELPERS = `
ObjC.import('Cocoa');
var SE = Application('System Events');
var DEV_FEATURES_RE = /Show (features for web developers|Develop menu)/i;
var JS_AE_RE = /JavaScript from Apple Events/i;
var DEV_PANE_RE = /^Develop(er)?$/;
function qmName(el) {
  var n = '';
  try { n = el.name() || ''; } catch (e) {}
  if (!n) { try { n = el.title() || ''; } catch (e) {} }
  if (!n) { try { n = el.description() || ''; } catch (e) {} }
  return String(n || '');
}
function qmProc() {
  try { var p = SE.processes.byName('Safari'); p.name(); return p; } catch (e) { return null; }
}
function qmToolbarButtons(w) {
  try { return w.toolbars[0].buttons(); } catch (e) { return []; }
}
// The Settings window is the one whose toolbar has General and Advanced; its
// title is whichever pane is showing, so it cannot be found by name.
function qmSettingsWindow(proc) {
  var wins = [];
  try { wins = proc.windows(); } catch (e) {}
  for (var i = 0; i < wins.length; i++) {
    var names = qmToolbarButtons(wins[i]).map(qmName);
    if (names.indexOf('Advanced') !== -1 && names.indexOf('General') !== -1) return wins[i];
  }
  return null;
}
function qmButton(w, re) {
  var bs = qmToolbarButtons(w);
  for (var i = 0; i < bs.length; i++) if (re.test(qmName(bs[i]))) return bs[i];
  return null;
}
function qmCheckbox(root, re, depth) {
  if (depth > 7) return null;
  var cbs = [];
  try { cbs = root.checkboxes(); } catch (e) {}
  for (var i = 0; i < cbs.length; i++) if (re.test(qmName(cbs[i]))) return cbs[i];
  var kinds = ['groups', 'scrollAreas', 'tabGroups', 'splitGroups'];
  for (var k = 0; k < kinds.length; k++) {
    var kids = [];
    try { kids = root[kinds[k]](); } catch (e) {}
    for (var j = 0; j < kids.length; j++) { var f = qmCheckbox(kids[j], re, depth + 1); if (f) return f; }
  }
  return null;
}
function qmWait(fn, secs) {
  var end = Date.now() + secs * 1000;
  var v = fn();
  while (!v && Date.now() < end) { delay(0.15); v = fn(); }
  return v;
}
function qmRect(el) {
  try { var p = el.position(), s = el.size(); return { x: p[0], y: p[1], w: s[0], h: s[1] }; } catch (e) { return null; }
}
`;

const WALK_JXA = JXA_HELPERS + `
function run(argv) {
  var park = argv[0] === 'park';
  var out = { ok: false, step: 'start', ticked: false, parked: false };
  function done(o) { for (var k in o) out[k] = o[k]; return JSON.stringify(out); }
  var proc = qmProc();
  if (!proc) return done({ step: 'no-safari' });
  try { proc.frontmost = true; } catch (e) {}
  delay(0.3);

  var w = qmSettingsWindow(proc);
  if (!w) {
    var opened = false;
    try {
      var items = proc.menuBars[0].menuBarItems.byName('Safari').menus[0].menuItems();
      for (var i = 0; i < items.length; i++) {
        if (/^(Settings|Preferences)(\\u2026|\\.\\.\\.)$/.test(qmName(items[i]))) { items[i].click(); opened = true; break; }
      }
    } catch (e) {}
    // The shortcut goes to whatever is frontmost, so only while that is Safari.
    if (!opened) {
      try { if (proc.frontmost()) { SE.keystroke(',', { using: 'command down' }); opened = true; } } catch (e) {}
    }
    w = qmWait(function () { return qmSettingsWindow(proc); }, 4);
  }
  if (!w) return done({ step: 'settings' });
  out.win = qmRect(w);

  var dev = qmButton(w, DEV_PANE_RE);
  if (!dev) {
    var adv = qmButton(w, /^Advanced$/);
    if (!adv) return done({ step: 'advanced' });
    try { adv.click(); } catch (e) {}
    delay(0.4);
    w = qmSettingsWindow(proc) || w;
    var show = qmWait(function () { return qmCheckbox(w, DEV_FEATURES_RE, 0); }, 2);
    if (!show) return done({ step: 'devfeatures' });
    var v = 0;
    try { v = show.value(); } catch (e) {}
    if (!v) { try { show.click(); out.ticked = true; } catch (e) {} }
    dev = qmWait(function () { var ww = qmSettingsWindow(proc); return ww ? qmButton(ww, DEV_PANE_RE) : null; }, 2.5);
    if (!dev) return done({ step: 'devpane' });
  }
  try { dev.click(); } catch (e) {}
  delay(0.4);
  w = qmSettingsWindow(proc) || w;
  var box = qmWait(function () { return qmCheckbox(w, JS_AE_RE, 0); }, 2.5);
  if (!box) return done({ step: 'checkbox' });
  // A Settings window animates its height when the pane changes, and the box
  // can be found before that settles. Measure after it has.
  delay(0.3);
  out.win = qmRect(w);
  var rect = qmRect(box);
  var on = 0;
  try { on = box.value(); } catch (e) {}
  if (on) return done({ ok: true, step: 'already', already: true, box: rect });

  // Park the pointer on the box itself: the left end of the control, where the
  // square is, since the control's frame runs on under its label. Two small
  // moves, because hover tracking can ignore a pointer that only teleports.
  if (park && rect) {
    try {
      var cx = rect.x + Math.min(8, rect.w / 2), cy = rect.y + rect.h / 2;
      var mv = function (x, y) {
        var e = $.CGEventCreateMouseEvent($(), $.kCGEventMouseMoved, $.CGPointMake(x, y), $.kCGMouseButtonLeft);
        $.CGEventPost($.kCGHIDEventTap, e);
      };
      mv(cx - 4, cy); delay(0.07); mv(cx, cy);
      out.parked = true;
    } catch (e) {}
  }
  return done({ ok: true, step: 'pointing', already: false, box: rect });
}
`;

const READ_JXA = JXA_HELPERS + `
function run() {
  var proc = qmProc();
  if (!proc) return 'none';
  var w = qmSettingsWindow(proc);
  if (!w) return 'none';
  var box = qmCheckbox(w, JS_AE_RE, 0);
  if (!box) return 'nobox';
  var sheets = 0;
  try { sheets = w.sheets().length; } catch (e) {}
  var v = 0;
  try { v = box.value(); } catch (e) {}
  return (v ? 'on' : 'off') + (sheets ? '+sheet' : '');
}
`;

const CLOSE_JXA = JXA_HELPERS + `
function run() {
  var proc = qmProc();
  if (!proc) return 'no-safari';
  var w = qmSettingsWindow(proc);
  if (!w) return 'no-window';
  var bs = [];
  try { bs = w.buttons(); } catch (e) {}
  for (var i = 0; i < bs.length; i++) {
    var sr = '';
    try { sr = bs[i].subrole(); } catch (e) {}
    if (sr === 'AXCloseButton') { try { bs[i].click(); return 'closed'; } catch (e) { return 'click-failed'; } }
  }
  return 'no-button';
}
`;

function parseWalk(err, out) {
  if (err) return { ok: false, step: 'error' };
  try {
    const r = JSON.parse(String(out || '').trim());
    return r && typeof r === 'object' ? r : { ok: false, step: 'error' };
  } catch { return { ok: false, step: 'error' }; }
}

async function _walkToCheckbox() {
  const { err, out } = await _osascript(['-l', 'JavaScript', '-e', WALK_JXA, 'park'], WALK_TIMEOUT_MS);
  if (err) console.warn(`[safari-setup] walking Safari's Settings failed: ${String((err && err.message) || err).split('\n')[0].slice(0, 160)}`);
  return parseWalk(err, out);
}

async function _readCheckbox() {
  const { err, out } = await _osascript(['-l', 'JavaScript', '-e', READ_JXA], 6000);
  return err ? 'error' : (out || 'error');
}

async function _closeSettings() {
  const { out } = await _osascript(['-l', 'JavaScript', '-e', CLOSE_JXA], 6000);
  return out;
}

function _launchSafari() {
  return new Promise((resolve) => {
    try { cp.execFile('/usr/bin/open', ['-a', 'Safari'], { timeout: 8000 }, () => resolve()); }
    catch { resolve(); }
  });
}

function _safariWindow() {
  return new Promise((resolve) => {
    try { require('./macWindowProbe').findWindow(['Safari'], (b) => resolve(b || null)); }
    catch { resolve(null); }
  });
}

const COPY = {
  point: {
    title: 'Tick “Allow JavaScript from Apple Events”',
    sub: 'Your pointer is already on it. If Safari asks you to confirm, go ahead.',
  },
  retick: {
    title: 'Untick it, then tick it again',
    sub: '“Allow JavaScript from Apple Events” shows as on, but Safari isn’t allowing it yet.',
  },
  steps: {
    title: 'Turn on one Safari setting',
    steps: [
      'Safari ▸ Settings ▸ Advanced: tick “Show features for web developers”',
      'Settings ▸ Developer: tick “Allow JavaScript from Apple Events”',
    ],
    sub: 'QuickMind will notice the moment it’s on.',
  },
  ticked: 'QuickMind turned on Safari’s web developer features so this setting shows.',
  done: { title: 'Names are on', sub: 'QuickMind can now see who’s speaking in Google Meet in Safari.' },
  already: { title: 'Already on', sub: 'QuickMind can see who’s speaking in Google Meet in Safari.' },
};

let _flow = null;

function _endFlow(flow, why) {
  if (!flow || flow.ended) return;
  flow.ended = true;
  clearInterval(flow.poll); flow.poll = null;
  clearTimeout(flow.timeout); flow.timeout = null;
  if (_flow === flow) _flow = null;
  console.log(`[safari-setup] ${why}`);
}

function _coach() { return require('./pointCoach'); }

function _succeed(flow, already) {
  if (flow.ended) return;
  _endFlow(flow, already ? 'already on' : 'turned on (probe verified)');
  _remember('granted');
  const coach = _coach();
  const copy = already ? COPY.already : COPY.done;
  if (flow.token) coach.update(flow.token, { mode: 'done', ...copy });
  else flow.token = coach.show({ mode: 'done', ...copy });
  const token = flow.token;
  setTimeout(async () => {
    if (flow.walked) { try { console.log(`[safari-setup] closing Safari Settings: ${await _closeSettings()}`); } catch {} }
    coach.hide(token);
    if (flow.source === 'settings') { try { require('./windowManager').activateMainWindow(); } catch {} }
  }, DONE_HOLD_MS);
}

function watchStep(s, { probe, box, mode }) {
  if (probe === 'on') return { s, act: 'done' };
  if (box == null) return { s, act: 'wait' };
  const next = {
    gone: box === 'none' ? s.gone + 1 : 0,
    boxOn: (probe === 'unknown' && box === 'on') ? s.boxOn + 1 : 0,
  };
  if (next.gone >= 2 && mode === 'point') return { s: next, act: 'gone' };
  if (next.boxOn >= 2) return { s: next, act: 'done' };
  return { s: next, act: 'wait' };
}

function _watch(flow, timeoutMs) {
  let busy = false, tick = 0, s = { gone: 0, boxOn: 0 };
  flow.poll = setInterval(async () => {
    if (busy || flow.ended) return;
    busy = true;
    try {
      tick += 1;
      const probe = await probeSafariJs();
      if (flow.ended) return;
      const box = (probe !== 'on' && tick % 2 === 0) ? await _readCheckbox() : null;
      if (flow.ended) return;
      const step = watchStep(s, { probe, box, mode: flow.mode });
      s = step.s;
      if (step.act === 'done') _succeed(flow, false);
      else if (step.act === 'gone') {
        _coach().hide(flow.token);
        _endFlow(flow, 'Safari Settings was closed before the box was ticked');
      }
    } catch {} finally { busy = false; }
  }, POLL_MS);
  flow.timeout = setTimeout(() => {
    _coach().hide(flow.token);
    _endFlow(flow, `not turned on within ${Math.round(timeoutMs / 1000)}s — card dismissed`);
  }, timeoutMs);
}

async function startSafariSetup({ source = 'settings' } = {}) {
  if (process.platform !== 'darwin') return { ok: false, outcome: 'unsupported' };
  if (_flow && _flow.starting) return { ok: true, outcome: 'busy' };
  if (_flow) { _coach().hide(_flow.token); _endFlow(_flow, 'restarted'); }
  const flow = _flow = { source, starting: true, ended: false, walked: false, token: null, mode: null, poll: null, timeout: null };
  try { return await _start(flow); }
  catch (e) {
    console.warn(`[safari-setup] failed: ${e && e.message}`);
    _endFlow(flow, 'error');
    return { ok: false, outcome: 'error' };
  } finally { flow.starting = false; }
}

async function _start(flow) {
  const auto = require('./automationPermission');
  const bid = auto.TARGETS.safari.bundleId;
  let a = auto.check(bid);
  if (a === 'not-running') {
    await _launchSafari();
    for (let i = 0; i < 12 && a === 'not-running'; i++) { await new Promise((r) => setTimeout(r, 500)); a = auto.check(bid); }
  }
  if (a === 'not-determined') a = await auto.requestPrompt('safari');
  if (a === 'denied') return _automationDenied(flow);

  const pre = await probeSafariJs();
  if (pre === 'automation') return _automationDenied(flow);
  if (pre === 'on') { _succeed(flow, true); return { ok: true, outcome: 'already' }; }

  const walk = await _walkToCheckbox();
  flow.walked = walk.step !== 'no-safari' && walk.step !== 'settings' && walk.step !== 'error';
  console.log(`[safari-setup] walk: ${walk.step}${walk.ticked ? ', ticked "Show features for web developers"' : ''}${walk.parked ? ', pointer parked' : ''}`);
  if (flow.ended) return { ok: false, outcome: 'cancelled' };
  const note = walk.ticked ? COPY.ticked : '';
  const coach = _coach();
  const onClose = () => _endFlow(flow, 'dismissed');

  if (walk.ok && walk.already) {
    if (pre !== 'off' || (await probeSafariJs()) !== 'off') { _succeed(flow, true); return { ok: true, outcome: 'already' }; }
    flow.mode = 'point';
    flow.token = coach.show({ mode: 'point', ...COPY.retick, note, target: walk.box || null, anchor: walk.win || null }, { onClose });
    _watch(flow, POINT_TIMEOUT_MS);
    return { ok: true, outcome: 'pointing' };
  }
  if (walk.ok && walk.box) {
    flow.mode = 'point';
    flow.token = coach.show({ mode: 'point', ...COPY.point, note, target: walk.box, anchor: walk.win || null }, { onClose });
    _watch(flow, POINT_TIMEOUT_MS);
    return { ok: true, outcome: 'pointing' };
  }

  console.log(`[safari-setup] could not reach the checkbox (stopped at: ${walk.step}) — showing the steps instead`);
  flow.mode = 'steps';
  const anchor = walk.win || await _safariWindow();
  flow.token = coach.show({ mode: 'steps', ...COPY.steps, note, target: null, anchor }, { onClose });
  _watch(flow, STEPS_TIMEOUT_MS);
  return { ok: true, outcome: 'steps' };
}

function _automationDenied(flow) {
  try { require('./settingsPane').openPrivacyPane('Privacy_Automation'); } catch {}
  _endFlow(flow, 'Automation for Safari is off — opened System Settings ▸ Privacy & Security ▸ Automation');
  return { ok: false, outcome: 'automation' };
}

module.exports = {
  startSafariSetup,
  safariJsAeStatus,
  probeSafariJs,
  stateFromProbe,
  parseWalk,
  watchStep,
  COPY,
  PROBE_SCRIPT,
  WALK_JXA,
  READ_JXA,
  CLOSE_JXA,
};

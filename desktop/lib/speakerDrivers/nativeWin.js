'use strict';


const parse = require('./parse');
const { TARGETS, markersFor, exeMatches, titleMatches, exeBasename } = require('./targets');

const MAX_SPAWNS = 4;
const ONE_SHOT_TIMEOUT_MS = 1400;
const STUCK_MS = 15000;
const DUMP_TIMEOUT_MS = 8000;
const DUMP_MAX_NODES = 1500;
const DUMP_MAX_DEPTH = 12;
const DISCOVERY_DUMP_MS = 2500;
const DISCOVERY_MAX_MS = 8 * 60 * 1000;

const NATIVE_WALK = Object.freeze({ maxNodes: 1500, maxDepth: 12, budgetMs: 600 });
const BROWSER_WALK = Object.freeze({ maxNodes: 2500, maxDepth: 20, budgetMs: 700 });

const _int = (v, dflt) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : dflt);

function findTargetWindow(target, cfg = {}, windows) {
  if (!target) return null;
  let wins = windows;
  if (!wins) {
    try { wins = require('../winEnum').getVisibleWindows() || []; } catch { return null; }
  }
  const titleRe = parse.compileRegex(cfg.windowTitleRegex);
  const titleOk = titleRe ? (t) => titleRe.test(t) : (t) => titleMatches(target, t);
  let best = null;
  for (const w of wins) {
    if (!w || !exeMatches(target, w.exePath)) continue;
    if (!titleOk(String(w.title || ''))) continue;
    const area = (Number(w.width) || 0) * (Number(w.height) || 0);
    if (!best || area > best.area) best = { hwnd: String(w.hwnd), title: w.title, exePath: w.exePath, area };
  }
  return best;
}

function speakerArgs(cfg = {}, { classes = true, walk = NATIVE_WALK } = {}) {
  const cls = classes ? parse.classTokens(cfg.speakingClasses || []) : [];
  const kinds = Array.isArray(cfg.participantControlTypes) ? cfg.participantControlTypes.filter(Boolean) : [];
  const str = (v) => (typeof v === 'string' && v.trim() ? v : '-');
  return [
    str(cfg.speakingNameRegex),
    str(cfg.mutedNameRegex),
    cls.length ? cls.join(',') : '-',
    str(cfg.participantNameRegex),
    String(_int(cfg.maxNodes, walk.maxNodes)),
    String(_int(cfg.maxDepth, walk.maxDepth)),
    String(_int(cfg.budgetMs, walk.budgetMs)),
    kinds.length ? kinds.join(',') : '-',
  ];
}

function runLines(helper, command, args, timeoutMs) {
  return new Promise((resolve) => {
    const lines = [];
    let done = false;
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(lines);
    };
    let handle = null;
    try {
      handle = helper.spawnWatch(command, args, {
        onLine: (parsed) => { if (parsed && typeof parsed === 'object') lines.push(parsed); },
        onExit: () => finish(),
      });
    } catch { handle = null; }
    if (!handle) { finish(); return; }
    timer = setTimeout(() => {
      try { handle.stop(); } catch {}
      const grace = setTimeout(finish, 1800);
      if (grace.unref) grace.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();
  });
}

function createNativeWinDriver(target, markers, deps = {}) {
  if (!target || target.driver !== 'nativeWin') throw new Error('nativeWin: not a Windows UIA target');
  const source = target.source;
  const cfg = { ...markersFor(target, markers) };
  const helper = deps.helper || require('../uiaHelper');
  const findWindow = deps.findWindow || ((c) => findTargetWindow(target, c));
  const now = deps.now || Date.now;
  const tag = `[speakers:${source}]`;
  const walk = target.browser ? BROWSER_WALK : NATIVE_WALK;

  const intervalMs = _int(cfg.intervalMs, 800);
  const staleMs = _int(cfg.staleMs, 4000);
  let classesConfigured = parse.classTokens(cfg.speakingClasses || []).length > 0;
  const createdAt = now();
  let lastDumpAt = 0;
  let dumpBusy = false;
  let saidNoIa2 = false;
  let lastTiles = null;

  let watch = null;
  let watchHwnd = null;
  let spawns = 0;
  let crashes = 0;
  let ia2Disabled = false;
  let last = null;
  let lastLineAt = 0;
  let closed = false;
  let status = { state: 'looking', why: 'starting', app: target.app };
  const setStatus = (s) => { status = { app: target.app, ...s, at: now() }; };

  const useClasses = () => classesConfigured && !ia2Disabled;
  const args = () => speakerArgs(cfg, { classes: useClasses(), walk });

  function stopWatch() {
    if (watch) { try { watch.stop(); } catch {} }
    watch = null;
    watchHwnd = null;
  }

  function ensureWatch(hwnd) {
    if (watch && watch.alive() && watchHwnd === hwnd) return;
    stopWatch();
    if (spawns >= MAX_SPAWNS) return;
    spawns++;
    const watchArgs = [hwnd, String(intervalMs), ...args()];
    let handle = null;
    const onLine = (parsed) => {
      lastLineAt = now();
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.error) return;
      const sample = parse.sampleFromSpeakersJson(parsed, cfg);
      if (sample) last = { sample, at: now(), hwnd };
    };
    const onExit = ({ code, stopped }) => {
      if (watch === handle) { watch = null; watchHwnd = null; }
      if (stopped || closed) return;
      if (code !== 0 && code != null) crashes++;
      if (crashes >= 2 && classesConfigured && !ia2Disabled) {
        ia2Disabled = true;
        console.warn(`${tag} helper exited abnormally twice with class markers configured — dropping IAccessible2 class matching for this meeting (UIA names only). Check the speakingClasses markers and the helper build.`);
      }
    };
    try { handle = helper.spawnWatch('speakers-watch', watchArgs, { onLine, onExit }); } catch { handle = null; }
    if (!handle) return;
    watch = handle;
    watchHwnd = hwnd;
    lastLineAt = now();
  }

  async function oneShot(hwnd) {
    let out = null;
    try {
      out = await helper.run('speakers', [hwnd, ...args()], { timeout: ONE_SHOT_TIMEOUT_MS, maxBuffer: 1 << 20 });
    } catch { out = null; }
    if (out == null) {
      if (useClasses() && ++crashes >= 2) {
        ia2Disabled = true;
        console.warn(`${tag} one-shot helper failed twice with class markers configured — dropping class matching for this meeting.`);
      }
      return null;
    }
    if (!out) return null;
    let json = null;
    try { json = JSON.parse(out); } catch { return null; }
    return parse.sampleFromSpeakersJson(json, cfg);
  }

  function kickDiscovery(hwnd) {
    const t = now();
    if (classesConfigured || dumpBusy || closed) return;
    if (t - createdAt >= DISCOVERY_MAX_MS || t - lastDumpAt < DISCOVERY_DUMP_MS) return;
    dumpBusy = true;
    lastDumpAt = t;
    const dumpDepth = target.browser ? Math.max(DUMP_MAX_DEPTH, walk.maxDepth) : DUMP_MAX_DEPTH;
    const dumpNodes = target.browser ? Math.max(DUMP_MAX_NODES, walk.maxNodes) : DUMP_MAX_NODES;
    Promise.resolve()
      .then(() => runLines(helper, 'ax-dump', [hwnd, String(dumpNodes), String(dumpDepth)], DUMP_TIMEOUT_MS))
      .then((lines) => {
        const ia2 = (lines || []).find((l) => l && l.kind === 'ia2' && Array.isArray(l.nodes)) || null;
        if (!ia2) {
          if (!saidNoIa2) { saidNoIa2 = true; console.log(`${tag} no IAccessible2 tree from the helper — the speaking indicator cannot be discovered on this machine`); }
          return;
        }
        const s = parse.sampleFromUiaNodes(ia2.nodes, cfg);
        if (s && Array.isArray(s.tiles) && s.tiles.length) lastTiles = { tiles: s.tiles, at: now() };
      })
      .catch(() => {})
      .then(() => { dumpBusy = false; });
  }

  function withTiles(sample) {
    if (!sample || !lastTiles || now() - lastTiles.at > 5000) return sample;
    return { ...sample, tiles: lastTiles.tiles };
  }

  return {
    source,
    target,

    async poll() {
      if (closed) return null;
      let ok = false;
      try { ok = !!helper.available(); } catch { ok = false; }
      if (!ok) { setStatus({ state: 'looking', why: 'unreadable' }); return null; }
      const win = findWindow(cfg);
      if (!win || !win.hwnd) {
        setStatus({ state: 'looking', why: 'no-call-title', browser: !!target.browser });
        return null;
      }
      const hwnd = String(win.hwnd);
      const where = exeBasename(win.exePath);
      const reading = (sample) => {
        if (sample) setStatus({ state: 'reading', where, kind: 'window', title: win.title || '' });
        return sample;
      };
      ensureWatch(hwnd);
      kickDiscovery(hwnd);
      const t = now();
      if (watch && watch.alive()) {
        if (last && last.hwnd === hwnd && t - last.at <= staleMs) return reading(withTiles(last.sample));
        if (lastLineAt && t - lastLineAt > STUCK_MS) {
          console.warn(`${tag} watch silent for ${t - lastLineAt} ms — restarting it`);
          stopWatch();
        }
        return null;
      }
      const one = await oneShot(hwnd);
      if (!one) setStatus({ state: 'looking', why: 'unreadable', where });
      return reading(withTiles(one));
    },

    async dump() {
      let ok = false;
      try { ok = !!helper.available(); } catch { ok = false; }
      if (!ok) return null;
      const win = findWindow(cfg);
      if (!win || !win.hwnd) return null;
      const dumpDepth = target.browser ? Math.max(DUMP_MAX_DEPTH, walk.maxDepth) : DUMP_MAX_DEPTH;
      const dumpNodes = target.browser ? Math.max(DUMP_MAX_NODES, walk.maxNodes) : DUMP_MAX_NODES;
      const lines = await runLines(helper, 'ax-dump',
        [String(win.hwnd), String(_int(cfg.dumpMaxNodes, dumpNodes)), String(_int(cfg.dumpMaxDepth, dumpDepth))],
        DUMP_TIMEOUT_MS);
      const uia = lines.find((l) => l.kind === 'uia' && Array.isArray(l.nodes)) || null;
      const ia2 = lines.find((l) => l.kind === 'ia2' && Array.isArray(l.nodes)) || null;
      if (!uia && !ia2) return null;
      const nodes = [...(uia ? uia.nodes : []), ...(ia2 ? ia2.nodes : [])];
      return {
        source,
        app: target.app,
        hwnd: String(win.hwnd),
        title: (uia || ia2).title || win.title || '',
        exePath: win.exePath || '',
        partial: !!((uia && uia.partial) || (ia2 && ia2.partial)),
        ia2Available: !!ia2,
        counts: { uia: uia ? uia.nodes.length : 0, ia2: ia2 ? ia2.nodes.length : 0 },
        markers: cfg,
        nodes,
        sample: parse.sampleFromUiaNodes(nodes, cfg),
      };
    },

    async close() {
      closed = true;
      stopWatch();
    },

    setSpeakingClasses(list) {
      cfg.speakingClasses = parse.classTokens(Array.isArray(list) ? list : []);
      classesConfigured = cfg.speakingClasses.length > 0;
      ia2Disabled = false;
      crashes = 0;
      if (spawns >= MAX_SPAWNS) spawns = MAX_SPAWNS - 1;
      stopWatch();
      return true;
    },

    status() { return { ...status }; },

    _state() { return { spawns, crashes, ia2Disabled, watching: !!(watch && watch.alive()), last, classesConfigured, speakingClasses: cfg.speakingClasses }; },
  };
}

module.exports = {
  createNativeWinDriver,
  findTargetWindow,
  speakerArgs,
  runLines,
  NATIVE_WALK,
  BROWSER_WALK,
  TARGETS,
};

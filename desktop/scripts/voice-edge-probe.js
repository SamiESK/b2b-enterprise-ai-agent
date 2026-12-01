// voice-edge-probe — how much of what you say reaches transcription, from
// the key going down to the key coming up, measured on the REAL pill page
// (mini-strip.html: floating-btn.js, lib/readyMic.js, MediaRecorder, the
// stream flush) in headless Chromium. ADR 0035 has the numbers it produced.
//
// A fake microphone plays a tone whose pitch rises 1000 Hz per second from
// 300 Hz, so the pitch of any captured sound says WHEN in the utterance it was
// said. Each scenario presses the hotkey (what lib/shortcuts.js sends, with
// the key's own time), speaks, releases, decodes every byte the page sent
// towards Deepgram and fits a line through the pitch:
//   cut     ms of speech lost after the key (negative: kept from before it)
//   end     ms of speech lost at the end
//   holes   ms missing in the middle
//   sound+  when the start sound played, ms after the key
// The analysis reads 0–18 ms at a sudden onset that falls in the first few
// frames of a recording; speech that starts 30 ms or more after the key reads 0.
//
// Knobs per scenario: OPEN_MS (the device's open time), SPEAK_AT (ms after the
// key; negative = before it), LATE_MS (main's message reaching the pill after
// the key), MODE, STREAM_MS (socket ready), READY (the setting), LABEL (the
// device's name: "(Bluetooth)" is never kept open), SOFT_MS/SOFT_LEVEL.
//
// Needs Playwright's Chromium (not a dependency of the app):
//   node scripts/voice-edge-probe.js [name filter] [--runs N]
//   QM_DESKTOP=/path/to/other/checkout/desktop node scripts/voice-edge-probe.js
/* global window, document, MediaStream, MediaRecorder, OfflineAudioContext, AudioContext */
// (INIT and ANALYSE run in the page, not in Node.)
const { chromium } = require('playwright');
const path = require('path');

const PAGE = 'file://' + path.resolve(process.env.QM_DESKTOP || path.join(__dirname, '..'), 'mini-strip.html');

const INIT = (cfg) => {
  const cbs = {};
  window.__cbs = cbs;
  window.__sent = [];
  window.__log = [];
  const ret = (v) => () => Promise.resolve(v);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const special = {
    startStream: () => sleep(cfg.STREAM_MS || 0).then(() => true),
    sendChunk: (ab) => { window.__sent.push(ab); },
    stopStream: () => { window.__log.push(['stopStream', performance.now()]); return Promise.resolve({ text: 'ok', confidence: 1 }); },
    abortStream: () => { window.__log.push(['abortStream', performance.now()]); },
    transcribeAudio: ret({ transcript: 'ok' }),
    getSettings: ret({ voiceMode: cfg.MODE }), getDictionary: ret([]), meetingStats: ret({}),
    localCleanup: ret({ text: 'ok' }), cleanDictation: ret({ text: 'ok' }),
    sendTranscript: () => { window.__log.push(['sendTranscript', performance.now()]); },
    micReadyInputs: ret({ enabled: cfg.READY === true, access: 'granted', onboarded: true }),
  };
  const api = new Proxy({}, {
    get(_t, name) {
      if (special[name]) return special[name];
      if (typeof name === 'string' && name.startsWith('on')) return (cb) => { cbs[name] = cb; };
      return () => undefined;
    },
  });
  window.floatAPI = api; window.stripAPI = api; window.electronAPI = api;

  // ── The world: one audio clock, one "mouth", one microphone ──
  const W = new AudioContext();
  window.__W = W;
  const dest = W.createMediaStreamDestination();
  window.__dest = dest;
  window.__speak = (atMs, durMs, softMs, softLevel, level) => {
    const t0 = W.currentTime + atMs / 1000;
    const osc = W.createOscillator();
    const g = W.createGain();
    osc.frequency.setValueAtTime(300, t0);
    osc.frequency.linearRampToValueAtTime(300 + durMs, t0 + durMs / 1000);   // 1000 Hz per second
    g.gain.value = 0;
    g.gain.setValueAtTime(softMs > 0 ? softLevel : level, t0);
    if (softMs > 0) g.gain.setValueAtTime(level, t0 + softMs / 1000);
    g.gain.setValueAtTime(0, t0 + durMs / 1000);
    osc.connect(g).connect(dest);
    osc.start(t0); osc.stop(t0 + durMs / 1000 + 0.05);
  };
  const LABEL = cfg.LABEL || 'MacBook Pro Microphone (Built-in)';
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Default - ' + LABEL, groupId: 'g1' }];
  navigator.mediaDevices.getUserMedia = async () => {
    window.__log.push(['gum-asked', performance.now()]);
    if (W.state !== 'running') await W.resume();
    await sleep(cfg.OPEN_MS || 0);
    window.__log.push(['gum-open', performance.now()]);
    const t = dest.stream.getAudioTracks()[0].clone();
    Object.defineProperty(t, 'label', { get: () => LABEL });
    return new MediaStream([t]);
  };
  // when the start sound plays, relative to the key
  window.__sounds = [];
  const hookSound = () => {
    if (!window.QMSound || window.QMSound.__hooked) return;
    const play = window.QMSound.play;
    window.QMSound.play = (...a) => { window.__sounds.push([a[1], Date.now()]); return play.apply(window.QMSound, a); };
    window.QMSound.__hooked = true;
  };
  document.addEventListener('DOMContentLoaded', hookSound);
  // The harness's own floor: the same recorder with nothing of the page in it.
  window.__control = (kind) => {
    let stream = dest.stream;
    if (kind === 'xctx') {
      const C = new AudioContext();
      const src = C.createMediaStreamSource(new MediaStream([dest.stream.getAudioTracks()[0].clone()]));
      const d2 = C.createMediaStreamDestination();
      src.connect(d2);
      stream = d2.stream;
    }
    const r = new MediaRecorder(stream, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 64000 });
    r.ondataavailable = (e) => { if (e.data.size) e.data.arrayBuffer().then((ab) => window.__sent.push(ab)); };
    r.start(100);
    window.__controlRec = r;
  };
  window.__controlStop = () => setTimeout(() => window.__controlRec.stop(), 300);
};

// Decode everything sent towards Deepgram; map decoded time to utterance time.
const ANALYSE = async () => {
  const parts = window.__sent;
  if (!parts.length) return { chunks: 0, segs: [] };
  const buf = await new Blob(parts, { type: 'audio/webm' }).arrayBuffer();
  let audio;
  try { audio = await new OfflineAudioContext(1, 48000, 48000).decodeAudioData(buf); } catch (e) { return { chunks: parts.length, decodeError: String(e), segs: [] }; }
  const x = audio.getChannelData(0); const sr = audio.sampleRate;
  const N = 1024, hop = Math.round(sr * 0.005);
  const hann = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
  const re = new Float64Array(N), im = new Float64Array(N);
  const fft = () => {
    for (let i = 1, j = 0; i < N; i++) {
      let bit = N >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= N; len <<= 1) {
      const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang), h = len >> 1;
      for (let i = 0; i < N; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < h; k++) {
          const a = i + k, b = a + h;
          const vr = re[b] * cr - im[b] * ci, vi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - vr; im[b] = im[a] - vi; re[a] += vr; im[a] += vi;
          const n = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = n;
        }
      }
    }
  };
  const pts = [];
  for (let i = 0; i + N < x.length; i += hop) {
    let s = 0;
    for (let j = 0; j < N; j++) { const v = x[i + j]; s += v * v; re[j] = v * hann[j]; im[j] = 0; }
    const rms = Math.sqrt(s / N);
    if (rms < 0.0012) continue;
    fft();
    const lo = Math.floor(250 / (sr / N)), hi = Math.ceil(5000 / (sr / N));
    let pk = lo, pm = 0, tot = 0;
    for (let k = lo; k <= hi; k++) { const m = Math.hypot(re[k], im[k]); tot += m; if (m > pm) { pm = m; pk = k; } }
    if (pm < 6 * tot / (hi - lo + 1)) continue;   // not a tone
    const a = Math.log(Math.hypot(re[pk - 1], im[pk - 1]) + 1e-12), b = Math.log(pm), c = Math.log(Math.hypot(re[pk + 1], im[pk + 1]) + 1e-12);
    const f = (pk + 0.5 * (a - c) / (a - 2 * b + c)) * sr / N;
    pts.push([(i + N / 2) / sr * 1000, f - 300]);
  }
  const segs = [];
  for (const [d, u] of pts) {
    const s = segs[segs.length - 1];
    if (s && d - s[1] <= 30 && Math.abs((u - s[3]) - (d - s[1])) <= 25) { s[1] = d; s[3] = u; }
    else segs.push([d, d, u, u]);
  }
  const big = segs.filter((s) => s[1] - s[0] >= 30).map((s) => s.map(Math.round));
  // THE LINE: the longest run says how decoded time maps to utterance time
  // (decoded - offset). Every point ON that line counts, by its decoded time,
  // so an onset whose pitch reads high (a sudden start smears the spectrum)
  // still counts from where it is. Points OFF the line before it are a blip.
  let main = null;
  for (const sg of segs) if (!main || sg[1] - sg[0] > main[1] - main[0]) main = sg;
  let fitCut = null, fitEnd = null, blipMs = 0, gapMs = 0;
  if (main) {
    const inMain = pts.filter(([d]) => d >= main[0] && d <= main[1]).map(([d, u]) => d - u).sort((a, b) => a - b);
    const offset = inMain[Math.floor(inMain.length / 2)];
    const on = pts.filter(([d, u]) => Math.abs((d - u) - offset) <= 45);
    if (on.length) { fitCut = Math.round(on[0][0] - offset); fitEnd = Math.round(on[on.length - 1][0] - offset); }
    // a hole: on the line, a run of decoded time with no tone in it
    for (let i = 1; i < on.length; i++) { const g = on[i][0] - on[i - 1][0]; if (g > 15) gapMs += Math.round(g - 5); }
    const off = pts.filter(([d, u]) => d < main[0] && Math.abs((d - u) - offset) > 45);
    if (off.length) blipMs = Math.round(off[off.length - 1][0] - off[0][0] + 5);
  }
  const early = pts.slice(0, 40).map(([d, u]) => [Math.round(d), Math.round(u)]);
  return { chunks: parts.length, seconds: +(x.length / sr).toFixed(2), segs: big, allSegs: segs.map((s) => s.map(Math.round)).slice(0, 6), early, fitCut, fitEnd, blipMs, gapMs };
};

async function scenario(browser, cfg) {
  const page = await browser.newPage();
  const notes = [];
  page.on('pageerror', (e) => notes.push('pageerror: ' + e.message));
  page.on('console', (m) => { const t = m.text(); if (/deaf window|live from|\[mic\]/.test(t)) notes.push(t.replace(/^\[dictation\] /, '')); });
  await page.addInitScript(INIT, cfg);
  await page.goto(PAGE);
  await page.waitForTimeout(cfg.BOOT_MS == null ? 2300 : cfg.BOOT_MS);   // the pill opens a ready mic 1.5 s after load
  const stop = (mode) => page.evaluate((m) => (m === 'push-to-talk' ? window.__cbs.onPttStop : window.__cbs.onHandsFreeStop)({ t0: Date.now() }), mode);
  if (cfg.WARM) {
    await page.evaluate((mode) => window.__cbs.onStartRecording({ mode: 'dictation', voiceMode: mode, t0: Date.now() }), cfg.MODE);
    await page.evaluate(() => window.__speak(200, 600, 0, 0, 0.1));
    await page.waitForTimeout(1000);
    await stop(cfg.MODE);
    await page.waitForTimeout(1500);
    await page.evaluate(() => { window.__sent.length = 0; window.__sounds.length = 0; });
  }
  // T0: speech at T0 + max(0, SPEAK_AT); the KEY at T0 + max(0, -SPEAK_AT);
  // main's message reaches the pill LATE_MS after the key (a solo key: 150).
  const keyAt = await page.evaluate(async (c) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    window.__speak(Math.max(0, c.SPEAK_AT), c.DUR, c.SOFT_MS || 0, c.SOFT_LEVEL || 0.004, c.LEVEL || 0.1);
    await sleep(Math.max(0, -c.SPEAK_AT));
    const K = Date.now();
    window.__wt = { wState: window.__W.state, wNow: window.__W.currentTime, perf: performance.now() };
    await sleep(c.LATE_MS || 0);
    window.__cbs.onStartRecording({ mode: 'dictation', voiceMode: c.MODE, t0: K });
    return K;
  }, cfg);
  await page.waitForTimeout(Math.max(0, cfg.SPEAK_AT) + cfg.DUR + (cfg.STOP_AFTER || 0) - (cfg.LATE_MS || 0));
  await stop(cfg.MODE);
  await page.waitForTimeout(1800);
  const res = await page.evaluate(ANALYSE);
  const sounds = await page.evaluate(() => window.__sounds);
  const wt = await page.evaluate(() => ({ ...window.__wt, wNowLater: window.__W.currentTime, perfLater: performance.now() }));
  await page.close();
  const segs = res.segs || [];
  const expect = Math.max(0, -cfg.SPEAK_AT);           // utterance ms at the key
  const cut = res.fitCut == null ? null : Math.max(0, res.fitCut);
  const endLoss = res.fitEnd == null ? null : Math.max(0, cfg.DUR - res.fitEnd);
  let holes = 0;
  for (let i = 1; i < segs.length; i++) holes += Math.max(0, segs[i][2] - segs[i - 1][3]);
  const start = sounds.find((x) => x[0] === 'start');
  return {
    name: cfg.name,
    cutVsKey: cut == null ? null : cut - expect,         // + lost after the key, - kept from before it
    endLoss, holes: res.gapMs, blipMs: res.blipMs, segs,
    startSoundAfterKeyMs: start ? start[1] - keyAt : null,
    allSegs: process.env.DBG ? res.allSegs : undefined, early: process.env.DBG ? res.early : undefined, seconds: res.seconds,
    wTime: process.env.DBG ? wt : undefined,
    decodeError: res.decodeError, notes: notes.filter((n) => !/^\[mic\] (kept|open)/.test(n)).slice(-3),
  };
}

const BASE = { MODE: 'hands-free', OPEN_MS: 150, SPEAK_AT: 0, DUR: 2000, STOP_AFTER: 0, STREAM_MS: 0, LEVEL: 0.1, LATE_MS: 10 };
const SCENARIOS = [
  // THE DEFAULT: the mic opens on the press (OPEN_MS is the device's own open time).
  { name: 'default: mic opens in 20ms, talk 150ms after the key', OPEN_MS: 20, SPEAK_AT: 150 },
  { name: 'default: mic opens in 20ms, talk at the key', OPEN_MS: 20, SPEAK_AT: 0 },
  { name: 'default: mic opens in 150ms, talk 300ms after the key', OPEN_MS: 150, SPEAK_AT: 300 },
  { name: 'default: soft onset (-51 dBFS, 250ms)', OPEN_MS: 20, SPEAK_AT: 300, SOFT_MS: 250, SOFT_LEVEL: 0.004 },
  { name: 'default: slow socket 1500ms', OPEN_MS: 20, SPEAK_AT: 150, STREAM_MS: 1500 },
  { name: 'default: hands-free stop the instant speech ends', OPEN_MS: 20, SPEAK_AT: 300 },
  { name: 'default: push-to-talk release the instant speech ends', MODE: 'push-to-talk', OPEN_MS: 20, SPEAK_AT: 300 },
  { name: 'default: Bluetooth headset opens in 1200ms', LABEL: 'AirPods Pro (Bluetooth)', OPEN_MS: 1200, SPEAK_AT: 300 },
  // KEEP THE MICROPHONE READY (opt-in): open before the key, so the take reaches back to it.
  { name: 'ready: talk at the key', READY: true, OPEN_MS: 150 },
  { name: 'ready: speech began 200ms BEFORE the key (cut at the key)', READY: true, OPEN_MS: 150, SPEAK_AT: -200 },
  { name: 'ready: push-to-talk solo key, message 150ms after the key', READY: true, MODE: 'push-to-talk', OPEN_MS: 150, LATE_MS: 150 },
  { name: 'ready: main busy, message 400ms after the key', READY: true, OPEN_MS: 150, LATE_MS: 400 },
];

(async () => {
  const args = process.argv.slice(2);
  const runsAt = args.indexOf('--runs');
  const runs = runsAt >= 0 ? Number(args[runsAt + 1]) : 1;
  const only = args.find((a, i) => !a.startsWith('--') && (runsAt < 0 || i !== runsAt + 1));
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'] });
  for (const s of SCENARIOS) {
    if (only && !s.name.includes(only)) continue;
    for (let i = 0; i < runs; i++) {
      const r = await scenario(browser, { ...BASE, ...s });
      if (args.includes('--json')) { console.log(JSON.stringify(r)); continue; }
      const col = (v, n) => String(v == null ? '-' : v).padStart(n);
      console.log(`${r.name.padEnd(70)} cut ${col(r.cutVsKey, 5)}  end ${col(r.endLoss, 4)}  holes ${col(r.holes, 3)}  sound+ ${col(r.startSoundAfterKeyMs, 5)}`);
    }
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(2); });

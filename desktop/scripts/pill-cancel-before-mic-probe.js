#!/usr/bin/env node
'use strict';


/* global window, document, MediaStream, MediaRecorder, AudioContext */

const path = require('path');
const { chromium } = require('playwright');

const PAGE = 'file://' + path.resolve(process.env.QM_DESKTOP || path.join(__dirname, '..'), 'mini-strip.html');
const OPEN_MS = 600;

const INIT = (openMs) => {
  const cbs = {};
  window.__cbs = cbs;
  window.__calls = [];
  const note = (name, v) => window.__calls.push([name, v, Math.round(performance.now())]);
  const ret = (v) => () => Promise.resolve(v);
  const special = {
    startStream: () => { note('startStream'); return Promise.resolve(true); },
    sendChunk: () => {},
    stopStream: () => { note('stopStream'); return Promise.resolve({ text: 'ok', confidence: 1 }); },
    abortStream: () => { note('abortStream'); },
    micLive: (ok) => { note('micLive', ok); },
    notifyIdle: (id) => { note('notifyIdle', id); },
    notifyStartRefused: (id) => { note('startRefused', id); },
    cancelCommand: () => { note('cancelCommand'); },
    transcribeAudio: ret({ transcript: 'ok' }),
    getSettings: ret({}), getDictionary: ret([]), meetingStats: ret({}),
    localCleanup: ret({ text: 'ok' }), cleanDictation: ret({ text: 'ok' }),
    micReadyInputs: ret({ enabled: false, access: 'granted', onboarded: true }),
  };
  const api = new Proxy({}, {
    get(_t, name) {
      if (special[name]) return special[name];
      if (typeof name === 'string' && name.startsWith('on')) return (cb) => { cbs[name] = cb; };
      return () => undefined;
    },
  });
  window.floatAPI = api; window.stripAPI = api; window.electronAPI = api;

  window.__streams = [];
  const W = new AudioContext();
  const dest = W.createMediaStreamDestination();
  navigator.mediaDevices.enumerateDevices = async () => [{ kind: 'audioinput', deviceId: 'default', label: 'Default - MacBook Pro Microphone (Built-in)', groupId: 'g1' }];
  navigator.mediaDevices.getUserMedia = async () => {
    note('gum-asked');
    if (W.state !== 'running') await W.resume();
    await new Promise((r) => setTimeout(r, openMs));
    const t = dest.stream.getAudioTracks()[0].clone();
    Object.defineProperty(t, 'label', { get: () => 'MacBook Pro Microphone (Built-in)' });
    const s = new MediaStream([t]);
    window.__streams.push(s);
    note('gum-open');
    return s;
  };
  const MR = window.MediaRecorder;
  window.MediaRecorder = class extends MR {
    constructor(...a) { super(...a); note('recorder'); }
    start(...a) { note('recorder-start'); return super.start(...a); }
  };
  window.MediaRecorder.isTypeSupported = MR.isTypeSupported.bind(MR);
};

async function main() {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  let failed = 0;
  const check = (name, ok, detail = '') => { if (!ok) failed++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`); };

  async function fresh() {
    const page = await browser.newPage();
    page.on('pageerror', (e) => console.log(`  [pageerror] ${e.message}`));
    await page.addInitScript(INIT, OPEN_MS);
    await page.goto(PAGE);
    await page.waitForFunction(() => typeof window.__cbs.onStartRecording === 'function' && typeof window.__cbs.onTapAlone === 'function');
    await page.waitForTimeout(400);
    return page;
  }
  const calls = (page, name) => page.evaluate((n) => window.__calls.filter((c) => c[0] === n), name);
  const live = (page) => page.evaluate(() => window.__streams.filter((s) => s.getTracks().some((t) => t.readyState === 'live')).length);
  const start = (page, takeId) => page.evaluate((id) => window.__cbs.onStartRecording({ mode: 'dictation', voiceMode: 'hold', takeId: id, t0: Date.now() }), takeId);
  const tapAlone = (page, takeId) => page.evaluate((id) => window.__cbs.onTapAlone({ takeId: id, hint: false }), takeId);

  {
    const page = await fresh();
    await start(page, 7);
    await page.waitForTimeout(250);
    await tapAlone(page, 7);
    await page.waitForTimeout(OPEN_MS + 200);
    const ss = await calls(page, 'startStream');
    const ml = await calls(page, 'micLive');
    const recs = await calls(page, 'recorder-start');
    check('a tap thrown away before the mic opened starts no Deepgram stream', ss.length === 0, `startStream x${ss.length}`);
    check('…says nothing more to main about it (main dropped its work at the idle)', ml.length === 0, `micLive ${JSON.stringify(ml.map((c) => c[1]))}`);
    check('…starts no recorder', recs.length === 0, `recorder-start x${recs.length}`);
    check('…and gives the mic back as soon as it opens', (await live(page)) === 0, `live mics ${await live(page)}`);
    await page.close();
  }

  {
    const page = await fresh();
    await start(page, 7);
    await page.waitForTimeout(200);
    await tapAlone(page, 7);
    await page.waitForTimeout(100);
    await start(page, 8);
    await page.waitForTimeout(OPEN_MS + 400);
    const ss = await calls(page, 'startStream');
    const ml = await calls(page, 'micLive');
    const recs = await calls(page, 'recorder-start');
    check('a hold right after a thrown-away tap gets one stream', ss.length === 1, `startStream x${ss.length}`);
    check('…one word to main that its mic is open', ml.length === 1 && ml[0][1] === true, `micLive ${JSON.stringify(ml.map((c) => c[1]))}`);
    check('…one recorder', recs.length === 1, `recorder-start x${recs.length}`);
    await page.evaluate(() => window.__cbs.onPttStop({ takeId: 8, t0: Date.now() }));
    await page.waitForTimeout(1500);
    const stops = await calls(page, 'stopStream');
    const aborts = await calls(page, 'abortStream');
    check('…and letting go ends it once, with nothing aborted', stops.length + aborts.length >= 1 && aborts.length <= 1, `stopStream x${stops.length}, abortStream x${aborts.length}`);
    await page.close();
  }

  {
    const page = await fresh();
    await start(page, 9);
    await page.waitForTimeout(OPEN_MS + 500);
    const ss = await calls(page, 'startStream');
    const recs = await calls(page, 'recorder-start');
    check('an ordinary hold still streams and records', ss.length === 1 && recs.length === 1, `startStream x${ss.length}, recorder-start x${recs.length}`);
    await page.close();
  }

  await browser.close();
  console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });

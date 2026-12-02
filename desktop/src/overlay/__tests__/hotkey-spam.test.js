import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const squash = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s+/g, '');
const req = createRequire(import.meta.url);
const { createPressGate, START_GAP_MS, STOP_GAP_MS } = req(path.join(DESKTOP, 'lib', 'pressGate.js'));

describe('the press gate (lib/pressGate.js)', () => {
  const gate = () => {
    let t = 10_000;
    const g = createPressGate({ now: () => t });
    return { g, at: (ms) => { t = 10_000 + ms; } };
  };

  it('lets the first press through, whatever it is', () => {
    const { g } = gate();
    expect(g.allow('start')).toBe(true);
    const { g: g2 } = gate();
    expect(g2.allow('stop')).toBe(true);
  });

  it('a stop waits out only a double-fired press, never a person', () => {
    const { g, at } = gate();
    g.allow('start');
    at(STOP_GAP_MS - 1);
    expect(g.allow('stop')).toBe(false);
    at(STOP_GAP_MS);
    expect(g.allow('stop')).toBe(true);
    expect(STOP_GAP_MS).toBeLessThanOrEqual(150);
  });

  it('a start needs a beat after the last press acted on', () => {
    const { g, at } = gate();
    g.allow('start');
    at(200);
    expect(g.allow('stop')).toBe(true);
    at(200 + START_GAP_MS - 1);
    expect(g.allow('start')).toBe(false);
    at(200 + START_GAP_MS);
    expect(g.allow('start')).toBe(true);
  });

  it('a refused press does not push the next one back', () => {
    const { g, at } = gate();
    g.allow('start');
    at(100); expect(g.allow('start')).toBe(false);
    at(300); expect(g.allow('start')).toBe(false);
    at(START_GAP_MS); expect(g.allow('start'), 'measured from the press that acted').toBe(true);
  });

  it('mashed every 120ms for 3s, it passes a handful of presses, not 25', () => {
    const { g, at } = gate();
    let recording = false; let passed = 0; let starts = 0;
    for (let ms = 0; ms <= 3000; ms += 120) {
      at(ms);
      const kind = recording ? 'stop' : 'start';
      if (g.allow(kind)) { passed++; if (kind === 'start') starts++; recording = !recording; }
    }
    expect(passed).toBeLessThanOrEqual(12);
    expect(starts).toBeLessThanOrEqual(6);
  });
});

describe('main passes on only the presses a person means (lib/shortcuts.js)', () => {
  const SC = read('lib/shortcuts.js');
  const S = squash(SC);

  it('one gate, shared by Command and Dictation', () => {
    expect(S).toContain("const{createPressGate}=require('./pressGate');");
    expect((S.match(/createPressGate\(\)/g) || []).length, 'one instance for both').toBe(1);
  });

  it('a press while another take records stops it, gated, and starts nothing', () => {
    const g = S.slice(S.indexOf('function_voiceGesture(which){'), S.indexOf('functionvoiceTakeEnded('));
    expect(g).toContain('othersTake:()=>{');
    expect(g).toContain('returnisAnyPillRecording();');
    expect(g).toContain("if(reason==='other'&&!_voicePressAllowed('stop',which))return;");
    expect(g).toContain('sendHandsFreeStop(takeId);');
  });

  it('Command: the answering pill, then the gate, before anything a start does', () => {
    const cb = S.slice(S.indexOf('_voiceStarts.command=({downAt,takeId}={})=>{'), S.indexOf("addVoiceHotkey('command'"));
    const busy = cb.indexOf("if(_pillStillAnswering('command'))returnfalse;");
    const start = cb.indexOf("if(!_voicePressAllowed('start','command'))returnfalse;");
    expect(busy).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(busy);
    expect(start).toBeLessThan(cb.indexOf('state.cmdOriginTarget={'));
    expect(start).toBeLessThan(cb.indexOf('triggerFloatingPill('));
  });

  it('Dictation: the same two, before the start', () => {
    const cb = S.slice(S.indexOf('_voiceStarts.dictation=({downAt,takeId}={})=>{'), S.indexOf("addVoiceHotkey('dictation'"));
    const busy = cb.indexOf("if(_pillStillAnswering('dictation'))returnfalse;");
    const start = cb.indexOf("if(!_voicePressAllowed('start','dictation'))returnfalse;");
    expect(busy).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(busy);
    expect(start).toBeLessThan(cb.indexOf('captureLastFocusedApp();'));
  });

  it('a recording the pill\'s own buttons started counts as recording', () => {
    const fn = S.slice(S.indexOf('functionisAnyPillRecording(){'));
    const body = fn.slice(0, fn.indexOf('functionsendHandsFreeStop'));
    expect(body).toContain('if(state.pillListening)returntrue;');
  });

  it('the answering pill is read from the renderer\'s own state', () => {
    expect(S).toContain('function_pillStillAnswering(which){if(!state.pillBusy)returnfalse;');
  });
});

describe('main and the pill agree on what is recording', () => {
  const PILL = squash(read('ipc/pill.js'));
  const PRELOAD = squash(read('preload-strip.js'));
  const APPSTATE = read('lib/appState.js');

  it('a start the pill refused is not left marked as recording', () => {
    expect(PRELOAD).toContain('notifyStartRefused:(takeId)=>ipcRenderer.send("floating-pill-start-refused",Number(takeId)||0),');
    expect(PILL).toContain('ipcMain.on("floating-pill-start-refused",(_e,takeId)=>{');
    expect(PILL).toContain("require('../lib/shortcuts').voiceTakeEnded(takeId);");
    const h = PILL.slice(PILL.indexOf('ipcMain.on("floating-pill-start-refused"'));
    expect(h.slice(0, 500)).toContain('setDictationRecording(false);');
    expect(h.slice(0, 500)).toContain('if(state.stripRelayMode){state.stripRelayMode=false;_clearStripBusyCapsule();}');
  });

  it('the pill\'s BUSY is mirrored to main', () => {
    expect(PRELOAD).toContain('reportPillBusy:(v)=>ipcRenderer.send("floating-pill-busy",!!v),');
    expect(PILL).toContain('ipcMain.on("floating-pill-busy",(_e,v)=>{state.pillBusy=!!v;});');
    expect(APPSTATE).toMatch(/pillBusy: false,/);
  });
});

describe('the pill takes any order of presses (floating-btn.js)', () => {
  const FB = read('floating-btn.js');
  const S = squash(FB);
  const fn = (start, end) => S.slice(S.indexOf(start), S.indexOf(end, S.indexOf(start)));

  it('a stop stops ITS recorder, once — never the next one', () => {
    const stop = fn('functionstopRec(opts){', 'functionreturnToIdle');
    expect(stop).toContain('constr=rec;');
    expect(stop).toContain("if(r&&r.state!=='inactive'&&!r._stopAsked){r._stopAsked=Date.now();");
    expect(stop).toContain("setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));");
    expect(stop).not.toContain("if(rec&&rec.state!=='inactive')rec.stop();},TAIL_FLUSH_MS");
  });

  it('a stop before the recorder exists is kept, not lost', () => {
    const stop = fn('functionstopRec(opts){', 'functionreturnToIdle');
    expect(stop).toContain("if((!r||r.state==='inactive')&&flush&&cur===S.LISTENING&&!_relayingStripMic){pttStopPending=true;return;}");
  });

  it('a push-to-talk release lets go of its own recorder, once', () => {
    const ptt = fn('window.floatAPI.onPttStop((d)=>{', 'window.floatAPI.onHandsFreeStop');
    expect(ptt).toContain('constr=rec;');
    expect(ptt).toContain("if(r&&r.state!=='inactive'){if(r._stopAsked)return;");
    expect(ptt).toContain('r._stopAsked=Date.now();clearVAD();');
    expect(ptt).toContain("setTimeout(()=>{if(r.state!=='inactive')r.stop();},_cutAfterMs(r));");
    expect(ptt).toContain('}elseif(cur===S.LISTENING){pttStopPending=true;}');
  });

  it('a hands-free start while listening is a stop; a voice key\'s start, or any other busy state, refuses and says which take', () => {
    const start = fn('window.floatAPI.onStartRecording((config={})=>{', 'window._pillMode=');
    expect(start).toContain("if(cur!==S.IDLE){if(cur===S.LISTENING&&!_relayingStripMic&&!config.takeId&&(config.voiceMode||voiceMode)==='hands-free'){stopRec({flush:true});}else{try{window.floatAPI.notifyStartRefused?.(config.takeId||0);}");
  });

  it('a press taken back at once ends quietly, not with "Nothing heard"', () => {
    const m = FB.match(/const QUICK_TAKE_BACK_MS = (\d+);/);
    expect(m).toBeTruthy();
    expect(Number(m[1])).toBeGreaterThanOrEqual(TAIL_FLUSH());
    expect(Number(m[1])).toBeLessThanOrEqual(1000);
    expect(S).toContain('const_thisRec=rec;');
    expect(S).toContain("const_heldMs=(_thisRec._stopAsked||Date.now())-(window._micOpenTime||0);if(_heldMs<QUICK_TAKE_BACK_MS){returnToIdle();return;}");
  });

  it('BUSY is reported to main with LISTENING, on every state change', () => {
    const set = fn('functionsetState(state,opts={}){', 'window.QMSurface?.setState(');
    expect(set).toContain('window.floatAPI.reportPillListening?.(state===S.LISTENING);');
    expect(set).toContain('window.floatAPI.reportPillBusy?.(state===S.BUSY);');
  });

  function TAIL_FLUSH() {
    const t = FB.match(/const TAIL_FLUSH_MS = (\d+);/);
    return Number(t[1]);
  }
});

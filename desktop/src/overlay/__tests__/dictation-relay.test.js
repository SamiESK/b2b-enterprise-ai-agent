import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};


const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const stripComments = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '');
const squeeze = (s) => stripComments(s).replace(/\s+/g, '');

describe('dictation relay: the strip indicates a strip-open dictation', () => {
  const FB = read('floating-btn.js');
  const MIC = read('src/strip/mic.js');

  it('the pill announces a dictation start ONLY when the strip is expanded', () => {
    const sq = squeeze(FB);
    expect(sq).toContain("_isDict&&document.body.classList.contains('qm-expanded')");
    expect(sq).toContain('window._qmStripDict?.listening(window._appName');
    expect(FB).toMatch(/let _dictStripRelay = false/);
  });

  it('every terminal state reaches the strip — no path leaves the capsule stranded', () => {
    const sq = squeeze(FB);
    const rti = stripComments(FB.slice(FB.indexOf('function returnToIdle()')));
    expect(rti.indexOf('_dictStripHide()')).toBeGreaterThan(-1);
    expect(rti.indexOf('_dictStripHide()'), 'hide must precede the idle state swap')
      .toBeLessThan(rti.indexOf('setState(S.IDLE)'));
    expect(sq).toContain("_dictStripHide();_notifyIdle();setState(S.ERROR,{message:'Transcriptionfailed'})");
    expect(sq).toContain("_dictStripHide();_notifyIdle();setState(S.ERROR,{message:'Nothingheard'})");
    expect(sq).toContain('if(_dictStripRelay)try{window._qmStripDict?.processing();}catch{}');
    expect((FB.match(/_dictStripPasted\(\)/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('SUCCESS clears the flag WITHOUT hiding — the strip holds until main confirms the paste', () => {
    const at = (s) => { const i = FB.indexOf(s); expect(i, `missing: ${s}`).toBeGreaterThan(-1); return i; };
    const send = at('window.floatAPI.sendTranscript(');
    const clear = FB.indexOf('_dictStripRelay = false;', send);
    expect(clear).toBeGreaterThan(send);
    expect(clear).toBeLessThan(FB.indexOf('returnToIdle();', clear));
  });

  it('the strip module owns the hook: listening / processing / pasted / hide', () => {
    expect(MIC).toMatch(/window\._qmStripDict = \{/);
    for (const fn of ['listening(app)', 'processing()', 'retarget(app)', 'pasted(app)', 'hide()']) {
      expect(MIC.includes(fn), `hook member missing: ${fn}`).toBe(true);
    }
    expect(MIC).toMatch(/_listenLabel\.textContent = app \? `Dictating [^`]*\$\{_shortApp\(app\)\}` : 'Dictating…'/);
    expect(MIC).toMatch(/`Pasted [^`]*\$\{_shortApp\(app\)\}`/);
    expect(MIC).not.toMatch(/_listenLabel\.innerHTML/);
    const hideFn = cutBetween(MIC, 'export function _hideListeningPill', 'const APP_NAME_MAX =');
    expect(hideFn).toMatch(/classList\.remove\('processing', 'dictation', 'done'\)/);
  });

  it('✓/× need no new wiring — the existing fallbacks already reach the pill recording', () => {
    const sq = squeeze(MIC);
    expect(sq).toContain('window.stripAPI.pillStop()');
    expect(sq).toContain('window.stripAPI.pillCancel()');
    const ipcStrip = read('ipc/strip.js');
    expect(ipcStrip).toMatch(/'strip:pill-stop'/);
    expect(ipcStrip).toMatch(/'hands-free-stop'/);
  });

  it('main confirms the paste — and only when the strip is the live view', () => {
    const PILL = read('ipc/pill.js');
    const fn = PILL.slice(PILL.indexOf('const _dictStripDone'), PILL.indexOf('ipcMain.on("dictation-pill-transcript"'));
    expect(fn).toMatch(/pillViewMode !== 'expanded'\) return/);
    expect(fn).toMatch(/'strip-dict-done', \{ app: app \|\| _capturedAppName \|\| '', pasted: !!pasted \}/);
    expect((PILL.match(/_dictStripDone\(true\)/g) || []).length).toBe(5);
    expect((PILL.match(/_dictStripDone\(false\)/g) || []).length).toBe(3);
    expect(read('preload-strip.js')).toMatch(/onDictDone:.*ipcRenderer\.on\("strip-dict-done"/);
    expect(MIC).toMatch(/window\.stripAPI\.onDictDone/);
  });

  it('the live caption is gone — the whole chain, not just the paint', () => {
    const DG = read('lib/deepgramStream.js');
    expect(DG, 'do not ask Deepgram for interims with no reader').toMatch(/interim_results: 'false'/);
    expect(DG, 'the onInterim hook has no consumer left').not.toMatch(/onInterim/);
    const push = DG.slice(DG.indexOf("if (msg.type === 'Results')"), DG.indexOf('this._finalSegments.push'));
    expect(push).toMatch(/if \(msg\.is_final\)/);
    expect(read('ipc/pill.js')).not.toMatch(/dictation-interim/);
    expect(read('preload-strip.js')).not.toMatch(/onDictInterim|dictation-interim/);
    expect(MIC).not.toMatch(/onDictInterim|LIVE_TAIL_CHARS/);
    const css = read('css/strip/04-command.css');
    expect(css).not.toMatch(/listening-pill\.live/);
    expect(css).not.toMatch(/listen-caret/);
    expect(MIC, "nothing toggles a class that no longer has a rule").not.toMatch(/'live'/);
  });

  it('the listening label stays a STATUS on every path', () => {
    expect(MIC).toMatch(/_listenLabel\.textContent = 'Listening\\u2026'/);
    expect(MIC).toMatch(/_listenLabel\.textContent = 'Processing\\u2026'/);
  });

  it('the dictation TARGET follows focus, live — label, cleanup context, and confirmation', () => {
    const rt = MIC.slice(MIC.indexOf('retarget(app)'), MIC.indexOf('pasted(app)'));
    expect(rt).toMatch(/contains\('processing'\) \|\| _listeningPill\.classList\.contains\('done'\)\) return/);
    expect(rt).toMatch(/`Dictating [^`]*\$\{_shortApp\(app\)\}`/);
    const fb = read('floating-btn.js');
    const ctx = fb.slice(fb.indexOf('window.floatAPI.onAppContext'), fb.indexOf('onPttStop'));
    expect(ctx).toMatch(/if \(_dictStripRelay\)/);
    expect(ctx).toMatch(/window\._appName = name/);
    expect(ctx).toMatch(/window\._qmStripDict\?\.retarget\(name\)/);
    const PILL = read('ipc/pill.js');
    const done = PILL.slice(PILL.indexOf('const _dictStripDone'), PILL.indexOf('ipcMain.on("dictation-pill-transcript"'));
    expect(done).toMatch(/getFocusedAppName\(\) \|\| ''/);
    expect(done).toMatch(/app: app \|\| _capturedAppName \|\| ''/);
  });

  it('the variant is a re-dress of the SAME capsule, not a second component', () => {
    const css = read('css/strip/04-command.css');
    expect(squeeze(css)).toContain('.listening-pill.dictation.listen-cancel-btn{');
    expect(squeeze(css)).toContain('.listening-pill.done.listen-stop-btn{display:none;}');
    expect(css).toMatch(/\.listening-pill\.done \.listen-bars \{ display: none; \}/);
  });
});

describe('the dictation label stays short whatever the app is called', () => {
  const MICSRC = read('src/strip/mic.js');
  const CSS = read('css/strip/04-command.css');

  it('caps the app name in JS', () => {
    const m = MICSRC.match(/const APP_NAME_MAX = (\d+);/);
    expect(m, 'the cap is named, not a magic number').toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(24);
    expect(MICSRC).toMatch(/function _shortApp\(app\)/);
  });

  it('collapses whitespace before measuring — a tab title is full of it', () => {
    expect(MICSRC).toMatch(/replace\(\/\\s\+\/g, ' '\)/);
  });

  it('uses the same helper everywhere a destination is shown', () => {
    expect((MICSRC.match(/\$\{_shortApp\(app\)\}/g) || []).length).toBe(3);
  });

  it('and the CSS is the real bound, because a cap is only a guess', () => {
    const label = CSS.slice(CSS.indexOf('.listen-label {'), CSS.indexOf('.listen-label::before'));
    expect(label).toMatch(/text-overflow: ellipsis;/);
    expect(label).toMatch(/white-space: nowrap;/);
    expect(label).toMatch(/min-width: 0;/);
  });

  it('lets the flex row shrink, or the clock gets pushed off instead', () => {
    const center = CSS.slice(CSS.indexOf('.listen-center {'), CSS.indexOf('.listen-label {'));
    expect(center).toMatch(/min-width: 0;/);
  });
});

describe('the recorder is live when the sound says it is', () => {
  const FB = read('floating-btn.js');
  const SND = read('lib/uiSound.js');

  it('waits for the MIC, not for the socket', () => {
    const start = FB.slice(FB.indexOf('async function startRec()'), FB.indexOf('rec.start(100)'));
    expect(start).toMatch(/await micPromise;/);
    expect(start).not.toMatch(/await Promise\.all\(\[micPromise, streamPromise\]\)/);
  });

  it('backfills the socket instead of skipping what it missed', () => {
    expect(FB).toMatch(/const _flushToStream = \(\) => \{/);
    expect(FB).toMatch(/for \(; _sentUpTo < chunks\.length; _sentUpTo\+\+\)/);
    expect(FB).toMatch(/streamPromise\.then\(\(ok\) => \{[\s\S]{0,120}_flushToStream\(\)/);
  });

  it('collects every chunk before deciding where it goes', () => {
    const handler = FB.slice(FB.indexOf('rec.ondataavailable = e => {'), FB.indexOf('rec.onstop ='));
    expect(handler.indexOf('chunks.push(e.data)')).toBeLessThan(handler.indexOf('_flushToStream()'));
  });

  it('still falls back to batch when no socket ever arrives', () => {
    expect(FB).toMatch(/_useStreaming = false;/);
  });

  it('warms the AudioContext off the keystroke', () => {
    expect(SND).toMatch(/function prime\(\)/);
    expect(SND).toMatch(/prime,/);
    expect(SND).toMatch(/visibilitychange/);
    const start = FB.slice(FB.indexOf('async function startRec()'), FB.indexOf('playStartSound();'));
    expect(start).toMatch(/QMSound\.prime\(\)/);
    expect(start.indexOf('prime()')).toBeLessThan(start.length);
  });

  it('measures the deaf window rather than leaving it to feel', () => {
    expect(FB).toMatch(/deaf window \$\{deaf\}ms/);
  });
});

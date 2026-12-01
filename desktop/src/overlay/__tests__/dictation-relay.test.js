import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── Dictation relay — the strip shows the recording the pill can't ──────────
//
// THE GAP UNDER TEST: with the strip EXPANDED, a dictation records in the
// hidden pill layer of the same document and showed NOTHING in the strip —
// mic live, no indicator anywhere, and the result pastes into another app.
// Command mode already had a relay (strip-cmd-listening → the strip's
// listening pill); dictation now reuses the SAME capsule via a same-document
// hook (window._qmStripDict), in a variant whose label says WHERE the text
// will land, with a visible paste-confirmation beat at the end — without it,
// finishing a dictation looks like nothing happened (the text landed in
// another window).
//
// These are source-shape assertions (the wiring spans floating-btn, the strip
// module, preload, main, and CSS — none of which can execute here); each pins
// one seam that would otherwise fail silently.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const stripComments = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '');
const squeeze = (s) => stripComments(s).replace(/\s+/g, '');

describe('dictation relay: the strip indicates a strip-open dictation', () => {
  const FB = read('floating-btn.js');
  const MIC = read('src/strip/mic.js');

  it('the pill announces a dictation start ONLY when the strip is expanded', () => {
    // Gated on qm-expanded (the renderer’s live truth for which view is up)
    // and on dictation mode — command has its own main-driven relay path.
    const sq = squeeze(FB);
    expect(sq).toContain("_isDict&&document.body.classList.contains('qm-expanded')");
    expect(sq).toContain('window._qmStripDict?.listening(window._appName');
    expect(FB).toMatch(/let _dictStripRelay = false/);
  });

  it('every terminal state reaches the strip — no path leaves the capsule stranded', () => {
    const sq = squeeze(FB);
    // Cancel paths (cancel button, Escape, strip ×, empty recording) converge
    // on returnToIdle, so the hide lives there — FIRST, before the state swap.
    // (Comments stripped: the turnActive rationale comment names
    // setState(S.IDLE) too.)
    const rti = stripComments(FB.slice(FB.indexOf('function returnToIdle()')));
    expect(rti.indexOf('_dictStripHide()')).toBeGreaterThan(-1);
    expect(rti.indexOf('_dictStripHide()'), 'hide must precede the idle state swap')
      .toBeLessThan(rti.indexOf('setState(S.IDLE)'));
    // Transcription-error paths hide explicitly — S.ERROR self-clears in 2.4s
    // and the strip must not sit in "Transcribing…" for it.
    // (squeeze collapses whitespace inside string literals too)
    expect(sq).toContain("_dictStripHide();_notifyIdle();setState(S.ERROR,{message:'Transcriptionfailed'})");
    expect(sq).toContain("_dictStripHide();_notifyIdle();setState(S.ERROR,{message:'Nothingheard'})");
    // Processing flips the strip capsule too.
    expect(sq).toContain('if(_dictStripRelay)try{window._qmStripDict?.processing();}catch{}');
    // Snippet expansions paste via a different main path — they confirm here.
    expect((FB.match(/_dictStripPasted\(\)/g) || []).length).toBeGreaterThanOrEqual(2);
  });

  it('SUCCESS clears the flag WITHOUT hiding — the strip holds until main confirms the paste', () => {
    // Ordering: sendTranscript → clear flag → returnToIdle. Hiding here would
    // kill the "Pasted into <app>" beat before the paste even happened.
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
    // The label is DATA, never markup — app names are outside text.
    // The label names the DESTINATION — asserted as that, not as one phrasing.
    // It was "Dictating into ${app}…" and is now "Dictating → ${short}", and the
    // point of the test is that the destination is in it, not which preposition.
    expect(MIC).toMatch(/_listenLabel\.textContent = app \? `Dictating [^`]*\$\{_shortApp\(app\)\}` : 'Dictating…'/);
    expect(MIC).toMatch(/`Pasted [^`]*\$\{_shortApp\(app\)\}`/);
    expect(MIC).not.toMatch(/_listenLabel\.innerHTML/);
    // A command-path hide must clear the dictation chrome too, or the variant
    // leaks into the next command recording.
    const hideFn = MIC.slice(MIC.indexOf('export function _hideListeningPill'), MIC.indexOf('/* ── Dictation relay'));
    expect(hideFn).toMatch(/classList\.remove\('processing', 'dictation', 'done'\)/);
  });

  it('✓/× need no new wiring — the existing fallbacks already reach the pill recording', () => {
    // The listening pill buttons route to the hidden pill when the strip has
    // no recording of its own; that plumbing predates this feature and the
    // dictation relay leans on it (strip:pill-stop → hands-free-stop,
    // strip:pill-cancel → pill-cancel-via-escape).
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
    // pasted:true after every real landing site — the snippet paste, the main
    // paste, the note-route that inserts straight into the strip's open note (a
    // non-activating panel a ⌘V can't reach), and the two that type into
    // QuickMind's own focused field (a dictation, a snippet expansion:
    // lib/ownFieldDictation.js). pasted:false for the
    // outcomes that land nothing (scratch-that, indent, and a restore that went
    // to the clipboard because the user had left the app) so the strip just
    // closes instead of claiming a paste that never happened.
    expect((PILL.match(/_dictStripDone\(true\)/g) || []).length).toBe(5);
    expect((PILL.match(/_dictStripDone\(false\)/g) || []).length).toBe(3);
    // …and the renderer listens on the same channel.
    expect(read('preload-strip.js')).toMatch(/onDictDone:.*ipcRenderer\.on\("strip-dict-done"/);
    expect(MIC).toMatch(/window\.stripAPI\.onDictDone/);
  });

  it('the live caption is gone — the whole chain, not just the paint', () => {
    // REMOVED BY REQUEST: interim transcripts used to replace the "Listening…"
    // label with the words as they were spoken while a command relay recording
    // streamed. Deleting only the renderer paint would have left main pushing
    // a 5-10Hz IPC stream at a listener that ignored it, and Deepgram sending
    // interim messages nobody read — so the chain came out end to end.
    //
    // Each link is pinned separately because any one of them creeping back is
    // silent: the caption would either reappear or start costing traffic again
    // with nothing on screen to show for it.
    const DG = read('lib/deepgramStream.js');
    expect(DG, 'do not ask Deepgram for interims with no reader').toMatch(/interim_results: 'false'/);
    expect(DG, 'the onInterim hook has no consumer left').not.toMatch(/onInterim/);
    // The FINAL transcript path is untouched — it always consumed is_final
    // exclusively, which is exactly why turning interims off is safe.
    const push = DG.slice(DG.indexOf("if (msg.type === 'Results')"), DG.indexOf('this._finalSegments.push'));
    expect(push).toMatch(/if \(msg\.is_final\)/);
    // Main no longer forwards, the preload no longer subscribes, and the strip
    // no longer paints.
    expect(read('ipc/pill.js')).not.toMatch(/dictation-interim/);
    expect(read('preload-strip.js')).not.toMatch(/onDictInterim|dictation-interim/);
    expect(MIC).not.toMatch(/onDictInterim|LIVE_TAIL_CHARS/);
    // And the caption's chrome — bright label + blinking caret — went with it.
    const css = read('css/strip/04-command.css');
    expect(css).not.toMatch(/listening-pill\.live/);
    expect(css).not.toMatch(/listen-caret/);
    expect(MIC, "nothing toggles a class that no longer has a rule").not.toMatch(/'live'/);
  });

  it('the listening label stays a STATUS on every path', () => {
    // With the caption gone the label has one job again. If a future change
    // reintroduces per-word text here, these are the lines it would have to
    // walk past.
    expect(MIC).toMatch(/_listenLabel\.textContent = 'Listening\\u2026'/);
    expect(MIC).toMatch(/_listenLabel\.textContent = 'Processing\\u2026'/);
  });

  it('the dictation TARGET follows focus, live — label, cleanup context, and confirmation', () => {
    // Start dictating into Safari, switch to Notepad mid-sentence: the paste
    // lands in whichever app is focused when the transcript arrives, so every
    // surface that names the target must follow the switch or lie.
    // 1) The strip label, via the retarget hook — listening-state only (once
    //    transcription starts, the target question is settled).
    const rt = MIC.slice(MIC.indexOf('retarget(app)'), MIC.indexOf('pasted(app)'));
    expect(rt).toMatch(/contains\('processing'\) \|\| _listeningPill\.classList\.contains\('done'\)\) return/);
    expect(rt).toMatch(/`Dictating [^`]*\$\{_shortApp\(app\)\}`/);
    // 2) floating-btn feeds it from the SAME onAppContext stream that updates
    //    the pill's app icon, and keeps window._appName (the cleanup's app
    //    context) current too.
    const fb = read('floating-btn.js');
    const ctx = fb.slice(fb.indexOf('window.floatAPI.onAppContext'), fb.indexOf('onPttStop'));
    expect(ctx).toMatch(/if \(_dictStripRelay\)/);
    expect(ctx).toMatch(/window\._appName = name/);
    expect(ctx).toMatch(/window\._qmStripDict\?\.retarget\(name\)/);
    // 3) Main's paste confirmation names the LIVE focused app, with the
    //    record-start capture only as fallback.
    const PILL = read('ipc/pill.js');
    const done = PILL.slice(PILL.indexOf('const _dictStripDone'), PILL.indexOf('ipcMain.on("dictation-pill-transcript"'));
    expect(done).toMatch(/getFocusedAppName\(\) \|\| ''/);
    expect(done).toMatch(/app: app \|\| _capturedAppName \|\| ''/);
  });

  it('the variant is a re-dress of the SAME capsule, not a second component', () => {
    const css = read('css/strip/04-command.css');
    // Dictation drops command's blue for the neutral identity…
    expect(squeeze(css)).toContain('.listening-pill.dictation.listen-cancel-btn{');
    // …and the done beat retires both buttons: nothing left to confirm or cancel.
    expect(squeeze(css)).toContain('.listening-pill.done.listen-stop-btn{display:none;}');
    expect(css).toMatch(/\.listening-pill\.done \.listen-bars \{ display: none; \}/);
  });
});

/**
 * THE LABEL IS A DESTINATION, NOT A SENTENCE.
 *
 * The capsule it lives in already holds a live red dot, four analyser bars and a
 * running clock. "Dictating into ${app}…" spent most of the remaining width on
 * the word "into" — and `app` is `displayName`, which for a browser carries the
 * TAB TITLE. "Dictating into Google Chrome — Software Engineer, Codex — User
 * Activation @ OpenAI…" is a value this actually produced.
 */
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
    // listening, retarget and pasted all name the target. Three copies of one
    // phrasing is how they drift.
    // Interpolations only — the function's own declaration also contains the
    // name, and counting it made "three call sites" read as four.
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

/**
 * TOLD TO SPEAK BEFORE ANYTHING COULD HEAR.
 *
 * Two reports, one shape: the activation sound is sometimes late, and the first
 * words sometimes vanish. Both are the gap between "the app says go" and "the
 * app can actually hear", and they had separate causes.
 *
 * THE SOUND. uiSound built its AudioContext lazily and called resume() on it,
 * which is asynchronous. Chromium suspends the AudioContext of a window it
 * considers hidden or occluded — the pill's permanent condition — so the context
 * fell asleep between dictations and the next note was scheduled against one
 * still waking up. Late whenever it had been suspended, instant whenever it had
 * not: exactly "sometimes".
 *
 * THE WORDS. startRec played the sound, set LISTENING, and then awaited BOTH the
 * microphone and the Deepgram socket before constructing the recorder. The pool
 * usually returns a socket instantly, but "Pool empty — opening fresh" is a real
 * log line that has taken over two seconds. Everything spoken in that window was
 * recorded by nothing.
 */
describe('the recorder is live when the sound says it is', () => {
  const FB = read('floating-btn.js');
  const SND = read('lib/uiSound.js');

  it('waits for the MIC, not for the socket', () => {
    const start = FB.slice(FB.indexOf('async function startRec()'), FB.indexOf('rec.start(100)'));
    expect(start).toMatch(/await micPromise;/);
    // The both-await is what put the socket on the critical path.
    expect(start).not.toMatch(/await Promise\.all\(\[micPromise, streamPromise\]\)/);
  });

  it('backfills the socket instead of skipping what it missed', () => {
    // Recording now starts before the socket exists, so the early chunks have
    // nowhere to go at the moment they are produced. Dropping them would trade
    // one silent-audio bug for another.
    expect(FB).toMatch(/const _flushToStream = \(\) => \{/);
    expect(FB).toMatch(/for \(; _sentUpTo < chunks\.length; _sentUpTo\+\+\)/);
    expect(FB).toMatch(/streamPromise\.then\(\(ok\) => \{[\s\S]{0,120}_flushToStream\(\)/);
  });

  it('collects every chunk before deciding where it goes', () => {
    // Anchored on the ASSIGNMENT, not the bare name: prose elsewhere in the
    // file mentions rec.onstop, and a comment that sorts earlier silently
    // inverted this slice into an empty string that passed nothing.
    const handler = FB.slice(FB.indexOf('rec.ondataavailable = e => {'), FB.indexOf('rec.onstop ='));
    expect(handler.indexOf('chunks.push(e.data)')).toBeLessThan(handler.indexOf('_flushToStream()'));
  });

  it('still falls back to batch when no socket ever arrives', () => {
    // _useStreaming starts false and only a resolved socket sets it true, so a
    // failed stream leaves every chunk in `chunks` for the batch path.
    expect(FB).toMatch(/_useStreaming = false;/);
  });

  it('warms the AudioContext off the keystroke', () => {
    expect(SND).toMatch(/function prime\(\)/);
    expect(SND).toMatch(/prime,/);                       // exported on SOUND
    expect(SND).toMatch(/visibilitychange/);             // re-warm on return
    const start = FB.slice(FB.indexOf('async function startRec()'), FB.indexOf('playStartSound();'));
    expect(start).toMatch(/QMSound\.prime\(\)/);
    expect(start.indexOf('prime()')).toBeLessThan(start.length);
  });

  it('measures the deaf window rather than leaving it to feel', () => {
    expect(FB).toMatch(/deaf window \$\{deaf\}ms/);
  });
});

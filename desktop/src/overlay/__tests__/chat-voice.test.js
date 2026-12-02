import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';


const require_ = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const stripComments = (s) => String(s).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/[ \t]\/\/[^\n]*/g, '');
const squeeze = (s) => stripComments(s).replace(/\s+/g, '');

describe('shared voice-text transforms', () => {
  const { applyVoiceEdits, cleanDisfluencies, capitalizeFirst } = require_(
    path.join(DESKTOP, 'src', 'shared', 'voice-text.js'),
  );

  it('keeps only what follows the last spoken correction', () => {
    expect(applyVoiceEdits('Meeting is Tuesday scratch that it\'s Wednesday')).toBe("it's Wednesday");
    expect(applyVoiceEdits('Call him scratch that email him scratch that message him')).toBe('message him');
  });

  it('a long message keeps every word — natural phrases are not edit commands', () => {
    const said = "Hi Yolanda, this is Sami from unit 4B. I got a notice that my rent went up again and I already paid the late fee last month, I mean, if you could please call me back at 4 0 7 8 7 9 6 5 2 8, that'd be appreciated.";
    expect(applyVoiceEdits(said)).toBe(said);
    for (const v of ['No wait, that is fine.', 'Sorry no, I meant the other one.', 'Never mind the cost, just book it.', 'Not that one, the blue one.', 'Well actually it went fine.']) {
      expect(applyVoiceEdits(v)).toBe(v);
    }
  });

  it('matches whole words only ("Hi, meaning" is not "I mean", "cannot that" is not "not that")', () => {
    expect(applyVoiceEdits('Hi, meaning well, I wanted to ask about the lease.')).toBe('Hi, meaning well, I wanted to ask about the lease.');
    expect(applyVoiceEdits('I cannot that easily explain it.')).toBe('I cannot that easily explain it.');
  });

  it('"scratch that" drops only the sentence before it; earlier sentences stay', () => {
    expect(applyVoiceEdits('Hi Yolanda. Send it Tuesday, scratch that, send it Friday. Thanks.')).toBe('Hi Yolanda. send it Friday. Thanks.');
  });

  it('requests that sound like commands stay requests; spoken alone, they edit', () => {
    expect(applyVoiceEdits('Please delete that file from the drive')).toBe('Please delete that file from the drive');
    expect(applyVoiceEdits('We need to start over with the vendor')).toBe('We need to start over with the vendor');
    expect(applyVoiceEdits('Do not forget that the meeting is at 3')).toBe('Do not forget that the meeting is at 3');
    expect(applyVoiceEdits('Send it to John. Delete that. Send it to Mary.')).toBe('Send it to Mary.');
    expect(applyVoiceEdits('Ugh, this is wrong. Start over. Write a polite note.')).toBe('Write a polite note.');
    expect(applyVoiceEdits('Book Tuesday and Wednesday, scratch all that, book Friday')).toBe('book Friday');
  });

  it('leaves ordinary speech untouched', () => {
    expect(applyVoiceEdits('send a reply to this email')).toBe('send a reply to this email');
    expect(cleanDisfluencies('send a reply to this email')).toBe('send a reply to this email');
  });

  it('drops a stutter but keeps deliberate repetition', () => {
    expect(cleanDisfluencies('I I need the report')).toBe('I need the report');
    expect(cleanDisfluencies('very very good')).toBe('very good');
  });

  it('survives empty and nullish input', () => {
    for (const v of ['', null, undefined]) {
      expect(applyVoiceEdits(v)).toBe(v);
      expect(cleanDisfluencies(v)).toBe(v);
      expect(capitalizeFirst(v)).toBe(v);
    }
  });

  it('capitalises the first word Deepgram left lowercase (issue 5)', () => {
    expect(capitalizeFirst("bro, I think it's good")).toBe("Bro, I think it's good");
    expect(capitalizeFirst('"hey there"')).toBe('"Hey there"');
    expect(capitalizeFirst('(just testing)')).toBe('(Just testing)');
  });

  it('only ever ADDS a capital — never corrupts other openers', () => {
    expect(capitalizeFirst('Already capital')).toBe('Already capital');
    expect(capitalizeFirst('42 tabs open')).toBe('42 tabs open');
    expect(capitalizeFirst('  spaced')).toBe('  Spaced');
  });

  it('the strip still gets them from where it always did', () => {
    expect(squeeze(read('src', 'strip', 'state.js')))
      .toContain("export{applyVoiceEdits,cleanDisfluencies,capitalizeFirst}from'../shared/voice-text.js';");
    expect(read('src', 'strip', 'mic.js'))
      .toContain("import { CFG, cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from './state.js';");
  });

  it('every fresh-transcript surface capitalises the opener', () => {
    expect(read('src', 'strip', 'mic.js')).toContain('capitalizeFirst(cleanDisfluencies(applyVoiceEdits(');
    expect(read('src', 'strip', 'voice.js')).toContain('capitalizeFirst(cleanDisfluencies(applyVoiceEdits(');
    expect(read('src', 'overlay', 'ipc-handlers.js')).toContain('capitalizeFirst(cleanDisfluencies(applyVoiceEdits(');
  });
});

describe('chat composer mic', () => {
  const H = read('src', 'overlay', 'ipc-handlers.js');
  const S = squeeze(H);

  it('actually records, instead of only announcing that it is recording', () => {
    expect(S).toContain('newMediaRecorder(stream');
    expect(S).toContain('acquireMic({');
    expect(S).toContain('window.electronAPI.transcribeAudio(awaitblob.arrayBuffer(),mimeType)');
  });

  it('sends the transcript rather than parking it in the box', () => {
    expect(S).toContain('if(text){_switchToChatTab();sendMessage(text);}');
    expect(S).toContain('cleanDisfluencies(applyVoiceEdits(');
    expect(H).toContain("import { cleanDisfluencies, applyVoiceEdits, capitalizeFirst } from '../shared/voice-text.js';");
  });

  it('keeps the strip-exclusion signalling it already had', () => {
    expect(S).toContain('window.electronAPI.overlayMicStarted()');
    expect(S).toContain('window.electronAPI.overlayMicStopped()');
  });

  it('releases the device on every exit path', () => {
    const rel = squeeze(H.slice(H.indexOf('function _releaseMic'), H.indexOf('async function _startVoiceInput')));
    expect(rel).toContain('_micStream?.getTracks().forEach(t=>t.stop())');
    const start = H.slice(H.indexOf('async function _startVoiceInput'), H.indexOf('function _stopVoiceInput'));
    expect(squeeze(start.slice(start.indexOf('onstop')))).toContain('_releaseMic();');
    expect(squeeze(start.slice(start.indexOf('catch (err)')))).toContain('_releaseMic();');
  });

  it('flushes the tail of the sentence before stopping', () => {
    expect(squeeze(H.slice(H.indexOf('function _stopVoiceInput')))).toContain('},300);');
  });

  it('Escape throws the take away instead of sending it', () => {
    expect(S).toContain("if(e.key==='Escape'&&_overlayMicRecording)");
    expect(S).toContain('_stopVoiceInput({cancel:true})');
  });

  it('a denied mic reaches the explainer, a missing one stays quiet', () => {
    expect(S).toContain("err?.name==='NotFoundError'");
    expect(S).toContain('window.electronAPI.micPermissionDenied?.()');
    expect(squeeze(read('preload.js'))).toContain("micPermissionDenied:()=>ipcRenderer.send('mic-permission-denied')");
  });
});

describe('the listening state is legible on both surfaces', () => {
  const H = read('src', 'overlay', 'ipc-handlers.js');
  const S = squeeze(H);
  const CSS = squeeze(read('css', 'overlay', '06-history.css'));
  const STRIP_CSS = squeeze(read('css', 'strip', '04-command.css'));

  it('the composer becomes the recording rather than sitting beside it', () => {
    expect(S).toContain("inputBar?.classList.toggle('recording',on)");
    expect(CSS).toContain('.chats-input-bar.recording.chats-input-mic,.chats-input-bar.recording.chats-input-field,.chats-input-bar.recording.chats-input-send,.chats-input-bar.recording.chats-input-stop{display:none!important;}');
    expect(CSS).toContain('.chats-input-bar.recording.chats-listen{display:flex;}');
  });

  it('the level meter reflects real audio, not a canned animation', () => {
    expect(S).toContain('_levelCtx.createMediaStreamSource(stream)');
    expect(S).toContain('analyser.getByteFrequencyData(bins)');
    expect(S).toContain('el.style.transform=`scaleY(');
    expect(S).toContain('constband=Math.max(1,Math.floor(bins.length/(spans.length*2)))');
  });

  it('the meter releases the device — an open AudioContext holds the mic', () => {
    const stop = squeeze(H.slice(H.indexOf('function _stopLevelMeter'), H.indexOf('function _setMicState')));
    expect(stop).toContain('cancelAnimationFrame(_levelRaf)');
    expect(stop).toContain('_levelCtx?.close()');
    expect(squeeze(H.slice(H.indexOf('function _releaseMic')))).toContain('_stopLevelMeter();');
  });

  it('a red pulsing dot marks live, and stops being red once it is not', () => {
    expect(CSS).toContain('.chats-listen-label::before{');
    expect(CSS).toContain('animation:chatsListenPulse1.4sease-in-outinfinite;');
    expect(CSS).toContain('.chats-input-bar.recording.transcribing.chats-listen-label::before{background:rgba(255,255,255,0.35);animation:none;}');
    expect(STRIP_CSS).toContain('.listen-label::before{');
    expect(STRIP_CSS).toContain('.listening-pill.processing.listen-label::before,.listening-pill.done.listen-label::before{background:rgba(255,255,255,0.35);animation:none;}');
  });

  it('both surfaces count elapsed time, and stop when recording does', () => {
    expect(S).toContain("listenTime.textContent=_fmtElapsed(Date.now()-_startedAt)");
    const MIC = read('src', 'strip', 'mic.js');
    expect(squeeze(MIC)).toContain('_startListenClock();');
    expect((MIC.match(/_stopListenClock\(\);/g) || []).length).toBeGreaterThanOrEqual(2);
    expect(STRIP_CSS).toContain('.listening-pill.processing.listen-time,.listening-pill.done.listen-time{display:none;}');
  });

  it('confirm sits in the mic slot and cancel in the send slot — as in the strip', () => {
    const HTML = read('overlay.html');
    const bar = HTML.slice(HTML.indexOf('<div class="chats-input-bar"'), HTML.indexOf('id="chatsInputField"'));
    expect(bar.indexOf('chatsListenConfirm')).toBeGreaterThan(-1);
    expect(bar.indexOf('chatsListenConfirm')).toBeLessThan(bar.indexOf('chatsListenCancel'));
    expect(S).toContain("$('chatsListenConfirm')?.addEventListener('click',()=>_stopVoiceInput())");
    expect(S).toContain("$('chatsListenCancel')?.addEventListener('click',()=>_stopVoiceInput({cancel:true}))");
  });

  it('the silence between stopping and answering is filled', () => {
    expect(S).toContain('_setTranscribing();');
    expect(squeeze(H.slice(H.indexOf('function _setTranscribing')))).toContain("classList.add('transcribing')");
    expect(CSS).toContain('animation:chatsListenSpin0.7slinearinfinite;');
    expect(CSS).toContain('.chats-input-bar.recording.transcribing.chats-listen-cancel{opacity:0.3;pointer-events:none;}');
  });

  it('an empty or failed transcription says so instead of vanishing', () => {
    expect(S).toContain("showOk('Didn’tcatchthat—tryagain')");
    expect(S).toContain("showOk('Couldn’ttranscribethat')");
  });
});

describe('chat reading type', () => {
  const CSS = squeeze(read('css', 'overlay', '06-history.css'));

  it('both bubbles and the composer share one size', () => {
    const hits = CSS.match(/font-size:15\.5px/g) || [];
    expect(hits.length, 'user bubble + ai bubble + composer + h4').toBeGreaterThanOrEqual(3);
    expect(CSS).toContain('font-size:15.5px;line-height:1.55;color:#fff;');
    expect(CSS).toContain('font-size:15.5px;line-height:1.65;');
    expect(CSS).toContain('font-family:var(--font);font-size:15.5px;line-height:1.5;');
  });

  it('markdown headings stay above the body they head', () => {
    expect(CSS).toContain('.chat-msg-ai.chat-msg-bubbleh3{font-size:17px;}');
    expect(CSS).toContain('.chat-msg-ai.chat-msg-bubbleh4{font-size:15.5px;}');
  });

  it('the history list moved with the thread', () => {
    expect(CSS).toContain('font-size:15px;font-weight:500;color:rgba(255,255,255,0.95);');
    expect(CSS).toContain('font-size:13.5px;line-height:1.5;color:rgba(255,255,255,0.55);');
  });
});

describe('context picker action icons', () => {
  const CAMERA = 'M12.5 8L16.5 5.5V14.5L12.5 12';
  const surfaces = [
    ['context-picker.js'],
    ['src', 'overlay', 'context-picker.js'],
    ['src', 'strip', 'app-context.js'],
  ];

  for (const f of surfaces) {
    it(`${f.join('/')}: Meeting Notes wears the camera, not a page`, () => {
      const src = read(...f);
      const i = src.search(/meet(ing)?Btn/);
      const row = src.slice(i, i + 900);
      expect(row, 'the camera glyph').toContain(CAMERA);
      expect(row, 'no document outline on this row').not.toContain('<path d="M14 2H6a2 2 0 0 0-2 2v16');
    });
  }

  it('the sidebar, the pickers and the onboarding tour all agree', () => {
    expect(read('overlay.html'), 'sidebar Meetings entry').toContain(CAMERA);
    const ob = read('onboarding.js');
    expect(ob).toContain('meeting: (s = 16');
    expect(ob).toContain("I.meeting(16, OB.ink), el('span', { class: 'ctx-row__name'");
  });
});

describe('chat thread rhythm', () => {
  const CSS = read('css', 'overlay', '06-history.css');
  const C = squeeze(CSS);

  it('uses two gaps — tight within a run, wider across a turn', () => {
    expect(C).toContain('.chats-messages{flex:1;overflow-y:auto;padding:12pxmax(var(--chat-gutter),calc((100%-var(--chat-col))/2));display:flex;flex-direction:column;gap:8px;}');
    expect(C).toContain('.chat-msg-user+.chat-msg-ai,.chat-msg-ai+.chat-msg-user{margin-top:12px;}');
  });

  it('every part of the thread takes its width from ONE token', () => {
    const body = (sel) => {
      const r = CSS.slice(CSS.indexOf(sel + '{'));
      return r.slice(0, r.indexOf('}'));
    };
    expect(CSS, 'the column is declared once').toMatch(/--chat-col:\s*560px/);
    expect((CSS.match(/--chat-col:/g) || []).length, 'and only once').toBe(1);
    expect(CSS, 'and so is its gutter').toMatch(/--chat-gutter:\s*24px/);

    for (const sel of ['.chats-messages', '.chats-input-bar', '.ctx-chips-row']) {
      expect(body(sel), `${sel} uses the token`).toMatch(/var\(--chat-col\)/);
      expect(body(sel), `${sel} carries no literal width`).not.toMatch(/max-width:\s*\d+px|calc\(\(100% - \d+px\)/);
    }
    expect(body('.chats-messages')).toMatch(/var\(--chat-gutter\)/);
    expect(body('.chats-input-wrapper')).toMatch(/var\(--chat-gutter\)/);
    expect(body('.chats-input-wrapper'), 'no literal gutter').not.toMatch(/padding:5px 30px/);
    expect(body('.chats-messages'), 'no fixed inset pretending to be a column').not.toMatch(/140px/);
  });

  it('does not carry a wrapper rule that never applies', () => {
    expect(C).not.toContain('.chats-messages-inner{');
    const SRC = read('src', 'overlay', 'ipc-handlers.js');
    const HTML = read('overlay.html');
    expect(SRC + HTML).not.toContain('chats-messages-inner');
  });

  it('the 28px flat gap is gone from both message containers', () => {
    const inner = CSS.slice(CSS.indexOf('.chats-messages{'), CSS.indexOf('.chat-msg{'));
    expect(inner).not.toMatch(/gap:\s*28px/);
  });

  it('the selectors match the classes the renderer actually writes', () => {
    const H = read('src', 'overlay', 'ipc-handlers.js');
    expect(H).toContain("'chat-msg chat-msg-user'");
    expect(H).toContain("'chat-msg chat-msg-ai'");
  });
});

describe('the chat column is owned by exactly one stylesheet', () => {
  const DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'css', 'overlay');
  const OWNER = '06-history.css';
  const COLUMN = ['.chats-messages', '.chats-input-wrapper', '.chats-input-bar', '.ctx-chips-row'];
  const SIZING = /(^|[;{\s])(width|max-width|min-width|padding-left|padding-right|padding-inline|margin-left|margin-right|margin-inline|padding|margin)\s*:/;

  it('no other overlay stylesheet sizes a column container', () => {
    const offenders = [];
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.css') && f !== OWNER)) {
      const css = readFileSync(path.join(DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
      const re = /([^{}]+)\{([^{}]*)\}/g;
      let m;
      while ((m = re.exec(css))) {
        const selectors = m[1].split(',').map((x) => x.trim());
        const hits = selectors.some((sel) => COLUMN.some((c) => sel === c || sel.endsWith(c)));
        if (hits && SIZING.test(m[2])) {
          offenders.push(`${file}: ${selectors.join(', ')} { ${m[2].trim().slice(0, 60)} }`);
        }
      }
    }
    expect(
      offenders,
      `Only ${OWNER} may size the chat column — it owns --chat-col and --chat-gutter. `
      + 'A later file setting a width here silently becomes the real one.'
    ).toEqual([]);
  });

  it('and the positioning rule that used to is down to positioning', () => {
    const css = readFileSync(path.join(DIR, '17-context-picker.css'), 'utf8');
    const rule = css.slice(css.indexOf('.chats-input-wrapper {'));
    const body = rule.slice(0, rule.indexOf('}'));
    expect(body, 'the popup still needs a positioned ancestor').toMatch(/position:\s*relative/);
    expect(body).not.toMatch(/max-width/);
    expect(body).not.toMatch(/margin/);
  });
});

describe('the message timestamp appears with the actions, not before them', () => {
  const CSS = read('css', 'overlay', '06-history.css');
  const rule = (sel) => {
    const i = CSS.indexOf(sel + '{');
    return i < 0 ? '' : CSS.slice(i, CSS.indexOf('}', i));
  };

  it('is hidden until the message is hovered', () => {
    expect(rule('.chat-msg-time'), 'hidden at rest').toMatch(/opacity:\s*0\s*;/);
    expect(CSS).toMatch(/\.chat-msg:hover \.chat-msg-time\{\s*opacity:\s*1;\s*\}/);
  });

  it('reveals on the same trigger and timing as the action row', () => {
    const actions = rule('.chat-msg-actions');
    expect(actions).toMatch(/opacity:\s*0\s*;/);
    const dur = (r) => (r.match(/transition:[^;]*?([\d.]+)s/) || [])[1];
    expect(dur(rule('.chat-msg-time')), 'same fade as the actions').toBe(dur(actions));
  });

  it('uses opacity, so the thread cannot jump under the cursor', () => {
    const r = rule('.chat-msg-time');
    expect(r).not.toMatch(/display:\s*none/);
    expect(r).not.toMatch(/visibility:\s*hidden/);
    expect(CSS).not.toMatch(/\.chat-msg:hover \.chat-msg-time\{[^}]*display:/);
  });

  it('no longer has a colour-only hover that left it visible', () => {
    expect(CSS, 'the old rule changed colour and nothing else')
      .not.toMatch(/\.chat-msg:hover \.chat-msg-time\{\s*color:/);
  });
});

describe('the context popup is anchored to the column', () => {
  const CSS = read('css', 'overlay', '17-context-picker.css');
  const rule = (() => {
    const i = CSS.indexOf('.ctx-picker-popover {');
    return CSS.slice(i, CSS.indexOf('}', i));
  })();

  it('computes its left edge from the column tokens', () => {
    expect(rule).toMatch(/var\(--chat-col\)/);
    expect(rule).toMatch(/var\(--chat-gutter\)/);
    expect(rule.replace(/\s+/g, '')).toContain('left:max(var(--chat-gutter),calc((100%-var(--chat-col))/2))');
  });

  it('does not anchor to the wrapper’s edge any more', () => {
    expect(rule, 'left:0 is the wrapper, not the column').not.toMatch(/left:\s*0\s*;/);
  });

  it('still opens upward, above the row it belongs to', () => {
    expect(rule).toMatch(/bottom:\s*calc\(100% \+ 8px\)/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require_ = createRequire(import.meta.url);
const { commandReferencesScreen, wantsFreshScreen } = require_(path.join(ROOT, 'desktop/lib/screenRef.js'));
const { pickRetargetHwnd } = require_(path.join(ROOT, 'desktop/lib/captureTarget.js'));
const CAPTURE = readFileSync(path.join(ROOT, 'desktop/lib/screenCapture.js'), 'utf8');
const ENGINE = readFileSync(path.join(ROOT, 'server/actionEngine.js'), 'utf8');
const CONTEXT = readFileSync(path.join(ROOT, 'desktop/lib/commandContext.js'), 'utf8');

/**
 * ASKED TO FILL IN A FORM, IT DESCRIBED ITSELF.
 *
 * On a job-application form (Windows, Chrome) the user asked "based on my
 * resume, give me good responses for all of these". QuickMind asked what they
 * wanted instead of answering; "the ones I see in my screen" got a paragraph
 * about QuickMind's features; "i mean here" got another. Three faults:
 *
 * 1. THE GATE. On a follow-up only explicit screen nouns re-attach the screen,
 *    and the list had no form words: "i mean here", "fill these out" and
 *    "answer the questions on this page" all read as NOT about the screen.
 * 2. THE REPLAY. Every strip follow-up resent the previous turn's screen text
 *    as an explicit context, which outranks a fresh capture, so pointing at
 *    the screen again never looked at it again.
 * 3. THE PROMPT. The system prompt spent a long section on QuickMind's own
 *    features, with a canned "Can you see my screen? → yes, QuickMind reads
 *    text…" answer, and had no rule that a screen full of questions plus
 *    "answer these" means: answer every one now, from what you know of the user.
 */
describe('follow-ups that point at a form on screen re-attach the screen', () => {
  const keeps = (c) => commandReferencesScreen(c, { isFollowUp: true });

  it('the phrasings from the field report', () => {
    for (const q of [
      'the ones I see in my screen',
      'tell me what you see in my screen',
      'i mean here',
      'fill these out',
      'answer the questions on this page',
      'give me good responses for all of these',
      'fill out this form',
      'what should I put in these fields',
      'help me answer this application',
      // second field report: said with the form on screen, as a follow-up
      'write me responses for these',
      'give me answers to these questions',
      'draft replies for all of these',
    ]) expect(keeps(q), q).toBe(true);
  });

  it('still leaves follow-ups about the previous answer alone', () => {
    for (const q of ['expand on that', 'make it shorter', 'thanks', 'as you see fit, pick one', 'can you make that more formal']) {
      expect(keeps(q), q).toBe(false);
    }
  });
});

describe('a follow-up that points at the screen captures it again', () => {
  it('wants a fresh screen only on a follow-up that references it', () => {
    expect(wantsFreshScreen('tell me what you see in my screen', { isFollowUp: true })).toBe(true);
    expect(wantsFreshScreen('i mean here', { isFollowUp: true })).toBe(true);
    expect(wantsFreshScreen('make it shorter', { isFollowUp: true })).toBe(false);
    // the first turn has no replayed text to distrust
    expect(wantsFreshScreen('what is this?', { isFollowUp: false })).toBe(false);
  });

  it('drops the replayed renderer text before the capture chain runs', () => {
    const at = CONTEXT.indexOf('let sc = screenContext || null;');
    const drop = CONTEXT.indexOf('wantsFreshScreen(command, { isFollowUp })');
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(at);
  });
});

describe('the prompt does the task on the screen instead of describing QuickMind', () => {
  it('has no canned "yes, QuickMind reads text" answer for screen questions', () => {
    expect(ENGINE).not.toMatch(/"Can you see my screen\?" → yes, QuickMind reads text/);
  });

  it('treats "these / here / the ones on my screen" as the screen content, never a question about QuickMind', () => {
    expect(ENGINE).toMatch(/POINTING AT THE SCREEN IS NEVER A QUESTION ABOUT QUICKMIND/);
  });

  it('answers every question on a visible form, in order, without asking what the user wants', () => {
    expect(ENGINE).toMatch(/FORMS AND QUESTION LISTS ON SCREEN/);
    expect(ENGINE).toMatch(/answer EVERY question/);
    expect(ENGINE).toMatch(/Do not ask which ones, and do not ask what kind of answers they want/);
  });

  it('fills gaps with the best answer and a marked placeholder, not a clarifying question', () => {
    expect(ENGINE).toMatch(/\[bracketed placeholder\]/);
  });
});

/**
 * SECOND FIELD REPORT: IT NEVER READ THE PAGE AT ALL.
 *
 * The strip was already open (the dev run opens it at launch) and the user
 * clicked into it from Chrome. QuickMind was the foreground window, so the
 * Windows capture retargets to "the last app", which is recorded only when the
 * strip is opened by a hotkey or the pill: "retargeting to last app hwnd=none",
 * then "no text", on every turn. The focus tracker had Chrome (the PolicyMe tab)
 * at the top of recentApps the whole time; the Mac path already falls back to
 * it, Windows did not. With nothing on screen the model then answered a form it
 * made up (LinkedIn URL, Ruby on Rails).
 */
describe('typing into an already-open strip still reads the app underneath (Windows)', () => {
  const own = new Set(['111']);
  const isOwn = (h) => own.has(String(h));

  it('uses the recorded last app when there is one', () => {
    expect(pickRetargetHwnd({ lastFocusedApp: { platform: 'win32', hwnd: '787350' }, recentApps: [{ hwnd: '42' }], isOwn })).toBe('787350');
  });

  it('falls back to the most recent real app when nothing was recorded', () => {
    expect(pickRetargetHwnd({ lastFocusedApp: null, recentApps: [{ hwnd: null }, { hwnd: '787350' }, { hwnd: '42' }], isOwn })).toBe('787350');
  });

  it('never picks a QuickMind window, and gives up cleanly when there is nothing', () => {
    expect(pickRetargetHwnd({ lastFocusedApp: { platform: 'win32', hwnd: '111' }, recentApps: [{ hwnd: '111' }, { hwnd: '9' }], isOwn })).toBe('9');
    expect(pickRetargetHwnd({ lastFocusedApp: null, recentApps: [], isOwn })).toBe(0);
  });

  it('is what the Windows capture uses', () => {
    // recentApps now arrives with the tracker's CURRENT app first (a revisited
    // browser tab is not moved to the head) — the rest of the list follows.
    // …and the tracker's live current app outranks the hotkey-time lastFocusedApp
    expect(CAPTURE).toMatch(/pickRetargetHwnd\(\{ lastFocusedApp: _lastFocused, recentApps: _ordered, isOwn: _isOwnWindowHandle \}\)/);
    // whichever was recorded more recently (screenRef.newerRetargetSource)
    expect(CAPTURE).toMatch(/const _lastFocused = _src === 'current' \? \{ platform: 'win32', hwnd: String\(_cur\.hwnd\) \} : state\.lastFocusedApp;/);
    expect(CAPTURE).toMatch(/const _ordered = _cur \? \[_cur, \.\.\.\(state\.recentApps \|\| \[\]\)\.filter\(a => a !== _cur\)\] : state\.recentApps;/);
  });
});

describe('with no form in this turn\'s screen context it does not make one up', () => {
  it('answers only the questions that appear on the screen this turn', () => {
    expect(ENGINE).toMatch(/Answer ONLY the questions that actually appear in THIS turn's Screen Context; never invent or assume a form's questions/);
  });
});

/**
 * THIRD FIELD REPORT: "I can't see your screen right now. This can happen with
 * fullscreen games or DRM-protected video", about an ordinary fullscreen
 * window. The pre-warmed capture gets 250 ms; past that the turn used the
 * last-known capture, which is cleared whenever the strip closes or a chat
 * starts — so usually nothing. A big fullscreen window is exactly where the
 * capture takes longer, and the honest-failure marker then blamed DRM.
 */
describe('a question about the screen waits for the screen', () => {
  it('extends the wait when the command references the screen', () => {
    const at250 = CONTEXT.indexOf('const SCREEN_WAIT_MS = 250;');
    const extend = CONTEXT.indexOf('const SCREEN_REF_WAIT_MS = 3000;');
    // The last-known fallback (now: only a capture of what is in front NOW —
    // contextRules.pickCurrentScreen, never the "[Screen captured]" label).
    const fallback = CONTEXT.indexOf("sc = require('./contextRules').pickCurrentScreen({ last: state.lastScreenCapture, nowSig: _fgSig }) || \"\";");
    expect(fallback).toBeGreaterThan(-1);
    expect(at250).toBeGreaterThan(-1);
    expect(extend).toBeGreaterThan(at250);
    expect(extend).toBeLessThan(fallback);            // before giving up on the real capture
    expect(CONTEXT).toMatch(/if \(_asksAboutScreen\) \{/);
  });

  it('does not blame fullscreen or DRM for a capture that only ran out of time', () => {
    expect(CONTEXT).toMatch(/const _why = _captureBounded\s*\n\s*\? 'the screen capture did not finish in time/);
  });
});

describe('the desktop\'s own notices are never saved as memory', () => {
  const AI = readFileSync(path.join(ROOT, 'server/routes/ai.js'), 'utf8');
  it('screen text is not saved as memory at all (ADR 0021); extraction reads the notice-free text', () => {
    expect(AI).not.toMatch(/saveChunks\(userId, 'highlighted'/);
    expect(AI).toMatch(/const textScreenContext = \(_screenOnly && typeof _screenOnly === 'string'\) \? _screenOnly : '';/);
  });
  it('and the desktop\'s marker rule recognises exactly those notices', async () => {
    const { isContextMarker, SCREEN_CONTEXT_OFF_MARKER } = require_(path.join(ROOT, 'desktop/lib/contextRules.js'));
    expect(isContextMarker(SCREEN_CONTEXT_OFF_MARKER)).toBe(true);
    expect(isContextMarker('[SCREEN CAPTURE UNAVAILABLE: "x" could not be captured]')).toBe(true);
    expect(isContextMarker("[QuickMind can't read the screen because macOS Screen Recording permission is not granted. …]")).toBe(true);
    expect(isContextMarker('[Focused app: Chrome]\n\nreal text')).toBe(false);
  });
});

describe('the server treats the desktop\'s notices as instructions, not screen content', () => {
  const { withoutNotices } = require_(path.join(ROOT, 'server/contextNotices.js'));
  const AI = readFileSync(path.join(ROOT, 'server/routes/ai.js'), 'utf8');
  it('withoutNotices strips each notice wherever it sits, and nothing else', () => {
    expect(withoutNotices('[SCREEN CONTEXT OFF: the user turned Screen Context off …]')).toBe('');
    expect(withoutNotices('[Meeting Notes — Zoom]\nsummary\n\n[SCREEN CAPTURE UNAVAILABLE: "x" could not be captured — …]')).toBe('[Meeting Notes — Zoom]\nsummary');
    expect(withoutNotices("[QuickMind can't read the screen because macOS Accessibility permission is not granted. …]")).toBe('');
    expect(withoutNotices('[Focused app: Chrome]\n\nreal text')).toBe('[Focused app: Chrome]\n\nreal text');
    expect(withoutNotices(undefined)).toBe(undefined);
  });
  it('every "what is on screen" use reads the notice-free text; the prompt keeps the notice', () => {
    expect(AI).toMatch(/const _screenOnly = require\('\.\.\/contextNotices'\)\.withoutNotices\(screenContext\);/);
    expect(AI).toMatch(/let baseScreenContext = _deartifact\(screenContext\);/);           // model still sees it
    expect(AI).toMatch(/const _pureScreenText = _deartifact\(_screenOnly\);/);              // web-search path
    expect(AI).toMatch(/const retrievalQuery = \(_screenOnly && /);                        // memory retrieval
    expect(AI).toMatch(/const _hasScreenText = \(_screenOnly && /);                        // lean mode
    expect(AI).not.toMatch(/const _chunkText = /);                                        // no screen chunks (ADR 0021)
    expect(AI).toMatch(/const textScreenContext = \(_screenOnly && /);                     // memory extraction
  });
});

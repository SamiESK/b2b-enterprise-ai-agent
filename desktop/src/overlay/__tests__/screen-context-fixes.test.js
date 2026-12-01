import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// ── Screen-context review: twelve bugs, each pinned here ─────────────────────
//
// The pure rules are tested directly (lib/activeTabGate, lib/contextRules,
// lib/screenRef). The files that wire them need a live Electron main process
// and cannot be loaded here, so their wiring is pinned at the source level —
// the repo's convention for these files (see screen-task-followups.test.js).
//
//  1  a pinned background tab got the ACTIVE tab's PDF/Gmail/extension text
//  2  voice commands switched browser tabs on Windows to read pinned tabs
//  3  "[The user's current screen]" was an old capture, even with Screen Context off
//  4  macOS: from the overlay (QuickMind in front) no picture could ever be sent
//  5  Windows: no window → no display fallback, though the comment promised one
//  6  voice follow-ups after a tab switch kept the old, un-fixed screen gate
//  7  the hotkey read keyed off the focus poller (lags ~1 s) instead of the OS
//  8  a URL in the command threw away pinned-app text but kept its screenshot
//  9  pasting an image dropped every pinned/display screenshot (typed path)
// 10  macOS: short pages and the "could not read" note were thrown away
// 11  the shared Screen Context switch was ignored by the strip and voice paths
// 12  Notes "Polish"/auto-title ran on the label "[Screen captured]", not the note

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const require_ = createRequire(import.meta.url);
const lib = (name) => require_(path.join(DESKTOP, 'lib', name));

const { activeTabServes, stripBrowserSuffix } = lib('activeTabGate.js');
const { pickCurrentScreen, mergeUrlContext, withoutUrls, screenImagesToSend, isContextMarker, SCREEN_CONTEXT_OFF_MARKER } = lib('contextRules.js');
const { commandReferencesScreen, currentFgApp, fgSignature, followUpForGate } = lib('screenRef.js');
const { tabTitlesMatch } = lib('tabTitleMatch.js');

const CONTEXT = read('lib/commandContext.js');
const CAPTURE = read('lib/screenCapture.js');
const MAC = read('lib/macCapture.js');
const PDF = read('lib/pdfExtract.js');
const WIN = read('lib/winCapture.js');
const STRIP = read('ipc/strip.js');
const PILL = read('ipc/pill.js');
const CONV = read('ipc/conversations.js');

// ─────────────────────────────────────────────────────────────────────────────
describe('1 · active-tab readers only answer for the tab that was asked for', () => {
  it('no specific tab asked → the active tab is the target', () => {
    expect(activeTabServes('', 'Anything')).toBe(true);
    expect(activeTabServes(null, null)).toBe(true);
    expect(activeTabServes(undefined, 'Inbox')).toBe(true);
  });
  it('a specific tab → only a confident title match counts', () => {
    expect(activeTabServes('Quarterly report.pdf', 'Quarterly report.pdf')).toBe(true);
    expect(activeTabServes('Inbox - me@x.com - Gmail', '(3) Inbox - me@x.com - Gmail')).toBe(true);
    expect(activeTabServes('Quarterly report.pdf', 'YouTube')).toBe(false);
    expect(activeTabServes('Google Docs', 'Google Drive')).toBe(false);
  });
  it('an unknown active title is never evidence', () => {
    expect(activeTabServes('Quarterly report.pdf', null)).toBe(false);
    expect(activeTabServes('Quarterly report.pdf', '')).toBe(false);
  });
  it('Windows titles lose their browser suffix (one list, shared with winCapture)', () => {
    expect(stripBrowserSuffix('Inbox - Google Chrome')).toBe('Inbox');
    expect(stripBrowserSuffix('Docs - Microsoft Edge')).toBe('Docs');
    expect(stripBrowserSuffix('Untitled - Notepad')).toBe('Untitled - Notepad');
    // Edge spells its name with a zero-width space
    expect(stripBrowserSuffix('Inbox - Microsoft\u200B Edge')).toBe('Inbox');
    expect(stripBrowserSuffix('Inbox - Microsoft\u200BEdge')).toBe('Inbox');
    expect(WIN).toMatch(/require\('\.\/activeTabGate'\)/);
    expect(WIN).not.toMatch(/const BROWSER_TITLE_SUFFIXES = \[/);
  });
  it('the extension rung, the Mac URL rung and the Windows URL rung all check', () => {
    expect(PDF).toMatch(/_servesTab\(spec\.tabTitle, r\.title\)/);               // extension
    expect(PDF).toMatch(/_servesTab\(spec\.tabTitle, active\.title\)/);          // macOS
    // _servesTab = activeTabServes on the raw title OR on the cleaned one (macOS
    // focused titles arrive cleaned, AppleScript/extension titles raw)
    expect(PDF).toMatch(/function _servesTab\(want, activeRaw\)/);
    expect(PDF).toMatch(/activeTabServes\(want, require\('\.\/macCapture'\)\.cleanBrowserTitle\(activeRaw\)\)/);
    expect(PDF).toMatch(/showing = activeTabServes\(spec\.tabTitle, active\);/);   // Windows
    expect(PDF).toMatch(/if \(showing\) url = await _getUrlWin\(spec\.hwnd\)/);       // …checked BEFORE the helper runs
    // macOS reads URL and title in ONE script so they describe the same tab
    expect(PDF).toMatch(/\(URL of t\) & linefeed & \(title of t\)/);
    expect(PDF).not.toMatch(/_getUrlMac\(/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('2 · voice reads pinned tabs through the same no-switch ladder', () => {
  it('the ladder is one exported function the typed path calls', () => {
    expect(CONTEXT).toMatch(/async function readExplicitAppsWin\(explicitApps, \{ screenshots = true \} = \{\}\)/);
    expect(CONTEXT).toMatch(/await readExplicitAppsWin\(explicitApps, \{ screenshots: true \}\)/);
    expect(CONTEXT).toMatch(/module\.exports = \{[^}]*readExplicitAppsWin/);
  });
  it('the voice pre-extract uses it on Windows, text only', () => {
    expect(PILL).toMatch(/readExplicitAppsWin\(candidates, \{ screenshots: false \}\)/);
  });
  it('the ladder keeps the full PDF/Gmail read (rung 0) — voice had it before and must not lose it', () => {
    const fn = CONTEXT.slice(CONTEXT.indexOf('async function readExplicitAppsWin'), CONTEXT.indexOf('async function resolveCommandContext'));
    expect(fn).toMatch(/tryExtractFromBrowser\(\{ hwnd: t\.hwnd, tabTitle: t\.tabTitle, url: t\.url \|\| null \}\)/);
    expect(fn.indexOf('RUNG 0')).toBeLessThan(fn.indexOf('RUNG 1'));
  });
  it('voice screenshots unread pinned apps whatever the text length (the title+URL note is long)', () => {
    expect(CONTEXT).toMatch(/return \{ text: [^}]*mixedVisualCapture, failedNonBrowser \}/);
    expect(PILL).toMatch(/if \(textLen < 200 \|\| _isCodeEditor \|\| _preExtractUnreadApps\)/);
  });
  it('the ladder never hands a tab title to the UIA reader (that is what switches tabs)', () => {
    const fn = CONTEXT.slice(CONTEXT.indexOf('async function readExplicitAppsWin'), CONTEXT.indexOf('async function resolveCommandContext'));
    expect(fn).toMatch(/nonBrowserSpecs\.push\(\{ hwnd: t\.hwnd, tabTitle: '',/);
    expect(fn).toMatch(/nonBrowserSpecs\.push\(\{ hwnd: a\.hwnd, tabTitle: '',/);
    // Non-browser windows are pictured only when the caller wants pictures; an
    // on-screen tab's window is captured as it is, with no tab title either.
    expect(fn).toMatch(/const failed = screenshots \? failedNonBrowser : \[\];/);
    expect(fn).toMatch(/_shownUnread\.map\(t => \(\{ hwnd: t\.hwnd, tabTitle: '', displayName: t\.displayName \}\)\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('3 · "the user\'s current screen" is current, and never with Screen Context off', () => {
  const cap = (sig) => ({ text: 'x', imageBuffer: Buffer.from('i'), fgSig: sig });
  it('off → nothing, whatever is remembered', () => {
    expect(pickCurrentScreen({ bareCapture: false, fresh: cap('a'), last: cap('a'), nowSig: 'a' })).toBe(null);
  });
  it('a capture taken this turn wins', () => {
    const f = cap('a');
    expect(pickCurrentScreen({ fresh: f, last: cap('b'), nowSig: 'b' })).toBe(f);
  });
  it('a remembered capture only when it shows what is in front now', () => {
    const l = cap('chrome|Doc');
    expect(pickCurrentScreen({ last: l, nowSig: 'chrome|Doc' })).toBe(l);
    expect(pickCurrentScreen({ last: l, nowSig: 'slack|DM' })).toBe(null);
    expect(pickCurrentScreen({ last: { text: 'x' }, nowSig: 'slack|DM' })).toBe(null); // unstamped = unknown
    expect(pickCurrentScreen({ last: l, nowSig: null })).toBe(null);
  });
  it('a label string is not a capture', () => {
    expect(pickCurrentScreen({ last: '[Screen captured]', nowSig: 'a' })).toBe(null);
  });
  it('wired: the resolver picks it, stamps captures, returns it; the strip attaches IT', () => {
    expect(CONTEXT).toMatch(/pickCurrentScreen\(\{\s*bareCapture, fresh: _freshCapture, last: state\.lastScreenCapture, nowSig: _fgSig,/);
    expect(CONTEXT).toMatch(/cap\.fgSig = _fgSig/);
    expect(CONTEXT).toMatch(/return \{ sc, hotkeyVisualCapture, mixedVisualCapture, includeCurrentScreen, currentScreen \}/);
    expect(STRIP).toMatch(/includeCurrentScreen && currentScreen\?\.imageBuffer/);
    expect(STRIP).not.toMatch(/includeCurrentScreen && state\.lastScreenCapture/);
  });
  it('the label "[Screen captured]" is never sent as screen text on a timeout or failure', () => {
    expect(CONTEXT).not.toMatch(/sc = state\.lastScreenCapture \|\| state\.lastScreenContext/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('4 · macOS: QuickMind in front still sends a picture of the app behind it', () => {
  it('the retarget screenshots that app\'s own front window when text is thin', () => {
    expect(CAPTURE).toMatch(/mc\.captureAppFrontWindowMac\(prevApp\)/);
    expect(MAC).toMatch(/async function captureAppFrontWindowMac\(appName\)/);
  });
  it('that capture is owner-scoped: never another app\'s window, never a title guess, never a region', () => {
    const fn = MAC.slice(MAC.indexOf('async function captureAppFrontWindowMac'), MAC.indexOf('/**', MAC.indexOf('async function captureAppFrontWindowMac')));
    expect(fn).toMatch(/require\('\.\/macWindowProbe'\)\.frontWindowOf\(appName\)/);
    expect(fn).not.toMatch(/desktopCapturer/);           // no cross-app title matching at all
    expect(fn).not.toMatch(/tabTitle/);                  // never switches a tab
    expect(fn).not.toMatch(/captureRegion|screencapture -R/); // never a region (would include our window)
    const probe = read('lib/macWindowProbe.js');
    // Owner-scoped, compared alike: WhatsApp's owner name carries an invisible
    // LEFT-TO-RIGHT MARK, which an exact comparison could never match
    // (mac-window-probe.test.js runs the comparison on that very row).
    expect(probe).toMatch(/if \(w\.kCGWindowLayer !== 0\) continue;\s*\n\s*if \(norm\(w\.kCGWindowOwnerName\) !== want\) continue;/);
  });
  it('the failure marker does not blame games/DRM for every empty capture, and says when Screen Context is off', () => {
    expect(CONTEXT).toMatch(/sc = require\('\.\/contextRules'\)\.SCREEN_CONTEXT_OFF_MARKER/);
    expect(read('lib/contextRules.js')).toMatch(/\[SCREEN CONTEXT OFF: /);
    expect(CONTEXT).toMatch(/minimised or on another desktop/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('5 · Windows: no foreground window → the display, but never when QuickMind is in front', () => {
  it('the fallback exists and is gated on who was in front', () => {
    expect(CAPTURE).toMatch(/captureScreenContextForHwnd\(fg, \{ allowDisplayFallback: !selfFront \}\)/);
    expect(CAPTURE).toMatch(/!fg && allowDisplayFallback/);
    expect(CAPTURE).toMatch(/async function captureScreenContextForHwnd\(fg, \{ allowDisplayFallback = false \} = \{\}\)/);
  });
  it('a blank/failed target window never falls back to a display grab with QuickMind in front', () => {
    expect(CAPTURE).toMatch(/if \(!result\.imageBuffer && allowDisplayFallback\)/);
    // a 0 handle while our window has focus is QuickMind, not "unknown"
    expect(CAPTURE).toMatch(/BrowserWindow\.getFocusedWindow\(\)\) selfFront = true/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('6 · one follow-up gate for typed and voice', () => {
  it('pronouns on a follow-up point at the screen when it changed or Screen Context is on', () => {
    expect(followUpForGate({ isFollowUp: false })).toBe(false);
    expect(followUpForGate({ isFollowUp: true })).toBe(true);
    expect(followUpForGate({ isFollowUp: true, screenChanged: true })).toBe(false);
    expect(followUpForGate({ isFollowUp: true, screenCtxOn: true })).toBe(false);
    // and the consequence the user sees:
    const q = 'what is this one?';
    expect(commandReferencesScreen(q, { isFollowUp: followUpForGate({ isFollowUp: true, screenChanged: true }) })).toBe(true);
    expect(commandReferencesScreen(q, { isFollowUp: followUpForGate({ isFollowUp: true }) })).toBe(false);
  });
  it('signatures', () => {
    expect(fgSignature(null)).toBe(null);
    expect(fgSignature({ id: 'c', displayName: 'Doc' })).toBe('c|Doc');
    expect(fgSignature({ id: 'c', name: 'Chrome' })).toBe('c|Chrome');
  });
  it('wired into both paths', () => {
    expect(CONTEXT).toMatch(/followUpForGate\(\{ isFollowUp, screenChanged: _screenChanged, screenCtxOn: _screenCtxOn \}\)/);
    expect(PILL).toMatch(/_screenRef\.followUpForGate\(\{/);
    expect(PILL).toMatch(/screenCtxOn: state\.screenContextChipOn === true/);
    expect(STRIP).toMatch(/state\.screenContextChipOn = Array\.isArray\(apps\) && apps\.some\(a => a && a\.autoFocus\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('7 · the capture names and reads what the OS says is in front', () => {
  it('macOS keys the rich read and the header off the frontmost app + focused title', () => {
    expect(CAPTURE).toMatch(/tryExtractFromBrowser\(\{ appName: appNow, tabTitle \}\)/);
    expect(CAPTURE).toMatch(/mc\.getFocusedWindowTitleMac\(\)/);
    expect(CAPTURE).toMatch(/withFocusHeader\(text, hdrApp\)/);
    expect(MAC).toMatch(/getFocusedWindowTitleMac: _getFocusedWindowTitleMac/);
  });
  it('Windows uses the window\'s live title, not the poller\'s cached tab title', () => {
    expect(CAPTURE).toMatch(/_liveTitle = winCapture\.getActiveTabTitle\(hwnd\)/);
    expect(CAPTURE).toMatch(/tryExtractFromBrowser\(\{\s*hwnd, tabTitle: _liveTitle \|\| '',/);
    expect(CAPTURE).not.toMatch(/tabTitle: \(app && \(app\.tabTitle \|\| app\.displayName\)\)/);
    expect(WIN).toMatch(/function getActiveTabTitle\(hwnd\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('8 · URL pages are added to the context, not swapped in for it', () => {
  it('pinned apps / a screen reference → keep what was resolved, then the pages', () => {
    expect(mergeUrlContext({ sc: 'DOC TEXT', urlText: 'PAGE', keepScreen: true }))
      .toEqual({ sc: 'DOC TEXT\n\n---\n\nPAGE', dropBareImage: false });
    expect(mergeUrlContext({ sc: null, urlText: 'PAGE', keepScreen: true }))
      .toEqual({ sc: 'PAGE', dropBareImage: false });
  });
  it('otherwise the link is the subject → pages only, and no bare screenshot', () => {
    expect(mergeUrlContext({ sc: 'WALLPAPER', urlText: 'PAGE', keepScreen: false }))
      .toEqual({ sc: 'PAGE', dropBareImage: true });
  });
  it('the link alone is not a screen reference', () => {
    expect(withoutUrls('summarize https://example.com/a?b=1 please')).not.toMatch(/https?:/);
    expect(commandReferencesScreen(withoutUrls('compare this doc with https://x.com/y'))).toBe(true);
    expect(commandReferencesScreen(withoutUrls('summarize https://x.com/the-page'), { isFollowUp: true })).toBe(false);
  });
  it('wired', () => {
    expect(CONTEXT).toMatch(/return _rules\.mergeUrlContext\(\{ sc, urlText, keepScreen \}\);/);
    expect(CONTEXT).toMatch(/const _merged = mergeCommandUrlContext\(\{/);
    // with a link, a bare "this" points at the LINK: only explicit screen nouns keep the screen
    expect(CONTEXT).toMatch(/commandReferencesScreen\(_rules\.withoutUrls\(command\), \{ isFollowUp: true \}\)/);
    // voice uses the same helpers (it never fetched spoken URLs)
    expect(PILL).toMatch(/_cc\.fetchCommandUrls\(transcript\)/);
    expect(PILL).toMatch(/_cc\.mergeCommandUrlContext\(\{/);
    expect(commandReferencesScreen(withoutUrls('summarize this https://example.com'), { isFollowUp: true })).toBe(false);
    expect(commandReferencesScreen(withoutUrls('compare this doc with https://x.com/y'), { isFollowUp: true })).toBe(true);
    expect(CONTEXT).not.toMatch(/sc = urlContext;/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('9 · an attached image is additive in the typed path too', () => {
  const sel = [{ data: 'pinned' }, { data: 'display' }];
  const bare = { data: 'bare' };
  it('no attachment → everything', () => {
    expect(screenImagesToSend({ hasAttachment: false, selected: sel, bare })).toEqual([...sel, bare]);
    expect(screenImagesToSend({ hasAttachment: false, selected: [], bare })).toEqual([bare]);
  });
  it('attachment → explicit selections stay, only the implicit bare shot goes', () => {
    expect(screenImagesToSend({ hasAttachment: true, selected: sel, bare })).toEqual(sel);
    expect(screenImagesToSend({ hasAttachment: true, selected: [], bare })).toEqual([]);
  });
  it('wired', () => {
    expect(STRIP).toMatch(/screenImagesToSend\(\{\s*hasAttachment: _hasAttachment, selected: _selImgs, bare: _bareImg,/);
    expect(STRIP).not.toMatch(/_imgs\.length > 0 && !fileCtxForStream && !textCmdPayload\.attachImages/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('10 · macOS keeps short pages and still screenshots them', () => {
  it('the frontmost read reports how much it got instead of dropping it', () => {
    // Whole text first: the front window is read up to the screen-text budget.
    expect(MAC).toMatch(/async function captureFrontmostContextMac\(charLimit = SCREEN_TEXT_MAX, known = \{\}\)/);
    expect(MAC).toMatch(/return \{ appName, text: text \|\| null, hasBody: !!\(text && hasBody\) \}/);
  });
  it('the hotkey path sends that text and screenshots when it was shallow', () => {
    expect(CAPTURE).toMatch(/shallow = !r\.hasBody/);
    expect(CAPTURE).toMatch(/if \(!text \|\| text\.length < 200 \|\| shallow\)/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('11 · the shared Screen Context switch is honoured everywhere', () => {
  it('strip typed path passes it; the overlay checks it too', () => {
    expect(STRIP).toMatch(/bareCapture: state\.screenContextEnabled !== false/);
    expect(CONV).toMatch(/bareCapture: screenCtx !== false && state\.screenContextEnabled !== false/);
  });
  it('the pre-warmed hotkey capture is dropped when off (a highlighted-text string is kept)', () => {
    expect(CONTEXT).toMatch(/if \(!bareCapture && sc && typeof sc !== 'string'\)/);
  });
  it('voice drops the capture when off', () => {
    expect(PILL).toMatch(/state\.screenContextEnabled === false && aiScreenContext && typeof aiScreenContext !== 'string'/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('12 · Notes transforms run on the note, not on "[Screen captured]"', () => {
  it('process-command lets the caller\'s context win and never sends the label', () => {
    const at = PILL.indexOf('ipcMain.handle("process-command"');
    const fn = PILL.slice(at, PILL.indexOf('for await (const event of stream)', at))
      .split('\n').filter(l => !l.trim().startsWith('//')).join('\n'); // code, not the comment explaining it
    expect(fn).toMatch(/const effectiveContext = \(typeof screenContext === "string" && screenContext\.trim\(\)\) \? screenContext : ""/);
    expect(fn).not.toMatch(/state\.lastScreenCapture \|\| screenContext/);
    expect(fn).not.toMatch(/state\.lastScreenContext/);
    expect(fn).not.toMatch(/state\.lastScreenCapture/);   // no fallback to a remembered screen at all
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// QA round 1 — findings from the four review agents, each pinned
// ═════════════════════════════════════════════════════════════════════════════
describe('QA · titles that differ only in dash style are the same tab', () => {
  it('en/em dashes fold to "-" (macOS poller stores them folded, AppleScript raw)', () => {
    expect(tabTitlesMatch('Annual Report – 2026.pdf', 'Annual Report - 2026.pdf')).toBe(true);
    expect(tabTitlesMatch('Wikipedia — Paris', 'Wikipedia - Paris')).toBe(true);
    expect(activeTabServes('Annual Report - 2026.pdf', 'Annual Report – 2026.pdf')).toBe(true);
    // and still not a loose match
    expect(tabTitlesMatch('Google Docs', 'Google Drive')).toBe(false);
  });
});

describe('QA · thin/shallow text keeps its screenshot (Google Docs canvas)', () => {
  it('typed path keeps the capture image next to the text', () => {
    expect(CONTEXT).toMatch(/if \(sc\.imageBuffer\) hotkeyVisualCapture = \{ imageBuffer: sc\.imageBuffer, mimeType: sc\.mimeType \};\s*\n\s*sc = _hotkeyText;/);
  });
  it('voice path attaches it whether or not there is text', () => {
    expect(PILL).toMatch(/if \(aiScreenContext && typeof aiScreenContext !== 'string' && aiScreenContext\.imageBuffer\) \{/);
    expect(PILL).not.toMatch(/if \(!_hotkeyText && aiScreenContext && typeof aiScreenContext !== 'string' && aiScreenContext\.imageBuffer\)/);
  });
  it('voice: an attached image with nothing pinned drops the bare screenshot too', () => {
    expect(PILL).toMatch(/aiPayload\.screenContext = undefined; delete aiPayload\.screenCapture;/);
  });
});

describe('QA · the "app behind QuickMind" screenshot is found by OWNER (CGWindowList), not by title', () => {
  it('frontWindowIdOf: on-screen, layer-0, owned by that app; first in front-to-back order', () => {
    const probe = read('lib/macWindowProbe.js');
    expect(probe).toMatch(/function frontWindowIdOf\(ownerName\)/);
    expect(probe).toMatch(/const LIST_OPTS = 1 \| 16;/);   // on-screen only, no desktop elements
    expect(probe).toMatch(/return \{ id: w\.kCGWindowNumber, pid: w\.kCGWindowOwnerPID \};/);
    expect(MAC).not.toMatch(/_getAppFocusedWindowTitleMac/);
  });
});


describe('QA · "in front" is the tracker\'s current app, not list position (macOS does not reorder)', () => {
  const apps = [{ id: 'chrome', displayName: 'Doc' }, { id: 'notes', name: 'Notes' }];
  it('currentFgApp', () => {
    expect(currentFgApp(apps, 'notes')).toBe(apps[1]);
    expect(currentFgApp(apps, 'gone')).toBe(apps[0]);
    expect(currentFgApp(apps, null)).toBe(apps[0]);
    expect(currentFgApp([], 'x')).toBe(null);
    expect(currentFgApp(undefined, 'x')).toBe(null);
  });
  it('used by the resolver, voice and the header default', () => {
    expect(CONTEXT).toMatch(/const _fgApp = require\('\.\/screenRef'\)\.currentFgApp\(state\.recentApps, state\.currentFocusedExe\)/);
    expect(PILL).toMatch(/_screenRef\.currentFgApp\(state\.recentApps, state\.currentFocusedExe\)/);
    expect(CAPTURE).toMatch(/app === undefined \? require\('\.\/screenRef'\)\.currentFgApp\(state\.recentApps, state\.currentFocusedExe\) : app/);
  });
});

describe('QA · each thread remembers its own last screen', () => {
  it('per-surface memory; voice shares the strip\'s, the overlay has its own', () => {
    expect(CONTEXT).toMatch(/surface = 'strip',/);
    expect(CONTEXT).toMatch(/state\.lastContextFgSigBy && state\.lastContextFgSigBy\[surface\]/);
    expect(CONTEXT).toMatch(/\[surface\]: _fgSig/);
    expect(CONV).toMatch(/surface: 'overlay',/);
    expect(PILL).toMatch(/state\.lastContextFgSigBy\.strip/);
    expect(PILL).toMatch(/strip: _vFgSig/);
    for (const src of [CONTEXT, PILL]) expect(src).not.toMatch(/state\.lastContextFgSig\b(?!By)/);
  });
});

describe('QA · a follow-up after a tab switch does not get the old tab\'s replayed text', () => {
  it('the replay is dropped when the screen changed and the command points at it (or Screen Context is off)', () => {
    expect(CONTEXT).toMatch(/if \(screenContext && isFollowUp && _screenChanged\s*\n\s*&& require\('\.\/screenRef'\)\.commandReferencesScreen\(command, \{ isFollowUp: false \}\)\) \{\s*\n[^\n]*\n\s*screenContext = null;/);
    expect(CONTEXT).toMatch(/if \(screenContext && isFollowUp && !bareCapture\) \{\s*\n\s*if \(_replayIsHighlight\) \{[\s\S]{0,300}?\} else \{[\s\S]{0,200}?screenContext = null;/);
    // _screenChanged must be known BEFORE that decision
    expect(CONTEXT.indexOf('const _screenChanged =')).toBeLessThan(CONTEXT.indexOf('if (screenContext && isFollowUp && _screenChanged'));
  });
});

describe('QA · our own notices are not screen content', () => {
  it('isContextMarker', () => {
    expect(isContextMarker(SCREEN_CONTEXT_OFF_MARKER)).toBe(true);
    expect(isContextMarker('[SCREEN CAPTURE UNAVAILABLE: "Chrome" could not be captured — …]')).toBe(true);
    expect(isContextMarker('[Focused app: Chrome]\n\nreal text')).toBe(false);
    expect(isContextMarker(null)).toBe(false);
  });
  it('the strip neither echoes them back as next turn\'s context nor shows a Screen chip for them', () => {
    expect(STRIP).toMatch(/const scDisplay = require\('\.\.\/lib\/contextRules'\)\.withoutContextMarkers\(screenContextDisplay\(sc\)\) \|\| '';/);
    expect(STRIP).toMatch(/require\('\.\.\/lib\/contextRules'\)\.withoutContextMarkers\(_safeContext\)\) \|\| hotkeyVisualCapture\)/);
  });
  it('a marker next to a URL page is not "screen worth keeping"', () => {
    expect(CONTEXT).toMatch(/&& !_rules\.isContextMarker\(sc\)\);/);
  });
  it('voice says Screen Context is off instead of sending nothing', () => {
    expect(PILL).toMatch(/aiScreenContext = require\('\.\.\/lib\/contextRules'\)\.SCREEN_CONTEXT_OFF_MARKER/);
  });
  it('the unavailable marker keeps the old follow-up gate (not the chip-on one)', () => {
    expect(CONTEXT).toMatch(/commandReferencesScreen\(command, \{ isFollowUp: isFollowUp && !_screenChanged \}\)\) \{\s*\n\s*\/\/ \(Deliberately NOT _followUpForGate/);
  });
  it('the macOS permission hint only where a capture was wanted', () => {
    expect(CONTEXT).toMatch(/&& \(explicitApps\.length > 0\s*\n\s*\|\| \(bareCapture && require\('\.\/screenRef'\)\.commandReferencesScreen/);
  });
  it('with Screen Context off a capture is not even kept in memory', () => {
    expect(CONTEXT).toMatch(/if \(sc && typeof sc !== "string" && bareCapture\) \{\s*\n\s*_remember\(sc\);/);
    expect(CONTEXT).toMatch(/if \(full && typeof full !== "string" && bareCapture\) _remember\(full\);/);
  });
});

// ── The ipc/ wiring, checked on CODE (comments stripped) and tied to effect ──
// The behaviour tests (screen-context-behaviour.test.js) run lib/; the ipc/
// handlers need a live main process, so these pin each gate together with what
// it does — a QA mutation run showed name-only checks survive a disabled gate.
const code = (src) => src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
describe('ipc wiring — each gate together with its effect', () => {
  const P = code(PILL), S = code(STRIP), C = code(CONV);
  it('voice: off guard drops the capture', () => {
    expect(P).toMatch(/state\.screenContextEnabled === false && aiScreenContext && typeof aiScreenContext !== 'string'\) \{[^}]*aiScreenContext = '';/);
  });
  it('voice: the screen gate uses the shared follow-up rule fed by a real screen-changed signal', () => {
    // …and keeps the screen when the request names something on it (the typed path's rule).
    expect(P).toMatch(/if \(!_voiceHasExplicit && !_screenRef\.commandReferencesScreen\(effectiveTranscript, \{ isFollowUp: _vFollowUpForGate \}\)\s*&& !_screenRef\.namesScreenContent\(effectiveTranscript, _vScreenText\)\) \{[\s\S]{0,300}?aiScreenContext = '';/);
    expect(P).toMatch(/screenChanged: _vScreenChanged, screenCtxOn: state\.screenContextChipOn === true/);
    expect(P).toMatch(/const _vScreenChanged = !!\(_vFgSig && _vPrevSig && _vFgSig !== _vPrevSig\)/);
  });
  it('voice: pinned tabs on Windows go through the no-switch ladder', () => {
    expect(P).toMatch(/process\.platform === 'win32'\s*\?\s*await require\('\.\.\/lib\/commandContext'\)\.readExplicitAppsWin\(candidates, \{ screenshots: false \}\)\s*:\s*await extractText\(candidates\)/);
  });
  it('strip: the switch is passed to the resolver; the overlay ANDs it with its chip', () => {
    expect(S).toMatch(/usePendingCapture: true,[\s\S]{0,80}bareCapture: state\.screenContextEnabled !== false,/);
    expect(C).toMatch(/bareCapture: screenCtx !== false && state\.screenContextEnabled !== false,/);
  });
  it('strip: an attached legacy image drops screen text only when nothing is pinned', () => {
    expect(S).toMatch(/const _pinned = Array\.isArray\(selectedApps\) && selectedApps\.some\(a => a && !a\.autoFocus\);\s*if \(!_pinned\) textCmdPayload\.screenContext = undefined;/);
  });
  it('process-command: the caller\'s context, nothing else', () => {
    expect(P).toMatch(/const effectiveContext = \(typeof screenContext === "string" && screenContext\.trim\(\)\) \? screenContext : "";\s*const isFollowUp/);
  });
});

describe('third QA round — wiring', () => {
  it('the overlay applies the attachment image rule', () => {
    expect(code(CONV)).toMatch(/screenImagesToSend\(\{\s*hasAttachment: !!\(fileContext && fileContext\.type === 'image'\),\s*selected: \[_toImg\(resolved\.mixedVisualCapture\)\]\.filter\(Boolean\),\s*bare: _toImg\(resolved\.hotkeyVisualCapture\),/);
  });
  it('macOS: a minimised / hidden / other-Space window gives no picture (on-screen-only listing)', () => {
    expect(read('lib/macWindowProbe.js')).toMatch(/kCGWindowListOptionOnScreenOnly \(1\)/);
    expect(MAC).toMatch(/no on-screen window \(minimised, hidden or on another Space\) — no picture/);
  });
  it('pinned specs carry their cached URL to the Gmail rule (typed + voice, both OSes)', () => {
    expect(CONTEXT).toMatch(/tryExtractFromBrowser\(\{ hwnd: t\.hwnd, tabTitle: t\.tabTitle, url: t\.url \|\| null \}\)/);
    expect(CONTEXT).toMatch(/displayName: a\.displayName, url: a\.url \|\| null \}\)\);\s*\n\s*if \(specs\.length > 0\)/);
    expect(PDF).toMatch(/return await _dispatch\(url, spec\.tabTitle, spec\.url \|\| null\);/);
  });
});

describe('fourth QA round — wiring', () => {
  const FT = read('lib/focusTracker.js');
  const SET = read('ipc/settings.js');
  it('the tab preload keeps cached URLs (it wiped them on every focus)', () => {
    expect(FT).toMatch(/url: prevUrl\.get\(title\) \|\| null/);
  });
  it('a synced or reset Screen Context switch applies live', () => {
    expect(SET).toMatch(/if \(state\.screenContextEnabled !== _on\) \{\s*\n\s*state\.screenContextEnabled = _on;/);
    expect(SET).toMatch(/state\.screenContextEnabled = USER_SETTINGS_DEFAULTS\.screenContextEnabled !== false;/);
  });
  it('typed + overlay pass the attachment as subject; voice skips the off notice with a document', () => {
    expect(code(STRIP)).toMatch(/attachedImage: \(Array\.isArray\(attachImages\) && attachImages\.length > 0\)/);
    expect(code(STRIP)).toMatch(/attachedDocument: _docs\.length > 0/);
    expect(code(CONV)).toMatch(/attachedImage: !!\(fileContext && fileContext\.type === 'image'\),\s*\n\s*attachedDocument:/);
    expect(code(PILL)).toMatch(/state\.screenContextEnabled === false && !_voiceHasExplicit && !aiScreenContext && !fileCtxForStream/);
  });
  it('voice: a URL is no longer a screen signal (it is fetched instead)', () => {
    const at = code(PILL).indexOf('const _voiceHasExplicit');
    expect(code(PILL).slice(at, at + 200)).not.toMatch(/https\?/);
  });
  it('the strip chip says "Screen Context" only when it is on', () => {
    expect(code(STRIP)).toMatch(/if \(_fg && state\.screenContextEnabled !== false && \(_bareAttached \|\| includeCurrentScreen\)\)/);
  });
  it('pure: alreadyIncludes', () => {
    const { alreadyIncludes } = lib('contextRules.js');
    const t = 'x'.repeat(50) + ' distinctive middle part of the window text that should be found again '.repeat(5);
    expect(alreadyIncludes(`[Slack]\n${t}`, t)).toBe(true);
    expect(alreadyIncludes('other', t)).toBe(false);
    expect(alreadyIncludes(null, t)).toBe(false);
  });
});

describe('follow-ups — wiring', () => {
  const CS = read('native/uia/QuickMindUIA.cs');
  it('helper: DPI awareness only inside the capture commands (never at Main — Quick Dot coordinates)', () => {
    const main = CS.slice(CS.indexOf('private static int Main('), CS.indexOf('private static TextPattern FocusedText()'));
    expect(main).not.toMatch(/EnsurePerMonitorDpiAware|MatchWindowDpiContext|SetProcessDpi|SetThreadDpi/);
    const cw = CS.slice(CS.indexOf('private static int CaptureWindow('), CS.indexOf('private static int CaptureScreen('));
    const cs = CS.slice(CS.indexOf('private static int CaptureScreen('), CS.indexOf('private static int StitchImages('));
    expect(cw).toMatch(/if \(IsIconic\(h\)\) return 1;\s*\n[\s\S]*MatchWindowDpiContext\(h\);\s*\n\s*RECT r;/);
    expect(CS).toMatch(/var ctx = GetWindowDpiAwarenessContext\(h\);\s*\n\s*if \(ctx != IntPtr\.Zero && SetThreadDpiAwarenessContext\(ctx\) != IntPtr\.Zero\) return;/);
    expect(cs).toMatch(/EnsurePerMonitorDpiAware\(\);\s*\n\s*using \(var bmp/);
    expect(CS).toMatch(/SetProcessDpiAwarenessContext\(new IntPtr\(-4\)\)/);
    // One capability a line; mic-users joined it on 2026-11-16 (winMicLive.js).
    expect(CS).toMatch(/case "caps":\s+o\.Write\("dpi-capture\\n(?:[a-z-]+\\n)*"\); return 0;/);
  });
  it('helper: the address bar is found without entering web content, and a scheme-less value is accepted', () => {
    const fb = CS.slice(CS.indexOf('private static AutomationElement FindAddressBar('), CS.indexOf('// tabs <hwnd>'));
    expect(fb).toMatch(/if \(ct == ControlType\.Document && !firefoxPass\) continue;/);
    // the Document-entering pass accepts ONLY Firefox's address-bar id
    expect(fb).toMatch(/if \(firefoxPass\)\s*\{\s*if \(a == "urlbar-input"\) return el;\s*\}/);
    expect(fb).toMatch(/cls == "OmniboxViewViews"/);
    expect(fb).toMatch(/const int MaxNodes = \d+, MaxDepth = \d+;/);
    const url = CS.slice(CS.indexOf('private static int Url('), CS.indexOf('private static AutomationElement FindAddressBar('));
    expect(url).not.toMatch(/FindAll\(TreeScope\.Descendants/);
    expect(url).toMatch(/o\.Write\("https:\/\/" \+ val\);/);
    const omni = CS.slice(CS.indexOf('private static int Omnibox('), CS.indexOf('private static string Norm('));
    expect(omni).toMatch(/var omni = FindAddressBar\(root, false\) \?\? FindAddressBar\(root, true\);/);
    expect(url).toMatch(/var bar = FindAddressBar\(root, false\) \?\? FindAddressBar\(root, true\);/);
  });
  it('Mac: browser scripts are skipped while consent is pending; the hotkey screenshot is by window id', () => {
    expect(read('lib/automationPermission.js')).toMatch(/function isBrowserScriptable\(appName\)/);
    expect(MAC).toMatch(/if \(!require\('\.\/automationPermission'\)\.isBrowserScriptable\(appName\)\) \{/);
    expect(MAC).toMatch(/_extractBrowserTextMac\(appName, charLimit, usableFocusedTitle\(focusedTitle\), \{ focused: true \}\)/);
    expect(MAC).toMatch(/async function captureFocusedWindowMac\(appName = null\)[\s\S]{0,900}frontWindowIdOf\(appName\)/);
    expect(CAPTURE).toMatch(/macCapture\.captureFocusedWindowMac\(front \|\| null\)/);
  });
  it('highlights are remembered where they are sent, and cleared with the thread', () => {
    expect(code(PILL)).toMatch(/if \(hlText && typeof hlText === 'string'\) state\.lastHighlightText = hlText;/);
    expect(CONTEXT).toMatch(/if \(typeof sc === 'string' && sc\.trim\(\)\) state\.lastHighlightText = sc;/);
    expect(CONV).toMatch(/state\.lastHighlightText = null;/);
  });
});

describe('follow-ups review — wiring', () => {
  it('a highlight is recorded on the typed hotkey path and the voice hotkey path too', () => {
    expect(read('lib/shortcuts.js')).toMatch(/state\.lastHighlightText = selectedText;/);
    expect(code(PILL)).toMatch(/state\.pendingScreenContext = selectedText;\s*\n\s*state\.lastHighlightText = selectedText;/);
    expect(read('lib/appState.js')).toMatch(/state\.lastScreenCapture = null;\s*\n\s*state\.lastHighlightText = null;/);
  });
  it('Windows display grab: capture exclusion, not opacity; caps resolved before', () => {
    const fn = CAPTURE.slice(CAPTURE.indexOf('async function _withOwnOverlaysHidden'), CAPTURE.indexOf('async function captureActiveWindowScreenshot'));
    expect(fn).toMatch(/await winCapture\._helperTakesPhysical\(require\('\.\/uiaHelper'\)\)/);
    expect(fn.indexOf('_helperTakesPhysical')).toBeLessThan(fn.indexOf('setContentProtection(true)'));
    expect(fn).toMatch(/else if \(w\.getOpacity\(\) === 0\) w\.setOpacity\(op\);/);
  });
});

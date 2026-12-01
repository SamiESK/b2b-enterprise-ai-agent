'use strict';

/**
 * commandContext.js — THE screen/app/URL/meeting context resolver, shared by
 * the strip's typed-command path (ipc/strip.js) and the overlay chat
 * (ipc/conversations.js) so both surfaces have IDENTICAL context behavior:
 * same capture priority chain, same text-first handling, same follow-up-aware
 * screen-reference gating, same browser-tab title+URL (never tab-switching)
 * chip handling, same URL fetching and meeting injection. Extracted verbatim
 * from ipc/strip.js — if context logic needs to change, change it HERE.
 *
 * Returns { sc, hotkeyVisualCapture, mixedVisualCapture, includeCurrentScreen, currentScreen }:
 *   sc                 — string context (or null)
 *   hotkeyVisualCapture— { imageBuffer, mimeType } from the bare capture, when
 *                        the focused window had no readable text
 *   mixedVisualCapture — { imageBuffer, mimeType } screenshots for selected
 *                        windows whose text could not be read
 *   includeCurrentScreen — true when apps/tabs were selected AND the user's
 *                        current screen has an image: the caller should attach
 *                        currentScreen.imageBuffer alongside the selected-app
 *                        captures so the model sees both
 *   currentScreen      — that current-screen capture (contextRules.pickCurrentScreen:
 *                        null when Screen Context is off or no capture is current)
 */

const state = require('./appState');
const {
  screenContextDisplay, resolveScreenContextForWorkspace,
  captureScreenContextFromActiveWindow, captureScreenContextForHwnd,
  captureAppWindowsByHwnds, extractAccessibleText,
} = require('./screenCapture');

/** Most tab URLs fetched for one command. The picker caps selection at a
 *  handful; this is the backstop against a pathological payload. */
const MAX_TAB_URL_FETCH = 5;

// Whether a selected tab is ALREADY frontmost in its window — the gate on the
// cheapest rung of the tab ladder below. Pure, and in its own module, because
// this file needs a live Electron main process and cannot be unit-tested.
const { tabTitlesMatch: _tabTitlesMatch } = require('./tabTitleMatch');

/**
 * WINDOWS: read the user's PINNED apps/tabs — THE TAB LADDER below — without
 * ever switching a browser tab. ONE implementation for the typed path
 * (resolveCommandContext) and the voice path (ipc/pill.js): the voice path used
 * to read pinned tabs through extractText, which hands each tab title to the
 * UIAutomation helper, and the helper reaches a background tab by SWITCHING to
 * it — the browser flipped tabs under the user on every spoken command while
 * the typed path, fixed long before, never moved anything.
 *
 * @param {Array} explicitApps  user-pinned chip specs (never the auto chip)
 * @param {{ screenshots?: boolean }} [opts]  screenshots=false: no pictures of
 *        non-browser windows (the voice path takes its own afterwards). A tab
 *        on screen that no rung could read is pictured either way: no other
 *        capture covers a browser tab.
 * @returns {Promise<{ text: string|null, mixedVisualCapture: object|null, failedNonBrowser: Array }>}
 */
async function readExplicitAppsWin(explicitApps, { screenshots = true } = {}) {
  let mixedVisualCapture = null;
  // ── THE TAB LADDER ──────────────────────────────────────────────
  // A selected browser tab is NEVER switched to. Activating a tab flips
  // the user's browser around underneath them, and that stays off the
  // table. But "don't switch" was being read as "don't read", and it does
  // not have to be — two rungs get a tab's real text while touching
  // nothing:
  //
  //   1. ALREADY FRONTMOST → read its window in place. A browser window
  //      IS its active tab, so this is an ordinary UIAutomation read with
  //      no tab targeting and no switch.
  //   2. ANY OTHER TAB → fetch its URL. Silent, and it does not care
  //      whether the tab is backgrounded, on another virtual desktop, or
  //      in a minimised window. Public pages only — the fetch carries no
  //      browser session, so anything behind a login comes back a wall.
  //   3. WHATEVER IS LEFT → title + URL, as before, with the model told
  //      plainly that the content was not read.
  //
  // Non-browser windows are read in place via UIAutomation as they always
  // were, with a screenshot fallback for visual-only apps.
  const _lookupTabUrl = (hwnd, tabTitle) => {
    // The tab's OWN address only. This used to fall back to any cached tab
    // sharing the first 24 characters — and since the exact branch already
    // fails when the pinned tab has no URL of its own, that fallback always
    // landed on a SIBLING: pin "React Docs - useEffect" and the useState page
    // was fetched and sent under its name. Now: the exact title, else exactly
    // ONE cut-off-copy match (tabTitlesMatch) among tabs that have an address.
    const _match = (arr) => {
      if (!Array.isArray(arr)) return null;
      const exact = arr.find(t => t && t.title === tabTitle && t.url);
      if (exact) return exact.url;
      if (arr.some(t => t && t.title === tabTitle)) return null; // it IS cached, just without an address
      const near = arr.filter(t => t && t.url && t.title && _tabTitlesMatch(t.title, tabTitle));
      return near.length === 1 ? near[0].url : null;
    };
    try { const c = state._tabCache && state._tabCache[`tabs_${hwnd}`]; const u = _match(c && c.data); if (u) return u; } catch {}
    return null;
  };

  const _seenTabs = new Set();
  const nonBrowserSpecs = [];
  const browserTabs = []; // { displayName, hwnd, tabTitle, url }
  for (const a of explicitApps) {
    if (!a.hwnd || a.hwnd === '0') continue;
    const displayName = a.displayName || a.name || a.title || '';
    if (a.isBrowserTab) {
      const tabTitle = a.tabTitle || displayName;
      const key = `${a.hwnd}|${tabTitle}`;
      if (_seenTabs.has(key)) continue;
      _seenTabs.add(key);
      browserTabs.push({
        displayName, hwnd: a.hwnd, tabTitle,
        url: a.url || _lookupTabUrl(a.hwnd, tabTitle) || null,
      });
    } else {
      nonBrowserSpecs.push({ hwnd: a.hwnd, tabTitle: '', displayName, isBrowserTab: false });
    }
  }

  const _blocks = [];
  let failedNonBrowser = [];

  // ── RUNG 0: the full-document reader (pdfExtract) ───────────────────
  // A PDF is parsed whole and a Gmail tab is fetched as its complete thread.
  // It never switches a tab: it reads the window's address bar, which it
  // trusts only when the window is SHOWING the tab asked for
  // (activeTabGate), and the Gmail path keys off the tab's own title. The
  // voice path used to get this through extractAccessibleText and lost it
  // when it moved onto this ladder — Chrome's PDF viewer gives UIAutomation
  // only toolbar text, so a pinned PDF came back as a toolbar.
  // Only where it can succeed: the tab its window is SHOWING (PDF or Gmail
  // via the address bar), or a background tab whose cached address is ONE
  // Gmail conversation (found by its own title). Any other background tab
  // would cost a helper spawn for nothing, one tab after another.
  const _richTabs = new Set();
  let _showing = new Map();
  try { _showing = require('./winCapture').getActiveTabTitles(); } catch {}
  const { isGmailThreadUrl } = require('./activeTabGate');
  for (const t of browserTabs) {
    if (!_tabTitlesMatch(_showing.get(String(t.hwnd)), t.tabTitle) && !isGmailThreadUrl(t.url)) continue;
    // A known ordinary page (cached address that is neither a PDF nor a Gmail
    // thread) has nothing for this rung — skip the address-bar helper spawn.
    if (t.url && !/\.pdf([?#]|$)/i.test(t.url) && !isGmailThreadUrl(t.url) && !/mail\.google\.com/i.test(t.url)) continue;
    try {
      const rich = await require('./pdfExtract').tryExtractFromBrowser({ hwnd: t.hwnd, tabTitle: t.tabTitle, url: t.url || null });
      if (rich) { _blocks.push(`[${t.displayName || t.tabTitle}]\n${rich}`); _richTabs.add(t); }
    } catch {}
  }
  if (_richTabs.size > 0) {
    console.log(`[QM tabs] ${_richTabs.size} tab(s) read in full (PDF/Gmail)`);
    for (let i = browserTabs.length - 1; i >= 0; i--) if (_richTabs.has(browserTabs[i])) browserTabs.splice(i, 1);
  }

  // ── RUNG 1: tabs that are already frontmost in their window ─────────
  // getActiveTabTitles reads each browser window's title, which IS its
  // active tab's title. A tab that matches is added to the ordinary
  // window read with its tabTitle DELIBERATELY OMITTED — winCapture only
  // drives an InvokePattern switch when a spec carries a tabTitle, so
  // leaving it off is exactly what makes this rung free.
  const _frontTabs = [];
  let _urlTabs = [];
  try {
    const { getActiveTabTitles } = require('./winCapture');
    const _active = getActiveTabTitles();
    for (const t of browserTabs) {
      (_tabTitlesMatch(_active.get(String(t.hwnd)), t.tabTitle) ? _frontTabs : _urlTabs).push(t);
    }
  } catch (e) {
    console.log('[QM tabs] frontmost check unavailable:', e?.message);
    _urlTabs = browserTabs.slice();
  }
  for (const t of _frontTabs) {
    // isBrowserTab stays TRUE so a failed read falls to the URL rung
    // rather than to a screenshot of the whole browser window.
    nonBrowserSpecs.push({ hwnd: t.hwnd, tabTitle: '', displayName: t.displayName, isBrowserTab: true, _tab: t });
  }
  if (_frontTabs.length > 0) {
    console.log(`[QM tabs] ${_frontTabs.length} tab(s) already frontmost — reading in place, no switch`);
  }

  // Non-browser windows (+ rung-1 tabs): read content via UIAutomation.
  // A frontmost tab whose read failed is remembered as ON SCREEN: after the
  // URL rung its window can still be pictured (PICTURES, below).
  const _shownUnread = [];
  if (nonBrowserSpecs.length > 0) {
    try {
      const { text: pageText, failedSpecs } = await extractAccessibleText(nonBrowserSpecs);
      if (pageText) _blocks.push(pageText);
      // A frontmost tab we could not read is not lost — it drops to the
      // URL rung with everything else.
      for (const _s of (failedSpecs || [])) if (_s._tab) { _urlTabs.push(_s._tab); _shownUnread.push(_s._tab); }
      failedNonBrowser = (failedSpecs || []).filter(s => !s.isBrowserTab);
    } catch (err) { console.error('[QM] Context capture failed:', err?.message); }
  }
  // One of Google's editors its window is showing (lib/canvasEditor.js):
  // whatever UIAutomation read there is the page around the canvas (menus,
  // sheet tab names), so it is pictured like a tab nothing could read.
  const { canvasEditorKind } = require('./canvasEditor');
  for (const t of _frontTabs) {
    if (!_shownUnread.includes(t) && canvasEditorKind(t.url, t.tabTitle)) _shownUnread.push(t);
  }

  // ── RUNG 2: fetch the URL of every tab we could not read in place ───
  // The tab-poller already resolved these URLs, and urlFetch already
  // turns a URL into page text — the two just were never introduced.
  // Silent, and indifferent to whether the tab is backgrounded or its
  // window minimised. No browser session travels with the request, so a
  // page behind a login comes back as a wall and drops to rung 3.
  // Never one of Google's editors: their page is built by script, and a
  // private one answers with Google's sign-in page.
  const _readViaUrl = new Set();
  if (_urlTabs.length > 0) {
    const _fetchable = _urlTabs.filter(t => t.url && !canvasEditorKind(t.url, t.tabTitle)).slice(0, MAX_TAB_URL_FETCH);
    if (_fetchable.length > 0) {
      try {
        const { fetchUrlAsText } = require('./urlFetch');
        const _got = (await Promise.all(_fetchable.map(t =>
          fetchUrlAsText(t.url)
            .then(text => (text ? { t, text } : null))
            .catch(err => { console.log(`[QM tabfetch] ${t.url} — ${err.message}`); return null; })
        ))).filter(Boolean);
        for (const r of _got) {
          _readViaUrl.add(r.t);
          _blocks.push(`[Web page — ${r.t.displayName} (${r.t.url})]\n${r.text}`);
        }
        console.log(`[QM tabfetch] read ${_got.length}/${_fetchable.length} tab(s) by URL`);
      } catch (err) {
        console.log('[QM tabfetch] failed:', err?.message);
      }
    }
  }

  // ── PICTURES: windows whose text could not be read ──────────────────
  // Non-browser windows, when the caller wants pictures (voice takes its own).
  // And, in BOTH modes, a pinned tab its window is SHOWING that the in-place
  // read could not read: no other capture covers a browser tab (captureWindows
  // leaves tabs out so it never has to switch one), and this one needs no
  // switch — its window is captured as it is, showing that tab. 2026-10-28: a
  // Zillow listing with the price on screen went out as title + URL, because
  // UIAutomation read nothing and Zillow refuses a fetch. Pictured even when
  // the URL rung found text: a page read from its public address is not the
  // tab (a sign-in or robot check), the same rule as macOS
  // (macCapture._extractBrowserTextMac).
  const failed = screenshots ? failedNonBrowser : [];
  const _pictured = new Set();
  if (failed.length > 0 || _shownUnread.length > 0) {
    try {
      const visualCapture = await captureAppWindowsByHwnds([
        ...failed,
        ..._shownUnread.map(t => ({ hwnd: t.hwnd, tabTitle: '', displayName: t.displayName })),
      ]);
      if (visualCapture) {
        mixedVisualCapture = visualCapture;
        const visualNames = failed.map(s => s.displayName).filter(Boolean);
        if (visualNames.length > 0) _blocks.push(`[Also selected (see attached screenshots): ${visualNames.join(', ')}]`);
        for (const t of _shownUnread) _pictured.add(t);
      }
    } catch (visErr) { console.error('[QM] Visual capture threw:', visErr?.message); }
  }
  if (_pictured.size > 0) {
    const lines = [..._pictured].map(t => (t.url ? `- ${t.displayName} (${t.url})` : `- ${t.displayName}`)
      + (canvasEditorKind(t.url, t.tabTitle) ? ' — a Google editor: its content is drawn on a canvas, so only the page around it reads as text' : ''));
    _blocks.push(
      `[Selected browser tabs ON SCREEN — their text could not be read, so the attached screenshot of their window ` +
      `is the page as the user sees it. Answer from the screenshot; where any page text above for the same address ` +
      `disagrees with it, the screenshot is what the user sees:\n` +
      lines.join('\n') + `]`
    );
    console.log(`[QM tabs] ${_pictured.size} tab(s) on screen but unreadable — sent as a picture of the window`);
  }

  // ── RUNG 3: whatever neither rung could read ────────────────────────
  // Title + URL, with the model told plainly that the content was not
  // read — the same honest fallback as before, now reached only by the
  // tabs that genuinely earned it: unread by every rung and not pictured.
  const _unread = _urlTabs.filter(t => !_readViaUrl.has(t) && !_pictured.has(t));
  if (_unread.length > 0) {
    const lines = _unread.map(t => t.url ? `- ${t.displayName} (${t.url})` : `- ${t.displayName}`);
    _blocks.push(
      `[Selected browser tabs — ONLY the tab title and URL are available; the page content was NOT read. ` +
      `Describe each strictly from its title and URL. Do NOT invent or infer what the page contains, ` +
      `and do NOT mention any browser tab that is not in this list:\n` +
      lines.join('\n') + `]`
    );
    console.log(`[QM] Browser tabs sent as title+URL (unreadable): ${_unread.length}`);
  }

  // failedNonBrowser: pinned non-browser windows whose text could not be read —
  // the caller that takes its own screenshots (voice) must shoot these
  // whatever the text length, since rung 3's note alone is long enough to
  // look like "plenty of text".
  return { text: _blocks.length > 0 ? _blocks.join('\n\n---\n\n') : null, mixedVisualCapture, failedNonBrowser };
}

/**
 * Fetch the pages of the URLs written in a command (max 3, deduplicated),
 * as one "[Web page: <url>]" block each. Null when there are none or none
 * could be read. ONE implementation for the typed resolver and the voice path
 * (ipc/pill.js) — voice never fetched a spoken URL and sent the screen instead.
 */
async function fetchCommandUrls(command) {
  const urls = command
    ? [...String(command).matchAll(/https?:\/\/[^\s>)"'\]]+/gi)]
        .map(m => m[0].replace(/[.,;:!?)]+$/, ''))   // strip trailing punctuation
        .filter((u, i, a) => a.indexOf(u) === i)      // deduplicate
        .slice(0, 3)                                   // max 3 URLs per command
    : [];
  if (urls.length === 0) return null;
  const { fetchUrlAsText } = require('./urlFetch');
  const results = (await Promise.all(urls.map(url =>
    fetchUrlAsText(url)
      .then(text => (text ? { url, text } : null))
      .catch(err => { console.log(`[QM urlFetch] ${url} — ${err.message}`); return null; })
  ))).filter(Boolean);
  if (results.length === 0) return null;
  console.log(`[QM urlFetch] Fetched ${results.length} URL(s): ${results.map(r => r.url).join(', ')}`);
  return results.map(r => `[Web page: ${r.url}]\n${r.text}`).join('\n\n---\n\n');
}

/**
 * Fold fetched pages into the context. With a link in the command, a bare
 * "this"/"that" points at the LINK ("summarize this <url>"), so only pinned
 * apps or an explicit screen reference ("this doc", "my screen", "the error")
 * keep the screen — the follow-up mode of the gate, which ignores bare
 * pronouns. A notice on its own ("could not be captured" / "Screen Context is
 * off") is not screen content worth keeping next to the page.
 * @returns {{ sc: string, dropBareImage: boolean }}
 */
function mergeCommandUrlContext({ command, sc, urlText, pinned }) {
  const _rules = require('./contextRules');
  const keepScreen = !!pinned
    || (require('./screenRef').commandReferencesScreen(_rules.withoutUrls(command), { isFollowUp: true })
        && !_rules.isContextMarker(sc));
  return _rules.mergeUrlContext({ sc, urlText, keepScreen });
}

// The live title of the window the tracker last saw — read from the window
// itself, not the tracker's (possibly lagging) record. Null when unknown.
async function _liveWindowTitle(app) {
  if (!app) return null;
  if (process.platform === 'win32' && app.hwnd) {
    return require('./winCapture').getActiveTabTitle(app.hwnd) || null;
  }
  if (process.platform === 'darwin' && app.appName) {
    const mc = require('./macCapture');
    return mc.getAppWindowTitleMac ? await mc.getAppWindowTitleMac(app.appName) : null;
  }
  return null;
}
// One cleaning for both sides of the live-title comparison.
function _cleanTitle(t, app) {
  const s = String(t || '');
  try {
    if (process.platform === 'darwin') return require('./macCapture').cleanBrowserTitle(s, app && app.appName);
    return require('./activeTabGate').stripBrowserSuffix(s);
  } catch { return s; }
}

// macOS: the selected apps and tabs that were not read, each with what is known
// of why (lib/unreadNote.js). An app's window state comes from the window list,
// which needs no permission: none of its windows on the current desktop is
// the commonest reason (2026-10-28, WhatsApp on Desktop 2). A store's own
// reason (`appNotes`, e.g. WhatsApp without Full Disk Access) wins.
async function _unreadItemsMac(specs, appNotes = []) {
  const items = [];
  for (const s of specs || []) {
    const label = s.displayName || s.tabTitle || s.appName;
    const tab = !!(s.tabTitle && s.tabTitle !== s.appName);
    const note = ((appNotes || []).find((n) => n.appName === s.appName) || {}).note || null;
    let window = 'unknown';
    if (!tab && !note && s.appName) {
      try {
        const w = await require('./macWindowProbe').frontWindowOf(s.appName);
        if (w) window = w.id == null ? 'none' : 'open';
      } catch { /* not known */ }
    }
    items.push({ label, tab, window, note });
  }
  return items;
}

async function resolveCommandContext({
  command,
  screenContext = null,       // explicit context from the renderer (wins outright)
  selectedApps = null,        // context-bar chips
  pinnedMeetings = null,      // pinned meeting notes (strip chips)
  isFollowUp = false,         // thread has prior turns — gates pronoun screen-refs
  usePendingCapture = false,  // consume the hotkey-time pre-warmed capture (strip only)
  targetHwnd = null,          // on-demand capture target override (overlay: last-focused app)
  bareCapture = true,         // false = skip the implicit screen capture entirely
                              // (overlay's Screen Context chip toggled off) while
                              // chips/URLs/meetings still resolve normally
  attachedImage = false,      // the user pasted/attached an image this turn
  attachedDocument = false,   // …or a document (it is the subject, not the screen)
  surface = 'strip',          // whose thread this is: 'strip' (typed + voice share
                              // it) or 'overlay' — keys the "screen changed since
                              // the last turn" memory, which must not be shared:
                              // a voice turn on tab B used to hide the overlay's
                              // A→B switch from its next "what about this?"
} = {}) {
    // Determine screen context in priority order:
    // 1. Explicit screenContext from the renderer (legacy text context from workspace)
    // 2. pendingScreenContextPromise — set by the global hotkey at press-time (correct screen,
    //    before the strip gains focus and changes GetForegroundWindow)
    // 3. Fresh on-demand capture via GetForegroundWindow (for always-visible strip with no hotkey)
    // 4. Last successful capture (fallback if live capture fails)
    // The strip resends the previous turn's screen text with every follow-up
    // (ipc-handlers.js keeps it as the "original" context and run-command.js
    // sends it back). When the user points at the screen again, that replay is
    // the thing being corrected ("tell me what you see", "i mean here"), so
    // drop it here and let the capture chain below look at the screen now.
    // What is in front right now, as a signature (see screenRef.fgSignature).
    // Read once, up front: it stamps every capture stored below, so a later
    // turn can tell whether a remembered capture still shows the current screen
    // (contextRules.pickCurrentScreen) instead of presenting an old one as now.
    const _fgApp = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
    const _fgSig = require('./screenRef').fgSignature(_fgApp);
    // Did the user move to another app/tab since THIS thread's last turn?
    const _prevSig = (state.lastContextFgSigBy && state.lastContextFgSigBy[surface]) || null;
    let _screenChanged = !!(_fgSig && _prevSig && _fgSig !== _prevSig);
    // THE TRACKER CAN LAG. It refreshes every 0.3 s (Windows) / 1.1 s (Mac), so
    // a follow-up sent right after a tab switch still saw the old title and the
    // old tab's text was replayed. Only when this turn would REUSE that text,
    // ask the window itself what it shows now (Windows: one in-process title
    // read; Mac: one quick System Events read).
    if (!_screenChanged && screenContext && isFollowUp && bareCapture && _fgApp && _fgApp.displayName) {
      try {
        const live = await _liveWindowTitle(_fgApp);
        // Both sides through the SAME cleaning, or status text one side lacks
        // ("- Audio playing", "- Pinned", a browser suffix) made every short
        // title a "change".
        if (live && !_tabTitlesMatch(_cleanTitle(live, _fgApp), _cleanTitle(_fgApp.displayName, _fgApp))) {
          console.log(`[QM] The window now shows "${live}", not "${_fgApp.displayName}" — treating the screen as changed`);
          _screenChanged = true;
        }
      } catch {}
    }
    // Is the replayed text the user's own HIGHLIGHT (not a screen capture)?
    // EXACTLY the recorded highlight — the replay with its "[Focused app: …]"
    // header removed must EQUAL it. "Contains it" let a whole page capture
    // through whenever it happened to contain a (short, stale) highlight such as
    // "API" — screen text resent with Screen Context off.
    const _hlNow = typeof state.lastHighlightText === 'string' ? state.lastHighlightText.trim() : '';
    const _replayBody = (typeof screenContext === 'string')
      ? screenContext.replace(/^\[Focused app:[^\n]*\]\s*/, '').trim() : '';
    const _replayIsHighlight = !!(_hlNow && _replayBody && _replayBody === _hlNow);
    // (With Screen Context OFF a fresh look is impossible, so a highlight replay
    // is not thrown away in favour of one.)
    if (screenContext && !(_replayIsHighlight && !bareCapture)
        && require('./screenRef').wantsFreshScreen(command, { isFollowUp })) {
      console.log('[QM] Follow-up points at the screen — capturing it again instead of reusing the last turn\'s text');
      screenContext = null;
    }
    // THE REPLAY IS THE OLD SCREEN. After a tab/app switch, a follow-up that
    // points at the screen ("and this one?") is about the NEW one — the replay
    // still described the tab the user left, and the model answered about it.
    // With Screen Context off, a moved-on screen is not resent either.
    if (screenContext && isFollowUp && _screenChanged
        && require('./screenRef').commandReferencesScreen(command, { isFollowUp: false })) {
      console.log('[QM] Screen changed since the last turn — the previous turn\'s screen text is not resent');
      screenContext = null;
    }
    // SCREEN CONTEXT OFF: the replay is screen text from an earlier turn, and
    // nothing screen-derived is resent while the switch is off — not even on
    // the same screen (a "www." in the command used to carry it straight past
    // the gate, and the server then stored it as memory again).
    // …except the user's own HIGHLIGHTED text: an explicit selection, which
    // Screen Context off never covered ("translate the selected text" as a
    // follow-up lost the selection and got "turn Screen Context on").
    if (screenContext && isFollowUp && !bareCapture) {
      if (_replayIsHighlight) {
        console.log('[QM] Screen Context is off — the previous turn\'s HIGHLIGHT is kept (an explicit selection)');
      } else {
        console.log('[QM] Screen Context is off — the previous turn\'s screen text is not resent');
        screenContext = null;
      }
    }
    const _remember = (cap) => {
      if (cap && typeof cap === 'object') { try { cap.fgSig = _fgSig; } catch {} }
      state.lastScreenCapture = cap;
      state.lastScreenContext = "[Screen captured]";
    };
    // The capture actually taken for THIS turn (null when none was).
    let _freshCapture = null;
    let sc = screenContext || null;
    let _captureBounded = false;
    if (!sc && usePendingCapture && state.pendingScreenContextPromise) {
      const pending = state.pendingScreenContextPromise;
      state.pendingScreenContextPromise = null;
      state.pendingScreenContext = "";
      // The capture is pre-warmed (fired at hotkey/mic press), so by submit time it's
      // almost always already resolved and this returns instantly. Bound the wait so a
      // slow capture (heavy page, OCR) can't stall the whole response: after the
      // deadline, proceed with the last-known capture and let the model start. The real
      // capture keeps running in the background to refresh last-known for next time.
      const SCREEN_WAIT_MS = 250;
      const TIMEOUT = Symbol("capture-timeout");
      let raced;
      try {
        raced = await Promise.race([
          pending,
          new Promise((r) => setTimeout(() => r(TIMEOUT), SCREEN_WAIT_MS)),
        ]);
      } catch { raced = TIMEOUT; }
      // ── A QUESTION ABOUT THE SCREEN WAITS FOR THE SCREEN ──────────────────
      // The 250 ms bound is a latency trade: answer now from the last-known
      // capture. But last-known is cleared whenever the strip closes or a chat
      // starts, so it is usually EMPTY — and a big fullscreen window is exactly
      // where a capture takes longer than 250 ms. The turn then went out with
      // no screen at all, the honest-failure marker below fired, and the user
      // was told "I can't see your screen right now… fullscreen games or DRM",
      // about a screen that was a second away from being read. When the user is
      // asking ABOUT the screen, an answer from nothing (or from an older frame
      // of some other app) is worse than a short wait: give the real capture up
      // to SCREEN_REF_WAIT_MS before falling back.
      // (Not with Screen Context off: the capture would be thrown away below,
      // so waiting up to 3 s for it only delays the answer.)
      if (raced === TIMEOUT && bareCapture) {
        const _autoChip = Array.isArray(selectedApps) && selectedApps.some(a => a && a.autoFocus);
        const _asksAboutScreen = require('./screenRef').commandReferencesScreen(command, { isFollowUp: isFollowUp && !_autoChip });
        if (_asksAboutScreen) {
          const SCREEN_REF_WAIT_MS = 3000;
          const _t0 = Date.now();
          try {
            raced = await Promise.race([
              pending,
              new Promise((r) => setTimeout(() => r(TIMEOUT), SCREEN_REF_WAIT_MS - SCREEN_WAIT_MS)),
            ]);
          } catch { raced = TIMEOUT; }
          console.log(`[QuickMind] Question is about the screen — waited ${Date.now() - _t0 + SCREEN_WAIT_MS}ms for the capture${raced === TIMEOUT ? ' (still not ready; using last-known)' : ''}`);
        }
      }
      if (raced === TIMEOUT) {
        _captureBounded = true;
        // Last-known is a capture OBJECT or nothing. lastScreenContext is only a
        // display label ("[Screen captured]") once a capture exists, and that
        // literal used to be sent to the model as if it were screen text. And
        // only a capture of what is in front NOW — a frame of some other app
        // answered as this one is the wrong-page bug in another coat; with
        // nothing usable the honest "did not finish in time" marker fires.
        sc = require('./contextRules').pickCurrentScreen({ last: state.lastScreenCapture, nowSig: _fgSig }) || "";
        console.log(`[QuickMind] Screen capture exceeded ${SCREEN_WAIT_MS}ms — proceeding with last-known context`);
        pending.then((full) => {
          if (full && typeof full !== "string" && bareCapture) _remember(full);
        }).catch(() => {});
      } else {
        sc = raced;
        // A STRING from the pre-warm is the user's highlighted text — remember it
        // (see the Screen-Context-off replay rule above).
        if (typeof sc === 'string' && sc.trim()) state.lastHighlightText = sc;
        // With Screen Context off the capture is not even kept in memory.
        if (sc && typeof sc !== "string" && bareCapture) {
          _remember(sc);
          _freshCapture = sc;
        }
      }
      // SCREEN CONTEXT OFF MEANS OFF. The hotkey pre-warm runs before anyone
      // knows the switch is off, so its capture is dropped here. A STRING from
      // the pre-warm is the user's own highlighted text (windowManager's
      // getSelectedText path) — an explicit selection, kept.
      if (!bareCapture && sc && typeof sc !== 'string') {
        console.log('[QM] Screen Context is off — pre-warmed screen capture discarded');
        sc = null;
        _freshCapture = null;
      }
    }
    if (!sc && !_captureBounded && bareCapture) {
      try {
        sc = targetHwnd
          ? await captureScreenContextForHwnd(targetHwnd)
          : await captureScreenContextFromActiveWindow();
        _remember(sc);
        _freshCapture = sc;
      } catch (captureErr) {
        console.error("[QuickMind] On-demand screen capture failed:", captureErr?.message);
        // Same rule as the timeout path: a capture of what is in front now, or nothing.
        sc = require('./contextRules').pickCurrentScreen({ last: state.lastScreenCapture, nowSig: _fgSig }) || "";
      }
    }
    if (typeof sc === "string") {
      sc = await resolveScreenContextForWorkspace(sc);
    }

    // Bare hotkey path (no chips): the capture may carry both a screenshot and
    // clean frontmost-app text (macOS AX / browser page). Text-preferred, matching
    // every other path: good text → text only (fast, cheap, no oversized payloads);
    // no text → image only (canvas apps, games, image-only PDFs).
    let hotkeyVisualCapture = null;
    if (sc && typeof sc === 'object') {
      const _hotkeyText = (typeof sc.text === 'string' && sc.text.trim()) ? sc.text.trim() : null;
      if (_hotkeyText) {
        // A capture carries an image next to its text ONLY when the capture
        // judged that text thin or shallow (< 200 chars, or a page whose body
        // could not be read — Google Docs paints into a canvas, and its note
        // says "any screenshot attached is the only view of the content").
        // Dropping the image there sent that note with nothing attached. Keep
        // both; good text arrives without an image and stays text-only.
        if (sc.imageBuffer) hotkeyVisualCapture = { imageBuffer: sc.imageBuffer, mimeType: sc.mimeType };
        sc = _hotkeyText;                       // text-first
      } else if (sc.imageBuffer) {
        hotkeyVisualCapture = { imageBuffer: sc.imageBuffer, mimeType: sc.mimeType };
        sc = null;                              // focused-window screenshot only
      } else {
        sc = null;                              // empty capture
      }
    }

    // ── Skip auto screen context for typed queries that don't reference the screen ──
    // A bare-hotkey capture (text or screenshot) is only worth sending when the
    // question is actually about what's on screen. For general queries ("tell me a
    // story") sending a screenshot just adds upload + vision latency — and routes
    // the same model through vision input — for no benefit.
    //
    // Only a genuine "look at my screen" signal keeps the implicit capture:
    // explicitly selected app windows, or a URL in the command. A pinned meeting
    // or an attached file is a SUBJECT, not a screen reference — those carry their
    // own context (transcript / file text), so they must NOT drag a wallpaper
    // screenshot into a question that's about the meeting/file (the keyword check
    // below still keeps the screen for a real cross-reference like "compare this
    // to the meeting"). Chip extraction is unaffected — it runs unconditionally on
    // selectedApps above and rebuilds `sc` from scratch.
    // The auto "Screen Context" chip (autoFocus:true) is NOT an explicit selection —
    // only user-PINNED apps are. Explicit pins drive the chip-read path below; the
    // auto chip must leave the live/pre-warm capture (`sc`, resolved above from the
    // ACTUAL frontmost app at invocation) intact, instead of forcing a read of its
    // possibly stale-latched stored app/tab (the "everything is Google Meet" bug).
    const explicitApps = Array.isArray(selectedApps) ? selectedApps.filter(a => a && !a.autoFocus) : [];
    const _hasExplicitContext =
      explicitApps.length > 0 ||
      /https?:\/\/|\bwww\./i.test(command || '');
    // Follow-up-aware: bare pronouns ("expand on that") count as screen
    // references only on the FIRST turn — in a follow-up they refer to the
    // previous answer, and the first turn's screen text is already in the
    // history the model sees. See lib/screenRef.js.
    //
    // EXCEPT when the screen itself changed between turns: the conversation
    // thread survives a tab switch inside the same browser (and the overlay
    // survives any app switch), so "and what about this?" on a NEW tab is the
    // user pointing at fresh content the history knows nothing about. The
    // focus tracker updates recentApps[0].displayName in place on every
    // app/tab change, which gives us a cheap change signature.
    // (_fgApp / _fgSig / _screenChanged are read at the top of this function.)
    if (isFollowUp && _screenChanged && (sc || hotkeyVisualCapture)) {
      console.log('[QM] Screen context kept — focused app/tab changed since last turn');
    }
    // SCREEN CONTEXT ON = the user is pointing at the screen. The auto "Screen
    // Context" chip (getContextApps tags it autoFocus) is the explicit signal
    // that this turn is meant to see the current screen. Without this, a pronoun
    // query on a FOLLOW-UP ("what is this?" after switching Google Doc → ChatGPT)
    // was treated as pointing at the previous ANSWER, and the fresh capture was
    // dropped whenever the focus poller had not yet ticked the tab switch into
    // recentApps[0] (_screenChanged=false) — so the model answered the old tab
    // from history (issue 2). With the chip active a pronoun counts as a screen
    // reference even on a follow-up; a genuine non-reference ("make it shorter")
    // still matches nothing and is still gated out, so this does not blanket-
    // attach the screen to ordinary conversational turns.
    const _screenCtxOn = Array.isArray(selectedApps) && selectedApps.some(a => a && a.autoFocus);
    // Shared with the voice path (ipc/pill.js) — screenRef.followUpForGate.
    const _followUpForGate = require('./screenRef').followUpForGate({ isFollowUp, screenChanged: _screenChanged, screenCtxOn: _screenCtxOn });
    if (!_hasExplicitContext && !require('./screenRef').commandReferencesScreen(command, { isFollowUp: _followUpForGate })) {
      // …unless it names something the screen shows ("what did bob last say?"
      // with Bob's chat in front): no screen word, and still about the screen.
      if (require('./screenRef').namesScreenContent(command, typeof sc === 'string' ? sc : '')) {
        console.log('[QM] Screen context kept — the request names something on the screen');
      } else {
        if (sc || hotkeyVisualCapture) console.log(`[QM] Screen context skipped — ${isFollowUp ? 'follow-up' : 'typed query'} does not reference the screen`);
        sc = null;
        hotkeyVisualCapture = null;
      }
    }
    // A PASTED IMAGE IS THE SUBJECT. With nothing pinned, the implicit capture
    // of whatever is behind QuickMind (text or screenshot) would sit next to
    // it as a second subject — "what is this?" about a photo came back with the
    // web page behind it too. Pinned apps, meetings and links still resolve.
    if (attachedImage && explicitApps.length === 0 && (sc || hotkeyVisualCapture)) {
      console.log('[QM] An image is attached and nothing is pinned — the implicit screen capture is left out');
      sc = null;
      hotkeyVisualCapture = null;
    }
    // Record what was in the foreground for THIS turn so the next follow-up
    // can tell whether the user moved somewhere new in between.
    if (_fgSig) state.lastContextFgSigBy = { ...(state.lastContextFgSigBy || {}), [surface]: _fgSig };

    // If the user has selected specific app windows in the context bar:
    // 1. Try UIAutomation TextPattern — reads the full page like a screen reader (no screenshot needed).
    // 2. Fall back to stitched screenshot if text extraction returns nothing meaningful (Figma, games, etc.).
    // 3. Mixed: send text from readable windows + screenshot from visual-only windows simultaneously.
    let mixedVisualCapture = null; // set when some windows need screenshots alongside text
    if (explicitApps.length > 0) {
      // User explicitly PINNED these apps — don't let stale pre-existing sc bleed
      // through. If extraction succeeds, sc gets replaced. If it fully fails, sc =
      // null is cleaner than sending the AI wrong context from a previous capture.
      // (The auto Screen-Context chip is excluded via explicitApps, so it can NOT
      // reach here and clobber the correct live capture with a stale app/tab.)
      sc = null;
      hotkeyVisualCapture = null; // chip selection supersedes the bare-hotkey capture

      if (process.platform === 'win32') {
        const _w = await readExplicitAppsWin(explicitApps, { screenshots: true });
        if (_w.mixedVisualCapture) mixedVisualCapture = _w.mixedVisualCapture;
        if (_w.text) sc = _w.text;
      } else if (process.platform === 'darwin') {
        const { extractTextMac, captureWindowsMac, macPermissionHint } = require('./macCapture');
        const _permHint = macPermissionHint(); // non-null only when a permission is missing
        const specs = explicitApps
          .filter(a => a.appName)
          .map(a => ({ appName: a.appName, tabTitle: a.tabTitle || '', displayName: a.displayName, url: a.url || null }));
        if (specs.length > 0) {
          try {
            const { text: pageText, failedSpecs, jsOffApps, appNotes = [] } = await extractTextMac(specs, { command });
            const _allAppNamesMac = specs.map(s => s.displayName).filter(Boolean);
            if (pageText && failedSpecs.length === 0) {
              sc = pageText;
              console.log(`[QM mac] Text extracted: ${pageText.length} chars`);
            } else if (!pageText) {
              const multiCapture = await captureWindowsMac(specs);
              if (multiCapture) {
                mixedVisualCapture = multiCapture;
                sc = _allAppNamesMac.length > 0 ? `[Selected apps: ${_allAppNamesMac.join(', ')}]` : null;
              } else if (_allAppNamesMac.length > 0) {
                // Each one and why it was not read (lib/unreadNote.js). The old
                // note gave no reason and said to "answer as best you can": the
                // model answered from memory and invented one (2026-10-28).
                sc = require('./unreadNote').unreadNote(await _unreadItemsMac(specs, appNotes));
                // No text AND no screenshot — if a macOS permission is missing,
                // tell the user how to fix it instead of guessing from names.
                if (_permHint) sc += `\n\n${_permHint}`;
              }
              console.log('[QM mac] Falling back to screenshot');
            } else {
              console.log(`[QM mac] Mixed capture: text + ${failedSpecs.length} visual window(s)`);
              sc = pageText;
              if (failedSpecs.length > 0) {
                try {
                  const visualCapture = await captureWindowsMac(failedSpecs);
                  if (visualCapture) {
                    mixedVisualCapture = visualCapture;
                    const visualNamesMac = failedSpecs.map(s => s.displayName).filter(Boolean);
                    if (visualNamesMac.length > 0) {
                      sc += `\n\n[Also selected (see attached screenshots): ${visualNamesMac.join(', ')}]`;
                    }
                  } else {
                    sc += `\n\n${require('./unreadNote').unreadNote(await _unreadItemsMac(failedSpecs, appNotes))}`;
                    if (_permHint) sc += `\n\n${_permHint}`;
                  }
                } catch (visErr) {
                  console.error('[QM mac] Visual capture threw:', visErr?.message);
                }
              }
            }
            // A picked tab the browser would not let QuickMind read: the model
            // names the browser's setting (lib/macCapture.js jsFromAeNotice)
            // instead of asking the user to bring the tab to the front.
            const _jsNotice = require('./macCapture').jsFromAeNotice(jsOffApps);
            if (_jsNotice) sc = sc ? `${sc}\n\n${_jsNotice}` : _jsNotice;
          } catch (err) {
            console.error('[QM mac] Context capture failed:', err?.message);
          }
        }
      }
    }

    // macOS bare-hotkey path: if we ended up with no text AND no screenshot (e.g.
    // Screen Recording / Accessibility not granted), surface actionable guidance
    // instead of letting the model say a vague "I can't see your screen".
    // Only where a capture was actually wanted: pinned apps, or a screen question
    // with Screen Context ON. With it off, "grant Screen Recording" is the wrong
    // advice (the OFF marker below says what is true), and a question that is
    // not about the screen needs no permission lecture at all.
    if (process.platform === 'darwin' && !mixedVisualCapture && !hotkeyVisualCapture
        && (!sc || (typeof sc === 'string' && !sc.trim()))
        && (explicitApps.length > 0
            || (bareCapture && require('./screenRef').commandReferencesScreen(command, { isFollowUp: isFollowUp && !_screenChanged })))) {
      try {
        const hint = require('./macCapture').macPermissionHint();
        if (hint) sc = hint;
      } catch {}
    }

    // Honest failure: the question references the screen but every capture rung
    // came up empty — no readable text, no usable screenshot (fullscreen-
    // exclusive games and DRM video defeat both the window AND display grabs).
    // Say so EXPLICITLY: a bare "what am I looking at" with no attachment is an
    // open invitation for the model to hallucinate an answer (it confidently
    // "identified" a game as Doom, then Helldivers, then invented a Deadlock
    // scene — all from nothing).
    // (Not when something else is the subject: an attached image or document,
    // or a pinned meeting — "what were the action items in this meeting?" with
    // Screen Context off got the notes AND "tell them to turn Screen Context on".)
    if (!explicitApps.length && !hotkeyVisualCapture && !mixedVisualCapture && !attachedImage
        && !attachedDocument && !(Array.isArray(pinnedMeetings) && pinnedMeetings.length > 0)
        && (!sc || (typeof sc === 'string' && !sc.trim()))
        && require('./screenRef').commandReferencesScreen(command, { isFollowUp: isFollowUp && !_screenChanged })) {
      // (Deliberately NOT _followUpForGate: with the Screen Context chip on that
      // counts "expand on that" as a screen reference, and an empty capture then
      // told the user "I cannot see your screen" about a question that never
      // asked about it.)
      const _fgName = (_fgApp && (_fgApp.displayName || _fgApp.name)) || 'the focused app';
      if (!bareCapture) {
        // Screen Context switched OFF is not a capture failure — nothing was
        // attempted. Saying "could not be captured" sends the user hunting for a
        // fault; the truth is one toggle away.
        sc = require('./contextRules').SCREEN_CONTEXT_OFF_MARKER;
        console.log('[QM] Screen reference with Screen Context off — telling the model it is off');
      } else {
        // Say WHICH failure. A capture that only ran out of time is not a DRM
        // video, and telling the user "fullscreen games or DRM" about an ordinary
        // window sends them looking for a problem they do not have. Nor is every
        // empty capture a game: a window on another Space or minimised, or a
        // missing permission, ends here too — so the examples stay examples.
        const _why = _captureBounded
          ? 'the screen capture did not finish in time. Ask them to try again in a moment'
          : 'no readable text and no usable screenshot came back (for example a fullscreen-exclusive game, DRM-protected video, or a window that is minimised or on another desktop)';
        sc = `[SCREEN CAPTURE UNAVAILABLE: "${_fgName}" could not be captured — ${_why}. Tell the user you cannot see their screen right now and briefly why; do NOT guess or describe what might be on it.]`;
        console.log(`[QM] Screen capture unavailable (${_captureBounded ? 'timed out' : 'nothing captured'}) — sending honest-failure marker instead of nothing`);
      }
    }

    // The user always wants their CURRENT screen included — even when they've also
    // selected specific apps/tabs. Prepend the current screen's text here; its
    // screenshot is attached alongside the selected-apps capture in the payload.
    let includeCurrentScreen = false;
    let currentScreen = null;
    if (explicitApps.length > 0) {
      // Only when the user PINNED apps do we also prepend the current screen. For
      // the auto Screen-Context chip, `sc` above already IS the live current screen,
      // so re-attaching state.lastScreenCapture here would risk a stale prior frame
      // (e.g. an old Meet screenshot) overriding it.
      //
      // And only a capture that IS the current screen, with Screen Context on
      // (contextRules.pickCurrentScreen): this used to take state.lastScreenCapture
      // unconditionally — with Screen Context switched off, the Chrome page from
      // two turns ago went out labelled "[The user's current screen]".
      const _curCap = require('./contextRules').pickCurrentScreen({
        bareCapture, fresh: _freshCapture, last: state.lastScreenCapture, nowSig: _fgSig,
      });
      currentScreen = _curCap;
      if (_curCap && _curCap.imageBuffer) includeCurrentScreen = true;
      const _curText = (_curCap && typeof _curCap.text === 'string'
        && _curCap.text.trim() && _curCap.text !== '[Screen captured]') ? _curCap.text.trim() : null;
      if (_curText && require('./contextRules').alreadyIncludes(sc, _curText)) {
        console.log('[QM] current-screen text is already in the pinned-app text — not added twice');
      } else if (_curText) {
        sc = `[The user's current screen]\n${_curText}` + (sc ? `\n\n${sc}` : '');
      }
    }

    // ── URL context: if the command contains URLs, fetch their content ───────
    // The pages are ADDED to what was resolved above when the user also pointed
    // at something (pinned apps, or a screen reference apart from the link), and
    // are the WHOLE context otherwise — the bare-hotkey screenshot is dropped
    // then too, so no wallpaper rides along. See contextRules.mergeUrlContext:
    // replacing everything used to lose a pinned doc's text in "compare this doc
    // with <url>" while still sending its screenshot.
    try {
      const _urlText = await fetchCommandUrls(command);
      if (_urlText) {
        const _merged = mergeCommandUrlContext({
          command, sc: typeof sc === 'string' ? sc : null, urlText: _urlText, pinned: explicitApps.length > 0,
        });
        sc = _merged.sc;
        if (_merged.dropBareImage && hotkeyVisualCapture) {
          console.log('[QM urlFetch] link is the subject — bare screen capture dropped');
          hotkeyVisualCapture = null;
        }
      }
    } catch (err) {
      console.log('[QM urlFetch] URL context fetch failed:', err.message);
    }

    // Inject pinned meeting notes into context
    if (pinnedMeetings?.length > 0) {
      const meetingBlocks = pinnedMeetings.map(m => {
        const date = new Date(m.started_at).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
        const parts = [`[Meeting Notes — ${m.app_context || 'Meeting'}, ${date}]`];
        if (m.summary) parts.push(m.summary);
        if (m.key_decisions?.length) parts.push('Key Decisions:\n' + m.key_decisions.map(d => '- ' + d).join('\n'));
        if (m.action_items?.length) parts.push('Action Items:\n' + m.action_items.map(a => '- ' + (a.task || a)).join('\n'));
        if (m.topics_discussed?.length) parts.push('Topics: ' + m.topics_discussed.join(', '));
        return parts.join('\n');
      }).join('\n\n---\n\n');
      sc = meetingBlocks + (sc ? '\n\n' + sc : '');
      console.log(`[QM] Injected ${pinnedMeetings.length} meeting(s) into context (${meetingBlocks.length} chars)`);
    }
    // currentScreen: the capture behind includeCurrentScreen — callers attach ITS
    // image, never state.lastScreenCapture (which may be a different, older frame).
    return { sc, hotkeyVisualCapture, mixedVisualCapture, includeCurrentScreen, currentScreen };
}

module.exports = { resolveCommandContext, readExplicitAppsWin, fetchCommandUrls, mergeCommandUrlContext, screenContextDisplay };

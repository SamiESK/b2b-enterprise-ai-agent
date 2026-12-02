'use strict';


const state = require('./appState');
const {
  screenContextDisplay, resolveScreenContextForWorkspace,
  captureScreenContextFromActiveWindow, captureScreenContextForHwnd,
  captureAppWindowsByHwnds, extractAccessibleText,
} = require('./screenCapture');

const MAX_TAB_URL_FETCH = 5;

const { tabTitlesMatch: _tabTitlesMatch } = require('./tabTitleMatch');

async function readExplicitAppsWin(explicitApps, { screenshots = true } = {}) {
  let mixedVisualCapture = null;
  const _lookupTabUrl = (hwnd, tabTitle) => {
    const _match = (arr) => {
      if (!Array.isArray(arr)) return null;
      const exact = arr.find(t => t && t.title === tabTitle && t.url);
      if (exact) return exact.url;
      if (arr.some(t => t && t.title === tabTitle)) return null;
      const near = arr.filter(t => t && t.url && t.title && _tabTitlesMatch(t.title, tabTitle));
      return near.length === 1 ? near[0].url : null;
    };
    try { const c = state._tabCache && state._tabCache[`tabs_${hwnd}`]; const u = _match(c && c.data); if (u) return u; } catch {}
    return null;
  };

  const _seenTabs = new Set();
  const nonBrowserSpecs = [];
  const browserTabs = [];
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

  const _richTabs = new Set();
  let _showing = new Map();
  try { _showing = require('./winCapture').getActiveTabTitles(); } catch {}
  const { isGmailThreadUrl } = require('./activeTabGate');
  for (const t of browserTabs) {
    if (!_tabTitlesMatch(_showing.get(String(t.hwnd)), t.tabTitle) && !isGmailThreadUrl(t.url)) continue;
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
    nonBrowserSpecs.push({ hwnd: t.hwnd, tabTitle: '', displayName: t.displayName, isBrowserTab: true, _tab: t });
  }
  if (_frontTabs.length > 0) {
    console.log(`[QM tabs] ${_frontTabs.length} tab(s) already frontmost — reading in place, no switch`);
  }

  const _shownUnread = [];
  if (nonBrowserSpecs.length > 0) {
    try {
      const { text: pageText, failedSpecs } = await extractAccessibleText(nonBrowserSpecs);
      if (pageText) _blocks.push(pageText);
      for (const _s of (failedSpecs || [])) if (_s._tab) { _urlTabs.push(_s._tab); _shownUnread.push(_s._tab); }
      failedNonBrowser = (failedSpecs || []).filter(s => !s.isBrowserTab);
    } catch (err) { console.error('[QM] Context capture failed:', err?.message); }
  }
  const { canvasEditorKind } = require('./canvasEditor');
  for (const t of _frontTabs) {
    if (!_shownUnread.includes(t) && canvasEditorKind(t.url, t.tabTitle)) _shownUnread.push(t);
  }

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

  return { text: _blocks.length > 0 ? _blocks.join('\n\n---\n\n') : null, mixedVisualCapture, failedNonBrowser };
}

async function fetchCommandUrls(command) {
  const urls = command
    ? [...String(command).matchAll(/https?:\/\/[^\s>)"'\]]+/gi)]
        .map(m => m[0].replace(/[.,;:!?)]+$/, ''))
        .filter((u, i, a) => a.indexOf(u) === i)
        .slice(0, 3)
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

function mergeCommandUrlContext({ command, sc, urlText, pinned }) {
  const _rules = require('./contextRules');
  const keepScreen = !!pinned
    || (require('./screenRef').commandReferencesScreen(_rules.withoutUrls(command), { isFollowUp: true })
        && !_rules.isContextMarker(sc));
  return _rules.mergeUrlContext({ sc, urlText, keepScreen });
}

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
function _cleanTitle(t, app) {
  const s = String(t || '');
  try {
    if (process.platform === 'darwin') return require('./macCapture').cleanBrowserTitle(s, app && app.appName);
    return require('./activeTabGate').stripBrowserSuffix(s);
  } catch { return s; }
}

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
      } catch { }
    }
    items.push({ label, tab, window, note });
  }
  return items;
}

async function resolveCommandContext({
  command,
  screenContext = null,
  selectedApps = null,
  pinnedMeetings = null,
  isFollowUp = false,
  usePendingCapture = false,
  targetHwnd = null,
  bareCapture = true,
  attachedImage = false,
  attachedDocument = false,
  surface = 'strip',
} = {}) {
    const _fgApp = require('./screenRef').currentFgApp(state.recentApps, state.currentFocusedExe);
    const _fgSig = require('./screenRef').fgSignature(_fgApp);
    const _prevSig = (state.lastContextFgSigBy && state.lastContextFgSigBy[surface]) || null;
    let _screenChanged = !!(_fgSig && _prevSig && _fgSig !== _prevSig);
    if (!_screenChanged && screenContext && isFollowUp && bareCapture && _fgApp && _fgApp.displayName) {
      try {
        const live = await _liveWindowTitle(_fgApp);
        if (live && !_tabTitlesMatch(_cleanTitle(live, _fgApp), _cleanTitle(_fgApp.displayName, _fgApp))) {
          console.log(`[QM] The window now shows "${live}", not "${_fgApp.displayName}" — treating the screen as changed`);
          _screenChanged = true;
        }
      } catch {}
    }
    const _hlNow = typeof state.lastHighlightText === 'string' ? state.lastHighlightText.trim() : '';
    const _replayBody = (typeof screenContext === 'string')
      ? screenContext.replace(/^\[Focused app:[^\n]*\]\s*/, '').trim() : '';
    const _replayIsHighlight = !!(_hlNow && _replayBody && _replayBody === _hlNow);
    if (screenContext && !(_replayIsHighlight && !bareCapture)
        && require('./screenRef').wantsFreshScreen(command, { isFollowUp })) {
      console.log('[QM] Follow-up points at the screen — capturing it again instead of reusing the last turn\'s text');
      screenContext = null;
    }
    if (screenContext && isFollowUp && _screenChanged
        && require('./screenRef').commandReferencesScreen(command, { isFollowUp: false })) {
      console.log('[QM] Screen changed since the last turn — the previous turn\'s screen text is not resent');
      screenContext = null;
    }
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
    let _freshCapture = null;
    let sc = screenContext || null;
    let _captureBounded = false;
    if (!sc && usePendingCapture && state.pendingScreenContextPromise) {
      const pending = state.pendingScreenContextPromise;
      state.pendingScreenContextPromise = null;
      state.pendingScreenContext = "";
      const SCREEN_WAIT_MS = 250;
      const TIMEOUT = Symbol("capture-timeout");
      let raced;
      try {
        raced = await Promise.race([
          pending,
          new Promise((r) => setTimeout(() => r(TIMEOUT), SCREEN_WAIT_MS)),
        ]);
      } catch { raced = TIMEOUT; }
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
        sc = require('./contextRules').pickCurrentScreen({ last: state.lastScreenCapture, nowSig: _fgSig }) || "";
        console.log(`[QuickMind] Screen capture exceeded ${SCREEN_WAIT_MS}ms — proceeding with last-known context`);
        pending.then((full) => {
          if (full && typeof full !== "string" && bareCapture) _remember(full);
        }).catch(() => {});
      } else {
        sc = raced;
        if (typeof sc === 'string' && sc.trim()) state.lastHighlightText = sc;
        if (sc && typeof sc !== "string" && bareCapture) {
          _remember(sc);
          _freshCapture = sc;
        }
      }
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
        sc = require('./contextRules').pickCurrentScreen({ last: state.lastScreenCapture, nowSig: _fgSig }) || "";
      }
    }
    if (typeof sc === "string") {
      sc = await resolveScreenContextForWorkspace(sc);
    }

    let hotkeyVisualCapture = null;
    if (sc && typeof sc === 'object') {
      const _hotkeyText = (typeof sc.text === 'string' && sc.text.trim()) ? sc.text.trim() : null;
      if (_hotkeyText) {
        if (sc.imageBuffer) hotkeyVisualCapture = { imageBuffer: sc.imageBuffer, mimeType: sc.mimeType };
        sc = _hotkeyText;
      } else if (sc.imageBuffer) {
        hotkeyVisualCapture = { imageBuffer: sc.imageBuffer, mimeType: sc.mimeType };
        sc = null;
      } else {
        sc = null;
      }
    }

    const explicitApps = Array.isArray(selectedApps) ? selectedApps.filter(a => a && !a.autoFocus) : [];
    const _hasExplicitContext =
      explicitApps.length > 0 ||
      /https?:\/\/|\bwww\./i.test(command || '');
    if (isFollowUp && _screenChanged && (sc || hotkeyVisualCapture)) {
      console.log('[QM] Screen context kept — focused app/tab changed since last turn');
    }
    const _screenCtxOn = Array.isArray(selectedApps) && selectedApps.some(a => a && a.autoFocus);
    const _followUpForGate = require('./screenRef').followUpForGate({ isFollowUp, screenChanged: _screenChanged, screenCtxOn: _screenCtxOn });
    if (!_hasExplicitContext && !require('./screenRef').commandReferencesScreen(command, { isFollowUp: _followUpForGate })) {
      if (require('./screenRef').namesScreenContent(command, typeof sc === 'string' ? sc : '')) {
        console.log('[QM] Screen context kept — the request names something on the screen');
      } else {
        if (sc || hotkeyVisualCapture) console.log(`[QM] Screen context skipped — ${isFollowUp ? 'follow-up' : 'typed query'} does not reference the screen`);
        sc = null;
        hotkeyVisualCapture = null;
      }
    }
    if (attachedImage && explicitApps.length === 0 && (sc || hotkeyVisualCapture)) {
      console.log('[QM] An image is attached and nothing is pinned — the implicit screen capture is left out');
      sc = null;
      hotkeyVisualCapture = null;
    }
    if (_fgSig) state.lastContextFgSigBy = { ...(state.lastContextFgSigBy || {}), [surface]: _fgSig };

    let mixedVisualCapture = null;
    if (explicitApps.length > 0) {
      sc = null;
      hotkeyVisualCapture = null;

      if (process.platform === 'win32') {
        const _w = await readExplicitAppsWin(explicitApps, { screenshots: true });
        if (_w.mixedVisualCapture) mixedVisualCapture = _w.mixedVisualCapture;
        if (_w.text) sc = _w.text;
      } else if (process.platform === 'darwin') {
        const { extractTextMac, captureWindowsMac, macPermissionHint } = require('./macCapture');
        const _permHint = macPermissionHint();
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
                sc = require('./unreadNote').unreadNote(await _unreadItemsMac(specs, appNotes));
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
            const _jsNotice = require('./macCapture').jsFromAeNotice(jsOffApps);
            if (_jsNotice) sc = sc ? `${sc}\n\n${_jsNotice}` : _jsNotice;
          } catch (err) {
            console.error('[QM mac] Context capture failed:', err?.message);
          }
        }
      }
    }

    if (process.platform === 'darwin' && !mixedVisualCapture && !hotkeyVisualCapture
        && (!sc || (typeof sc === 'string' && !sc.trim()))
        && (explicitApps.length > 0
            || (bareCapture && require('./screenRef').commandReferencesScreen(command, { isFollowUp: isFollowUp && !_screenChanged })))) {
      try {
        const hint = require('./macCapture').macPermissionHint();
        if (hint) sc = hint;
      } catch {}
    }

    if (!explicitApps.length && !hotkeyVisualCapture && !mixedVisualCapture && !attachedImage
        && !attachedDocument && !(Array.isArray(pinnedMeetings) && pinnedMeetings.length > 0)
        && (!sc || (typeof sc === 'string' && !sc.trim()))
        && require('./screenRef').commandReferencesScreen(command, { isFollowUp: isFollowUp && !_screenChanged })) {
      const _fgName = (_fgApp && (_fgApp.displayName || _fgApp.name)) || 'the focused app';
      if (!bareCapture) {
        sc = require('./contextRules').SCREEN_CONTEXT_OFF_MARKER;
        console.log('[QM] Screen reference with Screen Context off — telling the model it is off');
      } else {
        const _why = _captureBounded
          ? 'the screen capture did not finish in time. Ask them to try again in a moment'
          : 'no readable text and no usable screenshot came back (for example a fullscreen-exclusive game, DRM-protected video, or a window that is minimised or on another desktop)';
        sc = `[SCREEN CAPTURE UNAVAILABLE: "${_fgName}" could not be captured — ${_why}. Tell the user you cannot see their screen right now and briefly why; do NOT guess or describe what might be on it.]`;
        console.log(`[QM] Screen capture unavailable (${_captureBounded ? 'timed out' : 'nothing captured'}) — sending honest-failure marker instead of nothing`);
      }
    }

    let includeCurrentScreen = false;
    let currentScreen = null;
    if (explicitApps.length > 0) {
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
    return { sc, hotkeyVisualCapture, mixedVisualCapture, includeCurrentScreen, currentScreen };
}

module.exports = { resolveCommandContext, readExplicitAppsWin, fetchCommandUrls, mergeCommandUrlContext, screenContextDisplay };

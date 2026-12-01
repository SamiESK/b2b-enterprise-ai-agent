/* Native acrylic context-picker window renderer.
 * Self-contained port of the in-strip picker (src/strip/app-context.js openAppPicker):
 * fetches running apps / browser tabs / meetings, lets the user multi-select up to
 * 4 apps/tabs (+ meetings) as AI context, and reports the selection back to the
 * strip via main. No chip rendering here — the strip owns the chips.
 */
(() => {
  const API = window.ctxAPI;
  const root = document.getElementById('ctxRoot');

  const PICKER_BROWSERS = new Set([
    'chrome', 'google chrome', 'msedge', 'microsoft edge', 'edge', 'firefox',
    'brave', 'brave browser', 'opera', 'vivaldi', 'arc', 'chromium', 'safari',
  ]);
  const CHECK_SVG = '<svg width="9" height="9" viewBox="0 0 14 14" fill="none"><path d="M2 7L5.5 10.5L12 4" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  const CAP = 4;

  // ── Selection state (seeded from the strip via onInit) ──────────────────────
  let selectedApps = [];        // full app/tab objects currently selected
  let selectedMeetings = [];    // full meeting objects currently selected
  const selIds = () => new Set(selectedApps.map(a => a.id));
  const isSel = (id) => selectedApps.some(a => a.id === id);
  const isMeetingSel = (id) => selectedMeetings.some(m => m.id === id);

  // ── Available data ──────────────────────────────────────────────────────────
  let regularApps = [];
  let browserTabs = [];
  let displays = [];   // connected monitors → whole-display capture specs
  const MONITOR_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="4" width="19" height="13" rx="2"/><path d="M9 21h6M12 17.5V21"/></svg>';
  let meetingsCache = null;
  let currentTab = 'all';        // 'all' | 'browser'
  let inMeetingView = false;
  let loadingDone = false;
  // A company's app (lib/companyPolicy.js, ADR 0037 addendum 2026-11-06):
  // whether open apps and tabs are listed here, and whether an admin locked
  // that. QuickMind's own app always lists them (`active` false).
  let policy = { active: false, runningApps: { on: true, locked: false } };
  const appsOff = () => !!(policy.active && policy.runningApps && policy.runningApps.on === false);
  const LOCK_SVG = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';

  function report() {
    try { API.reportSelection({ apps: selectedApps, meetings: selectedMeetings }); } catch {}
  }

  // ── Close button ────────────────────────────────────────────────────────────
  // Dismiss was click-outside only, which is not a thing a menu can teach you:
  // there is no affordance, nothing to aim at, and on a picker that overlaps
  // its own strip most of the obvious places to click are still inside it.
  // Built by a factory because the meetings sub-view swaps in its OWN .ctx-tabs
  // header (#ctxBack) — one of the two would otherwise have lost the button,
  // which is exactly the state being fixed.
  const CLOSE_SVG = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
  function makeCloseBtn() {
    const b = document.createElement('button');
    b.className = 'ctx-close';
    b.title = 'Close';
    b.setAttribute('aria-label', 'Close');
    b.innerHTML = CLOSE_SVG;
    b.addEventListener('click', (e) => { e.stopPropagation(); try { API.dismiss(); } catch {} });
    return b;
  }

  // ── Build the static shell ──────────────────────────────────────────────────
  let elTabs, elList, elClear, elActions;
  function buildShell() {
    root.innerHTML = '';

    // Tabs
    elTabs = document.createElement('div');
    elTabs.className = 'ctx-tabs';
    const group = document.createElement('div');
    group.className = 'ctx-tabs__group';
    const tabAll = document.createElement('button');
    tabAll.className = 'ctx-tab is-active'; tabAll.textContent = 'All';
    const tabBrowser = document.createElement('button');
    tabBrowser.className = 'ctx-tab'; tabBrowser.textContent = 'Browser Tabs';
    tabAll.addEventListener('click', () => {
      if (currentTab === 'all') return;
      currentTab = 'all'; tabAll.classList.add('is-active'); tabBrowser.classList.remove('is-active'); renderItems();
    });
    tabBrowser.addEventListener('click', () => {
      if (currentTab === 'browser') return;
      currentTab = 'browser'; tabBrowser.classList.add('is-active'); tabAll.classList.remove('is-active'); renderItems();
    });
    group.append(tabAll, tabBrowser);
    elTabs.appendChild(group);
    elTabs.appendChild(makeCloseBtn());
    root.appendChild(elTabs);

    // List
    elList = document.createElement('div');
    elList.className = 'ctx-list';
    root.appendChild(elList);

    // Clear All
    elClear = document.createElement('div');
    elClear.className = 'ctx-clear';
    const clearBtn = document.createElement('button');
    clearBtn.textContent = 'Clear All';
    clearBtn.addEventListener('click', () => {
      selectedApps = []; selectedMeetings = [];
      report(); renderItems();
    });
    elClear.appendChild(clearBtn);
    root.appendChild(elClear);

    // Footer actions
    elActions = document.createElement('div');
    elActions.className = 'ctx-actions';

    const fileBtn = document.createElement('button');
    fileBtn.className = 'ctx-action';
    fileBtn.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg> Upload File';
    let _filePicking = false;
    fileBtn.addEventListener('click', async () => {
      if (_filePicking) return;
      _filePicking = true;
      try { await API.pickFile(); API.dismiss(); } catch {} finally { _filePicking = false; }
    });

    // The camera, NOT a document. Upload File sits directly above wearing the
    // page glyph, and at 15px two rounded-rect outlines are the same shape —
    // two unrelated actions reading as one control. Same camera the sidebar's
    // Meetings entry uses.
    const meetBtn = document.createElement('button');
    meetBtn.className = 'ctx-action ctx-action--between';
    meetBtn.dataset.qmFeature = 'meetings';   // not in a company's app (brand-preload.js)
    meetBtn.innerHTML = '<span style="display:flex;align-items:center;gap:10px;"><svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><rect x="3.5" y="5" width="9" height="10" rx="1.5"/><path d="M12.5 8L16.5 5.5V14.5L12.5 12"/></svg> Meeting Notes</span><svg class="ctx-action__chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>';
    meetBtn.addEventListener('click', () => openMeetings());

    elActions.append(fileBtn, meetBtn);
    root.appendChild(elActions);

    renderItems();
  }

  // ── Icons ───────────────────────────────────────────────────────────────────
  // The item's own icon (a tab's favicon, an app's icon), else the owning
  // browser's icon (browser tabs rarely resolve a favicon on Windows), else the
  // first-letter avatar. Repaintable: a tab's favicon can land after its row.
  function paintIcon(iconWrap, item) {
    iconWrap.className = 'ctx-item__icon';
    iconWrap.textContent = '';
    const letter = () => {
      iconWrap.classList.add('ctx-item__icon--letter');
      iconWrap.textContent = (item.displayName || item.name || '?').charAt(0).toUpperCase();
    };
    const src = item.iconDataUrl || item.favicon || item.browserIcon || null;
    if (!src) { letter(); return; }
    const img = document.createElement('img');
    img.src = src;
    img.onerror = () => {
      // Favicon failed → try the browser icon before the letter avatar.
      if (item.browserIcon && img.src !== item.browserIcon) { img.src = item.browserIcon; return; }
      img.remove(); letter();
    };
    iconWrap.appendChild(img);
  }

  // ── Tab favicons, filled in as they arrive ──────────────────────────────────
  //
  // EVERY TAB WORE ITS BROWSER'S LOGO, for two reasons. Main's favicon lookup
  // for tabs never ran: fetchFavicon was never exported (lib/focusTracker.js).
  // And running, it gets only 250ms so it cannot hold the tab list back
  // (ipc/strip.js, FAVICON_BUDGET_MS), with a comment promising the renderer
  // would draw the rest from the tab's URL. The in-strip popover does; this
  // window never did. So the Browser Tabs list was a column of identical
  // Chrome logos while the chip for the same tab showed its site.
  //
  // Now a row without one asks main for its page's icon (the same cached
  // download the chip uses) and swaps it in when it lands. IN PLACE, not by
  // re-rendering: renderItems() rebuilds the list, and rebuilding once per
  // arriving icon would throw the user's scroll position away each time.
  const _favByHost = new Map();   // host → data URL, or null: none this open
  const _favAsked = new Set();    // hosts with a request in flight
  const _favWaiting = new Map();  // host → [{ iconWrap, item }] rows on screen now

  function tabHost(item) {
    if (!item || !item.isBrowserTab || !item.url) return '';
    try {
      const u = new URL(item.url);
      return (u.protocol === 'http:' || u.protocol === 'https:') ? u.hostname : '';
    } catch { return ''; }
  }

  function setFavicon(item, icon) { item.favicon = icon; item.iconDataUrl = icon; }

  function waitForFavicon(host, item, iconWrap) {
    if (!_favWaiting.has(host)) _favWaiting.set(host, []);
    _favWaiting.get(host).push({ iconWrap, item });
    if (_favByHost.has(host) || _favAsked.has(host) || !API.getFavicon) return;
    _favAsked.add(host);
    Promise.resolve()
      .then(() => API.getFavicon(item.url))
      .catch(() => null)
      .then((icon) => {
        _favAsked.delete(host);
        _favByHost.set(host, icon || null);
        if (icon) landFavicon(host, icon);
      });
  }

  function landFavicon(host, icon) {
    // The data first, so the next render paints it straight away…
    let selectionChanged = false;
    for (const t of [...browserTabs, ...selectedApps]) {
      if (!t || t.favicon || tabHost(t) !== host) continue;
      setFavicon(t, icon);
      if (isSel(t.id)) selectionChanged = true;
    }
    // …then the rows already on screen.
    for (const { iconWrap, item } of (_favWaiting.get(host) || [])) {
      setFavicon(item, icon);
      paintIcon(iconWrap, item);
    }
    _favWaiting.delete(host);
    // A selected tab's chip in the strip was drawn without it — send it again.
    if (selectionChanged) report();
  }

  // ── App icons, filled in as they arrive ─────────────────────────────────────
  // The open-apps list no longer waits for its icons (ipc/strip.js
  // _fillOpenAppIcons): an app whose icon was not cached gets its row at once,
  // in its letter tile, and the icon lands here — in place, as the favicons
  // above do, so the scroll position survives. A null takes back an icon later
  // found to be the system's stand-in.
  const _rowsByIconPath = new Map();   // iconPath → [{ iconWrap, item }] rows on screen now

  function landAppIcon(data) {
    const iconPath = data && data.iconPath;
    if (!iconPath) return;
    const icon = (data && data.iconDataUrl) || null;
    let selectionChanged = false;
    for (const a of [...regularApps, ...selectedApps]) {
      if (!a || a.iconPath !== iconPath || a.iconDataUrl === icon) continue;
      a.iconDataUrl = icon;
      if (isSel(a.id)) selectionChanged = true;
    }
    for (const { iconWrap, item } of (_rowsByIconPath.get(iconPath) || [])) {
      item.iconDataUrl = icon;
      paintIcon(iconWrap, item);
    }
    // A selected app's chip in the strip was drawn without it — send it again.
    if (selectionChanged) report();
  }

  // ── Still loading ───────────────────────────────────────────────────────────
  // "If it is taking a while, we need some sort of loading animation, to say
  // how long until it is ready" (2026-10-27). The list fills in stages — the
  // open apps, then each browser's tabs — and a display row is always there,
  // so the skeleton (shown only for an EMPTY list) never appeared: a slow first
  // load looked like a list of one. While a stage is out, a row at the end of
  // the list says which, with a ring that fills as stages finish and a count
  // ("Reading Safari tabs…  2 of 3"). Only after LOADING_SHOW_MS, so a refresh
  // that answers at once never flashes it.
  const LOADING_SHOW_MS = 350;
  const RING_R = 6.5;
  const RING_C = 2 * Math.PI * RING_R;
  let _load = null;    // { seq, phase: 'apps'|'tabs', total, done, pending: [names], shown }
  let _loadSeq = 0;
  let _loadTimer = null;

  // "Google Chrome" → "Chrome": the row is narrow, and two browsers' full names
  // ran the label out before the word "tabs".
  const shortBrowser = (n) => String(n || '').replace(/^(Google|Microsoft)\s+/i, '').replace(/\s+Browser$/i, '');

  function loadingLabel(l) {
    if (l.phase === 'apps') return 'Finding open apps…';
    const names = l.pending.map(shortBrowser);
    if (!names.length) return 'Almost ready…';
    if (names.length === 1) return `Reading ${names[0]} tabs…`;
    if (names.length === 2) return `Reading ${names[0]} and ${names[1]} tabs…`;
    return `Reading tabs from ${names.length} browsers…`;
  }

  function loadingRow(l) {
    const el = document.createElement('div');
    el.className = 'ctx-loading';
    el.setAttribute('role', 'status');
    el.setAttribute('aria-live', 'polite');
    // Always some arc, so the spin reads as motion before the first stage ends.
    const frac = l.total ? Math.min(1, l.done / l.total) : 0;
    const arc = Math.max(0.18, frac) * RING_C;
    el.innerHTML =
      '<span class="ctx-loading__ring"><svg viewBox="0 0 16 16" aria-hidden="true">' +
      `<circle class="ctx-loading__track" cx="8" cy="8" r="${RING_R}" fill="none" stroke-width="2"/>` +
      `<circle class="ctx-loading__arc" cx="8" cy="8" r="${RING_R}" fill="none" stroke-width="2" stroke-dasharray="${arc.toFixed(2)} ${RING_C.toFixed(2)}"/>` +
      '</svg></span>';
    const label = document.createElement('span');
    label.className = 'ctx-loading__label';
    label.textContent = loadingLabel(l);
    el.appendChild(label);
    if (l.total > 1) {
      const count = document.createElement('span');
      count.className = 'ctx-loading__count';
      count.textContent = `${Math.min(l.done + 1, l.total)} of ${l.total}`;
      el.appendChild(count);
    }
    return el;
  }

  // Swap the row in place when only the progress changed — a full renderItems()
  // per stage would rebuild the list under the pointer.
  function refreshLoadingRow() {
    if (inMeetingView || !elList) return;
    const old = elList.querySelector('.ctx-loading');
    if (!_load || !_load.shown) { if (old) { old.remove(); autosize(); } return; }
    const row = loadingRow(_load);
    if (old) old.replaceWith(row); else elList.appendChild(row);
    autosize();
  }

  function startLoading(seq) {
    clearTimeout(_loadTimer);
    _load = { seq, phase: 'apps', total: 1, done: 0, pending: [], shown: false };
    _loadTimer = setTimeout(() => {
      if (_load && _load.seq === seq) { _load.shown = true; refreshLoadingRow(); }
    }, LOADING_SHOW_MS);
  }

  function updateLoading(seq, patch) {
    if (!_load || _load.seq !== seq) return;
    Object.assign(_load, patch);
    if (_load.shown) refreshLoadingRow();
  }

  function endLoading(seq) {
    if (!_load || _load.seq !== seq) return;
    clearTimeout(_loadTimer);
    _load = null;
    refreshLoadingRow();
  }

  // ── Render app/tab list ─────────────────────────────────────────────────────
  // Running apps off in a company's app: one row says so, with Turn on when
  // the person may; Upload File and Meeting Notes stay below it.
  function appsOffRow() {
    const row = document.createElement('div');
    row.className = 'ctx-apps-off';
    const locked = !!(policy.runningApps && policy.runningApps.locked);
    const text = document.createElement('span');
    text.className = 'ctx-apps-off__text';
    if (locked) text.innerHTML = LOCK_SVG;
    text.append(document.createTextNode(locked ? 'Open apps and tabs are turned off by your admin' : 'Open apps and tabs are turned off'));
    row.appendChild(text);
    if (!locked) {
      const on = document.createElement('button');
      on.type = 'button';
      on.className = 'ctx-apps-off__on';
      on.textContent = 'Turn on';
      on.addEventListener('click', async (e) => {
        e.stopPropagation();
        on.disabled = true;
        let r = null;
        try { r = await API.companyPolicySetMine('runningApps', true); } catch {}
        if (r && r.ok) { policy = { ...policy, runningApps: { on: true, locked: false } }; loadData(); }
        else on.disabled = false;
      });
      row.appendChild(on);
    }
    return row;
  }

  function renderItems() {
    if (inMeetingView) return;
    if (appsOff()) {
      elTabs.style.display = 'none';
      elList.replaceChildren(appsOffRow());
      _favWaiting.clear();
      _rowsByIconPath.clear();
      autosize();
      return;
    }
    elTabs.style.display = '';
    elList.innerHTML = '';
    _favWaiting.clear();
    _rowsByIconPath.clear();

    // Displays appear in the "all" tab, after apps/tabs (always shown — no polling).
    const raw = (currentTab === 'all') ? [...regularApps, ...browserTabs, ...displays] : browserTabs;
    const items = [...raw].sort((a, b) => (isSel(a.id) ? 0 : 1) - (isSel(b.id) ? 0 : 1));

    if (!items.length) {
      if (loadingDone && !_load) {
        const empty = document.createElement('div');
        empty.className = 'picker-loading';
        empty.textContent = currentTab === 'browser' ? 'No open browser tabs' : 'No open apps';
        elList.appendChild(empty);
      } else {
        showSkeleton();
        if (_load && _load.shown) elList.appendChild(loadingRow(_load));
      }
      autosize();
      return;
    }

    for (const item of items) {
      if (item.isAccessRow) { elList.appendChild(accessRow(item)); continue; }
      const el = document.createElement('div');
      el.className = 'ctx-item';

      const iconWrap = document.createElement('div');
      iconWrap.className = 'ctx-item__icon';
      if (item.isDisplay) {
        iconWrap.classList.add('ctx-item__icon--glyph');
        iconWrap.innerHTML = MONITOR_SVG;
      } else {
        // A tab whose site icon already landed (this open or an earlier one)
        // wears it from the first paint; one still waiting wears its browser's
        // icon until it does — see "Tab favicons" above.
        const host = tabHost(item);
        if (host && !item.favicon && _favByHost.get(host)) setFavicon(item, _favByHost.get(host));
        paintIcon(iconWrap, item);
        if (host && !item.favicon) waitForFavicon(host, item, iconWrap);
        // An app row, so a late icon can find it (landAppIcon).
        if (!item.isBrowserTab && item.iconPath) {
          if (!_rowsByIconPath.has(item.iconPath)) _rowsByIconPath.set(item.iconPath, []);
          _rowsByIconPath.get(item.iconPath).push({ iconWrap, item });
        }
      }
      el.appendChild(iconWrap);

      // Label (+ inactive badge)
      const rawTitle = item.tabTitle || item.displayName || item.name || '';
      const inactive = !!item.isBrowserTab && /\bInactive tab\b/i.test(rawTitle);
      let labelText = item.displayName || item.name || '';
      if (inactive) {
        const cleaned = labelText.replace(/\s*[-–—]\s*Inactive tab\b.*$/i, '').trim();
        if (cleaned) labelText = cleaned;
      }
      const label = document.createElement('span');
      label.className = 'ctx-item__label';
      label.textContent = labelText; label.title = labelText;
      el.appendChild(label);

      if (inactive) {
        const badge = document.createElement('span');
        badge.className = 'ctx-item__badge';
        badge.textContent = 'Inactive';
        badge.title = "Suspended by the browser — its content can't be read until you open the tab";
        el.appendChild(badge);
      }

      // Radio
      const radio = document.createElement('div');
      const selected = isSel(item.id);
      radio.className = 'ctx-item__radio' + (selected ? ' is-selected' : '');
      radio.innerHTML = selected ? CHECK_SVG : '';
      el.appendChild(radio);

      el.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isSel(item.id)) {
          selectedApps = selectedApps.filter(a => a.id !== item.id);
          radio.className = 'ctx-item__radio'; radio.innerHTML = '';
        } else {
          if (selectedApps.length >= CAP) {
            el.classList.remove('ctx-item--cap'); void el.offsetWidth; el.classList.add('ctx-item--cap');
            return;
          }
          if (!item.displayName) item.displayName = item.name || rawTitle || '';
          selectedApps.unshift(item);
          radio.className = 'ctx-item__radio is-selected'; radio.innerHTML = CHECK_SVG;
        }
        report();
      });

      elList.appendChild(el);
    }
    if (_load && _load.shown) elList.appendChild(loadingRow(_load));
    autosize();
  }

  // "Show your Safari tabs  [Allow]" — a browser QuickMind may not read yet.
  // Allow raises macOS's own prompt, or opens Privacy & Security → Automation
  // when it was refused (macOS never asks twice); then the tabs load in place.
  function accessRow(item) {
    const el = document.createElement('div');
    el.className = 'ctx-item ctx-item--access';
    const iconWrap = document.createElement('div');
    iconWrap.className = 'ctx-item__icon';
    if (item.browserIcon) { const img = document.createElement('img'); img.src = item.browserIcon; iconWrap.appendChild(img); }
    else { iconWrap.classList.add('ctx-item__icon--letter'); iconWrap.textContent = item.appName.charAt(0).toUpperCase(); }
    const label = document.createElement('span');
    label.className = 'ctx-item__label';
    label.textContent = item.displayName; label.title = item.displayName;
    const btn = document.createElement('button');
    btn.className = 'ctx-item__allow';
    btn.textContent = item.access === 'denied' ? 'Open Settings' : 'Allow';
    const allow = async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true; btn.textContent = 'Waiting…';
      try { await API.allowBrowserTabs(item.appName); } catch {}
      await loadBrowser(item.browser);
    };
    btn.addEventListener('click', allow);
    el.addEventListener('click', allow);
    el.append(iconWrap, label, btn);
    return el;
  }

  function showSkeleton() {
    elList.innerHTML = '';
    for (let i = 0; i < 5; i++) {
      const row = document.createElement('div');
      row.className = 'picker-skeleton-row';
      row.innerHTML = '<div class="picker-skeleton-icon"></div><div class="picker-skeleton-name"></div><div class="picker-skeleton-dot"></div>';
      elList.appendChild(row);
    }
  }

  // ── Meeting Notes sub-view ──────────────────────────────────────────────────
  function openMeetings() {
    inMeetingView = true;
    elTabs.style.display = 'none';

    // Back header
    let back = document.getElementById('ctxBack');
    if (!back) {
      back = document.createElement('div');
      back.id = 'ctxBack';
      back.className = 'ctx-tabs';
      const b = document.createElement('button');
      b.className = 'ctx-tab is-active';
      b.style.flex = 'none';
      b.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" style="vertical-align:-2px;margin-right:4px;"><polyline points="15 18 9 12 15 6"/></svg>Back';
      b.addEventListener('click', () => {
        inMeetingView = false;
        back.remove();
        elTabs.style.display = '';
        renderItems();
      });
      back.appendChild(b);
      back.appendChild(makeCloseBtn());
      root.insertBefore(back, elList);
    }

    elList.classList.remove('picker-slide-in-left'); void elList.offsetWidth; elList.classList.add('picker-slide-in-right');

    if (meetingsCache) renderMeetings(meetingsCache);
    else { elList.innerHTML = '<div class="picker-loading">Loading…</div>'; autosize(); }

    API.meetingGetList().then(d => {
      meetingsCache = d?.meetings || [];
      if (inMeetingView) renderMeetings(meetingsCache);
    }).catch(() => { if (inMeetingView && !meetingsCache) { elList.innerHTML = '<div class="picker-loading">Failed to load meetings</div>'; autosize(); } });
  }

  function renderMeetings(meetings) {
    elList.innerHTML = '';
    const sorted = [...meetings].sort((a, b) => (isMeetingSel(a.id) ? 0 : 1) - (isMeetingSel(b.id) ? 0 : 1));
    if (!sorted.length) { elList.innerHTML = '<div class="picker-loading">No meetings yet</div>'; autosize(); return; }
    for (const m of sorted) {
      const sel = isMeetingSel(m.id);
      const el = document.createElement('div');
      el.className = 'picker-item' + (sel ? ' selected' : '');
      const text = document.createElement('div');
      text.style.cssText = 'flex:1;min-width:0;';
      const title = document.createElement('div');
      title.className = 'picker-item-name';
      title.textContent = (m.app_context || 'Meeting') + (m.summary ? ' · ' + m.summary.slice(0, 40) + '…' : '');
      const date = document.createElement('div');
      date.style.cssText = 'font-size:11px;color:rgba(255,255,255,0.4);margin-top:1px;';
      const d = new Date(m.started_at);
      date.textContent = d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
      text.append(title, date);
      el.appendChild(text);
      const dot = document.createElement('span');
      dot.className = 'picker-item-dot' + (sel ? ' selected' : '');
      el.appendChild(dot);
      el.addEventListener('click', () => {
        if (isMeetingSel(m.id)) { selectedMeetings = selectedMeetings.filter(x => x.id !== m.id); el.classList.remove('selected'); dot.classList.remove('selected'); }
        else { selectedMeetings.push(m); el.classList.add('selected'); dot.classList.add('selected'); }
        report();
      });
      elList.appendChild(el);
    }
    autosize();
  }

  // ── Auto-size the window to content ─────────────────────────────────────────
  //
  // MEASURE THE LIST, NOT THE WINDOW. This asked `root.scrollHeight` — and
  // `#ctxRoot` is `height: 100vh; overflow: hidden` with `.ctx-list` scrolling
  // INSIDE it, so that number is the window's own current height. The list's
  // overflow never reaches the root, so the answer was always "however tall you
  // already are", clamped: the window could never grow to fit its content.
  //
  // What that looked like: a picker stuck at the 380px it was created with, the
  // app list clipped mid-row under its own fade mask, and Clear All squeezed
  // against it. Reported as "the context menu looks off".
  //
  // So: the chrome (tabs, clear row, footer buttons) is whatever the root is
  // NOT giving to the list, and the height we want is that chrome plus the
  // list's REAL content height. Both are measured, neither is assumed.
  let _sizeRAF = null;
  function autosize() {
    if (_sizeRAF) cancelAnimationFrame(_sizeRAF);
    _sizeRAF = requestAnimationFrame(() => {
      let want = root.scrollHeight;
      if (elList) {
        const chrome = root.scrollHeight - elList.clientHeight;
        want = chrome + elList.scrollHeight;
      }
      // MEASURE, DON'T CAP. The ceiling used to live here as a flat 520, which
      // is a number this side cannot possibly justify — it knows the content
      // and nothing about the window it sits over. Main owns the cap now
      // (contextPicker._capHeight, derived from the strip's own height); this
      // reports what the content actually wants. The generous ceiling is only
      // a sanity bound against a runaway measurement.
      const h = Math.min(2000, Math.max(160, Math.ceil(want)));
      // The bottom fade means "there is more below". Drop it when there isn't,
      // or the last row sits permanently greyed out as if disabled.
      if (elList) elList.classList.toggle('no-fade', elList.scrollHeight <= elList.clientHeight + 1);
      try { API.setHeight(h); } catch {}
    });
  }

  // ── Data load ───────────────────────────────────────────────────────────────
  function dedupeById(arr) {
    const seen = new Set(); const out = [];
    for (const a of arr) { if (a && a.id != null && !seen.has(a.id)) { seen.add(a.id); out.push(a); } }
    return out;
  }

  // A browser's tabs → picker rows.
  function tabRows(b, tabs) {
    return tabs.map(t => {
      let title = (t.title || '').replace(/\s*-\s*Memory usage\s*-\s*[\d.]+\s*MB$/i, '').replace(/·/g, '•').replace(/�/g, '•').trim();
      if (title.length <= 15 && t.url) { try { const dom = new URL(t.url).hostname.replace(/^www\./, ''); if (dom) title += ' — ' + dom; } catch {} }
      return {
        id: b.hwnd ? `${b.hwnd}|${t.title}` : `mac:browser:${b.appName || b.name}:tab:${t.title}`,
        name: b.appName || b.name, appName: b.appName || b.name, displayName: title || t.title,
        tabTitle: t.title, url: t.url || null, exePath: b.exePath, hwnd: b.hwnd || null,
        iconDataUrl: t.favicon || null, favicon: t.favicon || null,
        browserIcon: b.iconDataUrl || null,  // owning browser's icon — fallback when no favicon
        isBrowserTab: true,
      };
    });
  }

  // Which rows belong to browser `b`: by window handle on Windows, by app on
  // macOS (where there is no handle — every browser's is null).
  const ownedBy = (b) => (x) => (b.hwnd ? x.hwnd === b.hwnd : !x.hwnd && x.appName === (b.appName || b.name));

  // Load one browser's tabs into the list, replacing only ITS rows. A browser
  // that answers with none is told apart: refused or not yet allowed on macOS
  // gets a row that fixes it; otherwise it is listed as an app under All.
  async function loadBrowser(b) {
    const appName = b.appName || b.name;
    const access = async () => { try { return (API.browserTabsAccess && await API.browserTabsAccess(appName)) || 'ok'; } catch { return 'ok'; } };
    const accessRow = (state) => ({
      id: `access:${appName}`, appName, name: appName, isAccessRow: true, access: state,
      hwnd: b.hwnd || null, browser: b, browserIcon: b.iconDataUrl || null, iconDataUrl: b.iconDataUrl || null,
      displayName: state === 'denied' ? `Allow QuickMind to see ${appName} tabs` : `Show your ${appName} tabs`,
    });
    const put = (rows) => {
      browserTabs = dedupeById([...browserTabs.filter(x => !ownedBy(b)(x)), ...rows]);
      if (!inMeetingView) renderItems();
    };

    // Not allowed yet → say so NOW. The lookup below is what raises macOS's
    // prompt, and it waits on the answer; the row must not wait with it.
    const before = await access();
    if (before === 'denied' || before === 'waiting') put([accessRow(before)]);

    let tabs = [];
    try { tabs = (await API.getBrowserTabs(appName, b.hwnd, b.exePath)) || []; } catch {}
    if (tabs.length) { put(tabRows(b, tabs)); return; }

    const after = await access();
    if (after === 'denied' || after === 'waiting') { put([accessRow(after)]); return; }
    put([]);
    if (!regularApps.some(a => a.id === b.id)) { regularApps.push(b); if (!inMeetingView) renderItems(); }
  }

  async function loadData() {
    // This load's stages, for the loading row. The window is reused, so a load
    // from an earlier open may still be answering: only this one may speak.
    const seq = ++_loadSeq;
    // A company's app with running apps off: nothing to list, nothing to ask.
    try { const p = API.companyPolicyGet && await API.companyPolicyGet(); if (p) policy = p; } catch {}
    if (appsOff()) {
      regularApps = []; browserTabs = []; displays = [];
      loadingDone = true;
      if (!inMeetingView) renderItems();
      return;
    }
    startLoading(seq);

    // Connected displays — whole-monitor capture options (instant, no polling).
    try {
      const disp = (await API.getDisplays()) || [];
      displays = disp.map(d => ({
        id: `display:${d.id}`, name: d.label, displayName: d.label,
        isDisplay: true, displayId: d.id, bounds: d.bounds,
      }));
      if (!inMeetingView) renderItems();
    } catch {}

    // Phase 1: instant cached snapshot of running apps. Browser tabs are
    // rebuilt in Phase 2, per browser — and that merge only replaces the tabs
    // of browsers still open, so reset here or a browser closed since the last
    // open (this window is reused) would keep its tabs in the list.
    try {
      const allApps = (await API.getAllRunningApps()) || [];
      regularApps = dedupeById(allApps.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase())));
      browserTabs = [];
      if (!inMeetingView) renderItems();
    } catch {}

    // Phase 1b: merge recent-app icons
    try {
      const recent = (await API.getRecentApps()) || [];
      const have = new Set(regularApps.map(a => a.id));
      for (const r of recent) {
        if (PICKER_BROWSERS.has((r.appName || r.name || '').toLowerCase())) continue;
        if (!have.has(r.id)) { regularApps.push(r); have.add(r.id); }
      }
      if (!inMeetingView) renderItems();
    } catch {}

    // Phase 2: full open-apps + per-browser tabs
    try {
      const open = (await API.getOpenApps()) || [];
      const browsers = open.filter(a => PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase()));
      regularApps = dedupeById(open.filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase())));
      // Open apps are in: one stage done, one per browser to go.
      const pending = browsers.map((b) => b.appName || b.name);
      updateLoading(seq, { phase: 'tabs', done: 1, total: 1 + browsers.length, pending: pending.slice() });
      if (!inMeetingView) renderItems();

      // EVERY BROWSER, AT ONCE, EACH SHOWN AS IT ANSWERS. They used to load one
      // after another, and each browser's tabs REPLACED the list's tabs from
      // browsers with the same hwnd — on macOS every browser's hwnd is null, so
      // Chrome's tabs wiped Safari's and only the last browser survived.
      await Promise.all(browsers.map((b) => loadBrowser(b).finally(() => {
        const at = pending.indexOf(b.appName || b.name);
        if (at >= 0) pending.splice(at, 1);
        updateLoading(seq, { done: 1 + browsers.length - pending.length, pending: pending.slice() });
      })));
    } catch {}

    loadingDone = true;
    endLoading(seq);
    if (!inMeetingView) renderItems();
  }

  // ── Init ────────────────────────────────────────────────────────────────────
  API.onInit((payload) => {
    selectedApps = Array.isArray(payload?.selectedApps) ? payload.selectedApps.slice() : [];
    selectedMeetings = Array.isArray(payload?.selectedMeetings) ? payload.selectedMeetings.slice() : [];

    // THIS WINDOW IS REUSED BETWEEN OPENS NOW (ipc/contextPicker.js keeps it and
    // hides it), so this handler is the only reset point there is. Anything not
    // cleared here comes back on the next open wearing the last one's state.
    //
    // currentTab is the sharp one. buildShell() rebuilds the DOM with "All"
    // marked active, but the VARIABLE would still say 'browser' — and the tab
    // handler early-returns on `if (currentTab === 'all') return`. The picker
    // would open showing All, highlight All, and quietly refuse to switch to it.
    //
    // inMeetingView would reopen the picker inside the meeting list; a fresh
    // window could never do that, so nothing downstream expects it.
    currentTab = 'all';
    inMeetingView = false;
    meetingsCache = null;
    // Icons that landed are kept (they are the point of reusing the window); a
    // site that had none last time gets asked again, once per open.
    for (const [host, icon] of _favByHost) if (!icon) _favByHost.delete(host);

    // AND UNDO THE CLOSE. `ctx-closing` sets opacity:0 and pointer-events:none
    // to play the fade-out. With a window that was destroyed afterwards that was
    // the end of it; with one that is reused, the class is still on the root when
    // it reopens — so the second open rendered correctly and showed nothing, an
    // invisible menu that also could not be clicked.
    //
    // Restarting the open animation is the same problem one layer down: it is
    // declared on .ctx-popover and has already run on this element, so removing a
    // class will not replay it. Drop it, force a reflow to commit the removal as
    // its own style change, then restore — the standard restart, and without it a
    // reused window would appear with no animation at all while a fresh one
    // eased in.
    try {
      const el = document.getElementById('ctxRoot');
      if (el) {
        el.classList.remove('ctx-closing');
        el.style.animation = 'none';
        void el.offsetWidth;
        el.style.animation = '';
      }
    } catch {}

    // regularApps / browserTabs / displays / loadingDone are deliberately KEPT.
    // They are caches, loadData() refreshes them immediately, and holding them
    // is what lets a reused window paint real content on its first frame instead
    // of an empty list — which is the whole point of reusing it.
    buildShell();
    loadData();
  });

  // An admin's change, or the person's own, while the picker is open.
  try {
    if (API.onCompanyPolicyChanged) API.onCompanyPolicyChanged((p) => {
      if (!p) return;
      const was = appsOff();
      policy = p;
      if (was !== appsOff()) loadData();
    });
  } catch { /* an older preload: the next open reads it */ }

  // An open app's icon that came after its row.
  try { if (API.onAppIcon) API.onAppIcon(landAppIcon); } catch { /* an older preload: rows keep their letter tiles */ }

  // Real-time updates while open
  API.onAllAppsChanged((data) => {
    const apps = (data && data.allApps) || data || [];
    regularApps = dedupeById((apps || []).filter(a => !PICKER_BROWSERS.has((a.appName || a.name || '').toLowerCase())));
    if (!inMeetingView) renderItems();
  });

  // Esc closes
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') API.dismiss(); });

  // Tell main whether the pointer is over this window. The outside-click hook
  // trusts this over global cursor math, which breaks on mixed-DPI monitors
  // (in-window clicks — e.g. scrollbar drags — were misread as outside).
  document.addEventListener('mouseenter', () => { try { API.pointerInside(true); } catch {} });
  document.addEventListener('mouseleave', () => { try { API.pointerInside(false); } catch {} });

  // Play the fade-out when main is about to destroy the window.
  try { API.onClosing(() => { document.getElementById('ctxRoot')?.classList.add('ctx-closing'); }); } catch {}
})();

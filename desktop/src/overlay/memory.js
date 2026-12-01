/* ══ MEMORY ATLAS ══ */
import { $, esc, showOk, showErr, toastName } from './utils.js';
import { qmConfirm } from './dialog.js';
import { initAtlasCanvas } from './atlas-canvas.js';

// ─── Module state ────────────────────────────────────────────────────────────
let _memories      = [];
let _searchQuery   = '';
let _open          = null;  // the reading panel: a topic's key, 'new', or null (a search shows itself)
let _editingId     = null;  // the memory being edited in the reading panel
let _selectedId    = null;
let _currentMood   = 'ink';
let _canvasCtrl    = null; // atlas-canvas controller
let _indexRendered = false; // has the List/index been built for the current data?
let _renderToken   = 0;     // cancels a chunked index render when a newer one starts

// ─── Topic config ─────────────────────────────────────────────────────────────
const TOPICS = {
  rules:   { label: 'Rules',               var: '--t-rules',   blurb: 'Standing instructions you set — QuickMind follows these everywhere' },
  product: { label: 'Product & Design',    var: '--t-product', blurb: 'How QuickMind looks, feels and behaves' },
  eng:     { label: 'Engineering',         var: '--t-eng',     blurb: 'Code, APIs, and technical architecture' },
  voice:   { label: 'Voice & Audio',       var: '--t-voice',   blurb: 'Dictation, transcription, and audio' },
  story:   { label: 'Stories & Writing',   var: '--t-story',   blurb: 'Narratives, drafts, and creative work' },
  health:  { label: 'Health & Wellness',   var: '--t-health',  blurb: 'Physical and mental well-being' },
  you:     { label: 'You',                 var: '--t-you',     blurb: 'Personal preferences and identity' },
};

// ─── §0 Data normalisation ────────────────────────────────────────────────────
function deriveTopic(category, text) {
  const t = (text || '').toLowerCase();
  if (category === 'Narrative') return 'story';
  if (category === 'Preference') return 'you';
  if (/health|sleep|exercise|mood/.test(t))                                  return 'health';
  if (/audio|voice|dictation|transcription|microphone/.test(t))              return 'voice';
  if (/writing|story|draft|blog|essay/.test(t))                              return 'story';
  if (/code|dev|api|database|deploy|engineering|technical/.test(t))          return 'eng';
  if (/quickmind|ui|design|product|feature|productivity/.test(t))            return 'product';
  return 'you';
}

// Map the user's standing rules (from settings.writingRules) into memory-shaped
// objects so they render in the map under the dedicated "Rules" topic. They're
// authored by the user, so source is "You" and they carry no graph links.
function _rulesToMemories(rules) {
  if (!Array.isArray(rules)) return [];
  return rules
    .filter(r => r && r.name && r.instructions)
    .map((r, i) => ({
      id:       'rule:' + (r.id || i),
      ruleId:   r.id || null,
      text:     String(r.instructions),
      category: String(r.name),
      topic:    'rules',
      weight:   1,
      source:   'You',
      date:     new Date(Number(r.addedAt) || Date.now()),
      related:  [],
      isRule:   true,
    }));
}

// Paint shimmer skeleton chips into the index while data loads + the (heavy)
// real render runs, so entering the list shows motion instead of a frozen blank.
function _renderSkeleton() {
  const el = $('atlasIndexInner');
  if (!el) return;
  const card = `<div class="atlas-skel-card">
      <div class="atlas-skel-line atlas-skel-line--eyebrow"></div>
      <div class="atlas-skel-line atlas-skel-line--lg"></div>
      <div class="atlas-skel-line atlas-skel-line--md"></div>
      <div class="atlas-skel-line atlas-skel-line--foot"></div>
    </div>`;
  const section = (w) => `<div class="atlas-section atlas-skel-section">
      <div class="atlas-skel-head"><div class="atlas-skel-line atlas-skel-line--title" style="width:${w}"></div></div>
      <div class="atlas-grid">${card.repeat(6)}</div>
    </div>`;
  el.innerHTML = `
    <div class="atlas-skel-line atlas-skel-line--title" style="width:240px;margin-bottom:6px"></div>
    <div class="atlas-skel-line atlas-skel-line--md" style="width:150px;margin-bottom:8px"></div>
    ${section('200px')}${section('170px')}`;
}

// ─── Loading: a grey nebula until the memories arrive ────────────────────────
// The map's own shape (one big cloud, three small) in faint dots, each pulsing
// a little after the one nearer the middle so waves run outward (28-atlas.css),
// with the topics shimmering where they will be. Only on a first load: a
// reload (after a forget) keeps the map that is already there.
function _nebulaHTML() {
  let s = 7;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  const lobes = [[300, 230, 128, 70], [178, 438, 76, 28], [416, 444, 66, 20], [470, 300, 40, 9]];
  const dots = [];
  for (const [cx, cy, rad, n] of lobes) {
    for (let i = 0; i < n; i++) {
      const a = rnd() * Math.PI * 2, d = rad * Math.pow(rnd(), 0.7);
      const x = cx + Math.cos(a) * d, y = cy + Math.sin(a) * d * 0.9;
      const wave = (Math.hypot(x - 300, y - 320) / 260) * 1.8;   // seconds: later the further out
      dots.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(1.6 + rnd() * 2.4).toFixed(1)}" style="--d:${wave.toFixed(2)}s"></circle>`);
    }
  }
  return `<div class="atlas-loading__cloud"><svg viewBox="80 100 450 420">${dots.join('')}</svg></div>
    <div class="atlas-loading__label">Gathering your memories…</div>`;
}

function _showLoading() {
  if (_memories.length) return;
  const el = $('atlasLoading');
  if (el) {
    if (!el.firstElementChild) el.innerHTML = _nebulaHTML();
    el.classList.remove('is-done');
    el.hidden = false;
  }
  const list = $('atlasLegendList');
  if (list) {
    list.innerHTML = [62, 80, 56, 70, 74, 50, 40].map(w =>
      `<div class="atlas-legend__skel"><span class="atlas-skel-line" style="width:${w}%"></span><span class="atlas-skel-line atlas-skel-line--track"></span></div>`).join('');
  }
  const sub = $('atlasHeroSub');
  if (sub) sub.innerHTML = '<span class="atlas-skel-line"></span>';
}

function _hideLoading() {
  const el = $('atlasLoading');
  if (!el || el.hidden) return;
  el.classList.add('is-done');   // fades out while the map draws in
  setTimeout(() => { if (el.classList.contains('is-done')) { el.hidden = true; el.classList.remove('is-done'); } }, 300);
}

// Resolve after a real paint (double rAF) so a skeleton or other DOM written just
// before the call is visible before the next synchronous block runs.
function _nextFrame() {
  return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}

// Single-frame yield — enough to unblock the thread between chunked appends.
function _raf() {
  return new Promise(r => requestAnimationFrame(r));
}

function normalizeMemories(memories, graphData) {
  const links = (graphData && graphData.links) ? graphData.links : [];

  // Build a related-ids map from the links array
  const relatedMap = {};
  for (const l of links) {
    const src = typeof l.source === 'object' ? l.source.id : l.source;
    const tgt = typeof l.target === 'object' ? l.target.id : l.target;
    if (src) { if (!relatedMap[src]) relatedMap[src] = []; relatedMap[src].push(tgt); }
    if (tgt) { if (!relatedMap[tgt]) relatedMap[tgt] = []; relatedMap[tgt].push(src); }
  }

  const out = [];
  for (const m of memories) {
    if (!m.id) continue;
    const text     = m.content || m.text || '';
    const category = m.category || 'Facts';
    const topic    = m.topic || deriveTopic(category, text);
    out.push({
      id:       m.id,
      text,
      category,
      topic,
      weight:   m.weight || 1,
      source:   m.source || 'Conversation',
      date:     new Date(m.created_at || m.createdAt || Date.now()),
      related:  (relatedMap[m.id] || []).filter(Boolean),
    });
  }
  return out;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function recencyStr(date) {
  const ms = Date.now() - date.getTime();
  const d  = ms / 86400000;
  if (d < 1)   return 'today';
  if (d < 7)   return Math.floor(d) + 'd ago';
  if (d < 31)  return Math.floor(d / 7) + 'w ago';
  if (d < 365) return Math.floor(d / 30) + 'mo ago';
  return Math.floor(d / 365) + 'y ago';
}

function confidenceLabel(weight) {
  if (weight >= 3) return 'Well-established';
  if (weight >= 2) return 'Forming';
  return 'New';
}

function topicColor(topicKey) {
  return `var(${(TOPICS[topicKey] || TOPICS.you).var})`;
}

// "New this week": learned in the last seven days (ringed on the map).
const FRESH_MS = 7 * 86400000;
function isFresh(m) {
  return m.date instanceof Date && !isNaN(m.date) && Date.now() - m.date.getTime() < FRESH_MS;
}

function shortDate(date) {
  if (!(date instanceof Date) || isNaN(date)) return '';
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
}

// The text, escaped, with the first place it contains `q` marked.
function highlight(text, q) {
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return esc(text);
  return esc(text.slice(0, at)) + '<mark>' + esc(text.slice(at, at + q.length)) + '</mark>' + esc(text.slice(at + q.length));
}

function visibleMemories() {
  let list = _memories;
  if (_searchQuery) {
    const q = _searchQuery.toLowerCase();
    list = list.filter(m =>
      m.text.toLowerCase().includes(q) ||
      m.category.toLowerCase().includes(q) ||
      (TOPICS[m.topic] ? TOPICS[m.topic].label.toLowerCase().includes(q) : false)
    );
  }
  return list;
}

// ─── Canvas (3D graph) ──────────────────────────────────────────────────────
function initCanvas(memories) {
  if (_canvasCtrl) { _canvasCtrl.destroy(); _canvasCtrl = null; }
  const canvas = document.getElementById('atlasCanvas');
  if (!canvas || !memories.length) return;
  _canvasCtrl = initAtlasCanvas(canvas, memories,
    // onNodeClick
    (node) => {
      if (node) {
        _selectedId = node.id;
        openDetail(node, _memories);
        _canvasCtrl.selectNode(node.id);
      } else {
        closeDetail();
        _canvasCtrl.deselectNode();
      }
    },
    // onNodeHover
    (node) => {
      const tip = document.getElementById('atlasTip');
      if (!node) { tip.style.display = 'none'; return; }
      const topicCfg = TOPICS[node.topic] || TOPICS.you;
      document.getElementById('atlasTipEyebrow').textContent = topicCfg.label;
      document.getElementById('atlasTipEyebrow').style.color = `var(${topicCfg.var})`;
      document.getElementById('atlasTipText').textContent = node.text.slice(0, 200) + (node.text.length > 200 ? '...' : '');
      // its connections are drawn on the map while it is pointed at: say how many
      const meta = document.getElementById('atlasTipMeta');
      if (meta) {
        const n = node.related.length;
        meta.textContent = [shortDate(node.date) && `Learned ${shortDate(node.date)}`, n ? `${n} connected` : 'No connections']
          .filter(Boolean).join(' · ');
      }
      tip.style.display = 'block';
    }
  );
  _canvasCtrl.setMood(_currentMood);
  _canvasCtrl.setFresh(memories.filter(isFresh).map(m => m.id));
  syncMap();
}

// ─── The map follows the page: what is lit, ringed, and given room ──────────
function _panelMode() {
  return _searchQuery ? 'search' : _open === 'new' ? 'new' : _open ? 'topic' : null;
}
// What the map lights when no legend row is pointed at.
function _mapFocus() {
  return _searchQuery ? null : _open;
}
function syncMap() {
  if (!_canvasCtrl) return;
  const found = _searchQuery ? visibleMemories().map(m => m.id) : null;
  _canvasCtrl.setFilter(found ? new Set(found) : null);
  _canvasCtrl.setMarked(found || []);
  _canvasCtrl.focusTopic(_mapFocus());
  _canvasCtrl.setPanelOpen(_panelMode() !== null && _currentView() === 'field');
}

// ─── Render: Legend ───────────────────────────────────────────────────────────
// The topics, and New this week above them. The map draws no names: pointing
// at a row lights that topic's memories where they are and dims the rest;
// clicking it opens the topic in the reading panel (clicking again closes it).
function renderLegend() {
  const el = $('atlasLegendList');
  if (!el) return;

  const counts = {};
  for (const t of Object.keys(TOPICS)) counts[t] = 0;
  for (const m of _memories) if (counts[m.topic] !== undefined) counts[m.topic]++;
  const total = _memories.length || 1;
  const fresh = _memories.filter(isFresh).length;
  const isOpen = (key) => !_searchQuery && _open === key;
  const row = (key, inner, style = '') =>
    `<button type="button" class="atlas-legend__row${isOpen(key) ? ' is-open' : ''}" data-topic="${esc(key)}" aria-pressed="${isOpen(key)}"${style}>${inner}</button>`;

  const newRow = fresh ? row('new', `
      <span class="atlas-legend__row-top">
        <span class="atlas-legend__ring" aria-hidden="true"></span>
        <span class="atlas-legend__label">New this week</span>
        <span class="atlas-legend__count is-new">${fresh}</span>
      </span>`) + '<div class="atlas-legend__sep" aria-hidden="true"></div>' : '';

  el.innerHTML = newRow + Object.entries(TOPICS).map(([key, cfg]) => {
    const count = counts[key] || 0;
    const pct   = Math.round((count / total) * 100);
    return row(key, `
      <span class="atlas-legend__row-top">
        <span class="atlas-legend__dot" style="background: var(--tint)"></span>
        <span class="atlas-legend__label">${esc(cfg.label)}</span>
        <span class="atlas-legend__count">${count}</span>
      </span>
      <span class="atlas-legend__track" aria-hidden="true">
        <span class="atlas-legend__fill" style="display:block; width:${pct}%; background: var(--tint)"></span>
      </span>`, ` style="--tint: var(${cfg.var})"`);
  }).join('');

  // One set of listeners on the list (it is redrawn, its element is not).
  if (el._qmWired) return;
  el._qmWired = true;
  el.addEventListener('mouseover', (e) => {
    const r = e.target.closest('.atlas-legend__row');
    if (r) _canvasCtrl?.focusTopic(r.dataset.topic);
  });
  el.addEventListener('mouseleave', () => _canvasCtrl?.focusTopic(_mapFocus()));
  el.addEventListener('click', (e) => {
    const r = e.target.closest('.atlas-legend__row');
    if (r) toggleRead(r.dataset.topic);
  });
}

// ─── Reading panel: a topic, what is new, or what a search found ────────────
const _ICON = {
  close:  '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  edit:   '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
  forget: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
};

function _clearSearchField() {
  _searchQuery = '';
  const s = $('atlasSearchInput');
  if (s) s.value = '';
}

/** Open a topic ('new' for New this week) in the reading panel; again closes it. */
function toggleRead(key) {
  if (!_searchQuery && _open === key) { closeRead(); return; }
  if (_searchQuery) { _clearSearchField(); refreshIndex(visibleMemories()); }
  _open = key;
  _editingId = null;
  renderLegend();
  renderRead();
  syncMap();
}

function closeRead() {
  if (_searchQuery) { _clearSearchField(); refreshIndex(visibleMemories()); }
  _open = null;
  _editingId = null;
  _canvasCtrl?.clearHighlight();
  renderLegend();
  renderRead();
  syncMap();
}

function _readRow(m, mode, q) {
  const cfg = TOPICS[m.topic] || TOPICS.you;
  if (m.id === _editingId) {
    return `<div class="atlas-read__row is-editing" data-memory-id="${esc(m.id)}">
      <div class="atlas-read__edit">
        <label class="atlas-sr" for="atlasEditText">Edit this memory</label>
        <textarea id="atlasEditText" maxlength="2000">${esc(m.text)}</textarea>
        <div class="atlas-read__edit-row">
          <span class="atlas-read__edit-hint">Enter to save · Esc to cancel</span>
          <button type="button" class="atlas-read__cancel" data-act="cancel">Cancel</button>
          <button type="button" class="atlas-read__save" data-act="save">Save</button>
        </div>
      </div>
    </div>`;
  }
  const where = m.isRule ? 'a rule you set' : !m.source || m.source === 'Conversation' ? 'from a chat' : `from ${m.source}`;
  const meta = mode === 'topic'
    ? [shortDate(m.date) && `Learned ${shortDate(m.date)}`, where].filter(Boolean).join(' · ')
    : [cfg.label, shortDate(m.date)].filter(Boolean).join(' · ');
  return `<div class="atlas-read__row" data-memory-id="${esc(m.id)}">
    <button type="button" class="atlas-read__open" data-act="open">
      <span class="atlas-read__text">${highlight(m.text, q)}</span>
      <span class="atlas-read__meta">${mode !== 'topic' ? `<span class="atlas-read__dot" style="background:var(${cfg.var})"></span>` : ''}${esc(meta)}${mode !== 'new' && isFresh(m) ? '<span class="atlas-read__new">New</span>' : ''}</span>
    </button>
    <span class="atlas-read__acts">
      <button type="button" class="atlas-read__btn" data-act="edit" aria-label="Edit this memory" title="Edit">${_ICON.edit}</button>
      <button type="button" class="atlas-read__btn is-danger" data-act="forget" aria-label="Forget this memory" title="Forget">${_ICON.forget}</button>
    </span>
  </div>`;
}

function renderRead() {
  const panel = $('atlasRead');
  if (!panel) return;
  const mode = _panelMode();
  if (!mode || _currentView() !== 'field') { panel.hidden = true; return; }

  let list, title, count = '', sub, dot;
  if (mode === 'search') {
    list = visibleMemories();
    const topics = new Set(list.map(m => m.topic)).size;
    title = `${list.length} found for “${_searchQuery}”`;
    sub = list.length
      ? `In ${topics} topic${topics === 1 ? '' : 's'}, ringed on the map. Point at one to find it.`
      : 'Nothing QuickMind remembers mentions that.';
    dot = '<span class="atlas-legend__ring" aria-hidden="true" style="box-shadow:0 0 0 1.5px var(--atlas-accent)"></span>';
  } else if (mode === 'new') {
    list = _memories.filter(isFresh);
    title = 'New this week';
    count = String(list.length);
    sub = 'Learned in the last 7 days, ringed on the map. Fix anything wrong while it is fresh.';
    dot = '<span class="atlas-legend__ring" aria-hidden="true"></span>';
  } else {
    const cfg = TOPICS[_open] || TOPICS.you;
    list = _memories.filter(m => m.topic === _open);
    title = cfg.label;
    count = String(list.length);
    sub = 'Newest first. Point at one to find it on the map; click it to open it.';
    dot = `<span class="atlas-legend__dot" aria-hidden="true" style="background:var(${cfg.var})"></span>`;
  }
  list = list.slice().sort((a, b) => b.date - a.date);

  panel.setAttribute('aria-label', title);
  panel.innerHTML = `
    <div class="atlas-read__head">
      <div class="atlas-read__title-row">
        ${dot}
        <h2 class="atlas-read__title">${esc(title)}</h2>
        <span class="atlas-read__count">${esc(count)}</span>
        <button type="button" class="atlas-read__close" data-act="close" aria-label="Close">${_ICON.close}</button>
      </div>
      <p class="atlas-read__sub">${esc(sub)}</p>
    </div>
    <div class="atlas-read__list scrollArea">
      ${list.length
        ? list.map(m => _readRow(m, mode, mode === 'search' ? _searchQuery : '')).join('')
        : `<div class="atlas-read__empty">${mode === 'topic' ? 'Nothing here yet. QuickMind adds to a topic as you use it.' : ''}</div>`}
    </div>`;
  panel.hidden = false;

  const ta = panel.querySelector('#atlasEditText');
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  _wireRead(panel);
}

// One set of listeners on the panel (its content is redrawn, it is not).
function _wireRead(panel) {
  if (panel._qmWired) return;
  panel._qmWired = true;
  let lit = null;
  panel.addEventListener('mouseover', (e) => {
    const row = e.target.closest('.atlas-read__row');
    const id = row ? row.dataset.memoryId : null;
    if (id === lit) return;
    lit = id;
    if (id) _canvasCtrl?.highlightNode(id); else _canvasCtrl?.clearHighlight();
  });
  panel.addEventListener('mouseleave', () => { lit = null; _canvasCtrl?.clearHighlight(); });
  panel.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'close') { closeRead(); return; }
    const row = btn.closest('.atlas-read__row');
    const mem = row && _memories.find(m => m.id === row.dataset.memoryId);
    if (!mem) return;
    if (act === 'open') {
      _selectedId = mem.id;
      openDetail(mem, _memories);
      _canvasCtrl?.selectNode(mem.id);
    } else if (act === 'edit') {
      _editingId = mem.id;
      renderRead();
    } else if (act === 'cancel') {
      _editingId = null;
      renderRead();
    } else if (act === 'save') {
      await _saveEdit(mem, panel.querySelector('#atlasEditText')?.value, btn);
    } else if (act === 'forget') {
      if (!await _confirmForget(mem)) return;
      await _forgetMemory(mem);
      showOk('Memory forgotten', toastName(mem.text));
      await loadAtlas();
    }
  });
  panel.addEventListener('keydown', (e) => {
    if (e.target.id !== 'atlasEditText') return;
    if (e.key === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      _editingId = null;
      renderRead();
    } else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const mem = _memories.find(m => m.id === _editingId);
      if (mem) _saveEdit(mem, e.target.value, panel.querySelector('[data-act="save"]'));
    }
  });
}

/** Save a memory's new text: a server memory (ADR 0028), or a rule's instructions. */
async function _saveEdit(mem, raw, saveBtn) {
  const text = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!text) { showErr('A memory cannot be empty. To remove it, use Forget.'); return; }
  if (text === mem.text) { _editingId = null; renderRead(); return; }
  if (saveBtn) saveBtn.disabled = true;
  let saved = null, error = '';
  if (mem.isRule) {
    saved = await _saveRuleText(mem, text) ? text : null;
  } else {
    const r = await window.electronAPI.updateMemory(mem.id, text).catch(() => null);
    if (r && r.ok) saved = (r.memory && r.memory.content) || text;
    else error = r && r.error;
  }
  if (!saved) {
    if (saveBtn) saveBtn.disabled = false;
    showErr(error || 'The change could not be saved.');
    return;
  }
  mem.text = saved;   // the map's own copy: the canvas holds these same objects
  _editingId = null;
  renderRead();
  refreshIndex(visibleMemories());
  showOk('Memory updated', toastName(saved));
}

// Rules aren't server memories: editing one rewrites its instructions in
// settings.writingRules, as forgetting one removes it (_forgetMemory).
async function _saveRuleText(memory, text) {
  try {
    const settings = await window.electronAPI.getSettings().catch(() => ({}));
    const rules = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
    let found = false;
    const next = rules.map(r => {
      const hit = memory.ruleId ? r.id === memory.ruleId
                                : (r.name === memory.category && r.instructions === memory.text);
      if (!hit || found) return r;
      found = true;
      return { ...r, instructions: text };
    });
    if (!found) return false;
    await window.electronAPI.saveSettings({ writingRules: next });
    return true;
  } catch (e) {
    console.error('[Atlas] edit rule failed:', e);
    return false;
  }
}

// ─── Render: Index ────────────────────────────────────────────────────────────
async function renderIndex(memories, selectedId, opts = {}) {
  const el = $('atlasIndexInner');
  if (!el) return;
  const token = ++_renderToken;

  const byTopic = {};
  for (const key of Object.keys(TOPICS)) byTopic[key] = [];
  for (const m of memories) if (byTopic[m.topic]) byTopic[m.topic].push(m);

  const topicKeys  = Object.keys(TOPICS).filter(k => byTopic[k].length > 0);
  const topicCount = topicKeys.length;

  if (opts.skeleton) {
    _renderSkeleton();
    await _nextFrame();              // let the shimmer actually paint
    if (token !== _renderToken) return;
  }

  el.innerHTML = `
    <div class="atlas-index__eyebrow">The Index \u00B7 what we know</div>
    <h1 class="atlas-index__title">Everything, catalogued.</h1>
    <p class="atlas-index__sub">${memories.length} ${memories.length === 1 ? 'memory' : 'memories'} \u00B7 ${topicCount} ${topicCount === 1 ? 'topic' : 'topics'}</p>`;

  if (memories.length === 0) {
    el.insertAdjacentHTML('beforeend', `<div style="text-align:center;padding:60px 0;color:var(--atlas-text3);font-size:13px;">No memories match your current filters.</div>`);
    _indexRendered = true;
    return;
  }

  for (let i = 0; i < topicKeys.length; i++) {
    const key   = topicKeys[i];
    const cfg   = TOPICS[key];
    const items = byTopic[key];
    const num   = String(i + 1).padStart(2, '0');

    el.insertAdjacentHTML('beforeend', `
    <div class="atlas-section" style="--tint: var(${cfg.var})">
      <div class="atlas-section__head">
        <div class="atlas-section__head-row">
          <span class="atlas-section__num">${num}</span>
          <span class="atlas-section__dot" style="background: var(--tint)"></span>
          <span class="atlas-section__title">${esc(cfg.label)}</span>
          <span class="atlas-section__count">${items.length}</span>
        </div>
        <div class="atlas-section__blurb">${esc(cfg.blurb)}</div>
      </div>
      <div class="atlas-grid">
        ${items.map(m => renderCard(m, selectedId)).join('')}
      </div>
    </div>`);

    // Yield between sections so the thread breathes (skip after the last one).
    if (i < topicKeys.length - 1) {
      await _raf();
      if (token !== _renderToken) return;   // a newer render superseded this one
    }
  }
  _indexRendered = true;
  // Card clicks are handled by a single delegated listener wired in wireEvents();
  // no per-card binding here so re-renders stay cheap with large memory sets.
}

// Build the index on first open (or after data changed), with the skeleton.
function renderIndexLazy() {
  if (_indexRendered) return;
  renderIndex(visibleMemories(), _selectedId, { skeleton: true });
}

// Re-render after a data change (search/filter). Render now if the List is the
// visible view; otherwise just mark it stale so it rebuilds lazily on next open.
function refreshIndex(vis) {
  if (_currentView() === 'index') {
    renderIndex(vis, _selectedId, { skeleton: false });
  } else {
    _indexRendered = false;
  }
}

function renderCard(m, selectedId) {
  const cfg       = TOPICS[m.topic] || TOPICS.you;
  const confLabel = confidenceLabel(m.weight);
  const dots      = [1, 2, 3].map(i =>
    `<span${i <= m.weight ? ' class="on"' : ''}></span>`
  ).join('');
  const sel = m.id === selectedId ? ' is-selected' : '';

  return `<div class="atlas-card${sel}" style="--tint: var(${cfg.var})" data-memory-id="${esc(m.id)}">
    <span class="atlas-card__accent"></span>
    <div class="atlas-card__eyebrow">
      <span class="atlas-card__cat-dot"></span>
      <span class="atlas-card__cat">${esc(m.category)}</span>
      <span class="atlas-card__conf-label">${esc(confLabel)}</span>
      <span class="atlas-card__dots">${dots}</span>
    </div>
    <div class="atlas-card__text">${esc(m.text)}</div>
    <div class="atlas-card__foot">
      <span class="atlas-card__source">from ${esc(m.source)}</span>
      <span>\u00B7</span>
      <span>${recencyStr(m.date)}</span>
      <span class="atlas-card__links"><svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>${m.related.length}</span>
    </div>
  </div>`;
}

// ─── Detail panel ─────────────────────────────────────────────────────────────
function openDetail(memory, allMemories) {
  _selectedId = memory.id;

  const panel = $('atlasDetail');
  if (!panel) return;

  const cfg   = TOPICS[memory.topic] || TOPICS.you;
  const tintVar = cfg.var;

  const dateStr = memory.date instanceof Date && !isNaN(memory.date)
    ? memory.date.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })
    : 'Unknown';

  const reinforceN = memory.weight * 2 + (memory.related.length > 3 ? 1 : 0);
  const reinforcedStr = reinforceN > 1
    ? `${reinforceN}\u00D7 \u00B7 ${recencyStr(memory.date)}`
    : 'Not yet reinforced';

  const connected = memory.related
    .map(id => allMemories.find(m => m.id === id))
    .filter(Boolean);

  const connHtml = connected.map(cm => {
    const ccfg = TOPICS[cm.topic] || TOPICS.you;
    return `<button class="atlas-rel" data-memory-id="${esc(cm.id)}">
      <span class="atlas-rel__dot" style="background:var(${ccfg.var})"></span>
      <span class="atlas-rel__text">${esc(cm.text.slice(0, 100))}${cm.text.length > 100 ? '\u2026' : ''}</span>
    </button>`;
  }).join('');

  const tint = `var(${tintVar})`;
  const innerHtml = `
    <div class="atlas-detail__head">
      <div class="atlas-detail__eyebrow-row">
        <span class="atlas-legend__dot" style="background:var(${tintVar})"></span>
        <span class="atlas-detail__topic">${esc(cfg.label)}</span>
        <button class="atlas-detail__close" id="atlasDetailCloseBtn"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>
      </div>
      <div class="atlas-detail__text">${esc(memory.text)}</div>
    </div>

    <div class="atlas-detail__body scrollArea">
      <div class="atlas-row"><span class="atlas-row__label">Source</span><span class="atlas-row__value">${esc(memory.source)}</span></div>
      <div class="atlas-row"><span class="atlas-row__label">First learned</span><span class="atlas-row__value">${dateStr}</span></div>
      <div class="atlas-row"><span class="atlas-row__label">Reinforced</span><span class="atlas-row__value">${esc(reinforcedStr)}</span></div>

      <div class="atlas-detail__connhead">Connected \u00B7 ${connected.length}</div>
      <div class="atlas-detail__conn">
        ${connHtml || '<div style="font-size:12px;color:var(--atlas-text3);padding:8px 0;">No connected memories.</div>'}
      </div>
    </div>

    <div class="atlas-detail__foot">
      <span class="atlas-spacer"></span>
      <button class="atlas-forget" id="atlasDetailForgetBtn">Forget this memory</button>
    </div>`;

  panel.style.setProperty('--tint', tint);
  panel.innerHTML = innerHtml;
  panel.classList.add('is-open');

  // In-page handlers (macOS / fallback; on Windows the panel is hidden and the
  // native acrylic window relays these instead — see openNativeDetail).
  panel.querySelector('#atlasDetailCloseBtn')?.addEventListener('click', closeDetail);
  panel.querySelector('#atlasDetailForgetBtn')?.addEventListener('click', async () => {
    if (!await _confirmForget(memory)) return;
    await _forgetMemory(memory);
    showOk('Memory forgotten', toastName(memory.text));
    closeDetail();
    await loadAtlas();
  });
  panel.querySelectorAll('.atlas-rel').forEach(btn => {
    btn.addEventListener('click', () => {
      const mem = allMemories.find(m => m.id === btn.dataset.memoryId);
      if (mem) openDetail(mem, allMemories);
    });
    // Hovering a connected memory highlights its node in the map.
    btn.addEventListener('mouseenter', () => _canvasCtrl?.highlightNode(btn.dataset.memoryId));
    btn.addEventListener('mouseleave', () => _canvasCtrl?.clearHighlight());
  });

  // Highlight selected card in index
  document.querySelectorAll('.atlas-card').forEach(card => {
    card.classList.toggle('is-selected', card.dataset.memoryId === memory.id);
  });

  // Windows: float the panel as a native acrylic window over its (hidden) spot.
  openNativeDetail(innerHtml, tint);
}

/** Asked before a memory is forgotten: it cannot be brought back. */
function _confirmForget(memory) {
  const text = toastName(memory && memory.text);
  return qmConfirm({
    title: 'Forget this memory?',
    body: text ? `QuickMind will no longer remember \u201c${text}\u201d.` : 'QuickMind will no longer remember this.',
    confirmText: 'Forget',
    danger: true,
  });
}

// "Forget" for both real memories and rule cards. Rules aren't server memories,
// so deleting one means removing it from settings.writingRules and re-saving —
// deleteMemory(id) would no-op on a synthetic "rule:" id.
async function _forgetMemory(memory) {
  if (memory && memory.isRule) {
    try {
      const settings = await window.electronAPI.getSettings().catch(() => ({}));
      const rules = Array.isArray(settings && settings.writingRules) ? settings.writingRules : [];
      const next = rules.filter(r =>
        memory.ruleId ? r.id !== memory.ruleId
                      : !(r.name === memory.category && r.instructions === memory.text));
      await window.electronAPI.saveSettings({ writingRules: next });
    } catch (e) { console.error('[Atlas] forget rule failed:', e); }
    return;
  }
  await window.electronAPI.deleteMemory(memory.id);
}

function closeDetail() {
  const panel = $('atlasDetail');
  if (panel) panel.classList.remove('is-open', 'native-detailed');
  if (_IS_WIN && window.electronAPI.closeMemoryDetail) { try { window.electronAPI.closeMemoryDetail(); } catch {} }
  _selectedId = null;
  if (_canvasCtrl) _canvasCtrl.deselectNode();
  document.querySelectorAll('.atlas-card.is-selected').forEach(c => c.classList.remove('is-selected'));
}

// ─── Event wiring ─────────────────────────────────────────────────────────────
function wireEvents() {
  // View toggle: Field / Index
  const toggleBtns = document.querySelectorAll('#atlasViewToggle [data-atlas-view]');
  toggleBtns.forEach(btn => {
    btn.addEventListener('click', () => applyView(btn.dataset.atlasView));
  });

  // Mood switcher
  const moodBtns = document.querySelectorAll('#atlasMoodSwitcher [data-mood]');
  moodBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      moodBtns.forEach(b => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      const root = $('atlasRoot');
      if (root) {
        root.classList.remove('mood-ink', 'mood-amber', 'mood-bone');
        root.classList.add('mood-' + btn.dataset.mood);
      }
      _currentMood = btn.dataset.mood;
      if (_canvasCtrl) _canvasCtrl.setMood(_currentMood);
    });
  });

  // Search — debounced so a full re-render doesn't fire on every keystroke.
  // With a large memory set, rebuilding the whole index per character is what
  // made typing feel laggy; coalesce rapid input into one render.
  const searchEl = $('atlasSearchInput');
  if (searchEl) {
    let _searchTimer = null;
    searchEl.addEventListener('input', () => {
      if (_searchTimer) clearTimeout(_searchTimer);
      _searchTimer = setTimeout(() => applySearch(searchEl.value), 140);
    });
  }

  // Card clicks via a single delegated listener on the index container, instead
  // of binding one listener per card on every render (which scaled with the
  // number of memories and added cost to each re-render).
  const indexInner = $('atlasIndexInner');
  if (indexInner && !indexInner._qmDelegated) {
    indexInner._qmDelegated = true;
    indexInner.addEventListener('click', (e) => {
      const card = e.target.closest('.atlas-card');
      if (!card || !indexInner.contains(card)) return;
      const mem = _memories.find(m => m.id === card.dataset.memoryId);
      if (mem) openDetail(mem, _memories);
    });
  }

  // Detail close (static button, if present outside the panel)
  const detailCloseStatic = $('atlasDetailClose');
  if (detailCloseStatic) detailCloseStatic.addEventListener('click', closeDetail);

  // Detail forget (static, if present outside panel)
  const forgetStatic = $('atlasDetailForget');
  if (forgetStatic) {
    forgetStatic.addEventListener('click', async () => {
      if (!_selectedId) return;
      const id = _selectedId;
      if (!await _confirmForget(_memories.find(m => m.id === id))) return;
      await window.electronAPI.deleteMemory(id);
      showOk('Memory forgotten');
      closeDetail();
      await loadAtlas();
    });
  }

}

// ─── Main entry ───────────────────────────────────────────────────────────────
// ─── Search / view-toggle (callable from the in-overlay dock AND the native
//     acrylic dock window via the relays at the bottom of this file) ───────────
function applyView(view) {
  const indexEl    = document.getElementById('atlasIndex');
  const canvasWrap = document.getElementById('atlasCanvasWrap');
  const hero       = document.querySelector('.atlas-hero');
  const legend     = document.querySelector('.atlas-legend');
  const hint       = document.querySelector('.atlas-hint');
  if (view === 'index') {
    if (indexEl) indexEl.classList.add('is-active');
    if (canvasWrap) canvasWrap.style.display = 'none';
    if (hero) hero.style.display = 'none';
    if (legend) legend.style.display = 'none';
    if (hint) hint.style.display = 'none';
    // List view is showing — stop the 3D render loop so it doesn't burn the main
    // thread (a big lag source with many memories on software-rendered GPUs).
    if (_canvasCtrl && _canvasCtrl.pause) _canvasCtrl.pause();
    // Build the list now (first open after entering Memory or after a data
    // change) — shows the skeleton, then fills in section-by-section.
    renderIndexLazy();
  } else {
    if (indexEl) indexEl.classList.remove('is-active');
    if (canvasWrap) canvasWrap.style.display = '';
    if (hero) hero.style.display = '';
    if (legend) legend.style.display = '';
    if (hint) hint.style.display = '';
    if (_canvasCtrl && _canvasCtrl.resume) _canvasCtrl.resume();
  }
  // Keep the (hidden) in-overlay toggle buttons in sync for fallback.
  document.querySelectorAll('#atlasViewToggle [data-atlas-view]').forEach(b =>
    b.classList.toggle('is-active', b.dataset.atlasView === view));
  // The reading panel belongs to the map: away while the List is up, back after.
  renderRead();
  syncMap();
}

// A search lists what it found in the reading panel and rings it on the map;
// clearing it goes back to the topic that was open, if one was.
function applySearch(q) {
  _searchQuery = (q || '').trim();
  _editingId = null;
  const vis = visibleMemories();
  renderLegend();
  refreshIndex(vis);
  renderRead();
  syncMap();
}

// ─── Native acrylic dock (Windows) ────────────────────────────────────────────
// On Windows the dashboard page is transparent, so an in-page CSS backdrop-filter
// can't blur the app content behind the dock (it reads as flat translucency). To
// get true frosted glass we float a dedicated WCA-acrylic window over the dock's
// spot (same approach as the mini strip / context menu) and relay its search +
// view toggle back here. The in-page dock stays in the DOM as the layout anchor
// (visibility:hidden) so we can read where the native window should sit.
const _IS_WIN = !!(window.electronAPI && window.electronAPI.platform === 'win32');
let _dockRelaysWired = false;     // IPC relays are registered once for the session
let _dockResizeHandler = null;

function _elRect(el) {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (!r.width || !r.height) return null;
  return { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
}
function _dockRect() { return _elRect(document.getElementById('atlasDock')); }

function _currentView() {
  const idx = document.getElementById('atlasIndex');
  return (idx && idx.classList.contains('is-active')) ? 'index' : 'field';
}

// Continuously keep the main process's copy of a panel's rect fresh. The 'resize'
// DOM event misses maximize/restore and the drag-to-restore gesture, which would
// otherwise leave the native window sized for the OLD window (too tall → clipped
// up off the app). Poll the live rect and push it only when it actually changes;
// when the panel is closed getRect() returns null, so this idles cheaply.
function _startRectSync(getRect, send) {
  let last = null;
  setInterval(() => {
    const r = getRect();
    if (!r) { last = null; return; }
    if (!last || r.x !== last.x || r.y !== last.y || r.width !== last.width || r.height !== last.height) {
      last = r;
      send(r);
    }
  }, 60);
}

// The dock is rendered IN-PAGE (a normal frosted-glass element — backdrop-filter
// blurs the map/cards behind it for the acrylic look, with no native window and
// therefore no DWM shadow / stacked "layers"). These remain as no-ops so the
// loadAtlas/destroyAtlas call sites stay simple, and we defensively close any
// stale native dock window from an older build.
function openNativeDock() {
  try { if (_IS_WIN && window.electronAPI.closeMemoryDock) window.electronAPI.closeMemoryDock(); } catch {}
  const dockEl = document.getElementById('atlasDock');
  if (dockEl) dockEl.classList.remove('native-docked');
}

function closeNativeDock() {
  try { if (_IS_WIN && window.electronAPI.closeMemoryDock) window.electronAPI.closeMemoryDock(); } catch {}
}

// ─── Native acrylic detail panel (Windows) ────────────────────────────────────
let _detailRelaysWired = false;
let _detailResizeHandler = null;

function _detailRect() { return _elRect(document.getElementById('atlasDetail')); }

function openNativeDetail(html, tint) {
  if (!_IS_WIN || !window.electronAPI.openMemoryDetail) return;
  const panel = document.getElementById('atlasDetail');
  if (panel) panel.classList.add('native-detailed');   // hide in-page panel, keep its box
  requestAnimationFrame(() => {
    window.electronAPI.openMemoryDetail({ rect: _detailRect(), html, tint });
  });
  if (_detailRelaysWired) return;
  _detailRelaysWired = true;
  window.electronAPI.onMemoryDetailClosed(() => closeDetail());
  window.electronAPI.onMemoryDetailForget(async () => {
    if (!_selectedId) return;
    const mem = _memories.find(m => m.id === _selectedId);
    if (mem && !await _confirmForget(mem)) return;
    if (mem) { await _forgetMemory(mem); showOk('Memory forgotten', toastName(mem.text)); }
    closeDetail();
    await loadAtlas();
  });
  window.electronAPI.onMemoryDetailOpenRelated((id) => {
    const mem = _memories.find(m => m.id === id);
    if (mem) openDetail(mem, _memories);   // re-renders into the same native window
  });
  // Hovering a connected memory in the native panel highlights its node in the map.
  window.electronAPI.onMemoryDetailHoverRelated((id) => _canvasCtrl?.highlightNode(id));
  _detailResizeHandler = () => {
    const r = _detailRect();
    if (r) window.electronAPI.repositionMemoryDetail(r);
  };
  window.addEventListener('resize', _detailResizeHandler);
  _startRectSync(_detailRect, (r) => window.electronAPI.repositionMemoryDetail(r));
}

// Memory is a Pro feature — Free users see a paywall instead of the atlas (and
// the server injects/extracts no memories for them either). We HIDE the whole
// atlas UI (hero/dock/hints) rather than overlay it, so nothing bleeds through.
// Fails OPEN: if the plan can't be read we show the atlas, not the lock.
const _MEM_FEATURES = [
  'Remembers your preferences &amp; writing style',
  'Recalls facts from past chats &amp; meetings',
  'Personalizes every answer automatically',
];
function _renderMemoryLock() {
  const root = document.getElementById('memoryView');
  if (!root) return;
  const atlas = document.getElementById('atlasRoot');
  if (atlas) atlas.style.display = 'none';   // hide the memory UI entirely
  let lock = document.getElementById('memoryLockOverlay');
  if (!lock) {
    lock = document.createElement('div');
    lock.id = 'memoryLockOverlay';
    lock.style.cssText = 'position:absolute;inset:0;z-index:200;display:flex;align-items:center;justify-content:center;background:var(--bg-base,#0b0b0d);padding:32px;';
    lock.innerHTML =
      '<div style="max-width:440px;width:100%;text-align:center;">'
        // Lock as a quiet emblem — a small key-ring outline over a faint blue wash,
        // NOT a filled/shadowed badge (which read as a clickable button).
        + '<div style="width:52px;height:52px;margin:0 auto 22px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:rgba(37,99,235,0.10);border:1px solid rgba(37,99,235,0.22);">'
          + '<svg width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="#60A5FA" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>'
        + '</div>'
        + '<div style="font-size:11px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#60A5FA;margin-bottom:10px;">Pro feature</div>'
        + '<h2 style="font-size:24px;font-weight:800;color:var(--t1);margin:0 0 12px;letter-spacing:-.02em;">Unlock Memory</h2>'
        // White at set alphas, not --t3/--t2 (#464c68, #8a90aa): this page has
        // no ground of its own, and on the glass those slates sank into the
        // wallpaper. The same values as Tasks' lock (32-tasks.css .qt-lock-*).
        + '<p style="font-size:14px;line-height:1.6;color:rgba(255,255,255,0.8);margin:0 auto 24px;max-width:390px;">QuickMind builds a private memory from your conversations and meetings, then recalls it automatically so you never repeat yourself.</p>'
        + '<div style="display:inline-flex;flex-direction:column;gap:12px;text-align:left;margin:0 auto 28px;">'
          + _MEM_FEATURES.map(f =>
              '<div style="display:flex;align-items:center;gap:11px;font-size:13px;color:rgba(255,255,255,0.9);">'
              + '<span style="flex-shrink:0;width:18px;height:18px;border-radius:50%;background:rgba(37,99,235,0.14);display:flex;align-items:center;justify-content:center;">'
              + '<svg width="11" height="11" viewBox="0 0 14 14" fill="none"><path d="M2.5 7.5L5.5 10.5L11.5 4" stroke="#60A5FA" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
              + '</span>' + f + '</div>').join('')
        + '</div>'
        + '<div>'
          + '<button id="memoryUpgradeBtn" style="appearance:none;border:none;cursor:pointer;font:inherit;font-weight:600;font-size:13px;color:#fff;padding:11px 26px;border-radius:10px;background:#2563EB;transition:background .14s ease;">Upgrade to Pro</button>'
        + '</div>'
        + '<div style="margin-top:14px;font-size:12px;color:rgba(255,255,255,0.6);">Included in Pro and Max</div>'
      + '</div>';
    root.appendChild(lock);
    const btn = lock.querySelector('#memoryUpgradeBtn');
    if (btn) {
      btn.addEventListener('mouseenter', () => { btn.style.background = '#1D4ED8'; });
      btn.addEventListener('mouseleave', () => { btn.style.background = '#2563EB'; });
      btn.addEventListener('click', () => {
        // Account → Subscription (views.js SUBVIEWS does the tab step).
        try { window._qm_switchView && window._qm_switchView('subscription'); } catch {}
      });
    }
  }
  lock.style.display = 'flex';
}
function _clearMemoryLock() {
  const lock = document.getElementById('memoryLockOverlay');
  if (lock) lock.style.display = 'none';
  const atlas = document.getElementById('atlasRoot');
  if (atlas) atlas.style.display = '';   // restore the atlas for Pro/Max
}

export async function loadAtlas() {
  // Mark the Memory view active so views.js tears it down (canvas + native dock/
  // detail windows) when you navigate away. Without this flag the teardown branch
  // never fired, leaving the native windows floating over other sections.
  window._qm_3dMapInitialized = true;
  try {
    if (!window.__qmPlan) {
      const r = await window.electronAPI.getSubscription();
      window.__qmPlan = r && (r.subscription || r);
    }
    if (window.__qmPlan && window.__qmPlan.memory === false) { _renderMemoryLock(); return; }
  } catch {}
  _clearMemoryLock();
  _showLoading();
  try {
    const [rawMemories, graphData, settings] = await Promise.all([
      window.electronAPI.getMemories(),
      window.electronAPI.getMemoryGraph().catch(() => ({ nodes: [], links: [] })),
      window.electronAPI.getSettings().catch(() => ({})),
    ]);

    // User-authored rules aren't extracted memories, but they ARE a standing
    // category the AI always follows — surface them in the map as their own
    // "Rules" area alongside the extracted topics.
    _memories = [
      ..._rulesToMemories(settings && settings.writingRules),
      ...normalizeMemories(rawMemories || [], graphData || { nodes: [], links: [] }),
    ];

    // Apply default mood
    const root = $('atlasRoot');
    if (root) {
      root.classList.remove('mood-ink', 'mood-amber', 'mood-bone');
      root.classList.add('mood-' + _currentMood);
    }

    // Update hero subtitle with real counts
    const heroSub = document.getElementById('atlasHeroSub');
    if (heroSub) {
      const n = _memories.length;
      const topicCount = new Set(_memories.map(m => m.topic)).size;
      heroSub.textContent = `${n} ${n === 1 ? 'memory' : 'memories'} across ${topicCount} ${topicCount === 1 ? 'topic' : 'topics'}`;
    }

    // A topic opened before a reload (a forget reloads) stays open if it still exists.
    if (_open === 'new' && !_memories.some(isFresh)) _open = null;
    _editingId = null;
    renderLegend();
    initCanvas(_memories);
    _hideLoading();
    renderRead();
    wireEvents();
    // The List/index builds lazily — only when that view is opened — so entering
    // Memory (which defaults to the 3D map) doesn't pay the index build cost up
    // front. Mark it unbuilt for this data set; build now only if List is active.
    _indexRendered = false;
    if (_currentView() === 'index') renderIndexLazy();

    // Tooltip follows cursor on canvas
    const canvasWrap = document.getElementById('atlasCanvasWrap');
    if (canvasWrap) {
      canvasWrap.addEventListener('mousemove', (e) => {
        const tip = document.getElementById('atlasTip');
        if (tip && tip.style.display !== 'none') {
          const r = canvasWrap.getBoundingClientRect();
          tip.style.left = Math.min(e.clientX - r.left + 14, r.width - 260) + 'px';
          tip.style.top = Math.min(e.clientY - r.top + 14, r.height - 80) + 'px';
        }
      });
    }

    // Float the native acrylic dock over the (hidden) in-page dock on Windows.
    openNativeDock();

  } catch (e) {
    console.error('[Atlas] loadAtlas error:', e);
    _hideLoading();
    const sub = $('atlasHeroSub');
    if (sub && sub.querySelector('.atlas-skel-line')) sub.textContent = 'Your memories could not be loaded. Try again in a moment.';
    const list = $('atlasLegendList');
    if (list && list.querySelector('.atlas-legend__skel')) list.innerHTML = '';
    const inner = $('atlasIndexInner');
    if (inner) inner.innerHTML = `<div class="atlas-empty" style="color:var(--red,#e05252);">Failed to load memories.</div>`;
  }
}

export function destroyAtlas() {
  window._qm_3dMapInitialized = false;
  closeNativeDock();
  if (_canvasCtrl) { _canvasCtrl.destroy(); _canvasCtrl = null; }
  _memories    = [];
  _searchQuery = '';
  _open        = null;
  _editingId   = null;
  _selectedId  = null;
  closeDetail();
  const read = $('atlasRead');
  if (read) read.hidden = true;
}

// ─── Legacy stubs (redirect to Atlas) ────────────────────────────────────────
export async function loadMemoryView() { return loadAtlas(); }
export async function loadMemoryMap()  { return loadAtlas(); }
export function  destroyMemoryMap()    { return destroyAtlas(); }
export function  showMemoryPanel()     { return loadAtlas(); }
export let _3dMapInitialized = false;

// Expose on window for views.js lazy calls
window._qm_showMemoryPanel    = showMemoryPanel;
window._qm_destroyMemoryMap   = destroyMemoryMap;
window._qm_3dMapInitialized   = false;

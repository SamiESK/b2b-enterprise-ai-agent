/* ══ SCHEDULED TASKS — the overlay (ADR 0023) ══
 *
 * Everything a user sees of a task here:
 *   · the Tasks page (sidebar, under Notes) — schedule, next run, last update,
 *     a pause switch, Change time;
 *   · a task's CHAT — the chat it was made in, with its updates woven in by
 *     time (shared/tasks.js taskThread): a header with Run now / Pause / Stop,
 *     a line above each update, and earlier updates folded to one line each.
 *     Opening the task, its notification, or its chat from History all land
 *     here, so the chat reads the same whichever way it was reached;
 *   · the card a reply shows for a task it made, changed or stopped.
 *
 * The rules (wording, dates, weaving, folding) are pure and live in
 * shared/tasks.js; this file is the DOM and the calls.
 */
import { $, showErr, showOk } from './utils.js';
import { cardButton, setCardSub } from '../shared/action-cards.js';
import { isCompanyApp } from '../shared/own-key-card.js';
import {
  TASK_ICON, describeSchedule, statusLine, taskThread, foldedUpdates, dayLabel, foldLabel,
  updateHeadline, taskForSession, taskBlocks, nextLabel, ideasFor, firstPlaceholder, filterTasks, tasksLocked, selfStopNote,
} from '../shared/tasks.js';
import { taskCard, taskFailedCard } from '../shared/task-card.js';
import { qmConfirm } from './dialog.js';

const api = () => window.electronAPI || {};

// ── The task list, cached briefly: History asks for it on every render ────
const CACHE_MS = 30 * 1000;
let _cache = null;          // { at, tasks, limit }
let _inflight = null;

export async function loadTasks({ force = false } = {}) {
  if (!force && _cache && Date.now() - _cache.at < CACHE_MS) return _cache;
  if (_inflight) return _inflight;
  _inflight = (async () => {
    try {
      const r = await api().tasksList?.({ includeStopped: true });
      if (r && r.ok && r.data) _cache = { at: Date.now(), tasks: r.data.tasks || [], limit: r.data.limit || 0 };
      return _cache || { at: 0, tasks: [], limit: 0 };
    } catch {
      return _cache || { at: 0, tasks: [], limit: 0 };
    } finally {
      _inflight = null;
    }
  })();
  return _inflight;
}

function _invalidate() { _cache = null; }
const _active = (c) => ((c && c.tasks) || []).filter((t) => !t.stopped);

/** The sidebar count: tasks that are running (paused ones count, stopped do not). */
export async function refreshTaskCount({ force = false } = {}) {
  const c = await loadTasks({ force });
  const el = $('navCountTasks');
  if (el) el.textContent = !tasksLocked(c) && _active(c).length ? String(_active(c).length) : '';
  return c;
}

// Why a run did not go ahead, in words (server: scheduledTaskRunner _gate).
const REASONS = {
  quota: "today's usage limit was reached",
  quota_unavailable: "your usage couldn't be checked",
  usage_unavailable: "your usage couldn't be checked",
  plan_limit_ai: "today's free AI requests were used up",
  fair_use_ai: "today's fair-use limit was reached",
  over_limit: 'your plan keeps fewer tasks, so it was paused',
  plan: "your plan doesn't include tasks, so it was paused",
  byok_key_required: 'switch on your AI key in Settings',
  byok_invalid_key: 'your AI key was refused',
  byok_provider_unsupported: "your AI key's provider isn't supported",
  byok_unavailable: "your AI key couldn't be read",
  run_failed: 'something went wrong; it tries again next time',
  empty: 'nothing came back; it tries again next time',
  // The safety nets: the task stopped or paused itself (selfStopNote says more).
  declined: "QuickMind won't do this task",
  failing: "it didn't work 3 times in a row, so it was paused",
};
export function reasonText(reason) {
  // In a company's app the key is the company's (ADR 0037 addendum): nothing
  // in Settings to fix, and no provider to name.
  if (String(reason || '').startsWith('byok') && isCompanyApp()) return "your company's AI key needs attention, so let your admin know";
  return REASONS[reason] || (String(reason || '').startsWith('byok') ? 'your AI key needs attention in Settings' : 'it tries again next time');
}

function _lastLine(t, now) {
  const note = selfStopNote(t);
  if (note) return { text: note, skip: true };
  if (t.last_run_at && t.last_status && t.last_status !== 'ok') {
    return { text: `${foldLabel(t.last_run_at, now)}: didn't run, ${reasonText(t.last_reason)}`, skip: true };
  }
  if (t.last_summary && t.last_run_at) return { text: `${dayLabel(t.last_run_at, now)}: ${t.last_summary}`, skip: false };
  if (t.paused) return { text: '', skip: false };
  return { text: t.running ? 'Getting its first update…' : 'No updates yet', skip: false };
}

// ── The Tasks page ─────────────────────────────────────────────────────────
const _CADENCE_LABEL = { daily: 'Every day', weekdays: 'Weekdays', weekly: 'Every week' };
const _WD = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// The page's own state: which tab, what is typed in search.
const _page = { tab: 'all', query: '' };
const _BANNER_KEY = 'qm_tasks_banner_dismissed';
const _bannerDismissed = () => { try { return localStorage.getItem(_BANNER_KEY) === '1'; } catch { return false; } };

const _IDEA_ICONS = {
  tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1.5"/>',
  news: '<path d="M4 22h16a2 2 0 0 0 2-2V4a2 2 0 0 0-2-2H8a2 2 0 0 0-2 2v16a2 2 0 0 1-2 2zm0 0a2 2 0 0 1-2-2v-9c0-1.1.9-2 2-2h2"/><path d="M18 14h-8M15 18h-5M10 6h8v4h-8z"/>',
  plane: '<path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/>',
  music: '<path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/>',
  home: '<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  case: '<rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 21V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v16"/>',
};

/** The Tasks page: counts, the list (by tab and search), the plan line, ideas. */
export async function renderTasksPage({ force = true } = {}) {
  const view = $('tasksView');
  if (!view) return;
  const c = await refreshTaskCount({ force });
  // Free: the paywall in place of the page (32-tasks.css .qt-locked).
  view.classList.toggle('qt-locked', tasksLocked(c));
  if (tasksLocked(c)) return;
  const all = _active(c);
  const now = new Date();

  const counts = { all: all.length, running: all.filter((t) => !t.paused).length, paused: all.filter((t) => t.paused).length };
  for (const [k, id] of [['all', 'qtCountAll'], ['running', 'qtCountRunning'], ['paused', 'qtCountPaused']]) {
    const el = $(id); if (el) el.textContent = String(counts[k]);
  }
  document.querySelectorAll('#qtTabs .sn-tab').forEach((b) => b.classList.toggle('active', b.dataset.qtTab === _page.tab));

  const banner = $('qtBanner');
  if (banner) banner.style.display = _bannerDismissed() ? 'none' : '';

  const list = $('qtList');
  if (list) {
    list.innerHTML = '';
    const shown = filterTasks(all, _page);
    for (const t of shown) list.appendChild(_row(t, now));
    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'qt-list-empty';
      empty.textContent = all.length
        ? (_page.query ? 'No task matches that.' : _page.tab === 'paused' ? 'No paused tasks.' : 'No running tasks.')
        : _bannerDismissed() ? 'No tasks yet. Start from an idea below, or press New task.' : '';
      if (empty.textContent) list.appendChild(empty);
    }
  }

  const foot = $('qtFoot');
  if (foot) {
    foot.textContent = all.length && c.limit ? `${counts.running} of ${c.limit} running on your plan` : '';
    foot.hidden = !foot.textContent;
  }

  const ideas = $('qtIdeas');
  if (ideas) {
    // Every idea when there is nothing yet; three after, none the user already has.
    const pick = ideasFor(all, all.length ? 3 : 6);
    ideas.innerHTML = '';
    if (pick.length) {
      const h = document.createElement('div');
      h.className = 'qt-ideas-h';
      h.innerHTML = '<h3></h3><span>Pick one and make it yours</span>';
      h.querySelector('h3').textContent = all.length ? 'More ideas' : 'Start from an idea';
      const grid = document.createElement('div');
      grid.className = 'qt-ideas';
      for (const idea of pick) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'qt-idea';
        b.dataset.idea = idea.id;
        b.innerHTML = `<span class="qt-idea-ic"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${_IDEA_ICONS[idea.icon] || ''}</svg></span><b></b><span class="qt-idea-w"></span><span class="qt-idea-d"></span>`;
        b.querySelector('b').textContent = idea.title;
        b.querySelector('.qt-idea-w').textContent = describeSchedule(idea);
        b.querySelector('.qt-idea-d').textContent = idea.blurb;
        b.addEventListener('click', () => openNewTask(idea));
        grid.appendChild(b);
      }
      ideas.append(h, grid);
    }
  }
}

// ── New task ───────────────────────────────────────────────────────────────

/** Open the New task form, empty or filled from an idea. */
export function openNewTask(idea = null) {
  const modal = $('qtModal');
  if (!modal) return;
  const prompt = $('qtPrompt'), name = $('qtName'), time = $('qtTime'), wd = $('qtWeekday'), err = $('qtModalErr');
  if (prompt) prompt.value = idea ? idea.prompt : '';
  if (name) { name.value = idea ? idea.title : ''; name.placeholder = ''; }
  if (time) time.value = idea && idea.time ? idea.time : '08:00';
  if (wd) wd.value = String(idea && idea.weekday != null ? idea.weekday : 1);
  _setCadence(idea ? idea.cadence : 'daily');
  if (err) { err.hidden = true; err.textContent = ''; }
  const save = $('qtModalSave'); if (save) { save.disabled = false; save.textContent = 'Create task'; }
  modal.style.display = 'flex';
  document.querySelector('.main')?.classList.add('qd-blurred');
  document.querySelector('.sidebar')?.classList.add('qd-blurred');
  setTimeout(() => {
    if (!prompt) return;
    prompt.focus();
    // An idea's [placeholder] is selected, so typing replaces it.
    const at = firstPlaceholder(prompt.value);
    if (at) prompt.setSelectionRange(at[0], at[1]);
  }, 50);
}

function _closeNewTask() {
  const modal = $('qtModal'); if (modal) modal.style.display = 'none';
  document.querySelector('.main')?.classList.remove('qd-blurred');
  document.querySelector('.sidebar')?.classList.remove('qd-blurred');
}

function _setCadence(cadence) {
  document.querySelectorAll('#qtCadence button').forEach((b) => {
    const on = b.dataset.cadence === cadence;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
  });
  const wrap = $('qtWeekdayWrap'); if (wrap) wrap.hidden = cadence !== 'weekly';
}

async function _createFromForm() {
  const save = $('qtModalSave'), err = $('qtModalErr');
  if (save && save.disabled) return;
  const prompt = ($('qtPrompt')?.value || '').trim();
  const showErr2 = (msg) => { if (err) { err.textContent = msg; err.hidden = false; } };
  if (prompt.length < 8) { showErr2('Say what QuickMind should look for, in a sentence or two.'); $('qtPrompt')?.focus(); return; }
  if (/\[[^\]\n]{1,40}\]/.test(prompt)) { showErr2('Fill in the part in [brackets] first.'); const p = $('qtPrompt'); const at = firstPlaceholder(p.value); p.focus(); if (at) p.setSelectionRange(at[0], at[1]); return; }
  const cadence = document.querySelector('#qtCadence button.on')?.dataset.cadence || 'daily';
  const payload = {
    prompt,
    title: ($('qtName')?.value || '').trim() || undefined,
    cadence,
    time: $('qtTime')?.value || '08:00',
    weekday: cadence === 'weekly' ? Number($('qtWeekday')?.value || 1) : undefined,
  };
  if (save) { save.disabled = true; save.textContent = 'Creating…'; }
  const r = await api().tasksCreate?.(payload);
  if (!r || !r.ok) {
    if (save) { save.disabled = false; save.textContent = 'Create task'; }
    showErr2((r && r.error) || "Couldn't create it. Check your connection and try again.");
    return;
  }
  _closeNewTask();
  showOk('Task created', 'The first update arrives in about a minute');
  _invalidate();
  renderTasksPage();
}

// The page's controls, wired once.
try {
  $('qtAddBtn')?.addEventListener('click', () => openNewTask());
  // Account → Subscription, like every Upgrade button (views.js SUBVIEWS).
  $('qtUpgradeBtn')?.addEventListener('click', () => window._qm_switchView?.('subscription'));
  $('qtBannerAddBtn')?.addEventListener('click', () => openNewTask());
  $('qtBannerClose')?.addEventListener('click', () => {
    try { localStorage.setItem(_BANNER_KEY, '1'); } catch {}
    renderTasksPage({ force: false });
  });
  document.querySelectorAll('#qtTabs .sn-tab').forEach((b) => b.addEventListener('click', () => {
    _page.tab = b.dataset.qtTab || 'all';
    renderTasksPage({ force: false });
  }));
  $('qtSearch')?.addEventListener('input', (e) => {
    _page.query = e.target.value || '';
    renderTasksPage({ force: false });
  });
  document.querySelectorAll('#qtCadence button').forEach((b) => b.addEventListener('click', () => _setCadence(b.dataset.cadence)));
  $('qtModalClose')?.addEventListener('click', _closeNewTask);
  $('qtModalCancel')?.addEventListener('click', _closeNewTask);
  $('qtModal')?.addEventListener('click', (e) => { if (e.target === $('qtModal')) _closeNewTask(); });
  $('qtModalSave')?.addEventListener('click', () => { _createFromForm().catch(() => {}); });
  $('qtModal')?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') _closeNewTask();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) _createFromForm().catch(() => {});
  });
} catch { /* no page in tests */ }

function _row(t, now) {
  const row = document.createElement('div');
  row.className = 'qt-row' + (t.paused ? ' qt-paused' : '');
  row.dataset.taskId = t.id;
  row.innerHTML =
    `<span class="qmac-tile qmac-task">${TASK_ICON}</span>` +
    '<div class="qt-main"><div class="qt-name"></div><div class="qt-when"></div><div class="qt-last"></div></div>' +
    '<button type="button" class="qt-change">Change time</button>' +
    '<button type="button" class="qt-tgl" role="switch"></button>';
  row.querySelector('.qt-name').textContent = t.title;
  row.querySelector('.qt-when').textContent = statusLine(t, now);
  const last = _lastLine(t, now);
  const lastEl = row.querySelector('.qt-last');
  lastEl.textContent = last.text;
  lastEl.classList.toggle('qt-skip', last.skip);
  if (!last.text) lastEl.remove();

  const tgl = row.querySelector('.qt-tgl');
  tgl.classList.toggle('off', !!t.paused);
  tgl.setAttribute('aria-checked', t.paused ? 'false' : 'true');
  tgl.title = t.paused ? 'Resume' : 'Pause';
  tgl.addEventListener('click', async (e) => {
    e.stopPropagation();
    tgl.disabled = true;
    const r = await api().tasksUpdate?.(t.id, { paused: !t.paused });
    tgl.disabled = false;
    if (!r || !r.ok) { showErr(t.paused ? "Couldn't resume it" : "Couldn't pause it", r && r.error); return; }
    _invalidate();
    renderTasksPage();
  });

  row.querySelector('.qt-change').addEventListener('click', (e) => {
    e.stopPropagation();
    _openEditor(row, t);
  });
  row.addEventListener('click', (e) => {
    if (e.target.closest('.qt-edit')) return;
    openTask(t.id, { from: 'tasks' });
  });
  return row;
}

/** Change when it runs: cadence, weekday (for weekly), time. In place. */
function _openEditor(row, t) {
  if (row.querySelector('.qt-edit')) return;
  const main = row.querySelector('.qt-main');
  const ed = document.createElement('div');
  ed.className = 'qt-edit';
  const cad = document.createElement('select');
  for (const [v, label] of Object.entries(_CADENCE_LABEL)) cad.add(new Option(label, v, false, v === t.cadence));
  const wd = document.createElement('select');
  _WD.forEach((d, i) => wd.add(new Option(d, String(i), false, i === (t.weekday == null ? 1 : t.weekday))));
  const time = document.createElement('input');
  time.type = 'time';
  time.value = t.local_time || '08:00';
  const save = cardButton({ label: 'Save', variant: 'pri' });
  const cancel = cardButton({ label: 'Cancel', variant: 'gh' });
  const syncWd = () => { wd.hidden = cad.value !== 'weekly'; };
  cad.addEventListener('change', syncWd);
  syncWd();
  ed.append(cad, wd, time, save, cancel);
  main.appendChild(ed);
  cancel.addEventListener('click', (e) => { e.stopPropagation(); ed.remove(); });
  save.addEventListener('click', async (e) => {
    e.stopPropagation();
    save.disabled = true;
    const patch = { cadence: cad.value, time: time.value || '08:00' };
    if (cad.value === 'weekly') patch.weekday = Number(wd.value);
    const r = await api().tasksUpdate?.(t.id, patch);
    if (!r || !r.ok) { save.disabled = false; showErr("Couldn't change it", r && r.error); return; }
    showOk('Schedule changed', r.data ? describeSchedule(r.data) : '');
    _invalidate();
    renderTasksPage();
  });
  ed.addEventListener('click', (e) => e.stopPropagation());
}

// ── A task's chat ──────────────────────────────────────────────────────────
let _openSeq = 0;           // a newer open wins over a slower older one
let _firstWatch = null;     // polling for a first update while one is shown

/**
 * Open a task: its chat with its updates. `session` is the saved chat when
 * the caller already has it (History). `from` decides which sidebar item
 * stays lit: a task opened from Tasks keeps Tasks lit; from History, Chats.
 */
export async function openTask(taskId, { session = null, from = 'tasks' } = {}) {
  const seq = ++_openSeq;
  const r = await api().tasksGet?.(taskId);
  if (seq !== _openSeq) return false;
  if (!r || !r.ok || !r.data || !r.data.task) {
    showErr("Couldn't open that task", r && r.error);
    return false;
  }
  const { task, runs } = r.data;
  if (!session && task.conversation_id) {
    try {
      const all = await api().getChatHistory();
      session = (all || []).find((s) => s && s.id === task.conversation_id) || null;
    } catch { /* the updates alone still read */ }
  }
  if (seq !== _openSeq) return false;
  const now = new Date();
  const messages = taskThread(task, runs, session ? session.messages : [], { now });
  const conversationId = task.conversation_id || (session && session.id) || null;
  window._qm_openConversation?.({ ...(session || {}), id: conversationId, messages }, { task, conversationId });
  decorateTaskChat(task, runs, { now });
  if (from !== 'history') {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.view === 'tasksView'));
  }
  if (!task.stopped) api().tasksSeen?.(taskId);
  return true;
}

/**
 * Open a saved chat from History: the task's chat when it made a task, the
 * plain chat otherwise.
 */
export async function openChatSession(session) {
  if (!session) return;
  let task = null;
  try { task = taskForSession(session, (await loadTasks()).tasks); } catch { /* plain chat */ }
  if (task) {
    const ok = await openTask(task.id, { session, from: 'history' });
    if (ok) return;
  }
  window._qm_openConversation?.(session);
}

/** The header, the line above each update, the folds, and the cards. */
export function decorateTaskChat(task, runs, { now = new Date() } = {}) {
  const list = $('chatsMessages');
  if (!list) return;
  clearInterval(_firstWatch);
  _firstWatch = null;
  list.dataset.taskId = task.id;
  list.insertBefore(_header(task, now), list.firstChild);

  const items = [...list.children].filter((el) => el.classList.contains('chat-msg'));
  const order = items.map((el) => ({ kind: el.dataset.taskRun ? 'update' : 'message', id: el.dataset.taskRun || null, el }));
  const fold = new Set(foldedUpdates(order));
  let group = null;
  for (const o of order) {
    if (o.kind === 'update' && fold.has(o.id)) {
      if (!group) {
        group = document.createElement('div');
        group.className = 'qt-fold';
        group.innerHTML = '<div class="qt-fl">EARLIER UPDATES</div>';
        o.el.before(group);
      }
      group.appendChild(_foldRow(o.el, group, now));
      o.el.hidden = true;
      continue;
    }
    group = null;
    if (o.kind === 'update') o.el.before(_dayLine(o.el.dataset.ranAt, now));
  }

  // The reply that made the task shows its card, live.
  for (const card of list.querySelectorAll('.qmac-taskcard[data-task-pending]')) {
    if (card.dataset.taskTitle === String(task.title || '').toLowerCase()) _hydrateCard(card, task, { inThread: true });
  }

  const hasUpdate = (runs || []).some((x) => x && x.status === 'ok' && x.result);
  if (!hasUpdate) list.appendChild(_waitLine(task, now, runs));
  else if (selfStopNote(task, runs)) list.appendChild(_noteLine(selfStopNote(task, runs)));
  if (!hasUpdate && !task.stopped && !task.paused && (task.running || !task.last_run_at)) _watchFirstUpdate(task.id);

  // Opened on the newest update, unless it is long: then on its line.
  requestAnimationFrame(() => {
    const updates = list.querySelectorAll('.chat-msg[data-task-run]:not([hidden])');
    const newest = updates.length ? updates[updates.length - 1] : null;
    if (newest && newest.offsetHeight > list.clientHeight * 0.8) {
      list.scrollTop = Math.max(0, newest.offsetTop - 80);
    } else {
      list.scrollTop = list.scrollHeight;
    }
  });
}

function _header(task, now) {
  const head = document.createElement('div');
  head.className = 'qt-head' + (task.stopped ? ' qt-stopped' : '');
  head.id = 'qtHead';
  head.innerHTML =
    `<span class="qmac-tile qmac-task">${TASK_ICON}</span>` +
    '<div class="qt-head-body"><div class="qt-ttl"></div><div class="qt-sub"></div></div>' +
    '<div class="qt-acts"></div>';
  head.querySelector('.qt-ttl').textContent = task.title;
  head.querySelector('.qt-sub').textContent = statusLine(task, now);
  if (task.stopped) return head;
  const acts = head.querySelector('.qt-acts');
  const run = cardButton({ label: 'Run now', variant: 'gh' });
  const pause = cardButton({ label: task.paused ? 'Resume' : 'Pause', variant: 'gh' });
  const stop = cardButton({ label: 'Stop', variant: 'gh' });
  run.disabled = !!task.paused || !!task.running;
  run.title = task.paused ? 'Resume it to run it' : 'Get a fresh update now';
  run.addEventListener('click', () => _runNow(task, head));
  pause.addEventListener('click', () => _togglePause(task, head));
  stop.addEventListener('click', () => _stop(task, head));
  acts.append(run, pause, stop);
  return head;
}

function _dayLine(iso, now) {
  const el = document.createElement('div');
  el.className = 'qt-day';
  el.textContent = dayLabel(iso, now);
  return el;
}

function _foldRow(msgEl, group, now) {
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'qt-f';
  row.innerHTML = '<b></b><span class="qt-fs"></span><span class="qt-fc">›</span>';
  row.querySelector('b').textContent = foldLabel(msgEl.dataset.ranAt, now);
  const bubble = msgEl.querySelector('.chat-msg-bubble');
  const headline = updateHeadline(msgEl.dataset.headline || (bubble ? bubble.innerText : ''));
  row.querySelector('.qt-fs').textContent = headline ? `· ${headline}` : '';
  row.addEventListener('click', () => {
    // In place: its line, then the update, where it sits in time.
    msgEl.before(_dayLine(msgEl.dataset.ranAt, now));
    msgEl.hidden = false;
    row.remove();
    if (!group.querySelector('.qt-f')) group.remove();
  });
  return row;
}

/** A closing line in a task's chat: why it stopped or paused itself. */
function _noteLine(text) {
  const el = document.createElement('div');
  el.className = 'qt-wait';
  el.textContent = text;
  return el;
}

function _waitLine(task, now, runs = []) {
  const note = selfStopNote(task, runs);
  if (note) return _noteLine(note);
  const el = document.createElement('div');
  el.className = 'qt-wait';
  if (task.stopped) {
    el.textContent = 'This task was stopped before its first update.';
  } else if (task.paused) {
    el.textContent = 'Paused. Resume it to get updates.';
  } else if (task.last_run_at && task.last_status && task.last_status !== 'ok') {
    el.textContent = `The last run didn't go ahead: ${reasonText(task.last_reason)}. Next try ${nextLabel(task.next_run_at, now) || 'soon'}.`;
  } else if (task.running || !task.last_run_at) {
    el.innerHTML = '<span class="qmac-spin"></span><span></span>';
    el.lastChild.textContent = 'Getting the first update…';
  } else {
    el.textContent = `No updates yet. The next comes ${nextLabel(task.next_run_at, now)}.`;
  }
  return el;
}

/** While a first update is on its way and its chat is open, look every 5s. */
function _watchFirstUpdate(taskId) {
  const started = Date.now();
  _firstWatch = setInterval(async () => {
    const list = $('chatsMessages');
    if (!list || list.dataset.taskId !== taskId || Date.now() - started > 3 * 60 * 1000) {
      clearInterval(_firstWatch); _firstWatch = null; return;
    }
    const r = await api().tasksGet?.(taskId);
    const t = r && r.ok && r.data && r.data.task;
    if (t && t.last_run_at && !t.running) {
      clearInterval(_firstWatch); _firstWatch = null;
      if ($('chatsMessages')?.dataset.taskId === taskId) openTask(taskId, { from: 'tasks' });
    }
  }, 5000);
}

async function _runNow(task, head) {
  const btn = head.querySelector('.qt-acts .qmac-btn');
  const sub = head.querySelector('.qt-sub');
  const list = $('chatsMessages');
  if (btn) { btn.disabled = true; btn.textContent = 'Running…'; }
  if (sub) sub.textContent = `${task.schedule || describeSchedule(task)} · running now`;
  const wait = document.createElement('div');
  wait.className = 'qt-wait';
  wait.innerHTML = '<span class="qmac-spin"></span><span>Getting a fresh update…</span>';
  if (list) { list.appendChild(wait); list.scrollTop = list.scrollHeight; }
  const r = await api().tasksRun?.(task.id);
  wait.remove();
  const done = r && r.ok && r.data && r.data.run;
  if (!r || !r.ok) {
    // Includes the daily Run now cap (429 task_run_limit), in the server's words.
    showErr("Couldn't run it", r && r.error);
  } else if (done && done.reason === 'declined') {
    showErr("QuickMind won't do this task", done.summary || 'It was stopped.');
  } else if (done && done.reason === 'failing') {
    showErr("It didn't work", 'That was 3 times in a row, so the task is paused.');
  } else if (done && done.status !== 'ok') {
    showErr("It didn't run", reasonText(done.reason));
  }
  _invalidate();
  refreshTaskCount();
  if ($('chatsMessages')?.dataset.taskId === task.id) await openTask(task.id, { from: 'tasks' });
}

async function _togglePause(task, head) {
  const r = await api().tasksUpdate?.(task.id, { paused: !task.paused });
  if (!r || !r.ok || !r.data) { showErr(task.paused ? "Couldn't resume it" : "Couldn't pause it", r && r.error); return; }
  Object.assign(task, r.data);
  head.replaceWith(_header(task, new Date()));
  _invalidate();
  refreshTaskCount();
}

async function _stop(task, head) {
  const yes = await qmConfirm({
    title: 'Stop this task?',
    body: `“${task.title}” won't run again. Its updates stay in this chat.`,
    confirmText: 'Stop task',
    danger: true,
  });
  if (!yes) return;
  const r = await api().tasksStop?.(task.id);
  if (!r || !r.ok) { showErr("Couldn't stop it", r && r.error); return; }
  Object.assign(task, { stopped: true, paused: true, next_run_at: null });
  head.replaceWith(_header(task, new Date()));
  showOk('Task stopped', task.title);
  _invalidate();
  refreshTaskCount();
}

// ── Cards in a chat ────────────────────────────────────────────────────────

/**
 * The card for a [TASK] block in a reply (live, before the server's event,
 * or reopened from History): pending until the live task is known, then
 * filled in by _hydrateCard.
 */
export function taskBlockCards(text) {
  return taskBlocks(text).map((b) => {
    const card = taskCard(b, { state: 'pending' });
    card.dataset.taskPending = '1';
    return card;
  });
}

/** Fill a pending card from the live task: its line and its buttons. */
function _hydrateCard(card, task, { inThread = false, state = null } = {}) {
  const now = new Date();
  const fresh = taskCard(task, { state: state || (task.stopped ? 'stopped' : 'pending'), now });
  card.replaceWith(fresh);
  if (task.stopped) return fresh;
  const cact = fresh.querySelector('.qmac-cact');
  if (!inThread) {
    const open = cardButton({ label: 'Open', variant: task.last_run_at ? 'pri' : 'gh' });
    open.addEventListener('click', () => openTask(task.id, { from: 'tasks' }));
    cact.appendChild(open);
  }
  if (state === 'made') {
    if (!task.last_run_at) _watchCardFirstUpdate(task);
    const stop = cardButton({ label: 'Stop', variant: 'gh' });
    stop.addEventListener('click', async () => {
      const yes = await qmConfirm({ title: 'Stop this task?', body: `“${task.title}” won't run again.`, confirmText: 'Stop task', danger: true });
      if (!yes) return;
      const r = await api().tasksStop?.(task.id);
      if (!r || !r.ok) { showErr("Couldn't stop it", r && r.error); return; }
      _invalidate();
      refreshTaskCount();
      fresh.replaceWith(taskCard({ ...task, stopped: true }, { state: 'stopped' }));
      showOk('Task stopped', task.title);
    });
    cact.appendChild(stop);
  }
  return fresh;
}

/** A card for a task just made: says so when its first update lands. */
function _watchCardFirstUpdate(task) {
  const started = Date.now();
  const iv = setInterval(async () => {
    const card = document.querySelector(`.qmac-taskcard[data-task-id="${CSS.escape(task.id)}"]`);
    if (!card || Date.now() - started > 3 * 60 * 1000) { clearInterval(iv); return; }
    const r = await api().tasksGet?.(task.id);
    const t = r && r.ok && r.data && r.data.task;
    if (!t || !t.last_run_at || t.running) return;
    clearInterval(iv);
    const ok = (r.data.runs || []).some((x) => x && x.status === 'ok');
    // QuickMind would not do it: the task is stopped, so the card says so.
    const note = selfStopNote(t, r.data.runs);
    if (note) { const fresh = _hydrateCard(card, t, { state: 'stopped' }); setCardSub(fresh, [note]); return; }
    setCardSub(card, [t.schedule || describeSchedule(t), ok ? 'First update ready' : `First run didn't go ahead: ${reasonText(t.last_reason)}`]);
    const open = card.querySelector('.qmac-cact .qmac-btn');
    if (open && ok) { open.classList.remove('qmac-gh'); open.classList.add('qmac-pri'); }
  }, 6000);
}

/** Fill the pending cards of a reopened chat once the task list is in. */
export async function hydrateReplayCards(root) {
  const pending = root ? root.querySelectorAll('.qmac-taskcard[data-task-pending]') : [];
  if (!pending.length) return;
  const { tasks } = await loadTasks();
  const sessionId = root.dataset.sessionId || '';
  for (const card of pending) {
    if (!card.isConnected) continue;
    const title = card.dataset.taskTitle || '';
    const matches = tasks.filter((t) => String(t.title || '').toLowerCase() === title);
    const t = matches.find((x) => x.conversation_id === sessionId) || matches.find((x) => !x.stopped) || matches[0];
    if (t) _hydrateCard(card, t);
  }
}

// A reply made, changed or stopped a task (overlay-chat:task-action).
try {
  api().onOverlayChatTaskAction?.(({ action, task, message } = {}) => {
    _invalidate();
    refreshTaskCount({ force: true });
    if ($('tasksView')?.classList.contains('active')) renderTasksPage();
    const list = $('chatsMessages');
    const ais = list ? list.querySelectorAll('.chat-msg-ai') : [];
    const last = ais.length ? ais[ais.length - 1] : null;
    if (!last) return;
    if (action === 'task_failed') {
      const pending = last.querySelector('.qmac-taskcard[data-task-pending]');
      const card = taskFailedCard({ message });
      if (pending) pending.replaceWith(card); else last.appendChild(card);
      return;
    }
    if (!task) return;
    const state = action === 'task_created' ? 'made' : action === 'task_stopped' ? 'stopped' : 'changed';
    const title = String(task.title || '').toLowerCase();
    const pending = [...last.querySelectorAll('.qmac-taskcard[data-task-pending]')].find((c) => c.dataset.taskTitle === title)
      || (state === 'made' ? last.querySelector('.qmac-taskcard[data-task-pending]') : null);
    if (pending) { _hydrateCard(pending, task, { state }); return; }
    const card = taskCard(task, { state });
    card.dataset.taskPending = '1';
    last.appendChild(card);
    _hydrateCard(card, task, { state });
  });
} catch { /* no bridge in tests */ }

// The pending-update poll (ipc/tasks.js) found something, or a task changed.
try {
  api().onTasksChanged?.(() => {
    _invalidate();
    refreshTaskCount({ force: true });
    if ($('tasksView')?.classList.contains('active')) renderTasksPage();
  });
} catch { /* no bridge in tests */ }

// A notification's Open: the task (or the Tasks page when there were several).
try {
  api().onOpenTask?.((taskId) => {
    if (taskId) openTask(taskId, { from: 'notification' });
    else window._qm_switchView?.('tasksView');
  });
} catch { /* no bridge in tests */ }

window._qm_loadTasks = renderTasksPage;
window._qm_openTask = openTask;
window._qm_openChatSession = openChatSession;
window._qm_hydrateTaskCards = hydrateReplayCards;

// The count is in the sidebar from the start.
setTimeout(() => { refreshTaskCount().catch(() => {}); }, 1500);

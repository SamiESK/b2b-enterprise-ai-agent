import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  describeSchedule, taskBlocks, nextLabel, nextShort, dayLabel, foldLabel, statusLine,
  taskThread, foldedUpdates, updateHeadline, taskForSession, TASK_IDEAS, firstPlaceholder, filterTasks, ideasFor, tasksLocked, selfStopNote,
} from '../../shared/tasks.js';
import { renderMarkdown } from '../../shared/markdown.js';

// ── Scheduled tasks on the desktop (ADR 0023) ───────────────────────────────
//
// A task's updates are stored per task on the server, not as messages, so the
// chat that made a task is shown with its updates WOVEN IN by time. Reopening
// that chat from History, opening the task from the Tasks page, or from its
// notification all land on the same view. These pin:
//   · the pure rules (wording, dates, weaving, folding, which chat is a task's);
//   · that every surface hides the task markers, live and on reopen;
//   · the wiring that makes a reopened chat show its task properly.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ROOT = path.resolve(D, '..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const serverRules = require_(path.join(ROOT, 'server', 'scheduledTaskRules.js'));

// Thursday Oct 8 2026, 7:00 PM local.
const NOW = new Date(2026, 9, 8, 19, 0, 0);
const at = (d, h = 8, m = 0) => new Date(2026, 9, d, h, m, 0).toISOString();

describe('the words', () => {
  it('says a schedule exactly as the server does (one wording, two places)', () => {
    const cases = [
      { cadence: 'daily', localTime: '08:00' },
      { cadence: 'weekdays', localTime: '07:30' },
      { cadence: 'weekly', localTime: '18:00', weekday: 1 },
      { cadence: 'daily', localTime: '00:15' },
      { cadence: 'weekly', localTime: '09:05', weekday: 6 },
    ];
    for (const c of cases) expect(describeSchedule(c), JSON.stringify(c)).toBe(serverRules.describeSchedule(c));
  });

  it('reads a task row (local_time) and a [TASK] block (time) alike', () => {
    expect(describeSchedule({ cadence: 'daily', local_time: '08:00' })).toBe('Every day at 8:00 AM');
    expect(describeSchedule({ cadence: 'weekly', time: '9:00', weekday: 'Monday' })).toBe('Every Monday at 9:00 AM');
  });

  it('says when the next update comes, leaving off the time the schedule already says', () => {
    const t = { cadence: 'daily', local_time: '08:00' };
    expect(nextShort({ ...t, next_run_at: at(9) }, NOW)).toBe('tomorrow');
    expect(nextShort({ ...t, next_run_at: at(12) }, NOW)).toBe('Monday');
    expect(nextShort({ ...t, next_run_at: at(8, 21) }, NOW)).toBe('today, 9:00 PM');
    // Travelling: the run lands at another time on this clock, so it is said.
    expect(nextShort({ ...t, next_run_at: at(9, 14) }, NOW)).toBe('tomorrow, 2:00 PM');
    expect(nextLabel(at(9), NOW)).toBe('tomorrow, 8:00 AM');
  });

  it('the status line: schedule, then next, paused, running or stopped', () => {
    const t = { cadence: 'daily', local_time: '08:00', next_run_at: at(9) };
    expect(statusLine(t, NOW)).toBe('Every day at 8:00 AM · next: tomorrow');
    expect(statusLine({ ...t, paused: true }, NOW)).toBe('Every day at 8:00 AM · paused');
    expect(statusLine({ ...t, running: true }, NOW)).toBe('Every day at 8:00 AM · running now');
    expect(statusLine({ ...t, stopped: true }, NOW)).toBe('Stopped');
  });

  it('dates the line above an update, and a folded one', () => {
    expect(dayLabel(at(8), NOW)).toBe('Today · 8:00 AM');
    expect(dayLabel(at(7), NOW)).toBe('Yesterday · 8:00 AM');
    expect(dayLabel(at(5), NOW)).toBe('Monday, Oct 5 · 8:00 AM');
    expect(foldLabel(at(6), NOW)).toBe('Tuesday, Oct 6');
  });

  it('a folded update shows its headline, without markdown', () => {
    expect(updateHeadline('**6 sales today, 2 new [NEW]** [1]\n\n| a | b |')).toBe('6 sales today, 2 new');
    expect(updateHeadline('| a |\n|---|\nNothing new.')).toBe('Nothing new.');
  });

  it('[NEW] in an update is a badge, never inside code or a link', () => {
    const html = renderMarkdown('**Garage sale** [NEW] at `arr[NEW]` and [NEW](https://example.com)');
    expect(html).toContain('<strong>Garage sale</strong><span class="qt-new">NEW</span>');
    expect(html).toContain('<code>arr[NEW]</code>');
    expect(html).toContain('<a href="https://example.com"');
    expect(html.match(/qt-new/g)).toHaveLength(1);
  });
});

describe('a task\'s chat: its updates woven into the chat that made it', () => {
  const task = { id: 't1', title: 'Garage sales', prompt: 'Find garage sales near me', cadence: 'daily', local_time: '08:00', created_at: at(5, 21) };
  const chat = [
    { role: 'user', content: 'every morning send me garage sales', ts: new Date(at(5, 21)).getTime() },
    { role: 'assistant', content: 'Done.\n[TASK]{"title":"Garage sales","prompt":"Find garage sales near me"}[/TASK]', ts: new Date(at(5, 21, 1)).getTime() },
    { role: 'user', content: 'which one is closest?', ts: new Date(at(7, 9)).getTime() },
    { role: 'assistant', content: 'The Chiswick Cir one.', ts: new Date(at(7, 9, 1)).getTime() },
  ];
  const runs = [
    { id: 'r3', status: 'ok', ran_at: at(8), result: 'today', sources: [{ n: 1, url: 'https://a.example' }] },
    { id: 'r1', status: 'ok', ran_at: at(6), result: 'tuesday' },
    { id: 'r2', status: 'ok', ran_at: at(7), result: 'wednesday' },
    { id: 'rx', status: 'skipped', ran_at: at(4), reason: 'quota' },
  ];

  it('each update lands where it ran, after what was said before it', () => {
    const m = taskThread(task, runs, chat, { now: NOW });
    const seen = m.filter((x) => !x.hidden).map((x) => x.taskRun ? `update:${x.content}` : `${x.role}:${x.content.split('\n')[0]}`);
    expect(seen).toEqual([
      'user:every morning send me garage sales', 'assistant:Done.',
      'update:tuesday', 'update:wednesday',
      'user:which one is closest?', 'assistant:The Chiswick Cir one.',
      'update:today',
    ]);
  });

  it('each update follows a hidden line saying what it is, so the model reads a conversation', () => {
    const m = taskThread(task, runs, chat, { now: NOW });
    const i = m.findIndex((x) => x.role === 'assistant' && x.content === 'today');
    expect(m[i - 1]).toMatchObject({ role: 'user', hidden: true });
    expect(m[i - 1].content).toBe('Scheduled update for "Garage sales", Today · 8:00 AM');
    expect(m[i]).toMatchObject({ taskRun: { taskId: 't1', runId: 'r3' }, sources: [{ n: 1, url: 'https://a.example' }] });
  });

  it('a run that did not go ahead is not an update', () => {
    expect(taskThread(task, runs, chat, { now: NOW }).some((x) => x.taskRun && x.taskRun.runId === 'rx')).toBe(false);
  });

  it('woven updates from a saved copy are dropped and woven fresh: never twice', () => {
    const once = taskThread(task, runs, chat, { now: NOW });
    const again = taskThread(task, runs, once, { now: NOW });
    expect(again.filter((x) => x.role === 'assistant' && x.taskRun)).toHaveLength(3);
    expect(again).toEqual(once);
  });

  it('without the chat (made on the phone, or a cleared cache) the task\'s own instruction leads, hidden', () => {
    const m = taskThread(task, runs.slice(0, 1), [], { now: NOW });
    expect(m[0]).toMatchObject({ role: 'user', hidden: true, content: 'Every day at 8:00 AM: Find garage sales near me' });
    expect(m.filter((x) => !x.hidden)).toHaveLength(1);
  });

  it('folds every update but the newest, except one the user asked about', () => {
    const order = [
      { kind: 'message', id: null }, { kind: 'message', id: null },
      { kind: 'update', id: 'r1' }, { kind: 'update', id: 'r2' },
      { kind: 'message', id: null }, { kind: 'message', id: null },
      { kind: 'update', id: 'r3' },
    ];
    // r2 was followed by a question about it: it stays open.
    expect(foldedUpdates(order)).toEqual(['r1']);
    expect(foldedUpdates([{ kind: 'update', id: 'a' }, { kind: 'update', id: 'b' }, { kind: 'update', id: 'c' }])).toEqual(['a', 'b']);
    expect(foldedUpdates([{ kind: 'update', id: 'only' }])).toEqual([]);
  });
});

describe('which saved chat is a task\'s', () => {
  const tasks = [
    { id: 'a', title: 'Garage sales', conversation_id: 'qm_1', stopped: true },
    { id: 'b', title: 'Garage sales', conversation_id: 'qm_2' },
    { id: 'c', title: 'AI news', conversation_id: 'qm_3' },
  ];
  it('the one made in it, by the chat\'s id', () => {
    expect(taskForSession({ id: 'qm_3', messages: [] }, tasks).id).toBe('c');
    // A stopped task's chat still opens as its chat: its updates stay.
    expect(taskForSession({ id: 'qm_1', messages: [] }, tasks).id).toBe('a');
  });
  it('a chat whose id changed on the way to the server: by the [TASK] block\'s title, a running one first', () => {
    const s = { id: 'hist_9', messages: [{ role: 'assistant', content: 'Done. [TASK]{"title":"Garage sales","prompt":"x"}[/TASK]' }] };
    expect(taskForSession(s, tasks).id).toBe('b');
  });
  it('any other chat is just a chat', () => {
    expect(taskForSession({ id: 'qm_9', messages: [{ role: 'assistant', content: 'Hi' }] }, tasks)).toBe(null);
  });
  it('a reopened reply\'s [TASK] block becomes a card, never text', () => {
    expect(taskBlocks('Done.\n[TASK]{"title":"Garage   sales","cadence":"daily","time":"08:00"}[/TASK][TASK]{broken[/TASK]'))
      .toEqual([{ title: 'Garage sales', cadence: 'daily', time: '08:00', weekday: undefined }]);
  });
});

describe('every surface hides the task markers', () => {
  it('while a reply streams, in the overlay and the strip', () => {
    for (const f of ['src/overlay/ipc-handlers.js', 'src/strip/conv-renderer.js']) {
      const s = read(f);
      expect(s, f).toContain("'TASK', '/TASK', 'TASK_STOP', '/TASK_STOP', 'TASK_UPDATE', '/TASK_UPDATE',");
      expect(s, f).toMatch(/_MARKER_OPEN_RE = .*TASK\(\?:\\\\\?_\(\?:STOP\|UPDATE\)\)\?/);
      expect(s, f).toContain('|\\/?TASK(?:_STOP|_UPDATE)?)\\]/);');
    }
  });

  it('in every stripping list, previews and plain-text results', () => {
    expect(read('src/shared/control-blocks.js')).toContain('/\\[TASK(_STOP|_UPDATE)?\\][\\s\\S]*?\\[\\/TASK\\1\\]/g,');
    expect(read('src/shared/markers.js')).toContain('DICT_ADD|TASK|TASK_STOP|TASK_UPDATE)');
    expect(read('src/overlay/utils.js')).toContain("/\\[TASK\\]([\\s\\S]*?)\\[\\/TASK\\]/g, (_, j) => ' ' + pick(j, 'title') + ' ')");
    expect(read('ipc/pill.js')).toContain(".replace(/\\[TASK(_STOP|_UPDATE)?\\][\\s\\S]*?\\[\\/TASK\\1\\]/g, '')");
    expect(read('ipc/conversations.js')).toContain(".replace(/\\[TASK(_STOP|_UPDATE)?\\][\\s\\S]*?\\[\\/TASK\\1\\]/g, '')");
  });
});

describe('a chat reopened from History shows its task properly', () => {
  const H = read('src/overlay/ipc-handlers.js');
  const T = read('src/overlay/tasks.js');

  it('History opens a chat through the task check', () => {
    expect(read('src/overlay/history.js')).toMatch(/window\._qm_openChatSession\(session\);/);
    expect(T).toMatch(/export async function openChatSession\(session\)/);
    expect(T).toMatch(/taskForSession\(session, \(await loadTasks\(\)\)\.tasks\)/);
  });

  it('the renderer draws no hidden line, tags each update, and turns [TASK] into a card', () => {
    expect(H).toContain('if (m.hidden) continue;');
    expect(H).toContain('aiDiv.dataset.taskRun = m.taskRun.runId');
    expect(H).toContain('_histTaskCards = taskBlockCards(aiText);');
    expect(H).toContain("_buildChatActionRow(() => _t, () => _u, _aTime, { regen: !m.taskRun })");
  });

  it('follow-ups continue the task\'s own chat, never whatever thread was open', () => {
    expect(H).toContain('window.electronAPI.overlayChatResume(msgs, opts.conversationId || undefined);');
    expect(H).toContain('if (opts.task && !opts.conversationId) window.electronAPI.overlayChatNew();');
    const C = read('ipc/conversations.js');
    expect(C).toMatch(/_overlayChatConvId = arg\.conversationId;/);
    expect(read('preload.js')).toContain("overlayChatResume: (msgs, conversationId) => ipcRenderer.send('overlay-chat:resume', conversationId ? { msgs, conversationId } : msgs),");
  });

  it('a new chat or another chat never keeps the task\'s view', () => {
    expect(H.match(/delete msgList\.dataset\.taskId/g).length).toBeGreaterThanOrEqual(3);
  });

  it('History puts a task\'s chat where its latest update is, and says it is a task', () => {
    const hist = read('src/overlay/history.js');
    expect(hist).toContain("const upd = t && t.last_status === 'ok' && t.last_run_at");
    expect(hist).toContain('const bucket = dateBucket(_when(s));');
    expect(hist).toContain('chats-history-task');
  });
});

describe('the rest of the wiring', () => {
  it('the sidebar has Tasks under Notes, with its count and its page', () => {
    const html = read('overlay.html');
    const notes = html.indexOf('data-view="notesView"');
    const tasks = html.indexOf('data-view="tasksView"');
    expect(tasks).toBeGreaterThan(notes);
    expect(tasks).toBeLessThan(html.indexOf('data-view="quickDotView"'));
    expect(html).toContain('id="navCountTasks"');
    expect(html).toContain('<div class="view" id="tasksView">');
    expect(read('src/overlay/views.js')).toContain("if (viewId === 'tasksView')");
    expect(read('overlay.css')).toContain("@import url('css/overlay/32-tasks.css');");
  });

  it('main registers the bridge, and the preload exposes it', () => {
    expect(read('main.js')).toContain("require('./ipc/tasks').register({ api: require(path.join(serverPath, 'apiClient')) })");
    const pre = read('preload.js');
    for (const k of ['tasksList', 'tasksGet', 'tasksUpdate', 'tasksStop', 'tasksRun', 'tasksSeen', 'onOpenTask', 'onTasksChanged', 'onOverlayChatTaskAction']) {
      expect(pre, k).toContain(`${k}:`);
    }
    expect(read('preload-strip.js')).toContain('openTask: (ref) => ipcRenderer.send("strip:open-task", ref),');
  });

  it('task writes are never queued for replay: a Run now replayed later is AI nobody waits for', () => {
    const api = readFileSync(path.join(ROOT, 'server', 'apiClient.js'), 'utf8');
    const block = api.slice(api.indexOf('// ── Scheduled tasks API'), api.indexOf('// ── Snippets API'));
    for (const fn of ['updateTask', 'stopTask', 'runTaskNow', 'markTaskSeen', 'markTaskRunDelivered']) {
      const start = block.indexOf(`async function ${fn}`);
      const body = block.slice(start, block.indexOf('\n}\n', start));
      expect(body, fn).toContain('noQueue: true');
    }
  });

  it('an update is announced once: a notification and a pill notice, then marked delivered', () => {
    const t = read('ipc/tasks.js');
    expect(t.indexOf('_notify(a);')).toBeLessThan(t.indexOf('await api.markTaskRunDelivered(r.id)'));
    expect(t).toContain("require('./pill').notify({");
    expect(t).toContain('new Notification(');
  });
});

describe('ipc/tasks.js announcement', () => {
  const Module = require_('node:module');
  const orig = Module._load;
  let tasks;
  Module._load = function (req, ...a) {
    if (req === 'electron') return { ipcMain: { handle() {}, on() {} }, Notification: { isSupported: () => false } };
    return orig.call(this, req, ...a);
  };
  try { tasks = require_(path.join(D, 'ipc', 'tasks.js')); } finally { Module._load = orig; }

  it('one update: its task and its headline', () => {
    expect(tasks.announcement([{ id: 'r1', task_id: 't1', title: 'Garage sales', summary: '6 sales, 2 new' }]))
      .toEqual({ taskId: 't1', title: 'Garage sales', body: '6 sales, 2 new', count: 1, kind: 'update' });
  });
  it('a task that stopped or paused itself says so, not "New update"', () => {
    expect(tasks.announcement([{ id: 'r1', task_id: 't1', title: 'Find Sam', status: 'skipped', reason: 'declined', summary: "I can't keep watch on a private person." }]))
      .toEqual({ taskId: 't1', title: 'Find Sam', body: "Stopped: I can't keep watch on a private person.", count: 1, kind: 'stopped' });
    expect(tasks.announcement([{ id: 'r1', task_id: 't1', title: 'Garage sales', status: 'error', reason: 'failing' }]))
      .toMatchObject({ body: "Paused: it didn't work 3 times in a row.", kind: 'paused' });
    const src = read('ipc/tasks.js');
    expect(src).toContain("${{ stopped: 'Task stopped', paused: 'Task paused' }[a.kind] || 'New update'}: ${a.title}");
  });
  it('several: one line for all of them, opening the task only when they are all one task\'s', () => {
    expect(tasks.announcement([{ id: 'a', task_id: 't1', title: 'X' }, { id: 'b', task_id: 't1', title: 'X' }]))
      .toMatchObject({ taskId: 't1', title: 'X', body: '2 new updates', count: 2 });
    expect(tasks.announcement([{ id: 'a', task_id: 't1', title: 'X' }, { id: 'b', task_id: 't2', title: 'Y' }]))
      .toMatchObject({ taskId: null, title: 'Your tasks', body: '2 new updates' });
  });
  it('nothing new: nothing said', () => {
    expect(tasks.announcement([])).toBe(null);
    expect(tasks.announcement(null)).toBe(null);
  });
});

describe('the Tasks page: like Snippets and Dictionary, with New task, ideas and a guide', () => {
  const html = read('overlay.html');
  const view = html.slice(html.indexOf('<div class="view" id="tasksView">'), html.indexOf('<!-- ══════ IMPORT CHATS / NOTES ══════ -->'));
  const T = read('src/overlay/tasks.js');

  it('the same parts as the other pages: header with New task, tabs, search, banner', () => {
    for (const part of ['class="sn-header"', 'class="sn-title qt-title">Tasks</h2>', 'id="qtAddBtn"', 'data-qt-tab="all"', 'data-qt-tab="running"', 'data-qt-tab="paused"', 'id="qtSearch"', 'class="qm-snip sn-banner qt-banner" id="qtBanner"', 'id="qtBannerAddBtn"']) {
      expect(view, part).toContain(part);
    }
  });

  it('the guide: a "?" beside the title, the steps and "Read the full guide" in the banner', async () => {
    const { GUIDE_PAGES, GUIDE_BANNERS } = await import('../help-resources.js');
    const { DOCS } = await import('../help-content.js');
    expect(GUIDE_PAGES).toContainEqual({ view: 'tasksView', sel: '.sn-title', doc: 'tasks' });
    expect(GUIDE_BANNERS).toContainEqual({ view: 'tasksView', banner: '#qtBanner', chips: '.qm-snip__chips', doc: 'tasks' });
    const g = DOCS.find((d) => d.id === 'tasks');
    expect(g.steps).toHaveLength(3);
    expect(g.good.join(' ')).toContain('Tasks come with Pro and Bring Your Own, which keep 10 running, and Max, which keeps 25. They are not part of Free.');
  });

  it('ideas to start from, each with a schedule; a [placeholder] is selected to type over', () => {
    expect(TASK_IDEAS.length).toBe(6);
    for (const i of TASK_IDEAS) {
      expect(describeSchedule(i), i.id).toMatch(/^(Every|Weekdays)/);
      expect(i.prompt.length, i.id).toBeGreaterThan(20);
    }
    const garage = TASK_IDEAS.find((i) => i.id === 'garage');
    const [a, b] = firstPlaceholder(garage.prompt);
    expect(garage.prompt.slice(a, b)).toBe('[your address]');
    expect(T).toContain('if (at) prompt.setSelectionRange(at[0], at[1]);');
  });

  it('ideas skip what the user already has a task for, by name or by topic', () => {
    expect(ideasFor([]).map((i) => i.id)).toEqual(['garage', 'ai-news', 'flights', 'concerts', 'mortgage', 'jobs']);
    // Made in chat, so not named like the idea: the topic still counts.
    const mine = [
      { title: 'Garage sales near Pine Fork Dr', prompt: 'Find yard sales within 5 miles' },
      { title: 'AI news digest', prompt: 'The day\'s top stories' },
      { title: 'Bitcoin and market headlines', prompt: 'Crypto news' },
    ];
    expect(ideasFor(mine, 3).map((i) => i.id)).toEqual(['flights', 'concerts', 'mortgage']);
    // Made from an idea and kept its name.
    expect(ideasFor([{ title: 'Mortgage rates', prompt: 'x' }]).map((i) => i.id)).not.toContain('mortgage');
    // A stopped task is gone, so its idea comes back.
    expect(ideasFor([{ title: 'Flight price watch', stopped: true }]).map((i) => i.id)).toContain('flights');
    // Words that only look alike do not count.
    expect(ideasFor([{ title: 'Jobsite safety rules', prompt: 'OSHA updates' }]).map((i) => i.id)).toContain('jobs');
    expect(T).toContain('const pick = ideasFor(all, all.length ? 3 : 6);');
  });

  it('an empty list and an empty plan line take no space (they are flex, so [hidden] alone would not hide them)', () => {
    const css = read('css/overlay/32-tasks.css');
    expect(css).toContain('.qt-list:empty{display:none;}');
    expect(css).toContain('.qt-foot[hidden]{display:none;}');
    // The day, the time and the name stand level: one height for all three.
    expect(css).toMatch(/\.qt-row2 \.sn-modal-input\{height:46px;color-scheme:dark;\}/);
  });

  it('Free: the page is locked, on the server\'s word only, with the way to upgrade', () => {
    expect(tasksLocked({ at: 1, tasks: [], limit: 0 })).toBe(true);
    // A list that never loaded is not a locked plan: the page shows as usual.
    expect(tasksLocked({ at: 0, tasks: [], limit: 0 })).toBe(false);
    expect(tasksLocked(null)).toBe(false);
    expect(tasksLocked({ at: 1, tasks: [], limit: 10 })).toBe(false);
    for (const part of ['id="qtLock"', 'Unlock Tasks', 'id="qtUpgradeBtn"', 'Included in Pro, Max and Bring Your Own']) expect(view, part).toContain(part);
    expect(T).toContain("view.classList.toggle('qt-locked', tasksLocked(c));");
    expect(T).toContain("window._qm_switchView?.('subscription')");
    // A locked plan shows no count in the sidebar, even for tasks made before.
    expect(T).toContain("!tasksLocked(c) && _active(c).length");
    const css = read('css/overlay/32-tasks.css');
    expect(css).toContain('#tasksView.qt-locked .qt-lock{display:block;}');
    expect(css).toMatch(/#tasksView\.qt-locked #qtAddBtn,#tasksView\.qt-locked \.sn-tabs-row/);
  });

  it('a task that stopped or paused itself says why, wherever it shows', () => {
    const declinedRuns = [{ id: 'r2', status: 'skipped', reason: 'declined', summary: "I can't keep watch on a private person." }, { id: 'r1', status: 'ok' }];
    expect(selfStopNote({ stopped: true, last_reason: 'declined' }, declinedRuns))
      .toBe("QuickMind won't do this task, so it was stopped. I can't keep watch on a private person.");
    expect(selfStopNote({ stopped: true, last_reason: 'declined' })).toBe("QuickMind won't do this task, so it was stopped.");
    expect(selfStopNote({ paused: true, last_reason: 'failing' })).toBe("Paused: it didn't work 3 times in a row. Resume it to try again.");
    // Resumed: the old reason stays until the next run, but nothing is paused.
    expect(selfStopNote({ paused: false, last_reason: 'failing' })).toBe('');
    // Stopped by the user, or paused by the user: nothing to explain.
    expect(selfStopNote({ stopped: true, last_reason: null })).toBe('');
    expect(selfStopNote({ paused: true, last_reason: null })).toBe('');
    // The Tasks page row, the chat (before or after updates), Run now, the chat card.
    expect(T).toContain('const note = selfStopNote(t);\n  if (note) return { text: note, skip: true };');
    expect(T).toContain('else if (selfStopNote(task, runs)) list.appendChild(_noteLine(selfStopNote(task, runs)));');
    expect(T).toContain(`showErr("QuickMind won't do this task", done.summary || 'It was stopped.');`);
    expect(T).toContain("const note = selfStopNote(t, r.data.runs);");
  });

  it('a form still holding a [placeholder] is not sent', () => {
    expect(T).toContain("showErr2('Fill in the part in [brackets] first.')");
  });

  it('tabs and search filter the list; stopped tasks never show', () => {
    const ts = [{ title: 'Garage sales' }, { title: 'AI news', paused: true }, { title: 'Old', stopped: true }, { title: 'Flights', prompt: 'to New York' }];
    expect(filterTasks(ts).map((t) => t.title)).toEqual(['Garage sales', 'AI news', 'Flights']);
    expect(filterTasks(ts, { tab: 'running' }).map((t) => t.title)).toEqual(['Garage sales', 'Flights']);
    expect(filterTasks(ts, { tab: 'paused' }).map((t) => t.title)).toEqual(['AI news']);
    expect(filterTasks(ts, { query: 'york' }).map((t) => t.title)).toEqual(['Flights']);
  });

  it('New task makes it through the bridge, on this machine\'s clock', () => {
    const modal = html.slice(html.indexOf('<div id="qtModal"'), html.indexOf('<!-- ══════ DICTIONARY MODAL ══════ -->'));
    for (const id of ['qtPrompt', 'qtCadence', 'qtWeekday', 'qtTime', 'qtName', 'qtModalSave', 'qtModalErr']) expect(modal, id).toContain(`id="${id}"`);
    expect(read('preload.js')).toContain('tasksCreate: (payload)   => ipcRenderer.invoke("tasks:create", payload),');
    const ipc = read('ipc/tasks.js');
    expect(ipc).toContain("ipcMain.handle('tasks:create'");
    expect(ipc).toMatch(/body\.timezone = Intl\.DateTimeFormat\(\)\.resolvedOptions\(\)\.timeZone/);
  });
});

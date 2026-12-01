/* ══ TASK CARD ══ (ADR 0023)
 *
 * The card a chat shows for a scheduled task the reply made, changed or
 * stopped. One builder for the overlay and the strip, from either a live task
 * (the task_* stream event, or the task list) or what a reopened chat's
 * [TASK] block said, so a chat reads the same live and from History.
 * Buttons are the caller's: append them to the card's `.qmac-cact`.
 */
import { actionCard } from './action-cards.js';
import { TASK_ICON, describeSchedule, statusLine } from './tasks.js';

/**
 * @param {object} task  a task row, or a [TASK] block ({ title, cadence, time, weekday })
 * @param {object} [o]
 * @param {'made'|'changed'|'stopped'|'pending'} [o.state]
 *        made: just set up (its first update is on its way)
 *        changed / stopped: what this reply did to it
 *        pending: from a reopened chat, before the live task is known
 * @param {string} [o.note]  replaces the second half of the line
 * @param {Date} [o.now]
 * @returns {HTMLDivElement}
 */
export function taskCard(task, { state = 'made', note = null, now = new Date() } = {}) {
  const t = task || {};
  const stopped = state === 'stopped' || !!t.stopped;
  const schedule = t.schedule || describeSchedule(t);
  let sub;
  if (note) sub = [schedule, note];
  else if (stopped) sub = ['Stopped'];
  else if (state === 'made') sub = [schedule, t.last_run_at ? 'First update ready' : 'First update on its way'];
  else if (state === 'changed') sub = [t.paused ? `${schedule} · paused` : statusLine(t, now)];
  else if (t.id) sub = [statusLine(t, now)];
  else sub = [schedule];
  const card = actionCard({
    kind: stopped ? 'gone' : 'task',
    badge: stopped ? null : state === 'changed' ? 'edit' : 'done',
    icon: TASK_ICON,
    title: t.title || 'Scheduled task',
    sub,
  });
  card.classList.add('qmac-taskcard');
  if (t.id) card.dataset.taskId = t.id;
  if (t.title) card.dataset.taskTitle = String(t.title).toLowerCase();
  return card;
}

/** What a refused task says: the server's own sentence, or a plain fallback. */
export function taskFailedCard({ message = null } = {}) {
  return actionCard({
    kind: 'gone',
    icon: TASK_ICON,
    title: 'Task not set up',
    sub: [message || "That task couldn't be set up."],
  });
}

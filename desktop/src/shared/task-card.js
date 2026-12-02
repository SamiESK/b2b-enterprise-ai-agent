import { actionCard } from './action-cards.js';
import { TASK_ICON, describeSchedule, statusLine } from './tasks.js';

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

export function taskFailedCard({ message = null } = {}) {
  return actionCard({
    kind: 'gone',
    icon: TASK_ICON,
    title: 'Task not set up',
    sub: [message || "That task couldn't be set up."],
  });
}

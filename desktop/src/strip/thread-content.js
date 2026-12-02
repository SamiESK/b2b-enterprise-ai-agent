
export const MEETING_CONTEXT_CLASS = 'conv-meeting-context';

export function threadHasContent(thread, doc = typeof document !== 'undefined' ? document : null) {
  if (thread && thread.querySelector(`.conv-exchange, .${MEETING_CONTEXT_CLASS}`)) return true;
  return !!(doc && doc.querySelector('.meeting-notes-view.show'));
}

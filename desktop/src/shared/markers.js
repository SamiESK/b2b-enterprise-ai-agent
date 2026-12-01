// Strip AI action-block markers from text before it's pasted into a target app.
// The model embeds [REMINDER]/[FILE]/[NOTE_*]/[RULE_*]/[IMAGES]/[TASK*] blocks in its
// response; those drive cards/side-effects and must NEVER land in the user's
// document. The DISPLAY path already hides them, but the PASTE path was sending
// the raw result — so a reply that also set a reminder pasted the raw
// [REMINDER]{...}[/REMINDER] JSON into the email.
//
// Normalised first (shared/control-blocks.js): an escaped marker becomes a
// plain one, and a block whose closer the model forgot gets it back, so it is
// removed as a block — the open-tail rule below would otherwise cut everything
// after it, prose included.
import { normalizeControlMarkers } from './control-blocks.js';
import { pasteTextOf } from './drafts.js';

const _ACTION_BLOCK_RE =
  /\[(FILE|REMINDER|IMAGES|NOTE_CREATE|NOTE_UPDATE|NOTE_DELETE|RULE_SUGGEST|RULE_CREATE|RULE_UPDATE|RULE_DELETE|DICT_ADD|TASK|TASK_STOP|TASK_UPDATE)\][\s\S]*?\[\/\1\]/g;
// An opened-but-unclosed block (stream cut mid-block), and any bare marker.
const _ACTION_OPEN_TAIL_RE =
  /\[\/?(?:FILE|REMINDER|IMAGES|NOTE_(?:CREATE|UPDATE|DELETE)|RULE_(?:SUGGEST|CREATE|UPDATE|DELETE)|DICT_ADD|TASK(?:_STOP|_UPDATE)?)\][\s\S]*$/;

export function stripActionMarkers(text) {
  if (typeof text !== 'string' || !text) return text;
  return normalizeControlMarkers(text)
    .replace(_ACTION_BLOCK_RE, '')
    .replace(_ACTION_OPEN_TAIL_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * What pasting an answer sends (ADR 0039): its one [DRAFT] block, never the
 * conversation around it; the whole answer when it has no draft (as before);
 * null when it offers several drafts to choose from. Control blocks never.
 */
export function pasteTextFor(answer) {
  const t = pasteTextOf(typeof answer === 'string' ? answer : '');
  return t == null ? null : stripActionMarkers(t);
}

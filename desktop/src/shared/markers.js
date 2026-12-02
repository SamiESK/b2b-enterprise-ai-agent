import { normalizeControlMarkers } from './control-blocks.js';
import { pasteTextOf } from './drafts.js';

const _ACTION_BLOCK_RE =
  /\[(FILE|REMINDER|IMAGES|NOTE_CREATE|NOTE_UPDATE|NOTE_DELETE|RULE_SUGGEST|RULE_CREATE|RULE_UPDATE|RULE_DELETE|DICT_ADD|TASK|TASK_STOP|TASK_UPDATE)\][\s\S]*?\[\/\1\]/g;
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

export function pasteTextFor(answer) {
  const t = pasteTextOf(typeof answer === 'string' ? answer : '');
  return t == null ? null : stripActionMarkers(t);
}

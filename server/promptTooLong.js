'use strict';


const TOO_LONG_RE = new RegExp([
  String.raw`maximum context length`,
  String.raw`context[_ ]length[_ ]exceeded`,
  String.raw`context[_ ]window`,
  String.raw`prompt is too long`,
  String.raw`input token count[^.]{0,60}exceeds`,
  String.raw`exceeds the maximum (?:number of )?(?:input )?tokens`,
  String.raw`too many (?:input )?tokens`,
  String.raw`request (?:entity )?too large`,
  String.raw`reduce the length of the (?:messages|input|prompt)`,
].join('|'), 'i');

const LONG_CONTEXT_MODEL_KEY = 'gemini-pro';
const MOST_A_MODEL_READS = 2500000;

function isPromptTooLong(status, body) {
  if (status === 413) return true;
  if (status !== 400) return false;
  return TOO_LONG_RE.test(String(body || ''));
}

module.exports = { isPromptTooLong, LONG_CONTEXT_MODEL_KEY, MOST_A_MODEL_READS };

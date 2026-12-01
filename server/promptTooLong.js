'use strict';

/**
 * promptTooLong — a model refused a request for being longer than it reads
 * (2026-11-08).
 *
 * With the character caps gone ("remove the character cap to stop receiving
 * the api errors and ai stream errors"), a command can be as long as the
 * person pastes. Most models QuickMind routes to read hundreds of thousands
 * of words, but not all of them read the same: a request that fits Gemini's
 * window can be over another's, and the provider answers with a 400 that
 * says so. That is a fact about the model, never about the key:
 *
 *   - on QuickMind's key, openrouterClient asks once more on the long-context
 *     model (LONG_CONTEXT_MODEL_KEY: Gemini 2.5 Pro, a million tokens);
 *   - on a person's own key or their company's (ADR 0022, ADR 0037), nothing
 *     switches model: llmKeyRules answers byok_too_long, in words.
 *
 * Each provider says it its own way; these are their wordings.
 */

const TOO_LONG_RE = new RegExp([
  String.raw`maximum context length`,                 // OpenRouter, OpenAI
  String.raw`context[_ ]length[_ ]exceeded`,           // OpenAI's code
  String.raw`context[_ ]window`,                       // "exceeds the context window"
  String.raw`prompt is too long`,                      // Anthropic
  String.raw`input token count[^.]{0,60}exceeds`,      // Gemini
  String.raw`exceeds the maximum (?:number of )?(?:input )?tokens`,
  String.raw`too many (?:input )?tokens`,
  String.raw`request (?:entity )?too large`,
  String.raw`reduce the length of the (?:messages|input|prompt)`,
].join('|'), 'i');

/** The OPENROUTER.models key the long-context retry uses. */
const LONG_CONTEXT_MODEL_KEY = 'gemini-pro';
/**
 * About as much text as that model reads: a million tokens, and data such as
 * JSON and tables run nearer 2.5 characters a token than prose's 4. Past it a
 * request fails on every model, so what a request gathers by itself (its
 * lookups, a long file's material) is held to it, with a word, and still
 * answered. Nothing else bounds them ("remove those limits", 2026-11-09).
 */
const MOST_A_MODEL_READS = 2500000;

/** Did the provider refuse the request for its length? */
function isPromptTooLong(status, body) {
  if (status === 413) return true;
  if (status !== 400) return false;
  return TOO_LONG_RE.test(String(body || ''));
}

module.exports = { isPromptTooLong, LONG_CONTEXT_MODEL_KEY, MOST_A_MODEL_READS };

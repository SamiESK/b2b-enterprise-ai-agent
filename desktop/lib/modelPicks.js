'use strict';

/**
 * modelPicks.js — the AI model choices, as the desktop stores them.
 *
 * The server's list is the source (server/config.js MODEL_PICKS and
 * RETIRED_PICKS; server/__tests__/model-picks.test.js holds this copy, the
 * Settings cards and the strip's dropdown equal to it). Each id names a
 * choice, never a version ("gpt", not "gpt-5"), so a newer model is a server
 * change and nobody's stored setting goes stale.
 *
 * Settings saved by an earlier version, or synced from a computer that still
 * runs one, can hold a choice no longer offered ("gpt-5", "llama-4"). Read
 * through currentPick it is today's choice, so both pickers show it selected
 * and the strip's dropdown never shows blank. The server reads it the same
 * way (config.js modelPick), so a request from an app that was never updated
 * still lands on the right model.
 */

const MODEL_PICKS = Object.freeze(['auto', 'claude-opus', 'gpt', 'gemini']);

// A choice that was renamed keeps its model family; anything no longer
// offered is Auto.
const RETIRED_PICKS = Object.freeze({
  'claude-opus-4-5': 'claude-opus',
  'gpt-5': 'gpt',
  'gemini-pro': 'gemini', 'gemini-2.5-pro': 'gemini',
  'llama-4': 'auto', 'llama-4-mav': 'auto',
  'claude-sonnet': 'auto', 'claude-haiku': 'auto',
  'gpt-5-mini': 'auto', 'gpt-4o': 'auto', 'gpt-4o-mini': 'auto',
  'gemini-flash': 'auto',
});

/** Today's choice for a stored or synced pick: one of MODEL_PICKS. */
function currentPick(raw) {
  const id = String(raw || 'auto');
  if (MODEL_PICKS.includes(id)) return id;
  return RETIRED_PICKS[id] || 'auto';
}

module.exports = { MODEL_PICKS, RETIRED_PICKS, currentPick };

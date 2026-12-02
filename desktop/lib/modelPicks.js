'use strict';


const MODEL_PICKS = Object.freeze(['auto', 'claude-opus', 'gpt', 'gemini']);

const RETIRED_PICKS = Object.freeze({
  'claude-opus-4-5': 'claude-opus',
  'gpt-5': 'gpt',
  'gemini-pro': 'gemini', 'gemini-2.5-pro': 'gemini',
  'llama-4': 'auto', 'llama-4-mav': 'auto',
  'claude-sonnet': 'auto', 'claude-haiku': 'auto',
  'gpt-5-mini': 'auto', 'gpt-4o': 'auto', 'gpt-4o-mini': 'auto',
  'gemini-flash': 'auto',
});

function currentPick(raw) {
  const id = String(raw || 'auto');
  if (MODEL_PICKS.includes(id)) return id;
  return RETIRED_PICKS[id] || 'auto';
}

module.exports = { MODEL_PICKS, RETIRED_PICKS, currentPick };

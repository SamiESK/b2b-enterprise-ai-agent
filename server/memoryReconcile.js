'use strict';

/**
 * memoryReconcile.js — Fact supersession logic.
 *
 * When new facts are extracted, existing facts in the same semantic
 * neighborhood may be OUTDATED by them ("my flight is at 3pm" → "my flight
 * moved to 5pm"). A small LLM call decides which old facts the new ones
 * update or contradict; those are deleted so retrieval serves current truth.
 *
 * This module contains only the pure pieces (prompt building + response
 * parsing) so they can be unit-tested. The DB candidate query and the actual
 * deletion live in memory.js.
 *
 * Design notes:
 *  - CONSERVATIVE: the prompt only marks supersession for same-subject,
 *    same-attribute updates/contradictions. Complementary or merely similar
 *    facts are kept. A parse failure or invalid id means "supersede nothing" —
 *    the system degrades to today's append-only behavior, never deletes blindly.
 *  - Candidates get short labels (C1, C2…) in-prompt; UUIDs never reach the LLM.
 */

const RECONCILE_PROMPT = `You maintain a user's fact memory. Given NEW facts and nearby OLD facts, decide which OLD facts are SUPERSEDED.

An OLD fact is superseded ONLY when a NEW fact describes the SAME attribute of the SAME subject with an updated or contradicting value (changed time, changed status, explicit correction, replaced choice).

NOT superseded (keep the old fact):
- Different subjects or different attributes, even if related
- Complementary details that can both be true at once
- A more or less specific version of the same true statement
- Anything you are unsure about — when in doubt, keep

Examples:
- NEW "User's flight departs at 5pm" supersedes OLD "User's flight departs at 3pm"
- NEW "User now works at Meta" supersedes OLD "User works at Google"
- NEW "User finished the migration" supersedes OLD "User is working on the migration"
- NEW "User's dog is named Rex" does NOT supersede OLD "User has a cat named Luna" (different subject)
- NEW "User lives in Austin" does NOT supersede OLD "User grew up in Chicago" (different attribute)

Respond with ONLY a JSON array. One object per NEW fact that supersedes something:
[{"new": <new fact number>, "supersedes": ["<old fact label>", ...]}]
If nothing is superseded, respond with [].`;

/**
 * Build the user-message content for the reconcile call.
 *
 * @param {Array<{index:number, fact:string, candidates:Array<{label:string, content:string}>}>} items
 * @returns {string}
 */
function buildReconcileContent(items) {
  const lines = [];
  for (const item of items) {
    lines.push(`NEW fact ${item.index}: ${item.fact}`);
    for (const c of item.candidates) {
      lines.push(`  OLD ${c.label}: ${c.content}`);
    }
  }
  return lines.join('\n');
}

/**
 * Parse + validate the LLM's reconcile response.
 *
 * Strict: anything malformed, out of range, or referencing a candidate that
 * doesn't belong to that NEW fact is dropped. Returns a Map of
 * newFactIndex → Set of superseded candidate labels.
 *
 * @param {string} raw — LLM output
 * @param {Array<{index:number, candidates:Array<{label:string}>}>} items
 * @returns {Map<number, Set<string>>}
 */
function parseReconcileDecisions(raw, items) {
  const decisions = new Map();
  if (!raw || typeof raw !== 'string') return decisions;

  const match = raw.match(/\[[\s\S]*\]/);
  if (!match) return decisions;

  let arr;
  try { arr = JSON.parse(match[0]); } catch { return decisions; }
  if (!Array.isArray(arr)) return decisions;

  // index → set of labels that legitimately belong to that item
  const validLabels = new Map(
    items.map(it => [it.index, new Set(it.candidates.map(c => c.label))])
  );

  for (const entry of arr) {
    if (!entry || typeof entry !== 'object') continue;
    const idx = entry.new;
    if (!Number.isInteger(idx) || !validLabels.has(idx)) continue;
    if (!Array.isArray(entry.supersedes)) continue;
    const allowed = validLabels.get(idx);
    const labels = entry.supersedes.filter(l => typeof l === 'string' && allowed.has(l));
    if (labels.length === 0) continue;
    const existing = decisions.get(idx) || new Set();
    for (const l of labels) existing.add(l);
    decisions.set(idx, existing);
  }
  return decisions;
}

module.exports = {
  RECONCILE_PROMPT,
  buildReconcileContent,
  parseReconcileDecisions,
};

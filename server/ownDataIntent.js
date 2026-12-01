'use strict';

/**
 * ownDataIntent.js — is this message about the user's OWN QuickMind data
 * (their scheduled tasks, reminders, notes), rather than about the world?
 *
 * routes/ai.js sends a message that looks like it wants live data ("right
 * now", "latest", "bitcoin") down the web-search path, and that path strips
 * every bit of personal context from the prompt on purpose, so a web query
 * never carries the user's data to a search engine. "What active tasks do I
 * have right now" took that path and lost the very list it asked about: the
 * assistant answered "I don't see any active tasks" with a task running.
 *
 * A message about the user's own tasks, reminders or notes is answered from
 * their own context, never the web, so it does not take that path (an
 * explicit "search the web" still does). Pure, for the tests.
 */

const NOUNS = String.raw`(?:scheduled\s+)?(?:tasks?|reminders?|notes?|to-?dos?)`;
const WORD = String.raw`[\w'-]+\s+`;

const OWN_DATA_RE = new RegExp([
  // "my tasks", "my active tasks", "my bitcoin task", "our notes"
  String.raw`\b(?:my|our)\s+(?:${WORD}){0,3}${NOUNS}\b`,
  // "tasks do I have", "reminders did I set", "notes that I"
  String.raw`\b${NOUNS}\s+(?:do|did|have|that)\s+i\b`,
  // "do I have any tasks", "have I got any reminders"
  String.raw`\b(?:do|did|have)\s+i\s+(?:got\s+)?(?:any\s+)?(?:${WORD}){0,2}${NOUNS}\b`,
  // "active tasks", "running tasks", "scheduled tasks"
  String.raw`\b(?:active|running|paused|scheduled|standing)\s+tasks?\b`,
  // "tasks running", "tasks are running", "task is paused"
  String.raw`\btasks?\s+(?:(?:are|is)\s+)?(?:running|active|paused|scheduled)\b`,
].join('|'), 'i');

function asksAboutOwnData(command) {
  return OWN_DATA_RE.test(String(command || '').slice(0, 500));
}

module.exports = { asksAboutOwnData };

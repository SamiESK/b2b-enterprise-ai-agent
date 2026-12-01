'use strict';

const { assistantAvailable } = require('./availability');

/**
 * assistant/policy.js — the QuickMind Assistant's safety rules (ADR 0025).
 *
 * The desktop enforces these ITSELF. It does not trust the server's or the
 * model's judgment about what is safe: a step reaches the executor only after
 * this module says the action is known, its arguments are sane, and whether it
 * must wait for the user's yes. Pure — no electron, no I/O — so every rule is
 * unit-tested (desktop/src/overlay/__tests__/assistant-runner.test.js).
 */

/** Effects that leave the computer or can't be undone, and replacing the
 *  user's own work wholesale. An action of any of these kinds waits for the
 *  user's yes, always. This is not a setting. */
const CONFIRM_KINDS = Object.freeze(['send', 'post', 'pay', 'delete', 'share', 'install', 'replace']);

/**
 * The actions this build can run. A name that is not here is refused, so the
 * model cannot invent one. `kind` decides confirmation; `platforms` where the
 * hand for it exists.
 */
const ACTIONS = Object.freeze({
  messages_send: Object.freeze({ kind: 'send', platforms: Object.freeze(['darwin']) }),
  // New text into an app: nothing leaves the computer, nothing is replaced.
  app_type: Object.freeze({ kind: 'type', platforms: Object.freeze(['darwin']) }),
  // Changes to the document in front, each made where it is (never the whole
  // document retyped), after a card that shows every one.
  document_edit: Object.freeze({ kind: 'replace', platforms: Object.freeze(['darwin']) }),
  // Looking and clicking. Its confirmations are per click (riskyClick).
  computer_task: Object.freeze({ kind: 'operate', platforms: Object.freeze(['darwin']) }),
});

/**
 * Words on a control that make a click one of the CONFIRM_KINDS: the user's
 * yes comes first. Read from the element under the pointer (accessibility)
 * and from the model's own label for it, so neither alone can wave it past.
 */
const RISKY_CLICK = /\b(send|post|publish|submit|pay|buy|purchase|order|checkout|check\s?out|place\s+order|delete|remove|erase|trash|discard|share|install|transfer|reply\s+all|forward|tweet|upload|sign\s+(?:and|&)\s+send|confirm\s+(?:purchase|payment|order))\b/i;

/** Does a click on something with these words need the user's yes? */
function riskyClick(...words) {
  return words.some((w) => typeof w === 'string' && RISKY_CLICK.test(w));
}

/** Run limits (initial values from the ADR). Hitting one stops the run. */
const LIMITS = Object.freeze({
  maxSteps: 25,
  maxRunMs: 3 * 60 * 1000,
  /** Looking and clicking looks again after every batch, and a document's
   *  changes go one by one through the app's own Find: more time, same steps. */
  maxComputerRunMs: 5 * 60 * 1000,
  maxFailuresInARow: 3,
  /**
   * How long a question waits for an answer. The ADR folds it into the pill
   * after this; until the pill can hold it, the run ends with nothing done.
   * Typing in the answer field restarts the wait.
   */
  askTimeoutMs: 30 * 1000,
});

/**
 * Apps the Assistant never touches: password managers, terminals, system
 * security settings, and QuickMind itself. The user can add to this list but
 * not remove these. Matched by bundle id, or by name when no id is known.
 */
const NEVER_TOUCH = Object.freeze([
  { id: 'com.1password.1password', name: '1Password' },
  { id: 'com.agilebits.onepassword7', name: '1Password 7' },
  { id: 'com.bitwarden.desktop', name: 'Bitwarden' },
  { id: 'com.lastpass.LastPass', name: 'LastPass' },
  { id: 'com.dashlane.dashlanephonefinal', name: 'Dashlane' },
  { id: 'org.keepassxc.keepassxc', name: 'KeePassXC' },
  { id: 'com.apple.keychainaccess', name: 'Keychain Access' },
  { id: 'com.apple.Passwords', name: 'Passwords' },
  { id: 'com.apple.Terminal', name: 'Terminal' },
  { id: 'com.googlecode.iterm2', name: 'iTerm' },
  { id: 'dev.warp.Warp-Stable', name: 'Warp' },
  { id: 'com.apple.systempreferences', name: 'System Settings' },
  { id: 'com.apple.SecurityAgent', name: 'SecurityAgent' },
  { id: 'com.quickmind.app', name: 'QuickMind' },
]);

function _norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}

/** True when `actionName` is one this build runs on `platform`. */
function isKnownAction(actionName, platform) {
  const a = Object.prototype.hasOwnProperty.call(ACTIONS, actionName) ? ACTIONS[actionName] : null;
  return !!(a && a.platforms.includes(platform));
}

/** Whether the action waits for the user's yes. Unknown actions do (fail closed). */
function needsConfirm(actionName) {
  const a = Object.prototype.hasOwnProperty.call(ACTIONS, actionName) ? ACTIONS[actionName] : null;
  return !a || CONFIRM_KINDS.includes(a.kind);
}

/**
 * True when the app is off limits. `app` is `{ bundleId, name }` (either may be
 * missing); `extra` is the user's own additions, same shape as NEVER_TOUCH.
 */
function isNeverTouch(app, extra) {
  const id = _norm(app && app.bundleId);
  const name = _norm(app && app.name);
  if (!id && !name) return false;
  const list = NEVER_TOUCH.concat(Array.isArray(extra) ? extra : []);
  return list.some((e) => {
    const eid = _norm(e && e.id);
    const ename = _norm(e && e.name);
    return (id && eid && id === eid) || (name && ename && name === ename);
  });
}

const MAX_TO = 200;
const MAX_BODY = 4000;
const MAX_APP = 60;
const MAX_TYPED = 4000;
const MAX_GOAL = 1000;

const _app = (v) => (typeof v === 'string' ? v.trim() : '');

// ── document_edit: changes made in place, never the whole document ─────────
// 2026-10-12: asked to update a Google Doc, the Assistant selected all of it,
// deleted it and typed a simplified checklist in its place: the tables, the
// headings and most of the words were gone. A document_edit is now a list of
// { find, replace } changes, each made where it is, the way a person does it
// with Find (runner.js). The server checks them against the document first
// (server/assistantCapabilities.js); these are the same rules.
const EDIT_LIMITS = Object.freeze({ max: 40, find: 300, replace: 4000, total: 30000 });

/** Text as the user sees it: no-break spaces as spaces, runs of space as one, trimmed. */
function normText(s) {
  return String(s == null ? '' : s).normalize('NFC').replace(/[\u00a0\u2007\u202f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

/** An insert: new blocks after a line ({ after, insert }), not a change in place. */
const isInsert = (e) => !!(e && typeof e.after === 'string' && typeof e.insert === 'string');

/**
 * A document_edit's changes, cleaned: [{ find, replace } | { after, insert }],
 * or null. `find` is one line of the document or less (an app's Find cannot
 * match across paragraphs or cells); `replace` may add lines. A change that
 * changes nothing is dropped. An insert's `after` is one line or less too,
 * and `insert` is the new content in markdown (assistant/blocks.js).
 */
function cleanEdits(raw) {
  let list = raw;
  if (typeof list === 'string') { try { list = JSON.parse(list); } catch { return null; } }
  if (!Array.isArray(list)) return null;
  const out = [];
  let total = 0;
  for (const e of list.slice(0, EDIT_LIMITS.max)) {
    if (isInsert(e)) {
      if (/[\r\n]/.test(e.after.trim())) continue;
      const after = normText(e.after);
      const insert = e.insert.replace(/\r\n?/g, '\n').trim();
      if (!after || after.length > EDIT_LIMITS.find || !insert || insert.length > EDIT_LIMITS.replace) continue;
      total += insert.length;
      if (total > EDIT_LIMITS.total) break;
      out.push({ after, insert });
      continue;
    }
    if (!e || typeof e !== 'object' || typeof e.find !== 'string' || typeof e.replace !== 'string') continue;
    if (/[\r\n]/.test(e.find.trim())) continue;
    const find = normText(e.find);
    const replace = e.replace.replace(/\r\n?/g, '\n');
    if (!find || find.length > EDIT_LIMITS.find || replace.length > EDIT_LIMITS.replace) continue;
    if (normText(replace) === find) continue;
    total += replace.length;
    if (total > EDIT_LIMITS.total) break;
    out.push({ find, replace });
  }
  return out.length ? out : null;
}

/** How often `find` is in `text`, line by line and ignoring case, as an app's Find counts. */
function countInDocument(text, find) {
  const f = normText(find).toLowerCase();
  if (!f) return 0;
  let n = 0;
  for (const line of String(text || '').split(/\r?\n/)) {
    const l = normText(line).toLowerCase();
    for (let at = l.indexOf(f); at !== -1; at = l.indexOf(f, at + f.length)) n++;
  }
  return n;
}

/** The document's line that `piece` ends, as Find reads it, or null. */
function lineEndingWith(text, piece) {
  const p = normText(piece).toLowerCase();
  if (!p) return null;
  return String(text || '').split(/\r?\n/).find((l) => normText(l).toLowerCase().endsWith(p)) || null;
}

/**
 * The changes whose text is in the document exactly once (`ready`), and the
 * rest (`missing`): a change whose text is not there, or is there twice,
 * would be made in the wrong place, so it is not made. An insert's `after`
 * must also end its line: the new blocks go after a whole line, never into
 * the middle of one.
 */
function matchEdits(edits, text) {
  const ready = [];
  const missing = [];
  for (const e of Array.isArray(edits) ? edits : []) {
    const ok = isInsert(e)
      ? countInDocument(text, e.after) === 1 && !!lineEndingWith(text, e.after)
      : countInDocument(text, e.find) === 1;
    (ok ? ready : missing).push(e);
  }
  return { ready, missing };
}

/** Is the line an insert goes after a list item? Then a second Return leaves the list first. */
function afterListItem(text, after) {
  const line = lineEndingWith(text, after);
  return !!(line && LEAD_MARK.test(normText(line)));
}

// A checkbox, bullet or number at the start of a line can be typed text, or
// the list's own formatting, which an app's Find cannot match: a Google Docs
// checklist draws its boxes, and its plain-text export writes a bulleted line
// as "* …" and a numbered one as "3. …" although neither is in the document.
const LEAD_MARK = /^[ \t]*([☐☑☒✓✔✅⬜□■●○•◦▪▫‣⁃*\-–]|\d{1,3}[.)])️?[ \t]+/u;

// Marks of one kind: the same glyph, or any number with the same stop ("3." and "4.").
const _markKind = (mark) => (/^\d/.test(mark) ? `#${mark.slice(-1)}` : mark);

/**
 * The same change without its leading mark, for a list that draws its own
 * marks (runner.js tries it when the change as written is not found). Lines it
 * adds lose marks of the same kind too: the list draws (and numbers) theirs.
 * Null when the find has no mark, or when the mark itself changes (☐ → ☑): a
 * drawn box is ticked by a click, never by typing.
 */
function bareEdit(edit) {
  if (isInsert(edit)) {
    // An insert keeps its content; only where it goes loses the mark.
    const m = LEAD_MARK.exec(edit.after);
    const bare = m ? edit.after.slice(m[0].length) : '';
    return bare ? { after: bare, insert: edit.insert } : null;
  }
  const find = String((edit && edit.find) || '');
  const m = LEAD_MARK.exec(find);
  if (!m) return null;
  const lines = String(edit.replace).split('\n');
  const first = LEAD_MARK.exec(lines[0]);
  if (!first || first[1] !== m[1]) return null;
  const bare = find.slice(m[0].length);
  if (!bare) return null;
  const kind = _markKind(m[1]);
  const replace = lines.map((l) => {
    const r = LEAD_MARK.exec(l);
    return r && _markKind(r[1]) === kind ? l.slice(r[0].length) : l;
  }).join('\n');
  return { find: bare, replace };
}

/** The kind of mark a line starts with ("☐", "*", "#." for any number), or null. */
function leadMarkKind(text) {
  const m = LEAD_MARK.exec(String(text || ''));
  return m ? _markKind(m[1]) : null;
}

// A spreadsheet's Find selects a whole cell, and lines pasted into a cell go
// down into the cells below it, over what is in them.
const SPREADSHEET_APP = /^(numbers|microsoft excel)$/i;
const SPREADSHEET_TITLE = /\bgoogle sheets\b/i;

/** Is the document in front a spreadsheet? From the app's name and the document's. */
function isSpreadsheet(app, title) {
  return SPREADSHEET_APP.test(String(app || '').trim()) || SPREADSHEET_TITLE.test(String(title || ''));
}

/** Does this change add lines? In a spreadsheet those would land in other cells. An insert always does. */
function addsLines(edit) {
  if (isInsert(edit)) return true;
  return /\n/.test(String((edit && edit.replace) || '').replace(/\n+$/, ''));
}

/**
 * Check and normalize an action's arguments. Returns `{ ok: true, value }` or
 * `{ ok: false, error }`. The body is kept exactly as written (only checked
 * for being non-empty) — what the user confirms is what gets sent.
 */
function validatePayload(actionName, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  if (actionName === 'messages_send') {
    const to = typeof p.to === 'string' ? p.to.trim() : '';
    const body = typeof p.body === 'string' ? p.body : '';
    if (!to) return { ok: false, error: 'Who should get the message?' };
    if (to.length > MAX_TO) return { ok: false, error: 'That recipient is too long.' };
    if (!body.trim()) return { ok: false, error: 'The message is empty.' };
    if (body.length > MAX_BODY) return { ok: false, error: 'That message is too long to send.' };
    return { ok: true, value: { to, body } };
  }
  if (actionName === 'app_type') {
    const app = _app(p.app);
    const text = typeof p.text === 'string' ? p.text : '';
    if (app.length > MAX_APP) return { ok: false, error: 'That app name is too long.' };
    if (!text.trim()) return { ok: false, error: 'There is nothing to type.' };
    if (text.length > MAX_TYPED) return { ok: false, error: 'That is too much to type in one go.' };
    const newDocument = p.new_document === true || /^(true|yes|1)$/i.test(String(p.new_document || '').trim());
    return { ok: true, value: { app, text, newDocument } };
  }
  if (actionName === 'document_edit') {
    const app = _app(p.app);
    const summary = typeof p.summary === 'string' ? p.summary.trim().slice(0, 300) : '';
    if (app.length > MAX_APP) return { ok: false, error: 'That app name is too long.' };
    const edits = cleanEdits(p.edits);
    if (!edits) return { ok: false, error: 'There was nothing to change, so the document was not touched.' };
    return { ok: true, value: { app, edits, summary } };
  }
  if (actionName === 'computer_task') {
    const app = _app(p.app);
    const goal = typeof p.goal === 'string' ? p.goal.trim() : '';
    if (app.length > MAX_APP) return { ok: false, error: 'That app name is too long.' };
    if (!goal) return { ok: false, error: 'There is nothing to do.' };
    if (goal.length > MAX_GOAL) return { ok: false, error: 'That instruction is too long.' };
    return { ok: true, value: { app, goal } };
  }
  return { ok: false, error: `Unknown action: ${actionName}` };
}

/**
 * What a command request says about the Assistant: nothing while it is off,
 * else `{ assistant: { platform, actions } }`, the actions this build runs on
 * this platform. The server offers the model only those, and only on a plan
 * that has them (server/assistantCapabilities.js); the desktop checks the
 * setting again before it runs one. `store` is anything with get(key).
 * Nothing at all while the Assistant is unreleased (availability.js),
 * whatever the setting says.
 */
function requestFields(store, platform = process.platform, available = assistantAvailable()) {
  if (!available) return {};
  let on = false;
  try { on = !!store && store.get('assistantEnabled') === true; } catch { on = false; }
  if (!on) return {};
  const actions = Object.keys(ACTIONS).filter((name) => ACTIONS[name].platforms.includes(platform));
  return actions.length ? { assistant: { platform, actions } } : {};
}

/**
 * Does this reply text carry an Assistant ACTION_JSON? Then it is never
 * pasted (ipc/strip.js, ipc/pill.js). A code fence or bold may sit between
 * the marker and the object, and the object may span lines: the same forms
 * server/actionJson.js reads.
 */
function replyHasAssistantAction(text) {
  const m = /ACTION_JSON:[\s`*_]*(?:json)?[\s`*_]*(\{[\s\S]{0,600})/i.exec(String(text || ''));
  if (!m) return false;
  if (/"provider"\s*:\s*"assistant"/.test(m[1])) return true;
  const t = /"type"\s*:\s*"([a-z_]+)"/.exec(m[1]);
  return !!(t && Object.prototype.hasOwnProperty.call(ACTIONS, t[1]));
}

module.exports = {
  CONFIRM_KINDS,
  ACTIONS,
  LIMITS,
  NEVER_TOUCH,
  isKnownAction,
  needsConfirm,
  isNeverTouch,
  validatePayload,
  requestFields,
  replyHasAssistantAction,
  EDIT_LIMITS,
  normText,
  cleanEdits,
  countInDocument,
  matchEdits,
  bareEdit,
  isInsert,
  lineEndingWith,
  afterListItem,
  leadMarkKind,
  isSpreadsheet,
  addsLines,
  riskyClick,
  RISKY_CLICK,
};

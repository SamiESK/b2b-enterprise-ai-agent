'use strict';

const { assistantAvailable } = require('./availability');


const CONFIRM_KINDS = Object.freeze(['send', 'post', 'pay', 'delete', 'share', 'install', 'replace']);

const ACTIONS = Object.freeze({
  messages_send: Object.freeze({ kind: 'send', platforms: Object.freeze(['darwin']) }),
  app_type: Object.freeze({ kind: 'type', platforms: Object.freeze(['darwin']) }),
  document_edit: Object.freeze({ kind: 'replace', platforms: Object.freeze(['darwin']) }),
  computer_task: Object.freeze({ kind: 'operate', platforms: Object.freeze(['darwin']) }),
});

const RISKY_CLICK = /\b(send|post|publish|submit|pay|buy|purchase|order|checkout|check\s?out|place\s+order|delete|remove|erase|trash|discard|share|install|transfer|reply\s+all|forward|tweet|upload|sign\s+(?:and|&)\s+send|confirm\s+(?:purchase|payment|order))\b/i;

function riskyClick(...words) {
  return words.some((w) => typeof w === 'string' && RISKY_CLICK.test(w));
}

const LIMITS = Object.freeze({
  maxSteps: 25,
  maxRunMs: 3 * 60 * 1000,
  maxComputerRunMs: 5 * 60 * 1000,
  maxFailuresInARow: 3,
  askTimeoutMs: 30 * 1000,
});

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

function isKnownAction(actionName, platform) {
  const a = Object.prototype.hasOwnProperty.call(ACTIONS, actionName) ? ACTIONS[actionName] : null;
  return !!(a && a.platforms.includes(platform));
}

function needsConfirm(actionName) {
  const a = Object.prototype.hasOwnProperty.call(ACTIONS, actionName) ? ACTIONS[actionName] : null;
  return !a || CONFIRM_KINDS.includes(a.kind);
}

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

const EDIT_LIMITS = Object.freeze({ max: 40, find: 300, replace: 4000, total: 30000 });

function normText(s) {
  return String(s == null ? '' : s).normalize('NFC').replace(/[\u00a0\u2007\u202f]/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

const isInsert = (e) => !!(e && typeof e.after === 'string' && typeof e.insert === 'string');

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

function lineEndingWith(text, piece) {
  const p = normText(piece).toLowerCase();
  if (!p) return null;
  return String(text || '').split(/\r?\n/).find((l) => normText(l).toLowerCase().endsWith(p)) || null;
}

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

function afterListItem(text, after) {
  const line = lineEndingWith(text, after);
  return !!(line && LEAD_MARK.test(normText(line)));
}

const LEAD_MARK = /^[ \t]*([☐☑☒✓✔✅⬜□■●○•◦▪▫‣⁃*\-–]|\d{1,3}[.)])️?[ \t]+/u;

const _markKind = (mark) => (/^\d/.test(mark) ? `#${mark.slice(-1)}` : mark);

function bareEdit(edit) {
  if (isInsert(edit)) {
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

function leadMarkKind(text) {
  const m = LEAD_MARK.exec(String(text || ''));
  return m ? _markKind(m[1]) : null;
}

const SPREADSHEET_APP = /^(numbers|microsoft excel)$/i;
const SPREADSHEET_TITLE = /\bgoogle sheets\b/i;

function isSpreadsheet(app, title) {
  return SPREADSHEET_APP.test(String(app || '').trim()) || SPREADSHEET_TITLE.test(String(title || ''));
}

function addsLines(edit) {
  if (isInsert(edit)) return true;
  return /\n/.test(String((edit && edit.replace) || '').replace(/\n+$/, ''));
}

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

function requestFields(store, platform = process.platform, available = assistantAvailable()) {
  if (!available) return {};
  let on = false;
  try { on = !!store && store.get('assistantEnabled') === true; } catch { on = false; }
  if (!on) return {};
  const actions = Object.keys(ACTIONS).filter((name) => ACTIONS[name].platforms.includes(platform));
  return actions.length ? { assistant: { platform, actions } } : {};
}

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

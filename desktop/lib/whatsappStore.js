'use strict';


const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { SCREEN_TEXT_MAX } = require('./contextBudget');

const WA_DIR = path.join(os.homedir(), 'Library', 'Group Containers', 'group.net.whatsapp.WhatsApp.shared');
const WA_DB = path.join(WA_DIR, 'ChatStorage.sqlite');

const APPLE_EPOCH_S = 978307200;

const COPY_WAIT_MS = 15000;

const FORMAT_CHARS = /[\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

const GENERIC = new Set(['whatsapp', 'chat', 'chats', 'group', 'groups', 'conversation', 'conversations',
  'message', 'messages', 'the', 'this', 'that', 'and', 'with', 'from']);

function isWhatsAppApp(name) {
  return typeof name === 'string' && name.replace(FORMAT_CHARS, '').trim().toLowerCase() === 'whatsapp';
}

function chatKind(jid) {
  const j = String(jid || '');
  if (j === 'status@broadcast') return 'status';
  if (j.endsWith('@g.us')) return 'group';
  if (j.endsWith('@s.whatsapp.net') || j.endsWith('@lid')) return 'person';
  if (j.endsWith('@newsletter')) return 'channel';
  if (j.endsWith('@broadcast')) return 'broadcast';
  return 'other';
}

const normalize = (s) => String(s || '').replace(FORMAT_CHARS, '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const clean = (s) => (typeof s === 'string' ? s.replace(FORMAT_CHARS, '').trim() : '');

const phoneOf = (jid) => {
  const m = String(jid || '').match(/^(\d{6,})@s\.whatsapp\.net$/);
  return m ? `+${m[1]}` : null;
};

function pickChat(chats, command) {
  const list = (chats || []).filter((c) => c && c.id != null);
  const said = ` ${normalize(command)} `;
  const saidWords = new Set(said.trim().split(' ').filter(Boolean));
  let best = null; let bestScore = 0;
  for (const c of list) {
    const n = normalize(c.name);
    const words = n.split(' ').filter((w) => w.length >= 3 && !GENERIC.has(w));
    if (!words.length) continue;
    let score = 0;
    if (said.includes(` ${n} `)) score = n.length * 2;
    else if (words.every((w) => saidWords.has(w))) score = words.join('').length;
    else if (chatKind(c.jid) === 'person' && n.split(' ')[0] === words[0] && saidWords.has(words[0])) score = words[0].length / 2;
    if (score > bestScore) { best = c; bestScore = score; }
  }
  if (best) return { chat: best, how: 'named' };
  const recent = list.find((c) => ['person', 'group'].includes(chatKind(c.jid)));
  return recent ? { chat: recent, how: 'recent' } : null;
}

function openChatIn(visible, chats, recent) {
  const seen = ` ${normalize(visible)} `;
  const score = new Map();
  for (const r of recent || []) {
    const n = normalize(r.t);
    if (n.length < 8) continue;
    const probe = n.length > 48 ? n.slice(0, 48).replace(/ \S*$/, '') : n;
    if (seen.includes(` ${probe}`)) score.set(r.id, (score.get(r.id) || 0) + 1);
  }
  let best = null; let top = 0; let second = 0;
  for (const c of chats || []) {
    const s = score.get(c.id) || 0;
    if (s > top) { second = top; top = s; best = c; } else if (s > second) second = s;
  }
  return top >= 2 && top > second ? best : null;
}

function senderOf(row, chat) {
  if (Number(row.me) === 1) return 'Me';
  if (chatKind(chat.jid) !== 'group') return clean(chat.name) || phoneOf(chat.jid) || 'Them';
  return clean(row.member) || clean(row.memberFirst) || clean(row.push) || clean(row.profile)
    || phoneOf(row.memberJid) || phoneOf(row.fromJid) || 'A member';
}

const MEDIA = { 1: 'photo', 2: 'video', 3: 'voice message', 4: 'contact card', 5: 'location', 8: 'document', 11: 'GIF', 15: 'sticker' };
const SYSTEM_TYPES = new Set([6]);

function bodyOf(row) {
  const ty = row.ty == null ? 0 : Number(row.ty);
  if (SYSTEM_TYPES.has(ty)) return null;
  const text = clean(row.t);
  const caption = clean(row.caption);
  const kind = MEDIA[ty];
  if (kind) return [`[${kind}]`, caption || text].filter(Boolean).join(' ');
  return text || caption || null;
}

function dayLabel(d, now) {
  const opts = { weekday: 'short', month: 'short', day: 'numeric' };
  if (d.getFullYear() !== now.getFullYear()) opts.year = 'numeric';
  return d.toLocaleDateString('en-US', opts);
}
const timeLabel = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });

function formatChat({ chat, how, rows, others = [], charLimit = SCREEN_TEXT_MAX, now = new Date() }) {
  const entries = [];
  for (const r of rows || []) {
    const body = bodyOf(r);
    if (!body) continue;
    const d = new Date((Number(r.d) + APPLE_EPOCH_S) * 1000);
    if (Number.isNaN(d.getTime())) continue;
    entries.push({ day: dayLabel(d, now), line: `${timeLabel(d)} ${senderOf(r, chat)}: ${body.replace(/\n/g, '\n    ')}` });
  }
  if (!entries.length) return null;

  const budget = Math.max(1000, charLimit - 800);
  let used = 0; let from = entries.length; let dayMet = null;
  while (from > 0) {
    const e = entries[from - 1];
    const cost = e.line.length + 1 + (e.day !== dayMet ? e.day.length + 5 : 0);
    if (used + cost > budget && from < entries.length) break;
    used += cost; from--; dayMet = e.day;
  }
  const kept = entries.slice(from);
  const lines = []; let day = null;
  for (const e of kept) {
    if (e.day !== day) { lines.push(`— ${e.day} —`); day = e.day; }
    lines.push(e.line);
  }
  let body = lines.join('\n');
  if (body.length > budget) body = body.slice(body.length - budget);

  const name = clean(chat.name) || phoneOf(chat.jid) || 'this chat';
  const kind = chatKind(chat.jid) === 'group' ? 'group chat' : chatKind(chat.jid) === 'channel' ? 'channel' : 'chat';
  const which = how === 'named' ? 'the chat the request names'
    : how === 'open' ? "the chat open in WhatsApp's window"
      : "the most recently active chat (the request names none, and no chat could be seen open in WhatsApp's window)";
  const total = entries.length; const shown = kept.length;
  const amount = shown === total
    ? `the whole conversation stored on this Mac, ${total} message${total === 1 ? '' : 's'} from ${entries[0].day} to ${entries[total - 1].day}`
    : `the latest ${shown} of the ${total} messages stored on this Mac, from ${kept[0].day} to ${kept[shown - 1].day} (context truncated: the ${total - shown} before them did not fit)`;
  const head = `[WhatsApp ${kind} "${name}", ${which}. Read from WhatsApp's own message store on this Mac, not from its window: ${amount}. Lines marked "Me" are the user's.]`;
  const rest = others.length
    ? `\n\n[Other WhatsApp chats on this Mac, most recent first: ${others.map((o) => `"${o}"`).join(', ')}. Naming one in the request reads it instead.]`
    : '';
  return `${head}\n${body}${rest}`;
}


const COLUMNS_SQL = "SELECT m.name AS t, p.name AS c FROM sqlite_master m JOIN pragma_table_info(m.name) p "
  + "WHERE m.type = 'table' AND m.name IN ('ZWAMESSAGE','ZWACHATSESSION','ZWAGROUPMEMBER','ZWAPROFILEPUSHNAME','ZWAMEDIAITEM')";

const REQUIRED = ['ZWACHATSESSION.Z_PK', 'ZWACHATSESSION.ZLASTMESSAGEDATE',
  'ZWAMESSAGE.Z_PK', 'ZWAMESSAGE.ZCHATSESSION', 'ZWAMESSAGE.ZMESSAGEDATE', 'ZWAMESSAGE.ZTEXT'];

function chatsSql(has) {
  const col = (c, as) => (has.has(`ZWACHATSESSION.${c}`) ? `${c} AS ${as}` : `NULL AS ${as}`);
  const where = ['ZLASTMESSAGEDATE IS NOT NULL'];
  if (has.has('ZWACHATSESSION.ZREMOVED')) where.push('IFNULL(ZREMOVED, 0) = 0');
  if (has.has('ZWACHATSESSION.ZHIDDEN')) where.push('IFNULL(ZHIDDEN, 0) = 0');
  return `SELECT Z_PK AS id, ${col('ZPARTNERNAME', 'name')}, ${col('ZCONTACTJID', 'jid')}, ZLASTMESSAGEDATE AS last `
    + `FROM ZWACHATSESSION WHERE ${where.join(' AND ')} ORDER BY ZLASTMESSAGEDATE DESC LIMIT 400`;
}

function messagesSql(has, chatId) {
  const m = (c, as) => (has.has(`ZWAMESSAGE.${c}`) ? `m.${c} AS ${as}` : `NULL AS ${as}`);
  const sub = (table, c, key, keyExpr, as) => (keyExpr && has.has(`${table}.${c}`) && has.has(`${table}.${key}`)
    ? `(SELECT x.${c} FROM ${table} x WHERE x.${key} = ${keyExpr} LIMIT 1) AS ${as}` : `NULL AS ${as}`);
  const member = has.has('ZWAMESSAGE.ZGROUPMEMBER') ? 'm.ZGROUPMEMBER' : null;
  const media = has.has('ZWAMESSAGE.ZMEDIAITEM') ? 'm.ZMEDIAITEM' : null;
  const memberJid = member && has.has('ZWAGROUPMEMBER.ZMEMBERJID') && has.has('ZWAGROUPMEMBER.Z_PK')
    ? '(SELECT g.ZMEMBERJID FROM ZWAGROUPMEMBER g WHERE g.Z_PK = m.ZGROUPMEMBER)' : null;
  const from = has.has('ZWAMESSAGE.ZFROMJID') ? 'm.ZFROMJID' : null;
  const senderJid = memberJid && from ? `COALESCE(${memberJid}, ${from})` : (memberJid || from);
  return [
    'SELECT m.ZMESSAGEDATE AS d, m.ZTEXT AS t,',
    `${m('ZISFROMME', 'me')}, ${m('ZMESSAGETYPE', 'ty')}, ${m('ZPUSHNAME', 'push')}, ${m('ZFROMJID', 'fromJid')},`,
    `${sub('ZWAGROUPMEMBER', 'ZCONTACTNAME', 'Z_PK', member, 'member')},`,
    `${sub('ZWAGROUPMEMBER', 'ZFIRSTNAME', 'Z_PK', member, 'memberFirst')},`,
    `${sub('ZWAGROUPMEMBER', 'ZMEMBERJID', 'Z_PK', member, 'memberJid')},`,
    `${sub('ZWAPROFILEPUSHNAME', 'ZPUSHNAME', 'ZJID', senderJid, 'profile')},`,
    `${sub('ZWAMEDIAITEM', 'ZTITLE', 'Z_PK', media, 'caption')}`,
    `FROM ZWAMESSAGE m WHERE m.ZCHATSESSION = ${Math.trunc(Number(chatId))}`,
    'ORDER BY m.ZMESSAGEDATE ASC, m.Z_PK ASC',
  ].join(' ');
}

function recentTextsSql(chatIds) {
  const ids = chatIds.map((id) => Math.trunc(Number(id))).filter(Number.isFinite);
  return 'SELECT c AS id, t FROM (SELECT m.ZCHATSESSION AS c, m.ZTEXT AS t, '
    + 'ROW_NUMBER() OVER (PARTITION BY m.ZCHATSESSION ORDER BY m.ZMESSAGEDATE DESC) AS rn '
    + `FROM ZWAMESSAGE m WHERE m.ZCHATSESSION IN (${ids.join(', ') || 'NULL'}) AND m.ZTEXT IS NOT NULL) WHERE rn <= 25`;
}

const SQLITE = fs.existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';

function runSqlite(dbFile, sql) {
  return new Promise((resolve, reject) => {
    execFile(SQLITE, ['-readonly', '-json', dbFile, sql], { timeout: 10000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { reject(new Error(String(stderr || err.message).trim().slice(0, 300))); return; }
      const out = String(stdout || '').trim();
      try { resolve(out ? JSON.parse(out) : []); } catch (e) { reject(e); }
    });
  });
}

function cleanup(tmp) {
  if (!tmp) return;
  for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + ext); } catch { } }
}

async function copyDb(src) {
  const tmp = path.join(os.tmpdir(), `qm_wa_${process.pid}_${Date.now()}_${Math.random().toString(16).slice(2)}.sqlite`);
  const work = (async () => {
    await fs.promises.copyFile(src, tmp);
    for (const ext of ['-wal', '-shm']) {
      try { await fs.promises.copyFile(src + ext, tmp + ext); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
    }
  })();
  let timer;
  const waited = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`the copy waited ${COPY_WAIT_MS} ms (macOS may be asking about access)`), { code: 'ETIMEDOUT' })), COPY_WAIT_MS);
  });
  try {
    await Promise.race([work, waited]);
  } catch (e) {
    work.then(() => cleanup(tmp), () => cleanup(tmp));
    cleanup(tmp);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  return tmp;
}

async function readChat({ command = '', charLimit = SCREEN_TEXT_MAX, dbPath = WA_DB, query = runSqlite, now = new Date(), visibleText = null } = {}) {
  if (!fs.existsSync(dbPath)) return { text: null, reason: 'missing' };
  let tmp;
  try {
    tmp = await copyDb(dbPath);
  } catch (e) {
    const code = e && e.code;
    return { text: null, reason: code === 'EPERM' || code === 'EACCES' ? 'permission' : code === 'ETIMEDOUT' ? 'timeout' : 'unreadable', detail: e && e.message };
  }
  try {
    const has = new Set((await query(tmp, COLUMNS_SQL)).map((r) => `${r.t}.${r.c}`));
    const missing = REQUIRED.filter((c) => !has.has(c));
    if (missing.length) return { text: null, reason: 'unreadable', detail: `not the expected tables (no ${missing.join(', ')})` };
    const chats = await query(tmp, chatsSql(has));
    let picked = pickChat(chats, command);
    if (!picked) return { text: null, reason: 'empty' };
    if (picked.how === 'recent' && typeof visibleText === 'function') {
      const visible = await Promise.resolve().then(visibleText).catch(() => null);
      if (typeof visible === 'string' && visible.trim()) {
        const candidates = chats.filter((c) => ['person', 'group'].includes(chatKind(c.jid))).slice(0, 40);
        const open = openChatIn(visible, candidates, await query(tmp, recentTextsSql(candidates.map((c) => c.id))));
        if (open) picked = { chat: open, how: 'open' };
      }
    }
    const rows = await query(tmp, messagesSql(has, picked.chat.id));
    const others = chats
      .filter((c) => c !== picked.chat && clean(c.name) && ['person', 'group'].includes(chatKind(c.jid)))
      .slice(0, 8).map((c) => clean(c.name));
    const text = formatChat({ chat: picked.chat, how: picked.how, rows, others, charLimit, now });
    if (!text) return { text: null, reason: 'empty', chat: { name: clean(picked.chat.name), how: picked.how } };
    return { text, reason: null, chat: { name: clean(picked.chat.name), how: picked.how } };
  } catch (e) {
    return { text: null, reason: 'unreadable', detail: e && e.message };
  } finally {
    cleanup(tmp);
  }
}

module.exports = {
  WA_DB, isWhatsAppApp, chatKind, pickChat, openChatIn, senderOf, bodyOf, formatChat, readChat,
  _sql: { COLUMNS_SQL, chatsSql, messagesSql, recentTextsSql }, runSqlite,
};

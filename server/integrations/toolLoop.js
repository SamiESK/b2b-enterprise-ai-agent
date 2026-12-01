'use strict';

/**
 * integrations/toolLoop.js — intent-gated Google READ tool loop.
 *
 * runGoogleReadTools() runs a small non-streaming OpenRouter completion loop
 * with the read tools from googleTools.js (searchGmail / listCalendarEvents /
 * searchDrive / readDriveFile). A fast tool-capable model translates the user's
 * question into precise tool parameters ("what's on my calendar next
 * Tuesday" → concrete ISO timeMin/timeMax), the tools execute against the
 * user's Google token, and the formatted results are handed back for
 * injection into the main answer's context.
 *
 * This REPLACES the blind-prefetch race for email/calendar data questions —
 * a data question is worth a few seconds of targeted fetch. It is READ-only:
 * writes stay on the confirm-first ACTION path (integrations/actions.js).
 *
 * Fail-open contract: returns null on ANY failure (no token, no API key,
 * model error, deadline) — the command proceeds without live data exactly as
 * it does today. Never throws.
 */

const { getToken } = require('./dataFetchers');
const { searchGmail, listCalendarEvents, searchDrive, readDriveFile, ACTIVE_TOOL_SCHEMAS } = require('./googleTools');
const { GOOGLE_RESTRICTED_READS, RESTRICTED_READ_TOOLS } = require('./googleScopes');
const { OPENROUTER } = require('../config');
const { privateProvider } = require('../providerPrivacy');
const { meterLLM } = require('../usageMeter');
const { currentLlmAuth, openRouterKey, routeFor, userKeyFailure, noteUserKeyOk } = require('../llmAuth');
const { scrub } = require('../secretScrub');
const logger = require('../logger');

const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_TOOL_ROUNDS = 3;   // completion rounds that may request tools
const MAX_LINES = 40;        // hard cap on injected context lines
const KNOWN_TOOLS = new Set(['searchGmail', 'listCalendarEvents', 'searchDrive', 'readDriveFile']);

// Fast tool-capable model — a key into OPENROUTER.models, env-overridable.
function _toolModel() {
  const key = process.env.GOOGLE_TOOLS_MODEL_KEY || 'gemini-flash';
  return OPENROUTER.models[key] || OPENROUTER.models['gemini-flash'];
}

// ── Result formatting — compact, id-carrying lines ────────────────────────────
// msg_id / event_id markers match the prefetch's line style so the write side
// (update/delete_calendar_event by id) keeps working when these lines replace
// the prefetched ones.

// Neutralize attacker-controlled row text (any sender/organizer sets these)
// before it enters the injected context string: collapse newlines so an
// embedded CRLF can't forge a new context line, and strip a leading role-like
// prefix ("System:"/"Assistant:"/">") that could impersonate the prompt
// structure. This is a structural defense — the surrounding framing already
// tells the model this text is untrusted data, not instructions.
function _sanitizeField(v) {
  return String(v == null ? '' : v)
    .replace(/[\r\n]+/g, ' ')
    .replace(/^\s*(?:>+\s*)?(?:system|assistant|user|tool|developer)\s*:\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function _fmtGmailLines(query, rows) {
  const header = `Gmail search q="${query}" → ${rows.length} result${rows.length === 1 ? '' : 's'}`;
  if (!rows.length) return [header];
  return [header + ':', ...rows.map(r => {
    const fromAddr = _sanitizeField((r.from.match(/<(.+?)>/) || [])[1] || r.from);
    const subject = _sanitizeField(r.subject);
    const snippet = _sanitizeField(r.snippet);
    const dateShort = r.date ? new Date(r.date).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    return `Gmail [msg_id:${r.id}]: From: ${fromAddr} | Subject: ${subject}${dateShort ? ` | ${dateShort}` : ''} | ${snippet}`;
  })];
}

function _fmtCalendarLines(args, rows) {
  const win = `${args.timeMin || '?'} → ${args.timeMax || '?'}${args.query ? ` q="${args.query}"` : ''}`;
  const header = `Google Calendar ${win} → ${rows.length} event${rows.length === 1 ? '' : 's'}`;
  if (!rows.length) return [header];
  return [header + ':', ...rows.map(r => {
    const title = _sanitizeField(r.title);
    const attendees = (r.attendees && r.attendees.length) ? r.attendees.map(_sanitizeField).filter(Boolean) : [];
    const who   = attendees.length ? ` | with: ${attendees.join(', ')}` : '';
    const where = r.location ? ` | at ${_sanitizeField(r.location)}` : '';
    return `Google Calendar [event_id:${r.id}]: "${title}" ${r.start} – ${r.end}${where}${who}`;
  })];
}

function _fmtDriveSearchLines(query, rows) {
  const header = `Google Drive search "${_sanitizeField(query)}" → ${rows.length} file${rows.length === 1 ? '' : 's'}`;
  if (!rows.length) return [header];
  return [header + ':', ...rows.map(r => {
    const mod = r.modified ? ` | modified ${new Date(r.modified).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}` : '';
    return `Google Drive [file_id:${r.id}]: "${_sanitizeField(r.name)}" (${r.kind})${mod}${r.link ? ` | ${r.link}` : ''}`;
  })];
}

// A file's text keeps its line breaks (an outline or a sheet is unreadable
// flattened) but every line is fenced with "│ " inside ONE entry, so no line of
// the document can pose as a context line of its own.
function _fmtDriveFileLines(f) {
  const head = `Google Drive file [file_id:${f.id}] "${_sanitizeField(f.name)}" (${f.kind})${f.link ? ` | ${f.link}` : ''}`;
  if (!f.text) return [`${head}: ${f.note || '(empty)'}`];
  const body = f.text.split('\n').map(l => '│ ' + l.replace(/\r/g, '')).join('\n');
  return [`${head}${f.truncated ? ' — first part only' : ''}:\n${body}`];
}

// ── OpenRouter non-streaming completion with tools ────────────────────────────
// Same auth/headers as openrouterClient.js (which exposes no tool-calling
// path), minimal body: model + messages + tools, real usage accounting on.

async function _toolCompletion(model, messages, timeoutMs, tools = ACTIVE_TOOL_SCHEMAS, extra = {}) {
  // QuickMind's key, or the user's own when they pay (llmAuth, ADR 0022). A
  // user's own Anthropic or OpenAI key runs the round with that provider,
  // answering in the same chat format (llmGateway).
  const { auth, direct } = routeFor(currentLlmAuth(), model);
  if (direct) {
    return require('../llmGateway').llmToolCompletion({ model, messages, timeoutMs, tools, extra });
  }
  const apiKey = openRouterKey(auth);
  const res = await fetch(OPENROUTER_API_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type':  'application/json',
      'HTTP-Referer':  'https://tryquickmind.com',
      'X-Title':       'QuickMind',
    },
    body: JSON.stringify({
      model,
      messages,
      tools,
      tool_choice: 'auto',
      max_tokens: 1024,
      stream: false,
      usage: { include: true },
      // Per-caller overrides (agent/stepLoop.js: more room, less thinking).
      ...extra,
      // Last, so no override can drop them: the no-training terms. These
      // prompts carry calendar events and Drive files (../providerPrivacy).
      provider: privateProvider(extra.provider),
    }),
    signal: AbortSignal.timeout(Math.max(500, timeoutMs)),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    const userErr = userKeyFailure(auth, res.status, errBody);
    if (userErr) throw userErr;
    throw Object.assign(new Error(`OpenRouter error ${res.status}: ${scrub(errBody.slice(0, 200))}`), { status: res.status });
  }
  noteUserKeyOk(auth);
  return res.json();
}

/**
 * Run the Google READ tool loop for one command.
 *
 * @param {object} p
 * @param {string} p.userId
 * @param {string} p.command      the user's question, verbatim
 * @param {string} p.userNowStr   user-local "now" string (for relative-date math)
 * @param {number} [p.deadlineMs=6000]  total budget for the whole loop
 * @returns {Promise<{lines: string[], toolsUsed: string[]}|null>}
 *          null → no google token, no tool was used, or any failure (fail open)
 */
async function runGoogleReadTools({ userId, command, userNowStr, deadlineMs = 6000 } = {}) {
  try {
    const token = await getToken(userId, 'google');
    if (!token) return null;

    const model = _toolModel();
    const deadline = Date.now() + deadlineMs;
    const lines = [];
    const toolsUsed = [];

    const messages = [
      {
        role: 'system',
        content: GOOGLE_RESTRICTED_READS
          ? `You gather Google data (Gmail, Google Calendar, Google Drive) to answer the user's question. Call the tools with precise parameters — exact Gmail operators, concrete ISO datetimes, the distinctive words of a file's name for Drive. For a question about what a Drive file SAYS, search for it, then read the best match with readDriveFile. Today is ${userNowStr || new Date().toUTCString()}; convert relative dates ("tomorrow", "next Tuesday", "last week") yourself before calling. Use as few tool calls as possible. After gathering the data, reply DONE.`
          // Gmail and Drive reads are switched off (googleScopes.js).
          : `You gather Google Calendar data to answer the user's question. Call the tool with concrete ISO datetimes. Today is ${userNowStr || new Date().toUTCString()}; convert relative dates ("tomorrow", "next Tuesday", "last week") yourself before calling. Use as few tool calls as possible. After gathering the data, reply DONE.`,
      },
      { role: 'user', content: String(command || '') },
    ];

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      const remaining = deadline - Date.now();
      if (remaining <= 300) break; // out of budget — use what we have

      const data = await _toolCompletion(model, messages, remaining);
      const msg = data.choices?.[0]?.message;

      // Real provider accounting when present; char-estimate fallback otherwise.
      // countRequest:false — the surrounding command is the billed "request".
      meterLLM(userId, {
        model,
        endpoint: 'google-tools',
        usage: data.usage || undefined,
        inputText: messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n'),
        outputText: (msg?.content || '') + JSON.stringify(msg?.tool_calls || ''),
        countRequest: false,
      });

      const calls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
      if (!calls.length) break; // model is done gathering

      messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });

      for (const tc of calls) {
        const name = tc.function?.name;
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch { /* leave {} — tool validates */ }

        let content;
        try {
          if (!GOOGLE_RESTRICTED_READS && RESTRICTED_READ_TOOLS.has(name)) {
            // Not offered, but a model can still name a tool it was never
            // given. The token lacks the scope anyway; refuse before calling.
            content = JSON.stringify({ error: `${name} is not available` });
          } else if (name === 'searchGmail') {
            const rows = await searchGmail(token, args);
            lines.push(..._fmtGmailLines(args.query, rows));
            content = JSON.stringify(rows);
          } else if (name === 'listCalendarEvents') {
            const rows = await listCalendarEvents(token, args);
            lines.push(..._fmtCalendarLines(args, rows));
            content = JSON.stringify(rows);
          } else if (name === 'searchDrive') {
            const rows = await searchDrive(token, args);
            lines.push(..._fmtDriveSearchLines(args.query, rows));
            content = JSON.stringify(rows);
          } else if (name === 'readDriveFile') {
            const f = await readDriveFile(token, args);
            lines.push(..._fmtDriveFileLines(f));
            // The tool model only needs to know it has the text, not re-read it.
            content = JSON.stringify({ id: f.id, name: f.name, kind: f.kind, chars: f.text.length, truncated: f.truncated, note: f.note });
          } else {
            content = JSON.stringify({ error: `unknown tool: ${name}` });
          }
          if (KNOWN_TOOLS.has(name)) toolsUsed.push(name);
        } catch (e) {
          // Clean tool errors go back to the model (it may retry with better
          // params in the next round); the loop itself stays alive.
          logger.warn('google-tools', `${name} failed: ${e.message}`);
          content = JSON.stringify({ error: e.message });
        }
        messages.push({ role: 'tool', tool_call_id: tc.id, content });
      }
    }

    if (!toolsUsed.length) return null; // nothing fetched — fall back to normal path
    return { lines: lines.slice(0, MAX_LINES), toolsUsed: [...new Set(toolsUsed)] };
  } catch (e) {
    // Fail open — never break the command over a data-gathering failure.
    logger.warn('google-tools', `runGoogleReadTools failed: ${e.message}`);
    return null;
  }
}

module.exports = {
  runGoogleReadTools,
  // Shared with the multi-step loop (server/agent/stepLoop.js): one completion
  // call, one sanitiser, one set of Google line formats.
  _internal: { _toolCompletion, _toolModel, _sanitizeField, _fmtCalendarLines },
};

'use strict';
/**
 * aiAppsTools — what each MCP tool means, in terms of the QuickMind API, and
 * how its answer reads to the model that asked (ADR 0014).
 *
 * Pure: the bridge (lib/aiAppsBridge.js) does the HTTP and the checks; this is
 * the mapping, tested directly. The tool list itself lives in
 * mcp/server-core.js, which is the one both the bridge and the launched
 * process read, so the names and categories cannot drift.
 */

const { toolByName } = require('../mcp/server-core');

const _q = (o) => {
  const parts = [];
  for (const [k, v] of Object.entries(o)) {
    if (v === undefined || v === null || v === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
};
const _id = (v) => encodeURIComponent(String(v || '').trim().slice(0, 100));
const _lim = (v) => (Number.isFinite(Number(v)) ? Math.floor(Number(v)) : undefined);

/** Tool call → API path. null for an unknown tool. */
function toolPath(name, args = {}) {
  const a = args || {};
  switch (name) {
    case 'search_memory': return `/api/ai-apps/memory/search${_q({ query: String(a.query || '').slice(0, 500), limit: _lim(a.limit) })}`;
    case 'list_meetings': return `/api/ai-apps/meetings${_q({ query: a.query, since: a.since, limit: _lim(a.limit) })}`;
    case 'get_meeting':   return `/api/ai-apps/meetings/${_id(a.id)}${a.include_transcript ? '?transcript=1' : ''}`;
    case 'list_notes':    return `/api/ai-apps/notes${_q({ query: a.query, limit: _lim(a.limit) })}`;
    case 'get_note':      return `/api/ai-apps/notes/${_id(a.id)}`;
    case 'list_commands': return `/api/ai-apps/commands${_q({ query: a.query, limit: _lim(a.limit) })}`;
    case 'get_command':   return `/api/ai-apps/commands/${_id(a.id)}`;
    default: return null;
  }
}

function _date(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d) ? '' : d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/** API answer → the text the model reads. */
function formatResult(name, data) {
  const d = data || {};
  switch (name) {
    case 'search_memory': {
      const rows = Array.isArray(d.results) ? d.results : [];
      if (!rows.length) return 'Nothing in QuickMind’s memory matches that.';
      return rows.map((r) => `- ${r.kind === 'excerpt' ? '(from a past conversation or meeting) ' : ''}${r.text}`).join('\n');
    }
    case 'list_meetings': {
      const rows = Array.isArray(d.meetings) ? d.meetings : [];
      if (!rows.length) return 'No meetings found.';
      return rows.map((m) => {
        const meta = [_date(m.started_at), `${m.duration_min} min`, (m.participants || []).join(', ')].filter(Boolean).join(' · ');
        return `- **${m.title}** — ${meta} · id: \`${m.id}\`${m.summary ? `\n  ${m.summary}` : ''}`;
      }).join('\n');
    }
    case 'list_notes': {
      const rows = Array.isArray(d.notes) ? d.notes : [];
      if (!rows.length) return 'No notes found.';
      return rows.map((n) => `- **${n.title}** (updated ${_date(n.updated_at)}) · id: \`${n.id}\`${n.snippet ? `\n  ${n.snippet}` : ''}`).join('\n');
    }
    case 'list_commands': {
      const rows = Array.isArray(d.commands) ? d.commands : [];
      if (!rows.length) return 'No past commands found.';
      return rows.map((c) => {
        const from = c.source && c.source !== 'quickmind' ? `, imported from ${c.source}` : '';
        return `- **${c.title}** (updated ${_date(c.updated_at)}, ${c.messages} messages${from}) · id: \`${c.id}\``;
      }).join('\n');
    }
    case 'get_meeting':
    case 'get_note':
    case 'get_command':
      return String(d.document || '(empty)');
    default:
      return JSON.stringify(d);
  }
}

/** A failed API call, as a sentence the model can relay to the user. */
function errorText(err) {
  const status = err && err.statusCode;
  const body = (err && err.body) || {};
  if (err && (err.name === 'AuthExpiredError' || status === 401)) return 'Sign in to QuickMind on this computer, then try again.';
  if (status === 403 && body.code === 'plan_required') {
    return 'Using QuickMind in Claude and other AI apps needs QuickMind Pro or Max. Upgrade in QuickMind → Settings → Subscription.';
  }
  if (status === 404) return body.error || 'Not found — the id may be wrong, or it was deleted.';
  if (status === 429 || status === 503) return body.error || 'QuickMind is busy — try again in a minute.';
  if (!status) return 'QuickMind can’t reach its server right now. Check the connection and try again.';
  return body.error || `QuickMind couldn’t complete that (error ${status}).`;
}

/**
 * May this account use AI apps, and if not, WHY — from the /api/subscription
 * answer (null when it could not be read). Fail closed: anything but
 * `aiApps: true` is not allowed. The reason only picks the words on screen,
 * because a paying user must never be told to upgrade over a failure of ours:
 *   plan        the plan does not include it              → Upgrade
 *   unverified  the subscription could not be read         → Try again
 *   server      a paid plan, but the server predates the flag (a desktop
 *               build running ahead of its API deploy)      → Try again
 */
function accessFrom(sub) {
  if (!sub || typeof sub !== 'object') return { allowed: false, reason: 'unverified', plan: null };
  const plan = String(sub.plan || 'free').toLowerCase();
  if (sub.aiApps === true) return { allowed: true, reason: 'ok', plan };
  if (sub.aiApps === undefined && (plan === 'pro' || plan === 'max')) return { allowed: false, reason: 'server', plan };
  return { allowed: false, reason: 'plan', plan };
}

/** Which category a tool belongs to (for the user's on/off switches). */
function categoryOf(name) {
  const t = toolByName(name);
  return t ? t.category : null;
}

module.exports = { toolPath, formatResult, errorText, categoryOf, accessFrom };

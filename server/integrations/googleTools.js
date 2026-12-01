'use strict';

/**
 * integrations/googleTools.js — Query-directed Google READ tools (Gmail,
 * Calendar, Drive).
 *
 * The blind prefetch (fetchGoogleContext) grabs "next 7 days + recent inbox"
 * whether or not that answers the question. These two tools instead fetch
 * EXACTLY what a question needs — a Gmail search with real operators, or a
 * calendar window the model picked itself ("next Tuesday" → concrete ISO
 * bounds). They are executed by the tool loop in integrations/toolLoop.js.
 *
 * READ-ONLY by design: the write side (send_email, calendar mutations) lives
 * in integrations/actions.js and is confirm-first — nothing here changes that.
 *
 * Rules:
 * - 3.5s timeout per API call (TOOL_TIMEOUT_MS)
 * - throw clean Errors on failure — the tool loop converts them into tool
 *   results the model can see (and the whole loop fails open)
 */

const { apiFetch } = require('./dataFetchers');

const TOOL_TIMEOUT_MS = 3500;

// ── Tool schemas (OpenAI function-calling format) ─────────────────────────────
// Kept strict-JSON so tests can JSON.parse the literal straight out of this
// source file. Parameter descriptions matter: they are what teaches the model
// Gmail's q syntax and the calendar's ISO datetime expectations.
const TOOL_SCHEMAS = [
  {
    "type": "function",
    "function": {
      "name": "searchGmail",
      "description": "Search the user's Gmail and return matching messages (sender, subject, date, snippet). Use for any question about the user's email: finding a specific message, invoices/receipts, who sent something, whether something arrived.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Gmail search query. Supports Gmail operators: from:, to:, subject:, after:YYYY/MM/DD, before:YYYY/MM/DD, newer_than:7d, has:attachment, is:unread, OR, plus plain keywords. Examples: 'from:dana subject:SOW', 'invoice after:2026/03/01 before:2026/04/01'. Prefer precise operators over bare keywords."
          },
          "max": {
            "type": "integer",
            "description": "Maximum messages to return (1-20). Default 8."
          }
        },
        "required": ["query"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "listCalendarEvents",
      "description": "List events on the user's primary Google Calendar between two datetimes. Use for any question about the user's schedule: what's on a given day/week, upcoming meetings, whether a time slot is free or busy.",
      "parameters": {
        "type": "object",
        "properties": {
          "timeMin": {
            "type": "string",
            "description": "Window start as an ISO 8601 datetime WITH offset or Z, e.g. '2026-08-13T00:00:00-04:00'. Compute concrete dates yourself from the user's local 'today' (given in the system prompt) — e.g. 'tomorrow' or 'next Tuesday' must become a real date."
          },
          "timeMax": {
            "type": "string",
            "description": "Window end as an ISO 8601 datetime WITH offset or Z. For 'tomorrow' use the end of that day; for 'next week' the end of that week."
          },
          "query": {
            "type": "string",
            "description": "Optional free-text filter matched against event title/description/attendees (e.g. 'dentist', 'Dana'). Omit to list everything in the window."
          },
          "max": {
            "type": "integer",
            "description": "Maximum events to return (1-25). Default 15."
          }
        },
        "required": ["timeMin", "timeMax"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "searchDrive",
      "description": "Search the user's Google Drive for files by name and content. Returns each match's id, name, type, last-modified date and link. Use for questions about a document, deck, spreadsheet or file in the user's Drive.",
      "parameters": {
        "type": "object",
        "properties": {
          "query": {
            "type": "string",
            "description": "Words to look for in file names and text, e.g. 'Q3 deck', 'onboarding', 'hiring plan'. Plain words only, no operators."
          },
          "max": {
            "type": "integer",
            "description": "Maximum files to return (1-15). Default 8."
          }
        },
        "required": ["query"]
      }
    }
  },
  {
    "type": "function",
    "function": {
      "name": "readDriveFile",
      "description": "Read the text of one Google Drive file by id (from searchDrive): Google Docs and Slides as text, Sheets as CSV, and plain-text files. Returns the file's name and text, cut to a length limit.",
      "parameters": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string",
            "description": "The file id from searchDrive."
          }
        },
        "required": ["id"]
      }
    }
  }
];

// The schemas the model is actually offered. searchGmail, searchDrive and
// readDriveFile need a RESTRICTED scope, which is switched off
// (googleScopes.js), so only the calendar tool is offered until it is back on.
const { GOOGLE_RESTRICTED_READS, RESTRICTED_READ_TOOLS } = require('./googleScopes');
const ACTIVE_TOOL_SCHEMAS = GOOGLE_RESTRICTED_READS
  ? TOOL_SCHEMAS
  : TOOL_SCHEMAS.filter((t) => !RESTRICTED_READ_TOOLS.has(t.function.name));

// ── Tools ─────────────────────────────────────────────────────────────────────

/**
 * Search Gmail: list matching message ids, then fetch each message's headers
 * (From/Subject/Date) + snippet in parallel.
 * @returns {Promise<Array<{id, from, subject, date, snippet}>>}
 */
async function searchGmail(token, { query, max = 8 } = {}) {
  if (!query || typeof query !== 'string') throw new Error('searchGmail: query is required');
  const cap = Math.max(1, Math.min(parseInt(max, 10) || 8, 20));
  const auth = { Authorization: `Bearer ${token}` };

  const listRes = await apiFetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=${cap}`,
    { headers: auth, timeout: TOOL_TIMEOUT_MS }
  );
  if (listRes.status === 0) throw new Error(`Gmail search timed out or failed (${listRes.error || 'network'})`);
  if (listRes.status !== 200) throw new Error(`Gmail search failed (HTTP ${listRes.status})`);

  const ids = (listRes.data.messages || []).map(m => m.id).slice(0, cap);
  if (!ids.length) return [];

  const details = await Promise.all(ids.map(id =>
    apiFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date`,
      { headers: auth, timeout: TOOL_TIMEOUT_MS }
    )
  ));

  const rows = [];
  for (const d of details) {
    if (d.status !== 200) continue;
    const hdrs    = d.data.payload?.headers || [];
    const from    = hdrs.find(h => h.name === 'From')?.value    || '';
    const subject = hdrs.find(h => h.name === 'Subject')?.value || '(no subject)';
    const date    = hdrs.find(h => h.name === 'Date')?.value    || '';
    const snippet = (d.data.snippet || '')
      .replace(/&#39;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"')
      .slice(0, 240);
    rows.push({ id: d.data.id, from, subject, date, snippet });
  }
  return rows;
}

/**
 * List primary-calendar events in [timeMin, timeMax], optionally filtered by q.
 * @returns {Promise<Array<{id, title, start, end, location?, attendees}>>}
 */
async function listCalendarEvents(token, { timeMin, timeMax, query, max = 15 } = {}) {
  if (!timeMin || !timeMax) throw new Error('listCalendarEvents: timeMin and timeMax are required');
  const cap = Math.max(1, Math.min(parseInt(max, 10) || 15, 25));

  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy:      'startTime',
    timeMin:      String(timeMin),
    timeMax:      String(timeMax),
    maxResults:   String(cap),
  });
  if (query && typeof query === 'string') params.set('q', query);

  const res = await apiFetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: TOOL_TIMEOUT_MS }
  );
  if (res.status === 0) throw new Error(`Calendar list timed out or failed (${res.error || 'network'})`);
  if (res.status !== 200) throw new Error(`Calendar list failed (HTTP ${res.status})`);

  return (res.data.items || []).slice(0, cap).map(e => {
    const row = {
      id:    e.id,
      title: e.summary || 'Untitled',
      start: e.start?.dateTime || e.start?.date || '',
      end:   e.end?.dateTime   || e.end?.date   || '',
      attendees: (e.attendees || [])
        .map(a => a.displayName || (a.email || '').split('@')[0])
        .filter(Boolean)
        .slice(0, 10),
    };
    if (e.location) row.location = String(e.location).slice(0, 120);
    return row;
  });
}

/**
 * Primary-calendar events in [timeMin, timeMax] as Google returns them, with
 * only the fields the menu bar needs (join link, the user's own response,
 * the event page). Shaped by upcomingMeetings.js, not here. Google's timeMin
 * bounds an event's END, so a meeting already under way is included.
 */
async function fetchCalendarItems(token, { timeMin, timeMax, max = 25 } = {}) {
  if (!timeMin || !timeMax) throw new Error('fetchCalendarItems: timeMin and timeMax are required');
  const params = new URLSearchParams({
    singleEvents: 'true',
    orderBy:      'startTime',
    timeMin:      String(timeMin),
    timeMax:      String(timeMax),
    maxResults:   String(Math.max(1, Math.min(parseInt(max, 10) || 25, 50))),
    fields:       'items(id,status,summary,start,end,eventType,htmlLink,hangoutLink,location,description,attendees(self,responseStatus),conferenceData(entryPoints(entryPointType,uri)))',
  });
  const res = await apiFetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: 6000 }
  );
  if (res.status === 0) throw new Error(`Calendar list timed out or failed (${res.error || 'network'})`);
  if (res.status !== 200) { const e = new Error(`Calendar list failed (HTTP ${res.status})`); e.status = res.status; throw e; }
  return Array.isArray(res.data && res.data.items) ? res.data.items : [];
}

// ── Google Drive (drive.readonly) ─────────────────────────────────────────────

const DRIVE_TEXT_MAX = 12000;   // chars of a file handed to the model

const { DRIVE_EXPORT, TEXT_MIME_RE, DRIVE_ID_RE, driveQuery, driveKind } = require('./driveUtil');

/** GET returning text (exports and media are not JSON). */
async function _fetchText(url, token) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TOOL_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ctrl.signal });
    const text = await res.text();
    return { status: res.status, text };
  } catch (e) {
    return { status: 0, text: '', error: e.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Search Drive by name and content.
 * @returns {Promise<Array<{id, name, kind, modified, link}>>}
 */
async function searchDrive(token, { query, max = 8 } = {}) {
  if (!query || typeof query !== 'string' || !query.trim()) throw new Error('searchDrive: query is required');
  const cap = Math.max(1, Math.min(parseInt(max, 10) || 8, 15));
  const params = new URLSearchParams({
    q: driveQuery(query),
    pageSize: String(cap),
    fields: 'files(id,name,mimeType,modifiedTime,webViewLink)',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
    spaces: 'drive',
  });
  const res = await apiFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: TOOL_TIMEOUT_MS });
  if (res.status === 0) throw new Error(`Drive search timed out or failed (${res.error || 'network'})`);
  if (res.status === 403) throw new Error('Drive search not allowed — reconnect Google in QuickMind to grant Drive access');
  if (res.status !== 200) throw new Error(`Drive search failed (HTTP ${res.status})`);
  return (res.data.files || []).slice(0, cap).map((f) => ({
    id: f.id,
    name: f.name || 'Untitled',
    kind: driveKind(f.mimeType),
    modified: f.modifiedTime || '',
    link: f.webViewLink || '',
  }));
}

/**
 * Read one file's text. Google Docs/Slides → text, Sheets → CSV (first sheet),
 * text files as-is. Other types return the name and a note, never bytes.
 * @returns {Promise<{id, name, kind, link, text, truncated, note?}>}
 */
async function readDriveFile(token, { id } = {}) {
  if (!id || typeof id !== 'string' || !DRIVE_ID_RE.test(id)) throw new Error('readDriveFile: a valid file id is required');
  const metaRes = await apiFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?fields=id,name,mimeType,size,webViewLink&supportsAllDrives=true`,
    { headers: { Authorization: `Bearer ${token}` }, timeout: TOOL_TIMEOUT_MS });
  if (metaRes.status === 0) throw new Error(`Drive file lookup timed out or failed (${metaRes.error || 'network'})`);
  if (metaRes.status === 404) throw new Error('That Drive file was not found');
  if (metaRes.status !== 200) throw new Error(`Drive file lookup failed (HTTP ${metaRes.status})`);
  const meta = metaRes.data || {};
  const base = { id: meta.id || id, name: meta.name || 'Untitled', kind: driveKind(meta.mimeType), link: meta.webViewLink || '' };

  let url = null;
  const exportAs = DRIVE_EXPORT[meta.mimeType];
  if (exportAs) {
    url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(base.id)}/export?mimeType=${encodeURIComponent(exportAs)}`;
  } else if (TEXT_MIME_RE.test(meta.mimeType || '')) {
    if (Number(meta.size) > 2 * 1024 * 1024) return { ...base, text: '', truncated: false, note: 'This text file is too large to read.' };
    url = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(base.id)}?alt=media&supportsAllDrives=true`;
  } else {
    return { ...base, text: '', truncated: false, note: `QuickMind can't read the text of a ${base.kind} yet — only Google Docs, Sheets, Slides and text files.` };
  }
  const r = await _fetchText(url, token);
  if (r.status === 0) throw new Error(`Reading the Drive file timed out or failed (${r.error || 'network'})`);
  if (r.status !== 200) throw new Error(`Reading the Drive file failed (HTTP ${r.status})`);
  const text = String(r.text || '').replace(/\r\n/g, '\n').trim();
  return { ...base, text: text.slice(0, DRIVE_TEXT_MAX), truncated: text.length > DRIVE_TEXT_MAX };
}

module.exports = {
  searchGmail, listCalendarEvents, fetchCalendarItems, searchDrive, readDriveFile,
  driveQuery, driveKind, TOOL_SCHEMAS, ACTIVE_TOOL_SCHEMAS, TOOL_TIMEOUT_MS, DRIVE_TEXT_MAX,
};

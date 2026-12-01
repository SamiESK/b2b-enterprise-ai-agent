'use strict';

const express = require('express');
const authenticate = require('../middleware/authenticate');
// A company member's meeting write-ups, recorded for its admins (ADR 0037
// addendum 2026-11-06, phase 3).
const activity = require('../companyActivity');
// Meeting notes, summaries, polish and Keep run on the user's own AI key when
// they have one switched on (ADR 0022). Transcription stays on Deepgram.
const { withLlmAuth, withLlmAuthOrRefusal } = require('../llmAuth');
const { pool } = require('../db');
const { fastChatCompletionStream } = require('../aiServices');
const {
  extractMemoriesFromConversation, extractPreferencesFromConversation,
  saveMemories, saveChunks, extractAndSaveConversationSummary,
} = require('../memory');
const logger = require('../logger');
const { meetingTitle } = require('../meetingTitle');
const { checkPlanLimit } = require('../planGate');
const { checkQuota } = require('../usageMeter');

const router = express.Router();
router.use(authenticate);

// The transcript is NOT always diarized, and this prompt used to insist it was
// ("Given a diarized meeting transclript" — typo included) while seeding its
// schema with "Speaker 1" examples. On the local engines the far end can be a
// single label, "others", covering everybody: told the input was diarized, the
// model duly invented per-speaker attributions and handed decisions to people
// who were never distinguished. Describe the labels honestly and let it say
// when it does not know.
const MEETING_NOTES_PROMPT = `You are a meeting notes assistant. Given a meeting transcript, produce structured notes.

The transcript comes from automatic speech recognition and may be imperfect.
Speaker labels vary by how the meeting was captured:
- "Me" is the user who recorded the meeting.
- "Speaker 2", "Speaker 3", … are distinct other voices.
- "others" means EVERY remote participant shares one label — they were NOT told apart. When you see it, do not invent individual speakers: attribute to "others", or leave an owner null.
Never attribute a decision or an action item to a specific person unless the transcript names them or their own label says it.

Return ONLY valid JSON in this format:
{
  "summary": "2-4 sentence overview of what the meeting was about and what was decided",
  "notes": [ { "heading": "Topic name", "bullets": ["one point that matters"] } ],
  "key_decisions": ["decision 1", "decision 2"],
  "action_items": [
    { "task": "...", "owner": "Speaker 1 or name if mentioned", "deadline": "if specified, else null" }
  ],
  "topics_discussed": ["topic 1", "topic 2"],
  "notable_quotes": [
    { "speaker": "Speaker 1", "quote": "exact quote", "context": "why it matters" }
  ]
}

"notes" is the DISTILLED record of the meeting, not a play-by-play. A reader who was not there should get everything they need from it in under a minute:
- At most 6 sections, 2-4 bullets each. Fewer is better. One bullet is one sentence.
- A bullet earns its place only if it is a decision, an outcome, a concrete fact (a number, a name, a date, a constraint), a commitment, or an open question. Drop process narration ("the workflow involves…", "the process aims to…"), restatements, examples given to illustrate a point already captured, and anything that was merely discussed without a conclusion.
- When STRUCTURED NOTES taken live are provided, use them as a map of the topics — then keep only what still matters by the end of the meeting. Never copy them through.

If the meeting was less than 2 minutes or had minimal substance, return action_items and key_decisions as empty arrays.
Return ONLY the JSON — no markdown fencing, no explanation.`;

// Live (incremental) notes: maintained WHILE the meeting records. Given the notes
// so far plus the new transcript since the last tick, return the COMPLETE updated
// notes — growing them, not rewriting from scratch (so the live panel doesn't
// flicker). Sections-based to match the "topic heading + bullets" layout users
// expect from Teams/Copilot-style live notes.
const LIVE_NOTES_PROMPT = `You maintain LIVE meeting notes that GROW as a meeting unfolds in real time.

You are given the NOTES SO FAR (JSON, possibly empty) and the NEW TRANSCRIPT since the last update. Return the COMPLETE updated notes.

Rules:
- GROW the notes: add new bullets and new topic sections as they come up. Refine or merge an existing bullet when the new transcript clarifies it. Do NOT delete earlier content unless it was explicitly corrected or retracted in the meeting.
- Group bullets under short topical section headings (e.g. "Testing procedures", "QA process optimization"). Reuse an existing heading when the new discussion continues that topic; add a new section when a genuinely new topic starts.
- Bullets must be concise, factual, specific — capture names, numbers, and decisions. No filler, no meta ("the team discussed…" is fine only when it carries a real point).
- A bullet earns its place: a decision, a number, a name, a date, a commitment, an open question, or a fact the user will want to look up later — NOT a paraphrase of each sentence. Aim for 3-5 bullets per section; when a section grows past that, merge and tighten rather than append. These notes are read live AND kept afterwards, so density matters.
- Capture decisions and action items (with owner and deadline when stated) as they occur.
- Keep "summary" to 1-3 sentences describing the meeting so far.
- If little of substance has been said yet, keep arrays short or empty — never invent.

- Give the meeting a short, specific "title" (3-6 words) once there's enough to name it — refine it as the meeting develops. Until then use an empty string.
- KNOWN TERMS: when a "KNOWN TERMS" list is provided, those are the user's real product names, jargon, and people. The transcript comes from imperfect speech recognition — when it contains a garbled near-match of a known term (phonetically similar, e.g. "comical liberation" ≈ "chemical calibration", "H-fat" ≈ "HFATT"), write the CORRECT term in the notes, with its exact casing. Only correct clear near-matches — never force a known term onto unrelated words.
- LONG MEETINGS: as notes grow, CONSOLIDATE rather than expand — tighten older bullets, merge near-duplicates within a section, keep every section heading. You must NEVER return fewer sections than you were given, and never drop decisions or action items. Keep the total notes compact enough to always emit completely.

Return ONLY valid JSON in this exact shape (no markdown fencing, no prose):
{
  "title": "short meeting title (3-6 words), or empty string",
  "summary": "1-3 sentence rolling overview of the meeting so far",
  "sections": [ { "heading": "Topic name", "bullets": ["concise point"] } ],
  "decisions": ["decision"],
  "action_items": [ { "task": "...", "owner": "name / Speaker N / null", "deadline": "or null" } ]
}`;

// ── Resolve user ID ───────────────────────────────────────────────────────────

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

// ── Meeting payload bounds ────────────────────────────────────────────────────
// segments flows into the polish LLM, the summary prompt, and durable storage.
// A non-empty array alone is not enough — an oversized payload is a DoS/cost
// vector, so cap both the segment COUNT and the total serialized size.
const MEETING_SEGMENTS_MAX = parseInt(process.env.MEETING_SEGMENTS_MAX) || 5000;
const MEETING_SEGMENTS_MAX_BYTES = parseInt(process.env.MEETING_SEGMENTS_MAX_BYTES) || 8_000_000; // ~8MB serialized
// Absolute ceiling on billable STT seconds from ONE meeting — a client can't
// meter more than 24h of premium transcription regardless of what it reports.
const MEETING_STT_MAX_SECONDS = parseInt(process.env.MEETING_STT_MAX_SECONDS) || 86_400;

// Server-derived meeting duration (seconds) — the trustworthy basis for metering
// when the client's deepgramMinutes is absent or implausible. Prefers wall-clock
// (startedAt → endedAt); falls back to the last segment's end time, then to the
// client's durationSeconds.
function _deriveMeetingSeconds(startedAt, endedAt, segments, durationSeconds) {
  const t0 = startedAt ? Date.parse(startedAt) : NaN;
  const t1 = endedAt ? Date.parse(endedAt) : NaN;
  if (Number.isFinite(t0) && Number.isFinite(t1) && t1 > t0) {
    return (t1 - t0) / 1000;
  }
  if (Array.isArray(segments) && segments.length) {
    let maxEnd = 0;
    for (const s of segments) {
      const end = Number(s && (s.end ?? s.start));
      if (Number.isFinite(end) && end > maxEnd) maxEnd = end;
    }
    if (maxEnd > 0) return maxEnd;
  }
  const d = Number(durationSeconds);
  return Number.isFinite(d) && d > 0 ? d : 0;
}

// ── POST /api/meetings/live-notes — incremental notes WHILE recording ─────────
// Called on a cadence by the desktop during a meeting. Takes the running notes +
// the new transcript delta and returns the updated notes. Metered for cost but
// does NOT count against the meetings/day cap (enforced at start + /summarize) —
// one meeting must never read as hundreds of meetings.
function _parseLiveNotes(raw) {
  try {
    const s = String(raw || '');
    const m = s.match(/\{[\s\S]*\}/) || s.match(/\{[\s\S]*/);
    if (!m) return null;
    const { repairModelJson } = require('../jsonRepair');
    const p = repairModelJson(m[0]);
    return {
      title: typeof p.title === 'string' ? p.title.slice(0, 80) : '',
      summary: typeof p.summary === 'string' ? p.summary : '',
      sections: Array.isArray(p.sections)
        ? p.sections.filter(s => s && s.heading).map(s => ({
            heading: String(s.heading).slice(0, 120),
            bullets: Array.isArray(s.bullets) ? s.bullets.filter(b => typeof b === 'string' && b.trim()).map(b => b.trim()) : [],
          }))
        : [],
      decisions: Array.isArray(p.decisions) ? p.decisions.filter(d => typeof d === 'string' && d.trim()) : [],
      action_items: Array.isArray(p.action_items)
        ? p.action_items.filter(a => a && a.task).map(a => ({ task: String(a.task), owner: a.owner ?? null, deadline: a.deadline ?? null }))
        : [],
    };
  } catch { return null; }
}

router.post('/live-notes', withLlmAuth, async (req, res) => {
  const { notes, transcriptDelta } = req.body || {};
  if (!transcriptDelta || typeof transcriptDelta !== 'string' || !transcriptDelta.trim()) {
    return res.status(400).json({ error: 'transcriptDelta is required' });
  }
  try {
    const userId = await resolveUserId(req);
    // Per-user daily cost quota — this endpoint fires an LLM call every ~30s of a
    // live meeting, so an abusive client could run up unbounded cost. Gate before
    // any model work (plain JSON endpoint, so a real 429 reaches the client).
    const q = await checkQuota(userId);
    if (!q.ok) return res.status(429).json({ error: q.reason });
    const currentNotes = notes && typeof notes === 'object' ? notes : {};
    // Remote kill switch (PostHog flag) — the authoritative cost stop: even
    // clients that keep ticking get a cheap no-op instead of an LLM call.
    try {
      const { getFlag } = require('../analytics');
      if (!(await getFlag('live-meeting-notes', true, userId))) {
        return res.json({ notes: currentNotes, unchanged: true, disabled: true });
      }
    } catch { /* flag lookup must never block notes */ }
    // The user's dictionary (product names, jargon, people) — lets the notes
    // model normalize whisper's garbled near-matches to the real terms.
    let glossary = [];
    try {
      const { rows } = await pool.query('SELECT word FROM dictionary WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [userId]);
      glossary = rows.map(r => r.word).filter(Boolean);
    } catch { /* no dictionary — notes still work */ }
    const userMsg =
      (glossary.length ? `KNOWN TERMS: ${glossary.join(', ')}\n\n` : '') +
      `NOTES SO FAR (JSON):\n${JSON.stringify(currentNotes)}\n\n` +
      `NEW TRANSCRIPT SINCE LAST UPDATE:\n${String(transcriptDelta).slice(0, 12000)}`;

    let raw = '', modelId = null, usage = null;
    // COST: this endpoint fires every ~30s during a meeting and RE-EMITS the full
    // growing notes JSON each tick, so it is output-token dominated. gemini-2.5-flash
    // bills output at $2.50/1M — on a real light-user meeting that alone was ~$1.4/1M
    // blended. flash-lite ($0.40/1M output) does structured extraction just as well
    // here (the JSON repairer + anti-loss guards below already absorb any wobble) and
    // is ~5-6× cheaper on this token mix. Keep the one-shot final /summarize on the
    // stronger model — that's a single call per meeting, not a per-30s loop.
    // Override with MEETING_LIVE_NOTES_MODEL only if a specific meeting run needs it.
    const stream = fastChatCompletionStream(LIVE_NOTES_PROMPT, userMsg, {
      preferredModel: process.env.MEETING_LIVE_NOTES_MODEL || 'gemini-flash-lite',
    });
    for await (const chunk of stream) {
      if (typeof chunk === 'string') raw += chunk;
      else if (chunk && chunk.__modelId) modelId = chunk.__modelId;
      else if (chunk && chunk.__usage) usage = chunk.__usage;
    }

    // Meter cost only — this call never increments the meetings/day counter.
    try {
      const { meterLLM } = require('../usageMeter');
      const { CHORE_MODEL } = require('../llmClient');
      meterLLM(userId, { model: modelId || CHORE_MODEL, endpoint: 'meeting-live-notes', usage: usage || undefined, inputText: userMsg, outputText: raw, countRequest: false });
    } catch { /* metering never blocks live notes */ }

    let parsed = _parseLiveNotes(raw);
    if (!parsed) {
      try { require('../analytics').track(userId, 'live_notes_failed', { stage: 'parse', raw_chars: (raw || '').length }); } catch {}
    }
    // ── Anti-loss guards ─────────────────────────────────────────────────────
    // In long meetings the re-emitted notes can hit the completion token cap and
    // get CUT OFF mid-JSON. The tolerant repairer then salvages a valid PREFIX
    // (summary + first section) — which, if accepted, silently replaces an
    // hour of notes with a fragment. Two independent checks:
    //  1. visibly truncated output (no closing brace) is never trusted;
    //  2. notes must not SHRINK — fewer than 60% of the prior bullets means
    //     content was lost, so keep the prior notes and skip this tick.
    const _count = (n) => !n ? 0 :
      (n.sections || []).reduce((s, x) => s + ((x && x.bullets) || []).length, 0)
      + ((n.decisions || []).length) + ((n.action_items || []).length);
    if (parsed) {
      // "Truncated" must mean the JSON never got its closing brace — NOT that the
      // raw text has trailing junk. Models routinely wrap complete JSON in ```
      // fences or trail prose; the parser strips those via the strict {…} match, so
      // the guard must use the same test. (Checking raw endsWith '}' rejected
      // every fenced-but-complete tick after the first — notes froze mid-meeting.)
      const looksTruncated = !/\{[\s\S]*\}/.test(String(raw || ''));
      const prev = _count(currentNotes), next = _count(parsed);
      if ((looksTruncated && prev > 0) || (prev >= 8 && next < prev * 0.6)) {
        logger.warn('meeting', `live-notes tick rejected (${looksTruncated ? 'truncated output' : `shrank ${prev}→${next} bullets`}) — keeping prior notes`);
        try { require('../analytics').track(userId, 'live_notes_failed', { stage: looksTruncated ? 'truncated' : 'shrunk', prev_bullets: prev, next_bullets: next }); } catch {}
        parsed = null;
      }
    }
    // On any miss, return the prior notes so the live panel keeps what it had
    // instead of blanking out.
    return res.json(parsed ? { notes: parsed } : { notes: currentNotes, unchanged: true });
  } catch (e) {
    logger.warn('meeting', `live-notes failed: ${e.message}`);
    try { require('../analytics').track('server', 'live_notes_failed', { stage: 'request' }); } catch {}
    if (e && e.byok) return res.status(409).json({ error: e.message, code: e.code });
    return res.status(500).json({ error: 'live_notes_failed' });
  }
});

// ── POST /api/meetings/summarize — summarize a meeting transcript ─────────────

// Sanitize the client-provided final live-notes state before persisting: same
// shape the live-notes endpoint produces, with hard caps so a hostile/buggy
// client can't stuff unbounded JSON into the row.
function _sanitizeLiveNotes(n) {
  if (!n || typeof n !== 'object') return null;
  try {
    const out = {
      title: typeof n.title === 'string' ? n.title.slice(0, 80) : '',
      summary: typeof n.summary === 'string' ? n.summary.slice(0, 2000) : '',
      sections: Array.isArray(n.sections)
        ? n.sections.filter(s => s && s.heading).slice(0, 40).map(s => ({
            heading: String(s.heading).slice(0, 120),
            bullets: Array.isArray(s.bullets)
              ? s.bullets.filter(b => typeof b === 'string' && b.trim()).slice(0, 60).map(b => b.trim().slice(0, 500))
              : [],
          }))
        : [],
      decisions: Array.isArray(n.decisions)
        ? n.decisions.filter(d => typeof d === 'string' && d.trim()).slice(0, 40).map(d => d.slice(0, 500))
        : [],
      action_items: Array.isArray(n.action_items)
        ? n.action_items.filter(a => a && a.task).slice(0, 40).map(a => ({
            task: String(a.task).slice(0, 500),
            owner: a.owner != null ? String(a.owner).slice(0, 80) : null,
            deadline: a.deadline != null ? String(a.deadline).slice(0, 80) : null,
          }))
        : [],
    };
    return (out.sections.length || out.decisions.length || out.action_items.length) ? out : null;
  } catch { return null; }
}

// Run the meeting-notes LLM over a transcript and parse its JSON output.
// Shared by /summarize (first pass) and /:id/resummarize (recovery pass after
// an LLM/billing failure left a meeting saved with an empty summary).
async function _generateMeetingNotes(userId, transcriptText, cleanNotes) {
  let rawJson = '';
  let byokCode = null;          // the user's own AI key failed: why, for the client (ADR 0022)
  let _summaryModelId = null;   // the model that ACTUALLY answered (incl. routing/fallback)
  let _summaryUsage = null;     // provider's real accounting for exact metering
  try {
    // The live notes (when present) are structured, human-verified-in-passing
    // context — feeding them in makes the executive summary sharper and keeps
    // it consistent with the detailed notes shown below it.
    const _notesCtx = cleanNotes
      ? `\n\nSTRUCTURED NOTES taken live during the meeting (reliable — keep the summary consistent with them):\n${JSON.stringify(cleanNotes)}`
      : '';
    const stream = fastChatCompletionStream(
      MEETING_NOTES_PROMPT,
      `Summarize this meeting transcript:\n\n${transcriptText}${_notesCtx}`,
      // A company's admins may choose this task's model (companyModels, 'long').
      { preferredModel: process.env.MEETING_SUMMARY_MODEL || 'gemini-flash', task: 'long' }
    );
    for await (const chunk of stream) {
      if (typeof chunk === 'string') rawJson += chunk;
      else if (chunk && chunk.__modelId) _summaryModelId = chunk.__modelId; // {__modelUsed} meta
      else if (chunk && chunk.__usage) _summaryUsage = chunk.__usage;       // real tokens + billed cost
    }
  } catch (sumErr) {
    logger.error('meeting', `Summary generation failed — saving transcript without summary: ${sumErr.message}`);
    if (sumErr && sumErr.byok) byokCode = sumErr.code;
    try { require('../analytics').track(userId, 'summary_failed', { stage: 'llm' }); } catch {}
  }

  // Meter the summary LLM per-user. It streams via fastChatCompletionStream, so
  // it bypasses llmClient's central metering — record it explicitly here, priced
  // by the model the router actually chose (not a hard-coded assumption).
  // Not when the user's own key refused it: that call never ran, and metering
  // the transcript would show a charge on their key that never happened.
  if (!byokCode) {
    try {
      const { meterLLM } = require('../usageMeter');
      const { CHORE_MODEL } = require('../llmClient');
      meterLLM(userId, { model: _summaryModelId || CHORE_MODEL, endpoint: 'meeting-summary', usage: _summaryUsage || undefined, inputText: transcriptText, outputText: rawJson, countRequest: false });
    } catch (e) { /* metering never blocks the meeting save */ }
  }

  // Parse the JSON response
  let summary = '', keyDecisions = [], actionItems = [], topicsDiscussed = [], notableQuotes = [], notesSections = null;
  let parseFailed = false;
  try {
    // Extract JSON from potential markdown fencing. repairModelJson also
    // salvages truncated output (stream cut mid-array left unbalanced JSON and
    // the whole summary was dropped — "Expected ',' or ']' at position N").
    const { repairModelJson } = require('../jsonRepair');
    // Strict match first (trims trailing prose); open-ended fallback catches
    // truncated output that never got its closing brace.
    const jsonMatch = rawJson.match(/\{[\s\S]*\}/) || rawJson.match(/\{[\s\S]*/);
    if (jsonMatch) {
      const parsed = repairModelJson(jsonMatch[0]);
      summary = parsed.summary || '';
      keyDecisions = parsed.key_decisions || [];
      actionItems = parsed.action_items || [];
      topicsDiscussed = parsed.topics_discussed || [];
      notableQuotes = parsed.notable_quotes || [];
      notesSections = Array.isArray(parsed.notes) ? parsed.notes : null;   // the distilled record (meetingNotesDistill.js)
    }
  } catch (parseErr) {
    logger.warn('meeting', `Failed to parse meeting summary JSON: ${parseErr.message}`);
    parseFailed = true;
    // Try to extract just the summary value with a simpler regex
    const summaryMatch = rawJson.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (summaryMatch) {
      summary = summaryMatch[1].replace(/\\"/g, '"').replace(/\\n/g, ' ');
    } else {
      // Last resort: strip JSON artifacts and use as plain text
      summary = rawJson.replace(/[{}"[\]]/g, '').replace(/summary\s*:/i, '').trim().slice(0, 500);
    }
  }
  return { summary, keyDecisions, actionItems, topicsDiscussed, notableQuotes, notesSections, parseFailed, byokCode };
}

// The transcript is saved whatever happens to the notes, so a key that cannot
// be used does not stop this request: its AI calls fail with the key's code
// instead, and the response says so in summary_error_code (ADR 0022).
router.post('/summarize', activity.track('meeting'), withLlmAuthOrRefusal, async (req, res) => {
  const { segments, startedAt, endedAt, durationSeconds, appContext, deepgramMinutes, liveNotes } = req.body || {};

  if (!segments || !Array.isArray(segments) || segments.length === 0) {
    return res.status(400).json({ error: 'segments array is required' });
  }
  // Bound the payload BEFORE any LLM/storage work — an unbounded segments array
  // is a DoS/cost vector (it flows into the polish + summary LLMs and durable
  // storage). Cap both the count and the total serialized size.
  if (segments.length > MEETING_SEGMENTS_MAX) {
    return res.status(413).json({ error: `Too many segments (max ${MEETING_SEGMENTS_MAX})` });
  }
  let _segBytes = 0;
  try { _segBytes = Buffer.byteLength(JSON.stringify(segments)); } catch { _segBytes = Infinity; }
  if (_segBytes > MEETING_SEGMENTS_MAX_BYTES) {
    return res.status(413).json({ error: 'Meeting transcript payload too large' });
  }

  let _txn = null;
  try {
    const userId = await resolveUserId(req);

    // Server-side plan gate. The desktop enforces meeting caps in the UI, but the
    // server must not TRUST that — without this, a modified client gets unlimited
    // free meetings (and their summary-LLM cost). Counted against meetings/day.
    const _gate = await checkPlanLimit(userId, 'meeting');
    if (!_gate.ok) {
      logger.warn('meeting', `summarize blocked by plan gate for ${userId}: ${_gate.code}`);
      return res.status(403).json({ error: _gate.reason, code: _gate.code });
    }

    // One meeting = one transaction. The summary LLM (meterLLM below) and the
    // Deepgram transcription minutes (meterSTT below) both auto-attach to this
    // txn via AsyncLocalStorage, so a meeting rolls up to a SINGLE
    // usage_transactions row that reads "X transcription min + Y AI credits" —
    // exactly how a per-user meeting cost should be inspected.
    const { startTxn } = require('../usageMeter');
    _txn = startTxn({ label: 'meeting', userId, kind: 'meeting', endpoint: 'meeting' });

    // Polish pass FIRST (cheap chore-model cleanup: misheard jargon fixed from
    // the user's dictionary, punctuation, stutters — never invents content, and
    // falls back to the raw segments on any failure). Everything downstream —
    // the summary prompt, the saved transcript, speaker labels — uses the
    // polished text, so the notes and the displayed transcript match.
    let finalSegments = segments;
    try {
      let glossary = [];
      try {
        const { rows } = await pool.query('SELECT word FROM dictionary WHERE user_id = $1 ORDER BY created_at DESC LIMIT 150', [userId]);
        glossary = rows.map(r => r.word).filter(Boolean);
      } catch { /* no dictionary — polish still helps punctuation/stutters */ }
      const { polishTranscript } = require('../transcriptPolish');
      finalSegments = await polishTranscript(segments, { userId, glossary, appContext });
    } catch (e) { logger.warn('meeting', `polish skipped: ${e.message}`); }

    // Build transcript text from the (polished) segments
    const transcriptText = finalSegments.map(s => {
      const time = s.start ? `[${_formatTime(s.start)}]` : '';
      return `${time} ${s.speaker}: ${s.text}`;
    }).join('\n');

    logger.info('meeting', `Summarizing meeting: ${finalSegments.length} segments, ${durationSeconds}s, app: ${appContext || 'unknown'}`);

    // Generate the summary via fastChatCompletionStream. Default model is
    // Gemini Flash: meeting summaries were pinned to Sonnet — the priciest
    // routine call in the app (~$0.05 per 1h meeting vs ~$0.006 on Flash) —
    // and long-context structured JSON summarization is exactly Flash's
    // strength. MEETING_SUMMARY_MODEL (an OPENROUTER.models key, e.g.
    // 'claude-sonnet') reverts it in one env change. Wrapped in try/catch so a
    // model/billing failure NEVER loses the meeting — we still save the
    // transcript with whatever summary we got (previously a failed summary
    // threw before the INSERT, so meetings were silently dropped).
    const _cleanLive = _sanitizeLiveNotes(liveNotes);
    const { summary, keyDecisions, actionItems, topicsDiscussed, notableQuotes, notesSections, parseFailed: _summaryParseFailed, byokCode: _summaryByokCode } =
      await _generateMeetingNotes(userId, transcriptText, _cleanLive);
    // The saved "Notes" are the DISTILLED sections from the full transcript,
    // not the live log — which is built to grow and never shrink, and read as
    // sixty bullets of play-by-play. Hard caps either way; the live notes are
    // the fallback when the model gave nothing usable (meetingNotesDistill.js).
    const { distillNotes } = require('../meetingNotesDistill');
    const savedNotes = distillNotes(notesSections, _cleanLive);
    if (savedNotes) logger.info('meeting', `notes distilled from ${savedNotes.distilled}: ${savedNotes.sections.length} section(s), ${savedNotes.sections.reduce((n, s) => n + s.bullets.length, 0)} bullet(s)${_cleanLive ? ` (live had ${(_cleanLive.sections || []).length}/${(_cleanLive.sections || []).reduce((n, s) => n + s.bullets.length, 0)})` : ''}`);

    // Auto-generate speaker_names from the unique speaker labels in the segments.
    // Only the anonymous "Speaker N" labels are renumbered — "Me" is the user and
    // stays "Me" (numbering it turned the recorder into a stranger in their own
    // transcript), "others" is the un-split far end and stays plural. See
    // meetingSpeakers.js.
    const { autoSpeakerNames: _autoNames } = require('../meetingSpeakers');
    const autoSpeakerNames = _autoNames(finalSegments.map(s => s.speaker));

    // Save to database
    const { rows } = await pool.query(
      `INSERT INTO meetings (user_id, started_at, ended_at, duration_seconds, app_context, transcript_json, summary, key_decisions, action_items, topics_discussed, notable_quotes, deepgram_minutes, speaker_names, live_notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
       RETURNING id`,
      [
        userId,
        startedAt || new Date().toISOString(),
        endedAt || new Date().toISOString(),
        durationSeconds || 0,
        appContext || null,
        JSON.stringify(finalSegments),
        summary,
        JSON.stringify(keyDecisions),
        JSON.stringify(actionItems),
        JSON.stringify(topicsDiscussed),
        JSON.stringify(notableQuotes),
        deepgramMinutes || 0,
        JSON.stringify(autoSpeakerNames),
        JSON.stringify(savedNotes),
      ]
    );

    const meetingId = rows[0].id;
    logger.info('meeting', `Meeting saved: ${meetingId} — "${summary.slice(0, 80)}"`);
    // Product analytics — content-free (counts/durations/engine only).
    try {
      const { track } = require('../analytics');
      track(userId, 'meeting_summarized', {
        segments: finalSegments.length,
        duration_s: Number(durationSeconds) || 0,
        engine: (Number(deepgramMinutes) > 0) ? 'deepgram' : 'local',
        summary_parse_failed: _summaryParseFailed,
        action_items: actionItems.length,
        decisions: keyDecisions.length,
      });
    } catch { /* analytics never blocks a meeting save */ }

    // Meter the meeting's CLOUD audio into the usage table. Cloud meetings stream
    // from the desktop straight to Deepgram (ephemeral token), so this is the only
    // place the server learns the minutes. Billed at the streaming rate (premium).
    //
    // deepgramMinutes semantics: the desktop sends a NUMBER — the actual Deepgram
    // minutes, which is 0 for LOCAL (on-device) meetings that cost us nothing.
    // Only a client that doesn't send the field at all (legacy cloud build) falls
    // back to duration. The old `deepgramMinutes ? …` truthy check conflated 0
    // with absent, so every local meeting was billed as a FULL-duration premium
    // Deepgram stream — $0 of real cost draining the user's premium credit pool.
    try {
      const { meterSTT } = require('../usageMeter');
      // The client reports deepgramMinutes, but must not be trusted to under- or
      // over-report and skew the premium credit meter. Derive a trustworthy
      // duration server-side (wall-clock, then segment end, then durationSeconds).
      const _serverSeconds = _deriveMeetingSeconds(startedAt, endedAt, finalSegments, durationSeconds);
      const _dgm = Number(deepgramMinutes);
      // deepgramMinutes === 0 legitimately means a LOCAL (on-device) meeting that
      // cost us nothing — preserve it. Any finite non-negative value that is not
      // implausibly larger than the server-derived duration is honored (clamped);
      // an absent/NaN/negative/implausible value falls back to the server figure.
      let sttSeconds;
      if (Number.isFinite(_dgm) && _dgm >= 0
          && (_serverSeconds <= 0 || _dgm * 60 <= _serverSeconds * 1.1 + 60)) {
        sttSeconds = _dgm * 60;
      } else {
        sttSeconds = _serverSeconds;
      }
      // Absolute ceiling — one meeting can never meter more than the cap.
      sttSeconds = Math.max(0, Math.min(sttSeconds, MEETING_STT_MAX_SECONDS));
      if (sttSeconds > 0) meterSTT(userId, sttSeconds, { endpoint: 'meeting', kind: 'streaming' });
    } catch (e) { logger.warn('meeting', `STT metering failed: ${e.message}`); }

    // Roll the summary + transcription costs into one usage_transactions row.
    if (_txn) { const { flushTxn } = require('../usageMeter'); flushTxn(_txn).catch(() => {}); }

    res.json({
      id: meetingId,
      title: meetingTitle({ summary, topics_discussed: topicsDiscussed, app_context: appContext }),
      summary,
      key_decisions: keyDecisions,
      action_items: actionItems,
      topics_discussed: topicsDiscussed,
      notable_quotes: notableQuotes,
      speaker_names: autoSpeakerNames,
      // The transcript is saved either way, but an empty summary means the
      // notes LLM failed (model outage, provider credits, ...) — tell the
      // client so it can schedule a resummarize instead of believing the
      // meeting has no notes.
      summary_failed: !(summary || '').trim(),
      // Why, when it was the user's own AI key (rejected, out of credit, ...).
      ...(_summaryByokCode ? { summary_error_code: _summaryByokCode } : {}),
    });
  } catch (err) {
    logger.error('meeting', `Summarization failed: ${err.message}`);
    res.status(500).json({ error: 'Meeting summarization failed' });
  }
});

// ── POST /api/meetings/:id/resummarize — regenerate notes for a saved meeting ─
// A billing/model outage during /summarize saves the transcript with an EMPTY
// summary (deliberately — the transcript must never be lost). This endpoint
// heals those meetings once the model is reachable again. Idempotent: a meeting
// that already has a summary is returned as-is with zero LLM spend. Does NOT
// count against the meetings/day gate — the meeting was already counted when it
// was recorded.
router.post('/:id/resummarize', activity.track('meeting'), withLlmAuth, async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(
      'SELECT * FROM meetings WHERE id = $1 AND user_id = $2',
      [req.params.id, userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Meeting not found' });
    const meeting = rows[0];
    if ((meeting.summary || '').trim()) {
      return res.json({
        id: meeting.id, title: meetingTitle(meeting), summary: meeting.summary, key_decisions: meeting.key_decisions,
        action_items: meeting.action_items, topics_discussed: meeting.topics_discussed,
        notable_quotes: meeting.notable_quotes, already_summarized: true,
      });
    }
    const segments = Array.isArray(meeting.transcript_json) ? meeting.transcript_json : [];
    if (!segments.length) return res.status(400).json({ error: 'no_transcript', detail: 'Meeting has no transcript to summarize' });

    const { startTxn, flushTxn } = require('../usageMeter');
    const _txn = startTxn({ label: 'meeting-resummarize', userId, kind: 'meeting', endpoint: 'meeting' });
    const transcriptText = segments.map(s => {
      const time = s.start ? `[${_formatTime(s.start)}]` : '';
      return `${time} ${s.speaker}: ${s.text}`;
    }).join('\n');

    const notes = await _generateMeetingNotes(userId, transcriptText, _sanitizeLiveNotes(meeting.live_notes));
    if (_txn) flushTxn(_txn).catch(() => {});
    if (!(notes.summary || '').trim()) {
      // Still failing (provider still down / still out of credits) — the client
      // keeps the meeting on its retry list.
      return res.status(502).json({ error: 'summary_failed', detail: 'Notes generation failed again', ...(notes.byokCode ? { code: notes.byokCode } : {}) });
    }

    // Same distillation as the first pass — a recovered meeting gets the same
    // record a first-try one does, not the raw live log it was saved with.
    const { distillNotes } = require('../meetingNotesDistill');
    const savedNotes = distillNotes(notes.notesSections, _sanitizeLiveNotes(meeting.live_notes));
    await pool.query(
      `UPDATE meetings SET summary = $1, key_decisions = $2, action_items = $3, topics_discussed = $4, notable_quotes = $5,
         live_notes = COALESCE($8::jsonb, live_notes)
       WHERE id = $6 AND user_id = $7`,
      [notes.summary, JSON.stringify(notes.keyDecisions), JSON.stringify(notes.actionItems),
       JSON.stringify(notes.topicsDiscussed), JSON.stringify(notes.notableQuotes), meeting.id, userId,
       savedNotes ? JSON.stringify(savedNotes) : null]
    );
    logger.info('meeting', `Meeting ${meeting.id} resummarized — "${notes.summary.slice(0, 80)}"`);
    res.json({
      id: meeting.id,
      title: meetingTitle({ summary: notes.summary, topics_discussed: notes.topicsDiscussed, app_context: meeting.app_context }),
      summary: notes.summary, key_decisions: notes.keyDecisions,
      action_items: notes.actionItems, topics_discussed: notes.topicsDiscussed,
      notable_quotes: notes.notableQuotes,
    });
  } catch (err) {
    logger.error('meeting', `Resummarize failed: ${err.message}`);
    res.status(500).json({ error: 'Meeting resummarize failed' });
  }
});

// ── POST /api/meetings/:id/keep — extract memories from a meeting ─────────────

router.post('/:id/keep', withLlmAuth, async (req, res) => {
  let _txn = null;
  // Work-start timestamp for the memory wipe fence: extraction below runs for
  // seconds — if the user wipes their memory mid-Keep, the saves must lose.
  const _keepStartedAt = Date.now();
  try {
    const userId = await resolveUserId(req);
    // Memory is a Pro feature — "Keep" extracts memories + embeddings from the
    // meeting, so Free is blocked here too (they can still view the summary).
    const { getPlan } = require('../config');
    const { getUserPlan } = require('../planGate');
    if (!getPlan(await getUserPlan(userId)).memory) {
      return res.status(403).json({ code: 'plan_locked_memory',
        error: 'Saving memories is a Pro feature. Upgrade to Pro or Max to build long-term memory from your meetings.' });
    }
    const meetingId = req.params.id;
    logger.info('meeting', `Keep: START — meetingId=${meetingId}, userId=${userId}`);

    // Fetch the meeting
    const { rows } = await pool.query(
      'SELECT * FROM meetings WHERE id = $1 AND user_id = $2',
      [meetingId, userId]
    );
    if (!rows.length) {
      logger.warn('meeting', `Keep: meeting ${meetingId} NOT FOUND for user ${userId}`);
      return res.status(404).json({ error: 'Meeting not found' });
    }

    const meeting = rows[0];
    logger.info('meeting', `Keep: found meeting — memories_kept=${meeting.memories_kept}, transcript_json type=${typeof meeting.transcript_json}, length=${Array.isArray(meeting.transcript_json) ? meeting.transcript_json.length : 'N/A'}`);

    if (meeting.memories_kept) {
      logger.info('meeting', `Keep: already extracted — returning early`);
      return res.json({ ok: true, message: 'Memories already extracted' });
    }

    // Build conversation-style messages from transcript for the extraction pipeline
    const segments = meeting.transcript_json || [];
    logger.info('meeting', `Keep: building messages from ${segments.length} segments`);
    if (segments.length > 0) {
      logger.info('meeting', `Keep: first segment speaker=${segments[0] && segments[0].speaker} textLen=${segments[0] && typeof segments[0].text === 'string' ? segments[0].text.length : 0}`);
    }

    const messages = segments.map(s => ({
      role: s.speaker === 'Me' ? 'user' : 'assistant',
      content: `[${s.speaker}]: ${s.text}`,
    }));

    // Wrap the whole extract → embed → save → reconcile pipeline in a cost
    // transaction so its per-call [cost] lines (conv-extract ×N, embedding,
    // memory-reconcile) roll up into a single [TOTAL] meeting-keep line and a
    // usage_transactions row. Previously these fired individually with no
    // end-to-end total, so the meeting's memory cost was invisible in rollups.
    const { startTxn } = require('../usageMeter');
    _txn = startTxn({ label: 'meeting-keep', userId, kind: 'meeting-keep', endpoint: 'meeting-keep' });

    // Extract memories with source_meeting_id for cascade delete
    logger.info('meeting', `Keep: calling extractMemoriesFromConversation with ${messages.length} messages...`);
    // 'high' lane — the user clicked Keep and is watching a spinner.
    const facts = await extractMemoriesFromConversation(messages, { priority: 'high', userId });
    // Count only — extracted facts are memory content and must not reach stdout.
    logger.info('meeting', `Keep: extracted ${facts.length} facts`);

    if (facts.length) {
      logger.info('meeting', `Keep: saving ${facts.length} memories...`);
      // source_meeting_id is written directly in the INSERT (saveMemories'
      // sourceMeetingId option) so exactly the rows THIS Keep creates carry the
      // meeting provenance — saveMemories returns their ids (RETURNING id).
      // The old retroactive "tag the N most-recent untagged rows" window
      // mis-attributed unrelated facts: dedup makes inserted-count <
      // facts.length, and concurrent per-exchange extraction interleaves.
      const insertedIds = await saveMemories(userId, null, facts, 'fact', false,
        { sourceMeetingId: meetingId, startedAt: _keepStartedAt });
      logger.info('meeting', `Keep: saveMemories done — ${insertedIds.length}/${facts.length} inserted, tagged with source_meeting_id at insert`);
    }

    // Save raw transcript as chunks
    const transcriptText = segments.map(s => `${s.speaker}: ${s.text}`).join('\n');
    logger.info('meeting', `Keep: saving chunks (${transcriptText.length} chars)...`);
    await saveChunks(userId, 'meeting', meetingId, transcriptText, { startedAt: _keepStartedAt });
    logger.info('meeting', `Keep: saveChunks done — tagging with source_meeting_id`);
    // Tag chunks with meeting source (source_ref is already set by saveChunks)
    await pool.query(
      `UPDATE memory_chunks SET source_meeting_id = $1
       WHERE user_id = $2 AND source_ref = $3 AND source_meeting_id IS NULL`,
      [meetingId, userId, meetingId]
    );

    // Mark as kept
    await pool.query('UPDATE meetings SET memories_kept = true WHERE id = $1', [meetingId]);

    logger.info('meeting', `Keep: DONE — meeting ${meetingId}: ${facts.length} facts extracted and saved`);
    res.json({ ok: true, factsExtracted: facts.length });
  } catch (err) {
    logger.error('meeting', `Keep: FAILED — ${err.message}\n${err.stack}`);
    if (err && err.byok) return res.status(409).json({ error: err.message, code: err.code });
    res.status(500).json({ error: 'Memory extraction failed' });
  } finally {
    // Log the end-to-end [TOTAL] for the Keep pipeline and persist the rollup.
    // Waits for any tracked background work; never throws on the response path.
    if (_txn) { const { flushTxn } = require('../usageMeter'); flushTxn(_txn).catch(() => {}); }
  }
});

// ── GET /api/meetings — list user's meetings ──────────────────────────────────

router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    // Both lists are the latest few, so how many there are is counted, not
    // measured: the desktop's sidebar shows it beside Meetings. Best effort —
    // the list never fails for want of its count (null: not known).
    const counted = pool.query('SELECT COUNT(*)::int AS n FROM meetings WHERE user_id = $1', [userId])
      .then(({ rows }) => (rows[0] ? rows[0].n : 0))
      .catch(() => null);
    // ?brief=1: titles and times only (the menu bar's "Past notes"), without
    // the notes themselves, which can run to hundreds of kilobytes for 50.
    if (req.query.brief === '1') {
      const limit = Math.max(1, Math.min(20, parseInt(req.query.limit, 10) || 8));
      const [{ rows }, total] = await Promise.all([pool.query(
        `SELECT id, started_at, duration_seconds, app_context, summary, topics_discussed
           FROM meetings WHERE user_id = $1
          ORDER BY started_at DESC LIMIT $2`,
        [userId, limit]
      ), counted]);
      return res.json({ meetings: rows.map((m) => ({ id: m.id, started_at: m.started_at, duration_seconds: m.duration_seconds, title: meetingTitle(m) })), total });
    }
    const [{ rows }, total] = await Promise.all([pool.query(
      `SELECT id, started_at, ended_at, duration_seconds, app_context, summary,
              key_decisions, action_items, topics_discussed, notable_quotes,
              speaker_names, memories_kept, deepgram_minutes, created_at, live_notes
       FROM meetings WHERE user_id = $1
       ORDER BY started_at DESC LIMIT 50`,
      [userId]
    ), counted]);
    res.json({ meetings: rows.map((m) => ({ ...m, title: meetingTitle(m) })), total });
  } catch (err) {
    logger.error('meeting', `List meetings failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to load meetings' });
  }
});

// ── GET /api/meetings/:id — get a single meeting with full transcript ─────────

router.get('/:id', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(
      'SELECT * FROM meetings WHERE id = $1 AND user_id = $2',
      [req.params.id, userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Meeting not found' });
    res.json({ ...rows[0], title: meetingTitle(rows[0]) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load meeting' });
  }
});

// ── DELETE /api/meetings — clear all meetings for the user ────────────────────
router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM meetings WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM dictation_pairs WHERE user_id = $1', [userId]);
    // ── THE BRIEF IS DERIVED FROM THE TWO TABLES ABOVE ────────────────────────
    // daily_briefs is a per-day CACHE, and routes/dailyBrief.js returns the
    // cached row before it looks at any source data — so a brief outliving its
    // sources is not stale, it is unfalsifiable. That is how "wipe all data"
    // left the home screen describing five meetings and ten dictations that no
    // longer existed anywhere, beside stat tiles reading 0.
    //
    // Deleted HERE rather than in the wipe handler because this is the
    // invariant, not a step in one flow: whoever removes the sources removes
    // the cache, including the plain "clear my meetings" path, which otherwise
    // keeps summarising the meetings the user just asked to be rid of.
    await pool.query('DELETE FROM daily_briefs WHERE user_id = $1', [userId]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to clear meetings' }); }
});

// ── DELETE /api/meetings/:id — delete a meeting (cascades memories) ───────────

router.delete('/:id', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM meetings WHERE id = $1 AND user_id = $2', [req.params.id, userId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete meeting' });
  }
});

// ── PATCH /api/meetings/:id/speakers — update speaker names ───────────────────

router.patch('/:id/speakers', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const { speakerNames } = req.body || {};
    await pool.query(
      'UPDATE meetings SET speaker_names = $1 WHERE id = $2 AND user_id = $3',
      [JSON.stringify(speakerNames || {}), req.params.id, userId]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update speaker names' });
  }
});

// ── PATCH /api/meetings/:id/segments — fix who said a line (or all their lines) ──
// The desktop's one-click correction. Bounded and validated in transcriptFix.js;
// the meeting must be the caller's, like every other route here.

router.patch('/:id/segments', async (req, res) => {
  const { applySegmentFixes, FixError } = require('../transcriptFix');
  try {
    const userId = await resolveUserId(req);
    const { rows } = await pool.query(
      'SELECT transcript_json, speaker_names FROM meetings WHERE id = $1 AND user_id = $2',
      [req.params.id, userId]
    );
    if (!rows.length) return res.status(404).json({ error: 'Meeting not found' });
    const segments = Array.isArray(rows[0].transcript_json) ? rows[0].transcript_json : [];
    const speakerNames = rows[0].speaker_names && typeof rows[0].speaker_names === 'object' ? rows[0].speaker_names : {};
    const fixed = applySegmentFixes(segments, speakerNames, (req.body || {}).changes);
    await pool.query(
      'UPDATE meetings SET transcript_json = $1, speaker_names = $2 WHERE id = $3 AND user_id = $4',
      [JSON.stringify(fixed.segments), JSON.stringify(fixed.speakerNames), req.params.id, userId]
    );
    logger.info('meeting', `segments fixed on ${req.params.id}: ${fixed.applied} line(s)`);
    res.json({ ok: true, applied: fixed.applied, speaker_names: fixed.speakerNames, transcript_json: fixed.segments });
  } catch (err) {
    if (err instanceof FixError) return res.status(400).json({ error: err.message });
    logger.warn('meeting', `segments fix failed: ${err.message}`);
    res.status(500).json({ error: 'Failed to fix the transcript' });
  }
});

// ── Helper ────────────────────────────────────────────────────────────────────

function _formatTime(seconds) {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

module.exports = router;

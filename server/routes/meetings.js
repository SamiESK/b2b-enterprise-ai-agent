'use strict';

const express = require('express');
const authenticate = require('../middleware/authenticate');
const activity = require('../companyActivity');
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

const MEETING_SEGMENTS_MAX = parseInt(process.env.MEETING_SEGMENTS_MAX) || 5000;
const MEETING_SEGMENTS_MAX_BYTES = parseInt(process.env.MEETING_SEGMENTS_MAX_BYTES) || 8_000_000;
const MEETING_STT_MAX_SECONDS = parseInt(process.env.MEETING_STT_MAX_SECONDS) || 86_400;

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
    const q = await checkQuota(userId);
    if (!q.ok) return res.status(429).json({ error: q.reason });
    const currentNotes = notes && typeof notes === 'object' ? notes : {};
    try {
      const { getFlag } = require('../analytics');
      if (!(await getFlag('live-meeting-notes', true, userId))) {
        return res.json({ notes: currentNotes, unchanged: true, disabled: true });
      }
    } catch { }
    let glossary = [];
    try {
      const { rows } = await pool.query('SELECT word FROM dictionary WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100', [userId]);
      glossary = rows.map(r => r.word).filter(Boolean);
    } catch { }
    const userMsg =
      (glossary.length ? `KNOWN TERMS: ${glossary.join(', ')}\n\n` : '') +
      `NOTES SO FAR (JSON):\n${JSON.stringify(currentNotes)}\n\n` +
      `NEW TRANSCRIPT SINCE LAST UPDATE:\n${String(transcriptDelta).slice(0, 12000)}`;

    let raw = '', modelId = null, usage = null;
    const stream = fastChatCompletionStream(LIVE_NOTES_PROMPT, userMsg, {
      preferredModel: process.env.MEETING_LIVE_NOTES_MODEL || 'gemini-flash-lite',
    });
    for await (const chunk of stream) {
      if (typeof chunk === 'string') raw += chunk;
      else if (chunk && chunk.__modelId) modelId = chunk.__modelId;
      else if (chunk && chunk.__usage) usage = chunk.__usage;
    }

    try {
      const { meterLLM } = require('../usageMeter');
      const { CHORE_MODEL } = require('../llmClient');
      meterLLM(userId, { model: modelId || CHORE_MODEL, endpoint: 'meeting-live-notes', usage: usage || undefined, inputText: userMsg, outputText: raw, countRequest: false });
    } catch { }

    let parsed = _parseLiveNotes(raw);
    if (!parsed) {
      try { require('../analytics').track(userId, 'live_notes_failed', { stage: 'parse', raw_chars: (raw || '').length }); } catch {}
    }
    const _count = (n) => !n ? 0 :
      (n.sections || []).reduce((s, x) => s + ((x && x.bullets) || []).length, 0)
      + ((n.decisions || []).length) + ((n.action_items || []).length);
    if (parsed) {
      const looksTruncated = !/\{[\s\S]*\}/.test(String(raw || ''));
      const prev = _count(currentNotes), next = _count(parsed);
      if ((looksTruncated && prev > 0) || (prev >= 8 && next < prev * 0.6)) {
        logger.warn('meeting', `live-notes tick rejected (${looksTruncated ? 'truncated output' : `shrank ${prev}→${next} bullets`}) — keeping prior notes`);
        try { require('../analytics').track(userId, 'live_notes_failed', { stage: looksTruncated ? 'truncated' : 'shrunk', prev_bullets: prev, next_bullets: next }); } catch {}
        parsed = null;
      }
    }
    return res.json(parsed ? { notes: parsed } : { notes: currentNotes, unchanged: true });
  } catch (e) {
    logger.warn('meeting', `live-notes failed: ${e.message}`);
    try { require('../analytics').track('server', 'live_notes_failed', { stage: 'request' }); } catch {}
    if (e && e.byok) return res.status(409).json({ error: e.message, code: e.code });
    return res.status(500).json({ error: 'live_notes_failed' });
  }
});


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

async function _generateMeetingNotes(userId, transcriptText, cleanNotes) {
  let rawJson = '';
  let byokCode = null;
  let _summaryModelId = null;
  let _summaryUsage = null;
  try {
    const _notesCtx = cleanNotes
      ? `\n\nSTRUCTURED NOTES taken live during the meeting (reliable — keep the summary consistent with them):\n${JSON.stringify(cleanNotes)}`
      : '';
    const stream = fastChatCompletionStream(
      MEETING_NOTES_PROMPT,
      `Summarize this meeting transcript:\n\n${transcriptText}${_notesCtx}`,
      { preferredModel: process.env.MEETING_SUMMARY_MODEL || 'gemini-flash', task: 'long' }
    );
    for await (const chunk of stream) {
      if (typeof chunk === 'string') rawJson += chunk;
      else if (chunk && chunk.__modelId) _summaryModelId = chunk.__modelId;
      else if (chunk && chunk.__usage) _summaryUsage = chunk.__usage;
    }
  } catch (sumErr) {
    logger.error('meeting', `Summary generation failed — saving transcript without summary: ${sumErr.message}`);
    if (sumErr && sumErr.byok) byokCode = sumErr.code;
    try { require('../analytics').track(userId, 'summary_failed', { stage: 'llm' }); } catch {}
  }

  if (!byokCode) {
    try {
      const { meterLLM } = require('../usageMeter');
      const { CHORE_MODEL } = require('../llmClient');
      meterLLM(userId, { model: _summaryModelId || CHORE_MODEL, endpoint: 'meeting-summary', usage: _summaryUsage || undefined, inputText: transcriptText, outputText: rawJson, countRequest: false });
    } catch (e) { }
  }

  let summary = '', keyDecisions = [], actionItems = [], topicsDiscussed = [], notableQuotes = [], notesSections = null;
  let parseFailed = false;
  try {
    const { repairModelJson } = require('../jsonRepair');
    const jsonMatch = rawJson.match(/\{[\s\S]*\}/) || rawJson.match(/\{[\s\S]*/);
    if (jsonMatch) {
      const parsed = repairModelJson(jsonMatch[0]);
      summary = parsed.summary || '';
      keyDecisions = parsed.key_decisions || [];
      actionItems = parsed.action_items || [];
      topicsDiscussed = parsed.topics_discussed || [];
      notableQuotes = parsed.notable_quotes || [];
      notesSections = Array.isArray(parsed.notes) ? parsed.notes : null;
    }
  } catch (parseErr) {
    logger.warn('meeting', `Failed to parse meeting summary JSON: ${parseErr.message}`);
    parseFailed = true;
    const summaryMatch = rawJson.match(/"summary"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (summaryMatch) {
      summary = summaryMatch[1].replace(/\\"/g, '"').replace(/\\n/g, ' ');
    } else {
      summary = rawJson.replace(/[{}"[\]]/g, '').replace(/summary\s*:/i, '').trim().slice(0, 500);
    }
  }
  return { summary, keyDecisions, actionItems, topicsDiscussed, notableQuotes, notesSections, parseFailed, byokCode };
}

router.post('/summarize', activity.track('meeting'), withLlmAuthOrRefusal, async (req, res) => {
  const { segments, startedAt, endedAt, durationSeconds, appContext, deepgramMinutes, liveNotes } = req.body || {};

  if (!segments || !Array.isArray(segments) || segments.length === 0) {
    return res.status(400).json({ error: 'segments array is required' });
  }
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

    const _gate = await checkPlanLimit(userId, 'meeting');
    if (!_gate.ok) {
      logger.warn('meeting', `summarize blocked by plan gate for ${userId}: ${_gate.code}`);
      return res.status(403).json({ error: _gate.reason, code: _gate.code });
    }

    const { startTxn } = require('../usageMeter');
    _txn = startTxn({ label: 'meeting', userId, kind: 'meeting', endpoint: 'meeting' });

    let finalSegments = segments;
    try {
      let glossary = [];
      try {
        const { rows } = await pool.query('SELECT word FROM dictionary WHERE user_id = $1 ORDER BY created_at DESC LIMIT 150', [userId]);
        glossary = rows.map(r => r.word).filter(Boolean);
      } catch { }
      const { polishTranscript } = require('../transcriptPolish');
      finalSegments = await polishTranscript(segments, { userId, glossary, appContext });
    } catch (e) { logger.warn('meeting', `polish skipped: ${e.message}`); }

    const transcriptText = finalSegments.map(s => {
      const time = s.start ? `[${_formatTime(s.start)}]` : '';
      return `${time} ${s.speaker}: ${s.text}`;
    }).join('\n');

    logger.info('meeting', `Summarizing meeting: ${finalSegments.length} segments, ${durationSeconds}s, app: ${appContext || 'unknown'}`);

    const _cleanLive = _sanitizeLiveNotes(liveNotes);
    const { summary, keyDecisions, actionItems, topicsDiscussed, notableQuotes, notesSections, parseFailed: _summaryParseFailed, byokCode: _summaryByokCode } =
      await _generateMeetingNotes(userId, transcriptText, _cleanLive);
    const { distillNotes } = require('../meetingNotesDistill');
    const savedNotes = distillNotes(notesSections, _cleanLive);
    if (savedNotes) logger.info('meeting', `notes distilled from ${savedNotes.distilled}: ${savedNotes.sections.length} section(s), ${savedNotes.sections.reduce((n, s) => n + s.bullets.length, 0)} bullet(s)${_cleanLive ? ` (live had ${(_cleanLive.sections || []).length}/${(_cleanLive.sections || []).reduce((n, s) => n + s.bullets.length, 0)})` : ''}`);

    const { autoSpeakerNames: _autoNames } = require('../meetingSpeakers');
    const autoSpeakerNames = _autoNames(finalSegments.map(s => s.speaker));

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
    } catch { }

    try {
      const { meterSTT } = require('../usageMeter');
      const _serverSeconds = _deriveMeetingSeconds(startedAt, endedAt, finalSegments, durationSeconds);
      const _dgm = Number(deepgramMinutes);
      let sttSeconds;
      if (Number.isFinite(_dgm) && _dgm >= 0
          && (_serverSeconds <= 0 || _dgm * 60 <= _serverSeconds * 1.1 + 60)) {
        sttSeconds = _dgm * 60;
      } else {
        sttSeconds = _serverSeconds;
      }
      sttSeconds = Math.max(0, Math.min(sttSeconds, MEETING_STT_MAX_SECONDS));
      if (sttSeconds > 0) meterSTT(userId, sttSeconds, { endpoint: 'meeting', kind: 'streaming' });
    } catch (e) { logger.warn('meeting', `STT metering failed: ${e.message}`); }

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
      summary_failed: !(summary || '').trim(),
      ...(_summaryByokCode ? { summary_error_code: _summaryByokCode } : {}),
    });
  } catch (err) {
    logger.error('meeting', `Summarization failed: ${err.message}`);
    res.status(500).json({ error: 'Meeting summarization failed' });
  }
});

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
      return res.status(502).json({ error: 'summary_failed', detail: 'Notes generation failed again', ...(notes.byokCode ? { code: notes.byokCode } : {}) });
    }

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


router.post('/:id/keep', withLlmAuth, async (req, res) => {
  let _txn = null;
  const _keepStartedAt = Date.now();
  try {
    const userId = await resolveUserId(req);
    const { getPlan } = require('../config');
    const { getUserPlan } = require('../planGate');
    if (!getPlan(await getUserPlan(userId)).memory) {
      return res.status(403).json({ code: 'plan_locked_memory',
        error: 'Saving memories is a Pro feature. Upgrade to Pro or Max to build long-term memory from your meetings.' });
    }
    const meetingId = req.params.id;
    logger.info('meeting', `Keep: START — meetingId=${meetingId}, userId=${userId}`);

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

    const segments = meeting.transcript_json || [];
    logger.info('meeting', `Keep: building messages from ${segments.length} segments`);
    if (segments.length > 0) {
      logger.info('meeting', `Keep: first segment speaker=${segments[0] && segments[0].speaker} textLen=${segments[0] && typeof segments[0].text === 'string' ? segments[0].text.length : 0}`);
    }

    const messages = segments.map(s => ({
      role: s.speaker === 'Me' ? 'user' : 'assistant',
      content: `[${s.speaker}]: ${s.text}`,
    }));

    const { startTxn } = require('../usageMeter');
    _txn = startTxn({ label: 'meeting-keep', userId, kind: 'meeting-keep', endpoint: 'meeting-keep' });

    logger.info('meeting', `Keep: calling extractMemoriesFromConversation with ${messages.length} messages...`);
    const facts = await extractMemoriesFromConversation(messages, { priority: 'high', userId });
    logger.info('meeting', `Keep: extracted ${facts.length} facts`);

    if (facts.length) {
      logger.info('meeting', `Keep: saving ${facts.length} memories...`);
      const insertedIds = await saveMemories(userId, null, facts, 'fact', false,
        { sourceMeetingId: meetingId, startedAt: _keepStartedAt });
      logger.info('meeting', `Keep: saveMemories done — ${insertedIds.length}/${facts.length} inserted, tagged with source_meeting_id at insert`);
    }

    const transcriptText = segments.map(s => `${s.speaker}: ${s.text}`).join('\n');
    logger.info('meeting', `Keep: saving chunks (${transcriptText.length} chars)...`);
    await saveChunks(userId, 'meeting', meetingId, transcriptText, { startedAt: _keepStartedAt });
    logger.info('meeting', `Keep: saveChunks done — tagging with source_meeting_id`);
    await pool.query(
      `UPDATE memory_chunks SET source_meeting_id = $1
       WHERE user_id = $2 AND source_ref = $3 AND source_meeting_id IS NULL`,
      [meetingId, userId, meetingId]
    );

    await pool.query('UPDATE meetings SET memories_kept = true WHERE id = $1', [meetingId]);

    logger.info('meeting', `Keep: DONE — meeting ${meetingId}: ${facts.length} facts extracted and saved`);
    res.json({ ok: true, factsExtracted: facts.length });
  } catch (err) {
    logger.error('meeting', `Keep: FAILED — ${err.message}\n${err.stack}`);
    if (err && err.byok) return res.status(409).json({ error: err.message, code: err.code });
    res.status(500).json({ error: 'Memory extraction failed' });
  } finally {
    if (_txn) { const { flushTxn } = require('../usageMeter'); flushTxn(_txn).catch(() => {}); }
  }
});


router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const counted = pool.query('SELECT COUNT(*)::int AS n FROM meetings WHERE user_id = $1', [userId])
      .then(({ rows }) => (rows[0] ? rows[0].n : 0))
      .catch(() => null);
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

router.delete('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM meetings WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM dictation_pairs WHERE user_id = $1', [userId]);
    await pool.query('DELETE FROM daily_briefs WHERE user_id = $1', [userId]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Failed to clear meetings' }); }
});


router.delete('/:id', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    await pool.query('DELETE FROM meetings WHERE id = $1 AND user_id = $2', [req.params.id, userId]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete meeting' });
  }
});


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

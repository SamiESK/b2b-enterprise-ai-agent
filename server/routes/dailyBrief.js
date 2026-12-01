'use strict';

// ── Daily Brief ───────────────────────────────────────────────────────────────
// "Your day with QuickMind": a per-user recap of yesterday's meetings, action
// items, dictations, and chats, assembled from data the server already stores.
// Generated ON DEMAND the first time the user's app asks for a given day (so
// only active users spend anything), cached in daily_briefs, and served from
// cache after that. The client passes ITS local date + timezone offset — the
// server never guesses timezones.

const express = require('express');
const authenticate = require('../middleware/authenticate');
const { pool } = require('../db');
const logger = require('../logger');

const router = express.Router();
router.use(authenticate);

async function resolveUserId(req) {
  const { upsertUser } = require('../conversationSync');
  return upsertUser(req.user.sub, req.user.email, req.user.name);
}

const _itemText = (a) => (typeof a === 'string' ? a : (a && a.task) || '');

// GET /api/daily-brief?date=YYYY-MM-DD&tzOffset=<minutes>
// date     = the LOCAL day the brief covers (the client passes its yesterday).
// tzOffset = Date.getTimezoneOffset() minutes (positive = behind UTC) — used to
//            translate that local day into a UTC window for the queries.
router.get('/', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const dateStr = String(req.query.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return res.status(400).json({ error: 'date=YYYY-MM-DD required' });
    const tzOffset = Math.max(-840, Math.min(840, parseInt(req.query.tzOffset, 10) || 0));

    const cached = await pool.query(
      'SELECT brief FROM daily_briefs WHERE user_id = $1 AND brief_date = $2',
      [userId, dateStr]
    );
    if (cached.rows.length) return res.json({ brief: cached.rows[0].brief, cached: true });

    // Local day bounds → UTC instants
    const dayStartUtc = new Date(new Date(`${dateStr}T00:00:00Z`).getTime() + tzOffset * 60000);
    const dayEndUtc = new Date(dayStartUtc.getTime() + 24 * 3600 * 1000);

    const [mtgs, dicts, chats] = await Promise.all([
      pool.query(
        `SELECT id, started_at, duration_seconds, summary, action_items, live_notes
         FROM meetings WHERE user_id = $1 AND started_at >= $2 AND started_at < $3
         ORDER BY started_at`,
        [userId, dayStartUtc, dayEndUtc]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n, COALESCE(SUM(word_count), 0)::int AS words
         FROM dictation_pairs WHERE user_id = $1 AND created_at >= $2 AND created_at < $3`,
        [userId, dayStartUtc, dayEndUtc]
      ),
      pool.query(
        `SELECT COUNT(*)::int AS n
         FROM conversations WHERE user_id = $1 AND updated_at >= $2 AND updated_at < $3`,
        [userId, dayStartUtc, dayEndUtc]
      ),
    ]);

    const counts = {
      meetings: mtgs.rows.length,
      dictations: dicts.rows[0].n,
      dictated_words: dicts.rows[0].words,
      chats: chats.rows[0].n,
    };
    if (!counts.meetings && !counts.dictations && !counts.chats) {
      // Nothing happened — do NOT cache: late-arriving data (a recovered
      // meeting, an offline sync) should still be able to produce a brief.
      return res.json({ brief: null, empty: true });
    }

    const meetings = mtgs.rows.map((m) => ({
      id: m.id,
      title:
        (m.live_notes && m.live_notes.title) ||
        (m.summary || '').split(/[.!?]/)[0].slice(0, 80) ||
        'Meeting',
      started_at: m.started_at,
      duration_min: Math.round((m.duration_seconds || 0) / 60),
      action_items: Array.isArray(m.action_items)
        ? m.action_items.map(_itemText).filter(Boolean).slice(0, 8)
        : [],
    }));
    const actionItems = meetings
      .flatMap((m) => m.action_items.map((task) => ({ task, meeting_id: m.id, meeting_title: m.title })))
      .slice(0, 10);

    // One-sentence headline on the chore model. Best-effort — the brief is
    // fully useful without it, so a model outage never blocks generation.
    let headline = '';
    try {
      const { chatCompletionWithMessages } = require('../aiServices');
      const facts =
        `Meetings: ${meetings.map((m) => m.title).join('; ') || 'none'}. ` +
        `Dictations: ${counts.dictations} (${counts.dictated_words} words). ` +
        `Chats: ${counts.chats}. Open action items: ${actionItems.length}.`;
      headline = (await chatCompletionWithMessages(
        "Write ONE warm, concrete sentence (max 22 words) summarizing this user's day of work from the facts given. No preamble, no emoji, no quotes.",
        [{ role: 'user', content: facts }]
      ) || '').trim().replace(/^"|"$/g, '').slice(0, 200);
    } catch (e) {
      logger.warn('daily-brief', `headline generation failed (brief still served): ${e.message}`);
    }

    const brief = {
      date: dateStr,
      headline,
      counts,
      meetings: meetings.map(({ action_items, ...m }) => m),
      action_items: actionItems,
      generated_at: new Date().toISOString(),
    };
    await pool.query(
      `INSERT INTO daily_briefs (user_id, brief_date, brief) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, brief_date) DO UPDATE SET brief = EXCLUDED.brief`,
      [userId, dateStr, JSON.stringify(brief)]
    );
    logger.info('daily-brief', `generated for ${userId} ${dateStr}: ${counts.meetings} mtgs, ${counts.dictations} dicts, ${counts.chats} chats`);
    res.json({ brief });
  } catch (err) {
    logger.error('daily-brief', `failed: ${err.message}`);
    res.status(500).json({ error: 'daily_brief_failed' });
  }
});

// GET /api/daily-brief/history?limit=14 — past briefs for the Insights archive.
// The app no longer shows that archive; this stays for installed builds that
// still ask for it. Delete it once those builds have updated.
router.get('/history', async (req, res) => {
  try {
    const userId = await resolveUserId(req);
    const limit = Math.max(1, Math.min(60, parseInt(req.query.limit, 10) || 14));
    const { rows } = await pool.query(
      'SELECT brief_date, brief FROM daily_briefs WHERE user_id = $1 ORDER BY brief_date DESC LIMIT $2',
      [userId, limit]
    );
    res.json({ briefs: rows });
  } catch (err) {
    logger.error('daily-brief', `history failed: ${err.message}`);
    res.status(500).json({ error: 'daily_brief_history_failed' });
  }
});

module.exports = router;

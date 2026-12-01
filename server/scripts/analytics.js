#!/usr/bin/env node
'use strict';

/**
 * analytics.js — "State of QuickMind" usage snapshot across ALL users.
 *
 * A read-only, on-demand report built entirely from data already in the DB
 * (the `usage` table + `dictation_pairs` + the feature tables). No schema
 * changes, no writes. Meant to answer "where are we at?" — unit economics,
 * dictation efficiency, engagement, and feature adoption.
 *
 * Run wherever DATABASE_URL is available — repo root with .env, or a one-off task
 * inside the VPC (the production RDS instance is private):
 *
 *   node server/scripts/analytics.js              # last 30 days
 *   node server/scripts/analytics.js --days 90    # wider window
 *   node server/scripts/analytics.js --json       # machine-readable output
 *   node server/scripts/analytics.js --per-user   # per-user table (top by cost)
 *   node server/scripts/analytics.js --top 20     # cap the per-user list
 *   node server/scripts/analytics.js --user <id>  # one user's usage by userID
 *
 * Note: token counts (and therefore costs) in the `usage` table are ESTIMATED
 * (~4 chars/token), so dollar figures are an order-of-magnitude guide (±~25%),
 * which is the right precision for viability/trend decisions.
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const { PRICING } = require('../config');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

// ── formatting helpers ────────────────────────────────────────────────────────
const n   = v => Number(v) || 0;
const int = v => n(v).toLocaleString('en-US');
const usd = v => { const x = n(v); return x !== 0 && Math.abs(x) < 0.01 ? `$${x.toFixed(5)}` : `$${x.toFixed(2)}`; };
const pct = (a, b) => b ? `${((a / b) * 100).toFixed(1)}%` : '—';
function compact(v) {
  const x = n(v);
  if (x >= 1e9) return (x / 1e9).toFixed(2) + 'B';
  if (x >= 1e6) return (x / 1e6).toFixed(2) + 'M';
  if (x >= 1e3) return (x / 1e3).toFixed(1) + 'K';
  return String(Math.round(x));
}
const H = s => `\n\x1b[1m\x1b[36m${s}\x1b[0m`;     // bold cyan section header
const row = (label, val) => `  ${label.padEnd(34)}${val}`;

async function main() {
  if (!process.env.DATABASE_URL && !process.env.DB_HOST) {
    console.error('DATABASE_URL is not set. Run this where the server .env is available,');
    console.error('e.g. from the repo root, or from a one-off task inside the VPC for the production RDS.');
    process.exit(1);
  }

  const days   = Math.max(1, parseInt(arg('days', '30'), 10) || 30);
  const asJson = arg('json', false) === true;
  // Per-user breakdown: --per-user (all, top by cost), --user <id> (one user),
  // --top N / --limit N (cap the list, default 50).
  const onlyUser  = typeof arg('user', false) === 'string' ? arg('user') : null;
  const userLimit = Math.max(1, parseInt(arg('limit', arg('top', '50')), 10) || 50);
  const wantPerUser = arg('per-user', false) === true || !!onlyUser || arg('top', false) !== false || arg('limit', false) !== false;
  const { pool } = require('../db');
  const q = (sql, params = []) => pool.query(sql, params).then(r => r.rows);

  // Run every aggregate in parallel — all read-only SELECTs.
  const [
    [agg], trend, [eng], [stick], [dict], paths, models, apps, [feat], integ, mem, byEndpoint, byModel,
  ] = await Promise.all([
    // Usage window aggregate
    q(`SELECT COALESCE(SUM(ai_requests),0)      AS requests,
              COALESCE(SUM(input_tokens),0)     AS input_tokens,
              COALESCE(SUM(output_tokens),0)    AS output_tokens,
              COALESCE(SUM(embedding_tokens),0) AS embedding_tokens,
              COALESCE(SUM(stt_seconds),0)      AS stt_seconds,
              COALESCE(SUM(est_cost_usd),0)     AS cost,
              COUNT(DISTINCT user_id)           AS active_users
         FROM usage WHERE date >= CURRENT_DATE - $1::int`, [days - 1]),
    // Daily trend (most recent 14 rows of the window)
    q(`SELECT date,
              SUM(ai_requests)        AS requests,
              SUM(est_cost_usd)       AS cost,
              COUNT(DISTINCT user_id) AS active_users
         FROM usage WHERE date >= CURRENT_DATE - $1::int
        GROUP BY date ORDER BY date DESC LIMIT 14`, [days - 1]),
    // Engagement: DAU / WAU / MAU / total registered
    q(`SELECT (SELECT COUNT(DISTINCT user_id) FROM usage WHERE date = CURRENT_DATE)        AS dau,
              (SELECT COUNT(DISTINCT user_id) FROM usage WHERE date >= CURRENT_DATE - 6)   AS wau,
              (SELECT COUNT(DISTINCT user_id) FROM usage WHERE date >= CURRENT_DATE - 29)  AS mau,
              (SELECT COUNT(*) FROM users)                                                 AS total_users`),
    // Stickiness: avg active days/user in window
    q(`SELECT COALESCE(AVG(d),0) AS avg_days FROM (
         SELECT user_id, COUNT(*) d FROM usage
          WHERE date >= CURRENT_DATE - $1::int GROUP BY user_id) t`, [days - 1]),
    // Dictation aggregate
    q(`SELECT COUNT(*)                          AS total,
              COUNT(*) FILTER (WHERE skipped_llm) AS fast,
              COALESCE(AVG(confidence),0)       AS avg_conf,
              COALESCE(SUM(word_count),0)       AS words
         FROM dictation_pairs WHERE created_at > NOW() - ($1 || ' days')::interval`, [String(days)]),
    // Cleanup-path distribution
    q(`SELECT COALESCE(cleanup_path,'(none)') AS path, COUNT(*) AS n
         FROM dictation_pairs WHERE created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY n DESC`, [String(days)]),
    // Model used when the LLM path ran
    q(`SELECT COALESCE(model_used,'(unknown)') AS model, COUNT(*) AS n
         FROM dictation_pairs
        WHERE skipped_llm = false AND created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY n DESC`, [String(days)]),
    // Top apps by dictation volume + avg confidence
    q(`SELECT COALESCE(NULLIF(app_context,''),'(unknown)') AS app,
              COUNT(*) AS n, COALESCE(AVG(confidence),0) AS conf
         FROM dictation_pairs WHERE created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY n DESC LIMIT 8`, [String(days)]),
    // Feature adoption (lifetime counts + distinct users)
    q(`SELECT
         (SELECT COUNT(*) FROM notes)        AS notes,     (SELECT COUNT(DISTINCT user_id) FROM notes)    AS notes_u,
         (SELECT COUNT(*) FROM snippets)     AS snippets,  (SELECT COUNT(DISTINCT user_id) FROM snippets) AS snippets_u,
         (SELECT COUNT(*) FROM reminders)    AS reminders,
         (SELECT COUNT(*) FILTER (WHERE fired)     FROM reminders) AS rem_fired,
         (SELECT COUNT(*) FILTER (WHERE dismissed) FROM reminders) AS rem_dismissed,
         (SELECT COUNT(*) FROM meetings)     AS meetings,  (SELECT COUNT(DISTINCT user_id) FROM meetings) AS meetings_u,
         (SELECT COALESCE(AVG(duration_seconds),0) FROM meetings) AS mtg_avg_dur,
         (SELECT COALESCE(SUM(deepgram_minutes),0) FROM meetings) AS mtg_dg_min,
         (SELECT COUNT(*) FROM conversations) AS convos,
         (SELECT COUNT(*) FROM dictionary)    AS dict_words`),
    // Integration adoption by provider
    q(`SELECT provider, COUNT(DISTINCT user_id) AS users FROM user_integrations
        GROUP BY provider ORDER BY users DESC`),
    // Memory by type
    q(`SELECT memory_type, COUNT(*) AS n FROM user_memory GROUP BY memory_type ORDER BY n DESC`),
    // Cost by feature (endpoint) — from per-request usage_events
    q(`SELECT COALESCE(endpoint,'(unknown)') AS endpoint, COUNT(*) AS n,
              COALESCE(SUM(est_cost_usd),0)  AS cost,
              COALESCE(SUM(input_tokens),0)  AS intok,
              COALESCE(SUM(output_tokens),0) AS outtok
         FROM usage_events WHERE created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY cost DESC`, [String(days)]),
    // Cost by model
    q(`SELECT COALESCE(model,'(stt / none)') AS model, COUNT(*) AS n,
              COALESCE(SUM(est_cost_usd),0)  AS cost
         FROM usage_events WHERE created_at > NOW() - ($1 || ' days')::interval
        GROUP BY 1 ORDER BY cost DESC`, [String(days)]),
  ]);

  // ── Derived economics ───────────────────────────────────────────────────────
  // est_cost_usd is a blended (LLM+STT) figure. STT is a single per-minute rate,
  // so we can carve it out exactly and treat the remainder as LLM cost.
  const totalCost   = n(agg.cost);
  const sttCost     = (n(agg.stt_seconds) / 60) * (PRICING.sttPerMinuteUsd || 0);
  const llmCost     = Math.max(0, totalCost - sttCost);
  const activeUsers = n(agg.active_users);
  const costPerUser = activeUsers ? totalCost / activeUsers : 0;
  const monthlyPerUser = costPerUser * (30 / days);
  const inTok = n(agg.input_tokens), outTok = n(agg.output_tokens);
  const dictTotal = n(dict.total), dictFast = n(dict.fast);

  // ── Per-user usage breakdown (only when requested) ───────────────────────────
  let perUserRows = [];
  if (wantPerUser) {
    const p = [days - 1];
    let where = 'u.date >= CURRENT_DATE - $1::int';
    if (onlyUser) { p.push(onlyUser); where += ` AND u.user_id = $${p.length}`; }
    p.push(userLimit);
    perUserRows = await q(
      `SELECT u.user_id            AS user_id,
              us.email             AS email,
              us.name              AS name,
              SUM(u.ai_requests)   AS requests,
              SUM(u.input_tokens)  AS intok,
              SUM(u.output_tokens) AS outtok,
              SUM(u.stt_seconds)   AS stt,
              SUM(u.est_cost_usd)  AS cost,
              COUNT(*)             AS active_days,
              MAX(u.date)          AS last_active
         FROM usage u
         LEFT JOIN users us ON us.id = u.user_id
        WHERE ${where}
        GROUP BY u.user_id, us.email, us.name
        ORDER BY cost DESC, requests DESC
        LIMIT $${p.length}`, p);
  }

  if (asJson) {
    console.log(JSON.stringify({
      windowDays: days,
      economics: { totalCost, llmCost, sttCost, costPerActiveUser: costPerUser, projectedMonthlyPerUser: monthlyPerUser,
        requests: n(agg.requests), inputTokens: inTok, outputTokens: outTok, embeddingTokens: n(agg.embedding_tokens), sttSeconds: n(agg.stt_seconds) },
      engagement: { dau: n(eng.dau), wau: n(eng.wau), mau: n(eng.mau), totalUsers: n(eng.total_users), activeUsersInWindow: activeUsers, avgActiveDaysPerUser: n(stick.avg_days) },
      dictation: { total: dictTotal, fastPath: dictFast, fastPathRate: dictTotal ? dictFast / dictTotal : 0, avgConfidence: n(dict.avg_conf), words: n(dict.words), cleanupPaths: paths, models, topApps: apps },
      adoption: feat, integrations: integ, memory: mem,
      costByFeature: byEndpoint, costByModel: byModel,
      dailyTrend: trend,
      ...(wantPerUser ? { perUser: perUserRows } : {}),
    }, null, 2));
    await pool.end();
    return;
  }

  const out = [];
  out.push(`\x1b[1mQuickMind — State of Usage\x1b[0m  (window: last ${days} days, all users)`);

  out.push(H('💰 ECONOMICS'));
  out.push(row('Est. total cost', usd(totalCost)));
  out.push(row('  ├─ LLM (tokens)', `${usd(llmCost)}  (${pct(llmCost, totalCost)})`));
  out.push(row('  └─ Speech-to-text', `${usd(sttCost)}  (${pct(sttCost, totalCost)})`));
  out.push(row('Cost / active user (window)', usd(costPerUser)));
  out.push(row('→ Projected / user / month', usd(monthlyPerUser)));
  out.push(row('AI requests', int(agg.requests)));
  out.push(row('Tokens in / out', `${compact(inTok)} / ${compact(outTok)}  (out:in ${inTok ? (outTok / inTok).toFixed(2) : '—'}×)`));
  out.push(row('Embedding tokens', compact(agg.embedding_tokens)));
  out.push(row('STT audio', `${(n(agg.stt_seconds) / 60).toFixed(1)} min`));

  out.push(H('👥 ENGAGEMENT'));
  out.push(row('Registered users', int(eng.total_users)));
  out.push(row('Active — today / 7d / 30d', `${int(eng.dau)} / ${int(eng.wau)} / ${int(eng.mau)}`));
  out.push(row('Active users (window)', int(activeUsers)));
  out.push(row('Avg active days / user', n(stick.avg_days).toFixed(1) + ` of ${days}`));

  out.push(H('🎙  DICTATION'));
  if (dictTotal === 0) {
    out.push(row('No dictations in window', ''));
  } else {
    out.push(row('Dictations', `${int(dictTotal)}  (${int(dict.words)} words)`));
    out.push(row('Fast path (no LLM)', `${int(dictFast)}  (${pct(dictFast, dictTotal)}) — cost avoided`));
    out.push(row('Avg Deepgram confidence', n(dict.avg_conf).toFixed(3)));
    out.push('  Cleanup paths:');
    paths.forEach(p => out.push(row(`    ${p.path}`, `${int(p.n)}  (${pct(n(p.n), dictTotal)})`)));
    if (models.length) {
      out.push('  Model when LLM ran:');
      models.forEach(m => out.push(row(`    ${m.model}`, int(m.n))));
    }
    out.push('  Top apps (volume · avg confidence):');
    apps.forEach(a => out.push(row(`    ${a.app.slice(0, 28)}`, `${int(a.n)}  ·  ${n(a.conf).toFixed(2)}`)));
  }

  out.push(H('📦 FEATURE ADOPTION'));
  out.push(row('Conversations', int(feat.convos)));
  out.push(row('Notes', `${int(feat.notes)}  (${int(feat.notes_u)} users)`));
  out.push(row('Snippets', `${int(feat.snippets)}  (${int(feat.snippets_u)} users)`));
  out.push(row('Dictionary words', int(feat.dict_words)));
  out.push(row('Reminders', `${int(feat.reminders)}  (fired ${int(feat.rem_fired)} · dismissed ${int(feat.rem_dismissed)})`));
  out.push(row('Meetings', `${int(feat.meetings)} (${int(feat.meetings_u)} users) · avg ${(n(feat.mtg_avg_dur) / 60).toFixed(1)} min · ${n(feat.mtg_dg_min).toFixed(0)} DG min`));
  if (mem.length) out.push(row('Memories', mem.map(m => `${m.memory_type}:${int(m.n)}`).join('  ')));
  if (integ.length) out.push(row('Integrations', integ.map(i => `${i.provider}:${int(i.users)}`).join('  ')));
  else out.push(row('Integrations', 'none connected'));

  out.push(H('🧩 COST BY FEATURE'));
  if (!byEndpoint.length) {
    out.push(row('(no per-request events yet)', 'usage_events fills as requests flow'));
  } else {
    const evCost = byEndpoint.reduce((s, e) => s + n(e.cost), 0);
    byEndpoint.forEach(e => out.push(row(`  ${e.endpoint}`,
      `${usd(e.cost)}  (${pct(n(e.cost), evCost)})   ${int(e.n)} req · ${compact(e.intok)}→${compact(e.outtok)} tok`)));
    out.push('  By model:');
    byModel.forEach(m => out.push(row(`    ${m.model}`, `${usd(m.cost)}  ·  ${int(m.n)} req`)));
  }

  out.push(H('📈 DAILY TREND (most recent)'));
  out.push(row('  date', 'active   requests      cost'));
  trend.forEach(t => {
    const d = new Date(t.date).toISOString().slice(0, 10);
    out.push(`  ${d}   ${String(int(t.active_users)).padStart(5)}   ${String(int(t.requests)).padStart(8)}   ${usd(t.cost).padStart(9)}`);
  });

  if (wantPerUser) {
    out.push(H(onlyUser ? '👤 USER USAGE' : `👤 PER-USER USAGE (top ${userLimit} by est. cost)`));
    out.push('  ' + 'user (email / name)'.padEnd(28) + 'reqs'.padStart(7) + '  tokens(in→out)'.padEnd(16) + 'STT'.padStart(7) + 'cost'.padStart(9) + 'days'.padStart(5) + '  last'.padEnd(13) + 'userID');
    if (!perUserRows.length) {
      out.push(row('(no usage in window)', ''));
    } else {
      perUserRows.forEach(r => {
        const who  = String(r.email || r.name || '(no email)').slice(0, 27);
        const toks = `${compact(r.intok)}→${compact(r.outtok)}`;
        const last = r.last_active ? new Date(r.last_active).toISOString().slice(0, 10) : '—';
        out.push('  ' + who.padEnd(28) + String(int(r.requests)).padStart(7) + '  ' + toks.padEnd(14)
          + `${(n(r.stt) / 60).toFixed(1)}m`.padStart(7) + usd(r.cost).padStart(9)
          + String(int(r.active_days)).padStart(5) + '  ' + last.padEnd(12) + String(r.user_id || '—'));
      });
    }
  }

  out.push('');
  out.push('\x1b[2m(token counts are estimated ~4 chars/token; costs are ±~25%)\x1b[0m');
  console.log(out.join('\n'));

  await pool.end();
}

main().catch(err => {
  console.error('Analytics failed:', err.message);
  process.exit(1);
});

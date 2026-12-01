#!/usr/bin/env node
'use strict';

/**
 * activity-report.js — generate a LOCAL, self-contained HTML activity dashboard.
 *
 * Operator-only visibility into WHAT is happening across all users — never what
 * anyone said. Every query reads metadata (counts, durations, engines, models,
 * credits, timestamps); no conversation text, no dictation text, no transcripts,
 * no titles. The output is a single activity-report.html you open in a browser —
 * nothing is hosted, nothing leaves your machine.
 *
 * Run wherever DATABASE_URL is available (repo root with .env):
 *
 *   node server/scripts/activity-report.js               # last 14 days of trend
 *   node server/scripts/activity-report.js --days 30     # wider trend window
 *   node server/scripts/activity-report.js --out my.html # custom output path
 */

require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const fs = require('fs');
const path = require('path');

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const DAYS = Math.max(7, Math.min(90, parseInt(arg('days', '14'), 10) || 14));
const OUT  = path.resolve(String(arg('out', 'activity-report.html')));

const n = v => Number(v) || 0;
const int = v => n(v).toLocaleString('en-US');
const usd = v => { const x = n(v); return x !== 0 && Math.abs(x) < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(2)}`; };
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const mins = s => { const m = Math.round(n(s) / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`; };
const ago = (d) => {
  if (!d) return '—';
  const ms = Date.now() - new Date(d).getTime();
  const mm = Math.floor(ms / 60000);
  if (mm < 1) return 'just now';
  if (mm < 60) return `${mm}m ago`;
  const hh = Math.floor(mm / 60);
  if (hh < 24) return `${hh}h ago`;
  const dd = Math.floor(hh / 24);
  return dd < 30 ? `${dd}d ago` : new Date(d).toISOString().slice(0, 10);
};

async function main() {
  const { pool } = require('../db');
  const q = (sql, params = []) => pool.query(sql, params).then(r => r.rows);

  // ── Metadata-only queries ──────────────────────────────────────────────────
  const [totals]   = await q(`
    SELECT (SELECT COUNT(*) FROM users)                                   AS users,
           (SELECT COUNT(*) FROM conversations)                           AS conversations,
           (SELECT COALESCE(SUM(message_count),0) FROM conversations)     AS messages,
           (SELECT COUNT(*) FROM dictation_pairs)                         AS dictations,
           (SELECT COUNT(*) FROM meetings)                                AS meetings,
           (SELECT COALESCE(SUM(duration_seconds),0) FROM meetings)       AS meeting_seconds,
           (SELECT COALESCE(SUM(est_cost_usd),0) FROM usage_events)       AS est_cost`);

  // Daily trend by action kind, from the one-row-per-user-action rollup.
  const daily = await q(`
    SELECT date_trunc('day', created_at)::date AS day, kind, COUNT(*) AS cnt
    FROM usage_transactions
    WHERE created_at > NOW() - ($1 || ' days')::interval
    GROUP BY 1, 2 ORDER BY 1`, [DAYS]);

  const perUser = await q(`
    SELECT u.id, u.email, u.name, u.plan, u.created_at,
           (SELECT MAX(t.created_at) FROM usage_transactions t WHERE t.user_id = u.id)  AS last_active,
           (SELECT COUNT(*) FROM conversations c WHERE c.user_id = u.id)                AS conversations,
           (SELECT COALESCE(SUM(c.message_count),0) FROM conversations c WHERE c.user_id = u.id) AS messages,
           (SELECT COUNT(*) FROM dictation_pairs d WHERE d.user_id = u.id)              AS dictations,
           (SELECT COUNT(*) FROM meetings m WHERE m.user_id = u.id)                     AS meetings,
           (SELECT COALESCE(SUM(m.duration_seconds),0) FROM meetings m WHERE m.user_id = u.id) AS meeting_seconds,
           (SELECT COALESCE(SUM(t.total_credits),0) FROM usage_transactions t
             WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '30 days')      AS credits_30d,
           (SELECT COALESCE(SUM(t.total_cost_usd),0) FROM usage_transactions t
             WHERE t.user_id = u.id AND t.created_at > NOW() - INTERVAL '30 days')      AS cost_30d
    FROM users u
    ORDER BY last_active DESC NULLS LAST`);

  const feed = await q(`
    SELECT t.created_at, t.kind, t.endpoint, t.primary_model, t.calls,
           t.total_credits, t.duration_ms, u.email
    FROM usage_transactions t LEFT JOIN users u ON u.id = t.user_id
    ORDER BY t.created_at DESC LIMIT 80`);

  const engines = await q(`
    SELECT CASE WHEN deepgram_minutes IS NULL OR deepgram_minutes = 0 THEN 'local' ELSE 'deepgram' END AS engine,
           COUNT(*) AS cnt, COALESCE(SUM(duration_seconds),0) AS secs
    FROM meetings GROUP BY 1`);

  await pool.end();

  // ── Shape the trend data ───────────────────────────────────────────────────
  // Kinds fold into three series; anything unrecognized lands in commands.
  const SERIES = [
    { key: 'commands',   label: 'AI commands' },
    { key: 'dictations', label: 'Dictations' },
    { key: 'meetings',   label: 'Meetings' },
  ];
  const kindOf = (k) => /dictation/i.test(k || '') ? 'dictations' : /meeting/i.test(k || '') ? 'meetings' : 'commands';
  const days = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    days.push(d.toISOString().slice(0, 10));
  }
  const byDay = Object.fromEntries(days.map(d => [d, { commands: 0, dictations: 0, meetings: 0 }]));
  for (const r of daily) {
    const day = new Date(r.day).toISOString().slice(0, 10);
    if (byDay[day]) byDay[day][kindOf(r.kind)] += n(r.cnt);
  }
  const maxDay = Math.max(1, ...days.map(d => SERIES.reduce((s, sr) => s + byDay[d][sr.key], 0)));

  const engineRow = Object.fromEntries(engines.map(e => [e.engine, e]));

  // ── Render ─────────────────────────────────────────────────────────────────
  const tiles = [
    { label: 'Users',            value: int(totals.users) },
    { label: 'Conversations',    value: int(totals.conversations), sub: `${int(totals.messages)} messages` },
    { label: 'Dictations',       value: int(totals.dictations) },
    { label: 'Meetings',         value: int(totals.meetings), sub: mins(totals.meeting_seconds) + ' recorded' },
    { label: 'Est. LLM/STT cost', value: usd(totals.est_cost), sub: 'all time' },
  ];

  const chartBars = days.map(d => {
    const v = byDay[d];
    const total = SERIES.reduce((s, sr) => s + v[sr.key], 0);
    const segs = SERIES.map((sr, i) => {
      const h = (v[sr.key] / maxDay) * 100;
      return h > 0 ? `<div class="seg s${i + 1}" style="height:${h.toFixed(2)}%"></div>` : '';
    }).join('');
    const tip = `${d} — ${total} actions: ${v.commands} commands, ${v.dictations} dictations, ${v.meetings} meetings`;
    const short = d.slice(5).replace('-', '/');
    return `<div class="bar" data-tip="${esc(tip)}"><div class="stack">${segs}</div><div class="x">${short}</div></div>`;
  }).join('');

  const userRows = perUser.map(u => `
    <tr>
      <td><div class="who">${esc(u.email || u.name || u.id.slice(0, 8))}</div><div class="dim">${esc(u.plan)} · joined ${new Date(u.created_at).toISOString().slice(0, 10)}</div></td>
      <td class="num">${ago(u.last_active)}</td>
      <td class="num">${int(u.conversations)} <span class="dim">(${int(u.messages)} msgs)</span></td>
      <td class="num">${int(u.dictations)}</td>
      <td class="num">${int(u.meetings)} <span class="dim">(${mins(u.meeting_seconds)})</span></td>
      <td class="num">${int(Math.round(n(u.credits_30d)))} <span class="dim">${usd(u.cost_30d)}</span></td>
    </tr>`).join('');

  const feedRows = feed.map(f => `
    <tr>
      <td class="num dim">${ago(f.created_at)}</td>
      <td>${esc(f.email || 'unknown')}</td>
      <td><span class="pill k-${kindOf(f.kind)}">${esc(f.kind || '—')}</span></td>
      <td class="dim">${esc(f.primary_model || '—')}</td>
      <td class="num">${f.duration_ms ? (n(f.duration_ms) / 1000).toFixed(1) + 's' : '—'}</td>
      <td class="num">${n(f.total_credits).toFixed(1)}</td>
    </tr>`).join('');

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>QuickMind — Activity</title>
<style>
  /* Dark-only operator report. Palette: validated dark categorical slots 1-3. */
  :root {
    color-scheme: dark;
    --page: #0d0d0d; --surface: #1a1a19; --border: rgba(255,255,255,0.10);
    --ink: #ffffff; --ink-2: #c3c2b7; --muted: #898781; --grid: #2c2c2a;
    --s1: #3987e5; --s2: #d95926; --s3: #199e70;
  }
  * { box-sizing: border-box; margin: 0; }
  body { background: var(--page); color: var(--ink); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; padding: 28px; }
  h1 { font-size: 18px; font-weight: 650; }
  .sub { color: var(--muted); font-size: 12.5px; margin: 2px 0 22px; }
  section { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 18px; }
  h2 { font-size: 13px; font-weight: 600; color: var(--ink-2); margin-bottom: 14px; letter-spacing: 0.2px; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
  .tile { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .tile .v { font-size: 24px; font-weight: 650; }
  .tile .l { color: var(--muted); font-size: 12px; margin-top: 2px; }
  .tile .s { color: var(--ink-2); font-size: 11.5px; margin-top: 1px; }
  .legend { display: flex; gap: 16px; margin-bottom: 10px; font-size: 12px; color: var(--ink-2); }
  .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; }
  .chart { display: flex; align-items: flex-end; gap: 4px; height: 170px; border-bottom: 1px solid var(--grid); }
  .bar { flex: 1; display: flex; flex-direction: column; justify-content: flex-end; height: 100%; position: relative; min-width: 14px; }
  .stack { display: flex; flex-direction: column-reverse; justify-content: flex-start; gap: 2px; height: calc(100% - 18px); }
  .seg { border-radius: 4px 4px 0 0; min-height: 2px; }
  .seg.s1 { background: var(--s1); } .seg.s2 { background: var(--s2); } .seg.s3 { background: var(--s3); }
  .bar .x { color: var(--muted); font-size: 10px; text-align: center; height: 18px; padding-top: 4px; white-space: nowrap; }
  .bar:hover .seg { filter: brightness(1.15); }
  #tip { position: fixed; background: #26262444; backdrop-filter: blur(8px); background: #262624; border: 1px solid var(--border); border-radius: 8px;
         padding: 6px 10px; font-size: 12px; color: var(--ink-2); pointer-events: none; display: none; z-index: 5; max-width: 340px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; color: var(--muted); font-weight: 500; font-size: 11.5px; padding: 6px 10px; border-bottom: 1px solid var(--grid); }
  td { padding: 8px 10px; border-bottom: 1px solid var(--grid); vertical-align: top; }
  tr:last-child td { border-bottom: none; }
  .num { font-variant-numeric: tabular-nums; white-space: nowrap; }
  .dim { color: var(--muted); font-size: 12px; }
  .who { font-weight: 550; }
  .pill { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 11.5px; border: 1px solid var(--border); color: var(--ink-2); }
  .pill.k-commands   { border-color: color-mix(in srgb, var(--s1) 55%, transparent); }
  .pill.k-dictations { border-color: color-mix(in srgb, var(--s2) 55%, transparent); }
  .pill.k-meetings   { border-color: color-mix(in srgb, var(--s3) 55%, transparent); }
  .split { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
  @media (max-width: 900px) { .split { grid-template-columns: 1fr; } }
  .privacy { color: var(--muted); font-size: 11.5px; margin-top: 18px; }
</style></head><body>
<h1>QuickMind — Activity</h1>
<div class="sub">Generated ${new Date().toLocaleString()} · metadata only, no user content · local file, for the operator's eyes</div>

<div class="tiles">${tiles.map(t => `<div class="tile"><div class="v">${t.value}</div><div class="l">${t.label}</div>${t.sub ? `<div class="s">${t.sub}</div>` : ''}</div>`).join('')}</div>

<section style="margin-top:18px">
  <h2>Actions per day — last ${DAYS} days</h2>
  <div class="legend">${SERIES.map((s, i) => `<span><i style="background:var(--s${i + 1})"></i>${s.label}</span>`).join('')}</div>
  <div class="chart">${chartBars}</div>
</section>

<section>
  <h2>Users (${perUser.length}) — most recently active first</h2>
  <table>
    <tr><th>User</th><th>Last active</th><th>Conversations</th><th>Dictations</th><th>Meetings</th><th>Credits 30d</th></tr>
    ${userRows}
  </table>
</section>

<section>
  <h2>Recent activity (last ${feed.length} actions) · meetings: ${int(engineRow.local?.cnt)} local (${mins(engineRow.local?.secs)}) / ${int(engineRow.deepgram?.cnt)} Deepgram (${mins(engineRow.deepgram?.secs)})</h2>
  <table>
    <tr><th>When</th><th>User</th><th>Action</th><th>Model</th><th>Took</th><th>Credits</th></tr>
    ${feedRows}
  </table>
</section>

<div class="privacy">This report is generated locally from the database and intentionally contains no conversation text, dictation text, transcripts, or titles — activity metadata only. Delete the file when you're done; regenerate any time with <code>node server/scripts/activity-report.js</code>.</div>

<div id="tip"></div>
<script>
  // Hover tooltip for the daily bars.
  const tip = document.getElementById('tip');
  document.querySelectorAll('.bar').forEach(b => {
    b.addEventListener('mousemove', e => {
      tip.textContent = b.dataset.tip;
      tip.style.display = 'block';
      tip.style.left = Math.min(e.clientX + 14, innerWidth - 360) + 'px';
      tip.style.top = (e.clientY + 14) + 'px';
    });
    b.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  });
</script>
</body></html>`;

  fs.writeFileSync(OUT, html);
  console.log(`Activity report written → ${OUT}`);
  console.log(`Open it in a browser (double-click the file). Metadata only — no user content.`);
}

main().catch(e => { console.error('activity-report failed:', e.message); process.exit(1); });

#!/usr/bin/env node
'use strict';

/**
 * scorecard.js — does QuickMind send each everyday request where it belongs?
 * (ADR 0038)
 *
 *   node server/scripts/scorecard.js [options]
 *
 *   --only a,b    only these cases (--list names them)
 *   --area NAME   only one area (notes, meetings, tasks, reminders, calendar,
 *                 memory, screen, web, files, email, rules, dictionary,
 *                 google, paste, model)
 *   --all         print every case, not only the ones that go wrong
 *   --json        the results as JSON
 *   --list        name the cases and stop
 *
 * The live run, with real models (needs OPENROUTER_API_KEY, from the command
 * line or the repo's .env):
 *
 *   OPENROUTER_API_KEY=… node server/scripts/scorecard.js --live [options]
 *
 *   --flow F         today | model | both (default both): today's word lists,
 *                    or the answering model deciding what to look up (ADR 0038)
 *   --screen S       model flow only: gate (today's desktop, the default) or
 *                    always (everything in front is sent, as the desktop will)
 *   --model K        every case on one model (a key of OPENROUTER.models);
 *                    default Auto, the routing most people get
 *   --runs N         answers per request and side (default 2: one answer is
 *                    luck; a request counts as right only when every run is)
 *   --variants a,b   a flow once per candidate (scorecard/variants.js:
 *                    current, no-meaning, short, today-results, flash-lite,
 *                    haiku-floor, luna-floor, today-flash, on-gpt-4o,
 *                    rule-and-now, reply-here, before-drafts,
 *                    today-before-drafts),
 *                    side by side with
 *                    today, each request in a grid, each miss quoted. One run
 *                    compares several fixes instead of one. The candidates
 *                    replace the model flow as it runs: name `current` too,
 *                    or there is nothing to compare them with.
 *   --concurrency N  requests at once (default 3; a rate-limited request
 *                    waits and runs again, twice at most)
 *   --out FILE       where the report with every answer goes
 *   --dry-run        what would run, and on which model; nothing is sent
 *   --print          print each answer under its line, with what it looked
 *                    up and made (best with --only)
 *   --verbose        keep the server's own log lines
 *
 * Cost: 105 cases x 2 sides x 2 runs, ~8k input tokens each on Auto: about a
 * dollar. A few cases search the web (OpenRouter's web plugin).
 *
 * Today's routing: no AI calls and no key. Each case (scorecard/cases.js) runs
 * through the word lists that decide, before any model sees the request,
 * whether the screen is sent, whether saved data is looked up, whether it
 * goes to a web search and what is forced afterwards
 * (scorecard/todayRouting.js), and is judged against what the request means
 * (scorecard/score.js). This scores where requests are SENT; whether the
 * answers come out right is what the live run with a key measures.
 *
 * Exit code 0 always: this reports, it does not gate.
 */

// The key for --live comes from the command line or, like the other scripts
// here, from the repo's .env (a key given on the command line wins).
require('dotenv').config({ path: require('path').join(__dirname, '..', '..', '.env') });

const { CASES } = require('../scorecard/cases');
const { decide } = require('../scorecard/todayRouting');
const { judgeToday, tally } = require('../scorecard/score');

function parseArgs(argv) {
  const o = { only: null, area: null, all: false, json: false, list: false,
    live: false, flow: 'both', screen: 'gate', model: 'auto', concurrency: 3, runs: 2, out: null, dry: false, verbose: false, print: false, variants: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--only') o.only = String(argv[++i] || '').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--area') o.area = String(argv[++i] || '').trim();
    else if (a === '--all') o.all = true;
    else if (a === '--json') o.json = true;
    else if (a === '--list') o.list = true;
    else if (a === '--live') o.live = true;
    else if (a === '--flow') o.flow = String(argv[++i] || '');
    else if (a === '--screen') o.screen = String(argv[++i] || '');
    else if (a === '--model') o.model = String(argv[++i] || '');
    else if (a === '--concurrency') o.concurrency = Math.max(1, parseInt(argv[++i], 10) || 3);
    else if (a === '--runs') o.runs = Math.max(1, parseInt(argv[++i], 10) || 2);
    else if (a === '--variants') o.variants = String(argv[++i] || '').split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--out') o.out = String(argv[++i] || '');
    else if (a === '--dry-run') o.dry = true;
    else if (a === '--verbose') o.verbose = true;
    else if (a === '--print') o.print = true;
    else if (a === '--help' || a === '-h') { o.help = true; }
    else throw new Error(`unknown option ${a}`);
  }
  return o;
}

function runToday(cases) {
  return cases.map((c) => {
    const decision = decide(c);
    return { case: c, decision, verdict: judgeToday(c, decision) };
  });
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '0%');

function report(results, { all = false } = {}) {
  const t = tally(results);
  const out = [];
  out.push('QuickMind scorecard: where today\'s word lists send each request (no AI calls)');
  out.push('');
  out.push(`${t.total} everyday requests.`);
  out.push(`  OK       ${String(t.ok).padStart(3)}  ${pct(t.ok, t.total).padStart(4)}`);
  out.push(`  Pushed   ${String(t.pushed).padStart(3)}  ${pct(t.pushed, t.total).padStart(4)}   the AI has what it needs, but is pointed somewhere else first`);
  out.push(`  Wrong    ${String(t.wrong).padStart(3)}  ${pct(t.wrong, t.total).padStart(4)}   the AI cannot get what it needs, or something unasked for is made`);
  out.push('');
  out.push('By area:');
  for (const [area, a] of Object.entries(t.byArea)) {
    out.push(`  ${area.padEnd(10)} ${String(a.total).padStart(3)}   ok ${String(a.ok).padStart(2)}   pushed ${String(a.pushed).padStart(2)}   wrong ${String(a.wrong).padStart(2)}`);
  }
  const show = (status, title) => {
    const rows = results.filter((r) => r.verdict.status === status);
    if (!rows.length) return;
    out.push('');
    out.push(`${title}:`);
    for (const r of rows) {
      out.push(`  ${r.case.id}`);
      out.push(`     says:   "${r.case.say}"${r.case.screen ? `   [on screen: ${r.case.screen}]` : ''}${r.case.history ? '   [follow-up]' : ''}`);
      out.push(`     means:  ${r.case.why}`);
      for (const w of [...r.verdict.wrong, ...r.verdict.pushed]) out.push(`     today:  ${w}`);
    }
  };
  show('wrong', 'Wrong');
  show('pushed', 'Pushed');
  if (all) show('ok', 'OK');
  const modelNotes = results.filter((r) => r.verdict.notes.some((n) => n.includes('code model')));
  if (modelNotes.length) {
    out.push('');
    out.push('Model picked by a word (noted, not counted):');
    for (const r of modelNotes) out.push(`  ${r.case.id}: "${r.case.say}" goes to ${r.decision.model}`);
  }
  const extra = results.filter((r) => r.verdict.notes.some((n) => n.includes('extra lookup')));
  if (extra.length) {
    out.push('');
    out.push(`An extra lookup round with nothing to look up: ${extra.length} of ${t.total} requests wait 0.5 to 1.5 s longer.`);
  }
  return out.join('\n');
}

// ── The live run ────────────────────────────────────────────────────────────
async function _pool(tasks, n) {
  const out = new Array(tasks.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => {
    while (next < tasks.length) { const i = next++; out[i] = await tasks[i](); }
  }));
  return out;
}

// A case on one side, over its runs: right every time, wrong every time,
// both (flaky: one run is luck, not a verdict), or never ran.
function aggregate(runs) {
  const ran = runs.filter((x) => x.verdict.status !== 'error');
  const passes = ran.filter((x) => x.verdict.status === 'ok').length;
  const status = !ran.length ? 'error' : passes === ran.length ? 'ok' : passes === 0 ? 'wrong' : 'flaky';
  const misses = [...new Set(runs.flatMap((x) => (x.verdict.status === 'ok' ? [] : x.verdict.misses)))];
  return { runs, status, passes, ran: ran.length, misses };
}

// One column of the live run: today's flow, or the model flow as on this
// branch, or as a candidate (scorecard/variants.js).
function liveSides(flows, variantIds) {
  const sides = [];
  if (flows.includes('today')) sides.push({ id: 'today', flow: 'today', variant: null });
  if (flows.includes('model')) {
    if (variantIds && variantIds.length) {
      const { VARIANTS } = require('../scorecard/variants');
      for (const id of variantIds) {
        if (!VARIANTS[id]) throw new Error(`--variants takes: ${Object.keys(VARIANTS).join(', ')}`);
        sides.push({ id, flow: VARIANTS[id].flow || 'model', variant: VARIANTS[id] });
      }
    } else sides.push({ id: 'model', flow: 'model', variant: null });
  }
  return sides;
}

// Older callers name sides by flow ('today', 'model').
const _asSides = (sides) => sides.map((s) => (typeof s === 'string' ? { id: s, flow: s, variant: null } : s));

const sideLabel = (s, meta) => (s.variant ? `${s.id}: ${s.variant.label}`
  : s.flow === 'today' ? "today's word lists"
    : `the model decides${meta.screen === 'always' ? ', screen always sent' : ''}`);

// The start of an answer that went wrong, on one line: what it did instead.
function _excerpt(agg) {
  const x = (agg.runs || []).find((y) => y.verdict && y.verdict.status !== 'ok' && y.verdict.status !== 'error');
  if (!x || !x.run) return '';
  const text = String(x.run.error ? `ERROR ${x.run.error}` : x.run.answer || '').replace(/\s+/g, ' ').trim();
  const looked = x.run.lookups && x.run.lookups.length ? ` [looked up: ${x.run.lookups.join(' | ').slice(0, 60)}]` : '';
  return `e.g.${looked} «${text.slice(0, 220)}${text.length > 220 ? '…' : ''}»`;
}

function liveReport(rows, sidesIn, meta) {
  const sides = _asSides(sidesIn);
  const out = [];
  const count = (id, st) => rows.filter((r) => r[id] && r[id].status === st).length;
  out.push(`QuickMind scorecard, live: ${rows.length} everyday requests, ${meta.runs} run${meta.runs === 1 ? '' : 's'} each per side, through real models (${meta.routing}).`);
  out.push('');
  const W = Math.max(40, ...sides.map((s) => sideLabel(s, meta).length + 1));
  out.push(`  ${''.padEnd(W)} right  flaky  wrong  failed to run`);
  for (const s of sides) {
    out.push(`  ${sideLabel(s, meta).padEnd(W)} ${String(count(s.id, 'ok')).padStart(5)}  ${String(count(s.id, 'flaky')).padStart(5)}  ${String(count(s.id, 'wrong')).padStart(5)}  ${String(count(s.id, 'error')).padStart(6)}`);
  }
  out.push('');
  out.push('right: every run right. flaky: right in some runs only (luck, not a verdict). wrong: every run wrong.');
  // Answers with no INTENT line, on every request, not only where a paste is
  // judged: without it nothing can be pasted, looked up or searched for.
  const noHeader = sides.map((s) => {
    let n = 0, all = 0;
    for (const r of rows) {
      const a = r[s.id];
      if (!a) continue;
      all += a.ran || 0;
      n += (a.runs || []).filter((x) => x.run && x.run.noHeader).length;
    }
    return `${s.id} ${n} of ${all}`;
  });
  out.push(`Answers with no INTENT line (nothing pasted, looked up or searched): ${noHeader.join(', ')}.`);
  if (sides.length > 2) {
    out.push('');
    out.push('Each request, right in how many of its runs:');
    const idW = Math.max(...rows.map((r) => r.case.id.length));
    const colW = sides.map((s) => Math.max(s.id.length, 5));
    out.push(`  ${''.padEnd(idW)}  ${sides.map((s, i) => s.id.padStart(colW[i])).join('  ')}`);
    for (const r of rows) out.push(`  ${r.case.id.padEnd(idW)}  ${sides.map((s, i) => (r[s.id] ? `${r[s.id].passes}/${r[s.id].ran}` : '-').padStart(colW[i])).join('  ')}`);
  }
  if (sides.some((s) => s.id === 'today')) {
    for (const s of sides.filter((x) => x.id !== 'today')) {
      const fixed = rows.filter((r) => r[s.id].status === 'ok' && (r.today.status === 'wrong' || r.today.status === 'flaky'));
      const broke = rows.filter((r) => r.today.status === 'ok' && (r[s.id].status === 'wrong' || r[s.id].status === 'flaky'));
      out.push('');
      out.push(`Fixed by ${s.variant ? s.id : 'the model deciding'} (right every time, today was not): ${fixed.length}`);
      for (const r of fixed) out.push(`  + ${r.case.id}: "${r.case.say}"  (today ${r.today.passes}/${r.today.ran})`);
      out.push(`Broken by ${s.variant ? s.id : 'it'} (right every time today, not now): ${broke.length}`);
      for (const r of broke) out.push(`  - ${r.case.id}: "${r.case.say}"  (now ${r[s.id].passes}/${r[s.id].ran}: ${r[s.id].misses.join('; ')})`);
    }
  }
  if (sides.length <= 2) {
    for (const s of sides) {
      const bad = rows.filter((r) => r[s.id] && r[s.id].status !== 'ok');
      if (!bad.length) continue;
      out.push('');
      out.push(`Not right every time (${s.id}):`);
      for (const r of bad) {
        out.push(`  ${r.case.id} [${r[s.id].status} ${r[s.id].passes}/${r[s.id].ran}]: ${r[s.id].misses.join('; ')}`);
        const ex = _excerpt(r[s.id]);
        if (ex) out.push(`      ${ex}`);
      }
    }
  } else {
    const bad = rows.filter((r) => sides.some((s) => r[s.id] && r[s.id].status !== 'ok'));
    if (bad.length) {
      out.push('');
      out.push('What went wrong, where:');
      for (const r of bad) {
        out.push(`  ${r.case.id}: "${r.case.say}"`);
        for (const s of sides) {
          if (!r[s.id] || r[s.id].status === 'ok') continue;
          out.push(`     ${s.id} [${r[s.id].passes}/${r[s.id].ran}]: ${r[s.id].misses.join('; ')}`);
          const ex = _excerpt(r[s.id]);
          if (ex) out.push(`        ${ex}`);
        }
      }
    }
  }
  return out.join('\n');
}

function liveMarkdown(rows, sidesIn, meta) {
  const sides = _asSides(sidesIn);
  const md = [`# QuickMind scorecard, live`, '', `${meta.when} · ${meta.routing} · ${meta.runs} run(s) each${meta.screen === 'always' ? ' · screen always sent' : ''}`, ''];
  for (const s of sides) if (s.variant) md.push(`- **${s.id}**: ${s.variant.label}${s.variant.why ? `. ${s.variant.why}` : ''}`);
  if (sides.some((s) => s.variant)) md.push('');
  for (const r of rows) {
    md.push(`## ${r.case.id}`, '', `> ${r.case.say}`, '', `${r.case.why}${r.case.screen ? ` (on screen: ${r.case.screen})` : ''}`, '');
    for (const s of sides) {
      r[s.id].runs.forEach((x, i) => {
        md.push(`**${s.id} #${i + 1}** · ${x.verdict.status}${x.verdict.misses.length ? `: ${x.verdict.misses.join('; ')}` : ''} · ${x.run.model || '?'} · ${(x.run.ms / 1000).toFixed(1)} s`
          + `${x.run.lookups.length ? ` · looked up: ${x.run.lookups.join(' | ')}` : ''}${x.run.web ? ` · web${x.run.searched ? `: ${x.run.searched}` : ''}` : ''}`
          + `${x.run.made.size ? ` · made: ${[...x.run.made].join(', ')}` : ''}`
          + `${x.run.paste ? ' · pasted' : ''}${x.run.noHeader ? ' · no INTENT line' : ''}`, '');
        md.push('```', (x.run.error ? `ERROR ${x.run.error}` : x.run.answer.trim()) || '(empty)', '```', '');
      });
    }
  }
  return md.join('\n');
}

// A model the provider is rate-limiting answers again after a wait: a 429 is
// the provider's load, not the case's answer.
const TRANSIENT = /\b(429|503|529)\b|overloaded|stalled|timed out/i;
const _sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function mainLive(o, cases) {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const logger = require('../logger');
  if (!o.verbose) {
    // The step loop meters each lookup into a database a laptop does not have
    // (a "recordUsage failed" line per call), and the clients log every retry.
    logger.info = () => {};
    logger.warn = () => {};
    logger.error = () => {};
    require('../usageMeter').meterLLM = () => {};
  }
  const { runCase, judgeLive } = require('../scorecard/live');
  const { OPENROUTER } = require('../config');
  const flows = o.flow === 'both' ? ['today', 'model'] : [o.flow];
  if (!flows.every((f) => f === 'today' || f === 'model')) throw new Error('--flow takes today, model or both');
  if (!['gate', 'always'].includes(o.screen)) throw new Error('--screen takes gate or always');
  if (o.model !== 'auto' && !OPENROUTER.models[o.model]) throw new Error(`--model takes auto or one of: ${Object.keys(OPENROUTER.models).join(', ')}`);
  const routing = o.model === 'auto' ? 'Auto routing, Pro account' : `model ${o.model}`;
  const runs = Math.max(1, o.runs || 2);
  if (o.variants && !flows.includes('model')) throw new Error('--variants compares versions of the model flow: use --flow both or model');
  const sides = liveSides(flows, o.variants);
  // The candidates replace the model flow as it runs: without `current` there
  // is no "after" to compare them with (2026-11-04: a drafts run with only the
  // two "before" sides).
  if (o.variants && o.variants.length && !o.variants.includes('current')) {
    console.log('Note: `current` (the model flow as it runs now) is not in this run. Add it to --variants to compare the candidates with it.\n');
  }
  if (o.dry) {
    const { decide } = require('../scorecard/todayRouting');
    for (const c of cases) {
      const d = decide(c);
      console.log(`${c.id.padEnd(34)} today: ${d.model.padEnd(18)} screen ${d.screenSent ? 'sent' : 'not sent'}${d.stepLoop ? ', lookup first' : ''}${d.web ? ', web' : ''}`);
    }
    for (const sd of sides.filter((x) => x.variant && x.variant.floor)) {
      const { __routing } = require('../aiServices');
      const floored = cases.filter((c) => __routing._routeAuto(c.say, (c.history || []).length, '', false, { allowPremium: true }) === 'gemini-flash-lite');
      console.log(`${sd.id}: ${OPENROUTER.models[sd.variant.floor]} instead of Flash-Lite for ${floored.length} of ${cases.length} requests`);
    }
    console.log(`\n${cases.length * sides.length * runs} answers would run (${sides.map((x) => x.id).join(' + ')}, ${runs} each). Nothing was sent.`);
    return 0;
  }
  try { require('../llmAuth').openRouterKey(); } catch {
    throw new Error('OPENROUTER_API_KEY is not set. Put it in the repo\'s .env, or run: OPENROUTER_API_KEY=… node server/scripts/scorecard.js --live');
  }
  const total = cases.length * sides.length * runs;
  console.log(`${total} answers to run (${cases.length} requests × ${sides.map((x) => x.id).join(', ')} × ${runs}), ${o.concurrency} at a time. A few minutes.\n`);
  const tasks = [];
  const rows = cases.map((c) => ({ case: c, results: Object.fromEntries(sides.map((x) => [x.id, []])) }));
  const sideW = Math.max(5, ...sides.map((x) => x.id.length));
  let done = 0;
  for (const row of rows) {
    for (const sd of sides) {
      for (let k = 0; k < runs; k++) {
        tasks.push(async () => {
          let run;
          for (let attempt = 0; attempt < 3; attempt++) {
            run = await runCase(row.case, { flow: sd.flow, variant: sd.variant, screen: o.screen, preferredModel: o.model });
            if (!run.error || !TRANSIENT.test(run.error)) break;
            await _sleep(15000 * (attempt + 1));
          }
          const verdict = judgeLive(row.case, run);
          row.results[sd.id].push({ run, verdict });
          done++;
          console.log(`[${String(done).padStart(String(total).length)}/${total}] ${row.case.id.padEnd(32)} ${sd.id.padEnd(sideW)} ${verdict.status.padEnd(5)} ${String(run.model || '?').padEnd(28)} ${(run.ms / 1000).toFixed(1)}s${verdict.misses.length ? `  ${verdict.misses[0]}` : ''}`);
          if (o.print) {
            const facts = [
              run.lookups.length ? `looked up: ${run.lookups.join(' | ')}` : 'no lookup',
              run.web ? `web${run.searched ? `: ${run.searched}` : ''}` : '',
              `made: ${run.made.size ? [...run.made].join(', ') : 'nothing'}`,
            ].filter(Boolean).join(' · ');
            const text = (run.error ? `ERROR ${run.error}` : run.answer.trim()) || '(empty)';
            const lines = text.slice(0, 900).split('\n').slice(0, 14);
            console.log(`      ${facts}\n${lines.map((l) => `      │ ${l}`).join('\n')}${text.length > 900 ? '\n      │ …' : ''}\n`);
          }
        });
      }
    }
  }
  await _pool(tasks, o.concurrency);
  for (const row of rows) for (const sd of sides) row[sd.id] = aggregate(row.results[sd.id]);
  const meta = { routing, screen: o.screen, runs };
  console.log(`\n${liveReport(rows, sides, meta)}`);
  const stamp = new Date().toISOString();
  const file = o.out || path.join(os.tmpdir(), `scorecard-live-${stamp.replace(/[:.]/g, '-')}.md`);
  fs.writeFileSync(file, liveMarkdown(rows, sides, { ...meta, when: stamp.slice(0, 16).replace('T', ' ') + ' UTC' }));
  console.log(`\nEvery answer, side by side: ${file}`);
  return 0;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(require('fs').readFileSync(__filename, 'utf8').split('\n').slice(3, 50).join('\n')); return 0; }
  let cases = CASES;
  if (o.list) { for (const c of cases) console.log(`${c.area.padEnd(10)} ${c.id.padEnd(34)} ${c.say}`); return 0; }
  if (o.only) cases = cases.filter((c) => o.only.includes(c.id));
  if (o.area) cases = cases.filter((c) => c.area === o.area);
  if (!cases.length) throw new Error('no cases match');
  if (o.live) return mainLive(o, cases);
  const results = runToday(cases);
  if (o.json) {
    console.log(JSON.stringify({
      tally: tally(results),
      results: results.map((r) => ({ id: r.case.id, area: r.case.area, say: r.case.say, verdict: r.verdict, decision: r.decision })),
    }, null, 2));
    return 0;
  }
  console.log(report(results, { all: o.all }));
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code || 0), (e) => { console.error(`scorecard: ${e.message}`); process.exit(2); });
}

module.exports = { runToday, report, parseArgs, liveReport, liveMarkdown, liveSides, aggregate };

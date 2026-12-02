#!/usr/bin/env node
'use strict';


const { embeddingSettings, teiEmbed } = require('../embeddings');

const FACTS = [
  'Dana Whitfield is the Acme account manager and handles their renewal.',
  'The Northside clinic opens at 7:30 on weekdays and is closed on Sundays.',
  'Sami prefers emails signed with just his first name.',
  'The quarterly board report is due the first Friday after the quarter ends.',
  'Facility 114 in Columbus has 42 licensed beds and a memory care wing.',
];
const QUESTIONS = [
  ['who handles the Acme renewal?', 0],
  ['when is the board report due', 3],
  ['how many beds does the Columbus facility have', 4],
];
const CHUNK = ('The facility review covered staffing, admissions, the dietary program and '
  + 'the state survey findings from last spring. ').repeat(14).slice(0, 1500);
const SCREEN = ('Re: Q3 census numbers. Hi team, attached are the census figures for every '
  + 'facility in the northern region. ').repeat(8).slice(0, 600);

function cos(a, b) {
  let d = 0, x = 0, y = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; }
  return d / (Math.sqrt(x) * Math.sqrt(y) || 1);
}

async function timed(label, texts, kind, settings, runs = 3) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = process.hrtime.bigint();
    await teiEmbed(texts, { kind, settings });
    times.push(Number(process.hrtime.bigint() - t0) / 1e6);
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)];
  console.log(`  ${label.padEnd(44)} ${median.toFixed(0).padStart(6)} ms${texts.length > 1 ? `  (${(median / texts.length).toFixed(0)} ms a text)` : ''}`);
  return median;
}

async function main() {
  const s = embeddingSettings();
  if (s.provider !== 'tei') {
    console.error(`EMBEDDINGS_PROVIDER is ${s.provider}: this measures TEI (a company's own server).`);
    process.exit(2);
  }
  console.log(`${s.model} on TEI at ${s.url}: ${s.dims} numbers a text\n`);

  process.stdout.write('  warming up… ');
  await teiEmbed(['warm up'], { settings: s });
  console.log('ready\n');

  console.log('Latency (median of 3):');
  const search = await timed('a search (request + start of the screen)', [`reply to this and confirm the dates\n${SCREEN}`], 'query', s);
  await timed('a remembered fact', [FACTS[0]], 'document', s);
  await timed('a stored chunk (1,500 characters)', [CHUNK], 'document', s);
  await timed('32 chunks at once (an attachment search)', Array(32).fill(CHUNK.slice(0, 600)), 'document', s, 2);

  console.log('\nRanking (the right fact first?):');
  const facts = await teiEmbed(FACTS, { settings: s });
  let right = 0;
  for (const [q, want] of QUESTIONS) {
    const [qv] = await teiEmbed([q], { kind: 'query', settings: s });
    const ranked = facts.map((v, i) => ({ i, score: cos(qv, v) })).sort((a, b) => b.score - a.score);
    const ok = ranked[0].i === want;
    if (ok) right += 1;
    console.log(`  ${ok ? 'yes' : 'NO '}  "${q}" → ${FACTS[ranked[0].i].slice(0, 60)}… (${ranked[0].score.toFixed(2)})`);
  }

  console.log(`\n${right} of ${QUESTIONS.length} ranked right; a search takes ${search.toFixed(0)} ms.`);
  if (search > 1000) console.log('A search over a second is felt on every command: try a smaller model.');
}

main().catch((e) => { console.error(e.message); process.exit(1); });

'use strict';

/**
 * evalDictationLib.js — Pure analysis functions for the dictation accuracy eval.
 *
 * Works over rows from the dictation_pairs table (raw_text, cleaned_text,
 * confidence, cleanup_path, app_context, created_at, …) and answers:
 *
 *   1. Where is Deepgram struggling?   → confidence distribution, per-app stats
 *   2. Was STT confidently wrong?      → high-confidence rows the LLM had to edit heavily
 *   3. What does it systematically mishear? → aligned word substitutions raw→cleaned
 *   4. What should be in the dictionary?    → casing-only fixes (keyterm candidates)
 *   5. Is the cleanup layer behaving?  → path distribution, safety-reject rate
 *
 * No DB access here — everything is pure so it can be unit-tested. The CLI
 * runner (eval-dictation.js) does the querying and calls analyzePairs().
 */

// Filler tokens the cleanup is SUPPOSED to delete — excluded from mishear mining.
const FILLERS = new Set(['um', 'uh', 'erm', 'er', 'err', 'hmm', 'hm', 'ah']);

// ── Tokenization ──────────────────────────────────────────────────────────────

/** Split into word tokens, stripping markdown/punctuation noise but keeping case. */
function tokenize(text) {
  if (!text) return [];
  return text
    .replace(/[*_`#>\[\]()]/g, ' ')          // markdown markers
    .split(/\s+/)
    .map(t => t.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, '')) // edge punctuation
    .filter(Boolean);
}

/** Lowercased tokens — used for "did the words actually change" comparisons. */
function normTokens(text) {
  return tokenize(text).map(t => t.toLowerCase());
}

// ── Word-level edit distance + alignment ──────────────────────────────────────

/**
 * Word-level Levenshtein with backtrace. Returns { distance, ops } where ops is
 * a list of { type: 'sub'|'del'|'ins', a, b } describing how to turn `aTokens`
 * into `bTokens`. Inputs are capped to keep the DP cheap on pathological rows.
 */
function alignTokens(aTokens, bTokens, cap = 400) {
  const a = aTokens.slice(0, cap);
  const b = bTokens.slice(0, cap);
  const n = a.length, m = b.length;
  // DP table
  const d = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  // Backtrace
  const ops = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] && a[i - 1] === b[j - 1]) {
      i--; j--; // match
    } else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) {
      ops.push({ type: 'sub', a: a[i - 1], b: b[j - 1] }); i--; j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) {
      ops.push({ type: 'del', a: a[i - 1], b: null }); i--;
    } else {
      ops.push({ type: 'ins', a: null, b: b[j - 1] }); j--;
    }
  }
  return { distance: d[n][m], ops: ops.reverse() };
}

/**
 * How much did cleanup change the words? 0 = identical wording, 1 = everything
 * changed. Case-insensitive: punctuation/casing the cleanup is supposed to add
 * doesn't count as change.
 */
function editRatio(rawText, cleanedText) {
  const a = normTokens(rawText);
  const b = normTokens(cleanedText);
  if (a.length === 0 && b.length === 0) return 0;
  const { distance } = alignTokens(a, b);
  return distance / Math.max(a.length, b.length, 1);
}

// ── Substitution mining ───────────────────────────────────────────────────────

/**
 * Word-level alignment that also emits 'match' ops (same lowercased token in
 * both texts). Used to recover both substitutions and casing-only differences.
 */
function alignWithMatches(aTokens, bTokens, cap = 400) {
  const a = aTokens.slice(0, cap);
  const b = bTokens.slice(0, cap);
  const n = a.length, m = b.length;
  const d = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) d[i][0] = i;
  for (let j = 0; j <= m; j++) d[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  const ops = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && d[i][j] === d[i - 1][j - 1]) {
      ops.push({ type: 'match', ai: i - 1, bi: j - 1 }); i--; j--;
    } else if (i > 0 && j > 0 && d[i][j] === d[i - 1][j - 1] + 1) {
      ops.push({ type: 'sub', ai: i - 1, bi: j - 1 }); i--; j--;
    } else if (i > 0 && d[i][j] === d[i - 1][j] + 1) {
      ops.push({ type: 'del', ai: i - 1, bi: -1 }); i--;
    } else {
      ops.push({ type: 'ins', ai: -1, bi: j - 1 }); j--;
    }
  }
  return ops.reverse();
}

/**
 * Extract word-level differences (raw → cleaned) from one pair.
 *  - mishears: aligned substitutions of DIFFERENT words — likely STT errors the
 *    cleanup corrected. Fillers and numeral formatting are excluded.
 *  - casings:  same word, different case — dictionary/keyterm candidates.
 */
function mineSubstitutions(rawText, cleanedText) {
  const a = tokenize(rawText);
  const b = tokenize(cleanedText);
  const ops = alignWithMatches(a.map(t => t.toLowerCase()), b.map(t => t.toLowerCase()));
  const mishears = [];
  const casings = [];
  for (const op of ops) {
    if (op.type === 'sub') {
      const rawTok = a[op.ai], cleanTok = b[op.bi];
      if (!rawTok || !cleanTok) continue;
      if (FILLERS.has(rawTok.toLowerCase())) continue;
      if (/^\d+$/.test(rawTok) || /^\d+$/.test(cleanTok)) continue;
      mishears.push({ raw: rawTok, cleaned: cleanTok });
    } else if (op.type === 'match') {
      const rawTok = a[op.ai], cleanTok = b[op.bi];
      if (rawTok !== cleanTok && /[A-Z]/.test(cleanTok)) {
        casings.push({ raw: rawTok, cleaned: cleanTok });
      }
    }
  }
  return { mishears, casings };
}

// ── Aggregate analysis ────────────────────────────────────────────────────────

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

/**
 * Analyze an array of dictation_pairs rows.
 * Row shape: { raw_text, cleaned_text, confidence, cleanup_path, app_context,
 *              word_count, skipped_llm, model_used, created_at }
 */
function analyzePairs(rows, opts = {}) {
  const worstSampleCount = opts.worstSamples ?? 15;
  const minSubCount      = opts.minSubCount ?? 2;

  const total = rows.length;
  const paths = {};
  const confidences = [];
  const perApp = new Map();   // app → { n, confSum, lowConf }
  const editRatios = [];      // { ratio, confidence, row }
  const subCounts = new Map();    // "raw→cleaned" → count (mishears)
  const casingCounts = new Map(); // "raw→cleaned" → count (dictionary candidates)
  let confidentButHeavilyEdited = 0; // confidence ≥ 0.9 but editRatio ≥ 0.25

  for (const row of rows) {
    const path = row.cleanup_path || 'unknown';
    paths[path] = (paths[path] || 0) + 1;

    const conf = typeof row.confidence === 'number' ? row.confidence : null;
    if (conf !== null) confidences.push(conf);

    const app = (row.app_context || '(none)').slice(0, 40);
    if (!perApp.has(app)) perApp.set(app, { n: 0, confSum: 0, lowConf: 0 });
    const appStat = perApp.get(app);
    appStat.n++;
    if (conf !== null) {
      appStat.confSum += conf;
      if (conf < 0.72) appStat.lowConf++;
    }

    const ratio = editRatio(row.raw_text, row.cleaned_text);
    editRatios.push({ ratio, confidence: conf, row });
    if (conf !== null && conf >= 0.9 && ratio >= 0.25) confidentButHeavilyEdited++;

    const { mishears, casings } = mineSubstitutions(row.raw_text, row.cleaned_text);
    for (const s of mishears) {
      const key = `${s.raw.toLowerCase()} → ${s.cleaned.toLowerCase()}`;
      subCounts.set(key, (subCounts.get(key) || 0) + 1);
    }
    for (const s of casings) {
      const key = `${s.raw} → ${s.cleaned}`;
      casingCounts.set(key, (casingCounts.get(key) || 0) + 1);
    }
  }

  confidences.sort((x, y) => x - y);
  const lowConfCount  = confidences.filter(c => c < 0.72).length;
  const midConfCount  = confidences.filter(c => c >= 0.72 && c < 0.9).length;

  // Worst rows: lowest confidence first, then heaviest edits
  const worst = [...editRatios]
    .filter(e => e.confidence !== null)
    .sort((x, y) => (x.confidence - y.confidence) || (y.ratio - x.ratio))
    .slice(0, worstSampleCount)
    .map(e => ({
      confidence: e.confidence,
      editRatio:  Number(e.ratio.toFixed(2)),
      app:        (e.row.app_context || '').slice(0, 30),
      raw:        (e.row.raw_text || '').slice(0, 100),
      cleaned:    (e.row.cleaned_text || '').slice(0, 100),
    }));

  const topSubs = [...subCounts.entries()]
    .filter(([, n]) => n >= minSubCount)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 25)
    .map(([key, n]) => ({ sub: key, count: n }));

  const dictionaryCandidates = [...casingCounts.entries()]
    .filter(([, n]) => n >= minSubCount)
    .sort((x, y) => y[1] - x[1])
    .slice(0, 25)
    .map(([key, n]) => ({ fix: key, count: n }));

  const appBreakdown = [...perApp.entries()]
    .filter(([, s]) => s.n >= 3)
    .map(([app, s]) => ({
      app, n: s.n,
      avgConfidence: s.n ? Number((s.confSum / s.n).toFixed(3)) : null,
      lowConfPct:    s.n ? Number(((s.lowConf / s.n) * 100).toFixed(1)) : null,
    }))
    .sort((x, y) => (x.avgConfidence ?? 1) - (y.avgConfidence ?? 1))
    .slice(0, 15);

  const ratios = editRatios.map(e => e.ratio).sort((x, y) => x - y);

  return {
    total,
    paths,
    confidence: {
      n: confidences.length,
      p10: percentile(confidences, 10),
      p50: percentile(confidences, 50),
      p90: percentile(confidences, 90),
      belowRetranscribeThreshold: lowConfCount,          // < 0.72 — Deepgram clearly struggling
      belowFastPathGate: lowConfCount + midConfCount,    // < 0.90 — fast path won't trust it
    },
    editRatio: {
      p50: percentile(ratios, 50),
      p90: percentile(ratios, 90),
      confidentButHeavilyEdited,  // STT was sure AND the LLM rewrote ≥25% — confidently-wrong signal
    },
    safetyRejects: paths['safety_reject'] || 0,
    topSubstitutions: topSubs,
    dictionaryCandidates,
    appBreakdown,
    worstSamples: worst,
  };
}

// ── Report formatting ─────────────────────────────────────────────────────────

function fmtPct(n, total) {
  if (!total) return '0%';
  return ((n / total) * 100).toFixed(1) + '%';
}

function formatReport(a) {
  const L = [];
  L.push('═══ QuickMind Dictation Accuracy Report ═══');
  L.push('');
  L.push(`Rows analyzed: ${a.total}`);
  L.push('');
  L.push('── Cleanup path distribution ──');
  for (const [path, n] of Object.entries(a.paths).sort((x, y) => y[1] - x[1])) {
    L.push(`  ${path.padEnd(15)} ${String(n).padStart(6)}  (${fmtPct(n, a.total)})`);
  }
  L.push('');
  L.push('── STT confidence (Deepgram) ──');
  if (a.confidence.n === 0) {
    L.push('  (no confidence data)');
  } else {
    L.push(`  p10 ${a.confidence.p10?.toFixed(2)}   p50 ${a.confidence.p50?.toFixed(2)}   p90 ${a.confidence.p90?.toFixed(2)}`);
    L.push(`  below 0.72 (re-transcribe threshold): ${a.confidence.belowRetranscribeThreshold} (${fmtPct(a.confidence.belowRetranscribeThreshold, a.confidence.n)}) ← STT clearly struggling`);
    L.push(`  below 0.90 (fast-path gate):          ${a.confidence.belowFastPathGate} (${fmtPct(a.confidence.belowFastPathGate, a.confidence.n)})`);
  }
  L.push('');
  L.push('── How much cleanup changes the words (edit ratio, case-insensitive) ──');
  L.push(`  p50 ${a.editRatio.p50?.toFixed(2)}   p90 ${a.editRatio.p90?.toFixed(2)}`);
  L.push(`  confident-but-heavily-edited (conf ≥0.9, ≥25% rewritten): ${a.editRatio.confidentButHeavilyEdited} ← STT confidently WRONG`);
  L.push(`  safety rejects (LLM output discarded): ${a.safetyRejects}`);
  L.push('');
  if (a.topSubstitutions.length) {
    L.push('── Recurring word substitutions (likely systematic mishears) ──');
    for (const s of a.topSubstitutions) L.push(`  ${String(s.count).padStart(3)}×  ${s.sub}`);
    L.push('');
  }
  if (a.dictionaryCandidates.length) {
    L.push('── Dictionary candidates (recurring casing fixes → add for keyterm biasing) ──');
    for (const c of a.dictionaryCandidates) L.push(`  ${String(c.count).padStart(3)}×  ${c.fix}`);
    L.push('');
  }
  if (a.appBreakdown.length) {
    L.push('── Per-app confidence (lowest first) ──');
    for (const s of a.appBreakdown) {
      L.push(`  ${s.app.padEnd(32)} n=${String(s.n).padStart(4)}  avg conf ${s.avgConfidence ?? '—'}  low-conf ${s.lowConfPct ?? '—'}%`);
    }
    L.push('');
  }
  if (a.worstSamples.length) {
    L.push('── Worst transcripts (lowest confidence — review for accent/mishear patterns) ──');
    for (const w of a.worstSamples) {
      L.push(`  [conf ${w.confidence?.toFixed(2)} | edit ${w.editRatio} | ${w.app || '—'}]`);
      L.push(`    raw:     ${w.raw}`);
      L.push(`    cleaned: ${w.cleaned}`);
    }
    L.push('');
  }
  L.push('── How to read this ──');
  L.push('  • High "below 0.72" % → raw STT problem (accents/noise/vocab): consider keyterm');
  L.push('    growth, audio settings, or A/B another model. Cleanup can\'t fix unheard words.');
  L.push('  • High "confidently wrong" count → Deepgram mishears it doesn\'t know about —');
  L.push('    the strongest signal for trying an alternative STT model on these clips.');
  L.push('  • Dictionary candidates → add to your dictionary; keyterm biasing then fixes');
  L.push('    them AT THE SOURCE with zero latency.');
  return L.join('\n');
}

module.exports = {
  tokenize,
  normTokens,
  alignTokens,
  alignWithMatches,
  editRatio,
  mineSubstitutions,
  analyzePairs,
  formatReport,
};

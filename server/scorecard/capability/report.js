'use strict';

const STATUSES = Object.freeze(['pass', 'fail', 'manual', 'skipped']);
const COMPARE_COLUMN = 'Leading AI assistants (fill in by hand)';

const _empty = () => ({ cases: 0, pass: 0, fail: 0, manual: 0, skipped: 0 });

function tally(set, results) {
  const groups = {};
  const used = new Set(results.map((r) => r.group));
  for (const key of Object.keys(set.groups)) if (used.has(key)) groups[key] = _empty();
  const total = _empty();
  for (const r of results) {
    for (const t of [groups[r.group], total]) {
      t.cases += 1;
      t[r.status] += 1;
    }
  }
  return { groups, total, score: score(total) };
}

function score(t) {
  const pct = (n) => (t.cases ? Math.round((100 * n) / t.cases) : 0);
  return { passed: t.pass, of: t.cases, percent: pct(t.pass), withManual: t.pass + t.manual, percentWithManual: pct(t.pass + t.manual) };
}

const _cell = (text) => String(text == null ? '' : text).replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim();

function markdown(set, results, meta = {}) {
  const t = tally(set, results);
  const out = ['# Capability test set: result', ''];
  out.push(`- Set version: ${set.version}, ${results.length} of ${set.cases.length} cases`);
  if (meta.when) out.push(`- Run: ${meta.when}`);
  if (meta.release) out.push(`- Release: ${_cell(meta.release)}`);
  if (meta.switches) out.push(`- Switches on: ${Object.keys(meta.switches).filter((k) => meta.switches[k]).join(', ') || 'none'}`);
  out.push(`- Score: ${t.score.passed} of ${t.score.of} (${t.score.percent}%)${t.total.manual ? `; up to ${t.score.withManual} of ${t.score.of} (${t.score.percentWithManual}%) if every manual case is judged a pass` : ''}`);
  out.push('', '## By group', '');
  out.push(`| Group | Cases | Pass | Fail | Manual | Skipped (switch off) | ${COMPARE_COLUMN} |`);
  out.push('|---|---|---|---|---|---|---|');
  for (const [key, g] of Object.entries(t.groups)) out.push(`| ${_cell(set.groups[key])} | ${g.cases} | ${g.pass} | ${g.fail} | ${g.manual} | ${g.skipped} | |`);
  out.push(`| **Total** | ${t.total.cases} | ${t.total.pass} | ${t.total.fail} | ${t.total.manual} | ${t.total.skipped} | |`);
  out.push('', '## Each case', '');
  out.push('| Case | Result | Why | Idea issue |');
  out.push('|---|---|---|---|');
  for (const r of results) {
    const why = r.status === 'manual' ? `A person checks: ${r.manual}` : r.reasons.join('; ');
    out.push(`| ${r.id} | ${r.status} | ${_cell(why)} | ${r.idea ? `#${r.idea}` : ''} |`);
  }
  const changed = results.filter((r) => r.changes && r.changes.length);
  if (changed.length) {
    out.push('', '## Cases that changed something on the account', '');
    for (const r of changed) out.push(`- ${r.id}: ${[...new Set(r.changes)].join(', ')}`);
  }
  out.push('');
  return out.join('\n');
}

function summaryLine(set, results) {
  const t = tally(set, results);
  return `${t.total.cases} cases: ${t.total.pass} pass, ${t.total.fail} fail, ${t.total.manual} manual, ${t.total.skipped} skipped (switch off). Score ${t.score.passed} of ${t.score.of} (${t.score.percent}%).`;
}

module.exports = { tally, score, markdown, summaryLine, STATUSES, COMPARE_COLUMN };

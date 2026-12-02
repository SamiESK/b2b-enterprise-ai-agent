'use strict';


const PAD_SEC = 0.3;
const MIN_OVERLAP = 0.6;
const MIN_SEC = 8;
const MIN_SHARE = 0.25;
const DOMINANT = 0.8;

function nameOfRegion(r, far, { padSec, minOverlap }) {
  const dur = r.end - r.start;
  if (!(dur > 0)) return null;
  const by = new Map();
  for (const iv of far) {
    const ov = Math.min(r.end, iv.endSec + padSec) - Math.max(r.start, iv.startSec - padSec);
    if (ov > 0) by.set(iv.name, (by.get(iv.name) || 0) + ov);
  }
  let best = null, bs = 0;
  for (const [name, s] of by) if (s > bs) { bs = s; best = name; }
  return best && bs >= minOverlap * dur ? best : null;
}

function repairByScreen(regions, intervals, opts = {}) {
  const { padSec = PAD_SEC, minOverlap = MIN_OVERLAP, minSec = MIN_SEC, minShare = MIN_SHARE, dominant = DOMINANT } = opts;
  const list = Array.isArray(regions) ? regions : [];
  const far = (Array.isArray(intervals) ? intervals : []).filter((iv) =>
    iv && iv.self !== true && typeof iv.name === 'string' && iv.name &&
    Number.isFinite(iv.startSec) && Number.isFinite(iv.endSec) && iv.endSec > iv.startSec);
  const none = { regions: list.slice(), splits: [], merges: [], receipt: null };
  if (!far.length || list.length < 2) return none;

  const named = list.map((r) => (r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.speaker != null)
    ? nameOfRegion(r, far, { padSec, minOverlap }) : null);
  if (!named.some(Boolean)) return none;

  const tally = new Map();
  list.forEach((r, i) => {
    if (!named[i]) return;
    const m = tally.get(r.speaker) || new Map();
    m.set(named[i], (m.get(named[i]) || 0) + (r.end - r.start));
    tally.set(r.speaker, m);
  });
  const totalOf = (m) => [...m.values()].reduce((a, b) => a + b, 0);

  const label = list.map((r) => (r ? r.speaker : null));
  const splits = [];
  let next = 0;
  for (const r of list) if (r && Number.isFinite(Number(r.speaker))) next = Math.max(next, Number(r.speaker) + 1);
  const freshId = () => `s${next++}`;
  for (const [id, m] of tally) {
    const total = totalOf(m);
    const qualifying = [...m.entries()].filter(([, s]) => s >= minSec && s / total >= minShare).sort((a, b) => b[1] - a[1]);
    if (qualifying.length < 2) continue;
    const [keep] = qualifying[0];
    for (const [name, sec] of qualifying.slice(1)) {
      const nid = freshId();
      list.forEach((r, i) => { if (r && r.speaker === id && named[i] === name) label[i] = nid; });
      splits.push({ from: id, to: nid, name, sec: +sec.toFixed(1), kept: keep });
    }
  }

  const tally2 = new Map();
  list.forEach((r, i) => {
    if (!named[i]) return;
    const m = tally2.get(label[i]) || new Map();
    m.set(named[i], (m.get(named[i]) || 0) + (r.end - r.start));
    tally2.set(label[i], m);
  });
  const domOf = new Map();
  for (const [id, m] of tally2) {
    const total = totalOf(m);
    for (const [name, s] of m) if (s >= minSec && s / total >= dominant) domOf.set(id, name);
  }
  const byName = new Map();
  for (const [id, name] of domOf) (byName.get(name) || byName.set(name, []).get(name)).push(id);
  const target = new Map();
  const merges = [];
  for (const [name, ids] of byName) {
    if (ids.length < 2) continue;
    const secOf = (id) => totalOf(tally2.get(id));
    ids.sort((a, b) => secOf(b) - secOf(a));
    for (const id of ids.slice(1)) { target.set(id, ids[0]); merges.push({ from: id, into: ids[0], name, sec: +secOf(id).toFixed(1) }); }
  }
  if (!splits.length && !merges.length) return none;

  const resolve = (id) => (target.has(id) ? target.get(id) : id);
  const order = list.map((r, i) => i).filter((i) => list[i] && Number.isFinite(list[i].start)).sort((a, b) => list[a].start - list[b].start);
  const rank = new Map();
  for (const i of order) { const id = resolve(label[i]); if (id != null && !rank.has(id)) rank.set(id, rank.size); }
  const out = list.map((r, i) => (r && r.speaker != null && rank.has(resolve(label[i]))) ? { ...r, speaker: rank.get(resolve(label[i])) } : r);

  const parts = [];
  for (const s of splits) parts.push(`split #${s.from}: "${s.name}" (${s.sec}s) off "${s.kept}"`);
  for (const m of merges) parts.push(`merged #${m.from} into #${m.into} (both "${m.name}", ${m.sec}s)`);
  return { regions: out, splits, merges, receipt: `screen repair: ${parts.join('; ')}` };
}

module.exports = { repairByScreen, nameOfRegion, PAD_SEC, MIN_OVERLAP, MIN_SEC, MIN_SHARE, DOMINANT };

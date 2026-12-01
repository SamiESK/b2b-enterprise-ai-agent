'use strict';

/**
 * speakerFusion — let the screen correct the audio's grouping of voices,
 * before the count is bounded and the words attached.
 *
 * Two witnesses: the audio clusterer (ADR 0009) groups regions by voiceprint;
 * the screen watcher (ADR 0012) says whose tile was lit while each region
 * played. Until now the screen was consulted only afterwards, to put a name on
 * whatever the audio had decided — so a cluster holding two people (near
 * voices, a bad connection) could at best be left anonymous, and one person
 * split across two clusters got two labels. Here the screen repairs the
 * grouping itself:
 *
 *   SPLIT   a cluster whose regions were lit under two different names, each
 *           with a real share, is two people. The minority name's regions
 *           become their own voice.
 *   MERGE   two clusters lit under the same name almost all the time are one
 *           person. They become one voice.
 *
 * Unnamed regions (nobody lit, indicator unreadable, ambiguous) are left where
 * the audio put them. Nothing here uses a similarity value: the evidence is
 * seconds of overlap between a region and a lit tile. Pure; regions in,
 * regions out, plus a receipt.
 *
 *   regions    [{ start, end, speaker }] — the clusterer's, on ONE clock
 *   intervals  [{ startSec, endSec, name, self }] — observed speaking, on the SAME clock
 */

const PAD_SEC = 0.3;        // UI indicator lag
const MIN_OVERLAP = 0.6;    // a region is "under" a name when this share of it was lit for that name
const MIN_SEC = 8;          // a name needs this much lit time inside a cluster to count
const MIN_SHARE = 0.25;     // …and this share of the cluster's named time, to split it off
const DOMINANT = 0.8;       // a cluster is "one name" when that name has this share of its named time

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

  // Who was lit under each region.
  const named = list.map((r) => (r && Number.isFinite(r.start) && Number.isFinite(r.end) && r.speaker != null)
    ? nameOfRegion(r, far, { padSec, minOverlap }) : null);
  if (!named.some(Boolean)) return none;

  // Per cluster: seconds lit per name.
  const tally = new Map();   // id → Map(name → sec)
  list.forEach((r, i) => {
    if (!named[i]) return;
    const m = tally.get(r.speaker) || new Map();
    m.set(named[i], (m.get(named[i]) || 0) + (r.end - r.start));
    tally.set(r.speaker, m);
  });
  const totalOf = (m) => [...m.values()].reduce((a, b) => a + b, 0);

  // 1. SPLIT clusters lit under two names.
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

  // 2. MERGE clusters that are one name.
  const tally2 = new Map();
  list.forEach((r, i) => {
    if (!named[i]) return;
    const m = tally2.get(label[i]) || new Map();
    m.set(named[i], (m.get(named[i]) || 0) + (r.end - r.start));
    tally2.set(label[i], m);
  });
  const domOf = new Map();   // id → name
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

  // 3. Relabel, compact by first appearance in time.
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

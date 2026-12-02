'use strict';


const { speakingIntervals, nameSpeakers, applySpeakerNames } = require('./speakerObservations');

const THRESHOLDS = { minSec: 2.0, ratio: 0.6, margin: 1.5 };

function restampSamples(samples, segSecFromWall) {
  if (!Array.isArray(samples)) return [];
  const fn = typeof segSecFromWall === 'function' ? segSecFromWall : null;
  return samples.map((s) => {
    if (!fn || !s || typeof s !== 'object' || !Number.isFinite(s.wallMs)) return s;
    let sec = null;
    try { sec = fn(s.wallMs); } catch { sec = null; }
    if (!Number.isFinite(sec)) return s;
    return { ...s, tMs: sec * 1000 };
  });
}

function observationIntervals(observations, segSecFromWall) {
  if (!observations || typeof observations.samples !== 'function') return [];
  const participants = typeof observations.participants === 'function' ? observations.participants() : [];
  const selfNames = participants.filter((p) => p && p.self === true).map((p) => p.name);
  return speakingIntervals(restampSamples(observations.samples(), segSecFromWall), { selfNames });
}


function soleRemoteName(observations) {
  if (!observations || typeof observations.participants !== 'function') return null;
  let list = [];
  try { list = observations.participants() || []; } catch { return null; }
  const others = new Set();
  for (const p of list) {
    if (!p || p.self === true || typeof p.name !== 'string') continue;
    const n = p.name.trim();
    if (!n || /^(?:speaker\s+\d+|me|others|you)$/i.test(n)) continue;
    others.add(n.toLowerCase());
    if (others.size > 1) return null;
  }
  if (others.size !== 1) return null;
  const key = [...others][0];
  return list.find((p) => p && p.self !== true && typeof p.name === 'string' && p.name.trim().toLowerCase() === key).name.trim();
}

function withSoleRemoteName(segments, names, observations) {
  const out = { ...(names || {}) };
  if (Object.keys(out).length) return { names: out, label: null };
  const labels = new Set();
  for (const s of Array.isArray(segments) ? segments : []) {
    if (s && typeof s.speaker === 'string' && /^Speaker \d+$/.test(s.speaker)) labels.add(s.speaker);
  }
  if (labels.size !== 1) return { names: out, label: null };
  const name = soleRemoteName(observations);
  if (!name) return { names: out, label: null };
  const label = [...labels][0];
  out[label] = name;
  return { names: out, label };
}

function othersFromSoleRemote(segments, names, observations) {
  const segs = Array.isArray(segments) ? segments : [];
  if (!segs.some((s) => s && s.speaker === 'others')) return null;
  const sole = soleRemoteName(observations);
  if (!sole) return null;
  const key = sole.toLowerCase();
  const own = (label) => (names && Object.prototype.hasOwnProperty.call(names, label) ? names[label] : label);
  for (const s of segs) {
    if (!s || typeof s.speaker !== 'string' || s.speaker === 'Me' || s.speaker === 'others') continue;
    if (String(own(s.speaker) || '').trim().toLowerCase() !== key) return null;
  }
  return sole;
}

function labelNum(label) {
  const m = /^Speaker (\d+)$/.exec(label);
  return m ? Number(m[1]) : Infinity;
}

function describeEvidence(names, evidence) {
  const s = (n) => `${Number(n).toFixed(1)}s`;
  return Object.keys(evidence)
    .sort((a, b) => (labelNum(a) - labelNum(b)) || a.localeCompare(b))
    .map((label) => {
      const e = evidence[label] || {};
      const by = e.byName || {};
      const w = e.winner ? by[e.winner] || 0 : 0;
      const r = e.runnerUp ? by[e.runnerUp] || 0 : 0;
      if (names[label]) return `${label}→"${names[label]}" (${s(w)}/${s(e.total)})`;
      if (!e.winner || !(w > 0)) return `${label}→unnamed (no overlap)`;
      if (e.reserved) return `${label}→unnamed ("${e.winner}" is a reserved label)`;
      if (w < THRESHOLDS.minSec) return `${label}→unnamed (${s(w)} under ${s(THRESHOLDS.minSec)})`;
      if (w / e.total < THRESHOLDS.ratio) return `${label}→unnamed ("${e.winner}" ${s(w)} of ${s(e.total)}, under ${Math.round(THRESHOLDS.ratio * 100)}%)`;
      return `${label}→unnamed ("${e.winner}" ${s(w)} vs "${e.runnerUp}" ${s(r)}, under ${THRESHOLDS.margin}×)`;
    })
    .join(', ');
}

function nameFromObservations(segments, observations, { intervals, segSecFromWall, anchor } = {}) {
  const segs = Array.isArray(segments) ? segments : [];
  if (!observations || typeof observations.samples !== 'function') {
    return { segments: segs, names: {}, evidence: {}, receipt: null };
  }
  const samples = Number.isFinite(observations.size) ? observations.size : observations.samples().length;
  if (!samples) return { segments: segs, names: {}, evidence: {}, receipt: null };
  const ivs = Array.isArray(intervals) ? intervals : observationIntervals(observations, segSecFromWall);
  const voted = nameSpeakers(segs, ivs);
  const evidence = voted.evidence;
  const { names, label: sole } = withSoleRemoteName(segs, voted.names, observations);
  const othersName = othersFromSoleRemote(segs, names, observations);
  const ctx = `${samples} sample(s)${anchor ? `, anchor=${anchor}` : ''}`;
  const seen = Object.values(evidence).some((e) => e && e.total > 0);
  const parts = [];
  if (sole) parts.push(`${sole}→"${names[sole]}" (the only other participant listed)`);
  else if (Object.keys(names).length || seen) parts.push(describeEvidence(names, evidence));
  if (othersName) {
    const n = segs.filter((s) => s && s.speaker === 'others').length;
    parts.push(`"others" (${n} line${n === 1 ? '' : 's'})→"${othersName}" (the only other participant listed)`);
  }
  const receipt = parts.length
    ? `speaker names from the meeting UI (${ctx}): ${parts.join('; ')}`
    : `no UI speaker evidence (${ctx}) — labels stay anonymous`;
  const applied = applySpeakerNames(segs, othersName ? { ...names, others: othersName } : names);
  return { segments: applied, names, evidence, receipt, ...(othersName ? { othersName } : {}) };
}

module.exports = { restampSamples, observationIntervals, nameFromObservations, describeEvidence, soleRemoteName, withSoleRemoteName, othersFromSoleRemote, THRESHOLDS };

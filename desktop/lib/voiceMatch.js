'use strict';


const ACCEPT = 0.35;
const ACCEPT_NARROW = 0.45;
const NARROW = 3;
const MARGIN = 0.75;
const MIN_LEARN_SEC = 20;
const MAX_SAMPLES = 50;

function l2(v) {
  let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i];
  s = Math.sqrt(s) || 1;
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i] / s;
  return out;
}
function cosDist(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return 1 - s; }
function usable(v) { return Array.isArray(v) && v.length > 0 && v.every(Number.isFinite); }
const keyOf = (name) => String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');

function newProfile(name, centroid, seconds, { source = 'screen', now = new Date().toISOString() } = {}) {
  if (!usable(centroid)) return null;
  const c = l2(centroid);
  return { name: String(name).trim(), centroid: c, n: 1, seconds: Math.max(0, seconds || 0), spread: 0, source, firstSeen: now, lastSeen: now };
}

function learn(profile, centroid, seconds, { source, now = new Date().toISOString() } = {}) {
  if (!usable(centroid)) return profile;
  const v = l2(centroid);
  if (!profile) return newProfile('', v, seconds, { source, now });
  const w0 = Math.min(profile.n, MAX_SAMPLES);
  const w1 = 1;
  const d = cosDist(profile.centroid, v);
  const mean = new Array(v.length);
  for (let i = 0; i < v.length; i++) mean[i] = (profile.centroid[i] * w0 + v[i] * w1) / (w0 + w1);
  return {
    ...profile,
    centroid: l2(mean),
    n: profile.n + 1,
    seconds: (profile.seconds || 0) + Math.max(0, seconds || 0),
    spread: (profile.spread * w0 + d) / (w0 + w1),
    source: source || profile.source,
    lastSeen: now,
  };
}

function match(centroid, profiles, { candidates = null, accept = ACCEPT, acceptNarrow = ACCEPT_NARROW, margin = MARGIN } = {}) {
  if (!usable(centroid) || !Array.isArray(profiles) || !profiles.length) return null;
  const v = l2(centroid);
  let pool = profiles.filter((p) => p && usable(p.centroid) && p.name);
  let narrowed = false;
  if (candidates) {
    const allow = new Set([...candidates].map(keyOf).filter(Boolean));
    if (allow.size) { pool = pool.filter((p) => allow.has(keyOf(p.name))); narrowed = true; }
  }
  if (!pool.length) return null;
  const scored = pool.map((p) => ({ name: p.name, distance: cosDist(v, p.centroid) })).sort((a, b) => a.distance - b.distance);
  const best = scored[0], second = scored[1] || null;
  const bar = narrowed && pool.length <= NARROW ? acceptNarrow : accept;
  const result = { name: best.name, distance: +best.distance.toFixed(3), runnerUp: second ? { name: second.name, distance: +second.distance.toFixed(3) } : null, narrowed };
  if (best.distance > bar) return { ...result, name: null, why: `nearest "${best.name}" at ${result.distance}, over ${bar}` };
  if (second && best.distance > margin * second.distance) return { ...result, name: null, why: `"${best.name}" ${result.distance} vs "${second.name}" ${result.runnerUp.distance}: no clear winner` };
  return result;
}

module.exports = { l2, cosDist, keyOf, newProfile, learn, match, ACCEPT, ACCEPT_NARROW, NARROW, MARGIN, MIN_LEARN_SEC, MAX_SAMPLES };

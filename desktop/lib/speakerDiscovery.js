'use strict';


const MIN_TICKS = 45;
const MIN_FLIPS = 4;
const MIN_CORR = 0.5;
const MIN_EXCLUSIVITY = 0.6;
const MATCH_MS = 1500;
const MAX_TICKS = 4000;
const MAX_TOKENS_PER_TILE = 200;

function phi(x, y, known) {
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < x.length; i++) {
    if (!known[i]) continue;
    if (x[i]) { if (y[i]) a++; else b++; } else if (y[i]) c++; else d++;
  }
  const den = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  return den > 0 ? (a * d - b * c) / den : 0;
}

function voicedFromSegments(getSegments, segSecFromWall, { pad = 0.4 } = {}) {
  return (wallMs) => {
    const sec = typeof segSecFromWall === 'function' ? segSecFromWall(wallMs) : null;
    if (!Number.isFinite(sec)) return null;
    let far = false, mic = false;
    const segs = typeof getSegments === 'function' ? getSegments() : getSegments;
    for (const s of Array.isArray(segs) ? segs : []) {
      if (!s || !Number.isFinite(s.start) || !Number.isFinite(s.end)) continue;
      if (s.start - pad <= sec && sec <= s.end + pad) {
        if (s.speaker === 'Me') mic = true; else far = true;
        if (far && mic) break;
      }
    }
    return { far, mic };
  };
}

function createDiscovery({ maxTicks = MAX_TICKS } = {}) {
  const tokenId = new Map();
  const tokens = [];
  const records = [];
  const listeners = [];
  let result = null;
  let last = null;
  let unavailable = null;

  const idOf = (tok) => {
    let id = tokenId.get(tok);
    if (id === undefined) { id = tokens.length; tokens.push(tok); tokenId.set(tok, id); }
    return id;
  };

  return {
    add(sample) {
      if (!sample || !Array.isArray(sample.tiles) || !sample.tiles.length) return false;
      if (!Number.isFinite(sample.tMs)) return false;
      const tiles = [];
      for (const t of sample.tiles) {
        if (!t || typeof t.name !== 'string' || !t.name.trim()) continue;
        const seen = new Set();
        const ids = [];
        for (const c of Array.isArray(t.classes) ? t.classes : []) {
          if (typeof c !== 'string' || !c) continue;
          const id = idOf(c);
          if (!seen.has(id)) { seen.add(id); ids.push(id); if (ids.length >= MAX_TOKENS_PER_TILE) break; }
        }
        tiles.push({ name: t.name.trim(), self: t.self === true, ids });
      }
      if (!tiles.length) return false;
      records.push({ tMs: sample.tMs, wallMs: Number.isFinite(sample.wallMs) ? sample.wallMs : null, tiles });
      if (records.length > maxTicks) records.shift();
      return true;
    },

    evaluate({ voiced } = {}) {
      const n = records.length;
      if (n < MIN_TICKS || typeof voiced !== 'function') { last = { ticks: n, reason: n < MIN_TICKS ? 'too few ticks' : 'no voice activity' }; return null; }
      const T = tokens.length;
      const farOn = new Map(), farTiles = new Map(), selfOn = new Map();
      const row = (map, id) => { let a = map.get(id); if (!a) { a = new Uint8Array(n); map.set(id, a); } return a; };
      const known = new Uint8Array(n), vFar = new Uint8Array(n), vMic = new Uint8Array(n);
      let sawSelf = false;
      for (let i = 0; i < n; i++) {
        const r = records[i];
        const v = voiced(r.wallMs != null ? r.wallMs : r.tMs);
        if (v) { known[i] = 1; vFar[i] = v.far ? 1 : 0; vMic[i] = v.mic ? 1 : 0; }
        for (const t of r.tiles) {
          if (t.self) sawSelf = true;
          for (const id of t.ids) {
            if (t.self) row(selfOn, id)[i] = 1;
            else { row(farOn, id)[i] = 1; const ft = row(farTiles, id); if (ft[i] < 255) ft[i]++; }
          }
        }
      }
      let knownTicks = 0; for (let i = 0; i < n; i++) knownTicks += known[i];
      const candidates = [];
      const none = new Uint8Array(n);
      for (const [id, on] of farOn) {
        const ft = farTiles.get(id);
        let onCount = 0, flips = 0, excl = 0;
        for (let i = 0; i < n; i++) {
          onCount += on[i];
          if (i && on[i] !== on[i - 1]) flips++;
          if (on[i]) excl += 1 / ft[i];
        }
        if (!onCount || onCount === n || flips < MIN_FLIPS) continue;
        const exclusivity = excl / onCount;
        const corr = phi(on, vFar, known);
        const selfCorr = sawSelf ? phi(selfOn.get(id) || none, vMic, known) : null;
        const score = corr + 0.2 * exclusivity + (selfCorr != null && selfCorr > 0 ? 0.2 * selfCorr : 0);
        candidates.push({ token: tokens[id], corr, selfCorr, flips, exclusivity, score });
      }
      candidates.sort((a, b) => b.score - a.score);
      const best = candidates[0] || null;
      const ok = best && best.corr >= MIN_CORR && best.exclusivity >= MIN_EXCLUSIVITY;
      last = { ticks: n, knownTicks, tokens: T, best, ok: !!ok };
      if (!ok) return null;
      return { token: best.token, corr: +best.corr.toFixed(2), selfCorr: best.selfCorr == null ? null : +best.selfCorr.toFixed(2), flips: best.flips, exclusivity: +best.exclusivity.toFixed(2), ticks: n, knownTicks };
    },

    found(res) {
      if (result || !res || !res.token) return;
      result = res;
      for (const fn of listeners) { try { fn(res); } catch { } }
    },
    onFound(fn) { if (typeof fn === 'function') listeners.push(fn); if (result) { try { fn(result); } catch {} } return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },

    speakingAt(tMs, token) {
      const id = tokenId.get(token);
      if (id === undefined || !Number.isFinite(tMs)) return null;
      let best = null, bd = MATCH_MS + 1;
      for (const r of records) { const d = Math.abs(r.tMs - tMs); if (d < bd) { bd = d; best = r; } }
      if (!best) return null;
      return best.tiles.filter((t) => t.ids.includes(id)).map((t) => t.name);
    },

    markUnavailable(reason) { if (!unavailable) unavailable = String(reason || 'not found'); },

    get size() { return records.length; },
    get result() { return result; },
    get last() { return last; },
    get unavailable() { return unavailable; },
    get tokenCount() { return tokens.length; },
  };
}

function describe(d) {
  if (!d) return 'no discovery';
  if (d.result) { const r = d.result; return `speaking indicator found: class "${r.token}" (corr ${r.corr}${r.selfCorr != null ? `, self ${r.selfCorr}` : ''}, ${r.flips} flips, exclusivity ${r.exclusivity}, ${r.ticks} ticks)`; }
  const l = d.last;
  if (!l) return `speaking indicator: no verdict yet (${d.size} ticks)`;
  if (l.reason) return `speaking indicator: no verdict yet (${l.reason}, ${l.ticks} ticks)`;
  const b = l.best;
  return `speaking indicator NOT found over ${l.ticks} ticks / ${l.tokens} classes${b ? ` — best "${b.token}" corr ${b.corr.toFixed(2)} excl ${b.exclusivity.toFixed(2)} flips ${b.flips}` : ''}`;
}

module.exports = { createDiscovery, voicedFromSegments, describe, phi, MIN_TICKS, MIN_FLIPS, MIN_CORR, MIN_EXCLUSIVITY, MATCH_MS };

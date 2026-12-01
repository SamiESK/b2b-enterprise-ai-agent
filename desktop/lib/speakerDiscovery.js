'use strict';

/**
 * speakerDiscovery — find the meeting app's "speaking" indicator from the
 * meeting itself, instead of from a hashed class name someone pinned by hand.
 *
 * The screen watcher (ADR 0012) can name the far-end voices only if it knows
 * which UI element lights up on the tile of whoever is talking. That element
 * is a class name Zoom, Meet or Teams generate, it changes with their
 * releases, and it was never captured — so every voice stayed "Speaker N".
 *
 * What identifies the indicator is not its name but its BEHAVIOUR: it appears
 * on one tile while that person talks and disappears when they stop. We have
 * a second witness to talking — the audio channels — so the indicator is
 * whichever class token on the participant tiles comes and goes IN STEP with
 * far-end speech, and, on the user's own tile, with the microphone. Layout
 * classes are on every tile all the time (no correlation); a "muted" badge
 * anti-correlates; the speaking highlight correlates strongly and sits on one
 * far-end tile at a time.
 *
 * Every driver hands its samples' TILES here — per participant, the class
 * tokens on and around the node that carries their name — and the recorder,
 * which knows when each channel had voice, asks for a verdict every so often.
 * On a verdict the poller switches the driver to the found class, the
 * observation log's past ticks are relabelled with it (so the whole meeting
 * gets names, not just the part after discovery), and the class is saved as a
 * per-machine marker override for the next meeting. Pure; no I/O.
 */

const MIN_TICKS = 45;          // ≥ this many samples with tiles before a verdict
const MIN_FLIPS = 4;           // the indicator must come and go, not sit (long turns are normal)
const MIN_CORR = 0.5;          // phi against far-end voice activity
const MIN_EXCLUSIVITY = 0.6;   // on one far-end tile at a time, mostly
const MATCH_MS = 1500;         // a sample "is" a record within this
const MAX_TICKS = 4000;
const MAX_TOKENS_PER_TILE = 200;

/** Pearson phi of two binary series over the ticks where both are known. */
function phi(x, y, known) {
  let a = 0, b = 0, c = 0, d = 0;
  for (let i = 0; i < x.length; i++) {
    if (!known[i]) continue;
    if (x[i]) { if (y[i]) a++; else b++; } else if (y[i]) c++; else d++;
  }
  const den = Math.sqrt((a + b) * (c + d) * (a + c) * (b + d));
  return den > 0 ? (a * d - b * c) / den : 0;
}

/**
 * A `voiced(wallMs) → { far, mic } | null` function from a recorder's segments
 * (speaker 'Me' is the mic; anything else is the far end) and its wall→segment
 * clock. `pad` widens each segment so the UI indicator lagging the audio by a
 * few hundred ms still lines up.
 */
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
  const tokenId = new Map();   // token → id
  const tokens = [];           // id → token
  const records = [];          // { tMs, wallMs, tiles: [{ name, self, ids }] }
  const listeners = [];
  let result = null;           // the verdict, once found
  let last = null;             // the latest evaluation, for receipts
  let unavailable = null;      // reason, once the recorder gave up

  const idOf = (tok) => {
    let id = tokenId.get(tok);
    if (id === undefined) { id = tokens.length; tokens.push(tok); tokenId.set(tok, id); }
    return id;
  };

  return {
    /** One poller sample with `tiles: [{ name, self?, classes: string[] }]`. */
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

    /**
     * Score every class token seen against the voice activity and return the
     * verdict, or null. `voiced(wallMs) → { far, mic } | null`.
     */
    evaluate({ voiced } = {}) {
      const n = records.length;
      if (n < MIN_TICKS || typeof voiced !== 'function') { last = { ticks: n, reason: n < MIN_TICKS ? 'too few ticks' : 'no voice activity' }; return null; }
      const T = tokens.length;
      // Per-token series are allocated only for tokens that actually appear on
      // a far-end tile (a layout class seen once on the user's own tile costs
      // nothing), as Maps rather than T dense rows.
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

    /** Record the verdict and tell everyone who asked. Idempotent. */
    found(res) {
      if (result || !res || !res.token) return;
      result = res;
      for (const fn of listeners) { try { fn(res); } catch { /* listener's problem */ } }
    },
    onFound(fn) { if (typeof fn === 'function') listeners.push(fn); if (result) { try { fn(result); } catch {} } return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; },

    /** Who carried `token` at the sample nearest tMs — for relabelling past ticks. null = no record near. */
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

/** One line for the log: the verdict, or why there is none yet. */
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

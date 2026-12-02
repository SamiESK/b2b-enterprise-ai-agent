'use strict';

function cosDist(a, b) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return 1 - s; }

function median(xs) {
  if (!xs.length) return NaN;
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function contrastCurve(region, embed, W, H) {
  const { start, end } = region;
  const perW = Math.max(1, Math.round(W / H));
  const wins = [];
  for (let k = 0; ; k++) {
    const t = start + k * H;
    if (t + W > end + 1e-9) break;
    wins.push(embed(t, t + W));
  }
  const pts = [];
  for (let k = perW; k < wins.length; k++) {
    const L = wins[k - perW], R = wins[k];
    if (!L || !R) continue;
    pts.push({ t: start + k * H, d: cosDist(L, R) });
  }
  return pts;
}

function pickCuts(pts, bar, minGap) {
  const cuts = [];
  for (const p of pts.filter((p) => p.d >= bar).sort((a, b) => b.d - a.d)) {
    if (cuts.every((c) => Math.abs(c.t - p.t) >= minGap - 1e-9)) cuts.push(p);
  }
  return cuts.sort((a, b) => a.t - b.t);
}

function splitRegions(regions, embed, o) {
  const W = o.W, H = o.H;
  const curves = regions.map((r) => (r.end - r.start >= 2 * W - 1e-9 ? contrastCurve(r, embed, W, H) : []));
  return cutsFromCurves(regions, curves, o);
}

function cutsFromCurves(regions, curves, o) {
  const W = o.W, lambda = o.lambda;
  const all = []; for (const c of curves) for (const p of c) all.push(p.d);
  const floor = median(all);
  const out = []; const cuts = []; let split = 0;
  if (!(floor > 0)) return { regions: regions.slice(), cuts, floor, points: all.length, split };
  const bar = lambda * floor;
  regions.forEach((r, i) => {
    const rc = pickCuts(curves[i], bar, W);
    if (!rc.length) { out.push(r); return; }
    split++;
    let a = r.start;
    for (const c of rc) { out.push({ ...r, start: a, end: c.t }); cuts.push(c); a = c.t; }
    out.push({ ...r, start: a, end: r.end });
  });
  return { regions: out, cuts, floor, points: all.length, split };
}

module.exports = { splitRegions, cutsFromCurves, contrastCurve, pickCuts, median, _internal: { cosDist } };

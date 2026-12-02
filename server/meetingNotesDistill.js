'use strict';


const DEFAULTS = Object.freeze({ maxSections: 8, maxBullets: 5, maxBulletChars: 240, maxHeadingChars: 80 });

const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');

function bulletKey(b) {
  return String(b).toLowerCase()
    .replace(/^(the |a |an |this |that |it |there )/, '')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSections(raw, o) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenHeadings = new Set();
  for (const s of raw) {
    if (!s || typeof s !== 'object') continue;
    const heading = clean(s.heading, o.maxHeadingChars);
    if (!heading) continue;
    const hk = heading.toLowerCase();
    if (seenHeadings.has(hk)) continue;
    const bullets = [];
    const keys = [];
    for (const b of Array.isArray(s.bullets) ? s.bullets : []) {
      const text = clean(b, o.maxBulletChars);
      if (!text) continue;
      const k = bulletKey(text);
      if (!k || keys.some((x) => x === k || x.startsWith(k) || k.startsWith(x))) continue;
      keys.push(k);
      bullets.push(text);
      if (bullets.length >= o.maxBullets) break;
    }
    if (!bullets.length) continue;
    seenHeadings.add(hk);
    out.push({ heading, bullets });
    if (out.length >= o.maxSections) break;
  }
  return out;
}

function distillNotes(modelNotes, liveNotes, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const live = liveNotes && typeof liveNotes === 'object' ? liveNotes : {};
  let sections = normalizeSections(modelNotes, o);
  let source = 'model';
  if (!sections.length) { sections = normalizeSections(live.sections, o); source = sections.length ? 'live' : 'none'; }
  const decisions = Array.isArray(live.decisions) ? live.decisions : [];
  const actionItems = Array.isArray(live.action_items) ? live.action_items : [];
  if (!sections.length && !decisions.length && !actionItems.length) return null;
  return {
    title: clean(live.title, 80),
    summary: clean(live.summary, 2000),
    sections,
    decisions,
    action_items: actionItems,
    distilled: source,
  };
}

module.exports = { distillNotes, normalizeSections, bulletKey, DEFAULTS };

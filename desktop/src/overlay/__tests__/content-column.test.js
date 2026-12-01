import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * ONE READING COLUMN, EVERY SECTION.
 *
 * Reported as "everything is so stretched — I want it like the chat where we
 * centred it, for all the sections". Every view was as wide as the window: on a
 * 1500px display a settings row ran 1100px, which is a line you track with your
 * head rather than your eyes, and a four-card stat row spread until the cards
 * stopped reading as a group.
 *
 * Two sections had already noticed and hand-rolled a fix — `padding: 0 140px`
 * in Meetings, Notes and the chat history list. A FIXED inset centres at
 * exactly one window width and drifts at every other, which is why they never
 * quite lined up with each other.
 */
const TOKENS = read('css/overlay/01-tokens.css');
const LAYOUT = read('css/overlay/02-layout.css');
const CENTRE = /max\(var\(--content-gutter\),\s*calc\(\(100% - var\(--content-col\)\) \/ 2\)\)/;

describe('the content column', () => {
  it('is declared once, as a token', () => {
    expect(TOKENS).toMatch(/--content-col:\s*\d+px/);
    expect(TOKENS).toMatch(/--content-gutter:\s*\d+px/);
  });

  /**
   * PADDING, NOT A max-width WRAPPER. Two reasons, both practical: it needs no
   * extra element in twelve views, and the scrollbar stays on the window edge
   * where people reach for it instead of floating at the column's right margin.
   */
  it('is applied by .view-scroll, so every view inherits it', () => {
    const rule = LAYOUT.slice(LAYOUT.indexOf('.view-scroll{'));
    expect(rule.slice(0, 400)).toMatch(CENTRE);
  });

  // The floor matters as much as the cap: below it the column stops centring
  // and keeps air at the edges, so a narrow window loses margins, not content.
  it('keeps a gutter rather than collapsing at narrow widths', () => {
    const rule = LAYOUT.slice(LAYOUT.indexOf('.view-scroll{'));
    expect(rule.slice(0, 400)).toMatch(/max\(var\(--content-gutter\)/);
  });

  // The one deliberate exception: the chat is a reading column, so it is
  // narrower than the page column (06-history.css owns the figure).
  it('the chat keeps a narrower reading column of its own', () => {
    const col = (re, src) => Number((src.match(re) || [])[1]);
    const chat = col(/--chat-col:\s*(\d+)px/, read('css/overlay/06-history.css'));
    const page = col(/--content-col:\s*(\d+)px/, TOKENS);
    expect(chat).toBe(560);
    expect(chat).toBeLessThan(page);
  });
});

/**
 * NO SECTION KEEPS A HAND-ROLLED INSET.
 *
 * A fixed horizontal padding on a full-width container is the old bug: it looks
 * centred at one size and wrong at every other, and two of them never agreed
 * with each other. Any new one should be caught here rather than in a
 * screenshot three months later.
 */
describe('no view re-invents the column', () => {
  const files = readdirSync(path.join(D, 'css/overlay')).filter((f) => f.endsWith('.css'));

  it('no scroll container carries a fixed horizontal inset', () => {
    const offenders = [];
    for (const f of files) {
      const src = read(path.join('css/overlay', f));
      // Strip comments — several of them quote the old values as history.
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of code.matchAll(/([.#][\w-]*(?:scroll|list|panel-editor)[\w-]*)\s*\{([^}]*)\}/g)) {
        const decl = /(?:^|;)\s*padding:\s*([^;]+)/.exec(m[2]);
        if (!decl) continue;
        const parts = decl[1].trim().split(/\s+(?![^(]*\))/);
        // A 1- or 3-value shorthand whose horizontal term is a fixed px > 40 is
        // the hand-rolled centring this replaced. `max(...)` and 0 are fine.
        const horiz = parts.length >= 2 ? parts[1] : parts[0];
        const px = /^(\d+)px$/.exec(horiz);
        if (px && Number(px[1]) > 40) offenders.push(`${f} — ${m[1]} { padding: ${decl[1]} }`);
      }
    }
    expect(offenders, 'these centre at one window width and drift at every other').toEqual([]);
  });

  // Inline styles beat every stylesheet, so a padding shorthand on a
  // .view-scroll in the markup silently opts that whole section out — which is
  // exactly what Settings, Personal info, Help and Insights were doing.
  it('no .view-scroll in the markup overrides the padding inline', () => {
    const html = read('overlay.html');
    const bad = [...html.matchAll(/class="view-scroll[^"]*"\s+style="([^"]*)"/g)]
      .map((m) => m[1])
      .filter((st) => /(^|;)\s*padding\s*:/.test(st));
    expect(bad, 'use padding-top/bottom so the shared centring still applies').toEqual([]);
  });
});

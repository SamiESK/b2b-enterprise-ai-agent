import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

// ── One accent colour per section of the saved meeting page ─────────────────
//
// The detail page was one shade of white: Summary, Notes, Key Points, Action
// Items and Transcript all read the same, so nothing was scannable. Each
// section now carries a data-kind and a single accent (--sec) that the header,
// icon, bullet markers, notes-heading bar and action-item rail all read. Text
// stays white; only the structure is tinted. These pin that every rendered
// section declares its kind and that the CSS defines an accent for each.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

const KINDS = ['summary', 'notes', 'points', 'actions', 'transcript'];

describe('meeting detail sections are colour-coded by kind', () => {
  const js = read('src', 'overlay', 'meetings.js');
  const css = read('css', 'overlay', '18-meetings.css');

  it('every section the detail body renders declares a data-kind, and no bare .mtg-section survives', () => {
    const body = js.slice(js.indexOf('function _buildDetailBody'), js.indexOf('// ── Share meeting notes'));
    for (const k of KINDS) expect(body).toContain(`<div class="mtg-section" data-kind="${k}">`);
    expect(body).not.toMatch(/<div class="mtg-section">/);
  });

  it('the stylesheet gives each kind its own accent and a soft tint, with a neutral default', () => {
    for (const k of KINDS) expect(css).toMatch(new RegExp(`\\.mtg-section\\[data-kind="${k}"\\]\\s*\\{--sec:#[0-9A-Fa-f]{6};--sec-soft:rgba\\(`));
    expect(css).toMatch(/\.mtg-section\{[^}]*--sec:rgba\(255,255,255,0\.5\)/);
  });

  it('the accent is read by the header, the bullets, the notes-heading bar and the action rail', () => {
    const hdr = css.slice(css.indexOf('.mtg-section-hdr{'), css.indexOf('.mtg-section-hdr svg'));
    expect(hdr).toContain('color:var(--sec)');
    expect(css).toMatch(/\.mtg-bullet-list li::before\{[^}]*background:var\(--sec\)/);
    expect(css).toMatch(/\.mtg-notes-heading::before\{[^}]*background:var\(--sec\)/);
    expect(css).toMatch(/\.mtg-action-item\{[^}]*border-left:2px solid var\(--sec\)/);
    expect(css).toMatch(/\.mtg-action-owner\{[^}]*color:var\(--sec\)/);
    expect(css).toMatch(/\.mtg-summary-text\{[^}]*border-left:2px solid var\(--sec\)/);
  });

  it('body text itself stays white — only structure is tinted', () => {
    expect(css).toMatch(/\.mtg-bullet-list li\{[^}]*color:rgba\(255,255,255,0\.88\)/);
    expect(css).toMatch(/\.mtg-summary-text\{[^}]*color:rgba\(255,255,255,0\.92\)/);
  });
});

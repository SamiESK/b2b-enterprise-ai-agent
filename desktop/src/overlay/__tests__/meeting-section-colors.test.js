import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};


const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');

const KINDS = ['summary', 'notes', 'points', 'actions', 'transcript'];

describe('meeting detail sections are colour-coded by kind', () => {
  const js = read('src', 'overlay', 'meetings.js');
  const css = read('css', 'overlay', '18-meetings.css');

  it('every section the detail body renders declares a data-kind, and no bare .mtg-section survives', () => {
    const body = cutBetween(js, 'function _buildDetailBody', 'function _shareText(m) {');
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

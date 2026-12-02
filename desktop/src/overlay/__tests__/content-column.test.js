import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const TOKENS = read('css/overlay/01-tokens.css');
const LAYOUT = read('css/overlay/02-layout.css');
const CENTRE = /max\(var\(--content-gutter\),\s*calc\(\(100% - var\(--content-col\)\) \/ 2\)\)/;

describe('the content column', () => {
  it('is declared once, as a token', () => {
    expect(TOKENS).toMatch(/--content-col:\s*\d+px/);
    expect(TOKENS).toMatch(/--content-gutter:\s*\d+px/);
  });

  it('is applied by .view-scroll, so every view inherits it', () => {
    const rule = LAYOUT.slice(LAYOUT.indexOf('.view-scroll{'));
    expect(rule.slice(0, 400)).toMatch(CENTRE);
  });

  it('keeps a gutter rather than collapsing at narrow widths', () => {
    const rule = LAYOUT.slice(LAYOUT.indexOf('.view-scroll{'));
    expect(rule.slice(0, 400)).toMatch(/max\(var\(--content-gutter\)/);
  });

  it('the chat keeps a narrower reading column of its own', () => {
    const col = (re, src) => Number((src.match(re) || [])[1]);
    const chat = col(/--chat-col:\s*(\d+)px/, read('css/overlay/06-history.css'));
    const page = col(/--content-col:\s*(\d+)px/, TOKENS);
    expect(chat).toBe(560);
    expect(chat).toBeLessThan(page);
  });
});

describe('no view re-invents the column', () => {
  const files = readdirSync(path.join(D, 'css/overlay')).filter((f) => f.endsWith('.css'));

  it('no scroll container carries a fixed horizontal inset', () => {
    const offenders = [];
    for (const f of files) {
      const src = read(path.join('css/overlay', f));
      const code = src.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const m of code.matchAll(/([.#][\w-]*(?:scroll|list|panel-editor)[\w-]*)\s*\{([^}]*)\}/g)) {
        const decl = /(?:^|;)\s*padding:\s*([^;]+)/.exec(m[2]);
        if (!decl) continue;
        const parts = decl[1].trim().split(/\s+(?![^(]*\))/);
        const horiz = parts.length >= 2 ? parts[1] : parts[0];
        const px = /^(\d+)px$/.exec(horiz);
        if (px && Number(px[1]) > 40) offenders.push(`${f} — ${m[1]} { padding: ${decl[1]} }`);
      }
    }
    expect(offenders, 'these centre at one window width and drift at every other').toEqual([]);
  });

  it('no .view-scroll in the markup overrides the padding inline', () => {
    const html = read('overlay.html');
    const bad = [...html.matchAll(/class="view-scroll[^"]*"\s+style="([^"]*)"/g)]
      .map((m) => m[1])
      .filter((st) => /(^|;)\s*padding\s*:/.test(st));
    expect(bad, 'use padding-top/bottom so the shared centring still applies').toEqual([]);
  });
});

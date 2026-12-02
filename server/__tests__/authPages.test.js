import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '..', '..');
const authPages = require_(path.join(ROOT, 'server', 'authPages.js'));
const INDEX = readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');


describe('the landing pages render without any input', () => {
  it('takes nothing from the request — not escaped input, NONE', () => {
    const src = readFileSync(path.join(ROOT, 'server', 'authPages.js'), 'utf8');
    expect(src).not.toMatch(/req\.(query|params|body|headers)/);
    const routes = INDEX.slice(INDEX.indexOf("app.get('/auth/signed-in'"), INDEX.indexOf("app.get('/email-templates/recovery'"));
    expect(routes).toMatch(/app\.get\('\/auth\/signed-in', \(_req, res\)/);
    expect(routes).toMatch(/app\.get\('\/auth\/connected', \(_req, res\)/);
    expect(routes, 'no query may be read').not.toMatch(/req\.query/);
  });

  it('serves both pages as no-store HTML', () => {
    const routes = INDEX.slice(INDEX.indexOf("app.get('/auth/signed-in'"), INDEX.indexOf("app.get('/email-templates/recovery'"));
    expect((routes.match(/Cache-Control', 'no-store'/g) || []).length).toBe(2);
    expect((routes.match(/\.type\('html'\)/g) || []).length).toBe(2);
  });

  it('says the right thing on each', () => {
    expect(authPages.SIGNED_IN).toContain("You're signed in");
    expect(authPages.SIGNED_IN).toContain('close this tab');
    expect(authPages.CONNECTED).toContain('Connected');
    expect(authPages.CONNECTED).toContain('return to QuickMind');
    expect(authPages.SIGNED_IN).not.toBe(authPages.CONNECTED);
  });

  it('says it once — the headline, with no status glyph beside it', () => {
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html).not.toContain('class="check"');
      expect(html, 'no leftover checkmark path').not.toContain('20 6 9 17 4 12');
      expect(html).toMatch(/<h1>[^<]+<\/h1>/);
    }
  });

  it('has a plain grey ground, no decoration competing with the content', () => {
    expect(authPages.SIGNED_IN).not.toContain('radial-gradient');
    expect(authPages.SIGNED_IN).not.toContain('body::before');
    expect(authPages.SIGNED_IN).toMatch(/background:#17171a/);
  });

  it('offers a way back into the app', () => {
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html).toContain('>Open QuickMind</a>');
      expect(html).toContain(`href="${authPages.OPEN_APP_URL}"`);
    }
  });

  it('points at a "come to the front" URL, NOT the spent sign-in callback', () => {
    expect(authPages.OPEN_APP_URL).toBe('quickmind://open');
    expect(authPages.SIGNED_IN).not.toContain('quickmind://callback');
  });

  it('is neutral, not the accent — the decision was already made', () => {
    expect(authPages.SIGNED_IN).toMatch(/\.btn\{[^}]*background:#fff;color:#0b0b0f/);
    expect(authPages.SIGNED_IN).not.toMatch(/\.btn\{[^}]*background:#7b6ef6/);
    expect(authPages.SIGNED_IN).toMatch(/\.btn:focus-visible\{outline:/);
  });

  it('is a plain link, never a scripted jump', () => {
    expect(authPages.SIGNED_IN).not.toMatch(/location\.href|window\.open/);
  });

  it('is a complete, self-contained document', () => {
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain('<meta name="viewport"');
      expect(html, 'not indexable').toContain('name="robots" content="noindex"');
      expect(html).not.toMatch(/<link[^>]+stylesheet/);
      expect(html).not.toMatch(/<script/);
      expect(html).not.toMatch(/src="https?:/);
    }
  });
});

describe('the wordmark is a real copy, not a hope', () => {
  it('ships inside server/, because the container cannot see desktop/', () => {
    const asset = path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg');
    expect(existsSync(asset), 'server/assets/quickmind-wordmark.svg must exist').toBe(true);
    expect(readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')).toMatch(/^desktop$/m);
    expect(authPages.hasWordmark(), 'the asset must actually load').toBe(true);
    expect(authPages.SIGNED_IN).toContain('<svg');
  });

  it('can scale — the source SVG could not', () => {
    const svg = readFileSync(path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg'), 'utf8');
    expect(svg).toMatch(/viewBox="0 0 \d+ 200"/);
    expect(svg, 'fixed dimensions must be gone').not.toMatch(/<svg[^>]*\swidth="\d/);
    expect(svg, 'no XML prolog inside HTML').not.toMatch(/^<\?xml/);
  });

  it('IS the desktop wordmark — the same file, minus prolog and fixed size', () => {
    const desktop = readFileSync(path.join(ROOT, 'desktop', 'assets', 'icons', 'quickmind-wordmark.svg'), 'utf8');
    const expected = desktop.replace(/^<\?xml[^>]*>\s*/, '').replace(/<svg([^>]*)\swidth="\d+" height="200"/, '<svg$1');
    const server = readFileSync(path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg'), 'utf8');
    expect(server).toBe(expected);
    expect(server).toContain('<image ');
    expect(server).toContain('data:image/png;base64,');
  });

  it('survives a missing asset rather than 500ing the sign-in', () => {
    const src = readFileSync(path.join(ROOT, 'server', 'authPages.js'), 'utf8');
    expect(src).toMatch(/try \{[\s\S]*readFileSync[\s\S]*catch/);
    expect(authPages.renderAuthPage({ title: 't', heading: 'h', body: 'b' })).toContain('<h1>h</h1>');
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '..', '..');
const authPages = require_(path.join(ROOT, 'server', 'authPages.js'));
const INDEX = readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');

/**
 * THE SIGN-IN CONFIRMATION MOVED OFF THE USER'S OWN MACHINE.
 *
 * It used to be served by the desktop app's loopback listener, so the address
 * bar read `127.0.0.1:43110/...` at the moment the user is being asked to trust
 * that sign-in worked. These routes exist so it reads the real domain instead.
 *
 * The trade was accepted knowingly: an unreachable API means the browser shows
 * its own error page. That is survivable ONLY because the loopback consumes the
 * OAuth params before it redirects — the page is a receipt, never a mechanism.
 * The desktop half of that contract is pinned in
 * desktop/src/overlay/__tests__/oauth-loopback-url.test.js.
 */

describe('the landing pages render without any input', () => {
  it('takes nothing from the request — not escaped input, NONE', () => {
    // /auth/desktop-callback forwards the query to the protocol handler and has
    // to be careful about it. These have no such surface, and that is the point:
    // a route that reads nothing cannot start reflecting something later.
    const src = readFileSync(path.join(ROOT, 'server', 'authPages.js'), 'utf8');
    expect(src).not.toMatch(/req\.(query|params|body|headers)/);
    const routes = INDEX.slice(INDEX.indexOf("app.get('/auth/signed-in'"), INDEX.indexOf('Mobile HTTPS App Links'));
    expect(routes).toMatch(/app\.get\('\/auth\/signed-in', \(_req, res\)/);
    expect(routes).toMatch(/app\.get\('\/auth\/connected', \(_req, res\)/);
    expect(routes, 'no query may be read').not.toMatch(/req\.query/);
  });

  it('serves both pages as no-store HTML', () => {
    const routes = INDEX.slice(INDEX.indexOf("app.get('/auth/signed-in'"), INDEX.indexOf('Mobile HTTPS App Links'));
    expect((routes.match(/Cache-Control', 'no-store'/g) || []).length).toBe(2);
    expect((routes.match(/\.type\('html'\)/g) || []).length).toBe(2);
  });

  it('says the right thing on each', () => {
    expect(authPages.SIGNED_IN).toContain("You're signed in");
    expect(authPages.SIGNED_IN).toContain('close this tab');
    expect(authPages.CONNECTED).toContain('Connected');
    expect(authPages.CONNECTED).toContain('return to QuickMind');
    // They must not be the same page with a different title.
    expect(authPages.SIGNED_IN).not.toBe(authPages.CONNECTED);
  });

  it('says it once — the headline, with no status glyph beside it', () => {
    // A green tick next to "You're signed in" was the same fact told twice.
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html).not.toContain('class="check"');
      expect(html, 'no leftover checkmark path').not.toContain('20 6 9 17 4 12');
      expect(html).toMatch(/<h1>[^<]+<\/h1>/);
    }
  });

  it('has a plain grey ground, no decoration competing with the content', () => {
    // The purple radial bloom was the only thing on the page drawing attention
    // to itself. Grey rather than pure black: white text on #000 rings, and the
    // wordmark is white.
    expect(authPages.SIGNED_IN).not.toContain('radial-gradient');
    expect(authPages.SIGNED_IN).not.toContain('body::before');
    expect(authPages.SIGNED_IN).toMatch(/background:#17171a/);
  });

  it('offers a way back into the app', () => {
    // Without it the tab is a dead end: the app is signed in, and the user is
    // looking at a browser being told to go find the window themselves.
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html).toContain('>Open QuickMind</a>');
      expect(html).toContain(`href="${authPages.OPEN_APP_URL}"`);
    }
  });

  it('points at a "come to the front" URL, NOT the spent sign-in callback', () => {
    // quickmind://callback is the handoff and is already consumed by the time
    // this page exists; re-firing it would re-enter the callback path with no
    // params. desktop/ipc/auth.js has to answer this exact string.
    expect(authPages.OPEN_APP_URL).toBe('quickmind://open');
    expect(authPages.SIGNED_IN).not.toContain('quickmind://callback');
  });

  it('is neutral, not the accent — the decision was already made', () => {
    // A purple pill read as "this is the action on this page". It is not:
    // sign-in has already happened and the button is a convenience.
    expect(authPages.SIGNED_IN).toMatch(/\.btn\{[^}]*background:#fff;color:#0b0b0f/);
    expect(authPages.SIGNED_IN).not.toMatch(/\.btn\{[^}]*background:#7b6ef6/);
    // Keyboard users still get a visible focus ring, which a bare colour swap
    // on a link is the easiest way to lose.
    expect(authPages.SIGNED_IN).toMatch(/\.btn:focus-visible\{outline:/);
  });

  it('is a plain link, never a scripted jump', () => {
    // An auto-navigate to a custom scheme is what browsers block, and what left
    // the older /auth/desktop-callback page spinning on a protocol it cannot
    // render. A link the user clicks always works.
    expect(authPages.SIGNED_IN).not.toMatch(/location\.href|window\.open/);
  });

  it('is a complete, self-contained document', () => {
    for (const html of [authPages.SIGNED_IN, authPages.CONNECTED]) {
      expect(html.startsWith('<!doctype html>')).toBe(true);
      expect(html).toContain('<meta name="viewport"');
      expect(html, 'not indexable').toContain('name="robots" content="noindex"');
      // One request. A linked stylesheet or logo is a second chance to show a
      // broken page at the one moment the user is looking for reassurance.
      expect(html).not.toMatch(/<link[^>]+stylesheet/);
      expect(html).not.toMatch(/<script/);
      expect(html).not.toMatch(/src="https?:/);
    }
  });
});

describe('the wordmark is a real copy, not a hope', () => {
  it('ships inside server/, because the container cannot see desktop/', () => {
    // .dockerignore excludes the whole desktop tree — reading it at runtime
    // would work locally and 404 in production, which is the worst shape of bug.
    const asset = path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg');
    expect(existsSync(asset), 'server/assets/quickmind-wordmark.svg must exist').toBe(true);
    expect(readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')).toMatch(/^desktop$/m);
    expect(authPages.hasWordmark(), 'the asset must actually load').toBe(true);
    expect(authPages.SIGNED_IN).toContain('<svg');
  });

  it('can scale — the source SVG could not', () => {
    // The original declares width/height and no viewBox, so inlining it
    // unchanged pins it at 720x200 and the CSS width does nothing.
    const svg = readFileSync(path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg'), 'utf8');
    expect(svg).toMatch(/viewBox="0 0 \d+ 200"/);
    expect(svg, 'fixed dimensions must be gone').not.toMatch(/<svg[^>]*\swidth="\d/);
    expect(svg, 'no XML prolog inside HTML').not.toMatch(/^<\?xml/);
  });

  it('IS the desktop wordmark — the same file, minus prolog and fixed size', () => {
    // Two copies that can drift show two different logos on the sign-in page
    // and in the app. Derive the expected server copy from the desktop asset
    // the same way it was generated, and require equality.
    const desktop = readFileSync(path.join(ROOT, 'desktop', 'assets', 'icons', 'quickmind-wordmark.svg'), 'utf8');
    const expected = desktop.replace(/^<\?xml[^>]*>\s*/, '').replace(/<svg([^>]*)\swidth="\d+" height="200"/, '<svg$1');
    const server = readFileSync(path.join(ROOT, 'server', 'assets', 'quickmind-wordmark.svg'), 'utf8');
    expect(server).toBe(expected);
    // And it carries the mark as the embedded icon, not the old traced brain.
    expect(server).toContain('<image ');
    expect(server).toContain('data:image/png;base64,');
  });

  it('survives a missing asset rather than 500ing the sign-in', () => {
    // A blank page still says "you're signed in". A 500 looks like sign-in
    // failed, which is the one thing this page must never suggest.
    const src = readFileSync(path.join(ROOT, 'server', 'authPages.js'), 'utf8');
    expect(src).toMatch(/try \{[\s\S]*readFileSync[\s\S]*catch/);
    expect(authPages.renderAuthPage({ title: 't', heading: 'h', body: 'b' })).toContain('<h1>h</h1>');
  });
});

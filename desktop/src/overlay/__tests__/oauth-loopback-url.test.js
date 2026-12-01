import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const AUTH = read('ipc/auth.js');
const SIDE = read('css/overlay/03-sidebar.css');

/**
 * THE AUTHORIZATION CODE WAS BEING SHOWN TO THE USER.
 *
 * Sign-in redirects to `http://127.0.0.1:43110/callback?code=<uuid>`, and the
 * loopback used to serve the "signed in" page from that very request — so the
 * code sat in the address bar, in the browser's history, and in front of anyone
 * looking at the screen.
 *
 * It is single-use and already spent by the time the page paints, so this was
 * never an exploitable leak. It was a secret displayed for no reason, which is
 * a different problem with the same fix: consume the params, then bounce the
 * browser to a path that carries nothing.
 *
 * Source assertions — the flow needs a live browser and a real Supabase.
 */

const loopback = AUTH.slice(
  AUTH.indexOf('function _startLoopback()'),
  AUTH.indexOf('function buildSocialAuthUrl'),
);

describe('the code never reaches the address bar', () => {
  it('redirects both callbacks to a clean page instead of rendering there', () => {
    expect(loopback).toMatch(/_redirectToLanding\(res, 'signed-in'\)/);
    expect(loopback).toMatch(/_redirectToLanding\(res, 'connected'\)/);
    const fn = AUTH.slice(AUTH.indexOf('function _redirectToLanding'), AUTH.indexOf('function _armLoopbackReap'));
    expect(fn).toMatch(/res\.writeHead\(302/);
  });

  it('serves the pages ONLY from the paths with no query on them', () => {
    // If either landing page were still reachable from the callback path, the
    // redirect would be decorative — a browser that renders the first response
    // never moves, and the code stays on screen.
    const body = loopback.slice(loopback.indexOf("u.pathname === '/callback'"));
    const callbackLeg = body.slice(0, body.indexOf("u.pathname === '/signed-in'"));
    expect(callbackLeg, 'no page may be written on a callback').not.toMatch(/SUCCESS_HTML/);
  });

  it('consumes the params BEFORE the redirect, not after', () => {
    // The page is the receipt, not the mechanism. A browser that never follows
    // the hop (an extension, a closed tab, no network) must still end up signed
    // in — and now that the page can live on a HOST that may be unreachable,
    // this ordering is the whole reason that trade is survivable.
    for (const [handler, redirect] of [
      ['handleProtocolCallback', "_redirectToLanding(res, 'signed-in')"],
      ['handleIntegrationCallback', "_redirectToLanding(res, 'connected')"],
    ]) {
      expect(loopback.indexOf(handler), `${handler} must run first`)
        .toBeLessThan(loopback.indexOf(redirect));
    }
  });
});

describe('the landing page is hosted when there is a real origin', () => {
  const hosted = AUTH.slice(AUTH.indexOf('function _hostedLanding'), AUTH.indexOf('function _redirectToLanding'));

  it('sends the browser to the product domain, not the loopback', () => {
    expect(hosted).toMatch(/\$\{u\.origin\}\/auth\/\$\{which\}/);
    expect(hosted).toMatch(/process\.env\.API_BASE_URL/);
  });

  it('requires https, PARSED — not a prefix match on the string', () => {
    // A dev build points API_BASE_URL at http://localhost:5050. Bouncing
    // sign-in to a dev server that may not be running trades a cosmetic address
    // bar for a broken one, so anything that is not a plain https origin falls
    // back to the page this process serves itself and cannot fail.
    expect(hosted).toMatch(/new URL\(raw\)/);
    expect(hosted).toMatch(/u\.protocol !== 'https:'/);
    expect(hosted, 'a malformed URL must fall back, not throw').toMatch(/catch \{ return null; \}/);
  });

  it('falls back to the local copy rather than to nothing', () => {
    const fn = AUTH.slice(AUTH.indexOf('function _redirectToLanding'), AUTH.indexOf('function _armLoopbackReap'));
    expect(fn).toMatch(/hosted \|\| `\/\$\{which\}`/);
  });

  it('reaps the listener on the hosted path too', () => {
    // On a hosted redirect the browser never comes back, so nothing else would
    // ever close the server — and port 43110 is fixed, so a held port silently
    // degrades the NEXT sign-in to the protocol flow.
    const fn = AUTH.slice(AUTH.indexOf('function _redirectToLanding'), AUTH.indexOf('function _armLoopbackReap'));
    expect(fn).toMatch(/_armLoopbackReap\(\)/);
  });
});

describe('the fixed port is still released', () => {
  it('closes on the landing page, not on the callback', () => {
    // The close had to move, or the server would be gone before it could serve
    // the page it just redirected to.
    const landing = loopback.slice(loopback.indexOf("u.pathname === '/signed-in'"));
    expect(landing).toMatch(/_closeLoopback\(\)/);
  });

  it('reaps the server even if the landing page is never requested', () => {
    // Port 43110 is FIXED — Supabase whitelists exact redirect URLs — so a
    // held port means the NEXT sign-in silently falls back to the protocol
    // flow. That is the failure this timer exists to prevent.
    const reap = AUTH.slice(AUTH.indexOf('function _armLoopbackReap()'), AUTH.indexOf('function _startLoopback()'));
    expect(reap).toMatch(/setTimeout\(/);
    expect(reap).toMatch(/_closeLoopback\(\)/);
    expect(reap, 'must not hold the process open').toMatch(/\.unref\(\)/);
  });

  it('clears a pending reap when the loopback closes normally', () => {
    // Otherwise a timer from one sign-in fires during the next one and closes
    // a server that is mid-flow.
    const close = AUTH.slice(AUTH.indexOf('function _closeLoopback()'), AUTH.indexOf('function _armLoopbackReap()'));
    expect(close).toMatch(/clearTimeout\(state\._authLoopbackReap\)/);
  });
});

describe('"Open QuickMind" actually opens QuickMind', () => {
  it('agrees with the server on the URL — nothing at runtime would notice', () => {
    // Two files, one string, no shared module: the page is rendered in the
    // container and the handler runs in Electron. This test is the only thing
    // that would ever catch them drifting.
    const server = readFileSync(path.resolve(D, '..', 'server', 'authPages.js'), 'utf8');
    expect(AUTH).toMatch(/const OPEN_APP_URL = 'quickmind:\/\/open';/);
    expect(server).toMatch(/const OPEN_APP_URL = 'quickmind:\/\/open';/);
  });

  it('is answered on macOS, where it used to be silently dropped', () => {
    // open-url sent everything that was not an integration callback into
    // handleProtocolCallback, which returns early unless the URL starts with
    // quickmind://callback. So the button would have done nothing at all.
    const openUrl = AUTH.slice(AUTH.indexOf('app.on("open-url"'), AUTH.indexOf('app.on("second-instance"'));
    expect(openUrl).toMatch(/url\.startsWith\(OPEN_APP_URL\)/);
    expect(openUrl).toMatch(/_focusApp\(\)/);
  });

  it('is answered by NAME on Windows, not by falling off the end', () => {
    // second-instance already reached the re-activation branch, but only by
    // matching nothing above it — a future branch would have silently taken it.
    const si = AUTH.slice(AUTH.indexOf('app.on("second-instance"'));
    const named = si.indexOf('argv.some((a) => a.startsWith(OPEN_APP_URL))');
    expect(named).toBeGreaterThan(-1);
    expect(named, 'must be decided before the sign-in callback branch')
      .toBeLessThan(si.indexOf('argv.find((a) => a.startsWith("quickmind://callback"))'));
  });

  it('restores a minimized window rather than focusing something invisible', () => {
    const fn = AUTH.slice(AUTH.indexOf('function _focusApp()'), AUTH.indexOf('const SUCCESS_HTML'));
    expect(fn).toMatch(/isMinimized\(\)/);
    expect(fn).toMatch(/win\.show\(\);/);
    expect(fn).toMatch(/win\.focus\(\);/);
  });
});

describe('the sidebar brand is the real lockup', () => {
  const HTML = read('overlay.html');
  const brand = HTML.slice(HTML.indexOf('<div class="sidebar-brand">'), HTML.indexOf('sidebar-collapse-btn'));

  it('uses the wordmark SVG, not a PNG beside typed text', () => {
    // quickmind-wordmark.svg: the 1-icon mark plus the traced letters — the
    // same file the sign-in screens and the server's signed-in page show.
    expect(brand).toMatch(/src="assets\/icons\/quickmind-wordmark\.svg"/);
    expect(readFileSync(path.join(D, 'onboarding.js'), 'utf8')).toContain("const LOGO = 'assets/icons/quickmind-wordmark.svg';");
    expect(brand, 'the typed stand-in is gone').not.toMatch(/sidebar-brand-name/);
    expect(SIDE).not.toMatch(/\.sidebar-brand-name\{/);
  });

  it('has no raw space in the src', () => {
    // The previous asset was literally named "white quick mind.svg". A raw
    // space in an src works in one loader and 404s in another.
    expect(brand).not.toMatch(/src="[^"]* [^"]*"/);
  });

  it('the asset it points at actually exists', () => {
    // A missing brand image is invisible in a diff and obvious to every user.
    const src = /src="assets\/([^"]+\.svg)"/.exec(brand)[1];
    expect(existsSync(path.join(D, 'assets', decodeURIComponent(src)))).toBe(true);
  });

  it('shows exactly ONE of the wordmark and the mark at a time', () => {
    // The SVG already contains the mark, so drawing the PNG beside it draws the
    // mark twice. Expanded: wordmark only. Collapsed: mark only.
    expect(SIDE).toMatch(/\.sidebar-wordmark\{[^}]*display:block/);
    expect(SIDE).toMatch(/\.sidebar-logo-icon\{[^}]*display:none/);
    expect(SIDE).toMatch(/\.sidebar\.collapsed \.sidebar-wordmark\{display:none;\}/);
    expect(SIDE).toMatch(/\.sidebar\.collapsed \.sidebar-logo-icon\{display:block;\}/);
  });

  it('sits on the same left rail as the nav below it', () => {
    // .nav's 10 + .nav-btn's 10 = 20. At the old 14 the brand stood 6px proud
    // of every item under it, which reads as a misalignment rather than a
    // deliberate inset.
    const hdr = /\.sidebar-hdr\{[\s\S]*?padding:4px 14px 12px (\d+)px;/.exec(SIDE);
    expect(hdr, 'sidebar-hdr must carry an explicit left padding').toBeTruthy();
    expect(Number(hdr[1])).toBe(20);
    expect(SIDE).toMatch(/\.nav\{[^}]*padding:0 10px/);
    expect(SIDE).toMatch(/\.nav-btn\{[\s\S]*?padding:7px 10px/);
  });

  it('keeps the mark sized for the rail, where it is the only brand there is', () => {
    const icon = /\.sidebar-logo-icon\{width:(\d+)px;height:(\d+)px/.exec(SIDE);
    expect(icon).toBeTruthy();
    expect(Number(icon[1])).toBeGreaterThanOrEqual(36);
    expect(Number(icon[1]), 'square').toBe(Number(icon[2]));
  });
});

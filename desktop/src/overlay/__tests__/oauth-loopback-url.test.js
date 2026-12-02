import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const AUTH = read('ipc/auth.js');
const SIDE = read('css/overlay/03-sidebar.css');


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
    const body = loopback.slice(loopback.indexOf("u.pathname === '/callback'"));
    const callbackLeg = body.slice(0, body.indexOf("u.pathname === '/signed-in'"));
    expect(callbackLeg, 'no page may be written on a callback').not.toMatch(/SUCCESS_HTML/);
  });

  it('consumes the params BEFORE the redirect, not after', () => {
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
    expect(hosted).toMatch(/new URL\(raw\)/);
    expect(hosted).toMatch(/u\.protocol !== 'https:'/);
    expect(hosted, 'a malformed URL must fall back, not throw').toMatch(/catch \{ return null; \}/);
  });

  it('falls back to the local copy rather than to nothing', () => {
    const fn = AUTH.slice(AUTH.indexOf('function _redirectToLanding'), AUTH.indexOf('function _armLoopbackReap'));
    expect(fn).toMatch(/hosted \|\| `\/\$\{which\}`/);
  });

  it('reaps the listener on the hosted path too', () => {
    const fn = AUTH.slice(AUTH.indexOf('function _redirectToLanding'), AUTH.indexOf('function _armLoopbackReap'));
    expect(fn).toMatch(/_armLoopbackReap\(\)/);
  });
});

describe('the fixed port is still released', () => {
  it('closes on the landing page, not on the callback', () => {
    const landing = loopback.slice(loopback.indexOf("u.pathname === '/signed-in'"));
    expect(landing).toMatch(/_closeLoopback\(\)/);
  });

  it('reaps the server even if the landing page is never requested', () => {
    const reap = AUTH.slice(AUTH.indexOf('function _armLoopbackReap()'), AUTH.indexOf('function _startLoopback()'));
    expect(reap).toMatch(/setTimeout\(/);
    expect(reap).toMatch(/_closeLoopback\(\)/);
    expect(reap, 'must not hold the process open').toMatch(/\.unref\(\)/);
  });

  it('clears a pending reap when the loopback closes normally', () => {
    const close = AUTH.slice(AUTH.indexOf('function _closeLoopback()'), AUTH.indexOf('function _armLoopbackReap()'));
    expect(close).toMatch(/clearTimeout\(state\._authLoopbackReap\)/);
  });
});

describe('"Open QuickMind" actually opens QuickMind', () => {
  it('agrees with the server on the URL — nothing at runtime would notice', () => {
    const server = readFileSync(path.resolve(D, '..', 'server', 'authPages.js'), 'utf8');
    expect(AUTH).toMatch(/const OPEN_APP_URL = 'quickmind:\/\/open';/);
    expect(server).toMatch(/const OPEN_APP_URL = 'quickmind:\/\/open';/);
  });

  it('is answered on macOS, where it used to be silently dropped', () => {
    const openUrl = AUTH.slice(AUTH.indexOf('app.on("open-url"'), AUTH.indexOf('app.on("second-instance"'));
    expect(openUrl).toMatch(/url\.startsWith\(OPEN_APP_URL\)/);
    expect(openUrl).toMatch(/_focusApp\(\)/);
  });

  it('is answered by NAME on Windows, not by falling off the end', () => {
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
    expect(brand).toMatch(/src="assets\/icons\/quickmind-wordmark\.svg"/);
    expect(readFileSync(path.join(D, 'onboarding.js'), 'utf8')).toContain("const LOGO = 'assets/icons/quickmind-wordmark.svg';");
    expect(brand, 'the typed stand-in is gone').not.toMatch(/sidebar-brand-name/);
    expect(SIDE).not.toMatch(/\.sidebar-brand-name\{/);
  });

  it('has no raw space in the src', () => {
    expect(brand).not.toMatch(/src="[^"]* [^"]*"/);
  });

  it('the asset it points at actually exists', () => {
    const src = /src="assets\/([^"]+\.svg)"/.exec(brand)[1];
    expect(existsSync(path.join(D, 'assets', decodeURIComponent(src)))).toBe(true);
  });

  it('shows exactly ONE of the wordmark and the mark at a time', () => {
    expect(SIDE).toMatch(/\.sidebar-wordmark\{[^}]*display:block/);
    expect(SIDE).toMatch(/\.sidebar-logo-icon\{[^}]*display:none/);
    expect(SIDE).toMatch(/\.sidebar\.collapsed \.sidebar-wordmark\{display:none;\}/);
    expect(SIDE).toMatch(/\.sidebar\.collapsed \.sidebar-logo-icon\{display:block;\}/);
  });

  it('sits on the same left rail as the nav below it', () => {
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

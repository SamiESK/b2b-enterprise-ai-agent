import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const js = readFileSync(path.join(D, 'onboarding.js'), 'utf8');
const css = readFileSync(path.join(D, 'onboarding.css'), 'utf8');

/**
 * The sign-in/sign-up brand panel used to be three rotating taglines on an
 * empty field. It is the only pitch a new user sees before committing, so it
 * now shows one feature per slide — headline, one line, a drawn mockup (not a
 * screenshot) — in the plan card's order: dictation, screen question,
 * meetings, connected apps.
 */
/**
 * "Terms of Service" and "Privacy Policy" on the consent checkbox were bold
 * text you could not click. They now open the marketing site's pages in the
 * system browser — on BOTH clients, from the same two URLs. The checkbox is a
 * <button>, so the link click must not bubble into a toggle.
 */
describe('consent checkbox: legal links', () => {
  const URLS = ['https://www.tryquickmind.com/terms-of-service.html', 'https://www.tryquickmind.com/privacy-policy.html'];

  it('desktop: links out via the external-URL bridge, without toggling the box', () => {
    expect(js).toMatch(/legalLink\('Terms of Service', LEGAL_URLS\.terms\)/);
    expect(js).toMatch(/legalLink\('Privacy Policy', LEGAL_URLS\.privacy\)/);
    const fn = js.slice(js.indexOf('function legalLink('), js.indexOf('/* input limits'));
    expect(fn).toMatch(/e\.stopPropagation\(\);/);
    expect(fn).toMatch(/API\.openExternalUrl\?\.\(url\)/);
    expect(fn).toMatch(/role: 'link', tabindex: '0'/);
    for (const u of URLS) expect(js).toContain(u);
    expect(css).toContain('.ob-check__link');
  });

  it('main process: the bridge opens http(s) and mailto only', () => {
    const ROOT = path.resolve(D, '..');
    const strip = readFileSync(path.join(ROOT, 'desktop', 'ipc', 'strip.js'), 'utf8');
    const h = strip.slice(strip.indexOf('ipcMain.handle("open-external-url"'), strip.indexOf('ipcMain.on("strip:resume-media"'));
    expect(h).toMatch(/if \(typeof url !== 'string'\) return;/);
    expect(h).toMatch(/url\.startsWith\('http:\/\/'\) \|\| url\.startsWith\('https:\/\/'\) \|\| url\.startsWith\('mailto:'\)/);
  });
});

describe('auth brand panel: feature slides', () => {
  it('four slides, each with a headline, a sub line and a mockup, in the plan-card order', () => {
    const block = js.slice(js.indexOf('const AUTH_SLIDES = ['), js.indexOf('function authShell('));
    const heads = [...block.matchAll(/head: '([^']+)'/g)].map(m => m[1]);
    expect(heads).toEqual(['Speak.\\nIt types.', 'Ask about\\nyour screen.', 'Meetings,\\nremembered.', 'Your apps,\\nconnected.', 'See your\\nprogress.', 'It remembers.']);
    expect((block.match(/sub: '/g) || []).length).toBe(6);
    expect((block.match(/art\(\) \{/g) || []).length).toBe(6);
    // no screenshots — the mockups are built from the tour's own builders
    expect(block).not.toMatch(/\.png|\.jpg|\.jpeg|screenshot/i);
  });

  it('the mockups ARE the real surfaces: the listening pill and the command panel the tour draws', () => {
    const block = js.slice(js.indexOf('const AUTH_SLIDES = ['), js.indexOf('function authShell('));
    expect(block).toMatch(/recordStrip\(\{ mode: 'dictation', height: 52 \}\)/);
    expect((block.match(/commandPanel\(\{ \.\.\._SC_PANEL/g) || []).length).toBe(2);
    // the screen-question slide is a played scene: contract → command pill + spoken question → the strip summons
    expect(block).toMatch(/activationPill\(\{ mode: 'command', height: 48, app: \(sz\) => I\.safari\(sz\) \}\)/);  // Safari pinned, not the tour's Slack
    // listening pill: ✓ on the left, × on the right — as the real strip has them
    // _pillWave takes an optional onBars: with it the CSS loop is off and the
    // bars are driven by real mic amplitude (the tour's live demos). The order
    // of the three children is what this pins.
    expect(js).toMatch(/\} \}, ctlBtn\(true\), _pillWave\(s, onBars\), ctlBtn\(false\)\);/);
    expect(block).toMatch(/pillWrap\.replaceChildren\(recordStrip\(\{ mode: 'ai', height: 48 \}\)\);/);
    expect(block).toMatch(/root\.classList\.add\('is-summoned'\);/);
    expect(block).toMatch(/commandPanel\(\{ width: 410, height: 440, chat: \[/);
    expect(block).toMatch(/root\._timers = \[t1, t2, t3\];/);
    // the summoned strip is solid over the document (the tour's translucent card let text bleed through)
    expect(css).toMatch(/\.sc-summon__panel \.cmd-panel \{ background: rgba\(18,19,24,0\.97\); backdrop-filter: none;/);
    // and the shell cancels a scene's timers when the slide moves on
    expect(js).toMatch(/for \(const t of \(scene\.firstElementChild && scene\.firstElementChild\._timers\) \|\| \[\]\) clearTimeout\(t\);/);
    expect(block).toMatch(/highlightHeader: 'record'/);                 // meetings: the header's record circle lit
    expect(block).toMatch(/class: 'sc-target'/);                        // dictation: words landing in a mail compose window
    // apps: only providers that can connect today — Google (two-way)
    expect(block).toMatch(/assets\/integrations\/Google_Favicon_2025\.svg/);
    expect(block).not.toMatch(/Slack|Notion/);
    // memory: the atlas' ink-mood topic palette, field hero copy and legend; insights: the page as it is now
    // (time back, the clock since you started, totals with their weeks)
    expect(block).toMatch(/rules: '#E08AB0', product: '#79B7AE', eng: '#8AA0E2'/);
    expect(block).toMatch(/'What QuickMind remembers'/);
    expect(block).toMatch(/'Your memory,\\nmapped\.'/);
    expect(block).toMatch(/'Your year in words'/);
    expect(block).toMatch(/'Time back'/);
    expect(block).toMatch(/'Since you started'/);
    expect(block).not.toMatch(/'hours of typing saved'|'What you ask most'/);
    // commandPanel is shared with the tour, not duplicated — one definition, both callers
    expect((js.match(/^function commandPanel\(/gm) || []).length).toBe(1);
    expect(js).toMatch(/commandPanel\(\{ width: 462, height: 600, chat: panelChat\(\)/);
  });

  it('the panel replica matches the strip as it is TODAY: gear + history, no brand mark, Screen Context row, idle-grey send, answer meta row', () => {
    const fn = js.slice(js.indexOf('function commandPanel('), js.indexOf('function CmdAI('));
    expect(fn).toMatch(/I\.minus\(14, OB\.ink3\), I\.gear\(17, OB\.ink2\), I\.history\(17, OB\.ink2\)/);
    expect(fn).not.toMatch(/cmd-head__mid|cmd-head__logo|I\.sliders|I\.clock/);
    expect(fn).toMatch(/class: 'cmd-ctx-row' \}, plus,/);
    expect(fn).toMatch(/'Screen Context'/);
    expect(css).toMatch(/\.cmd-input__send \{[^}]*background: rgba\(255,255,255,0\.12\)/);
    expect(js).toMatch(/class: 'msg-ai__meta' \}, el\('span', \{\}, '11:10 AM'\), I\.refresh\(13\), I\.copy\(13\), I\.speaker\(13\)/);
  });

  it('memory and insights fill the column, translucent over the acrylic — no card, no solid fill', () => {
    const block = js.slice(js.indexOf('const AUTH_SLIDES = ['), js.indexOf('function authShell('));
    expect((block.match(/bleed: true/g) || []).length).toBe(2);
    expect(js).toMatch(/scene\.classList\.toggle\('auth__scene--bleed', !!s\.bleed\);/);
    expect(css).toMatch(/\.auth__brand \.auth__scene--bleed \{ top: 0; bottom: 0; padding: 0;/);
    expect(css).toMatch(/\.auth__scene--bleed \.sc \{ position: absolute; inset: 0;/);
    expect(css).toMatch(/\.auth__scene--bleed \.sc-atlas \{[^}]*border-radius: 0; border: none; box-shadow: none;/);
    expect(css).toMatch(/\.auth__scene--bleed \.sc-ins \{[^}]*background: transparent;/);
    // the atlas field scales to whatever box it is in
    expect(block).toMatch(/width="100%" height="100%" preserveAspectRatio="xMidYMid slice"/);
  });

  it('the shell renders the scene above the tagline, rotates through every slide, and cleans up its timer', () => {
    const shell = js.slice(js.indexOf('function authShell('), js.indexOf('function logo('));
    expect(shell).toMatch(/const scene = el\('div', \{ class: 'auth__scene' \}\);/);
    expect(shell).toMatch(/scene\.replaceChildren\(s\.art\(\)\);/);
    expect(shell).toMatch(/timer = setTimeout\(\(\) => \{ goTo\(ci \+ 1, \{ manual: false \}\); arm\(\); \}, SLIDES\[ci\]\.hold \|\| 6500\);/);
    // every slide, but one about a feature this app leaves out (a company's
    // app has no meetings: 2026-11-08, lib/companyFeatures.js)
    expect(shell).toMatch(/const SLIDES = AUTH_SLIDES\.filter\(\(sl\) => !sl\.feature \|\| !OFF\.has\(sl\.feature\)\);\s*const N = SLIDES\.length;/);
    expect(js).toMatch(/\{\s*feature: 'meetings',\s*head: 'Meetings,\\nremembered\.',/);
    expect(shell).toMatch(/_cleanups\.push\(\(\) => clearTimeout\(timer\)\);/);
    // the summon scene holds longer than a static mockup
    expect(js).toMatch(/sub: 'Summon it over any window\. QuickMind sees what you see\.',\s*\n\s*hold: 10000,/);
    expect(shell).toMatch(/el\('div', \{ class: 'auth__brand' \}, scene, taglineWrap\)/);
    expect(js).not.toMatch(/AUTH_TAGLINES/);
  });

  it('you can drive it: dots are buttons that jump, a horizontal drag or trackpad swipe moves one slide, and a manual move restarts the auto-rotate', () => {
    const shell = js.slice(js.indexOf('function authShell('), js.indexOf('function logo('));
    expect(shell).toMatch(/progressDots\(N, i, goTo\)/);
    expect(shell).toMatch(/const target = \(\(i % N\) \+ N\) % N;/);                    // wraps both ways
    expect(shell).toMatch(/if \(manual\) arm\(\);/);
    expect(shell).toMatch(/brand\.addEventListener\('pointerdown'/);
    expect(shell).toMatch(/Math\.abs\(dx\) >= 40 && Math\.abs\(dx\) > Math\.abs\(dy\) \* 1\.5/); // horizontal, not a stray vertical scroll
    expect(shell).toMatch(/brand\.addEventListener\('wheel'/);
    expect(shell).toMatch(/if \(now - wheelAt < 700\) return;/);                         // one move per gesture
    const dots = js.slice(js.indexOf('function progressDots('), js.indexOf('/* ───────────────────────── shortcuts'));
    expect(dots).toMatch(/onSelect\s*\n?\s*\? el\('button', \{ class: cls, type: 'button', 'aria-label': `Slide \$\{i \+ 1\} of \$\{total\}`, onClick: \(\) => onSelect\(i\) \}\)/);
    expect(css).toMatch(/\.ob-dots--nav \.ob-dots__d \{[^}]*cursor: pointer/);
    expect(css).toMatch(/\.auth__brand \{ cursor: grab; user-select: none;[^}]*-webkit-app-region: no-drag/);
  });

  it('the styles exist for every slide and leave room for the tagline block at the bottom', () => {
    expect(css).toMatch(/\.auth__scene \{[^}]*bottom: 200px/);
    for (const cls of ['.sc-in', '.sc-target', '.sc-target__body', '.sc-pill', '.sc-panel', '.sc-panel .cmd-panel', '.sc-app img', '.sc-mail__att', '.auth__tagline-sub',
                       '.sc-atlas', '.sc-atlas__spin', '.sc-atlas__legend', '.sc-ins__hero', '.sc-ins__clock', '.sc-ins__kpi', '@keyframes scSpin', '@keyframes scTwinkle']) {
      expect(css, cls).toContain(cls);
    }
    // the mockups fill the brand column at real size — no downscaling transform on the panel
    expect(css).not.toMatch(/\.sc-panel \{[^}]*transform: scale/);
    expect(css).toMatch(/\.sc \{ width: 100%; max-width: 470px;/);
    expect(js).toMatch(/const _SC_PANEL = \{ width: 470, height: 540 \};/);
    for (const kf of ['obSummon', 'obFloat', 'obSlideUp']) expect(css).toMatch(new RegExp(`@keyframes ${kf}`));
  });
});

// ── SOCIAL SIGN-IN NEVER FAILS SILENTLY ──────────────────────────────────────
// "Google auth says done, but QuickMind never signed me in." The main process
// answers { success:false, error } for every post-browser failure (token
// exchange refused, account unreadable, the five-minute wait expired), and the
// button used to reset with no message — so a failing flow and a button that
// did nothing were indistinguishable to the user AND to whoever had to debug it.
describe('social sign-in: failures are shown', () => {
  const fn = js.slice(js.indexOf('function socialRow(getRemember)'), js.indexOf('function orDivider()'));
  it('renders an error line under the buttons and fills it from the main-process answer', () => {
    expect(fn).toMatch(/const err = el\('p', \{ class: 'ob-err' \}\);/);
    expect(fn).toMatch(/err\.textContent = \(r && r\.error\) \|\| `Couldn’t finish signing in with \$\{label\}/);
    // A thrown IPC error is shown too, not swallowed by an empty catch.
    expect(fn).not.toMatch(/catch \{\}/);
    expect(fn).toMatch(/catch \(e\) \{ err\.textContent = /);
    // The line is part of what the row returns, so both the sign-in and
    // sign-up forms carry it.
    expect(fn).toMatch(/el\('div', \{ class: 'auth__social' \}[\s\S]*\),\s*err\);/);
  });
  it('clears the previous error when the button is pressed again', () => {
    expect(fn).toMatch(/btn\.disabled = true; err\.textContent = '';/);
  });
});

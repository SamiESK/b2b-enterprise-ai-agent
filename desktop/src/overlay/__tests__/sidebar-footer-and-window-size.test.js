import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import path from 'path';

// Two asks from one look at the app (2026-10-22): the sidebar's last section
// sat on its Settings/Help/profile footer, and the main window felt small.
//
//  · The footer was Settings and Help as full rows above a bordered profile
//    card, about 150px. With twelve items above it the list scrolled at a
//    laptop's window height. It became ONE row: the account, then Settings and
//    Help as icons (option 1 on the design canvas). "Tweaks" became
//    "Personalize" everywhere it is named.
//  · 2026-10-23, the next day: the account's photo moved to the top bar beside
//    the bell, as Wispr Flow has it, and Settings and Help went back to rows
//    like the list above (two rows without the card, about 75px).
//  · The main window took the sign-up window's bounds at the handoff (scaled
//    down to fit the screen) and kept them, so it never grew past sign-up size.
//    Then it grew after showing, which read as a second step after logging in;
//    now it opens at its own size from the first frame.

const require = createRequire(import.meta.url);
const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');
const { defaultMainWindowSize, centeredWithin, grownMainWindowBounds, DEFAULT_WINDOW_BOUNDS } = require(path.join(DESKTOP, 'lib/mainWindowSize.js'));

describe('the sidebar footer: Settings and Help as rows; the photo in the top bar', () => {
  const html = read('overlay.html');
  const footer = html.slice(html.indexOf('<div class="sidebar-bottom">'), html.indexOf('</aside>'));
  const topbar = html.slice(html.indexOf('<div class="topbar">'), html.indexOf('<!-- ══════ HOME ══════ -->'));
  const css = read('css/overlay/03-sidebar.css');

  it('Settings, then Help, as nav rows with their names, like the list above', () => {
    const settings = footer.indexOf('<button class="nav-btn" data-view="settingsView">');
    const help = footer.indexOf('<button class="nav-btn" data-view="helpView">');
    expect(settings).toBeGreaterThan(-1);
    expect(help).toBeGreaterThan(settings);
    expect(footer.match(/<span class="nav-text">(Settings|Help)<\/span>/g)).toEqual(['<span class="nav-text">Settings</span>', '<span class="nav-text">Help</span>']);
    // nothing of the account is left in the sidebar
    for (const gone of ['sidebarProfile', 'sidebarAvatar', 'sidebar-profile', 'sidebar-icon-btn', 'sidebarUpdate']) expect(html).not.toContain(gone);
    for (const gone of ['.sidebar-profile', '.sidebar-icon-btn', '.sidebar-update-wrap']) expect(css).not.toContain(gone);
  });

  it('a column open; in the collapsed rail, the two icons centred like the list', () => {
    expect(css).toMatch(/\.sidebar-bottom\{\s*display:flex;flex-direction:column;gap:1px;/);
    expect(css).toMatch(/\.sidebar\.collapsed \.sidebar-bottom\{padding:6px 6px 8px;gap:2px;align-items:center;\}/);
    expect(css).toMatch(/\.sidebar\.collapsed \.sidebar-bottom \.nav-btn\{\s*width:40px;height:36px;/);
  });

  it('the photo sits at the top bar’s far right, after the bell, and opens the account menu', () => {
    const bell = topbar.indexOf('id="notifBtn"');
    const photo = topbar.indexOf('<button type="button" class="profile-btn" id="topbarProfile" aria-label="Your account" aria-haspopup="dialog" aria-expanded="false">');
    expect(bell).toBeGreaterThan(-1);
    expect(photo).toBeGreaterThan(bell);
    expect(topbar).toContain('<span class="profile-avatar" id="profileAvatarSmall">?</span>');
    expect(photo).toBeLessThan(topbar.indexOf('class="win-controls'));   // Windows' own buttons stay last
    // account-menu.js owns its click now (account-menu.test.js); Profile is a row in it
    expect(read('src/overlay/ipc-handlers.js')).not.toMatch(/\$\('topbarProfile'\)\?\.addEventListener/);
    // one set of rules for it (14-profile.css); 02-layout.css had a stale copy
    expect(read('css/overlay/14-profile.css')).toMatch(/\.profile-avatar \{\s*width: 30px; height: 30px;/);
    expect(read('css/overlay/02-layout.css')).not.toMatch(/^\.profile-(btn|avatar)\{/m);
  });

  it('hovering the photo names the account: on load, and again after a name change in Profile', () => {
    const handlers = read('src/overlay/ipc-handlers.js');
    const fill = handlers.slice(handlers.indexOf('async function populateProfile()'), handlers.indexOf('// Show photo or initials'));
    expect(fill).toMatch(/const profileEl = \$\('topbarProfile'\);\s*if \(profileEl\) profileEl\.title = \[name, email\]\.filter\(Boolean\)\.join\('\\n'\);/);
    expect(read('src/overlay/profile.js')).toMatch(/topbarProfile\.title = \[name, currentUser\?\.email\]\.filter\(Boolean\)\.join\('\\n'\);/);
    for (const f of ['src/overlay/ipc-handlers.js', 'src/overlay/profile.js', 'src/overlay/home.js']) expect(read(f)).not.toMatch(/sidebarAvatar|sidebarProfile\b|populateSidebarProfile/);
    // Home's greeting takes the name from State, not from the page.
    expect(read('src/overlay/home.js')).toMatch(/const firstName = \(State\.userName \|\| ''\)\.split\(' '\)\[0\];/);
  });

  it('section labels read at 0.5, and the second section is Personalize everywhere', () => {
    // 18px above the name as before, 12 of them the section's margin since the
    // names fold and move their sections (nav-sections.test.js).
    expect(css).toMatch(/\.nav-section-label\{[^}]*color:rgba\(255,255,255,0\.5\);padding:6px 10px;/);
    expect(html).toContain('<div class="nav-section-label">PERSONALIZE</div>');
    expect(html).not.toMatch(/>TWEAKS</);
    expect(read('src/overlay/style.js')).not.toMatch(/>Tweaks</);
  });
});

describe('the main window opens bigger', () => {
  const macbook14 = { x: 0, y: 38, width: 1512, height: 874 };

  it('defaults to most of the screen, capped, never under the floor', () => {
    expect(defaultMainWindowSize(macbook14)).toEqual({ width: 1330, height: 822 });
    expect(defaultMainWindowSize({ x: 0, y: 25, width: 2560, height: 1415 })).toEqual(DEFAULT_WINDOW_BOUNDS);
    expect(defaultMainWindowSize({ x: 0, y: 0, width: 800, height: 520 })).toEqual({ width: 720, height: 500 });
  });

  it('a window at sign-up size grows about its centre and stays on screen', () => {
    const signUp = { x: 215, y: 98, width: 1082, height: 754 };   // centred in the work area
    const g = grownMainWindowBounds(signUp, macbook14);
    expect(g).toMatchObject({ width: 1330, height: 822 });
    expect(Math.abs((g.x + g.width / 2) - (signUp.x + signUp.width / 2))).toBeLessThanOrEqual(1);
    expect(g.y).toBeGreaterThanOrEqual(macbook14.y);
    expect(g.y + g.height).toBeLessThanOrEqual(macbook14.y + macbook14.height);
  });

  it('keeps a size already big enough, and a dimension already bigger', () => {
    expect(grownMainWindowBounds({ x: 0, y: 38, width: 1400, height: 860 }, macbook14)).toBeNull();
    expect(grownMainWindowBounds({ x: 50, y: 60, width: 1450, height: 700 }, macbook14)).toMatchObject({ width: 1450, height: 822 });
  });

  it('a first sign-in opens at the default size, centred on the sign-in window, inside the screen', () => {
    // What placeMainWindowAfterSignIn computes (windowManager.js).
    const signIn = { x: 215, y: 98, width: 1082, height: 754 };
    const b = centeredWithin(signIn, defaultMainWindowSize(macbook14), macbook14);
    expect(b).toMatchObject({ width: 1330, height: 822 });
    expect(Math.abs((b.x + b.width / 2) - (signIn.x + signIn.width / 2))).toBeLessThanOrEqual(1);
    expect(b.y).toBeGreaterThanOrEqual(macbook14.y);
    expect(b.y + b.height).toBeLessThanOrEqual(macbook14.y + macbook14.height);
  });

  it('is wired: the default when nothing is saved, one grow of a saved size, and after sign-in', () => {
    const wm = read('lib/windowManager.js');
    const fn = wm.slice(wm.indexOf('function createOverlayWindow(store) {'), wm.indexOf('state.mainWindow = new BrowserWindow({', wm.indexOf('function createOverlayWindow(store) {')));
    expect(fn).toMatch(/defaultMainWindowSize\(display\.workArea\)/);
    expect(fn).toMatch(/if \(!store\.get\('mainWindowGrown'\)\) \{[\s\S]*grownMainWindowBounds\(/);
    expect(fn).toMatch(/store\.set\('mainWindowGrown', true\);/);
    // After sign-in the window opens at its own size from the first frame: it
    // used to take the sign-in window's bounds, show, then grow (a visible
    // second step). Placed while hidden, and a size it already had is kept.
    const place = wm.slice(wm.indexOf('function placeMainWindowAfterSignIn('), wm.indexOf('\n}\n', wm.indexOf('function placeMainWindowAfterSignIn(')));
    expect(place).toMatch(/if \(!win \|\| win\.isDestroyed\(\) \|\| hadSavedBounds \|\| !signInBounds\) return;/);
    expect(place).toMatch(/centeredWithin\(signInBounds, defaultMainWindowSize\(workArea\), workArea\)/);
    expect(place).not.toMatch(/setBounds\([^)]*true\)|process\.platform === 'darwin'/);   // no animated grow
    const auth = read('ipc/auth.js');
    const start = auth.indexOf('const _obBounds = ');
    const handoff = auth.slice(start, auth.indexOf('windowManager.createTray(store);', start));
    const saved = handoff.indexOf("const _hadSavedBounds = !!(store.get('windowBounds') || {}).width;");
    const created = handoff.indexOf('windowManager.createOverlayWindow(store);');
    const placed = handoff.indexOf('windowManager.placeMainWindowAfterSignIn(store, _obBounds, _hadSavedBounds)');
    const shown = handoff.indexOf("_overlay.once('show'");
    expect(saved).toBeGreaterThan(-1);
    expect(created).toBeGreaterThan(saved);
    expect(placed).toBeGreaterThan(created);
    expect(shown).toBeGreaterThan(placed);
    expect(handoff).not.toMatch(/_overlay\.setBounds\(_obBounds\)|_grow\b|growMainWindowToDefault/);
  });
});

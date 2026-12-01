/**
 * The pieces around setup's permissions (docs/adr/0030):
 *  - lib/screenGrant.js: Screen & audio as a NEW process sees it, since this
 *    one cannot see its own grant until it restarts;
 *  - lib/permissionHighlight.js + permission-highlight.html: the arrow from
 *    the drag helper up into System Settings, and the highlight on the list;
 *  - Full Disk Access, asked the first time a question about your texts
 *    cannot read them, never during setup.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

describe('screenGrant: the fresh check', () => {
  const g = require(path.join(D, 'lib/screenGrant.js'));

  it('reads what the probe prints, and anything else is "can’t tell"', () => {
    expect(g.parseProbe('granted\n')).toBe(true);
    expect(g.parseProbe('denied')).toBe(false);
    expect(g.parseProbe('unknown')).toBe(null);
    expect(g.parseProbe('')).toBe(null);
  });

  it('asks a short-lived osascript, which macOS judges as QuickMind', () => {
    const src = read('lib/screenGrant.js');
    expect(src).toMatch(/ObjC\.bindFunction\('CGPreflightScreenCaptureAccess', \['bool', \[\]\]\)/);
    expect(src).toMatch(/execFile\('\/usr\/bin\/osascript', \['-l', 'JavaScript', '-e', SCRIPT\], \{ timeout: 4000 \}/);
  });

  it('a reopen is needed only when this process says off AND a new one says on', async () => {
    const yes = () => Promise.resolve(true), no = () => Promise.resolve(false), unknown = () => Promise.resolve(null);
    expect(await g.reopenNeeded({ platform: 'darwin', here: () => false, fresh: yes })).toBe(true);
    expect(await g.reopenNeeded({ platform: 'darwin', here: () => true, fresh: yes })).toBe(false);   // already live
    expect(await g.reopenNeeded({ platform: 'darwin', here: () => false, fresh: no })).toBe(false);
    expect(await g.reopenNeeded({ platform: 'darwin', here: () => false, fresh: unknown })).toBe(false);   // never restart on a guess
    expect(await g.reopenNeeded({ platform: 'win32', here: () => false, fresh: yes })).toBe(false);
  });

  it('main answers both questions over IPC', () => {
    const auth = read('ipc/auth.js');
    expect(auth).toMatch(/ipcMain\.handle\("permissions:screen-fresh"/);
    expect(auth).toMatch(/ipcMain\.handle\("permissions:screen-reopen-needed", async \(\) => \{\s*try \{ return await require\('\.\.\/lib\/screenGrant'\)\.reopenNeeded\(\); \} catch \{ return false; \}/);
  });
});

describe('the arrow and the highlight over System Settings', () => {
  const { highlightGeometry, LIST } = require(path.join(D, 'lib/permissionHighlight.js'));
  // A 780x620 Settings window at (300, 120); the helper (620x196) parked
  // just under it, centred, as permissionCoach _place does.
  const anchor = { x: 300, y: 120, w: 780, h: 620 };
  const coach = { x: 380, y: 752, width: 620, height: 196 };

  it('covers the window down to the helper, with the box where the list sits', () => {
    const g = highlightGeometry(anchor, coach);
    expect(g).toMatchObject({ x: 300, y: 120, w: 780, h: 752 - 2 - 120 });
    expect(g.box.x).toBe(Math.round(780 * LIST.leftFrac) + LIST.inset);   // right of the sidebar
    expect(g.box.y).toBe(LIST.top);
    expect(g.box.x + g.box.w).toBe(780 - LIST.inset);
    expect(g.box.y + g.box.h).toBeLessThanOrEqual(620 - LIST.bottomGap);
    expect(g.label).toBe('Drop QuickMind in this list');
  });

  it('the arrow runs straight up from the helper’s middle to the box', () => {
    const g = highlightGeometry(anchor, coach);
    expect(g.arrow.x1).toBe(g.arrow.x2);
    expect(g.arrow.x1).toBe(380 + 310 - 300);
    expect(g.arrow.y1).toBe(g.h - 6);
    expect(g.arrow.y2).toBe(g.box.y + g.box.h + 12);
  });

  it('draws nothing rather than something wrong: no room under the window, or a window too narrow', () => {
    expect(highlightGeometry(anchor, { ...coach, y: 420 })).toBe(null);   // the helper sits over the list
    expect(highlightGeometry({ ...anchor, w: 200 }, coach)).toBe(null);   // the box would be under 120px wide
    expect(highlightGeometry(null, coach)).toBe(null);
  });

  it('names the app the drag actually carries (a dev run grants its terminal)', () => {
    expect(highlightGeometry(anchor, coach, 'Visual Studio Code').label).toBe('Drop Visual Studio Code in this list');
  });

  it('can never catch a click or a drop, and is built like the helper’s own window', () => {
    const src = noComments(read('lib/permissionHighlight.js'));
    expect(src).toMatch(/created\.setIgnoreMouseEvents\(true\)/);
    for (const opt of ["frame: false", "transparent: true", "focusable: false", "show: false", "hasShadow: false", "type: 'panel'", "skipTaskbar: true"]) expect(src).toContain(opt);
    expect(src).toMatch(/process\.env\.QM_COACH_HIGHLIGHT === '0'/);
    // packaged with the app
    expect(JSON.parse(read('package.json')).build.files).toContain('permission-highlight.html');
  });

  it('the helper draws it once Settings is found and the bar is up, and takes it down with the bar or the grant', () => {
    const coachSrc = noComments(read('lib/permissionCoach.js'));
    const sync = coachSrc.slice(coachSrc.indexOf('function _syncHighlight()'), coachSrc.indexOf('function _hideHighlight()'));
    expect(sync).toMatch(/if \(!_anchor \|\| !_kind \|\| _granted \|\| !_win \|\| _win\.isDestroyed\(\) \|\| !_win\.isVisible\(\)\) return;/);
    expect(sync).toMatch(/showHighlight\(_anchor, _win\.getBounds\(\), _targetName\)/);
    // after the probe finds Settings, and inside reveal's fuse window
    expect(coachSrc).toMatch(/_probeAnchor\(\(\) => \{ try \{ if \(!w\.isDestroyed\(\) && _win === w\) \{ _place\(w\); _syncHighlight\(\); \} \} catch \{\} \}\);/);
    const reveal = coachSrc.slice(coachSrc.indexOf('const reveal = () => {'), coachSrc.indexOf('if (_freshWindow)'));
    expect(reveal.indexOf('_syncHighlight()')).toBeGreaterThan(reveal.indexOf("_armFuse(`${_kind}: settling after show`)"));
    // gone with the bar, on the grant, and on a new flow
    const hide = coachSrc.slice(coachSrc.indexOf('function hidePermissionCoach()'), coachSrc.indexOf('function _syncHighlight()'));
    expect(hide).toMatch(/_hideHighlight\(\);/);
    expect(coachSrc).toMatch(/_granted = !!granted;\s*if \(_granted\) _hideHighlight\(\);/);
    expect(coachSrc).toMatch(/_anchorTries = 0;\s*_hideHighlight\(\);/);
  });

  it('the page draws the box, the label and the arrow from the query', () => {
    const html = read('permission-highlight.html');
    const body = html.slice(html.indexOf('<body>') + 6, html.indexOf('<script>'));
    const js = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
    const g = highlightGeometry(anchor, coach);
    const page = { w: g.w, h: g.h, box: g.box, arrow: g.arrow, label: g.label };
    window.history.replaceState({}, '', `/permission-highlight.html?g=${encodeURIComponent(JSON.stringify(page))}`);
    document.body.innerHTML = body;
    document.body.className = '';
    new Function(js)();
    const box = document.getElementById('box');
    expect(box.style.left).toBe(`${g.box.x}px`);
    expect(box.style.width).toBe(`${g.box.w}px`);
    expect(document.getElementById('label').textContent).toBe('Drop QuickMind in this list');
    expect(document.getElementById('head').getAttribute('d')).toBe(`M${g.arrow.x2 - 12} ${g.arrow.y2 + 14} L${g.arrow.x2} ${g.arrow.y2} L${g.arrow.x2 + 12} ${g.arrow.y2 + 14}`);
    expect(document.body.classList.contains('on')).toBe(true);
  });
});

describe('Full Disk Access: asked when a question about your texts needs it', () => {
  it('the explainer names it, opens its pane, and the drag helper follows', () => {
    const guard = read('lib/permissionGuard.js');
    // One grant, two stores: Messages' chat.db and WhatsApp's (ADR 0034).
    expect(guard).toMatch(/fullDisk: \{\s*pane: 'Privacy_AllFiles',\s*message: 'Let QuickMind read Messages and WhatsApp',/);
    // _showExplainer opens the pane and shows the coach for the same kind
    expect(guard).toMatch(/require\('\.\/permissionCoach'\)\.showPermissionCoach\(kind\)/);
  });

  it('only on a refused read of the Messages history, never when there is none', () => {
    const cap = read('lib/macCapture.js');
    const fn = cap.slice(cap.indexOf('async function _extractMessagesDbMac('), cap.indexOf('const sql = `SELECT m.text'));
    expect(fn).toMatch(/if \(!fs\.existsSync\(src\)\) \{ console\.log\('\[QM messagesDb\] chat\.db not found'\); return null; \}/);
    expect(fn).toMatch(/if \(e && \(e\.code === 'EPERM' \|\| e\.code === 'EACCES'\)\) \{\s*try \{ require\('\.\/permissionGuard'\)\.explain\('fullDisk'\); \}/);
  });

  it('is no longer asked in setup', () => {
    const ob = read('onboarding.js');
    const screen = ob.slice(ob.indexOf('function PermissionsScreen()'), ob.indexOf('/* ═════════════════════════ ABOUT YOU'));
    expect(screen).not.toMatch(/requestFullDiskAccess|requestSpeechPermission|getDisplayMedia/);
  });
});

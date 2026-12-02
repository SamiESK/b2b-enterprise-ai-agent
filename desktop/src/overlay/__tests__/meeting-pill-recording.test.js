import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const FLOAT = read('floating-btn.js');
const CSS = read('css/collapsed-pill.css');
const HTML = read('mini-strip.html');


describe('the recording state reaches the pill', () => {
  it('is stamped on the pill itself, not just the floating indicator', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _mpSetState'));
    expect(fn.slice(0, 600)).toMatch(/pill\.classList\.toggle\('mtg-rec'/);
  });

  it('covers the seconds before recording is confirmed', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _mpSetState'));
    expect(fn.slice(0, 600)).toMatch(/s === 'recording' \|\| s === 'starting'/);
  });

  it('cannot throw if the pill element is missing', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _mpSetState'));
    expect(fn.slice(0, 600)).toMatch(/try \{ pill\.classList\.toggle\('mtg-rec'[\s\S]*?\} catch \{\}/);
  });
});

describe('the floating meeting pill waits to be asked', () => {
  const want = FLOAT.slice(FLOAT.indexOf('function _mpWantsShow'), FLOAT.indexOf('function _mpSyncVisibility'));

  it('shows the hour-long state only while the pill is open', () => {
    expect(want).toMatch(/!pill\.classList\.contains\('collapsed'\)\) return true/);
    expect(want).toMatch(/return pillHovered/);
  });

  it('applies both guards to every state, not just recording', () => {
    expect(want).not.toMatch(/if \(s !== 'recording'\) return true/);
    const guard = want.indexOf('_notifyOwnsSurface()');
    const early = want.indexOf('return true');
    expect(guard).toBeGreaterThan(-1);
    expect(early, 'no state may return true before the guards').toBeGreaterThan(guard);
  });

  it('yields to a toast whatever the meeting is doing', () => {
    expect(want).toMatch(/if \(_notifyOwnsSurface\(\)\) return false/);
  });

  it('still hides when there is no meeting', () => {
    expect(want).toMatch(/if \(s === 'hidden'\) return false/);
  });

  it('is re-applied on hover, in both directions', () => {
    const expand = FLOAT.slice(FLOAT.indexOf('function expandPill'), FLOAT.indexOf('function collapsePill'));
    expect(expand).toMatch(/_mpSyncVisibility\(\)/);
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    expect(collapse.slice(0, 1600)).toMatch(/_mpSyncVisibility\(\)/);
  });

  it('hides on collapse only once the pill is actually collapsed', () => {
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    const body = collapse.slice(0, 1600);
    const addClass = body.indexOf("pill.classList.add('collapsed')");
    const sync = body.indexOf('_mpSyncVisibility()', addClass);
    expect(addClass, 'the collapse branch is still here').toBeGreaterThan(-1);
    expect(sync, 'sync must follow the class, not precede it').toBeGreaterThan(addClass);
    expect(body.slice(0, addClass)).not.toMatch(/pillHovered = false;\s*\n\s*window\.__qmPillHovered = false;\s*\n\s*_mpSyncVisibility/);
  });

  it('keeps the timer running while it is out of sight', () => {
    const rec = FLOAT.slice(FLOAT.indexOf('async function _mpShowRecording'));
    expect(rec.slice(0, 700)).toMatch(/_mpStartTimer\(elapsedMs\)/);
  });

  it('reveals on hover only once the pill is actually open', () => {
    const expand = FLOAT.slice(FLOAT.indexOf('function expandPill'), FLOAT.indexOf('function collapsePill'));
    const rm = expand.indexOf("pill.classList.remove('collapsed')");
    const sync = expand.indexOf('_mpSyncVisibility()');
    expect(rm).toBeGreaterThan(-1);
    expect(sync, 'sync must follow the class coming off, not precede it').toBeGreaterThan(rm);
  });
});

describe('the meeting pill leaves cleanly', () => {
  const base = CSS.slice(CSS.indexOf('.meeting-pill {'), CSS.indexOf('.meeting-pill.show'));
  const show = CSS.slice(CSS.indexOf('.meeting-pill.show'), CSS.indexOf('@keyframes mp-rise'));

  it('fades out fast enough to beat the collapse', () => {
    const m = base.match(/transition:\s*opacity\s*([\d.]+)s/);
    expect(m, 'the resting rule still owns the exit').toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(0.15);
  });

  it('does not travel on the way out', () => {
    expect(base).toMatch(/transform:\s*translateX\(-50%\);/);
    expect(base).not.toMatch(/transition:[^;]*transform/);
  });

  it('keeps the rise, as an entry animation with no reverse', () => {
    expect(show).toMatch(/animation:\s*mp-rise/);
    expect(CSS).toMatch(/@keyframes mp-rise \{[\s\S]*?translateY\(8px\)[\s\S]*?translateY\(0\)/);
  });

  it('does not overshoot on the way out', () => {
    expect(base).not.toMatch(/--ease-back/);
  });

  it('honours a request for less motion', () => {
    expect(CSS).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\n?\s*\.meeting-pill\.show \{ animation: none; \}/);
  });
});

describe('the meeting pill is not clipped by the pill', () => {
  const ancestors = (() => {
    const j2 = HTML.indexOf('<div class="meeting-pill"');
    const stack = [];
    const re = /<(\w+)([^>]*?)(\/?)>|<\/(\w+)>/g;
    const head = HTML.slice(0, j2);
    const VOID = new Set(['meta', 'link', 'br', 'img', 'input', 'hr', 'source',
      'path', 'line', 'circle', 'rect', 'polyline', 'use', 'stop']);
    let m;
    while ((m = re.exec(head))) {
      if (m[1]) { if (!m[3] && !VOID.has(m[1])) stack.push(m[2] || ''); }
      else stack.pop();
    }
    return stack;
  })();

  it('is not inside #pill, which would clip it away entirely', () => {
    expect(ancestors.some((a) => a.includes('id="pill"')),
      '#pill is overflow:hidden and this sits outside its box').toBe(false);
  });

  it('is not inside the strip layer either', () => {
    expect(ancestors.some((a) => a.includes('id="strip"'))).toBe(false);
  });

  it('hangs off .pill-wrap, so bottom:100% means the pill', () => {
    expect(ancestors[ancestors.length - 1]).toContain('pill-wrap');
    expect(CSS).toMatch(/\.pill-wrap \{ position: relative/);
    expect(CSS).toMatch(/\.meeting-pill \{[\s\S]*?bottom: calc\(100% \+ 9px\)/);
  });
});

describe('the recording does not repaint the sliver', () => {
  it('has no tint element or rule left behind', () => {
    expect(HTML).not.toContain('mtg-live');
    expect(CSS).not.toContain('mtg-live');
    expect(CSS).not.toContain('mtg-breathe');
  });

  it('still marks the pill so the taken-away buttons can dim', () => {
    expect(FLOAT).toMatch(/pill\.classList\.toggle\('mtg-rec'/);
    expect(CSS).toContain('.pill.mtg-rec .btn-mic');
  });
});

describe('the two buttons the meeting has taken away', () => {
  it('read as unavailable', () => {
    const rule = CSS.slice(CSS.indexOf('.pill.mtg-rec .btn-mic,'));
    expect(rule.slice(0, 300)).toMatch(/opacity: 0\.26/);
    expect(rule.slice(0, 300)).toMatch(/cursor: not-allowed/);
  });

  it('lose the colour that made them look live', () => {
    const rule = CSS.slice(CSS.indexOf('.pill.mtg-rec .btn-mic,'));
    expect(rule.slice(0, 300)).toMatch(/filter: saturate\(0\.15\)/);
  });

  it('stop springing under the cursor', () => {
    expect(CSS).toMatch(/\.pill\.mtg-rec \.btn-mic:hover,\s*\n\.pill\.mtg-rec \.btn-ai:hover \{ transform: none; \}/);
  });

  it('still explain themselves when pressed', () => {
    expect(FLOAT).toMatch(/if \(_meetingRecording\) \{ showDictToast\('Meeting is using the mic', 2600, \{ tier: 'informational'/);
  });

  it('leave the centre app icon alone', () => {
    expect(CSS).not.toMatch(/\.pill\.mtg-rec \.app-icon-wrap/);
  });
});

describe('the hotkey badge always has a hide pending', () => {
  it('re-arms the timer it cancels', () => {
    const mm = FLOAT.slice(FLOAT.indexOf("document.addEventListener('mousemove'"));
    const body = mm.slice(0, mm.indexOf('const overMeeting'));
    expect(body).toMatch(/cancelBadgeHide\(\);\s*\n\s*scheduleBadgeHide\(\);/);
  });

  it('keeps the reason it cancels in the first place', () => {
    const mm = FLOAT.slice(FLOAT.indexOf("document.addEventListener('mousemove'"));
    expect(mm.slice(0, mm.indexOf('const overMeeting'))).toMatch(/pillHovered && badgeHideTimer && e\.clientY < window\.innerHeight - 36/);
  });

  it('drops the handle when it hides, so a stale one cannot read as pending', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function hideBadges()'));
    expect(fn.slice(0, 400)).toMatch(/clearTimeout\(badgeHideTimer\); badgeHideTimer = null;/);
  });

  it('never stacks two hides', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function scheduleBadgeHide'));
    expect(fn.slice(0, 300)).toMatch(/if \(badgeHideTimer\) clearTimeout\(badgeHideTimer\);/);
  });
});

describe('a badge cannot outlive the thing it belongs to', () => {
  it('is allowed only while the pill is hovered, idle, and untoasted', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _badgesAllowed'), FLOAT.indexOf('function _syncBadges'));
    expect(fn).toMatch(/pillHovered/);
    expect(fn).toMatch(/cur === S\.IDLE/);
    expect(fn).toMatch(/!_notifyOwnsSurface\(\)/);
  });

  it('checks that before showing, not only after', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(fn.slice(0, 400)).toMatch(/if \(!_badgesAllowed\(\)\) return;/);
  });

  it('re-checks it on a state change', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function setState(state, opts'));
    expect(fn.slice(0, 500)).toMatch(/_syncBadges\(\)/);
  });

  it('re-checks it when hover opens and when a toast hands the surface back', () => {
    const expand = FLOAT.slice(FLOAT.indexOf('function expandPill'), FLOAT.indexOf('function collapsePill'));
    expect(expand).toMatch(/_syncBadges\(\)/);
    const repaint = FLOAT.slice(FLOAT.indexOf('window._qm_repaintPillRegion'));
    expect(repaint.slice(0, 900)).toMatch(/_syncBadges\(\)/);
  });

  it('still hides outright when the pill collapses', () => {
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    const body = collapse.slice(0, 1200);
    const unhover = body.indexOf('pillHovered = false;');
    expect(unhover).toBeGreaterThan(-1);
    expect(body.indexOf('hideBadges()', unhover)).toBeGreaterThan(unhover);
  });

  it('has a ceiling, so an unforeseen path still self-heals', () => {
    expect(FLOAT).toMatch(/const BADGE_MAX_MS = (\d+);/);
    const ms = Number(FLOAT.match(/const BADGE_MAX_MS = (\d+);/)[1]);
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(ms).toBeLessThanOrEqual(8000);
    const show = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(show.slice(0, 700)).toMatch(/badgeMaxTimer = setTimeout\(hideBadges, BADGE_MAX_MS\)/);
  });

  it('arms the ceiling fresh on every show', () => {
    const show = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(show.slice(0, 700)).toMatch(/if \(badgeMaxTimer\) clearTimeout\(badgeMaxTimer\);/);
  });

  it('clears both timers when it hides', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function hideBadges'));
    const body = fn.slice(0, 500);
    expect(body).toMatch(/clearTimeout\(badgeHideTimer\); badgeHideTimer = null;/);
    expect(body).toMatch(/clearTimeout\(badgeMaxTimer\);\s+badgeMaxTimer\s+= null;/);
  });

  it('shows exactly one badge at a time, structurally', () => {
    const show = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(show.slice(0, 900)).toMatch(/for \(const \[k, el\] of Object\.entries\(BADGES\)\)/);
    expect(show.slice(0, 900)).toMatch(/classList\.toggle\('visible', k === which\)/);
  });

  it('hides every badge in the registry, not a named pair', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function hideBadges'));
    expect(fn.slice(0, 600)).toMatch(/for \(const el of Object\.values\(BADGES\)\)/);
  });
});

describe('the app icon has a badge like its neighbours', () => {
  it('exists in the markup, centred between the other two', () => {
    expect(HTML).toMatch(/id="hotkeyBadgeApp"/);
    expect(HTML).toMatch(/class="hotkey-badge badge-center"/);
  });

  it('no longer carries a competing native tooltip', () => {
    expect(HTML).not.toMatch(/id="appIconWrap"[^>]*title=/);
  });

  it('is in the registry, so hovering it swaps rather than stacks', () => {
    expect(FLOAT).toMatch(/const BADGES = \{ dict: badgeDict, cmd: badgeCmd, app: badgeApp \}/);
    expect(FLOAT).toMatch(/_appIconBtn\.addEventListener\('mouseenter', \(\) => _requestBadge\('app'\)\)/);
    expect(FLOAT).toMatch(/_appIconBtn\.addEventListener\('mouseleave', _leaveControl\)/);
  });

  it('keeps the badge alive while the cursor is on the badge itself', () => {
    expect(FLOAT).toMatch(/badgeApp\.addEventListener\('mouseenter', cancelBadgeHide\)/);
    expect(FLOAT).toMatch(/badgeApp\.addEventListener\('mouseleave', scheduleBadgeHide\)/);
  });

  it('names what the button does, with the hotkey that does the same', () => {
    expect(FLOAT).toMatch(/badge-text">Open QuickMind<\/span>/);
    expect(FLOAT).toMatch(/function setHotkeyBadges\(dictShortcut, cmdShortcut, stripShortcut\)/);
    expect(FLOAT).toMatch(/stripShortcut \? renderShortcutKeys\(stripShortcut\) : ''/);
  });

  it('degrades if the strip bridge is unavailable', () => {
    expect(FLOAT).toMatch(/window\.stripAPI\?\.getStripSettings\?\.\(\)/);
    const init = FLOAT.slice(FLOAT.indexOf("let _stripHotkey = '';"));
    expect(init.slice(0, 300)).toMatch(/catch \{\}/);
  });

  it('stays centred at the top anchor, where the badge rules are restated', () => {
    const css = CSS.slice(CSS.indexOf('body.qm-anch-v-top .hotkey-badge'));
    expect(css.slice(0, 700)).toMatch(/body\.qm-anch-v-top \.badge-center\s+\{ transform: translateX\(-50%\) translateY\(-6px\); \}/);
    expect(css.slice(0, 700)).toMatch(/body\.qm-anch-v-top \.badge-center\.visible \{ transform: translateX\(-50%\) translateY\(0\); \}/);
    expect(CSS.indexOf('.badge-center.visible')).toBeGreaterThan(CSS.indexOf('.hotkey-badge.visible'));
  });
});

describe('the meeting pill does not offer a second View Note', () => {
  it('has no done state left in the markup', () => {
    expect(HTML).not.toMatch(/mp-text-done|mp-check/);
    expect(HTML).not.toMatch(/View Note<\/span>\s*<\/div>/);
  });

  it('has no done state left in the CSS', () => {
    const rules = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).not.toMatch(/\.meeting-pill\.done/);
    expect(rules).not.toMatch(/\.mp-check/);
  });

  it('hides the pill when the meeting finishes', () => {
    const h = FLOAT.slice(FLOAT.indexOf('floatAPI.onMeetingFinished('));
    expect(h.slice(0, 200)).toMatch(/_mpHide\(\)/);
    expect(h.slice(0, 200)).not.toMatch(/_mpShowDone/);
  });

  it('cannot enter a done state at all', () => {
    expect(FLOAT).not.toMatch(/_mpShowDone|_mpDoneTimeout|_mpLastMeetingId/);
    expect(FLOAT).not.toMatch(/classList\.add\('done'\)/);
  });

  it('keeps the states that still earn their place', () => {
    expect(FLOAT).toMatch(/classList\.add\('starting'\)/);
    expect(FLOAT).toMatch(/classList\.add\('processing'\)/);
  });

  it('leaves the notification holding the View action', () => {
    const notify = read('lib/meetingNotify.js');
    expect(notify).toMatch(/label: 'View'/);
    expect(notify).toMatch(/Meeting notes saved/);
  });
});

describe('the notification card fits its text when it wraps', () => {
  const NOTIFY = read('lib/pillNotify.js');
  const fn = NOTIFY.slice(NOTIFY.indexOf('function measureCard'));
  const body = fn.slice(0, fn.indexOf('\n  }'));

  it('re-measures after wrapping instead of assuming the cap', () => {
    const wrap = body.indexOf("card.classList.add('qn-wrap')");
    const remeasure = body.indexOf("card.style.width = 'max-content'", wrap);
    expect(wrap).toBeGreaterThan(-1);
    expect(remeasure, 'must ask for max-content AGAIN, in column direction').toBeGreaterThan(wrap);
  });

  it('takes the widest line, not the cap', () => {
    expect(body).toMatch(/w = Math\.min\(capW, r2\.width\)/);
  });

  it('still clamps a genuinely over-long line to the cap', () => {
    expect(body).toMatch(/card\.style\.maxWidth = capW \+ 'px'/);
  });

  it('keeps a floor under both numbers when there is no layout', () => {
    expect(body).toMatch(/if \(!\(w > 0\)\) w = capW/);
    expect(body).toMatch(/if \(!\(h > 0\)\) h = item\.sub \? 78 : 64/);
  });
});

describe('a same-key repeat redraws instead of blanking', () => {
  const NOTIFY = read('lib/pillNotify.js');
  const upd = NOTIFY.slice(NOTIFY.indexOf("case 'update':"), NOTIFY.indexOf("case 'done':"));

  it('puts the reveal class back after repainting', () => {
    const paint = upd.indexOf('paintCard(o.item)');
    const reveal = upd.indexOf("card.classList.add('in')");
    expect(paint).toBeGreaterThan(-1);
    expect(reveal, '`paintCard` wipes className — `.in` has to come back after it')
      .toBeGreaterThan(paint);
  });

  it('re-sizes the shell for the new text', () => {
    expect(upd).toMatch(/sizeShell\(o\.item, \{ swap: true \}\)/);
  });
});

describe('the blocked-mic notice is throttled', () => {
  const SHORT = read('lib/shortcuts.js');

  it('has a cooldown longer than the card it raises', () => {
    const m = SHORT.match(/const MIC_BLOCKED_COOLDOWN_MS = (\d+)/);
    expect(m, 'the cooldown constant is gone').toBeTruthy();
    expect(Number(m[1])).toBeGreaterThan(2600);
  });

  it('returns without notifying inside the window', () => {
    const fn = SHORT.slice(SHORT.indexOf('function _announceMicBlocked'));
    expect(fn.slice(0, 400)).toMatch(/if \(t - _micBlockedAt < MIC_BLOCKED_COOLDOWN_MS\) return/);
  });

  it('never throttles the refusal, only the sentence', () => {
    const fn = SHORT.slice(SHORT.indexOf('function isAnyPillRecording'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toMatch(/_announceMicBlocked\(\);[\s\S]*return true;/);
  });
});

describe('the meeting pill yields to a notification', () => {
  const want = FLOAT.slice(FLOAT.indexOf('function _mpWantsShow'), FLOAT.indexOf('function _mpSyncVisibility'));

  it('hides while a toast owns the surface', () => {
    expect(want).toMatch(/if \(_notifyOwnsSurface\(\)\) return false/);
  });

  it('re-asks when the surface is returned', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('window._qm_repaintPillRegion'));
    expect(fn.slice(0, 900)).toMatch(/_mpSyncVisibility\(\)/);
  });
});

describe('the app has one surface at every window size', () => {
  const TOK = read('css/overlay/01-tokens.css');
  const LAY = read('css/overlay/02-layout.css');

  it('transmits little enough that a wallpaper cannot wash it', () => {
    const raw = TOK.match(/\[data-platform=darwin\][\s\S]*?--bg-base:\s*rgba\(\d+,\d+,\d+,([\d.]+|var\(--bg-alpha\))\)/);
    expect(raw, 'the darwin --bg-base is gone or renamed').toBeTruthy();
    const m = raw.slice();
    if (m[1] === 'var(--bg-alpha)') {
      const a = TOK.match(/\[data-platform=darwin\][\s\S]*?--bg-alpha:\s*([\d.]+)/);
      expect(a, 'darwin --bg-alpha declared').toBeTruthy();
      m[1] = a[1];
    }
    expect(Number(m[1]), 'the darwin override is what paints on a Mac')
      .toBeGreaterThanOrEqual(0.80);
  });

  it('does not pretend a CSS filter can touch the vibrancy', () => {
    const rule = TOK.slice(TOK.indexOf('[data-platform=darwin] .app {'));
    expect(rule.slice(0, 1400)).toMatch(/backdrop-filter: none/);
    expect(rule.slice(0, 1400)).not.toMatch(/backdrop-filter: saturate/);
    expect(rule.slice(0, 1400)).toMatch(/backdrop root/);
  });

  it('still reads as glass — the blur is untouched', () => {
    expect(LAY).toMatch(/backdrop-filter:blur\(80px\)/);
  });

  it('drains the backdrop it samples rather than boosting it', () => {
    const decls = LAY.split('\n').filter((l) => /^\s*-?w?e?b?k?i?t?-?backdrop-filter/.test(l));
    expect(decls.length).toBe(2);
    for (const d of decls) expect(d).not.toMatch(/saturate\(1[0-9][0-9]%\)/);
  });

  it('has no size-conditional surface left anywhere', () => {
    expect(LAY, 'the conditional surface is the thing being removed').not.toMatch(/body\.qm-maximized \.app\s*\{/);
    expect(read('src/overlay/views.js')).not.toMatch(/classList\.toggle\('qm-maximized'/);
    expect(read('preload.js')).not.toMatch(/onWindowMaximized/);
    const wm = read('lib/windowManager.js');
    expect(wm).not.toMatch(/const _macGlassForSize/);
    expect(wm, 'no vibrancy switching by size').not.toMatch(/setVibrancy\(null\)[\s\S]{0,200}setBackgroundColor\('#0e0e12'\)/);
  });
});

describe('the sliver edge never paints at window size', () => {
  const CSS2 = read('css/collapsed-pill.css');

  it('is suppressed while the surface stands in for the window', () => {
    expect(CSS2).toMatch(
      /body\.qm-glass:not\(\.qm-expanded\):not\(\.qm-morphing\) \.surface\.is-bar > \.bar-edge/
    );
  });

  it('arrives on a short ease rather than instantly or late', () => {
    const start = CSS2.indexOf('.bar-edge {');
    const rule = CSS2.slice(start, CSS2.indexOf('\n}', start) + 2);
    expect(rule).toMatch(/transition: opacity 0\.26s cubic-bezier\(0\.4, 0, 0\.2, 1\);/);
    expect(rule).not.toMatch(/transition: none/);
  });

  it('fades in and glows on a collapse instead of appearing at once', () => {
    const SM = read('css/surface-morph.css');
    expect(SM, 'the rule that defeated the transition').toMatch(/body\.qm-nosnap #collapsedView \* \{ transition: none !important; \}/);
    const at = CSS2.indexOf('body.qm-glass:not(.qm-expanded):not(.qm-morphing) .surface.is-bar > .bar-edge {');
    const rest = CSS2.slice(at, CSS2.indexOf('\n}', at) + 2);
    expect(rest).toMatch(/animation: qm-bar-edge-in 0\.9s cubic-bezier\(0\.4, 0, 0\.2, 1\) both;/);
    expect(rest).not.toMatch(/animation:[^;]*\ds[^;]*\d+(\.\d+)?m?s/);
    const kf = CSS2.slice(CSS2.indexOf('@keyframes qm-bar-edge-in'), CSS2.indexOf('@media (prefers-reduced-motion: reduce) {\n  body.qm-glass:not(.qm-expanded)'));
    expect(kf).toMatch(/0% \{\s*opacity: 0;/);
    expect(kf).toMatch(/100% \{\s*opacity: var\(--qm-css-edge, 1\);\s*box-shadow:\s*inset 0 0 0 1px rgba\(255, 255, 255, 0\.40\),\s*inset 0 0 7px rgba\(255, 255, 255, 0\.15\);/);
    const base = CSS2.slice(CSS2.indexOf('.bar-edge {'), CSS2.indexOf('\n}', CSS2.indexOf('.bar-edge {')));
    expect(base).toMatch(/inset 0 0 0 1px rgba\(255, 255, 255, 0\.40\),\s*inset 0 0 7px rgba\(255, 255, 255, 0\.15\);/);
    expect(CSS2).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*body\.qm-glass:not\(\.qm-expanded\):not\(\.qm-morphing\) \.surface\.is-bar > \.bar-edge \{ animation: none; \}/);
  });

  it('carries no delay, which is what let the ghost appear mid-morph', () => {
    const rule = CSS2.slice(CSS2.indexOf('.bar-edge {'), CSS2.indexOf('body.qm-glass:not(.qm-expanded):not(.qm-morphing) .surface.is-bar > .bar-edge'));
    expect(rule).not.toMatch(/transition: opacity[^;]*\d+ms\s*\)?\s*0\.\d+s/);
    expect(rule).not.toMatch(/var\(--ease\)\s+0\.\d+s/);
  });
});


describe('the app glass carries luminance, not hue', () => {
  const L = read('css/overlay/02-layout.css');
  const rule = L.slice(L.indexOf('.app{'), L.indexOf('body.qm-maximized'));

  it('no longer boosts the backdrop it samples', () => {
    const decls = rule.split('\n').filter((l) => /^\s*-?w?e?b?k?i?t?-?backdrop-filter/.test(l));
    expect(decls.length).toBe(2);
    for (const d of decls) expect(d).not.toMatch(/saturate\(1[0-9][0-9]%\)/);
  });

  it('drains it instead, and leaves the blur alone', () => {
    expect(rule).toMatch(/backdrop-filter:blur\(80px\) saturate\(45%\)/);
    expect(rule).toMatch(/-webkit-backdrop-filter:blur\(80px\) saturate\(45%\)/);
  });

  it('is the whole fix, with no conditional surface behind it', () => {
    expect(L).not.toMatch(/body\.qm-maximized \.app\s*\{/);
  });
});

describe('rapid notifications cannot starve the reveal', () => {
  const N = read('lib/pillNotify.js');
  const swap = N.slice(N.indexOf("card.classList.remove('in');\n    revealTimer"));

  it('a waiting swap keeps its clock and only changes its payload', () => {
    expect(swap.slice(0, 1600)).toMatch(/swapPending = item;/);
    expect(swap.slice(0, 1600)).toMatch(/if \(swapTimer\) \{[^}]*return; \}/);
  });

  it('and the timer paints the newest item, not the one it was armed for', () => {
    expect(swap.slice(0, 2200)).toMatch(/const item = swapPending;/);
  });

  it('does not re-arm the fade-out clock per swap', () => {
    const head = swap.slice(0, swap.indexOf('swapTimer = setTimeout'));
    expect(head, 'clearing here restarts the fade and cancels the repaint')
      .not.toMatch(/swapTimer = _clearTimer\(swapTimer\)/);
  });

  describe('the blank-card guard', () => {
    const g = N.slice(N.indexOf('function _armBlankGuard'));

    it('reveals a card that is still classless when it should not be', () => {
      expect(g.slice(0, 700)).toMatch(/if \(card\.classList\.contains\('in'\)\) return;/);
      expect(g.slice(0, 700)).toMatch(/card\.classList\.add\('in'\)/);
    });

    it('says so, so a fix at source is still findable', () => {
      expect(g.slice(0, 700)).toMatch(/console\.warn\('\[qn\] card was on screen with no text/);
    });

    it('waits longer than any legitimate reveal', () => {
      expect(g.slice(0, 700)).toMatch(/TIMING\.swellMs \+ TIMING\.fadeOutMs \+ \d+/);
    });

    it('is torn down with the toast, not left armed at the next one', () => {
      const close = N.slice(N.indexOf('function closeToast'));
      expect(close.slice(0, 700)).toMatch(/swapPending = null;/);
      expect(close.slice(0, 700)).toMatch(/blankGuard = _clearTimer\(blankGuard\)/);
    });
  });
});


describe('the pill badges wait before appearing', () => {
  it('rest ~0.7s on EVERY control, including when moving over from a neighbour', () => {
    expect(FLOAT).toMatch(/const BADGE_SHOW_DELAY_MS = 700;/);
    const req = FLOAT.slice(FLOAT.indexOf('function _requestBadge(which)'), FLOAT.indexOf('function _requestBadge(which)') + 600);
    expect(req).not.toMatch(/if \(showing\) \{ _showBadge\(which\); return; \}/);
    expect(req).toMatch(/hideBadges\(\);\s*badgeShowTimer = setTimeout\(\(\) => \{ badgeShowTimer = null; _showBadge\(which\); \}, BADGE_SHOW_DELAY_MS\)/);
    expect(req).toMatch(/if \(BADGES\[which\] && BADGES\[which\]\.classList\.contains\('visible'\)\) \{ cancelBadgeHide\(\); return; \}/);
  });

  it('leaving a control before the delay cancels it, and every control goes through it', () => {
    expect(FLOAT).toMatch(/function _leaveControl\(\) \{\s*_cancelBadgeShow\(\);\s*scheduleBadgeHide\(\);/);
    for (const [el, k] of [['btnDictation', 'dict'], ['btnCommand', 'cmd'], ['_appIconBtn', 'app']]) {
      expect(FLOAT).toMatch(new RegExp(`${el.replace('$', '\\$')}\\.addEventListener\\('mouseenter', \\(\\) => (\\{ if \\(pill\\.classList\\.contains\\('mtg-controls'\\)\\) return; )?_requestBadge\\('${k}'\\)`));
      expect(FLOAT).toContain(`${el}.addEventListener('mouseleave', _leaveControl);`);
    }
    const hide = FLOAT.slice(FLOAT.indexOf('function hideBadges()'), FLOAT.indexOf('function hideBadges()') + 500);
    expect(hide).toMatch(/_cancelBadgeShow\(\);/);
  });

  it('during a meeting Stop badges with the time, the waveform has none, and no native title', () => {
    expect(FLOAT).not.toMatch(/Meeting audio/);
    expect(FLOAT).toMatch(/Stop recording\$\{time \? ` · \$\{time\}` : ''\}/);
    expect(FLOAT).not.toMatch(/btnCommand\.title = /);
  });
});

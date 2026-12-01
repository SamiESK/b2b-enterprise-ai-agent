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

/**
 * THE PILL WHILE A MEETING RECORDS.
 *
 * Two problems, one design.
 *
 * The mic and command buttons are REFUSED while a meeting holds the microphone
 * — floating-btn.js answers a press with the ambient "Mic disabled during
 * meeting recording" tint — and they looked exactly as pressable as they do
 * when they work. Only the centre app icon is live.
 *
 * And the floating 92x26 meeting pill sat above the capsule for the entire
 * meeting: an hour-long fixture in the corner of the screen reporting an
 * elapsed time nobody was reading. It is hover-gated now, which moves the
 * burden onto the resting sliver — hence the tint below, without which a live
 * recording would have no representation at all.
 *
 * Source assertions: this path needs a live Electron window, a real cursor and
 * a running recorder (see CLAUDE.md on this file's neighbours).
 */

describe('the recording state reaches the pill', () => {
  it('is stamped on the pill itself, not just the floating indicator', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function _mpSetState'));
    expect(fn.slice(0, 600)).toMatch(/pill\.classList\.toggle\('mtg-rec'/);
  });

  // `starting` counts: the mic is already taken by then, so the flanks must not
  // look live during the seconds before the recorder answers.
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

  // Reads the pill's OWN `collapsed` class rather than trusting `pillHovered`
  // — that flag has several early returns and a delayed collapse behind it, and
  // was wrong often enough that the timer simply never appeared.
  it('shows the hour-long state only while the pill is open', () => {
    expect(want).toMatch(/!pill\.classList\.contains\('collapsed'\)\) return true/);
    expect(want).toMatch(/return pillHovered/);
  });

  /**
   * THE ANNEX RULE. This pill is positioned 9px above the capsule and sized to
   * match it, so the only question that matters is whether there IS a capsule
   * to hang off. When there isn't, a 92px pill renders over an 11px sliver with
   * half of it past the window edge — the "shows halfway" artefact, which does
   * not care which state produced it.
   *
   * Both guards used to be reachable only from `recording`: an early
   * `if (s !== 'recording') return true` sent `starting` and `processing`
   * straight past them, and they floated over the resting sliver on exactly
   * that geometry.
   */
  it('applies both guards to every state, not just recording', () => {
    expect(want).not.toMatch(/if \(s !== 'recording'\) return true/);
    // `hidden` is the only state allowed to answer before the guards run.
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

  // Hover is now half the answer, so a hover change has to re-apply it — a
  // state-change-only sync would leave the timer stuck hidden for a meeting
  // that started before the cursor arrived.
  it('is re-applied on hover, in both directions', () => {
    const expand = FLOAT.slice(FLOAT.indexOf('function expandPill'), FLOAT.indexOf('function collapsePill'));
    expect(expand).toMatch(/_mpSyncVisibility\(\)/);
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    expect(collapse.slice(0, 1600)).toMatch(/_mpSyncVisibility\(\)/);
  });

  /**
   * AFTER THE CLASS, NEVER BEFORE. `_mpWantsShow` asks the pill whether it is
   * open, so syncing while `collapsed` was still absent answered "open" and
   * left the meeting pill on screen for the whole collapse — a 92px capsule
   * centred on a 7px sliver, half of it past the window edge. Reported as
   * "when it collapses, it shows a bit and looks broken".
   */
  it('hides on collapse only once the pill is actually collapsed', () => {
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    const body = collapse.slice(0, 1600);
    const addClass = body.indexOf("pill.classList.add('collapsed')");
    const sync = body.indexOf('_mpSyncVisibility()', addClass);
    expect(addClass, 'the collapse branch is still here').toBeGreaterThan(-1);
    expect(sync, 'sync must follow the class, not precede it').toBeGreaterThan(addClass);
    // …and nothing syncs before it in that branch, which is what used to leave
    // the answer stale.
    expect(body.slice(0, addClass)).not.toMatch(/pillHovered = false;\s*\n\s*window\.__qmPillHovered = false;\s*\n\s*_mpSyncVisibility/);
  });

  // The reveal must not be a lie: the interval keeps running while hidden so
  // the elapsed time is correct the instant it appears.
  it('keeps the timer running while it is out of sight', () => {
    const rec = FLOAT.slice(FLOAT.indexOf('async function _mpShowRecording'));
    expect(rec.slice(0, 700)).toMatch(/_mpStartTimer\(elapsedMs\)/);
  });

  /**
   * ON THE WAY IN, TOO. `_mpWantsShow` reads the pill's `collapsed` class, so
   * syncing before that class comes off answers "still a sliver". It answered
   * correctly by accident — the fall-through returns `pillHovered`, which was
   * already true — but it raised the timer while the surface was STILL the
   * 52x11 bar, so it appeared over a sliver with nothing under it and the
   * capsule grew into place afterwards.
   */
  it('reveals on hover only once the pill is actually open', () => {
    const expand = FLOAT.slice(FLOAT.indexOf('function expandPill'), FLOAT.indexOf('function collapsePill'));
    const rm = expand.indexOf("pill.classList.remove('collapsed')");
    const sync = expand.indexOf('_mpSyncVisibility()');
    expect(rm).toBeGreaterThan(-1);
    expect(sync, 'sync must follow the class coming off, not precede it').toBeGreaterThan(rm);
  });
});

/**
 * THE EXIT IS THE HALF THAT WAS BROKEN.
 *
 * A transition to a state is the animation INTO it, so the resting rule is what
 * the timer does on its way OUT. It used to fade over 300ms while sliding 8px
 * DOWN over 420ms on `--ease-back`, an overshoot curve — and the moment that
 * runs is the moment the surface starts collapsing to the sliver. A 92px
 * capsule was still travelling downward, still two-thirds opaque, into a window
 * that no longer had room for it: clipped mid-fade, hanging off the bar.
 *
 * "It should not show halfway like that."
 */
describe('the meeting pill leaves cleanly', () => {
  const base = CSS.slice(CSS.indexOf('.meeting-pill {'), CSS.indexOf('.meeting-pill.show'));
  const show = CSS.slice(CSS.indexOf('.meeting-pill.show'), CSS.indexOf('@keyframes mp-rise'));

  it('fades out fast enough to beat the collapse', () => {
    // The ladder takes ~380ms+. Anything close to that is visible being clipped.
    const m = base.match(/transition:\s*opacity\s*([\d.]+)s/);
    expect(m, 'the resting rule still owns the exit').toBeTruthy();
    expect(Number(m[1])).toBeLessThanOrEqual(0.15);
  });

  it('does not travel on the way out', () => {
    // A resting offset is a distance the element has to cover while the window
    // is shrinking underneath it. There is nowhere to go and nothing to gain.
    expect(base).toMatch(/transform:\s*translateX\(-50%\);/);
    expect(base).not.toMatch(/transition:[^;]*transform/);
  });

  it('keeps the rise, as an entry animation with no reverse', () => {
    // An animation plays on the way in and is simply cancelled on the way out,
    // which is the whole reason it is not a transition.
    expect(show).toMatch(/animation:\s*mp-rise/);
    expect(CSS).toMatch(/@keyframes mp-rise \{[\s\S]*?translateY\(8px\)[\s\S]*?translateY\(0\)/);
  });

  it('does not overshoot on the way out', () => {
    // `--ease-back` is an overshoot curve; on an exit it lifts before it drops.
    expect(base).not.toMatch(/--ease-back/);
  });

  it('honours a request for less motion', () => {
    expect(CSS).toMatch(/prefers-reduced-motion: reduce\)\s*\{\s*\n?\s*\.meeting-pill\.show \{ animation: none; \}/);
  });
});

/**
 * THE MEETING PILL WAS CLIPPED OUT OF EXISTENCE.
 *
 * "I do not see the timer and stop button above them when I record a meeting."
 * It was never a visibility rule — the element lived INSIDE #pill, which is
 * `overflow: hidden`, while positioning itself at `bottom: calc(100% + 9px)`,
 * entirely outside its parent's box. Clipped in every state, in every build.
 * The interaction code written for it (_overMeetingPill, _mpInteractiveHeld)
 * had never had anything to hit.
 */
describe('the meeting pill is not clipped by the pill', () => {
  // Computing the ancestor chain rather than matching text: the failure was
  // structural, and only structure can catch it coming back.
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

  // Its offset parent has to be the box that shrink-wraps the pill, or
  // "9px above the pill" measures against something else entirely.
  it('hangs off .pill-wrap, so bottom:100% means the pill', () => {
    expect(ancestors[ancestors.length - 1]).toContain('pill-wrap');
    expect(CSS).toMatch(/\.pill-wrap \{ position: relative/);
    expect(CSS).toMatch(/\.meeting-pill \{[\s\S]*?bottom: calc\(100% \+ 9px\)/);
  });
});

/**
 * NO RED WASH ON THE RESTING SLIVER. It shipped for one version and came
 * straight back: "remove that red background when a meeting is taking place —
 * it is a problem". At 46x7 a 0.30 red is not a tint, it is a red object on the
 * desktop; it also drowned the amber mic-blocked notice that has to stay
 * readable on the same bar.
 */
describe('the recording does not repaint the sliver', () => {
  it('has no tint element or rule left behind', () => {
    expect(HTML).not.toContain('mtg-live');
    expect(CSS).not.toContain('mtg-live');
    expect(CSS).not.toContain('mtg-breathe');
  });

  // `.mtg-rec` survives — it is what dims the two buttons, which is a
  // different job from announcing the recording.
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

  // The blue on .btn-ai is the loudest thing on the pill; desaturating is most
  // of what makes the flank stop claiming to work.
  it('lose the colour that made them look live', () => {
    const rule = CSS.slice(CSS.indexOf('.pill.mtg-rec .btn-mic,'));
    expect(rule.slice(0, 300)).toMatch(/filter: saturate\(0\.15\)/);
  });

  // A control that still springs under the cursor reads as live however faint.
  it('stop springing under the cursor', () => {
    expect(CSS).toMatch(/\.pill\.mtg-rec \.btn-mic:hover,\s*\n\.pill\.mtg-rec \.btn-ai:hover \{ transform: none; \}/);
  });

  /**
   * NOT `disabled`, AND NOT A DEAD CLICK. The handlers still run and still
   * raise "Mic disabled during meeting recording" — that ambient tint is how
   * the user finds out WHY the button is dim. Styling them out of reach while
   * silencing the explanation would be a worse pill than the one we started
   * with.
   */
  it('still explain themselves when pressed', () => {
    // INFORMATIONAL, not ambient: an ambient wash is a tint on the resting bar,
    // and that bar now also carries the red recording tint — amber at 0.22
    // under red at 0.30 is not a message, it is a slightly different red.
    expect(FLOAT).toMatch(/if \(_meetingRecording\) \{ showDictToast\('Meeting is using the mic', 2600, \{ tier: 'informational'/);
  });

  // The one control that still works keeps its full strength — it is the only
  // thing on the pill that should still look pressable.
  it('leave the centre app icon alone', () => {
    expect(CSS).not.toMatch(/\.pill\.mtg-rec \.app-icon-wrap/);
  });
});

/**
 * THE HOTKEY BADGE THAT WOULD NOT GO AWAY.
 *
 * "The tooltip gets stuck and the only way I can get it out is by hovering
 * over the icon again."
 *
 * Leaving the button schedules a 600ms hide. A mousemove anywhere in the upper
 * region while the pill is hovered CANCELLED that hide — and stopped there.
 * Nothing re-armed it, so the badge was left with no pending hide at all and
 * stayed up indefinitely. Hovering the button again was the only way to get a
 * fresh timer, which is exactly the escape hatch that was reported.
 */
describe('the hotkey badge always has a hide pending', () => {
  it('re-arms the timer it cancels', () => {
    const mm = FLOAT.slice(FLOAT.indexOf("document.addEventListener('mousemove'"));
    const body = mm.slice(0, mm.indexOf('const overMeeting'));
    expect(body).toMatch(/cancelBadgeHide\(\);\s*\n\s*scheduleBadgeHide\(\);/);
  });

  it('keeps the reason it cancels in the first place', () => {
    // The badge must survive the cursor travelling toward it.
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

/**
 * …AND THE ONE RE-ARMING COULD NOT FIX.
 *
 * Re-arming closed the case where a hide was CANCELLED and never rescheduled.
 * It could do nothing about a hide that was never SCHEDULED, because the
 * `mouseleave` never arrived — and this window is click-through, which is
 * exactly the condition windowManager documents as making renderer mouse events
 * unreliable. The pill's own hover was moved onto main's cursor tracking for
 * that reason; the badges were left on the abandoned mechanism.
 *
 * So showing stays event-driven (mouseenter is the only thing that knows WHICH
 * button), and staying visible becomes conditional on facts no DOM event has to
 * deliver.
 */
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
    // Nothing in the mouse-event path knows that dictation just started.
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
    // The path that always worked; it must not have been traded away.
    const collapse = FLOAT.slice(FLOAT.indexOf('function collapsePill'));
    const body = collapse.slice(0, 1200);
    const unhover = body.indexOf('pillHovered = false;');
    expect(unhover).toBeGreaterThan(-1);
    expect(body.indexOf('hideBadges()', unhover)).toBeGreaterThan(unhover);
  });

  it('has a ceiling, so an unforeseen path still self-heals', () => {
    // The floor under every case nobody thought of. A hotkey hint is read in
    // about a second; there is no version of "correct" where one sits on screen
    // forever.
    expect(FLOAT).toMatch(/const BADGE_MAX_MS = (\d+);/);
    const ms = Number(FLOAT.match(/const BADGE_MAX_MS = (\d+);/)[1]);
    expect(ms).toBeGreaterThanOrEqual(2000);
    expect(ms).toBeLessThanOrEqual(8000);
    const show = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(show.slice(0, 700)).toMatch(/badgeMaxTimer = setTimeout\(hideBadges, BADGE_MAX_MS\)/);
  });

  it('arms the ceiling fresh on every show', () => {
    // Moving mic → command must not inherit the first badge's remaining time.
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
    // Set from ONE decision over the whole registry, rather than remembering to
    // remove each sibling — which is how the command badge stayed up while the
    // cursor moved onto the app icon between them.
    const show = FLOAT.slice(FLOAT.indexOf('function _showBadge'));
    expect(show.slice(0, 900)).toMatch(/for \(const \[k, el\] of Object\.entries\(BADGES\)\)/);
    expect(show.slice(0, 900)).toMatch(/classList\.toggle\('visible', k === which\)/);
  });

  it('hides every badge in the registry, not a named pair', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('function hideBadges'));
    expect(fn.slice(0, 600)).toMatch(/for \(const el of Object\.values\(BADGES\)\)/);
  });
});

/**
 * THE CONTROL IN THE MIDDLE.
 *
 * The app icon sits BETWEEN dictation and command, so it is the one the cursor
 * crosses on the way anywhere — and it was the only one of the three not in
 * this system. It carried a native `title=` instead, which cannot swap with a
 * custom badge: hovering it left the neighbour's badge up while the OS drew its
 * own, a second later, somewhere else.
 */
describe('the app icon has a badge like its neighbours', () => {
  it('exists in the markup, centred between the other two', () => {
    expect(HTML).toMatch(/id="hotkeyBadgeApp"/);
    expect(HTML).toMatch(/class="hotkey-badge badge-center"/);
  });

  it('no longer carries a competing native tooltip', () => {
    // Two tooltip systems on one control is the bug, not the styling.
    expect(HTML).not.toMatch(/id="appIconWrap"[^>]*title=/);
  });

  it('is in the registry, so hovering it swaps rather than stacks', () => {
    expect(FLOAT).toMatch(/const BADGES = \{ dict: badgeDict, cmd: badgeCmd, app: badgeApp \}/);
    // Through the same delayed request as its neighbours (_requestBadge swaps
    // at once when a badge is already up).
    expect(FLOAT).toMatch(/_appIconBtn\.addEventListener\('mouseenter', \(\) => _requestBadge\('app'\)\)/);
    expect(FLOAT).toMatch(/_appIconBtn\.addEventListener\('mouseleave', _leaveControl\)/);
  });

  it('keeps the badge alive while the cursor is on the badge itself', () => {
    // Same grace the other two get.
    expect(FLOAT).toMatch(/badgeApp\.addEventListener\('mouseenter', cancelBadgeHide\)/);
    expect(FLOAT).toMatch(/badgeApp\.addEventListener\('mouseleave', scheduleBadgeHide\)/);
  });

  it('names what the button does, with the hotkey that does the same', () => {
    expect(FLOAT).toMatch(/badge-text">Open QuickMind<\/span>/);
    expect(FLOAT).toMatch(/function setHotkeyBadges\(dictShortcut, cmdShortcut, stripShortcut\)/);
    // Text-only when no hotkey is set, rather than implying a key that does
    // nothing.
    expect(FLOAT).toMatch(/stripShortcut \? renderShortcutKeys\(stripShortcut\) : ''/);
  });

  it('degrades if the strip bridge is unavailable', () => {
    // A missing hotkey must not cost the OTHER two badges their content.
    expect(FLOAT).toMatch(/window\.stripAPI\?\.getStripSettings\?\.\(\)/);
    const init = FLOAT.slice(FLOAT.indexOf("let _stripHotkey = '';"));
    expect(init.slice(0, 300)).toMatch(/catch \{\}/);
  });

  it('stays centred at the top anchor, where the badge rules are restated', () => {
    // `body.qm-anch-v-top .hotkey-badge` outranks `.badge-center` and would
    // strip the translateX(-50%), parking it half its width off the icon.
    const css = CSS.slice(CSS.indexOf('body.qm-anch-v-top .hotkey-badge'));
    expect(css.slice(0, 700)).toMatch(/body\.qm-anch-v-top \.badge-center\s+\{ transform: translateX\(-50%\) translateY\(-6px\); \}/);
    expect(css.slice(0, 700)).toMatch(/body\.qm-anch-v-top \.badge-center\.visible \{ transform: translateX\(-50%\) translateY\(0\); \}/);
    // …and the base pair comes after `.hotkey-badge.visible` for the same
    // reason at the default anchor.
    expect(CSS.indexOf('.badge-center.visible')).toBeGreaterThan(CSS.indexOf('.hotkey-badge.visible'));
  });
});

/**
 * ONE VIEW BUTTON, NOT TWO.
 *
 * When the notes landed, the meeting pill flipped to a green "✓ View Note" and
 * sat there for 12 seconds — at the same moment the finish notification came up
 * saying "Meeting notes saved · 45 sec" with its own View button, in the
 * surface DIRECTLY BELOW it. Two buttons stacked one above the other, both
 * opening the same note.
 *
 * The notification wins on every count: it names the duration, it says what
 * happened, and it is already the surface that reports the outcomes the pill
 * had no state for (nothing heard, notes failed). So the pill's job now ends
 * when processing does.
 */
describe('the meeting pill does not offer a second View Note', () => {
  it('has no done state left in the markup', () => {
    expect(HTML).not.toMatch(/mp-text-done|mp-check/);
    expect(HTML).not.toMatch(/View Note<\/span>\s*<\/div>/);
  });

  it('has no done state left in the CSS', () => {
    // Comments naming the removal are fine; a rule that could paint is not.
    const rules = CSS.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(rules).not.toMatch(/\.meeting-pill\.done/);
    expect(rules).not.toMatch(/\.mp-check/);
  });

  it('hides the pill when the meeting finishes', () => {
    // Anchor on the CALL, not the name — a comment mentions it first.
    const h = FLOAT.slice(FLOAT.indexOf('floatAPI.onMeetingFinished('));
    expect(h.slice(0, 200)).toMatch(/_mpHide\(\)/);
    expect(h.slice(0, 200)).not.toMatch(/_mpShowDone/);
  });

  it('cannot enter a done state at all', () => {
    expect(FLOAT).not.toMatch(/_mpShowDone|_mpDoneTimeout|_mpLastMeetingId/);
    expect(FLOAT).not.toMatch(/classList\.add\('done'\)/);
  });

  it('keeps the states that still earn their place', () => {
    // Recording and processing are the pill's whole reason to exist — removing
    // the done state must not take the live meeting's own feedback with it.
    expect(FLOAT).toMatch(/classList\.add\('starting'\)/);
    expect(FLOAT).toMatch(/classList\.add\('processing'\)/);
  });

  it('leaves the notification holding the View action', () => {
    // If this ever stops being true the feature has no way in at all.
    const notify = read('lib/meetingNotify.js');
    expect(notify).toMatch(/label: 'View'/);
    expect(notify).toMatch(/Meeting notes saved/);
  });
});

/**
 * A WRAPPED CARD IS SIZED TO ITS LINES, NOT TO THE CAP.
 *
 * "The size of the pill notification and the text has this massive gap on the
 * right." The first measurement is taken INLINE — `.qn-text` is a row there, so
 * the width is title + gap + sub laid end to end. When that exceeds the cap the
 * card switches to `.qn-wrap`, which turns the row into a column… and the old
 * code pinned the width to `capW` and re-measured only the height. Every
 * wrapped card came out at the full 430px cap however short its two stacked
 * lines were.
 */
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

  // A single line longer than the cap still has to wrap INSIDE it — that case
  // was never broken and must keep its old answer.
  it('still clamps a genuinely over-long line to the cap', () => {
    expect(body).toMatch(/card\.style\.maxWidth = capW \+ 'px'/);
  });

  it('keeps a floor under both numbers when there is no layout', () => {
    expect(body).toMatch(/if \(!\(w > 0\)\) w = capW/);
    expect(body).toMatch(/if \(!\(h > 0\)\) h = item\.sub \? 78 : 64/);
  });
});

/**
 * PRESSING THE HOTKEY TWICE LEFT A BLANK CAPSULE.
 *
 * A repeat with the same `key` takes the queue's upsert branch — `_emit('update')`
 * — and that route called `paintCard` and nothing else. `paintCard` rebuilds
 * `card.className` from the item, which DROPS `.in`, and `.qn-card` is
 * `opacity: 0` without it. Every other route reaches `.in` through `reveal()`;
 * this one never called it, so the second press emptied the card and left the
 * box sitting at the first one's width.
 */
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

  // A repeat can carry a longer sentence; leaving the old box would clip it.
  it('re-sizes the shell for the new text', () => {
    expect(upd).toMatch(/sizeShell\(o\.item, \{ swap: true \}\)/);
  });
});

/**
 * AND IT IS NOT RE-ANNOUNCED ON EVERY PRESS. The hotkey is the natural thing to
 * lean on when nothing happens, so it gets pressed repeatedly — a message that
 * re-fires four times a second is one nobody can read.
 */
describe('the blocked-mic notice is throttled', () => {
  const SHORT = read('lib/shortcuts.js');

  it('has a cooldown longer than the card it raises', () => {
    const m = SHORT.match(/const MIC_BLOCKED_COOLDOWN_MS = (\d+)/);
    expect(m, 'the cooldown constant is gone').toBeTruthy();
    // informational holds 2600ms — the cooldown must outlast it, or the next
    // press lands while the sentence is still on screen.
    expect(Number(m[1])).toBeGreaterThan(2600);
  });

  it('returns without notifying inside the window', () => {
    const fn = SHORT.slice(SHORT.indexOf('function _announceMicBlocked'));
    expect(fn.slice(0, 400)).toMatch(/if \(t - _micBlockedAt < MIC_BLOCKED_COOLDOWN_MS\) return/);
  });

  // The gate still has to REFUSE the hotkey every time — only the announcement
  // is throttled, never the block itself.
  it('never throttles the refusal, only the sentence', () => {
    const fn = SHORT.slice(SHORT.indexOf('function isAnyPillRecording'));
    const body = fn.slice(0, fn.indexOf('\n}'));
    expect(body).toMatch(/_announceMicBlocked\(\);[\s\S]*return true;/);
  });
});

/**
 * AND IT GOES AWAY WITH THE TOAST. A notification takes the surface, so there
 * is no capsule to hang the timer over — and when the toast hands the surface
 * back the engine re-adds `collapsed` without telling floating-btn.js. A
 * meeting pill shown during the toast stayed up over the resting sliver, half
 * off the window: "it shows halfway down and doesn't go back to silent".
 */
describe('the meeting pill yields to a notification', () => {
  const want = FLOAT.slice(FLOAT.indexOf('function _mpWantsShow'), FLOAT.indexOf('function _mpSyncVisibility'));

  it('hides while a toast owns the surface', () => {
    expect(want).toMatch(/if \(_notifyOwnsSurface\(\)\) return false/);
  });

  // The documented moment the toast hands the surface back.
  it('re-asks when the surface is returned', () => {
    const fn = FLOAT.slice(FLOAT.indexOf('window._qm_repaintPillRegion'));
    expect(fn.slice(0, 900)).toMatch(/_mpSyncVisibility\(\)/);
  });
});

/**
 * MAXIMIZED, THE GLASS STOPS BEING GLASS.
 *
 * On macOS the main window is translucent (`vibrancy: 'hud'`) and the app paints
 * `--bg-base: rgba(14,14,18,0.78)` over it, so about a fifth of whatever is
 * behind the window comes through BY DESIGN. At 900px that is a hint of desktop
 * under the chrome. Maximized it is the entire wallpaper averaged across the
 * whole app — and a wallpaper with colour in it tints every surface in the
 * product that colour: "when I maximize the window the whole thing turns blue".
 */
/**
 * ONE SURFACE, EVERY SIZE.
 *
 * The app went teal on a coloured wallpaper because `.app` transmitted 22% of
 * whatever was behind it — a wash, not a tint, and only visible once the window
 * was large enough to be over the desktop rather than over an editor.
 *
 * SIX BUILDS TRIED TO DETECT THAT and swap the app between glass and a flat
 * fill: the `maximize` event, `enter-full-screen`, window bounds, then the
 * renderer measuring itself. Between them they produced three appearances —
 * glass, flat, and a flat that survived the restore and left the window solid
 * black — and never fixed the cast. The cast is transmission, so transmission
 * is what changed. There is nothing left to detect.
 *
 * ONE amendment, after the recording (mac-fullscreen-fill.test.js): filled to
 * the screen, the SAME material transmits less — a derived alpha, not a second
 * surface. `.qm-fullscreen` changes one number; blur, colour and everything
 * else stay. The six builds above swapped materials; this does not.
 */
describe('the app has one surface at every window size', () => {
  const TOK = read('css/overlay/01-tokens.css');
  const LAY = read('css/overlay/02-layout.css');

  /**
   * THE PLATFORM VALUE IS THE ONE THAT MATTERS. The base `--bg-base` is
   * overridden by both `[data-platform=darwin]` and `[data-platform=win32]`, so
   * it never actually paints on a shipping build — which is exactly how the
   * darwin value sat at 0.52 (48% transmission) through eight rounds of
   * "the app goes teal" while every fix was measured against the base token.
   */
  it('transmits little enough that a wallpaper cannot wash it', () => {
    // The alpha is var(--bg-alpha) now, declared right beside it — resolve it.
    const raw = TOK.match(/\[data-platform=darwin\][\s\S]*?--bg-base:\s*rgba\(\d+,\d+,\d+,([\d.]+|var\(--bg-alpha\))\)/);
    expect(raw, 'the darwin --bg-base is gone or renamed').toBeTruthy();
    const m = raw.slice();
    if (m[1] === 'var(--bg-alpha)') {
      const a = TOK.match(/\[data-platform=darwin\][\s\S]*?--bg-alpha:\s*([\d.]+)/);
      expect(a, 'darwin --bg-alpha declared').toBeTruthy();
      m[1] = a[1];
    }
    // 0.52 (48% through) was the teal. It does not have to go all the way to
    // opaque, because the hue is drained separately — see below.
    expect(Number(m[1]), 'the darwin override is what paints on a Mac')
      .toBeGreaterThanOrEqual(0.80);
  });

  /**
   * COLOUR AND GLASS ARE **NOT** SEPARABLE HERE — tested, not assumed.
   *
   * A saturate-only filter was tried on this rule to drain the wallpaper's hue
   * while keeping its light. Two field results settle that it does nothing:
   * 0.90 with NO filter showed no colour, and 0.78 WITH saturate(0.32) showed
   * it again — which is backwards, since the second carries less chroma than
   * the first if the filter works. Chromium composites the NSVisualEffectView
   * behind the whole web contents, outside the page's backdrop root, so there
   * is nothing in the CSS backdrop to filter.
   *
   * This test exists to stop the idea being re-tried a third time.
   */
  it('does not pretend a CSS filter can touch the vibrancy', () => {
    const rule = TOK.slice(TOK.indexOf('[data-platform=darwin] .app {'));
    expect(rule.slice(0, 1400)).toMatch(/backdrop-filter: none/);
    expect(rule.slice(0, 1400)).not.toMatch(/backdrop-filter: saturate/);
    // …and the reasoning stays next to it.
    expect(rule.slice(0, 1400)).toMatch(/backdrop root/);
  });

  it('still reads as glass — the blur is untouched', () => {
    expect(LAY).toMatch(/backdrop-filter:blur\(80px\)/);
  });

  // Draining rather than boosting the sample is the other half: the original
  // `saturate(180%)` nearly doubled the backdrop's hue before it was let
  // through at all.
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

  // Neither a snap nor a trail: short enough to belong to the geometry it
  // follows, long enough not to pop.
  it('arrives on a short ease rather than instantly or late', () => {
    // Sliced to the rule's own closing brace, not to a character count: a
    // fixed window silently stops covering the rule the moment a comment grows,
    // and then reports the declaration as missing rather than as unread.
    const start = CSS2.indexOf('.bar-edge {');
    const rule = CSS2.slice(start, CSS2.indexOf('\n}', start) + 2);
    // A SYMMETRIC curve, deliberately not `--ease`: that one puts almost all
    // its travel in the first third, so it reaches visible immediately and
    // then crawls — a pop followed by a lag however long you make it.
    expect(rule).toMatch(/transition: opacity 0\.26s cubic-bezier\(0\.4, 0, 0\.2, 1\);/);
    expect(rule).not.toMatch(/transition: none/);
  });

  // The arrival on a COLLAPSE is an animation: the morph's end frame adds
  // qm-nosnap, whose `#collapsedView * { transition: none !important }` covers
  // the edge, so a transition there never ran and the silhouette popped in the
  // instant the strip minimised. Animations are untouched by that rule.
  it('fades in and glows on a collapse instead of appearing at once', () => {
    const SM = read('css/surface-morph.css');
    expect(SM, 'the rule that defeated the transition').toMatch(/body\.qm-nosnap #collapsedView \* \{ transition: none !important; \}/);
    const at = CSS2.indexOf('body.qm-glass:not(.qm-expanded):not(.qm-morphing) .surface.is-bar > .bar-edge {');
    const rest = CSS2.slice(at, CSS2.indexOf('\n}', at) + 2);
    expect(rest).toMatch(/animation: qm-bar-edge-in 0\.9s cubic-bezier\(0\.4, 0, 0\.2, 1\) both;/);
    // No animation delay: the ghost came from arriving early, and this rule
    // only matches once the morph is over.
    expect(rest).not.toMatch(/animation:[^;]*\ds[^;]*\d+(\.\d+)?m?s/);
    const kf = CSS2.slice(CSS2.indexOf('@keyframes qm-bar-edge-in'), CSS2.indexOf('@media (prefers-reduced-motion: reduce) {\n  body.qm-glass:not(.qm-expanded)'));
    expect(kf).toMatch(/0% \{\s*opacity: 0;/);
    // Ends exactly on the resting silhouette, so nothing jumps when it stops.
    // (Its opacity × --qm-css-edge: 0 where the glass draws the edge itself.)
    expect(kf).toMatch(/100% \{\s*opacity: var\(--qm-css-edge, 1\);\s*box-shadow:\s*inset 0 0 0 1px rgba\(255, 255, 255, 0\.40\),\s*inset 0 0 7px rgba\(255, 255, 255, 0\.15\);/);
    const base = CSS2.slice(CSS2.indexOf('.bar-edge {'), CSS2.indexOf('\n}', CSS2.indexOf('.bar-edge {')));
    expect(base).toMatch(/inset 0 0 0 1px rgba\(255, 255, 255, 0\.40\),\s*inset 0 0 7px rgba\(255, 255, 255, 0\.15\);/);
    expect(CSS2).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*body\.qm-glass:not\(\.qm-expanded\):not\(\.qm-morphing\) \.surface\.is-bar > \.bar-edge \{ animation: none; \}/);
  });

  // The delayed variant is what produced the ghost; it must not come back
  // without the anchored-rect work that would make it safe.
  it('carries no delay, which is what let the ghost appear mid-morph', () => {
    const rule = CSS2.slice(CSS2.indexOf('.bar-edge {'), CSS2.indexOf('body.qm-glass:not(.qm-expanded):not(.qm-morphing) .surface.is-bar > .bar-edge'));
    expect(rule).not.toMatch(/transition: opacity[^;]*\d+ms\s*\)?\s*0\.\d+s/);
    expect(rule).not.toMatch(/var\(--ease\)\s+0\.\d+s/);
  });
});


/**
 * THE GLASS AMPLIFIED THE WALLPAPER'S COLOUR.
 *
 * `.app` sampled the desktop through `saturate(180%)` — nearly doubling its
 * hue before `--bg-base`'s 22% of transparency let it through. On a blue
 * wallpaper that is not a tint, it is a wash, and no amount of detecting
 * "is the window maximized" could fix a filter that amplifies whatever is
 * behind it. Five builds of detection went past this line without reading it.
 */
describe('the app glass carries luminance, not hue', () => {
  const L = read('css/overlay/02-layout.css');
  const rule = L.slice(L.indexOf('.app{'), L.indexOf('body.qm-maximized'));

  it('no longer boosts the backdrop it samples', () => {
    // Declarations only — the comment above them quotes the old value as the
    // record of what was wrong.
    const decls = rule.split('\n').filter((l) => /^\s*-?w?e?b?k?i?t?-?backdrop-filter/.test(l));
    expect(decls.length).toBe(2);
    for (const d of decls) expect(d).not.toMatch(/saturate\(1[0-9][0-9]%\)/);
  });

  it('drains it instead, and leaves the blur alone', () => {
    expect(rule).toMatch(/backdrop-filter:blur\(80px\) saturate\(45%\)/);
    expect(rule).toMatch(/-webkit-backdrop-filter:blur\(80px\) saturate\(45%\)/);
  });

  // …and there is no second surface behind it any more — see
  // "the app has one surface at every window size".
  it('is the whole fix, with no conditional surface behind it', () => {
    expect(L).not.toMatch(/body\.qm-maximized \.app\s*\{/);
  });
});

/**
 * BACK-TO-BACK NOTIFICATIONS LEFT AN EMPTY CAPSULE.
 *
 * Reported as "if I mess with the pop up back to back it will at some point do
 * this emptiness" — a toast-shaped box on screen with no text in it.
 *
 * Every swap takes `.in` off the card immediately (that IS the fade-out) and
 * schedules the repaint-and-reveal for `fadeOutMs` later. It also USED to clear
 * and re-arm that timer, so a second swap inside 110ms cancelled the repaint
 * that would have put the class back — and a third cancelled that one. Keep the
 * surface busy and the card never repaints: an empty capsule at whatever width
 * the last measurement happened to leave.
 *
 * This is the second blank-card cause to reach the field. The first was the
 * upsert route calling `paintCard` (which rebuilds className, dropping `.in`)
 * and never re-revealing.
 */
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

  // Re-arming on every swap is the bug itself; it must not come back.
  it('does not re-arm the fade-out clock per swap', () => {
    const head = swap.slice(0, swap.indexOf('swapTimer = setTimeout'));
    expect(head, 'clearing here restarts the fade and cancels the repaint')
      .not.toMatch(/swapTimer = _clearTimer\(swapTimer\)/);
  });

  /**
   * AND A FLOOR UNDER THE NEXT ONE. Two separate paths have now shipped a
   * blank card; a toast on screen with no text is never correct whatever the
   * cause, so the guard reveals it rather than leaving the user with a box.
   */
  describe('the blank-card guard', () => {
    const g = N.slice(N.indexOf('function _armBlankGuard'));

    it('reveals a card that is still classless when it should not be', () => {
      expect(g.slice(0, 700)).toMatch(/if \(card\.classList\.contains\('in'\)\) return;/);
      expect(g.slice(0, 700)).toMatch(/card\.classList\.add\('in'\)/);
    });

    it('says so, so a fix at source is still findable', () => {
      expect(g.slice(0, 700)).toMatch(/console\.warn\('\[qn\] card was on screen with no text/);
    });

    // Generous on purpose: it must only ever fire after every legitimate
    // reveal has had its chance, or it races the animation it is protecting.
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


/**
 * "The tooltips are too fast to pop up." The pill's badges appeared the
 * instant the cursor touched a control, so crossing the pill flashed one.
 */
describe('the pill badges wait before appearing', () => {
  it('rest ~0.7s on EVERY control, including when moving over from a neighbour', () => {
    expect(FLOAT).toMatch(/const BADGE_SHOW_DELAY_MS = 700;/);
    const req = FLOAT.slice(FLOAT.indexOf('function _requestBadge(which)'), FLOAT.indexOf('function _requestBadge(which)') + 600);
    // no instant swap any more: a neighbour's badge comes down and this one waits
    expect(req).not.toMatch(/if \(showing\) \{ _showBadge\(which\); return; \}/);
    expect(req).toMatch(/hideBadges\(\);\s*badgeShowTimer = setTimeout\(\(\) => \{ badgeShowTimer = null; _showBadge\(which\); \}, BADGE_SHOW_DELAY_MS\)/);
    // back onto the same control: its badge simply stays
    expect(req).toMatch(/if \(BADGES\[which\] && BADGES\[which\]\.classList\.contains\('visible'\)\) \{ cancelBadgeHide\(\); return; \}/);
  });

  it('leaving a control before the delay cancels it, and every control goes through it', () => {
    expect(FLOAT).toMatch(/function _leaveControl\(\) \{\s*_cancelBadgeShow\(\);\s*scheduleBadgeHide\(\);/);
    for (const [el, k] of [['btnDictation', 'dict'], ['btnCommand', 'cmd'], ['_appIconBtn', 'app']]) {
      expect(FLOAT).toMatch(new RegExp(`${el.replace('$', '\\$')}\\.addEventListener\\('mouseenter', \\(\\) => (\\{ if \\(pill\\.classList\\.contains\\('mtg-controls'\\)\\) return; )?_requestBadge\\('${k}'\\)`));
      expect(FLOAT).toContain(`${el}.addEventListener('mouseleave', _leaveControl);`);
    }
    // a hide also cancels a pending show
    const hide = FLOAT.slice(FLOAT.indexOf('function hideBadges()'), FLOAT.indexOf('function hideBadges()') + 500);
    expect(hide).toMatch(/_cancelBadgeShow\(\);/);
  });

  it('during a meeting Stop badges with the time, the waveform has none, and no native title', () => {
    expect(FLOAT).not.toMatch(/Meeting audio/);
    expect(FLOAT).toMatch(/Stop recording\$\{time \? ` · \$\{time\}` : ''\}/);
    expect(FLOAT).not.toMatch(/btnCommand\.title = /);
  });
});

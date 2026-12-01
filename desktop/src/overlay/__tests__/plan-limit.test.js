import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  isPlanLimitCode, isUpgradeable, nextUtcMidnight, resetLabel,
  limitFromMessage, planLimitCopy, buildPlanLimitCard,
} from '../../shared/plan-limit.js';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.resolve(D, ...p), 'utf8');
const require_ = createRequire(import.meta.url);
const notice = require_(path.resolve(D, 'lib', 'planLimitNotice.js'));

const STRIP_IPC = read('src', 'strip', 'ipc-handlers.js');
const STRIP_CONV = read('src', 'strip', 'conv-renderer.js');
const STRIP_SM = read('src', 'strip', 'state-machine.js');
const OVERLAY = read('src', 'overlay', 'ipc-handlers.js');
const VIEWS = read('src', 'overlay', 'views.js');
const PILL = read('ipc', 'pill.js');
const STRIP_MAIN = read('ipc', 'strip.js');
const CONVS = read('ipc', 'conversations.js');
const PLAN_GATE = read('..', 'server', 'planGate.js');
const CSS = read('css', 'action-cards.css');

// The server's own sentence, verbatim from server/planGate.js.
const AI_MSG = 'You’ve used all 15 free AI commands for today. Upgrade to Pro for unlimited — or come back tomorrow (resets at midnight UTC).';

describe('plan-limit copy (pure)', () => {
  it('recognises every code planGate refuses a request with', () => {
    for (const c of ['plan_limit_ai', 'plan_limit_dictation', 'plan_limit_meeting', 'fair_use_ai', 'fair_use_dictation', 'fair_use_meeting']) {
      expect(isPlanLimitCode(c), c).toBe(true);
      expect(notice.isPlanLimitCode(c), c).toBe(true);
    }
    // Create-limits (rules, dictionary…) are a different screen; ordinary errors are not limits.
    for (const c of ['plan_limit_rule', 'quota', '', null, undefined, 42]) {
      expect(isPlanLimitCode(c), String(c)).toBe(false);
      expect(notice.isPlanLimitCode(c), String(c)).toBe(false);
    }
  });

  it('every request-level code planGate can emit is one the clients know', () => {
    const emitted = [...PLAN_GATE.matchAll(/code:\s*'((?:plan_limit|fair_use)_[a-z]+)'/g)].map(m => m[1]);
    expect(emitted.length).toBeGreaterThan(0);
    for (const c of emitted) expect(isPlanLimitCode(c), c).toBe(true);
    expect(PLAN_GATE).toContain('code: `fair_use_${kind}`');
  });

  it('only the Free caps offer an upgrade', () => {
    expect(isUpgradeable('plan_limit_ai')).toBe(true);
    expect(isUpgradeable('fair_use_ai')).toBe(false);
  });

  it('reads the allowance back out of the server sentence', () => {
    expect(limitFromMessage(AI_MSG)).toBe(15);
    expect(limitFromMessage('You’ve used your 30 free dictation minutes for today.')).toBe(30);
    expect(limitFromMessage('Free plan is limited to 1 meeting per day (10 min max).')).toBe(1);
    expect(limitFromMessage('nope')).toBe(null);
  });

  it('resets at the next 00:00 UTC', () => {
    expect(nextUtcMidnight(new Date('2026-09-22T17:30:00Z')).toISOString()).toBe('2026-09-23T00:00:00.000Z');
    expect(nextUtcMidnight(new Date('2026-09-22T00:00:00Z')).toISOString()).toBe('2026-09-23T00:00:00.000Z');
  });

  it('says WHEN in the user’s clock, with the right day word', () => {
    const now = new Date('2026-09-22T17:30:00Z');
    // New York: midnight UTC is 8 PM the same evening.
    expect(resetLabel(now, { timeZone: 'America/New_York', locale: 'en-US' })).toBe('today at 8:00 PM');
    // Tokyo: it is already 2:30 AM on the 23rd; the reset is 9 AM that day — "today".
    expect(resetLabel(now, { timeZone: 'Asia/Tokyo', locale: 'en-US' })).toBe('today at 9:00 AM');
    // London (BST): 1 AM tomorrow.
    expect(resetLabel(now, { timeZone: 'Europe/London', locale: 'en-US' })).toBe('tomorrow at 1:00 AM');
  });

  it('never asks the user to do timezone arithmetic', () => {
    const c = planLimitCopy('plan_limit_ai', AI_MSG, { now: new Date('2026-09-22T17:30:00Z'), timeZone: 'America/New_York', locale: 'en-US' });
    expect(c.title).toBe('You’ve reached today’s free limit');
    expect(c.detail).toBe('All 15 free AI commands are used for today.');
    expect(c.resets).toBe('Resets today at 8:00 PM');
    expect(c.cta).toBe('Upgrade to Pro');
    expect(JSON.stringify(c)).not.toMatch(/UTC/);
  });

  it('fair use: no upgrade pitch to someone already paying', () => {
    const c = planLimitCopy('fair_use_ai', 'x');
    expect(c.cta).toBe(null);
    expect(c.title).toMatch(/fair-use/);
  });
});

describe('the card', () => {
  it('shows the title, the detail, when it resets and one Upgrade button', () => {
    const onUpgrade = vi.fn();
    const card = buildPlanLimitCard({ code: 'plan_limit_ai', message: AI_MSG, onUpgrade });
    expect(card.classList.contains('qmac-limit')).toBe(true);
    expect(card.getAttribute('role')).toBe('alert');
    expect(card.querySelector('.qmac-ctitle').textContent).toMatch(/free limit/);
    expect(card.querySelector('.qmac-csub').textContent).toBe('All 15 free AI commands are used for today.');
    expect(card.querySelector('.qmac-limit-reset').textContent).toMatch(/^Resets (today|tomorrow) at /);
    expect(card.querySelector('.qmac-limit-meter > i')).not.toBe(null);
    const btns = card.querySelectorAll('button');
    expect(btns.length).toBe(1);
    btns[0].click();
    expect(onUpgrade).toHaveBeenCalledTimes(1);
  });

  it('no button when there is nothing to upgrade to', () => {
    expect(buildPlanLimitCard({ code: 'fair_use_ai', message: 'x', onUpgrade: () => {} }).querySelector('button')).toBe(null);
  });

  it('escapes the server sentence when it falls back to it', () => {
    const card = buildPlanLimitCard({ code: 'plan_limit_x', message: '<img src=x onerror=alert(1)>' });
    expect(card.querySelector('img')).toBe(null);
  });

  it('is styled, and nothing on it animates', () => {
    for (const sel of ['.qmac-card.qmac-limit', '.qmac-tile.qmac-limit-tile', '.qmac-limit-meter', '.qmac-limit-foot', '.qmac-limit-reset']) {
      expect(CSS, sel).toContain(sel);
    }
    const block = CSS.slice(CSS.indexOf('PLAN LIMIT'), CSS.indexOf('MINI STRIP'));
    expect(block).not.toMatch(/animation/);
  });
});

describe('the strip stops "trying" when refused', () => {
  const onErr = STRIP_IPC.slice(STRIP_IPC.indexOf('window.stripAPI.onStreamError('), STRIP_IPC.indexOf('window.stripAPI.onStreamReconnecting'));

  it('renders the card for a plan-limit code instead of red text', () => {
    expect(onErr).toContain('isPlanLimitCode(code)');
    expect(onErr).toContain('buildPlanLimitCard({');
    expect(onErr).toContain("window.stripAPI.openOverlayView('subscription')");
  });

  it('makes a place for it when the refusal came before any bubble', () => {
    expect(onErr).toContain('if ((planLimit || ownKey) && !_streamingBubbleEl) {');
    expect(onErr).toContain("beginStreamingBubble(transcript || '', chips);");
  });

  it('a voice turn refused on the collapsed pill brings its question with it', () => {
    expect(onErr).toContain('({ message, code, transcript } = {})');
  });

  it('turns the Stop button back into Send', () => {
    // isProc keeps `stop-mode` on in setState; the error path must clear it first.
    expect(STRIP_SM).toContain('if (isProc || s === S.THINKING)');
    expect(onErr.indexOf('setIsProc(false)')).toBeGreaterThan(-1);
    expect(onErr.indexOf('setIsProc(false)')).toBeLessThan(onErr.indexOf('window._qm_setState(S.ERROR)'));
    const stall = STRIP_IPC.slice(STRIP_IPC.indexOf('function _kickStall'), STRIP_IPC.indexOf('window._qm_kickStall'));
    expect(stall).toContain('setIsProc(false)');
  });

  it('removes the thinking row AND its skeleton bars when a stream is abandoned', () => {
    const fn = STRIP_CONV.slice(STRIP_CONV.indexOf('export function abortStreaming'), STRIP_CONV.indexOf('function _updateScrollBtn'));
    expect(fn).toContain('clearTimeout(_streamingThinkRowEl._timer)');
    expect(fn).toContain('_streamingThinkRowEl._skelRow?.remove()');
    expect(fn).toContain('_streamingThinkRowEl.remove()');
    expect(fn).toContain('setStreamingThinkRowEl(null)');
  });

  it('ERROR hides the global thinking indicator too', () => {
    expect(STRIP_SM).toMatch(/else if \(s === S\.ERROR\) \{[\s\S]{0,120}_hideThinking\(\);/);
  });
});

describe('the code reaches every surface', () => {
  it('typed commands: forwarded, and said on the pill', () => {
    const b = STRIP_MAIN.slice(STRIP_MAIN.indexOf('} else if (event.type === "error") {'));
    expect(b).toContain('code: event.code || null');
    expect(b).toContain("require('./pill').notifyPlanLimit(event.code)");
  });

  it('voice commands: the stream loop no longer ignores a server error', () => {
    const loop = PILL.slice(PILL.indexOf('[startStreaming] event:'), PILL.indexOf('if (event.type === "intent") {', PILL.indexOf('[startStreaming] event:')));
    expect(loop).toContain('if (event.type === "error") {');
    expect(loop).toContain('e.code = event.code || null;');
    expect(loop).toContain('throw e;');
    expect(PILL).toMatch(/sendToStrip\("strip-stream-error", \{\s*message: err\.message \|\| "Something went wrong",\s*code: err\.code \|\| null,/);
    expect(PILL).toMatch(/transcript: _refusedTranscript,\s*\}\);\s*notifyPlanLimit\(err\.code\);/);
  });

  it('reads the server’s field name, `error`, not only `message`', () => {
    expect(PILL).toContain('throw new Error(event.error || event.message || "AI command failed");');
  });

  it('the main window: code forwarded and rendered as the same card', () => {
    expect(CONVS).toContain("'overlay-chat:error', { error: event.error || event.message || 'Unknown error', code: event.code || null }");
    const h = OVERLAY.slice(OVERLAY.indexOf('window.electronAPI.onOverlayChatError('), OVERLAY.indexOf('function _buildMsgTime'));
    expect(h).toContain('isPlanLimitCode(code)');
    expect(h).toContain('buildPlanLimitCard({');
    expect(h).toContain("switchView('subscription')");
  });

  it('"subscription" is a real destination', () => {
    expect(VIEWS).toContain("subscription: { view: 'profileView', select: '[data-acc-tab=\"subscription\"]' }");
  });
});

describe('the pill notification', () => {
  const now = new Date('2026-09-22T17:30:00Z');

  it('is a FAILURE, on ONE line, with the reset in the user\u2019s clock', () => {
    const n = notice.planLimitNotice('plan_limit_ai', { now, timeZone: 'America/New_York', locale: 'en-US' });
    expect(n.tier).toBe('failure');
    expect(n.key).toBe('plan-limit');
    expect(n.title).toBe('Free AI limit reached \u00b7 resets 8:00 PM');
    expect(n.em).toBe('limit reached');
    expect(n.upgrade).toBe(true);
    // The toast's design rule: a sentence, not a title stacked over a subtitle.
    expect(n.sub).toBeUndefined();
  });

  it('every variant has an emphasis that is really in its title', () => {
    for (const c of ['plan_limit_ai', 'plan_limit_dictation', 'plan_limit_meeting', 'fair_use_ai']) {
      const n = notice.planLimitNotice(c, { now });
      expect(n.title, c).toContain(n.em);
      expect(n.title.length, c).toBeLessThanOrEqual(48);
    }
  });

  it('fair use: no Upgrade', () => {
    expect(notice.planLimitNotice('fair_use_ai', { now }).upgrade).toBe(false);
  });

  it('anything else is not its business', () => {
    expect(notice.planLimitNotice('quota')).toBe(null);
    expect(notice.planLimitNotice(undefined)).toBe(null);
  });

  const fn = PILL.slice(PILL.indexOf('function notifyPlanLimit'), PILL.indexOf('function _captureFieldContext'));

  it('Upgrade opens Account \u2192 Subscription', () => {
    expect(fn).toContain("{ id: 'upgrade', label: 'Upgrade', primary: true }");
    expect(fn).toContain("send('navigate-to-view', 'subscription')");
  });

  it('wears the toast\u2019s vocabulary: a tier dot, no icon tile, no sub-line', () => {
    const call = fn.slice(fn.indexOf('notify({'), fn.indexOf('openSubscription);'));
    expect(call).not.toMatch(/icon:|sub:/);
  });
});

describe('where a notification appears', () => {
  const notifyFn = PILL.slice(PILL.indexOf('function notify(item, onAction)'), PILL.indexOf('function notifyPlanLimit'));

  it('expanded strip \u2192 the shade; collapsed \u2192 the pill (unchanged rule)', () => {
    expect(notifyFn).toContain("state.pillViewMode === 'expanded' && pillNotify.tierFor(normalized.tier).grows");
    expect(notifyFn).toContain("require('./notifyBud').show(normalized)");
  });

  it('a notification arriving MID-MORPH waits for the strip to land instead of falling to the rail', () => {
    // The shade declines a morphing strip; that decline is what put the limit
    // notice over the thread, above the composer.
    expect(notifyFn).toContain('if (state.stripMorphing && pillNotify.tierFor(normalized.tier).grows) {');
    expect(notifyFn).toMatch(/const NOTIFY_SETTLE_MAX_MS = \d+;/);
    expect(notifyFn).toContain('_deliverNotify(normalized)');
    // The action handler is registered before the wait, so a deferred item's
    // Upgrade still has somewhere to go.
    expect(notifyFn.indexOf('_notifyHandlers.set(')).toBeLessThan(notifyFn.indexOf('state.stripMorphing'));
  });

  it('a voice command refused from the COLLAPSED pill stays on the pill', () => {
    const c = PILL.slice(PILL.indexOf('console.error("[startStreaming] ERROR:"'), PILL.indexOf('} finally {', PILL.indexOf('console.error("[startStreaming] ERROR:"')));
    expect(c).toContain("state.pillViewMode !== 'expanded' && !state.stripMorphing");
    // Narration comes down (a toast queues behind a running turn) and the
    // deferred expand is consumed, so nothing opens the strip on a refusal.
    expect(c).toMatch(/if \(_limitOnPill\) \{[\s\S]{0,200}_clearStripBusyCapsule\(\);\s*_endPillBusy\(\);/);
    expect(c).toMatch(/\} else \{[\s\S]*_revealStripForAnswer\('error'\);/);
    // …and the card still goes to the thread, for whenever the strip is opened.
    expect(c).toContain('sendToStrip("strip-stream-error", {');
    // The parked transcript is TAKEN, not left for the next expand to replay
    // as a fresh "Generating…" turn (the reported bug).
    expect(c).toContain("if (typeof _p === 'string') { _refusedTranscript = _p; state._pendingStripUserMessage = null; }");
    expect(c).toContain('transcript: _refusedTranscript,');
    expect(c.indexOf('state._pendingStripUserMessage = null')).toBeLessThan(c.indexOf('sendToStrip("strip-stream-error"'));
    expect(c.indexOf('_endPillBusy()')).toBeLessThan(c.indexOf('notifyPlanLimit(err.code)'));
  });
});

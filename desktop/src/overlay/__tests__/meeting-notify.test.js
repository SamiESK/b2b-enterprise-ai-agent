import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const { describeFinish, describeMeeting, formatDuration } =
  require_(path.join(desktopRoot, 'lib/meetingNotify.js'));
const { normalize, tierFor, holdMsFor } =
  require_(path.join(desktopRoot, 'lib/pillNotify.js'));

// `summary` is merged, not replaced — spreading `over` last would drop the id
// and silently send every override down the "no id" branch instead of the one
// under test.
const saved = ({ summary, ...over } = {}) => ({
  durationSeconds: 2820,
  ...over,
  summary: { id: 'mtg-7', summary: 'We agreed to ship Thursday.', ...(summary || {}) },
});

describe('formatDuration', () => {
  it('speaks the way a person would', () => {
    expect(formatDuration(12)).toBe('12 sec');
    expect(formatDuration(59)).toBe('59 sec');
    expect(formatDuration(60)).toBe('1 min');
    expect(formatDuration(2820)).toBe('47 min');
    expect(formatDuration(3600)).toBe('1 h');
    expect(formatDuration(4320)).toBe('1 h 12 min');
  });

  it('survives the values a stopped recorder can actually produce', () => {
    expect(formatDuration(0)).toBe('0 sec');
    expect(formatDuration(undefined)).toBe('0 sec');
    expect(formatDuration(-5)).toBe('0 sec');
    expect(formatDuration('2820')).toBe('47 min');
  });
});

describe('describeMeeting — the second clause', () => {
  it('names the meeting when the notes model got far enough to name it', () => {
    expect(describeMeeting('Sales sync', 2820)).toBe('Sales sync · 47 min');
  });

  // The live-notes prompt returns an empty title until there is enough to name
  // the meeting, so a short call legitimately has none.
  it('falls back to the duration alone', () => {
    expect(describeMeeting('', 2820)).toBe('47 min');
    expect(describeMeeting(undefined, 600)).toBe('10 min');
    expect(describeMeeting('   ', 600)).toBe('10 min');
  });
});

describe('describeFinish — a meeting that saved', () => {
  it('offers the View button', () => {
    const item = describeFinish(saved(), 'Sales sync');
    expect(item.title).toBe('Meeting notes saved');
    expect(item.sub).toBe('Sales sync · 47 min');
    expect(item.actions.map((a) => a.id)).toEqual(['view']);
    expect(item.meetingId).toBe('mtg-7');
  });

  /**
   * THE WHOLE REASON THIS CARD IS `actionable`.
   *
   * It reads as a completion and is toned green, but only `actionable` renders
   * a button — `normalize()` downgrades an actionable with NO actions all the
   * way to informational, which holds 2600ms and draws no buttons at all. An
   * informational "Meeting notes saved · View" would therefore be a View button
   * that vanishes in 2.6 seconds, which is worse than no button.
   */
  it('is actionable in weight and success in colour', () => {
    const item = describeFinish(saved());
    expect(item.tier).toBe('actionable');
    expect(item.tone).toBe('success');
    const n = normalize(item);
    expect(n.tier, 'must NOT be downgraded — it has an action').toBe('actionable');
    expect(n.tone, 'tone is independent of tier and must survive').toBe('success');
    expect(n.actions).toHaveLength(1);
  });

  // `actionable` waits forever by default, which is right for a question and
  // wrong for a receipt: an ignored completion would wedge the queue.
  it('carries a real deadline, so an ignored receipt cannot wedge the queue', () => {
    const n = normalize(describeFinish(saved()));
    expect(n.expiresIn).toBe(12000);
    expect(holdMsFor(n), 'the countdown bar is drawn from this').toBe(12000);
    expect(tierFor(n.tier).waits).toBe(true);
  });
});

describe('describeFinish — the three ways it does not save', () => {
  /**
   * The server saves the transcript and writes the notes in ONE request, and
   * the second half can fail alone (model outage, provider credits). It answers
   * `summary_failed`, and the row is healed later by the resummarize sweep.
   * Calling that "saved" is a lie the user discovers by opening an empty note.
   */
  it('does not claim notes that were never written', () => {
    const item = describeFinish(saved({ summary: { summary_failed: true } }), 'Sales sync');
    expect(item.tier).toBe('failure');
    expect(item.title).toMatch(/notes couldn’t be written/);
    expect(item.actions, 'nothing to view yet').toBeUndefined();
    // The recording is NOT lost, and the sentence has to say so.
    expect(item.sub).toMatch(/automatically/);
  });

  it('says where the recording went when the server was unreachable', () => {
    const item = describeFinish({ durationSeconds: 600, summary: null, pendingSave: true });
    expect(item.tier).toBe('failure');
    expect(item.title).toMatch(/saved on this device/);
    expect(item.sub).toMatch(/upload/);
  });

  // Pressed Record, pressed Stop, said nothing. Not a failure — but the user
  // performed two deliberate actions and is owed an answer.
  it('answers a recording that captured no speech', () => {
    const item = describeFinish({ durationSeconds: 30, summary: null });
    expect(item.tier).toBe('informational');
    expect(item.title).toBe('Nothing was recorded');
    expect(normalize(item).actions).toEqual([]);
  });

  it('never invents a View button for a meeting it cannot open', () => {
    const item = describeFinish({ durationSeconds: 600, summary: { summary: 'x' } }); // no id
    expect(item.meetingId).toBeUndefined();
    expect(item.actions).toBeUndefined();
    expect(item.tier).toBe('informational');
  });

  it('tolerates a payload that is not an object', () => {
    expect(describeFinish(null)).toMatchObject({ title: 'Nothing was recorded' });
    expect(describeFinish(undefined)).toMatchObject({ title: 'Nothing was recorded' });
  });
});

describe('every outcome shares one key', () => {
  // They are mutually exclusive states of the SAME event, so a later card must
  // replace an earlier one in place rather than queue behind it — otherwise the
  // user reads "Meeting notes saved" AFTER the failure card for that meeting.
  it('so a later outcome replaces an earlier one instead of queueing', () => {
    const keys = [
      describeFinish(saved()),
      describeFinish(saved({ summary: { summary_failed: true } })),
      describeFinish({ summary: null, pendingSave: true }),
      describeFinish({ summary: null }),
    ].map((i) => normalize(i).key);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe('meeting-finish');
  });
});

// ── The wiring, which needs a live recorder + BrowserWindow at call time ─────
const notify = readFileSync(path.join(desktopRoot, 'lib/meetingNotify.js'), 'utf8');

describe('ipc/meeting wiring', () => {
  const src = readFileSync(path.join(desktopRoot, 'ipc/meeting.js'), 'utf8');

  /**
   * A meeting finishes in SIX places: the app-watcher, the free-plan cap, three
   * returns inside `meeting:stop`, and the recovery sweep. All six broadcast
   * `meeting:finished`, so hooking the broadcast covers every one — and a
   * seventh added later gets it for free.
   */
  it('hooks the ONE funnel all finish paths pass through', () => {
    const fn = src.slice(src.indexOf('function _broadcastMeeting('));
    expect(fn).toMatch(/channel === 'meeting:finished'/);
    expect(fn.indexOf('_notifyFinished')).toBeGreaterThan(-1);
  });

  it('still broadcasts to both windows before it notifies', () => {
    const fn = src.slice(src.indexOf('function _broadcastMeeting('), src.indexOf('function _notifyProcessing'));
    expect(fn.indexOf('state.sendToWindow(state.mainWindow')).toBeLessThan(fn.indexOf('_notifyFinished'));
    expect(fn.indexOf('state.sendToWindow(state.miniStripWindow')).toBeLessThan(fn.indexOf('_notifyFinished'));
  });

  // A notification that throws must never take the broadcast down with it —
  // the overlay and strip still have to learn the meeting ended.
  it('cannot break the broadcast if it throws', () => {
    const fn = src.slice(src.indexOf('function _broadcastMeeting('));
    expect(fn).toMatch(/try \{[\s\S]*_notifyFinished[\s\S]*\} catch/);
  });

  it('fires the processing tint only on the processing flag', () => {
    expect(src).toMatch(/channel === 'meeting:recording-changed' && payload && payload\.processing/);
  });

  /**
   * ONE CARD AT TWO MOMENTS, NOT TWO CARDS.
   *
   * The progress signal used to be ambient — no card, no queue slot. With the
   * strip open that meant it drew the collapsed pill's floating toast over the
   * panel while the OUTCOME arrived as the shade underneath it: "Writing up your
   * meeting notes" and "Nothing was recorded" on screen together, in two
   * different visual languages, for one meeting.
   *
   * It is the same notification at two moments, so it is one card that changes.
   * That needs a shared key (the upsert is keyed) and a tier that WAITS —
   * holdMsFor only honours expiresIn on waiting tiers, and every other tier
   * would have timed the card out in the middle of writing the notes.
   */
  it('the processing signal is a card that the outcome replaces', () => {
    const fn = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(fn).not.toMatch(/tier: 'ambient'/);
    expect(fn).toMatch(/tier: 'actionable'/);      // the waiting tier
    expect(fn).toMatch(/key: 'meeting-finish'/);
    expect(fn).toMatch(/title:/);
  });

  it('bounds the progress card, so a crash mid-write cannot pin it open', () => {
    const fn = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(fn).toMatch(/expiresIn: \d+/);
  });

  it('shares the key with every outcome — which it always did', () => {
    // The keys were never the problem: describeFinish has had
    // `const key = 'meeting-finish'` and passes it by shorthand on every branch.
    // The upsert could not fire because AMBIENT NEVER ENTERS THE QUEUE — push()
    // short-circuits a non-growing tier before the key is ever compared, so the
    // progress toast was never `current` and the outcome had nothing to replace.
    // Changing the tier is what connects them; this asserts they still agree.
    expect(notify).toMatch(/const key = 'meeting-finish';/);
    const src2 = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(src2).toMatch(/key: 'meeting-finish'/);
  });

  it('uses a tier that reaches the queue at all', () => {
    // pillNotify.push(): `if (!t.grows) { _emit('ambient', item); return; }` —
    // ahead of the upsert. A non-growing progress card can never be replaced.
    expect(tierFor('actionable').grows).toBe(true);
    expect(tierFor('ambient').grows).toBe(false);
  });

  it('names the meeting from the live notes, which outlive _stopLiveNotes', () => {
    expect(src).toMatch(/describeFinish\(payload, _liveNotes && _liveNotes\.title\)/);
    // _stopLiveNotes clears the timer and the buffer but NOT _liveNotes, which
    // is what makes the title still available at finish time.
    const stop = src.slice(src.indexOf('function _stopLiveNotes'), src.indexOf('// Live meeting AI chat'));
    expect(stop).not.toMatch(/_liveNotes = null/);
  });

  it('strips meetingId before the item travels to normalize', () => {
    const fn = src.slice(src.indexOf('function _notifyFinished'));
    expect(fn.indexOf('delete item.meetingId')).toBeLessThan(fn.indexOf("require('./pill').notify(item"));
  });

  it('opens the note through activateMainWindow, not a raw focus', () => {
    const fn = src.slice(src.indexOf('function _notifyFinished'));
    expect(fn).toMatch(/activateMainWindow\(\)/);
    expect(fn).toMatch(/send\('open-meeting', meetingId\)/);
    expect(fn).not.toMatch(/mainWindow\.focus\(\)/);
  });
});

/**
 * ONE VIEW BUTTON, AT THE BOTTOM.
 *
 * The strip header had a "✓ View Note" state that appeared on finish and sat
 * there on a ten-second timer. The finish notification renders in the shade at
 * the bottom of the SAME window and already carries a View button — so the user
 * got two, one at each end of the strip, both opening the same note. The
 * collapsed pill had already dropped its own for exactly this reason and said so
 * in a comment; the header never followed.
 *
 * The header one was also the worse of the two: a fixed timer cannot know the
 * note has been opened and closed, so it outlived its own relevance.
 */
describe('the header no longer offers View Note', () => {
  const html = readFileSync(path.join(desktopRoot, 'mini-strip.html'), 'utf8');
  const ctx  = readFileSync(path.join(desktopRoot, 'src/strip/app-context.js'), 'utf8');

  it('has no button, and no handler left behind for one', () => {
    expect(html).not.toMatch(/meetingDonePill/);
    expect(ctx).not.toMatch(/meetingDonePill/);
  });

  it('stops parking the header on a done state', () => {
    // The ten-second timer that outlived the notification.
    expect(ctx).not.toMatch(/_setMeetingHeaderState\('done'\)/);
    expect(ctx).not.toMatch(/setTimeout\(\(\) => _setMeetingHeaderState\('idle'\), 10000\)/);
  });

  it('keeps the states the header still owns', () => {
    // Recording and processing still belong up there — only the outcome moved.
    expect(html).toMatch(/meetingRecPill/);
    expect(html).toMatch(/meetingProcPill/);
    expect(ctx).toMatch(/const map = \{ idle: dot, recording: rec, processing: proc \}/);
  });

  it('leaves the View button on the notification that owns it', () => {
    expect(notify).toMatch(/actions: \[\{ id: 'view', label: 'View', primary: true \}\]/);
  });
});

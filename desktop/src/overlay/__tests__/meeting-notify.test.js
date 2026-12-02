import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);

const { describeFinish, describeMeeting, formatDuration } =
  require_(path.join(desktopRoot, 'lib/meetingNotify.js'));
const { normalize, tierFor, holdMsFor } =
  require_(path.join(desktopRoot, 'lib/pillNotify.js'));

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

  it('is actionable in weight and success in colour', () => {
    const item = describeFinish(saved());
    expect(item.tier).toBe('actionable');
    expect(item.tone).toBe('success');
    const n = normalize(item);
    expect(n.tier, 'must NOT be downgraded — it has an action').toBe('actionable');
    expect(n.tone, 'tone is independent of tier and must survive').toBe('success');
    expect(n.actions).toHaveLength(1);
  });

  it('carries a real deadline, so an ignored receipt cannot wedge the queue', () => {
    const n = normalize(describeFinish(saved()));
    expect(n.expiresIn).toBe(12000);
    expect(holdMsFor(n), 'the countdown bar is drawn from this').toBe(12000);
    expect(tierFor(n.tier).waits).toBe(true);
  });
});

describe('describeFinish — the three ways it does not save', () => {
  it('does not claim notes that were never written', () => {
    const item = describeFinish(saved({ summary: { summary_failed: true } }), 'Sales sync');
    expect(item.tier).toBe('failure');
    expect(item.title).toMatch(/notes couldn’t be written/);
    expect(item.actions, 'nothing to view yet').toBeUndefined();
    expect(item.sub).toMatch(/automatically/);
  });

  it('says where the recording went when the server was unreachable', () => {
    const item = describeFinish({ durationSeconds: 600, summary: null, pendingSave: true });
    expect(item.tier).toBe('failure');
    expect(item.title).toMatch(/saved on this device/);
    expect(item.sub).toMatch(/upload/);
  });

  it('answers a recording that captured no speech', () => {
    const item = describeFinish({ durationSeconds: 30, summary: null });
    expect(item.tier).toBe('informational');
    expect(item.title).toBe('Nothing was recorded');
    expect(normalize(item).actions).toEqual([]);
  });

  it('never invents a View button for a meeting it cannot open', () => {
    const item = describeFinish({ durationSeconds: 600, summary: { summary: 'x' } });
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

const notify = readFileSync(path.join(desktopRoot, 'lib/meetingNotify.js'), 'utf8');

describe('ipc/meeting wiring', () => {
  const src = readFileSync(path.join(desktopRoot, 'ipc/meeting.js'), 'utf8');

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

  it('cannot break the broadcast if it throws', () => {
    const fn = src.slice(src.indexOf('function _broadcastMeeting('));
    expect(fn).toMatch(/try \{[\s\S]*_notifyFinished[\s\S]*\} catch/);
  });

  it('fires the processing tint only on the processing flag', () => {
    expect(src).toMatch(/channel === 'meeting:recording-changed' && payload && payload\.processing/);
  });

  it('the processing signal is a card that the outcome replaces', () => {
    const fn = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(fn).not.toMatch(/tier: 'ambient'/);
    expect(fn).toMatch(/tier: 'actionable'/);
    expect(fn).toMatch(/key: 'meeting-finish'/);
    expect(fn).toMatch(/title:/);
  });

  it('bounds the progress card, so a crash mid-write cannot pin it open', () => {
    const fn = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(fn).toMatch(/expiresIn: \d+/);
  });

  it('shares the key with every outcome — which it always did', () => {
    expect(notify).toMatch(/const key = 'meeting-finish';/);
    const src2 = src.slice(src.indexOf('function _notifyProcessing'), src.indexOf('function _notifyFinished'));
    expect(src2).toMatch(/key: 'meeting-finish'/);
  });

  it('uses a tier that reaches the queue at all', () => {
    expect(tierFor('actionable').grows).toBe(true);
    expect(tierFor('ambient').grows).toBe(false);
  });

  it('names the meeting from the live notes, which outlive _stopLiveNotes', () => {
    expect(src).toMatch(/describeFinish\(payload, _liveNotes && _liveNotes\.title\)/);
    const stop = cutBetween(src, 'function _stopLiveNotes', 'async function _handleLiveChat(');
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

describe('the header no longer offers View Note', () => {
  const html = readFileSync(path.join(desktopRoot, 'mini-strip.html'), 'utf8');
  const ctx  = readFileSync(path.join(desktopRoot, 'src/strip/app-context.js'), 'utf8');

  it('has no button, and no handler left behind for one', () => {
    expect(html).not.toMatch(/meetingDonePill/);
    expect(ctx).not.toMatch(/meetingDonePill/);
  });

  it('stops parking the header on a done state', () => {
    expect(ctx).not.toMatch(/_setMeetingHeaderState\('done'\)/);
    expect(ctx).not.toMatch(/setTimeout\(\(\) => _setMeetingHeaderState\('idle'\), 10000\)/);
  });

  it('keeps the states the header still owns', () => {
    expect(html).toMatch(/meetingRecPill/);
    expect(html).toMatch(/meetingProcPill/);
    expect(ctx).toMatch(/const map = \{ idle: dot, recording: rec, processing: proc \}/);
  });

  it('leaves the View button on the notification that owns it', () => {
    expect(notify).toMatch(/actions: \[\{ id: 'view', label: 'View', primary: true \}\]/);
  });
});

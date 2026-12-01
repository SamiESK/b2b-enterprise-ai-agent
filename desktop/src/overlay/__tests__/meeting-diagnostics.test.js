import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const md = require_(path.join(DESKTOP, 'lib', 'meetingDiagnostics.js'));

/**
 * A MEETING MUST STAY EXPLAINABLE AFTER IT ENDS.
 *
 * quickmind.log is wiped at 500 KB, so a two-person call saved as twelve
 * attendees could not be diagnosed a day later. meetingDiagnostics keeps one
 * folder per meeting with the speaker pass's own trace, the screen
 * observations, the recorder's stats and (opt-in) the far-end audio. These
 * tests pin: what the console tap keeps and drops, that the tap restores the
 * console it found, the per-label histogram, audio retention, the retention
 * sweep, and finding a meeting's bundle again by id or by time.
 */

let tmp;
beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-diag-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const T0 = new Date('2026-09-25T14:13:33.032Z');

describe('the bundle', () => {
  it('is a folder named after the start instant, under meeting-diagnostics/', () => {
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 });
    expect(d.ok).toBe(true);
    expect(d.dir).toBe(path.join(tmp, md.DIR_NAME, '2026-09-25T14-13-33-032Z'));
    expect(md.startedAtOf('2026-09-25T14-13-33-032Z')).toBe(T0.getTime());
    expect(md.startedAtOf('junk')).toBeNull();
  });

  it('keeps meeting lines from the console and drops the rest, then restores the console', () => {
    const seen = [];
    const fake = { log: (...a) => seen.push(['log', a]), warn: (...a) => seen.push(['warn', a]), error: (...a) => seen.push(['error', a]), info: () => {}, debug: () => {} };
    const origLog = fake.log;
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0, console: fake });
    d.startCapture();
    fake.log('[localMeeting] diarization → 12 far-end speaker(s) from 40 regions');
    fake.error('[diarize-audio] merge m7+m2 r1.22 (d0.312 noise 0.089/0.256)');
    fake.warn('[meeting] speaker observations unavailable:', new Error('no helper'));
    fake.log('[apiClient] GET /api/health 200');           // not a meeting line
    fake.log('[strip:warn] [glass] push: qm-glass=false');   // not a meeting line
    d.stopCapture();
    fake.log('[localMeeting] after stop — must not be captured');

    expect(fake.log).toBe(origLog);                       // restored, not re-wrapped
    expect(seen.length).toBe(6);                           // every line still reached the console
    const log = readFileSync(path.join(d.dir, md.LOG_FILE), 'utf8');
    expect(log).toContain('12 far-end speaker(s)');
    expect(log).toContain('ERROR [diarize-audio] merge m7+m2');
    expect(log).toContain('WARN [meeting] speaker observations unavailable: Error: no helper');
    expect(log).not.toContain('apiClient');
    expect(log).not.toContain('qm-glass');
    expect(log).not.toContain('after stop');
    expect(log).toMatch(/^\[\d{4}-\d{2}-\d{2}T/m);           // timestamped
  });

  it('writes meta.json at finalize with everything noted along the way', () => {
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 });
    d.note({ engine: 'whisper', app: 'zoom' });
    d.log('a receipt written directly');
    d.finalize({ meetingId: 'm-1', stats: { diarization: { speakers: 12 } } });
    const meta = JSON.parse(readFileSync(path.join(d.dir, md.META_FILE), 'utf8'));
    expect(meta).toMatchObject({ startedAt: T0.toISOString(), engine: 'whisper', app: 'zoom', meetingId: 'm-1' });
    expect(meta.stats.diarization.speakers).toBe(12);
    expect(meta.finalizedAt).toBeTruthy();
    expect(readFileSync(path.join(d.dir, md.LOG_FILE), 'utf8')).toContain('a receipt written directly');
  });

  it('takes the far-end audio the recorder would delete, and says so', () => {
    const pcm = path.join(tmp, 'qm-meeting-1.pcm');
    writeFileSync(pcm, Buffer.alloc(3200));
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 });
    expect(d.retainAudio(pcm)).toBe(true);
    expect(existsSync(pcm)).toBe(false);
    expect(existsSync(path.join(d.dir, md.AUDIO_FILE))).toBe(true);
    expect(d.meta.audioRetained).toBe(true);
    expect(d.meta.audioBytes).toBe(3200);
    expect(d.retainAudio(path.join(tmp, 'missing.pcm'))).toBe(false);
  });

  it('copies the observations artifact in', () => {
    const obs = path.join(tmp, 'obs.ndjson');
    writeFileSync(obs, '{"t":1}\n');
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 });
    expect(d.attach(md.OBS_FILE, obs)).toBe(true);
    expect(readFileSync(path.join(d.dir, md.OBS_FILE), 'utf8')).toBe('{"t":1}\n');
    expect(d.attach(md.OBS_FILE, null)).toBe(false);
  });

  it('never throws without a writable location', () => {
    const d = md.createMeetingDiagnostics({ userDataDir: null, startedAt: T0 });
    expect(d.ok).toBe(false);
    expect(d.dir).toBeNull();
    d.startCapture(); d.log('x'); d.note({ a: 1 }); d.stopCapture();
    expect(d.retainAudio('/nope.pcm')).toBe(false);
    expect(d.finalize({})).toBeNull();
  });
});

describe('labelHistogram', () => {
  it('counts lines and seconds per label — the first read on an over-counted meeting', () => {
    const h = md.labelHistogram([
      { speaker: 'Me', start: 0, end: 4.5 },
      { speaker: 'Speaker 1', start: 5, end: 9 },
      { speaker: 'Speaker 1', start: 10, end: 12.25 },
      { speaker: 'Speaker 2', start: 12.3, end: 12.9 },
      { speaker: null, start: 1, end: 2 },
      { speaker: 'Speaker 3' },                              // no times: a line, no seconds
    ]);
    expect(h).toEqual({
      Me: { lines: 1, seconds: 4.5 },
      'Speaker 1': { lines: 2, seconds: 6.3 },
      'Speaker 2': { lines: 1, seconds: 0.6 },
      'Speaker 3': { lines: 1, seconds: 0 },
    });
    expect(md.labelHistogram(null)).toEqual({});
  });
});

describe('retention', () => {
  const mk = (daysAgo, withAudio) => {
    const at = new Date(Date.now() - daysAgo * 86400000);
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: at });
    d.finalize({});
    if (withAudio) writeFileSync(path.join(d.dir, md.AUDIO_FILE), 'pcm');
    return d.dir;
  };

  it('drops bundles past 30 days and audio past 7, keeps the rest', () => {
    const fresh = mk(1, true), week = mk(9, true), old = mk(31, true);
    const removed = md.pruneDiagnostics(tmp);
    expect(removed).toEqual({ bundles: 1, audio: 1, zips: 0 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(week)).toBe(true);
    expect(existsSync(path.join(week, md.AUDIO_FILE))).toBe(false);
    expect(existsSync(path.join(fresh, md.AUDIO_FILE))).toBe(true);
    // Idempotent — nothing left to remove.
    expect(md.pruneDiagnostics(tmp)).toEqual({ bundles: 0, audio: 0, zips: 0 });
  });

  it('drops a report zip when its audio would have gone (7 days), never a young one', () => {
    const young = mk(1, false), old = mk(9, false);
    writeFileSync(`${young}.zip`, 'z'); writeFileSync(`${old}.zip`, 'z');
    expect(md.pruneDiagnostics(tmp)).toEqual({ bundles: 0, audio: 0, zips: 1 });
    expect(existsSync(`${young}.zip`)).toBe(true);
    expect(existsSync(`${old}.zip`)).toBe(false);
    expect(existsSync(old)).toBe(true);   // the bundle itself stays until 30 days
  });

  it('wipeDiagnostics removes the whole folder', () => {
    mk(1, true);
    expect(md.wipeDiagnostics(tmp)).toBe(true);
    expect(existsSync(path.join(tmp, md.DIR_NAME))).toBe(false);
    expect(md.wipeDiagnostics(null)).toBe(false);
  });

  it('ignores folders it did not name, and a missing root', () => {
    mkdirSync(path.join(tmp, md.DIR_NAME, 'not-a-bundle'), { recursive: true });
    expect(md.pruneDiagnostics(tmp)).toEqual({ bundles: 0, audio: 0, zips: 0 });
    expect(existsSync(path.join(tmp, md.DIR_NAME, 'not-a-bundle'))).toBe(true);
    expect(md.pruneDiagnostics(path.join(tmp, 'nowhere'))).toEqual({ bundles: 0, audio: 0, zips: 0 });
    expect(md.pruneDiagnostics(null)).toEqual({ bundles: 0, audio: 0, zips: 0 });
  });
});

describe('finding a saved meeting\'s bundle', () => {
  it('by the server meeting id when meta carries it', () => {
    const a = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 }); a.finalize({ meetingId: 'aaa' });
    const b = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: new Date(T0.getTime() + 3600000) }); b.finalize({ meetingId: 'bbb' });
    expect(md.findBundle(tmp, { meetingId: 'bbb' })).toBe(b.dir);
    expect(md.findBundle(tmp, { meetingId: 'aaa' })).toBe(a.dir);
  });

  it('by nearest start time within two minutes when the id is unknown (a pending save)', () => {
    const a = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 }); a.finalize({});
    expect(md.findBundle(tmp, { meetingId: 'unknown', startedAt: new Date(T0.getTime() + 40000).toISOString() })).toBe(a.dir);
    expect(md.findBundle(tmp, { startedAt: new Date(T0.getTime() + 10 * 60000).toISOString() })).toBeNull();
    expect(md.findBundle(tmp, {})).toBeNull();
    expect(md.findBundle(null, { meetingId: 'aaa' })).toBeNull();
  });
});

describe('exportBundle', () => {
  it('zips the folder with the tool it is given and reports audio and size', async () => {
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 });
    d.log('line'); d.finalize({ meetingId: 'm' });
    writeFileSync(path.join(d.dir, md.AUDIO_FILE), Buffer.alloc(10));
    const calls = [];
    const zip = async (dir, zipPath) => { calls.push([dir, zipPath]); writeFileSync(zipPath, 'zip'); return zipPath; };
    const r = await md.exportBundle(tmp, { meetingId: 'm' }, { zip });
    expect(calls).toEqual([[d.dir, `${d.dir}.zip`]]);
    expect(r.zipPath).toBe(`${d.dir}.zip`);
    expect(r.hasAudio).toBe(true);
    expect(r.bytes).toBeGreaterThan(10);
  });

  it('falls back to the folder when zipping fails, and is null for an unknown meeting', async () => {
    const d = md.createMeetingDiagnostics({ userDataDir: tmp, startedAt: T0 }); d.finalize({ meetingId: 'm' });
    const r = await md.exportBundle(tmp, { meetingId: 'm' }, { zip: async () => null });
    expect(r.dir).toBe(d.dir);
    expect(r.zipPath).toBeNull();
    expect(r.hasAudio).toBe(false);
    expect(await md.exportBundle(tmp, { meetingId: 'zzz' }, { zip: async () => null })).toBeNull();
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');


describe('the on-device engine', () => {
  const lms = read('lib/localMeetingStream.js');

  it('bounds the regions once, in a shared step, for the live tick and the stop pass', () => {
    expect(lms).toContain('_boundRegions(regions, { live = false } = {}) {');
    expect(lms.split('this._boundRegions(').length - 1).toBe(5);
    const stop = lms.slice(lms.indexOf('async _diarizeFromDump('), lms.indexOf('async _runDiarizeSidecar('));
    expect(stop).toContain("const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final');");
    expect(stop.indexOf('this._boundRegions(raw)')).toBeLessThan(stop.indexOf('resegmentBySpeaker(others, regions, off)'));
    const live = lms.slice(lms.indexOf('async _liveDiarTick('), lms.indexOf('getStats()'));
    expect(live.indexOf('this._boundRegions(raw, { live: true })')).toBeLessThan(live.indexOf('this._labelFromRegions(others, regions)'));
  });

  it('caps at the roster the poller observed and merges by the sidecar voiceprints', () => {
    const fn = cutBetween(lms, '_boundRegions(regions, { live = false } = {})', '_labelFromRegions(others, regions) {');
    expect(fn).toContain('rosterFromParticipants(this._observations.participants())');
    expect(fn).toMatch(/boundSpeakers\(regions, \{ centroids: repair && \(repair\.splits\.length \|\| repair\.merges\.length\) \? null : this\._lastCentroids, maxSpeakers: roster \}\)/);
    expect(lms).toContain('this._lastCentroids = Array.isArray(msg.centroids) ? msg.centroids : null;');
  });

  it('writes the receipt and carries the outcome into the stop stats (→ the diagnostic bundle)', () => {
    expect(lms).toContain('console.log(`[localMeeting] ${out.receipt}`)');
    expect(lms).toContain('bounds: diar.bounds || null');
    expect(lms).toContain("this._lastCentroids = null; this._lastBounds = null; this._liveBoundsSig = null;");
  });
});

describe('the sidecar', () => {
  it('emits one voiceprint per speaker next to the regions', () => {
    const src = read('native/whisper-transcriber/diarize-audio.js');
    expect(src).toContain("centroids: r.centroids || null");
    expect(src).toMatch(/centroids\.push\(vecs\.length \? Array\.from\(_sc\.centroid\(vecs, w\)/);
  });
});

describe('the cloud engine', () => {
  const ms = read('lib/meetingStream.js');
  it('bounds Deepgram\'s Speaker-N labels in both stream modes, before the names are voted', () => {
    expect(ms.split('_boundCloudSpeakers(_dedupeSegments(').length - 1).toBe(2);
    for (const marker of ['Stopped — single mixed stream', 'Stopped — ${allSegments.length} total segments']) {
      const i = ms.indexOf(marker);
      expect(i, marker).toBeGreaterThan(-1);
      const before = ms.slice(Math.max(0, i - 1200), i);
      expect(before).toContain('_boundCloudSpeakers(');
    }
    const fn = ms.slice(ms.indexOf('function _boundCloudSpeakers('), ms.indexOf('function _pickMeSpeaker('));
    expect(fn).toContain('boundSpeakers(anon, { maxSpeakers: roster })');
    expect(fn).toMatch(/\/\^Speaker \(\\d\+\)\$\//);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

/**
 * THE BOUNDS SIT BETWEEN THE CLUSTERER AND THE WORDS, IN EVERY ENGINE, LIVE
 * AND AT STOP.
 *
 * lib/speakerBounds.js is pure and tested on its own. What has to hold here is
 * where it runs: the on-device engine applies it to the sidecar's regions both
 * in the live tick and in the authoritative stop pass (through ONE method, so
 * the two cannot disagree), the sidecar hands over the voiceprints the merge
 * decision uses, and the cloud engine applies the same rules to Deepgram's
 * Speaker-N labels before names are voted.
 */

describe('the on-device engine', () => {
  const lms = read('lib/localMeetingStream.js');

  it('bounds the regions once, in a shared step, for the live tick and the stop pass', () => {
    expect(lms).toContain('_boundRegions(regions, { live = false } = {}) {');   // the one definition
    // Five callers, one step: the live tick, a chunk (docs/adr/0026), the stop
    // pass whole or chunked, and the stop pass's fallback to the last live
    // answer when the final pass is empty.
    expect(lms.split('this._boundRegions(').length - 1).toBe(5);
    // stop pass: raw sidecar regions → bounded → resegmentBySpeaker
    const stop = lms.slice(lms.indexOf('async _diarizeFromDump('), lms.indexOf('async _runDiarizeSidecar('));
    expect(stop).toContain("const raw = await this._runDiarizeSidecar(pcmPath, models, null, 'final');");
    expect(stop.indexOf('this._boundRegions(raw)')).toBeLessThan(stop.indexOf('resegmentBySpeaker(others, regions, off)'));
    // live tick: same order
    const live = lms.slice(lms.indexOf('async _liveDiarTick('), lms.indexOf('getStats()'));
    expect(live.indexOf('this._boundRegions(raw, { live: true })')).toBeLessThan(live.indexOf('this._labelFromRegions(others, regions)'));
  });

  it('caps at the roster the poller observed and merges by the sidecar voiceprints', () => {
    const fn = lms.slice(lms.indexOf('_boundRegions(regions, { live = false } = {})'), lms.indexOf('/** The LIVE relabel payload'));
    expect(fn).toContain('rosterFromParticipants(this._observations.participants())');
    // After a screen repair the region ids are renumbered, so the sidecar's
    // per-id centroids no longer apply and the merge falls back to time.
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
    expect(fn).toMatch(/\/\^Speaker \(\\d\+\)\$\//);            // only anonymous labels are touched
  });
});

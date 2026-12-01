import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const { estimateProcessingMs, addProcessingSample, SAMPLE_MAX, MIN_MS, MAX_MS } =
  createRequire(import.meta.url)(path.join(D, 'lib/processingEstimate.js'));

const MIN = 60_000;

/**
 * "Can we also add an estimated time for completion of processing?"
 * The estimate learns from this machine's own past write-ups; before it has
 * any, it starts from a guess that grows with the meeting's length.
 */
describe('estimating the write-up', () => {
  it('starts from a guess that grows with the meeting', () => {
    const short = estimateProcessingMs(5 * MIN, []);
    const long = estimateProcessingMs(60 * MIN, []);
    expect(long).toBeGreaterThan(short);
    expect(short).toBeGreaterThanOrEqual(MIN_MS);
  });

  it('learns this machine\'s pace from past meetings', () => {
    // Every past meeting took 2 s per weighted minute (5 fixed + its length).
    const samples = [10, 30, 60].map((m) => ({ meetingMs: m * MIN, ms: 2000 * (5 + m) }));
    expect(estimateProcessingMs(45 * MIN, samples)).toBe(2000 * 50);
  });

  it('one stalled write-up does not skew the next estimate', () => {
    const steady = [20, 20, 20, 20].map((m) => ({ meetingMs: m * MIN, ms: 50_000 }));
    const withStall = [...steady, { meetingMs: 20 * MIN, ms: 40 * MIN }];
    expect(estimateProcessingMs(20 * MIN, withStall)).toBe(estimateProcessingMs(20 * MIN, steady));
  });

  it('stays within sane bounds and ignores junk samples', () => {
    expect(estimateProcessingMs(0, [{ meetingMs: 0, ms: 1 }])).toBe(MIN_MS);
    expect(estimateProcessingMs(10 * 60 * MIN, [{ meetingMs: MIN, ms: 30 * MIN }])).toBe(MAX_MS);
    expect(estimateProcessingMs(10 * MIN, [null, { ms: 'x' }, { meetingMs: -1, ms: 5 }]))
      .toBe(estimateProcessingMs(10 * MIN, []));
  });

  it('keeps only the newest samples', () => {
    let list = [];
    for (let i = 0; i < SAMPLE_MAX + 3; i++) list = addProcessingSample(list, i * MIN, 30_000 + i);
    expect(list).toHaveLength(SAMPLE_MAX);
    expect(list[list.length - 1]).toEqual({ meetingMs: (SAMPLE_MAX + 2) * MIN, ms: 30_000 + SAMPLE_MAX + 2 });
    expect(addProcessingSample(list, 5 * MIN, 0)).toHaveLength(SAMPLE_MAX);   // a zero-length wait is not a sample
  });
});

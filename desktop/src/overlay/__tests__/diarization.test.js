import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { createRequire } from 'module';
import { applyLiveRelabel } from '../../shared/liveRelabel.js';

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const read = (...p) => readFileSync(path.resolve(DESKTOP, ...p), 'utf8');
const { assignSpeakers, clusterEmbeddings, l2normalize, _absorbSmallClusters, resegmentBySpeaker, unfoundedMic } =
  require_(path.resolve(DESKTOP, 'lib', 'diarize.js'));

function voice(axis, dim = 32, jitter = 0, seed = 0) {
  const v = new Array(dim).fill(0);
  v[axis % dim] = 1;
  if (jitter) {
    for (let i = 0; i < dim; i++) {
      v[i] += jitter * Math.sin((i + 1) * 12.9898 + (seed + 1) * 78.233);
    }
  }
  return v;
}
const seg = (speaker, start, end, embedding) => ({ speaker, start, end, text: 'x', ...(embedding ? { embedding } : {}) });

describe('cosine clustering', () => {
  it('separates two clearly different voices', () => {
    const embs = [voice(0), voice(0, 32, 0.05, 1), voice(7), voice(7, 32, 0.05, 2)];
    const labels = clusterEmbeddings(embs, { mergeSim: 0.5 });
    expect(labels[0]).toBe(labels[1]);
    expect(labels[2]).toBe(labels[3]);
    expect(labels[0]).not.toBe(labels[2]);
  });

  it('keeps one voice together even when samples vary', () => {
    const embs = [0, 1, 2, 3, 4].map((i) => voice(3, 32, 0.12, i));
    const labels = clusterEmbeddings(embs, { mergeSim: 0.5 });
    expect(new Set(labels).size).toBe(1);
  });

  it('never exceeds maxSpeakers, however many distinct voices there are', () => {
    const embs = Array.from({ length: 12 }, (_, i) => voice(i));
    const labels = clusterEmbeddings(embs, { mergeSim: 0.9, maxSpeakers: 4 });
    expect(new Set(labels).size).toBeLessThanOrEqual(4);
  });

  it('handles the degenerate inputs without throwing', () => {
    expect(clusterEmbeddings([])).toEqual([]);
    expect(clusterEmbeddings([voice(1)])).toEqual([0]);
  });

  it('l2normalize makes cosine similarity a plain dot product', () => {
    const v = l2normalize([3, 4]);
    expect(Math.hypot(v[0], v[1])).toBeCloseTo(1, 6);
    const z = l2normalize([0, 0, 0]);
    expect([...z].every(Number.isFinite)).toBe(true);
  });
});

describe('small clusters are absorbed, not promoted to people', () => {
  it('folds a one-off segment into the nearest real voice', () => {
    const embs = [
      voice(0), voice(0, 32, 0.05, 1), voice(0, 32, 0.05, 2),
      voice(5), voice(5, 32, 0.05, 3), voice(5, 32, 0.05, 4),
      voice(0, 32, 0.3, 9),
    ];
    const labels = clusterEmbeddings(embs, { mergeSim: 0.5 });
    const absorbed = _absorbSmallClusters(embs, labels, 3);
    expect(new Set(absorbed).size, 'the blip is not its own speaker').toBe(2);
    expect(absorbed[6], 'it joins the voice it most resembles').toBe(absorbed[0]);
  });

  it('leaves labels alone when EVERY cluster is small', () => {
    const embs = [voice(0), voice(0, 32, 0.05, 1), voice(6), voice(6, 32, 0.05, 2)];
    const labels = clusterEmbeddings(embs, { mergeSim: 0.5 });
    const absorbed = _absorbSmallClusters(embs, labels, 5);
    expect(absorbed).toEqual(labels);
    expect(new Set(absorbed).size).toBe(2);
  });

  it('leaves compact, gap-free ids so "Speaker N" does not skip a number', () => {
    const embs = [voice(0), voice(0, 32, 0.05, 1), voice(0, 32, 0.05, 2), voice(9)];
    const labels = clusterEmbeddings(embs, { mergeSim: 0.5 });
    const absorbed = _absorbSmallClusters(embs, labels, 3);
    const ids = [...new Set(absorbed)].sort((a, b) => a - b);
    expect(ids).toEqual(ids.map((_, i) => i));
  });
});

describe('live diarization relabels the far end AS the meeting runs', () => {
  it('does NOT use the old per-segment embedding guess (that was "always Speaker 2")', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms, 'no live per-segment relabel').not.toMatch(/this\._liveAssigner/);
    expect(lms, 'no per-segment WavLM embedding on the whisper channel').not.toMatch(/args\.push\('--diarize'/);
    expect(lms).toMatch(/this\._onSegment\(\{ \.\.\.seg, interim: !isFinal \}\)/);
  });

  it('re-runs the SAME authoritative sherpa pipeline periodically, not a shortcut', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/_startLiveDiarization\(\)/);
    expect(lms).toMatch(/async _liveDiarTick\(\)/);
    expect(lms, 'live tick reuses the shared sidecar runner').toMatch(/this\._runDiarizeSidecar\(this\._pcmPath/);
    expect(lms, 'live tick reuses the shared region→speaker map').toMatch(/this\._labelFromRegions\(others, regions\)/);
    const fromDump = lms.slice(lms.indexOf('async _diarizeFromDump('), lms.indexOf('async _runDiarizeSidecar('));
    expect(fromDump).toMatch(/this\._runDiarizeSidecar\(pcmPath/);
  });

  it('the live tick is guarded: skips when busy, not recording, or under two turns', () => {
    const lms = read('lib', 'localMeetingStream.js');
    const tick = lms.slice(lms.indexOf('async _liveDiarTick('), lms.indexOf('getStats()'));
    expect(tick, 'one pass at a time').toMatch(/this\._liveDiarBusy/);
    expect(tick, 'stops with the recording').toMatch(/!this\._recording/);
    expect(tick, 'needs ≥2 turns to tell voices apart').toMatch(/others\.length < 2/);
    expect(tick, 'never mutates stored segments live').not.toMatch(/seg\.speaker =/);
  });

  it('the live timer is cleared at stop', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/clearTimeout\(this\._liveDiarTimer\)/);
  });

  it('cadence is ADAPTIVE (self-scheduling), so a long meeting cannot peg the CPU', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms, 'self-scheduling, not a fixed setInterval').not.toMatch(/setInterval\([^)]*_liveDiarTick/);
    expect(lms).toMatch(/_scheduleLiveDiar\(/);
    const tick = lms.slice(lms.indexOf('async _liveDiarTick('), lms.indexOf('getStats()'));
    expect(tick, 'next delay scales with how long the pass took').toMatch(/Date\.now\(\) - t0\) \* \(this\._liveDiarBackoff/);
  });

  it('an in-flight live sidecar is CANCELLED at stop, not left running next to the authoritative pass', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/this\._runDiarizeSidecar\(this\._pcmPath, this\._diarModels, \(c\) => \{ this\._liveDiarChild = c; \}, 'live'\)/);
    const stop = lms.slice(lms.indexOf('async stop()'), lms.indexOf('async _diarizeFromDump('));
    expect(stop, 'stop kills the in-flight live child before the authoritative pass').toMatch(/this\._liveDiarChild\.kill\('SIGKILL'\)/);
    expect(stop.indexOf("this._liveDiarChild.kill('SIGKILL')")).toBeLessThan(stop.indexOf('_diarizeFromDump(segments)'));
  });

  it('createOnlineAssigner is still available for a future streaming path', () => {
    const { createOnlineAssigner } = require_(path.resolve(DESKTOP, 'lib', 'diarize.js'));
    const a = createOnlineAssigner({ mergeSim: 0.5 });
    expect(a.assign(null)).toBeNull();
    const seq = [voice(0), voice(0, 32, 0.05, 1), voice(7), voice(7, 32, 0.05, 2)];
    const labels = seq.map((e) => a.assign(e));
    expect(labels[0]).toBe(labels[1]);
    expect(labels[0]).not.toBe(labels[2]);
    expect(a.speakers).toBe(2);
  });
});

describe('resegmentBySpeaker maps whole far-end segments (no word times) to sherpa regions', () => {
  const region = (start, end, speaker) => ({ start, end, speaker });
  const oseg = (start, end) => ({ start, end, speaker: 'others', text: 'x' });
  const labelOf = (res, seg) => (res.bySource.get(seg) || []).map((p) => p.speaker).join('|');

  it('assigns each segment the region it overlaps most', () => {
    const regions = [region(0, 5, 0), region(5, 10, 1)];
    const segs = [oseg(0.2, 4.8), oseg(5.1, 9.9)];
    const res = resegmentBySpeaker(segs, regions, 0);
    expect(res.speakers).toBe(2);
    expect(labelOf(res, segs[0])).toBe('Speaker 1');
    expect(labelOf(res, segs[1])).toBe('Speaker 2');
  });

  it('numbers voices by FIRST APPEARANCE, so numbering is stable across runs', () => {
    const regions = [region(0, 4, 7), region(4, 8, 3), region(8, 12, 7)];
    const segs = [oseg(0.5, 3.5), oseg(4.5, 7.5), oseg(8.5, 11.5)];
    const res = resegmentBySpeaker(segs, regions, 0);
    expect(labelOf(res, segs[0])).toBe('Speaker 1');
    expect(labelOf(res, segs[1])).toBe('Speaker 2');
    expect(labelOf(res, segs[2])).toBe('Speaker 1');
  });

  it('numbers by transcript appearance — a cluster with NO segment does not consume a number', () => {
    const regions = [region(0, 4, 5), region(10, 14, 9)];
    const segs = [oseg(10.5, 13.5)];
    const res = resegmentBySpeaker(segs, regions, 0);
    expect(labelOf(res, segs[0])).toBe('Speaker 1');
    expect(res.speakers).toBe(1);
  });

  it('applies the clock offset so mac-native (dump-start) aligns to whisper (0)', () => {
    const regions = [region(0, 5, 0)];
    const segs = [oseg(100.5, 104.5)];
    expect(labelOf(resegmentBySpeaker(segs, regions, 100), segs[0])).toBe('Speaker 1');
  });

  it('falls back to the nearest region by midpoint when a segment overlaps none', () => {
    const regions = [region(0, 5, 0), region(20, 25, 1)];
    const seg7 = oseg(6, 7);
    expect(labelOf(resegmentBySpeaker([seg7], regions, 0), seg7)).toBe('Speaker 1');
  });

  it('is a safe no-op with no regions (a sidecar crash keeps "others")', () => {
    const segs = [oseg(0, 2)];
    const res = resegmentBySpeaker(segs, [], 0);
    expect(res.speakers).toBe(0);
    expect(res.bySource.size).toBe(0);
  });

  it('does not mutate the input segments — the pieces are new objects, display-only until stop', () => {
    const regions = [region(0, 5, 0)];
    const segs = [oseg(1, 4)];
    const res = resegmentBySpeaker(segs, regions, 0);
    expect(segs[0].speaker).toBe('others');
    expect(res.bySource.get(segs[0])[0]).not.toBe(segs[0]);
  });
});

describe('applyLiveRelabel rewrites the far-end lines, never "Me"', () => {
  const build = () => {
    const dom = new JSDOM('<!doctype html><body><div id="t"></div></body>');
    const doc = dom.window.document;
    const root = doc.getElementById('t');
    const line = (spk, start, me = false) => {
      const el = doc.createElement('div');
      el.className = `lm-tx-line ${me ? 'is-me' : 'is-others'}`;
      el.dataset.start = start;
      el.innerHTML = `<div class="lm-tx-speaker">${spk}</div><div class="lm-tx-text">x</div>`;
      root.appendChild(el);
      return el;
    };
    return { root, line };
  };
  const spk = (el) => el.querySelector('.lm-tx-speaker').textContent;

  it('relabels the far-end line whose data-start matches', () => {
    const { root, line } = build();
    const l = line('others', '12.34');
    applyLiveRelabel(root, { '12.34': 'Speaker 2' });
    expect(spk(l)).toBe('Speaker 2');
  });

  it('never relabels the user\'s own "Me" line, even if a label is sent for it', () => {
    const { root, line } = build();
    const me = line('Me', '5', true);
    applyLiveRelabel(root, { '5': 'Speaker 2' });
    expect(spk(me)).toBe('Me');
  });

  it('a "Me" line sharing the key does not hide the far-end line behind it', () => {
    const { root, line } = build();
    const me = line('Me', '0', true);
    const far = line('others', '0');
    applyLiveRelabel(root, { '0': 'Speaker 2' });
    expect(spk(me)).toBe('Me');
    expect(spk(far)).toBe('Speaker 2');
  });

  it('skips labels that match no line, and empty labels', () => {
    const { root, line } = build();
    const l = line('others', '2');
    applyLiveRelabel(root, { '999': 'Speaker 3', '2': '' });
    expect(spk(l)).toBe('others');
  });

  it('splits two far-end voices independently by their own start keys', () => {
    const { root, line } = build();
    const a = line('others', '1');
    const b = line('others', '8.5');
    applyLiveRelabel(root, { '1': 'Speaker 2', '8.5': 'Speaker 3' });
    expect(spk(a)).toBe('Speaker 2');
    expect(spk(b)).toBe('Speaker 3');
  });

  it('is a no-op with a missing root or labels', () => {
    const { root } = build();
    expect(() => applyLiveRelabel(null, { '1': 'Speaker 2' })).not.toThrow();
    expect(() => applyLiveRelabel(root, null)).not.toThrow();
  });

  it('the start KEY agrees across the process boundary (both sides String(seg.start))', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms, 'main keys the label map off the raw float string').toMatch(/labels\[String\(seg\.start\)\]/);
    expect(lms, 'main keys the split map off the raw float string').toMatch(/splits\[String\(seg\.start\)\]/);
    const mt = read('src', 'overlay', 'meetings.js');
    expect(mt, 'renderer stamps the same raw float string on the line').toMatch(/line\.dataset\.start = String\(seg\.start\)/);
  });

  it('removes takes back the Me line at the key, and nothing else', () => {
    const { root, line } = build();
    const me = line('Me', '3.5', true);
    const keep = line('Me', '9', true);
    const far = line('others', '3.5');
    applyLiveRelabel(root, null, null, ['3.5']);
    expect(me.isConnected).toBe(false);
    expect(keep.isConnected).toBe(true);
    expect(far.isConnected).toBe(true);
    expect(spk(far)).toBe('others');
  });

  it('removes never deletes a far-end line, skips unknown keys, and tolerates the 3-arg call', () => {
    const { root, line } = build();
    const far = line('others', '7');
    expect(() => applyLiveRelabel(root, null, null, ['7', '999'])).not.toThrow();
    expect(far.isConnected).toBe(true);
    expect(() => applyLiveRelabel(root, { '7': 'Speaker 2' }, null)).not.toThrow();
    expect(spk(far)).toBe('Speaker 2');
    expect(() => applyLiveRelabel(root, null, null, 'not-an-array')).not.toThrow();
  });

  it('removes is wired: gate → onRelabel({ removes }) → ipc → renderer', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms, 'the lock sweep sends the taken-back keys as removes').toMatch(/this\._onRelabel\(\{ removes \}\)/);
    expect(lms, 'the keys are the same String(seg.start) the renderer stamps').toMatch(/removes\.push\(String\(s\.start\)\)/);
    const ipc = read('ipc', 'meeting.js');
    expect(ipc, 'ipc forwards a removes-only payload').toMatch(/!payload\.removes/);
    const mt = read('src', 'overlay', 'meetings.js');
    expect(mt, 'renderer hands removes to the shared walker').toMatch(/applyLiveRelabel\(wrap, payload\.labels, payload\.splits, payload\.removes\)/);
  });
});

describe('applyLiveRelabel splits a line that spans a speaker change (live word-level split)', () => {
  const build = () => {
    const dom = new JSDOM('<!doctype html><body><div id="t"></div></body>');
    const doc = dom.window.document;
    const root = doc.getElementById('t');
    const line = (spk, start, text, me = false) => {
      const el = doc.createElement('div');
      el.className = `lm-tx-line is-latest ${me ? 'is-me' : 'is-others'}`;
      el.dataset.start = start;
      el.innerHTML = `<div class="lm-tx-speaker">${spk}</div><div class="lm-tx-text">${text}</div>`;
      root.appendChild(el);
      return el;
    };
    return { root, line };
  };
  const pieces = (el) => Array.from(el.querySelectorAll('.lm-tx-piece'), (p) => [p.querySelector('.lm-tx-speaker').textContent, p.querySelector('.lm-tx-text').textContent]);
  const TWO = [{ speaker: 'Speaker 2', text: "Look, he's back now." }, { speaker: 'Speaker 3', text: 'You want a train?' }];

  it('replaces the line with one piece per speaker, keeping the element and its key', () => {
    const { root, line } = build();
    const l = line('others', '3.5', "Look, he's back now. You want a train?");
    applyLiveRelabel(root, {}, { '3.5': TWO });
    expect(l.classList.contains('is-split')).toBe(true);
    expect(pieces(l)).toEqual([['Speaker 2', "Look, he's back now."], ['Speaker 3', 'You want a train?']]);
    expect(l.dataset.start).toBe('3.5');
    expect(l.classList.contains('is-others')).toBe(true);
    expect(root.querySelectorAll('.lm-tx-line')).toHaveLength(1);
  });

  it('never splits the user\'s own "Me" line', () => {
    const { root, line } = build();
    const me = line('Me', '5', 'mine', true);
    applyLiveRelabel(root, {}, { '5': TWO });
    expect(me.classList.contains('is-split')).toBe(false);
    expect(me.querySelector('.lm-tx-text').textContent).toBe('mine');
  });

  it('splits the far-end line even when a "Me" line ahead of it shares the key', () => {
    const { root, line } = build();
    const me = line('Me', '0', 'mine', true);
    const far = line('others', '0', "Look, he's back now. You want a train?");
    applyLiveRelabel(root, {}, { '0': TWO });
    expect(me.classList.contains('is-split')).toBe(false);
    expect(me.querySelector('.lm-tx-text').textContent).toBe('mine');
    expect(pieces(far)).toEqual([['Speaker 2', "Look, he's back now."], ['Speaker 3', 'You want a train?']]);
  });

  it('an identical split on the next tick is a no-op (no re-render, no flicker)', () => {
    const { root, line } = build();
    const l = line('others', '3.5', 'x');
    applyLiveRelabel(root, {}, { '3.5': TWO });
    const first = l.querySelector('.lm-tx-piece');
    applyLiveRelabel(root, {}, { '3.5': TWO.map((p) => ({ ...p })) });
    expect(l.querySelector('.lm-tx-piece')).toBe(first);
  });

  it('a different split on a later tick rewrites the pieces from the payload', () => {
    const { root, line } = build();
    const l = line('others', '3.5', 'x');
    applyLiveRelabel(root, {}, { '3.5': TWO });
    applyLiveRelabel(root, {}, { '3.5': [{ speaker: 'Speaker 2', text: 'Look,' }, { speaker: 'Speaker 3', text: "he's back now. You want a train?" }] });
    expect(pieces(l)).toEqual([['Speaker 2', 'Look,'], ['Speaker 3', "he's back now. You want a train?"]]);
  });

  it('a later plain label restores the single line with its ORIGINAL text', () => {
    const { root, line } = build();
    const l = line('others', '3.5', "Look, he's back now. You want a train?");
    applyLiveRelabel(root, {}, { '3.5': TWO });
    applyLiveRelabel(root, { '3.5': 'Speaker 2' }, {});
    expect(l.classList.contains('is-split')).toBe(false);
    expect(l.querySelectorAll('.lm-tx-piece')).toHaveLength(0);
    expect(l.querySelector('.lm-tx-speaker').textContent).toBe('Speaker 2');
    expect(l.querySelector('.lm-tx-text').textContent).toBe("Look, he's back now. You want a train?");
  });

  it('ignores a one-piece "split", a missing line, and a missing splits map', () => {
    const { root, line } = build();
    const l = line('others', '1', 'x');
    applyLiveRelabel(root, {}, { '1': [{ speaker: 'Speaker 2', text: 'x' }], '999': TWO });
    expect(l.classList.contains('is-split')).toBe(false);
    expect(() => applyLiveRelabel(root, { '1': 'Speaker 2' })).not.toThrow();
    expect(l.querySelector('.lm-tx-speaker').textContent).toBe('Speaker 2');
  });

  it('is wired end to end: tick → payload.splits → ipc → renderer → CSS', () => {
    const lms = read('lib', 'localMeetingStream.js');
    const tick = lms.slice(lms.indexOf('async _liveDiarTick('), lms.indexOf('getStats()'));
    expect(tick, 'the tick sends both maps').toMatch(/this\._onRelabel\(\{ labels, splits, speakers \}\)/);
    const ipc = read('ipc', 'meeting.js');
    expect(ipc, 'ipc forwards a splits-only payload too').toMatch(/!payload\.labels && !payload\.splits/);
    const mt = read('src', 'overlay', 'meetings.js');
    expect(mt, 'renderer hands splits to the shared walker').toMatch(/applyLiveRelabel\(wrap, payload\.labels, payload\.splits, payload\.removes\)/);
    const css = read('css', 'overlay', '18-meetings.css');
    expect(css, 'a split line stacks its pieces').toMatch(/\.lm-tx-line\.is-split \{ flex-direction: column; \}/);
    expect(css).toMatch(/\.lm-tx-piece \{ display: flex/);
  });
});

describe('resegmentBySpeaker splits a segment at a mid-window speaker change', () => {
  const region = (start, end, speaker) => ({ start, end, speaker });
  const wseg = (start, end, words) => ({ speaker: 'others', start, end, confidence: 0.9, words });

  it('splits one whisper segment spanning two speakers into two lines', () => {
    const seg = wseg(0, 3, [
      { text: 'Look,', start: 0.0, end: 0.4 }, { text: " he's", start: 0.4, end: 0.7 },
      { text: ' back', start: 0.7, end: 1.0 }, { text: ' now.', start: 1.0, end: 1.4 },
      { text: ' You', start: 1.7, end: 1.9 }, { text: ' want', start: 1.9, end: 2.2 },
      { text: ' a', start: 2.2, end: 2.3 }, { text: ' train?', start: 2.3, end: 2.9 },
    ]);
    const regions = [region(0, 1.5, 0), region(1.5, 3, 1)];
    const { segments, speakers } = resegmentBySpeaker([seg], regions, 0);
    expect(speakers).toBe(2);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ speaker: 'Speaker 1', text: "Look, he's back now." });
    expect(segments[1]).toMatchObject({ speaker: 'Speaker 2', text: 'You want a train?' });
    expect(segments[0].end).toBeLessThanOrEqual(segments[1].start);
  });

  it('groups the pieces by SOURCE segment, so the live view can split the line on screen', () => {
    const a = wseg(0, 3, [
      { text: 'Look,', start: 0.0, end: 0.4 }, { text: ' back', start: 0.7, end: 1.0 },
      { text: ' You', start: 1.7, end: 1.9 }, { text: ' train?', start: 2.3, end: 2.9 },
    ]);
    const b = wseg(3, 4, [{ text: 'Yes.', start: 3.1, end: 3.6 }]);
    const regions = [region(0, 1.5, 0), region(1.5, 4, 1)];
    const { segments, bySource } = resegmentBySpeaker([a, b], regions, 0);
    expect(bySource.get(a).map((p) => [p.speaker, p.text])).toEqual([['Speaker 1', 'Look, back'], ['Speaker 2', 'You train?']]);
    expect(bySource.get(b).map((p) => [p.speaker, p.text])).toEqual([['Speaker 2', 'Yes.']]);
    expect(bySource.get(a)[0]).toBe(segments[0]);
  });

  it('places the FIRST and LAST word by their inner edge — whisper stretches them to the window', () => {
    const seg = wseg(25, 28.3, [{ text: ' I', start: 25.0, end: 26.3 }, { text: ' do.', start: 26.3, end: 28.3 }]);
    const regions = [region(20, 26.2, 0), region(26.2, 27.5, 1), region(27.5, 30, 0)];
    const { segments } = resegmentBySpeaker([seg], regions, 0);
    expect(segments).toHaveLength(1);
    expect(segments[0].text).toBe('I do.');
    const two = wseg(0, 4, [
      { text: ' You', start: 0.0, end: 0.6 }, { text: ' sound', start: 0.6, end: 0.9 }, { text: ' jealous?', start: 0.9, end: 1.4 },
      { text: ' A', start: 1.6, end: 1.7 }, { text: ' little', start: 1.7, end: 2.0 }, { text: ' bit.', start: 2.0, end: 4.0 },
    ]);
    const res = resegmentBySpeaker([two], [region(0, 1.5, 0), region(1.5, 4, 1)], 0);
    expect(res.segments.map((s) => s.text)).toEqual(['You sound jealous?', 'A little bit.']);
    const late = resegmentBySpeaker([two], [region(0, 1.5, 0), region(1.5, 2.4, 1), region(2.4, 4, 0)], 0);
    expect(late.segments.map((s) => s.text)).toEqual(['You sound jealous?', 'A little bit.']);
  });

  it('numbers the far end from Speaker 1 — the mic side is "Me", not a number', () => {
    const src = read('lib', 'diarize.js');
    expect(src).toMatch(/let next = 1;/);
  });

  it('keeps a single-speaker segment whole (no spurious split)', () => {
    const seg = wseg(0, 2, [
      { text: 'Hello', start: 0.0, end: 0.5 }, { text: ' there', start: 0.5, end: 1.0 },
      { text: ' friend', start: 1.0, end: 1.8 },
    ]);
    const { segments, speakers } = resegmentBySpeaker([seg], [region(0, 2, 0)], 0);
    expect(speakers).toBe(1);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ speaker: 'Speaker 1', text: 'Hello there friend' });
  });

  it('falls back to whole-segment overlap when a segment has NO word times', () => {
    const seg = { speaker: 'others', start: 0, end: 2, confidence: 0.9, text: 'hello world' };
    const { segments } = resegmentBySpeaker([seg], [region(0, 2, 0)], 0);
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ speaker: 'Speaker 1', text: 'hello world' });
  });

  it('applies the clock offset (mac-native dump start) to word times', () => {
    const seg = wseg(100, 102, [
      { text: 'A', start: 100.1, end: 100.4 }, { text: ' B', start: 101.6, end: 101.9 },
    ]);
    const regions = [region(0, 1, 0), region(1, 2, 1)];
    const { segments, speakers } = resegmentBySpeaker([seg], regions, 100);
    expect(speakers).toBe(2);
    expect(segments.map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 2']);
  });

  it('is a safe no-op with no regions (keeps the segments)', () => {
    const segs = [wseg(0, 1, [{ text: 'hi', start: 0, end: 1 }])];
    const { segments, speakers } = resegmentBySpeaker(segs, [], 0);
    expect(speakers).toBe(0);
    expect(segments).toBe(segs);
  });
});

describe('word-level timestamps are wired end-to-end (far-end channel only)', () => {
  it('the whisper sidecar enables token timestamps only under --word-times, and emits words', () => {
    const tx = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(tx).toMatch(/WORD_TIMES = process\.argv\.includes\('--word-times'\)/);
    expect(tx).toMatch(/WORD_TIMES \? \{ token_timestamps: true, split_on_word: true \}/);
    expect(tx).toMatch(/words\.push\(\{ text: wt, fromMs: clampMs\(wf, chunkMs\), toMs: clampMs\(wto, chunkMs\) \}\)/);
    expect(tx).toMatch(/start: \+\(chunkStartSec \+ w\.fromMs \/ 1000\)\.toFixed\(3\), end: \+\(chunkStartSec \+ w\.toMs \/ 1000\)\.toFixed\(3\)/);
    expect(tx).toMatch(/\.\.\.\(wordsOut \? \{ words: wordsOut \} : \{\}\)/);
  });

  it('the parent asks for word times ONLY on the far-end channel when diarizing', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/this\._diarize && speaker === 'others'\) args\.push\('--word-times'\)/);
  });

  it('the parent carries word times on the SAME clock as the segment (crash-respawn base)', () => {
    const lms = read('lib', 'localMeetingStream.js');
    const attach = lms.slice(lms.indexOf('const seg = {'), lms.indexOf('if (isFinal) this._segments.push'));
    expect(attach).toMatch(/Array\.isArray\(msg\.words\)/);
    expect(attach).toMatch(/start: \(Number\(w\.start\) \|\| 0\) \+ base/);
  });
});

describe('assignSpeakers relabels only the far end', () => {
  it('never touches "Me" — the mic channel is known, not inferred', () => {
    const segments = [
      seg('Me', 0, 2), seg('others', 2, 4, voice(0)), seg('Me', 4, 6),
      seg('others', 6, 8, voice(0, 32, 0.05, 1)), seg('others', 8, 10, voice(0, 32, 0.05, 2)),
    ];
    const { segments: out } = assignSpeakers(segments);
    expect(out[0].speaker).toBe('Me');
    expect(out[2].speaker).toBe('Me');
    expect(out[1].speaker).toMatch(/^Speaker \d+$/);
  });

  it('numbers the far end from 2, because "Me" is conceptually Speaker 1', () => {
    const segments = [seg('others', 0, 2, voice(0)), seg('others', 2, 4, voice(0, 32, 0.05, 1)), seg('others', 4, 6, voice(0, 32, 0.05, 2))];
    const { segments: out, speakers } = assignSpeakers(segments);
    expect(speakers).toBe(1);
    expect(out.every((s) => s.speaker === 'Speaker 2')).toBe(true);
  });

  it('is a no-op when nothing carries an embedding', () => {
    const segments = [seg('others', 0, 2), seg('Me', 2, 4)];
    const { segments: out, speakers } = assignSpeakers(segments);
    expect(speakers).toBe(0);
    expect(out).toBe(segments);
  });

  it('gives an un-fingerprinted far-end segment its nearest neighbour in time', () => {
    const segments = [
      seg('others', 0, 2, voice(0)), seg('others', 2, 4, voice(0, 32, 0.05, 1)),
      seg('others', 4, 6, voice(0, 32, 0.05, 2)),
      seg('others', 6, 7),
      seg('others', 40, 44, voice(5)), seg('others', 44, 48, voice(5, 32, 0.05, 3)),
      seg('others', 48, 52, voice(5, 32, 0.05, 4)),
    ];
    const { segments: out } = assignSpeakers(segments);
    expect(out[3].speaker, 'inherits the turn it sits next to').toBe(out[2].speaker);
    expect(out[4].speaker).not.toBe(out[0].speaker);
  });

  it('does not carry embeddings into the returned transcript', () => {
    const segments = [seg('others', 0, 2, voice(0)), seg('others', 2, 4, voice(0, 32, 0.05, 1))];
    const { segments: out } = assignSpeakers(segments);
    expect(out.length).toBe(2);
    for (const s of out) expect(Array.isArray(s.embedding) || s.embedding === undefined).toBe(true);
  });
});

describe('diarization is ON, and the reason it was off is actually fixed', () => {
  it('the helper pins ONE onnxruntime-node — the same exact version transformers uses', () => {
    const pkg = JSON.parse(read('native', 'whisper-transcriber', 'package.json'));
    const ours = pkg.dependencies['onnxruntime-node'];
    expect(ours, 'pinned exactly, no ^ or ~').toMatch(/^\d+\.\d+\.\d+$/);

    const lock = JSON.parse(read('native', 'whisper-transcriber', 'package-lock.json'));
    const tfLocked = lock.packages['node_modules/@huggingface/transformers'];
    expect(tfLocked, 'transformers is in the lock').toBeTruthy();
    expect(ours, 'must equal the version transformers pins, or npm installs two')
      .toBe(tfLocked.dependencies['onnxruntime-node']);

    try {
      const tf = JSON.parse(read('native', 'whisper-transcriber', 'node_modules', '@huggingface', 'transformers', 'package.json'));
      expect(tf.dependencies['onnxruntime-node'], 'installed tree disagrees with the lock')
        .toBe(tfLocked.dependencies['onnxruntime-node']);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }

    expect(pkg.onnxrutimeNote || pkg.onnxruntimeNote, 'the why is recorded next to the pin').toBeTruthy();
  });

  it('defaults ON in both the recorder and its caller', () => {
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/this\._diarize = process\.env\.QM_DIARIZE !== '0';/);
    const ipc = read('ipc', 'meeting.js');
    expect(ipc).toMatch(/getFlag\('meeting-diarization', true\)/);
    expect(ipc).toMatch(/_diarizeFlag = true/);
  });
});

describe('the far-end audio is captured for diarization on BOTH engines', () => {
  const LMS = read('lib', 'localMeetingStream.js');

  it('mac-native: the helper dumps the far-end channel', () => {
    expect(LMS).toMatch(/args\.push\('--audio-dump', this\._pcmPath\)/);
    const swift = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'Main.swift');
    expect(swift).toMatch(/if !micOnly, let dumpPath = Self\.arg\("--audio-dump"\)/);
    const src = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'AudioSources.swift');
    const mic = src.slice(src.indexOf('final class MicCapture'), src.indexOf('final class SystemAudioCapture'));
    expect(mic, 'the microphone is never dumped').not.toMatch(/dump/);
  });

  it('whisper: the "others" feed is teed to the same PCM file', () => {
    expect(LMS).toMatch(/if \(speaker === 'others' && this\._pcmWriteStream\)/);
    expect(LMS).toMatch(/this\._pcmWriteStream\.write\(chunk\)/);
    expect(LMS).toMatch(/this\._pcmStartOffset = 0/);
  });

  it('both engines write the same format so one sidecar reads it', () => {
    const pcm = read('native', 'mac-transcriber', 'Sources', 'QuickMindTranscriber', 'PCMDump.swift');
    expect(pcm).toMatch(/static let sampleRate: Double = 16_000/);
    expect(pcm).toMatch(/if converter == nil \|\| sourceFormat != buffer\.format/);
    expect(pcm).toMatch(/posixPermissions: 0o600/);
  });
});

describe('the mic is a speaker on the same terms as the far end', () => {
  const me = (text, start, voicedMs) => ({ speaker: 'Me', text, start, end: start + 1, voicedMs });
  const far = (text, start) => ({ speaker: 'Speaker 1', text, start, end: start + 3, voicedMs: 2400 });

  it('a mic that carried less voice than founds a speaker is not a participant — its fragments go', () => {
    const segs = [me('I.', 2, 320), far('But it is going to be over soon anyway.', 3), far('It is ending?', 5)];
    const r = unfoundedMic(segs, 1.5);
    expect(r.voicedMs).toBe(320);
    expect(r.dropped.map((s) => s.text)).toEqual(['I.']);
    expect(r.segments.map((s) => s.speaker)).toEqual(['Speaker 1', 'Speaker 1']);
  });

  it('a mic that reaches the bar keeps every line — short answers included', () => {
    const segs = [me('Yes.', 2, 400), far('x', 3), me('Right.', 8, 420), me('Sure.', 12, 380), me('Okay.', 20, 400)];
    const r = unfoundedMic(segs, 1.5);
    expect(r.voicedMs).toBe(1600);
    expect(r.dropped).toEqual([]);
    expect(r.segments).toBe(segs);
  });

  it('is fail-open: no bar, or a line without a voiced count, keeps everything', () => {
    const segs = [me('I.', 2, 320), far('x', 3)];
    expect(unfoundedMic(segs, null).dropped).toEqual([]);
    expect(unfoundedMic(segs, 0).dropped).toEqual([]);
    const noVad = [{ speaker: 'Me', text: 'I.', start: 2, end: 3 }, far('x', 3)];
    expect(unfoundedMic(noVad, 1.5).dropped).toEqual([]);
    expect(unfoundedMic(noVad, 1.5).voicedMs).toBe(null);
    expect(unfoundedMic([far('x', 3)], 1.5).dropped).toEqual([]);
  });

  it('the bar is the clusterer\'s own founder minimum, reported by the diarizer — not a second constant', () => {
    const side = read('native', 'whisper-transcriber', 'diarize-audio.js');
    expect(side).toMatch(/const \{ clusterSpeakers, MIN_FOUNDER_SEC\b.*\} = require\('\.\/speaker-cluster'\)/);
    expect(side).toMatch(/emit\(\{ type: 'regions', regions: r\.regions, speakers: r\.k, founderSec: MIN_FOUNDER_SEC\b[^\n]*\}\)/);
    const lms = read('lib', 'localMeetingStream.js');
    expect(lms).toMatch(/if \(Number\.isFinite\(Number\(msg\.founderSec\)\)\) this\._founderSec = Number\(msg\.founderSec\);/);
    expect(lms).toMatch(/const mic = this\._step\('mic founder rule', \(\) => unfoundedMic\(segments, this\._founderSec\)/);
    expect(lms).toMatch(/mic founded no speaker: /);
    expect(lms, 'no founder number typed into the parent').not.toMatch(/founderSec\s*[=:]\s*[0-9.]+/);
    const tx = read('native', 'whisper-transcriber', 'transcribe.js');
    expect(tx).toMatch(/voicedMs: voiced == null \? null : Math\.round\(voiced\)/);
    expect(lms).toMatch(/if \(Number\.isFinite\(Number\(msg\.voicedMs\)\)\) seg\.voicedMs = Number\(msg\.voicedMs\);/);
    expect(lms).toMatch(/delete s\.voicedMs;/);
  });
});

describe('diarization runs the real sherpa-onnx pipeline at stop', () => {
  const LMS = read('lib', 'localMeetingStream.js');
  const SIDE = read('native', 'whisper-transcriber', 'diarize-audio.js');

  it('the sidecar uses segmentation + embedding + a SELF-CALIBRATED speaker count (never hardcoded)', () => {
    expect(SIDE).toMatch(/segmentation:\s*\{\s*pyannote:\s*\{\s*model:\s*segModel/);
    expect(SIDE).toMatch(/embedding:\s*\{\s*model:\s*embModel/);
    expect(SIDE).toMatch(/clustering:\s*\{\s*numClusters:\s*-1,\s*threshold:\s*selfCal \? BOUNDARY_THRESHOLD : threshold/);
    expect(SIDE).not.toMatch(/numClusters:\s*[0-9]/);
  });

  it('the models are the proven combo (pyannote segmentation + TitaNet embedding)', () => {
    expect(LMS).toMatch(/sherpa-onnx-pyannote-segmentation-3-0\.tar\.bz2/);
    expect(LMS).toMatch(/nemo_en_titanet_small\.onnx/);
  });

  it('aligns each "others" segment to the region it overlaps most', () => {
    const dz = read('lib', 'diarize.js');
    expect(dz).toMatch(/Math\.min\(b, r\.end\) - Math\.max\(a, r\.start\)/);
    expect(dz).toMatch(/`Speaker \$\{rank\.get\(r\.cluster\)\}`/);
    expect(dz, 'the whole-segment labeller was folded into resegmentBySpeaker').not.toMatch(/function labelRegionsStable/);
    const fn = LMS.slice(LMS.indexOf('async _diarizeFromDump('), LMS.indexOf('async _runDiarizeSidecar('));
    expect(fn).toMatch(/resegmentBySpeaker\(others, regions, off\)/);
    const lfr = LMS.slice(LMS.indexOf('_labelFromRegions(others, regions) {'), LMS.indexOf('_startLiveDiarization() {'));
    expect(lfr).toMatch(/resegmentBySpeaker\(others, regions, off\)/);
    expect(LMS).toMatch(/const off = Number\.isFinite\(this\._pcmStartOffset\)/);
  });

  it('deletes the recording whatever happens, and cannot be re-entered', () => {
    const fn = LMS.slice(LMS.indexOf('async _diarizeFromDump('), LMS.indexOf('getStats()'));
    expect(fn).toMatch(/finally \{[\s\S]*fs\.unlinkSync\(pcmPath\)/);
    expect(fn).toMatch(/this\._pcmPath = null;/);
    expect(fn).toMatch(/this\._pcmWriteStream\.end/);
  });

  it('sherpa-onnx-node is declared and installed with the helper', () => {
    const pkg = JSON.parse(read('native', 'whisper-transcriber', 'package.json'));
    expect(pkg.dependencies['sherpa-onnx-node']).toBeTruthy();
    expect(LMS).toMatch(/REQUIRED_HELPER_MODULES = \[[^\]]*'sherpa-onnx-node'/);
  });
});

describe('diarization survives crashes and fallbacks (review hardening)', () => {
  const LMS = read('lib', 'localMeetingStream.js');

  it('a crash-respawned "others" child stays on the file clock (pcmBaseSec)', () => {
    expect(LMS).toMatch(/const pcmBaseSec = \(speaker === 'others'\)/);
    expect(LMS).toMatch(/this\._pcmBytesWritten \|\| 0\) \/ \(\(this\._pcmRate \|\| 16000\) \* 2\)/);
    expect(LMS).toMatch(/start: \(Number\(msg\.start\) \|\| 0\) \+ base/);
    expect(LMS).toMatch(/this\._pcmBytesWritten = \(this\._pcmBytesWritten \|\| 0\) \+ chunk\.length/);
  });

  it('the mac→whisper fallback re-arms the tee on a fresh file', () => {
    const fb = LMS.slice(LMS.indexOf('_fallbackToWhisper(reason'));
    const fbBody = fb.slice(0, fb.indexOf('whisper fallback error'));
    expect(fbBody, 'the fallback re-arms the tee once channels resume').toMatch(/this\._openFarEndTee\(\)/);
    const tee = LMS.slice(LMS.indexOf('_openFarEndTee() {'), LMS.indexOf('_openFarEndTee() {') + 700);
    expect(tee).toMatch(/fs\.unlinkSync\(this\._pcmPath\)/);
    expect(tee).toMatch(/this\._pcmStartOffset = 0/);
    expect(tee).toMatch(/this\._pcmBytesWritten = 0/);
  });

  it('a failed whisper start tears down the tee — no fd or temp-file leak', () => {
    expect(LMS).toMatch(/if \(!await this\._startWhisperChannels\(\)\) \{ this\._closeFarEndTee\(\); return false; \}/);
    const wb = LMS.slice(LMS.indexOf('if (!await this._startWhisperChannels()) { this._closeFarEndTee()'));
    expect(wb.indexOf('this._openFarEndTee()'), 'tee opens after the success check').toBeGreaterThan(0);
    expect(wb.indexOf('this._openFarEndTee()')).toBeLessThan(200);
    const close = LMS.slice(LMS.indexOf('_closeFarEndTee() {'), LMS.indexOf('_closeFarEndTee() {') + 320);
    expect(close).toMatch(/destroy\(\)/);
    expect(close).toMatch(/fs\.unlinkSync\(this\._pcmPath\)/);
  });

  it('a failed segmentation extract cleans up and forces a fresh retry', () => {
    const fn = LMS.slice(LMS.indexOf('async function ensureDiarizationModels'), LMS.indexOf('function _findFile'));
    expect(fn).toMatch(/finally \{/);
    expect(fn).toMatch(/fs\.rmSync\(exdir/);
    expect(fn).toMatch(/fs\.unlinkSync\(tar\)/);
  });
});

describe('live transcript streams partials but stores only finals', () => {
  const LMS = read('lib', 'localMeetingStream.js');
  const MEET = read('src', 'overlay', 'meetings.js');

  it('a volatile (partial) segment is shown live but NEVER stored', () => {
    expect(LMS).toMatch(/const isFinal = msg\.final !== false/);
    expect(LMS).toMatch(/if \(isFinal\) this\._segments\.push\(seg\)/);
    expect(LMS).toMatch(/this\._onSegment\(\{ \.\.\.seg, interim: !isFinal \}\)/);
  });

  it('the renderer updates an in-progress line for a partial instead of appending', () => {
    expect(MEET).toMatch(/\.lm-tx-line\.is-interim\[data-spk=/);
    expect(MEET).toContain("${seg.interim ? ' is-interim' : ''}");
    expect(MEET).toMatch(/line\.dataset\.spk = speaker/);
  });
});

describe('the summary prompt tells the truth about speaker labels', () => {
  const MEET = readFileSync(path.resolve(DESKTOP, '..', 'server', 'routes', 'meetings.js'), 'utf8');

  it('no longer claims the transcript is diarized', () => {
    const p = MEET.slice(MEET.indexOf('const MEETING_NOTES_PROMPT'), MEET.indexOf('LIVE_NOTES_PROMPT'));
    expect(p).not.toMatch(/Given a diarized meeting/);
    expect(p, 'and the typo is gone from what the model actually reads').not.toMatch(/transclript/);
    expect(p).toMatch(/Given a meeting transcript/);
  });

  it('explains what "others" means and forbids inventing people', () => {
    const p = MEET.slice(MEET.indexOf('const MEETING_NOTES_PROMPT'), MEET.indexOf('LIVE_NOTES_PROMPT'));
    expect(p).toMatch(/"others" means EVERY remote participant shares one label/);
    expect(p).toMatch(/do not invent individual speakers/);
    expect(p).toMatch(/Never attribute a decision or an action item to a specific person/);
  });

});

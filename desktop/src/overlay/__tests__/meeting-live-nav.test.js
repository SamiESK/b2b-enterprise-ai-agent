import { describe, it, expect, vi, afterEach } from 'vitest';
import { JSDOM } from 'jsdom';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { liveElapsed, liveLabel, etaText, processingLabel, initMeetingLiveNav, PROCESSING_MAX_MS } from '../meeting-live-nav.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * "When a meeting is taking place, I need an indication on the main app."
 * Picked from the mockups: the sidebar's Meetings item alone, with a red
 * border, a pulsing dot and the running time, while the meeting records.
 */
describe('the running time', () => {
  it('reads like a clock', () => {
    expect(liveElapsed(0)).toBe('0:00');
    expect(liveElapsed(754000)).toBe('12:34');
    expect(liveElapsed(3725000)).toBe('1:02:05');
  });

  it('is spoken in minutes', () => {
    expect(liveLabel(754000)).toBe('Meetings, recording, 12 minutes');
    expect(liveLabel(61000)).toBe('Meetings, recording, 1 minute');
  });
});

describe('the time left on the notes', () => {
  it('reads in whole minutes, then "<1 min", then "Finishing"', () => {
    expect(etaText(150000)).toBe('~3 min');
    expect(etaText(60000)).toBe('~1 min');
    expect(etaText(59000)).toBe('<1 min');
    expect(etaText(0)).toBe('Finishing');
    expect(etaText(NaN)).toBe('');
  });

  it('is spoken too', () => {
    expect(processingLabel(150000)).toBe('Meetings, writing up your notes, about 3 minutes left');
    expect(processingLabel(30000)).toBe('Meetings, writing up your notes, less than a minute left');
    expect(processingLabel(-1)).toBe('Meetings, writing up your notes, almost done');
    expect(processingLabel(NaN)).toBe('Meetings, writing up your notes');
  });
});

describe('the Meetings item', () => {
  afterEach(() => vi.useRealTimers());
  const page = () => new JSDOM('<nav><button class="nav-btn" data-view="meetingsView"><span class="nav-text">Meetings</span><span class="nav-count">4</span></button></nav>').window.document;
  const fakeApi = (live = { recording: false, startedAt: null }) => {
    let cb = null, fin = null;
    return {
      onMeetingRecordingChanged: (f) => { cb = f; }, onMeetingFinished: (f) => { fin = f; },
      meetingLiveState: () => Promise.resolve(live),
      emit: (d) => cb && cb(d), finish: (d) => fin && fin(d),
    };
  };

  it('goes live with the running time when a meeting starts, and off when it stops', () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const doc = page(); const api = fakeApi();
    initMeetingLiveNav(doc, api);
    const btn = doc.querySelector('.nav-btn');
    expect(btn.classList.contains('nav-btn--live')).toBe(false);

    api.emit({ recording: true, startedAt: 1_000_000 - 754000 });
    expect(btn.classList.contains('nav-btn--live')).toBe(true);
    expect(btn.querySelector('.nav-live-time').textContent).toBe('12:34');
    vi.advanceTimersByTime(2000);
    expect(btn.querySelector('.nav-live-time').textContent).toBe('12:36');

    api.emit({ recording: false, processing: true });   // stopped: processing is not recording
    expect(btn.classList.contains('nav-btn--live')).toBe(false);
    expect(btn.querySelector('.nav-live').hidden).toBe(true);
  });

  it('after Stop it shows the notes being written, with the time left, until they are ready', () => {
    vi.useFakeTimers({ now: 5_000_000 });
    const doc = page(); const api = fakeApi();
    initMeetingLiveNav(doc, api);
    const btn = doc.querySelector('.nav-btn');
    api.emit({ recording: true, startedAt: 4_000_000 });
    api.emit({ recording: false, processing: true, processingSince: 5_000_000, estimateMs: 150000 });
    expect(btn.classList.contains('nav-btn--live')).toBe(false);
    expect(btn.classList.contains('nav-btn--processing')).toBe(true);
    expect(btn.querySelector('.nav-processing').hidden).toBe(false);
    expect(btn.querySelector('.nav-processing-text').textContent).toBe('~3 min');
    vi.advanceTimersByTime(100000);
    expect(btn.querySelector('.nav-processing-text').textContent).toBe('<1 min');
    vi.advanceTimersByTime(60000);
    expect(btn.querySelector('.nav-processing-text').textContent).toBe('Finishing');

    api.finish({ recovered: true });                    // an older meeting retried from disk
    expect(btn.classList.contains('nav-btn--processing')).toBe(true);
    api.finish({ success: true, summary: { id: 'm1' } });
    expect(btn.classList.contains('nav-btn--processing')).toBe(false);
    expect(btn.querySelector('.nav-processing').hidden).toBe(true);
    expect(btn.hasAttribute('aria-label')).toBe(false);
  });

  it('a failed recording shows no write-up, and a new recording replaces one', () => {
    const doc = page(); const api = fakeApi();
    initMeetingLiveNav(doc, api);
    const btn = doc.querySelector('.nav-btn');
    api.emit({ recording: false });                     // aborted: nothing to write up
    expect(btn.classList.contains('nav-btn--processing')).toBe(false);
    api.emit({ recording: false, processing: true });   // no estimate: the ring alone
    expect(btn.querySelector('.nav-processing-text').textContent).toBe('');
    api.emit({ recording: true, startedAt: Date.now() });
    expect(btn.classList.contains('nav-btn--processing')).toBe(false);
    expect(btn.classList.contains('nav-btn--live')).toBe(true);
  });

  it('never spins forever if the finish is lost', () => {
    vi.useFakeTimers({ now: 9_000_000 });
    const doc = page(); const api = fakeApi();
    initMeetingLiveNav(doc, api);
    api.emit({ recording: false, processing: true, processingSince: 9_000_000, estimateMs: 60000 });
    vi.advanceTimersByTime(PROCESSING_MAX_MS + 1000);
    expect(doc.querySelector('.nav-btn').classList.contains('nav-btn--processing')).toBe(false);
  });

  it('a window opened during the write-up shows it', async () => {
    vi.useFakeTimers({ now: 3_000_000 });
    const doc = page();
    initMeetingLiveNav(doc, fakeApi({ recording: false, processing: true, processingSince: 3_000_000 - 30000, estimateMs: 120000 }));
    await Promise.resolve(); await Promise.resolve();
    expect(doc.querySelector('.nav-btn').classList.contains('nav-btn--processing')).toBe(true);
    expect(doc.querySelector('.nav-processing-text').textContent).toBe('~2 min');
  });

  it('a window opened mid-meeting starts live', async () => {
    vi.useFakeTimers({ now: 2_000_000 });
    const doc = page();
    initMeetingLiveNav(doc, fakeApi({ recording: true, startedAt: 2_000_000 - 65000 }));
    await Promise.resolve(); await Promise.resolve();
    expect(doc.querySelector('.nav-btn').classList.contains('nav-btn--live')).toBe(true);
    expect(doc.querySelector('.nav-live-time').textContent).toBe('1:05');
  });

  it('"starting" does not flip it either way', () => {
    const doc = page(); const api = fakeApi();
    initMeetingLiveNav(doc, api);
    api.emit({ starting: true });
    expect(doc.querySelector('.nav-btn').classList.contains('nav-btn--live')).toBe(false);
  });
});

describe('wiring', () => {
  it('main sends the start time and answers a window that opens mid-meeting', () => {
    const m = read('ipc/meeting.js');
    expect(m).toMatch(/_broadcastMeeting\('meeting:recording-changed', \{ recording: true, startedAt: /);
    expect(m).toMatch(/ipcMain\.handle\('meeting:live-state'/);
    expect(read('preload.js')).toMatch(/meetingLiveState:\s+\(\)\s+=> ipcRenderer\.invoke\('meeting:live-state'\)/);
    expect(read('src/overlay/main.js')).toMatch(/import '\.\/meeting-live-nav\.js';/);
  });

  it('main stamps every processing broadcast with an estimate, answers with it, and learns from finished notes', () => {
    const m = read('ipc/meeting.js');
    // One hook in the shared broadcast covers all three stop paths.
    expect(m).toMatch(/function _broadcastMeeting\(channel, payload\) \{\n {2}try \{ _trackProcessing\(channel, payload\);/);
    expect(m).toMatch(/payload\.estimateMs = _processingEstimateMs;/);
    expect(m).toMatch(/estimateMs: _processingSince \? _processingEstimateMs : null,/);
    expect(m).toMatch(/if \(_processingSince && payload\.summary && _store\)/);
    expect(m).toMatch(/if \(!payload \|\| payload\.recovered\) return;/);
    // The estimate is taken while _recorder still knows when the meeting began:
    // every processing broadcast comes before _stopRecorder() clears it.
    for (const at of [...m.matchAll(/_broadcastMeeting\('meeting:recording-changed', \{ recording: false, processing: true \}\);/g)].map((x) => x.index)) {
      const next = m.indexOf('_recorder = null', at);
      expect(m.indexOf('_stopRecorder()', at)).toBeLessThan(next);
    }
  });

  it('the Meetings page pill shows the same time left', () => {
    const mt = read('src/overlay/meetings.js');
    expect(mt).toMatch(/import \{ etaText \} from '\.\/meeting-live-nav\.js';/);
    expect(mt).toMatch(/_startProcessingEta\(data\.processingSince, data\.estimateMs\);/);
    expect(mt).toMatch(/return eta === 'Finishing' \? 'Finishing…' : `\$\{eta\} left`;/);
  });

  it('is styled: border, dot, and a dot-only version on the collapsed rail', () => {
    const css = read('css/overlay/03-sidebar.css');
    expect(css).toMatch(/\.nav-btn\.nav-btn--live\{/);
    expect(css).toMatch(/\.sidebar\.collapsed \.nav-live-time\{display:none;\}/);
    expect(css).toMatch(/\.nav-btn\.nav-btn--processing\{/);
    expect(css).toMatch(/\.sidebar\.collapsed \.nav-processing-text\{display:none;\}/);
    expect(css).toMatch(/prefers-reduced-motion:reduce\)\{\.nav-processing-ring\{animation:none;/);
  });
});

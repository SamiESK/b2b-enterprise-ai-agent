'use strict';

/**
 * micFirst — the mic opens before this process does anything heavy.
 *
 * A renderer's getUserMedia needs Electron's main thread: to grant the
 * permission, and again to start the stream. Measured in Electron 43 with a
 * capture device (scripts/mic-open-probe.js): with main free the mic opened
 * in 4–6 ms; with main busy for 300 ms right after the start went out, in
 * 304–306 ms; 800 ms, 804–807 ms. Busy only AFTER the permission was granted
 * cost the same, so the whole open waits on this thread.
 *
 * And this thread was busy right then on every press. A dictation read the
 * text before the caret through Accessibility (lib/macSelection.js
 * textBeforeCaret: synchronous, on this thread, with macOS's default timeout
 * of seconds per call, and Chrome builds a page's whole accessibility tree the
 * first time it is asked) and paused the music; a command also started the
 * screen read, the selection read and the strip. Whatever that cost, the mic
 * opened that much later, after the start sound had said "speak". That is
 * "it won't catch the first 1-3 words", and why it came and went with the app
 * in front.
 *
 * So the work that follows a press waits here until the pill says its mic is
 * open (`pill-mic-live`), or MAX_WAIT_MS if it never says. A take that did not
 * happen (the pill refused it, or the mic failed) drops its work.
 *
 * NOT the music pause. It waited here too, behind the mic and the field read,
 * and played into the first words (about a second with Spotify on). On this
 * thread it is only a CoreAudio read and a helper launched, so it runs at the
 * press, beside the mic; the idle of a take that never starts resumes it.
 */

const MAX_WAIT_MS = 2500;   // a Bluetooth headset can take a second or more to open

/**
 * @param {object} [o]
 * @param {Function} [o.setTimer]   setTimeout, or a test's
 * @param {Function} [o.clearTimer]
 * @param {number}   [o.maxWaitMs]  run the work anyway this long after the press
 * @param {Function} [o.now]
 * @param {Function} [o.log]
 */
function createMicFirst({ setTimer = setTimeout, clearTimer = clearTimeout, maxWaitMs = MAX_WAIT_MS, now = Date.now, log = () => {} } = {}) {
  let queue = null;    // null: no press is waiting; else [{ run, drop }]
  let timer = null;
  let pressedAt = 0;

  function drain(why, run) {
    const jobs = queue || [];
    queue = null;
    if (timer) { clearTimer(timer); timer = null; }
    if (jobs.length) log(`[mic-first] ${run ? 'running' : 'dropping'} ${jobs.length} job(s), ${now() - pressedAt}ms after the press: ${why}`);
    for (const j of jobs) {
      try { if (run) j.run(); else if (j.drop) j.drop(); } catch (e) { log(`[mic-first] a job threw: ${(e && e.message) || e}`); }
    }
  }

  const api = {
    /** A take is starting: the work that follows it waits for the mic. */
    press() {
      if (queue) drain('another press', true);   // the last take's work still runs
      queue = [];
      pressedAt = now();
      timer = setTimer(() => { timer = null; drain(`no word from the pill in ${maxWaitMs}ms`, true); }, maxWaitMs);
    },
    /** Run fn once the mic is open; at once (next tick) when no press is waiting. */
    after(fn, drop) {
      if (!queue) { setTimer(fn, 0); return; }
      queue.push({ run: fn, drop });
    },
    /** after(), for work whose result is wanted: a promise of fn's value (undefined if dropped). */
    later(fn) {
      return new Promise((resolve, reject) => {
        api.after(() => {
          try { Promise.resolve(fn()).then(resolve, reject); } catch (e) { reject(e); }
        }, () => resolve(undefined));
      });
    },
    /** The pill's word: its mic is open (true), or it will not open (false: the take failed). */
    opened(ok = true) {
      if (!queue) return;
      drain(ok ? 'the mic is open' : 'the mic did not open', !!ok);
    },
    /**
     * The take did not happen: its work is not wanted. `minAgeMs` ignores a
     * press younger than that: the LAST take's "idle" can land a moment after
     * a new press, and must not drop the new one's work.
     */
    cancel(why, { minAgeMs = 0 } = {}) {
      if (!queue || now() - pressedAt < minAgeMs) return;
      drain(why || 'the take did not start', false);
    },
    get waiting() { return !!queue; },
  };
  return api;
}

// One for the whole main process: lib/shortcuts.js and ipc/pill.js press and
// queue; ipc/pill.js hears the pill.
const micFirst = createMicFirst({ log: (line) => console.log(line) });

module.exports = { micFirst, createMicFirst, MAX_WAIT_MS };

'use strict';


const MAX_WAIT_MS = 2500;

function createMicFirst({ setTimer = setTimeout, clearTimer = clearTimeout, maxWaitMs = MAX_WAIT_MS, now = Date.now, log = () => {} } = {}) {
  let queue = null;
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
    press() {
      if (queue) drain('another press', true);
      queue = [];
      pressedAt = now();
      timer = setTimer(() => { timer = null; drain(`no word from the pill in ${maxWaitMs}ms`, true); }, maxWaitMs);
    },
    after(fn, drop) {
      if (!queue) { setTimer(fn, 0); return; }
      queue.push({ run: fn, drop });
    },
    later(fn) {
      return new Promise((resolve, reject) => {
        api.after(() => {
          try { Promise.resolve(fn()).then(resolve, reject); } catch (e) { reject(e); }
        }, () => resolve(undefined));
      });
    },
    opened(ok = true) {
      if (!queue) return;
      drain(ok ? 'the mic is open' : 'the mic did not open', !!ok);
    },
    cancel(why, { minAgeMs = 0 } = {}) {
      if (!queue || now() - pressedAt < minAgeMs) return;
      drain(why || 'the take did not start', false);
    },
    get waiting() { return !!queue; },
  };
  return api;
}

const micFirst = createMicFirst({ log: (line) => console.log(line) });

module.exports = { micFirst, createMicFirst, MAX_WAIT_MS };

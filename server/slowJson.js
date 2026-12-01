'use strict';

/**
 * slowJson — a JSON answer that may take a while to be ready (2026-11-09).
 *
 * A client that waits on one JSON answer can give up on a connection that has
 * said nothing for a while: the desktop's request() destroys a socket idle for
 * 10 s, and a long dictation's cleanup can take longer than that (dictationRoom.js).
 *
 * If the answer is not ready after `firstMs`, the response starts (200,
 * application/json) and a single space goes out every `everyMs`. JSON allows
 * whitespace before the value, so every parser (Node's JSON.parse in the
 * desktop, fetch's res.json() in the phone) reads the answer as if the spaces
 * were not there. An answer ready before `firstMs` goes out as a plain
 * res.json, exactly as before.
 *
 * Once the response has started, its status is 200 for good: send() is the
 * only way to finish it, so a caller that fails late sends its fallback answer
 * rather than an error status.
 */
function slowJson(res, { firstMs = 4000, everyMs = 4000 } = {}) {
  let started = false;
  let done = false;
  let timer = null;
  const beat = () => {
    if (done) return;
    try {
      if (!started) {
        res.status(200);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        started = true;
      }
      res.write(' ');
    } catch { /* the client has gone: send() finds out */ }
    timer = setTimeout(beat, everyMs);
  };
  timer = setTimeout(beat, firstMs);
  return {
    /** Whether the response has started (its status is fixed at 200). */
    get started() { return started; },
    /** Finish with this object. Only the first call counts. */
    send(obj) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (started) {
        try { res.end(JSON.stringify(obj)); } catch { /* the client has gone */ }
      } else {
        res.json(obj);
      }
    },
    /** Stop the spaces without answering (the caller answers some other way). */
    stop() { done = true; clearTimeout(timer); },
  };
}

module.exports = { slowJson };

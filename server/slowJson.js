'use strict';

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
    } catch { }
    timer = setTimeout(beat, everyMs);
  };
  timer = setTimeout(beat, firstMs);
  return {
    get started() { return started; },
    send(obj) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (started) {
        try { res.end(JSON.stringify(obj)); } catch { }
      } else {
        res.json(obj);
      }
    },
    stop() { done = true; clearTimeout(timer); },
  };
}

module.exports = { slowJson };

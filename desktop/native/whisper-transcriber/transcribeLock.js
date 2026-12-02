'use strict';


const STALE_MS = 10000;
const GIVE_UP_MS = 20000;
const POLL_MS = 150;
const RELEASE_RETRY_MS = [50, 200, 500, 1000, 2000];

function createTranscribeLock(dir, deps = {}) {
  const fs = deps.fs || require('fs');
  const now = deps.now || Date.now;
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const later = deps.later || ((fn, ms) => { const t = setTimeout(fn, ms); if (t.unref) t.unref(); });
  const log = deps.log || (() => {});

  function _age() {
    try { return now() - fs.statSync(dir).mtimeMs; } catch { return 0; }
  }

  async function acquire() {
    if (!dir) return false;
    const t0 = now();
    for (;;) {
      try { fs.mkdirSync(dir); return true; }
      catch (e) {
        if (e.code !== 'EEXIST') return false;
        const age = _age();
        if (age > STALE_MS) {
          try { fs.rmdirSync(dir); log(`broke a stale transcribe lock (${Math.round(age / 1000)}s old)`); } catch { }
          continue;
        }
        if (now() - t0 > GIVE_UP_MS) return false;
        await sleep(POLL_MS);
      }
    }
  }

  function release(held) {
    if (!held || !dir) return;
    let attempt = 0;
    const tryRemove = () => {
      try { fs.rmdirSync(dir); return; }
      catch (e) {
        if (e.code === 'ENOENT') return;
        if (attempt >= RELEASE_RETRY_MS.length) { log(`could not release the transcribe lock (${e.code}); the next acquirer will break it`); return; }
        later(tryRemove, RELEASE_RETRY_MS[attempt++]);
      }
    };
    tryRemove();
  }

  return { acquire, release };
}

module.exports = { createTranscribeLock, STALE_MS, GIVE_UP_MS };

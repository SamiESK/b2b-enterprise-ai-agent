'use strict';

// transcribeLock.js — the cross-channel mutex that lets only ONE of the two
// whisper helpers (mic + system audio) transcribe at a time.
//
// It is a directory: mkdir is atomic on every platform, so whoever creates it
// holds the lock, and rmdir releases it.
//
// ── THE LOCK THAT NEVER CAME BACK ───────────────────────────────────────────
// On Windows a meeting ran 3–6× slower than real time and its transcript
// arrived minutes late. Each whisper call took ~1.5 s, yet each channel only
// got a window every ~22 s: 20 s waiting for the lock + the call itself. The
// release had failed once — Windows refuses to remove a directory another
// process has open, and Defender opens every directory it sees created — and
// the error was swallowed. From then on the lock existed forever, both
// channels waited the full 20 s timeout on EVERY window, then ran anyway.
//
// So: a transcribe takes seconds, never STALE_MS. A lock older than that is
// abandoned, and the next acquirer breaks it and takes it. A failed release
// is retried in the background instead of being dropped.

const STALE_MS = 10000;        // no whisper call lasts this long; a lock this old is abandoned
const GIVE_UP_MS = 20000;      // never wait longer than this, lock or not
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
          // Abandoned: break it, then race for it like anyone else.
          try { fs.rmdirSync(dir); log(`broke a stale transcribe lock (${Math.round(age / 1000)}s old)`); } catch { /* retry next poll */ }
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

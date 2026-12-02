'use strict';


function createOwnKeys({ ttlMs = 1500, now = Date.now } = {}) {
  let pending = 0;
  let until = 0;
  let waiters = [];

  function _lapse() {
    pending = 0;
    const w = waiters;
    waiters = [];
    for (const resolve of w) resolve(false);
  }

  return {
    expect() {
      if (pending && now() > until) _lapse();
      pending++;
      until = now() + ttlMs;
      return new Promise((resolve) => waiters.push(resolve));
    },
    cancel() {
      if (pending > 0) pending--;
      const resolve = waiters.pop();
      if (resolve) resolve(false);
    },
    take() {
      if (pending <= 0) return false;
      if (now() > until) { _lapse(); return false; }
      pending--;
      const resolve = waiters.shift();
      if (resolve) resolve(true);
      return true;
    },
    get pending() { return pending; },
  };
}

async function pressOwnKey(press, { own, held, unhold, hold, wait, waitMs = 400, settleMs = 150 }) {
  const was = !!held();
  if (was) unhold();
  const seen = own.expect();
  let pressed = false;
  try {
    const out = await press();
    pressed = true;
    await Promise.race([seen, wait(waitMs)]);
    await wait(settleMs);
    return out;
  } finally {
    if (!pressed) own.cancel();
    if (was) hold();
  }
}

module.exports = { createOwnKeys, pressOwnKey };

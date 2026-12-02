'use strict';


const QUICKDOT_REOPEN_GRACE_MS = 1500;

function quickDotOwnsReopen({ dotVisible = false, dotClosedAt = 0, now = Date.now() } = {}) {
  if (dotVisible) return true;
  if (!Number.isFinite(dotClosedAt) || dotClosedAt <= 0) return false;
  const since = now - dotClosedAt;
  return since >= 0 && since < QUICKDOT_REOPEN_GRACE_MS;
}

module.exports = { QUICKDOT_REOPEN_GRACE_MS, quickDotOwnsReopen };

'use strict';

const MEDIA_PREFIXES = [
  'com.apple.safari', 'com.apple.webkit', 'com.google.chrome', 'org.chromium.',
  'org.mozilla.firefox', 'com.microsoft.edgemac', 'com.brave.browser', 'company.thebrowser.',
  'com.operasoftware.', 'com.vivaldi.', 'app.zen-browser.', 'com.kagi.kagimacos',
  'com.spotify.client', 'com.apple.music', 'com.apple.podcasts', 'com.apple.tv',
  'com.apple.quicktimeplayerx', 'com.apple.ibooksx', 'org.videolan.vlc', 'com.colliderli.iina',
  'com.tidal.', 'com.deezer.', 'com.amazon.music', 'com.audible.', 'com.plexapp.', 'tv.plex.',
  'com.github.th-ch.youtube-music', 'com.netflix.', 'au.com.shiftyjelly.pocketcasts',
];

const MEDIA_WORDS = /(?:^|[.-])(?:music|player|podcasts?|radio|video|movies?|vlc|spotify|tidal|deezer|plex|audible|soundcloud)(?:$|[.-])/;

const NOT_MEDIA = /^(?:us\.zoom\.|com\.microsoft\.teams|com\.apple\.facetime|com\.tinyspeck\.slackmacgap|com\.hnc\.discord|com\.cisco\.webex|com\.skype\.|com\.apple\.coreaudiod|com\.apple\.systemsound|com\.apple\.audio\.)/;

function selfPrefixes(appId) {
  return [String(appId || 'com.quickmind.app').toLowerCase(), 'com.github.electron'];
}

function isMediaApp(bundleId, self = selfPrefixes()) {
  const id = String(bundleId || '').toLowerCase();
  if (!id) return false;
  if (self.some((p) => id === p || id.startsWith(`${p}.`))) return false;
  if (NOT_MEDIA.test(id)) return false;
  return MEDIA_PREFIXES.some((p) => id.startsWith(p)) || MEDIA_WORDS.test(id);
}

function playingMedia(bundleIds, self = selfPrefixes()) {
  if (!Array.isArray(bundleIds)) return null;
  return [...new Set(bundleIds.filter((b) => isMediaApp(b, self)).map((b) => String(b).toLowerCase()))];
}

function newlyPlaying(before, after) {
  const had = new Set(before || []);
  return (after || []).filter((b) => !had.has(b));
}

const SCRIPTABLE = Object.freeze({
  'com.spotify.client': 'com.spotify.client',
  'com.apple.music': 'com.apple.Music',
});

function splitPlaying(before) {
  if (before === null || before === undefined) return { scripted: Object.values(SCRIPTABLE), others: [] };
  const scripted = [];
  const others = [];
  for (const id of before) {
    if (SCRIPTABLE[id]) scripted.push(SCRIPTABLE[id]);
    else others.push(id);
  }
  return { scripted, others };
}

function stillPlaying(targets, now) {
  if (!Array.isArray(now)) return null;
  const set = new Set(now);
  return (targets || []).filter((t) => set.has(t));
}


const HEADSET_RATE_BELOW = 32000;

function inHeadsetMode(out) {
  return !!(out && out.bluetooth && out.rate > 0 && out.rate < HEADSET_RATE_BELOW);
}

const QUALITY_WAIT = Object.freeze({
  pollMs: 100,
  capMs: 4000,
  settleMs: 400,
  unknownMs: 400,
});

async function untilMusicQuality(read, { wait, now = Date.now, cancelled = () => false, ...limits } = {}) {
  const { pollMs, capMs, settleMs, unknownMs } = { ...QUALITY_WAIT, ...limits };
  const t0 = now();
  const first = read();
  if (!first) {
    await wait(unknownMs);
    return { state: cancelled() ? 'cancelled' : 'unknown', ms: now() - t0 };
  }
  if (!inHeadsetMode(first)) return { state: 'ready', ms: 0, name: first.name, to: first.rate };
  const { name, rate: from } = first;
  while (now() - t0 < capMs) {
    await wait(pollMs);
    if (cancelled()) return { state: 'cancelled', ms: now() - t0, name, from };
    const out = read();
    if (out && !inHeadsetMode(out)) {
      await wait(settleMs);
      return { state: cancelled() ? 'cancelled' : 'back', ms: now() - t0, name, from, to: out.rate };
    }
  }
  return { state: 'timeout', ms: now() - t0, name, from };
}

module.exports = {
  isMediaApp, playingMedia, newlyPlaying, selfPrefixes, splitPlaying, stillPlaying, SCRIPTABLE, MEDIA_PREFIXES,
  inHeadsetMode, untilMusicQuality, QUALITY_WAIT, HEADSET_RATE_BELOW,
};

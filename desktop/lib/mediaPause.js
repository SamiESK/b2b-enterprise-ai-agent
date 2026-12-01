'use strict';
/**
 * mediaPause — the macOS media pause's rules: what counts as "media playing",
 * and what a play/pause key press started that it should not have. Pure, for
 * ipc/pill.js (_pauseMacOS) and its tests.
 *
 * WHY THIS EXISTS. macOS has no public "pause whatever is playing". The pause
 * is the keyboard's play/pause key, and that key is a TOGGLE sent to the app
 * macOS calls "now playing". It used to be pressed on every dictation and
 * command, playing or not, so with nothing playing it STARTED the last thing
 * the user had paused (a Spotify track, a YouTube tab) for the length of the
 * dictation, then the "resume" stopped it again.
 *
 * Then, on macOS 26, the key turned out not to reach Spotify at all: the log
 * said "paused" while the music played on. So nothing is toggled any more if
 * it can be told instead (ipc/pill.js _pauseMacOS): Spotify and Music are
 * asked by their own player state, everything else gets the system's media
 * PAUSE command, and the key is the last resort. Only what CoreAudio says is
 * playing is touched (lib/macMic.js getActiveOutputApps, macOS 14+), and only
 * what was actually paused is resumed. Windows needs none of this: its media
 * sessions take explicit pause and play.
 *
 * And on AirPods the resume waits until they are back on their music profile
 * (untilMusicQuality, below), so it never plays into call quality.
 */

// Apps whose sound a play/pause key is meant for: browsers (the sound is in a
// helper process: WebKit's GPU process for Safari, "…Chrome.helper" for
// Chrome) and players. Prefixes of bundle ids, compared in lower case.
const MEDIA_PREFIXES = [
  'com.apple.safari', 'com.apple.webkit', 'com.google.chrome', 'org.chromium.',
  'org.mozilla.firefox', 'com.microsoft.edgemac', 'com.brave.browser', 'company.thebrowser.',
  'com.operasoftware.', 'com.vivaldi.', 'app.zen-browser.', 'com.kagi.kagimacos',
  'com.spotify.client', 'com.apple.music', 'com.apple.podcasts', 'com.apple.tv',
  'com.apple.quicktimeplayerx', 'com.apple.ibooksx', 'org.videolan.vlc', 'com.colliderli.iina',
  'com.tidal.', 'com.deezer.', 'com.amazon.music', 'com.audible.', 'com.plexapp.', 'tv.plex.',
  'com.github.th-ch.youtube-music', 'com.netflix.', 'au.com.shiftyjelly.pocketcasts',
];

// Anything else whose bundle id says what it is.
const MEDIA_WORDS = /(?:^|[.-])(?:music|player|podcasts?|radio|video|movies?|vlc|spotify|tidal|deezer|plex|audible|soundcloud)(?:$|[.-])/;

// Never media, whatever the words: calls (pausing a call makes no sense, and
// their sound tells nothing about what the key would control) and the system.
const NOT_MEDIA = /^(?:us\.zoom\.|com\.microsoft\.teams|com\.apple\.facetime|com\.tinyspeck\.slackmacgap|com\.hnc\.discord|com\.cisco\.webex|com\.skype\.|com\.apple\.coreaudiod|com\.apple\.systemsound|com\.apple\.audio\.)/;

/** QuickMind's own processes: the app and its helpers (and Electron's, in dev). */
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

/**
 * The media apps among the processes playing sound, once each. null stays
 * null: "cannot tell" is not "nothing playing".
 * @param {string[]|null} bundleIds  getActiveOutputApps()
 */
function playingMedia(bundleIds, self = selfPrefixes()) {
  if (!Array.isArray(bundleIds)) return null;
  return [...new Set(bundleIds.filter((b) => isMediaApp(b, self)).map((b) => String(b).toLowerCase()))];
}

/** Media apps playing now that were not before the key: what the key started. */
function newlyPlaying(before, after) {
  const had = new Set(before || []);
  return (after || []).filter((b) => !had.has(b));
}

// Players that answer AppleScript with their real state ("player state"), so
// they are told to pause, never toggled: lower-case CoreAudio id → the id to
// script. The play/pause key did not reach Spotify on macOS 26 at all.
const SCRIPTABLE = Object.freeze({
  'com.spotify.client': 'com.spotify.client',
  'com.apple.music': 'com.apple.Music',
});

/**
 * Which of what is playing gets told directly (Spotify, Music) and which needs
 * the system's media command (browsers, the rest). With `before` null (no
 * CoreAudio, macOS 13), only the scriptable players can be asked, and asking
 * is safe: each says itself whether it is playing.
 * @returns {{ scripted: string[], others: string[] }}
 */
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

/** Which of `targets` are still playing now. null when CoreAudio cannot tell. */
function stillPlaying(targets, now) {
  if (!Array.isArray(now)) return null;
  const set = new Set(now);
  return (targets || []).filter((t) => set.has(t));
}

// ── Resuming on AirPods ──────────────────────────────────────────────────────
// Bluetooth headphones cannot play music at full quality while their own mic
// is open: they run in the headset (call) profile, mono at 8, 16 or 24 kHz,
// and go back to the music profile (44.1 or 48 kHz) only after the mic is let
// go, a switch that takes a second or so and silences them while it happens.
// Music resumed before the switch played in phone quality, cut out, then came
// back clear. So the resume waits for the switch (ipc/pill.js).

// Every headset rate is below this; music runs at 44.1 or 48 kHz.
const HEADSET_RATE_BELOW = 32000;

/** Bluetooth output in the headset (call) profile. False when unread. */
function inHeadsetMode(out) {
  return !!(out && out.bluetooth && out.rate > 0 && out.rate < HEADSET_RATE_BELOW);
}

const QUALITY_WAIT = Object.freeze({
  pollMs: 100,     // how often to look
  capMs: 4000,     // then resume anyway: something else may hold the mic
  settleMs: 400,   // the rate turns during the switch: let the music link start
  unknownMs: 400,  // output unreadable: the fixed pause there was before
});

/**
 * Wait until the default output can play music at full quality.
 * @param {() => ({ name: string, rate: number, bluetooth: boolean }|null)} read
 *        lib/macMic.js getDefaultOutput
 * @param {object} o
 * @param {(ms: number) => Promise<void>} o.wait
 * @param {() => number} [o.now]
 * @param {() => boolean} [o.cancelled]  a new recording took the pause over
 * @returns {Promise<{ state: 'ready'|'back'|'timeout'|'unknown'|'cancelled', ms: number, name?: string, from?: number, to?: number }>}
 */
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
    // An unreadable look mid-switch is not "back": keep looking.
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

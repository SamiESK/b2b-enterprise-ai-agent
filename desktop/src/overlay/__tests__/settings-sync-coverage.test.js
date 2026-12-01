import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const SET  = read('ipc/settings.js');
const CONV = read('ipc/conversations.js');

/**
 * "I UNINSTALLED AND REINSTALLED AND MY SETTINGS WENT BACK TO DEFAULT."
 *
 * `USER_SETTINGS_DEFAULTS` is a WHITELIST — collectUserSettings uploads only
 * the keys listed in it, so anything absent lives and dies on one machine.
 *
 * And there are TWO independent lists of "what counts as a setting":
 *
 *   1. this whitelist, which decides what reaches the account
 *   2. the "wipe data" keep-list in ipc/conversations.js, which decides what
 *      survives when the user deletes their content
 *
 * They drifted. The keep-list protected preferredModel, magicDotEnabled,
 * stripAutoDismiss and stripAlwaysShow as settings; the whitelist never
 * uploaded them. So they survived a wipe and did not survive a reinstall —
 * the harder of the two to notice, because nothing announces it.
 *
 * Source assertions: the sync needs a live account and a real server.
 */

const listOf = (src, marker, end) => {
  const block = src.slice(src.indexOf(marker), src.indexOf(end, src.indexOf(marker)));
  return new Set([...block.matchAll(/^\s{2,6}(\w+):/gm)].map(m => m[1]));
};
const SYNCED = listOf(SET, 'const USER_SETTINGS_DEFAULTS = {', '\n};');
const KEPT = new Set(
  [...read('ipc/conversations.js')
    .slice(CONV.indexOf('const keysToKeep = ['), CONV.indexOf('];', CONV.indexOf('const keysToKeep = [')))
    .matchAll(/'([^']+)'/g)].map(m => m[1]),
);

describe('the reinstall survives what the user configured', () => {
  it('uploads the preferences that used to be lost', () => {
    for (const k of ['preferredModel', 'notificationSound', 'magicDotEnabled',
                     'screenContextEnabled', 'stripAutoDismiss']) {
      expect(SYNCED.has(k), `${k} must reach the account`).toBe(true);
    }
  });

  it('still uploads the hotkeys', () => {
    // The original report was about hotkeys. These were always in the list —
    // pinned so a future tidy-up of this object cannot quietly drop them.
    expect(SYNCED.has('shortcut')).toBe(true);
    expect(SYNCED.has('dictationShortcut')).toBe(true);
    // No voice mode any more (2026-10-30): every voice key is held to talk and
    // double-tapped for hands-free (lib/voiceGesture.js), so nothing reads it.
    expect(SYNCED.has('voiceMode')).toBe(false);
    expect(KEPT.has('voiceMode')).toBe(false);
  });

  it('keeps machine-level state OUT, each for its own reason', () => {
    // Syncing any of these actively breaks the second machine rather than
    // helping it — see the comment block beside the defaults.
    for (const k of ['windowBounds', 'pillAnchor', 'pillDisplayId', 'stripPosition',
                     'onboardingComplete', 'authIdToken', 'authUser', 'serverUrl',
                     'launchAtLogin', 'meetingSttMode', 'meetingDisclosureAccepted']) {
      expect(SYNCED.has(k), `${k} must NOT be uploaded`).toBe(false);
    }
  });
});

describe('the two lists may not drift apart again', () => {
  it('everything the wipe protects as a SETTING also reaches the account', () => {
    // The keep-list is the other definition of "this is configuration, not
    // content". Anything it protects should also survive a reinstall, or the
    // user gets two different answers to the same question.
    const exempt = new Set([
      // identity + credentials — deliberately never uploaded
      'authToken', 'authIdToken', 'authRefreshToken', 'authUser', 'dbUserId', 'serverUrl',
      // per-machine: OS permissions, onboarding, sync bookkeeping
      'onboardingComplete', '_settingsModifiedAt', '_loginItemSetOnce', '_macPermissionsShown',
      // per-machine capability or consent — see the note beside the defaults
      'meetingDisclosureAccepted', 'meetingAlwaysShowDisclosure', 'stripAlwaysShow',
      // a company's app: the last policy its admins set, kept so a lock holds
      // offline; it comes from the server, never from the person
      'companyPolicyCache',
    ]);
    const missing = [...KEPT].filter(k => !exempt.has(k) && !SYNCED.has(k));
    expect(missing, `kept as settings on wipe but never uploaded: ${missing.join(', ')}`).toEqual([]);
  });

  it('reads both lists from source rather than restating them', () => {
    // If either block is renamed this test must fail loudly instead of
    // silently comparing two empty sets and passing.
    expect(SYNCED.size).toBeGreaterThan(15);
    expect(KEPT.size).toBeGreaterThan(15);
  });
});

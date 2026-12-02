import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const SET  = read('ipc/settings.js');
const CONV = read('ipc/conversations.js');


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
    expect(SYNCED.has('shortcut')).toBe(true);
    expect(SYNCED.has('dictationShortcut')).toBe(true);
    expect(SYNCED.has('voiceMode')).toBe(false);
    expect(KEPT.has('voiceMode')).toBe(false);
  });

  it('keeps machine-level state OUT, each for its own reason', () => {
    for (const k of ['windowBounds', 'pillAnchor', 'pillDisplayId', 'stripPosition',
                     'onboardingComplete', 'authIdToken', 'authUser', 'serverUrl',
                     'launchAtLogin', 'meetingSttMode', 'meetingDisclosureAccepted']) {
      expect(SYNCED.has(k), `${k} must NOT be uploaded`).toBe(false);
    }
  });
});

describe('the two lists may not drift apart again', () => {
  it('everything the wipe protects as a SETTING also reaches the account', () => {
    const exempt = new Set([
      'authToken', 'authIdToken', 'authRefreshToken', 'authUser', 'dbUserId', 'serverUrl',
      'onboardingComplete', '_settingsModifiedAt', '_loginItemSetOnce', '_macPermissionsShown',
      'meetingDisclosureAccepted', 'meetingAlwaysShowDisclosure', 'stripAlwaysShow',
      'companyPolicyCache',
    ]);
    const missing = [...KEPT].filter(k => !exempt.has(k) && !SYNCED.has(k));
    expect(missing, `kept as settings on wipe but never uploaded: ${missing.join(', ')}`).toEqual([]);
  });

  it('reads both lists from source rather than restating them', () => {
    expect(SYNCED.size).toBeGreaterThan(15);
    expect(KEPT.size).toBeGreaterThan(15);
  });
});

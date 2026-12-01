import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

/**
 * ZOOM IS DETECTED, NOT CONNECTED.
 *
 * Speaker names come from observing the meeting app's own UI (ADR 0012), so the
 * "Connect Zoom" OAuth integration is gone from both clients: the desktop's
 * web-redirect branch and Marketplace-install handler in ipc/auth.js, the
 * `zoom:` entries in both INT_PROVIDERS maps, the onboarding chip and its icon.
 *
 * What must NOT go with it: Zoom as a meeting app. meetingCapture.js still has
 * to recognise a live Zoom call, or recording, auto-stop and the speaker
 * drivers all lose their trigger. The last block pins that so a later cleanup
 * pass cannot over-delete.
 */
describe('the Zoom OAuth integration is gone from the desktop', () => {
  const AUTH = read('ipc/auth.js');

  it('ipc/auth.js has one connect path — the app-bound loopback / protocol flow', () => {
    expect(AUTH).not.toMatch(/WEB_REDIRECT_PROVIDERS/);
    expect(AUTH).not.toMatch(/handleMarketplaceInstall/);
    expect(AUTH).not.toMatch(/install=1|get\('install'\)|install: true/);
    const fn = AUTH.slice(AUTH.indexOf('async function connectIntegrationAppBound('));
    expect(fn).toMatch(/const server = await _startLoopback\(\);/);
    expect(fn).toMatch(/http:\/\/127\.0\.0\.1:\$\{LOOPBACK_PORT\}\/oauth-callback/);
    // The callback host check that guards the protocol flow is untouched.
    expect(AUTH).toMatch(/parsed\.hostname !== 'oauth-callback'/);
  });

  it('neither INT_PROVIDERS map lists zoom', () => {
    for (const rel of ['src/overlay/settings.js', 'src/overlay/integrations.js']) {
      const src = read(rel);
      const map = src.slice(src.indexOf('const INT_PROVIDERS = {'), src.indexOf('};', src.indexOf('const INT_PROVIDERS = {')));
      expect(map, rel).not.toMatch(/^\s*zoom:/m);
      expect(map, rel).toMatch(/^\s*google:/m);
    }
  });

  it('the onboarding connected-apps chip and its icon are gone', () => {
    expect(read('onboarding.js')).not.toMatch(/zoom-communications-icon/);
    expect(existsSync(path.join(D, 'assets', 'integrations', 'zoom-communications-icon.svg'))).toBe(false);
  });
});

describe('Zoom is STILL a detected meeting app', () => {
  const { detectMeetingApp } = require_(path.join(D, 'lib/meetingCapture.js'));

  it('a "Zoom Meeting" window title detects as Zoom', () => {
    expect(detectMeetingApp({ recentApps: [{ name: 'Zoom Meeting' }] })).toBe('Zoom');
    expect(detectMeetingApp({ recentApps: [{ displayName: 'Zoom Webinar', exePath: '/Applications/zoom.us.app' }] })).toBe('Zoom');
  });

  it('the auto-stop watcher still names the Zoom process', () => {
    expect(read('ipc/meeting.js')).toMatch(/pgrepName = 'zoom\.us'/);
  });
});

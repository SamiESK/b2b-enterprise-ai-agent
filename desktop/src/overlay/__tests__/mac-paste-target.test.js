/**
 * A strip paste into Messages failed with "check Accessibility permission".
 * The log said otherwise:
 *
 *   osascript -e tell application "Lovti Ayoosha 🥰" to activate …
 *   execution error: Can't get application "Lovti Ayoosha 🥰". (-1728)
 *
 * The paste activated its label, and on macOS the label is often a window
 * title — in Messages, the conversation. lib/macPasteTarget.js finds the app
 * that owns the window, and words a failure by its real cause.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const { appToActivate, pasteFailureReason } = require_(path.join(D, 'lib/macPasteTarget.js'));

// What the macOS app tracker records (lib/focusTracker.js): the app's name, and
// the window's title as the label shown everywhere.
const MESSAGES = { id: 'mac:/System/Applications/Messages.app', name: 'Messages', appName: 'Messages', displayName: 'Lovti Ayoosha 🥰' };
const CHROME = { id: 'mac:browser:Google Chrome', name: 'Google Chrome', appName: 'Google Chrome', displayName: 'Inbox (3) - Gmail' };
const SLACK = { id: 'mac:/Applications/Slack.app', name: 'Slack', appName: 'Slack', displayName: 'general (Channel) - Acme - Slack' };

describe('the app a macOS paste brings to the front', () => {
  it('a window title resolves to the app that owns it (the reported case)', () => {
    expect(appToActivate('Lovti Ayoosha 🥰', { recentApps: [MESSAGES, SLACK] })).toBe('Messages');
    expect(appToActivate('Inbox (3) - Gmail', { recentApps: [SLACK, CHROME] })).toBe('Google Chrome');
  });

  it('an app name stays that app', () => {
    expect(appToActivate('Slack', { recentApps: [MESSAGES, SLACK] })).toBe('Slack');
  });

  it('a label nobody owns falls back to the app recorded at the hotkey, then the latest app', () => {
    expect(appToActivate('Some old title', { recentApps: [MESSAGES], lastFocusedApp: { app: 'Notes' } })).toBe('Notes');
    expect(appToActivate('Some old title', { recentApps: [MESSAGES] })).toBe('Messages');
    expect(appToActivate('', { recentApps: [SLACK, MESSAGES] })).toBe('Slack');
  });

  it('never a title it cannot place, never QuickMind', () => {
    expect(appToActivate('Lovti Ayoosha 🥰', {})).toBe('');
    expect(appToActivate('QuickMind', { recentApps: [{ name: 'QuickMind', displayName: 'QuickMind' }], lastFocusedApp: { app: 'Electron' } })).toBe('');
    expect(appToActivate('x', { recentApps: [{ name: 'Electron', displayName: 'x' }, MESSAGES] })).toBe('Messages');
    expect(appToActivate(undefined, { recentApps: null, lastFocusedApp: null })).toBe('');
  });
});

describe('a failed paste says why', () => {
  it('an app that could not be brought forward is not an Accessibility problem', () => {
    const err = 'Command failed: osascript -e tell application "Lovti Ayoosha 🥰" to activate -e delay 0.03 -e tell application "System Events" to keystroke "v" using command down\n39:47: execution error: Can’t get application "Lovti Ayoosha 🥰". (-1728)';
    expect(pasteFailureReason(err)).toBe("QuickMind couldn't bring that app to the front.");
  });

  it('the Automation consent and Accessibility each point at their own fix', () => {
    expect(pasteFailureReason('execution error: Not authorized to send Apple events to System Events. (-1743)')).toMatch(/Automation/);
    expect(pasteFailureReason('System Events got an error: osascript is not allowed assistive access. (-1719)')).toMatch(/Accessibility/);
    expect(pasteFailureReason('something else entirely')).toBe("The paste didn't go through.");
  });

  it('the strip activates the owning app, and reports the real cause', () => {
    const src = readFileSync(path.join(D, 'ipc/strip.js'), 'utf8');
    expect(src).toMatch(/appToActivate\(appName, \{ recentApps: state\.recentApps, lastFocusedApp: state\.lastFocusedApp \}\)/);
    expect(src).toMatch(/const safeApp = _pasteApp\.replace\(/);
    expect(src).not.toMatch(/const safeApp = \(appName \|\| ''\)/);
    expect(src).toMatch(/_failPaste\(require\('\.\.\/lib\/macPasteTarget'\)\.pasteFailureReason\(/);
  });
});

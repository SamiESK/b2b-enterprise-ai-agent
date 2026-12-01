import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

const HELPER = read('lib/notificationIcon.js');
const BRIEF = read('ipc/dailyBrief.js');
const REMIND = read('ipc/reminders.js');

// TWO LOGOS IN ONE NOTIFICATION. The daily brief drew the QuickMind mark on the
// left (correct, and not ours to choose — macOS always badges a notification
// with the posting bundle's own icon) and again, large and washed out, on the
// right. Electron's `icon` maps to the CONTENT IMAGE on macOS, which
// Notification Center renders in the attachment slot on the right: passing the
// app icon asks for the app's own logo to be shown a second time as a picture.
// On Windows `icon` really is the toast icon and is needed.

describe('a native notification carries one logo, not two', () => {
  it('the platform rule lives in ONE place', () => {
    expect(HELPER).toMatch(/if \(process\.platform === 'darwin'\) return undefined;/);
    // …and it still supplies the real image everywhere else.
    expect(HELPER).toMatch(/resize\(\{ width: 48, height: 48 \}\)/);
  });

  it('neither notification site re-implements it', () => {
    for (const [name, src] of [['dailyBrief', BRIEF], ['reminders', REMIND]]) {
      expect(src, `${name} goes through the helper`)
        .toMatch(/require\('\.\.\/lib\/notificationIcon'\)\.notificationIcon\(\)/);
      expect(src, `${name} must not build its own notification icon`)
        .not.toMatch(/createFromPath\(APP_ICON_PATH\)/);
    }
  });

  it('a missing asset costs a logo, never the notification', () => {
    // The icon is decoration; the message is the point. Both the try/catch and
    // the isEmpty() check resolve to undefined rather than throwing into the
    // caller, which would have swallowed the whole notify.
    expect(HELPER).toMatch(/catch \{\s*return undefined;/);
    expect(HELPER).toMatch(/raw\.isEmpty\(\) \? undefined :/);
  });
});

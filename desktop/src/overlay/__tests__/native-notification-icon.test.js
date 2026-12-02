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


describe('a native notification carries one logo, not two', () => {
  it('the platform rule lives in ONE place', () => {
    expect(HELPER).toMatch(/if \(process\.platform === 'darwin'\) return undefined;/);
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
    expect(HELPER).toMatch(/catch \{\s*return undefined;/);
    expect(HELPER).toMatch(/raw\.isEmpty\(\) \? undefined :/);
  });
});

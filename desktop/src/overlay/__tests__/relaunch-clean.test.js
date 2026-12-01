/**
 * A restart the app asks for is a clean exit. relaunchApp() used app.exit(0),
 * which skips the 'quit' event that stamps the session clean, so each restart
 * (the Windows tray's glass toggle) counted as a crash toward the backdrop's
 * crash breaker, which turns the glass off after two in a row.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p) => readFileSync(resolve(__dirname, '../../..', p), 'utf8');

describe('relaunch is a clean exit', () => {
  it('stamps the session clean before exiting', () => {
    const src = read('lib/relaunch.js');
    const mark = src.indexOf("require('./crashLog').markCleanShutdown()");
    const exit = src.indexOf('app.exit(0)');
    expect(mark).toBeGreaterThan(0);
    expect(mark).toBeLessThan(exit);
  });

  it('the permission coach restart quits (which stamps clean) instead of exiting', () => {
    const coach = read('lib/permissionCoach.js');
    const block = coach.slice(coach.indexOf("ipcMain.on('perm-coach-restart'"), coach.indexOf('function _sendState'));
    expect(block).toMatch(/app\.relaunch\(\);\s*app\.quit\(\);/);
    expect(block).not.toMatch(/app\.exit\(/);
  });

  it('the only other hard exit is the second instance, before any stamp is armed', () => {
    const main = read('main.js');
    const exits = main.match(/^\s*app\.exit\(/gm) || [];   // calls, not log text
    expect(exits).toHaveLength(1);
    expect(main.indexOf('app.exit(0)')).toBeLessThan(main.indexOf('checkAndArmSessionStamp()'));
  });
});

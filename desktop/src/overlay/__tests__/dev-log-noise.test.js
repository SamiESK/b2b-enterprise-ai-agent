import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 2026-10-22, from a dev run's log: "Scheduled task tick failed: " (nothing
// after the colon) every minute, and a stack trace for one reminders list that
// timed out as the Mac woke. The first came from the local server `npm start`
// runs beside the app, whose .env database the laptop could not reach, while
// the app itself talked to the real API.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');

describe('npm start: the local server runs background jobs only when the app uses it', () => {
  const src = read('scripts/start-all.js');
  const local = new RegExp(src.match(/const APP_USES_LOCAL_SERVER = \/(.+)\/i\.test\(API_BASE\);/)[1], 'i');

  it('a local API keeps them; the real one turns them off', () => {
    for (const url of ['http://localhost:5050', 'http://127.0.0.1:5050/', 'http://[::1]:5050', 'http://localhost']) expect(local.test(url), url).toBe(true);
    for (const url of ['https://api.tryquickmind.com', 'https://localhost.evil.example', 'http://10.0.0.5:5050']) expect(local.test(url), url).toBe(false);
  });

  it('read from the same .env the app reads, and an explicit setting still wins', () => {
    expect(src).toMatch(/const API_BASE = process\.env\.API_BASE_URL \|\| envFileValue\('API_BASE_URL'\) \|\| `http:\/\/localhost:\$\{PORT\}`;/);
    expect(src).toMatch(/if \(!APP_USES_LOCAL_SERVER && serverEnv\.SCHEDULED_TASKS_DISABLED === undefined\) \{\s*serverEnv\.SCHEDULED_TASKS_DISABLED = '1';/);
    expect(src).toMatch(/const server = spawn\('node', \['server\/index\.js'\], \{\s*cwd: ROOT,\s*env: serverEnv,/);
  });
});

describe('a reminders list that could not be fetched', () => {
  it('is one line and null, not a stack trace; the bell keeps what it shows', () => {
    const ipc = read('ipc/reminders.js');
    expect(ipc).toMatch(/ipcMain\.handle\('reminders:list', async \(\) => \{\s*try \{ return await getReminders\(\); \}\s*catch \(e\) \{ console\.warn\(`\[reminders\] list failed: \$\{e && e\.message\}`\); return null; \}/);
    const bell = read('src/overlay/notifications.js');
    expect(bell).toMatch(/if \(!Array\.isArray\(reminders\)\) return;\s*\/\/ could not be fetched: keep what is shown/);
  });
});

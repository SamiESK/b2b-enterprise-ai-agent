import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const SETTINGS = read('ipc/settings.js');
const AUTH     = read('ipc/auth.js');
const STATE    = read('lib/appState.js');

/**
 * THE REINSTALL WIPE.
 *
 * Hotkeys and writing rules reset on every reinstall and never followed the
 * user to a second machine — while a cloud sync existed the whole time. The
 * cloud blob was fine; the CLIENT destroyed it:
 *
 *  - postAuthSync pulls the cloud fire-and-forget, and onboarding runs
 *    concurrently. Completing it pushed collectUserSettings(store) — the FULL
 *    local snapshot, which on a fresh install is pure defaults — and the
 *    server merge overwrote every key it was sent. One reinstall, and the
 *    cloud copy of every device's hotkeys and rules was defaults.
 *  - The glass slider stamped _settingsModifiedAt without pushing, wedging
 *    "local is newer" so this machine skipped every later cloud pull.
 *  - The strip theme push carried no watermark at all.
 *
 * The cure is one sentence: PUSHING IS EARNED BY PULLING. A session may not
 * write the cloud until it has read it.
 */
describe('pushing is earned by pulling', () => {
  it('the flag exists and is session-scoped state, not persisted', () => {
    expect(STATE).toMatch(/settingsHydrated: false,/);
    expect(SETTINGS, 'never written to the store').not.toMatch(/store\.set\(['"]settingsHydrated/);
  });

  it('hydration is marked exactly where the cloud blob is applied', () => {
    const at = AUTH.indexOf('applyUserSettings(cloudSettings)');
    expect(at).toBeGreaterThan(-1);
    expect(AUTH.slice(at, at + 600)).toMatch(/state\.settingsHydrated = true;/);
  });

  it('EVERY pull hydrates, not just the sign-in one', () => {
    // The gate shipped marked only in postAuthSync. An app you are already
    // signed into never runs that path — it pulls from main.js's startup sync —
    // so the gate stayed shut for the whole session and every hotkey change
    // logged "SKIPPED — not hydrated". The cloud kept the stale blob and the
    // next install pulled DEFAULT hotkeys back: the reinstall wipe again.
    // Marked inside applyUserSettings, which all three pulls go through.
    const at = SETTINGS.indexOf('function applyUserSettings(');
    const body = SETTINGS.slice(at, SETTINGS.indexOf('function applyUserSettingsSideEffects'));
    expect(body).toMatch(/state\.settingsHydrated = true;/);
    // …before the "local is newer" bail: reading the cloud is what earns the
    // push, not applying what was read.
    expect(body.indexOf('state.settingsHydrated = true;'))
      .toBeLessThan(body.indexOf('Skipping cloud settings'));
  });

  it('a pull that finds local newer PUSHES instead of shrugging', () => {
    // Otherwise the divergence is permanent: this machine skips the cloud
    // forever (local newer) and no other machine ever learns the local value.
    const at = SETTINGS.indexOf('Skipping cloud settings');
    expect(SETTINGS.slice(at, at + 700)).toMatch(/_pushSettingsToCloud\('local-newer-than-cloud'\)/);
    // and it goes through the door, so the gate + watermark still apply
    expect(SETTINGS).toMatch(/_pushSettingsToCloud = pushSettingsToCloud;/);
  });

  it('there is ONE door to the cloud, and it checks the gate', () => {
    const door = SETTINGS.slice(SETTINGS.indexOf('const pushSettingsToCloud'));
    expect(door.slice(0, 700)).toMatch(/if \(!state\.settingsHydrated\)/);
    expect(door.slice(0, 700)).toMatch(/SKIPPED — not hydrated/);
    // …and the watermark always rides along, for the server's LWW fence.
    expect(door.slice(0, 900)).toMatch(/payload\._settingsModifiedAt = store\.get\('_settingsModifiedAt'\)/);
    // No push site bypasses it: the only saveUserSettings CALL in this file is
    // the door's own.
    const calls = SETTINGS.match(/saveUserSettings\(/g) || [];
    expect(calls.length, 'one call site — the door').toBe(1);
  });

  it('the onboarding push is gated too — it was the wipe itself', () => {
    const at = AUTH.indexOf('settings cloud-sync SKIPPED');
    expect(at, 'the skip branch exists and says why').toBeGreaterThan(-1);
    expect(AUTH.slice(at - 400, at + 100)).toMatch(/!state\.settingsHydrated/);
  });

  it('the glass slider pushes what it stamps', () => {
    // Stamping without pushing wedged "local is newer": this machine skipped
    // every cloud pull, and no other machine ever learned the new tint.
    const at = SETTINGS.indexOf("'glass:set-tint-live'");
    expect(SETTINGS.slice(at, at + 600)).toMatch(/pushSettingsDebounced\('glass-tint'/);
  });

  it('the strip theme change stamps before it pushes', () => {
    // It used to push a full snapshot with NO watermark — under the server's
    // LWW fence an unstamped push is oldest and would be dropped; stamped, it
    // is a normal edit.
    const at = SETTINGS.indexOf('"strip-set-theme"');
    const body = SETTINGS.slice(at, at + 700);
    expect(body).toMatch(/store\.set\('_settingsModifiedAt', Date\.now\(\)\)/);
    expect(body).toMatch(/pushSettingsToCloud\('strip-theme'\)/);
  });
});

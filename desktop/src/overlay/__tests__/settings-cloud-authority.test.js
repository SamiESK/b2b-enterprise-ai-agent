import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const SETTINGS = read('ipc/settings.js');
const AUTH     = read('ipc/auth.js');
const STATE    = read('lib/appState.js');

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
    const at = SETTINGS.indexOf('function applyUserSettings(');
    const body = SETTINGS.slice(at, SETTINGS.indexOf('function applyUserSettingsSideEffects'));
    expect(body).toMatch(/state\.settingsHydrated = true;/);
    expect(body.indexOf('state.settingsHydrated = true;'))
      .toBeLessThan(body.indexOf('Skipping cloud settings'));
  });

  it('a pull that finds local newer PUSHES instead of shrugging', () => {
    const at = SETTINGS.indexOf('Skipping cloud settings');
    expect(SETTINGS.slice(at, at + 700)).toMatch(/_pushSettingsToCloud\('local-newer-than-cloud'\)/);
    expect(SETTINGS).toMatch(/_pushSettingsToCloud = pushSettingsToCloud;/);
  });

  it('there is ONE door to the cloud, and it checks the gate', () => {
    const door = SETTINGS.slice(SETTINGS.indexOf('const pushSettingsToCloud'));
    expect(door.slice(0, 700)).toMatch(/if \(!state\.settingsHydrated\)/);
    expect(door.slice(0, 700)).toMatch(/SKIPPED — not hydrated/);
    expect(door.slice(0, 900)).toMatch(/payload\._settingsModifiedAt = store\.get\('_settingsModifiedAt'\)/);
    const calls = SETTINGS.match(/saveUserSettings\(/g) || [];
    expect(calls.length, 'one call site — the door').toBe(1);
  });

  it('the onboarding push is gated too — it was the wipe itself', () => {
    const at = AUTH.indexOf('settings cloud-sync SKIPPED');
    expect(at, 'the skip branch exists and says why').toBeGreaterThan(-1);
    expect(AUTH.slice(at - 400, at + 100)).toMatch(/!state\.settingsHydrated/);
  });

  it('the glass slider pushes what it stamps', () => {
    const at = SETTINGS.indexOf("'glass:set-tint-live'");
    expect(SETTINGS.slice(at, at + 600)).toMatch(/pushSettingsDebounced\('glass-tint'/);
  });

  it('the strip theme change stamps before it pushes', () => {
    const at = SETTINGS.indexOf('"strip-set-theme"');
    const body = SETTINGS.slice(at, at + 700);
    expect(body).toMatch(/store\.set\('_settingsModifiedAt', Date\.now\(\)\)/);
    expect(body).toMatch(/pushSettingsToCloud\('strip-theme'\)/);
  });
});

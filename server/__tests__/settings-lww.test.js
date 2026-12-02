import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, '..', 'db', 'settings.js'), 'utf8');

describe('user_settings merge is last-writer-wins', () => {
  const save = SRC.slice(SRC.indexOf('async function saveUserSettings'), SRC.indexOf('async function mergeUserData'));

  it('compares the stored watermark against the incoming one', () => {
    expect(save).toMatch(/user_settings\.settings->>'_settingsModifiedAt'/);
    expect(save).toMatch(/EXCLUDED\.settings->>'_settingsModifiedAt'/);
    expect(save).toMatch(/<=/);
  });

  it('an older push changes nothing but updated_at', () => {
    expect(save).toMatch(/ELSE user_settings\.settings/);
  });

  it('treats an unstamped push as oldest — it cannot prove it saw the current state', () => {
    expect(save).toMatch(/COALESCE\(\(EXCLUDED\.settings->>'_settingsModifiedAt'\)::bigint, 0\)/);
  });

  it('still bootstraps: the first blob ever stored wins against nothing', () => {
    expect(save).toMatch(/COALESCE\(\(user_settings\.settings->>'_settingsModifiedAt'\)::bigint, 0\)/);
  });
});

describe('a user-data patch is not fenced', () => {
  const merge = SRC.slice(SRC.indexOf('async function mergeUserData'), SRC.indexOf('async function loadUserSettings'));
  const ROUTE = readFileSync(path.join(__dirname, '..', 'routes', 'settings.js'), 'utf8');

  it('merges unconditionally — no watermark comparison to lose', () => {
    expect(merge).toMatch(/SET settings = user_settings\.settings \|\| EXCLUDED\.settings/);
    expect(merge, 'no fence: a patch has no snapshot to be stale about')
      .not.toMatch(/_settingsModifiedAt/);
  });

  it('the PATCH route uses it, and PUT still uses the fenced path', () => {
    const patch = ROUTE.slice(ROUTE.indexOf("router.patch('/'"));
    expect(patch).toMatch(/await mergeUserData\(userId, safe\)/);
    expect(patch, 'the fenced path must not be reachable from PATCH')
      .not.toMatch(/await saveUserSettings\(/);
    const put = ROUTE.slice(ROUTE.indexOf("router.put('/'"), ROUTE.indexOf("router.patch('/'"));
    expect(put, 'a full snapshot stays fenced — that is the reinstall guard')
      .toMatch(/await saveUserSettings\(userId, settings\)/);
  });

  it('is still confined to the three user-data keys', () => {
    const patch = ROUTE.slice(ROUTE.indexOf("router.patch('/'"));
    expect(patch).toMatch(/const allowed = \['_stats', '_favs', '_activeConvId'\]/);
    expect(patch).toMatch(/hasOwnProperty\.call\(patch, key\)/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.join(__dirname, '..', 'db', 'settings.js'), 'utf8');

/**
 * THE SERVER IS THE LWW FENCE NOW, NOT JUST A MERGE.
 *
 * `settings || EXCLUDED.settings` overwrote every key it was sent, whatever
 * its age — the desktop's last-writer-wins existed only on the pull side. So
 * any client push made from a stale or fresh-install store clobbered the
 * newest blob for every device the user owns; that is how one reinstall reset
 * hotkeys and writing rules everywhere. Source-shape assertions, the same
 * deal as the other db files: this module needs a live pool at call time.
 */
describe('user_settings merge is last-writer-wins', () => {
  // Ends at mergeUserData, the next function — which is DELIBERATELY unfenced,
  // so letting the slice run past it would hide a fence removed from this one.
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
    // Stored side COALESCEs to 0 too, so empty-vs-anything applies the push.
    expect(save).toMatch(/COALESCE\(\(user_settings\.settings->>'_settingsModifiedAt'\)::bigint, 0\)/);
  });
});

/**
 * …BUT THE FENCE IS FOR SNAPSHOTS, AND A PATCH IS NOT ONE.
 *
 * "Wipe all data" clears the renderer's localStorage and PATCHes
 * {_stats:null,_favs:null,_activeConvId:null} to kill the cloud copy. That went
 * through the fenced path, and a patch carries no watermark, so:
 *
 *     stored 1788549508153 <= COALESCE(none, 0)   → false → keep the old blob
 *
 * The write was dropped, the API answered {success:true}, and the next sign-in
 * restored the dictation history, daily summaries and insights the user had
 * just been told were deleted. And it was never only the wipe: once ANY stamped
 * blob exists, EVERY patch was discarded, so _stats/_favs stopped syncing at all.
 */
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
    // Unfenced is only safe because a patch cannot NAME a hotkey or a writing
    // rule. The allowlist is what makes that true; it is load-bearing now.
    const patch = ROUTE.slice(ROUTE.indexOf("router.patch('/'"));
    expect(patch).toMatch(/const allowed = \['_stats', '_favs', '_activeConvId'\]/);
    expect(patch).toMatch(/hasOwnProperty\.call\(patch, key\)/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const HTML = readFileSync(path.join(D, 'overlay.html'), 'utf8');

/**
 * "I DON'T SEE NO DELETE BUTTON."
 *
 * There wasn't one. `DELETE /account` existed and was thorough — users row,
 * cascades, Redis residue, the GoTrue admin delete of the login identity. So did
 * the IPC channel, the preload bridge, and a click handler in profile.js. The
 * only missing link was the element:
 *
 *     $('qmDeleteAccount')?.addEventListener('click', …)
 *
 * `$()` returned null, `?.` swallowed it, and nothing anywhere said so. An
 * entire feature — one a user has a legal right to reach — was wired end to end
 * to a button that had never been added.
 *
 * The optional chain is what makes this silent, and it is used all over the
 * renderer for genuinely optional elements, so removing it is not the fix.
 * Pinning the set is: a handler bound to an id that exists NOWHERE is either a
 * feature nobody can reach or dead code, and both should be a decision rather
 * than a discovery.
 */

const RENDERER = readdirSync(path.join(D, 'src/overlay'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => [`src/overlay/${f}`, readFileSync(path.join(D, 'src/overlay', f), 'utf8')]);

/** ids present in overlay.html markup. */
const staticIds = new Set([...HTML.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
/** ids any renderer file builds at runtime (innerHTML templates, createElement). */
const dynamicIds = new Set();
for (const [, src] of RENDERER) {
  for (const m of src.matchAll(/id=\\?["'`]([A-Za-z0-9_-]+)/g)) dynamicIds.add(m[1]);
}

/**
 * Handlers whose element was deliberately removed. Each is dead code kept only
 * because deleting renderer files mid-flight is churn, not because it works.
 * Shrinking this list is good; growing it needs a reason in the diff.
 */
const KNOWN_DEAD = new Set([
  // overlay.html:179 — "Profile dropdown removed — profile/logout accessed via
  // sidebar profile card + profile view". These four are its orphans.
  'sidebarProfileMenu',
  'profileDropdownBtn',
  'profileBtn',
  'logoutBtn',
  // A "continue the active conversation" button that was never added. Unlike
  // the delete button this is reachable another way (the strip opens from the
  // hotkey and the pill), so it is cosmetic rather than a hole.
  'homeActiveContinue',
]);

function boundIds() {
  const out = [];
  for (const [file, src] of RENDERER) {
    for (const m of src.matchAll(/\$\('([^']+)'\)\?\.addEventListener/g)) {
      out.push({ id: m[1], where: `${file}:${src.slice(0, m.index).split('\n').length}` });
    }
  }
  return out;
}

describe('every optional-chained handler is bound to an element that exists', () => {
  it('finds no NEW handler wired to nothing', () => {
    const orphans = boundIds()
      .filter(({ id }) => !staticIds.has(id) && !dynamicIds.has(id) && !KNOWN_DEAD.has(id))
      .map(({ id, where }) => `${id} (${where})`);
    expect(orphans, `handler(s) bound to an id that exists nowhere:\n  ${orphans.join('\n  ')}`).toEqual([]);
  });

  it('the allowlist has not gone stale', () => {
    // An entry that now resolves is a handler someone revived — drop it from the
    // list rather than leaving a lie in the file.
    const revived = [...KNOWN_DEAD].filter((id) => staticIds.has(id) || dynamicIds.has(id));
    expect(revived, `KNOWN_DEAD lists ids that now exist: ${revived.join(', ')}`).toEqual([]);
  });
});

describe('account deletion is reachable', () => {
  it('has a button, not just a handler', () => {
    // The specific regression. Right-to-erasure has to be actionable, and Apple
    // requires in-app deletion for any app that creates accounts.
    expect(staticIds.has('qmDeleteAccount'), 'overlay.html needs id="qmDeleteAccount"').toBe(true);
  });

  it('the whole path is still connected behind it', () => {
    const profile = readFileSync(path.join(D, 'src/overlay/profile.js'), 'utf8');
    expect(profile).toMatch(/\$\('qmDeleteAccount'\)/);
    expect(profile, 'must go through the preload bridge').toMatch(/electronAPI\.deleteAccount\(\)/);
    expect(readFileSync(path.join(D, 'preload.js'), 'utf8'))
      .toMatch(/deleteAccount:\s*\(\)\s*=>\s*ipcRenderer\.invoke\("auth:delete-account"\)/);
  });

  it('asks before doing something irreversible', () => {
    const profile = readFileSync(path.join(D, 'src/overlay/profile.js'), 'utf8');
    const fn = profile.slice(profile.indexOf("$('qmDeleteAccount')"), profile.indexOf('electronAPI.deleteAccount()'));
    expect(fn).toMatch(/qmConfirm/);
    expect(fn).toMatch(/confirmText: 'Delete account'/);
  });
});

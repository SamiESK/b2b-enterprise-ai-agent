import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const HTML = readFileSync(path.join(D, 'overlay.html'), 'utf8');


const RENDERER = readdirSync(path.join(D, 'src/overlay'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => [`src/overlay/${f}`, readFileSync(path.join(D, 'src/overlay', f), 'utf8')]);

const staticIds = new Set([...HTML.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const dynamicIds = new Set();
for (const [, src] of RENDERER) {
  for (const m of src.matchAll(/id=\\?["'`]([A-Za-z0-9_-]+)/g)) dynamicIds.add(m[1]);
}

const KNOWN_DEAD = new Set([
  'sidebarProfileMenu',
  'profileDropdownBtn',
  'profileBtn',
  'logoutBtn',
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
    const revived = [...KNOWN_DEAD].filter((id) => staticIds.has(id) || dynamicIds.has(id));
    expect(revived, `KNOWN_DEAD lists ids that now exist: ${revived.join(', ')}`).toEqual([]);
  });
});

describe('account deletion is reachable', () => {
  it('has a button, not just a handler', () => {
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

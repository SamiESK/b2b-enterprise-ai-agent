// @vitest-environment node
/**
 * QuickMind's own Esc (lib/ownKeys.js, wired in lib/shortcuts.js).
 *
 * 2026-10-12: the Assistant pressed Esc to close Google Docs' Find, and the
 * run stopped itself, "stopped by escape", with nothing changed. uiohook sees
 * every key, QuickMind's own included, a moment after the press, and the
 * Escape claim held for the run turned it into the user's stop. Now an own
 * press is announced first and the listener skips it; the key is let go of
 * until the press has gone by, so the app gets it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require = createRequire(import.meta.url);
const { createOwnKeys, pressOwnKey } = require(path.join(D, 'lib', 'ownKeys.js'));
const SHORT = readFileSync(path.join(D, 'lib', 'shortcuts.js'), 'utf8');
const IPC = readFileSync(path.join(D, 'ipc', 'assistant.js'), 'utf8');

describe('own presses, told apart from the user\'s', () => {
  it('the next press after an announcement is QuickMind\'s, and only that one', async () => {
    const own = createOwnKeys();
    const seen = own.expect();
    expect(own.take()).toBe(true);    // QuickMind's: used up
    expect(await seen).toBe(true);
    expect(own.take()).toBe(false);   // the next one is the user's
  });

  it('with nothing announced, every press is the user\'s', () => {
    expect(createOwnKeys().take()).toBe(false);
  });

  it('an announcement nobody sees lapses, so the user\'s Esc is never eaten for long', async () => {
    let t = 0;
    const own = createOwnKeys({ ttlMs: 1500, now: () => t });
    const seen = own.expect();
    t = 1600;
    expect(own.take()).toBe(false);
    expect(await seen).toBe(false);
    expect(own.pending).toBe(0);
  });

  it('a press that never happened is forgotten', async () => {
    const own = createOwnKeys();
    const seen = own.expect();
    own.cancel();
    expect(await seen).toBe(false);
    expect(own.take()).toBe(false);
  });
});

describe('pressing it: the key let go of, then held again once the press has gone by', () => {
  function rig({ held = true } = {}) {
    const own = createOwnKeys();
    const log = [];
    let isHeld = held;
    const opts = {
      own,
      held: () => isHeld,
      unhold: () => { isHeld = false; log.push('unhold'); },
      hold: () => { isHeld = true; log.push('hold'); },
      wait: (ms) => new Promise((r) => setTimeout(r, ms === 400 ? 30 : 0)),
    };
    return { own, log, opts, isHeld: () => isHeld };
  }

  it('the app gets the press (the key is not held during it), the listener skips it, then it is held again', async () => {
    const r = rig();
    const during = [];
    const heard = [];
    await pressOwnKey(async () => {
      during.push(r.isHeld());
      setTimeout(() => heard.push(r.own.take() ? 'own' : 'user'), 0);   // the listener, a moment later
      return 'pressed';
    }, r.opts);
    expect(during).toEqual([false]);
    expect(heard).toEqual(['own']);
    expect(r.log).toEqual(['unhold', 'hold']);
  });

  it('a key that was not held is not taken: nothing to give back', async () => {
    const r = rig({ held: false });
    await pressOwnKey(async () => {}, r.opts);
    expect(r.log).toEqual([]);
  });

  it('a keystroke that fails gives the key back and announces nothing', async () => {
    const r = rig();
    await expect(pressOwnKey(async () => { throw new Error('no accessibility'); }, r.opts)).rejects.toThrow('no accessibility');
    expect(r.log).toEqual(['unhold', 'hold']);
    expect(r.own.take()).toBe(false);
  });
});

describe('lib/shortcuts.js uses it', () => {
  it('every Esc the listener or the shortcut reports is checked for QuickMind\'s own before it stops or cancels anything', () => {
    const fn = SHORT.slice(SHORT.indexOf('function cancelViaEscape('), SHORT.indexOf('/** Claim Escape for the duration of a recording'));
    expect(fn).toMatch(/if \(_ownEscape\.take\(\)\) return;/);
    expect(fn.indexOf('_ownEscape.take()')).toBeLessThan(fn.indexOf('_escClaims.values()'));
    expect(fn.indexOf('_ownEscape.take()')).toBeLessThan(fn.indexOf("'pill-cancel-via-escape'"));
    expect(fn.indexOf('_ownEscape.take()')).toBeLessThan(fn.indexOf('activeAiStreamReq.destroy()'));
  });

  it('pressOwnEscape lets go of the globalShortcut and holds it again only if something still wants Escape', () => {
    expect(SHORT).toMatch(/const \{ createOwnKeys, pressOwnKey \} = require\('\.\/ownKeys'\);/);
    expect(SHORT).toMatch(/function pressOwnEscape\(press\) \{\n\s+return pressOwnKey\(press, \{/);
    const unhold = SHORT.slice(SHORT.indexOf('function _unholdEscapeKey()'), SHORT.indexOf('function _holdEscapeKeyAgain()'));
    expect(unhold).toMatch(/globalShortcut\.unregister\('Escape'\)/);
    const hold = SHORT.slice(SHORT.indexOf('function _holdEscapeKeyAgain()'), SHORT.indexOf('function pressOwnEscape('));
    expect(hold).toMatch(/if \(_escClaims\.size \|\| state\.floatingPillRecording\) \{ armEscapeGuard\(\); return; \}/);
    expect(SHORT).toMatch(/releaseEscape,\n\s*pressOwnEscape,/);
  });

  it('the Assistant presses its Esc through it', () => {
    expect(IPC).toMatch(/pressOwn: \(press\) => require\('\.\.\/lib\/shortcuts'\)\.pressOwnEscape\(press\)/);
  });
});

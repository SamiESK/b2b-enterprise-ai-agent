import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const STRIP     = read('ipc/strip.js');
const SHORTCUTS = read('lib/shortcuts.js');
const PILL      = read('ipc/pill.js');

/**
 * THE REPLY WENT TO THE PREVIOUS CONTACT.
 *
 * Command mode snapshots the field the user issued the command from, so a
 * fire-and-forget command still lands in the right place when the answer
 * arrives a minute later and the user has wandered off. That part works.
 *
 * What it did not do was ever throw the snapshot away. The only limit on reuse
 * was an age check — five minutes — and BOTH snapshot sites are voice command
 * starts (lib/shortcuts.js and ipc/pill.js). A command typed into the strip
 * takes no snapshot at all, so it inherited whatever the last voice command
 * had left behind.
 *
 * In a messaging app that is not an abstract staleness bug. Reply to one
 * contact, switch to another, click their box, ask for a reply: the snapshot
 * still carried the FIRST contact's window, the paste re-focused it, and the
 * message was typed into the wrong conversation — with the app visibly jumping
 * back to a thread the user had left.
 *
 * Source assertions: this needs a live main process, two real windows and a
 * real foreground focus to reproduce.
 */
describe('the command origin snapshot is spent when it is used', () => {
  const fn = STRIP.slice(STRIP.indexOf('const _origin = (state.cmdOriginTarget'));
  const body = fn.slice(0, 2000);

  it('clears the snapshot at the point it is consumed', () => {
    expect(body).toMatch(/state\.cmdOriginTarget = null;/);
  });

  it('clears it immediately after reading, not after a paste that may not happen', () => {
    // If the clear hung off a success path, a failed or skipped paste would
    // leave the target behind for the NEXT command to inherit — which is the
    // whole bug, just rarer and harder to see.
    const read_ = body.indexOf('const _origin = (state.cmdOriginTarget');
    const clear = body.indexOf('state.cmdOriginTarget = null;');
    const paste = body.indexOf('convertForApp');
    expect(clear).toBeGreaterThan(read_);
    expect(clear, 'cleared before the paste work begins').toBeLessThan(paste);
  });

  it('still honours the snapshot for the command that made it', () => {
    // Consuming must not become "ignore it": the walk-away paste is THIS paste,
    // and it must still target the field the command came from.
    expect(body).toMatch(/Date\.now\(\) - state\.cmdOriginTarget\.ts < 5 \* 60 \* 1000/);
    expect(body).toMatch(/\(_origin && _origin\.app\)/);
  });

  it('falls back to live focus when there is no snapshot', () => {
    // A typed command takes no snapshot, so this path is now the normal one for
    // it — and "whatever is focused right now" is exactly right for a user who
    // just clicked into a text box.
    expect(body).toMatch(/getFocusedAppName\(\)/);
    expect(body).toMatch(/recentApps/);
  });
});

/**
 * …AND A DICTATION LEFT ONE BEHIND FOR THE NEXT COMMAND TO FIND.
 *
 * The reported sequence, on macOS, across two Spaces:
 *   dictate a message in iMessage → switch Space to a Gmail tab in Chrome →
 *   run a command there → the Mac switches back to iMessage and pastes the
 *   email draft into the message thread.
 *
 * `deepgram:start` snapshots cmdOriginTarget because the same handler serves a
 * VOICE COMMAND, whose answer lands later and must return to the field it was
 * asked from. A plain dictation writes that snapshot too and never reads it —
 * it pastes via lastFocusedApp — so it sat there, live for five minutes, and
 * the next command (typed into the strip, therefore holding no snapshot of its
 * own) used it. The macOS command paste activates the origin app BY NAME, and
 * activating an app on another Space takes the whole desktop with it.
 */
describe('a dictation does not bequeath its origin to the next command', () => {
  const at = PILL.indexOf('state._lastDictationPaste = { text: textToPaste');
  const block = PILL.slice(at, at + 6000);

  it('clears the snapshot on the dictation paste path', () => {
    expect(at, 'found the dictation delivery point').toBeGreaterThan(-1);
    expect(block).toMatch(/state\.cmdOriginTarget = null;/);
  });

  it('clears it before the exits, so copy-instead-of-paste drops it too', () => {
    // That branch returns early when focus has moved apps. Clearing on the
    // paste call alone would leak the snapshot on exactly the runs where the
    // user demonstrably wandered — the ones most likely to misfire next.
    const clear = block.indexOf('state.cmdOriginTarget = null;');
    const movedAway = block.indexOf('copied instead of pasting');
    expect(clear).toBeGreaterThan(-1);
    expect(movedAway).toBeGreaterThan(-1);
    expect(clear, 'cleared before the early return').toBeLessThan(movedAway);
  });

  it('still lets a VOICE command keep its snapshot to paste with', () => {
    // The clear lives on the dictation path only. strip.js is where a command
    // reads the snapshot, and it must still find one there.
    expect(STRIP).toMatch(/const _origin = \(state\.cmdOriginTarget/);
    expect(PILL).toMatch(/state\.cmdOriginTarget = \{/);
  });
});

describe('an abandoned run does not keep its target either', () => {
  it('clears the snapshot when the pill is cancelled', () => {
    const at = PILL.indexOf('ipcMain.on("floating-pill-cancel"');
    expect(at, 'found the cancel handler').toBeGreaterThan(-1);
    expect(PILL.slice(at, at + 900)).toMatch(/state\.cmdOriginTarget = null;/);
  });
});

describe('every path that can strand a snapshot cleans it up', () => {
  it('has a clear for each of the three ways a run ends', () => {
    // Used by a command (strip.js), finished as a dictation (pill.js), or
    // abandoned (pill.js cancel). Miss one and the snapshot outlives its run,
    // which is the whole bug in each of its shapes.
    const clears = (PILL.match(/state\.cmdOriginTarget = null;/g) || []).length
                 + (STRIP.match(/state\.cmdOriginTarget = null;/g) || []).length;
    expect(clears).toBeGreaterThanOrEqual(3);
  });
});

describe('where snapshots are taken', () => {
  it('both sites are voice command starts, which is why reuse hurt', () => {
    // Pinning the asymmetry the bug came from: if a typed-command snapshot is
    // ever added, this test should be revisited rather than silently passing.
    expect(SHORTCUTS).toMatch(/state\.cmdOriginTarget = \{/);
    expect(PILL).toMatch(/state\.cmdOriginTarget = \{/);
    // Revisited (ADR 0039): the answer to a command TYPED into the strip pastes
    // into the app behind it. Its target is taken at the paste, inside the
    // paste's own handler, and spent a few lines later in that same call, so
    // it cannot outlive that paste or be inherited by the next command.
    const sites = STRIP.match(/state\.cmdOriginTarget = \{/g) || [];
    expect(sites.length).toBe(1);
    const at = STRIP.indexOf('state.cmdOriginTarget = {');
    const handler = STRIP.lastIndexOf('ipcMain.on("replace-selection"', at);
    expect(handler).toBeGreaterThan(-1);
    expect(at - handler).toBeLessThan(2500);
    const spent = STRIP.indexOf('state.cmdOriginTarget = null;', at);
    expect(spent).toBeGreaterThan(at);
    expect(STRIP.slice(at, spent)).toMatch(/const _origin = \(state\.cmdOriginTarget && Date\.now\(\) - state\.cmdOriginTarget\.ts < 5 \* 60 \* 1000\)/);
  });

  it('each snapshot stamps its own time', () => {
    for (const [name, src] of [['shortcuts', SHORTCUTS], ['pill', PILL]]) {
      const at = src.indexOf('state.cmdOriginTarget = {');
      expect(src.slice(at, at + 400), `${name} stamps ts`).toMatch(/ts: Date\.now\(\)/);
    }
  });
});

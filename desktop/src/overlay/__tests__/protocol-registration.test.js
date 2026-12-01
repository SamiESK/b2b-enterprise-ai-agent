import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const MAIN = read('main.js');
const PKG  = JSON.parse(read('package.json'));

/**
 * "WHY DOES THE BROWSER SAY 'Electron'?"
 *
 * Because a dev run owns the quickmind:// registration. It is last-writer-wins
 * per user and it OUTLIVES the process, so `npm start` takes the handler from
 * the installed app and keeps it — and the browser names the handler from the
 * target exe's own metadata, which for the dev binary is "Electron".
 *
 * The packaged build was never wrong. This file pins both halves: that the
 * packaged path registers the real app, and that a dev run can be told to keep
 * its hands off.
 */

const block = MAIN.slice(MAIN.indexOf('// ── quickmind:// protocol registration'), MAIN.indexOf('// ── Register all IPC handlers'));

describe('the packaged app registers itself, and is named properly', () => {
  it('takes the plain branch when not running from source', () => {
    // process.defaultApp is true ONLY under the electron binary. Packaged, this
    // registers the installed QuickMind.exe.
    expect(block).toMatch(/\} else \{\s*\n\s*app\.setAsDefaultProtocolClient\("quickmind"\);\s*\n\s*\}/);
  });

  it('has the product metadata the OS prompt reads', () => {
    // The consent dialog shows the handler exe's version info, which
    // electron-builder fills from these. A blank or wrong one here is how the
    // prompt ends up naming something the user does not recognise.
    expect(PKG.build.productName).toBe('QuickMind');
    expect(PKG.description).toMatch(/QuickMind/);
    expect(PKG.build.nsis.shortcutName).toBe('QuickMind');
  });
});

describe('a dev run can be told not to steal the registration', () => {
  it('checks the opt-out BEFORE the dev branch that would overwrite it', () => {
    const optOut = block.indexOf("process.env.QM_NO_PROTOCOL_REGISTER === '1'");
    const devReg = block.indexOf('app.setAsDefaultProtocolClient("quickmind", process.execPath');
    expect(optOut).toBeGreaterThan(-1);
    expect(optOut, 'the opt-out must be evaluated first or it does nothing').toBeLessThan(devReg);
  });

  it('only applies to dev — a packaged build must always register', () => {
    // An installed app that does not own its own protocol is a broken app, so
    // the flag is gated on process.defaultApp and cannot reach the else-branch.
    expect(block).toMatch(/if \(process\.defaultApp && process\.env\.QM_NO_PROTOCOL_REGISTER === '1'\)/);
  });

  it('says out loud that it skipped, rather than silently doing nothing', () => {
    // "It silently did nothing" is the failure mode worth the one log line.
    expect(block).toMatch(/console\.log\('\[protocol\] QM_NO_PROTOCOL_REGISTER=1/);
  });
});

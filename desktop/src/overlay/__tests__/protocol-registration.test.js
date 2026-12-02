import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const cutBetween = (src, from, to) => {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor not found: ${from}`);
  const b = src.indexOf(to, a);
  if (b < 0) throw new Error(`anchor not found: ${to}`);
  return src.slice(a, b);
};

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');

const MAIN = read('main.js');
const PKG  = JSON.parse(read('package.json'));


const block = cutBetween(MAIN, "if (brand.isEnterprise()) {\n  console.log('[protocol]", 'const { saveToChatHistory } = ipcConversations.register({');

describe('the packaged app registers itself, and is named properly', () => {
  it('takes the plain branch when not running from source', () => {
    expect(block).toMatch(/\} else \{\s*\n\s*app\.setAsDefaultProtocolClient\("quickmind"\);\s*\n\s*\}/);
  });

  it('has the product metadata the OS prompt reads', () => {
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
    expect(block).toMatch(/if \(process\.defaultApp && process\.env\.QM_NO_PROTOCOL_REGISTER === '1'\)/);
  });

  it('says out loud that it skipped, rather than silently doing nothing', () => {
    expect(block).toMatch(/console\.log\('\[protocol\] QM_NO_PROTOCOL_REGISTER=1/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire as __cr } from 'module';
const { ships, shipsPattern } = __cr(import.meta.url)('./fixtures/shipped.js');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(DESKTOP, rel), 'utf8');


describe('the shared popover window', () => {
  it('has a shadow on macOS (the OS mask that clips the vibrancy), none elsewhere', () => {
    expect(read('ipc/popoverWindow.js')).toContain("hasShadow: process.platform === 'darwin', roundedCorners: true,");
    expect(read('lib/contextPickerWindow.js')).toContain("hasShadow: platform === 'darwin',");
  });
});

describe('the popover pages', () => {
  for (const [file, root] of [['notif-window.html', '#notifRoot.notif-pop'], ['transforms-window.html', '#xformRoot'], ['account-window.html', '#acctRoot.acct-pop']]) {
    it(`${file}: tags the platform before paint and drops shade + radius on mac`, () => {
      const html = read(file);
      expect(html.indexOf('<script src="platform-detect.js"></script>')).toBeLessThan(html.indexOf('<style>'));
      expect(html).toContain(`.platform-mac ${root} { background: transparent; border-radius: 0; }`);
    });
  }
  it('platform-detect.js is packaged', () => {
    expect(ships('platform-detect.js')).toBe(true);
  });
});

/**
 * A picked Chrome tab in the background, on macOS, when Chrome's "Allow
 * JavaScript from Apple Events" is off (2026-10-24: a tester picked a WhatsApp
 * tab, asked about unread messages, and was told to bring the tab to the front).
 *
 * Through the REAL lib/macCapture.js extractTextMac, with only osascript,
 * Electron's dialog and the page fetch faked:
 *   · say yes to the offer and click the item → the tab is read for THIS
 *     question (the offer used to be fire-and-forget, so the question that
 *     brought it up was answered from the title alone);
 *   · say no → the read says why, and the model is told to name the setting
 *     rather than ask the user to bring the tab to the front.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const ROOT = path.resolve(D, '..');

const WHATSAPP_PAGE = 'Chats  Priya Shah  2 unread messages  Can you send the deck before the 3 pm review?  '
  + 'Mom  Call me later when you are free  Football group  Sunday at 10, bring water  Landlord  The plumber comes Tuesday';
const SIGN_IN_PAGE = 'WhatsApp Web  Use WhatsApp on your computer  Scan the QR code with your phone  Log in with phone number instead  ' + 'Keep me signed in. '.repeat(8);

let mac, jsOn, nextAnswer, offers, userData;
let plat;

beforeAll(() => {
  // osascript, by what each script asks
  const cp = require('child_process');
  cp.exec = (cmd, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const file = (cmd.match(/"([^"]+)"$/) || [])[1];
    let script = '';
    try { script = readFileSync(file, 'utf8'); } catch { /* no script file */ }
    let out = '';
    if (/-l JavaScript/.test(cmd)) {
      // The menu is open on the item; the user clicks it.
      jsOn = true;
      out = 'QMOPEN:waiting|viewSel=1,pointer=10x10';
    } else if (script.includes('execute active tab of front window javascript "1"')) {
      out = jsOn ? 'OK:1' : 'QMERR:Executing JavaScript through AppleScript is turned off. To turn it on, from the menu bar, go to View > Developer > Allow JavaScript from Apple Events.';
    } else if (script.includes('<<<QMBODY>>>')) {
      out = `https://web.whatsapp.com/<<<QMBODY>>>${jsOn ? WHATSAPP_PAGE : ''}`;
    } else if (script.includes('title of active tab of front window')) {
      out = 'Inbox (2) - Gmail';   // another tab is the one showing
    }
    setTimeout(() => cb(null, out, ''), 0);
    return { kill() {} };
  };
  userData = mkdtempSync(path.join(os.tmpdir(), 'qm-jsae-'));
  const fakeElectron = {
    app: { getPath: () => userData, focus: () => {}, isPackaged: false },
    dialog: {
      showMessageBox: async (opts) => {
        if (/read full pages/.test(opts.message || '')) offers++;
        return { response: /read full pages/.test(opts.message || '') ? nextAnswer : 0 };
      },
    },
    screen: { getPrimaryDisplay: () => ({ workArea: {} }) },
    systemPreferences: { isTrustedAccessibilityClient: () => true, getMediaAccessStatus: () => 'granted' },
  };
  const load = Module._load;
  Module._load = function (req) { return req === 'electron' ? fakeElectron : load.apply(this, arguments); };
  const stub = (rel, exports) => { require.cache[require.resolve(path.join(D, rel))] = { id: rel, loaded: true, exports }; };
  stub('lib/automationPermission.js', { isBrowserScriptable: () => true, check: () => 'granted', TARGETS: {}, APP_NAME_KEYS: {} });
  stub('lib/urlFetch.js', { fetchUrlAsText: async () => SIGN_IN_PAGE });
  stub('lib/pdfExtract.js', { tryExtractFromBrowser: async () => null });
  plat = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  mac = require(path.join(D, 'lib/macCapture.js'));
});
afterAll(() => { Object.defineProperty(process, 'platform', plat); rmSync(userData, { recursive: true, force: true }); });

const readWhatsApp = async () => {
  const log = console.log; console.log = () => {};
  try { return await mac.extractTextMac([{ appName: 'Google Chrome', tabTitle: 'WhatsApp', displayName: 'WhatsApp' }]); }
  finally { console.log = log; }
};

describe('a WhatsApp tab in the background, Chrome’s setting off', () => {
  it('say yes and click the item: the tab is read for THIS question', async () => {
    jsOn = false; nextAnswer = 0; offers = 0;
    const r = await readWhatsApp();
    expect(offers).toBe(1);
    expect(r.text).toContain('2 unread messages');
    expect(r.jsOffApps).toEqual([]);
  }, 10000);

  it('say no: the read says why, and the model is told to name the setting', async () => {
    jsOn = false; nextAnswer = 1; offers = 0;
    const r = await readWhatsApp();
    expect(offers).toBe(1);
    expect(r.text).not.toContain('2 unread messages');
    // what came back is only the sign-in page at its public address, and it says so
    expect(r.text).toContain('could not be read from Google Chrome itself');
    expect(r.text).toContain('only its sign-in page');
    expect(r.jsOffApps).toEqual(['Google Chrome']);
    const notice = mac.jsFromAeNotice(r.jsOffApps);
    expect(notice).toMatch(/^\[QuickMind can't read tabs in the background in Google Chrome because/);
    expect(notice).toContain('View → Developer → Allow JavaScript from Apple Events');
    expect(notice).toContain('Settings → Permissions → Chrome Page Reading → Enable');
    expect(notice).toContain('Do not ask them to bring the tab to the front instead.');
  });

  it('"Don’t Ask Again" on file: no offer, still the reason', async () => {
    writeFileSync(path.join(userData, '.qm-jsae-prompt-optout'), '1');   // lib/macCapture.js _jsAeOptOutMarker
    jsOn = false; nextAnswer = 0; offers = 0;
    const r = await readWhatsApp();
    expect(offers).toBe(0);
    expect(r.jsOffApps).toEqual(['Google Chrome']);
  });
});

describe('the notice is one of QuickMind’s own, on both sides', () => {
  const notice = () => mac.jsFromAeNotice(['Google Chrome']);

  it('kept in the prompt, never counted as screen text', () => {
    const { withoutContextMarkers, isContextMarker } = require(path.join(D, 'lib/contextRules.js'));
    const sc = `[Browser tab — WhatsApp · https://web.whatsapp.com/]\n(page)\n\n${notice()}`;
    expect(withoutContextMarkers(sc)).toBe('[Browser tab — WhatsApp · https://web.whatsapp.com/]\n(page)');
    expect(isContextMarker(notice())).toBe(true);
    const { withoutNotices } = require(path.join(ROOT, 'server/contextNotices.js'));
    expect(withoutNotices(sc)).toBe('[Browser tab — WhatsApp · https://web.whatsapp.com/]\n(page)');
  });

  it('a browser other than Chrome is not sent to the Chrome-only Settings row', () => {
    const n = mac.jsFromAeNotice(['Brave Browser']);
    expect(n).toContain('in Brave Browser, View → Developer');
    expect(n).not.toContain('Chrome Page Reading');
    expect(mac.jsFromAeNotice([])).toBe(null);
  });

  it('commandContext adds it after a picked tab the browser refused', () => {
    const src = readFileSync(path.join(D, 'lib/commandContext.js'), 'utf8');
    expect(src).toContain('const { text: pageText, failedSpecs, jsOffApps, appNotes = [] } = await extractTextMac(specs, { command });');
    expect(src).toMatch(/const _jsNotice = require\('\.\/macCapture'\)\.jsFromAeNotice\(jsOffApps\);\s*if \(_jsNotice\) sc = sc \? `\$\{sc\}\\n\\n\$\{_jsNotice\}` : _jsNotice;/);
  });

  it('the offer is awaited during the read, never fire-and-forget', () => {
    const src = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');
    const ensure = src.slice(src.indexOf('async function _ensureChromeJSFromAE('), src.indexOf('function jsFromAeOff('));
    expect(ensure).toContain('enabled = await promptEnableJsFromAE(appName);');
    expect(ensure).not.toMatch(/promptEnableJsFromAE\(appName\)\.catch/);
  });
});

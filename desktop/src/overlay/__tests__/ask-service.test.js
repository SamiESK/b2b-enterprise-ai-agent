import { describe, it, expect } from 'vitest';
import { readFileSync, mkdtempSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const svc = require_(path.join(D, 'lib', 'askService.js'));
const read = (p) => readFileSync(path.join(D, p), 'utf8').replace(/^\s*\/\/.*$/gm, '');

/**
 * "Ask QuickMind" from any app's right-click menu. On macOS that is a Service:
 * a Quick Action bundle in ~/Library/Services that receives the selection and
 * opens quickmind://ask?text=… . The bundle's two files are generated here;
 * these tests pin their shape and the URL contract on the receiving end.
 */

describe('the Quick Action bundle', () => {
  it('Info.plist registers a text service named as the in-app menu row', () => {
    const p = svc.serviceInfoPlist();
    expect(p).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    expect(p).toContain('<key>NSServices</key>');
    expect(p).toContain('<string>Ask QuickMind</string>');
    expect(p).toContain('<string>runWorkflowAsService</string>');
    expect(p).toContain('<string>public.utf8-plain-text</string>');
    // The same label the in-app context menu uses — one name for one action.
    // QuickMind's app reads "Ask QuickMind"; a company's own app shows its name (ADR 0037).
    expect(read('lib/contextMenu.js')).toContain("label: require('./brand').text('Ask QuickMind')");
  });

  it('document.wflow is one Run Shell Script action taking the text as arguments', () => {
    const w = svc.serviceWorkflow();
    expect(w).toContain('<string>/System/Library/Automator/Run Shell Script.action</string>');
    expect(w).toContain('<key>inputMethod</key>\n\t\t\t\t\t<integer>1</integer>'); // as arguments
    expect(w).toContain('<string>com.apple.Automator.servicesMenu</string>');
    expect(w).toContain('<string>com.apple.Automator.text</string>');
    // The script is inside the plist, XML-escaped, and opens the ask URL.
    expect(w).toContain('open &quot;quickmind://ask?text=$enc&quot;'.replace(/&quot;/g, '"'));
  });

  it('the shell script URL-encodes with perl (present on every macOS) and opens the app', () => {
    const s = svc.askShellScript();
    expect(s).toContain('perl -pe');
    expect(s).toContain('sprintf("%%%02X", ord($1))');
    expect(s).toContain('open "quickmind://ask?text=$enc"');
    expect(s).toContain('[ -z "$enc" ] && exit 0');
  });

  it('both files are well-formed plists (every <key> is followed by a value, tags balance)', () => {
    for (const body of [svc.serviceInfoPlist(), svc.serviceWorkflow()]) {
      // Open tags may carry attributes (<plist version="1.0">); <dict/> is self-closing and skipped.
      const tags = [...body.matchAll(/<(\/?)(dict|array|plist)(?:\s[^>]*)?>/g)];
      const stack = [];
      for (const [, close, name] of tags) {
        if (!close) stack.push(name);
        else expect(stack.pop()).toBe(name);
      }
      expect(stack).toEqual([]);
      expect(body).not.toMatch(/<key>[^<]*<\/key>\s*<key>/); // a key with no value
    }
  });
});

describe('quickmind://ask?text=… on the receiving end', () => {
  it('decodes the text', () => {
    expect(svc.parseAskUrl('quickmind://ask?text=delaware%20llc%20cost')).toEqual({ text: 'delaware llc cost' });
    expect(svc.parseAskUrl('quickmind://ask?text=a%0Ab')).toEqual({ text: 'a\nb' });
  });

  it('is strict about what it accepts — the URL is input from any process', () => {
    expect(svc.parseAskUrl('quickmind://ask')).toBeNull();
    expect(svc.parseAskUrl('quickmind://ask?text=%20%20')).toBeNull();
    expect(svc.parseAskUrl('quickmind://open')).toBeNull();
    expect(svc.parseAskUrl('quickmind://askx?text=hi')).toBeNull();
    expect(svc.parseAskUrl('quickmind://ask/evil?text=hi')).toBeNull();
    expect(svc.parseAskUrl(null)).toBeNull();
  });

  it('caps the length', () => {
    const r = svc.parseAskUrl('quickmind://ask?text=' + 'x'.repeat(svc.ASK_TEXT_MAX + 500));
    expect(r.text.length).toBe(svc.ASK_TEXT_MAX);
  });
});

describe('the install is idempotent', () => {
  it('writes once, then leaves byte-equal files alone and does not poke pbs', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'qm-ask-'));
    let pokes = 0;
    const refresh = () => { pokes++; };
    const a = svc.installAskService({ home, refresh });
    expect(a.wrote).toBe(true);
    expect(a.path).toBe(path.join(home, 'Library', 'Services', 'Ask QuickMind.workflow'));
    expect(readdirSync(path.join(a.path, 'Contents')).sort()).toEqual(['Info.plist', 'document.wflow']);
    const b = svc.installAskService({ home, refresh });
    expect(b.wrote).toBe(false);
    expect(pokes).toBe(1);
    // A stale bundle (older script) is rewritten.
    writeFileSync(path.join(a.path, 'Contents', 'document.wflow'), 'old');
    expect(svc.installAskService({ home, refresh }).wrote).toBe(true);
    expect(pokes).toBe(2);
    expect(existsSync(path.join(a.path, 'Contents', 'Info.plist'))).toBe(true);
  });
});

describe('wiring', () => {
  it('main installs the service on macOS at launch (not in a company\'s own app, ADR 0037)', () => {
    const src = read('main.js');
    const at = src.indexOf("if (process.platform === 'darwin' && !brand.isEnterprise()) {\n    try {\n      const r = require('./lib/askService')");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at)).toContain("require('./lib/askService').installAskService()");
  });

  it('auth.js routes the ask URL on both open-url and second-instance to the strip', () => {
    const src = read('ipc/auth.js');
    expect(src).toMatch(/url\.startsWith\(askService\.ASK_URL_PREFIX\)\) \{\s*handleAskUrl\(url\);/);
    expect(src).toMatch(/argv\.find\(\(a\) => a\.startsWith\(askService\.ASK_URL_PREFIX\)\)/);
    const fn = src.slice(src.indexOf('function handleAskUrl'), src.indexOf('app.on("open-url"'));
    // The SAME delivery the in-app "Ask QuickMind" row uses.
    expect(fn).toContain("state._pendingStripUserMessage = { transcript: ask.text, run: true };");
    expect(fn).toContain("windowManager.expandStrip(store, { mode: 'command' })");
    // Not before sign-in: nothing to send it to.
    expect(fn).toMatch(/isOnboarding\(\)\) \{ _focusApp\(\); return true; \}/);
  });
});

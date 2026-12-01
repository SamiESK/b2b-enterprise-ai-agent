/**
 * Reading a native window whose accessibility tree System Events cannot read
 * in time — WhatsApp, Messages, any Mac Catalyst app (2026-10-25: "seems like
 * quickmind is unable to read whatsapp"; "it should be able to answer things
 * like how many unread messages do i have, what is this about").
 *
 * In the user's log both System Events passes died at their caps — 3.5 s and
 * 3.0 s to the millisecond — with a blank "Command failed": the whole tree in
 * one call never returns, and the node-by-node walk blocked on ONE call. So
 * after entireContents() the raw accessibility walker runs in native mode:
 * every request to the app bounded by AXUIElementSetMessagingTimeout, element
 * labels harvested (a Catalyst chat row's "3 unread messages" lives in its
 * label, never in a text inside it), visible rows preferred, both ends kept.
 * An app that timed entireContents() out skips it next time. The System
 * Events DFS stays only for a bridge that could not start. The walker's
 * scripts are built here from the real builder and parsed; the order of the
 * readers is pinned by source.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (...p) => readFileSync(path.join(D, ...p), 'utf8');
const MC = read('lib', 'macCapture.js');
const fnSrc = (name) => {
  const s = MC.indexOf(`function ${name}(`);
  expect(s, `${name} must exist`).toBeGreaterThan(0);
  return MC.slice(s, MC.indexOf('\n}\n', s) + 2);
};
const build = new Function(`return ${fnSrc('_axRawTreeScript')}`)();

describe('the raw walker in native mode', () => {
  const native = build('WhatsApp', 6000, { native: true });
  const chrome = build('Google Chrome', 6000);

  it('both scripts parse', () => {
    expect(() => new Function(native)).not.toThrow();
    expect(() => new Function(chrome)).not.toThrow();
  });

  it('bounds every request to the app, so one stalled fetch cannot hold the walk, and counts the stalls', () => {
    expect(native).toContain('const CALL_TIMEOUT_S = 0.6;');
    expect(native).toContain('$.AXUIElementSetMessagingTimeout(app, CALL_TIMEOUT_S)');
    expect(native).toContain('if (rc === -25204) stalls++;');
    expect(native).toContain('const NODE_CAP = 8000, TIME_MS = 4500;');
  });

  it('finds the app by its name compared alike when System Events does not know it by the exact one', () => {
    expect(native).toContain("Application('System Events').processes.byName(APP).unixId()");
    expect(native).toContain('$.NSWorkspace.sharedWorkspace.runningApplications');
    expect(native).toContain('norm(ObjC.unwrap(a.localizedName)) === norm(APP)');
    expect(native).toContain('const APP = "WhatsApp";');
  });

  it('reads element labels, prefers the rows on screen, and keeps both ends under a QMX header', () => {
    expect(native).toContain('const NATIVE = true;');
    expect(native).toMatch(/const LABELLED = NATIVE \? \{ "AXCell":1,"AXRow":1,"AXOutlineRow":1,"AXButton":1,"AXGroup":1/);
    expect(native).toContain("copyAttr(el, 'AXVisibleChildren')");
    expect(native).toContain("copyAttr(el, 'AXVisibleRows')");
    expect(native).toContain('Math.floor(LIMIT * 0.4)');
    expect(native).toMatch(/return "QMX:" \+ visited \+ "," \+ stalls \+ "," \+ labels \+ ","/);
  });

  it('the Chrome walk is what it was: no per-call timeout, the head kept, the QMN header', () => {
    expect(chrome).toContain('const NATIVE = false;');
    expect(chrome).toContain('const CALL_TIMEOUT_S = 0;');
    expect(chrome).toContain('const NODE_CAP = 15000, TIME_MS = 6000;');
    expect(chrome).toContain('return "QMN:" + visited + "|" + text;');
  });
});

describe('the order of the readers for a native window', () => {
  const fn = fnSrc('_extractAXTextMac');

  it('entireContents first unless it timed out before; then the raw walker; the DFS only if the raw bridge could not start', () => {
    expect(fn).toContain('if (!_slowEntire.has(appName)) { const t = await entire(); if (t) return t; }');
    expect(fn).toContain('const raw = await _runRawNative(appName, LIMIT, charLimit);');
    expect(fn).toMatch(/if \(raw\.text\) return raw\.text;[\s\S]*if \(raw\.bridgeFailed\) \{[\s\S]*_axDfsScript\(appName, LIMIT\), 3000, 'dfs'/);
    const iEntire = fn.indexOf('const entire = async');
    const iRaw = fn.indexOf('_runRawNative(');
    const iDfs = fn.indexOf("'dfs'");
    expect(iEntire).toBeGreaterThan(0);
    expect(iEntire).toBeLessThan(iRaw);
    expect(iRaw).toBeLessThan(iDfs);
    expect(fn).toContain('if (timedOut) _slowEntire.add(appName); else if (out) _slowEntire.delete(appName);');
    expect(MC).toContain('const _slowEntire = new Set();');
  });

  it('a time cap is logged as one, never as a blank "Command failed"', () => {
    expect(fn).toContain('timedOut = !!err.killed;');
    expect(fn).toContain('timed out at ${timeoutMs} ms');
  });

  it('the raw run: a time cap is not a bridge failure, a QMERR is; the header is read into the log line', () => {
    const rn = fnSrc('_runRawNative');
    expect(rn).toContain('{ native: true }), CAP_MS, 40)');
    expect(rn).toMatch(/if \(err\) \{[\s\S]*?return \{ text: null, bridgeFailed: false \};/);
    expect(rn).toMatch(/if \(!out \|\| out\.startsWith\('QMERR:'\)\) \{[\s\S]*?return \{ text: null, bridgeFailed: true \};/);
    expect(rn).toContain('out.match(/^QMX:(\\d+),(\\d+),(\\d+),(\\d+)\\|/)');
    expect(rn).toContain('raw-native → ${text.trim().length} chars (${stat}, ${wall} ms wall)');
  });
});

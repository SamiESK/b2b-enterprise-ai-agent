import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');

describe('the Apple-Events probe distinguishes "off" from "could not ask"', () => {
  it('has one shared definition of what "off" looks like', () => {
    expect(MC).toMatch(/const JS_AE_OFF_RE = /);
    expect((MC.match(/JavaScript through AppleScript is turned off/g) || []).length).toBe(1);
  });

  it('answers with three states, not a boolean', () => {
    const fn = MC.slice(MC.indexOf('async function _jsFromAeState'), MC.indexOf('async function _jsFromAeWorks'));
    expect(fn).toMatch(/return 'on'/);
    expect(fn).toMatch(/return 'off'/);
    expect(fn).toMatch(/return 'unknown'/);
    expect(fn).toMatch(/JS_AE_OFF_RE\.test\(out\)\)\s*return 'off'/);
    expect(fn.indexOf('AUTOMATION_DENIED_RE.test(out)')).toBeGreaterThan(-1);
    expect(fn.indexOf('AUTOMATION_DENIED_RE.test(out)')).toBeLessThan(fn.indexOf('JS_AE_OFF_RE.test(out)'));
  });

  it('the page reader does not try to fix a refused Automation grant with the JavaScript switch', () => {
    expect(MC).toMatch(/&& !AUTOMATION_DENIED_RE\.test\(out\) && JS_AE_OFF_RE\.test\(out\)\) \{\s*\n\s*const enabled = await _ensureChromeJSFromAE\(appName\);/);
  });

  it('prompts ONLY on a definite off — on EVERY path that can prompt by itself', () => {
    for (const name of ['async function _ensureChromeJSFromAE', 'async function offerJsAeIfOff']) {
      const fn = MC.slice(MC.indexOf(name));
      const body = fn.slice(0, fn.indexOf('\n}'));
      expect(body.length, name).toBeGreaterThan(0);
      const gate = body.indexOf("state !== 'off'");
      const prompt = body.indexOf('promptEnableJsFromAE(');
      expect(gate, `${name}: no guard against prompting on an inconclusive probe`).toBeGreaterThan(-1);
      expect(prompt, name).toBeGreaterThan(gate);
      expect(body, `${name}: the boolean form cannot tell "off" from "could not ask"`).not.toMatch(/_jsFromAeWorks\(/);
    }
    const callers = [...MC.matchAll(/\n(?:async )?function (\w+)\([^)]*\) \{[\s\S]*?\n\}/g)]
      .filter((m) => m[1] !== 'promptEnableJsFromAE' && /promptEnableJsFromAE\(/.test(m[0]))
      .map((m) => m[1]);
    expect(callers.sort()).toEqual(['_ensureChromeJSFromAE', 'offerJsAeIfOff']);
  });

  it('still reports the DOM tier as unavailable when it cannot ask', () => {
    const fn = MC.slice(MC.indexOf('async function _jsFromAeWorks'), MC.indexOf('async function _jsFromAeWorks') + 400);
    expect(fn).toMatch(/=== 'on'/);
  });
});

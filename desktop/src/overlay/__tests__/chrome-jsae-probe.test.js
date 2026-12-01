import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const MC = readFileSync(path.join(D, 'lib/macCapture.js'), 'utf8');

/**
 * IT ASKED PEOPLE TO ENABLE A SETTING THAT WAS ALREADY ENABLED.
 *
 * "Allow JavaScript from Apple Events" is probed by running a trivial script in
 * Chrome's front tab. That probe fails for many reasons and only ONE of them is
 * the toggle being off: Chrome may have no front window, the active tab may be a
 * chrome:// page or the Web Store where injected JS is refused outright,
 * Automation permission may not be granted, or the 4s timeout may win during
 * startup.
 *
 * Collapsing all of those into "off" produced a modal — about GOOGLE CHROME,
 * while the user was working in SAFARI — asking them to turn on something that
 * had been on for weeks. The field log caught the contradiction directly:
 *
 *   18:19:29  [QM ensureChromeJSFromAE] Google Chrome: ... is OFF — offering auto-enable.
 *   18:19:36  [QM jsae] Google Chrome: QMOPEN:already-on
 *
 * Chrome names the real refusal, and the extraction path had always matched on
 * that string. The probe simply never did.
 *
 * Source assertions: this needs macOS, a running Chrome, and AppleScript.
 */
describe('the Apple-Events probe distinguishes "off" from "could not ask"', () => {
  it('has one shared definition of what "off" looks like', () => {
    // Two copies of this regex would let the probe and the extraction path drift
    // into disagreeing about the same error string.
    expect(MC).toMatch(/const JS_AE_OFF_RE = /);
    expect((MC.match(/JavaScript through AppleScript is turned off/g) || []).length).toBe(1);
  });

  it('answers with three states, not a boolean', () => {
    const fn = MC.slice(MC.indexOf('async function _jsFromAeState'), MC.indexOf('async function _jsFromAeWorks'));
    expect(fn).toMatch(/return 'on'/);
    expect(fn).toMatch(/return 'off'/);
    expect(fn).toMatch(/return 'unknown'/);
    // Only the named error means off; everything else is unknown.
    expect(fn).toMatch(/JS_AE_OFF_RE\.test\(out\)\)\s*return 'off'/);
    // …and a refused Automation grant ("not authorized to send Apple events",
    // which the off pattern also matches) is ruled out before it.
    expect(fn.indexOf('AUTOMATION_DENIED_RE.test(out)')).toBeGreaterThan(-1);
    expect(fn.indexOf('AUTOMATION_DENIED_RE.test(out)')).toBeLessThan(fn.indexOf('JS_AE_OFF_RE.test(out)'));
  });

  it('the page reader does not try to fix a refused Automation grant with the JavaScript switch', () => {
    expect(MC).toMatch(/&& !AUTOMATION_DENIED_RE\.test\(out\) && JS_AE_OFF_RE\.test\(out\)\) \{\s*\n\s*const enabled = await _ensureChromeJSFromAE\(appName\);/);
  });

  it('prompts ONLY on a definite off — on EVERY path that can prompt by itself', () => {
    // THE REGRESSION. A prompt on anything short of a real answer is the bug.
    // The command-time path was fixed first; the proactive offer (the focus
    // tracker, each time Chrome comes forward) kept the boolean and asked on
    // every Chrome launch, from the New Tab page (2026-10-26). Both are held
    // here. (Settings' "Enable" button forces the prompt on purpose: the user
    // asked for it.)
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
    // No other function in the file raises the offer on its own.
    const callers = [...MC.matchAll(/\n(?:async )?function (\w+)\([^)]*\) \{[\s\S]*?\n\}/g)]
      .filter((m) => m[1] !== 'promptEnableJsFromAE' && /promptEnableJsFromAE\(/.test(m[0]))
      .map((m) => m[1]);
    expect(callers.sort()).toEqual(['_ensureChromeJSFromAE', 'offerJsAeIfOff']);
  });

  it('still reports the DOM tier as unavailable when it cannot ask', () => {
    // Silence is not optimism: an unknown probe must not be treated as 'on', or
    // the caller skips the fallback ladder and reads nothing.
    const fn = MC.slice(MC.indexOf('async function _jsFromAeWorks'), MC.indexOf('async function _jsFromAeWorks') + 400);
    expect(fn).toMatch(/=== 'on'/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '../../..');
const src = readFileSync(path.join(desktopRoot, 'lib/dictionaryCorrection.js'), 'utf8');
const script = src.match(/const script = `([\s\S]*?)`;/)?.[1] || '';

// `_readFieldText` needs a focused window and a live osascript, so the reply
// contract and the AppleScript that produces it are asserted at source level
// (see CLAUDE.md on this file's testing shape).

describe('macOS field-read AppleScript', () => {
  it('exists and is a System Events tell block', () => {
    expect(script).toMatch(/^tell application "System Events"/);
    expect(script.trim()).toMatch(/end tell$/);
  });

  // Chromium and Electron keep their accessibility tree switched off until an
  // assistive client asks. Without this, every read in Chrome, Edge, Slack,
  // VS Code and Discord came back empty — the reported symptom.
  it('asks Chromium/Electron apps to publish their accessibility tree', () => {
    expect(script).toMatch(/set value of attribute "AXManualAccessibility" of frontApp to true/);
  });

  it('wraps the AXManualAccessibility poke so a native app that lacks it cannot abort the read', () => {
    const i = script.indexOf('AXManualAccessibility');
    const before = script.slice(0, i);
    const after = script.slice(i);
    expect(before.lastIndexOf('try')).toBeGreaterThan(before.lastIndexOf('end try'));
    expect(after).toMatch(/^[^]*?end try/);
  });

  it('sets it BEFORE reading the focused element', () => {
    expect(script.indexOf('AXManualAccessibility')).toBeLessThan(script.indexOf('AXFocusedUIElement'));
  });

  it('falls back to the focused window when the process has no focused element', () => {
    expect(script).toMatch(/AXFocusedWindow/);
  });

  it('tries the alternate text attributes, not AXValue alone', () => {
    for (const attr of ['AXValue', 'AXSelectedText', 'AXTitle', 'AXDescription']) {
      expect(script).toContain(`"${attr}"`);
    }
  });

  // A bare string cannot separate "field is empty" from "app publishes nothing"
  // from "nothing is focused", and conflating them is what kept the failure
  // invisible.
  it('answers with a tagged reply', () => {
    expect(script).toMatch(/return "ok\|"/);
    expect(script).toMatch(/return "empty\|"/);
    expect(script).toMatch(/return "none\|"/);
  });
});

describe('field-read outcome reporting', () => {
  it('parses each tag to a distinct outcome', () => {
    expect(src).toMatch(/if \(tag === 'ok'\)/);
    expect(src).toMatch(/if \(tag === 'empty'\)/);
    expect(src).toMatch(/if \(tag === 'none'\)/);
  });

  it('splits on the FIRST bar, so field text containing one survives', () => {
    expect(src).toMatch(/const bar = out\.indexOf\('\|'\)/);
    expect(src).toMatch(/out\.slice\(bar \+ 1\)/);
  });

  // The latch bug: `else _axOk = true` meant one read that exited 0 with empty
  // output marked accessibility healthy forever and silenced every real failure
  // after it. That is why the reported log had no warning in it at all.
  it('no longer latches accessibility as healthy', () => {
    expect(src).not.toMatch(/_axOk/);
    expect(src).not.toMatch(/_axWarned/);
  });

  it('reports on change rather than once per process', () => {
    expect(src).toMatch(/_lastReadOutcome/);
    expect(src).toMatch(/if \(key === _lastReadOutcome\) return;/);
  });

  it('reports an empty read distinctly from a refused one', () => {
    expect(src).toMatch(/not publishing its field contents over accessibility/);
    expect(src).toMatch(/Automation\/System Events not granted/);
  });

  it('says something when Enter produced no usable reading', () => {
    expect(src).toMatch(/no usable field reading — nothing to diff/);
  });

  it('allows the first read time to build a tree that did not exist', () => {
    expect(src).toMatch(/timeout: 3000/);
  });
});

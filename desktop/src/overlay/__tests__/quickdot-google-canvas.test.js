import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/**
 * "I can't see the QuickDot in Google Sheets when highlighting text, or all
 * text, or some selected text." Google Docs / Sheets / Slides draw on a canvas
 * and keep focus in a hidden input. AX read THAT: a drag got the input's
 * geometry (the log said "show dot … via=ax", nothing visible); Cmd+A got an
 * empty selection (no dot at all).
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const MD = read('ipc/magicDot.js');

describe('QuickDot in Google Docs / Sheets / Slides', () => {
  it('recognises the editors by the focused window (tab) title', () => {
    expect(MD).toMatch(/const GOOGLE_CANVAS_TITLE = \/\\bGoogle \(\?:Docs\|Sheets\|Slides\)\\b\/;/);
    const re = /\bGoogle (?:Docs|Sheets|Slides)\b/;
    for (const t of ['Budget 2026 - Google Sheets', 'ReelHunter - Phase 1 Bugs - Google Docs', 'Pitch - Google Slides']) expect(re.test(t)).toBe(true);
    for (const t of ['Gmail', 'Google Search', 'Dockerfile — QuickMind']) expect(re.test(t)).toBe(false);
    expect(read('lib/macSelection.js')).toMatch(/function focusedWindowTitle\(\)/);
  });

  it('places the dot at the gesture and always reads the text at action time', () => {
    const g = MD.slice(MD.indexOf('const _gCanvas ='), MD.indexOf('// ── FALLBACK: gesture-placed dot'));
    // At the drag's end in reading order (lib/quickDotPlace.js dragEnd): the
    // release, or the press for a drag upward; Cmd+A, the cursor.
    expect(g).toMatch(/const _g = dragEnd\(_dragFrom, _gesturePoint\);\s*endRect = \{ endX: _g\.x, centerY: _g\.y, source: 'gesture' \};/);
    expect(g).toMatch(/_activeSelectionText = '';\s*_pendingSelectionRead = true;/);
    expect(g).toMatch(/macSelected = true;/);
  });

  it('is EDITABLE, and the slow osascript probe (hidden input, selLen=0) cannot overwrite it', () => {
    // "It says the text isn't editable… it doesn't actually replace": the probe
    // landed ~0.2s after the dot and set false, hiding Replace and turning a
    // Replace action into Copy.
    const g = MD.slice(MD.indexOf('const _gCanvas ='), MD.indexOf('// ── FALLBACK: gesture-placed dot'));
    expect(g).toMatch(/_editableOverride = true;\s*_isEditable = true;\s*_editablePromise = Promise\.resolve\(true\);/);
    expect(g).not.toMatch(/_checkMacEditable\(\)/);
    expect(MD).toMatch(/_isEditable = _editableOverride !== null \? _editableOverride : \(valSettable && selText\.length > 0\);/);
    // reset at every new gesture, so the override never leaks to another app
    expect((MD.match(/_isEditable = false;\s*_editableOverride = null;/g) || []).length).toBe(2);
  });

  it('runs before the "no geometry, no dot" guard, so Cmd+A (an empty AX read) still shows the dot', () => {
    expect(MD.indexOf('const _gCanvas =')).toBeLessThan(MD.indexOf('if (!endRect && !macSelected) {'));
  });

  it('anywhere else, an AX end point is trusted only if it agrees with the gesture', () => {
    // "Sometimes it puts the dot somewhere in the middle, outside the app."
    // The rule itself is lib/quickDotPlace.js (shared with Windows, tested in
    // quickdot-place.test.js); here, that macOS hands it the gesture, the window
    // and the displays in AX's own space.
    expect(MD).toMatch(/const why = _implausibleEnd\(endRect\.endX, endRect\.centerY, source\);/);
    const ctx = MD.slice(MD.indexOf('function _endContext('), MD.indexOf('function _implausibleEnd('));
    expect(ctx).toMatch(/focusedWindowFrame\(\)/);
    expect(ctx).toMatch(/win = \{ x: f\.x, y: f\.y, width: f\.w, height: f\.h \};/);
    expect(ctx).toMatch(/return \{ source, bounds: _selectionBounds, gesture: _gesturePoint, displays, window: win \};/);
    expect(MD).toMatch(/return implausibleEnd\(\{ x, y \}, _endContext\(source\)\);/);
    expect(read('lib/macSelection.js')).toMatch(/function focusedWindowFrame\(\)/);
  });
});

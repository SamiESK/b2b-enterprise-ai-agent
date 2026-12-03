import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const AI = readFileSync(path.resolve(SERVER, 'routes/ai.js'), 'utf8');
const S = require_(path.resolve(SERVER, 'screenEditIntent.js'));
const N = require_(path.resolve(SERVER, 'noteIntent.js'));
const A = require_(path.resolve(SERVER, 'assistantCapabilities.js'));
const { decide } = require_(path.resolve(SERVER, 'scorecard/todayRouting.js'));

const ASKS = [
  'make a PowerPoint on the Q3 results',
  'make me a 6-slide deck on the Q3 results',
  'create slides about our roadmap',
  'put together a slide deck from these numbers',
  'turn this page into slides',
  'make a powerpoint presentation from this page',
  'build a presentation for Monday\'s board meeting',
  'export the table as a pptx',
  'create a new deck with the changes on this page',
];

const ON_SCREEN = [
  'edit this slide',
  'fix the typo on this slide',
  'add a slide to this deck',
  'make the title on this slide bold',
  'change the chart in this deck',
];

const NEITHER = [
  'tell Lee I will send the deck tonight',
  'what is a good length for a presentation?',
  'how many slides should a pitch have',
];

describe('"make a PowerPoint" is a file, not something to do on screen', () => {
  it('names a file, so neither the screen edit nor the Assistant takes it', () => {
    for (const c of ASKS) {
      expect(S.namesFile(c), c).toBe(true);
      expect(S.editsWhatsOnScreen(c), c).toBe(false);
      expect(A.askedFor(c, ['document_edit', 'app_type', 'computer_task', 'messages_send']), c).toBe(null);
    }
  });

  it('a deck asked for forces the file when the model leaves the block out', () => {
    for (const c of ASKS) expect(S.asksForDeck(c), c).toBe(true);
    for (const c of [...ON_SCREEN, ...NEITHER]) expect(S.asksForDeck(c), c).toBe(false);
  });

  it('changing a slide or deck open on screen stays on screen', () => {
    for (const c of ON_SCREEN) {
      expect(S.editsWhatsOnScreen(c), c).toBe(true);
      expect(S.namesFile(c), c).toBe(false);
    }
  });

  it('a deck is a file, not a note', () => {
    expect(N.suppressForcedFile('make a deck from my notes', '')).toBe(false);
    expect(N.suppressForcedFile('make a powerpoint presentation and save it in my notes', '')).toBe(false);
  });

  it('the route wires it in: forced file, promised file, edit-doc words', () => {
    expect(AI).toContain(") || (!_aboutNotes && !_isQuestion && require('../screenEditIntent').asksForDeck(command));");
    expect(AI).toMatch(/const _promiseNouns = '[^']*\|pptx\|power \?point\|slides\|deck\|presentation'/);
    expect(AI).toMatch(/const _namesDoc = \/[^\n]*\|pptx\|power \?point\|slides\|deck\|presentation\)/);
    const promise = new RegExp(`\\bi(?:'m| am|'ll| will|'ve| have)\\b[^.?!\\n]{0,60}\\b(?:generat|creat)\\w*[^.?!\\n]{0,40}\\b(?:pptx|power ?point|slides|deck|presentation)\\b`, 'i');
    expect(promise.test("I'll create the PowerPoint deck now.")).toBe(true);
  });

  it('the routing scorecard runs the same rule', () => {
    const base = { id: 'x', area: 'files', expect: {} };
    expect(decide({ ...base, say: 'make me a 6-slide deck on the Q3 results' }).forcedFile).toBe(true);
    expect(decide({ ...base, say: 'tell Lee I will send the deck tonight' }).forcedFile).toBe(false);
    expect(decide({ ...base, say: 'fix the typo on this slide' }).forcedFile).toBe(false);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel) => readFileSync(path.join(D, rel), 'utf8');
const require = createRequire(import.meta.url);

/**
 * "…I don't see any anything updated. 1 is not showing me the card that it got
 * updated. And 2, when I go to the notes, there's nothing updated." (2026-10-29)
 * was pasted as one paragraph. Most dictations never leave this machine: the
 * local fast path (ipc/pill.js, local-cleanup) pastes Deepgram's text unless it
 * carries a list cue, and its cues were words while Deepgram writes a spoken
 * "one" and "two" as digits; at 40 words it was also under the 80-word floor.
 */
describe('the local fast path sends a spoken list to the model', () => {
  const PILL = read('ipc/pill.js');

  it('asks the shared list detector, the one the server\'s gate runs', () => {
    expect(PILL).toMatch(/hasListCue: _hasListCue \} = _sharedServerModule\('dictationCues'\);/);
    expect(PILL).toMatch(/\|\| _hasListCue\(cleaned\);\s*const needsEmailFormatting/);
  });

  it('the detector ships with the app', () => {
    expect(read('scripts/stage-server.js')).toMatch(/'dictationCues\.js'/);
  });

  it('and calls that dictation a list', () => {
    const { hasListCue } = require(path.join(D, '..', 'server', 'dictationCues.js'));
    expect(hasListCue("Again, it said it updated the upcharge on the notes, but I don't see any anything updated. 1 is not showing me the card that it got updated. And 2, when I go to the notes, there's nothing updated.")).toBe(true);
  });
});

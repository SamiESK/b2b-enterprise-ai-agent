import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { autoSpeakerNames, hasRealName } from '../meetingSpeakers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');

// The regression: saving a meeting renamed EVERY label "Speaker N" in order of
// appearance, so the user's own microphone channel — "Me" in the live transcript,
// in the summary prompt and in memory attribution — came back from the database as
// "Speaker 1". The user spoke in their own meeting and read themselves as a stranger.

describe('autoSpeakerNames', () => {
  it('never renames the user: "Me" stays "Me", whatever position it appears in', () => {
    expect(autoSpeakerNames(['Me', 'others']).Me).toBe('Me');
    expect(autoSpeakerNames(['Speaker 1', 'Me']).Me).toBe('Me');
    expect(autoSpeakerNames(['Me']).Me).toBe('Me');
  });

  it('does not number "others" — it is the un-split far end, not one person', () => {
    expect(autoSpeakerNames(['Me', 'others']).others).toBe('Others');
  });

  it('compacts anonymous labels 1-based among THEMSELVES (Deepgram counts from 0)', () => {
    const names = autoSpeakerNames(['Me', 'Speaker 0', 'Speaker 1', 'Speaker 2']);
    expect(names).toEqual({ Me: 'Me', 'Speaker 0': 'Speaker 1', 'Speaker 1': 'Speaker 2', 'Speaker 2': 'Speaker 3' });
  });

  it('leaves the local diarizer\'s own 1-based numbering alone', () => {
    const names = autoSpeakerNames(['Me', 'Speaker 1', 'Speaker 2']);
    expect(names['Speaker 1']).toBe('Speaker 1');
    expect(names['Speaker 2']).toBe('Speaker 2');
  });

  it('closes a gap left by a dropped cluster, so no speaker appears to be missing', () => {
    expect(autoSpeakerNames(['Speaker 2', 'Speaker 5'])).toEqual({ 'Speaker 2': 'Speaker 1', 'Speaker 5': 'Speaker 2' });
  });

  it('keys every label — the meetings LIST endpoint draws avatars from these keys, not from transcript_json', () => {
    expect(Object.keys(autoSpeakerNames(['Me', 'others', 'Speaker 0'])).sort())
      .toEqual(['Me', 'Speaker 0', 'others']);
  });

  it('keeps a real name a participant already carries', () => {
    expect(autoSpeakerNames(['Me', 'Dana Cruz'])['Dana Cruz']).toBe('Dana Cruz');
  });
});

describe('hasRealName — what an external mapping (observed names, ADR 0012) is allowed to overwrite', () => {
  it('a generated placeholder is not a name (the old auto-map used to find every label taken)', () => {
    const names = autoSpeakerNames(['Me', 'others', 'Speaker 0', 'Speaker 1']);
    expect(hasRealName(names, 'Speaker 0')).toBe(false);
    expect(hasRealName(names, 'Speaker 1')).toBe(false);
    expect(hasRealName(names, 'others')).toBe(false);
  });

  it('an assigned participant name is', () => {
    expect(hasRealName({ 'Speaker 0': 'Dana Cruz' }, 'Speaker 0')).toBe(true);
  });

  it('"Me" is never overwritable, named or not', () => {
    expect(hasRealName({ Me: 'Me' }, 'Me')).toBe(false);
    expect(hasRealName({ Me: 'Sami' }, 'Me')).toBe(false);
  });

  // The desktop now sends observed names AS labels (ADR 0012): "Dana Cruz" arrives
  // as the speaker, autoSpeakerNames keeps it, and the map reads "Dana Cruz" →
  // "Dana Cruz". Treating that identity as a placeholder let a later mapping
  // overwrite an observed name with a join-order guess.
  it('a label that already IS a name is real — the identity mapping is only a placeholder for the anonymous shapes', () => {
    expect(hasRealName({ 'Dana Cruz': 'Dana Cruz' }, 'Dana Cruz')).toBe(true);
    expect(hasRealName(autoSpeakerNames(['Me', 'Dana Cruz']), 'Dana Cruz')).toBe(true);
    expect(hasRealName({ 'Speaker 3': 'Speaker 3' }, 'Speaker 3')).toBe(false);
    expect(hasRealName({ Me: 'Me' }, 'Me')).toBe(false);
    expect(hasRealName({ others: 'others' }, 'others')).toBe(false);
    expect(hasRealName({ others: 'Others' }, 'others')).toBe(false);
    expect(hasRealName({ 'Speaker 0': 'Speaker 1' }, 'Speaker 0'), 'a renumbered placeholder is still not a name').toBe(false);
    expect(hasRealName({}, 'Dana Cruz'), 'absent is not named').toBe(false);
  });
});

describe('wiring', () => {
  it('the save route builds speaker_names through meetingSpeakers, not by renumbering every label', () => {
    const src = read('routes/meetings.js');
    expect(src).not.toMatch(/forEach\(\(label, i\) => \{ autoSpeakerNames\[label\] = `Speaker \$\{i \+ 1\}`/);
    expect(src).toMatch(/autoSpeakerNames: _autoNames \} = require\('\.\.\/meetingSpeakers'\)/);
    expect(src).toMatch(/_autoNames\(finalSegments\.map\(s => s\.speaker\)\)/);
  });

  it('hasRealName no longer treats every identity mapping as a placeholder', () => {
    const src = read('meetingSpeakers.js');
    expect(src).not.toMatch(/if \(value === label\) return false;/);
    expect(src).toMatch(/if \(anonIndex\(value\) !== null\) return false;/);
  });

  it('a migration repairs meetings already saved with the user numbered', () => {
    const src = read('migrations.js');
    expect(src).toMatch(/e\.value ~ '\^Speaker \[0-9\]\+\$' AND e\.key !~ '\^Speaker \[0-9\]\+\$'/);
  });
});

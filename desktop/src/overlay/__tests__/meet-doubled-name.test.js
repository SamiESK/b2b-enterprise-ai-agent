import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const req = createRequire(import.meta.url);
const parse = req(path.join(D, 'lib/speakerDrivers/parse.js'));
const { loadMarkers } = req(path.join(D, 'lib/speakerMarkers.js'));
const { createVoiceProfiles, FILE } = req(path.join(D, 'lib/voiceProfiles.js'));

/**
 * "It finally got the name right. But it said his name is Ibrahim Al-Esawy
 * twice."
 *
 * A Google Meet call on macOS. Meet's tiles carried no aria-label, so the
 * (since retired) page script fell back to the tile's visible text, and Meet
 * shows the name twice in a tile. The transcript, the participant list and the
 * voice profile all got "Ibrahim Al-Esawy Ibrahim Al-Esawy". Any reader that
 * takes a place's whole text can say a name twice, so the rule is in
 * normalizeName, which every reading goes through.
 */
const NAME = 'Ibrahim Al-Esawy';

describe('a name said twice is said once', () => {
  it('collapses a multi-word name repeated, with or without a space between', () => {
    expect(parse.collapseRepeatedName(`${NAME} ${NAME}`)).toBe(NAME);
    expect(parse.collapseRepeatedName(`${NAME}${NAME}`)).toBe(NAME);
    expect(parse.collapseRepeatedName('Ana María López Ana María López')).toBe('Ana María López');
    expect(parse.collapseRepeatedName(`${NAME} ${NAME.toUpperCase()}`)).toBe(NAME);
  });

  it('leaves real names alone, including a one-word name said twice', () => {
    for (const n of ['Mohamed Mohamed', 'Ali Ali', NAME, 'Dana Ruiz', 'Ann Lee Ann', 'AliAli', 'Jo Jo Jo']) {
      expect(parse.collapseRepeatedName(n)).toBe(n);
    }
  });

  it('is part of normalizeName, after the role tags come off', () => {
    expect(parse.normalizeName(`${NAME} ${NAME}`)).toEqual({ name: NAME, self: false });
    expect(parse.normalizeName(`${NAME} ${NAME} (Host)`)).toEqual({ name: NAME, self: false });
  });

  it('reaches every name in a Meet reading: roster, speaking and tiles', () => {
    // The page as the Mac reads it (Accessibility): a tile whose button names
    // its person twice, lit by the speaking class.
    const s = parse.sampleFromAxNodes([
      { role: 'AXWebArea', title: 'Meet - abc-defg-hij', description: '', value: '', domClasses: [], depth: 0, parent: -1 },
      { role: 'AXGroup', title: '', description: '', value: '', domClasses: ['tile', 'lit'], depth: 1, parent: 0 },
      { role: 'AXButton', title: '', description: `More options for ${NAME} ${NAME}`, value: '', domClasses: [], depth: 2, parent: 1 },
    ], { ...loadMarkers().meet.mac, speakingClasses: ['lit'] });
    expect(s.participants.map((p) => p.name)).toEqual([NAME]);
    expect(s.speaking).toEqual([NAME]);
    expect(s.tiles.map((t) => t.name)).toEqual([NAME]);
  });
});

describe('a voice profile saved under the doubled name is repaired', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-doubled-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  const safe = {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s, 'utf8').toString('base64')),
    decryptString: (b) => Buffer.from(String(b).slice(4), 'base64').toString('utf8'),
  };
  const store = (people) => writeFileSync(path.join(tmp, FILE), safe.encryptString(JSON.stringify({ version: 1, people, me: null })));
  const profile = (name, centroid, extra = {}) => ({ name, centroid, n: 1, seconds: 60, spread: 0, source: 'screen', firstSeen: '2026-10-16T18:20:00Z', lastSeen: '2026-10-16T18:20:00Z', ...extra });

  it('loads under the name said once, and saves it that way', () => {
    store([profile(`${NAME} ${NAME}`, [1, 0, 0])]);
    const a = createVoiceProfiles({ userDataDir: tmp, safeStorage: safe });
    expect(a.list().map((p) => p.name)).toEqual([NAME]);
    expect(a.match([1, 0, 0]).name).toBe(NAME);
    expect(a.save()).toBe(true);
    const b = createVoiceProfiles({ userDataDir: tmp, safeStorage: safe });
    expect(b.list().map((p) => p.name)).toEqual([NAME]);
  });

  it('merges into the same person when they are also stored under the right name', () => {
    store([
      profile(NAME, [1, 0, 0], { lastSeen: '2026-10-10T10:00:00Z' }),
      profile(`${NAME} ${NAME}`, [1, 0, 0]),
      profile('Dana Ruiz', [0, 1, 0]),
    ]);
    const s = createVoiceProfiles({ userDataDir: tmp, safeStorage: safe });
    const list = s.list();
    expect(list.map((p) => p.name)).toEqual(['Dana Ruiz', NAME]);
    const him = list.find((p) => p.name === NAME);
    expect(him.n).toBe(2);
    expect(him.seconds).toBe(120);
    expect(him.lastSeen).toBe('2026-10-16T18:20:00Z');   // the later of the two
  });
});

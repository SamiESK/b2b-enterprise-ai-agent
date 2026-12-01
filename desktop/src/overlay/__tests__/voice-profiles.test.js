import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const vm = require_(path.join(DESKTOP, 'lib', 'voiceMatch.js'));
const { createVoiceProfiles, FILE } = require_(path.join(DESKTOP, 'lib', 'voiceProfiles.js'));

/**
 * A PERSON'S VOICE CARRIES THEIR NAME FROM ONE MEETING TO THE NEXT.
 *
 * voiceMatch is the arithmetic: a duration-weighted running mean of TitaNet
 * centroids per person, matched by cosine distance with a margin and an
 * absolute bar that loosens when the roster has narrowed the field.
 * voiceProfiles is the encrypted store around it. Vectors here are toy
 * 3-vectors; the rules are dimension-free.
 */

// Four axes: three people plus a spare one to tilt toward, so a vector can be
// a chosen distance from John while staying far from everyone else.
const JOHN = [1, 0, 0, 0], MARTIN = [0, 1, 0, 0], DANA = [0, 0, 1, 0];
const near = (v, eps) => vm.l2(v.map((x, i) => x + (i === 3 ? eps : 0)));   // tilt toward the spare axis

describe('voiceMatch.learn', () => {
  it('a profile is a normalised running mean whose spread tracks how far samples sat from it', () => {
    let p = vm.newProfile('John', JOHN, 30);
    expect(p.n).toBe(1); expect(p.spread).toBe(0); expect(p.seconds).toBe(30);
    p = vm.learn(p, near(JOHN, 0.3), 40);
    expect(p.n).toBe(2); expect(p.seconds).toBe(70);
    expect(p.spread).toBeGreaterThan(0); expect(p.spread).toBeLessThan(0.1);
    expect(Math.hypot(...p.centroid)).toBeCloseTo(1, 6);
    // the mean leans toward the newer sample but stays John's
    expect(vm.cosDist(p.centroid, JOHN)).toBeLessThan(0.02);
    expect(vm.learn(p, [NaN, 0, 0], 30)).toBe(p);   // a broken vector teaches nothing
  });
});

describe('voiceMatch.match', () => {
  const profiles = [vm.newProfile('John', JOHN, 60), vm.newProfile('Martin', MARTIN, 60), vm.newProfile('Dana', DANA, 60)];

  it('names a voice close to one profile and clearly far from the others', () => {
    const r = vm.match(near(JOHN, 0.2), profiles);
    expect(r.name).toBe('John');
    expect(r.distance).toBeLessThan(0.05);
    expect(['Martin', 'Dana']).toContain(r.runnerUp.name);   // both exactly 1.0 away: a tie
    expect(r.narrowed).toBe(false);
  });

  it('refuses a voice equidistant from two people, and one far from everyone', () => {
    const between = vm.l2([1, 1, 0, 0]);
    const r = vm.match(between, profiles);
    expect(r.name).toBeNull();
    expect(r.why).toMatch(/no clear winner|over/);
    const far = vm.l2([1, 1, 1, 0]);
    expect(vm.match(far, profiles).name).toBeNull();
  });

  it('the roster narrows the field, and the bar loosens for a small field', () => {
    // 0.40 from John (cos 0.6), 1.0 from everyone else: over the unbounded bar (0.35), under the narrowed one (0.45)
    const v = vm.l2([0.6, 0, 0, 0.8]);
    expect(vm.match(v, profiles).name).toBeNull();
    const r = vm.match(v, profiles, { candidates: ['john', 'Dana'] });
    expect(r.narrowed).toBe(true);
    expect(r.name).toBe('John');
    // a roster that matches no profile leaves nothing to match
    expect(vm.match(v, profiles, { candidates: ['Nobody'] })).toBeNull();
  });

  it('is null without a usable centroid or without profiles', () => {
    expect(vm.match(null, profiles)).toBeNull();
    expect(vm.match(JOHN, [])).toBeNull();
    expect(vm.match(JOHN, [{ name: 'X', centroid: [1, NaN, 0, 0] }])).toBeNull();
  });
});

describe('the store', () => {
  let tmp;
  beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), 'qm-voice-')); });
  afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

  // A stand-in for Electron's safeStorage: reversible, and visibly not plaintext.
  const fakeSafe = (available = true) => ({
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from('ENC:' + Buffer.from(s, 'utf8').toString('base64')),
    decryptString: (b) => Buffer.from(String(b).slice(4), 'base64').toString('utf8'),
  });

  it('learns, matches, persists encrypted, and reloads', () => {
    const a = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe(), now: () => '2026-09-25T00:00:00Z' });
    expect(a.learn('John Smith', JOHN, 45)).toBe(true);
    expect(a.learn('John Smith', near(JOHN, 0.2), 30)).toBe(true);
    expect(a.learn('Martin Lee', MARTIN, 60)).toBe(true);
    expect(a.learn('Speaker 2', DANA, 60)).toBe(false);     // a placeholder is not a person
    expect(a.learn('Dana', DANA, 5)).toBe(false);           // too little speech to teach
    expect(a.save()).toBe(true);
    const raw = readFileSync(path.join(tmp, FILE));
    expect(raw.toString('utf8').startsWith('ENC:')).toBe(true);
    expect(raw.toString('utf8')).not.toContain('John');       // nothing readable on disk

    const b = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe() });
    expect(b.list().map((p) => [p.name, p.n, p.seconds])).toEqual([['John Smith', 2, 75], ['Martin Lee', 1, 60]]);
    expect(b.match(near(JOHN, 0.1)).name).toBe('John Smith');
    expect(b.match(near(JOHN, 0.1), { roster: ['Martin Lee'] }).name).toBeNull();   // John is not on this call
  });

  it('without OS encryption nothing is written, but the running meeting still works', () => {
    const s = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe(false) });
    expect(s.persistent).toBe(false);
    expect(s.learn('John', JOHN, 60)).toBe(true);
    expect(s.match(JOHN).name).toBe('John');
    expect(s.save()).toBe(false);
    expect(existsSync(path.join(tmp, FILE))).toBe(false);
  });

  it('rename moves a profile (merging into an existing one), remove deletes one, removeAll deletes the file', () => {
    const s = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe() });
    s.learn('Speaker A', JOHN, 60);   // (a real display name that happens to look odd is fine)
    s.learn('Jon Smith', JOHN, 60);
    s.learn('John Smith', near(JOHN, 0.1), 60);
    expect(s.rename('Jon Smith', 'John Smith')).toBe(true);
    expect(s.list().find((p) => p.name === 'John Smith').n).toBe(2);
    expect(s.list().some((p) => p.name === 'Jon Smith')).toBe(false);
    expect(s.rename('Nobody', 'X')).toBe(false);
    expect(s.remove('Speaker A')).toBe(true);
    expect(s.remove('Speaker A')).toBe(false);
    s.save();
    expect(existsSync(path.join(tmp, FILE))).toBe(true);
    s.removeAll();
    expect(existsSync(path.join(tmp, FILE))).toBe(false);
    expect(s.size).toBe(0);
  });

  it('the user\'s own voice is kept apart from people, and distanceToMe reads against it', () => {
    const s = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe() });
    expect(s.distanceToMe(JOHN)).toBeNull();
    expect(s.learnMe(DANA, 90)).toBe(true);
    expect(s.hasMe()).toBe(true);
    expect(s.distanceToMe(DANA)).toBe(0);
    expect(s.distanceToMe(JOHN)).toBe(1);
    expect(s.list()).toEqual([]);                 // not a person in the list
    expect(s.removeMe()).toBe(true);
    expect(s.hasMe()).toBe(false);
  });

  it('a corrupt file is an empty store, not an exception', () => {
    const s0 = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe() });
    s0.learn('John', JOHN, 60); s0.save();
    const fs = require_('node:fs');
    fs.writeFileSync(path.join(tmp, FILE), 'ENC:not-base64-json');
    const s1 = createVoiceProfiles({ userDataDir: tmp, safeStorage: fakeSafe() });
    expect(s1.list()).toEqual([]);
  });
});

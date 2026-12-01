import { describe, it, expect } from 'vitest';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

// ── lib/speakerDrivers/parse.js — the speaker-observation matching rules ─────
//
// Every driver ends in one of these pure functions, so the rules that decide
// what a participant is, which accessible name means "speaking", and how
// "Sami Eskirjeh (Host, me)" becomes a name plus a self flag are tested here,
// against fixtures, rather than against a live Zoom. No process, no FFI.

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const require_ = createRequire(import.meta.url);
const parse = require_(path.join(D, 'lib/speakerDrivers/parse.js'));

describe('normalizeName — meeting-app suffixes come off, the person stays', () => {
  const cases = [
    ['Sami Eskirjeh (Host, me)', 'Sami Eskirjeh', true],
    ['Sami Eskirjeh (You)', 'Sami Eskirjeh', true],
    ['Sami Eskirjeh (Host)', 'Sami Eskirjeh', false],
    ['Sami Eskirjeh, Computer audio muted, Video on', 'Sami Eskirjeh', false],
    ['John Doe - Screen sharing', 'John Doe', false],
    ['Priya | muted', 'Priya', false],
    ['Bob Lee (Co-host), Screen sharing', 'Bob Lee', false],
    ['  Conference   Room 4 ', 'Conference Room 4', false],
    // A parenthetical that is NOT a known tag is part of the name.
    ['Ana (Sales)', 'Ana (Sales)', false],
    ['Ana (Sales) (me)', 'Ana (Sales)', true],
  ];
  for (const [raw, name, self] of cases) {
    it(`${JSON.stringify(raw)} → ${JSON.stringify(name)}${self ? ' [self]' : ''}`, () => {
      expect(parse.normalizeName(raw)).toEqual({ name, self });
    });
  }

  it('a bare self tag is the user with no name', () => {
    expect(parse.normalizeName('Me')).toEqual({ name: '', self: true });
    expect(parse.normalizeName('(You)')).toEqual({ name: '', self: true });
  });

  it('honours a custom self-marker list: a configured marker is stripped AND flags self; "(me)" is then a plain tag', () => {
    expect(parse.normalizeName('Sami (moi)', ['moi'])).toEqual({ name: 'Sami', self: true });
    expect(parse.normalizeName('Sami (me)', ['moi'])).toEqual({ name: 'Sami', self: false });
  });

  it('tolerates non-strings', () => {
    expect(parse.normalizeName(null)).toEqual({ name: '', self: false });
    expect(parse.normalizeName(undefined)).toEqual({ name: '', self: false });
    expect(parse.normalizeName(42)).toEqual({ name: '42', self: false });
  });
});

describe('looksLikeName — the control-type heuristic needs a person-shaped name', () => {
  it('accepts people and rooms', () => {
    for (const n of ['Sami Eskirjeh', 'Priya', 'iPhone', 'Conference Room 4', "O'Brien", 'Ana (Sales)', 'José Álvarez']) {
      expect(parse.looksLikeName(n), n).toBe(true);
    }
  });
  it('rejects labels, times and sentences', () => {
    // (six words is the ceiling — long room names exist; a seventh word is a sentence)
    for (const n of ['12:30', 'Chat: hi', 'a b c d e f g h', 'x', '', 'Mute all participants now please ok thanks']) {
      expect(parse.looksLikeName(n), n).toBe(false);
    }
  });
});

describe('dedupe', () => {
  it('participants dedupe case-insensitively, keep order, and self sticks', () => {
    expect(parse.dedupeParticipants([
      { name: 'Sami', self: false }, { name: 'Priya' }, { name: 'sami', self: true }, { name: '' },
    ])).toEqual([{ name: 'Sami', self: true }, { name: 'Priya', self: false }]);
  });
  it('names dedupe and trim', () => {
    expect(parse.dedupeNames([' Sami ', 'sami', 'Priya', '', null])).toEqual(['Sami', 'Priya']);
  });
});

describe('compileRegex / nameFromMatch', () => {
  it('compiles a source case-insensitively and passes RegExps through', () => {
    const re = parse.compileRegex('^(.+?) is speaking$');
    expect(re).toBeInstanceOf(RegExp);
    expect(re.flags).toContain('i');
    const given = /x/;
    expect(parse.compileRegex(given)).toBe(given);
  });
  it('a bad source is null, never a throw', () => {
    expect(parse.compileRegex('(')).toBeNull();
    expect(parse.compileRegex('')).toBeNull();
    expect(parse.compileRegex(null)).toBeNull();
  });
  it('falls back to non-unicode mode for a u-invalid source', () => {
    expect(parse.compileRegex('\\-foo')).toBeInstanceOf(RegExp);
  });
  it('names by capture group 1, else by removing the match', () => {
    const re = parse.compileRegex('^(.+?) is speaking$');
    expect(parse.nameFromMatch('Priya Patel is speaking', re.exec('Priya Patel is speaking'))).toBe('Priya Patel');
    const re2 = parse.compileRegex(', muted$');
    expect(parse.nameFromMatch('Bob Lee, muted', re2.exec('Bob Lee, muted'))).toBe('Bob Lee');
  });
});

describe('isControlKind', () => {
  it('spots control labels across UIA, MSAA and AX spellings', () => {
    for (const k of ['Button', 'push button', 'AXButton', 'MenuItem', 'editable text', 'AXTextField', 'Hyperlink']) {
      expect(parse.isControlKind(k), k).toBe(true);
    }
  });
  it('keeps text-bearing and container kinds', () => {
    for (const k of ['Text', 'text', 'AXStaticText', 'ListItem', 'list item', 'Group', 'AXRow', '']) {
      expect(parse.isControlKind(k), k).toBe(false);
    }
  });
});

// A Zoom-like window: a tile (class marker) holding a Mute button and the
// participant's name text, plus a participants list.
const TILE_NODES = [
  { name: 'Zoom Meeting', controlType: 'Window', depth: 0, parent: -1 },
  { name: '', controlType: 'Group', depth: 1, parent: 0, ia2Class: 'tile kssMZb' },
  { name: 'Mute', controlType: 'Button', depth: 2, parent: 1 },
  { name: 'Sami Eskirjeh (Host, me)', controlType: 'Text', depth: 2, parent: 1 },
  { name: '', controlType: 'Group', depth: 1, parent: 0, ia2Class: 'tile' },
  { name: 'Pin', controlType: 'Button', depth: 2, parent: 4 },
  { name: 'Priya Patel', controlType: 'Text', depth: 2, parent: 4 },
  { name: 'Priya Patel', controlType: 'ListItem', depth: 1, parent: 0 },
  { name: 'Bob Lee, muted', controlType: 'ListItem', depth: 1, parent: 0 },
  { name: 'Leave', controlType: 'Button', depth: 1, parent: 0 },
];

describe('sampleFromUiaNodes — class markers, regexes and the list heuristic', () => {
  it('a class marker on the tile names the tile, skipping its Mute button', () => {
    const s = parse.sampleFromUiaNodes(TILE_NODES, { speakingClasses: ['kssMZb'] });
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.matched.byClass).toBe(1);
    expect(s.participants).toContainEqual({ name: 'Sami Eskirjeh', self: true });
  });

  it('a class marker on an indicator BESIDE the name reads the parent tile', () => {
    const nodes = [
      { name: '', controlType: 'Group', depth: 0, parent: -1 },
      { name: 'Priya Patel', controlType: 'Text', depth: 1, parent: 0 },
      { name: '', controlType: 'Image', depth: 1, parent: 0, ia2Class: 'speaking-ring' },
    ];
    const s = parse.sampleFromUiaNodes(nodes, { speakingClasses: ['speaking-ring'] });
    expect(s.speaking).toEqual(['Priya Patel']);
  });

  it('a speaking regex names by capture group; a muted regex fills muted', () => {
    const nodes = [
      { name: 'Priya Patel is speaking', controlType: 'Text', depth: 0, parent: -1 },
      { name: 'Bob Lee, muted', controlType: 'ListItem', depth: 0, parent: -1 },
    ];
    const s = parse.sampleFromUiaNodes(nodes, {
      speakingNameRegex: '^(.+?) is speaking$',
      mutedNameRegex: ', muted$',
      participantControlTypes: ['ListItem'],
    });
    expect(s.speaking).toEqual(['Priya Patel']);
    expect(s.muted).toEqual(['Bob Lee']);
    expect(s.matched.byRegex).toBe(2);
    // tree order: Priya's node comes first, Bob's second
    expect(s.participants.map((p) => p.name)).toEqual(['Priya Patel', 'Bob Lee']);
  });

  it('with NO indicator configured, speaking is null and participants still come from list items', () => {
    const s = parse.sampleFromUiaNodes(TILE_NODES, { participantControlTypes: ['ListItem'] });
    expect(s.speaking).toBeNull();
    expect(s.participants).toEqual([{ name: 'Priya Patel', self: false }, { name: 'Bob Lee', self: false }]);
    expect(s.matched).toEqual({ byClass: 0, byRegex: 0, unnamed: 0 });
  });

  it('with an indicator configured that matches nobody, speaking is [] (not null)', () => {
    const s = parse.sampleFromUiaNodes(TILE_NODES, { speakingClasses: ['no-such-class'] });
    expect(s.speaking).toEqual([]);
  });

  it('control-type matching ignores case and spacing (UIA "ListItem" vs MSAA "list item")', () => {
    const nodes = [{ name: 'Priya Patel', controlType: 'list item', depth: 0, parent: -1 }];
    expect(parse.sampleFromUiaNodes(nodes, { participantControlTypes: ['ListItem'] }).participants).toEqual([{ name: 'Priya Patel', self: false }]);
  });

  it('a participant regex and the control-type heuristic both count (tiles, and a people panel)', () => {
    // It used to be one or the other, so a pattern for Meet's tiles switched
    // off the People panel's list items.
    const nodes = [
      { name: 'Participant: Priya Patel', controlType: 'Text', depth: 0, parent: -1 },
      { name: 'Bob Lee', controlType: 'ListItem', depth: 0, parent: -1 },
      // A list item the pattern matches is read once, by the pattern.
      { name: 'Participant: Ana Ruiz', controlType: 'ListItem', depth: 0, parent: -1 },
    ];
    const s = parse.sampleFromUiaNodes(nodes, { participantNameRegex: '^Participant: (.+)$', participantControlTypes: ['ListItem'] });
    expect(s.participants).toEqual([
      { name: 'Priya Patel', self: false }, { name: 'Bob Lee', self: false }, { name: 'Ana Ruiz', self: false },
    ]);
  });

  it('accepts the helper envelope, an invalid regex, and nodes without parent links', () => {
    const s = parse.sampleFromUiaNodes({ nodes: TILE_NODES }, { speakingNameRegex: '(', participantControlTypes: ['ListItem'] });
    expect(s.speaking).toBeNull();   // the bad regex is ignored, not fatal
    expect(s.participants.length).toBe(2);
    const noParents = TILE_NODES.map(({ parent, ...n }) => n);
    const s2 = parse.sampleFromUiaNodes(noParents, { speakingClasses: ['kssMZb'] });
    expect(s2.speaking).toEqual(['Sami Eskirjeh']);
  });

  it('never throws on garbage', () => {
    expect(parse.sampleFromUiaNodes(null, {}).participants).toEqual([]);
    expect(parse.sampleFromUiaNodes([null, 1, 'x', {}], {}).participants).toEqual([]);
    expect(parse.sampleFromUiaNodes([{ name: 'A' }], null).participants).toEqual([]);
  });
});

describe('resolveParents', () => {
  it('trusts explicit parents and neutralises bad ones', () => {
    expect(parse.resolveParents([{ parent: -1 }, { parent: 0 }, { parent: 99 }, { parent: 3 }])).toEqual([-1, 0, -1, -1]);
  });
  it('infers parents from depth in pre-order when links are missing', () => {
    expect(parse.resolveParents([{ depth: 0 }, { depth: 1 }, { depth: 2 }, { depth: 1 }, { depth: 0 }])).toEqual([-1, 0, 1, 0, -1]);
  });
});

describe('sampleFromAxNodes — macOS AX nodes', () => {
  it('reads names from title/description/value and classes from AXDOMClassList', () => {
    const nodes = [
      { role: 'AXWindow', title: 'Zoom Meeting', description: '', value: '', domClasses: [], depth: 0, parent: -1 },
      { role: 'AXGroup', title: '', description: '', value: 12, domClasses: ['tile', 'kssMZb'], depth: 1, parent: 0 },
      { role: 'AXButton', title: 'Mute', description: '', value: '', domClasses: [], depth: 2, parent: 1 },
      { role: 'AXStaticText', title: '', description: '', value: 'Sami Eskirjeh (me)', domClasses: [], depth: 2, parent: 1 },
      { role: 'AXRow', title: 'Priya Patel', description: '', value: '', domClasses: [], depth: 1, parent: 0 },
    ];
    const s = parse.sampleFromAxNodes(nodes, { speakingClasses: ['kssMZb'], participantRoles: ['AXRow'] });
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.participants).toEqual([{ name: 'Sami Eskirjeh', self: true }, { name: 'Priya Patel', self: false }]);
  });
});

describe('sampleFromSpeakersJson — the helper\'s compact line', () => {
  it('normalises names, keeps regex-named participants, shape-filters list ones', () => {
    const s = parse.sampleFromSpeakersJson({
      participants: [{ name: 'Priya Patel', via: 'list' }, { name: 'Leave meeting now please thanks all of you', via: 'list' }, { name: 'Bob (Host)', via: 'regex' }],
      speaking: ['Sami Eskirjeh (Host, me)'],
      muted: ['Bob (Host), muted'],
      matched: { byClass: 1, byRegex: 1, unnamed: 0 },
    });
    expect(s.speaking).toEqual(['Sami Eskirjeh']);
    expect(s.muted).toEqual(['Bob']);
    expect(s.participants).toEqual([
      { name: 'Priya Patel', self: false }, { name: 'Bob', self: false }, { name: 'Sami Eskirjeh', self: true },
    ]);
    expect(s.matched).toEqual({ byClass: 1, byRegex: 1, unnamed: 0 });
  });
  it('passes a null indicator through and rejects error lines', () => {
    expect(parse.sampleFromSpeakersJson({ participants: [], speaking: null, muted: [] }).speaking).toBeNull();
    expect(parse.sampleFromSpeakersJson({ error: 'no-window' })).toBeNull();
    expect(parse.sampleFromSpeakersJson(null)).toBeNull();
    expect(parse.sampleFromSpeakersJson('x')).toBeNull();
  });
});

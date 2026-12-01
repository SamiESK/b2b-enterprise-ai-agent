import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(__dirname, '../../..');
const require_ = createRequire(import.meta.url);
const parse = require_(path.join(DESKTOP, 'lib', 'speakerDrivers', 'parse.js'));

/**
 * EVERY SAMPLE CARRIES ITS PARTICIPANTS' TILES, SO THE INDICATOR CAN BE FOUND.
 *
 * A tile is the class tokens on and around the node that names a participant:
 * the node, up to six ancestors, and each ancestor's direct children. Sources
 * without classes (a UIA-only walk) yield no tiles; the Windows helper hands
 * tiles over as JSON.
 */

// An AX-shaped tree: window → grid → tile(John) → [name text, badge], tile(Martin, muted) → [name text, badge]
const NODES = [
  { role: 'AXWindow', title: 'Zoom Meeting', description: '', value: '', domClasses: [], depth: 0, parent: -1 },
  { role: 'AXGroup', title: '', description: '', value: '', domClasses: ['grid', 'layout'], depth: 1, parent: 0 },
  { role: 'AXGroup', title: '', description: '', value: '', domClasses: ['tile', 'kssMZb'], depth: 2, parent: 1 },
  { role: 'AXStaticText', title: 'John Smith', description: '', value: '', domClasses: ['name'], depth: 3, parent: 2 },
  { role: 'AXImage', title: '', description: 'audio on', value: '', domClasses: ['badge', 'badge-audio'], depth: 3, parent: 2 },
  { role: 'AXGroup', title: '', description: '', value: '', domClasses: ['tile'], depth: 2, parent: 1 },
  { role: 'AXStaticText', title: 'Martin Lee (Host)', description: '', value: '', domClasses: ['name'], depth: 3, parent: 5 },
  { role: 'AXImage', title: '', description: 'muted', value: '', domClasses: ['badge', 'badge-muted'], depth: 3, parent: 5 },
];

describe('sampleFromAxNodes → tiles', () => {
  it('collects each participant\'s neighbourhood tokens, including the tile container and sibling badges', () => {
    const s = parse.sampleFromAxNodes(NODES, { participantRoles: ['AXStaticText'] });
    expect(s.participants.map((p) => p.name)).toEqual(['John Smith', 'Martin Lee']);
    const john = s.tiles.find((t) => t.name === 'John Smith');
    const martin = s.tiles.find((t) => t.name === 'Martin Lee');
    expect(john.classes).toEqual(expect.arrayContaining(['name', 'tile', 'kssMZb', 'badge', 'badge-audio', 'grid', 'layout']));
    expect(martin.classes).toEqual(expect.arrayContaining(['tile', 'badge-muted']));
    expect(martin.classes).not.toContain('kssMZb');           // the highlight is John's alone
    expect(martin.self).toBe(false);
  });

  it('marks the self tile, and merges a participant seen twice into one tile', () => {
    const nodes = NODES.concat([
      { role: 'AXStaticText', title: 'John Smith (me)', description: '', value: '', domClasses: ['self-row'], depth: 1, parent: 0 },
    ]);
    const s = parse.sampleFromAxNodes(nodes, { participantRoles: ['AXStaticText'] });
    const john = s.tiles.filter((t) => t.name === 'John Smith');
    expect(john.length).toBe(1);
    expect(john[0].self).toBe(true);
    expect(john[0].classes).toEqual(expect.arrayContaining(['kssMZb', 'self-row']));
  });

  it('a source without any classes yields no tiles (nothing to discover from)', () => {
    const bare = NODES.map((n) => ({ ...n, domClasses: [] }));
    const s = parse.sampleFromAxNodes(bare, { participantRoles: ['AXStaticText'] });
    expect(s.participants.length).toBe(2);
    expect(s.tiles).toEqual([]);
  });

  it('with the discovered class configured, the same nodes now say who is speaking', () => {
    const s = parse.sampleFromAxNodes(NODES, { participantRoles: ['AXStaticText'], speakingClasses: ['kssMZb'] });
    expect(s.speaking).toEqual(['John Smith']);
  });
});

describe('tiles from JSON sources', () => {
  it('the Windows helper\'s compact line may carry tiles; without them there are none', () => {
    expect(parse.sampleFromSpeakersJson({ participants: [{ name: 'A', via: 'regex' }], speaking: null, muted: [] }, {}).tiles).toEqual([]);
    const s = parse.sampleFromSpeakersJson({ participants: [{ name: 'A', via: 'regex' }], speaking: null, muted: [], tiles: [{ name: 'A (me)', classes: ['q'] }] }, {});
    expect(s.tiles).toEqual([{ name: 'A', self: true, classes: ['q'] }]);
  });
});

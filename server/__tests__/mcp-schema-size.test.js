import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const M = require_(path.join(SERVER, 'companyMcp.js'));

const chain = () => {
  const names = ['A', 'B', 'C', 'D'];
  const $defs = {};
  names.forEach((n, i) => {
    const next = names[(i + 1) % names.length];
    const properties = {};
    for (let p = 0; p < 40; p++) properties[`field_${p}`] = { $ref: `#/$defs/${next}`, description: `field ${p} of ${n}` };
    $defs[n] = { type: 'object', properties };
  });
  return { type: 'object', $defs, properties: $defs.A.properties };
};

describe('a tool schema that points at itself many times stays small (#80)', () => {
  it('the 5.4 KB chain of four definitions cleans to a small schema in a few ms', () => {
    const raw = JSON.stringify(chain());
    expect(raw.length).toBeGreaterThan(5000);
    const script = `
      const M = require(${JSON.stringify(path.join(SERVER, 'companyMcp.js'))});
      const schema = JSON.parse(process.argv[1]);
      M.cleanSchema(schema);
      const t0 = process.hrtime.bigint();
      const out = M.cleanSchema(schema);
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      process.stdout.write(JSON.stringify({ bytes: JSON.stringify(out).length, ms }));
    `;
    const r = spawnSync(process.execPath, ['-e', script, raw], { cwd: SERVER, timeout: 10000, encoding: 'utf8', maxBuffer: 1 << 20 });
    expect(r.signal, 'cleaning ran past the time limit').toBeNull();
    expect(r.status, r.stderr).toBe(0);
    const { bytes, ms } = JSON.parse(r.stdout);
    expect(bytes).toBeLessThan(64 * 1024);
    expect(ms).toBeLessThan(25);
  }, 20000);

  it('a definition already expanded anywhere is stubbed, not only along its own path', () => {
    const s = M.cleanSchema({
      type: 'object',
      $defs: { Address: { type: 'object', properties: { city: { type: 'string' } } } },
      properties: { from: { $ref: '#/$defs/Address' }, to: { $ref: '#/$defs/Address', description: 'where to' } },
    });
    expect(s.properties.from).toEqual({ type: 'object', properties: { city: { type: 'string' } } });
    expect(s.properties.to).toEqual({ type: 'object', description: 'where to', properties: {} });
  });

  it('a wide schema without any $ref is capped in total size', () => {
    const leaf = () => {
      const properties = {};
      for (let p = 0; p < 40; p++) properties[`p${p}`] = { type: 'string', description: 'x'.repeat(400) };
      return { type: 'object', properties };
    };
    const wide = (d) => {
      if (d === 0) return leaf();
      const properties = {};
      for (let p = 0; p < 40; p++) properties[`p${p}`] = wide(d - 1);
      return { type: 'object', properties };
    };
    const out = M.cleanSchema(wide(1));
    expect(JSON.stringify(out).length).toBeLessThan(64 * 1024);
    expect(out.type).toBe('object');
  });

  it('the cleaned schema is kept per tool and its raw schema, not rebuilt per command', () => {
    const tool = { name: 'find', description: 'find things', inputSchema: { type: 'object', $defs: { F: { type: 'object', properties: { field: { type: 'string' } } } }, properties: { filter: { $ref: '#/$defs/F' } } } };
    const sources = [{ id: 's1', name: 'Compass', ready: true, tools: [tool] }];
    const first = M.stepTools(sources, 'u1').tools[0].function.parameters;
    const again = M.stepTools(sources, 'u2').tools[0].function.parameters;
    expect(again).toBe(first);
    const other = M.stepTools([{ ...sources[0], id: 's2' }], 'u1').tools[0].function.parameters;
    expect(other).not.toBe(first);
    expect(other).toEqual(first);
    const changed = M.stepTools([{ ...sources[0], tools: [{ ...tool, inputSchema: { type: 'object', properties: { q: { type: 'string' } } } }] }], 'u1').tools[0].function.parameters;
    expect(changed).toEqual({ type: 'object', properties: { q: { type: 'string' } } });
  });
});

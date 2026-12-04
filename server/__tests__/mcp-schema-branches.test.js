import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { cleanSchema } = require('../companyMcp');

const tool = (prop) => ({ type: 'object', properties: { q: prop } });

describe('cleanSchema anyOf and oneOf', () => {
  it('keeps an array branch listed after a string branch', () => {
    const out = cleanSchema(tool({ anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] }));
    expect(out.properties.q.type).toBe('array');
    expect(out.properties.q.items.type).toBe('string');
  });

  it('keeps an object branch listed after a string branch', () => {
    const out = cleanSchema(tool({ oneOf: [{ type: 'string' }, { type: 'object', properties: { id: { type: 'number' } } }] }));
    expect(out.properties.q.type).toBe('object');
    expect(out.properties.q.properties.id.type).toBe('number');
  });

  it('ranks a $ref branch by the definition it points to', () => {
    const schema = {
      type: 'object',
      properties: { q: { anyOf: [{ type: 'string' }, { $ref: '#/$defs/Filter' }] } },
      $defs: { Filter: { type: 'object', properties: { field: { type: 'string' } } } },
    };
    const out = cleanSchema(schema);
    expect(out.properties.q.type).toBe('object');
    expect(out.properties.q.properties.field.type).toBe('string');
  });

  it('still skips null and keeps the first branch when none is richer', () => {
    const out = cleanSchema(tool({ anyOf: [{ type: 'null' }, { type: 'string' }, { type: 'number' }] }));
    expect(out.properties.q.type).toBe('string');
  });
});

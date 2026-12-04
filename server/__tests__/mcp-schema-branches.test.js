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
  it('does not prefer a $ref branch whose definition was already expanded elsewhere', () => {
    const schema = {
      type: 'object',
      properties: {
        where: { anyOf: [{ type: 'string' }, { $ref: '#/$defs/Filter' }] },
        orWhere: { anyOf: [{ type: 'string' }, { $ref: '#/$defs/Filter' }] },
      },
      $defs: { Filter: { type: 'object', properties: { field: { type: 'string' } } } },
    };
    const out = cleanSchema(schema);
    expect(out.properties.where.type).toBe('object');
    expect(out.properties.where.properties.field.type).toBe('string');
    expect(out.properties.orWhere.type).toBe('string');
  });

  it('ranks a branch with several types by the type the field will get', () => {
    const out = cleanSchema(tool({ anyOf: [
      { type: ['string', 'object'], properties: { a: { type: 'string' } } },
      { type: 'array', items: { type: 'string' } },
    ] }));
    expect(out.properties.q.type).toBe('array');
    const out2 = cleanSchema(tool({ anyOf: [{ type: 'number' }, { type: ['null', 'array'], items: { type: 'string' } }] }));
    expect(out2.properties.q.type).toBe('array');
  });
});


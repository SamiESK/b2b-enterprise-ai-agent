import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const AC = require('../attachmentCache');

const poolWith = (rows) => {
  const seen = [];
  return { seen, query: async (sql, params) => { seen.push([sql, params]); return { rows }; } };
};

describe('the attachment cache of a conversation', () => {
  it('a new chat, with no conversation row yet, caches for the user who sent it', async () => {
    const pool = poolWith([]);
    expect(await AC.mayCache(pool, 'conv-new', 'user-a')).toBe(true);
    expect(pool.seen).toEqual([['SELECT user_id FROM conversations WHERE id = $1', ['conv-new']]]);
  });

  it('the user\'s own conversation caches', async () => {
    expect(await AC.mayCache(poolWith([{ user_id: 'user-a' }]), 'conv-1', 'user-a')).toBe(true);
  });

  it('another user\'s conversation is refused', async () => {
    expect(await AC.mayCache(poolWith([{ user_id: 'user-b' }]), 'conv-1', 'user-a')).toBe(false);
  });

  it('no user or no conversation id caches nothing and asks nothing', async () => {
    const pool = poolWith([]);
    expect(await AC.mayCache(pool, 'conv-1', null)).toBe(false);
    expect(await AC.mayCache(pool, '', 'user-a')).toBe(false);
    expect(pool.seen).toEqual([]);
    expect(AC.cacheKeys(null, 'conv-1')).toBeNull();
    expect(AC.cacheKeys('user-a', null)).toBeNull();
  });

  it('keys carry the user as well as the conversation, so one user cannot read or pre-fill another\'s', () => {
    const a = AC.cacheKeys('user-a', 'conv-1');
    const b = AC.cacheKeys('user-b', 'conv-1');
    expect(a).toEqual({ img: 'convimg:user-a:conv-1', file: 'convfile:user-a:conv-1' });
    expect(b.img).not.toBe(a.img);
    expect(b.file).not.toBe(a.file);
  });

  it('a read by another user of the same conversation id finds nothing the first user cached', async () => {
    const store = new Map();
    const redis = { setex: async (k, _t, v) => { store.set(k, v); }, get: async (k) => store.get(k) ?? null };
    await redis.setex(AC.cacheKeys('user-a', 'conv-1').img, 7200, '[{"data":"x"}]');
    expect(await redis.get(AC.cacheKeys('user-a', 'conv-1').img)).toBe('[{"data":"x"}]');
    expect(await redis.get(AC.cacheKeys('user-b', 'conv-1').img)).toBeNull();
  });
});

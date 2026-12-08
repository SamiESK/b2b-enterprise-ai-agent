import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { deleteAccount, AccountDeleteRefused } = require('../accountDeletion');

function world({ customer = null, configured = true, subs = [], cancelFails = null, delFails = null, redisFails = false, authStatus = 200 } = {}) {
  const log = [];
  const pool = {
    query: async (sql, params) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      log.push(`sql ${s}`);
      if (s.startsWith('SELECT id FROM conversations')) return { rows: [{ id: 'c1' }, { id: 'c2' }] };
      if (s.startsWith('SELECT stripe_customer_id')) return { rows: [{ stripe_customer_id: customer }] };
      if (s.startsWith('DELETE FROM users')) return { rowCount: 1, rows: [] };
      if (s.startsWith('DELETE FROM usage_calls') || s.startsWith('DELETE FROM usage_tool_calls') || s.startsWith('DELETE FROM usage_unmet')) return { rowCount: 2, rows: [] };
      if (s.startsWith('DELETE FROM skill_proposal')) return { rowCount: 0, rows: [] };
      throw new Error(`unexpected SQL ${s} ${params}`);
    },
  };
  const stripe = {
    subscriptions: {
      list: async (q) => { log.push(`stripe list ${q.customer}`); return { data: subs }; },
      cancel: async (id) => { if (cancelFails) throw cancelFails; log.push(`stripe cancel ${id}`); },
    },
    customers: { del: async (id) => { if (delFails) throw delFails; log.push(`stripe delete customer ${id}`); } },
  };
  const redisClient = { del: async (...keys) => { if (redisFails) throw new Error('redis down'); log.push(`redis del ${keys.join(' ')}`); } };
  const fetchImpl = async (url, init) => { log.push(`auth ${init.method} ${url} key=${init.headers.apikey}`); return { ok: authStatus < 300, status: authStatus }; };
  const deps = { pool, redisClient, fetchImpl, stripeModule: () => ({ stripe, isConfigured: () => configured }), authUrl: 'https://auth.example', serviceKey: 'svc' };
  return { log, deps };
}
const who = { userId: 'u-1', sub: 'sub-1' };

describe('deleting one account', () => {
  it('no billing: every row, what Redis holds, then the sign-in identity', async () => {
    const { log, deps } = world();
    expect(await deleteAccount(who, deps)).toEqual({ billingCancelled: false, authIdentityDeleted: true });
    expect(log.filter((l) => l.startsWith('stripe'))).toEqual([]);
    const i = (p) => log.findIndex((l) => l.startsWith(p));
    expect(i('sql DELETE FROM users')).toBeGreaterThan(i('sql SELECT stripe_customer_id'));
    expect(log.find((l) => l.startsWith('redis'))).toBe('redis del uid:sub-1 aon:narratives:u-1 aon:preferences:u-1 aon:rules:u-1 memwipe:u-1 convimg:u-1:c1 convfile:u-1:c1 convimg:u-1:c2 convfile:u-1:c2');
    expect(log.at(-1)).toBe('auth DELETE https://auth.example/auth/v1/admin/users/sub-1 key=svc');
  });

  it('attachment cache of a new chat that was never saved goes too, not only of saved conversations', async () => {
    const { log, deps } = world();
    const store = ['convimg:u-1:c1', 'convimg:u-1:new-a', 'convfile:u-1:new-a', 'convimg:u-10:x', 'convfile:u-2:y', 'uid:sub-1'];
    const scans = [];
    deps.redisClient.scan = async (cursor, match, pattern, countWord, count) => {
      scans.push(pattern);
      expect([match, countWord, typeof count]).toEqual(['MATCH', 'COUNT', 'number']);
      const re = new RegExp(`^${pattern.replace(/[.+^${}()|]/g, '\\$&').replace(/\*/g, '.*')}$`);
      const hits = store.filter((k) => re.test(k));
      return cursor === '0' ? ['7', hits.slice(0, 1)] : ['0', hits.slice(1)];
    };
    await deleteAccount(who, deps);
    expect(scans).toEqual(['convimg:u-1:*', 'convimg:u-1:*', 'convfile:u-1:*', 'convfile:u-1:*']);
    const deleted = log.find((l) => l.startsWith('redis')).split(' ').slice(2);
    expect(deleted).toEqual(expect.arrayContaining(['convimg:u-1:new-a', 'convfile:u-1:new-a', 'convimg:u-1:c1', 'convfile:u-1:c2']));
    expect(deleted.filter((k) => k === 'convimg:u-1:c1')).toHaveLength(1);
    expect(deleted).not.toContain('convimg:u-10:x');
    expect(deleted).not.toContain('convfile:u-2:y');
  });

  it('a customer: every live subscription cancelled, the customer deleted, all BEFORE any row goes', async () => {
    const subs = [{ id: 's_live', status: 'active' }, { id: 's_old', status: 'canceled' }, { id: 's_dead', status: 'incomplete_expired' }, { id: 's_due', status: 'past_due' }];
    const { log, deps } = world({ customer: 'cus_1', subs });
    expect((await deleteAccount(who, deps)).billingCancelled).toBe(true);
    const order = log.filter((l) => l.startsWith('stripe') || l.startsWith('sql DELETE'));
    expect(order).toEqual(['stripe list cus_1', 'stripe cancel s_live', 'stripe cancel s_due', 'stripe delete customer cus_1', 'sql DELETE FROM users WHERE id = $1']);
  });

  it('the person\'s usage ledger rows go before the account row, and not when the deletion is refused', async () => {
    const id = { userId: '99999999-8888-4777-8666-555555555555', sub: 'sub-1' };
    const { log, deps } = world();
    await deleteAccount(id, deps);
    const order = log.filter((l) => l.startsWith('sql DELETE')).map((l) => l.split(' WHERE')[0]);
    expect(order).toEqual(['sql DELETE FROM usage_calls', 'sql DELETE FROM usage_tool_calls', 'sql DELETE FROM usage_unmet', 'sql DELETE FROM skill_proposals p', 'sql DELETE FROM skill_proposal_sightings', 'sql DELETE FROM users']);
    const refused = world({ customer: 'cus_1', configured: false });
    await deleteAccount(id, refused.deps).catch(() => {});
    expect(refused.log.some((l) => l.includes('DELETE FROM usage_'))).toBe(false);
  });

  it('billing not set up with a customer on file: refused, and nothing deleted', async () => {
    const { log, deps } = world({ customer: 'cus_1', configured: false });
    const e = await deleteAccount(who, deps).catch((x) => x);
    expect(e).toBeInstanceOf(AccountDeleteRefused);
    expect([e.code, e.status]).toEqual(['billing_unavailable', 503]);
    expect(e.message).toMatch(/not deleted.*billing@tryquickmind\.com/);
    expect(log.some((l) => l.includes('DELETE FROM users') || l.startsWith('auth') || l.startsWith('redis'))).toBe(false);
  });

  it('a cancel that fails: refused, and nothing deleted', async () => {
    const { log, deps } = world({ customer: 'cus_1', subs: [{ id: 's1', status: 'active' }], cancelFails: Object.assign(new Error('card network down'), { code: 'api_error' }) });
    const e = await deleteAccount(who, deps).catch((x) => x);
    expect([e.code, e.status]).toEqual(['billing_cancel_failed', 502]);
    expect(log.some((l) => l.includes('DELETE FROM users'))).toBe(false);
  });

  it('a customer Stripe has never heard of has nothing to cancel: the account goes', async () => {
    const { log, deps } = world({ customer: 'cus_test', delFails: Object.assign(new Error('No such customer'), { code: 'resource_missing' }) });
    expect((await deleteAccount(who, deps)).billingCancelled).toBe(true);
    expect(log.some((l) => l.includes('DELETE FROM users'))).toBe(true);
  });

  it('Redis down or the auth server refusing never undoes a delete that happened', async () => {
    const { deps } = world({ redisFails: true, authStatus: 500 });
    expect(await deleteAccount(who, deps)).toEqual({ billingCancelled: false, authIdentityDeleted: false });
    const noKey = world();
    noKey.deps.serviceKey = '';
    expect((await deleteAccount(who, noKey.deps)).authIdentityDeleted).toBe(false);
    expect(noKey.log.some((l) => l.startsWith('auth'))).toBe(false);
  });
});

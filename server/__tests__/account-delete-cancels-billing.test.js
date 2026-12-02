import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const strip = (s) => s.replace(/^\s*\/\/.*$/gm, '');
const mod = strip(readFileSync(path.join(ROOT, 'server', 'accountDeletion.js'), 'utf8'));
const routes = strip(readFileSync(path.join(ROOT, 'server', 'routes', 'authRoutes.js'), 'utf8'));
const route = routes.slice(routes.indexOf("router.delete('/account'"));

describe('DELETE /account ends billing before it deletes anything', () => {
  it('reads the Stripe customer and acts on it BEFORE the users row is deleted', () => {
    const stripeAt = mod.indexOf('SELECT stripe_customer_id FROM users WHERE id = $1');
    const deleteAt = mod.indexOf("DELETE FROM users WHERE id = $1");
    expect(stripeAt).toBeGreaterThan(0);
    expect(stripeAt).toBeLessThan(deleteAt);
  });

  it('cancels EVERY live subscription on the customer, then deletes the customer', () => {
    expect(mod).toMatch(/stripe\.subscriptions\.list\(\{ customer: customerId, status: 'all', limit: 100 \}\)/);
    expect(mod).toMatch(/if \(s\.status === 'canceled' \|\| s\.status === 'incomplete_expired'\) continue;\s*await stripe\.subscriptions\.cancel\(s\.id\);/);
    expect(mod).toMatch(/await stripe\.customers\.del\(customerId\);/);
  });

  it('fails closed: a cancel failure, or Stripe unconfigured with a customer on file, refuses the deletion', () => {
    const deleteAt = mod.indexOf("DELETE FROM users WHERE id = $1");
    const r503 = mod.indexOf("'billing_unavailable', 503");
    const r502 = mod.indexOf("'billing_cancel_failed', 502");
    expect(r503).toBeGreaterThan(0);
    expect(r502).toBeGreaterThan(0);
    expect(r503).toBeLessThan(deleteAt);
    expect(r502).toBeLessThan(deleteAt);
    expect(route).toMatch(/return res\.status\(err\.status\)\.json\(\{ error: SELF_REFUSALS\[err\.code\] \|\| err\.message, code: err\.code \}\)/);
    expect(routes).toMatch(/billing_unavailable: '[^']*not deleted[^']*billing@tryquickmind\.com/);
    expect(routes).toMatch(/billing_cancel_failed: '[^']*not deleted[^']*billing@tryquickmind\.com/);
  });

  it('a user with no Stripe customer is unaffected, and the route deletes through the one path', () => {
    expect(mod).toMatch(/if \(customerId\) \{/);
    expect(route).toMatch(/await deleteAccount\(\{ userId, sub: req\.user\.sub \}, \{ redisClient \}\)/);
    expect(route).not.toMatch(/DELETE FROM users/);
    expect(route).toMatch(/billingCancelled,/);
  });
});

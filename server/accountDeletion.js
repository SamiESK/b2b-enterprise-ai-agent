'use strict';

/**
 * accountDeletion.js — delete one person's account, and everything that is
 * theirs, in the one order that cannot strand a paying customer.
 *
 * ONE path for both ways an account is deleted: a person deleting their own
 * ("Delete my account", DELETE /api/auth/account) and staff deleting a company
 * with its people (DELETE /api/admin/companies/:id, the License Manager). It
 * was written inline in the first route; a second copy for the second would
 * be a security rule living in two places that drift apart.
 *
 *   1. BILLING FIRST, AND FAIL CLOSED. Deleting the users row drops
 *      stripe_customer_id with it, and nothing else knows the customer exists:
 *      a paying user who deleted their account kept being charged every month
 *      for an account that no longer existed, with no row left to find them
 *      by. So every live subscription is cancelled and the customer deleted
 *      FIRST. If that cannot be done, nothing is deleted: AccountDeleteRefused
 *      (billing_unavailable 503, billing_cancel_failed 502), with a sentence.
 *   2. The users row: every table of a person's data references it ON DELETE
 *      CASCADE (conversations, messages, memory, settings, notes, snippets,
 *      dictionary, integrations' encrypted tokens, meetings, reminders,
 *      dictation logs, a company membership…), so this is all of it at once.
 *   3. What Redis still holds of them (best effort, never fails the delete).
 *   4. The sign-in identity in the auth server (best effort: without a
 *      service key the data is gone and only a dormant identity remains).
 */

const { pool: defaultPool } = require('./db');
const logger = require('./logger');
const { authUrl, authServiceKey } = require('./authConfig');

const BILLING_HELP = 'Try again later, or email billing@tryquickmind.com.';

class AccountDeleteRefused extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'AccountDeleteRefused';
    this.code = code;
    this.status = status;
  }
}

/**
 * Delete the account of `userId` (the users row) whose sign-in identity is
 * `sub`. Returns { billingCancelled, authIdentityDeleted }; throws
 * AccountDeleteRefused when billing could not be ended (nothing deleted).
 */
async function deleteAccount({ userId, sub }, deps = {}) {
  const pool = deps.pool || defaultPool;
  const redisClient = deps.redisClient !== undefined ? deps.redisClient : require('./redis').client;
  const stripeModule = deps.stripeModule || (() => require('./stripeClient'));
  const fetchImpl = deps.fetchImpl || fetch;
  const base = deps.authUrl !== undefined ? deps.authUrl : authUrl();
  const svcKey = deps.serviceKey !== undefined ? deps.serviceKey : authServiceKey();

  // The conversation ids, BEFORE the cascade wipes them: the Redis caches of
  // a conversation's documents and images (convimg:/convfile:, up to ~2h) are
  // keyed by them, so this is the only moment they can still be listed.
  let convIds = [];
  try {
    const { rows } = await pool.query('SELECT id FROM conversations WHERE user_id = $1', [userId]);
    convIds = rows.map((r) => String(r.id));
  } catch (e) {
    logger.warn('auth', `account delete: conversation id snapshot failed: ${e.message}`);
  }

  // ── 1. Billing first, and fail closed ─────────────────────────────────────
  let billingCancelled = false;
  {
    const { rows: srows } = await pool.query('SELECT stripe_customer_id FROM users WHERE id = $1', [userId]);
    const customerId = srows[0] && srows[0].stripe_customer_id;
    if (customerId) {
      const { stripe, isConfigured } = stripeModule();
      if (!isConfigured()) {
        logger.error('auth', `account delete for ${userId} refused: Stripe customer ${customerId} exists but Stripe is not configured`);
        throw new AccountDeleteRefused('billing_unavailable', 503,
          `Billing is not available right now, so the subscription could not be cancelled and the account was not deleted. ${BILLING_HELP}`);
      }
      try {
        const subs = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
        for (const s of subs.data) {
          if (s.status === 'canceled' || s.status === 'incomplete_expired') continue;
          await stripe.subscriptions.cancel(s.id);
          logger.info('auth', `account delete: cancelled subscription ${s.id} (${s.status}) for ${userId}`);
        }
        await stripe.customers.del(customerId);
        billingCancelled = true;
        logger.info('auth', `account delete: Stripe customer ${customerId} deleted for ${userId}`);
      } catch (e) {
        // A customer Stripe has never heard of (a TEST-mode id after the live
        // switch, or one already deleted in the dashboard) has nothing to
        // cancel: that is not a failure to fail closed on.
        if (e.code === 'resource_missing') {
          logger.warn('auth', `account delete: Stripe customer ${customerId} not found in this mode — nothing to cancel`);
          billingCancelled = true;
        } else {
          logger.error('auth', `account delete for ${userId} refused: Stripe cancel failed: ${e.message}`);
          throw new AccountDeleteRefused('billing_cancel_failed', 502,
            `The subscription could not be cancelled, so the account was not deleted. ${BILLING_HELP}`);
        }
      }
    }
  }

  // ── 2. Every row of theirs (ON DELETE CASCADE) ────────────────────────────
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  logger.info('auth', `Account data deleted for user ${userId}`);

  // ── 3. What Redis still holds ─────────────────────────────────────────────
  // Every key is derivable exactly (no SCAN): the uid lookup cache (without
  // it, a new sign-up with the same identity could briefly resolve to the
  // DELETED user's id), the always-on memory caches, the wipe fence, and the
  // conversations' documents and images. Deleted in chunks: a long-lived
  // account can have thousands of conversations.
  if (redisClient) {
    try {
      const keys = [
        `uid:${sub}`,
        `aon:narratives:${userId}`,
        `aon:preferences:${userId}`,
        `aon:rules:${userId}`,
        `memwipe:${userId}`,
      ];
      for (const cid of convIds) keys.push(`convimg:${cid}`, `convfile:${cid}`);
      const DEL_BATCH = 500;
      for (let i = 0; i < keys.length; i += DEL_BATCH) {
        await redisClient.del(...keys.slice(i, i + DEL_BATCH));
      }
      logger.info('auth', `Redis residue purged for deleted user ${userId} (${keys.length} keys)`);
    } catch (e) {
      logger.warn('auth', `account delete: Redis purge failed (non-fatal): ${e.message}`);
    }
  }

  // ── 4. The sign-in identity ───────────────────────────────────────────────
  let authIdentityDeleted = false;
  if (svcKey && base && sub) {
    try {
      const resp = await fetchImpl(`${base}/auth/v1/admin/users/${encodeURIComponent(sub)}`, {
        method: 'DELETE',
        headers: { apikey: svcKey, Authorization: `Bearer ${svcKey}` },
      });
      authIdentityDeleted = resp.ok;
      if (!resp.ok) logger.warn('auth', `auth admin delete failed: ${resp.status}`);
    } catch (e) {
      logger.warn('auth', `auth admin delete error: ${e.message}`);
    }
  }

  return { billingCancelled, authIdentityDeleted };
}

module.exports = { deleteAccount, AccountDeleteRefused };

'use strict';


const { pool: defaultPool } = require('./db');
const logger = require('./logger');
const { cacheKeys, userCacheKeys } = require('./attachmentCache');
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

async function deleteAccount({ userId, sub }, deps = {}) {
  const pool = deps.pool || defaultPool;
  const redisClient = deps.redisClient !== undefined ? deps.redisClient : require('./redis').client;
  const stripeModule = deps.stripeModule || (() => require('./stripeClient'));
  const fetchImpl = deps.fetchImpl || fetch;
  const base = deps.authUrl !== undefined ? deps.authUrl : authUrl();
  const svcKey = deps.serviceKey !== undefined ? deps.serviceKey : authServiceKey();

  let convIds = [];
  try {
    const { rows } = await pool.query('SELECT id FROM conversations WHERE user_id = $1', [userId]);
    convIds = rows.map((r) => String(r.id));
  } catch (e) {
    logger.warn('auth', `account delete: conversation id snapshot failed: ${e.message}`);
  }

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

  await require('./longTasks').cancelAllFor({ userId, why: 'Stopped: the account was deleted' })
    .catch((e) => logger.warn('long-tasks', `Stopping the jobs of a deleted account failed: ${e.message}`));
  await require('./usageLedger').forgetUser(userId, { db: pool });
  await require('./skillProposals').forgetPerson(userId, { db: pool });
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  logger.info('auth', `Account data deleted for user ${userId}`);

  if (redisClient) {
    try {
      const keys = [
        `uid:${sub}`,
        `aon:narratives:${userId}`,
        `aon:preferences:${userId}`,
        `aon:rules:${userId}`,
        `memwipe:${userId}`,
      ];
      for (const cid of convIds) { const k = cacheKeys(userId, cid); keys.push(k.img, k.file); }
      for (const k of await userCacheKeys(redisClient, userId)) if (!keys.includes(k)) keys.push(k);
      const DEL_BATCH = 500;
      for (let i = 0; i < keys.length; i += DEL_BATCH) {
        await redisClient.del(...keys.slice(i, i + DEL_BATCH));
      }
      logger.info('auth', `Redis residue purged for deleted user ${userId} (${keys.length} keys)`);
    } catch (e) {
      logger.warn('auth', `account delete: Redis purge failed (non-fatal): ${e.message}`);
    }
  }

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

'use strict';

/**
 * providerPrivacy.js — the no-training terms every AI request is sent with.
 *
 * Google's Limited Use rules forbid Google user data from being used to train
 * generalized AI models, and calendar events, Drive files QuickMind created and
 * emails sent through QuickMind all reach the model in a prompt. So the rule is
 * enforced per request, in the payload, not left to account settings someone
 * could change:
 *
 *   OpenRouter  provider.data_collection = 'deny' on EVERY chat completion:
 *               OpenRouter routes only to endpoints that do not store or train
 *               on prompts. A model with no such endpoint fails (404) rather
 *               than silently landing on one that trains. There is no switch
 *               to turn this off, deliberately.
 *               provider.zdr = true as well when OPENROUTER_ZDR=true: routes
 *               only to Zero Data Retention endpoints. Opt-in, because it
 *               narrows the endpoints a model can use further; check every
 *               configured model has a ZDR endpoint before turning it on.
 *   Deepgram    mip_opt_out=true on text-to-speech, which speaks AI replies
 *               that can carry calendar details (see aiServices._auraOnce).
 *
 * Voyage (embeddings) has no per-request flag: its opt-out is an organization
 * setting in the Voyage dashboard, which also makes retention zero-day.
 */

const ZDR = process.env.OPENROUTER_ZDR === 'true';

/**
 * The OpenRouter `provider` object for a request: the routing preference the
 * caller wants (order, sort, fallbacks), with the privacy terms laid over it
 * last so no routing preference can relax them.
 */
function privateProvider(pref) {
  return { ...(pref || {}), data_collection: 'deny', ...(ZDR ? { zdr: true } : {}) };
}

module.exports = { privateProvider, ZDR };

'use strict';

/**
 * integrations/actionProvider.js — which connected account runs a proposed
 * action (ADR 0043).
 *
 * With Microsoft 365 beside Google, the same action types (send_email, the
 * calendar ones) exist for both, and the model names a provider in its
 * ACTION_JSON. It can name the wrong one: Google's lines are the ones it has
 * seen most. So, before the card goes out:
 *   - a type only one provider has is that provider's (reply_email and
 *     save_to_onedrive are Microsoft 365's, save_to_drive Google's);
 *   - a shared type that names an account the user has not connected goes to
 *     the one they have;
 *   - no provider at all is Microsoft 365 when it is the one connected.
 * It never routes to a provider the user has not connected: an action with
 * neither connected keeps what it said, and its card fails with "not
 * connected", as before. Pure; tested in microsoft-actions.test.js.
 *
 * A type only Microsoft 365 has, for someone who has not connected it, can
 * only fail on its card, so it gets none (`needsMicrosoft`). The route asks
 * only when it READ the connected list; Google's types keep their old way.
 */

const MICROSOFT_ONLY = new Set(['reply_email', 'save_to_onedrive']);
const GOOGLE_ONLY = new Set(['save_to_drive']);
const SHARED = new Set(['send_email', 'create_calendar_event', 'update_calendar_event', 'delete_calendar_event']);

function routeAction(action, connected) {
  if (!action || typeof action !== 'object' || !action.type) return action;
  const has = (p) => Array.isArray(connected) && connected.includes(p);
  const t = action.type;
  if (MICROSOFT_ONLY.has(t)) return action.provider === 'microsoft' ? action : { ...action, provider: 'microsoft' };
  if (GOOGLE_ONLY.has(t)) return action.provider === 'google' ? action : { ...action, provider: 'google' };
  if (!SHARED.has(t)) return action;
  const said = action.provider;
  if (said === 'microsoft' && !has('microsoft') && has('google')) return { ...action, provider: 'google' };
  if (said === 'google' && !has('google') && has('microsoft')) return { ...action, provider: 'microsoft' };
  if (said !== 'google' && said !== 'microsoft') {
    return { ...action, provider: has('microsoft') && !has('google') ? 'microsoft' : 'google' };
  }
  return action;
}

/** True when the action is one only Microsoft 365 can run and it is not connected. */
function needsMicrosoft(action, connected) {
  return !!(action && MICROSOFT_ONLY.has(action.type)) && !(Array.isArray(connected) && connected.includes('microsoft'));
}

module.exports = { routeAction, needsMicrosoft, MICROSOFT_ONLY, GOOGLE_ONLY, SHARED };

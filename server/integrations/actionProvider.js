'use strict';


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

function needsMicrosoft(action, connected) {
  return !!(action && MICROSOFT_ONLY.has(action.type)) && !(Array.isArray(connected) && connected.includes('microsoft'));
}

module.exports = { routeAction, needsMicrosoft, MICROSOFT_ONLY, GOOGLE_ONLY, SHARED };

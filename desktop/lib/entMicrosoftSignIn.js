'use strict';


const { isSignInUrl, signInErrorWords } = require('./microsoftConnect');

const TIMEOUT_MS = 5 * 60 * 1000;
const PORT_TAKEN = 'Another app is using the port this sign-in needs (43110). Close it and try again, or sign in with the emailed code.';
const NOT_FINISHED = 'Microsoft didn’t finish the sign-in. Try again, or use the emailed code.';

const _said = (e, fallback) => (e && e.body && e.body.error)
  || (e && e.message && !/^API error/.test(e.message) ? e.message : null)
  || fallback;

async function signInWithMicrosoft({
  api, companyId, email = '', state, redirectUri,
  startLoopback, closeLoopback, openExternal, persist, timeoutMs = TIMEOUT_MS,
}) {
  if (!companyId) return { success: false, error: "This app isn't set up for an organization yet." };
  if (state._pendingEntSignIn) state._pendingEntSignIn.finish({ cancelled: true });

  const server = await startLoopback();
  if (!server) return { success: false, error: PORT_TAKEN };
  let start;
  try {
    start = await api.enterpriseSignInMicrosoftStart(companyId, redirectUri, email);
  } catch (e) {
    closeLoopback();
    return { success: false, error: _said(e, 'Signing in with Microsoft isn’t available right now. Use the emailed code.'), code: e && e.body && e.body.code };
  }
  if (!start || !start.state || !isSignInUrl(start.url)) {
    closeLoopback();
    return { success: false, error: 'Couldn’t open Microsoft’s sign-in. Try again.' };
  }

  return new Promise((resolve) => {
    let done = false;
    const slot = { state: start.state };
    const end = (result, close) => {
      if (done) return;
      done = true;
      if (state._pendingEntSignIn === slot) state._pendingEntSignIn = null;
      clearTimeout(slot.timer);
      if (close) closeLoopback();
      resolve(result);
    };
    slot.finish = async ({ code, error, errorDesc, cancelled } = {}) => {
      if (done) return;
      if (cancelled) return end({ success: false, cancelled: true }, false);
      if (error) return end({ success: false, error: signInErrorWords(error, errorDesc) }, false);
      if (!code) return end({ success: false, error: NOT_FINISHED }, false);
      try {
        const r = await api.enterpriseSignInMicrosoftComplete(companyId, start.state, code);
        if (!r || !r.access_token || !r.refresh_token) return end({ success: false, error: NOT_FINISHED }, false);
        const user = persist(r);
        return end({ success: true, user, role: r.role, firstTime: !!r.firstTime }, false);
      } catch (e) {
        return end({ success: false, error: _said(e, NOT_FINISHED), code: e && e.body && e.body.code }, false);
      }
    };
    slot.timer = setTimeout(() => end({ success: false, error: 'The Microsoft sign-in timed out. Try again.' }, true), timeoutMs);
    if (slot.timer.unref) slot.timer.unref();
    state._pendingEntSignIn = slot;
    try { openExternal(start.url); } catch { end({ success: false, error: 'Couldn’t open the browser for the sign-in.' }, true); }
  });
}

module.exports = { signInWithMicrosoft, TIMEOUT_MS, PORT_TAKEN };

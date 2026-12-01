'use strict';

/**
 * lib/microsoftConnect.js — Microsoft 365's sign-in in the app's words
 * (ADR 0043). Pure; tested in src/overlay/__tests__/microsoft-365.test.js.
 *
 * Since 2026-11-08 every Microsoft page runs on the company's OWN app,
 * registered by its IT in its own Microsoft Entra (server/companyMicrosoftApp.js):
 * what goes wrong is that app's setup, so the words say who fixes it (their
 * IT, through an admin) rather than anything about this app.
 *
 *   connectErrorWords(provider, error, description)
 *     what to tell a person whose connect came back refused. Microsoft's own
 *     error_description is a code, a sentence, a trace id, a correlation id
 *     and a timestamp; this says what to do. Other providers keep their text.
 *   signInErrorWords(error, description)
 *     the same for "Continue with Microsoft" on the sign-in screen, where
 *     nobody is signed in yet: each answer names the emailed code, the way in
 *     that always works.
 *   isSignInUrl(url)
 *     the only pages connecting and "Continue with Microsoft" may open in the
 *     browser: the authorize page on Microsoft's own sign-in host.
 *
 * No product name in any of it: only a company's app offers Microsoft 365.
 */

// What the company's IT does in Microsoft Entra, said once.
const GRANT = 'your IT needs to grant the app’s permissions for everyone in Microsoft Entra (the app → API permissions → Grant admin consent)';
const REDIRECT = 'your IT needs to add http://localhost:43110/oauth-callback as a Web redirect URI on the app in Microsoft Entra';

/** The AADSTS code Microsoft named, if any. */
function _code(err, desc) {
  return (`${err} ${desc}`.match(/AADSTS\d{4,7}/) || [])[0] || '';
}

function connectErrorWords(provider, error, description) {
  const err = String(error || '').trim();
  const desc = String(description || '').trim();
  if (provider !== 'microsoft') return desc || err || 'The connection was not completed.';
  const code = _code(err, desc);
  // The permissions were never granted for the organization: Microsoft's "Need admin approval".
  if (code === 'AADSTS65001' || code === 'AADSTS90094' || code === 'AADSTS900941' || err === 'consent_required') {
    return `Microsoft 365 isn’t ready yet: ${GRANT}. Let your admin know.`;
  }
  // "Declined": a person who said no, and where "Need admin approval" sends them back.
  if (code === 'AADSTS65004' || err === 'access_denied') {
    return `Microsoft 365 wasn’t connected. If Microsoft said it needs approval, ${GRANT}. Otherwise connect again and select Accept.`;
  }
  if (code === 'AADSTS50011') return `Microsoft 365 isn’t ready yet: ${REDIRECT}. Let your admin know.`;
  if (code === 'AADSTS700016') return 'Your organization’s Microsoft 365 app wasn’t found. Ask your admin to check it in Admin › Data sources.';
  if (code === 'AADSTS50020' || code === 'AADSTS500200') {
    return 'Sign in with your work account. A personal Microsoft account, or one from another organization, can’t connect here.';
  }
  if (code === 'AADSTS50105') return 'Your organization hasn’t given you access to this app in Microsoft 365. Ask your IT admin.';
  if (code === 'AADSTS53003') return 'Your organization’s sign-in rules blocked this. Ask your IT admin.';
  if (code) return `Microsoft refused the sign-in (${code}). Try again, or ask your admin.`;
  return (desc.split(/\r?\n/)[0] || err || 'The connection was not completed.').slice(0, 200);
}

const USE_CODE = 'sign in with the emailed code';

function signInErrorWords(error, description) {
  const err = String(error || '').trim();
  const desc = String(description || '').trim();
  const code = _code(err, desc);
  if (code === 'AADSTS65001' || code === 'AADSTS90094' || code === 'AADSTS900941' || err === 'consent_required') {
    return `Signing in with Microsoft isn’t ready yet: ${GRANT}. Until then, ${USE_CODE}.`;
  }
  if (code === 'AADSTS65004' || err === 'access_denied') {
    return `The Microsoft sign-in wasn’t finished. If Microsoft said it needs approval, ${GRANT}; ${USE_CODE}.`;
  }
  if (code === 'AADSTS50011') return `Signing in with Microsoft isn’t ready yet: ${REDIRECT}. Until then, ${USE_CODE}.`;
  if (code === 'AADSTS700016') return `Your organization’s Microsoft app wasn’t found. Ask your admin, and ${USE_CODE}.`;
  if (code === 'AADSTS50020' || code === 'AADSTS500200') {
    return 'Sign in with your work account. A personal Microsoft account, or one from another organization, can’t sign in here.';
  }
  if (code === 'AADSTS50105') return 'Your organization hasn’t given you access to this app in Microsoft 365. Ask your IT admin, or sign in with the emailed code.';
  if (code === 'AADSTS53003') return 'Your organization’s sign-in rules blocked this. Ask your IT admin, or sign in with the emailed code.';
  if (code) return `Microsoft refused the sign-in (${code}). Try again, or sign in with the emailed code.`;
  return (desc.split(/\r?\n/)[0] || err || 'The Microsoft sign-in wasn’t finished.').slice(0, 200);
}

function _onMicrosoftLogin(url, pathRe) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  return u.protocol === 'https:' && u.hostname === 'login.microsoftonline.com' && u.port === ''
    && !u.username && !u.password && pathRe.test(u.pathname);
}

/** Microsoft's sign-in page and nothing else (the organization's own tenant in its path). */
const isSignInUrl = (url) => _onMicrosoftLogin(url, /^\/[A-Za-z0-9.-]{1,80}\/oauth2\/v2\.0\/authorize$/);

module.exports = { connectErrorWords, signInErrorWords, isSignInUrl };

'use strict';

/**
 * release-address.js — may a release ship with this server address?
 *
 * make-client-env.js asks it under QM_REQUIRE_CLIENT_ENV=1, the flag every
 * release build sets. Present was all the gate checked, and a developer's .env
 * holds http://localhost:5000: a release built on a laptop from it installs on
 * every Mac and sends each one to its own machine (server/apiClient.js falls
 * back to localhost:5000 too). CI pins the production address; release:mac
 * now pins it as well, and this refuses whatever slips past.
 */

const ADDRESS_KEYS = ['API_BASE_URL', 'AUTH_URL', 'UPDATE_FEED_URL'];

// This machine itself, or a link-local address the app must never be pointed
// at — refused for EVERY build, on-prem included: the app runs on a user's PC
// and never talks to itself.
const THIS_MACHINE = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1?|169\.254\.\d+\.\d+)$|\.localhost$/i;

// A private network only a LAN can reach. Refused for a normal release (a
// developer's .env leaking a LAN IP), but ALLOWED when the build pins the
// server's own certificate (SERVER_CERT_PEM): a fully on-prem server (ADR 0047
// addendum) lives at a private address on the customer's network by design,
// and the app is built to trust exactly its self-signed cert for that host.
const PRIVATE_NET = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$|\.(local|internal|lan|home\.arpa)$/i;

/** Pure: one line per address a release must not ship with; [] when every one is fine. */
function releaseAddressProblems(env) {
  // A pinned self-signed cert is the signal that this is a deliberate on-prem
  // build, so its private server address is expected, not a leaked localhost.
  const onPrem = !!(env && env.SERVER_CERT_PEM);
  const out = [];
  for (const key of ADDRESS_KEYS) {
    const val = env && env[key];
    if (!val) continue;
    let url;
    try { url = new URL(val); } catch { out.push(`${key}=${val}, which is not an address`); continue; }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (url.protocol !== 'https:') out.push(`${key}=${val}, which is not https`);
    else if (THIS_MACHINE.test(host)) out.push(`${key}=${val}, which is this machine`);
    else if (PRIVATE_NET.test(host) && !onPrem) out.push(`${key}=${val}, which is a local network (an on-prem build pins SERVER_CERT_PEM)`);
  }
  return out;
}

module.exports = { releaseAddressProblems, ADDRESS_KEYS };

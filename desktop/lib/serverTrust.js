'use strict';

/**
 * serverTrust.js — a company app trusts its OWN on-prem server's self-signed
 * certificate, and only it (ADR 0047 addendum). A fully on-prem server
 * (GOFSCO) has no public IP and no certificate authority, so its TLS
 * certificate is one QuickMind makes for that server's address
 * (infra/onprem/stack/bin/onprem-cert.sh). The build bakes that certificate in
 * as SERVER_CERT_PEM; here the app trusts exactly it, for exactly the API
 * host, and nothing else. QuickMind's own apps and company apps on a server
 * with a real certificate set nothing, so this is inert there.
 *
 * Trust is pinned to the certificate's bytes (its SHA-256), not widened: this
 * does not add a certificate authority, so no OTHER certificate becomes
 * trusted, and every public host still validates normally.
 */

const crypto = require('crypto');

/** The SHA-256 (hex, lower case) of a PEM certificate's DER — what onprem-cert.sh prints. */
function fingerprintOfPem(pem) {
  const b64 = String(pem || '').replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  if (!b64) return null;
  try { return crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex'); }
  catch { return null; }
}

/** The host:port of a URL, or null. A default https port is dropped so it matches Electron's host. */
function hostOf(url) {
  try { const u = new URL(url); return u.port && u.port !== '443' ? `${u.hostname}:${u.port}` : u.hostname; }
  catch { return null; }
}

/**
 * What this build pins, or null. The PEM is baked in as SERVER_CERT_PEM (plain
 * PEM or base64 of it); the host is the API's (API_BASE_URL), which is also
 * GoTrue's on an on-prem server.
 */
function pinned(env = process.env) {
  let pem = env.SERVER_CERT_PEM || '';
  if (pem && !pem.includes('BEGIN CERTIFICATE')) {
    try { pem = Buffer.from(pem, 'base64').toString('utf8'); } catch { pem = ''; }
  }
  const fingerprint = fingerprintOfPem(pem);
  const host = hostOf(env.API_BASE_URL);
  if (!fingerprint || !host) return null;
  return { host, fingerprint, pem };
}

/**
 * Whether to accept a certificate Chromium could not verify. Pure: accept only
 * the pinned host presenting the pinned certificate; everything else is a no
 * (Chromium's own rejection stands).
 */
function shouldAccept({ host, certPem }, pin) {
  if (!pin || !host) return false;
  if (host !== pin.host) return false;
  return fingerprintOfPem(certPem) === pin.fingerprint;
}

/** The CA list for Node's TLS: the built-in roots plus the pinned certificate, or null. */
function caList(pin, roots) {
  if (!pin) return null;
  const base = roots || require('tls').rootCertificates;
  return [...base, pin.pem];
}

/**
 * Wire the trust in. Covers every network stack the app uses:
 *   · Chromium (renderer, Electron net): accept the pinned certificate for the
 *     pinned host in the certificate-error handler, reject everything else;
 *   · Node's `https` module (server/apiClient.js — sign-in, every REST call —
 *     uses https.request on the global agent): add the pinned certificate to
 *     the global agent's CA, additively (built-in roots + this one), so public
 *     hosts still validate and this one self-signed host is trusted;
 *   · undici (global fetch — streaming, the LLM gateway): the same CA on the
 *     global dispatcher.
 * Both the `https` module and undici are needed: the `https` one was missing,
 * so the sign-in request (apiClient) failed with "unable to verify the first
 * certificate" even though fetch would have worked. A no-op when nothing is
 * pinned.
 */
function install({ app, undici, env, https, httpsAgent, tlsModule } = {}) {
  const pin = pinned(env);
  if (!pin) return null;
  const ca = caList(pin);

  if (app && app.on) {
    app.on('certificate-error', (event, _wc, url, _error, certificate, callback) => {
      if (shouldAccept({ host: hostOf(url), certPem: certificate && certificate.data }, pin)) {
        event.preventDefault();
        callback(true);
      } else {
        callback(false);
      }
    });
  }

  // THE fix for Node's network stack. apiClient (sign-in, every REST call) uses
  // https.request on the global agent, and streaming uses undici — both build
  // their trust store through tls.createSecureContext. Setting
  // https.globalAgent.options.ca works in plain Node but NOT in Electron, whose
  // global agent ignores it (measured: 1.0.36 logged the trust line and still
  // failed every request). So patch the layer beneath the agent: add the pinned
  // certificate to EVERY SecureContext as it is built. addCACert is additive —
  // the built-in roots stay, this one self-signed cert is added — so public
  // hosts validate normally and no other host is weakened. Covers https, undici,
  // and any custom agent at once, in Electron and in Node.
  try {
    const t = tlsModule || require('tls');
    if (t.__qmPinnedCert !== pin.fingerprint) {
      const orig = (t.__qmOrigCreateSecureContext || t.createSecureContext).bind(t);
      t.__qmOrigCreateSecureContext = t.__qmOrigCreateSecureContext || t.createSecureContext;
      const certPem = pin.pem;
      t.createSecureContext = function createSecureContext(options) {
        const ctx = orig(options);
        try { ctx.context.addCACert(certPem); } catch { /* malformed PEM only; roots still present */ }
        return ctx;
      };
      t.__qmPinnedCert = pin.fingerprint;
    }
  } catch (e) {
    console.warn('[serverTrust] could not patch tls.createSecureContext: ' + (e && e.message));
  }

  // Belt and suspenders: the https global agent (works in plain Node) and undici
  // (fetch). Harmless where the createSecureContext patch already covers it.
  try {
    const agent = httpsAgent || (https || require('https')).globalAgent;
    if (agent && agent.options) agent.options.ca = ca;
  } catch (e) {
    console.warn('[serverTrust] could not set the https agent trust: ' + (e && e.message));
  }
  try {
    const u = undici || require('undici');
    u.setGlobalDispatcher(new u.Agent({ connect: { ca } }));
  } catch (e) {
    console.warn('[serverTrust] could not set the undici TLS trust: ' + (e && e.message));
  }

  console.log(`[serverTrust] trusting the on-prem server certificate ${pin.fingerprint.slice(0, 12)}… for ${pin.host} (tls+https+undici)`);
  return pin;
}

module.exports = { fingerprintOfPem, hostOf, pinned, shouldAccept, caList, install };

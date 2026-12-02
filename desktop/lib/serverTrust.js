'use strict';


const crypto = require('crypto');

function fingerprintOfPem(pem) {
  const b64 = String(pem || '').replace(/-----(BEGIN|END) CERTIFICATE-----/g, '').replace(/\s+/g, '');
  if (!b64) return null;
  try { return crypto.createHash('sha256').update(Buffer.from(b64, 'base64')).digest('hex'); }
  catch { return null; }
}

function hostOf(url) {
  try { const u = new URL(url); return u.port && u.port !== '443' ? `${u.hostname}:${u.port}` : u.hostname; }
  catch { return null; }
}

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

function shouldAccept({ host, certPem }, pin) {
  if (!pin || !host) return false;
  if (host !== pin.host) return false;
  return fingerprintOfPem(certPem) === pin.fingerprint;
}

function caList(pin, roots) {
  if (!pin) return null;
  const base = roots || require('tls').rootCertificates;
  return [...base, pin.pem];
}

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

  try {
    const t = tlsModule || require('tls');
    if (t.__qmPinnedCert !== pin.fingerprint) {
      const orig = (t.__qmOrigCreateSecureContext || t.createSecureContext).bind(t);
      t.__qmOrigCreateSecureContext = t.__qmOrigCreateSecureContext || t.createSecureContext;
      const certPem = pin.pem;
      t.createSecureContext = function createSecureContext(options) {
        const ctx = orig(options);
        try { ctx.context.addCACert(certPem); } catch { }
        return ctx;
      };
      t.__qmPinnedCert = pin.fingerprint;
    }
  } catch (e) {
    console.warn('[serverTrust] could not patch tls.createSecureContext: ' + (e && e.message));
  }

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

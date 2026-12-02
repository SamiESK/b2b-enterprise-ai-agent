'use strict';


const ADDRESS_KEYS = ['API_BASE_URL', 'AUTH_URL', 'UPDATE_FEED_URL'];

const THIS_MACHINE = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|::1?|169\.254\.\d+\.\d+)$|\.localhost$/i;

const PRIVATE_NET = /^(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)$|\.(local|internal|lan|home\.arpa)$/i;

function releaseAddressProblems(env) {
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

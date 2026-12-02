'use strict';


const ZDR = process.env.OPENROUTER_ZDR === 'true';

function privateProvider(pref) {
  return { ...(pref || {}), data_collection: 'deny', ...(ZDR ? { zdr: true } : {}) };
}

module.exports = { privateProvider, ZDR };

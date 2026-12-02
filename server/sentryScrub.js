'use strict';


const CREDENTIAL_HEADERS = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-admin-token)$/i;

function scrubSentryEvent(event) {
  if (!event || typeof event !== 'object') return event;
  const req = event.request;
  if (req && typeof req === 'object') {
    delete req.data;
    delete req.cookies;
    if (req.headers && typeof req.headers === 'object') {
      for (const name of Object.keys(req.headers)) {
        if (CREDENTIAL_HEADERS.test(name)) req.headers[name] = '[removed]';
      }
    }
  }
  return event;
}

module.exports = { scrubSentryEvent };

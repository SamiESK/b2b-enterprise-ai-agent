'use strict';

/**
 * sentryScrub.js — what an error report may carry off the server.
 *
 * Sentry's Node SDK attaches the incoming request to an event, body included
 * by default. Bodies here can hold a user's own AI provider key (PUT
 * /api/ai-keys, ADR 0022), OAuth codes, and everything people type into
 * QuickMind. Headers carry bearer tokens and the admin token. So every event
 * leaves without a body, cookies, or credential headers. The method, path and
 * stack trace are what an error report is for, and they stay.
 */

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

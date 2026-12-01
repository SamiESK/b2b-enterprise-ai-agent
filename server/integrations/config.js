'use strict';

/**
 * integrations/config.js — OAuth provider definitions.
 *
 * Every supported integration lives here. Each entry has everything needed
 * to build the auth URL, exchange a code for tokens, and refresh them.
 * Set the corresponding env vars to activate a provider (Secrets Manager in the
 * deployed environments, .env locally).
 */

const { GOOGLE_RESTRICTED_READS, GOOGLE_RESTRICTED_SCOPES } = require('./googleScopes');

// Both names carry the same public origin; the deployed task historically set
// only PUBLIC_BASE_URL, and reading API_BASE_URL alone silently produced
// localhost redirect URIs in production — which the provider then rejects with
// a redirect_uri mismatch that points nowhere near the real cause. Fall through
// rather than trust one name, and say so loudly if neither is set.
const BASE = (process.env.API_BASE_URL || process.env.PUBLIC_BASE_URL || 'http://localhost:5050')
  .replace(/\/$/, '');

if (process.env.NODE_ENV === 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)/.test(BASE)) {
  // Not fatal: every non-OAuth route still works, and taking the API down over
  // it would be a worse outcome than integrations failing to connect.
  console.error(
    '[integrations] API_BASE_URL/PUBLIC_BASE_URL unset in production — OAuth ' +
    `redirect URIs will be built from ${BASE} and every provider will reject them.`
  );
}
const CB   = `${BASE}/api/integrations/callback`;

// App-bound OAuth redirects (the secure alternative to the SHARED server
// callback). App clients (mobile deep link, desktop loopback) send the auth
// code back to the initiating app instance, then finalize via an AUTHENTICATED
// POST /api/integrations/complete — so a token can never be bound to an
// attacker's account by way of a phished shared-URL callback.
//
// The loopback port MIRRORS the desktop sign-in flow (desktop/ipc/auth.js
// LOOPBACK_PORT = 43110); reusing the exact port keeps one allowlist entry.
const APP_LOOPBACK_PORT = 43110;

// HTTPS App Link / Universal Link redirect (Option B). The SAME Express server
// (API_BASE_URL host) hosts the association files (.well-known/…) so the OS
// routes this exact https URL into the mobile app; a confidential Web OAuth
// client accepts an https redirect where it rejects a custom scheme. The mobile
// client derives the identical URL from its own API_BASE_URL, so the two
// byte-match at token exchange. In dev (http://localhost:5000) it resolves to a
// loopback-style http URL, which is harmless — App Links only matter on device.
const APP_LINK_REDIRECT = `${BASE}/oauth/callback`;

const APP_REDIRECT_URIS = [
  'quickmind://oauth-callback',
  APP_LINK_REDIRECT,
  `http://127.0.0.1:${APP_LOOPBACK_PORT}/oauth-callback`,
  `http://localhost:${APP_LOOPBACK_PORT}/oauth-callback`,
];

// ── Microsoft 365 (ADR 0043) ─────────────────────────────────────────────────
// Each company's OWN app, registered by its IT in its own Microsoft Entra
// (companyMicrosoftApp.js, ADR 0043 addendum 2026-11-08): there is no shared
// app, so nothing here names a client, a secret or a tenant. Work and school
// accounts of that one organization only.
// Delegated permissions only: the app acts as the person who connected, in
// their own mailbox, calendar and files, never across the organization.
// Mail.Send (send, reply), Calendars.ReadWrite (read, create, change,
// delete), Files.ReadWrite (save a file to their OneDrive), Files.Read.All
// (read and search what they can open in SharePoint), People.Read (an
// address for a name). The company's IT adds the same set and grants it for
// the organization (companyMicrosoftApp.itGuide).
const MICROSOFT_GRAPH_PERMISSIONS = ['User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read'];
const MICROSOFT_GRAPH_SCOPES = MICROSOFT_GRAPH_PERMISSIONS.map((p) => `https://graph.microsoft.com/${p}`);

/**
 * The Graph permissions a grant is missing, from the scope string Microsoft
 * returned ("https://graph.microsoft.com/Mail.Read …" or "Mail.Read …"). A
 * tenant can grant fewer than were asked for; the app then shows Reconnect.
 */
function microsoftMissingPermissions(granted) {
  const norm = (s) => String(s || '').replace(/^https:\/\/graph\.microsoft\.com\//i, '').toLowerCase();
  const have = new Set(String(granted || '').split(/\s+/).filter(Boolean).map(norm));
  return MICROSOFT_GRAPH_PERMISSIONS.filter((p) => !have.has(p.toLowerCase()));
}

const PROVIDERS = {
  google: {
    name:         'Google',
    description:  'Calendar, Gmail & Drive',
    color:        '#4285F4',
    icon:         'G',
    category:     'productivity',
    authUrl:      'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl:     'https://oauth2.googleapis.com/token',
    scopes:       [
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/calendar.events',
      // 'https://www.googleapis.com/auth/gmail.readonly',  RESTRICTED — off, see googleScopes.js
      'https://www.googleapis.com/auth/gmail.send',
      // 'https://www.googleapis.com/auth/drive.readonly',  RESTRICTED — off, see googleScopes.js
      // Create files in Drive — only files QuickMind itself saves there
      // (Save to Drive on a generated file). Not a restricted scope.
      'https://www.googleapis.com/auth/drive.file',
      'openid', 'profile', 'email',
      // Added back only when the switch is on (and CASA is done).
      ...(GOOGLE_RESTRICTED_READS ? GOOGLE_RESTRICTED_SCOPES : []),
    ],
    clientId:     () => process.env.GOOGLE_CLIENT_ID,
    clientSecret: () => process.env.GOOGLE_CLIENT_SECRET,
    callbackUrl:  `${CB}/google`,
    extras:       { access_type: 'offline', prompt: 'consent' },
  },

  microsoft: {
    name:         'Microsoft 365',
    description:  'Outlook, Calendar & OneDrive',
    color:        '#00A4EF',
    icon:         'M',
    category:     'productivity',
    // The endpoints, client and secret are the company's own app's
    // (companyMicrosoftApp.providerFor): none here, so nothing can run on a
    // shared one.
    companyApp:   true,
    authUrl:      null,
    tokenUrl:     null,
    scopes:       ['openid', 'profile', 'email', 'offline_access', ...MICROSOFT_GRAPH_SCOPES],
    clientId:     () => null,
    clientSecret: () => null,
    callbackUrl:  `${CB}/microsoft`,
    // Pick the account every time: a computer signed in to two tenants (or a
    // personal and a work account) must not connect the wrong one silently.
    extras:       { prompt: 'select_account' },
    pkce:         true,
    // Microsoft's v2 token endpoint wants the scopes again on a refresh, and
    // rotates the refresh token on each one (dataFetchers.js keeps the new one).
    refreshScope: true,
    // Who connected, from the token response's id_token (microsoftGraph.js).
    accountFromIdToken: true,
  },

  slack: {
    name:         'Slack',
    description:  'Messages, channels & notifications',
    color:        '#4A154B',
    icon:         'S',
    category:     'communication',
    authUrl:      'https://slack.com/oauth/v2/authorize',
    tokenUrl:     'https://slack.com/api/oauth.v2.access',
    scopes:       ['channels:read', 'channels:history', 'users:read', 'im:read'],
    clientId:     () => process.env.SLACK_CLIENT_ID,
    clientSecret: () => process.env.SLACK_CLIENT_SECRET,
    callbackUrl:  `${CB}/slack`,
    extras:       {},
    slackFlow:    true, // uses bot_token not access_token
  },

  github: {
    name:         'GitHub',
    description:  'Issues, pull requests & repos',
    color:        '#24292E',
    icon:         'GH',
    category:     'development',
    authUrl:      'https://github.com/login/oauth/authorize',
    tokenUrl:     'https://github.com/login/oauth/access_token',
    scopes:       ['repo', 'read:org', 'read:user', 'notifications'],
    clientId:     () => process.env.GITHUB_CLIENT_ID,
    clientSecret: () => process.env.GITHUB_CLIENT_SECRET,
    callbackUrl:  `${CB}/github`,
    extras:       {},
    jsonAccept:   true, // needs Accept: application/json on token exchange
  },

  jira: {
    name:         'Jira',
    description:  'Issues, sprints & project boards',
    color:        '#0052CC',
    icon:         'JR',
    category:     'development',
    authUrl:      'https://auth.atlassian.com/authorize',
    tokenUrl:     'https://auth.atlassian.com/oauth/token',
    scopes:       ['read:jira-user', 'read:jira-work', 'offline_access'],
    clientId:     () => process.env.JIRA_CLIENT_ID,
    clientSecret: () => process.env.JIRA_CLIENT_SECRET,
    callbackUrl:  `${CB}/jira`,
    extras:       { audience: 'api.atlassian.com', prompt: 'consent' },
  },

  linear: {
    name:         'Linear',
    description:  'Issues, cycles & project tracking',
    color:        '#5E6AD2',
    icon:         'L',
    category:     'development',
    authUrl:      'https://linear.app/oauth/authorize',
    tokenUrl:     'https://api.linear.app/oauth/token',
    scopes:       ['read'],
    clientId:     () => process.env.LINEAR_CLIENT_ID,
    clientSecret: () => process.env.LINEAR_CLIENT_SECRET,
    callbackUrl:  `${CB}/linear`,
    extras:       {},
  },

  notion: {
    name:         'Notion',
    description:  'Pages, databases & workspaces',
    color:        '#333333',
    icon:         'N',
    category:     'productivity',
    authUrl:      'https://api.notion.com/v1/oauth/authorize',
    tokenUrl:     'https://api.notion.com/v1/oauth/token',
    scopes:       [],
    clientId:     () => process.env.NOTION_CLIENT_ID,
    clientSecret: () => process.env.NOTION_CLIENT_SECRET,
    callbackUrl:  `${CB}/notion`,
    extras:       { owner: 'user' },
    basicAuth:    true, // token exchange uses Basic auth
  },

  hubspot: {
    name:         'HubSpot',
    description:  'Contacts, deals & CRM data',
    color:        '#FF7A59',
    icon:         'HS',
    category:     'crm',
    authUrl:      'https://app.hubspot.com/oauth/authorize',
    tokenUrl:     'https://api.hubapi.com/oauth/v1/token',
    scopes:       ['crm.objects.contacts.read', 'crm.objects.deals.read'],
    clientId:     () => process.env.HUBSPOT_CLIENT_ID,
    clientSecret: () => process.env.HUBSPOT_CLIENT_SECRET,
    callbackUrl:  `${CB}/hubspot`,
    extras:       {},
  },

  salesforce: {
    name:         'Salesforce',
    description:  'Leads, opportunities & accounts',
    color:        '#00A1E0',
    icon:         'SF',
    category:     'crm',
    authUrl:      'https://login.salesforce.com/services/oauth2/authorize',
    tokenUrl:     'https://login.salesforce.com/services/oauth2/token',
    scopes:       ['api', 'refresh_token', 'openid'],
    clientId:     () => process.env.SALESFORCE_CLIENT_ID,
    clientSecret: () => process.env.SALESFORCE_CLIENT_SECRET,
    callbackUrl:  `${CB}/salesforce`,
    extras:       {},
  },

  asana: {
    name:         'Asana',
    description:  'Tasks, projects & workspaces',
    color:        '#F06A6A',
    icon:         'AS',
    category:     'projectmanagement',
    authUrl:      'https://app.asana.com/-/oauth_authorize',
    tokenUrl:     'https://app.asana.com/-/oauth_token',
    scopes:       ['default'],
    clientId:     () => process.env.ASANA_CLIENT_ID,
    clientSecret: () => process.env.ASANA_CLIENT_SECRET,
    callbackUrl:  `${CB}/asana`,
    extras:       {},
  },

  clickup: {
    name:         'ClickUp',
    description:  'Tasks, spaces & team management',
    color:        '#7B68EE',
    icon:         'CU',
    category:     'projectmanagement',
    authUrl:      'https://app.clickup.com/api',
    tokenUrl:     'https://api.clickup.com/api/v2/oauth/token',
    scopes:       [],
    clientId:     () => process.env.CLICKUP_CLIENT_ID,
    clientSecret: () => process.env.CLICKUP_CLIENT_SECRET,
    callbackUrl:  `${CB}/clickup`,
    extras:       {},
  },

  trello: {
    name:         'Trello',
    description:  'Boards, cards & lists',
    color:        '#0052CC',
    icon:         'TR',
    category:     'projectmanagement',
    authUrl:      'https://trello.com/1/authorize',
    tokenUrl:     null, // token arrives directly from auth URL
    scopes:       ['read', 'write'],
    clientId:     () => process.env.TRELLO_API_KEY,
    clientSecret: () => process.env.TRELLO_CLIENT_SECRET,
    callbackUrl:  `${CB}/trello`,
    extras:       { expiration: 'never', name: 'QuickMind', response_type: 'token' },
    trelloFlow:   true,
  },

  dropbox: {
    name:         'Dropbox',
    description:  'Files, folders & shared content',
    color:        '#0061FF',
    icon:         'DB',
    category:     'productivity',
    authUrl:      'https://www.dropbox.com/oauth2/authorize',
    tokenUrl:     'https://api.dropboxapi.com/oauth2/token',
    scopes:       ['files.metadata.read', 'sharing.read'],
    clientId:     () => process.env.DROPBOX_CLIENT_ID,
    clientSecret: () => process.env.DROPBOX_CLIENT_SECRET,
    callbackUrl:  `${CB}/dropbox`,
    extras:       { token_access_type: 'offline' },
  },

  twitter: {
    name:         'Twitter / X',
    description:  'Tweets, mentions & timeline',
    color:        '#111111',
    icon:         'X',
    category:     'social',
    authUrl:      'https://twitter.com/i/oauth2/authorize',
    tokenUrl:     'https://api.twitter.com/2/oauth2/token',
    scopes:       ['tweet.read', 'users.read', 'follows.read', 'offline.access'],
    clientId:     () => process.env.TWITTER_CLIENT_ID,
    clientSecret: () => process.env.TWITTER_CLIENT_SECRET,
    callbackUrl:  `${CB}/twitter`,
    extras:       { code_challenge_method: 'plain' },
    pkce:         true,
  },
};

const CATEGORIES = {
  productivity:      { label: 'Productivity',        providers: ['google', 'microsoft', 'notion', 'dropbox'] },
  communication:     { label: 'Communication',        providers: ['slack'] },
  development:       { label: 'Development',           providers: ['github', 'linear', 'jira', 'clickup'] },
  projectmanagement: { label: 'Project Management',   providers: ['asana', 'trello'] },
  crm:               { label: 'CRM',                  providers: ['hubspot', 'salesforce'] },
  social:            { label: 'Social',               providers: ['twitter'] },
};

module.exports = {
  PROVIDERS, CATEGORIES, APP_REDIRECT_URIS, APP_LOOPBACK_PORT, APP_LINK_REDIRECT, BASE,
  MICROSOFT_GRAPH_PERMISSIONS, MICROSOFT_GRAPH_SCOPES,
  microsoftMissingPermissions,
};

'use strict';


const { GOOGLE_RESTRICTED_READS, GOOGLE_RESTRICTED_SCOPES } = require('./googleScopes');

const BASE = (process.env.API_BASE_URL || process.env.PUBLIC_BASE_URL || 'http://localhost:5050')
  .replace(/\/$/, '');

if (process.env.NODE_ENV === 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)/.test(BASE)) {
  console.error(
    '[integrations] API_BASE_URL/PUBLIC_BASE_URL unset in production — OAuth ' +
    `redirect URIs will be built from ${BASE} and every provider will reject them.`
  );
}
const CB   = `${BASE}/api/integrations/callback`;

const APP_LOOPBACK_PORT = 43110;

const APP_LINK_REDIRECT = `${BASE}/oauth/callback`;

const APP_REDIRECT_URIS = [
  'quickmind://oauth-callback',
  APP_LINK_REDIRECT,
  `http://127.0.0.1:${APP_LOOPBACK_PORT}/oauth-callback`,
  `http://localhost:${APP_LOOPBACK_PORT}/oauth-callback`,
];

const MICROSOFT_GRAPH_PERMISSIONS = ['User.Read', 'Mail.Read', 'Mail.Send', 'Calendars.ReadWrite', 'Files.ReadWrite', 'Files.Read.All', 'People.Read'];
const MICROSOFT_GRAPH_SCOPES = MICROSOFT_GRAPH_PERMISSIONS.map((p) => `https://graph.microsoft.com/${p}`);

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
      'https://www.googleapis.com/auth/gmail.send',
      'https://www.googleapis.com/auth/drive.file',
      'openid', 'profile', 'email',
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
    companyApp:   true,
    authUrl:      null,
    tokenUrl:     null,
    scopes:       ['openid', 'profile', 'email', 'offline_access', ...MICROSOFT_GRAPH_SCOPES],
    clientId:     () => null,
    clientSecret: () => null,
    callbackUrl:  `${CB}/microsoft`,
    extras:       { prompt: 'select_account' },
    pkce:         true,
    refreshScope: true,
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
    slackFlow:    true,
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
    jsonAccept:   true,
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
    basicAuth:    true,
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
    tokenUrl:     null,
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

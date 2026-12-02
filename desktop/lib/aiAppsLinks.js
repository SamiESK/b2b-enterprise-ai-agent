'use strict';

const NAME = 'QuickMind';
const CLAUDE_DIRECTORY_URL = 'https://claude.ai/directory/connectors/quickmind';

function connectorUrl(apiBase) {
  return `${String(apiBase || '').replace(/\/$/, '')}/mcp`;
}

const APPS = Object.freeze({
  claude: {
    label: 'Claude',
    link: () => CLAUDE_DIRECTORY_URL,
    copy: false,
    steps: 'In Claude, click Connect on the QuickMind page, then sign in to QuickMind. It works in Claude on the web, your phone and desktop.',
  },
  chatgpt: {
    label: 'ChatGPT',
    link: () => 'https://chatgpt.com/',
    copy: true,
    steps: 'Address copied. In ChatGPT: Settings \u2192 Apps \u2192 Advanced settings \u2192 turn on Developer mode, then Create app, paste the address, and sign in to QuickMind. Needs ChatGPT Pro, Business or Enterprise.',
  },
  gemini: {
    label: 'Gemini',
    link: () => 'https://gemini.google.com/app',
    copy: true,
    steps: 'Address copied. In Gemini: Settings \u2192 Connected Apps \u2192 Custom apps, paste the address, click Next, and sign in to QuickMind. Works with personal Google accounts.',
  },
});

function appLink(target, apiBase) {
  const a = APPS[target];
  if (!a) return null;
  const url = connectorUrl(apiBase);
  return { label: a.label, url, link: a.link(url), copy: a.copy, steps: a.steps };
}

module.exports = { NAME, CLAUDE_DIRECTORY_URL, APPS, connectorUrl, appLink };

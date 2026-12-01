'use strict';
/**
 * aiAppsLinks — what each "Add to …" button on Settings → Connect opens
 * (ADR 0015). Every app connects to the SAME hosted connector,
 * `<API>/mcp`; the button only gets the user to the place where that app adds
 * one, as far along as the app allows.
 *
 *   Claude   QuickMind's page in Claude's Connectors Directory (approved as a
 *            community connector, 2026-09-25 — see docs/claude-directory-
 *            submission.md): the logo, the description and one Connect button,
 *            with no "suggested by an external link" warning. Before the
 *            listing, this was the documented custom-connector install link
 *            (claude.ai/customize/connectors?modal=add-custom-connector&…),
 *            which pre-fills the add dialog but always shows that warning.
 *   ChatGPT  no install link exists — its settings cannot be deep-linked, and
 *   Gemini   were redesigned in 2026. The button copies the address and opens
 *            the app; the card shows that app's exact clicks.
 *
 * Pure, and the only place these URLs are built — main opens them, the
 * renderer never supplies one (a renderer-chosen URL would be an open door
 * to any scheme). Tested directly.
 */

const NAME = 'QuickMind';
/** The approved directory slug — permanent, from the submission. */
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

/** { url, link, copy, steps, label } for an app, or null for an unknown one. */
function appLink(target, apiBase) {
  const a = APPS[target];
  if (!a) return null;
  const url = connectorUrl(apiBase);
  return { label: a.label, url, link: a.link(url), copy: a.copy, steps: a.steps };
}

module.exports = { NAME, CLAUDE_DIRECTORY_URL, APPS, connectorUrl, appLink };

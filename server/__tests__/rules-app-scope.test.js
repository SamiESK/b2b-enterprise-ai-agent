import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * Which of a person's rules are in force (memory.js splitRulesByAppScope),
 * from the app in front and, since 2026-11-03, the site its tab is on.
 *
 * On a Mac the desktop names the focused PROCESS ("Google Chrome"), never the
 * tab, so "end every email with Cheers" never applied while writing in Gmail
 * in a browser (found by the scorecard's Rules cases). The tab's title comes
 * along as styleContext; its last segment is the site ("… - Gmail"). The site
 * is matched as a whole word only: any page can put any word in its title,
 * and a tab called "Timeline" must not switch on a chat app's rule.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const { tabSiteName, splitRulesByAppScope } = require_(path.join(SERVER, 'memory.js'));
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

const RULES = [
  { id: 'all', name: 'No em dashes' },
  { id: 'email', appScope: 'email' },
  { id: 'slack', appScope: 'slack' },
  { id: 'chat', appScope: 'chat' },
];
const inForce = (app, styleContext) => splitRulesByAppScope(RULES, app, tabSiteName(styleContext)).active.map((r) => r.id);

describe('the site a tab is on', () => {
  it('is the last segment of the tab title, after the app', () => {
    expect(tabSiteName('Google Chrome — Q3 numbers + offsite - jordan.ellis@northwind.co - Gmail')).toBe('gmail');
    expect(tabSiteName('Safari — Inbox (3) | Outlook')).toBe('outlook');
    expect(tabSiteName('Google Chrome — Bio 101 — Lecture 7 notes - Google Docs')).toBe('google docs');
  });

  it('is nothing without a tab title, or for a title with no site after a separator', () => {
    expect(tabSiteName('')).toBe('');
    expect(tabSiteName(undefined)).toBe('');
    expect(tabSiteName('Google Chrome')).toBe('');
    expect(tabSiteName('Google Chrome — Timeline')).toBe('');
  });
});

describe('rules in force', () => {
  it('an email rule applies in Gmail in a browser on a Mac', () => {
    expect(inForce('Google Chrome', 'Google Chrome — Q3 - jordan@x.co - Gmail')).toEqual(['all', 'email']);
  });

  it('a page title is never read as an app: "Timeline", "Project Timeline - Jira" and Google Docs switch on nothing', () => {
    expect(inForce('Google Chrome', 'Google Chrome — Timeline')).toEqual(['all']);
    expect(inForce('Google Chrome', 'Google Chrome — Project Timeline - Jira')).toEqual(['all']);
    expect(inForce('Google Chrome', 'Google Chrome — Letter - Google Docs')).toEqual(['all']);
  });

  it('apps match by their own name as before, and with no app only global rules apply', () => {
    expect(inForce('Slack', 'Slack — #launch - Northwind - Slack')).toEqual(['all', 'slack', 'chat']);
    expect(inForce('Slack', '')).toEqual(['all', 'slack', 'chat']);
    expect(inForce('', '')).toEqual(['all']);
  });
});

describe('the route', () => {
  it('splits the rules by the app and the tab\'s site, and names a new rule\'s app by the site in a browser', () => {
    expect(AI).toMatch(/splitRulesByAppScope\(_rulesForCtx, appName, tabSiteName\(styleContext\)\)/);
    expect(AI).toMatch(/const _currentAppIdentity = tabSiteName\(styleContext\) \|\| \(\(\) => \{/);
  });
});

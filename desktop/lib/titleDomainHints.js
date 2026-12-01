'use strict';

/**
 * titleDomainHints.js — Map common browser tab titles to their canonical domains.
 * Used to upgrade preloaded tab entries with real favicons via domain-hint matching.
 */

const TITLE_DOMAIN_PATTERNS = [
  { pattern: /\bGitHub\b/i,                  domain: 'github.com' },
  { pattern: /\bYouTube\b/i,                 domain: 'youtube.com' },
  { pattern: /\bTwitter\b|\bX\.com\b/i,      domain: 'twitter.com' },
  // mail.google.com, not gmail.com: that host only redirects, and its own
  // favicon is Google's "G". The mail app's icon is served where its tabs
  // live (2026-10-25: Insights' Gmail row wore the G).
  { pattern: /\bGmail\b/i,                   domain: 'mail.google.com' },
  { pattern: /\bGoogle Docs\b/i,             domain: 'docs.google.com' },
  { pattern: /\bGoogle Drive\b/i,            domain: 'drive.google.com' },
  { pattern: /\bGoogle Sheets\b/i,           domain: 'sheets.google.com' },
  { pattern: /\bGoogle Slides\b/i,           domain: 'slides.google.com' },
  { pattern: /\bGoogle Calendar\b/i,         domain: 'calendar.google.com' },
  { pattern: /\bGoogle Maps\b/i,             domain: 'maps.google.com' },
  // Google sign-in / OAuth pages ("Sign in – Google Accounts") — must come
  // before the naive word-guess, which would otherwise try "accounts.com".
  { pattern: /\bGoogle Accounts\b|\bSign in\b[\s\S]*\bGoogle\b/i, domain: 'accounts.google.com' },
  { pattern: /\bNotion\b/i,                  domain: 'notion.so' },
  { pattern: /\bLinear\b/i,                  domain: 'linear.app' },
  { pattern: /\bSlack\b/i,                   domain: 'slack.com' },
  { pattern: /\bFigma\b/i,                   domain: 'figma.com' },
  { pattern: /\bVercel\b/i,                  domain: 'vercel.com' },
  { pattern: /\bStack Overflow\b/i,          domain: 'stackoverflow.com' },
  { pattern: /\bReddit\b/i,                  domain: 'reddit.com' },
  { pattern: /\bLinkedIn\b/i,                domain: 'linkedin.com' },
  { pattern: /\bAmazon\b/i,                  domain: 'amazon.com' },
  { pattern: /\bClaude\b/i,                  domain: 'claude.ai' },
  { pattern: /\bChatGPT\b|\bOpenAI\b/i,      domain: 'openai.com' },
  { pattern: /\bAnthropic\b/i,               domain: 'anthropic.com' },
  { pattern: /\bDiscord\b/i,                 domain: 'discord.com' },
  { pattern: /\bSpotify\b/i,                 domain: 'spotify.com' },
  { pattern: /\bTwitch\b/i,                  domain: 'twitch.tv' },
  { pattern: /\bMedium\b/i,                  domain: 'medium.com' },
  // Generic provider catch-alls — keep LAST so the specific patterns above win.
  { pattern: /\bOutlook\b|\bOffice 365\b|\bMicrosoft 365\b/i, domain: 'outlook.com' },
  { pattern: /\bGoogle\b/i,                  domain: 'google.com' },
];

/**
 * Returns a domain string (e.g. "github.com") if the title matches a known pattern,
 * or null if no match is found.
 */
function domainFromTitle(title) {
  if (!title) return null;
  for (const { pattern, domain } of TITLE_DOMAIN_PATTERNS) {
    if (pattern.test(title)) return domain;
  }
  return null;
}

module.exports = { domainFromTitle };

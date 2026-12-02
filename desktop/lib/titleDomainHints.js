'use strict';


const TITLE_DOMAIN_PATTERNS = [
  { pattern: /\bGitHub\b/i,                  domain: 'github.com' },
  { pattern: /\bYouTube\b/i,                 domain: 'youtube.com' },
  { pattern: /\bTwitter\b|\bX\.com\b/i,      domain: 'twitter.com' },
  { pattern: /\bGmail\b/i,                   domain: 'mail.google.com' },
  { pattern: /\bGoogle Docs\b/i,             domain: 'docs.google.com' },
  { pattern: /\bGoogle Drive\b/i,            domain: 'drive.google.com' },
  { pattern: /\bGoogle Sheets\b/i,           domain: 'sheets.google.com' },
  { pattern: /\bGoogle Slides\b/i,           domain: 'slides.google.com' },
  { pattern: /\bGoogle Calendar\b/i,         domain: 'calendar.google.com' },
  { pattern: /\bGoogle Maps\b/i,             domain: 'maps.google.com' },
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
  { pattern: /\bOutlook\b|\bOffice 365\b|\bMicrosoft 365\b/i, domain: 'outlook.com' },
  { pattern: /\bGoogle\b/i,                  domain: 'google.com' },
];

function domainFromTitle(title) {
  if (!title) return null;
  for (const { pattern, domain } of TITLE_DOMAIN_PATTERNS) {
    if (pattern.test(title)) return domain;
  }
  return null;
}

module.exports = { domainFromTitle };

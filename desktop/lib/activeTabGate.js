'use strict';


const { tabTitlesMatch } = require('./tabTitleMatch');

function activeTabServes(requestedTitle, activeTitle) {
  const want = String(requestedTitle == null ? '' : requestedTitle).trim();
  if (!want) return true;
  return tabTitlesMatch(activeTitle, want);
}

const BROWSER_TITLE_SUFFIXES = [
  ' - Google Chrome', ' - Microsoft Edge', ' - Brave',
  ' - Mozilla Firefox', ' - Opera', ' - Vivaldi', ' - Arc',
];

function stripBrowserSuffix(title) {
  const t = String(title == null ? '' : title);
  const plain = t
    .replace(/Microsoft[\s\u200B]*Edge$/, 'Microsoft Edge')
    .replace(/ [\u2013\u2014] (Mozilla Firefox)( Private Browsing)?$/, ' - $1')
    .replace(/ - Mozilla Firefox Private Browsing$/, ' - Mozilla Firefox');
  for (const sfx of BROWSER_TITLE_SUFFIXES) {
    if (plain.endsWith(sfx)) return plain.slice(0, -sfx.length);
  }
  return t;
}

function isGmailThreadUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (!/(^|\.)mail\.google\.com$/i.test(u.hostname)) return false;
  const parts = (u.hash || '').replace(/^#/, '').split('?')[0].split('/').filter(Boolean);
  const min = /^(label|search|category|advanced-search|apps|settings)$/i.test(parts[0] || '') ? 3 : 2;
  if (parts.length < min) return false;
  return /^[A-Za-z0-9_-]{16,}$/.test(parts[parts.length - 1]);
}

module.exports = { activeTabServes, stripBrowserSuffix, isGmailThreadUrl, BROWSER_TITLE_SUFFIXES };

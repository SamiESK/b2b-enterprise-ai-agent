'use strict';

/**
 * activeTabGate.js — may something read from a browser's ACTIVE tab stand in
 * for the tab the user actually asked about?
 *
 * Several readers can only see the active tab: the Connector extension
 * ("get-active-tab-text"), AppleScript's `active tab of front window`, and the
 * Windows helper's address-bar read. When the user pins a BACKGROUND tab, every
 * one of them happily answers with the page that is showing instead, and the
 * caller used to label that text as the pinned tab: the model was handed tab A
 * and told it was tab B.
 *
 * The rule: when a specific tab was asked for, the active tab's title has to
 * match it (tabTitlesMatch — badge- and truncation-tolerant, refuses short
 * titles). No title asked for means "whatever is showing", which the active tab
 * is by definition. A missing active title is NOT a match: unknown is not
 * evidence, and a wrong page is worse than no page.
 *
 * Pure, so it is unit-tested (src/overlay/__tests__/screen-context-fixes.test.js).
 */

const { tabTitlesMatch } = require('./tabTitleMatch');

/**
 * @param {string|null|undefined} requestedTitle  the tab the caller wants ('' / null = the active one)
 * @param {string|null|undefined} activeTitle     the title of the tab the reader actually saw
 * @returns {boolean}
 */
function activeTabServes(requestedTitle, activeTitle) {
  const want = String(requestedTitle == null ? '' : requestedTitle).trim();
  if (!want) return true;
  return tabTitlesMatch(activeTitle, want);
}

// A Windows browser window's title is its active tab's title plus a suffix.
// Shared with winCapture.getActiveTabTitles so the two cannot drift.
const BROWSER_TITLE_SUFFIXES = [
  ' - Google Chrome', ' - Microsoft Edge', ' - Brave',
  ' - Mozilla Firefox', ' - Opera', ' - Vivaldi', ' - Arc',
];

/** Window title → active tab title (browser suffix removed). */
// Normalised before comparing:
//   · Edge writes its own name with a zero-width space ("Microsoft\u200B Edge");
//   · Firefox separates with an EM DASH ("Inbox — Mozilla Firefox") and may add
//     " Private Browsing" — the plain " - " list never matched it.
// (Edge's " - <profile>" segment is deliberately NOT removed: without knowing
// the profile's name, cutting the last " - word" would turn "Statement -
// January" into "Statement", which then prefix-matches "Statement - February".
// focusTracker keeps it too, so both sides of a comparison carry it.)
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

/**
 * Is this a Gmail address that names ONE conversation? "#inbox/FMfcg…" or
 * "#label/Receipts/18c2…" do; "#inbox", "#label/Receipts", "#search/x" are list
 * views. A list view searched "by subject" used to return the newest email
 * containing the view's name ("Receipts") as if it were the tab's content.
 */
function isGmailThreadUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return false; }
  if (!/(^|\.)mail\.google\.com$/i.test(u.hostname)) return false;
  const parts = (u.hash || '').replace(/^#/, '').split('?')[0].split('/').filter(Boolean);
  // label/search/category views name a second segment themselves
  // ("#label/ProjectUpdates2026", "#search/quarterlyinvoices") — a thread id
  // comes AFTER it, so those need three segments.
  const min = /^(label|search|category|advanced-search|apps|settings)$/i.test(parts[0] || '') ? 3 : 2;
  if (parts.length < min) return false;
  // And the last segment must look like an id, not a word: 16+ URL-safe
  // characters (permalinks start FMfcg…, KtbxL…, QgrcJH…, WhctK…; classic ids
  // are 16 hex). The segment-count rule above already keeps a one-token
  // label/search name from passing.
  return /^[A-Za-z0-9_-]{16,}$/.test(parts[parts.length - 1]);
}

module.exports = { activeTabServes, stripBrowserSuffix, isGmailThreadUrl, BROWSER_TITLE_SUFFIXES };

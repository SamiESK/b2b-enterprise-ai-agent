'use strict';

/**
 * tabTitleMatch.js — is a window's live active-tab title the same tab as a
 * poller-cached one?
 *
 * WHY THIS DECISION MATTERS. It is the gate on the cheapest rung of the browser
 * tab ladder (commandContext.js). A Chromium window's title IS its active tab's
 * title, so a selected tab whose title matches its window's is ALREADY frontmost
 * — and a frontmost tab can be read in place, as an ordinary window, with no tab
 * targeting and nothing moving on screen. Everything else has to go over the
 * network for its URL, which only works for a public page.
 *
 * WHY IT CANNOT BE `===`. The two titles come from different places and disagree
 * in small, predictable ways:
 *   · the window title carries an unread badge the poller's copy lacks —
 *     "(2) Inbox — Gmail" vs "Inbox — Gmail";
 *   · a long page name is truncated on one side and not the other.
 * Exact equality would send tabs the user is literally looking at down the URL
 * rung, where a logged-in page fails and reads as "I could not see that" — the
 * exact complaint this ladder exists to answer.
 *
 * WHY IT CANNOT BE LOOSE EITHER. A false positive is worse than a false
 * negative: it reads the WRONG tab and presents another page's text as the
 * answer, confidently. So the prefix has to be long enough not to collide
 * ("Google Drive" and "Google Docs" share nine characters), and titles too
 * short to carry evidence are refused outright rather than guessed at.
 *
 * Pure and dependency-free so the judgement can actually be tested — its parent
 * needs a live Electron main process and cannot be.
 */

/** Shortest cut-off copy accepted as evidence. Below this, common product
 *  prefixes ("Google …", "Untitled …") collide too easily. */
const MIN_PREFIX = 8;

/** Strip an unread badge and normalise for comparison. */
// Dashes are folded to "-": the macOS focus poller stores tab titles with en/em
// dashes already replaced, while AppleScript and the extension report them raw,
// so "Annual Report – 2026.pdf" never matched its own cached copy and the
// frontmost tab's PDF/extension read was refused as "a different tab".
function _norm(v) {
  return String(v == null ? '' : v)
    .replace(/[‒–—―−]/g, '-')
    .replace(/^\(\d+\)\s*/, '')   // "(2) Inbox" → "Inbox"
    .trim()
    .toLowerCase();
}

/**
 * @param {string|null|undefined} windowTitle  the window's active tab title
 * @param {string|null|undefined} tabTitle     the selected tab's cached title
 * @returns {boolean} true only when they are confidently the same tab
 */
function tabTitlesMatch(windowTitle, tabTitle) {
  const x = _norm(windowTitle);
  const y = _norm(tabTitle);
  if (!x || !y) return false;
  if (x === y) return true;
  // TRUNCATION, NOT A SHARED START. The shorter title must be the WHOLE start
  // of the longer one (a cut-off copy, with any trailing "…"/"..." removed).
  // This used to compare only the first 24 characters, so two different pages
  // with a long common start matched: "Bank of America Statement - January
  // 2026.pdf" and "...February 2026.pdf", two "Re: Contract renewal for …"
  // threads — and the active tab's PDF was then read IN FULL under the other
  // tab's name.
  const strip = (v) => v.replace(/(\u2026|\.\.\.)\s*$/, '').trimEnd();
  const [shorter, longer] = x.length <= y.length ? [strip(x), y] : [strip(y), x];
  if (shorter.length < MIN_PREFIX) return false;
  return longer.startsWith(shorter);
}

module.exports = { tabTitlesMatch, MIN_PREFIX };

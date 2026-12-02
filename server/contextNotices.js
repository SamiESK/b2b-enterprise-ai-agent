'use strict';


const NOTICE_LINE_RE = /^\[(?:SCREEN CAPTURE UNAVAILABLE|SCREEN CONTEXT OFF):[^\n]*\]\s*$|^\[QuickMind can't read (?:the screen because macOS|tabs in the background in) [^\n]*\]\s*$/gm;

function withoutNotices(sc) {
  if (typeof sc !== 'string') return sc;
  return sc.replace(NOTICE_LINE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
}

module.exports = { withoutNotices, NOTICE_LINE_RE };

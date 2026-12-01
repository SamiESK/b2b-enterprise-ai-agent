'use strict';

/**
 * authPages — the two "you're done, close this tab" pages.
 *
 * ── WHY THEY MOVED HERE FROM THE DESKTOP APP ────────────────────────────────
 * Sign-in runs through a loopback listener on 127.0.0.1:43110 (desktop/ipc/
 * auth.js explains why: a plain HTTP hop is the one redirect every browser
 * performs flawlessly). The app served the confirmation page itself, which
 * meant the address bar read `127.0.0.1:43110/...` — the app's own plumbing,
 * shown to the user at the single most trust-sensitive moment it has.
 *
 * The loopback now bounces to these routes instead, so the bar reads the real
 * domain. The COST is real and was accepted deliberately: an unreachable API
 * means the browser lands on its own error page. Sign-in itself still succeeds
 * — the loopback consumes the OAuth params BEFORE redirecting, precisely so
 * this page can never be load-bearing. It is a receipt, not a mechanism.
 *
 * ── NOTHING FROM THE REQUEST IS RENDERED ────────────────────────────────────
 * These take no input at all. Not "escaped input" — none. The OAuth code never
 * reaches this server, and there is no query, header or param on the page, so
 * there is no reflection surface to get wrong later.
 */

const fs = require('fs');
const path = require('path');

// Read once at load. It is the letters as traced paths plus the mark as an
// embedded PNG (~137KB), and it is inlined rather than linked so the page is
// ONE request: a second round trip for a logo is a second chance to show a
// broken image on the page whose whole job is reassurance.
//
// This is a COPY of desktop/assets/icons/quickmind-wordmark.svg, minus the XML
// prolog (it is inlined into HTML) and the fixed width/height (the CSS width
// sizes it through the viewBox). It has to be a copy: .dockerignore excludes
// `desktop/`, so the container genuinely cannot see the client tree.
// authPages.test.js pins the two files together.
let WORDMARK = '';
try {
  WORDMARK = fs.readFileSync(path.join(__dirname, 'assets', 'quickmind-wordmark.svg'), 'utf8').trim();
} catch (e) {
  // A missing asset must not take the route down — the words carry the message
  // on their own, and a sign-in that ends in a 500 looks like a failed sign-in.
  console.warn('[authPages] wordmark asset unavailable:', e.message);
}

const STYLE = `
  *{box-sizing:border-box}
  html,body{height:100%}
  /* A flat, neutral grey. There was a purple radial bloom here, on the theory
     that a flat panel would read like an error page — but the page has a
     wordmark, a sentence and a button on it, and none of them needed help. The
     bloom was the only thing on screen drawing attention to itself.
     Grey rather than black: pure #000 makes white text ring, and the wordmark
     is white. */
  body{
    margin:0;display:flex;align-items:center;justify-content:center;
    background:#17171a;color:#f0f2f8;
    font:15px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;
    -webkit-font-smoothing:antialiased;
  }
  .card{position:relative;text-align:center;padding:40px 32px;max-width:460px}
  .mark{width:190px;height:auto;margin:0 auto 30px;display:block;opacity:.95}
  /* No status glyph. "You're signed in" already says it, and a green tick beside
     it was the same fact told twice — the page has one thing to communicate and
     the sentence is the better half of the pair. */
  h1{font-size:23px;line-height:1.3;font-weight:650;letter-spacing:-0.4px;margin:0 0 8px}
  p{margin:0;color:rgba(240,242,248,0.55);font-size:14.5px}
  /* The tab is a dead end without this: the app is already signed in, but the
     user is looking at a browser and has to go find the window themselves.
     A plain protocol link, NOT a script-driven jump — an auto-navigate to a
     custom scheme is what browsers block and what left the old page spinning. */
  /* White on black, modest radius. The accent-purple pill it replaced pulled
     the eye to the button as if it were the decision on the page — it is not.
     Sign-in has already happened; this is a convenience. A neutral button says
     that, and it is the same call Claude's own post-auth page makes. */
  .btn{
    display:inline-block;margin-top:26px;padding:10px 22px;border-radius:8px;
    /* 500, not 600. Dark text on white already carries far more contrast than
       the same weight did in white on purple, so 600 read as heavy here — the
       weight that looked right on the old button was doing work the background
       now does. */
    background:#fff;color:#0b0b0f;text-decoration:none;font-weight:500;font-size:14.5px;
    border:1px solid transparent;transition:background .15s,transform .15s;
  }
  .btn:hover{background:#e6e6ea}
  .btn:active{transform:translateY(1px)}
  .btn:focus-visible{outline:2px solid #7b6ef6;outline-offset:3px}
  @media (prefers-reduced-motion:no-preference){
    .card{animation:rise .45s cubic-bezier(0.22,1,0.36,1) both}
    @keyframes rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
  }
`;

/**
 * Where the "Open QuickMind" button points.
 *
 * NOT `quickmind://callback` — that is the sign-in handoff and it is already
 * spent by the time anyone sees this page; re-firing it would run the callback
 * path a second time with no params. This is a plain "come to the front"
 * request, handled by desktop/ipc/auth.js's open-url / second-instance legs.
 */
const OPEN_APP_URL = 'quickmind://open';

const _attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** One page shape, a few messages — they differ only in wording and in where
 *  the button points. */
function renderAuthPage({ title, heading, body, href = OPEN_APP_URL, cta = 'Open QuickMind' }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>QuickMind — ${title}</title>
<style>${STYLE}</style></head>
<body><div class="card">
${WORDMARK ? `<div class="mark">${WORDMARK}</div>` : ''}
<h1>${heading}</h1>
<p>${body}</p>
<a class="btn" href="${_attr(href)}">${cta}</a>
</div></body></html>`;
}

const SIGNED_IN = renderAuthPage({
  title: 'Signed in',
  heading: "You're signed in",
  body: 'QuickMind is ready — you can close this tab.',
});

const CONNECTED = renderAuthPage({
  title: 'Connected',
  heading: 'Connected',
  body: 'You can close this tab and return to QuickMind.',
});

module.exports = { SIGNED_IN, CONNECTED, renderAuthPage, OPEN_APP_URL, hasWordmark: () => !!WORDMARK };

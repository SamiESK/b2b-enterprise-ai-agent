'use strict';

/**
 * connectorPage — the one web page of QuickMind's hosted Claude connector
 * (ADR 0015): sign in, the two-step code when the account has one, then
 * consent with the four sharing switches.
 *
 * Pure: `render()` returns HTML. Everything dynamic reaches the page as JSON in
 * a <script type="application/json"> block with `<` escaped, and is written
 * into the DOM with textContent — the page never builds markup from data.
 * The only script runs by nonce (routes/connectorAuth.js sets the CSP).
 */

const fs = require('fs');
const path = require('path');

let _icon = '';
try { _icon = 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'connector-icon-128.png')).toString('base64'); } catch { /* no icon */ }

/** JSON that is safe inside a <script> element: no `</script>`, no `<!--`. */
function safeJson(v) {
  return JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

/** The Content-Security-Policy for this page: nothing but itself. */
function csp(nonce) {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "img-src data:",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
}

/**
 * @param {object} o
 * @param {string} o.nonce
 * @param {object} o.state   { step, req, client, ...step data } — see the script
 */
function render({ nonce, state }) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Connect QuickMind</title>
<style nonce="${nonce}">
  :root{color-scheme:dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
       background:#0d0d0d;color:rgba(255,255,255,.92);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;padding:24px 16px}
  .card{width:100%;max-width:400px;background:#161616;border:1px solid rgba(255,255,255,.08);border-radius:18px;padding:28px}
  .logo{display:block;width:48px;height:48px;border-radius:12px;margin:0 auto 14px}
  h1{font-size:19px;margin:0 0 6px;text-align:center;font-weight:650}
  p.sub{margin:0 0 20px;text-align:center;color:rgba(255,255,255,.55);font-size:13.5px}
  label{display:block;font-size:12.5px;color:rgba(255,255,255,.6);margin:12px 0 5px}
  input[type=email],input[type=password],input[type=text]{width:100%;padding:11px 12px;border-radius:10px;
       border:1px solid rgba(255,255,255,.12);background:rgba(255,255,255,.04);color:inherit;font:inherit}
  input:focus{outline:2px solid #2563EB;outline-offset:1px}
  button{width:100%;padding:11px;border-radius:999px;border:0;font:inherit;font-weight:600;cursor:pointer;margin-top:16px}
  .pri{background:#2563EB;color:#fff}
  .sec{background:rgba(255,255,255,.08);color:rgba(255,255,255,.9)}
  .gbtn{display:flex;align-items:center;justify-content:center;gap:10px}
  .gbtn svg{width:18px;height:18px;flex:none}
  .ghost{background:transparent;color:rgba(255,255,255,.6);margin-top:8px}
  button:disabled{opacity:.6;cursor:default}
  .or{display:flex;align-items:center;gap:10px;color:rgba(255,255,255,.35);font-size:12px;margin:18px 0 0}
  .or:before,.or:after{content:"";flex:1;height:1px;background:rgba(255,255,255,.1)}
  .err{display:none;margin-top:14px;padding:10px 12px;border-radius:10px;background:rgba(239,68,68,.12);color:#fca5a5;font-size:13px}
  .row{display:flex;align-items:flex-start;gap:12px;padding:12px 0;border-top:1px solid rgba(255,255,255,.07)}
  .row:first-of-type{border-top:0}
  .row input{margin-top:3px;width:17px;height:17px;accent-color:#2563EB}
  .row b{display:block;font-weight:600;font-size:14px}
  .row span{color:rgba(255,255,255,.5);font-size:12.5px}
  .note{color:rgba(255,255,255,.45);font-size:12px;margin-top:14px;text-align:center}
  .who{text-align:center;font-size:13px;color:rgba(255,255,255,.6);margin:-10px 0 16px}
  [hidden]{display:none!important}
</style></head><body>
<main class="card">
  ${_icon ? `<img class="logo" src="${_icon}" alt="">` : ''}
  <h1 id="title">Connect QuickMind</h1>
  <p class="sub" id="sub"></p>

  <section id="s-signin" hidden>
    <form id="f-signin" autocomplete="on">
      <label for="email">Email</label>
      <input id="email" type="email" autocomplete="username" required>
      <label for="password">Password</label>
      <input id="password" type="password" autocomplete="current-password" required>
      <button class="pri" type="submit">Sign in</button>
    </form>
    <div class="or">or</div>
    <button class="sec gbtn" id="b-google" type="button"><svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>Continue with Google</button>
  </section>

  <section id="s-mfa" hidden>
    <form id="f-mfa" autocomplete="off">
      <label for="code">6-digit code from your authenticator app</label>
      <input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]*" maxlength="8" required>
      <button class="pri" type="submit">Verify</button>
    </form>
  </section>

  <section id="s-consent" hidden>
    <div class="who" id="who"></div>
    <div id="cats"></div>
    <button class="pri" id="b-allow" type="button">Allow</button>
    <button class="ghost" id="b-deny" type="button">Cancel</button>
    <div class="note">Read-only. You can disconnect anytime in QuickMind \u2192 Settings \u2192 Connect.</div>
  </section>

  <section id="s-upgrade" hidden>
    <div class="note" id="upgrade-msg"></div>
    <button class="ghost" id="b-cancel-upgrade" type="button">Close</button>
  </section>

  <div class="err" id="err" role="alert"></div>
</main>
<script type="application/json" id="qm-state">${safeJson(state)}</script>
<script nonce="${nonce}">
(function(){
  var S = JSON.parse(document.getElementById('qm-state').textContent);
  var CATS = [
    ['meetings','Meeting notes','Summaries, notes, decisions and action items'],
    ['memory','Memory','What QuickMind has learned about you'],
    ['notes','Notes','Your QuickMind notes'],
    ['commands','Commands','Your past QuickMind commands and answers']
  ];
  var $ = function(id){ return document.getElementById(id); };
  function err(m){ var e=$('err'); e.textContent=m||''; e.style.display=m?'block':'none'; }
  function show(step){
    ['signin','mfa','consent','upgrade'].forEach(function(s){ $('s-'+s).hidden = s!==step; });
    var app = S.client || 'An AI app';
    if (step==='signin'){ $('title').textContent='Connect QuickMind'; $('sub').textContent='Sign in to let '+app+' read your QuickMind.'; }
    if (step==='mfa'){ $('title').textContent='Two-step verification'; $('sub').textContent='Enter the code from your authenticator app.'; $('code').focus(); }
    if (step==='consent'){
      $('title').textContent=app+' wants to read your QuickMind';
      $('sub').textContent='Choose what it can see.';
      $('who').textContent = S.email ? 'Signed in as '+S.email : '';
      var box=$('cats'); box.textContent='';
      CATS.forEach(function(c){
        var row=document.createElement('label'); row.className='row';
        var cb=document.createElement('input'); cb.type='checkbox'; cb.value=c[0]; cb.checked=true;
        var t=document.createElement('div'); var b=document.createElement('b'); b.textContent=c[1];
        var d=document.createElement('span'); d.textContent=c[2]; t.appendChild(b); t.appendChild(d);
        row.appendChild(cb); row.appendChild(t); box.appendChild(row);
      });
    }
    if (step==='error'){ $('title').textContent='Can\u2019t connect'; $('sub').textContent=''; }
    if (step==='upgrade'){ $('title').textContent='Included with Pro and Max'; $('sub').textContent=''; $('upgrade-msg').textContent='Using QuickMind in Claude is part of QuickMind Pro and Max. Upgrade in the QuickMind app under Settings \u2192 Subscription, then connect again.'; }
    if (S.error) { err(S.error); S.error=null; }
  }
  function post(path, body){
    return fetch(path, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(Object.assign({ req: S.req }, body)), credentials:'omit' })
      .then(function(r){ return r.json().catch(function(){ return { error: 'Something went wrong. Try again.' }; }); });
  }
  function next(r){
    if (r.redirect) { location.replace(r.redirect); return; }
    if (r.error) { err(r.error); return; }
    err('');
    if (r.email) S.email = r.email;
    if (r.ticket) S.ticket = r.ticket;
    if (r.session) S.session = r.session;
    show(r.step);
  }
  function busy(btn, on){ if (btn) btn.disabled = on; }

  $('f-signin').addEventListener('submit', function(e){
    e.preventDefault(); var b=e.target.querySelector('button'); busy(b,true);
    post('/connector/authorize/password', { email: $('email').value, password: $('password').value })
      .then(next).finally(function(){ busy(b,false); });
  });
  $('b-google').addEventListener('click', function(){
    location.href = '/connector/authorize/google?req=' + encodeURIComponent(S.req);
  });
  $('f-mfa').addEventListener('submit', function(e){
    e.preventDefault(); var b=e.target.querySelector('button'); busy(b,true);
    post('/connector/authorize/mfa', { ticket: S.ticket, code: $('code').value })
      .then(next).finally(function(){ busy(b,false); });
  });
  function consent(approve){
    var cats=[].slice.call(document.querySelectorAll('#cats input:checked')).map(function(i){ return i.value; });
    if (approve && !cats.length) { err('Choose at least one thing to share, or Cancel.'); return; }
    busy($('b-allow'),true); busy($('b-deny'),true);
    post('/connector/authorize/consent', { session: S.session, approve: approve, categories: cats })
      .then(next).finally(function(){ busy($('b-allow'),false); busy($('b-deny'),false); });
  }
  $('b-allow').addEventListener('click', function(){ consent(true); });
  $('b-deny').addEventListener('click', function(){ consent(false); });
  $('b-cancel-upgrade').addEventListener('click', function(){ consent(false); });
  show(S.step || 'signin');
})();
</script>
</body></html>`;
}

/** A page for an authorize request too broken to send anywhere (bad client or
 *  redirect) — the one case the spec says must NOT redirect. */
function renderError({ nonce, message }) {
  return render({ nonce, state: { step: 'error', error: message } });
}

module.exports = { render, renderError, csp, safeJson };

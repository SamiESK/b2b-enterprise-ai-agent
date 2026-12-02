'use strict';

const BROWSERS = [
  [/^com\.apple\.(?:safari|webkit)/, 'Safari'],
  [/^com\.google\.chrome/, 'Google Chrome'],
  [/^com\.microsoft\.edgemac/, 'Microsoft Edge'],
  [/^com\.brave\.browser/, 'Brave Browser'],
  [/^company\.thebrowser\./, 'Arc'],
  [/^org\.chromium\./, 'Chromium'],
  [/^com\.vivaldi\./, 'Vivaldi'],
];

function browserFor(bundleId) {
  const id = String(bundleId || '').toLowerCase();
  const hit = BROWSERS.find(([re]) => re.test(id));
  return hit ? hit[1] : null;
}

function pageScript(cmd) {
  return cmd === 'play'
    ? "(function(){var n=0;document.querySelectorAll('[data-qm-paused]').forEach(function(m){m.removeAttribute('data-qm-paused');try{var p=m.play();if(p&&p.catch){p.catch(function(){})}}catch(e){}n++});return String(n)})()"
    : "(function(){var n=0;document.querySelectorAll('video,audio').forEach(function(m){if(!m.paused&&!m.ended){m.pause();m.setAttribute('data-qm-paused','1');n++}});return String(n)})()";
}

function buildAppleScript(browser, cmd) {
  if (!BROWSERS.some(([, name]) => name === browser)) throw new Error('unknown browser');
  const js = pageScript(cmd);
  const run = browser === 'Safari'
    ? `set r to do JavaScript "${js}" in t`
    : `set r to execute t javascript "${js}"`;
  return `try
  tell application "${browser}"
    set qmErr to ""
    set qmTotal to 0
    repeat with w in (every window)
      try
        repeat with t in (every tab of w)
          try
            if (URL of t) starts with "http" then
              try
                ${run}
                set qmTotal to qmTotal + (r as integer)
              on error jsErr
                set qmErr to jsErr
              end try
            end if
          end try
        end repeat
      end try
    end repeat
    if qmTotal > 0 then return "QMOK:" & qmTotal
    if qmErr is not "" then return "QMERR:" & qmErr
    return "QMOK:0"
  end tell
on error errMsg
  return "QMERR:" & errMsg
end try`;
}

const AUTOMATION_DENIED_RE = /-1743|not authori[sz]ed|not allowed to send/i;
const JS_AE_OFF_RE = /Apple Events|JavaScript through AppleScript is turned off/i;

function parseResult(out, err) {
  const text = String(out || '').trim();
  const m = text.match(/^QMOK:(\d+)/);
  if (m) {
    const count = Number(m[1]);
    return { kind: count > 0 ? 'done' : 'none', count };
  }
  const why = text.startsWith('QMERR:') ? text.slice(6) : String(err || text || 'no answer');
  if (AUTOMATION_DENIED_RE.test(why)) return { kind: 'not-allowed', count: 0, why };
  if (JS_AE_OFF_RE.test(why)) return { kind: 'no-js', count: 0, why };
  return { kind: 'error', count: 0, why };
}

function run(browser, cmd, { exec = require('child_process').execFile, timeoutMs = 5000 } = {}) {
  let script;
  try { script = buildAppleScript(browser, cmd); } catch (e) { return Promise.resolve({ kind: 'error', count: 0, why: e.message }); }
  return new Promise((resolve) => {
    exec('osascript', ['-e', script], { timeout: timeoutMs }, (e, stdout, stderr) => {
      resolve(parseResult(stdout, e ? (stderr || e.message) : ''));
    });
  });
}

module.exports = { browserFor, pageScript, buildAppleScript, parseResult, run };

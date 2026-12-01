'use strict';

/**
 * qm-native-host.js — the broker between Chrome and the QuickMind desktop app.
 *
 * Chrome launches this process when the QuickMind Connector extension opens
 * its native-messaging port (manifest: com.quickmind.connector). It speaks:
 *   - NATIVE MESSAGING on stdin/stdout with the extension:
 *     uint32 little-endian length prefix + UTF-8 JSON, both directions.
 *   - newline-delimited JSON over a local socket with the desktop app
 *     (unix socket on macOS/Linux, named pipe on Windows) — path is passed
 *     via argv[2]... actually baked in at registration time (argv[2]).
 *
 * Flow: desktop → socket {id,type:'get-active-tab-text'} → stdout → extension
 *       extension → stdin {id,ok,url,title,text} → socket → desktop.
 *
 * Runs under ELECTRON_RUN_AS_NODE (packaged) or plain node (dev) — builtin
 * modules only, no dependencies. Exits when either side goes away; Chrome
 * relaunches it on the extension's next reconnect.
 */

const net = require('net');

const SOCK = process.argv[2];
if (!SOCK) process.exit(1);

// ── Desktop side (local socket, JSON lines) ──────────────────────────────────
let desktop = null;
let sockBuf = '';
function connectDesktop() {
  desktop = net.connect(SOCK, () => { send({ type: 'host-hello', pid: process.pid }); });
  desktop.on('data', (d) => {
    sockBuf += d.toString('utf8');
    let nl;
    while ((nl = sockBuf.indexOf('\n')) !== -1) {
      const line = sockBuf.slice(0, nl); sockBuf = sockBuf.slice(nl + 1);
      if (!line.trim()) continue;
      try { toExtension(JSON.parse(line)); } catch (_) {}
    }
  });
  // Desktop gone (quit/restart) → exit; Chrome respawns us next reconnect.
  desktop.on('error', () => process.exit(0));
  desktop.on('close', () => process.exit(0));
}
function send(obj) {
  try { desktop.write(JSON.stringify(obj) + '\n'); } catch (_) {}
}

// ── Extension side (native messaging framing on stdio) ──────────────────────
function toExtension(obj) {
  const json = Buffer.from(JSON.stringify(obj), 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length, 0);
  process.stdout.write(Buffer.concat([len, json]));
}

let stdinBuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  stdinBuf = Buffer.concat([stdinBuf, chunk]);
  while (stdinBuf.length >= 4) {
    const len = stdinBuf.readUInt32LE(0);
    if (stdinBuf.length < 4 + len) break;
    const json = stdinBuf.slice(4, 4 + len).toString('utf8');
    stdinBuf = stdinBuf.slice(4 + len);
    try { send(JSON.parse(json)); } catch (_) {}
  }
});
// Extension port closed (service worker died / browser quit) → exit.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));

connectDesktop();

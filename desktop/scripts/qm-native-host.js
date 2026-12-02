'use strict';


const net = require('net');

const SOCK = process.argv[2];
if (!SOCK) process.exit(1);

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
  desktop.on('error', () => process.exit(0));
  desktop.on('close', () => process.exit(0));
}
function send(obj) {
  try { desktop.write(JSON.stringify(obj) + '\n'); } catch (_) {}
}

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
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));

connectDesktop();

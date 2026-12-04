import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'infra/host/stack/bin/daemon-json.sh');
const read = (p) => readFileSync(path.resolve(ROOT, p), 'utf8');

let dir;
let file;
const run = () => spawnSync('bash', [SCRIPT, file], { encoding: 'utf8' });
const json = () => JSON.parse(readFileSync(file, 'utf8'));
const RUNSC = { runtimes: { runsc: { path: '/usr/bin/runsc' } } };

beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'daemon-')); file = path.join(dir, 'daemon.json'); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Docker\'s daemon.json is merged, never replaced', () => {
  it('no file: it is written with live-restore, and Docker is told it changed', () => {
    expect(run().status).toBe(10);
    expect(json()).toEqual({ 'live-restore': true });
  });

  it('a file without runtimes keeps its other settings', () => {
    writeFileSync(file, JSON.stringify({ 'log-driver': 'local', 'live-restore': false }));
    expect(run().status).toBe(10);
    expect(json()).toEqual({ 'log-driver': 'local', 'live-restore': true });
  });

  it('the gVisor runtime that runsc install added is kept', () => {
    writeFileSync(file, JSON.stringify(RUNSC));
    expect(run().status).toBe(10);
    expect(json()).toEqual({ ...RUNSC, 'live-restore': true });
    expect(run().status).toBe(0);
    expect(json()).toEqual({ ...RUNSC, 'live-restore': true });
  });

  it('nothing is written, and Docker is not reloaded, when live-restore is already on', () => {
    writeFileSync(file, JSON.stringify({ ...RUNSC, 'live-restore': true }, null, 1));
    const before = readFileSync(file, 'utf8');
    expect(run().status).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(readdirSync(dir)).toEqual(['daemon.json']);
  });

  it('the old file is backed up once, before the first change', () => {
    writeFileSync(file, JSON.stringify(RUNSC));
    run();
    const backups = readdirSync(dir).filter((n) => n.startsWith('daemon.json.bak-'));
    expect(backups).toHaveLength(1);
    expect(JSON.parse(readFileSync(path.join(dir, backups[0]), 'utf8'))).toEqual(RUNSC);
  });

  it('a file that is not a JSON object is refused and left exactly as it is', () => {
    for (const bad of ['{bad', '[1,2]', '"x"']) {
      writeFileSync(file, bad);
      const r = run();
      expect(r.status, bad).toBe(1);
      expect(r.stderr).toMatch(/left as it is/);
      expect(readFileSync(file, 'utf8')).toBe(bad);
    }
    expect(existsSync(`${file}.bak-`)).toBe(false);
  });

  it('both install scripts use it and reload Docker only when it changed', () => {
    for (const p of ['infra/host/stack/bin/install.sh', 'infra/selfhost/stack/bin/install.sh']) {
      const s = read(p);
      expect(s, p).toContain('"$STACK/bin/daemon-json.sh" /etc/docker/daemon.json || daemon_rc=$?');
      expect(s, p).toMatch(/ {2}10\) systemctl reload docker 2>\/dev\/null \|\| systemctl restart docker ;;/);
      expect(s, p).not.toMatch(/> \/etc\/docker\/daemon\.json/);
    }
  });
});

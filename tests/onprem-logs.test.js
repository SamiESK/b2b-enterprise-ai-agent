import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, statSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.resolve(ROOT, p), 'utf8');
const LOGS = read('infra/onprem/stack/compose.logs.yaml');
const ONPREM = read('infra/onprem/stack/compose.onprem.yaml');
const CADDY = read('infra/onprem/stack/Caddyfile');
const LOKI = read('infra/onprem/stack/central-logs/loki.yaml');
const ALLOY = read('infra/onprem/stack/central-logs/config.alloy');
const DATASOURCES = read('infra/onprem/stack/central-logs/grafana-datasources.yaml');
const QM = read('infra/onprem/qm-onprem');
const CONF = read('infra/onprem/scripts/onprem.conf.example');
const CI = read('.github/workflows/ci.yml');

function block(text, name) {
  const a = text.indexOf(`\n  ${name}:\n`);
  if (a < 0) throw new Error(`no ${name} service`);
  const rest = text.slice(a + 1);
  const m = /\n {2}[a-z]+:\n|\n[a-z]+:\n/.exec(rest.slice(1));
  return m ? rest.slice(0, m.index + 1) : rest;
}

function fn(name) {
  const a = QM.indexOf(`\n${name}() {\n`);
  if (a < 0) throw new Error(`no ${name} in qm-onprem`);
  return QM.slice(a + 1, QM.indexOf('\n}\n', a + 1) + 3);
}

function bash(script, env = {}) {
  const r = spawnSync('bash', ['-c', `set -euo pipefail\n${script}`], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const SERVICES = ['loki', 'alloy', 'grafana'];

describe('the central logs layer (compose.logs.yaml)', () => {
  it('has the log store, the collector and the search screen, each pinned by version and digest', () => {
    for (const s of SERVICES) {
      expect(block(LOGS, s)).toMatch(new RegExp(`^ {4}image: grafana/${s}:v?\\d+\\.\\d+\\.\\d+@sha256:[0-9a-f]{64}$`, 'm'));
    }
  });

  it('is off unless asked for: every service is in the logs profile', () => {
    for (const s of SERVICES) expect(block(LOGS, s)).toMatch(/^ {4}profiles: \[logs\]$/m);
  });

  it('each service has memory, CPU and process limits, a read-only file system and no capabilities', () => {
    for (const s of SERVICES) {
      const b = block(LOGS, s);
      const mem = /^ {4}mem_limit: (\d+[mg])$/m.exec(b);
      expect(mem, s).not.toBeNull();
      expect(b).toMatch(new RegExp(`^ {4}memswap_limit: ${mem[1]}$`, 'm'));
      expect(b).toMatch(/^ {4}cpus: [\d.]+$/m);
      expect(b).toMatch(/^ {4}pids_limit: \d+$/m);
      expect(b).toMatch(/^ {4}read_only: true$/m);
      expect(b).toMatch(/^ {4}cap_drop: \[ALL\]$/m);
      expect(b).not.toMatch(/cap_add|privileged/);
      expect(b).toMatch(/^ {4}security_opt: \["no-new-privileges:true"\]$/m);
      expect(b).toMatch(/^ {4}logging: \*logging$/m);
      expect(b).toMatch(/^ {4}user: "\d+:\d+"$/m);
    }
  });

  it('only the search screen publishes a port, bound to the server itself like Dozzle', () => {
    expect(block(LOGS, 'grafana')).toMatch(/^ {4}ports:\n {6}- "127\.0\.0\.1:3000:3000"\n {4}[a-z]/m);
    expect(block(LOGS, 'loki')).not.toMatch(/ports:/);
    expect(block(LOGS, 'alloy')).not.toMatch(/ports:/);
    expect(LOGS).not.toMatch(/"0\.0\.0\.0:|- "\d+:\d+"/);
    expect(ALLOY).not.toMatch(/0\.0\.0\.0/);
    expect(block(LOGS, 'alloy')).toMatch(/--server\.http\.listen-addr=127\.0\.0\.1:12345/);
  });

  it('only the collector reads Docker, read-only, as its own user in the socket\'s group', () => {
    const alloy = block(LOGS, 'alloy');
    expect(alloy).toMatch(/^ {6}- \/var\/run\/docker\.sock:\/var\/run\/docker\.sock:ro$/m);
    expect(alloy).toMatch(/^ {4}user: "473:473"$/m);
    expect(alloy).toMatch(/^ {4}group_add: \["\$\{DOCKER_SOCK_GID:-0\}"\]$/m);
    expect(block(LOGS, 'loki')).not.toMatch(/docker\.sock/);
    expect(block(LOGS, 'grafana')).not.toMatch(/docker\.sock/);
  });

  it('the search screen needs a login: no anonymous access, no sign-up, no outside calls, password from the server\'s settings', () => {
    const g = block(LOGS, 'grafana');
    for (const line of [
      'GF_AUTH_ANONYMOUS_ENABLED: "false"',
      'GF_AUTH_BASIC_ENABLED: "false"',
      'GF_USERS_ALLOW_SIGN_UP: "false"',
      'GF_USERS_ALLOW_ORG_CREATE: "false"',
      'GF_ANALYTICS_REPORTING_ENABLED: "false"',
      'GF_ANALYTICS_CHECK_FOR_UPDATES: "false"',
      'GF_ANALYTICS_CHECK_FOR_PLUGIN_UPDATES: "false"',
      'GF_PLUGINS_PREINSTALL_DISABLED: "true"',
      'GF_NEWS_NEWS_FEED_ENABLED: "false"',
      'GF_SNAPSHOTS_ENABLED: "false"',
      'GF_SECURITY_DISABLE_GRAVATAR: "true"',
    ]) expect(g).toContain(line);
    expect(g).toMatch(/env_file:\n {6}- path: \/data\/quickmind\/env\/grafana\.env\n {8}required: false/);
    expect(LOGS).not.toMatch(/ADMIN_PASSWORD/);
    expect(g).toMatch(/- \.\/central-logs\/grafana-datasources\.yaml:\/etc\/grafana\/provisioning\/datasources\/loki\.yaml:ro/);
  });

  it('the store sits on its own internal network: only the collector and the search screen reach it', () => {
    expect(block(LOGS, 'loki')).toMatch(/^ {4}networks: \[central-logs\]$/m);
    expect(block(LOGS, 'alloy')).toMatch(/^ {4}networks: \[central-logs\]$/m);
    expect(block(LOGS, 'grafana')).toMatch(/^ {4}networks: \[central-logs, central-logs-screen\]$/m);
    const nets = LOGS.slice(LOGS.indexOf('\nnetworks:\n'));
    expect(nets).toMatch(/^ {2}central-logs:\n {4}internal: true$/m);
    expect(nets).toMatch(/^ {2}central-logs-screen: \{\}$/m);
    expect(LOGS).not.toMatch(/default/);
    for (const p of ['infra/onprem/stack/compose.onprem.yaml', 'infra/selfhost/stack/compose.selfhost.yaml', 'infra/host/stack/compose.yaml']) {
      expect(read(p)).not.toMatch(/central-logs/);
    }
  });

  it('keeps its data under /data/quickmind like the rest of the stack', () => {
    expect(block(LOGS, 'loki')).toMatch(/- \/data\/quickmind\/loki:\/loki$/m);
    expect(block(LOGS, 'alloy')).toMatch(/- \/data\/quickmind\/alloy:\/var\/lib\/alloy\/data$/m);
    expect(block(LOGS, 'grafana')).toMatch(/- \/data\/quickmind\/grafana:\/var\/lib\/grafana$/m);
  });
});

describe('the log store settings (loki.yaml)', () => {
  it('keeps 30 days and deletes older lines', () => {
    expect(LOKI).toMatch(/^ {2}retention_period: 720h$/m);
    expect(LOKI).toMatch(/^ {2}retention_enabled: true$/m);
    expect(LOKI).toMatch(/^ {2}delete_request_store: filesystem$/m);
  });

  it('allows deletes, which the disk ceiling uses', () => {
    expect(LOKI).toMatch(/^ {2}deletion_mode: filter-and-delete$/m);
  });

  it('limits how fast lines come in, sends no usage reports, and stores on the local disk', () => {
    expect(LOKI).toMatch(/^ {2}ingestion_rate_mb: \d+$/m);
    expect(LOKI).toMatch(/^analytics:\n {2}reporting_enabled: false$/m);
    expect(LOKI).toMatch(/object_store: filesystem/);
    expect(LOKI).toMatch(/schema: v13/);
  });
});

describe('the collector (config.alloy)', () => {
  it('reads every container through Docker and labels it by its compose service', () => {
    expect(ALLOY).toMatch(/discovery\.docker "containers"/);
    expect(ALLOY).toMatch(/loki\.source\.docker "containers"/);
    expect(ALLOY).toMatch(/source_labels = \["__meta_docker_container_label_com_docker_compose_service"\]\n\t\ttarget_label {2}= "service"/);
    expect(ALLOY).not.toMatch(/filter \{/);
  });

  it('marks the proxy\'s access lines and keeps their status and method', () => {
    expect(ALLOY).toMatch(/selector = "\{service=\\"caddy\\"\} \|~/);
    expect(ALLOY).toMatch(/http\\\\\\\\\.log\\\\\\\\\.access/);
    expect(ALLOY).toMatch(/kind = "access"/);
    expect(ALLOY).toMatch(/stage\.structured_metadata/);
  });

  function alloyReplace(where) {
    const at = ALLOY.indexOf(where);
    const m = /expression = "((?:\\.|[^"\\])*)"\n\t+replace {4}= "([^"]*)"/.exec(ALLOY.slice(at));
    return { re: new RegExp(JSON.parse(`"${m[1]}"`), 'g'), to: m[2] };
  }
  function redact(service, line) {
    const quotes = alloyReplace('selector = "{service=~\\"api|postgres\\"}"');
    const emails = alloyReplace('\n\tstage.replace {');
    let out = /^(api|postgres)$/.test(service) ? line.replace(quotes.re, `"${quotes.to}"`) : line;
    out = out.replace(emails.re, emails.to);
    return out;
  }

  it('removes quoted text from the API\'s and the database\'s lines, and email addresses from every line, before the store', () => {
    expect(ALLOY.indexOf('stage.replace')).toBeGreaterThan(ALLOY.indexOf('stage.json'));
    expect(ALLOY.indexOf('stage.replace')).toBeLessThan(ALLOY.indexOf('forward_to = [loki.write.store.receiver]'));
    expect(redact('api', 'Command: "plan the offsite", screen context: 0 chars')).toBe('Command: "<removed>", screen context: 0 chars');
    expect(redact('api', 'Bad request: Unexpected token, "{oops" is not valid JSON')).toBe('Bad request: Unexpected token, "<removed>" is not valid JSON');
    expect(redact('postgres', 'invalid input syntax for type uuid: "my project"')).toBe('invalid input syntax for type uuid: "<removed>"');
    expect(redact('api', 'send to someone.person@example.com failed')).toBe('send to <email> failed');
    expect(redact('gotrue', '{"actor_username":"a.b+c@mail.example.org"}')).toBe('{"actor_username":"<email>"}');
    expect(redact('dozzle', 'msg="kept as it is"')).toBe('msg="kept as it is"');
    expect(redact('api', 'GET /health -> 200 in 3 ms')).toBe('GET /health -> 200 in 3 ms');
  });

  it('writes to the store on the stack\'s own network only', () => {
    expect(ALLOY).toMatch(/url = "http:\/\/loki:3100\/loki\/api\/v1\/push"/);
    expect(ALLOY.match(/url = /g)).toHaveLength(1);
  });

  it('the search screen has the store as its data source, not editable', () => {
    expect(DATASOURCES).toMatch(/type: loki/);
    expect(DATASOURCES).toMatch(/url: http:\/\/loki:3100/);
    expect(DATASOURCES).toMatch(/editable: false/);
  });
});

describe('the proxy access log (Caddyfile)', () => {
  it('is written only when the layer is on: discarded by default', () => {
    expect(CADDY).toMatch(/^\t\toutput \{\$CADDY_ACCESS_LOG:discard\}$/m);
    expect(block(ONPREM, 'caddy')).toMatch(/CADDY_ACCESS_LOG: \$\{CADDY_ACCESS_LOG:-discard\}/);
  });

  it('keeps no headers (Authorization, cookies) and no query string (tokens)', () => {
    expect(CADDY).toMatch(/^\t\t\t\trequest>headers delete$/m);
    expect(CADDY).toMatch(/^\t\t\t\tresp_headers delete$/m);
    expect(CADDY).toMatch(/^\t\t\t\trequest>uri regexp \\\?\.\*\$ \?redacted$/m);
  });

  it('logs the :443 site, where the apps connect', () => {
    const site = CADDY.slice(CADDY.indexOf(':443 {'), CADDY.indexOf(':80 {'));
    expect(site).toMatch(/\tlog \{/);
  });
});

describe('other servers are not changed', () => {
  it('the self-host and host stacks do not include the layer', () => {
    for (const p of ['infra/selfhost/stack/compose.selfhost.yaml', 'infra/host/stack/compose.yaml', 'infra/selfhost/stack/bin/common.sh', 'infra/selfhost/stack/bin/deploy.sh']) {
      expect(read(p)).not.toMatch(/compose\.logs|loki|alloy|grafana/i);
    }
  });

  it('an on-prem server has it off until the operator turns it on', () => {
    expect(CONF).toMatch(/^CENTRAL_LOGS=off$/m);
    expect(CONF).toMatch(/^LOGS_MAX_GB=\d+$/m);
    expect(QM).toMatch(/^CENTRAL_LOGS="\$\{CENTRAL_LOGS:-off\}"$/m);
  });
});

describe('qm-onprem central-logs', () => {
  let box;
  beforeEach(() => { box = mkdtempSync(path.join(os.tmpdir(), 'logs-')); });
  afterEach(() => rmSync(box, { recursive: true, force: true }));

  it('every compose call includes the layer and its settings file', () => {
    expect(QM).toMatch(/-f "\$STACK\/compose\.onprem\.yaml" -f "\$STACK\/compose\.logs\.yaml"/);
    expect(QM).toMatch(/--env-file "\$DATA\/logs\.env" --env-file "\$DATA\/compose\.env"/);
    expect(fn('load_stack')).toMatch(/write_logs_env\n/);
  });

  it('write_logs_env turns the proxy access log on only with the layer, and passes the Docker socket\'s group', () => {
    const sock = path.join(box, 'sock');
    writeFileSync(sock, '');
    const gid = String(statSync(sock).gid);
    const run = (v) => bash(`die() { echo "die: $*" >&2; exit 1; }\n${fn('write_logs_env')}\nwrite_logs_env\ncat "$DATA/logs.env"`, { CENTRAL_LOGS: v, DATA: box, DOCKER_SOCK: sock });
    const off = run('off');
    expect(off.out).toBe(`CADDY_ACCESS_LOG=discard\nDOCKER_SOCK_GID=${gid}\n`);
    expect(run('on').out).toBe(`CADDY_ACCESS_LOG=stdout\nDOCKER_SOCK_GID=${gid}\n`);
    expect(statSync(path.join(box, 'logs.env')).mode & 0o777).toBe(0o600);
    const bad = run('yes');
    expect(bad.status).not.toBe(0);
    expect(bad.err).toMatch(/CENTRAL_LOGS is on or off/);
  });

  it('the search screen\'s password is made once, kept in the server\'s settings, and never printed', () => {
    const etc = path.join(box, 'etc');
    const data = path.join(box, 'data');
    const script = [
      'log() { echo "$*"; }',
      `setting() { local line; line="$(grep -m1 "^$2=" "$1" 2>/dev/null || true)"; line="\${line#*=}"; line="\${line%\\'}"; line="\${line#\\'}"; printf '%s' "$line"; }`,
      fn('logs_secret'),
      'logs_secret',
    ].join('\n');
    const env = { ETC: etc, DATA: data, GENERATED: path.join(etc, 'generated.env') };
    const first = bash(script, env);
    expect(first.status, first.err).toBe(0);
    const gen = readFileSync(path.join(etc, 'generated.env'), 'utf8');
    const pw = /^GRAFANA_ADMIN_PASSWORD='([0-9a-f]{48})'$/m.exec(gen)[1];
    expect(first.out + first.err).not.toContain(pw);
    expect(first.out).toMatch(/generated GRAFANA_ADMIN_PASSWORD/);
    expect(readFileSync(path.join(data, 'env/grafana.env'), 'utf8')).toBe(`GF_SECURITY_ADMIN_PASSWORD='${pw}'\n`);
    expect(statSync(path.join(data, 'env/grafana.env')).mode & 0o777).toBe(0o600);
    expect(statSync(path.join(etc, 'generated.env')).mode & 0o777).toBe(0o600);
    const second = bash(script, env);
    expect(second.out).toBe('');
    expect(readFileSync(path.join(etc, 'generated.env'), 'utf8')).toBe(gen);
    expect(fn('grafana_login_ok')).toMatch(/printf '\{"user":"admin","password":"%s"\}'/);
    expect(fn('grafana_login_ok')).toMatch(/--data @-/);
    expect(fn('start_central_logs')).toMatch(/reset-admin-password --password-from-stdin/);
    expect(fn('start_central_logs')).toMatch(/password: sudo grep GRAFANA_ADMIN_PASSWORD \$\{GENERATED\}/);
  });

  it('logs_cutoff keeps the share of the stored days that fits under 80% of the ceiling, at least one day', () => {
    const cut = (used, cap, oldest, now) => Number(bash(`${fn('logs_cutoff')}\nlogs_cutoff ${used} ${cap} ${oldest} ${now}`).out);
    const GB = 1073741824;
    const now = 1800000000;
    const day = 86400;
    const twenty = cut(2 * GB, GB, now - 20 * day, now);
    expect(Math.abs((now - twenty) - 8 * day)).toBeLessThan(day / 100);
    const five = cut(11 * GB, 10 * GB, now - 30 * day, now);
    expect(Math.round((now - five) / day)).toBe(22);
    expect(cut(100 * GB, GB, now - 30 * day, now)).toBe(now - day);
    expect(cut(5000 * GB, 9999 * GB, now - 31 * day, now)).toBeGreaterThan(0);
  });

  function guard(env, lokiReplies) {
    const calls = path.join(box, 'calls');
    const script = [
      'log() { echo "$*"; }',
      'die() { echo "die: $*" >&2; exit 1; }',
      `du() { printf '%s\\t%s\\n' "$USED" "$2"; }`,
      'date() { if [ "${1:-}" = +%s ]; then echo 1800000000; else command date "$@"; fi; }',
      `loki_api() { echo "$1 $2" >> "${calls}"; case "$1 $2" in ${lokiReplies} esac; }`,
      fn('logs_cutoff'),
      fn('logs_guard'),
      'logs_guard',
    ].join('\n');
    const r = bash(script, { CENTRAL_LOGS: 'on', LOGS_MAX_GB: '10', DATA: box, ...env });
    return { ...r, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [] };
  }
  const OLDEST = `'GET /loki/api/v1/query_range'*) echo '{"data":{"result":[{"values":[["${1800000000 - 30 * 86400}000000000","a"]]},{"values":[["1799999000000000000","b"]]}]}}' ;;`;

  it('logs_guard does nothing under the ceiling or when the layer is off', () => {
    expect(guard({ USED: String(5 * 1073741824) }, '').calls).toEqual([]);
    expect(guard({ USED: String(50 * 1073741824), CENTRAL_LOGS: 'off' }, '').calls).toEqual([]);
  });

  it('logs_guard above the ceiling asks the store to delete its oldest lines', () => {
    const r = guard({ USED: String(20 * 1073741824) }, `'GET /loki/api/v1/delete') echo '[]' ;; ${OLDEST} *) : ;;`);
    expect(r.status, r.err).toBe(0);
    const post = r.calls.find((c) => c.startsWith('POST '));
    expect(post).toMatch(/^POST \/loki\/api\/v1\/delete\?query=%7Bservice%3D~%22\.%2B%22%7D&start=\d+&end=(\d+)$/);
    const end = Number(/end=(\d+)$/.exec(post)[1]);
    expect(Math.round((1800000000 - end) / 86400)).toBe(12);
    expect(r.out).toMatch(/lines before .* UTC are being deleted/);
  });

  it('logs_guard waits while an earlier delete is still being processed', () => {
    const r = guard({ USED: String(20 * 1073741824) }, `'GET /loki/api/v1/delete') echo '[{"status":"received"}]' ;; ${OLDEST} *) : ;;`);
    expect(r.calls.some((c) => c.startsWith('POST '))).toBe(false);
    expect(r.out).toMatch(/still being processed/);
  });

  it('logs_guard refuses a ceiling that is not a whole number of GB', () => {
    for (const v of ['0', '1.5', 'ten', '-3']) {
      const r = guard({ USED: '1', LOGS_MAX_GB: v }, '');
      expect(r.status).not.toBe(0);
      expect(r.err).toMatch(/LOGS_MAX_GB/);
    }
  });

  it('the hourly ceiling check is installed with the layer and removed with it', () => {
    const units = path.join(box, 'units');
    const stack = path.join(box, 'stack');
    mkdirSync(units);
    mkdirSync(path.join(stack, 'systemd'), { recursive: true });
    for (const u of ['qm-logs-guard.service', 'qm-logs-guard.timer']) writeFileSync(path.join(stack, 'systemd', u), read(`infra/onprem/stack/systemd/${u}`));
    const sys = path.join(box, 'systemctl.log');
    const run = (arg) => bash(`systemctl() { echo "$*" >> "${sys}"; }\n${fn('logs_timer')}\nlogs_timer ${arg}`, { UNITS: units, STACK: stack });
    expect(run('on').status).toBe(0);
    expect(existsSync(path.join(units, 'qm-logs-guard.timer'))).toBe(true);
    expect(readFileSync(sys, 'utf8')).toMatch(/enable --now qm-logs-guard\.timer/);
    expect(run('off').status).toBe(0);
    expect(existsSync(path.join(units, 'qm-logs-guard.timer'))).toBe(false);
    expect(existsSync(path.join(units, 'qm-logs-guard.service'))).toBe(false);
    expect(readFileSync(sys, 'utf8')).toMatch(/disable --now qm-logs-guard\.timer/);
    expect(read('infra/onprem/stack/systemd/qm-logs-guard.service')).toMatch(/^ExecStart=\/usr\/local\/bin\/qm-onprem central-logs guard$/m);
    expect(read('infra/onprem/stack/systemd/qm-logs-guard.timer')).toMatch(/^OnUnitActiveSec=1h$/m);
  });

  it('on and off are saved in onprem.conf; install and update start the layer again when it is on, without failing the install', () => {
    const c = fn('cmd_central_logs');
    expect(c).toMatch(/set_conf CENTRAL_LOGS "\$1"/);
    expect(c).toMatch(/take_lock/);
    expect(fn('cmd_install')).toMatch(/start_sandbox\n {2}logs_follow_conf\n\}/);
    expect(fn('cmd_update')).toMatch(/start_sandbox\n {2}logs_follow_conf\n/);
    expect(fn('logs_follow_conf')).toMatch(/\[ "\$CENTRAL_LOGS" = on \] \|\| return 0/);
    expect(fn('logs_follow_conf')).toMatch(/\( start_central_logs \) \|\| log "WARNING:/);
    expect(QM).toMatch(/^ {2}central-logs\) shift; cmd_central_logs "\$@" ;;$/m);
    expect(fn('cmd_status')).toMatch(/echo "== central logs =="\n {2}logs_status/);
  });

  it('start and stop handle the three services and the proxy, and keep the stored logs on off', () => {
    const start = fn('start_central_logs');
    expect(start).toMatch(/dc up -d --quiet-pull loki alloy grafana\n {2}dc up -d caddy\n {2}logs_timer on/);
    expect(start).toMatch(/chown 10001:10001 "\$DATA\/loki"/);
    expect(start).toMatch(/chown 472:0 "\$DATA\/grafana"/);
    expect(start).toMatch(/chown 473:473 "\$DATA\/alloy"/);
    const stop = fn('stop_central_logs');
    expect(stop).toMatch(/dc rm -sf loki alloy grafana/);
    expect(stop).toMatch(/dc up -d caddy/);
    expect(stop).toMatch(/logs_timer off/);
    expect(stop).not.toMatch(/rm -rf/);
    expect(stop).toMatch(/no longer trimmed after 30 days; to delete them: sudo qm-onprem central-logs purge --yes/);
  });

  function purge(conf, arg) {
    const data = path.join(box, 'data');
    for (const d of ['loki/chunks', 'alloy', 'grafana', 'env', 'postgres']) mkdirSync(path.join(data, d), { recursive: true });
    writeFileSync(path.join(data, 'env/grafana.env'), 'x');
    writeFileSync(path.join(data, 'env/api.env'), 'x');
    const calls = path.join(box, 'dc');
    const r = bash([
      'log() { echo "$*"; }',
      'die() { echo "die: $*" >&2; exit 1; }',
      `dc() { echo "$*" >> "${calls}"; }`,
      fn('logs_purge'),
      `logs_purge ${arg}`,
    ].join('\n'), { CENTRAL_LOGS: conf, DATA: data });
    return { ...r, data, calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '' };
  }

  it('purge deletes the stored logs only when the layer is off and --yes is given', () => {
    const on = purge('on', '--yes');
    expect(on.status).not.toBe(0);
    expect(on.err).toMatch(/turn them off first/);
    expect(existsSync(path.join(on.data, 'loki/chunks'))).toBe(true);
    const ask = purge('off', '');
    expect(ask.status).not.toBe(0);
    expect(ask.err).toMatch(/--yes/);
    expect(existsSync(path.join(ask.data, 'loki/chunks'))).toBe(true);
    const done = purge('off', '--yes');
    expect(done.status, done.err).toBe(0);
    for (const d of ['loki', 'alloy', 'grafana', 'env/grafana.env']) expect(existsSync(path.join(done.data, d)), d).toBe(false);
    for (const d of ['postgres', 'env/api.env']) expect(existsSync(path.join(done.data, d)), d).toBe(true);
    expect(done.calls).toMatch(/rm -sf loki alloy grafana/);
    expect(QM).toMatch(/^ {4}purge\) shift; load_stack; take_lock; logs_purge "\$@" ;;$/m);
  });
});

describe('CI checks the stack files', () => {
  it('validates every layer with docker compose, the store and collector settings with their own tools, and the script with bash and shellcheck', () => {
    expect(CI).toMatch(/docker compose -p qmcheck/);
    expect(CI).toMatch(/-f infra\/onprem\/stack\/compose\.logs\.yaml/);
    expect(CI).toMatch(/-verify-config/);
    expect(CI).toMatch(/"\$\(image alloy\)" \\\n +validate \/etc\/alloy\/config\.alloy/);
    expect(CI).toMatch(/fmt \/etc\/alloy\/config\.alloy \| diff - infra\/onprem\/stack\/central-logs\/config\.alloy/);
    expect(CI).toMatch(/bash -n infra\/onprem\/qm-onprem/);
    expect(CI).toMatch(/shellcheck/);
    expect(CI).toMatch(/run: tests\/onprem-logs-redaction\.sh/);
  });
});

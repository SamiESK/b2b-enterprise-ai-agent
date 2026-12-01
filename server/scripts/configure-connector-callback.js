'use strict';

// Operator utility: preview or append one exact callback to one API SSM setting.
// No application imports, client registration, host commands, or service restart.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createInterface } = require('node:readline/promises');

class OperatorError extends Error {}

function requireValue(condition, message) {
  if (!condition) throw new OperatorError(message);
}

function parseArgs(args) {
  const options = { region: 'us-east-1', apply: false };
  const names = {
    '--environment': 'environment', '--account-id': 'accountId', '--region': 'region',
    '--callback-file': 'callbackFile', '--backup-file': 'backupFile',
  };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const name = args[i];
    requireValue(!seen.has(name), 'Duplicate option. Use --help for usage.');
    seen.add(name);
    if (name === '--apply') { options.apply = true; continue; }
    requireValue(names[name] && args[i + 1] && !args[i + 1].startsWith('--'), 'Invalid option or missing value. Use --help for usage.');
    options[names[name]] = args[++i];
  }
  requireValue(['staging', 'production'].includes(options.environment), 'Specify --environment staging or production.');
  requireValue(/^\d{12}$/.test(options.accountId || ''), 'Specify the expected 12-digit --account-id.');
  requireValue(/^[a-z]{2}(?:-[a-z]+)+-\d$/.test(options.region), 'Invalid AWS region.');
  requireValue(!options.apply || options.backupFile, '--apply requires --backup-file outside this checkout.');
  return options;
}

function validateCallback(value) {
  requireValue(typeof value === 'string', 'Enter one complete HTTPS callback URL.');
  const callback = value.trim();
  requireValue(callback.length > 0 && callback.length <= 500 && callback.startsWith('https://')
    && !/[\s\u0000-\u001f\u007f\\,*']/.test(callback), 'Callback must be one exact HTTPS URL, without whitespace, wildcards or list separators.');
  let parsed;
  try { parsed = new URL(callback); } catch { throw new OperatorError('Callback is not a valid HTTPS URL.'); }
  requireValue(parsed.protocol === 'https:' && parsed.hostname && !parsed.username && !parsed.password
    && !parsed.hash && !callback.includes('#'), 'Callback must have an HTTPS host and no credentials or fragment.');
  return callback; // Exact string; do not normalize a client's port/path/query.
}

function appendCallback(current, callback) {
  requireValue(typeof current === 'string' && !/[\r\n'\u0000]/.test(current), 'Existing setting cannot be safely preserved; request operator review.');
  const entries = current.split(',').map((entry) => entry.trim()).filter(Boolean);
  if (entries.includes(callback)) return { changed: false, value: current, count: entries.length };
  const value = current ? `${current},${callback}` : callback;
  requireValue(Buffer.byteLength(value) <= 4096, 'Result exceeds the conservative 4096-byte parameter limit.');
  return { changed: true, value, count: entries.length };
}

function parameter(request, name) {
  const result = request(['ssm', 'get-parameter', '--name', name, '--with-decryption'], { allowMissing: true });
  if (result === null) return null;
  const p = result.Parameter;
  requireValue(p && p.Name === name && ['String', 'SecureString', 'StringList'].includes(p.Type)
    && typeof p.Value === 'string' && Number.isSafeInteger(p.Version), 'Unexpected parameter response; no change made.');
  return { Name: p.Name, Type: p.Type, Value: p.Value, Version: p.Version };
}

function configure(options, callbackInput, io) {
  const callback = validateCallback(callbackInput);
  const identity = io.request(['sts', 'get-caller-identity']);
  requireValue(identity.Account === options.accountId, 'AWS account does not match --account-id; no change made.');
  const name = `/quickmind/${options.environment}/api/CONNECTOR_EXTRA_REDIRECTS`;
  const before = parameter(io.request, name);
  const plan = appendCallback(before ? before.Value : '', callback);
  const summary = { parameter: name, account: options.accountId, region: options.region,
    existingEntries: plan.count, action: plan.changed ? 'append-one-callback' : 'already-present', applied: false };
  if (!plan.changed || !options.apply) return summary;

  let metadata = null;
  if (before) {
    const result = io.request(['ssm', 'describe-parameters', '--parameter-filters', `Key=Name,Option=Equals,Values=${name}`]);
    metadata = result.Parameters && result.Parameters.find((p) => p.Name === name);
    requireValue(metadata && metadata.Version === before.Version && metadata.Type === before.Type
      && ['Standard', 'Advanced'].includes(metadata.Tier), 'Parameter metadata changed or is unavailable; no change made.');
    requireValue(before.Type !== 'SecureString' || metadata.KeyId, 'Cannot preserve the SecureString key; no change made.');
  }
  io.saveBackup(options.backupFile, { parameter: name, account: options.accountId, region: options.region,
    existed: before !== null, before, metadata, capturedAt: new Date().toISOString() });
  // SSM has no compare-and-swap write. Detect changes so far; operators must also
  // serialize updates to this parameter during the final read/write interval.
  const current = parameter(io.request, name);
  requireValue(JSON.stringify(current) === JSON.stringify(before), 'Parameter changed after preview; backup kept, no write attempted.');
  const payload = { Name: name, Type: before ? before.Type : 'String', Value: plan.value, Overwrite: before !== null };
  if (metadata) {
    payload.Tier = metadata.Tier;
    if (metadata.KeyId) payload.KeyId = metadata.KeyId;
  }
  let written;
  try {
    written = io.request(['ssm', 'put-parameter', '--cli-input-json', 'file:///dev/stdin'], { input: JSON.stringify(payload) });
  } catch {
    throw new OperatorError('AWS write result is uncertain. Keep the backup and inspect this parameter before retrying.');
  }
  let after;
  try { after = parameter(io.request, name); }
  catch { throw new OperatorError('AWS accepted a write, but verification failed. Keep the backup and inspect this parameter before retrying.'); }
  requireValue(after && after.Value === plan.value && after.Type === payload.Type && after.Version === written.Version,
    'Post-write verification differs or is unavailable. Keep the backup and reconcile before retrying.');
  return { ...summary, applied: true, version: after.Version };
}

function awsRequest(region, args, { input, allowMissing = false } = {}) {
  const result = spawnSync('aws', ['--region', region, '--output', 'json', '--no-cli-pager',
    '--cli-connect-timeout', '10', '--cli-read-timeout', '20', ...args], {
    encoding: 'utf8', input, timeout: 40000, maxBuffer: 1024 * 1024,
    env: { ...process.env, AWS_PAGER: '', AWS_CLI_AUTO_PROMPT: 'off' },
  });
  requireValue(!result.error, 'AWS CLI failed to start or timed out. Check the installed CLI and selected profile.');
  if (result.status !== 0) {
    if (allowMissing && /\(ParameterNotFound\)/.test(result.stderr || '')) return null;
    throw new OperatorError('AWS request failed. Check permissions/connectivity; raw output is suppressed to protect configuration values.');
  }
  try { return JSON.parse(result.stdout); } catch { throw new OperatorError('AWS returned an unreadable response.'); }
}

function saveBackup(filename, value) {
  requireValue(path.isAbsolute(filename), 'Backup path must be absolute.');
  const parent = fs.realpathSync(path.dirname(filename));
  const repo = fs.realpathSync(path.resolve(__dirname, '../..'));
  const relative = path.relative(repo, parent);
  requireValue(relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative), 'Keep callback backups outside the checkout.');
  const info = fs.statSync(parent);
  requireValue(typeof process.getuid === 'function' && info.uid === process.getuid() && (info.mode & 0o077) === 0,
    'Backup parent must be an existing private directory owned by this operator (mode 0700).');
  const fd = fs.openSync(path.join(parent, path.basename(filename)), 'wx', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
}

function readCallbackFile(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const info = fs.fstatSync(fd);
    requireValue(info.isFile() && info.size <= 4096, 'Callback input must be a bounded regular file.');
    const bytes = Buffer.alloc(4097);
    const size = fs.readSync(fd, bytes, 0, bytes.length, 0);
    requireValue(size <= 4096, 'Callback input file is too large.');
    return bytes.subarray(0, size).toString('utf8');
  } finally { fs.closeSync(fd); }
}

const HELP = `Preview by default; writes only with --apply. Requires Node 22+, AWS CLI and a POSIX operator workstation.
Usage: node server/scripts/configure-connector-callback.js --environment staging|production --account-id EXPECTED_ACCOUNT [--region us-east-1] [--callback-file PRIVATE_FILE] [--apply --backup-file ABSOLUTE_PRIVATE_PATH]
Without --callback-file, enter the exact HTTPS callback at the prompt (not in command-line history).
The selected AWS profile is inherited. Callback values are not printed. No service is restarted.`;

async function main(args = process.argv.slice(2)) {
  if (args.length === 1 && args[0] === '--help') { console.log(HELP); return; }
  const options = parseArgs(args);
  let input;
  if (options.callbackFile) {
    input = readCallbackFile(options.callbackFile);
  } else {
    requireValue(process.stdin.isTTY, 'Use --callback-file for non-interactive input.');
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try { input = await prompt.question('Exact HTTPS callback (kept out of command-line history): '); }
    finally { prompt.close(); }
  }
  const result = configure(options, input, {
    request: (args, settings) => awsRequest(options.region, args, settings), saveBackup,
  });
  console.log(JSON.stringify(result, null, 2));
  console.log(result.applied ? 'Parameter verified. The running API has not changed; perform the separately authorized API recreation.'
    : 'No parameter was changed. Use --apply with a private backup path if the preview is approved.');
}

if (require.main === module) main().catch((error) => {
  console.error(error instanceof OperatorError ? error.message : 'Operation failed; configuration values are suppressed. Preserve any backup and reconcile state before retrying.');
  process.exitCode = 1;
});

module.exports = { parseArgs, validateCallback, appendCallback, configure, saveBackup, readCallbackFile };

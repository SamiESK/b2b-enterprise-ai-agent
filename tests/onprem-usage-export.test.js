import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');
const fn = QM.slice(QM.indexOf('cmd_usage_export() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_usage_export() {')));

describe('qm-onprem usage-export', () => {
  it('is a subcommand and in the usage line', () => {
    expect(QM).toMatch(/^ {2}usage-export\) shift; cmd_usage_export "\$@" ;;$/m);
    expect(QM).toMatch(/usage-export \[--month YYYY-MM \| --from YYYY-MM-DD --to YYYY-MM-DD\]/);
  });

  it('checks the period before calling the API', () => {
    expect(fn).toMatch(/\^\[0-9\]\{4\}-\(0\[1-9\]\|1\[0-2\]\)\$/);
    expect(fn).toMatch(/give either --month or --from and --to/);
    expect(fn).toMatch(/give --from and --to as YYYY-MM-DD/);
  });

  it('calls the local staff endpoint with the server\'s own token, with a longer time limit', () => {
    expect(fn).toMatch(/ADMIN_TIMEOUT=300 admin_call GET "\/usage\/export\?kind=\$\{kind\}&\$\{q\}"/);
    expect(QM).toMatch(/--max-time "\$\{ADMIN_TIMEOUT:-10\}"/);
    expect(QM).toMatch(/http:\/\/127\.0\.0\.1:5000\/api\/admin\$\{path\}/);
  });

  it('writes calls, tools and monthly files readable by root only', () => {
    expect(fn).toMatch(/for kind in calls tools monthly; do/);
    expect(fn).toMatch(/dir="\$DATA\/exports"/);
    expect(fn).toMatch(/chmod 700 "\$dir"/);
    expect(fn).toMatch(/install -m 600 "\$tmp" "\$file"/);
  });
});

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');

describe('qm-onprem feature', () => {
  it('is a subcommand', () => {
    expect(QM).toMatch(/^ {2}feature\) +shift; cmd_feature "\$@" ;;$/m);
    expect(QM).toMatch(/feature \[name on\|off\]/);
  });

  it('calls the local staff endpoint only', () => {
    expect(QM).toMatch(/http:\/\/127\.0\.0\.1:5000\/api\/admin\$\{path\}/);
    expect(QM).toMatch(/admin_call PUT "\/companies\/\$\{company\}\/features"/);
  });

  it('reads the server\'s own token from its settings and never puts it on a command line', () => {
    expect(QM).toMatch(/tok="\$\(setting "\$SETTINGS" ADMIN_API_TOKEN\)"/);
    expect(QM).toMatch(/-H "@\$hdr"/);
    expect(QM).not.toMatch(/-H "x-admin-token: \$tok"/);
    expect(QM).toMatch(/rm -f "\$hdr"/);
  });

  it('takes only on or off', () => {
    expect(QM).toMatch(/on\) on=true ;;/);
    expect(QM).toMatch(/off\) on=false ;;/);
  });
});

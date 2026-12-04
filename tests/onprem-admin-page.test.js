import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');

describe('qm-onprem admin-page', () => {
  it('is a subcommand and listed in the usage line', () => {
    expect(QM).toMatch(/^ {2}admin-page\) +shift; cmd_admin_page "\$@" ;;$/m);
    expect(QM).toMatch(/admin-page \[section on\|off\]/);
  });

  it('reads and sets the sections through the local staff endpoint only', () => {
    expect(QM).toMatch(/admin_call GET "\/companies\/\$\{company\}\/admin-page"/);
    expect(QM).toMatch(/admin_call PUT "\/companies\/\$\{company\}\/admin-page"/);
  });

  it('takes only the four sections and on or off', () => {
    expect(QM).toMatch(/people\|usage\|sources\|server\) ;;/);
    expect(QM).toMatch(/die "pick a section: people, usage, sources, server"/);
    expect(QM).toMatch(/die "usage: qm-onprem admin-page <section> on\|off"/);
  });
});

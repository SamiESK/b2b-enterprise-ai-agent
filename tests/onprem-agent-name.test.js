import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');

describe('qm-onprem agent-name', () => {
  it('is a subcommand and listed in the usage line', () => {
    expect(QM).toMatch(/^ {2}agent-name\) +shift; cmd_agent_name "\$@" ;;$/m);
    expect(QM).toMatch(/agent-name \[name\|--clear\]/);
  });

  it('sets it through the local staff endpoint only', () => {
    expect(QM).toMatch(/admin_call PATCH "\/companies\/\$\{company\}" "\$body"/);
    expect(QM).toMatch(/admin_call GET "\/companies\/\$\{company\}"/);
  });

  it('builds the JSON with jq, so a name cannot break out of it', () => {
    expect(QM).toMatch(/body="\$\(jq -cn --arg n "\$name" '\{agentName: \$n\}'\)"/);
  });

  it('clears with --clear and limits the length', () => {
    expect(QM).toMatch(/body='\{"agentName": null\}'/);
    expect(QM).toMatch(/\[ "\$\{#name\}" -le 60 \]/);
  });

  it('picks the only company, or the one QM_COMPANY names', () => {
    expect(QM).toMatch(/the_company\(\) \{\n {2}local company="\$\{QM_COMPANY:-\}"/);
    expect(QM).toMatch(/company="\$\(the_company\)"/);
  });
});

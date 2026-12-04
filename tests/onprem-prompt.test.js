import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');

describe('qm-onprem prompt', () => {
  it('is a subcommand and listed in the usage line', () => {
    expect(QM).toMatch(/^ {2}prompt\) +shift; cmd_prompt "\$@" ;;$/m);
    expect(QM).toMatch(/prompt \[list\|add\|on\|off\|remove\]/);
  });

  it('works through the local staff endpoint for the one company', () => {
    expect(QM).toMatch(/cmd_prompt\(\) \{\n {2}load_stack\n {2}local company action="\$\{1:-list\}" title text id body\n {2}company="\$\(the_company\)"/);
    expect(QM).toMatch(/admin_call GET "\/companies\/\$\{company\}\/prompts"/);
    expect(QM).toMatch(/admin_call POST "\/companies\/\$\{company\}\/prompts" "\$body"/);
    expect(QM).toMatch(/admin_call PATCH "\/companies\/\$\{company\}\/prompts\/\$\{id\}" "\$body"/);
    expect(QM).toMatch(/admin_call DELETE "\/companies\/\$\{company\}\/prompts\/\$\{id\}"/);
  });

  it('builds the JSON with jq, so a title or prompt cannot break out of it', () => {
    expect(QM).toMatch(/body="\$\(jq -cn --arg t "\$title" --arg p "\$text" '\{title: \$t, prompt: \$p\}'\)"/);
    expect(QM).toMatch(/body="\$\(jq -cn --arg t "\$title" --rawfile p "\$4" '\{title: \$t, prompt: \$p\}'\)"/);
  });

  it('takes only a prompt id where one is needed', () => {
    const body = QM.slice(QM.indexOf('cmd_prompt() {'), QM.indexOf('\n}\n', QM.indexOf('cmd_prompt() {')));
    expect(body.match(/\[\[ "\$id" =~ \^\[0-9a-fA-F-\]\{36\}\$ \]\]/g)).toHaveLength(2);
  });
});

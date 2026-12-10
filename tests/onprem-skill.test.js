import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QM = readFileSync(path.resolve(ROOT, 'infra/onprem/qm-onprem'), 'utf8');

describe('qm-onprem skill', () => {
  it('is a subcommand and listed in the usage line', () => {
    expect(QM).toMatch(/^ {2}skill\) +shift; cmd_skill "\$@" ;;$/m);
    expect(QM).toMatch(/skill \[list\|add\|draft\|file\|publish\|archive\]/);
  });

  it('works through the local staff endpoint for the one company', () => {
    expect(QM).toMatch(/cmd_skill\(\) \{\n {2}load_stack\n {2}local company action="\$\{1:-list\}" id="\$\{2:-\}" file="\$\{3:-\}" tmp\n {2}company="\$\(the_company\)"/);
    for (const call of [
      'admin_call GET "/companies/${company}/skills"',
      'admin_call POST "/companies/${company}/skills" "@${tmp}"',
      'admin_call PUT "/companies/${company}/skills/${id}/draft" "@${tmp}"',
      'admin_call PUT "/companies/${company}/skills/${id}/draft/files" "@${tmp}"',
      'admin_call POST "/companies/${company}/skills/${id}/publish"',
      'admin_call POST "/companies/${company}/skills/${id}/archive" \'{}\'',
    ]) expect(QM, call).toContain(call);
  });

  it('sends bodies from a private temporary file, so a large template never goes on the command line', () => {
    expect(QM).toContain('--data-binary "$body"');
    expect(QM).toContain('base64 -w0 "$file" | jq -Rs --arg n "$(basename "$file")" \'{filename: $n, base64: .}\' > "$tmp"');
    expect(QM.slice(QM.indexOf('skill_body() {'), QM.indexOf('cmd_skill_proposals() {')).match(/tmp="\$\(mktemp\)"; chmod 600 "\$tmp"/g)).toHaveLength(2);
    expect(QM).toContain('[ "$(stat -c %s "$file")" -le 5242880 ] || die "a template can be up to 5 MB"');
  });

  it('sends only the fields a skill has', () => {
    const cut = QM.slice(QM.indexOf('cmd_skill() {'), QM.indexOf('cmd_usage_export() {'));
    if (!cut.includes('skill_body')) throw new Error('cmd_skill is missing');
    expect(cut).toContain("'{name, slug, description, instructions, referenceText, requiredText, tools, output} | with_entries(select(.value != null))'");
    expect(cut).not.toMatch(/audience/);
  });

  it('takes only a skill id and a version number where one is needed', () => {
    expect(QM).toContain('[[ "$id" =~ ^[0-9a-fA-F-]{36}$ ]] || die "usage: qm-onprem skill $action <skill id> ..."');
    expect(QM).toContain('[[ "$file" =~ ^[0-9]{1,6}$ ]] || die "usage: qm-onprem skill publish <skill id> [version]"');
  });
});

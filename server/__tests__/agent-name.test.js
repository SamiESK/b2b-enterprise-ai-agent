import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { companyPrompt } = require('../companyPrompt');
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (f) => readFileSync(path.resolve(HERE, '..', f), 'utf8');
const AI = read('routes/ai.js');
const ENT = read('routes/enterprise.js');
const GATE = read('companyGate.js');
const MIG = read('migrations.js');

describe('the agent names itself with the agent name, the company keeps its own', () => {
  it('the prompt says the agent name where it said QuickMind', () => {
    const out = companyPrompt('You are QuickMind. QUICKMIND helps.', 'GOFSCO AI Agent');
    expect(out).toContain('You are GOFSCO AI Agent.');
    expect(out).toContain('GOFSCO AI AGENT helps.');
    expect(out).not.toMatch(/QuickMind/i);
  });

  it('a $ pattern in the name goes in as typed and never expands the prompt (#93)', () => {
    const text = 'You are QuickMind. QUICKMIND helps. Ask QuickMind anything.';
    for (const name of ["Acme $' Agent", 'Acme $& Agent', 'Acme $1 Agent', 'Acme $$ Agent', "$$'$&$1"]) {
      const out = companyPrompt(text, name);
      expect(out, name).toBe(`You are ${name}. ${name.toUpperCase()} helps. Ask ${name} anything.`);
    }
    const long = `You are QuickMind.\n${'QuickMind '.repeat(50)}\n${'x'.repeat(2000)}`;
    expect(companyPrompt(long, "Co$'").length).toBeLessThan(long.length + 200);
  });

  it('both chat routes pass the agent name, falling back to the company name', () => {
    expect(AI).toContain('companyName: req.company ? (req.company.agentName || req.company.name) : null,');
    expect(AI).toContain("companyPrompt(systemPrompt, req.company.agentName || req.company.name)");
    expect(AI).not.toMatch(/companyPrompt\(systemPrompt, req\.company\.name\)/);
  });

  it('the gate loads the agent name with the membership', () => {
    expect(GATE).toMatch(/c\.name, c\.agent_name, c\.status/);
    expect(GATE).toMatch(/agentName: v\.member\.agentName \|\| null/);
  });

  it('the column is added by a migration', () => {
    expect(MIG).toContain('ALTER TABLE companies ADD COLUMN IF NOT EXISTS agent_name TEXT');
  });

  it('the client admin cannot set it: their company route only takes domain join', () => {
    const at = ENT.indexOf("router.patch('/company'");
    const body = ENT.slice(at, ENT.indexOf('\n});', at));
    expect(body).not.toMatch(/agentName/);
    expect(body).toMatch(/patch\.domainJoin = req\.body\.domainJoin/);
  });

  it('organization wording still uses the company name', () => {
    expect(ENT).toMatch(/itGuide\(\{ companyName: req\.company\.name/);
  });
});

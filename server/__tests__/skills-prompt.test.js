import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENGINE = readFileSync(path.join(SERVER, 'actionEngine.js'), 'utf8');
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

const E = require('../actionEngine');
const P = E.__prompt;
const H = E.__header;

function cut(src, from, to) {
  const a = src.indexOf(from);
  if (a < 0) throw new Error(`anchor missing: ${from}`);
  const b = src.indexOf(to, a + from.length);
  if (b < 0) throw new Error(`anchor missing: ${to}`);
  return src.slice(a, b);
}

describe('the SKILL field in the prompt', () => {
  const variants = {
    plain: {},
    lookups: { lookups: true },
    analysis: { analysis: true },
    both: { lookups: true, analysis: true },
  };

  it('is in every prompt variant when skills are offered, with its rules before the INTENT rules', () => {
    for (const [name, opts] of Object.entries(variants)) {
      const p = P.livePrompt({ ...opts, skills: true });
      expect(p, name).toContain('1. First line: an INTENT label, a PASTE flag, a SKILL field, ');
      expect(p, name).toContain(`${P.SKILL_RULES}\n\nINTENT label rules:`);
      const heads = p.split('\n').filter((l) => /^\s*INTENT:\w+ PASTE:(true|false) /.test(l));
      expect(heads.length, name).toBeGreaterThan(0);
      for (const h of heads) expect(h, name).toMatch(/PASTE:(true|false) SKILL:none /);
    }
  });

  it('is nowhere in the prompt when skills are not offered, so a company without them sees the same prompt as before', () => {
    for (const [name, opts] of Object.entries(variants)) {
      const p = P.livePrompt(opts);
      expect(p, name).not.toContain('SKILL');
      expect(p, name).not.toContain(P.SKILL_RULES);
    }
  });

  it('says to stop after the header, never to name an unlisted skill, and to follow a loaded one', () => {
    expect(P.SKILL_RULES).toMatch(/output NOTHING after the header line, exactly as with SEARCH/);
    expect(P.SKILL_RULES).toMatch(/Never set SKILL to a name that is not listed/);
    expect(P.SKILL_RULES).toMatch(/SKILL:none when no listed skill fits, when the user only asks about a topic/);
    expect(P.SKILL_RULES).toMatch(/When a SKILL LOADED block is in your context, the skill is already loaded: follow it and set SKILL:none/);
  });

  it('throws when an anchor it needs is missing', () => {
    expect(() => P.withSkills('no anchors here')).toThrow(/SKILL prompt's anchor is missing/);
  });
});

describe('reading the SKILL field', () => {
  it('reads it in any position and stops at the next field', () => {
    expect(H._parseSkillField('INTENT:general PASTE:false SKILL:monthly-ops-report ANALYZE:none LOOKUP:none SEARCH:none IMAGES:none')).toBe('monthly-ops-report');
    expect(H._parseSkillField('INTENT:general PASTE:false LOOKUP:none SEARCH:none IMAGES:none SKILL:complaint-reply')).toBe('complaint-reply');
    expect(H._parseSkillField('INTENT:general PASTE:false SKILL:none SEARCH:none IMAGES:none')).toBe(null);
    expect(H._parseSkillField('INTENT:general PASTE:false SKILL: SEARCH:none')).toBe(null);
    expect(H._parseSkillField('INTENT:general PASTE:false SEARCH:none')).toBe(null);
  });

  it('the other fields stop at it, so it never leaks into a search, a lookup, a calculation or an image query', () => {
    const line = 'INTENT:general PASTE:false LOOKUP:the Q3 quote SKILL:monthly-ops-report';
    expect(H._parseLookupField(line)).toBe('the Q3 quote');
    expect(H._parseSearchField('INTENT:general PASTE:false SEARCH:diesel prices SKILL:supplier-comparison')).toBe('diesel prices');
    expect(H._parseAnalyzeField('INTENT:general PASTE:false ANALYZE:totals by region SKILL:x')).toBe('totals by region');
    expect(H._parseImagesField('INTENT:general PASTE:false IMAGES:none SKILL:x')).toBe('none');
  });

  it('the header-only path reads it too', () => {
    const h = H._parseHeaderOnly('INTENT:general PASTE:false SKILL:complaint-reply SEARCH:none IMAGES:none', ['general']);
    expect(h.skillName).toBe('complaint-reply');
  });

  it('both answer paths yield a skill event only when skills are offered', () => {
    expect(ENGINE.match(/if \(routingOpts\.skills && _parseSkillField\(_takeUnmet\(_firstLine\)\.line\)\) yield \{ type: 'skill', name: _parseSkillField\(_takeUnmet\(_firstLine\)\.line\) \};/g) || []).toHaveLength(2);
    expect(ENGINE.match(/if \(routingOpts\.skills && h\.skillName\) yield \{ type: 'skill', name: h\.skillName \};/g) || []).toHaveLength(2);
  });
});

describe('the command route and SKILL', () => {
  const block = cut(AI, "if (event.type === 'skill') {", "if (event.type === 'analyze') {");

  it('is offered only with the switch on, never on a continued answer, once a turn, and not with the web on', () => {
    expect(AI).toContain('const _skillsOn = !_continuing && await _SK.enabledFor(req.company);');
    expect(AI).toContain('const _skillOffer = _skillsOn ? await _SK.offered(req.company.id, userId).catch(() => []) : [];');
    expect(AI).toContain('const _offerSkills = _skillOffer.length > 0 && !_skillDone && !webOn;');
    expect(AI).toContain('if (_offerSkills) _opts.skills = true;');
    expect(AI).toContain('const _ctxAll  = _SK.withRequired(_ctx, _skill) + _skillsIdx + _skillCtx;');
  });

  it('a skillId on the request loads the skill before the first answer, with no extra round', () => {
    expect(AI).toContain('if (_skillsOn && req.body?.skillId) await _useSkill({ id: req.body.skillId });');
    const use = cut(AI, 'const _useSkill = async (asked) => {', 'const makeStream = (webOn) => {');
    expect(use).toContain('_skillDone = true;');
    expect(use).toContain('_skillCtx = _SK.skillBlock(_skill, _skillSources);');
    expect(use).toContain('_SK.recordUse(req.company.id, userId, _skill);');
    expect(use).toContain("_sse({ type: 'step', step: _SK.step(_skill) });");
  });

  it('a SKILL the model names is checked against the list it was offered, then the answer restarts once', () => {
    expect(block).toContain('if (_skillOffer.length && !_skillDone && event.name) {');
    expect(block).toContain('const _picked = _SK.pick(_skillOffer, event.name);');
    expect(block).toContain('_skillDone = true;');
    expect(block).toContain("fullResponse = '';");
    expect(block).toContain('stream = makeStream(_webActive);');
    expect(block).toContain('_restart = true;');
  });

  it('a file names a template only from the skill loaded this turn; otherwise it is made without one', () => {
    expect(AI).toContain('const _tpl = _fileSpec && _fileSpec.template ? await _SK.templateFor(_skill, _fileSpec.template).catch(() => null) : null;');
    expect(AI).toContain("const spec = _fileSpec && _fileSpec.template && !_tpl ? require('../fileTemplates').plainSpec(_fileSpec) : _fileSpec;");
    expect(AI).toContain('_fromTpl = await _FT.generate(spec, _tpl, _fileImages);');
    expect(AI).toContain("source: _usedTpl ? 'template' : 'file'");
  });

  it('a file that names a template the loaded skill does not have says so in the answer (ADR 0045)', () => {
    const miss = cut(AI, 'if (_fileSpec && _fileSpec.template && !_tpl) {', "const spec = _fileSpec && _fileSpec.template && !_tpl ?");
    expect(miss).toContain("const _noTplNote = '\\n\\nThe file asked for a template that is not part of a skill used for this answer, so it was made without the template.';");
    expect(miss).toContain("if (!clientGone) res.write(`data: ${JSON.stringify({ type: 'chunk', content: _noTplNote })}\\n\\n`);");
    expect(miss).toContain('fullResponse += _noTplNote;');
  });

  it('a template that fails the safety check when the file is built is left out, and the answer says so (#219)', () => {
    expect(AI).toContain("if (!e || e.code !== 'template_refused') throw e;");
    expect(AI).toContain('was not used: ${e.message} A company admin can replace it. The file below was made without it.');
    expect(AI).toContain('_fromTpl = await generateFile(_FT.plainSpec(spec), _fileImages, ');
  });
});

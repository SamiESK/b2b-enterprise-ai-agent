import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const require_ = createRequire(import.meta.url);
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

const {
  classifyStyleContext, resolveStylePreset, applyVeryCasual, applyExcited,
} = require_(path.join(ROOT, 'server/styleContext.js'));


describe('classifying the writing situation', () => {
  it('recognises the obvious apps', () => {
    expect(classifyStyleContext('Slack')).toBe('work');
    expect(classifyStyleContext('Microsoft Teams')).toBe('work');
    expect(classifyStyleContext('Discord')).toBe('work');
    expect(classifyStyleContext('Outlook')).toBe('email');
    expect(classifyStyleContext('Superhuman')).toBe('email');
    expect(classifyStyleContext('Messages')).toBe('personal');
    expect(classifyStyleContext('WhatsApp')).toBe('personal');
    expect(classifyStyleContext('Telegram')).toBe('personal');
  });

  it('falls back to other rather than guessing', () => {
    expect(classifyStyleContext('Cursor')).toBe('other');
    expect(classifyStyleContext('Figma')).toBe('other');
    expect(classifyStyleContext('')).toBe('other');
    expect(classifyStyleContext(null)).toBe('other');
    expect(classifyStyleContext(undefined)).toBe('other');
  });

  it('tells web apps apart when given the tab as well', () => {
    expect(classifyStyleContext('Google Chrome — WhatsApp')).toBe('personal');
    expect(classifyStyleContext('Google Chrome — Gmail')).toBe('email');
    expect(classifyStyleContext('Google Chrome — Slack | general')).toBe('work');
    expect(classifyStyleContext('Google Chrome')).toBe('other');
  });

  describe('the unbounded alternations', () => {
    it('does not read a timeline as a text message', () => {
      expect(classifyStyleContext('Notion — Q3 Timeline')).toBe('other');
      expect(classifyStyleContext('Figma — Streamline')).toBe('other');
      expect(classifyStyleContext('Docs — Project Deadline')).toBe('other');
      expect(classifyStyleContext('CNN — Headline')).toBe('other');
      expect(classifyStyleContext('LINE')).toBe('personal');
    });

    it('does not read a document about signal processing as a text message', () => {
      expect(classifyStyleContext('Notion — Signal Processing Notes')).toBe('other');
      expect(classifyStyleContext('Signal')).toBe('personal');
    });

    it('does not read Proton Drive as email', () => {
      expect(classifyStyleContext('Proton Drive')).toBe('other');
      expect(classifyStyleContext('Proton VPN')).toBe('other');
      expect(classifyStyleContext('Proton Mail')).toBe('email');
    });

    it('trusts an unambiguous name anywhere, an ambiguous one only as the app', () => {
      expect(classifyStyleContext('Google Chrome — WhatsApp Web')).toBe('personal');
      expect(classifyStyleContext('Notion — Messages from the CEO')).toBe('other');
      expect(classifyStyleContext('Messages')).toBe('personal');
    });

    it('still refuses Mailchimp, which the old regex already got right', () => {
      expect(classifyStyleContext('Mailchimp Campaigns')).toBe('other');
    });
  });

  it('checks email before work before personal', () => {
    expect(classifyStyleContext('Gmail — Re: slack migration')).toBe('email');
    expect(classifyStyleContext('Slack — whatsapp export thread')).toBe('work');
  });
});

describe('resolving what the user chose', () => {
  const SETTINGS = { personal: 'very_casual', work: 'casual', email: 'formal', other: 'formal', cleanup: 'high' };

  it('picks the tone for the resolved situation', () => {
    expect(resolveStylePreset(SETTINGS, 'WhatsApp')).toMatchObject({ tone: 'very_casual', context: 'personal' });
    expect(resolveStylePreset(SETTINGS, 'Slack')).toMatchObject({ tone: 'casual', context: 'work' });
    expect(resolveStylePreset(SETTINGS, 'Outlook')).toMatchObject({ tone: 'formal', context: 'email' });
  });

  it('carries the cleanup level through untouched', () => {
    expect(resolveStylePreset(SETTINGS, 'Slack').cleanup).toBe('high');
  });

  it('answers null rather than a guess when nothing was chosen', () => {
    expect(resolveStylePreset({}, 'Slack').tone).toBeNull();
    expect(resolveStylePreset({ work: 'nonsense' }, 'Slack').tone).toBeNull();
    expect(resolveStylePreset(null, 'Slack').tone).toBeNull();
    expect(resolveStylePreset(undefined, 'Slack').tone).toBeNull();
  });

  it('defaults cleanup to medium — the behaviour that predates the feature', () => {
    expect(resolveStylePreset({}, 'Slack').cleanup).toBe('medium');
    expect(resolveStylePreset({ cleanup: 'wild' }, 'Slack').cleanup).toBe('medium');
    expect(resolveStylePreset('not an object', 'Slack').cleanup).toBe('medium');
  });
});

describe('the mechanical half of a tone', () => {
  it('lowercases sentence starts for very casual', () => {
    expect(applyVeryCasual('Hey there. How are you?')).toBe('hey there. how are you?');
  });

  it('leaves I and acronyms alone', () => {
    expect(applyVeryCasual("I'll be there")).toBe("I'll be there");
    expect(applyVeryCasual('API docs are up')).toBe('API docs are up');
  });

  it('drops the trailing period', () => {
    expect(applyVeryCasual('sounds good.')).toBe('sounds good');
  });

  it('turns sentence periods into exclamations for excited', () => {
    expect(applyExcited('This is great. Really good.')).toBe('This is great! Really good!');
  });

  it('leaves decimals alone', () => {
    expect(applyExcited('It is 3.5 times faster')).toBe('It is 3.5 times faster!');
  });

  it('keeps a question a question', () => {
    expect(applyExcited('Are you coming?')).toBe('Are you coming?');
  });

  it('never stacks exclamation marks', () => {
    expect(applyExcited('Wow!!! Amazing')).toBe('Wow! Amazing!');
  });

  it('survives empty input', () => {
    for (const f of [applyVeryCasual, applyExcited]) {
      expect(f('')).toBe('');
      expect(f(null)).toBe(null);
    }
  });
});

describe('one definition, not three', () => {
  const AI = read('server/aiServices.js');
  const PILL = read('desktop/ipc/pill.js');

  it('the server requires the shared module instead of defining its own', () => {
    expect(AI).toMatch(/require\('\.\/styleContext'\)/);
    expect(AI).not.toMatch(/^function classifyStyleContext/m);
    expect(AI).not.toMatch(/^function applyVeryCasual/m);
    expect(AI).not.toMatch(/^function applyExcited/m);
  });

  it('the desktop fast path requires it too', () => {
    expect(PILL).toMatch(/require\(_p\.join\(dir, name\)\)/);
    expect(PILL).toMatch(/const _style = _sharedServerModule\('styleContext'\);/);
    expect(PILL).not.toMatch(/function _classifyStyleContext/);
    expect(PILL).not.toMatch(/function _applyVeryCasual\(/);
    expect(PILL).not.toMatch(/function _applyExcited\(/);
  });

  it('is staged and packed so the packaged app can find it', () => {
    const stage = read('desktop/scripts/stage-server.js');
    expect(stage).toMatch(/'styleContext\.js'/);
    const { SCRAMBLED } = require_(path.join(ROOT, 'desktop/scripts/scramble-app.js'));
    expect(SCRAMBLED).toContain('server/styleContext.js');
  });

  it('resolves the staged copy when packaged and the real one in dev', () => {
    expect(PILL).toMatch(/_app\.isPackaged[\s\S]{0,160}'\.\.', 'server'/);
    expect(PILL).toMatch(/'\.\.', '\.\.', 'server'/);
  });
});

describe('both classifiers are shown the same evidence', () => {
  const AI = read('server/aiServices.js');
  const PILL = read('desktop/ipc/pill.js');

  it('the server classifies the rich context, not the bare app name', () => {
    expect(AI).toMatch(/resolveStylePreset\(opts\.styleSettings, opts\.styleContext \|\| appContext/);
    expect(AI).not.toMatch(/resolveStylePreset\(opts\.styleSettings, appContext\)/);
  });

  it('the LLM classifier is shown that same string', () => {
    expect(AI).toMatch(/_smartStyleGuidance\(opts\.styleSettings, opts\.styleContext/);
  });

  it('the desktop fast path classifies the rich context too', () => {
    expect(PILL).toMatch(/_resolveStylePreset\(_focusedStyleContext\(\) \|\| appContext/);
  });
});

describe('reading the field', () => {
  const { fieldSignal } = require_(path.join(ROOT, 'server/styleContext.js'));

  it('recognises a reply attribution', () => {
    expect(fieldSignal('On Mon, 4 Aug 2025 at 09:12, Bob <bob@x.com> wrote:')).toBe('email');
    expect(fieldSignal('On Tuesday, Sarah wrote:')).toBe('email');
  });

  it('recognises the client separators and mobile signatures', () => {
    expect(fieldSignal('-----Original Message-----')).toBe('email');
    expect(fieldSignal('Sent from my iPhone')).toBe('email');
    expect(fieldSignal('Get Outlook for Android')).toBe('email');
  });

  it('recognises a quote block, but not a single quoted line', () => {
    expect(fieldSignal('> hello\n> there')).toBe('email');
    expect(fieldSignal('> just this one')).toBeNull();
  });

  it('needs two compose headers, not one', () => {
    expect(fieldSignal('To: bob@x.com\nSubject: hi')).toBe('email');
    expect(fieldSignal('Subject: kick-off')).toBeNull();
    expect(fieldSignal('To: bob\nTo: sarah')).toBeNull();
  });

  it('never fires on ordinary prose', () => {
    for (const t of [
      'let me know on Slack',
      'I emailed her about the mail merge',
      'Hi Sarah, just checking in on the deck',
      'On the whole I think we should ship',
      'wrote: is a weird thing to say',
      '',
      '   ',
    ]) expect(fieldSignal(t), JSON.stringify(t)).toBeNull();
  });

  it('survives non-string input', () => {
    expect(() => fieldSignal(null)).not.toThrow();
    expect(fieldSignal(null)).toBeNull();
    expect(fieldSignal(undefined)).toBeNull();
    expect(fieldSignal(42)).toBeNull();
  });
});

describe('the field breaks ties without overruling', () => {
  it('names a compose box in an app no list knows', () => {
    expect(classifyStyleContext('Some Internal CRM', 'On Mon, Bob wrote:')).toBe('email');
    expect(classifyStyleContext('Acme Portal', '> quoted\n> thread')).toBe('email');
  });

  it('does not overrule an app the user configured a tone for', () => {
    expect(classifyStyleContext('Slack', 'On Mon, Bob wrote:')).toBe('work');
    expect(classifyStyleContext('WhatsApp', '-----Original Message-----')).toBe('personal');
    expect(classifyStyleContext('Google Chrome — Slack | general', 'Sent from my iPhone')).toBe('work');
  });

  it('changes nothing when the field says nothing', () => {
    expect(classifyStyleContext('Some Internal CRM', 'Hi Sarah,')).toBe('other');
    expect(classifyStyleContext('Some Internal CRM', '')).toBe('other');
    expect(classifyStyleContext('Some Internal CRM')).toBe('other');
  });

  it('flows through to the resolved tone', () => {
    const settings = { email: 'formal', other: 'very_casual' };
    expect(resolveStylePreset(settings, 'Acme Portal', 'On Mon, Bob wrote:'))
      .toMatchObject({ tone: 'formal', context: 'email' });
    expect(resolveStylePreset(settings, 'Acme Portal', ''))
      .toMatchObject({ tone: 'very_casual', context: 'other' });
  });
});

describe('both classifiers are told the field verdict', () => {
  const AI = read('server/aiServices.js');
  const PILL = read('desktop/ipc/pill.js');

  it('the deterministic one gets the field text', () => {
    expect(AI).toMatch(/resolveStylePreset\(opts\.styleSettings, opts\.styleContext \|\| appContext, fieldContext\)/);
  });

  it('the LLM one is handed the same verdict, not left to infer it', () => {
    expect(AI).toMatch(/_smartStyleGuidance\(opts\.styleSettings, opts\.styleContext, fieldSignal\(fieldContext\)\)/);
    expect(AI).toMatch(/function _smartStyleGuidance\(styleSettings, styleContext, fieldHint\)/);
    expect(AI).toMatch(/treat this as the \$\{fieldHint\} context/);
  });

  it('the desktop fast path gets it too', () => {
    expect(PILL).toMatch(/_resolveStylePreset\(_focusedStyleContext\(\) \|\| appContext, await _peekFieldContext\(\)\)/);
  });

  it('the fast path peeks without consuming, and without waiting', () => {
    const fn = PILL.slice(PILL.indexOf('async function _peekFieldContext'));
    const body = fn.slice(0, fn.indexOf('\n  }') + 4);
    expect(body).toMatch(/Promise\.race/);
    expect(body).toMatch(/setTimeout\(\(\) => r\(''\), ms\)/);
    expect(body).not.toMatch(/_pendingFieldContext = null/);
  });
});

describe('the command-mode style block', () => {
  const { formatStyleContext } = require_(path.join(ROOT, 'server/memory.js'));
  const SETTINGS = { personal: 'very_casual', work: 'casual', email: 'formal', other: 'formal' };

  it('says nothing when nothing is configured', () => {
    expect(formatStyleContext(undefined, 'Slack')).toBe('');
    expect(formatStyleContext({}, 'Slack')).toBe('');
    expect(formatStyleContext({ cleanup: 'high' }, 'Slack')).toBe('');
    expect(formatStyleContext(null, 'Slack')).toBe('');
    expect(formatStyleContext('nonsense', 'Slack')).toBe('');
  });

  it('ignores tones it does not recognise', () => {
    expect(formatStyleContext({ work: 'shouty' }, 'Slack')).toBe('');
  });

  it('fences itself to text written AS the user', () => {
    const out = formatStyleContext(SETTINGS, 'Slack');
    expect(out).toMatch(/text you write AS THE USER/);
    expect(out).toMatch(/drafts, replies, messages, emails, documents/);
  });

  it('says twice that it does not govern the assistant voice', () => {
    const out = formatStyleContext(SETTINGS, 'Slack');
    expect(out).toMatch(/does NOT govern how you speak TO the user/);
    expect(out).toMatch(/your own replies to them keep your normal voice/);
  });

  it('keys the tone to the destination, not to where the user is sitting', () => {
    const out = formatStyleContext(SETTINGS, 'Cursor');
    expect(out).toMatch(/WHERE THE TEXT IS GOING, not from where the user happens to be sitting/);
    expect(out).toMatch(/an email draft uses the email tone even when they asked for it from a code editor/);
  });

  it('demotes the focused app to a hint', () => {
    const out = formatStyleContext(SETTINGS, 'Cursor');
    expect(out).toMatch(/currently in: "Cursor" — a hint for a message with no other destination/);
    expect(formatStyleContext(SETTINGS, '')).not.toMatch(/currently in/);
    expect(formatStyleContext(SETTINGS, '   ')).not.toMatch(/currently in/);
  });

  it('carries every configured tone, and defaults the rest', () => {
    const out = formatStyleContext({ personal: 'excited' }, 'Slack');
    expect(out).toMatch(/personal messaging \(texts \/ DMs\): excited/);
    expect(out).toMatch(/email: formal/);
  });

  it('spells out what each tone means for writing', () => {
    const out = formatStyleContext(SETTINGS, 'Slack');
    for (const t of ['formal →', 'casual →', 'very casual →', 'excited →']) {
      expect(out).toContain(t);
    }
  });

  it('yields to writing rules', () => {
    expect(formatStyleContext(SETTINGS, 'Slack')).toMatch(/yield to the user's WRITING RULES/);
  });
});

describe('the command path is given it', () => {
  const AI = read('server/routes/ai.js');

  it('accepts the settings and the hint from the client', () => {
    expect(AI).toMatch(/\n\s+styleSettings,\n\s+styleContext,\n[\s\S]{0,120}\} = req\.body \|\| \{\};/);
  });

  it('builds the block, falling back to the bare app name', () => {
    expect(AI).toMatch(/formatStyleContext\(styleSettings, styleContext \|\| appName\)/);
  });

  it('places it BEFORE the rules block that overrides it', () => {
    const full = AI.match(/const fullContext = [^;]+;/)[0];
    expect(full.indexOf('styleCtx')).toBeGreaterThan(-1);
    expect(full.indexOf('styleCtx')).toBeLessThan(full.indexOf('writingRulesCtx'));
  });

  it('is not plan-gated, unlike custom rules', () => {
    const line = AI.match(/const styleCtx\s+= [^;]+;/)[0];
    expect(line).not.toMatch(/_plan/);
  });

  it('stays OUT of the web-search context', () => {
    expect(AI).toMatch(/const _webContext = timeCtx \+ _planCapsCtx \+ writingRulesCtx;/);
  });
});

describe('every command surface sends it', () => {
  it('the strip, the pill and the overlay all do', () => {
    for (const f of ['desktop/ipc/strip.js', 'desktop/ipc/pill.js', 'desktop/ipc/conversations.js']) {
      const src = read(f);
      expect(src, f).toMatch(/styleSettings:\s+store\.get\('styleSettings'\)/);
      expect(src, f).toMatch(/styleContext:/);
    }
  });

  it('the rich context helper is shared, not re-closured', () => {
    const ft = read('desktop/lib/focusTracker.js');
    expect(ft).toMatch(/function focusedStyleContext\(\)/);
    expect(ft).toMatch(/^ {2}focusedStyleContext,$/m);
  });
});

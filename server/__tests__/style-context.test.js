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

/**
 * STYLES — which writing situation the user is in, and what they chose for it.
 *
 * Three things were wrong and are fixed here:
 *
 *  1. The regex classified the BARE APP NAME while the LLM classifier was shown
 *     the app PLUS the browser tab. For a web app the two disagreed by
 *     construction — regex said `other`, model said `personal` — and since the
 *     prose follows the model and the deterministic transforms follow the
 *     regex, the chosen tone was half-applied in exactly the case the smart
 *     classifier was added for.
 *  2. Three alternatives were unbounded on the left, so Timeline / Streamline /
 *     Deadline read as `personal` and Proton Drive as `email`.
 *  3. The desktop app carried a byte-identical copy of all of it.
 */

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

  // THE POINT OF PASSING THE RICH STRING. A bare app name cannot tell these
  // apart — all three are "Google Chrome" — so classifying it was guaranteed to
  // disagree with the model, which is shown the tab.
  it('tells web apps apart when given the tab as well', () => {
    expect(classifyStyleContext('Google Chrome — WhatsApp')).toBe('personal');
    expect(classifyStyleContext('Google Chrome — Gmail')).toBe('email');
    expect(classifyStyleContext('Google Chrome — Slack | general')).toBe('work');
    // …and the bare name still lands in `other`, which is why it must not be
    // what gets classified.
    expect(classifyStyleContext('Google Chrome')).toBe('other');
  });

  describe('the unbounded alternations', () => {
    it('does not read a timeline as a text message', () => {
      // `line\b` with no leading boundary matched any word ending in "line".
      expect(classifyStyleContext('Notion — Q3 Timeline')).toBe('other');
      expect(classifyStyleContext('Figma — Streamline')).toBe('other');
      expect(classifyStyleContext('Docs — Project Deadline')).toBe('other');
      expect(classifyStyleContext('CNN — Headline')).toBe('other');
      // …while the actual app still matches.
      expect(classifyStyleContext('LINE')).toBe('personal');
    });

    it('does not read a document about signal processing as a text message', () => {
      // "Signal" IS a word, so a boundary alone cannot save this — it is the
      // app-segment tier that does. In the app position it is the messenger.
      expect(classifyStyleContext('Notion — Signal Processing Notes')).toBe('other');
      expect(classifyStyleContext('Signal')).toBe('personal');
    });

    it('does not read Proton Drive as email', () => {
      // `proton` is gone entirely — Proton Mail is caught by `mail`, while the
      // bare word also claimed Drive and VPN.
      expect(classifyStyleContext('Proton Drive')).toBe('other');
      expect(classifyStyleContext('Proton VPN')).toBe('other');
      expect(classifyStyleContext('Proton Mail')).toBe('email');
    });

    it('trusts an unambiguous name anywhere, an ambiguous one only as the app', () => {
      // The whole point of the two tiers.
      expect(classifyStyleContext('Google Chrome — WhatsApp Web')).toBe('personal');  // strong, in the tab
      expect(classifyStyleContext('Notion — Messages from the CEO')).toBe('other');   // weak, in the tab
      expect(classifyStyleContext('Messages')).toBe('personal');                      // weak, as the app
    });

    it('still refuses Mailchimp, which the old regex already got right', () => {
      expect(classifyStyleContext('Mailchimp Campaigns')).toBe('other');
    });
  });

  it('checks email before work before personal', () => {
    // A work messenger named in an email subject must not flip the category.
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

  // A NULL TONE IS NEUTRAL, NOT CASUAL. It once fell through into the casual
  // branch and quietly stripped capitals, which read as "formal was ignored".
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
    // The lookahead requires a following lowercase letter.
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
    // A period with no following space is not a sentence break.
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
    // It used to carry a byte-identical copy, with a comment saying "Mirrors
    // server applyExcited". A comment is not a test.
    expect(PILL).toMatch(/require\(_p\.join\(dir, name\)\)/);
    expect(PILL).toMatch(/const _style = _sharedServerModule\('styleContext'\);/);
    expect(PILL).not.toMatch(/function _classifyStyleContext/);
    expect(PILL).not.toMatch(/function _applyVeryCasual\(/);
    expect(PILL).not.toMatch(/function _applyExcited\(/);
  });

  it('is staged and packed so the packaged app can find it', () => {
    const stage = read('desktop/scripts/stage-server.js');
    expect(stage).toMatch(/'styleContext\.js'/);
    // The package takes the staged server files through the scrambled set
    // (desktop/scripts/scramble-app.js SCRAMBLED, built from stage-server's FILES).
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

  // Asserted as EVIDENCE rather than exact argument lists — the point is that
  // both classifiers see the rich context, not the bare app name, and pinning
  // the signature just breaks every time an argument is added.
  it('the server classifies the rich context, not the bare app name', () => {
    expect(AI).toMatch(/resolveStylePreset\(opts\.styleSettings, opts\.styleContext \|\| appContext/);
    expect(AI).not.toMatch(/resolveStylePreset\(opts\.styleSettings, appContext\)/);
  });

  it('the LLM classifier is shown that same string', () => {
    // If these ever diverge the two halves of a tone go back to disagreeing.
    expect(AI).toMatch(/_smartStyleGuidance\(opts\.styleSettings, opts\.styleContext/);
  });

  it('the desktop fast path classifies the rich context too', () => {
    // Otherwise the SAME app gets a different voice depending only on whether
    // the dictation was short enough to skip the LLM.
    expect(PILL).toMatch(/_resolveStylePreset\(_focusedStyleContext\(\) \|\| appContext/);
  });
});

/**
 * THE FIELD — what the user is DOING, not which program is open.
 *
 * The app name is a proxy; the text already in the field is direct evidence,
 * and it works for apps nobody has put on a list. But it is up to ~500
 * characters of the user's own prose, so matching WORDS in it would be a
 * disaster — an email saying "let me know on Slack" is not a work chat. Every
 * marker is a FORM an email takes and ordinary writing does not.
 */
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
    // One ">" is a chat quote or a shell prompt; a run of them is a thread.
    expect(fieldSignal('> hello\n> there')).toBe('email');
    expect(fieldSignal('> just this one')).toBeNull();
  });

  it('needs two compose headers, not one', () => {
    // "Subject: kick-off" is a line someone types in a note.
    expect(fieldSignal('To: bob@x.com\nSubject: hi')).toBe('email');
    expect(fieldSignal('Subject: kick-off')).toBeNull();
    expect(fieldSignal('To: bob\nTo: sarah')).toBeNull();   // same header twice
  });

  it('never fires on ordinary prose', () => {
    // THE FAILURE THAT WOULD MATTER. Content words are deliberately not matched.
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
    // The entire point: this works for in-house tools and web clients.
    expect(classifyStyleContext('Some Internal CRM', 'On Mon, Bob wrote:')).toBe('email');
    expect(classifyStyleContext('Acme Portal', '> quoted\n> thread')).toBe('email');
  });

  it('does not overrule an app the user configured a tone for', () => {
    // A quoted email pasted into Slack must not turn the reply formal — the
    // user chose a tone FOR Slack.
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
    // Two classifiers given different evidence is the bug this area was just
    // fixed for; re-deriving it independently would reintroduce it.
    expect(AI).toMatch(/_smartStyleGuidance\(opts\.styleSettings, opts\.styleContext, fieldSignal\(fieldContext\)\)/);
    expect(AI).toMatch(/function _smartStyleGuidance\(styleSettings, styleContext, fieldHint\)/);
    expect(AI).toMatch(/treat this as the \$\{fieldHint\} context/);
  });

  it('the desktop fast path gets it too', () => {
    expect(PILL).toMatch(/_resolveStylePreset\(_focusedStyleContext\(\) \|\| appContext, await _peekFieldContext\(\)\)/);
  });

  it('the fast path peeks without consuming, and without waiting', () => {
    // The transcribe path awaits the same promise later; and a path whose whole
    // purpose is skipping the round trip must not block on UIAutomation.
    const fn = PILL.slice(PILL.indexOf('async function _peekFieldContext'));
    const body = fn.slice(0, fn.indexOf('\n  }') + 4);
    expect(body).toMatch(/Promise\.race/);
    expect(body).toMatch(/setTimeout\(\(\) => r\(''\), ms\)/);
    expect(body).not.toMatch(/_pendingFieldContext = null/);
  });
});

/**
 * STYLES IN COMMAND MODE — and the fence around them.
 *
 * Styles say "how do *I* write in this situation". They were built for
 * dictation, where every word is the user's own. Command mode produces two very
 * different kinds of text from one prompt: drafts written AS the user, and
 * replies spoken TO the user. Plumbing a style into both would mean someone who
 * texts in lowercase gets an assistant that answers them in lowercase — not
 * what they asked for, and not what the setting says.
 */
describe('the command-mode style block', () => {
  const { formatStyleContext } = require_(path.join(ROOT, 'server/memory.js'));
  const SETTINGS = { personal: 'very_casual', work: 'casual', email: 'formal', other: 'formal' };

  it('says nothing when nothing is configured', () => {
    // No settings must mean no prompt weight at all, not a block of defaults.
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
    // THE REGRESSION THIS PREVENTS: "personal: very casual" making QuickMind
    // answer the user in lowercase.
    const out = formatStyleContext(SETTINGS, 'Slack');
    expect(out).toMatch(/does NOT govern how you speak TO the user/);
    expect(out).toMatch(/your own replies to them keep your normal voice/);
  });

  it('keys the tone to the destination, not to where the user is sitting', () => {
    // "Reply to Sarah's email" from a code editor is email, not `other`.
    const out = formatStyleContext(SETTINGS, 'Cursor');
    expect(out).toMatch(/WHERE THE TEXT IS GOING, not from where the user happens to be sitting/);
    expect(out).toMatch(/an email draft uses the email tone even when they asked for it from a code editor/);
  });

  it('demotes the focused app to a hint', () => {
    const out = formatStyleContext(SETTINGS, 'Cursor');
    expect(out).toMatch(/currently in: "Cursor" — a hint for a message with no other destination/);
    // …and omits the line entirely when there is nothing to hint with.
    expect(formatStyleContext(SETTINGS, '')).not.toMatch(/currently in/);
    expect(formatStyleContext(SETTINGS, '   ')).not.toMatch(/currently in/);
  });

  it('carries every configured tone, and defaults the rest', () => {
    const out = formatStyleContext({ personal: 'excited' }, 'Slack');
    expect(out).toMatch(/personal messaging \(texts \/ DMs\): excited/);
    expect(out).toMatch(/email: formal/);   // unset → stated default, not omitted
  });

  it('spells out what each tone means for writing', () => {
    // The dictation path steers a C:/F: classifier; there is no such machinery
    // here, so the words have to carry the meaning themselves.
    const out = formatStyleContext(SETTINGS, 'Slack');
    for (const t of ['formal →', 'casual →', 'very casual →', 'excited →']) {
      expect(out).toContain(t);
    }
  });

  it('yields to writing rules', () => {
    // Rules claim override over everything; the two must not contradict.
    expect(formatStyleContext(SETTINGS, 'Slack')).toMatch(/yield to the user's WRITING RULES/);
  });
});

describe('the command path is given it', () => {
  const AI = read('server/routes/ai.js');

  it('accepts the settings and the hint from the client', () => {
    expect(AI).toMatch(/styleSettings,\s+\/\//);
    expect(AI).toMatch(/styleContext,\s+\/\//);
  });

  it('builds the block, falling back to the bare app name', () => {
    expect(AI).toMatch(/formatStyleContext\(styleSettings, styleContext \|\| appName\)/);
  });

  it('places it BEFORE the rules block that overrides it', () => {
    // Rules say they override everything above them; style must be above.
    const full = AI.match(/const fullContext = [^;]+;/)[0];
    expect(full.indexOf('styleCtx')).toBeGreaterThan(-1);
    expect(full.indexOf('styleCtx')).toBeLessThan(full.indexOf('writingRulesCtx'));
  });

  it('is not plan-gated, unlike custom rules', () => {
    // Rules are Pro; Styles are on every plan, so no _plan.rules guard.
    const line = AI.match(/const styleCtx\s+= [^;]+;/)[0];
    expect(line).not.toMatch(/_plan/);
  });

  it('stays OUT of the web-search context', () => {
    // "web-search path ships no personal context" is a privacy invariant from
    // the memory audit (memory-audit-batch2). Style settings are the user's own
    // configured preferences and have no business in an outbound search. I
    // added it here and that suite caught it.
    expect(AI).toMatch(/const _webContext = timeCtx \+ _planCapsCtx \+ writingRulesCtx;/);
  });
});

describe('every command surface sends it', () => {
  it('the strip, the pill and the overlay all do', () => {
    // Missing one would make the SAME question answered in a different voice
    // depending on which surface asked it.
    for (const f of ['desktop/ipc/strip.js', 'desktop/ipc/pill.js', 'desktop/ipc/conversations.js']) {
      const src = read(f);
      expect(src, f).toMatch(/styleSettings:\s+store\.get\('styleSettings'\)/);
      expect(src, f).toMatch(/styleContext:/);
    }
  });

  it('the rich context helper is shared, not re-closured', () => {
    // It used to be a closure inside ipc/pill.js, which is why only dictation
    // could reach it while the command path made do with a bare app name.
    const ft = read('desktop/lib/focusTracker.js');
    expect(ft).toMatch(/function focusedStyleContext\(\)/);
    expect(ft).toMatch(/^ {2}focusedStyleContext,$/m);
  });
});

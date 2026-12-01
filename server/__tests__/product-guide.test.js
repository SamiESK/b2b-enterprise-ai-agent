import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const { QUICKMIND_OVERVIEW, QUICKMIND_GUIDE, ANSWERING_ABOUT_QUICKMIND, isAboutQuickMind } = require('../productGuide');
const { processCommandStream } = require('../actionEngine');

/**
 * What QuickMind says about itself. The old list told users Slack, Notion,
 * GitHub and others fed the assistant data (only Google does) and knew
 * nothing of files, photos, the snap grid or plans.
 */
describe('product guide', () => {
  it('knows the questions that are about QuickMind', () => {
    for (const q of [
      'what can you do?', 'What are you?', 'what can quickmind do',
      'how do I move the pill to my other monitor', 'how do i turn on quick dot',
      'can you record my zoom meetings?', 'can you read my inbox', 'can you make a pdf',
      'can you generate an image of a cat', 'where is the dictionary setting',
      'is there a way to change the shortcut', 'how much is pro', 'what are your features',
      'how do I dictate', 'does it work offline', 'can you connect to slack',
    ]) expect(isAboutQuickMind(q), q).toBe(true);
  });

  it('leaves ordinary tasks alone', () => {
    for (const q of [
      'summarize this page', 'reply to this and say yes to thursday',
      'translate this to Spanish', 'what is the capital of France',
      'fix the bug in this function', 'write a thank you note to Dana', '',
    ]) expect(isAboutQuickMind(q), q).toBe(false);
  });

  it('says what it cannot do, so it never over-promises', () => {
    expect(QUICKMIND_OVERVIEW).toMatch(/Google .* is the ONLY connected app you can use/);
    expect(QUICKMIND_OVERVIEW).toMatch(/cannot read the user's inbox or their Drive files/);
    expect(QUICKMIND_OVERVIEW).toMatch(/You cannot generate AI images/);
    expect(QUICKMIND_GUIDE).toMatch(/NOT POSSIBLE TODAY/);
    // the stale claim that other apps give it data is gone
    expect(src('actionEngine.js')).not.toMatch(/HubSpot — and you will have access to relevant data/);
  });

  it('covers the features users ask about', () => {
    for (const s of ['8 snap points', 'Settings → Assistant → Quick Dot', 'Hands-free', 'Push to talk',
      'PDF, Word, Excel', 'Save to Drive', 'Undo', 'Forget this memory', 'Speaker names',
      'Free: 15 AI requests', 'Import Chats', 'I mean', 'scratch that']) {
      expect(QUICKMIND_GUIDE, s).toContain(s);
    }
    expect(ANSWERING_ABOUT_QUICKMIND).toMatch(/not an inventory/);
  });

  it('knows it can run scheduled tasks, and says so the way the Help guide does', () => {
    // The persona never mentioned tasks, so "what can you do" and "can you…"
    // answers left out a feature the user was paying for.
    expect(QUICKMIND_OVERVIEW).toMatch(/Things you can make from chat: .*scheduled tasks/);
    expect(QUICKMIND_OVERVIEW).toMatch(/Scheduled tasks \(Pro, Max and Bring Your Own\): the user asks once/);
    expect(QUICKMIND_OVERVIEW).toMatch(/You make, list, pause, move and stop them from chat/);
    expect(QUICKMIND_GUIDE).toMatch(/SCHEDULED TASKS \(Pro, Max and Bring Your Own\)/);
    // The numbers match the plans and the Help guide (help-content.js).
    expect(QUICKMIND_GUIDE).toContain('10 on Pro and Bring Your Own, 25 on Max. Free does not include tasks.');
    expect(QUICKMIND_GUIDE).toContain('Run now works 3 times a day for each task');
    expect(QUICKMIND_GUIDE).toContain('Updates are kept for 90 days.');
    expect(QUICKMIND_GUIDE).toContain('Notes, Tasks, QuickDot');
    expect(QUICKMIND_GUIDE).toContain('no memory and no scheduled tasks');
    expect(QUICKMIND_GUIDE).toMatch(/A scheduled task that runs more than once a day, or sends its updates by email or text/);
    expect(ANSWERING_ABOUT_QUICKMIND).toContain('reminders, emails and scheduled tasks');
    expect(ANSWERING_ABOUT_QUICKMIND).toContain('(a reminder, a note, a file, an email, a scheduled task)');
    for (const q of ['how do I make a task?', 'can you check flight prices every morning?', 'can you run a task on a schedule']) {
      expect(isAboutQuickMind(q), q).toBe(true);
    }
  });

  it('one set of task rules in the live prompt, including how to answer "what tasks do I have"', () => {
    const eng = src('actionEngine.js');
    expect(eng).toMatch(/const SCHEDULED_TASKS_RULES = `SCHEDULED TASKS — the user can give you a standing task/);
    // One system prompt, COMBINED_SYSTEM_PROMPT, for first turns and follow-ups (ADR 0033).
    expect(eng.match(/\$\{SCHEDULED_TASKS_RULES\}/g)).toHaveLength(1);
    const rules = eng.slice(eng.indexOf('const SCHEDULED_TASKS_RULES = `'), eng.indexOf('`;', eng.indexOf('const SCHEDULED_TASKS_RULES = `')));
    expect(rules).toMatch(/"What tasks do I have\?".*answer from that block, never with a web search \(SEARCH:none\)/);
    expect(rules).toMatch(/If the block says they have none, say so and offer to set one up/);
    expect(rules).toContain('[TASK]{');
    expect(rules).toContain('[TASK_STOP]');
    expect(rules).toContain('[TASK_UPDATE]');
  });

  it('the live prompt uses it, and the full guide rides only on questions about QuickMind', async () => {
    const eng = src('actionEngine.js');
    expect(eng.match(/\$\{QUICKMIND_OVERVIEW\}/g)).toHaveLength(1);
    expect(eng.match(/\$\{ANSWERING_ABOUT_QUICKMIND\}/g)).toHaveLength(1);
    expect(eng).toMatch(/return isAboutQuickMind\(text\) \? `\$\{prompt\}\\n\\n\$\{QUICKMIND_GUIDE\}` : prompt;/);
    // A company's member gets the same prompt in their company's name (ADR 0037).
    expect(eng).toMatch(/const systemPrompt = companyPrompt\(withGuide\(livePrompt\(routingOpts\), command\), routingOpts\.companyName\)/);
    expect(eng).toMatch(/const convSystemPrompt = companyPrompt\(withGuide\(livePrompt\(routingOpts\), newCommand\), routingOpts\.companyName\)/);
    expect(typeof processCommandStream).toBe('function');
  });
});

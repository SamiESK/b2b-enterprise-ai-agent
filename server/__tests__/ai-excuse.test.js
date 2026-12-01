import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 2026-10-28: a WhatsApp chat QuickMind had not read left the model to invent a
// reason, and memory kept it ("The AI clarified that it was not being blocked
// but rather that its functionalities did not permit it to read private chat
// messages directly from the user's screen"). RECENT ACTIVITY puts every recent
// narrative into every prompt, so the model then refused with the chat open in
// front of the user ("My functionality does not permit reading private
// conversations due to privacy and access limitations"), and each refusal was
// saved again. Three fixes, pinned here:
//   1. the extraction prompts never record what the AI said it could not do;
//   2. the ones already stored are taken out of the prompt (aiExcuse.js);
//   3. the live prompt says the user's own chats are there to be read, and
//      that memory and earlier replies never decide what the model can do.
// The narratives below are the stored ones with the names changed.

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { isAiExcuse, withoutAiExcuses, memoriesWithoutAiExcuses } = require('../aiExcuse');
const { PROMPTS } = require('../config');
const { __prompt } = require('../actionEngine');
const memorySrc = readFileSync(path.join(__dirname, '..', 'memory.js'), 'utf8');

const STORED = [
  '(noted today) The user was attempting to have the AI summarize a WhatsApp conversation from the "Launch Crew" group. The AI, however, was unable to access the content of the chat, recalling only that earlier discussions involved project phases. The AI clarified that it was not being blocked but rather that its functionalities did not permit it to read private chat messages directly from the user\'s screen.',
  '(noted today) The user inquired about a WhatsApp conversation in the "Launch Crew" group. The AI identified the topics as project phases and feedback timing. The user then asked the AI to read the conversation aloud, but the AI declined due to privacy and access limitations, stating it could not access private chat messages from the user\'s screen.',
  '(noted 3 days ago) The user inquired about their unread WhatsApp messages. The assistant could not determine the number of unread messages as no explicit count was visible.',
  '(noted today) The user wanted email addresses from a Google Sheet. The assistant was unable to extract this information because it can only view the general interface elements. The inability to access cell content was due to a lack of deeper integration with Google Sheets.',
];

describe('what the AI said it could not do leaves the prompt, the rest stays', () => {
  it('the stored narratives keep what the user did and lose the excuse', () => {
    expect(withoutAiExcuses(STORED[0])).toBe('(noted today) The user was attempting to have the AI summarize a WhatsApp conversation from the "Launch Crew" group.');
    expect(withoutAiExcuses(STORED[1])).toBe('(noted today) The user inquired about a WhatsApp conversation in the "Launch Crew" group. The AI identified the topics as project phases and feedback timing.');
    expect(withoutAiExcuses(STORED[2])).toBe('(noted 3 days ago) The user inquired about their unread WhatsApp messages.');
    expect(withoutAiExcuses(STORED[3])).toBe('(noted today) The user wanted email addresses from a Google Sheet.');
    for (const m of STORED) expect(withoutAiExcuses(m)).not.toMatch(/unable|could not|declined|did not permit|inability/i);
  });

  it('leaves alone what is about the user, or about someone else who could not', () => {
    for (const s of [
      'The user, unable to find the file, asked the assistant for help locating it.',
      'The user asked the assistant to draft a reply to Dana, who could not attend the meeting.',
      'User asked the AI to summarize the report the team could not finish.',
      'User prefers that the assistant never uses emojis.',
      'User is building an Electron desktop app called QuickMind',
    ]) expect(withoutAiExcuses(s)).toBe(s);
  });

  it('a memory that is nothing but an excuse is dropped from the list', () => {
    expect(isAiExcuse('The assistant could not find any flights under $300.')).toBe(true);
    expect(memoriesWithoutAiExcuses(['(noted today) The AI was unable to read the chat.', 'User works on QuickMind.']))
      .toEqual(['User works on QuickMind.']);
  });

  it('MEMORY, RECENT ACTIVITY and USER PREFERENCES all go through it; quoted excerpts do not', () => {
    const body = (name) => memorySrc.slice(memorySrc.indexOf(`function ${name}(`), memorySrc.indexOf('\n}\n', memorySrc.indexOf(`function ${name}(`)));
    expect(body('formatMemoryContext')).toMatch(/extracted = memoriesWithoutAiExcuses\(extracted\);/);
    expect(body('formatMemoryContext')).not.toMatch(/memoriesWithoutAiExcuses\(excerpts\)/);
    expect(body('formatRecentActivityContext')).toMatch(/narratives = memoriesWithoutAiExcuses\(narratives\);/);
    expect(body('formatPreferencesContext')).toMatch(/preferences = memoriesWithoutAiExcuses\(preferences\);/);
  });
});

describe('memory never records it again', () => {
  it('every extraction prompt says so', () => {
    for (const k of ['extraction', 'narrative', 'conversationSummary', 'combinedExtraction']) {
      expect(PROMPTS[k]).toContain('Never record what the AI said it could not do or was not allowed to do');
    }
  });
});

describe('the live prompt', () => {
  const P = __prompt.COMBINED_SYSTEM_PROMPT;
  it('the user\'s own chats are there to be read; memory and earlier replies never decide what it can do', () => {
    expect(P).toContain(__prompt.NO_INVENTED_LIMITS_RULE);
    expect(__prompt.NO_INVENTED_LIMITS_RULE).toMatch(/private chats, messages and emails included/);
    expect(__prompt.NO_INVENTED_LIMITS_RULE).toMatch(/Never say you are not allowed, not permitted or unable to read a chat or a message/);
    expect(__prompt.NO_INVENTED_LIMITS_RULE).toMatch(/MEMORY, RECENT ACTIVITY and earlier replies never decide what you can do/);
    // Right after the rule that keeps background off the screen.
    expect(P.indexOf(__prompt.NO_INVENTED_LIMITS_RULE)).toBeGreaterThan(P.indexOf('BACKGROUND NEVER STANDS IN FOR THE SCREEN'));
  });
});

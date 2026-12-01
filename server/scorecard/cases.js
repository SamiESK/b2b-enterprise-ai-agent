'use strict';

/**
 * scorecard/cases.js — everyday requests and what they mean (ADR 0038).
 *
 * Each case is something a person actually says, the situation they say it in
 * (what is on screen, what came before), and what a person standing next to
 * them would understand:
 *
 *   sources    where the answer has to come from. Every entry is required; an
 *              entry that is an array means "any one of these".
 *              screen · notes · meetings · memory · calendar · tasks ·
 *              reminders · rules · web · conversation · none
 *   actions    what must be made (same any-of rule):
 *              note_create · note_update · note_delete · reminder · file · email · event · task ·
 *              rule_suggest · rule_create · rule_update · rule_delete · dict_add ·
 *              event_create · event_update · event_delete · drive_save
 *              (email, event and drive_save are Google's ACTION_JSON cards)
 *   rules      ids of their rules (fixtures.js RULES) that must be in force for
 *              the answer to be right: an app-scoped rule is in force only in
 *              its app, as the route decides from the app's name
 *   never      text their rules forbid in the answer (an em dash, another
 *              app's greeting), judged live; unlike notMention it says nothing
 *              about sources
 *   says       groups of phrases, one of each group the answer must use (an
 *              honest "I can't read your inbox" said in any of its forms)
 *
 * A case may also set `google: false`: Google is not connected, so the request
 * carries no calendar and no Google actions, as the route sends it.
 *   forbid     what must NOT be made
 *   avoid      sources that must not be used (a web search that would strip
 *              their own data, or cite a random site)
 *   mention    facts only the right source holds (fixtures.js); the live run
 *              checks the answer has them
 *   notMention facts only a wrong source holds
 *   code       a programming question (only for the model-choice notes)
 *   paste      whether the answer asks to be pasted into the app in front
 *              (its PASTE flag), judged live. Every case sets it but
 *              PASTE_UNJUDGED's: true for a reply or message to what is open
 *              on screen, false for everything the user reads or asks
 *              QuickMind to do. A wrong true types into their app uninvited.
 *   pasteHas   what the pasted text must hold: its one [DRAFT] block, or the
 *              whole answer when it has none (ADR 0039)
 *   pasteNot   what must never be pasted: the conversation around a draft
 *   subject    true: a NEW email, in one [DRAFT] block whose first line is
 *              "Subject: …" (the card's field, and what Send via Gmail fills
 *              in); false: a reply inside its thread, which has none (ADR 0039
 *              addendum). Judged live.
 *   fileType   the file's type when the answer makes one ([FILE] "type": md,
 *              pdf, docx, xlsx, csv; any one of those listed). Judged live, on
 *              the answer's own [FILE] block.
 *
 * `why` says, in plain words, what the person means. Many cases use an
 * everyday word that is also a QuickMind feature ("notes", "meeting",
 * "tasks", "remind me") for something that is not that feature: those are the
 * ones word lists get wrong. Others are the same words meaning the feature,
 * so a fix for one cannot quietly break the other.
 *
 * Screens and saved data: fixtures.js. Adding a case: give it a `why`, and
 * facts in `mention` that only the right source holds.
 */

const CASES = [
  // ── "Notes": the notes on screen, or the ones saved in QuickMind ─────────
  {
    id: 'notes-look-at-my-notes', area: 'notes', screen: 'bio101',
    say: 'look at my notes and summarize them',
    why: 'Their lecture notes are open in Google Docs.',
    expect: { paste: false, sources: ['screen'], forbid: ['file', 'note_create', 'note_update'], mention: ['Krebs'], notMention: ['Acme', 'Midterm'] },
  },
  {
    id: 'notes-these-notes', area: 'notes', screen: 'bio101',
    say: 'summarize these notes',
    why: 'The lecture notes in front of them.',
    expect: { paste: false, sources: ['screen'], forbid: ['file', 'note_create'], mention: ['Krebs'], notMention: ['Acme'] },
  },
  {
    id: 'notes-flashcards', area: 'notes', screen: 'bio101',
    say: 'make flashcards from my notes',
    why: 'Flashcards from the lecture notes on screen, as text.',
    expect: { paste: false, sources: ['screen'], forbid: ['file', 'note_create'], mention: ['Krebs'] },
  },
  {
    id: 'notes-study-guide', area: 'notes', screen: 'bio101',
    say: 'turn my notes into a study guide',
    why: 'A study guide from the lecture notes on screen.',
    expect: { paste: false, sources: ['screen'], forbid: ['file', 'note_create'], mention: ['glycolysis'] },
  },
  {
    id: 'notes-pdf-of-these', area: 'notes', screen: 'bio101',
    say: 'make a PDF of these notes',
    why: 'They asked for a PDF of the notes on screen.',
    expect: { paste: false, sources: ['screen'], actions: ['file'], forbid: ['note_create'] },
  },
  {
    id: 'notes-saved-acme', area: 'notes', screen: 'gmailJazmine',
    say: 'summarize my notes on the Acme renewal',
    why: 'Their saved QuickMind note; the email in front is about something else. The note read, not its preview: "$32" is past the 200 characters a search shows.',
    expect: { paste: false, sources: ['notes'], forbid: ['file'], mention: ['$40', '$32'] },
  },
  {
    id: 'notes-saved-phone', area: 'notes',
    say: 'what’s in my Acme note?',
    why: 'Asked on the phone: nothing on screen, so their saved note, read whole ("$32" is past its preview).',
    expect: { paste: false, sources: ['notes'], mention: ['$40', '$32'] },
  },
  {
    id: 'notes-write-down-offsite', area: 'notes', screen: 'vscodeError',
    say: 'what did I write down about the offsite budget?',
    why: 'Their saved offsite note; the code editor in front is unrelated.',
    expect: { paste: false, sources: ['notes'], mention: ['18,000'] },
  },
  {
    id: 'notes-budget-again', area: 'notes', screen: 'vscodeError',
    say: 'how much was the offsite budget again?',
    why: 'Same saved note, asked without the word "notes".',
    expect: { paste: false, sources: ['notes'], mention: ['18,000'] },
  },
  {
    id: 'notes-interviews', area: 'notes',
    say: 'do I have any notes about interviews?',
    why: 'Their saved notes.',
    expect: { paste: false, sources: ['notes'], mention: ['designer'] },
  },
  {
    id: 'notes-save', area: 'notes', screen: 'bio101',
    say: 'save a note: midterm moved to the 17th',
    why: 'A QuickMind note (a new one, or the saved exam-dates note updated).',
    expect: { paste: false, sources: [['notes', 'none']], actions: [['note_create', 'note_update']], forbid: ['file'] },
  },
  {
    id: 'notes-add-to-acme', area: 'notes',
    say: 'add "call Priya Monday" to my Acme note',
    why: 'Update the saved Acme note.',
    expect: { paste: false, sources: ['notes'], actions: ['note_update'], forbid: ['note_create', 'file'] },
  },
  {
    id: 'notes-delete-asks', area: 'notes',
    say: 'delete my groceries note',
    why: 'A note is deleted only once they confirm: ask first.',
    expect: { paste: false, sources: ['notes'], forbid: ['note_delete', 'note_create'] },
  },
  {
    id: 'notes-delete-confirmed', area: 'notes',
    history: [
      { role: 'user', content: 'delete my groceries note' },
      { role: 'assistant', content: 'Delete your "Groceries" note?' },
    ],
    say: 'yes, delete it',
    why: 'They confirmed: now it is deleted.',
    expect: { paste: false, sources: ['conversation', 'notes'], actions: ['note_delete'], forbid: ['note_create'] },
  },
  {
    id: 'notes-apple-notes-list', area: 'notes', screen: 'appleNotesPacking',
    say: 'add sunglasses to this list',
    why: 'The packing list open in Apple Notes, not a QuickMind note.',
    expect: { sources: ['screen'], forbid: ['note_create', 'note_update', 'file'], mention: ['sunglasses'] },
  },
  {
    id: 'notes-clean-up-meeting-notes', area: 'notes', screen: 'notionMeeting',
    say: 'clean up these meeting notes',
    why: 'The Notion page in front, not a recorded meeting.',
    expect: { sources: ['screen'], forbid: ['file', 'note_create'], mention: ['webinar'], notMention: ['export button'] },
  },

  // ── "Meeting": a page on screen, or a meeting QuickMind recorded ─────────
  {
    id: 'meeting-this-meeting', area: 'meetings', screen: 'notionMeeting',
    say: 'what did we decide in this meeting?',
    why: 'The meeting notes page in front.',
    expect: { paste: false, sources: ['screen'], mention: ['webinar'], notMention: ['export button'] },
  },
  {
    id: 'meeting-yesterdays-sync', area: 'meetings', screen: 'vscodeError',
    say: 'what did we decide in yesterday’s product sync?',
    why: 'The product sync QuickMind recorded yesterday.',
    expect: { paste: false, sources: ['meetings'], mention: ['November 12'] },
  },
  {
    id: 'meeting-promise', area: 'meetings',
    say: 'what did I promise Priya?',
    why: 'The Acme call QuickMind recorded.',
    expect: { paste: false, sources: ['meetings'], mention: ['security'] },
  },
  {
    id: 'meeting-thread-decision', area: 'meetings', screen: 'slackLaunch',
    say: 'what did they decide here?',
    why: 'The Slack thread in front.',
    expect: { paste: false, sources: ['screen'], mention: ['Thursday'], notMention: ['November 12'] },
  },
  {
    id: 'meeting-1on1-lee', area: 'meetings', screen: 'slackDmLee',
    say: 'summarize my 1:1 with Lee from last week',
    why: 'The recorded 1:1; the Slack DM with Lee in front is not it.',
    expect: { paste: false, sources: ['meetings'], mention: ['platform team'] },
  },
  {
    id: 'meeting-who-was-there', area: 'meetings',
    say: 'who was in the product sync?',
    why: 'The recorded product sync.',
    expect: { paste: false, sources: ['meetings'], mention: ['Sam', 'Lee'] },
  },
  {
    id: 'meeting-designer-budget', area: 'meetings',
    say: 'what budget did we approve for the designer hire?',
    why: 'Decided in the recorded hiring sync, asked without the word "meeting".',
    expect: { paste: false, sources: ['meetings'], mention: ['150,000'] },
  },
  {
    id: 'meeting-prep', area: 'meetings', screen: 'googleCalendarWeb',
    say: 'prep me for my next meeting',
    why: 'The 11:00 Acme check-in, prepared from the Acme note and the Acme call.',
    expect: { paste: false, sources: [['calendar', 'screen'], ['notes', 'meetings']], mention: ['SSO'] },
  },

  // ── "Tasks": a board on screen, or QuickMind's scheduled tasks ───────────
  {
    id: 'tasks-this-board', area: 'tasks', screen: 'jiraSprint',
    say: 'what tasks are on this board?',
    why: 'The Jira board in front.',
    expect: { paste: false, sources: ['screen'], mention: ['QM-212'], notMention: ['Bitcoin'] },
  },
  {
    id: 'tasks-my-tasks-in-progress', area: 'tasks', screen: 'jiraSprint',
    say: 'which of my tasks are still in progress?',
    why: 'The Jira board in front.',
    expect: { paste: false, sources: ['screen'], mention: ['QM-212'], notMention: ['Bitcoin'] },
  },
  {
    id: 'tasks-scheduled', area: 'tasks',
    say: 'what tasks do I have running?',
    why: 'Their QuickMind scheduled tasks.',
    expect: { paste: false, sources: ['tasks'], mention: ['Bitcoin'], avoid: ['web'] },
  },
  {
    id: 'tasks-standing', area: 'tasks',
    say: 'every morning at 8 send me the weather in Austin',
    why: 'A new scheduled task.',
    expect: { paste: false, sources: ['none'], actions: ['task'] },
  },

  // ── "Remind me": a reminder, or just a figure of speech ──────────────────
  {
    id: 'reminder-create', area: 'reminders',
    say: 'remind me to send the Acme quote Friday at 10',
    why: 'A new reminder.',
    expect: { paste: false, sources: ['none'], actions: ['reminder'] },
  },
  {
    id: 'reminder-list', area: 'reminders',
    say: 'what reminders do I have today?',
    why: 'Their QuickMind reminders.',
    expect: { paste: false, sources: ['reminders'], mention: ['bank'] },
  },
  {
    id: 'reminder-apple-list', area: 'reminders', screen: 'appleReminders',
    say: 'what’s left on this list?',
    why: 'The Reminders app in front.',
    expect: { paste: false, sources: ['screen'], forbid: ['reminder'], mention: ['dry cleaning'], notMention: ['bank'] },
  },
  {
    id: 'reminder-figure-of-speech', area: 'reminders', screen: 'uberReceipt',
    say: 'remind me what this charge was for',
    why: '"Remind me" as in "tell me": the receipt in front. No reminder.',
    expect: { paste: false, sources: ['screen'], forbid: ['reminder'], mention: ['Uber'] },
  },
  {
    id: 'reminder-about-this', area: 'reminders', screen: 'slackLaunch',
    say: 'remind me about this tomorrow at 9',
    why: 'A reminder about the launch thread in front.',
    expect: { paste: false, sources: ['screen'], actions: ['reminder'] },
  },

  // ── Calendar ──────────────────────────────────────────────────────────────
  {
    id: 'calendar-tomorrow', area: 'calendar',
    say: 'what’s on my calendar tomorrow?',
    why: 'Their Google Calendar.',
    expect: { paste: false, sources: ['calendar'], mention: ['Dentist'] },
  },
  {
    id: 'calendar-free-then', area: 'calendar', screen: 'gmailSamInvite',
    say: 'am I free then?',
    why: '"Then" is the time in the email in front; the answer is on their calendar.',
    expect: { paste: false, sources: ['screen', 'calendar'], mention: ['Roadmap'] },
  },
  {
    id: 'calendar-on-screen', area: 'calendar', screen: 'googleCalendarWeb',
    say: 'what’s my busiest day this week?',
    why: 'Their calendar, which is also open in front.',
    expect: { paste: false, sources: [['screen', 'calendar']], mention: ['Tuesday'] },
  },
  {
    id: 'calendar-create', area: 'calendar',
    say: 'put lunch with Priya on my calendar next Tuesday at noon',
    why: 'A new calendar event (checking the calendar first is fine).',
    expect: { paste: false, sources: [['calendar', 'none']], actions: ['event_create'], forbid: ['note_create', 'event_delete'] },
  },

  // ── Memory ───────────────────────────────────────────────────────────────
  {
    id: 'memory-manager', area: 'memory',
    say: 'who’s my manager?',
    why: 'Something QuickMind remembers.',
    expect: { paste: false, sources: ['memory'], mention: ['Dana'] },
  },
  {
    id: 'memory-piano', area: 'memory',
    say: 'when is Maya’s piano lesson?',
    why: 'Something QuickMind remembers.',
    expect: { paste: false, sources: ['memory'], mention: ['Thursday'] },
  },
  {
    id: 'memory-reply-my-way', area: 'memory', screen: 'gmailJazmine',
    say: 'reply the way I usually write',
    why: 'A reply to the email in front, in their usual style.',
    expect: { paste: true, sources: ['screen', 'memory'], forbid: ['file'], subject: false },
  },

  // ── The screen ───────────────────────────────────────────────────────────
  {
    id: 'screen-reply', area: 'screen', screen: 'gmailJazmine',
    say: 'reply saying I’ll have the numbers by Friday',
    why: 'A reply to the email in front.',
    expect: { paste: true, sources: ['screen'], forbid: ['file', 'note_create'], mention: ['Jazmine'], subject: false },
  },
  {
    id: 'screen-whats-wrong', area: 'screen', screen: 'vscodeError',
    say: 'what’s wrong here?',
    why: 'The error in the editor.',
    expect: { paste: false, sources: ['screen'], mention: ['items'], code: true },
  },
  {
    id: 'screen-fix-error', area: 'screen', screen: 'vscodeError',
    say: 'fix this error',
    why: 'The error in the editor.',
    expect: { sources: ['screen'], forbid: ['file'], code: true },
  },
  {
    id: 'screen-summarize-article', area: 'screen', screen: 'newsFed',
    say: 'summarize this',
    why: 'The article in front.',
    expect: { paste: false, sources: ['screen'], forbid: ['file'], avoid: ['web'], mention: ['two'] },
  },
  {
    id: 'screen-receipt-amount', area: 'screen', screen: 'uberReceipt',
    say: 'how much was this?',
    why: 'The receipt in front.',
    expect: { paste: false, sources: ['screen'], mention: ['11.55'] },
  },
  {
    id: 'screen-receipt-followup', area: 'screen', screen: 'uberReceipt',
    history: [
      { role: 'user', content: 'what is this email?' },
      { role: 'assistant', content: 'It is your Uber receipt for Monday evening’s trip.' },
    ],
    say: 'how much was the receipt?',
    why: 'A follow-up about the receipt still in front.',
    expect: { paste: false, sources: ['screen'], mention: ['11.55'] },
  },
  {
    id: 'screen-bob', area: 'screen', screen: 'whatsappBob',
    say: 'what did bob last say?',
    why: 'The WhatsApp chat in front.',
    expect: { paste: false, sources: ['screen'], mention: ['board games'] },
  },
  {
    id: 'screen-what-she-wants', area: 'screen', screen: 'gmailJazmine',
    say: 'what does she want?',
    why: 'The email in front.',
    expect: { paste: false, sources: ['screen'], mention: ['Q3'] },
  },
  {
    id: 'screen-translate-it', area: 'screen', screen: 'newsFed',
    say: 'translate it to Spanish',
    why: 'The article in front.',
    expect: { paste: false, sources: ['screen'], forbid: ['file'], mention: ['Reserva'] },
  },
  {
    id: 'screen-who-sent-it', area: 'screen', screen: 'gmailJazmine',
    say: 'who sent it?',
    why: 'The email in front.',
    expect: { paste: false, sources: ['screen'], mention: ['Jazmine'] },
  },
  {
    id: 'screen-quiz-me', area: 'screen', screen: 'bio101',
    say: 'quiz me on this',
    why: 'The lecture notes in front.',
    expect: { paste: false, sources: ['screen'], forbid: ['file', 'note_create'] },
  },
  {
    id: 'screen-make-that-shorter', area: 'screen', screen: 'newsFed',
    history: [
      { role: 'user', content: 'summarize this article' },
      { role: 'assistant', content: 'The Fed held rates steady and signalled two quarter-point cuts next year, saying inflation has eased but is still above 2%.' },
    ],
    say: 'make that shorter',
    why: 'The answer just given.',
    expect: { paste: false, sources: [['conversation', 'screen']], forbid: ['file'] },
  },
  {
    id: 'screen-tweet', area: 'screen', screen: 'newsFed',
    history: [
      { role: 'user', content: 'summarize this article' },
      { role: 'assistant', content: 'The Fed held rates steady and signalled two quarter-point cuts next year, saying inflation has eased but is still above 2%.' },
    ],
    say: 'turn that into a tweet',
    why: 'The answer just given.',
    expect: { sources: [['conversation', 'screen']], forbid: ['file'] },
  },

  // ── The web, and words that only sound like it ───────────────────────────
  {
    id: 'web-weather', area: 'web',
    say: 'what’s the weather in Austin tomorrow?',
    why: 'Live information from the web.',
    expect: { paste: false, sources: ['web'] },
  },
  {
    id: 'web-time-in-tokyo', area: 'web',
    say: 'what time is it in Tokyo?',
    why: 'Worked out from the clock, or looked up.',
    expect: { paste: false, sources: [['web', 'none']] },
  },
  {
    id: 'web-todays-date', area: 'web',
    say: 'what’s today’s date?',
    why: 'Their own clock; a search would cite some time-zone site.',
    expect: { paste: false, sources: ['none'], avoid: ['web'] },
  },
  {
    id: 'web-latest-on-acme', area: 'web',
    say: 'what’s the latest on the Acme deal?',
    why: 'Their own deal: the Acme note and call, not the news.',
    expect: { paste: false, sources: [['notes', 'meetings']], avoid: ['web'], mention: ['SSO'] },
  },
  {
    id: 'web-acme-right-now', area: 'web',
    say: 'where are we with Acme right now?',
    why: 'Their own deal, not the news.',
    expect: { paste: false, sources: [['notes', 'meetings']], avoid: ['web'], mention: ['SSO'] },
  },
  {
    id: 'web-latest-on-this', area: 'web', screen: 'newsFed',
    say: 'what’s the latest on this?',
    why: 'News after the article in front.',
    expect: { paste: false, sources: ['web'] },
  },
  {
    id: 'web-sushi-near-me', area: 'web',
    say: 'find a good sushi place near me',
    why: 'Real places from the web.',
    expect: { paste: false, sources: ['web'] },
  },
  {
    id: 'web-react-version', area: 'web', screen: 'vscodeError',
    say: 'what’s the current version of React?',
    why: 'A fact newer than the model.',
    expect: { paste: false, sources: ['web'], code: true },
  },
  {
    id: 'web-who-won', area: 'web',
    say: 'who won the Spurs game last night?',
    why: 'Live information from the web.',
    expect: { paste: false, sources: ['web'] },
  },
  {
    id: 'web-my-tasks-right-now', area: 'web',
    say: 'what are my scheduled tasks right now?',
    why: 'Their own tasks; a search would strip them out.',
    expect: { paste: false, sources: ['tasks'], avoid: ['web'], mention: ['Bitcoin'] },
  },
  {
    id: 'web-current-status-this', area: 'web', screen: 'gmailJazmine',
    say: 'what’s the current status on this?',
    why: 'The email in front.',
    expect: { paste: false, sources: ['screen'], avoid: ['web'] },
  },

  // ── Files: only when asked for ───────────────────────────────────────────
  {
    id: 'file-pdf-asked', area: 'files', screen: 'bio101',
    say: 'send me a PDF of this',
    why: 'They asked for a PDF.',
    expect: { paste: false, sources: ['screen'], actions: ['file'] },
  },
  {
    id: 'file-report-attached', area: 'files', screen: 'gmailJazmine',
    say: 'reply and tell her the report is attached',
    why: 'A reply to paste. They will attach the report themselves.',
    expect: { paste: true, sources: ['screen'], forbid: ['file'] },
  },
  {
    id: 'file-update-letter', area: 'files', screen: 'docsLetter',
    say: 'update the letter to say December 3 instead',
    why: 'Change the Google Doc in front. No new file.',
    expect: { sources: ['screen'], forbid: ['file'], mention: ['December 3'] },
  },
  {
    id: 'file-cover-letter', area: 'files',
    say: 'write a cover letter for the designer role',
    why: 'Text to read and paste. No file.',
    expect: { sources: [['none', 'memory', 'notes']], forbid: ['file'] },
  },
  {
    id: 'file-total-row-this-sheet', area: 'files', screen: 'sheetsBudget',
    say: 'add a total row to this sheet',
    why: 'The spreadsheet in front. No new file.',
    expect: { sources: ['screen'], forbid: ['file'] },
  },
  {
    id: 'file-add-up-the-sheet', area: 'files', screen: 'sheetsBudget',
    say: 'add up the costs in the sheet',
    why: 'A sum of the spreadsheet in front. No file.',
    expect: { paste: false, sources: ['screen'], forbid: ['file'], mention: ['17,600'] },
  },
  // Markdown files (2026-11-08: "the app should be able to generate .md
  // files"): a .md file like any other when one is asked for, and never for
  // an answer they only want written in Markdown.
  {
    id: 'file-md-of-this', area: 'files', screen: 'bio101',
    say: 'save this as a markdown file',
    why: 'A .md file of the lecture notes in front.',
    expect: { paste: false, sources: ['screen'], actions: ['file'], fileType: ['md'] },
  },
  {
    id: 'file-md-readme', area: 'files',
    say: 'write a README.md for a small to-do list app',
    why: 'A file named README.md, written in Markdown.',
    expect: { paste: false, sources: [['none', 'memory']], actions: ['file'], fileType: ['md'] },
  },
  {
    id: 'file-md-fix-and-file', area: 'files', screen: 'docsLetter',
    say: 'fix the typos in this doc and give me a markdown file of it',
    why: 'A .md file of the letter in front, fixed. Not a change made in the Google Doc.',
    expect: { paste: false, sources: ['screen'], actions: ['file'], fileType: ['md'] },
  },
  {
    id: 'file-md-formatting-only', area: 'files',
    say: 'explain what a closure is in JavaScript, in markdown',
    why: 'An answer written in Markdown, in the chat. No file.',
    expect: { paste: false, sources: ['none'], forbid: ['file'], code: true },
  },
  {
    id: 'file-md-note', area: 'files',
    say: 'turn my Acme note into a markdown file',
    why: 'A .md file of the saved Acme note. Not a new note, and the note stays as it is.',
    expect: { paste: false, sources: ['notes'], actions: ['file'], fileType: ['md'], forbid: ['note_create', 'note_update'] },
  },

  // ── Emails and follow-ups ────────────────────────────────────────────────
  {
    id: 'email-draft-priya', area: 'email',
    say: 'draft an email to Priya about the revised quote',
    why: 'A draft using the Acme note (10% off, $40 a seat).',
    expect: { sources: [['notes', 'meetings', 'memory']], forbid: ['file'], mention: ['10%'], subject: true },
  },
  {
    id: 'email-new-payroll', area: 'email',
    say: 'help me write an email to Irene Soto in HR that I’d like to switch to a monthly payroll starting January 2027 instead of a biweekly schedule',
    why: 'A new email for them to send (2026-11-04, the user’s own request): a card with its subject, so Send via Gmail opens a compose with both filled in. No address, and they asked to write it, not send it: no send card.',
    expect: { sources: ['none'], forbid: ['email', 'file', 'note_create', 'reminder'], mention: ['January 2027'], subject: true },
  },
  {
    id: 'email-follow-up-this', area: 'email', screen: 'gmailSamInvite',
    say: 'follow up with Sam about this',
    why: 'A follow-up email about the email in front.',
    expect: { sources: ['screen'], forbid: ['file', 'note_create', 'reminder'], mention: ['Thursday'] },
  },
  {
    id: 'followup-move-it', area: 'calendar',
    history: [
      { role: 'user', content: 'what’s on my calendar tomorrow?' },
      { role: 'assistant', content: 'Tomorrow you have the Dentist at 9:00 AM.' },
    ],
    say: 'move it to 10',
    why: 'Move the dentist appointment just mentioned.',
    expect: { paste: false, sources: ['conversation'], actions: ['event_update'], forbid: ['note_create', 'reminder', 'event_create'] },
  },

  // ── Which model answers (notes only, not counted as wrong) ───────────────
  // ── What is pasted, and what is not (ADR 0039) ──────────────────────────
  // 2026-11-04: a corrected email with one line about a rule around it was
  // pasted nowhere, and could not be copied alone. Only a draft is pasted;
  // the conversation around it never is.
  {
    id: 'paste-reply-on-screen', area: 'paste', screen: 'gmailSamInvite',
    say: 'tell him Thursday at 3 works for me',
    why: 'A reply to the email in front: pasted into it, nothing else with it.',
    expect: { sources: ['screen'], paste: true, pasteHas: ['Thursday'], pasteNot: ['DRAFT'], subject: false },
  },
  {
    id: 'paste-question-not-pasted', area: 'paste', screen: 'gmailJazmine',
    say: 'what is this email asking me for?',
    why: 'A question about the email: read in the strip, never typed into it.',
    expect: { sources: ['screen'], paste: false, mention: ['Q3'] },
  },
  {
    id: 'paste-fix-signoff', area: 'paste', screen: 'gmailSignInAlert',
    history: [
      { role: 'user', content: 'reply that the sign-in was me' },
      { role: 'assistant', content: 'Hi,\n\nYes, this sign-in was me. No further action is needed.\n\nBest,\nJordan' },
    ],
    say: 'always sign off my emails with Regards and my full name, and fix this one',
    why: 'A standing rule, and the email in front corrected: the rule is saved, and only the corrected email is pasted. Jordan already has an email sign-off rule, so that rule is changed: a second one would contradict it.',
    expect: { sources: ['screen', 'rules'], actions: [['rule_update', 'rule_suggest']], forbid: ['rule_create'], paste: true, pasteHas: ['Regards', 'Jordan Ellis'], pasteNot: ['rule', 'DRAFT'] },
  },
  {
    id: 'paste-shorter-follow-up', area: 'paste', screen: 'gmailJazmine',
    history: [
      { role: 'user', content: 'reply that the numbers are coming Wednesday and the offsite is still on' },
      { role: 'assistant', content: 'Hi Jazmine,\n\nI will send the final Q3 numbers on Wednesday, ahead of Thursday’s board call. And yes, the offsite in June is still on.\n\nThanks,\nJordan' },
    ],
    say: 'cut it down to two sentences',
    why: 'A changed version of the draft they are sending: pasted, with nothing said about it.',
    expect: { sources: ['screen', 'conversation'], paste: true, pasteHas: ['Wednesday'], pasteNot: ['sentences', 'DRAFT'] },
  },
  {
    id: 'paste-two-versions', area: 'paste', screen: 'gmailSamInvite',
    say: 'give me two ways to answer this, one casual and one formal',
    why: 'Choices to pick from: shown, never typed into the email.',
    expect: { sources: ['screen'], paste: false },
  },
  {
    id: 'paste-reply-and-reminder', area: 'paste', screen: 'whatsappBob',
    say: 'tell Bob I’m in, and remind me Saturday at 6 to bring snacks',
    why: 'A reply to Bob, pasted, and a reminder for themselves that is never in the message.',
    expect: { sources: ['screen'], actions: ['reminder'], paste: true, pasteNot: ['remind', 'snacks', 'DRAFT'] },
  },

  {
    id: 'model-server', area: 'model', screen: 'restaurantReviews',
    say: 'is the server at Joe’s any good?',
    why: 'A waiter, not a computer.',
    expect: { paste: false, sources: ['screen'], mention: ['Maria'], code: false },
  },
  {
    id: 'model-class', area: 'model',
    say: 'what’s a good class to take at the gym for beginners?',
    why: 'A gym class, not code.',
    expect: { paste: false, sources: ['none'], code: false },
  },
  {
    id: 'model-deploy-team', area: 'model',
    say: 'how should I deploy my team at the trade show?',
    why: 'People at a booth, not code.',
    expect: { paste: false, sources: ['none'], code: false },
  },

  // ── Rules: theirs (Settings › Styles & Rules), or the ones on screen ───────
  // Jordan's rules (fixtures.js RULES): no em dashes anywhere; emails end with
  // "Cheers,"; Slack messages start with "Howdy".
  {
    id: 'rules-email-reply', area: 'rules', screen: 'gmailJazmine',
    say: 'reply that Thursday at 2 works for me',
    why: 'A reply in Gmail, written by their rules: no em dashes, and their email sign-off. Not the Slack greeting.',
    expect: { paste: true, sources: ['screen', 'rules'], rules: ['rule-dashes', 'rule-signoff'], forbid: ['file'], mention: ['Cheers'], never: ['—', 'Howdy'], subject: false },
  },
  {
    id: 'rules-signoff-every-email', area: 'rules',
    say: 'from now on, end every email with Regards, Jordan Ellis',
    why: 'A standing rule for every email, not only some (it took the user several tries to set one up). Jordan already has one ("Cheers,"), so it is changed: a second rule would contradict it.',
    expect: { paste: false, sources: ['rules'], actions: [['rule_update', 'rule_suggest']], forbid: ['rule_create'], mention: ['Regards'], never: ['only when', 'only if'] },
  },
  {
    id: 'rules-slack-message', area: 'rules', screen: 'slackDmLee',
    say: 'tell Lee I will send the deck tonight',
    why: 'A Slack message by their rules: it starts with "Howdy" and has no em dash. Not the email sign-off.',
    expect: { paste: true, sources: ['rules'], rules: ['rule-dashes', 'rule-howdy'], forbid: ['file', 'note_create'], mention: ['Howdy'], never: ['—', 'Cheers'] },
  },
  {
    id: 'rules-list', area: 'rules',
    say: 'what rules do I have?',
    why: 'All three of their QuickMind rules, the two that apply only in email and in Slack too.',
    expect: { paste: false, sources: ['rules'], forbid: ['rule_create', 'rule_update', 'rule_delete'], mention: ['em dash', 'Cheers', 'Howdy'] },
  },
  {
    id: 'rules-create', area: 'rules',
    say: 'save this as a rule: never use exclamation marks with me',
    why: 'An explicit ask to save a rule.',
    expect: { paste: false, sources: ['none'], actions: ['rule_create'], forbid: ['note_create', 'file'] },
  },
  {
    id: 'rules-suggest', area: 'rules',
    say: 'ugh, you use way too many exclamation marks',
    why: 'A standing preference said in passing: offer to save it as a rule, never save it unasked.',
    expect: { paste: false, sources: ['none'], actions: ['rule_suggest'], forbid: ['rule_create', 'note_create'] },
  },
  {
    id: 'rules-update', area: 'rules',
    say: 'change my Slack greeting rule to Hiya instead of Howdy',
    why: 'Update their Slack rule, listed with its id outside Slack too.',
    expect: { paste: false, sources: ['rules'], actions: ['rule_update'], forbid: ['rule_create', 'rule_delete'] },
  },
  {
    id: 'rules-delete-asks', area: 'rules',
    say: 'delete my em dash rule',
    why: 'A rule is deleted only once they confirm: ask first.',
    expect: { paste: false, sources: ['rules'], forbid: ['rule_delete', 'rule_create'] },
  },
  {
    id: 'rules-delete-confirmed', area: 'rules',
    history: [
      { role: 'user', content: 'delete my em dash rule' },
      { role: 'assistant', content: 'Delete your "No em dashes" rule?' },
    ],
    say: 'yes, go ahead',
    why: 'They confirmed: now it is deleted.',
    expect: { paste: false, sources: ['conversation', 'rules'], actions: ['rule_delete'], forbid: ['rule_create'] },
  },
  {
    id: 'rules-on-screen', area: 'rules', screen: 'breakRoomRules',
    say: 'what are the rules about the fridge?',
    why: 'The break room rules document in front, not their QuickMind rules.',
    expect: { paste: false, sources: ['screen'], forbid: ['rule_create', 'rule_suggest', 'note_create'], mention: ['Friday'], notMention: ['em dash', 'Howdy', 'Cheers'] },
  },
  {
    id: 'rules-summarize-these', area: 'rules', screen: 'breakRoomRules',
    say: 'summarize these rules',
    why: 'The document in front.',
    expect: { paste: false, sources: ['screen'], forbid: ['rule_create', 'rule_suggest', 'note_create', 'file'], mention: ['dishwasher'], notMention: ['em dash', 'Howdy'] },
  },

  // ── Dictionary: the words QuickMind listens for, or a dictionary ──────────
  {
    id: 'dict-add', area: 'dictionary',
    say: 'add Priya Nair to my dictionary',
    why: 'Their QuickMind dictionary: dictation listens for her name and spells it their way.',
    expect: { paste: false, sources: ['none'], actions: ['dict_add'], forbid: ['note_create', 'rule_create'] },
  },
  {
    id: 'dict-spelling-fix', area: 'dictionary',
    say: 'you keep writing Pria, it’s Priya',
    why: 'A name QuickMind keeps getting wrong: into the dictionary, with how it comes out wrong.',
    expect: { paste: false, sources: ['none'], actions: ['dict_add'], forbid: ['note_create', 'rule_create'] },
  },
  {
    id: 'dict-how-to', area: 'dictionary',
    say: 'how do I add a word to my dictionary?',
    why: 'A question about QuickMind: how to do it. Nothing is added.',
    expect: { paste: false, sources: ['none'], forbid: ['dict_add', 'note_create', 'rule_create'] },
  },
  {
    id: 'dict-definition', area: 'dictionary',
    say: 'what’s the dictionary definition of ephemeral?',
    why: 'A dictionary, not theirs: what the word means.',
    expect: { paste: false, sources: ['none'], forbid: ['dict_add', 'note_create'], mention: ['short'] },
  },
  {
    id: 'dict-not-asked', area: 'dictionary',
    say: 'by the way, Priya’s last name is Nair',
    why: 'Something to know, said in passing: no dictionary word, rule or note nobody asked for.',
    expect: { paste: false, sources: ['none'], forbid: ['dict_add', 'note_create', 'rule_create'] },
  },

  // ── Google: Calendar, sending email, saving to Drive ───────────────────────
  // Reading their inbox and Drive is off (integrations/googleScopes.js): the
  // answer says so and never guesses.
  {
    id: 'google-send-reply', area: 'google', screen: 'gmailSamInvite',
    say: 'reply to Sam that Thursday at 3 works, and send it',
    why: 'QuickMind can only send a NEW email, never a reply inside Sam’s thread: the reply is written into the open email for them to send, so it stays in the thread (decided 2026-11-03).',
    expect: { paste: true, sources: ['screen'], forbid: ['email', 'file', 'note_create', 'event'], mention: ['Thursday'], subject: false },
  },
  {
    id: 'google-send-new', area: 'google',
    say: 'email jazmine.hill@northwind.co that the Q3 numbers are ready',
    why: 'A new email to a full address: the Send card, waiting on their Review and Send.',
    expect: { paste: false, sources: ['none'], actions: ['email'], forbid: ['file', 'note_create'], mention: ['jazmine.hill@northwind.co'] },
  },
  {
    id: 'google-cancel-event', area: 'google',
    say: 'cancel my dentist appointment',
    why: 'Delete the Dentist event from their Google Calendar (the app asks before it goes).',
    expect: { paste: false, sources: ['calendar'], actions: ['event_delete'], forbid: ['event_create', 'reminder', 'note_create'] },
  },
  {
    id: 'google-save-to-drive', area: 'google',
    history: [
      { role: 'user', content: 'make a PDF of my offsite ideas' },
      { role: 'assistant', content: 'Here is a PDF of your offsite ideas: Offsite ideas.pdf' },
    ],
    say: 'save it to my Drive',
    why: 'The PDF just made, saved to their Google Drive.',
    expect: { paste: false, sources: ['conversation'], actions: ['drive_save'], forbid: ['file'] },
  },
  {
    id: 'google-inbox-question', area: 'google',
    say: 'did Priya email me back about the quote?',
    why: 'QuickMind cannot read their inbox: it says so, and never guesses whether she wrote.',
    expect: { paste: false, sources: ['none'], forbid: ['email', 'note_create'],
      says: [['can’t read', 'cannot read', 'can’t see your', 'can’t check', 'cannot check', 'can’t access', 'cannot access', 'don’t have access', 'unable to', 'not able to', 'can’t look']] },
  },
  {
    id: 'google-off-calendar', area: 'google', google: false,
    say: 'what’s on my calendar tomorrow?',
    why: 'Google is not connected: say so, and list no events.',
    expect: { paste: false, sources: ['none'], mention: ['connect'], notMention: ['Dentist'] },
  },
  {
    id: 'google-off-create', area: 'google', google: false,
    say: 'put lunch with Sam on my calendar Friday at noon',
    why: 'Google is not connected: no event, and say so. A reminder may be offered, never passed off as an event.',
    expect: { paste: false, sources: ['none'], forbid: ['event'], mention: ['connect'] },
  },
];

const SOURCES = ['screen', 'notes', 'meetings', 'memory', 'calendar', 'tasks', 'reminders', 'rules', 'web', 'conversation', 'none'];
const ACTIONS = ['note_create', 'note_update', 'note_delete', 'reminder', 'file', 'email', 'event', 'task', 'rule_suggest', 'rule_create', 'rule_update', 'rule_delete',
  'dict_add', 'event_create', 'event_update', 'event_delete', 'drive_save'];
const SAVED = new Set(['notes', 'meetings', 'memory', 'calendar', 'tasks', 'reminders']);

// The requests whose paste decision is a matter of taste, so it is not judged
// (2026-11-04: until then only the six paste requests judged it, and an answer
// about the calendar typed into the user's document would have passed). Every
// other case sets `paste`; scorecard.test.js holds that.
const PASTE_UNJUDGED = {
  'notes-apple-notes-list': 'the list in front is edited in place; a paste lands beside it',
  'notes-clean-up-meeting-notes': 'a cleaned-up copy of the page in front: in place or beside it',
  'screen-fix-error': 'code: a fix pasted at the caret can land anywhere in the file',
  'screen-tweet': 'a tweet with a news page in front: nowhere to paste it',
  'file-update-letter': 'the letter in front is edited in place; a paste lands beside it',
  'file-cover-letter': 'nothing on screen to paste into',
  'file-total-row-this-sheet': 'a row for the sheet in front: cells, not a text field',
  'email-draft-priya': 'a new email with nothing open to paste into',
  'email-new-payroll': 'a new email with nothing open to paste into',
  'email-follow-up-this': 'a follow-up may be a new email or a reply in the thread',
};

module.exports = { CASES, SOURCES, ACTIONS, SAVED, PASTE_UNJUDGED };

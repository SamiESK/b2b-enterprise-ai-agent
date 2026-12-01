/* ══ HELP · RESOURCES CONTENT ══
   What the Help page's Resources links open: the guides (Documentation) and
   the release notes (What's new). Plain data, rendered by help-resources.js,
   so the words can be edited without touching the layout.

   Keep it TRUE: every sentence here describes something the app does today.
   When a feature changes, change its guide in the same commit. */

/** Guides, grouped, in the order a new user meets them.
 *  tone: the guide's colours ('blue' | 'violet' | 'amber' | 'green' | 'teal' |
 *  'rose'), or, for a page that opens with its own banner, that page's name
 *  ('dictionary' | 'snippets' | 'quickdot' | 'rules'): the guide then wears
 *  the page banner's exact gradient and glow (10-help.css). shortcut: which of the user's own shortcuts
 *  the guide shows live ('dictationShortcut' | 'shortcut' | 'quickdot').
 *  steps: [{ t: title, d: detail }]. tryIt: phrases the user can copy.
 *  good: short "good to know" facts. actions: buttons ({ label, go } to a
 *  settings tab, or { label, url }).
 *  steps[].s: the short form a page's welcome banner shows (guide entry
 *  option D: the three steps in the banner, the full guide one click away).
 *  examples: [{ k, v }] shown under examplesTitle (snippet triggers and
 *  their text, rules and their instruction; click to copy v).
 *  demo: which looping illustration the guide opens with (help-resources.js
 *  DEMOS); reduced motion shows its last frame.
 *  feature: the guide is about a feature a company's app leaves out
 *  ('meetings' | 'quickDot', lib/companyFeatures.js): no guide there.
 *  without: { meetings: { …fields } } the guide's words in an app without
 *  that feature (a company's), field for field; docsFor() applies them. */
export const DOCS = [
  {
    id: 'start', group: 'Start here', tone: 'blue', icon: 'spark',
    title: 'Welcome to QuickMind',
    lede: 'Three shortcuts, and it works in every app you use.',
    intro: 'QuickMind sits one shortcut away from whatever you are doing. You never switch to it: talk, and it types; ask, and it answers about the screen in front of you; press record, and your meeting writes itself up.',
    steps: [
      { t: 'Dictate anywhere', d: 'Put the cursor in any text box, press your Dictation shortcut and talk. Clean text appears where you were typing.' },
      { t: 'Ask about your screen', d: 'Press your Ask shortcut and say what you want: “reply to this”, “summarise this page”, “make this a PDF”.' },
      { t: 'Record a meeting', d: 'Start a recording from the pill during any call. Notes, decisions and action items are ready when you press Stop.' },
    ],
    good: [
      'The small pill on your screen is QuickMind: click it to open the strip, or hover for its buttons.',
      'Everything it has done is in this window: Chats, Dictations, Meetings, Notes and Memory in the sidebar.',
      'Nothing is ever sent or changed without your say-so: emails and calendar changes wait for your Send or Confirm.',
    ],
    actions: [{ label: 'See my shortcuts', go: 'shortcuts' }],
    without: {
      meetings: {
        intro: 'QuickMind sits one shortcut away from whatever you are doing. You never switch to it: talk, and it types; ask, and it answers about the screen in front of you.',
        steps: [
          { t: 'Dictate anywhere', d: 'Put the cursor in any text box, press your Dictation shortcut and talk. Clean text appears where you were typing.' },
          { t: 'Ask about your screen', d: 'Press your Ask shortcut and say what you want: “reply to this”, “summarise this page”, “make this a PDF”.' },
        ],
        good: [
          'The small pill on your screen is QuickMind: click it to open the strip, or hover for its buttons.',
          'Everything it has done is in this window: Chats, Dictations, Notes and Memory in the sidebar.',
          'Nothing is ever sent or changed without your say-so: emails and calendar changes wait for your Send or Confirm.',
        ],
      },
    },
  },
  {
    id: 'dictation', group: 'Everyday', tone: 'blue', icon: 'mic', shortcut: 'dictationShortcut',
    title: 'Dictation',
    lede: 'Talk instead of typing, in any app.',
    intro: 'Put the cursor where the text should go, hold your Dictation shortcut and talk. QuickMind types what you said, cleaned up: filler words out, punctuation in, and your own spelling of names kept.',
    steps: [
      { t: 'Start talking', d: 'Hold the shortcut while you speak. For longer dictation, double-tap it: QuickMind keeps listening hands-free.' },
      { t: 'Correct yourself as you go', d: 'Say “actually, make that Thursday” and it fixes the sentence instead of typing both versions.' },
      { t: 'Finish', d: 'Let go (hands-free: press the shortcut once more, or click ✓) and the text lands where your cursor is. Esc throws it away.' },
    ],
    tryIt: ['Tell Dana the contract is signed and I’ll send it over tomorrow', 'Let’s meet Tuesday at three, actually make that Wednesday'],
    good: [
      'Dictionary: add names and terms it gets wrong. It also learns when you fix a dictated word yourself.',
      'Snippets: say a short phrase like “my address” and it types the full text.',
      'Every dictation is kept in Dictations in the sidebar, so you can copy it again later.',
    ],
    actions: [{ label: 'Change the shortcut', go: 'general' }],
  },
  {
    id: 'dictionary', group: 'Everyday', tone: 'dictionary', icon: 'book', demo: 'dictionary',
    title: 'Dictionary',
    lede: 'Teach it the names and words it gets wrong.',
    intro: 'Add a word once (a name, a product, an acronym) and QuickMind listens for it and writes it your way: when you dictate, when you ask it something, and in your meeting transcripts and notes.',
    steps: [
      { t: 'Add the word', s: 'On this page, by asking, or from a fix.', d: 'Three ways: press Add new on the Dictionary page and type it exactly as it should be written, capitals included. Or tell QuickMind “add Priya to my dictionary”. Or select it in a QuickMind window, right-click and choose Add to Dictionary.' },
      { t: 'It listens for it', s: 'When you dictate, ask, or record.', d: 'When you talk, QuickMind tells the speech recognition to expect your words, so it hears “Priya” instead of “Pria”, then writes them with your capitals.' },
      { t: 'Fix it once, and it learns', s: 'See the wrong word, fix it, press Enter.', d: 'When a dictated word comes out wrong, you are the one who spots it: fix it yourself in the text box, then press Enter to send. QuickMind sees the fix and asks “Add it to your dictionary?”. Nothing is added unless you press Add.' },
    ],
    tryIt: ['Add Priya to my dictionary', 'You keep writing Pria, it’s spelled Priya'],
    good: [
      'A word that keeps coming out as something else: turn on Correct a misspelling when you add it and type how it comes out (“cubernetes”). QuickMind writes your word instead.',
      'Learning from a fix needs you to press Enter to send within two minutes of dictating, and on a Mac it needs Accessibility permission so QuickMind can read the text box.',
      'Words marked Auto came from your own fixes.',
      'The free plan holds 5 words. Pro and Max have no limit.',
      'Your words and their spellings are saved to your account, so every computer you sign in on uses them.',
    ],
  },
  {
    id: 'snippets', group: 'Everyday', tone: 'snippets', icon: 'snip', demo: 'snippets',
    title: 'Snippets',
    lede: 'Say a short phrase, get the full text.',
    intro: 'A snippet is a shortcut for text you write often: your address, a scheduling link, a sign-off. Dictate its trigger on its own and QuickMind types the whole text instead.',
    steps: [
      { t: 'Make one', s: 'A trigger, and the text it types.', d: 'Open Snippets and press Add new. Give it a trigger, the short phrase you will say, and the text it should type.' },
      { t: 'Say only the trigger', s: 'On its own, while dictating.', d: 'Press your Dictation shortcut and say just the trigger, for example “my address”. Inside a longer sentence it is typed as you said it.' },
      { t: 'The full text lands', s: 'Where your cursor is, exactly as saved.', d: 'It is typed where your cursor is, exactly as you saved it, line breaks included.' },
    ],
    examplesTitle: 'Examples',
    examples: [
      { k: 'my address', v: '42 Harbour Street, Apt 5\nPortland, OR 97201' },
      { k: 'my calendar link', v: 'Here’s my calendar, pick any time that works: cal.com/alex/30min' },
      { k: 'sign off', v: 'Thanks,\nAlex' },
      { k: 'intro call', v: 'Great to meet you. I’ve put 20 minutes on the calendar for Thursday; the agenda is in the invite. Let me know if another time suits you better.' },
    ],
    good: [
      'Capitals and a full stop at the end don’t matter: “My address.” still matches “my address”.',
      'A trigger that keeps coming out wrong: add it to your Dictionary with Correct a misspelling. That fix happens before the snippet is matched.',
      'Snippets work when you dictate. When you ask QuickMind something, the phrase is read as a normal request.',
      'Snippets are saved to your account, so you need to be online to add one, and every computer you sign in on has them.',
    ],
  },
  {
    id: 'command', group: 'Everyday', tone: 'violet', icon: 'ask', shortcut: 'shortcut',
    title: 'Ask QuickMind',
    lede: 'Ask about what’s on your screen, or have it do the task.',
    intro: 'Press your Ask shortcut and say what you want, or type it in the strip that opens. QuickMind reads the window you are looking at (an email, a document, a web page), so you never have to copy and paste anything into it.',
    steps: [
      { t: 'Ask about what you see', d: 'It reads the active window. Select text first to ask about just that part.' },
      { t: 'Point it somewhere else', d: 'Use the + in the strip to pick another app or browser tab, or attach a file.' },
      { t: 'Let it do the work', d: 'Ask for a reply, a rewrite, a summary, a file (PDF, Word, Excel, CSV or Markdown), a reminder, or an email. One card shows each thing it made, with its own buttons.' },
    ],
    tryIt: ['Reply to this and say yes to Thursday', 'Summarise this page in three bullets', 'Make this a PDF and email it to Dana', 'What did we decide in yesterday’s meeting?'],
    without: { meetings: { tryIt: ['Reply to this and say yes to Thursday', 'Summarise this page in three bullets', 'Make this a PDF and email it to Dana'] } },
    good: [
      'Emails and calendar changes always wait for you to press Send or Confirm.',
      'Pro and Max can pick the model (Claude, GPT or Gemini) in Settings; Auto picks the right one for each question.',
      'Past conversations are in Chats, and you can carry on any of them.',
    ],
    actions: [{ label: 'Change the shortcut', go: 'general' }],
  },
  {
    id: 'quickdot', group: 'Everyday', tone: 'quickdot', icon: 'dot', shortcut: 'quickdot', demo: 'quickdot', feature: 'quickDot',
    title: 'QuickDot',
    lede: 'Rewrite selected text in place.',
    intro: 'Select text in any app and QuickDot rewrites it where it is: polish an email, tighten a paragraph, or turn rough notes into a proper prompt. No copying, no switching windows.',
    steps: [
      { t: 'Turn it on', d: 'Switch on Quick Dot in Settings → Assistant.' },
      { t: 'Select some text', d: 'A small dot appears next to your selection. Click it to see your prompts; ↑ and ↓ move, Enter runs, Esc closes.' },
      { t: 'Or skip the dot', d: 'Each prompt has its own shortcut: Polish, Shorten and Explain come set up on ⌥1, ⌥2 and ⌥3 (Alt+1, 2 and 3 on Windows). Explain answers in the dot and never changes your text, so it works on text you can\'t edit too.' },
    ],
    good: [
      'Add your own prompts on the QuickDot page in the sidebar, each with its own shortcut.',
      'QuickDot runs your prompt as written; your Rules apply when you dictate or ask QuickMind, not to QuickDot.',
    ],
    actions: [{ label: 'Turn on Quick Dot', go: 'ministrip' }],
  },
  {
    id: 'rules', group: 'Everyday', tone: 'rules', icon: 'rules', demo: 'rules',
    title: 'Rules',
    lede: 'Tell it once how you want things written.',
    intro: 'A rule is a plain-language instruction QuickMind follows every time: how it answers you (short, your tone, what to call you) and how it writes for you (spelling, punctuation, sign-offs). Rules are on the Styles & Rules page, under Rules.',
    steps: [
      { t: 'Add a rule', s: 'A name, and the instruction in your words.', d: 'Press Add new rule, give it a short name and write the instruction the way you would say it to a person. Or just tell QuickMind: “from now on, never use em dashes”, and confirm when it offers to save it.' },
      { t: 'It follows it everywhere', s: 'In answers, replies, emails and dictation.', d: 'Every answer, reply, email and file QuickMind writes follows your rules. Writing rules (spelling, punctuation) also apply to the text you dictate.' },
      { t: 'Keep it to one app, if you like', s: 'Mention the app in the rule.', d: 'Mention an app or a kind of app in the rule (“in Slack, start with Hey team”, “in emails, sign off with my name”) and it only applies there.' },
    ],
    examplesTitle: 'Examples you can copy',
    examples: [
      { k: 'No em dashes', v: 'Never use em dashes or en dashes. Use a comma, a period, or parentheses instead.' },
      { k: 'Sign off with my name', v: 'End emails with a short, friendly closing line followed by my first name. Never use “Best regards” or “Sincerely”.' },
      { k: 'Always be concise', v: 'Keep your responses short and direct. Answer first, explain only if asked. No preamble, no filler.' },
      { k: 'Use British spelling', v: 'Always write in British English, spelling and vocabulary (colour, organise, whilst).' },
      { k: 'Slack greeting', v: 'In Slack, start messages to a channel with “Hey team”.' },
    ],
    good: [
      'Rules are part of Pro and Max.',
      'Rules apply when you dictate or ask QuickMind. QuickDot runs its own prompt as written.',
      'Ask “what rules do I have?”, or say “change my sign-off rule to use Alex”, and QuickMind updates it for you.',
    ],
  },
  {
    id: 'meetings', group: 'Your work', tone: 'rose', icon: 'rec', feature: 'meetings',
    title: 'Meeting notes',
    lede: 'Notes from any call, without a bot joining.',
    intro: 'QuickMind records Zoom, Google Meet, Teams, Slack huddles and calls in your browser from your own computer, so nobody sees a bot join. While it records, the pill shows the others’ voices as a waveform next to a Stop button, and Meetings in the sidebar shows the timer.',
    steps: [
      { t: 'Start recording', d: 'From the pill, or say yes when QuickMind notices a call starting.' },
      { t: 'Follow along', d: 'Open the meeting to watch the transcript and notes fill in, and ask questions about the call while it is happening.' },
      { t: 'Press Stop', d: 'The summary, decisions and action items are refined and saved with the full transcript. You can keep asking about it any time.' },
    ],
    tryIt: ['What did I promise in this week’s meetings?', 'Turn yesterday’s call into a follow-up email'],
    good: [
      'The meeting is transcribed on your computer; only the transcript goes to QuickMind to write the notes.',
      'Speaker names come from the meeting app, and QuickMind learns voices so a name stays with the same person next time. Voice profiles never leave your computer.',
      'A line it is unsure about is marked: one click fixes it, and it learns from the fix.',
      'Recording stops by itself when your screen locks, the computer sleeps, or everyone leaves.',
      'Google Meet in Safari: turn on Develop → Allow JavaScript from Apple Events so it can see who is speaking.',
    ],
  },
  {
    id: 'memory', group: 'Your work', tone: 'violet', icon: 'brain',
    title: 'Memory',
    lede: 'It remembers what matters, so you don’t repeat yourself.',
    intro: 'QuickMind keeps the facts and preferences it learns from your conversations and meetings, like who people are, what you are working on and how you like things written, and uses them in its answers.',
    steps: [
      { t: 'See what it knows', d: 'Open Memory in the sidebar: everything is there, mapped by topic.' },
      { t: 'Forget what’s wrong', d: 'Click any memory to see where it came from, and Forget this memory to remove it. Tell it things directly too: “remember that Dana prefers short emails”.' },
      { t: 'Bring your history', d: 'Import your ChatGPT, Claude or Gemini conversations in Settings → Import Chats so it starts out knowing you.' },
    ],
    tryIt: ['Remember that my manager is Priya', 'What do you know about the Acme project?'],
    without: { meetings: { intro: 'QuickMind keeps the facts and preferences it learns from your conversations, like who people are, what you are working on and how you like things written, and uses them in its answers.' } },
  },
  {
    id: 'tasks', group: 'Your work', tone: 'tasks', icon: 'clock',
    title: 'Tasks',
    lede: 'Ask once, and QuickMind keeps looking for you.',
    intro: 'A task is something QuickMind does on a schedule: garage sales near you every morning, flight prices every Monday, the day’s AI news on weekdays. Each time it runs a fresh web search, even with the app closed, and tells you what is new since the last time.',
    steps: [
      { t: 'Ask once', s: 'In chat, or with New task: what, and when.', d: 'Ask in chat, “every morning at 8, send me garage sales near 12 Oak Street”, or press New task on the Tasks page and fill it in. Put every detail in: the address, the budget, the dates.' },
      { t: 'It runs on schedule', s: 'A fresh web search each time, even with the app closed.', d: 'Every day, on weekdays, or one day a week, at the time you chose on your own clock. The first update arrives within a minute of making it.' },
      { t: 'Updates land in its chat', s: 'What’s new is marked, and you get a notification.', d: 'Each update goes into the task’s chat, under the last one, with anything new marked NEW. Ask follow-up questions right there. An update that arrived while your computer was asleep is waiting when you open QuickMind.' },
    ],
    tryIt: ['Every morning at 8, send me garage sales near my house', 'Every Monday, find flights from Orlando to New York under $200', 'Stop the garage sale updates'],
    good: [
      'Open a task from Tasks, from its notification, or from its chat in History: they all show the same chat, with every update.',
      'Pause a task with its switch, or change when it runs with Change time. Stop ends it for good, and its updates stay in its chat.',
      'Tasks come with Pro and Bring Your Own, which keep 10 running, and Max, which keeps 25. They are not part of Free.',
      'With your own AI key switched on, runs use it, like everything else.',
      'Tasks search the web with what you wrote, so leave out anything you would not type into a search engine.',
      'If a task asks for something QuickMind won’t do, like keeping watch on a private person, it stops the task and tells you why. A task that fails 3 times in a row pauses until you resume it.',
      'Run now works 3 times a day for each task, and updates are kept for 90 days.',
    ],
  },
  {
    id: 'notes', group: 'Your work', tone: 'amber', icon: 'note',
    title: 'Notes',
    lede: 'A place for things you want to keep.',
    intro: 'Write in Notes yourself, or ask QuickMind from anywhere. It can find, update and add to your notes, and every change it makes shows as a card, with Undo for edits and deletions.',
    tryIt: ['Put this in my notes', 'Add the new pricing to my Acme note', 'What’s in my launch notes?'],
    good: ['Reminders work the same way: “remind me to call Sam at 4” sets one, and the card has a Dismiss button right on it.'],
  },
  {
    id: 'google', group: 'Connections', tone: 'green', icon: 'cal',
    title: 'Google Calendar, Gmail and Drive',
    lede: 'Your schedule, emails you approve, and files saved to Drive.',
    intro: 'Connect Google and QuickMind can answer questions about your schedule, add or move events, send emails you have approved, and save the files it makes to your Drive.',
    steps: [
      { t: 'Connect', d: 'Settings → Connect → Google, and allow the permissions on Google’s screen.' },
      { t: 'Ask', d: 'About your calendar, or for an event or an email. Times mean your own clock.' },
      { t: 'Confirm', d: 'Every email and calendar change is shown to you first, and happens only when you press Send or Confirm.' },
    ],
    tryIt: ['What’s on my calendar tomorrow?', 'Block 2 to 4 pm Friday for deep work', 'Email Sam that the launch moved to Monday'],
    good: [
      'Gmail is send-only: QuickMind never reads your inbox. To reply to an email, open it on your screen and ask.',
      'Drive access covers only the files QuickMind saves there.',
    ],
    actions: [{ label: 'Connect Google', go: 'connect' }, { label: 'How we use Google data', url: 'https://tryquickmind.com/google' }],
  },
  {
    id: 'ai-apps', group: 'Connections', tone: 'blue', icon: 'plug',
    title: 'QuickMind in Claude, ChatGPT and Gemini',
    lede: 'Ask other AI apps about your meetings and notes.',
    intro: 'On Pro and Max, add QuickMind to Claude, ChatGPT, Gemini or any app that supports MCP. Those apps can then look up your meeting notes, notes, memory and past commands when you ask them to.',
    steps: [
      { t: 'Open Settings → Connect', d: 'Choose the app and press its Add button.' },
      { t: 'Sign in once', d: 'Approve the connection with your QuickMind account.' },
      { t: 'Ask in that app', d: '“What did we decide in the Acme call?” now works in Claude or ChatGPT.' },
    ],
    good: ['Read-only: those apps can never change or delete anything in QuickMind, and your dictations are never shared.', 'Turn it off any time from the same screen.'],
    actions: [{ label: 'Open Connect', go: 'connect' }, { label: 'Step-by-step guide', url: 'https://tryquickmind.com/claude' }],
  },
  {
    id: 'privacy', group: 'Trust', tone: 'green', icon: 'shield',
    title: 'Privacy and your data',
    lede: 'What is kept, where, and how to delete it.',
    intro: 'Your words stay yours. Here is exactly what QuickMind keeps and what it does not.',
    good: [
      'Meeting audio never leaves your computer: meetings are transcribed there, and only the text goes to QuickMind to write the notes. The other people’s audio stays on your computer for 7 days, so a problem can be looked into if you report one, then it is deleted.',
      'Dictation is transcribed by our speech-to-text provider; only the text is kept.',
      'Your conversations, notes and memory are kept until you delete them.',
      'None of your data is used to train AI models, and it is never sold or used for ads.',
      'Settings → General → Data & Privacy → Wipe All Data deletes your chats, memory, notes, meetings and more at once. Deleting your account is in Profile.',
    ],
    actions: [{ label: 'Read the privacy policy', url: 'https://tryquickmind.com/privacy-policy' }],
    without: {
      meetings: {
        good: [
          'Dictation is transcribed by our speech-to-text provider; only the text is kept.',
          'Your conversations, notes and memory are kept until you delete them.',
          'None of your data is used to train AI models, and it is never sold or used for ads.',
          'Settings → General → Data & Privacy → Wipe All Data deletes your chats, memory, notes and more at once. Deleting your account is in Profile.',
        ],
      },
    },
  },
];

/**
 * The guides an app shows, given what it leaves out (`off`, the brand's list
 * in a company's app: src/shared/company-features.js). A guide about a
 * feature that is not there goes, and a guide that mentions one in passing
 * says its `without` words instead. Pure; QuickMind's own app (off = []) gets
 * DOCS exactly.
 */
export function docsFor(off = []) {
  const gone = new Set(Array.isArray(off) ? off : []);
  if (!gone.size) return DOCS;
  return DOCS.filter((d) => !(d.feature && gone.has(d.feature))).map((d) => {
    if (!d.without) return d;
    let out = d;
    for (const f of gone) if (d.without[f]) out = { ...out, ...d.without[f] };
    return out;
  });
}

/** The release notes an app shows: an entry about a feature it leaves out goes. Pure. */
export function changelogFor(off = []) {
  const gone = new Set(Array.isArray(off) ? off : []);
  return gone.size ? CHANGELOG.filter((r) => !(r.feature && gone.has(r.feature))) : CHANGELOG;
}

/** Release notes, newest first. Written for users: what changed for them. */
export const CHANGELOG = [
  {
    date: 'Sep 30, 2026',
    title: 'One card for requests that do several things',
    items: [
      'Ask for several things at once (read a meeting, set a reminder, make a PDF, email it) and one card shows what it looked at and one row for each thing it made, each with its own buttons.',
      'The email waits in its row: Review opens it in place, Send sends it. It no longer covers the conversation.',
      'A long message you send shows its first lines with Show more, and the reply is always in view.',
      'No more grey placeholder bars while it works; the status line says what it is doing.',
      'Reminder and note cards appear again in the strip as soon as they are made.',
    ],
  },
  {
    date: 'Sep 29, 2026',
    feature: 'meetings',
    title: 'Meetings you can see from anywhere',
    items: [
      'While a meeting records, the pill shows the others’ voices as a live waveform and a Stop button, and Meetings in the sidebar shows the timer.',
      'If the call’s audio drops mid-meeting, QuickMind picks it back up instead of labelling the rest as you.',
      'You are told when the meeting app is blocking speaker names, and how to allow them.',
      'Every Stop button looks the same, so it is always easy to find.',
      'Email the file QuickMind just made, attached.',
      'Out of premium credits on the model you picked? The answer says Auto answered instead.',
    ],
  },
  {
    date: 'Sep 28, 2026',
    title: 'Sharper command mode',
    items: [
      'Questions about your screen wait for the screen, and QuickMind does the task in front of you instead of describing itself.',
      'Calls in the browser are detected from your microphone and the tab you are in.',
      'Email recipients are checked before sending; if an address looks wrong, it asks.',
    ],
  },
  {
    date: 'Sep 25, 2026',
    feature: 'meetings',
    title: 'Who said what, measured',
    items: [
      'Voice profiles keep a person’s name across meetings.',
      'Each transcript line carries a confidence, with a one-click fix that teaches QuickMind.',
      'Recording stops by itself when your screen locks, the computer sleeps, everyone leaves, or the call goes silent.',
      'Settings shows the installed version and one Check for updates control.',
    ],
  },
  {
    date: 'Sep 23, 2026',
    title: 'Google Drive, and QuickMind in Claude',
    items: [
      'Save files QuickMind makes to your Google Drive.',
      'Add QuickMind to Claude, ChatGPT and Gemini from Settings → Connect (Pro and Max).',
      'New default shortcuts: on a Mac, Option+Space to dictate and Option+Z to ask; on Windows, hold Ctrl+Win to dictate.',
    ],
  },
  {
    date: 'Sep 22, 2026',
    title: 'Calendar that means your time',
    items: [
      '“2pm” means 2pm on your calendar, whatever time zone the laptop is in.',
      'Calendar changes get a confirm card in the main window too.',
      'Plan limits show as a clear card instead of an error.',
    ],
  },
];

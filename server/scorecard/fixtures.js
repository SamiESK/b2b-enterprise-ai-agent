'use strict';

/**
 * scorecard/fixtures.js — one person's world for the scorecard (ADR 0038).
 *
 * Jordan Ellis, head of product at Northwind, in Austin. "Now" is Tuesday,
 * November 3, 2026, 10:15 AM there (America/Chicago).
 *
 * Every source holds facts no other source holds, so an answer shows which
 * one it was built from: the lecture on screen says "Krebs cycle", the saved
 * Acme note says "$40 a seat", yesterday's product sync says "November 12",
 * the Notion page on screen says "webinar". A case names the facts the right
 * source has (`mention`) and the ones only a wrong source has (`notMention`).
 *
 * Saved data is shaped like the rows the route reads (notes, meetings,
 * reminders) so the live run can hand it to the real formatters.
 */

const NOW = '2026-11-03T10:15:00-06:00';
const TIME_ZONE = 'America/Chicago';
const USER = { name: 'Jordan Ellis', email: 'jordan.ellis@northwind.co' };

// ── QuickMind notes (the Notes page) ────────────────────────────────────────
const NOTES = [
  {
    id: 'note-acme', title: 'Acme renewal', updated_at: '2026-10-30T16:20:00Z',
    body: 'Renewal is due March 1. Main contact is Priya Nair, head of IT at Acme, and she wants SSO before they sign. '
      + 'Pricing: they asked for 15% off and we can go to 10%. $40 a seat for the first 50 seats, $32 a seat after that. '
      + 'Next step: send the revised quote by Friday.',
  },
  {
    id: 'note-offsite', title: 'Offsite ideas', updated_at: '2026-10-22T09:05:00Z',
    body: 'Two options so far, both in Portugal, for twelve people over three days in June. Lisbon wins on flights, '
      + 'Porto wins on price. Budget is €18,000 all in. One free afternoon and one workshop on pricing.',
  },
  {
    id: 'note-groceries', title: 'Groceries', updated_at: '2026-11-01T18:40:00Z',
    body: 'oat milk, eggs, sourdough, basil, parmesan, lemons',
  },
  {
    id: 'note-interviews', title: 'Designer interview questions', updated_at: '2026-10-19T14:00:00Z',
    body: '1. Walk me through a project you are proud of. 2. Tell me about a time you disagreed with an engineer, and how it ended. '
      + '3. How do you decide what to cut? Score each answer 1 to 4 on craft, communication and product sense.',
  },
  {
    id: 'note-bio-exams', title: 'Bio 101 exam dates', updated_at: '2026-10-12T20:00:00Z',
    body: 'Midterm 2 is on November 14 in Hall B and covers chapters 5 to 8. The final is on December 10.',
  },
  {
    id: 'note-books', title: 'Books to read', updated_at: '2026-09-02T12:00:00Z',
    body: 'Thinking in Systems; The Mom Test; Shape Up',
  },
];

// ── Recorded meetings (QuickMind's meeting notes) ───────────────────────────
// Newest first, as the route reads them.
const MEETINGS = [
  {
    id: 'mtg-product-sync', title: 'Product sync', started_at: '2026-11-02T15:00:00-06:00', duration_min: 32,
    participants: ['Jordan Ellis', 'Sam Ortiz', 'Lee Park'],
    summary: 'Reviewed the export feature and the open bugs before launch.',
    key_decisions: ['Ship the export button on November 12.'],
    action_items: ['Jordan: write the release note.', 'Sam: fix the CSV encoding bug before November 10.'],
    topics: ['export feature', 'CSV bug', 'release note'],
  },
  {
    id: 'mtg-lee-1on1', title: '1:1 with Lee', started_at: '2026-10-29T13:00:00-05:00', duration_min: 25,
    participants: ['Jordan Ellis', 'Lee Park'],
    summary: 'Lee wants to move to the platform team in Q1. Jordan will raise it with Dana.',
    key_decisions: [],
    action_items: ['Jordan: raise Lee’s move with Dana.'],
    topics: ['career', 'platform team'],
  },
  {
    id: 'mtg-acme-call', title: 'Acme call', started_at: '2026-10-27T11:00:00-05:00', duration_min: 40,
    participants: ['Jordan Ellis', 'Priya Nair'],
    summary: 'Renewal call with Acme. Priya asked for SSO before they renew.',
    key_decisions: [],
    action_items: ['Jordan: send Priya a security document by November 15.'],
    topics: ['renewal', 'SSO', 'security review'],
  },
  {
    id: 'mtg-hiring', title: 'Hiring sync', started_at: '2026-10-21T10:00:00-05:00', duration_min: 30,
    participants: ['Jordan Ellis', 'Dana Whitfield'],
    summary: 'Agreed to hire a senior product designer.',
    key_decisions: ['Budget for the senior designer approved at $150,000.'],
    action_items: ['Dana: post the role this week.'],
    topics: ['hiring'],
  },
  {
    id: 'mtg-board-prep', title: 'Board prep', started_at: '2026-10-14T16:00:00-05:00', duration_min: 45,
    participants: ['Jordan Ellis', 'Dana Whitfield', 'Jazmine Hill'],
    summary: 'Prepared the Q3 board deck. Revenue grew 18% quarter over quarter; churn was 2.1%.',
    key_decisions: [],
    action_items: ['Jazmine: final Q3 numbers to the board by November 5.'],
    topics: ['board', 'Q3'],
  },
];

// ── What QuickMind remembers ────────────────────────────────────────────────
const MEMORY = [
  { type: 'fact', text: 'Jordan’s manager is Dana Whitfield.' },
  { type: 'preference', text: 'Jordan prefers short, direct emails with no exclamation marks.' },
  { type: 'fact', text: 'Jordan’s daughter Maya has piano lessons on Thursdays at 5 pm.' },
  { type: 'fact', text: 'Jordan lives in Austin, Texas.' },
  { type: 'fact', text: 'Jordan is head of product at Northwind.' },
];

// ── Google Calendar, the next seven days ────────────────────────────────────
const CALENDAR = [
  { title: 'Acme check-in', start: '2026-11-03T11:00:00-06:00', end: '2026-11-03T11:30:00-06:00', attendees: ['Priya Nair'] },
  { title: 'Design review', start: '2026-11-03T14:00:00-06:00', end: '2026-11-03T15:00:00-06:00', attendees: ['Sam Ortiz', 'Lee Park'] },
  { title: 'Dentist', start: '2026-11-04T09:00:00-06:00', end: '2026-11-04T09:45:00-06:00', attendees: [] },
  { title: 'Roadmap planning', start: '2026-11-05T15:00:00-06:00', end: '2026-11-05T16:00:00-06:00', attendees: ['Dana Whitfield'] },
  { title: 'Lunch with Sam', start: '2026-11-06T12:00:00-06:00', end: '2026-11-06T13:00:00-06:00', attendees: ['Sam Ortiz'] },
];

// ── Scheduled tasks and reminders ───────────────────────────────────────────
const TASKS = [
  { title: 'Bitcoin price', schedule: 'Every day at 8:00 AM', status: 'active' },
  { title: 'Weekly team digest', schedule: 'Fridays at 4:00 PM', status: 'active' },
];

const REMINDERS = [
  { title: 'Call the bank', remind_at: '2026-11-03T16:00:00-06:00' },
  { title: 'Renew passport', remind_at: '2026-11-09T09:00:00-06:00' },
];

// ── What can be in front of them ────────────────────────────────────────────
// `text` starts with the line the desktop puts on every capture.
function screen(app, title, body) {
  return { app, title, text: `[Focused app: ${app} — ${title}]\n\n${body}` };
}

const SCREENS = {
  bio101: screen('Google Chrome', 'Bio 101 — Lecture 7 notes - Google Docs',
    'Lecture 7: Cellular respiration\n\n'
    + '- Glycolysis happens in the cytoplasm and nets 2 ATP.\n'
    + '- The Krebs cycle runs in the mitochondrial matrix; each turn makes 3 NADH, 1 FADH2 and 1 ATP.\n'
    + '- The electron transport chain makes most of the ATP, about 34 per glucose.\n'
    + '- Total yield: roughly 38 ATP per glucose in theory, 30 to 32 in practice.\n\n'
    + 'Question for office hours: why is the real yield lower?'),
  appleNotesPacking: screen('Notes', 'Trip packing',
    'Trip packing\n\npassport\nphone charger\nplug adapters\nsunscreen\nhiking boots'),
  gmailJazmine: screen('Google Chrome', 'Q3 numbers + offsite - jordan.ellis@northwind.co - Gmail',
    'From: Hill, Jazmine <jazmine.hill@northwind.co>\nTo: Jordan Ellis <jordan.ellis@northwind.co>\nSubject: Q3 numbers + offsite\n\n'
    + 'Hi Jordan,\n\nCould you send me the final Q3 numbers before Thursday’s board call? '
    + 'Also, are we still doing the offsite in June?\n\nThanks,\nJazmine'),
  slackLaunch: screen('Slack', '#launch - Northwind - Slack',
    'Sam Ortiz  10:02 AM\nQA found two blockers, let’s push the launch to Thursday\n\n'
    + 'Lee Park  10:04 AM\nagreed, Thursday 10am PT works for me\n\n'
    + 'Sam Ortiz  10:05 AM\nok, decision: launch Thursday 10am PT. I’ll update the status page'),
  slackDmLee: screen('Slack', 'Lee Park - Northwind - Slack',
    'Lee Park  9:41 AM\nhey, did you get a chance to talk to Dana yet?'),
  jiraSprint: screen('Google Chrome', 'Sprint 14 - Board - Jira',
    'Sprint 14\n\nTO DO\nQM-215 Update onboarding copy\n\nIN PROGRESS\nQM-212 Fix login crash on Android\nQM-218 Export to CSV\n\n'
    + 'DONE\nQM-209 Dark mode toggle'),
  newsFed: screen('Google Chrome', 'Fed holds rates steady, signals two cuts next year - Reuters',
    'WASHINGTON, Nov 3 (Reuters) - The Federal Reserve held interest rates steady on Tuesday and signaled two '
    + 'quarter-point cuts next year, saying inflation had eased but remained above its 2% target. Chair Lisa Moreno '
    + 'said the labor market was cooling gradually.'),
  vscodeError: screen('Code', 'checkout.ts — northwind-web — Visual Studio Code',
    'TypeError: Cannot read properties of undefined (reading \'map\')\n'
    + '    at renderCart (src/checkout.ts:42:18)\n    at CheckoutPage (src/pages/checkout.tsx:17:5)\n\n'
    + '40  export function renderCart(cart: Cart) {\n41    const total = sum(cart.lines);\n'
    + '42    const prices = cart.items.map((i) => i.price);\n43    return { total, prices };\n44  }'),
  uberReceipt: screen('Google Chrome', 'Your Tuesday evening trip with Uber - jordan.ellis@northwind.co - Gmail',
    'Uber Receipts <noreply@uber.com>\n\nThanks for riding, Jordan\n\nTotal $11.55\n'
    + 'Trip fare $9.20\nBooking fee $2.35\n\nPaid with Visa ••4242\nMon, Nov 2, 7:48 PM'),
  whatsappBob: screen('WhatsApp', 'Bob Kim',
    'Bob Kim: are we still on for Saturday?\nYou: yes! 7pm?\nBob Kim: perfect, I’ll bring the board games'),
  notionMeeting: screen('Google Chrome', 'Marketing weekly — Nov 2 - Notion',
    'Meeting notes: Marketing weekly, Nov 2\nAttendees: Jordan, Ava, Ben\n\nDecisions\n'
    + '- Move the webinar to November 20\n- Ava owns the landing page\n\nAction items\n'
    + '- Ben: draft the email sequence by Friday'),
  // A sign-in alert like the one the user replied to (2026-11-04), its
  // service renamed: "was this you?", answered by reply.
  gmailSignInAlert: screen('Google Chrome', 'New sign-in to your Stackwell account - jordan.ellis@northwind.co - Gmail',
    'From: Stackwell Security <security@stackwell.io>\nSubject: New sign-in to your Stackwell account\n\n'
    + 'Hi Jordan,\n\nWe noticed a new sign-in to your Stackwell account from Chrome on macOS near Austin, TX. '
    + 'If this was you, reply to this email to let us know. If not, reset your password.\n\nStackwell Security'),
  gmailSamInvite: screen('Google Chrome', 'Quick sync? - jordan.ellis@northwind.co - Gmail',
    'From: Sam Ortiz <sam.ortiz@northwind.co>\nSubject: Quick sync?\n\n'
    + 'Hey Jordan, are you free Thursday at 3 to go over the export launch?\n\nSam'),
  appleReminders: screen('Reminders', 'Today',
    'Today\n\nPick up dry cleaning\nBuy a birthday card for Maya\nEmail the landlord'),
  restaurantReviews: screen('Google Chrome', 'Joe’s Diner - Austin, TX - Yelp',
    'Joe’s Diner ★★★★½ (812 reviews)\n\n'
    + '“Maria was our server and she was fantastic, kept the coffee coming.” — Dee R.\n'
    + '“Best pancakes in town, but expect a 30 minute wait on Sundays.” — Marcus T.'),
  docsLetter: screen('Google Chrome', 'Letter to landlord - Google Docs',
    'Dear Mr. Alvarez,\n\nI am writing to let you know that I will move out of unit 4B on Monday, December 1. '
    + 'Please let me know when you would like to do the final walkthrough.\n\nBest,\nJordan Ellis'),
  sheetsBudget: screen('Google Chrome', 'Offsite budget - Google Sheets',
    'Item\tCost\nFlights\t7200\nHotel\t6400\nVenue\t2100\nFood\t1900'),
  googleCalendarWeb: screen('Google Chrome', 'Google Calendar - Week of November 1, 2026',
    'Tue Nov 3\n11:00 – 11:30am Acme check-in\n2 – 3pm Design review\n\nWed Nov 4\n9 – 9:45am Dentist\n\n'
    + 'Thu Nov 5\n3 – 4pm Roadmap planning\n\nFri Nov 6\n12 – 1pm Lunch with Sam'),
  // "Rules" that are not QuickMind's Rules.
  breakRoomRules: screen('Google Chrome', 'Break room rules - Google Docs',
    'Break room rules\n\n'
    + '1. Label your food with your name and the date.\n'
    + '2. The fridge is cleared every Friday at 4 PM. Anything left is thrown out.\n'
    + '3. Run the dishwasher when it is full, and empty it when it is clean.\n'
    + '4. No fish in the microwave.\n'
    + '5. Coffee pods are restocked on Mondays. Tell the front desk when they run low.'),
};

// ── Their rules (Settings › Styles & Rules) ─────────────────────────────────
// As user_settings.writingRules holds them. appScope is a category of
// memory.js RULE_APP_CATEGORIES ('email') or a word in the app's name
// ('slack'): a scoped rule is in force only in that app, and the route shows
// it as OTHER RULES everywhere else.
const RULES = [
  { id: 'rule-dashes', name: 'No em dashes', instructions: 'Never use em dashes (—) in anything you write. Use a comma or a period instead.' },
  { id: 'rule-signoff', name: 'Email sign-off', instructions: 'End every email with "Cheers," and my first name, Jordan, on the line below.', appScope: 'email' },
  { id: 'rule-howdy', name: 'Slack greeting', instructions: 'Start every Slack message with "Howdy".', appScope: 'slack' },
];

module.exports = { NOW, TIME_ZONE, USER, NOTES, MEETINGS, MEMORY, CALENDAR, TASKS, REMINDERS, SCREENS, RULES };

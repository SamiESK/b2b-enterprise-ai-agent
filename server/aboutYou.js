'use strict';

// aboutYou.js — the three onboarding questions: what the person does, what they
// want QuickMind for, and how they heard about it.
//
// The answers are stored on `users` (migrations.js, about_*) and read back by
// the admin dashboard for analysis (routes/admin.js GET /about). Every answer
// is optional and a skip is recorded as a skip, so nobody is asked twice.
//
// The allowed values are ONE list, here: the desktop draws its screens from
// this file (staged into the app like styleContext.js, read over IPC), the
// route rejects anything else, and the dashboard groups by the same ids. A
// choice added in one place and not the others would be silently dropped, so
// there is no second copy anywhere.

const ROLES = [
  { id: 'founder',     label: 'Founder or exec' },
  { id: 'engineering', label: 'Engineering' },
  { id: 'product',     label: 'Product' },
  { id: 'design',      label: 'Design' },
  { id: 'sales',       label: 'Sales' },
  { id: 'marketing',   label: 'Marketing' },
  { id: 'support',     label: 'Customer support' },
  { id: 'operations',  label: 'Operations' },
  { id: 'student',     label: 'Student' },
  { id: 'creator',     label: 'Writer or creator' },
  { id: 'other',       label: 'Other' },
];

const USE_CASES = [
  { id: 'messages', label: 'Emails and messages' },
  { id: 'meetings', label: 'Meeting notes' },
  { id: 'ask',      label: 'Questions about my screen' },
  { id: 'rewrite',  label: 'Polishing my writing' },
  { id: 'code',     label: 'Prompts and code' },
  { id: 'notes',    label: 'Notes and reminders' },
];

const HEARD_FROM = [
  { id: 'friend',       label: 'A friend or colleague' },
  { id: 'x',            label: 'X / Twitter' },
  { id: 'linkedin',     label: 'LinkedIn' },
  { id: 'youtube',      label: 'YouTube' },
  { id: 'tiktok',       label: 'TikTok or Instagram' },
  { id: 'search',       label: 'Google or another search' },
  { id: 'ai',           label: 'ChatGPT, Claude or another AI' },
  { id: 'producthunt',  label: 'Product Hunt' },
  { id: 'other',        label: 'Other' },
];

const OTHER_MAX = 80;

const _ids = (list) => new Set(list.map((x) => x.id));
const ROLE_IDS = _ids(ROLES), USE_IDS = _ids(USE_CASES), HEARD_IDS = _ids(HEARD_FROM);

// Free text from "Other": one line, no control characters, capped. Leading
// = + - @ are dropped too: this text is exported to CSV for a spreadsheet
// (admin /about/responses), where a cell starting with one runs as a formula.
function cleanOther(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[=+\-@\s]+/, '').slice(0, OTHER_MAX).trim();
  return s || null;
}

/**
 * Validate what the client sent. Unknown values are DROPPED, never stored:
 * a stale client offering a choice the server no longer knows must not write
 * junk into the column the dashboard groups by.
 *
 * @param {object} body { role, roleOther, useCases, heardFrom, heardOther, skipped }
 * @returns {{ role: string|null, roleOther: string|null, useCases: string[],
 *             heardFrom: string|null, heardOther: string|null, skipped: boolean }}
 */
function normalizeAbout(body) {
  const b = body && typeof body === 'object' ? body : {};
  const role = ROLE_IDS.has(b.role) ? b.role : null;
  const heardFrom = HEARD_IDS.has(b.heardFrom) ? b.heardFrom : null;
  const useCases = Array.isArray(b.useCases)
    ? [...new Set(b.useCases.filter((u) => USE_IDS.has(u)))]
    : [];
  const answeredSomething = !!(role || heardFrom || useCases.length);
  return {
    role,
    roleOther: role === 'other' ? cleanOther(b.roleOther) : null,
    useCases,
    heardFrom,
    heardOther: heardFrom === 'other' ? cleanOther(b.heardOther) : null,
    // A person who picked nothing skipped, whatever the client called it.
    skipped: !answeredSomething,
  };
}

/** The choices, for the client to draw. */
function aboutChoices() {
  return { roles: ROLES, useCases: USE_CASES, heardFrom: HEARD_FROM };
}

module.exports = { ROLES, USE_CASES, HEARD_FROM, OTHER_MAX, normalizeAbout, aboutChoices, cleanOther };

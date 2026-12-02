'use strict';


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

function cleanOther(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[=+\-@\s]+/, '').slice(0, OTHER_MAX).trim();
  return s || null;
}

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
    skipped: !answeredSomething,
  };
}

function aboutChoices() {
  return { roles: ROLES, useCases: USE_CASES, heardFrom: HEARD_FROM };
}

module.exports = { ROLES, USE_CASES, HEARD_FROM, OTHER_MAX, normalizeAbout, aboutChoices, cleanOther };

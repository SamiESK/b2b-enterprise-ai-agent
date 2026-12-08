'use strict';

const FIND = 'findTools';
const LINE_MAX = 110;
const DEFAULT_OVER_CHARS = 12000;

const GROUPS = Object.freeze({
  listCalendarEvents: 'calendar', listOutlookEvents: 'calendar',
  searchOutlookMail: 'mail', readOutlookEmail: 'mail', findPeople: 'mail',
  searchMicrosoftFiles: 'files', readMicrosoftFile: 'files',
  searchNotes: 'notes', readNote: 'notes',
  searchMeetings: 'meetings', readMeeting: 'meetings',
  searchMemory: 'memory',
  readWebPage: 'web pages',
  searchLibrary: 'library', readLibraryDocument: 'library',
  runCalculation: 'calculations',
});

const SYSTEM_NOTE = ' Only findTools is loaded at first: its catalogue lists every other tool by group. Load the groups or tools the request needs, then call them.';

function overChars(env = process.env) {
  const v = parseInt(env.STEP_TOOLS_CATALOGUE_CHARS, 10);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_OVER_CHARS;
}

function size(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const chars = JSON.stringify(list).length;
  return { tools: list.length, chars, tokens: Math.ceil(chars / 4) };
}

function oneLine(description) {
  const t = String(description || '').replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim();
  const first = (/^.*?[.!?](?=\s|$)/.exec(t) || [t])[0];
  return first.length > LINE_MAX ? `${first.slice(0, LINE_MAX - 1)}…` : first;
}

const _key = (s) => String(s || '').trim().toLowerCase();
const _list = (v) => (Array.isArray(v) ? v : (typeof v === 'string' && v ? [v] : [])).map(String).slice(0, 50);

function create(tools, { groupOf = () => null, over = overChars() } = {}) {
  const list = (Array.isArray(tools) ? tools : []).filter((t) => t && t.function && t.function.name);
  if (!list.length || size(list).chars <= over) return null;
  const byName = new Map(list.map((t) => [t.function.name, t]));
  const groups = new Map();
  for (const t of list) {
    const n = t.function.name;
    const g = String(groupOf(n) || GROUPS[n] || 'other');
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(n);
  }
  const byGroup = new Map([...groups].map(([g, names]) => [_key(g), names]));
  const catalogue = [...groups].map(([g, names]) => `${g}:\n${names.map((n) => `- ${n}: ${oneLine(byName.get(n).function.description)}`).join('\n')}`).join('\n');
  const schema = {
    type: 'function',
    function: {
      name: FIND,
      description: 'Load the tools this request needs; they can be called from the next step on. Name whole groups and/or single tools from this catalogue, the only tools there are:\n' + catalogue,
      parameters: {
        type: 'object',
        properties: {
          groups: { type: 'array', items: { type: 'string' }, description: 'Group names from the catalogue, e.g. "mail".' },
          tools: { type: 'array', items: { type: 'string' }, description: 'Tool names from the catalogue.' },
        },
        required: [],
      },
    },
  };
  const loaded = new Set();
  return {
    name: FIND,
    is: (name) => name === FIND,
    has: (name) => byName.has(name),
    use(name) { if (byName.has(name)) loaded.add(name); },
    offer: () => [schema, ...list.filter((t) => loaded.has(t.function.name))],
    loaded: () => [...loaded],
    load(args) {
      const a = args && typeof args === 'object' ? args : {};
      const added = [], unknown = [];
      for (const g of _list(a.groups)) {
        const names = byGroup.get(_key(g));
        if (!names) { unknown.push(g); continue; }
        names.forEach((n) => added.push(n));
      }
      for (const n of _list(a.tools)) {
        if (byName.has(n)) added.push(n);
        else {
          const names = byGroup.get(_key(n));
          if (names) names.forEach((x) => added.push(x));
          else unknown.push(n);
        }
      }
      added.forEach((n) => loaded.add(n));
      const out = { loaded: [...new Set(added)] };
      if (unknown.length) out.unknown = unknown.map((u) => u.slice(0, 80));
      if (unknown.length) out.note = 'Not in the catalogue, so not loaded. Use only names from the findTools catalogue.';
      if (!added.length && !unknown.length) out.note = 'Name groups or tools from the findTools catalogue to load them.';
      return out;
    },
    size: { all: size(list), first: size([schema]) },
  };
}

module.exports = { create, size, oneLine, overChars, GROUPS, FIND, SYSTEM_NOTE, DEFAULT_OVER_CHARS };

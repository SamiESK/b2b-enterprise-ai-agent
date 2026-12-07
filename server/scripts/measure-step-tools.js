'use strict';

const { runSteps } = require('../agent/stepLoop');
const { stepTools } = require('../companyMcp');
const LIB = require('../library/tools');
const CAT = require('../agent/toolCatalogue');

const FIELDS = ['customer', 'status', 'assignee', 'region', 'from', 'to', 'limit', 'offset'];

function madeUpTools(prefix, count) {
  const verbs = ['list', 'get', 'search', 'count', 'summarize'];
  const things = ['accounts', 'orders', 'invoices', 'tickets', 'contacts', 'products', 'shipments', 'quotes', 'payments', 'contracts'];
  const out = [{ name: 'describe', description: `Say what the ${prefix} system holds and how to ask it.`, inputSchema: { type: 'object', properties: {} } }];
  for (let i = 0; out.length < count; i++) {
    const verb = verbs[i % verbs.length], thing = things[Math.floor(i / verbs.length) % things.length];
    const props = {};
    FIELDS.slice(0, 3 + (i % 5)).forEach((f) => { props[f] = { type: f === 'limit' || f === 'offset' ? 'integer' : 'string', description: `Filter or page by ${f}. Leave it out for all.` }; });
    out.push({ name: `${verb}_${thing}${i >= 50 ? `_${i}` : ''}`, description: `${verb[0].toUpperCase()}${verb.slice(1)} ${thing} in ${prefix}, newest first, with their main fields. Use the filters to narrow the answer.`, inputSchema: { type: 'object', properties: props, required: [] } });
  }
  return out;
}

const source = (id, name, count) => ({ id, name, description: `The made-up ${name} system`, ready: true, tools: madeUpTools(name, count), guide: null });
const library = { tools: LIB.SCHEMAS, has: (n) => LIB.NAMES.has(n), run: async () => ({ data: {}, forModel: {} }), lines: () => [] };

const SETUPS = [
  { name: 'no sources', opts: {} },
  { name: 'Microsoft + calendar', opts: { token: 'g', msToken: 'm' } },
  { name: 'Microsoft + calendar + library', opts: { token: 'g', msToken: 'm', library: true } },
  { name: 'two company data sources (9 + 30 tools)', opts: { sources: [source('s1', 'Sales CRM', 9), source('s2', 'Service Desk', 30)] } },
  { name: 'everything: Microsoft, calendar, library, two sources', opts: { token: 'g', msToken: 'm', library: true, sources: [source('s1', 'Sales CRM', 9), source('s2', 'Service Desk', 30)] } },
];

async function measureOne(setup, { over } = {}) {
  const before = process.env.STEP_TOOLS_CATALOGUE_CHARS;
  if (over !== undefined) process.env.STEP_TOOLS_CATALOGUE_CHARS = String(over);
  const rounds = [];
  let system = '';
  const pick = setup.opts.sources ? { groups: ['Sales CRM'] } : { groups: ['notes'] };
  try {
    await runSteps({
      userId: 'u', command: 'what is open for our biggest customer', userNowStr: '2026-12-07 09:00 (UTC)',
      orgTools: setup.opts.sources ? stepTools(setup.opts.sources, 'u', { call: async () => ({ text: '' }) }) : null,
      library: setup.opts.library ? library : null,
      deps: {
        token: setup.opts.token || null, msToken: setup.opts.msToken || null,
        svc: { listNotes: async () => ({ notes: [] }), listMeetings: async () => ({ meetings: [] }), searchMemory: async () => ({ results: [] }) },
        complete: async (messages, _r, tools) => {
          system = messages[0].content;
          rounds.push(CAT.size(tools));
          const findOffered = tools.some((t) => t.function.name === CAT.FIND);
          if (rounds.length === 1 && findOffered) return { choices: [{ message: { content: '', tool_calls: [{ id: 'f1', function: { name: CAT.FIND, arguments: JSON.stringify(pick) } }] } }] };
          return { choices: [{ message: { content: 'DONE', tool_calls: [] } }] };
        },
      },
    });
  } finally {
    if (before === undefined) delete process.env.STEP_TOOLS_CATALOGUE_CHARS; else process.env.STEP_TOOLS_CATALOGUE_CHARS = before;
  }
  return { setup: setup.name, rounds, systemChars: system.length };
}

async function measureAll(opts) {
  const out = [];
  for (const s of SETUPS) out.push(await measureOne(s, opts));
  return out;
}

const fmt = (r) => r.rounds.map((x, i) => `round ${i + 1}: ${x.tools} tools, ${x.chars} chars, ~${x.tokens} tokens`).join(' | ');

if (require.main === module) {
  (async () => {
    const big = Number.MAX_SAFE_INTEGER;
    const today = await measureAll({ over: big });
    const now = await measureAll();
    console.log(`threshold: ${CAT.overChars()} characters of tool schemas`);
    for (let i = 0; i < SETUPS.length; i++) {
      console.log(`${SETUPS[i].name}\n  without catalogue: ${fmt(today[i])}\n  with catalogue:    ${fmt(now[i])} (system text ${today[i].systemChars} -> ${now[i].systemChars} chars)`);
    }
    process.exit(0);
  })();
}

module.exports = { SETUPS, measureOne, measureAll, madeUpTools };

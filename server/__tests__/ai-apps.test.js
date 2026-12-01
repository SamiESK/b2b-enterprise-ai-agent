import { describe, it, expect, beforeEach } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// QuickMind in other AI apps (ADR 0014): the server half.
const require_ = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(HERE, '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');
const F = require_(path.resolve(SERVER, 'aiAppsFormat.js'));

describe('what leaves QuickMind is the user’s content, not ours', () => {
  it('strips every control block from a saved answer', () => {
    const t = 'Done.\n[REMINDER]{"title":"x"}[/REMINDER]\n[NOTE_CREATE]{}[/NOTE_CREATE]\nACTION_JSON:{"type":"send_email"}\nBye.';
    expect(F.stripControlBlocks(t)).toBe('Done.\n\nBye.');
  });

  it('keeps the same block list as the desktop renderer', () => {
    const desk = readFileSync(path.resolve(SERVER, '..', 'desktop', 'src', 'shared', 'control-blocks.js'), 'utf8');
    for (const re of F.CONTROL_BLOCKS) expect(desk, re.source).toContain(re.source);
  });

  it('turns our internal excerpt marker into a `kind`', () => {
    expect(F.memoryResult('[SOURCE_EXCERPT] (noted 2d ago) he said ship it')).toEqual({ kind: 'excerpt', text: '(noted 2d ago) he said ship it' });
    expect(F.memoryResult('(noted today) Prefers Friday deploys')).toEqual({ kind: 'memory', text: '(noted today) Prefers Friday deploys' });
  });
});

describe('inputs from another app are bounded', () => {
  it('clamps limits', () => {
    expect(F.clampLimit('5')).toBe(5);
    expect(F.clampLimit('9999', { max: 50 })).toBe(50);
    expect(F.clampLimit('-3')).toBe(10);
    expect(F.clampLimit('abc', { dflt: 7 })).toBe(7);
  });

  it('search text is literal, never a pattern', () => {
    expect(F.likePattern('50% off_now')).toBe('%50\\% off\\_now%');
    expect(F.likePattern('   ')).toBe(null);
    // A search is its words, not a phrase, and a plural finds its singular
    // ("interviews" missed "Designer interview questions", ADR 0038's scorecard).
    expect(F.searchWords('interviews')).toEqual(['interview']);
    expect(F.searchWords('do I have any notes about interviews?')).toEqual(['interview']);
    expect(F.searchWords('offsite budget')).toEqual(['offsite', 'budget']);
    expect(F.searchWords('note-interviews')).toEqual(['interview']);
    expect(F.searchWords('classes')).toEqual(['class']);
    expect(F.searchWords('address')).toEqual(['address']);
    expect(F.likePatterns('50% off_now')).toEqual(['%off%', '%now%']);
    expect(F.likePatterns('the')).toEqual(['%the%']);   // nothing left: the whole query, as before
    expect(F.likePatterns('   ')).toEqual([]);
    expect(F.likePattern('x'.repeat(500)).length).toBe(202);
  });

  it('ids are validated before they reach SQL', () => {
    expect(F.isUuid('0b3f6a52-8d0e-4c0a-9a53-3d8b8c1f2e11')).toBe(true);
    expect(F.isUuid("1' OR '1'='1")).toBe(false);
    expect(F.isConversationId('conv_1726_abc-9')).toBe(true);
    expect(F.isConversationId('../etc')).toBe(false);
  });
});

describe('meetings read the way the Meetings screen shows them', () => {
  const m = {
    id: 'm1', app_context: 'Zoom', duration_seconds: 1790, started_at: '2026-09-20T15:00:00Z',
    summary: '{"summary":"We agreed to ship v2 on Friday. Dana owns the notes."}',
    speaker_names: { 'Speaker 0': 'Dana' },
    transcript_json: [{ start: 5, speaker: 'Speaker 0', text: 'hi' }, { start: 3725, speaker: 'Speaker 1', text: 'bye' }],
    key_decisions: ['Ship Friday'], action_items: [{ task: 'Write notes', owner: 'Dana' }],
    live_notes: { sections: [{ heading: 'Plan', bullets: ['a'] }, { heading: 'Empty', bullets: [] }] },
  };

  it('title, participants and summary', () => {
    const it = F.meetingListItem(m);
    expect(it.title).toBe('We agreed to ship v2 on Friday');
    expect(it.participants).toEqual(['Dana', 'Speaker 1']);
    expect(it.duration_min).toBe(30);
    expect(it.summary).toBe('We agreed to ship v2 on Friday. Dana owns the notes.');
  });

  it('the list has no transcript to read labels from, so it falls back to the names', () => {
    expect(F.speakers({ speaker_names: { 'Speaker 0': 'Dana', 'Speaker 1': '' } })).toEqual(['Dana', 'Speaker 1']);
  });

  it('the document carries notes, decisions and owners; the transcript only on request', () => {
    const doc = F.meetingDocument(m);
    expect(doc).toContain('## Notes\n### Plan\n- a');
    expect(doc).not.toContain('Empty');
    expect(doc).toContain('- Ship Friday');
    expect(doc).toContain('- Write notes (Dana)');
    expect(doc).not.toContain('## Transcript');
    const full = F.meetingDocument(m, { transcript: true });
    expect(full).toContain('[0:05] Dana: hi');
    expect(full).toContain('[1:02:05] Speaker 1: bye');
  });

  it('a very long transcript is cut, and says so', () => {
    const long = { ...m, transcript_json: Array.from({ length: 3000 }, (_, i) => ({ start: i, speaker: 'Speaker 0', text: 'x'.repeat(40) })) };
    const doc = F.meetingDocument(long, { transcript: true });
    expect(doc).toContain('(transcript truncated)');
    expect(doc.length).toBeLessThan(F.TRANSCRIPT_MAX_CHARS + 2000);
  });
});

describe('commands and notes', () => {
  it('a conversation reads as User / QuickMind turns, cleaned', () => {
    const doc = F.commandDocument(
      { title: 'Plan Friday', updated_at: '2026-09-20T10:00:00Z', source: 'quickmind' },
      [{ role: 'user', content: 'remind me' }, { role: 'assistant', content: 'Set.\n[REMINDER]{}[/REMINDER]' }, { role: 'system', content: 'secret prompt' }],
    );
    expect(doc).toContain('**User:** remind me');
    expect(doc).toContain('**QuickMind:** Set.');
    expect(doc).not.toContain('REMINDER');
    expect(doc).not.toContain('secret prompt');
  });

  it('an imported chat says where it came from', () => {
    expect(F.commandDocument({ title: 't', updated_at: '2026-09-20T10:00:00Z', source: 'chatgpt' }, [])).toContain('Imported from chatgpt');
  });

  it('note list items carry a short snippet', () => {
    const n = F.noteListItem({ id: 'n', title: '', body: 'a\n\n'.repeat(300), updated_at: '2026-09-20T10:00:00Z' });
    expect(n.title).toBe('Untitled');
    expect(n.snippet.length).toBeLessThanOrEqual(200);
  });
});

// ── The gate, exercised for real with its dependencies stubbed ───────────────
function loadGate({ plan, planThrows = false, rateOk = true }) {
  const stub = (rel, exp) => {
    const id = require_.resolve(path.resolve(SERVER, rel));
    require_.cache[id] = { id, filename: id, loaded: true, exports: exp };
  };
  stub('middleware/authenticate.js', (req, res, next) => next());
  stub('db.js', { pool: { query: async () => ({ rows: [] }) } });
  stub('conversationSync.js', { upsertUser: async () => 'user-1' });
  stub('planGate.js', { getUserPlan: async () => { if (planThrows) throw new Error('db down'); return plan; } });
  stub('rateLimit.js', { hit: async () => ({ ok: rateOk, count: 1, limit: 120 }) });
  const routeId = require_.resolve(path.resolve(SERVER, 'routes', 'aiApps.js'));
  delete require_.cache[routeId];
  return require_(routeId).requireAiApps;
}

async function runGate(gate) {
  const res = { code: 200, body: null, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  let passed = false;
  await gate({ user: { sub: 's', email: 'e' } }, res, () => { passed = true; });
  return { passed, res };
}

describe('Pro and Max only — enforced by the server, failing closed', () => {
  beforeEach(() => {
    for (const k of Object.keys(require_.cache)) if (k.startsWith(SERVER) && !k.includes('node_modules') && !k.endsWith('aiAppsFormat.js') && !k.endsWith('config.js')) delete require_.cache[k];
  });

  it('Free is refused with a code the desktop can show', async () => {
    const { passed, res } = await runGate(loadGate({ plan: 'free' }));
    expect(passed).toBe(false);
    expect(res.code).toBe(403);
    expect(res.body.code).toBe('plan_required');
  });

  it('Pro and Max pass', async () => {
    for (const plan of ['pro', 'max']) expect((await runGate(loadGate({ plan }))).passed, plan).toBe(true);
  });

  it('an unknown plan is Free', async () => {
    expect((await runGate(loadGate({ plan: 'enterprise-typo' }))).passed).toBe(false);
  });

  it('a plan it cannot read is a DENY, not a pass', async () => {
    const { passed, res } = await runGate(loadGate({ plan: 'pro', planThrows: true }));
    expect(passed).toBe(false);
    expect(res.code).toBe(503);
  });

  it('the rate backstop answers 429', async () => {
    const { passed, res } = await runGate(loadGate({ plan: 'pro', rateOk: false }));
    expect(passed).toBe(false);
    expect(res.code).toBe(429);
  });
});

describe('wiring', () => {
  const ROUTE = read('routes', 'aiApps.js');
  it('every route is behind the gate, and nothing writes', () => {
    expect(ROUTE).toContain('router.use(requireAiApps);');
    expect(ROUTE.indexOf('router.use(requireAiApps);')).toBeLessThan(ROUTE.indexOf("router.get('/status'"));
    expect(ROUTE).not.toMatch(/router\.(post|put|patch|delete)\(/);
    expect(ROUTE).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
  });

  it('dictation is not exposed', () => {
    expect(ROUTE).not.toMatch(/router\.get\('\/dictation/);
    expect(ROUTE).not.toMatch(/FROM\s+\w*dictation/i);
  });

  it('every read is scoped to the user', () => {
    const SVC = read('aiAppsService.js');
    const selects = SVC.match(/SELECT[\s\S]*?(?=`|')/g) || [];
    const own = selects.filter((q) => /FROM (meetings|notes|conversations)/.test(q));
    expect(own.length).toBeGreaterThan(0);
    for (const q of own) expect(q, q.slice(0, 60)).toMatch(/user_id = \$\d|WHERE \$\{where\}/);
    expect(SVC).not.toMatch(/\b(INSERT|UPDATE|DELETE)\b/);
    // Messages are read only after the conversation's owner was checked.
    const cmd = SVC.slice(SVC.indexOf('async function getCommand'));
    expect(cmd.indexOf('user_id = $2')).toBeLessThan(cmd.indexOf('FROM messages'));
  });

  it('every answer carries the finished text, so every client reads the same words', () => {
    expect(ROUTE).toContain('res.json({ ...data, text: formatToolResult(tool, data) });');
  });

  it('mounted, and the flag is on the plans and in /subscription', () => {
    expect(read('index.js')).toContain("app.use('/api/ai-apps',       apiLimiter,  aiAppsRouter);");
    const cfg = require_(path.resolve(SERVER, 'config.js'));
    expect(cfg.getPlan('free').aiApps).toBe(false);
    expect(cfg.getPlan('pro').aiApps).toBe(true);
    expect(cfg.getPlan('max').aiApps).toBe(true);
    expect(read('routes', 'subscription.js')).toContain('aiApps: !!plan.aiApps,');
  });
});

describe('one tool layer, three places that must agree', () => {
  const DESK = path.resolve(SERVER, '..', 'desktop');
  it('the protocol core is the same file on the server and in the desktop bundle', () => {
    expect(read('mcpProtocol.js')).toBe(readFileSync(path.join(DESK, 'mcp', 'server-core.js'), 'utf8'));
  });

  it('the service knows every tool, in the category the protocol lists it under', () => {
    const P = require_(path.resolve(SERVER, 'mcpProtocol.js'));
    const S = read('aiAppsService.js');
    for (const t of P.TOOLS) expect(S, t.name).toMatch(new RegExp(`${t.name}: '${t.category}'`));
  });

  it('the desktop fallback formatter says exactly what the server says', () => {
    const desk = require_(path.join(DESK, 'lib', 'aiAppsTools.js'));
    const fixtures = [
      ['search_memory', { results: [] }],
      ['search_memory', { results: [{ kind: 'excerpt', text: 'x' }, { kind: 'memory', text: 'y' }] }],
      ['list_meetings', { meetings: [{ id: 'm1', title: 'Roadmap', started_at: '2026-09-20T15:00:00Z', duration_min: 30, participants: ['Dana'], summary: 'Ship.' }] }],
      ['list_meetings', { meetings: [] }],
      ['list_notes', { notes: [{ id: 'n', title: 'T', updated_at: '2026-09-20T15:00:00Z', snippet: 's' }] }],
      ['list_commands', { commands: [{ id: 'c', title: 'T', updated_at: '2026-09-20T15:00:00Z', messages: 2, source: 'chatgpt' }] }],
      ['get_note', { document: '# T' }],
    ];
    for (const [name, data] of fixtures) expect(F.formatToolResult(name, data), name).toBe(desk.formatResult(name, data));
  });
});

// Claude's directory requires tool descriptions that describe, never instruct:
// "no instructions about model behavior, other tools, or external instruction
// sources". Two slipped in before submission ("Use it before asking the user…",
// "Set include_transcript only when…"); this keeps them out.
describe('tool descriptions describe; they do not instruct', () => {
  const P = require_(path.resolve(SERVER, 'mcpProtocol.js'));
  const INSTRUCTING = /\b(use (it|this|these|them)|only when|you (should|must)|always|never|before asking|do not|don['’]t|make sure|prefer)\b/i;
  it('every tool and parameter description, and the server instructions', () => {
    for (const t of P.TOOLS) {
      expect(t.description, t.name).not.toMatch(INSTRUCTING);
      for (const [k, v] of Object.entries(t.inputSchema.properties || {})) {
        expect(v.description || '', `${t.name}.${k}`).not.toMatch(INSTRUCTING);
      }
    }
    expect(P.INSTRUCTIONS).not.toMatch(INSTRUCTING);
  });
});

describe('note and meeting search: every word, then any word', () => {
  const SRC = read('aiAppsService.js');
  it('both go through one word search, which falls back to any word only when no row has them all', () => {
    expect(SRC).toMatch(/async function listNotes[\s\S]{0,200}_wordSearch\(/);
    expect(SRC).toMatch(/async function listMeetings[\s\S]{0,400}_wordSearch\(/);
    expect(SRC).toMatch(/const rows = await run\(' AND '\);\s*return \(rows\.length \|\| pats\.length < 2\) \? rows : run\(' OR '\);/);
    expect(SRC).toMatch(/F\.likePatterns\(query\)/);
  });
});

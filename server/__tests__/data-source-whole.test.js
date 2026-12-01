import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * A data source's whole answer reaches the answer (2026-11-09).
 *
 * A MODHS tester asked for every facility in Compass as a Markdown file:
 * "Compass confirmed 183 facilities, but the results cut off partway through
 * the 7th one again. So modhs-facilities.md still has only 7 of 183 entries."
 * Compass's answer was cut to 8,000 characters (companyMcp RESULT_MAX), then to
 * 6,000 on its way to the answer (stepLoop's fence), and everything a request
 * looked up to 24,000 (LINES_MAX_CHARS). About 850 characters a facility: the
 * 7th.
 *
 * Compass answering with all 183, through the real resultText and the real
 * step loop; the tool model is scripted.
 */

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const M = require_(path.join(SERVER, 'companyMcp.js'));
const { runSteps } = require_(path.join(SERVER, 'agent/stepLoop.js'));
// The one bound left: what a model reads at all.
const MOST = require_(path.join(SERVER, 'promptTooLong.js')).MOST_A_MODEL_READS;

// One facility as Compass might list it: about 850 characters of JSON.
const facility = (i) => ({
  id: `FAC-${String(i).padStart(4, '0')}`,
  name: `Facility ${i} Medical Centre`,
  cluster: ['Central', 'Southern', 'Western', 'Eastern', 'Northern'][i % 5],
  city: `City ${i % 37}`,
  status: i % 9 === 0 ? 'closed' : 'open',
  type: ['Primary Care', 'Hospital', 'Clinic', 'Specialist'][i % 4],
  beds: 40 + (i * 7) % 300,
  address: `${i * 3} King Fahd Road, District ${i % 12}, Building ${i % 50}, Floor ${i % 6}`,
  phone: `+966 11 ${String(1000000 + i * 7919).slice(0, 7)}`,
  manager: `Dr. Manager Number ${i}`,
  services: ['Emergency', 'Radiology', 'Pharmacy', 'Laboratory', 'Outpatient', 'Dental', 'Maternity', 'Pediatrics'].slice(0, 3 + (i % 6)),
  hours: 'Sun-Thu 07:30-16:30; emergency 24/7',
  notes: `Accredited ${2010 + (i % 15)}. Serves the ${['north', 'south', 'east', 'west'][i % 4]} district and nearby villages; referral centre for ${i % 4 + 1} primary care sites. Parking on site; wheelchair access at the main entrance; interpreter services on request; visiting hours 16:00-20:00.`,
});
const ALL = Array.from({ length: 183 }, (_, k) => facility(k + 1));
const COMPASS_ANSWER = JSON.stringify({ total: 183, facilities: ALL }, null, 2);

const svc = { listMeetings: async () => ({ meetings: [] }), getMeeting: async () => null, listNotes: async () => ({ notes: [] }), getNote: async () => null, searchMemory: async () => ({ results: [] }) };
const sources = [{ id: 's1', name: 'Compass', description: 'MODHS facilities', ready: true, tools: [
  { name: 'list_facilities', description: 'Every facility', inputSchema: { type: 'object', properties: {} } },
] }];
const scripted = (rounds) => {
  let i = 0;
  return async (messages) => {
    const calls = rounds[i++] || [];
    scripted.seen.push(messages);
    return { choices: [{ message: { content: calls.length ? '' : 'DONE', tool_calls: calls.map((c, j) => ({ id: `t${i}${j}`, function: { name: c[0], arguments: JSON.stringify(c[1] || {}) } })) } }] };
  };
};
scripted.seen = [];

/** Compass's answer through the real resultText, the way callTool hands it on. */
const compass = (text) => M.stepTools(sources, 'u1', { call: async () => M.resultText({ content: [{ type: 'text', text }] }) });

async function lookUp(text, rounds = [[['compass__list_facilities', {}]], []]) {
  scripted.seen = [];
  return runSteps({
    userId: 'u1', command: 'Make a markdown file of all MODHS facilities', lookup: 'Compass: every facility',
    orgTools: compass(text), deps: { token: null, svc, complete: scripted(rounds) },
  });
}
const facilitiesIn = (s) => new Set((String(s).match(/FAC-\d{4}/g) || []));

describe('a data source\'s whole answer reaches the answer', () => {
  it('all 183 facilities, not the first 7 (the tester\'s exact symptom)', async () => {
    expect(COMPASS_ANSWER.length).toBeGreaterThan(140000); // about 790 characters a facility
    const r = await lookUp(COMPASS_ANSWER);
    const text = r.lines.join('\n');
    expect(facilitiesIn(text).size).toBe(183);
    expect(text).toContain('FAC-0183');
    expect(text).not.toContain('(cut');
  });

  it('the tool model, which only picks the next step, sees the start and is told the answer gets all of it', async () => {
    await lookUp(COMPASS_ANSWER);
    const toolMsg = scripted.seen[1].find((m) => m.role === 'tool');
    expect(toolMsg.content.length).toBeLessThanOrEqual(8000);
    expect(toolMsg.content).toMatch(/"chars":\s*\d{6}/);
    expect(toolMsg.content).toMatch(/the answer gets all of it/i);
  });

  it('a source\'s answer is never cut by itself, however long ("remove those limits")', () => {
    const big = 'x'.repeat(600000);
    expect(M.resultText({ content: [{ type: 'text', text: big }] })).toMatchObject({ cut: false, chars: 600000 });
    expect(M.resultText({ content: [{ type: 'text', text: big }] }).text).toHaveLength(600000);
  });

  it('only past what a model reads at all is anything cut, and then with how much: never a silent stop', async () => {
    const huge = 'x'.repeat(MOST + 50000);
    const r = await lookUp(huge);
    const text = r.lines.join('\n');
    expect(text).toMatch(/cut: the first [\d,]+ of [\d,]+ characters; more than a model reads in one request/);
    expect(text.length).toBeLessThanOrEqual(MOST + 300);
  });

  it('two answers that together pass it: the second is cut with a word, not dropped', async () => {
    const half = 'y'.repeat(Math.ceil(MOST * 0.6));
    let n = 0;
    const extra = M.stepTools(sources, 'u1', { call: async () => M.resultText({ content: [{ type: 'text', text: `${n++ === 0 ? '' : 'SECOND '}${half}` }] }) });
    const r = await runSteps({ userId: 'u1', command: 'x', lookup: 'Compass', orgTools: extra,
      deps: { token: null, svc, complete: scripted([[['compass__list_facilities', {}]], [['compass__list_facilities', { page: 2 }]], []]) } });
    const text = r.lines.join('\n');
    expect(text).toContain('SECOND');
    expect(text).toMatch(/cut: the first [\d,]+ of [\d,]+ characters/);
  });
});

describe('a file longer than one answer is finished from the same data', () => {
  const F = require_(path.join(SERVER, 'fileInPieces.js'));
  const { repairModelJson } = require_(path.join(SERVER, 'jsonRepair.js'));
  const { fileRoundMaterial } = require_(path.join(SERVER, 'fileMaterial.js'));

  it('each round gets the lookup results, first and whole: facility 183 is there to write', async () => {
    const r = await lookUp(COMPASS_ANSWER);
    const material = fileRoundMaterial({ lookupLines: r.lines, conversationHistory: [{ role: 'user', content: 'Make a markdown file of all MODHS facilities' }] });
    expect(material.startsWith('What was looked up for this request')).toBe(true);
    expect(facilitiesIn(material).size).toBe(183);
    // The first answer ran out of room at facility 40; the rounds go on from there.
    const raw = `{"type":"md","filename":"modhs-facilities.md","content":"# MODHS facilities\\n\\n${ALL.slice(0, 40).map((f) => `- ${f.id} ${f.name}`).join('\\n')}\\n- FAC-0041 Facil`;
    const asked = [];
    await F.finish({ raw, repair: repairModelJson, request: 'Make a markdown file of all MODHS facilities', material,
      ask: async (system, user) => { asked.push(user); return '{"content":"- FAC-0041 …","done":true}'; } });
    expect(asked).toHaveLength(1);
    expect(facilitiesIn(asked[0]).size).toBe(183); // 60,000 characters of material held about 75
    expect(asked[0]).toContain('FAC-0183');
    expect(asked[0]).not.toContain('(cut:');
  });

  it('without a lookup, the material is what it was', () => {
    expect(fileRoundMaterial({ screenOnly: 'A quarterly report', conversationHistory: [{ role: 'user', content: 'make it a PDF' }] }))
      .toBe("On the user's screen:\nA quarterly report\n\nThe conversation so far:\nUser: make it a PDF");
    expect(fileRoundMaterial({ editDocMode: true, fileText: 'Doc body' })).toBe('The document being edited:\nDoc body');
    expect(fileRoundMaterial({})).toBe('');
  });

  it('a round reads all its material; only past what a model reads at all is it cut, with a word', () => {
    expect(F.MATERIAL_MAX).toBe(MOST);
    const big = 'z'.repeat(400000);   // 60,000 until 2026-11-09, then 300,000
    expect(F.materialFor(big)).toBe(big);
    const m = 'y'.repeat(MOST + 10);
    expect(F.materialFor(m).endsWith(`… (cut: the first ${MOST.toLocaleString('en-US')} of ${(MOST + 10).toLocaleString('en-US')} characters)`)).toBe(true);
  });

  it('the screen, an attached file and each turn of the chat reach the rounds whole too', () => {
    const screen = 's'.repeat(50000), attached = 'a'.repeat(70000), turn = 't'.repeat(9000);
    const m = fileRoundMaterial({ screenOnly: screen, fileText: attached, conversationHistory: [{ role: 'assistant', content: turn }] });
    expect(m).toContain(screen);   // cut at 30,000 before
    expect(m).toContain(attached); // cut at 30,000 before
    expect(m).toContain(turn);     // cut at 3,000 before
    expect(fileRoundMaterial({ editDocMode: true, fileText: 'd'.repeat(90000) })).toContain('d'.repeat(90000)); // 40,000 before
  });

  it('the command route hands the rounds what this request looked up', () => {
    const ai = require_('node:fs').readFileSync(path.join(SERVER, 'routes', 'ai.js'), 'utf8');
    expect(ai).toMatch(/require\('\.\.\/fileMaterial'\)\.fileRoundMaterial\(\{[\s\S]{0,200}lookupLines: _googleLive && Array\.isArray\(_googleLive\.lines\) \? _googleLive\.lines : null/);
    // every lookup this request ran leaves its lines on _googleLive
    expect(ai).toMatch(/if \(_found\) _googleLive = _found;/);
  });
});

describe('nothing a lookup reads is cut for the answer ("remove those limits")', () => {
  const MS = require_(path.join(SERVER, 'integrations/microsoftTools.js'));
  const OT = require_(path.join(SERVER, 'integrations/officeText.js'));
  const longText = (n, tag) => `${'Line of the document. '.repeat(Math.ceil(n / 22)).slice(0, n)}\n${tag}`;

  async function readThrough(name, doc) {
    const s2 = { ...svc, getNote: async (u, id) => ({ id, document: doc }), getMeeting: async (u, id) => ({ id, document: doc }) };
    scripted.seen = [];
    return runSteps({ userId: 'u1', command: 'x', lookup: 'it', deps: { token: null, svc: s2, complete: scripted([[[name, { id: 'n1' }]], []]) } });
  }

  it('a note and a meeting\'s notes arrive whole (6,000 characters each before); the tool model sees the start and is told so', async () => {
    for (const tool of ['readNote', 'readMeeting']) {
      const r = await readThrough(tool, longText(40000, `THE END OF THE ${tool}`));
      const text = r.lines.join('\n');
      expect(text, tool).toContain(`│ THE END OF THE ${tool}`);
      expect(text, tool).not.toContain('(cut');
      const toolMsg = scripted.seen[1].find((m) => m.role === 'tool');
      expect(toolMsg.content.length, tool).toBeLessThanOrEqual(8000);
      expect(toolMsg.content, tool).toMatch(/the answer gets all of it/);
    }
  });

  it('an Outlook email\'s body arrives whole (8,000 before)', async () => {
    const body = longText(30000, 'SIGNED, DANA');
    const fetchImpl = async (url) => (/\$filter=conversationId/.test(decodeURIComponent(url))
      ? new Response(JSON.stringify({ value: [] }), { status: 200 })
      : new Response(JSON.stringify({ id: 'm1', subject: 'SOW', from: { emailAddress: { name: 'Dana', address: 'd@acme.com' } }, toRecipients: [], ccRecipients: [], receivedDateTime: '2026-11-02T20:14:00Z', conversationId: 'c1', body: { contentType: 'text', content: body } }), { status: 200 }));
    const d = await MS.readOutlookEmail('t', { id: 'm1' }, { timeZone: 'UTC', fetchImpl });
    expect(d.body).toHaveLength(body.length);
    expect(MS.LINES.readOutlookEmail({}, d).join('\n')).toContain('│ SIGNED, DANA');
  });

  it('a OneDrive file\'s text arrives whole (12,000 before)', async () => {
    const text = longText(50000, 'LAST LINE OF THE FILE');
    const fetchImpl = async (url) => (/\/content$/.test(url)
      ? new Response(Buffer.from(text), { status: 200 })
      : new Response(JSON.stringify({ id: 'f1', name: 'notes.txt', size: text.length, file: { mimeType: 'text/plain' } }), { status: 200 }));
    const d = await MS.readMicrosoftFile('t', { id: 'f1' }, { fetchImpl });
    expect(d.text).toHaveLength(text.length);
    expect(MS.LINES.readMicrosoftFile({}, d).join('\n')).toContain('│ LAST LINE OF THE FILE');
  });

  it('a spreadsheet arrives with every row (2,000 a sheet before)', async () => {
    const ExcelJS = require_('exceljs');
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Facilities');
    for (let i = 1; i <= 5000; i++) ws.addRow([`FAC-${i}`, `Facility ${i}`]);
    const buffer = Buffer.from(await wb.xlsx.writeBuffer());
    const r = await OT.extractText({ name: 'facilities.xlsx', buffer });
    expect(r.text).toContain('FAC-5000,Facility 5000');
    expect(r.text).not.toMatch(/first \d+ of/);
  });
});

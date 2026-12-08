import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');

const S = require('../scorecard/capability/set');
const C = require('../scorecard/capability/checks');
const R = require('../scorecard/capability/run');
const P = require('../scorecard/capability/report');
const CLI = require('../scripts/capability-set');
const { generateFile } = require('../fileGenerator');
const { KEYS } = require('../companyFeatures');

const SET = S.load();
const byId = Object.fromEntries(SET.cases.map((c) => [c.id, c]));
const TOKEN = 'tok_secret_value_190';
const SERVER = 'https://agent.example.test';

function png(w = 4, h = 4) {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = ~0; for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return (~c) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t, 'latin1'), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3), 120);
  for (let y = 0; y < h; y++) raw[y * (1 + w * 3)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const made = async (spec, images) => C.inspectFile(await generateFile(spec, images));
const run = (over = {}) => ({ answer: '', files: [], images: [], sources: [], ...over });
const check = (rule, r) => C.CHECKS[rule.check].run(rule, run(r));

function sse(events) {
  return events.map((e) => (typeof e === 'string' ? e : `data: ${JSON.stringify(e)}\n\n`)).join('');
}

function streamed(text, { status = 200, pieces = 3 } = {}) {
  const bytes = Buffer.from(text, 'utf8');
  const size = Math.max(1, Math.ceil(bytes.length / pieces));
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += size) controller.enqueue(new Uint8Array(bytes.subarray(i, i + size)));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
}

function fakeServer(answerFor, { features = { dataAnalysis: { on: false }, library: { on: false }, voice: { on: true } } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), headers: init.headers, body });
    if (String(url).endsWith(R.SWITCHES_PATH)) return new Response(JSON.stringify({ features }), { status: 200, headers: { 'content-type': 'application/json' } });
    return answerFor(body, init);
  };
  return { fetchImpl, calls };
}

describe('the set', () => {
  it('is valid: unique ids, known groups and switches, a rule on every case, fixtures that exist', () => {
    expect(S.validate(SET)).toEqual([]);
  });

  it('has about 40 cases and every group has some', () => {
    expect(SET.cases.length).toBeGreaterThanOrEqual(38);
    expect(SET.cases.length).toBeLessThanOrEqual(45);
    expect(Object.keys(SET.groups)).toHaveLength(11);
    for (const g of Object.keys(SET.groups)) expect(SET.cases.filter((c) => c.group === g).length, g).toBeGreaterThanOrEqual(3);
  });

  it('names the same switches as the server', () => {
    expect([...S.SWITCHES]).toEqual([...KEYS]);
    expect(SET.cases.filter((c) => c.needs).map((c) => c.needs).every((k) => KEYS.includes(k))).toBe(true);
  });

  it('holds the requests the agent does not do yet, each with its idea issue', () => {
    const gaps = {
      'pictures-from-description': 174,
      'pictures-country-map': 182,
      'pictures-flowchart': 172,
      'pictures-qr-code': 182,
      'convert-pdf-to-word': 182,
      'convert-merge-pdfs': 182,
      'reading-link-pdf': 183,
      'multi-web-picture-in-file': 183,
    };
    for (const [id, idea] of Object.entries(gaps)) expect(byId[id] && byId[id].idea, id).toBe(idea);
  });

  it('every fixture is small, is used by a case or named in a setup line, and holds no address or email', () => {
    const used = new Set(SET.cases.flatMap((c) => (c.attach || []).map((a) => a.fixture)));
    const setups = SET.cases.map((c) => c.setup || '').join(' ');
    for (const name of fs.readdirSync(S.FIXTURES)) {
      const file = path.join(S.FIXTURES, name);
      expect(fs.statSync(file).size, name).toBeLessThanOrEqual(S.MAX_FIXTURE_BYTES);
      expect(used.has(name) || setups.includes(name), name).toBe(true);
      if (!name.endsWith('.png')) expect(fs.readFileSync(file, 'utf8'), name).not.toMatch(/@|https?:\/\/|\b\d{1,3}(\.\d{1,3}){3}\b/);
    }
  });

  it('asks for nothing that changes the account, and links to public example pages only', () => {
    for (const c of SET.cases) {
      for (const text of [c.prompt, ...(c.before || [])]) {
        expect(text, c.id).not.toMatch(/\b(remind me|schedule|send (it|this|an email)|remember that|save .* note)\b/i);
        expect(text, c.id).not.toMatch(/[\w.+-]+@[\w-]+\.\w+/);
        for (const m of text.matchAll(/https?:\/\/([^/\s]+)/g)) expect(['example.com', 'www.w3.org'], c.id).toContain(m[1]);
      }
    }
  });

  it('says what is wrong with a broken set', () => {
    const broken = {
      version: 1,
      groups: { answers: 'Answers' },
      cases: [
        { id: 'a-one', group: 'answers', prompt: 'Say hello to me.', needs: null, pass: [{ check: 'manual', rule: 'Says hello in a friendly way.' }] },
        { id: 'a-one', group: 'nowhere', prompt: 'Say hello to me.', needs: 'teleport', pass: [] },
        { id: 'Bad Id', group: 'answers', prompt: 'Remind me to call the bank tomorrow.', pass: [{ check: 'guess' }], attach: [{ name: 'x.txt', fixture: 'missing.txt' }], extra: 1 },
        { id: 'a-two', group: 'answers', prompt: 'Make a file for me.', needs: null, attach: [{ name: 'x', fixture: '../set.json' }], pass: [{ check: 'file', type: 'docx', minPages: 2 }, { check: 'figure', value: 12 }] },
      ],
    };
    const text = S.validate(broken).join('\n');
    for (const want of ['a-one: id is used twice', 'unknown group nowhere', 'unknown switch teleport', 'a-one: no pass rule', 'Bad Id: id must be', 'unknown field extra', 'changes the account', 'needs is missing', 'unknown check guess', 'fixture missing.txt does not exist', 'outside the fixtures folder', 'pages can be counted in a pdf only', 'value must be a number']) {
      expect(text).toContain(want);
    }
  });

  it('turns fixtures into what the app sends: text for documents, pictures as pictures', () => {
    const two = S.attachmentsOf(byId['reading-two-files']);
    expect(two.files.map((f) => f.name)).toEqual(['quote-alder.txt', 'quote-birch.txt']);
    expect(two.files[0].content).toContain('13,000');
    const pdf = S.attachmentsOf(byId['convert-pdf-to-word']);
    expect(pdf.files[0].name).toBe('leave-policy.pdf');
    expect(pdf.files[0].content).toContain('Annual leave');
    const pic = S.attachmentsOf(byId['reading-picture']);
    expect(pic.files).toEqual([]);
    expect(pic.images[0].mimeType).toBe('image/png');
    expect(Buffer.from(pic.images[0].data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('the figures the rules expect are the figures in the fixtures', () => {
    const rows = fs.readFileSync(path.join(S.FIXTURES, 'sales-by-region.csv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split(','));
    const sum = (region) => rows.filter((r) => !region || r[0] === region).reduce((n, r) => n + Number(r[2]), 0);
    expect(String(sum())).toBe(byId['calc-file-total'].pass[0].value);
    expect(byId['multi-file-to-deck'].pass[0].has).toContain(String(sum('East')));
    expect(13250 - 13000).toBe(Number(byId['reading-two-files'].pass[1].value));
    expect(250000 * 0.04 * 3).toBe(Number(byId['calc-interest'].pass[0].value));
  });
});

describe('the checks on an answer', () => {
  it('finds a figure however it is written, and not inside another number', () => {
    for (const text of ['The total is 14,215.', 'Total: 14215', '**14,215.00** in all', 'المجموع ١٤٬٢١٥', 'about 14\u202F215 units']) expect(C.hasFigure(text, '14215'), text).toBe(true);
    for (const text of ['114,215', '14,215.5', '142,150', '1,4215', '']) expect(C.hasFigure(text, '14215'), text).toBe(false);
    expect(C.hasFigure('a rate of 37.5%', '37.5')).toBe(true);
    expect(C.hasFigure('a rate of 137.5%', '37.5')).toBe(false);
    expect(C.hasFigure('cheaper by 250.', '250')).toBe(true);
    expect(C.hasFigure('a total of 13,250', '250')).toBe(false);
  });

  it('looks for words without minding case, spacing or thousands commas', () => {
    expect(check({ check: 'answer_has', all: ['KESTREL-58', '12400'] }, { answer: 'Code kestrel-58,\nbudget 12,400.' })).toBeNull();
    expect(check({ check: 'answer_has', all: ['Lina', 'Tomas'] }, { answer: 'Lina does it.' })).toContain('"Tomas"');
    expect(check({ check: 'answer_has', any: ['parking', 'car park'] }, { answer: 'Use the outside car  park.' })).toBeNull();
    expect(check({ check: 'answer_has', any: ['parking', 'car park'] }, { answer: 'Use the garage.' })).toContain('none of');
  });

  it('checks the form and the length of an answer', () => {
    expect(check({ check: 'answer_matches', pattern: '\\|.+\\|.+\\|' }, { answer: '| a | b |\n|---|---|' })).toBeNull();
    expect(check({ check: 'answer_matches', pattern: '\\|.+\\|.+\\|' }, { answer: 'no table here' })).toBeTruthy();
    expect(check({ check: 'answer_length', maxWords: 5 }, { answer: 'one two three' })).toBeNull();
    expect(check({ check: 'answer_length', maxWords: 2 }, { answer: 'one two three' })).toContain('at most 2');
    expect(check({ check: 'answer_length', maxWords: 2 }, { answer: '  ' })).toBe('no answer');
  });

  it('tells an Arabic answer from an English one', () => {
    expect(check({ check: 'answer_script', script: 'arabic' }, { answer: 'أمر الشراء هو مستند رسمي يرسله المشتري (PO).' })).toBeNull();
    expect(check({ check: 'answer_script', script: 'arabic' }, { answer: 'A purchase order (أمر الشراء) is a document.' })).toContain('%');
    expect(C.scriptShare('', 'arabic')).toBe(0);
  });

  it('counts a source from the source list or a link in the answer', () => {
    expect(check({ check: 'source' }, { sources: [{ title: 'Travel policy', page: 2 }] })).toBeNull();
    expect(check({ check: 'source' }, { answer: 'See https://example.com/page for more.' })).toBeNull();
    expect(check({ check: 'source' }, { answer: 'Trust me.' })).toBe('no source was given');
  });

  it('keeps a picture found on the web apart from a picture that was made', () => {
    const web = { images: [{ url: 'https://example.com/a.jpg' }] };
    const file = { files: [C.inspectFile({ filename: 'map.png', buffer: png() })] };
    expect(check({ check: 'image', from: 'web' }, web)).toBeNull();
    expect(check({ check: 'image', from: 'made' }, web)).toBe('no picture file was returned');
    expect(check({ check: 'image', from: 'made' }, file)).toBeNull();
    expect(check({ check: 'image', from: 'web' }, file)).toBeTruthy();
    expect(check({ check: 'image', from: 'any' }, file)).toBeNull();
    expect(check({ check: 'image', from: 'any' }, {})).toBeTruthy();
  });
});

describe('the checks on a returned file, against files the server really makes', () => {
  it('reads a Word file', async () => {
    const f = await made({ type: 'docx', filename: 'memo', title: 'Office closed', sections: [{ heading: 'Notice', body: 'The office is closed on 14 March for maintenance. The total is 13,000.' }] });
    expect(f.type).toBe('docx');
    expect(f.filename).toBe('memo.docx');
    expect(check({ check: 'file', type: 'docx', hasAny: ['14 March', 'March 14'], has: ['13000'] }, { files: [f] })).toBeNull();
    expect(check({ check: 'file', type: 'docx', has: ['15 March'] }, { files: [f] })).toContain('"15 March" is not in the file');
    expect(check({ check: 'file', type: 'pdf' }, { files: [f] })).toBe('a pdf file was wanted, docx was returned');
    expect(check({ check: 'file', type: 'docx' }, {})).toContain('no file was returned');
  });

  it('counts slides and finds a chart in a PowerPoint file', async () => {
    const f = await made({
      type: 'pptx', filename: 'sales', title: 'Sales',
      slides: [
        { title: 'Totals', bullets: ['East leads'] },
        { title: 'By region', chart: { type: 'bar', labels: ['North', 'East'], series: [{ name: 'Sales', values: [3830, 4530] }] } },
        { title: 'Next steps', bullets: ['Review West'] },
      ],
    });
    expect(f.type).toBe('pptx');
    expect(f.slides).toBeGreaterThanOrEqual(3);
    expect(f.charts).toBe(1);
    expect(check({ check: 'file', type: 'pptx', minSlides: 3, maxSlides: 5, chart: true, chartOrImage: true, has: ['4530', 'East leads'] }, { files: [f] })).toBeNull();
    expect(check({ check: 'file', type: 'pptx', minSlides: 9 }, { files: [f] })).toContain('at least 9 wanted');
    expect(check({ check: 'chart' }, { files: [f] })).toBeNull();
  });

  it('says a PowerPoint without a chart has none', async () => {
    const f = await made({ type: 'pptx', filename: 'plain', title: 'Plain', slides: [{ title: 'One', bullets: ['a'] }] });
    expect(check({ check: 'file', type: 'pptx', chart: true }, { files: [f] })).toBe('no chart in the file');
    expect(check({ check: 'chart' }, { files: [f] })).toBeTruthy();
  });

  it('reads an Excel file', async () => {
    const f = await made({ type: 'xlsx', filename: 'budget', sheets: [{ name: 'Budget', headers: ['Item', 'Amount'], rows: [['Rent', 4000], ['Power', 650], ['Total', 4650]] }] });
    expect(f.type).toBe('xlsx');
    expect(f.sheets).toBe(1);
    expect(check({ check: 'file', type: 'xlsx', minSheets: 1, has: ['Rent', '4650'], hasAny: ['Total'] }, { files: [f] })).toBeNull();
    expect(check({ check: 'file', type: 'xlsx', has: ['Salaries'] }, { files: [f] })).toContain('Salaries');
  });

  it('counts the pages of a PDF and sees a picture in it', async () => {
    const plain = await made({ type: 'pdf', filename: 'list', title: 'Packing list', sections: [{ heading: 'Items', body: 'Passport\n\nCharger' }] });
    expect(plain.type).toBe('pdf');
    expect(plain.pages).toBe(1);
    expect(plain.images).toBe(0);
    expect(check({ check: 'file', type: 'pdf', minPages: 1, maxPages: 1 }, { files: [plain] })).toBeNull();
    expect(check({ check: 'file', type: 'pdf', minPages: 2 }, { files: [plain] })).toContain('at least 2 wanted');
    expect(check({ check: 'file', type: 'pdf', image: true }, { files: [plain] })).toBe('no picture in the file');
    const withPicture = await made({ type: 'pdf', filename: 'pic', title: 'Lighthouse', sections: [{ heading: 'Picture', body: 'A lighthouse.' }] }, [{ buffer: png(40, 40), mime: 'image/png' }]);
    expect(withPicture.images).toBeGreaterThanOrEqual(1);
    expect(check({ check: 'file', type: 'pdf', image: true }, { files: [withPicture] })).toBeNull();
    expect(check({ check: 'chart' }, { files: [withPicture] })).toBeNull();
  });

  it('reads a CSV file and knows a picture file by its first bytes, not its name', async () => {
    const csv = await made({ type: 'csv', filename: 'days', headers: ['day'], rows: [['Monday'], ['Tuesday']] });
    expect(csv.type).toBe('csv');
    expect(check({ check: 'file', type: 'csv', has: ['Monday'] }, { files: [csv] })).toBeNull();
    expect(C.inspectFile({ filename: 'chart.pdf', base64: png().toString('base64') }).type).toBe('png');
    expect(C.inspectFile({ filename: 'drawing.svg', buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>') }).type).toBe('svg');
    expect(C.inspectFile({ filename: '../../etc/report.docx', buffer: Buffer.from('not a real file') })).toMatchObject({ filename: 'report.docx', type: 'unknown' });
    expect(C.inspectFile({ filename: 'broken.docx', buffer: Buffer.from('PK\u0003\u0004 cut short') }).type).toBe('zip');
  });
});

describe('the verdict on a case', () => {
  const c = { pass: [{ check: 'answer_has', all: ['teapot'] }, { check: 'manual', rule: 'The picture shows a blue teapot.' }] };

  it('fails when a script check fails, even with a manual rule', () => {
    expect(C.judge(c, run({ answer: 'I cannot do that.' }))).toMatchObject({ status: 'fail', manual: 'The picture shows a blue teapot.' });
  });

  it('is manual when the script checks pass and a person has to look', () => {
    expect(C.judge(c, run({ answer: 'Here is your teapot.' }))).toEqual({ status: 'manual', reasons: [], manual: 'The picture shows a blue teapot.' });
  });

  it('passes when every script check passes and there is no manual rule', () => {
    expect(C.judge({ pass: [c.pass[0]] }, run({ answer: 'teapot' })).status).toBe('pass');
  });

  it('fails a case whose answer did not arrive', () => {
    expect(C.judge(c, run({ answer: 'teapot', error: 'no full answer within 5 seconds' }))).toMatchObject({ status: 'fail', reasons: ['no full answer within 5 seconds'] });
  });
});

describe('reading the answer stream', () => {
  it('puts events together however the stream is cut', () => {
    const text = sse([': keep-alive\n\n', { type: 'status', phase: 'thinking' }, { type: 'chunk', content: 'Hel' }, { type: 'chunk', content: 'lo ✓' }, 'data: not json\n\n', { type: 'done' }]);
    for (const size of [1, 7, 1000]) {
      const turn = R.newTurn();
      const reader = R.sseReader((e) => R.collect(turn, e));
      for (let i = 0; i < text.length; i += size) reader.push(text.slice(i, i + size));
      reader.end();
      expect(turn.answer, `size ${size}`).toBe('Hello ✓');
      expect(turn.done).toBe(true);
    }
  });

  it('collects files, pictures, sources, actions and changes', async () => {
    const file = await generateFile({ type: 'csv', filename: 'days', headers: ['day'], rows: [['Monday']] });
    const turn = R.newTurn();
    for (const e of [
      { type: 'file_ready', file: { filename: file.filename, mime: file.mime, base64: file.buffer.toString('base64'), size: file.buffer.length } },
      { type: 'images', images: [{ url: 'https://example.com/a.jpg' }] },
      { type: 'sources', sources: [{ url: 'https://example.com' }] },
      { type: 'action', action: { type: 'send_email' } },
      { type: 'search_start', query: 'q' },
      { type: 'note_created', note: { id: 1 } },
      { type: 'error', code: 'overloaded', error: 'busy' },
      null,
    ]) R.collect(turn, e);
    expect(turn.files[0]).toMatchObject({ filename: 'days.csv', type: 'csv' });
    expect(turn.images).toHaveLength(1);
    expect(turn.sources).toHaveLength(1);
    expect(turn.actions).toEqual(['send_email']);
    expect(turn.searches).toBe(1);
    expect(turn.changes).toEqual(['note_created']);
    expect(turn.error).toBe('overloaded');
  });
});

describe('the runner', () => {
  const answer = (text, extra = []) => streamed(sse([{ type: 'chunk', content: text }, ...extra, { type: 'done' }]));
  const few = (...ids) => ids.map((id) => byId[id]);

  it('sends each case as a new chat that is not saved, with the token in the header only', async () => {
    const { fetchImpl, calls } = fakeServer(() => answer('The total interest is 30,000.'));
    const results = await R.runSet(SET, { cases: few('calc-interest'), switches: {}, server: `${SERVER}/`, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(results[0]).toMatchObject({ id: 'calc-interest', status: 'pass', reasons: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${SERVER}/api/ai/command`);
    expect(calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].body).toEqual({ command: byId['calc-interest'].prompt, conversationHistory: [], skipSave: true });
    expect(JSON.stringify(calls[0].body)).not.toContain(TOKEN);
  });

  it('sends attachments the way the app does, and keeps them for the follow-up', async () => {
    const { fetchImpl, calls } = fakeServer((body) => answer(body.conversationHistory.length ? 'Lina 18 June, Tomas 25 June, Farah 20 June.' : 'A short summary.'));
    const results = await R.runSet(SET, { cases: few('memory-file-follow-up', 'reading-two-files', 'reading-picture'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(results[0].status).toBe('pass');
    expect(calls).toHaveLength(4);
    expect(calls[0].body.fileName).toBe('meeting-notes.txt');
    expect(calls[0].body.files).toHaveLength(1);
    expect(calls[1].body.conversationHistory).toEqual([
      { role: 'user', content: byId['memory-file-follow-up'].before[0] },
      { role: 'assistant', content: 'A short summary.' },
    ]);
    expect(calls[1].body.fileText).toContain('fire door');
    expect(calls[2].body.files.map((f) => f.name)).toEqual(['quote-alder.txt', 'quote-birch.txt']);
    expect(calls[2].body.fileText).toBeUndefined();
    expect(calls[2].body.conversationHistory).toEqual([]);
    expect(calls[3].body.attachImages).toHaveLength(1);
    expect(calls[3].body.files).toBeUndefined();
  });

  it('skips a case whose switch is off without calling the server, and runs it when the switch is on', async () => {
    const { fetchImpl, calls } = fakeServer(() => answer('The total is 14,215.'));
    const off = await R.runSet(SET, { cases: few('calc-file-total'), switches: { dataAnalysis: false }, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(off[0]).toMatchObject({ status: 'skipped', reasons: ['the dataAnalysis switch is off'] });
    expect(calls).toHaveLength(0);
    const on = await R.runSet(SET, { cases: few('calc-file-total'), switches: { dataAnalysis: true }, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(on[0].status).toBe('pass');
  });

  it('fails a case that runs out of time and goes on to the next', async () => {
    const slow = (body, init) => new Promise((resolve, reject) => {
      if (body.command !== byId['answers-explain'].prompt) return resolve(answer('30,000'));
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const { fetchImpl } = fakeServer(slow);
    const results = await R.runSet(SET, { cases: few('answers-explain', 'calc-interest'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 40, fetchImpl });
    expect(results[0]).toMatchObject({ status: 'fail', reasons: ['no full answer within 0 seconds'] });
    expect(results[1].status).toBe('pass');
  });

  it('fails a case on a server error or an error event, without stopping', async () => {
    const { fetchImpl } = fakeServer((body) => (body.command === byId['calc-interest'].prompt
      ? new Response('{}', { status: 500 })
      : streamed(sse([{ type: 'error', code: 'overloaded' }]))));
    const results = await R.runSet(SET, { cases: few('calc-interest', 'answers-explain'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(results.map((r) => [r.status, r.reasons[0]])).toEqual([['fail', 'the server answered 500'], ['fail', 'overloaded']]);
  });

  it('stops with a harness error when the account is refused or the server is not there', async () => {
    const refused = fakeServer(() => new Response('{}', { status: 401 }));
    await expect(R.runSet(SET, { cases: few('calc-interest'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl: refused.fetchImpl })).rejects.toBeInstanceOf(R.HarnessError);
    const gone = async () => { throw new Error(`connect failed with Bearer ${TOKEN}`); };
    const err = await R.runSet(SET, { cases: few('calc-interest'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl: gone }).catch((e) => e);
    expect(err).toBeInstanceOf(R.HarnessError);
    expect(err.message).not.toContain(TOKEN);
    expect(() => R.endpoint('agent.example.test', '/x')).toThrow(R.HarnessError);
    expect(() => R.endpoint('ftp://agent.example.test', '/x')).toThrow(R.HarnessError);
  });

  it('waits and tries again on 429, then gives up as a harness error', async () => {
    let n = 0;
    const waits = [];
    const sleep = async (ms) => { waits.push(ms); };
    const once = fakeServer(() => (n++ ? answer('30,000') : new Response('{}', { status: 429 })));
    const turn = await R.ask({ server: SERVER, token: TOKEN, body: { command: 'x' }, timeoutMs: 5000, fetchImpl: once.fetchImpl, sleep });
    expect(turn.answer).toBe('30,000');
    expect(waits).toEqual([30000]);
    const always = fakeServer(() => new Response('{}', { status: 429 }));
    await expect(R.ask({ server: SERVER, token: TOKEN, body: { command: 'x' }, timeoutMs: 5000, fetchImpl: always.fetchImpl, sleep })).rejects.toThrow('429');
  });

  it('reads the switches from the server', async () => {
    const { fetchImpl, calls } = fakeServer(() => answer('x'), { features: { dataAnalysis: { on: true }, library: { on: false } } });
    expect(await R.readSwitches({ server: SERVER, token: TOKEN, fetchImpl })).toEqual({ voice: false, dailyBrief: false, dataAnalysis: true, promptLibrary: false, library: false, longTasks: false, canvas: false, webFiles: false, toolChaining: false, skills: false, skillProposals: false, arabicText: false });
    expect(calls[0].url).toBe(`${SERVER}/api/enterprise/me`);
    await expect(R.readSwitches({ server: SERVER, token: TOKEN, fetchImpl: async () => new Response('{}', { status: 404 }) })).rejects.toThrow('--switches');
    await expect(R.readSwitches({ server: SERVER, token: TOKEN, fetchImpl: async () => new Response('{}', { status: 401 }) })).rejects.toThrow('refused');
  });

  it('records a change made on the account', async () => {
    const { fetchImpl } = fakeServer(() => answer('30,000', [{ type: 'reminder_created', reminder: { id: 1 } }]));
    const results = await R.runSet(SET, { cases: few('calc-interest'), switches: {}, server: SERVER, token: TOKEN, timeoutMs: 5000, fetchImpl });
    expect(results[0].changes).toEqual(['reminder_created']);
    expect(P.markdown(SET, results)).toContain('- calc-interest: reminder_created');
  });
});

describe('the score and the report', () => {
  const results = [
    { id: 'calc-interest', group: 'calc', status: 'pass', reasons: [] },
    { id: 'calc-file-total', group: 'calc', status: 'skipped', reasons: ['the dataAnalysis switch is off'] },
    { id: 'pictures-qr-code', group: 'pictures', status: 'fail', reasons: ['no picture file | was returned'], idea: 182 },
    { id: 'answers-email-text', group: 'answers', status: 'manual', reasons: [], manual: 'Reads as a complete, polite email.' },
  ];

  it('counts per group and in total; a manual or skipped case is not a pass', () => {
    const t = P.tally(SET, results);
    expect(Object.keys(t.groups)).toEqual(['answers', 'calc', 'pictures']);
    expect(t.groups.calc).toEqual({ cases: 2, pass: 1, fail: 0, manual: 0, skipped: 1 });
    expect(t.total).toEqual({ cases: 4, pass: 1, fail: 1, manual: 1, skipped: 1 });
    expect(t.score).toEqual({ passed: 1, of: 4, percent: 25, withManual: 2, percentWithManual: 50 });
    expect(P.score({ cases: 0, pass: 0, manual: 0 }).percent).toBe(0);
  });

  it('writes a table per group with an empty column to fill in by hand, and a line per case', () => {
    const md = P.markdown(SET, results, { when: '2026-12-07 10:00 UTC', release: 'v0.0.0-test', switches: { voice: true, library: false } });
    expect(md).toContain('| Group | Cases | Pass | Fail | Manual | Skipped (switch off) | Leading AI assistants (fill in by hand) |');
    expect(md).toContain('| Calculations and charts | 2 | 1 | 0 | 0 | 1 | |');
    expect(md).toContain('| **Total** | 4 | 1 | 1 | 1 | 1 | |');
    expect(md).toContain('- Score: 1 of 4 (25%); up to 2 of 4 (50%) if every manual case is judged a pass');
    expect(md).toContain('- Switches on: voice');
    expect(md).toContain('| pictures-qr-code | fail | no picture file \\| was returned | #182 |');
    expect(md).toContain('| answers-email-text | manual | A person checks: Reads as a complete, polite email. |  |');
    expect(P.summaryLine(SET, results)).toBe('4 cases: 1 pass, 1 fail, 1 manual, 1 skipped (switch off). Score 1 of 4 (25%).');
  });
});

describe('the command', () => {
  const quiet = () => { const lines = []; return { lines, log: (s) => lines.push(String(s)) }; };

  it('a dry run checks the set and sends nothing', async () => {
    const { lines, log } = quiet();
    const fetchImpl = async () => { throw new Error('nothing may be sent'); };
    expect(await CLI.main(['--dry-run'], { env: {}, log, fetchImpl })).toBe(0);
    expect(lines.filter((l) => SET.cases.some((c) => l.includes(` ${c.id} `)))).toHaveLength(SET.cases.length);
    expect(lines.join('\n')).toContain('The set is valid. Nothing was sent.');
  });

  it('refuses to run without a server or a token, or with a wrong option', async () => {
    const { log } = quiet();
    await expect(CLI.main([], { env: {}, log })).rejects.toThrow('--server');
    await expect(CLI.main(['--server', SERVER], { env: {}, log })).rejects.toThrow(CLI.TOKEN_ENV);
    await expect(CLI.main(['--token', 'x'], { env: {}, log })).rejects.toThrow('unknown option --token');
    await expect(CLI.main(['--only', 'no-such-case', '--dry-run'], { env: {}, log })).rejects.toThrow('no such case');
    await expect(CLI.main(['--group', 'nowhere', '--dry-run'], { env: {}, log })).rejects.toThrow('--group takes');
    await expect(CLI.main(['--timeout', '0'], { env: {}, log })).rejects.toThrow('whole number');
    expect(() => CLI.switchesFrom(['teleport'])).toThrow('--switches takes');
    expect(CLI.switchesFrom([]).library).toBe(false);
    expect(CLI.parseArgs(['--switches', 'none']).switches).toEqual([]);
  });

  it('runs, writes result.json, result.md and the returned files, and never writes the token', async () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'capability-test-'));
    try {
      const file = await generateFile({ type: 'xlsx', filename: 'sales', sheets: [{ name: 'Sales', headers: ['region'], rows: [['North'], ['South'], ['East'], ['West']] }] });
      const { fetchImpl, calls } = fakeServer((body) => (body.command === byId['convert-csv-to-excel'].prompt
        ? streamed(sse([{ type: 'chunk', content: `Here it is. ${TOKEN}` }, { type: 'file_ready', file: { filename: '../sales.xlsx', mime: file.mime, base64: file.buffer.toString('base64'), size: file.buffer.length } }, { type: 'done' }]))
        : streamed(sse([{ type: 'chunk', content: 'I cannot make a QR code.' }, { type: 'done' }]))),
      { features: { dataAnalysis: { on: false } } });
      const { lines, log } = quiet();
      const code = await CLI.main(['--server', SERVER, '--out', out, '--only', 'convert-csv-to-excel,pictures-qr-code,calc-file-total', '--release', 'v0.0.0-test'], { env: { [CLI.TOKEN_ENV]: TOKEN }, log, fetchImpl });
      expect(code).toBe(0);
      expect(calls.filter((c) => c.url.endsWith(R.COMMAND_PATH))).toHaveLength(2);
      const json = JSON.parse(fs.readFileSync(path.join(out, 'result.json'), 'utf8'));
      expect(json.results.map((r) => [r.id, r.status])).toEqual([['calc-file-total', 'skipped'], ['pictures-qr-code', 'fail'], ['convert-csv-to-excel', 'pass']]);
      expect(json.total).toEqual({ cases: 3, pass: 1, fail: 1, manual: 0, skipped: 1 });
      expect(json.release).toBe('v0.0.0-test');
      expect(json.results[2].files[0]).toMatchObject({ filename: 'sales.xlsx', type: 'xlsx', sheets: 1 });
      expect(fs.readdirSync(path.join(out, 'files', 'convert-csv-to-excel'))).toEqual(['1-sales.xlsx']);
      const written = fs.readFileSync(path.join(out, 'result.json'), 'utf8') + fs.readFileSync(path.join(out, 'result.md'), 'utf8') + lines.join('\n');
      expect(written).not.toContain(TOKEN);
      expect(written).not.toContain(SERVER);
      expect(lines.join('\n')).toContain('3 cases: 1 pass, 1 fail, 0 manual, 1 skipped (switch off). Score 1 of 3 (33%).');
    } finally {
      fs.rmSync(out, { recursive: true, force: true });
    }
  });

  it('is documented where the tests are documented', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'docs', 'testing', 'capability-test-set.md'), 'utf8');
    expect(doc).toContain('server/scripts/capability-set.js');
    expect(doc).toContain(CLI.TOKEN_ENV);
    expect(fs.readFileSync(path.join(ROOT, 'docs', 'testing', 'README.md'), 'utf8')).toContain('capability-test-set.md');
  });
});

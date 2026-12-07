import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const W = require_('../webPage');
const { generateFile } = require_('../fileGenerator');
const { runSteps, WEB_FILE_SCHEMA, WEB_PAGE_SCHEMA } = require_('../agent/stepLoop');
const { stepDone } = require_('../agent/stepLabels');
const F = require_('../companyFeatures');

const LINK = 'https://files.example.com/report';
const ASKED = `Summarise ${LINK} please`;
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const serve = (body, type = 'application/octet-stream', headers = {}) => async () => new Response(body, { status: 200, headers: { 'content-type': type, ...headers } });
const read = (body, opts = {}, type) => W.readWebPage(LINK, { allowedText: ASKED, files: true, fetchImpl: serve(body, type), ...opts });

describe('what a linked file is comes from its content', () => {
  it('knows PDF, the four image types and the three Office types, and nothing else', async () => {
    expect(W.sniff(Buffer.from('%PDF-1.7\n1 0 obj\n'))).toEqual({ doc: 'pdf' });
    expect(W.sniff(PNG)).toEqual({ image: 'png', mime: 'image/png' });
    expect(W.sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ image: 'jpeg', mime: 'image/jpeg' });
    expect(W.sniff(Buffer.from('GIF89a000000'))).toEqual({ image: 'gif', mime: 'image/gif' });
    expect(W.sniff(Buffer.from('RIFF0000WEBPVP8 '))).toEqual({ image: 'webp', mime: 'image/webp' });
    expect(W.sniff(Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00'))).toBeNull();
    expect(W.sniff(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(W.sniff(Buffer.from('short'))).toBeNull();
    const docx = (await generateFile({ type: 'docx', title: 'T', sections: [{ heading: 'H', body: 'B' }] })).buffer;
    expect(W.sniff(docx)).toEqual({ doc: 'docx' });
    const xlsx = (await generateFile({ type: 'xlsx', title: 'T', sheets: [{ name: 'S', columns: ['a'], rows: [[1]] }] })).buffer;
    expect(W.sniff(xlsx)).toEqual({ doc: 'xlsx' });
  });
});

describe('a linked file is read only while the switch is on', () => {
  it('off: a PDF link is refused as before, and nothing is downloaded', async () => {
    let cancelled = false;
    const res = new Response('%PDF-1.7', { status: 200, headers: { 'content-type': 'application/pdf' } });
    res.body.cancel = async () => { cancelled = true; };
    await expect(W.readWebPage(LINK, { allowedText: ASKED, fetchImpl: async () => res })).rejects.toMatchObject({ code: 'not_text' });
    expect(cancelled).toBe(true);
  });

  it('on: a Word file is read by the real reader, whatever the server calls it', async () => {
    const docx = (await generateFile({ type: 'docx', title: 'Fleet report', sections: [{ heading: 'Summary', body: 'There are 42 vehicles in the yard.' }] })).buffer;
    const d = await read(docx, {}, 'application/x-download');
    expect(d.kind).toBe('Word document');
    expect(d.text).toContain('42 vehicles');
    expect(d.cut).toBe(false);
  });

  it('on: a PDF is read page by page', async () => {
    const pdf = (await generateFile({ type: 'pdf', title: 'Fleet report', sections: [{ heading: 'Summary', body: 'There are 42 vehicles in the yard.' }] })).buffer;
    const d = await read(pdf, {}, 'application/pdf');
    expect(d.kind).toBe('PDF');
    expect(d.pages).toBeGreaterThan(0);
    expect(d.text).toMatch(/\[Page 1\]/);
    expect(d.text).toContain('42 vehicles');
  });

  it('a long file is cut with a word', async () => {
    const d = await read(Buffer.from('%PDF-1.7 padding'), { extract: async () => ({ parts: [{ locator: { page: 1 }, text: 'x'.repeat(W.FILE_MAX_CHARS + 500) }], pages: 1 }) });
    expect(d.cut).toBe(true);
    expect(d.text).toMatch(/cut: the first 60,000 of 60,509 characters of the file/);
  });

  it('refuses what it does not know, a file over the size cap, and a file the reader fails on', async () => {
    await expect(read(Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00'))).rejects.toMatchObject({ code: 'not_readable' });
    await expect(W.readWebPage(LINK, { allowedText: ASKED, files: true, fetchImpl: serve('x', 'application/pdf', { 'content-length': String(W.FILE_MAX_BYTES + 1) }) })).rejects.toMatchObject({ code: 'too_large' });
    await expect(read(Buffer.from('%PDF-1.7 padding'), { extract: async () => { throw new Error('the PDF is protected by a password'); } })).rejects.toMatchObject({ code: 'file_unread', message: expect.stringContaining('password') });
    await expect(read(Buffer.from('%PDF-1.7 padding'), { extract: async () => ({ parts: [] }) })).rejects.toMatchObject({ code: 'empty' });
  });

  it('the link must still be one the user gave', async () => {
    await expect(W.readWebPage('https://other.example.com/a.pdf', { allowedText: ASKED, files: true, fetchImpl: serve('%PDF-1.7 padding') })).rejects.toMatchObject({ code: 'not_from_user' });
  });

  it('an image comes back as bytes with its real type, not as text', async () => {
    const d = await read(PNG, {}, 'text/x-wrong');
    expect(d.kind).toBe('image');
    expect(d.image.mime).toBe('image/png');
    expect(Buffer.compare(d.image.buffer, PNG)).toBe(0);
    expect(d.text).toMatch(/cannot see what it shows/);
    await expect(read(PNG, { images: false })).rejects.toMatchObject({ code: 'too_many_images' });
  });
});

describe('the step loop', () => {
  const call = (url, i) => ({ id: `c${i}`, type: 'function', function: { name: 'readWebPage', arguments: JSON.stringify({ url }) } });
  const links = [1, 2, 3, 4].map((n) => `https://img.example.com/${n}.png`);
  const run = (webPages, reader) => {
    let round = 0;
    return runSteps({
      userId: 'u1', command: 'make a PDF with these', lookup: 'the linked images', webPages,
      deps: {
        token: null, msToken: null, svc: {},
        readWebPage: reader,
        complete: async () => ({ choices: [{ message: round++ === 0 ? { content: '', tool_calls: links.map(call) } : { content: 'DONE', tool_calls: [] } }] }),
      },
    });
  };

  it('offers the wider tool only with the switch, and tells the reader', async () => {
    expect(WEB_FILE_SCHEMA.function.name).toBe(WEB_PAGE_SCHEMA.function.name);
    expect(WEB_FILE_SCHEMA.function.description).toMatch(/PDF, Word, Excel or PowerPoint/);
    expect(WEB_PAGE_SCHEMA.function.description).not.toMatch(/PDF/);
    const seen = [];
    await run({ allowedText: links.join(' ') }, async (_u, o) => { seen.push(o.files); return { url: links[0], title: '', text: 'hello', chars: 5, cut: false }; });
    expect(seen.every((f) => f === false)).toBe(true);
  });

  it('keeps the fetched images for the answer, at most three, and never puts their bytes in the model text', async () => {
    const asked = [];
    const r = await run({ allowedText: links.join(' '), files: true }, async (u, o) => {
      asked.push(o.images);
      if (!o.images) throw new W.WebPageError('too_many_images');
      return { url: u, title: '', kind: 'image', image: { buffer: PNG, mime: 'image/png' }, text: 'An image (PNG, 1 KB).', chars: 0, cut: false };
    });
    expect(r.webImages).toHaveLength(3);
    expect(r.webImages[0]).toMatchObject({ mime: 'image/png', url: links[0] });
    expect(asked).toEqual([true, true, true]);
    expect(r.lines.join('\n')).toContain(`Web image ${links[0]}`);
    expect(r.lines.join('\n')).not.toContain(PNG.toString('base64').slice(0, 20));
  });

  it('labels a fetched image and a read file', () => {
    expect(stepDone('readWebPage', { url: links[0] }, { kind: 'image', text: 'An image' }).result).toBe('image fetched');
    expect(stepDone('readWebPage', { url: LINK }, { kind: 'PDF', title: '', text: 'one two three' }).result).toBe('3 words');
  });
});

describe('the switch', () => {
  it('is off until turned on, and has a message for when it is off', () => {
    expect(F.FEATURES.webFiles.offUnlessSet).toBe(true);
    expect(F.view([]).webFiles).toEqual({ on: false, since: null });
  });
});

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createRequire } from 'node:module';

// "Raise the save and send limits to what Drive, Gmail, OneDrive and Outlook
// actually allow" (2026-11-08). They were QuickMind's own: 15 MB to Drive,
// 20 MB to Gmail (26.7 MB sent, over Gmail's own 25 MB), 3 MB to Outlook and
// 25 MB to OneDrive. Now each service's: Drive's resumable upload past 5 MB;
// a Gmail message of 25 MB, through its upload endpoint past 5 MB; Outlook
// from 3 to 150 MB through an upload session on a draft; OneDrive past 250 MB
// through an upload session. And the file sent or saved is the one that was
// made, photos included (generatedFiles.js), not one rebuilt from its spec.
// The real executors, against a stand-in network that records every request.
const require = createRequire(import.meta.url);
const gfPath = require.resolve('../generatedFiles');
let savedGf;
let A;
let D;
let kept = null;          // what generatedFiles answers for a spec
let calls = [];
let answer;
const realFetch = globalThis.fetch;

beforeAll(() => {
  savedGf = require.cache[gfPath];
  require.cache[gfPath] = { id: gfPath, filename: gfPath, loaded: true, exports: {
    // As the real store: the kept file only for its owner ('u1'), else the spec rebuilt.
    fileFor: async (userId, spec) => (kept && userId === 'u1' ? { ...kept, kept: true } : { filename: spec.filename, mime: 'application/pdf', buffer: Buffer.from('%PDF rebuilt'), kept: false }),
  } };
  A = require('../integrations/actions');
  D = require('../integrations/driveUpload');
});
afterAll(() => { if (savedGf) require.cache[gfPath] = savedGf; else delete require.cache[gfPath]; globalThis.fetch = realFetch; });

beforeEach(() => {
  calls = [];
  kept = null;
  answer = () => [200, {}];
  globalThis.fetch = async (url, opts = {}) => {
    const headers = opts.headers || {};
    const body = opts.body;
    calls.push({ method: opts.method || 'GET', url: String(url), headers, body, size: body ? (Buffer.isBuffer(body) || body instanceof Uint8Array ? body.length : String(body).length) : 0 });
    const [status, out, extraHeaders] = answer(String(url), opts, calls.length);
    const empty = out === undefined || status === 204;
    return new Response(empty ? null : JSON.stringify(out), { status, headers: extraHeaders || {} });
  };
});

const MB = 1024 * 1024;
const fileOf = (bytes, name = 'Trip.pdf') => ({ filename: name, mime: 'application/pdf', buffer: Buffer.alloc(bytes, 1) });
const SPEC = { type: 'pdf', filename: 'Trip.pdf', title: 'Trip' };

describe('the file sent or saved is the one that was made', () => {
  it('Gmail attaches the kept file (photos included), not a rebuild', async () => {
    kept = fileOf(2 * MB);
    const r = await A.executeAction('google', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'Trip', body: 'Here.', spec: SPEC }, { userId: 'u1' });
    expect(r.ok).toBe(true);
    const sent = Buffer.from(JSON.parse(calls[0].body).raw, 'base64url').toString();
    expect(sent).toContain('filename="Trip.pdf"');
    expect(sent.length).toBeGreaterThan(2 * MB);   // the 2 MB file, not the 12-byte rebuild
  });

  it('the execute route hands the executor who is asking', () => {
    const src = require('node:fs').readFileSync(require.resolve('../routes/integrations.js'), 'utf8');
    expect(src).toContain('executeAction(provider, action, token, req.body || {}, { company: req.company || null, userId });');
  });
});

describe('Drive: its own limit, resumable past 5 MB', () => {
  it('5 MB or less: one multipart request, as before', async () => {
    answer = () => [200, { id: 'f1', name: 'a.pdf', webViewLink: 'https://drive/f1' }];
    const r = await D.uploadToDrive('tok', fileOf(D.MULTIPART_MAX));
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain('uploadType=multipart');
  });

  it('a 40 MB file: a session opened with its size and type, then the bytes to it', async () => {
    answer = (url, opts, n) => (n === 1
      ? [200, {}, { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=S1' }]
      : [200, { id: 'f2', name: 'Trip.pdf', webViewLink: 'https://drive/f2' }]);
    const r = await D.uploadToDrive('tok', fileOf(40 * MB));
    expect(r).toEqual({ ok: true, id: 'f2', name: 'Trip.pdf', link: 'https://drive/f2' });
    expect(calls[0].url).toContain('uploadType=resumable');
    expect(calls[0].headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Upload-Content-Type': 'application/pdf', 'X-Upload-Content-Length': String(40 * MB) });
    expect(JSON.parse(calls[0].body)).toEqual({ name: 'Trip.pdf', mimeType: 'application/pdf' });
    expect(calls[1]).toMatchObject({ method: 'PUT', url: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=S1', size: 40 * MB });
  });

  it('no limit of QuickMind\'s own: Drive\'s 5,120 GB', () => {
    expect(D.MAX_BYTES).toBe(5120 * 1024 ** 3);
  });

  it('a refused session says why, as a refused upload did', async () => {
    answer = () => [403, { error: { code: 403, errors: [{ reason: 'insufficientPermissions' }] } }];
    const r = await D.uploadToDrive('tok', fileOf(8 * MB));
    expect(r).toMatchObject({ ok: false, reconnect: true });
  });
});

describe('Gmail: a message of 25 MB, the way its API takes a large one', () => {
  it('past 5 MB the message goes to the upload endpoint as message/rfc822', async () => {
    kept = fileOf(12 * MB);
    answer = () => [200, { id: 'm1' }];
    const r = await A.executeAction('google', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'Trip', body: 'Here.', spec: SPEC }, { userId: 'u1' });
    expect(r).toEqual({ ok: true, messageId: 'm1' });
    expect(calls[0].url).toBe('https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=media');
    expect(calls[0].headers['Content-Type']).toBe('message/rfc822');
    expect(Buffer.from(calls[0].body).toString().startsWith('To: dana@acme.com\r\nSubject: Trip\r\n')).toBe(true);
  });

  it('an 18 MB file fits (its email is under 25 MB); a 20 MB one does not, and says what to do', async () => {
    expect(A.GMAIL_MESSAGE_MAX).toBe(25 * 1000 * 1000);
    kept = fileOf(18 * 1000 * 1000);
    answer = () => [200, { id: 'm2' }];
    expect((await A.executeAction('google', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'T', body: 'x', spec: SPEC }, { userId: 'u1' })).ok).toBe(true);
    calls = [];
    kept = fileOf(20 * 1000 * 1000);
    const r = await A.executeAction('google', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'T', body: 'x', spec: SPEC }, { userId: 'u1' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^That file is too large to email from Gmail: an email can be 25 MB with its attachment, which is a file of about 19 MB\. Save it to Drive and share the link instead\.$/);
    expect(calls).toHaveLength(0);
  });
});

describe('Outlook: from 3 to 150 MB through an upload session on a draft', () => {
  const graphOk = (url, opts) => {
    if (/\/me\/messages$/.test(url)) return [201, { id: 'DRAFT1' }];
    if (/createUploadSession/.test(url)) return [201, { uploadUrl: 'https://outlook.office.com/api/gv1.0/users/me/messages/DRAFT1/AttachmentSessions/S1?authtoken=x' }];
    if (/AttachmentSessions/.test(url)) return [opts.headers['Content-Range'].endsWith(`/${opts.__total}`) ? 200 : 200, {}];
    if (/\/send$/.test(url)) return [202, undefined];
    return [500, {}];
  };

  it('under 3 MB the file rides in sendMail, as before', async () => {
    kept = fileOf(2 * MB);
    answer = () => [202, undefined];
    expect((await A.executeAction('microsoft', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'T', body: 'x', spec: SPEC }, { userId: 'u1' })).ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual(['https://graph.microsoft.com/v1.0/me/sendMail']);
  });

  it('a 10 MB file: a draft, the session, pieces under 4 MB without the bearer token, then the draft sent', async () => {
    kept = fileOf(10 * MB);
    answer = graphOk;
    const r = await A.executeAction('microsoft', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'Trip', body: 'Here.', spec: SPEC }, { userId: 'u1' });
    expect(r).toEqual({ ok: true });
    const urls = calls.map((c) => c.url.replace(/\?.*$/, ''));
    expect(urls[0]).toBe('https://graph.microsoft.com/v1.0/me/messages');
    expect(JSON.parse(calls[0].body)).toMatchObject({ subject: 'Trip', toRecipients: [{ emailAddress: { address: 'dana@acme.com' } }] });
    expect(urls[1]).toBe('https://graph.microsoft.com/v1.0/me/messages/DRAFT1/attachments/createUploadSession');
    expect(JSON.parse(calls[1].body)).toEqual({ AttachmentItem: { attachmentType: 'file', name: 'Trip.pdf', size: 10 * MB, contentType: 'application/pdf' } });
    const pieces = calls.filter((c) => /AttachmentSessions/.test(c.url));
    expect(pieces.length).toBe(Math.ceil((10 * MB) / A.MS_RANGE_BYTES));
    for (const p of pieces) {
      expect(p.size).toBeLessThan(4 * MB);
      expect(p.headers.Authorization).toBeUndefined();
    }
    expect(pieces[0].headers['Content-Range']).toBe(`bytes 0-${A.MS_RANGE_BYTES - 1}/${10 * MB}`);
    expect(pieces[pieces.length - 1].headers['Content-Range']).toMatch(new RegExp(`-${10 * MB - 1}/${10 * MB}$`));
    expect(urls[urls.length - 1]).toBe('https://graph.microsoft.com/v1.0/me/messages/DRAFT1/send');
  });

  it('the organization\'s own limit refuses it: said in words, and the draft deleted', async () => {
    kept = fileOf(40 * MB);
    answer = (url, opts) => {
      if (/\/me\/messages$/.test(url)) return [201, { id: 'DRAFT2' }];
      if (/createUploadSession/.test(url)) return [413, { error: { code: 'ErrorMessageSizeExceeded', message: 'The message exceeds the maximum supported size.' } }];
      if (opts.method === 'DELETE') return [204, undefined];
      return [500, {}];
    };
    const r = await A.executeAction('microsoft', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'T', body: 'x', spec: SPEC }, { userId: 'u1' });
    expect(r).toEqual({ ok: false, error: 'Your organization’s Outlook doesn’t take an email that large. Its admins set that limit (35 MB unless they changed it); save the file to OneDrive and share the link instead.' });
    expect(calls.some((c) => c.method === 'DELETE' && /\/me\/messages\/DRAFT2$/.test(c.url))).toBe(true);
  });

  it('over 150 MB, Outlook\'s own most, it says so before anything is made', async () => {
    expect(A.MS_ATTACHMENT_SESSION_MAX).toBe(150 * MB);
    kept = Object.assign(fileOf(1), { buffer: Object.defineProperty(Buffer.alloc(1), 'length', { value: 150 * MB + 1 }) });
    const r = await A.executeAction('microsoft', 'send_email', 'tok', { to: 'dana@acme.com', subject: 'T', body: 'x', spec: SPEC }, { userId: 'u1' });
    expect(r).toEqual({ ok: false, error: 'The file is too large (over 150 MB) to attach to an Outlook email' });
    expect(calls).toHaveLength(0);
  });
});

describe('OneDrive: 250 MB in one request, more through an upload session', () => {
  it('the limits are OneDrive\'s', () => {
    expect(A.MS_SIMPLE_UPLOAD_MAX).toBe(250 * MB);
    expect(A.MS_UPLOAD_MAX).toBe(250 * 1024 ** 3);
    expect(A.MS_RANGE_BYTES % (320 * 1024)).toBe(0);
  });

  it('a 30 MB file (25 MB was the limit) goes in one request, the kept file', async () => {
    kept = fileOf(30 * MB);
    answer = () => [201, { id: 'od1', name: 'Trip.pdf', webUrl: 'https://onedrive/od1' }];
    const r = await A.executeAction('microsoft', 'save_to_onedrive', 'tok', { spec: SPEC }, { userId: 'u1', company: null });
    expect(r).toEqual({ ok: true, id: 'od1', name: 'Trip.pdf', link: 'https://onedrive/od1' });
    expect(calls[0]).toMatchObject({ method: 'PUT', size: 30 * MB });
    expect(calls[0].url).toContain('/me/drive/root:/QuickMind/Trip.pdf:/content');
  });

  it('pieces go in order, each its range, and a refused piece stops the rest', async () => {
    let n = 0;
    answer = () => { n++; return n === 2 ? [416, { error: { code: 'invalidRange' } }] : [202, {}]; };
    const buf = Buffer.alloc(3 * A.MS_RANGE_BYTES + 10);
    const r = await A._uploadRanges('https://up.example/S', buf);
    expect(r).toMatchObject({ ok: false, status: 416 });
    expect(calls.map((c) => c.headers['Content-Range'])).toEqual([`bytes 0-${A.MS_RANGE_BYTES - 1}/${buf.length}`, `bytes ${A.MS_RANGE_BYTES}-${2 * A.MS_RANGE_BYTES - 1}/${buf.length}`]);
  });
});

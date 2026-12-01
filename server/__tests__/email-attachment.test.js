import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * "Make a PDF of the meeting and email it to Ayub" made the PDF and then asked
 * "would you like me to send the email with the attached PDF now?": send_email
 * had no way to carry a file, so the model could not offer the confirm card.
 * Now the model sets attach_file, the route attaches the conversation's latest
 * [FILE] spec, and the Gmail send rebuilds it as a real attachment.
 */
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const { buildMimeMessage, ACTION_CAPABILITIES } = require_(path.join(SERVER, 'integrations/actions.js'));
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');

const partBody = (msg, header) => {
  const at = msg.indexOf(header);
  const start = msg.indexOf('\r\n\r\n', at) + 4;
  return Buffer.from(msg.slice(start, msg.indexOf('--', start)).replace(/\r\n/g, ''), 'base64');
};

describe('buildMimeMessage', () => {
  it('plain text without an attachment', () => {
    const m = buildMimeMessage({ to: 'a@b.com', subject: 'Hi', body: 'Hello Ayub' });
    expect(m).toMatch(/^To: a@b\.com\r\nSubject: Hi\r\nMIME-Version: 1\.0\r\nContent-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n/);
    expect(m).not.toMatch(/multipart/);
    expect(Buffer.from(m.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString()).toBe('Hello Ayub');
  });

  it('multipart/mixed with the file, whose bytes survive exactly', () => {
    const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x10]);
    const m = buildMimeMessage({ to: 'a@b.com', cc: 'c@d.com', subject: 'Notes', body: 'Attached.', boundary: 'BND',
      attachment: { filename: 'Meeting summary.pdf', mime: 'application/pdf', buffer: pdf } });
    expect(m).toContain('Cc: c@d.com\r\n');
    expect(m).toContain('Content-Type: multipart/mixed; boundary="BND"');
    expect(m).toContain('Content-Disposition: attachment; filename="Meeting summary.pdf"');
    expect(m.trimEnd().endsWith('--BND--')).toBe(true);
    expect(partBody(m, 'Content-Disposition: attachment').equals(pdf)).toBe(true);
    expect(partBody(m, 'Content-Type: text/plain').toString()).toBe('Attached.');
  });

  it('encodes non-ASCII subjects and filenames, and cannot be broken out of by a filename', () => {
    const m = buildMimeMessage({ to: 'a@b.com', subject: 'Résumé', body: 'x', boundary: 'B',
      attachment: { filename: 'a"\r\nBcc: evil@x.com.pdf', mime: 'text/plain\r\nX: y', buffer: Buffer.from('x') } });
    expect(m).toContain('Subject: =?UTF-8?B?');
    expect(m).not.toMatch(/\r\nBcc:/);
    expect(m).toContain('Content-Type: application/octet-stream;');
  });

  it('strips CR/LF from headers itself, whatever the caller passed', () => {
    const m = buildMimeMessage({ to: 'a@b.com\r\nBcc: evil@x.com', cc: 'c@d.com\nX: y', subject: 'Hi\r\nBcc: z@z.com', body: 'x' });
    expect(m.split('\r\n\r\n')[0].split('\r\n').map((l) => l.split(':')[0])).toEqual(['To', 'Cc', 'Subject', 'MIME-Version', 'Content-Type', 'Content-Transfer-Encoding']);
  });
});

describe('wiring', () => {
  it('the model is told it can attach the file, in the same reply', () => {
    const cap = ACTION_CAPABILITIES.google.find((c) => c.type === 'send_email');
    expect(cap.fields).toContain('attach_file?');
    expect(cap.description).toMatch(/"attach_file":true/);
    expect(cap.description).toMatch(/never ask whether to attach it/);
  });

  it('the route attaches the latest file, and says so when there is none', () => {
    expect(AI).toMatch(/if \(action && action\.type === 'send_email' && 'attach_file' in action\)/);
    expect(AI).toMatch(/action\.spec = spec;\s*\n\s*action\.attachment = spec\.filename/);
    expect(AI).toMatch(/No file to attach — this sends without one\./);
  });

  it('the Gmail send rebuilds the file from its spec', () => {
    const src = readFileSync(path.join(SERVER, 'integrations/actions.js'), 'utf8');
    expect(src).toMatch(/if \(payload\.spec && typeof payload\.spec === 'object'\)/);
    expect(src).toMatch(/buildMimeMessage\(\{ to: toHdr, cc: ccHdr, subject: subjectHdr, body, attachment \}\)/);
  });
});

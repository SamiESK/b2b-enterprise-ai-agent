import { describe, it, expect, beforeEach } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

/**
 * 2026-11-05, an enterprise tester: "how does the invite member work … does
 * it send a link for download to the person who is invited?" It did only when
 * QuickMind staff had typed a link into the License Manager. Now, without one,
 * the invitation offers the company's own installers, each once a build has
 * published it (companyDownloads.js).
 */

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const D = require_(path.join(SERVER, 'companyDownloads.js'));
const { inviteEmail } = require_(path.join(SERVER, 'companyEmails.js'));

const ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const company = { id: ID, name: 'MODHS', logoHash: null, downloadUrl: null };

beforeEach(() => D._clearCache());

describe('the company\'s own installers', () => {
  it('live at fixed names in its own folder of the update host', () => {
    expect(D.downloadUrls(ID, {})).toEqual({
      mac: `https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/companies/${ID}/download/mac.dmg`,
      windows: `https://pub-5fe1f33ffd044f149f21750c66b3f161.r2.dev/companies/${ID}/download/windows.exe`,
    });
    expect(D.downloadUrls(ID, { UPDATE_HOST_URL: 'https://updates.example' }).mac).toBe(`https://updates.example/companies/${ID}/download/mac.dmg`);
    expect(D.downloadUrls('../root', {})).toBeNull();
  });

  it('only the ones a build has put there are offered, asked once for a batch', async () => {
    const asked = [];
    const fetchImpl = async (url, opts) => { asked.push([opts.method, url]); return { ok: url.endsWith('windows.exe') }; };
    expect(await D.availableDownloads(ID, { fetchImpl, env: {} })).toEqual({ windows: D.downloadUrls(ID, {}).windows });
    await D.availableDownloads(ID, { fetchImpl, env: {} });
    expect(asked).toHaveLength(2);
    expect(asked.every(([m]) => m === 'HEAD')).toBe(true);
  });

  it('a host that does not answer offers none', async () => {
    expect(await D.availableDownloads(ID, { fetchImpl: async () => { throw new Error('down'); }, env: {} })).toEqual({});
  });
});

describe('the invitation', () => {
  it('without a link from staff, offers the installers that exist', () => {
    const m = inviteEmail({ company, to: 'bob@modhs.test', role: 'member', downloads: { mac: 'https://h/mac.dmg', windows: 'https://h/windows.exe' } });
    expect(m.text).toContain('Download the app for your computer with a button below.');
    expect(m.text).toContain('Download for Mac: https://h/mac.dmg');
    expect(m.text).toContain('Download for Windows: https://h/windows.exe');
    expect(m.html).toContain('>Download for Mac</a>');
    expect(m.html).toContain('>Download for Windows</a>');
    expect(m.text).not.toContain('Install the app your organization gave you');
  });

  it('a link from staff wins; with neither, it says to use the app they were given', () => {
    const staff = inviteEmail({ company: { ...company, downloadUrl: 'https://drive.example/app' }, to: 'b@x', role: 'member', downloads: { mac: 'https://h/mac.dmg' } });
    expect(staff.text).toContain('Download: https://drive.example/app');
    expect(staff.text).not.toContain('Download for Mac');
    const none = inviteEmail({ company, to: 'b@x', role: 'member', downloads: {} });
    expect(none.text).toContain('Install the app your organization gave you.');
  });

  it('both senders look the installers up when staff set no link', () => {
    const fs = require_('fs');
    expect(fs.readFileSync(path.join(SERVER, 'routes/enterprise.js'), 'utf8')).toMatch(/company\.downloadUrl \? null : await availableDownloads\(company\.id\)/);
    expect(fs.readFileSync(path.join(SERVER, 'routes/admin.js'), 'utf8')).toMatch(/company\.downloadUrl \? null : await require\('\.\.\/companyDownloads'\)\.availableDownloads\(company\.id\)/);
  });
});

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * GOOGLE'S RESTRICTED SCOPES ARE SWITCHED OFF.
 *
 * gmail.readonly and drive.readonly are RESTRICTED: requesting either means a
 * paid CASA security assessment every year before Google verifies the app.
 * They are turned off (integrations/googleScopes.js) rather than deleted, so
 * the Google connection asks only for scopes Google reviews for free:
 * gmail.send, calendar.readonly, calendar.events, drive.file, plus sign-in.
 *
 * What must hold while the switch is off: the connect flow never requests
 * the two scopes, nothing calls a Gmail or Drive READ endpoint, and the model
 * knows it cannot read the inbox (so "any email from Dana?" is not answered
 * with "I checked, nothing").
 */
const require_ = createRequire(import.meta.url);
const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(path.resolve(SERVER, ...p), 'utf8');

const { GOOGLE_RESTRICTED_READS, GOOGLE_RESTRICTED_SCOPES } = require_(path.resolve(SERVER, 'integrations/googleScopes.js'));
const { PROVIDERS } = require_(path.resolve(SERVER, 'integrations/config.js'));
const { ACTIVE_TOOL_SCHEMAS } = require_(path.resolve(SERVER, 'integrations/googleTools.js'));
const { formatIntegrationContext } = await import('../integrations/dataFetchers.js');

const G = 'https://www.googleapis.com/auth/';

describe('the switch', () => {
  it('is off, and names exactly the two restricted scopes', () => {
    expect(GOOGLE_RESTRICTED_READS).toBe(false);
    expect(GOOGLE_RESTRICTED_SCOPES).toEqual([`${G}gmail.readonly`, `${G}drive.readonly`]);
  });
});

describe('the Google connect flow asks only for scopes that need no assessment', () => {
  const scopes = PROVIDERS.google.scopes;

  it('does not request gmail.readonly or drive.readonly', () => {
    expect(scopes).not.toContain(`${G}gmail.readonly`);
    expect(scopes).not.toContain(`${G}drive.readonly`);
    expect(scopes.some((s) => /gmail\.(readonly|modify|compose|metadata)|\/drive$|drive\.readonly|mail\.google\.com/.test(s))).toBe(false);
  });

  it('still requests send, calendar, Save to Drive and the sign-in scopes', () => {
    for (const s of [`${G}gmail.send`, `${G}calendar.readonly`, `${G}calendar.events`, `${G}drive.file`, 'openid', 'profile', 'email']) {
      expect(scopes, s).toContain(s);
    }
  });
});

describe('nothing reads Gmail or Drive', () => {
  it('offers the model only the calendar read tool', () => {
    expect(ACTIVE_TOOL_SCHEMAS.map((t) => t.function.name)).toEqual(['listCalendarEvents']);
  });

  it('the tool loop sends the active tools and refuses a restricted one by name', () => {
    const loop = read('integrations/toolLoop.js');
    expect(loop).toMatch(/async function _toolCompletion\(model, messages, timeoutMs, tools = ACTIVE_TOOL_SCHEMAS, extra = \{\}\)/);
    expect(loop).toMatch(/if \(!GOOGLE_RESTRICTED_READS && RESTRICTED_READ_TOOLS\.has\(name\)\)/);
  });

  it('the inbox prefetch is skipped', () => {
    expect(read('integrations/dataFetchers.js')).toMatch(/if \(GOOGLE_RESTRICTED_READS\) try \{\s*\n\s*const isEmailSearch = EMAIL_INTENT_RE/);
  });

  it('the Gmail/Drive read intents never start the tool loop', () => {
    const ai = read('routes/ai.js');
    expect(ai).toMatch(/const isEmailSearchIntent = GOOGLE_RESTRICTED_READS && _emailSearchWords/);
    expect(ai).toMatch(/const _restrictedReadIntent = GOOGLE_RESTRICTED_READS && \(isEmailQueryIntent \|\| isDriveQueryIntent\);/);
    // The step loop that replaced the calendar lookup has no Gmail or Drive tool.
    const steps = read('agent/stepLoop.js');
    expect(steps).not.toMatch(/searchGmail|searchDrive|readDriveFile/);
  });

  it('both Gmail thread routes answer before touching Google', () => {
    const routes = read('routes/integrations.js');
    for (const r of ["'/gmail/thread/:threadId'", "'/gmail/thread-by-subject'"]) {
      const at = routes.indexOf(`router.get(${r}`);
      expect(at, r).toBeGreaterThan(-1);
      const head = routes.slice(at, at + 200);
      expect(head, r).toMatch(/if \(_gmailReadsOff\(res\)\) return;/);
    }
  });

  it('the connected-account lookup uses OpenID userinfo, not the Gmail profile', () => {
    const routes = read('routes/integrations.js');
    const at = routes.indexOf("router.get('/google/account'");
    const body = routes.slice(at, routes.indexOf("router.get('/gmail/thread/:threadId'"));
    expect(body).toContain('https://openidconnect.googleapis.com/v1/userinfo');
    expect(body).not.toContain('gmail/v1/users/me/profile');
  });
});

describe('the model is told what the Google connection cannot do', () => {
  it('says so when Google is connected', () => {
    const out = formatIntegrationContext([], ['google']);
    expect(out).toMatch(/can NOT read, search or list their Gmail inbox/);
    expect(out).toMatch(/never say you checked and found nothing/);
    // the write side is untouched
    expect(out).toContain('"type":"send_email"');
    expect(out).toContain('"type":"save_to_drive"');
  });

  it('says nothing about Google when it is not connected', () => {
    expect(formatIntegrationContext([], [])).not.toMatch(/GOOGLE ACCESS/);
  });
});

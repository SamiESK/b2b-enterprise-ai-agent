import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

describe('the password-reset email', () => {
  const index = read('server/index.js');
  const gotrue = read('infra/host/stack/compose.yaml');
  const onboarding = read('desktop/onboarding.js');

  it('is served by us, anonymously, because GoTrue fetches it over HTTP', () => {
    expect(index).toMatch(/app\.get\('\/email-templates\/recovery'/);
    expect(index.indexOf("app.get('/email-templates/recovery'"))
      .toBeLessThan(index.indexOf("app.use('/api"));
  });

  it('prints the code, not a link', () => {
    const route = index.slice(index.indexOf("app.get('/email-templates/recovery'"));
    const body = route.slice(0, route.indexOf('});'));
    expect(body).toContain('{{ .Token }}');
    expect(body).not.toContain('ConfirmationURL');
  });

  it('is the template GoTrue is actually pointed at', () => {
    expect(gotrue).toMatch(/GOTRUE_MAILER_TEMPLATES_RECOVERY:\s*"http:\/\/api:5000\/email-templates\/recovery"/);
  });

  it('sends exactly as many digits as the app draws boxes for', () => {
    const configured = Number(gotrue.match(/GOTRUE_MAILER_OTP_LENGTH:\s*"(\d+)"/)?.[1]);
    const rendered = Number(onboarding.match(/const OTP_LEN = (\d+);/)?.[1]);
    expect(configured, 'GOTRUE_MAILER_OTP_LENGTH missing from compose.yaml').toBeTruthy();
    expect(rendered, 'OTP_LEN missing from desktop/onboarding.js').toBeTruthy();
    expect(configured).toBe(rendered);
    expect(configured).toBeGreaterThanOrEqual(6);
    expect(configured).toBeLessThanOrEqual(10);
  });
});

describe('the signup-confirmation email', () => {
  const index = read('server/index.js');
  const gotrue = read('infra/host/stack/compose.yaml');

  it('is served by us, anonymously, because GoTrue fetches it over HTTP', () => {
    expect(index).toMatch(/app\.get\('\/email-templates\/confirmation'/);
    expect(index.indexOf("app.get('/email-templates/confirmation'"))
      .toBeLessThan(index.indexOf("app.use('/api"));
  });

  it('prints the code, not a link', () => {
    const route = index.slice(index.indexOf("app.get('/email-templates/confirmation'"));
    const body = route.slice(0, route.indexOf('});'));
    expect(body).toContain('{{ .Token }}');
    expect(body).not.toContain('ConfirmationURL');
  });

  it('is the template GoTrue is actually pointed at', () => {
    expect(gotrue).toMatch(/GOTRUE_MAILER_TEMPLATES_CONFIRMATION:\s*"http:\/\/api:5000\/email-templates\/confirmation"/);
  });
});

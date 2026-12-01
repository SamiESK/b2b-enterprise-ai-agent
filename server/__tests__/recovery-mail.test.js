import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

/**
 * PASSWORD RESET SENDS A CODE, AND THE CODE HAS TO FIT THE BOXES.
 *
 * GoTrue's built-in recovery mail sends `{{ .ConfirmationURL }}` — a magic link.
 * Our clients never consume a link: they render N input cells and post what the
 * user types to /auth/v1/verify. So the body is overridden with one that prints
 * `{{ .Token }}`, served by the API itself because GoTrue fetches templates over
 * HTTP.
 *
 * The length of that code is decided in GoTrue's config
 * (infra/host/stack/compose.yaml) and the number of boxes is
 * decided in DESKTOP JAVASCRIPT. Nothing at runtime compares them, and a
 * mismatch is invisible until a real person is holding a code they cannot type
 * in. That is the whole reason this file exists.
 */
describe('the password-reset email', () => {
  const index = read('server/index.js');
  const gotrue = read('infra/host/stack/compose.yaml');
  const onboarding = read('desktop/onboarding.js');

  it('is served by us, anonymously, because GoTrue fetches it over HTTP', () => {
    expect(index).toMatch(/app\.get\('\/email-templates\/recovery'/);
    // Registered before the /api routers, so no auth middleware can touch it.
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
    // THE ASSERTION THIS FILE IS FOR.
    const configured = Number(gotrue.match(/GOTRUE_MAILER_OTP_LENGTH:\s*"(\d+)"/)?.[1]);
    const rendered = Number(onboarding.match(/const OTP_LEN = (\d+);/)?.[1]);
    expect(configured, 'GOTRUE_MAILER_OTP_LENGTH missing from compose.yaml').toBeTruthy();
    expect(rendered, 'OTP_LEN missing from desktop/onboarding.js').toBeTruthy();
    expect(configured).toBe(rendered);
    // GoTrue clamps outside 6..10 and silently falls back to 6.
    expect(configured).toBeGreaterThanOrEqual(6);
    expect(configured).toBeLessThanOrEqual(10);
  });
});

/**
 * THE SAME BUG, FOR SIGNUP — found live, not by inspection.
 *
 * Recovery got the code-template treatment; confirmation (signup) did not.
 * GoTrue's stock confirmation template is a bare {{ .ConfirmationURL }} link
 * with no code printed anywhere, and — separately — that self-generated link
 * 404s on its own: GoTrue builds it from its own external URL with no
 * knowledge that the load balancer only routes /auth/v1/* to it, so the link
 * lands on the bare host (this API) instead, which has no /verify route.
 * Invisible the whole time desktop/onboarding.js's EMAIL_VERIFICATION switch
 * was off; the moment it went on and a real signup ran, that is exactly what
 * arrived: an email with nothing to type and a dead link.
 */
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

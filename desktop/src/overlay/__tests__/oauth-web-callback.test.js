import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROUTES = readFileSync(path.resolve(D, '..', 'server', 'routes', 'integrations.js'), 'utf8');
const IPC = readFileSync(path.resolve(D, 'ipc', 'integrations.js'), 'utf8');

/**
 * THE HOSTED WEB CALLBACK IS CLOSED (2026-10-05 security review, HIGH).
 *
 * It was unauthenticated and saved the provider tokens for whoever CREATED the
 * connect link, so an attacker could mint a Google consent link on their own
 * account, send it to a victim, and receive the victim's Gmail/Drive tokens.
 * QuickMind has no web login to bind a browser to an account, so the flow
 * could not be made safe. Every client now uses the app-bound flow only.
 */
describe('no client can be steered onto the shared web callback', () => {
  it('the server issues no link to it and finishes nothing there', () => {
    expect(ROUTES).not.toMatch(/let redirectUri = cfg\.callbackUrl;/);
    expect(ROUTES).toContain("code: 'app_bound_required'");
    const cb = ROUTES.slice(ROUTES.indexOf("router.get('/callback/:provider'"), ROUTES.indexOf("router.post('/complete/:provider'"));
    expect(cb).not.toMatch(/exchangeCode\(|saveIntegration\(/);
  });

  it('the desktop has no fallback to it', () => {
    expect(IPC).not.toMatch(/getIntegrationAuthUrl\(provider\)/);
    expect(IPC).not.toMatch(/shell\.openExternal/);
  });
});

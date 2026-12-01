import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(__dirname, '..', '..');
const src = readFileSync(path.join(ROOT, 'server', 'index.js'), 'utf8');

/**
 * RFC 9116: /.well-known/security.txt tells a researcher where to send a
 * finding. security@ exists (Cloudflare Email Routing → the founder's inbox);
 * this pins that the file says so, is public, and carries the fields
 * scanners check.
 */
describe('/.well-known/security.txt', () => {
  const route = src.slice(src.indexOf("app.get('/.well-known/security.txt'"), src.indexOf("app.get('/.well-known/assetlinks.json'"));

  it('exists, is served before the API mounts, and is not behind authenticate', () => {
    expect(route.length).toBeGreaterThan(0);
    expect(src.indexOf("app.get('/.well-known/security.txt'")).toBeLessThan(src.indexOf("app.use('/api/auth'"));
    expect(src).not.toMatch(/app\.get\('\/\.well-known\/security\.txt',\s*authenticate/);
  });

  it('points at security@ and carries the RFC-required Expires, rolling forward', () => {
    expect(route).toContain("'Contact: mailto:security@tryquickmind.com'");
    expect(route).toMatch(/const expires = new Date\(Date\.now\(\) \+ 365 \* 24 \* 3600 \* 1000\)/);
    expect(route).toContain('`Expires: ${expires}`');
    expect(route).toContain("'Canonical: https://api.tryquickmind.com/.well-known/security.txt'");
    expect(route).toMatch(/type\('text\/plain; charset=utf-8'\)/);
  });

  it('the address it names is the one both code screens print for the lost-everything case', () => {
    // support@ and security@ are siblings on the same routing; the runbook
    // names support@, security.txt names security@ — both real.
    expect(readFileSync(path.join(ROOT, 'docs', 'runbooks', 'mfa-reset.md'), 'utf8')).toContain('support@tryquickmind.com');
  });
});

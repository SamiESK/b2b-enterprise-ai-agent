import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

// scripts/clients.js is the one reader of clients/: what a build or deploy
// run gets for each client, and the guard that keeps a dev build away from a
// live client's people.
const require = createRequire(import.meta.url);
const C = require('../scripts/clients.js');
const all = C.load();
const ID = '11111111-2222-4333-8444-555555555555';

describe('the clients in this repo', () => {
  it('every client folder is valid', () => {
    for (const c of all) expect(C.problems(c), c.slug).toEqual([]);
    expect(all.map((c) => c.slug)).toEqual(['gofsco', 'modhs']);
  });

  it('both workflows offer exactly the clients they can act on', () => {
    const wf = (f) => path.join(__dirname, '..', '.github', 'workflows', f);
    expect(C.dropdownProblems(all, wf('apps.yml'))).toEqual([]);
    expect(C.dropdownProblems(all.filter((c) => Object.keys(c.servers || {}).length), wf('deploy.yml'))).toEqual([]);
  });

  it('a dev build of GOFSCO\'s app never goes to its update feed; prod does', () => {
    const [devBuild] = C.pick(all, { client: 'gofsco', branch: 'dev' });
    const [prodBuild] = C.pick(all, { client: 'gofsco', branch: 'prod' });
    expect(devBuild.publish).toBe(false);
    expect(prodBuild.publish).toBe(true);
  });

  it('GOFSCO is built with its logo baked in (its server is private)', () => {
    const [g] = C.pick(all, { client: 'gofsco', branch: 'prod' });
    expect(g).toMatchObject({ edition: 'onprem', logo: 'clients/gofsco/logo.png', api: 'https://192.168.0.101' });
  });

  it('dev builds QuickMind staging and prod builds main, unless a run names another', () => {
    expect(C.pick(all, { client: 'modhs', branch: 'dev' })[0].coreRef).toBe('staging');
    expect(C.pick(all, { client: 'modhs', branch: 'refs/heads/prod' })[0].coreRef).toBe('main');
    expect(C.pick(all, { client: 'modhs', branch: 'dev', coreRefOverride: 'v1.2.0' })[0].coreRef).toBe('v1.2.0');
    expect(() => C.pick(all, { client: 'modhs', branch: 'dev', coreRefOverride: 'main; rm -rf /' })).toThrow(/not a QuickMind/);
  });

  it('deploys reach only clients with a server for the branch, never the on-prem one', () => {
    expect(C.deploys(all, { branch: 'dev' }).map((t) => [t.slug, t.environment])).toEqual([['modhs', 'modhs-staging']]);
    expect(C.deploys(all, { branch: 'prod' })).toEqual([]);
    expect(C.deploys(all, { branch: 'dev', client: 'gofsco' })).toEqual([]);
  });

  it('QuickMind moving a branch deploys only the clients that follow it', () => {
    expect(C.deploys(all, { branch: 'dev', dispatchRef: 'staging' }).map((t) => t.slug)).toEqual(['modhs']);
    expect(C.deploys(all, { branch: 'dev', dispatchRef: 'main' })).toEqual([]);
  });

  it('an unknown client is refused by name', () => {
    expect(() => C.pick(all, { client: 'acme', branch: 'dev' })).toThrow(/no client "acme"/);
  });
});

describe('what check refuses', () => {
  const folder = (json, files = {}) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'clients-'));
    mkdirSync(path.join(dir, 'x'));
    writeFileSync(path.join(dir, 'x', 'client.json'), JSON.stringify(json));
    for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, 'x', f), body);
    return C.problems(C.load(dir)[0]);
  };
  const good = { name: 'Acme', companyId: ID, edition: 'cloud', api: 'https://acme.example.com', core: { dev: 'staging', prod: 'main' } };

  it('a good client passes', () => expect(folder(good)).toEqual([]));
  it('an on-prem client without a logo', () => expect(folder({ ...good, edition: 'onprem' }).join()).toMatch(/needs logo\.png/));
  it('an on-prem client with a server to deploy to', () => expect(folder({ ...good, edition: 'onprem', servers: { dev: 'x' } }, { 'logo.png': 'x' }).join()).toMatch(/no servers/));
  it('an api with a path', () => expect(folder({ ...good, api: 'https://acme.example.com/api' }).join()).toMatch(/api:/));
  it('a feed naming a branch that does not exist', () => expect(folder({ ...good, feed: ['main'] }).join()).toMatch(/feed:/));
  it('a missing core branch', () => expect(folder({ ...good, core: { dev: 'staging' } }).join()).toMatch(/core\.prod/));
});

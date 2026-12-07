import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const require = createRequire(import.meta.url);
const C = require('../scripts/clients.js');
const all = C.load();
const ID = '11111111-2222-4333-8444-555555555555';
const good = { name: 'Acme', companyId: ID, edition: 'cloud', api: 'https://acme.example.com', versions: { test: null, live: null } };

const folder = (json, files = {}) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'clients-'));
  mkdirSync(path.join(dir, 'acme'));
  writeFileSync(path.join(dir, 'acme', 'client.json'), JSON.stringify(json));
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(dir, 'acme', f), body);
  return C.load(dir);
};
const planOf = (now, before, { tags = ['v1.2.0', 'v1.3.0-rc.1', 'v1.3.0'], tested = [] } = {}) => C.plan(folder(now), {
  before: () => before,
  tagExists: (t) => tags.includes(t),
  wasTested: (slug, v) => tested.includes(v) || now.versions.test === v,
});

describe('the clients in this repo', () => {
  it('every client folder is valid', () => {
    for (const c of all) expect(C.problems(c), c.slug).toEqual([]);
    expect(all.map((c) => c.slug)).toEqual(['gofsco', 'modhs']);
  });

  it('GOFSCO is built with its logo baked in (its server is private)', () => {
    expect(C.pick(all, { client: 'gofsco' })).toMatchObject({ edition: 'onprem', logo: 'clients/gofsco/logo.png', api: 'https://192.168.0.101' });
  });

  it('an unknown client is refused by name', () => {
    expect(() => C.pick(all, { client: 'acme' })).toThrow(/no client "acme"/);
  });
});

describe('versions and environments', () => {
  it('each client has a test and a live environment', () => {
    expect(C.environmentOf('gofsco', 'test')).toBe('gofsco-test');
    expect(C.environmentOf('gofsco', 'live')).toBe('gofsco');
  });

  it('a release tag becomes the app version', () => {
    expect(C.appVersion('v1.9.0')).toBe('1.9.0');
    expect(C.appVersion('v1.9.0-rc.2')).toBe('1.9.0-rc.2');
    expect(() => C.appVersion('main')).toThrow(/not a release tag/);
  });

  it('test may run a release candidate; live only a final version', () => {
    expect(C.problems(folder({ ...good, versions: { test: 'v1.3.0-rc.1', live: 'v1.2.0' } })[0])).toEqual([]);
    expect(C.problems(folder({ ...good, versions: { test: null, live: 'v1.3.0-rc.1' } })[0]).join()).toMatch(/versions\.live/);
    expect(C.problems(folder({ ...good, versions: { test: 'latest', live: null } })[0]).join()).toMatch(/versions\.test/);
  });

  it('the branch-era fields are refused', () => {
    expect(C.problems(folder({ ...good, servers: { dev: 'x' } })[0]).join()).toMatch(/servers: no longer used/);
    expect(C.problems(folder({ ...good, feed: ['dev'] })[0]).join()).toMatch(/feed: no longer used/);
  });
});

describe('what a promotion does', () => {
  it('a changed test version deploys to the test environment and is never published', () => {
    const r = planOf({ ...good, versions: { test: 'v1.3.0-rc.1', live: null } }, { versions: { test: 'v1.2.0', live: null } });
    expect(r.errors).toEqual([]);
    expect(r.list).toEqual([expect.objectContaining({ slug: 'acme', stage: 'test', version: 'v1.3.0-rc.1', environment: 'acme-test', publish: false, appVersion: '1.3.0-rc.1' })]);
  });

  it('a changed live version deploys to the live environment and publishes the app', () => {
    const r = planOf({ ...good, versions: { test: 'v1.3.0', live: 'v1.3.0' } }, { versions: { test: 'v1.3.0', live: 'v1.2.0' } });
    expect(r.list).toEqual([expect.objectContaining({ stage: 'live', environment: 'acme', publish: true })]);
  });

  it('nothing changed, nothing runs', () => {
    const v = { test: 'v1.2.0', live: 'v1.2.0' };
    expect(planOf({ ...good, versions: v }, { versions: v }).list).toEqual([]);
  });

  it('a version that is not tagged yet is refused', () => {
    const r = planOf({ ...good, versions: { test: 'v9.9.9', live: null } }, { versions: { test: null, live: null } });
    expect(r.list).toEqual([]);
    expect(r.errors.join()).toMatch(/not a release tag yet/);
  });

  it('live refuses a version that was never this client\'s test version', () => {
    const r = C.plan(folder({ ...good, versions: { test: 'v1.2.0', live: 'v1.3.0' } }), {
      before: () => ({ versions: { test: 'v1.2.0', live: 'v1.2.0' } }),
      tagExists: () => true,
      wasTested: () => false,
    });
    expect(r.list).toEqual([]);
    expect(r.errors.join()).toMatch(/never been its test version/);
  });

  it('a new client with both stages set plans both', () => {
    const r = planOf({ ...good, versions: { test: 'v1.3.0', live: 'v1.3.0' } }, null);
    expect(r.list.map((x) => x.stage)).toEqual(['test', 'live']);
  });

  it('a run by hand repeats one stage at its current version', () => {
    const v = { test: 'v1.3.0', live: 'v1.2.0' };
    const r = C.plan(folder({ ...good, versions: v }), { before: () => ({ versions: v }), tagExists: () => true, wasTested: () => true, only: { client: 'acme', stage: 'live' } });
    expect(r.list).toEqual([expect.objectContaining({ stage: 'live', version: 'v1.2.0' })]);
  });
});

describe('what check refuses', () => {
  it('a good client passes', () => expect(C.problems(folder(good)[0])).toEqual([]));
  it('an on-prem client without a logo', () => expect(C.problems(folder({ ...good, edition: 'onprem' })[0]).join()).toMatch(/needs logo\.png/));
  it('an api with a path', () => expect(C.problems(folder({ ...good, api: 'https://acme.example.com/api' })[0]).join()).toMatch(/api:/));
  it('no versions block', () => { const { versions, ...rest } = good; void versions; expect(C.problems(folder(rest)[0]).join()).toMatch(/versions:/); });
});

describe('a client renamed after its first install keeps its install name', () => {
  it('GOFSCO shows "GOFSCO AI Agent" and installs as "GOFSCO", the name its people already have', () => {
    expect(C.pick(all, { client: 'gofsco' })).toMatchObject({ name: 'GOFSCO AI Agent', install: 'GOFSCO' });
  });
  it('a client with no installName installs under its name', () => {
    expect(C.pick(folder(good), { client: 'acme' }).install).toBe('Acme');
  });
  it('a bad installName is refused', () => {
    expect(C.problems(folder({ ...good, installName: 'a/b' })[0]).join()).toMatch(/installName:/);
  });
});

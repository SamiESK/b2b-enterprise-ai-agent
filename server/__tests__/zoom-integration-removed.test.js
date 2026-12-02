import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const ROOT = path.resolve(__dirname, '..', '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');


describe('the Zoom OAuth integration is gone', () => {
  it('is not a provider', () => {
    const { PROVIDERS, CATEGORIES } = require_(path.join(ROOT, 'server', 'integrations', 'config.js'));
    expect(PROVIDERS.zoom).toBeUndefined();
    for (const cat of Object.values(CATEGORIES)) expect(cat.providers).not.toContain('zoom');
    for (const cfg of Object.values(PROVIDERS)) {
      expect(cfg.marketplaceInstall).toBeUndefined();
      expect(cfg.meUrl).toBeUndefined();
      expect(cfg.revokeUrl).toBeUndefined();
    }
  });

  it('the join-order auto-map route is gone from routes/meetings.js', () => {
    const src = read('server/routes/meetings.js');
    expect(src).not.toMatch(/auto-map-speakers/);
    expect(src).not.toMatch(/fetchZoomMeetingParticipants/);
  });

  it('the deauthorization webhook is gone: no file, no mount in index.js', () => {
    expect(existsSync(path.join(ROOT, 'server', 'routes', 'zoomWebhook.js'))).toBe(false);
    const src = read('server/index.js');
    expect(src).not.toMatch(/zoomWebhook/);
    expect(src).not.toMatch(/\/api\/zoom\//);
  });

  it('the install flow is gone from routes/integrations.js and authPages.js', () => {
    const routes = read('server/routes/integrations.js');
    expect(routes).not.toMatch(/marketplaceInstall|installPage|install === true|providerIdentity|revokeAtProvider/);
    const pages = read('server/authPages.js');
    expect(pages).not.toMatch(/installPage/);
    expect(routes).toMatch(/resolveUserId\(req\)/);
    expect(routes).toMatch(/consumeState\(state\)/);
  });

  it('the participant / context fetchers are gone from dataFetchers.js', () => {
    const src = read('server/integrations/dataFetchers.js');
    expect(src).not.toMatch(/fetchZoomContext|fetchZoomMeetingParticipants|api\.zoom\.us/);
  });

  it('no ZOOM_* secret is provisioned any more', () => {
    expect(read('.env.example')).not.toMatch(/^ZOOM_/m);
  });

  it('a migration cleans the stored rows (DELETE /:provider rejects an unknown provider, so a user never could)', () => {
    const src = read('server/migrations.js');
    expect(src).toMatch(/DELETE FROM user_integrations WHERE provider = 'zoom'/);
  });

  it('Zoom meeting DETECTION stays', () => {
    expect(read('server/memory.js')).toMatch(/'zoom', 'google meet'/);
    expect(read('server/productGuide.js')).toMatch(/Meetings: records Zoom, Teams, Google Meet/);
    expect(read('server/actionEngine.js')).toMatch(/\$\{QUICKMIND_OVERVIEW\}/);
  });
});

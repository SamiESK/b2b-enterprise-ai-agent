import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.resolve(SERVER, p), 'utf8');

describe('voice routes are behind the voice switch', () => {
  it('the speech token', () => {
    expect(read('routes/deepgram.js')).toMatch(/router\.get\('\/token', requireFeature\('voice'\),/);
  });

  it('read aloud, transcription, the dictation log and the warm-up', () => {
    const ai = read('routes/ai.js');
    for (const r of ['tts', 'transcribe', 'log-dictation', 'dictation-warm']) {
      expect(ai, r).toMatch(new RegExp(`router\\.post\\('/${r}', (activity\\.track\\('[a-z_]+'\\), )?requireFeature\\('voice'\\),`));
    }
  });

  it('a typed command is not behind it', () => {
    expect(read('routes/ai.js')).not.toMatch(/router\.post\('\/command', requireFeature/);
  });
});

describe('the daily brief answers "nothing" when off', () => {
  const src = read('routes/dailyBrief.js');
  it('the brief', () => {
    expect(src).toMatch(/router\.get\('\/', requireFeature\('dailyBrief', \{ whenOff: \(_req, res\) => res\.json\(\{ brief: null, off: true \}\) \}\),/);
  });
  it('its history', () => {
    expect(src).toMatch(/router\.get\('\/history', requireFeature\('dailyBrief', \{ whenOff: \(_req, res\) => res\.json\(\{ briefs: \[\], off: true \}\) \}\),/);
  });
});

describe('only the provider changes them', () => {
  it('the company admin API has no way to change features', () => {
    const ent = read('routes/enterprise.js');
    expect(ent).not.toMatch(/router\.(put|post|patch)\('\/features'/);
    expect(ent).not.toMatch(/companyFeatures\.set\(/);
  });

  it('the staff API reads and sets them', () => {
    const admin = read('routes/admin.js');
    expect(admin).toMatch(/router\.get\('\/companies\/:id\/features'/);
    expect(admin).toMatch(/router\.put\('\/companies\/:id\/features'/);
    expect(admin).toMatch(/companyFeatures\.set\(company\.id, req\.body\)/);
  });

  it('members and admins read them in /me and /policies', () => {
    const ent = read('routes/enterprise.js');
    expect(ent).toMatch(/features: await companyFeatures\.current\(req\.company\.id\)/);
    expect(ent).toMatch(/res\.json\(\{ policies, features, featuresSetBy: 'provider', admin \}\)/);
  });
});

describe('the table', () => {
  it('is created with row-level security, one row per company and feature', () => {
    const m = read('migrations.js');
    expect(m).toMatch(/CREATE TABLE IF NOT EXISTS company_features \(/);
    expect(m).toMatch(/PRIMARY KEY \(company_id, feature\)/);
    expect(m).toMatch(/ALTER TABLE company_features ENABLE ROW LEVEL SECURITY/);
  });
});

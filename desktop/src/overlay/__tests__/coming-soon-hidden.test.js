import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { SHOW_COMING_SOON_INTEGRATIONS } from '../../shared/flags.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const read = (p) => readFileSync(path.join(D, p), 'utf8');

/**
 * The "Coming soon" integrations are hidden, not deleted: the catalog entries,
 * the greyed cards and the rows all remain behind one flag. Two screens list
 * integrations (Integrations view, Settings → Connect); both must read the
 * same flag, or hiding one leaves the other advertising what the app cannot
 * do — the one-rule-in-two-files drift this codebase keeps meeting.
 */
describe('coming-soon integrations are hidden behind one flag', () => {
  it('the flag is off', () => {
    expect(SHOW_COMING_SOON_INTEGRATIONS).toBe(false);
  });

  it.each([
    ['Integrations view', 'src/overlay/integrations.js', /const soon = SHOW_COMING_SOON_INTEGRATIONS \? entries\.filter\(\(\[, v\]\) => !v\.ready\) : \[\];/],
    ['Settings → Connect', 'src/overlay/settings.js', /const soon\s+= SHOW_COMING_SOON_INTEGRATIONS \? allApps\.filter\(a => !a\.connected && !a\.ready\) : \[\];/],
  ])('%s gates its "Coming soon" section on the shared flag', (_, file, re) => {
    const src = read(file);
    expect(src).toContain("import { SHOW_COMING_SOON_INTEGRATIONS } from '../shared/flags.js';");
    expect(src).toMatch(re);
  });

  it('the catalog and the card/row renderers are still there for the day the flag flips', () => {
    expect(read('src/overlay/integrations.js')).toMatch(/const soonCard = /);
    expect(read('src/overlay/integrations.js')).toMatch(/notion:\s*\{/);
    expect(read('src/overlay/settings.js')).toMatch(/state === 'soon'/);
    expect(read('src/overlay/settings.js')).toMatch(/notion:\s*\{/);
  });
});

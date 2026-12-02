import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require_ = createRequire(import.meta.url);
const AI = readFileSync(path.join(SERVER, 'routes/ai.js'), 'utf8');
const { formatGoogleOffContext } = require_(path.join(SERVER, 'integrations/dataFetchers.js'));

describe('the line', () => {
  it('says Google is not connected, where to connect it, and never to answer as if the calendar were empty', () => {
    const t = formatGoogleOffContext();
    expect(t).toMatch(/GOOGLE: not connected/);
    expect(t).toMatch(/Settings → Connect/);
    expect(t).toMatch(/Never answer as if their calendar were empty, and never say it was done/);
  });
});

describe('the route adds it only when it knows', () => {
  it('a successful lookup of connected apps is known', () => {
    expect(AI).toMatch(/return \{ connectedProviders: cp, lines, mcpServers, known: true \};/);
  });

  it('the screen-only shortcut, a failure and a missed deadline are not', () => {
    expect(AI).toMatch(/_leanContext \? Promise\.resolve\(\{ connectedProviders: \[\], lines: \[\], mcpServers: \[\] \}\)/);
    expect(AI).toMatch(/return \{ connectedProviders: \[\], lines: \[\], mcpServers: \[\] \};\s*\}\s*\}\)\(\)/);
    expect(AI).toMatch(/const _cp = _leanContext \? \{ list: \[\], known: false \} : await Promise\.race\(\[/);
    expect(AI).toMatch(/getConnectedProviders\(userId\)\.then\(\(list\) => \(\{ list, known: true \}\), \(\) => \(\{ list: \[\], known: false \}\)\)/);
    expect(AI).toMatch(/setTimeout\(\(\) => r\(\{ list: \[\], known: false \}\), 400\)/);
  });

  it('and then only when Google is missing from what it knows, and Microsoft 365 too', () => {
    expect(AI).toMatch(/\+ \(\(integResult\.known && !connectedProviders\.includes\('google'\) && !connectedProviders\.includes\('microsoft'\)\) \? formatGoogleOffContext\(\) : ''\);/);
  });
});

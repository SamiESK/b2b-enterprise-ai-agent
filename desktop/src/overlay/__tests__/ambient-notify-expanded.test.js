import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const D = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PN = readFileSync(path.join(D, 'lib/pillNotify.js'), 'utf8');
const PILL = readFileSync(path.join(D, 'ipc/pill.js'), 'utf8');

/**
 * TWO NOTIFICATIONS, TWO VISUAL LANGUAGES, ONE EVENT.
 *
 * Stopping a meeting fires two: "Writing up your meeting notes" (ambient) and
 * then "Nothing was recorded" (informational). With the strip expanded the
 * second correctly became the shade — the strip's own edge growing — while the
 * first still painted the COLLAPSED PILL's toast on top of the panel. The user
 * saw the strip notify them properly and a pill notify them again, at once.
 *
 * The dispatcher is where it shows: 'open' and 'swap' both ask expanded() and
 * divert to the rail. 'ambient' was a one-liner that never asked.
 *
 * It also cannot reach the shade the way the others do — main hands an item to
 * notifyBud only when tierFor(tier).grows, and ambient is defined by not
 * growing — so the rail is the right destination, not the shade.
 */
describe('ambient notifications and the expanded strip', () => {
  const dispatch = PN.slice(PN.indexOf("case 'ambient':"), PN.indexOf("case 'update':"));

  it('checks expanded() before painting a pill, like every other op', () => {
    expect(dispatch).toMatch(/if \(expanded\(\)\) \{ railNotify\(o\.item\); break; \}/);
    // …and only then falls through to the collapsed-pill toast.
    expect(dispatch.indexOf('playAmbient')).toBeGreaterThan(dispatch.indexOf('expanded()'));
  });

  it('does not dismiss the queue on its way out', () => {
    // open/swap call q.dismiss() because they came FROM the queue. Ambient
    // short-circuits push() before the queue, so dismissing here would drop a
    // growing notification that is legitimately on screen.
    const ambientOnly = dispatch.slice(0, dispatch.indexOf('playAmbient'));
    // Code only — the note above explains why q.dismiss() is absent, by name.
    const code = ambientOnly.split('\n').filter((l) => !l.trim().startsWith('//')).join('\n');
    expect(code).not.toMatch(/q\.dismiss\(\)/);
  });

  it('still uses the pill when the strip is NOT open', () => {
    expect(dispatch).toMatch(/playAmbient\(o\.item\)/);
  });

  it('is not reachable through the shade, which is why the rail is correct', () => {
    // main gates the shade on `.grows`; ambient's tier is the one that doesn't.
    expect(PILL).toMatch(/pillNotify\.tierFor\(normalized\.tier\)\.grows/);
    expect(PN).toMatch(/id: 'ambient', grows: false/);
  });
});

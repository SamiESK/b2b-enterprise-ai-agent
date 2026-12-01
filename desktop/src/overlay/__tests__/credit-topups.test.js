import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const D = path.resolve(__dirname, '../../..');
const ROOT = path.resolve(D, '..');
const src = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const noComments = (s) => s.replace(/^\s*\/\/.*$/gm, '');

/**
 * Credit packs on the desktop: the Subscription screen shows bought credits
 * and the packs the server says are purchasable (only from 80% used — see
 * credits-card.test.js), and a pack click opens a one-off Stripe Checkout.
 */
describe('credit top-ups — desktop wiring', () => {
  it('renderer → main → API: startTopup(pack) reaches POST /api/billing/topup and opens the URL', () => {
    expect(src('desktop/preload.js')).toMatch(/startTopup:\s+\(pack\)\s+=> ipcRenderer\.invoke\("billing:topup", pack\)/);
    const auth = noComments(src('desktop/ipc/auth.js'));
    expect(auth).toMatch(/createBillingPortal, createTopupCheckout(, \w+)* \} = require\(path\.join\(serverPath, 'apiClient'\)\)/);
    expect(auth).toMatch(/ipcMain\.handle\("billing:topup", async \(_, pack\) => \{\s*\n\s*try \{\s*\n\s*const url = await createTopupCheckout\(pack\);/);
    const api = noComments(src('server/apiClient.js'));
    expect(api).toMatch(/async function createTopupCheckout\(pack\) \{\s*\n\s*const data = await request\('POST', '\/api\/billing\/topup', \{ pack \}\);/);
  });

  it('the credit bar scales to pool + bought credits, shows the balance, and lists only server-offered packs', () => {
    const p = noComments(src('desktop/src/overlay/profile.js'));
    expect(p).toMatch(/function _creditBarHTML\(bd, colors, topups, \{ resetsAt, plan \} = \{\}\)/);
    expect(p).toMatch(/const available = Math\.max\(pool, bd\.available \|\| pool\);/);
    expect(p).toMatch(/const w = c => \(available > 0 \? Math\.min\(100, \(c \/ available\) \* 100\) : 0\);/);
    expect(p).toMatch(/const packs = \(topups && topups\.available && Array\.isArray\(topups\.packs\)\) \? topups\.packs : \[\];/);
    expect(p).toMatch(/data-topup-pack="\$\{p\.key\}"/);
    expect(p).toMatch(/_creditBarHTML\(sub\.creditBreakdown, C, sub\.topups, \{ resetsAt: sub\.billing && sub\.billing\.currentPeriodEnd, plan: sub\.plan \}\)/);
  });

  it('a pack click calls startTopup with the pack key', () => {
    const p = noComments(src('desktop/src/overlay/profile.js'));
    expect(p).toMatch(/const packBtn = e\.target\.closest\('\[data-topup-pack\]'\);/);
    expect(p).toMatch(/await window\.electronAPI\.startTopup\(packBtn\.dataset\.topupPack\)/);
  });

  it('a clamped answer alone no longer raises the old once-a-session toast', () => {
    // Auto routing to a premium model and being clamped is Auto doing its job;
    // running out on a PICKED model is its own event now (credits-card.test.js).
    expect(noComments(src('desktop/src/overlay/ipc-handlers.js'))).not.toMatch(/qm-credits-exhausted/);
    expect(noComments(src('desktop/src/overlay/profile.js'))).not.toMatch(/qm-credits-exhausted/);
  });
});

#!/usr/bin/env node
'use strict';

/**
 * scripts/onboarding-skip-probe.js — the real onboarding page in Chromium:
 * Skip tour shows on every tour screen and nowhere else, and lands where the
 * tour would end — "You're all set" for QuickMind and a company member,
 * "Invite your team" for a company admin. Prints one JSON report per run;
 * OUT=<dir> also saves a screenshot of a tour screen with the button.
 *
 *   cd desktop && node scripts/onboarding-skip-probe.js
 */

/* global window, goToStep, step, flow, session */

const path = require('path');
const { chromium } = require('playwright');
const PAGE = 'file://' + path.join(__dirname, '..', 'onboarding.html');
const OUT = process.env.OUT || null;
async function run(label, brand, role) {
  const b = await chromium.launch();
  const p = await b.newPage({ viewport: { width: 1320, height: 920 } });
  const errs = []; p.on('pageerror', (e) => errs.push(e.message.slice(0, 100)));
  await p.addInitScript(({ brand }) => {
    window.electronAPI = { platform: 'darwin', getSettings: async () => ({ shortcut: 'Alt+Z', dictationShortcut: 'Alt+Space' }), getStripSettings: async () => ({}), onOnboardingHotkey: () => {}, micPermissionDenied: () => {}, checkPermissions: async () => ({ mic: 'granted', screen: 'granted', accessibility: true }) };
    if (brand) window.qmBrand = { get: () => brand, onChange: () => {} };
  }, { brand });
  await p.goto(PAGE);
  await p.waitForFunction(() => typeof goToStep === 'function');
  if (role) await p.evaluate((r) => { session.role = r; }, role);
  const out = { label, shownOn: [], hiddenOn: [] };
  for (const s of await p.evaluate(() => flow())) {
    await p.evaluate((s) => goToStep(s), s);
    await p.waitForTimeout(60);
    ((await p.$('.ob-skip')) ? out.shownOn : out.hiddenOn).push(s);
  }
  for (const from of ['spin-intro', 'cmd-ai', 'hotkeys']) {
    await p.evaluate((s) => goToStep(s), from);
    await p.waitForTimeout(60);
    if (from === 'cmd-ai' && OUT) await p.screenshot({ path: path.join(OUT, `skip-tour-${label}.png`) });
    await p.click('.ob-skip');
    await p.waitForTimeout(60);
    out[`skip from ${from}`] = await p.evaluate(() => step());
  }
  out.errors = errs.slice(0, 3);
  console.log(JSON.stringify(out, null, 1));
  await b.close();
}
(async () => {
  await run('quickmind', null, null);
  await run('company-admin', { enterprise: true, name: 'GOFSCO' }, 'admin');
  await run('company-member', { enterprise: true, name: 'GOFSCO' }, 'member');
})();

/**
 * Onboarding: Skip tour. Every screen of the tour (the walkthrough of the pill,
 * a command and dictation) can be skipped straight to what comes after it:
 * "You're all set", or a company admin's "Invite your team" first. The setup
 * steps around it are not tour: permissions (each has its own Skip for now),
 * "Invite your team" and "You're all set" never show it.
 *
 * The real page is clicked through by scripts/onboarding-skip-probe.js
 * (QuickMind, a company admin, a company member).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p) => readFileSync(resolve(__dirname, '../../..', p), 'utf8');
const OB = read('onboarding.js');
const list = (re) => {
  const m = OB.match(re);
  return m ? [...m[1].matchAll(/'([\w-]+)'/g)].map((x) => x[1]) : null;
};

const TOUR = list(/const TOUR_STEPS = new Set\(\[([^\]]*)\]\)/);
const SIGNUP_TOUR = list(/const SIGNUP_TOUR = \[([^\]]*)\]/);
const ENTERPRISE = list(/enterprise: \[([^\]]*)\],\s*\n\s*\/\/ A company's person who has been through setup before/);

describe('onboarding: Skip tour', () => {
  it('is offered on exactly the tour\'s screens: everything between the permissions and the end', () => {
    expect(TOUR).toEqual(SIGNUP_TOUR.filter((s) => s !== 'permissions' && s !== 'final'));
  });

  it('a company\'s app runs the same tour, so the same screens offer it', () => {
    const from = ENTERPRISE.indexOf('permissions') + 1;
    const to = ENTERPRISE.indexOf('ent-team');
    expect(ENTERPRISE.slice(from, to)).toEqual(TOUR);
  });

  it('the button is drawn by the window chrome on a tour screen only', () => {
    const chrome = OB.slice(OB.indexOf('function chrome() {'), OB.indexOf('\n}\n', OB.indexOf('function chrome() {')));
    expect(chrome).toMatch(/if \(TOUR_STEPS\.has\(step\(\)\)\) \{\s*frag\.appendChild\(el\('button', \{ class: 'ob-skip', type: 'button', onClick: skipTour \}, 'Skip tour'\)\);/);
  });

  it('lands on the first screen after the tour (Invite your team for an admin, else You\'re all set)', () => {
    expect(OB).toMatch(/const after = flow\(\)\.slice\(index \+ 1\)\.find\(\(s\) => !TOUR_STEPS\.has\(s\)\);\s*if \(after\) goToStep\(after\);/);
  });

  it('sits level with Back, clear of the window controls', () => {
    const css = read('onboarding.css');
    expect(css).toMatch(/\.ob-skip \{[^}]*top: 26px; right: 104px;/);
    expect(css).toMatch(/\.ob-back \{[^}]*top: 26px;/);
    expect(css).toMatch(/\.ob-controls \{[^}]*right: 20px;/);
  });
});

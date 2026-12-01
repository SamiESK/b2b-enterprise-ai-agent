import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';

// ADR 0037: a company's license (seats, an end date, active or paused) and its
// key. The key names the company to an app not built for it; it never lets
// anyone in. Every gate that reads a license fails closed.

const require = createRequire(import.meta.url);
const L = require('../enterpriseLicense');

const NOW = Date.parse('2026-11-01T12:00:00Z');
const lic = (over = {}) => ({ status: 'active', seats: 25, starts_at: '2026-10-01T00:00:00Z', ends_at: '2027-02-01T00:00:00Z', ...over });

describe('license keys', () => {
  it('are four groups of five from the unambiguous alphabet', () => {
    for (let i = 0; i < 200; i++) {
      const k = L.generateLicenseKey();
      expect(k).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){3}$/);
    }
  });

  it('are not repeated', () => {
    const seen = new Set();
    for (let i = 0; i < 2000; i++) seen.add(L.generateLicenseKey());
    expect(seen.size).toBe(2000);
  });

  it('read the same however they are typed', () => {
    const k = '7KQ2M-9FXZ4-M4TPA-H8C3D';
    expect(L.hashLicenseKey(k)).toBe(L.hashLicenseKey('7kq2m9fxz4m4tpah8c3d'));
    expect(L.hashLicenseKey(k)).toBe(L.hashLicenseKey(' 7KQ2M 9FXZ4 M4TPA H8C3D '));
    // O for 0, I or L for 1, as Crockford reads them
    expect(L.normalizeLicenseKey('1OOOO-OOOOO-OOOOO-OOOOI')).toBe('10000000000000000001');
    expect(L.normalizeLicenseKey('L0000-00000-00000-00000')).toBe('10000000000000000000');
  });

  it('refuse anything that cannot be a key', () => {
    for (const bad of [null, undefined, 42, '', 'short', '7KQ2M-9FXZ4-M4TPA-H8C3', '7KQ2M-9FXZ4-M4TPA-H8C3DX', 'UUUUU-UUUUU-UUUUU-UUUUU', '7KQ2M-9FXZ4-M4TPA-H8C3!']) {
      expect(L.normalizeLicenseKey(bad)).toBe(null);
      expect(L.hashLicenseKey(bad)).toBe(null);
    }
  });

  it('are stored as a hash and a hint, never whole', () => {
    const k = L.generateLicenseKey();
    const h = L.hashLicenseKey(k);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain(k.replace(/-/g, '').toLowerCase());
    expect(L.licenseKeyHint(k)).toBe(k.slice(-5));
  });
});

describe('licenseState: may the company\'s people use the app now', () => {
  it('an active license inside its dates does', () => {
    expect(L.licenseState(lic(), NOW)).toEqual({ ok: true, reason: null });
  });

  it('paused, ended, not started or unknown does not', () => {
    expect(L.licenseState(lic({ status: 'paused' }), NOW).reason).toBe('license_paused');
    expect(L.licenseState(lic({ status: 'cancelled' }), NOW).reason).toBe('license_inactive');
    expect(L.licenseState(lic({ ends_at: '2026-11-01T12:00:00Z' }), NOW).reason).toBe('license_ended');
    expect(L.licenseState(lic({ starts_at: '2026-12-01T00:00:00Z' }), NOW).reason).toBe('license_not_started');
  });

  it('fails closed on anything missing or unreadable', () => {
    expect(L.licenseState(null, NOW).reason).toBe('license_missing');
    expect(L.licenseState(undefined, NOW).ok).toBe(false);
    expect(L.licenseState(lic({ ends_at: 'not a date' }), NOW).reason).toBe('license_unreadable');
    expect(L.licenseState(lic({ seats: 0 }), NOW).reason).toBe('license_unreadable');
    expect(L.licenseState(lic({ seats: 'many' }), NOW).reason).toBe('license_unreadable');
  });

  it('no end date is an open-ended license', () => {
    expect(L.licenseState(lic({ ends_at: null }), NOW).ok).toBe(true);
  });
});

describe('seats', () => {
  it('an invite needs a seat that no member or waiting invite holds', () => {
    expect(L.canInvite({ seats: 5, members: 3, pending: 1, adding: 1 })).toEqual({ ok: true, reason: null, left: 1 });
    expect(L.canInvite({ seats: 5, members: 3, pending: 1, adding: 2 })).toEqual({ ok: false, reason: 'seats_full', left: 1 });
    expect(L.canInvite({ seats: 5, members: 5, pending: 0 }).reason).toBe('seats_full');
  });

  it('joining from an invite uses the seat the invite held', () => {
    expect(L.canJoin({ seats: 5, members: 4, pending: 1, fromInvite: true }).ok).toBe(true);
    expect(L.canJoin({ seats: 5, members: 4, pending: 1, fromInvite: false }).reason).toBe('seats_full');
  });

  it('seats lowered below the people in stop new joins', () => {
    expect(L.canJoin({ seats: 3, members: 4, pending: 0, fromInvite: true }).reason).toBe('seats_full');
  });

  it('an unreadable seat count refuses', () => {
    expect(L.canInvite({ seats: null, members: 0, pending: 0 }).ok).toBe(false);
    expect(L.canJoin({ seats: undefined, members: 0, pending: 0, fromInvite: true }).ok).toBe(false);
  });
});

describe('email domains', () => {
  it('match exactly, whatever the case', () => {
    expect(L.emailInDomains('Sam@Acme.com', ['acme.com'])).toBe(true);
    expect(L.emailInDomains('sam@mail.acme.com', ['acme.com'])).toBe(false);
    expect(L.emailInDomains('sam@acme.com.evil.io', ['acme.com'])).toBe(false);
    expect(L.emailInDomains('sam@notacme.com', ['acme.com'])).toBe(false);
    expect(L.emailInDomains('not an email', ['acme.com'])).toBe(false);
    expect(L.emailInDomains('sam@acme.com', null)).toBe(false);
  });

  it('are cleaned as staff type them', () => {
    expect(L.normalizeDomain(' @Acme.COM ')).toBe('acme.com');
    expect(L.normalizeDomain('acme')).toBe(null);
    expect(L.normalizeDomain('ac me.com')).toBe(null);
  });
});

describe('the last admin', () => {
  it('cannot be removed or made a member', () => {
    expect(L.wouldLeaveNoAdmin(['u1'], 'u1')).toBe(true);
    expect(L.wouldLeaveNoAdmin(['u1', 'u2'], 'u1')).toBe(false);
    expect(L.wouldLeaveNoAdmin(['u1'], 'u2')).toBe(false);
  });
});

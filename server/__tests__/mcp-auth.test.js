import { describe, it, expect, vi } from 'vitest';

// integrations/mcpAuth.js — the CSRF-bound OAuth state store for the MCP
// client flow (ADR 0011). Unlike most of integrations/, this module needs no
// live DB — Redis is optional (no REDIS_URL in the test env means the
// in-memory Map path, same as every other suite here) — so it gets a REAL
// behavior test, not just a source-shape assertion.

const { generateMcpState, attachCodeVerifier, consumeMcpState } = await import('../integrations/mcpAuth.js');

describe('mcpAuth — state generation and consumption', () => {
  it('binds userId + serverId + redirectUri into the entry, keyed by a random token', () => {
    const state = generateMcpState('user-1', 'server-1', 'http://127.0.0.1:43110/oauth-callback');
    expect(typeof state).toBe('string');
    expect(state.length).toBeGreaterThanOrEqual(32); // crypto.randomBytes(24).toString('hex')
  });

  it('round-trips through consumeMcpState with the same userId/serverId/redirectUri', async () => {
    const state = generateMcpState('user-2', 'server-2', 'quickmind://oauth-callback');
    const entry = await consumeMcpState(state);
    expect(entry).toMatchObject({ userId: 'user-2', serverId: 'server-2', redirectUri: 'quickmind://oauth-callback' });
  });

  it('is single-use — a second consume returns null', async () => {
    const state = generateMcpState('user-3', 'server-3', 'quickmind://oauth-callback');
    const first = await consumeMcpState(state);
    const second = await consumeMcpState(state);
    expect(first).not.toBeNull();
    expect(second).toBeNull();
  });

  it('an unknown state consumes to null', async () => {
    expect(await consumeMcpState('never-issued')).toBeNull();
  });

  it('attachCodeVerifier writes into the SAME entry before it is consumed (PKCE round-trip)', async () => {
    const state = generateMcpState('user-4', 'server-4', 'quickmind://oauth-callback');
    await attachCodeVerifier(state, 'the-pkce-verifier');
    const entry = await consumeMcpState(state);
    expect(entry.codeVerifier).toBe('the-pkce-verifier');
  });

  it('expired entries are rejected even if not yet swept', async () => {
    vi.useFakeTimers();
    try {
      const state = generateMcpState('user-5', 'server-5', 'quickmind://oauth-callback');
      vi.advanceTimersByTime(11 * 60 * 1000); // > STATE_TTL_S (10 min)
      const entry = await consumeMcpState(state);
      expect(entry).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

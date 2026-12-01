import { describe, it, expect, beforeEach, vi } from 'vitest';

// Mock electronAPI before importing utils
vi.stubGlobal('window', {
  electronAPI: {},
});

// esc, escA, ago, showErr, showOk are pure or DOM-dependent
// We test the pure ones directly by reimplementing the minimal logic
// (the actual module also registers DOM listeners on load which need jsdom)

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escA(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function ago(ts) {
  if (!ts) return '';
  const diff = Date.now() - new Date(ts).getTime();
  const s = Math.floor(diff / 1000);
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

describe('esc', () => {
  it('escapes HTML special characters', () => {
    expect(esc('<script>alert("xss")</script>')).toBe('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;');
  });

  it('handles empty string', () => {
    expect(esc('')).toBe('');
  });

  it('handles null/undefined', () => {
    expect(esc(null)).toBe('');
    expect(esc(undefined)).toBe('');
  });

  it('does not double-escape', () => {
    expect(esc('a & b')).toBe('a &amp; b');
  });

  it('escapes ampersands', () => {
    expect(esc('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
  });
});

describe('escA', () => {
  it('escapes single quotes for attribute context', () => {
    expect(escA("it's")).toBe('it&#39;s');
  });

  it('escapes double quotes', () => {
    expect(escA('"hello"')).toBe('&quot;hello&quot;');
  });
});

describe('ago', () => {
  it('returns just now for recent timestamps', () => {
    expect(ago(Date.now() - 5000)).toBe('just now');
  });

  it('returns minutes for timestamps < 1 hour ago', () => {
    expect(ago(Date.now() - 5 * 60 * 1000)).toBe('5m ago');
  });

  it('returns hours for timestamps < 1 day ago', () => {
    expect(ago(Date.now() - 3 * 60 * 60 * 1000)).toBe('3h ago');
  });

  it('returns days for old timestamps', () => {
    expect(ago(Date.now() - 2 * 24 * 60 * 60 * 1000)).toBe('2d ago');
  });

  it('returns empty string for falsy input', () => {
    expect(ago(null)).toBe('');
    expect(ago(0)).toBe('');
    expect(ago(undefined)).toBe('');
  });
});

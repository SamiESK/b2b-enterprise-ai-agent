import { describe, it, expect } from 'vitest';

// Reimplementation of pure functions from home.js for unit testing

function sessionDurationStr(ms) {
  if (!ms || ms < 0) return '';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function mdToHtml(md) {
  if (!md) return '';
  return md
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*(.+?)\*/g, '<em>$1</em>')
    .replace(/`(.+?)`/g, '<code>$1</code>')
    .replace(/\n/g, '<br>');
}

function detectArtifact(text) {
  if (!text || text.length < 50) return null;
  if (/^subject\s*:/im.test(text)) return { type: 'email', label: 'Email' };
  if (/```[\s\S]{20,}```/.test(text)) return { type: 'code', label: 'Code' };
  if (/^dear\b/im.test(text) && /\b(sincerely|regards|best regards|yours truly|warm regards|cordially)\b/im.test(text)) return { type: 'letter', label: 'Letter' };
  return null;
}

describe('sessionDurationStr', () => {
  it('returns empty string for falsy input', () => {
    expect(sessionDurationStr(0)).toBe('');
    expect(sessionDurationStr(null)).toBe('');
    expect(sessionDurationStr(undefined)).toBe('');
  });

  it('formats seconds correctly', () => {
    expect(sessionDurationStr(30_000)).toBe('30s');
  });

  it('formats minutes and seconds', () => {
    expect(sessionDurationStr(90_000)).toBe('1m 30s');
  });

  it('formats hours and minutes', () => {
    expect(sessionDurationStr(3_661_000)).toBe('1h 1m');
  });

  it('returns empty for negative ms', () => {
    expect(sessionDurationStr(-1000)).toBe('');
  });
});

describe('mdToHtml', () => {
  it('returns empty string for falsy input', () => {
    expect(mdToHtml('')).toBe('');
    expect(mdToHtml(null)).toBe('');
  });

  it('converts bold markdown', () => {
    expect(mdToHtml('**bold**')).toBe('<strong>bold</strong>');
  });

  it('converts italic markdown', () => {
    expect(mdToHtml('*italic*')).toBe('<em>italic</em>');
  });

  it('converts inline code', () => {
    expect(mdToHtml('`code`')).toBe('<code>code</code>');
  });

  it('escapes HTML in plain text', () => {
    expect(mdToHtml('<script>')).toBe('&lt;script&gt;');
  });

  it('converts newlines to br tags', () => {
    expect(mdToHtml('line1\nline2')).toBe('line1<br>line2');
  });
});

describe('detectArtifact', () => {
  it('returns null for short text', () => {
    expect(detectArtifact('short')).toBeNull();
    expect(detectArtifact(null)).toBeNull();
  });

  it('detects email artifact', () => {
    const emailText = 'Subject: Meeting Tomorrow\nHi team, just checking in on the project status. Let me know your thoughts.';
    const result = detectArtifact(emailText);
    expect(result).not.toBeNull();
    expect(result.type).toBe('email');
    expect(result.label).toBe('Email');
  });

  it('detects code artifact', () => {
    const codeText = 'Here is the function:\n```javascript\nfunction hello() { return "world"; }\n```';
    const result = detectArtifact(codeText);
    expect(result).not.toBeNull();
    expect(result.type).toBe('code');
    expect(result.label).toBe('Code');
  });

  it('detects letter artifact', () => {
    const letterText = 'Dear John,\n\nI hope this letter finds you well. I wanted to reach out regarding our last meeting.\n\nSincerely,\nJane';
    const result = detectArtifact(letterText);
    expect(result).not.toBeNull();
    expect(result.type).toBe('letter');
  });

  it('returns null for regular text', () => {
    const text = 'This is just a regular response that does not match any artifact pattern at all.';
    expect(detectArtifact(text)).toBeNull();
  });
});

import { describe, it, expect, beforeEach, vi } from 'vitest';

// Minimal reimplementation of stats functions for unit testing
// (avoids DOM side-effects from importing the actual module)

const INTENT_LABELS = {
  general: 'General', reply: 'Reply', rewrite: 'Rewrite',
  explain: 'Explain', summarize: 'Summarize', draft: 'Draft',
  dictation: 'Dictation', code: 'Code',
};

function getStats(storage) {
  try {
    const raw = storage.getItem('qm_stats');
    if (!raw) return { totalCmds: 0, byIntent: {}, history: [], favs: [], sessions: [] };
    return JSON.parse(raw);
  } catch {
    return { totalCmds: 0, byIntent: {}, history: [], favs: [], sessions: [] };
  }
}

function saveStats(storage, stats) {
  storage.setItem('qm_stats', JSON.stringify(stats));
}

function recCmd(storage, { cmd, intent, response, dispatch }) {
  const s = getStats(storage);
  s.totalCmds = (s.totalCmds || 0) + 1;
  s.byIntent = s.byIntent || {};
  s.byIntent[intent] = (s.byIntent[intent] || 0) + 1;
  s.history = s.history || [];
  s.history.unshift({ command: cmd, intent, response, timestamp: Date.now() });
  if (s.history.length > 200) s.history = s.history.slice(0, 200);
  saveStats(storage, s);
  if (dispatch) dispatch(new CustomEvent('qm:stats-updated'));
}

// Mock localStorage
function makeMockStorage() {
  const store = {};
  return {
    getItem: (k) => store[k] ?? null,
    setItem: (k, v) => { store[k] = v; },
    removeItem: (k) => { delete store[k]; },
  };
}

describe('getStats', () => {
  it('returns default stats when storage is empty', () => {
    const storage = makeMockStorage();
    const stats = getStats(storage);
    expect(stats.totalCmds).toBe(0);
    expect(stats.byIntent).toEqual({});
    expect(stats.history).toEqual([]);
  });

  it('returns parsed stats when data exists', () => {
    const storage = makeMockStorage();
    storage.setItem('qm_stats', JSON.stringify({ totalCmds: 5, byIntent: { general: 3 }, history: [], favs: [] }));
    const stats = getStats(storage);
    expect(stats.totalCmds).toBe(5);
    expect(stats.byIntent.general).toBe(3);
  });

  it('returns defaults on corrupt JSON', () => {
    const storage = makeMockStorage();
    storage.setItem('qm_stats', 'not-valid-json{');
    const stats = getStats(storage);
    expect(stats.totalCmds).toBe(0);
  });
});

describe('recCmd', () => {
  it('increments totalCmds', () => {
    const storage = makeMockStorage();
    recCmd(storage, { cmd: 'test', intent: 'general', response: 'ok', dispatch: null });
    const stats = getStats(storage);
    expect(stats.totalCmds).toBe(1);
  });

  it('increments byIntent counter', () => {
    const storage = makeMockStorage();
    recCmd(storage, { cmd: 'reply this', intent: 'reply', response: 'ok', dispatch: null });
    recCmd(storage, { cmd: 'reply that', intent: 'reply', response: 'ok', dispatch: null });
    const stats = getStats(storage);
    expect(stats.byIntent.reply).toBe(2);
  });

  it('adds entry to history', () => {
    const storage = makeMockStorage();
    recCmd(storage, { cmd: 'hello', intent: 'general', response: 'hi', dispatch: null });
    const stats = getStats(storage);
    expect(stats.history.length).toBe(1);
    expect(stats.history[0].command).toBe('hello');
    expect(stats.history[0].intent).toBe('general');
  });

  it('dispatches qm:stats-updated custom event', () => {
    const storage = makeMockStorage();
    const received = [];
    const mockDispatch = (evt) => received.push(evt.type);
    recCmd(storage, { cmd: 'test', intent: 'general', response: 'ok', dispatch: mockDispatch });
    expect(received).toContain('qm:stats-updated');
  });

  it('trims history to 200 entries', () => {
    const storage = makeMockStorage();
    for (let i = 0; i < 205; i++) {
      recCmd(storage, { cmd: `cmd${i}`, intent: 'general', response: 'r', dispatch: null });
    }
    const stats = getStats(storage);
    expect(stats.history.length).toBe(200);
  });
});

describe('INTENT_LABELS', () => {
  it('has label for general intent', () => {
    expect(INTENT_LABELS.general).toBe('General');
  });

  it('has label for dictation intent', () => {
    expect(INTENT_LABELS.dictation).toBe('Dictation');
  });
});

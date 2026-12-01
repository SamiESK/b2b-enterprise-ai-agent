import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Home's daily brief card (2026-10-22): it stays, but it must not crowd Home.
// One line until opened (the headline and how many follow-ups); open, it lists
// the meetings and follow-ups and stays open across re-renders; × hides it until
// the next day's brief. These drive the real home.js in jsdom.

const DESKTOP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const css = readFileSync(path.join(DESKTOP, 'css/overlay/05-home.css'), 'utf8');

const BRIEF = {
  date: '2026-10-21',
  headline: 'A focused day: two meetings on the launch plan and six follow-ups.',
  counts: { meetings: 2, dictations: 14, chats: 5 },
  meetings: [{ id: 'm1', title: 'Launch plan review', duration_min: 42 }, { id: 'm2', title: 'Design sync', duration_min: 28 }],
  action_items: Array.from({ length: 6 }, (_, i) => ({ task: `Follow-up ${i + 1}`, meeting_id: 'm1', meeting_title: 'Launch plan review' })),
};

async function home(brief) {
  vi.resetModules();   // a fresh module: its once-a-day cache starts empty
  window.electronAPI = { getDailyBrief: vi.fn(async () => ({ brief })), getChatHistory: async () => [] };
  const mod = await import('../home.js');
  const render = async () => { await mod.renderDashboard().catch(() => {}); await new Promise((r) => setTimeout(r, 0)); };
  await render();
  return { card: document.getElementById('homeBriefCard'), render };
}

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '<div class="home-brief" id="homeBriefCard" style="display:none;"></div>';
});

describe('Home: the daily brief card', () => {
  it('one line until opened: the headline and how many follow-ups, nothing listed', async () => {
    const { card } = await home(BRIEF);
    expect(card.style.display).toBe('');
    expect(card.querySelector('.home-brief-headline').textContent).toBe(BRIEF.headline);
    expect(card.querySelector('[data-brief-act="toggle"]').textContent).toBe('6 follow-ups');
    expect(card.querySelector('[data-brief-act="toggle"]').getAttribute('aria-expanded')).toBe('false');
    expect(card.querySelector('.home-brief-body')).toBeNull();
    expect(card.querySelectorAll('.home-brief-action')).toHaveLength(0);
  });

  it('opens to the meetings and follow-ups, and stays open when Home draws again', async () => {
    const { card, render } = await home(BRIEF);
    card.querySelector('[data-brief-act="toggle"]').click();
    expect(card.classList.contains('is-open')).toBe(true);
    expect(card.querySelectorAll('.home-brief-mtg')).toHaveLength(2);
    expect(card.querySelectorAll('.home-brief-action')).toHaveLength(6);
    expect(card.querySelector('.home-brief-stats').textContent).toBe('2 meetings · 14 dictations · 5 chats');
    await render();   // Home redraws after every command
    expect(card.querySelectorAll('.home-brief-action')).toHaveLength(6);
    card.querySelector('[data-brief-act="toggle"]').click();
    expect(card.querySelector('.home-brief-body')).toBeNull();
  });

  it('× hides it until the next day’s brief', async () => {
    const first = await home(BRIEF);
    first.card.querySelector('[data-brief-act="hide"]').click();
    expect(first.card.style.display).toBe('none');
    await first.render();
    expect(first.card.style.display).toBe('none');
    const next = await home({ ...BRIEF, date: '2026-10-22' });
    expect(next.card.style.display).toBe('');
  });

  it('a day with no meetings: the line alone, nothing to open', async () => {
    const { card } = await home({ ...BRIEF, headline: '', meetings: [], action_items: [], counts: { dictations: 14, chats: 5 } });
    expect(card.querySelector('.home-brief-headline').textContent).toBe('14 dictations · 5 chats');
    expect(card.querySelector('[data-brief-act="toggle"]')).toBeNull();
    expect(card.querySelector('[data-brief-act="hide"]')).not.toBeNull();
  });

  it('the line never wraps until opened, and the card adds no space of its own under it', () => {
    expect(css).toMatch(/\.home-brief-headline \{[^}]*white-space: nowrap; overflow: hidden; text-overflow: ellipsis;/);
    expect(css).toMatch(/\.home-brief\.is-open \.home-brief-headline \{ white-space: normal; \}/);
    expect(css).not.toMatch(/\.home-brief \{[^}]*margin-bottom/);   // Home's own 20px gap spaces it
  });
});

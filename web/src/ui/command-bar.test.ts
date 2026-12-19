// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardSnapshot, JobView, RoundView } from '../lib/board-protocol.js';
import { renderConnectionDot } from './chat.js';
import { CommandBar } from './command-bar.js';

/**
 * The command bar's two pills (cockpit rework 2026-10-17): the controller
 * writes RADAR and ROUND in place — the connection dot inside RADAR is the
 * same node before and after every write, so the state the board socket
 * gave it survives a snapshot push.
 */

function mount(): void {
  document.body.innerHTML = `
    <div id="command-ticker">
      <span class="command-pill command-pill--plain" id="command-radar"><span class="conn-dot" id="conn-dot" aria-hidden="true"></span><span id="command-radar-label">RADAR IDLE</span></span>
      <span class="command-pill command-pill--round-none" id="command-round"><span id="command-round-label">NO ROUND</span></span>
    </div>`;
}

function round(seq: number, status: string): RoundView {
  return {
    id: `r${seq}`,
    seq,
    status,
    verdict: null,
    targetRef: null,
    createdAt: '2026-10-17T10:00:00.000Z',
    updatedAt: '2026-10-17T10:00:00.000Z',
    lenses: [],
    lensAttempts: [],
    blockers: 0,
  };
}

function job(rounds: readonly RoundView[]): JobView {
  return {
    id: 'j',
    repo: 'demo',
    title: 'j',
    status: 'in-review',
    updatedAt: '2026-10-17T10:00:00.000Z',
    prUrl: null,
    prState: null,
    baseBranch: 'main',
    note: null,
    rounds,
    lane: null,
    lastAgentActivity: null,
  };
}

function snapshot(jobs: readonly JobView[]): BoardSnapshot {
  return {
    repos: [{ name: 'demo', jobs }],
    agents: [],
    notifications: [],
    unackedActionRequired: 0,
    unackedNeedsOwner: 0,
    wakes: { count: 0, lastAt: null },
    build: null,
    silas: null,
    verify: null,
    selfHeal: null,
  };
}

const radarPill = (): HTMLElement => document.getElementById('command-radar')!;
const roundPill = (): HTMLElement => document.getElementById('command-round')!;

beforeEach(mount);

describe('command bar (cockpit rework)', () => {
  it('index.html: the dot is decoration inside the RADAR live region, and the KPI mount is no landmark', async () => {
    // vitest's web root is the workspace dir, so index.html is cwd-relative.
    const { readFileSync } = await import('node:fs');
    document.documentElement.innerHTML = readFileSync('index.html', 'utf-8');
    const ticker = document.getElementById('command-ticker')!;
    expect([ticker.getAttribute('role'), ticker.getAttribute('aria-live')]).toEqual(['status', 'polite']);
    const dot = document.getElementById('conn-dot')!;
    expect(dot.closest('#command-radar')).not.toBeNull();
    expect([dot.getAttribute('aria-hidden'), dot.getAttribute('role'), dot.getAttribute('aria-label')]).toEqual(['true', null, null]);
    expect(document.getElementById('command-round-label')?.closest('#command-round')).not.toBeNull();
    // #401: the KPI cards add no region landmark ahead of FOR YOU.
    const kpis = document.getElementById('board-kpis')!;
    expect([kpis.tagName, kpis.getAttribute('role'), kpis.getAttribute('aria-label')]).toEqual(['DIV', null, null]);
    const health = document.getElementById('command-health')!;
    expect([health.getAttribute('role'), health.getAttribute('aria-label')]).toEqual(['group', 'System health']);
  });

  it('index.html: no Jev chip in the health pill and no Jev card in Settings', async () => {
    const { readFileSync } = await import('node:fs');
    document.documentElement.innerHTML = readFileSync('index.html', 'utf-8');
    const health = document.getElementById('command-health')!;
    expect(health.querySelector('#board-decisions, .board-decisions')).toBeNull();
    expect(health.textContent).not.toContain('Jev');
    expect([...health.children].map((child) => child.id || child.className)).toEqual(['command-health__dot', 'command-health-summary', 'command-health-parts', 'board-wakes']);
    const settings = document.getElementById('settings-view')!;
    expect(settings.querySelector('.decision-status, [id^="decisions-"]')).toBeNull();
    expect(settings.textContent).not.toMatch(/Jev|Decision routing/u);
    expect([...settings.querySelectorAll('.settings__row > strong')].map((label) => label.textContent)).toEqual(['Theme', 'Chat socket', 'Pairing']);
  });

  it('starts idle with no round, before any board socket or snapshot', () => {
    new CommandBar();
    expect(radarPill().className).toBe('command-pill command-pill--plain');
    expect(radarPill().textContent).toBe('RADAR IDLE');
    expect(roundPill().className).toBe('command-pill command-pill--round-none');
    expect(roundPill().textContent).toBe('NO ROUND');
  });

  it('follows the board socket in word and tone, keeping the connection dot node and its state', () => {
    const bar = new CommandBar();
    const dot = document.getElementById('conn-dot');
    renderConnectionDot('open');
    bar.setBoardState('open');
    expect(radarPill().className).toBe('command-pill command-pill--ok');
    expect(document.getElementById('command-radar-label')?.textContent).toBe('RADAR LIVE');
    // Written in place: the same dot, still carrying the socket's state.
    expect(document.getElementById('conn-dot')).toBe(dot);
    expect(dot?.classList.contains('conn-dot--open')).toBe(true);
    expect(dot?.title).toBe('socket: open');
    bar.setBoardState('stale');
    expect(radarPill().className).toBe('command-pill command-pill--warn');
    expect(radarPill().textContent).toBe('RADAR STALE');
    bar.setBoardState('offline');
    expect(radarPill().className).toBe('command-pill command-pill--alert');
    expect(radarPill().textContent).toBe('RADAR DOWN');
    expect(document.getElementById('conn-dot')).toBe(dot);
  });

  it('marks the board lost from stale, reconnecting or offline until it reopens; boot never reads lost', () => {
    const bar = new CommandBar();
    const lost = () => document.getElementById('command-ticker')?.dataset.boardLost;
    for (const state of ['connecting', 'authenticating', 'open'] as const) {
      bar.setBoardState(state);
      expect(lost(), state).not.toBe('true');
    }
    bar.setBoardState('stale');
    expect(lost()).toBe('true');
    // Reconnecting through connecting/authenticating is still the outage.
    for (const state of ['reconnecting', 'authenticating'] as const) {
      bar.setBoardState(state);
      expect(lost(), state).toBe('true');
    }
    bar.setBoardState('open');
    expect(lost()).toBe('false');
    bar.setBoardState('offline');
    expect(lost()).toBe('true');
    // A new pairing starts fresh: the replaced client's stop is no outage.
    bar.reset();
    expect(lost()).toBe('false');
    expect(radarPill().textContent).toBe('RADAR IDLE');
    bar.setBoardState('connecting');
    expect(lost()).toBe('false');
  });

  it('shows the top review round from each snapshot, live before pending', () => {
    const bar = new CommandBar();
    const dot = document.getElementById('conn-dot');
    bar.setSnapshot(snapshot([job([round(2, 'pending')])]));
    expect(roundPill().className).toBe('command-pill command-pill--round-pending');
    expect(roundPill().textContent).toBe('ROUND 2 PENDING');
    // The number sits in its own slot (CSS reserves two digits for it).
    expect(roundPill().querySelector('.command-pill__num')?.textContent).toBe('2');
    bar.setSnapshot(snapshot([job([round(2, 'pending'), round(1, 'live')])]));
    expect(roundPill().className).toBe('command-pill command-pill--round-live');
    expect(roundPill().textContent).toBe('ROUND 1 LIVE');
    // The pills sit in a polite live region: each is written only when its
    // own reading changes, so the other is never re-announced.
    const num = roundPill().querySelector('.command-pill__num');
    bar.setSnapshot(snapshot([job([round(2, 'pending'), round(1, 'live')])]));
    expect(roundPill().querySelector('.command-pill__num')).toBe(num);
    bar.setBoardState('open');
    expect(document.getElementById('command-radar-label')?.textContent).toBe('RADAR LIVE');
    expect(roundPill().querySelector('.command-pill__num')).toBe(num);
    const radarText = document.getElementById('command-radar-label')?.firstChild;
    bar.setSnapshot(snapshot([job([round(3, 'live')])]));
    expect(roundPill().textContent).toBe('ROUND 3 LIVE');
    expect(document.getElementById('command-radar-label')?.firstChild).toBe(radarText);
    bar.setSnapshot(snapshot([]));
    expect(roundPill().textContent).toBe('NO ROUND');
    expect(roundPill().querySelector('.command-pill__num')).toBeNull();
    // A snapshot push never rebuilds RADAR.
    expect(document.getElementById('conn-dot')).toBe(dot);
  });
});

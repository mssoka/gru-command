// @vitest-environment happy-dom
import { withMailboxFixture } from '../lib/mailbox-fixture.test-support.js';

import { request as nodeHttpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isValidSnapshot,
  type AgentView,
  type BoardSnapshot,
  type BuildView,
  type JobView,
  type NotificationView,
  type RoundView,
  type SelfHealView,
  type SilasView,
  type VerifyQueueView,
} from '../lib/board-protocol.js';
import { memoryStorage } from '../lib/chat-storage.js';
import { boardKpis, collectJobs } from '../lib/board-kpi.js';
import { snapshotSections } from '../lib/board-sections.js';
import { ConsoleShell } from './console.js';
import { BoardView, CAPTURE_VIEWER_STALE_NOTICE, RailIdentityError, jobFailing, makeGraphemeSplitter, minionSuffixes, railSuffix, visibleWord } from './board.js';
import { BoardApiError, BoardClient } from '../lib/board-client.js';
import { ASK_CONFIRM_WAIT_MS } from '../lib/for-you-ask.js';
import { startBoardServerHarness } from '../test-support/board-server-harness.js';

function notification(id: string, overrides: Partial<NotificationView> = {}): NotificationView {
  return {
    id,
    ts: '2026-01-01T00:00:00.000Z',
    kind: 'test.notice',
    routing: 'action-required',
    severity: 'error',
    title: `Notice ${id}`,
    detail: null,
    agentId: null,
    shownAt: null,
    ackedAt: null,
    resolvedAt: null,
    resolvedBy: null,
    ...overrides,
  };
}

function ownerDecision(overrides: Partial<import('../lib/board-protocol.js').NotificationDecisionView> = {}) {
  return {
    question: 'Approve the slim contract?',
    context: 'PR256 needs an owner-controlled integration route.',
    recommendation: 'Approve the slim contract.',
    ifNothing: 'If you do nothing, nothing changes and the scope stays as it is.',
    reservedClass: 'scope-design',
    whyNotDelegable: 'It changes the agreed product scope.',
    options: [
      { id: 'approve', label: 'Approve the slim contract', consequence: 'Gru starts the slim plan.' },
      { id: 'keep', label: 'Keep the current approach', consequence: 'Nothing changes; the work stays parked.' },
    ],
    discussion: false,
    ...overrides,
  };
}

function agent(id: string, overrides: Partial<AgentView> = {}): AgentView {
  return {
    id,
    role: 'perkins',
    label: id,
    state: 'idle',
    lastActivity: '2026-01-01T00:00:00.000Z',
    sessionFile: `/sessions/${id}.jsonl`,
    jobId: null,
    roundId: null,
    supervision: null,
    ...overrides,
  };
}

function baseRound(overrides: Partial<RoundView> = {}): RoundView {
  return {
    id: 'job-1-r1',
    seq: 1,
    status: 'live',
    verdict: null,
    targetRef: 'abc',
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    updatedAt: '2026-01-01T00:30:00.000Z',
    lensAttempts: [
      { lens: 'blind', attempts: 2 },
      { lens: 'security', attempts: 1 },
    ],
    blockers: 1,
    lenses: [
      { lens: 'blind', state: 'done', agentId: 'a1', note: 'blocker — unsafe retry', verdict: 'blocker' },
      { lens: 'security', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
    ],
    ...overrides,
  };
}

function baseJob(overrides: Partial<JobView> = {}): JobView {
  return {
    id: 'job-1',
    repo: 'demo',
    title: 'Review job',
    status: 'in-review',
    updatedAt: '2026-01-01T00:00:00.000Z',
    prUrl: null,
    prState: null,
    baseBranch: 'main',
    note: null,
    rounds: [baseRound()],
    lane: {
      branch: 'gru/job-1',
      sha: 'abc1234deadbeef',
      status: 'active',
      createdAt: new Date(Date.now() - 3_600_000).toISOString(),
    },
    lastAgentActivity: new Date(Date.now() - 120_000).toISOString(),
    ...overrides,
  };
}

function snapshot(
  options: {
    notifications?: readonly NotificationView[];
    agents?: readonly AgentView[];
    jobs?: readonly JobView[];
    unackedActionRequired?: number;
    build?: BuildView | null;
    silas?: SilasView | null;
    verify?: VerifyQueueView | null;
    selfHeal?: SelfHealView | null;
    repos?: readonly { readonly name: string; readonly jobs: readonly JobView[] }[];
    unackedNeedsOwner?: number;
    wakes?: BoardSnapshot['wakes'];
    ownerPrs?: NonNullable<BoardSnapshot['ownerPrs']>;
    repoOverview?: NonNullable<BoardSnapshot['repoOverview']>;
    breakRoom?: NonNullable<BoardSnapshot['breakRoom']>;
    pipeline?: NonNullable<BoardSnapshot['pipeline']>;
    children?: BoardSnapshot['children'];
    plans?: BoardSnapshot['plans'];
  } = {},
): BoardSnapshot {
  return withMailboxFixture({
    repos: options.repos ?? [{ name: 'demo', jobs: options.jobs ?? [baseJob()] }],
    agents: options.agents ?? [],
    notifications: options.notifications ?? [],
    unackedActionRequired: options.unackedActionRequired ?? 0,
    build: options.build ?? null,
    silas: options.silas ?? null,
    verify: options.verify ?? null,
    selfHeal: options.selfHeal ?? null,
    unackedNeedsOwner: options.unackedNeedsOwner ?? 0,
    wakes: options.wakes ?? { count: 0, lastAt: null },
    ownerPrs: options.ownerPrs,
    pipeline: options.pipeline,
    children: options.children,
    repoOverview: options.repoOverview,
    breakRoom: options.breakRoom,
    plans: options.plans,
  });
}

/** FOR GRU and COLD are collapsed/count-only by default (owner approval
 * j-1064): classification-focused tests reveal the section they assert
 * on, exactly as an operator would. */
function expandForGru(): void {
  document.querySelector<HTMLButtonElement>('.board-band--needs-you .board-band__more')?.click();
}

function expandCold(): void {
  document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more')?.click();
}

function mountBoardDom(): void {
  document.body.innerHTML = `
    <div id="command-health" hidden>
      <span id="command-health-summary"></span>
      <span id="command-health-parts"></span>
      <span id="board-wakes" hidden></span>
    </div>
    <div id="board-kpis" hidden></div>
    <nav id="board-nav" hidden></nav>
    <section id="board-owner" hidden></section>
    <div id="board-jobs"></div>
    <div id="board-agents"></div>
    <section id="board-repos" data-rail-panel="agents"></section><section id="board-break-room" data-rail-panel="agents"></section>
    <span id="rail-agents-count">0</span>
    <button id="notification-bell"><span id="notification-badge">0</span></button>
    <div id="notification-panel" hidden><div id="notification-list"></div></div>
  `;
}

describe('FOR YOU conflict rows', () => {
  beforeEach(mountBoardDom);

  it('names each card\'s link with its part and plan, so screen readers can tell them apart', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      plans: [{
        id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 3, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: 't',
        conflicts: [
          { key: 'conflict-r3', part: 'requirement-R3', label: 'R3', askedAt: '2026-12-15T10:00:00.000Z' },
          { key: 'conflict-r4', part: 'requirement-R4', label: 'R4', askedAt: '2026-12-15T10:01:00.000Z' },
        ],
      }],
    }));
    const links = [...document.querySelectorAll<HTMLAnchorElement>('#board-owner .board-owner__row--plan[data-reason="conflict"] a.board-owner__plan-open')];
    expect(links.map((link) => link.getAttribute('aria-label'))).toEqual([
      'Open the card: R4 on Pantry Pal',
      'Open the card: R3 on Pantry Pal',
    ]);
  });
});

describe('minion heist identity in the crew rail', () => {
  beforeEach(mountBoardDom);

  it('shows stable names and distinct suffixes for all states, without changing full-ID transcript selection', () => {
    const view = new BoardView(() => {});
    const jobs = [baseJob({ id: 'wake', title: 'Full wake alert contract', displayName: 'Wake Alerts' }), baseJob({ id: 'model', title: 'Model repair with full details' })];
    const agents = [
      agent('worker-1234dec9', { role: 'minion', label: null, jobId: 'wake', state: 'idle' }),
      agent('worker-5678dec9', { role: 'minion', label: null, jobId: 'wake', state: 'error' }),
      agent('worker-9999dec9', { role: 'minion', label: null, jobId: 'wake', state: 'disposed' }),
      agent('worker-00009b2b', { role: 'minion', label: null, jobId: 'model', state: 'streaming' }),
      agent('worker-7777cafe', { role: 'minion', label: null, jobId: 'wake', state: 'idle' }),
      agent('unlinked-1111', { role: 'minion', label: null, jobId: null }),
      agent('orphaned-1111', { role: 'minion', label: null, jobId: 'missing-job' }),
      agent('lead-1234', { role: 'perkins', label: 'blind:001', jobId: 'wake' }),
    ];
    const board = snapshot({ jobs, agents });
    view.render(board);
    // Seven live rows fold to four: show them all, then the disposed one.
    document.querySelector<HTMLButtonElement>('.board-agent-toggle[data-section="crew-all"]')?.click();
    document.querySelector<HTMLButtonElement>('.board-agent-toggle[data-section="disposed"]')?.click();
    const rows = [...document.querySelectorAll<HTMLButtonElement>('#board-agents .board-agent')];
    const byId = (id: string) => rows.find((row) => row.title.includes(id))!;
    for (const id of ['worker-1234dec9', 'worker-5678dec9', 'worker-9999dec9']) {
      const row = byId(id);
      expect(row.querySelector('.board-agent__name')?.textContent).toBe('wake alerts');
      expect(row.querySelector('.board-agent__sub')?.textContent).toContain('minion ·');
      expect(row.title).toContain('Full wake alert contract');
      expect(row.getAttribute('aria-label')).toContain(id);
    }
    const collisions = ['worker-1234dec9', 'worker-5678dec9', 'worker-9999dec9'];
    const originalSuffixes = collisions.map((id) => byId(id).querySelector('.board-agent__hash')?.textContent);
    expect(new Set(originalSuffixes).size).toBe(3);
    expect(originalSuffixes.every((suffix) => suffix?.length === 5)).toBe(true);
    expect(byId('worker-00009b2b').querySelector('.board-agent__name')?.textContent).toBe('model repair with full');
    // A non-colliding peer on the same heist keeps its normal four
    // characters; only the colliding trio extends.
    expect(byId('worker-7777cafe').querySelector('.board-agent__hash')?.textContent).toBe('cafe');
    expect(byId('unlinked-1111').querySelector('.board-agent__name')?.textContent).toBe('unassigned');
    expect(byId('orphaned-1111').querySelector('.board-agent__name')?.textContent).toBe('unassigned');
    expect(byId('unlinked-1111').querySelector('.board-agent__hash')?.textContent).not.toBe(byId('orphaned-1111').querySelector('.board-agent__hash')?.textContent);
    expect(byId('lead-1234').querySelector('.board-agent__name')?.textContent).toBe('blind:001');
    // G7: every row has an accessible name; minions keep the full-identity
    // shape, non-minions announce label · id — role · state.
    expect(byId('worker-1234dec9').getAttribute('aria-label')).toBe('wake alerts · worker-1234dec9 — Full wake alert contract — minion · idle');
    expect(byId('lead-1234').getAttribute('aria-label')).toBe('blind:001 · lead-1234 — perkins · idle');
    view.render({ ...board, agents: [...agents].reverse() });
    const reordered = [...document.querySelectorAll<HTMLButtonElement>('#board-agents .board-agent')];
    expect(collisions.map((id) => reordered.find((row) => row.title.includes(id))?.querySelector('.board-agent__hash')?.textContent)).toEqual(originalSuffixes);
    expect(document.querySelectorAll('.board-agent__hash')).toHaveLength(8);
  });

  it('ignores invisible-only graphemes before shortening, keeping readable letters and ZWJ emoji', () => {
    const view = new BoardView(() => {});
    const jobs = [
      baseJob({ id: 'wake', title: 'Full wake alert contract', displayName: '\u200b'.repeat(24) + 'wake alerts' }),
      baseJob({ id: 'emoji', title: 'Emoji heist', displayName: '🧑\u200d🚀 launch' }),
      baseJob({ id: 'blank', title: 'Legacy title survives', displayName: '\u200b\u200b' }),
    ];
    const agents = [
      agent('worker-1234dec9', { role: 'minion', label: null, jobId: 'wake' }),
      agent('worker-5678cafe', { role: 'minion', label: null, jobId: 'emoji' }),
      agent('worker-9999fade', { role: 'minion', label: null, jobId: 'blank' }),
    ];
    view.render(snapshot({ jobs, agents }));
    const rows = [...document.querySelectorAll<HTMLButtonElement>('#board-agents .board-agent')];
    const byId = (id: string) => rows.find((row) => row.title.includes(id))!;
    // The 24 leading zero-width spaces no longer consume the rail bound:
    // the readable letters survive with the suffix and the full identity.
    expect(byId('worker-1234dec9').querySelector('.board-agent__name')?.textContent).toBe('wake alerts');
    expect(byId('worker-1234dec9').querySelector('.board-agent__hash')?.textContent).toBe('dec9');
    expect(byId('worker-1234dec9').getAttribute('aria-label')).toContain('wake alerts · worker-1234dec9');
    expect(byId('worker-1234dec9').title).toContain('Full wake alert contract');
    // A ZWJ emoji cluster is one grapheme and survives the filter intact.
    expect(byId('worker-5678cafe').querySelector('.board-agent__name')?.textContent).toBe('🧑\u200d🚀 launch');
    // A name with nothing visible after filtering degrades to the neutral
    // label instead of an empty-looking card.
    expect(byId('worker-9999fade').querySelector('.board-agent__name')?.textContent).toBe('unassigned');
  });

  it('bounds a single over-long word at 24 graphemes (no word boundary exists to cut on)', () => {
    const view = new BoardView(() => {});
    const jobs = [baseJob({ id: 'long', title: 'Long single word', displayName: 'x'.repeat(32) })];
    const agents = [agent('worker-1234beef', { role: 'minion', label: null, jobId: 'long' })];
    view.render(snapshot({ jobs, agents }));
    const row = document.querySelector<HTMLElement>('#board-agents .board-agent');
    expect(row?.querySelector('.board-agent__name')?.textContent).toBe('x'.repeat(24));
    // Full title stays reachable in the tooltip.
    expect(row?.title).toContain('Long single word');
  });

  it('opens transcripts under the rail name while the full-ID file drives the selection', () => {
    const opened = vi.fn();
    const view = new BoardView(opened);
    const jobs = [baseJob({ id: 'wake', title: 'Full wake alert contract', displayName: 'Wake Alerts' })];
    const agents = [
      agent('worker-5678dec9', { role: 'minion', label: null, jobId: 'wake', state: 'error' }),
      agent('lead-1234', { role: 'perkins', label: 'blind:001', jobId: 'wake' }),
    ];
    view.render(snapshot({ jobs, agents }));
    const byId = (id: string) => [...document.querySelectorAll<HTMLButtonElement>('#board-agents .board-agent')].find((row) => row.title.includes(id))!;
    byId('worker-5678dec9').click();
    expect(opened).toHaveBeenCalledWith({ file: '/sessions/worker-5678dec9.jsonl', label: 'wake alerts · dec9' });
    byId('lead-1234').click();
    expect(opened).toHaveBeenLastCalledWith({ file: '/sessions/lead-1234.jsonl', label: 'blind:001' });
  });

  it('cuts suffixes on grapheme boundaries, never halving an astral character', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [], agents: [agent('a😀bcd', { role: 'minion', label: null, jobId: null })] }));
    expect(document.querySelector('.board-agent__hash')?.textContent).toBe('😀bcd');
    view.render(snapshot({ jobs: [], agents: [
      agent('x😀bcde', { role: 'minion', label: null, jobId: null }),
      agent('y😀bcde', { role: 'minion', label: null, jobId: null }),
    ] }));
    expect([...document.querySelectorAll('.board-agent__hash')].map((node) => node.textContent)).toEqual(['x😀bcde', 'y😀bcde']);
  });

  it('resolves large groups with tail buckets: lone tails keep four, collisions extend deterministically', () => {
    const jobs = new Map([['swarm', baseJob({ id: 'swarm', title: 'Swarm review' })]]);
    const bulk = Array.from({ length: 1500 }, (_, index) =>
      agent(`bulk-${String(index).padStart(8, '0')}`, { role: 'minion', label: null, jobId: 'swarm' }));
    const collisions = [
      agent('worker-1234dec9', { role: 'minion', label: null, jobId: 'swarm' }),
      agent('worker-5678dec9', { role: 'minion', label: null, jobId: 'swarm' }),
      agent('worker-9999dec9', { role: 'minion', label: null, jobId: 'swarm' }),
      agent('worker-12dec9', { role: 'minion', label: null, jobId: 'swarm' }),
      agent('worker-22dec9', { role: 'minion', label: null, jobId: 'swarm' }),
      agent('ab', { role: 'minion', label: null, jobId: 'swarm' }),
    ];
    const agents = [...bulk, ...collisions];
    const suffixes = minionSuffixes(agents, jobs);
    // Lone tails never scan peers and keep the normal four characters.
    expect(suffixes.get('bulk-00000000')).toBe('0000');
    expect(suffixes.get('bulk-00001499')).toBe('1499');
    // A shared four-tail extends only as far as the collision requires.
    expect(suffixes.get('worker-1234dec9')).toBe('4dec9');
    expect(suffixes.get('worker-5678dec9')).toBe('8dec9');
    expect(suffixes.get('worker-9999dec9')).toBe('9dec9');
    expect(suffixes.get('worker-12dec9')).toBe('12dec9');
    expect(suffixes.get('worker-22dec9')).toBe('22dec9');
    // Shorter than four graphemes: the whole id, never a padded tail.
    expect(suffixes.get('ab')).toBe('ab');
    // Row order never changes an answer.
    const reversed = minionSuffixes([...agents].reverse(), jobs);
    for (const item of agents) expect(reversed.get(item.id)).toBe(suffixes.get(item.id));
  });

  it('renders exactly the suffixes the rail authority computes and fails loud on a miss', () => {
    const view = new BoardView(() => {});
    const jobs = [baseJob({ id: 'wake', title: 'Full wake alert contract', displayName: 'Wake Alerts' })];
    const agents = [
      agent('worker-1234dec9', { role: 'minion', label: null, jobId: 'wake' }),
      agent('worker-5678dec9', { role: 'minion', label: null, jobId: 'wake' }),
      agent('worker-9999dec9', { role: 'minion', label: null, jobId: 'wake' }),
      agent('unlinked-1111', { role: 'minion', label: null, jobId: null }),
    ];
    view.render(snapshot({ jobs, agents }));
    const expected = minionSuffixes(agents, new Map(jobs.map((job) => [job.id, job])));
    for (const item of agents) {
      const row = [...document.querySelectorAll<HTMLButtonElement>('#board-agents .board-agent')].find((entry) => entry.title.includes(item.id))!;
      expect(row.querySelector('.board-agent__hash')?.textContent).toBe(expected.get(item.id));
    }
    expect(railSuffix(expected, 'unlinked-1111')).toBe('1111');
    expect(() => railSuffix(new Map(), 'ghost')).toThrow(RailIdentityError);
    expect(() => railSuffix(new Map(), 'ghost')).toThrow('crew rail suffix missing for agent ghost');
  });

  it('keeps rendering with a code-point fallback when Intl.Segmenter is absent', () => {
    const real = Intl.Segmenter;
    const define = (value: typeof Intl.Segmenter | undefined) =>
      Object.defineProperty(Intl, 'Segmenter', { value, writable: true, configurable: true });
    try {
      define(undefined);
      const split = makeGraphemeSplitter();
      expect(split('a😀b')).toEqual(['a', '😀', 'b']);
    } finally {
      define(real);
    }
    expect(makeGraphemeSplitter()('a😀b')).toEqual(['a', '😀', 'b']);
  });

  it('visibleWord: drops invisible graphemes under a real segmenter but keeps a ZWJ cluster intact on the code-point fallback (2026-10-05 edge review)', () => {
    // Real segmenter: a zero-width space inside a word is dropped.
    expect(visibleWord(`x\u200by`, true)).toBe('xy');
    expect(visibleWord('\u200b\u200b', true)).toBe('');
    // Code-point fallback (no Intl.Segmenter): the word is returned
    // VERBATIM — code points cannot tell the ZWJ joiner of a family emoji
    // from a stray invisible, and stripping it would change the label.
    const family = '👩\u200d👩\u200d👧';
    expect(visibleWord(family, false)).toBe(family);
  });

  it('escapes and bounds special and grapheme-rich names, retaining full title and id for keyboard users', () => {
    const view = new BoardView(() => {});
    const title = '<img src=x onerror=alert(1)> 🧑‍🚀'.repeat(5);
    view.render(snapshot({ jobs: [baseJob({ id: 'unicode', title, displayName: '🧑‍🚀 Café <script> Hello extra words beyond the limit' })], agents: [agent('full-worker-id-fff1', { role: 'minion', jobId: 'unicode', label: null })] }));
    const row = document.querySelector<HTMLButtonElement>('#board-agents .board-agent')!;
    expect(row.querySelector('script')).toBeNull();
    expect(row.querySelector('.board-agent__name')?.textContent).toContain('🧑‍🚀 café <script>');
    expect(row.title).toContain(title);
    expect(row.getAttribute('aria-label')).toContain('full-worker-id-fff1');
    expect(row.querySelector('.board-agent__hash')?.textContent).toBe('fff1');
  });
});

describe('board view resolved-notification rendering', () => {
  beforeEach(mountBoardDom);

  it('removes ack/badge/toast behavior for resolved rows while retaining active controls', () => {
    const toast = vi.fn();
    const view = new BoardView(() => {});
    view.setToastHandler(toast);
    const first = notification('first', { routing: 'fyi' });
    view.render(snapshot({ notifications: [first] }));
    expect(document.querySelectorAll('.board-notification__ack')).toHaveLength(1); // Mark seen on a feed row

    const resolved = { ...first, resolvedAt: '2026-01-01T00:01:00.000Z', resolvedBy: 'runtime' };
    view.render(snapshot({ notifications: [resolved] }));
    expect(document.querySelector('.board-notification__state')?.textContent).toBe('resolved');
    expect(document.querySelectorAll('.board-notification__ack')).toHaveLength(0);
    expect(document.querySelector<HTMLElement>('#notification-bell')?.dataset.unread).toBe('0');
    expect(document.querySelector<HTMLElement>('#notification-badge')?.textContent).toBe('0');
    expect(toast).not.toHaveBeenCalled();

    view.render(
      snapshot({
        notifications: [
          resolved,
          notification('arrived-resolved', { resolvedAt: '2026-01-01T00:02:00.000Z', resolvedBy: 'runtime' }),
          notification('active', { routing: 'needs-owner' }),
        ],
      }),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ id: 'active' }));
    // Owner rows and resolved rows carry no generic Ack.
    expect(document.querySelectorAll('.board-notification__ack')).toHaveLength(0);
  });

  it('an informational owner notice stays in the bell with no Ack; machine rows have no manual Ack; feed rows can be marked seen', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        notifications: [
          notification('owner-stop', { routing: 'needs-owner', kind: 'port-squat', severity: 'info' }),
          notification('machine'),
          notification('feed', { routing: 'fyi' }),
        ],
      }),
    );
    expect(document.querySelector<HTMLElement>('#notification-badge')?.textContent).toBe('1');
    const sections = [...document.querySelectorAll<HTMLElement>('.board-notification-section')];
    expect(sections[0]?.querySelector('.board-notification__title')?.textContent).toContain('owner-stop');
    // Owner notices carry their structured guidance (why / do-nothing / step)
    // and NO generic Ack (#570).
    const guidance = sections[0]?.querySelector('.board-notification__guidance')?.textContent ?? '';
    expect(guidance).toContain('Why you’re seeing this: Another program is using the port');
    // Rendered bare (#570): the stored line already opens with the phrase,
    // so the full sentence appears once.
    expect(guidance).toContain('If you do nothing, the app stays unable to use its port and this notice stays until the port is free.');
    expect(guidance).not.toContain('If you do nothing: If you do nothing');
    expect(guidance).toContain('What to do: Stop the program named in Details');
    expect(sections[0]?.querySelector('.board-notification__ack')).toBeNull();
    expect(sections[1]?.querySelector('.board-notification__ack')).toBeNull();
    // The feed row's explicit receipt control remains.
    expect(sections[2]?.querySelector('.board-notification__ack')?.textContent).toBe('Mark seen');
  });

  it('places pre-disposition acknowledged machine rows in FEED, not an unresolvable NEEDS GRU queue', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [notification('legacy-machine', { ackedAt: '2026-01-01T00:01:00.000Z' })] }));
    const sections = [...document.querySelectorAll<HTMLElement>('.board-notification-section')];
    expect(sections[1]?.textContent).toContain('live machine queue is clear');
    expect(sections[1]?.textContent).not.toContain('Notice legacy-machine');
    expect(sections[2]?.textContent).toContain('Notice legacy-machine');
    expect(sections[2]?.querySelector('.board-notification__ack')).toBeNull();
  });

  it('g9: an empty notification feed renders the healthy FOR YOU / NEEDS GRU clear bands, never a bare skip', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [] }));
    const panel = document.getElementById('notification-list')!;
    expect(panel.textContent).not.toContain('nothing needs attention');
    const heads = [...panel.querySelectorAll('.board-notification-section__head')].map((head) => head.textContent);
    expect(heads).toEqual(['FOR YOU', 'NEEDS GRU']);
    const sections = [...panel.querySelectorAll('.board-notification-section')];
    expect(sections[0]?.textContent).toContain('nothing needs you');
    expect(sections[1]?.textContent).toContain('live machine queue is clear');
  });

  it('routing split: machine rows never ring the bell or toast; needs-owner rows do', () => {
    const toast = vi.fn();
    const view = new BoardView(() => {});
    view.setToastHandler(toast);
    view.render(snapshot({ notifications: [] })); // first snapshot suppresses history only
    view.render(snapshot({ notifications: [notification('machine'), notification('info', { routing: 'fyi' })] }));
    expect(toast).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>('#notification-badge')?.textContent).toBe('0');
    expect(document.querySelector('.board-notification-section__head')?.textContent).toContain('FOR YOU');
    const sections = [...document.querySelectorAll('.board-notification-section__head')].map(
      (head) => head.textContent,
    );
    expect(sections).toEqual(['FOR YOU', 'NEEDS GRU', 'FEED']);

    view.render(
      snapshot({
        notifications: [
          notification('machine'),
          notification('info', { routing: 'fyi' }),
          notification('owner', { routing: 'needs-owner' }),
        ],
      }),
    );
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ id: 'owner' }));
    const forYou = document.querySelector('.board-notification-section');
    expect(forYou?.querySelector('.board-notification__title')?.textContent).toContain('Notice owner');
    const needsGru = document.querySelectorAll('.board-notification-section')[1];
    expect(needsGru?.querySelector('.board-notification__title')?.textContent).toContain('Notice machine');
  });
});

describe('board — cockpit health pill and KPI cards (cockpit rework)', () => {
  beforeEach(mountBoardDom);

  it('discloses the health pill and the cards on the first snapshot, in the approved card order', () => {
    const view = new BoardView(() => {});
    expect(document.getElementById('command-health')?.hidden).toBe(true);
    expect(document.getElementById('board-kpis')?.hidden).toBe(true);
    view.render(snapshot({ children: { active: 1, queued: 2, finished: 3, lifetimeCreations: 4 } }));
    expect(document.getElementById('command-health')?.hidden).toBe(false);
    expect(document.getElementById('board-kpis')?.hidden).toBe(false);
    const cards = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')];
    // No raids block from this server: five cards, never a raids card of zeros
    // — and the grid knows it holds five, so it never leaves a sixth hole.
    expect(cards.map((card) => card.dataset.card)).toEqual(['heists', 'megaminions', 'crew', 'prs', 'reviews']);
    expect(document.querySelector<HTMLElement>('.cockpit-kpis__grid')?.dataset.count).toBe('5');
    expect(cards.map((card) => card.querySelector('.cockpit-card__label')?.textContent)).toEqual(['HEISTS', 'MEGAMINIONS', 'CREW', 'PRS', 'REVIEWS']);
    // Each card names itself through its tone class (a rename must not drop it).
    expect(cards.map((card) => card.classList.contains(`cockpit-card--${card.dataset.card}`))).toEqual([true, true, true, true, true]);
    // #401: the cards add no headings or region landmarks ahead of FOR YOU —
    // each is a labelled role=group container named by its visible label.
    expect(cards.map((card) => card.getAttribute('role'))).toEqual(['group', 'group', 'group', 'group', 'group']);
    expect(cards.map((card) => card.getAttribute('aria-label'))).toEqual(['HEISTS', 'MEGAMINIONS', 'CREW', 'PRS', 'REVIEWS']);
    const mount = document.getElementById('board-kpis')!;
    expect(mount.querySelectorAll('h1, h2, h3, h4, h5, h6, section, [role="region"], [role="heading"]')).toHaveLength(0);
  });

  it('renders Nefario after raids and tells the grid it holds seven cards', () => {
    const view = new BoardView(() => {});
    const vector = { enabled: false as const, raidMode: 'proposed' as const, maxRaidsPerDay: 2 };
    const briefingReview = { armed: 1, round: 2, tier: 'high' as const, verdictsToday: 1, caught: 3, refusalsToday: 0, stage: 'advisory' as const };
    view.render({ ...snapshot(), vector, briefingReview });
    const cards = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')];
    expect(cards.map((card) => card.dataset.card)).toEqual(['heists', 'megaminions', 'crew', 'prs', 'reviews', 'raids', 'nefario']);
    // data-count='7' is the CSS hook that keeps one row on a wide board.
    expect(document.querySelector<HTMLElement>('.cockpit-kpis__grid')?.dataset.count).toBe('7');
    const nefario = document.querySelector<HTMLElement>('.cockpit-card--nefario')!;
    expect(nefario.classList.contains('cockpit-card--off')).toBe(false);
    expect(nefario.getAttribute('aria-label')).toBe('NEFARIO');
    expect(nefario.querySelector('.cockpit-card__aside')?.textContent).toBe('round 2 · high · advisory');
    expect(nefario.querySelector('.cockpit-card__big')?.textContent).toBe('1');
    expect(nefario.querySelector('.cockpit-card__big')?.getAttribute('data-kpi')).toBe('briefingReview.armed');
    expect(nefario.querySelector('[data-kpi="briefingReview.caught"]')?.textContent).toBe('3');
    // An older server sends no block: six cards, still one row's worth.
    view.render({ ...snapshot(), vector });
    expect(document.querySelector<HTMLElement>('.cockpit-kpis__grid')?.dataset.count).toBe('6');
    expect(document.querySelector('.cockpit-card--nefario')).toBeNull();
  });

  it('puts a check that needs a look first, in alert ink with its flag, and says how many', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        build: {
          buildRev: 'a'.repeat(40),
          buildCommittedAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
          originMainRev: 'b'.repeat(40),
          originMainCommittedAt: new Date().toISOString(),
          commitsBehind: 43,
          latestTag: null,
          buildTag: null,
          updateAvailable: null,
          checkedAt: new Date().toISOString(),
          checkError: null,
        },
        verify: { lockInUse: true, activeRuns: 1, queuedRuns: 2, workerBudget: 8, workersPerRun: 4 },
      }),
    );
    const pill = document.getElementById('command-health')!;
    expect(pill.dataset.state).toBe('attention');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('2 need a look');
    const parts = [...pill.querySelectorAll<HTMLElement>('.command-health__part')];
    expect(parts.map((part) => part.dataset.check)).toEqual(['deploy', 'verify']);
    // Each problem is marked, so a phone keeps it while the calm checks fold.
    expect(parts.map((part) => part.dataset.problem)).toEqual(['true', 'true']);
    const [deploy, verify] = parts;
    expect(deploy?.classList.contains('command-health__part--alert')).toBe(true);
    expect(deploy?.firstChild?.textContent).toBe('deploy 43 behind');
    // Its number sits in a reserved two-digit slot (#714).
    expect([...(deploy?.querySelectorAll('.command-health__reading .num') ?? [])].map((slot) => slot.textContent)).toEqual(['43']);
    expect(deploy?.querySelector('.command-health__flag')?.textContent).toBe('RESTART PENDING');
    expect(deploy?.title).toContain('rebuild + restart');
    expect(verify?.classList.contains('command-health__part--warn')).toBe(true);
    expect(verify?.firstChild?.textContent).toBe('verify lock held');
    expect(verify?.querySelector('.command-health__flag')?.textContent).toBe('2 QUEUED');
  });

  it('the deploy reading\'s Update button runs gru update in the background: no wait, follows it, reloads when the new build is up', async () => {
    vi.useFakeTimers();
    try {
      const requests: { method: string; path: string; body: unknown; auth: string | null }[] = [];
      const record = (rollId: string, phase: string) => ({ schemaVersion: 1, rollId, phase, toSha: 'b'.repeat(40), error: null });
      // What GET /api/roll answers, one per read: the record from before the
      // press, then the update's own record through the restart.
      const reads: (object | 'down')[] = [record('roll-old', 'done'), record('roll-new', 'swap'), 'down', record('roll-new', 'done')];
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        const headers = new Headers(init?.headers);
        requests.push({ method, path: String(input), body: init?.body === undefined ? null : JSON.parse(String(init.body)), auth: headers.get('authorization') });
        if (method === 'POST') return json(202, { status: 'accepted', roll: record('roll-new', 'preflight') });
        const next = reads.shift() ?? record('roll-new', 'done');
        if (next === 'down') throw new TypeError('Failed to fetch');
        return json(200, { roll: next });
      }) as typeof fetch;
      const client = new BoardClient({ token: 'board-token', host: 'gc.test', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} });
      const view = new BoardView(() => {});
      const reloads: string[] = [];
      view.setReloadHandler(() => reloads.push('reload'));
      const behind = snapshot({
        build: {
          buildRev: 'a'.repeat(40),
          buildCommittedAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
          originMainRev: 'b'.repeat(40),
          originMainCommittedAt: new Date().toISOString(),
          commitsBehind: 2,
          latestTag: null,
          buildTag: null,
          updateAvailable: null,
          checkedAt: new Date().toISOString(),
          checkError: null,
        },
      });
      view.render(behind);
      const slot = () => document.querySelector<HTMLElement>('#command-health .command-health__update-slot')!;
      // No client, no button: the press would have nowhere to go, and the
      // empty slot takes no room.
      expect(slot().querySelector('.command-health__update')).toBeNull();
      expect(slot().hidden).toBe(true);
      // Bound, but the snapshot on screen is last-known until the client's
      // own arrives: a last-known board authorizes no action.
      view.bindClient(client);
      expect(slot().querySelector('.command-health__update')).toBeNull();
      view.render(behind);
      const button = slot().querySelector<HTMLButtonElement>('.command-health__update')!;
      expect(button.textContent).toBe('↻Update Now');
      // Its own slot right after the summary, never inside the readings: a
      // laptop-width pill cuts the readings off, and the button with them.
      expect(button.closest('#command-health-parts')).toBeNull();
      expect(slot().nextElementSibling?.id).toBe('command-health-parts');
      // The accessible name starts with the visible label (voice control).
      expect(button.getAttribute('aria-label')?.startsWith('Update Now:')).toBe(true);
      // A real button (pp-btn: filled, shadowed), not one of the pills beside it.
      expect(button.classList.contains('pp-btn')).toBe(true);
      expect(button.classList.contains('pp-chip')).toBe(false);
      expect(button.querySelector('.command-health__update-icon')?.getAttribute('aria-hidden')).toBe('true');
      expect(button.getAttribute('aria-label')).toContain('as gru update does');

      button.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(requests.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /api/roll', 'POST /api/roll']);
      expect(requests[1]).toMatchObject({ body: { mode: 'update', now: true, requested_by: 'board' }, auth: 'Bearer board-token' });
      const status = () => slot().querySelector('.command-health__update-status')?.textContent;
      expect(status()).toBe('updating: pulling and building…');
      expect(slot().querySelector('.command-health__update')).toBeNull();

      await vi.advanceTimersByTimeAsync(2_000);
      expect(status()).toBe('restarting…');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(status()).toBe('restarting — waiting for the service…');
      // The restart drops the board's socket: the progress stays on the
      // last-known board, and no button comes back meanwhile.
      view.markSnapshotStale();
      expect(status()).toBe('restarting — waiting for the service…');
      expect(slot().querySelector('.command-health__update')).toBeNull();
      expect(reloads).toEqual([]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(status()).toBe('updated — reloading…');
      expect(reloads).toEqual(['reload']);
      // Done: nothing polls after the reload.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(requests).toHaveLength(5);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('the Update button shows the refusal and offers itself again; an update already running is followed; no answer starts nothing', async () => {
    vi.useFakeTimers();
    try {
      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      let post: () => Response = () => json(503, { error: 'not_configured', detail: 'no pairing token configured' });
      let getDown = false;
      const posts: string[] = [];
      const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === 'POST') {
          posts.push('POST');
          return post();
        }
        if (getDown) throw new TypeError('Failed to fetch');
        return json(200, { roll: null });
      }) as typeof fetch;
      const client = new BoardClient({ token: 'board-token', host: 'gc.test', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} });
      const view = new BoardView(() => {});
      view.setReloadHandler(() => {});
      const release = snapshot({
        build: {
          buildRev: 'a'.repeat(40),
          buildCommittedAt: null,
          originMainRev: 'b'.repeat(40),
          originMainCommittedAt: null,
          commitsBehind: 0,
          latestTag: 'v1.0.3',
          buildTag: 'v1.0.2',
          updateAvailable: true,
          checkedAt: new Date().toISOString(),
          checkError: null,
        },
      });
      view.bindClient(client);
      view.render(release);
      const slot = () => document.querySelector<HTMLElement>('#command-health .command-health__update-slot')!;
      const status = () => slot().querySelector('.command-health__update-status')?.textContent;

      slot().querySelector<HTMLButtonElement>('.command-health__update')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(status()).toBe('update failed: no pairing token configured');
      expect(slot().querySelector('.command-health__update-status--alert')).not.toBeNull();
      expect(slot().querySelector('.command-health__update')).not.toBeNull();

      // A terminal gru update is already running: the page follows it.
      post = () => json(409, { error: 'roll_in_progress', roll: { schemaVersion: 1, rollId: 'roll-cli', phase: 'drain', toSha: null, error: null } });
      slot().querySelector<HTMLButtonElement>('.command-health__update')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(status()).toBe('restarting…');
      expect(slot().querySelector('.command-health__update')).toBeNull();

      // A re-pair drops the follow (it may be another service), so the
      // button comes back; with the service unreachable, nothing is posted.
      view.bindClient(client);
      view.render(release);
      getDown = true;
      const before = posts.length;
      slot().querySelector<HTMLButtonElement>('.command-health__update')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(status()).toBe('update failed: the service did not answer, so no update was started');
      expect(posts).toHaveLength(before);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('renders an available release as the deploy alert with its tag and flag', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        build: {
          buildRev: 'a'.repeat(40),
          buildCommittedAt: new Date(Date.now() - 6 * 3_600_000).toISOString(),
          originMainRev: 'b'.repeat(40),
          originMainCommittedAt: new Date().toISOString(),
          commitsBehind: 43,
          latestTag: 'v1.0.2',
          buildTag: 'v1.0.1',
          updateAvailable: true,
          checkedAt: new Date().toISOString(),
          checkError: null,
        },
      }),
    );
    const pill = document.getElementById('command-health')!;
    expect(pill.dataset.state).toBe('attention');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('1 needs a look');
    const deploy = pill.querySelector<HTMLElement>('.command-health__part[data-check="deploy"]')!;
    expect(deploy.firstChild?.textContent).toBe('deploy v1.0.2');
    expect(deploy.querySelector('.command-health__flag')?.textContent).toBe('UPDATE AVAILABLE');
    expect(deploy.classList.contains('command-health__part--alert')).toBe(true);
  });

  it('never reads an unwired board as healthy: n/a checks stay out of the text and in the title', () => {
    const view = new BoardView(() => {});
    view.render(snapshot());
    const pill = document.getElementById('command-health')!;
    expect(pill.dataset.state).toBe('unwired');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('Checks not wired');
    expect(pill.querySelectorAll('.command-health__part')).toHaveLength(0);
    for (const check of ['deploy', 'silas', 'verify', 'cure']) expect(pill.title).toContain(`${check}: n/a`);
    // A wired check with only a neutral fact (Silas, no wakes yet) is quiet,
    // not healthy: nothing has read ok yet.
    const noWakes: SilasView = {
      lastWakeAt: null, lastTickAt: null, lastReconcileAt: null, lastReconcileFailedAt: null, reconcileFailedNewer: false,
      lastUsefulActionAt: null, nextAction: null, openTurnSince: null, reconciliationsToday: 0, checkedAt: '2026-01-01T00:00:00.000Z',
    };
    view.render(snapshot({ silas: noWakes }));
    expect(pill.dataset.state).toBe('quiet');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('No problems reported');
    // A wired check that reads ok turns the summary to All healthy.
    view.render(snapshot({ verify: { lockInUse: false, activeRuns: 0, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 } }));
    expect(pill.dataset.state).toBe('healthy');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('All healthy');
    expect([...pill.querySelectorAll<HTMLElement>('.command-health__part')].map((part) => [part.textContent, part.dataset.problem])).toEqual([['verify lock free', 'false']]);
  });

  it('the health pill folds its calm readings behind "details", keeps problems in view, and remembers the choice', () => {
    localStorage.removeItem('gru-command.health-details');
    const view = new BoardView(() => {});
    const calmVerify = { lockInUse: false, activeRuns: 0, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 };
    const busyVerify = { lockInUse: true, activeRuns: 1, queuedRuns: 2, workerBudget: 8, workersPerRun: 4 };
    view.render(snapshot({ verify: calmVerify }));
    const pill = document.getElementById('command-health')!;
    const toggle = pill.querySelector<HTMLButtonElement>('.command-health__more')!;
    // Healthy: one line, with the calm reading one click away.
    expect(pill.dataset.details).toBe('closed');
    expect(toggle.hidden).toBe(false);
    expect(toggle.textContent).toBe('details');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.getAttribute('aria-controls')).toBe('command-health-parts');
    // The accessible name starts with the visible text.
    expect(toggle.getAttribute('aria-label')).toBe('details: show 1 system health reading that needs no look');
    // The reading itself is still rendered (the stylesheet folds it).
    expect(pill.querySelector('.command-health__part[data-check="verify"]')?.getAttribute('data-problem')).toBe('false');
    // The control sits right after the summary and is created once.
    expect(document.getElementById('command-health-summary')?.nextElementSibling).toBe(toggle);
    toggle.click();
    expect(pill.dataset.details).toBe('open');
    expect(toggle.textContent).toBe('hide details');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(toggle.getAttribute('aria-label')?.startsWith('hide details')).toBe(true);
    expect(localStorage.getItem('gru-command.health-details')).toBe('open');
    // A snapshot push keeps the choice and the same control.
    view.render(snapshot({ verify: calmVerify }));
    expect(pill.dataset.details).toBe('open');
    expect(pill.querySelectorAll('.command-health__more')).toHaveLength(1);
    // Only problems: nothing calm to fold, so the control steps aside and
    // the problem is marked to stay in view.
    view.render(snapshot({ verify: busyVerify }));
    expect(toggle.hidden).toBe(true);
    expect(pill.querySelector('.command-health__part[data-check="verify"]')?.getAttribute('data-problem')).toBe('true');
    // A fresh board on the same browser opens the way the operator left it.
    mountBoardDom();
    const again = new BoardView(() => {});
    again.render(snapshot({ verify: calmVerify }));
    expect(document.getElementById('command-health')!.dataset.details).toBe('open');
    document.getElementById('command-health')!.querySelector<HTMLButtonElement>('.command-health__more')!.click();
    expect(localStorage.getItem('gru-command.health-details')).toBe('closed');
    localStorage.removeItem('gru-command.health-details');
  });

  it('renders every KPI as a data-kpi number matching boardKpis, each beside its visible label', () => {
    const jobs = [
      baseJob({ id: 'w1', status: 'working' }),
      baseJob({ id: 'w2', status: 'working' }),
      baseJob({ id: 'r1', status: 'in-review' }),
      baseJob({ id: 'm1', status: 'merged', prUrl: 'https://x/1', prState: 'merged' }),
      baseJob({ id: 'p1', status: 'parked' }),
      baseJob({ id: 'i1', status: 'in-review', prUrl: 'https://x/2', prState: 'conflicting' }),
    ];
    const agents = [
      agent('minion-live', { role: 'minion', state: 'streaming', lastActivity: new Date(Date.now() - 30_000).toISOString() }),
      agent('minion-idle', { role: 'minion', state: 'idle' }),
      agent('minion-dead', { role: 'minion', state: 'disposed' }),
      agent('lens', { role: 'perkins', state: 'streaming', lastActivity: new Date(Date.now() - 600_000).toISOString() }),
    ];
    const snapshotValue = snapshot({ jobs, agents });
    const kpis = boardKpis(snapshotValue, new Date(), collectJobs(snapshotValue));
    const view = new BoardView(() => {});
    view.render(snapshotValue);

    const values = new Map(
      [...document.querySelectorAll<HTMLElement>('#board-kpis [data-kpi]')].map((node) => [node.dataset.kpi ?? '', Number(node.textContent)]),
    );
    expect(values.get('jobs.total')).toBe(kpis.jobs.total);
    expect(values.get('jobs.working')).toBe(kpis.jobs.working);
    expect(values.get('jobs.inReview')).toBe(kpis.jobs.inReview);
    expect(values.get('jobs.merged')).toBe(kpis.jobs.merged);
    expect(values.get('jobs.done')).toBe(kpis.jobs.done);
    expect(values.get('jobs.parked')).toBe(kpis.jobs.parked);
    expect(values.get('jobs.binned')).toBe(kpis.jobs.binned);
    expect(values.get('prs.open')).toBe(kpis.prs.open);
    expect(values.get('prs.conflicting')).toBe(kpis.prs.conflicting);
    expect(values.get('prs.mergedToday')).toBe(kpis.prs.mergedToday);
    expect(values.get('lanes.liveMinions')).toBe(kpis.lanes.liveMinions);
    expect(values.get('lanes.midTurn')).toBe(kpis.lanes.midTurn);
    expect(values.get('lanes.disposed')).toBe(kpis.lanes.disposed);
    // The numbers themselves (not a vacuous mirror).
    expect(values.get('jobs.total')).toBe(6);
    expect(values.get('jobs.working')).toBe(2);
    expect(values.get('prs.conflicting')).toBe(1);
    expect(values.get('lanes.liveMinions')).toBe(2);
    expect(values.get('lanes.disposed')).toBe(1);
    // A conflict is the loudest PR state: its fact carries the alert ink.
    const conflicting = document.querySelector<HTMLElement>('[data-kpi="prs.conflicting"]')?.closest('.cockpit-fact');
    expect(conflicting?.classList.contains('cockpit-fact--alert')).toBe(true);
    // A zero steps back; a real count keeps full ink.
    expect(document.querySelector<HTMLElement>('[data-kpi="jobs.done"]')?.closest('.cockpit-fact')?.classList.contains('cockpit-fact--zero')).toBe(true);
    expect(document.querySelector<HTMLElement>('[data-kpi="jobs.working"]')?.closest('.cockpit-fact')?.classList.contains('cockpit-fact--zero')).toBe(false);
    // A card whose own headline is zero steps back, unless it carries an
    // alert; a card with a count keeps full strength (owner pick 2026-11-20).
    // The zero lines stay rendered in their places: nothing moves when a
    // count leaves zero.
    for (const card of document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')) {
      const headline = card.querySelector('.cockpit-card__big')?.textContent;
      const off = card.classList.contains('cockpit-card--off');
      const alert = card.querySelector('.cockpit-fact--alert') !== null;
      expect(card.classList.contains('cockpit-card--quiet'), `${card.dataset.card} (headline ${headline})`).toBe(
        headline === '0' && !off && !alert,
      );
    }
    expect(document.querySelector<HTMLElement>('.cockpit-card--heists')?.classList.contains('cockpit-card--quiet')).toBe(false);
    expect(document.querySelectorAll('#board-kpis .cockpit-fact--zero').length).toBeGreaterThan(0);

    // v6.1 ruling 5 survives the re-face: every rendered number carries its
    // visible label — adjacency in the DOM, not a tooltip promise.
    const facts = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-fact:not(.cockpit-fact--note)')];
    expect(facts.length).toBeGreaterThan(0);
    for (const fact of facts) {
      const num = fact.querySelector<HTMLElement>('[data-kpi]');
      expect(num, `${fact.textContent} number`).not.toBeNull();
      expect(num?.nextElementSibling?.textContent, `${num?.dataset.kpi} label text`).toBeTruthy();
      expect(num?.title, `${num?.dataset.kpi} title`).toBeTruthy();
    }
    for (const big of document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card__big')) {
      expect(big.nextElementSibling?.textContent, `${big.dataset.kpi} unit`).toBeTruthy();
    }
    // The HEISTS stage bar draws only the stages that hold heists.
    const bar = document.querySelector<HTMLElement>('.cockpit-card--heists .cockpit-flow');
    expect(bar?.getAttribute('aria-label')).toBe('2 working, 2 in review, 1 merged, 0 done');
    expect([...(bar?.children ?? [])].map((segment) => (segment as HTMLElement).style.flexGrow)).toEqual(['2', '2', '1']);
  });

  it('shows no Jev chip in the pill; the needs-Gru count renders once, on the attention card', () => {
    const view = new BoardView(() => {});
    // Jev is removed; for one release the server still sends the fixed "off"
    // field for board tabs opened before the update. The board ignores it.
    const oldField = { enabled: false, status: 'disabled', reason: 'disabled', model: '~typesafe/jev-latest', endpoint: 'https://openrouter.ai/api/alpha/decisions', credentialPresent: false, credentialSource: 'none', checkedAt: null, incarnation: 'jev-removed', generation: 0 };
    view.render({ ...snapshot({ unackedActionRequired: 2 }), decisions: oldField } as BoardSnapshot);
    const pill = document.getElementById('command-health')!;
    expect(pill.hidden).toBe(false);
    expect(pill.textContent).not.toContain('Jev');
    expect(pill.querySelector('#board-decisions, .board-decisions')).toBeNull();
    // The live NEEDS GRU queue renders exactly once — the attention card's
    // Gru line — and the old hidden tracker chip is gone (#400).
    expect(document.getElementById('board-unacked')).toBeNull();
    const lines = [...document.querySelectorAll<HTMLElement>('.board-owner__gru')];
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toBe('Gru is handling 2 live alerts');
    // Gru's queue is Gru's work: a muted sub-line, never the owner's alert ink.
    expect(lines[0]?.className).toBe('lbl board-band__clear-hint board-owner__gru');
    // The count is the LIVE machine queue: the line's title says so (A4).
    expect(lines[0]?.title).toContain('2 live machine-attention notifications awaiting a Gru disposition');
    expect(lines[0]?.title).toContain('closed receipts stay in the record');
    view.render(snapshot());
    expect(document.querySelector('.board-owner__gru')?.textContent).toBe('nothing needs Gru either · the crew is on it');
    // A last-known board says so rather than claiming calm.
    view.markUnavailable('board socket lost');
    expect(document.querySelector('.board-owner__gru')?.textContent).toBe('last-known · nothing needs Gru either · the crew is on it');
  });

  it('a re-pair starts the new board socket as not lost', () => {
    const view = new BoardView(() => {});
    const verify = { lockInUse: false, activeRuns: 0, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 };
    view.render(snapshot({ verify }));
    view.setSocketState('offline');
    expect(document.getElementById('command-health-summary')?.textContent).toBe('last-known · All healthy');
    // The old client stopped; a new one binds and serves a fresh snapshot
    // before its own socket opens: a fresh board, not the old outage.
    view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn() } as unknown as import('../lib/board-client.js').BoardClient);
    view.render(snapshot({ verify }));
    expect(document.getElementById('command-health-summary')?.textContent).toBe('All healthy');
  });

  it('a lost board socket stays last-known through an HTTP catch-up, until the socket reopens', () => {
    const view = new BoardView(() => {});
    const verify = { lockInUse: false, activeRuns: 0, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 };
    const calm = { ...snapshot({ verify }), mailbox: { items: [], counts: { threads: 0, incidents: 0, notifications: 0, needsGru: 0 } } };
    view.setSocketState('open');
    view.render(calm);
    const summary = () => document.getElementById('command-health-summary')?.textContent;
    const forGru = () => document.querySelector('#board-section-for-gru .board-folded__reason')?.textContent;
    expect(summary()).toBe('All healthy');
    view.setSocketState('reconnecting');
    view.markSnapshotStale();
    expect(summary()).toBe('last-known · All healthy');
    // The reconnect timer fetches over HTTP before the socket reopens: the
    // fresh snapshot is still not a live board.
    view.render(calm, 'http');
    expect(summary()).toBe('last-known · All healthy');
    expect(document.querySelector('.board-owner__gru')?.textContent).toBe('last-known · nothing needs Gru either · the crew is on it');
    // FOR GRU's folded pill says the same about Gru's queue.
    expect(forGru()).toBe('last-known · nothing needs Gru · the crew is on it');
    // Connecting and authenticating do not end the outage; open does.
    view.setSocketState('authenticating');
    expect(summary()).toBe('last-known · All healthy');
    view.setSocketState('open');
    expect(summary()).toBe('All healthy');
    expect(forGru()).toBe('nothing needs Gru · the crew is on it');
  });

  it('a stale or down board socket marks the health pill and the Gru line last-known until a fresh snapshot', () => {
    const view = new BoardView(() => {});
    const verify = { lockInUse: false, activeRuns: 0, queuedRuns: 0, workerBudget: 8, workersPerRun: 4 };
    view.render(snapshot({ verify }));
    const pill = document.getElementById('command-health')!;
    expect(document.getElementById('command-health-summary')?.textContent).toBe('All healthy');
    expect(pill.dataset.lastKnown).toBe('false');
    // The socket went stale: the frozen snapshot never reads as current calm.
    view.markSnapshotStale();
    expect(document.getElementById('command-health-summary')?.textContent).toBe('last-known · All healthy');
    expect(pill.dataset.lastKnown).toBe('true');
    expect(pill.dataset.state).toBe('healthy');
    expect(document.querySelector('.board-owner__gru')?.textContent).toBe('last-known · nothing needs Gru either · the crew is on it');
    // A fresh snapshot is current again.
    view.render(snapshot({ verify }));
    expect(document.getElementById('command-health-summary')?.textContent).toBe('All healthy');
    expect(pill.dataset.lastKnown).toBe('false');
    expect(document.querySelector('.board-owner__gru')?.textContent).toBe('nothing needs Gru either · the crew is on it');
  });

  it('the attention card: the heading keeps FOR YOU and its count; what needs you and the Gru line sit under it', () => {
    const pr = (jobId: string): NonNullable<BoardSnapshot['ownerPrs']>[number] => ({
      id: `owner-pr:${jobId}`, jobId, jobTitle: `Heist ${jobId}`, repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
    });
    const view = new BoardView(() => {});
    view.render(snapshot({ ownerPrs: [pr('a'), pr('b')] }));
    const band = document.getElementById('board-owner')!;
    const head = band.querySelector<HTMLElement>('h2.board-band__head')!;
    expect(head.textContent).toBe('FOR YOU2 pending');
    expect(head.querySelector('.board-owner__gru, .board-owner__headline')).toBeNull();
    const summary = band.querySelector<HTMLElement>(':scope > .board-owner__summary')!;
    expect(summary.previousElementSibling).toBe(head);
    expect(summary.querySelector('.board-owner__headline')?.textContent).toBe('2 things need you');
    expect(summary.querySelector('.board-owner__gru')?.textContent).toBe('nothing needs Gru either · the crew is on it');
    expect(summary.querySelector('.board-owner__gru')?.className).toBe('lbl board-owner__gru');
    expect(band.dataset.empty).toBe('false');
    view.render(snapshot({ ownerPrs: [pr('a')] }));
    expect(band.querySelector('.board-owner__headline')?.textContent).toBe('1 thing needs you');
    view.render(snapshot());
    expect(band.querySelector('.board-owner__summary')).toBeNull();
    expect(band.dataset.empty).toBe('true');
  });

  it('renders the four GRU wake truths, independent of Silas', () => {
    const silasAt = (iso: string | null): SilasView => ({
      lastWakeAt: iso,
      lastTickAt: null,
      lastReconcileAt: null,
      lastReconcileFailedAt: null,
      reconcileFailedNewer: false,
      lastUsefulActionAt: null,
      nextAction: null,
      openTurnSince: null,
      reconciliationsToday: 2,
      checkedAt: '2026-01-01T00:00:00.000Z',
    });
    const view = new BoardView(() => {});
    const wakes = document.querySelector<HTMLElement>('#board-wakes');
    // 0 + null: the honest no-wakes state, count still visible.
    view.render(
      snapshot({ wakes: { count: 0, lastAt: null }, silas: silasAt('2026-01-01T00:00:00.000Z') }),
    );
    expect(wakes?.hidden).toBe(false);
    expect(wakes?.textContent).toContain('no wakes yet');
    expect(wakes?.querySelector('.board-wakes__count')?.textContent).toBe('0');
    // count > 0 + null stamp: last wake UNKNOWN — never "no wakes yet".
    view.render(snapshot({ wakes: { count: 3, lastAt: null } }));
    expect(wakes?.textContent).toContain('3');
    expect(wakes?.textContent).toContain('last wake unknown');
    expect(wakes?.textContent).not.toContain('no wakes yet');
    // count 0 + a supplied valid stamp: the timestamp is NOT discarded —
    // only 0 + no stamp is the no-wakes state.
    view.render(snapshot({ wakes: { count: 0, lastAt: '2026-01-01T00:00:00.000Z' } }));
    expect(wakes?.textContent).not.toContain('no wakes yet');
    expect(wakes?.querySelector('.board-wakes__count')?.textContent).toBe('0');
    expect(wakes?.querySelector('.board-age-split__num')).not.toBeNull();
    expect(wakes?.title).toContain('last');
    // count > 0 + valid stamp: terse wake-age pair, digits in their slot.
    view.render(snapshot({ wakes: { count: 3, lastAt: '2026-01-01T00:00:00.000Z' } }));
    expect(wakes?.querySelector('.board-age-split__num')?.textContent).toBeTruthy();
    expect(wakes?.querySelector('.board-wakes__unknown')).toBeNull();
    expect(wakes?.title).toContain('wake turn');
    // invalid stamp: unknown again — never a fabricated time.
    view.render(snapshot({ wakes: { count: 3, lastAt: 'not-a-timestamp' } }));
    expect(wakes?.textContent).toContain('last wake unknown');
    expect(wakes?.title).toContain('last wake time unknown');
    // A calendar-impossible ISO date is still accepted as an optional
    // timestamp by the snapshot boundary; do not let Date.parse normalize
    // Feb 30 to March 2 and display a plausible, false wake age.
    const impossibleDate = snapshot({ wakes: { count: 3, lastAt: '2026-02-30T00:00:00.000Z' } });
    expect(isValidSnapshot(impossibleDate)).toBe(true);
    view.render(impossibleDate);
    expect(wakes?.querySelector('.board-age-split__num')).toBeNull();
    expect(wakes?.querySelector('.board-wakes__unknown')).not.toBeNull();
    // Date.parse also normalizes this non-canonical date-only form; do not
    // let it bypass the calendar guard and manufacture a plausible age.
    expect(Number.isFinite(Date.parse('2026-2-30'))).toBe(true);
    const nonCanonicalImpossibleDate = snapshot({ wakes: { count: 3, lastAt: '2026-2-30' } });
    expect(isValidSnapshot(nonCanonicalImpossibleDate)).toBe(true);
    view.render(nonCanonicalImpossibleDate);
    expect(wakes?.querySelector('.board-age-split__num')).toBeNull();
    expect(wakes?.querySelector('.board-wakes__unknown')).not.toBeNull();
    // A timezone-less date-time parses in the viewer's local zone; date-only
    // stamps also lack an explicit zone. Keep either snapshot but show no age.
    for (const stamp of ['2026-10-01T00:00:00', '2026-10-01']) {
      expect(Number.isFinite(Date.parse(stamp))).toBe(true);
      const timezoneLess = snapshot({ wakes: { count: 3, lastAt: stamp } });
      expect(isValidSnapshot(timezoneLess)).toBe(true);
      view.render(timezoneLess);
      expect(wakes?.querySelector('.board-age-split__num')).toBeNull();
      expect(wakes?.querySelector('.board-wakes__unknown')).not.toBeNull();
    }
    // An explicit offset remains an unambiguous, displayable wake timestamp.
    view.render(snapshot({ wakes: { count: 3, lastAt: '2026-10-01T00:00:00+02:00' } }));
    expect(wakes?.querySelector('.board-age-split__num')).not.toBeNull();
    expect(wakes?.querySelector('.board-wakes__unknown')).toBeNull();
    // 0 + no stamp WITH deferred demand: still the honest no-wakes state —
    // no fire time exists, so it is not "unknown"; the deferred tally is a
    // separate fact beside it.
    view.render(
      snapshot({ wakes: { count: 0, lastAt: null, deferred: { count: 2, reasons: { 'quiet-hours': 2 } } } }),
    );
    expect(wakes?.textContent).toContain('no wakes yet');
    expect(wakes?.textContent).toContain('2 deferred');
    expect(wakes?.textContent).not.toContain('last wake unknown');
    expect(wakes?.title).toContain('deferred (avoided)');
    // Silas stays independent: its pair shows its own wake, never Gru's.
    view.render(
      snapshot({
        wakes: { count: 0, lastAt: null },
        silas: silasAt('2026-01-01T00:00:00.000Z'),
      }),
    );
    const silas = document.querySelector<HTMLElement>('.command-health__part[data-check="silas"]');
    expect(silas?.textContent).toMatch(/^silas wake \d+[smhd] ago$/u);
    expect(silas?.textContent).not.toContain('last wake unknown');
  });

  it('refreshes a split wake age across 9s→10s without a new snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const heldSnapshot = snapshot({ wakes: { count: 1, lastAt: '2026-01-01T00:00:00.000Z' } });
      const view = new BoardView(() => {});
      view.render(heldSnapshot);
      const wakes = document.querySelector<HTMLElement>('#board-wakes');
      const age = wakes?.querySelector<HTMLElement>('.board-age-split');
      const number = age?.querySelector<HTMLElement>('.board-age-split__num');
      const unit = age?.querySelector<HTMLElement>('.board-age-split__unit');
      expect(number?.textContent).toBe('0');
      expect(view.current).toBe(heldSnapshot);

      vi.advanceTimersByTime(9_000);
      expect(number?.textContent).toBe('9');
      vi.advanceTimersByTime(1_000);
      expect(number?.textContent).toBe('10');
      expect(unit?.textContent).toBe('s ago');
      expect(age?.querySelector('.board-age-split__lead')?.textContent).toBe('wake ');
      expect(view.current).toBe(heldSnapshot);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it('folds sub-minions into CREW only when the server reported counters (absent is not zero)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot());
    expect(document.querySelector('[data-kpi="children.active"]')).toBeNull();
    view.render(
      snapshot({
        // Present-but-zero is a real report; absent is unknown and omits
        // the fact (never a claimed zero) — issue #161.
        children: { queued: 1, active: 2, finished: 3, lifetimeCreations: 6 },
      }),
    );
    const crew = document.querySelector<HTMLElement>('.cockpit-card--crew')!;
    expect(crew.querySelector('[data-kpi="children.active"]')?.textContent).toBe('2');
    expect(crew.querySelector('[data-kpi="children.active"]')?.nextElementSibling?.textContent).toBe('sub-minions active');
    expect(crew.querySelector('[data-kpi="children.active"]')?.getAttribute('title')).toContain('6 created');
    // Queued sub-minions are a count with its own identity, not loose text.
    expect(crew.querySelector('[data-kpi="children.queued"]')?.textContent).toBe('1');
    expect(crew.querySelector('[data-kpi="children.queued"]')?.nextElementSibling?.textContent).toBe('queued');
    expect(crew.querySelector('.cockpit-fact--note')).toBeNull();
  });

  it('shows the raids card only when the server sent its block: dashed when off, the running raid when on', () => {
    const view = new BoardView(() => {});
    const vector = {
      enabled: true as const,
      raidMode: 'proposed' as const,
      proposed: 1,
      queued: 0,
      running: [{ repo: 'demo', packageDir: 'src/refunds', roundsDone: 1, maxRounds: 4, startedAt: '2026-01-01T00:00:00.000Z' }],
      capUse: [{ repo: 'demo', used: 1 }],
      maxRaidsPerDay: 2,
      breakIns: 2,
      fixesAwaitingOwner: 1,
    };
    view.render({ ...snapshot(), vector: { enabled: false, raidMode: 'proposed', maxRaidsPerDay: 2 } });
    expect(document.querySelector<HTMLElement>('.cockpit-kpis__grid')?.dataset.count).toBe('6');
    const off = document.querySelector<HTMLElement>('.cockpit-card--raids');
    expect(off?.classList.contains('cockpit-card--off')).toBe(true);
    expect(off?.querySelector('.cockpit-card__big')?.textContent).toBe('off');
    expect(off?.textContent).toContain('[vector] enabled = true');
    view.render({ ...snapshot(), vector });
    const on = document.querySelector<HTMLElement>('.cockpit-card--raids')!;
    expect(on.classList.contains('cockpit-card--off')).toBe(false);
    expect(on.querySelector('[data-kpi="vector.running"]')?.textContent).toBe('1');
    expect(on.querySelector('[data-kpi="vector.proposed"]')?.textContent).toBe('1');
    expect(on.querySelector('[data-kpi="vector.fixesAwaitingOwner"]')?.closest('.cockpit-fact')?.classList.contains('cockpit-fact--alert')).toBe(true);
    expect(on.querySelector('[data-kpi="vector.breakIns"]')?.textContent).toBe('2');
    expect(on.querySelector('.cockpit-fact--note')?.textContent).toBe('demo src/refunds · attack 2/4');
    expect(on.querySelector('.cockpit-card__aside')?.textContent).toBe('1/2 in 24h');
    expect(on.querySelector('.cockpit-card__aside')?.getAttribute('title')).toBe('demo: 1 of 2 raids in the last 24 hours (the cap is per repository)');
    view.render(snapshot());
    expect(document.querySelector('.cockpit-card--raids')).toBeNull();
    // A block the server could not read is unknown: dashed, never hidden.
    view.render({ ...snapshot(), vector: null });
    const unknown = document.querySelector<HTMLElement>('.cockpit-card--raids');
    expect(unknown?.classList.contains('cockpit-card--off')).toBe(true);
    expect(unknown?.querySelector('.cockpit-card__big')?.textContent).toBe('—');
    expect(unknown?.querySelector('[data-kpi]')).toBeNull();
    expect(unknown?.textContent).toContain('the server could not read the raids');
  });

  it('REVIEWS names the top round and counts today\'s verdicts and failures', () => {
    // A fixed clock: "today" never straddles local midnight mid-test.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-17T12:00:00.000Z'));
    try {
      const today = new Date().toISOString();
      const view = new BoardView(() => {});
      view.render(
        snapshot({
          jobs: [
            baseJob({ id: 'a', rounds: [baseRound({ id: 'a-r3', seq: 3, status: 'live' })] }),
            baseJob({ id: 'b', rounds: [baseRound({ id: 'b-r1', seq: 1, status: 'aborted', updatedAt: today }), baseRound({ id: 'b-r2', seq: 2, status: 'verdict-posted', updatedAt: today })] }),
          ],
        }),
      );
      const reviews = document.querySelector<HTMLElement>('.cockpit-card--reviews')!;
      expect(reviews.querySelector('.cockpit-card__aside')?.textContent).toBe('round 3 live');
      expect(reviews.querySelector('[data-kpi="reviews.active"]')?.textContent).toBe('1');
      expect(reviews.querySelector('[data-kpi="reviews.verdictsToday"]')?.textContent).toBe('1');
      expect(reviews.querySelector('[data-kpi="reviews.failedToday"]')?.closest('.cockpit-fact')?.classList.contains('cockpit-fact--alert')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('board v6 — dense job rows', () => {
  beforeEach(mountBoardDom);

  it('names the plan a heist builds, and the name opens the plan without opening the row (#693 phase 3)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [
      baseJob({ id: 'job-plan', title: 'Shared list', status: 'working', plan: { id: 'plan-pantry', name: 'Pantry Pal' } }),
      baseJob({ id: 'job-loose', title: 'Something else', status: 'working', plan: null }),
    ] }));
    const row = (id: string): HTMLElement => document.querySelector<HTMLElement>(`.board-job[data-job-id="${id}"]`)!;
    const link = row('job-plan').querySelector<HTMLAnchorElement>('.board-job__meta a.board-job__plan');
    expect(link?.textContent).toBe('📐 Pantry Pal');
    expect(link?.getAttribute('href')).toBe('/plan/plan-pantry');
    expect(link?.title).toBe('A heist of Pantry Pal: open the plan');
    expect(row('job-loose').querySelector('.board-job__plan')).toBeNull();
    link!.addEventListener('click', (event) => event.preventDefault());
    link!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(row('job-plan').dataset.expanded).toBe('false');
  });

  it('renders one row pair: line 1 dot/title/status, line 2 branch/ages/PR link', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ prUrl: 'https://github.com/acme/demo/pull/7' })] }));
    const row = document.querySelector<HTMLElement>('.board-job');
    if (row === null) throw new Error('row missing');
    expect(row.dataset.jobId).toBe('job-1');
    expect(row.dataset.expanded).toBe('false');

    const head = row.querySelector('.board-job__head');
    expect(head?.querySelector('.board-job__dot')?.className).toContain('board-job__dot--rev');
    expect(head?.querySelector('.board-job__chevron')?.textContent).toBe('▸');
    expect(head?.querySelector('.board-job__name')?.textContent).toBe('Review job');
    expect(head?.querySelector('.board-job__status')?.textContent).toBe('in-review');

    const meta = row.querySelector('.board-job__meta');
    expect(meta?.querySelector('.board-job__repo')?.textContent).toBe('📦 demo');
    expect(meta?.querySelector('.board-job__branch')?.textContent).toContain('gru/job-1');
    expect(meta?.querySelector('.board-job__lane-age')?.textContent).toMatch(/^heist \d+[smhd]$/);
    expect(meta?.querySelector('.board-job__agent-age')?.textContent).toMatch(/^minion \d+[smhd]$/);
    const pr = meta?.querySelector<HTMLAnchorElement>('.board-job__pr');
    expect(pr?.getAttribute('href')).toBe('https://github.com/acme/demo/pull/7');
    expect(pr?.textContent).toBe('PR #7 ↗');
    expect(pr?.target).toBe('_blank');
    expect(pr?.rel).toBe('noreferrer');

    // No detail nodes exist until the row is expanded.
    expect(row.querySelector('.board-job__body')).toBeNull();
    expect(document.querySelector('.board-lane, .board-round, .board-lens, .board-job__note')).toBeNull();
  });

  it('tints failing rows with the alert accent (left border) and leaves clean rows calm', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'clean', status: 'in-review' }),
          baseJob({ id: 'blocked', status: 'blocked' }),
          baseJob({ id: 'aborted', status: 'in-review', rounds: [baseRound({ status: 'aborted', verdict: null })] }),
          baseJob({
            id: 'lens-error',
            status: 'in-review',
            rounds: [baseRound({ status: 'live', lenses: [{ lens: 'blind', state: 'error', agentId: null, note: null, verdict: null }] })],
          }),
        ],
      }),
    );
    expandForGru();
    const failing = new Map(
      [...document.querySelectorAll<HTMLElement>('.board-job')].map((row) => [row.dataset.jobId, row.classList.contains('board-job--alert')]),
    );
    expect(failing.get('clean')).toBe(false);
    expect(failing.get('blocked')).toBe(true);
    expect(failing.get('aborted')).toBe(true);
    expect(failing.get('lens-error')).toBe(true);
    // A verdict-posted round closes the alarm.
    expect(jobFailing(baseJob({ rounds: [baseRound({ status: 'verdict-posted' })] }))).toBe(false);
    expect(jobFailing(baseJob({ status: 'done', rounds: [] }))).toBe(false);
  });

  it("labels each heist's PR link with its own canonical number; unprovable or absent URLs stay generic", () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        repos: [
          {
            name: 'demo',
            jobs: [
              baseJob({ id: 'gh', prUrl: 'https://github.com/acme/demo/pull/138' }),
              baseJob({ id: 'gl', prUrl: 'https://gitlab.example.test/group/demo/-/merge_requests/42' }),
              baseJob({ id: 'generic', prUrl: 'https://example.invalid/pr/43' }),
              baseJob({ id: 'none', prUrl: null }),
            ],
          },
        ],
      }),
    );
    const rows = [...document.querySelectorAll<HTMLElement>('.board-job')];
    const read = (id: string): { readonly label: string | null; readonly href: string | null } => {
      const row = rows.find((candidate) => candidate.dataset.jobId === id);
      if (row === undefined) throw new Error(`row ${id} missing`);
      const link = row.querySelector<HTMLAnchorElement>('.board-job__pr');
      return { label: link?.textContent ?? null, href: link?.getAttribute('href') ?? null };
    };
    // Each heist shows its OWN number (never a shared/stale constant) and
    // the href stays exactly the URL the snapshot carried.
    expect(read('gh')).toEqual({ label: 'PR #138 ↗', href: 'https://github.com/acme/demo/pull/138' });
    expect(read('gl')).toEqual({ label: 'PR #42 ↗', href: 'https://gitlab.example.test/group/demo/-/merge_requests/42' });
    expect(read('generic')).toEqual({ label: 'PR ↗', href: 'https://example.invalid/pr/43' });
    expect(read('none')).toEqual({ label: null, href: null });
  });

  it('keeps concluded rows calm even when their stale history is failing', () => {
    const view = new BoardView(() => {});
    const erroredLenses = [{ lens: 'blind', state: 'error' as const, agentId: null, note: null, verdict: null }];
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'merged-aborted', status: 'merged', rounds: [baseRound({ status: 'aborted', verdict: null })] }),
          baseJob({ id: 'done-lens-error', status: 'done', rounds: [baseRound({ status: 'live', lenses: erroredLenses })] }),
        ],
      }),
    );
    // Settled renders its preview; COLD is count-only until revealed
    // (owner approval j-1064) — both concluded lanes must be inspectable.
    expandCold();
    const alert = new Map(
      [...document.querySelectorAll<HTMLElement>('.board-job')].map((row) => [
        row.dataset.jobId,
        row.classList.contains('board-job--alert'),
      ]),
    );
    // The concluded guard is load-bearing: without it an aborted newest
    // round / errored lens would tint each merged/done row with the alert
    // accent (a closed receipt is history, not a live alarm).
    expect(jobFailing(baseJob({ status: 'merged', rounds: [baseRound({ status: 'aborted', verdict: null })] }))).toBe(false);
    expect(jobFailing(baseJob({ status: 'done', rounds: [baseRound({ status: 'live', lenses: erroredLenses })] }))).toBe(false);
    expect(alert.get('merged-aborted')).toBe(false);
    expect(alert.get('done-lens-error')).toBe(false);
  });

  it('expands inline from a click anywhere on the summary and collapses again; the PR link does not toggle', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ prUrl: 'https://github.com/acme/demo/pull/7' })] }));
    const row = document.querySelector<HTMLElement>('.board-job');
    if (row === null) throw new Error('row missing');
    const control = row.querySelector<HTMLButtonElement>('.board-job__toggle');
    if (control === null) throw new Error('toggle missing');

    row.querySelector<HTMLElement>('.board-job__meta')?.click();
    expect(row.dataset.expanded).toBe('true');
    expect(control.getAttribute('aria-expanded')).toBe('true');
    expect(row.querySelector('.board-job__body')).not.toBeNull();
    expect(row.querySelector('.board-lane')).not.toBeNull();
    expect(row.querySelector('.board-round')).not.toBeNull();
    expect(row.querySelector('.board-job__chevron')?.textContent).toBe('▾');

    const pr = row.querySelector<HTMLAnchorElement>('.board-job__pr');
    expect(pr?.textContent).toBe('PR #7 ↗');
    pr?.addEventListener('click', (event) => event.preventDefault());
    pr?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(row.dataset.expanded).toBe('true');
    expect(pr?.textContent).toBe('PR #7 ↗');

    control.click();
    expect(row.dataset.expanded).toBe('false');
    expect(row.querySelector('.board-job__body')).toBeNull();
    expect(row.querySelector('.board-job__chevron')?.textContent).toBe('▸');
  });

  it('persists per-job expansion in storage and restores it for a fresh view (reload)', () => {
    const storage = memoryStorage();
    const view = new BoardView(() => {}, null, storage);
    view.render(snapshot());
    expect(storage.getItem('gru-board-expanded-jobs')).toBeNull();

    document.querySelector<HTMLButtonElement>('.board-job__toggle')?.click();
    expect(JSON.parse(storage.getItem('gru-board-expanded-jobs') ?? 'null')).toEqual(['job-1']);

    // A fresh view over the same storage = a page reload.
    const reloaded = new BoardView(() => {}, null, storage);
    reloaded.render(snapshot());
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.dataset.expanded).toBe('true');
    expect(row?.querySelector('.board-job__body')).not.toBeNull();

    document.querySelector<HTMLButtonElement>('.board-job__toggle')?.click();
    expect(storage.getItem('gru-board-expanded-jobs')).toBeNull();
    const collapsedAgain = new BoardView(() => {}, null, storage);
    collapsedAgain.render(snapshot());
    expect(document.querySelector<HTMLElement>('.board-job')?.dataset.expanded).toBe('false');
  });

  it('keeps actionable state on the collapsed face: unacked action-required + failed live round', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            rounds: [
              baseRound({
                lenses: [
                  { lens: 'blind', state: 'done', agentId: 'lens-agent', note: 'blocker — unsafe retry', verdict: 'blocker' },
                  { lens: 'security', state: 'error', agentId: 'lens-agent-2', note: 'provider cap hit', verdict: null },
                  { lens: 'tests', state: 'live', agentId: 'lens-agent-3', note: null, verdict: null },
                ],
              }),
            ],
          }),
        ],
        notifications: [notification('n1', { agentId: 'lens-agent' })],
        agents: [agent('lens-agent', { jobId: 'job-1' })],
        unackedActionRequired: 1,
      }),
    );
    expandForGru();
    const signal = document.querySelector('.board-job__signal');
    expect(signal?.textContent).toContain('needs Gru');
    expect(signal?.textContent).toContain('1 blocker');
    expect(signal?.textContent).toContain('1 lens failure');
    expect(signal?.classList.contains('pp-chip--alert')).toBe(true);
    expect(document.querySelector('.board-job__body')).toBeNull();
  });

  it('marks an aborted latest round on the collapsed row', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ rounds: [baseRound({ status: 'aborted', verdict: null })] })] }));
    expandForGru();
    const signal = document.querySelector('.board-job__signal');
    expect(signal?.textContent).toContain('round 1 aborted');
    expect(signal?.classList.contains('pp-chip--alert')).toBe(true);
    expect(document.querySelector('.board-job__body')).toBeNull();
  });

  it('a new live round updates the collapsed signal without auto-expanding', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ rounds: [baseRound({ status: 'pending' })] })] }));
    expect(document.querySelector('.board-job__signal')?.textContent).toContain('pending');

    view.render(snapshot());
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.dataset.expanded).toBe('false');
    expect(row?.querySelector('.board-job__body')).toBeNull();
    expect(row?.querySelector('.board-job__signal')?.textContent).toContain('live');
  });

  it('slides in only the rows new to the view (8px enter animation)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ id: 'first', status: 'in-review' })] }));
    expect(document.querySelector('.board-job--enter')).toBeNull();

    view.render(
      snapshot({ jobs: [baseJob({ id: 'first', status: 'in-review' }), baseJob({ id: 'second', status: 'in-review' })] }),
    );
    const entering = [...document.querySelectorAll<HTMLElement>('.board-job--enter')].map(
      (node) => node.dataset.jobId,
    );
    expect(entering).toEqual(['second']);
  });
});

describe('board round progress labels (R9/T14/N8)', () => {
  beforeEach(mountBoardDom);

  it('renders the truthful lenses-ran label counting failed-and-ran lenses, with the failure history on the chip', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      jobs: [baseJob({
        status: 'in-review',
        rounds: [baseRound({
          status: 'live',
          lensAttempts: [{ lens: 'blind', attempts: 2 }, { lens: 'security', attempts: 1 }, { lens: 'edge', attempts: 2 }],
          lenses: [
            { lens: 'blind', state: 'done', agentId: null, note: 'blocker — unsafe retry; earlier failed attempt: a1 timeout', verdict: 'blocker' },
            { lens: 'security', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
            { lens: 'edge', state: 'error', agentId: null, note: 'specialist attempts failed: a1 timeout: x; a2 timeout: y', verdict: null },
            { lens: 'tests', state: 'done', agentId: null, note: 'not used — lead-owned whole-PR review', verdict: 'clean' },
          ],
        })],
      })],
    }));
    expandForGru();
    const row = document.querySelector<HTMLElement>('.board-job');
    if (row === null) throw new Error('row missing');
    // Reveal the round body to render the round header row.
    row.querySelector<HTMLElement>('.board-job__meta')?.click();
    const label = row.querySelector<HTMLElement>('.board-round__lens-progress');
    if (label === null) throw new Error('lens progress label missing');
    // blind + security + edge actually ran (edge failed): 3 ran, 1 failed,
    // 1 not used — the label must mean what it counts.
    expect(label.textContent).toBe('3/4 lenses ran · 1 failed · 1 not used');
    // Reveal the per-lens chips: the failure history stays visible on the
    // errored chip after the later success of its siblings (T12).
    row.querySelector<HTMLButtonElement>('.board-round__toggle')?.click();
    const edgeChip = [...row.querySelectorAll<HTMLElement>('.board-lens')].find((chip) => chip.textContent?.includes('edge'));
    expect(edgeChip?.title).toContain('specialist attempts failed');
    const blindChip = [...row.querySelectorAll<HTMLElement>('.board-lens')].find((chip) => chip.textContent?.includes('blind'));
    expect(blindChip?.title).toContain('earlier failed attempt');
  });

  it('keeps the clean full-usage label unchanged (7/7 lenses)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      jobs: [baseJob({
        status: 'in-review',
        rounds: [baseRound({
          status: 'live',
          lensAttempts: [],
          lenses: [
            { lens: 'blind', state: 'done', agentId: null, note: 'blocker — x', verdict: 'blocker' },
            { lens: 'security', state: 'done', agentId: null, note: 'clean', verdict: 'clean' },
          ],
        })],
      })],
    }));
    const row = document.querySelector<HTMLElement>('.board-job');
    if (row === null) throw new Error('row missing');
    row.querySelector<HTMLElement>('.board-job__meta')?.click();
    const label = row.querySelector<HTMLElement>('.board-round__lens-progress');
    expect(label?.textContent).toBe('2/2 lenses');
  });
});

describe('board lens chips — unused lenses are neutral, never a pass', () => {
  beforeEach(mountBoardDom);

  const notUsed = (lens: string): { lens: string; state: string; agentId: null; note: string; verdict: string } => ({
    lens,
    state: 'done',
    agentId: null,
    note: 'not used — lead-owned whole-PR review',
    verdict: 'clean',
  });

  function expandFirstRound(): HTMLElement {
    // A mixed round (errored lens) lands in FOR GRU; reveal it first.
    expandForGru();
    const row = document.querySelector<HTMLElement>('.board-job');
    if (row === null) throw new Error('job row missing');
    row.querySelector<HTMLElement>('.board-job__meta')?.click();
    row.querySelector<HTMLButtonElement>('.board-round__toggle')?.click();
    return row;
  }

  function chip(row: HTMLElement, lens: string): HTMLElement {
    const found = [...row.querySelectorAll<HTMLElement>('.board-lens')].find((node) =>
      node.textContent?.includes(lens),
    );
    if (found === undefined) throw new Error(`lens chip missing: ${lens}`);
    return found;
  }

  it('renders the screenshot round honestly: four unused gray with no tick, blind/edge/tests green', () => {
    const round5 = baseRound({
      status: 'verdict-posted',
      verdict: 'changes-requested',
      lensAttempts: [],
      lenses: [
        { lens: 'blind', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
        { lens: 'edge', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
        { lens: 'tests', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
        notUsed('acceptance'),
        notUsed('security'),
        notUsed('architecture'),
        notUsed('codebase'),
      ],
    });
    const view = new BoardView(() => {});
    const push = (): void => {
      view.render(snapshot({ jobs: [baseJob({ status: 'in-review', rounds: [round5] })] }));
    };
    push();
    const row = expandFirstRound();
    // All seven pills stay visible.
    expect([...row.querySelectorAll<HTMLElement>('.board-lens')]).toHaveLength(7);
    expect(row.querySelectorAll('.board-lens.pp-chip--unused')).toHaveLength(4);
    expect(row.querySelectorAll('.board-lens.pp-chip--done')).toHaveLength(3);
    for (const lens of ['acceptance', 'security', 'architecture', 'codebase']) {
      const node = chip(row, lens);
      expect(node.classList.contains('pp-chip--unused')).toBe(true);
      expect(node.classList.contains('pp-chip--done')).toBe(false);
      expect(node.textContent).toContain('not used');
      expect(node.textContent).not.toContain('✓');
      expect(node.title).toBe('not used — lead-owned whole-PR review');
    }
    for (const lens of ['blind', 'edge', 'tests']) {
      const node = chip(row, lens);
      expect(node.classList.contains('pp-chip--done')).toBe(true);
      expect(node.textContent).toContain('✓');
      expect(node.textContent).not.toContain('not used');
    }
    expect(row.querySelector('.board-round__lens-progress')?.textContent).toBe('3/7 lenses ran · 4 not used');
    // A repeat snapshot push re-renders the same honest classification
    // (no stale green: the view keeps the job/round expanded).
    push();
    const pushed = document.querySelector<HTMLElement>('.board-job');
    if (pushed === null) throw new Error('job row missing after push');
    expect(pushed.querySelectorAll('.board-lens.pp-chip--unused')).toHaveLength(4);
    expect(pushed.querySelectorAll('.board-lens.pp-chip--done')).toHaveLength(3);
    expect(pushed.querySelector('.board-round__lens-progress')?.textContent).toBe('3/7 lenses ran · 4 not used');
  });

  it('keeps the four-unused/three-errors round distinct: unused gray, timeouts alert with attempts', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      jobs: [baseJob({
        status: 'in-review',
        rounds: [baseRound({
          status: 'verdict-posted',
          verdict: 'changes-requested',
          lensAttempts: [{ lens: 'edge', attempts: 2 }, { lens: 'codebase', attempts: 1 }, { lens: 'tests', attempts: 1 }],
          lenses: [
            notUsed('blind'),
            notUsed('acceptance'),
            notUsed('security'),
            notUsed('architecture'),
            { lens: 'edge', state: 'error', agentId: null, note: 'specialist attempts failed: a1 timeout; a2 timeout', verdict: null },
            { lens: 'codebase', state: 'error', agentId: null, note: 'specialist attempts failed: a1 timeout', verdict: null },
            { lens: 'tests', state: 'error', agentId: null, note: 'specialist attempts failed: a1 timeout', verdict: null },
          ],
        })],
      })],
    }));
    const row = expandFirstRound();
    expect(row.querySelectorAll('.board-lens.pp-chip--unused')).toHaveLength(4);
    expect(row.querySelectorAll('.board-lens.pp-chip--alert')).toHaveLength(3);
    for (const lens of ['blind', 'acceptance', 'security', 'architecture']) {
      const node = chip(row, lens);
      expect(node.classList.contains('pp-chip--unused')).toBe(true);
      expect(node.textContent).not.toContain('✓');
      expect(node.textContent).not.toContain('✕');
    }
    for (const lens of ['edge', 'codebase', 'tests']) {
      const node = chip(row, lens);
      expect(node.classList.contains('pp-chip--alert')).toBe(true);
      expect(node.textContent).toContain('✕');
      expect(node.title).toContain('specialist attempts failed');
    }
    // Attempt counts survive the failure (no used execution silently erased).
    expect(chip(row, 'edge').textContent).toContain('×2');
    expect(row.querySelector('.board-round__lens-progress')?.textContent).toBe('3/7 lenses ran · 3 failed · 4 not used');
  });

  it('keeps every state distinct in one mixed round: unused, clean, legacy done, live, pending, blocker, error', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      jobs: [baseJob({
        status: 'in-review',
        rounds: [baseRound({
          status: 'live',
          lensAttempts: [],
          lenses: [
            { lens: 'blind', state: 'done', agentId: null, note: 'blocker — unsafe retry', verdict: 'blocker' },
            { lens: 'edge', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
            { lens: 'tests', state: 'done', agentId: null, note: null, verdict: null },
            notUsed('acceptance'),
            { lens: 'security', state: 'live', agentId: null, note: null, verdict: null },
            { lens: 'codebase', state: 'pending', agentId: null, note: null, verdict: null },
            { lens: 'architecture', state: 'error', agentId: null, note: 'provider cap', verdict: null },
          ],
        })],
      })],
    }));
    const row = expandFirstRound();
    const blocker = chip(row, 'blind');
    expect(blocker.classList.contains('board-lens--blocker')).toBe(true);
    expect(blocker.classList.contains('pp-chip--done')).toBe(true);
    expect(blocker.textContent).toContain('✓');
    const clean = chip(row, 'edge');
    expect(clean.classList.contains('pp-chip--done')).toBe(true);
    expect(clean.textContent).toContain('✓');
    // A legacy done record with a null note keeps the normal pass face.
    const legacyDone = chip(row, 'tests');
    expect(legacyDone.classList.contains('pp-chip--done')).toBe(true);
    expect(legacyDone.textContent).toContain('✓');
    const unused = chip(row, 'acceptance');
    expect(unused.classList.contains('pp-chip--unused')).toBe(true);
    expect(unused.textContent).not.toContain('✓');
    const live = chip(row, 'security');
    expect(live.classList.contains('pp-chip--work')).toBe(true);
    expect(live.textContent).toContain('◉');
    const pending = chip(row, 'codebase');
    expect(pending.classList.contains('pp-chip--park')).toBe(true);
    expect(pending.textContent).toContain('○');
    expect(pending.textContent).not.toContain('not used');
    const errored = chip(row, 'architecture');
    expect(errored.classList.contains('pp-chip--alert')).toBe(true);
    expect(errored.textContent).toContain('✕');
  });

  it('raw unknown unused state keeps the defensive ? + park face and honest counts', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      jobs: [baseJob({
        status: 'in-review',
        rounds: [baseRound({
          status: 'verdict-posted',
          verdict: 'changes-requested',
          lensAttempts: [],
          lenses: [
            { lens: 'blind', state: 'done', agentId: null, note: 'clean — nothing found', verdict: 'clean' },
            { lens: 'edge', state: 'unused', agentId: null, note: null, verdict: null },
            { lens: 'tests', state: 'unused', agentId: null, note: 'not used — prose', verdict: null },
            notUsed('acceptance'),
            { lens: 'security', state: 'pending', agentId: null, note: null, verdict: null },
            { lens: 'architecture', state: 'pending', agentId: null, note: null, verdict: null },
            { lens: 'codebase', state: 'pending', agentId: null, note: null, verdict: null },
          ],
        })],
      })],
    }));
    const row = expandFirstRound();
    // Seven pills stay visible; the two drift records show the frozen
    // unknown face — never the derived unused class, marker or wording.
    expect([...row.querySelectorAll<HTMLElement>('.board-lens')]).toHaveLength(7);
    for (const lens of ['edge', 'tests']) {
      const node = chip(row, lens);
      expect(node.classList.contains('pp-chip--park')).toBe(true);
      expect(node.classList.contains('pp-chip--unused')).toBe(false);
      expect(node.textContent).toContain('?');
      expect(node.textContent).not.toContain('not used');
      expect(node.textContent).not.toContain('—');
    }
    // Only the canonical record is unused; used/ran stay non-negative
    // (pre-fix the drift records drove ran to 0 and stole the unused slot).
    expect(row.querySelectorAll('.board-lens.pp-chip--unused')).toHaveLength(1);
    expect(row.querySelector('.board-round__lens-progress')?.textContent).toBe('1/7 lenses ran · 1 not used');
  });
});

describe('board v6 — bands', () => {
  beforeEach(mountBoardDom);

  it('renders the six sections in the approved owner-first order with counts', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'cold-1', status: 'parked' }),
          baseJob({ id: 'settled-1', status: 'delivered' }),
          baseJob({ id: 'flight-1', status: 'in-review' }),
          baseJob({ id: 'needs-1', status: 'blocked' }),
        ],
        pipeline: {
          entries: [
            { id: 'pipe-1', repo: 'demo', title: 'Queued one', priority: 3, enqueueSeq: 1, state: 'waiting', reason: 'waiting for dep — not enqueued', queuedAt: '2026-01-01T00:00:00.000Z' },
          ],
          pending: 1,
        },
      }),
    );
    // The jobs mount carries the five ordered sections; FOR YOU lives in
    // its own mount above (and stays first in document order).
    const bands = [...document.querySelectorAll<HTMLElement>('#board-jobs .board-band')];
    expect(bands.map((band) => band.querySelector('.board-band__label')?.textContent)).toEqual([
      'IN FLIGHT',
      'PIPELINE',
      'FOR GRU',
      'SETTLED',
      'COLD',
    ]);
    const owner = document.querySelector<HTMLElement>('#board-owner');
    expect(owner?.querySelector('.board-band__label')?.textContent).toBe('FOR YOU');
    // PLANS (#693) sits between FOR YOU and the job bands, hidden here:
    // this board has no plan.
    expect(owner?.nextElementSibling?.id).toBe('board-plans');
    expect((owner?.nextElementSibling as HTMLElement | null)?.hidden).toBe(true);
    expect(owner?.nextElementSibling?.nextElementSibling?.id).toBe('board-jobs');
    for (const band of bands) {
      expect(band.querySelector('.board-band__head')).not.toBeNull();
    }
    expect(document.querySelector('.board-band--in-flight .board-job')?.getAttribute('data-job-id')).toBe('flight-1');
    expect(document.querySelector('.board-band--pipeline .board-pipeline__title')?.textContent).toBe('Queued one');
    expect(document.querySelector('.board-band--needs-you .board-job')).toBeNull(); // FOR GRU starts collapsed
    expandForGru();
    expect(document.querySelector('.board-band--needs-you .board-job')?.getAttribute('data-job-id')).toBe('needs-1');
    expect(document.querySelector('.board-band--settled .board-job')?.getAttribute('data-job-id')).toBe('settled-1');
    expect(document.querySelector('.board-band--cold .board-job')).toBeNull(); // count-only by default
    expect(document.querySelector('.board-band--settled .board-band__count')?.textContent).toBe('1 heist');

    // The sticky shortcut strip lists every section with its full count.
    const nav = [...document.querySelectorAll<HTMLAnchorElement>('#board-nav .board-nav__link')];
    expect(nav.map((link) => link.dataset.nav)).toEqual(['for-you', 'in-flight', 'pipeline', 'for-gru', 'settled', 'cold']);
    expect(nav.map((link) => link.querySelector('.board-nav__label')?.textContent)).toEqual([
      'For you',
      'In flight',
      'Pipeline',
      'For Gru',
      'Settled',
      'Cold',
    ]);
    expect(nav.map((link) => link.querySelector('.board-nav__count')?.textContent)).toEqual(['0', '1', '1', '1', '1', '1']);
    expect(nav.map((link) => link.getAttribute('href'))).toEqual([
      '#board-owner',
      '#board-section-in-flight',
      '#board-section-pipeline',
      '#board-section-for-gru',
      '#board-section-settled',
      '#board-section-cold',
    ]);
    expect(document.getElementById('board-nav')?.hidden).toBe(false);
    // Dense rows, not a card grid.
    expect(document.querySelector('.board-band__grid')).toBeNull();
  });

  it('hides binned rows behind an explicit disclosure, badges them distinctly, and keeps full history inspectable', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'parked-1', status: 'parked' }),
          baseJob({
            id: 'binned-1',
            status: 'binned',
            note: 'discarded by the owner',
            rounds: [
              baseRound({ id: 'binned-1-r1', seq: 1 }),
              baseRound({ id: 'binned-1-r2', seq: 2, status: 'aborted' }),
            ],
          }),
        ],
      }),
    );
    // Default view: COLD is count-only and its count INCLUDES the binned
    // row — the filter can never silently lose it.
    expect(document.querySelector('.board-band--cold .board-job')).toBeNull();
    expect(document.querySelector('.board-band--cold .board-band__count')?.textContent).toBe('2 heists');
    expandCold();
    // Expanding COLD alone still does not expose the discarded row.
    expect(document.querySelector('.board-band--cold [data-job-id="parked-1"]')).not.toBeNull();
    expect(document.querySelector('.board-band--cold [data-job-id="binned-1"]')).toBeNull();
    const binnedToggle = document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned');
    expect(binnedToggle).not.toBeNull();
    expect(binnedToggle?.textContent).toBe('Show 1 binned record');
    expect(binnedToggle?.getAttribute('aria-expanded')).toBe('false');
    const collapsedRegionId = binnedToggle?.getAttribute('aria-controls') ?? '';
    expect(collapsedRegionId).not.toBe('');
    expect(document.getElementById(collapsedRegionId)?.hidden).toBe(true);

    binnedToggle?.click();
    const reopened = document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned');
    expect(reopened?.textContent).toBe('Hide binned');
    expect(reopened?.getAttribute('aria-expanded')).toBe('true');
    const expandedRegionId = reopened?.getAttribute('aria-controls') ?? '';
    expect(expandedRegionId).not.toBe('');
    expect(document.getElementById(expandedRegionId)?.hidden).toBe(false);
    const binnedRow = document.querySelector<HTMLElement>('.board-band--cold [data-job-id="binned-1"]');
    expect(binnedRow).not.toBeNull();
    // Accessible distinct badge: the visible chip names the discard and
    // carries its own tone (never the parked or success fill).
    const badge = binnedRow?.querySelector('.board-job__status');
    expect(badge?.textContent).toBe('binned');
    expect(badge?.classList.contains('pp-chip--binned')).toBe(true);
    expect(badge?.classList.contains('pp-chip--park')).toBe(false);
    // A discarded lane is a closed receipt: even with an aborted newest
    // round it never carries the live alert accent.
    expect(binnedRow?.classList.contains('board-job--alert')).toBe(false);
    // Complete history stays inspectable on the discarded lane.
    binnedRow?.querySelector<HTMLButtonElement>('.board-job__toggle')?.click();
    expect(binnedRow?.querySelectorAll('.board-round')).toHaveLength(2);
    expect(binnedRow?.textContent).toContain('discarded by the owner');
    // Reversible: the disclosure closes again and the rows go back behind it.
    document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned')?.click();
    expect(document.querySelector('.board-band--cold [data-job-id="binned-1"]')).toBeNull();
  });

  it('labels the binned disclosure with its count and preserves it across snapshot pushes', () => {
    const view = new BoardView(() => {});
    const first = snapshot({
      jobs: [
        baseJob({ id: 'binned-a', status: 'binned' }),
        baseJob({ id: 'binned-b', status: 'binned' }),
      ],
    });
    view.render(first);
    expandCold();
    const toggle = document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned');
    expect(toggle?.textContent).toBe('Show 2 binned records');
    toggle?.click();
    expect(document.querySelectorAll('.board-band--cold [data-job-id^="binned-"]')).toHaveLength(2);
    // Disclosures are session state: a live snapshot push never reopens or
    // force-closes the operator's view (the COLD disclosure convention).
    view.render(
      snapshot({
        jobs: [...first.repos[0]!.jobs, baseJob({ id: 'binned-c', status: 'binned' })],
      }),
    );
    const reopened = document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned');
    expect(reopened?.textContent).toBe('Hide binned');
    expect(reopened?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelectorAll('.board-band--cold [data-job-id^="binned-"]')).toHaveLength(3);
    // ... and the disclosure stays reversible.
    reopened?.click();
    expect(document.querySelectorAll('.board-band--cold [data-job-id^="binned-"]')).toHaveLength(0);
    expect(document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned')?.textContent)
      .toBe('Show 3 binned records');
    // Session persistence is the COLD/FOR GRU convention: a snapshot that
    // drops every binned row removes the control, and a later binned lane
    // returns under the state the operator last chose (collapsed here).
    view.render(snapshot({ jobs: [baseJob({ id: 'parked-3', status: 'parked' })] }));
    expect(document.querySelector('.board-band__more--binned')).toBeNull();
    view.render(snapshot({ jobs: [baseJob({ id: 'binned-d', status: 'binned' })] }));
    expect(document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more--binned')?.textContent)
      .toBe('Show 1 binned record');
  });

  it('focus falls to the COLD shortcut when the binned disclosure disappears from a push', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ id: 'binned-focus', status: 'binned' })] }));
    expandCold();
    const toggle = document.querySelector<HTMLElement>('.board-band--cold .board-band__more--binned');
    expect(toggle?.dataset.focusKey).toBe('section:cold-binned');
    toggle?.focus();
    expect(document.activeElement).toBe(toggle);
    // The next snapshot has no binned rows: the disclosure is gone.
    view.render(snapshot({ jobs: [baseJob({ id: 'parked-focus', status: 'parked' })] }));
    const active = document.activeElement;
    expect(active).toBeInstanceOf(HTMLElement);
    expect((active as HTMLElement).classList.contains('board-nav__link')).toBe(true);
    expect((active as HTMLElement).getAttribute('data-nav')).toBe('cold');
  });

  it('renders no binned disclosure when the snapshot has no binned rows', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [] }));
    expect(document.querySelector('.board-band__more--binned')).toBeNull();
    view.render(snapshot({ jobs: [baseJob({ id: 'parked-2', status: 'parked' })] }));
    expandCold();
    expect(document.querySelector('.board-band__more--binned')).toBeNull();
    expect(document.querySelector('.board-band--cold [data-job-id="parked-2"]')).not.toBeNull();
    expect(document.querySelector('.board-band--cold .board-band__count')?.textContent).toBe('1 heist');
  });

  it('promotes a conflicting PR to FOR GRU and demotes a stalled working lane to COLD with a stale flag', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'conflicting-job',
            status: 'in-review',
            prUrl: 'https://x/1',
            prState: 'conflicting',
          }),
          baseJob({
            id: 'stalled-job',
            status: 'working',
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
          baseJob({ id: 'fresh-job', status: 'working' }),
        ],
      }),
    );
    expandForGru();
    expect(document.querySelector('.board-band--needs-you .board-job')?.getAttribute('data-job-id')).toBe('conflicting-job');
    expect(document.querySelector('.board-band--in-flight .board-job')?.getAttribute('data-job-id')).toBe('fresh-job');
    const stalled = document.querySelector<HTMLElement>('.board-band--cold .board-job');
    expect(stalled).toBeNull(); // cold stays count-only until expanded
    const coldToggle = document.querySelector<HTMLButtonElement>('.board-band--cold .board-band__more');
    expect(coldToggle?.getAttribute('aria-expanded')).toBe('false');
    coldToggle?.click();
    const stalledRow = document.querySelector<HTMLElement>('.board-band--cold .board-job');
    expect(stalledRow?.getAttribute('data-job-id')).toBe('stalled-job');
    expect(stalledRow?.querySelector('.board-job__stale')?.textContent).toBe('stalled');
    // v6.1 vocabulary rides the flag's tooltip too: the worker word is
    // minion, never agent (owner ruling 3).
    expect(stalledRow?.querySelector<HTMLElement>('.board-job__stale')?.title).toBe(
      'working with no minion frames past the stall window',
    );
  });

  it('attributes unacked action-required notifications through agent bindings', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'quiet-job', status: 'parked' })],
        agents: [agent('minion-1', { role: 'minion', jobId: 'quiet-job' })],
        notifications: [notification('n1', { agentId: 'minion-1' })],
        unackedActionRequired: 1,
      }),
    );
    expandForGru();
    const band = document.querySelector<HTMLElement>('.board-band--needs-you');
    expect(band?.querySelector('.board-band__label')?.textContent).toBe('FOR GRU');
    expect(band?.querySelector('.board-job')?.getAttribute('data-job-id')).toBe('quiet-job');
  });

  it('credits every row with its repo — grouping rides the rows, not wrapper shells', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        repos: [
          {
            name: 'alpha',
            jobs: [
              baseJob({ id: 'a-needs', repo: 'alpha', status: 'blocked' }),
              baseJob({ id: 'a-flight', repo: 'alpha', status: 'in-review' }),
            ],
          },
          { name: 'beta', jobs: [baseJob({ id: 'b-needs', repo: 'beta', status: 'blocked' })] },
        ],
      }),
    );
    expandForGru();
    const needsYou = document.querySelector<HTMLElement>('.board-band--needs-you');
    expect(needsYou?.querySelector('.board-band__label')?.textContent).toBe('FOR GRU');
    const needsRepos = [...(needsYou?.querySelectorAll('.board-job__repo') ?? [])].map((node) => node.textContent);
    expect(needsRepos).toContain('📦 alpha');
    expect(needsRepos).toContain('📦 beta');
    const flight = document.querySelector<HTMLElement>('.board-band--in-flight');
    expect(flight?.querySelector('.board-job__repo')?.textContent).toBe('📦 alpha');
  });

  it('previews the 3 newest settled jobs with a show-older control; expansion and collapse are reversible session state', () => {
    const jobs = Array.from({ length: 12 }, (_, index) =>
      baseJob({
        id: `settled-${String(index).padStart(2, '0')}`,
        status: 'delivered',
        updatedAt: new Date(Date.now() - index * 60_000).toISOString(),
      }),
    );
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs }));

    const settled = document.querySelector('.board-band--settled');
    expect(settled?.querySelectorAll('.board-job')).toHaveLength(3);
    expect(settled?.querySelector('.board-band__count')?.textContent).toBe('12 heists');
    const more = settled?.querySelector<HTMLButtonElement>('.board-band__more');
    expect(more?.textContent).toBe('Show older settled (+9)');
    expect(more?.getAttribute('aria-expanded')).toBe('false');
    expect(more?.getAttribute('aria-controls')).toBe('board-section-settled-body');

    more?.click();
    const expanded = document.querySelector('.board-band--settled');
    expect(expanded?.querySelectorAll('.board-job')).toHaveLength(12);
    const fewer = expanded?.querySelector<HTMLButtonElement>('.board-band__more');
    expect(fewer?.textContent).toBe('Show fewer');
    expect(fewer?.getAttribute('aria-expanded')).toBe('true');

    // Expanded is a session state: the next snapshot push keeps it open...
    view.render(snapshot({ jobs }));
    expect(document.querySelectorAll('.board-band--settled .board-job')).toHaveLength(12);
    // ...and Show fewer closes it again.
    document.querySelector<HTMLButtonElement>('.board-band--settled .board-band__more')?.click();
    expect(document.querySelectorAll('.board-band--settled .board-job')).toHaveLength(3);
  });

  it('folds an empty FOR GRU section into the Empty row as a calm pill that keeps its section id', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ id: 'flight', status: 'in-review' })] }));
    expect(document.querySelector('.board-band--needs-you')).toBeNull();
    const pill = document.getElementById('board-section-for-gru');
    expect(pill?.classList.contains('board-folded__pill')).toBe(true);
    expect(pill?.closest('.board-folded')).not.toBeNull();
    expect(pill?.querySelector('.board-folded__label')?.textContent).toBe('FOR GRU');
    expect(pill?.querySelector('.board-folded__count')?.textContent).toBe('0');
    // The good news is still read aloud and shown on hover, never omitted.
    expect(pill?.querySelector('.board-folded__reason')?.textContent).toBe('nothing needs Gru · the crew is on it');
    expect(pill?.title).toBe('nothing needs Gru · the crew is on it');
  });

  it('a last-known empty FOR GRU keeps its full card: the unavailable warning is never folded away', () => {
    const view = new BoardView(() => {});
    view.render({ ...snapshot(), mailbox: { items: [], counts: { threads: 0, incidents: 0, notifications: 0, needsGru: 0 } } });
    expect(document.getElementById('board-section-for-gru')?.classList.contains('board-folded__pill')).toBe(true);
    view.markUnavailable('board socket lost');
    const section = document.getElementById('board-section-for-gru')!;
    expect(section.classList.contains('board-folded__pill')).toBe(false);
    expect(section.dataset.mailboxStatus).toBe('last-known');
    expect(section.textContent).toContain('FOR GRU unavailable — rows and counts are last-known. board socket lost');
    expect(section.querySelector('.board-band__count')?.textContent).toBe('last-known · 0 threads · 0 incidents · 0 notifications');
  });

  it('folds every empty section into one Empty row when the board is quiet, in the approved order', () => {
    const view = new BoardView(() => {});
    // No repos, no jobs, and a wired-but-empty pipeline: every shortcut
    // keeps a valid target.
    view.render(snapshot({ repos: [], pipeline: { entries: [], pending: 0 } }));
    expect(document.querySelectorAll('#board-jobs .board-band')).toHaveLength(0);
    const rows = document.querySelectorAll('#board-jobs .board-folded');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.querySelector('.board-folded__lead')?.textContent).toBe('Empty');
    const pills = [...document.querySelectorAll<HTMLElement>('#board-jobs .board-folded__pill')];
    expect(pills.map((pill) => pill.id)).toEqual([
      'board-section-in-flight',
      'board-section-pipeline',
      'board-section-for-gru',
      'board-section-settled',
      'board-section-cold',
    ]);
    expect(pills.map((pill) => pill.querySelector('.board-folded__label')?.textContent)).toEqual(['IN FLIGHT', 'PIPELINE', 'FOR GRU', 'SETTLED', 'COLD']);
    expect(pills.map((pill) => pill.querySelector('.board-folded__reason')?.textContent)).toEqual([
      'nothing in flight right now',
      'no approved work waiting',
      'nothing needs Gru · the crew is on it',
      'nothing settled yet',
      'no cold records',
    ]);
    // Every shortcut still lands on its labelled target.
    for (const link of document.querySelectorAll<HTMLAnchorElement>('#board-nav .board-nav__link')) {
      const target = link.getAttribute('href')?.slice(1) ?? '';
      expect(document.getElementById(target), target).not.toBeNull();
    }
    // A section with rows is a card again, and leaves the Empty row.
    view.render(snapshot({ jobs: [baseJob({ id: 'solo', status: 'working' })], pipeline: { entries: [], pending: 0 } }));
    expect([...document.querySelectorAll<HTMLElement>('#board-jobs .board-band')].map((band) => band.dataset.section)).toEqual(['in-flight']);
    expect([...document.querySelectorAll<HTMLElement>('#board-jobs .board-folded__pill')].map((pill) => pill.dataset.section)).toEqual(['pipeline', 'for-gru', 'settled', 'cold']);

    // Jobs on the board but nobody aboard: the crew rail says crew, not agents.
    view.render(snapshot({ jobs: [baseJob({ id: 'solo', status: 'working' })], agents: [] }));
    expect(document.querySelector('#board-agents')?.textContent).toContain('no crew yet');
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('0');
  });
});

describe('board v4.1/v6 — stale review pills on concluded jobs', () => {
  beforeEach(mountBoardDom);

  it('suppresses stale review liveness pills on merged/done rows', () => {
    const view = new BoardView(() => {});
    const quietRound = { blockers: 0, lenses: [], lensAttempts: [] } as const;
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'merged-live', status: 'merged', rounds: [baseRound({ ...quietRound, status: 'live' })] }),
          baseJob({ id: 'done-pending', status: 'done', rounds: [baseRound({ ...quietRound, status: 'pending' })] }),
        ],
      }),
    );
    expandCold();
    expect(document.querySelector('.board-job__signal')).toBeNull();
  });

  it('renders a merged job’s history quiescent: no blocker/failure chips, one ledger pointer', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'merged-aborted',
            status: 'merged',
            rounds: [
              baseRound({ status: 'aborted', verdict: null }),
              baseRound({ id: 'job-1-r2', seq: 2, status: 'verdict-posted', verdict: 'approved', blockers: 0, lenses: [] }),
            ],
          }),
        ],
      }),
    );
    expandCold();
    document.querySelector<HTMLButtonElement>('.board-job__toggle')?.click();
    const body = document.querySelector('.board-job__body');
    expect(body).not.toBeNull();
    // Only the LAST round survives, quiet: no blockers/failures chips.
    expect(body?.querySelectorAll('.board-round')).toHaveLength(1);
    expect(body?.querySelector('.board-round--quiescent')).not.toBeNull();
    expect(body?.querySelector('.board-round__blockers')).toBeNull();
    expect(body?.querySelector('.board-round__failures')).toBeNull();
    expect(body?.querySelector('.board-job__reviewed')?.textContent).toContain('review history on the ledger');
  });

  it('keeps live rounds alarming on in-flight jobs (the suppression is scoped to concluded)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot());
    document.querySelector<HTMLButtonElement>('.board-job__toggle')?.click();
    const round = document.querySelector('.board-round');
    expect(round?.classList.contains('board-round--quiescent')).toBe(false);
    expect(document.querySelector('.board-round__blockers')?.textContent).toContain('1 blocker');
  });
});

describe('board agent rail — dense rows, tabs count, disposed collapse', () => {
  beforeEach(mountBoardDom);

  it('collapses disposed rows by default, expands on toggle, and keeps the toggle across pushes', () => {
    const view = new BoardView(() => {});
    const agents = [
      agent('live-lens', { state: 'streaming', label: 'blind:001' }),
      agent('live-gru', { role: 'gru', state: 'idle' }),
      agent('old-gru', { role: 'gru', state: 'disposed', label: 'gru · old epoch' }),
      agent('old-lens', { state: 'disposed', label: 'blind:001#2' }),
    ];
    view.render(snapshot({ agents }));
    // Live rows only — the graveyard is behind the toggle.
    expect(document.querySelectorAll('#board-agents .board-agent')).toHaveLength(2);
    expect(document.querySelector('#board-agents .board-agent--disposed')).toBeNull();
    const toggle = document.querySelector<HTMLButtonElement>('.board-agent-toggle');
    expect(toggle?.textContent).toContain('2 disposed');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    // The AGENTS tab counts the live crew.
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('2');

    toggle?.click();
    expect(document.querySelectorAll('#board-agents .board-agent')).toHaveLength(4);
    expect(document.querySelectorAll('#board-agents .board-agent--disposed')).toHaveLength(2);
    expect(document.querySelector('.board-agent-toggle')?.getAttribute('aria-expanded')).toBe('true');

    // A snapshot push re-renders: the expanded state survives.
    view.render(snapshot({ agents }));
    expect(document.querySelectorAll('#board-agents .board-agent--disposed')).toHaveLength(2);

    document.querySelector<HTMLButtonElement>('.board-agent-toggle')?.click();
    expect(document.querySelectorAll('#board-agents .board-agent')).toHaveLength(2);
  });

  it('renders dense rows: dot + name + hash + role·state subline + right chip', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [agent('minion-live', { role: 'minion', label: 'Payment lane', state: 'streaming' })],
      }),
    );
    const row = document.querySelector<HTMLElement>('#board-agents .board-agent');
    expect(row?.dataset.state).toBe('streaming');
    expect(row?.querySelector('.board-agent__dot')).not.toBeNull();
    expect(row?.querySelector('.board-agent__name')?.textContent).toBe('unassigned');
    expect(row?.querySelector('.board-agent__hash')?.textContent).toBe('live');
    expect(row?.querySelector('.board-agent__sub')?.textContent).toContain('minion · streaming');
    expect(row?.querySelector('.board-agent__state')?.textContent).toBe('streaming');
  });

  it('nests sub-minions under their creator in the disposed and history bands too', () => {
    const view = new BoardView(() => {});
    const crew = (id: string, extra: Partial<AgentView>) => agent(id, { role: 'minion', state: 'disposed', ...extra });
    view.render(snapshot({
      agents: [
        agent('live-one', { role: 'minion', state: 'streaming' }),
        // Server order: the sub-minion before its creator.
        crew('gone-child', { parentage: 'child', parentAgentId: 'gone-parent' }),
        crew('gone-parent', { parentage: 'top-level' }),
      ],
    }));
    document.querySelector<HTMLButtonElement>('.board-agent-toggle[data-section="disposed"]')?.click();
    const disposed = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent--disposed')];
    expect(disposed.map((row) => row.dataset.agentId)).toEqual(['gone-parent', 'gone-child']);
    expect(disposed.map((row) => row.classList.contains('board-agent--sub'))).toEqual([false, true]);
  });

  it('names a megaminion worker and Vector\'s raid session for what they are (cockpit rework)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'impl', status: 'working', rounds: [] }),
          baseJob({ id: 'rev', title: 'Review (edge)', status: 'working', rounds: [], parentJobId: 'impl' }),
        ],
        agents: [
          agent('mega-worker', { role: 'minion', state: 'streaming', jobId: 'rev' }),
          agent('plain-worker', { role: 'minion', state: 'idle', jobId: 'impl' }),
          agent('raid-session', { role: 'perkins', label: 'vector', state: 'streaming' }),
          agent('lens', { role: 'perkins', label: 'blind:001', state: 'idle' }),
        ],
      }),
    );
    const sub = (id: string): string => document.querySelector(`#board-agents .board-agent[data-agent-id="${id}"] .board-agent__role`)?.textContent ?? '';
    const emoji = (id: string): string => document.querySelector(`#board-agents .board-agent[data-agent-id="${id}"] .board-agent__emoji`)?.textContent ?? '';
    expect(sub('mega-worker')).toBe('megaminion · streaming');
    expect(sub('plain-worker')).toBe('minion · idle');
    expect(sub('raid-session')).toBe('vector raid · streaming');
    expect(emoji('raid-session')).toBe('🦑');
    // Every other Perkins session keeps its role word and glyph.
    expect(sub('lens')).toBe('perkins · idle');
    expect(emoji('lens')).toBe('🔍');
    // The accessible name says the same role word the row shows.
    const name = (id: string): string => document.querySelector(`#board-agents .board-agent[data-agent-id="${id}"]`)?.getAttribute('aria-label') ?? '';
    expect(name('mega-worker')).toContain('— megaminion · streaming');
    expect(name('raid-session')).toContain('— vector raid · streaming');
    expect(name('lens')).toContain('— perkins · idle');
  });

  it('distinguishes child workers from top-level minions with a parent link and family counters', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          agent('parent-minion', {
            role: 'minion',
            label: 'Payment lane',
            parentage: 'top-level',
            childCounts: { queued: 1, active: 1, finished: 2, lifetimeCreations: 4 },
          }),
          agent('child-agent', {
            role: 'minion',
            label: 'child of Payment lane',
            parentage: 'child',
            parentAgentId: 'parent-minion',
            child: {
              id: 'child_1',
              agentId: 'child-agent',
              parentAgentId: 'parent-minion',
              jobId: 'job-1',
              purpose: 'audit',
              authority: 'read-only',
              state: 'done',
              worktreeId: 'child_1',
              branch: null,
              resultState: 'done',
              resultSummary: 'all clear',
              resultRef: '/sessions/child.jsonl',
              createdAt: '2026-01-01T00:00:00.000Z',
              admittedAt: '2026-01-01T00:00:01.000Z',
              startedAt: '2026-01-01T00:00:02.000Z',
              finishedAt: '2026-01-01T00:01:00.000Z',
            },
          }),
          agent('legacy-minion', { role: 'minion', label: 'legacy lane' }),
        ],
      }),
    );
    const rows = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')];
    // The sub-minion sits indented right under the minion that created it
    // (owner pick); a top-level or legacy row is never indented. The
    // disposed band nests too (below).
    expect(rows.map((row) => row.dataset.agentId)).toEqual(['parent-minion', 'child-agent', 'legacy-minion']);
    expect(rows.map((row) => row.classList.contains('board-agent--sub'))).toEqual([false, true, false]);
    expect(rows[1]?.style.getPropertyValue('--sub-depth')).toBe('1');
    // Crew-heist-labels: a minion's primary name is its heist, not its
    // label — locate rows by the #171-stable dataset.agentId identity.
    const byAgentId = new Map(rows.map((row) => [row.dataset.agentId, row]));
    // The parent renders its family counters and the top-level marker.
    const parent = byAgentId.get('parent-minion')!;
    expect(parent.dataset.parentage).toBe('top-level');
    expect(parent.querySelector('.board-agent__parentage')?.textContent).toBe('top-level');
    expect(parent.querySelector('.board-agent__child-counts')?.textContent).toContain('4 children');
    // A child row is labeled as a child and links back to its parent.
    const child = byAgentId.get('child-agent')!;
    expect(child.dataset.parentage).toBe('child');
    // The marker says sub-minion — the word CREW counts — once; the role
    // line keeps the worker's role, and the accessible name says both, in
    // the row's order.
    expect(child.querySelector('.board-agent__role')?.textContent).toMatch(/^minion · /u);
    expect(child.querySelector('.board-agent__parentage')?.textContent).toBe('🧬 sub-minion');
    expect(child.getAttribute('aria-label')).toMatch(/ — minion · \S+ · sub-minion$/u);
    expect(child.querySelector('.board-agent__parent-link')?.textContent).toContain('Payment lane');
    // A legacy row (no parentage field) is never claimed either way.
    const legacy = byAgentId.get('legacy-minion')!;
    expect(legacy.dataset.parentage).toBe('unknown');
    expect(legacy.querySelector('.board-agent__parentage')).toBeNull();
  });

  it('navigates to a collapsed parent and activates rows from the keyboard', () => {
    const opened: string[] = [];
    const view = new BoardView(({ file }) => opened.push(file));
    const childView = {
      id: 'child_1',
      agentId: 'child-agent',
      parentAgentId: 'old-parent',
      jobId: 'job-1',
      purpose: 'audit',
      authority: 'read-only' as const,
      state: 'done' as const,
      worktreeId: 'child_1',
      branch: null,
      resultState: 'done' as const,
      resultSummary: 'all clear',
      resultRef: '/sessions/child.jsonl',
      createdAt: '2026-01-01T00:00:00.000Z',
      admittedAt: '2026-01-01T00:00:01.000Z',
      startedAt: '2026-01-01T00:00:02.000Z',
      finishedAt: '2026-01-01T00:01:00.000Z',
    };
    view.render(
      snapshot({
        agents: [
          agent('child-agent', {
            role: 'minion',
            label: 'child of archived lane',
            parentage: 'child',
            parentAgentId: 'old-parent',
            sessionFile: '/sessions/child-agent.jsonl',
            child: childView,
          }),
          agent('old-parent', { role: 'minion', label: 'archived parent', parentage: 'top-level', state: 'disposed' }),
        ],
      }),
    );
    // The disposed parent row is collapsed: only the child is visible.
    expect(document.querySelectorAll('#board-agents .board-agent')).toHaveLength(1);
    const link = document.querySelector<HTMLButtonElement>('.board-agent__parent-link');
    expect(link?.tagName).toBe('BUTTON');
    // Keys pressed ON the nested link must not be hijacked by the row's
    // transcript action (Enter bubbles; target !== row → ignored).
    link?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(opened).toEqual([]);
    link?.click();
    const rows = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')];
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.dataset.agentId === 'old-parent')).toBe(true);
    // Rows carry button semantics and activate on Enter (div + keydown).
    const childRow = rows.find((row) => row.dataset.agentId === 'child-agent')!;
    expect(childRow.getAttribute('role')).toBe('button');
    expect(childRow.tabIndex).toBe(0);
    childRow.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(opened).toEqual(['/sessions/child-agent.jsonl']);
  });

  it('tints error rows with the alert accent', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          agent('faulty', { state: 'error' }),
          agent('healthy', { state: 'idle' }),
        ],
      }),
    );
    const rows = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')];
    const byId = new Map(rows.map((row) => [row.querySelector('.board-agent__name')?.textContent, row]));
    expect(byId.get('faulty')?.classList.contains('board-agent--error')).toBe(true);
    expect(byId.get('healthy')?.classList.contains('board-agent--error')).toBe(false);
  });

  it('shows a turn-age counter on streaming agents only', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          agent('streaming-lens', { state: 'streaming', lastActivity: new Date(Date.now() - 90_000).toISOString() }),
          agent('idle-lens', { state: 'idle' }),
          agent('disposed-lens', { state: 'disposed' }),
        ],
      }),
    );
    const streaming = document.querySelector('#board-agents .board-agent');
    expect(streaming?.textContent).toContain('streaming-lens');
    expect(streaming?.querySelector('.board-agent__age')?.textContent).toMatch(/^\d+[smhd] quiet$/);
    expect(document.querySelectorAll('#board-agents .board-agent__age')).toHaveLength(1);
  });
});

describe('board agent rail — truthful runtime status (#171)', () => {
  beforeEach(mountBoardDom);

  it('verified-historical sessions never count or sort as live crew; their transcripts stay reachable', () => {
    const opened: { file: string }[] = [];
    const view = new BoardView((_request) => {
      opened.push(_request);
    });
    view.render(
      snapshot({
        agents: [
          // The observed defect: a September Silas frozen in `streaming`
          // next to the one live Silas, plus a stale lens worker.
          agent('silas-sept', { role: 'silas', state: 'streaming', runtime: 'historical', lastActivity: '2026-09-29T00:00:00.000Z' }),
          agent('lens-sept', { state: 'streaming', runtime: 'historical', lastActivity: '2026-09-29T00:00:00.000Z' }),
          agent('silas-now', { role: 'silas', state: 'idle', runtime: 'current' }),
          agent('gru-old', { role: 'gru', state: 'disposed' }),
        ],
      }),
    );
    // Live rail = current rows only; history and graveyard sit behind
    // their own disclosures; the CREW count agrees with the rail.
    const rail = document.getElementById('board-agents')!;
    expect(rail.querySelectorAll('.board-agent:not(.board-agent--disposed):not(.board-agent--historical)')).toHaveLength(1);
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('1');
    const historyToggle = [
      ...rail.querySelectorAll<HTMLButtonElement>('.board-agent-toggle'),
    ].find((toggle) => toggle.textContent?.includes('history'))!;
    expect(historyToggle.textContent).toContain('2 history');
    expect(historyToggle.getAttribute('aria-expanded')).toBe('false');
    expect(rail.querySelectorAll('.board-agent--historical')).toHaveLength(0);

    historyToggle.click();
    const historicalRows = [...rail.querySelectorAll<HTMLElement>('.board-agent--historical')];
    expect(historicalRows).toHaveLength(2);
    // The history marker is explicit, and the transcript click survives.
    for (const row of historicalRows) {
      expect(row.querySelector('.board-agent__runtime--historical')?.textContent).toBe('🕘 history');
      expect(row.title).toContain('historical');
    }
    historicalRows[0]?.click();
    expect(opened).toHaveLength(1); // the transcript history stays accessible
  });

  it('a raw-idle agent with open supervision work shows the work it is doing', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          agent('silas-working', {
            role: 'silas',
            state: 'idle',
            status: 'streaming',
            runtime: 'current',
            lastActivity: '2026-09-29T00:00:00.000Z',
            supervision: {
              state: 'watching',
              restarts: 0,
              breakerOpen: false,
              openTurn: true,
              lastEventAt: new Date(Date.now() - 30_000).toISOString(),
            },
          }),
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('#board-agents .board-agent');
    // Chip + subline + dataset read the DERIVED status; the stale ledger
    // stamp never shows days-quiet while supervision sees fresh events.
    expect(row?.dataset.state).toBe('streaming');
    expect(row?.querySelector('.board-agent__state')?.textContent).toBe('streaming');
    expect(row?.querySelector('.board-agent__role')?.textContent).toContain('silas · streaming');
    const age = row?.querySelector('.board-agent__age')?.textContent ?? '';
    expect(age).toMatch(/^\d+s quiet$/);
  });

  it('a replied Claude minion still waiting on background work says what it waits on (#471 follow-up)', () => {
    const view = new BoardView(() => {});
    const waitingOn = (backgroundTasks?: readonly string[]) => {
      view.render(
        snapshot({
          agents: [
            agent('minion-waiting', {
              role: 'minion',
              state: 'streaming',
              status: 'streaming',
              runtime: 'current',
              supervision: {
                state: 'watching', restarts: 0, breakerOpen: false, openTurn: true,
                lastEventAt: new Date().toISOString(),
                ...(backgroundTasks === undefined ? {} : { backgroundTasks }),
              },
            }),
          ],
        }),
      );
      return document.querySelector<HTMLElement>('#board-agents .board-agent .board-agent__background');
    };
    const chip = waitingOn(['npm run dev', 'tsc --watch']);
    expect(chip?.textContent).toBe('⏳ waiting on: npm run dev +1');
    expect(chip?.title).toBe('replied; still waiting on background work: npm run dev; tsc --watch');
    // No chip without such work, or from a server that predates the field.
    expect(waitingOn([])).toBeNull();
    expect(waitingOn()).toBeNull();
  });

  it('ambiguous ownership stays visible and marked, but only confirmed current owners count as crew', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          // A classifying snapshot (some row carries runtime) with one
          // row missing the field and one explicitly unverified, plus a
          // confirmed current owner.
          agent('legacy-row', { state: 'idle' }),
          agent('probed-row', { state: 'idle', runtime: 'unverified' }),
          agent('current-row', { state: 'idle', runtime: 'current' }),
        ],
      }),
    );
    const rows = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')];
    expect(rows).toHaveLength(3); // conservative: ambiguous rows stay visible
    // The active count claims only what the runtime proves (AC5).
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('1');
    const marked = rows.filter((row) => row.querySelector('.board-agent__runtime--unknown') !== null);
    expect(marked).toHaveLength(2);
    for (const row of marked) {
      expect(row.querySelector('.board-agent__runtime--unknown')?.textContent).toBe('❓ unverified');
    }
    // No history/disposed disclosures were fabricated from ambiguity.
    expect(document.querySelector('.board-agent-toggle')).toBeNull();
  });

  it('a pre-upgrade snapshot (no runtime classification at all) keeps the legacy board: every live row counts and none is marked', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [agent('old-a', { state: 'idle' }), agent('old-b', { role: 'minion', state: 'streaming' })],
      }),
    );
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('2');
    expect(document.querySelector('.board-agent__runtime--unknown')).toBeNull();
    expect(document.querySelector('.board-agent-toggle')).toBeNull();
  });

  it('an owner-held stop stays in the live crew and counts even when the released handle left the record disposed', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          // Breaker trip: handle disposed → ledger state disposed, while
          // the current supervisor still owns the lane awaiting re-arm.
          agent('minion-stopped', {
            role: 'minion',
            state: 'disposed',
            runtime: 'current',
            supervision: { state: 'stopped', restarts: 3, breakerOpen: true, stopReason: 'crash loop' },
          }),
          // A genuinely disposed past record keeps the graveyard.
          agent('minion-old', { role: 'minion', state: 'disposed', runtime: 'historical' }),
        ],
      }),
    );
    const rail = document.getElementById('board-agents')!;
    const liveRow = rail.querySelector<HTMLElement>('.board-agent:not(.board-agent--disposed):not(.board-agent--historical)');
    // Crew-heist-labels: a minion's primary name is its heist (unassigned
    // here — no job binding); the full id rides the accessible name.
    expect(liveRow?.getAttribute('aria-label')).toContain('minion-stopped');
    expect(liveRow?.querySelector('.board-agent__supervision--alert')?.textContent).toBe('⛔ stopped');
    // The active count includes the held lane; the graveyard toggle does
    // not.
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('1');
    const disposedToggle = [...rail.querySelectorAll<HTMLButtonElement>('.board-agent-toggle')].find(
      (toggle) => toggle.textContent?.includes('disposed'),
    );
    expect(disposedToggle?.textContent).toContain('1 disposed');
  });

  it('a genuine duplicate current singleton owner is surfaced as an anomaly; a historical epoch or review pool is not', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [
          agent('silas-a', { role: 'silas', state: 'idle', runtime: 'current' }),
          agent('silas-b', { role: 'silas', state: 'idle', runtime: 'current' }),
          agent('silas-sept', { role: 'silas', state: 'streaming', runtime: 'historical' }),
          agent('minion-1', { role: 'minion', state: 'idle', runtime: 'current' }),
          agent('minion-2', { role: 'minion', state: 'idle', runtime: 'current' }),
          // A review round legitimately runs lead + specialists under the
          // same role concurrently — never a duplicate-owner anomaly.
          agent('perkins-lead', { role: 'perkins', state: 'idle', runtime: 'current' }),
          agent('perkins-blind', { role: 'perkins', state: 'idle', runtime: 'current' }),
        ],
      }),
    );
    const flagged = [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')].filter(
      (row) => row.querySelector('.board-agent__runtime--alert') !== null,
    );
    // Both CURRENT Silas owners carry the anomaly; the historical epoch,
    // the minions and the concurrent Perkins review pool never do.
    expect(flagged.map((row) => row.querySelector('.board-agent__name')?.textContent)).toEqual([
      'silas-a',
      'silas-b',
    ]);
    expect(flagged[0]?.title).toContain('more than one current silas');
  });
});

describe('board v6 — job status tones', () => {
  beforeEach(mountBoardDom);

  it('yellow means in motion only: a delivered heist wears the review blue, chip and dot alike', () => {
    // Owner pick 2026-11-20 (it was yellow since 2026-09-22): delivered work
    // is out of the worker's hands, so it must not look like it is running.
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [baseJob({ status: 'delivered' })] }));
    const row = document.querySelector('#board-jobs .board-job');
    const chip = row?.querySelector('.board-job__status');
    expect(chip?.textContent).toBe('delivered');
    expect(chip?.className).toContain('pp-chip--rev');
    expect(chip?.className).not.toContain('pp-chip--work');
    expect(row?.querySelector('.board-job__dot')?.className).toContain('board-job__dot--rev');
    // Work that IS in motion keeps the yellow.
    for (const status of ['working', 'dispatched']) {
      view.render(snapshot({ jobs: [baseJob({ status })] }));
      const moving = document.querySelector('#board-jobs .board-job');
      expect(moving?.querySelector('.board-job__status')?.className, status).toContain('pp-chip--work');
      expect(moving?.querySelector('.board-job__dot')?.className, status).toContain('board-job__dot--work');
    }
  });
});

describe('board v6 — section truth: closed receipts never queue, stopped lanes never lie', () => {
  beforeEach(mountBoardDom);

  it('the shortcut strip and the section bodies count the SAME truth (one derivation)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'walled', status: 'working', rounds: [] })],
        agents: [
          agent('minion-walled', {
            role: 'minion',
            jobId: 'walled',
            supervision: { state: 'stopped', restarts: 0, breakerOpen: true, stopReason: 'quota_wall' },
          }),
        ],
        notifications: [notification('n-escalation', { agentId: 'minion-walled' })],
        unackedActionRequired: 1,
      }),
    );
    // The stopped lane sits in NEEDS GRU (main's stop truth) — the strip
    // count and the section head count must agree because BOTH read the
    // single per-render sections derivation (stopped/live maps included).
    const navCount = document.querySelector<HTMLElement>('.board-nav__link[data-nav="for-gru"] .board-nav__count');
    expect(navCount?.textContent).toBe('1');
    const sectionCount = document.querySelector<HTMLElement>('.board-band--needs-you .board-band__count');
    expect(sectionCount?.textContent).toContain('1');
    expandForGru();
    const row = document.querySelector<HTMLElement>('.board-band--needs-you .board-job');
    expect(row?.getAttribute('data-job-id')).toBe('walled');
  });

  it('focus falls back to the section disclosure when its job moves into a collapsed section', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'walled', status: 'working', rounds: [] })],
        agents: [
          agent('minion-walled', {
            role: 'minion',
            jobId: 'walled',
            supervision: { state: 'stopped', restarts: 0, breakerOpen: true, stopReason: 'quota_wall' },
          }),
        ],
        notifications: [notification('n-escalation', { agentId: 'minion-walled' })],
        unackedActionRequired: 1,
      }),
    );
    expandForGru();
    const toggle = document.querySelector<HTMLElement>('.board-band--needs-you .board-job__toggle');
    toggle?.focus();
    expect(document.activeElement).toBe(toggle);
    // The next snapshot resolves the stop and the lane goes silent-cold:
    // the focused row leaves the expanded section entirely and COLD is
    // count-only — the exact focus target disappears, so focus must fall
    // back to a section disclosure toggle, never to <body>.
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'walled',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
        ],
        agents: [agent('minion-walled', { role: 'minion', jobId: 'walled', state: 'streaming', lastActivity: new Date(Date.now() - 45 * 60_000).toISOString() })],
      }),
    );
    const active = document.activeElement;
    expect(active).toBeInstanceOf(HTMLElement);
    expect((active as HTMLElement).tagName).toBe('BUTTON');
    expect((active as HTMLElement).className).toContain('board-band__more');
    expect((active as HTMLElement).getAttribute('aria-expanded')).toBe('false');
  });

  it('a merged lane with a leftover unacked escalation leaves NEEDS GRU and renders as a closed receipt', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'merged-leftover', status: 'merged', rounds: [] })],
        agents: [agent('minion-merged', { role: 'minion', jobId: 'merged-leftover' })],
        notifications: [notification('n-leftover', { agentId: 'minion-merged' })],
        unackedActionRequired: 0, // the service counts LIVE rows only
      }),
    );
    expandCold();
    // The calm clear state is the truth: nothing needs Gru, so FOR GRU
    // folds into the Empty row and holds no row.
    expect(document.querySelector('.board-band--needs-you')).toBeNull();
    expect(document.querySelector('#board-section-for-gru .board-folded__reason')?.textContent).toBe('nothing needs Gru · the crew is on it');
    // The merged lane renders as a closed receipt in its settle band —
    // present for the record, never as an active queue entry.
    const receipt = document.querySelector<HTMLElement>('.board-band--cold .board-job, .board-band--settled .board-job');
    expect(receipt?.getAttribute('data-job-id')).toBe('merged-leftover');
    expect(receipt?.getAttribute('data-status')).toBe('merged');
    expect(receipt?.querySelector('.board-job__signal')).toBeNull(); // no 🔔 alert chip
  });

  it('the live machine count (ALERTS) counts only live rows while the record keeps every durable row', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'live-walled', status: 'working', rounds: [] }),
          baseJob({ id: 'merged-leftover', status: 'merged', rounds: [] }),
        ],
        agents: [
          agent('minion-live', { role: 'minion', jobId: 'live-walled' }),
          agent('minion-merged', { role: 'minion', jobId: 'merged-leftover' }),
        ],
        notifications: [
          notification('n-live', { agentId: 'minion-live' }),
          notification('n-closed', { agentId: 'minion-merged' }),
        ],
        unackedActionRequired: 1, // the live row only — the closed one is a receipt
      }),
    );
    // FOR GRU is collapsed and COLD is count-only by default (j-1064):
    // reveal both before asserting classification and record truth.
    expandForGru();
    expandCold();
    // The count is visible once, on the attention card's Gru line, whose
    // title carries the live-queue explanation for hover/AT consumers.
    const gru = document.querySelectorAll<HTMLElement>('.board-owner__gru');
    expect(gru).toHaveLength(1);
    expect(gru[0]?.textContent).toBe('Gru is handling 1 live alert');
    expect(gru[0]?.title).toContain('1 live machine-attention notification awaiting a Gru disposition');
    // The record keeps BOTH durable rows. Machine rows clear through a Gru
    // disposition, not a human Ack, so neither carries an ack control.
    const rows = [...document.querySelectorAll('.board-notification')];
    expect(rows).toHaveLength(2);
    expect(rows.filter((row) => row.querySelector('.board-notification__ack') !== null)).toHaveLength(0);
    // The closed receipt renders under FEED with its marker — never in the
    // live NEEDS GRU queue the operator acts on; the live row stays queued.
    const sectionOf = (needle: string): string | undefined =>
      rows
        .find((row) => row.textContent?.includes(needle))
        ?.closest('.board-notification-section')
        ?.querySelector('.board-notification-section__head')?.textContent ?? undefined;
    const closedRow = rows.find((row) => row.textContent?.includes('Notice n-closed'));
    expect(closedRow?.textContent).toContain('closed receipt');
    expect(closedRow?.getAttribute('data-receipt')).toBe('closed');
    expect(sectionOf('Notice n-closed')).toBe('FEED');
    expect(sectionOf('Notice n-live')).toBe('NEEDS GRU');
    // The live lane still carries its machine signal; the receipt carries none.
    const live = document.querySelector<HTMLElement>('.board-band--needs-you .board-job');
    expect(live?.getAttribute('data-job-id')).toBe('live-walled');
    expect(live?.querySelector('.board-job__signal')?.textContent).toContain('needs Gru');
    expect(document.querySelector('.board-band--cold .board-job__signal, .board-band--settled .board-job__signal')).toBeNull();
  });

  it('a quota-walled lane shows its true waiting state instead of plain working', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'walled',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
        ],
        agents: [
          agent('minion-walled', {
            role: 'minion',
            jobId: 'walled',
            supervision: { state: 'stopped', restarts: 2, breakerOpen: true, stopReason: 'quota_wall' },
          }),
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-job-id')).toBe('walled');
    expect(row?.getAttribute('data-worker-state')).toBe('waiting');
    // Not COLD, not flagged stalled: the silence has a recorded cause.
    expect(row?.getAttribute('data-band')).toBe('in-flight');
    expect(row?.querySelector('.board-job__stale')).toBeNull();
    const chip = row?.querySelector('.board-job__status');
    expect(chip?.textContent).toBe('waiting · quota wall');
    expect(chip?.className).toContain('pp-chip--park');
    expect(chip?.getAttribute('title')).toContain('worker stopped by supervision (quota wall)');
  });

  it('an aborted isolated review never marks a working lane as waiting', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'reworking', status: 'working', rounds: [] })],
        agents: [
          agent('minion-working', { role: 'minion', jobId: 'reworking', state: 'streaming', lastActivity: new Date().toISOString() }),
          agent('perkins-aborted', {
            role: 'perkins',
            roundId: 'r1',
            jobId: 'reworking',
            supervision: { state: 'stopped', restarts: 0, breakerOpen: false, stopReason: 'review aborted' },
          }),
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-job-id')).toBe('reworking');
    // The workflow-owned stop belongs to the round lifecycle: the lane
    // keeps its true working state (and its own minion's stop would still
    // swap it to waiting).
    expect(row?.getAttribute('data-worker-state')).toBeNull();
    expect(row?.querySelector('.board-job__status')?.textContent).toBe('working');
    expect(row?.getAttribute('data-band')).toBe('in-flight');
  });

  it('a recent non-minion frame never keeps a silent minion out of COLD (code review V1)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'mixed-role', status: 'working', rounds: [] })],
        agents: [
          // The minion has been silent past the window...
          agent('minion-silent', {
            role: 'minion',
            jobId: 'mixed-role',
            state: 'streaming',
            lastActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
          // ...while a bound review agent spoke seconds ago. The digest
          // watches minions only, so the board must agree: COLD + stalled.
          agent('perkins-recent', {
            role: 'perkins',
            roundId: 'r1',
            jobId: 'mixed-role',
            lastActivity: new Date().toISOString(),
          }),
        ],
      }),
    );
    expandCold();
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-band')).toBe('cold');
    expect(row?.querySelector('.board-job__stale')?.textContent).toBe('stalled');
  });

  it('a verified-historical minion stamp never keeps a dead lane warm (#171)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'stale-lane',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
        ],
        agents: [
          // The only minion record is a VERIFIED-historical session whose
          // frozen September stamp is recent-looking. It is not live work:
          // the lane reads on its own recency — COLD + stalled.
          agent('minion-sept', {
            role: 'minion',
            jobId: 'stale-lane',
            state: 'streaming',
            runtime: 'historical',
            lastActivity: new Date(Date.now() - 60_000).toISOString(),
          }),
        ],
      }),
    );
    expandCold();
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-band')).toBe('cold');
    expect(row?.querySelector('.board-job__stale')?.textContent).toBe('stalled');
  });

  it('a verified-historical minion never masks a current stop as live work (#171)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'stopped-lane',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
        ],
        agents: [
          agent('minion-stopped', {
            role: 'minion',
            jobId: 'stopped-lane',
            supervision: { state: 'stopped', restarts: 2, breakerOpen: true, stopReason: 'quota_wall' },
          }),
          // A stale historical epoch of the same lane, frozen mid-stream,
          // must not clear the stop with its frozen stamp.
          agent('minion-epoch', {
            role: 'minion',
            jobId: 'stopped-lane',
            state: 'streaming',
            runtime: 'historical',
            lastActivity: new Date(Date.now() - 30_000).toISOString(),
          }),
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-worker-state')).toBe('waiting');
    expect(row?.querySelector('.board-job__status')?.textContent).toBe('waiting · quota wall');
  });

  it('loads older receipts on demand and merges them into FEED (D3)', async () => {
    const older = notification('older-receipt');
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      fetchReceipts: vi.fn(() => Promise.resolve({ receipts: [older], nextOffset: 1, hasMore: false })),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(client);
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'receipt-lane', status: 'merged', rounds: [] })],
        agents: [agent('minion-receipt-lane', { role: 'minion', jobId: 'receipt-lane' })],
        notifications: [notification('snapshot-receipt', { agentId: 'minion-receipt-lane' })],
      }),
    );
    const more = document.querySelector<HTMLButtonElement>('.board-notification__more');
    expect(more).not.toBeNull();
    expect(document.getElementById('notification-list')?.textContent).not.toContain('Notice older-receipt');
    more!.click();
    await vi.waitFor(() =>
      expect(document.getElementById('notification-list')?.textContent).toContain('Notice older-receipt'),
    );
    expect(client.fetchReceipts).toHaveBeenCalledWith(0);
  });

  it('a re-pair clears fetched older receipts instead of leaking them into the new server FEED', async () => {
    const older = notification('older-receipt');
    const clientA = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      fetchReceipts: vi.fn(() => Promise.resolve({ receipts: [older], nextOffset: 1, hasMore: false })),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(clientA);
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'receipt-lane', status: 'merged', rounds: [] })],
        agents: [agent('minion-receipt-lane', { role: 'minion', jobId: 'receipt-lane' })],
        notifications: [notification('snapshot-receipt', { agentId: 'minion-receipt-lane' })],
      }),
    );
    document.querySelector<HTMLButtonElement>('.board-notification__more')!.click();
    await vi.waitFor(() =>
      expect(document.getElementById('notification-list')?.textContent).toContain('Notice older-receipt'),
    );

    // A re-pair mints a fresh server: the old page is not this server's record.
    const clientB = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      fetchReceipts: vi.fn(() => Promise.resolve({ receipts: [], nextOffset: 0, hasMore: true })),
    } as unknown as import('../lib/board-client.js').BoardClient;
    view.bindClient(clientB);
    view.render(snapshot({ notifications: [] }));
    expect(document.getElementById('notification-list')?.textContent).not.toContain('Notice older-receipt');
  });

  it('a re-pair during an in-flight receipt fetch drops the stale page instead of merging it', async () => {
    const older = notification('older-receipt');
    let resolvePage: (page: { receipts: NotificationView[]; nextOffset: number; hasMore: boolean }) => void = () => {};
    const pending = new Promise<{ receipts: NotificationView[]; nextOffset: number; hasMore: boolean }>((resolve) => {
      resolvePage = resolve;
    });
    const clientA = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      fetchReceipts: vi.fn(() => pending),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(clientA);
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'receipt-lane', status: 'merged', rounds: [] })],
        agents: [agent('minion-receipt-lane', { role: 'minion', jobId: 'receipt-lane' })],
        notifications: [notification('snapshot-receipt', { agentId: 'minion-receipt-lane' })],
      }),
    );
    document.querySelector<HTMLButtonElement>('.board-notification__more')!.click();
    expect(clientA.fetchReceipts).toHaveBeenCalledTimes(1);

    const clientB = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      fetchReceipts: vi.fn(() => Promise.resolve({ receipts: [], nextOffset: 0, hasMore: true })),
    } as unknown as import('../lib/board-client.js').BoardClient;
    view.bindClient(clientB);
    view.render(snapshot({ notifications: [] }));
    resolvePage({ receipts: [older], nextOffset: 1, hasMore: false });
    await pending;
    expect(document.getElementById('notification-list')?.textContent).not.toContain('Notice older-receipt');
  });

  it('a stopped lane with an unacked escalation sits in NEEDS GRU — waiting chip, honest section', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'walled', status: 'working', rounds: [] })],
        agents: [
          agent('minion-walled', {
            role: 'minion',
            jobId: 'walled',
            supervision: { state: 'stopped', restarts: 0, breakerOpen: true, stopReason: 'quota_wall' },
          }),
        ],
        notifications: [notification('n-escalation', { agentId: 'minion-walled' })],
        unackedActionRequired: 1,
      }),
    );
    expandForGru();
    const row = document.querySelector<HTMLElement>('.board-band--needs-you .board-job');
    expect(row?.getAttribute('data-job-id')).toBe('walled');
    expect(row?.getAttribute('data-worker-state')).toBe('waiting');
    expect(row?.querySelector('.board-job__status')?.textContent).toBe('waiting · quota wall');
    expect(row?.querySelector('.board-job__signal')?.textContent).toContain('needs Gru');
    expect(document.querySelector<HTMLElement>('.board-owner__gru')?.textContent).toMatch(/^Gru is handling \d+ live alerts?$/u);
  });

  it('the waiting truth is scoped to working lanes: an in-review lane with a live round keeps its true chip', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'reviewing', status: 'in-review' })],
        agents: [
          agent('minion-reviewing', {
            role: 'minion',
            jobId: 'reviewing',
            supervision: { state: 'stopped', restarts: 3, breakerOpen: true, stopReason: 'crash loop' },
          }),
        ],
      }),
    );
    const row = document.querySelector<HTMLElement>('.board-job');
    expect(row?.getAttribute('data-worker-state')).toBeNull();
    expect(row?.querySelector('.board-job__status')?.textContent).toBe('in-review');
  });

  it('without a stop the same silent lane still demotes to COLD with the stalled flag (COLD stays honest)', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'silent',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 45 * 60_000).toISOString(),
          }),
        ],
      }),
    );
    expandCold();
    const row = document.querySelector<HTMLElement>('.board-band--cold .board-job');
    expect(row?.getAttribute('data-job-id')).toBe('silent');
    expect(row?.querySelector('.board-job__stale')?.textContent).toBe('stalled');
    expect(row?.getAttribute('data-worker-state')).toBeNull();
    expect(row?.querySelector('.board-job__status')?.textContent).toBe('working');
  });
});

describe('FOR YOU owner band (permanent, top of board)', () => {
  beforeEach(mountBoardDom);

  function ownerPr(jobId: string, overrides: Partial<NonNullable<BoardSnapshot['ownerPrs']>[number]> = {}) {
    return {
      id: `owner-pr:${jobId}`,
      jobId,
      jobTitle: `Heist ${jobId}`,
      repo: 'demo',
      prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
      checkedAt: '2026-01-01T00:05:00.000Z',
      ...overrides,
    };
  }

  function stubClient(ackResult: Promise<void> | Error = Promise.resolve()) {
    return {
      ackNotification: vi.fn(() => (ackResult instanceof Error ? Promise.reject(ackResult) : ackResult)),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
    } as unknown as import('../lib/board-client.js').BoardClient;
  }

  it('shows only the owner stop under FOR YOU with count; the machine incident stays in NEEDS GRU (bell), not the band', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        notifications: [
          notification('owner-stop', { routing: 'needs-owner', kind: 'gru.owner-escalation', severity: 'info', decision: ownerDecision() }),
          notification('machine', { routing: 'action-required' }),
        ],
        unackedActionRequired: 1,
        unackedNeedsOwner: 1,
      }),
    );
    const band = document.getElementById('board-owner')!;
    expect(band.hidden).toBe(false);
    expect(band.querySelector('.board-band__label')?.textContent).toBe('FOR YOU');
    expect(band.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    const actionIds = [...band.querySelectorAll('[data-action-id]')].map((node) => (node as HTMLElement).dataset.actionId);
    expect(actionIds).toEqual(['notif:owner-stop:option:approve', 'notif:owner-stop:option:keep']);
    expect(band.textContent).toContain('Approve the slim contract?');
    // The machine row is in the bell panel's NEEDS GRU section, never in the band.
    expect(document.getElementById('notification-list')?.textContent).toContain('Notice machine');
    expect(band.textContent).not.toContain('Notice machine');
    // The other board groups still render below the band.
    expect(document.getElementById('board-jobs')!.compareDocumentPosition(band) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('an empty owner list is the calm clear state — never hidden, never an alarm', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [] }));
    const band = document.getElementById('board-owner')!;
    expect(band.hidden).toBe(false);
    expect(band.querySelector('.board-band__count')?.textContent).toBe('0 pending');
    expect(band.querySelector('.board-band__clear-text')?.textContent).toBe('nothing needs you');
  });

  it('seen/opened does not reduce the pending count (only an authoritative ack closes a row)', () => {
    const view = new BoardView(() => {});
    const seen = notification('seen-stop', { routing: 'needs-owner', shownAt: '2026-01-01T00:00:00.000Z' });
    view.render(snapshot({ notifications: [seen], unackedNeedsOwner: 1 }));
    // Opening the bell panel marks seen but completes nothing.
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    expect(document.getElementById('board-owner')!.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    view.render(snapshot({ notifications: [seen], unackedNeedsOwner: 1 }));
    expect(document.getElementById('board-owner')!.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    // The authoritative snapshot (ack from ANY device) is what closes it.
    view.render(snapshot({ notifications: [{ ...seen, ackedAt: '2026-01-01T00:09:00.000Z' }], unackedNeedsOwner: 0 }));
    expect(document.getElementById('board-owner')!.querySelector('.board-band__count')?.textContent).toBe('0 pending');
  });

  it('decision click: optimistic pending state, stays pending on failure (control reverts), settles only on the authoritative reply', async () => {
    const stop = notification('decide-me', { routing: 'needs-owner', kind: 'gru.owner-escalation', decision: ownerDecision() });
    const failing = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.reject(new Error('network ambiguity'))),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, failing);
    view.render(snapshot({ notifications: [stop] }));
    const band = document.getElementById('board-owner')!;
    const button = band.querySelector<HTMLButtonElement>('[data-action-id="notif:decide-me:option:approve"]')!;
    // The decision face names the question, the recommendation and the why.
    expect(band.textContent).toContain('Approve the slim contract?');
    expect(band.textContent).toContain('Gru recommends');
    expect(band.textContent).toContain('Why this needs you');
    // The do-nothing line is a full sentence, never "If you do nothing: If you
    // do nothing, …" (#570).
    expect(band.querySelector('.board-notification__if-nothing')?.textContent).toBe(
      'If you do nothing, nothing changes and the scope stays as it is.',
    );
    button.click();
    const busy = band.querySelector<HTMLButtonElement>('[data-action-id="notif:decide-me:option:approve"]')!;
    // The submission state is re-rendered from BoardView (shared by both
    // surfaces): the chosen button keeps focus (aria-disabled, never the
    // disabled property) and every other option is plain-disabled.
    expect(busy.textContent).toBe('recording “Approve the slim contract”…');
    expect(busy.getAttribute('aria-disabled')).toBe('true');
    expect(busy.disabled).toBe(false);
    expect(band.querySelector<HTMLButtonElement>('[data-action-id="notif:decide-me:option:keep"]')!.disabled).toBe(true);
    expect(band.querySelector('.board-notification__submission--submitting')?.textContent).toContain('ecording');
    busy.click(); // duplicate click on the in-flight option: no second request
    await vi.waitFor(() => expect(failing.decideNotification).toHaveBeenCalledWith('decide-me', 'approve', stop.decision, 'gru.owner-escalation', null));
    expect(failing.decideNotification).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(band.querySelector('.board-notification__submission--unconfirmed')).not.toBeNull());
    // Ambiguous transport failure → the copy must NOT claim nothing was
    // recorded (the server may have committed before the reply was lost).
    expect(band.querySelector('.board-notification__submission')?.textContent).toContain('Outcome unconfirmed');
    expect(band.querySelector('[data-action-id="notif:decide-me:option:approve"]')?.textContent).toBe('Approve the slim contract');
    // A server refusal PROVES nothing was recorded and shows the reason.
    const refused = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.reject(new BoardApiError('/decision', 400, 'bad_request', 'the request was malformed'))),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view3 = new BoardView(() => {}, refused);
    view3.render(snapshot({ notifications: [stop] }));
    const band3 = document.getElementById('board-owner')!;
    band3.querySelector<HTMLButtonElement>('[data-action-id="notif:decide-me:option:approve"]')!.click();
    await vi.waitFor(() =>
      expect(band3.querySelector('.board-notification__submission--refused')?.textContent).toContain('the request was malformed'),
    );
    expect(band3.textContent).toContain('Not recorded');
    // Success → the server's authoritative row applies; the row stays
    // visible as decided — awaiting follow-through, never "completed".
    const decidedRow = { ...stop, decidedAt: '2026-01-01T00:09:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const ok = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(decidedRow)),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view2 = new BoardView(() => {}, ok);
    view2.render(snapshot({ notifications: [stop] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('[data-action-id="notif:decide-me:option:approve"]')!.click();
    await vi.waitFor(() => expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded'));
    expect(document.getElementById('board-owner')!.textContent).toContain('awaiting follow-through');
    expect(document.getElementById('board-owner')!.querySelector('[data-action-id="notif:decide-me:option:approve"]')).toBeNull();
    // Answered: the row stays (follow-through is distinct from the choice),
    // but it is Gru's work now and leaves the owner's count.
    expect(document.getElementById('board-owner')!.querySelector('.board-band__count')?.textContent).toBe('0 pending');
    expect(document.getElementById('board-owner')!.querySelector('.board-owner__headline')?.textContent).toBe('Nothing needs you');
    expect(document.getElementById('board-owner')!.querySelector('.board-owner__answered')?.textContent).toBe('Gru is carrying out 1 answer');
  });

  it('a decided row reloaded from the snapshot renders decided with no controls, and Details survives re-renders', () => {
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, client);
    const stop = notification('decided-row', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'Full evidence line retained behind Details.',
      decision: ownerDecision(),
      decidedAt: '2026-01-01T00:09:00.000Z',
      decidedBy: 'web',
      decidedOption: 'approve',
    });
    view.render(snapshot({ notifications: [stop] }));
    const band = document.getElementById('board-owner')!;
    expect(band.textContent).toContain('Decision recorded: “Approve the slim contract” — awaiting follow-through.');
    expect(band.querySelector('[data-action-id^="notif:decided-row:option:"]')).toBeNull();
    // The answered row is still on the band, counted as Gru's work.
    expect(band.querySelector('[data-notification-id="decided-row"]')).not.toBeNull();
    expect(band.querySelector('.board-band__count')?.textContent).toBe('0 pending');
    expect(band.querySelector('.board-owner__answered')?.textContent).toBe('Gru is carrying out 1 answer');
    expect(client.decideNotification).not.toHaveBeenCalled();
    // Reload (fresh render of the same authoritative row): still decided.
    view.render(snapshot({ notifications: [stop] }));
    expect(band.textContent).toContain('Decision recorded');

    // Details: opening is a view action, never a decision; the open state
    // survives the next snapshot push.
    const details = band.querySelector<HTMLDetailsElement>('.board-notification__details')!;
    expect(details).not.toBeNull();
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
    view.render(snapshot({ notifications: [stop] }));
    expect(document.getElementById('board-owner')!.querySelector<HTMLDetailsElement>('.board-notification__details')?.open).toBe(true);
    // Follow-through resolved: the row leaves FOR YOU and its FEED copy must
    // never claim it is still awaiting completion (decision vs completion
    // stay distinct).
    view.render(snapshot({ notifications: [{ ...stop, resolvedAt: '2026-01-01T00:12:00.000Z', resolvedBy: 'gru' }] }));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const feedCard = document.getElementById('notification-list')!;
    expect(feedCard.textContent).toContain('follow-through resolved');
    expect(feedCard.textContent).not.toContain('awaiting follow-through');
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    expect(client.decideNotification).not.toHaveBeenCalled();
    expect(client.ackNotification).not.toHaveBeenCalled();
  });

  it('shows the result a follow-through closed an owner card with, on the card itself (#523)', () => {
    const view = new BoardView(() => {});
    const closed = notification('approval-closed', {
      routing: 'needs-owner',
      kind: 'owner-approval.directive-abandon',
      severity: 'error',
      title: 'Abandon directive request req-1?',
      detail: 'Gru proposes abandoning directive request req-1 as outcome-unknown.',
      decision: ownerDecision({ question: 'Abandon directive request req-1 as outcome-unknown?', options: [
        { id: 'approve', label: 'Approve', consequence: 'Closes the request as outcome-unknown.' },
        { id: 'deny', label: 'Deny', consequence: 'Nothing runs.' },
      ] }),
      decidedAt: '2026-01-01T00:09:00.000Z',
      decidedBy: 'owner',
      decidedOption: 'approve',
      resolvedAt: '2026-01-01T00:10:00.000Z',
      resolvedBy: 'gru',
      resolutionDetail: 'Not run: live_work\nlive lane process(es): lane-1 pid 4242\nqueued worker turn for job-1',
    });
    view.render(snapshot({ notifications: [closed] }));
    // A resolved card leaves the FOR YOU band (for every producer) and is read in the bell's feed.
    expect(document.getElementById('board-owner')!.querySelector('[data-notification-id="approval-closed"]')).toBeNull();
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const card = document.getElementById('notification-list')!.querySelector<HTMLElement>('[data-notification-id="approval-closed"]')!;
    // The card says what happened: the code first, then each blocker on its own line.
    expect(card.querySelector<HTMLElement>('.board-notification__result')?.textContent).toBe('Result: Not run: live_work\nlive lane process(es): lane-1 pid 4242\nqueued worker turn for job-1');
    expect(card.textContent).toContain('follow-through resolved');
    // A card without a recorded result renders no result line.
    view.render(snapshot({ notifications: [{ ...closed, resolutionDetail: null }] }));
    expect(document.querySelector('.board-notification__result')).toBeNull();
    view.render(snapshot({ notifications: [{ ...closed, resolutionDetail: undefined }] }));
    expect(document.querySelector('.board-notification__result')).toBeNull();
    // An open card never shows a result, even from a stale field.
    view.render(snapshot({ notifications: [{ ...closed, resolvedAt: null, resolvedBy: null, decidedAt: null, decidedBy: null, decidedOption: null }] }));
    expect(document.querySelector('.board-notification__result')).toBeNull();
  });

  it('board band and bell render the SAME decision question, recommendation and options', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        notifications: [notification('parity', { routing: 'needs-owner', kind: 'gru.owner-escalation', detail: 'evidence', decision: ownerDecision() })],
        unackedNeedsOwner: 1,
      }),
    );
    const band = document.getElementById('board-owner')!;
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const panel = document.getElementById('notification-list')!;
    for (const text of ['Approve the slim contract?', 'Gru recommends: Approve the slim contract.', 'Why this needs you: It changes the agreed product scope.']) {
      expect(band.textContent, `band: ${text}`).toContain(text);
      expect(panel.textContent, `bell: ${text}`).toContain(text);
    }
    expect(band.querySelectorAll('.board-notification__option-button')).toHaveLength(2);
    expect(panel.querySelectorAll('.board-notification__option-button')).toHaveLength(2);
    // The bell's copy shares the same authoritative question — never a
    // second interpretation.
    expect(panel.textContent).not.toContain('Ack');
  });

  it('a discussion-only decision carries its words into the chat about the card and opens a collapsed chat pane', async () => {
    const consoleRoot = document.createElement('div');
    consoleRoot.id = 'console';
    const fab = document.createElement('button');
    fab.id = 'gru-fab';
    const rail = document.createElement('button');
    rail.id = 'chat-rail';
    const collapseButton = document.createElement('button');
    collapseButton.id = 'chat-collapse';
    document.body.append(consoleRoot, fab, rail, collapseButton);
    const chat = {
      setPaneCollapsed: vi.fn(),
      focusComposer: vi.fn(),
      openSheet: vi.fn(),
      closeSheet: vi.fn(),
    };
    const shell = new ConsoleShell({
      root: consoleRoot,
      fab,
      rail,
      collapseButton,
      chat: chat as unknown as ConstructorParameters<typeof ConsoleShell>[0]['chat'],
      storage: null,
      matchMedia: () => ({ matches: true }),
    });
    shell.setCollapsed(true);
    const view = new BoardView(() => {}, null, null, () => shell.openChat());
    const ask = vi.fn((_text: string, _about: unknown) => Promise.resolve({ at: '2026-12-20T10:15:00.000Z' }));
    view.bindChatAsk(ask);
    view.render(
      snapshot({
        notifications: [
          notification('discuss', {
            routing: 'needs-owner',
            kind: 'gru.owner-escalation',
            title: 'Pick the payment provider',
            detail: 'evidence',
            decision: ownerDecision({ options: [], discussion: true }),
          }),
        ],
      }),
    );
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('.board-notification__discuss-text')?.textContent).toContain('conversation with Gru');
    // No invented one-click option: the card's one control is its box, out
    // from the start, and "Discuss with Gru" sends the words about the card.
    expect(band.querySelectorAll('.board-notification__option-button')).toHaveLength(0);
    expect(band.querySelector('.board-ask__toggle')).toBeNull();
    const talk = band.querySelector<HTMLElement>('.board-notification__discuss .board-ask__talk')!;
    expect(talk.hidden).toBe(false);
    const send = talk.querySelector<HTMLButtonElement>('.board-ask__send')!;
    expect(send.textContent).toBe('Discuss with Gru');
    expect(band.querySelector('.board-notification__ack')).toBeNull();
    const chatInput = document.createElement('textarea');
    chatInput.id = 'chat-input';
    document.body.append(chatInput);
    expect(shell.collapsed).toBe(true);
    // Nothing typed: nothing is sent, the chat stays shut, and the card says
    // what to do.
    send.click();
    expect(ask).not.toHaveBeenCalled();
    expect(shell.collapsed).toBe(true);
    expect(band.querySelector('.board-ask__status--problem')?.textContent).toBe('Write your question in the box first.');
    const box = band.querySelector<HTMLTextAreaElement>('.board-notification__discuss .board-ask__box')!;
    box.value = '  Stripe or Adyen — which costs less for us?  ';
    box.dispatchEvent(new Event('input'));
    band.querySelector<HTMLButtonElement>('.board-notification__discuss .board-ask__send')!.click();
    expect(ask).toHaveBeenCalledWith('Stripe or Adyen — which costs less for us?', { kind: 'notification', id: 'discuss', title: 'Pick the payment provider' });
    expect(shell.collapsed).toBe(false);
    expect(consoleRoot.classList.contains('console--chat-collapsed')).toBe(false);
    expect(document.activeElement).toBe(chatInput);
    await vi.waitFor(() => expect(band.querySelector('.board-ask__status--info')?.textContent).toContain('You asked Gru at'));
    // Sent: the draft is spent, and the card stays (it waits for a choice).
    expect(band.querySelector<HTMLTextAreaElement>('.board-notification__discuss .board-ask__box')!.value).toBe('');
    expect(band.querySelector('[data-notification-id="discuss"]')).not.toBeNull();
    chatInput.remove();
    consoleRoot.remove();
    fab.remove();
    rail.remove();
    collapseButton.remove();
  });

  it('a long diagnostic card keeps mixed case on its face and the full text behind Details', () => {
    const view = new BoardView(() => {});
    const longDetail =
      `Decisions for job job-1234567890abcdef are blocked: the SHA ` +
      `a40e6a963f8c2b1d4e5f60718293a4b5c6d7e8f9 does not match the recorded head, ` +
      `and /home/tester/.gru-command/captures/ops-sweep-20261009T000000Z/manifest.json is missing. ` +
      'No replay was attempted; the lane stays stopped until the cause is addressed.';
    view.render(
      snapshot({
        notifications: [notification('long', { routing: 'action-required', kind: 'supervision.provider-wall.a1.auth', detail: longDetail })],
      }),
    );
    const card = document.querySelector<HTMLElement>('[data-notification-id="long"]')!;
    // The face does NOT show the wall of prose; the full text is inside Details.
    expect(card.querySelector('.board-notification__context')).toBeNull();
    const detailText = card.querySelector('.board-notification__detail-text')?.textContent;
    expect(detailText).toBe(longDetail);
    expect(card.querySelector('.board-notification__detail-kind')?.textContent).toBe('kind: supervision.provider-wall.a1.auth');
    expect(card.querySelector('.board-notification__meta')?.textContent).not.toContain('blocked');
    // A short detail renders verbatim on the face (metadata stays separate).
    view.render(snapshot({ notifications: [notification('short', { routing: 'fyi', detail: 'Automatic recovery watching the route.' })] }));
    const shortCard = document.querySelector<HTMLElement>('[data-notification-id="short"]')!;
    expect(shortCard.querySelector('.board-notification__context')?.textContent).toBe('Automatic recovery watching the route.');
    expect(shortCard.querySelector('.board-notification__details')).toBeNull();
  });

  // ---- Book of Lessons proposals (owner decision 2026-10-07) ----
  const lessonChange = (slug: string, body: string, extra: Record<string, unknown> = {}) => ({
    slug,
    body,
    recurred: 1,
    tags: [] as string[],
    previousBody: null,
    previousRecurred: null,
    previousTags: null,
    ...extra,
  });
  function proposalReview(overrides: Record<string, unknown> = {}) {
    return {
      id: 'prop-1',
      createdAt: '2026-01-01T00:00:00.000Z',
      notificationId: 'lp-1',
      entries: 2,
      throughSeq: 9,
      chapters: [
        {
          slug: 'ops',
          title: { before: 'Ops', after: 'Ops' },
          retired: false,
          summary: { before: 'Restart discipline.', after: 'Restart discipline.' },
          tags: { before: ['ops'], after: ['ops'] },
          added: [lessonChange('close-shell', 'Close the shell first.\nThen restart.')],
          changed: [
            lessonChange('drain', 'Drain before a roll.', { recurred: 3, previousBody: 'Drain.', previousRecurred: 2, previousTags: [] }),
          ],
          removed: [],
          provenanceTrimmed: 4,
          bodiesTrimmed: 0,
        },
      ],
      index: [],
      decision: null,
      recovery: null,
      ...overrides,
    };
  }
  const proposalNotice = notification('lp-1', {
    routing: 'needs-owner',
    kind: 'lessons.proposal',
    title: 'Book of Lessons: 2 lesson changes proposed',
  });
  const flush = async () => {
    for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
  };
  const decided = (id: string, decision: 'accept' | 'reject') =>
    Promise.resolve({ id, decision: decision === 'accept' ? 'accepted' : 'rejected' });
  function proposalClient(decide: (id: string, decision: 'accept' | 'reject') => Promise<unknown> = decided, review = proposalReview()) {
    return {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      getLessonProposal: vi.fn(() => Promise.resolve(review)),
      decideLessonProposal: vi.fn(decide),
      wake: vi.fn(),
    } as unknown as import('../lib/board-client.js').BoardClient & {
      getLessonProposal: ReturnType<typeof vi.fn>;
      decideLessonProposal: ReturnType<typeof vi.fn>;
      wake: ReturnType<typeof vi.fn>;
    };
  }
  /** "See what changes": the review opens in a sheet over the board. */
  function openReview(): HTMLDialogElement {
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-lessons__see')!.click();
    return document.querySelector<HTMLDialogElement>('dialog.board-lessons-sheet')!;
  }
  const reviewSheet = (): HTMLDialogElement | null => document.querySelector<HTMLDialogElement>('dialog.board-lessons-sheet');
  /** Each lesson card in the sheet, as the owner reads it. */
  const lessonCards = () =>
    [...reviewSheet()!.querySelectorAll<HTMLElement>('.board-lessons__lesson')].map((node) => ({
      kind: node.dataset.lessonKind,
      badges: [...node.querySelectorAll('.board-lessons__badge')].map((badge) => badge.textContent),
      name: node.querySelector('.board-lessons__lesson-name')?.textContent,
      why: node.querySelector('.board-lessons__why')?.textContent,
      added: [...node.querySelectorAll('.board-lessons__text ins')].map((part) => part.textContent),
      removed: [...node.querySelectorAll('.board-lessons__text del')].map((part) => part.textContent),
      text: node.querySelector('.board-lessons__text')?.textContent,
      labels: node.querySelector('.board-lessons__labels')?.textContent ?? null,
    }));
  /** One-line changes (descriptions, table-of-contents lines, renames) under a chapter heading. */
  const chapterLines = (slug: string) =>
    [...reviewSheet()!.querySelectorAll<HTMLElement>(`[data-chapter="${slug}"] .board-lessons__chapter-head > .board-lessons__line, [data-chapter="${slug}"] .board-lessons__chapter-head > .board-lessons__labels`)]
      .map((line) => line.textContent);

  it('lesson proposal row: the card says what kind of change, the sheet shows the exact text; a decision stays pending until the snapshot resolves it', async () => {
    const client = proposalClient(decided);
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    // Until the review is read, the static copy says what each choice does.
    expect(band.textContent).toContain('Accept writes these changes into the Book of Lessons');
    // No generic Ack on the proposal row: the real controls are the review
    // and Accept all / Reject all (the action-id family is
    // `owner-proposal:<id>`).
    expect(band.querySelector('.board-owner__accept')).not.toBeNull();
    expect(band.querySelector('.board-owner__reject')).not.toBeNull();
    expect(band.querySelector('[data-action-id^="owner-ack:"]')).toBeNull();
    await flush();
    // Read on its own: the card names the kind of change before anything is opened.
    const card = band.querySelector<HTMLElement>('[data-proposal-id="lp-1"]')!;
    expect(card.querySelector('.board-lessons__headline')?.textContent).toBe('Gru wants to add 1 lesson and update 1');
    expect([...card.querySelectorAll('.board-lessons__count')].map((chip) => chip.textContent)).toEqual(['+ 1 new', '✎ 1 updated', '− 0 removed']);
    expect(card.querySelector('.board-lessons__check')?.textContent).toBe('Nothing unusual: every change is a new lesson or an update.');
    expect([card.querySelector('.board-owner__accept')?.textContent, card.querySelector('.board-owner__reject')?.textContent]).toEqual(['✓ Accept all', '✕ Reject all']);
    const sheet = openReview();
    expect(sheet.open).toBe(true);
    expect(lessonCards()).toEqual([
      { kind: 'new', badges: ['New'], name: 'Close shell', why: 'New · seen once.', added: [], removed: [], text: 'Close the shell first.\nThen restart.', labels: null },
      {
        kind: 'updated',
        badges: ['Reworded'],
        name: 'Drain',
        why: 'Seen again, now 3 times. Mostly rewritten',
        added: [' before a roll'],
        removed: [],
        text: 'Drain.',
        labels: null,
      },
    ]);
    // Mostly rewritten: before and after side by side, the new words marked.
    expect([...sheet.querySelectorAll('.board-lessons__pair .board-lessons__side')].map((side) => side.textContent)).toEqual([
      'BeforeDrain.',
      'AfterDrain before a roll.',
    ]);
    expect(sheet.textContent).toContain('Housekeeping: 4 old source notes (which journal note a lesson came from) are dropped to save space.');
    band.querySelector<HTMLButtonElement>('[data-action-id="owner-proposal:lp-1"]')!.click();
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept');
    expect(document.getElementById('board-owner')!.querySelector('[data-action-id="owner-proposal:lp-1"]')).not.toBeNull();
    view.render(snapshot({ notifications: [{ ...proposalNotice, resolvedAt: '2026-01-01T00:09:00.000Z' }] }));
    expect(document.getElementById('board-owner')!.querySelector('[data-action-id="owner-proposal:lp-1"]')).toBeNull();
    // The snapshot that closes the row closes its review too.
    expect(sheet.open).toBe(false);
    expect(client.getLessonProposal).toHaveBeenCalledTimes(1);
  });

  it('Gru’s one-sentence summary of the update speaks on the card and atop the review — and nothing stands in for a missing one', async () => {
    const said = 'Minions learn to close the shell before a restart.';
    const view = new BoardView(() => {}, proposalClient(decided, proposalReview({ overview: said })));
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const card = document.getElementById('board-owner')!.querySelector<HTMLElement>('[data-proposal-id="lp-1"]')!;
    expect(card.querySelector('.board-lessons__overview')?.textContent).toBe(`🧠Gru: ${said}`);
    expect(card.querySelector('.board-lessons__overview .board-notification__gru-bubble')).not.toBeNull();
    const sheet = openReview();
    expect(sheet.querySelector('.board-lessons-sheet__top .board-lessons__overview')?.textContent).toBe(`🧠Gru: ${said}`);
    for (const overview of [null, undefined, '  ']) {
      const quiet = new BoardView(() => {}, proposalClient(decided, proposalReview({ overview })));
      quiet.render(snapshot({ notifications: [proposalNotice] }));
      await flush();
      expect(document.getElementById('board-owner')!.querySelector('.board-lessons__tally'), String(overview)).not.toBeNull();
      expect(document.getElementById('board-owner')!.querySelector('.board-lessons__overview'), String(overview)).toBeNull();
    }
  });

  /** A review with every kind of card: writer changes (choices) and cap side effects (none). */
  function choicesReview(overrides: Record<string, unknown> = {}) {
    const cut = ' … [trimmed to fit the chapter cap]';
    return proposalReview({
      chapters: [
        {
          slug: 'ops',
          title: { before: 'Ops', after: 'Ops' },
          retired: false,
          summary: { before: 'Restart discipline.', after: 'Restart discipline.' },
          tags: { before: ['ops'], after: ['ops'] },
          added: [lessonChange('close-shell', 'Close the shell first.', { byWriter: true })],
          changed: [
            lessonChange('drain', 'Drain the queue before a roll.', { recurred: 3, previousBody: 'Drain.', previousRecurred: 2, previousTags: [], byWriter: true }),
            lessonChange('gate-greps', `Check each gate against the page${cut}`, { previousBody: 'Check each gate against the page, not the source.', previousRecurred: 1, previousTags: [], byWriter: false }),
          ],
          removed: [{ slug: 'old-note', body: 'An old note the cap drops.', recurred: 1, tags: [], reason: 'cap' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 1,
        },
        {
          slug: 'model-policy',
          title: { before: 'Model policy', after: 'Model policy' },
          retired: true,
          summary: { before: 'Which model does what.', after: '' },
          tags: { before: [], after: [] },
          added: [],
          changed: [],
          removed: [{ slug: 'sol-for-silas', body: 'Silas runs on Sol.', recurred: 1, tags: [], reason: 'retired' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
      ],
      // The server names what may be dropped; the board offers only these.
      choices: ['model-policy', 'ops/close-shell', 'ops/drain'],
      ...overrides,
    });
  }
  const keepDropOf = (key: string, side: 'keep' | 'drop'): HTMLButtonElement =>
    reviewSheet()!.querySelector<HTMLButtonElement>(`.board-lessons__keep-drop-${side}[data-change-key="${key}"]`)!;

  it('Keep / Drop: the writer’s changes are choices, side effects of the size limit say why not; Save my choices sends exactly the drops', async () => {
    const client = proposalClient(decided, choicesReview());
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const sheet = openReview();
    const choosable = [...sheet.querySelectorAll<HTMLElement>('.board-lessons__keep-drop-keep')].map((button) => button.dataset.changeKey);
    expect(choosable).toEqual(['ops/close-shell', 'ops/drain', 'model-policy']);
    expect([...sheet.querySelectorAll('.board-lessons__keep-drop-keep')].every((button) => button.getAttribute('aria-pressed') === 'true')).toBe(true);
    // The cut and the cap removal explain themselves instead.
    expect([...sheet.querySelectorAll('.board-lessons__forced')]).toHaveLength(2);
    // Nothing dropped: no Save my choices anywhere.
    expect(document.querySelector('.board-lessons__keep')).toBeNull();
    keepDropOf('ops/close-shell', 'drop').click();
    keepDropOf('model-policy', 'drop').click();
    const card = document.getElementById('board-owner')!.querySelector<HTMLElement>('[data-proposal-id="lp-1"]')!;
    expect(card.querySelector('.board-lessons__choice--keep')?.textContent).toBe('✓ Save my choicesWrites everything except the 2 changes you dropped, which stay as they are.');
    expect(sheet.querySelector('.board-lessons-sheet__hint')?.textContent).toBe('Dropping 2 changes. Save my choices writes everything else. Keep all again');
    expect(sheet.querySelector('[data-lesson-kind="new"]')?.textContent).toContain('Dropped: this lesson will not be added.');
    expect(sheet.querySelector('[data-chapter="model-policy"]')?.textContent).toContain('Dropped: the chapter stays in the book, with all its lessons.');
    // Keep all again, then drop one, then save.
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__reset')!.click();
    expect(document.querySelector('.board-lessons__keep')).toBeNull();
    keepDropOf('ops/drain', 'drop').click();
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-lessons__keep')!.click();
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledTimes(1);
    expect(client.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept', ['ops/drain']);
    expect(document.getElementById('board-owner')!.querySelector('[role="alert"]')?.textContent).toBe('Your choices are recorded; the board is refreshing.');
    // Recorded: Accept all and Reject all are locked, and the choices can no longer change.
    expect([...document.getElementById('board-owner')!.querySelectorAll<HTMLButtonElement>('.board-owner__accept, .board-owner__reject')].every((button) => button.disabled)).toBe(true);
  });

  it('an unconfirmed Save my choices locks the choices and retries exactly the same drops; an overflow refusal frees them with the server’s words', async () => {
    const { BoardApiError } = await import('../lib/board-client.js');
    const calls: unknown[][] = [];
    const outcomes: Array<() => Promise<unknown>> = [
      () => Promise.reject(new TypeError('fetch failed')),
      () => Promise.reject(new BoardApiError('/api/lessons/proposal/prop-1/accept', 409, 'proposal_overflow',
        'nothing was written — with your choices “Drain” in “Ops” would be cut short, which the review did not show. Drop another change in that chapter, or accept all')),
    ];
    const client = proposalClient((...args: unknown[]) => {
      calls.push(args);
      return outcomes.shift()!();
    }, choicesReview());
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const sheet = openReview();
    keepDropOf('ops/close-shell', 'drop').click();
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-lessons__keep')!.click();
    await flush();
    expect(calls).toEqual([['prop-1', 'accept', ['ops/close-shell']]]);
    // The reload found nothing recorded: the choices are free again (#277),
    // and the owner's current Keep / Drop is what a new save sends.
    expect(keepDropOf('ops/drain', 'drop').disabled).toBe(false);
    keepDropOf('ops/drain', 'drop').click();
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-lessons__keep')!.click();
    await flush();
    expect(calls[1]).toEqual(['prop-1', 'accept', ['ops/close-shell', 'ops/drain']]);
    const alert = document.getElementById('board-owner')!.querySelector('[role="alert"]')?.textContent;
    expect(alert).toBe('Nothing was written — with your choices “Drain” in “Ops” would be cut short, which the review did not show. Drop another change in that chapter, or accept all.');
    // Refused before anything was recorded: the review stays, every choice is open.
    expect(sheet.textContent).toContain('Close the shell first.');
    expect(keepDropOf('ops/drain', 'keep').disabled).toBe(false);
    expect(sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-owner__accept')!.disabled).toBe(false);
  });

  it('a "Save my choices" recorded elsewhere says how many changes were dropped, and only Save my choices can finish it', async () => {
    // As a real server sends it once recorded: the review is the plan being
    // written (the dropped rewording of `drain` is no longer listed), and
    // nothing is left to choose.
    const written = choicesReview({
      choices: [],
      decision: { kind: 'accepted', at: '2026-01-01T00:05:00.000Z', dropped: ['ops/drain'] },
    });
    const ops = written.chapters[0]!;
    written.chapters[0] = { ...ops, changed: ops.changed.filter((lesson: { slug: string }) => lesson.slug !== 'drain') };
    const client = proposalClient(decided, written);
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')?.textContent).toBe('Your choices are recorded but not finished — press Save my choices to finish it.');
    expect(band.querySelector('.board-lessons__choice--keep')?.textContent).toBe('✓ Save my choicesWrites everything except the 1 change you dropped, which stays as it is.');
    const keep = band.querySelector<HTMLButtonElement>('.board-lessons__keep')!;
    expect([keep.disabled, band.querySelector<HTMLButtonElement>('.board-owner__accept')!.disabled, band.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled])
      .toEqual([false, true, true]);
    const sheet = openReview();
    expect(sheet.querySelector('.board-lessons-sheet__hint')?.textContent).toBe('Your choices are recorded: 1 change dropped. This review shows what will be written.');
    expect(sheet.querySelector('.board-lessons__keep-drop')).toBeNull(); // nothing left to choose
    keep.click();
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept', ['ops/drain']);
    expect(sheet.open).toBe(true);
  });

  it('a server that names no choices gets no Keep / Drop — a drop it would ignore is never sent', async () => {
    const view = new BoardView(() => {}, proposalClient(decided, choicesReview({ choices: undefined })));
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const sheet = openReview();
    expect(sheet.querySelector('.board-lessons__keep-drop')).toBeNull();
    expect(document.querySelector('.board-lessons__keep')).toBeNull();
    expect(sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-owner__accept')!.disabled).toBe(false);
  });

  it('a cut lesson shows the text the cut loses, struck after the cut mark', async () => {
    const cut = ' … [trimmed to fit the chapter cap]';
    const view = new BoardView(() => {}, proposalClient(decided, proposalReview({
      chapters: [{
        slug: 'ops', title: { before: 'Ops', after: 'Ops' }, retired: false,
        summary: { before: 'x', after: 'x' }, tags: { before: [], after: [] },
        added: [lessonChange('drain', `Drain the queue,${cut}`, { byWriter: true, fullBody: 'Drain the queue, then wait for every job.' })],
        changed: [], removed: [], provenanceTrimmed: 0, bodiesTrimmed: 1,
      }],
    })));
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const text = openReview().querySelector('.board-lessons__lesson .board-lessons__text')!;
    expect(text.textContent).toBe('Drain the queue,✂ cut here to fit then wait for every job.');
    expect(text.querySelector('del.board-lessons__lost')?.textContent).toBe(' then wait for every job.');
  });

  it('a snapshot push keeps the review open, its text loaded, and an in-flight decision locked on the card and in the sheet', async () => {
    let finish: () => void = () => {};
    const client = proposalClient(
      (id) => new Promise((resolve) => { finish = () => resolve({ id, decision: 'accepted' }); }),
    );
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    const sheet = openReview();
    await flush();
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__actions .board-owner__accept')!.click();
    await flush();
    // An unrelated push re-renders everything.
    view.render(snapshot({ notifications: [proposalNotice, notification('other', { routing: 'fyi' })] }));
    const band = document.getElementById('board-owner')!;
    expect(reviewSheet()).toBe(sheet);
    expect(sheet.open).toBe(true);
    expect(sheet.textContent).toContain('Close the shell first.');
    for (const surface of [band, sheet]) {
      const accept = surface.querySelector<HTMLButtonElement>('.board-owner__accept')!;
      expect([accept.textContent, accept.disabled]).toEqual(['accepting…', true]);
      const reject = surface.querySelector<HTMLButtonElement>('.board-owner__reject')!;
      expect(reject.disabled).toBe(true);
      reject.click();
    }
    expect(client.decideLessonProposal).toHaveBeenCalledTimes(1);
    expect(client.getLessonProposal).toHaveBeenCalledTimes(1);
    finish();
  });

  it('a refused decision says why; a network failure says it is unconfirmed; both keep the row and its controls', async () => {
    const { BoardApiError } = await import('../lib/board-client.js');
    const failures: unknown[] = [
      new BoardApiError('/api/lessons/proposal/prop-1/accept', 409, 'proposal_stale', 'the Book of Lessons changed since this proposal was made'),
      new TypeError('fetch failed'),
    ];
    const client = proposalClient(() => Promise.reject(failures.shift()));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    let band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')?.textContent).toBe(
      'Not applied — the Book of Lessons changed since this proposal was made. A fresh proposal will follow.',
    );
    expect(band.querySelector<HTMLButtonElement>('.board-owner__accept')!.disabled).toBe(false);
    band.querySelector<HTMLButtonElement>('.board-owner__reject')!.click();
    await flush();
    band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t confirm the decision (fetch failed)');
    expect(band.querySelector('[data-action-id="owner-proposal:lp-1"]')).not.toBeNull();
  });

  it('the review names summary and tag changes, every removed lesson with its text, and retired chapters plainly', async () => {
    const review = proposalReview({
      chapters: [
        {
          slug: 'ops',
          title: { before: 'Ops', after: 'Ops' },
          retired: false,
          summary: { before: 'Restart discipline.', after: 'Restart and roll discipline.' },
          tags: { before: ['ops'], after: ['ops', 'roll'] },
          added: [],
          changed: [lessonChange('drain', 'Drain before a roll.', { recurred: 2, tags: ['roll'], previousBody: 'Drain before a roll.', previousRecurred: 1, previousTags: [] })],
          removed: [{ slug: 'drop-me', body: 'A lesson the cap removes.', recurred: 1, tags: [], reason: 'cap' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
        {
          slug: 'model-policy',
          title: { before: 'Model policy', after: 'Model policy' },
          retired: true,
          summary: { before: 'Which model does what.', after: '' },
          tags: { before: ['models'], after: [] },
          added: [],
          changed: [],
          removed: [{ slug: 'sol-for-silas', body: 'Silas runs on Sol.', recurred: 1, tags: [], reason: 'retired' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
      ],
    });
    const view = new BoardView(() => {}, proposalClient(decided, review));
    view.render(snapshot({ notifications: [proposalNotice] }));
    openReview();
    await flush();
    expect(chapterLines('ops')).toEqual(['Description:Restart and roll discipline.', 'Chapter labels:+ roll']);
    expect(reviewSheet()!.querySelector('[data-chapter="ops"] .board-lessons__line ins')?.textContent).toBe('and roll ');
    expect(chapterLines('model-policy')).toEqual(['Description removed:Which model does what.', 'Labels:models']);
    expect(reviewSheet()!.querySelector('[data-chapter="model-policy"] .board-lessons__badge')?.textContent).toBe('Chapter removed');
    expect(lessonCards().map(({ kind, badges, name, why, text, labels }) => ({ kind, badges, name, why, text, labels }))).toEqual([
      { kind: 'updated', badges: ['Seen again'], name: 'Drain', why: 'Same wording · Seen again, now twice. ', text: 'Drain before a roll.', labels: 'Labels:+ roll' },
      { kind: 'removed', badges: ['Removed'], name: 'Drop me', why: 'Removed to make room: the chapter is full. Seen once before.', text: 'A lesson the cap removes.', labels: null },
      { kind: 'removed', badges: ['Removed'], name: 'Sol for silas', why: 'Removed with its chapter. Seen once before.', text: 'Silas runs on Sol.', labels: null },
    ]);
    // The card warns about what goes before anything is opened.
    const checks = [...document.getElementById('board-owner')!.querySelectorAll('.board-lessons__check-list li')].map((item) => item.textContent);
    expect(checks).toEqual(['2 lessons would be removed.', 'A whole chapter would go: “Model policy”.']);
  });

  it('the archive record is explained wherever it appears — added, changed and removed — with its body and tags (R7-08)', async () => {
    const ARCHIVE = 'archived-provenance';
    const archiveBody = 'Lessons trimmed at the chapter cap; provenance retained so the journal remains the ground truth.';
    const explained = 'Archive record (where dropped lessons came from)';
    const review = proposalReview({
      chapters: [
        {
          slug: 'ops',
          title: { before: 'Ops', after: 'Ops' },
          retired: false,
          summary: { before: 'Restart discipline.', after: 'Restart discipline.' },
          tags: { before: ['ops'], after: ['ops'] },
          added: [lessonChange(ARCHIVE, archiveBody, { tags: ['archived'] })],
          changed: [],
          removed: [{ slug: 'drop-me', body: 'A lesson the cap removes.', recurred: 1, tags: [], reason: 'cap' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
        {
          slug: 'rounds',
          title: { before: 'Rounds', after: 'Rounds' },
          retired: false,
          summary: { before: 'Review rounds.', after: 'Review rounds.' },
          tags: { before: [], after: [] },
          added: [],
          changed: [lessonChange(ARCHIVE, `${archiveBody} Merged.`, { tags: ['archived', 'rounds'], previousBody: archiveBody, previousRecurred: 1, previousTags: ['archived'] })],
          removed: [],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
        {
          slug: 'model-policy',
          title: { before: 'Model policy', after: 'Model policy' },
          retired: true,
          summary: { before: 'Which model does what.', after: '' },
          tags: { before: ['models'], after: [] },
          added: [],
          changed: [],
          removed: [{ slug: ARCHIVE, body: archiveBody, recurred: 2, tags: ['archived'], reason: 'retired' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
      ],
    });
    const view = new BoardView(() => {}, proposalClient(decided, review));
    view.render(snapshot({ notifications: [proposalNotice] }));
    openReview();
    await flush();
    expect(lessonCards().map(({ badges, name, text, labels }) => [badges, name, text, labels])).toEqual([
      [['New'], explained, archiveBody, 'Labels:archived'],
      [['Removed'], 'Drop me', 'A lesson the cap removes.', null],
      [['Reworded'], explained, `${archiveBody} Merged.`, 'Labels:+ rounds'],
      [['Removed'], explained, archiveBody, 'Labels:archived'],
    ]);
    // The internal slug never stands alone as a label.
    expect(reviewSheet()!.textContent).not.toContain(ARCHIVE);
  });

  it('band Accept and band Reject reach the real client’s exact decision endpoints', async () => {
    const { BoardClient } = await import('../lib/board-client.js');
    const calls: string[] = [];
    const fetchImpl = (async (path: string, init?: { method?: string }) => {
      if (path.startsWith('/api/lessons/')) calls.push(`${init?.method ?? 'GET'} ${path}`);
      const decision = /\/api\/lessons\/proposal\/([^/]+)\/(accept|reject)$/u.exec(path);
      const body = path === '/api/lessons/proposal'
        ? proposalReview()
        : { id: decision?.[1], decision: decision?.[2] === 'accept' ? 'accepted' : 'rejected' };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = new BoardClient({ token: 't', host: 'localhost', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} } as never);
    const first = new BoardView(() => {}, client);
    first.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(calls).toEqual(['GET /api/lessons/proposal', 'POST /api/lessons/proposal/prop-1/accept']);
    calls.length = 0;
    const secondReview = { ...proposalReview(), id: 'prop-2', notificationId: 'lp-2' };
    (client as unknown as { getLessonProposal: () => Promise<unknown> }).getLessonProposal = async () => {
      calls.push('GET /api/lessons/proposal');
      return secondReview;
    };
    const second = new BoardView(() => {}, client);
    second.render(snapshot({ notifications: [{ ...proposalNotice, id: 'lp-2' }] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__reject')!.click();
    await flush();
    expect(calls).toEqual(['GET /api/lessons/proposal', 'POST /api/lessons/proposal/prop-2/reject']);
  });

  it('the review names renames, new chapters, recurrence moves and every table-of-contents entry the Accept changes', async () => {
    const review = proposalReview({
      chapters: [
        {
          slug: 'ops',
          title: { before: 'Ops', after: 'Operations' },
          retired: false,
          summary: { before: 'Restart discipline.', after: 'Restart discipline.' },
          tags: { before: ['ops'], after: ['ops'] },
          added: [],
          changed: [lessonChange('drain', 'Drain first.', { recurred: 4, previousBody: 'Drain first.', previousRecurred: 3, previousTags: [] })],
          removed: [],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
        {
          slug: 'fresh',
          title: { before: null, after: 'Fresh ground' },
          retired: false,
          summary: { before: null, after: 'Brand new.' },
          tags: { before: [], after: ['new'] },
          added: [lessonChange('first', 'The first lesson.')],
          changed: [],
          removed: [],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
      ],
      index: [
        { slug: 'fresh', before: null, after: { summary: 'Brand new.', tags: ['new'] } },
        { slug: 'gone', before: { summary: 'Old chapter.', tags: ['old'] }, after: null },
        { slug: 'untouched', before: { summary: 'Was this.', tags: ['a'] }, after: { summary: 'Now this.', tags: ['a', 'b'] } },
        { slug: 'ops', before: { summary: 'Restart discipline.', tags: ['ops'] }, after: { summary: 'Restart disc…', tags: ['ops'] } },
      ],
    });
    const view = new BoardView(() => {}, proposalClient(decided, review));
    view.render(snapshot({ notifications: [proposalNotice] }));
    openReview();
    await flush();
    const sheet = reviewSheet()!;
    expect(sheet.querySelector('[data-chapter="ops"] .board-lessons__chapter-name')?.textContent).toBe('Operations');
    expect(sheet.querySelector('[data-chapter="ops"] .board-lessons__badge')?.textContent).toBe('Renamed');
    // The table-of-contents line differs from the description (its cap cut it): shown, and flagged.
    expect(chapterLines('ops')).toEqual(['Was called:Ops', 'Table of contents (used to match lessons to jobs):Restart discipline.disc…✂ cut short to fit']);
    expect(sheet.querySelector('[data-chapter="fresh"] .board-lessons__badge')?.textContent).toBe('New chapter');
    // The new chapter's own lines already say what its table-of-contents entry says.
    expect(chapterLines('fresh')).toEqual(['Description:Brand new.', 'Chapter labels:+ new']);
    expect(lessonCards().map(({ badges, name, why }) => [badges, name, why])).toEqual([
      [['Seen again'], 'Drain', 'Same wording · Seen again, now 4 times. '],
      [['New'], 'First', 'New · seen once.'],
    ]);
    const tocOnly = [...sheet.querySelectorAll('.board-lessons__chapter--toc .board-lessons__toc-entry')].map((entry) => entry.textContent);
    expect(tocOnly).toEqual([
      'GoneTable of contents (used to match lessons to jobs):Old chapter.Table-of-contents labels:old',
      'UntouchedTable of contents (used to match lessons to jobs):WasNow this.Table-of-contents labels:+ b',
    ]);
    expect([...document.getElementById('board-owner')!.querySelectorAll('.board-lessons__check-list li')].map((item) => item.textContent)).toEqual([
      'Renamed: “Ops” → “Operations”.',
      '1 table-of-contents line minions read would be cut short (for example “Restart disc…”).',
    ]);
  });

  it('a recorded-but-unfinished decision (202) says so and locks the opposite choice — a blocked one too', async () => {
    const outcomes: Array<() => Promise<unknown>> = [
      () => Promise.resolve({ id: 'prop-1', decision: 'accepted', incomplete: true, detail: 'the notice could not be resolved' }),
      // A recovery conflict after recording is "recorded but blocked" (202), never a refusal.
      () => Promise.resolve({
        id: 'prop-1',
        decision: 'rejected',
        incomplete: true,
        detail: 'the Reject is recorded but blocked: INDEX.md changed',
      }),
    ];
    const client = proposalClient(() => outcomes.shift()!());
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    let band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')?.textContent).toBe(
      'Your Accept is recorded, but finishing it hit a problem (the notice could not be resolved). Press Accept again to finish it.',
    );
    expect([band.querySelector<HTMLButtonElement>('.board-owner__accept')!.disabled, band.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled])
      .toEqual([false, true]);
    expect(band.querySelector('[data-action-id="owner-proposal:lp-1"]')).not.toBeNull();
    // A second view (fresh state) whose Reject is recorded but blocked.
    const second = new BoardView(() => {}, client);
    second.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__reject')!.click();
    await flush();
    band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')?.textContent).toBe(
      'Your Reject is recorded, but finishing it hit a problem (the Reject is recorded but blocked: INDEX.md changed). Press Reject again to finish it.',
    );
    expect([band.querySelector<HTMLButtonElement>('.board-owner__accept')!.disabled, band.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled])
      .toEqual([true, false]);
  });

  it('a decision that finds the proposal gone is an unknown outcome — never "Not applied" — and the board refreshes', async () => {
    const { BoardApiError } = await import('../lib/board-client.js');
    const client = proposalClient(() => Promise.reject(new BoardApiError('/api/lessons/proposal/prop-1/accept', 404, 'proposal_none', 'no lesson proposal is pending')));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    const alert = document.getElementById('board-owner')!.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert).toContain('This proposal is no longer pending — it may already have been decided');
    expect(alert).not.toContain('Not applied');
    expect(client.wake).toHaveBeenCalledTimes(1);
  });

  it('the review names what removals take away: tags, a retired chapter’s summary and tags, left-out lessons', async () => {
    const review = proposalReview({
      chapters: [
        {
          slug: 'model-policy',
          title: { before: 'Model policy', after: 'Model policy' },
          retired: true,
          summary: { before: 'Which model does what.', after: '' },
          tags: { before: ['models', 'routing'], after: [] },
          added: [],
          changed: [],
          removed: [{ slug: 'sol-for-silas', body: 'Silas runs on Sol.', recurred: 2, tags: ['silas'], reason: 'retired' }],
          provenanceTrimmed: 0,
          bodiesTrimmed: 0,
        },
        {
          slug: 'ops',
          title: { before: null, after: 'Ops' },
          retired: false,
          summary: { before: null, after: 'Ops.' },
          tags: { before: [], after: ['ops'] },
          added: [lessonChange('kept', 'Kept lesson.')],
          changed: [],
          removed: [{ slug: 'left-out', body: 'An incoming lesson the cap left out.', recurred: 1, tags: ['cap'], reason: 'discarded' }],
          provenanceTrimmed: 21,
          bodiesTrimmed: 0,
        },
      ],
      index: [{ slug: 'model-policy', before: { summary: 'Which model does what.', tags: ['models', 'routing'] }, after: null }],
    });
    const view = new BoardView(() => {}, proposalClient(decided, review));
    view.render(snapshot({ notifications: [proposalNotice] }));
    openReview();
    await flush();
    // The retired chapter's description and labels go; its table-of-contents
    // entry says the same, so it is not repeated.
    expect(chapterLines('model-policy')).toEqual(['Description removed:Which model does what.', 'Labels:modelsrouting']);
    expect(lessonCards().map(({ badges, name, why, labels }) => [badges, name, why, labels])).toEqual([
      [['Removed'], 'Sol for silas', 'Removed with its chapter. Seen twice before.', 'Labels:silas'],
      [['New'], 'Kept', 'New · seen once.', null],
      [['Left out'], 'Left out', 'New, but left out: the chapter is full. Seen once.', 'Labels:cap'],
    ]);
    expect(reviewSheet()!.textContent).toContain('Housekeeping: 21 old source notes');
    expect([...document.getElementById('board-owner')!.querySelectorAll('.board-lessons__check-list li')].map((item) => item.textContent)).toEqual([
      '1 lesson would be removed.',
      '1 new lesson is left out because the chapter is full.',
      'A whole chapter would go: “Model policy”.',
    ]);
  });

  it('the bell only points to For You — no review, no decision there; "Go to For You" lands on the band row', async () => {
    const client = proposalClient();
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const reads = client.getLessonProposal.mock.calls.length; // the band card's own read
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const bell = document.getElementById('notification-list')!;
    const pointer = bell.querySelector('.board-owner__row--pointer')!;
    expect(pointer.textContent).toContain('Book of Lessons: 2 lesson changes proposed');
    expect(pointer.textContent).toContain('Review the changes and decide in FOR YOU');
    expect(pointer.querySelector('.board-owner__pointer-text')?.classList.contains('lbl')).toBe(false);
    expect(bell.querySelector('.board-owner__accept, .board-owner__reject, .board-lessons__see')).toBeNull();
    pointer.querySelector<HTMLButtonElement>('.board-owner__goto')!.click();
    expect(document.getElementById('notification-panel')!.hidden).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('board-owner')!.querySelector('.board-lessons__see'));
    await flush();
    expect(client.getLessonProposal.mock.calls.length).toBe(reads);
    expect(client.decideLessonProposal).not.toHaveBeenCalled();
  });

  it('proposal prose and the pointer are readable mixed-case text, never the uppercase label treatment (R1)', async () => {
    const detailed = {
      ...proposalNotice,
      detail: 'Two lessons changed in the execution chapter — review the exact before/after text.',
    };
    const client = proposalClient();
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [detailed] }));
    const band = document.getElementById('board-owner')!;
    // Until the review is read, the detail is readable prose in its own readable class...
    const context = band.querySelector('.board-owner__context')!;
    expect(context.textContent).toContain('Two lessons changed');
    expect(context.classList.contains('lbl')).toBe(false);
    // ...and the short metadata line carries ONLY the timestamp + state.
    const meta = band.querySelector('.board-owner__meta')!;
    expect(meta.classList.contains('lbl')).toBe(true);
    expect(meta.textContent).toContain('owner decision owed');
    expect(meta.textContent).not.toContain('Two lessons changed');
    // The consequence line stays readable prose too.
    expect(band.querySelector('.board-lessons__consequence')!.classList.contains('lbl')).toBe(false);
    // Read: the story, the checks and every consequence stay readable prose.
    await flush();
    for (const selector of ['.board-owner__context', '.board-lessons__check', '.board-lessons__consequence']) {
      const node = band.querySelector(selector)!;
      expect(node.classList.contains('lbl'), selector).toBe(false);
    }
    // The review body (the lesson text itself) is never uppercase/label-spaced.
    const reviewBody = openReview().querySelector('.board-lessons-sheet__body')!;
    expect(reviewBody.classList.contains('lbl')).toBe(false);
    expect(reviewBody.querySelector('.lbl')).toBeNull();
    expect(reviewBody.textContent).toContain('Close the shell first');
    // The real controls survive the readability fix.
    expect(band.querySelector('.board-owner__accept')).not.toBeNull();
    expect(band.querySelector('.board-owner__reject')).not.toBeNull();
    // The bell copy is a readable pointer, not a label line.
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const pointer = document.getElementById('notification-list')!.querySelector('.board-owner__pointer-text')!;
    expect(pointer.classList.contains('lbl')).toBe(false);
    expect(pointer.textContent).toContain('Review the changes and decide in FOR YOU');
  });

  it('"Go to For You" with no destination left closes the panel, returns focus to the notification bell, and never fetches or decides (#278)', async () => {
    const client = proposalClient();
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    const reads = client.getLessonProposal.mock.calls.length; // the band card's own read
    const bell = document.getElementById('notification-bell') as HTMLButtonElement;
    const panel = document.getElementById('notification-panel')!;
    panel.hidden = true; // as in the page: closed until the bell opens it
    const pointer = (): HTMLButtonElement => document.getElementById('notification-list')!.querySelector<HTMLButtonElement>('.board-owner__goto')!;
    // A first visit expands the owner list, so a later activation rebuilds nothing.
    bell.click();
    pointer().click();
    expect(panel.hidden).toBe(true);
    bell.click();
    expect(panel.hidden).toBe(false);
    const goto = pointer();
    goto.focus();
    expect(document.activeElement).toBe(goto); // already focused, inside the panel about to hide
    // The destination disappears (decided elsewhere) before the pointer is activated.
    const band = document.getElementById('board-owner')!;
    band.querySelector('[data-proposal-id="lp-1"]')!.remove();
    expect(band.querySelector('[data-proposal-id="lp-1"]')).toBeNull();
    goto.click();
    expect(panel.hidden).toBe(true);
    expect(bell.dataset.open).toBe('false');
    expect(document.activeElement).toBe(bell); // never left inside the hidden panel
    await flush();
    expect(client.getLessonProposal.mock.calls.length).toBe(reads);
    expect(client.decideLessonProposal).not.toHaveBeenCalled();
  });

  it('"Go to For You" reveals a proposal six newer obligations hid, and never decides (C3)', async () => {
    const client = proposalClient();
    const view = new BoardView(() => {}, client);
    const older = { ...proposalNotice, ts: '2026-01-01T00:00:00.000Z' };
    const newer = Array.from({ length: 6 }, (_, i) =>
      notification(`newer-${i}`, { routing: 'needs-owner', ts: `2026-01-02T00:0${i}:00.000Z` }));
    view.render(snapshot({ notifications: [older, ...newer] }));
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('[data-proposal-id="lp-1"]')).toBeNull(); // behind the window
    // A card behind the window reads nothing.
    expect(client.getLessonProposal).not.toHaveBeenCalled();
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    document.getElementById('notification-list')!.querySelector<HTMLButtonElement>('.board-owner__goto')!.click();
    expect(document.getElementById('notification-panel')!.hidden).toBe(true);
    const row = band.querySelector('[data-proposal-id="lp-1"]');
    expect(row).not.toBeNull();
    expect(document.activeElement).toBe(row!.querySelector('.board-lessons__see'));
    await flush();
    // Revealed, the card reads its own review (to show its counts) — once.
    expect(client.getLessonProposal).toHaveBeenCalledTimes(1);
    expect(client.decideLessonProposal).not.toHaveBeenCalled();
  });

  it('a finished decision asks for the authoritative snapshot at once — no waiting on a silent socket', async () => {
    const client = proposalClient();
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledTimes(1);
    expect(client.wake).toHaveBeenCalledTimes(1);
    expect(document.getElementById('board-owner')!.querySelector('[data-action-id="owner-proposal:lp-1"]')).not.toBeNull(); // the snapshot closes it
  });

  it('a review that loads on retry clears the earlier failure', async () => {
    const client = proposalClient();
    client.getLessonProposal.mockImplementationOnce(() => Promise.reject(new TypeError('fetch failed')));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    expect(document.getElementById('board-owner')!.querySelector('[role="alert"]')?.textContent).toContain('Couldn’t load the proposal');
    // The failed read is not retried on its own (no loop on every push)...
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    expect(client.getLessonProposal).toHaveBeenCalledTimes(1);
    // ...the owner's open retries it.
    const sheet = openReview();
    await flush();
    expect(client.getLessonProposal).toHaveBeenCalledTimes(2);
    expect(sheet.textContent).toContain('Close the shell first.');
    expect(document.getElementById('board-owner')!.querySelector('[role="alert"]')).toBeNull();
    expect(document.getElementById('board-owner')!.querySelector('.board-lessons__tally')).not.toBeNull();
  });

  it('a review gone before this page loaded it is an unknown outcome through the real client — and the board refreshes', async () => {
    const { BoardClient } = await import('../lib/board-client.js');
    const requests: string[] = [];
    const fetchImpl = (async (path: string) => {
      requests.push(path);
      if (path === '/api/lessons/proposal') {
        return new Response(JSON.stringify({ error: 'not_found', detail: 'no lesson proposal is pending' }), { status: 404 });
      }
      return new Response(JSON.stringify(snapshot({ notifications: [] })), { status: 200 });
    }) as unknown as typeof fetch;
    const client = new BoardClient({ token: 't', host: 'localhost', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} } as never);
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    const alert = document.getElementById('board-owner')!.querySelector('[role="alert"]')?.textContent ?? '';
    expect(alert).toContain('This proposal is no longer pending — it may already have been decided');
    expect(requests).toContain('/api/board'); // refreshed
    expect(requests.filter((path) => path.startsWith('/api/lessons/proposal/'))).toEqual([]); // nothing was posted
  });

  it('a malformed decision reply is not mistaken for success', async () => {
    const { BoardClient } = await import('../lib/board-client.js');
    const fetchImpl = (async (path: string) => {
      const body = path === '/api/lessons/proposal' ? proposalReview() : { ok: true };
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = new BoardClient({ token: 't', host: 'localhost', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} } as never);
    await expect(client.decideLessonProposal('prop-1', 'accept')).rejects.toThrow("the server's reply (HTTP 200) does not confirm this accept");
  });

  it('a decision reply must answer THIS request in its own phase — otherwise the outcome is unconfirmed, never "recorded" (C9)', async () => {
    const { BoardClient } = await import('../lib/board-client.js');
    const replying = (status: number, body: unknown) => {
      const fetchImpl = (async () =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
      return new BoardClient({ token: 't', host: 'localhost', fetchImpl }, { connection: () => {}, snapshot: () => {}, fatal: () => {} } as never);
    };
    for (const [status, body] of [
      [202, { id: 'other-proposal', decision: 'rejected', incomplete: true }], // another proposal, the other choice
      [202, { id: 'prop-1', decision: 'rejected', incomplete: true }], // the other choice
      [202, { id: 'prop-1', decision: 'accepted' }], // 202 without incomplete
      [200, { id: 'prop-1', decision: 'accepted', incomplete: true }], // 200 claiming incomplete
      [200, { id: 'prop-1', decision: 'withdrawn' }], // not an answer to an Accept
      [201, { id: 'prop-1', decision: 'accepted' }], // an unknown phase
    ] as const) {
      await expect(replying(status, body).decideLessonProposal('prop-1', 'accept'), JSON.stringify([status, body])).rejects.toThrow(/does not confirm this accept/);
    }
    // R6-08: the right choice and phase, but another proposal — both choices.
    for (const [status, body] of [
      [200, { id: 'other-proposal', decision: 'accepted' }],
      [202, { id: 'other-proposal', decision: 'accepted', incomplete: true }],
    ] as const) {
      await expect(replying(status, body).decideLessonProposal('prop-1', 'accept')).rejects.toThrow(/does not confirm this accept/);
    }
    for (const [status, body] of [
      [200, { id: 'other-proposal', decision: 'rejected' }],
      [202, { id: 'other-proposal', decision: 'rejected', incomplete: true }],
    ] as const) {
      await expect(replying(status, body).decideLessonProposal('prop-1', 'reject')).rejects.toThrow(/does not confirm this reject/);
    }
    await expect(replying(200, { id: 'prop-1', decision: 'rejected' }).decideLessonProposal('prop-1', 'reject')).resolves.toMatchObject({ decision: 'rejected' });
    await expect(replying(200, { id: 'prop-1', decision: 'accepted' }).decideLessonProposal('prop-1', 'accept')).resolves.toMatchObject({ decision: 'accepted' });
    await expect(replying(202, { id: 'prop-1', decision: 'accepted', incomplete: true, detail: 'x' }).decideLessonProposal('prop-1', 'accept')).resolves.toMatchObject({ incomplete: true });
  });

  it('a recorded decision whose retry fails stays recorded — its message, its row, and only its own button (R6-09)', async () => {
    const { BoardApiError } = await import('../lib/board-client.js');
    for (const choice of ['accept', 'reject'] as const) {
      const recorded = choice === 'accept' ? 'accepted' : 'rejected';
      const label = choice === 'accept' ? 'Accept' : 'Reject';
      let calls = 0;
      const client = proposalClient(() => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ id: 'lp-1', decision: recorded, incomplete: true, detail: 'ledger is busy' })
          : Promise.reject(new BoardApiError(`/api/lessons/proposal/lp-1/${choice}`, 500, 'proposal_unconfirmed', 'disk I/O error'));
      });
      const view = new BoardView(() => {}, client);
      view.render(snapshot({ notifications: [proposalNotice] }));
      const button = () => document.getElementById('board-owner')!.querySelector<HTMLButtonElement>(`.board-owner__${choice}`)!;
      const opposite = () => document.getElementById('board-owner')!.querySelector<HTMLButtonElement>(`.board-owner__${choice === 'accept' ? 'reject' : 'accept'}`)!;
      button().click();
      await flush();
      expect(document.getElementById('board-owner')!.textContent, choice).toContain(`Your ${label} is recorded, but finishing it hit a problem`);
      button().click();
      await flush();
      const band = document.getElementById('board-owner')!;
      expect(band.textContent, choice).toContain(`Your ${label} is recorded, but finishing it could not be confirmed (the server failed (500: disk I/O error))`);
      expect(band.textContent, choice).not.toContain('Not applied');
      expect(band.querySelector('[data-action-id="owner-proposal:lp-1"]'), choice).not.toBeNull(); // the snapshot closes it
      expect(button().disabled, choice).toBe(false); // the same decision may be pressed again
      expect(opposite().disabled, choice).toBe(true); // a recorded decision never flips
      expect(calls, choice).toBe(2);
    }
  });

  it('only a proven refusal says "Not applied"; a server failure is unconfirmed and keeps the recorded intent (C8)', async () => {
    const { BoardApiError } = await import('../lib/board-client.js');
    const failing = (status: number, error: string) => () =>
      Promise.reject(new BoardApiError('/api/lessons/proposal/lp-1/accept', status, error, 'disk I/O error'));
    const client = proposalClient(failing(500, 'proposal_unconfirmed'));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    let band = document.getElementById('board-owner')!;
    expect(band.textContent).not.toContain('Not applied');
    expect(band.textContent).toContain('Couldn’t confirm the decision (the server failed (500: disk I/O error))');
    expect(client.wake).toHaveBeenCalled();
    const stale = proposalClient(failing(409, 'proposal_stale'));
    const second = new BoardView(() => {}, stale);
    second.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    band = document.getElementById('board-owner')!;
    expect(band.textContent).toContain('Not applied — disk I/O error. A fresh proposal will follow.');
  });

  it('the open review keeps its filter, its scroll and the focused control across a snapshot push and a connection blip; Close returns focus to the card', async () => {
    const view = new BoardView(() => {}, proposalClient(decided));
    view.render(snapshot({ notifications: [proposalNotice] }));
    const sheet = openReview();
    await flush();
    const filter = (id: string): HTMLButtonElement => sheet.querySelector<HTMLButtonElement>(`[data-filter="${id}"]`)!;
    expect([...sheet.querySelectorAll('[data-filter]')].map((chip) => chip.textContent)).toEqual(['All · 2', 'New · 1', 'Updated · 1']);
    filter('updated').click();
    expect(lessonCards().map(({ name }) => name)).toEqual(['Drain']);
    expect(filter('updated').getAttribute('aria-pressed')).toBe('true');
    filter('updated').focus();
    const body = sheet.querySelector<HTMLElement>('.board-lessons-sheet__body')!;
    body.scrollTop = 40;
    const scrolledTo = body.scrollTop;
    view.render(snapshot({ notifications: [proposalNotice, notification('other', { routing: 'fyi' })] }));
    // Nothing the sheet shows changed: the same nodes, the same place.
    expect(sheet.querySelector('.board-lessons-sheet__body')).toBe(body);
    expect(body.scrollTop).toBe(scrolledTo);
    expect(lessonCards().map(({ name }) => name)).toEqual(['Drain']);
    expect(document.activeElement).toBe(filter('updated'));
    // A connection blip keeps the sheet open: refreshing, every choice locked...
    view.markSnapshotStale();
    expect(sheet.open).toBe(true);
    expect(sheet.querySelector('.board-lessons-sheet__body')?.textContent).toBe('The board is refreshing.');
    expect([...sheet.querySelectorAll<HTMLButtonElement>('.board-lessons-sheet__actions button')].every((button) => button.disabled)).toBe(true);
    // ...and the fresh snapshot reads the review again, filter kept.
    view.render(snapshot({ notifications: [proposalNotice] }));
    await flush();
    expect(sheet.open).toBe(true);
    expect(lessonCards().map(({ name }) => name)).toEqual(['Drain']);
    sheet.querySelector<HTMLButtonElement>('.board-lessons-sheet__close')!.click();
    expect(sheet.open).toBe(false);
    expect(document.activeElement).toBe(document.getElementById('board-owner')!.querySelector('.board-lessons__see'));
    // The app swaps the board for the pairing screen: no modal is left over it.
    openReview();
    await flush();
    expect(sheet.open).toBe(true);
    view.closeOverlays();
    expect(sheet.open).toBe(false);
  });

  it('a re-pair while the review is loading never sends the decision through either client', async () => {
    let release: (review: unknown) => void = () => {};
    const oldClient = proposalClient();
    oldClient.getLessonProposal.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const newClient = proposalClient();
    const view = new BoardView(() => {}, oldClient);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(oldClient.getLessonProposal).toHaveBeenCalledTimes(1);
    view.bindClient(newClient);
    let band = document.getElementById('board-owner')!;
    const staleAccept = band.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    const staleReject = band.querySelector<HTMLButtonElement>('.board-owner__reject')!;
    expect(staleAccept.disabled).toBe(true);
    expect(staleReject.disabled).toBe(true);
    const staleSee = band.querySelector<HTMLButtonElement>('.board-lessons__see')!;
    expect(staleSee.disabled).toBe(true);
    staleSee.dispatchEvent(new Event('click', { bubbles: true }));
    await flush();
    expect(reviewSheet()?.open ?? false).toBe(false);
    expect(newClient.getLessonProposal).not.toHaveBeenCalled();
    staleAccept.dispatchEvent(new Event('click', { bubbles: true }));
    staleReject.dispatchEvent(new Event('click', { bubbles: true }));
    expect(newClient.decideLessonProposal).not.toHaveBeenCalled();
    expect(newClient.markNotificationShown).not.toHaveBeenCalled();

    view.render(snapshot({ notifications: [proposalNotice] }));
    release(proposalReview());
    await flush();
    expect(oldClient.decideLessonProposal).not.toHaveBeenCalled();
    expect(newClient.decideLessonProposal).not.toHaveBeenCalled();
    band = document.getElementById('board-owner')!;
    expect(band.querySelector('[role="alert"]')).toBeNull();
    const accept = band.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    expect([accept.textContent, accept.disabled]).toEqual(['✓ Accept all', false]);
    expect(newClient.markNotificationShown).toHaveBeenCalled();
  });

  it('a submitted proposal decision remains locked across a same-client disconnect', async () => {
    let release!: (result: unknown) => void;
    const client = proposalClient(() => new Promise((resolve) => { release = resolve; }));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept');

    view.markSnapshotStale();
    view.render(snapshot({ notifications: [proposalNotice] }), 'http');
    const accept = document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    expect([accept.textContent, accept.disabled]).toEqual(['accepting…', true]);

    release({ id: 'prop-1', decision: 'accepted' });
    await flush();
    expect(client.wake).toHaveBeenCalled();
    expect(document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled).toBe(true);
  });

  it('a re-pair with a submitted proposal decision preserves its choice lock and retries only that choice', async () => {
    let releaseOld!: (result: unknown) => void;
    const oldClient = proposalClient(() => new Promise((resolve) => { releaseOld = resolve; }));
    const newClient = proposalClient();
    const view = new BoardView(() => {}, oldClient);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(oldClient.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept');

    view.markSnapshotStale();
    view.bindClient(newClient);
    view.render(snapshot({ notifications: [proposalNotice] }), 'push');
    let band = document.getElementById('board-owner')!;
    const accept = band.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    const reject = band.querySelector<HTMLButtonElement>('.board-owner__reject')!;
    expect([accept.disabled, reject.disabled]).toEqual([false, true]);
    reject.click();
    await flush();
    expect(newClient.decideLessonProposal).not.toHaveBeenCalled();

    accept.click();
    await flush();
    expect(newClient.getLessonProposal).toHaveBeenCalledTimes(1);
    expect(newClient.decideLessonProposal).toHaveBeenCalledTimes(1);
    expect(newClient.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept');
    releaseOld({ id: 'prop-1', decision: 'accepted' });
    await flush();
    band = document.getElementById('board-owner')!;
    expect(band.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled).toBe(true);
  });

  it('an ambiguous proposal decision is reconciled by a reload, leaves both choices open when nothing is recorded, and reloads before retry (#277)', async () => {
    const outcomes: Array<() => Promise<unknown>> = [
      () => Promise.reject(new Error('connection lost after submission')),
      () => Promise.resolve({ id: 'prop-1', decision: 'accepted' }),
    ];
    const client = proposalClient(() => outcomes.shift()!());
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    // The submit's own load plus the unconfirmed-outcome reconcile read (#277).
    expect(client.getLessonProposal).toHaveBeenCalledTimes(2);
    expect(client.decideLessonProposal).toHaveBeenCalledTimes(1);
    expect(client.wake).toHaveBeenCalled();

    view.markSnapshotStale();
    view.render(snapshot({ notifications: [proposalNotice] }), 'push');
    let band = document.getElementById('board-owner')!;
    const accept = band.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    const reject = band.querySelector<HTMLButtonElement>('.board-owner__reject')!;
    expect([accept.disabled, reject.disabled]).toEqual([false, false]);
    accept.click();
    await flush();
    expect(client.getLessonProposal).toHaveBeenCalledTimes(3);
    expect(client.decideLessonProposal).toHaveBeenNthCalledWith(2, 'prop-1', 'accept');
    band = document.getElementById('board-owner')!;
    expect(band.querySelector<HTMLButtonElement>('.board-owner__reject')!.disabled).toBe(true);
  });

  it('a same-client reconnect retires a hung proposal fetch and allows a fresh review decision', async () => {
    let release!: (review: ReturnType<typeof proposalReview>) => void;
    let staleSignal: AbortSignal | undefined;
    const client = proposalClient();
    client.getLessonProposal.mockImplementationOnce((signal?: AbortSignal) => {
      staleSignal = signal;
      return new Promise((resolve) => { release = resolve; });
    });
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [proposalNotice] }));
    document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.click();
    await flush();
    expect(client.getLessonProposal).toHaveBeenCalledTimes(1);

    view.markSnapshotStale();
    expect(staleSignal?.aborted).toBe(true);
    expect(document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!.disabled).toBe(true);
    // The fresh snapshot restores controls and a new review request even
    // though the abandoned GET is still unresolved.
    view.render(snapshot({ notifications: [proposalNotice] }), 'http');
    const accept = document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('.board-owner__accept')!;
    expect(accept.disabled).toBe(false);
    accept.click();
    await flush();
    expect(client.getLessonProposal).toHaveBeenCalledTimes(2);
    expect(client.decideLessonProposal).toHaveBeenCalledWith('prop-1', 'accept');

    // A late completion from before disconnect cannot replace the fresh review
    // or send a duplicate decision.
    release(proposalReview());
    await flush();
    expect(client.decideLessonProposal).toHaveBeenCalledTimes(1);
  });

  it('the phone layout keeps the proposal card in one column and the review sheet full-screen', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = [join(process.cwd(), 'src/styles/components.css'), join(process.cwd(), 'web/src/styles/components.css')].find((path) =>
      existsSync(path),
    )!;
    const css = readFileSync(file, 'utf8');
    const compact = (block: string | undefined): string => (block ?? '').replace(/\s+/gu, ' ');
    // The card's story and call stack when the surface cannot give each 320px.
    expect(compact(/\.board-lessons__body\s*\{([^}]*)\}/u.exec(css)?.[1])).toContain(
      'grid-template-columns: repeat(auto-fit, minmax(min(100%, max(320px, 40%)), 1fr));',
    );
    // On a phone the review sheet takes the whole screen.
    const narrowSheets = [...css.matchAll(/@media \(max-width: 560px\) \{\s*\.board-lessons-sheet\s*\{([^}]*)\}/gu)];
    expect(narrowSheets).toHaveLength(1);
    expect(compact(narrowSheets[0]![1])).toContain('width: 100%;');
    expect(compact(narrowSheets[0]![1])).toContain('height: 100%;');
  });

  it('the owner context has its OWN grid track, the proposal card never lands in the row cells, and the pointer control is themed', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const file = [join(process.cwd(), 'src/styles/components.css'), join(process.cwd(), 'web/src/styles/components.css')].find((path) =>
      existsSync(path),
    )!;
    const css = readFileSync(file, 'utf8');
    const contextRule = /\.board-owner__context,\s*\.board-owner__pointer-text\s*\{([^}]*)\}/u.exec(css)?.[1] ?? '';
    expect(contextRule.replace(/\s+/gu, ' ')).toContain('grid-area: context;');
    // The base template carries the track by name, so the prose can never
    // share the label's cell (the R1 overlap).
    const compact = (block: string | undefined): string => (block ?? '').replace(/\s+/gu, ' ');
    const desktopBase = /\.board-owner__row\s*\{([^}]*)\}/u.exec(css)?.[1];
    expect(compact(desktopBase)).toContain("'context action'");
    // The proposal card is its own grid: none of the row's named cells, so
    // its title, meta and context (which keep their shared classes) can
    // never be placed into them and overlap.
    expect(compact(/\.board-lessons\s*\{([^}]*)\}/u.exec(css)?.[1])).toContain('grid-template-areas: none;');
    expect(compact(/\.board-lessons > \*\s*\{([^}]*)\}/u.exec(css)?.[1])).toContain('grid-area: auto;');
    for (const selector of ['.board-lessons__strip .board-lessons__headline', '.board-lessons__strip .board-lessons__when', '.board-lessons__story .board-lessons__context']) {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
      expect(compact(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(css)?.[1]), selector).toContain('grid-area: auto;');
    }
    const narrowStart = css.indexOf('@media (max-width: 560px) {');
    const narrow = css.slice(narrowStart, css.indexOf('\n}\n', narrowStart));
    expect(compact(/\.board-owner__row\s*\{([^}]*)\}/u.exec(narrow)?.[1])).toContain("'context'");
    // The themed Go-to control follows the narrow alignment group too:
    // resolve the RULE BODY (not a substring), so the pin fails if the
    // declaration or the membership goes away (and never on comma order).
    const narrowGotoRule = /([^{}]*\.board-owner__goto[^{}]*)\{([^}]*)\}/u.exec(narrow);
    expect(narrowGotoRule?.[1]).toContain('.board-owner__goto');
    expect(compact(narrowGotoRule?.[2])).toContain('justify-self: start;');
    // The bell pointer's Go-to control is not the one unstyled button.
    const gotoRule = /\.board-owner__goto\s*\{([^}]*)\}/u.exec(css)?.[1] ?? '';
    expect(gotoRule).toContain('grid-area: action;');
    expect(gotoRule).toContain('border');
  });

  it('ready PR row: affected heist + exact-head reason + OPEN PR external link; non-https URLs fail closed', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ ownerPrs: [ownerPr('job-ready')] }));
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    const row = band.querySelector('.board-owner__row--pr')!;
    expect(row.textContent).toContain('Heist job-ready');
    expect(row.textContent).toContain('aaaa1111');
    expect(row.textContent).toContain('CI green');
    // #527: the row names the observation it rests on, so it can age honestly.
    expect(row.querySelector('.board-owner__meta')?.textContent).toMatch(/ · observed \S+ ago$/);
    const link = row.querySelector<HTMLAnchorElement>('.board-owner__open');
    expect(link?.href).toBe('https://github.com/example/demo/pull/7');
    expect(link?.textContent).toBe('OPEN PR ↗');
    expect(link?.target).toBe('_blank');
    expect(link?.rel).toContain('noreferrer');
    // #527: a GitLab merge request is labelled honestly — OPEN MR, same guards.
    view.render(snapshot({
      ownerPrs: [ownerPr('job-mr', { provider: 'gitlab', prUrl: 'https://gitlab.example.test/acme/platform/app/-/merge_requests/7' })],
    }));
    const mrRow = document.getElementById('board-owner')!.querySelector('.board-owner__row--pr')!;
    const mrLink = mrRow.querySelector<HTMLAnchorElement>('.board-owner__open')!;
    expect(mrLink.textContent).toBe('OPEN MR ↗');
    expect(mrLink.title).toContain('merge request on GitLab');
    expect(mrLink.href).toBe('https://gitlab.example.test/acme/platform/app/-/merge_requests/7');
    // Fail closed on an unsafe URL: no link is fabricated.
    view.render(snapshot({ ownerPrs: [ownerPr('bad-url', { prUrl: 'javascript:alert(1)' })] }));
    const badRow = document.getElementById('board-owner')!.querySelectorAll('.board-owner__row--pr')[0]!;
    expect(badRow.querySelector('a')).toBeNull();
    expect(badRow.textContent).toContain('PR link unavailable');
  });

  it('ready PR row shows the head-bound captures: stills open the capture viewer, clips play in place, one fetch per capture', async () => {
    const sha = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const still = { id: 'm-11111111-1111-1111-1111-111111111111', kind: 'image' as const, mediaType: 'image/png', role: 'after' as const, caption: 'New FOR YOU card', bytes: 10 };
    const clip = { id: 'm-22222222-2222-2222-2222-222222222222', kind: 'video' as const, mediaType: 'video/webm', role: 'after' as const, caption: 'Approve flow', bytes: 20 };
    const fetchMedia = vi.fn((id: string) => Promise.resolve(new Blob([id])));
    const created: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      const url = `blob:test-${created.length + 1}`;
      created.push(url);
      return url;
    });
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    try {
      const view = new BoardView(() => {});
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia } as unknown as import('../lib/board-client.js').BoardClient);
      const media = (publication: NonNullable<NonNullable<BoardSnapshot['ownerPrs']>[number]['media']>['publication'], items = [still, clip], superseded = 1) =>
        ({ headSha: sha, items, superseded, publication });
      const withMedia = ownerPr('job-shots', { sha, media: media({ state: 'published', at: '2026-01-01T00:06:00.000Z', detail: null }) });
      view.render(snapshot({ ownerPrs: [withMedia] }));
      await vi.waitFor(() => expect(document.querySelector('.board-owner__shot--video video')).not.toBeNull());
      const row = document.getElementById('board-owner')!.querySelector('.board-owner__row--pr')!;
      // A still is a button into the capture viewer, never a new-tab link.
      const open = row.querySelector<HTMLElement>('.board-owner__shot--image .board-owner__shot-link')!;
      expect(open.tagName).toBe('BUTTON');
      expect(open.title).toBe('Open in the capture viewer');
      expect(row.querySelector('.board-owner__media-strip a')).toBeNull();
      expect(row.querySelector<HTMLImageElement>('.board-owner__shot--image img')!.src).toBe('blob:test-1');
      expect(row.querySelector<HTMLImageElement>('.board-owner__shot--image img')!.alt).toBe('New FOR YOU card');
      const video = row.querySelector<HTMLVideoElement>('.board-owner__shot--video video')!;
      expect(video.controls).toBe(true);
      const note = (): string | null | undefined => document.querySelector('.board-owner__media-note')?.textContent;
      expect(note()).toBe('📸 2 captures at aaaa1111 · 1 older superseded · posted to the PR ✓');
      // A re-render reuses the same preview nodes (a playing clip keeps playing)
      // and never fetches again — even after the card blinks out for a snapshot.
      view.render(snapshot({ ownerPrs: [] }));
      view.render(snapshot({ ownerPrs: [withMedia] }));
      expect(document.querySelector('.board-owner__shot--video video')).toBe(video);
      expect(fetchMedia).toHaveBeenCalledTimes(2);
      // A quiet board: the next snapshot arrives long after the grace window,
      // and a card still on it keeps its previews.
      const later = Date.now() + 60 * 60_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(later);
      try {
        view.render(snapshot({ ownerPrs: [withMedia] }));
        expect(document.querySelector('.board-owner__shot--video video')).toBe(video);
        expect(fetchMedia).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
      // Every publication state says where the media stands, in plain words.
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha, media: media({ state: 'pending', at: null, detail: 'attempt 1 of 3 failed: HTTP 502' }, [still], 0) })] }));
      expect(note()).toBe('📸 1 capture at aaaa1111 · posting to the PR… (attempt 1 of 3 failed: HTTP 502)');
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha, media: media({ state: 'failed', at: null, detail: 'gh pr edit --attach failed (exit 1)' }, [still], 0) })] }));
      expect(note()).toBe('📸 1 capture at aaaa1111 · not posted to the PR: gh pr edit --attach failed (exit 1)');
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha, media: media({ state: 'off', at: null, detail: null }, [still], 0) })] }));
      expect(note()).toBe('📸 1 capture at aaaa1111 · board only');
      view.render(snapshot({ ownerPrs: [ownerPr('job-mr', {
        sha,
        provider: 'gitlab',
        prUrl: 'https://gitlab.example.test/acme/app/-/merge_requests/7',
        media: media({ state: 'published', at: null, detail: null }, [still], 0),
      })] }));
      expect(note()).toBe('📸 1 capture at aaaa1111 · posted to the MR ✓');
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha, media: media(null, [], 2) })] }));
      expect(document.querySelector('.board-owner__media-strip')).toBeNull();
      expect(note()).toBe('📸 2 captures from an older head — superseded, not shown');
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('a capture opens the viewer inside the board: the card\'s captures flip in place, with no new tab and no new fetch', async () => {
    const sha = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const before = { id: 'm-11111111-1111-1111-1111-111111111111', kind: 'image' as const, mediaType: 'image/png', role: 'before' as const, caption: 'Card, before', bytes: 10 };
    const after = { id: 'm-22222222-2222-2222-2222-222222222222', kind: 'image' as const, mediaType: 'image/png', role: 'after' as const, caption: 'Card, after', bytes: 10 };
    const clip = { id: 'm-33333333-3333-3333-3333-333333333333', kind: 'video' as const, mediaType: 'video/webm', role: 'after' as const, caption: 'Approve flow', bytes: 20 };
    const fetchMedia = vi.fn((id: string) => Promise.resolve(new Blob([id])));
    let made = 0;
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${(made += 1)}`);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    const press = (key: string): void => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    };
    const count = (): string | null | undefined => document.querySelector('.media-viewer__count')?.textContent;
    try {
      const view = new BoardView(() => {});
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia } as unknown as import('../lib/board-client.js').BoardClient);
      const card = ownerPr('job-shots', { sha, media: { headSha: sha, items: [before, after, clip], superseded: 0, publication: { state: 'published', at: null, detail: null } } });
      view.render(snapshot({ ownerPrs: [card] }));
      const band = document.getElementById('board-owner')!;
      await vi.waitFor(() => expect(band.querySelector('.board-owner__shot--video video')).not.toBeNull());
      await vi.waitFor(() => expect(band.querySelectorAll('.board-owner__shot-link')).toHaveLength(2));
      expect(fetchMedia).toHaveBeenCalledTimes(3);
      const cardClip = band.querySelector<HTMLVideoElement>('.board-owner__shot--video video')!;
      const cardClipPause = vi.spyOn(cardClip, 'pause');

      // The second still opens the viewer on itself, titled by its heist.
      const stills = [...band.querySelectorAll<HTMLButtonElement>('.board-owner__shot-link')];
      stills[1]!.focus();
      stills[1]!.click();
      expect(document.querySelectorAll('.gru-modal__card.media-viewer-card')).toHaveLength(1);
      expect(document.querySelector('.gru-modal__title')?.textContent).toBe('Heist job-shots');
      expect(count()).toBe('2 of 3 · aaaa1111');
      expect(document.querySelector('.media-viewer__caption')?.textContent).toBe('Card, after');
      await vi.waitFor(() =>
        expect(document.querySelector<HTMLImageElement>('.media-viewer__stage img')?.src)
          .toBe(band.querySelectorAll<HTMLImageElement>('.board-owner__shot--image img')[1]!.src));
      // One clip at a time: the card's player stops behind the viewer.
      expect(cardClipPause).toHaveBeenCalledTimes(1);

      // Every capture of the card is one key away, clips included.
      press('ArrowLeft');
      expect(count()).toBe('1 of 3 · aaaa1111');
      expect(document.querySelector('.media-viewer__label')?.textContent).toBe('before');
      press('End');
      expect(count()).toBe('3 of 3 · aaaa1111');
      await vi.waitFor(() => expect(document.querySelector('.media-viewer__stage video')).not.toBeNull());
      // The viewer shows the previews the card already holds.
      expect(fetchMedia).toHaveBeenCalledTimes(3);
      expect(openSpy).not.toHaveBeenCalled();

      // Escape puts the owner back on the capture they opened.
      press('Escape');
      expect(document.querySelector('.gru-modal')).toBeNull();
      expect(document.activeElement).toBe(stills[1]);

      // A clip's own button opens the viewer on the clip.
      const expand = band.querySelector<HTMLButtonElement>('.board-owner__shot--video .board-owner__shot-expand')!;
      expect(expand.getAttribute('aria-label')).toBe('Open in the capture viewer: Approve flow');
      expand.click();
      expect(count()).toBe('3 of 3 · aaaa1111');
      expect(document.querySelector('.media-viewer__label')?.textContent).toBe('clip');

      // Opening from another capture replaces the viewer, never stacks one.
      stills[0]!.click();
      expect(document.querySelectorAll('.gru-modal')).toHaveLength(1);
      expect(count()).toBe('1 of 3 · aaaa1111');

      // The bell's copy of the card opens the same viewer.
      press('Escape');
      const bellStill = document.querySelector<HTMLButtonElement>('#notification-list .board-owner__shot-link');
      if (bellStill === null) throw new Error('the bell did not render the card\'s captures');
      bellStill.click();
      expect(count()).toBe('1 of 3 · aaaa1111');
      expect(fetchMedia).toHaveBeenCalledTimes(3);
    } finally {
      for (const close of [...document.querySelectorAll<HTMLButtonElement>('.gru-modal__close')]) close.click();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('an open capture viewer keeps its previews, says when its card has changed, and closes on a re-pair', async () => {
    const sha = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const nextSha = 'bbbb2222cccc3333dddd4444eeee5555ffff6666';
    const one = { id: 'm-11111111-1111-1111-1111-111111111111', kind: 'image' as const, mediaType: 'image/png', role: 'before' as const, caption: 'Card, before', bytes: 10 };
    const two = { id: 'm-22222222-2222-2222-2222-222222222222', kind: 'image' as const, mediaType: 'image/png', role: 'after' as const, caption: 'Card, after', bytes: 10 };
    const newer = { id: 'm-44444444-4444-4444-4444-444444444444', kind: 'image' as const, mediaType: 'image/png', role: 'after' as const, caption: 'Card, newer head', bytes: 10 };
    const revoked: string[] = [];
    let made = 0;
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${(made += 1)}`);
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => { revoked.push(url); });
    const published = { state: 'published' as const, at: null, detail: null };
    const client = () =>
      ({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia: vi.fn((id: string) => Promise.resolve(new Blob([id]))) }) as unknown as import('../lib/board-client.js').BoardClient;
    const notice = (): HTMLElement => document.querySelector<HTMLElement>('.media-viewer__notice')!;
    try {
      const view = new BoardView(() => {});
      view.bindClient(client());
      const card = ownerPr('job-shots', { sha, media: { headSha: sha, items: [one, two], superseded: 0, publication: published } });
      view.render(snapshot({ ownerPrs: [card] }));
      const band = document.getElementById('board-owner')!;
      await vi.waitFor(() => expect(band.querySelectorAll('.board-owner__shot-link')).toHaveLength(2));
      band.querySelector<HTMLButtonElement>('.board-owner__shot-link')!.click();
      expect(notice().hidden).toBe(true);

      // The same card, snapshot after snapshot: nothing to say.
      view.render(snapshot({ ownerPrs: [card] }));
      expect(notice().hidden).toBe(true);
      // A new head replaced the captures the viewer is showing.
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha: nextSha, media: { headSha: nextSha, items: [newer], superseded: 2, publication: published } })] }));
      expect(notice().hidden).toBe(false);
      expect(notice().textContent).toBe(CAPTURE_VIEWER_STALE_NOTICE);
      expect(document.querySelector('.media-viewer__count')?.textContent).toBe('1 of 2 · aaaa1111');
      await vi.waitFor(() => expect(band.querySelector<HTMLImageElement>('.board-owner__shot img[alt="Card, newer head"]')?.src).toBe('blob:test-3'));
      // The card shows the viewer's captures again: the line goes.
      view.render(snapshot({ ownerPrs: [card] }));
      expect(notice().hidden).toBe(true);
      // A capture added at the same head changes the card too.
      view.render(snapshot({ ownerPrs: [ownerPr('job-shots', { sha, media: { headSha: sha, items: [one, two, newer], superseded: 0, publication: published } })] }));
      expect(notice().hidden).toBe(false);
      // A card that blinks out of one snapshot says nothing about its captures.
      view.render(snapshot({ ownerPrs: [] }));
      expect(notice().hidden).toBe(true);

      // Long after the card left, the open viewer still holds its previews…
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60_000);
      try {
        view.render(snapshot({ ownerPrs: [] }));
        expect(revoked).toEqual(['blob:test-3']); // only the newer head's, which no viewer shows
        expect(document.querySelector('.gru-modal')).not.toBeNull();
        // …and lets them go once it is closed.
        document.querySelector<HTMLButtonElement>('.gru-modal__close')!.click();
        clock.mockReturnValue(Date.now() + 60 * 60_000);
        view.render(snapshot({ ownerPrs: [] }));
        expect([...revoked].sort()).toEqual(['blob:test-1', 'blob:test-2', 'blob:test-3']);
      } finally {
        clock.mockRestore();
      }

      // A re-pair revokes every preview, so the viewer showing them closes first.
      view.render(snapshot({ ownerPrs: [card] }));
      await vi.waitFor(() => expect(band.querySelectorAll('.board-owner__shot-link')).toHaveLength(2));
      band.querySelector<HTMLButtonElement>('.board-owner__shot-link')!.click();
      expect(document.querySelector('.gru-modal')).not.toBeNull();
      view.bindClient(client());
      expect(document.querySelector('.gru-modal')).toBeNull();
    } finally {
      for (const close of [...document.querySelectorAll<HTMLButtonElement>('.gru-modal__close')]) close.click();
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('ready PR row says when media is owed, why it was skipped, who filmed it, and where GC\'s camera stands', () => {
    const sha = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:x');
    try {
      const view = new BoardView(() => {});
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia: vi.fn(() => Promise.resolve(new Blob(['x']))) } as unknown as import('../lib/board-client.js').BoardClient);
      const owed = { state: 'owed' as const, touched: 5, paths: ['web/src/ui/board.ts', 'web/src/styles/components.css', 'web/index.html', 'web/src/a.ts'], skip: null, camera: null, detail: null };
      // The FOR YOU band's row (the bell repeats it).
      const notes = (): readonly string[] =>
        [...document.getElementById('board-owner')!.querySelectorAll('.board-owner__media-note')].map((node) => node.textContent ?? '');
      const render = (coverage: unknown, items: readonly unknown[] = []): void => {
        view.render(snapshot({ ownerPrs: [ownerPr('job-owed', {
          sha,
          media: { headSha: sha, items, superseded: 0, publication: items.length === 0 ? null : { state: 'published', at: null, detail: null }, coverage },
        } as never)] }));
      };
      render(owed);
      expect(notes()).toEqual(['📸 media owed: 5 changed files under [capture] paths (web/src/ui/board.ts, web/src/styles/components.css, web/index.html +2 more) — no capture and no skip reason']);
      expect(document.querySelector('.board-owner__media-note--owed')).not.toBeNull();
      render({ ...owed, camera: 'failed', detail: 'shot "card" step 2 (click "#go") failed at desktop: Element not found' });
      expect(notes()[1]).toBe('🎬 Gru Command could not film the shot list: shot "card" step 2 (click "#go") failed at desktop: Element not found');
      render({ ...owed, camera: 'filming' });
      expect(notes()[1]).toBe('🎬 Gru Command is filming the shot list…');
      render({ ...owed, camera: 'pending', detail: 'the app was not ready' });
      expect(notes()[1]).toBe('🎬 Gru Command films the shot list once the head settles (last try: the app was not ready)');
      render({ ...owed, shotList: undefined, camera: null, detail: 'shot_list_invalid: shot-list.json version must be 1' });
      expect(notes()[1]).toBe('🎬 shot list refused: shot_list_invalid: shot-list.json version must be 1');
      render({ state: 'skipped', touched: 1, paths: ['web/a.ts'], skip: 'renames an internal helper', camera: null, detail: null });
      expect(notes()).toEqual(['📸 no media: renames an internal helper']);
      render({ state: 'unknown', touched: 0, paths: [], skip: null, camera: null, detail: 'manifest_invalid: [capture] paths lists only exclusions' });
      expect(notes()).toEqual(['📸 media check failed: manifest_invalid: [capture] paths lists only exclusions']);
      render({ ...owed, camera: 'unconfigured', detail: 'the head\'s [capture] declares no serve and ready, so GC cannot film this shot list' });
      expect(notes()[1]).toBe('🎬 the head\'s [capture] declares no serve and ready, so GC cannot film this shot list');
      const filmed = { id: 'm-44444444-4444-4444-4444-444444444444', kind: 'image', mediaType: 'image/png', role: 'after', caption: 'Card', bytes: 10, capturedBy: 'gc' };
      render({ state: 'covered', touched: 1, paths: ['web/a.ts'], skip: null, camera: 'filmed', detail: null }, [filmed]);
      expect(notes()).toEqual(['📸 1 capture at aaaa1111 · filmed by Gru Command · posted to the PR ✓']);
      const direct = { ...filmed, id: 'm-55555555-5555-5555-5555-555555555555', capturedBy: 'minion' };
      render({ state: 'covered', touched: 1, paths: ['web/a.ts'], skip: null, camera: 'filmed', detail: null }, [filmed, direct]);
      expect(notes()).toEqual(['📸 2 captures at aaaa1111 · 1 filmed by Gru Command · posted to the PR ✓']);
    } finally {
      createSpy.mockRestore();
    }
  });

  it('a capture the server refuses names its reason, and a re-pair revokes old previews and fetches afresh', async () => {
    const sha = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
    const still = { id: 'm-33333333-3333-3333-3333-333333333333', kind: 'image' as const, mediaType: 'image/png', role: 'after' as const, caption: 'Card', bytes: 10 };
    const row = ownerPr('job-shots', { sha, media: { headSha: sha, items: [still], superseded: 0, publication: { state: 'published', at: null, detail: null } } });
    const revoked: string[] = [];
    const createSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:fresh');
    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url: string) => { revoked.push(url); });
    try {
      const view = new BoardView(() => {});
      const refused = vi.fn(() => Promise.reject(new BoardApiError('/api/media/x', 410, 'media_altered', 'changed')));
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia: refused } as unknown as import('../lib/board-client.js').BoardClient);
      view.render(snapshot({ ownerPrs: [row] }));
      await vi.waitFor(() => expect(document.querySelector('.board-owner__shot-frame')?.textContent).toBe('preview unavailable: media_altered'));
      view.render(snapshot({ ownerPrs: [row] }));
      expect(refused).toHaveBeenCalledTimes(1); // no retry storm within a pairing
      const fresh = vi.fn(() => Promise.resolve(new Blob(['ok'])));
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia: fresh } as unknown as import('../lib/board-client.js').BoardClient);
      view.render(snapshot({ ownerPrs: [row] }));
      await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>('.board-owner__shot-frame img')?.src).toBe('blob:fresh'));
      expect(fresh).toHaveBeenCalledTimes(1);
      view.bindClient({ ackNotification: vi.fn(), markNotificationShown: vi.fn(), fetchMedia: fresh } as unknown as import('../lib/board-client.js').BoardClient);
      expect(revoked).toEqual(['blob:fresh']); // a re-pair releases the old pairing's previews
    } finally {
      createSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  });

  it('older pending obligations stay reachable behind the +N older expander', () => {
    const view = new BoardView(() => {});
    const stops = Array.from({ length: 9 }, (_, i) =>
      notification(`old-${String(i).padStart(2, '0')}`, { routing: 'needs-owner', ts: `2026-01-01T00:${String(i).padStart(2, '0')}:00.000Z` }),
    );
    view.render(snapshot({ notifications: stops }));
    const band = document.getElementById('board-owner')!;
    expect(band.querySelectorAll('.board-owner__row')).toHaveLength(6);
    const more = band.querySelector<HTMLButtonElement>('.board-band__more')!;
    expect(more.textContent).toBe('+3 older pending');
    more.click();
    expect(document.getElementById('board-owner')!.querySelectorAll('.board-owner__row')).toHaveLength(9);
  });

  it('a colon-bearing notification id still resolves its card in the focus fallback', () => {
    const view = new BoardView(() => {});
    const row = notification('lessons-proposal-withdrawn:abc-123', { routing: 'fyi', detail: 'short notice' });
    view.render(snapshot({ notifications: [row] }));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const button = document.querySelector<HTMLButtonElement>('#notification-list [data-action-id="fyi-seen:lessons-proposal-withdrawn:abc-123"]')!;
    button.focus();
    // The control disappears on the next push (acked elsewhere): the
    // fallback must parse the id through the first ':' after `notif:`,
    // not a fixed segment index.
    view.render(snapshot({ notifications: [{ ...row, ackedAt: '2026-01-01T00:05:00.000Z' }] }));
    const active = document.activeElement as HTMLElement | null;
    expect(active).not.toBeNull();
    expect(document.getElementById('notification-list')!.contains(active)).toBe(true);
  });

  it('recording a decision from the bell keeps focus inside the bell after the option disappears', async () => {
    const stop = notification('bell-decide', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision(),
    });
    const decidedRow = { ...stop, decidedAt: '2026-01-01T00:09:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(decidedRow)),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [stop], unackedNeedsOwner: 1 }));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    document.querySelector<HTMLButtonElement>('#notification-list [data-action-id="notif:bell-decide:option:approve"]')!.click();
    await vi.waitFor(() =>
      expect(document.getElementById('notification-list')!.textContent).toContain('Decision recorded'),
    );
    const active = document.activeElement as HTMLElement | null;
    expect(active).not.toBeNull();
    // The vanished option's surface owns the fallback: focus stays in the
    // bell, never on the band's lookalike card.
    expect(document.getElementById('notification-list')!.contains(active)).toBe(true);
    expect(document.getElementById('board-owner')!.contains(active)).toBe(false);
  });

  it('focus on the open bell copy of a shared decision card survives a re-render (never jumps to the band lookalike)', () => {
    const view = new BoardView(() => {});
    const stop = notification('focus-bell', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision(),
    });
    view.render(snapshot({ notifications: [stop], unackedNeedsOwner: 1 }));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const bellButton = document.querySelector<HTMLButtonElement>('#notification-list [data-action-id="notif:focus-bell:option:approve"]')!;
    expect(bellButton).not.toBeNull();
    bellButton.focus();
    expect(document.activeElement).toBe(bellButton);
    view.render(snapshot({ notifications: [stop], unackedNeedsOwner: 1 }));
    const refocused = document.querySelector<HTMLElement>('#notification-list [data-action-id="notif:focus-bell:option:approve"]');
    expect(document.activeElement).toBe(refocused);
  });

  it('a snapshot re-render preserves focus on the same action and fires no toast', () => {
    const toast = vi.fn();
    const view = new BoardView(() => {});
    view.setToastHandler(toast);
    const stop = notification('focus-me', { routing: 'needs-owner', kind: 'gru.owner-escalation', decision: ownerDecision() });
    view.render(snapshot({ notifications: [stop] }));
    const button = document.getElementById('board-owner')!.querySelector<HTMLButtonElement>('[data-action-id="notif:focus-me:option:approve"]')!;
    button.focus();
    expect(document.activeElement).toBe(button);
    // A refresh of the SAME data re-renders the band: no new arrival, so
    // no toast — and the focused control keeps its place.
    view.render(snapshot({ notifications: [stop] }));
    expect(toast).not.toHaveBeenCalled();
    const refocused = document.getElementById('board-owner')!.querySelector<HTMLElement>('[data-action-id="notif:focus-me:option:approve"]');
    expect(document.activeElement).toBe(refocused);
    expect((document.activeElement as HTMLElement)?.dataset.actionId).toBe('notif:focus-me:option:approve');
  });

  it('g10: an owner row already acked on another device arrives with no toast and no web-toast receipt', () => {
    const toast = vi.fn();
    const client = stubClient();
    const view = new BoardView(() => {}, client);
    view.setToastHandler(toast);
    view.render(snapshot({ notifications: [] })); // first snapshot primes history: nothing toasts yet
    const acked = notification('acked-elsewhere', { routing: 'needs-owner', ackedAt: '2026-01-01T00:05:00.000Z' });
    view.render(snapshot({ notifications: [acked] }));
    expect(toast).not.toHaveBeenCalled();
    expect(client.markNotificationShown).not.toHaveBeenCalledWith('acked-elsewhere', 'web-toast');
    // Scoped to handled rows: a fresh owner arrival in the same push still toasts.
    view.render(snapshot({ notifications: [acked, notification('fresh-owner', { routing: 'needs-owner' })] }));
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ id: 'fresh-owner' }));
  });

  it('FOR YOU r1 parity: a PR-only obligation shows on BOTH the board band and the bell — never a contradiction', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [], ownerPrs: [ownerPr('job-only-pr')] }));
    // Board band: 1 pending, OPEN PR row.
    const band = document.getElementById('board-owner')!;
    expect(band.querySelector('.board-band__count')?.textContent).toBe('1 pending');
    expect(band.querySelector('.board-owner__open')?.textContent).toContain('OPEN PR');
    // Bell panel: the SAME authoritative projection — the FOR YOU section
    // carries the PR row instead of claiming "nothing needs you".
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const panel = document.getElementById('notification-list')!;
    expect(panel.textContent).not.toContain('nothing needs attention');
    expect(panel.textContent).not.toContain('nothing needs you');
    const heads = [...panel.querySelectorAll('.board-notification-section__head')].map((node) => node.textContent);
    expect(heads[0]).toBe('FOR YOU');
    expect(panel.querySelector('.board-owner__row--pr')?.textContent).toContain('Heist job-only-pr');
    expect(panel.querySelector('.board-owner__open')).not.toBeNull();
    // Alert semantics preserved: the badge counts unseen needs-owner
    // NOTIFICATIONS only — a ready PR never rings the bell.
    expect(document.getElementById('notification-badge')?.textContent).toBe('0');
  });

  it('terminal machine receipts stay in FEED while terminal-bound owner stops and ready PRs keep FOR YOU parity', () => {
    for (const status of ['merged', 'done']) {
      const client = stubClient();
      const view = new BoardView(() => {}, client);
      const machine = notification('closed-machine', { agentId: 'minion-closed' });
      const owner = notification('owner-stop', { routing: 'needs-owner', kind: 'port-squat', agentId: 'minion-closed' });
      view.render(snapshot({
        jobs: [baseJob({ id: 'closed', status, rounds: [] })],
        agents: [agent('minion-closed', { role: 'minion', jobId: 'closed' })],
        notifications: [machine, owner, notification('live-global')],
        unackedActionRequired: 1,
        unackedNeedsOwner: 1,
        ownerPrs: [ownerPr('ready')],
      }));

      const band = document.getElementById('board-owner')!;
      expect(band.querySelector('.board-band__count')?.textContent, status).toBe('2 pending');
      expect(band.querySelector('[data-notification-id="owner-stop"]')).not.toBeNull();
      expect(band.querySelector('.board-notification__guidance')).not.toBeNull();
      expect(band.querySelector('[data-action-id="owner-pr:ready"]')).not.toBeNull();
      const sections = [...document.querySelectorAll('.board-notification-section')];
      const section = (label: string) => sections.find((node) =>
        node.querySelector('.board-notification-section__head')?.textContent === label,
      )!;
      expect(section('FOR YOU').textContent).toContain('Notice owner-stop');
      expect(section('FOR YOU').querySelector('.board-owner__open')).not.toBeNull();
      expect(section('NEEDS GRU').textContent).toContain('Notice live-global');
      expect(section('NEEDS GRU').textContent).not.toContain('Notice closed-machine');
      expect(section('FEED').querySelector('[data-receipt="closed"]')?.textContent).toContain('Notice closed-machine');
      expect(section('FEED').querySelector('.board-notification__ack')).toBeNull();
      expect(document.querySelector('.board-owner__gru')?.textContent).toMatch(/^Gru is handling \d+ live alerts?$/u);
      expect(document.querySelector('.board-band--needs-you .board-job')).toBeNull();
      expect(client.ackNotification).not.toHaveBeenCalled();
      expect(machine.ackedAt).toBeNull();
      expect(machine.resolvedAt).toBeNull();
      expect(owner.ackedAt).toBeNull();
      expect(owner.resolvedAt).toBeNull();
    }
  });

  it('FOR YOU r1 parity: an empty projection shows the honest empty state on BOTH surfaces', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [notification('fyi-1', { routing: 'fyi' })] }));
    expect(document.getElementById('board-owner')!.querySelector('.board-band__count')?.textContent).toBe('0 pending');
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    expect(document.getElementById('notification-list')!.textContent).toContain('nothing needs you');
  });

  it('a visible band sends one web-board shown receipt per notification; a hidden band sends none', async () => {
    const client = stubClient();
    const stop = notification('show-me', { routing: 'needs-owner' });
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [stop] }));
    // Visible band → receipt once; a re-render of the same row never repeats it.
    view.render(snapshot({ notifications: [stop] }));
    expect(client.markNotificationShown).toHaveBeenCalledTimes(1);
    expect(client.markNotificationShown).toHaveBeenCalledWith('show-me', 'web-board');

    // Re-pair renders retained content while stale, but only a fresh snapshot
    // may prove that the replacement client displayed the notification.
    const replacement = stubClient();
    view.bindClient(replacement);
    expect(replacement.markNotificationShown).not.toHaveBeenCalled();
    view.render(snapshot({ notifications: [stop] }));
    expect(replacement.markNotificationShown).toHaveBeenCalledTimes(1);
    expect(replacement.markNotificationShown).toHaveBeenCalledWith('show-me', 'web-board');

    // Hidden ancestor (pre-pairing board) → nothing was displayed.
    const client2 = stubClient();
    document.body.innerHTML = `<div hidden><section id="board-owner"></section></div>
      <div id="command-health" hidden><span id="command-health-summary"></span><span id="command-health-parts"></span><span id="board-wakes" hidden></span></div>
      <div id="board-kpis" hidden></div>
      <div id="board-jobs"></div><div id="board-agents"></div><section id="board-repos" data-rail-panel="agents"></section><section id="board-break-room" data-rail-panel="agents"></section><span id="rail-agents-count">0</span>
      <nav id="board-nav" hidden></nav>
      <button id="notification-bell"><span id="notification-badge">0</span></button>
      <div id="notification-panel" hidden><div id="notification-list"></div></div>`;
    const view2 = new BoardView(() => {}, client2);
    view2.render(snapshot({ notifications: [stop] }));
    expect(client2.markNotificationShown).not.toHaveBeenCalled();
  });

  it('a page out of sight sends no receipt; seen again, it sends what is still drawn, and a toast that came and went sends nothing (#702)', () => {
    let visibility: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
    try {
      const client = stubClient();
      const view = new BoardView(() => {}, client);
      const onScreen = new Set<string>();
      view.setToastHandler((item) => {
        onScreen.add(item.id);
        return () => onScreen.has(item.id);
      });
      view.render(snapshot({ notifications: [] })); // history: nothing toasts
      (document.getElementById('notification-bell') as HTMLButtonElement).click(); // the panel is open
      expect(client.markNotificationShown).not.toHaveBeenCalled();
      // A background tab: the band, the open panel and a toast draw the cards; nobody sees them.
      visibility = 'hidden';
      const first = notification('toast-gone', { routing: 'needs-owner' });
      const second = notification('toast-stays', { routing: 'needs-owner' });
      const third = notification('resolved-unseen', { routing: 'needs-owner' });
      view.render(snapshot({ notifications: [first, second, third] }));
      view.render(snapshot({ notifications: [first, second] })); // the third is gone before anyone looks
      document.dispatchEvent(new Event('visibilitychange'));
      expect(client.markNotificationShown).not.toHaveBeenCalled();
      expect([...onScreen].sort()).toEqual(['resolved-unseen', 'toast-gone', 'toast-stays']);
      // The open panel did not mark them seen: the badge still counts them.
      expect(document.getElementById('notification-badge')!.textContent).toBe('2');
      // One toast times out while the page is hidden; then the owner comes back.
      onScreen.delete('toast-gone');
      onScreen.delete('resolved-unseen');
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      const calls = vi.mocked(client.markNotificationShown).mock.calls.map(([id, surface]) => `${id} ${surface}`).sort();
      expect(calls).toEqual([
        'toast-gone web-board', 'toast-gone web-panel',
        'toast-stays web-board', 'toast-stays web-panel', 'toast-stays web-toast',
      ]);
      expect(document.getElementById('notification-badge')!.textContent).toBe('0');
      // Seen once is enough: hiding and showing again repeats nothing.
      visibility = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      visibility = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      expect(client.markNotificationShown).toHaveBeenCalledTimes(5);
    } finally {
      delete (document as { visibilityState?: unknown }).visibilityState;
    }
  });

  it('an open stale panel records receipts when a fresh snapshot updates what it displays', () => {
    const client = stubClient();
    const stop = notification('panel-show-me', { routing: 'needs-owner' });
    const view = new BoardView(() => {}, client);
    document.getElementById('notification-panel')!.hidden = true;
    view.render(snapshot({ notifications: [stop] }));
    view.markSnapshotStale();

    // Opening the retained stale panel is not a receipt for the new client truth.
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    expect(client.markNotificationShown).not.toHaveBeenCalledWith('panel-show-me', 'web-panel');

    // The panel stays open; rendering the authoritative snapshot displays the
    // current row and should record it without requiring close/reopen.
    view.render(snapshot({ notifications: [stop] }), 'http');
    expect(client.markNotificationShown).toHaveBeenCalledWith('panel-show-me', 'web-panel');
  });
});

describe('board — compact owner-first presentation (j-1064)', () => {
  beforeEach(mountBoardDom);

  const pipeEntry = (
    id: string,
    overrides: Partial<NonNullable<BoardSnapshot['pipeline']>['entries'][number]> = {},
  ): NonNullable<BoardSnapshot['pipeline']>['entries'][number] => ({
    id,
    repo: 'demo',
    title: `Queued ${id}`,
    priority: 5,
    enqueueSeq: 1,
    state: 'waiting',
    reason: 'waiting for dep — not enqueued',
    queuedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });

  it('For Gru is collapsed by default with the complete count and zero rows; expanding and hiding are reversible', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({ id: 'm1', status: 'blocked' }),
          baseJob({ id: 'm2', status: 'blocked' }),
          baseJob({ id: 'm3', status: 'blocked' }),
        ],
      }),
    );
    const section = document.querySelector<HTMLElement>('.board-band--needs-you')!;
    expect(section.querySelector('.board-band__count')?.textContent).toBe('3 threads · 0 incidents · 0 notifications');
    expect(section.querySelectorAll('.board-job')).toHaveLength(0);
    const toggle = section.querySelector<HTMLButtonElement>('.board-band__more')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(toggle.textContent).toBe('Show machine queue');
    expect(toggle.getAttribute('aria-controls')).toBe('board-section-for-gru-body');

    toggle.click();
    const expanded = document.querySelector<HTMLElement>('.board-band--needs-you')!;
    expect(expanded.querySelectorAll('.board-job')).toHaveLength(3);
    expect(expanded.querySelector<HTMLButtonElement>('.board-band__more')?.textContent).toBe('Hide machine queue');
    expanded.querySelector<HTMLButtonElement>('.board-band__more')!.click();
    expect(document.querySelector('.board-band--needs-you .board-job')).toBeNull();
    expect(document.querySelector('.board-band--needs-you .board-band__count')?.textContent).toBe('3 threads · 0 incidents · 0 notifications');
  });

  it('Cold is COUNT ONLY by default: zero job rows until deliberately expanded, hide restores zero', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: Array.from({ length: 4 }, (_, index) => baseJob({ id: `cold-${index}`, status: 'done' })),
      }),
    );
    const section = document.querySelector<HTMLElement>('.board-band--cold')!;
    expect(section.querySelector('.board-band__count')?.textContent).toBe('4 heists');
    expect(section.querySelectorAll('.board-job')).toHaveLength(0);
    const toggle = section.querySelector<HTMLButtonElement>('.board-band__more')!;
    expect(toggle.textContent).toBe('Show records');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    toggle.click();
    const expanded = document.querySelector<HTMLElement>('.board-band--cold')!;
    expect(expanded.querySelectorAll('.board-job')).toHaveLength(4);
    expanded.querySelector<HTMLButtonElement>('.board-band__more')!.click();
    expect(document.querySelectorAll('.board-band--cold .board-job')).toHaveLength(0);
  });

  it('In flight previews 5 of 6 in the authoritative order, then Show all / Show fewer', () => {
    // One shared clock for every recency input: updatedAt carries the
    // intended strict 60s ordering while agent activity and lane age stay
    // strictly older, so jobRecency can never tie at `now - 2m` (the
    // baseJob default let wall-clock drift reorder the band).
    const now = Date.now();
    const jobs = Array.from({ length: 6 }, (_, index) =>
      baseJob({
        id: `flight-${index}`,
        status: 'in-review',
        updatedAt: new Date(now - index * 60_000).toISOString(),
        lastAgentActivity: new Date(now - 24 * 3_600_000).toISOString(),
        lane: {
          branch: `gru/flight-${index}`,
          sha: 'abc1234deadbeef',
          status: 'active',
          createdAt: new Date(now - 48 * 3_600_000).toISOString(),
        },
      }),
    );
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs }));
    const section = document.querySelector<HTMLElement>('.board-band--in-flight')!;
    const ids = [...section.querySelectorAll<HTMLElement>('.board-job')].map((row) => row.dataset.jobId);
    expect(ids).toEqual(['flight-0', 'flight-1', 'flight-2', 'flight-3', 'flight-4']);
    const more = section.querySelector<HTMLButtonElement>('.board-band__more')!;
    expect(more.textContent).toBe('Show all 6 (1 more)');
    more.click();
    expect(document.querySelectorAll('.board-band--in-flight .board-job')).toHaveLength(6);
    const fewer = document.querySelector<HTMLButtonElement>('.board-band--in-flight .board-band__more')!;
    expect(fewer.textContent).toBe('Show fewer');
    fewer.click();
    expect(document.querySelectorAll('.board-band--in-flight .board-job')).toHaveLength(5);
  });

  it('Pipeline previews 5 in server order; waiting rows carry exact reasons and ready rows are labelled', () => {
    const entries = [
      pipeEntry('p1', { priority: 0, enqueueSeq: 1, state: 'ready', reason: null }),
      pipeEntry('p2', { priority: 0, enqueueSeq: 2, reason: 'owner hold: deciding' }),
      pipeEntry('p3', { priority: 1, enqueueSeq: 3, reason: 'waiting for intake-b09a0551980e to be merged (now working)', words: 'waiting for Live updates to be merged (being built now)' }),
      pipeEntry('p4', { priority: 2, enqueueSeq: 4, reason: 'dependency cycle: p4 → p5 → p4' }),
      pipeEntry('p5', { priority: 3, enqueueSeq: 5, reason: 'exclusive scope "repo:demo" held by p1' }),
      pipeEntry('p6', { priority: 4, enqueueSeq: 6, reason: 'waiting for p-ghost — not enqueued' }),
    ];
    const view = new BoardView(() => {});
    view.render(snapshot({ pipeline: { entries, pending: entries.length } }));
    const section = document.querySelector<HTMLElement>('.board-band--pipeline')!;
    expect(section.querySelector('.board-band__count')?.textContent).toBe('6 queued');
    expect([...section.querySelectorAll<HTMLElement>('.board-pipeline')].map((row) => row.dataset.entryId)).toEqual([
      'p1',
      'p2',
      'p3',
      'p4',
      'p5',
    ]);
    const first = section.querySelector<HTMLElement>('.board-pipeline')!;
    expect(first.dataset.state).toBe('ready');
    expect(first.querySelector('.board-pipeline__state')?.textContent).toBe('ready');
    expect(first.querySelector('.board-pipeline__reason')).toBeNull();
    const held = section.querySelectorAll<HTMLElement>('.board-pipeline')[1]!;
    expect(held.querySelector('.board-pipeline__state')?.textContent).toBe('waiting');
    expect(held.querySelector('.board-pipeline__reason')?.textContent).toBe('owner hold: deciding');
    // The owner reads the heist it waits on by its title, never the id
    // Gru's reason carries.
    const behind = section.querySelectorAll<HTMLElement>('.board-pipeline')[2]!;
    expect(behind.querySelector('.board-pipeline__reason')?.textContent).toBe('waiting for Live updates to be merged (being built now)');
    expect(held.querySelector('.board-pipeline__priority')?.textContent).toBe('P0');
    expect(held.querySelector('.board-pipeline__seq')?.textContent).toBe('#2');

    const more = section.querySelector<HTMLButtonElement>('.board-band__more')!;
    expect(more.textContent).toBe('Show all 6 (1 more)');
    more.click();
    expect(document.querySelectorAll('.board-band--pipeline .board-pipeline')).toHaveLength(6);
    expect(document.querySelector('.board-band--pipeline .board-band__more')?.textContent).toBe('Show fewer');
  });

  it('global counts stay full even when the pipeline preview and entries differ; admitted work is absent', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ pipeline: { entries: [pipeEntry('p1', { state: 'ready', reason: null })], pending: 9 } }));
    expect(document.querySelector('.board-band--pipeline .board-band__count')?.textContent).toBe('9 queued');
    expect(document.querySelectorAll('.board-band--pipeline .board-pipeline')).toHaveLength(1);
    const nav = [...document.querySelectorAll<HTMLAnchorElement>('#board-nav .board-nav__link')].find(
      (link) => link.dataset.nav === 'pipeline',
    )!;
    expect(nav.querySelector('.board-nav__count')?.textContent).toBe('9');
  });

  it('renders a pre-upgrade server honestly: pipeline count unknown, compact unavailable state', () => {
    const view = new BoardView(() => {});
    view.render(snapshot());
    const nav = [...document.querySelectorAll<HTMLAnchorElement>('#board-nav .board-nav__link')].find(
      (link) => link.dataset.nav === 'pipeline',
    )!;
    expect(nav.querySelector('.board-nav__count')?.textContent).toBe('—');
    // Unknown is never a zero: the folded pill shows a dash and says why.
    const pipeline = document.getElementById('board-section-pipeline');
    expect(pipeline?.querySelector('.board-folded__count')?.textContent).toBe('—');
    expect(pipeline?.querySelector('.board-folded__reason')?.textContent).toBe('pipeline queue unavailable on this server');
    // ...and its pill is marked unknown (dashed), unlike a verified empty one.
    expect(pipeline?.dataset.unknown).toBe('true');
    view.render(snapshot({ pipeline: { entries: [], pending: 0 } }));
    expect(document.getElementById('board-section-pipeline')?.dataset.unknown).toBe('false');
  });

  it('keeps focus and disclosure state across ordinary live snapshot pushes', () => {
    const entries = Array.from({ length: 6 }, (_, index) => pipeEntry(`p${index}`));
    const view = new BoardView(() => {});
    view.render(snapshot({ pipeline: { entries, pending: 6 } }));
    const more = document.querySelector<HTMLButtonElement>('.board-band--pipeline .board-band__more')!;
    more.focus();
    more.click();
    expect(document.activeElement).toBe(document.querySelector('.board-band--pipeline .board-band__more'));
    expect(document.activeElement?.getAttribute('aria-expanded')).toBe('true');
    // A live push re-renders everything; the operator's control keeps focus
    // and the expanded disclosure stays open.
    view.render(snapshot({ pipeline: { entries, pending: 6 } }));
    const restored = document.activeElement as HTMLElement | null;
    expect(restored?.dataset.focusKey).toBe('section:pipeline');
    expect(restored?.getAttribute('aria-expanded')).toBe('true');
    expect(document.querySelectorAll('.board-band--pipeline .board-pipeline')).toHaveLength(6);
  });

  it('renders untrusted pipeline titles and wait reasons as text, never markup or instructions', () => {
    const html = '<img src=x onerror=alert(1)>';
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        pipeline: {
          entries: [pipeEntry('evil', { title: html, reason: '<b>owner hold</b>' })],
          pending: 1,
        },
      }),
    );
    const row = document.querySelector<HTMLElement>('.board-pipeline')!;
    expect(row.querySelector('.board-pipeline__title')?.textContent).toBe(html);
    expect(row.querySelector('.board-pipeline__reason')?.textContent).toBe('<b>owner hold</b>');
    expect(row.querySelectorAll('img, b')).toHaveLength(0);
  });

  it('every shortcut points at a real labelled target, even when all sections are empty', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ repos: [] }));
    const links = [...document.querySelectorAll<HTMLAnchorElement>('#board-nav .board-nav__link')];
    expect(links).toHaveLength(6);
    for (const link of links) {
      const href = link.getAttribute('href')!;
      const target = document.querySelector<HTMLElement>(href);
      expect(target, `shortcut target ${href}`).not.toBeNull();
      expect(target?.hidden).toBe(false);
      expect(link.querySelector('.board-nav__label')?.textContent).not.toBe('');
      expect(link.querySelector('.board-nav__count')?.textContent).not.toBe('');
    }
  });
});

describe('board v6 — one worker-aware derivation for strip and sections (Perkins r1 blockers 6-7)', () => {
  beforeEach(mountBoardDom);

  it('a fresh minion on an old lane counts In flight in BOTH the strip and the section', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'old-lane-fresh-worker',
            status: 'working',
            rounds: [],
            lastAgentActivity: new Date(Date.now() - 90 * 60_000).toISOString(),
          }),
        ],
        agents: [
          agent('minion-fresh', {
            role: 'minion',
            jobId: 'old-lane-fresh-worker',
            state: 'streaming',
            lastActivity: new Date().toISOString(),
          }),
        ],
      }),
    );
    // The live-worker stamp keeps the lane on the stall clock's floor:
    // In flight (no alert) in the section rows AND the strip count.
    const row = document.querySelector<HTMLElement>('.board-band--in-flight .board-job');
    expect(row?.getAttribute('data-job-id')).toBe('old-lane-fresh-worker');
    expect(row?.querySelector('.board-job__stale')).toBeNull();
    expect(document.querySelector<HTMLElement>('.board-nav__link[data-nav="in-flight"] .board-nav__count')?.textContent).toBe('1');
    expect(document.querySelector<HTMLElement>('.board-nav__link[data-nav="cold"] .board-nav__count')?.textContent).toBe('0');
  });

  it('focus falls to the section shortcut when the disclosure it was on disappears (count drop)', () => {
    const view = new BoardView(() => {});
    const entry = (index: number): Record<string, unknown> => ({
      id: `pipe-${index}`,
      repo: 'demo',
      title: `Queued ${index}`,
      priority: 5,
      enqueueSeq: index,
      state: 'waiting',
      reason: null,
      queuedAt: '2026-01-01T00:00:00.000Z',
    });
    const six = Array.from({ length: 6 }, (_, index) => entry(index + 1));
    view.render(snapshot({ jobs: [], pipeline: { entries: six as never, pending: 6 } }));
    const toggle = document.querySelector<HTMLElement>('.board-band--pipeline .board-band__more');
    expect(toggle?.dataset.focusKey).toBe('section:pipeline');
    toggle?.focus();
    expect(document.activeElement).toBe(toggle);
    // The next snapshot has five entries: the Show all toggle is gone.
    view.render(snapshot({ jobs: [], pipeline: { entries: six.slice(0, 5) as never, pending: 5 } }));
    const active = document.activeElement;
    expect(active).toBeInstanceOf(HTMLElement);
    expect((active as HTMLElement).classList.contains('board-nav__link')).toBe(true);
    expect((active as HTMLElement).getAttribute('data-nav')).toBe('pipeline');
  });

  it('focus falls to the section shortcut when the pipeline empties under the focused disclosure', () => {
    const view = new BoardView(() => {});
    const entry = (index: number): Record<string, unknown> => ({
      id: `pipe-${index}`,
      repo: 'demo',
      title: `Queued ${index}`,
      priority: 5,
      enqueueSeq: index,
      state: 'waiting',
      reason: null,
      queuedAt: '2026-01-01T00:00:00.000Z',
    });
    const six = Array.from({ length: 6 }, (_, index) => entry(index + 1));
    view.render(snapshot({ jobs: [], pipeline: { entries: six as never, pending: 6 } }));
    document.querySelector<HTMLElement>('.board-band--pipeline .board-band__more')?.focus();
    view.render(snapshot({ jobs: [], pipeline: { entries: [], pending: 0 } }));
    const active = document.activeElement;
    expect((active as HTMLElement).classList.contains('board-nav__link')).toBe(true);
    expect((active as HTMLElement).getAttribute('data-nav')).toBe('pipeline');
  });

  it('#791: a push puts the focus back on a disclosure, or on its shortcut, without scrolling the page', () => {
    const view = new BoardView(() => {});
    const entry = (index: number): Record<string, unknown> => ({
      id: `pipe-${index}`,
      repo: 'demo',
      title: `Queued ${index}`,
      priority: 5,
      enqueueSeq: index,
      state: 'waiting',
      reason: null,
      queuedAt: '2026-01-01T00:00:00.000Z',
    });
    const six = Array.from({ length: 6 }, (_, index) => entry(index + 1));
    view.render(snapshot({ jobs: [], pipeline: { entries: six as never, pending: 6 } }));
    document.querySelector<HTMLElement>('.board-band--pipeline .board-band__more')!.focus();
    const same = focusOptionsDuring(() => view.render(snapshot({ jobs: [], pipeline: { entries: six as never, pending: 6 } })));
    expect(document.activeElement).toBe(document.querySelector('.board-band--pipeline .board-band__more'));
    // Five entries: the disclosure is gone and its shortcut takes the focus.
    const shortcut = focusOptionsDuring(() => view.render(snapshot({ jobs: [], pipeline: { entries: six.slice(0, 5) as never, pending: 5 } })));
    expect((document.activeElement as HTMLElement).getAttribute('data-nav')).toBe('pipeline');
    expect(same.length).toBeGreaterThan(0);
    expect(shortcut.length).toBeGreaterThan(0);
    for (const options of [...same, ...shortcut]) expect(options).toEqual({ preventScroll: true });
  });
});

describe('board v6 — snapshot-resolved focus fallback (Perkins r2 warning)', () => {
  beforeEach(mountBoardDom);

  it('a job moving into collapsed Cold focuses Cold — never the populated FOR GRU disclosure', () => {
    const view = new BoardView(() => {});
    const coldJob = {
      id: 'gone-cold',
      status: 'working' as const,
      rounds: [],
      lastAgentActivity: new Date(Date.now() - 90 * 60_000).toISOString(),
    };
    view.render(
      snapshot({
        jobs: [baseJob(coldJob)],
        agents: [
          agent('minion-moved', {
            role: 'minion',
            jobId: 'gone-cold',
            state: 'streaming',
            lastActivity: new Date().toISOString(),
          }),
        ],
      }),
    );
    const toggle = document.querySelector<HTMLElement>('.board-band--in-flight .board-job__toggle');
    expect(toggle).not.toBeNull();
    toggle?.focus();
    // Next push: gone-cold went silent-cold while an unrelated machine row
    // populates FOR GRU. Cold is count-only, so the focused row vanishes.
    view.render(
      snapshot({
        jobs: [
          baseJob({ ...coldJob }),
          baseJob({ id: 'machine-row', status: 'working', rounds: [] }),
        ],
        agents: [
          agent('minion-moved', {
            role: 'minion',
            jobId: 'gone-cold',
            state: 'streaming',
            lastActivity: new Date(Date.now() - 90 * 60_000).toISOString(),
          }),
          agent('minion-machine', {
            role: 'minion',
            jobId: 'machine-row',
            supervision: { state: 'stopped', restarts: 0, breakerOpen: true, stopReason: 'quota_wall' },
          }),
        ],
        notifications: [notification('n-machine', { agentId: 'minion-machine' })],
        unackedActionRequired: 1,
      }),
    );
    const active = document.activeElement;
    expect(active).toBeInstanceOf(HTMLElement);
    // The fallback must be COLD's own disclosure (or its shortcut) — the
    // old first-match fallback would land on the unrelated FOR GRU toggle.
    const coldToggle = document.querySelector<HTMLElement>('.board-band[data-section="cold"] .board-band__more');
    const forGruToggle = document.querySelector<HTMLElement>('.board-band[data-section="for-gru"] .board-band__more');
    expect(active).not.toBe(forGruToggle);
    const isColdToggle = active === coldToggle;
    const isColdNav = (active as HTMLElement).classList.contains('board-nav__link') &&
      (active as HTMLElement).getAttribute('data-nav') === 'cold';
    expect(isColdToggle || isColdNav).toBe(true);
  });

  it('a round control whose row is gone resolves its owning job section from the snapshot', () => {
    const view = new BoardView(() => {});
    const job = baseJob({
      id: 'round-owner',
      status: 'in-review',
      rounds: [baseRound({ id: 'r-owner', status: 'live' })],
    });
    view.render(snapshot({ jobs: [job] }));
    document.querySelector<HTMLElement>('.board-job__meta')?.click(); // expand rounds
    const roundToggle = document.querySelector<HTMLElement>('.board-round__toggle');
    expect(roundToggle?.dataset.focusKey).toBe('round:r-owner');
    roundToggle?.focus();
    // The job moves to collapsed Cold: the round control is gone.
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'round-owner',
            status: 'working',
            rounds: [baseRound({ id: 'r-owner', status: 'live' })],
            lastAgentActivity: new Date(Date.now() - 90 * 60_000).toISOString(),
          }),
        ],
        agents: [
          agent('minion-round', {
            role: 'minion',
            jobId: 'round-owner',
            state: 'streaming',
            lastActivity: new Date(Date.now() - 90 * 60_000).toISOString(),
          }),
        ],
      }),
    );
    const active = document.activeElement;
    expect(active).toBeInstanceOf(HTMLElement);
    expect(active?.tagName).toBe('BUTTON');
    expect((active as HTMLElement).className).toContain('board-band__more');
    expect((active as HTMLElement).closest('.board-band')?.getAttribute('data-section')).toBe('cold');
  });
});

describe('crew rail Break Room', () => {
  beforeEach(mountBoardDom);

  it('renders the daily lesson from the snapshot and hides with no block', () => {
    const view = new BoardView(() => {});
    view.render(snapshot());
    expect(document.getElementById('board-break-room')?.childElementCount).toBe(0);
    view.render(snapshot({
      breakRoom: {
        date: '2026-12-19',
        lesson: { chapter: 'ops', chapterTitle: 'Ops chapter', slug: 'retry-bounded', text: 'Keep retries bounded.' },
        giphyApiKey: null,
      },
    }));
    expect(document.getElementById('board-break-room')?.textContent).toContain('Keep retries bounded.');
    expect(document.getElementById('board-break-room')?.querySelector('.break-room__card')).not.toBeNull();
  });
});

describe('managed repository overview in the crew rail', () => {
  beforeEach(mountBoardDom);

  const checked = '2026-01-01T00:00:00.000Z';
  const overview = {
    rows: [
      {
        key: 'alpha',
        displayName: 'alpha',
        linked: true,
        provider: 'github',
        host: 'github.com',
        link: 'https://github.com/acme/alpha',
        linkReason: null,
        fullName: 'acme/alpha',
        openPrs: 2,
        openIssues: 3,
        run: {
          state: 'running',
          status: 'in_progress',
          conclusion: null,
          workflow: 'checks',
          branch: 'main',
          runNumber: 8,
          url: 'https://github.com/acme/alpha/actions/runs/8',
          runCreatedAt: checked,
          runStartedAt: checked,
          runUpdatedAt: checked,
        },
        freshness: 'fresh',
        checkedAt: checked,
        lastAttemptAt: checked,
        error: null,
      },
      {
        key: 'beta',
        displayName: 'beta',
        linked: false,
        provider: null,
        host: null,
        link: null,
        linkReason: 'unsupported code host',
        fullName: null,
        openPrs: null,
        openIssues: null,
        run: null,
        freshness: 'unchecked',
        checkedAt: null,
        lastAttemptAt: null,
        error: null,
      },
    ],
  } as const;

  it('renders the read-only overview below the crew list without disturbing the crew', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        agents: [agent('worker-1', { role: 'minion', state: 'idle' })],
        repoOverview: overview,
      }),
    );
    const crew = document.getElementById('board-agents')!;
    const repos = document.getElementById('board-repos')!;
    expect(crew.querySelectorAll('.board-agent')).toHaveLength(1);
    expect(document.getElementById('rail-agents-count')?.textContent).toBe('1');
    expect(repos.querySelectorAll('.repo-row')).toHaveLength(2);
    expect(repos.querySelector('.repo-row__name')?.textContent).toBe('alpha');
    expect(repos.querySelectorAll('.repo-row__badge-text')[0]?.textContent).toBe('RUNNING');
    expect(repos.querySelectorAll('.repo-row__badge-text')[1]?.textContent).toBe('NOT LINKED');
    // The module lives after the crew panel in DOM order under the same rail
    // panel marker, so the CREW/TRANSCRIPTS toggle can hide it as one unit.
    expect(crew.compareDocumentPosition(repos) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(repos.dataset.railPanel).toBe('agents');
  });

  it('renders nothing when the snapshot carries no overview (pre-upgrade or first refresh pending)', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ agents: [agent('worker-1', { role: 'minion', state: 'idle' })] }));
    expect(document.getElementById('board-repos')?.childElementCount).toBe(0);
  });

  it('renders the explicit empty-registry note when the registry is empty', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ repoOverview: { rows: [] } as unknown as NonNullable<BoardSnapshot['repoOverview']> }));
    expect(document.getElementById('board-repos')?.textContent).toContain('No managed repositories');
  });

  it('replaces the previous overview on a live push instead of stacking rows', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ repoOverview: overview }));
    view.render(snapshot({ repoOverview: { rows: [overview.rows[0]] } as unknown as NonNullable<BoardSnapshot['repoOverview']> }));
    expect(document.querySelectorAll('#board-repos .repo-row')).toHaveLength(1);
  });
});
describe('board — megaminions nest under their heist', () => {
  beforeEach(mountBoardDom);

  /** Two implementation heists; one commissioned three specialist
   * reviewers (two still working, one delivered). */
  function familySnapshot(extra: readonly JobView[] = []): BoardSnapshot {
    const laneAt = (offsetMs: number): JobView['lane'] => ({
      branch: 'gru/rev',
      sha: 'c3f3b35deadbeef',
      status: 'active',
      createdAt: new Date(Date.now() - offsetMs).toISOString(),
    });
    return snapshot({
      jobs: [
        baseJob({ id: 'impl', title: 'Managed repositories overview', status: 'working', rounds: [] }),
        baseJob({ id: 'other', title: 'Dashboard slim strip', status: 'working', rounds: [] }),
        baseJob({ id: 'rev-blind', title: 'Review (blind)', status: 'working', rounds: [], parentJobId: 'impl', lane: laneAt(300_000) }),
        baseJob({ id: 'rev-edge', title: 'Review (edge)', status: 'working', rounds: [], parentJobId: 'impl', lane: laneAt(290_000) }),
        baseJob({ id: 'rev-verify', title: 'Review (verify)', status: 'delivered', rounds: [], parentJobId: 'impl', lane: laneAt(280_000) }),
        ...extra,
      ],
    });
  }

  function rowOf(id: string): HTMLElement {
    const row = document.querySelector<HTMLElement>(`.board-job[data-job-id="${id}"]`);
    if (row === null) throw new Error(`row ${id} missing`);
    return row;
  }

  it('counts heists only and hangs live megaminions under the parent row', () => {
    const view = new BoardView(() => {});
    view.render(familySnapshot());

    const inFlight = document.querySelector<HTMLElement>('#board-section-in-flight');
    expect(inFlight?.querySelector('.board-band__count')?.textContent).toBe('2 heists');
    const topLevel = [...(inFlight?.querySelectorAll<HTMLElement>('.board-band__rows > .board-job') ?? [])];
    expect(topLevel.map((row) => row.dataset.jobId).sort()).toEqual(['impl', 'other']);
    // The delivered reviewer is part of its heist, not a Settled heist.
    expect(document.querySelector('#board-section-settled .board-folded__count')?.textContent).toBe('0');

    const parent = rowOf('impl');
    expect(parent.querySelector(':scope > .board-job__meta .board-job__family-chip')?.textContent).toBe(
      '↳ 3 megaminions · 2 working · 1 delivered',
    );
    const live = [...parent.querySelectorAll<HTMLElement>(':scope > .board-job__family--live > .board-job--child')];
    expect(live.map((row) => row.dataset.jobId)).toEqual(['rev-blind', 'rev-edge']);
    const blind = rowOf('rev-blind');
    expect(blind.dataset.megaminion).toBe('true');
    expect(blind.querySelector('.board-job__agent-age')?.textContent).toMatch(/^megaminion \d+[smhd]$/);
    // A specialist is not a heist: no repo, no heist age on its row.
    expect(blind.querySelector('.board-job__repo')).toBeNull();
    expect(blind.querySelector('.board-job__lane-age')).toBeNull();
    expect(blind.textContent).not.toContain('heist ');
    // The parent keeps its own minion word; the concluded reviewer is
    // folded away until the heist is expanded.
    expect(parent.querySelector(':scope > .board-job__meta .board-job__agent-age')?.textContent).toMatch(/^minion /);
    expect(document.querySelector('.board-job[data-job-id="rev-verify"]')).toBeNull();
    expect(rowOf('other').querySelector('.board-job__family-chip')).toBeNull();
  });

  it('shows concluded megaminions inside the expanded heist; a nested row toggles itself, not its parent', () => {
    const view = new BoardView(() => {});
    view.render(familySnapshot());
    const parent = rowOf('impl');

    rowOf('rev-blind').querySelector<HTMLElement>('.board-job__meta')?.click();
    expect(rowOf('rev-blind').dataset.expanded).toBe('true');
    expect(parent.dataset.expanded).toBe('false');

    parent.querySelector<HTMLButtonElement>(':scope > .board-job__head .board-job__toggle')?.click();
    expect(parent.dataset.expanded).toBe('true');
    const concluded = parent.querySelector<HTMLElement>('.board-job__body .board-job__family--concluded');
    expect(concluded?.querySelector('.board-job__family-label')?.textContent).toBe('megaminions');
    const verify = rowOf('rev-verify');
    expect(concluded?.contains(verify)).toBe(true);

    // A nested row inside the parent's body still flips on a summary click.
    verify.querySelector<HTMLElement>('.board-job__meta')?.click();
    expect(verify.dataset.expanded).toBe('true');
    expect(parent.dataset.expanded).toBe('true');
  });

  it('a blocked megaminion stays surfaced in For Gru and names its heist', () => {
    const view = new BoardView(() => {});
    view.render(
      familySnapshot([
        baseJob({ id: 'rev-stuck', title: 'Review (stuck)', status: 'blocked', rounds: [], parentJobId: 'impl' }),
      ]),
    );
    expandForGru();
    const forGru = document.querySelector<HTMLElement>('#board-section-for-gru');
    expect(forGru?.querySelector('.board-band__count')?.textContent).toBe('1 thread · 0 incidents · 0 notifications');
    const stuck = rowOf('rev-stuck');
    expect(forGru?.contains(stuck)).toBe(true);
    const link = stuck.querySelector<HTMLButtonElement>('button.board-job__parent');
    expect(link?.textContent).toBe('↳ megaminion of Managed repositories overview');
    expect(stuck.querySelector('.board-job__agent-age')?.textContent).toMatch(/^megaminion /);
    expect(rowOf('impl').querySelector('.board-job__family-chip')?.textContent).toBe('↳ 3 megaminions · 2 working · 1 delivered');
    // The ↳ link jumps to the heist: its toggle takes focus; the surfaced
    // row itself does not flip open.
    link?.click();
    expect(document.activeElement).toBe(rowOf('impl').querySelector(':scope > .board-job__head .board-job__toggle'));
    expect(rowOf('rev-stuck').dataset.expanded).toBe('false');
  });

  it('a running specialist of a COLD heist stays visible in In flight and its link opens Cold to the heist', () => {
    const view = new BoardView(() => {});
    const stale = new Date(Date.now() - 6 * 3_600_000).toISOString();
    view.render(
      snapshot({
        jobs: [
          baseJob({
            id: 'impl',
            title: 'Quiet heist',
            status: 'working',
            rounds: [],
            lastAgentActivity: stale,
            lane: { branch: 'gru/impl', sha: 'c3f3b35deadbeef', status: 'active', createdAt: stale },
          }),
          baseJob({ id: 'rev-live', title: 'Review (live)', status: 'working', rounds: [], parentJobId: 'impl' }),
        ],
      }),
    );
    const inFlight = document.querySelector<HTMLElement>('#board-section-in-flight');
    expect(inFlight?.querySelector('.board-band__count')?.textContent).toBe('1 heist');
    const live = rowOf('rev-live');
    expect(inFlight?.contains(live)).toBe(true);
    expect(document.querySelector('#board-section-cold .board-band__body')?.hasAttribute('hidden')).toBe(true);
    live.querySelector<HTMLButtonElement>('button.board-job__parent')?.click();
    const cold = document.querySelector<HTMLElement>('#board-section-cold');
    expect(cold?.querySelector('.board-band__body')?.hasAttribute('hidden')).toBe(false);
    expect(cold?.contains(rowOf('impl'))).toBe(true);
    expect(document.activeElement).toBe(rowOf('impl').querySelector(':scope > .board-job__head .board-job__toggle'));
  });

  it('the HEISTS tracker counts the board\'s top-level rows: parents only while their specialists nest', () => {
    const value = familySnapshot();
    expect(boardKpis(value, new Date(), snapshotSections(value).topLevel).jobs.total).toBe(2);
    const view = new BoardView(() => {});
    view.render(value);
    expect(document.querySelector('#board-kpis [data-kpi="jobs.total"]')?.textContent).toBe('2');
    // The MEGAMINIONS card counts the specialists the HEISTS card leaves out.
    const mega = document.querySelector<HTMLElement>('.cockpit-card--megaminions')!;
    expect(mega.querySelector('[data-kpi="megaminions.live"]')?.textContent).toBe('2');
    expect(mega.querySelector('[data-kpi="megaminions.finished"]')?.textContent).toBe('1');
    expect(mega.querySelector('.cockpit-fact--note')?.textContent).toBe('across 1 heist');
    // A quiet board says none were commissioned — never a bare zero.
    view.render(snapshot({ jobs: [baseJob({ id: 'solo', status: 'working', rounds: [] })] }));
    expect(document.querySelector('.cockpit-card--megaminions [data-kpi="megaminions.live"]')?.textContent).toBe('0');
    expect(document.querySelector('.cockpit-card--megaminions .cockpit-fact--note')?.textContent).toBe('none commissioned');
  });
});

describe('R1: shared decision submissions, read-only gating and focus', () => {
  const stop = () =>
    notification('shared-submit', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision(),
    });

  it('a live push mid-submit keeps the same phase on both surfaces and refuses duplicates', async () => {
    let resolveCall!: (row: NotificationView) => void;
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveCall = resolve;
          }),
      ),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, client);
    const row = stop();
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    const bell = document.getElementById('notification-list')!;
    bell.querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!.click();
    // A live authoritative push arrives mid-submit: the phase survives on
    // BOTH surfaces because it lives in BoardView, not in the DOM.
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    const bandButton = document.getElementById('board-owner')!.querySelector<HTMLButtonElement>(
      '[data-action-id="notif:shared-submit:option:approve"]',
    )!;
    const bellButton = bell.querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!;
    expect(bandButton.textContent).toContain('ecording');
    expect(bellButton.textContent).toContain('ecording');
    expect(bandButton.getAttribute('aria-disabled')).toBe('true');
    expect(bellButton.getAttribute('aria-disabled')).toBe('true');
    expect(bell.querySelector('.board-notification__submission--submitting')).not.toBeNull();
    // The other surface cannot start a duplicate action either.
    bellButton.click();
    expect(client.decideNotification).toHaveBeenCalledTimes(1);
    resolveCall({
      ...row,
      decidedAt: '2026-01-01T00:10:00.000Z',
      decidedBy: 'web',
      decidedOption: 'approve',
    });
    await vi.waitFor(() =>
      expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded'),
    );
  });

  it.each(['decision_recorded', 'decision_changed', 'not_open', 'unknown_option'] as const)(
    'a stale %s conflict refreshes shared owner and bell state before choices return',
    async (code) => {
      let resolveRefresh!: () => void;
      const refresh = new Promise<void>((resolve) => {
        resolveRefresh = resolve;
      });
      const client = {
        ackNotification: vi.fn(() => Promise.resolve()),
        markNotificationShown: vi.fn(() => Promise.resolve(true)),
        decideNotification: vi.fn(() =>
          Promise.reject(new BoardApiError('/decision', code === 'unknown_option' ? 400 : 409, code, 'the decision state changed')),
        ),
        refetchSnapshot: vi.fn(() => refresh),
      } as unknown as import('../lib/board-client.js').BoardClient;
      const view = new BoardView(() => {}, client);
      const row = stop();
      view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
      (document.getElementById('notification-bell') as HTMLButtonElement).click();
      document
        .getElementById('notification-list')!
        .querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!
        .click();
      await vi.waitFor(() =>
        expect(document.getElementById('board-owner')!.querySelector('.board-notification__submission--reconciling')).not.toBeNull(),
      );
      expect(client.refetchSnapshot).toHaveBeenCalledTimes(1);
      const band = document.getElementById('board-owner')!;
      const bell = document.getElementById('notification-list')!;
      expect(band.querySelector('.board-notification__submission--reconciling')?.textContent).toContain('Refresh');
      expect(bell.querySelector('.board-notification__submission--reconciling')?.textContent).toContain('Refresh');
      expect(band.textContent).not.toContain('Not recorded');
      expect(bell.querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')?.getAttribute('aria-disabled')).toBe('true');
      band.querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!.click();
      bell.querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!.click();
      expect(client.decideNotification).toHaveBeenCalledTimes(1);

      const reconciled =
        code === 'decision_recorded'
          ? { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'other-view', decidedOption: 'keep' }
          : code === 'not_open'
            ? { ...row, resolvedAt: '2026-01-01T00:10:00.000Z', resolvedBy: 'producer' }
            : {
                ...row,
                decision: {
                  ...row.decision!,
                  options: [{ id: 'revised', label: 'Revised choice', consequence: 'Use the authoritative choices.' }],
                },
              };
      if (code === 'unknown_option' || code === 'decision_changed') {
        // A WebSocket push may have been queued before the refusal; it is
        // not the post-conflict authoritative HTTP refresh we are awaiting.
        view.render(snapshot({ notifications: [reconciled], unackedNeedsOwner: 1 }), 'push');
        expect(band.querySelector('.board-notification__submission--reconciling')).not.toBeNull();
      }
      view.render(snapshot({ notifications: [reconciled], unackedNeedsOwner: code === 'not_open' ? 0 : 1 }), 'http');
      resolveRefresh();
      expect(band.querySelector('.board-notification__submission--reconciling')).toBeNull();
      expect(band.querySelector('[data-action-id="notif:shared-submit:option:approve"]')).toBeNull();
      if (code === 'unknown_option' || code === 'decision_changed') {
        expect(band.querySelector('[data-action-id="notif:shared-submit:option:revised"]')).not.toBeNull();
        expect(band.textContent).toContain('Revised choice');
      }
    },
  );

  it('reconciles A→B→A option changes through the real server and BoardClient on both owner surfaces', async () => {
    const server = await startBoardServerHarness();
    const nativeFetch: typeof fetch = (input, init) => new Promise((resolve, reject) => {
      const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url, server.url);
      const request = nodeHttpRequest(target, {
        method: init?.method ?? 'GET',
        headers: init?.headers as Record<string, string> | undefined,
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 500 })));
      });
      request.on('error', reject);
      if (init?.signal?.aborted) request.destroy(new Error('request aborted'));
      init?.signal?.addEventListener('abort', () => request.destroy(new Error('request aborted')), { once: true });
      if (typeof init?.body === 'string') request.write(init.body);
      request.end();
    });
    const notificationId = 'joined-stale-options';
    const optionA = { id: 'alpha', label: 'Keep Alpha', consequence: 'Leave the current plan in place.' };
    const optionB = { id: 'alpha', label: 'Choose Beta', consequence: 'Use the revised plan.' };
    const notification = server.notifications.post({
      id: notificationId,
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Confirm the plan',
      detail: 'The discussion options may have changed.',
      decision: {
        question: 'Which plan should continue?',
        context: 'The discussion is being converted into a recordable choice.',
        recommendation: 'Review the current choices.',
        ifNothing: 'If you do nothing, nothing is chosen and the plan stays as it is.',
        reservedClass: 'scope-design',
        whyNotDelegable: 'Only the owner may select the plan.',
        options: [],
        discussion: true,
      },
    });
    let refreshPausedObserved = false;
    let refreshIsPaused!: () => void;
    const refreshPaused = new Promise<void>((resolve) => { refreshIsPaused = resolve; });
    let releaseRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let pauseNextBoardRead = false;
    const fetchImpl: typeof fetch = async (input, init) => {
      const path = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
      if (pauseNextBoardRead && path === '/api/board') {
        pauseNextBoardRead = false;
        refreshPausedObserved = true;
        refreshIsPaused();
        await refreshGate;
      }
      return nativeFetch(new URL(path, server.url), init);
    };
    const view = new BoardView(() => {});
    const client = new BoardClient(
      { token: server.token, host: '127.0.0.1', fetchImpl },
      {
        connection: () => {},
        snapshot: (current, source) => view.render(current, source),
        fatal: (message) => { throw new Error(message); },
      },
    );
    view.bindClient(client);

    const attachOptions = async (
      options: readonly { readonly id: string; readonly label: string; readonly consequence: string }[],
    ): Promise<void> => {
      const response = await nativeFetch(
        new URL(`/api/notifications/${notification.id}/decision-options`, server.url),
        {
          method: 'POST',
          headers: { authorization: `Bearer ${server.token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ options, by: 'gru' }),
        },
      );
      expect(response.status).toBe(200);
    };

    try {
      await attachOptions([optionA]);
      await client.refetchSnapshot();
      const band = document.getElementById('board-owner')!;
      const bell = document.getElementById('notification-bell') as HTMLButtonElement;
      const panel = document.getElementById('notification-list')!;
      const action = `[data-action-id="notif:${notification.id}:option:alpha"]`;
      expect(band.querySelector(action)?.textContent).toBe('Keep Alpha');
      bell.click();
      expect(panel.querySelector(action)?.textContent).toBe('Keep Alpha');
      await vi.waitFor(() => expect(server.api.getNotification(notificationId)?.shownAt).not.toBeNull());

      // The client still holds option id alpha with label A while the
      // authoritative server reuses alpha for B. The stale submission must
      // be refused, and its post-refusal GET is paused so the server can
      // return to A before that snapshot is served.
      await attachOptions([optionB]);
      pauseNextBoardRead = true;
      band.querySelector<HTMLButtonElement>(action)!.click();
      await vi.waitFor(() => expect(refreshPausedObserved).toBe(true));
      await refreshPaused;
      expect(server.api.getNotification(notificationId)).toMatchObject({
        decidedAt: null,
        decision: { options: [{ id: 'alpha', label: 'Choose Beta', consequence: 'Use the revised plan.' }] },
      });
      expect(band.querySelector('.board-notification__submission--reconciling')).not.toBeNull();
      expect(panel.querySelector('.board-notification__submission--reconciling')).not.toBeNull();
      expect(band.querySelector<HTMLButtonElement>(action)?.getAttribute('aria-disabled')).toBe('true');
      expect(panel.querySelector<HTMLButtonElement>(action)?.getAttribute('aria-disabled')).toBe('true');

      await attachOptions([optionA]);
      releaseRefresh();
      await vi.waitFor(() => {
        expect(band.querySelector('.board-notification__submission--reconciling')).toBeNull();
        expect(panel.querySelector('.board-notification__submission--reconciling')).toBeNull();
      });
      for (const surface of [band, panel]) {
        expect(surface.querySelector(action)?.textContent).toBe('Keep Alpha');
        expect(surface.querySelector('[data-action-id*="option:beta"]')).toBeNull();
        expect(surface.querySelector<HTMLButtonElement>(action)?.disabled).toBe(false);
      }
    } finally {
      releaseRefresh();
      client.stop();
      await server.close();
    }
  });

  it('a re-pair keeps prior decision controls read-only until the new client snapshot arrives', async () => {
    mountBoardDom();
    const row = notification('shared-decision-id', { routing: 'needs-owner', decision: ownerDecision() });
    const decided = { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const replacement = notification('shared-decision-id', {
      routing: 'needs-owner',
      decision: ownerDecision({
        question: 'Approve the replacement route?',
        options: [{ id: 'approve', label: 'Approve the replacement route', consequence: 'Gru prepares only this route.' }],
      }),
    });
    const replacementDecided = {
      ...replacement,
      decidedAt: '2026-01-01T00:11:00.000Z',
      decidedBy: 'web',
      decidedOption: 'approve',
    };
    const oldClient = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(decided)),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const newClient = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(replacementDecided)),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(oldClient);
    view.render(snapshot({ notifications: [row] }));
    const staleChoice = document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:shared-decision-id:option:approve"]')!;
    staleChoice.click();
    await vi.waitFor(() => expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded'));
    expect(oldClient.decideNotification).toHaveBeenCalledTimes(1);

    view.bindClient(newClient);
    expect(staleChoice.isConnected).toBe(false);
    expect(document.getElementById('board-owner')!.textContent).toContain('Approve the slim contract?');
    expect(document.getElementById('board-owner')!.textContent).not.toContain('Decision recorded');
    expect(
      document.getElementById('board-owner')!.querySelector('[data-action-id="notif:shared-decision-id:option:approve"]'),
    ).toBeNull();
    expect(
      document.getElementById('notification-list')!.querySelector('[data-action-id="notif:shared-decision-id:option:approve"]'),
    ).toBeNull();
    staleChoice.click();
    expect(oldClient.decideNotification).toHaveBeenCalledTimes(1); // detached button issued no second POST through its former client
    expect(newClient.decideNotification).not.toHaveBeenCalled();

    view.render(snapshot({ notifications: [replacement] }));
    const currentChoice = document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:shared-decision-id:option:approve"]');
    expect(currentChoice?.textContent).toBe('Approve the replacement route');
    expect(currentChoice?.disabled).toBe(false);
    expect(
      document.getElementById('notification-list')!.querySelector<HTMLButtonElement>(
        '[data-action-id="notif:shared-decision-id:option:approve"]',
      )?.textContent,
    ).toBe('Approve the replacement route');
    currentChoice?.click();
    expect(newClient.decideNotification).toHaveBeenCalledWith('shared-decision-id', 'approve', replacement.decision, 'test.notice', null);
  });

  it('a re-pair drops in-flight work begun for the old client (late replies change nothing)', async () => {
    let rejectCall!: (error: Error) => void;
    const oldClient = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(
        () =>
          new Promise((_resolve, reject) => {
            rejectCall = reject;
          }),
      ),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, oldClient);
    const row = stop();
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:shared-submit:option:approve"]')!
      .click();
    view.bindClient({
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(row)),
    } as unknown as import('../lib/board-client.js').BoardClient);
    rejectCall(new Error('late failure from the old client'));
    await Promise.resolve();
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    // No stale phase and no stale refusal text from the retired client.
    expect(document.querySelector('.board-notification__submission')).toBeNull();
    expect(document.getElementById('board-owner')!.textContent).not.toContain('Not recorded');
  });

  it('machine rows and closed receipts keep typed options read-only — no fake controls', () => {
    const view = new BoardView(() => {});
    view.render(
      snapshot({
        notifications: [
          notification('machine-typed', { routing: 'action-required', kind: 'supervision.breaker', decision: ownerDecision() }),
          notification('closed-typed', {
            routing: 'needs-owner',
            kind: 'gru.owner-escalation',
            decision: ownerDecision(),
            resolvedAt: '2026-01-01T00:05:00.000Z',
            resolvedBy: 'gru',
          }),
        ],
      }),
    );
    const bell = document.getElementById('notification-list')!;
    // The machine card renders in NEEDS GRU and the resolved owner row in
    // FEED — neither may offer a decision button its API refuses.
    const machineCard = bell.querySelector<HTMLElement>('[data-notification-id="machine-typed"]')!;
    const closedCard = bell.querySelector<HTMLElement>('[data-notification-id="closed-typed"]')!;
    expect(machineCard.querySelectorAll('[data-action-id]')).toHaveLength(0);
    expect(closedCard.querySelectorAll('[data-action-id]')).toHaveLength(0);
    // The options stay visible as information (read-only list).
    expect(machineCard.querySelector('.board-notification__options--readonly')).not.toBeNull();
    expect(closedCard.querySelector('.board-notification__options--readonly')).not.toBeNull();
  });

  it('a local re-render is not mistaken for incoming confirmation: the override dies only on a raw decided snapshot', async () => {
    const row = notification('override-race', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      decision: ownerDecision(),
    });
    const decidedRow = { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(decidedRow)),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [row] }));
    document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:override-race:option:approve"]')!
      .click();
    await vi.waitFor(() => expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded'));
    // Local re-renders (proposal state, receipt pages) must NOT count as
    // the server confirming: the override stays until a RAW snapshot
    // carries the recorded state.
    const localRerender = (view as unknown as { rerenderNotifications(): void }).rerenderNotifications.bind(view);
    localRerender();
    localRerender();
    // A delayed STALE snapshot arrives (undecided): the recorded state and
    // the hidden options must hold.
    view.render(snapshot({ notifications: [row] }));
    expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded');
    expect(
      document.getElementById('board-owner')!.querySelector('[data-action-id="notif:override-race:option:approve"]'),
    ).toBeNull();
    // Only an authoritative snapshot that carries the recorded state
    // retires the override.
    view.render(snapshot({ notifications: [decidedRow] }));
    expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded');
  });

  it('focus falls back to the card when the discuss control is replaced by attached options', () => {
    const discussion = notification('discuss-focus', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision({ options: [], discussion: true }),
    });
    const bridged = { ...discussion, decision: ownerDecision() };
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [discussion] }));
    const button = document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('.board-notification__discuss .board-ask__send')!;
    button.focus();
    // Gru attached agreed options through the bridge: the push replaces the
    // chat action with the real options, and focus stays inside the item.
    view.render(snapshot({ notifications: [bridged] }));
    const active = document.activeElement as HTMLElement;
    expect(document.getElementById('board-owner')!.contains(active)).toBe(true);
    expect(
      document.getElementById('board-owner')!.querySelector('[data-action-id="notif:discuss-focus:option:approve"]'),
    ).not.toBeNull();
  });

  it('focus falls back to the full notification id when its option marker is part of the id', () => {
    const id = 'notice:option:embedded';
    const row = notification(id, { routing: 'needs-owner', decision: ownerDecision() });
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [row] }));
    const option = document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:notice:option:embedded:option:approve"]')!;
    option.focus();
    view.render(
      snapshot({
        notifications: [
          { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' },
        ],
      }),
    );
    expect((document.activeElement as HTMLElement).dataset.notificationId).toBe(id);
  });

  it('the receipts pager keeps the effective view: a recorded decision stays recorded', async () => {
    const row = notification('pager-decide', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      decision: ownerDecision(),
    });
    const decidedRow = { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const client = {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(() => Promise.resolve(decidedRow)),
      fetchReceipts: vi.fn(() => Promise.resolve({ receipts: [notification('older-pager')], nextOffset: 1, hasMore: false })),
    } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {}, client);
    view.bindClient(client);
    view.render(
      snapshot({
        jobs: [baseJob({ id: 'pager-lane', status: 'merged', rounds: [] })],
        agents: [agent('minion-pager-lane', { role: 'minion', jobId: 'pager-lane' })],
        notifications: [row, notification('pager-receipt', { agentId: 'minion-pager-lane' })],
      }),
    );
    document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:pager-decide:option:approve"]')!
      .click();
    await vi.waitFor(() => expect(document.getElementById('board-owner')!.textContent).toContain('Decision recorded'));
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    document.querySelector<HTMLButtonElement>('.board-notification__more')!.click();
    await vi.waitFor(() =>
      expect(document.getElementById('notification-list')!.textContent).toContain('Notice older-pager'),
    );
    // The pagination re-render derived the effective view: the override
    // survives and no live option buttons resurrect on the bell copy.
    const bellCard = document.querySelector('#notification-list [data-notification-id="pager-decide"]')!;
    expect(bellCard.textContent).toContain('Decision recorded');
    expect(bellCard.querySelector('[data-action-id="notif:pager-decide:option:approve"]')).toBeNull();
  });

  it('focus lands on the card when a push removes the recorded option (band and bell)', async () => {
    const row = notification('focus-removed', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision(),
    });
    const decidedRow = { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    // Band: focus the option, then a push reports the decision was recorded.
    const bandOption = document
      .getElementById('board-owner')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:focus-removed:option:approve"]')!;
    bandOption.focus();
    view.render(snapshot({ notifications: [decidedRow], unackedNeedsOwner: 1 }));
    const bandActive = document.activeElement as HTMLElement;
    expect(document.getElementById('board-owner')!.contains(bandActive)).toBe(true);
    // Bell: same guarantee, and never the band's lookalike.
    (document.getElementById('notification-bell') as HTMLButtonElement).click();
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    const bellOption = document
      .getElementById('notification-list')!
      .querySelector<HTMLButtonElement>('[data-action-id="notif:focus-removed:option:approve"]')!;
    bellOption.focus();
    view.render(snapshot({ notifications: [decidedRow], unackedNeedsOwner: 1 }));
    const bellActive = document.activeElement as HTMLElement;
    expect(document.getElementById('notification-list')!.contains(bellActive)).toBe(true);
    expect(document.getElementById('board-owner')!.contains(bellActive)).toBe(false);
  });

  it('#791: a push puts the FOR YOU focus back without scrolling the page, on the same control or on its card (band and bell)', () => {
    // happy-dom has no layout: the proof is that every focus() a push makes
    // asks not to scroll (the browser check is e2e/for-you-focus-scroll).
    mountBoardDom(); // this describe mounts none of its own
    const row = notification('focus-scroll', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      detail: 'evidence',
      decision: ownerDecision(),
    });
    const decidedRow = { ...row, decidedAt: '2026-01-01T00:10:00.000Z', decidedBy: 'web', decidedOption: 'approve' };
    const option = '[data-action-id="notif:focus-scroll:option:approve"]';
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
    for (const surface of ['board-owner', 'notification-list'] as const) {
      const root = document.getElementById(surface)!;
      if (surface === 'notification-list') (document.getElementById('notification-bell') as HTMLButtonElement).click();
      view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 }));
      root.querySelector<HTMLButtonElement>(option)!.focus();
      // The same control comes back after a push.
      const same = focusOptionsDuring(() => view.render(snapshot({ notifications: [row], unackedNeedsOwner: 1 })));
      expect(document.activeElement, surface).toBe(root.querySelector(option));
      expect(same.length, surface).toBeGreaterThan(0);
      for (const options of same) expect(options, surface).toEqual({ preventScroll: true });
      // The option is gone (the decision was recorded elsewhere): the card takes the focus.
      const card = focusOptionsDuring(() => view.render(snapshot({ notifications: [decidedRow], unackedNeedsOwner: 1 })));
      const active = document.activeElement as HTMLElement;
      expect(root.contains(active), surface).toBe(true);
      expect(active.dataset.focusTarget, surface).toBe('card');
      expect(active.dataset.notificationId, surface).toBe('focus-scroll');
      expect(card.length, surface).toBeGreaterThan(0);
      for (const options of card) expect(options, surface).toEqual({ preventScroll: true });
    }
  });
});

/** The options of every focus() made while `run` runs. */
function focusOptionsDuring(run: () => void): (FocusOptions | undefined)[] {
  const calls: (FocusOptions | undefined)[] = [];
  const original = HTMLElement.prototype.focus;
  HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions): void {
    calls.push(options);
    original.call(this, options);
  };
  try {
    run();
  } finally {
    HTMLElement.prototype.focus = original;
  }
  return calls;
}


describe('GH-305 rendered mailbox lifecycle', () => {
  beforeEach(mountBoardDom);
  it('renders an unbound waiting incident with dependency, follow-up, receipt and distinct counter units', () => {
    const base = snapshot({ jobs: [], notifications: [] });
    const item: NonNullable<BoardSnapshot['mailbox']>['items'][number] = {
      id: 'incident:dream', subject: 'incident:lessons.dream-failed:book', kind: 'incident', jobId: null,
      title: 'Book dream failure', basis: 'exact-basis', reasons: [{ signal: 'dream-failed', label: 'lessons.dream-failed', basis: 'reason-basis' }],
      state: 'waiting', owner: 'producer', producerOwned: true, notificationIds: ['source-alert'],
      disposition: { state: 'waiting', basis: 'exact-basis', owner: 'producer', detail: 'producer repair', dependency: 'successful Book dream', recheckAt: '2026-10-11T00:25:01.000Z', references: [{ kind: 'decision', id: 'hold' }], recordedAt: '2026-10-11T00:20:01.000Z' },
      receipt: { basis: 'exact-basis', attentionKey: 'attention', source: 'wake', deliveryId: 'turn', receivedAt: '2026-10-11T00:20:02.000Z' },
      references: [{ kind: 'decision', id: 'hold' }], restrictions: ['producer alone closes'], attentionKey: 'attention',
    };
    const view = new BoardView(() => {});
    view.render({ ...base, mailbox: { items: [item], counts: { threads: 0, incidents: 1, notifications: 1, needsGru: 0 } } });
    expandForGru();
    const section = document.querySelector('#board-section-for-gru')!;
    expect(section.querySelector('.board-band__count')?.textContent).toBe('0 threads · 1 incident · 1 notification');
    expect(section.querySelector('.mailbox-incident')?.textContent).toContain('waiting · owner: producer');
    expect(section.textContent).toContain('successful Book dream');
    expect(section.textContent).toContain('decision:hold');
    expect(section.textContent).toContain('producer alone closes');
    expect(section.textContent).toContain('receipt: wake');
  });

  it('G09 source failure keeps rows and counts explicitly last-known until a fresh snapshot', () => {
    const view = new BoardView(() => {});
    const known = snapshot({ jobs: [baseJob({ status: 'blocked' })] });
    view.render(known);
    (view as unknown as { markUnavailable?: (message: string) => void }).markUnavailable?.('malformed evidence <script>');
    expect(document.querySelector('#board-section-for-gru')?.textContent).toContain('last-known');
    expect(document.querySelector('#board-section-for-gru')?.textContent).toContain('malformed evidence <script>');
    expect(document.querySelector('#board-section-for-gru script')).toBeNull();
    expandForGru();
    expect(document.querySelector('#board-section-for-gru')?.textContent).toContain('last-known');
    expect(document.querySelector('#board-section-for-gru .board-job')).not.toBeNull();
    view.render(known);
    expect(document.querySelector('#board-section-for-gru')?.textContent).not.toContain('last-known');
  });

  it('an absent mailbox renders unavailable and never guesses eligibility from blocked jobs', () => {
    const view = new BoardView(() => {});
    view.render({ ...snapshot({ jobs: [baseJob({ status: 'blocked' })] }), mailbox: null });
    expect(document.querySelector('#board-section-for-gru')?.textContent).toContain('unavailable');
    expect(document.querySelector('#board-section-for-gru .board-job')).toBeNull();
    expect(document.querySelector('[data-nav="for-gru"] .board-nav__count')?.textContent).toBe('—');
  });
});

describe('crew rail — show all (owner pick 2026-11-20; by count since 2026-12-20)', () => {
  beforeEach(mountBoardDom);

  const crewOf = (count: number) =>
    Array.from({ length: count }, (_, index) => agent(`crew-${String(index + 1).padStart(2, '0')}`, { role: 'minion', label: `worker ${index + 1}`, jobId: null }));
  const rowIds = (rail: HTMLElement): string[] => [...rail.querySelectorAll<HTMLElement>('.board-agent')].map((row) => row.dataset.agentId ?? '');

  it('a crew of up to five shows every row, with no control', () => {
    const rail = document.getElementById('board-agents')!;
    new BoardView(() => {}).render(snapshot({ jobs: [], agents: crewOf(5) }));
    expect(rail.querySelectorAll('.board-agent')).toHaveLength(5);
    expect(rail.querySelector('[data-section="crew-all"]')).toBeNull();
  });

  it('a crew of 24 shows its first four rows and "Show all 24", which opens the rest in place and folds back', () => {
    const rail = document.getElementById('board-agents')!;
    const crew = crewOf(24);
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [], agents: crew }));
    expect(rowIds(rail)).toEqual(crew.slice(0, 4).map((entry) => entry.id));
    let toggle = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    expect(toggle.textContent).toBe('Show all 24');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // The control closes the list, right under its last row.
    expect(rail.lastElementChild).toBe(toggle);
    toggle.click();
    toggle = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    expect(rowIds(rail)).toEqual(crew.map((entry) => entry.id));
    expect(toggle.textContent).toBe('Show fewer');
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(rail.classList.contains('board-agents--all')).toBe(true);
    expect(document.activeElement).toBe(toggle);
    // A snapshot push keeps the list open and the control focused.
    view.render(snapshot({ jobs: [], agents: crew }));
    toggle = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    expect(toggle.textContent).toBe('Show fewer');
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    expect(rowIds(rail)).toHaveLength(4);
    toggle = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    expect(toggle.textContent).toBe('Show all 24');
    expect(document.activeElement).toBe(toggle);
  });

  it('keeps today\'s order and bands: the history and disposed toggles follow "Show all", one click away', () => {
    const rail = document.getElementById('board-agents')!;
    const crew = [
      ...crewOf(10),
      agent('old-1', { role: 'minion', label: 'old one', jobId: null, runtime: 'historical' }),
      agent('gone-1', { role: 'minion', label: 'gone one', jobId: null, state: 'disposed', status: 'disposed' }),
    ];
    new BoardView(() => {}).render(snapshot({ jobs: [], agents: crew }));
    const sections = [...rail.children].map((node) => (node as HTMLElement).dataset.section ?? (node as HTMLElement).dataset.agentId);
    expect(sections).toEqual([...crew.slice(0, 4).map((entry) => entry.id), 'crew-all', 'history', 'disposed']);
    expect(rail.querySelector('[data-section="crew-all"]')?.textContent).toBe('Show all 10');
    rail.querySelector<HTMLButtonElement>('[data-section="history"]')!.click();
    expect(rail.querySelectorAll('.board-agent--historical')).toHaveLength(1);
    // Opening a band leaves the live crew folded.
    expect(rail.querySelector('[data-section="crew-all"]')?.textContent).toBe('Show all 10');
  });

  it('"Show fewer" settles the rail, then brings the control back into view', () => {
    const rail = document.getElementById('board-agents')!;
    new BoardView(() => {}).render(snapshot({ jobs: [], agents: crewOf(24) }));
    rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!.click();
    const order: string[] = [];
    rail.addEventListener('gru:rail-settle', () => order.push('settle'));
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scrollIntoView(this: HTMLElement) {
      order.push(`scroll:${this.dataset.section}`);
    });
    try {
      rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!.click();
    } finally {
      scrolled.mockRestore();
    }
    expect(order).toEqual(['settle', 'scroll:crew-all']);
  });

  it('restoring focus to the control after a push never scrolls the page', () => {
    const rail = document.getElementById('board-agents')!;
    const crew = crewOf(24);
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [], agents: crew }));
    rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!.focus();
    // Every focus() the rail makes from here on must opt out of scrolling:
    // a reader who scrolled away would otherwise be yanked back on each push.
    const calls: (FocusOptions | undefined)[] = [];
    const original = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function focus(this: HTMLElement, options?: FocusOptions): void {
      if (this.dataset.section === 'crew-all' || this.id === 'board-agents') calls.push(options);
      original.call(this, options);
    };
    try {
      view.render(snapshot({ jobs: [], agents: crew }));
      // Show all, then fold a crew that now fits: the control leaves and
      // focus goes to the rail itself, by the same rule.
      rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!.click();
      view.render(snapshot({ jobs: [], agents: crew.slice(0, 5) }));
      // The open state outlives the crew shrinking; a crew that fits has no control.
      expect(rail.querySelector('[data-section="crew-all"]')).toBeNull();
    } finally {
      HTMLElement.prototype.focus = original;
    }
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const options of calls) expect(options).toEqual({ preventScroll: true });
  });

  it('a push lets go of the focused control before emptying the rail, then takes focus back', () => {
    // A browser that settles focus when the focused element is removed does
    // layout at that moment; with the rail empty, the page it holds up
    // collapses and the reader is thrown to the top.
    const rail = document.getElementById('board-agents')!;
    const crew = crewOf(24);
    const view = new BoardView(() => {});
    view.render(snapshot({ jobs: [], agents: crew }));
    const first = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    first.focus();
    let rowsWhenBlurred = -1;
    first.addEventListener('blur', () => {
      rowsWhenBlurred = rail.querySelectorAll('.board-agent').length;
    });
    view.render(snapshot({ jobs: [], agents: crew }));
    expect(rowsWhenBlurred).toBe(4);
    const next = rail.querySelector<HTMLButtonElement>('[data-section="crew-all"]')!;
    expect(next).not.toBe(first);
    expect(document.activeElement).toBe(next);
  });
});


describe('MERGE beside OPEN PR on a ready row', () => {
  beforeEach(() => {
    mountBoardDom();
    vi.useFakeTimers();
  });
  afterEach(() => { vi.useRealTimers(); });
  const SHA = 'a'.repeat(40);
  const ready = (overrides = {}) => snapshot({
    ownerPrs: [{
      id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Tune', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
      sha: SHA, checkedAt: '2026-01-01T00:00:00.000Z', ...overrides,
    }],
  });
  const mergeClient = (mergeOwnerPr: ReturnType<typeof vi.fn>): BoardClient =>
    ({ mergeOwnerPr, refetchSnapshot: vi.fn(() => Promise.resolve()) }) as unknown as BoardClient;
  const button = (surface = '#board-owner') => document.querySelector<HTMLButtonElement>(`${surface} .board-owner__merge-button`)!;
  const cancel = () => document.querySelector<HTMLButtonElement>('#board-owner .board-owner__merge-cancel')!;
  const note = () => document.querySelector<HTMLElement>('#board-owner .board-owner__merge-note')!.textContent;
  const live = () => document.querySelector<HTMLElement>('.board-owner__live')?.textContent;
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const confirm = () => {
    button().click();
    vi.advanceTimersByTime(800);
    button().click();
  };

  it('asks first, survives a snapshot, merges the shown head once, and says so after the row is gone', async () => {
    let done = (): void => {};
    const mergeOwnerPr = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
    const client = mergeClient(mergeOwnerPr);
    const view = new BoardView(() => {}, client);
    view.render(ready());
    expect(button().previousElementSibling?.textContent).toBe('OPEN PR ↗');
    expect([button().textContent, cancel().hidden]).toEqual(['MERGE', true]);
    button().focus();
    button().click();
    expect(mergeOwnerPr).not.toHaveBeenCalled();
    view.render(ready());
    expect([button().textContent, cancel().hidden, note()]).toEqual(['YES, MERGE', false, 'Merge this pull request (at aaaaaaaa) on GitHub now?']);
    expect(live()).toBe(note());
    vi.advanceTimersByTime(800);
    button().click();
    button().click();
    expect(mergeOwnerPr.mock.calls).toEqual([['job-1', SHA]]);
    view.render(ready());
    expect(button().getAttribute('aria-disabled')).toBe('true');
    done();
    await flush();
    expect(button().textContent).toBe('MERGED ✓');
    expect(client.refetchSnapshot).toHaveBeenCalledTimes(1);
    view.render(snapshot({ ownerPrs: [] }));
    expect(document.querySelector('.board-owner__merge-outcome')?.textContent).toBe('✓ Merged on GitHub: Tune');
    expect(live()).toBe('Merged on GitHub.');
    expect(document.activeElement?.id).toBe('board-owner-head');
    vi.advanceTimersByTime(10_000);
    expect(document.querySelector('.board-owner__merge-outcome')).toBeNull();
  });

  it('a double click or a held key never answers the question', () => {
    const mergeOwnerPr = vi.fn(() => Promise.resolve());
    const view = new BoardView(() => {}, mergeClient(mergeOwnerPr));
    view.render(ready());
    button().click();
    vi.advanceTimersByTime(300);
    button().click();
    expect([mergeOwnerPr.mock.calls.length, button().textContent]).toEqual([0, 'YES, MERGE']);
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true, bubbles: true });
    button().dispatchEvent(held);
    expect(held.defaultPrevented).toBe(true);
    const pressed = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
    button().dispatchEvent(pressed);
    expect(pressed.defaultPrevented).toBe(false);
  });

  it('the band and the bell ask together: neither merges unasked', () => {
    const view = new BoardView(() => {}, mergeClient(vi.fn()));
    view.render(ready());
    const bell = '#notification-list';
    expect(button(bell).textContent).toBe('MERGE');
    button().click();
    expect([button().textContent, button(bell).textContent]).toEqual(['YES, MERGE', 'YES, MERGE']);
    expect(document.querySelector(`${bell} .board-owner__merge-note`)?.textContent).toContain('on GitHub now?');
  });

  it('the question is taken back by Cancel, by time, by a lost board, by a new head and by a re-pair', () => {
    const mergeOwnerPr = vi.fn();
    const view = new BoardView(() => {}, mergeClient(mergeOwnerPr));
    const ask = (): void => {
      view.render(ready());
      button().click();
      expect(button().textContent).toBe('YES, MERGE');
    };
    ask();
    cancel().focus();
    cancel().click();
    expect(button().textContent).toBe('MERGE');
    expect(document.activeElement).toBe(button());
    ask();
    vi.advanceTimersByTime(15_000);
    expect(button().textContent).toBe('MERGE');
    ask();
    view.markSnapshotStale();
    expect(button()).toBeNull();
    view.render(ready());
    expect(button().textContent).toBe('MERGE');
    ask();
    view.render(ready({ sha: 'b'.repeat(40) }));
    expect(button().textContent).toBe('MERGE');
    ask();
    view.bindClient(mergeClient(mergeOwnerPr));
    view.render(ready());
    expect(button().textContent).toBe('MERGE');
    expect(mergeOwnerPr).not.toHaveBeenCalled();
  });

  it('a refusal shows the server\'s words until its row leaves; a lost answer says it is unknown', async () => {
    const mergeOwnerPr = vi.fn()
      .mockRejectedValueOnce(new BoardApiError('/api/merge/owner', 409, 'not_ready', 'Not merged: a newer commit was pushed.'))
      .mockRejectedValueOnce(new Error('the network is down'));
    const view = new BoardView(() => {}, mergeClient(mergeOwnerPr));
    view.render(ready());
    confirm();
    await flush();
    expect([button().textContent, note()]).toEqual(['MERGE', 'Not merged: a newer commit was pushed.']);
    view.render(snapshot({ ownerPrs: [] }));
    view.render(ready());
    expect(note()).toBe('');
    confirm();
    await flush();
    expect(note()).toContain('could not tell whether it was merged');
  });

  it('a GitLab merge request, an unsafe link and a board with no client have no MERGE', () => {
    const view = new BoardView(() => {}, mergeClient(vi.fn()));
    view.render(ready({ provider: 'gitlab', prUrl: 'https://gitlab.example.test/acme/app/-/merge_requests/7' }));
    expect(button()).toBeNull();
    view.render(ready({ prUrl: 'javascript:alert(1)' }));
    expect(button()).toBeNull();
    mountBoardDom();
    new BoardView(() => {}).render(ready());
    expect(button()).toBeNull();
  });
});

describe('#712: Undo on a merge GC made, and why a ready pull request waits', () => {
  beforeEach(mountBoardDom);
  const merged = `merge.auto-merged:job-1:${'a'.repeat(40)}`;

  function undoClient(undoAutoMerge: ReturnType<typeof vi.fn>): BoardClient {
    return { ackNotification: vi.fn(() => Promise.resolve()), markNotificationShown: vi.fn(() => Promise.resolve()), undoAutoMerge } as unknown as BoardClient;
  }

  it('the first press says what happens, the second has GitHub open the revert, and its link replaces the button', async () => {
    const undoAutoMerge = vi.fn(() => Promise.resolve({ revertNumber: 99, revertUrl: 'https://github.com/acme/app/pull/99', already: false }));
    const view = new BoardView(() => {}, undoClient(undoAutoMerge));
    view.render(snapshot({ notifications: [notification(merged, { kind: 'merge.auto-merged', routing: 'fyi', severity: 'info' })] }));
    const button = document.querySelector<HTMLButtonElement>('.board-notification__undo-button')!;
    expect(button.textContent).toBe('Undo');
    button.click();
    expect(undoAutoMerge).not.toHaveBeenCalled();
    expect(button.textContent).toBe('Open a revert pull request');
    expect(document.querySelector('.board-notification__undo-note')?.textContent).toContain('you merge it');
    expect(document.querySelector('.board-notification__undo-note')?.getAttribute('aria-live')).toBe('polite');
    button.click();
    expect(undoAutoMerge).toHaveBeenCalledWith(merged);
    await vi.waitFor(() => expect(document.querySelector('.board-notification__undo-note a')?.textContent).toBe('Revert pull request #99'));
    expect(document.querySelector<HTMLAnchorElement>('.board-notification__undo-note a')?.href).toBe('https://github.com/acme/app/pull/99');
    expect(document.querySelector('.board-notification__undo-button')).toBeNull();
    expect(document.querySelector('.board-notification__undo-note')?.textContent).toBe('Revert pull request #99 is open: merge it on GitHub to undo the change.');
  });

  it('a revert that already exists is named without saying it is open', async () => {
    const undoAutoMerge = vi.fn(() => Promise.resolve({ revertNumber: 99, revertUrl: 'https://github.com/acme/app/pull/99', already: true }));
    const view = new BoardView(() => {}, undoClient(undoAutoMerge));
    view.render(snapshot({ notifications: [notification(merged, { kind: 'merge.auto-merged', routing: 'fyi', severity: 'info' })] }));
    const button = document.querySelector<HTMLButtonElement>('.board-notification__undo-button')!;
    button.click();
    button.click();
    await vi.waitFor(() => expect(document.querySelector('.board-notification__undo-note')?.textContent)
      .toBe('Revert pull request #99 already exists: if it is still open, merge it on GitHub to undo the change.'));
  });

  it('a refusal shows the server\'s words and the button can be pressed again', async () => {
    const undoAutoMerge = vi.fn(() => Promise.reject(new BoardApiError('/api/merge/undo', 502, 'github_failed', 'GitHub did not open a revert of acme/app PR #7. GC stays stopped in this repository.')));
    const view = new BoardView(() => {}, undoClient(undoAutoMerge));
    view.render(snapshot({ notifications: [notification(merged, { kind: 'merge.auto-merged', routing: 'fyi', severity: 'info' })] }));
    const button = document.querySelector<HTMLButtonElement>('.board-notification__undo-button')!;
    button.click();
    button.click();
    await vi.waitFor(() => expect(document.querySelector('.board-notification__undo-note')?.textContent).toBe('GitHub did not open a revert of acme/app PR #7. GC stays stopped in this repository.'));
    expect(button.disabled).toBe(false);
  });

  it('a failure with no words from the server says GC could not tell whether a revert exists', async () => {
    const undoAutoMerge = vi.fn(() => Promise.reject(new Error('the network is down')));
    const view = new BoardView(() => {}, undoClient(undoAutoMerge));
    view.render(snapshot({ notifications: [notification(merged, { kind: 'merge.auto-merged', routing: 'fyi', severity: 'info' })] }));
    const button = document.querySelector<HTMLButtonElement>('.board-notification__undo-button')!;
    // The first press asks for a second one.
    button.click();
    button.click();
    await vi.waitFor(() => expect(document.querySelector('.board-notification__undo-note')?.textContent)
      .toBe('GC could not tell whether a revert exists: look on GitHub, or press Undo again.'));
  });

  it('only an open notice of a merge GC made offers Undo', () => {
    const view = new BoardView(() => {}, undoClient(vi.fn()));
    view.render(snapshot({
      notifications: [
        notification(merged, { kind: 'merge.auto-merged', routing: 'fyi', severity: 'info', resolvedAt: '2026-01-01T00:01:00.000Z', resolvedBy: 'undo' }),
        notification('merge.auto-left:job-2:b', { kind: 'merge.auto-left', routing: 'fyi', severity: 'info' }),
      ],
    }));
    expect(document.querySelector('.board-notification__undo-button')).toBeNull();
  });

  it('a ready row in a repository where GC merges code says what it waits for', () => {
    const view = new BoardView(() => {});
    const ready = {
      id: 'owner-pr:job-ready', jobId: 'job-ready', jobTitle: 'Heist job-ready', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
    };
    view.render(snapshot({ ownerPrs: [{ ...ready, autoMergeNote: 'Waits for its branch to be updated: the main branch moved on since Perkins passed it.' }] }));
    expect(document.getElementById('board-owner')!.querySelector('.board-owner__auto-merge-note')?.textContent)
      .toBe('Waits for its branch to be updated: the main branch moved on since Perkins passed it.');
    view.render(snapshot({ ownerPrs: [ready] }));
    expect(document.getElementById('board-owner')!.querySelector('.board-owner__auto-merge-note')).toBeNull();
  });

  it('a no-checks ready row leaves an open board when its proof lapses, on the board\'s own clock, with no new snapshot', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:05:00.000Z'));
    try {
      const view = new BoardView(() => {});
      const held = snapshot({ ownerPrs: [{
        id: 'owner-pr:job-ready', jobId: 'job-ready', jobTitle: 'Heist job-ready', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
        sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
        noChecks: { testRun: 'passed', validUntil: '2026-01-01T00:05:10.000Z' },
      }] });
      view.render(held);
      const band = (): HTMLElement => document.getElementById('board-owner')!;
      expect(band().querySelectorAll('.board-owner__row--pr')).toHaveLength(1);
      vi.advanceTimersByTime(10_000); // at validUntil: still shown
      expect(band().querySelectorAll('.board-owner__row--pr')).toHaveLength(1);
      vi.advanceTimersByTime(1_000);
      expect(band().querySelectorAll('.board-owner__row--pr')).toHaveLength(0);
      expect(band().querySelector('.board-band__count')?.textContent).toBe('0 pending');
      expect(band().querySelector('.board-owner__clear')?.textContent).toContain('nothing needs you');
      expect(view.current).toBe(held);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a ready row with no checks says so and what was run instead, never "Checks are green" or "CI green"', () => {
    const view = new BoardView(() => {});
    const ready = {
      id: 'owner-pr:job-ready', jobId: 'job-ready', jobTitle: 'Heist job-ready', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
    };
    const ticks = (): string[] => [...document.getElementById('board-owner')!.querySelectorAll('.board-owner__tick')].map((tick) => tick.textContent ?? '');
    const text = (selector: string): string | null => document.getElementById('board-owner')!.querySelector(selector)?.textContent ?? null;
    view.render(snapshot({ ownerPrs: [{ ...ready, noChecks: { testRun: 'passed', validUntil: '2099-01-01T00:00:00.000Z' } }] }));
    expect(ticks()).toEqual(['Reviewed and approved', 'No checks run on this pull request', 'GC\u2019s full test run passed', 'Can be merged']);
    expect(text('.board-owner__basis')).toBe('No checks run on this pull request. GC\u2019s full test run passed and Perkins found no blockers.');
    expect(text('.board-owner__meta')).toContain('no checks at that head · GC test run passed');
    view.render(snapshot({ ownerPrs: [{ ...ready, noChecks: { testRun: 'not-run', validUntil: '2099-01-01T00:00:00.000Z' } }] }));
    expect(ticks()).toEqual(['Reviewed and approved', 'No checks run on this pull request', 'No tests were run', 'Can be merged']);
    expect(text('.board-owner__basis')).toBe('No checks run on this pull request, and this repository sets no test command for GC, so nothing was run. Perkins found no blockers.');
    expect(text('.board-owner__row--pr')).not.toMatch(/Checks are green|CI green/u);
    // A row whose checks passed reads as before.
    view.render(snapshot({ ownerPrs: [ready] }));
    expect(ticks()).toEqual(['Reviewed and approved', 'Checks are green', 'Can be merged']);
    expect(text('.board-owner__basis')).toBeNull();
    expect(text('.board-owner__meta')).toContain('CI green at that head');
  });
});

describe('#693: the Plan page links a heist to its job here', () => {
  beforeEach(mountBoardDom);

  it('opens the job the address names (?job=) once, with its row in view and focused, in a band that was shut', () => {
    history.replaceState(null, '', '/?job=merged-one');
    try {
      const view = new BoardView(() => {});
      const jobs = [baseJob({ id: 'merged-one', title: 'Shared list', status: 'merged' }), baseJob({ id: 'other', title: 'Other' })];
      view.render(snapshot({ jobs }));
      const row = document.querySelector<HTMLElement>('.board-job[data-job-id="merged-one"]');
      expect(row).not.toBeNull();
      expect(document.activeElement).toBe(row!.querySelector(':scope > .board-job__head .board-job__toggle'));
      // Once: the next snapshot leaves the focus where the owner put it.
      const focusedJob = (): string | null => document.activeElement?.closest<HTMLElement>('.board-job')?.dataset['jobId'] ?? null;
      expect(focusedJob()).toBe('merged-one');
      document.querySelector<HTMLElement>('.board-job[data-job-id="other"] .board-job__toggle')!.focus();
      view.render(snapshot({ jobs }));
      expect(focusedJob()).toBe('other');
    } finally {
      history.replaceState(null, '', '/');
    }
  });

  it('says in words when the address names a job the board does not hold, with the focus on the words', () => {
    history.replaceState(null, '', '/?job=gone-heist');
    try {
      const view = new BoardView(() => {});
      view.render(snapshot({ jobs: [baseJob({ id: 'other', title: 'Other' })] }));
      const notice = document.getElementById('board-job-missing');
      expect(notice?.textContent).toBe('That heist is no longer on the board.');
      expect(notice?.getAttribute('role')).toBe('status');
      expect(document.activeElement).toBe(notice);
    } finally {
      history.replaceState(null, '', '/');
    }
  });
});

describe('GAME DEV marker and task profile on the board', () => {
  beforeEach(mountBoardDom);

  it('shows the marker and resolved profile on a game heist row and plan row, and nothing on software rows', () => {
    const view = new BoardView(() => {});
    const gameJob = baseJob({
      id: 'job-game', title: 'Shared list', gameDev: true, profile: 'designer',
      taskProfile: { profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' },
      plan: { id: 'plan-game', name: 'A game' },
    });
    const planRow = {
      id: 'plan-game', name: 'A game', blueprintRevision: 1, shape: 'agreed' as const, openQuestions: 0, oldestWaitingAt: null, updatedAt: 't',
      build: null, gameDev: true as const,
    };
    view.render(snapshot({ jobs: [gameJob], plans: [planRow] }));
    expect(document.querySelector('.board-job[data-job-id="job-game"] .board-job__game')?.textContent).toBe('GAME DEV');
    expect(document.querySelector('.board-job[data-job-id="job-game"] .board-job__profile')?.textContent).toBe('Profile: designer · pi/astern/astra');
    expect(document.querySelector('.board-plan[data-plan-id="plan-game"] .board-plan__lead .board-plan__name')?.textContent).toBe('A game');
    expect(document.querySelector('.board-plan[data-plan-id="plan-game"] .board-plan__lead .board-plan__mode')?.textContent).toBe('GAME DEV');

    view.render(snapshot({ jobs: [baseJob({ id: 'job-software', title: 'Ordinary' })], plans: [] }));
    expect(document.querySelector('.board-job[data-job-id="job-software"] .board-job__game')).toBeNull();
    expect(document.querySelector('.board-job[data-job-id="job-software"] .board-job__profile')).toBeNull();
  });

  it('shows the recorded profile on a game heist no plan made, in flight and settled (#799)', () => {
    const view = new BoardView(() => {});
    const direct = baseJob({
      id: 'job-direct', title: 'Look review', gameDev: true, plan: null,
      taskProfile: { profile: 'designer', runtime: 'claude-code', model: 'fable', thinkingLevel: 'default' },
    });
    const finished = baseJob({
      id: 'job-finished', title: 'Fix heist', gameDev: true, plan: null, status: 'delivered',
      taskProfile: { profile: 'engineer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' },
    });
    view.render(snapshot({ jobs: [direct, finished] }));
    expect(document.querySelector('.board-band--in-flight .board-job[data-job-id="job-direct"] .board-job__profile')?.textContent)
      .toBe('Profile: designer · claude-code/fable');
    expect(document.querySelector('.board-band--settled .board-job[data-job-id="job-finished"] .board-job__profile')?.textContent)
      .toBe('Profile: engineer · pi/astern/astra');
    expect(document.querySelector('.board-job[data-job-id="job-direct"] .board-job__plan')).toBeNull();
  });
});

describe('game test checklist board renderer (#746)', () => {
  beforeEach(mountBoardDom);

  const HEAD = 'a'.repeat(40);

  function checklist(overrides: Record<string, unknown> = {}) {
    return {
      version: 1 as const,
      source: 'review' as const,
      headSha: HEAD,
      changed: {
        title: 'Combat tune', goal: 'Hit harder', planName: 'Sample', verify: ['npm test'], requirementIds: ['R1'],
        areas: [{ area: 'sim-logic', label: 'Simulation and logic', count: 1, paths: ['src/sim/tick.ts'] }],
      },
      agentItems: [
        { id: 'combat', label: 'Combat rules', required: true, ownerOnly: false, evidence: 'verify:full', state: 'passed' as const, detail: 'passed: verify:full run r1' },
        { id: 'look', label: 'Look at frames', required: true, ownerOnly: false, evidence: 'note', state: 'stale' as const, detail: 'evidence was recorded at bbbbbbbbbbbb; this review is at aaaaaaaaaaaa — record fresh evidence for this commit' },
      ],
      ownerItems: [
        { id: 'play', label: 'Play the build', required: true, ownerOnly: true, evidence: 'note', state: 'pending' as const, detail: 'waits for you' },
      ],
      counts: { agentRequired: 2, agentPassed: 1, agentFailed: 0, agentMissing: 1, ownerTotal: 1, ownerWaived: 0, ownerPending: 1 },
      blocked: true,
      ...overrides,
    };
  }

  function ownerPr(view = checklist()) {
    return {
      id: 'owner-pr:job-1', jobId: 'job-1', jobTitle: 'Combat tune', repo: 'demo',
      prUrl: 'https://github.com/example/demo/pull/7', sha: HEAD, checkedAt: '2026-01-01T00:00:00.000Z',
      testChecklist: view,
    };
  }

  it('renders an accessible checklist with plain words, read-only job detail, and a waiver form only in FOR YOU', () => {
    const client = { waiveTestChecklist: vi.fn(), refetchSnapshot: vi.fn().mockResolvedValue(undefined) } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(client);
    view.render(snapshot({ jobs: [baseJob({ id: 'job-1', title: 'Combat tune', testChecklist: checklist() as never })], ownerPrs: [ownerPr()] }));
    // Job detail is read-only: expand the row and find its checklist.
    const row = document.querySelector<HTMLElement>('.board-job[data-job-id="job-1"]')!;
    row.querySelector<HTMLButtonElement>('.board-job__toggle')!.click();
    const detail = row.querySelector<HTMLElement>('.board-checklist');
    expect(detail?.querySelector('.board-checklist__waive')).toBeNull();
    expect(detail?.querySelector('h3')?.textContent).toContain('Game test checklist');

    const band = document.querySelector<HTMLElement>('#board-owner .board-checklist')!;
    expect(band).not.toBeNull();
    expect(band.getAttribute('aria-labelledby')).toBe(band.querySelector('.board-checklist__title')?.id);
    expect(band.querySelectorAll('h3, h4').length).toBeGreaterThanOrEqual(4);
    expect(band.textContent).toContain('needs new evidence');
    expect(band.textContent).not.toContain('[stale]');
    expect(band.textContent).not.toContain('frozen at');
    expect(band.textContent).toContain('waits for you');
    expect(row.querySelector('.board-job__checklist-chip')?.textContent).toContain('Checklist 1/2 agent');
  });

  it('waives with a busy guard, keeps the open form and typed reason across push re-renders, restores focus, and shows plain refusals', async () => {
    let resolveWaive: (() => void) | null = null;
    const waiveTestChecklist = vi.fn(() => new Promise<void>((resolve) => { resolveWaive = resolve; }));
    const refetchSnapshot = vi.fn().mockResolvedValue(undefined);
    const client = { waiveTestChecklist, refetchSnapshot } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(client);
    view.render(snapshot({ ownerPrs: [ownerPr()] }));
    const band = (): HTMLElement => document.querySelector<HTMLElement>('#board-owner .board-checklist')!;
    band().querySelector<HTMLButtonElement>('.board-checklist__waive')!.click();
    const input = band().querySelector<HTMLInputElement>('.board-checklist__waive-reason')!;
    input.focus();
    input.value = 'Played on device';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    // A live snapshot push keeps the form open, the typed reason, and focus.
    view.render(snapshot({ ownerPrs: [ownerPr()] }));
    const afterPush = band().querySelector<HTMLInputElement>('.board-checklist__waive-reason')!;
    expect(afterPush.value).toBe('Played on device');
    expect(afterPush.closest<HTMLElement>('.board-checklist__waive-form')!.hidden).toBe(false);
    expect(document.activeElement).toBe(afterPush);

    const confirm = band().querySelector<HTMLButtonElement>('.board-checklist__waive-confirm')!;
    confirm.click();
    confirm.click();
    expect(waiveTestChecklist).toHaveBeenCalledTimes(1);
    expect(waiveTestChecklist).toHaveBeenCalledWith('job-1', 'play', 'Played on device');
    const busy = band().querySelector<HTMLButtonElement>('.board-checklist__waive-confirm')!;
    expect(busy.disabled).toBe(true);
    expect(busy.textContent).toContain('Recording');
    expect(band().querySelector('[role="status"]')?.textContent).toContain('Recording');
    resolveWaive!();
    await Promise.resolve();
    await Promise.resolve();
    expect(refetchSnapshot).toHaveBeenCalledTimes(1);

    // A refusal shows the server's plain detail and re-enables the button.
    waiveTestChecklist.mockRejectedValueOnce(new BoardApiError('/api/test-checklist/waiver', 409, 'waiver_not_owner_item', 'only owner checks can be waived'));
    view.render(snapshot({ ownerPrs: [ownerPr()] }));
    band().querySelector<HTMLButtonElement>('.board-checklist__waive')!.click();
    const reason = band().querySelector<HTMLInputElement>('.board-checklist__waive-reason')!;
    reason.value = 'try';
    reason.dispatchEvent(new Event('input', { bubbles: true }));
    band().querySelector<HTMLButtonElement>('.board-checklist__waive-confirm')!.click();
    await Promise.resolve();
    await Promise.resolve();
    const refused = band();
    expect(refused.querySelector('[role="status"]')?.textContent).toBe('Not recorded — only owner checks can be waived.');
    expect(refused.querySelector<HTMLButtonElement>('.board-checklist__waive-confirm')!.disabled).toBe(false);
  });
  it('ticks an owner check done for this commit from FOR YOU, guards double clicks, and shows a refusal plainly (#749 review, #6)', async () => {
    let resolveTick: (() => void) | null = null;
    const tickTestChecklist = vi.fn(() => new Promise<void>((resolve) => { resolveTick = resolve; }));
    const refetchSnapshot = vi.fn().mockResolvedValue(undefined);
    const client = { tickTestChecklist, waiveTestChecklist: vi.fn(), refetchSnapshot } as unknown as import('../lib/board-client.js').BoardClient;
    const view = new BoardView(() => {});
    view.bindClient(client);
    view.render(snapshot({ jobs: [baseJob({ id: 'job-1', title: 'Combat tune', testChecklist: checklist() as never })], ownerPrs: [ownerPr()] }));
    const row = document.querySelector<HTMLElement>('.board-job[data-job-id="job-1"]')!;
    row.querySelector<HTMLButtonElement>('.board-job__toggle')!.click();
    expect(row.querySelector('.board-checklist .board-checklist__done')).toBeNull();
    const band = (): HTMLElement => document.querySelector<HTMLElement>('#board-owner .board-checklist')!;
    const done = band().querySelector<HTMLButtonElement>('.board-checklist__done')!;
    expect(done.textContent).toBe('Done');
    // Until there is something to say, the waiver form's status is the row's only one.
    expect(band().querySelectorAll('.board-checklist__owner [role="status"]')).toHaveLength(1);
    expect(done.getAttribute('aria-label')).toBe('Mark owner check done for this commit: Play the build');
    done.click();
    done.click();
    expect(tickTestChecklist).toHaveBeenCalledTimes(1);
    expect(tickTestChecklist).toHaveBeenCalledWith('job-1', 'play');
    expect(band().querySelector<HTMLButtonElement>('.board-checklist__done')!.disabled).toBe(true);
    resolveTick!();
    await Promise.resolve();
    await Promise.resolve();
    expect(refetchSnapshot).toHaveBeenCalledTimes(1);
    // The refreshed snapshot reads "checked by you", with no Done or Waive.
    const checked = checklist({
      ownerItems: [{ id: 'play', label: 'Play the build', required: true, ownerOnly: true, evidence: 'note', state: 'passed' as const, detail: 'checked by you' }],
      counts: { agentRequired: 2, agentPassed: 1, agentFailed: 0, agentMissing: 1, ownerTotal: 1, ownerWaived: 0, ownerDone: 1, ownerPending: 0 },
    });
    view.render(snapshot({ jobs: [baseJob({ id: 'job-1', title: 'Combat tune', testChecklist: checked as never })], ownerPrs: [ownerPr(checked)] }));
    expect(band().querySelector('.board-checklist__owner .board-checklist__state--passed')?.textContent).toBe('checked by you');
    expect(band().querySelector('.board-checklist__done')).toBeNull();
    expect(band().querySelector('.board-checklist__waive')).toBeNull();
    expect(document.querySelector('.board-job[data-job-id="job-1"] .board-job__checklist-chip')?.textContent).toContain('1/1 owner');

    tickTestChecklist.mockRejectedValueOnce(new BoardApiError('/api/test-checklist/done', 409, 'checklist_not_frozen', 'the checklist is still the planned one'));
    view.render(snapshot({ ownerPrs: [ownerPr()] }));
    band().querySelector<HTMLButtonElement>('.board-checklist__done')!.click();
    await Promise.resolve();
    await Promise.resolve();
    expect(band().querySelectorAll('.board-checklist__owner [role="status"]')).toHaveLength(2);
    const message = band().querySelector<HTMLElement>('.board-checklist__done-message')!;
    expect(message.textContent).toBe('Not recorded — the checklist is still the planned one.');
    expect(band().querySelector<HTMLButtonElement>('.board-checklist__done')!.disabled).toBe(false);
  });
});

describe('FOR YOU decision board row (#745)', () => {
  beforeEach(mountBoardDom);

  const boardQuestion = {
    planId: 'plan-pantry', key: 'board-layout', seq: 1, status: 'open', cardRevision: 1,
    card: {
      kind: 'options', question: 'How should the pantry look?', context: 'The shared list is where you check what you have.',
      tag: 'look',
      options: [
        { id: 'list', label: 'A list', consequence: 'One item a row.', tradeoffs: 'Slower to tap than cards.' },
        { id: 'grid', label: 'A grid', consequence: 'Cards two across.', tradeoffs: 'Fewer items fit.' },
      ],
      recommendedOption: 'list', recommendation: 'A list reads quickest in the shop.', keep: null,
      board: { releases: ['shared-list'] },
    },
    answer: null, note: null, answeredBy: null, askedAt: '2026-12-15T10:00:00.000Z', answeredAt: null, parkedAt: null,
  };
  const blueprintDoc = {
    shape: 'agreed',
    sections: { what: 'A shared list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', today: null, how: null },
    requirements: [{ id: 'R1', text: 'Both see the same list.' }],
    assumptions: [], ideas: [], flow: null,
    build: { heists: [{ key: 'shared-list', title: 'Shared list', goal: 'One list.', verify: 'Both see it.', covers: ['R1'], after: [], because: null }] },
  };
  const planView = {
    plan: { id: 'plan-pantry', name: 'Pantry Pal', repo: 'pantry', status: 'planning', blueprintRevision: 1, createdAt: 't', updatedAt: 't' },
    blueprint: { planId: 'plan-pantry', revision: 1, createdAt: 't', format: 2, document: blueprintDoc },
    questions: [boardQuestion], marks: [], notes: [], helpers: [], unreadableNotes: 0, unreadableHelpers: 0,
    research: [], unreadableResearch: 0, researchSearch: false, pictures: [],
  };
  const planBuild = {
    planId: 'plan-pantry', revision: 1, shape: 'agreed', sha256: 'a'.repeat(64), repo: 'pantry',
    holds: [{ key: 'board-layout', reason: 'waiting', steps: [], wholePlan: false, heists: ['shared-list'], board: true }],
    limits: [],
    heists: [{ key: 'shared-list', title: 'Shared list', handover: 'new', entry: null, base: null, changes: [], moves: [] }],
    dropped: [], blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: true }, approvals: [], mergedBy: 'owner', notesWaiting: [],
  };
  const approved = {
    approval: { approvalId: 'v1-abc', planId: 'plan-pantry', revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], moved: [], cancelled: [], blueprintFile: false, repo: 'pantry', after: null, approvedAt: 't' },
    handedOver: [{ key: 'shared-list', title: 'Shared list', entryId: 'entry-1', state: 'ready' }], cancelled: [], again: false, words: 'Approved.',
  };

  it('says what approving the board does: the heists it releases, or that a board releasing none records the choice and starts nothing', () => {
    const view = new BoardView(() => {});
    const words = (releaseCount: number): string | null | undefined => {
      view.render(snapshot({
        plans: [{
          id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed', openQuestions: 1,
          oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
          boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount }],
        }],
      }));
      return document.querySelector('#board-owner .board-owner__row--plan-board .board-owner__plan-consequence')?.textContent;
    };
    expect(words(0)).toBe('Pick one option, add a note if you like, then approve it. Your choice is recorded; nothing starts.');
    expect(words(1)).toBe('Pick one option, add a note if you like, then approve once to release the heist it names.');
    expect(words(2)).toBe('Pick one option, add a note if you like, then approve once to release the 2 heists it names.');
  });

  it('shows one row from the metadata summary and lazy-loads the board view, build view and pictures only when opened', async () => {
    const view = new BoardView(() => {});
    const planClient = {
      view: vi.fn(async () => planView), build: vi.fn(async () => planBuild), approveBuild: vi.fn(async () => approved),
      say: vi.fn(async () => ({ message: {}, turn: {} })), picture: vi.fn(async () => new Blob()), addNote: vi.fn(async () => ({})), boardHistory: vi.fn(async () => []),
    };
    view.setPlanClient(planClient as never);
    view.render(snapshot({
      plans: [{
        id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed', openQuestions: 1,
        oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
        boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
      }],
    }));
    const row = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board');
    expect(row?.dataset['reason']).toBe('board');
    expect(row?.textContent).toContain('Choose an option on Pantry Pal: How should the pantry look?');
    expect(row?.textContent).toContain('2 options · Recommended: A list');
    expect(row?.querySelector('.board-owner__board-link')?.getAttribute('href')).toBe('/plan/plan-pantry?card=board-layout&board=1');
    // Nothing beyond the snapshot is read until the owner expands the row.
    expect(planClient.view).not.toHaveBeenCalled();
    expect(planClient.build).not.toHaveBeenCalled();
    expect(row?.querySelector('.plan-board')).toBeNull();
    const expand = row!.querySelector<HTMLButtonElement>('button.board-owner__plan-open')!;
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(expand.textContent).toBe('Review the board');
    expand.click();
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
    expect(planClient.view).toHaveBeenCalledTimes(1);
    expect(planClient.build).toHaveBeenCalledTimes(1);
    const opened = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board')!;
    expect(opened.querySelector<HTMLButtonElement>('button.board-owner__plan-open')?.getAttribute('aria-expanded')).toBe('true');
    const board = opened.querySelector<HTMLElement>('.plan-board')!;
    expect(board.querySelector('.plan-board__recommend')?.textContent).toContain('Margo recommends: A list');
    expect([...board.querySelectorAll<HTMLElement>('.plan-board__option')].map((node) => node.dataset['option'])).toEqual(['list', 'grid']);
    // BUILD's inline board can open wide over the page.
    expect(board.querySelector('.plan-board__wider')?.textContent).toBe('Wider');
    // Choosing and approving posts the decision through the plan client.
    board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    const note = board.querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    note.value = 'Grid for Sam.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    board.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    for (let turn = 0; turn < 6; turn += 1) await Promise.resolve();
    expect(planClient.approveBuild).toHaveBeenCalledWith('plan-pantry', {
      revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'grid', note: 'Grid for Sam.', cardRevision: 1 },
    });
    // Folding and reopening keeps the loaded board and reads nothing again.
    const after = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board')!;
    after.querySelector<HTMLButtonElement>('button.board-owner__plan-open')!.click();
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    const hidden = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board')!;
    expect(hidden.querySelector<HTMLElement>('.board-owner__board')?.hidden).toBe(true);
    hidden.querySelector<HTMLButtonElement>('button.board-owner__plan-open')!.click();
    for (let turn = 0; turn < 4; turn += 1) await Promise.resolve();
    // Reopening reads the view and build again (never a stale cache).
    expect(planClient.view).toHaveBeenCalledTimes(2);
    expect(planClient.build).toHaveBeenCalledTimes(2);
    expect(document.querySelector('#board-owner .board-owner__row--plan-board .plan-board')).not.toBeNull();
  });

  it('refetches after Ask while Margo rewords, keeps the draft and approves the newest cardRevision; stale build refusal refreshes in place and keeps the note', async () => {
    const view = new BoardView(() => {});
    const freshQuestion = (revision: number, label = 'A list') => ({
      ...boardQuestion,
      cardRevision: revision,
      card: {
        ...boardQuestion.card,
        options: [
          { ...boardQuestion.card.options[0]!, label },
          boardQuestion.card.options[1]!,
        ],
      },
    });
    let currentView: Record<string, unknown> = { ...planView, turn: { state: 'thinking', partial: '' } };
    const currentBuild: Record<string, unknown> = planBuild;
    let questionRevision = 1;
    let failApprove = false;
    const calls = { view: 0, build: 0 };
    const planClient = {
      view: vi.fn(async () => { calls.view += 1; return currentView; }),
      build: vi.fn(async () => { calls.build += 1; return currentBuild; }),
      approveBuild: vi.fn(async () => {
        if (failApprove) {
          currentView = { ...planView, questions: [freshQuestion(2, 'A list, reworded')], turn: { state: 'idle', partial: '' } };
          questionRevision = 2;
          failApprove = false;
          throw new Error('question "board-layout" is not the card that was shown (it is at revision 2, not 1): show the card as it is now and answer that');
        }
        return approved;
      }),
      say: vi.fn(async () => {
        currentView = { ...planView, turn: { state: 'thinking', partial: '' } };
        return { message: { id: 9, planId: 'plan-pantry', author: 'owner', questionKey: 'board-layout', about: null, createdAt: 't', deliveredAt: null, body: 'Show a darker look' }, turn: { state: 'thinking', partial: '' } };
      }),
      picture: vi.fn(async () => new Blob()), addNote: vi.fn(async () => ({})), boardHistory: vi.fn(async () => []),
    };
    view.setPlanClient(planClient as never);
    const plan = {
      id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed' as const, openQuestions: 1,
      oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
      boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
    };
    view.render(snapshot({ plans: [plan] }));
    document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    // Margo is working: the inline board disables Approve with her words.
    let board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    expect(board.querySelector('.plan-board__wait')?.textContent).toContain('Margo is working on the plan.');
    expect(board.querySelector<HTMLButtonElement>('.plan-board__approve')?.getAttribute('aria-disabled')).toBe('true');
    const note = board.querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    note.value = 'Keep this note across the reword.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    // Focus stays in the note across a snapshot push while she works.
    note.focus();
    view.render(snapshot({ plans: [{ ...plan, updatedAt: 't2', boards: [{ ...plan.boards![0]!, askedAt: '2026-12-15T10:01:00.000Z' }] }] }));
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    expect(document.activeElement?.className).toBe('plan-board__note');
    expect(document.querySelector<HTMLTextAreaElement>('#board-owner .plan-board__note')?.value).toBe('Keep this note across the reword.');
    // Ask for another take sends the message without answering.
    board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    board.querySelector<HTMLInputElement>('.plan-board__ask-box')!.value = 'Show a darker look';
    board.querySelector<HTMLButtonElement>('.plan-board__ask')!.click();
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    expect(planClient.say).toHaveBeenCalledWith('plan-pantry', 'Show a darker look', 'board-layout');
    board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    expect(board.querySelector('.plan-board__wait')?.textContent).toContain('Margo is working');
    // Margo rewords the card; the snapshot summary changes and the row
    // refetches, remounting the newest wording with the kept draft.
    questionRevision = 2;
    currentView = { ...planView, questions: [freshQuestion(2, 'A list, reworded')], turn: { state: 'idle', partial: '' } };
    const beforeAskLoads = calls.view;
    view.render(snapshot({ plans: [{ ...plan, blueprintRevision: 2, updatedAt: 't3', boards: [{ ...plan.boards![0]!, askedAt: '2026-12-15T10:02:00.000Z' }] }] }));
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(calls.view).toBeGreaterThan(beforeAskLoads);
    board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    expect(board.querySelector('.plan-board__pick')?.textContent).toContain('A list, reworded');
    expect(board.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note across the reword.');
    expect(board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    // A refusal refreshes the newest card, shows the route words, and keeps
    // the note and choice; the retry then sends the newest cardRevision.
    failApprove = true;
    board.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    expect(board.querySelector('.plan-board__error')?.textContent).toContain('is not the card that was shown');
    expect(board.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note across the reword.');
    expect(board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    board.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(planClient.approveBuild).toHaveBeenLastCalledWith('plan-pantry', expect.objectContaining({
      decision: { key: 'board-layout', optionId: 'grid', note: 'Keep this note across the reword.', cardRevision: questionRevision },
    }));
    // A row that leaves the snapshot destroys its state; the next board of
    // the same plan and key starts fresh.
    view.render(snapshot({ plans: [] }));
    expect(document.querySelector('#board-owner .board-owner__row--plan-board')).toBeNull();
    const loadsBefore = calls.view;
    view.render(snapshot({ plans: [plan] }));
    document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    expect(calls.view).toBe(loadsBefore + 1);
  });

  it('reads the plan again while Margo works no more than every 2 s, backing off to 5 s, and stops once she is idle (#745 review)', async () => {
    vi.useFakeTimers();
    try {
      const view = new BoardView(() => {});
      let turn = 'thinking';
      const planClient = {
        view: vi.fn(async () => ({ ...planView, turn: { state: turn, partial: '' } })), build: vi.fn(async () => planBuild), approveBuild: vi.fn(async () => approved),
        say: vi.fn(async () => ({ message: {}, turn: {} })), picture: vi.fn(async () => new Blob()), addNote: vi.fn(async () => ({})), boardHistory: vi.fn(async () => []),
      };
      view.setPlanClient(planClient as never);
      view.render(snapshot({
        plans: [{
          id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed', openQuestions: 1,
          oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
          boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
        }],
      }));
      document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
      await vi.advanceTimersByTimeAsync(0);
      expect(planClient.view).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_900);
      expect(planClient.view).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(planClient.view).toHaveBeenCalledTimes(2);
      // 2 s, 3 s, 4 s, then every 5 s: a minute of her work reads it 14 times, not 120.
      await vi.advanceTimersByTimeAsync(58_000);
      expect(planClient.view).toHaveBeenCalledTimes(14);
      expect(planClient.build).toHaveBeenCalledTimes(14);
      turn = 'idle';
      await vi.advanceTimersByTimeAsync(5_000);
      expect(planClient.view).toHaveBeenCalledTimes(15);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(planClient.view).toHaveBeenCalledTimes(15);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes an inline board after a stale build refusal and retries with the newest build revision and repository', async () => {
    const view = new BoardView(() => {});
    let currentBuild: Record<string, unknown> = planBuild;
    let currentView: Record<string, unknown> = planView;
    let rejectOnce = true;
    const planClient = {
      view: vi.fn(async () => currentView),
      build: vi.fn(async () => currentBuild),
      approveBuild: vi.fn(async () => {
        if (rejectOnce) {
          rejectOnce = false;
          currentBuild = {
            ...planBuild, revision: 2, sha256: 'b'.repeat(64), repo: 'pantry-2',
            holds: [],
            heists: [{ ...planBuild.heists[0]!, title: 'Shared list, updated' }],
            blueprintFile: { path: '.gru-command/plans/pantry-pal.md', current: false },
          };
          currentView = {
            ...planView,
            blueprint: {
              ...planView.blueprint, revision: 2,
              document: {
                ...blueprintDoc,
                build: { heists: [{ ...blueprintDoc.build.heists[0]!, title: 'Shared list, updated' }] },
              },
            },
          };
          throw new Error('the build plan changed since you read it: read it again');
        }
        return {
          ...approved,
          approval: { ...approved.approval, approvalId: 'v2-new', revision: 2, sha256: 'b'.repeat(64), repo: 'pantry-2', blueprintFile: true },
        };
      }),
      say: vi.fn(async () => ({ message: {}, turn: {} })), picture: vi.fn(async () => new Blob()), addNote: vi.fn(async () => ({})), boardHistory: vi.fn(async () => []),
    };
    view.setPlanClient(planClient as never);
    const plan = {
      id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed' as const, openQuestions: 1,
      oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
      boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
    };
    view.render(snapshot({ plans: [plan] }));
    document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
    for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
    let board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    const note = board.querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    note.value = 'Keep this note on a stale build.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    expect(board.querySelector('.plan-board__releases')?.textContent).toBe('Releases for the build: Shared list. Build in pantry.');
    board.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    for (let turn = 0; turn < 12; turn += 1) await Promise.resolve();
    board = document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board .plan-board')!;
    // The refusal refreshed the build view in place: newest repo/copy state,
    // route words shown, and the owner's note and option still kept.
    expect(board.querySelector('.plan-board__error')?.textContent).toContain('the build plan changed since you read it');
    expect(board.querySelector('.plan-board__releases')?.textContent).toBe('Releases for the build: Shared list, updated. Build in pantry-2.');
    expect(board.querySelector<HTMLTextAreaElement>('.plan-board__note')?.value).toBe('Keep this note on a stale build.');
    expect(board.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    expect(board.querySelector<HTMLButtonElement>('.plan-board__approve')!.getAttribute('aria-disabled')).toBeNull();
    board.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    expect(planClient.approveBuild).toHaveBeenLastCalledWith('plan-pantry', {
      revision: 2, sha256: 'b'.repeat(64), selected: ['shared-list'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'grid', note: 'Keep this note on a stale build.', cardRevision: 1 },
    });
  });

  it('shows the board row without the generic questions row when it is the only waiting card', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({
      plans: [{
        id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed', openQuestions: 1,
        oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
        boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
      }],
    }));
    expect(document.querySelectorAll('#board-owner .board-owner__row--plan-board')).toHaveLength(1);
    expect(document.querySelectorAll('#board-owner .board-owner__row--plan[data-reason="questions"]')).toHaveLength(0);
    // Without a plan client the row says so instead of loading anything.
    document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
    expect(document.querySelector('#board-owner .board-owner__board-error')?.textContent).toContain('pair it again');
  });

  it('keeps the wide view open through a re-render with the pick, the note and focus; after approving inside it, the row leaving closes it and focus lands on a control in the band', async () => {
    const view = new BoardView(() => {});
    let currentBuild: Record<string, unknown> = planBuild;
    const planClient = {
      view: vi.fn(async () => planView), build: vi.fn(async () => currentBuild), approveBuild: vi.fn(async () => approved),
      say: vi.fn(async () => ({ message: {}, turn: {} })), picture: vi.fn(async () => new Blob()), addNote: vi.fn(async () => ({})), boardHistory: vi.fn(async () => []),
    };
    view.setPlanClient(planClient as never);
    const plan = {
      id: 'plan-pantry', name: 'Pantry Pal', blueprintRevision: 1, shape: 'agreed' as const, openQuestions: 1,
      oldestWaitingAt: '2026-12-15T10:00:00.000Z', updatedAt: 't',
      boards: [{ key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list', askedAt: '2026-12-15T10:00:00.000Z', releaseCount: 1 }],
    };
    // Another obligation shares the band, so a control stays when the board goes.
    const ready = {
      id: 'owner-pr:job-ready', jobId: 'job-ready', jobTitle: 'Heist job-ready', repo: 'demo', prUrl: 'https://github.com/example/demo/pull/7',
      sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
    };
    const flush = async (): Promise<void> => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); };
    view.render(snapshot({ plans: [plan], ownerPrs: [ready] }));
    document.querySelector<HTMLButtonElement>('#board-owner button.board-owner__plan-open')!.click();
    await flush();
    const row = (): HTMLElement => document.querySelector<HTMLElement>('#board-owner .board-owner__row--plan-board')!;
    row().querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.click();
    const note = row().querySelector<HTMLTextAreaElement>('.plan-board__note')!;
    note.value = 'Grid for Sam.';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    const wider = row().querySelector<HTMLButtonElement>('.plan-board__wider')!;
    wider.focus();
    wider.click();
    const dialog = (): HTMLElement | null => document.querySelector<HTMLElement>('.gru-modal [role="dialog"]');
    expect(dialog()?.querySelector('.plan-board')).not.toBeNull();
    dialog()!.querySelector<HTMLTextAreaElement>('.plan-board__note')!.focus();
    // A new snapshot, the same card: the row reads the board again and its
    // build view changed (a new build hash), so the board updates in place.
    currentBuild = { ...planBuild, sha256: 'b'.repeat(64) };
    view.render(snapshot({ plans: [{ ...plan, updatedAt: 't2' }], ownerPrs: [ready] }));
    await flush();
    expect(planClient.build).toHaveBeenCalledTimes(2);
    const wide = dialog()!.querySelector<HTMLElement>('.plan-board')!;
    expect(wide).not.toBeNull();
    expect(row().querySelector('.plan-board')).toBeNull();
    expect(wide.querySelectorAll<HTMLButtonElement>('.plan-board__pick')[1]!.getAttribute('aria-checked')).toBe('true');
    expect(wide.querySelector<HTMLTextAreaElement>('.plan-board__note')!.value).toBe('Grid for Sam.');
    expect(document.activeElement).toBe(wide.querySelector('.plan-board__note'));
    expect(wide.querySelector('.plan-board__approve')?.textContent).toBe('Approve and build: A grid');
    // Close returns the board to its row, focus on Wider.
    dialog()!.querySelector<HTMLButtonElement>('button[aria-label="Close dialog"]')!.click();
    expect(dialog()).toBeNull();
    expect(row().querySelector('.plan-board__note')).not.toBeNull();
    expect(document.activeElement).toBe(row().querySelector('.plan-board__wider'));
    // Approve inside the wide view: it says so, and the row leaving closes it.
    row().querySelector<HTMLButtonElement>('.plan-board__wider')!.click();
    dialog()!.querySelector<HTMLButtonElement>('.plan-board__approve')!.click();
    await flush();
    expect(planClient.approveBuild).toHaveBeenCalledWith('plan-pantry', expect.objectContaining({
      revision: 1, sha256: 'b'.repeat(64), decision: { key: 'board-layout', optionId: 'grid', note: 'Grid for Sam.', cardRevision: 1 },
    }));
    expect(dialog()?.querySelector('.plan-board__approve')?.textContent).toBe('Choice approved');
    const landing: (FocusOptions | undefined)[] = [];
    const focus = HTMLElement.prototype.focus;
    HTMLElement.prototype.focus = function landed(this: HTMLElement, options?: FocusOptions): void {
      if (this.matches('a.board-owner__open')) landing.push(options);
      focus.call(this, options);
    };
    try {
      view.render(snapshot({ plans: [], ownerPrs: [ready] }));
    } finally {
      HTMLElement.prototype.focus = focus;
    }
    await flush();
    expect(dialog()).toBeNull();
    expect(document.querySelector('#board-owner .board-owner__row--plan-board')).toBeNull();
    const active = document.activeElement as HTMLElement | null;
    expect(active?.isConnected).toBe(true);
    expect(document.querySelector('#board-owner')!.contains(active)).toBe(true);
    expect(active?.matches('a.board-owner__open')).toBe(true);
    // Landing on the band's next control never scrolls the page (#791).
    // (The wide view's own close hands the focus back to Wider first, with
    // the page locked behind it; the board then lands it here.)
    expect(landing).toEqual([{ preventScroll: true }]);
  });
});

describe('FOR YOU "Add context or ask" (owner 2026-12-20)', () => {
  beforeEach(mountBoardDom);

  const askDecision = (overrides: Partial<NotificationView> = {}): NotificationView =>
    notification('ask-me', {
      routing: 'needs-owner',
      kind: 'gru.owner-escalation',
      title: 'Merge the payment retry fix?',
      decision: ownerDecision(),
      ...overrides,
    });

  function fakeClient(decide: (...args: unknown[]) => Promise<NotificationView>) {
    return {
      ackNotification: vi.fn(() => Promise.resolve()),
      markNotificationShown: vi.fn(() => Promise.resolve(true)),
      decideNotification: vi.fn(decide),
    } as unknown as BoardClient & { decideNotification: ReturnType<typeof vi.fn> };
  }

  const band = (): HTMLElement => document.getElementById('board-owner')!;
  const card = (id = 'ask-me'): HTMLElement => band().querySelector<HTMLElement>(`[data-notification-id="${id}"]`)!;
  const type = (box: HTMLTextAreaElement, words: string): void => {
    box.value = words;
    box.dispatchEvent(new Event('input'));
  };

  it('a decision card carries a quiet toggle under its options; the box opens with PLAN\'s words, labelled with the card', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [askDecision()] }));
    const toggle = card().querySelector<HTMLButtonElement>('.board-notification__decision .board-ask__toggle')!;
    // Under the options, closed: one quiet button.
    expect(card().querySelector('.board-notification__options + .board-ask')).not.toBeNull();
    expect(toggle.textContent).toBe('💬 Add context or ask');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const talk = card().querySelector<HTMLElement>('.board-ask__talk')!;
    expect(talk.hidden).toBe(true);
    expect(toggle.getAttribute('aria-controls')).toBe(talk.id);
    toggle.click();
    const opened = card().querySelector<HTMLButtonElement>('.board-ask__toggle')!;
    expect(opened.textContent).toBe('💬 Hide the box');
    expect(opened.getAttribute('aria-expanded')).toBe('true');
    const box = card().querySelector<HTMLTextAreaElement>('.board-ask__box')!;
    expect(box.closest('[hidden]')).toBeNull();
    expect(document.activeElement).toBe(box);
    const label = card().querySelector<HTMLLabelElement>(`label[for="${box.id}"]`)!;
    expect(label.textContent).toBe('Your words on this one — Merge the payment retry fix?');
    expect(card().querySelector('.board-ask__hint')?.textContent).toBe('Press an option and these words go with your answer as a note.');
    expect(card().querySelector('.board-ask__note-who')?.textContent).toBe('Gru reads your note with your answer.');
    expect(card().querySelector('.board-ask__send')?.textContent).toBe('Ask Gru first');
    // No silent cut: the box has no maxLength.
    expect(box.maxLength).toBe(-1);
  });

  it('words in the box say "Note added" when it closes, and Escape closes it keeping the words', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    const box = card().querySelector<HTMLTextAreaElement>('.board-ask__box')!;
    type(box, 'Only after Friday’s demo');
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    box.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
    const toggle = card().querySelector<HTMLButtonElement>('.board-ask__toggle')!;
    expect(card().querySelector<HTMLElement>('.board-ask__talk')!.hidden).toBe(true);
    expect(toggle.textContent).toBe('💬 Note added');
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Only after Friday’s demo');
  });

  it('an option press carries the trimmed note; the answered card shows it and the draft is spent', async () => {
    const decided = (note: string | null): NotificationView =>
      askDecision({ decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'web', decidedOption: 'approve', decidedNote: note });
    const client = fakeClient(() => Promise.resolve(decided('Only after Friday’s demo')));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, '  Only after Friday’s demo \n');
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'approve', askDecision().decision, 'gru.owner-escalation', 'Only after Friday’s demo');
    expect(card().querySelector('.board-notification__submission')?.textContent).toBe('Recording “Approve the slim contract” with your note…');
    await vi.waitFor(() => expect(card().querySelector('.board-notification__decided-note')?.textContent).toBe('Your note: Only after Friday’s demo'));
    // The answered card has no box, and the bell's copy shows the note too.
    expect(card().querySelector('.board-ask')).toBeNull();
    expect(document.querySelector('#notification-list [data-notification-id="ask-me"] .board-notification__decided-note')?.textContent).toBe('Your note: Only after Friday’s demo');
  });

  it('no words means no note; blank words are no note either', () => {
    const client = fakeClient(() => new Promise(() => {}));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, '   \n ');
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:keep"]')!.click();
    expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'keep', askDecision().decision, 'gru.owner-escalation', null);
  });

  it('a note past 1000 characters is refused by name before any request, and the words stay', () => {
    const client = fakeClient(() => new Promise(() => {}));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    const long = 'x'.repeat(1001);
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, long);
    // Said while typing, never cut to fit.
    expect(card().querySelector<HTMLElement>('.board-ask__over')!.hidden).toBe(false);
    expect(card().querySelector('.board-ask__over')?.textContent).toBe('Your note is 1,001 characters; a note holds up to 1,000. Shorten it, or ask Gru first.');
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    expect(client.decideNotification).not.toHaveBeenCalled();
    expect(card().querySelector('.board-ask__status--problem')?.textContent).toContain('a note holds up to 1,000');
    expect(card().querySelector('.board-ask__status--problem')?.getAttribute('role')).toBe('alert');
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe(long);
    // Exactly 1000 goes.
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'y'.repeat(1000));
    expect(card().querySelector<HTMLElement>('.board-ask__over')!.hidden).toBe(true);
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'approve', askDecision().decision, 'gru.owner-escalation', 'y'.repeat(1000));
  });

  it('a failed answer keeps the words and says what happened', async () => {
    const client = fakeClient(() => Promise.reject(new BoardApiError('/decision', 400, 'bad_note', 'note has characters GC does not accept')));
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Ship it on Monday');
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    await vi.waitFor(() => expect(card().querySelector('.board-notification__submission--refused')?.textContent).toContain('note has characters GC does not accept'));
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Ship it on Monday');
  });

  it('Ask Gru first sends the words about the card through the chat, opens the chat, and the card stays open saying when', async () => {
    let settle!: (value: { at: string | null }) => void;
    const ask = vi.fn((_text: string, _about: unknown) => new Promise<{ at: string | null }>((resolve) => { settle = resolve; }));
    const openChat = vi.fn();
    const view = new BoardView(() => {}, fakeClient(() => new Promise(() => {})), null, openChat);
    view.bindChatAsk(ask);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, '  Is the retry path covered by tests?  ');
    card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(ask).toHaveBeenCalledWith('Is the retry path covered by tests?', { kind: 'notification', id: 'ask-me', title: 'Merge the payment retry fix?' });
    expect(openChat).toHaveBeenCalledTimes(1);
    expect(card().querySelector('.board-ask__status')?.textContent).toBe('Sending to Gru…');
    expect(card().querySelector('.board-ask__status')?.getAttribute('role')).toBe('status');
    // A second press while it is on its way sends nothing more.
    card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(ask).toHaveBeenCalledTimes(1);
    settle({ at: '2026-12-20T09:41:00.000Z' });
    await vi.waitFor(() => expect(card().querySelector('.board-ask__status')?.textContent).toMatch(/^You asked Gru at .+\. The answer is in the chat\.$/u));
    // Not an answer: the options are still live, the box is empty and shut.
    expect(card().querySelector('[data-action-id="notif:ask-me:option:approve"]')).not.toBeNull();
    expect(card().querySelector<HTMLElement>('.board-ask__talk')!.hidden).toBe(true);
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('');
  });

  it('when the chat cannot take the words or the server refuses the card, the words stay and one line says why', async () => {
    const { ChatRefusedError, ChatUnavailableError } = await import('../lib/chat-client.js');
    const openChat = vi.fn();
    const view = new BoardView(() => {}, null, null, openChat);
    view.bindChatAsk(() => { throw new ChatUnavailableError('Gru’s chat is not connected, so nothing was sent.'); });
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Why now?');
    card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(openChat).not.toHaveBeenCalled();
    const line = card().querySelector('.board-ask__status--problem')!;
    expect(line.textContent).toBe('Gru’s chat is not connected, so nothing was sent.');
    expect(line.getAttribute('role')).toBe('alert');
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Why now?');
    expect(document.activeElement).toBe(card().querySelector('.board-ask__box'));
    // Refused by the server after it left: same, the words come back.
    view.bindChatAsk(() => Promise.reject(new ChatRefusedError('about_not_open', 'This card is closed, so nothing was sent')));
    card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    await vi.waitFor(() => expect(card().querySelector('.board-ask__status--problem')?.textContent).toBe('This card is closed, so nothing was sent'));
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Why now?');
    // Typing again clears the line.
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Why now, then?');
    expect(card().querySelector('.board-ask__status--problem')).toBeNull();
  });

  it('the open box, its words, the caret and the focus survive a snapshot push, on the band and in the bell', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    const box = card().querySelector<HTMLTextAreaElement>('.board-ask__box')!;
    type(box, 'Only after the demo');
    box.setSelectionRange(5, 9);
    box.focus();
    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    view.render(snapshot({ notifications: [askDecision({ ts: '2026-01-01T00:01:00.000Z' })] }));
    const after = card().querySelector<HTMLTextAreaElement>('.board-ask__box')!;
    expect(after).not.toBe(box);
    expect(after.value).toBe('Only after the demo');
    expect(after.closest('[hidden]')).toBeNull();
    expect(document.activeElement).toBe(after);
    expect([after.selectionStart, after.selectionEnd]).toEqual([5, 9]);
    // Put back without moving the page.
    expect(focusSpy.mock.calls.filter((_call, index) => focusSpy.mock.contexts[index] === after)).toEqual([[{ preventScroll: true }]]);
    focusSpy.mockRestore();
    // The bell's copy of the card shares the draft and keeps its own focus.
    document.getElementById('notification-panel')!.hidden = false;
    const bell = document.getElementById('notification-list')!;
    const bellCard = bell.querySelector<HTMLElement>('[data-notification-id="ask-me"]')!;
    expect(bellCard.querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Only after the demo');
    const bellBox = bellCard.querySelector<HTMLTextAreaElement>('.board-ask__box')!;
    bellBox.focus();
    bellBox.setSelectionRange(2, 2);
    type(bellBox, 'Only after the demo on Friday');
    bellBox.setSelectionRange(3, 3);
    view.render(snapshot({ notifications: [askDecision({ ts: '2026-01-01T00:02:00.000Z' })] }));
    const bellAfter = bell.querySelector<HTMLTextAreaElement>('[data-notification-id="ask-me"] .board-ask__box')!;
    expect(document.activeElement).toBe(bellAfter);
    expect(bellAfter.selectionStart).toBe(3);
    // Typing on one surface reaches the other without a rebuild.
    expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Only after the demo on Friday');
  });

  it('a note the card was answered without stays on it, named, until it is sent to Gru or discarded', async () => {
    const ask = vi.fn((_text: string, _about: unknown) => Promise.resolve({ at: '2026-12-20T10:05:00.000Z' }));
    const view = new BoardView(() => {}, null, null, vi.fn());
    view.bindChatAsk(ask);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Only after Friday');
    // Another tab answers while the owner types here.
    const elsewhere = askDecision({ decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'cli', decidedOption: 'keep', decidedNote: null });
    view.render(snapshot({ notifications: [elsewhere] }));
    const unsent = (): HTMLElement | null => card().querySelector<HTMLElement>('.board-ask--unsent');
    expect(unsent()).not.toBeNull();
    expect(unsent()!.querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Only after Friday');
    const line = unsent()!.querySelector('.board-ask__status--problem')!;
    expect(line.textContent).toBe('Your note did not go: this card was answered without it. Send it to Gru, or discard it.');
    expect(line.getAttribute('role')).toBe('alert');
    expect([...unsent()!.querySelectorAll('button')].map((button) => button.textContent)).toEqual(['Send to Gru', 'Discard']);
    // It stays across pushes, on the band and in the bell, while the card
    // is anywhere on the board, even once its follow-through closes it.
    view.render(snapshot({ notifications: [{ ...elsewhere, ts: '2026-01-01T00:03:00.000Z' }] }));
    expect(unsent()).not.toBeNull();
    expect(document.querySelector('#notification-list [data-notification-id="ask-me"] .board-ask--unsent')).not.toBeNull();
    // Sent to Gru: the words go with the card, and the box is spent.
    unsent()!.querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(ask).toHaveBeenCalledWith('Only after Friday', { kind: 'notification', id: 'ask-me', title: 'Merge the payment retry fix?' });
    await vi.waitFor(() => expect(unsent()).toBeNull());
    view.render(snapshot({ notifications: [elsewhere] }));
    expect(unsent()).toBeNull();
  });

  it('a note refused because the card was answered first is kept and named; Discard lets it go; the same note recorded elsewhere is spent', async () => {
    const refetchSnapshot = vi.fn(() => Promise.resolve());
    const client = {
      ...fakeClient(() => Promise.reject(new BoardApiError('/decision', 409, 'decision_recorded', 'already records this choice with no note'))),
      refetchSnapshot,
    } as unknown as BoardClient & { decideNotification: ReturnType<typeof vi.fn> };
    const view = new BoardView(() => {}, client);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Keep the flag on');
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    await vi.waitFor(() => expect(refetchSnapshot).toHaveBeenCalled());
    // The refreshed board shows the choice recorded without the note.
    view.render(snapshot({ notifications: [askDecision({ decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'web', decidedOption: 'approve', decidedNote: null })] }));
    const box = card().querySelector<HTMLElement>('.board-ask--unsent')!;
    expect(box.querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Keep the flag on');
    expect(box.querySelector('.board-ask__status--problem')?.textContent).toContain('Your note did not go');
    box.querySelector<HTMLButtonElement>('.board-ask__discard')!.click();
    expect(card().querySelector('.board-ask--unsent')).toBeNull();
    // A card that leaves the board drops its draft; one answered with the
    // very note the box holds (this page's own press) is simply spent.
    view.render(snapshot({ notifications: [askDecision({ id: 'ask-2' })] }));
    card('ask-2').querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card('ask-2').querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Same words');
    view.render(snapshot({ notifications: [askDecision({ id: 'ask-2', decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'web', decidedOption: 'approve', decidedNote: 'Same words' })] }));
    expect(card('ask-2').querySelector('.board-ask--unsent')).toBeNull();
    view.render(snapshot({ notifications: [askDecision({ id: 'ask-3' })] }));
    card('ask-3').querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card('ask-3').querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'another');
    view.render(snapshot({ notifications: [] }));
    view.render(snapshot({ notifications: [askDecision({ id: 'ask-3' })] }));
    expect(card('ask-3').querySelector<HTMLElement>('.board-ask__talk')!.hidden).toBe(true);
    expect(card('ask-3').querySelector<HTMLButtonElement>('.board-ask__toggle')!.textContent).toBe('💬 Add context or ask');
  });

  it("a card GC's own code carries out takes the ask half only, says so plainly, and an option press carries no note", () => {
    const client = fakeClient(() => new Promise(() => {}));
    const view = new BoardView(() => {}, client, null, vi.fn());
    view.bindChatAsk(() => new Promise(() => {}));
    view.render(snapshot({ notifications: [askDecision({ kind: 'disk.reclaim-proposal', carriedOutByGc: true })] }));
    const ask = card().querySelector<HTMLElement>('.board-ask')!;
    expect(ask.classList.contains('board-ask--carried')).toBe(true);
    expect(ask.querySelector('.board-ask__carried')?.textContent).toBe('GC carries out the option you press as it is. To change what happens, ask Gru first.');
    const toggle = ask.querySelector<HTMLButtonElement>('.board-ask__toggle')!;
    expect(toggle.textContent).toBe('💬 Ask Gru first');
    toggle.click();
    expect(card().querySelector('.board-ask__note-who')).toBeNull();
    expect(card().querySelector('.board-ask__hint')?.textContent).toBe('Gru answers in the chat; the card stays open.');
    expect(card().querySelector('.board-ask__send')?.textContent).toBe('Ask Gru first');
    expect(card().querySelector(`label[for="${card().querySelector('.board-ask__box')!.id}"]`)?.textContent).toBe('A question for Gru — Merge the payment retry fix?');
    // Words in the box are a question, never a note, however long.
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'q'.repeat(1_200));
    expect(card().querySelector<HTMLElement>('.board-ask__over')!.hidden).toBe(true);
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'approve', askDecision().decision, 'disk.reclaim-proposal', null);
  });

  it('while a question is on its way to Gru, an option press records no note, and the words stay the question', async () => {
    let settle!: (value: { at: string | null }) => void;
    const ask = vi.fn((_text: string, _about: unknown) => new Promise<{ at: string | null }>((resolve) => { settle = resolve; }));
    const decided = askDecision({ decidedAt: '2026-12-20T10:00:00.000Z', decidedBy: 'web', decidedOption: 'approve', decidedNote: null });
    const client = fakeClient(() => Promise.resolve(decided));
    const view = new BoardView(() => {}, client, null, vi.fn());
    view.bindChatAsk(ask);
    view.render(snapshot({ notifications: [askDecision()] }));
    card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Is the retry path covered?');
    card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(card().querySelector('.board-ask__status')?.textContent).toBe('Sending to Gru…');
    // The box says so: the words are the question's, not a note.
    expect(card().querySelector('.board-ask__hint')?.textContent).toBe('These words are on their way to Gru as a question; an option you press now goes without them.');
    expect(card().querySelector('.board-ask__note-who')).toBeNull();
    card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:approve"]')!.click();
    expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'approve', askDecision().decision, 'gru.owner-escalation', null);
    await vi.waitFor(() => expect(card().querySelector('.board-notification__decided')).not.toBeNull());
    view.render(snapshot({ notifications: [decided] }));
    // The question went to Gru, so nothing is left over as an unsent note.
    settle({ at: '2026-12-20T10:00:05.000Z' });
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    view.render(snapshot({ notifications: [decided] }));
    expect(card().querySelector('.board-ask--unsent')).toBeNull();
    expect(card().querySelector('.board-notification__decided-note')).toBeNull();
  });

  it('a question Gru has not confirmed settles after a bounded wait, keeps the words, sends nothing twice, and settles again when the ack comes', async () => {
    vi.useFakeTimers();
    try {
      let settle!: (value: { at: string | null }) => void;
      const ask = vi.fn((_text: string, _about: unknown) => new Promise<{ at: string | null }>((resolve) => { settle = resolve; }));
      const client = fakeClient(() => new Promise(() => {}));
      const view = new BoardView(() => {}, client, null, vi.fn());
      view.bindChatAsk(ask);
      view.render(snapshot({ notifications: [askDecision()] }));
      card().querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
      type(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'Why now?');
      card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
      expect(card().querySelector('.board-ask__status')?.textContent).toBe('Sending to Gru…');
      await vi.advanceTimersByTimeAsync(ASK_CONFIRM_WAIT_MS);
      const line = card().querySelector('.board-ask__status--problem')!;
      expect(line.textContent).toBe('Gru has not confirmed your question yet. It goes as soon as the chat can take it; your words stay here until then.');
      expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('Why now?');
      // No second message: the send waits on the first.
      card().querySelector<HTMLButtonElement>('.board-ask__send')!.click();
      expect(ask).toHaveBeenCalledTimes(1);
      // Its words are the question's: an option press carries no note.
      card().querySelector<HTMLButtonElement>('[data-action-id="notif:ask-me:option:keep"]')!.click();
      expect(client.decideNotification).toHaveBeenCalledWith('ask-me', 'keep', askDecision().decision, 'gru.owner-escalation', null);
      settle({ at: '2026-12-20T10:00:30.000Z' });
      await vi.advanceTimersByTimeAsync(0);
      expect(card().querySelector('.board-ask__status')?.textContent).toMatch(/^You asked Gru at .+\. The answer is in the chat\.$/u);
      expect(card().querySelector<HTMLTextAreaElement>('.board-ask__box')!.value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('notices, Book of Lessons proposals and ready pull requests take the ask half; plan rows do not', async () => {
    const ask = vi.fn((_text: string, _about: unknown) => Promise.resolve({ at: null }));
    const view = new BoardView(() => {}, null, null, vi.fn());
    view.bindChatAsk(ask);
    view.render(snapshot({
      notifications: [notification('notice-1', { routing: 'needs-owner', kind: 'test.owner-notice', title: 'Your disk is nearly full' })],
      ownerPrs: [{
        id: 'owner-pr:job-ready', jobId: 'job-ready', jobTitle: 'Fix the payment retry loop', repo: 'demo',
        prUrl: 'https://github.com/example/demo/pull/7', sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555', checkedAt: '2026-01-01T00:05:00.000Z',
      }],
    }));
    const notice = card('notice-1');
    const noticeToggle = notice.querySelector<HTMLButtonElement>('.board-ask__toggle')!;
    expect(noticeToggle.textContent).toBe('💬 Ask Gru about this');
    noticeToggle.click();
    expect(card('notice-1').querySelector('.board-ask__send')?.textContent).toBe('Ask Gru');
    expect(card('notice-1').querySelector('.board-ask__note-who')).toBeNull();
    type(card('notice-1').querySelector<HTMLTextAreaElement>('.board-ask__box')!, 'What can I delete?');
    card('notice-1').querySelector<HTMLButtonElement>('.board-ask__send')!.click();
    expect(ask).toHaveBeenLastCalledWith('What can I delete?', { kind: 'notification', id: 'notice-1', title: 'Your disk is nearly full' });
    const pr = band().querySelector<HTMLElement>('.board-owner__row--pr')!;
    pr.querySelector<HTMLButtonElement>('.board-ask__toggle')!.click();
    const prBox = band().querySelector<HTMLTextAreaElement>('.board-owner__row--pr .board-ask__box')!;
    // ⌘/Ctrl+Enter sends a question.
    type(prBox, 'What did Perkins check?');
    prBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    expect(ask).toHaveBeenLastCalledWith('What did Perkins check?', { kind: 'pr', id: 'owner-pr:job-ready', title: 'Fix the payment retry loop' });
    // Plain Enter is a new line, never a send.
    await vi.waitFor(() => expect(band().querySelector('.board-owner__row--pr .board-ask__status')?.textContent).toContain('You asked Gru'));
    band().querySelector<HTMLButtonElement>('.board-owner__row--pr .board-ask__toggle')!.click();
    const again = band().querySelector<HTMLTextAreaElement>('.board-owner__row--pr .board-ask__box')!;
    type(again, 'More?');
    again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('a stale board offers no box: nothing is sent from a snapshot that may be out of date', () => {
    const view = new BoardView(() => {});
    view.render(snapshot({ notifications: [askDecision(), notification('notice-2', { routing: 'needs-owner', kind: 'test.owner-notice' })] }));
    expect(band().querySelectorAll('.board-ask')).toHaveLength(2);
    view.markSnapshotStale();
    expect(band().querySelectorAll('.board-ask')).toHaveLength(0);
  });
});

import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { isValidSnapshot, type BoardSnapshot } from '../src/lib/board-protocol.js';
import { settleTransitions } from './settle-transitions.js';
import { barFootprint, pillCutOff, resizeBar } from './bar-footprint.js';

/**
 * Cockpit — synthetic geometry + truth suite (owner-approved rework
 * 2026-10-17): the command bar's health pill and the KPI cards at the top
 * of the board column, which replaced the slim status strip. Isolated
 * fixtures only: no real owner data, no real project names, never real
 * owner controls.
 *
 * Harness contract (unchanged from the strip suite it replaces):
 *   - BOTH snapshot paths are controlled: initial/reconnect `GET /api/board`
 *     serves the LATEST staged state; `/board/ws` is scripted. The client's
 *     real handshake is honored (page sends {type:'auth',token}; the route
 *     answers {type:'auth_ok'} before any board frame) — production
 *     transport untouched.
 *   - EVERY served state (initial, send, stage) must pass the app's own
 *     `isValidSnapshot` at the harness boundary.
 *   - Time is controlled with the documented page.clock API (a frozen
 *     clock), so live ages render deterministic unit boundaries and Gru and
 *     Silas vary independently.
 *   - Geometry requires its targeted elements (absent targets fail the
 *     test — missing elements never compare as two equal "-1" boxes).
 *
 * Number slots (owner pick 2026-10-17): a card's headline number stands
 * alone on its line and grows freely; fact counts and the wake chip's
 * numbers reserve two digits, so 0–99 never moves a label beside them, and
 * larger counts grow honestly — visible, wrapped, never clipped.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
/** Controlled frozen clock (documented page.clock API), ISO anchor. */
const FROZEN_NOW = Date.parse('2026-10-02T00:00:00.000Z');
/** A real past local day — never "today" under the frozen clock. */
const PAST_DAY = '2026-09-01T00:00:00.000Z';

/** Every approved mutable numeric slot, explicitly controlled. */
interface Slots {
  working: number;
  open: number;
  inReview: number;
  merged: number;
  mergedToday: number;
  done: number;
  parked: number;
  conflicting: number;
  total: number;
  liveMinions: number;
  midTurn: number;
  disposed: number;
  failedToday: number;
  active: number;
  queued: number;
  orphaned: number;
  behind: number;
  unacked: number;
  wakes: number;
  pending: number;
  /** Age of the GRU wake stamp in ms before the frozen clock (null = no stamp). */
  gruWakeAgeMs: number | null;
  /** Age of the SILAS wake stamp in ms before the frozen clock (null = no stamp). */
  silasWakeAgeMs: number | null;
  /** Issue #219 deferred-wake counter (0 = no deferred block emitted). */
  deferredCount: number;
  deferredTruncated: boolean;
  /** Issue #161 tracker-wide child counters; null = absent (unknown, so
   * the CHILDREN group must be omitted — never a claimed zero). */
  children: { active: number; queued: number; finished: number; lifetimeCreations: number } | null;
  /** #351 raids block; null = absent (an older server: no raids card). */
  vector: Record<string, unknown> | null;
  /** GH-505 Nefario block; 'absent' = an older server sends none (no card),
   * null = the server could not read it (dashed unavailable card). */
  briefingReview: Record<string, unknown> | null | 'absent';
  long: boolean;
}

const DEFAULT_SLOTS: Slots = {
  working: 1, open: 0, inReview: 0, merged: 0, mergedToday: 0, done: 0, parked: 1,
  conflicting: 0, total: 1, liveMinions: 1, midTurn: 0, disposed: 1, failedToday: 0,
  active: 0, queued: 0, orphaned: 0, behind: 0, unacked: 0, wakes: 0, pending: 1,
  gruWakeAgeMs: null, silasWakeAgeMs: 7_200_000, deferredCount: 0, deferredTruncated: false,
  children: null, vector: null, briefingReview: 'absent', long: false,
};

function slotSpec(overrides: Partial<Slots>): Slots {
  return { ...DEFAULT_SLOTS, ...overrides };
}

/** Independent co-varying family: every listed derivation renders exactly n. */
function familyA(n: number): Slots {
  return slotSpec({
    working: n, open: n, inReview: n, merged: n, mergedToday: n,
    midTurn: n, disposed: n, failedToday: n, queued: n, orphaned: n,
    behind: n, active: n, unacked: n, wakes: n, conflicting: 0, pending: 1,
    gruWakeAgeMs: 300_000, silasWakeAgeMs: 7_200_000,
  });
}

/** Derived-count family: conflicting/in-review/merged/done/parked/disposed/
 * live-minions render exactly n; total derives 4n+1 (accounted below). */
function familyB(n: number): Slots {
  return slotSpec({
    conflicting: n, open: 0, inReview: n, merged: n, mergedToday: 1,
    done: n, parked: n, midTurn: 1, liveMinions: n, disposed: n, pending: 1,
    gruWakeAgeMs: 300_000,
  });
}

/** The total: pure filler against a minimal board renders exactly n. */
function familyC(n: number): Slots {
  return slotSpec({ total: n, working: 1, midTurn: 0, gruWakeAgeMs: 300_000 });
}

function iso(msBeforeFrozen: number): string {
  return new Date(FROZEN_NOW - msBeforeFrozen).toISOString();
}

const ROUND_FIELDS = (id: string, seq: number, status: string, today: boolean): Record<string, unknown> => ({
  id,
  seq,
  status,
  verdict: null,
  targetRef: null,
  createdAt: today ? new Date(FROZEN_NOW).toISOString() : PAST_DAY,
  updatedAt: today ? new Date(FROZEN_NOW).toISOString() : PAST_DAY,
  lenses: [],
  lensAttempts: [],
  blockers: 0,
});

function job(
  id: string,
  status: string,
  prState: string | null,
  prUrl: string | null,
  liveRounds: number,
  abortedToday: number,
  updatedAtToday: boolean,
  title: string,
): Record<string, unknown> {
  const rounds: Record<string, unknown>[] = [];
  for (let i = 0; i < liveRounds; i += 1) rounds.push(ROUND_FIELDS(`${id}-live-${i}`, i + 1, 'live', true));
  for (let i = 0; i < abortedToday; i += 1) rounds.push(ROUND_FIELDS(`${id}-abort-${i}`, 100 + i, 'aborted', true));
  return {
    id,
    repo: 'demo',
    title,
    status,
    updatedAt: updatedAtToday ? new Date(FROZEN_NOW).toISOString() : PAST_DAY,
    prUrl,
    prState,
    baseBranch: 'main',
    note: null,
    rounds,
    lane: null,
    lastAgentActivity: null,
  };
}

function agent(id: string, state: string): Record<string, unknown> {
  return {
    id,
    role: 'minion',
    label: id,
    state,
    lastActivity: state === 'streaming' ? new Date(FROZEN_NOW - 30_000).toISOString() : null,
    sessionFile: null,
    jobId: null,
    roundId: null,
    supervision: null,
  };
}

/** The exact synthetic ack strings the band must render verbatim —
 * asserted in full (never a suffix) by the reveal tests. */
const ACK_DETAIL = (id: string): string => `synthetic detail ${id} — the complete original notice body`;

function ackRow(id: string): Record<string, unknown> {
  return {
    id,
    ts: new Date(FROZEN_NOW).toISOString(),
    kind: 'supervision.breaker',
    routing: 'needs-owner',
    severity: 'info',
    title: spec.long ? `long owner stop title ${id} ${'deliberately wordy notice heading '.repeat(6).trim()}` : `Synthetic owner stop ${id}`,
    detail: ACK_DETAIL(id),
    agentId: null,
    shownAt: null,
    ackedAt: null,
    resolvedAt: null,
    resolvedBy: null,
  };
}

/** Snapshot under construction — the long-label switch is file-scoped. */
let spec: Slots = { ...DEFAULT_SLOTS };

function makeSnapshot(slots: Slots): BoardSnapshot {
  spec = slots;
  const long = slots.long;
  const titleFor = (id: string): string =>
    long ? `${'extraordinarily long heist title '.repeat(8).trim()} ${id}` : `Heist ${id}`;
  // Round holders are REAL counted members: live rounds ride work-0 and
  // aborted-today rounds ride parked-0, so `working`/`parked` render their
  // spec values exactly (no phantom extra jobs).
  const jobs: Record<string, unknown>[] = [];
  for (let i = 0; i < spec.open; i += 1) jobs.push(job(`open-${i}`, 'in-review', 'open', `https://example.invalid/pull/open-${i}`, 0, 0, true, titleFor(`open-${i}`)));
  for (let i = 0; i < spec.conflicting; i += 1) jobs.push(job(`conf-${i}`, 'in-review', 'conflicting', `https://example.invalid/pull/conf-${i}`, 0, 0, true, titleFor(`conf-${i}`)));
  const inReviewPlain = Math.max(0, spec.inReview - spec.open - spec.conflicting);
  for (let i = 0; i < inReviewPlain; i += 1) jobs.push(job(`inrev-${i}`, 'in-review', null, null, 0, 0, true, titleFor(`inrev-${i}`)));
  for (let i = 0; i < spec.mergedToday; i += 1) jobs.push(job(`mtoday-${i}`, 'merged', 'merged', `https://example.invalid/pull/m-${i}`, 0, 0, true, titleFor(`mtoday-${i}`)));
  const mergedPlain = Math.max(0, spec.merged - spec.mergedToday);
  // mergedPlain is dated on a PAST local day: it counts toward `merged`
  // but NEVER toward merged-today (today's count stays exactly spec'd).
  for (let i = 0; i < mergedPlain; i += 1) jobs.push(job(`merged-${i}`, 'merged', 'merged', `https://example.invalid/pull/mp-${i}`, 0, 0, false, titleFor(`merged-${i}`)));
  for (let i = 0; i < spec.working; i += 1) {
    jobs.push(
      job(
        `work-${i}`,
        'working',
        null,
        null,
        i === 0 ? spec.active : 0,
        0,
        true,
        titleFor(`work-${i}`),
      ),
    );
  }
  for (let i = 0; i < spec.done; i += 1) jobs.push(job(`done-${i}`, 'done', null, null, 0, 0, false, titleFor(`done-${i}`)));
  for (let i = 0; i < spec.parked; i += 1) {
    jobs.push(
      job(
        `parked-${i}`,
        'parked',
        null,
        null,
        0,
        i === 0 ? spec.failedToday : 0,
        true,
        titleFor(`parked-${i}`),
      ),
    );
  }
  const accounted = jobs.length;
  const filler = Math.max(0, spec.total - accounted);
  for (let i = 0; i < filler; i += 1) jobs.push(job(`filler-${i}`, 'parked', null, null, 0, 0, false, titleFor(`filler-${i}`)));

  const agents: Record<string, unknown>[] = [];
  for (let i = 0; i < spec.midTurn; i += 1) agents.push(agent(`crew-turn-${i}`, 'streaming'));
  for (let i = 0; i < Math.max(0, spec.liveMinions - spec.midTurn); i += 1) agents.push(agent(`crew-idle-${i}`, 'idle'));
  for (let i = 0; i < spec.disposed; i += 1) agents.push(agent(`crew-gone-${i}`, 'disposed'));

  const acks = Array.from({ length: Math.max(0, spec.pending - 1) }, (_, i) => ackRow(`pend-${String(i).padStart(4, '0')}`));

  return {
    repos: [{ name: 'demo', jobs }],
    agents,
    notifications: acks,
    decisions: {
      enabled: true,
      status: 'ready',
      reason: null,
      model: 'typesafe/jev',
      endpoint: 'https://example.invalid',
      credentialPresent: true,
      credentialSource: 'file',
      checkedAt: null,
      incarnation: 'e2e',
      generation: 1,
    },
    unackedActionRequired: spec.unacked,
    unackedNeedsOwner: acks.length,
    wakes: {
      count: spec.wakes,
      lastAt: spec.gruWakeAgeMs === null ? null : iso(spec.gruWakeAgeMs),
      // Issue #219: emitted only when the server has a deferred tally.
      ...(spec.deferredCount > 0
        ? {
            deferred: {
              count: spec.deferredCount,
              reasons: { 'quiet-hours': spec.deferredCount },
              ...(spec.deferredTruncated ? { truncated: true } : {}),
            },
          }
        : {}),
    },
    build: {
      buildRev: 'a'.repeat(40),
      buildCommittedAt: PAST_DAY,
      originMainRev: 'b'.repeat(40),
      originMainCommittedAt: PAST_DAY,
      commitsBehind: spec.behind,
      latestTag: null,
      buildTag: null,
      updateAvailable: null,
      checkedAt: PAST_DAY,
      checkError: null,
    },
    silas: {
      lastWakeAt: spec.silasWakeAgeMs === null ? null : iso(spec.silasWakeAgeMs),
      // Current-main protocol (post-#163): the full SilasView is required —
      // an absent/null reconcile branch keeps the wake headline.
      lastTickAt: null,
      lastReconcileAt: null,
      lastReconcileFailedAt: null,
      reconcileFailedNewer: false,
      lastUsefulActionAt: null,
      nextAction: null,
      openTurnSince: null,
      reconciliationsToday: 1,
      checkedAt: PAST_DAY,
    },
    verify: { lockInUse: true, activeRuns: 1, queuedRuns: spec.queued, workerBudget: 8, workersPerRun: 4 },
    // Current protocol: SelfHealView requires since (string | null).
    selfHeal: { sessionsResumed: 1, sessionsOrphaned: spec.orphaned, since: PAST_DAY },
    // Issue #161: present-but-zero is a real report; absent is unknown and
    // omits the group (never a claimed zero).
    ...(spec.children !== null ? { children: spec.children } : {}),
    ...(spec.vector !== null ? { vector: spec.vector } : {}),
    ...(spec.briefingReview === 'absent' ? {} : { briefingReview: spec.briefingReview }),
    ownerPrs: [
      {
        id: 'owner-pr:synthetic',
        jobId: 'synthetic',
        jobTitle: long ? `long ready heist ${'deliberately wordy pr heading '.repeat(6).trim()}` : 'Synthetic ready heist',
        repo: 'demo',
        prUrl: 'https://example.invalid/pull/7',
        sha: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555',
        checkedAt: PAST_DAY,
      },
    ],
  } as unknown as BoardSnapshot;
}

function assertValid(snapshot: BoardSnapshot, where: string): void {
  expect(isValidSnapshot(snapshot), `synthetic snapshot must satisfy isValidSnapshot (${where})`).toBe(true);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
}

type Send = ((snapshot: BoardSnapshot) => Promise<void>) & {
  stage(s: BoardSnapshot): void;
  socketCount(): number;
};
const sockets: WebSocketRoute[] = [];

/** Wire BOTH fixture paths (real auth handshake + board frames) and pair. */
async function harness(page: Page, initial: BoardSnapshot): Promise<Send> {
  assertValid(initial, 'initial HTTP state');
  sockets.length = 0;
  let current: BoardSnapshot = initial;
  let authed = false;
  await page.context().routeWebSocket(/\/board\/ws/, (ws) => {
    sockets.push(ws);
    // The client sends {type:'auth',token} on open and proceeds only after
    // the real {type:'auth_ok'} — script that actual contract.
    ws.onMessage((data) => {
      if (String(data).includes('"type":"auth"')) {
        ws.send(JSON.stringify({ type: 'auth_ok' }));
        authed = true;
      }
    });
  });
  await page.route(/\/api\/board/, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(current) }),
  );
  await page.clock.install({ time: new Date(FROZEN_NOW) });
  // install() alone lets `Date.now` keep advancing with real time (the
  // installed Playwright types say so explicitly) — a 9s age would already
  // be 10/11s by the time it is measured. setFixedTime() makes Date.now
  // and new Date() return the anchor AT ALL TIMES while KEEPING all timers
  // running, so reconnect/backoff stays genuinely exercisable and no case
  // needs sleeps, tolerance, or inflated timeouts.
  await page.clock.setFixedTime(new Date(FROZEN_NOW));
  const pageErrors: Error[] = [];
  page.on('pageerror', (error) => pageErrors.push(error));
  await pair(page);
  // Prove the board rendered before asking for cockpit surfaces.
  await expect(page.locator('#board-section-in-flight')).toBeVisible();
  try {
    await expect(page.locator('#board-kpis .cockpit-card').first()).toBeVisible();
    await expect(page.locator('#command-health')).toBeVisible();
  } catch (error) {
    // A runtime/render failure after the shell is visible is setup failure,
    // not evidence that the feature is absent.
    if (pageErrors.length > 0) {
      throw new Error(`browser setup/runtime failure before cockpit assertion (${pageErrors.length} unhandled page error(s))`);
    }
    throw error;
  }
  if (pageErrors.length > 0) {
    throw new Error(`browser setup/runtime failure before cockpit assertion (${pageErrors.length} unhandled page error(s))`);
  }
  const sendFn = async (snapshot: BoardSnapshot): Promise<void> => {
    assertValid(snapshot, 'ws frame state');
    current = snapshot; // reconnect HTTP refetch serves the LATEST state
    const socket = sockets[sockets.length - 1];
    expect(socket, 'a scripted ws socket exists').toBeTruthy();
    await socket!.send(JSON.stringify({ type: 'board', snapshot }));
  };
  // The board socket goes live with the initial state, so RADAR reads LIVE
  // before any test measures (on a phone RADAR steps aside only then).
  await expect.poll(() => authed, { message: 'the board socket authenticated' }).toBe(true);
  await sendFn(initial);
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR LIVE');
  return Object.assign(sendFn, {
    stage: (s: BoardSnapshot): void => {
      assertValid(s, 'staged HTTP state');
      current = s;
    },
    socketCount: (): number => sockets.length,
  });
}

/** Drop the board socket for good: reconnects are refused and the HTTP
 * catch-up never answers, so nothing can make the board current again. */
async function dropBoardSocket(page: Page): Promise<void> {
  await page.route(/\/api\/board/, () => { /* never answers */ });
  await page.context().routeWebSocket(/\/board\/ws/, (ws) => { void ws.close(); });
  for (const socket of sockets) await socket.close();
}

interface Geometry {
  bodyOverflow: boolean;
  /** The label and unit boxes beside every reserved slot, as JSON. */
  labelsJson: string;
}

/** Measure the boxes a reserved slot must hold still: every fact label in
 * the KPI cards, every card's label, and the wake chip and its parts (an aside is
 * text — `round 9 live` — and changes with its value, so it is not one).
 * Targeted elements are REQUIRED (an absent one throws) and every box must
 * be positive. Headline numbers and their units are deliberately left out:
 * they stand alone on their line and grow by design. */
async function geometry(page: Page, opts: { expectAgeSplit?: boolean } = {}): Promise<Geometry> {
  return page.evaluate(
    ({ expectAgeSplit }) => {
      const kpis = document.getElementById('board-kpis');
      const wakes = document.getElementById('board-wakes');
      if (!kpis || !wakes) throw new Error('missing #board-kpis or #board-wakes');
      const positive = (el: Element, what: string): { x: number; y: number; w: number; h: number } => {
        const b = el.getBoundingClientRect();
        if (!(b.width > 0) || !(b.height > 0)) throw new Error(`non-positive box for ${what}`);
        return { x: b.x, y: b.y, w: b.width, h: b.height };
      };
      const all = (scope: ParentNode, sel: string): { x: number; y: number; w: number; h: number }[] => {
        const found = [...scope.querySelectorAll(sel)];
        if (found.length === 0) throw new Error(`missing ${sel}`);
        return found.map((el, i) => positive(el, `${sel}[${i}]`));
      };
      const age = expectAgeSplit
        ? [positive(wakes.querySelector('.board-age-split__unit') ?? (() => { throw new Error('missing age unit'); })(), 'age unit')]
        : (() => {
            if (wakes.querySelector('.board-age-split__num') !== null) throw new Error('unexpected age split in the honest-unknown wakes state');
            return [];
          })();
      return {
        bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        labelsJson: JSON.stringify({
          factLabels: all(kpis, '.cockpit-fact__label'),
          cardLabels: all(kpis, '.cockpit-card__label'),
          wakeCount: positive(wakes.querySelector('.board-wakes__count') ?? (() => { throw new Error('missing wake count'); })(), 'wake count'),
          // The whole chip: its count, deferred and age slots sit inside, so
          // a slot that grows moves the chip's edge.
          wakeChip: positive(wakes, '#board-wakes'),
          age,
          decisions: positive(document.getElementById('board-decisions')!, '#board-decisions'),
          // The RADAR and ROUND pills hold their slots (absent on a phone,
          // where they step aside).
          pills: ['command-radar', 'command-round'].map((id) => {
            const b = document.getElementById(id)!.getBoundingClientRect();
            return { x: b.x, y: b.y, w: b.width, h: b.height };
          }),
        }),
      };
    },
    { expectAgeSplit: opts.expectAgeSplit ?? true },
  );
}

/** Every box equal within 0.1px: a reflow moves a label by a glyph (~6px);
 * layout's 1/64px rounding is not a move. */
function compareLabels(before: Geometry, after: Geometry): void {
  expect(after.bodyOverflow, 'no horizontal body overflow').toBe(false);
  const near = (a: unknown, b: unknown): boolean =>
    typeof a === 'number' && typeof b === 'number'
      ? Math.abs(a - b) <= 0.1
      : Array.isArray(a) && Array.isArray(b)
        ? a.length === b.length && a.every((value, index) => near(value, b[index]))
        : typeof a === 'object' && a !== null && typeof b === 'object' && b !== null
          ? Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => near((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
          : a === b;
  expect(near(JSON.parse(after.labelsJson), JSON.parse(before.labelsJson)), `no label beside a reserved slot moved:\n${before.labelsJson}\n${after.labelsJson}`).toBe(true);
}

async function waitForCount(page: Page, kpi: string, value: number, timeout = 5_000): Promise<void> {
  await expect
    .poll(() => page.evaluate((key) => document.querySelector<HTMLElement>(`#board-kpis [data-kpi="${key}"]`)?.textContent ?? '', kpi), { timeout })
    .toBe(String(value));
}

/** Assert every intended fact's actual rendered value BEFORE measuring. */
async function expectSlots(page: Page, kpis: readonly string[], value: number): Promise<void> {
  for (const kpi of kpis) {
    await expect(page.locator(`#board-kpis [data-kpi="${kpi}"]`)).toHaveText(String(value));
  }
}

/** One card's text surfaces as measured widths: `cw`/`sw` are the box's
 * client and scroll widths (equal when nothing is cut). */
interface Surface {
  readonly cw: number;
  readonly sw: number;
  readonly whiteSpace: string;
}

interface CardFit {
  readonly card: string;
  /** The card's row, as its top edge (cards in one row share it). */
  readonly top: number;
  readonly cardBox: Surface;
  readonly label: Surface;
  readonly unit: Surface & { readonly text: string };
  readonly aside: Surface | null;
  readonly facts: Surface | null;
  /** Each `.cockpit-fact` item — the element whose `nowrap` cut the
   * owner's `0 fixes awaiting you` fact, measured on its own. */
  readonly factItems: readonly Surface[];
  readonly head: number;
}

interface CockpitFit {
  /** The KPI wrapper's width — the size container the tracks follow. */
  readonly containerWidth: number;
  /** The grid's USED column count (the resolved track list). */
  /** The grid's right edge, and each row's right-most card edge by row top. */
  readonly gridRight: number;
  readonly rowRights: ReadonlyArray<readonly [number, number]>;
  readonly cards: readonly CardFit[];
  readonly bodyOverflow: boolean;
}

/** The strip's measured reading: every card's text surfaces, its head's
 * height, the grid's used column count and the wrapper width the count is
 * derived from. Required surfaces throw when absent (a missing element
 * never measures as an equal pair of zeros). */
async function cockpitFit(page: Page): Promise<CockpitFit> {
  return page.evaluate(() => {
    const kpis = document.getElementById('board-kpis');
    if (!kpis) throw new Error('missing #board-kpis');
    const grid = kpis.querySelector<HTMLElement>('.cockpit-kpis__grid');
    if (!grid) throw new Error('missing .cockpit-kpis__grid');
    const surface = (el: HTMLElement | null, what: string): Surface => {
      if (el === null) throw new Error(`missing ${what}`);
      return { cw: el.clientWidth, sw: el.scrollWidth, whiteSpace: getComputedStyle(el).whiteSpace };
    };
    const optional = (el: HTMLElement | null): Surface | null =>
      el === null ? null : { cw: el.clientWidth, sw: el.scrollWidth, whiteSpace: getComputedStyle(el).whiteSpace };
    return {
      containerWidth: kpis.clientWidth,
      gridRight: grid.getBoundingClientRect().right,
      rowRights: [
        ...[...kpis.querySelectorAll<HTMLElement>('.cockpit-card')]
          .reduce((rights, card) => {
            const box = card.getBoundingClientRect();
            const top = Math.round(box.top);
            rights.set(top, Math.max(rights.get(top) ?? -Infinity, box.right));
            return rights;
          }, new Map<number, number>())
          .entries(),
      ],
      cards: [...kpis.querySelectorAll<HTMLElement>('.cockpit-card')].map((card) => {
        const unit = card.querySelector<HTMLElement>('.cockpit-card__unit');
        if (unit === null) throw new Error('missing .cockpit-card__unit');
        return {
          card: card.dataset.card ?? '',
          top: Math.round(card.getBoundingClientRect().top),
          cardBox: surface(card, 'card'),
          label: surface(card.querySelector<HTMLElement>('.cockpit-card__label'), 'label'),
          unit: { ...surface(unit, 'unit'), text: unit.textContent ?? '' },
          aside: optional(card.querySelector<HTMLElement>('.cockpit-card__aside')),
          facts: optional(card.querySelector<HTMLElement>('.cockpit-card__facts')),
          factItems: [...card.querySelectorAll<HTMLElement>('.cockpit-fact')].map((item) => ({
            cw: item.clientWidth,
            sw: item.scrollWidth,
            whiteSpace: getComputedStyle(item).whiteSpace,
          })),
          head: card.querySelector<HTMLElement>('.cockpit-card__head')!.getBoundingClientRect().height,
        };
      }),
      bodyOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
}

/** Rule 2: the column count a strip of `cards` cards takes in a
 * `width`-wide wrapper — gap 10, minimum card 180, capped at seven, and
 * floored at two (a phone keeps two columns). */
function expectedColumns(width: number, cards: number): number {
  return Math.min(7, cards, Math.max(2, Math.floor((width + 10) / 190)));
}

/** Rule 2, as rows (owner pick 2026-11-20: even rows, never an empty
 * corner). The number of cards a row CAN hold is `expectedColumns`. Five,
 * six and seven cards that cannot share one row split into rows that each
 * fill the width — 4 + 3, 3 + 3, 3 + 2, then pairs — instead of packing
 * the first row and leaving a short last one (5 + 2 at the owner's own
 * geometry). Any other count keeps the packed rows auto-fit gives. */
function expectedRows(width: number, cards: number): readonly number[] {
  const perRow = expectedColumns(width, cards);
  const rows: number[] = [];
  if (cards < 5 || cards > 7) {
    for (let left = cards; left > 0; left -= perRow) rows.push(Math.min(perRow, left));
    return rows;
  }
  // In two columns the odd last card takes the whole row.
  if (perRow === 2) {
    for (let left = cards; left > 0; left -= 2) rows.push(Math.min(2, left));
    return rows;
  }
  let left = cards;
  for (let remaining = Math.ceil(cards / perRow); remaining > 0; remaining -= 1) {
    const size = Math.ceil(left / remaining);
    rows.push(size);
    left -= size;
  }
  return rows;
}

/** Every text surface of one card, named as the owner reads it; the
 * optional ones (an aside, a facts row) are absent, never measured as
 * a zero-width pair. */
function cardSurfaces(card: CardFit): ReadonlyArray<readonly [string, Surface]> {
  const surfaces: ReadonlyArray<readonly [string, Surface | null]> = [
    ['card', card.cardBox],
    ['label', card.label],
    ['unit', card.unit],
    ['aside', card.aside],
    ['facts row', card.facts],
    // The item is where the `nowrap` lived (a fact's count + label), so a
    // container-only check would pass a row of unbreakable items.
    ...card.factItems.map((item, index): readonly [string, Surface | null] => [`fact[${index}]`, item]),
  ];
  return surfaces.filter((surface): surface is readonly [string, Surface] => surface[1] !== null);
}

/** A1/A3/A4: nothing on a card is cut, no surface keeps the `nowrap` rule
 * that produced the owner's clip, every card in a row shares ONE head
 * height, the grid's columns equal Rule 2, and the page never scrolls
 * sideways. `where` names the width and fixture so a failure is
 * actionable without reading the diff. */
function expectCockpitFits(fit: CockpitFit, where: string): void {
  expect(fit.bodyOverflow, `no horizontal page scroll at ${where}`).toBe(false);
  expect(fit.cards.length, `cards measured at ${where}`).toBeGreaterThan(0);
  // A1 first: every surface reads whole. The owner's symptom — a headline
  // unit cut to "111 on t…" — is named before the cause is inspected.
  for (const card of fit.cards) {
    for (const [name, box] of cardSurfaces(card)) {
      expect(box.sw, `${card.card} ${name} is cut at ${where}`).toBeLessThanOrEqual(box.cw + 1);
    }
  }
  // A2: the rule that produced the cut is gone, not merely benign.
  for (const card of fit.cards) {
    for (const [name, box] of cardSurfaces(card)) {
      if (name === 'card') continue;
      expect(box.whiteSpace, `${card.card} ${name} wraps at ${where}`).not.toBe('nowrap');
    }
  }
  const rows = new Map<number, number[]>();
  for (const card of fit.cards) rows.set(card.top, [...(rows.get(card.top) ?? []), card.head]);
  for (const [top, heights] of rows) {
    expect(
      Math.max(...heights) - Math.min(...heights),
      `head heights equal in the row at y=${top} (${heights.join(', ')}) at ${where}`,
    ).toBeLessThanOrEqual(1);
  }
  // Cards per row, top to bottom (the grid's own track count no longer says
  // it: an even split uses spans over a finer grid).
  const perRow = [...rows.values()].map((heights) => heights.length);
  expect(perRow, `cards per row vs Rule 2 at ${where}`).toEqual(expectedRows(fit.containerWidth, fit.cards.length));
  // Every row fills the strip: the last card of each row ends at the grid's
  // right edge, so there is never an empty corner.
  // (Five to seven cards — the even-rows rule. Any other count keeps
  // auto-fit's packed rows, whose last row may be short by design.)
  if (fit.cards.length >= 5 && fit.cards.length <= 7) {
    for (const [top, right] of fit.rowRights) {
      expect(Math.abs(right - fit.gridRight), `the row at y=${top} fills the strip at ${where}`).toBeLessThanOrEqual(1);
    }
  }
}

/** familyA's fact counts (the headline numbers ride their own line). */
const FAMILY_A_FACTS: readonly string[] = [
  'jobs.working', 'jobs.inReview', 'jobs.merged', 'prs.mergedToday', 'lanes.midTurn', 'lanes.disposed', 'reviews.failedToday',
];
/** familyB's fact counts: derived PR conflict, heist merged/done/parked,
 * crew disposed. */
const FAMILY_B_FACTS: readonly string[] = [
  'prs.conflicting', 'jobs.inReview', 'jobs.merged', 'jobs.done', 'jobs.parked', 'lanes.disposed',
];

const VIEWPORTS: ReadonlyArray<[number, number]> = [
  [1440, 900],
  [1200, 900],
  [768, 1024],
  [360, 740],
];

const RAIDS_OFF: Record<string, unknown> = { enabled: false, raidMode: 'proposed', maxRaidsPerDay: 2 };

const BRIEFING_REVIEW_ON: Record<string, unknown> = {
  armed: 2,
  round: 3,
  tier: 'high',
  verdictsToday: 1,
  caught: 4,
  refusalsToday: 0,
  stage: 'advisory',
};

const BRIEFING_REVIEW_STAGE2: Record<string, unknown> = { ...BRIEFING_REVIEW_ON, refusalsToday: 2, stage: 'high' };
const BRIEFING_REVIEW_HIGH_MEDIUM: Record<string, unknown> = { ...BRIEFING_REVIEW_ON, tier: 'medium', refusalsToday: 3, stage: 'high+medium' };

const RAIDS_ON: Record<string, unknown> = {
  enabled: true,
  raidMode: 'proposed',
  proposed: 1,
  queued: 0,
  running: [{ repo: 'demo', packageDir: 'src/refunds', roundsDone: 1, maxRounds: 4, startedAt: new Date(FROZEN_NOW - 600_000).toISOString() }],
  capUse: [{ repo: 'demo', used: 1 }],
  maxRaidsPerDay: 2,
  breakIns: 1,
  fixesAwaitingOwner: 1,
};

for (const [width, height] of VIEWPORTS) {
  test(`familyA fact counts cross 9→10 inside their two-digit slots at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const send = await harness(page, makeSnapshot(familyA(9)));
    // EVERY intended fact asserts its actual value BEFORE before-geometry.
    await expectSlots(page, FAMILY_A_FACTS, 9);
    await expect(page.locator('#board-kpis [data-kpi="jobs.total"]')).toHaveText('28');
    await expect(page.locator('.board-wakes__count')).toHaveText('9');
    // The pill's checks carry the same n: deploy behind, verify queued and
    // cure orphaned all need a look.
    await expect(page.locator('#command-health-summary')).toHaveText('3 need a look');
    await expect(page.locator('.command-health__part[data-check="deploy"]')).toContainText('deploy 9 behind');
    const before = await geometry(page);
    expect(before.bodyOverflow).toBe(false);
    await send(makeSnapshot(familyA(10)));
    await expectSlots(page, FAMILY_A_FACTS, 10);
    await expect(page.locator('#board-kpis [data-kpi="jobs.total"]')).toHaveText('31');
    await expect(page.locator('.board-wakes__count')).toHaveText('10');
    await expect(page.locator('.command-health__part[data-check="deploy"]')).toContainText('deploy 10 behind');
    compareLabels(before, await geometry(page));
  });

  test(`familyB derived counts cross 9→10 inside their two-digit slots at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const send = await harness(page, makeSnapshot(familyB(9)));
    await expectSlots(page, FAMILY_B_FACTS, 9);
    await expect(page.locator('#board-kpis [data-kpi="jobs.total"]')).toHaveText('37');
    await expect(page.locator('#board-kpis [data-kpi="prs.mergedToday"]')).toHaveText('1');
    const before = await geometry(page);
    expect(before.bodyOverflow).toBe(false);
    await send(makeSnapshot(familyB(10)));
    await expectSlots(page, FAMILY_B_FACTS, 10);
    await expect(page.locator('#board-kpis [data-kpi="jobs.total"]')).toHaveText('41');
    compareLabels(before, await geometry(page));
  });

  test(`counts past the slot grow honestly — visible, wrapped, never clipped at ${width}×${height}`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await harness(page, makeSnapshot({ ...familyC(1000), working: 100, wakes: 10000, behind: 10000, unacked: 10000, deferredCount: 10000, vector: RAIDS_ON }));
    await waitForCount(page, 'jobs.total', 1000);
    await expect(page.locator('#board-kpis [data-kpi="jobs.working"]')).toHaveText('100');
    await expect(page.locator('.board-wakes__count')).toHaveText('10000');
    await expect(page.locator('.board-wakes__deferred')).toHaveText('10000');
    await expect(page.locator('.command-health__part[data-check="deploy"]')).toContainText('10000 behind');
    await expect(page.locator('.board-owner__gru')).toHaveText('Gru is handling 10000 live alerts');
    const audit = await page.evaluate(() => {
      const visible = (el: Element | null): boolean => {
        if (el === null) return false;
        const b = el.getBoundingClientRect();
        return b.width > 0 && b.height > 0;
      };
      const cards = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card, #board-kpis .cockpit-card__facts, #board-kpis .cockpit-card__headline')];
      return {
        body: document.documentElement.scrollWidth > document.documentElement.clientWidth,
        // >1px of scroll area beyond a box means clipped content; sub-pixel
        // rounding is not a hidden digit.
        maxInner: Math.max(0, ...cards.map((el) => el.scrollWidth - el.clientWidth)),
        // A card's big number is never cut by its own box.
        bigsFit: [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card__big')].every((big) => {
          const card = big.closest('.cockpit-card')!.getBoundingClientRect();
          const box = big.getBoundingClientRect();
          return box.left >= card.left - 0.5 && box.right <= card.right + 0.5;
        }),
        slots: ['#board-kpis [data-kpi="jobs.total"]', '#board-kpis [data-kpi="jobs.working"]', '.board-wakes__count', '.board-wakes__deferred'].map((sel) => visible(document.querySelector(sel))),
        // The health pill stays on screen, and its summary and chips sit
        // whole inside it (only the checks' text may ellipsize, by design).
        pill: (() => {
          const pill = document.getElementById('command-health')!.getBoundingClientRect();
          const inside = ['#command-health-summary', '#board-decisions', '#board-wakes'].every((sel) => {
            const box = document.querySelector(sel)!.getBoundingClientRect();
            return box.width > 0 && box.left >= pill.left - 0.5 && box.right <= pill.right + 0.5 && box.bottom <= pill.bottom + 0.5;
          });
          const chipsWhole = ['#command-health-summary', '#board-decisions', '#board-wakes'].every((sel) => {
            const el = document.querySelector<HTMLElement>(sel)!;
            return el.scrollWidth - el.clientWidth <= 1;
          });
          return { onScreen: pill.left >= -0.5 && pill.right <= document.documentElement.clientWidth + 0.5, inside, chipsWhole };
        })(),
      };
    });
    expect(audit.body, `no body overflow at ${width}×${height}`).toBe(false);
    expect(audit.maxInner, `no clipped card content at ${width}×${height}`).toBeLessThanOrEqual(1);
    expect(audit.bigsFit, `every headline number fits its card at ${width}×${height}`).toBe(true);
    expect(audit.slots.every(Boolean), `every grown count visible at ${width}×${height}`).toBe(true);
    expect(audit.pill, `the health pill and its chips whole at ${width}×${height}`).toEqual({ onScreen: true, inside: true, chipsWhole: true });
  });
}

test('GRU and SILAS wake ages vary independently; the Gru age crosses 9→10 inside its slot', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot({ ...familyA(4), gruWakeAgeMs: 300_000, silasWakeAgeMs: 7_200_000 }));
  // Independent facts: Gru reads its 5m age, Silas its own 2h — never shared.
  const gruNum = page.locator('#board-wakes .board-age-split__num');
  const gruUnit = page.locator('#board-wakes .board-age-split__unit');
  const silas = page.locator('.command-health__part[data-check="silas"]');
  await expect(gruNum).toHaveText('5');
  await expect(gruUnit).toHaveText('m ago');
  await expect(silas).toHaveText('silas wake 2h ago');
  // GRU moves, SILAS pinned. The clock is FIXED (setFixedTime holds
  // Date.now at the anchor), so 9s renders 9s — no race against real time.
  await send(makeSnapshot({ ...familyA(4), gruWakeAgeMs: 9_000, silasWakeAgeMs: 7_200_000 }));
  await expect(gruNum).toHaveText('9');
  await expect(gruUnit).toHaveText('s ago');
  await expect(silas).toHaveText('silas wake 2h ago'); // Silas genuinely untouched
  const nine = await geometry(page);
  await send(makeSnapshot({ ...familyA(4), gruWakeAgeMs: 10_000, silasWakeAgeMs: 7_200_000 }));
  await expect(gruNum).toHaveText('10');
  compareLabels(nine, await geometry(page));
  // SILAS moves, GRU pinned — independence in the other direction.
  await send(makeSnapshot({ ...familyA(4), gruWakeAgeMs: 300_000, silasWakeAgeMs: 9_000 }));
  await expect(silas).toHaveText('silas wake 9s ago');
  await expect(gruNum).toHaveText('5'); // Gru genuinely untouched
});

test('KPI cards: two columns on a phone, three in the cockpit board column, a row of their own on a wide board', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot({ ...familyA(9), vector: RAIDS_ON }));
  await waitForCount(page, 'prs.open', 9);
  const columns = (): Promise<{ perRow: number; count: number; overflow: boolean; rowFills: boolean }> => page.evaluate(() => {
    const grid = document.querySelector('.cockpit-kpis__grid')!.getBoundingClientRect();
    const cards = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')].map((card) => card.getBoundingClientRect());
    const row = cards.filter((box) => Math.abs(box.y - cards[0]!.y) <= 0.5);
    return {
      perRow: row.length,
      count: cards.length,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      // The first row spans the grid: no empty column at its end.
      rowFills: Math.abs(row[row.length - 1]!.right - grid.right) <= 1,
    };
  });
  for (const [width, perRow] of [[1440, 3], [1200, 2], [768, 3], [360, 2], [2400, 6]] as const) {
    await page.setViewportSize({ width, height: 900 });
    await settleTransitions(page);
    expect(await columns(), `${width}px`).toEqual({ perRow, count: 6, overflow: false, rowFills: true });
  }
  // No raids block (an older server): five cards fill five columns — never
  // six with a hole at the end.
  await send(makeSnapshot(familyA(9)));
  await expect(page.locator('#board-kpis .cockpit-card')).toHaveCount(5);
  expect(await columns()).toEqual({ perRow: 5, count: 5, overflow: false, rowFills: true });
});

test('Nefario: the live pass renders after raids, an absent block renders no card, null renders the dashed unavailable card, and seven cards fill one row at 2400px', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON }));
  const nefario = page.locator('.cockpit-card--nefario');
  await expect(nefario).toBeVisible();
  // The card shows the aggregate pass only — never per-lens chips.
  await expect(nefario.locator('.cockpit-card__aside')).toHaveText('round 3 · high · advisory');
  await expect(nefario.locator('[data-kpi="briefingReview.armed"]')).toHaveText('2');
  await expect(nefario.locator('[data-kpi="briefingReview.verdictsToday"]')).toHaveText('1');
  await expect(nefario.locator('[data-kpi="briefingReview.caught"]')).toHaveText('4');
  // Stage 1 is advisory: it never claims a refusal it does not enforce.
  await expect(nefario.locator('[data-kpi="briefingReview.refusalsToday"]')).toHaveCount(0);
  expect(await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')].map((card) => card.dataset.card)))
    .toEqual(['heists', 'megaminions', 'crew', 'prs', 'reviews', 'raids', 'nefario']);
  // Stage 2 adds the refusals fact as an alert.
  await send(makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_STAGE2 }));
  await expect(nefario.locator('.cockpit-card__aside')).toHaveText('round 3 · high');
  await expect(nefario.locator('[data-kpi="briefingReview.refusalsToday"]')).toHaveText('2');
  await expect(nefario.locator('.cockpit-fact--alert [data-kpi="briefingReview.refusalsToday"]')).toHaveCount(1);
  // Stage 3 also enforces medium; the card still shows the aggregate pass.
  await send(makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_HIGH_MEDIUM }));
  await expect(nefario.locator('.cockpit-card__aside')).toHaveText('round 3 · medium');
  await expect(nefario.locator('[data-kpi="briefingReview.refusalsToday"]')).toHaveText('3');
  await expect(nefario.locator('.cockpit-fact--alert [data-kpi="briefingReview.refusalsToday"]')).toHaveCount(1);
  // An older server sends no block: no card at all (never a card of zeros).
  await send(makeSnapshot({ ...familyA(4), vector: RAIDS_ON }));
  expect(await page.evaluate(() => ({ count: document.querySelectorAll('#board-kpis .cockpit-card').length, review: Boolean(document.querySelector('.cockpit-card--nefario')) })))
    .toEqual({ count: 6, review: false });
  // A block the server could not read is unknown: dashed, never zeros.
  await send(makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: null }));
  await expect(nefario).toHaveClass(/cockpit-card--off/u);
  await expect(nefario.locator('.cockpit-card__big')).toHaveText('—');
  await expect(nefario.locator('.cockpit-card__unit')).toHaveText('unavailable');
  await expect(nefario.locator('.cockpit-fact--note')).toHaveText('the server could not read the briefing reviews');
  // Seven cards still fill ONE row on the wide cockpit board (2400px).
  await page.setViewportSize({ width: 2400, height: 900 });
  await send(makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON }));
  await settleTransitions(page);
  const row = (): Promise<{ perRow: number; count: number; overflow: boolean; rowFills: boolean }> => page.evaluate(() => {
    const grid = document.querySelector('.cockpit-kpis__grid')!.getBoundingClientRect();
    const cards = [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card')].map((card) => card.getBoundingClientRect());
    const first = cards.filter((box) => Math.abs(box.y - cards[0]!.y) <= 0.5);
    return {
      perRow: first.length,
      count: cards.length,
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      rowFills: Math.abs(first[first.length - 1]!.right - grid.right) <= 1,
    };
  });
  expect(await row()).toEqual({ perRow: 7, count: 7, overflow: false, rowFills: true });
});

/** The strip's three snapshot shapes: all seven cards, the six an older
 * server sends (no Nefario block), and the five with no raids block. */
const STRIP_FIXTURES: ReadonlyArray<{ readonly name: string; readonly count: number; readonly slots: Slots }> = [
  { name: 'seven cards', count: 7, slots: { ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON } },
  { name: 'six cards', count: 6, slots: { ...familyA(4), vector: RAIDS_ON } },
  { name: 'five cards', count: 5, slots: { ...familyA(4) } },
];

/** Work 3: at EVERY cockpit width the strip holds Rule 2 for the seven-,
 * six- and five-card snapshots, no card surface is cut, the unit no longer
 * computes `nowrap`, every card in a row shares one head height, and no
 * width scrolls the page sideways. */
test('the KPI strip holds its column rule and reads whole at every cockpit width', async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 900 });
  const send = await harness(page, makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON }));
  // The widths the briefing names, plus the 360px phone the rest of this
  // suite already exercises (the strip must hold there too).
  const widths: ReadonlyArray<[number, number]> = [
    // 375 is the two-column phone band where a long aside first wraps
    // inside its own box (it is not coarser than the 390/360 pair: it is
    // the boundary the review flagged).
    [2400, 900], [2062, 686], [1600, 900], [1280, 900], [1000, 900], [768, 900], [390, 800], [375, 812], [360, 740],
  ];
  for (const [width, height] of widths) {
    await page.setViewportSize({ width, height });
    // The cockpit's grid transition and the pane reflow follow a resize;
    // a measurement taken mid-tween would read the previous layout.
    await settleTransitions(page);
    for (const fixture of STRIP_FIXTURES) {
      await send(makeSnapshot(fixture.slots));
      await expect(page.locator('#board-kpis .cockpit-card')).toHaveCount(fixture.count);
      await settleTransitions(page);
      expectCockpitFits(await cockpitFit(page), `${fixture.name} at ${width}×${height}`);
    }
  }
});

/** Work 2 / A1: the owner's geometry. A 2062×686 viewport running the
 * cockpit's default panes leaves the board column 1127px, where seven
 * cards were 152px wide and the owner read `111 on t…` — the headline's
 * unit elided inside the card. The band is read by name, unit included. */
test('owner geometry: 2062×686 with the default panes reads the whole unit of a three-digit heist count', async ({ page }) => {
  await page.setViewportSize({ width: 2062, height: 686 });
  await harness(page, makeSnapshot({ ...familyA(4), total: 111, vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON }));
  // The owner's board has 111 heists — a three-digit headline beside its unit.
  await waitForCount(page, 'jobs.total', 111);
  await expect(page.locator('.cockpit-card--heists .cockpit-card__unit')).toHaveText('on the board');
  await expect(page.locator('#board-kpis .cockpit-card')).toHaveCount(7);
  await settleTransitions(page);
  const fit = await cockpitFit(page);
  expect(fit.containerWidth >= 1120 && fit.containerWidth <= 1135, `the default panes leave the board column ≈1127px (measured ${fit.containerWidth})`).toBe(true);
  expectCockpitFits(fit, 'owner geometry 2062×686');
  const heists = fit.cards.find((card) => card.card === 'heists');
  expect(heists, 'the HEISTS card rendered').toBeTruthy();
  expect(heists!.unit.text).toBe('on the board');
  expect(heists!.unit.sw, 'HEISTS unit unclipped').toBeLessThanOrEqual(heists!.unit.cw + 1);
});

/** Work 2 / A1: the narrow container. The owner's persisted cockpit split
 * (chat at its 640px ceiling, a 434px rail) leaves the board column 940px;
 * the splitter controller restores that pair from `gru-pane-sizes` before
 * the board renders. Seven cards must still read whole there. */
test('narrow board column: the persisted pane split (≈940px) reads its seven cards whole', async ({ page }) => {
  await page.setViewportSize({ width: 2062, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem('gru-pane-sizes', JSON.stringify({ cockpit: { chat: 640, rail: 434 } }));
  });
  await harness(page, makeSnapshot({ ...familyA(4), vector: RAIDS_ON, briefingReview: BRIEFING_REVIEW_ON }));
  await expect(page.locator('#board-kpis .cockpit-card')).toHaveCount(7);
  await settleTransitions(page);
  const fit = await cockpitFit(page);
  expect(fit.containerWidth >= 930 && fit.containerWidth <= 950, `the persisted split leaves the board column ≈940px (measured ${fit.containerWidth})`).toBe(true);
  expectCockpitFits(fit, 'narrow container (persisted split)');
});

test('essential text and numbers hold >=4.5:1 contrast in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Every measured target must actually be RENDERED (an absent target fails
  // loud): conflicting > 0 for the alert ink, a zero fact for the faint ink,
  // deferred > 0 for the wakes deferred slot, a raids block for its card,
  // and no pipeline block so PIPELINE folds into the Empty row.
  const send = await harness(page, makeSnapshot(slotSpec({ ...familyA(4), conflicting: 3, done: 0, deferredCount: 12, pending: 9, vector: RAIDS_ON })));
  await waitForCount(page, 'prs.conflicting', 3);
  const measure = (): Promise<Record<string, number>> =>
    page.evaluate(() => {
      const lum = (rgb: string): number => {
        const m = rgb.match(/\d+/g)!.map(Number);
        const [r, g, b] = m.slice(0, 3).map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
      };
      // The page background in the CURRENT theme, for an element whose
      // ancestors are all transparent (resolved through a probe so the
      // token's value, not a hard-coded light colour, is measured).
      const pageBg = (): string => {
        const probe = document.createElement('div');
        probe.style.background = 'var(--bg)';
        document.body.append(probe);
        const color = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return color;
      };
      const bgOf = (el: Element): string => {
        let n: Element | null = el;
        while (n) {
          const c = getComputedStyle(n).backgroundColor;
          if (c && c !== 'transparent' && !/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)/.test(c)) return c;
          n = n.parentElement;
        }
        return pageBg();
      };
      const ratioOf = (selector: string): number => {
        const el = document.querySelector<HTMLElement>(selector);
        if (!el) return -1;
        const l1 = lum(getComputedStyle(el).color);
        const l2 = lum(bgOf(el));
        return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      };
      const targets: Record<string, string> = {
        radar: '#command-radar-label',
        round: '#command-round',
        healthSummary: '#command-health-summary',
        healthProblem: '.command-health__part--alert',
        healthWarn: '.command-health__part--warn',
        healthCalm: '.command-health__part--muted, .command-health__part--ok',
        healthFlag: '.command-health__flag',
        wakeCount: '.board-wakes__count',
        wakeDeferred: '.board-wakes__deferred',
        ageSplitUnit: '.board-age-split__unit',
        cardLabel: '.cockpit-card__label',
        cardAside: '.cockpit-card__aside',
        cardBig: '.cockpit-card__big',
        cardUnit: '.cockpit-card__unit',
        factLabel: '.cockpit-fact:not(.cockpit-fact--zero):not(.cockpit-fact--alert) .cockpit-fact__label',
        factNum: '.cockpit-fact:not(.cockpit-fact--zero):not(.cockpit-fact--alert) .cockpit-fact__num',
        zeroFact: '.cockpit-fact--zero .cockpit-fact__num',
        alertFact: '.cockpit-fact--alert .cockpit-fact__num',
        note: '.cockpit-fact--note',
        gruLine: '.board-owner__gru',
        ownerTitle: '.board-owner__title',
        bandCount: '.board-band__count',
        foldedLabel: '.board-folded__label',
        foldedCount: '.board-folded__count',
        offLabel: '.cockpit-card--off .cockpit-card__label',
        offBig: '.cockpit-card--off .cockpit-card__big',
        offUnit: '.cockpit-card--off .cockpit-card__unit',
        offNote: '.cockpit-card--off .cockpit-fact--note',
      };
      return Object.fromEntries(Object.entries(targets).map(([k, s]) => [k, Math.round(ratioOf(s) * 100) / 100]));
    });
  // The raids card is on in the first frame and off in the second, so both
  // faces are measured in each theme (an absent target reads -1 and fails).
  const fixture = (vector: Record<string, unknown>): BoardSnapshot =>
    makeSnapshot(slotSpec({ ...familyA(4), conflicting: 3, done: 0, deferredCount: 12, pending: 9, vector }));
  for (const theme of ['light', 'dark']) {
    if (theme === 'dark') {
      await page.locator('#theme-toggle').click();
      await expect(page.locator('html')).toHaveClass(/dark/);
      // Measure the THEME, never a mid-animation blend: body color and the
      // surface backgrounds transition on different elements (#402).
      await settleTransitions(page);
    }
    await send(fixture(RAIDS_ON));
    await expect(page.locator('.cockpit-card--raids')).not.toHaveClass(/cockpit-card--off/u);
    const on = await measure();
    await send(fixture(RAIDS_OFF));
    await expect(page.locator('.cockpit-card--raids')).toHaveClass(/cockpit-card--off/u);
    const off = await measure();
    const ratios = { ...on, offLabel: off.offLabel!, offBig: off.offBig!, offUnit: off.offUnit!, offNote: off.offNote! };
    for (const [name, ratio] of Object.entries(ratios)) {
      expect(ratio, `${name} contrast (${theme})`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

test('CREW folds in sub-minions only when the server reported counters (absent is not zero)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot(slotSpec({})));
  const crew = page.locator('.cockpit-card--crew');
  await expect(crew.locator('[data-kpi="children.active"]')).toHaveCount(0);
  // A present zero report is still a report: the fact appears with a zero.
  await send(makeSnapshot(slotSpec({ children: { active: 0, queued: 0, finished: 0, lifetimeCreations: 0 } })));
  await expect(crew.locator('[data-kpi="children.active"]')).toHaveText('0');
  await expect(crew.locator('[data-kpi="children.active"] + .cockpit-fact__label')).toHaveText('sub-minions');
  // Present non-zero counts render truthfully; the queue is a count of its
  // own and the lifetime count rides the title.
  await send(makeSnapshot(slotSpec({ gruWakeAgeMs: 300_000, children: { active: 2, queued: 3, finished: 5, lifetimeCreations: 10 } })));
  await expect(crew.locator('[data-kpi="children.active"]')).toHaveText('2');
  await expect(crew.locator('[data-kpi="children.queued"]')).toHaveText('3');
  await expect(crew.locator('[data-kpi="children.active"] + .cockpit-fact__label')).toHaveText('sub-minions active');
  await expect(crew.locator('[data-kpi="children.queued"] + .cockpit-fact__label')).toHaveText('queued');
  await expect(crew.locator('[data-kpi="children.active"]')).toHaveAttribute('title', /10 created/u);
  // The extra facts wrap honestly: no body overflow and nothing clipped at
  // phone width, measured after the resize settles.
  await page.setViewportSize({ width: 360, height: 800 });
  await settleTransitions(page);
  const fit = await page.evaluate(() => {
    const card = document.querySelector<HTMLElement>('.cockpit-card--crew')!;
    const box = card.getBoundingClientRect();
    return {
      body: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      card: card.scrollWidth - card.clientWidth <= 1,
      facts: [...card.querySelectorAll('.cockpit-fact')].every((fact) => {
        const f = fact.getBoundingClientRect();
        return f.width > 0 && f.left >= box.left - 0.5 && f.right <= box.right + 0.5;
      }),
    };
  });
  expect(fit).toEqual({ body: true, card: true, facts: true });
});

test('deferred Gru wakes stay visible beside count and age (issue #219)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot(slotSpec({ wakes: 4, gruWakeAgeMs: 300_000, deferredCount: 2 })));
  const wakes = page.locator('#command-health #board-wakes');
  await expect(wakes).toContainText('4 wakes');
  await expect(wakes).toContainText('2 deferred');
  await expect(wakes).toHaveAttribute('title', /deferred \(avoided\): 2 quiet-hours/);
  // The windowed count keeps its digits; deferred and age stay separate slots.
  await expect(wakes.locator('.board-wakes__count')).toHaveText('4');
  await expect(wakes.locator('.board-age-split__num')).toHaveText('5');
  // A truncated tally is marked as a lower bound (never silently exact).
  await send(makeSnapshot(slotSpec({ wakes: 4, gruWakeAgeMs: 300_000, deferredCount: 3, deferredTruncated: true })));
  await expect(wakes).toContainText('3 deferred+');
  await expect(wakes).toHaveAttribute('title', /tally truncated at the scan cap/);
  // The deferred number rides its two-digit slot: nothing moves at 9→10.
  await send(makeSnapshot(slotSpec({ wakes: 4, gruWakeAgeMs: 300_000, deferredCount: 9 })));
  await expect(wakes.locator('.board-wakes__deferred')).toHaveText('9');
  const deferred9 = await geometry(page);
  await send(makeSnapshot(slotSpec({ wakes: 4, gruWakeAgeMs: 300_000, deferredCount: 10 })));
  await expect(wakes.locator('.board-wakes__deferred')).toHaveText('10');
  compareLabels(deferred9, await geometry(page));
  // Deferred-only (zero fired wakes, no stamp): the honest no-wakes state
  // still shows the deferred demand — never a fabricated "unknown" time.
  await send(makeSnapshot(slotSpec({ wakes: 0, gruWakeAgeMs: null, deferredCount: 9 })));
  await expect(wakes).toContainText('no wakes yet');
  await expect(wakes).toContainText('9 deferred');
  await expect(wakes).not.toContainText('last wake unknown');
  const quiet9 = await geometry(page, { expectAgeSplit: false });
  await send(makeSnapshot(slotSpec({ wakes: 0, gruWakeAgeMs: null, deferredCount: 10 })));
  await expect(wakes.locator('.board-wakes__deferred')).toHaveText('10');
  compareLabels(quiet9, await geometry(page, { expectAgeSplit: false }));
  // A count with NO valid stamp is the honest "last wake unknown" state,
  // and its count crosses 9→10 in its slot as well.
  await send(makeSnapshot(slotSpec({ wakes: 9, gruWakeAgeMs: null, deferredCount: 0 })));
  await expect(wakes).toContainText('last wake unknown');
  await expect(wakes.locator('.board-wakes__count')).toHaveText('9');
  const unknown9 = await geometry(page, { expectAgeSplit: false });
  await send(makeSnapshot(slotSpec({ wakes: 10, gruWakeAgeMs: null, deferredCount: 0 })));
  await expect(wakes.locator('.board-wakes__count')).toHaveText('10');
  compareLabels(unknown9, await geometry(page, { expectAgeSplit: false }));
});

test('the health pill is a named group; on a phone it keeps the checks that need a look and folds the calm ones', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const send = await harness(page, makeSnapshot(familyA(2)));
  const pill = page.locator('#command-health');
  await expect(pill).toHaveAttribute('role', 'group');
  await expect(pill).toHaveAttribute('aria-label', 'System health');
  await expect(page.locator('#command-health-summary')).toHaveText('3 need a look');
  // The problems stay readable on the phone; the calm Silas check folds.
  for (const check of ['deploy', 'verify', 'cure']) {
    await expect(page.locator(`.command-health__part[data-check="${check}"]`)).toBeVisible();
  }
  await expect(page.locator('.command-health__part[data-check="silas"]')).toBeHidden();
  // Nothing needs a look: the summary alone carries the state on a phone.
  await send(makeSnapshot(slotSpec({ gruWakeAgeMs: 300_000 })));
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  await expect(page.locator('#command-health-parts')).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('on a phone the bar stays sticky: a row of brand and buttons, the PLAN and BUILD tabs, then the health pill; the pills step aside while the board is live', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const send = await harness(page, makeSnapshot({ ...familyA(4), pending: 30, vector: RAIDS_ON }));
  await send(makeSnapshot({ ...familyA(4), pending: 30, vector: RAIDS_ON }));
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR LIVE');
  const read = () => page.evaluate(() => {
    const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
    const brand = document.querySelector('.command-bar__brand')!.getBoundingClientRect();
    return {
      position: getComputedStyle(document.getElementById('command-bar')!).position,
      barTop: box('command-bar').top,
      barHeight: document.getElementById('command-bar')!.offsetHeight,
      chromeH: getComputedStyle(document.documentElement).getPropertyValue('--chrome-h').trim(),
      ticker: box('command-ticker').width,
      // Row 1: every button shares the brand's row.
      buttonsOnRow1: ['sound-toggle', 'notification-bell', 'theme-toggle', 'settings-toggle']
        .every((id) => { const b = box(id); return b.width > 0 && Math.abs(b.top + b.height / 2 - (brand.top + brand.height / 2)) <= 2; }),
      // Row 2: the tabs, between the brand's row and the health pill (#693).
      tabsBetween: (() => {
        const tabs = document.querySelector('#command-bar > .room-tabs')!.getBoundingClientRect();
        return tabs.top >= brand.bottom && tabs.bottom <= box('command-health').top;
      })(),
      kpis: getComputedStyle(document.getElementById('board-kpis')!).position,
    };
  });
  const top = await read();
  expect(top).toMatchObject({ position: 'sticky', ticker: 0, buttonsOnRow1: true, tabsBetween: true, kpis: 'static' });
  // The re-measure runs on the bar's resize frame, so poll for it.
  await expect.poll(async () => { const now = await read(); return now.chromeH === `${now.barHeight}px`; }).toBe(true);
  // Three checks need a look, each with its flag, plus the Jev and wake
  // chips, and the tabs' own row (#693): the sticky bar still leaves most
  // of the screen for the board.
  expect(top.barHeight).toBeLessThanOrEqual(740 * 0.33);
  // The card asides wrap under their label rather than vanish into "1…".
  const asides = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#board-kpis .cockpit-card__aside')]
    .map((aside) => ({ text: aside.textContent, whole: aside.scrollWidth <= aside.clientWidth + 1 })));
  expect(asides).toEqual([{ text: 'round 4 live', whole: true }, { text: '1/2 in 24h', whole: true }]);
  await page.evaluate(() => window.scrollBy(0, 1400));
  const scrolled = await read();
  expect(scrolled.barTop, 'the bar stays at the top').toBeCloseTo(0, 0);
  // The board socket drops (reconnects refused): RADAR returns on the phone
  // in its warning colour — nothing else there would say so. ROUND stays
  // aside.
  const liveHeights = new Map<number, number>();
  for (const width of [360, 390, 430, 561, 640]) {
    await page.setViewportSize({ width, height: 740 });
    await settleTransitions(page);
    liveHeights.set(width, await page.evaluate(() => document.getElementById('command-bar')!.offsetHeight));
  }
  await page.setViewportSize({ width: 360, height: 740 });
  await settleTransitions(page);
  await dropBoardSocket(page);
  await expect(page.locator('#command-radar')).toBeVisible();
  await expect(page.locator('#command-radar')).toHaveClass(/command-pill--(warn|alert)/u);
  await expect(page.locator('#command-round')).toBeHidden();
  await expect(page.locator('#command-health-summary')).toHaveText(/^last-known · /u);
  // RADAR returns under the tabs, on a row of its own above the health
  // pill: the buttons keep the brand's row, on a wide phone too.
  for (const width of [360, 390, 430, 561, 640]) {
    await page.setViewportSize({ width, height: 740 });
    await settleTransitions(page);
    const lost = await page.evaluate(() => {
      const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
      const brand = document.querySelector('.command-bar__brand')!.getBoundingClientRect();
      const mid = (b: DOMRect): number => b.top + b.height / 2;
      return {
        buttonsOnRow1: ['sound-toggle', 'notification-bell', 'theme-toggle', 'settings-toggle'].every((id) => Math.abs(mid(box(id)) - mid(brand)) <= 2),
        radarBetween: box('command-radar').top >= document.querySelector('#command-bar > .room-tabs')!.getBoundingClientRect().bottom && box('command-radar').bottom <= box('command-health').top,
        settingsAtEdge: Math.abs(document.getElementById('command-bar')!.getBoundingClientRect().right - parseFloat(getComputedStyle(document.getElementById('command-bar')!).paddingRight) - box('settings-toggle').right) <= 1,
        barHeight: document.getElementById('command-bar')!.offsetHeight,
        radarRow: box('command-radar').height + parseFloat(getComputedStyle(document.getElementById('command-bar')!).rowGap),
      };
    });
    expect([lost.buttonsOnRow1, lost.radarBetween, lost.settingsAtEdge], `${width}px`).toEqual([true, true, true]);
    // The outage costs exactly RADAR's own row — the signal — and nothing else.
    expect(lost.barHeight - liveHeights.get(width)!, `${width}px bar growth`).toBeLessThanOrEqual(lost.radarRow + 1);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

test('the health pill folds its calm readings behind "details", shows a problem by name, remembers the choice, and a phone has no control', async ({ page }) => {
  // From 1720px the pill shares row 1 and is as wide as what it shows
  // (below, it fills a row of its own, #693).
  await page.setViewportSize({ width: 1920, height: 900 });
  const send = await harness(page, makeSnapshot(familyA(0)));
  const pill = page.locator('#command-health');
  const toggle = pill.locator('.command-health__more');
  const calm = pill.locator('.command-health__part[data-problem="false"]');
  const problems = pill.locator('.command-health__part[data-problem="true"]');
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  // Healthy: one line. The readings are rendered but not painted, and the
  // list gives up its room.
  expect(await calm.count()).toBeGreaterThan(0);
  for (const part of await calm.all()) await expect(part).toBeHidden();
  await expect(page.locator('#command-health-parts')).toBeHidden();
  await expect(toggle).toHaveText('details');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  const closedWidth = (await pill.boundingBox())!.width;
  await toggle.click();
  await expect(toggle).toHaveText('hide details');
  for (const part of await calm.all()) await expect(part).toBeVisible();
  expect((await pill.boundingBox())!.width).toBeGreaterThan(closedWidth);
  // A snapshot push keeps the choice.
  await send(makeSnapshot(familyA(0)));
  await expect(toggle).toHaveText('hide details');
  await toggle.click();
  await expect(toggle).toHaveText('details');
  // Something needs a look: those readings show by name while the calm
  // ones stay folded.
  await send(makeSnapshot(familyA(2)));
  await expect(page.locator('#command-health-summary')).toHaveText('3 need a look');
  expect(await problems.count()).toBe(3);
  for (const part of await problems.all()) await expect(part).toBeVisible();
  for (const part of await calm.all()) await expect(part).toBeHidden();
  // The choice is remembered across a reload on this browser.
  await send(makeSnapshot(familyA(0)));
  await toggle.click();
  expect(await page.evaluate(() => localStorage.getItem('gru-command.health-details'))).toBe('open');
  await toggle.click();
  expect(await page.evaluate(() => localStorage.getItem('gru-command.health-details'))).toBe('closed');
  // A phone always folds the calm readings and shows no control for them.
  await page.setViewportSize({ width: 390, height: 844 });
  await settleTransitions(page);
  await expect(toggle).toBeHidden();
  for (const part of await calm.all()) await expect(part).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
});

for (const [width, height] of [[1000, 700], [1500, 700]] as const) {
  test(`a push never moves the reader while the crew list is shown in full (${width}×${height})`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    const crew = (count: number): Record<string, unknown>[] =>
      Array.from({ length: count }, (_, index) => ({
        ...agent(`crew-${String(index).padStart(2, '0')}`, index % 3 === 0 ? 'streaming' : 'idle'),
        // One row carries the longest chip the rail renders.
        ...(index === 1 ? { childCounts: { active: 3, queued: 2, finished: 7, lifetimeCreations: 12 } } : {}),
      }));
    const board = (count: number): BoardSnapshot => ({ ...makeSnapshot(familyA(0)), agents: crew(count) }) as unknown as BoardSnapshot;
    const send = await harness(page, board(40));
    const rail = page.locator('#board-agents');
    const toggle = rail.locator('[data-section="crew-all"]');
    await expect(rail.locator('.board-agent')).toHaveCount(40);
    await toggle.click();
    await expect(toggle).toHaveText('Show fewer');
    // Scroll whatever scrolls the rail out of view: the window, or the pane
    // that holds the rail, depending on the layout at this width.
    const before = await page.evaluate(() => {
      const railNode = document.getElementById('board-agents')!;
      let scroller: Element = document.scrollingElement!;
      for (let node = railNode.parentElement; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight - node.clientHeight > 200) {
          scroller = node;
          break;
        }
      }
      scroller.setAttribute('data-test-scroller', 'true');
      scroller.scrollTop = 600;
      return scroller.scrollTop;
    });
    expect(before, 'the full crew list makes something scroll').toBeGreaterThan(300);
    // A push rebuilds the rail while the control still holds focus.
    await expect(toggle).toBeFocused();
    await send(board(41));
    await expect(rail.locator('.board-agent')).toHaveCount(41);
    const after = await page.evaluate(() => document.querySelector('[data-test-scroller="true"]')!.scrollTop);
    expect(Math.abs(after - before), `scroll moved from ${before} to ${after}`).toBeLessThanOrEqual(2);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveText('Show fewer');

    // Nothing on a row is wider than the rail, the longest chip included,
    // and a minion's four-character ID code is shown whole.
    const fit = await rail.evaluate((node) => {
      const limit = node.getBoundingClientRect().right;
      const outside = [...node.querySelectorAll<HTMLElement>('.board-agent *')]
        .filter((child) => {
          const box = child.getBoundingClientRect();
          return box.width > 0 && box.right > limit + 1;
        })
        .map((child) => child.className);
      const clippedIds = [...node.querySelectorAll<HTMLElement>('.board-agent__hash')]
        .filter((hash) => (hash.textContent ?? '').length <= 4 && hash.scrollWidth > hash.clientWidth + 1)
        .map((hash) => hash.textContent);
      return { outside, clippedIds, sideways: node.scrollWidth - node.clientWidth };
    });
    expect(fit.outside, 'elements past the rail edge').toEqual([]);
    expect(fit.clippedIds, 'four-character ID codes cut short').toEqual([]);
    expect(fit.sideways).toBeLessThanOrEqual(1);
    await expect(rail.locator('.board-agent__child-counts')).toHaveText('↳ 12 children (3 active, 2 queued, 7 finished)');
  });
}

test('the health pill dot and ink say the state: muted when nothing reads ok or the board is last-known, ▲ only when something needs a look', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot(familyA(0)));
  const read = () => page.evaluate(() => {
    const color = (value: string): string => {
      const probe = document.createElement('div');
      probe.style.background = value;
      document.body.append(probe);
      const c = getComputedStyle(probe).backgroundColor;
      probe.remove();
      return c;
    };
    const dot = getComputedStyle(document.querySelector('.command-health__dot')!).backgroundColor;
    const mark = getComputedStyle(document.getElementById('command-health-summary')!, '::before').content;
    return {
      summary: document.getElementById('command-health-summary')!.textContent,
      dot: dot === color('var(--park)') ? 'muted' : dot === color('var(--done)') ? 'ok' : dot === color('var(--alert)') ? 'alert' : dot,
      mark,
    };
  });
  // Calm: every wired check reads ok or neutral, and one reads ok.
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  expect(await read()).toEqual({ summary: 'All healthy', dot: 'ok', mark: 'none' });
  // Something needs a look: the alert dot and the ▲ beside the colour.
  await send(makeSnapshot(familyA(2)));
  await expect(page.locator('#command-health-summary')).toHaveText('3 need a look');
  expect(await read()).toEqual({ summary: '3 need a look', dot: 'alert', mark: '"▲ "' });
  // Only a neutral fact (Silas, no wakes yet) is wired: quiet, muted.
  const quiet = { ...makeSnapshot(familyA(0)), build: null, verify: null, selfHeal: null, silas: { ...makeSnapshot(familyA(0)).silas!, lastWakeAt: null } };
  await send(quiet as BoardSnapshot);
  await expect(page.locator('#command-health-summary')).toHaveText('No problems reported');
  expect(await read()).toEqual({ summary: 'No problems reported', dot: 'muted', mark: 'none' });
  // Nothing wired: never the healthy green.
  await send({ ...quiet, silas: null } as BoardSnapshot);
  await expect(page.locator('#command-health-summary')).toHaveText('Checks not wired');
  expect(await read()).toEqual({ summary: 'Checks not wired', dot: 'muted', mark: 'none' });
  // A problem on screen, then the socket drops (every reconnect refused):
  // the alert dot and ▲ stay — last-known never hides what needs a look.
  await send(makeSnapshot(familyA(2)));
  await expect(page.locator('#command-health-summary')).toHaveText('3 need a look');
  await dropBoardSocket(page);
  await expect.poll(read).toEqual({ summary: 'last-known · 3 need a look', dot: 'alert', mark: '"▲ "' });
});

test('a dropped board socket on a calm board reads last-known with a muted dot, even after the HTTP catch-up lands', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const send = await harness(page, makeSnapshot(familyA(0)));
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  // Reconnects open a socket that never authenticates (the client waits in
  // `authenticating`), while the HTTP catch-up answers with a visibly newer
  // state: proof the catch-up rendered before the summary is read.
  await page.context().routeWebSocket(/\/board\/ws/, () => { /* never answers */ });
  send.stage(makeSnapshot(slotSpec({ ...familyA(0), wakes: 7, gruWakeAgeMs: 300_000 })));
  for (const socket of sockets) await socket.close();
  await expect(page.locator('#command-health')).toHaveAttribute('data-last-known', 'true');
  await page.clock.runFor(1_000); // the first reconnect: HTTP catch-up, then the hanging socket
  await expect(page.locator('#board-wakes .board-wakes__count')).toHaveText('7');
  await expect(page.locator('#command-health-summary')).toHaveText('last-known · All healthy');
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR SYNCING');
  const dot = await page.evaluate(() => {
    const probe = document.createElement('div');
    probe.style.background = 'var(--park)';
    document.body.append(probe);
    const muted = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return getComputedStyle(document.querySelector('.command-health__dot')!).backgroundColor === muted;
  });
  expect(dot, 'the dot is muted while last-known').toBe(true);
});

test('RADAR follows the board socket only: the chat socket dropping leaves its dot and word alone', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const chats: WebSocketRoute[] = [];
  let chatUp = true;
  await page.context().routeWebSocket((url) => url.pathname === '/ws', (ws) => {
    chats.push(ws);
    if (!chatUp) { void ws.close(); return; }
    ws.onMessage((data) => {
      if (String(data).includes('"type":"auth"')) ws.send(JSON.stringify({ type: 'auth_ok', seq: 0 }));
    });
  });
  const send = await harness(page, makeSnapshot(familyA(1)));
  await send(makeSnapshot(familyA(1)));
  await expect(page.locator('#chat-online')).toHaveAttribute('data-state', 'online');
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR LIVE');
  await expect(page.locator('#conn-dot')).toHaveClass(/conn-dot--open/u);
  // The chat socket drops and keeps failing; the board socket is fine.
  chatUp = false;
  for (const chat of chats) await chat.close();
  await expect(page.locator('#chat-online')).not.toHaveAttribute('data-state', 'online');
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR LIVE');
  await expect(page.locator('#conn-dot')).toHaveClass(/conn-dot--open/u);
  await expect(page.locator('#conn-dot')).toHaveAttribute('title', 'socket: open');
});

test('the RADAR and ROUND pills keep one width through every word, every round state and round 9→10', async ({ page }) => {
  // At 1280px the health pill has a row of its own, so RADAR and ROUND
  // both show on row 1 (#693: where the pill shares row 1 they step aside
  // for it).
  await page.setViewportSize({ width: 1280, height: 900 });
  await harness(page, makeSnapshot(familyA(1)));
  const widths = await page.evaluate(() => {
    const radar = document.getElementById('command-radar')!;
    const label = document.getElementById('command-radar-label')!;
    const radarWidths = ['IDLE', 'LIVE', 'STALE', 'DOWN', 'SYNCING'].map((word) => {
      label.textContent = `RADAR ${word}`;
      return radar.getBoundingClientRect().width;
    });
    const round = document.getElementById('command-round')!;
    const roundLabel = document.getElementById('command-round-label')!;
    const roundWidths = ['NO ROUND', 'ROUND <span class="command-pill__num">9</span> LIVE', 'ROUND <span class="command-pill__num">10</span> LIVE', 'ROUND <span class="command-pill__num">99</span> PENDING'].map((html) => {
      roundLabel.innerHTML = html;
      return round.getBoundingClientRect().width;
    });
    return { radarWidths, roundWidths };
  });
  expect(new Set(widths.radarWidths).size, `RADAR widths ${widths.radarWidths.join(', ')}`).toBe(1);
  expect(new Set(widths.roundWidths).size, `ROUND widths ${widths.roundWidths.join(', ')}`).toBe(1);
  // On any font the widest reading sits inside its slot with room to spare
  // (the slot, not the text, sets the width).
  const slack = await page.evaluate(() => {
    const room = (box: HTMLElement): number => {
      const range = document.createRange();
      range.selectNodeContents(box);
      return box.getBoundingClientRect().width - range.getBoundingClientRect().width;
    };
    const label = document.getElementById('command-radar-label')!;
    label.textContent = 'RADAR SYNCING';
    const roundLabel = document.getElementById('command-round-label')!;
    roundLabel.innerHTML = 'ROUND <span class="command-pill__num">99</span> PENDING';
    const widest = room(roundLabel);
    return { radar: room(label), round: widest, num: room(roundLabel.querySelector<HTMLElement>('.command-pill__num')!) };
  });
  expect(slack.radar, 'RADAR SYNCING inside its slot').toBeGreaterThanOrEqual(0.5);
  expect(slack.round, 'ROUND 99 PENDING inside its slot').toBeGreaterThanOrEqual(0.5);
  expect(slack.num, 'a two-digit round inside its slot').toBeGreaterThanOrEqual(0.5);
});

/** The bar's rows as drawn, and no tagline (#693). */
async function expectRows(page: Page, label: string, rows: ReadonlyArray<readonly string[]>): Promise<number> {
  const bar = await barFootprint(page);
  expect(bar.tagline, `${label}: no tagline`).toBe(false);
  expect(bar.rows, `${label}: the bar's rows`).toEqual(rows);
  return bar.height;
}

/**
 * BUILD's bar at one width, held to what holds wherever the fonts put the
 * fit points (#693; CI draws with other fonts than a Mac): the brand, the
 * tabs (from 720px) and the buttons keep row 1; ROUND never shows without
 * RADAR, since it steps aside first; the health pill is on row 1, which is
 * then the only row and at most 68px tall, or on a row of its own right
 * under it; nothing of the pill is cut off; nothing spills sideways; the
 * tabs keep the top of the bar. Returns whether the pill shares row 1.
 */
async function expectBuildBar(page: Page, width: number): Promise<boolean> {
  const label = `${width}px`;
  const bar = await barFootprint(page);
  expect(bar.tagline, `${label}: no tagline`).toBe(false);
  const [first = [], ...rest] = bar.rows;
  expect(first.slice(0, 2), `${label}: row 1 starts with the brand`).toEqual(width >= 720 ? ['brand', 'tabs'] : ['brand', 'buttons']);
  expect(first.at(-1), `${label}: the buttons end row 1`).toBe('buttons');
  const all = bar.rows.flat();
  if (all.includes('round')) expect(all, `${label}: ROUND steps aside before RADAR`).toContain('radar');
  const shared = first.includes('health');
  if (shared) {
    expect(bar.rows.length, `${label}: the pill on row 1 makes it the only row`).toBe(1);
    expect(bar.height, `${label}: one row`).toBeLessThanOrEqual(68);
  } else if (width >= 720) {
    expect(rest.at(-1), `${label}: the pill's own row is the last`).toEqual(['health']);
  }
  expect(await pillCutOff(page), `${label}: the pill reads in full`).toEqual([]);
  const place = await page.evaluate(() => ({
    tabsTop: document.querySelector('#command-bar > .room-tabs')!.getBoundingClientRect().top,
    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
  }));
  expect(place.overflow, `${label}: nothing spills sideways`).toBe(false);
  if (width >= 720) expect(place.tabsTop, `${label}: the tabs keep the top of the bar`).toBe(8);
  return shared;
}

/** Walks BUILD's bar from wide to narrow: once the pill leaves row 1 it
 * does not come back at a narrower width. Returns the widths it shared. */
async function walkBuildBar(page: Page, widths: readonly number[]): Promise<readonly number[]> {
  const sharedAt: number[] = [];
  let left = false;
  for (const width of [...widths].sort((a, b) => b - a)) {
    await resizeBar(page, width, 900);
    await settleTransitions(page);
    const shared = await expectBuildBar(page, width);
    if (left) expect(shared, `${width}px: the pill stays off row 1 below where it left`).toBe(false);
    if (shared) sharedAt.push(width);
    else left = true;
  }
  return sharedAt;
}

const DESKTOP_WIDTHS = [1920, 1800, 1720, 1600, 1512, 1440, 1400, 1375, 1366, 1340, 1280, 1200, 1100, 1024, 1023, 1000, 880, 879, 800, 720, 719, 641];

test('BUILD\'s bar is one row on a desktop wherever the health pill reads in full on it: ROUND steps aside first, then RADAR, the pill takes two lines before it takes a row of its own, never cuts a check off, and the tabs take a row below 720px; buttons at the edge before the first snapshot (#693)', async ({ page }) => {
  // Before pairing the health pill is hidden: the buttons still sit at the
  // bar's right edge.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await expect(page.locator('#command-health')).toBeHidden();
  const edge = await page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const pad = parseFloat(getComputedStyle(bar).paddingRight);
    return bar.getBoundingClientRect().right - pad - document.getElementById('settings-toggle')!.getBoundingClientRect().right;
  });
  expect(Math.abs(edge)).toBeLessThanOrEqual(1);
  expect(await expectRows(page, '1440px before the first snapshot', [['brand', 'tabs', 'radar', 'round', 'buttons']])).toBeLessThanOrEqual(64);
  // Three checks need a look, each with its flag, and the Jev and wake
  // chips: the pill's one line is wider than any laptop's row 1.
  const send = await harness(page, makeSnapshot(familyA(9)));
  const sharedAt = await walkBuildBar(page, DESKTOP_WIDTHS);
  // On a wide screen the pill shares row 1 (on one line or two, as the
  // fonts allow, and RADAR and ROUND take what it leaves); on a small
  // laptop and below it takes a row of its own, and the tabs take theirs
  // below 720px.
  expect(sharedAt, 'the pill shares row 1 at 1920px, not at 1280px').toContain(1920);
  expect(sharedAt.filter((width) => width <= 1280)).toEqual([]);
  for (const [width, rows] of [
    [1024, [['brand', 'tabs', 'radar', 'round', 'buttons'], ['health']]],
    [879, [['brand', 'tabs', 'buttons'], ['health']]],
    [719, [['brand', 'buttons'], ['tabs'], ['health']]],
  ] as const) {
    await resizeBar(page, width, 900);
    await settleTransitions(page);
    if (width === 1024) {
      // RADAR fits beside the brand, the tabs and the buttons here wherever
      // the fonts put it; ROUND only where they are narrow.
      const rowOne = (await barFootprint(page)).rows[0] ?? [];
      expect(rowOne.filter((piece) => piece !== 'round'), '1024px').toEqual(['brand', 'tabs', 'radar', 'buttons']);
    } else {
      await expectRows(page, `${width}px`, rows);
    }
  }
  // A busier wake chip (1284 wakes, the last 3h ago, 37 deferred) widens
  // the pill: the same holds, the pill reads in full wherever it sits.
  await send(makeSnapshot({ ...familyA(9), wakes: 1284, gruWakeAgeMs: 3 * 3_600_000, deferredCount: 37 }));
  await expect(page.locator('.board-wakes__deferred')).toHaveText('37');
  await walkBuildBar(page, [1920, 1760, 1720, 1600, 1440, 1366, 1280, 1024, 880, 720]);
  // A small tablet in every round state: the brand, the tabs and the
  // buttons keep row 1 and the health pill has its own.
  const roundsAs = (status: 'pending' | null): BoardSnapshot => {
    const value = makeSnapshot(familyA(9));
    return {
      ...value,
      repos: value.repos.map((repo) => ({
        ...repo,
        jobs: repo.jobs.map((job) => ({ ...job, rounds: status === null ? [] : job.rounds.map((round) => ({ ...round, status })) })),
      })),
    };
  };
  for (const [state, snapshot] of [['live', makeSnapshot(familyA(9))], ['pending', roundsAs('pending')], ['none', roundsAs(null)]] as const) {
    await send(snapshot);
    await expect(page.locator('#command-round-label')).toHaveText(state === 'none' ? 'NO ROUND' : state === 'live' ? /LIVE$/u : /PENDING$/u);
    for (const width of [720, 744, 768, 800, 879]) {
      await resizeBar(page, width, 900);
      await settleTransitions(page);
      await expectRows(page, `${width}px, round ${state}`, [['brand', 'tabs', 'buttons'], ['health']]);
    }
    for (const width of [880, 1000, 1023]) {
      await resizeBar(page, width, 900);
      await settleTransitions(page);
      expect(await expectBuildBar(page, width), `${width}px, round ${state}`).toBe(false);
    }
  }
});

test('BUILD\'s bar at 1440px with the mock\'s board (two checks need a look) is one row and reads every check in full, on two lines (#693)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await expect(page.locator('#command-health-summary')).toHaveText('2 need a look');
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR LIVE');
  await settleTransitions(page);
  // RADAR and ROUND step aside for the pill: there is no room left for them.
  await expectRows(page, '1440px', [['brand', 'tabs', 'health', 'buttons']]);
  await expect(page.locator('#command-bar')).toHaveAttribute('data-health-lines', '2');
  expect(await pillCutOff(page)).toEqual([]);
  // Two lines in a pill no taller than the row: the bar is 4px taller than
  // the tabs alone make it.
  expect((await barFootprint(page)).height).toBeLessThanOrEqual(68);
  await expect(page.locator('#command-health-parts')).toHaveText(/^deploy 3 behind/u);
});

test('a healthy pill keeps BUILD\'s bar one row wherever its short line fits beside the brand, the tabs and the buttons (#693)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await harness(page, makeSnapshot(familyA(0)));
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  const sharedAt = await walkBuildBar(page, DESKTOP_WIDTHS);
  // One line: the calm readings fold behind "details".
  await expect(page.locator('#command-bar')).toHaveAttribute('data-health-lines', '1');
  expect(sharedAt, 'one row from a 1366px laptop up').toEqual(expect.arrayContaining([1920, 1720, 1512, 1440, 1366]));
  expect(sharedAt.filter((width) => width < 1100)).toEqual([]);
  await resizeBar(page, 1440, 900);
  await settleTransitions(page);
  const rowOne = (await barFootprint(page)).rows[0] ?? [];
  // The room the short pill leaves goes to RADAR (and to ROUND where it
  // fits too).
  expect(rowOne.filter((piece) => piece !== 'round')).toEqual(['brand', 'tabs', 'radar', 'health', 'buttons']);
});

test('a lost board shows RADAR at every width, even at the cost of a row: the health pill gives way to it (#693)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await harness(page, makeSnapshot(familyA(9)));
  await dropBoardSocket(page);
  await expect(page.locator('#command-radar')).toHaveClass(/command-pill--(warn|alert)/u);
  await expect(page.locator('#command-health-summary')).toHaveText(/^last-known · /u);
  for (const width of [...DESKTOP_WIDTHS, 640, 561, 430, 390, 360]) {
    await resizeBar(page, width, 900);
    await settleTransitions(page);
    const bar = await barFootprint(page);
    expect(bar.rows.flat(), `${width}px: RADAR shows`).toContain('radar');
    expect(bar.rows.flat(), `${width}px: ROUND steps aside`).not.toContain('round');
    if (width >= 880) {
      expect(bar.rows[0]?.slice(0, 3), `${width}px: RADAR on row 1 after the tabs`).toEqual(['brand', 'tabs', 'radar']);
    } else {
      // Below 880px RADAR takes a row of its own, under the tabs.
      expect(bar.rows.slice(-2), `${width}px: RADAR's own row over the pill's`).toEqual([['radar'], ['health']]);
    }
    if (width >= 641) await expectBuildBar(page, width);
  }
  // At 1920px the pill still fits beside a lost RADAR; at 1280px it gives
  // way to it.
  await resizeBar(page, 1920, 900);
  await settleTransitions(page);
  await expectRows(page, '1920px lost', [['brand', 'tabs', 'radar', 'health', 'buttons']]);
  await resizeBar(page, 1280, 900);
  await settleTransitions(page);
  await expectRows(page, '1280px lost', [['brand', 'tabs', 'radar', 'buttons'], ['health']]);
});

/** BUILD's bar shape as decided: `row/lines/ticker` (#714). */
async function barShape(page: Page): Promise<string> {
  return page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    return `${bar.dataset.healthRow ?? '-'}/${bar.dataset.healthLines ?? '-'}/${bar.dataset.ticker ?? '-'}`;
  });
}

/** Every width between the widest and the narrowest given where BUILD's
 * bar changes shape, found by halving: the narrowest width of the wider
 * shape. Wherever the fonts put them (#714). */
async function shapeBreaks(page: Page, widths: readonly number[]): Promise<readonly number[]> {
  const shapeAt = async (width: number): Promise<string> => {
    await resizeBar(page, width, 900);
    return barShape(page);
  };
  const breaks: number[] = [];
  const between = async (wide: number, wideShape: string, narrow: number, narrowShape: string): Promise<void> => {
    if (wideShape === narrowShape) return;
    if (wide - narrow === 1) {
      breaks.push(wide);
      return;
    }
    const middle = Math.floor((wide + narrow) / 2);
    const middleShape = await shapeAt(middle);
    await between(wide, wideShape, middle, middleShape);
    await between(middle, middleShape, narrow, narrowShape);
  };
  const sorted = [...widths].sort((a, b) => b - a);
  const shapes: string[] = [];
  for (const width of sorted) shapes.push(await shapeAt(width));
  for (let at = 1; at < sorted.length; at += 1) await between(sorted[at - 1]!, shapes[at - 1]!, sorted[at]!, shapes[at]!);
  return breaks;
}

/** The bar's shape and height, and where the board under it starts. */
async function barAndBoard(page: Page): Promise<{ readonly shape: string; readonly bar: number; readonly board: number }> {
  return {
    shape: await barShape(page),
    ...(await page.evaluate(() => ({
      bar: document.getElementById('command-bar')!.getBoundingClientRect().height,
      board: document.getElementById('board-kpis')!.getBoundingClientRect().top,
    }))),
  };
}

test('a count that gains a digit never moves BUILD\'s board: 9 becoming 10 leaves the bar\'s shape and height alone just around every width where it changes shape (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const send = await harness(page, makeSnapshot(familyA(9)));
  await expect(page.locator('.board-wakes__count')).toHaveText('9');
  const breaks = await shapeBreaks(page, [1920, 1800, 1720, 1600, 1512, 1440, 1366, 1280, 1200, 1100, 1024, 880, 720]);
  // At least: RADAR joins the pill on row 1, the pill takes two lines,
  // then a row of its own; and RADAR steps aside below 880px.
  expect(breaks.length, `the bar changes shape at ${breaks.join(', ')}px`).toBeGreaterThanOrEqual(4);
  for (const width of breaks.flatMap((at) => [at, at - 1])) {
    // The shape a resize gives the board with nine of everything.
    await send(makeSnapshot(familyA(9)));
    await expect(page.locator('.board-wakes__count')).toHaveText('9');
    await resizeBar(page, width, 900);
    await settleTransitions(page);
    const before = await barAndBoard(page);
    await send(makeSnapshot(familyA(10)));
    await expect(page.locator('.board-wakes__count')).toHaveText('10');
    await expect(page.locator('.command-health__part[data-check="deploy"]')).toContainText('deploy 10 behind');
    await settleTransitions(page);
    expect(await barAndBoard(page), `${width}px: 9 → 10`).toEqual(before);
    expect(await pillCutOff(page), `${width}px: the pill reads in full with 10`).toEqual([]);
  }
});

/** The update presses that reach the service: the service has no update
 * record yet, and refuses each press with `reason` (so nothing follows). */
async function countUpdates(page: Page, reason: string): Promise<() => number> {
  let presses = 0;
  await page.route(/\/api\/roll$/u, async (route) => {
    if (route.request().method() === 'POST') {
      presses += 1;
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'update_refused', detail: reason }) });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ roll: null }) });
  });
  return () => presses;
}

test('a double-click on "details" never presses Update Now: a pointer press on it counts once it has held still for 600ms (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1650, height: 900 });
  const updates = await countUpdates(page, 'refused in this test');
  await harness(page, makeSnapshot(familyA(9)));
  const update = page.locator('.command-health__update');
  const details = page.locator('.command-health__more');
  await expect(update).toBeVisible();
  await expect(details).toHaveText('details');
  await settleTransitions(page);
  // Both have held still since the board drew them.
  await page.waitForTimeout(700);
  await details.dblclick();
  await page.waitForTimeout(300);
  expect(updates(), 'the double-click pressed details alone').toBe(0);
  await expect(page.locator('.command-health__update-status'), 'and said nothing').toHaveCount(0);
  // A second later the button has held still: a press counts.
  await page.waitForTimeout(1_000);
  await update.click();
  await expect.poll(updates).toBe(1);
  await expect(page.locator('.command-health__update-status')).toHaveText('update failed: refused in this test');
});

/** Clicks "details" where it is, then the same point twice more, after
 * each of `waits` (700ms by default): the press guard's 600ms has passed
 * each time, so only the fit keeps Update Now from under the press. The
 * pointer rests where it clicked in between (#714). */
async function clickDetailsThrice(page: Page, waits: readonly [number, number] = [700, 700]): Promise<void> {
  const toggle = page.locator('.command-health__more');
  const box = (await toggle.boundingBox())!;
  const before = await toggle.getAttribute('aria-expanded');
  for (let press = 0; press < 3; press += 1) {
    if (press > 0) await page.waitForTimeout(waits[press - 1]!);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    if (press === 0) await expect(toggle, 'the first press opened or closed details').not.toHaveAttribute('aria-expanded', before ?? '');
  }
  await page.waitForTimeout(300);
}

for (const width of [1650, 1878]) {
  for (const start of ['closed', 'open'] as const) {
    test(`a calm second click on "details" never presses Update Now at ${width}px, details ${start} on a fresh load (#714, the review's widths)`, async ({ page }) => {
      await page.addInitScript((value) => localStorage.setItem('gru-command.health-details', value), start);
      await page.setViewportSize({ width, height: 900 });
      const updates = await countUpdates(page, 'refused in this test');
      await harness(page, makeSnapshot(familyA(9)));
      await expect(page.locator('.command-health__more')).toHaveText(start === 'open' ? 'hide details' : 'details');
      await expect(page.locator('.command-health__update')).toBeVisible();
      await settleTransitions(page);
      await clickDetailsThrice(page);
      expect(updates(), `${width}px from details ${start}`).toBe(0);
    });
  }
}

test('a calm second click on "details" never presses Update Now just around every width where the bar changes shape, from details closed and from details open, nor a third after the ten-second wait (#714)', async ({ page }) => {
  test.setTimeout(420_000);
  await page.setViewportSize({ width: 1920, height: 900 });
  const updates = await countUpdates(page, 'refused in this test');
  await harness(page, makeSnapshot(familyA(9)));
  const toggle = page.locator('.command-health__more');
  // Opened or closed by a keyboard-like press, which moves nothing under
  // a pointer.
  const setDetails = async (state: 'closed' | 'open'): Promise<void> => {
    if ((await toggle.getAttribute('aria-expanded')) !== String(state === 'open')) await toggle.evaluate((button) => (button as HTMLButtonElement).click());
    await expect(toggle).toHaveAttribute('aria-expanded', String(state === 'open'));
  };
  const widths = [1920, 1800, 1720, 1600, 1512, 1440, 1366, 1280, 1200, 1100, 1024, 880, 720];
  for (const start of ['closed', 'open'] as const) {
    await setDetails(start);
    const breaks = await shapeBreaks(page, widths);
    for (const width of breaks.flatMap((at) => [at, at - 1])) {
      await setDetails(start);
      // The shape a fresh load would take at this width.
      await resizeBar(page, width + 40, 900);
      await resizeBar(page, width, 900);
      await settleTransitions(page);
      await clickDetailsThrice(page);
      expect(updates(), `${width}px from details ${start}`).toBe(0);
    }
    // The third calm click after the ten-second wait for a smaller shape,
    // the pointer resting where it clicked: the bar never goes back to a
    // smaller shape by itself under it.
    for (const width of [1650, 1878]) {
      await setDetails(start);
      await resizeBar(page, width + 40, 900);
      await resizeBar(page, width, 900);
      await settleTransitions(page);
      await clickDetailsThrice(page, [700, 11_000]);
      expect(updates(), `${width}px from details ${start}, the third click after 11s`).toBe(0);
    }
  }
});

test('a tick that changes only digits inside their slots costs no fit: ten seconds of the wake age clone the health pill not once (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await harness(page, makeSnapshot({ ...familyA(9), gruWakeAgeMs: 5_000 }));
  const wakes = page.locator('#board-wakes');
  await expect(wakes).toContainText(/\b5s ago/u);
  await settleTransitions(page);
  await page.evaluate(() => {
    const count = window as unknown as { pillCopies: number };
    count.pillCopies = 0;
    const clone = Node.prototype.cloneNode;
    Node.prototype.cloneNode = function (this: Node, deep?: boolean): Node {
      if (this instanceof HTMLElement && this.id === 'command-health') count.pillCopies += 1;
      return clone.call(this, deep);
    };
  });
  for (let second = 1; second <= 10; second += 1) {
    await page.clock.setFixedTime(new Date(FROZEN_NOW + second * 1_000));
    await expect(wakes).toContainText(new RegExp(`\\b${String(5 + second)}s ago`, 'u'));
  }
  expect(await page.evaluate(() => (window as unknown as { pillCopies: number }).pillCopies), 'fits over ten ticks').toBe(0);
});

test('Update Now ignores a pointer press right after it moved, and Enter on it presses at once (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1650, height: 900 });
  const updates = await countUpdates(page, 'refused in this test');
  await harness(page, makeSnapshot(familyA(9)));
  const update = page.locator('.command-health__update');
  await expect(update).toBeVisible();
  await settleTransitions(page);
  await page.waitForTimeout(700);
  const before = (await update.boundingBox())!;
  // Something before it grows: the button moves. ("details" itself no
  // longer moves it: the toggle keeps one width, open or closed.)
  await update.evaluate((button) => {
    button.style.marginLeft = '24px';
  });
  expect((await update.boundingBox())!.x, 'Update Now moved').not.toBe(before.x);
  await update.click();
  await page.waitForTimeout(300);
  expect(updates(), 'a pointer press on the button that just moved').toBe(0);
  await expect(page.locator('.command-health__update-status')).toHaveCount(0);
  await expect(update).toBeEnabled();
  await update.focus();
  await page.keyboard.press('Enter');
  await expect.poll(updates, { message: 'Enter counts at once' }).toBe(1);
});

test('on a phone a long update-failure reason wraps inside the health pill and Update Now stays in view (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const reason = 'the deploy clone has uncommitted changes in package-lock.json, web/package.json and docs/CONFIG.md; commit or stash them there, then press Update Now again';
  const updates = await countUpdates(page, reason);
  await harness(page, makeSnapshot(familyA(9)));
  const update = page.locator('.command-health__update');
  await expect(update).toBeVisible();
  await update.focus();
  await page.keyboard.press('Enter');
  await expect.poll(updates).toBe(1);
  await expect(page.locator('.command-health__update-status')).toHaveText(`update failed: ${reason}`);
  await expect(update).toBeVisible();
  await settleTransitions(page);
  const fit = await page.evaluate(() => {
    const box = (selector: string): DOMRect => document.querySelector(selector)!.getBoundingClientRect();
    const pill = box('#command-health');
    const button = box('.command-health__update');
    const status = box('.command-health__update-status');
    return {
      buttonInPill: button.left >= pill.left && button.right <= pill.right,
      buttonInView: button.left >= 0 && button.right <= document.documentElement.clientWidth,
      statusInPill: status.left >= pill.left && status.right <= pill.right,
      statusWraps: status.height > 30,
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  expect(fit).toEqual({ buttonInPill: true, buttonInView: true, statusInPill: true, statusWraps: true, sideways: false });
});

/** The board with Silas's reading at an age: reconciled that long ago, or
 * (`failed`) its last pass failed that long ago. */
function silasAged(ageMs: number, failed: boolean): BoardSnapshot {
  const value = makeSnapshot(familyA(9));
  const silas = value.silas!;
  return {
    ...value,
    silas: failed
      ? { ...silas, lastReconcileFailedAt: iso(ageMs), reconcileFailedNewer: true }
      : { ...silas, lastReconcileAt: iso(ageMs) },
  };
}

test('an age that gains a digit never moves BUILD\'s board: "reconciled 9s ago" and "10s ago" with details open, "pass failed" with them closed, at 1515px and just around every width where the bar changes shape (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  const send = await harness(page, silasAged(9_000, false));
  const silas = page.locator('.command-health__part[data-check="silas"]');
  const details = page.locator('.command-health__more');
  const widths = [1920, 1800, 1720, 1600, 1512, 1440, 1366, 1280, 1200, 1100, 1024, 880, 720];
  for (const failed of [false, true]) {
    const text = (seconds: number): string => (failed ? `pass failed ${seconds}s ago` : `reconciled ${seconds}s ago`);
    await send(silasAged(9_000, failed));
    await expect(silas).toContainText(text(9));
    // The calm reading shows with details open. A failed pass needs a look
    // and shows with them closed: here every reading needs one, so there is
    // no "details" to close.
    if ((await details.isVisible()) && (await details.textContent()) !== (failed ? 'details' : 'hide details')) await details.click();
    await expect(silas).toBeVisible();
    const breaks = await shapeBreaks(page, widths);
    for (const width of [1515, ...breaks.flatMap((at) => [at, at - 1])]) {
      await send(silasAged(9_000, failed));
      await expect(silas).toContainText(text(9));
      await resizeBar(page, width, 900);
      await settleTransitions(page);
      const before = await barAndBoard(page);
      for (const seconds of [10, 9, 10]) {
        await send(silasAged(seconds * 1_000, failed));
        await expect(silas).toContainText(text(seconds));
        await settleTransitions(page);
        expect(await barAndBoard(page), `${width}px, ${text(seconds)}`).toEqual(before);
      }
    }
  }
});

test('opening and closing "details" with no resize keeps BUILD\'s bar whole, and the pill\'s left edge where it is wherever two lines fit beside RADAR and ROUND (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await harness(page, makeSnapshot(familyA(9)));
  const details = page.locator('.command-health__more');
  for (const width of [1920, 1800, 1650, 1512, 1440, 1366, 1280, 1100, 1024, 880, 720]) {
    await resizeBar(page, width, 900);
    await settleTransitions(page);
    if ((await details.textContent()) !== 'details') await details.click();
    await expect(details).toHaveText('details');
    await settleTransitions(page);
    const closed = await page.evaluate(() => ({
      left: document.getElementById('command-health')!.getBoundingClientRect().left,
      row: document.getElementById('command-bar')!.dataset.healthRow,
      ticker: document.getElementById('command-bar')!.dataset.ticker,
    }));
    await details.click();
    await expect(details).toHaveText('hide details');
    await settleTransitions(page);
    await expectBuildBar(page, width);
    const open = await page.evaluate(() => ({
      left: document.getElementById('command-health')!.getBoundingClientRect().left,
      row: document.getElementById('command-bar')!.dataset.healthRow,
      ticker: document.getElementById('command-bar')!.dataset.ticker,
    }));
    // Where the pill stays on row 1 beside the same RADAR and ROUND, its
    // left edge has not moved.
    if (open.row === 'shared' && open.row === closed.row && open.ticker === closed.ticker) expect(open.left, `${width}px: the pill's left edge`).toBe(closed.left);
    await details.click();
    await expect(details).toHaveText('details');
    await settleTransitions(page);
    await expectBuildBar(page, width);
  }
});

test('the free room on BUILD\'s row 1 sits before the buttons: the pill is as wide as what it shows, right after RADAR and ROUND (#714)', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 });
  await harness(page, makeSnapshot(familyA(0)));
  await expect(page.locator('#command-health-summary')).toHaveText('All healthy');
  await settleTransitions(page);
  const room = await page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const pill = document.getElementById('command-health')!;
    const style = getComputedStyle(pill);
    const box = pill.getBoundingClientRect();
    const drawn = [...pill.children].map((child) => child.getBoundingClientRect()).filter((child) => child.width > 0);
    const before = [...bar.querySelectorAll('#command-round, #command-radar, .room-tabs')].map((piece) => piece.getBoundingClientRect()).filter((piece) => piece.width > 0);
    const sound = document.getElementById('sound-toggle')!.getBoundingClientRect();
    const gap = parseFloat(getComputedStyle(bar).columnGap);
    return {
      lines: bar.dataset.healthLines,
      afterTicker: Math.abs(box.left - (Math.max(...before.map((piece) => piece.right)) + gap)) <= 1,
      contentSized: box.right - Math.max(...drawn.map((child) => child.right)) - parseFloat(style.paddingRight) - parseFloat(style.borderRightWidth) <= 1,
      freeRoom: sound.left - box.right - gap,
    };
  });
  expect(room).toMatchObject({ lines: '1', afterTicker: true, contentSized: true });
  expect(room.freeRoom, 'the free room before the buttons').toBeGreaterThan(40);
});

test('in forced colours the current tab is still marked: the system\'s selected colours (#714)', async ({ page }) => {
  await page.emulateMedia({ forcedColors: 'active' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  const look = (room: string): Promise<{ background: string; color: string }> =>
    page.locator(`.room-tabs__tab[data-room="${room}"]`).evaluate((tab) => ({ background: getComputedStyle(tab).backgroundColor, color: getComputedStyle(tab).color }));
  const current = await look('build');
  const other = await look('plan');
  expect(current.background, 'the current tab is filled apart').not.toBe(other.background);
  expect(current.color, 'and its text apart').not.toBe(other.color);
  // Its focus ring is the system's too, not the page's ink.
  await page.locator('.room-tabs__tab[data-room="plan"]').focus();
  await page.keyboard.press('Tab');
  const ring = await page.locator('.room-tabs__tab[data-room="build"]').evaluate((tab) => {
    const probe = document.createElement('span');
    probe.style.cssText = 'forced-color-adjust: none; color: Highlight';
    document.body.append(probe);
    const highlight = getComputedStyle(probe).color;
    probe.remove();
    return { focused: tab.matches(':focus-visible'), outline: getComputedStyle(tab).outlineColor, highlight };
  });
  expect(ring.focused, 'the current tab has the keyboard focus').toBe(true);
  expect(ring.outline, 'its ring is Highlight').toBe(ring.highlight);
});

test('the brand is the logo and the title, centred on the logo, and the PLAN and BUILD tabs stand outside it, right after it (#693)', async ({ page }) => {
  await harness(page, makeSnapshot(familyA(9)));
  for (const width of [800, 1000, 1512, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await settleTransitions(page);
    const brand = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const logo = box('.command-bar__logo');
      const title = box('.command-bar__title');
      const shell = box('.command-bar__brand');
      const tabs = box('#command-bar > .room-tabs');
      return {
        heights: { logo: logo.height, brand: shell.height },
        centred: Math.abs((title.top + title.height / 2) - (logo.top + logo.height / 2)) <= 1,
        tabsInside: document.querySelector('.command-bar__brand .room-tabs, .command-bar__brand a') !== null,
        tabsAfter: tabs.left - shell.right,
      };
    });
    expect(brand, `${width}px`).toEqual({
      heights: { logo: 38, brand: 38 },
      centred: true,
      tabsInside: false,
      tabsAfter: width >= 1100 ? 12 : 8,
    });
  }
});

test('the crew rail sets each sub-minion indented under the minion that created it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const base = makeSnapshot(familyA(1));
  // Server order puts the sub-minion first; the rail moves it under its creator.
  const crew = {
    ...base,
    agents: [
      { ...agent('sub-worker', 'streaming'), parentage: 'child', parentAgentId: 'lead-minion' },
      { ...agent('lead-minion', 'streaming'), parentage: 'top-level' },
      { ...agent('other-minion', 'idle'), parentage: 'top-level' },
    ],
  } as unknown as BoardSnapshot;
  const send = await harness(page, base);
  await send(crew);
  const rows = page.locator('#board-agents .board-agent');
  await expect(rows).toHaveCount(3);
  const layout = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#board-agents .board-agent')].map((row) => ({
    id: row.dataset.agentId,
    left: row.getBoundingClientRect().left,
    right: row.getBoundingClientRect().right,
  })));
  expect(layout.map((row) => row.id)).toEqual(['lead-minion', 'sub-worker', 'other-minion']);
  const [lead, sub, other] = layout;
  expect(sub!.left - lead!.left, 'one indent step').toBeCloseTo(16, 0);
  expect(other!.left).toBeCloseTo(lead!.left, 0);
  // The indented row still ends at the rail's edge (never overflows it).
  expect(sub!.right).toBeCloseTo(lead!.right, 0);
});

test('on a phone a normal boot never flashes RADAR: syncing is not an outage', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  // Record every value the lost flag takes from the first paint on: a
  // flash would set it, however briefly.
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { __lostSeen: string[] }).__lostSeen = seen;
    const watch = (): void => {
      const ticker = document.getElementById('command-ticker');
      if (ticker === null) return;
      seen.push(ticker.dataset.boardLost ?? '');
      new MutationObserver(() => seen.push(ticker.dataset.boardLost ?? '')).observe(ticker, { attributes: true, attributeFilter: ['data-board-lost'] });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', watch, { once: true });
    else watch();
  });
  const initial = makeSnapshot(familyA(1));
  await page.route(/\/api\/board/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(initial) }));
  // The board socket opens but never authenticates: RADAR reads SYNCING.
  await page.context().routeWebSocket(/\/board\/ws/, () => { /* never answers */ });
  await pair(page);
  await expect(page.locator('#command-health')).toBeVisible();
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR SYNCING');
  await expect(page.locator('#command-ticker')).toBeHidden();
  const seen = await page.evaluate(() => (window as unknown as { __lostSeen: string[] }).__lostSeen);
  expect(seen.length, 'the observer watched the boot').toBeGreaterThan(0);
  expect(seen, 'the lost flag never turned on during the boot').not.toContain('true');
});

test('on a phone a re-pair starts RADAR fresh: the replaced board client stopping is no outage', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  const chats: WebSocketRoute[] = [];
  let refuse = false;
  await page.context().routeWebSocket((url) => url.pathname === '/ws', (ws) => {
    chats.push(ws);
    ws.onMessage((data) => {
      if (!String(data).includes('"type":"auth"')) return;
      if (refuse) {
        ws.send(JSON.stringify({ type: 'error', message: 'token revoked', fatal: true }));
        void ws.close();
      } else {
        ws.send(JSON.stringify({ type: 'auth_ok', seq: 0 }));
      }
    });
  });
  await harness(page, makeSnapshot(familyA(1)));
  await expect(page.locator('#command-ticker')).toBeHidden();
  // The chat's next authentication is refused fatally: the pairing card.
  refuse = true;
  for (const chat of chats) await chat.close();
  await expect(page.locator('#pairing-view')).toBeVisible();
  // Pair again: the old board client stops (reporting offline) and a new one
  // connects; its socket authenticates but has no frame yet.
  refuse = false;
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
  await expect(page.locator('#command-radar-label')).toHaveText('RADAR SYNCING');
  await expect(page.locator('#command-ticker')).toHaveAttribute('data-board-lost', 'false');
  await expect(page.locator('#command-ticker')).toBeHidden();
});

/** Visual evidence: real captures of the synthetic fixture at all four
 * viewports in both themes, for operator/vision inspection. Artifacts land
 * in the ignored web/e2e-artifacts/ directory. */
test('visual captures for inspection — 1440/1200/768/360 in both themes', async ({ page }) => {
  await harness(page, makeSnapshot({ ...familyA(9), pending: 2, vector: RAIDS_ON, children: { active: 2, queued: 1, finished: 4, lifetimeCreations: 7 } }));
  await waitForCount(page, 'prs.open', 9);
  for (const [width, height] of VIEWPORTS) {
    await page.setViewportSize({ width, height });
    await settleTransitions(page); // a resize re-renders; never capture a blend
    await page.screenshot({ path: `e2e-artifacts/cockpit-${width}-light.png`, fullPage: false });
  }
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  for (const [width, height] of VIEWPORTS) {
    await page.setViewportSize({ width, height });
    await settleTransitions(page); // the theme flip transitions body color/background
    await page.screenshot({ path: `e2e-artifacts/cockpit-${width}-dark.png`, fullPage: false });
  }
});

/** A1: the reserved numeric utility is scoped to the cockpit surfaces and
 * the For-you band. An unrelated surface must keep the app default — on an
 * unscoped global rule this probe would reserve a slot and become
 * inline-block, so this test fails on such a rule. */
test('A1: the reserved numeric slot is scoped — an unrelated surface keeps the app default', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await harness(page, makeSnapshot(familyA(4)));
  const styles = await page.evaluate(() => {
    const read = (el: Element): { minWidth: string; display: string } => {
      const s = getComputedStyle(el);
      return { minWidth: s.minWidth, display: s.display };
    };
    const factNum = document.querySelector('#board-kpis .cockpit-fact__num');
    const wakeNum = document.querySelector('#command-health .board-wakes__count');
    const ownerNum = document.querySelector('#board-owner .board-band__count-num');
    if (!factNum || !wakeNum || !ownerNum) throw new Error('missing cockpit or owner numeric slot');
    // The probe goes on the app frame (body, a plain block container) — an
    // unrelated surface that is neither the cockpit nor the owner band.
    const probe = document.createElement('span');
    probe.className = 'num';
    probe.textContent = '7';
    document.body.append(probe);
    const probeStyle = read(probe);
    probe.remove();
    return { fact: read(factNum), wake: read(wakeNum), owner: read(ownerNum), probe: probeStyle };
  });
  // The approved surfaces DO reserve the numeric slot (a flex item computes
  // its display as block; the reserved floor is the contract).
  for (const slot of [styles.fact, styles.wake, styles.owner]) {
    expect(['inline-block', 'block']).toContain(slot.display);
    expect(parseFloat(slot.minWidth)).toBeGreaterThan(0);
  }
  // The unrelated surface keeps its natural inline display AND its default
  // min-width (Chromium resolves the unset value to 0px).
  expect(styles.probe.display).toBe('inline');
  expect(parseFloat(styles.probe.minWidth) || 0).toBe(0);
});

/**
 * Compact owner-first board sections (owner approval j-1064): the six
 * sections in the exact approved order and the bounded previews that
 * keep the operator's first screen to decisions, executing work and
 * upcoming approved work.
 *
 *   For you → In flight → Pipeline → For Gru → Settled → Cold
 *
 * Pure derivations so the order, the uncapped counts, the 5/5/3 preview
 * windows and the display labels are unit-testable without a DOM. The
 * underlying band CLASSIFICATION never changes here (board-bands.ts owns
 * it); this module only orders and windows what the bands produced, and
 * adds the pipeline block's server-evaluated rows.
 */

import {
  bandedJob,
  bucketJobs,
  jobRecency,
  mailboxJobs,
  liveWorkerStampsByJob,
  snapshotFamilies,
  stoppedWorkersByJob,
  type BandedJob,
  type BucketOptions,
  type WorkerStopView,
} from './board-bands.js';
import type { BoardSnapshot, JobView, PipelineEntryView, PipelineView } from './board-protocol.js';
import { unackedByJob } from './board-signals.js';
import { ownerPendingCount } from './owner-band.js';
import { plansCountWords, plansListed, type PlansBandList } from './plan-band.js';
import { PLANS_FOLDED_ID } from './plan-stage.js';

export const SECTION_ORDER = ['for-you', 'in-flight', 'pipeline', 'for-gru', 'settled', 'cold'] as const;
export type SectionId = (typeof SECTION_ORDER)[number];

export const SECTION_LABELS: Readonly<Record<SectionId, string>> = {
  'for-you': 'For you',
  'in-flight': 'In flight',
  pipeline: 'Pipeline',
  'for-gru': 'For Gru',
  settled: 'Settled',
  cold: 'Cold',
};

/** The DOM id each shortcut targets (existing mounts keep their ids). */
export const SECTION_TARGET_IDS: Readonly<Record<SectionId, string>> = {
  'for-you': 'board-owner',
  'in-flight': 'board-section-in-flight',
  pipeline: 'board-section-pipeline',
  'for-gru': 'board-section-for-gru',
  settled: 'board-section-settled',
  cold: 'board-section-cold',
};

/** Approved preview sizes: In flight/Pipeline 5, Settled 3; Cold renders
 * zero rows until deliberately expanded. */
export const IN_FLIGHT_PREVIEW_SIZE = 5;
export const PIPELINE_PREVIEW_SIZE = 5;
export const SETTLED_PREVIEW_SIZE = 3;

export interface SectionCounts {
  readonly 'for-you': number;
  readonly 'in-flight': number;
  readonly pipeline: number;
  readonly 'for-gru': number;
  readonly settled: number;
  readonly cold: number;
}

/** The PLANS band's shortcut (#693 phase 2): not a job section, so it is
 * not in SECTION_ORDER; the strip puts it after FOR YOU while the band
 * shows. */
export const PLANS_NAV_ID = 'plans';

export interface SectionNavRow {
  readonly id: SectionId | typeof PLANS_NAV_ID;
  readonly label: string;
  readonly count: number;
  readonly targetId: string;
  readonly href: string;
  /** False when the server did not ship a pipeline block (pre-upgrade):
   * the count is not an authoritative zero, it is unknown. */
  readonly counted: boolean;
  /** What the number counts, in the words its section uses (PLANS: "2 in
   * motion · 1 settled today"); absent where the label says it. */
  readonly words?: string;
}

/** Band buckets + pipeline view for one snapshot (single derivation the
 * nav, the sections and the tests all read). */
export interface BoardSections {
  readonly bands: ReadonlyMap<string, readonly BandedJob[]>;
  /** Every top-level row the bands hold (heists plus surfaced
   * megaminions) — the one population the HEISTS tracker counts. */
  readonly topLevel: readonly JobView[];
  /** Nested megaminions per parent job id, each with its own band and
   * stall flag (they render under the parent row, never in a band). */
  readonly children: ReadonlyMap<string, readonly BandedJob[]>;
  /** Megaminions surfaced top-level by NEEDS-YOU → their parent job. */
  readonly surfacedParents: ReadonlyMap<string, JobView>;
  readonly counts: SectionCounts;
  /** Full pipeline entry list in server order; empty when unwired. */
  readonly pipelineEntries: readonly PipelineEntryView[];
  readonly pipelineAvailable: boolean;
  readonly mailbox: BoardSnapshot['mailbox'];
  readonly mailboxAvailable: boolean;
}

export function boardSections(
  snapshot: BoardSnapshot,
  now = Date.now(),
  opts: {
    /** Supervision-stopped worker views per job id — a stopped lane is
     * waiting, never silent-stalled (main's twelve-followthrough A1/E1
     * truth, preserved through the section presentation). */
    readonly stoppedWorkers?: ReadonlyMap<string, WorkerStopView>;
    /** The stall clock's floor per job from LIVE minion workers. */
    readonly liveWorkerStamps?: ReadonlyMap<string, number>;
  } = {},
): BoardSections {
  const bucketOpts: BucketOptions = {
    now,
    mailboxJobs: mailboxJobs(snapshot),
    unackedByJob: unackedByJob(snapshot),
    ...(opts.stoppedWorkers !== undefined ? { stoppedWorkers: opts.stoppedWorkers } : {}),
    ...(opts.liveWorkerStamps !== undefined ? { liveWorkerStamps: opts.liveWorkerStamps } : {}),
  };
  // One family derivation feeds the bands (heists only) and the nested
  // rows, so a megaminion is either under its parent or in a band — never
  // both, never neither.
  const families = snapshotFamilies(snapshot, bucketOpts);
  const groups = bucketJobs(families.topLevel, bucketOpts);
  const byBand = new Map<string, readonly BandedJob[]>();
  for (const group of groups) byBand.set(group.band, group.jobs);
  const children = new Map<string, readonly BandedJob[]>();
  for (const [parentId, jobs] of families.childrenByParent) {
    children.set(parentId, jobs.map((job) => bandedJob(job, bucketOpts)));
  }
  const pipeline: PipelineView | null = snapshot.pipeline ?? null;
  return {
    bands: byBand,
    topLevel: families.topLevel,
    children,
    surfacedParents: families.surfacedParents,
    counts: {
      'for-you': ownerPendingCount(snapshot),
      'in-flight': byBand.get('in-flight')?.length ?? 0,
      pipeline: pipeline?.pending ?? 0,
      // The section's own authoritative count is the machine band it
      // contains (the global live machine count is the attention card's Gru line).
      'for-gru': (snapshot.mailbox?.counts.threads ?? 0) + (snapshot.mailbox?.counts.incidents ?? 0),
      settled: byBand.get('settled')?.length ?? 0,
      cold: byBand.get('cold')?.length ?? 0,
    },
    pipelineEntries: pipeline?.entries ?? [],
    pipelineAvailable: pipeline !== null,
    mailbox: snapshot.mailbox,
    mailboxAvailable: snapshot.mailbox !== undefined && snapshot.mailbox !== null,
  };
}

/** The board's worker-aware sections derivation from a snapshot alone:
 * the stopped-worker and live-worker truth come from its own agent rows.
 * The section bodies, the shortcut strip and the TRACKERS chip all read
 * this, so their classification can never drift apart. */
export function snapshotSections(snapshot: BoardSnapshot, now = Date.now()): BoardSections {
  return boardSections(snapshot, now, {
    stoppedWorkers: stoppedWorkersByJob(snapshot.agents),
    liveWorkerStamps: liveWorkerStampsByJob(snapshot.agents),
  });
}

/** The sticky shortcut strip's rows — labelled, uncapped counts, one per
 * section in the approved order, with PLANS between FOR YOU and IN FLIGHT
 * while the PLANS band shows (the plans it lists: in motion and settled
 * today; unknown when the plans could not be read) or PLANS is folded into
 * the Empty row (0, to its pill). */
export function sectionNav(
  counts: SectionCounts,
  pipelineAvailable = true,
  mailboxAvailable = true,
  plans: Pick<PlansBandList<unknown>, 'state' | 'inMotion' | 'settled'> = { state: 'absent', inMotion: 0, settled: 0 },
): readonly SectionNavRow[] {
  const rows: SectionNavRow[] = SECTION_ORDER.map((id) => ({
    id,
    label: SECTION_LABELS[id],
    count: counts[id],
    targetId: SECTION_TARGET_IDS[id],
    href: `#${SECTION_TARGET_IDS[id]}`,
    counted: id === 'pipeline' ? pipelineAvailable : id === 'for-gru' ? mailboxAvailable : true,
  }));
  if (plans.state === 'absent') return rows;
  const [forYou, ...rest] = rows;
  if (forYou === undefined) throw new Error('sectionNav: SECTION_ORDER lost FOR YOU, the PLANS shortcut follows it');
  const targetId = plans.state === 'folded' ? PLANS_FOLDED_ID : 'board-plans';
  const words = plansCountWords(plans);
  return [
    forYou,
    {
      id: PLANS_NAV_ID, label: 'Plans', count: plansListed(plans), targetId, href: `#${targetId}`, counted: plans.state !== 'unreadable',
      ...(plans.state === 'listed' && words !== '' ? { words } : {}),
    },
    ...rest,
  ];
}

export interface PreviewWindow<T> {
  readonly rows: readonly T[];
  /** Rows held behind the expander (0 = fully shown). */
  readonly hidden: number;
}

/** Bounded preview: `expanded` (or a list at/below the limit) shows
 * everything; otherwise the approved window size renders with a count of
 * the hidden tail. Reversible — the caller keeps the flag across
 * snapshot pushes, so nothing reopens unrequested. */
export function previewWindow<T>(rows: readonly T[], limit: number, expanded: boolean): PreviewWindow<T> {
  if (expanded || rows.length <= limit) return { rows, hidden: 0 };
  const shown = Math.max(0, limit);
  return { rows: rows.slice(0, shown), hidden: rows.length - shown };
}

/** The pipeline preview keeps the SERVER's deterministic order (priority,
 * enqueue sequence, stable id) — the browser never re-sorts. */
export function pipelineWindow(
  entries: readonly PipelineEntryView[],
  expanded: boolean,
): PreviewWindow<PipelineEntryView> {
  return previewWindow(entries, PIPELINE_PREVIEW_SIZE, expanded);
}

export function inFlightWindow(jobs: readonly BandedJob[], expanded: boolean): PreviewWindow<BandedJob> {
  return previewWindow(jobs, IN_FLIGHT_PREVIEW_SIZE, expanded);
}

export function settledPreview(jobs: readonly BandedJob[], expanded: boolean): PreviewWindow<BandedJob> {
  return previewWindow(jobs, SETTLED_PREVIEW_SIZE, expanded);
}

/** Newest settled first (recency + stable id) — the same order the
 * settled band renders, reused by the preview. */
export function settledJobs(jobs: readonly BandedJob[]): readonly BandedJob[] {
  return [...jobs].sort(
    (left, right) => jobRecency(right.job).localeCompare(jobRecency(left.job)) || left.job.id.localeCompare(right.job.id),
  );
}

/** The FOR GRU band's count line, with real singular and plural forms
 * ("0 threads · 1 incident · 1 notification"): the fixed plural read
 * "1 incidents · 1 notifications". */
export function mailboxCountText(counts: { readonly threads: number; readonly incidents: number; readonly notifications: number }): string {
  const noun = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
  return [
    noun(counts.threads, 'thread', 'threads'),
    noun(counts.incidents, 'incident', 'incidents'),
    noun(counts.notifications, 'notification', 'notifications'),
  ].join(' · ');
}

/** Human label + tone for one pipeline entry state (one mapping for the
 * row chip and the tests). */
export function pipelineStateLabel(entry: Pick<PipelineEntryView, 'state'>): string {
  switch (entry.state) {
    case 'ready':
      return 'ready';
    case 'admitting':
      return 'admitting';
    case 'failed':
      return 'failed';
    default:
      return 'waiting';
  }
}

export function pipelineStateTone(entry: Pick<PipelineEntryView, 'state'>): string {
  switch (entry.state) {
    case 'ready':
      return 'pp-chip--done';
    case 'admitting':
      return 'pp-chip--work';
    case 'failed':
      return 'pp-chip--alert';
    default:
      return 'pp-chip--park';
  }
}

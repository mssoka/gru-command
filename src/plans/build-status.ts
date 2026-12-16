import type { JobSummary } from '../ledger/api.js';
import type { PipelineEntryStatus } from '../ledger/pipeline.js';
import type { BlueprintDocument } from './blueprint-doc.js';
import { joinNames } from './build-plan.js';
import {
  attentionState,
  type BuildStatus,
  type BuildSummary,
  type HeistState,
  type HeistStatus,
  type HeistWait,
  type PartStatus,
} from './build-status-types.js';

/**
 * What each heist of a plan's build is now (#693 phase 3, docs/PLAN-ROOM.md,
 * "How the build stands"): the ONE status function the Plan room's waves,
 * the PLANS band, `GET /api/plans` and Gru read. Pure: the records come in
 * (src/plans/build-status-reader.ts reads them), the status comes out.
 *
 * Which records prove each state, checked in this order for the pipeline
 * entry the newest approval of the heist made:
 *
 * - `planned`: no approval handed the heist over (no intake approval of the
 *   plan selected it), or the heist reads differently in the newest version
 *   than when it was handed over (its sha256 as intake takes it differs: the
 *   rule the approve route uses to let it be ticked again).
 * - `held` by GC: intake holds the approval and the pipeline has no entry
 *   for it (an interrupted approval), the entry was admitted and its job is
 *   not on record, or the plan's repository is no longer managed.
 * - `merged`: the entry's job is `merged` (the pipeline's own `merged`
 *   milestone).
 * - `failed`: the entry is `failed` (admission gave up) or `cancelled`, or
 *   its job was `binned` or closed `done` without a merge.
 * - `held`: the entry carries an owner hold (`holdReason`), or its job is
 *   `blocked` (by its minion) or `parked` (by GC).
 * - `working`: its job is `dispatched` or `working`.
 * - `ready-to-merge`: its job is `delivered` or `in-review` and the
 *   owner-ready gate passed for it (src/board/owner-actions.ts
 *   `ownerReadyRow`: Perkins's newest round approved this exact head, CI
 *   green at that head, the PR open and mergeable, no final pass or
 *   correction owed): the same rule as FOR YOU's ready rows.
 * - `merging`: the same gate passed and GC merges the head by itself
 *   (automatic merging, #702): never "for you". The reader asks
 *   `mergesItself` (the seam src/dispatch/auto-merge.ts's `autoMergeHasHead`
 *   fills once automatic merging is in).
 * - `with-perkins`: its job is `delivered` or `in-review` otherwise.
 * - `waiting`: the entry has no job yet and a prerequisite entry's job is
 *   not merged (`waitingOn` names each, with its own state).
 * - `queued`: the entry has no job yet and nothing it waits on is unmerged
 *   (`ready`, `admitting`, or `waiting` for a slot, its scope or Nefario's
 *   briefing check).
 *
 * Where several heists show as one (a requirement, a step, the plan's
 * headline), `attentionState` ranks them: failed, held and ready-to-merge
 * first, then the least advanced.
 */

/** One heist an approval handed over: the pipeline entry it made, and the
 * heist as intake took it. */
export interface HandedOverHeist {
  readonly key: string;
  /** Its title and requirements as it was handed over. */
  readonly title: string;
  readonly covers: readonly string[];
  /** The pipeline entry (and job) id; null when its record cannot be read
   * (`unreadable` says why). */
  readonly entryId: string | null;
  /** The Blueprint version it was approved on, and the approval. */
  readonly revision: number;
  readonly approvalId: string;
  /** sha256 of the heist as intake took it; null when unreadable. */
  readonly identity: string | null;
  /** Why GC cannot read how it stands, in the owner's words; null when it can. */
  readonly unreadable: string | null;
}

/** The records one status is computed from. */
export interface BuildStatusInput {
  /** The newest Blueprint version, and its document (null for none, or for
   * phase 1's Markdown). */
  readonly revision: number;
  readonly document: BlueprintDocument | null;
  /** sha256 of each heist of the newest version as intake would take it. */
  readonly identities: ReadonlyMap<string, string>;
  /** Every heist every approval of the plan handed over, oldest first (GC's
   * own Blueprint heist left out). */
  readonly handedOver: readonly HandedOverHeist[];
  /** The plan's newest approval: only it is ever finished after an
   * interruption. Null before any. */
  readonly newestApproval: string | null;
  /** Their pipeline entries and jobs, by id. */
  readonly entries: ReadonlyMap<string, PipelineEntryStatus>;
  readonly jobs: ReadonlyMap<string, Pick<JobSummary, 'id' | 'status' | 'prUrl'>>;
  /** By job id: whether the owner-ready gate passed (`ready`), and whether
   * GC then merges it by itself (`merging`). Absent: the gate did not pass. */
  readonly review: ReadonlyMap<string, 'ready' | 'merging'>;
}

/** An entry's status before it is a heist's: the state and its facts. */
type EntryStatus = Omit<HeistStatus, 'key' | 'requirements' | 'steps' | 'revision'>;

const NOTHING = { waitingOn: [], reason: null, heldBy: null, jobId: null, prUrl: null } as const;
/** A planned heist no approval handed over. */
export const NOT_APPROVED_WORDS = 'Not approved yet';

/** The status of a plan's build; null when the newest version has no build
 * plan and nothing was ever handed over. */
export function buildStatus(input: BuildStatusInput): BuildStatus | null {
  const planned = input.document?.build?.heists ?? [];
  if (planned.length === 0 && input.handedOver.length === 0) return null;
  const inPlan = new Map(planned.map((heist) => [heist.key, heist]));
  // A key's current record is the newest approval's that has a pipeline
  // entry. One with no entry was left by an interruption: only the newest
  // approval is ever finished, so it is told as interrupted there and
  // skipped anywhere else. One GC cannot read is told as such.
  const newest = new Map<string, HandedOverHeist>();
  const interrupted = new Map<string, HandedOverHeist>();
  const byEntry = new Map<string, HandedOverHeist>();
  for (const heist of input.handedOver) {
    if (heist.entryId !== null) byEntry.set(heist.entryId, heist);
    if (heist.unreadable !== null || (heist.entryId !== null && input.entries.has(heist.entryId))) {
      newest.set(heist.key, heist);
      interrupted.delete(heist.key);
    } else if (heist.approvalId === input.newestApproval) {
      interrupted.set(heist.key, heist);
    }
  }
  for (const [key, heist] of interrupted) if (!newest.has(key)) newest.set(key, heist);
  // The plan's heists in its order, then any heist handed over that the
  // newest version no longer has, while its work goes on: one cancelled
  // before a minion started it is gone with the plan's change.
  const gone = (key: string): boolean => {
    const entryId = newest.get(key)?.entryId ?? null;
    const entry = entryId === null ? undefined : input.entries.get(entryId);
    return entry?.state === 'cancelled' && entry.jobId === null;
  };
  const keys = [...planned.map((heist) => heist.key), ...[...newest.keys()].filter((key) => !inPlan.has(key) && !gone(key))];
  const title = (key: string): string => inPlan.get(key)?.title ?? newest.get(key)?.title ?? key;
  const covers = (key: string): readonly string[] => inPlan.get(key)?.covers ?? newest.get(key)?.covers ?? [];

  const memo = new Map<string, EntryStatus>();
  const visiting = new Set<string>();
  function entryStatus(heist: HandedOverHeist): EntryStatus {
    if (heist.unreadable !== null || heist.entryId === null) {
      return { ...NOTHING, state: 'held', words: `Held: ${heist.unreadable ?? 'GC cannot read how it stands'}`, reason: heist.unreadable ?? 'GC cannot read how it stands', heldBy: 'gc' };
    }
    const id = heist.entryId;
    const known = memo.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) throw new Error(`build status: the pipeline entry "${id}" waits on itself`);
    visiting.add(id);
    const status = entryStatusOf(id);
    visiting.delete(id);
    memo.set(id, status);
    return status;
  }
  function entryStatusOf(id: string): EntryStatus {
    const entry = input.entries.get(id);
    if (entry === undefined) {
      const reason = 'GC was interrupted while handing it over: it finishes at GC\'s next start, or now if you approve the same heists again';
      return { ...NOTHING, state: 'held', words: `Held: ${reason}`, reason, heldBy: 'gc' };
    }
    const job = entry.jobId === null ? undefined : input.jobs.get(entry.jobId);
    const jobId = entry.jobId;
    const prUrl = job?.prUrl ?? null;
    const facts = { ...NOTHING, jobId, prUrl };
    if (entry.jobId !== null && job === undefined) {
      const reason = 'GC has lost the record of its minion\'s work; ask Gru to look into it';
      return { ...facts, state: 'held', words: `Held: ${reason}`, reason, heldBy: 'gc' };
    }
    if (job?.status === 'merged') return { ...facts, state: 'merged', words: 'Merged' };
    const failed = (reason: string): EntryStatus => ({ ...facts, state: 'failed', words: `Failed: ${reason}`, reason });
    if (entry.state === 'failed') return failed('GC could not start a minion on it');
    if (entry.state === 'cancelled') return failed('it was cancelled before a minion started it');
    if (job?.status === 'binned') return failed('its work was stopped and set aside');
    if (job?.status === 'done') return failed(prUrl === null ? 'it ended without a pull request to merge' : 'its pull request was closed without being merged');
    const held = (by: 'owner' | 'gc' | 'minion', reason: string): EntryStatus => ({ ...facts, state: 'held', words: `Held: ${reason}`, reason, heldBy: by });
    if (entry.holdReason !== null && entry.holdReason.trim() !== '') return held('owner', entry.holdReason.trim());
    if (job?.status === 'blocked') return held('minion', 'its minion is stuck and needs help');
    if (job?.status === 'parked') return held('gc', 'GC paused it');
    if (job?.status === 'dispatched' || job?.status === 'working') return { ...facts, state: 'working', words: 'A minion is building it' };
    if (job?.status === 'delivered' || job?.status === 'in-review') {
      const review = input.review.get(job.id);
      if (review === 'ready' && prUrl !== null) return { ...facts, state: 'ready-to-merge', words: 'Ready for you to merge' };
      if (review === 'merging') return { ...facts, state: 'merging', words: 'Passed: GC is merging it' };
      return { ...facts, state: 'with-perkins', words: 'With Perkins' };
    }
    // No job yet: it waits on what is not merged, or for a minion.
    const unmet = entry.prerequisites.filter((prerequisite) => !milestoneMet(prerequisite.id, prerequisite.milestone));
    if (unmet.length > 0) {
      const waitingOn: HeistWait[] = unmet.map((prerequisite) => {
        const other = byEntry.get(prerequisite.id);
        // The hand-off makes a plan heist wait only on the plan's heists.
        if (other === undefined) throw new Error(`build status: the pipeline entry "${id}" waits on "${prerequisite.id}", which no approval of this plan handed over`);
        return { key: other.key, title: title(other.key), state: entryStatus(other).state };
      });
      return { ...facts, state: 'waiting', words: waitingWords(waitingOn), waitingOn };
    }
    const checking = entry.deferReason !== null && entry.deferReason !== '';
    return { ...facts, state: 'queued', words: checking ? 'Queued: Nefario checks its briefing first' : 'Queued for the next free minion' };
  }
  function milestoneMet(entryId: string, milestone: string): boolean {
    const entry = input.entries.get(entryId);
    const job = entry?.jobId === null || entry === undefined ? undefined : input.jobs.get(entry.jobId);
    switch (milestone) {
      case 'merged': return job?.status === 'merged';
      case 'done': return job?.status === 'done';
      case 'delivered': return job?.status === 'delivered' || job?.status === 'in-review' || job?.status === 'merged' || job?.status === 'done';
      default: return job !== undefined;
    }
  }

  const steps = input.document?.flow?.steps ?? [];
  const heists: HeistStatus[] = keys.map((key) => {
    const requirements = covers(key);
    const stepIds = steps.filter((step) => step.requirements.some((id) => requirements.includes(id))).map((step) => step.id);
    const base = { key, requirements, steps: stepIds };
    const record = newest.get(key);
    if (record === undefined) return { ...base, ...NOTHING, state: 'planned', words: NOT_APPROVED_WORDS, revision: null };
    const now = input.identities.get(key);
    if (inPlan.has(key) && record.identity !== null && now !== undefined && now !== record.identity) {
      return { ...base, ...NOTHING, state: 'planned', words: changedWords(entryStatus(record).state, record.revision, input.revision), revision: null };
    }
    return { ...base, ...entryStatus(record), revision: record.revision };
  });

  const part = (id: string, covered: readonly string[]): PartStatus => {
    const states = heists.filter((heist) => heist.requirements.some((requirement) => covered.includes(requirement)));
    return { id, state: attentionState(states.map((heist) => heist.state)), heists: states.map((heist) => heist.key) };
  };
  const requirements = (input.document?.requirements ?? []).filter((requirement) => !requirement.dropped).map((requirement) => part(requirement.id, [requirement.id]));
  const stepParts = steps.map((step) => part(step.id, step.requirements));
  const summary = summaryOf(heists, input.handedOver.length > 0);
  return { heists, requirements, steps: stepParts, summary, lines: buildLines(heists, summary, title) };
}

/** "Waiting for you to merge Accounts", "Waiting on Shared list and Barcode
 * scanning", with what failed among them said after. */
function waitingWords(waits: readonly HeistWait[]): string {
  const yours = waits.filter((wait) => wait.state === 'ready-to-merge').map((wait) => wait.title);
  const rest = waits.filter((wait) => wait.state !== 'ready-to-merge').map((wait) => wait.title);
  const failed = waits.filter((wait) => wait.state === 'failed').map((wait) => wait.title);
  const base = yours.length > 0
    ? `Waiting for you to merge ${joinNames(yours)}${rest.length > 0 ? `, and on ${joinNames(rest)}` : ''}`
    : `Waiting on ${joinNames(rest)}`;
  return failed.length === 0 ? base : `${base}: ${joinNames(failed)} ${failed.length === 1 ? 'has' : 'have'} failed`;
}

/** A heist handed over that the newest version words differently. */
function changedWords(state: HeistState, approved: number, newest: number): string {
  const how = state === 'merged' ? 'Merged' : state === 'working' || state === 'with-perkins' || state === 'ready-to-merge' || state === 'merging' ? 'Being built' : 'Approved';
  return `${how} as version ${approved} read it; version ${newest} changes it`;
}

/** The build in a few numbers. GC's own Blueprint heist is not counted. */
export function summaryOf(heists: readonly HeistStatus[], started: boolean): BuildSummary {
  const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return { total: heists.length, merged: count('merged'), ready: count('ready-to-merge'), failed: count('failed'), held: count('held'), started };
}

/** In the lines, what each state's heists come in: what needs the owner,
 * then the furthest along. Planned heists close the lines, in one. */
const LINE_ORDER: readonly HeistState[] = ['failed', 'held', 'ready-to-merge', 'merging', 'with-perkins', 'working', 'queued', 'waiting'];

/** GC's lines Gru may quote: the headline, then one sentence per heist not
 * merged. */
function buildLines(heists: readonly HeistStatus[], summary: BuildSummary, title: (key: string) => string): readonly string[] {
  const heist = (count: number): string => (count === 1 ? 'heist' : 'heists');
  const extra = [
    summary.ready > 0 ? `${summary.ready} ready for you to merge` : null,
    summary.failed > 0 ? `${summary.failed} failed` : null,
    summary.held > 0 ? `${summary.held} held` : null,
  ].filter((part): part is string => part !== null);
  const headline = !summary.started
    ? `No heist is approved yet: the build plan has ${summary.total} ${heist(summary.total)}.`
    : summary.merged === summary.total
      ? `All ${summary.total} ${heist(summary.total)} merged.`
      : `${summary.merged} of ${summary.total} ${heist(summary.total)} merged${extra.length > 0 ? `; ${extra.join('; ')}` : ''}.`;
  const lines = [headline];
  for (const state of LINE_ORDER) {
    for (const item of heists.filter((candidate) => candidate.state === state)) lines.push(lineOf(item, title(item.key)));
  }
  const changed = heists.filter((item) => item.state === 'planned' && item.words !== NOT_APPROVED_WORDS);
  for (const item of changed) lines.push(`${title(item.key)}: ${item.words.charAt(0).toLowerCase()}${item.words.slice(1)}.`);
  const notYet = heists.filter((item) => item.state === 'planned' && item.words === NOT_APPROVED_WORDS).map((item) => title(item.key));
  if (summary.started && notYet.length > 0) lines.push(`Not approved yet: ${joinNames(notYet)}.`);
  return lines;
}

function lineOf(item: HeistStatus, name: string): string {
  switch (item.state) {
    case 'failed': return `${name} failed: ${item.reason ?? 'GC does not know why'}.`;
    case 'held': return `${name} is held: ${item.reason ?? 'GC does not know why'}.`;
    case 'ready-to-merge': return `${name} is ready for you to merge${item.prUrl === null ? '' : `: ${item.prUrl}`}.`;
    case 'merging': return `${name} passed; GC is merging it.`;
    case 'with-perkins': return `${name} is with Perkins.`;
    case 'working': return `A minion is building ${name}.`;
    case 'queued': return `${name} is ${item.words.charAt(0).toLowerCase()}${item.words.slice(1)}.`;
    case 'waiting': {
      const words = waitingWords(item.waitingOn);
      return `${name} ${words.replace(/^Waiting for you/u, 'waits for you').replace(/^Waiting on/u, 'waits on')}.`;
    }
    default: return `${name}: ${item.words}.`;
  }
}

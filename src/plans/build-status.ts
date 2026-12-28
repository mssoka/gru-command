import type { JobSummary } from '../ledger/api.js';
import type { PipelineEntryStatus } from '../ledger/pipeline.js';
import type { BlueprintDocument } from './blueprint-doc.js';
import { dashedHeistSteps, joinNames } from './build-plan.js';
import {
  attentionState,
  type BuildStatus,
  type BuildSummary,
  type HeistState,
  type HeistStatus,
  type HeistWait,
  type PartStatus,
  sameHeistIdentity,
} from './build-status-types.js';

/**
 * What each heist of a plan's build is now (#693 phase 3, docs/PLAN-ROOM.md,
 * "How the build stands"): the ONE status function the Plan room's waves,
 * the PLANS band, `GET /api/plans` and Gru read. Pure: the records come in
 * (src/plans/build-status-reader.ts reads them), the status comes out.
 *
 * The status tells what is happening to the work, and says beside it when
 * the plan has moved on. A heist approved again after a change has an
 * entry per approval: it shows the oldest one not settled (merged, failed
 * or cancelled), or the newest once all are; the next one stands beside it
 * in `changed` ("version 2's change follows once this is merged"), and once
 * the first is merged the change is shown, with "Merged as version 1 read
 * it" beside it. Which records prove each state, checked in this order:
 *
 * - `planned`: no approval handed the heist over.
 * - `held` by GC: the plan's record names an entry the pipeline does not
 *   have (its record was lost), or the entry was admitted and its job is
 *   not on record, or GC can't read the records at all.
 * - `merged`: the entry's job is `merged`.
 * - `failed`: the entry is `failed` (admission gave up) or `cancelled`, or
 *   its job was `binned` or closed `done` without a merge.
 * - `held`: the entry carries a hold (`holdReason`, by whoever the newest
 *   `pipeline.held` names), its job is `blocked` or `parked` (only Gru parks
 *   a job), or its pull request was closed without merging.
 * - `working`: its job is `dispatched` or `working`.
 * - `ready-to-merge`: its job is `delivered` or `in-review` and the
 *   owner-ready gate passed for it (src/board/owner-actions.ts
 *   `ownerReadyRow`: the same rule as FOR YOU's ready rows).
 * - `merging`: the same gate passed and GC merges the head by itself
 *   (automatic merging, #702): never "for you".
 * - `with-perkins`: its job is `delivered` or `in-review` otherwise.
 * - `waiting`: the entry has no job yet and a prerequisite entry's job is
 *   not merged (`waitingOn` names each, with its own state).
 * - `queued`: the entry has no job yet and nothing it waits on is unmerged.
 *
 * Whatever a newer version says, a heist handed over keeps its state, job
 * and pull request; when the newest version reads it differently (its
 * identity, `planEntryIdentity`, differs from `planVersionIdentities`'),
 * `changed` says so beside them. A heist the newest version dropped stays
 * while its work goes on, after the plan's heists and out of the counts; it
 * leaves once merged or stopped. In a repository GC no longer manages, what
 * is finished stays finished and what is ready stays ready (as FOR YOU
 * offers it); only what would still need GC is held.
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
  /** The game-dev task profile it was handed over with, when any. */
  readonly profile?: string;
  readonly covers: readonly string[];
  /** The pipeline entry (and job) id; null when its record cannot be read
   * (`unreadable` says why). */
  readonly entryId: string | null;
  /** The Blueprint version it was approved on, and the approval. */
  readonly revision: number;
  readonly approvalId: string;
  /** `planEntryIdentity` of its briefing; null when unreadable. */
  readonly identity: string | null;
  /** The entry ids it waits on, when the reader knows them. */
  readonly prerequisites?: readonly string[];
  /** Its frozen briefing, when the reader kept it (for measuring a change). */
  readonly briefing?: string;
  /** True when it takes out a dropped heist's work. */
  readonly takeOut?: boolean;
  /** The repository's name when GC no longer manages it; null while it does. */
  readonly unmanaged: string | null;
  /** Why GC cannot read how it stands, in the owner's words; null when it can. */
  readonly unreadable: string | null;
}

/** Who placed an entry's hold, from its newest `pipeline.held`. */
export type HoldActor = 'owner' | 'gru' | 'silas' | 'gc';

/** What the owner-ready gate and the pull request say of a job in review:
 * the gate passed (`ready`), and GC merges it by itself (`merging`), or its
 * pull request was closed without merging (`closed`, on its host). Absent:
 * none of these. */
export type JobReview =
  | { readonly kind: 'ready' }
  | { readonly kind: 'merging' }
  | { readonly kind: 'closed'; readonly host: 'GitHub' | 'GitLab' };

/** The records one status is computed from. */
export interface BuildStatusInput {
  /** The newest Blueprint version, and its document (null for none, or for
   * phase 1's Markdown). */
  readonly revision: number;
  readonly document: BlueprintDocument | null;
  /** `planVersionIdentities` of the newest version, by heist key. */
  readonly identities: ReadonlyMap<string, string>;
  /** The heists the plan keeps of its hand-overs (the newest approval's
   * record: each heist's newest hand-over, the newest that had started
   * before it and the newest merged), oldest first (GC's own Blueprint heist left out). */
  readonly handedOver: readonly HandedOverHeist[];
  /** Their pipeline entries and jobs, by id. */
  readonly entries: ReadonlyMap<string, PipelineEntryStatus>;
  /** `updatedAt`, when given, dates a merged job: when the build was all
   * merged (`BuildSummary.doneAt`). */
  readonly jobs: ReadonlyMap<string, Pick<JobSummary, 'id' | 'status' | 'prUrl'> & { readonly updatedAt?: string }>;
  /** By held entry id: who held it. Absent: the owner. */
  readonly holds: ReadonlyMap<string, HoldActor>;
  /** By job id, for jobs in review. */
  readonly review: ReadonlyMap<string, JobReview>;
  /** Whether the owner has something to approve of the newest version now
   * (`canApprove`, src/plans/build-rules.ts); false when not given. */
  readonly approvable?: boolean;
  /** Whether the owner can agree the newest version on the Plan page now
   * (`agreeStanding`, src/plans/build-rules.ts); false when not given. */
  readonly agreeable?: boolean;
  /** Heists whose held minion is amended in place when the change is
   * approved (#693 phase 6): the change goes to its running job now. */
  readonly amend?: ReadonlySet<string>;
  /** For a plan GC created a repository for: the set-up heist's key and the
   * note its card shows about CI; null without one. */
  readonly setUp?: { readonly key: string; readonly ciNote: string | null } | null;
  /** The job ids held for a plan conflict now (`planConflictHeld`): each
   * heist on one says so (`conflictHeld`). Absent: none. */
  readonly conflictHeld?: ReadonlySet<string>;
}

/** An entry's status before it is a heist's: the state and its facts. */
type EntryStatus = Omit<HeistStatus, 'key' | 'requirements' | 'steps' | 'revision' | 'changed'>;

const NOTHING = { waitingOn: [], reason: null, heldBy: null, jobId: null, prUrl: null } as const;
/** A planned heist no approval handed over. */
export const NOT_APPROVED_WORDS = 'Not approved yet';
const ENTRY_LOST = 'GC has lost the record of its place in the queue; ask Gru to look into it';
/** What the owner does for a repository GC no longer manages. */
export const UNMANAGED_REMEDY = 'put it back in managed_repos in GC\'s settings and restart GC (ask Gru how)';
/** States whose work is over: a dropped heist in one leaves the status. */
const OVER: ReadonlySet<HeistState> = new Set(['merged', 'failed']);
/** States that still need GC to move: held where GC no longer manages the
 * repository. Ready waits for the owner's merge, as FOR YOU offers it. */
const NEEDS_GC: ReadonlySet<HeistState> = new Set(['waiting', 'queued', 'working', 'with-perkins']);
/** States in which a minion's work on it has started and is not over. */
const BEING_BUILT: ReadonlySet<HeistState> = new Set(['working', 'with-perkins', 'ready-to-merge', 'merging']);

/** The status of a plan's build; null when the newest version has no build
 * plan and nothing was ever handed over. */
export function buildStatus(input: BuildStatusInput): BuildStatus | null {
  const planned = input.document?.build?.heists ?? [];
  if (planned.length === 0 && input.handedOver.length === 0) return null;
  const inPlan = new Map(planned.map((heist) => [heist.key, heist]));
  // A key's records, oldest first: what the plan keeps of its hand-overs
  // (the newest, the newest that had started before it and the newest
  // merged). An approval is
  // recorded whole or not at all (#721), so each has its pipeline entry.
  const records = new Map<string, HandedOverHeist[]>();
  const byEntry = new Map<string, HandedOverHeist>();
  for (const heist of input.handedOver) {
    records.set(heist.key, [...(records.get(heist.key) ?? []), heist]);
    if (heist.entryId !== null && !byEntry.has(heist.entryId)) byEntry.set(heist.entryId, heist);
  }
  const title = (key: string): string => inPlan.get(key)?.title ?? records.get(key)?.at(-1)?.title ?? key;
  const covers = (key: string): readonly string[] => inPlan.get(key)?.covers ?? records.get(key)?.at(-1)?.covers ?? [];

  const memo = new Map<string, EntryStatus>();
  const visiting = new Set<string>();
  function entryStatus(heist: HandedOverHeist): EntryStatus {
    if (heist.unreadable !== null || heist.entryId === null) {
      const reason = heist.unreadable ?? 'GC cannot read how it stands';
      return { ...NOTHING, state: 'held', words: heldWords('gc', reason), reason, heldBy: 'gc' };
    }
    const id = heist.entryId;
    const known = memo.get(id);
    if (known !== undefined) return known;
    if (visiting.has(id)) throw new Error(`build status: the pipeline entry "${id}" waits on itself`);
    visiting.add(id);
    const found = entryStatusOf(id);
    // Where GC no longer manages the repository, what still needs GC is
    // held; what is finished, ready or already held stays as it is.
    const status = heist.unmanaged !== null && NEEDS_GC.has(found.state)
      ? held(found, 'gc', `GC no longer manages ${heist.unmanaged}: ${UNMANAGED_REMEDY}, so GC can go on with it`)
      : found;
    visiting.delete(id);
    memo.set(id, status);
    return status;
  }
  function held(facts: EntryStatus, by: NonNullable<HeistStatus['heldBy']>, reason: string, named = true): EntryStatus {
    return { ...facts, waitingOn: [], state: 'held', words: named ? heldWords(by, reason) : `Held: ${reason}`, reason, heldBy: by };
  }
  function entryStatusOf(id: string): EntryStatus {
    const entry = input.entries.get(id);
    if (entry === undefined) return held({ ...NOTHING, state: 'held', words: '' }, 'gc', ENTRY_LOST);
    const job = entry.jobId === null ? undefined : input.jobs.get(entry.jobId);
    const facts: EntryStatus = { ...NOTHING, state: 'queued', words: '', jobId: entry.jobId, prUrl: job?.prUrl ?? null };
    if (entry.jobId !== null && job === undefined) return held(facts, 'gc', 'GC has lost the record of its minion\'s work; ask Gru to look into it');
    if (job?.status === 'merged') return { ...facts, state: 'merged', words: 'Merged' };
    const failed = (reason: string): EntryStatus => ({ ...facts, state: 'failed', words: `Failed: ${reason}`, reason });
    if (entry.state === 'failed') return failed('GC could not start a minion on it');
    if (entry.state === 'cancelled') return failed('it was cancelled before a minion started it');
    if (job?.status === 'binned') return failed('its job was binned');
    if (job?.status === 'done') return failed(facts.prUrl === null ? 'it ended without a pull request to merge' : 'its pull request was closed without being merged');
    if (entry.holdReason !== null && entry.holdReason.trim() !== '') return held(facts, input.holds.get(id) ?? 'owner', entry.holdReason.trim());
    // GC and its minion both block jobs, and the record does not say which
    // did: the words name neither.
    if (job?.status === 'blocked') return held(facts, 'gc', 'its work is blocked: ask Gru what it needs', false);
    if (job?.status === 'parked') return held(facts, 'gru', 'Gru parked it: ask Gru why, or to start it again');
    if (job?.status === 'dispatched' || job?.status === 'working') return { ...facts, state: 'working', words: 'A minion is building it' };
    if (job?.status === 'delivered' || job?.status === 'in-review') {
      const review = input.review.get(job.id);
      if (review?.kind === 'ready' && facts.prUrl !== null) return { ...facts, state: 'ready-to-merge', words: 'Ready for you to merge' };
      if (review?.kind === 'merging') return { ...facts, state: 'merging', words: 'Passed: it is being merged' };
      if (review?.kind === 'closed') {
        return held(facts, 'owner', `its pull request was closed without merging. Open it again on ${review.host} and the work goes on, or ask Gru to bin the job; then you can approve this heist again`);
      }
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
  const dashed = input.document === null ? new Map<string, never>() : dashedHeistSteps(input.document);
  const statusOf = (key: string): HeistStatus | null => {
    const requirements = covers(key);
    const stepIds = steps.filter((step) => step.requirements.some((id) => requirements.includes(id))).map((step) => step.id);
    const base = { key, requirements, steps: stepIds };
    const list = records.get(key);
    if (list === undefined) return { ...base, ...NOTHING, state: 'planned', words: NOT_APPROVED_WORDS, revision: null, changed: null };
    // The work as approved: the oldest record not settled, or the newest
    // once all are. It counts as merged only when nothing of it is under
    // way or waiting.
    const all = list.map((record) => ({ record, entry: entryStatus(record) }));
    // Rule 3: a follow-up whose base died reads failed.
    for (let index = 1; index < all.length; index += 1) {
      const item = all[index]!;
      if (OVER.has(item.entry.state)) continue;
      const died = all.slice(0, index).find((earlier) => earlier.record.entryId !== null && (item.record.prerequisites ?? []).includes(earlier.record.entryId) && earlier.entry.state === 'failed');
      if (died !== undefined) {
        item.entry = { ...item.entry, state: 'failed', words: 'Failed: the work it changes failed', reason: 'the work it changes failed', waitingOn: [], heldBy: null };
      }
    }
    // A take-out's words say what it does; waiting on its own earlier
    // version is not a wait on another heist.
    for (const item of all) {
      if (item.record.takeOut !== true) continue;
      if (item.entry.state === 'waiting') item.entry = { ...item.entry, words: 'Waiting for its earlier version to be merged before taking it out', waitingOn: [] };
      if (item.entry.state === 'queued') item.entry = { ...item.entry, words: 'Queued to take it out for the next free minion' };
    }
    const open = all.findIndex((item) => !OVER.has(item.entry.state));
    const shown = all[open === -1 ? all.length - 1 : open]!;
    const moved: string[] = [];
    // The other approval of it, whatever the pair, said beside it: the next
    // one not settled, else the newest settled after it, else the newest
    // before it (once all are settled, the one before the newest).
    const at = open === -1 ? all.length - 1 : open;
    const other = (open === -1 ? undefined : all.slice(at + 1).find((item) => !OVER.has(item.entry.state)))
      ?? all.slice(at + 1).reverse().find((item) => OVER.has(item.entry.state))
      ?? all.slice(0, at).at(-1);
    if (other !== undefined) {
      const [older, newer] = all.indexOf(other) < at ? [other, shown] : [shown, other];
      moved.push(pairWords(older, newer));
    }
    const newest = all.at(-1)!.record;
    if (!inPlan.has(key)) {
      // Dropped by the newest version: told while its work goes on. One
      // cancelled before a minion started it went with the plan's change.
      // A failed take-out stays to say what happened; a merged one leaves.
      const failedTakeOut = newest.takeOut === true && all.at(-1)!.entry.state === 'failed';
      if (open === -1 && !failedTakeOut) return null;
      const said = moved.length > 0 ? moved[0]! : movedWords(shown.entry, shown.record.revision);
      const drops = newest.takeOut === true ? said : `${said}; version ${input.revision} drops it`;
      return { ...base, ...shown.entry, revision: shown.record.revision, changed: drops };
    }
    // The newest version reads it differently from the newest approval.
    // Work not started (or stopped) takes the change with a tick on the
    // Plan page; work a minion started, merged work too, is built as it was
    // approved and has no tick (src/plans/build-rules.ts, the same rule as
    // the hand-off's), so nothing is promised for it.
    // A step it builds is dashed now (a draft's, while its card waits):
    // the newest version changes it, and nothing goes until the owner
    // answers, so it never reads as handed over as it is.
    const waiting = dashed.get(key);
    const waits = waiting === undefined ? null
      : `version ${input.revision} changes it: ${joinNames(waiting.map((step) => `“${step.title}”`))} ${waiting.length === 1 ? 'waits' : 'wait'} on your answer`;
    if (newest.takeOut === true && all.at(-1)!.entry.state === 'merged') {
      // It came back after its work was taken out: nothing of it is built.
      return {
        ...base, ...NOTHING, state: 'planned', words: NOT_APPROVED_WORDS, revision: null,
        changed: `Taken out as version ${newest.revision} asked; ${waits ?? `version ${input.revision} brings it back: ticking it queues it`}`,
      };
    }
    if (waits !== null) {
      moved.push(moved.length > 0 ? waits : `${movedWords(shown.entry, shown.record.revision)}; ${waits}`);
    } else if (newest.identity !== null && input.identities.has(key) && !sameHeistIdentity(input.identities, key, newest.identity)) {
      // The change goes to the held minion only as the hand-off sends it
      // there (`amend` in build-handoff.ts): the newest hand-over has not
      // failed (a retry is queued), and the newest started work is the
      // heist's own, not its take-out, and still has its minion.
      const work = [...all].reverse().find((item) => item.entry.jobId !== null && item.entry.state !== 'failed');
      const toMinion = all.at(-1)!.entry.state !== 'failed' && work !== undefined && work.record.takeOut !== true && work.entry.state !== 'merged';
      const changes = input.amend?.has(key) === true && toMinion
        ? `version ${input.revision} changes it: approving sends the change to its held minion now`
        : `version ${input.revision} changes it: ticking it queues the change`;
      moved.push(moved.length > 0 ? changes : `${movedWords(shown.entry, shown.record.revision)}; ${changes}`);
    }
    const ciNote = input.setUp !== undefined && input.setUp !== null && input.setUp.key === key && input.setUp.ciNote !== null
      && shown.entry.state !== 'merged'
      ? { ciNote: input.setUp.ciNote }
      : {};
    return { ...base, ...shown.entry, revision: shown.record.revision, changed: moved.length === 0 ? null : moved.join('; '), ...ciNote };
  };
  const ours = planned.map((heist) => statusOf(heist.key)!);
  const dropped = [...records.keys()].filter((key) => !inPlan.has(key)).flatMap((key) => statusOf(key) ?? []);
  // A heist whose job is held for a plan conflict says so: archiving the
  // plan bins that job (the Plan page's Archive confirm counts them).
  const heists = [...ours, ...dropped].map((heist) => (heist.jobId !== null && input.conflictHeld?.has(heist.jobId) === true ? { ...heist, conflictHeld: true as const } : heist));
  // Every pull request of the plan that waits for the owner, as FOR YOU
  // offers them: a dropped heist's and a change's too.
  const ready = [...memo.values()].filter((entry) => entry.state === 'ready-to-merge').length;

  const part = (id: string, covered: readonly string[]): PartStatus => {
    const states = ours.filter((heist) => heist.requirements.some((requirement) => covered.includes(requirement)));
    return { id, state: attentionState(states.map((heist) => heist.state)), heists: states.map((heist) => heist.key) };
  };
  const requirements = (input.document?.requirements ?? []).filter((requirement) => !requirement.dropped).map((requirement) => part(requirement.id, [requirement.id]));
  const stepParts = steps.map((step) => part(step.id, step.requirements));
  const doneAt = doneAtOf(ours, input.jobs);
  const summary = { ...summaryOf(ours, input.handedOver.length > 0, ready, input.approvable ?? false, input.agreeable ?? false), ...(doneAt === null ? {} : { doneAt }) };
  return { heists, requirements, steps: stepParts, summary, lines: buildLines(ours, dropped, summary, title) };
}

/** When the newest version's build was all merged: the newest last change
 * of its heists' merged jobs, once every heist is merged; null while one is
 * not, and when a job's time is not known (never a guess). */
function doneAtOf(heists: readonly HeistStatus[], jobs: BuildStatusInput['jobs']): string | null {
  if (heists.length === 0 || heists.some((heist) => heist.state !== 'merged')) return null;
  let newest: { readonly at: string; readonly ms: number } | null = null;
  for (const heist of heists) {
    const at = heist.jobId === null ? undefined : jobs.get(heist.jobId)?.updatedAt;
    const ms = at === undefined ? Number.NaN : Date.parse(at);
    if (at === undefined || !Number.isFinite(ms)) return null;
    if (newest === null || ms > newest.ms) newest = { at, ms };
  }
  return newest?.at ?? null;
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

/** How a heist handed over stands against the version it was approved on:
 * "Merged as version 1 read it", "Being built as …" (also held once a
 * minion started it), "Approved as …". */
const HOLDERS: Readonly<Record<NonNullable<HeistStatus['heldBy']>, string>> = { owner: 'you', gru: 'Gru', silas: 'Silas', gc: 'GC', minion: 'its minion' };

/** "Held by you: I want to see the design first", "Held by Gru: …": who
 * holds it, then why. A reason that already starts with the holder's name
 * ("Gru parked it: …", "GC no longer manages …") is not told it twice. */
export function heldWords(by: NonNullable<HeistStatus['heldBy']>, reason: string): string {
  const who = HOLDERS[by];
  return by !== 'owner' && by !== 'minion' && reason.startsWith(`${who} `) ? `Held: ${reason}` : `Held by ${who}: ${reason}`;
}

function movedWords(entry: Pick<EntryStatus, 'state' | 'jobId'>, approved: number): string {
  const built = BEING_BUILT.has(entry.state) || (entry.state === 'held' && entry.jobId !== null);
  const how = entry.state === 'merged' ? 'Merged' : built ? 'Being built' : 'Approved';
  return `${how} as version ${approved} read it`;
}

interface Approved {
  readonly record: HandedOverHeist;
  readonly entry: EntryStatus;
}

/**
 * Two approvals of one heist in one line, the older first, so the line
 * says how each stands whatever the pair: "Being built as version 1 read
 * it; version 2's change follows once this is merged", "Merged as version
 * 1 read it; version 2's change failed: its job was binned", "…; version
 * 2's change is already merged", with the pull request's link when one is
 * ready. A second approval that reads it as the first did is a new try
 * after it stopped, not a change.
 */
function pairWords(older: Approved, newer: Approved): string {
  const retry = older.record.identity !== null && older.record.identity === newer.record.identity;
  const name = retry ? 'the new try' : older.record.takeOut === true ? `version ${newer.record.revision}'s new build` : newer.record.takeOut === true ? `version ${newer.record.revision}'s take-out` : `version ${newer.record.revision}'s change`;
  const first = older.record.takeOut === true && older.entry.state !== 'failed'
    ? `${older.entry.state === 'merged' ? 'Taken' : 'Being taken'} out as version ${older.record.revision} asked`
    : older.entry.state === 'merged'
    ? `Merged as version ${older.record.revision} read it`
    : older.entry.state === 'failed'
      ? `${retry ? 'An earlier try' : `Version ${older.record.revision}'s work`} failed: ${older.entry.reason ?? 'GC could not finish it'}`
      : movedWords(older.entry, older.record.revision);
  const beside = !OVER.has(older.entry.state);
  return `${first}; ${name} ${otherWords(newer.entry, beside, older.record.takeOut === true && older.entry.state === 'merged' ? 'planned' : older.entry.state)}`;
}

/** How the newer approval stands: beside work not settled ("is also being
 * built"), or after it ("is being built"). */
function otherWords(entry: EntryStatus, beside: boolean, olderState: HeistState): string {
  const ready = entry.prUrl === null ? '' : `: ${entry.prUrl}`;
  switch (entry.state) {
    case 'merged': return beside ? 'is already merged' : olderState === 'merged' ? 'is merged too' : 'is merged';
    case 'failed': return `${olderState === 'failed' ? 'failed too' : 'failed'}: ${entry.reason ?? 'GC could not finish it'}`;
    case 'working':
    case 'with-perkins': return beside ? 'is also being built' : 'is being built';
    case 'ready-to-merge': return `${beside ? 'is also ready' : 'is ready'} for you to merge${ready}`;
    case 'merging': return beside ? 'is also being merged' : 'is being merged';
    case 'held': return 'is held';
    case 'queued': return beside ? 'follows once this is merged' : 'is queued';
    case 'waiting':
    case 'planned': return beside ? 'follows once this is merged' : 'waits its turn';
  }
}

/** The build in a few numbers: the newest version's heists only (GC's own
 * Blueprint heist and dropped heists are not counted), every pull request
 * of the plan ready for the owner (`ready`; by default the heists' own),
 * whether the owner has something to approve now (`approvable`) and
 * whether they can agree the newest version now (`agreeable`); both false
 * when not given. */
export function summaryOf(heists: readonly HeistStatus[], started: boolean, ready?: number, approvable = false, agreeable = false): BuildSummary {
  const count = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return { total: heists.length, merged: count('merged'), ready: ready ?? count('ready-to-merge'), failed: count('failed'), held: count('held'), started, unreadable: false, approvable, agreeable };
}

/** The status of a plan GC can't read: the page says so, and nothing else. */
export const UNREADABLE_STATUS: BuildStatus = {
  heists: [], requirements: [], steps: [],
  summary: { total: 0, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: true, approvable: false, agreeable: false },
  lines: ['GC can\'t tell how this build stands: ask Gru to look into it.'],
};

/** In the lines, what each state's heists come in: what needs the owner,
 * then the furthest along. Planned heists close the lines, in one. */
const LINE_ORDER: readonly HeistState[] = ['failed', 'held', 'ready-to-merge', 'merging', 'with-perkins', 'working', 'queued', 'waiting'];

/** GC's lines Gru may quote: the headline, one sentence per heist of the
 * plan not merged, what a newer version changes, the dropped heists whose
 * work goes on, then those not approved yet. */
function buildLines(heists: readonly HeistStatus[], dropped: readonly HeistStatus[], summary: BuildSummary, title: (key: string) => string): readonly string[] {
  const heist = (count: number): string => (count === 1 ? 'heist' : 'heists');
  const lower = (text: string): string => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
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
  for (const item of heists) if (item.changed !== null) lines.push(`${title(item.key)}: ${lower(item.changed)}.`);
  for (const item of dropped) {
    if (item.state === 'ready-to-merge') {
      lines.push(`${title(item.key)} is no longer in the plan, but its pull request is ready for you to merge: merge it to keep the work, or close it to let it go${item.prUrl === null ? '' : `: ${item.prUrl}`}.`);
      continue;
    }
    const fate = item.jobId === null ? 'your next approval cancels it' : `it finishes as version ${item.revision ?? '?'} read it`;
    lines.push(`${title(item.key)} is no longer in the plan: ${fate}, and ${lower(lineOf(item, 'it'))}`);
  }
  const notYet = heists.filter((item) => item.state === 'planned').map((item) => title(item.key));
  if (summary.started && notYet.length > 0) lines.push(`Not approved yet: ${joinNames(notYet)}.`);
  return lines;
}

function lineOf(item: HeistStatus, name: string): string {
  switch (item.state) {
    case 'failed': return `${name} failed: ${item.reason ?? 'GC does not know why'}.`;
    case 'held': return `${name} is ${item.words.charAt(0).toLowerCase()}${item.words.slice(1)}.`;
    case 'ready-to-merge': return `${name} is ready for you to merge${item.prUrl === null ? '' : `: ${item.prUrl}`}.`;
    case 'merging': return `${name} passed; it is being merged.`;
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

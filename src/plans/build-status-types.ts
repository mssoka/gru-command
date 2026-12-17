/**
 * What a plan's build is now (#693 phase 3): the shape the one status
 * function (`src/plans/build-status.ts`) fills, `GET /api/plans/:id/build`
 * gives as `build.status`, and the Plan room's waves view, the PLANS band
 * and Gru read. Types and constants only.
 */

/** A heist's states, in the order a card reads them, least advanced first.
 *
 * - `planned`: no approval handed it over yet (or it was approved on an
 *   older version whose heist read differently).
 * - `waiting`: handed over; waits for heists not yet merged (`waitingOn`).
 * - `queued`: free to start; waits for a minion (a free slot, admission,
 *   the briefing check).
 * - `working`: a minion has it.
 * - `with-perkins`: delivered; in review, not yet passed with green checks.
 * - `ready-to-merge`: Perkins passed it, the checks are green, and it waits
 *   for the owner's merge (`prUrl` always set).
 * - `merging`: passed and green, and GC merges it by itself (automatic
 *   merging): never "for you".
 * - `merged`: its pull request is merged.
 * - `failed`: it stopped and will not finish by itself (`reason`).
 * - `held`: held by the owner, GC or its minion (`heldBy`, `reason`).
 */
export const HEIST_STATES = ['planned', 'waiting', 'queued', 'working', 'with-perkins', 'ready-to-merge', 'merging', 'merged', 'failed', 'held'] as const;
export type HeistState = (typeof HEIST_STATES)[number];

/** Where several heists show as one (a requirement, a step, the plan), the
 * first state here that any of them is in: what needs the owner first
 * (failed, held, then a pull request waiting for their merge), then the
 * least advanced. */
export const HEIST_ATTENTION_ORDER: readonly HeistState[] = ['failed', 'held', 'ready-to-merge', 'planned', 'waiting', 'queued', 'working', 'with-perkins', 'merging', 'merged'];

/** The one state several heists show as (`HEIST_ATTENTION_ORDER`): `planned`
 * for none, as for a requirement no heist covers. */
export function attentionState(states: readonly HeistState[]): HeistState {
  return HEIST_ATTENTION_ORDER.find((state) => states.includes(state)) ?? 'planned';
}

/** A heist another one waits on, with its state, so a card can say
 * "Waiting for you to merge Accounts". */
export interface HeistWait {
  readonly key: string;
  readonly title: string;
  readonly state: HeistState;
}

export interface HeistStatus {
  readonly key: string;
  readonly state: HeistState;
  /** The requirement ids it covers. */
  readonly requirements: readonly string[];
  /** The ids of the flow steps that name those requirements. */
  readonly steps: readonly string[];
  /** The card's one line, in the owner's words: "With Perkins", "Waiting
   * for you to merge Accounts", "Failed: the checks failed twice". */
  readonly words: string;
  /** `waiting`: each heist it waits on that is not merged; [] otherwise. */
  readonly waitingOn: readonly HeistWait[];
  /** `failed` and `held`: why, in plain words; null otherwise. */
  readonly reason: string | null;
  /** `held`: who holds it, a hold by Gru or Silas named as theirs; null
   * otherwise. */
  readonly heldBy: 'owner' | 'gru' | 'silas' | 'gc' | 'minion' | null;
  /** Its job, once one is dispatched. */
  readonly jobId: string | null;
  /** Its pull or merge request, once one is on record; always set for
   * `ready-to-merge`. */
  readonly prUrl: string | null;
  /** The Blueprint version it was handed over on; null while `planned`. */
  readonly revision: number | null;
  /** A heist handed over keeps its state, words, job and pull request
   * whatever a newer version says. When the newest version reads it
   * differently, this says so beside them: "Being built as version 1 read
   * it; version 2 changes it", "Merged as …", "Approved as …"; null
   * otherwise. So `planned` means only never handed over. */
  readonly changed: string | null;
}

/** A requirement (`R3`) or a step (its id): one state for its heists
 * (`attentionState`); `planned` when no heist covers it. */
export interface PartStatus {
  readonly id: string;
  readonly state: HeistState;
  readonly heists: readonly string[];
}

/** A plan's build in a few numbers: `GET /api/plans` (each plan's `build`,
 * null without an agreed build plan), the PLANS band and FOR YOU. GC's own
 * Blueprint heist is not counted. */
export interface BuildSummary {
  readonly total: number;
  readonly merged: number;
  readonly ready: number;
  readonly failed: number;
  readonly held: number;
  /** At least one heist was handed over. */
  readonly started: boolean;
  /** GC can't read this plan's build: the page says "GC can't tell how this
   * build stands", `heists` is [] and the lines say so; other plans are
   * untouched. */
  readonly unreadable: boolean;
  /** The owner has something to approve of the newest version as the page
   * opens it: a heist the page opens ticked, or a dropped heist to cancel
   * (`canApprove`, src/plans/build-rules.ts). FOR YOU and "Where this
   * stands" offer the build plan only when this is true. Absent (an older
   * server, or before the status fills it): no, never yes. */
  readonly approvable?: boolean;
}

/** `GET /api/plans/:id/build`'s `build.status`. */
export interface BuildStatus {
  /** Every heist of the newest version's build plan, in its order; then the
   * heists the newest version dropped while their work goes on (they leave
   * once merged or stopped). The summary counts only the newest version's
   * heists. */
  readonly heists: readonly HeistStatus[];
  readonly requirements: readonly PartStatus[];
  readonly steps: readonly PartStatus[];
  readonly summary: BuildSummary;
  /** Lines GC wrote that Gru may quote: "3 of 8 heists merged; Saved lists
   * is with Perkins; Sharing waits on Saved lists." */
  readonly lines: readonly string[];
}

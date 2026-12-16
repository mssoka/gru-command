/**
 * What a heist of a plan's build is now (#693 phase 3), as `GET
 * /api/plans/:id/build` gives it and the Plan room's waves view reads it.
 * The shape only: the one status function that fills it is
 * `src/plans/build-status.ts`; the words the owner reads are the page's.
 *
 * - `planned`: in the build plan, not handed over (never approved, or
 *   approved on an older version whose heist read differently).
 * - `waiting`: handed over; waits for the heists in `on` to be merged. A
 *   heist in `on` that is `ready` is waiting for the owner's merge, and the
 *   page says so ("waiting for you to merge Accounts").
 * - `queued`: free to start; waits for a minion (admission, briefing review).
 * - `working`: a minion is building it.
 * - `perkins`: delivered; Perkins is reviewing it.
 * - `ready`: Perkins passed it, the checks are green, and it waits for the
 *   owner to merge its pull request. Not under automatic merging: a heist GC
 *   merges by itself stays `perkins` until it is merged.
 * - `merged`: its pull request is merged.
 * - `failed`: it stopped and will not finish by itself; `reason` in plain
 *   words.
 * - `held`: held by the owner or by GC, with why.
 */
export const BUILD_HEIST_STATES = ['planned', 'waiting', 'queued', 'working', 'perkins', 'ready', 'merged', 'failed', 'held'] as const;
export type BuildHeistState = (typeof BUILD_HEIST_STATES)[number];

/** Where several heists show as one (a requirement, a step, the plan), the
 * first state here that any of them is in: what needs the owner first
 * (failed, held, then a pull request waiting for their merge), then the
 * least advanced. */
export const BUILD_ATTENTION_ORDER: readonly BuildHeistState[] = ['failed', 'held', 'ready', 'planned', 'waiting', 'queued', 'working', 'perkins', 'merged'];

/** A heist's pull request, once it has one. */
export interface BuildPullRequest {
  readonly url: string;
  /** The number the host gives it (GitHub's #12, GitLab's !12); null when
   * GC does not know it. */
  readonly number: number | null;
}

export type BuildHeistStatus =
  | { readonly state: 'planned' }
  | { readonly state: 'waiting'; readonly on: readonly string[] }
  | { readonly state: 'queued' }
  | { readonly state: 'working' }
  | { readonly state: 'perkins' }
  | { readonly state: 'ready' }
  | { readonly state: 'merged' }
  | { readonly state: 'failed'; readonly reason: string }
  | { readonly state: 'held'; readonly by: 'owner' | 'gc'; readonly reason: string };

/** One heist of the build plan, by its key, as it stands now. */
export interface BuildHeistView {
  readonly key: string;
  readonly status: BuildHeistStatus;
  /** The Blueprint version it was handed over on; null while `planned`. */
  readonly approvedRevision: number | null;
  /** Its job, once one is dispatched; null before. */
  readonly jobId: string | null;
  /** Its pull request, once it has one (with Perkins, ready, merged, and a
   * failed or held heist that got that far); null before. */
  readonly pullRequest: BuildPullRequest | null;
}

/** What the status adds to the build view: every heist of the newest
 * version's build plan, in its order, and GC's lines Gru can quote. */
export interface BuildStatusFields {
  readonly heists: readonly BuildHeistView[];
  readonly lines: readonly string[];
}

/** A plan's build in a few numbers, for `GET /api/plans`, the PLANS band
 * and FOR YOU. Null for a plan with no build plan. */
export interface BuildSummary {
  readonly total: number;
  readonly merged: number;
  readonly ready: number;
  readonly failed: number;
  /** At least one heist was handed over. */
  readonly approved: boolean;
}

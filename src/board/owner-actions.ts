/**
 * Owner-action projection (FOR YOU board band, owner approval 2026-09-28):
 * the ONE evidence-bound derivation of "this PR/MR is genuinely ready for
 * the owner to review/merge" — computed server-side from durable ledger
 * state so every surface (board band, bell, future consumers) shares one
 * authoritative answer instead of a browser heuristic.
 *
 * Readiness is a CONJUNCTION of exact-head facts, each already durable:
 *   - the job is `in-review` with a recorded PR/MR URL (https only), and
 *     that URL parses as a change on a host this service supports;
 *   - an observation recorded for that same provider exists — for GitHub a
 *     `github.branch-state` whose `pr_url` is exactly the recorded PR, for
 *     GitLab the newest `gitlab.mr-observed` read, recorded by a review
 *     round or by the GitLab signal poll (see below) — and its identity
 *     names the link's host/project/change;
 *   - that observation says the change is explicitly OPEN, NOT merged, and
 *     proved mergeable `clean` (conflicts, required gates, and an
 *     unproven/absent mergeability fail closed);
 *   - CI was observed GREEN at exactly the observed head sha (a carried
 *     forward conclusion for a moved head never qualifies); OR, on GitHub
 *     only, the head runs NO checks at all, as an observed fact: no check
 *     run was ever observed at that head, and a `github.head-checks` read
 *     taken after the newest round's approval found zero check runs and
 *     zero commit statuses, each against GitHub's own total, no older than
 *     two re-read periods; where the head declares GC's full verify
 *     command, GC's newest full run at that head passed
 *     (src/dispatch/head-checks.ts). The row then says which: GC's full
 *     test run passed, or nothing was run;
 *   - the job's NEWEST review round is `verdict-posted` with verdict
 *     `approved` and its frozen `targetRef` equals that same sha — an
 *     approved round for an older head, an aborted or pending newer round,
 *     or `changes-requested` never qualifies.
 *
 * Anything missing, stale, moved, or failing renders NO row (fail closed).
 * Nothing here infers authority from PR titles, check names, or
 * notification prose: display data is never execution authority.
 *
 * Provider attribution comes from the job's own link, never from which
 * event happens to exist: a GitLab MR link is certified only by a GitLab
 * observation, a GitHub PR link only by a GitHub observation.
 *
 * GitLab freshness: the GitLab signal poll (#568) reads a live lane's merge
 * request once per `[silas] poll_interval_ms` tick and re-records an
 * unchanged observation once it is older than `GITLAB_EVIDENCE_MAX_AGE_MS`,
 * so a lane the poll is succeeding on does not stay aged out (the refresh
 * lands at the next tick, so the row can be withheld for up to one interval
 * past the bound), while a poll that stopped (or a recorded read failure)
 * does withhold the row. That bound is evidence
 * freshness, not owner escalation: the row simply stops rendering, and the
 * next read retires it. A newer `gitlab.mr-read-failed` supersedes an older
 * observation, exactly as the freeze-time binding refuses to fall back to an
 * older success.
 */

import {
  BRANCH_STATE_EVENT,
  parseGitHubPrUrl,
  readBranchState,
  type GitHubPollLedger,
  type NormalizedBranchState,
} from '../dispatch/github-poll.js';
import { parseGitLabMrLink } from '../dispatch/review-path.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from '../dispatch/gitlab-poll.js';
import {
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  gitlabPipelineCiState,
  readGitLabMrObservation,
  type ChangeMergeability,
} from '../review-inputs/ci-evidence.js';
import type { LedgerApi } from '../ledger/api.js';
import type { TestChecklistView } from '../game/checklist-types.js';
import { readNoChecksProof, type NoChecksProof, type NoChecksProofLedger } from '../dispatch/head-checks.js';

/** How old a GitLab observation may be and still certify readiness: a record
 * older than this can no longer speak for a merge, close or re-run that
 * happened since. The GitLab signal poll keeps it fresh (#568) and owns the
 * value; it is re-exported here for this module's readers. Duration, never
 * escalation: the row stops rendering. */
export { GITLAB_EVIDENCE_MAX_AGE_MS };

/** The ledger slice the evidence reader needs (the engine's LedgerApi
 * satisfies it; tests inject a stub). */
export type BranchEvidenceLedger = Pick<GitHubPollLedger, 'latestJobEvent'>;

/** One durable branch-state observation plus WHEN it was recorded — the
 * projection surfaces the stamp so the row can age honestly. */
export interface BranchEvidence {
  readonly state: NormalizedBranchState;
  readonly checkedAt: string;
  readonly seq: number;
}

/** Read the job's newest branch-state evidence; null when none is
 * recorded (no PR observation ever landed for this job). */
export function readBranchEvidence(ledger: BranchEvidenceLedger, jobId: string): BranchEvidence | null {
  const event = ledger.latestJobEvent(jobId, BRANCH_STATE_EVENT);
  if (event === null) return null;
  const state = readBranchState(ledger, jobId);
  // An event whose payload cannot parse back is not evidence — fail
  // closed (the poll re-observes on its next tick anyway).
  if (state === null) return null;
  return { state, checkedAt: event.ts, seq: event.seq };
}

export type OwnerProvider = 'github' | 'gitlab';

/** Where the normalized evidence came from (honest attribution, not
 * inference: the row names the observation it rests on). */
export type OwnerEvidenceSourceKind = 'github.branch-state' | 'gitlab.mr-observed';

/** One change's durable observation, provider-agnostic: the only shape the
 * readiness gate reads. */
export interface OwnerEvidence {
  readonly provider: OwnerProvider;
  /** Canonical https URL of the observed change. */
  readonly changeUrl: string;
  readonly sha: string;
  readonly open: boolean;
  readonly merged: boolean;
  readonly mergeable: ChangeMergeability;
  readonly ci: { readonly sha: string; readonly status: 'green' | 'pending' | 'failed' } | null;
  /** ISO stamp of the observation the row rests on. */
  readonly observedAt: string;
  readonly sourceKind: OwnerEvidenceSourceKind;
  /** The recording event's ledger seq. Absent only from evidence built
   * without its event (`githubEvidence`, the parity constructor). */
  readonly sourceSeq?: number;
}

/** The job slice the readiness rule consumes (JobView satisfies it; the
 * shape is structural so tests build plain objects). */
export interface OwnerPrJob {
  readonly id: string;
  readonly repo: string;
  readonly title: string;
  readonly status: string;
  readonly prUrl: string | null;
  readonly rounds: readonly {
    readonly status: string;
    readonly verdict: string | null;
    readonly targetRef: string | null;
  }[];
}

/** One owner-ready PR row (the snapshot's `ownerPrs` entry). */
export interface OwnerPrView {
  /** Stable row/action id: `owner-pr:{jobId}`. */
  readonly id: string;
  readonly jobId: string;
  readonly jobTitle: string;
  readonly repo: string;
  /** https PR/MR URL — the OPEN target, never an in-app merge. */
  readonly prUrl: string;
  /** The exact head sha every piece of evidence is bound to. */
  readonly sha: string;
  /** ISO stamp of the observation the row rests on. */
  readonly checkedAt: string;
  /** The code host the evidence came from. */
  readonly provider: OwnerProvider;
  /** PR media (docs/PR-MEDIA.md): the captures bound to `sha`, how many
   * older-head captures were superseded, and where the current ones stand
   * on the PR. Absent/null = no captures, or the feature is off. */
  readonly media?: OwnerPrMediaView | null;
  /** In a repository where GC merges code by itself (#712), why it did not
   * merge this head: what the row waits for. Absent/null otherwise. */
  readonly autoMergeNote?: string | null;
  /** The plan whose heist this pull request builds (#693 phase 3), as its
   * job row names it; absent for a job no plan made. */
  readonly plan?: { readonly id: string; readonly name: string };
  /** Issue #746: the frozen game test checklist (agent + owner checks);
   * absent for software jobs and older servers. */
  readonly testChecklist?: TestChecklistView | null;
  /** Present only when no checks run on this pull request (its readiness
   * rests on that observed fact instead of green checks): whether GC's full
   * test run passed at the head, or nothing was run because the head
   * declares no full verify command; and when the proof lapses unless GC
   * reads the head again. Absent on rows whose checks passed. */
  readonly noChecks?: { readonly testRun: 'passed' | 'not-run'; readonly validUntil: string };
}

/** One capture as the FOR YOU card lists it (bytes come from
 * `GET /api/media/<id>`; no store path ever leaves the server). */
export interface OwnerPrMediaItemView {
  readonly id: string;
  readonly kind: 'image' | 'video';
  readonly mediaType: string;
  readonly role: 'after' | 'before';
  readonly caption: string;
  readonly bytes: number;
  /** `gc` when GC's camera filmed it from the shot list, `minion` when the
   * minion submitted it. */
  readonly capturedBy: 'minion' | 'gc';
}

/** Whether the head owes media (owner ruling Q4) and where GC's camera
 * stands with the shot list (docs/PR-MEDIA.md, "When media is owed"). */
export interface OwnerPrMediaCoverageView {
  /** `owed`: the diff touches `[capture] paths` with no capture and no skip
   * reason; `skipped`: the shot list says why none is needed; `covered`: a
   * capture is bound to the head; `not-owed`: no capture path is touched;
   * `unknown`: owing could not be decided (`detail` says why). */
  readonly state: 'owed' | 'skipped' | 'covered' | 'not-owed' | 'unknown';
  readonly touched: number;
  /** The first touched paths (at most 10). */
  readonly paths: readonly string[];
  readonly skip: string | null;
  readonly camera: 'pending' | 'filming' | 'filmed' | 'failed' | 'unconfigured' | null;
  /** Why owing is unknown, a refused shot list, or the camera's latest
   * failure. */
  readonly detail: string | null;
}

/** Where the current captures stand on the PR/MR description. */
export interface OwnerPrMediaPublication {
  readonly state: 'published' | 'pending' | 'failed' | 'off';
  readonly at: string | null;
  readonly detail: string | null;
}

export interface OwnerPrMediaView {
  /** The head every listed capture is bound to (always the row's sha). */
  readonly headSha: string;
  readonly items: readonly OwnerPrMediaItemView[];
  /** Captures of earlier heads: superseded, never shown as current. */
  readonly superseded: number;
  /** Null when no capture is bound to the current head. */
  readonly publication: OwnerPrMediaPublication | null;
  /** Null when no coverage was recorded for the head. */
  readonly coverage: OwnerPrMediaCoverageView | null;
}

/** Only https URLs may become an OPEN link (fail closed otherwise). */
export function isSafeHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/** A recorded PR/MR link read as the change it names: the provider that
 * must have observed it, the identity its observation must repeat, and the
 * canonical URL an observation must describe. */
interface OwnerLink {
  readonly provider: OwnerProvider;
  readonly host: string;
  readonly project: string;
  readonly number: number;
  readonly url: string;
}

/** Parse the job's link with the shared provider parsers. A GitLab-shaped
 * link on an unsupported host (or any link neither parser accepts) names
 * no change this service can certify — no row, and no token anywhere. */
function ownerLink(prUrl: string): OwnerLink | null {
  const gitlab = parseGitLabMrLink(prUrl);
  if (gitlab !== null) {
    if (gitlab.kind !== 'supported') return null;
    return {
      provider: 'gitlab',
      host: gitlab.host,
      project: gitlab.project,
      number: gitlab.iid,
      url: `https://${gitlab.host}/${gitlab.project}/-/merge_requests/${gitlab.iid}`,
    };
  }
  const github = parseGitHubPrUrl(prUrl);
  if (github === null) return null;
  return {
    provider: 'github',
    host: github.host,
    project: `${github.owner}/${github.repo}`,
    number: github.number,
    url: `https://${github.host}/${github.owner}/${github.repo}/pull/${github.number}`,
  };
}

/** The GitHub observation normalized to the gate's shape. `clean` is the
 * poll's own `mergeable_state === 'clean'`; a null state (never observed
 * for this head) is `unknown`, anything else is `not-clean`. */
export function githubEvidence(state: NormalizedBranchState, checkedAt: string): OwnerEvidence {
  return {
    provider: 'github',
    changeUrl: state.prUrl ?? '',
    sha: state.sha ?? '',
    open: state.prOpen === true,
    merged: state.merged,
    mergeable: state.mergeableState === 'clean' ? 'clean' : state.mergeableState === null ? 'unknown' : 'not-clean',
    ci: state.ci === null ? null : { sha: state.ci.sha, status: state.ci.status },
    observedAt: checkedAt,
    sourceKind: 'github.branch-state',
  };
}

/** A GitLab MR's newest observation, normalized — but only while it is
 * fresh: the newest `mr-observed` or `mr-read-failed` by seq decides, and
 * a newer failure withholds rather than falling back to an older success. */
function readGitLabEvidence(
  ledger: BranchEvidenceLedger,
  jobId: string,
  link: OwnerLink,
  now: number,
): OwnerEvidence | null {
  const observed = ledger.latestJobEvent(jobId, GITLAB_MR_OBSERVED_EVENT);
  const failed = ledger.latestJobEvent(jobId, GITLAB_MR_READ_FAILED_EVENT);
  const newest = observed === null
    ? failed
    : failed === null || observed.seq > failed.seq ? observed : failed;
  if (newest === null) return null;
  const recordedAt = Date.parse(newest.ts);
  if (!Number.isFinite(recordedAt) || now - recordedAt > GITLAB_EVIDENCE_MAX_AGE_MS) return null;
  if (newest.kind !== GITLAB_MR_OBSERVED_EVENT) return null; // a newer failed read withholds
  const observation = readGitLabMrObservation(newest.payload);
  if (observation === null) return null;
  // Hosts compare case-insensitively (port included); project paths,
  // subgroups included, exactly; the MR iid exactly.
  if (
    observation.host.toLowerCase() !== link.host.toLowerCase() ||
    observation.project !== link.project ||
    observation.iid !== link.number
  ) {
    return null;
  }
  const pipeline = observation.headPipeline;
  const ciStatus = pipeline === null ? null : gitlabPipelineCiState(pipeline.status);
  return {
    provider: 'gitlab',
    changeUrl: link.url,
    sha: observation.headSha,
    open: observation.state === 'opened',
    merged: observation.state === 'merged',
    mergeable: observation.mergeable,
    ci: pipeline === null || ciStatus === null ? null : { sha: pipeline.sha, status: ciStatus },
    observedAt: newest.ts,
    sourceKind: 'gitlab.mr-observed',
    sourceSeq: newest.seq,
  };
}

/** Read the job's newest observation for the provider its link names.
 * Synchronous and ledger-only: a board snapshot never touches the network.
 * Null means no observation of that provider exists (fail closed). */
export function readOwnerEvidence(
  ledger: BranchEvidenceLedger,
  job: { readonly id: string; readonly prUrl: string | null },
  now: number,
): OwnerEvidence | null {
  if (job.prUrl === null) return null;
  const link = ownerLink(job.prUrl);
  if (link === null) return null;
  if (link.provider === 'gitlab') return readGitLabEvidence(ledger, job.id, link, now);
  const branch = readBranchEvidence(ledger, job.id);
  return branch === null ? null : { ...githubEvidence(branch.state, branch.checkedAt), sourceSeq: branch.seq };
}

/** CI counts as green-at-head only when observed at exactly that sha. */
function greenAtHead(ci: { readonly sha: string; readonly status: 'green' | 'pending' | 'failed' } | null, sha: string): boolean {
  return ci !== null && ci.sha === sha && ci.status === 'green';
}

/** The gate's answer: the row, or why there is none, in words Gru can
 * repeat to the owner. */
export type OwnerReadyStanding =
  | { readonly row: OwnerPrView; readonly why: null }
  | { readonly row: null; readonly why: string };

function notReady(why: string): OwnerReadyStanding {
  return { row: null, why };
}

/** The no-checks proof `ownerReadyPr` may rest on: read with
 * {@link readNoChecksProof}, or a function of the head sha the gate
 * observed (the proof is bound to exactly that head). */
export type NoChecksInput = NoChecksProof | ((sha: string) => NoChecksProof) | null;

/**
 * The one readiness gate, with its reason. Every condition must hold;
 * the first that does not is the answer's `why`.
 */
export function ownerReadyStandingOf(job: OwnerPrJob, evidence: OwnerEvidence | null, noChecks: NoChecksInput = null): OwnerReadyStanding {
  if (job.status !== 'in-review') return notReady(`the job is ${job.status}, not in review`); // blocked/parked/working = holds or not staged
  const prUrl = job.prUrl;
  if (prUrl === null || !isSafeHttpsUrl(prUrl)) return notReady('the job has no https pull request link');
  const link = ownerLink(prUrl);
  if (link === null) return notReady('the job\'s link names no pull request or merge request GC can check'); // no supported change behind the link
  if (evidence === null) return notReady('GC has no recorded read of the pull request'); // no durable observation — fail closed
  if (evidence.provider !== link.provider) return notReady('GC has no read of the pull request from its own host'); // attribution must match the link
  if (evidence.changeUrl !== link.url) return notReady('GC\'s newest read describes another pull request'); // evidence describes another change
  if (evidence.merged) return notReady('the pull request is merged'); // settled: only confirmed state clears
  if (!evidence.open) return notReady('the pull request is not open, or its state was never read'); // closed or status never observed — only an explicitly OPEN change qualifies
  const sha = evidence.sha;
  if (sha === '') return notReady('GC has not read the pull request\'s head');
  if (evidence.mergeable !== 'clean') return notReady('GitHub does not say the pull request can be merged cleanly'); // conflicts/blocked/unproven
  const round = job.rounds.at(-1) ?? null;
  if (round === null) return notReady('the pull request has no review round');
  if (round.status !== 'verdict-posted' || round.verdict !== 'approved' || round.targetRef !== sha) {
    return notReady('the newest review round is not an approval of this head'); // no head-bound approval as the newest verdict
  }
  let proof: Extract<NoChecksProof, { kind: 'proof' }> | null = null;
  if (!greenAtHead(evidence.ci, sha)) {
    // A head with check runs is decided by them: pending, failed or a moved
    // head withholds the row, as it always did.
    if (evidence.ci !== null) return notReady(evidence.ci.sha !== sha ? 'its checks were read for an older head' : `its checks are ${evidence.ci.status}`);
    // No check run observed at this head. Only GitHub can prove "none"
    // (GitLab is left as it was: a merge request with no pipeline gets no row).
    if (evidence.provider !== 'github') return notReady('no pipeline result is recorded at this head');
    const read = typeof noChecks === 'function' ? noChecks(sha) : noChecks;
    if (read === null) return notReady('no check result is recorded at this head');
    if (read.kind === 'none') return notReady(read.why);
    if (read.sha !== sha) return notReady('the no-checks read is for another head');
    proof = read;
  }
  const checkedAt = proof !== null && Date.parse(proof.at) > Date.parse(evidence.observedAt) ? proof.at : evidence.observedAt;
  return {
    row: {
      id: `owner-pr:${job.id}`,
      jobId: job.id,
      jobTitle: job.title,
      repo: job.repo,
      prUrl,
      sha,
      checkedAt,
      provider: evidence.provider,
      ...(proof === null ? {} : { noChecks: { testRun: proof.testRun, validUntil: proof.validUntil } }),
    },
    why: null,
  };
}

/**
 * The one readiness gate. Returns the row when EVERY condition holds,
 * else null — a missing row is a fail-closed "not ready", never an
 * error. Callers render nothing rather than guessing.
 */
export function ownerReadyPr(job: OwnerPrJob, evidence: OwnerEvidence | null, noChecks: NoChecksInput = null): OwnerPrView | null {
  return ownerReadyStandingOf(job, evidence, noChecks).row;
}

/** The reads the whole owner-ready gate makes: the evidence, the newest
 * round's events, the job's work revision, and for a head with no checks
 * the head-check read and GC's own full run. */
export type OwnerReadyLedger = BranchEvidenceLedger & NoChecksProofLedger & Pick<LedgerApi, 'latestRoundEvent' | 'workRevisionState'>;

/** A job as the whole gate reads it: its rounds carry their ids. */
export interface OwnerReadyJob extends OwnerPrJob {
  readonly rounds: readonly (OwnerPrJob['rounds'][number] & { readonly id: string })[];
}

/**
 * The whole "ready for the owner to merge" gate, the ONE rule FOR YOU's
 * ready-PR rows and a plan heist's `ready-to-merge` status share
 * (src/board/engine.ts, src/plans/build-status.ts): `ownerReadyPr` on the
 * job's evidence, after two review conditions on its newest round.
 */
export function ownerReadyRow(ledger: OwnerReadyLedger, job: OwnerReadyJob, now: number): OwnerPrView | null {
  return ownerReadyStanding(ledger, job, now).row;
}

/** {@link ownerReadyRow} with the reason when there is no row: what Gru is
 * told about the board, so it reports what FOR YOU shows. */
export function ownerReadyStanding(ledger: OwnerReadyLedger, job: OwnerReadyJob, now: number): OwnerReadyStanding {
  if (job.status !== 'in-review') return notReady(`the job is ${job.status}, not in review`);
  if (job.prUrl === null) return notReady('the job has no pull request link');
  // Stage-5 convergence: a delta round that posted READY still owes
  // the final whole-change pass. Until that whole-scope round closes
  // at this target, the delta approval is NOT owner-ready (the flag
  // survives a crash between the two rounds).
  const newest = job.rounds.at(-1);
  if (newest !== undefined) {
    // The pre-commit marker is the durable obligation (written before
    // the verdict commit), so an approved delta round can never be
    // owner-ready without it; the review-event field is a second,
    // post-commit disclosure.
    if (ledger.latestRoundEvent(newest.id, 'round.final-pass-required') !== null) return notReady('the approved round still owes its final whole-change pass');
    const review = ledger.latestRoundEvent(newest.id, 'round.perkins-review');
    const payload = review === null || typeof review.payload !== 'object' || review.payload === null
      ? null : review.payload as { readonly finalPassRequired?: unknown };
    if (payload?.finalPassRequired === true) return notReady('the approved round still owes its final whole-change pass');
  }
  // READY is bound to the REVIEWED requirements too (owner rules
  // 2026-10-08): an approved material correction pending delivery, or
  // one the approved round never froze, withholds the merge offer.
  const revision = ledger.workRevisionState(job.id);
  if (revision.required > revision.delivered) return notReady('an approved correction has not been delivered yet');
  if (revision.required > 0 && newest !== undefined) {
    const frozen = ledger.latestRoundEvent(newest.id, 'round.review-inputs-frozen');
    const acceptance = typeof frozen?.payload === 'object' && frozen.payload !== null
      ? (frozen.payload as { readonly acceptance?: { readonly version?: unknown } | null }).acceptance : undefined;
    const version = acceptance?.version;
    if (typeof version !== 'number' || version < revision.required) return notReady('the approved round did not review the newest approved correction');
  }
  return ownerReadyStandingOf(job, readOwnerEvidence(ledger, job, now), (sha) => readNoChecksProof(ledger, job.id, sha, now));
}

/**
 * What FOR YOU shows for one job's pull request, as one clause Gru is given
 * beside a READY verdict, so it reports the board and never guesses:
 * whether a ready-to-merge row shows now, and if not, why. `merging` says
 * whether GC is merging that head by itself (the board then hides the row).
 */
export function ownerReadyFact(
  ledger: OwnerReadyLedger & Pick<LedgerApi, 'getJob' | 'listRounds'>,
  jobId: string,
  now: number,
  merging: (jobId: string, sha: string) => boolean = () => false,
): string | null {
  const job = ledger.getJob(jobId);
  if (job === null) return null;
  const rounds = ledger.listRounds(jobId).map((round) => ({ id: round.id, status: round.status, verdict: round.verdict, targetRef: round.targetRef }));
  const standing = ownerReadyStanding(ledger, { id: job.id, repo: job.repo, title: job.title, status: job.status, prUrl: job.prUrl, rounds }, now);
  if (standing.row === null) return `FOR YOU shows no ready-to-merge row for it now: ${standing.why}`;
  if (merging(jobId, standing.row.sha)) return 'FOR YOU shows no ready-to-merge row for it now: GC is merging this head by itself';
  const basis = standing.row.noChecks === undefined
    ? 'its checks passed'
    : standing.row.noChecks.testRun === 'passed'
      ? 'no checks run on this pull request and GC\'s full test run passed'
      : 'no checks run on this pull request and no tests were run (no test command is set)';
  return `FOR YOU shows its ready-to-merge row now (${basis})`;
}

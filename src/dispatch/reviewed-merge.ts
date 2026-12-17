import type { EventRecord, LedgerApi, NotificationRecord } from '../ledger/api.js';
import { NotificationDecisionRefusal } from '../ledger/api.js';
import type { NotificationDecision } from '../ledger/notification-decision.js';
import { notificationIsDecided } from '../ledger/notification-decision.js';
import type { NotificationCenter } from '../notifications/center.js';
import { assertOwnerCardLanguage } from '../notifications/owner-language.js';
import { DEFAULT_BRANCH_CI_EVENT } from '../repos/default-branch-ci.js';
import {
  defaultGhRunner,
  GhApiError,
  ghApiJson,
  ghApiWriteJson,
  ghHttpStatus,
  GhTimeoutError,
  repoFullName,
  type GhCommandRunner,
  type RepoRef,
} from './github-poll.js';

/**
 * Issue #712: what a repository set to `"reviewed"` needs beyond #702's
 * conditions before GC merges code by itself, and what stops it.
 *
 * - **The main branch is green.** Every default-branch workflow's newest
 *   decisive run passed (#446's cursors). While one is red, no automatic merge
 *   in that repository happens, low-risk ones included; green lifts it. Such a
 *   pause is never a stop: a merge GC did not make cannot stop it for good.
 * - **One at a time.** Before the next merge, the checks on the previous
 *   automatic merge's commit must have passed. Nothing that ran there counts
 *   as passed ten minutes after the merge: a repository whose workflows do not
 *   run on the main branch, or not for those paths, is never held for ever.
 * - **Stops.** The checks on GC's own merge failing, or not deciding within an
 *   hour, an Undo, or a revert of a pull request GC merged stop the
 *   repository's automatic merges. A stop lasts until the owner answers
 *   "Start again" on FOR YOU, or until the repository's setting is no longer
 *   `"reviewed"` (a new setting is a new decision).
 *
 * Everything is recorded as ledger events, read synchronously in the merge
 * step's final check right before the merge request: a stop that lands while
 * GitHub is read holds.
 */

export const AUTO_MERGE_STOPPED_EVENT = 'merge.auto-stopped';
export const AUTO_MERGE_STARTED_EVENT = 'merge.auto-started';
/** The checks on one automatic merge's commit, decided once. */
export const AUTO_MERGE_MAIN_CHECKED_EVENT = 'merge.auto-main-checked';
/** How far the default branch has been read for reverts. */
export const AUTO_MERGE_REVERT_SCAN_EVENT = 'merge.auto-revert-scanned';
/** A repository's setting as GC last saw it, recorded when it changes. */
export const AUTO_MERGE_SETTING_EVENT = 'merge.auto-setting';
export const AUTO_MERGE_UNDO_REQUESTED_EVENT = 'merge.auto-undo-requested';
export const AUTO_MERGE_UNDO_OPENED_EVENT = 'merge.auto-undo-opened';
export const AUTO_MERGE_UNDO_FAILED_EVENT = 'merge.auto-undo-failed';
/** A head a stop holds: it waits, and GC looks at it again once the owner
 * starts GC again (one record per head and stop, for its FOR YOU note). */
export const AUTO_MERGE_HELD_EVENT = 'merge.auto-held';
/** A merge GC made that is no longer on the main branch (review F1): settled
 * by its stop, so the same loss never stops GC again. */
export const AUTO_MERGE_LOST_EVENT = 'merge.auto-lost';

/** The FOR YOU card of a stop (kind; its id adds the stop's seq). */
export const AUTO_MERGE_STOP_CARD = 'merge.auto-stopped';
export const AUTO_MERGE_START_AGAIN = 'start-again';
/** FEED notices: a repository now merges code by itself; an Undo's revert. */
export const AUTO_MERGE_REVIEWED_ON_NOTICE = 'merge.reviewed-on';
export const AUTO_MERGE_UNDO_NOTICE = 'merge.auto-undo';
/** The FEED row that a red workflow holds merges no more (review M3). */
export const AUTO_MERGE_RED_EXPIRED_NOTICE = 'merge.red-main-expired';
/** The FEED row of an Undo GitHub did not carry out: no revert exists. */
export const AUTO_MERGE_UNDO_FAILED_NOTICE = 'merge.auto-undo-missing';

/** A merge commit on which no check ran counts as passed this long after
 * the merge. */
export const NOTHING_RAN_AFTER_MS = 10 * 60 * 1000;
/** Checks on GC's merge that are still undecided this long after it stop
 * the repository. */
export const MAIN_CHECKS_LIMIT_MS = 60 * 60 * 1000;
/** How many of GC's merges in one repository a revert is looked for. */
export const REVERT_WATCHED_MERGES = 200;
/** The most of GC's newest merges whose late checks it keeps reading (review
 * M2): one merge at a time and an hour each keep the real number small. */
export const LATE_WATCHED_MERGES = 20;
/** How long after GC's newest merge each look asks whether it is still on
 * the main branch (review F1). */
export const LOST_MERGE_WATCH_MS = 7 * 24 * 60 * 60 * 1000;
/** How many commits one revert scan reads before it fails loud. */
export const REVERT_SCAN_MAX_COMMITS = 1000;

export type AutoMergeStopReason = 'undo' | 'reverted' | 'main_red_after_merge' | 'main_checks_undecided' | 'reverts_unreadable' | 'merge_dropped';

export const AUTO_MERGE_STOP_TEXT: Readonly<Record<AutoMergeStopReason, string>> = {
  undo: 'you pressed Undo on a pull request GC merged',
  reverted: 'a pull request GC merged was reverted',
  main_red_after_merge: 'the checks on the main branch failed on a merge GC made',
  main_checks_undecided: 'the checks on the main branch did not finish within an hour of a merge GC made',
  reverts_unreadable: 'GC could not read far enough back on the main branch to see whether a merge it made was reverted',
  merge_dropped: 'the main branch was rewritten, and a merge GC made is no longer on it',
};

/** The default branch moved on by more commits than one revert scan reads:
 * GC cannot tell whether one of its merges was reverted. */
export class RevertScanGapError extends GhApiError {
  /** `tip`: the branch's tip when the gap was found, where the next look
   * starts (review L3); null when GitHub did not say. */
  constructor(message: string, readonly total: number, readonly tip: string | null = null) {
    super(message);
    this.name = 'RevertScanGapError';
  }
}

/** One repository, as every #712 record names it: host, owner and name,
 * folded. */
export function repoKeyOf(repo: RepoRef): string {
  return `${repo.host}/${repo.owner}/${repo.repo}`.toLowerCase();
}

function payloadOf(event: EventRecord | null | undefined): Readonly<Record<string, unknown>> | null {
  const payload = event?.payload;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
}

type StopLedger = Pick<LedgerApi, 'listEventsByPayloadFieldNoCase' | 'latestEventByPayloadField'>;

/** The newest setting recorded for a managed repository, by its exact
 * managed name (two names that differ only in case are two repositories),
 * or null. */
export function latestSetting(ledger: StopLedger, repoName: string): EventRecord | null {
  return ledger.latestEventByPayloadField(AUTO_MERGE_SETTING_EVENT, 'repo_name', repoName);
}

/** Whether `stop` still stands: no "Start again" after it, and no new
 * setting for its repository since (a new setting is a new decision). */
function stopStands(ledger: StopLedger, stop: EventRecord): boolean {
  const payload = payloadOf(stop);
  const key = payload?.['repo_key'];
  if (typeof key !== 'string') return false;
  const started = ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_STARTED_EVENT, 'repo_key', key, 1)[0] ?? null;
  if (started !== null && started.seq > stop.seq) return false;
  const name = payload?.['repo_name'];
  const setting = typeof name === 'string' ? latestSetting(ledger, name) : null;
  return setting === null || setting.seq < stop.seq;
}

/** The repository's standing stop (its event), or null when it merges. */
export function currentStop(ledger: StopLedger, repo: RepoRef): EventRecord | null {
  const stopped = ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_STOPPED_EVENT, 'repo_key', repoKeyOf(repo), 1)[0] ?? null;
  return stopped !== null && stopStands(ledger, stopped) ? stopped : null;
}

/** The stop event `seq` names, while it still stands; null otherwise. */
export function standingStop(ledger: StopLedger & Pick<LedgerApi, 'getEvent'>, seq: number): EventRecord | null {
  const stop = ledger.getEvent(seq);
  return stop !== null && stop.kind === AUTO_MERGE_STOPPED_EVENT && stopStands(ledger, stop) ? stop : null;
}

/**
 * When the repository's newest stop was lifted ("Start again" or a new
 * setting), in ms; null when it was never stopped or still is. A head the
 * stop held counts its hour from then, not from when Perkins passed it.
 */
export function stopLiftedAt(ledger: StopLedger, repo: RepoRef): number | null {
  const stop = ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_STOPPED_EVENT, 'repo_key', repoKeyOf(repo), 1)[0] ?? null;
  if (stop === null || stopStands(ledger, stop)) return null;
  const started = ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_STARTED_EVENT, 'repo_key', repoKeyOf(repo), 1)[0] ?? null;
  const name = payloadOf(stop)?.['repo_name'];
  const setting = typeof name === 'string' ? latestSetting(ledger, name) : null;
  const lifts = [started, setting].filter((event): event is EventRecord => event !== null && event.seq > stop.seq).map((event) => Date.parse(event.ts));
  const times = lifts.filter((time) => Number.isFinite(time));
  return times.length === 0 ? null : Math.min(...times);
}

/** How long a red workflow with no newer run holds merges (review M3). */
export const RED_MAIN_LIMIT_MS = 7 * 24 * 60 * 60 * 1000;

/** A red workflow that holds merges no more: its last run is older than
 * {@link RED_MAIN_LIMIT_MS} and nothing newer ran. */
export interface ExpiredRedWorkflow {
  readonly workflowId: string;
  readonly runId: string;
  readonly workflow: string;
}

/**
 * The repository's red default-branch workflow, from #446's newest cursor per
 * workflow that a push started (host, owner and repository compared with case
 * folded), or null when none counts. A manual or scheduled run neither holds
 * merges nor hides or clears a push run's result (a cursor from before #446
 * recorded the trigger counts as a push). A red workflow with no newer run counts for at most
 * {@link RED_MAIN_LIMIT_MS}; `expired` names those that count no more.
 */
export function redMainWorkflow(
  ledger: Pick<LedgerApi, 'latestEventsPerPayloadGroup'>,
  repo: RepoRef,
  now: number,
): { readonly red: { readonly workflow: string; readonly sha: string } | null; readonly expired: readonly ExpiredRedWorkflow[] } {
  // #446 groups by its scope, which keeps the origin URL's case: fold it
  // here, so an older cursor under another case never outlives a newer one.
  const newest = new Map<string, EventRecord>();
  // Each workflow's newest run a push started (review L-a): a newer manual
  // or scheduled run neither hides nor clears it.
  for (const cursor of ledger.latestEventsPerPayloadGroup(DEFAULT_BRANCH_CI_EVENT, 'repo', repoFullName(repo), 'scope', { field: 'event', values: ['push'] })) {
    const payload = payloadOf(cursor);
    if (payload === null) continue;
    if (typeof payload['host'] === 'string' && payload['host'].toLowerCase() !== repo.host.toLowerCase()) continue;
    const key = String(payload['workflow_id'] ?? payload['scope']).toLowerCase();
    const seen = newest.get(key);
    if (seen === undefined || seen.seq < cursor.seq) newest.set(key, cursor);
  }
  let red: { readonly workflow: string; readonly sha: string } | null = null;
  const expired: ExpiredRedWorkflow[] = [];
  for (const [key, cursor] of [...newest.entries()].sort(([, a], [, b]) => a.seq - b.seq)) {
    const payload = payloadOf(cursor)!;
    if (payload['verdict'] !== 'red') continue;
    const workflow = typeof payload['workflow'] === 'string' ? payload['workflow'].slice(0, 120) : 'a workflow';
    const created = typeof payload['created_at'] === 'string' ? Date.parse(payload['created_at']) : Number.NaN;
    const ranAt = Number.isFinite(created) ? created : Date.parse(cursor.ts);
    if (now - ranAt >= RED_MAIN_LIMIT_MS) {
      expired.push({ workflowId: key, runId: String(payload['run_id'] ?? cursor.seq), workflow });
      continue;
    }
    red ??= { workflow, sha: typeof payload['sha'] === 'string' ? payload['sha'] : '' };
  }
  return { red, expired };
}

/** One automatic merge GC made, as its record says. */
export interface RecordedAutoMerge {
  readonly seq: number;
  readonly at: number;
  readonly jobId: string | null;
  readonly pr: number;
  readonly head: string;
  readonly mergeCommit: string | null;
  readonly url: string | null;
  /** The pull request's title, when the merge recorded it. */
  readonly title?: string;
  /** The branch it went into, when the merge recorded it. */
  readonly branch?: string;
}

function recordedMerge(event: EventRecord): RecordedAutoMerge | null {
  const payload = payloadOf(event);
  const pr = payload?.['pr'];
  const head = payload?.['head'];
  if (payload === null || typeof pr !== 'number' || typeof head !== 'string') return null;
  const commit = payload['merge_commit_sha'];
  const at = Date.parse(event.ts);
  return {
    seq: event.seq,
    at: Number.isFinite(at) ? at : 0,
    jobId: event.jobId,
    pr,
    head: head.toLowerCase(),
    mergeCommit: typeof commit === 'string' && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(commit) ? commit.toLowerCase() : null,
    url: typeof payload['url'] === 'string' ? payload['url'] : null,
    ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
    ...(typeof payload['branch'] === 'string' && payload['branch'] !== '' ? { branch: payload['branch'] } : {}),
  };
}

/** GC's automatic merges in one repository, newest first. */
export function recordedAutoMerges(
  ledger: Pick<LedgerApi, 'listEventsByPayloadFieldNoCase'>,
  mergedKind: string,
  repo: RepoRef,
  limit: number,
): readonly RecordedAutoMerge[] {
  return ledger.listEventsByPayloadFieldNoCase(mergedKind, 'repo', repoFullName(repo), limit)
    .map(recordedMerge)
    .filter((merge): merge is RecordedAutoMerge => merge !== null);
}

/** What the checks on a merge commit say, as the merge step reads them. */
export type MainChecksOutcome = 'passed' | 'nothing_ran' | 'failed' | 'undecided';

/**
 * Decide the checks on an automatic merge's commit, or null to wait: green
 * passed; a failure failed; nothing that ran and passed (no check, or only
 * skipped and neutral ones) counts as passed {@link NOTHING_RAN_AFTER_MS}
 * after the merge; checks still running, or an answer GC could not read
 * whole, decide as undecided {@link MAIN_CHECKS_LIMIT_MS} after it.
 */
export function mainChecksOutcome(
  ci: 'green' | 'pending' | 'failed' | 'none' | 'unreadable',
  sinceMergeMs: number,
): MainChecksOutcome | null {
  if (ci === 'green') return 'passed';
  if (ci === 'failed') return 'failed';
  if (ci === 'none') return sinceMergeMs >= NOTHING_RAN_AFTER_MS ? 'nothing_ran' : null;
  return sinceMergeMs >= MAIN_CHECKS_LIMIT_MS ? 'undecided' : null;
}

/** GitHub refused to revert a pull request, for a reason it named: no revert
 * was opened. `sentence` says why, for the owner. */
export class RevertRefusedError extends GhApiError {
  readonly sentence: string;

  constructor(label: string, sentence: string) {
    super(`${label}: ${sentence}`);
    this.name = 'RevertRefusedError';
    this.sentence = sentence;
  }
}

/**
 * What GitHub said when a call failed, in its own words (review L-e): the
 * line gh printed from GitHub's answer, without gh's prefix, the HTTP code or
 * a documentation link; null when GitHub said nothing GC can quote (gh did
 * not run, the answer came too late, or it could not be read).
 */
export function githubSentence(error: unknown): string | null {
  if (error instanceof RevertRefusedError) return error.sentence;
  if (!(error instanceof GhApiError) || error instanceof GhTimeoutError || error.causeText === null) return null;
  // Only an answer gh got from GitHub: gh ran and exited with an error.
  if (!/ exited \d+: /u.test(error.message)) return null;
  const line = error.causeText.split('\n').map((part) => part.trim()).find((part) => part !== '') ?? '';
  let sentence = line.replace(/^(?:gh: |GraphQL: |HTTP \d{3}: )/u, '');
  for (let before = ''; before !== sentence;) {
    before = sentence;
    sentence = sentence.replace(/\s*\((?:HTTP \d{3}|https?:\/\/[^)\s]*|[A-Za-z][\w.]*)\)\s*$/u, '').trim();
  }
  return sentence === '' ? null : sentence.slice(0, 200);
}

/** Whether a failed revert request left no revert behind for sure: GitHub
 * refused it in an answer GC read. A late answer, one that could not be
 * read, or GitHub's own fault (5xx) may have opened one anyway. */
export function revertSurelyMissing(error: unknown): boolean {
  if (error instanceof RevertRefusedError) return true;
  const status = ghAnswerStatus(error);
  return githubSentence(error) !== null && (status === null || status < 500);
}

/** The HTTP status of GitHub's answer to a failed gh call, null when it named
 * none: gh names it as `… (HTTP 404)` or `HTTP 404: …`. */
export function ghAnswerStatus(error: unknown): number | null {
  const leading = error instanceof GhApiError && error.causeText !== null ? /^HTTP (\d{3}):/mu.exec(error.causeText) : null;
  return ghHttpStatus(error) ?? (leading === null ? null : Number(leading[1]));
}

/** Whether a merge GC made was found gone from the main branch (review F1). */
export function mergeLost(ledger: Pick<LedgerApi, 'latestEventByPayloadField'>, merge: RecordedAutoMerge): boolean {
  return ledger.latestEventByPayloadField(AUTO_MERGE_LOST_EVENT, 'merged_seq', String(merge.seq)) !== null;
}

/**
 * Whether the owner already answered a stop for this same cause with "Start
 * again" or a new setting (review exception in 3): a stop whose follow-up
 * write was cut off is not asked a second time. Only stops that name a pull
 * request compare; Undo always stops.
 */
export function stopAnswered(
  ledger: StopLedger & Pick<LedgerApi, 'getEvent'>,
  repo: RepoRef,
  reason: AutoMergeStopReason,
  detail: Readonly<Record<string, string | number>>,
): boolean {
  if (reason === 'undo' || detail['pull_request'] === undefined) return false;
  const same = (payload: Readonly<Record<string, unknown>> | null): boolean => payload !== null && payload['reason'] === reason &&
    ['pull_request', 'merge_commit', 'revert_commit'].every((field) => payload[field] === detail[field]);
  return ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_STOPPED_EVENT, 'repo_key', repoKeyOf(repo), 50)
    .some((stop) => same(payloadOf(stop)) && !stopStands(ledger, stop));
}

/** The recorded outcome of the checks on one automatic merge, or null. */
export function recordedMainChecks(ledger: Pick<LedgerApi, 'latestEventByPayloadField'>, merge: RecordedAutoMerge): MainChecksOutcome | null {
  const result = payloadOf(ledger.latestEventByPayloadField(AUTO_MERGE_MAIN_CHECKED_EVENT, 'merged_seq', String(merge.seq)))?.['result'];
  return result === 'passed' || result === 'nothing_ran' || result === 'failed' || result === 'undecided' ? result : null;
}

/** One commit on the default branch: its id and message. */
export interface BranchCommit {
  readonly sha: string;
  readonly message: string;
}

/**
 * The first merge among `merges` that one of `commits` reverts: git's
 * "This reverts commit <id>" naming its merge commit or head, GitHub's
 * revert branch `revert-<number>-…`, or GitHub's revert text
 * "Reverts <owner>/<repo>#<number>".
 */
export function revertedMerge(
  commits: readonly BranchCommit[],
  merges: readonly RecordedAutoMerge[],
  repo: RepoRef,
): { readonly merge: RecordedAutoMerge; readonly commit: string } | null {
  const fullName = repoFullName(repo).toLowerCase();
  for (const commit of commits) {
    const message = commit.message;
    const ids = [...message.matchAll(/This reverts commit ([0-9a-f]{7,64})/giu)].map((match) => match[1]!.toLowerCase());
    const branchNumbers = [...message.matchAll(/(?:^|[\s/:])revert-(\d+)-/gmu)].map((match) => Number(match[1]));
    const named = [...message.matchAll(/Reverts ([\w.-]+\/[\w.-]+)#(\d+)/gu)]
      .filter((match) => match[1]!.toLowerCase() === fullName)
      .map((match) => Number(match[2]));
    // A revert squash-merged with its title only: `Revert "<title>" (#N)`
    // (review L2), matched against the titles of GC's own merges.
    const titled = /^Revert "(.+)"(?: \(#\d+\))?$/u.exec((message.split('\n', 1)[0] ?? '').trim())?.[1] ?? null;
    for (const merge of merges) {
      const byId = ids.some((id) => (merge.mergeCommit?.startsWith(id) ?? false) || merge.head.startsWith(id));
      const byTitle = titled !== null && merge.title !== undefined && merge.title.trim() === titled.trim();
      if (byId || byTitle || branchNumbers.includes(merge.pr) || named.includes(merge.pr)) return { merge, commit: commit.sha };
    }
  }
  return null;
}

// ------------------------------------------------------------------
// The stop card
// ------------------------------------------------------------------

export function stopCardId(stopSeq: number): string {
  return `${AUTO_MERGE_STOP_CARD}:${stopSeq}`;
}

/** The stop card's typed decision. Its only answer starts GC again; doing
 * nothing keeps the repository stopped. */
export function stopDecision(repoName: string, reason: AutoMergeStopReason): NotificationDecision {
  return {
    question: `Should GC start merging by itself in ${repoName} again?`,
    context:
      `GC stopped merging by itself in ${repoName}: ${AUTO_MERGE_STOP_TEXT[reason]}. ` +
      'Until you answer, GC merges nothing there by itself, low-risk pull requests included: they wait, and you can merge them ' +
      'yourself. Once you answer, GC looks at those still open again.',
    recommendation: 'Look at what went wrong first. Start again once the main branch is green and you trust the change that caused it.',
    recommendedOption: AUTO_MERGE_START_AGAIN,
    ifNothing: `If you do nothing, GC stays stopped in ${repoName} and you merge every pull request there yourself.`,
    reservedClass: 'merge',
    whyNotDelegable: 'Who merges pull requests is your call; Gru and Silas never decide it for you.',
    options: [
      {
        id: AUTO_MERGE_START_AGAIN,
        label: 'Start again',
        consequence: `GC merges by itself in ${repoName} again, under the same rules. A pull request behind the main branch, as one is after a revert merges, must be updated first.`,
      },
    ],
    discussion: false,
  };
}

export type StopLedgerWrites = Pick<
  LedgerApi,
  | 'appendCustomEvent' | 'listEventsByPayloadFieldNoCase' | 'latestEventByPayloadField' | 'getNotification' | 'getEvent' | 'listNotifications'
  | 'resolveOwnerDecision' | 'withdrawOwnerProposal'
>;

/** Record a stop and ask the owner on FOR YOU. A repository already stopped
 * keeps its first stop (and card). */
export function recordStop(
  ledger: StopLedgerWrites,
  notifications: Pick<NotificationCenter, 'post'>,
  input: {
    readonly repo: RepoRef;
    readonly repoName: string | null;
    readonly reason: AutoMergeStopReason;
    readonly detail: Readonly<Record<string, string | number>>;
  },
): EventRecord {
  const standing = currentStop(ledger, input.repo);
  if (standing !== null) return standing;
  const event = ledger.appendCustomEvent({
    kind: AUTO_MERGE_STOPPED_EVENT,
    payload: {
      repo_key: repoKeyOf(input.repo), repo: repoFullName(input.repo), repo_name: input.repoName, reason: input.reason,
      why: AUTO_MERGE_STOP_TEXT[input.reason], ...input.detail,
    },
  }) as EventRecord;
  postStopCard(ledger, notifications, event);
  return event;
}

const STOP_PAYLOAD_FIELDS = new Set(['repo_key', 'repo', 'repo_name', 'reason', 'why']);

/**
 * Post a standing stop's card unless it has one (review M1: a stop never
 * stands without its card). The repository's name never decides whether the
 * card can be posted: a name the owner-language check refuses moves out of
 * the title and question into the detail.
 */
export function postStopCard(
  ledger: Pick<LedgerApi, 'getNotification'>,
  notifications: Pick<NotificationCenter, 'post'>,
  stop: EventRecord,
): void {
  if (ledger.getNotification(stopCardId(stop.seq)) !== null) return;
  const payload = payloadOf(stop);
  const reason = payload?.['reason'];
  if (payload === null || typeof reason !== 'string' || !(reason in AUTO_MERGE_STOP_TEXT)) {
    throw new Error(`automatic merge: stop ${stop.seq} carries no reason GC knows, so its card cannot be written`);
  }
  const why = AUTO_MERGE_STOP_TEXT[reason as AutoMergeStopReason];
  const named = typeof payload['repo_name'] === 'string' ? payload['repo_name'] : String(payload['repo']);
  const card = (shown: string): { readonly title: string; readonly decision: NotificationDecision } => ({
    title: `GC stopped merging by itself in ${shown}`,
    decision: stopDecision(shown, reason as AutoMergeStopReason),
  });
  let chosen = card(named);
  let nameLine: readonly string[] = [];
  try {
    assertOwnerCardLanguage(AUTO_MERGE_STOP_CARD, chosen.title, chosen.decision);
  } catch {
    chosen = card('this repository');
    nameLine = [`Repository: ${named} (${String(payload['repo'])})`];
  }
  notifications.post({
    id: stopCardId(stop.seq),
    kind: AUTO_MERGE_STOP_CARD,
    routing: 'needs-owner',
    severity: 'error',
    title: chosen.title,
    detail: [
      ...nameLine,
      `Why: ${why}.`,
      ...Object.entries(payload).filter(([key]) => !STOP_PAYLOAD_FIELDS.has(key)).map(([key, value]) => `${key.replaceAll('_', ' ')}: ${String(value)}`),
      'A new line for the repository under [merge.repos] in config.toml (then gru restart) also ends this stop: ' +
        '"off" means GC merges nothing there by itself; "low-risk" means it merges only documentation, tests or text people read (with Perkins\'s confirmation) there by itself.',
    ].join('\n'),
    decision: chosen.decision,
  });
}

function openStopCards(ledger: Pick<LedgerApi, 'listNotifications'>): readonly NotificationRecord[] {
  const cards: NotificationRecord[] = [];
  for (let offset = 0; ; offset += 500) {
    const page = ledger.listNotifications({ unackedOnly: true, routing: 'needs-owner', limit: 500, offset });
    cards.push(...page.filter((card) => card.kind === AUTO_MERGE_STOP_CARD));
    if (page.length < 500) return cards;
  }
}

/**
 * Carry out the open stop cards, once per pass: "Start again" lifts the
 * stop and closes the card; a card whose stop no longer stands (a new
 * setting for its repository) is withdrawn unanswered.
 */
export function followStopCards(
  ledger: StopLedgerWrites,
  log: (msg: string, fields: Record<string, unknown>) => void,
): void {
  for (const card of openStopCards(ledger)) {
    const stop = ledger.getEvent(Number(card.id.slice(AUTO_MERGE_STOP_CARD.length + 1)));
    const payload = payloadOf(stop);
    const key = payload?.['repo_key'];
    const live = stop !== null && stop.kind === AUTO_MERGE_STOPPED_EVENT && stopStands(ledger, stop);
    if (notificationIsDecided(card) && card.decidedOption === AUTO_MERGE_START_AGAIN) {
      if (live && typeof key === 'string') {
        ledger.appendCustomEvent({
          kind: AUTO_MERGE_STARTED_EVENT,
          payload: { repo_key: key, repo: payload?.['repo'] ?? null, stop_seq: stop.seq, by: 'owner' },
        });
        log('automatic merge: the owner started a repository again', { repo: payload?.['repo'] ?? null });
      }
      try {
        ledger.resolveOwnerDecision(card.id, 'GC merges pull requests Perkins passed in this repository by itself again.', {
          credential: 'internal', declaredActor: null,
        });
      } catch (error) {
        if (!(error instanceof NotificationDecisionRefusal)) throw error;
        log('automatic merge: the stop card could not be closed', { card: card.id, error: error.message });
      }
      continue;
    }
    if (!live && !notificationIsDecided(card)) {
      ledger.withdrawOwnerProposal(card.id, 'The repository has a new merge setting, so this question is closed.');
      log('automatic merge: a stop lifted by a new setting', { card: card.id });
    }
  }
}

// ------------------------------------------------------------------
// GitHub: the default branch's commits, and GitHub's revert
// ------------------------------------------------------------------

/** The reads and the one write #712 adds (real one: {@link GhReviewedApi}). */
export interface GhReviewedPort {
  /** The commits on `branch` after `from` (oldest first), and its tip. Fails
   * loud past {@link REVERT_SCAN_MAX_COMMITS}. */
  commitsSince(input: { readonly repo: RepoRef; readonly from: string; readonly branch: string }): Promise<{
    readonly commits: readonly BranchCommit[];
    readonly tip: string;
  }>;
  /** Whether `sha` is on `branch` (the branch contains it). */
  onBranch(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<boolean>;
  /** Ask GitHub to open its revert pull request for a merged one (its
   * Revert button). */
  revertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<{ readonly number: number; readonly url: string }>;
  /** The newest commit on `branch`; null when GitHub did not say. */
  branchTip(input: { readonly repo: RepoRef; readonly branch: string }): Promise<string | null>;
  /**
   * For each GitHub Actions workflow whose run on `sha` was cancelled, the
   * next finished run of that workflow on a later commit of `branch` (review
   * L-b): `failed` when one failed, `pending` when one has none yet (or the
   * cancelled check was no Actions run), `passed` otherwise.
   */
  laterRunsVerdict(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<'passed' | 'failed' | 'pending'>;
  /** An open or merged pull request from a `revert-<number>-` branch (the
   * Revert button's), among the repository's newest; null when none. */
  findRevertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<FoundRevert | null>;
}

/** A revert pull request GitHub knows, and whether it was merged. */
export interface FoundRevert {
  readonly number: number;
  readonly url: string;
  readonly merged: boolean;
}

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** A finished workflow run that decides: it passed or it failed. Cancelled,
 * skipped and neutral runs decide nothing. */
const DECIDING_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'failure', 'timed_out', 'startup_failure']);

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export class GhReviewedApi implements GhReviewedPort {
  constructor(
    private readonly run: GhCommandRunner = defaultGhRunner(),
    private readonly binary = 'gh',
  ) {}

  async commitsSince(input: { readonly repo: RepoRef; readonly from: string; readonly branch: string }): Promise<{
    readonly commits: readonly BranchCommit[];
    readonly tip: string;
  }> {
    const label = `commits ${repoFullName(input.repo)} ${input.from.slice(0, 12)}...${input.branch}`;
    const commits: BranchCommit[] = [];
    let tip: string | null = null;
    for (let page = 1; page <= REVERT_SCAN_MAX_COMMITS / 100; page += 1) {
      const parsed = record(await ghApiJson(this.run, this.binary, label, input.repo.host,
        `repos/${input.repo.owner}/${input.repo.repo}/compare/${input.from}...${encodeURIComponent(input.branch)}?per_page=100&page=${page}`));
      const total = parsed?.['total_commits'];
      const list = parsed?.['commits'];
      if (parsed === null || typeof total !== 'number' || !Array.isArray(list)) throw new GhApiError(`${label}: the answer carries no commits list or total_commits`);
      if (total > REVERT_SCAN_MAX_COMMITS) {
        const tip = await this.branchTip(input);
        throw new RevertScanGapError(`${label}: ${total} commits since the last read, more than ${REVERT_SCAN_MAX_COMMITS}`, total, tip);
      }
      for (const entry of list) {
        const raw = record(entry);
        const sha = typeof raw?.['sha'] === 'string' ? raw['sha'].toLowerCase() : null;
        const message = record(raw?.['commit'])?.['message'];
        if (sha === null || !SHA.test(sha) || typeof message !== 'string') throw new GhApiError(`${label}: a commit could not be read`);
        commits.push({ sha, message });
      }
      if (commits.length >= total || list.length < 100) {
        if (commits.length !== total) throw new GhApiError(`${label}: read ${commits.length} of ${total} commits`);
        tip = commits.at(-1)?.sha ?? null;
        break;
      }
    }
    if (tip === null) {
      if (commits.length > 0) throw new GhApiError(`${label}: the commits did not end`);
      return { commits, tip: input.from.toLowerCase() };
    }
    return { commits, tip };
  }

  async branchTip(input: { readonly repo: RepoRef; readonly branch: string }): Promise<string | null> {
    const ref = record(await ghApiJson(this.run, this.binary, `tip ${repoFullName(input.repo)} ${input.branch}`, input.repo.host,
      `repos/${input.repo.owner}/${input.repo.repo}/git/ref/heads/${input.branch.split('/').map(encodeURIComponent).join('/')}`));
    const sha = record(ref?.['object'])?.['sha'];
    return typeof sha === 'string' && SHA.test(sha.toLowerCase()) ? sha.toLowerCase() : null;
  }

  async laterRunsVerdict(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<'passed' | 'failed' | 'pending'> {
    const label = `workflow runs ${repoFullName(input.repo)}@${input.sha.slice(0, 12)}`;
    const runsOf = async (path: string): Promise<readonly Readonly<Record<string, unknown>>[]> => {
      const list = record(await ghApiJson(this.run, this.binary, label, input.repo.host, `repos/${input.repo.owner}/${input.repo.repo}/${path}`))?.['workflow_runs'];
      if (!Array.isArray(list)) throw new GhApiError(`${label}: the answer carries no workflow_runs list`);
      return list.map((entry) => record(entry)).filter((entry): entry is Readonly<Record<string, unknown>> => entry !== null);
    };
    // When each workflow's run on the commit was cancelled.
    const cancelled = new Map<number, number>();
    for (const run of await runsOf(`actions/runs?head_sha=${input.sha}&per_page=100`)) {
      const created = typeof run['created_at'] === 'string' ? Date.parse(run['created_at']) : Number.NaN;
      if (run['conclusion'] !== 'cancelled' || typeof run['workflow_id'] !== 'number' || !Number.isFinite(created)) continue;
      cancelled.set(run['workflow_id'], Math.max(created, cancelled.get(run['workflow_id']) ?? created));
    }
    if (cancelled.size === 0) return 'pending';
    let verdict: 'passed' | 'pending' = 'passed';
    for (const [workflowId, after] of cancelled) {
      const runs = await runsOf(`actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(input.branch)}&status=completed&per_page=100`);
      const next = runs
        .filter((run) => typeof run['head_sha'] === 'string' && run['head_sha'].toLowerCase() !== input.sha.toLowerCase())
        .filter((run) => typeof run['conclusion'] === 'string' && DECIDING_CONCLUSIONS.has(run['conclusion']))
        .map((run) => ({ conclusion: run['conclusion'] as string, created: typeof run['created_at'] === 'string' ? Date.parse(run['created_at']) : Number.NaN }))
        .filter((run) => Number.isFinite(run.created) && run.created > after)
        .sort((left, right) => left.created - right.created)[0];
      if (next === undefined) verdict = 'pending';
      else if (next.conclusion !== 'success') return 'failed';
    }
    return verdict;
  }

  async onBranch(input: { readonly repo: RepoRef; readonly sha: string; readonly branch: string }): Promise<boolean> {
    const label = `${repoFullName(input.repo)} ${input.sha.slice(0, 12)} on ${input.branch}`;
    const parsed = record(await ghApiJson(this.run, this.binary, label, input.repo.host,
      `repos/${input.repo.owner}/${input.repo.repo}/compare/${input.sha}...${encodeURIComponent(input.branch)}?per_page=1`));
    const status = parsed?.['status'];
    if (status === 'ahead' || status === 'identical') return true;
    if (status === 'behind' || status === 'diverged') return false;
    throw new GhApiError(`${label}: the answer carries no comparison status`);
  }

  async findRevertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<FoundRevert | null> {
    const label = `reverts of ${repoFullName(input.repo)}#${input.number}`;
    const list = await ghApiJson(this.run, this.binary, label, input.repo.host,
      `repos/${input.repo.owner}/${input.repo.repo}/pulls?state=all&sort=created&direction=desc&per_page=100`);
    if (!Array.isArray(list)) throw new GhApiError(`${label}: the answer is not a list of pull requests`);
    for (const entry of list) {
      const raw = record(entry);
      const ref = record(raw?.['head'])?.['ref'];
      const number = raw?.['number'];
      const url = raw?.['html_url'];
      if (typeof ref !== 'string' || !ref.startsWith(`revert-${input.number}-`)) continue;
      if (typeof number !== 'number' || typeof url !== 'string' || !url.startsWith('https://')) continue;
      const merged = raw?.['merged_at'] !== null && raw?.['merged_at'] !== undefined;
      if (raw?.['state'] === 'open' || merged) return { number, url, merged };
    }
    return null;
  }

  async revertPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<{ readonly number: number; readonly url: string }> {
    if (!Number.isSafeInteger(input.number) || input.number < 1) throw new GhApiError(`revert: ${input.number} is not a pull request number`);
    const label = `revert ${repoFullName(input.repo)}#${input.number}`;
    const found = record(await ghApiWriteJson(this.run, this.binary, label, input.repo.host, 'POST', 'graphql', {
      query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequest(number: ${input.number}) { id merged } } }`,
      owner: input.repo.owner,
      name: input.repo.repo,
    }));
    const pull = record(record(record(found?.['data'])?.['repository'])?.['pullRequest']);
    const id = pull?.['id'];
    if (typeof id !== 'string' || id === '') throw new RevertRefusedError(label, 'GitHub knows no such pull request');
    if (pull?.['merged'] !== true) throw new RevertRefusedError(label, 'GitHub says the pull request is not merged');
    const made = record(await ghApiWriteJson(this.run, this.binary, label, input.repo.host, 'POST', 'graphql', {
      query: 'mutation($id: ID!) { revertPullRequest(input: { pullRequestId: $id }) { revertPullRequest { number url } } }',
      id,
    }));
    const revert = record(record(record(made?.['data'])?.['revertPullRequest'])?.['revertPullRequest']);
    const number = revert?.['number'];
    const url = revert?.['url'];
    if (typeof number !== 'number' || typeof url !== 'string' || !url.startsWith('https://')) {
      throw new GhApiError(`${label}: GitHub did not name the revert pull request it opened`);
    }
    return { number, url };
  }
}

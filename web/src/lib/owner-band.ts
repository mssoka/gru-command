/**
 * FOR YOU owner-band row model (owner approval 2026-09-28; decision-inbox
 * release 2026-10-11) — pure derivations so the band's honesty rules are
 * testable without a DOM.
 *
 * The band renders ONE authoritative pending-owner list:
 *   - decision rows: typed owner decisions (question, recommendation,
 *     options with consequences) the owner answers here; recording the
 *     choice never settles the row — follow-through stays distinct;
 *   - notice rows: owner-only notices whose action is outside the app
 *     (stop a process, fix a credential, restart); no fake Ack, no
 *     invented option — the row remains visible until its producer
 *     resolves it on evidence;
 *   - proposal rows: a pending Book of Lessons proposal, decided with
 *     Accept/Reject after reviewing it (never a plain Ack);
 *   - PR rows: the server-computed, evidence-bound `ownerPrs` projection
 *     (the browser never re-derives merge readiness);
 *   - plan rows: one per plan whose planner has cards waiting (#693 phase
 *     2), never one per card. Like PR rows they are a projection, not a
 *     notification: the row goes when the last card is answered, and it
 *     rings no bell.
 *
 * Ordering is deterministic (what still needs the owner first, then
 * answers awaiting follow-through; newest first and action id tiebreak
 * within each) and row
 * ids are stable across renders so focus, aria and tests address the same
 * control before and after a snapshot push. No text-based dedupe, no
 * grouping, no bulk actions, and never an action derived from prose.
 */

import { OWNER_NO_RECOMMENDATION_PREFIX, ownerNoticeGuidance, type OwnerNoticeGuidance } from '../../../src/notifications/owner-language.js';
import { LESSONS_PROPOSAL_KIND, type BoardSnapshot, type NotificationDecisionView, type NotificationView, type OwnerPrView, type PlanBoardView } from './board-protocol.js';
import type { PlanBoardSummary } from '../../../src/plans/board.js';
// The planner's working name lives in one place, the deck's state module.
import { PLANNER_NAME } from './plan-deck.js';
import { planBoardHref, planBuildHref, planConflictHref, planNameInText, planRoomHref, questionCount } from './plan-stage.js';

/** What the owner must actually do for a notice-only kind — structured copy,
 * never parsed out of notification prose (prose is display data, not
 * execution authority). The table lives beside the server-side write
 * boundary (src/notifications/owner-language.ts) so the same words the card
 * renders are the words the boundary requires; a notice carries no in-app
 * control. */
export { ownerNoticeGuidance };
export type { OwnerNoticeGuidance };

/** True for the explicit no-preference form, which the card renders without
 * the "Gru recommends:" prefix (a producer with no preference says so — it
 * never dresses that up as a recommendation). */
export function isNoRecommendation(recommendation: string): boolean {
  return recommendation.startsWith(OWNER_NO_RECOMMENDATION_PREFIX);
}

export interface KindOfAsk {
  readonly icon: string;
  readonly label: string;
}

/** Plain words for the reserved owner boundary a decision falls under
 * (`reservedClass`, validated at the server write boundary): the badge on
 * an owner card says what KIND of ask it is before the owner reads it. */
const KIND_OF_ASK: Readonly<Record<string, KindOfAsk>> = {
  merge: { icon: '🔀', label: 'Merge' },
  'authority-cost': { icon: '🔑', label: 'Access or cost' },
  destructive: { icon: '⚠️', label: 'Can’t be undone' },
  'scope-design': { icon: '🧭', label: 'Scope or design' },
  lessons: { icon: '📖', label: 'Lesson' },
};

/** The badge for a decision's reserved class; a class this build does not
 * know gets NO badge (never a guessed label). */
export function kindOfAsk(reservedClass: string): KindOfAsk | null {
  return Object.hasOwn(KIND_OF_ASK, reservedClass) ? (KIND_OF_ASK[reservedClass] ?? null) : null;
}

/** The option the producer marked as Gru's pick, or null. Only an id that
 * is one of the decision's own options counts — an id that matches nothing
 * (a decision whose options were replaced) marks no choice. */
export function recommendedOptionId(decision: NotificationDecisionView): string | null {
  const id = decision.recommendedOption ?? null;
  return id !== null && decision.options.some((option) => option.id === id) ? id : null;
}

/** A destructive or irreversible ask: the one kind whose card carries the
 * red edge as well as the badge. */
export function isDestructiveAsk(reservedClass: string): boolean {
  return reservedClass === 'destructive';
}

export interface OwnerDecisionRow {
  readonly kind: 'decision';
  readonly actionId: string;
  readonly ts: string;
  readonly notification: NotificationView;
  readonly decision: NotificationDecisionView;
}

export interface OwnerNoticeRow {
  readonly kind: 'notice';
  readonly actionId: string;
  readonly ts: string;
  readonly notification: NotificationView;
  readonly guidance: OwnerNoticeGuidance | null;
}

export interface OwnerPrRow {
  readonly kind: 'pr';
  readonly actionId: string;
  readonly ts: string;
  readonly pr: OwnerPrView;
}

/** BUILD's PR row says these three facts in plain words, and PLAN's band
 * line repeats them: a ready row whose checks passed. */
export const PR_READY_WORDS = ['Reviewed and approved', 'Checks are green', 'Can be merged'] as const;

/** The facts a ready row says, in plain words. A pull request that runs no
 * checks says so, and whether GC's full test run passed or nothing was run
 * (the repository sets no test command): never "Checks are green". */
export function prReadyWords(pr: Pick<OwnerPrView, 'noChecks'>): readonly string[] {
  const basis = pr.noChecks ?? null;
  if (basis === null) return PR_READY_WORDS;
  return [
    'Reviewed and approved',
    'No checks run on this pull request',
    basis.testRun === 'passed' ? 'GC\u2019s full test run passed' : 'No tests were run',
    'Can be merged',
  ];
}

/** The row's sentence on what "ready" rests on, for a pull request with no
 * checks; null for a row whose checks passed (its ticks say it). */
export function prReadyNote(pr: Pick<OwnerPrView, 'noChecks'>): string | null {
  const basis = pr.noChecks ?? null;
  if (basis === null) return null;
  return basis.testRun === 'passed'
    ? 'No checks run on this pull request. GC\u2019s full test run passed and Perkins found no blockers.'
    : 'No checks run on this pull request, and this repository sets no test command for GC, so nothing was run. Perkins found no blockers.';
}

/** A ready row that rests on "no checks run" stands only until its proof's
 * `validUntil` (two of the server's re-read periods). Past it the row is
 * not shown, even when no newer snapshot arrives (the server's poll
 * stopped reading: GitHub down, budget spent). A row whose checks passed
 * never lapses here. */
export function prRowLapsed(pr: Pick<OwnerPrView, 'noChecks'>, now: number): boolean {
  const basis = pr.noChecks ?? null;
  if (basis === null) return false;
  return !(now <= Date.parse(basis.validUntil));
}

/** `rows` without the ready rows that lapsed by `now` ({@link prRowLapsed}). */
export function liveOwnerRows<Row extends OwnerRow>(rows: readonly Row[], now: number): readonly Row[] {
  const live = rows.filter((row: OwnerRow) => !(row.kind === 'pr' && prRowLapsed(row.pr, now)));
  return live.length === rows.length ? rows : live;
}

/** When `rows` next change by the clock alone (the first millisecond a
 * shown no-checks row has lapsed), or null when none can. */
export function ownerRowsLapseAt(rows: readonly OwnerRow[]): number | null {
  let at: number | null = null;
  for (const row of rows) {
    if (row.kind !== 'pr') continue;
    const basis = row.pr.noChecks ?? null;
    if (basis === null) continue;
    const lapse = Date.parse(basis.validUntil) + 1;
    if (Number.isFinite(lapse) && (at === null || lapse < at)) at = lapse;
  }
  return at;
}

/** The evidence line's words for the checks at the head. */
export function prReadyChecksEvidence(pr: Pick<OwnerPrView, 'noChecks'>): string {
  const basis = pr.noChecks ?? null;
  if (basis === null) return 'CI green at that head';
  return basis.testRun === 'passed' ? 'no checks at that head · GC test run passed' : 'no checks at that head · no tests run';
}

/** What Accept and Reject do for a Book of Lessons proposal — static copy,
 * never parsed out of notification prose. */
export const LESSONS_PROPOSAL_CONSEQUENCE =
  'Accept writes these changes into the Book of Lessons. Reject discards them; those journal entries won’t be proposed again.';

/** A Book of Lessons proposal (owner decision 2026-10-07): reviewed and
 * decided here — it never closes on a plain Ack. */
export interface OwnerProposalRow {
  readonly kind: 'proposal';
  readonly actionId: string;
  readonly ts: string;
  readonly notification: NotificationView;
  readonly consequence: string;
}

/** A plan that waits for the owner, ONE row per plan: its planner has
 * cards waiting (#693 phase 2), opening the plan's question deck; or its
 * build plan is ready to approve (phase 3), opening the plan. */
export interface OwnerPlanRow {
  readonly kind: 'plan';
  readonly actionId: string;
  /** `questions`: cards wait for answers. `board`: a decision board waits
   * for the owner's choice (#745). `conflict`: a heist's conflict with the
   * plan waits for the owner's decision (one row per card). `build`: the
   * Blueprint is agreed and something of its build plan waits to be
   * approved. `agree`: the newest version is a draft GC says the owner can
   * agree on the Plan page (#808, `BuildSummary.agreeable`). `repository`:
   * GC could not create the plan's repository when the owner approved. */
  readonly reason: 'questions' | 'board' | 'conflict' | 'build' | 'agree' | 'repository';
  /** When the plan's oldest waiting card was asked, or when the plan last
   * changed for a ready build plan: the row's place in the band's
   * newest-first order. */
  readonly ts: string;
  readonly plan: PlanBoardView;
  /** "Margo has 4 questions on Pantry Pal"; "The build plan for Pantry Pal
   * is ready". */
  readonly headline: string;
  /** The conflict card's part label ("R3"), for its link's name. */
  readonly conflictLabel?: string;
  /** The waiting board's summary, for the board row (#745). */
  readonly board?: PlanBoardSummary;
  /** The plan's page, with its deck open for questions (`/plan/<id>?deck=1`). */
  readonly href: string;
  /** What it means for the owner, when GC says it in the row's own words. */
  readonly words?: string;
}

/** What waiting cards mean for the owner — static copy, as on the mock. */
export const PLAN_ROW_CONSEQUENCE = `Planning carries on with ${PLANNER_NAME}'s picks. The build plan waits for your answers.`;

/** What a ready build plan means for the owner. */
export const PLAN_BUILD_ROW_CONSEQUENCE = 'Nothing is built until you approve it. Read it, untick what should wait, then approve.';

/** What a draft to agree means for the owner (#808). */
export const PLAN_AGREE_ROW_CONSEQUENCE = 'Nothing is built until you agree it and then approve its build plan. Read it, then press Agree the Blueprint.';

/** A plan's newest version is a draft the owner can agree on the Plan page
 * now, as GC says (`BuildSummary.agreeable`; absent means no, and an
 * archived plan is never sent), with its build readable. */
export function blueprintToAgree(plan: PlanBoardView): boolean {
  return plan.build !== undefined && plan.build !== null && !plan.build.unreadable && plan.build.agreeable === true;
}

/** What a conflict card waiting means for the owner: the heist is held, not
 * merged, until they decide it. */
export const PLAN_CONFLICT_ROW_CONSEQUENCE = 'The heist is held until you decide it on the Plan page. The rest of the build goes on.';

/** What a waiting decision board means for the owner (#745), from the
 * summary's count of the heists approving it releases: the board's own
 * "it releases no heists" and the row never disagree. */
export function planBoardRowConsequence(releaseCount: number): string {
  if (releaseCount === 0) return 'Pick one option, add a note if you like, then approve it. Your choice is recorded; nothing starts.';
  return `Pick one option, add a note if you like, then approve once to release the ${releaseCount === 1 ? 'heist' : `${releaseCount} heists`} it names.`;
}

export type OwnerRow = OwnerDecisionRow | OwnerNoticeRow | OwnerPrRow | OwnerProposalRow | OwnerPlanRow;

/** A plan's build plan has something for the owner to approve now: the
 * Blueprint is agreed, no card waits, its build is readable, and the one
 * shared rule says so (`BuildSummary.approvable`; absent means no). */
export function buildPlanReady(plan: PlanBoardView): boolean {
  // A build GC can't read says nothing true about being ready.
  return plan.shape === 'agreed' && plan.openQuestions === 0 && plan.build !== undefined && plan.build !== null
    && !plan.build.unreadable && plan.build.total > 0 && plan.build.approvable === true;
}

/** The plan rows of a snapshot: one per plan with a card waiting, one per
 * open conflict card (#693 phase 6), one with a draft to agree (#808), and
 * one with a build plan ready to approve. A server that sends no plans (or
 * could not read them) gives none. */
export function ownerPlanRows(plans: readonly PlanBoardView[] | null | undefined): readonly OwnerPlanRow[] {
  return (plans ?? []).flatMap((plan): OwnerPlanRow[] => {
    const rows: OwnerPlanRow[] = [];
    let hasQuestions = false;
    const board = plan.boards?.[0] ?? null;
    // One row for a waiting decision board (#745): it stands for the plan's
    // questions, beside a questions row only while other cards wait too.
    if (board !== null) {
      hasQuestions = true;
      rows.push({
        kind: 'plan',
        actionId: `owner-plan-board:${plan.id}:${board.key}`,
        reason: 'board',
        ts: board.askedAt,
        plan,
        board,
        headline: `Choose an option on ${planNameInText(plan.name)}: ${board.question}`,
        href: planBoardHref(plan.id, board.key),
      });
    }
    const otherQuestions = plan.openQuestions - (board !== null ? 1 : 0);
    if (otherQuestions > 0 && plan.oldestWaitingAt !== null) {
      hasQuestions = true;
      rows.push({
        kind: 'plan',
        actionId: `owner-plan:${plan.id}`,
        reason: 'questions',
        ts: plan.oldestWaitingAt,
        plan,
        headline: board === null
          ? `${PLANNER_NAME} has ${questionCount(plan.openQuestions)} on ${planNameInText(plan.name)}`
          : `${PLANNER_NAME} has ${otherQuestions} more ${otherQuestions === 1 ? 'question' : 'questions'} on ${planNameInText(plan.name)}`,
        href: planRoomHref(plan.id, true),
      });
    }
    for (const conflict of plan.conflicts ?? []) {
      rows.push({
        kind: 'plan',
        actionId: `owner-plan-conflict:${plan.id}:${conflict.key}`,
        reason: 'conflict',
        ts: conflict.askedAt,
        plan,
        headline: `${planNameInText(plan.name)}: the plan and the code disagree about ${conflict.label}`,
        conflictLabel: conflict.label,
        href: planConflictHref(plan.id, conflict.key),
      });
    }
    // A draft GC says the owner can agree (#808): a card waiting keeps it
    // back on GC's side, but a board or a conflict card does not, and the
    // board itself says to agree first, so the row stands beside them.
    if (blueprintToAgree(plan)) {
      rows.push({
        kind: 'plan',
        actionId: `owner-plan-agree:${plan.id}`,
        reason: 'agree',
        ts: plan.updatedAt,
        plan,
        headline: `The Blueprint for ${planNameInText(plan.name)} waits for you to agree it`,
        href: planBuildHref(plan.id),
      });
    }
    // Cards waiting stand for the plan: the repository failure and the
    // build row wait until they are answered.
    if (hasQuestions) return rows;
    // Approved, and GC could not create its repository: nothing was handed
    // over, and the page offers Try again and another name.
    if (plan.repoFailure !== undefined && plan.repoFailure !== null) {
      return [...rows, {
        kind: 'plan',
        actionId: `owner-plan-repository:${plan.id}`,
        reason: 'repository',
        ts: plan.repoFailure.failedAt,
        plan,
        headline: `GC couldn't create ${plan.repoFailure.name} for ${planNameInText(plan.name)}`,
        href: planBuildHref(plan.id),
        // A command GC names is run from the Plan page, where it stands with Copy.
        words: `${plan.repoFailure.words.replace(/`[^`]*`/gu, 'the line on the Plan page')} Nothing was handed over.`,
      }];
    }
    if (buildPlanReady(plan)) {
      const change = plan.conflictChange?.revision === plan.blueprintRevision ? plan.conflictChange : null;
      rows.push({
        kind: 'plan',
        actionId: `owner-plan-build:${plan.id}`,
        reason: 'build',
        ts: plan.updatedAt,
        plan,
        headline: change === null
          ? `The build plan for ${planNameInText(plan.name)} is ready`
          : `Version ${change.revision} is ready: approve ${change.heistTitle}'s change`,
        href: planBuildHref(plan.id),
      });
    }
    return rows;
  });
}

/** Pending owner obligations, newest first (id tiebreak). The snapshot's
 * notification list already carries EVERY unacked needs-owner row — the
 * 30-row feed window never truncates the owner queue. */
export function ownerRows(snapshot: BoardSnapshot, now = Date.now()): readonly OwnerRow[] {
  const rows: OwnerRow[] = [];
  for (const notification of snapshot.notifications) {
    if (notification.routing !== 'needs-owner') continue;
    if (notification.ackedAt !== null || notification.resolvedAt !== null) continue;
    if (notification.kind === LESSONS_PROPOSAL_KIND) {
      rows.push({
        kind: 'proposal',
        actionId: `owner-proposal:${notification.id}`,
        ts: notification.ts,
        notification,
        consequence: LESSONS_PROPOSAL_CONSEQUENCE,
      });
      continue;
    }
    if (notification.decision !== null && notification.decision !== undefined) {
      rows.push({
        kind: 'decision',
        actionId: `owner-decision:${notification.id}`,
        ts: notification.ts,
        notification,
        decision: notification.decision,
      });
      continue;
    }
    // A needs-owner row without a typed decision is an owner notice (the
    // action is outside the app) — it never grows an invented control. A row
    // whose kind predates its guidance entry renders no guidance at all
    // rather than a generic sentence (the write boundary refuses new ones).
    rows.push({
      kind: 'notice',
      actionId: `owner-notice:${notification.id}`,
      ts: notification.ts,
      notification,
      guidance: ownerNoticeGuidance(notification.kind),
    });
  }
  for (const pr of snapshot.ownerPrs ?? []) {
    if (prRowLapsed(pr, now)) continue;
    rows.push({ kind: 'pr', actionId: pr.id, ts: pr.checkedAt, pr });
  }
  rows.push(...ownerPlanRows(snapshot.plans));
  // What still needs the owner comes first, newest first; answers Gru is
  // carrying out follow, newest first. The band shows a window of the first
  // rows, so an open question can never sit behind answered cards while the
  // header says it is waiting.
  const answeredLast = (row: OwnerRow): number => (isAnsweredRow(row) ? 1 : 0);
  return rows.sort(
    (left, right) =>
      answeredLast(left) - answeredLast(right) || right.ts.localeCompare(left.ts) || left.actionId.localeCompare(right.actionId),
  );
}

/** True for a decision the owner has ANSWERED: its row stays on the band
 * until the producer resolves it (follow-through stays distinct from the
 * choice), but the ball is with Gru — it no longer needs the owner. */
export function isAnsweredRow(row: OwnerRow): boolean {
  return row.kind === 'decision' && isAnsweredNotification(row.notification);
}

/** The same rule on a bare notification, for the surfaces that never build
 * rows (the bell badge, toasts): a typed decision with a recorded choice.
 * A row with no decision cannot be answered, whatever else it carries. */
export function isAnsweredNotification(notification: {
  readonly decision?: unknown;
  readonly decidedAt?: string | null;
}): boolean {
  return (
    notification.decision !== null &&
    notification.decision !== undefined &&
    notification.decidedAt !== null &&
    notification.decidedAt !== undefined
  );
}

/** The expander's words for the rows behind the window: what is still owed
 * and what is already answered are never lumped together as "pending". */
export function ownerHiddenLabel(hidden: readonly OwnerRow[]): string {
  const answered = hidden.filter(isAnsweredRow).length;
  return ownerHiddenWords(hidden.length - answered, answered);
}

/** The same words from the counts: PLAN's FOR YOU, whose answered rows are
 * the answers given on its page (owner ruling 2026-12-19: BUILD's window). */
export function ownerHiddenWords(owed: number, answered: number): string {
  if (owed > 0 && answered > 0) return `+${owed} older pending · +${answered} answered`;
  return owed > 0 ? `+${owed} older pending` : `+${answered} answered`;
}

export interface OwnerCounts {
  /** Rows that still need the owner: open decisions, notices, proposals,
   * ready PRs/MRs, and plans with cards waiting (one each, not per card). */
  readonly needsYou: number;
  /** Answered decisions Gru is carrying out. */
  readonly answered: number;
}

/** What the band header counts (owner pick 2026-11-20): an answered
 * decision keeps its row visible until its follow-through resolves, but it
 * is counted as Gru's work, never as something the owner still owes. */
export function ownerCounts(rows: readonly OwnerRow[]): OwnerCounts {
  const answered = rows.filter(isAnsweredRow).length;
  return { needsYou: rows.length - answered, answered };
}

/** The pending count shown in the band header and the section strip —
 * owed actions, not unseen rows, and not answers awaiting follow-through.
 * Opening the board or the bell never changes it. */
export function ownerPendingCount(snapshot: BoardSnapshot): number {
  return ownerCounts(ownerRows(snapshot)).needsYou;
}

/** What the FOR YOU pill says is waiting (owner look 2026-11-20):
 *   - `question`: something only the owner can answer or do — an open
 *     decision, an owner notice, a lesson proposal, or a plan's waiting
 *     cards;
 *   - `ready`: only good news is waiting — ready PRs/MRs and build plans
 *     ready to approve (and, at most, answers Gru is already carrying out);
 *   - `answered`: only answers awaiting Gru's follow-through;
 *   - `clear`: nothing. */
export type OwnerAttention = 'question' | 'ready' | 'answered' | 'clear';

export function ownerAttention(rows: readonly OwnerRow[]): OwnerAttention {
  if (rows.length === 0) return 'clear';
  const ready = (row: OwnerRow): boolean => row.kind === 'pr' || (row.kind === 'plan' && (row.reason === 'build' || row.reason === 'agree'));
  if (rows.some((row) => !ready(row) && !isAnsweredRow(row))) return 'question';
  return rows.some(ready) ? 'ready' : 'answered';
}

/** How many rows render before the "+N older" expander. Nothing is ever
 * dropped — the older pending tail lives behind the expander. */
export const OWNER_WINDOW_SIZE = 6;

export interface OwnerWindowView<Row = OwnerRow> {
  readonly rows: readonly Row[];
  readonly hidden: number;
}

/** BUILD's window, and PLAN's FOR YOU over the plan's rows. */
export function ownerWindow<Row = OwnerRow>(rows: readonly Row[], expanded: boolean, limit = OWNER_WINDOW_SIZE): OwnerWindowView<Row> {
  if (expanded || rows.length <= limit) return { rows, hidden: 0 };
  return { rows: rows.slice(0, limit), hidden: rows.length - limit };
}

/** The recorded option's label for the "decision recorded" line. Unknown
 * ids fall back to the raw id — a decided row NEVER renders as pending. */
export function decidedOptionLabel(decision: NotificationDecisionView, optionId: string | null | undefined): string {
  if (optionId === null || optionId === undefined) return 'decision recorded';
  return decision.options.find((option) => option.id === optionId)?.label ?? optionId;
}

/** OPEN PR targets: https only. A non-https prUrl renders no link (fail
 * closed) — the server already refuses to project them, this is the
 * browser-side guard against a malformed payload. */
export function safePrUrl(url: string): string | null {
  try {
    return new URL(url).protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Question-card links follow the same https-only rule as ownerPrs, plus no
 * credentials, no alternate port and no whitespace/control characters
 * (mirrors isHttpsUrlOrNull and the server's clean-URL guard). A payload
 * that breaks it renders no link. */
export function safeOwnerLinkUrl(url: string): string | null {
  for (const char of url) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || /\s/u.test(char)) return null;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.port === ''
      ? url
      : null;
  } catch {
    return null;
  }
}

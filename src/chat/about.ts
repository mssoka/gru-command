/**
 * What an owner message is about (FOR YOU "Ask Gru", 2026-12-20): the board
 * sends `about: { kind, id }` with the owner's words, and the server resolves
 * the FOR YOU row from that id alone. The card's facts Gru reads, and the
 * title on the bubble's chip, come from the ledger or the board's own
 * projection, never from text the browser sent. An id that names no open
 * owner row is refused by name before anything is logged or delivered.
 *
 * "Ask Gru about this step" on one of Gru's "How it works" drawings sends
 * `about: { kind: 'explainer', id, step }` the same way: the drawing and its
 * step are read from the ledger by id, and an unknown drawing or step is
 * refused by name.
 */

import type { ExplainerDocument } from '../explainers/explainer-doc.js';
import type { NotificationDecision } from '../ledger/notification-decision.js';
import { redactedText } from '../redaction.js';
import {
  MAX_ABOUT_TITLE_CHARS,
  type ChatAbout,
  type ChatAboutRef,
  type UserRefusalCode,
} from './frames.js';

/** Leads the facts block: service context, never the owner's own words. */
export const ABOUT_BLOCK_HEADER = '[FOR YOU card the owner is asking about · service context — not typed by the owner]';

/** Closes the facts block: the card's own answer stays the owner's, while
 * the words are an ordinary owner message ("none of these fits, do X
 * instead" is a real request; owner 2026-12-20). */
export const ABOUT_BLOCK_RULE =
  'The owner wrote this in chat about the card above. The card stays open and this message does not answer it: ' +
  'do not record one of its options for the owner. Otherwise these are the owner’s own words, to answer or act on ' +
  'like any message from them. If they want something the options do not offer, agree it in chat and, where the ' +
  'card allows it, attach the agreed options to the card.';

/** Leads the facts block of a question about a step of a drawing. */
export const EXPLAINER_BLOCK_HEADER = '[How it works step the owner is asking about · service context — not typed by the owner]';

/** Closes it: Gru drew what he read, so he answers from that, and a wrong
 * drawing is corrected by a new one (a posted drawing is never edited). */
export const EXPLAINER_BLOCK_RULE =
  'The owner is asking about this step of a How it works drawing you posted. Answer from what you read to draw it ' +
  '(the sources above), and read them again where the answer needs more than they said. If the drawing is wrong, say ' +
  'so plainly and post a corrected drawing: a new one, because a posted drawing is never edited. Otherwise these are ' +
  'the owner’s own words, to answer or act on like any message from them.';

export type ChatAboutResolution =
  | { readonly ok: true; readonly about: ChatAbout; readonly facts: string }
  | { readonly ok: false; readonly code: UserRefusalCode; readonly message: string };

/** The fields of a notification row the resolver reads (the ledger's
 * NotificationRecord has them). Structural, so the dev mock can resolve
 * with the same code without the ledger. */
export interface AboutNotificationRow {
  readonly id: string;
  readonly title: string;
  readonly kind: string;
  readonly routing: string;
  readonly detail: string | null;
  readonly ackedAt: string | null;
  readonly resolvedAt: string | null;
  readonly decision: NotificationDecision | null;
  readonly decidedOption: string | null;
  readonly decidedNote: string | null;
}

/** The fields of a ready pull request the resolver reads (the board's
 * OwnerPrView has them). */
export interface AboutPrRow {
  readonly id: string;
  readonly jobId: string;
  readonly jobTitle: string;
  readonly repo: string;
  readonly prUrl: string;
  readonly sha: string;
  readonly autoMergeNote?: string | null;
}

/** The fields of a drawing the resolver reads (the ledger's stored drawing
 * has them). Structural, so the dev mock can resolve without the ledger. */
export type AboutExplainer = Pick<ExplainerDocument, 'id' | 'title' | 'asked' | 'sources' | 'flow'>;

export interface ChatAboutSources {
  /** The ledger's row for a notification id, or null. */
  readonly notification: (id: string) => AboutNotificationRow | null;
  /** The board's ready pull requests (the FOR YOU projection), read now. */
  readonly ownerPrs: () => readonly AboutPrRow[];
  /** The ledger's drawing for an id, or null. Without it a question about
   * a drawing's step is refused (`about_unreadable`). */
  readonly explainer?: (id: string) => AboutExplainer | null;
}

/** Facts are external data: bounded and redacted like every other row text
 * that rides a model turn (src/chat/awareness.ts, GH-122). */
function safe(value: string, max = 2_000): string {
  return JSON.stringify(redactedText(value, max));
}

/** The chip's title: the row's own, shortened with "…" past the frame's
 * bound (a display label; the facts Gru reads carry the rest). */
function chipTitle(title: string): string {
  const trimmed = title.trim() === '' ? 'FOR YOU card' : title.trim();
  return trimmed.length <= MAX_ABOUT_TITLE_CHARS ? trimmed : `${trimmed.slice(0, MAX_ABOUT_TITLE_CHARS - 1)}…`;
}

function refused(code: UserRefusalCode, message: string): ChatAboutResolution {
  return { ok: false, code, message };
}

function notificationFacts(row: AboutNotificationRow): string {
  const lines = [ABOUT_BLOCK_HEADER, `card: [${row.id}] title=${safe(row.title)} (kind ${JSON.stringify(row.kind)})`];
  const decision = row.decision;
  if (decision !== null) {
    lines.push(`question: ${safe(decision.question)}`);
    lines.push(`what happened: ${safe(decision.context)}`);
    if (decision.recommendation !== null) lines.push(`recommendation: ${safe(decision.recommendation)}`);
    if (decision.options.length === 0) {
      lines.push('options: none yet (a discussion: agree the options with the owner, then attach them to the card)');
    } else {
      lines.push('options:');
      for (const option of decision.options) {
        const pick = decision.recommendedOption === option.id ? ' (Gru’s pick)' : '';
        lines.push(`- ${safe(option.label, 300)} (option ${JSON.stringify(option.id)})${pick} — ${safe(option.consequence, 600)}`);
      }
    }
    if (decision.ifNothing !== undefined) lines.push(`if nothing is done: ${safe(decision.ifNothing)}`);
    if (row.decidedOption !== null) {
      const label = decision.options.find((option) => option.id === row.decidedOption)?.label ?? row.decidedOption;
      lines.push(`already answered: ${safe(label, 300)}${row.decidedNote === null ? '' : ` with the note ${safe(row.decidedNote)}`}`);
    } else {
      lines.push('not answered yet');
    }
  } else if (row.detail !== null && row.detail !== '') {
    lines.push(`detail: ${safe(row.detail)}`);
  }
  lines.push(ABOUT_BLOCK_RULE);
  return lines.join('\n');
}

function prFacts(pr: AboutPrRow): string {
  return [
    ABOUT_BLOCK_HEADER,
    `card: [${pr.id}] a pull request ready for the owner to merge (job ${JSON.stringify(pr.jobId)})`,
    `title: ${safe(pr.jobTitle)}`,
    `repository: ${JSON.stringify(pr.repo)}`,
    `pull request: ${JSON.stringify(pr.prUrl)} at head ${pr.sha}`,
    ...(pr.autoMergeNote !== undefined && pr.autoMergeNote !== null ? [`why GC did not merge it: ${safe(pr.autoMergeNote)}`] : []),
    ABOUT_BLOCK_RULE,
  ].join('\n');
}

function explainerFacts(drawing: AboutExplainer, stepId: string): string | null {
  const step = drawing.flow.steps.find((candidate) => candidate.id === stepId);
  if (step === undefined) return null;
  const titleOf = (id: string): string => safe(drawing.flow.steps.find((candidate) => candidate.id === id)?.title ?? id, 300);
  const lane = drawing.flow.lanes.find((candidate) => candidate.id === step.lane);
  const who = step.behind
    ? 'behind the scenes (drawn only when the owner opens that part)'
    : lane === undefined ? safe(step.lane ?? '', 300) : `${safe(lane.name, 300)}${lane.app ? ' (the app)' : ''}`;
  const lines = [
    EXPLAINER_BLOCK_HEADER,
    `drawing: [${drawing.id}] title=${safe(drawing.title, 300)}`,
    ...(drawing.asked === null ? [] : [`the owner asked: ${safe(drawing.asked, 600)}`]),
    `what you read to draw it: ${drawing.sources.map((source) => safe(source, 300)).join('; ')}`,
    `step: [${JSON.stringify(step.id)}] title=${safe(step.title, 300)} (kind ${JSON.stringify(step.kind)})`,
    ...(step.sub === null ? [] : [`under the title: ${safe(step.sub, 300)}`]),
    ...(step.what === null ? [] : [`what happens: ${safe(step.what)}`]),
    `who does it: ${who}`,
  ];
  if (step.kind === 'end') lines.push('where it leads: nowhere, it is an end');
  else if (step.kind === 'decision') {
    lines.push(`where it leads: ${step.branches.map((branch) => `${safe(branch.label, 300)}${branch.side ? ' (a side trip)' : ''} → ${titleOf(branch.to)}`).join('; ')}`);
  } else if (step.next !== null) lines.push(`where it leads: ${titleOf(step.next)}`);
  lines.push(EXPLAINER_BLOCK_RULE);
  return lines.join('\n');
}

/** Resolve a question about a drawing's step, or a named refusal. */
function resolveExplainerAbout(ref: ChatAboutRef, sources: ChatAboutSources): ChatAboutResolution {
  if (sources.explainer === undefined) return refused('about_unreadable', 'This chat cannot look up drawings, so nothing was sent');
  if (ref.step === undefined) return refused('about_not_found', 'No step of the drawing was named, so nothing was sent');
  let drawing: AboutExplainer | null;
  try {
    drawing = sources.explainer(ref.id);
  } catch (error) {
    return refused('about_unreadable', `GC could not read the drawing just now (${error instanceof Error ? error.message : String(error)}), so nothing was sent`);
  }
  if (drawing === null) return refused('about_not_found', 'GC has no such drawing, so nothing was sent');
  const facts = explainerFacts(drawing, ref.step);
  if (facts === null) return refused('about_not_found', 'This drawing has no such step, so nothing was sent');
  const step = drawing.flow.steps.find((candidate) => candidate.id === ref.step)!;
  return {
    ok: true,
    about: { kind: 'explainer', id: drawing.id, step: step.id, title: chipTitle(`${drawing.title} · ${step.title}`) },
    facts,
  };
}

/** Resolve `about` to its open FOR YOU row or its drawing's step, or a
 * named refusal. A notification must be an owner row (`needs-owner`)
 * neither acknowledged nor resolved; a pull request must be on the board's
 * ready list now; a drawing and its step must be in the ledger. */
export function resolveChatAbout(ref: ChatAboutRef, sources: ChatAboutSources): ChatAboutResolution {
  if (ref.kind === 'explainer') return resolveExplainerAbout(ref, sources);
  if (ref.kind === 'notification') {
    // A read that throws is refused by name, never thrown: a throw closes the
    // socket, and the outbox would resend the message for ever.
    let row: AboutNotificationRow | null;
    try {
      row = sources.notification(ref.id);
    } catch (error) {
      return refused('about_unreadable', `GC could not read the card just now (${error instanceof Error ? error.message : String(error)}), so nothing was sent`);
    }
    if (row === null) return refused('about_not_found', 'GC has no such card any more, so nothing was sent');
    if (row.routing !== 'needs-owner') {
      return refused('about_not_open', 'This is not a FOR YOU card, so nothing was sent');
    }
    if (row.resolvedAt !== null || row.ackedAt !== null) {
      return refused('about_not_open', 'This card is closed, so nothing was sent');
    }
    return { ok: true, about: { kind: 'notification', id: row.id, title: chipTitle(row.title) }, facts: notificationFacts(row) };
  }
  let prs: readonly AboutPrRow[];
  try {
    prs = sources.ownerPrs();
  } catch (error) {
    return refused('about_unreadable', `GC could not read the board just now (${error instanceof Error ? error.message : String(error)}), so nothing was sent`);
  }
  const pr = prs.find((candidate) => candidate.id === ref.id);
  if (pr === undefined) {
    return refused('about_not_open', 'This pull request no longer waits for you, so nothing was sent');
  }
  return { ok: true, about: { kind: 'pr', id: pr.id, title: chipTitle(pr.jobTitle) }, facts: prFacts(pr) };
}

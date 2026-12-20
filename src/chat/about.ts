/**
 * What an owner message is about (FOR YOU "Ask Gru", 2026-12-20): the board
 * sends `about: { kind, id }` with the owner's words, and the server resolves
 * the FOR YOU row from that id alone. The card's facts Gru reads, and the
 * title on the bubble's chip, come from the ledger or the board's own
 * projection, never from text the browser sent. An id that names no open
 * owner row is refused by name before anything is logged or delivered.
 */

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

export interface ChatAboutSources {
  /** The ledger's row for a notification id, or null. */
  readonly notification: (id: string) => AboutNotificationRow | null;
  /** The board's ready pull requests (the FOR YOU projection), read now. */
  readonly ownerPrs: () => readonly AboutPrRow[];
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

/** Resolve `about` to its open FOR YOU row, or a named refusal. A
 * notification must be an owner row (`needs-owner`) neither acknowledged
 * nor resolved; a pull request must be on the board's ready list now. */
export function resolveChatAbout(ref: ChatAboutRef, sources: ChatAboutSources): ChatAboutResolution {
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

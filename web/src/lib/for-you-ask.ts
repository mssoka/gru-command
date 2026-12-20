/**
 * FOR YOU "Add context or ask" on BUILD (owner 2026-12-20): one quiet box per
 * FOR YOU row, PLAN's question-deck box with Gru in Margo's place
 * (docs/BOARD.md, "Add context or ask"). Pure state and words, no DOM.
 *
 * - On a decision whose options are live (`note`), words in the box go with
 *   the option the owner presses, as its note; **Ask Gru first** sends them
 *   to Gru's chat about the card instead, and the card stays open.
 * - On a discussion-only decision (`discuss`), the box carries the card into
 *   the chat ("Discuss with Gru").
 * - On a notice, a Book of Lessons proposal or a ready pull request (`ask`),
 *   **Ask Gru about this** opens the box with one send button.
 *
 * A draft is kept per row for the sitting (the band is rebuilt on every
 * snapshot push) and cleared when it is sent or the card is answered. A
 * send or an answer that fails keeps the words and says what happened.
 */

import { PLAN_NOTE_MAX_CHARS } from './plan-deck.js';
import type { ChatAboutKind, ChatAboutRef } from './protocol.js';

/** The longest note a FOR YOU answer takes: PLAN's note bound, enforced on
 * the server too (src/ledger/notification-decision.ts). */
export const FOR_YOU_NOTE_MAX_CHARS = PLAN_NOTE_MAX_CHARS;

/** Under a note box: who reads the note (the producer carries out only the
 * option; Gru reads the words with it). */
export const NOTE_READERS = 'Gru reads your note with your answer.';

export type AskMode = 'note' | 'ask' | 'discuss';

export type AskPhase = 'idle' | 'sending' | 'asked' | 'failed';

export interface AskDraft {
  /** The box is open (a discussion card's box is always shown). */
  readonly open: boolean;
  /** What the owner typed, as typed. */
  readonly words: string;
  readonly phase: AskPhase;
  /** The server's stamp on the last question this sitting sent. */
  readonly askedAt: string | null;
  /** What went wrong with the last send or answer, in plain words. */
  readonly line: string | null;
}

export const EMPTY_DRAFT: AskDraft = { open: false, words: '', phase: 'idle', askedAt: null, line: null };

/** One key per FOR YOU row, shared by the band and the bell. */
export function askKey(about: ChatAboutRef): string {
  return `${about.kind}:${about.id}`;
}

export function aboutOfKey(key: string): ChatAboutRef | null {
  const at = key.indexOf(':');
  if (at <= 0) return null;
  const kind = key.slice(0, at);
  if (kind !== 'notification' && kind !== 'pr') return null;
  const id = key.slice(at + 1);
  return id === '' ? null : { kind: kind as ChatAboutKind, id };
}

/** The note an option press sends: the trimmed words, or null for none. */
export function noteOf(draft: AskDraft): string | null {
  const trimmed = draft.words.trim();
  return trimmed === '' ? null : trimmed;
}

/** Why the words cannot go as a note (too long), or null. Never cut to fit. */
export function noteProblem(words: string): string | null {
  const length = words.trim().length;
  if (length <= FOR_YOU_NOTE_MAX_CHARS) return null;
  return `Your note is ${length.toLocaleString('en-GB')} characters; a note holds up to ${FOR_YOU_NOTE_MAX_CHARS.toLocaleString('en-GB')}. Shorten it, or ask Gru first.`;
}

export function withWords(draft: AskDraft, words: string): AskDraft {
  // Typing again after a failure starts a fresh attempt: the old line goes.
  return { ...draft, words, line: draft.phase === 'failed' ? null : draft.line, phase: draft.phase === 'failed' ? 'idle' : draft.phase };
}

export function withOpen(draft: AskDraft, open: boolean): AskDraft {
  return { ...draft, open };
}

export function sending(draft: AskDraft): AskDraft {
  return { ...draft, phase: 'sending', line: null };
}

/** Sent and acknowledged: the box empties and closes; the card says when. */
export function asked(draft: AskDraft, at: string | null): AskDraft {
  return { ...draft, open: false, words: '', phase: 'asked', askedAt: at ?? new Date().toISOString(), line: null };
}

/** Not sent, or not confirmed: the words stay and one line says why. */
export function failed(draft: AskDraft, line: string): AskDraft {
  return { ...draft, open: true, phase: 'failed', line };
}

/** The card was answered: the note went with it, so the draft is spent. */
export function answered(draft: AskDraft): AskDraft {
  return { ...draft, open: false, words: '', phase: draft.phase === 'asked' ? 'asked' : 'idle', line: null };
}

/** The toggle's words: PLAN's, with Gru in Margo's place. */
export function toggleLabel(mode: AskMode, draft: AskDraft): string {
  if (draft.open) return 'Hide the box';
  if (mode === 'note') return noteOf(draft) === null ? 'Add context or ask' : 'Note added';
  return 'Ask Gru about this';
}

export function boxLabel(mode: AskMode): string {
  return mode === 'note' ? 'Your words on this one' : 'A question for Gru';
}

export function boxPlaceholder(mode: AskMode): string {
  if (mode === 'note') return 'e.g. only after Friday’s demo · or a question for Gru';
  if (mode === 'discuss') return 'What would you like to agree with Gru?';
  return 'Ask Gru about this one';
}

export function boxHint(mode: AskMode): string {
  if (mode === 'note') return 'Press an option and these words go with your answer as a note.';
  if (mode === 'discuss') return 'Gru answers in the chat. The card stays until a choice is recorded.';
  return 'Gru answers in the chat; this card stays as it is.';
}

export function sendLabel(mode: AskMode): string {
  if (mode === 'note') return 'Ask Gru first';
  if (mode === 'discuss') return 'Discuss with Gru';
  return 'Ask Gru';
}

/** The quiet line the card carries about its box, or null. */
export function statusLine(draft: AskDraft, clock: (iso: string) => string): { readonly tone: 'info' | 'problem'; readonly text: string } | null {
  if (draft.phase === 'sending') return { tone: 'info', text: 'Sending to Gru…' };
  if (draft.phase === 'failed' && draft.line !== null) return { tone: 'problem', text: draft.line };
  if (draft.phase === 'asked' && draft.askedAt !== null) {
    return { tone: 'info', text: `You asked Gru at ${clock(draft.askedAt)}. The answer is in the chat.` };
  }
  return null;
}

/** The line for words the owner tried to send with nothing in them. */
export const EMPTY_ASK_LINE = 'Write your question in the box first.';

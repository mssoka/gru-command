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
 * - On a decision GC's own code carries out as pressed (`carried`), the ask
 *   half only, with one plain line: a note there would reach nobody.
 * - A note the card was answered without (another tab, or the answer landed
 *   first) stays on the card, named, until it is sent to Gru or discarded
 *   (`unsent`).
 *
 * A draft is kept per row for the sitting (the band is rebuilt on every
 * snapshot push) and cleared when it is sent or the card is answered with
 * it. A send or an answer that fails keeps the words and says what happened.
 */

import { PLAN_NOTE_MAX_CHARS } from './plan-deck.js';
import type { ChatAboutKind, ChatAboutRef } from './protocol.js';

/** The longest note a FOR YOU answer takes: PLAN's note bound, enforced on
 * the server too (src/ledger/notification-decision.ts). */
export const FOR_YOU_NOTE_MAX_CHARS = PLAN_NOTE_MAX_CHARS;

/** Under a note box: who reads the note (the producer carries out only the
 * option; Gru reads the words with it). */
export const NOTE_READERS = 'Gru reads your note with your answer.';

export type AskMode = 'note' | 'ask' | 'discuss' | 'carried' | 'unsent';

/** `unconfirmed`: still on its way after {@link ASK_CONFIRM_WAIT_MS}, with
 * no ack and no refusal; it settles when either comes. */
export type AskPhase = 'idle' | 'sending' | 'unconfirmed' | 'asked' | 'failed';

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
  /** Why the words did not go with the card's answer (the card was
   * answered without them), or null. Kept until sent or discarded. */
  readonly unsent: string | null;
}

export const EMPTY_DRAFT: AskDraft = { open: false, words: '', phase: 'idle', askedAt: null, line: null, unsent: null };

/** Under a card GC's own code carries out as pressed (no note there). */
export const CARRIED_LINE = 'GC carries out the option you press as it is. To change what happens, ask Gru first.';

/** A note, or a question, the card was answered without. */
export const NOTE_DID_NOT_GO = 'Your note did not go: this card was answered without it. Send it to Gru, or discard it.';
export const QUESTION_DID_NOT_GO = 'Your question did not go to Gru before this card was answered. Send it now, or discard it.';

/** How long "Sending to Gru…" may stand before the card says plainly that
 * Gru has not confirmed the question (it still settles if the ack comes). */
export const ASK_CONFIRM_WAIT_MS = 20_000;
export const UNCONFIRMED_LINE = 'Gru has not confirmed your question yet. It goes as soon as the chat can take it; your words stay here until then.';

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

/** The note an option press sends: the trimmed words, or null for none
 * (line breaks as the server stores them). */
export function noteOf(draft: AskDraft): string | null {
  const trimmed = draft.words.replaceAll('\r\n', '\n').trim();
  return trimmed === '' ? null : trimmed;
}

/** A question is on its way to Gru: its words are the question's, never a
 * note for an option press. */
export function asking(draft: AskDraft): boolean {
  return draft.phase === 'sending' || draft.phase === 'unconfirmed';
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

/** Past the wait with neither an ack nor a refusal: the words stay. */
export function unconfirmed(draft: AskDraft): AskDraft {
  return draft.phase === 'sending' ? { ...draft, phase: 'unconfirmed' } : draft;
}

/** Sent and acknowledged: the box empties and closes; the card says when. */
export function asked(draft: AskDraft, at: string | null): AskDraft {
  return { ...draft, open: false, words: '', phase: 'asked', askedAt: at ?? new Date().toISOString(), line: null, unsent: null };
}

/** The card was answered without these words: they stay, named. */
export function unsentOf(draft: AskDraft, line: string): AskDraft {
  return { ...draft, open: true, phase: 'idle', line: null, unsent: line };
}

/** The owner let the words go. */
export function discarded(): AskDraft {
  return EMPTY_DRAFT;
}

/** What one row looks like on the board now, for {@link pruned}. */
export interface AskRowState {
  /** On FOR YOU (open, or answered and awaiting follow-through). */
  readonly open: boolean;
  readonly decided: boolean;
  readonly decidedNote: string | null;
  /** The card's words could go as a note (not one GC carries out). */
  readonly takesNote: boolean;
}

/** A draft after a snapshot: kept, spent, named as unsent, or dropped (null)
 * when its row left the board. */
export function pruned(draft: AskDraft, row: AskRowState | undefined): AskDraft | null {
  if (row === undefined) return null;
  // Words the card was answered without stay until sent or discarded.
  if (draft.unsent !== null) return draft;
  if (!row.decided) return row.open ? draft : null;
  // A question on its way keeps its words; it settles on its own.
  if (asking(draft)) return draft;
  const words = noteOf(draft);
  if (words === null) return row.open && draft.open ? answered(draft) : row.open ? draft : null;
  // Answered with these very words (this page's own press): spent.
  if (row.takesNote && words === row.decidedNote) return row.open ? answered(draft) : null;
  return unsentOf(draft, row.takesNote ? NOTE_DID_NOT_GO : QUESTION_DID_NOT_GO);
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
  if (mode === 'carried') return 'Ask Gru first';
  return 'Ask Gru about this';
}

export function boxLabel(mode: AskMode): string {
  if (mode === 'note') return 'Your words on this one';
  if (mode === 'unsent') return 'Your words that did not go';
  return 'A question for Gru';
}

export function boxPlaceholder(mode: AskMode): string {
  if (mode === 'note') return 'e.g. only after Friday’s demo · or a question for Gru';
  if (mode === 'discuss') return 'What would you like to agree with Gru?';
  if (mode === 'carried') return 'Ask Gru before you press an option';
  return 'Ask Gru about this one';
}

/** While a question is on its way, a note box's words are the question's:
 * an option pressed then goes without them (ForYouAsk.note). */
export const ASKING_HINT = 'These words are on their way to Gru as a question; an option you press now goes without them.';

export function boxHint(mode: AskMode, inFlight = false): string {
  if (mode === 'note' && inFlight) return ASKING_HINT;
  if (mode === 'note') return 'Press an option and these words go with your answer as a note.';
  if (mode === 'discuss') return 'Gru answers in the chat. The card stays until a choice is recorded.';
  if (mode === 'carried') return 'Gru answers in the chat; the card stays open.';
  if (mode === 'unsent') return 'Gru reads them in the chat, with this card.';
  return 'Gru answers in the chat; this card stays as it is.';
}

export function sendLabel(mode: AskMode): string {
  if (mode === 'note' || mode === 'carried') return 'Ask Gru first';
  if (mode === 'discuss') return 'Discuss with Gru';
  if (mode === 'unsent') return 'Send to Gru';
  return 'Ask Gru';
}

/** The quiet line the card carries about its box, or null. */
export function statusLine(draft: AskDraft, clock: (iso: string) => string): { readonly tone: 'info' | 'problem'; readonly text: string } | null {
  if (draft.phase === 'sending') return { tone: 'info', text: 'Sending to Gru…' };
  if (draft.phase === 'unconfirmed') return { tone: 'problem', text: UNCONFIRMED_LINE };
  if (draft.phase === 'failed' && draft.line !== null) return { tone: 'problem', text: draft.line };
  if (draft.unsent !== null) return { tone: 'problem', text: draft.unsent };
  if (draft.phase === 'asked' && draft.askedAt !== null) {
    return { tone: 'info', text: `You asked Gru at ${clock(draft.askedAt)}. The answer is in the chat.` };
  }
  return null;
}

/** The line for words the owner tried to send with nothing in them. */
export const EMPTY_ASK_LINE = 'Write your question in the box first.';

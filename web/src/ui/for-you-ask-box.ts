/**
 * FOR YOU "Add context or ask" (owner 2026-12-20): the one box a FOR YOU row
 * carries on BUILD, PLAN's question-deck box with Gru in Margo's place. The
 * state lives here, keyed by row and shared by the band and the bell, so a
 * snapshot push (which rebuilds both) keeps the open box, its words, the
 * caret and the focus. Words and modes: lib/for-you-ask.ts.
 */

import {
  ASK_CONFIRM_WAIT_MS,
  CARRIED_LINE,
  EMPTY_ASK_LINE,
  EMPTY_DRAFT,
  NOTE_READERS,
  answered,
  askKey,
  asked,
  asking,
  discarded,
  boxHint,
  boxLabel,
  boxPlaceholder,
  failed,
  noteOf,
  noteProblem,
  pruned,
  sendLabel,
  sending,
  statusLine,
  toggleLabel,
  unconfirmed,
  withOpen,
  withWords,
  type AskDraft,
  type AskMode,
  type AskRowState,
} from '../lib/for-you-ask.js';
import { ChatRefusedError, ChatUnavailableError, ChatUnconfirmedError } from '../lib/chat-client.js';
import { MAX_ABOUT_TITLE_CHARS, type ChatAbout, type ChatAboutRef } from '../lib/protocol.js';
import { el, holdButton } from './dom.js';

/** The chat console's one method the board calls: send the owner's words
 * about a row now, or throw why not (ChatClient.ask). */
export type ChatAsk = (text: string, about: ChatAbout) => Promise<{ readonly at: string | null }>;

export interface AskBoxTarget {
  readonly about: ChatAboutRef;
  /** The row's title as the board shows it: names the box for a screen
   * reader and draws the chat bubble's chip until the server's own title
   * (resolved from the id) replaces it. */
  readonly title: string;
  readonly mode: AskMode;
  /** The focus key prefix of the row's other controls (`notif:<id>`), so
   * the board's own focus restore treats the toggle like its siblings. */
  readonly focusPrefix: string;
  /** The band's controls also carry the owner-band focus key. */
  readonly band: boolean;
}

/** Where a box's words had the focus before a rebuild. */
export interface AskFocus {
  readonly key: string;
  readonly root: HTMLElement;
  readonly start: number;
  readonly end: number;
  readonly direction: 'forward' | 'backward' | 'none';
  readonly scrollTop: number;
}

export interface ForYouAskHooks {
  /** Draw the band and the bell again from the last snapshot. */
  readonly rerender: () => void;
  /** Bring Gru's chat into view (ConsoleShell.openChat). */
  readonly openChat: () => void;
  /** HH:MM for "You asked Gru at …". */
  readonly clock: (iso: string) => string;
  /** How long "Sending to Gru…" stands before the card says Gru has not
   * confirmed (default {@link ASK_CONFIRM_WAIT_MS}). */
  readonly confirmWaitMs?: number;
}

const BOX_SELECTOR = 'textarea.board-ask__box';

export class ForYouAsk {
  private readonly drafts = new Map<string, AskDraft>();
  private chatAsk: ChatAsk | null = null;
  private seq = 0;

  constructor(private readonly hooks: ForYouAskHooks) {}

  /** The chat console's ask (main.ts binds it once; it follows re-pairing). */
  bind(ask: ChatAsk | null): void {
    this.chatAsk = ask;
  }

  draft(about: ChatAboutRef): AskDraft {
    return this.drafts.get(askKey(about)) ?? EMPTY_DRAFT;
  }

  /** The note an option press carries: the trimmed words, or null. While a
   * question is on its way to Gru its words are the question's: none. */
  note(about: ChatAboutRef): string | null {
    const draft = this.draft(about);
    return asking(draft) ? null : noteOf(draft);
  }

  /** Why the words cannot go with an option (too long), or null. */
  noteProblem(about: ChatAboutRef): string | null {
    const draft = this.draft(about);
    return asking(draft) ? null : noteProblem(draft.words);
  }

  /** The words could not go with the press: keep them, say why. */
  refuse(about: ChatAboutRef, line: string): void {
    this.set(about, failed(this.draft(about), line));
  }

  /** The answer (and its note) was recorded: the draft is spent. */
  answered(about: ChatAboutRef): void {
    const draft = this.drafts.get(askKey(about));
    if (draft !== undefined) this.set(about, answered(draft));
  }

  /** After a snapshot: a draft is kept, spent, named as unsent (the card
   * was answered without its words) or dropped with its row (see
   * {@link pruned}). `rows` holds every row on the board, by ask key. */
  prune(rows: ReadonlyMap<string, AskRowState>): void {
    for (const [key, draft] of [...this.drafts]) {
      const next = pruned(draft, rows.get(key));
      if (next === null) this.drafts.delete(key);
      else if (next !== draft) this.drafts.set(key, next);
    }
  }

  /** The words the card was answered without, still waiting for the owner
   * to send them to Gru or discard them. */
  unsent(about: ChatAboutRef): boolean {
    return this.draft(about).unsent !== null;
  }

  /** The box's words that hold the focus, before the band and the bell are
   * rebuilt. */
  capture(roots: readonly HTMLElement[]): AskFocus | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLTextAreaElement) || !active.matches(BOX_SELECTOR)) return null;
    const root = roots.find((candidate) => candidate.contains(active));
    const key = active.dataset.askKey;
    if (root === undefined || key === undefined) return null;
    return {
      key,
      root,
      start: active.selectionStart,
      end: active.selectionEnd,
      direction: active.selectionDirection ?? 'none',
      scrollTop: active.scrollTop,
    };
  }

  /** Put the focus and the caret back in the same box on the same surface,
   * without scrolling the page. A box that closed meanwhile is left. */
  restore(focus: AskFocus | null): void {
    if (focus === null) return;
    const box = [...focus.root.querySelectorAll<HTMLTextAreaElement>(BOX_SELECTOR)].find((node) => node.dataset.askKey === focus.key);
    if (box === undefined || box.closest('[hidden]') !== null) return;
    if (document.activeElement !== box) box.focus({ preventScroll: true });
    const end = Math.min(focus.end, box.value.length);
    box.setSelectionRange(Math.min(focus.start, end), end, focus.direction);
    box.scrollTop = focus.scrollTop;
  }

  /** The toggle (or, on a discussion card, the open box), the box and the
   * quiet line under it, for one row on one surface. */
  render(target: AskBoxTarget): HTMLElement {
    const { about, mode } = target;
    const key = askKey(about);
    const draft = this.draft(about);
    // A discussion-only card has nothing else to press, and words a card was
    // answered without wait for the owner: those boxes are always out.
    const open = mode === 'discuss' || mode === 'unsent' || draft.open;
    this.seq += 1;
    const id = `board-ask-${this.seq}`;
    const wrap = el('div', `board-ask board-ask--${mode}`);
    wrap.dataset.askKey = key;

    // A card GC carries out as pressed says so before the press.
    if (mode === 'carried') wrap.append(el('p', 'board-ask__carried', CARRIED_LINE));
    let toggle: HTMLButtonElement | null = null;
    if (mode !== 'discuss' && mode !== 'unsent') {
      toggle = el('button', 'board-ask__toggle');
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-controls', `${id}-talk`);
      this.focusKeys(toggle, target, 'ask');
      paintToggle(toggle, toggleLabel(mode, draft));
      toggle.addEventListener('click', () => this.flip(target, toggle!));
      wrap.append(toggle);
    }

    const talk = el('div', 'board-ask__talk');
    talk.id = `${id}-talk`;
    talk.hidden = !open;
    const label = el('label', 'lbl board-ask__label', boxLabel(mode));
    // The box names its card for a screen reader; the eye reads the card.
    label.append(srOnly(` — ${target.title}`));
    const box = el('textarea', 'board-ask__box');
    box.id = `${id}-box`;
    label.htmlFor = box.id;
    box.rows = 2;
    // No maxLength: a paste is never cut short in silence. A note past the
    // bound says so (below) and an option press refuses it by name.
    box.placeholder = boxPlaceholder(mode);
    box.value = draft.words;
    box.dataset.askKey = key;
    box.readOnly = asking(draft);
    const row = el('div', 'board-ask__say-row');
    const hint = el('span', 'board-ask__hint', boxHint(mode, asking(draft)));
    hint.id = `${id}-hint`;
    const send = el('button', 'board-ask__send');
    send.type = 'button';
    send.textContent = sendLabel(mode);
    // A closed box's button is not a focus target (a restore would land on
    // a control nobody can see).
    if (open) this.focusKeys(send, target, 'ask-send');
    holdButton(send, asking(draft));
    send.addEventListener('click', () => void this.send(target, wrap));
    row.append(hint, send);
    if (mode === 'unsent') {
      const discard = el('button', 'board-ask__discard', 'Discard');
      discard.type = 'button';
      this.focusKeys(discard, target, 'ask-discard');
      holdButton(discard, asking(draft));
      discard.addEventListener('click', () => this.discard(target, wrap));
      row.append(discard);
    }
    talk.append(label, box, row);
    const described = [hint.id];
    if (mode === 'note' && !asking(draft)) {
      const who = el('p', 'board-ask__note-who', NOTE_READERS);
      who.id = `${id}-who`;
      described.push(who.id);
      talk.append(who);
    }
    // The note's bound, said while typing (never cut to fit).
    const over = el('p', 'board-ask__over');
    over.id = `${id}-over`;
    over.setAttribute('role', 'status');
    paintOver(over, mode, draft.words);
    talk.append(over);
    described.push(over.id);
    box.setAttribute('aria-describedby', described.join(' '));
    wrap.append(talk);

    const status = this.statusNode(draft);
    if (status !== null) wrap.append(status);

    box.addEventListener('input', () => {
      this.set(about, withWords(this.draft(about), box.value));
      // The other surface's copy follows without a rebuild (the caret here
      // must not move), and so does every toggle's "Note added".
      for (const twin of document.querySelectorAll<HTMLTextAreaElement>(BOX_SELECTOR)) {
        if (twin !== box && twin.dataset.askKey === key && twin.value !== box.value) twin.value = box.value;
      }
      for (const node of document.querySelectorAll<HTMLElement>('.board-ask')) {
        if (node.dataset.askKey !== key) continue;
        const nodeToggle = node.querySelector<HTMLButtonElement>('.board-ask__toggle');
        if (nodeToggle !== null) paintToggle(nodeToggle, toggleLabel(mode, this.draft(about)));
        const nodeOver = node.querySelector<HTMLElement>('.board-ask__over');
        if (nodeOver !== null) paintOver(nodeOver, mode, box.value);
        // Typing again after a failure clears its line.
        if (this.draft(about).line === null) node.querySelector('.board-ask__status--problem')?.remove();
      }
    });
    box.addEventListener('keydown', (event) => {
      if (isComposing(event)) return;
      if (event.key === 'Escape') {
        // Closes the box, keeps the words; the bell (or a sheet) stays open.
        event.preventDefault();
        event.stopPropagation();
        if (mode === 'discuss' || mode === 'unsent') return;
        this.set(about, withOpen(this.draft(about), false));
        this.redrawThen(wrap, (root) => root.querySelector<HTMLButtonElement>(`.board-ask[data-ask-key="${CSS.escape(key)}"] .board-ask__toggle`));
        return;
      }
      // ⌘/Ctrl+Enter sends a question (PLAN's key); in a note box it asks
      // Gru first, never presses an option.
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        event.stopPropagation();
        void this.send(target, wrap);
      }
    });
    return wrap;
  }

  private statusNode(draft: AskDraft): HTMLElement | null {
    const line = statusLine(draft, this.hooks.clock);
    if (line === null) return null;
    const node = el('p', `board-ask__status board-ask__status--${line.tone}`, line.text);
    // Sending and asked are read out politely; a failure at once.
    node.setAttribute('role', line.tone === 'problem' ? 'alert' : 'status');
    return node;
  }

  private focusKeys(node: HTMLElement, target: AskBoxTarget, suffix: string): void {
    const key = `${target.focusPrefix}:${suffix}`;
    node.dataset.focusKey = key;
    if (target.band) node.dataset.ownerFocusKey = key;
  }

  /** Let words the card was answered without go; the focus stays on the card. */
  private discard(target: AskBoxTarget, wrap: HTMLElement): void {
    if (asking(this.draft(target.about))) return;
    const cardKey = wrap.closest<HTMLElement>('[data-focus-target="card"]')?.dataset.focusKey;
    this.set(target.about, discarded());
    this.redrawThen(wrap, (root) => (cardKey === undefined ? null : root.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(cardKey)}"]`)));
  }

  private flip(target: AskBoxTarget, toggle: HTMLButtonElement): void {
    const draft = this.draft(target.about);
    const opening = !draft.open;
    this.set(target.about, withOpen(draft, opening));
    const key = askKey(target.about);
    const wrap = toggle.closest<HTMLElement>('.board-ask');
    if (wrap === null) return;
    this.redrawThen(wrap, (root) => {
      const node = [...root.querySelectorAll<HTMLElement>('.board-ask')].find((candidate) => candidate.dataset.askKey === key);
      if (node === undefined) return null;
      return opening ? node.querySelector<HTMLElement>(BOX_SELECTOR) : node.querySelector<HTMLElement>('.board-ask__toggle');
    }, opening);
  }

  /** Rebuild, then put the focus on `pick(surface)` in the surface `from`
   * was on. Opening the box may scroll it into view; anything else never
   * moves the page. */
  private redrawThen(from: HTMLElement, pick: (root: HTMLElement) => HTMLElement | null, scroll = false): void {
    const root = surfaceOf(from);
    this.hooks.rerender();
    if (root === null) return;
    const target = pick(root);
    if (target === null) return;
    target.focus({ preventScroll: !scroll });
    if (target instanceof HTMLTextAreaElement) {
      const end = target.value.length;
      target.setSelectionRange(end, end);
    }
  }

  /** "Ask Gru first" / "Ask Gru" / "Discuss with Gru": the words go to Gru's
   * chat as the owner's message about this row, through the chat's own
   * path, or stay here with a line saying why they did not. */
  private async send(target: AskBoxTarget, from: HTMLElement): Promise<void> {
    const { about } = target;
    const draft = this.draft(about);
    // One question at a time: a second press never sends it twice.
    if (asking(draft)) return;
    const words = draft.words.trim();
    const surface = surfaceOf(from);
    const keepBox = (): void => this.focusBox(surface, about);
    if (words === '') {
      this.set(about, failed(draft, EMPTY_ASK_LINE));
      this.hooks.rerender();
      keepBox();
      return;
    }
    const ask = this.chatAsk;
    if (ask === null) {
      this.set(about, failed(draft, 'Gru’s chat is not ready on this page, so nothing was sent.'));
      this.hooks.rerender();
      keepBox();
      return;
    }
    const title = target.title.length > MAX_ABOUT_TITLE_CHARS ? `${target.title.slice(0, MAX_ABOUT_TITLE_CHARS - 1)}…` : target.title;
    let settled: Promise<{ readonly at: string | null }>;
    try {
      settled = ask(words, { kind: about.kind, id: about.id, title });
    } catch (error) {
      this.set(about, failed(draft, askFailure(error)));
      this.hooks.rerender();
      keepBox();
      return;
    }
    this.set(about, sending(draft));
    this.hooks.rerender();
    // No ack and no refusal for a while (Gru's session may be starting, or
    // the chat waits to reconnect): say so plainly and keep the words. The
    // message stays the chat's, so a late ack still settles the card.
    const wait = setTimeout(() => {
      if (this.draft(about).phase !== 'sending') return;
      this.set(about, unconfirmed(this.draft(about)));
      this.hooks.rerender();
    }, this.hooks.confirmWaitMs ?? ASK_CONFIRM_WAIT_MS);
    const outcome = settled.then(
      ({ at }) => this.set(about, asked(this.draft(about), at)),
      (error: unknown) => this.set(about, failed(this.draft(about), askFailure(error))),
    ).finally(() => clearTimeout(wait)).then(() => this.hooks.rerender());
    // The chat comes into view with the owner's bubble in it; the card
    // stays where it is, open.
    this.hooks.openChat();
    await outcome;
  }

  private focusBox(root: HTMLElement | null, about: ChatAboutRef): void {
    if (root === null) return;
    const key = askKey(about);
    const box = [...root.querySelectorAll<HTMLTextAreaElement>(BOX_SELECTOR)].find((node) => node.dataset.askKey === key);
    box?.focus({ preventScroll: true });
  }

  private set(about: ChatAboutRef, draft: AskDraft): void {
    this.drafts.set(askKey(about), draft);
  }
}

/** The key belongs to an input method's composition (PLAN's rule: Safari
 * reports the confirming key with keyCode 229 and isComposing false). */
function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** The line a failed ask leaves on the card. */
function askFailure(error: unknown): string {
  if (error instanceof ChatRefusedError || error instanceof ChatUnavailableError || error instanceof ChatUnconfirmedError) return error.message;
  return 'Gru’s chat did not take the message, so nothing was sent.';
}

function paintToggle(toggle: HTMLButtonElement, text: string): void {
  const mark = el('span', 'board-ask__glyph', '💬');
  mark.setAttribute('aria-hidden', 'true');
  toggle.replaceChildren(mark, ` ${text}`);
}

function paintOver(node: HTMLElement, mode: AskMode, words: string): void {
  const problem = mode === 'note' ? noteProblem(words) : null;
  node.hidden = problem === null;
  node.textContent = problem ?? '';
}

function srOnly(text: string): HTMLElement {
  return el('span', 'board-ask__sr', text);
}

/** The surface (band or bell list) a node sits on. */
function surfaceOf(node: HTMLElement): HTMLElement | null {
  return node.closest<HTMLElement>('#board-owner, #notification-list');
}


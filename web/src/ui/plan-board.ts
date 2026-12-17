/**
 * A native decision board (#745, docs/PLAN-ROOM.md "Decision boards"): the
 * owner compares two to four genuinely different options, recommendation
 * first, with consequence, tradeoffs and stills or clips, picks one with an
 * optional note, then approves once ("Approve choice and build") to record
 * the choice and release the heists it names.
 *
 * The same component is shown in the Plan room (inside the deck, and at
 * `?card=<key>&board=1`) and inline in FOR YOU. Pictures, notes, pins and
 * the full-size viewer are the plan's own Pictures (`plan-pictures.ts`):
 * board pictures use the place `board:<card>:<option>` so reactions and
 * pins work in the large view, while plain `card:`/`option:` places keep
 * their existing behavior. "Ask for another take" sends a message about the
 * card without answering it.
 *
 * Accessible by construction: a radio group with arrow keys and a roving
 * tab stop, a visible focus, the recommendation marked in words, a phone
 * single-column stack with next/previous (no horizontal overflow), a
 * full-size viewer with its own focus trap, 200% text, dark and
 * forced-colors tokens, and no motion when the system asks for less.
 */

import type { BlueprintDocument, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import type { PlanBoardHistoryEntryJson } from '../lib/plan-client.js';
import type { PlanBuildApproveInput, PlanBuildApprovedJson, PlanBuildJson } from '../lib/plan-client.js';
import type { PlanCardJson, PlanCardOptionJson, PlanQuestionJson } from '../lib/plan-deck.js';
import { approvalEffect, blockedTicks, buildFactsOf, tickKind } from '../../../src/plans/build-rules.js';
import { APPROVE_BOARD_LABEL, boardReleases, boardOptionOrder, boardWait } from '../lib/plan-board.js';
import { el } from './dom.js';
import type { PictureTile } from './plan-pictures.js';
import '../styles/plan-board.css';

export interface PlanBoardPictures {
  figure(options: { readonly planId: string; readonly place: string; readonly refs: readonly string[]; readonly label?: string }): HTMLElement;
  tile(options: { readonly planId: string; readonly place: string; readonly refs: readonly string[]; readonly label?: string }): PictureTile;
}

export interface PlanBoardOptions {
  readonly planId: string;
  readonly planName: string;
  readonly question: PlanQuestionJson;
  /** The current Blueprint document (its build plan gives the released
   * heists their titles and handover standing), or null. */
  readonly document: BlueprintDocument | null;
  /** The build view (`GET /api/plans/:id/build`), or null while unread. */
  readonly build: PlanBuildJson | null;
  /** The Blueprint revision the page showed, to check the build view matches. */
  readonly revision: number | null;
  /** Margo's turn for this plan. */
  readonly turn: 'idle' | 'queued' | 'thinking';
  readonly archived: boolean;
  readonly pictures: PlanBoardPictures;
  /** Approve the choice and its released heists in one request. */
  onApprove(input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson>;
  /** Send a message about this card without answering it. */
  onAsk(text: string): Promise<void>;
  /** Read this board's bounded history when the owner opens it. */
  readonly onHistory?: () => Promise<readonly PlanBoardHistoryEntryJson[]>;
  readonly onApproved?: (result: PlanBuildApprovedJson) => void;
}

export interface PlanBoardHandle {
  readonly root: HTMLElement;
  /** Fresh page state for the same card (build view, turn, Blueprint): keeps
   * the owner's chosen option, note and focus. A changed card wording is the
   * deck's to re-render, so it is ignored here. */
  update(options: PlanBoardOptions): void;
  destroy(): void;
}

interface OptionView {
  readonly option: PlanCardOptionJson;
  readonly recommended: boolean;
}

/** The options in display order: the planner's pick first, the rest in the
 * card's own order. */
function displayOptions(card: PlanCardJson): readonly OptionView[] {
  return boardOptionOrder(card.options, card.recommendedOption).map((option) => ({
    option,
    recommended: option.id === card.recommendedOption,
  }));
}

function button(className: string, text: string): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  return node;
}

function optionTile(pictures: PlanBoardPictures, planId: string, cardKey: string, option: PlanCardOptionJson, label: string): PictureTile | null {
  if (option.pictures === undefined || option.pictures.length === 0) return null;
  return pictures.tile({ planId, place: `board:${cardKey}:${option.id}`, refs: option.pictures, label });
}

/** What the board says about its history entry, in plain words. */
function historyLine(entry: PlanBoardHistoryEntryJson): string {
  switch (entry.kind) {
    case 'published':
      return `${entry.by.kind === 'heist' ? 'A minion' : 'Margo'} published the board: ${entry.card.options.length} options${entry.releases.length === 0 ? '' : `, releasing ${entry.releases.length} ${entry.releases.length === 1 ? 'heist' : 'heists'}`}.`;
    case 'answered':
      return `${entry.by === 'owner' ? 'You answered' : 'Margo recorded your answer'}: ${entry.says}${entry.note === null ? '' : ` (note: ${entry.note})`}.`;
    case 'approved':
      return `Approved: ${entry.says}${entry.note === null ? '' : ` (note: ${entry.note})`}.`;
  }
}

export function mountPlanBoard(root: HTMLElement, options: PlanBoardOptions): PlanBoardHandle {
  const { planId, question } = options;
  let current: PlanBoardOptions = options;
  const card = question.card;
  const board = card.board;
  if (card.kind !== 'options' || board === undefined) throw new Error(`mountPlanBoard: card "${question.key}" is not a decision board`);
  const buildPlan: BuildPlan | null = current.document?.build ?? null;
  const optionsView = displayOptions(card);

  let selected = question.answer?.kind === 'option' ? question.answer.optionId : (card.recommendedOption ?? optionsView[0]?.option.id ?? '');
  if (!optionsView.some((entry) => entry.option.id === selected)) selected = optionsView[0]?.option.id ?? '';
  let active = Math.max(0, optionsView.findIndex((entry) => entry.option.id === selected));
  let note = question.note ?? '';
  let approving = false;
  let asking = false;
  const answeredOption = question.answer !== null && question.answer.kind === 'option' ? question.answer.optionId : null;
  let status = question.status === 'answered' && answeredOption !== null
    ? `Chosen: ${optionsView.find((entry) => entry.option.id === answeredOption)?.option.label ?? answeredOption}.`
    : '';
  let refusal: string | null = null;
  let history: readonly PlanBoardHistoryEntryJson[] | null = null;
  let historyError: string | null = null;
  let historyLoading = false;
  let rootNode: HTMLElement | null = null;

  const section = el('section', 'plan-board');
  section.dataset['boardKey'] = question.key;
  section.setAttribute('aria-labelledby', `plan-board-${question.key}-title`);

  const title = el('h3', 'plan-board__question', card.question);
  title.id = `plan-board-${question.key}-title`;
  section.append(title);
  if (card.tag !== null) section.append(el('span', 'pp-chip plan-board__tag', card.tag));
  section.append(el('p', 'plan-board__context', card.context));

  const recommended = optionsView.find((entry) => entry.recommended) ?? optionsView[0];
  if (recommended !== undefined && card.recommendation !== null) {
    const pick = el('p', 'plan-board__recommend');
    pick.append(el('b', 'plan-board__recommend-lead', 'Margo recommends: '), el('span', 'plan-board__recommend-option', recommended.option.label), ` — ${card.recommendation}`);
    section.append(pick);
  }
  if (card.pictures !== undefined && card.pictures.length > 0) {
    section.append(options.pictures.figure({ planId, place: `board:${question.key}`, refs: card.pictures, label: card.question }));
  }

  const grid = el('div', 'plan-board__options');
  grid.setAttribute('role', 'radiogroup');
  grid.setAttribute('aria-labelledby', title.id);
  grid.dataset['count'] = String(optionsView.length);
  const radios = new Map<string, HTMLElement>();
  const cards = new Map<string, HTMLElement>();

  const syncSelection = (): void => {
    for (const [id, node] of radios) {
      const checked = id === selected;
      node.setAttribute('aria-checked', String(checked));
      node.tabIndex = checked ? 0 : -1;
    }
    for (const [id, node] of cards) node.dataset['active'] = String(optionsView[active]?.option.id === id);
    const current = optionsView[active];
    if (current !== undefined) flipStatus.textContent = `Option ${active + 1} of ${optionsView.length}: ${current.option.label}${current.option.id === selected ? ' · selected' : ''}`;
  };

  const choose = (id: string, focus = false): void => {
    selected = id;
    const index = optionsView.findIndex((entry) => entry.option.id === id);
    if (index >= 0) active = index;
    syncSelection();
    if (focus) radios.get(id)?.focus({ preventScroll: true });
  };

  for (const entry of optionsView) {
    const { option, recommended: pick } = entry;
    const holder = el('div', 'plan-board__option');
    holder.dataset['option'] = option.id;
    const radio = button('plan-board__pick', '');
    radio.setAttribute('role', 'radio');
    radio.setAttribute('aria-checked', 'false');
    radio.dataset['option'] = option.id;
    if (pick) {
      radio.dataset['recommended'] = 'true';
      const chip = el('span', 'pp-chip plan-board__chip', 'Recommended');
      radio.append(chip);
    }
    radio.append(el('span', 'plan-board__label', option.label));
    radio.append(el('span', 'plan-board__consequence', option.consequence));
    if (option.tradeoffs !== undefined) {
      const trade = el('span', 'plan-board__tradeoffs');
      trade.append(el('b', '', 'Tradeoffs: '), option.tradeoffs);
      radio.append(trade);
    }
    const picture = optionTile(options.pictures, planId, question.key, option, option.label);
    if (picture !== null) {
      radio.append(picture.picture);
      radio.setAttribute('aria-describedby', picture.describedBy);
    }
    radio.addEventListener('click', () => choose(option.id));
    radio.addEventListener('keydown', (event) => {
      const handled = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End', ' ', 'Enter'];
      if (!handled.includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const at = optionsView.findIndex((candidate) => candidate.option.id === option.id);
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        const next = optionsView[(at + 1) % optionsView.length]!;
        active = (at + 1) % optionsView.length;
        choose(next.option.id, true);
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        const prev = optionsView[(at - 1 + optionsView.length) % optionsView.length]!;
        active = (at - 1 + optionsView.length) % optionsView.length;
        choose(prev.option.id, true);
      } else if (event.key === 'Home') {
        active = 0;
        choose(optionsView[0]!.option.id, true);
      } else if (event.key === 'End') {
        active = optionsView.length - 1;
        choose(optionsView[optionsView.length - 1]!.option.id, true);
      } else {
        choose(option.id);
      }
    });
    radios.set(option.id, radio);
    cards.set(option.id, holder);
    holder.append(radio);
    if (picture !== null) holder.append(picture.larger);
    grid.append(holder);
  }
  section.append(grid);

  // Phone flip controls: the grid shows one option at a time under 640px
  // and these move between them; desktop shows the whole compare grid.
  const flip = el('div', 'plan-board__flip');
  const prev = button('plan-board__flip-btn', '‹ Previous');
  const next = button('plan-board__flip-btn', 'Next ›');
  const flipStatus = el('span', 'plan-board__flip-status');
  flipStatus.setAttribute('aria-live', 'polite');
  prev.addEventListener('click', () => {
    active = (active - 1 + optionsView.length) % optionsView.length;
    syncSelection();
  });
  next.addEventListener('click', () => {
    active = (active + 1) % optionsView.length;
    syncSelection();
  });
  flip.append(prev, next, flipStatus);
  section.append(flip);

  const noteLabel = el('label', 'lbl plan-board__note-label', 'A note with your choice');
  const noteBox = el('textarea', 'plan-board__note');
  noteBox.id = `plan-board-${question.key}-note`;
  noteBox.rows = 2;
  noteBox.maxLength = 1_000;
  noteBox.placeholder = 'Optional: what matters most to you about this choice';
  noteBox.value = note;
  noteLabel.htmlFor = noteBox.id;
  noteBox.addEventListener('input', () => {
    note = noteBox.value;
    paint();
  });
  section.append(noteLabel, noteBox);

  const askRow = el('div', 'plan-board__ask-row');
  const askBox = el('input', 'plan-board__ask-box');
  askBox.type = 'text';
  askBox.id = `plan-board-${question.key}-ask`;
  askBox.maxLength = 20_000;
  askBox.placeholder = 'What would you like to see another way?';
  const askLabel = el('label', 'lbl plan-board__ask-label', 'Ask for another take');
  askLabel.htmlFor = askBox.id;
  askBox.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      void askAgain();
    }
  });
  const ask = button('plan-board__ask', 'Ask for another take');
  ask.addEventListener('click', () => { void askAgain(); });
  askRow.append(askLabel, askBox, ask);
  section.append(askRow);

  const approveRow = el('div', 'plan-board__approve-row');
  const approve = button('plan-board__approve', APPROVE_BOARD_LABEL);
  const waitLine = el('p', 'plan-board__wait');
  waitLine.id = `plan-board-${question.key}-wait`;
  approve.setAttribute('aria-describedby', waitLine.id);
  approve.addEventListener('click', () => { void approveChoice(); });
  approveRow.append(approve, waitLine);
  section.append(approveRow);

  const statusLine = el('p', 'plan-board__status');
  statusLine.setAttribute('role', 'status');
  section.append(statusLine);
  const errorLine = el('p', 'plan-board__error');
  errorLine.setAttribute('role', 'alert');
  section.append(errorLine);

  // Bounded history, read only when the owner opens it.
  let historyWrap: HTMLElement | null = null;
  let historyButton: HTMLButtonElement | null = null;
  if (current.onHistory !== undefined) {
    historyButton = button('plan-board__history-btn', 'Board history');
    historyButton.addEventListener('click', () => { void openHistory(); });
    historyWrap = el('div', 'plan-board__history');
    historyWrap.hidden = true;
    section.append(historyButton, historyWrap);
  }

  root.replaceChildren(section);
  rootNode = section;

  interface Computed {
    readonly wait: string | null;
    readonly ticks: readonly string[];
    readonly copy: boolean;
    readonly refused: string | null;
  }

  function compute(): Computed {
    if (current.archived) return { wait: 'This plan is archived: the board takes no choice.', ticks: [], copy: false, refused: null };
    if (question.status === 'withdrawn') return { wait: 'Margo took this board back.', ticks: [], copy: false, refused: null };
    if (current.turn === 'thinking') return { wait: `Margo is working on the plan. Approve once she has finished, so what you approve is what you read.`, ticks: [], copy: false, refused: null };
    if (current.turn === 'queued') return { wait: `Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.`, ticks: [], copy: false, refused: null };
    const build = current.build;
    if (build === null || build.sha256 === null || buildPlan === null || current.document === null) {
      return { wait: 'Reading the newest build plan…', ticks: [], copy: false, refused: null };
    }
    if (build.revision !== current.revision) return { wait: 'Reading the newest version…', ticks: [], copy: false, refused: null };
    if (build.status?.summary.unreadable === true) return { wait: 'GC can\'t tell how this build stands: ask Gru to look into it.', ticks: [], copy: false, refused: null };
    const releases = boardReleases(card);
    const heistKeys = new Set(buildPlan.heists.map((heist) => heist.key));
    const unknown = releases.filter((key) => !heistKeys.has(key));
    if (unknown.length > 0) {
      return {
        wait: `This board releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan no longer has: ask Margo to reword the board.`,
        ticks: [], copy: false, refused: null,
      };
    }
    // The board's own hold is what its choice releases: compute the heists'
    // standing as if the board were answered, so its holds do not block them.
    const holds = build.holds.filter((hold) => hold.key !== question.key);
    const facts = buildFactsOf(buildPlan, { heists: build.heists, dropped: build.dropped, holds, limits: build.limits, approvals: build.approvals }, true);
    const blocked = blockedTicks(facts);
    const released = releases.filter((key) => heistKeys.has(key));
    const tickable = released.filter((key) => tickKind(facts, key) !== null && !blocked.has(key));
    const blockedReleased = released.filter((key) => tickKind(facts, key) !== null && blocked.has(key));
    if (blockedReleased.length > 0) {
      const why = blockedReleased.map((key) => {
        const title = buildPlan.heists.find((heist) => heist.key === key)?.title ?? key;
        return `${title}: ${blocked.get(key)}`;
      }).join(' ');
      return { wait: why, ticks: [], copy: false, refused: null };
    }
    const copyCurrent = build.blueprintFile.current;
    const copyLimit = build.limits.find((limit) => limit.kind === 'blueprint');
    const copy = !copyCurrent && copyLimit === undefined;
    const effect = approvalEffect(facts, new Set(tickable), copy, true);
    const refused = effect.refusal?.words ?? null;
    const wait = boardWait({
      planName: current.planName,
      turn: current.turn,
      agreed: build.shape === 'agreed',
      repo: build.repo,
      notesWaiting: build.notesWaiting ?? [],
      unreadable: false,
      sameVersion: true,
      refusal: refused,
      releases: tickable.length,
    });
    return { wait, ticks: tickable, copy, refused };
  }

  function paint(): void {
    const state = compute();
    approve.textContent = approving ? 'Approving…' : APPROVE_BOARD_LABEL;
    if (approving || state.wait !== null) approve.setAttribute('aria-disabled', 'true');
    else approve.removeAttribute('aria-disabled');
    waitLine.textContent = state.wait ?? '';
    waitLine.hidden = state.wait === null;
    statusLine.textContent = status;
    statusLine.hidden = status === '';
    errorLine.textContent = refusal ?? '';
    errorLine.hidden = refusal === null;
    ask.textContent = asking ? 'Asking…' : 'Ask for another take';
    if (asking) ask.setAttribute('aria-disabled', 'true');
    else ask.removeAttribute('aria-disabled');
  }

  async function approveChoice(): Promise<void> {
    if (approving) return;
    const state = compute();
    if (state.wait !== null || current.build === null || current.build.sha256 === null) return;
    approving = true;
    refusal = null;
    status = '';
    paint();
    try {
      const trimmed = note.trim();
      const result = await current.onApprove({
        revision: current.build.revision,
        sha256: current.build.sha256,
        selected: state.ticks,
        blueprintFile: state.copy,
        decision: {
          key: question.key,
          optionId: selected,
          note: trimmed === '' ? null : trimmed,
          cardRevision: question.cardRevision,
        },
      });
      status = result.again ? 'This choice went through already: nothing is handed over twice.' : `Choice approved: ${optionsView.find((entry) => entry.option.id === selected)?.option.label ?? selected}.`;
      current.onApproved?.(result);
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    } finally {
      approving = false;
      if (rootNode !== null && rootNode.isConnected) paint();
    }
  }

  async function askAgain(): Promise<void> {
    if (asking) return;
    asking = true;
    refusal = null;
    paint();
    try {
      const words = askBox.value.trim() === '' ? 'Another take, please: what would this look like another way?' : askBox.value.trim();
      await current.onAsk(words);
      askBox.value = '';
      status = `Asked Margo for another take: ${words}`;
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error);
    } finally {
      asking = false;
      if (rootNode !== null && rootNode.isConnected) paint();
    }
  }

  async function openHistory(): Promise<void> {
    if (historyWrap === null || historyButton === null || current.onHistory === undefined) return;
    const opening = historyWrap.hidden;
    historyWrap.hidden = !opening;
    if (!opening) return;
    if (history !== null) {
      renderHistory();
      return;
    }
    historyLoading = true;
    historyError = null;
    renderHistory();
    try {
      history = (await current.onHistory()).slice(-20);
    } catch (error) {
      historyError = error instanceof Error ? error.message : String(error);
    } finally {
      historyLoading = false;
      if (rootNode !== null && rootNode.isConnected) renderHistory();
    }
  }

  function renderHistory(): void {
    if (historyWrap === null) return;
    historyWrap.replaceChildren();
    if (historyLoading) {
      historyWrap.append(el('p', 'plan-board__history-empty', 'Reading the board’s history…'));
      return;
    }
    if (historyError !== null) {
      historyWrap.append(el('p', 'plan-board__history-error', historyError));
      return;
    }
    if (history === null || history.length === 0) {
      historyWrap.append(el('p', 'plan-board__history-empty', 'No history for this board yet.'));
      return;
    }
    const list = el('ol', 'plan-board__history-list');
    for (const entry of history) {
      const item = el('li', 'plan-board__history-item', historyLine(entry));
      item.dataset['kind'] = entry.kind;
      list.append(item);
    }
    historyWrap.append(list);
  }

  syncSelection();
  paint();

  return {
    root: section,
    update(next: PlanBoardOptions): void {
      if (next.planId !== planId || next.question.key !== question.key || next.question.cardRevision !== question.cardRevision) return;
      current = next;
      if (rootNode !== null && rootNode.isConnected) paint();
    },
    destroy(): void {
      rootNode = null;
      root.replaceChildren();
    },
  };
}

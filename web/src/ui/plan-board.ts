/**
 * A native decision board (#745, docs/PLAN-ROOM.md "Decision boards"): the
 * owner compares two to four genuinely different options, recommendation
 * first, with consequence, tradeoffs and stills or clips, picks one with an
 * optional note, then approves once ("Approve and build: <the pick>") to record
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
 * Each option shows a radio mark and reads "Chosen" when picked; the
 * approval button names the pick. On a desktop the options' rows line up
 * (title, description, tradeoffs, picture, its button), so the pictures sit
 * on one line. BUILD's inline board can open the same board wide over the
 * page ("Wider"); Escape or Close brings it back.
 *
 * Accessible by construction: a radio group with arrow keys and a roving
 * tab stop that follows the shown option, a visible focus, the
 * recommendation marked in words, a phone single-column stack with
 * next/previous (no horizontal overflow), a full-size viewer with its own
 * focus trap, 200% text, dark and forced-colors tokens, and no motion when
 * the system asks for less.
 */

import type { BlueprintDocument, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import type { PlanBoardApprovalDecision } from '../../../src/plans/board.js';
import type { PlanBoardHistoryEntryJson } from '../lib/plan-client.js';
import type { PlanBuildApproveInput, PlanBuildApprovedJson, PlanBuildJson } from '../lib/plan-client.js';
import type { PlanCardJson, PlanCardOptionJson, PlanQuestionJson } from '../lib/plan-deck.js';
import { approvalEffect, openBoardPress, tickKind } from '../../../src/plans/build-rules.js';
import { DEFAULT_BUILD_HEIST_PROFILE } from '../../../src/plans/profile-names.js';
import { BOARD_AGREE_FIRST_WORDS, approveBoardLabel, boardReleases, boardOptionOrder, boardWait } from '../lib/plan-board.js';
import { el } from './dom.js';
import { openModal, type ModalHandle } from './modal.js';
import type { PictureTile } from './plan-pictures.js';
import '../styles/plan-board.css';

export interface PlanBoardPictures {
  figure(options: { readonly planId: string; readonly place: string; readonly refs: readonly string[]; readonly label?: string }): HTMLElement;
  tile(options: { readonly planId: string; readonly place: string; readonly refs: readonly string[]; readonly label?: string }): PictureTile;
}

export interface PlanBoardDraft {
  readonly optionId: string | null;
  readonly note: string;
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
  /** Why this board is only to read (an older Blueprint revision, for
   * example); absent or null when it can be answered. */
  readonly readOnlyReason?: string | null;
  /** True when the deck draws the card's head, question and context itself. */
  readonly embedded?: boolean;
  /** The owner's kept choice and note for this card, carried across a reword. */
  readonly draft?: PlanBoardDraft;
  onDraft?(draft: PlanBoardDraft): void;
  /** A refusal to show at mount (the card was refreshed after a refusal). */
  readonly initialError?: string | null;
  onErrorChange?(message: string | null): void;
  /** Prefix for `data-owner-focus-key` on the board's controls (FOR YOU's
   * snapshot re-render restores focus to the control the owner was on). */
  readonly focusPrefix?: string;
  readonly pictures: PlanBoardPictures;
  /** Offer "Wider": the same board, wide over the page (BUILD's inline
   * board; the Plan room's deck is wide already). */
  readonly wider?: boolean;
  /** In a game plan, the task profile the owner picked on the waves for a
   * heist, if any (the Plan room's waves; FOR YOU has none). */
  readonly profileFor?: (key: string) => string | undefined;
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
   * host's to re-render, so it is ignored here. */
  update(options: PlanBoardOptions): void;
  destroy(): void;
}

interface OptionView {
  readonly option: PlanCardOptionJson;
  readonly recommended: boolean;
}

let boardMounts = 0;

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

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

export function mountPlanBoard(root: HTMLElement, options: PlanBoardOptions): PlanBoardHandle {
  const uid = (boardMounts += 1);
  const { planId, question } = options;
  const card = question.card;
  const board = card.board;
  if (card.kind !== 'options' || board === undefined) throw new Error(`mountPlanBoard: card "${question.key}" is not a decision board`);
  const idBase = `plan-board-${uid}-${question.key}`;
  const initialCardJson = JSON.stringify(card);
  const optionsView = displayOptions(card);
  let current: PlanBoardOptions = options;

  const validOption = (id: string | null | undefined): string | null =>
    id !== null && id !== undefined && optionsView.some((entry) => entry.option.id === id) ? id : null;
  const answeredOption = question.answer !== null && question.answer.kind === 'option' ? question.answer.optionId : null;
  const draftOption = validOption(options.draft?.optionId);
  let selected = draftOption ?? validOption(answeredOption) ?? optionsView[0]?.option.id ?? '';
  let active = Math.max(0, optionsView.findIndex((entry) => entry.option.id === selected));
  let note = options.draft !== undefined ? options.draft.note : (question.note ?? '');
  let approving = false;
  let asking = false;
  let completed: string | null = null;
  let status = '';
  let refusal: string | null = options.initialError ?? null;
  let history: readonly PlanBoardHistoryEntryJson[] | null = null;
  let historyError: string | null = null;
  let historyLoading = false;
  let rootNode: HTMLElement | null = null;
  let wide: ModalHandle | null = null;

  const focus = (node: HTMLElement, part: string): void => {
    if (current.focusPrefix !== undefined) node.dataset.ownerFocusKey = `${current.focusPrefix}:${part}`;
  };

  const section = el('section', 'plan-board');
  section.dataset['boardKey'] = question.key;
  if (current.embedded === true) section.setAttribute('aria-label', card.question);
  else section.setAttribute('aria-labelledby', `${idBase}-title`);

  const wider = current.wider === true ? button('plan-board__wider', 'Wider') : null;
  if (wider !== null) {
    const tools = el('div', 'plan-board__tools');
    wider.title = 'Opens this board wide over the page';
    focus(wider, 'wider');
    wider.addEventListener('click', () => { openWide(); });
    tools.append(wider);
    section.append(tools);
  }

  if (current.embedded !== true) {
    const title = el('h3', 'plan-board__question', card.question);
    title.id = `${idBase}-title`;
    section.append(title);
    if (card.tag !== null) section.append(el('span', 'pp-chip plan-board__tag', card.tag));
    section.append(el('p', 'plan-board__context', card.context));
  }

  const recommended = optionsView.find((entry) => entry.recommended) ?? optionsView[0];
  if (recommended !== undefined && card.recommendation !== null) {
    const pick = el('p', 'plan-board__recommend');
    pick.append(el('b', 'plan-board__recommend-lead', 'Margo recommends: '), el('span', 'plan-board__recommend-option', recommended.option.label), ` — ${card.recommendation}`);
    section.append(pick);
  }
  if (card.pictures !== undefined && card.pictures.length > 0) {
    section.append(current.pictures.figure({ planId, place: `board:${question.key}`, refs: card.pictures, label: card.question }));
  }

  const grid = el('div', 'plan-board__options');
  grid.setAttribute('role', 'radiogroup');
  if (current.embedded === true) grid.setAttribute('aria-label', card.question);
  else grid.setAttribute('aria-labelledby', `${idBase}-title`);
  grid.dataset['count'] = String(optionsView.length);
  const radios = new Map<string, HTMLElement>();
  const cards = new Map<string, HTMLElement>();
  const states = new Map<string, HTMLElement>();

  const approvalDecision = (): PlanBoardApprovalDecision | null => {
    const approvals = current.build?.approvals ?? [];
    for (let at = approvals.length - 1; at >= 0; at -= 1) {
      const decision = approvals[at]?.boardDecision;
      if (decision !== undefined && decision.key === question.key) return decision;
    }
    return null;
  };
  const isLocked = (): boolean =>
    current.archived || (current.readOnlyReason !== undefined && current.readOnlyReason !== null) ||
    current.question.status === 'withdrawn' || current.question.status === 'answered' ||
    approvalDecision() !== null || completed !== null;

  const syncSelection = (): void => {
    for (const [id, node] of radios) {
      const checked = id === selected;
      node.setAttribute('aria-checked', String(checked));
      node.tabIndex = id === optionsView[active]?.option.id ? 0 : -1;
      if (isLocked()) node.setAttribute('aria-disabled', 'true');
      else node.removeAttribute('aria-disabled');
    }
    for (const [id, node] of cards) node.dataset['active'] = String(optionsView[active]?.option.id === id);
    for (const [id, node] of states) node.textContent = id === selected ? 'Chosen' : 'Choose this';
    const now = optionsView[active];
    if (now !== undefined) flipStatus.textContent = `Option ${active + 1} of ${optionsView.length}: ${now.option.label}${now.option.id === selected ? ' · selected' : ''}`;
  };

  const notifyDraft = (): void => {
    current.onDraft?.({ optionId: selected, note });
  };

  const choose = (id: string, focusRadio = false): void => {
    if (isLocked()) return;
    selected = id;
    const index = optionsView.findIndex((entry) => entry.option.id === id);
    if (index >= 0) active = index;
    // paint, not only the radios: the approval button names the pick.
    paint();
    notifyDraft();
    if (focusRadio) radios.get(id)?.focus({ preventScroll: true });
  };

  for (const entry of optionsView) {
    const { option, recommended: pick } = entry;
    const holder = el('div', 'plan-board__option');
    holder.dataset['option'] = option.id;
    const radio = button('plan-board__pick', '');
    radio.setAttribute('role', 'radio');
    radio.setAttribute('aria-checked', 'false');
    radio.dataset['option'] = option.id;
    focus(radio, `option:${option.id}`);
    // The radio mark and its words are for the eye: the radio role already
    // says which option is checked.
    const markRow = el('span', 'plan-board__mark-row');
    const choice = el('span', 'plan-board__choice');
    choice.setAttribute('aria-hidden', 'true');
    const state = el('span', 'plan-board__state', 'Choose this');
    choice.append(el('span', 'plan-board__mark'), state);
    states.set(option.id, state);
    markRow.append(choice);
    if (pick) {
      radio.dataset['recommended'] = 'true';
      const chip = el('span', 'pp-chip plan-board__chip', 'Recommended');
      markRow.append(chip);
    }
    radio.append(markRow);
    radio.append(el('span', 'plan-board__label', option.label));
    radio.append(el('span', 'plan-board__consequence', option.consequence));
    if (option.tradeoffs !== undefined) {
      const trade = el('span', 'plan-board__tradeoffs');
      trade.append(el('b', '', 'Tradeoffs: '), option.tradeoffs);
      radio.append(trade);
    }
    const picture = optionTile(current.pictures, planId, question.key, option, option.label);
    if (picture !== null) {
      radio.append(picture.picture);
      radio.setAttribute('aria-describedby', picture.describedBy);
      picture.larger.classList.add('plan-board__larger');
    }
    radio.addEventListener('click', () => {
      const index = optionsView.findIndex((candidate) => candidate.option.id === option.id);
      if (isLocked()) {
        active = index >= 0 ? index : active;
        syncSelection();
        return;
      }
      choose(option.id);
    });
    radio.addEventListener('keydown', (event) => {
      const handled = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End', ' ', 'Enter'];
      if (!handled.includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      const at = optionsView.findIndex((candidate) => candidate.option.id === option.id);
      let nextIndex = at;
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') nextIndex = (at + 1) % optionsView.length;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') nextIndex = (at - 1 + optionsView.length) % optionsView.length;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = optionsView.length - 1;
      const target = optionsView[nextIndex]!;
      if (isLocked()) {
        active = nextIndex;
        syncSelection();
        radios.get(target.option.id)?.focus({ preventScroll: true });
      } else {
        active = nextIndex;
        choose(target.option.id, true);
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
  focus(prev, 'flip:prev');
  focus(next, 'flip:next');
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

  const releaseLine = el('p', 'plan-board__releases');
  section.append(releaseLine);

  const noteLabel = el('label', 'lbl plan-board__note-label', 'A note with your choice');
  const noteBox = el('textarea', 'plan-board__note');
  noteBox.id = `${idBase}-note`;
  noteBox.rows = 2;
  noteBox.maxLength = 1_000;
  noteBox.placeholder = 'Optional: what matters most to you about this choice';
  noteBox.value = note;
  focus(noteBox, 'note');
  noteLabel.htmlFor = noteBox.id;
  noteBox.addEventListener('input', () => {
    if (isLocked()) return;
    note = noteBox.value;
    notifyDraft();
    paint();
  });
  section.append(noteLabel, noteBox);

  const askRow = el('div', 'plan-board__ask-row');
  const askBox = el('input', 'plan-board__ask-box');
  askBox.type = 'text';
  askBox.id = `${idBase}-ask`;
  askBox.maxLength = 20_000;
  askBox.placeholder = 'What would you like to see another way?';
  focus(askBox, 'ask-box');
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
  focus(ask, 'ask');
  ask.addEventListener('click', () => { void askAgain(); });
  askRow.append(askLabel, askBox, ask);
  section.append(askRow);

  const approveRow = el('div', 'plan-board__approve-row');
  const approve = button('plan-board__approve', 'Approve');
  focus(approve, 'approve');
  const waitLine = el('p', 'plan-board__wait');
  waitLine.id = `${idBase}-wait`;
  approve.setAttribute('aria-describedby', waitLine.id);
  approve.addEventListener('click', () => { void approveChoice(); });
  approveRow.append(approve, waitLine);
  const statusLine = el('p', 'plan-board__status');
  statusLine.setAttribute('role', 'status');
  const errorLine = el('p', 'plan-board__error');
  errorLine.setAttribute('role', 'alert');
  // Approve, its wait line, what happened and a refusal stay together: in
  // the wide view they hold the dialog's foot while the options scroll.
  const foot = el('div', 'plan-board__foot');
  foot.append(approveRow, statusLine, errorLine);
  section.append(foot);

  // Bounded history, read only when the owner opens it.
  let historyWrap: HTMLElement | null = null;
  let historyButton: HTMLButtonElement | null = null;
  if (current.onHistory !== undefined) {
    historyButton = button('plan-board__history-btn', 'Board history');
    focus(historyButton, 'history');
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
    /** In a game plan, the profile each released heist handed over for the
     * first time goes with, as the waves would send it. */
    readonly profiles?: Readonly<Record<string, string>>;
    readonly copy: boolean;
    readonly refused: string | null;
    /** Released heists the approval hands over again carrying the choice. */
    readonly again: readonly string[];
    /** Heists the board does not release that go with them. */
    readonly along: readonly string[];
    /** Heists that go and still wait for another open board's choice (#819). */
    readonly held: readonly string[];
  }

  /** Released heists handed over before the choice that have not started, or
   * that stopped: the approval hands them over again carrying it (#745
   * review). */
  function goesAgain(build: PlanBuildJson | null, releases: readonly string[]): readonly string[] {
    return releases.filter((key) => {
      const heist = build?.heists.find((candidate) => candidate.key === key);
      if (heist === undefined) return false;
      return heist.handover === 'changed' || heist.handover === 'failed' ||
        (heist.handover === 'handed-over' && (heist.entry?.state === 'waiting' || heist.entry?.state === 'ready'));
    });
  }

  function releaseWords(state: Computed): string {
    const buildPlan: BuildPlan | null = current.document?.build ?? null;
    const releases = boardReleases(current.question.card);
    const titles = releases.map((key) => buildPlan?.heists.find((heist) => heist.key === key)?.title ?? key);
    const build = current.build;
    let lead: string;
    if (releases.length === 0) {
      lead = 'This board records your choice; it releases no heists.';
    } else {
      const handed = releases.every((key) => {
        const heist = build?.heists.find((candidate) => candidate.key === key);
        return heist !== undefined && heist.handover !== 'new';
      });
      const again = state.again.length > 0 ? state.again : goesAgain(build, releases);
      const titleOf = (key: string): string => titles[releases.indexOf(key)] ?? key;
      if (again.length > 0) {
        const kept = releases.filter((key) => !again.includes(key) && build?.heists.find((candidate) => candidate.key === key)?.handover !== 'new');
        const keptWords = kept.length === 0 ? '' : `; ${joinNames(kept.map(titleOf))} ${kept.length === 1 ? 'has' : 'have'} started and ${kept.length === 1 ? 'keeps its' : 'keep their'} work`;
        lead = `Releases for the build: ${joinNames(titles)}. ${joinNames(again.map(titleOf))} ${again.length === 1 ? 'goes' : 'go'} again, carrying your choice${keptWords}.`;
      } else {
        lead = handed ? `Already handed over: ${joinNames(titles)}.` : `Releases for the build: ${joinNames(titles)}.`;
      }
    }
    const name = (keys: readonly string[]): string => joinNames(keys.map((key) => buildPlan?.heists.find((heist) => heist.key === key)?.title ?? key));
    if (state.along.length > 0) lead += ` ${name(state.along)} ${state.along.length === 1 ? 'goes' : 'go'} along.`;
    if (state.held.length > 0) lead += ` ${name(state.held)} still ${state.held.length === 1 ? 'waits' : 'wait'} for your choice on another board.`;
    return `${lead}${build === null ? '' : build.repo === null ? ' No repository yet: name it on the build plan first.' : ` Build in ${build.repo}.`}`;
  }

  function chosenLabel(): string {
    const answer = current.question.answer;
    if (answer !== null && answer.kind === 'option') return optionsView.find((entry) => entry.option.id === answer.optionId)?.option.label ?? answer.optionId;
    const decision = approvalDecision();
    return decision === null ? '' : optionsView.find((entry) => entry.option.id === decision.optionId)?.option.label ?? decision.optionId;
  }

  function compute(): Computed {
    const questionNow = current.question;
    const build = current.build;
    const buildPlan: BuildPlan | null = current.document?.build ?? null;
    const empty = (wait: string): Computed => ({ wait, ticks: [], copy: false, refused: null, again: [], along: [], held: [] });
    if (current.readOnlyReason !== undefined && current.readOnlyReason !== null && current.readOnlyReason.trim() !== '') return empty(current.readOnlyReason);
    if (current.archived) return empty('This plan is archived: the board takes no choice.');
    if (questionNow.status === 'withdrawn') return empty('Margo took this board back.');
    const decision = approvalDecision();
    if (decision !== null) return empty(`This choice was approved: ${decision.says}.`);
    if (questionNow.status === 'answered') return empty(`This board was answered: ${chosenLabel()}.`);
    if (completed !== null) return empty(completed);
    if (current.turn === 'thinking') return empty(`Margo is working on the plan. Approve once she has finished, so what you approve is what you read.`);
    if (current.turn === 'queued') return empty(`Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.`);
    if (build === null || build.sha256 === null || buildPlan === null || current.document === null) return empty('Reading the newest build plan…');
    if (build.revision !== current.revision) return empty('Reading the newest version…');
    if (build.status?.summary.unreadable === true) return empty('GC can\'t tell how this build stands: ask Gru to look into it.');
    // A GC that offers the press (#808) has the owner agree on the build plan.
    if (build.shape !== 'agreed') return empty(build.agree !== undefined && build.agree !== null ? BOARD_AGREE_FIRST_WORDS : 'This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    if (build.repo === null) return empty(`${current.planName} has no repository yet: name it on the build plan's waves view, then approve the board.`);
    if ((build.notesWaiting ?? []).length > 0) {
      const notes = build.notesWaiting;
      return empty(`Margo has not closed ${notes.length === 1 ? `your note ${notes[0]!.id} on ${notes[0]!.on}` : `your notes ${notes.map((note) => note.id).join(', ')}`} yet: approve once she has, so the plan you approve takes ${notes.length === 1 ? 'it' : 'them'} in.`);
    }
    const releases = boardReleases(questionNow.card);
    const heistKeys = new Set(buildPlan.heists.map((heist) => heist.key));
    const unknown = releases.filter((key) => !heistKeys.has(key));
    if (unknown.length > 0) {
      return empty(`This board releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan no longer has: ask Margo to reword the board.`);
    }
    // What GC's route does with this press, by the rule it reads itself.
    const press = openBoardPress(current.document, buildPlan, build, { key: question.key, releases });
    if (press.blocked.size > 0) {
      return empty([...press.blocked].map(([key, why]) => `${buildPlan.heists.find((heist) => heist.key === key)?.title ?? key}: ${why}`).join(' '));
    }
    const ticks = buildPlan.heists.map((heist) => heist.key).filter((key) => press.ticks.has(key));
    const copyCurrent = build.blueprintFile.current;
    const copyLimit = build.limits.find((limit) => limit.kind === 'blueprint');
    const copy = !copyCurrent && copyLimit === undefined;
    const effect = approvalEffect(press.facts, press.ticks, copy, true);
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
      releases: ticks.length,
    });
    // A game plan: each heist handed over for the first time goes with a
    // profile, as the waves send it (the owner's pick there, else the
    // Blueprint's, else GC's default); GC refuses one with none.
    const profiles: Record<string, string> = {};
    if (build.gameDev === true) {
      for (const key of ticks) {
        if (tickKind(press.facts, key) !== 'build') continue;
        const own = buildPlan.heists.find((heist) => heist.key === key)?.profile;
        const chosen = current.profileFor?.(key) ?? own ?? DEFAULT_BUILD_HEIST_PROFILE;
        if (chosen !== own) profiles[key] = chosen;
      }
    }
    const elsewhere = new Set(build.holds.filter((hold) => hold.board === true && hold.key !== question.key).flatMap((hold) => hold.heists));
    return {
      wait, ticks, copy, refused, again: releases.filter((key) => goesAgain(build, releases).includes(key) || (press.ticks.has(key) && tickKind(press.facts, key) !== 'build')),
      along: effect.going.filter((key) => !releases.includes(key)), held: effect.going.filter((key) => elsewhere.has(key)), ...(build.gameDev === true ? { profiles } : {}),
    };
  }

  function setRefusal(message: string | null): void {
    refusal = message;
    current.onErrorChange?.(message);
  }

  function displayStatus(): string {
    const decision = approvalDecision();
    if (completed !== null) return completed;
    if (decision !== null) return `Approved: ${decision.says}${decision.note === null ? '' : ` (note: ${decision.note})`}.`;
    if (current.question.status === 'answered' && chosenLabel() !== '') return `Chosen: ${chosenLabel()}.`;
    return status;
  }

  function paint(): void {
    const locked = isLocked();
    const state = compute();
    const effectiveWait = completed !== null ? null : state.wait;
    const pickLabel = optionsView.find((entry) => entry.option.id === selected)?.option.label ?? selected;
    approve.textContent = completed !== null ? 'Choice approved' : approving ? 'Approving…' : approveBoardLabel(pickLabel, state.ticks.length > 0 || state.again.length > 0);
    if (approving || locked || effectiveWait !== null) approve.setAttribute('aria-disabled', 'true');
    else approve.removeAttribute('aria-disabled');
    waitLine.textContent = effectiveWait ?? '';
    waitLine.hidden = effectiveWait === null;
    const shown = displayStatus();
    statusLine.textContent = shown;
    statusLine.hidden = shown === '';
    errorLine.textContent = refusal ?? '';
    errorLine.hidden = refusal === null;
    releaseLine.textContent = releaseWords(state);
    releaseLine.hidden = current.build === null && current.document === null;
    ask.textContent = asking ? 'Asking…' : 'Ask for another take';
    if (asking || locked) ask.setAttribute('aria-disabled', 'true');
    else ask.removeAttribute('aria-disabled');
    askBox.disabled = locked;
    noteBox.readOnly = locked;
    if (noteBox.value !== note) noteBox.value = note;
    syncSelection();
  }

  async function approveChoice(): Promise<void> {
    if (approving || isLocked()) return;
    const state = compute();
    if (state.wait !== null || current.build === null || current.build.sha256 === null) return;
    approving = true;
    status = '';
    setRefusal(null);
    paint();
    try {
      const trimmed = note.trim();
      const result = await current.onApprove({
        revision: current.build.revision,
        sha256: current.build.sha256,
        selected: state.ticks,
        blueprintFile: state.copy,
        ...(state.profiles === undefined ? {} : { profiles: state.profiles }),
        decision: {
          key: question.key,
          optionId: selected,
          note: trimmed === '' ? null : trimmed,
          cardRevision: current.question.cardRevision,
        },
      });
      completed = result.again ? 'This choice went through already: nothing is handed over twice.' : `Choice approved: ${optionsView.find((entry) => entry.option.id === selected)?.option.label ?? selected}.`;
      status = completed;
      current.onApproved?.(result);
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
    } finally {
      approving = false;
      if (rootNode !== null && rootNode.isConnected) paint();
    }
  }

  /** The same board, wide over the page: lent to a dialog, its pick, note
   * and focus kept; Escape or Close returns it to its place and focus to
   * Wider. */
  function openWide(): void {
    if (wide !== null || wider === null) return;
    section.classList.add('plan-board--wide');
    wider.hidden = true;
    wide = openModal({
      title: `Choose an option on ${current.planName}`,
      content: section,
      cardClass: 'plan-board-wide__card',
      initialFocus: radios.get(optionsView[active]?.option.id ?? selected) ?? approve,
      // The pick takes focus where it stands: the dialog opens at its top,
      // the question in view.
      focusWithoutScroll: true,
      onClose: () => {
        wide = null;
        section.classList.remove('plan-board--wide');
        wider.hidden = false;
        if (rootNode !== null && wider.isConnected) wider.focus();
      },
    });
  }

  async function askAgain(): Promise<void> {
    if (asking || isLocked()) return;
    asking = true;
    setRefusal(null);
    paint();
    try {
      const words = askBox.value.trim() === '' ? 'Another take, please: what would this look like another way?' : askBox.value.trim();
      await current.onAsk(words);
      askBox.value = '';
      status = `Asked Margo for another take: ${words}`;
    } catch (error) {
      setRefusal(error instanceof Error ? error.message : String(error));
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
      if (JSON.stringify(next.question.card) !== initialCardJson) return;
      current = next;
      // Update can run while the host is briefly detached during a parent's
      // re-render (FOR YOU rebuilds its list); paint it so reattaching shows
      // the fresh state instead of the previous frame.
      if (rootNode !== null) paint();
    },
    destroy(): void {
      rootNode = null;
      wide?.close();
      root.replaceChildren();
    },
  };
}

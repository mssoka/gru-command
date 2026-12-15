/**
 * The Plan room page (#693, docs/PLAN-ROOM.md "The Plan room page"): the
 * plan picker, the planner's conversation for the shown plan with her live
 * words, the Blueprint as a formatted page, and what is waiting on the
 * owner, with the question deck mounted on demand.
 *
 * Planning never happens in the Gru chat: this page talks to the plan
 * routes only, and each plan keeps its own conversation.
 */

import {
  PlanClientError,
  type PlanClient,
  type PlanConversationJson,
  type PlanMessageJson,
  type PlanQuestionJson,
  type PlanRepositoryJson,
  type PlanStreamEventJson,
  type PlanSummaryJson,
  type PlanTurnJson,
  type PlanViewJson,
} from '../lib/plan-client.js';
import { renderMarkdown } from '../lib/markdown.js';
// The planner's working name lives in one place, the deck's state module.
import { PLANNER_NAME, describeAnswer } from '../lib/plan-deck.js';
import { el } from './dom.js';
import type { PlanDeckHandle, PlanDeckOptions } from './plan-deck.js';

/** How the page puts the question deck up: `mountPlanDeck` from
 * ./plan-deck.ts, or a test double. The page owns the handlers; the deck
 * owns the cards. */
export type PlanDeckMount = (root: HTMLElement, options: PlanDeckOptions) => PlanDeckHandle;

export type PlanRoomClient = Pick<
  PlanClient,
  'list' | 'create' | 'view' | 'answer' | 'park' | 'messages' | 'say' | 'retry' | 'repositories' | 'stream'
>;

/** Where the shown plan lives in the address bar: `/plan/<id>`. */
export interface PlanRoomRouter {
  /** The plan id the address names, or null for `/plan`. */
  current(): string | null;
  go(planId: string, replace: boolean): void;
  /** Back and forward. */
  listen(onChange: () => void): void;
}

export const PLAN_ROOM_PATH = '/plan';
/** The plan this browser showed last, opened again at a bare `/plan`. */
export const LAST_PLAN_KEY = 'gru-plan-last';

export function planIdFromPath(pathname: string): string | null {
  if (pathname !== PLAN_ROOM_PATH && !pathname.startsWith(`${PLAN_ROOM_PATH}/`)) return null;
  const segment = pathname.slice(PLAN_ROOM_PATH.length + 1).split('/')[0] ?? '';
  if (segment === '') return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function planPath(planId: string): string {
  return `${PLAN_ROOM_PATH}/${encodeURIComponent(planId)}`;
}

export interface PlanRoomOptions {
  /** The room's own area under the top bar. */
  readonly root: HTMLElement;
  /** Where the plan picker goes, in the top bar. */
  readonly pickerRoot: HTMLElement;
  readonly client: PlanRoomClient;
  readonly router: PlanRoomRouter;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** Puts the question deck up (`mountPlanDeck`). */
  readonly mountDeck: PlanDeckMount;
  /** The pairing was refused: the page cannot go on without a new one. */
  readonly onUnauthorized: (detail: string) => void;
  /** Waits before each stream reconnect; the last repeats. */
  readonly reconnectDelaysMs?: readonly number[];
}

const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 15_000];

interface LiveTurn {
  /** What she has said since her last tool call. */
  partial: string;
  /** The tool she is running, until she says more. */
  working: string | null;
  /** Her turn ended; the bubble stays until the recorded reply is read. */
  settling: boolean;
}

/** Owner-facing words for a refused request, by the API's code. */
function failureWords(error: unknown): string {
  if (error instanceof PlanClientError) {
    if (error.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** The cards still waiting, in deck order: the unparked ones as asked, then
 * the parked ones, the longest parked first. */
export function waitingQuestions(questions: readonly PlanQuestionJson[]): readonly PlanQuestionJson[] {
  const open = questions.filter((question) => question.status === 'open');
  const active = open.filter((question) => question.parkedAt === null).sort((a, b) => a.seq - b.seq);
  const parked = open
    .filter((question) => question.parkedAt !== null)
    .sort((a, b) => (a.parkedAt! < b.parkedAt! ? -1 : a.parkedAt! > b.parkedAt! ? 1 : a.seq - b.seq));
  return [...active, ...parked];
}

export class PlanRoomView {
  private readonly client: PlanRoomClient;
  private readonly router: PlanRoomRouter;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  private readonly mountDeck: PlanDeckMount;
  private readonly pickerRoot: HTMLElement;
  private readonly onUnauthorized: (detail: string) => void;
  private readonly reconnectDelays: readonly number[];

  // Top bar
  private readonly pickerSelect: HTMLSelectElement;
  private readonly newButton: HTMLButtonElement;
  // Room
  private readonly notice: HTMLElement;
  private readonly newForm: HTMLFormElement;
  private readonly newName: HTMLInputElement;
  private readonly newRepo: HTMLSelectElement;
  private readonly newStatus: HTMLElement;
  private readonly newCancel: HTMLButtonElement;
  private readonly panes: HTMLElement;
  private readonly turnChip: HTMLElement;
  private readonly log: HTMLElement;
  private readonly live: HTMLElement;
  private readonly retryRow: HTMLElement;
  private readonly retryText: HTMLElement;
  private readonly retryButton: HTMLButtonElement;
  private readonly composeForm: HTMLFormElement;
  private readonly composeInput: HTMLTextAreaElement;
  private readonly composeSend: HTMLButtonElement;
  private readonly composeStatus: HTMLElement;
  private readonly scope: HTMLElement;
  private readonly docTitle: HTMLElement;
  private readonly docBody: HTMLElement;
  private readonly waitCount: HTMLElement;
  private readonly sidePane: HTMLElement;
  private readonly waitList: HTMLElement;
  private readonly deckButton: HTMLButtonElement;
  private readonly deckStatus: HTMLElement;
  private readonly decidedHead: HTMLElement;
  private readonly decidedList: HTMLElement;
  private readonly deckLayer: HTMLElement;

  private plans: readonly PlanSummaryJson[] = [];
  private planId: string | null = null;
  private view: PlanViewJson | null = null;
  private messages: PlanMessageJson[] = [];
  private readonly messageNodes = new Map<number, HTMLElement>();
  private turn: PlanTurnJson = { state: 'idle', partial: '' };
  private owed = 0;
  private liveTurn: LiveTurn = { partial: '', working: null, settling: false };
  private deck: PlanDeckHandle | null = null;
  private streamAbort: AbortController | null = null;
  /** The stream has spoken on this connection: it, not a read, says what
   * the turn is doing (a read can be older than the stream's last word). */
  private streamLive = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Bumped whenever another plan is shown: older work never paints. */
  private generation = 0;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private sending = false;
  private retrying = false;
  private repositoriesLoaded = false;
  private stopped = false;

  constructor(options: PlanRoomOptions) {
    this.client = options.client;
    this.router = options.router;
    this.storage = options.storage;
    this.mountDeck = options.mountDeck;
    this.onUnauthorized = options.onUnauthorized;
    this.reconnectDelays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;

    // ── Top bar: the picker and "New plan".
    this.pickerSelect = el('select', 'pp-input plan-picker__select');
    this.pickerSelect.id = 'plan-picker';
    this.pickerSelect.setAttribute('aria-label', 'Plan');
    this.pickerSelect.addEventListener('change', () => {
      const id = this.pickerSelect.value;
      if (id !== '' && id !== this.planId) {
        this.router.go(id, false);
        void this.show(id);
      }
    });
    this.newButton = el('button', 'pp-btn pp-btn--secondary plan-picker__new', '+ New plan');
    this.newButton.type = 'button';
    this.newButton.id = 'plan-new';
    this.newButton.addEventListener('click', () => this.openNewForm());
    this.pickerRoot = options.pickerRoot;
    options.pickerRoot.replaceChildren(this.pickerSelect, this.newButton);
    this.pickerSelect.hidden = true;

    // ── Notices (a refused plan, an archived one, a lost connection).
    this.notice = el('div', 'plan-room__notice');
    this.notice.setAttribute('role', 'status');
    this.notice.hidden = true;

    // ── New plan form.
    this.newForm = el('form', 'pp-card plan-new');
    this.newForm.id = 'plan-new-form';
    this.newForm.hidden = true;
    const newTitle = el('h2', 'plan-new__title', 'Start a plan');
    const newLede = el('p', 'plan-new__lede', `Give it a name. Then tell ${PLANNER_NAME} the idea, in your own words.`);
    const nameLabel = el('label', 'plan-new__field');
    nameLabel.append(el('span', 'lbl', 'Name'));
    this.newName = el('input', 'pp-input');
    this.newName.id = 'plan-new-name';
    this.newName.maxLength = 80;
    this.newName.autocomplete = 'off';
    this.newName.placeholder = 'Pantry Pal';
    nameLabel.append(this.newName);
    const repoLabel = el('label', 'plan-new__field');
    repoLabel.append(el('span', 'lbl', 'Repository'));
    this.newRepo = el('select', 'pp-input');
    this.newRepo.id = 'plan-new-repo';
    this.newRepo.append(this.noRepoOption());
    repoLabel.append(this.newRepo);
    this.newStatus = el('div', 'plan-new__status');
    this.newStatus.setAttribute('role', 'status');
    const newStart = el('button', 'pp-btn', 'Start planning');
    newStart.type = 'submit';
    newStart.id = 'plan-new-start';
    this.newCancel = el('button', 'pp-btn pp-btn--secondary', 'Cancel');
    this.newCancel.type = 'button';
    this.newCancel.addEventListener('click', () => this.closeNewForm());
    const newActions = el('div', 'plan-new__actions');
    newActions.append(newStart, this.newCancel);
    this.newForm.append(newTitle, newLede, nameLabel, repoLabel, newActions, this.newStatus);
    this.newForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.createPlan(newStart);
    });

    // ── The conversation.
    const talk = el('section', 'plan-pane plan-talk');
    talk.id = 'plan-talk';
    talk.setAttribute('aria-label', `${PLANNER_NAME}'s conversation`);
    const talkHead = el('div', 'plan-pane__head');
    this.turnChip = el('span', 'pp-chip plan-turn-chip');
    this.turnChip.id = 'plan-turn';
    talkHead.append(el('span', 'lbl', `${PLANNER_NAME} · planner`), this.turnChip);
    this.log = el('div', 'plan-talk__log');
    this.log.id = 'plan-log';
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-live', 'polite');
    this.live = el('div', 'plan-msg plan-msg--planner plan-msg--live');
    this.live.id = 'plan-live';
    this.live.hidden = true;
    this.retryRow = el('div', 'plan-talk__retry');
    this.retryRow.id = 'plan-retry';
    this.retryRow.hidden = true;
    this.retryText = el('span', 'plan-talk__retry-text');
    this.retryButton = el('button', 'pp-btn pp-btn--secondary', 'Ask her again');
    this.retryButton.type = 'button';
    this.retryButton.addEventListener('click', () => void this.retry());
    this.retryRow.append(this.retryText, this.retryButton);
    this.composeForm = el('form', 'plan-talk__compose');
    this.composeForm.id = 'plan-compose';
    this.composeInput = el('textarea', 'pp-input plan-talk__input');
    this.composeInput.id = 'plan-input';
    this.composeInput.rows = 2;
    this.composeInput.maxLength = 20_000;
    this.composeInput.placeholder = `Tell ${PLANNER_NAME}…`;
    this.composeInput.setAttribute('aria-label', `Message ${PLANNER_NAME}`);
    this.composeInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        this.composeForm.requestSubmit();
      }
    });
    this.composeSend = el('button', 'pp-btn', 'Send');
    this.composeSend.type = 'submit';
    this.composeSend.id = 'plan-send';
    this.composeForm.append(this.composeInput, this.composeSend);
    this.composeForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    this.composeStatus = el('div', 'plan-talk__status');
    this.composeStatus.setAttribute('role', 'status');
    this.scope = el('p', 'plan-talk__scope');
    this.scope.id = 'plan-scope';
    talk.append(talkHead, this.log, this.retryRow, this.composeForm, this.composeStatus, this.scope);

    // ── The Blueprint.
    const doc = el('section', 'plan-pane plan-doc');
    doc.id = 'plan-doc';
    doc.setAttribute('aria-label', 'Blueprint');
    const docHead = el('div', 'plan-pane__head');
    this.docTitle = el('span', 'lbl', 'Blueprint');
    this.docTitle.id = 'plan-doc-title';
    docHead.append(this.docTitle);
    this.docBody = el('div', 'plan-doc__body');
    this.docBody.id = 'plan-doc-body';
    doc.append(docHead, this.docBody);

    // ── Waiting on you.
    const side = el('section', 'plan-pane plan-side');
    side.id = 'plan-side';
    side.setAttribute('aria-label', 'Waiting on you');
    // Takes the focus back when the deck closes with nothing left to answer.
    side.tabIndex = -1;
    this.sidePane = side;
    const sideHead = el('div', 'plan-pane__head');
    this.waitCount = el('span', 'pp-chip plan-side__count');
    this.waitCount.id = 'plan-waiting-count';
    sideHead.append(el('span', 'lbl', 'Waiting on you'), this.waitCount);
    this.waitList = el('div', 'plan-side__list');
    this.waitList.id = 'plan-waiting';
    this.deckButton = el('button', 'pp-btn plan-side__deck', 'Answer the deck');
    this.deckButton.type = 'button';
    this.deckButton.id = 'plan-deck-open';
    this.deckButton.hidden = true;
    this.deckButton.addEventListener('click', () => this.openDeck());
    this.deckStatus = el('div', 'plan-side__status');
    this.deckStatus.setAttribute('role', 'status');
    this.decidedHead = el('span', 'lbl plan-side__decided-head', 'Decided');
    this.decidedHead.hidden = true;
    this.decidedList = el('div', 'plan-side__list plan-side__decided');
    this.decidedList.id = 'plan-decided';
    side.append(sideHead, this.waitList, this.deckButton, this.deckStatus, this.decidedHead, this.decidedList);

    this.panes = el('div', 'plan-room__panes');
    this.panes.hidden = true;
    this.panes.append(talk, doc, side);

    // ── The deck's layer: over the page, the deck inside. While it is up
    // the page behind takes no focus, and Escape puts the deck away.
    this.deckLayer = el('div', 'plan-deck-layer');
    this.deckLayer.id = 'plan-deck-layer';
    this.deckLayer.hidden = true;
    this.deckLayer.setAttribute('role', 'dialog');
    this.deckLayer.setAttribute('aria-modal', 'true');
    this.deckLayer.setAttribute('aria-label', `${PLANNER_NAME}'s questions`);
    this.deckLayer.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      this.closeDeck();
    });

    options.root.replaceChildren(this.notice, this.newForm, this.panes, this.deckLayer);
    this.router.listen(() => {
      const id = this.router.current();
      if (id !== null && id !== this.planId) void this.show(id);
    });
  }

  /** Read the plans and show the one the address names, or the last one
   * this browser showed, or the newest. */
  async start(): Promise<void> {
    try {
      this.plans = await this.client.list();
    } catch (error) {
      if (this.refused(error)) return;
      this.say(`The plans could not be read. ${failureWords(error)}`);
      return;
    }
    this.renderPicker();
    const named = this.router.current();
    if (named !== null) {
      await this.show(named);
      return;
    }
    const last = this.storage.getItem(LAST_PLAN_KEY);
    const pick = this.plans.find((plan) => plan.id === last) ?? this.plans[0];
    if (pick === undefined) {
      this.openNewForm();
      return;
    }
    this.router.go(pick.id, true);
    await this.show(pick.id);
  }

  /** Stop the stream and close the deck (the page is going away). */
  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.endStream();
    this.closeDeck();
  }

  /** The tab woke or came back online: a stream a sleep cut off may end
   * without a word, so open it again and read what was missed. */
  wake(): void {
    if (this.planId === null || this.view === null || this.stopped) return;
    this.endStream();
    this.reconnectAttempt = 1;
    this.openStream(this.generation);
  }

  /** The shown plan, for tests and the page. */
  get shownPlanId(): string | null {
    return this.planId;
  }

  // ------------------------------------------------------------------
  // Showing a plan
  // ------------------------------------------------------------------

  async show(planId: string): Promise<void> {
    const generation = ++this.generation;
    this.endStream();
    this.closeDeck();
    this.planId = planId;
    this.view = null;
    this.messages = [];
    this.messageNodes.clear();
    this.log.replaceChildren();
    this.turn = { state: 'idle', partial: '' };
    this.owed = 0;
    this.liveTurn = { partial: '', working: null, settling: false };
    this.composeStatus.textContent = '';
    this.deckStatus.textContent = '';
    this.closeNewForm();
    this.clearNotice();
    this.renderPicker();
    let view: PlanViewJson;
    let conversation: PlanConversationJson;
    try {
      [view, conversation] = await Promise.all([this.client.view(planId), this.client.messages(planId)]);
    } catch (error) {
      if (generation !== this.generation || this.refused(error)) return;
      this.panes.hidden = true;
      if (error instanceof PlanClientError && error.code === 'plan_not_found') {
        this.say('This plan is not here. Pick another one above, or start a new plan.');
      } else {
        this.say(`The plan could not be read. ${failureWords(error)}`);
      }
      return;
    }
    if (generation !== this.generation) return;
    this.storage.setItem(LAST_PLAN_KEY, planId);
    this.view = view;
    this.mergeConversation(conversation);
    this.panes.hidden = false;
    this.renderAll();
    this.openStream(generation);
  }

  /** Read the plan and the messages after the last one again. Calls that
   * arrive while one runs fold into one more read after it. */
  private refresh(): Promise<void> {
    if (this.refreshing !== null) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain && !this.stopped);
    };
    this.refreshing = run().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    const planId = this.planId;
    if (planId === null) return;
    const generation = this.generation;
    const after = this.messages.at(-1)?.id ?? 0;
    const settled = this.liveTurn.settling;
    try {
      const [view, conversation, plans] = await Promise.all([
        this.client.view(planId),
        this.client.messages(planId, after),
        this.client.list(),
      ]);
      if (generation !== this.generation) return;
      this.view = view;
      this.plans = plans;
      // Only a read that began after her turn ended has her reply.
      if (settled) this.liveTurn.settling = false;
      this.mergeConversation(conversation);
      this.renderAll();
    } catch (error) {
      if (generation !== this.generation || this.refused(error)) return;
      this.say(`The plan could not be read again. ${failureWords(error)}`);
    }
  }

  private mergeConversation(conversation: PlanConversationJson): void {
    const known = new Set(this.messages.map((message) => message.id));
    for (const message of conversation.messages) {
      if (!known.has(message.id)) this.messages.push(message);
    }
    this.messages.sort((a, b) => a.id - b.id);
    this.owed = conversation.owed;
    // The stream is the live truth while it runs; a read only says what the
    // turn is doing before the stream has spoken, or while it is down.
    if (!this.streamLive) {
      this.turn = conversation.turn;
      if (this.turn.state === 'thinking') this.liveTurn.partial = this.turn.partial;
    }
  }

  // ------------------------------------------------------------------
  // The live stream
  // ------------------------------------------------------------------

  private openStream(generation: number): void {
    const planId = this.planId;
    if (planId === null || this.stopped) return;
    const controller = new AbortController();
    this.streamAbort = controller;
    let opened = false;
    const reconnecting = this.reconnectAttempt > 0;
    this.client
      .stream(planId, (event) => {
        if (generation !== this.generation) return;
        if (!opened) {
          opened = true;
          this.streamLive = true;
          this.reconnectAttempt = 0;
          this.clearNotice();
          // Nothing is replayed: what happened while the stream was down
          // is read from the plan and the conversation.
          if (reconnecting) void this.refresh();
        }
        this.onStreamEvent(event);
      }, controller.signal)
      .then(
        () => this.streamEnded(generation, controller, null),
        (error: unknown) => this.streamEnded(generation, controller, error),
      );
  }

  private streamEnded(generation: number, controller: AbortController, error: unknown): void {
    if (controller.signal.aborted || generation !== this.generation || this.stopped) return;
    if (this.streamAbort === controller) this.streamAbort = null;
    this.streamLive = false;
    if (error !== null && this.refused(error)) return;
    if (error instanceof PlanClientError && error.code === 'plan_not_found') {
      this.say('This plan is not here any more. Pick another one above.');
      return;
    }
    const delay = this.reconnectDelays[Math.min(this.reconnectAttempt, this.reconnectDelays.length - 1)] ?? 1_000;
    this.reconnectAttempt += 1;
    if (this.reconnectAttempt > 1) this.say('Lost the live connection to GC. Reconnecting…');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation === this.generation) this.openStream(generation);
    }, delay);
  }

  private endStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.streamLive = false;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  private onStreamEvent(event: PlanStreamEventJson): void {
    switch (event.type) {
      case 'turn': {
        const wasRunning = this.turn.state === 'thinking';
        this.turn = { state: event.state, partial: event.partial };
        if (event.state === 'thinking') {
          this.liveTurn = { partial: event.partial, working: wasRunning ? this.liveTurn.working : null, settling: false };
        } else {
          // Her turn ended (or has not begun): keep what she said on screen
          // until the recorded reply is read, so nothing blinks away.
          this.liveTurn.working = null;
          this.liveTurn.settling = wasRunning;
          if (wasRunning) void this.refresh();
        }
        break;
      }
      case 'delta':
        this.liveTurn.partial += event.text;
        this.liveTurn.working = null;
        break;
      case 'tool':
        // What she said before a tool call was working talk; her reply
        // starts again after it.
        this.liveTurn.partial = '';
        this.liveTurn.working = event.name;
        break;
      case 'plan':
        void this.refresh();
        return;
    }
    this.renderTurn();
  }

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  private async send(): Promise<void> {
    const planId = this.planId;
    const text = this.composeInput.value.trim();
    if (planId === null || text === '' || this.sending || this.view?.plan.status !== 'planning') return;
    this.sending = true;
    this.composeSend.disabled = true;
    this.composeStatus.textContent = '';
    try {
      const sent = await this.client.say(planId, text);
      if (planId !== this.planId) return;
      this.composeInput.value = '';
      this.addMessages([sent.message]);
      this.owed = Math.max(this.owed, 1);
      this.applyTurn(sent.turn);
    } catch (error) {
      if (this.refused(error)) return;
      if (planId === this.planId) this.composeStatus.textContent = `Not sent: ${failureWords(error)}`;
    } finally {
      this.sending = false;
      this.composeSend.disabled = false;
    }
  }

  /** A write's answer says what the turn is doing; the stream, while it
   * is live, has said it already, and maybe something newer since. */
  private applyTurn(turn: PlanTurnJson): void {
    if (!this.streamLive) this.turn = turn;
    this.renderTurn();
  }

  private async retry(): Promise<void> {
    const planId = this.planId;
    if (planId === null || this.retrying) return;
    this.retrying = true;
    this.retryButton.disabled = true;
    try {
      const turn = await this.client.retry(planId);
      if (planId !== this.planId) return;
      this.applyTurn(turn);
    } catch (error) {
      if (this.refused(error)) return;
      if (error instanceof PlanClientError && error.code === 'nothing_owed') {
        await this.refresh();
      } else if (planId === this.planId) {
        this.composeStatus.textContent = `Could not ask again: ${failureWords(error)}`;
      }
    } finally {
      this.retrying = false;
      this.retryButton.disabled = false;
    }
  }

  private openNewForm(): void {
    this.newForm.hidden = false;
    this.newCancel.hidden = this.plans.length === 0;
    this.newStatus.textContent = '';
    this.newName.focus();
    if (!this.repositoriesLoaded) {
      this.repositoriesLoaded = true;
      void this.loadRepositories();
    }
  }

  private closeNewForm(): void {
    this.newForm.hidden = true;
  }

  private noRepoOption(): HTMLOptionElement {
    const option = el('option', '', 'No repository yet');
    option.value = '';
    return option;
  }

  private async loadRepositories(): Promise<void> {
    let repositories: readonly PlanRepositoryJson[];
    try {
      repositories = await this.client.repositories();
    } catch {
      // The plan still starts without one; a repository can be named later.
      repositories = [];
    }
    const chosen = this.newRepo.value;
    this.newRepo.replaceChildren(
      this.noRepoOption(),
      ...repositories.map((repository) => {
        const option = el('option', '', repository.displayName === repository.name ? repository.name : `${repository.displayName} (${repository.name})`);
        option.value = repository.name;
        return option;
      }),
    );
    this.newRepo.value = repositories.some((repository) => repository.name === chosen) ? chosen : '';
  }

  private async createPlan(button: HTMLButtonElement): Promise<void> {
    const name = this.newName.value.trim();
    if (name === '') {
      this.newStatus.textContent = 'Give the plan a name first.';
      return;
    }
    button.disabled = true;
    this.newStatus.textContent = '';
    try {
      const plan = await this.client.create({ name, repo: this.newRepo.value === '' ? null : this.newRepo.value });
      this.newName.value = '';
      this.plans = [{ ...plan, openQuestions: 0 }, ...this.plans.filter((known) => known.id !== plan.id)];
      this.router.go(plan.id, false);
      await this.show(plan.id);
      this.composeInput.focus();
    } catch (error) {
      if (this.refused(error)) return;
      this.newStatus.textContent = `The plan was not started: ${failureWords(error)}`;
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------
  // The deck
  // ------------------------------------------------------------------

  private openDeck(): void {
    const view = this.view;
    if (this.deck !== null || view === null || view.plan.status !== 'planning') return;
    const planId = view.plan.id;
    const root = el('div', 'plan-deck-layer__root');
    this.deckLayer.replaceChildren(root);
    this.deckLayer.hidden = false;
    document.body.classList.add('plan-deck-open');
    this.deck = this.mountDeck(root, {
      planName: view.plan.name,
      // Every card, every status: the deck picks what it shows, and reads a
      // card missing from its list as taken back.
      questions: view.questions,
      onAnswer: async (question, answer, note) => {
        await this.cardWrite(planId, () => this.client.answer(planId, question.key, { answer, note, cardRevision: question.cardRevision }));
      },
      onPark: async (question) => {
        await this.cardWrite(planId, () => this.client.park(planId, question.key));
      },
      onAsk: async (question, text) => {
        const sent = await this.client.say(planId, text, question.key);
        if (planId !== this.planId) return;
        this.addMessages([sent.message]);
        this.owed = Math.max(this.owed, 1);
        this.applyTurn(sent.turn);
      },
      onClose: () => this.closeDeck(),
    });
    this.behindDeck(true);
    // The deck's keys work where the focus is: put it on the card.
    root.querySelector<HTMLElement>('.plan-deck__card')?.focus({ preventScroll: true });
  }

  /** The page behind the deck: out of reach while the deck is up. */
  private behindDeck(covered: boolean): void {
    this.panes.toggleAttribute('inert', covered);
    this.pickerRoot.toggleAttribute('inert', covered);
  }

  /** A write from the deck: the plan is read again after it, and after a
   * refusal too, so the deck shows each card as it is now (a card that
   * moved on is `question_changed`). The refusal still reaches the deck. */
  private async cardWrite(planId: string, write: () => Promise<PlanQuestionJson>): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (planId === this.planId) await this.refresh();
      throw error;
    }
    if (planId === this.planId) await this.refresh();
  }

  private closeDeck(): void {
    const deck = this.deck;
    if (deck === null) return;
    this.deck = null;
    const hadFocus = this.deckLayer.contains(document.activeElement);
    deck.destroy();
    this.deckLayer.replaceChildren();
    this.deckLayer.hidden = true;
    document.body.classList.remove('plan-deck-open');
    this.behindDeck(false);
    // Back where the owner opened it, or on what waits when nothing does.
    if (hadFocus) (this.deckButton.hidden ? this.sidePane : this.deckButton).focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  private renderAll(): void {
    this.renderPicker();
    this.renderPlan();
    this.renderMessages();
    this.renderTurn();
    this.renderBlueprint();
    this.renderWaiting();
  }

  private renderPicker(): void {
    const options = this.plans.map((plan) => {
      const waiting = plan.openQuestions > 0 ? ` · ${plan.openQuestions} for you` : '';
      const archived = plan.status === 'archived' ? ' · archived' : '';
      const option = el('option', '', `${plan.name}${waiting}${archived}`);
      option.value = plan.id;
      return option;
    });
    if (this.planId !== null && !this.plans.some((plan) => plan.id === this.planId)) {
      const option = el('option', '', this.view?.plan.name ?? 'This plan');
      option.value = this.planId;
      options.unshift(option);
    }
    this.pickerSelect.replaceChildren(...options);
    this.pickerSelect.hidden = options.length === 0;
    if (this.planId !== null) this.pickerSelect.value = this.planId;
  }

  private renderPlan(): void {
    const view = this.view;
    if (view === null) return;
    const archived = view.plan.status === 'archived';
    this.scope.textContent = `This is ${PLANNER_NAME}'s conversation about ${view.plan.name} only. Factory alerts and the Gru chat stay in BUILD.`;
    this.composeInput.disabled = archived;
    this.composeSend.disabled = archived || this.sending;
    if (archived) this.say('This plan is archived: it is kept as it was and takes no more changes.');
    document.title = `${view.plan.name} · Plan room`;
  }

  private addMessages(messages: readonly PlanMessageJson[]): void {
    const known = new Set(this.messages.map((message) => message.id));
    for (const message of messages) if (!known.has(message.id)) this.messages.push(message);
    this.messages.sort((a, b) => a.id - b.id);
    this.renderMessages();
  }

  private renderMessages(): void {
    const stick = this.nearBottom();
    const questions = new Map((this.view?.questions ?? []).map((question) => [question.key, question]));
    const nodes = this.messages.map((message) => {
      let node = this.messageNodes.get(message.id);
      if (node === undefined) {
        node = this.messageNode(message, questions.get(message.questionKey ?? ''));
        this.messageNodes.set(message.id, node);
      }
      return node;
    });
    if (nodes.length === 0) {
      const empty = el('p', 'plan-talk__empty', `Tell ${PLANNER_NAME} the idea: what it is, who it is for, and what goes wrong for them today. She drafts the Blueprint from it and asks you only what matters.`);
      this.log.replaceChildren(empty, this.live);
    } else {
      this.log.replaceChildren(...nodes, this.live);
    }
    if (stick) this.scrollToEnd();
  }

  private messageNode(message: PlanMessageJson, question: PlanQuestionJson | undefined): HTMLElement {
    const node = el('div', `plan-msg plan-msg--${message.author}`);
    node.dataset['messageId'] = String(message.id);
    node.title = new Date(message.createdAt).toLocaleString();
    if (question !== undefined) node.append(el('div', 'plan-msg__about', `About: ${question.card.question}`));
    if (message.author === 'planner') {
      node.append(renderMarkdown(message.body, el('div', 'plan-msg__body')));
    } else {
      node.append(el('div', 'plan-msg__body', message.body));
    }
    return node;
  }

  private renderTurn(): void {
    const { state } = this.turn;
    const live = this.liveTurn;
    this.turnChip.dataset['state'] = state;
    this.turnChip.textContent = state === 'thinking' ? 'thinking' : state === 'queued' ? 'waiting her turn' : 'ready';
    const showLive = state !== 'idle' || live.settling;
    const stick = this.nearBottom();
    this.live.hidden = !showLive;
    if (showLive) {
      const parts: HTMLElement[] = [];
      if (state === 'queued') {
        parts.push(el('div', 'plan-msg__working', `${PLANNER_NAME} answers as soon as she is free.`));
      } else if (live.partial === '') {
        const working = el('div', 'plan-msg__working', live.working === null ? `${PLANNER_NAME} is thinking…` : `${PLANNER_NAME} is working…`);
        if (live.working !== null && live.working !== '') working.append(' ', el('span', 'pp-chip plan-msg__tool', live.working));
        parts.push(working);
      } else {
        parts.push(renderMarkdown(live.partial, el('div', 'plan-msg__body'), { streaming: !live.settling }));
        if (!live.settling) parts.push(el('div', 'plan-msg__working', live.working === null ? 'still thinking…' : 'working…'));
      }
      this.live.replaceChildren(...parts);
    }
    const retry = state === 'idle' && !live.settling && this.owed > 0 && this.view?.plan.status === 'planning';
    this.retryRow.hidden = !retry;
    if (retry) {
      this.retryText.textContent = this.owed === 1
        ? `${PLANNER_NAME} has not answered your last message.`
        : `${PLANNER_NAME} has not answered your last ${this.owed} messages.`;
    }
    if (stick) this.scrollToEnd();
  }

  private renderBlueprint(): void {
    const blueprint = this.view?.blueprint ?? null;
    if (blueprint === null) {
      this.docTitle.textContent = 'Blueprint';
      this.docBody.replaceChildren(el('p', 'plan-doc__empty', `No Blueprint yet. ${PLANNER_NAME} writes it from your conversation: why and who, what done looks like, the requirements, and how it is built.`));
      return;
    }
    this.docTitle.textContent = `Blueprint · revision ${blueprint.revision}`;
    this.docBody.replaceChildren(renderMarkdown(blueprint.body, el('div', 'plan-doc__md')));
  }

  private renderWaiting(): void {
    const view = this.view;
    if (view === null) return;
    const waiting = waitingQuestions(view.questions);
    const planning = view.plan.status === 'planning';
    this.waitCount.textContent = waiting.length === 0 ? 'nothing' : `${waiting.length} for you`;
    this.waitCount.dataset['count'] = String(waiting.length);
    this.waitList.replaceChildren(
      ...(waiting.length === 0
        ? [el('p', 'plan-side__empty', 'Nothing is waiting on you.')]
        : waiting.map((question) => this.waitingRow(question))),
    );
    this.deckButton.hidden = waiting.length === 0 || !planning;
    this.deck?.update(view.questions);
    const decided = view.questions.filter((question) => question.status === 'answered').sort((a, b) => a.seq - b.seq);
    this.decidedHead.hidden = decided.length === 0;
    this.decidedList.replaceChildren(...decided.map((question) => this.decidedRow(question)));
  }

  private waitingRow(question: PlanQuestionJson): HTMLElement {
    const row = el('div', 'plan-q plan-q--waiting');
    row.dataset['key'] = question.key;
    const head = el('div', 'plan-q__head');
    head.append(el('b', 'plan-q__question', question.card.question));
    if (question.parkedAt !== null) head.append(el('span', 'pp-chip plan-q__chip', 'parked'));
    else if (question.card.tag !== null) head.append(el('span', 'pp-chip plan-q__chip', question.card.tag));
    row.append(head);
    const { card } = question;
    let line: string;
    if (card.kind === 'options') {
      const pick = card.options.find((option) => option.id === card.recommendedOption);
      line = `${PLANNER_NAME}'s pick: ${pick?.label ?? 'none yet'}`;
    } else if (card.kind === 'keep') {
      line = `${PLANNER_NAME} assumed: ${card.keep ?? ''}`;
    } else {
      line = 'In your own words';
    }
    row.append(el('span', 'plan-q__line', line));
    return row;
  }

  private decidedRow(question: PlanQuestionJson): HTMLElement {
    const row = el('div', 'plan-q plan-q--decided');
    row.dataset['key'] = question.key;
    row.append(el('b', 'plan-q__question', question.card.question));
    if (question.answer !== null) row.append(el('span', 'plan-q__line', describeAnswer(question.card, question.answer)));
    if (question.answeredBy === 'planner') row.append(el('span', 'plan-q__by', `${PLANNER_NAME} recorded it from what you said`));
    if (question.note !== null) row.append(el('span', 'plan-q__note', `Your note: ${question.note}`));
    return row;
  }

  private nearBottom(): boolean {
    return this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 48;
  }

  private scrollToEnd(): void {
    this.log.scrollTop = this.log.scrollHeight;
  }

  // ------------------------------------------------------------------
  // Notices
  // ------------------------------------------------------------------

  private say(text: string): void {
    this.notice.textContent = text;
    this.notice.hidden = false;
  }

  private clearNotice(): void {
    this.notice.textContent = '';
    this.notice.hidden = true;
    if (this.view?.plan.status === 'archived') this.say('This plan is archived: it is kept as it was and takes no more changes.');
  }

  /** A refused pairing ends the page's work; true when that happened. */
  private refused(error: unknown): boolean {
    if (!(error instanceof PlanClientError) || (error.code !== 'unauthorized' && error.code !== 'not_configured')) return false;
    this.stop();
    this.onUnauthorized(error.code === 'unauthorized'
      ? 'This browser\'s pairing was refused. Pair it again in BUILD, then come back.'
      : 'GC has no pairing token set up yet.');
    return true;
  }
}

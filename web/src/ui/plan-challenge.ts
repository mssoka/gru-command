/**
 * Challenge on the page (#693 phase 4, docs/PLAN-ROOM.md "Challenge"; the
 * owner picked look B on 16 December). The Blueprint pane's head carries
 * Challenge it, or, while readers read, a yellow chip ("2 readers at
 * work") with Stop. Above the Blueprint, one finding at a time, like the
 * question deck: who found it, how much it weighs, what they found and the
 * words it is about, with Send to Margo (into the tray, as a note) and Not
 * a problem; keys 1 and 2 do the same. A sorted card is stamped and flies
 * off (transform only; at once under reduced motion). The last one leaves
 * a line that says how they were sorted.
 */

import '../styles/plan-challenge.css';
import {
  challengeAsk,
  CHALLENGE_READER_NAMES,
  FINDING_WEIGHT_WORDS,
  findingLine,
  findingPlace,
  findingsToSort,
  readersFor,
  readerTrouble,
  sortedWords,
  workingWords,
} from '../lib/plan-challenge.js';
import {
  PlanClientError,
  type PlanBlueprintJson,
  type PlanFindingJson,
  type PlanHelperRunJson,
  type PlanRecordJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el } from './dom.js';

/** What the owner can do. Each resolves once the write is in and the plan
 * was read again, and rejects with the route's refusal. */
export interface ChallengeActions {
  start(): Promise<void>;
  stop(run: string): Promise<void>;
  sort(finding: string, how: 'note' | 'dropped'): Promise<void>;
}

export interface ChallengeView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson | null;
  readonly questions: readonly PlanViewQuestionJson[];
  readonly helpers: readonly PlanHelperRunJson[];
  readonly actions: ChallengeActions;
}

/** How long a stamped card stays before it flies, and how long it flies. */
export const CHALLENGE_STAMP_MS = 520;
export const CHALLENGE_FLY_MS = 430;

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function failure(error: unknown): string {
  if (error instanceof PlanClientError) return error.code === 'plan_unreachable' ? 'GC did not answer. Check the connection and try again.' : error.message;
  return error instanceof Error ? error.message : String(error);
}

function button(className: string, label: string): HTMLButtonElement {
  const made = el('button', className, label);
  made.type = 'button';
  return made;
}

/** The run a finding is in, and where in it. */
function placeOf(runs: readonly PlanHelperRunJson[], finding: PlanFindingJson): { readonly run: PlanHelperRunJson; readonly index: number } {
  for (const run of runs) {
    const index = run.findings.findIndex((candidate) => candidate.id === finding.id);
    if (index !== -1) return { run, index };
  }
  throw new Error(`finding ${finding.id} is in no run of the plan shown`);
}

export class ChallengePanel {
  /** Goes in the Blueprint pane's head. */
  readonly head: HTMLElement;
  /** Goes above the Blueprint. */
  readonly stage: HTMLElement;
  private view: ChallengeView | null = null;
  private asking = false;
  private busy: string | null = null;
  private status = '';
  /** The card sorted and flying off: drawn as it is until it has gone. */
  private leaving: HTMLElement | null = null;
  /** How the findings sorted on this page went, by run. */
  private readonly tally = new Map<string, { kept: number; dropped: number }>();
  /** The run whose end line is up, until put away. */
  private ended: string | null = null;
  /** Runs whose trouble lines were put away. */
  private readonly putAway = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor() {
    this.head = el('div', 'plan-challenge__head');
    this.head.id = 'plan-challenge-head';
    this.stage = el('div', 'plan-challenge');
    this.stage.id = 'plan-challenge';
  }

  /** The plan was read again (or another plan is shown). */
  update(view: ChallengeView | null): void {
    if (view?.plan.id !== this.view?.plan.id) this.reset();
    this.view = view;
    this.draw();
  }

  /** Waiting on you's row: the card to sort in view, the focus on it. False when none waits. */
  focusCard(): boolean {
    const card = this.stage.querySelector<HTMLElement>('.plan-challenge__card');
    if (card === null) return false;
    card.scrollIntoView?.({ block: 'center' });
    card.focus({ preventScroll: true });
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.head.replaceChildren();
    this.stage.replaceChildren();
  }

  private reset(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.asking = false;
    this.busy = null;
    this.status = '';
    this.leaving = null;
    this.tally.clear();
    this.ended = null;
    this.putAway.clear();
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.disposed) run();
    }, ms);
    this.timers.add(timer);
  }

  /** Challenge reads a Blueprint document of a plan still being planned. */
  private latestDocument(): (PlanBlueprintJson & { readonly format: 2 }) | null {
    const blueprint = this.view?.blueprint ?? null;
    return blueprint?.format === 2 ? blueprint : null;
  }

  private draw(): void {
    if (this.disposed) return;
    const view = this.view;
    const latest = this.latestDocument();
    if (view === null) {
      this.head.replaceChildren();
      this.stage.replaceChildren();
      return;
    }
    const running = view.helpers.find((run) => run.running) ?? null;
    const open = view.plan.status === 'planning' && latest !== null;
    this.head.replaceChildren(...this.drawHead(view, running, open));
    if (this.leaving !== null) return;
    const focusedCard = this.stage.contains(document.activeElement) && document.activeElement?.closest('.plan-challenge__card') !== null;
    const nodes: HTMLElement[] = [];
    if (this.asking && open && running === null) nodes.push(this.drawAsk(view, latest.revision));
    const last = view.helpers.at(-1);
    if (last !== undefined && !last.running && !this.putAway.has(last.id)) {
      const trouble = this.drawTrouble(last);
      if (trouble !== null) nodes.push(trouble);
    }
    const next = view.plan.status === 'planning' ? findingsToSort(view.helpers)[0] : undefined;
    if (next !== undefined) nodes.push(this.drawCard(view, next));
    else if (this.ended !== null) nodes.push(this.drawEnd(this.ended));
    if (this.status !== '' && next === undefined) nodes.push(this.statusLine());
    this.stage.replaceChildren(...nodes);
    this.stage.hidden = nodes.length === 0;
    if (focusedCard) this.stage.querySelector<HTMLElement>('.plan-challenge__card')?.focus({ preventScroll: true });
  }

  private drawHead(view: ChallengeView, running: PlanHelperRunJson | null, open: boolean): HTMLElement[] {
    if (running !== null) {
      const chip = el('span', 'pp-chip pp-chip--work plan-challenge__chip', workingWords(running));
      chip.id = 'plan-challenge-working';
      chip.setAttribute('role', 'status');
      const stop = button('pp-btn pp-btn--secondary plan-challenge__stop', 'Stop');
      stop.id = 'plan-challenge-stop';
      stop.setAttribute('aria-label', 'Stop the Challenge');
      stop.disabled = this.busy !== null || view.plan.status !== 'planning';
      stop.addEventListener('click', () => { void this.write('stop', () => view.actions.stop(running.id)); });
      return [chip, stop];
    }
    if (!open) return [];
    const go = button('pp-btn pp-btn--secondary plan-challenge__go', 'Challenge it');
    go.id = 'plan-challenge-go';
    go.setAttribute('aria-expanded', String(this.asking));
    go.setAttribute('aria-controls', 'plan-challenge');
    go.disabled = this.busy !== null;
    go.addEventListener('click', () => {
      this.asking = !this.asking;
      this.status = '';
      this.draw();
      if (this.asking) this.stage.querySelector<HTMLElement>('.plan-challenge__start')?.focus();
    });
    return [go];
  }

  private drawAsk(view: ChallengeView, revision: number): HTMLElement {
    const box = el('div', 'plan-challenge__ask');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Challenge this version');
    const ask = challengeAsk(readersFor(view.questions), revision);
    box.append(
      el('p', 'plan-challenge__what', ask.what),
      el('p', 'plan-challenge__fine', `They read the Blueprint, your decisions and the repository, never your conversation or your notes. ${ask.cost}`),
    );
    const acts = el('div', 'plan-challenge__acts');
    const start = button('pp-btn plan-challenge__start', 'Start');
    start.disabled = this.busy !== null;
    start.addEventListener('click', () => {
      void this.write('start', async () => {
        await view.actions.start();
        this.asking = false;
        this.ended = null;
      });
    });
    const not = button('pp-btn pp-btn--secondary plan-challenge__not', 'Not now');
    not.addEventListener('click', () => {
      this.asking = false;
      this.draw();
      this.head.querySelector<HTMLElement>('.plan-challenge__go')?.focus();
    });
    acts.append(start, not);
    box.append(acts);
    if (this.status !== '') box.append(this.statusLine());
    return box;
  }

  private drawTrouble(run: PlanHelperRunJson): HTMLElement | null {
    const lines = readerTrouble(run);
    const nothing = lines.length === 0 && run.findings.length === 0 && run.readers.every((reader) => reader.state === 'done');
    if (lines.length === 0 && !nothing) return null;
    const box = el('div', `plan-challenge__said${nothing ? '' : ' plan-challenge__said--trouble'}`);
    box.setAttribute('role', 'status');
    if (nothing) box.append(el('p', '', `Challenge found nothing that matters enough in version ${run.revision}.`));
    for (const line of lines) box.append(el('p', '', line));
    const away = button('pp-btn pp-btn--secondary plan-challenge__away', 'Put away');
    away.addEventListener('click', () => {
      this.putAway.add(run.id);
      this.draw();
    });
    box.append(away);
    return box;
  }

  private drawCard(view: ChallengeView, finding: PlanFindingJson): HTMLElement {
    const { run, index } = placeOf(view.helpers, finding);
    const left = findingsToSort(view.helpers).length;
    const stage = el('div', `plan-deck__stage plan-challenge__stack${left > 1 ? ' plan-deck__stage--stacked' : ''}`);
    const card = el('div', 'plan-deck__card plan-challenge__card');
    card.tabIndex = -1;
    card.dataset['finding'] = finding.id;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `Challenge, finding ${index + 1} of ${run.findings.length}`);
    const head = el('div', 'plan-deck__head');
    head.append(el('span', 'lbl', `Challenge · ${index + 1} of ${run.findings.length}`));
    const chips = el('span', 'plan-challenge__chips');
    chips.append(
      el('span', 'pp-chip plan-challenge__who', CHALLENGE_READER_NAMES[finding.reader]),
      el('span', `pp-chip plan-challenge__weight${finding.weight === 'sink' ? ' pp-chip--alert' : ''}`, FINDING_WEIGHT_WORDS[finding.weight]),
    );
    head.append(chips);
    card.append(head, el('p', 'plan-deck__question plan-challenge__says', finding.says));
    const doc = this.latestDocument()?.document ?? null;
    const line = findingLine(doc, finding);
    if (line === null) card.append(el('p', 'plan-challenge__line', findingPlace(doc, finding)));
    else {
      const shown = el('p', 'plan-challenge__line');
      shown.append(line.before, el('mark', 'plan-challenge__mark', line.words), line.after);
      card.append(shown);
    }
    const acts = el('div', 'plan-challenge__acts');
    const send = button('pp-btn plan-challenge__send', `Send to ${PLANNER_NAME}`);
    send.setAttribute('aria-keyshortcuts', '1');
    const drop = button('pp-btn pp-btn--secondary plan-challenge__drop', 'Not a problem');
    drop.setAttribute('aria-keyshortcuts', '2');
    for (const one of [send, drop]) one.disabled = this.busy !== null;
    send.addEventListener('click', () => this.sort(view, run, finding, 'note', card));
    drop.addEventListener('click', () => this.sort(view, run, finding, 'dropped', card));
    acts.append(send, drop, el('span', 'plan-challenge__keys', 'Keys: 1 sends, 2 drops'));
    card.append(acts);
    if (this.status !== '') card.append(this.statusLine());
    card.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest('input, textarea, select') !== null) return;
      if (event.key === '1') send.click();
      else if (event.key === '2') drop.click();
      else return;
      event.preventDefault();
    });
    stage.append(card);
    return stage;
  }

  private drawEnd(runId: string): HTMLElement {
    const counts = this.tally.get(runId) ?? { kept: 0, dropped: 0 };
    const box = el('div', 'plan-challenge__end');
    box.setAttribute('role', 'status');
    box.append(el('b', '', 'Challenge: all sorted'), el('span', '', sortedWords(counts.kept, counts.dropped)));
    const away = button('pp-btn pp-btn--secondary plan-challenge__away', 'Put away');
    away.addEventListener('click', () => {
      this.ended = null;
      this.draw();
    });
    box.append(away);
    return box;
  }

  private statusLine(): HTMLElement {
    const line = el('p', 'plan-challenge__status', this.status);
    line.setAttribute('role', 'alert');
    return line;
  }

  private async write(what: string, run: () => Promise<void>): Promise<void> {
    if (this.busy !== null) return;
    this.busy = what;
    this.status = '';
    this.draw();
    try {
      await run();
    } catch (error) {
      this.status = failure(error);
    } finally {
      this.busy = null;
      this.draw();
    }
  }

  private sort(view: ChallengeView, run: PlanHelperRunJson, finding: PlanFindingJson, how: 'note' | 'dropped', card: HTMLElement): void {
    if (this.busy !== null) return;
    this.busy = finding.id;
    this.status = '';
    const hadFocus = card.contains(document.activeElement);
    for (const control of card.querySelectorAll<HTMLButtonElement>('button')) control.disabled = true;
    // While the write is out, the card stays as it is: a read of the plan
    // meanwhile does not draw the next one over it.
    this.leaving = card;
    view.actions.sort(finding.id, how).then(() => {
      const counts = this.tally.get(run.id) ?? { kept: 0, dropped: 0 };
      this.tally.set(run.id, how === 'note' ? { ...counts, kept: counts.kept + 1 } : { ...counts, dropped: counts.dropped + 1 });
      this.ended = run.id;
      this.fly(card, how, hadFocus);
    }, (error: unknown) => {
      this.busy = null;
      this.leaving = null;
      this.status = failure(error);
      this.draw();
      this.stage.querySelector<HTMLElement>('.plan-challenge__card')?.focus({ preventScroll: true });
    });
  }

  /** Stamp the card, let it fly off, then draw what comes next. */
  private fly(card: HTMLElement, how: 'note' | 'dropped', hadFocus: boolean): void {
    const done = (): void => {
      this.busy = null;
      this.leaving = null;
      this.draw();
      if (hadFocus) {
        const next = this.stage.querySelector<HTMLElement>('.plan-challenge__card, .plan-challenge__end .plan-challenge__away');
        (next ?? this.head.querySelector<HTMLElement>('button'))?.focus({ preventScroll: true });
      }
    };
    if (reducedMotion() || !card.isConnected) {
      done();
      return;
    }
    const stamp = el('div', `plan-deck__stamp plan-challenge__stamp plan-challenge__stamp--${how}`, how === 'note' ? 'To Margo' : 'Dropped');
    stamp.setAttribute('aria-hidden', 'true');
    card.setAttribute('inert', '');
    card.append(stamp);
    this.later(CHALLENGE_STAMP_MS, () => {
      card.classList.add(how === 'note' ? 'plan-deck__card--fly-right' : 'plan-deck__card--fly-left');
      this.later(CHALLENGE_FLY_MS, done);
    });
  }
}

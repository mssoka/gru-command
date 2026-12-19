/**
 * Challenge on the page (#693 phase 4, docs/PLAN-ROOM.md "Challenge"; the
 * owner picked look B on 16 December). The Blueprint pane's head carries
 * Challenge it, or, while readers read, a yellow chip ("2 readers at
 * work") with Stop. Above the Blueprint, one finding at a time, like the
 * question deck: who found it, how much it weighs, what they found and the
 * words it is about, with Send to Margo (into the tray, as a note) and Not
 * a problem; keys 1 and 2 do the same. A sorted card is stamped and flies
 * off (transform only; at once under reduced motion).
 *
 * Readers end one after the other, as GC records them: each one's findings
 * join the end of one pile, never in front of the card that is open, and
 * the card's head says how many are left. With every finding so far sorted
 * and a reader still at work, a line says so and there is nothing to put
 * away; "all sorted" comes only once the last reader has ended, counted
 * from GC's record. A reader's trouble goes under the card. A voice, never
 * seen, says once what each reader brought as it ends; when a control with
 * the focus goes (Stop, once its readers have ended), the focus goes to
 * what took its place.
 *
 * Nothing moves under the owner's hand by itself. The pile has its place
 * from the start: Start turns the ask into the reading card (who reads,
 * what each looks for and where each is, with Stop), about as high as a
 * finding, and the first finding takes that place, as do "Sorted so far",
 * the end and a run that found nothing. What the pointer or finger is on
 * stays where it was for the height that is left (keep-in-place.ts), and a
 * card that comes without the owner's own press here holds its buttons a
 * moment (`CHALLENGE_SEEN_MS`).
 */

import '../styles/plan-challenge.css';
import {
  challengeAsk,
  challengeRefusal,
  CHALLENGE_READER_NAMES,
  FINDING_WEIGHT_WORDS,
  findingLine,
  findingPartGone,
  findingPartName,
  findingPlace,
  findingsToSort,
  foundWords,
  leftWords,
  noRoomWords,
  nothingFoundWords,
  readerEndTrouble,
  readerList,
  readersFor,
  readerStateWords,
  readerTrouble,
  sortedSoFarWords,
  sortedWords,
  unreadableRunWords,
  WITH_YOUR_NOTES,
  workingWords,
} from '../lib/plan-challenge.js';
import {
  type PlanBlueprintJson,
  type PlanFindingJson,
  type PlanHelperRunJson,
  type PlanRecordJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el, holdButton } from './dom.js';
import { anchorIn, keepAnchor, PointerPlace } from './keep-in-place.js';

/** What the owner can do. Each resolves once the write is in and the plan
 * was read again, and rejects with the route's refusal. */
export interface ChallengeActions {
  start(): Promise<void>;
  stop(run: string): Promise<void>;
  sort(finding: string, how: 'note' | 'dropped'): Promise<void>;
  /** Take the owner to Your notes, where what they sent on waits. */
  showNotes(): void;
}

export interface ChallengeView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson | null;
  readonly questions: readonly PlanViewQuestionJson[];
  readonly helpers: readonly PlanHelperRunJson[];
  /** Runs an event this version of GC cannot read left out. */
  readonly unreadableHelpers: number;
  /** The plan's notes: whether the tray has room for one more. */
  readonly notes: readonly { readonly status: string }[];
  readonly actions: ChallengeActions;
}

/** How long a stamped card stays before it flies, and how long it flies. */
export const CHALLENGE_STAMP_MS = 520;
export const CHALLENGE_FLY_MS = 430;
/** How long a card sorted in another window says so before the next comes. */
export const CHALLENGE_ELSEWHERE_MS = 1400;
/** How long a card that came without the owner's own press here (the
 * first finding, the next after "Sorted so far", the next after another
 * window's sort) holds its buttons: a press meant for what was there does
 * not count for it unseen. */
export const CHALLENGE_SEEN_MS = 600;
/** A finding this long is set smaller and lighter: 600 characters in the
 * card's big bold type is a wall. */
const LONG_SAYS = 220;

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** A button, and where the focus finds it again once the panel is drawn anew. */
function button(className: string, label: string, focus: string): HTMLButtonElement {
  const made = el('button', className, label);
  made.type = 'button';
  made.dataset['focus'] = focus;
  return made;
}

/** A line the focus can be put on: what took the place of a control that went. */
function line(className: string, text: string): HTMLElement {
  const made = el('p', className, text);
  made.tabIndex = -1;
  return made;
}

/** The run a finding is in. */
function runOf(runs: readonly PlanHelperRunJson[], finding: PlanFindingJson): PlanHelperRunJson {
  const run = runs.find((candidate) => candidate.findings.some((one) => one.id === finding.id));
  if (run === undefined) throw new Error(`finding ${finding.id} is in no run of the plan shown`);
  return run;
}

/** The lines that say how a run stands; the focus can be on one. */
const LINES = ['plan-challenge__sofar', 'plan-challenge__end', 'plan-challenge__said'] as const;
/** What the stage draws that comes in with a movement. */
const MOVING = ['plan-challenge__ask', 'plan-challenge__reading', 'plan-challenge__card', ...LINES] as const;
/** What took the place of a control that went, in the order the owner meets them. */
const IN_ITS_PLACE = ['plan-challenge__card', ...LINES].map((name) => `.${name}`).join(', ');

export class ChallengePanel {
  /** Goes in the Blueprint pane's head. */
  readonly head: HTMLElement;
  /** Goes above the Blueprint. */
  readonly stage: HTMLElement;
  /** The head's controls, drawn anew; the voice beside them stays. */
  private readonly controls: HTMLElement;
  /** Said once, never seen: what each reader brought as it ended. */
  private readonly voice: HTMLElement;
  private view: ChallengeView | null = null;
  private asking = false;
  private busy: string | null = null;
  private status = '';
  /** The card sorted and on its way off: drawn as it is until it has gone. */
  private leaving: HTMLElement | null = null;
  /** The run whose end line is up, one of the plan shown, until put away. */
  private ended: string | null = null;
  /** Runs whose lines were put away. */
  private readonly putAway = new Set<string>();
  /** The run whose Stop went in, until GC has ended its readers. */
  private stopping: string | null = null;
  /** Readers whose end was said, or that had ended when the plan was first drawn. */
  private readonly heard = new Set<string>();
  private primed = false;
  /** Presses before this moment do nothing: the card came by itself. */
  private unseenUntil = 0;
  /** A control in the head lost the focus while a card was on its way off. */
  private lostFocus = false;
  /** Counts the plans shown: what a write does once it is in is for the plan it was made on. */
  private epoch = 0;
  /** The plan shown has been drawn: a card in the first drawing came with the page. */
  private drawnOnce = false;
  /** The owner's own press here brought the next card (a sort, once it has flown). */
  private pressed = false;
  /** Where what the pointer or finger is on stays (`keepInPlace`). */
  private place: { readonly root: HTMLElement; readonly pointer: PointerPlace } | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor() {
    this.head = el('div', 'plan-challenge__head');
    this.head.id = 'plan-challenge-head';
    this.controls = el('span', 'plan-challenge__controls');
    this.voice = el('p', 'plan-deck__live plan-challenge__voice');
    this.voice.id = 'plan-challenge-voice';
    this.voice.setAttribute('role', 'status');
    this.voice.setAttribute('aria-live', 'polite');
    this.voice.setAttribute('aria-atomic', 'true');
    this.head.append(this.controls, this.voice);
    this.stage = el('div', 'plan-challenge');
    this.stage.id = 'plan-challenge';
  }

  /** What the pointer or finger is on in `root` (the Blueprint pane, the
   * stage in it) stays where it was when the stage is drawn anew. */
  keepInPlace(root: HTMLElement): void {
    this.place = { root, pointer: new PointerPlace(root) };
  }

  /** Runs `change`, a part of the pane drawn after the stage (the
   * Blueprint's first row, which a first finding brings back under 1100px),
   * with what the pointer or finger is on kept where it was, as a draw of
   * the stage keeps it. */
  holdPlace(change: () => void): void {
    const place = this.disposed ? null : this.place;
    const anchor = place === null ? null : anchorIn(place.root, place.pointer.point);
    try {
      change();
    } finally {
      if (place !== null) keepAnchor(place.root, anchor);
    }
  }

  /** The plan was read again (or another plan is shown). */
  update(view: ChallengeView | null): void {
    if (view?.plan.id !== this.view?.plan.id) this.reset();
    this.view = view;
    this.draw();
  }

  /** The Blueprint head's "Challenge · 3 to sort": the card to sort in view, its head clear of the
   * bar on top, the focus on it. False when none waits. */
  focusCard(): boolean {
    const card = this.stage.querySelector<HTMLElement>('.plan-challenge__card');
    if (card === null) return false;
    card.scrollIntoView?.({ block: 'start' });
    card.focus({ preventScroll: true });
    return true;
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.controls.replaceChildren();
    this.voice.textContent = '';
    this.stage.replaceChildren();
  }

  private reset(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.asking = false;
    this.busy = null;
    this.status = '';
    this.leaving = null;
    this.ended = null;
    this.putAway.clear();
    this.stopping = null;
    this.heard.clear();
    this.primed = false;
    this.unseenUntil = 0;
    this.lostFocus = false;
    this.epoch += 1;
    this.drawnOnce = false;
    this.voice.textContent = '';
  }

  private later(ms: number, run: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.disposed) run();
    }, ms);
    this.timers.add(timer);
  }

  private say(text: string): void {
    this.voice.textContent = text;
  }

  /** Challenge reads a Blueprint document of a plan still being planned. */
  private latestDocument(): (PlanBlueprintJson & { readonly format: 2 }) | null {
    const blueprint = this.view?.blueprint ?? null;
    return blueprint?.format === 2 ? blueprint : null;
  }

  /** Says once what each reader that ended brought. Readers that had ended
   * when the plan was first drawn are history, not news. */
  private listen(view: ChallengeView): void {
    const open = view.plan.status === 'planning';
    const said: string[] = [];
    for (const run of view.helpers) {
      for (const reader of run.readers) {
        const key = `${run.id}/${reader.reader}`;
        if (reader.endedAt === null || this.heard.has(key)) continue;
        this.heard.add(key);
        if (!this.primed) continue;
        if (reader.state === 'done') said.push(foundWords(reader.reader, run.findings.filter((finding) => finding.reader === reader.reader).length));
        else said.push(readerEndTrouble(reader, open) ?? `${CHALLENGE_READER_NAMES[reader.reader]} stopped when you pressed Stop.`);
      }
    }
    this.primed = true;
    if (said.length > 0) this.say(said.join(' '));
  }

  private draw(): void {
    if (this.disposed) return;
    const place = this.place;
    const anchor = place === null ? null : anchorIn(place.root, place.pointer.point);
    try {
      this.drawStage();
    } finally {
      if (place !== null) keepAnchor(place.root, anchor);
    }
  }

  private drawStage(): void {
    const view = this.view;
    if (view === null) {
      this.controls.replaceChildren();
      this.stage.replaceChildren();
      return;
    }
    const latest = this.latestDocument();
    const running = view.helpers.find((run) => run.running) ?? null;
    if (this.stopping !== null && running?.id !== this.stopping) this.stopping = null;
    const open = view.plan.status === 'planning' && latest !== null;
    const planning = view.plan.status === 'planning';
    const next = planning ? findingsToSort(view.helpers)[0] : undefined;
    // Until its first finding, a run holds the pile's place with the
    // reading card, Stop on it.
    const reading = planning && running !== null && next === undefined && running.findings.length === 0 ? running : null;
    // A control with the focus is drawn anew: the focus goes to the new one,
    // or, when it went, to what took its place.
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const inside = active !== null && (this.head.contains(active) || this.stage.contains(active));
    const focused = inside ? active.dataset['focus'] ?? null : null;
    const onCard = inside ? active.closest<HTMLElement>('.plan-challenge__card') : null;
    const onLine = inside ? LINES.find((name) => active.classList.contains(name)) ?? null : null;
    this.controls.replaceChildren(...this.drawHead(view, running, open, reading !== null));
    this.listen(view);
    if (this.leaving !== null) {
      if (focused !== null && !this.focusOn(focused)) this.lostFocus = true;
      return;
    }
    // The card on the screen went without a press here: another window sorted it.
    const shown = this.stage.querySelector<HTMLElement>('.plan-challenge__card:not([data-gone])');
    const shownId = shown?.dataset['finding'];
    if (shown !== null && shownId !== undefined && next?.id !== shownId && planning) {
      const was = view.helpers.flatMap((run) => run.findings).find((finding) => finding.id === shownId);
      if (was?.sorted !== null && was?.sorted !== undefined) {
        this.elsewhere(shown, was.sorted.how);
        return;
      }
    }
    // One rule: a card that comes without the owner's own press here holds
    // its buttons a moment, whatever was there before it.
    const before = this.stage.querySelector<HTMLElement>('.plan-challenge__card:not([data-gone])')?.dataset['finding'];
    if (next !== undefined && next.id !== before && this.drawnOnce && !this.pressed) this.unseen();
    this.drawnOnce = true;
    const nodes: HTMLElement[] = [];
    const lost = unreadableRunWords(view.unreadableHelpers);
    if (lost !== null) {
      const said = el('p', 'plan-challenge__unreadable', lost);
      said.setAttribute('role', 'status');
      nodes.push(said);
    }
    const asked = this.asking && open && running === null;
    if (asked) nodes.push(this.drawAsk(view, latest.revision));
    const last = view.helpers.at(-1);
    // The pile's place: the reading card, a finding, or the line that says
    // how the run stands, one at a time.
    let pile: HTMLElement | null = null;
    if (next !== undefined) pile = this.drawCard(view, next);
    else if (reading !== null) pile = this.drawReading(view, reading);
    else if (last !== undefined && planning && last.findings.length > 0) {
      if (last.running) pile = line('plan-challenge__sofar', sortedSoFarWords(last));
      else if (this.ended === last.id) pile = this.drawEnd(view, last);
    }
    // Under the pile's card or line: what it says never moves the buttons
    // above it. With nothing else there, it takes the pile's place.
    const trouble = last !== undefined && !this.putAway.has(last.id) ? this.drawTrouble(view, last) : null;
    if (pile === null && trouble !== null && planning) pile = trouble;
    if (pile !== null) {
      const slot = el('div', 'plan-challenge__pile');
      slot.dataset['anchor'] = 'challenge-pile';
      slot.append(pile);
      nodes.push(slot);
    }
    if (trouble !== null && trouble !== pile) nodes.push(trouble);
    if (this.status !== '' && next === undefined && !asked && reading === null) nodes.push(this.statusLine());
    // A box drawn again (the same card, a line of the same kind) does not
    // come in again: nothing moves under the pointer when the plan is read.
    for (const name of MOVING) {
      const was = this.stage.querySelector<HTMLElement>(`.${name}`);
      const now = nodes.map((node) => (node.classList.contains(name) ? node : node.querySelector<HTMLElement>(`.${name}`))).find((found) => found !== null) ?? null;
      if (was === null || now === null) continue;
      if (name === 'plan-challenge__card' && was.dataset['finding'] !== now.dataset['finding']) continue;
      now.classList.add('plan-challenge--again');
    }
    this.stage.replaceChildren(...nodes);
    this.stage.hidden = nodes.length === 0;
    if (onCard !== null) {
      const card = this.stage.querySelector<HTMLElement>('.plan-challenge__card');
      // The same finding keeps the focus where it was: on its button, or on it.
      if (card !== null && card.dataset['finding'] === onCard.dataset['finding'] && focused !== null && this.focusOn(focused)) return;
      if (card !== null) card.focus({ preventScroll: true });
      else this.focusInItsPlace();
    } else if (onLine !== null) {
      const same = this.stage.querySelector<HTMLElement>(`.${onLine}`);
      if (same !== null) same.focus({ preventScroll: true });
      else this.focusInItsPlace();
    } else if (focused !== null && !this.focusOn(focused)) this.focusInItsPlace();
  }

  /** Put the focus on the control drawn for `focus`; false when none is. */
  private focusOn(focus: string): boolean {
    const target = [this.head, this.stage].map((root) => root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)).find((found) => found !== null) ?? null;
    target?.focus({ preventScroll: true });
    return target !== null;
  }

  /** The control with the focus went: the focus goes to what took its
   * place, the first card or the line that says how it ended, else to
   * the head's control. */
  private focusInItsPlace(): void {
    const target = this.stage.querySelector<HTMLElement>(IN_ITS_PLACE) ?? this.head.querySelector<HTMLElement>('button');
    target?.focus({ preventScroll: true });
  }

  /** The next card holds its buttons a moment: it came by itself. Then
   * they count, on the card as it is: nothing is drawn anew under the
   * owner's hand. A write or a card on its way off holds them still; its
   * own drawing lets them go. */
  private unseen(): void {
    const until = Date.now() + CHALLENGE_SEEN_MS;
    this.unseenUntil = until;
    this.later(CHALLENGE_SEEN_MS, () => {
      if (this.unseenUntil !== until) return;
      this.unseenUntil = 0;
      if (!this.pressable()) return;
      for (const control of this.stage.querySelectorAll<HTMLButtonElement>('.plan-challenge__card:not([data-gone]) .plan-challenge__send, .plan-challenge__card:not([data-gone]) .plan-challenge__drop')) {
        holdButton(control, false);
      }
    });
  }

  /** A press counts: no write is out, no card is on its way, and the card has been seen. */
  private pressable(): boolean {
    return this.busy === null && this.leaving === null && Date.now() >= this.unseenUntil;
  }

  /** Stop, in the head or on the reading card. */
  private drawStop(view: ChallengeView, running: PlanHelperRunJson): HTMLButtonElement {
    const stopping = this.stopping === running.id;
    const stop = button('pp-btn pp-btn--secondary plan-challenge__stop', stopping ? 'Stopping…' : 'Stop', 'stop');
    stop.id = 'plan-challenge-stop';
    stop.setAttribute('aria-label', stopping ? 'Stopping the Challenge' : 'Stop the Challenge');
    holdButton(stop, this.busy !== null || stopping);
    // GC ends the readers after it answers: Stop is held until it has,
    // then the focus goes to what took its place.
    stop.addEventListener('click', () => {
      if (this.stopping !== null) return;
      const epoch = this.epoch;
      void this.write('stop', async () => {
        await view.actions.stop(running.id);
        if (epoch !== this.epoch) return;
        this.stopping = running.id;
        this.say('Stopping the Challenge.');
      }, 'stop');
    });
    return stop;
  }

  /** `reading`: the reading card is up, with Stop on it. */
  private drawHead(view: ChallengeView, running: PlanHelperRunJson | null, open: boolean, reading: boolean): HTMLElement[] {
    if (running !== null) {
      const chip = el('span', 'pp-chip pp-chip--work plan-challenge__chip', workingWords(running));
      chip.id = 'plan-challenge-working';
      return reading ? [chip] : [chip, this.drawStop(view, running)];
    }
    if (!open) return [];
    const go = button('pp-btn pp-btn--secondary plan-challenge__go', 'Challenge it', 'go');
    go.id = 'plan-challenge-go';
    go.setAttribute('aria-expanded', String(this.asking));
    go.setAttribute('aria-controls', 'plan-challenge');
    holdButton(go, this.busy !== null);
    go.addEventListener('click', () => {
      if (this.busy !== null) return;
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
    const who = el('ul', 'plan-challenge__what');
    for (const reader of ask.readers) {
      const item = el('li');
      item.append(el('b', '', reader.name), reader.rest);
      who.append(item);
    }
    box.append(
      who,
      el('p', 'plan-challenge__fine', `They read the Blueprint, your decisions and the repository, never your conversation or your notes. ${ask.cost}`),
    );
    const acts = el('div', 'plan-challenge__acts');
    const start = button('pp-btn plan-challenge__start', 'Start', 'start');
    holdButton(start, this.busy !== null);
    // Started, the focus goes to Stop, beside the readers at work.
    start.addEventListener('click', () => {
      const epoch = this.epoch;
      void this.write('start', async () => {
        await view.actions.start();
        if (epoch !== this.epoch) return;
        this.asking = false;
        this.ended = null;
        const started = this.view?.helpers.find((run) => run.running);
        if (started !== undefined) this.say(`Challenge started. ${workingWords(started)}.`);
      }, 'stop');
    });
    const not = button('pp-btn pp-btn--secondary plan-challenge__not', 'Not now', 'not');
    holdButton(not, this.busy !== null);
    const close = (): void => {
      if (this.busy !== null) return;
      this.asking = false;
      this.draw();
      this.head.querySelector<HTMLElement>('.plan-challenge__go')?.focus();
    };
    not.addEventListener('click', close);
    // Escape closes it, as Not now does.
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    });
    acts.append(start, not);
    box.append(acts);
    if (this.status !== '') box.append(this.statusLine());
    return box;
  }

  /** The pile's place until the first finding comes: who reads, what each
   * looks for and where each is, with Stop. */
  private drawReading(view: ChallengeView, run: PlanHelperRunJson): HTMLElement {
    const box = el('div', 'plan-challenge__reading');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', `Challenge of version ${run.revision}`);
    const ask = challengeAsk(run.readers.map((reader) => reader.reader), run.revision);
    const who = el('ul', 'plan-challenge__what');
    run.readers.forEach((reader, index) => {
      const line = ask.readers[index]!;
      const item = el('li');
      item.append(el('b', '', line.name), line.rest, ' ', el('span', `plan-challenge__state plan-challenge__state--${reader.state}`, readerStateWords(reader)));
      who.append(item);
    });
    const acts = el('div', 'plan-challenge__acts');
    acts.append(this.drawStop(view, run));
    box.append(el('p', 'plan-challenge__reading-head', 'Challenge'), who, acts);
    if (this.status !== '') box.append(this.statusLine());
    return box;
  }

  private drawTrouble(view: ChallengeView, run: PlanHelperRunJson): HTMLElement | null {
    const lines = readerTrouble(run, view.plan.status === 'planning');
    const over = !run.running;
    // Once the run is over: who the owner stopped, and who found nothing
    // (when nothing was found at all, or beside what stopped the others;
    // with findings to sort, the cards say enough).
    const byYou = run.readers.filter((reader) => reader.state === 'stopped' && reader.detail === null).map((reader) => reader.reader);
    const sayStopped = over && byYou.length > 0;
    const quiet = nothingFoundWords(run);
    const sayQuiet = over && quiet !== null && (run.findings.length === 0 || lines.length > 0 || sayStopped);
    if (lines.length === 0 && !sayStopped && !sayQuiet) return null;
    const kind = lines.length > 0 ? ' plan-challenge__said--trouble' : sayStopped ? ' plan-challenge__said--stopped' : '';
    const box = el('div', `plan-challenge__said${kind}`);
    box.tabIndex = -1;
    for (const said of lines) box.append(el('p', '', said));
    if (sayStopped) box.append(el('p', '', `${readerList(byYou)} stopped when you pressed Stop.`));
    if (sayQuiet) box.append(el('p', '', quiet));
    if (over) {
      const away = button('pp-btn pp-btn--secondary plan-challenge__away', 'Put away', 'away');
      away.addEventListener('click', () => {
        this.putAway.add(run.id);
        this.draw();
        this.focusInItsPlace();
      });
      box.append(away);
    }
    return box;
  }

  private drawCard(view: ChallengeView, finding: PlanFindingJson): HTMLElement {
    const left = findingsToSort(view.helpers).length;
    const stage = el('div', `plan-deck__stage plan-challenge__stack${left > 1 ? ' plan-deck__stage--stacked' : ''}`);
    const card = el('div', 'plan-deck__card plan-challenge__card');
    card.tabIndex = -1;
    card.dataset['finding'] = finding.id;
    card.setAttribute('role', 'group');
    const who = CHALLENGE_READER_NAMES[finding.reader];
    const weight = FINDING_WEIGHT_WORDS[finding.weight];
    // Its name holds who found it, how much it weighs and what they found.
    card.setAttribute('aria-label', `${leftWords(left)}. ${who}, ${weight}: ${finding.says}`);
    const head = el('div', 'plan-deck__head');
    head.append(el('span', 'lbl', `Challenge · ${leftWords(left)}`));
    const chips = el('span', 'plan-challenge__chips');
    chips.append(
      el('span', 'pp-chip plan-challenge__who', who),
      el('span', `pp-chip plan-challenge__weight${finding.weight === 'sink' ? ' pp-chip--alert' : ''}`, weight),
    );
    head.append(chips);
    const long = finding.says.length > LONG_SAYS ? ' plan-challenge__says--long' : '';
    card.append(head, el('p', `plan-deck__question plan-challenge__says${long}`, finding.says));
    const doc = this.latestDocument()?.document ?? null;
    const shownLine = findingLine(doc, finding);
    if (shownLine === null) card.append(el('p', 'plan-challenge__line', findingPlace(doc, finding)));
    else {
      const shown = el('p', 'plan-challenge__line');
      shown.append(shownLine.before, el('mark', 'plan-challenge__mark', shownLine.words), shownLine.after);
      card.append(el('p', 'plan-challenge__part', findingPartName(doc, finding)), shown);
    }
    // Send is offered only when GC would take the note: the part is still
    // there, and the tray and the plan have room (else the card leads there).
    const gone = findingPartGone(doc, finding);
    const full = gone ? null : noRoomWords(view.notes);
    const held = !this.pressable();
    const acts = el('div', 'plan-challenge__acts');
    let send: HTMLButtonElement | null = null;
    if (full !== null) {
      card.append(el('p', 'plan-challenge__room', full));
      const toNotes = button('pp-btn plan-challenge__to-tray', 'Go to your notes', 'to-notes');
      toNotes.addEventListener('click', () => { view.actions.showNotes(); });
      acts.append(toNotes);
    } else if (!gone) {
      send = button('pp-btn plan-challenge__send', `Send to ${PLANNER_NAME}`, 'send');
      send.setAttribute('aria-keyshortcuts', '1');
      holdButton(send, held);
      send.addEventListener('click', () => { if (this.pressable()) this.sort(view, finding, 'note', card); });
      acts.append(send);
    }
    const drop = button('pp-btn pp-btn--secondary plan-challenge__drop', 'Not a problem', 'drop');
    drop.setAttribute('aria-keyshortcuts', '2');
    holdButton(drop, held);
    drop.addEventListener('click', () => { if (this.pressable()) this.sort(view, finding, 'dropped', card); });
    acts.append(drop, el('span', 'plan-challenge__keys', send === null ? 'Key: 2 drops' : 'Keys: 1 sends, 2 drops'));
    card.append(acts);
    if (this.status !== '') card.append(this.statusLine());
    card.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey || (event.target as HTMLElement).closest('input, textarea, select') !== null) return;
      if (event.key === '1' && send !== null) send.click();
      else if (event.key === '2') drop.click();
      else return;
      event.preventDefault();
    });
    stage.append(card);
    return stage;
  }

  /** The run's findings all sorted and its readers all ended: how, counted
   * from GC's record, whichever window sorted them. */
  private drawEnd(view: ChallengeView, run: PlanHelperRunJson): HTMLElement {
    const kept = run.findings.filter((finding) => finding.sorted?.how === 'note').length;
    const dropped = run.findings.filter((finding) => finding.sorted?.how === 'dropped').length;
    const box = el('div', 'plan-challenge__end');
    box.tabIndex = -1;
    box.append(el('b', '', 'Challenge: all sorted'), el('span', '', sortedWords(kept, dropped)));
    // What went to Margo waits in Your notes until the owner sends them:
    // the end leads there, so nobody puts it away thinking it is done.
    const toNotes = kept > 0;
    const away = button(toNotes ? 'pp-btn plan-challenge__away plan-challenge__to-notes' : 'pp-btn pp-btn--secondary plan-challenge__away', toNotes ? 'Go to your notes' : 'Put away', 'away');
    away.addEventListener('click', () => {
      this.ended = null;
      this.draw();
      if (toNotes) view.actions.showNotes();
      else this.focusInItsPlace();
    });
    box.append(away);
    return box;
  }

  private statusLine(): HTMLElement {
    const said = el('p', 'plan-challenge__status', this.status);
    said.setAttribute('role', 'alert');
    return said;
  }

  /** One write at a time: its buttons are held, a second press does
   * nothing, and once it is in the focus goes to `then`'s control, or to
   * what took its place. Refused, the focus stays where it was and the
   * refusal is said in the page's words. A write that ends after another
   * plan came does nothing to it. */
  private async write(what: string, run: () => Promise<void>, then: string): Promise<void> {
    if (this.busy !== null) return;
    const epoch = this.epoch;
    this.busy = what;
    this.status = '';
    this.draw();
    let done = false;
    try {
      await run();
      done = true;
    } catch (error) {
      if (epoch === this.epoch) this.status = challengeRefusal(error);
    } finally {
      if (epoch === this.epoch) {
        this.busy = null;
        this.draw();
      }
    }
    if (done && epoch === this.epoch && !this.focusOn(then)) this.focusInItsPlace();
  }

  private sort(view: ChallengeView, finding: PlanFindingJson, how: 'note' | 'dropped', card: HTMLElement): void {
    const epoch = this.epoch;
    const run = runOf(view.helpers, finding);
    this.busy = finding.id;
    this.status = '';
    const hadFocus = card.contains(document.activeElement);
    for (const control of card.querySelectorAll<HTMLButtonElement>('button')) holdButton(control, true);
    // While the write is out, the card stays as it is: a read of the plan
    // meanwhile does not draw the next one over it.
    this.leaving = card;
    view.actions.sort(finding.id, how).then(() => {
      if (epoch !== this.epoch) return;
      card.dataset['gone'] = 'here';
      this.ended = run.id;
      this.fly(card, how, hadFocus);
    }, (error: unknown) => {
      if (epoch !== this.epoch) return;
      this.busy = null;
      this.leaving = null;
      this.status = challengeRefusal(error);
      this.draw();
      // Refused, the card keeps the focus (a pointer press may not have given it one).
      if (!this.stage.contains(document.activeElement)) this.stage.querySelector<HTMLElement>('.plan-challenge__card')?.focus({ preventScroll: true });
    });
  }

  /** Stamp the card, let it fly off, then draw what comes next. */
  private fly(card: HTMLElement, how: 'note' | 'dropped', hadFocus: boolean): void {
    const done = (): void => {
      this.busy = null;
      this.leaving = null;
      this.pressed = true;
      try {
        this.draw();
      } finally {
        this.pressed = false;
      }
      const next = this.stage.querySelector<HTMLElement>('.plan-challenge__card');
      if (next === null) {
        // No card: what the line says is said, for a voice user.
        const end = this.stage.querySelector<HTMLElement>('.plan-challenge__sofar, .plan-challenge__end');
        if (end !== null) this.say(end.classList.contains('plan-challenge__end') ? `${end.querySelector('b')?.textContent ?? ''}. ${end.querySelector('span')?.textContent ?? ''}.` : end.textContent ?? '');
      }
      if (hadFocus || this.lostFocus) {
        this.lostFocus = false;
        const target = next ?? this.stage.querySelector<HTMLElement>('.plan-challenge__end .plan-challenge__away');
        if (target !== null) target.focus({ preventScroll: true });
        else this.focusInItsPlace();
      }
    };
    if (reducedMotion() || !card.isConnected) {
      done();
      return;
    }
    const stamp = el('div', `plan-deck__stamp plan-challenge__stamp plan-challenge__stamp--${how}`);
    if (how === 'note') {
      // Not sent: it waits in Your notes until the owner sends them.
      const [first, rest] = WITH_YOUR_NOTES.split(', ') as [string, string];
      stamp.append(el('span', 'plan-challenge__stamp-line', `${first},`), el('span', 'plan-challenge__stamp-line plan-challenge__stamp-sub', ` ${rest}`));
    } else stamp.textContent = 'Not a problem';
    stamp.setAttribute('aria-hidden', 'true');
    card.setAttribute('inert', '');
    card.append(stamp);
    this.later(CHALLENGE_STAMP_MS, () => {
      card.classList.add(how === 'note' ? 'plan-deck__card--fly-right' : 'plan-deck__card--fly-left');
      this.later(CHALLENGE_FLY_MS, done);
    });
  }

  /** The card on the screen was sorted in another window: it says so for
   * a moment, its buttons held, then the next one comes, holding its own a
   * moment more, so a press meant for this one never counts for that one. */
  private elsewhere(card: HTMLElement, how: 'note' | 'dropped'): void {
    card.dataset['gone'] = 'elsewhere';
    this.leaving = card;
    this.status = '';
    for (const control of card.querySelectorAll<HTMLButtonElement>('button')) holdButton(control, true);
    const stamp = el('div', `plan-deck__stamp plan-challenge__stamp plan-challenge__stamp--${how} plan-challenge__stamp--elsewhere`);
    stamp.append(
      el('span', 'plan-challenge__stamp-line', how === 'note' ? 'With your notes' : 'Not a problem'),
      el('span', 'plan-challenge__stamp-line plan-challenge__stamp-sub', 'sorted in another window'),
    );
    stamp.setAttribute('aria-hidden', 'true');
    card.append(stamp);
    this.say('This one was sorted in another window. The next one comes in a moment.');
    this.later(CHALLENGE_ELSEWHERE_MS, () => {
      this.leaving = null;
      this.draw();
    });
  }
}

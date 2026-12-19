/**
 * Research on the page (#693 phase 4, docs/PLAN-ROOM.md "Research"). The
 * ask shows the exact words that go out ("This question goes out to the
 * web"), hints when they hold the plan's name, a name from the plan or an
 * address, and what the run costs on this runtime (Claude Code searches;
 * Pi reads pages it or the owner can name). While it reads, a chip says how
 * many pages it has read, with Stop. The result is one card at a time, in
 * Challenge's look, keys and voice: a short answer first, the facts with
 * their sources (a link opens in a new tab, without a referrer), what it
 * could mean for the plan's question as choices for a card, and Send to
 * Margo (1) or Drop (2).
 */

import '../styles/plan-research.css';
import {
  arrivedWords,
  cardResearchQuestion,
  filmAddressProblem,
  filmLocalNotice,
  filmOpensLine,
  filmStepsWords,
  filmTroubleWords,
  filmWorkingWords,
  foundWords,
  PLAN_RESEARCH_ID,
  queriesWords,
  questionProblem,
  researchCostWords,
  researchHintsFor,
  researchNoRoomWords,
  researchRefusal,
  researchToSort,
  troubleWords,
  unreadableFilmsWords,
  unreadableResearchWords,
  WITH_YOUR_NOTES,
  workingWords,
} from '../lib/plan-research.js';
import {
  RESEARCH_QUESTION_MAX_CHARS,
  type PlanResearchRun,
  type ResearchAbout,
} from '../../../src/plans/research.js';
import { filmLabel, type FilmKind, type FilmStep, type PlanFilmRun } from '../../../src/plans/film.js';
import {
  type PlanBlueprintJson,
  type PlanRecordJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el, holdButton } from './dom.js';
import { scrollNodeBy } from './keep-in-place.js';

/** What the owner can do. Each resolves once the write is in and the plan
 * was read again, and rejects with the route's refusal. */
export interface ResearchActions {
  start(question: string, about: ResearchAbout): Promise<void>;
  stop(run: string): Promise<void>;
  sort(run: string, how: 'note' | 'dropped'): Promise<void>;
  /** The owner pressed Start: film the confirmed address with GC's camera. */
  film(run: string, url: string, kind: FilmKind): Promise<void>;
  /** Stop a film run still going. */
  stopFilm(film: string): Promise<void>;
  /** Take the owner to Your notes, where what they sent on waits. */
  showNotes(): void;
}

export interface ResearchView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson | null;
  readonly questions: readonly PlanViewQuestionJson[];
  readonly research: readonly PlanResearchRun[];
  /** Runs an event this version of GC cannot read left out. */
  readonly unreadableResearch: number;
  /** Claude Code searches the web; Pi reads pages it or the owner can name. */
  readonly researchSearch: boolean;
  /** The plan's notes: whether the tray has room for one more. */
  readonly notes: readonly { readonly status: string }[];
  /** Films GC's camera ran for Research answers (#722). */
  readonly films?: readonly PlanFilmRun[];
  readonly unreadableFilms?: number;
  /** A figure of plan pictures, so a film's pictures use the Pictures
   * viewer (Larger); supplied by the Plan room page. */
  readonly figure?: (place: string, refs: readonly string[], label?: string) => HTMLElement;
  readonly actions: ResearchActions;
}

/** What opens the ask form: a card's question, or an assumption/selection. */
export interface ResearchAskDraft {
  readonly question: string;
  readonly about: ResearchAbout;
  /** Where the focus goes when the owner closes the ask without starting. */
  readonly returnFocus?: () => void;
}

export const RESEARCH_STAMP_MS = 520;
export const RESEARCH_FLY_MS = 430;
export const RESEARCH_ELSEWHERE_MS = 1_400;
export const RESEARCH_SEEN_MS = 600;

const LONG_ANSWER = 260;

function reducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function button(className: string, label: string, focus: string): HTMLButtonElement {
  const made = el('button', className, label);
  made.type = 'button';
  made.dataset['focus'] = focus;
  return made;
}

const LINES = ['plan-research__trouble', 'plan-research__end'] as const;
const MOVING = ['plan-research__ask', 'plan-research__result', 'plan-research__trouble', 'plan-research__end', 'plan-research__unreadable'] as const;
const IN_ITS_PLACE = ['plan-research__result', 'plan-research__ask', 'plan-research__trouble', 'plan-research__end'].map((name) => `.${name}`).join(', ');

interface Asking extends ResearchAskDraft {
  question: string;
}

interface FilmConfirm {
  readonly run: string;
  readonly sourceUrl: string;
  url: string;
  kind: FilmKind;
  readonly steps: readonly FilmStep[];
  readonly returnFocus?: () => void;
}

export class ResearchPanel {
  /** Goes in the Blueprint pane's head, beside Challenge's controls. */
  readonly head: HTMLElement;
  /** Goes above the Blueprint, under Challenge's stage. */
  readonly stage: HTMLElement;
  private readonly controls: HTMLElement;
  /** Said once, never seen: what each run brought as it ended. */
  private readonly voice: HTMLElement;
  private view: ResearchView | null = null;
  private asking: Asking | null = null;
  private confirming: FilmConfirm | null = null;
  private filmProblem = '';
  private filmStatus = '';
  private readonly stoppingFilms = new Set<string>();
  private readonly putAwayFilms = new Set<string>();
  private busy: string | null = null;
  private status = '';
  private leaving: HTMLElement | null = null;
  private ended: string | null = null;
  private readonly putAway = new Set<string>();
  private readonly stopping = new Set<string>();
  private readonly heard = new Set<string>();
  private primed = false;
  private unseenUntil = 0;
  private lostFocus = false;
  private epoch = 0;
  private askReveal = false;
  private runningSeen = '';
  private runningReveal = false;
  private shownResult: string | null = null;
  private resultReveal = false;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private disposed = false;

  constructor() {
    this.head = el('div', 'plan-research__head');
    this.head.id = 'plan-research-head';
    this.controls = el('span', 'plan-research__controls');
    this.voice = el('p', 'plan-deck__live plan-research__voice');
    this.voice.id = 'plan-research-voice';
    this.voice.setAttribute('role', 'status');
    this.voice.setAttribute('aria-live', 'polite');
    this.voice.setAttribute('aria-atomic', 'true');
    this.head.append(this.controls, this.voice);
    this.stage = el('div', 'plan-research');
    this.stage.id = 'plan-research';
    this.stage.tabIndex = -1;
  }

  /** The plan was read again (or another plan is shown). */
  update(view: ResearchView | null): void {
    if (view?.plan.id !== this.view?.plan.id) this.reset();
    this.view = view;
    this.draw();
  }

  /** Open the ask form with these words, editable, before anything goes. */
  openAsk(draft: ResearchAskDraft): void {
    if (this.disposed) return;
    this.asking = { question: draft.question, about: draft.about, ...(draft.returnFocus === undefined ? {} : { returnFocus: draft.returnFocus }) };
    this.status = '';
    this.askReveal = true;
    this.draw();
    this.stage.querySelector<HTMLInputElement>('.plan-research__input')?.focus({ preventScroll: true });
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
    this.asking = null;
    this.confirming = null;
    this.filmProblem = '';
    this.filmStatus = '';
    this.stoppingFilms.clear();
    this.putAwayFilms.clear();
    this.busy = null;
    this.status = '';
    this.leaving = null;
    this.ended = null;
    this.putAway.clear();
    this.stopping.clear();
    this.heard.clear();
    this.primed = false;
    this.unseenUntil = 0;
    this.lostFocus = false;
    this.epoch += 1;
    this.askReveal = false;
    this.runningSeen = '';
    this.runningReveal = false;
    this.shownResult = null;
    this.resultReveal = false;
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

  private latestDocument() {
    const blueprint = this.view?.blueprint ?? null;
    return blueprint?.format === 2 ? blueprint : null;
  }

  /** Says once what each run that ended brought. Runs that had ended when
   * the plan was first drawn are history, not news. */
  private listen(view: ResearchView): void {
    const open = view.plan.status === 'planning';
    const said: string[] = [];
    for (const run of view.research) {
      if (run.endedAt === null || this.heard.has(run.id)) continue;
      this.heard.add(run.id);
      if (!this.primed) continue;
      said.push(arrivedWords(run, open));
    }
    this.primed = true;
    if (said.length > 0) this.say(said.join(' '));
  }

  private draw(): void {
    if (this.disposed) return;
    const view = this.view;
    if (view === null) {
      this.controls.replaceChildren();
      this.stage.replaceChildren();
      this.stage.hidden = true;
      return;
    }
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const inside = active !== null && (this.head.contains(active) || this.stage.contains(active));
    const focused = inside ? active.dataset['focus'] ?? null : null;
    const onResult = inside ? active.closest<HTMLElement>('.plan-research__result') : null;
    const onLine = inside ? LINES.find((name) => active.classList.contains(name)) ?? null : null;
    const running = view.research.filter((run) => run.running);
    for (const id of [...this.stopping]) if (!running.some((run) => run.id === id)) this.stopping.delete(id);
    const allFilms = view.films ?? [];
    for (const id of [...this.stoppingFilms]) if (!allFilms.some((film) => film.id === id && film.running)) this.stoppingFilms.delete(id);
    const runningKey = running.map((run) => `${run.id}:${run.state}:${workingWords(run)}`).sort().join('|');
    if (runningKey !== this.runningSeen) {
      this.runningSeen = runningKey;
      if (running.length > 0) this.runningReveal = true;
    }
    this.controls.replaceChildren(...this.drawHead(view, running));
    this.listen(view);
    if (this.leaving !== null) {
      if (active !== null && !focused?.startsWith('stop:') && focused !== null && !this.focusOn(focused)) this.lostFocus = true;
      return;
    }
    const planning = view.plan.status === 'planning';
    if (!planning && this.asking !== null) this.asking = null;
    const next = researchToSort(view.research)[0];
    if (this.confirming !== null && (!planning || next?.id !== this.confirming.run)) {
      this.confirming = null;
      this.filmProblem = '';
    }
    const shown = this.stage.querySelector<HTMLElement>('.plan-research__result:not([data-gone])');
    const shownId = shown?.dataset['run'];
    if (shown !== null && shownId !== undefined && next?.id !== shownId && planning) {
      const was = view.research.find((run) => run.id === shownId);
      if (was?.sorted !== null && was?.sorted !== undefined) {
        this.elsewhere(shown, was.sorted.how);
        return;
      }
    }
    if (next !== undefined && this.stage.querySelector('.plan-research__end') !== null) this.unseen();
    const nodes: HTMLElement[] = [];
    const lost = unreadableResearchWords(view.unreadableResearch);
    if (lost !== null) nodes.push(el('p', 'plan-research__unreadable', lost));
    const lostFilms = unreadableFilmsWords(view.unreadableFilms ?? 0);
    if (lostFilms !== null) nodes.push(el('p', 'plan-research__unreadable plan-research__unreadable--films', lostFilms));
    const asked = this.asking !== null && planning;
    if (asked) nodes.push(this.drawAsk(view, this.asking!));
    if (next !== undefined && !asked) {
      if (next.id !== this.shownResult) {
        this.shownResult = next.id;
        this.resultReveal = true;
      }
    } else if (next === undefined) {
      this.shownResult = null;
      this.resultReveal = false;
    }
    if (next !== undefined) nodes.push(this.drawResult(view, next));
    else {
      const last = view.research.at(-1);
      if (last !== undefined && planning && last.result !== null && last.sorted !== null && this.ended === last.id && running.length === 0) {
        nodes.push(this.drawEnd(view, last));
      }
    }
    for (const run of view.research) {
      if (run.result !== null || run.endedAt === null || this.putAway.has(run.id)) continue;
      if (planning || run.state !== 'done') {
        const trouble = this.drawTrouble(view, run);
        if (trouble !== null) nodes.push(trouble);
      }
    }
    // A film whose result was sorted away still keeps its Stop reachable.
    for (const film of allFilms) {
      if (!film.running || this.putAwayFilms.has(film.id) || film.run === next?.id) continue;
      nodes.push(this.drawFilm(view, film));
    }
    if (this.filmStatus !== '') nodes.push(this.filmStatusLine());
    if (this.status !== '' && next === undefined && !asked) nodes.push(this.statusLine());
    for (const name of MOVING) {
      const was = this.stage.querySelector<HTMLElement>(`.${name}`);
      const now = nodes.map((node) => (node.classList.contains(name) ? node : node.querySelector<HTMLElement>(`.${name}`))).find((found): found is HTMLElement => found !== null) ?? null;
      if (was === null || now === null) continue;
      if (name === 'plan-research__result' && was.dataset['run'] !== now.dataset['run']) continue;
      now.classList.add('plan-research--again');
    }
    this.stage.replaceChildren(...nodes);
    this.stage.hidden = nodes.length === 0;
    if (asked && this.askReveal) {
      this.askReveal = false;
      // The whole ask, its question box with it: under FOR YOU the
      // Blueprint can start low enough that only its title shows.
      this.revealWhole(this.stage.querySelector<HTMLElement>('.plan-research__ask'));
    }
    if (this.runningReveal) {
      this.runningReveal = false;
      this.revealTop(this.head);
    }
    if (!asked && this.resultReveal) {
      this.resultReveal = false;
      this.revealTop(this.stage.querySelector<HTMLElement>('.plan-research__result'));
    }
    if (onResult !== null) {
      const card = this.stage.querySelector<HTMLElement>('.plan-research__result');
      if (card !== null && card.dataset['run'] === onResult.dataset['run'] && focused !== null && this.focusOn(focused)) return;
      if (card !== null) card.focus({ preventScroll: true });
      else this.focusInItsPlace();
    } else if (onLine !== null) {
      const same = this.stage.querySelector<HTMLElement>(`.${onLine}`);
      if (same !== null) same.focus({ preventScroll: true });
      else this.focusInItsPlace();
    } else if (focused !== null && !this.focusOn(focused)) this.focusInItsPlace();
  }

  /** Bring the top of a panel clear of the command bar (measured, not
   * assumed: it is taller on phones) and into the viewport. */
  private revealTop(element: HTMLElement | null): void {
    if (element === null || this.disposed) return;
    const bar = document.querySelector<HTMLElement>('.command-bar') ?? document.getElementById('command-bar');
    const clear = (bar === null ? 0 : bar.getBoundingClientRect().bottom) + 12;
    const top = element.getBoundingClientRect().top;
    if (top < clear || top > window.innerHeight - 48) {
      scrollNodeBy(element, top - clear);
    }
  }

  /** Bring a whole panel into view below the command bar, measured rather
   * than assumed: when it fits, align its top to the bar if it sits above
   * it, or its bottom to the viewport if it runs past it; when it is taller
   * than the space, align its top. */
  private revealWhole(element: HTMLElement | null): void {
    if (element === null || this.disposed) return;
    const bar = document.querySelector<HTMLElement>('.command-bar') ?? document.getElementById('command-bar');
    const clear = (bar === null ? 0 : bar.getBoundingClientRect().bottom) + 12;
    const pad = 12;
    const viewport = window.innerHeight;
    const rect = element.getBoundingClientRect();
    const available = viewport - clear - pad;
    if (rect.height === 0) return;
    let delta = 0;
    if (rect.height > available || rect.top < clear) delta = rect.top - clear;
    else if (rect.bottom > viewport - pad) delta = rect.bottom - (viewport - pad);
    if (rect.height <= available && rect.top - delta < clear) delta = rect.top - clear;
    if (Math.abs(delta) > 0.5) scrollNodeBy(element, delta);
  }

  private focusOn(focus: string): boolean {
    const target = [this.head, this.stage].map((root) => root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focus)}"]`)).find((found): found is HTMLElement => found !== null) ?? null;
    target?.focus({ preventScroll: true });
    return target !== null;
  }

  private focusInItsPlace(): void {
    const target = this.stage.querySelector<HTMLElement>(IN_ITS_PLACE) ?? this.head.querySelector<HTMLElement>('button') ?? this.stage;
    target?.focus({ preventScroll: true });
  }

  private unseen(): void {
    this.unseenUntil = Date.now() + RESEARCH_SEEN_MS;
    this.later(RESEARCH_SEEN_MS, () => { this.draw(); });
  }

  private pressable(): boolean {
    return this.busy === null && this.leaving === null && Date.now() >= this.unseenUntil;
  }

  private drawHead(view: ResearchView, running: readonly PlanResearchRun[]): HTMLElement[] {
    if (running.length === 0) return [];
    const nodes: HTMLElement[] = [];
    for (const run of running) {
      const chip = el('span', 'pp-chip pp-chip--work plan-research__chip', workingWords(run));
      chip.id = `plan-research-working-${run.id}`;
      const stopping = this.stopping.has(run.id);
      const stop = button('pp-btn pp-btn--secondary plan-research__stop', stopping ? 'Stopping…' : 'Stop', `stop:${run.id}`);
      stop.setAttribute('aria-label', stopping ? 'Stopping the Research' : 'Stop the Research');
      holdButton(stop, this.busy !== null || stopping);
      stop.addEventListener('click', () => {
        if (stopping) return;
        const epoch = this.epoch;
        void this.write('stop', async () => {
          await view.actions.stop(run.id);
          if (epoch !== this.epoch) return;
          this.stopping.add(run.id);
          this.say('Stopping the Research.');
        }, null);
      });
      nodes.push(chip, stop);
    }
    return nodes;
  }

  private drawAsk(view: ResearchView, asking: Asking): HTMLElement {
    const box = el('div', 'plan-research__ask');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Research this');
    box.append(el('p', 'plan-research__goes', 'This question goes out to the web'));
    const label = el('label', 'lbl plan-research__label', 'What do you want to find out?');
    const input = el('input', 'pp-input plan-research__input');
    input.type = 'text';
    input.id = 'plan-research-question';
    input.maxLength = RESEARCH_QUESTION_MAX_CHARS;
    input.autocomplete = 'off';
    input.dataset['focus'] = 'question';
    input.value = asking.question;
    label.htmlFor = input.id;
    const hints = el('div', 'plan-research__hints');
    hints.setAttribute('aria-live', 'polite');
    const problem = el('p', 'plan-research__problem');
    problem.setAttribute('role', 'alert');
    const count = el('p', 'plan-research__count');
    box.append(label, input, hints, problem, count);
    box.append(el('p', 'plan-research__fine', `Only these words go to the web: the researcher never sees the plan, your notes or your repository. ${researchCostWords(view.researchSearch)}`));
    const acts = el('div', 'plan-research__acts');
    const start = button('pp-btn plan-research__start', 'Start', 'research-start');
    const not = button('pp-btn pp-btn--secondary plan-research__not', 'Not now', 'research-not');
    acts.append(start, not);
    box.append(acts);
    const update = (): void => {
      const text = input.value;
      asking.question = text;
      const hintList = researchHintsFor(text, view.plan.name, this.latestDocument()?.document ?? null, view.questions);
      hints.replaceChildren(...hintList.map((hint) => el('p', `plan-research__hint plan-research__hint--${hint.kind}`, hint.words)));
      hints.hidden = hintList.length === 0;
      const wrong = questionProblem(text);
      problem.textContent = wrong ?? '';
      problem.hidden = wrong === null;
      count.textContent = `${text.trim().length} of ${RESEARCH_QUESTION_MAX_CHARS} characters`;
      holdButton(start, this.busy !== null || wrong !== null);
    };
    input.addEventListener('input', update);
    update();
    const close = (): void => {
      if (this.busy !== null) return;
      this.asking = null;
      this.status = '';
      this.draw();
      asking.returnFocus?.();
    };
    not.addEventListener('click', close);
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        if (questionProblem(input.value) === null) start.click();
      }
    });
    start.addEventListener('click', () => {
      if (this.busy !== null) return;
      const wrong = questionProblem(input.value);
      if (wrong !== null) {
        problem.textContent = wrong;
        problem.hidden = false;
        input.focus();
        return;
      }
      const epoch = this.epoch;
      const question = input.value;
      void this.write('start', async () => {
        await view.actions.start(question, asking.about);
        if (epoch !== this.epoch) return;
        this.asking = null;
        this.status = '';
        this.ended = null;
        const started = this.view?.research.find((run) => run.running);
        if (started !== undefined) this.say(`Research started. ${workingWords(started)}.`);
      }, 'first-stop');
    });
    if (this.status !== '') box.append(this.statusLine());
    return box;
  }

  private drawResult(view: ResearchView, run: PlanResearchRun): HTMLElement {
    const result = run.result!;
    const stage = el('div', 'plan-deck__stage plan-research__stack');
    const card = el('div', 'plan-deck__card plan-research__card plan-research__result');
    card.tabIndex = -1;
    card.dataset['run'] = run.id;
    card.setAttribute('role', 'group');
    card.setAttribute('aria-label', `Research result. ${foundWords(result.found)}. ${result.answer}`);
    const head = el('div', 'plan-deck__head');
    head.append(el('span', 'lbl', 'Research'));
    const chips = el('span', 'plan-research__chips');
    chips.append(el('span', `pp-chip plan-research__found plan-research__found--${result.found}`, foundWords(result.found)));
    head.append(chips);
    const long = result.answer.length > LONG_ANSWER ? ' plan-research__answer--long' : '';
    card.append(head, el('p', `plan-deck__question plan-research__answer${long}`, result.answer));
    if (result.facts.length > 0) {
      const facts = el('ul', 'plan-research__facts');
      for (const fact of result.facts) {
        const item = el('li', 'plan-research__fact');
        item.append(el('p', 'plan-research__says', fact.says));
        item.append(el('blockquote', 'plan-research__quote', fact.quote));
        const from = el('p', 'plan-research__from');
        const link = el('a', 'plan-research__source');
        link.href = fact.source.url;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = `${fact.source.site}${fact.source.title === null ? '' : ` · ${fact.source.title}`}`;
        from.append('Source: ', link);
        item.append(from);
        if (view.plan.status === 'planning' && result.shotList !== undefined && result.shotList.url === fact.source.url) {
          const filmButton = button('pp-btn pp-btn--secondary plan-research__filmbtn', 'Show me how it looks', `film:${run.id}`);
          filmButton.addEventListener('click', () => {
            if (this.busy !== null) return;
            this.confirming = {
              run: run.id, sourceUrl: fact.source.url, url: fact.source.url, kind: 'stills', steps: result.shotList!.steps,
              returnFocus: () => { this.stage.querySelector<HTMLElement>(`.plan-research__filmbtn[data-focus="film:${CSS.escape(run.id)}"]`)?.focus({ preventScroll: true }); },
            };
            this.filmProblem = '';
            this.filmStatus = '';
            this.status = '';
            this.draw();
            this.revealWhole(this.stage.querySelector<HTMLElement>('.plan-research__filmconfirm'));
            this.stage.querySelector<HTMLInputElement>('.plan-research__filmaddress')?.focus({ preventScroll: true });
          });
          item.append(filmButton);
        }
        facts.append(item);
      }
      card.append(facts);
    }
    const runFilms = (view.films ?? []).filter((film) => film.run === run.id && !this.putAwayFilms.has(film.id));
    const filmArea = this.drawFilmArea(view, run, runFilms);
    if (filmArea !== null) card.append(filmArea);
    if (result.options.length > 0) {
      card.append(el('p', 'lbl plan-research__options-head', 'What it would mean for this plan\'s question'));
      const options = el('ul', 'plan-research__options');
      for (const option of result.options) {
        const item = el('li', 'plan-research__option');
        item.append(el('b', '', option.label), el('span', 'plan-research__why', option.why));
        options.append(item);
      }
      card.append(options);
    }
    const searched = queriesWords(run.queries);
    if (searched !== null) card.append(el('p', 'plan-research__queries', searched));
    if (view.plan.status !== 'planning') {
      card.append(el('p', 'plan-research__room', 'This plan is archived: nothing changes now.'));
      stage.append(card);
      return stage;
    }
    const room = researchNoRoomWords(view.notes);
    const held = !this.pressable();
    const acts = el('div', 'plan-research__acts');
    let send: HTMLButtonElement | null = null;
    if (room !== null) {
      card.append(el('p', 'plan-research__room', room));
      const toNotes = button('pp-btn plan-research__to-tray', 'Go to your notes', 'to-notes');
      toNotes.addEventListener('click', () => { view.actions.showNotes(); });
      acts.append(toNotes);
    } else {
      send = button('pp-btn plan-research__send', `Send to ${PLANNER_NAME}`, `send:${run.id}`);
      send.setAttribute('aria-keyshortcuts', '1');
      holdButton(send, held);
      send.addEventListener('click', () => { if (this.pressable()) this.sort(view, run, 'note', card); });
      acts.append(send);
    }
    const drop = button('pp-btn pp-btn--secondary plan-research__drop', 'Drop', `drop:${run.id}`);
    drop.setAttribute('aria-keyshortcuts', '2');
    holdButton(drop, held);
    drop.addEventListener('click', () => { if (this.pressable()) this.sort(view, run, 'dropped', card); });
    acts.append(drop, el('span', 'plan-research__keys', send === null ? 'Key: 2 drops' : 'Keys: 1 sends, 2 drops'));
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

  private drawFilmArea(view: ResearchView, run: PlanResearchRun, films: readonly PlanFilmRun[]): HTMLElement | null {
    const confirming = this.confirming !== null && this.confirming.run === run.id ? this.confirming : null;
    if (confirming === null && films.length === 0) return null;
    const area = el('div', 'plan-research__filmarea');
    if (confirming !== null) area.append(this.drawFilmConfirm(view, confirming));
    for (const film of films) area.append(this.drawFilm(view, film));
    return area;
  }

  private drawFilmConfirm(view: ResearchView, draft: FilmConfirm): HTMLElement {
    const box = el('div', 'plan-research__filmconfirm');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', 'Show me how it looks');
    const goes = el('p', 'plan-research__filmgoes');
    const label = el('label', 'lbl plan-research__label', 'Address');
    const input = el('input', 'pp-input plan-research__filmaddress');
    input.type = 'text';
    input.id = `plan-research-film-address-${draft.run}`;
    input.maxLength = 500;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.dataset['focus'] = 'film-address';
    input.value = draft.url;
    label.htmlFor = input.id;
    const local = el('p', 'plan-research__filmlocal');
    local.hidden = true;
    const stepsLabel = el('p', 'lbl plan-research__label', 'Steps');
    const steps = el('ol', 'plan-research__filmsteps');
    for (const line of filmStepsWords(draft.steps)) steps.append(el('li', '', line));
    const kinds = el('fieldset', 'plan-research__filmkinds');
    kinds.append(el('legend', 'lbl plan-research__label', 'What to film'));
    const radioName = `plan-research-film-kind-${draft.run}`;
    const choices: { readonly kind: FilmKind; readonly text: string }[] = [
      { kind: 'stills', text: 'Stills at desktop and phone width' },
      { kind: 'clip', text: 'One short clip' },
    ];
    const radios: HTMLInputElement[] = [];
    for (const choice of choices) {
      const row = el('label', 'plan-research__filmkind');
      const radio = el('input', 'plan-research__filmradio');
      radio.type = 'radio';
      radio.name = radioName;
      radio.value = choice.kind;
      radio.checked = draft.kind === choice.kind;
      radio.addEventListener('change', () => { if (radio.checked) draft.kind = choice.kind; });
      radios.push(radio);
      row.append(radio, el('span', '', choice.text));
      kinds.append(row);
    }
    const fine = el('p', 'plan-research__fine', 'GC films it with no sign-in or stored cookies. It stops at 2 minutes, 50 MB (10 MB a picture or clip) or 12 page loads, and keeps nothing if it stops.');
    const problem = el('p', 'plan-research__filmproblem');
    problem.setAttribute('role', 'alert');
    const acts = el('div', 'plan-research__acts');
    const start = button('pp-btn plan-research__filmstart', 'Start', `film-start:${draft.run}`);
    const not = button('pp-btn pp-btn--secondary plan-research__filmnot', 'Not now', `film-not:${draft.run}`);
    acts.append(start, not);
    box.append(goes, label, input, local, stepsLabel, steps, kinds, fine, problem, acts);
    const update = (): void => {
      draft.url = input.value;
      for (const radio of radios) if (radio.checked) draft.kind = radio.value as FilmKind;
      const trimmed = input.value.trim();
      goes.textContent = trimmed === '' ? 'This opens the address in GC\'s own browser, with no sign-in.' : filmOpensLine(trimmed);
      const localWords = trimmed === '' ? null : filmLocalNotice(trimmed);
      local.textContent = localWords ?? '';
      local.hidden = localWords === null;
      const wrong = filmAddressProblem(input.value);
      problem.textContent = this.filmProblem !== '' ? this.filmProblem : wrong ?? '';
      problem.hidden = problem.textContent === '';
      holdButton(start, this.busy !== null || wrong !== null);
      if (box.isConnected) this.revealWhole(box);
    };
    input.addEventListener('input', () => { this.filmProblem = ''; update(); });
    for (const radio of radios) radio.addEventListener('change', () => { update(); });
    update();
    const close = (): void => {
      if (this.busy !== null) return;
      this.confirming = null;
      this.filmProblem = '';
      this.draw();
      draft.returnFocus?.();
    };
    not.addEventListener('click', close);
    box.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      close();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        if (filmAddressProblem(input.value) === null) start.click();
      }
    });
    start.addEventListener('click', () => {
      if (this.busy !== null) return;
      const wrong = filmAddressProblem(draft.url);
      if (wrong !== null) {
        this.filmProblem = wrong;
        update();
        input.focus();
        return;
      }
      const epoch = this.epoch;
      this.busy = 'film';
      this.filmProblem = '';
      this.status = '';
      this.draw();
      void view.actions.film(draft.run, draft.url.trim(), draft.kind).then(() => {
        if (epoch !== this.epoch) return;
        this.busy = null;
        this.confirming = null;
        this.filmProblem = '';
        this.filmStatus = '';
        this.draw();
        this.say('Filming started.');
      }, (error: unknown) => {
        if (epoch !== this.epoch) return;
        this.busy = null;
        this.filmProblem = researchRefusal(error);
        this.draw();
        this.stage.querySelector<HTMLInputElement>('.plan-research__filmaddress')?.focus({ preventScroll: true });
      });
    });
    return box;
  }

  private drawFilm(view: ResearchView, film: PlanFilmRun): HTMLElement {
    const row = el('div', `plan-research__film plan-research__film--${film.state}`);
    row.dataset['film'] = film.id;
    if (film.running) {
      const head = el('div', 'plan-research__filmhead');
      head.append(el('span', 'pp-chip pp-chip--work plan-research__filmchip', filmWorkingWords()));
      const stopping = this.stoppingFilms.has(film.id);
      const stop = button('pp-btn pp-btn--secondary plan-research__filmstop', stopping ? 'Stopping…' : 'Stop', `film-stop:${film.id}`);
      stop.setAttribute('aria-label', stopping ? 'Stopping the filming' : 'Stop filming');
      holdButton(stop, this.busy !== null || stopping);
      stop.addEventListener('click', () => {
        if (stopping || this.busy !== null) return;
        const epoch = this.epoch;
        this.busy = 'stop-film';
        this.filmStatus = '';
        this.draw();
        void view.actions.stopFilm(film.id).then(() => {
          if (epoch !== this.epoch) return;
          this.busy = null;
          this.stoppingFilms.add(film.id);
          this.draw();
          this.say('Stopping the filming.');
        }, (error: unknown) => {
          if (epoch !== this.epoch) return;
          this.busy = null;
          this.filmStatus = researchRefusal(error);
          this.draw();
        });
      });
      head.append(stop);
      row.append(head, el('p', 'plan-research__filmaddr', `Filming ${film.url} in GC's own browser.`));
      if (film.local) row.append(el('p', 'plan-research__filmlocal', filmLocalNotice(film.url) ?? ''));
      return row;
    }
    if (film.state === 'done') {
      const label = filmLabel(film.site, film.endedAt ?? film.startedAt);
      row.append(el('p', 'plan-research__filmhead plan-research__filmlabel', label));
      const addr = el('p', 'plan-research__filmaddr');
      const link = el('a', 'plan-research__filmlink');
      link.href = film.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = film.url;
      addr.append('From ', link);
      row.append(addr);
      if (view.figure !== undefined && film.pictures.length > 0) row.append(view.figure(`research-film:${film.id}`, film.pictures, label));
      if (film.local) row.append(el('p', 'plan-research__filmlocal', filmLocalNotice(film.url) ?? ''));
      return row;
    }
    const trouble = filmTroubleWords(film, view.plan.status === 'planning');
    row.append(el('p', 'plan-research__filmtrouble', trouble ?? 'Filming stopped.'));
    const away = button('pp-btn pp-btn--secondary plan-research__filmaway', 'Put away', `film-away:${film.id}`);
    away.addEventListener('click', () => {
      this.putAwayFilms.add(film.id);
      this.draw();
      this.focusInItsPlace();
    });
    row.append(away);
    return row;
  }

  private drawEnd(view: ResearchView, _run: PlanResearchRun): HTMLElement {
    const kept = view.research.filter((candidate) => candidate.sorted?.how === 'note').length;
    const dropped = view.research.filter((candidate) => candidate.sorted?.how === 'dropped').length;
    const box = el('div', 'plan-research__end');
    box.tabIndex = -1;
    const words = [kept > 0 ? `${kept} ${WITH_YOUR_NOTES.toLowerCase()}` : null, dropped > 0 ? `${dropped} dropped` : null].filter((part): part is string => part !== null).join(' · ');
    box.append(el('b', '', 'Research: all sorted'), el('span', '', words));
    const toNotes = kept > 0;
    const away = button(toNotes ? 'pp-btn plan-research__away plan-research__to-notes' : 'pp-btn pp-btn--secondary plan-research__away', toNotes ? 'Go to your notes' : 'Put away', 'research-away');
    away.addEventListener('click', () => {
      this.ended = null;
      this.draw();
      if (toNotes) view.actions.showNotes();
      else this.focusInItsPlace();
    });
    box.append(away);
    return box;
  }

  private drawTrouble(view: ResearchView, run: PlanResearchRun): HTMLElement | null {
    const open = view.plan.status === 'planning';
    const said = troubleWords(run, open);
    const byYou = run.state === 'stopped' && run.detail === null;
    if (said === null && !byYou) return null;
    const kind = said === null ? ' plan-research__trouble--stopped' : run.state === 'stopped' ? ' plan-research__trouble--stopped' : '';
    const box = el('div', `plan-research__trouble${kind}`);
    box.tabIndex = -1;
    if (said !== null) box.append(el('p', '', said));
    if (byYou) box.append(el('p', '', 'Research stopped when you pressed Stop.'));
    const searched = queriesWords(run.queries);
    if (searched !== null) box.append(el('p', 'plan-research__queries', searched));
    const away = button('pp-btn pp-btn--secondary plan-research__away', 'Put away', `away:${run.id}`);
    away.addEventListener('click', () => {
      this.putAway.add(run.id);
      this.draw();
      this.focusInItsPlace();
    });
    box.append(away);
    return box;
  }

  private statusLine(): HTMLElement {
    const said = el('p', 'plan-research__status', this.status);
    said.setAttribute('role', 'alert');
    return said;
  }

  private filmStatusLine(): HTMLElement {
    const said = el('p', 'plan-research__filmstatus', this.filmStatus);
    said.setAttribute('role', 'alert');
    return said;
  }

  private async write(what: string, run: () => Promise<void>, then: 'first-stop' | null): Promise<void> {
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
      if (epoch === this.epoch) this.status = researchRefusal(error);
    } finally {
      if (epoch === this.epoch) {
        this.busy = null;
        this.draw();
      }
    }
    if (done && epoch === this.epoch) {
      if (then === 'first-stop') this.head.querySelector<HTMLElement>('.plan-research__stop')?.focus({ preventScroll: true });
      else this.focusInItsPlace();
    }
  }

  private sort(view: ResearchView, run: PlanResearchRun, how: 'note' | 'dropped', card: HTMLElement): void {
    if (this.confirming?.run === run.id) {
      this.confirming = null;
      this.filmProblem = '';
    }
    const epoch = this.epoch;
    this.busy = run.id;
    this.status = '';
    const hadFocus = card.contains(document.activeElement);
    for (const control of card.querySelectorAll<HTMLButtonElement>('button')) holdButton(control, true);
    this.leaving = card;
    view.actions.sort(run.id, how).then(() => {
      if (epoch !== this.epoch) return;
      card.dataset['gone'] = 'here';
      this.ended = run.id;
      this.fly(card, how, hadFocus);
    }, (error: unknown) => {
      if (epoch !== this.epoch) return;
      this.busy = null;
      this.leaving = null;
      this.status = researchRefusal(error);
      this.draw();
      if (!this.stage.contains(document.activeElement)) this.stage.querySelector<HTMLElement>('.plan-research__result')?.focus({ preventScroll: true });
    });
  }

  private fly(card: HTMLElement, how: 'note' | 'dropped', hadFocus: boolean): void {
    const done = (): void => {
      this.busy = null;
      this.leaving = null;
      this.draw();
      const next = this.stage.querySelector<HTMLElement>('.plan-research__result');
      if (next === null) {
        const end = this.stage.querySelector<HTMLElement>('.plan-research__end');
        if (end !== null) this.say(`${end.querySelector('b')?.textContent ?? ''}. ${end.querySelector('span')?.textContent ?? ''}.`);
      }
      if (hadFocus || this.lostFocus) {
        this.lostFocus = false;
        const target = next ?? this.stage.querySelector<HTMLElement>('.plan-research__end .plan-research__away');
        if (target !== null) target.focus({ preventScroll: true });
        else this.focusInItsPlace();
      }
    };
    if (reducedMotion() || !card.isConnected) {
      done();
      return;
    }
    const stamp = el('div', `plan-deck__stamp plan-research__stamp plan-research__stamp--${how}`);
    if (how === 'note') {
      const [first, rest] = WITH_YOUR_NOTES.split(', ') as [string, string];
      stamp.append(el('span', 'plan-research__stamp-line', `${first},`), el('span', 'plan-research__stamp-line plan-research__stamp-sub', ` ${rest}`));
    } else stamp.textContent = 'Dropped';
    stamp.setAttribute('aria-hidden', 'true');
    card.setAttribute('inert', '');
    card.append(stamp);
    this.later(RESEARCH_STAMP_MS, () => {
      card.classList.add(how === 'note' ? 'plan-deck__card--fly-right' : 'plan-deck__card--fly-left');
      this.later(RESEARCH_FLY_MS, done);
    });
  }

  private elsewhere(card: HTMLElement, how: 'note' | 'dropped'): void {
    card.dataset['gone'] = 'elsewhere';
    this.leaving = card;
    this.status = '';
    for (const control of card.querySelectorAll<HTMLButtonElement>('button')) holdButton(control, true);
    const stamp = el('div', `plan-deck__stamp plan-research__stamp plan-research__stamp--${how} plan-research__stamp--elsewhere`);
    stamp.append(
      el('span', 'plan-research__stamp-line', how === 'note' ? 'With your notes' : 'Dropped'),
      el('span', 'plan-research__stamp-line plan-research__stamp-sub', 'sorted in another window'),
    );
    stamp.setAttribute('aria-hidden', 'true');
    card.append(stamp);
    this.say('This one was sorted in another window. The next one comes in a moment.');
    this.later(RESEARCH_ELSEWHERE_MS, () => {
      this.leaving = null;
      this.unseen();
      this.draw();
    });
  }
}

export { PLAN_RESEARCH_ID, cardResearchQuestion };

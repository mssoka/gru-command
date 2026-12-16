/**
 * The waves view (#693 phase 3, docs/PLAN-ROOM.md "The waves"): the build
 * plan drawn in How it works' look, above it on the Blueprint page.
 *
 * - **Approve** at the top, once, while heists are left to hand over: the
 *   one sentence that says what GC does, the ticks that hold heists back
 *   (and what goes with them, said before the owner presses), why it waits
 *   while it can't be pressed, and each refusal in its own words with the
 *   next step.
 * - **The waves**: columns "First", "Then", "Last", a card per heist with
 *   what it builds in the requirements' words and why it waits; lines join
 *   a heist to what it waits for, through the gaps and under the columns,
 *   never across a card. On a phone, one column read top to bottom, the
 *   "After … is merged" words carrying the waits.
 * - **A card's row** says what the heist is now once it is handed over
 *   (the server's words, in the board's colours), the tick before. The row
 *   keeps its height, so nothing moves when a status changes.
 * - **Tapping a card** opens its panel: goal, done when, requirements, its
 *   steps (a tap opens the step in How it works), what it waits for and
 *   what waits for it, and Ask Margo about it.
 *
 * The rules are ../lib/plan-waves.ts, pure and tested on their own.
 */

import '../styles/plan-flow.css';
import '../styles/plan-waves.css';
import type { BlueprintDocument, BuildHeist, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { buildHolds, holdWords, joinNames, markdownWithoutHeadings, type BuildHold } from '../../../src/plans/build-plan.js';
import type { HeistStatus } from '../../../src/plans/build-status-types.js';
import { renderMarkdown } from '../lib/markdown.js';
import { PlanClientError, type PlanBuildJson, type PlanBuildLimitJson, type PlanHandover } from '../lib/plan-client.js';
import { PLANNER_NAME, PLAN_MESSAGE_MAX_CHARS } from '../lib/plan-deck.js';
import {
  WAVES_TOGETHER_NOTE,
  WAVE_TONES,
  approveSentence,
  approveWait,
  approvedBeforeWords,
  blockedTicks,
  canTick,
  firstTicks,
  heistSteps,
  heldHeists,
  keptTicks,
  leftOutWords,
  linesBottom,
  roundedPath,
  tick,
  untick,
  waitLines,
  waitingFor,
  waveColumns,
  type CardBox,
  type Handovers,
  type WaveCard,
} from '../lib/plan-waves.js';
import type { BlueprintPart, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { el } from './dom.js';
import { NewRepoBlock, withCommands } from './plan-new-repo.js';

const PHONE = '(max-width: 640px)';
const SVG = 'http://www.w3.org/2000/svg';
const PANEL_ID = 'plan-waves-panel';

/** A refusal of the approval, shown next to the button until the owner
 * ticks or presses again. */
interface Refusal {
  readonly code: string;
  readonly words: string;
  /** The question to answer, for a heist an answer holds back. */
  readonly card: string | null;
}

/** Ask Margo, kept from one draw to the next with what the owner typed. */
interface Talk {
  readonly key: string;
  readonly wrap: HTMLElement;
  readonly box: HTMLTextAreaElement;
  readonly ask: HTMLButtonElement;
  readonly status: HTMLElement;
}

/** What each heist is now, by key; empty before the status function. */
function statuses(build: PlanBuildJson | null | undefined): ReadonlyMap<string, HeistStatus> {
  return new Map((build?.status?.heists ?? []).map((status) => [status.key, status]));
}

/** How each heist stands against what was handed over, by key. */
function handoversOf(build: PlanBuildJson | null | undefined): Handovers {
  return new Map((build?.heists ?? []).map((heist) => [heist.key, heist.handover]));
}

/** What moves onto each heist's new entry when it is ticked again. */
function movesOf(build: PlanBuildJson | null | undefined): ReadonlyMap<string, readonly string[]> {
  return new Map((build?.heists ?? []).map((heist) => [heist.key, heist.moves]));
}

/** The owner's ticks and copy choice hold while the build plan and what
 * was handed over stay as they were. */
function choiceKey(build: PlanBuildJson): string {
  return `${build.sha256 ?? ''}|${build.approvals.length}|${build.heists.map((heist) => `${heist.key}:${heist.handover}`).join(',')}`;
}

/** The tick on a card, by how its heist stands: what it says, and what it
 * says to a screen reader. */
const TICK_WORDS: Readonly<Record<Exclude<PlanHandover, 'handed-over'>, { readonly label: string; readonly aria: (title: string) => string }>> = {
  new: { label: 'Build it now', aria: (title) => `Build ${title} now` },
  changed: { label: 'Build the new version', aria: (title) => `Build ${title} as it reads now, in place of the version you approved` },
  started: { label: 'Build it again after', aria: (title) => `Build ${title} again as it reads now, after the version being built` },
  failed: { label: 'Try it again', aria: (title) => `Hand ${title} over again` },
};

/** On a card approved before, how it stands against this version. */
function handoverNote(handover: PlanHandover, status: HeistStatus | undefined): string | null {
  switch (handover) {
    case 'changed': return 'Changed since you approved it.';
    case 'started': return 'Changed since it started: the version being built finishes as you approved it.';
    case 'failed': return status?.reason ?? 'It stopped.';
    default: return null;
  }
}

function isPhone(): boolean {
  return typeof matchMedia === 'function' && matchMedia(PHONE).matches;
}

function reducedMotion(): boolean {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function button(className: string, text: string, focus: string): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  node.dataset['focus'] = focus;
  return node;
}

class WavesView implements BlueprintPartHandle {
  private readonly root = el('div', 'plan-waves');
  private view: BlueprintView | null = null;
  private disposed = false;
  /** The owner's ticks, for the build plan they were made on. */
  private ticks: ReadonlySet<string> | null = null;
  private copyChoice: boolean | null = null;
  private choiceFor: string | null = null;
  private approving = false;
  private refusal: Refusal | null = null;
  private approved: string | null = null;
  /** The repository GC creates first, for a plan that has none. */
  private newRepo: NewRepoBlock | null = null;
  private open: string | null = null;
  private talk: Talk | null = null;
  private readonly drafts = new Map<string, string>();
  private grid: HTMLElement | null = null;
  private svg: SVGSVGElement | null = null;
  private frame: HTMLElement | null = null;
  private resize: ResizeObserver | null = null;
  /** The large view: the waves over the whole page, in a modal dialog. */
  private layer: HTMLDialogElement | null = null;
  /** Holds the waves' place on the Blueprint while the large view is up. */
  private readonly away = el('div', 'plan-waves__away');
  private readonly media: MediaQueryList | null = typeof matchMedia === 'function' ? matchMedia(PHONE) : null;
  private readonly onMedia = (): void => this.placeLines();

  constructor(private readonly mount: HTMLElement) {
    mount.replaceChildren(this.root);
    this.media?.addEventListener?.('change', this.onMedia);
  }

  update(view: BlueprintView): void {
    if (this.disposed) return;
    this.view = view;
    this.draw();
  }

  dispose(): void {
    if (this.layer !== null) this.closeLarge(false);
    this.disposed = true;
    this.newRepo?.dispose();
    this.resize?.disconnect();
    this.resize = null;
    this.media?.removeEventListener?.('change', this.onMedia);
  }

  // ── What the view says ──

  private doc(): (BlueprintDocument & { readonly build: BuildPlan }) | null {
    const blueprint = this.view?.blueprint;
    if (blueprint?.format !== 2 || blueprint.document.build === null) return null;
    return blueprint.document as BlueprintDocument & { readonly build: BuildPlan };
  }

  /** The version shown is the one GC builds from: the latest, of a plan
   * still being planned. */
  private live(): boolean {
    const view = this.view;
    return view !== null && view.latest === undefined && view.plan.status === 'planning';
  }

  /** Approve can be shown: the live version, a page that hands over, and
   * GC's build view of it read. */
  private approvable(): boolean {
    const view = this.view;
    return this.live() && view?.actions.approveBuild !== undefined && view.build !== null && view.build !== undefined && view.build.sha256 !== null;
  }

  private holds(doc: BlueprintDocument): readonly BuildHold[] {
    return this.live() ? buildHolds(doc, this.view!.questions) : [];
  }

  /** Everything the cards and Approve say, from GC's build view and the
   * owner's choices. The ticks are the owner's, on the build plan they were
   * made on, less what can't be ticked since; the first ticks otherwise. */
  private facts(doc: BlueprintDocument & { readonly build: BuildPlan }): Facts {
    const view = this.view!;
    const buildView = view.build ?? null;
    const live = this.live();
    const handovers = handoversOf(buildView);
    const holds = this.holds(doc);
    const limits = live ? buildView?.limits ?? [] : [];
    const blocked = blockedTicks(doc.build, heldHeists(holds, limits), handovers);
    const fresh = buildView === null || this.choiceFor !== choiceKey(buildView);
    const ticked = fresh || this.ticks === null ? firstTicks(doc.build, blocked, handovers) : keptTicks(doc.build, this.ticks, handovers, blocked);
    const copyLimit = limits.find((limit) => limit.kind === 'blueprint')?.words ?? null;
    const copyCurrent = buildView?.blueprintFile.current ?? true;
    const copy = !copyCurrent && copyLimit === null && (fresh || this.copyChoice === null ? true : this.copyChoice);
    const cancels = live ? (buildView?.dropped ?? []).filter((heist) => !heist.started).map((heist) => heist.title) : [];
    const ticking = this.approvable() && (doc.build.heists.some((heist) => canTick(handovers, heist.key)) || (!copyCurrent && copyLimit === null) || cancels.length > 0);
    return { handovers, moves: movesOf(buildView), status: statuses(buildView), holds, limits, blocked, ticked, copy, copyLimit, copyCurrent, cancels, ticking };
  }

  /** The owner's choices are made on what is drawn now. */
  private choose(ticks: ReadonlySet<string>, copy: boolean | null): void {
    const buildView = this.view?.build;
    this.ticks = ticks;
    this.copyChoice = copy;
    this.choiceFor = buildView === null || buildView === undefined ? null : choiceKey(buildView);
    this.refusal = null;
    this.draw();
  }

  // ── Drawing ──

  private draw(): void {
    const view = this.view;
    const doc = this.doc();
    if (view === null || this.disposed) return;
    if (doc === null) {
      this.root.replaceChildren();
      return;
    }
    const active = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement : null;
    const keep = active !== null && this.talk?.wrap.contains(active) === true ? active : null;
    const focusKey = keep === null ? active?.dataset['focus'] ?? null : null;
    const scrollLeft = this.frame?.scrollLeft ?? 0;

    const build = doc.build;
    const facts = this.facts(doc);
    if (this.open !== null && !build.heists.some((heist) => heist.key === this.open)) this.closePanel(false);

    this.root.classList.toggle('is-large', this.layer !== null);
    this.root.classList.toggle('is-open', this.open !== null);
    const nodes: HTMLElement[] = [this.drawHead(doc, view)];
    if (facts.ticking) nodes.push(this.drawApprove(doc, facts));
    else if (this.approved !== null) nodes.push(this.drawApproved());
    nodes.push(this.drawWaves(doc, facts));
    if (this.live() && (view.build?.dropped.length ?? 0) > 0) nodes.push(this.drawDropped(view.build!, facts));
    nodes.push(el('p', 'plan-waves__note', WAVES_TOGETHER_NOTE));
    if (this.open !== null) nodes.push(this.drawPanel(doc, this.open, facts));
    this.root.replaceChildren(...nodes);

    if (this.frame !== null) this.frame.scrollLeft = scrollLeft;
    if (keep !== null) keep.focus({ preventScroll: true });
    else if (focusKey !== null) {
      const again = this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focusKey)}"]`);
      (again ?? this.root.querySelector<HTMLElement>('[data-focus="head"]'))?.focus({ preventScroll: true });
    }
    this.placeLines();
  }

  private drawHead(doc: BlueprintDocument, view: BlueprintView): HTMLElement {
    const head = el('div', 'plan-waves__head');
    const title = el('h3', 'plan-waves__title', 'Build plan');
    title.id = 'plan-waves-title';
    title.tabIndex = -1;
    title.dataset['focus'] = 'head';
    head.append(title);
    const summary = view.latest === undefined ? view.build?.status?.summary : undefined;
    if (summary !== undefined && summary.started) head.append(el('span', 'pp-chip plan-waves__sum', `${summary.merged} of ${summary.total} merged`));
    else if (doc.shape === 'drafting') head.append(el('span', 'plan-waves__state', `A draft: ${PLANNER_NAME} can still change it until you agree the Blueprint.`));
    head.append(el('span', 'plan-waves__spacer'));
    if (this.layer === null) {
      const large = button('plan-flow__btn plan-waves__large', '', 'large');
      large.append(el('span', 'plan-waves__glyph', '⤢'), ' See it large');
      large.addEventListener('click', () => this.openLarge());
      head.append(large);
    } else {
      const close = button('plan-flow__btn plan-flow__btn--2', 'Close the large view', 'large-close');
      close.addEventListener('click', () => this.closeLarge(true));
      head.append(close);
    }
    return head;
  }

  private drawApprove(doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): HTMLElement {
    const view = this.view!;
    const build = doc.build;
    const buildView = view.build!;
    const open = build.heists.filter((heist) => canTick(f.handovers, heist.key));
    const tickable = open.filter((heist) => !f.blocked.has(heist.key)).length;
    const merged = new Set([...f.status].filter(([, status]) => status.state === 'merged').map(([key]) => key));
    const newRepo = this.newRepoBlock(buildView);
    const wait = approveWait({
      planName: view.plan.name,
      turn: view.turn ?? 'idle',
      agreed: doc.shape === 'agreed',
      repo: buildView.repo,
      ...(newRepo === null ? {} : { newRepo: newRepo.wait() }),
      sameVersion: buildView.revision === view.blueprint.revision,
      ticked: f.ticked.size,
      tickable,
      alsoDoes: f.copy || f.cancels.length > 0,
    });
    const box = el('div', 'plan-waves__approve');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-approve-lead');
    box.classList.toggle('is-ready', wait === null && doc.shape === 'agreed');
    const has = (handover: string): boolean => build.heists.some((heist) => (f.handovers.get(heist.key) ?? 'new') === handover);
    const leadWords = buildView.approvals.length === 0
      ? 'Approve the build plan'
      : has('new')
        ? 'Approve the rest of the build plan'
        : has('changed') || has('started') || f.cancels.length > 0 || (!f.copyCurrent && f.copyLimit === null) ? 'Approve what changed' : 'Try again what stopped';
    const lead = el('p', 'plan-waves__lead', leadWords);
    lead.id = 'plan-waves-approve-lead';
    box.append(lead);
    // Some heists went: what happened, said where Approve is.
    if (this.approved !== null) box.append(this.drawApproved());
    const holds = this.drawHolds(f.holds, f.limits, build);
    if (holds !== null) box.append(holds);
    if (!f.copyCurrent) box.append(this.drawCopy(buildView, f));
    if (newRepo !== null) box.append(newRepo.element);

    const sentence = el('p', 'plan-waves__sentence');
    sentence.id = 'plan-waves-sentence';
    sentence.setAttribute('aria-live', 'polite');
    const repo = buildView.repo ?? newRepo?.choice()?.name ?? null;
    if (repo !== null && doc.shape === 'agreed') {
      sentence.textContent = approveSentence({
        build, ticked: f.ticked, handovers: f.handovers, merged, repo, copy: f.copy, cancels: f.cancels,
      });
    }
    // Held back, a heist says why on its card; approved before, it is said
    // with what this approval means for it.
    const skip = new Set([...build.heists.filter((heist) => (f.handovers.get(heist.key) ?? 'new') !== 'new').map((heist) => heist.key), ...f.blocked.keys()]);
    const later = [...leftOutWords(build, f.ticked, skip), ...approvedBeforeWords(build, f.ticked, f.handovers, f.moves, f.blocked)];
    const left = el('ul', 'plan-waves__left');
    left.setAttribute('aria-live', 'polite');
    for (const line of later) left.append(el('li', '', line));
    box.append(sentence, left);
    const tooMany = f.limits.find((limit) => limit.kind === 'approval');
    if (tooMany !== undefined) box.append(el('p', 'plan-waves__limit', tooMany.words));

    const row = el('div', 'plan-waves__go-row');
    const label = this.approving ? 'Approving…' : f.ticked.size === 0 || f.ticked.size === open.length ? 'Approve' : `Approve ${f.ticked.size} of ${open.length}`;
    const go = button('plan-flow__btn plan-waves__go', label, 'approve');
    const why = el('p', 'plan-waves__why-wait', wait ?? '');
    why.id = 'plan-waves-wait';
    go.setAttribute('aria-describedby', wait === null ? 'plan-waves-sentence' : 'plan-waves-wait');
    if (wait !== null || this.approving) go.setAttribute('aria-disabled', 'true');
    go.addEventListener('click', () => {
      if (go.getAttribute('aria-disabled') === 'true') return;
      void this.approve();
    });
    row.append(go, why);
    box.append(row);
    // The block says why GC could not create the repository, with what to do.
    if (this.refusal !== null && !(newRepo !== null && this.refusal.code === 'build_repository')) box.append(this.drawRefusal(this.refusal));
    return box;
  }

  /** The repository GC creates when the owner approves, for a plan that has
   * none: null for a plan that has one, and on a page or a GC that can't. */
  private newRepoBlock(buildView: PlanBuildJson): NewRepoBlock | null {
    const actions = this.view?.actions;
    const repository = buildView.newRepository;
    if (buildView.repo !== null || repository === undefined || repository === null || actions?.checkRepository === undefined) return null;
    if (this.newRepo === null) {
      const check = actions.checkRepository.bind(actions);
      this.newRepo = new NewRepoBlock({
        check: (name, host) => check(name, host),
        tryAgain: () => void this.approve(),
        changed: () => this.draw(),
      });
    }
    this.newRepo.update(repository, this.approving);
    return this.newRepo;
  }

  /** The Blueprint's copy in the repository: on by default, its place shown;
   * off, and why, when GC says it is too long. */
  private drawCopy(buildView: PlanBuildJson, f: Facts): HTMLElement {
    const wrap = el('div', 'plan-waves__copy');
    const label = el('label', 'plan-waves__tick plan-waves__copy-tick');
    const box = el('input', 'plan-waves__copy-box');
    box.type = 'checkbox';
    box.checked = f.copy;
    box.disabled = this.approving || f.copyLimit !== null;
    box.dataset['focus'] = 'copy';
    box.addEventListener('change', () => this.choose(f.ticked, box.checked));
    label.append(box, el('span', '', `Put the Blueprint in ${buildView.repo ?? 'the repository'} too`));
    const path = el('p', 'plan-waves__path');
    path.id = 'plan-waves-copy-path';
    path.append('at ', el('code', '', buildView.blueprintFile.path), ', for the minions and for you to read there.');
    box.setAttribute('aria-describedby', f.copyLimit === null ? path.id : `${path.id} plan-waves-copy-limit`);
    wrap.append(label, path);
    if (f.copyLimit !== null) {
      const why = el('p', 'plan-waves__limit', f.copyLimit);
      why.id = 'plan-waves-copy-limit';
      wrap.append(why);
    }
    return wrap;
  }

  /** What holds heists back before they can be built: the cards waiting
   * for answers, and what GC says is too large. Null when nothing does. */
  private drawHolds(holds: readonly BuildHold[], limits: readonly PlanBuildLimitJson[], build: BuildPlan): HTMLElement | null {
    const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
    const list = el('ul', 'plan-waves__holds');
    list.setAttribute('aria-label', 'Waiting on you before it can be built');
    for (const hold of holds) {
      const card = this.view!.questions.find((question) => question.key === hold.key);
      const words = holdWords(hold, card?.card.question ?? hold.key, titles);
      const item = el('li', 'plan-waves__hold');
      item.dataset['key'] = hold.key;
      const text = el('p', 'plan-waves__hold-words');
      text.append(el('b', '', words.lead), ' ', words.why);
      item.append(text);
      if (hold.reason === 'waiting' && card !== undefined) {
        const answer = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Answer it', `answer:${hold.key}`);
        answer.addEventListener('click', () => this.view?.actions.openDeckAt(hold.key));
        item.append(answer);
      }
      list.append(item);
    }
    for (const limit of limits) {
      if (limit.kind !== 'heist' && limit.kind !== 'answers' && limit.kind !== 'plan' && limit.kind !== 'setup') continue;
      const item = el('li', 'plan-waves__hold');
      item.dataset['limit'] = limit.kind;
      item.append(el('p', 'plan-waves__hold-words', limit.words));
      const first = limit.kind === 'heist' ? limit.heists.find((key) => titles.has(key)) : undefined;
      if (first !== undefined) {
        const ask = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', `Ask ${PLANNER_NAME} about it`, `limit:${first}`);
        ask.addEventListener('click', () => this.openPanel(first, true));
        item.append(ask);
      }
      list.append(item);
    }
    return list.childElementCount === 0 ? null : list;
  }

  /** Heists handed over before that this version no longer has. */
  private drawDropped(buildView: PlanBuildJson, f: Facts): HTMLElement {
    const box = el('div', 'plan-waves__dropped');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-dropped-title');
    const title = el('p', 'plan-waves__p-label', 'No longer in the plan');
    title.id = 'plan-waves-dropped-title';
    const list = el('ul', 'plan-waves__dropped-list');
    for (const heist of buildView.dropped) {
      const now = f.status.get(heist.key);
      const item = el('li', 'plan-waves__dropped-item');
      item.dataset['key'] = heist.key;
      item.append(
        el('b', '', heist.title),
        ` — ${heist.started ? `${now?.words ?? 'Being built'}. It finishes as you approved it.` : 'Approved before, not started. The next approval cancels it.'}`,
      );
      list.append(item);
    }
    box.append(title, list);
    return box;
  }

  private drawRefusal(refusal: Refusal): HTMLElement {
    const box = el('div', 'plan-waves__refusal');
    box.setAttribute('role', 'alert');
    box.dataset['code'] = refusal.code;
    box.append(el('p', 'plan-waves__refusal-words', refusal.words));
    const next = this.nextStep(refusal);
    if (next !== null) box.append(next);
    return box;
  }

  /** What the owner can do about a refusal, when the page can help. */
  private nextStep(refusal: Refusal): HTMLElement | null {
    switch (refusal.code) {
      case 'build_interrupted':
      case 'plan_unreachable':
      case 'plan_failed':
      case 'build_refused': {
        const again = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', refusal.code === 'build_interrupted' ? 'Approve again' : 'Try again', 'again');
        again.addEventListener('click', () => void this.approve());
        return again;
      }
      case 'build_held': {
        if (refusal.card === null) return null;
        const key = refusal.card;
        const answer = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Answer it', 'refusal-answer');
        answer.addEventListener('click', () => this.view?.actions.openDeckAt(key));
        return answer;
      }
      case 'build_stale':
      case 'build_changed':
        return el('p', 'plan-waves__refusal-next', 'The build plan below is the newest version now: read it, then approve it.');
      case 'build_started':
      case 'build_overtaken':
        return el('p', 'plan-waves__refusal-next', 'The build plan below says how each heist stands now: read it, then approve what is left.');
      default:
        return null;
    }
  }

  private drawApproved(): HTMLElement {
    const done = el('p', 'plan-waves__approved', this.approved!);
    done.setAttribute('role', 'status');
    done.tabIndex = -1;
    done.dataset['focus'] = 'approved';
    return done;
  }

  private drawWaves(doc: BlueprintDocument & { readonly build: BuildPlan }, facts: Facts): HTMLElement {
    const frame = el('div', 'plan-waves__frame');
    frame.setAttribute('role', 'region');
    frame.setAttribute('aria-label', 'The waves');
    // Scrolls sideways when the columns are wider than the page: from the
    // keyboard too.
    frame.tabIndex = 0;
    const grid = el('div', 'plan-waves__grid');
    const columns = waveColumns(doc);
    grid.style.setProperty('--waves', String(columns.length));
    const svg = document.createElementNS(SVG, 'svg');
    svg.classList.add('plan-waves__lines');
    svg.setAttribute('aria-hidden', 'true');
    grid.append(svg);
    columns.forEach((column, index) => {
      const col = el('div', 'plan-waves__col');
      const headId = `plan-waves-col-${index}`;
      col.setAttribute('role', 'group');
      col.setAttribute('aria-labelledby', headId);
      const head = el('div', 'plan-waves__col-head');
      head.id = headId;
      head.append(el('span', 'plan-waves__col-lead', column.lead));
      if (column.together !== null) head.append(el('span', 'plan-waves__col-together', column.together));
      const list = el('ol', 'plan-waves__cards');
      for (const card of column.cards) list.append(this.drawCard(card, facts));
      col.append(head, list);
      grid.append(col);
    });
    frame.append(grid);
    this.frame = frame;
    this.grid = grid;
    this.svg = svg;
    this.resize?.disconnect();
    if (typeof ResizeObserver === 'function') {
      this.resize = new ResizeObserver(() => this.placeLines());
      this.resize.observe(grid);
    }
    return frame;
  }

  private drawCard(card: WaveCard, facts: Facts): HTMLElement {
    const item = el('li', 'plan-waves__card');
    item.dataset['key'] = card.key;
    item.dataset['column'] = String(card.column);
    const status = facts.status.get(card.key);
    const handover = facts.handovers.get(card.key) ?? 'new';
    const live = this.view?.latest === undefined;
    item.dataset['handover'] = handover;
    item.dataset['tone'] = !live ? 'quiet' : status !== undefined && status.state !== 'planned' ? WAVE_TONES[status.state] : handover === 'failed' ? 'stopped' : 'quiet';
    item.classList.toggle('is-open', this.open === card.key);
    const describedBy = `plan-waves-c-${card.key}`;
    const open = button('plan-waves__open', card.title, `card:${card.key}`);
    open.setAttribute('aria-expanded', String(this.open === card.key));
    open.setAttribute('aria-controls', PANEL_ID);
    open.setAttribute('aria-describedby', describedBy);
    open.addEventListener('click', () => this.openPanel(card.key, true));
    const body = el('div', 'plan-waves__card-body');
    body.id = describedBy;
    const builds = el('ul', 'plan-waves__builds');
    for (const part of card.builds) {
      const line = el('li', 'plan-waves__build');
      line.append(el('span', 'plan-waves__rid', part.id), ' ', el('span', '', part.text));
      builds.append(line);
    }
    body.append(builds);
    // A heist that builds no requirement (a new repository's set-up) says what it does, and so why it comes first.
    if (card.builds.length === 0) {
      const goal = this.doc()?.build.heists.find((heist) => heist.key === card.key)?.goal;
      if (goal !== undefined) body.append(el('p', 'plan-waves__goal', goal));
      // The host said CI can't run in the repository GC created: said here until the set-up is merged.
      const ci = this.view?.build?.newRepository?.created?.ci ?? null;
      if (live && ci !== null && status?.state !== 'merged') {
        const note = el('p', 'plan-waves__ci');
        note.setAttribute('role', 'note');
        note.append(...withCommands(ci));
        body.append(note);
      }
    }
    if (card.why !== null) body.append(el('p', 'plan-waves__after', card.why));
    const note = live ? handoverNote(handover, status) : null;
    if (note !== null) body.append(el('p', 'plan-waves__handover', note));
    item.append(open, body);
    if (live) item.append(this.drawRow(card, facts, status));
    return item;
  }

  /** The card's row: its tick while Approve can hand it over, or why it
   * can't be ticked; what the heist is now otherwise. It keeps its height
   * whatever it says. */
  private drawRow(card: WaveCard, facts: Facts, status: HeistStatus | undefined): HTMLElement {
    const row = el('div', 'plan-waves__row');
    const handover = facts.handovers.get(card.key) ?? 'new';
    if (facts.ticking && handover !== 'handed-over') {
      const why = facts.blocked.get(card.key);
      if (why !== undefined) {
        row.append(el('span', 'plan-waves__row-words', why));
        return row;
      }
      const words = TICK_WORDS[handover];
      const label = el('label', 'plan-waves__tick');
      const box = el('input', 'plan-waves__tick-box');
      box.type = 'checkbox';
      box.checked = facts.ticked.has(card.key);
      box.dataset['focus'] = `tick:${card.key}`;
      box.setAttribute('aria-label', words.aria(card.title));
      box.disabled = this.approving;
      box.addEventListener('change', () => this.setTick(card.key, box.checked));
      label.append(box, el('span', '', words.label));
      row.append(label);
      return row;
    }
    if (status === undefined || (status.state === 'planned' && handover === 'new')) {
      row.append(el('span', 'plan-waves__row-words', handover === 'new' ? 'Not approved yet' : 'Approved'));
      return row;
    }
    const words = status.words;
    const tone = WAVE_TONES[status.state];
    if (status.state === 'ready-to-merge' && status.prUrl !== null) {
      // Ready for the owner: the words lead to the pull request.
      const link = el('a', `plan-waves__chip plan-waves__chip--${tone} plan-waves__pr`);
      link.append(words, el('span', 'plan-waves__pr-arrow', ' ↗'));
      link.href = status.prUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.dataset['focus'] = `pr:${card.key}`;
      link.setAttribute('aria-label', `${words}: open the pull request for ${card.title}`);
      row.append(link);
    } else row.append(el('span', `plan-waves__chip plan-waves__chip--${tone}`, words));
    row.title = words;
    return row;
  }

  // ── Ticks and Approve ──

  private setTick(key: string, on: boolean): void {
    const doc = this.doc();
    if (this.view === null || doc === null) return;
    const f = this.facts(doc);
    const next = on ? tick(doc.build, f.ticked, key, f.handovers, f.blocked) : untick(doc.build, f.ticked, key, f.handovers);
    this.choose(next, f.copyCurrent ? null : f.copy);
  }

  private async approve(): Promise<void> {
    const view = this.view;
    const doc = this.doc();
    const buildView = view?.build;
    const approve = view?.actions.approveBuild;
    if (view === null || doc === null || buildView === null || buildView === undefined || buildView.sha256 === null || approve === undefined || this.approving) return;
    const f = this.facts(doc);
    const selected = doc.build.heists.map((heist) => heist.key).filter((key) => f.ticked.has(key));
    if (selected.length === 0 && !f.copy && f.cancels.length === 0) return;
    // A plan without a repository names the one GC creates first.
    const repository = buildView.repo === null ? this.newRepo?.choice() ?? null : null;
    if (buildView.repo === null && buildView.newRepository !== undefined && buildView.newRepository !== null && repository === null) return;
    this.approving = true;
    this.refusal = null;
    this.approved = null;
    this.draw();
    try {
      const result = await approve.call(view.actions, { revision: buildView.revision, sha256: buildView.sha256, selected, blueprintFile: f.copyCurrent || f.copy, ...(repository === null ? {} : { repository }) });
      // An entry replaced by a new one is not gone: only what goes is said cancelled.
      const again = new Set(result.handedOver.map((entry) => entry.key));
      this.approved = approvedWords(result.handedOver.map((entry) => entry.title), result.cancelled.filter((entry) => !again.has(entry.key)).map((entry) => entry.title), result.again);
      this.ticks = null;
      this.copyChoice = null;
    } catch (error) {
      this.refusal = refusalOf(error);
    } finally {
      this.approving = false;
    }
    if (this.disposed) return;
    const hadFocus = this.root.contains(document.activeElement);
    this.draw();
    // Approve went with the last heists: what happened takes the focus.
    if (hadFocus && !this.root.contains(document.activeElement)) this.root.querySelector<HTMLElement>('[data-focus="approved"], [data-focus="approve"], [data-focus="head"]')?.focus({ preventScroll: true });
  }

  // ── The large view ──

  private openLarge(): void {
    if (this.layer !== null || this.disposed) return;
    const layer = el('dialog', 'plan-waves-layer');
    layer.setAttribute('aria-labelledby', 'plan-waves-title');
    // Escape closes an open panel first (its own key handler), then this.
    layer.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.closeLarge(true);
    });
    const box = el('div', 'plan-waves-layer__box');
    layer.append(box);
    // The Blueprint keeps the waves' height while they are away, so nothing below them jumps.
    this.away.style.height = `${this.root.offsetHeight}px`;
    this.mount.replaceChildren(this.away);
    box.append(this.root);
    document.body.append(layer);
    if (typeof layer.showModal === 'function') layer.showModal();
    else layer.setAttribute('open', '');
    this.layer = layer;
    document.body.classList.add('plan-waves-open');
    this.draw();
    this.root.querySelector<HTMLElement>('#plan-waves-title')?.focus({ preventScroll: true });
  }

  private closeLarge(returnFocus: boolean): void {
    const layer = this.layer;
    if (layer === null) return;
    this.layer = null;
    this.mount.replaceChildren(this.root);
    if (typeof layer.close === 'function' && layer.open) layer.close();
    layer.remove();
    document.body.classList.remove('plan-waves-open');
    if (this.disposed) return;
    this.draw();
    if (returnFocus) this.root.querySelector<HTMLElement>('[data-focus="large"]')?.focus({ preventScroll: true });
  }

  // ── The lines ──

  /** Join each heist to what waits for it, from where the cards stand. On
   * a phone the columns stand one under the other, and the words say it. */
  private placeLines(): void {
    const grid = this.grid;
    const svg = this.svg;
    const doc = this.doc();
    if (grid === null || svg === null || doc === null || !grid.isConnected) return;
    svg.replaceChildren();
    if (isPhone() || grid.offsetWidth === 0) {
      grid.style.removeProperty('--under');
      return;
    }
    const boxes: CardBox[] = [];
    for (const card of grid.querySelectorAll<HTMLElement>('.plan-waves__card')) {
      const { left, top } = offsetIn(card, grid);
      boxes.push({ key: card.dataset['key']!, column: Number(card.dataset['column']), left, right: left + card.offsetWidth, top, bottom: top + card.offsetHeight });
    }
    const lines = waitLines(doc.build, boxes);
    const cardsBottom = Math.max(0, ...boxes.map((box) => box.bottom));
    const under = Math.max(0, linesBottom(lines) - cardsBottom);
    const was = grid.style.getPropertyValue('--under');
    const now = under > 0 ? `${Math.ceil(under) + 12}px` : '0px';
    if (was !== now) grid.style.setProperty('--under', now);
    svg.setAttribute('width', String(grid.scrollWidth));
    svg.setAttribute('height', String(Math.max(grid.scrollHeight, cardsBottom + under + 12)));
    const defs = document.createElementNS(SVG, 'defs');
    const marker = document.createElementNS(SVG, 'marker');
    marker.id = 'plan-waves-arrow';
    for (const [name, value] of [['viewBox', '0 0 10 10'], ['refX', '9'], ['refY', '5'], ['markerWidth', '7'], ['markerHeight', '7'], ['orient', 'auto']] as const) marker.setAttribute(name, value);
    const head = document.createElementNS(SVG, 'path');
    head.setAttribute('d', 'M0 0 L10 5 L0 10 z');
    head.classList.add('plan-waves__arrow');
    marker.append(head);
    defs.append(marker);
    svg.append(defs);
    for (const line of lines) {
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', roundedPath(line.points));
      path.classList.add('plan-waves__line');
      path.dataset['from'] = line.from;
      path.dataset['to'] = line.to;
      path.setAttribute('marker-end', 'url(#plan-waves-arrow)');
      svg.append(path);
    }
  }

  // ── The panel ──

  private openPanel(key: string, focus: boolean): void {
    if (this.open !== null && this.open !== key) this.closePanel(false);
    this.open = key;
    this.draw();
    const panel = this.root.querySelector<HTMLElement>(`#${PANEL_ID}`);
    panel?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    if (focus) panel?.querySelector<HTMLElement>('.plan-waves__p-title')?.focus({ preventScroll: true });
  }

  private closePanel(returnFocus: boolean): void {
    const was = this.open;
    if (was === null) return;
    if (this.talk !== null) this.drafts.set(this.talk.key, this.talk.box.value);
    this.talk = null;
    this.open = null;
    if (!returnFocus) return;
    this.draw();
    this.root.querySelector<HTMLElement>(`[data-focus="card:${CSS.escape(was)}"]`)?.focus();
  }

  private drawPanel(doc: BlueprintDocument & { readonly build: BuildPlan }, key: string, facts: Facts): HTMLElement {
    const view = this.view!;
    const heist = doc.build.heists.find((entry) => entry.key === key)!;
    const panel = el('section', 'plan-flow__panel plan-waves__panel');
    panel.id = PANEL_ID;
    // On a phone it is a sheet from the bottom, as a step's is: shown open.
    panel.dataset['open'] = 'true';
    panel.setAttribute('aria-labelledby', `${PANEL_ID}-title`);
    panel.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      this.closePanel(true);
    });
    const inner = el('div', 'plan-flow__panel-in');
    const head = el('div', 'plan-flow__p-head');
    const title = el('h4', 'plan-flow__p-title plan-waves__p-title', heist.title);
    title.id = `${PANEL_ID}-title`;
    title.tabIndex = -1;
    title.dataset['focus'] = 'p-title';
    const close = button('plan-flow__btn plan-flow__btn--2 plan-flow__close', '×', 'p-close');
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => this.closePanel(true));
    head.append(title, close);
    inner.append(head);
    const now = facts.status.get(key);
    if (now !== undefined && now.state !== 'planned' && view.latest === undefined) {
      inner.append(el('p', `plan-waves__chip plan-waves__chip--${WAVE_TONES[now.state]} plan-waves__p-state`, now.words));
      if (now.reason !== null) inner.append(el('p', 'plan-flow__p-hint', now.reason));
    }
    const note = view.latest === undefined ? handoverNote(facts.handovers.get(key) ?? 'new', now) : null;
    if (note !== null && note !== now?.reason) inner.append(el('p', 'plan-flow__p-hint plan-waves__handover', note));
    inner.append(this.part('What it delivers', renderMarkdown(markdownWithoutHeadings(heist.goal), el('div', 'plan-doc__md plan-waves__p-md'))));
    inner.append(this.part('Done when', renderMarkdown(markdownWithoutHeadings(heist.verify), el('div', 'plan-doc__md plan-waves__p-md'))));
    const requirements = el('ul', 'plan-waves__p-list');
    for (const id of heist.covers) {
      const line = el('li', 'plan-waves__build');
      line.append(el('span', 'plan-waves__rid', id), ' ', doc.requirements.find((requirement) => requirement.id === id)?.text ?? '');
      requirements.append(line);
    }
    inner.append(this.part('Requirements', requirements));
    const steps = heistSteps(doc, heist);
    if (steps.length > 0) inner.append(this.part('Its steps in How it works', this.stepLinks(steps)));
    const before = heist.after.map((other) => doc.build.heists.find((entry) => entry.key === other)!).filter((entry) => entry !== undefined);
    if (before.length > 0) {
      const box = this.heistLinks(before);
      if (heist.because !== null) box.append(el('p', 'plan-flow__p-hint', `Because ${heist.because}`));
      inner.append(this.part('It waits for', box));
    }
    const after = waitingFor(doc.build, key);
    if (after.length > 0) inner.append(this.part('Waiting for it', this.heistLinks(after)));
    if (this.live()) inner.append(this.talkFor(key, heist.title).wrap);
    panel.append(inner);
    return panel;
  }

  private part(label: string, body: HTMLElement): HTMLElement {
    const box = el('div', 'plan-waves__p-part');
    box.append(el('p', 'plan-waves__p-label', label), body);
    return box;
  }

  private stepLinks(steps: readonly { readonly id: string; readonly title: string }[]): HTMLElement {
    const list = el('ul', 'plan-waves__p-links');
    const show = this.view?.showStep;
    for (const step of steps) {
      const item = el('li');
      if (show === undefined) item.append(el('span', 'plan-waves__p-step', step.title));
      else {
        const go = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', step.title, `p-step:${step.id}`);
        go.addEventListener('click', () => {
          // How it works opens its own large view: this one makes way.
          if (this.layer !== null) this.closeLarge(false);
          show(step.id);
        });
        item.append(go);
      }
      list.append(item);
    }
    return list;
  }

  private heistLinks(heists: readonly BuildHeist[]): HTMLElement {
    const list = el('ul', 'plan-waves__p-links');
    for (const heist of heists) {
      const item = el('li');
      const go = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', heist.title, `p-heist:${heist.key}`);
      go.addEventListener('click', () => this.openPanel(heist.key, true));
      item.append(go);
      list.append(item);
    }
    return list;
  }

  /** Ask Margo about the heist: kept as it is from one draw to the next. */
  private talkFor(key: string, title: string): Talk {
    if (this.talk?.key === key) return this.talk;
    if (this.talk !== null) this.drafts.set(this.talk.key, this.talk.box.value);
    const wrap = el('div', 'plan-flow__talk plan-waves__talk');
    const label = el('label', 'lbl', 'A question about it?');
    const box = el('textarea', 'plan-flow__talk-box');
    box.id = `${PANEL_ID}-ask`;
    label.htmlFor = box.id;
    box.rows = 3;
    box.maxLength = PLAN_MESSAGE_MAX_CHARS;
    box.placeholder = `Ask ${PLANNER_NAME} why it is built this way, or what it does`;
    box.value = this.drafts.get(key) ?? '';
    box.addEventListener('input', () => this.drafts.set(key, box.value));
    const ask = el('button', 'plan-flow__btn plan-flow__btn--2', `Ask ${PLANNER_NAME} about this heist`);
    ask.type = 'button';
    const status = el('p', 'plan-flow__talk-status');
    status.setAttribute('role', 'status');
    wrap.append(label, box, ask, status);
    const talk: Talk = { key, wrap, box, ask, status };
    ask.addEventListener('click', () => void this.send(talk, title));
    this.talk = talk;
    return talk;
  }

  private async send(talk: Talk, title: string): Promise<void> {
    const view = this.view;
    const text = talk.box.value.trim();
    if (view === null) return;
    if (text === '') {
      talk.status.textContent = 'Write your question first.';
      talk.box.focus();
      return;
    }
    talk.ask.disabled = true;
    talk.status.textContent = 'Sending…';
    try {
      await view.actions.say(text, { kind: 'heist', key: talk.key, intent: 'ask', revision: view.blueprint.revision });
      if ((this.drafts.get(talk.key) ?? '').trim() === text) this.drafts.delete(talk.key);
      if (talk.box.value.trim() === text) talk.box.value = '';
      talk.status.textContent = `Sent. ${PLANNER_NAME} answers in the conversation.`;
    } catch (error) {
      talk.status.textContent = `Your question about “${title}” was not sent: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      talk.ask.disabled = false;
    }
  }
}

/** What the cards and Approve say, worked out once a draw. */
interface Facts {
  readonly handovers: Handovers;
  readonly moves: ReadonlyMap<string, readonly string[]>;
  readonly status: ReadonlyMap<string, HeistStatus>;
  readonly holds: readonly BuildHold[];
  readonly limits: readonly PlanBuildLimitJson[];
  /** Heists that can't be ticked, each with why. */
  readonly blocked: ReadonlyMap<string, string>;
  readonly ticked: ReadonlySet<string>;
  /** The Blueprint's copy goes in with this approval. */
  readonly copy: boolean;
  /** Why the copy can't go in (too long), or null. */
  readonly copyLimit: string | null;
  /** The copy in the repository reads as this version already. */
  readonly copyCurrent: boolean;
  /** Titles of heists this version dropped, not started: the approval cancels them. */
  readonly cancels: readonly string[];
  /** Approve is shown: the cards it can hand over carry their tick. */
  readonly ticking: boolean;
}

/** What the owner reads once an approval went through. */
function approvedWords(handed: readonly string[], cancelled: readonly string[], again: boolean): string {
  const lead = again
    ? 'Approved again: GC finished what was cut off, and handed nothing over twice.'
    : handed.length === 0
      ? 'Approved.'
      : handed.length > 3
        ? `Approved: ${handed.length} heists are with the minions now.`
        : `Approved: ${joinNames(handed)} ${handed.length === 1 ? 'is' : 'are'} with the minions now.`;
  const gone = cancelled.length === 0 ? '' : ` GC cancelled ${joinNames(cancelled)}.`;
  return `${lead}${gone} Each card says how its heist goes.`;
}

/** A card's place in the grid, in the grid's own (unzoomed) pixels. */
function offsetIn(node: HTMLElement, ancestor: HTMLElement): { readonly left: number; readonly top: number } {
  let left = 0;
  let top = 0;
  let at: HTMLElement | null = node;
  while (at !== null && at !== ancestor) {
    left += at.offsetLeft;
    top += at.offsetTop;
    const parent: Element | null = at.offsetParent;
    at = parent instanceof HTMLElement && ancestor.contains(parent) ? parent : null;
  }
  return { left, top };
}

/** A refusal in its own words, and the question to answer for a heist an
 * answer holds back. */
function refusalOf(error: unknown): Refusal {
  if (!(error instanceof PlanClientError)) return { code: 'plan_failed', words: error instanceof Error ? error.message : String(error), card: null };
  const holds = Array.isArray(error.details['holds']) ? (error.details['holds'] as readonly Partial<BuildHold>[]) : [];
  const card = holds.find((hold) => hold.reason === 'waiting' && typeof hold.key === 'string')?.key ?? null;
  return { code: error.code, words: error.message, card };
}

export const wavesPart: BlueprintPart = (mount) => new WavesView(mount);

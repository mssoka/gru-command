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
import { PlanClientError, type PlanBuildJson } from '../lib/plan-client.js';
import { PLANNER_NAME, PLAN_MESSAGE_MAX_CHARS } from '../lib/plan-deck.js';
import {
  WAVES_TOGETHER_NOTE,
  WAVE_TONES,
  approveSentence,
  approveWait,
  blockedTicks,
  firstTicks,
  heistSteps,
  heldHeists,
  leftOutWords,
  linesBottom,
  roundedPath,
  tick,
  untick,
  waitLines,
  waitingFor,
  waveColumns,
  type CardBox,
  type WaveCard,
} from '../lib/plan-waves.js';
import type { BlueprintPart, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { el } from './dom.js';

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

/** The heists handed to the minions: by their status, or, from a GC that
 * sends none, by its approvals. */
function handedOver(build: PlanBuildJson | null | undefined): ReadonlySet<string> {
  if (build === null || build === undefined) return new Set();
  if (build.status !== undefined) return new Set(build.status.heists.filter((status) => status.state !== 'planned').map((status) => status.key));
  return new Set(build.approvals.flatMap((approval) => approval.selected));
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
  private ticksFor: string | null = null;
  private approving = false;
  private refusal: Refusal | null = null;
  private approved: string | null = null;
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

  /** The ticks now: the owner's, on the build plan they were made on, less
   * what is handed over or held back since; the first ticks otherwise. */
  private ticked(build: BuildPlan, blocked: ReadonlyMap<string, string>, handed: ReadonlySet<string>): ReadonlySet<string> {
    const sha = this.view?.build?.sha256 ?? null;
    if (this.ticks === null || this.ticksFor !== sha) return firstTicks(build, blocked, handed);
    return new Set([...this.ticks].filter((key) => !handed.has(key) && !blocked.has(key)));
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
    const handed = handedOver(view.build);
    const status = statuses(view.build);
    const holds = this.holds(doc);
    const blocked = blockedTicks(build, heldHeists(holds), handed);
    const ticked = this.ticked(build, blocked, handed);
    const ticking = this.approvable() && build.heists.some((heist) => !handed.has(heist.key));
    if (this.open !== null && !build.heists.some((heist) => heist.key === this.open)) this.closePanel(false);

    this.root.classList.toggle('is-large', this.layer !== null);
    this.root.classList.toggle('is-open', this.open !== null);
    const nodes: HTMLElement[] = [this.drawHead(doc, view)];
    if (ticking) nodes.push(this.drawApprove(doc, holds, ticked, handed, blocked));
    else if (this.approved !== null) nodes.push(this.drawApproved());
    nodes.push(this.drawWaves(doc, { handed, status, blocked, ticked, ticking }));
    nodes.push(el('p', 'plan-waves__note', WAVES_TOGETHER_NOTE));
    if (this.open !== null) nodes.push(this.drawPanel(doc, this.open, status));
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

  private drawApprove(doc: BlueprintDocument & { readonly build: BuildPlan }, holds: readonly BuildHold[], ticked: ReadonlySet<string>, handed: ReadonlySet<string>, blocked: ReadonlyMap<string, string>): HTMLElement {
    const view = this.view!;
    const build = doc.build;
    const buildView = view.build!;
    const open = build.heists.filter((heist) => !handed.has(heist.key)).length;
    const merged = new Set([...statuses(buildView)].filter(([, status]) => status.state === 'merged').map(([key]) => key));
    const wait = approveWait({
      planName: view.plan.name,
      turn: view.turn ?? 'idle',
      agreed: doc.shape === 'agreed',
      repo: buildView.repo,
      sameVersion: buildView.revision === view.blueprint.revision,
      ticked: ticked.size,
      open,
    });
    const box = el('div', 'plan-waves__approve');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-approve-lead');
    box.classList.toggle('is-ready', wait === null && doc.shape === 'agreed');
    const lead = el('p', 'plan-waves__lead', handed.size === 0 ? 'Approve the build plan' : 'Approve the rest of the build plan');
    lead.id = 'plan-waves-approve-lead';
    box.append(lead);
    // Some heists went: what happened, said where Approve is.
    if (this.approved !== null) box.append(this.drawApproved());
    if (holds.length > 0) box.append(this.drawHolds(holds, build));

    const sentence = el('p', 'plan-waves__sentence');
    sentence.id = 'plan-waves-sentence';
    sentence.setAttribute('aria-live', 'polite');
    if (ticked.size > 0 && buildView.repo !== null && doc.shape === 'agreed') sentence.textContent = approveSentence(build, ticked, merged, buildView.repo);
    // A heist an answer holds back says why on its card, not as left out.
    const later = leftOutWords(build, ticked, new Set([...handed, ...blocked.keys()]));
    const left = el('ul', 'plan-waves__left');
    left.setAttribute('aria-live', 'polite');
    for (const line of later) left.append(el('li', '', line));
    box.append(sentence, left);

    const row = el('div', 'plan-waves__go-row');
    const go = button('plan-flow__btn plan-waves__go', this.approving ? 'Approving…' : ticked.size === open ? 'Approve' : `Approve ${ticked.size} of ${open}`, 'approve');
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
    if (this.refusal !== null) box.append(this.drawRefusal(this.refusal));
    return box;
  }

  private drawHolds(holds: readonly BuildHold[], build: BuildPlan): HTMLElement {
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
    return list;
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

  private drawWaves(doc: BlueprintDocument & { readonly build: BuildPlan }, facts: CardFacts): HTMLElement {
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

  private drawCard(card: WaveCard, facts: CardFacts): HTMLElement {
    const item = el('li', 'plan-waves__card');
    item.dataset['key'] = card.key;
    item.dataset['column'] = String(card.column);
    const status = facts.status.get(card.key);
    const handed = facts.handed.has(card.key);
    item.dataset['tone'] = status !== undefined && handed ? WAVE_TONES[status.state] : 'quiet';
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
    if (card.why !== null) body.append(el('p', 'plan-waves__after', card.why));
    item.append(open, body);
    if (this.view?.latest === undefined) item.append(this.drawRow(card, facts, status));
    return item;
  }

  /** The card's row: what the heist is now once handed over; before, its
   * tick, or why it can't be ticked. It keeps its height whatever it says. */
  private drawRow(card: WaveCard, facts: CardFacts, status: HeistStatus | undefined): HTMLElement {
    const row = el('div', 'plan-waves__row');
    if (facts.handed.has(card.key)) {
      const words = status?.words ?? 'Handed to the minions';
      const tone = status === undefined ? 'quiet' : WAVE_TONES[status.state];
      if (status?.state === 'ready-to-merge' && status.prUrl !== null) {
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
    const why = facts.blocked.get(card.key);
    if (facts.ticking && why === undefined) {
      const label = el('label', 'plan-waves__tick');
      const box = el('input', 'plan-waves__tick-box');
      box.type = 'checkbox';
      box.checked = facts.ticked.has(card.key);
      box.dataset['focus'] = `tick:${card.key}`;
      box.setAttribute('aria-label', `Build ${card.title} now`);
      box.disabled = this.approving;
      box.addEventListener('change', () => this.setTick(card.key, box.checked));
      label.append(box, el('span', '', 'Build it now'));
      row.append(label);
      return row;
    }
    row.append(el('span', 'plan-waves__row-words', why ?? 'Not approved yet'));
    return row;
  }

  // ── Ticks and Approve ──

  private setTick(key: string, on: boolean): void {
    const view = this.view;
    const doc = this.doc();
    if (view === null || doc === null) return;
    const handed = handedOver(view.build);
    const blocked = blockedTicks(doc.build, heldHeists(this.holds(doc)), handed);
    const now = this.ticked(doc.build, blocked, handed);
    const next = on ? tick(doc.build, now, key, handed) : untick(doc.build, now, key);
    this.ticks = new Set([...next].filter((entry) => !blocked.has(entry)));
    this.ticksFor = view.build?.sha256 ?? null;
    this.refusal = null;
    this.draw();
  }

  private async approve(): Promise<void> {
    const view = this.view;
    const doc = this.doc();
    const buildView = view?.build;
    const approve = view?.actions.approveBuild;
    if (view === null || doc === null || buildView === null || buildView === undefined || buildView.sha256 === null || approve === undefined || this.approving) return;
    const handed = handedOver(buildView);
    const blocked = blockedTicks(doc.build, heldHeists(this.holds(doc)), handed);
    const ticked = this.ticked(doc.build, blocked, handed);
    const selected = doc.build.heists.map((heist) => heist.key).filter((key) => ticked.has(key));
    if (selected.length === 0) return;
    this.approving = true;
    this.refusal = null;
    this.approved = null;
    this.draw();
    try {
      const result = await approve.call(view.actions, { revision: buildView.revision, sha256: buildView.sha256, selected });
      const names = result.handedOver.filter((entry) => selected.includes(entry.key)).map((entry) => entry.title);
      this.approved = names.length === 0
        ? 'Approved. Each card says how its heist goes.'
        : names.length > 3
          ? `Approved: ${names.length} heists are with the minions now. Each card says how its heist goes.`
          : `Approved: ${joinNames(names)} ${names.length === 1 ? 'is' : 'are'} with the minions now. Each card says how its heist goes.`;
      this.ticks = null;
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

  private drawPanel(doc: BlueprintDocument & { readonly build: BuildPlan }, key: string, status: ReadonlyMap<string, HeistStatus>): HTMLElement {
    const view = this.view!;
    const heist = doc.build.heists.find((entry) => entry.key === key)!;
    const panel = el('section', 'plan-flow__panel plan-waves__panel');
    panel.id = PANEL_ID;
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
    const now = status.get(key);
    if (now !== undefined && handedOver(view.build).has(key) && view.latest === undefined) {
      inner.append(el('p', `plan-waves__chip plan-waves__chip--${WAVE_TONES[now.state]} plan-waves__p-state`, now.words));
      if (now.reason !== null) inner.append(el('p', 'plan-flow__p-hint', now.reason));
    }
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

interface CardFacts {
  readonly handed: ReadonlySet<string>;
  readonly status: ReadonlyMap<string, HeistStatus>;
  readonly blocked: ReadonlyMap<string, string>;
  readonly ticked: ReadonlySet<string>;
  /** Approve is shown: the cards not handed over carry their tick. */
  readonly ticking: boolean;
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

/**
 * The waves view (#693 phase 3, docs/PLAN-ROOM.md "The waves"): the build
 * plan drawn in How it works' look, above it on the Blueprint page.
 *
 * - **Approve** at the top, once, while heists are left to hand over: the
 *   sentence that says what GC does, in the order it happens, the ticks
 *   that hold heists back (and what goes with them, said before the owner
 *   presses), why it waits while it can't be pressed, and each refusal in
 *   its own words with the next step. What can be ticked, what goes with a
 *   tick and what the approval does are the route's own rules
 *   (src/plans/build-rules.ts), so the page never says what GC won't do.
 * - **The owner's choices stay** while the page is open, per plan: the
 *   ticks, the copy, the open panel and Ask Margo. A choice on a heist holds
 *   while that heist reads the same; where it can't, a line beside Approve
 *   names the heist. Nothing is ticked without a word.
 * - **The waves**: columns "First", "Then", "Last", a card per heist with
 *   what it builds in the requirements' words and why it waits; lines join
 *   a heist to what it waits for, through the gaps and under the columns,
 *   never across a card. On a phone, one column read top to bottom, the
 *   "After … is merged" words carrying the waits.
 * - **A card's row** says what the heist is now (the server's words, in the
 *   board's colours), its tick beside it while Approve can hand it over.
 *   The row keeps its height, and what the pointer or finger is on keeps
 *   its place on the page when anything above it changes.
 * - **Tapping a card** opens its panel: goal, done when, requirements, its
 *   steps (a tap opens the step in How it works), what it waits for and
 *   what waits for it, and Ask Margo about it.
 *
 * The rules are ../lib/plan-waves.ts and src/plans/build-rules.ts, pure and
 * tested on their own.
 */

import '../styles/plan-flow.css';
import '../styles/plan-waves.css';
import type { BlueprintDocument, BuildHeist, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { buildHolds, holdWords, joinNames, markdownWithoutHeadings, type BuildHold } from '../../../src/plans/build-plan.js';
import { BUILD_REFUSAL_WORDS, approvalEffect, blockedTicks, startedWords, takeOutHeistId, tickHeist, tickKind, untickHeist, type ApprovalEffect, type BuildFacts, type BuildHeistChange, type TickKind } from '../../../src/plans/build-rules.js';
import { DEFAULT_BUILD_HEIST_PROFILE } from '../../../src/plans/profile-names.js';
import type { HeistState, HeistStatus } from '../../../src/plans/build-status-types.js';
import { renderMarkdown } from '../lib/markdown.js';
import { PlanClientError, type PlanBuildAgreeJson, type PlanBuildJson, type PlanBuildLimitJson } from '../lib/plan-client.js';
import { PLANNER_NAME, PLAN_MESSAGE_MAX_CHARS } from '../lib/plan-deck.js';
import {
  ACCOUNT_NOTE,
  UNKNOWN_WORDS,
  UNREADABLE_STATUS_WORDS,
  changeLine,
  cutAtWord,
  WAVES_TOGETHER_NOTE,
  approveSentenceParts,
  AGREE_FIRST_WORDS,
  agreeWait,
  approveWait,
  approvedBeforeWords,
  approvedStill,
  buildFactsOf,
  choiceOf,
  handoverIn,
  heistSteps,
  jobHref,
  keptChoice,
  leftOutWords,
  profileReading,
  linesBottom,
  pressOf,
  readingsOf,
  roundedPath,
  sentenceOf,
  statusLook,
  unknownHandovers,
  waitLines,
  waitingFor,
  waveColumns,
  type ApprovedPress,
  type CardBox,
  type OwnerChoice,
  type WaveCard,
  type WaveTone,
} from '../lib/plan-waves.js';
import { formPlace } from '../lib/plan-notes.js';
import type { BlueprintPart, BlueprintPartHandle, BlueprintView } from './plan-blueprint.js';
import { el } from './dom.js';
import { NewRepoBlock, withCommands } from './plan-new-repo.js';
import { addNoteAt, buildNoteChoices, holdNoteForm, NoteForm, noteOnLatest, type NoteFormEnd, type NoteFormKept, type NoteTarget, type NoteWhere } from './plan-notes.js';

const PHONE = '(max-width: 640px)';
const SVG = 'http://www.w3.org/2000/svg';
const PANEL_ID = 'plan-waves-panel';
/** A card in the chapter shows this many of the requirements it builds;
 * "and 6 more" opens its panel. Expanded, a card shows them all (owner
 * 2026-12-19: the expanded view cut them at "and 3 more" too). */
const CARD_REQUIREMENTS = 4;

/** A refusal of the approval, shown next to the button until the owner
 * acts, or until what it was about changes. */
interface Refusal {
  readonly code: string;
  readonly words: string;
  /** The question to answer, for a heist an answer holds back. */
  readonly card: string | null;
  /** A stale press about the queue (GC names the heists that moved), not
   * about a newer version. */
  readonly queue: boolean;
  /** What the page stood on when it came: Margo's turn and how each heist
   * stood. Once either moves on, the refusal is about what is gone. */
  readonly on: string;
}

/** Ask Margo, kept from one draw to the next with what the owner typed. */
interface Talk {
  readonly key: string;
  readonly wrap: HTMLElement;
  readonly box: HTMLTextAreaElement;
  readonly ask: HTMLButtonElement;
  readonly status: HTMLElement;
}

/** A note begun on the build plan and left with its words: under the
 * title (`build`) or in a heist's panel (`heist:` and its key). */
interface WavesNoteDraft {
  readonly where: NoteWhere;
  readonly revision: number;
  readonly kept: NoteFormKept;
}

/** One kept game-dev profile choice, with the heist identity it was made on. */
interface KeptProfile {
  readonly profile: string;
  readonly reading: string;
}

/** What the owner chose on one plan, kept while the page is open, as the
 * Notes drafts are: the ticks and what each heist read then, the copy, the
 * open panel, what they wrote to Margo about each heist, and the notes they
 * began here. */
interface PlanChoices {
  choice: OwnerChoice | null;
  copy: boolean | null;
  open: string | null;
  readonly drafts: Map<string, string>;
  readonly notes: Map<string, WavesNoteDraft>;
  /** Per heist key, the owner's game-dev profile choice while the page is open. */
  readonly profiles: Map<string, KeptProfile>;
  /** Profile choices cleared by a Margo rewrite, shown beside Approve for
   * the revision that invalidated them. */
  profileNotes: { readonly revision: number; readonly lines: readonly string[] } | null;
}

/** A profile choice as the waves name it: its runtime and model, and
 * "not installed" when GC's startup check found no CLI for its runtime. */
function profileChoiceWords(choice: { readonly profile: string; readonly runtime: string; readonly model: string; readonly installed?: false }): string {
  return `${choice.profile} · ${choice.runtime}/${choice.model}${choice.installed === false ? ' · not installed' : ''}`;
}

/** The build plan's title, as the form names its block. */
const WAVES_TITLE = 'Build plan';

/** Where a note in the waves is begun, as its draft and its button are
 * named: the build plan's title (null), or one heist's panel. */
const noteSlot = (on: string | null): string => (on === null ? 'build' : `heist:${on}`);

const choicesByPlan = new Map<string, PlanChoices>();

/** The page's choices for a plan, made on first use. */
function choicesFor(planId: string): PlanChoices {
  let kept = choicesByPlan.get(planId);
  if (kept === undefined) {
    kept = { choice: null, copy: null, open: null, drafts: new Map(), notes: new Map(), profiles: new Map(), profileNotes: null };
    choicesByPlan.set(planId, kept);
  }
  return kept;
}

/** The task profile the owner picked here for a heist, while the heist
 * reads as it did when picked: a board approved from its own card sends it
 * as the waves would (a game plan). */
export function wavesProfileChoice(planId: string, doc: Pick<BlueprintDocument, 'requirements' | 'flow'> & { readonly build: BuildPlan | null }, key: string): string | undefined {
  const kept = choicesByPlan.get(planId)?.profiles.get(key);
  const heist = doc.build?.heists.find((entry) => entry.key === key);
  return kept === undefined || heist === undefined || profileReading(doc, heist) !== kept.reading ? undefined : kept.profile;
}

/** The picks of heists an approval handed over: spent, as the waves' own
 * approval spends them. */
export function spendWavesProfileChoices(planId: string, keys: readonly string[]): void {
  const kept = choicesByPlan.get(planId);
  for (const key of keys) kept?.profiles.delete(key);
}

/** Forget every plan's choices: for tests, as a page load does. */
export function forgetWavesChoices(): void {
  choicesByPlan.clear();
}

/** What each heist is now, by key; empty before the status function. */
function statuses(build: PlanBuildJson | null | undefined): ReadonlyMap<string, HeistStatus> {
  return new Map((build?.status?.heists ?? []).map((status) => [status.key, status]));
}

function stateMap(status: ReadonlyMap<string, HeistStatus>): ReadonlyMap<string, HeistState> {
  return new Map([...status].map(([key, heist]) => [key, heist.state]));
}

/** The tick on a card, by what it does: what it says, and what it says to
 * a screen reader. */
const TICK_WORDS: Readonly<Record<TickKind, { readonly label: string; readonly aria: (title: string) => string }>> = {
  // Not "now": a heist that waits starts when it is free to; its column and
  // its reason say when.
  build: { label: 'Build it', aria: (title) => `Build ${title}` },
  'new-version': { label: 'Build the new version', aria: (title) => `Build ${title} as it reads now, in place of the version you approved` },
  again: { label: 'Try it again', aria: (title) => `Try ${title} again: a new minion starts it from the beginning` },
  change: { label: "Make the change once it's merged", aria: (title) => `Make the change to ${title} once its first version is merged` },
  'take-out': { label: 'Take it out', aria: (title) => `Take ${title} out` },
};

/** The words beside a heist's tick, by what it does; a change of merged
 * work needs no wait. */
function tickWords(facts: BuildFacts, key: string, title: string): { readonly label: string; readonly aria: string } {
  const kind = tickKind(facts, key);
  if (kind === null) throw new Error(`no tick for ${key}`);
  const standing = facts.standing.get(key);
  if (kind === 'change' && standing?.amend === true && standing.baseMerged !== true) {
    return { label: 'Send the change now', aria: `Send the change to ${title} to its held minion now` };
  }
  if (kind === 'change' && standing?.takenOut === true) {
    return standing.baseMerged
      ? { label: 'Build it', aria: `Build ${title}` }
      : { label: "Build it once it's taken out", aria: `Build ${title} from the beginning once its earlier version is taken out` };
  }
  if (kind === 'change' && standing?.baseMerged === true) return { label: 'Make the change', aria: `Make the change to ${title}` };
  if (kind === 'again' && standing?.hasBase === true && standing.takenOut !== true) return { label: 'Try it again', aria: `Try ${title} again: a new minion changes that work` };
  const words = TICK_WORDS[kind];
  return { label: words.label, aria: words.aria(title) };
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

/** The element that scrolls `node` up and down: the nearest ancestor that
 * scrolls, or the page. */
function scrollerOf(node: HTMLElement): HTMLElement {
  for (let at = node.parentElement; at !== null; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if ((overflow === 'auto' || overflow === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return (document.scrollingElement as HTMLElement | null) ?? document.documentElement;
}

class WavesView implements BlueprintPartHandle {
  private readonly root = el('div', 'plan-waves');
  private view: BlueprintView | null = null;
  private disposed = false;
  private approving = false;
  private refusal: Refusal | null = null;
  /** Agree the Blueprint is being pressed (#808): it says so, and can't be
   * pressed twice. */
  private agreeing = false;
  /** GC's words for the last press of Agree that did not go, with what the
   * page stood on once it was read again: shown where the button is until
   * that moves on. */
  private agreeRefused: { readonly words: string; readonly on: string } | null = null;
  /** What GC said of the approval, with what was pressed and the build view
   * read then, until it no longer holds. */
  private approved: { readonly words: string; readonly press: ApprovedPress; readonly read: PlanBuildJson | null | undefined } | null = null;
  /** Height kept empty over the waves where something above them went and
   * the page could not scroll up by as much: what the pointer or finger is
   * on stays where it was. */
  private gap = 0;
  /** Room kept above the approve box when what is above it shrank and the
   * page could not scroll up: the approve box stays on the pointer. */
  private above = 0;
  /** Room kept under the large view's box where something above the waves
   * grew and the view had nothing to scroll: it can scroll down by as much,
   * so what the pointer is on stays where it was. */
  private tail = 0;
  /** Where the pointer or finger last was, in the window; null once a
   * mouse left the view (a finger leaves after every tap, so a finger's
   * place stays). */
  private point: { readonly x: number; readonly y: number } | null = null;
  /** The repository GC creates first, for a plan that has none. */
  private newRepo: NewRepoBlock | null = null;
  private talk: Talk | null = null;
  /** A note being written here (#723): on the build plan or one of its
   * heists, under the title (`on` null) or in that heist's panel. */
  private note: { readonly form: NoteForm; readonly on: string | null } | null = null;
  private grid: HTMLElement | null = null;
  private svg: SVGSVGElement | null = null;
  private frame: HTMLElement | null = null;
  private resize: ResizeObserver | null = null;
  /** The large view: the waves over the whole page, in a modal dialog. */
  private layer: HTMLDialogElement | null = null;
  /** Holds the waves' place on the Blueprint while the large view is up. */
  private readonly away = el('div', 'plan-waves__away');
  /** Where FOR YOU's build plan row has the waves, while it has them. */
  private lentTo: HTMLElement | null = null;
  /** Their place on the chapter while they are lent. */
  private readonly lentLine = el('p', 'plan-waves__lent', 'The build plan is open under FOR YOU, at the top of the page.');
  private readonly media: MediaQueryList | null = typeof matchMedia === 'function' ? matchMedia(PHONE) : null;
  private readonly onMedia = (): void => this.placeLines();

  constructor(private readonly mount: HTMLElement) {
    mount.replaceChildren(this.root);
    this.media?.addEventListener?.('change', this.onMedia);
    const at = (event: PointerEvent): void => {
      this.point = { x: event.clientX, y: event.clientY };
    };
    this.root.addEventListener('pointerdown', at);
    this.root.addEventListener('pointermove', at);
    this.root.addEventListener('pointerleave', (event) => {
      if (event.pointerType === 'mouse') this.point = null;
    });
  }

  update(view: BlueprintView): void {
    if (this.disposed) return;
    const first = this.view === null;
    this.view = view;
    // The panel the owner left open on this plan opens again with it.
    if (first) {
      const open = this.kept().open;
      if (open !== null && this.doc()?.build.heists.some((heist) => heist.key === open) !== true) this.kept().open = null;
    }
    this.draw();
  }

  /** FOR YOU's See the whole build plan and the end card's Go to Approve
   * lead here: Approve in view, with the focus on it. */
  showApprove(): boolean {
    const go = this.goButton();
    if (go === null) return false;
    goBox(go)?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    go.focus({ preventScroll: true });
    return true;
  }

  /** FOR YOU's build plan row (owner ruling 2026-12-19, option A): the
   * waves drawn under the row, at the page's width, Approve in view; their
   * place on the chapter holds a line saying where they are. `null` puts
   * them back. As the large view does, the one root moves, so the ticks,
   * the open panel and the focus go with it. */
  lend(host: HTMLElement | null): boolean {
    if (this.disposed) return false;
    if (host === null) {
      if (this.lentTo === null) return false;
      this.lentTo = null;
      if (this.layer === null) this.mount.replaceChildren(this.root);
      this.draw();
      return true;
    }
    if (this.doc() === null) return false;
    if (this.layer !== null) this.closeLarge(false);
    this.lentTo = host;
    this.mount.replaceChildren(this.lentLine);
    host.replaceChildren(this.root);
    this.draw();
    const go = this.goButton();
    if (go !== null) {
      goBox(go)?.scrollIntoView?.({ block: 'nearest' });
      go.focus({ preventScroll: true });
    }
    return true;
  }

  /** The box's next step: Agree the Blueprint while the page offers it
   * (#808), else Approve. */
  private goButton(): HTMLElement | null {
    return this.root.querySelector<HTMLElement>('[data-focus="agree"]') ?? this.root.querySelector<HTMLElement>('[data-focus="approve"]');
  }

  /** The end card's Look at it leads here: a heist's panel, open, with the
   * focus in it. */
  showHeist(key: string): boolean {
    if (this.doc()?.build.heists.some((heist) => heist.key === key) !== true) return false;
    this.openPanel(key, true);
    return true;
  }

  dispose(): void {
    if (this.layer !== null) this.closeLarge(false);
    if (this.lentTo !== null) {
      this.lentTo = null;
      this.root.remove();
    }
    if (this.talk !== null) this.kept().drafts.set(this.talk.key, this.talk.box.value);
    this.leaveNote();
    this.disposed = true;
    this.newRepo?.dispose();
    this.resize?.disconnect();
    this.resize = null;
    this.media?.removeEventListener?.('change', this.onMedia);
  }

  // ── What the view says ──

  private kept(): PlanChoices {
    return choicesFor(this.view?.plan.id ?? '');
  }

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

  /** GC's `agree` of the draft on screen when the box offers Agree the
   * Blueprint (#808): the live version, a draft, a GC that sends `agree`,
   * and a page that can press it. Null otherwise: an older GC, an agreed
   * version, an earlier version or an archived plan look as they did. */
  private agreeOffer(doc: BlueprintDocument): PlanBuildAgreeJson | null {
    const view = this.view;
    if (view === null || !this.live() || doc.shape !== 'drafting' || view.actions.agreeBlueprint === undefined) return null;
    return view.build?.agree ?? null;
  }

  /** Why Agree waits now, or null. */
  private agreeWords(agree: PlanBuildAgreeJson): string | null {
    const view = this.view!;
    return agreeWait({ turn: view.turn ?? 'idle', answersWake: view.answersWake === true, sameVersion: view.build?.revision === view.blueprint.revision, agree, askAgain: view.askAgain ?? null });
  }

  /** What a refused Agree stands on: the version shown, GC's view of it
   * and Margo's turn. */
  private agreeStanding(): string {
    const view = this.view;
    return JSON.stringify([view?.blueprint.revision ?? 0, view?.build?.revision ?? 0, view?.build?.agree ?? null, view?.turn ?? 'idle', view?.answersWake === true]);
  }

  private holds(doc: BlueprintDocument): readonly BuildHold[] {
    return this.live() ? buildHolds(doc, this.view!.questions) : [];
  }

  /** Explicit game-dev plan/build mode: never inferred from profiles. */
  private isGameDev(): boolean {
    return this.view?.plan.gameDev === true || this.view?.build?.gameDev === true;
  }

  /** The saved effective profile: a recorded override only when the build
   * view belongs to the shown revision; an older Blueprint shows its own. */
  private effectiveProfileOf(doc: BlueprintDocument, heist: BuildHeist): string | undefined {
    const view = this.view;
    const buildHeist = view !== null && view.latest === undefined && view.build?.revision === view.blueprint.revision
      ? view.build.heists.find((entry) => entry.key === heist.key)
      : undefined;
    return buildHeist?.profile ?? heist.profile;
  }

  /** The profile a heist still to hand over goes with: the owner's pick,
   * else the saved one, else GC's default (a game plan whose Blueprint
   * names none, begun before its repository was in game mode). Undefined
   * outside game mode. */
  private proposedProfileOf(doc: BlueprintDocument, heist: BuildHeist): string | undefined {
    if (!this.isGameDev()) return undefined;
    return this.kept().profiles.get(heist.key)?.profile ?? this.effectiveProfileOf(doc, heist) ?? DEFAULT_BUILD_HEIST_PROFILE;
  }

  /** Heists still to hand over that the Blueprint gives no profile and the
   * owner has picked none for: they go as GC's default. Heists handed over
   * before game mode keep what they were given and need none. */
  private defaultProfileHeists(doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): readonly BuildHeist[] {
    if (!this.isGameDev()) return [];
    const kept = this.kept().profiles;
    return doc.build.heists.filter((heist) => handoverIn(f.rules, heist.key) === 'new' && this.effectiveProfileOf(doc, heist) === undefined && !kept.has(heist.key));
  }

  private defaultProfilesWords(doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): string | null {
    const missing = this.defaultProfileHeists(doc, f);
    if (missing.length === 0) return null;
    const names = missing.map((heist) => heist.title).join(', ');
    return missing.length === 1
      ? `The Blueprint gives ${names} no task profile, so it goes as ${DEFAULT_BUILD_HEIST_PROFILE} unless you pick another.`
      : `The Blueprint gives these heists no task profile, so each goes as ${DEFAULT_BUILD_HEIST_PROFILE} unless you pick another: ${names}.`;
  }

  /** Clear profile choices whose heist was rewritten, keeping their line
   * for this revision. Runs only on the live latest version. */
  private reconcileProfiles(doc: BlueprintDocument & { readonly build: BuildPlan }): void {
    if (!this.live()) return;
    const kept = this.kept();
    const revision = this.view?.blueprint.revision ?? 0;
    const lines: string[] = [];
    for (const [key, keptChoice] of [...kept.profiles]) {
      const heist = doc.build.heists.find((entry) => entry.key === key);
      if (heist === undefined) {
        kept.profiles.delete(key);
        lines.push(`Your profile choice on ${key} no longer holds: ${PLANNER_NAME} removed that heist, so the Blueprint's profiles apply.`);
        continue;
      }
      if (profileReading(doc, heist) !== keptChoice.reading) {
        kept.profiles.delete(key);
        lines.push(`Your profile choice on ${heist.title} no longer holds: ${PLANNER_NAME} changed the heist, so it uses the profile in the Blueprint.`);
      }
    }
    if (lines.length > 0) kept.profileNotes = { revision, lines };
    else if (kept.profileNotes !== null && kept.profileNotes.revision !== revision) kept.profileNotes = null;
  }

  private profileChoiceLines(): readonly string[] {
    const notes = this.kept().profileNotes;
    return notes !== null && notes.revision === this.view?.blueprint.revision ? notes.lines : [];
  }

  /** Everything the cards and Approve say, from GC's build view, the shared
   * rules and the owner's choices. */
  private facts(doc: BlueprintDocument & { readonly build: BuildPlan }): Facts {
    const view = this.view!;
    const buildView = view.build ?? null;
    const live = this.live();
    const rules = buildFactsOf(doc.build, buildView === null ? null : { ...buildView, holds: this.holds(doc), limits: live ? buildView.limits : [] }, live);
    const unknown = unknownHandovers(buildView);
    const blocked = blockedTicks(rules);
    const readings = readingsOf(doc, rules, unknown);
    const kept = this.kept();
    const { ticks: ticked, lines } = keptChoice(rules, kept.choice, readings);
    const limits = live ? buildView?.limits ?? [] : [];
    const copyLimit = limits.find((limit) => limit.kind === 'blueprint')?.words ?? null;
    const copyCurrent = buildView?.blueprintFile.current ?? true;
    const copy = !copyCurrent && copyLimit === null && (kept.copy ?? true);
    const effect = approvalEffect(rules, ticked, copy);
    // What the approval cancels, as the rules say (the route cancels the same).
    const cancels = live ? effect.cancels.map((key) => rules.dropped.find((heist) => heist.key === key)!.title) : [];
    const dropped = buildView?.dropped ?? [];
    const takeOuts = live ? effect.takeOuts.map((key) => dropped.find((heist) => heist.key === key)?.title ?? key) : [];
    const takeOutTickable = live && dropped.some((heist) => tickKind(rules, takeOutHeistId(heist.key)) !== null);
    const unreadable = live && buildView?.status?.summary.unreadable === true;
    const statusLines = live ? buildView?.status?.lines ?? [] : [];
    const ticking = this.approvable() && (doc.build.heists.some((heist) => tickKind(rules, heist.key) !== null) || (!copyCurrent && copyLimit === null) || cancels.length > 0 || takeOutTickable || effect.takeOuts.length > 0);
    return { rules, unknown, unreadable, statusLines, status: statuses(buildView), hasStatus: buildView?.status !== undefined && buildView.status !== null, holds: this.holds(doc), limits, blocked, ticked, lines, readings, effect, copy, copyLimit, copyCurrent, cancels, takeOuts, takeOutTickable, ticking };
  }

  /** The owner's choices are made on what is drawn now. */
  private choose(ticks: ReadonlySet<string>, copy: boolean | null): void {
    const doc = this.doc();
    if (doc === null) return;
    const f = this.facts(doc);
    const kept = this.kept();
    kept.choice = choiceOf(f.rules, ticks, f.readings);
    if (copy !== null) kept.copy = copy;
    this.refusal = null;
    this.draw();
  }

  /** What a refusal stands on: Margo's turn and how each heist stands. */
  private standing(f: Facts): string {
    return JSON.stringify([this.view?.turn ?? 'idle', [...f.rules.standing].map(([key, heist]) => [key, heist.handover]), [...f.status].map(([key, heist]) => [key, heist.state])]);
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
    const keep = active !== null && (this.talk?.wrap.contains(active) === true || this.note?.form.root.contains(active) === true) ? active : null;
    const focusKey = keep === null ? active?.dataset['focus'] ?? null : null;
    const scrollLeft = this.frame?.scrollLeft ?? 0;
    const anchor = this.anchor(active);

    const build = doc.build;
    this.reconcileProfiles(doc);
    const facts = this.facts(doc);
    const kept = this.kept();
    this.followNote(doc);
    if (kept.open !== null && !build.heists.some((heist) => heist.key === kept.open)) this.closePanel(false);
    if (this.approved !== null) {
      const press = approvedStill(this.approved.press, facts.hasStatus ? stateMap(facts.status) : null, view.build === this.approved.read);
      this.approved = press === null ? null : { ...this.approved, press };
    }
    // A refusal about what has since changed goes with it.
    if (this.refusal !== null && this.refusal.on !== this.standing(facts)) this.refusal = null;
    if (this.agreeRefused !== null && this.agreeRefused.on !== this.agreeStanding()) this.agreeRefused = null;

    this.root.classList.toggle('is-large', this.layer !== null);
    this.root.classList.toggle('is-open', kept.open !== null);
    const nodes: HTMLElement[] = [this.drawHead(doc, view)];
    if (this.note?.on === null && this.live()) nodes.push(this.note.form.root);
    if (view.buildError !== undefined && view.buildError !== null && this.live()) nodes.push(this.drawReadFailed(view.buildError));
    if (facts.unreadable) nodes.push(this.drawStatusUnreadable(facts.statusLines));
    if (facts.ticking && copyOnly(build, facts)) nodes.push(this.drawAboveGap(), this.drawCopyOnly(view.build!, doc, facts));
    else if (facts.ticking) nodes.push(this.drawAboveGap(), this.drawApprove(doc, facts));
    else if (this.approvable() && this.agreeOffer(doc) !== null) nodes.push(this.drawAboveGap(), this.drawAgreeOnly(doc));
    else if (this.approved !== null) nodes.push(this.drawAboveGap(), this.drawApproved());
    nodes.push(this.drawGap(), this.drawWaves(doc, facts));
    if (this.live() && (view.build?.dropped.length ?? 0) > 0) nodes.push(this.drawDropped(view.build!, doc, facts));
    nodes.push(el('p', 'plan-waves__note', WAVES_TOGETHER_NOTE));
    if (kept.open !== null) nodes.push(this.drawPanel(doc, kept.open, facts));
    nodes.push(this.drawTail());
    this.root.replaceChildren(...nodes);

    if (this.frame !== null) this.frame.scrollLeft = scrollLeft;
    let told: HTMLElement | null = null;
    if (keep !== null) keep.focus({ preventScroll: true });
    else if (focusKey !== null) {
      const again = this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focusKey)}"]`);
      // Approve went with the last heists: GC's words for what it did take
      // the focus, not the heading.
      told = again === null && focusKey === 'approve' ? this.root.querySelector<HTMLElement>('[data-focus="approved"]') : null;
      // Agreed (#808): Agree goes and Approve, in the same box, takes the focus.
      const next = again === null && focusKey === 'agree' ? this.root.querySelector<HTMLElement>('[data-focus="approve"]') : null;
      (again ?? told ?? next ?? this.root.querySelector<HTMLElement>('[data-focus="head"]'))?.focus({ preventScroll: true });
    }
    this.placeLines();
    this.keepAnchor(anchor);
    if (told !== null) this.inSight(told);
  }

  /** GC's words for what an approval did, whole in sight: drawn over the
   * waves, they could start above the chapter's top (review 2026-12-19). */
  private inSight(node: HTMLElement): void {
    node.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
  }

  /** What the owner's hand or eyes are on, and where it stands now: the
   * card or box under the pointer or finger, else the one with the focus. */
  private anchor(active: HTMLElement | null): { readonly key: string; readonly top: number } | null {
    const hit = this.point === null || typeof document.elementFromPoint !== 'function' ? null : document.elementFromPoint(this.point.x, this.point.y);
    const under = hit !== null && this.root.contains(hit) ? hit.closest<HTMLElement>('[data-anchor]') : null;
    const node = under ?? active?.closest<HTMLElement>('[data-anchor]') ?? null;
    if (node === null || !this.root.contains(node)) return null;
    return { key: node.dataset['anchor']!, top: node.getBoundingClientRect().top };
  }

  /** Puts what the owner's hand or eyes were on back where it was, by
   * scrolling; where the scroller can't follow, the room over the waves or
   * under the large view holds the place open. */
  private keepAnchor(anchor: { readonly key: string; readonly top: number } | null): void {
    const gapNode = this.root.querySelector<HTMLElement>('.plan-waves__approved-gap');
    const aboveNode = this.root.querySelector<HTMLElement>('.plan-waves__above-gap');
    const tailNode = this.root.querySelector<HTMLElement>('.plan-waves__tail');
    const boxNode = this.layer?.querySelector<HTMLElement>('.plan-waves-layer__box') ?? null;
    if (anchor === null) {
      this.gap = 0;
      this.above = 0;
      this.tail = 0;
      if (gapNode !== null) gapNode.style.height = '0px';
      if (aboveNode !== null) aboveNode.style.height = '0px';
      if (tailNode !== null) tailNode.style.height = '0px';
      if (boxNode !== null) boxNode.style.marginBottom = '0px';
      return;
    }
    const node = this.root.querySelector<HTMLElement>(`[data-anchor="${CSS.escape(anchor.key)}"]`);
    if (node === null) return;
    const moved = node.getBoundingClientRect().top - anchor.top;
    if (Math.abs(moved) < 0.5) return;
    const scroller = this.layer ?? scrollerOf(this.root);
    const before = scroller.scrollTop;
    const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = Math.min(maxScroll, Math.max(0, before + moved));
    let rest = moved - (scroller.scrollTop - before);
    // Moved up by more than the scroller could follow: hold the place open
    // above the approve box, or over the waves.
    if (rest < -0.5) {
      if ((anchor.key === 'approve' || anchor.key === 'approve-go') && aboveNode !== null && (aboveNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        this.above = Math.max(0, this.above - rest);
        aboveNode.style.height = `${this.above}px`;
        return;
      }
      if (gapNode !== null && (gapNode.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
        this.gap = Math.max(0, this.gap - rest);
        gapNode.style.height = `${this.gap}px`;
        return;
      }
      return;
    }
    if (rest <= 0.5) return;
    // Content above grew and the scroller could not go down enough: take
    // back a gap held over the waves first.
    if (this.gap > 0 && gapNode !== null) {
      const take = Math.min(this.gap, rest);
      this.gap -= take;
      gapNode.style.height = `${this.gap}px`;
      rest -= take;
      if (rest <= 0.5) return;
    }
    // The large view had nothing under it to scroll into: hold that room
    // open below, then scroll down the rest of the way.
    if (this.layer !== null && boxNode !== null) {
      this.tail += rest;
      boxNode.style.marginBottom = `${this.tail}px`;
      const layer = this.layer;
      let tries = 0;
      const scroll = (): void => {
        if (this.layer !== layer) return;
        const room = layer.scrollHeight - layer.clientHeight;
        if (room <= 0 && tries < 5 && typeof requestAnimationFrame === 'function') {
          tries += 1;
          requestAnimationFrame(scroll);
          return;
        }
        layer.scrollTop = Math.min(layer.scrollTop + rest, Math.max(0, room));
      };
      // The room under the box counts in the scroll range once laid out.
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scroll);
      else scroll();
      return;
    }
    // The page had nothing below to scroll into: hold room at its end and
    // scroll back down, so what grew above does not move the anchor.
    if (tailNode !== null) {
      this.tail += rest;
      tailNode.style.height = `${this.tail}px`;
      const amount = rest;
      let tries = 0;
      const scroll = (): void => {
        if (this.disposed) return;
        const room = scroller.scrollHeight - scroller.clientHeight;
        if (room <= 0 && tries < 5 && typeof requestAnimationFrame === 'function') {
          tries += 1;
          requestAnimationFrame(scroll);
          return;
        }
        scroller.scrollTop = Math.min(scroller.scrollTop + amount, Math.max(0, room));
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scroll);
      else scroll();
    }
  }

  private drawHead(doc: BlueprintDocument, view: BlueprintView): HTMLElement {
    const head = el('div', 'plan-waves__head');
    const title = el('h3', 'plan-waves__title', WAVES_TITLE);
    title.id = 'plan-waves-title';
    title.tabIndex = -1;
    title.dataset['focus'] = 'head';
    head.append(title);
    if (this.isGameDev()) {
      head.append(el('span', 'pp-chip plan-waves__mode', 'GAME DEV'));
    }
    const summary = view.latest === undefined ? view.build?.status?.summary : undefined;
    if (summary !== undefined && summary.started) {
      // As the band says it: a plain count until every heist is merged,
      // then green.
      const all = summary.total > 0 && summary.merged === summary.total;
      const chip = el('span', `pp-chip plan-waves__sum${all ? ' is-done' : ''}`, all ? `all ${summary.total} merged` : `${summary.merged} of ${summary.total} merged`);
      head.append(chip);
    }
    else if (doc.shape === 'drafting') head.append(el('span', 'plan-waves__state', `A draft: ${PLANNER_NAME} can still change it until you agree the Blueprint.`));
    head.append(el('span', 'plan-waves__spacer'));
    if (this.live()) head.append(this.noteButton(null, `Add a note on ${WAVES_TITLE}`));
    if (this.layer === null) {
      const large = button('plan-flow__btn plan-waves__large', '', 'large');
      large.append(el('span', 'plan-waves__glyph', '⤢'), ' Expand');
      large.addEventListener('click', () => this.openLarge());
      head.append(large);
    } else {
      const close = button('plan-flow__btn plan-flow__btn--2', 'Close the expanded view', 'large-close');
      close.addEventListener('click', () => this.closeLarge(true));
      head.append(close);
    }
    return head;
  }

  /** GC refused or failed to say how the build stands: said, with a way to
   * read it again; what was read before stays drawn. */
  private drawReadFailed(words: string): HTMLElement {
    const box = el('div', 'plan-waves__read-failed');
    box.setAttribute('role', 'alert');
    box.append(el('p', 'plan-waves__refusal-words', `GC could not say how this build stands: ${words}`));
    const again = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Try again', 'read-again');
    again.addEventListener('click', () => this.view?.actions.readBuildAgain?.());
    box.append(again);
    return box;
  }

  /** GC sent a status it can't read: its lines as a coral alert; cards are
   * marked unknown and Approve waits. */
  private drawStatusUnreadable(lines: readonly string[]): HTMLElement {
    const box = el('div', 'plan-waves__read-failed plan-waves__status-unreadable');
    box.setAttribute('role', 'alert');
    for (const line of lines.length > 0 ? lines : [UNREADABLE_STATUS_WORDS]) box.append(el('p', 'plan-waves__refusal-words', line));
    const again = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Try again', 'read-again');
    again.addEventListener('click', () => this.view?.actions.readBuildAgain?.());
    box.append(again);
    return box;
  }

  private drawApprove(doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): HTMLElement {
    const view = this.view!;
    const build = doc.build;
    const buildView = view.build!;
    const open = build.heists.filter((heist) => tickKind(f.rules, heist.key) !== null);
    const newRepo = this.newRepoBlock(buildView);
    const wait = this.waitWords(doc, f, newRepo === null ? undefined : newRepo.wait());
    const box = el('div', 'plan-waves__approve');
    box.dataset['anchor'] = 'approve';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-approve-lead');
    box.classList.toggle('is-ready', wait === null && doc.shape === 'agreed');
    const has = (kind: TickKind): boolean => build.heists.some((heist) => tickKind(f.rules, heist.key) === kind);
    const leadWords = buildView.approvals.length === 0
      ? 'Approve the build plan'
      : has('build')
        ? 'Approve the rest of the build plan'
        : has('new-version') || has('change') || f.effect.takeOuts.length > 0 || f.cancels.length > 0 || (!f.copyCurrent && f.copyLimit === null) || f.takeOutTickable ? 'Approve what changed' : 'Try again what stopped';
    const lead = el('p', 'plan-waves__lead', leadWords);
    lead.id = 'plan-waves-approve-lead';
    box.append(lead);
    // Some heists went: what GC said of it, where Approve is.
    if (this.approved !== null) box.append(this.drawApproved());
    const holds = this.drawHolds(f.holds, f.limits, build);
    if (holds !== null) box.append(holds);
    if (!f.copyCurrent) box.append(this.drawCopy(buildView, f));
    if (newRepo !== null) box.append(newRepo.element);

    const sentence = el('p', 'plan-waves__sentence');
    sentence.id = 'plan-waves-sentence';
    sentence.setAttribute('aria-live', 'polite');
    const repo = buildView.repo ?? newRepo?.choice()?.name ?? null;
    if (repo !== null && doc.shape === 'agreed' && f.effect.refusal === null) {
      const changes = [...f.effect.ticked].filter((key) => tickKind(f.rules, key) === 'change' && f.rules.standing.get(key)?.takenOut !== true);
      const amended = changes.filter((key) => f.rules.standing.get(key)?.amend === true);
      for (const part of approveSentenceParts({ build, effect: f.effect, repo, mergedBy: buildView.mergedBy ?? 'owner', cancels: f.cancels, takeOuts: f.takeOuts, changes, amended })) {
        sentence.append(part.title ? el('b', 'plan-waves__name', part.text) : part.text);
      }
    }
    // Held back, a heist says why on its card; approved before, it is said
    // with what this approval means for it.
    const skip = new Set([...build.heists.filter((heist) => handoverIn(f.rules, heist.key) !== 'new').map((heist) => heist.key), ...f.blocked.keys()]);
    // What leaving a heist approved before unticked means is said even when
    // nothing is ticked; what moves comes only with an approval that goes.
    const later = [...leftOutWords(f.rules, f.ticked, skip), ...approvedBeforeWords(f.rules, f.effect), ...this.profileChoiceLines()];
    const left = el('ul', 'plan-waves__left');
    left.setAttribute('aria-live', 'polite');
    for (const line of later) left.append(el('li', '', line));
    box.append(sentence);
    if (sentence.textContent !== '') box.append(el('p', 'plan-waves__account', ACCOUNT_NOTE));
    box.append(left);
    const tooMany = f.limits.find((limit) => limit.kind === 'approval');
    if (tooMany !== undefined) box.append(el('p', 'plan-waves__limit', tooMany.words));
    // Ticks GC put on that the owner did not see: named, beside Approve.
    if (f.lines.length > 0) {
      const regained = el('ul', 'plan-waves__regained');
      regained.setAttribute('role', 'status');
      for (const line of f.lines) regained.append(el('li', '', line));
      box.append(regained);
    }

    const row = el('div', 'plan-waves__go-row');
    const agree = this.agreeOffer(doc);
    const takeOutOpen = (buildView.dropped ?? []).filter((heist) => tickKind(f.rules, takeOutHeistId(heist.key)) !== null).length;
    const openCount = open.length + takeOutOpen;
    const label = this.approving ? 'Approving…' : newRepo?.retrying() === true ? 'Try again' : f.ticked.size === 0 || f.ticked.size === openCount ? 'Approve' : `Approve ${f.ticked.size} of ${openCount}`;
    const go = button('plan-flow__btn plan-waves__go', label, 'approve');
    go.dataset['anchor'] = 'approve-go';
    const why = el('p', 'plan-waves__why-wait', wait ?? '');
    why.id = 'plan-waves-wait';
    go.setAttribute('aria-describedby', wait === null ? 'plan-waves-sentence' : 'plan-waves-wait');
    if (wait !== null || this.approving) go.setAttribute('aria-disabled', 'true');
    go.addEventListener('click', () => {
      if (go.getAttribute('aria-disabled') === 'true') return;
      void this.approve();
    });
    // A draft the page can agree (#808): Agree first, Approve beside it,
    // one line under both saying the next step.
    if (agree !== null) {
      const step = this.agreeStep(agree, 'plan-flow__btn plan-waves__go plan-waves__agree-go', why);
      go.setAttribute('aria-describedby', step.describedBy);
      row.append(step.go, go, why, ...step.more);
    } else row.append(go, why);
    const defaults = this.defaultProfilesWords(doc, f);
    if (defaults !== null) row.append(el('p', 'plan-waves__missing-profiles', defaults));
    // Approve waits for a note the owner sent: a way to it.
    const notes = buildView.notesWaiting ?? [];
    if (wait !== null && notes.length > 0 && wait === BUILD_REFUSAL_WORDS.notesWaiting(notes) && view.showNote !== undefined) {
      const to = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-waves__to-notes', notes.length === 1 ? 'Go to your note' : 'Go to your notes', 'to-notes');
      const first = notes[0]!.id;
      to.addEventListener('click', () => view.showNote?.(first));
      row.append(to);
    }
    box.append(row);
    if (agree !== null && this.agreeRefused !== null) box.append(this.drawAgreeRefused(this.agreeRefused.words));
    // The block says why GC could not create the repository, with what to do.
    if (this.refusal !== null && !(newRepo !== null && this.refusal.code === 'build_repository')) box.append(this.drawRefusal(this.refusal, wait !== null));
    return box;
  }

  /** Why Approve waits now, or null. */
  private waitWords(doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts, newRepo: string | null | undefined = undefined): string | null {
    const view = this.view!;
    const buildView = view.build!;
    const tickable = doc.build.heists.filter((heist) => tickKind(f.rules, heist.key) !== null && !f.blocked.has(heist.key)).length
      + (buildView.dropped ?? []).filter((heist) => tickKind(f.rules, takeOutHeistId(heist.key)) !== null).length;
    return approveWait({
      planName: view.plan.name,
      turn: view.turn ?? 'idle',
      agreed: doc.shape === 'agreed',
      repo: buildView.repo,
      ...(newRepo === undefined ? {} : { newRepo }),
      sameVersion: buildView.revision === view.blueprint.revision,
      notesWaiting: buildView.notesWaiting ?? [],
      unknown: f.unknown.size > 0,
      unreadable: f.unreadable,
      ticked: f.ticked.size,
      tickable,
      alsoDoes: f.copy || f.cancels.length > 0 || f.effect.takeOuts.length > 0,
      refusal: f.effect.refusal?.words ?? null,
    });
  }

  /** All that is left to approve is the copy of the Blueprint: one quiet
   * line with its own small button, never the big Approve box. */
  private drawCopyOnly(buildView: PlanBuildJson, doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): HTMLElement {
    const repo = buildView.repo ?? 'the repository';
    const before = buildView.approvals.some((approval) => approval.blueprintFile);
    const box = el('div', 'plan-waves__copy-only');
    box.dataset['anchor'] = 'approve';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-copy-only');
    if (this.approved !== null) box.append(this.drawApproved());
    const line = el('p', 'plan-waves__copy-line');
    line.id = 'plan-waves-copy-only';
    line.append(
      before ? `Every heist is handed over. The copy of the Blueprint in ${repo} is from an earlier version: ` : `Every heist is handed over. The Blueprint is not in ${repo} yet: `,
      el('code', '', buildView.blueprintFile.path),
      '. Anyone who can see the repository can read it.',
    );
    const wait = this.waitWords(doc, { ...f, copy: true, effect: approvalEffect(f.rules, new Set(), true) });
    const go = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-waves__copy-go', this.approving ? 'Approving…' : before ? `Update the copy in ${repo}` : `Put the Blueprint in ${repo}`, 'approve');
    go.dataset['anchor'] = 'approve-go';
    const why = el('span', 'plan-waves__why-wait', wait ?? '');
    why.id = 'plan-waves-wait';
    go.setAttribute('aria-describedby', wait === null ? line.id : `${line.id} ${why.id}`);
    const agree = this.agreeOffer(doc);
    const step = agree === null ? null : this.agreeStep(agree, 'plan-flow__btn plan-flow__btn--sm plan-waves__agree-go', why);
    if (step !== null) go.setAttribute('aria-describedby', `${line.id} ${step.describedBy}`);
    if (wait !== null || this.approving) go.setAttribute('aria-disabled', 'true');
    go.addEventListener('click', () => {
      if (go.getAttribute('aria-disabled') === 'true') return;
      this.kept().copy = true;
      void this.approve();
    });
    const row = el('div', 'plan-waves__go-row');
    if (step === null) row.append(go, why);
    else row.append(step.go, go, why, ...step.more);
    box.append(line, row);
    if (step !== null && this.agreeRefused !== null) box.append(this.drawAgreeRefused(this.agreeRefused.words));
    if (this.refusal !== null) box.append(this.drawRefusal(this.refusal, wait !== null));
    return box;
  }

  /** A draft with nothing to approve yet that the page can agree (#808):
   * its own quiet box, Agree the Blueprint and its line. */
  private drawAgreeOnly(doc: BlueprintDocument): HTMLElement {
    const agree = this.agreeOffer(doc)!;
    const box = el('div', 'plan-waves__copy-only plan-waves__agree-only');
    box.dataset['anchor'] = 'approve';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-agree-lead');
    if (this.approved !== null) box.append(this.drawApproved());
    const lead = el('p', 'plan-waves__copy-line', 'Nothing in this version waits to be approved. It is a draft: agree the Blueprint once it says what you want.');
    lead.id = 'plan-waves-agree-lead';
    const why = el('span', 'plan-waves__why-wait');
    why.id = 'plan-waves-wait';
    const step = this.agreeStep(agree, 'plan-flow__btn plan-flow__btn--sm plan-waves__agree-go', why, '');
    const row = el('div', 'plan-waves__go-row');
    row.append(step.go, why, ...step.more);
    box.append(lead, row);
    if (this.agreeRefused !== null) box.append(this.drawAgreeRefused(this.agreeRefused.words));
    return box;
  }

  /** Agree the Blueprint (#808), and the box's line in `why`: why it waits
   * (GC's words when GC says the version can't be agreed), else that this
   * is a draft to agree first and then approve (`ready`). `more`: the way
   * to the note GC's words are about. */
  private agreeStep(agree: PlanBuildAgreeJson, className: string, why: HTMLElement, ready = AGREE_FIRST_WORDS): { readonly go: HTMLButtonElement; readonly more: readonly HTMLElement[]; readonly describedBy: string } {
    const view = this.view!;
    const wait = this.agreeWords(agree);
    // A refused press whose words GC's view now says too (a card asked
    // since, say): said once, in the refusal where the button is, which
    // describes the buttons in place of the empty line.
    const refused = this.agreeRefused?.words.trim() ?? null;
    const repeated = wait !== null && refused !== null && refused === wait.trim();
    const describedBy = repeated ? AGREE_REFUSED_ID : why.id;
    why.textContent = repeated ? '' : wait ?? ready;
    why.dataset['agree'] = wait === null ? 'ready' : 'waits';
    const go = button(className, this.agreeing ? 'Agreeing…' : 'Agree the Blueprint', 'agree');
    go.dataset['anchor'] = 'approve-go';
    go.setAttribute('aria-describedby', describedBy);
    if (wait !== null || this.agreeing) go.setAttribute('aria-disabled', 'true');
    go.addEventListener('click', () => {
      if (go.getAttribute('aria-disabled') === 'true') return;
      void this.agree();
    });
    const more: HTMLElement[] = [];
    // GC says a note the owner sent waits: a way to it, as Approve has.
    const notes = view.build?.notesWaiting ?? [];
    if (wait !== null && !agree.ready && notes.length > 0 && view.showNote !== undefined) {
      const to = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-waves__to-notes', notes.length === 1 ? 'Go to your note' : 'Go to your notes', 'to-notes');
      const first = notes[0]!.id;
      to.addEventListener('click', () => view.showNote?.(first));
      more.push(to);
    }
    // Margo owes answers and is not drawing them (#808 A6): the way to Ask
    // her again, under her conversation.
    const askAgain = view.actions.goAskAgain;
    if (wait !== null && !agree.ready && (view.askAgain ?? null) !== null && askAgain !== undefined) {
      const to = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-waves__to-margo', `Go to ${PLANNER_NAME}`, 'to-margo');
      to.addEventListener('click', () => askAgain());
      more.push(to);
    }
    return { go, more, describedBy };
  }

  /** GC's words for a press of Agree that did not go, where the button is;
   * the button stays to press again. */
  private drawAgreeRefused(words: string): HTMLElement {
    const box = el('div', 'plan-waves__refusal plan-waves__agree-refused');
    box.id = AGREE_REFUSED_ID;
    box.setAttribute('role', 'alert');
    box.append(el('p', 'plan-waves__refusal-words', words));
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
        check: (name, host, owner) => check(name, host, owner),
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
    // Who can read it, said before it goes in.
    path.append('at ', el('code', '', buildView.blueprintFile.path), ', for the minions and for you to read there. Anyone who can see the repository can read it.');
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
        const answer = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', hold.board === true ? 'Open board' : 'Answer it', `answer:${hold.key}`);
        answer.addEventListener('click', () => this.view?.actions.openDeckAt(hold.key));
        item.append(answer);
      } else if (hold.reason === 'newer' && card?.status === 'answered' && this.view?.showDecision !== undefined) {
        // The answer it waits to be drawn from, in Decisions (owner ruling 2026-12-19).
        const show = this.view.showDecision;
        const see = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'See your answer', `answered:${hold.key}`);
        see.addEventListener('click', () => { show(hold.key); });
        item.append(see);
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

  /** Heists handed over before that this version no longer has: what each
   * is now, in GC's words when it has started. */
  private drawDropped(buildView: PlanBuildJson, doc: BlueprintDocument & { readonly build: BuildPlan }, f: Facts): HTMLElement {
    const box = el('div', 'plan-waves__dropped');
    box.dataset['anchor'] = 'dropped';
    box.setAttribute('role', 'group');
    box.setAttribute('aria-labelledby', 'plan-waves-dropped-title');
    const title = el('p', 'plan-waves__p-label', 'No longer in the plan');
    title.id = 'plan-waves-dropped-title';
    const list = el('ul', 'plan-waves__dropped-list');
    const titleOf = (key: string): string | null => doc.build.heists.find((heist) => heist.key === key)?.title ?? null;
    for (const heist of buildView.dropped) {
      const now = f.status.get(heist.key);
      const item = el('li', 'plan-waves__dropped-item');
      item.dataset['key'] = heist.key;
      item.dataset['started'] = String(heist.started);
      item.dataset['takeOut'] = String(heist.takeOut);
      const known = now === undefined ? null : statusLook(now);
      const takeOutKey = takeOutHeistId(heist.key);
      const tickedTakeOut = heist.started && !heist.takeOut && f.ticked.has(takeOutKey);
      let words: string;
      if (!heist.started) words = 'Approved before, not started. The next approval cancels it.';
      else if (heist.takeOut) words = now === undefined ? 'GC is taking it out.' : known === null || !known.known ? UNKNOWN_WORDS : known.words;
      else if (now === undefined || known === null || !known.known) words = known?.known === false ? UNKNOWN_WORDS : `It started, so it finishes as you approved it.${tickedTakeOut ? '' : ' Unticked, it stays as built.'}`;
      // Its pull request waits for the owner: keep the work or let it go.
      else if (now.state === 'ready-to-merge') words = 'Its pull request is ready for you to merge: merge it to keep the work, or close it to let it go.';
      else if (now.state === 'merged') words = `${known.words}. It was built as you approved it.${tickedTakeOut ? '' : ' Unticked, it stays as built.'}`;
      else words = `${known.words}.${tickedTakeOut ? '' : ' Unticked, it stays as built.'}`;
      item.append(el('b', '', heist.title), ` — ${words}`);
      if (now !== undefined && (now.state === 'ready-to-merge' || now.state === 'failed' || now.state === 'held')) {
        const links = this.stoppedLinks(heist.title, now, now.state !== 'ready-to-merge');
        if (links !== null) item.append(' ', links);
      }
      if (heist.takeOut && now?.changed) item.append(el('p', 'plan-waves__handover', sentenceOf(now.changed)!));
      if (heist.started && !heist.takeOut) {
        if (!f.unknown.has(heist.key) && f.rules.dropped.some((dropped) => dropped.key === heist.key)) {
          const label = el('label', 'plan-waves__tick plan-waves__dropped-tick');
          const tick = el('input', 'plan-waves__tick-box');
          tick.type = 'checkbox';
          tick.checked = tickedTakeOut;
          tick.dataset['focus'] = `tick:${takeOutKey}`;
          tick.setAttribute('aria-label', `Take ${heist.title} out`);
          tick.disabled = this.approving;
          tick.addEventListener('change', () => this.setTick(takeOutKey, tick.checked));
          label.append(tick, el('span', '', 'Take it out'));
          item.append(' ', label);
          if (now !== undefined && ['working', 'with-perkins', 'merging'].includes(now.state)) {
            item.append(el('p', 'plan-waves__dropped-note', 'It finishes first and is taken out after. To stop it now instead, ask Gru.'));
          }
        }
        const waiters = heist.moves.map(titleOf).filter((name): name is string => name !== null);
        const same = (heist.sameWork ?? []).filter((key) => !heist.moves.includes(key)).map(titleOf).filter((name): name is string => name !== null);
        if (waiters.length > 0) item.append(el('p', 'plan-waves__dropped-note', `Still waited on by ${joinNames(waiters)}.`));
        if (same.length > 0) item.append(el('p', 'plan-waves__dropped-note', `Builds the same requirements: ${joinNames(same)}.`));
      }
      list.append(item);
    }
    box.append(title, list);
    return box;
  }

  private drawRefusal(refusal: Refusal, waits: boolean): HTMLElement {
    const box = el('div', 'plan-waves__refusal');
    box.setAttribute('role', 'alert');
    box.dataset['code'] = refusal.code;
    box.append(el('p', 'plan-waves__refusal-words', refusal.words));
    const next = this.nextStep(refusal, waits);
    if (next !== null) box.append(next);
    return box;
  }

  /** What the owner can do about a refusal, when the page can help. A
   * press again waits while Approve does. */
  private nextStep(refusal: Refusal, waits: boolean): HTMLElement | null {
    switch (refusal.code) {
      case 'build_interrupted':
      case 'plan_unreachable':
      case 'plan_failed':
      case 'build_refused': {
        const again = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', refusal.code === 'build_interrupted' ? 'Approve again' : 'Try again', 'again');
        if (waits || this.approving) again.setAttribute('aria-disabled', 'true');
        again.addEventListener('click', () => {
          if (again.getAttribute('aria-disabled') === 'true') return;
          void this.approve();
        });
        return again;
      }
      case 'build_held': {
        if (refusal.card === null) return null;
        const key = refusal.card;
        const card = this.view?.questions.find((question) => question.key === key);
        const answer = button('plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', card?.card.board !== undefined ? 'Open board' : 'Answer it', 'refusal-answer');
        answer.addEventListener('click', () => this.view?.actions.openDeckAt(key));
        return answer;
      }
      case 'build_stale':
      case 'build_changed':
        if (!refusal.queue) return el('p', 'plan-waves__refusal-next', 'The build plan below is the newest version now: read it, then approve it.');
        return el('p', 'plan-waves__refusal-next', 'The build plan below says how each heist stands now: read it, then approve what is left.');
      case 'build_overtaken':
        return el('p', 'plan-waves__refusal-next', 'The build plan below says how each heist stands now: read it, then approve what is left.');
      default:
        return null;
    }
  }

  /** The place kept over the waves while what went above them would move
   * what the owner's hand is on. */
  private drawGap(): HTMLElement {
    const gap = el('div', 'plan-waves__approved-gap');
    gap.setAttribute('aria-hidden', 'true');
    gap.style.height = `${this.gap}px`;
    return gap;
  }

  /** The place kept above the approve box when what is above it shrank. */
  private drawAboveGap(): HTMLElement {
    const gap = el('div', 'plan-waves__above-gap');
    gap.setAttribute('aria-hidden', 'true');
    gap.style.height = `${this.above}px`;
    return gap;
  }

  /** Room held at the end of the waves so the page can scroll back down
   * when what is above the anchor grew. */
  private drawTail(): HTMLElement {
    const tail = el('div', 'plan-waves__tail');
    tail.setAttribute('aria-hidden', 'true');
    tail.style.height = `${this.tail}px`;
    return tail;
  }

  private drawApproved(): HTMLElement {
    const done = el('p', 'plan-waves__approved', this.approved!.words);
    done.setAttribute('role', 'status');
    done.tabIndex = -1;
    done.dataset['focus'] = 'approved';
    done.dataset['anchor'] = 'approved';
    return done;
  }

  private drawWaves(doc: BlueprintDocument & { readonly build: BuildPlan }, facts: Facts): HTMLElement {
    const frame = el('div', 'plan-waves__frame');
    frame.setAttribute('role', 'region');
    frame.setAttribute('aria-label', 'The waves');
    frame.setAttribute('aria-describedby', 'plan-waves-more');
    // Scrolls sideways when the columns are wider than the page: from the
    // keyboard too.
    frame.tabIndex = 0;
    const grid = el('div', 'plan-waves__grid');
    const columns = waveColumns(doc);
    grid.style.setProperty('--waves', String(columns.length));
    // How many waves stand side by side: the panel stacks them when it is
    // too narrow for each at 220px (plan-waves.css).
    frame.dataset['columns'] = columns.length > 8 ? 'many' : String(columns.length);
    // Heists that wait for nothing stand side by side: at the same time.
    grid.classList.toggle('is-one', columns.length === 1 && (columns[0]?.cards.length ?? 0) > 1);
    // One heist in all: the only item, which the large view gives the row.
    grid.classList.toggle('is-lone', columns.length === 1 && columns[0]?.cards.length === 1);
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
    // More columns than fit: said, with the keys that reach them.
    const more = el('p', 'plan-waves__more', 'More columns to the right: scroll sideways, or press Tab to reach the waves and use the arrow keys.');
    more.id = 'plan-waves-more';
    more.hidden = true;
    const wrap = el('div', 'plan-waves__frame-wrap');
    wrap.append(frame, more);
    this.frame = frame;
    this.grid = grid;
    this.svg = svg;
    this.resize?.disconnect();
    if (typeof ResizeObserver === 'function') {
      // The frame too: once the columns are at their narrowest, a narrower
      // pane shrinks the frame alone, and the hint must still come.
      this.resize = new ResizeObserver(() => this.placeLines());
      this.resize.observe(grid);
      this.resize.observe(frame);
    }
    return wrap;
  }

  private drawCard(card: WaveCard, facts: Facts): HTMLElement {
    const item = el('li', 'plan-waves__card');
    item.dataset['key'] = card.key;
    item.dataset['column'] = String(card.column);
    item.dataset['anchor'] = `card:${card.key}`;
    const status = facts.status.get(card.key);
    const handover = handoverIn(facts.rules, card.key);
    const unknown = facts.unknown.has(card.key) || facts.unreadable;
    const live = this.view?.latest === undefined;
    const look = status === undefined || status.state === 'planned' ? null : statusLook(status);
    item.dataset['handover'] = unknown ? 'unknown' : handover;
    const tone: WaveTone = !live || unknown ? 'quiet' : look !== null ? look.tone : handover === 'failed' ? 'stopped' : 'quiet';
    item.dataset['tone'] = tone;
    const open = this.kept().open;
    item.classList.toggle('is-open', open === card.key);
    const describedBy = `plan-waves-c-${card.key}`;
    const rowId = `plan-waves-r-${card.key}`;
    const title = button('plan-waves__open', card.title, `card:${card.key}`);
    title.setAttribute('aria-expanded', String(open === card.key));
    title.setAttribute('aria-controls', PANEL_ID);
    // What the heist is now is heard at its title, before what it builds;
    // the tick itself is heard as a checkbox, once, on its own.
    title.setAttribute('aria-describedby', live ? `${rowId}-say ${describedBy}` : describedBy);
    title.addEventListener('click', () => this.openPanel(card.key, true));
    const body = el('div', 'plan-waves__card-body');
    body.id = describedBy;
    const doc = this.doc();
    const heist = doc?.build.heists.find((entry) => entry.key === card.key);
    const savedProfile = heist === undefined ? card.profile : this.effectiveProfileOf(doc!, heist);
    // A game heist still to hand over with no profile in the Blueprint goes
    // as GC's default until the owner picks one. One handed over before game
    // mode shows no choice here, but if it is handed over again it goes with
    // the profile it ran on, else `engineer` (#799).
    const effectiveProfile = savedProfile ?? (heist !== undefined && handover === 'new' && this.isGameDev() ? DEFAULT_BUILD_HEIST_PROFILE : undefined);
    if (effectiveProfile !== undefined && heist !== undefined) {
      const choices = this.view?.build?.profiles ?? [];
      const editable = live && this.approvable() && handover === 'new' && !this.approving && choices.length > 0;
      const wrapper = el('div', 'plan-waves__profile');
      wrapper.dataset['profile'] = effectiveProfile;
      if (editable) {
        const label = el('label', 'plan-waves__profile-label', 'Profile');
        const select = el('select', 'pp-input plan-waves__profile-select');
        select.dataset['focus'] = `profile:${card.key}`;
        const selected = this.kept().profiles.get(card.key)?.profile ?? effectiveProfile;
        for (const choice of choices) {
          const option = el('option', '', profileChoiceWords(choice));
          option.value = choice.profile;
          if (choice.profile === selected) option.selected = true;
          select.append(option);
        }
        select.value = selected;
        select.disabled = this.approving;
        select.setAttribute('aria-label', `Task profile for ${card.title}`);
        select.addEventListener('change', (event) => {
          event.stopPropagation();
          const target = event.target as HTMLSelectElement;
          const kept = this.kept();
          // Compare with the saved effective profile: choosing a different
          // profile (even the Blueprint's own) is kept explicitly; choosing
          // the saved one needs no entry. Approval compares to the Blueprint
          // profile, so choosing the Blueprint truly clears an override.
          if (target.value === effectiveProfile) kept.profiles.delete(card.key);
          else if (doc !== null) kept.profiles.set(card.key, { profile: target.value, reading: profileReading(doc, heist) });
          kept.profileNotes = null;
          this.refusal = null;
          this.draw();
        });
        label.append(select);
        wrapper.append(label);
      } else {
        const choice = choices.find((entry) => entry.profile === effectiveProfile);
        wrapper.append(el('span', 'plan-waves__profile-chip', choice === undefined
          ? `Profile: ${effectiveProfile}`
          : `Profile: ${profileChoiceWords(choice)}`));
      }
      body.append(wrapper);
    } else if (this.isGameDev() && heist !== undefined) {
      const wrapper = el('div', 'plan-waves__profile plan-waves__profile--none');
      wrapper.append(el('span', 'plan-waves__profile-chip', 'No task profile: handed over before game mode'));
      body.append(wrapper);
    }
    const builds = el('ul', 'plan-waves__builds');
    const shownBuilds = this.layer === null ? CARD_REQUIREMENTS : card.builds.length;
    for (const part of card.builds.slice(0, shownBuilds)) {
      const line = el('li', 'plan-waves__build');
      line.append(el('span', 'plan-waves__rid', part.id), ' ', el('span', '', part.text));
      builds.append(line);
    }
    body.append(builds);
    // A heist that builds no requirement (a new repository's set-up) says what it does, and so why it comes first.
    if (card.builds.length === 0) {
      const goal = this.doc()?.build.heists.find((heist) => heist.key === card.key)?.goal;
      if (goal !== undefined) body.append(el('p', 'plan-waves__goal', goal));
    }
    // The host said CI can't run in the repository GC created, or why its CI
    // job never started: said here until the set-up is merged.
    const ci = status?.ciNote ?? (card.builds.length === 0 ? this.view?.build?.newRepository?.created?.ci ?? null : null);
    if (live && ci !== null && status?.state !== 'merged') {
      const note = el('p', 'plan-waves__ci');
      note.setAttribute('role', 'note');
      note.append(...withCommands(ci));
      body.append(note);
    }
    if (card.builds.length > shownBuilds) {
      const rest = card.builds.length - shownBuilds;
      const more = button('plan-waves__more-reqs', `and ${rest} more`, `more:${card.key}`);
      more.setAttribute('aria-label', `${card.title} builds ${rest} more: open it`);
      more.addEventListener('click', () => this.openPanel(card.key, true));
      body.append(more);
    }
    if (card.why !== null) body.append(el('p', 'plan-waves__after', card.why));
    // The page's own note; else what GC says of another approval of it
    // beside its work ("version 2's change follows once this is merged").
    // An unknown handover is said once, on its row below.
    const changes = live && !unknown ? facts.rules.standing.get(card.key)?.changes ?? [] : [];
    const note = !live || unknown ? null : this.handoverNote(card.key, handover, status, facts, changes);
    if (note !== null) body.append(el('p', 'plan-waves__handover', note));
    if (changes.length > 0) {
      const list = el('ul', 'plan-waves__changes plan-waves__changes--card');
      for (const change of changes) list.append(el('li', '', cutAtWord(changeLine(change))));
      body.append(list);
    }
    if (live && (handover === 'failed' || status?.state === 'failed')) {
      const links = this.stoppedLinks(card.title, status);
      if (links !== null) body.append(links);
    }
    item.append(title, body);
    if (live) item.append(this.drawRow(card, facts, status, rowId));
    return item;
  }

  /** On a card approved before, how it stands against this version; the
   * status' own clause stands beside it when GC has one. */
  private handoverNote(key: string, handover: string, status: HeistStatus | undefined, facts: Facts, changes: readonly BuildHeistChange[] = [], panel = false): string | null {
    const clause = sentenceOf(status?.changed ?? null);
    switch (handover) {
      case 'changed':
      case 'started': {
        if (panel && changes.length > 0) return clause;
        const primary = changes.length > 0
          ? `Changed since you approved it: ${changes.length} ${changes.length === 1 ? 'thing' : 'things'}`
          : handover === 'started' ? startedWords(facts.rules, key) : 'Changed since you approved it.';
        return [primary, clause !== null && clause !== primary ? clause : null].filter((part): part is string => part !== null).join(' ') || null;
      }
      case 'failed': {
        // GC's words on the row say why it stopped; with no status, the
        // card says that it did.
        const why = status === undefined || status.state === 'planned' ? 'It stopped.' : null;
        const standing = facts.rules.standing.get(key);
        const retry = facts.ticking
          ? standing?.hasBase === true && standing.takenOut !== true
            ? standing.baseMerged === true
              ? 'Try it again hands the change to a new minion, who changes that work.'
              : 'Try it again hands the change to a new minion, who changes that work once it is merged.'
            : standing?.takenOut === true && !standing.baseMerged
              ? 'Try it again hands it to a new minion, who starts from the beginning once its earlier version is taken out.'
              : 'Try it again hands it to a new minion, who starts from the beginning.'
          : null;
        return [why, retry, clause].filter((part): part is string => part !== null).join(' ') || null;
      }
      default: return clause;
    }
  }

  /** Where to look at a heist that stopped: its job on BUILD, and its pull
   * request when it has one. Null when GC names neither. */
  private stoppedLinks(title: string, status: HeistStatus | undefined, job = true): HTMLElement | null {
    if (status === undefined || ((!job || status.jobId === null) && status.prUrl === null)) return null;
    const links = el('span', 'plan-waves__stopped-links');
    if (job && status.jobId !== null) {
      const job = el('a', 'plan-waves__link', 'See it on BUILD');
      job.href = jobHref(status.jobId);
      job.setAttribute('aria-label', `See ${title} on BUILD`);
      links.append(job);
    }
    if (status.prUrl !== null) {
      const pr = el('a', 'plan-waves__link', 'Its pull request ↗');
      pr.href = status.prUrl;
      pr.target = '_blank';
      pr.rel = 'noopener noreferrer';
      pr.setAttribute('aria-label', `The pull request for ${title}`);
      links.append(pr);
    }
    return links;
  }

  /** The card's row: what the heist is now, and its tick beside it while
   * Approve can hand it over (or why it can't be ticked). It keeps its
   * height whatever it says. */
  private drawRow(card: WaveCard, facts: Facts, status: HeistStatus | undefined, id: string): HTMLElement {
    const row = el('div', 'plan-waves__row');
    row.id = id;
    const handover = handoverIn(facts.rules, card.key);
    const unknown = facts.unknown.has(card.key) || facts.unreadable;
    const kind = unknown ? null : tickKind(facts.rules, card.key);
    const shown = status !== undefined && status.state !== 'planned';
    // What the heist is now, described at the card's title: the tick is not
    // part of it (heard once, as the checkbox it is).
    const say = el('span', 'plan-waves__row-say');
    say.id = `${id}-say`;
    if (unknown) say.append(el('span', 'plan-waves__chip plan-waves__chip--quiet', UNKNOWN_WORDS));
    else if (shown) say.append(this.statusChip(card, status));
    else if (!(facts.ticking && kind !== null)) say.append(el('span', 'plan-waves__row-words', handover === 'new' ? 'Not approved yet' : 'Approved'));
    const why = facts.ticking && kind !== null ? facts.blocked.get(card.key) : undefined;
    if (why !== undefined) say.append(el('span', 'plan-waves__row-words', why));
    if (say.childElementCount === 0) say.hidden = true;
    row.append(say);
    let tick = false;
    if (facts.ticking && kind !== null && why === undefined) {
      tick = true;
      const words = tickWords(facts.rules, card.key, card.title);
      const label = el('label', 'plan-waves__tick');
      const box = el('input', 'plan-waves__tick-box');
      box.type = 'checkbox';
      box.checked = facts.ticked.has(card.key);
      box.dataset['focus'] = `tick:${card.key}`;
      box.setAttribute('aria-label', words.aria);
      box.disabled = this.approving;
      box.addEventListener('change', () => this.setTick(card.key, box.checked));
      label.append(box, el('span', '', words.label));
      row.append(label);
    }
    row.classList.toggle('is-both', tick && say.hidden !== true);
    return row;
  }

  /** What the heist is now, in GC's words and colour; ready for the
   * owner's merge, it leads to the pull request. */
  private statusChip(card: WaveCard, status: HeistStatus): HTMLElement {
    const look = statusLook(status);
    if (look.known && status.state === 'ready-to-merge' && status.prUrl !== null) {
      const link = el('a', `plan-waves__chip plan-waves__chip--${look.tone} plan-waves__pr`);
      link.append(look.words, el('span', 'plan-waves__pr-arrow', ' ↗'));
      link.href = status.prUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.dataset['focus'] = `pr:${card.key}`;
      link.setAttribute('aria-label', `${look.words}: open the pull request for ${card.title}`);
      return link;
    }
    const chip = el('span', `plan-waves__chip plan-waves__chip--${look.tone}`, look.words);
    chip.title = look.words;
    return chip;
  }

  // ── Ticks and Approve ──

  private setTick(key: string, on: boolean): void {
    const doc = this.doc();
    if (this.view === null || doc === null) return;
    const f = this.facts(doc);
    const next = on ? tickHeist(f.rules, f.ticked, key) : untickHeist(f.rules, f.ticked, key);
    this.choose(next, null);
  }

  private async approve(): Promise<void> {
    const view = this.view;
    const doc = this.doc();
    const buildView = view?.build;
    const approve = view?.actions.approveBuild;
    if (view === null || doc === null || buildView === null || buildView === undefined || buildView.sha256 === null || approve === undefined || this.approving) return;
    const f = this.facts(doc);
    const newRepo = this.newRepoBlock(buildView);
    if (this.waitWords(doc, f, newRepo === null ? undefined : newRepo.wait()) !== null) return;
    const before = stateMap(f.status);
    // What is on the screen is what is sent.
    const selected = [...f.effect.ticked, ...f.effect.takeOuts.map(takeOutHeistId)];
    // A plan without a repository names the one GC creates first.
    const repository = buildView.repo === null ? this.newRepo?.choice() ?? null : null;
    if (buildView.repo === null && buildView.newRepository !== undefined && buildView.newRepository !== null && repository === null) return;
    const profileChoices: Record<string, string> = {};
    if (buildView.gameDev === true) {
      const going = new Set(f.effect.going);
      for (const heist of doc.build.heists) {
        if (!going.has(heist.key) || handoverIn(f.rules, heist.key) !== 'new') continue;
        const chosen = this.proposedProfileOf(doc, heist);
        if (chosen !== undefined && chosen !== heist.profile) profileChoices[heist.key] = chosen;
      }
    }
    // Where the focus was at the press: a read while GC answers can draw
    // Approve away and put the focus on the heading first.
    const pressedFrom = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement.dataset['focus'] ?? null : null;
    this.approving = true;
    this.refusal = null;
    this.approved = null;
    this.draw();
    try {
      const result = await approve.call(view.actions, {
        revision: buildView.revision, sha256: buildView.sha256, selected, blueprintFile: f.copyCurrent || f.copy,
        ...(repository === null ? {} : { repository }),
        ...(buildView.gameDev === true ? { profiles: profileChoices } : {}),
      });
      this.approved = { words: result.words, press: pressOf(result.handedOver.map((entry) => entry.key), before), read: this.view?.build };
      const kept = this.kept();
      kept.choice = null;
      kept.copy = null;
      // A pick on a heist that did not go stays for the next approval.
      for (const key of f.effect.going) kept.profiles.delete(key);
      kept.profileNotes = null;
    } catch (error) {
      const now = this.doc();
      this.refusal = refusalOf(error, now === null ? '' : this.standing(this.facts(now)));
    } finally {
      this.approving = false;
    }
    if (this.disposed) return;
    this.draw();
    // Approve went with the last heists: what happened takes the focus,
    // from where it fell (the page, or the heading a draw put it on). In
    // that order: a selector list would give the first in the page, the head.
    const pick = (key: string): HTMLElement | null => this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
    const active = document.activeElement;
    const fell = active === null || active === document.body || (active === pick('head') && pressedFrom !== 'head');
    if (pressedFrom !== null && pick(pressedFrom) === null && fell) (pick('approved') ?? pick('approve') ?? pick('head'))?.focus({ preventScroll: true });
    const told = pick('approved');
    if (told !== null) this.inSight(told);
  }

  /** Agree the version on screen (#808): GC writes the next version
   * agreed. The plan is read again before the press answers, so Approve is
   * live in the same box when it does; the focus goes from Agree to it. */
  private async agree(): Promise<void> {
    const view = this.view;
    const doc = this.doc();
    const buildView = view?.build;
    const press = view?.actions.agreeBlueprint;
    if (view === null || doc === null || buildView === null || buildView === undefined || buildView.sha256 === null || press === undefined || this.agreeing) return;
    const agree = this.agreeOffer(doc);
    if (agree === null || this.agreeWords(agree) !== null) return;
    this.agreeing = true;
    this.agreeRefused = null;
    this.draw();
    try {
      await press.call(view.actions, { revision: buildView.revision, sha256: buildView.sha256 });
    } catch (error) {
      this.agreeRefused = { words: agreeFailedWords(error), on: this.agreeStanding() };
    } finally {
      this.agreeing = false;
    }
    if (this.disposed) return;
    this.draw();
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
    if (this.tail > 0) box.style.marginBottom = `${this.tail}px`;
    layer.append(box);
    // The Blueprint keeps the waves' height while they are away, so nothing below them jumps.
    this.away.style.height = `${this.root.offsetHeight}px`;
    (this.lentTo ?? this.mount).replaceChildren(this.away);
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
    this.tail = 0;
    (this.lentTo ?? this.mount).replaceChildren(this.root);
    if (typeof layer.close === 'function' && layer.open) layer.close();
    layer.remove();
    document.body.classList.remove('plan-waves-open');
    if (this.disposed) return;
    this.draw();
    if (returnFocus) this.root.querySelector<HTMLElement>('[data-focus="large"]')?.focus({ preventScroll: true });
  }

  // ── The lines ──

  /** Join each heist to what waits for it, from where the cards stand. On
   * a phone the columns stand one under the other, and the words say it.
   * Columns past the frame's right edge are said under it. */
  private placeLines(): void {
    const grid = this.grid;
    const svg = this.svg;
    const doc = this.doc();
    if (grid === null || svg === null || doc === null || !grid.isConnected) return;
    const more = this.root.querySelector<HTMLElement>('#plan-waves-more');
    if (more !== null && this.frame !== null) {
      // Only when a column is really out of sight, not a few pixels of padding.
      const frame = this.frame.getBoundingClientRect();
      more.hidden = ![...grid.querySelectorAll<HTMLElement>('.plan-waves__col')].some((col) => {
        const box = col.getBoundingClientRect();
        return box.right > frame.right + 1 || box.left < frame.left - 1;
      });
    }
    svg.replaceChildren();
    // One under the other (a phone, or a panel too narrow for the columns):
    // no lines between them.
    if (isPhone() || grid.offsetWidth === 0 || getComputedStyle(svg).display === 'none') {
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
    // The grid's own size, never its scroll size: the drawing is inside it
    // and must not grow it (a wider drawing would keep the frame scrolling).
    svg.setAttribute('width', String(grid.clientWidth));
    svg.setAttribute('height', String(grid.clientHeight));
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
    const kept = this.kept();
    if (kept.open !== null && kept.open !== key) this.closePanel(false);
    kept.open = key;
    this.draw();
    const panel = this.root.querySelector<HTMLElement>(`#${PANEL_ID}`);
    panel?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' });
    if (focus) panel?.querySelector<HTMLElement>('.plan-waves__p-title')?.focus({ preventScroll: true });
  }

  private closePanel(returnFocus: boolean): void {
    const kept = this.kept();
    const was = kept.open;
    if (was === null) return;
    if (this.talk !== null) kept.drafts.set(this.talk.key, this.talk.box.value);
    this.talk = null;
    if (this.note !== null && this.note.on === was) this.leaveNote();
    kept.open = null;
    if (!returnFocus) return;
    this.draw();
    this.root.querySelector<HTMLElement>(`[data-focus="card:${CSS.escape(was)}"]`)?.focus();
  }

  private drawPanel(doc: BlueprintDocument & { readonly build: BuildPlan }, key: string, facts: Facts): HTMLElement {
    const view = this.view!;
    const heist = doc.build.heists.find((entry) => entry.key === key)!;
    const panel = el('section', 'plan-flow__panel plan-waves__panel');
    panel.id = PANEL_ID;
    panel.dataset['anchor'] = 'panel';
    // On a phone it is a sheet from the bottom, as a step's is: shown open.
    panel.dataset['open'] = 'true';
    panel.setAttribute('aria-labelledby', `${PANEL_ID}-title`);
    panel.addEventListener('keydown', (event) => {
      // Escape in a note's form cancels the note, not the panel.
      if (event.key !== 'Escape' || event.defaultPrevented) return;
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
    const live = view.latest === undefined;
    let shownState: string | null = null;
    if (now !== undefined && now.state !== 'planned' && live) {
      const look = statusLook(now);
      shownState = look.words;
      inner.append(el('p', `plan-waves__chip plan-waves__chip--${look.tone} plan-waves__p-state`, look.words));
      // GC's words carry the reason ("Failed: …"): it is said once.
      if (now.reason !== null && !look.words.includes(now.reason)) inner.append(el('p', 'plan-flow__p-hint', now.reason));
    }
    const handover = handoverIn(facts.rules, key);
    const unknown = facts.unknown.has(key) || facts.unreadable;
    const changes = live && !unknown ? facts.rules.standing.get(key)?.changes ?? [] : [];
    const note = !live ? null : unknown ? UNKNOWN_WORDS : this.handoverNote(key, handover, now, facts, changes, true);
    if (note !== null && note !== now?.reason && note !== shownState) inner.append(el('p', 'plan-flow__p-hint plan-waves__handover', note));
    if (changes.length > 0) {
      const box = el('div', 'plan-waves__p-part plan-waves__changes-part');
      box.append(el('p', 'plan-waves__p-label', `Changed since you approved it: ${changes.length} ${changes.length === 1 ? 'thing' : 'things'}`));
      const list = el('ul', 'plan-waves__changes plan-waves__changes--panel');
      for (const change of changes) list.append(el('li', '', changeLine(change)));
      box.append(list);
      inner.append(box);
    }
    if (live && (handover === 'failed' || now?.state === 'failed')) {
      const links = this.stoppedLinks(heist.title, now);
      if (links !== null) inner.append(links);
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
    if (this.live()) inner.append(this.note?.on === key ? this.note.form.root : this.noteButton(key, `Add a note on ${heist.title}`), this.talkFor(key, heist.title).wrap);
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

  // ── Notes (#723) ──

  /** Add a note: on the build plan, under its title, where the owner
   * chooses the whole of it or which heist; or on one heist, in its panel.
   * Pressed while its form is open, it closes the form, the words kept. */
  private noteButton(on: string | null, label: string): HTMLButtonElement {
    const slot = noteSlot(on);
    const open = this.note?.on === on;
    const waiting = !open && this.kept().notes.has(slot);
    const add = button(`pp-btn pp-btn--secondary plan-note-add plan-waves__note-add${on === null ? '' : ' plan-waves__note-add--heist'}`, waiting ? 'Finish your note' : on === null ? 'Add a note' : 'Add a note on this heist', `addnote:${slot}`);
    add.setAttribute('aria-label', waiting ? label.replace(/^Add a note/u, 'Finish your note') : label);
    add.setAttribute('aria-expanded', String(open));
    add.addEventListener('click', () => this.openNote(on));
    return add;
  }

  private openNote(on: string | null): void {
    const doc = this.doc();
    const view = this.view;
    if (doc === null || view === null || !this.live()) return;
    const slot = noteSlot(on);
    if (this.note?.on === on) {
      this.leaveNote();
      this.draw();
      this.root.querySelector<HTMLElement>(`[data-focus="addnote:${CSS.escape(slot)}"]`)?.focus({ preventScroll: true });
      return;
    }
    this.leaveNote();
    const drafts = this.kept().notes;
    const draft = drafts.get(slot);
    drafts.delete(slot);
    const where: NoteWhere = on === null
      ? { choices: buildNoteChoices(doc), title: WAVES_TITLE }
      : { target: { part: 'heist', key: on, quote: null, occurrence: null }, place: formPlace(doc, 'heist', on) };
    const form: NoteForm = new NoteForm(
      draft?.where ?? where,
      draft?.revision ?? view.blueprint.revision,
      (text, target, revision) => this.addNote(text, target, revision),
      (end) => { this.closeNote(form, end); },
      draft?.kept ?? null,
    );
    this.note = { form, on };
    holdNoteForm(form, () => {
      // A form opened elsewhere on the page: this one waits as a draft.
      if (this.note?.form !== form || this.disposed) return;
      this.leaveNote();
      this.draw();
    });
    this.draw();
    form.focus();
  }

  /** The open form goes, its words kept for when it opens again. */
  private leaveNote(): void {
    const open = this.note;
    if (open === null) return;
    this.note = null;
    const drafts = this.kept().notes;
    const slot = noteSlot(open.on);
    if (open.form.text.trim() === '') drafts.delete(slot);
    else drafts.set(slot, { where: open.form.where, revision: open.form.revision, kept: open.form.kept });
  }

  /** A note begun on an earlier version goes on the latest, as the
   * Blueprint's notes do; a heist gone from it leaves the note to go on
   * another, under the title. */
  private followNote(doc: BlueprintDocument): void {
    const open = this.note;
    const revision = this.view?.blueprint.revision;
    if (open === null || revision === undefined || open.form.revision >= revision) return;
    const next = noteOnLatest(open.form, doc, revision, WAVES_TITLE, buildNoteChoices(doc));
    open.form.moveTo(revision, next.where, next.notice);
    if (next.lost) this.note = { ...open, on: null };
  }

  /** Added or cancelled: the form goes with its words, and the focus goes
   * back to the button that opened it. */
  private closeNote(form: NoteForm, end: NoteFormEnd): void {
    const open = this.note;
    if (open?.form !== form) return;
    this.note = null;
    this.kept().notes.delete(noteSlot(open.on));
    this.draw();
    if (end === 'added' || end === 'cancelled') this.root.querySelector<HTMLElement>(`[data-focus="addnote:${CSS.escape(noteSlot(open.on))}"]`)?.focus({ preventScroll: true });
  }

  private async addNote(text: string, target: NoteTarget, revision: number): Promise<void> {
    const view = this.view;
    if (view === null || view.plan.status !== 'planning') throw new Error('This plan is archived: it takes no more notes.');
    await addNoteAt((words, on) => view.actions.addNote(words, on), text, target, revision);
  }

  /** Ask Margo about the heist: kept as it is from one draw to the next,
   * and what the owner wrote kept with the plan. */
  private talkFor(key: string, title: string): Talk {
    if (this.talk?.key === key) return this.talk;
    const drafts = this.kept().drafts;
    if (this.talk !== null) drafts.set(this.talk.key, this.talk.box.value);
    const wrap = el('div', 'plan-flow__talk plan-waves__talk');
    const label = el('label', 'lbl', 'A question about it?');
    const box = el('textarea', 'plan-flow__talk-box');
    box.id = `${PANEL_ID}-ask`;
    label.htmlFor = box.id;
    box.rows = 3;
    box.maxLength = PLAN_MESSAGE_MAX_CHARS;
    box.placeholder = `Ask ${PLANNER_NAME} why it is built this way, or what it does`;
    box.value = drafts.get(key) ?? '';
    box.addEventListener('input', () => drafts.set(key, box.value));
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
    const drafts = this.kept().drafts;
    talk.ask.disabled = true;
    talk.status.textContent = 'Sending…';
    try {
      await view.actions.say(text, { kind: 'heist', key: talk.key, intent: 'ask', revision: view.blueprint.revision });
      if ((drafts.get(talk.key) ?? '').trim() === text) drafts.delete(talk.key);
      if (talk.box.value.trim() === text) talk.box.value = '';
      talk.status.textContent = `Sent. ${PLANNER_NAME} answers in the conversation.`;
    } catch (error) {
      talk.status.textContent = `Your question about “${title}” was not sent: ${failedWords(error)}`;
    } finally {
      talk.ask.disabled = false;
    }
  }
}

/** Nothing is left to approve but the copy of the Blueprint: no heist
 * has a tick, nothing is cancelled, and GC said nothing new to the page. */
function copyOnly(build: BuildPlan, f: Facts): boolean {
  return !f.unreadable && !f.copyCurrent && f.copyLimit === null && f.cancels.length === 0 && f.lines.length === 0 && f.unknown.size === 0
    && !f.takeOutTickable && f.effect.takeOuts.length === 0
    && build.heists.every((heist) => tickKind(f.rules, heist.key) === null);
}

/** What the cards and Approve say, worked out once a draw. */
interface Facts {
  /** The shared rules' facts: each heist's handover, what moves, what holds it. */
  readonly rules: BuildFacts;
  /** Heists whose handover this page doesn't know. */
  readonly unknown: ReadonlySet<string>;
  readonly status: ReadonlyMap<string, HeistStatus>;
  /** GC sent a status: without one, "Approved" goes at the next read. */
  readonly hasStatus: boolean;
  /** GC sent a status it can't read: cards are unknown and Approve waits. */
  readonly unreadable: boolean;
  readonly statusLines: readonly string[];
  readonly holds: readonly BuildHold[];
  readonly limits: readonly PlanBuildLimitJson[];
  /** Heists that can't be ticked, each with why. */
  readonly blocked: ReadonlyMap<string, string>;
  readonly ticked: ReadonlySet<string>;
  /** Heists ticked that the owner did not see ticked: one line each. */
  readonly lines: readonly string[];
  /** What each heist reads now: the owner's choice holds while it stays. */
  readonly readings: ReadonlyMap<string, string>;
  /** What an approval of the ticks does, as the route decides it. */
  readonly effect: ApprovalEffect;
  /** The Blueprint's copy goes in with this approval. */
  readonly copy: boolean;
  /** Why the copy can't go in (too long), or null. */
  readonly copyLimit: string | null;
  /** The copy in the repository reads as this version already. */
  readonly copyCurrent: boolean;
  /** Titles of heists this version dropped, not started: the approval cancels them. */
  readonly cancels: readonly string[];
  /** Titles of dropped started heists this approval takes out. */
  readonly takeOuts: readonly string[];
  /** A dropped started heist can be taken out now (its tick is offered). */
  readonly takeOutTickable: boolean;
  /** Approve is shown: the cards it can hand over carry their tick. */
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

/** Why a request failed, in the owner's words: no answer at all is said as
 * that, never as the browser's own message. */
function failedWords(error: unknown): string {
  if (error instanceof PlanClientError && error.code === 'plan_unreachable') return NO_ANSWER_WORDS;
  if (error instanceof PlanClientError) return error.message;
  return 'GC gave an answer this page could not read. Reload the page, then look at the build plan again.';
}

/** The box to put in view for the box's next step: Agree's, whichever box
 * holds it (#808); for Approve only the big Approve box, as before #808 (the
 * copy-only line was never scrolled to). */
function goBox(go: HTMLElement): HTMLElement | null {
  return go.dataset['focus'] === 'agree' ? go.closest<HTMLElement>('[data-anchor="approve"]') : go.closest<HTMLElement>('.plan-waves__approve');
}

/** Why a press of Agree did not go (#808), in the owner's words: GC's own
 * words for a refusal, and no answer said as that. */
function agreeFailedWords(error: unknown): string {
  if (error instanceof PlanClientError && error.code === 'plan_unreachable') return AGREE_NO_ANSWER_WORDS;
  return failedWords(error);
}

/** An agreement that got no answer: pressing again is safe, GC writes the
 * agreed version once. */
export const AGREE_NO_ANSWER_WORDS = 'GC did not answer, so this page can\'t tell whether the Blueprint was agreed. Check the connection, then press Agree the Blueprint again: agreeing twice writes it once.';

/** The refused press's box, which describes the buttons when it says what
 * their line would. */
const AGREE_REFUSED_ID = 'plan-waves-agree-refused';

/** An approval that got no answer: the owner can't tell whether it went
 * through, and pressing again is safe. */
export const NO_ANSWER_WORDS = 'GC did not answer, so this page can\'t tell whether your approval went through. Check the connection, then press Try again: an approval sent twice hands nothing over twice.';

/** A refusal in its own words, and the question to answer for a heist an
 * answer holds back. */
function refusalOf(error: unknown, on: string): Refusal {
  if (!(error instanceof PlanClientError)) return { code: 'plan_failed', words: failedWords(error), card: null, queue: false, on };
  if (error.code === 'plan_unreachable') return { code: error.code, words: NO_ANSWER_WORDS, card: null, queue: false, on };
  const holds = Array.isArray(error.details['holds']) ? (error.details['holds'] as readonly Partial<BuildHold>[]) : [];
  const card = holds.find((hold) => hold.reason === 'waiting' && typeof hold.key === 'string')?.key ?? null;
  const named = error.details['heists'];
  return { code: error.code, words: error.message, card, queue: Array.isArray(named) && named.length > 0, on };
}

export const wavesPart: BlueprintPart = (mount) => new WavesView(mount);

/**
 * The Blueprint on the Plan room page (#693 phase 2, docs/PLAN-ROOM.md "The
 * Blueprint"): one host in the Blueprint pane, with two mounts.
 *
 * - **How it works** (`#plan-flow`): the flow diagram, the Blueprint's first
 *   section. Drawn by a `flow` part when the shown revision is a document
 *   with a flow; empty and hidden otherwise, and until a part is given. It
 *   shows the version the sections show (`BLUEPRINT_READING_EVENT`): an
 *   earlier one read only, and none while What changed? is up, which
 *   compares it as words.
 * - **The sections** (`#plan-sections`): what it is, who it is for, the
 *   requirements, the decisions, the assumptions and the parked ideas.
 *   Drawn by a `sections` part when one is given; until then, the revision
 *   as Markdown: phase 1's text as it was written, a document through
 *   `blueprintMarkdown` (with the plan's name as its heading, the owner's
 *   marks, and without the flow, which is the other mount's).
 *   `blueprintSections` (at the end of this file, docs/PLAN-ROOM.md "The
 *   Blueprint page") is that part: the sections in order with their ids,
 *   what Margo assumed in yellow with Keep, Change it and Ask Margo, the
 *   parked ideas' stars, the revision picker and Compare.
 *
 * A part draws into its own mount and owns nothing else. It is made once
 * for each plan shown and keeps its elements: `update` shows each read of
 * the plan, `dispose` lets it go when the owner moves to another plan or
 * leaves, and the host empties the mount after. What a part can do for the
 * owner goes through `actions`, which the page wires to the plan routes and
 * follows with a read of the plan.
 */

import '../styles/plan-blueprint.css';
import { BLUEPRINT_SECTION_KEYS, revisionMarkdown, type BlueprintAssumption, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { CHANGE_SIZE_LABEL, type DiffSegment } from '../lib/lesson-review.js';
import { renderMarkdown, renderMarkdownInline } from '../lib/markdown.js';
import {
  BLUEPRINT_BLOCK_TITLES,
  assumptionCounts,
  assumptionCountText,
  blueprintBlocks,
  compareBlueprints,
  comparisonSummary,
  pictureChangeWords,
  isKept,
  isStarred,
  quoteContext,
  quoteSpans,
  quotesOn,
  type BlueprintComparison,
  type BlueprintBlockKey,
  type ComparedSection,
  type RequirementChange,
} from '../lib/plan-blueprint.js';
import {
  PlanClientError,
  type PlanBlueprintAgreedJson,
  type PlanBlueprintAgreeInput,
  type PlanBlueprintJson,
  type PlanBlueprintRevisionJson,
  type PlanBuildApprovedJson,
  type PlanBuildApproveInput,
  type PlanRepoCheckJson,
  type PlanBuildJson,
  type PlanMarkJson,
  type PlanNoteJson,
  type PlanNoteOnJson,
  type PlanPictureJson,
  type PlanPartAboutJson,
  type PlanRecordJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME, describeAnswer } from '../lib/plan-deck.js';
import { formPlace, PLAN_NOTE_BUILD_KEY, type PlanNotePart } from '../lib/plan-notes.js';
import { isComposing } from './plan-deck.js';
import { drawBuildPlan } from './plan-build.js';
import { addNoteAt, buildNoteChoices, holdNoteForm, markNoteWords, noteOnLatest, NoteForm, NotesTray, SelectionBar, type NotablePart, type NoNote, type NoteChoice, type NoteFormEnd, type NoteFormKept, type NoteTarget, type NoteWhere } from './plan-notes.js';
import { el } from './dom.js';

/** What the Blueprint asks Research about: an assumption's panel or words
 * selected in one part of the latest version. */
export interface BlueprintResearchTarget {
  readonly part: PlanNotePart;
  readonly key: string;
  readonly quote: string | null;
  readonly occurrence: number | null;
  readonly revision: number;
  /** The assumption's words or the selected words, to start the question. */
  readonly subject: string;
}

/** What a part can do for the owner. Each write resolves once the write is
 * in and the plan was read again, and rejects with the route's refusal (a
 * `PlanClientError`, e.g. `blueprint_changed`) after reading it again. */
export interface BlueprintActions {
  /** The way to Ask her again under Margo's conversation, while the page
   * offers it for answers she owes (#808 A6); on a phone her pane first. */
  goAskAgain?(): void;
  /** Keep an assumption as it reads in `revision`; no turn. */
  keep(key: string, revision: number): Promise<void>;
  /** Star a parked idea, or take the star off; no turn. */
  star(key: string, starred: boolean): Promise<void>;
  /** Write to the planner about a step or an assumption; her turn follows.
   * The plan is read again after it, sent or refused. */
  say(text: string, about: PlanPartAboutJson): Promise<void>;
  /** Put a note in the tray, on the version the owner saw; no turn. */
  addNote(text: string, on: PlanNoteOnJson): Promise<void>;
  /** Rewrite a note still in the tray; no turn. */
  changeNote(note: string, text: string): Promise<void>;
  /** Take a note back out of the tray; no turn. */
  withdrawNote(note: string): Promise<void>;
  /** Send every note in the tray to the planner; her turn follows. */
  sendNotes(): Promise<void>;
  /** Open a note she closed again, back in the tray; no turn. */
  reopenNote(note: string): Promise<void>;
  /** Every revision of the shown plan, oldest first, without content. */
  revisions(): Promise<readonly PlanBlueprintRevisionJson[]>;
  /** One revision of the shown plan, as it was written. */
  revision(revision: number): Promise<PlanBlueprintJson>;
  /** Put the question deck up at this card (a card that waits, or one
   * answered or put aside, to see it). Nothing happens while the plan is
   * archived or the deck is already up; a key that is no card the deck
   * holds (none of the plan's, or a withdrawn one) is a page bug, and
   * throws. */
  openDeckAt(cardKey: string): void;
  /** Open Research's ask form for an assumption or selected words; the page
   * shows it above the Blueprint. */
  research?(target: BlueprintResearchTarget): void;
  /** Approve heists of the build plan the owner read (`revision`, `sha256`):
   * GC hands them to the minions. The plan and its build view are read
   * again after it, approved or refused; a refusal rejects with the route's
   * `PlanClientError`. A page that hands nothing over leaves it out. */
  approveBuild?(input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson>;
  /** Agree the draft the owner read (`revision`, `sha256`, as Approve names
   * it, #808): GC writes the next version agreed, and starts no turn of
   * Margo's. The plan and its build view are read again after it, agreed
   * or refused; a refusal rejects with the route's `PlanClientError`. A
   * page or a GC that does not offer it leaves it out. */
  agreeBlueprint?(input: PlanBlueprintAgreeInput): Promise<PlanBlueprintAgreedJson>;
  /** Before the press, only reading: whether GC can create the plan's
   * repository as `name` (on `host`, or the one GC would choose; under
   * `owner`, or the one GC would choose). A page or a GC that does not
   * create repositories leaves it out. */
  checkRepository?(name: string, host: string | null, owner: string | null): Promise<PlanRepoCheckJson>;
  /** Read the plan and its build view again, after a read of the build view
   * failed. */
  readBuildAgain?(): void;
}

/** Margo's turn of the plan shown, as the page knows it. */
export type BlueprintTurn = 'idle' | 'queued' | 'thinking';

/** What a part draws from: the shown plan and its current revision. */
export interface BlueprintView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson;
  /** Every card, in asking order: the answered ones are the decisions, a
   * dashed step's card says whether it is answered yet, and a step whose
   * `decidedBy` card reads `changedSinceBlueprint` says "You changed this
   * since; Margo redraws it". On an archived plan
   * (`plan.status`), where no one writes again, it says only "You changed
   * this since": the flag stays true. */
  readonly questions: readonly PlanViewQuestionJson[];
  readonly marks: readonly PlanMarkJson[];
  /** The owner's notes on the Blueprint (docs/PLAN-ROOM.md "Notes"). */
  readonly notes: readonly PlanNoteJson[];
  /** Notes GC left out because this version of it cannot read an event of
   * theirs; the tray says how many. None when not given. */
  readonly unreadableNotes?: number;
  readonly actions: BlueprintActions;
  /** Margo's pictures (web/src/ui/plan-pictures.ts): the figure for a
   * section's pinned refs. Without it no picture is shown. */
  readonly figure?: (place: string, refs: readonly string[], label?: string) => HTMLElement;
  /** The plan's pictures, every version: Compare names a redrawn one by
   * Margo's title. */
  readonly pictures?: readonly PlanPictureJson[];
  /** Set when `blueprint` is an earlier version than the latest, shown to
   * read only: the latest version's number. How it works gets it while the
   * sections show that version; nothing on it can be changed. */
  readonly latest?: number;
  /** Set by the host when the sections can open an assumption: it shows
   * the assumption under What Margo assumed, its panel open and the focus
   * in it, and says whether it could. The diagram's step panel leads there. */
  readonly showAssumption?: (key: string) => boolean;
  /** Set by the host for the sections when a part draws How it works over
   * them: What changed? says its drawing steps aside while it is up. */
  readonly flowDrawn?: boolean;
  /** Set by the host for the sections when a part draws the build plan
   * (the waves view): the sections leave its block out. */
  readonly buildDrawn?: boolean;
  /** The newest version's build plan as GC would hand it over, and what
   * each heist is now (`GET /api/plans/:id/build`); null while it is not
   * read, or could not be. */
  readonly build?: PlanBuildJson | null;
  /** Why the last read of the build view failed, in the owner's words; null
   * or absent when it was read. What was read before stays in `build`. */
  readonly buildError?: string | null;
  /** Margo's turn of this plan: Approve waits while she works. */
  readonly turn?: BlueprintTurn;
  /** Margo wakes soon to read answers the owner gave: Agree the Blueprint
   * waits for the version she draws from them (#808 A1). */
  readonly answersWake?: boolean;
  /** The retry row's words while the page offers Ask her again for answers
   * Margo owes and is not drawing (#808 A6): Agree says them too, with the
   * way there. Null or absent otherwise. */
  readonly askAgain?: string | null;
  /** Set by the host for the build part when How it works is drawn: it
   * opens this step's panel in the diagram, puts it in view with the focus
   * in it, and says whether it could. */
  readonly showStep?: (id: string) => boolean;
  /** Set by the host for the build part when the sections are drawn: back
   * to the latest version, this note in view in the owner's notes, with
   * the focus on it; false when the notes hold no such note. */
  readonly showNote?: (id: string) => boolean;
  /** Set by the host for the build part when the sections are drawn: this
   * card's answer in Decisions, in view with the focus on it; false when
   * Decisions lists no answer to it. */
  readonly showDecision?: (key: string) => boolean;
}

/** Words a part held when it went: each with a line that says what they are. */
export interface BlueprintLeftovers {
  readonly notes: readonly { readonly lead: string; readonly words: string | null }[];
  readonly hadFocus: boolean;
}

/** A part drawn into its mount: it keeps its own elements (and so the
 * owner's focus and what they typed) from one read of the plan to the next. */
export interface BlueprintPartHandle {
  /** The plan was read again: show it. Called after the part is made, and
   * after every read while the plan is shown. */
  update(view: BlueprintView): void;
  /** Put the part in full view: the flow diagram's large view, with the
   * focus in it (the deck's "See how … works"). A part with no full view
   * leaves this out. */
  show?(): void;
  /** The sections: back to the latest version from an earlier one or What
   * changed?, as Back to the latest does, leaving the focus where it is. */
  showLatest?(): void;
  /** The sections: put What changed? away, back to the version it
   * compared, leaving the focus where it is (Finish over a comparison). */
  endComparing?(): void;
  /** The flow part: open this step's panel, in view, with the focus in it;
   * false when the drawing shown has no such step. */
  showStep?(id: string): boolean;
  /** The sections: open this assumption's panel at its row under What Margo
   * assumed, with the focus in it; false when the version shown has no such
   * assumption, or What changed? is up. */
  showAssumption?(key: string): boolean;
  /** The sections: show this requirement in view, with the focus on its
   * row; false when the version shown has no such requirement. */
  showRequirement?(id: string): boolean;
  /** The sections: this card's answer in Decisions in view, with the focus
   * on its row; false when Decisions lists no answer to it. */
  showDecision?(key: string): boolean;
  /** The build part: Approve in view, with the focus on it; false when it
   * is not drawn (nothing to approve, or an earlier version shown). */
  showApprove?(): boolean;
  /** The build part: drawn into `host` (FOR YOU's build plan row) until
   * `null` puts it back; false when it has nothing to draw. */
  lend?(host: HTMLElement | null): boolean;
  /** The build part: open this heist's panel, in view, with the focus in
   * it; false when the build plan shown has no such heist. */
  showHeist?(key: string): boolean;
  /** The sections: back to the latest version, the owner's notes in view,
   * the focus on the first one to send; false when none waits to be sent. */
  showNotes?(): boolean;
  /** The sections: back to the latest version, this note in view in the
   * owner's notes, the focus on it; false when they hold no such note. */
  showNote?(id: string): boolean;
  /** The flow part only, before it goes because the latest version has no
   * flow: what the owner typed in it and did not send, and the notes on
   * show, for the page to keep on show; and whether the focus was in it. */
  letGo?(): BlueprintLeftovers;
  /** The plan is left (another plan, or the page): let go of anything held
   * outside the mount. The host empties the mount after. */
  dispose(): void;
}

/** Makes a part in its mount, once per plan shown. */
/** What the page lends the Blueprint beside its mounts. */
export interface BlueprintSlots {
  /** Where the sections part puts the version picker and What changed? (the
   * Blueprint's second header row); left out, at the top of the sections. */
  readonly bar?: HTMLElement;
  /** Told of the spot a link is about to bring into view and focus, before
   * it does: the page opens the chapter it is in (web/src/ui/plan-chapters.ts). */
  readonly reveal?: (target: HTMLElement) => void;
}

export type BlueprintPart = (mount: HTMLElement, slots?: BlueprintSlots) => BlueprintPartHandle;

export interface PlanBlueprintParts {
  /** Draws "How it works" (the flow diagram), while the revision has a flow. */
  readonly flow?: BlueprintPart;
  /** Draws the build plan (the waves view, with Approve), while the
   * revision has one. */
  readonly build?: BlueprintPart;
  /** Draws the sections in place of the Markdown. */
  readonly sections?: BlueprintPart;
}

export interface PlanBlueprintHost {
  readonly flowMount: HTMLElement;
  readonly buildMount: HTMLElement;
  readonly sectionsMount: HTMLElement;
  /** Show this revision, or the empty Blueprint when there is none yet. A
   * plan other than the one shown before lets go of the parts first. */
  render(view: Omit<BlueprintView, 'blueprint'> & { readonly blueprint: PlanBlueprintJson | null }): void;
  /** The empty Blueprint, while no plan is read yet; the parts are let go. */
  showEmpty(): void;
  /** Whether `render` draws this revision's flow diagram: it has a flow,
   * and a part draws one. */
  drawsFlow(blueprint: PlanBlueprintJson | null): boolean;
  /** Put the flow diagram in full view (its large view), at the latest
   * version: an earlier one or What changed? goes back to the latest
   * first. False when no diagram is drawn, or its part has no full view. */
  showFlow(): boolean;
  /** What changed? is put away, if it is up; the focus is left where it is. */
  endComparing(): void;
  /** Back to the latest version, an earlier one or What changed? put away;
   * the focus is left where it is (the standing band folds the walk). */
  showLatest(): void;
  /** Margo's turn changed, an answer wake was armed or went, or the page
   * offers Ask her again for answers she owes (`askAgain`, the retry row's
   * words): the build part says whether Approve and Agree wait. */
  setTurn(turn: BlueprintTurn, answersWake?: boolean, askAgain?: string | null): void;
  /** The way to Approve, at the latest version: false when there is
   * nothing to approve. */
  showApprove(): boolean;
  /** FOR YOU's build plan row (owner ruling 2026-12-19, option A): the
   * build plan's waves, at the latest version, drawn into `host` under the
   * row until `null` takes them back to their chapter. False when there is
   * no build plan to lend. */
  lendBuild(host: HTMLElement | null): boolean;
  /** The way to a heist that stopped (the end card's Look at it, a
   * conflict card's link), at the latest version:
   * false when the build plan has no such heist. */
  showHeist(key: string): boolean;
  /** A conflict card's link to its part on the Plan page (#693 phase 6): the
   * requirement in the sections, a step in How it works, or an assumption;
   * false when the shown version has no such place. */
  showRequirement(id: string): boolean;
  showStep(id: string): boolean;
  showAssumption(key: string): boolean;
  /** The owner's notes to send in view, at the latest version, the focus on
   * the first (the Blueprint head's "2 notes to send"). False when none waits,
   * or the sections' part keeps no notes. */
  showNotes(): boolean;
  /** The sections: back to the latest version, this note in view in the
   * owner's notes, with the focus on it (a pin marker leads here). False
   * when the notes hold no such note. */
  showNote(id: string): boolean;
}

/** What the sections show, as they tell the host (`BLUEPRINT_READING_EVENT`),
 * so that How it works shows the same: the latest version, an earlier one
 * (`blueprint` null until it is read), or What changed?. */
export type BlueprintReading =
  | { readonly kind: 'latest' }
  | { readonly kind: 'earlier'; readonly revision: number; readonly blueprint: PlanBlueprintJson | null }
  | { readonly kind: 'compare' };

/** Fired (bubbling) from the sections mount when what it shows changes:
 * `detail` is a `BlueprintReading`. */
export const BLUEPRINT_READING_EVENT = 'plan-blueprint-reading';

const LATEST: BlueprintReading = { kind: 'latest' };

export const BLUEPRINT_EMPTY_TEXT = `No Blueprint yet. ${PLANNER_NAME} writes it from your conversation: why and who, what done looks like, the requirements, and how it is built.`;

/** The sections until a part draws them: the revision as Markdown (phase
 * 1's text as written; a document through `blueprintMarkdown`, with the
 * plan's name as its heading, the owner's marks, and without the flow). */
export const markdownSections: BlueprintPart = (mount) => ({
  update(view): void {
    const markdown = revisionMarkdown(view.blueprint, view.questions, { title: view.plan.name, flow: false, marks: view.marks });
    mount.replaceChildren(renderMarkdown(markdown, el('div', 'plan-doc__md')));
  },
  dispose(): void {},
});

/** Put the host in `root` (the Blueprint pane's body), replacing what is there. */
export function mountPlanBlueprint(root: HTMLElement, parts: PlanBlueprintParts = {}, slots: BlueprintSlots = {}): PlanBlueprintHost {
  const buildMount = el('section', 'plan-doc__build');
  buildMount.id = 'plan-build';
  buildMount.setAttribute('aria-label', BLUEPRINT_BLOCK_TITLES.build);
  buildMount.hidden = true;
  const flowMount = el('section', 'plan-doc__flow');
  flowMount.id = 'plan-flow';
  flowMount.setAttribute('aria-label', 'How it works');
  flowMount.hidden = true;
  const sectionsMount = el('div', 'plan-doc__sections');
  sectionsMount.id = 'plan-sections';
  // Words the diagram held when a version with no flow took it away.
  const leftBox = el('div', 'plan-flow__notes plan-doc__left');
  leftBox.id = 'plan-flow-left';
  leftBox.hidden = true;
  // The build plan first: once the Blueprint is agreed, approving it is
  // what the owner does next, and after that it says how the build goes.
  root.replaceChildren(buildMount, flowMount, leftBox, sectionsMount);

  // The parts made for the plan shown, and which plan that is.
  let shownPlan: string | null = null;
  let flowPart: BlueprintPartHandle | null = null;
  let buildPart: BlueprintPartHandle | null = null;
  let sectionsPart: BlueprintPartHandle | null = null;
  // What the sections show, and the last read of the plan: How it works
  // draws the same version, read only when it is an earlier one, and steps
  // aside for What changed?, which compares it as words.
  let reading: BlueprintReading = LATEST;
  let last: BlueprintView | null = null;

  const dropFlow = (): void => {
    flowPart?.dispose();
    flowPart = null;
    flowMount.replaceChildren();
    flowMount.hidden = true;
    flowMount.classList.remove('is-waiting');
  };
  const dropBuild = (): void => {
    buildPart?.dispose();
    buildPart = null;
    buildMount.replaceChildren();
    buildMount.hidden = true;
    buildMount.classList.remove('is-waiting');
  };
  const dropLeft = (): void => {
    leftBox.replaceChildren();
    leftBox.hidden = true;
  };
  /** The latest version has no flow: the diagram goes, and what the owner
   * typed in it and did not send stays on show with a line that says why;
   * the focus, if it was in the diagram, comes here. */
  const showLeft = (left: BlueprintLeftovers, revision: number): void => {
    if (left.notes.length === 0 && !left.hadFocus) return;
    const note = el('div', 'plan-flow__note');
    note.tabIndex = -1;
    note.setAttribute('role', 'group');
    note.setAttribute('aria-label', 'How it works');
    note.append(el('p', 'plan-flow__note-lead', `Version ${revision} has no drawing of How it works.${left.notes.length === 0 ? '' : ' What you had there and did not send:'}`));
    for (const one of left.notes) {
      note.append(el('p', 'plan-flow__note-lead', one.lead));
      if (one.words !== null) note.append(el('blockquote', 'plan-flow__note-words', one.words));
    }
    const away = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Put away');
    away.type = 'button';
    away.addEventListener('click', () => {
      dropLeft();
      sectionsMount.tabIndex = -1;
      sectionsMount.focus({ preventScroll: true });
    });
    note.append(away);
    leftBox.append(note);
    leftBox.hidden = false;
    if (left.hadFocus) note.focus({ preventScroll: true });
  };
  const dropSections = (): void => {
    sectionsPart?.dispose();
    sectionsPart = null;
    sectionsMount.replaceChildren();
    slots.bar?.replaceChildren();
    reading = LATEST;
  };
  /** A mount a link is about to show, while it is drawn. */
  const reveal = (mount: HTMLElement): void => {
    if (!mount.hidden) slots.reveal?.(mount);
  };
  const showEmpty = (): void => {
    dropFlow();
    dropBuild();
    dropLeft();
    dropSections();
    shownPlan = null;
    last = null;
    sectionsMount.replaceChildren(el('p', 'plan-doc__empty', BLUEPRINT_EMPTY_TEXT));
  };
  showEmpty();
  const drawsFlow = (blueprint: PlanBlueprintJson | null): boolean =>
    parts.flow !== undefined && blueprint?.format === 2 && blueprint.document.flow !== null;
  const showAssumption = (key: string): boolean => sectionsPart?.showAssumption?.(key) ?? false;
  const drawFlow = (): void => {
    const view = last;
    if (view === null) return;
    const shown = reading.kind === 'latest' ? view.blueprint : reading.kind === 'earlier' ? reading.blueprint : null;
    // An earlier version being read: the drawing keeps its place, unseen,
    // so nothing below it jumps; it never shows the latest over its words.
    flowMount.classList.toggle('is-waiting', reading.kind === 'earlier' && reading.blueprint === null && flowPart !== null);
    if (flowMount.classList.contains('is-waiting')) return;
    if (!drawsFlow(shown)) {
      // The latest has no flow: the part goes, and what the owner typed in
      // it stays on show. An earlier version with no flow, or What
      // changed?: it steps aside, and keeps what was typed for the latest.
      if (reading.kind === 'latest') {
        const left = flowPart?.letGo?.() ?? null;
        dropFlow();
        if (left !== null) showLeft(left, view.blueprint.revision);
      } else flowMount.hidden = true;
      return;
    }
    flowMount.hidden = false;
    flowPart ??= parts.flow!(flowMount);
    const hook = sectionsPart?.showAssumption === undefined ? {} : { showAssumption };
    flowPart.update(shown === view.blueprint ? { ...view, ...hook } : { ...view, ...hook, blueprint: shown!, latest: view.blueprint.revision });
  };
  const drawsBuild = (blueprint: PlanBlueprintJson | null): boolean =>
    parts.build !== undefined && blueprint?.format === 2 && blueprint.document.build !== null;
  const showStep = (id: string): boolean => {
    if (flowPart?.showStep === undefined) return false;
    reveal(flowMount);
    return flowPart.showStep(id);
  };
  const showNote = (id: string): boolean => sectionsPart?.showNote?.(id) ?? false;
  /** The build plan of the version the sections show, as How it works
   * follows it: read only on an earlier one, away during What changed?. */
  const drawBuild = (): void => {
    const view = last;
    if (view === null) return;
    const shown = reading.kind === 'latest' ? view.blueprint : reading.kind === 'earlier' ? reading.blueprint : null;
    buildMount.classList.toggle('is-waiting', reading.kind === 'earlier' && reading.blueprint === null && buildPart !== null);
    if (buildMount.classList.contains('is-waiting')) return;
    if (!drawsBuild(shown)) {
      if (reading.kind === 'latest') dropBuild();
      else buildMount.hidden = true;
      return;
    }
    buildMount.hidden = false;
    buildPart ??= parts.build!(buildMount);
    const hook = {
      ...(flowPart?.showStep === undefined || flowMount.hidden ? {} : { showStep }),
      ...(sectionsPart?.showNote === undefined ? {} : { showNote }),
      ...(sectionsPart?.showDecision === undefined ? {} : { showDecision: (key: string) => sectionsPart?.showDecision?.(key) ?? false }),
    };
    buildPart.update(shown === view.blueprint ? { ...view, ...hook } : { ...view, ...hook, blueprint: shown!, latest: view.blueprint.revision });
  };
  sectionsMount.addEventListener(BLUEPRINT_READING_EVENT, (event) => {
    reading = (event as CustomEvent<BlueprintReading>).detail;
    drawFlow();
    drawBuild();
  });

  return {
    flowMount,
    buildMount,
    sectionsMount,
    showEmpty,
    drawsFlow,
    showNotes(): boolean {
      return sectionsPart?.showNotes?.() ?? false;
    },
    showNote(id: string): boolean {
      return sectionsPart?.showNote?.(id) ?? false;
    },
    showFlow(): boolean {
      // The deck's way here: the plan as it stands now.
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      reveal(flowMount);
      if (flowPart?.show === undefined || flowMount.hidden) return false;
      flowPart.show();
      return true;
    },
    render(input): void {
      const blueprint = input.blueprint;
      if (blueprint === null) {
        showEmpty();
        return;
      }
      if (shownPlan !== input.plan.id) {
        dropFlow();
        dropBuild();
        dropLeft();
        dropSections();
        shownPlan = input.plan.id;
      }
      const view: BlueprintView = {
        ...input,
        blueprint,
        ...(parts.flow === undefined ? {} : { flowDrawn: true }),
        ...(parts.build === undefined ? {} : { buildDrawn: true }),
      };
      last = view;
      // Made first, so the diagram knows whether the sections open an
      // assumption; drawn after it. A read that changes what the sections
      // show tells it, and the diagram follows.
      sectionsPart ??= (parts.sections ?? markdownSections)(sectionsMount, slots);
      drawFlow();
      drawBuild();
      sectionsPart.update(view);
    },
    endComparing(): void {
      if (reading.kind === 'compare') sectionsPart?.endComparing?.();
    },
    showLatest(): void {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
    },
    showApprove(): boolean {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      reveal(buildMount);
      return buildPart?.showApprove?.() ?? false;
    },
    lendBuild(host): boolean {
      if (host !== null && reading.kind !== 'latest') sectionsPart?.showLatest?.();
      return buildPart?.lend?.(host) ?? false;
    },
    showHeist(key): boolean {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      reveal(buildMount);
      return buildPart?.showHeist?.(key) ?? false;
    },
    showRequirement(id): boolean {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      return sectionsPart?.showRequirement?.(id) ?? false;
    },
    showStep(id): boolean {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      return showStep(id);
    },
    showAssumption(key): boolean {
      if (reading.kind !== 'latest') sectionsPart?.showLatest?.();
      return sectionsPart?.showAssumption?.(key) ?? false;
    },
    setTurn(turn, answersWake = false, askAgain = null): void {
      if (last === null || (last.turn === turn && (last.answersWake === true) === answersWake && (last.askAgain ?? null) === askAgain)) return;
      last = { ...last, turn, answersWake, askAgain };
      drawBuild();
    },
  };
}

// ---------------------------------------------------------------------
// The Blueprint page: the sections part (#693 phase 2, step 2)
// ---------------------------------------------------------------------

/** Fired (bubbling) from the sections mount when the revision it shows
 * changes: `detail` is the earlier revision shown, or null for the latest.
 * The page names it in the pane's heading. The owner reads a revision as a
 * "version". */
export const BLUEPRINT_SHOWN_EVENT = 'plan-blueprint-shown';

/** The Blueprint pane's heading: the latest version, or the earlier one
 * shown and the latest beside it. */
export function blueprintPaneTitle(latest: number | null, shown: number | null): string {
  if (latest === null) return 'Blueprint';
  return shown === null || shown === latest ? `Blueprint · version ${latest}` : `Blueprint · version ${shown} of ${latest}`;
}

/** A page bug: GC answered a revision with another one. */
export class BlueprintRevisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlueprintRevisionError';
  }
}

/** Where an assumption's panel was opened from: its words in the text, or
 * its line in What Margo assumed. The panel opens there. */
type PanelFrom = 'text' | 'list';

/** An assumption a new version took out while its panel was open, or while
 * a write about it was out. */
interface TookOut {
  readonly key: string;
  readonly says: string;
  /** How a write about it that was out then went ('' for none). */
  readonly result: string;
  /** The words of a message that was not sent, there to copy. */
  readonly words: string;
}

interface OpenPanel {
  readonly key: string;
  readonly from: PanelFrom;
  readonly root: HTMLElement;
  /** Rebuilt on every draw: what it says, where, and Keep. */
  readonly info: HTMLElement;
  /** Kept as it is, so what the owner typed and the focus survive a read. */
  readonly talk: HTMLElement;
  readonly input: HTMLTextAreaElement;
  readonly change: HTMLButtonElement;
  readonly ask: HTMLButtonElement;
  readonly status: HTMLElement;
}

/** The id of what a yellow mark's assumption says, its description. */
function describedId(key: string): string {
  return `plan-bp-says-${key}`;
}

/** The id of what a blue mark's note says, its description. */
function noteDescribedId(note: string): string {
  return `plan-note-says-${note}`;
}

/** A note being written: its form, the block it shows in (and the
 * requirement, heist or build order, for a note on one), and where it was
 * begun, which names its draft. */
interface OpenNote {
  readonly form: NoteForm;
  readonly block: BlueprintBlockKey;
  readonly item: string | null;
  readonly key: string;
}

/** A note being written that the owner left for another form: kept, by
 * plan and by where it was begun, while the page is open, through another
 * plan shown and back. */
interface NoteDraft {
  readonly where: NoteWhere;
  readonly block: BlueprintBlockKey;
  readonly item: string | null;
  /** The words, the choice and the notice, as the form had them. */
  readonly kept: NoteFormKept;
  readonly revision: number;
}

const noteDrafts = new Map<string, Map<string, NoteDraft>>();

/** Where a note is begun, as its draft is named. */
function draftKey(where: NoteWhere, block: BlueprintBlockKey): string {
  if (!('target' in where)) return `block:${block}`;
  const { part, key, quote, occurrence } = where.target;
  return JSON.stringify([part, key, quote, occurrence]);
}

/** The parts under a block that a note can be on, for the form's Which
 * one?: a section is its own one, while it has words. */
function blockChoices(doc: BlueprintDocument, block: BlueprintBlockKey): readonly NoteChoice[] {
  switch (block) {
    case 'requirements':
      return doc.requirements.map((requirement) => ({ part: 'requirement', key: requirement.id, label: `${requirement.id}${requirement.dropped ? ' (dropped)' : ''}: ${shortLine(requirement.text)}` }));
    case 'assumed':
      return doc.assumptions.map((assumption) => ({ part: 'assumption', key: assumption.key, label: shortLine(assumption.says) }));
    case 'parked':
      return doc.ideas.map((idea) => ({ part: 'idea', key: idea.key, label: shortLine(idea.text) }));
    case 'build':
      return buildNoteChoices(doc);
    case 'decisions':
      return [];
    default:
      return (doc.sections[block] ?? '').trim() === '' ? [] : [{ part: 'section', key: block, label: BLUEPRINT_BLOCK_TITLES[block] }];
  }
}

/** The block a note's part shows in. */
function blockOfNote(target: Pick<NoteTarget, 'part' | 'key'>): BlueprintBlockKey {
  switch (target.part) {
    case 'section': return target.key as BlueprintBlockKey;
    case 'requirement': return 'requirements';
    case 'assumption': return 'assumed';
    case 'idea': return 'parked';
    case 'build':
    case 'heist': return 'build';
    case 'picture': return 'decisions';
  }
}

/** The form's place for words selected in the build plan's order: under it. */
const BUILD_ORDER_ITEM = 'order';

/** Where the form for words selected in a part goes: in a requirement's row,
 * a heist's, or under the build plan's order; null for the end of its block. */
function noteItem(target: Pick<NoteTarget, 'part' | 'key'>): string | null {
  switch (target.part) {
    case 'requirement':
    case 'heist': return target.key;
    case 'build': return BUILD_ORDER_ITEM;
    default: return null;
  }
}

/** A line short enough for a choice in a list. */
function shortLine(text: string, max = 90): string {
  const line = text.replace(/\s+/gu, ' ').trim();
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

const BLOCK_TAGS = new Set(['P', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'DIV', 'HR']);

/** What the folded technical part of "What is there today" is called on
 * the page (owner 2026-12-19: file paths and function names are for the
 * crew, not for a non-technical owner). */
export const CREW_SUMMARY = 'For the crew: the technical detail';

/** "For the crew" (a colon after it or not), the line Margo writes between
 * the plain opening and the technical points (roles/margo.md, `today`). */
const CREW_MARKER = /^for the crew\s*:?$/iu;

/** Where the crew's part starts in one rendered block: `whole` for the
 * marker on its own line (a paragraph or a heading), `lead` for a
 * paragraph that opens with it in bold, null for any other. */
function crewMarker(element: Element): 'whole' | 'lead' | null {
  if (!/^(P|H[1-6])$/u.test(element.tagName)) return null;
  if (CREW_MARKER.test((element.textContent ?? '').trim())) return 'whole';
  // The renderer may leave an empty text node before the bold.
  const first = [...element.childNodes].find((node) => node.nodeType !== Node.TEXT_NODE || (node.textContent ?? '') !== '');
  return first instanceof Element && /^(STRONG|B)$/u.test(first.tagName) && CREW_MARKER.test((first.textContent ?? '').trim()) ? 'lead' : null;
}

/**
 * Fold the technical points of "What is there today" (Markdown the page
 * rendered into `root`, its words already marked) under a disclosure,
 * closed unless `open`: everything from Margo's "For the crew" line on.
 * The plain opening before it always shows. Null, and `root` left as it
 * is, when there is no such line after an opening and before more words:
 * a Blueprint written before the plain opening shows whole, so nothing is
 * hidden without a summary.
 *
 * The marker line stays in the text, hidden (the summary says it), and the
 * summary is the page's own words (`data-note-skip`), so the words a note
 * or an assumption names are found at the same place as GC finds them in
 * the source (`blueprintShownText`).
 */
export function foldForCrew(root: HTMLElement, open: boolean): HTMLDetailsElement | null {
  const blocks = [...root.children];
  const at = blocks.findIndex((block, index) => index > 0 && crewMarker(block) !== null);
  if (at <= 0) return null;
  const marker = blocks[at]! as HTMLElement;
  const whole = crewMarker(marker) === 'whole';
  if (whole && at === blocks.length - 1) return null;
  const details = el('details', 'plan-bp__crew');
  details.open = open;
  const summary = el('summary', 'plan-bp__crew-summary', CREW_SUMMARY);
  summary.dataset['noteSkip'] = '';
  const inner = el('div', 'plan-bp__crew-body');
  if (whole) marker.hidden = true;
  inner.append(...blocks.slice(at));
  details.append(summary, inner);
  root.append(details);
  return details;
}

/**
 * Mark each quote where the page shows it, inside `root` (Markdown the
 * page rendered): its text read with a line break between lines and
 * blocks, as `blueprintShownText` reads the source, so a quote GC found
 * is found here. A quote across inline marks (`agree **within** a
 * minute`) is marked piece by piece; `decorate` is told which piece comes
 * first.
 */
export function markQuotes(
  root: HTMLElement,
  quotes: readonly { readonly key: string; readonly quote: string }[],
  decorate: (mark: HTMLElement, key: string, first: boolean) => void,
): number {
  if (quotes.length === 0) return 0;
  const pieces: { readonly node: Text; readonly start: number }[] = [];
  let text = '';
  const lineBreak = (): void => {
    if (text !== '' && !text.endsWith('\n')) text += '\n';
  };
  const collect = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pieces.push({ node: node as Text, start: text.length });
      text += (node as Text).data;
      return;
    }
    if (!(node instanceof HTMLElement) || node.classList.contains('md-code__lang')) return;
    if (node.tagName === 'BR') {
      text += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(node.tagName);
    if (block) lineBreak();
    for (const child of [...node.childNodes]) collect(child);
    if (block) lineBreak();
  };
  collect(root);
  const spans = quoteSpans(text, quotes);
  // From the last span back, and within one from its last piece back: a
  // split keeps the head of a text node in the node itself, so every
  // offset still to be used stays where it was.
  for (const span of [...spans].reverse()) {
    const touched = pieces.filter((piece) => piece.start < span.end && span.start < piece.start + piece.node.data.length);
    touched.forEach((piece, index) => {
      const from = Math.max(span.start, piece.start) - piece.start;
      const to = Math.min(span.end, piece.start + piece.node.data.length) - piece.start;
      const middle = from === 0 ? piece.node : piece.node.splitText(from);
      if (to - from < middle.data.length) middle.splitText(to - from);
      const mark = el('mark', 'plan-bp__assume');
      mark.dataset['assume'] = span.key;
      middle.replaceWith(mark);
      mark.append(middle);
      decorate(mark, span.key, index === 0);
    });
  }
  return spans.length;
}

function shortDate(iso: string): string | null {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return null;
  return at.toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function failure(error: unknown): string {
  if (error instanceof PlanClientError && error.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
  return error instanceof Error ? error.message : String(error);
}

/** A change's words, marked: line breaks at its ends stay plain text, so
 * a new paragraph is not marked from the end of the line before it. */
function appendMarked(into: HTMLElement, tag: 'ins' | 'del', text: string): void {
  const [, head = '', body = '', tail = ''] = /^(\s*\n)?([\s\S]*?)(\n\s*)?$/u.exec(text) ?? [];
  if (head !== '') into.append(head);
  if (body !== '') into.append(el(tag, tag === 'ins' ? 'plan-bp__ins' : 'plan-bp__del', body));
  if (tail !== '') into.append(tail);
}

/** A word diff as one paragraph, the changes marked in place. */
function diffText(segments: readonly DiffSegment[], className = 'plan-bp__diff'): HTMLElement {
  const text = el('p', className);
  for (const segment of segments) {
    if (segment.kind === 'same') {
      text.append(segment.text);
      continue;
    }
    appendMarked(text, 'del', segment.removed);
    appendMarked(text, 'ins', segment.added);
  }
  return text;
}

/** A rewrite: the older words and the newer ones side by side. */
function beforeAfter(segments: readonly DiffSegment[]): HTMLElement {
  const pair = el('div', 'plan-bp__pair');
  const sides = [el('p', 'plan-bp__diff'), el('p', 'plan-bp__diff')] as const;
  for (const segment of segments) {
    if (segment.kind === 'same') {
      sides[0].append(segment.text);
      sides[1].append(segment.text);
      continue;
    }
    appendMarked(sides[0], 'del', segment.removed);
    appendMarked(sides[1], 'ins', segment.added);
  }
  const side = (label: string, body: HTMLElement): HTMLElement => {
    const box = el('div', 'plan-bp__side');
    box.append(el('span', 'lbl', label), body);
    return box;
  };
  pair.append(side('Before', sides[0]), side('After', sides[1]));
  return pair;
}

const REQUIREMENT_CHANGE_CHIP: Readonly<Record<RequirementChange['change'], string>> = {
  added: 'pp-chip--done',
  changed: 'pp-chip--rev',
  restored: 'pp-chip--rev',
  dropped: 'pp-chip--park',
};

const REQUIREMENT_CHANGE_WORD: Readonly<Record<RequirementChange['change'], string>> = {
  added: 'New',
  changed: 'Changed',
  restored: 'Restored',
  dropped: 'Dropped',
};

/** A section's chip in Compare. */
function sectionChip(section: ComparedSection): string {
  if (section.change === 'added') return 'New';
  if (section.change === 'removed') return 'Taken out';
  if (section.whole) return 'Too long to compare word by word';
  return section.size === 'rewritten' ? 'Rewritten' : CHANGE_SIZE_LABEL[section.size ?? 'small'];
}

/**
 * The sections part: the Blueprint as a page, in its fixed order.
 *
 * - The sections, with each requirement's id beside it; a dropped one is
 *   struck through in its place, never renumbered.
 * - What Margo assumed, in yellow where its words are and listed under
 *   "What Margo assumed" with "N made by Margo · M kept by you". Tapping
 *   one opens its panel: Keep (no turn; it lapses when she rewords it),
 *   Change it and Ask Margo (a message `about` it, which starts her turn),
 *   and the words it hangs on in their line.
 * - The ideas for later as chips, each with a star (no turn).
 * - A version picker, for any earlier revision (to read only), and
 *   Compare against any revision before the one shown. The owner reads a
 *   revision as a "version".
 *
 * Only the latest revision of a plan still being planned can be marked or
 * written about. A read of the plan that changes nothing it shows leaves
 * the part as it is; one that does draws it again, keeping an open panel's
 * elements (what the owner typed, the focus) and the focus on any control.
 */
class SectionsPart implements BlueprintPartHandle {
  private view: BlueprintView | null = null;
  private drawnFrom = '';
  /** The earlier revision shown; null for the latest. */
  private shown: number | null = null;
  /** Compare: the earlier revision set against `comparedTo`. */
  private comparing: number | null = null;
  /** Compare: the revision it was opened on. It stays while Compare is up,
   * so a version Margo writes meanwhile does not swap what is read. */
  private comparedTo: number | null = null;
  /** Compare: the latest revision when it was opened. */
  private comparedAt = 0;
  /** What Margo took out with the assumption whose panel was open. */
  private tookOut: TookOut | null = null;
  /** Revisions read, by number: one never changes once written. */
  private readonly read = new Map<number, PlanBlueprintJson>();
  private reading = new Set<number>();
  private barStatus = '';
  private panel: OpenPanel | null = null;
  /** What the owner typed to Margo about each assumption, kept while the
   * plan is shown, so closing a panel loses nothing. */
  private readonly drafts = new Map<string, string>();
  /** Marks being written, by `kind:key`, with the state they ask for. */
  private readonly pending = new Map<string, boolean>();
  /** Messages about an assumption being sent, by its key: a panel closed
   * and opened again shows it, with its buttons off, until it is in. */
  private readonly sending = new Set<string>();
  /** What the last Keep, Change it or Ask said, by assumption key: the
   * panel open for it shows that, whichever panel the owner pressed in. */
  private readonly said = new Map<string, string>();
  private ideaStatus = '';
  private told: number | null = null;
  private toldReading = 'latest';
  private disposed = false;
  /** The mount outlives the part (the next plan's part draws into it), so
   * its listeners go with the part. */
  private readonly listening = new AbortController();
  /** The owner's notes: the tray under the latest version, and the bar that
   * offers Add a note for selected words. */
  private readonly tray: NotesTray;
  private readonly bar: SelectionBar;
  /** The one note being written. It is kept, with what the owner typed,
   * while an earlier version or What changed? is up, and shows again with
   * the latest. */
  private noteForm: OpenNote | null = null;

  /** Where the version picker and What changed? go, when the page gives
   * a place for them; null: at the top of the sections. */
  private readonly barMount: HTMLElement | null;
  /** Told of a spot in the sections before a link brings it into view. */
  private readonly revealSpot: (target: HTMLElement) => void;
  /** The crew's part of What is there today is open: kept across reads
   * while this plan is shown, closed at first. */
  private crewOpen = false;

  constructor(private readonly mount: HTMLElement, slots: BlueprintSlots = {}) {
    mount.classList.add('plan-bp');
    this.barMount = slots.bar ?? null;
    const reveal = slots.reveal ?? (() => undefined);
    // A spot in the crew's folded part (a note's words, an assumption's)
    // opens it before it is brought into view.
    this.revealSpot = (target) => {
      const crew = target.closest<HTMLDetailsElement>('details.plan-bp__crew');
      if (crew !== null && !crew.open) {
        crew.open = true;
        this.crewOpen = true;
      }
      reveal(target);
    };
    const { signal } = this.listening;
    for (const root of this.barMount === null ? [mount] : [mount, this.barMount]) {
      root.addEventListener('click', (event) => this.onClick(event), { signal });
      root.addEventListener('keydown', (event) => this.onKey(event), { signal });
      root.addEventListener('change', (event) => this.onChange(event), { signal });
    }
    this.tray = new NotesTray({
      add: (text, target) => this.addNote(text, target, this.latest()),
      change: (note, text) => this.noteWrite((actions) => actions.changeNote(note, text)),
      withdraw: (note) => this.noteWrite((actions) => actions.withdrawNote(note)),
      send: () => this.noteWrite((actions) => actions.sendNotes()),
      reopen: (note) => this.noteWrite((actions) => actions.reopenNote(note)),
    }, (note) => this.showNoteWords(note), (part, key) => {
      const latest = this.view?.blueprint;
      if (latest?.format !== 2) return undefined;
      switch (part) {
        case 'assumption': return latest.document.assumptions.find((assumption) => assumption.key === key)?.says;
        case 'idea': return latest.document.ideas.find((idea) => idea.key === key)?.text;
        case 'heist': return latest.document.build?.heists.find((heist) => heist.key === key)?.title;
      }
    }, {
      cardQuestion: (key) => this.view?.questions.find((question) => question.key === key && question.status !== 'withdrawn')?.card.question,
      show: (how, key) => this.showClosedBy(how, key),
    }, (place, refs, label) => {
      const figure = this.view?.figure;
      if (figure === undefined) throw new Error('a picture note is drawn with the page that has pictures');
      return figure(place, refs, label);
    });
    this.bar = new SelectionBar(
      (node) => this.notablePart(node),
      (target) => {
        const latest = this.view?.blueprint;
        if (latest?.format !== 2) return;
        this.openNote({ target, place: formPlace(latest.document, target.part, target.key) }, blockOfNote(target), noteItem(target));
      },
      () => this.notable(),
      (node) => this.noNote(node),
      (target) => {
        const view = this.view;
        if (view === null || view.blueprint.format !== 2 || view.actions.research === undefined || !this.notable()) return;
        view.actions.research({
          part: target.part, key: target.key, quote: target.quote, occurrence: target.occurrence,
          revision: view.blueprint.revision, subject: target.quote ?? '',
        });
      },
    );
  }

  update(view: BlueprintView): void {
    const was = this.view?.blueprint;
    // Another plan: a note being written in this one is kept for it.
    if (this.noteForm !== null && this.view !== null && this.view.plan.id !== view.plan.id) {
      this.leaveNote(this.noteForm);
      this.noteForm = null;
    }
    // The latest revision, once another comes, is an earlier one: it is
    // kept as read (it never changes), for Compare and the picker.
    if (was !== undefined && was.planId === view.blueprint.planId && was.revision < view.blueprint.revision) this.read.set(was.revision, was);
    this.view = view;
    const latest = view.blueprint.revision;
    if (this.shown !== null && this.shown >= latest) this.shown = null;
    this.tray.update(view.notes, view.plan.status === 'planning', view.unreadableNotes ?? 0, view.pictures ?? []);
    // A note being written follows Margo to her new version.
    if (this.noteForm !== null) this.follow(this.noteForm);
    const from = this.drawingOf(view);
    if (from === this.drawnFrom) return;
    this.drawnFrom = from;
    this.draw();
  }

  dispose(): void {
    // A note being written is kept for when this plan shows again.
    if (this.noteForm !== null) this.leaveNote(this.noteForm);
    this.noteForm = null;
    this.disposed = true;
    this.listening.abort();
    this.bar.dispose();
    this.barMount?.replaceChildren();
    this.mount.classList.remove('plan-bp');
    this.tell(null);
  }

  showLatest(): void {
    if (this.disposed || (this.shown === null && this.comparing === null)) return;
    this.shown = null;
    this.endCompare();
    this.barStatus = '';
    this.tookOut = null;
    this.close(false);
    this.draw();
  }

  showNotes(): boolean {
    if (this.disposed) return false;
    this.showLatest();
    return this.tray.focusToSend();
  }

  showNote(id: string): boolean {
    if (this.disposed) return false;
    this.showLatest();
    return this.tray.showNote(id);
  }

  showAssumption(key: string): boolean {
    if (this.disposed || this.comparing !== null || this.assumption(key) === null) return false;
    // Its row in What Margo assumed, where the panel opens: shown first.
    const row = this.mount.querySelector<HTMLElement>(`.plan-bp__arow[data-key="${CSS.escape(key)}"]`);
    if (row !== null) this.revealSpot(row);
    const panel = this.panel;
    if (panel?.key === key && panel.from === 'list') {
      panel.root.querySelector<HTMLElement>('.plan-bp__says')?.focus({ preventScroll: true });
      panel.root.scrollIntoView?.({ block: 'nearest' });
    } else {
      this.toggle(key, 'list');
    }
    return true;
  }

  showDecision(key: string): boolean {
    if (this.disposed || this.comparing !== null) return false;
    const row = this.mount.querySelector<HTMLElement>(`[data-block="decisions"] .plan-bp__dec[data-key="${CSS.escape(key)}"]`);
    if (row === null) return false;
    row.tabIndex = -1;
    this.revealSpot(row);
    row.scrollIntoView?.({ block: 'center' });
    row.focus({ preventScroll: true });
    return true;
  }

  showRequirement(id: string): boolean {
    if (this.disposed || this.comparing !== null) return false;
    this.showLatest();
    const item = this.mount.querySelector<HTMLElement>(`.plan-bp__req[data-id="${CSS.escape(id)}"]`);
    if (item === null) return false;
    item.tabIndex = -1;
    this.revealSpot(item);
    item.scrollIntoView?.({ block: 'center' });
    item.focus({ preventScroll: true });
    return true;
  }

  // ── State ──

  private latest(): number {
    return this.view?.blueprint.revision ?? 0;
  }

  /** The revision on screen. */
  private displayed(): number {
    return this.shown ?? this.latest();
  }

  private revisionOf(revision: number): PlanBlueprintJson | null {
    const view = this.view;
    if (view === null) return null;
    return revision === view.blueprint.revision ? view.blueprint : this.read.get(revision) ?? null;
  }

  /** Marks and writes about the Blueprint: the latest revision of a plan
   * still being planned only. */
  private writable(): boolean {
    return this.view !== null && this.shown === null && this.comparing === null && this.view.plan.status === 'planning';
  }

  /** What a read changes on screen: the revision, the plan's state, the
   * marks, the answered cards, and what holds the build plan (a card that
   * waits, or an answer changed since). */
  private drawingOf(view: BlueprintView): string {
    const answered = view.questions
      .filter((question) => question.status === 'answered')
      .map((question) => [question.key, question.seq, question.card.question, question.answer, question.note]);
    const builds = view.blueprint.format === 2 && view.blueprint.document.build !== null;
    const holding = builds ? view.questions.map((question) => [question.key, question.status, question.changedSinceBlueprint, question.card.question]) : [];
    const marks = view.marks.map((mark) => [mark.kind, mark.key, mark.text]);
    // The notes the text shows in blue; the tray draws itself.
    const notes = view.notes
      .filter((note) => note.status === 'draft' || note.status === 'sent')
      .map((note) => [note.id, note.status, note.text, note.on.part, note.on.key, note.on.quote, note.on.occurrence]);
    return JSON.stringify([view.plan.id, view.plan.status, view.blueprint.revision, marks, answered, holding, notes]);
  }

  /** Tell the page which revision is on screen, when that changed. */
  private tell(shown: number | null): void {
    if (shown === this.told) return;
    this.told = shown;
    this.mount.dispatchEvent(new CustomEvent<number | null>(BLUEPRINT_SHOWN_EVENT, { bubbles: true, detail: shown }));
  }

  /** Tell the host what is on screen, when that changed, so How it works
   * shows the same. */
  private tellReading(): void {
    const reading: BlueprintReading = this.comparing !== null ? { kind: 'compare' }
      : this.shown === null ? LATEST
      : { kind: 'earlier', revision: this.shown, blueprint: this.revisionOf(this.shown) };
    const told = reading.kind === 'earlier' ? `earlier:${reading.revision}:${reading.blueprint !== null}` : reading.kind;
    if (told === this.toldReading) return;
    this.toldReading = told;
    this.mount.dispatchEvent(new CustomEvent<BlueprintReading>(BLUEPRINT_READING_EVENT, { bubbles: true, detail: reading }));
  }

  /** Read a revision once; the drawing follows. */
  private load(revision: number): void {
    const view = this.view;
    if (view === null || this.revisionOf(revision) !== null || this.reading.has(revision)) return;
    this.reading.add(revision);
    const planId = view.plan.id;
    view.actions.revision(revision).then((got) => {
      if (got.planId !== planId || got.revision !== revision) {
        throw new BlueprintRevisionError(`asked for version ${revision} of plan "${planId}", got version ${got.revision} of plan "${got.planId}"`);
      }
      this.read.set(revision, got);
    }).catch((error: unknown) => {
      // Said only while the owner still looks at it: shown, or in Compare.
      const comparing = this.comparing !== null && (this.comparing === revision || this.comparedTo === revision);
      if (this.shown !== revision && !comparing) return;
      this.barStatus = `Could not open version ${revision}: ${failure(error)}`;
      if (this.shown === revision) this.shown = null;
      if (comparing) this.endCompare();
    }).finally(() => {
      this.reading.delete(revision);
      if (!this.disposed) this.draw();
    });
  }

  // ── Events ──

  private onClick(event: MouseEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest<HTMLElement>('[data-act]');
    if (control === null || control === undefined || !this.within(control)) {
      // The innermost mark: a note's blue words in Margo's yellow, or hers
      // in a note's. A click that ends a selection of words is the owner
      // selecting them, not opening anything.
      const mark = target?.closest<HTMLElement>('mark[data-note], mark[data-assume]');
      if (mark === null || mark === undefined || !this.mount.contains(mark) || document.getSelection()?.isCollapsed === false) return;
      if (mark.dataset['note'] !== undefined) this.tray.focusNote(mark.dataset['note']);
      else this.toggle(mark.dataset['assume']!, 'text');
      return;
    }
    const key = control.dataset['key'] ?? '';
    switch (control.dataset['act']) {
      case 'assume': this.toggle(key, 'list'); break;
      case 'addnote': this.openBlockNote(key as BlueprintBlockKey); break;
      case 'close': this.close(true); break;
      case 'keep': void this.keep(key); break;
      case 'star': void this.star(key); break;
      case 'compare': this.openCompare(); break;
      case 'compare-close': this.closeCompare(); break;
      case 'latest': this.pick(null); break;
      case 'board': this.view?.actions.openDeckAt(key); break;
      case 'words': this.showWords(key); break;
    }
  }

  private onKey(event: KeyboardEvent): void {
    const target = event.target instanceof HTMLElement ? event.target : null;
    // Escape that ends an input method's composition, or that something
    // else took, is not the owner's.
    if (event.key === 'Escape' && this.panel !== null && !event.defaultPrevented && !isComposing(event)) {
      event.preventDefault();
      this.close(true);
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && target?.matches('mark[data-note][role="button"]') === true) {
      event.preventDefault();
      this.tray.focusNote(target.dataset['note']!);
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && target?.matches('mark[data-assume][role="button"]') === true) {
      event.preventDefault();
      this.toggle(target.dataset['assume']!, 'text');
    }
  }

  private onChange(event: Event): void {
    const target = event.target;
    if (!(target instanceof HTMLSelectElement)) return;
    const value = Number(target.value);
    if (target.dataset['act'] === 'pick') this.pick(value === this.latest() ? null : value);
    else if (target.dataset['act'] === 'against') {
      this.comparing = value;
      this.load(value);
      this.draw();
    }
  }

  // ── The picker and Compare ──

  private pick(revision: number | null): void {
    this.shown = revision;
    this.endCompare();
    this.barStatus = '';
    this.tookOut = null;
    this.close(false);
    if (revision !== null) this.load(revision);
    this.draw();
    if (revision === null) this.find('[data-focus="pick"]')?.focus({ preventScroll: true });
  }

  private openCompare(): void {
    const shown = this.displayed();
    if (shown < 2) return;
    this.close(false);
    this.barStatus = '';
    this.tookOut = null;
    this.comparing = shown - 1;
    this.comparedTo = shown;
    this.comparedAt = this.latest();
    this.load(shown - 1);
    this.load(shown);
    this.draw();
    this.mount.querySelector<HTMLElement>('[data-focus="against"]')?.focus({ preventScroll: true });
  }

  private endCompare(): void {
    this.comparing = null;
    this.comparedTo = null;
  }

  private closeCompare(): void {
    this.endCompare();
    this.draw();
    this.find('[data-focus="compare"]')?.focus({ preventScroll: true });
  }

  endComparing(): void {
    if (this.disposed || this.comparing === null) return;
    this.endCompare();
    this.draw();
  }

  // ── The assumption panel ──

  private assumption(key: string): BlueprintAssumption | null {
    const shown = this.revisionOf(this.displayed());
    if (shown?.format !== 2) return null;
    return shown.document.assumptions.find((assumption) => assumption.key === key) ?? null;
  }

  private toggle(key: string, from: PanelFrom): void {
    if (this.assumption(key) === null) return;
    if (this.panel?.key === key && this.panel.from === from) {
      this.close(true);
      return;
    }
    this.close(false);
    this.tookOut = null;
    this.panel = this.makePanel(key, from);
    this.draw();
    this.panel.root.querySelector<HTMLElement>('.plan-bp__says')?.focus({ preventScroll: true });
    this.panel.root.scrollIntoView?.({ block: 'nearest' });
  }

  /** An assumption's words in the text, from its panel in What Margo
   * assumed: brought into view, focused and lit; the panel stays open. */
  private showWords(key: string): void {
    const words = this.mount.querySelector<HTMLElement>(`mark[data-focus="text:${CSS.escape(key)}"]`);
    if (words === null) return;
    this.revealSpot(words);
    words.scrollIntoView?.({ block: 'center' });
    words.focus({ preventScroll: true });
  }

  /** Close the panel; `back` puts the focus where it was opened from. */
  private close(back: boolean): void {
    const panel = this.panel;
    if (panel === null) return;
    this.drafts.set(panel.key, panel.input.value);
    // What a write said is kept while it is still going, for the panel
    // opened again; once it is in, closing the panel lets it go.
    if (!this.sending.has(panel.key) && !this.pending.has(`kept:${panel.key}`)) this.said.delete(panel.key);
    this.panel = null;
    this.draw();
    if (back) this.mount.querySelector<HTMLElement>(`[data-focus="${panel.from}:${CSS.escape(panel.key)}"]`)?.focus({ preventScroll: true });
  }

  private makePanel(key: string, from: PanelFrom): OpenPanel {
    // It moves in once, when it opens: a later draw takes the class off.
    const root = el('div', 'plan-bp__panel plan-bp__panel--opening');
    root.id = 'plan-bp-panel';
    root.setAttribute('role', 'region');
    const info = el('div', 'plan-bp__panel-info');
    const talk = el('div', 'plan-bp__talk');
    const input = el('textarea', 'pp-input plan-bp__input');
    input.rows = 2;
    input.placeholder = `Say what it should be, or ask ${PLANNER_NAME} about it`;
    input.value = this.drafts.get(key) ?? '';
    input.addEventListener('input', () => this.drafts.set(key, input.value));
    const buttons = el('div', 'plan-bp__acts');
    const change = el('button', 'pp-btn plan-bp__change', 'Change it');
    change.type = 'button';
    const ask = el('button', 'pp-btn pp-btn--secondary plan-bp__ask', `Ask ${PLANNER_NAME}`);
    ask.type = 'button';
    change.addEventListener('click', () => void this.send('change'));
    ask.addEventListener('click', () => void this.send('ask'));
    change.disabled = this.busy(key);
    ask.disabled = this.busy(key);
    buttons.append(change, ask);
    talk.append(input, buttons, el('p', 'plan-bp__hint', `Either one writes to ${PLANNER_NAME}: she changes the Blueprint or answers in the conversation.`));
    const status = el('p', 'plan-bp__status');
    status.setAttribute('role', 'status');
    root.append(info, talk, status);
    return { key, from, root, info, talk, input, change, ask, status };
  }

  /** A write about the assumption is out, Keep or a message: one at a
   * time, so their words do not cross. */
  private busy(key: string): boolean {
    return this.sending.has(key) || this.pending.has(`kept:${key}`);
  }

  /** The panel's own words, drawn again with each read. */
  private fillPanel(panel: OpenPanel, doc: BlueprintDocument, assumption: BlueprintAssumption, marks: readonly Pick<PlanMarkJson, 'kind' | 'key' | 'text'>[]): void {
    const writable = this.writable();
    const kept = isKept(assumption, marks);
    panel.root.setAttribute('aria-label', `${PLANNER_NAME} assumed: ${assumption.says}`);
    panel.root.dataset['key'] = assumption.key;
    panel.root.dataset['says'] = assumption.says;
    const head = el('div', 'plan-bp__panel-head');
    head.append(el('span', 'lbl', `${PLANNER_NAME} assumed`));
    const close = el('button', 'pp-btn pp-btn--secondary plan-bp__close', '✕');
    close.type = 'button';
    close.dataset['act'] = 'close';
    close.setAttribute('aria-label', 'Close');
    head.append(close);
    const says = el('p', 'plan-bp__says', assumption.says);
    says.tabIndex = -1;
    const parts: HTMLElement[] = [head, says];
    const context = quoteContext(doc, assumption);
    const where = el('p', 'plan-bp__where');
    if (context === null) {
      where.textContent = `It is not in the text: ${PLANNER_NAME} noted it only in this list.`;
    } else {
      // Opened from What Margo assumed, the place is a link to her words in
      // the text: in another chapter, it opens that one (owner ruling 2026-12-19).
      const on = el('span', 'plan-bp__where-on');
      if (panel.from === 'list') {
        const place = el('button', 'plan-bp__where-go', context.where);
        place.type = 'button';
        place.dataset['act'] = 'words';
        place.dataset['key'] = assumption.key;
        place.title = 'Show these words where they are';
        on.append('Where it shows, in ', place, ': ');
      } else {
        on.append(`Where it shows, in ${context.where}: `);
      }
      where.append(on);
      const line = el('span', 'plan-bp__line');
      line.append(context.before, el('mark', 'plan-bp__quote', context.quote), context.after);
      where.append(line);
    }
    parts.push(where);
    const keepRow = el('div', 'plan-bp__keep');
    if (kept) {
      keepRow.append(el('span', 'pp-chip pp-chip--done plan-bp__kept', '✓ Kept by you'), el('span', 'plan-bp__hint', `It stays kept until ${PLANNER_NAME} rewords it.`));
    } else if (writable) {
      const busy = this.pending.has(`kept:${assumption.key}`);
      const keep = el('button', 'pp-btn plan-bp__keepbtn', busy ? 'Keeping…' : 'Keep it');
      keep.type = 'button';
      keep.dataset['act'] = 'keep';
      keep.dataset['key'] = assumption.key;
      keep.dataset['focus'] = `keep:${assumption.key}`;
      keep.disabled = this.busy(assumption.key);
      keepRow.append(keep, el('span', 'plan-bp__hint', `Keeping it doesn't message ${PLANNER_NAME}.`));
    }
    if (keepRow.childElementCount > 0) parts.push(keepRow);
    const research = this.view?.actions.research;
    if (writable && research !== undefined) {
      const ask = el('div', 'plan-bp__keep plan-bp__research');
      const button = el('button', 'pp-btn pp-btn--secondary plan-bp__researchbtn', 'Research this');
      button.type = 'button';
      button.dataset['focus'] = `research:${assumption.key}`;
      button.addEventListener('click', () => {
        research({
          part: 'assumption', key: assumption.key, quote: null, occurrence: null,
          revision: this.latest(), subject: assumption.says,
        });
      });
      ask.append(button, el('span', 'plan-bp__hint', 'Asks the web about this assumption; nothing else of the plan goes.'));
      parts.push(ask);
    }
    if (!writable) {
      const why = this.view?.plan.status === 'archived' ? 'This plan is archived: nothing in it changes now.'
        : this.shown !== null ? 'This is an earlier version, to read. Go back to the latest to keep or change it.'
        : '';
      if (why !== '') parts.push(el('p', 'plan-bp__hint', why));
    }
    panel.info.replaceChildren(...parts);
    panel.talk.hidden = !writable;
    const busy = this.busy(assumption.key);
    panel.change.disabled = busy;
    panel.ask.disabled = busy;
    const status = this.said.get(assumption.key) ?? '';
    // Written only when it changes, so a screen reader hears it once.
    if (panel.status.textContent !== status) panel.status.textContent = status;
  }

  private async keep(key: string): Promise<void> {
    const view = this.view;
    if (view === null || !this.writable() || this.busy(key)) return;
    const says = this.assumption(key)?.says ?? key;
    this.pending.set(`kept:${key}`, true);
    this.said.delete(key);
    this.draw();
    let said = `Kept. ${PLANNER_NAME} wasn't messaged.`;
    try {
      await view.actions.keep(key, view.blueprint.revision);
    } catch (error) {
      said = error instanceof PlanClientError && error.code === 'blueprint_changed'
        ? `${PLANNER_NAME} reworded it since: read it again.`
        : `Not kept: ${failure(error)}`;
    } finally {
      this.pending.delete(`kept:${key}`);
    }
    if (!this.disposed) this.report(key, says, said, '');
  }

  private async send(intent: 'change' | 'ask'): Promise<void> {
    const view = this.view;
    const panel = this.panel;
    // One write per assumption at a time: while one is out, the buttons
    // are off on every panel drawn for it (fillPanel, makePanel), and a
    // press that reaches one anyway sends nothing.
    if (view === null || panel === null || !this.writable() || this.busy(panel.key)) return;
    const key = panel.key;
    const says = panel.root.dataset['says'] ?? key;
    const text = panel.input.value.trim();
    if (text === '') {
      this.said.set(key, intent === 'change' ? 'Say what it should be first.' : 'Write your question first.');
      this.draw();
      panel.input.focus();
      return;
    }
    const about: PlanPartAboutJson = { kind: 'assumption', key, intent, revision: view.blueprint.revision };
    // The pressed button goes off while it sends: the focus moves to the
    // box, still in the panel.
    if (document.activeElement === panel.change || document.activeElement === panel.ask) panel.input.focus({ preventScroll: true });
    this.sending.add(key);
    this.said.set(key, 'Sending…');
    this.draw();
    let said: string;
    let unsent = '';
    try {
      await view.actions.say(text, about);
      // What was sent leaves the box; words typed while it was sending stay.
      if ((this.drafts.get(key) ?? '').trim() === text) this.drafts.set(key, '');
      if (this.panel?.key === key && this.panel.input.value.trim() === text) this.panel.input.value = '';
      said = intent === 'change'
        ? `Sent. ${PLANNER_NAME} changes it and answers in the conversation.`
        : `Sent. ${PLANNER_NAME} answers in the conversation.`;
    } catch (error) {
      said = `Not sent: ${failure(error)}`;
      unsent = text;
    } finally {
      this.sending.delete(key);
    }
    if (!this.disposed) this.report(key, says, said, unsent);
  }

  /** How a write went: in its panel, or, when a new version took its
   * assumption out while it was out, in the took-out line (shown again if
   * the owner moved on), with the words of a message not sent. Nothing is
   * kept against a key that has gone, so a version that brings it back
   * opens clean. */
  private report(key: string, says: string, said: string, unsent: string): void {
    const latest = this.view?.blueprint;
    if (latest?.format === 2 && latest.document.assumptions.some((assumption) => assumption.key === key)) {
      this.said.set(key, said);
    } else {
      this.said.delete(key);
      this.tookOut = { key, says, result: said, words: unsent };
    }
    this.draw();
  }

  // ── Stars ──

  private async star(key: string): Promise<void> {
    const view = this.view;
    if (view === null || !this.writable() || this.pending.has(`starred:${key}`)) return;
    const starred = !view.marks.some((mark) => mark.kind === 'starred' && mark.key === key);
    this.pending.set(`starred:${key}`, starred);
    this.ideaStatus = '';
    this.draw();
    try {
      await view.actions.star(key, starred);
    } catch (error) {
      this.ideaStatus = `${starred ? 'Not starred' : 'The star is still on'}: ${failure(error)}`;
    } finally {
      this.pending.delete(`starred:${key}`);
    }
    if (!this.disposed) this.draw();
  }

  // ── Notes ──

  /** Notes go on the latest version of a plan still being planned, when it
   * is a document. */
  private notable(): boolean {
    return this.writable() && this.view?.blueprint.format === 2;
  }

  /** The part of the Blueprint a node of the page is in, as the bar reads
   * a selection: a section's text or a requirement's. */
  private notablePart(node: Node): NotablePart | null {
    const element = node instanceof Element ? node : node.parentElement;
    const root = element?.closest<HTMLElement>('[data-note-part]') ?? null;
    if (root === null || !this.mount.contains(root)) return null;
    return { root, part: root.dataset['notePart'] as PlanNotePart, key: root.dataset['noteKey'] ?? '' };
  }

  /** Why words selected in the Blueprint outside every part that takes a
   * note take none, and what to do instead; null outside the Blueprint's
   * blocks, or in a note being written. */
  private noNote(node: Node): NoNote | null {
    const element = node instanceof Element ? node : node.parentElement;
    const block = element?.closest<HTMLElement>('[data-block]') ?? null;
    if (element === null || element === undefined || block === null || !this.mount.contains(block) || element.closest('.plan-note-form') !== null) return null;
    const title = BLUEPRINT_BLOCK_TITLES[block.dataset['block'] as BlueprintBlockKey];
    const say = (reason: string): NoNote => ({ reason, root: block });
    if (element.closest('[data-note-skip], .md-code__lang') !== null) {
      return say(`These are the page's own words, not ${PLANNER_NAME}'s. Select her words, or press Add a note by ${title}.`);
    }
    switch (block.dataset['block']) {
      case 'assumed': return say(`Words here take a note through Add a note by ${title}: choose the assumption there.`);
      case 'parked': return say(`Words here take a note through Add a note by ${title}: choose the idea there.`);
      case 'decisions': return say(`Your decisions take no note. To change one, tell ${PLANNER_NAME} in the conversation.`);
      default: return say(`These words take no note. Select words under ${title}, or press its Add a note.`);
    }
  }

  /** This plan's notes being written and left for another form. */
  private planDrafts(): Map<string, NoteDraft> {
    const planId = this.view?.plan.id ?? '';
    let drafts = noteDrafts.get(planId);
    if (drafts === undefined) {
      drafts = new Map();
      noteDrafts.set(planId, drafts);
    }
    return drafts;
  }

  /** The note being written in `block` and left for another form, the
   * latest left first; null when there is none. */
  private draftIn(block: BlueprintBlockKey): string | null {
    const keys = [...this.planDrafts()].filter(([, draft]) => draft.block === block).map(([key]) => key);
    return keys.at(-1) ?? null;
  }

  /** The open form is left: what it holds is kept as a draft, or dropped
   * when it holds nothing. */
  private leaveNote(open: OpenNote): void {
    const drafts = this.planDrafts();
    drafts.delete(open.key);
    const { form, block, item } = open;
    if (form.text.trim() !== '') drafts.set(open.key, { where: form.where, block, item, kept: form.kept, revision: form.revision });
  }

  /** A block's own Add a note: a section takes a note on the whole of it;
   * the requirements, What Margo assumed and the ideas for later ask which
   * one, and the build plan the whole of it or which heist. A note begun
   * there and left for another form opens again, with its words. Pressed
   * again, it closes the form, its words kept. */
  private openBlockNote(key: BlueprintBlockKey): void {
    const view = this.view;
    if (view === null || view.blueprint.format !== 2 || key === 'decisions') return;
    const open = this.noteForm;
    if (open !== null && open.block === key && (open.item === null || this.draftIn(key) === null)) {
      this.leaveNote(open);
      this.noteForm = null;
      this.draw();
      this.mount.querySelector<HTMLElement>(`[data-focus="addnote:${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
      return;
    }
    const draft = this.draftIn(key);
    if (draft !== null) {
      const { where, block, item } = this.planDrafts().get(draft)!;
      this.openNote(where, block, item, draft);
      return;
    }
    const doc = view.blueprint.document;
    if ((BLUEPRINT_SECTION_KEYS as readonly string[]).includes(key)) {
      this.openNote({ target: { part: 'section', key, quote: null, occurrence: null }, place: BLUEPRINT_BLOCK_TITLES[key] }, key, null);
      return;
    }
    this.openNote({ choices: blockChoices(doc, key), title: BLUEPRINT_BLOCK_TITLES[key] }, key, null);
  }

  /** A form opened elsewhere on the page (the build plan's waves): this
   * one is kept as a draft. */
  private letGoNote(form: NoteForm): void {
    const open = this.noteForm;
    if (open?.form !== form || this.disposed) return;
    this.leaveNote(open);
    this.noteForm = null;
    this.draw();
  }

  /** Open the form for one note, on the latest version, in place of the one
   * open, which is kept as a draft. A draft begun at `key` opens again with
   * its words, and follows Margo to her latest version. */
  private openNote(where: NoteWhere, block: BlueprintBlockKey, item: string | null, key = draftKey(where, block)): void {
    if (!this.notable()) return;
    const open = this.noteForm;
    if (open?.key === key) {
      open.form.focus();
      return;
    }
    if (open !== null) this.leaveNote(open);
    const drafts = this.planDrafts();
    const draft = drafts.get(key);
    drafts.delete(key);
    const form: NoteForm = new NoteForm(
      draft?.where ?? where,
      draft?.revision ?? this.latest(),
      (text, target, revision) => this.addNote(text, target, revision),
      (end) => { this.closeNote(form, end); },
      draft?.kept ?? null,
    );
    this.noteForm = { form, block, item: draft?.item ?? item, key };
    holdNoteForm(form, () => { this.letGoNote(form); });
    this.follow(this.noteForm);
    this.draw();
    form.focus();
  }

  /**
   * A note being written on an earlier version goes on the latest: as it
   * was, when its part and words are there; on the whole part, when its
   * words are gone; and when its part is gone, the owner chooses another
   * under the same title. The form says which, with the words kept.
   */
  private follow(open: OpenNote): void {
    const latest = this.view?.blueprint;
    if (latest?.format !== 2 || open.form.revision >= latest.revision) return;
    const doc = latest.document;
    const next = noteOnLatest(open.form, doc, latest.revision, BLUEPRINT_BLOCK_TITLES[open.block], blockChoices(doc, open.block));
    open.form.moveTo(latest.revision, next.where, next.notice);
    if (next.lost) this.noteForm = { ...open, item: null };
  }

  /** The form closes (added, or cancelled): its words go with it, and the
   * focus goes back to the block's Add a note if it was in the form or on
   * nothing. An owner who went on elsewhere while the note was being added
   * keeps the focus where they went. */
  private closeNote(form: NoteForm, end: NoteFormEnd): void {
    const open = this.noteForm;
    if (open?.form !== form) return;
    const active = document.activeElement;
    const back = active === null || active === document.body || form.root.contains(active);
    this.noteForm = null;
    this.planDrafts().delete(open.key);
    this.draw();
    if (back && (end === 'added' || end === 'cancelled')) this.mount.querySelector<HTMLElement>(`[data-focus="addnote:${CSS.escape(open.block)}"]`)?.focus({ preventScroll: true });
  }

  private async addNote(text: string, target: NoteTarget, revision: number): Promise<void> {
    const view = this.view;
    if (view === null || view.plan.status !== 'planning') throw new Error('This plan is archived: it takes no more notes.');
    await addNoteAt((words, on) => view.actions.addNote(words, on), text, target, revision);
  }

  /** A write about the notes, through the shown plan's actions. */
  private noteWrite(write: (actions: BlueprintActions) => Promise<void>): Promise<void> {
    const view = this.view;
    return view === null ? Promise.reject(new Error('No plan is shown.')) : write(view.actions);
  }

  /** The tray's words: bring them into view in the text and light them up
   * for a moment; false when the latest version no longer has them. */
  private showNoteWords(note: string): boolean {
    const pieces = [...this.mount.querySelectorAll<HTMLElement>(`mark[data-note="${CSS.escape(note)}"]`)];
    const first = pieces.find((piece) => piece.tabIndex === 0);
    if (first === undefined) return false;
    this.revealSpot(first);
    first.scrollIntoView?.({ block: 'center' });
    first.focus({ preventScroll: true });
    for (const piece of pieces) piece.classList.add('plan-note__mark--lit');
    setTimeout(() => { for (const piece of pieces) piece.classList.remove('plan-note__mark--lit'); }, 1600);
    return true;
  }

  /** What closed a note: the deck at its card, or the assumption or the
   * idea in the latest version, brought into view, focused and lit. */
  private showClosedBy(how: 'card' | 'assumption' | 'idea', key: string): void {
    const view = this.view;
    if (view === null) return;
    if (how === 'card') {
      view.actions.openDeckAt(key);
      return;
    }
    this.showLatest();
    const target = this.mount.querySelector<HTMLElement>(how === 'assumption' ? `.plan-bp__abtn[data-key="${CSS.escape(key)}"]` : `.plan-bp__idea[data-key="${CSS.escape(key)}"]`);
    if (target === null) return;
    this.revealSpot(target);
    target.scrollIntoView?.({ block: 'center' });
    // On an archived plan an idea's star is disabled and takes no focus:
    // its row takes it, as the assumption takes it.
    const focusable = target instanceof HTMLButtonElement && target.disabled ? target.closest<HTMLElement>('li') ?? target : target;
    if (focusable !== target) focusable.tabIndex = -1;
    focusable.focus({ preventScroll: true });
    target.classList.add('plan-note__lit');
    setTimeout(() => target.classList.remove('plan-note__lit'), 1600);
  }

  // ── Drawing ──

  private draw(): void {
    const view = this.view;
    if (view === null || this.disposed) return;
    const active = document.activeElement instanceof HTMLElement && this.within(document.activeElement) ? document.activeElement : null;
    const keepFocus = active !== null && this.panel?.root.contains(active) === true ? active : null;
    const focusKey = keepFocus === null ? active?.dataset['focus'] ?? null : null;
    // Focus on the yellow words (or the row) that opened the panel counts
    // as focus in it, if a new version takes them out.
    const opener = this.panel !== null && active?.dataset['focus'] === `${this.panel.from}:${this.panel.key}` ? active : null;
    // The note form and the tray are kept, and drawn in again: the focus
    // stays on what it was on in them (a box being written in, too).
    const noteFocus = active !== null && (this.noteForm?.form.root.contains(active) === true || this.tray.root.contains(active)) ? active : null;

    // A panel already on screen is drawn again, not opened: it does not
    // move in again.
    if (this.panel?.root.isConnected === true) this.panel.root.classList.remove('plan-bp__panel--opening');
    const nodes: HTMLElement[] = [];
    const bar = this.drawBar();
    if (this.barMount !== null) this.barMount.replaceChildren(...(bar === null ? [] : [bar]));
    else if (bar !== null) nodes.push(bar);
    if (this.barStatus !== '') nodes.push(el('p', 'plan-bp__status plan-bp__barstatus', this.barStatus));
    const doc = this.comparing === null ? this.revisionOf(this.displayed()) : null;
    if (this.tookOut !== null && (doc?.format !== 2 || doc.document.assumptions.length === 0)) {
      // No What Margo assumed to say it in: it is said under the bar.
      nodes.push(this.drawTookOut(this.tookOut));
    }
    if (this.comparing !== null) {
      nodes.push(this.drawCompare());
    } else {
      if (this.shown !== null) nodes.push(this.drawOlder());
      const revision = this.revisionOf(this.displayed());
      if (revision === null) nodes.push(el('p', 'plan-bp__reading', `Opening version ${this.displayed()}…`));
      else if (revision.format === 1) nodes.push(renderMarkdown(revision.body, el('div', 'plan-doc__md')));
      else {
        nodes.push(...this.drawDocument(revision.document, view));
        if (this.shown === null) nodes.push(this.tray.root);
      }
    }
    this.mount.replaceChildren(...nodes);
    const panel = this.panel;
    if (panel !== null && !panel.root.isConnected) {
      if (panel.from === 'text' && this.assumption(panel.key) !== null) {
        // Opened from the yellow words, and a new revision took the words
        // out: it moves to its row in What Margo assumed, with what the
        // owner typed, what it said and the focus.
        this.panel = { ...panel, from: 'list' };
        this.draw();
        this.refocus(keepFocus ?? opener, focusKey, null);
        return;
      }
      // Its assumption is gone: the owner is told where the list is, and
      // the focus goes there if it was in the panel. What the panel said
      // goes with it; a write still out says how it went in that line.
      this.drafts.set(panel.key, panel.input.value);
      this.said.delete(panel.key);
      this.panel = null;
      const result = this.sending.has(panel.key) ? 'Sending…' : this.pending.has(`kept:${panel.key}`) ? 'Keeping…' : '';
      this.tookOut = { key: panel.key, says: panel.root.dataset['says'] ?? panel.key, result, words: '' };
      this.draw();
      this.refocus(keepFocus ?? opener, focusKey, '#plan-bp-count, .plan-bp__tookout');
      return;
    }
    this.refocus(keepFocus, focusKey, null);
    if (noteFocus !== null && noteFocus.isConnected && document.activeElement !== noteFocus) noteFocus.focus({ preventScroll: true });
    this.tell(this.shown);
    this.tellReading();
    this.bar.read();
  }

  /** Put the focus back after a draw: on the control in the panel it was
   * on (on what the panel says, if this draw replaced that control; on
   * `lost` if the panel went), or on the control with the same
   * `data-focus`. */
  private refocus(keepFocus: HTMLElement | null, focusKey: string | null, lost: string | null): void {
    if (keepFocus !== null) {
      const into = keepFocus.isConnected ? keepFocus
        : lost !== null ? this.mount.querySelector<HTMLElement>(lost)
        : this.panel?.root.querySelector<HTMLElement>('.plan-bp__says') ?? null;
      into?.focus({ preventScroll: true });
    } else if (focusKey !== null) {
      const twin = this.find(`[data-focus="${CSS.escape(focusKey)}"]`);
      // A requirement or a decision a link focused takes the focus only by
      // script, as it did (`showRequirement`, `showDecision`).
      if (twin !== null && (focusKey.startsWith('req:') || focusKey.startsWith('dec:'))) twin.tabIndex = -1;
      twin?.focus({ preventScroll: true });
    }
  }

  /** `node` is the part's: in the sections, or in the bar the page gave. */
  private within(node: Node): boolean {
    return this.mount.contains(node) || (this.barMount?.contains(node) ?? false);
  }

  /** The first element matching `selector` in the sections, else in the bar. */
  private find(selector: string): HTMLElement | null {
    return this.mount.querySelector<HTMLElement>(selector) ?? this.barMount?.querySelector<HTMLElement>(selector) ?? null;
  }

  private drawBar(): HTMLElement | null {
    const latest = this.latest();
    if (latest < 2) return null;
    const bar = el('div', 'plan-bp__bar');
    const label = el('label', 'plan-bp__pick');
    label.append(el('span', 'lbl', 'Version'));
    const select = el('select', 'pp-input plan-bp__select');
    select.id = 'plan-bp-revision';
    select.dataset['act'] = 'pick';
    select.dataset['focus'] = 'pick';
    for (let revision = latest; revision >= 1; revision -= 1) {
      const option = el('option', '', revision === latest ? `${revision} · latest` : String(revision));
      option.value = String(revision);
      option.selected = revision === this.displayed();
      select.append(option);
    }
    label.append(select);
    const compare = el('button', 'pp-btn pp-btn--secondary plan-bp__comparebtn', 'What changed?');
    compare.type = 'button';
    compare.dataset['act'] = this.comparing === null ? 'compare' : 'compare-close';
    compare.dataset['focus'] = 'compare';
    compare.setAttribute('aria-pressed', String(this.comparing !== null));
    compare.disabled = this.displayed() < 2;
    bar.append(label, compare);
    return bar;
  }

  private drawOlder(): HTMLElement {
    const box = el('div', 'plan-bp__older');
    box.setAttribute('role', 'note');
    const revision = this.revisionOf(this.displayed());
    const when = revision === null ? null : shortDate(revision.createdAt);
    box.append(el('span', '', `You're reading version ${this.displayed()} of ${this.latest()}${when === null ? '' : `, from ${when}`}. It can't be changed.`));
    const back = el('button', 'pp-btn pp-btn--secondary plan-bp__back', 'Back to the latest');
    back.type = 'button';
    back.dataset['act'] = 'latest';
    box.append(back);
    return box;
  }

  private drawDocument(doc: BlueprintDocument, view: BlueprintView): HTMLElement[] {
    const writable = this.writable();
    const notable = this.notable();
    const form = notable ? this.noteForm : null;
    // The notes still open (to send, or with Margo) are on the latest
    // version's words, in blue; an earlier version shows none.
    const openNotes = this.shown === null
      ? view.notes.filter((note) => (note.status === 'draft' || note.status === 'sent') && note.on.quote !== null)
      : [];
    const noteById = new Map(openNotes.map((note) => [note.id, note]));
    const decorateNote = (mark: HTMLElement, id: string, first: boolean): void => {
      const note = noteById.get(id);
      if (note === undefined) return;
      mark.classList.add(`plan-note__mark--${note.status}`);
      if (!first) return;
      // In her yellow words, which open her panel: one control, whose name
      // says both, never a button in a button.
      const yellow = mark.parentElement?.closest<HTMLElement>('mark[data-assume][role="button"]') ?? null;
      if (yellow !== null) {
        yellow.setAttribute('aria-label', `${yellow.textContent ?? ''}: what ${PLANNER_NAME} assumed, with your note on it`);
        yellow.setAttribute('aria-describedby', `${yellow.getAttribute('aria-describedby') ?? ''} ${noteDescribedId(id)}`.trim());
        return;
      }
      mark.setAttribute('role', 'button');
      mark.tabIndex = 0;
      mark.dataset['focus'] = `mark:${id}`;
      // Her yellow words inside split the note in pieces: this one, the
      // note's one control, is named for all its words, never for "The".
      const quote = note.on.quote ?? '';
      if ((mark.textContent ?? '').trim() !== quote.trim()) mark.setAttribute('aria-label', quote);
      mark.setAttribute('aria-describedby', noteDescribedId(id));
    };
    const markNotes = (root: HTMLElement, part: PlanNotePart, key: string): void => {
      root.dataset['notePart'] = part;
      root.dataset['noteKey'] = key;
      const words = openNotes
        .filter((note) => note.on.part === part && note.on.key === key)
        .map((note) => ({ id: note.id, quote: note.on.quote!, occurrence: note.on.occurrence ?? 1 }));
      markNoteWords(root, words, decorateNote);
    };
    const marks = this.marksShown(view.marks);
    const panel = this.panel;
    const open = panel === null ? null : this.assumption(panel.key);
    if (panel !== null && open !== null) this.fillPanel(panel, doc, open, marks);
    const says = new Map(doc.assumptions.map((assumption) => [assumption.key, assumption]));
    const decorate = (mark: HTMLElement, key: string, first: boolean): void => {
      const assumption = says.get(key);
      if (assumption === undefined) return;
      if (isKept(assumption, marks)) mark.classList.add('plan-bp__assume--kept');
      if (panel?.key === key) mark.classList.add('plan-bp__assume--open');
      if (!first) return;
      mark.setAttribute('role', 'button');
      mark.tabIndex = 0;
      mark.dataset['focus'] = `text:${key}`;
      mark.setAttribute('aria-expanded', String(panel?.key === key && panel.from === 'text'));
      // Its name is the words on screen; what she assumed describes it.
      mark.setAttribute('aria-describedby', describedId(key));
    };
    const blocks: HTMLElement[] = [];
    for (const key of blueprintBlocks(doc, view.questions)) {
      // The waves view draws it above How it works.
      if (key === 'build' && view.buildDrawn === true) continue;
      const block = el('section', 'plan-bp__block');
      block.dataset['block'] = key;
      const title = el('h3', 'plan-bp__title', BLUEPRINT_BLOCK_TITLES[key]);
      block.append(title);
      if (notable && key !== 'decisions') {
        // Its own Add a note, beside its title: for a keyboard, and for
        // anyone who would rather not select words.
        block.classList.add('plan-bp__block--notable');
        // A note begun here and left for another form waits to be finished.
        const waiting = this.draftIn(key) !== null && form?.block !== key;
        const add = el('button', 'pp-btn pp-btn--secondary plan-note-add', waiting ? 'Finish your note' : 'Add a note');
        add.type = 'button';
        add.dataset['act'] = 'addnote';
        add.dataset['key'] = key;
        add.dataset['focus'] = `addnote:${key}`;
        add.setAttribute('aria-label', `${waiting ? 'Finish your note' : 'Add a note'} on ${BLUEPRINT_BLOCK_TITLES[key]}`);
        add.setAttribute('aria-expanded', String(form?.block === key && form.item === null));
        block.append(add);
      }
      switch (key) {
        case 'requirements': block.append(this.drawRequirements(doc, decorate, markNotes, form)); break;
        case 'decisions': block.append(this.drawDecisions(view.questions)); break;
        case 'assumed': this.drawAssumed(block, doc, marks, writable); break;
        case 'parked': this.drawParked(block, doc, marks, writable); break;
        // The build plan (#693 phase 3) is web/src/ui/plan-build.ts's: what
        // holds it is said on the version that would be built from.
        case 'build': block.append(this.drawBuild(doc, view.questions, writable, markNotes, form)); break;
        default: {
          const body = renderMarkdown(doc.sections[key] ?? '', el('div', 'plan-doc__md plan-bp__md'));
          markQuotes(body, quotesOn(doc, key), decorate);
          markNotes(body, 'section', key);
          // What is there today: the plain opening for the owner, the
          // crew's points folded under it (owner 2026-12-19).
          if (key === 'today') {
            const crew = foldForCrew(body, this.crewOpen);
            crew?.addEventListener('toggle', () => { this.crewOpen = crew.open; });
          }
          block.append(body);
          const refs = doc.pictures?.[key as keyof NonNullable<typeof doc.pictures>];
          if (view.figure !== undefined && refs !== undefined && refs.length > 0) block.append(view.figure(`section:${key}`, refs, BLUEPRINT_BLOCK_TITLES[key]));
          if (panel?.from === 'text' && open?.on === key) block.append(panel.root);
        }
      }
      if (form !== null && form.block === key && form.item === null) block.append(form.form.root);
      blocks.push(block);
    }
    // What each yellow mark is: outside every block, so no quote is found
    // in it, and hidden, read only as the marks' description.
    const descriptions = el('div', 'plan-bp__descs');
    descriptions.hidden = true;
    for (const assumption of doc.assumptions) {
      const description = el('span', '', `${PLANNER_NAME} assumed: ${assumption.says}${isKept(assumption, marks) ? ', kept by you' : ''}`);
      description.id = describedId(assumption.key);
      descriptions.append(description);
    }
    for (const note of openNotes) {
      const description = el('span', '', `Your note, ${note.status === 'sent' ? `with ${PLANNER_NAME}` : 'to send'}: ${note.text}`);
      description.id = noteDescribedId(note.id);
      descriptions.append(description);
    }
    blocks.push(descriptions);
    return blocks;
  }

  private drawTookOut(took: TookOut): HTMLElement {
    const status = el('p', 'plan-bp__status plan-bp__tookout', `${PLANNER_NAME} took this out: ${took.says}`);
    status.setAttribute('role', 'status');
    status.tabIndex = -1;
    if (took.result !== '') status.append(el('span', 'plan-bp__tookresult', took.result));
    if (took.words !== '') {
      const words = el('span', 'plan-bp__tookwords', 'What you wrote: ');
      words.append(el('q', 'plan-bp__words', took.words));
      status.append(words);
    }
    return status;
  }

  /** The marks as the owner will see them once the writes in flight land. */
  private marksShown(marks: readonly PlanMarkJson[]): readonly Pick<PlanMarkJson, 'kind' | 'key' | 'text'>[] {
    let shown: Pick<PlanMarkJson, 'kind' | 'key' | 'text'>[] = [...marks];
    for (const [id, on] of this.pending) {
      const [kind, key] = [id.slice(0, id.indexOf(':')), id.slice(id.indexOf(':') + 1)];
      if (kind !== 'starred') continue;
      shown = shown.filter((mark) => !(mark.kind === 'starred' && mark.key === key));
      if (on) shown.push({ kind: 'starred', key, text: '' });
    }
    return shown;
  }

  /** The build plan (#693 phase 3, web/src/ui/plan-build.ts), whose order
   * and heists take notes like the rest: words in the order are the build
   * plan's, words in a heist that heist's. What holds it is said on the
   * version that would be built from. */
  private drawBuild(
    doc: BlueprintDocument,
    questions: BlueprintView['questions'],
    writable: boolean,
    markNotes: (root: HTMLElement, part: PlanNotePart, key: string) => void,
    form: OpenNote | null,
  ): HTMLElement {
    const root = drawBuildPlan(doc, questions, { holds: writable });
    const order = root.querySelector<HTMLElement>('.plan-build__order');
    const together = root.querySelector<HTMLElement>('.plan-build__note');
    if (order === null || together === null) throw new Error('drawBuildPlan drew no order: the build plan cannot take notes');
    markNotes(order, 'build', PLAN_NOTE_BUILD_KEY);
    if (form?.block === 'build' && form.item === BUILD_ORDER_ITEM) together.after(form.form.root);
    for (const heist of root.querySelectorAll<HTMLElement>('.plan-build__heist')) {
      const key = heist.dataset['key'];
      if (key === undefined) throw new Error('drawBuildPlan drew a heist without its key');
      markNotes(heist, 'heist', key);
      if (form?.block === 'build' && form.item === key) heist.append(form.form.root);
    }
    return root;
  }

  private drawRequirements(
    doc: BlueprintDocument,
    decorate: (mark: HTMLElement, key: string, first: boolean) => void,
    markNotes: (root: HTMLElement, part: PlanNotePart, key: string) => void,
    form: OpenNote | null,
  ): HTMLElement {
    const list = el('ul', 'plan-bp__reqs');
    const panel = this.panel;
    const open = panel === null ? null : this.assumption(panel.key);
    for (const requirement of doc.requirements) {
      const item = el('li', requirement.dropped ? 'plan-bp__req plan-bp__req--dropped' : 'plan-bp__req');
      item.dataset['id'] = requirement.id;
      // A link from Margo's words focuses it: a read that draws it again
      // puts the focus back on it.
      item.dataset['focus'] = `req:${requirement.id}`;
      // One line, read by the inline rules, as GC reads it to find a quote.
      const text = renderMarkdownInline(requirement.text, el('span', 'plan-bp__rtext'));
      markQuotes(text, quotesOn(doc, requirement.id), decorate);
      markNotes(text, 'requirement', requirement.id);
      item.append(el('span', 'plan-bp__rid', requirement.id), ' ', text);
      if (requirement.dropped) item.append(' ', el('span', 'pp-chip plan-bp__dropped', 'Dropped'));
      if (panel?.from === 'text' && open?.on === requirement.id) item.append(panel.root);
      if (form !== null && form.block === 'requirements' && form.item === requirement.id) item.append(form.form.root);
      list.append(item);
    }
    return list;
  }

  private drawDecisions(questions: readonly PlanViewQuestionJson[]): HTMLElement {
    const list = el('ul', 'plan-bp__decs');
    for (const question of [...questions].sort((a, b) => a.seq - b.seq)) {
      if (question.status !== 'answered' || question.answer === null) continue;
      const item = el('li', 'plan-bp__dec');
      item.dataset['key'] = question.key;
      item.dataset['focus'] = `dec:${question.key}`;
      const body = el('div', 'plan-bp__dec-body');
      body.append(el('b', 'plan-bp__dec-q', question.card.question), el('span', 'plan-bp__dec-a', describeAnswer(question.card, question.answer)));
      if (question.note !== null) body.append(el('span', 'plan-bp__dec-note', question.note));
      if (question.answeredBy === 'planner') body.append(el('span', 'plan-bp__dec-by', `${PLANNER_NAME} recorded it from what you said`));
      // A decision board is opened again where it was decided: in the deck.
      if (question.card.kind === 'options' && question.card.board !== undefined) {
        const board = el('button', 'plan-q__part-link plan-bp__dec-board', 'Open board');
        board.type = 'button';
        board.dataset['act'] = 'board';
        board.dataset['key'] = question.key;
        board.dataset['focus'] = `board:${question.key}`;
        board.setAttribute('aria-label', `Open the board: ${question.card.question}`);
        body.append(board);
      }
      const tick = el('span', 'plan-bp__tick', '✓');
      tick.setAttribute('aria-hidden', 'true');
      item.append(tick, body);
      list.append(item);
    }
    return list;
  }

  private drawAssumed(block: HTMLElement, doc: BlueprintDocument, marks: readonly Pick<PlanMarkJson, 'kind' | 'key' | 'text'>[], writable: boolean): void {
    const count = el('p', 'plan-bp__count', assumptionCountText(assumptionCounts(doc, marks)));
    count.id = 'plan-bp-count';
    // Where the focus goes when a new version takes out the open one.
    count.tabIndex = -1;
    block.querySelector('.plan-bp__title')?.after(count);
    if (this.tookOut !== null) count.after(this.drawTookOut(this.tookOut));
    const list = el('ul', 'plan-bp__assumed');
    const panel = this.panel;
    for (const assumption of doc.assumptions) {
      const kept = isKept(assumption, marks);
      const item = el('li', kept ? 'plan-bp__arow plan-bp__arow--kept' : 'plan-bp__arow');
      item.dataset['key'] = assumption.key;
      const row = el('button', 'plan-bp__abtn');
      row.type = 'button';
      row.dataset['act'] = 'assume';
      row.dataset['key'] = assumption.key;
      row.dataset['focus'] = `list:${assumption.key}`;
      row.setAttribute('aria-expanded', String(panel?.key === assumption.key && panel.from === 'list'));
      row.append(el('span', 'plan-bp__asays', assumption.says));
      if (kept) row.append(el('span', 'pp-chip pp-chip--done plan-bp__akept', '✓ Kept by you'));
      else if (writable) row.append(el('span', 'plan-bp__ahint', 'Keep or change'));
      item.append(row);
      if (panel?.from === 'list' && panel.key === assumption.key) item.append(panel.root);
      list.append(item);
    }
    block.append(list, el('p', 'plan-bp__legend', writable
      ? `Yellow is what ${PLANNER_NAME} assumed. Tap one to keep it or change it.`
      : `Yellow is what ${PLANNER_NAME} assumed.`));
  }

  private drawParked(block: HTMLElement, doc: BlueprintDocument, marks: readonly Pick<PlanMarkJson, 'kind' | 'key' | 'text'>[], writable: boolean): void {
    const list = el('ul', 'plan-bp__ideas');
    for (const idea of doc.ideas) {
      const starred = isStarred(idea, marks);
      const item = el('li', 'plan-bp__idea-item');
      const chip = el('button', starred ? 'plan-bp__idea plan-bp__idea--starred' : 'plan-bp__idea');
      chip.type = 'button';
      chip.dataset['act'] = 'star';
      chip.dataset['key'] = idea.key;
      chip.dataset['focus'] = `star:${idea.key}`;
      chip.setAttribute('aria-pressed', String(starred));
      chip.disabled = !writable;
      if (this.pending.has(`starred:${idea.key}`)) chip.setAttribute('aria-busy', 'true');
      const star = el('span', 'plan-bp__star', starred ? '★' : '☆');
      star.setAttribute('aria-hidden', 'true');
      chip.append(star, el('span', 'plan-bp__idea-text', idea.text));
      chip.setAttribute('aria-label', `Star: ${idea.text}`);
      chip.title = starred ? 'Starred: it stays in the plan. Tap to take the star off.' : 'Star it to keep it in the plan.';
      item.append(chip);
      list.append(item);
    }
    block.append(list);
    if (writable) block.append(el('p', 'plan-bp__legend', `Star the ideas you want to keep in the plan. Starring doesn't message ${PLANNER_NAME}.`));
    if (this.ideaStatus !== '') {
      const status = el('p', 'plan-bp__status', this.ideaStatus);
      status.setAttribute('role', 'status');
      block.append(status);
    }
  }

  private drawCompare(): HTMLElement {
    const view = this.view!;
    const shown = this.comparedTo ?? this.displayed();
    const against = this.comparing!;
    const box = el('section', 'plan-bp__compare');
    box.setAttribute('aria-label', 'Compare versions');
    // Paged by the room's chapters (owner ruling 2026-12-19: What changed?
    // applies to every tab): each change names its block (`data-block`), and
    // the chapter on screen shows its own. Two versions compared as one text,
    // or that cannot be compared, are shown whole.
    box.dataset['paged'] = 'true';
    box.dataset['before'] = String(against);
    box.dataset['after'] = String(shown);
    const head = el('div', 'plan-bp__chead');
    const label = el('label', 'plan-bp__against');
    label.append('Changes from ');
    const select = el('select', 'pp-input plan-bp__select');
    select.id = 'plan-bp-against';
    select.setAttribute('aria-label', 'Changes from');
    select.dataset['act'] = 'against';
    select.dataset['focus'] = 'against';
    for (let revision = shown - 1; revision >= 1; revision -= 1) {
      const option = el('option', '', `version ${revision}`);
      option.value = String(revision);
      option.selected = revision === against;
      select.append(option);
    }
    label.append(select, ' to ', el('b', '', `version ${shown}`));
    const done = el('button', 'pp-btn pp-btn--secondary plan-bp__cdone', 'Done');
    done.type = 'button';
    done.dataset['act'] = 'compare-close';
    head.append(label, done);
    box.append(head);
    if (this.latest() > this.comparedAt) box.append(el('p', 'plan-bp__hint plan-bp__since', `${PLANNER_NAME} has written version ${this.latest()} since.`));
    const older = this.revisionOf(against);
    const newer = this.revisionOf(shown);
    if (older === null || newer === null) {
      box.append(el('p', 'plan-bp__reading', 'Opening the versions…'));
      return box;
    }
    let comparison: BlueprintComparison;
    try {
      comparison = compareBlueprints(older, newer, view.questions);
    } catch (error) {
      box.dataset['paged'] = 'false';
      box.append(el('p', 'plan-bp__status', `These two cannot be compared: ${failure(error)}`));
      return box;
    }
    // Between two documents every change is a block's; as text, a heading's.
    const paged = comparison.requirements !== null;
    box.dataset['paged'] = String(paged);
    const summary = el('p', 'plan-bp__csum', comparisonSummary(comparison, view.pictures ?? []));
    summary.setAttribute('role', 'status');
    box.append(summary);
    // The diagram shows one version: it is set aside, so it never stands over
    // another's words. Said only when Done brings a drawing back.
    const back = this.revisionOf(this.displayed());
    if (view.flowDrawn === true && back !== null && back.format === 2 && back.document.flow !== null) {
      box.append(el('p', 'plan-bp__hint plan-bp__aside', 'The drawing of How it works is set aside while you compare: it is compared here as words. Done brings it back.'));
    }
    if (older.format === 1 || newer.format === 1) {
      box.append(el('p', 'plan-bp__hint', `Version ${older.format === 1 ? older.revision : newer.revision} was written before the Blueprint had numbered requirements, so the two are compared as text.`));
    }
    if (comparison.requirements !== null && comparison.requirements.length > 0) {
      const part = el('div', 'plan-bp__cpart');
      part.dataset['block'] = 'requirements';
      part.append(el('h3', 'plan-bp__title', BLUEPRINT_BLOCK_TITLES.requirements));
      const list = el('ul', 'plan-bp__creqs');
      for (const change of comparison.requirements) {
        const item = el('li', `plan-bp__creq plan-bp__creq--${change.change}`);
        item.dataset['id'] = change.id;
        const rewritten = change.change === 'changed' && change.size === 'rewritten';
        item.append(el('span', 'plan-bp__rid', change.id), ' ', el('span', `pp-chip ${REQUIREMENT_CHANGE_CHIP[change.change]} plan-bp__cchip`, rewritten ? 'Rewritten' : REQUIREMENT_CHANGE_WORD[change.change]), ' ');
        if (change.change === 'added') item.append(el('p', 'plan-bp__diff', change.after));
        else if (change.size === 'rewritten') item.append(beforeAfter(change.diff.segments));
        else item.append(diffText(change.diff.segments));
        list.append(item);
      }
      part.append(list);
      box.append(part);
    }
    const same: string[] = [];
    for (const section of comparison.sections) {
      const title = section.title === '' ? 'Opening' : section.title;
      if (section.change === 'same') {
        same.push(title);
        continue;
      }
      const part = el('div', `plan-bp__cpart plan-bp__cpart--${section.change}`);
      part.dataset['section'] = title;
      if (paged) part.dataset['block'] = section.key;
      const heading = el('h3', 'plan-bp__title', title);
      heading.append(' ', el('span', `pp-chip plan-bp__cchip${section.size === 'rewritten' ? ' plan-bp__cchip--rewritten' : ''}`, sectionChip(section)));
      part.append(heading);
      part.append(section.size === 'rewritten' ? beforeAfter(section.diff.segments) : diffText(section.diff.segments));
      box.append(part);
    }
    // A picture redrawn, put in or taken out: said in its section's chapter
    // too, where its words may be the same.
    for (const change of comparison.pictures) {
      const line = el('p', 'plan-bp__cpic', pictureChangeWords(change, view.pictures ?? []));
      line.dataset['block'] = change.section;
      box.append(line);
    }
    if (same.length > 0) box.append(el('p', 'plan-bp__same', `The same in both: ${same.join(', ')}.`));
    return box;
  }
}

/** The Blueprint page: the sections part for `BLUEPRINT_PARTS`. */
export const blueprintSections: BlueprintPart = (mount, slots) => new SectionsPart(mount, slots);

/**
 * The Blueprint on the Plan room page (#693 phase 2, docs/PLAN-ROOM.md "The
 * Blueprint"): one host in the Blueprint pane, with two mounts.
 *
 * - **How it works** (`#plan-flow`): the flow diagram, the Blueprint's first
 *   section. Drawn by a `flow` part when the shown revision is a document
 *   with a flow; empty and hidden otherwise, and until a part is given.
 * - **The sections** (`#plan-sections`): what it is, who it is for, the
 *   requirements, the decisions, the assumptions and the parked ideas.
 *   Drawn by a `sections` part when one is given; until then, the revision
 *   as Markdown: phase 1's text as it was written, a document through
 *   `blueprintMarkdown` (with the plan's name as its heading, the owner's
 *   marks, and without the flow, which is the other mount's).
 *
 * A part draws into its own mount and owns nothing else. It is made once
 * for each plan shown and keeps its elements: `update` shows each read of
 * the plan, `dispose` lets it go when the owner moves to another plan or
 * leaves, and the host empties the mount after. What a part can do for the
 * owner goes through `actions`, which the page wires to the plan routes and
 * follows with a read of the plan.
 */

import { revisionMarkdown } from '../../../src/plans/blueprint-doc.js';
import { renderMarkdown } from '../lib/markdown.js';
import type {
  PlanBlueprintJson,
  PlanBlueprintRevisionJson,
  PlanMarkJson,
  PlanMessageAboutJson,
  PlanRecordJson,
  PlanViewQuestionJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el } from './dom.js';

/** What a part can do for the owner. Each write resolves once the write is
 * in and the plan was read again, and rejects with the route's refusal (a
 * `PlanClientError`, e.g. `blueprint_changed`) after reading it again. */
export interface BlueprintActions {
  /** Keep an assumption as it reads in `revision`; no turn. */
  keep(key: string, revision: number): Promise<void>;
  /** Star a parked idea, or take the star off; no turn. */
  star(key: string, starred: boolean): Promise<void>;
  /** Write to the planner about a step or an assumption; her turn follows.
   * The plan is read again after it, sent or refused. */
  say(text: string, about: PlanMessageAboutJson): Promise<void>;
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
}

/** What a part draws from: the shown plan and its current revision. */
export interface BlueprintView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson;
  /** Every card, in asking order: the answered ones are the decisions, a
   * dashed step's card says whether it is answered yet, and a step whose
   * `decidedBy` card reads `changedSinceBlueprint` says "You changed this
   * since; Margo redraws it when you next write". On an archived plan
   * (`plan.status`), where no one writes again, it says only "You changed
   * this since": the flag stays true. */
  readonly questions: readonly PlanViewQuestionJson[];
  readonly marks: readonly PlanMarkJson[];
  readonly actions: BlueprintActions;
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
  /** The plan is left (another plan, or the page): let go of anything held
   * outside the mount. The host empties the mount after. */
  dispose(): void;
}

/** Makes a part in its mount, once per plan shown. */
export type BlueprintPart = (mount: HTMLElement) => BlueprintPartHandle;

export interface PlanBlueprintParts {
  /** Draws "How it works" (the flow diagram), while the revision has a flow. */
  readonly flow?: BlueprintPart;
  /** Draws the sections in place of the Markdown. */
  readonly sections?: BlueprintPart;
}

export interface PlanBlueprintHost {
  readonly flowMount: HTMLElement;
  readonly sectionsMount: HTMLElement;
  /** Show this revision, or the empty Blueprint when there is none yet. A
   * plan other than the one shown before lets go of the parts first. */
  render(view: Omit<BlueprintView, 'blueprint'> & { readonly blueprint: PlanBlueprintJson | null }): void;
  /** The empty Blueprint, while no plan is read yet; the parts are let go. */
  showEmpty(): void;
  /** Whether `render` draws this revision's flow diagram: it has a flow,
   * and a part draws one. */
  drawsFlow(blueprint: PlanBlueprintJson | null): boolean;
  /** Put the flow diagram in full view (its large view). False when no
   * diagram is drawn, or its part has no full view. */
  showFlow(): boolean;
}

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
export function mountPlanBlueprint(root: HTMLElement, parts: PlanBlueprintParts = {}): PlanBlueprintHost {
  const flowMount = el('section', 'plan-doc__flow');
  flowMount.id = 'plan-flow';
  flowMount.setAttribute('aria-label', 'How it works');
  flowMount.hidden = true;
  const sectionsMount = el('div', 'plan-doc__sections');
  sectionsMount.id = 'plan-sections';
  root.replaceChildren(flowMount, sectionsMount);

  // The parts made for the plan shown, and which plan that is.
  let shownPlan: string | null = null;
  let flowPart: BlueprintPartHandle | null = null;
  let sectionsPart: BlueprintPartHandle | null = null;

  const dropFlow = (): void => {
    flowPart?.dispose();
    flowPart = null;
    flowMount.replaceChildren();
    flowMount.hidden = true;
  };
  const dropSections = (): void => {
    sectionsPart?.dispose();
    sectionsPart = null;
    sectionsMount.replaceChildren();
  };
  const showEmpty = (): void => {
    dropFlow();
    dropSections();
    shownPlan = null;
    sectionsMount.replaceChildren(el('p', 'plan-doc__empty', BLUEPRINT_EMPTY_TEXT));
  };
  showEmpty();
  const drawsFlow = (blueprint: PlanBlueprintJson | null): boolean =>
    parts.flow !== undefined && blueprint?.format === 2 && blueprint.document.flow !== null;

  return {
    flowMount,
    sectionsMount,
    showEmpty,
    drawsFlow,
    showFlow(): boolean {
      if (flowPart?.show === undefined) return false;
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
        dropSections();
        shownPlan = input.plan.id;
      }
      const view: BlueprintView = { ...input, blueprint };
      if (!drawsFlow(blueprint)) dropFlow();
      else {
        flowMount.hidden = false;
        flowPart ??= parts.flow!(flowMount);
        flowPart.update(view);
      }
      sectionsPart ??= (parts.sections ?? markdownSections)(sectionsMount);
      sectionsPart.update(view);
    },
  };
}

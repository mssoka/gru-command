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
 * A part draws into its own mount and owns nothing else; the host empties
 * the mount before each call. What a part can do for the owner goes
 * through `actions`, which the page wires to the plan routes and follows
 * with a read of the plan.
 */

import { revisionMarkdown } from '../../../src/plans/blueprint-doc.js';
import { renderMarkdown } from '../lib/markdown.js';
import type {
  PlanBlueprintJson,
  PlanMarkJson,
  PlanMessageAboutJson,
  PlanQuestionJson,
  PlanRecordJson,
} from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el } from './dom.js';

/** What a part can do for the owner. Each resolves once the write is in
 * and the plan was read again, and rejects with the route's refusal (a
 * `PlanClientError`, e.g. `blueprint_changed`) after reading it again. */
export interface BlueprintActions {
  /** Keep an assumption as it reads in `revision`; no turn. */
  keep(key: string, revision: number): Promise<void>;
  /** Star a parked idea, or take the star off; no turn. */
  star(key: string, starred: boolean): Promise<void>;
  /** Write to the planner about a step or an assumption; her turn follows. */
  say(text: string, about: PlanMessageAboutJson): Promise<void>;
}

/** What a part draws from: the shown plan and its current revision. */
export interface BlueprintView {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson;
  /** Every card, in asking order: the answered ones are the decisions, and
   * a dashed step's card says whether it is answered yet. */
  readonly questions: readonly PlanQuestionJson[];
  readonly marks: readonly PlanMarkJson[];
  readonly actions: BlueprintActions;
}

export type BlueprintPart = (mount: HTMLElement, view: BlueprintView) => void;

export interface PlanBlueprintParts {
  /** Draws "How it works" (the flow diagram). */
  readonly flow?: BlueprintPart;
  /** Draws the sections in place of the Markdown. */
  readonly sections?: BlueprintPart;
}

export interface PlanBlueprintHost {
  readonly flowMount: HTMLElement;
  readonly sectionsMount: HTMLElement;
  /** Show this revision, or the empty Blueprint when there is none yet. */
  render(view: Omit<BlueprintView, 'blueprint'> & { readonly blueprint: PlanBlueprintJson | null }): void;
  /** The empty Blueprint, while no plan is read yet. */
  showEmpty(): void;
}

export const BLUEPRINT_EMPTY_TEXT = `No Blueprint yet. ${PLANNER_NAME} writes it from your conversation: why and who, what done looks like, the requirements, and how it is built.`;

/** Put the host in `root` (the Blueprint pane's body), replacing what is there. */
export function mountPlanBlueprint(root: HTMLElement, parts: PlanBlueprintParts = {}): PlanBlueprintHost {
  const flowMount = el('section', 'plan-doc__flow');
  flowMount.id = 'plan-flow';
  flowMount.setAttribute('aria-label', 'How it works');
  flowMount.hidden = true;
  const sectionsMount = el('div', 'plan-doc__sections');
  sectionsMount.id = 'plan-sections';
  root.replaceChildren(flowMount, sectionsMount);

  const showEmpty = (): void => {
    flowMount.replaceChildren();
    flowMount.hidden = true;
    sectionsMount.replaceChildren(el('p', 'plan-doc__empty', BLUEPRINT_EMPTY_TEXT));
  };
  showEmpty();

  return {
    flowMount,
    sectionsMount,
    showEmpty,
    render(input): void {
      const blueprint = input.blueprint;
      if (blueprint === null) {
        showEmpty();
        return;
      }
      flowMount.replaceChildren();
      sectionsMount.replaceChildren();
      const view: BlueprintView = { ...input, blueprint };
      const flow = parts.flow;
      const drawsFlow = flow !== undefined && blueprint.format === 2 && blueprint.document.flow !== null;
      flowMount.hidden = !drawsFlow;
      if (drawsFlow) flow(flowMount, view);
      if (parts.sections !== undefined) {
        parts.sections(sectionsMount, view);
        return;
      }
      const markdown = revisionMarkdown(blueprint, input.questions, { title: input.plan.name, flow: false, marks: input.marks });
      sectionsMount.append(renderMarkdown(markdown, el('div', 'plan-doc__md')));
    },
  };
}

/**
 * "Where this stands" (#693 phase 2, docs/PLAN-ROOM.md): the Plan room's
 * strip of the three moments the owner is in the room — Shape, Decide,
 * Build plan — each with a dot (passed green, in motion yellow, ahead
 * empty) and a chip saying what it holds. It draws the same table as the
 * PLANS band (`planStepTable`, web/src/lib/plan-stage.ts), from the same
 * facts, so the two read alike at every stage.
 */

import type { BuildSummary } from '../../../src/plans/build-status-types.js';
import type { PlanViewJson } from '../lib/plan-client.js';
import { planStepTable, type PlanStepView } from '../lib/plan-stage.js';
import { el } from './dom.js';

/** The strip's steps for a plan as its page reads it: the cards that wait
 * (parked ones too), the current Blueprint's shape (a phase-1 Markdown one
 * has none) and its revision, as the plan list gives the band. */
export function planStageRows(view: PlanViewJson, build: BuildSummary | null = null): readonly PlanStepView[] {
  return planStepTable({
    shape: view.blueprint?.format === 2 ? view.blueprint.document.shape : null,
    openQuestions: view.questions.filter((question) => question.status === 'open').length,
    blueprintRevision: view.plan.blueprintRevision,
    planning: view.plan.status === 'planning',
    build,
  });
}

export interface PlanStageStrip {
  readonly root: HTMLElement;
  /** `build`: the build in a few numbers, as the cards below read it; null
   * while there is no build plan or GC's build view is not read. */
  update(view: PlanViewJson, build?: BuildSummary | null): void;
}

export function mountPlanStageStrip(): PlanStageStrip {
  const root = el('div', 'plan-stage');
  root.id = 'plan-stage';
  root.setAttribute('role', 'group');
  root.setAttribute('aria-labelledby', 'plan-stage-head');
  const head = el('span', 'lbl plan-stage__head', 'Where this stands');
  head.id = 'plan-stage-head';
  const steps = el('ol', 'plan-stage__steps');
  root.append(head, steps);
  return {
    root,
    update(view, build = null) {
      steps.replaceChildren(
        ...planStageRows(view, build).map((row) => {
          const item = el('li', 'plan-stage__step');
          item.dataset['step'] = row.id;
          item.dataset['state'] = row.state;
          if (row.state === 'now') item.setAttribute('aria-current', 'step');
          const dot = el('span', 'plan-stage__dot');
          dot.setAttribute('aria-hidden', 'true');
          const chip = el('span', 'pp-chip plan-stage__chip', row.word);
          chip.dataset['tone'] = row.tone;
          item.append(dot, el('span', 'plan-stage__name', row.label), chip);
          return item;
        }),
      );
    },
  };
}

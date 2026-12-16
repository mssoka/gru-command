/**
 * "Where this stands" (#693 phase 2, docs/PLAN-ROOM.md): the Plan room's
 * strip of the three moments the owner is in the room — Shape, Decide,
 * Build plan — each with a dot (passed green, now yellow, ahead empty) and
 * a chip saying what it holds. The stage is the one the PLANS band shows
 * (web/src/lib/plan-stage.ts); the chips add what only the plan's own page
 * knows: how many cards were answered, and whether the Blueprint is drawn.
 */

import type { PlanViewJson } from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { planStage, planStageSteps, type PlanStage, type PlanStepState } from '../lib/plan-stage.js';
import { el } from './dom.js';

/** The chip's colour: green passed, yellow in motion, coral a question for
 * the owner, quiet listed with no alarm, dashed nothing yet. */
export type PlanStageTone = 'done' | 'work' | 'alert' | 'quiet' | 'dash';

export interface PlanStageChip {
  readonly text: string;
  readonly tone: PlanStageTone;
}

export interface PlanStageRow {
  readonly id: PlanStage;
  readonly label: string;
  readonly state: PlanStepState;
  /** Null when there is nothing true to say (Shape passed with no
   * Blueprint drawn). */
  readonly chip: PlanStageChip | null;
  /** A longer line for the chip's title. */
  readonly title: string;
}

/** The strip's rows for a plan as its page reads it. */
export function planStageRows(view: PlanViewJson): readonly PlanStageRow[] {
  const shape = view.blueprint?.format === 2 ? view.blueprint.document.shape : null;
  const waiting = view.questions.filter((question) => question.status === 'open').length;
  const answered = view.questions.filter((question) => question.status === 'answered').length;
  const planning = view.plan.status === 'planning';
  const stage = planStage({ shape, openQuestions: waiting });
  return planStageSteps(stage).map((step): PlanStageRow => {
    if (step.id === 'shape') {
      if (step.state === 'now') {
        return { ...step, chip: { text: 'drafting', tone: 'work' }, title: `${PLANNER_NAME} drafts the Blueprint as you talk.` };
      }
      if (stage === 'build') return { ...step, chip: { text: 'agreed', tone: 'done' }, title: 'The Blueprint is agreed.' };
      return view.blueprint === null
        ? { ...step, chip: null, title: 'No Blueprint is drawn yet.' }
        : { ...step, chip: { text: 'drafted', tone: 'done' }, title: `${PLANNER_NAME} carries on drafting with her picks while the cards wait.` };
    }
    if (step.id === 'decide') {
      if (step.state === 'now') {
        return planning
          ? { ...step, chip: { text: `${waiting} for you`, tone: 'alert' }, title: `${waiting} ${waiting === 1 ? 'card waits' : 'cards wait'} for your answer.` }
          : { ...step, chip: { text: `${waiting} left open`, tone: 'quiet' }, title: 'This plan is archived: its open cards take no answer.' };
      }
      if (answered === 0) {
        return { ...step, chip: { text: step.state === 'done' ? 'nothing to decide' : 'nothing yet', tone: 'dash' }, title: 'No card has been asked.' };
      }
      const chip: PlanStageChip = { text: `${answered} answered`, tone: step.state === 'done' ? 'done' : 'dash' };
      return { ...step, chip, title: `${answered} ${answered === 1 ? 'card is' : 'cards are'} answered and none waits.` };
    }
    return { ...step, chip: { text: 'not yet', tone: 'dash' }, title: 'Turning the agreed Blueprint into heists is not built yet.' };
  });
}

export interface PlanStageStrip {
  readonly root: HTMLElement;
  update(view: PlanViewJson): void;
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
    update(view) {
      steps.replaceChildren(
        ...planStageRows(view).map((row) => {
          const item = el('li', 'plan-stage__step');
          item.dataset['step'] = row.id;
          item.dataset['state'] = row.state;
          if (row.state === 'now') item.setAttribute('aria-current', 'step');
          const dot = el('span', 'plan-stage__dot');
          dot.setAttribute('aria-hidden', 'true');
          item.append(dot, el('span', 'plan-stage__name', row.label));
          if (row.chip !== null) {
            const chip = el('span', 'pp-chip plan-stage__chip', row.chip.text);
            chip.dataset['tone'] = row.chip.tone;
            chip.title = row.title;
            item.append(chip);
          }
          return item;
        }),
      );
    },
  };
}

/**
 * The build plan on the Blueprint page (#693 phase 3, docs/PLAN-ROOM.md "The
 * build plan"): the last block of the sections part, drawn from the version
 * on screen. A module of its own, so the flow diagram's part and this one
 * never touch the same code.
 *
 * It shows, in plain words:
 * - **The order**, one line per wave (`buildOrderLines`): what runs first,
 *   what runs at the same time, and what waits for what, with why.
 * - **What holds it**, on the latest version of a plan still being planned:
 *   each question that waits for the owner, or answer they changed since,
 *   that holds a heist (`buildHolds`), which heists, and why.
 * - **Each heist**: its name, the requirements it builds, what it delivers
 *   and how anyone can tell it works.
 *
 * Nothing in it is a control: the approval comes with the waves view.
 */

import '../styles/plan-build.css';
import { BUILD_PLAN_TITLE, type BlueprintDocument, type BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { BUILD_TOGETHER_NOTE, buildHolds, buildOrderLines, BuildPlanError, joinNames, type BuildHold } from '../../../src/plans/build-plan.js';
import { renderMarkdown } from '../lib/markdown.js';
import type { PlanViewQuestionJson } from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el } from './dom.js';

export interface BuildPlanOptions {
  /** Say what holds the plan: the latest version of a plan still being
   * planned. An earlier version, Compare and an archived plan say nothing:
   * none of them is built from. */
  readonly holds: boolean;
}

/** The heading over what holds the build plan. */
export const BUILD_HOLDS_HEAD = 'Waiting on you before it can be built';

/** `“A”`, `“A” and “B”`: step titles inside a sentence. */
function quoted(titles: readonly string[]): string {
  return joinNames(titles.map((title) => `“${title}”`));
}

/** One hold in words: the question, why it holds, and what. */
export function holdWords(hold: BuildHold, question: string, titles: ReadonlyMap<string, string>): { readonly lead: string; readonly why: string } {
  const steps = hold.steps.map((step) => step.title);
  const held = hold.wholePlan ? 'every heist' : joinNames(hold.heists.map((key) => titles.get(key) ?? key));
  if (hold.reason === 'waiting') {
    const why = steps.length === 0
      ? `No step of How it works says what it decides, so it holds ${held}.`
      : `${PLANNER_NAME} isn't sure yet how ${quoted(steps)} ${steps.length === 1 ? 'works' : 'work'}, so it holds ${held}.`;
    return { lead: `“${question}” waits for your answer.`, why };
  }
  const them = steps.length === 1 ? 'it' : 'them';
  const why = steps.length === 0
    ? `No step of How it works says what it changes, so it holds ${held} until ${PLANNER_NAME} writes the Blueprint again.`
    : hold.reason === 'answered'
      ? `${quoted(steps)} ${steps.length === 1 ? 'was' : 'were'} drawn before your answer, so it holds ${held} until ${PLANNER_NAME} redraws ${them}.`
      : `${quoted(steps)} ${steps.length === 1 ? 'was' : 'were'} drawn from your old answer, so it holds ${held} until ${PLANNER_NAME} redraws ${them}.`;
  const lead = hold.reason === 'answered'
    ? `You answered “${question}” after this version was written.`
    : `You changed your answer to “${question}” since this version.`;
  return { lead, why };
}

function drawOrder(build: BuildPlan): HTMLElement {
  const list = el('ol', 'plan-build__order');
  for (const line of buildOrderLines(build)) {
    const item = el('li', 'plan-build__line');
    item.dataset['lead'] = line.lead;
    if (line.said === '') {
      item.append(el('b', 'plan-build__lead', `${line.lead}, at the same time:`));
      const items = el('ul', 'plan-build__items');
      for (const entry of line.items) {
        const one = el('li', 'plan-build__item', entry.text);
        one.dataset['key'] = entry.key;
        items.append(one);
      }
      item.append(items);
    } else {
      item.append(el('b', 'plan-build__lead', `${line.lead}:`), ` ${line.said}`);
    }
    list.append(item);
  }
  return list;
}

function drawHolds(holds: readonly BuildHold[], questions: readonly PlanViewQuestionJson[], titles: ReadonlyMap<string, string>): HTMLElement {
  const box = el('div', 'plan-build__holds');
  box.setAttribute('role', 'group');
  const head = el('p', 'plan-build__holds-head', BUILD_HOLDS_HEAD);
  box.setAttribute('aria-label', BUILD_HOLDS_HEAD);
  const list = el('ul', 'plan-build__hold-list');
  for (const hold of holds) {
    const question = questions.find((entry) => entry.key === hold.key)?.card.question ?? hold.key;
    const words = holdWords(hold, question, titles);
    const item = el('li', 'plan-build__hold');
    item.dataset['key'] = hold.key;
    item.dataset['reason'] = hold.reason;
    item.append(el('b', 'plan-build__hold-lead', words.lead), ' ', el('span', 'plan-build__hold-why', words.why));
    list.append(item);
  }
  box.append(head, list);
  return box;
}

function drawHeists(build: BuildPlan, held: ReadonlySet<string>): HTMLElement {
  const list = el('ul', 'plan-build__heists');
  for (const heist of build.heists) {
    const item = el('li', 'plan-build__heist');
    item.dataset['key'] = heist.key;
    const head = el('div', 'plan-build__heist-head');
    head.append(el('b', 'plan-build__heist-title', heist.title));
    const covers = el('span', 'plan-build__covers', `Builds ${heist.covers.join(', ')}`);
    head.append(covers);
    if (held.has(heist.key)) head.append(el('span', 'pp-chip plan-build__waits', 'Waits on you'));
    const goal = renderMarkdown(heist.goal, el('div', 'plan-doc__md plan-build__goal'));
    const done = el('div', 'plan-build__done');
    done.append(el('span', 'plan-build__done-label', 'Done when:'), renderMarkdown(heist.verify, el('div', 'plan-doc__md plan-build__verify')));
    item.append(head, goal, done);
    list.append(item);
  }
  return list;
}

/** The build plan block's body for a document with a build plan. */
export function drawBuildPlan(doc: BlueprintDocument, questions: readonly PlanViewQuestionJson[], options: BuildPlanOptions): HTMLElement {
  const build = doc.build;
  if (build === null) throw new BuildPlanError(`drawBuildPlan was given a document with no ${BUILD_PLAN_TITLE.toLowerCase()}`);
  const root = el('div', 'plan-build');
  if (doc.shape === 'drafting') root.append(el('p', 'plan-build__state', `A draft: ${PLANNER_NAME} can still change it until you agree the Blueprint.`));
  const holds = options.holds ? buildHolds(doc, questions) : [];
  const titles = new Map(build.heists.map((heist) => [heist.key, heist.title]));
  if (holds.length > 0) root.append(drawHolds(holds, questions, titles));
  root.append(drawOrder(build), el('p', 'plan-build__note', BUILD_TOGETHER_NOTE));
  root.append(drawHeists(build, new Set(holds.flatMap((hold) => hold.heists))));
  return root;
}

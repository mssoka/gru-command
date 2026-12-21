/**
 * The standing band (owner 2026-12-20, docs/PLAN-ROOM.md "The standing
 * band"): at the top of the Blueprint, once the owner approved a build plan,
 * where the plan stands in one place. Plan approved or Partly approved
 * (green), Being built (yellow, in motion) or Built (green), one plain
 * sentence from the facts, and the ways on: Read the Blueprint / Fold the
 * Blueprint, Change the plan, and Go to Approve while more waits. Archive
 * stays the header's one button (lead 2026-12-20).
 *
 * The page decides what it says (web/src/lib/plan-standing.ts); this draws
 * it, in place, so a button that had the focus keeps it through a read. A
 * change of standing is said once, politely; folding is said by the
 * toggle's `aria-expanded`.
 */

import type { StandingWords } from '../lib/plan-standing.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import { el } from './dom.js';

export interface StandingBandActions {
  /** Read the Blueprint, or fold it away again. */
  readonly toggle: () => void;
  /** The focus into Margo's composer. */
  readonly changePlan: () => void;
  /** The way to Approve, while more of the Blueprint waits for it; and to
   * Agree the Blueprint, in the same box, while a draft waits for that (#808). */
  readonly goApprove: () => void;
}

export interface StandingBandState {
  readonly words: StandingWords;
  /** The walk is folded away. */
  readonly folded: boolean;
  /** Names the standing: a change of it is said once. */
  readonly said: string;
}

/** What "Change the plan" does, in the owner's words. */
export const CHANGE_THE_PLAN_WORDS = `Tell ${PLANNER_NAME} what to change. A change comes back as a new version for you to approve.`;

export class PlanStandingBand {
  readonly root: HTMLElement;
  readonly toggleButton: HTMLButtonElement;
  private readonly mark: HTMLElement;
  private readonly head: HTMLElement;
  private readonly title: HTMLElement;
  private readonly version: HTMLElement;
  private readonly stopped: HTMLElement;
  private readonly sentence: HTMLElement;
  private readonly doneWords: HTMLElement;
  private readonly approveLine: HTMLElement;
  private readonly approveWords: HTMLElement;
  private readonly changingLine: HTMLElement;
  private readonly changingWords: HTMLElement;
  private readonly agreeButton: HTMLButtonElement;
  private readonly toggleWords: HTMLElement;
  private readonly voice: HTMLElement;
  /** The plan the band was last drawn for, and its standing then ('open'
   * with no band): a change of it, for the same plan, is said. */
  private drawnFor: { readonly planId: string; readonly said: string } | null = null;

  constructor(actions: StandingBandActions) {
    this.root = el('section', 'plan-standing');
    this.root.id = 'plan-standing';
    this.root.setAttribute('aria-labelledby', 'plan-standing-head');
    this.root.hidden = true;

    const top = el('div', 'plan-standing__top');
    this.mark = el('span', 'plan-standing__mark');
    this.mark.setAttribute('aria-hidden', 'true');
    const head = el('h3', 'plan-standing__head');
    head.id = 'plan-standing-head';
    // Where the focus goes when a read takes away the way on it was on.
    head.tabIndex = -1;
    this.head = head;
    this.title = el('span', 'plan-standing__title');
    this.version = el('span', 'plan-standing__version');
    head.append(this.title, this.version);
    this.stopped = el('span', 'pp-chip plan-standing__stopped');
    this.stopped.id = 'plan-standing-stopped';
    this.stopped.hidden = true;
    top.append(this.mark, head, this.stopped);

    this.sentence = el('p', 'plan-standing__says');
    this.sentence.id = 'plan-standing-says';
    // Once every heist is merged: the plan is done, and stays open.
    this.doneWords = el('p', 'plan-standing__says plan-standing__done');
    this.doneWords.id = 'plan-standing-done';
    this.doneWords.hidden = true;

    this.approveLine = el('p', 'plan-standing__line plan-standing__line--approve');
    this.approveLine.id = 'plan-standing-approve';
    this.approveLine.hidden = true;
    this.approveWords = el('span', 'plan-standing__line-words');
    const approve = el('button', 'pp-btn plan-sm plan-standing__approve', 'Go to Approve');
    approve.type = 'button';
    approve.id = 'plan-standing-go-approve';
    approve.dataset['focus'] = 'standing:approve';
    approve.addEventListener('click', () => actions.goApprove());
    this.approveLine.append(this.approveWords, approve);

    this.changingLine = el('p', 'plan-standing__line plan-standing__line--changing');
    this.changingLine.id = 'plan-standing-changing';
    this.changingLine.hidden = true;
    this.changingWords = el('span', 'plan-standing__line-words');
    // A draft that waits for the owner to agree it (#808): the way there.
    this.agreeButton = el('button', 'pp-btn plan-sm plan-standing__approve', 'Go to Agree');
    this.agreeButton.type = 'button';
    this.agreeButton.id = 'plan-standing-go-agree';
    this.agreeButton.dataset['focus'] = 'standing:agree';
    this.agreeButton.addEventListener('click', () => actions.goApprove());
    this.changingLine.append(this.changingWords);

    const acts = el('div', 'plan-standing__acts');
    this.toggleButton = el('button', 'pp-btn pp-btn--secondary plan-sm plan-standing__toggle');
    this.toggleButton.type = 'button';
    this.toggleButton.id = 'plan-reader-toggle';
    this.toggleButton.setAttribute('aria-controls', 'plan-road plan-chapter');
    this.toggleWords = el('span', '');
    const chevron = el('span', 'plan-standing__chevron');
    chevron.setAttribute('aria-hidden', 'true');
    this.toggleButton.append(this.toggleWords, chevron);
    this.toggleButton.addEventListener('click', () => actions.toggle());
    const change = el('button', 'pp-btn pp-btn--secondary plan-sm plan-standing__change', 'Change the plan');
    change.type = 'button';
    change.id = 'plan-change';
    change.setAttribute('aria-describedby', 'plan-change-hint');
    change.addEventListener('click', () => actions.changePlan());
    const hint = el('span', 'plan-standing__hint', CHANGE_THE_PLAN_WORDS);
    hint.id = 'plan-change-hint';
    acts.append(this.toggleButton, change, hint);

    // A change of standing, said once and politely; the band itself is not
    // a live region, so a read that changes a count says nothing.
    this.voice = el('span', 'plan-standing__voice');
    this.voice.setAttribute('role', 'status');
    this.voice.setAttribute('aria-live', 'polite');

    this.root.append(top, this.sentence, this.doneWords, this.approveLine, this.changingLine, acts, this.voice);
  }

  /** Draw the band for `state` on the plan `planId`, or put it away (null:
   * the plan is open, or none is shown). The first drawing for a plan is
   * not said; a change after it is, once. */
  update(planId: string | null, state: StandingBandState | null): void {
    const before = this.drawnFor;
    this.drawnFor = planId === null ? null : { planId, said: state?.said ?? 'open' };
    if (state === null) {
      this.root.hidden = true;
      this.root.removeAttribute('role');
      if (before?.planId !== planId) this.voice.textContent = '';
      return;
    }
    const { words } = state;
    const focused = document.activeElement instanceof HTMLElement && this.root.contains(document.activeElement) ? document.activeElement : null;
    const arrived = before !== null && before.planId === planId && before.said !== state.said;
    this.root.hidden = false;
    // A labelled region while it is shown.
    this.root.setAttribute('role', 'region');
    this.root.dataset['tone'] = words.tone;
    this.root.dataset['folded'] = String(state.folded);
    this.mark.dataset['tone'] = words.tone;
    this.mark.textContent = words.tone === 'done' ? '✓' : '';
    this.title.textContent = words.headline;
    this.version.textContent = words.version === null ? '' : ` · ${words.version}`;
    this.stopped.hidden = words.stopped === null;
    this.stopped.textContent = words.stopped ?? '';
    this.sentence.hidden = words.done || words.sentence === null;
    this.sentence.textContent = words.done ? '' : words.sentence ?? '';
    this.doneWords.hidden = !words.done;
    this.doneWords.textContent = words.done ? words.sentence : '';
    this.approveLine.hidden = words.approve === null;
    this.approveWords.textContent = words.approve ?? '';
    this.changingLine.hidden = words.changing === null;
    this.changingWords.textContent = words.changing ?? '';
    // On the line only while the draft waits for the owner. Put there once:
    // appending it again would move it, and the browser drops its focus.
    if (words.toAgree) {
      if (this.agreeButton.parentElement !== this.changingLine) this.changingLine.append(this.agreeButton);
    } else this.agreeButton.remove();
    // A way on this read took away (Go to Agree once the draft no longer
    // waits, Go to Approve once nothing does) while it had the focus: the
    // focus stays in the band, on its heading, never dropped to the page.
    if (focused !== null && focused !== this.head && (!this.root.contains(focused) || focused.closest('[hidden]') !== null)) this.head.focus({ preventScroll: true });
    this.toggleWords.textContent = state.folded ? 'Read the Blueprint' : 'Fold the Blueprint';
    this.toggleButton.setAttribute('aria-expanded', String(!state.folded));
    if (arrived) this.voice.textContent = [`${words.headline}.`, words.sentence, words.approve, words.changing].filter((part) => part !== null).join(' ');
    else if (before?.planId !== planId) this.voice.textContent = '';
  }
}

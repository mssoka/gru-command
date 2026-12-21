/**
 * Decision board rules shared by the board component and its tests (#745):
 * the approval button's words, the display order (the planner's pick
 * first), and why the button waits. Pure, no DOM.
 */

import { BUILD_REFUSAL_WORDS } from '../../../src/plans/build-rules.js';
import type { PlanCardOptionJson } from './plan-deck.js';

/** The approval button's words: it names the pick, and says when approving
 * also hands heists over to build. */
export function approveBoardLabel(label: string, builds: boolean): string {
  return `${builds ? 'Approve and build' : 'Approve'}: ${label}`;
}

/** Options in display order: the recommended option first, then the card's
 * own order, with ids unchanged. */
export function boardOptionOrder<T extends Pick<PlanCardOptionJson, 'id'>>(options: readonly T[], recommendedOption: string | null): readonly T[] {
  if (recommendedOption === null) return [...options];
  const pick = options.find((option) => option.id === recommendedOption);
  return pick === undefined ? [...options] : [pick, ...options.filter((option) => option.id !== recommendedOption)];
}

/** The card's released heist keys, or [] when it releases none. */
export function boardReleases(card: { readonly board?: { readonly releases: readonly string[] } }): readonly string[] {
  return card.board?.releases ?? [];
}

/** Why a board's Approve waits on a draft the page can agree (#808): the
 * way there is Agree the Blueprint, in the build plan's Approve box. */
export const BOARD_AGREE_FIRST_WORDS = 'This is a draft: agree the Blueprint first (Agree the Blueprint, on the build plan), then approve your choice here.';

export interface BoardWaitFacts {
  readonly planName: string;
  readonly turn: 'idle' | 'queued' | 'thinking';
  readonly agreed: boolean;
  readonly repo: string | null;
  readonly notesWaiting: readonly { readonly id: string; readonly on: string }[];
  readonly unreadable: boolean;
  readonly sameVersion: boolean;
  /** The route's own refusal of this selection, in its words; null when it goes. */
  readonly refusal: string | null;
  /** Released heists this approval would hand over. */
  readonly releases: number;
}

/** Why the board's Approve waits, in the owner's words, or null when it can
 * be pressed. The board decision itself is something to approve, so a board
 * that releases no heist can still record the choice. */
export function boardWait(facts: BoardWaitFacts): string | null {
  if (facts.unreadable) return 'GC can\'t tell how this build stands: ask Gru to look into it.';
  if (facts.turn === 'thinking') return 'Margo is working on the plan. Approve once she has finished, so what you approve is what you read.';
  if (facts.turn === 'queued') return 'Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.';
  if (facts.repo === null) return `${facts.planName} has no repository yet: name it on the build plan's waves view first.`;
  if (!facts.sameVersion) return 'Reading the newest version…';
  if (!facts.agreed) return 'This is a draft: agree the Blueprint with Margo first, then approve its build plan.';
  if (facts.notesWaiting.length > 0) return BUILD_REFUSAL_WORDS.notesWaiting(facts.notesWaiting);
  return facts.refusal;
}

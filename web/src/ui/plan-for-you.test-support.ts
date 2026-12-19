/**
 * Test support for FOR YOU on PLAN: a plan as BUILD's board snapshot
 * carries it, made from the page's own read of it (the server's PLANS
 * projection, for the cards only), so a room test can hand the band the
 * rows BUILD would show without a board server.
 */

import type { PlanBoardView } from '../lib/board-protocol.js';
import { ownerPlanRows, type OwnerRow } from '../lib/owner-band.js';
import type { PlanViewJson } from '../lib/plan-client.js';

export function boardPlanOf(view: PlanViewJson, extra: Partial<PlanBoardView> = {}): PlanBoardView {
  const open = view.questions.filter((question) => question.status === 'open').sort((a, b) => a.seq - b.seq);
  const conflicts = open.filter((question) => question.card.kind === 'conflict');
  const cards = open.filter((question) => question.card.kind !== 'conflict');
  const boards = cards.filter((question) => question.card.kind === 'options' && question.card.board !== undefined);
  const oldest = cards.map((question) => question.askedAt).sort()[0] ?? null;
  const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
  return {
    id: view.plan.id,
    name: view.plan.name,
    blueprintRevision: view.blueprint?.revision ?? 0,
    shape: doc?.shape ?? null,
    openQuestions: cards.length,
    oldestWaitingAt: oldest,
    updatedAt: view.plan.updatedAt,
    build: null,
    ...(conflicts.length === 0 ? {} : {
      conflicts: conflicts.map((question) => ({
        key: question.key,
        part: question.card.conflict?.part ?? '',
        label: question.card.conflict?.label ?? question.key,
        askedAt: question.askedAt,
      })),
    }),
    ...(boards.length === 0 ? {} : {
      boards: boards.map((question) => {
        const card = question.card;
        const recommended = card.kind === 'options' ? card.options.find((option) => option.id === card.recommendedOption)?.label ?? '' : '';
        return {
          key: question.key,
          question: card.question,
          optionCount: card.kind === 'options' ? card.options.length : 0,
          recommendedLabel: recommended,
          askedAt: question.askedAt,
          releaseCount: card.kind === 'options' && card.board !== undefined ? card.board.releases.length : 0,
        };
      }),
    }),
    ...extra,
  };
}

/** BUILD's rows for these plans, as the page would get them. */
export function ownerRowsOf(...plans: readonly PlanBoardView[]): readonly OwnerRow[] {
  return ownerPlanRows(plans);
}

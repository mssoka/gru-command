import type { TestChecklistView } from './checklist-types.js';
import { checklistGateViolations, type ChecklistGateViolation } from './checklist.js';

/** Named terminal refusal (issue #746): the lead submitted READY TO MERGE
 * while the frozen game test checklist still has a missing/failed/stale
 * required agent check, or an agent ticked an owner-only check. The lead may
 * still submit NEEDS CHANGES or INCOMPLETE. */
export class GameChecklistGateError extends Error {
  constructor(
    readonly violations: readonly ChecklistGateViolation[],
    detail?: string,
  ) {
    const listed = violations
      .map((violation) => `${violation.itemId} (${violation.label}): ${violation.reason}`)
      .join('; ');
    super(`game test checklist gate refused READY TO MERGE: ${listed}${detail === undefined ? '' : ` — ${detail}`}`);
    this.name = 'GameChecklistGateError';
  }
}

export function gameChecklistGateViolations(
  checklist: TestChecklistView | undefined,
  options: { readonly required?: boolean } = {},
): readonly ChecklistGateViolation[] {
  if (checklist === undefined) {
    return options.required === true
      ? [{ itemId: 'game-test-checklist', label: 'Game test checklist', reason: 'missing' }]
      : [];
  }
  return checklistGateViolations(checklist);
}

/** Host terminal gate for a conclusive READY submission. Software rounds
 * have no frozen game checklist and skip this with no read; a game round
 * without one fails closed when `required` is set. */
export function assertGameChecklistGate(
  checklist: TestChecklistView | undefined,
  verdict: string,
  options: { readonly required?: boolean } = {},
): void {
  if (verdict !== 'READY TO MERGE') return;
  const violations = gameChecklistGateViolations(checklist, options);
  if (violations.length > 0) throw new GameChecklistGateError(violations);
}

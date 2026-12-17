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

export function gameChecklistGateViolations(checklist: TestChecklistView | undefined): readonly ChecklistGateViolation[] {
  if (checklist === undefined) return [];
  return checklistGateViolations(checklist);
}

/** Host terminal gate for a conclusive READY submission. Software rounds
 * have no frozen game checklist and skip this with no read. */
export function assertGameChecklistGate(checklist: TestChecklistView | undefined, verdict: string): void {
  if (verdict !== 'READY TO MERGE' || checklist === undefined) return;
  const violations = checklistGateViolations(checklist);
  if (violations.length > 0) throw new GameChecklistGateError(violations);
}

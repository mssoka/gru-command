/**
 * Pure game test checklist shapes shared by the service and the web build
 * (issue #746). No runtime imports: the browser typechecks these without
 * pulling node, the ledger or game-dev config into its program.
 */

export type TestChecklistEvidenceKind = 'verify' | 'ci' | 'capture' | 'link' | 'note';

export type TestChecklistSource = 'plan' | 'review';

export type TestChecklistItemState =
  | 'planned'
  | 'pending'
  | 'missing'
  | 'passed'
  | 'failed'
  | 'stale'
  | 'waived';

export interface TestChecklistItemView {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly ownerOnly: boolean;
  /** The configured evidence kind: `verify:<scope>`, `ci`, `capture`, `link` or `note`. */
  readonly evidence: string;
  readonly state: TestChecklistItemState;
  /** One bounded line explaining the state (record pointer, failure, waiver reason). */
  readonly detail?: string;
}

export interface TestChecklistAreaView {
  readonly area: string;
  readonly label: string;
  readonly count: number;
  /** First few changed paths in this area, line-safe and bounded. */
  readonly paths: readonly string[];
}

export interface TestChecklistChangedView {
  readonly title: string | null;
  readonly goal: string | null;
  readonly planName: string | null;
  readonly verify: readonly string[];
  readonly requirementIds: readonly string[];
  readonly areas: readonly TestChecklistAreaView[];
}

export interface TestChecklistCountsView {
  readonly agentRequired: number;
  readonly agentPassed: number;
  readonly agentFailed: number;
  readonly agentMissing: number;
  readonly ownerTotal: number;
  readonly ownerWaived: number;
  /** Owner checks the owner ticked as checked for this commit (#749
   * review); the service always sends it. */
  readonly ownerDone?: number;
  readonly ownerPending: number;
}

export interface TestChecklistView {
  readonly version: 1;
  readonly source: TestChecklistSource;
  readonly headSha: string | null;
  readonly changed: TestChecklistChangedView;
  readonly agentItems: readonly TestChecklistItemView[];
  readonly ownerItems: readonly TestChecklistItemView[];
  readonly counts: TestChecklistCountsView;
  /** True when a required agent item is not passed or an agent ticked an owner item. */
  readonly blocked: boolean;
}

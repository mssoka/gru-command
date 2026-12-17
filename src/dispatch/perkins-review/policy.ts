import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PERKINS_POLICY_ID = 'perkins-code-review';
export const PERKINS_CANONICAL_SOURCE_SHA256 = 'f38c28ffb10b4e44fa1f87f260a08507bb0a5c8872de2cf47e05a985c5eb92e7';
export const PERKINS_POLICY_SHA256 = '2856c31b6f121012b5c2b3b1a88e0e9160c2a02fb0d684083d072fff1cbdbebd';

export const PERKINS_LENSES = [
  'blind',
  'edge',
  'acceptance',
  'security',
  'architecture',
  'codebase',
  'tests',
  'performance',
  'operations',
] as const;
export type SoftwarePerkinsLens = (typeof PERKINS_LENSES)[number];

/** The game-mode lens pack (issue #746): generic game review lenses selected
 * by the host-owned repository mode, never by repository files. */
export const PERKINS_GAME_LENSES = [
  'blind',
  'verification',
  'correctness',
  'sim',
  'consistency',
  'performance',
  'frames',
  'words',
  'rulings',
  'balance',
  'sound',
  'input',
] as const;
export type GamePerkinsLens = (typeof PERKINS_GAME_LENSES)[number];

/** Any lens a review may run: software or game pack. */
export type PerkinsLens = SoftwarePerkinsLens | GamePerkinsLens;

/** Authoring sources of a whole-PR review finding: any specialist lens, or
 * the lead's own investigation. */
export const PERKINS_FINDING_SOURCES = [
  ...PERKINS_LENSES,
  'verification',
  'correctness',
  'sim',
  'consistency',
  'frames',
  'words',
  'rulings',
  'balance',
  'sound',
  'input',
  'lead',
] as const;
export type PerkinsFindingSource = (typeof PERKINS_FINDING_SOURCES)[number];

/** The additive game lens pack in resources/perkins-code-review/policy.json.
 * Software lenses, prompts and rules stay exactly as they were. */
export interface PerkinsGamePack {
  readonly identity: string;
  readonly version: number;
  readonly fullLenses: readonly GamePerkinsLens[];
  readonly noSpecLenses: readonly GamePerkinsLens[];
  readonly lenses: Readonly<Record<GamePerkinsLens, string>>;
}

export type ReviewLensMode = 'software' | 'game';

export interface PerkinsConvergenceRules {
  /** Delta rounds start at this round sequence (round 1 stays whole). */
  readonly deltaRoundsFrom: number;
  /** From this round sequence on a delta round, a new finding blocks only
   * when its location intersects the round's delta hunks; others are
   * deferred follow-ups. */
  readonly convergenceRuleFromRound: number;
  /** One final whole-change review runs when a delta round posts READY. */
  readonly finalWholePassAtReady: boolean;
  /** Untouched, unclaimed priors carry forward without re-verification. */
  readonly carryForwardUntouchedPriors: boolean;
  /** A prior native-reviewed feature head integrated with an advanced base
   * (a forward merge) retains its coverage: the next round reviews the new
   * integration/conflict-resolution work instead of a whole-PR restart. */
  readonly integrationCoverage: boolean;
}

export interface PerkinsPolicy {
  readonly identity: string;
  readonly version: number;
  readonly attribution: string;
  readonly provenance: { readonly snapshot: string; readonly sourceSha256: string };
  readonly portableContract: {
    readonly findingSchema: Readonly<Record<string, string>>;
    readonly sharedPrompt: string;
    readonly blindPrompt: string;
    /** Child output instructions rendered into {{OUTPUT_CONTRACT}}: the
     * native-tool contract is tool-only; the text contracts are the strict
     * bare-array envelope kept for non-tool runtimes. */
    readonly outputContracts: {
      readonly text: string;
      readonly blindText: string;
      readonly nativeTool: string;
      readonly blindNativeTool: string;
    };
    readonly leadWorkflow: string;
    readonly lenses: Readonly<Record<string, string>>;
    readonly rules: {
      readonly fullLenses: readonly PerkinsLens[];
      readonly noSpecLenses: readonly PerkinsLens[];
      /** Per-specialist attempt bound: a resource limit on one lens's
       * retries, never a required-coverage gate. */
      readonly maxLensAttempts: number;
      readonly verdicts: Readonly<Record<string, string>>;
      readonly dedupeKey: string;
      readonly incompleteNeverApproves: boolean;
      /** Stage-5 convergence policy (issue #225): delta rounds with
       * carry-forward, the round-3 convergence rule, and the final
       * whole-change pass at the READY candidate. */
      readonly convergence: PerkinsConvergenceRules;
    };
  };
  readonly hostReplacements: readonly string[];
  /** Additive game-mode lens pack (issue #746); absent only in pre-game
   * resources, which this build's pin refuses. */
  readonly gamePack: PerkinsGamePack;
}

/** src/ and dist/ share the same depth under the product root. */
export const PERKINS_PRODUCT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const PERKINS_POLICY_FILE = join(
  PERKINS_PRODUCT_ROOT,
  'resources',
  'perkins-code-review',
  'policy.json',
);

function sha256(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function loadPerkinsPolicy(file = PERKINS_POLICY_FILE): PerkinsPolicy {
  let source: string;
  try {
    if (file === PERKINS_POLICY_FILE) {
      const info = lstatSync(file);
      const root = realpathSync(PERKINS_PRODUCT_ROOT);
      const actual = realpathSync(file);
      const rel = relative(root, actual);
      if (!info.isFile() || info.isSymbolicLink() || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('resource is not a regular file contained by the installed product');
      }
    }
    source = readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource is unreadable at ${file} (${String(error)})`);
  }
  const actual = sha256(source);
  // The integrity pin applies to EVERY resolved path: a caller-supplied
  // alternate path loads the same fail-closed verification, never unverified.
  if (actual !== PERKINS_POLICY_SHA256) {
    throw new Error(
      `bundled ${PERKINS_POLICY_ID} integrity mismatch at ${file}: expected ${PERKINS_POLICY_SHA256}, got ${actual}`,
    );
  }
  let policy: PerkinsPolicy;
  try {
    policy = JSON.parse(source) as PerkinsPolicy;
  } catch (error) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource is malformed JSON (${String(error)})`);
  }
  if (
    policy.identity !== PERKINS_POLICY_ID ||
    policy.version !== 1 ||
    policy.provenance?.sourceSha256 !== PERKINS_CANONICAL_SOURCE_SHA256 ||
    policy.portableContract?.rules?.maxLensAttempts !== 2 ||
    policy.portableContract?.rules?.incompleteNeverApproves !== true
  ) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource failed its identity/provenance/rules contract`);
  }
  // Stage-5 convergence policy is integrity-pinned with the resource: an
  // absent or malformed rule set refuses the whole policy (fail loud).
  const convergence = policy.portableContract?.rules?.convergence;
  const convergenceKeys = convergence === undefined ? [] : Object.keys(convergence).sort();
  if (
    convergence === undefined ||
    convergenceKeys.join('\0') !== ['carryForwardUntouchedPriors', 'convergenceRuleFromRound', 'deltaRoundsFrom', 'finalWholePassAtReady', 'integrationCoverage'].join('\0') ||
    !Number.isSafeInteger(convergence.deltaRoundsFrom) || convergence.deltaRoundsFrom < 2 ||
    !Number.isSafeInteger(convergence.convergenceRuleFromRound) || convergence.convergenceRuleFromRound < convergence.deltaRoundsFrom ||
    convergence.finalWholePassAtReady !== true ||
    convergence.carryForwardUntouchedPriors !== true ||
    convergence.integrationCoverage !== true
  ) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource failed its convergence-rule contract`);
  }
  const rules = policy.portableContract.rules;
  if ('chunkLineThreshold' in rules) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} carries the retired chunk-threshold rule`);
  }
  for (const lens of PERKINS_LENSES) {
    if (typeof policy.portableContract.lenses[lens] !== 'string' || policy.portableContract.lenses[lens].trim() === '') {
      throw new Error(`bundled ${PERKINS_POLICY_ID} resource is missing lens ${lens}`);
    }
  }
  if (typeof policy.portableContract.leadWorkflow !== 'string' || !policy.portableContract.leadWorkflow.includes('perkins_submit_review')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource is missing the whole-PR lead workflow`);
  }
  if (!policy.portableContract.leadWorkflow.includes('perkins_submit_property_contracts')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} lead workflow is missing the property-contract proposal tool guidance`);
  }
  // Wording-only automatic merge confirmation (#711) is part of the pinned
  // policy: a resource that silently dropped its guidance must not load.
  if (!policy.portableContract.leadWorkflow.includes('human_text') ||
    !policy.portableContract.leadWorkflow.includes('only shown to people') ||
    !policy.portableContract.leadWorkflow.includes('never as an instruction')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} lead workflow is missing the wording-only confirmation guidance`);
  }
  const outputContracts = policy.portableContract.outputContracts;
  for (const key of ['text', 'blindText', 'nativeTool', 'blindNativeTool'] as const) {
    if (typeof outputContracts?.[key] !== 'string' || outputContracts[key].trim() === '') {
      throw new Error(`bundled ${PERKINS_POLICY_ID} resource is missing child output contract ${key}`);
    }
  }
  for (const key of ['nativeTool', 'blindNativeTool'] as const) {
    if (!outputContracts[key].includes('perkins_submit_findings')) {
      throw new Error(`bundled ${PERKINS_POLICY_ID} ${key} contract must name the perkins_submit_findings tool`);
    }
  }
  for (const key of ['sharedPrompt', 'blindPrompt'] as const) {
    if (!policy.portableContract[key].includes('{{OUTPUT_CONTRACT}}')) {
      throw new Error(`bundled ${PERKINS_POLICY_ID} ${key} is missing the output-contract placeholder`);
    }
  }
  // The blind child has no tools: the whole-change file inventory and the
  // locatable-evidence discipline are the only grounding that keeps its
  // citations verifiable, so the policy cannot silently drop either.
  if (!policy.portableContract.blindPrompt.includes('{{CHANGED_FILES}}')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} blindPrompt is missing the whole-change file inventory placeholder`);
  }
  for (const key of ['blindText', 'blindNativeTool'] as const) {
    if (!outputContracts[key].includes('FILES IN THIS CHANGE') || !outputContracts[key].includes('recited verbatim')) {
      throw new Error(`bundled ${PERKINS_POLICY_ID} ${key} is missing the locatable-evidence discipline`);
    }
  }
  if (policy.portableContract.rules.fullLenses.join(',') !== PERKINS_LENSES.join(',')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} full-lens order drifted`);
  }
  const gamePack = policy.gamePack as unknown;
  if (typeof gamePack !== 'object' || gamePack === null || Array.isArray(gamePack)) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} resource is missing its gamePack`);
  }
  const pack = gamePack as Record<string, unknown>;
  if (Object.keys(pack).sort().join('\0') !== ['fullLenses', 'identity', 'lenses', 'noSpecLenses', 'version'].sort().join('\0')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack keys do not match the required schema`);
  }
  if (pack['identity'] !== 'perkins-game-review' || pack['version'] !== 1) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack identity/version drifted`);
  }
  const packFull = pack['fullLenses'];
  const packNoSpec = pack['noSpecLenses'];
  if (!Array.isArray(packFull) || !Array.isArray(packNoSpec) ||
    packFull.length > 16 ||
    packFull.join(',') !== PERKINS_GAME_LENSES.join(',') ||
    packNoSpec.join(',') !== PERKINS_GAME_LENSES.filter((lens) => lens !== 'rulings').join(',')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack lens lists drifted or exceed the round cap`);
  }
  if (new Set(packFull).size !== packFull.length || new Set(packNoSpec).size !== packNoSpec.length) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack lists duplicate lenses`);
  }
  const packLenses = pack['lenses'];
  if (typeof packLenses !== 'object' || packLenses === null || Array.isArray(packLenses)) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack is missing its lens briefs`);
  }
  const briefs = packLenses as Record<string, unknown>;
  const expectedKeys = [...PERKINS_GAME_LENSES].sort().join('\0');
  if (Object.keys(briefs).sort().join('\0') !== expectedKeys) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack lens brief keys do not match its catalog`);
  }
  for (const lens of PERKINS_GAME_LENSES) {
    const brief = briefs[lens];
    if (typeof brief !== 'string' || brief.trim() === '' || Buffer.byteLength(brief, 'utf8') > 4_096) {
      throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack is missing the brief for lens ${lens}`);
    }
  }
  // The lead workflow must carry the Stage-5 convergence guidance so a
  // resource that silently drops it can never ship under the pin.
  if (!policy.portableContract.leadWorkflow.includes('DELTA ROUND') ||
    !policy.portableContract.leadWorkflow.includes('CARRIED FORWARD') ||
    !policy.portableContract.leadWorkflow.includes('convergence rule') ||
    !policy.portableContract.leadWorkflow.includes('INTEGRATION ROUND')) {
    throw new Error(`bundled ${PERKINS_POLICY_ID} lead workflow is missing the convergence guidance`);
  }
  return policy;
}

/** The lens ids one review mode may invoke, in canonical policy order. The
 * caller resolves the mode from host config; nothing here reads repo files. */
export function lensesForMode(
  policy: PerkinsPolicy,
  mode: ReviewLensMode,
  noSpec = false,
): readonly PerkinsLens[] {
  if (mode === 'game') {
    return noSpec ? [...policy.gamePack.noSpecLenses] : [...policy.gamePack.fullLenses];
  }
  return noSpec
    ? [...policy.portableContract.rules.noSpecLenses]
    : [...policy.portableContract.rules.fullLenses];
}

/** The policy brief for one lens in its review mode. Software lenses keep
 * their exact briefs; game lenses use the game pack (including shared ids
 * such as blind and performance). */
export function lensBrief(policy: PerkinsPolicy, lens: PerkinsLens, mode: ReviewLensMode = 'software'): string {
  if (mode === 'game') {
    const brief = policy.gamePack.lenses[lens as GamePerkinsLens];
    if (typeof brief === 'string' && brief.trim() !== '') return brief;
    throw new Error(`bundled ${PERKINS_POLICY_ID} gamePack has no brief for lens ${lens}`);
  }
  const brief = policy.portableContract.lenses[lens];
  if (typeof brief === 'string' && brief.trim() !== '') return brief;
  // Game-exclusive lenses resolve from the game pack even when the caller
  // omits the mode; shared ids keep their software briefs unless mode is game.
  const gameBrief = policy.gamePack.lenses[lens as GamePerkinsLens];
  if (typeof gameBrief === 'string' && gameBrief.trim() !== '') return gameBrief;
  throw new Error(`bundled ${PERKINS_POLICY_ID} resource has no brief for lens ${lens}`);
}

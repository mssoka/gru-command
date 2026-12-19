import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RepoMode } from '../config.js';
import type { EventRecord } from '../ledger/api.js';
import { compileCaptureGlob, touchedCapturePaths, type CaptureGlob } from '../media/capture-paths.js';
import type { ManifestTestCheck, WorktreeManifest } from '../worktrees/manifest.js';
import type {
  TestChecklistChangedView,
  TestChecklistCountsView,
  TestChecklistEvidenceKind,
  TestChecklistItemView,
  TestChecklistSource,
  TestChecklistView,
} from './checklist-types.js';
import { shownText } from '../dispatch/line-safe.js';

export type { RepoMode } from '../config.js';
export type { ManifestTestCheck } from '../worktrees/manifest.js';
export type {
  TestChecklistAreaView,
  TestChecklistChangedView,
  TestChecklistCountsView,
  TestChecklistEvidenceKind,
  TestChecklistItemState,
  TestChecklistItemView,
  TestChecklistSource,
  TestChecklistView,
} from './checklist-types.js';

export const JOB_TEST_CHECKLIST_EVENT = 'job.test-checklist';
export const JOB_TEST_CHECKLIST_EVIDENCE_EVENT = 'job.test-checklist.evidence';
export const JOB_TEST_CHECKLIST_WAIVER_EVENT = 'job.test-checklist.waiver';

/** The generic required agent check that the repository's full check
 * (CI, or the `[verify]` scope named `full`) passed at the reviewed head. */
export const GAME_FULL_CHECK_ID = 'gc-full-check';
/** Appended to the full check's label when the repository declares neither
 * CI nor a full verify scope, so the check freezes optional. */
export const NO_FULL_CHECK_NOTE = 'no full check declared';
/** Repository paths that declare CI on a code host. One present at the
 * reviewed head (or any CI result recorded for the job) means the repository
 * has CI, so the full check stays required. */
export const CI_CONFIG_PATHS: readonly string[] = [
  '.github/workflows', '.gitlab-ci.yml', '.circleci', '.travis.yml', 'azure-pipelines.yml',
  'bitbucket-pipelines.yml', '.buildkite', 'Jenkinsfile', '.drone.yml', '.woodpecker.yml', '.woodpecker',
  '.forgejo/workflows', '.gitea/workflows', 'appveyor.yml', '.appveyor.yml', '.semaphore', 'codemagic.yaml',
];

/** The one versioned generic game-mechanics resource (issue #746). Its bytes
 * are integrity-pinned like the Perkins policy; a missing or edited resource
 * refuses loudly instead of silently changing what the checklist asks. */
export const GAME_CHECKLIST_RESOURCE_SHA256 = '10d57a46da31fab74fc2b3c79e1dd94a3b965142e91c47ceab0eb2946b160d2e';
export const GAME_CHECKLIST_PRODUCT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const GAME_CHECKLIST_RESOURCE_FILE = join(GAME_CHECKLIST_PRODUCT_ROOT, 'resources', 'game-dev', 'checklist.json');

export const CHECKLIST_MAX_ITEMS = 64;
export const CHECKLIST_EVENT_MAX_BYTES = 16 * 1024;
export const CHECKLIST_RENDER_MAX_BYTES = 4 * 1024;
export const CHECKLIST_EVIDENCE_NOTE_MAX = 2_000;
export const CHECKLIST_WAIVER_REASON_MAX = 500;
export const CHECKLIST_AREA_PATHS_MAX = 12;

export class GameChecklistError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = 'GameChecklistError';
  }
}

export interface GameChecklistResourceItem {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly ownerOnly: boolean;
  readonly evidence: string;
  readonly verifyScope?: string;
  readonly areas: readonly string[];
}

export interface GameChecklistArea {
  readonly id: string;
  readonly label: string;
  readonly globs: readonly CaptureGlob[];
}

export interface GameChecklistResource {
  readonly version: 1;
  readonly fallbackArea: { readonly id: string; readonly label: string };
  readonly areas: readonly GameChecklistArea[];
  readonly items: readonly GameChecklistResourceItem[];
}

const RESOURCE_ID = /^[a-z0-9][a-z0-9-]{0,31}$/u;

function sha256(bytes: string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const byCodeUnit = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
const clip = (value: string, max: number): string => {
  const points = [...value];
  if (points.length <= max) return value;
  return max <= 1 ? points.slice(0, Math.max(1, max)).join('') : `${points.slice(0, max - 1).join('')}…`;
};

function resourceObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource ${what} must be an object`, 500);
  }
  return value as Record<string, unknown>;
}

function resourceString(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '' || [...value.trim()].length > max || /\p{Cc}/u.test(value)) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource ${what} must be 1-${max} characters on one line`, 500);
  }
  return value.trim();
}

function resourceGolds(value: unknown, what: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 32) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource ${what} must be an array of 1-32 globs`, 500);
  }
  return value.map((entry, index) => {
    if (typeof entry !== 'string') {
      throw new GameChecklistError('checklist_resource_invalid', `game checklist resource ${what}[${index}] must be a string`, 500);
    }
    try {
      return compileCaptureGlob(entry).pattern;
    } catch (error) {
      throw new GameChecklistError('checklist_resource_invalid', `game checklist resource ${what}[${index}] is not a valid glob: ${String(error instanceof Error ? error.message : error)}`, 500);
    }
  });
}

function parseResourceItem(raw: unknown, index: number): GameChecklistResourceItem {
  const value = resourceObject(raw, `items[${index}]`);
  const id = resourceString(value['id'], `items[${index}].id`, 32);
  if (!RESOURCE_ID.test(id)) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].id must be a lowercase slug`, 500);
  }
  const label = resourceString(value['label'], `items[${index}].label`, 120);
  const required = value['required'];
  if (typeof required !== 'boolean') {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].required must be true or false`, 500);
  }
  const ownerOnly = value['ownerOnly'];
  if (typeof ownerOnly !== 'boolean') {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].ownerOnly must be true or false`, 500);
  }
  const evidenceRaw = value['evidence'];
  if (typeof evidenceRaw !== 'string' || evidenceRaw.trim() === '') {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].evidence must be a non-empty string`, 500);
  }
  const evidence = evidenceRaw.trim();
  let verifyScope: string | undefined;
  if (evidence.startsWith('verify:')) {
    const scope = evidence.slice('verify:'.length);
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(scope)) {
      throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].evidence has an invalid verify scope`, 500);
    }
    verifyScope = scope;
  } else if (!['ci', 'capture', 'link', 'note'].includes(evidence)) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].evidence is unknown`, 500);
  }
  if (ownerOnly && verifyScope !== undefined) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}] is owner-only and cannot require verify evidence`, 500);
  }
  const rawAreas = value['areas'];
  if (!Array.isArray(rawAreas) || rawAreas.length === 0 || rawAreas.some((area) => typeof area !== 'string' || area === '')) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items[${index}].areas must name at least one area or "*"`, 500);
  }
  return {
    id, label, required, ownerOnly, evidence,
    ...(verifyScope === undefined ? {} : { verifyScope }),
    areas: (rawAreas as readonly string[]).map((area) => area.trim()),
  };
}

/** Parse one resource text strictly; the default file is also pinned. */
export function parseGameChecklistResource(source: string): GameChecklistResource {
  let raw: unknown;
  try {
    raw = JSON.parse(source);
  } catch (error) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource is malformed JSON: ${String(error instanceof Error ? error.message : error)}`, 500);
  }
  const root = resourceObject(raw, 'root');
  if (root['version'] !== 1) {
    throw new GameChecklistError('checklist_resource_invalid', 'game checklist resource version must be 1', 500);
  }
  const fallback = resourceObject(root['fallbackArea'], 'fallbackArea');
  const fallbackArea = {
    id: resourceString(fallback['id'], 'fallbackArea.id', 32),
    label: resourceString(fallback['label'], 'fallbackArea.label', 120),
  };
  const rawAreas = root['areas'];
  if (!Array.isArray(rawAreas) || rawAreas.length === 0 || rawAreas.length > 32) {
    throw new GameChecklistError('checklist_resource_invalid', 'game checklist resource areas must be an array of 1-32 areas', 500);
  }
  const areaIds = new Set<string>();
  const areas: GameChecklistArea[] = rawAreas.map((entry, index) => {
    const value = resourceObject(entry, `areas[${index}]`);
    const id = resourceString(value['id'], `areas[${index}].id`, 32);
    if (!RESOURCE_ID.test(id) || areaIds.has(id) || id === fallbackArea.id) {
      throw new GameChecklistError('checklist_resource_invalid', `game checklist resource areas[${index}].id is invalid or duplicated`, 500);
    }
    areaIds.add(id);
    const label = resourceString(value['label'], `areas[${index}].label`, 120);
    const patterns = resourceGolds(value['paths'], `areas[${index}].paths`);
    return { id, label, globs: patterns.map((pattern) => compileCaptureGlob(pattern)) };
  });
  const rawItems = root['items'];
  if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > CHECKLIST_MAX_ITEMS) {
    throw new GameChecklistError('checklist_resource_invalid', `game checklist resource items must be an array of 1-${CHECKLIST_MAX_ITEMS} items`, 500);
  }
  const items = rawItems.map(parseResourceItem);
  const itemIds = new Set<string>();
  for (const item of items) {
    if (itemIds.has(item.id)) {
      throw new GameChecklistError('checklist_resource_invalid', `game checklist resource duplicates item id "${item.id}"`, 500);
    }
    itemIds.add(item.id);
    for (const area of item.areas) {
      if (area !== '*' && !areaIds.has(area)) {
        throw new GameChecklistError('checklist_resource_invalid', `game checklist resource item "${item.id}" names unknown area "${area}"`, 500);
      }
    }
  }
  return { version: 1, fallbackArea, areas, items };
}

/** Load the shipped resource (pinned, contained) or an explicit file. */
export function loadGameChecklistResource(file = GAME_CHECKLIST_RESOURCE_FILE): GameChecklistResource {
  let source: string;
  try {
    if (file === GAME_CHECKLIST_RESOURCE_FILE) {
      const info = lstatSync(file);
      const root = realpathSync(GAME_CHECKLIST_PRODUCT_ROOT);
      const actual = realpathSync(file);
      const rel = relative(root, actual);
      if (!info.isFile() || info.isSymbolicLink() || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
        throw new Error('resource is not a regular file contained by the installed product');
      }
    }
    source = readFileSync(file, 'utf8');
  } catch (error) {
    throw new GameChecklistError('checklist_resource_unreadable', `game checklist resource is unreadable at ${file}: ${String(error)}`, 500);
  }
  if (file === GAME_CHECKLIST_RESOURCE_FILE) {
    const actual = sha256(source);
    if (actual !== GAME_CHECKLIST_RESOURCE_SHA256) {
      throw new GameChecklistError(
        'checklist_resource_integrity',
        `game checklist resource integrity mismatch at ${file}: expected ${GAME_CHECKLIST_RESOURCE_SHA256}, got ${actual}`,
        500,
      );
    }
  }
  return parseGameChecklistResource(source);
}

let cachedResource: GameChecklistResource | null = null;
export function gameChecklistResource(): GameChecklistResource {
  if (cachedResource === null) cachedResource = loadGameChecklistResource();
  return cachedResource;
}

export interface TestChecklistPlannedChanged {
  readonly title: string | null;
  readonly goal: string | null;
  readonly planName: string | null;
  readonly verify: readonly string[];
  readonly requirementIds: readonly string[];
}

export interface TestChecklistItem {
  readonly id: string;
  readonly label: string;
  readonly required: boolean;
  readonly ownerOnly: boolean;
  readonly evidence: string;
  readonly verifyScope?: string;
}

export interface TestChecklistArea {
  readonly id: string;
  readonly label: string;
  readonly count: number;
  readonly paths: readonly string[];
}

export interface TestChecklistPayload {
  readonly version: 1;
  readonly source: TestChecklistSource;
  readonly headSha: string | null;
  readonly plannedChanged: TestChecklistPlannedChanged;
  readonly areas: readonly TestChecklistArea[];
  readonly items: readonly TestChecklistItem[];
}

export interface TestChecklistEvidencePayload {
  readonly itemId: string;
  readonly kind: TestChecklistEvidenceKind;
  readonly verifyScope?: string;
  readonly runId?: string;
  readonly mediaId?: string;
  readonly url?: string;
  readonly note?: string;
  readonly outcome: 'passed' | 'failed';
  readonly headSha: string;
  /** `worker`: posted by the lane; `host`: bound by GC itself from a recorded
   * verification run or CI result (ci and verify:<scope> checks). */
  readonly actor: 'worker' | 'host';
}

export interface TestChecklistWaiverPayload {
  readonly itemId: string;
  readonly reason: string;
  /** The checklist head the waiver was given for; null for a planned
   * checklist before any review head. A waiver never carries to a new head,
   * and one on the planned list never covers a reviewed commit. */
  readonly headSha?: string | null;
  readonly actor: 'owner';
  /** #749 review (#6): `done` when the owner ticked the check as checked
   * (the reason may then be empty); absent for a waiver. */
  readonly decision?: 'done';
}

function boundedText(value: unknown, maxPoints: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return [...trimmed].length <= maxPoints ? trimmed : `${[...trimmed].slice(0, maxPoints).join('')}…`;
}

/** What a job's briefing tells the planned "What changed" section. A plan
 * heist's canonical JSON contributes its heist words and covered requirement
 * ids; any other briefing only its title. No diff exists yet, so no paths are
 * claimed. */
export function plannedChecklistSeed(input: {
  readonly title: string;
  readonly briefing: string;
  readonly coveredRequirements?: readonly string[];
}): TestChecklistPlannedChanged {
  let title: string | null = boundedText(input.title, 160);
  let goal: string | null = null;
  let planName: string | null = null;
  const verify: string[] = [];
  const requirementIds = new Set<string>(input.coveredRequirements ?? []);
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(input.briefing) as unknown;
  } catch {
    parsed = null;
  }
  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    const plan = typeof record['plan'] === 'object' && record['plan'] !== null && !Array.isArray(record['plan'])
      ? record['plan'] as Record<string, unknown> : null;
    const heist = typeof record['heist'] === 'object' && record['heist'] !== null && !Array.isArray(record['heist'])
      ? record['heist'] as Record<string, unknown> : null;
    if (plan !== null && heist !== null) {
      title = boundedText(heist['title'], 160) ?? title;
      const goalValue = typeof heist['goal'] === 'object' && heist['goal'] !== null && !Array.isArray(heist['goal'])
        ? (heist['goal'] as Record<string, unknown>)['text'] : heist['goal'];
      goal = boundedText(goalValue, 400);
      planName = boundedText(plan['name'], 160);
      const verification = Array.isArray(heist['verification']) ? heist['verification'] : [];
      for (const entry of verification.slice(0, 8)) {
        const text = typeof entry === 'object' && entry !== null && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)['text'] : entry;
        const bounded = boundedText(text, 240);
        if (bounded !== null) verify.push(bounded);
      }
      const acceptance = Array.isArray(heist['acceptance']) ? heist['acceptance'] : [];
      for (const entry of acceptance) {
        if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
        const ids = (entry as Record<string, unknown>)['requirementIds'];
        if (!Array.isArray(ids)) continue;
        for (const id of ids) {
          if (typeof id === 'string' && id.trim() !== '' && requirementIds.size < 64) requirementIds.add(id.trim());
        }
      }
    }
  }
  return {
    title,
    goal,
    planName,
    verify,
    requirementIds: [...requirementIds].sort(byCodeUnit),
  };
}

function manifestItemToChecklist(item: ManifestTestCheck): TestChecklistItem {
  return {
    id: item.id,
    label: item.label,
    required: item.required,
    ownerOnly: item.ownerOnly,
    evidence: item.evidence,
    ...(item.verifyScope === undefined ? {} : { verifyScope: item.verifyScope }),
  };
}

function genericItemToChecklist(item: GameChecklistResourceItem): TestChecklistItem {
  return {
    id: item.id,
    label: item.label,
    required: item.required,
    ownerOnly: item.ownerOnly,
    evidence: item.evidence,
    ...(item.verifyScope === undefined ? {} : { verifyScope: item.verifyScope }),
  };
}

/** Cap the combined repo + generic list at CHECKLIST_MAX_ITEMS without
 * ever dropping a required generic default (`gc-full-check`), deterministically. */
function capChecklistItems(
  repo: readonly TestChecklistItem[],
  generic: readonly TestChecklistItem[],
): readonly TestChecklistItem[] {
  const combined = [...repo, ...generic];
  if (combined.length <= CHECKLIST_MAX_ITEMS) return combined;
  if (generic.length > CHECKLIST_MAX_ITEMS) {
    throw new GameChecklistError(
      'checklist_item_cap',
      `the generic game test checklist has ${String(generic.length)} items, more than the ${String(CHECKLIST_MAX_ITEMS)}-item cap`,
      500,
    );
  }
  const keep = new Set<string>(generic.map((item) => item.id));
  if (!keep.has('gc-full-check') && repo.some((item) => item.id === 'gc-full-check')) {
    keep.add('gc-full-check');
  }
  for (const item of repo) {
    if (keep.size >= CHECKLIST_MAX_ITEMS) break;
    keep.add(item.id);
  }
  const capped = combined.filter((item) => keep.has(item.id));
  if (capped.length > CHECKLIST_MAX_ITEMS) {
    throw new GameChecklistError(
      'checklist_item_cap',
      `the combined game test checklist has ${String(capped.length)} items, more than the ${String(CHECKLIST_MAX_ITEMS)}-item cap`,
      500,
    );
  }
  if (!capped.some((item) => item.id === 'gc-full-check')) {
    throw new GameChecklistError(
      'checklist_item_cap',
      'the capped game test checklist dropped the required generic gc-full-check item',
      500,
    );
  }
  return capped;
}

/** The definition a check id has for this lane, whether or not the job's
 * latest checklist lists it: the lane manifest's `[[test_check]]` item, else
 * the generic item of that id (a repository id always owns its id). A fix
 * round that touches new paths records evidence for the checks those paths
 * add before the next review freezes them. Null when nobody defines the id. */
export function checklistItemDefinition(
  manifest: WorktreeManifest,
  itemId: string,
  resource: GameChecklistResource = gameChecklistResource(),
): TestChecklistItem | null {
  const repo = (manifest.testChecks ?? []).find((item) => item.id === itemId);
  if (repo !== undefined) return manifestItemToChecklist(repo);
  const generic = resource.items.find((item) => item.id === itemId);
  return generic === undefined ? null : genericItemToChecklist(generic);
}

function allRepoItemIds(manifest: WorktreeManifest): ReadonlySet<string> {
  return new Set((manifest.testChecks ?? []).map((item) => item.id));
}

function orderedItems(manifest: WorktreeManifest, resource: GameChecklistResource): readonly TestChecklistItem[] {
  const repoItems = [...(manifest.testChecks ?? [])].sort((left, right) => byCodeUnit(left.id, right.id));
  const repoIds = allRepoItemIds(manifest);
  const generic = [...resource.items]
    .filter((item) => !repoIds.has(item.id))
    .sort((left, right) => byCodeUnit(left.id, right.id));
  return capChecklistItems(repoItems.map(manifestItemToChecklist), generic.map(genericItemToChecklist));
}

function fitChecklistPayload(payload: TestChecklistPayload, context: string): TestChecklistPayload {
  const size = (value: TestChecklistPayload): number => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size(payload) <= CHECKLIST_EVENT_MAX_BYTES) return payload;
  const steps: readonly {
    readonly label: number; readonly areaPaths: number; readonly path: number;
    readonly title: number; readonly goal: number | null; readonly planName: number;
    readonly verifyMax: number; readonly verifyLength: number; readonly requirements: number;
  }[] = [
    { label: 100, areaPaths: 8, path: 160, title: 160, goal: 240, planName: 160, verifyMax: 4, verifyLength: 160, requirements: 64 },
    { label: 80, areaPaths: 4, path: 120, title: 120, goal: 160, planName: 120, verifyMax: 2, verifyLength: 120, requirements: 32 },
    { label: 60, areaPaths: 2, path: 80, title: 100, goal: 100, planName: 100, verifyMax: 1, verifyLength: 80, requirements: 16 },
    { label: 40, areaPaths: 0, path: 40, title: 80, goal: null, planName: 80, verifyMax: 0, verifyLength: 40, requirements: 8 },
  ];
  for (const step of steps) {
    const candidate: TestChecklistPayload = {
      ...payload,
      plannedChanged: {
        ...payload.plannedChanged,
        title: payload.plannedChanged.title === null ? null : clip(payload.plannedChanged.title, step.title),
        goal: payload.plannedChanged.goal === null || step.goal === null ? null : clip(payload.plannedChanged.goal, step.goal),
        planName: payload.plannedChanged.planName === null ? null : clip(payload.plannedChanged.planName, step.planName),
        verify: payload.plannedChanged.verify.slice(0, step.verifyMax).map((entry) => clip(entry, step.verifyLength)),
        requirementIds: payload.plannedChanged.requirementIds.slice(0, step.requirements),
      },
      areas: payload.areas.map((area) => ({
        ...area,
        paths: area.paths.slice(0, step.areaPaths).map((path) => clip(path, step.path)),
      })),
      items: payload.items.map((item) => ({ ...item, label: clip(item.label, step.label) })),
    };
    if (size(candidate) <= CHECKLIST_EVENT_MAX_BYTES) return candidate;
  }
  throw new GameChecklistError(
    'checklist_event_too_large',
    `${context} exceeds ${CHECKLIST_EVENT_MAX_BYTES} bytes even after bounding labels/areas; shorten the repository test_check labels`,
    413,
  );
}

/** Enforce the 16 KiB checklist event bound before every append. */
export function assertChecklistEventSize(payload: unknown, context = 'test checklist record'): void {
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes > CHECKLIST_EVENT_MAX_BYTES) {
    throw new GameChecklistError('checklist_event_too_large', `${context} is ${bytes} bytes, past the ${CHECKLIST_EVENT_MAX_BYTES}-byte limit`, 413);
  }
}

/** The planned checklist seeded at game job creation/handoff. Software mode
 * returns null before reading the resource or any manifest. */
export function plannedChecklist(input: {
  readonly mode: RepoMode;
  readonly manifest: WorktreeManifest | null;
  readonly seed: TestChecklistPlannedChanged;
  readonly resource?: GameChecklistResource;
}): TestChecklistPayload | null {
  if (input.mode !== 'game') return null;
  const resource = input.resource ?? gameChecklistResource();
  const manifest = input.manifest ?? { links: [], copies: [], setup: [], verify: {}, gate: { full: 'ci' }, review: { carry: true, docs: [] } };
  return fitChecklistPayload({
    version: 1,
    source: 'plan',
    headSha: null,
    plannedChanged: input.seed,
    areas: [],
    items: orderedItems(manifest, resource),
  }, 'planned test checklist');
}

function areaForPath(path: string, resource: GameChecklistResource): { id: string; label: string } {
  for (const area of resource.areas) {
    const included = area.globs.some((glob) => !glob.exclude && glob.matches(path));
    if (included && !area.globs.some((glob) => glob.exclude && glob.matches(path))) return { id: area.id, label: area.label };
  }
  return resource.fallbackArea;
}

/** Whether a repository `[[test_check]]` applies to the changed files: some
 * path matches one of its globs and none of its `!` excludes. It stops at the
 * first such path (#749 review), so 64 checks over a large diff do not each
 * walk every changed path. */
export function testCheckMatches(item: ManifestTestCheck, changedFiles: readonly string[]): boolean {
  const globs = item.paths.map((pattern) => compileCaptureGlob(pattern));
  for (const path of changedFiles) {
    if (touchedCapturePaths(globs, [path]).length > 0) return true;
  }
  return false;
}

/** The authoritative checklist at review freeze, derived from the frozen
 * diff's changed files and the repository manifest. Software mode returns
 * null before reading the resource or the manifest. */
export function deriveFrozenChecklist(input: {
  readonly mode: RepoMode;
  readonly manifest: WorktreeManifest;
  readonly changedFiles: readonly string[];
  readonly seed: TestChecklistPlannedChanged;
  readonly headSha: string;
  readonly resource?: GameChecklistResource;
  /** `none`: the repository declares neither CI nor a `[verify]` full scope,
   * so nothing can bind GC's generic full check: it freezes optional and its
   * label says so. Default `declared`. */
  readonly fullCheck?: 'declared' | 'none';
}): TestChecklistPayload | null {
  if (input.mode !== 'game') return null;
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(input.headSha)) {
    throw new GameChecklistError('checklist_head_invalid', `checklist freeze needs a full commit sha, got ${JSON.stringify(input.headSha)}`, 500);
  }
  const resource = input.resource ?? gameChecklistResource();
  const changed = [...new Set(input.changedFiles.filter((path) => typeof path === 'string' && path !== ''))].sort(byCodeUnit);
  const byArea = new Map<string, { label: string; paths: string[]; count: number }>();
  for (const path of changed) {
    const area = areaForPath(path, resource);
    const entry = byArea.get(area.id) ?? { label: area.label, paths: [], count: 0 };
    entry.count += 1;
    if (entry.paths.length < CHECKLIST_AREA_PATHS_MAX) entry.paths.push(shownText(path, 240));
    byArea.set(area.id, entry);
  }
  const areaOrder = [...resource.areas.map((area) => area.id), resource.fallbackArea.id];
  const areas: TestChecklistArea[] = [...byArea.entries()]
    .map(([id, entry]) => ({ id, label: entry.label, count: entry.count, paths: entry.paths }))
    .sort((left, right) => areaOrder.indexOf(left.id) - areaOrder.indexOf(right.id));
  const touchedAreas = new Set(areas.map((area) => area.id));
  const repoItems = [...(input.manifest.testChecks ?? [])]
    .filter((item) => testCheckMatches(item, changed))
    .sort((left, right) => byCodeUnit(left.id, right.id));
  // Repo override semantics are the same planned and frozen: a repo item id
  // always owns that id, even when its paths did not match this diff.
  const repoIds = allRepoItemIds(input.manifest);
  const generic = [...resource.items]
    .filter((item) => !repoIds.has(item.id))
    .filter((item) => item.areas.includes('*') || item.areas.some((area) => touchedAreas.has(area)))
    .sort((left, right) => byCodeUnit(left.id, right.id))
    .map(genericItemToChecklist)
    .map((item) => (input.fullCheck === 'none' && item.id === GAME_FULL_CHECK_ID
      ? { ...item, required: false, label: clip(`${item.label} — ${NO_FULL_CHECK_NOTE}`, 120) }
      : item));
  const items = capChecklistItems(repoItems.map(manifestItemToChecklist), generic);
  return fitChecklistPayload({
    version: 1,
    source: 'review',
    headSha: input.headSha,
    plannedChanged: input.seed,
    areas,
    items,
  }, 'frozen test checklist');
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function requiredString(value: unknown, what: string, jobId: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist: ${what} must be a non-empty string`, 500);
  }
  return value;
}

function parsePlannedChanged(value: unknown, jobId: string): TestChecklistPlannedChanged {
  const record = recordOf(value);
  if (record === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist: plannedChanged must be an object`, 500);
  const optional = (field: string): string | null => {
    const raw = record[field];
    if (raw === null || raw === undefined) return null;
    if (typeof raw !== 'string') throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist: plannedChanged.${field} must be a string or null`, 500);
    return raw;
  };
  const list = (field: string): readonly string[] => {
    const raw = record[field];
    if (raw === undefined) return [];
    if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist: plannedChanged.${field} must be an array of strings`, 500);
    }
    return raw as readonly string[];
  };
  return {
    title: optional('title'),
    goal: optional('goal'),
    planName: optional('planName'),
    verify: list('verify'),
    requirementIds: list('requirementIds'),
  };
}

/** Parse one stored checklist event strictly. A malformed record fails loud;
 * history is never silently re-read as another checklist. */
export function parseChecklistEvent(payload: unknown, jobId: string): TestChecklistPayload {
  const record = recordOf(payload);
  if (record === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist record`, 500);
  if (record['version'] !== 1) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a test checklist record with unsupported version ${JSON.stringify(record['version'])}`, 500);
  }
  const source = record['source'];
  if (source !== 'plan' && source !== 'review') {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist source`, 500);
  }
  const headRaw = record['headSha'] ?? null;
  if (headRaw !== null && (typeof headRaw !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(headRaw))) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist headSha`, 500);
  }
  if (source === 'review' && headRaw === null) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a review test checklist without a head sha`, 500);
  }
  const plannedChanged = parsePlannedChanged(record['plannedChanged'], jobId);
  const rawAreas = record['areas'];
  if (!Array.isArray(rawAreas)) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist areas list`, 500);
  }
  const areas: TestChecklistArea[] = rawAreas.map((entry, index) => {
    const area = recordOf(entry);
    if (area === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist area ${index}`, 500);
    const paths = area['paths'];
    const count = area['count'];
    if (!Array.isArray(paths) || paths.some((path) => typeof path !== 'string') ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist area ${index}`, 500);
    }
    return {
      id: requiredString(area['id'], `areas[${index}].id`, jobId),
      label: requiredString(area['label'], `areas[${index}].label`, jobId),
      count,
      paths: paths as readonly string[],
    };
  });
  const rawItems = record['items'];
  if (!Array.isArray(rawItems) || rawItems.length > CHECKLIST_MAX_ITEMS) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed test checklist items list`, 500);
  }
  const seen = new Set<string>();
  const items: TestChecklistItem[] = rawItems.map((entry, index) => {
    const item = recordOf(entry);
    if (item === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist item ${index}`, 500);
    const id = requiredString(item['id'], `items[${index}].id`, jobId);
    if (seen.has(id)) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has duplicate checklist item "${id}"`, 500);
    seen.add(id);
    const label = requiredString(item['label'], `items[${index}].label`, jobId);
    const required = item['required'];
    const ownerOnly = item['ownerOnly'];
    const evidence = requiredString(item['evidence'], `items[${index}].evidence`, jobId);
    if (typeof required !== 'boolean' || typeof ownerOnly !== 'boolean' ||
      !(evidence === 'ci' || evidence === 'capture' || evidence === 'link' || evidence === 'note' ||
        (evidence.startsWith('verify:') && /^[a-z0-9][a-z0-9_-]{0,31}$/u.test(evidence.slice('verify:'.length))))) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist item "${id}"`, 500);
    }
    const verifyScope = typeof item['verifyScope'] === 'string' && item['verifyScope'] !== '' ? item['verifyScope'] : undefined;
    if (ownerOnly && verifyScope !== undefined) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has an owner-only checklist item "${id}" with verify evidence`, 500);
    }
    return { id, label, required, ownerOnly, evidence, ...(verifyScope === undefined ? {} : { verifyScope }) };
  });
  const parsed: TestChecklistPayload = { version: 1, source, headSha: headRaw, plannedChanged, areas, items };
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > CHECKLIST_EVENT_MAX_BYTES) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a test checklist record past ${CHECKLIST_EVENT_MAX_BYTES} bytes`, 500);
  }
  return parsed;
}

const CHECKLIST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/u;
const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

export function parseEvidenceEvent(payload: unknown, jobId: string): TestChecklistEvidencePayload {
  const record = recordOf(payload);
  if (record === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence record`, 500);
  const itemId = requiredString(record['itemId'], 'evidence.itemId', jobId);
  if (!CHECKLIST_ID.test(itemId)) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence item id`, 500);
  const kind = record['kind'];
  if (kind !== 'verify' && kind !== 'ci' && kind !== 'capture' && kind !== 'link' && kind !== 'note') {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence kind`, 500);
  }
  const outcome = record['outcome'];
  if (outcome !== 'passed' && outcome !== 'failed') {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence outcome`, 500);
  }
  const headSha = requiredString(record['headSha'], 'evidence.headSha', jobId);
  if (!FULL_SHA.test(headSha)) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence head`, 500);
  const actor = record['actor'];
  if (actor !== 'worker' && actor !== 'host') throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a checklist evidence record not written by the worker or the host`, 500);
  const optionalText = (field: string, maxPoints: number): string | undefined => {
    const raw = record[field];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || [...raw].length > maxPoints) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence ${field}`, 500);
    }
    return raw;
  };
  const verifyScope = optionalText('verifyScope', 32);
  if (verifyScope !== undefined && verifyScope !== '' && !/^[a-z0-9][a-z0-9_-]{0,31}$/u.test(verifyScope)) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence verify scope`, 500);
  }
  const runId = optionalText('runId', 120);
  const mediaId = optionalText('mediaId', 120);
  const url = optionalText('url', 2_000);
  const note = optionalText('note', CHECKLIST_EVIDENCE_NOTE_MAX);
  const requireText = (value: string | undefined, field: string): string => {
    if (value === undefined || value.trim() === '') {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence record: ${field} is required for kind ${kind}`, 500);
    }
    return value;
  };
  if (kind === 'verify') {
    requireText(verifyScope, 'verifyScope');
    requireText(runId, 'runId');
  } else if (kind === 'capture') {
    requireText(mediaId, 'mediaId');
  } else if (kind === 'link') {
    const target = requireText(url, 'url');
    if (!/^https?:\/\//u.test(target)) {
      throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist evidence url`, 500);
    }
  } else if (kind === 'note') {
    requireText(note, 'note');
  }
  const parsed: TestChecklistEvidencePayload = {
    itemId,
    kind,
    ...(verifyScope === undefined ? {} : { verifyScope }),
    ...(runId === undefined ? {} : { runId }),
    ...(mediaId === undefined ? {} : { mediaId }),
    ...(url === undefined ? {} : { url }),
    ...(note === undefined ? {} : { note }),
    outcome,
    headSha,
    actor,
  };
  if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > CHECKLIST_EVENT_MAX_BYTES) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a checklist evidence record past ${CHECKLIST_EVENT_MAX_BYTES} bytes`, 500);
  }
  return parsed;
}

export function parseWaiverEvent(payload: unknown, jobId: string): TestChecklistWaiverPayload {
  const record = recordOf(payload);
  if (record === null) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist waiver record`, 500);
  const itemId = requiredString(record['itemId'], 'waiver.itemId', jobId);
  if (!CHECKLIST_ID.test(itemId)) throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist waiver item id`, 500);
  const decision = record['decision'];
  if (decision !== undefined && decision !== 'done') {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a checklist owner record with an unknown decision`, 500);
  }
  const reason = decision === 'done' && record['reason'] === ''
    ? ''
    : requiredString(record['reason'], 'waiver.reason', jobId).trim();
  if ([...reason].length > CHECKLIST_WAIVER_REASON_MAX || /\p{Cc}/u.test(reason)) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist waiver reason`, 500);
  }
  if (record['actor'] !== 'owner') throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a checklist waiver not written by the owner`, 500);
  const headRaw = record['headSha'];
  if (headRaw !== undefined && headRaw !== null && (typeof headRaw !== 'string' || !FULL_SHA.test(headRaw))) {
    throw new GameChecklistError('checklist_record_invalid', `job "${jobId}" has a malformed checklist waiver head`, 500);
  }
  return {
    itemId, reason, actor: 'owner',
    ...(headRaw === undefined ? {} : { headSha: headRaw as string | null }),
    ...(decision === 'done' ? { decision: 'done' as const } : {}),
  };
}

export interface ChecklistEventSet {
  readonly checklist: TestChecklistPayload;
  readonly evidence: readonly TestChecklistEvidencePayload[];
  readonly waivers: readonly TestChecklistWaiverPayload[];
  /** Per evidence event seq, to choose the newest per item. */
  readonly evidenceWithSeq?: readonly { readonly seq: number; readonly payload: TestChecklistEvidencePayload }[];
  readonly waiversWithSeq?: readonly { readonly seq: number; readonly payload: TestChecklistWaiverPayload }[];
}

export function evidenceDetail(payload: TestChecklistEvidencePayload): string {
  const pointer = payload.kind === 'verify'
    ? `verify:${payload.verifyScope ?? ''}${payload.runId === undefined ? '' : ` run ${payload.runId}`}`
    : payload.kind === 'capture'
      ? `capture ${payload.mediaId ?? ''}`.trim()
      : payload.kind === 'link'
        ? payload.url ?? 'link'
        : payload.kind === 'ci'
          ? 'CI'
          : payload.note ?? 'note';
  const suffix = payload.note !== undefined && payload.note !== '' && payload.kind !== 'note' ? ` — ${payload.note}` : '';
  return `${payload.outcome === 'passed' ? 'passed' : 'failed'}: ${shownText(pointer, 180)}${suffix === '' ? '' : shownText(suffix, 180)}`;
}

/** Turn a stored checklist plus its evidence/waiver events into the bounded
 * view every surface renders. Only the owner's own tick marks an owner check
 * passed; agent evidence never does. */
export function evaluateChecklist(
  events: ChecklistEventSet,
  options: { readonly headSha?: string | null } = {},
): TestChecklistView {
  const payload = events.checklist;
  const head = options.headSha !== undefined ? options.headSha : payload.headSha;
  const evidenceList = events.evidenceWithSeq ?? events.evidence.map((item, index) => ({ seq: index, payload: item }));
  const waiverList = events.waiversWithSeq ?? events.waivers.map((item, index) => ({ seq: index, payload: item }));
  const newestEvidence = new Map<string, { seq: number; payload: TestChecklistEvidencePayload }>();
  for (const entry of evidenceList) {
    const prior = newestEvidence.get(entry.payload.itemId);
    if (prior === undefined || entry.seq > prior.seq) newestEvidence.set(entry.payload.itemId, entry);
  }
  const newestWaiver = new Map<string, { seq: number; payload: TestChecklistWaiverPayload }>();
  for (const entry of waiverList) {
    const prior = newestWaiver.get(entry.payload.itemId);
    if (prior === undefined || entry.seq > prior.seq) newestWaiver.set(entry.payload.itemId, entry);
  }
  const agentItems: TestChecklistItemView[] = [];
  const ownerItems: TestChecklistItemView[] = [];
  for (const item of payload.items) {
    const evidence = newestEvidence.get(item.id)?.payload ?? null;
    const waiver = newestWaiver.get(item.id)?.payload ?? null;
    if (item.ownerOnly) {
      if (evidence !== null && (head === null || evidence.headSha === head)) {
        ownerItems.push({
          id: item.id, label: item.label, required: item.required, ownerOnly: true, evidence: item.evidence,
          state: 'failed', detail: 'an agent cannot tick an owner check — you decide or waive it',
        });
      } else if (waiver !== null && (head === null || waiver.headSha === head)) {
        // #749 review: a waiver or tick covers the head it was recorded for
        // only; one on the planned list (null head) covers that list, never a
        // reviewed commit the owner has not seen.
        ownerItems.push(waiver.decision === 'done'
          ? {
            id: item.id, label: item.label, required: item.required, ownerOnly: true, evidence: item.evidence,
            state: 'passed', detail: waiver.reason === '' ? 'checked by you' : `checked by you — ${shownText(waiver.reason, 180)}`,
          }
          : {
            id: item.id, label: item.label, required: item.required, ownerOnly: true, evidence: item.evidence,
            state: 'waived', detail: `waived by owner — ${shownText(waiver.reason, 180)}`,
          });
      } else {
        ownerItems.push({
          id: item.id, label: item.label, required: item.required, ownerOnly: true, evidence: item.evidence,
          state: payload.source === 'plan' ? 'planned' : 'pending',
          detail: waiver !== null
            ? waiver.headSha === undefined || waiver.headSha === null
              ? 'your waiver on the planned list does not cover a reviewed commit — tick or waive this commit'
              : 'your tick or waiver was for another commit — tick or waive this commit'
            : payload.source === 'plan' ? 'planned — you check this before merge' : 'waits for you',
        });
      }
      continue;
    }
    const expectedKind: TestChecklistEvidenceKind = item.evidence.startsWith('verify:')
      ? 'verify' : item.evidence as TestChecklistEvidenceKind;
    const expectedScope = item.verifyScope ?? (item.evidence.startsWith('verify:') ? item.evidence.slice('verify:'.length) : undefined);
    if (evidence === null) {
      agentItems.push({
        id: item.id, label: item.label, required: item.required, ownerOnly: false, evidence: item.evidence,
        state: payload.source === 'plan' ? 'planned' : 'missing',
        detail: payload.source === 'plan' ? 'planned' : (item.required ? 'no evidence recorded' : 'no evidence recorded (optional)'),
      });
      continue;
    }
    if (head !== null && evidence.headSha !== head) {
      agentItems.push({
        id: item.id, label: item.label, required: item.required, ownerOnly: false, evidence: item.evidence,
        state: 'stale', detail: `evidence was recorded at ${evidence.headSha.slice(0, 12)}; this review is at ${head.slice(0, 12)} — record fresh evidence for this commit`,
      });
      continue;
    }
    const kindOk = evidence.kind === expectedKind && (expectedKind !== 'verify' || evidence.verifyScope === expectedScope);
    if (!kindOk) {
      agentItems.push({
        id: item.id, label: item.label, required: item.required, ownerOnly: false, evidence: item.evidence,
        state: 'failed', detail: `evidence does not match this check's required evidence (${item.evidence})`,
      });
      continue;
    }
    agentItems.push({
      id: item.id, label: item.label, required: item.required, ownerOnly: false, evidence: item.evidence,
      state: evidence.outcome === 'passed' ? 'passed' : 'failed',
      detail: evidenceDetail(evidence),
    });
  }
  const counts: TestChecklistCountsView = {
    agentRequired: agentItems.filter((item) => item.required).length,
    agentPassed: agentItems.filter((item) => item.required && item.state === 'passed').length,
    agentFailed: agentItems.filter((item) => item.required && item.state === 'failed').length,
    agentMissing: agentItems.filter((item) => item.required && (item.state === 'missing' || item.state === 'stale')).length,
    ownerTotal: ownerItems.length,
    ownerWaived: ownerItems.filter((item) => item.state === 'waived').length,
    ownerDone: ownerItems.filter((item) => item.state === 'passed').length,
    ownerPending: ownerItems.filter((item) => item.state === 'pending' || item.state === 'planned').length,
  };
  const changed: TestChecklistChangedView = {
    title: payload.plannedChanged.title,
    goal: payload.plannedChanged.goal,
    planName: payload.plannedChanged.planName,
    verify: payload.plannedChanged.verify,
    requirementIds: payload.plannedChanged.requirementIds,
    areas: payload.areas.map((area) => ({ area: area.id, label: area.label, count: area.count, paths: area.paths })),
  };
  const blocked = agentItems.some((item) => item.required && item.state !== 'passed' && item.state !== 'planned') ||
    ownerItems.some((item) => item.state === 'failed');
  return {
    version: 1,
    source: payload.source,
    headSha: payload.headSha,
    changed,
    agentItems,
    ownerItems,
    counts,
    blocked,
  };
}

function payloadFromChecklistView(view: TestChecklistView): TestChecklistPayload {
  const item = (entry: TestChecklistItemView): TestChecklistItem => ({
    id: entry.id, label: entry.label, required: entry.required, ownerOnly: entry.ownerOnly,
    evidence: entry.evidence,
    ...(entry.evidence.startsWith('verify:')
      ? { verifyScope: entry.evidence.slice('verify:'.length) }
      : {}),
  });
  return {
    version: 1,
    source: view.source,
    headSha: view.headSha,
    plannedChanged: {
      title: view.changed.title,
      goal: view.changed.goal,
      planName: view.changed.planName,
      verify: view.changed.verify,
      requirementIds: view.changed.requirementIds,
    },
    areas: view.changed.areas.map((area) => ({ id: area.area, label: area.label, count: area.count, paths: area.paths })),
    items: [...view.agentItems, ...view.ownerItems].map(item),
  };
}

/** Re-evaluate a frozen checklist's item definitions and identity against
 * live evidence/waivers at the head being reviewed (issue #746): later
 * evidence at this head counts, evidence recorded for another head does not,
 * and the frozen item list itself stays what was frozen. */
export function reevaluateChecklistView(
  frozen: TestChecklistView,
  events: ChecklistEventSet,
  options: { readonly headSha?: string | null } = {},
): TestChecklistView {
  const headSha = options.headSha !== undefined ? options.headSha : frozen.headSha;
  return evaluateChecklist({
    checklist: payloadFromChecklistView(frozen),
    evidence: events.evidence,
    waivers: events.waivers,
    evidenceWithSeq: events.evidenceWithSeq,
    waiversWithSeq: events.waiversWithSeq,
  }, { headSha });
}

export interface ChecklistGateViolation {
  readonly itemId: string;
  readonly label: string;
  readonly reason: 'missing' | 'failed' | 'stale' | 'owner-ticked';
}

/** The host gate check: required agent items must be passed; an agent may
 * never tick an owner-only item. Optional and owner-only items never block. */
export function checklistGateViolations(view: TestChecklistView): readonly ChecklistGateViolation[] {
  const violations: ChecklistGateViolation[] = [];
  for (const item of view.agentItems) {
    if (!item.required) continue;
    if (item.state === 'passed' || item.state === 'planned') continue;
    const reason: ChecklistGateViolation['reason'] = item.state === 'failed' ? 'failed' : item.state === 'stale' ? 'stale' : 'missing';
    violations.push({ itemId: item.id, label: item.label, reason });
  }
  for (const item of view.ownerItems) {
    if (item.state === 'failed') violations.push({ itemId: item.id, label: item.label, reason: 'owner-ticked' });
  }
  return violations;
}

/** Parse the checklist events found for a job, newest checklist first; the
 * evidence and waiver records are ordered by ledger seq. */
export function checklistEventSetFromRecords(
  jobId: string,
  records: readonly EventRecord[],
  options: { readonly requireChecklist?: boolean } = {},
): ChecklistEventSet | null {
  const checklists = records.filter((event) => event.kind === JOB_TEST_CHECKLIST_EVENT).sort((left, right) => right.seq - left.seq);
  if (checklists.length === 0) {
    if (options.requireChecklist === true) {
      throw new GameChecklistError('checklist_missing', `job "${jobId}" has no test checklist record yet`, 409);
    }
    return null;
  }
  const checklistRecord = checklists[0]!;
  const checklist = parseChecklistEvent(checklistRecord.payload, jobId);
  const evidenceWithSeq: { seq: number; payload: TestChecklistEvidencePayload }[] = [];
  const waiversWithSeq: { seq: number; payload: TestChecklistWaiverPayload }[] = [];
  for (const event of records) {
    if (event.kind === JOB_TEST_CHECKLIST_EVIDENCE_EVENT) {
      evidenceWithSeq.push({ seq: event.seq, payload: parseEvidenceEvent(event.payload, jobId) });
    } else if (event.kind === JOB_TEST_CHECKLIST_WAIVER_EVENT) {
      waiversWithSeq.push({ seq: event.seq, payload: parseWaiverEvent(event.payload, jobId) });
    }
  }
  return {
    checklist,
    evidence: evidenceWithSeq.map((entry) => entry.payload),
    waivers: waiversWithSeq.map((entry) => entry.payload),
    evidenceWithSeq,
    waiversWithSeq,
  };
}

const CHECKLIST_HISTORY_PAGE = 256;
const CHECKLIST_HISTORY_MAX_PAGES = 16;

/** Read the newest checklist event separately from the bounded evidence /
 * waiver history (newest per item, paged so a long evidence history cannot
 * drop the checklist or an item's newest record). */
export function checklistEventSetFromLedger(
  ledger: { listJobEventsByKinds(jobId: string, kinds: readonly string[], opts?: { limit?: number; beforeSeq?: number }): readonly EventRecord[]; latestJobEvent(jobId: string, kind: string): EventRecord | null },
  jobId: string,
  options: { readonly requireChecklist?: boolean; readonly latest?: EventRecord | null } = {},
): ChecklistEventSet | null {
  const latest = options.latest !== undefined ? options.latest : ledger.latestJobEvent(jobId, JOB_TEST_CHECKLIST_EVENT);
  if (latest === null) {
    if (options.requireChecklist === true) {
      throw new GameChecklistError('checklist_missing', `job "${jobId}" has no test checklist record yet`, 409);
    }
    return null;
  }
  const checklist = parseChecklistEvent(latest.payload, jobId);
  const { newestEvidence, newestWaiver } = newestChecklistRecords(
    ledger, jobId,
    checklist.items.map((item) => item.id),
    checklist.items.filter((item) => item.ownerOnly).map((item) => item.id),
  );
  const evidenceWithSeq = [...newestEvidence.values()].sort((left, right) => left.seq - right.seq);
  const waiversWithSeq = [...newestWaiver.values()].sort((left, right) => left.seq - right.seq);
  return {
    checklist,
    evidence: evidenceWithSeq.map((entry) => entry.payload),
    waivers: waiversWithSeq.map((entry) => entry.payload),
    evidenceWithSeq,
    waiversWithSeq,
  };
}

/** The newest evidence per item and newest waiver per item, read newest
 * first in bounded pages until every named item has its newest record (or
 * the history ends). */
export function newestChecklistRecords(
  ledger: { listJobEventsByKinds(jobId: string, kinds: readonly string[], opts?: { limit?: number; beforeSeq?: number }): readonly EventRecord[] },
  jobId: string,
  evidenceItemIds: readonly string[],
  waiverItemIds: readonly string[] = [],
): {
  readonly newestEvidence: ReadonlyMap<string, { readonly seq: number; readonly payload: TestChecklistEvidencePayload }>;
  readonly newestWaiver: ReadonlyMap<string, { readonly seq: number; readonly payload: TestChecklistWaiverPayload }>;
} {
  const neededEvidence = new Set(evidenceItemIds);
  const neededWaiver = new Set(waiverItemIds);
  const newestEvidence = new Map<string, { seq: number; payload: TestChecklistEvidencePayload }>();
  const newestWaiver = new Map<string, { seq: number; payload: TestChecklistWaiverPayload }>();
  let beforeSeq: number | undefined;
  for (let page = 0; page < CHECKLIST_HISTORY_MAX_PAGES; page += 1) {
    const records = ledger.listJobEventsByKinds(jobId, [
      JOB_TEST_CHECKLIST_EVIDENCE_EVENT, JOB_TEST_CHECKLIST_WAIVER_EVENT,
    ], { limit: CHECKLIST_HISTORY_PAGE, ...(beforeSeq === undefined ? {} : { beforeSeq }) });
    if (records.length === 0) break;
    for (const event of records) {
      if (event.kind === JOB_TEST_CHECKLIST_EVIDENCE_EVENT) {
        const payload = parseEvidenceEvent(event.payload, jobId);
        if (!newestEvidence.has(payload.itemId)) newestEvidence.set(payload.itemId, { seq: event.seq, payload });
      } else if (event.kind === JOB_TEST_CHECKLIST_WAIVER_EVENT) {
        const payload = parseWaiverEvent(event.payload, jobId);
        if (!newestWaiver.has(payload.itemId)) newestWaiver.set(payload.itemId, { seq: event.seq, payload });
      }
    }
    const complete = [...neededEvidence].every((id) => newestEvidence.has(id)) &&
      [...neededWaiver].every((id) => newestWaiver.has(id));
    if (complete || records.length < CHECKLIST_HISTORY_PAGE) break;
    beforeSeq = records.at(-1)!.seq;
  }
  return { newestEvidence, newestWaiver };
}

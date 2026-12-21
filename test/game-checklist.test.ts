import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createJobTokenAuthority, jobTokenRouteGate } from '../src/job-token.js';
import { EventBus } from '../src/events/bus.js';
import { gameRepoLookup } from '../src/game-dev.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BoardEngine } from '../src/board/engine.js';
import { createBoardServer } from '../src/board/server.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { TranscriptService } from '../src/transcripts/service.js';
import { createVerificationServer, LANE_TOKEN_HEADER } from '../src/verify/server.js';
import { parseWorktreeManifest, loadWorktreeManifest, type WorktreeManifest } from '../src/worktrees/manifest.js';
import {
  CHECKLIST_EVENT_MAX_BYTES,
  CHECKLIST_RENDER_MAX_BYTES,
  GAME_CHECKLIST_RESOURCE_FILE,
  GAME_CHECKLIST_RESOURCE_SHA256,
  JOB_TEST_CHECKLIST_EVENT,
  JOB_TEST_CHECKLIST_EVIDENCE_EVENT,
  JOB_TEST_CHECKLIST_WAIVER_EVENT,
  checklistEventSetFromLedger,
  testCheckMatches,
  checklistGateViolations,
  deriveFrozenChecklist,
  evaluateChecklist,
  loadGameChecklistResource,
  parseGameChecklistResource,
  plannedChecklist,
  plannedChecklistSeed,
  reevaluateChecklistView,
  type TestChecklistPayload,
  type TestChecklistView,
} from '../src/game/checklist.js';
import { bindHostChecklistEvidence, recordChecklistEvidence, recordChecklistOwnerDone, recordChecklistWaiver } from '../src/game/checklist-actions.js';
import { renderChecklistText, renderChecklistSummary } from '../src/game/checklist-render.js';
import {
  CHECKLIST_SECTION_BEGIN,
  CHECKLIST_SECTION_END,
  renderChecklistPrSection,
  spliceChecklistSection,
  stripHostSections,
} from '../src/game/pr-section.js';
import { GAME_TEST_CHECKLIST_RULE } from '../src/dispatch/worker-rules.js';
import { DispatchService, renderMinionBriefing } from '../src/dispatch/service.js';
import type { AgentHandle } from '../src/runtime/types.js';
import { storeMedia } from '../src/media/store.js';
import { minimalPng } from './helpers/images.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

const TOKEN = 'game-checklist-token';
const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const dirs: string[] = [];
const repos: FixtureRepo[] = [];
const closers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (closers.length > 0) await closers.pop()!();
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function openLedger(): { ledger: LedgerApi; db: LedgerDb; dir: string } {
  const dir = tempDir('gru-game-checklist-db-');
  const db = new LedgerDb(dir);
  closers.push(async () => { db.close(); });
  return { ledger: new LedgerApi(db.handle, { bus: new EventBus() }), db, dir };
}

const MANIFEST = [
  '[verify]',
  'full = "npm test"',
  '[[test_check]]',
  'id = "combat"',
  'label = "Combat rules"',
  'paths = ["src/sim/**"]',
  'evidence = "verify:full"',
  '[[test_check]]',
  'id = "look"',
  'label = "Look at real frames"',
  'paths = ["assets/**"]',
  'owner_only = true',
  'required = false',
  'evidence = "note"',
  '[[test_check]]',
  'id = "audio-glue"',
  'label = "Audio triggers"',
  'paths = ["audio/**"]',
  'required = false',
  'evidence = "link"',
].join('\n');

function manifest(): WorktreeManifest {
  return parseWorktreeManifest(MANIFEST);
}

function completedRun(ledger: LedgerApi, jobId: string, input: {
  readonly scope?: string; readonly ok?: boolean; readonly runId?: string; readonly sha?: string;
  readonly dirty?: boolean; readonly laneMoved?: boolean;
}): void {
  ledger.appendCustomEvent({
    kind: 'verification.completed', jobId,
    payload: {
      sha: input.sha ?? HEAD, scope: input.scope ?? 'full', command: 'npm test', ok: input.ok ?? true,
      exit_code: input.ok === false ? 1 : 0, timed_out: false, tracked_dirty: input.dirty ?? false,
      run_id: input.runId ?? 'run-1', output_bytes: 3, output_sha256: 'f'.repeat(64), output_tail: 'ok',
      lane_moved: input.laneMoved ?? false,
    },
  });
}

function frozenPayload(overrides: Partial<TestChecklistPayload> = {}): TestChecklistPayload {
  return {
    version: 1,
    source: 'review',
    headSha: HEAD,
    plannedChanged: { title: 'Combat', goal: 'Hit harder', planName: 'Sample', verify: ['npm test'], requirementIds: ['R1'] },
    areas: [{ id: 'sim-logic', label: 'Simulation and logic', count: 1, paths: ['src/sim/tick.ts'] }],
    items: [
      { id: 'combat', label: 'Combat rules', required: true, ownerOnly: false, evidence: 'verify:full', verifyScope: 'full' },
      { id: 'ci-check', label: 'CI builds', required: true, ownerOnly: false, evidence: 'ci' },
      { id: 'opt', label: 'Optional note', required: false, ownerOnly: false, evidence: 'note' },
      { id: 'look', label: 'Look at frames', required: true, ownerOnly: true, evidence: 'note' },
    ],
    ...overrides,
  };
}

describe('game test checklist resource and derivation (#746)', () => {
  it('pins and validates the versioned generic resource', () => {
    const bytes = readFileSync(GAME_CHECKLIST_RESOURCE_FILE, 'utf8');
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(GAME_CHECKLIST_RESOURCE_SHA256);
    const resource = loadGameChecklistResource();
    expect(resource.version).toBe(1);
    expect(resource.areas.map((area) => area.id)).toEqual(['sim-logic', 'input', 'saves-state', 'audio', 'balance-config', 'ui-frames', 'text']);
    expect(resource.items.map((item) => item.id).sort()).toEqual(['gc-full-check', 'gc-listen', 'gc-look-frames', 'gc-playtest-feel']);
    expect(() => parseGameChecklistResource('{')).toThrow(/malformed JSON/u);
    expect(() => parseGameChecklistResource(JSON.stringify({ ...JSON.parse(bytes), version: 2 }))).toThrow(/version must be 1/u);
    const duplicate = JSON.parse(bytes) as { areas: unknown[] };
    duplicate.areas.push((duplicate.areas[0] as Record<string, unknown>));
    expect(() => parseGameChecklistResource(JSON.stringify(duplicate))).toThrow(/invalid or duplicated/u);
  });

  it('returns null for software before touching the resource, and plans repo + generic items deterministically for game', () => {
    const unreadable = new Proxy({}, { get: () => { throw new Error('software mode read the checklist resource'); } });
    const seed = plannedChecklistSeed({ title: 'Fix jump', briefing: 'not json' });
    expect(plannedChecklist({ mode: 'software', manifest: null, seed, resource: unreadable as never })).toBeNull();
    const briefing = JSON.stringify({
      plan: { name: 'Sample Plan', requirements: [{ id: 'R1', text: 'One' }, { id: 'R2', text: 'Two' }] },
      heist: {
        title: 'Jump tuning', goal: { text: 'Jump feels fair' },
        verification: [{ text: 'Run the tests' }],
        acceptance: [{ requirementIds: ['R1'] }],
      },
    });
    const planSeed = plannedChecklistSeed({ title: 'ignored', briefing });
    expect(planSeed).toEqual({
      title: 'Jump tuning', goal: 'Jump feels fair', planName: 'Sample Plan', verify: ['Run the tests'], requirementIds: ['R1'],
    });
    const planned = plannedChecklist({ mode: 'game', manifest: manifest(), seed: planSeed })!;
    expect(planned.source).toBe('plan');
    expect(planned.headSha).toBeNull();
    expect(planned.items.map((item) => item.id)).toEqual(['audio-glue', 'combat', 'look', 'gc-full-check', 'gc-listen', 'gc-look-frames', 'gc-playtest-feel']);
    expect(planned.items.find((item) => item.id === 'combat')).toMatchObject({ required: true, ownerOnly: false, verifyScope: 'full' });
    // Repo items override a generic id; repo items sort by id, then generic by id.
    const override = plannedChecklist({
      mode: 'game',
      manifest: parseWorktreeManifest('[[test_check]]\nid = "gc-full-check"\nlabel = "Custom full check"\npaths = ["**"]\nevidence = "ci"\n'),
      seed,
    })!;
    expect(override.items.find((item) => item.id === 'gc-full-check')).toMatchObject({ label: 'Custom full check' });
    expect(override.items.filter((item) => item.id === 'gc-full-check')).toHaveLength(1);
    // 64 repo items plus the generic defaults cap at 64, keep the required
    // generic full check, and still fit the 16 KiB event bound after label
    // bounding — a valid manifest never breaks the board snapshot.
    const manyToml = Array.from({ length: 64 }, (_unused, index) =>
      `[[test_check]]\nid = "item-${String(index).padStart(2, '0')}"\nlabel = "${'x'.repeat(120)}"\npaths = ["src/sim/**"]\nevidence = "note"\n`,
    ).join('');
    const many = plannedChecklist({ mode: 'game', manifest: parseWorktreeManifest(manyToml), seed: planSeed })!;
    expect(many.items).toHaveLength(64);
    expect(many.items.some((item) => item.id === 'gc-full-check')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(many), 'utf8')).toBeLessThanOrEqual(CHECKLIST_EVENT_MAX_BYTES);
  });

  it('derives the frozen checklist from changed files, drops unmatched repo items and keeps applicable generic items', () => {
    const seed = plannedChecklistSeed({ title: 'Mix', briefing: '' });
    const resource = new Proxy({}, { get: () => { throw new Error('software mode read the checklist resource'); } });
    expect(deriveFrozenChecklist({
      mode: 'software', manifest: manifest(), changedFiles: ['src/sim/tick.ts'], seed, headSha: HEAD, resource: resource as never,
    })).toBeNull();
    const frozen = deriveFrozenChecklist({
      mode: 'game', manifest: manifest(), changedFiles: ['src/sim/tick.ts', 'audio/music.ogg', 'docs/readme.md', 'assets/hero.png', 'src/sim/tick.ts'],
      seed, headSha: HEAD,
    })!;
    expect(frozen.source).toBe('review');
    expect(frozen.headSha).toBe(HEAD);
    // audio-glue matches audio/**; look matches assets/**; combat matches src/sim/**.
    expect(frozen.items.map((item) => item.id)).toEqual(['audio-glue', 'combat', 'look', 'gc-full-check', 'gc-listen', 'gc-look-frames', 'gc-playtest-feel']);
    expect(frozen.areas.map((area) => [area.id, area.count])).toEqual([
      ['sim-logic', 1], ['audio', 1], ['ui-frames', 1], ['text', 1],
    ]);
    expect(frozen.areas.find((area) => area.id === 'sim-logic')?.paths).toEqual(['src/sim/tick.ts']);
    const dropped = deriveFrozenChecklist({
      mode: 'game', manifest: manifest(), changedFiles: ['README.md'], seed, headSha: HEAD,
    })!;
    // A docs-only change needs the full check, not real frames: text areas
    // no longer trigger the look-at-frames owner check.
    expect(dropped.items.map((item) => item.id)).toEqual(['gc-full-check']);
    expect(() => deriveFrozenChecklist({ mode: 'game', manifest: manifest(), changedFiles: ['x'], seed, headSha: 'nope' }))
      .toThrow(/full commit sha/u);
  });

  it('classifies engine projects without a web layout: Godot, Unity and Unreal changes get their owner checks, a dependency bump does not', () => {
    const seed = plannedChecklistSeed({ title: 'Engines', briefing: '' });
    const empty = parseWorktreeManifest('');
    const frozen = (changedFiles: readonly string[]): TestChecklistPayload =>
      deriveFrozenChecklist({ mode: 'game', manifest: empty, changedFiles, seed, headSha: HEAD })!;
    const areaOf = (path: string): string => frozen([path]).areas[0]!.id;
    const owners = (changedFiles: readonly string[]): readonly string[] =>
      frozen(changedFiles).items.filter((item) => item.ownerOnly).map((item) => item.id);
    // Godot: scenes and GDScript are gameplay, wherever they live.
    expect(areaOf('scenes/level1.tscn')).toBe('sim-logic');
    expect(areaOf('scripts/player.gd')).toBe('sim-logic');
    expect(owners(['scripts/player.gd'])).toEqual(['gc-look-frames', 'gc-playtest-feel']);
    expect(areaOf('project.godot')).toBe('balance-config');
    // Unity: C# scripts, scenes and prefabs under Assets/ (case-sensitive).
    expect(areaOf('Assets/Scripts/Player.cs')).toBe('sim-logic');
    expect(areaOf('Assets/Scenes/Main.unity')).toBe('sim-logic');
    expect(areaOf('Assets/Prefabs/Enemy.prefab')).toBe('sim-logic');
    expect(areaOf('Assets/Audio/hit.wav')).toBe('audio');
    expect(areaOf('Assets/Input/Controls.inputactions')).toBe('input');
    // Unreal: C++ under Source/, maps and content.
    expect(areaOf('Source/Game/PlayerCharacter.cpp')).toBe('sim-logic');
    expect(areaOf('Content/Maps/Arena.umap')).toBe('sim-logic');
    // Audio under assets/ is audio, not frames; data under assets/ is config.
    expect(areaOf('assets/audio/hit.ogg')).toBe('audio');
    expect(areaOf('assets/data/enemies.json')).toBe('balance-config');
    expect(areaOf('assets/sprites/hero.png')).toBe('ui-frames');
    // A screenshot in the docs is text, not frames.
    expect(areaOf('docs/shots/menu.png')).toBe('text');
    // No catch-all json/toml/state globs: a dependency bump or a file whose
    // name merely contains "state" or "save" asks for no playtest.
    expect(frozen(['package.json', 'package-lock.json', 'Cargo.toml']).areas.map((area) => area.id)).toEqual(['other']);
    expect(owners(['package.json', 'package-lock.json', 'Cargo.toml'])).toEqual([]);
    expect(areaOf('src/net/useState.ts')).toBe('other');
    expect(areaOf('src/autosave-banner.ts')).toBe('other');
    // The frames check names no one device.
    const look = loadGameChecklistResource().items.find((item) => item.id === 'gc-look-frames')!;
    expect(look.label).toBe('Look at real frames on your target devices');
    expect(look.label).not.toMatch(/Steam Deck/u);
  });
});

describe('game test checklist evidence, waivers, rendering and gate (#746)', () => {
  it('evaluates missing/passed/failed/stale evidence, refuses agent-ticks on owner checks, and never treats a waiver as passed', () => {
    const payload = frozenPayload();
    const base = evaluateChecklist({ checklist: payload, evidence: [], waivers: [] });
    expect(base.agentItems.map((item) => [item.id, item.state])).toEqual([
      ['combat', 'missing'], ['ci-check', 'missing'], ['opt', 'missing'],
    ]);
    expect(base.ownerItems).toEqual([expect.objectContaining({ id: 'look', state: 'pending' })]);
    expect(checklistGateViolations(base).map((violation) => [violation.itemId, violation.reason])).toEqual([
      ['combat', 'missing'], ['ci-check', 'missing'],
    ]);

    const passed = evaluateChecklist({
      checklist: payload,
      evidence: [
        { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-1', outcome: 'passed', headSha: HEAD, actor: 'worker' },
        { itemId: 'ci-check', kind: 'ci', outcome: 'passed', headSha: HEAD, actor: 'worker' },
      ],
      waivers: [{ itemId: 'look', reason: 'Owner watched the clip', actor: 'owner', headSha: HEAD }],
    });
    expect(passed.agentItems.map((item) => item.state)).toEqual(['passed', 'passed', 'missing']);
    expect(passed.ownerItems[0]).toMatchObject({ id: 'look', state: 'waived', detail: 'waived by owner — Owner watched the clip' });
    // Optional missing never blocks; owner-only never blocks and never reads as passed.
    expect(checklistGateViolations(passed)).toEqual([]);
    expect(passed.ownerItems[0]?.detail).not.toMatch(/\bpassed\b/u);

    const stale = evaluateChecklist({
      checklist: payload,
      evidence: [{ itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-old', outcome: 'passed', headSha: OTHER_HEAD, actor: 'worker' }],
      waivers: [],
    });
    expect(stale.agentItems.find((item) => item.id === 'combat')).toMatchObject({ state: 'stale' });
    const failed = evaluateChecklist({
      checklist: payload,
      evidence: [
        { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-1', outcome: 'failed', headSha: HEAD, actor: 'worker' },
        { itemId: 'ci-check', kind: 'ci', outcome: 'passed', headSha: HEAD, actor: 'worker' },
      ],
      waivers: [],
    });
    expect(checklistGateViolations(failed).map((violation) => [violation.itemId, violation.reason])).toEqual([['combat', 'failed']]);
    const ticked = evaluateChecklist({
      checklist: payload,
      evidence: [
        { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-1', outcome: 'passed', headSha: HEAD, actor: 'worker' },
        { itemId: 'ci-check', kind: 'ci', outcome: 'passed', headSha: HEAD, actor: 'worker' },
        { itemId: 'look', kind: 'note', note: 'agent says looks fine', outcome: 'passed', headSha: HEAD, actor: 'worker' },
      ],
      waivers: [],
    });
    expect(checklistGateViolations(ticked).map((violation) => [violation.itemId, violation.reason])).toEqual([['look', 'owner-ticked']]);
  });

  it('keeps the newest evidence by sequence (newer fail does not lose to older pass), counts required only, and re-evaluates post-freeze evidence at the reviewed head', () => {
    const payload = frozenPayload({
      items: [
        { id: 'combat', label: 'Combat', required: true, ownerOnly: false, evidence: 'verify:full' },
        { id: 'extra', label: 'Extra', required: false, ownerOnly: false, evidence: 'note' },
        { id: 'look', label: 'Look', required: true, ownerOnly: true, evidence: 'note' },
      ],
    });
    const newestFails = evaluateChecklist({
      checklist: payload,
      evidence: [],
      waivers: [],
      evidenceWithSeq: [
        { seq: 2, payload: { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'new', outcome: 'failed', headSha: HEAD, actor: 'worker' } },
        { seq: 1, payload: { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'old', outcome: 'passed', headSha: HEAD, actor: 'worker' } },
        { seq: 3, payload: { itemId: 'extra', kind: 'note', note: 'optional pass', outcome: 'passed', headSha: HEAD, actor: 'worker' } },
      ],
    });
    expect(newestFails.agentItems.find((item) => item.id === 'combat')).toMatchObject({ state: 'failed', detail: 'failed: verify:full run new' });
    // Optional passes never inflate the required counts.
    expect(newestFails.counts).toMatchObject({ agentRequired: 1, agentPassed: 0, agentFailed: 1 });
    // A frozen view re-evaluated later sees same-head and next-head evidence.
    const frozenView = evaluateChecklist({ checklist: payload, evidence: [], waivers: [] });
    const later = reevaluateChecklistView(frozenView, {
      checklist: payload,
      evidence: [],
      waivers: [],
      evidenceWithSeq: [
        { seq: 5, payload: { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'fixed', outcome: 'passed', headSha: HEAD, actor: 'worker' } },
      ],
    });
    expect(later.agentItems.find((item) => item.id === 'combat')).toMatchObject({ state: 'passed', detail: 'passed: verify:full run fixed' });
    const nextHead = 'd'.repeat(40);
    const atNextHead = reevaluateChecklistView(frozenView, {
      checklist: payload,
      evidence: [],
      waivers: [],
      evidenceWithSeq: [
        { seq: 5, payload: { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'fixed', outcome: 'passed', headSha: HEAD, actor: 'worker' } },
      ],
    }, { headSha: nextHead });
    expect(atNextHead.agentItems.find((item) => item.id === 'combat')).toMatchObject({ state: 'stale' });
  });

  it('pages past 256 evidence events to find the checklist and newest record', () => {
    const { ledger } = openLedger();
    const jobId = 'job-many';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Many', briefing: 'x' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: frozenPayload() });
    for (let index = 0; index < 300; index += 1) {
      ledger.appendCustomEvent({
        kind: JOB_TEST_CHECKLIST_EVIDENCE_EVENT, jobId,
        payload: { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: `run-${String(index)}`, outcome: 'passed', headSha: HEAD, actor: 'worker' },
      });
    }
    const events = checklistEventSetFromLedger(ledger, jobId);
    expect(events).not.toBeNull();
    expect(events!.checklist.source).toBe('review');
    expect(events!.evidenceWithSeq!.at(-1)?.payload).toMatchObject({ runId: 'run-299' });
    expect(evaluateChecklist(events!).agentItems.find((item) => item.id === 'combat')).toMatchObject({ state: 'passed', detail: 'passed: verify:full run run-299' });
  });

  it('records verify/CI/capture/link evidence only from real bound records and refuses stale, wrong-head or owner items', () => {
    const { ledger } = openLedger();
    const jobId = 'job-game';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix combo' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: frozenPayload() });
    const job = { id: jobId, repo: 'game-fixture', prUrl: null };
    const jobScopes: string[] = [];
    completedRun(ledger, jobId, { ok: true, runId: 'run-clean' });
    const verifyResult = recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes, headSha: HEAD, itemId: 'combat',
    });
    expect(verifyResult.payload).toMatchObject({ itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-clean', outcome: 'passed', headSha: HEAD });

    // A newer dirty run supersedes the clean one and refuses evidence.
    completedRun(ledger, jobId, { ok: true, runId: 'run-dirty', dirty: true, sha: HEAD });
    expect(() => recordChecklistEvidence({ ledger, job, manifest: manifest(), jobScopes, headSha: HEAD, itemId: 'combat' }))
      .toThrow(expect.objectContaining({ code: 'evidence_unbound' }));
    // A different head is not a stale-head refusal: evidence may be recorded
    // for any lane head, and without a bound run at that head it refuses as
    // unbound rather than pointing at the old freeze.
    expect(() => recordChecklistEvidence({ ledger, job, manifest: manifest(), jobScopes, headSha: OTHER_HEAD, itemId: 'combat' }))
      .toThrow(expect.objectContaining({ code: 'evidence_unbound' }));
    expect(() => recordChecklistEvidence({ ledger, job, manifest: manifest(), jobScopes, headSha: HEAD, itemId: 'nope' }))
      .toThrow(expect.objectContaining({ code: 'checklist_unknown_item' }));
    expect(() => recordChecklistEvidence({ ledger, job, manifest: manifest(), jobScopes, headSha: HEAD, itemId: 'look' }))
      .toThrow(expect.objectContaining({ code: 'owner_only_item' }));
    expect(() => recordChecklistEvidence({
      ledger, job, manifest: parseWorktreeManifest(''), jobScopes, headSha: HEAD, itemId: 'combat',
    })).toThrow(expect.objectContaining({ code: 'verify_scope_undeclared' }));

    // CI evidence from a real branch-state observation at this head.
    ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId,
      payload: {
        repo: 'acme/game-fixture', pr_number: 4, sha: HEAD,
        ci: { sha: HEAD, status: 'green', runs: [{ name: 'CI', url: 'https://example.invalid/run/1' }] },
      },
    });
    expect(recordChecklistEvidence({
      ledger, job: { ...job, prUrl: 'https://github.com/acme/game-fixture/pull/4' },
      manifest: manifest(), jobScopes, headSha: HEAD, itemId: 'ci-check',
    }).payload).toMatchObject({ kind: 'ci', outcome: 'passed' });

  });

  it('binds capture, link and note evidence, and refuses bad links and unbound captures', () => {
    const { ledger, dir } = openLedger();
    const jobId = 'job-game-2';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix audio' });
    const payload = frozenPayload({
      items: [
        { id: 'capture', label: 'Capture frame', required: true, ownerOnly: false, evidence: 'capture' },
        { id: 'link', label: 'Clip link', required: false, ownerOnly: false, evidence: 'link' },
        { id: 'note', label: 'Note check', required: false, ownerOnly: false, evidence: 'note' },
      ],
    });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload });
    const job = { id: jobId, repo: 'game-fixture', prUrl: null };
    const media = storeMedia({ dataDir: dir, ledger, jobId, headSha: HEAD, caption: 'frame', role: 'after', bytes: minimalPng() });
    expect(recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: HEAD, itemId: 'capture', mediaId: media.id,
    }).payload).toMatchObject({ kind: 'capture', mediaId: media.id, outcome: 'passed' });
    storeMedia({ dataDir: dir, ledger, jobId: 'other-job', headSha: OTHER_HEAD, caption: 'other', role: 'after', bytes: minimalPng() });
    const other = ledger.listJobEvents('other-job').find((event) => event.kind === 'media.captured')!;
    const otherId = (other.payload as { id: string }).id;
    expect(() => recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: HEAD, itemId: 'capture', mediaId: otherId,
    })).toThrow(expect.objectContaining({ code: 'evidence_unbound' }));
    expect(() => recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: HEAD, itemId: 'link', url: 'ftp://example.invalid/x',
    })).toThrow(expect.objectContaining({ code: 'bad_request' }));
    expect(recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: HEAD, itemId: 'link', url: 'https://example.invalid/clip', note: 'clip',
    }).payload).toMatchObject({ kind: 'link', url: 'https://example.invalid/clip', outcome: 'passed' });
    expect(recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: HEAD, itemId: 'note', note: 'Manual read-through done',
    }).payload).toMatchObject({ kind: 'note', note: 'Manual read-through done', outcome: 'passed' });
    const noteView = evaluateChecklist({
      checklist: payload,
      evidence: [{ itemId: 'note', kind: 'note', note: 'Manual read-through done', outcome: 'passed', headSha: HEAD, actor: 'worker' }],
      waivers: [],
    });
    expect(noteView.agentItems.find((item) => item.id === 'note')?.detail).toBe('passed: Manual read-through done');
  });

  it('binds ci and verify evidence from the recorded runs itself, once per outcome, and never for owner or note checks', () => {
    const { ledger } = openLedger();
    const jobId = 'job-host-bind';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix combo' });
    const payload = frozenPayload();
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload });
    const job = { id: jobId, repo: 'game-fixture', prUrl: null };
    // Nothing recorded at this head yet: the host records nothing.
    expect(bindHostChecklistEvidence({ ledger, job, headSha: HEAD, items: payload.items })).toEqual([]);
    completedRun(ledger, jobId, { ok: true, runId: 'run-1' });
    const first = bindHostChecklistEvidence({ ledger, job, headSha: HEAD, items: payload.items });
    expect(first).toEqual([
      { itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-1', outcome: 'passed', headSha: HEAD, actor: 'host' },
      // No CI is recorded and no PR exists: the clean full run is the full check.
      { itemId: 'ci-check', kind: 'ci', runId: 'run-1', outcome: 'passed', headSha: HEAD, actor: 'host' },
    ]);
    // The same facts again record nothing new.
    expect(bindHostChecklistEvidence({ ledger, job, headSha: HEAD, items: payload.items })).toEqual([]);
    let view = evaluateChecklist(checklistEventSetFromLedger(ledger, jobId)!);
    expect(view.agentItems.filter((item) => item.required).map((item) => [item.id, item.state])).toEqual([
      ['combat', 'passed'], ['ci-check', 'passed'],
    ]);
    expect(checklistGateViolations(view)).toEqual([]);
    // A newer failed run at the same head governs.
    completedRun(ledger, jobId, { ok: false, runId: 'run-2' });
    expect(bindHostChecklistEvidence({ ledger, job, headSha: HEAD, items: payload.items }).map((entry) => [entry.itemId, entry.outcome]))
      .toEqual([['combat', 'failed'], ['ci-check', 'failed']]);
    view = evaluateChecklist(checklistEventSetFromLedger(ledger, jobId)!);
    expect(view.agentItems.find((item) => item.id === 'combat')?.state).toBe('failed');
    // A recorded CI result at the head wins over the full run for a ci check.
    ledger.setJobPr(jobId, 'https://github.com/acme/game-fixture/pull/4');
    ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId,
      payload: { repo: 'acme/game-fixture', pr_number: 4, sha: HEAD, ci: { sha: HEAD, status: 'green', runs: [{ name: 'CI', url: 'https://example.invalid/run/1' }] } },
    });
    expect(bindHostChecklistEvidence({
      ledger, job: { ...job, prUrl: 'https://github.com/acme/game-fixture/pull/4' }, headSha: HEAD, items: payload.items,
    })).toEqual([{ itemId: 'ci-check', kind: 'ci', outcome: 'passed', headSha: HEAD, actor: 'host' }]);
    // Another head with no run: nothing, and the owner and note checks never.
    expect(bindHostChecklistEvidence({ ledger, job, headSha: OTHER_HEAD, items: payload.items })).toEqual([]);
    const kinds = ledger.listJobEvents(jobId, { kinds: [JOB_TEST_CHECKLIST_EVIDENCE_EVENT] })
      .map((event) => (event.payload as { itemId: string }).itemId);
    expect(kinds).not.toContain('look');
    expect(kinds).not.toContain('opt');
  });

  it('freezes gc-full-check as optional, saying so, when the repository declares neither CI nor a full verify scope', () => {
    const seed = plannedChecklistSeed({ title: 'No CI', briefing: '' });
    const resource = loadGameChecklistResource();
    const fullCheck = (payload: TestChecklistPayload) => payload.items.find((item) => item.id === 'gc-full-check')!;
    const declared = deriveFrozenChecklist({
      mode: 'game', manifest: parseWorktreeManifest(''), changedFiles: ['src/sim/tick.ts'], seed, headSha: HEAD,
    })!;
    // The label names what binds it: CI, or the scope named full.
    expect(resource.items.find((item) => item.id === 'gc-full-check')?.label)
      .toBe('The repository\'s full check (CI, or [verify] full) passed for this commit');
    expect(fullCheck(declared)).toMatchObject({ required: true, label: 'The repository\'s full check (CI, or [verify] full) passed for this commit' });
    const none = deriveFrozenChecklist({
      mode: 'game', manifest: parseWorktreeManifest(''), changedFiles: ['src/sim/tick.ts'], seed, headSha: HEAD, fullCheck: 'none',
    })!;
    expect(fullCheck(none)).toMatchObject({
      required: false,
      label: 'The repository\'s full check (CI, or [verify] full) passed for this commit — no full check declared',
    });
    const view = evaluateChecklist({ checklist: none, evidence: [], waivers: [] });
    expect(checklistGateViolations(view)).toEqual([]);
    expect(view.agentItems.find((item) => item.id === 'gc-full-check')?.detail).toBe('no evidence recorded (optional)');
    // A repository's own gc-full-check item is the repository's to define.
    const own = deriveFrozenChecklist({
      mode: 'game',
      manifest: parseWorktreeManifest('[[test_check]]\nid = "gc-full-check"\nlabel = "Our full check"\npaths = ["**"]\nevidence = "note"\n'),
      changedFiles: ['src/sim/tick.ts'], seed, headSha: HEAD, fullCheck: 'none',
    })!;
    expect(fullCheck(own)).toMatchObject({ required: true, label: 'Our full check' });
  });

  it('records a fix round\'s evidence for a check its new paths add, which the last frozen checklist does not list yet', () => {
    const { ledger } = openLedger();
    const jobId = 'job-fix-round';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix combat' });
    // Round 1 froze H1, which touched only src/sim/**: the repo's audio-glue
    // check (audio/**) and the generic owner checks for audio are not listed.
    const round1 = deriveFrozenChecklist({
      mode: 'game', manifest: manifest(), changedFiles: ['src/sim/tick.ts'],
      seed: plannedChecklistSeed({ title: 'Combat', briefing: '' }), headSha: HEAD,
    })!;
    expect(round1.items.map((item) => item.id)).not.toContain('audio-glue');
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: round1 });
    const job = { id: jobId, repo: 'game-fixture', prUrl: null };
    // The fix commit H2 also touches audio/**: the minion records audio-glue
    // at H2 before round 2 freezes, so that round can pass.
    const recorded = recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: OTHER_HEAD, itemId: 'audio-glue', url: 'https://example.invalid/mix',
    });
    expect(recorded.payload).toMatchObject({ itemId: 'audio-glue', kind: 'link', outcome: 'passed', headSha: OTHER_HEAD });
    const round2 = deriveFrozenChecklist({
      mode: 'game', manifest: manifest(), changedFiles: ['src/sim/tick.ts', 'audio/mix.ogg'],
      seed: plannedChecklistSeed({ title: 'Combat', briefing: '' }), headSha: OTHER_HEAD,
    })!;
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: round2 });
    const view = evaluateChecklist(checklistEventSetFromLedger(ledger, jobId)!);
    expect(view.agentItems.find((item) => item.id === 'audio-glue')?.state).toBe('passed');
    // The fallback keeps every other refusal: a generic owner check the
    // latest list lacks is still an owner check, and an id nobody defines is
    // still unknown.
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: round1 });
    expect(() => recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: OTHER_HEAD, itemId: 'gc-listen', note: 'sounds fine',
    })).toThrow(expect.objectContaining({ code: 'owner_only_item' }));
    expect(() => recordChecklistEvidence({
      ledger, job, manifest: manifest(), jobScopes: [], headSha: OTHER_HEAD, itemId: 'nobody-defines-this', note: 'x',
    })).toThrow(expect.objectContaining({ code: 'checklist_unknown_item' }));
  });

  it('records owner waivers only for owner-only items with a reason, and never as a pass', () => {
    const { ledger } = openLedger();
    const jobId = 'job-waive';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix look' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: frozenPayload() });
    expect(() => recordChecklistWaiver({ ledger, jobId, itemId: 'combat', reason: 'skip' }))
      .toThrow(expect.objectContaining({ code: 'waiver_not_owner_item' }));
    expect(() => recordChecklistWaiver({ ledger, jobId, itemId: 'look', reason: '   ' }))
      .toThrow(expect.objectContaining({ code: 'bad_request' }));
    expect(recordChecklistWaiver({ ledger, jobId, itemId: 'look', reason: 'Playtested on device' }).payload)
      .toEqual({ itemId: 'look', reason: 'Playtested on device', actor: 'owner', headSha: HEAD });
    const records = ledger.listJobEvents(jobId, { kinds: [JOB_TEST_CHECKLIST_EVENT, JOB_TEST_CHECKLIST_WAIVER_EVENT, JOB_TEST_CHECKLIST_EVIDENCE_EVENT] });
    expect(records.some((event) => event.kind === JOB_TEST_CHECKLIST_WAIVER_EVENT)).toBe(true);
  });

  it('stops matching a check at its first changed path (#749 review, lens lane optimisation)', () => {
    const check = manifest().testChecks!.find((item) => item.id === 'combat')!;
    let reads = 0;
    const files = ['src/sim/tick.ts', ...Array.from({ length: 5000 }, (_, index) => `docs/page-${String(index)}.md`)];
    const counted = new Proxy(files, {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(testCheckMatches(check, counted)).toBe(true);
    expect(reads).toBe(1);
    reads = 0;
    expect(testCheckMatches(check, new Proxy(files.slice(1), {
      get(target, key, receiver) {
        if (typeof key === 'string' && /^\d+$/u.test(key)) reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    }))).toBe(false);
    expect(reads).toBe(5000);
  });

  it('binds a waiver to the head it was recorded for: one on the planned list never covers a reviewed commit (#749 review)', () => {
    const plannedWaiver = { itemId: 'look', reason: 'No art in this change', actor: 'owner' as const, headSha: null };
    const planned = evaluateChecklist({ checklist: frozenPayload({ source: 'plan', headSha: null }), evidence: [], waivers: [plannedWaiver] });
    expect(planned.ownerItems[0]).toMatchObject({ id: 'look', state: 'waived' });
    const frozen = evaluateChecklist({ checklist: frozenPayload(), evidence: [], waivers: [plannedWaiver] });
    expect(frozen.ownerItems[0]).toMatchObject({ id: 'look', state: 'pending' });
    expect(frozen.ownerItems[0]?.detail).toBe('your waiver on the planned list does not cover a reviewed commit — tick or waive this commit');
    // The owner records waivers and ticks on a reviewed commit only.
    const { ledger } = openLedger();
    ledger.addJob({ id: 'job-planned', repo: 'game-fixture', title: 'Game change', briefing: 'Fix look' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: 'job-planned', payload: frozenPayload({ source: 'plan', headSha: null }) });
    expect(() => recordChecklistWaiver({ ledger, jobId: 'job-planned', itemId: 'look', reason: 'No art' }))
      .toThrow(expect.objectContaining({ code: 'checklist_not_frozen', status: 409 }));
    expect(() => recordChecklistOwnerDone({ ledger, jobId: 'job-planned', itemId: 'look' }))
      .toThrow(expect.objectContaining({ code: 'checklist_not_frozen', status: 409 }));
  });

  it('lets the owner tick an owner check done for its commit; it reads as checked by you, and an agent check cannot be ticked (#749 review, #6)', () => {
    const { ledger } = openLedger();
    const jobId = 'job-tick';
    ledger.addJob({ id: jobId, repo: 'game-fixture', title: 'Game change', briefing: 'Fix look' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: frozenPayload() });
    expect(() => recordChecklistOwnerDone({ ledger, jobId, itemId: 'combat' }))
      .toThrow(expect.objectContaining({ code: 'done_not_owner_item', status: 409 }));
    expect(recordChecklistOwnerDone({ ledger, jobId, itemId: 'look' }).payload)
      .toEqual({ itemId: 'look', reason: '', actor: 'owner', headSha: HEAD, decision: 'done' });
    const view = evaluateChecklist(checklistEventSetFromLedger(ledger, jobId)!);
    expect(view.ownerItems[0]).toMatchObject({ id: 'look', state: 'passed', detail: 'checked by you' });
    expect(view.counts).toMatchObject({ ownerTotal: 1, ownerDone: 1, ownerWaived: 0, ownerPending: 0 });
    expect(checklistGateViolations(view).some((violation) => violation.itemId === 'look')).toBe(false);
    expect(renderChecklistText(view)).toContain('- [x] look: Look at frames — checked by you');
    // A new reviewed commit: the tick was for the old one, so it waits again.
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId, payload: frozenPayload({ headSha: OTHER_HEAD }) });
    const next = evaluateChecklist(checklistEventSetFromLedger(ledger, jobId)!);
    expect(next.ownerItems[0]).toMatchObject({ state: 'pending', detail: 'your tick or waiver was for another commit — tick or waive this commit' });
  });

  it('renders the one bounded checklist text with all three sections, clear waivers and a hard 4 KiB cap', () => {
    const payload = frozenPayload({
      items: Array.from({ length: 60 }, (_unused, index) => ({
        id: `item-${String(index).padStart(2, '0')}`,
        label: `Check ${String(index)} ${'x'.repeat(100)}`,
        required: index < 4,
        ownerOnly: index >= 58,
        evidence: 'note',
      })),
    });
    const view = evaluateChecklist({
      checklist: payload,
      evidence: [{ itemId: 'item-00', kind: 'note', note: 'done', outcome: 'passed', headSha: HEAD, actor: 'worker' }],
      waivers: [{ itemId: 'item-58', reason: 'Owner looked', actor: 'owner', headSha: HEAD }],
    });
    const text = renderChecklistText(view);
    expect(text).toContain('What changed');
    expect(text).toContain('Agent checks');
    expect(text).toContain('Owner checks (you)');
    expect(text).toContain('waived by owner — Owner looked');
    expect(Buffer.byteLength(`${text}\n`, 'utf8')).toBeLessThanOrEqual(CHECKLIST_RENDER_MAX_BYTES);
    expect(text).toContain('omitted (bounded to');
    const summary = renderChecklistSummary(view);
    expect(summary).toContain('Game test checklist — for commit aaaaaaaaaaaa');
    expect(Buffer.byteLength(summary, 'utf8')).toBeLessThanOrEqual(CHECKLIST_RENDER_MAX_BYTES);
  });

  it('splices the PR checklist section idempotently, repairs damaged markers, and strips host sections from evidence parsing', () => {
    const view: TestChecklistView = evaluateChecklist({
      checklist: frozenPayload(),
      evidence: [{ itemId: 'combat', kind: 'verify', verifyScope: 'full', runId: 'run-1', outcome: 'passed', headSha: HEAD, actor: 'worker' }],
      waivers: [],
    });
    const section = renderChecklistPrSection(view);
    const once = spliceChecklistSection('PR body\n', section);
    expect(once).toContain(CHECKLIST_SECTION_BEGIN);
    expect(once).toContain(CHECKLIST_SECTION_END);
    expect(spliceChecklistSection(once, section)).toBe(once);
    const replaced = spliceChecklistSection(once, `${CHECKLIST_SECTION_BEGIN}\nNEW\n${CHECKLIST_SECTION_END}`);
    expect(replaced).toContain('NEW');
    expect((replaced.match(/gc-test-checklist:begin/gu) ?? []).length).toBe(1);
    const damaged = `intro\n${CHECKLIST_SECTION_BEGIN}\nstale\n${CHECKLIST_SECTION_BEGIN}\ncut\ntrailing prose`;
    const repaired = spliceChecklistSection(damaged, section);
    expect(repaired).toContain('intro');
    expect(repaired).toContain('trailing prose');
    expect((repaired.match(/gc-test-checklist:begin/gu) ?? []).length).toBe(1);
    expect((repaired.match(/gc-test-checklist:end/gu) ?? []).length).toBe(1);
    const stripped = stripHostSections(`${once}\n\nCI: all 2 checks passed.`);
    expect(stripped.split('\n')).toHaveLength(`${once}\n\nCI: all 2 checks passed.`.split('\n').length);
    expect(stripped).not.toContain('Game test checklist');
    expect(stripped).toContain('CI: all 2 checks passed.');
  });

  it('escapes markdown/mentions in the PR section and never lets forged markers hide author claims', () => {
    const view = evaluateChecklist({
      checklist: frozenPayload({
        items: [{ id: 'note', label: '**Bold** [link](https://evil.invalid) @person <script>', required: true, ownerOnly: false, evidence: 'note' }],
      }),
      evidence: [{ itemId: 'note', kind: 'note', note: 'ok', outcome: 'passed', headSha: HEAD, actor: 'worker' }],
      waivers: [],
    });
    const section = renderChecklistPrSection(view);
    expect(section).not.toContain('**Bold**');
    expect(section).not.toContain('](https://evil.invalid)');
    expect(section).toContain('\\@person');
    expect(section).toContain('\\<script\\>');
    expect(section).toContain('\\*\\*Bold\\*\\*');
    const forged = [
      'Author claim: all 99 checks passed',
      CHECKLIST_SECTION_BEGIN,
      'hidden author claim that must stay visible',
      CHECKLIST_SECTION_END,
    ].join('\n');
    const stripped = stripHostSections(forged);
    expect(stripped).toContain('hidden author claim that must stay visible');
    expect(stripped).toContain('Author claim: all 99 checks passed');
    const host = `${section}\n\nAuthor claim after`;
    expect(stripHostSections(host)).not.toContain('Game test checklist');
    expect(stripHostSections(host)).toContain('Author claim after');
  });

  it('adds the game checklist worker rule only for game-mode briefings', () => {
    const base = {
      jobId: 'job-brief', repoName: 'game-fixture', branch: 'gru/job-brief', worktreePath: '/tmp/lane',
      sha: HEAD, briefing: 'Fix the jump.', deliverable: 'pr' as const,
      checklist: 'Game test checklist — planned\n\nWhat changed',
      gameMode: true,
    };
    const game = renderMinionBriefing(base);
    expect(game).toContain(GAME_TEST_CHECKLIST_RULE);
    expect(game).toContain('TEST CHECKLIST');
    const software = renderMinionBriefing({
      jobId: 'job-brief', repoName: 'app', branch: 'gru/job-brief', worktreePath: '/tmp/lane', sha: HEAD,
      briefing: 'Fix the jump.', deliverable: 'pr' as const,
    });
    expect(software).not.toContain(GAME_TEST_CHECKLIST_RULE);
    expect(software).not.toContain('TEST CHECKLIST');
  });
});

describe('game test checklist dispatch handoff (#746)', () => {
  it('seeds the planned checklist and game rule for game jobs only, and keeps software dispatch clean', async () => {
    function handle(id: string, prompts: string[]): AgentHandle {
      return {
        id, role: 'minion', sessionFile: `/tmp/${id}.jsonl`, capabilities: { streaming: true, steer: 'native', resume: 'file', images: false, thinking: true, thinkingLevelControl: true, followUp: true },
        subscribe: () => () => {},
        health: () => ({ state: 'ok' }),
        prompt: async (text: string) => { prompts.push(text); },
        dispose: async () => {},
      } as unknown as AgentHandle;
    }
    const { ledger } = openLedger();
    const dir = tempDir('gru-game-checklist-dispatch-');
    const repoPath = join(dir, 'game-fixture');
    mkdirSync(join(repoPath, '.gru-command'), { recursive: true });
    writeFileSync(join(repoPath, '.gru-command', 'worktree.toml'), MANIFEST, 'utf8');
    const prompts: string[] = [];
    const dispatch = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes-game'), ledger),
      isGameRepo: (repo) => repo === 'game-fixture',
      // #799: a game job names its profile.
      resolveTaskProfile: (profile) => ({ profile, runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' }),
      spawner: async (): Promise<AgentHandle> => handle(`agent-${String(prompts.length)}`, prompts),
    });
    await (await dispatch.dispatch({
      jobId: 'job-game-plan', repoPath, title: 'Combat tuning', profile: 'engineer',
      briefing: JSON.stringify({
        plan: { name: 'Sample Plan', requirements: [{ id: 'R1', text: 'Hit harder' }] },
        heist: { title: 'Combat tuning', goal: { text: 'Fair combos' }, verification: [{ text: 'npm test' }], acceptance: [{ requirementIds: ['R1'] }] },
      }),
    })).settled;
    const event = ledger.latestJobEvent('job-game-plan', JOB_TEST_CHECKLIST_EVENT)!;
    expect(event).not.toBeNull();
    expect(event.payload).toMatchObject({
      version: 1, source: 'plan', headSha: null,
      plannedChanged: { title: 'Combat tuning', goal: 'Fair combos', planName: 'Sample Plan', verify: ['npm test'], requirementIds: ['R1'] },
    });
    expect((event.payload as TestChecklistPayload).items.map((item) => item.id)).toEqual(['audio-glue', 'combat', 'look', 'gc-full-check', 'gc-listen', 'gc-look-frames', 'gc-playtest-feel']);
    expect(prompts[0]).toContain(GAME_TEST_CHECKLIST_RULE);
    expect(prompts[0]).toContain('TEST CHECKLIST');
    expect(prompts[0]).toContain('Combat tuning');

    const softwarePath = join(dir, 'software-fixture');
    mkdirSync(softwarePath, { recursive: true });
    const softwarePrompts: string[] = [];
    const software = new DispatchService({
      ledger,
      worktrees: new InMemoryWorktreePort(join(dir, 'lanes-software'), ledger),
      isGameRepo: () => false,
      spawner: async (_role): Promise<AgentHandle> => handle('agent-soft', softwarePrompts),
    });
    const before = ledger.listJobEvents('job-game-plan').length;
    await (await software.dispatch({ jobId: 'job-soft-plan', repoPath: softwarePath, title: 'App work', briefing: 'ordinary briefing' })).settled;
    expect(ledger.latestJobEvent('job-soft-plan', JOB_TEST_CHECKLIST_EVENT)).toBeNull();
    expect(softwarePrompts[0]).not.toContain(GAME_TEST_CHECKLIST_RULE);
    expect(softwarePrompts[0]).not.toContain('TEST CHECKLIST');
    expect(ledger.listJobEvents('job-game-plan')).toHaveLength(before);
  });
});

describe('a repository the owner marked a game in a plan, not in config (#749 review, game-mode merge)', () => {
  it('main.ts asks "is this a game repository" through the one lookup: config-only only for the preflight default and the config listing', () => {
    const main = readFileSync(join(process.cwd(), 'src', 'main.ts'), 'utf8');
    const configOnly = main.split('\n').filter((line) => line.includes('isGameRepo(config,'));
    expect(configOnly.map((line) => line.trim())).toEqual([
      'isGame: (repo: string) => boolean = (name) => isGameRepo(config, name),',
      'listedInConfig: (repo) => isGameRepo(config, repo),',
    ]);
    // Every server and step that asks is handed the lookup.
    expect(main).toMatch(/const isGame = gameRepoLookup\(config, ledger, bus\);/u);
    for (const wiring of ['createBoardServer({', 'createVerificationServer({']) {
      const at = main.indexOf(wiring);
      expect(main.slice(at, main.indexOf('\n  });', at))).toContain('isGameRepo: (repo) => isGame(repo),');
    }
  });

  it('gets the live checklist route and the Done tick through the one game-repository lookup', async () => {
    const dir = tempDir('gru-game-checklist-planflag-');
    writeFileSync(join(dir, 'config.toml'), `managed_repos = ["moon-base"]\n[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
    mkdirSync(join(dir, 'wtroot'));
    const config = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
    const { ledger } = openLedger();
    const bus = new EventBus();
    const plan = ledger.createPlan({ name: 'Moon Base', game: true }, () => true);
    ledger.recordPlanRepoCreated({
      planId: plan.id, approvalId: 'approval-moon-base', name: 'moon-base', host: 'github.com', account: 'mona',
      url: 'https://github.com/mona/moon-base.git', commit: 'c'.repeat(40), backup: null, ci: null,
    });
    ledger.addJob({ id: 'job-moon', repo: 'moon-base', title: 'Moon jump', baseBranch: 'main', briefing: 'Fix jump' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: 'job-moon', payload: frozenPayload() });
    const isGame = gameRepoLookup(config, ledger, bus);
    expect(config.gameDev.repos ?? []).not.toContain('moon-base');
    expect(isGame('moon-base')).toBe(true);
    const serve = async (lookup: ((repo: string) => boolean) | undefined): Promise<number> => {
      const verify = createVerificationServer({
        config, ledger, worktrees: new InMemoryWorktreePort(join(dir, 'wtroot'), ledger), jobTokens: createJobTokenAuthority(),
        ...(lookup === undefined ? {} : { isGameRepo: lookup }),
      });
      const board = createBoardServer({
        config, engine: new BoardEngine({ ledger, bus, ...(lookup === undefined ? {} : { isGameRepo: lookup }) }), ledger,
        transcripts: new TranscriptService(join(dir, 'sessions'), { ledger }), bus, notifications: new NotificationCenter({ ledger, bus }),
        ...(lookup === undefined ? {} : { isGameRepo: lookup }),
      });
      const http: HttpServer = createServer((req, res) => {
        const path = new URL(req.url ?? '/', 'http://localhost').pathname;
        if (verify.requestHook(req, res, path)) return;
        if (board.requestHook(req, res, path)) return;
        res.writeHead(404); res.end();
      });
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
      closers.push(async () => {
        await new Promise<void>((resolve) => http.close(() => resolve()));
        await board.dispose();
        await verify.dispose();
      });
      return (http.address() as AddressInfo).port;
    };
    const call = async (port: number, method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
        method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    // Config alone does not know it: both routes refuse it as software, by name.
    const configOnly = await serve(undefined);
    expect((await call(configOnly, 'GET', '/api/test-checklist/jobs/job-moon')).json['error']).toBe('not_game_repo');
    const refusedTick = await call(configOnly, 'POST', '/api/test-checklist/done', { job_id: 'job-moon', item_id: 'look' });
    expect([refusedTick.status, refusedTick.json['error']]).toEqual([409, 'not_game_repo']);
    // Through the one lookup the plan's flag counts.
    const port = await serve(isGame);
    const live = await call(port, 'GET', '/api/test-checklist/jobs/job-moon');
    expect(live.status).toBe(200);
    expect(live.json).toMatchObject({ job_id: 'job-moon', source: 'review' });
    const tick = await call(port, 'POST', '/api/test-checklist/done', { job_id: 'job-moon', item_id: 'look' });
    expect(tick.status).toBe(201);
    expect((await call(port, 'GET', '/api/test-checklist/jobs/job-moon')).json['checklist']).toMatchObject({
      ownerItems: [expect.objectContaining({ id: 'look', state: 'passed' })],
    });
  });
});

describe('game test checklist routes and board surfaces (#746)', () => {
  interface Harness {
    readonly port: number;
    readonly ledger: LedgerApi;
    readonly repo: FixtureRepo;
    readonly jobId: string;
    readonly laneToken: string;
    readonly jobTokens: ReturnType<typeof createJobTokenAuthority>;
  }

  async function boot(): Promise<Harness> {
    const dir = tempDir('gru-game-checklist-http-');
    writeFileSync(join(dir, 'config.toml'),
      `managed_repos = ["game-fixture"]\n[auth]\ntoken = "${TOKEN}"\n[game_dev]\nrepos = ["game-fixture"]\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
    mkdirSync(join(dir, 'wtroot'));
    const config = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
    const { ledger } = openLedger();
    const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
    const repo = makeFixtureRepo('game-fixture');
    repos.push(repo);
    repo.commitFile('.gru-command/worktree.toml', MANIFEST);
    ledger.addJob({ id: 'job-http', repo: 'game-fixture', title: 'HTTP checklist', baseBranch: 'main', briefing: 'Fix combat' });
    ledger.setJobStatus('job-http', 'working');
    const created = await worktrees.createJobWorktree({ repoPath: repo.path, jobId: 'job-http' });
    const laneToken = ledger.getWorktree(created.id)?.laneToken;
    if (laneToken === null || laneToken === undefined) throw new Error('fixture lane has no lane token');
    const laneManifest = loadWorktreeManifest(created.path)!;
    const planned = plannedChecklist({
      mode: 'game', manifest: laneManifest,
      seed: plannedChecklistSeed({ title: 'HTTP checklist', briefing: 'Fix combat' }),
    })!;
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: 'job-http', payload: planned });
    const jobTokens = createJobTokenAuthority();
    const server = createVerificationServer({ config, ledger, worktrees, jobTokens });
    const http: HttpServer = createServer((req, res) => {
      if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await server.dispose();
    });
    return { port: (http.address() as AddressInfo).port, ledger, repo, jobId: 'job-http', laneToken, jobTokens };
  }

  async function post(port: number, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; json: Record<string, unknown> }> {
    const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Record<string, unknown> };
  }

  it('serves a job its own live checklist on a job-token GET, evaluated at its lane HEAD (#749 review, improvement 5)', async () => {
    const h = await boot();
    const get = async (path: string, bearer: string | null): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(h.port)}${path}`, { headers: bearer === null ? {} : { authorization: `Bearer ${bearer}` } });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    const route = `/api/test-checklist/jobs/${h.jobId}`;
    expect((await get(route, null)).status).toBe(401);
    const jobToken = h.jobTokens.mint(h.jobId).reveal();
    const other = await get(route, h.jobTokens.mint('job-other').reveal());
    expect(other.status).toBe(403);
    expect(other.json['error']).toBe('job_token_job_mismatch');
    // Planned: no head yet.
    const planned = await get(route, jobToken);
    expect(planned.status).toBe(200);
    expect(planned.json).toMatchObject({ job_id: h.jobId, source: 'plan', head_sha: null });
    // Frozen at an older head: the view is evaluated at the lane HEAD, so
    // evidence at the frozen head reads as stale for the commit the minion is on.
    const frozenHead = h.repo.head();
    h.ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: h.jobId, payload: frozenPayload({ headSha: frozenHead }) });
    h.ledger.appendCustomEvent({
      kind: JOB_TEST_CHECKLIST_EVIDENCE_EVENT, jobId: h.jobId,
      payload: { itemId: 'opt', kind: 'note', note: 'checked', outcome: 'passed', headSha: frozenHead, actor: 'worker' },
    });
    const lane = h.ledger.listWorktrees({ jobId: h.jobId }).find((record) => record.kind === 'job')!;
    execFileSync('git', ['-C', lane.path, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '--allow-empty', '-qm', 'next'], { stdio: 'ignore' });
    const laneHead = execFileSync('git', ['-C', lane.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const live = await get(route, jobToken);
    expect(live.status).toBe(200);
    expect(live.json).toMatchObject({ job_id: h.jobId, source: 'review', head_sha: laneHead, checklist_head_sha: frozenHead });
    const view = live.json['checklist'] as TestChecklistView;
    expect(view.agentItems.find((item) => item.id === 'opt')).toMatchObject({ state: 'stale' });
    expect(String(live.json['text'])).toContain('Agent checks');
    // The instance token reads it too; a software job is refused by name.
    expect((await get(route, TOKEN)).status).toBe(200);
    h.ledger.addJob({ id: 'job-soft', repo: 'app', title: 'Software', baseBranch: 'main', briefing: 'Fix' });
    const soft = await get('/api/test-checklist/jobs/job-soft', TOKEN);
    expect(soft.status).toBe(409);
    expect(soft.json['error']).toBe('not_game_repo');
    expect((await get('/api/test-checklist/jobs/job-none', TOKEN)).json['error']).toBe('job_not_found');
  });

  it('requires the instance token AND the job lane token on the evidence route, then records real evidence', async () => {
    const h = await boot();
    const body = { job_id: h.jobId, item_id: 'gc-full-check', head_sha: h.repo.head() };
    expect((await fetch(`http://127.0.0.1:${String(h.port)}/api/test-checklist/evidence`, { method: 'POST' })).status).toBe(401);
    const noLane = await post(h.port, '/api/test-checklist/evidence', body, {});
    expect(noLane.status).toBe(403);
    expect(noLane.json['error']).toBe('lane_token_required');
    const wrongLane = await post(h.port, '/api/test-checklist/evidence', body, { [LANE_TOKEN_HEADER]: 'f'.repeat(32) });
    expect(wrongLane.status).toBe(403);
    expect(wrongLane.json['error']).toBe('lane_token_mismatch');
    const owner = await post(h.port, '/api/test-checklist/evidence', { ...body, item_id: 'gc-look-frames' }, { [LANE_TOKEN_HEADER]: h.laneToken });
    expect(owner.status).toBe(403);
    expect(owner.json['error']).toBe('owner_only_item');
    const unknown = await post(h.port, '/api/test-checklist/evidence', { ...body, item_id: 'missing' }, { [LANE_TOKEN_HEADER]: h.laneToken });
    expect(unknown.status).toBe(404);
    expect(unknown.json['error']).toBe('checklist_unknown_item');
    const missingItem = await post(h.port, '/api/test-checklist/evidence', { job_id: h.jobId, head_sha: h.repo.head() }, { [LANE_TOKEN_HEADER]: h.laneToken });
    expect(missingItem.status).toBe(400);
    expect(missingItem.json['error']).toBe('bad_request');
    const missingHead = await post(h.port, '/api/test-checklist/evidence', { job_id: h.jobId, item_id: 'gc-full-check' }, { [LANE_TOKEN_HEADER]: h.laneToken });
    expect(missingHead.status).toBe(400);
    expect(missingHead.json['error']).toBe('bad_request');
    const ci = await post(h.port, '/api/test-checklist/evidence', {
      ...body, item_id: 'gc-full-check', run_id: 'run-http',
    }, { [LANE_TOKEN_HEADER]: h.laneToken });
    expect(ci.status).toBe(409);
    expect(ci.json['error']).toBe('evidence_unbound');
  });

  it('accepts the job token on the evidence route only for its own job (worker path)', async () => {
    const h = await boot();
    const jobToken = h.jobTokens.mint(h.jobId).reveal();
    const body = { job_id: h.jobId, item_id: 'gc-full-check', head_sha: h.repo.head() };
    const otherJob = h.jobTokens.mint('job-other').reveal();
    const res = await fetch(`http://127.0.0.1:${String(h.port)}/api/test-checklist/evidence`, {
      method: 'POST',
      headers: { authorization: `Bearer ${jobToken}`, 'content-type': 'application/json', [LANE_TOKEN_HEADER]: h.laneToken },
      body: JSON.stringify(body),
    });
    // Authorized for its own job; the only refusal left is the unbound CI record.
    expect(res.status).toBe(409);
    expect((await res.json() as Record<string, unknown>)['error']).toBe('evidence_unbound');
    const wrongJob = await fetch(`http://127.0.0.1:${String(h.port)}/api/test-checklist/evidence`, {
      method: 'POST',
      headers: { authorization: `Bearer ${otherJob}`, 'content-type': 'application/json', [LANE_TOKEN_HEADER]: h.laneToken },
      body: JSON.stringify(body),
    });
    expect(wrongJob.status).toBe(403);
    expect((await wrongJob.json() as Record<string, unknown>)['error']).toBe('job_token_job_mismatch');
    const malformed = await fetch(`http://127.0.0.1:${String(h.port)}/api/test-checklist/evidence`, {
      method: 'POST',
      headers: { authorization: `Bearer ${jobToken}`, 'content-type': 'application/json', [LANE_TOKEN_HEADER]: h.laneToken },
      body: JSON.stringify({ ...body, run_id: 42 }),
    });
    expect(malformed.status).toBe(400);
    expect((await malformed.json() as Record<string, unknown>)['error']).toBe('bad_request');
  });

  it('serves the owner waiver route with bearer auth, refuses non-owner items, and surfaces the checklist on board snapshots', async () => {
    const dir = tempDir('gru-game-checklist-board-');
    writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
    const config = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
    const { ledger } = openLedger();
    const bus = new EventBus();
    ledger.addJob({ id: 'job-game', repo: 'game-fixture', title: 'Game row', baseBranch: 'main', briefing: 'Fix' });
    ledger.addJob({ id: 'job-soft', repo: 'app', title: 'Software row', baseBranch: 'main', briefing: 'Fix' });
    ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: 'job-game', payload: frozenPayload() });
    const engine = new BoardEngine({ ledger, bus, isGameRepo: (repo) => repo === 'game-fixture' });
    const notifications = new NotificationCenter({ ledger, bus });
    // The board's routes ask the same one lookup the engine does, as main wires them.
    const board = createBoardServer({
      config, isGameRepo: (repo) => repo === 'game-fixture', engine, ledger, transcripts: new TranscriptService(join(dir, 'sessions'), { ledger }),
      bus, notifications,
    });
    // The service-wide job-token gate runs before every route, as main.ts mounts it.
    const gate = jobTokenRouteGate({ instanceToken: TOKEN, log: () => {} });
    const http: HttpServer = createServer((req, res) => {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (gate(req, res, path)) return;
      if (board.requestHook(req, res, path)) return;
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    closers.push(async () => {
      await new Promise<void>((resolve) => http.close(() => resolve()));
      await board.dispose();
    });
    const port = (http.address() as AddressInfo).port;
    const call = async (body: unknown, auth = true): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(port)}/api/test-checklist/waiver`, {
        method: 'POST',
        headers: { ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    expect((await call({ job_id: 'job-game', item_id: 'look', reason: 'watched' }, false)).status).toBe(401);
    const notOwner = await call({ job_id: 'job-game', item_id: 'combat', reason: 'skip' });
    expect(notOwner.status).toBe(409);
    expect(notOwner.json['error']).toBe('waiver_not_owner_item');
    const unknownBody = await call({ job_id: 'job-game', item_id: 'look', reason: 'watched', extra: true });
    expect(unknownBody.status).toBe(400);
    expect(unknownBody.json['error']).toBe('bad_request');
    const badReason = await call({ job_id: 'job-game', item_id: 'look', reason: 7 });
    expect(badReason.status).toBe(400);
    expect(badReason.json['error']).toBe('bad_request');
    const tick = async (body: unknown, auth = true): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${String(port)}/api/test-checklist/done`, {
        method: 'POST',
        headers: { ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}), 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as Record<string, unknown> };
    };
    expect((await tick({ job_id: 'job-game', item_id: 'look' }, false)).status).toBe(401);
    // A minion never ticks or waives the owner's check: its job token, even
    // for this very job, is refused on both owner routes and nothing is recorded.
    const minionToken = createJobTokenAuthority().mint('job-game').reveal();
    for (const route of ['/api/test-checklist/done', '/api/test-checklist/waiver']) {
      const res = await fetch(`http://127.0.0.1:${String(port)}${route}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${minionToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ job_id: 'job-game', item_id: 'look', reason: 'played it' }),
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Record<string, unknown>)['error']).toBe('job_token_route_refused');
    }
    expect(ledger.listJobEvents('job-game', { kinds: [JOB_TEST_CHECKLIST_WAIVER_EVENT] })).toEqual([]);
    expect((await tick({ job_id: 'job-game', item_id: 'combat' })).json['error']).toBe('done_not_owner_item');
    expect((await tick({ job_id: 'job-game', item_id: 'look', reason: 'x' })).status).toBe(400);
    const ticked = await tick({ job_id: 'job-game', item_id: 'look' });
    expect(ticked.status).toBe(201);
    expect(ticked.json).toEqual({ recorded: true, itemId: 'look', reason: '', actor: 'owner', headSha: 'a'.repeat(40), decision: 'done' });
    const ok = await call({ job_id: 'job-game', item_id: 'look', reason: 'Owner watched the clip' });
    expect(ok.status).toBe(201);
    expect(ok.json).toEqual({ recorded: true, itemId: 'look', reason: 'Owner watched the clip', actor: 'owner', headSha: 'a'.repeat(40) });
    // A ready game PR row carries the checklist on FOR YOU too.
    const readySha = 'c'.repeat(40);
    ledger.setJobStatus('job-game', 'working');
    ledger.setJobStatus('job-game', 'in-review');
    ledger.setJobPr('job-game', 'https://github.com/acme/game-fixture/pull/4');
    ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId: 'job-game',
      payload: {
        repo: 'acme/game-fixture', pr_number: 4, pr_url: 'https://github.com/acme/game-fixture/pull/4',
        branch: 'gru/job-game', sha: readySha, merged: false, pr_open: true, mergeable_state: 'clean',
        ci: { sha: readySha, status: 'green', runs: [{ name: 'CI', url: null }] },
      },
    });
    const round = ledger.addRound({ jobId: 'job-game', lenses: ['blind'], targetRef: readySha });
    ledger.setRoundStatus(round.id, 'live');
    ledger.setRoundStatus(round.id, 'verdict-posted');
    ledger.setRoundVerdict(round.id, 'approved');
    const latestReads = vi.spyOn(ledger, 'latestJobEvent');
    const batchedReads = vi.spyOn(ledger, 'latestJobEventsOfKind');
    const snapshot = engine.snapshot();
    // One batched read for every open game job; no per-job checklist read.
    expect(latestReads.mock.calls.filter((call) => call[1] === JOB_TEST_CHECKLIST_EVENT)).toHaveLength(0);
    expect(batchedReads.mock.calls.filter((call) => call[0] === JOB_TEST_CHECKLIST_EVENT)).toEqual([[JOB_TEST_CHECKLIST_EVENT, ['job-game']]]);
    const gameRow = snapshot.repos.flatMap((repo) => repo.jobs).find((job) => job.id === 'job-game')!;
    expect(gameRow.testChecklist?.ownerItems.find((item) => item.id === 'look')).toMatchObject({
      state: 'waived', detail: 'waived by owner — Owner watched the clip',
    });
    const ownerRow = snapshot.ownerPrs?.find((row) => row.jobId === 'job-game');
    expect(ownerRow?.testChecklist?.ownerItems.find((item) => item.id === 'look')).toMatchObject({ state: 'waived' });
    const softwareRow = snapshot.repos.flatMap((repo) => repo.jobs).find((job) => job.id === 'job-soft')!;
    expect('testChecklist' in softwareRow).toBe(false);

    // Software-only snapshot: zero checklist reads and no checklist fields.
    const solo = openLedger();
    solo.ledger.addJob({ id: 'job-solo', repo: 'app', title: 'Solo', baseBranch: 'main', briefing: 'x' });
    const soloLatest = vi.spyOn(solo.ledger, 'latestJobEvent');
    const soloReads = vi.spyOn(solo.ledger, 'listJobEventsByKinds');
    const soloSnapshot = new BoardEngine({ ledger: solo.ledger, bus: new EventBus(), isGameRepo: () => false }).snapshot();
    expect(soloLatest.mock.calls.filter((call) => call[1] === JOB_TEST_CHECKLIST_EVENT)).toHaveLength(0);
    expect(soloReads.mock.calls.filter((call) => call[1].some((kind) => kind.startsWith('job.test-checklist')))).toHaveLength(0);
    expect(JSON.stringify(soloSnapshot)).not.toContain('testChecklist');
  });

  it('reads board checklists for open game jobs only, and a malformed record costs its own row, never the board', () => {
    const { ledger } = openLedger();
    const logs: string[] = [];
    for (const id of ['job-open', 'job-done', 'job-bad']) {
      ledger.addJob({ id, repo: 'game-fixture', title: id, baseBranch: 'main', briefing: 'Fix' });
      ledger.appendCustomEvent({ kind: JOB_TEST_CHECKLIST_EVENT, jobId: id, payload: id === 'job-bad' ? { version: 99 } : frozenPayload() });
    }
    ledger.setJobStatus('job-done', 'working');
    ledger.setJobStatus('job-done', 'done');
    const engine = new BoardEngine({
      ledger, bus: new EventBus(), isGameRepo: (repo) => repo === 'game-fixture',
      log: (level, msg, fields) => logs.push(`${level} ${msg} ${JSON.stringify(fields ?? {})}`),
    });
    const latestReads = vi.spyOn(ledger, 'latestJobEvent');
    const batchedReads = vi.spyOn(ledger, 'latestJobEventsOfKind');
    const evidenceReads = vi.spyOn(ledger, 'listJobEventsByKinds');
    const rows = (): ReturnType<BoardEngine['snapshot']>['repos'][number]['jobs'] =>
      engine.snapshot().repos.flatMap((repo) => repo.jobs);
    const first = rows();
    expect(first.find((job) => job.id === 'job-open')?.testChecklist?.counts.agentRequired).toBe(2);
    // A finished job's checklist is history: no read, no view in every push.
    expect('testChecklist' in first.find((job) => job.id === 'job-done')!).toBe(false);
    // A malformed record drops only its own row's checklist.
    expect('testChecklist' in first.find((job) => job.id === 'job-bad')!).toBe(false);
    expect(latestReads.mock.calls.filter((call) => call[1] === JOB_TEST_CHECKLIST_EVENT)).toHaveLength(0);
    const batched = batchedReads.mock.calls.filter((call) => call[0] === JOB_TEST_CHECKLIST_EVENT);
    expect(batched).toHaveLength(1);
    expect([...batched[0]![1]].sort()).toEqual(['job-bad', 'job-open']);
    expect(evidenceReads.mock.calls.map((call) => call[0])).not.toContain('job-done');
    expect(logs.filter((line) => line.includes('job-bad'))).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn /u);
    // The same bad record is not logged again on the next push.
    rows();
    expect(logs.filter((line) => line.includes('job-bad'))).toHaveLength(1);
  });
});

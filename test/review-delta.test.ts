import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { BlindInputRefusal } from '../src/dispatch/blind-input.js';
import { blindCoverageOf } from '../src/dispatch/blind-review.js';
import { freshReviewInput, ReviewInputUnavailableError } from '../src/dispatch/fix-directive.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';
import {
  CoverageCarryMemory,
  gitReviewSourcePreflight,
  parseReviewDelta,
  REVIEW_DELTA_EVENT,
  REVIEW_DELTA_MAX_PATHS,
  ReviewDeltaError,
  ReviewHeadFailingError,
  REVIEW_HEAD_RED_ON_BASE_EVENT,
  COVERAGE_CARRIED_EVENT,
  REVIEW_REPLACES_EVENT,
  ReviewReplacementError,
  ReviewSourceUnavailableError,
  type ReviewPriorFinding,
} from '../src/dispatch/review-source.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { DispatchService } from '../src/dispatch/service.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import type { AgentCapabilities, AgentHandle } from '../src/runtime/types.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * Issues #636/#634: a review round after the first is incremental by
 * construction. Its brief names the last reviewed head, the new head, the
 * delta range, exactly the files the delta changes (read from git, never
 * from the commissioner), and the prior findings with their ids, anchors and
 * classes plus the two questions each must answer. A blind lens gets the
 * delta only. Real git fixtures, a counting fake spawner, no model calls.
 */

const TOKEN = 'review-delta-token';
const PR = 'https://git.example.invalid/o/r/pull/636';
const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const CAPS: AgentCapabilities = {
  streaming: true, steer: 'native', resume: 'file', images: false, thinking: false,
  thinkingLevelControl: false, followUp: false,
};
const CLAIMS_SCOPE = 'Callers, consumers and tests of anything the delta changes stay in scope at the new head; only code unrelated to the delta may rely on the last review.';
const BLIND_SCOPE = 'Your scope is the delta: every listed file in full, together with the callers, consumers and tests of anything it changes.';

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** One commit holding every file given (written relative to the repo). */
function commitFiles(repo: FixtureRepo, files: Readonly<Record<string, string>>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.path, rel)), { recursive: true });
    writeFileSync(join(repo.path, rel), content, 'utf-8');
  }
  repo.git(['add', '--', ...Object.keys(files)]);
  repo.git([...IDENTITY, 'commit', '--quiet', '-m', message]);
  return repo.head();
}

interface History {
  readonly repo: FixtureRepo;
  /** The change's base (what round 1 reviewed from). */
  readonly base: string;
  /** Round 1's reviewed head: the whole change. */
  readonly r1: string;
  /** Round 2's head: fixes plus a regression on a surface round 1 found clean. */
  readonly r2: string;
}

/** Round 1 reviews base..r1 (four files). The fix round touches the flagged
 * `src/flagged.ts`, adds `src/added.ts`, and REGRESSES `src/clean.ts`, a
 * surface round 1 reported nothing on. `src/evidence.md` (flagged) and
 * `src/untouched.ts` are not in the delta. */
function history(): History {
  const repo = makeFixtureRepo('delta-app');
  repos.push(repo);
  const base = repo.head();
  const r1 = commitFiles(repo, {
    'src/flagged.ts': 'export const limit = 10;\n',
    'src/clean.ts': 'export function guard(n: number): boolean { return n > 0; }\n',
    'src/untouched.ts': 'export const untouched = true;\n',
    'src/evidence.md': '3 tests pass\n',
  }, 'the change');
  const r2 = commitFiles(repo, {
    'src/flagged.ts': 'export const limit = 11;\n',
    'src/clean.ts': 'export function guard(n: number): boolean { return n >= 0; }\n',
    'src/added.ts': 'export const added = 1;\n',
  }, 'fix round 1 findings');
  return { repo, base, r1, r2 };
}

const PRIOR: readonly ReviewPriorFinding[] = [
  { id: 'R1-E1', anchor: 'src/flagged.ts:1-1', class: 'behaviour', claim: 'the limit is off by one' },
  { id: 'R1-V2', anchor: 'src/evidence.md', class: 'evidence', claim: 'the doc claims 3 tests but 4 ran' },
  { id: 'R1-V3', anchor: 'record:pr-body', class: 'evidence', claim: 'the body names a test that does not exist' },
];

interface Rig {
  readonly service: DispatchService;
  readonly ledger: LedgerApi;
  readonly worktrees: InMemoryWorktreePort;
  readonly prompts: string[];
  readonly spawns: { count: number };
  readonly home: string;
  close(): void;
}

function rig(opts: { wired?: boolean } = {}): Rig {
  const home = mkdtempSync(join(tmpdir(), 'gru-636-home-'));
  dirs.push(home);
  writeFileSync(join(home, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const db = new LedgerDb(home);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  const worktrees = new InMemoryWorktreePort(join(home, 'wt'), ledger);
  const prompts: string[] = [];
  const spawns = { count: 0 };
  const service = new DispatchService({
    ledger,
    worktrees,
    // A loaded runner can take a second over a carry question; its cool-down has its own tests.
    coverageCarryMemory: new CoverageCarryMemory({ slowMs: Number.POSITIVE_INFINITY, answersPerHour: Number.POSITIVE_INFINITY }),
    ...(opts.wired === false ? {} : { reviewSource: gitReviewSourcePreflight }),
    spawner: async (role): Promise<AgentHandle> => {
      spawns.count += 1;
      // An empty transcript: a blind reviewer that read nothing prohibited.
      const sessionFile = join(home, `agent-${spawns.count}.jsonl`);
      writeFileSync(sessionFile, '');
      return {
        role, id: `agent-${spawns.count}`, sessionFile, capabilities: CAPS,
        async prompt(text: string) { prompts.push(text); },
        async steer() {}, async followUp() {},
        subscribe() { return () => {}; },
        health() { return { state: 'idle', lastActivity: null, sessionFile }; },
        async dispose() {},
      };
    },
  });
  return { service, ledger, worktrees, prompts, spawns, home, close: () => db.close() };
}

/** The dispatch route over a rig, on a loopback port. */
async function serve(r: Rig): Promise<{
  readonly url: string;
  post(body: Record<string, unknown>): Promise<{ status: number; json: Record<string, unknown> }>;
  close(): Promise<void>;
}> {
  const cfg = loadConfig({ GRU_COMMAND_HOME: r.home }, '/home/tester');
  const wave = {
    requestReview: async () => ({ route: 'queued' }), resumeQueuedHandoffs: () => {}, shutdown: async () => {},
    activeReview: () => null,
  } as unknown as WaveRunner;
  const server = createDispatchServer({ config: cfg, dispatch: r.service, wave, ledger: r.ledger, pendingProducerBlockers: () => [] });
  const http: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const port = (http.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    async post(body) {
      const res = await fetch(`http://127.0.0.1:${port}/api/dispatch`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    },
    close: () => new Promise<void>((resolve) => http.close(() => resolve())),
  };
}

function review(jobId: string, repoPath: string, targetSha: string, extra: Record<string, unknown> = {}) {
  return {
    jobId, repoPath, title: `review ${jobId}`, briefing: 'review the change',
    deliverable: 'review' as const, targetRef: PR, targetSha, ...extra,
  };
}

function httpReview(jobId: string, h: History, extra: Record<string, unknown>): Record<string, unknown> {
  return {
    job_id: jobId, repo_path: h.repo.path, title: 'review', briefing: 'review the change',
    deliverable: 'review', target_ref: PR, target_sha: h.r2, ...extra,
  };
}

/** The lines of a prompt's REVIEW DELTA block (up to the next blank line). */
function deltaBlock(prompt: string): readonly string[] {
  const start = prompt.indexOf('REVIEW DELTA (');
  expect(start, 'the brief carries a REVIEW DELTA block').toBeGreaterThan(-1);
  const rest = prompt.slice(start);
  const end = rest.indexOf('\n\n');
  return (end === -1 ? rest : rest.slice(0, end)).split('\n');
}

/** The file list a REVIEW DELTA block names, exactly. */
function deltaFiles(block: readonly string[]): readonly string[] {
  const header = block.findIndex((line) => line.startsWith('Files changed in the delta (exactly these'));
  expect(header).toBeGreaterThan(-1);
  const files: string[] = [];
  for (const line of block.slice(header + 1)) {
    if (!line.startsWith('- ')) break;
    files.push(line.slice(2));
  }
  return files;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(() => { throw new Error('expected a refusal'); }, (error: unknown) => error);
}

describe('incremental review rounds (service)', () => {
  it('a round-2 brief names the last reviewed and new heads, the delta range, exactly the delta files and the prior findings with their anchors', async () => {
    const h = history();
    const r = rig();
    try {
      // Round 1 is unchanged: the whole change, no delta block.
      const first = await r.service.dispatch(review('rev-r1', h.repo.path, h.r1, { targetBase: h.base }));
      expect((await first.settled).ok).toBe(true);
      expect(r.prompts[0]).toContain(`Range: ${h.base}..${h.r1} (1 commits)`);
      expect(r.prompts[0]).not.toContain('REVIEW DELTA');
      expect(r.ledger.latestJobEvent('rev-r1', REVIEW_DELTA_EVENT)).toBeNull();

      // Round 2 names only the last reviewed head (abbreviated) and the findings;
      // target_base defaults to it and the host reads the files from git.
      const second = await r.service.dispatch(review('rev-r2', h.repo.path, h.r2, {
        reviewDelta: { round: 2, lastReviewedSha: h.r1.slice(0, 12), priorFindings: PRIOR },
      }));
      expect((await second.settled).ok).toBe(true);
      const prompt = r.prompts[1]!;
      expect(prompt).toContain(`Range: ${h.r1}..${h.r2} (1 commits)`);
      const block = deltaBlock(prompt);
      expect(block).toContain(`Last reviewed head: ${h.r1}`);
      expect(block).toContain(`New head: ${h.r2}`);
      expect(block).toContain(`Delta range: ${h.r1}..${h.r2} (1 commits)`);
      // Exactly the files the delta changes: not the round-1-only files.
      expect(deltaFiles(block)).toEqual(['src/added.ts', 'src/clean.ts', 'src/flagged.ts']);
      expect(block).toContain('Files changed in the delta (exactly these 3):');
      // Every prior finding by id, class and anchor: a range anchor matches its
      // file, a path outside the delta stays in scope, a record is no tree path.
      expect(block).toContain('- R1-E1 [behaviour] src/flagged.ts:1-1 (changed in this delta): the limit is off by one');
      expect(block).toContain('- R1-V2 [evidence] src/evidence.md (outside the delta, still in scope): the doc claims 3 tests but 4 ran');
      expect(block).toContain('- R1-V3 [evidence] record:pr-body (a record outside the tree): the body names a test that does not exist');
      expect(block).toContain('A record anchor names a record outside the tree (the PR body, the spec, the triage log): judge it from what your brief quotes of that record, or say it was not supplied.');
      expect(block).toContain('For each of these findings answer, by its id: (1) is it addressed at the new head? (2) did the surface it touched regress?');
      expect(block).toContain('Read each anchor at the new head, inside the delta or not.');
      expect(block).toContain('Read everything new in the delta in full: each file listed above gets a full review at the new head, whether or not a finding names it.');
      expect(block.at(-1)).toBe(CLAIMS_SCOPE);

      // The binding is durable — written before the source record it belongs
      // to — and a fresh session is briefed with the same block.
      const boundEvent = r.ledger.latestJobEvent('rev-r2', REVIEW_DELTA_EVENT)!;
      expect(boundEvent.payload).toEqual({
        round: 2, last_reviewed_sha: h.r1, target_sha: h.r2, range_commits: 1,
        delta_paths: ['src/added.ts', 'src/clean.ts', 'src/flagged.ts'],
        prior_findings: PRIOR.map((finding) => ({ ...finding })),
        kind: 'round',
      });
      const sourceEvent = r.ledger.latestJobEvent('rev-r2', 'job.review-source-verified')!;
      expect(sourceEvent.payload).toMatchObject({ target_base: h.r1, target_sha: h.r2 });
      expect(boundEvent.seq).toBeLessThan(sourceEvent.seq);
      const fresh = freshReviewInput(r.ledger, 'rev-r2', second.worktree.path);
      expect(fresh).toHaveLength(2);
      expect(fresh[1]).toBe(block.join('\n'));
    } finally {
      r.close();
    }
  });

  it('a regression introduced on a surface round 1 found clean is in the round-2 scope: its file is listed for a full read', async () => {
    const h = history();
    const r = rig();
    try {
      // The only prior finding is elsewhere; round 1 said nothing about src/clean.ts.
      const outcome = await r.service.dispatch(review('rev-r2', h.repo.path, h.r2, {
        targetBase: h.r1,
        reviewDelta: { round: 2, lastReviewedSha: h.r1, priorFindings: [PRIOR[0]!] },
      }));
      expect((await outcome.settled).ok).toBe(true);
      const block = deltaBlock(r.prompts[0]!);
      expect(h.repo.git(['diff', h.r1, h.r2, '--', 'src/clean.ts'])).toContain('+export function guard(n: number): boolean { return n >= 0; }');
      expect(deltaFiles(block)).toContain('src/clean.ts');
      expect(block.join('\n')).not.toMatch(/src\/clean\.ts \(/u); // no prior finding names it: it is in scope as delta
      expect(block).toContain('Read everything new in the delta in full: each file listed above gets a full review at the new head, whether or not a finding names it.');
      // Code the delta reaches stays in scope; only unrelated code relies on the last review.
      expect(deltaFiles(block)).not.toContain('src/untouched.ts');
      expect(block.at(-1)).toBe(CLAIMS_SCOPE);
      expect(block.join('\n')).not.toMatch(/rely on that review unless the delta touches it/u);
    } finally {
      r.close();
    }
  });

  it('refuses prior findings for a blind lens by name, and briefs a blind lens, fresh sessions included, with the delta range and files only', async () => {
    const h = history();
    const r = rig();
    try {
      for (const [jobId, extra] of [
        ['rev-blind', { reviewRole: 'blind' }],
        // A lane named blind is admitted as blind without an explicit role.
        ['rev-named', { title: 'blind review' }],
      ] as const) {
        const error = await rejection(r.service.dispatch(review(jobId, h.repo.path, h.r2, {
          ...extra, reviewDelta: { round: 2, lastReviewedSha: h.r1, priorFindings: PRIOR },
        })));
        expect(error, jobId).toBeInstanceOf(BlindInputRefusal);
        const refusal = error as BlindInputRefusal;
        expect(refusal.code).toBe('blind_input_refused');
        expect(refusal.violations).toEqual([expect.objectContaining({ code: 'prior-findings', where: 'review_delta.prior_findings' })]);
        expect(refusal.correction).toContain('A later blind round sends review_delta without prior_findings.');
        expect(r.ledger.getJob(jobId)).toBeNull();
      }
      expect(r.spawns.count).toBe(0);

      // A blind package that starts after the last reviewed head would cover less than the delta.
      const narrow = await rejection(r.service.dispatch(review('rev-narrow', h.repo.path, h.r2, {
        reviewRole: 'blind',
        reviewDelta: { round: 2, lastReviewedSha: h.base, priorFindings: [] },
        inputPackage: { baseSha: h.r1, targetSha: h.r2, files: [{ path: 'src/added.ts', content: 'export const added = 1;\n' }] },
      })));
      expect(narrow).toBeInstanceOf(ReviewDeltaError);
      expect((narrow as Error).message).toContain(`input_package.base_sha ${h.r1} is not review_delta.last_reviewed_sha ${h.base} or an earlier head`);
      expect(r.ledger.getJob('rev-narrow')).toBeNull();

      const outcome = await r.service.dispatch(review('rev-blind', h.repo.path, h.r2, {
        reviewRole: 'blind',
        reviewDelta: { round: 2, lastReviewedSha: h.r1, priorFindings: [] },
        inputPackage: { baseSha: h.r1, targetSha: h.r2, files: [{ path: 'src/added.ts', content: 'export const added = 1;\n' }] },
      }));
      expect((await outcome.settled).ok).toBe(true);
      const prompt = r.prompts[0]!;
      const block = deltaBlock(prompt);
      expect(block).toContain(`Delta range: ${h.r1}..${h.r2} (1 commits)`);
      expect(deltaFiles(block)).toEqual(['src/added.ts', 'src/clean.ts', 'src/flagged.ts']);
      expect(prompt).not.toContain('Findings to re-check');
      for (const finding of PRIOR) expect(prompt).not.toContain(finding.claim);
      // Scope only: the blind lens never saw the last review, so it is never told to rely on it.
      expect(block.at(-1)).toBe(BLIND_SCOPE);
      expect(block.join('\n')).not.toMatch(/rely on/u);
      // A fresh blind session is briefed with the same delta, still without findings.
      const fresh = freshReviewInput(r.ledger, 'rev-blind', outcome.worktree.path);
      expect(fresh[1]).toBe(block.join('\n'));
      expect(fresh.join('\n')).not.toContain('Findings to re-check');
    } finally {
      r.close();
    }
  });

  it('refuses a delta that names no delta: another base, a rebased head, a non-review job or no preflight', async () => {
    const h = history();
    const r = rig();
    const bare = rig({ wired: false });
    try {
      const delta = { round: 2, lastReviewedSha: h.r1, priorFindings: PRIOR };
      const mismatch = await rejection(r.service.dispatch(review('rev-1', h.repo.path, h.r2, { targetBase: h.base, reviewDelta: delta })));
      expect(mismatch).toBeInstanceOf(ReviewDeltaError);
      expect((mismatch as Error).message).toContain(`review_delta.last_reviewed_sha ${h.r1} is not the round's target_base ${h.base}`);
      // A head rebased off the last reviewed one has no delta: round 1 again.
      const rebased = h.repo.git([...IDENTITY, 'commit-tree', '-p', h.base, '-m', 'rebased', `${h.r2}^{tree}`]);
      const unrelated = await rejection(r.service.dispatch(review('rev-1', h.repo.path, rebased, { reviewDelta: delta })));
      expect(unrelated).toBeInstanceOf(ReviewDeltaError);
      expect((unrelated as Error).message).toContain(`is not an ancestor of target_sha ${rebased}`);
      expect((unrelated as Error).message).toContain('dispatch without review_delta');
      const implementation = await rejection(r.service.dispatch({ ...review('rev-1', h.repo.path, h.r2, { reviewDelta: delta }), deliverable: 'investigation' }));
      expect((implementation as Error).message).toContain('review_delta applies to deliverable "review" only');
      await expect(bare.service.dispatch(review('rev-1', h.repo.path, h.r2, { reviewDelta: delta }))).rejects.toThrow(/review source preflight is not wired/u);
      expect(r.ledger.getJob('rev-1')).toBeNull();
      expect(bare.ledger.getJob('rev-1')).toBeNull();
      expect(r.spawns.count + bare.spawns.count).toBe(0);
    } finally {
      r.close();
      bare.close();
    }
  });

  it('refuses a round with nothing new since the last reviewed head before the preflight, even with a source package', async () => {
    const h = history();
    const r = rig();
    try {
      const missingPackage = { path: join(r.home, 'absent.bundle'), sha256: 'a'.repeat(64) };
      for (const [label, target, last, extra] of [
        ['same head', h.r2, h.r2, {}],
        ['same head, abbreviated', h.r2, h.r2.slice(0, 10), {}],
        ['same head with a package', h.r2, h.r2, { sourcePackage: missingPackage }],
        ['an earlier head', h.r1, h.r2, { sourcePackage: missingPackage }],
      ] as const) {
        const error = await rejection(r.service.dispatch(review('rev-1', h.repo.path, target, {
          ...extra, reviewDelta: { round: 2, lastReviewedSha: last, priorFindings: [] },
        })));
        expect(error, label).toBeInstanceOf(ReviewDeltaError);
        expect(error, label).not.toBeInstanceOf(ReviewSourceUnavailableError);
        expect((error as Error).message, label).toContain('nothing new since the last reviewed head');
      }
      expect(r.ledger.getJob('rev-1')).toBeNull();
      expect(r.spawns.count).toBe(0);
    } finally {
      r.close();
    }
  });

  it(`refuses a delta that changes more than ${REVIEW_DELTA_MAX_PATHS} files, sending it to a first round`, async () => {
    const h = history();
    const r = rig();
    try {
      const files = Object.fromEntries(Array.from({ length: REVIEW_DELTA_MAX_PATHS + 1 }, (_unused, index) => [`gen/f${index}.ts`, `export const v = ${index};\n`]));
      const wide = commitFiles(h.repo, files, 'a wide change');
      const error = await rejection(r.service.dispatch(review('rev-wide', h.repo.path, wide, {
        reviewDelta: { round: 2, lastReviewedSha: h.r2, priorFindings: [] },
      })));
      expect(error).toBeInstanceOf(ReviewDeltaError);
      expect((error as Error).message).toContain(`changes ${REVIEW_DELTA_MAX_PATHS + 1} files; at most ${REVIEW_DELTA_MAX_PATHS} are listed in a brief`);
      expect((error as Error).message).toContain('review the whole change as a first round');
      expect(r.ledger.getJob('rev-wide')).toBeNull();
      // Exactly the cap is still a delta.
      const atCap = Object.fromEntries(Array.from({ length: REVIEW_DELTA_MAX_PATHS }, (_unused, index) => [`gen/f${index}.ts`, `export const v = ${index + 1000};\n`]));
      const capped = commitFiles(h.repo, atCap, 'exactly the cap');
      const outcome = await r.service.dispatch(review('rev-cap', h.repo.path, capped, { reviewDelta: { round: 3, lastReviewedSha: wide, priorFindings: [] } }));
      expect((await outcome.settled).ok).toBe(true);
      expect(deltaFiles(deltaBlock(r.prompts[0]!))).toHaveLength(REVIEW_DELTA_MAX_PATHS);
    } finally {
      r.close();
    }
  });

  it('re-briefs a fresh session from the record by its structure alone, and refuses a malformed record or a delta without its source', async () => {
    const h = history();
    const r = rig();
    try {
      const outcome = await r.service.dispatch(review('rev-r2', h.repo.path, h.r2, {
        reviewDelta: { round: 2, lastReviewedSha: h.r1, priorFindings: PRIOR },
      }));
      expect((await outcome.settled).ok).toBe(true);
      // A record admitted under other limits (more findings, a longer claim) still re-briefs.
      const many = Array.from({ length: 70 }, (_unused, index) => ({ id: `F${index}`, anchor: 'src/flagged.ts', class: 'behaviour', claim: 'c'.repeat(600) }));
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-r2', payload: {
        round: 2, last_reviewed_sha: h.r1, target_sha: h.r2, range_commits: 1, delta_paths: ['src/flagged.ts'], prior_findings: many,
      } });
      const tolerant = freshReviewInput(r.ledger, 'rev-r2', outcome.worktree.path).join('\n');
      expect(tolerant).toContain('Findings to re-check (70), each named by its triage id:');
      expect(tolerant).toContain(`- F69 [behaviour] src/flagged.ts (changed in this delta): ${'c'.repeat(600)}`);
      // A malformed record is refused by name.
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-r2', payload: { round: 2, last_reviewed_sha: h.r1, target_sha: h.r2 } });
      expect(() => freshReviewInput(r.ledger, 'rev-r2', outcome.worktree.path)).toThrow(ReviewInputUnavailableError);
      expect(() => freshReviewInput(r.ledger, 'rev-r2', outcome.worktree.path)).toThrow(/review delta record \(event \d+\) is malformed/u);
      // A delta whose verified source record is another range is refused,
      // never briefed without the source it belongs to.
      const first = await r.service.dispatch(review('rev-r1', h.repo.path, h.r1, { targetBase: h.base }));
      expect((await first.settled).ok).toBe(true);
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-r1', payload: {
        round: 2, last_reviewed_sha: h.r1, target_sha: h.r2, range_commits: 1, delta_paths: [], prior_findings: [],
      } });
      expect(() => freshReviewInput(r.ledger, 'rev-r1', first.worktree.path)).toThrow(ReviewInputUnavailableError);
      expect(() => freshReviewInput(r.ledger, 'rev-r1', first.worktree.path)).toThrow(/has no matching verified review source record/u);
    } finally {
      r.close();
    }
  });

  it("review.md's review_delta example is a delta the boundary accepts", () => {
    const playbook = readFileSync(new URL('../resources/gc-workflows/skills/gc-build/review.md', import.meta.url), 'utf8');
    const example = /```json\n("review_delta": \{[\s\S]*?\n\})\n```/u.exec(playbook)?.[1];
    expect(example, 'review.md carries the review_delta example').toBeDefined();
    const sha = 'c'.repeat(40);
    const body = JSON.parse(`{${example!.replace('"<last reviewed head>"', JSON.stringify(sha))}}`) as Record<string, unknown>;
    const parsed = parseReviewDelta(body['review_delta']);
    expect(parsed.lastReviewedSha).toBe(sha);
    expect(parsed.round).toBe(2);
    expect(parsed.priorFindings.map((finding) => [finding.anchor, finding.class])).toEqual([
      ['src/limit.ts:12-14', 'behaviour'], ['record:pr-body', 'evidence'],
    ]);
    expect(parseReviewDelta({ round: 2, last_reviewed_sha: sha, prior_findings: [] }).priorFindings).toEqual([]);
    expect(parsed.kind).toBe('round');
    // #703: the fix-check example is one the boundary accepts too.
    const examples = [...playbook.matchAll(/```json\n("review_delta": \{[\s\S]*?\n\})\n```/gu)].map((match) => match[1]!);
    expect(examples).toHaveLength(2);
    const fixCheck = parseReviewDelta((JSON.parse(`{${examples[1]!.replace('"<head the round reviewed>"', JSON.stringify(sha))}}`) as Record<string, unknown>)['review_delta']);
    expect(fixCheck).toMatchObject({ kind: 'fix-check', lastReviewedSha: sha, round: 2 });
    expect(fixCheck.priorFindings.map((finding) => finding.id)).toEqual(['R1-E1']);
    expect(fixCheck.outsideReviewed).toEqual([{ path: 'test/limit.test.ts', reason: 'regression test for R1-E1' }]);
  });
});

describe('incremental review rounds (POST /api/dispatch)', () => {
  it('admits a well-formed review_delta and answers 400 review_delta_invalid, before any job, for each malformed one', async () => {
    const h = history();
    const r = rig();
    const http = await serve(r);
    try {
      const post = (jobId: string, reviewDelta: unknown) => http.post(httpReview(jobId, h, { review_delta: reviewDelta }));
      const finding = { id: 'R1-E1', anchor: 'src/flagged.ts:1', class: 'behaviour', claim: 'the limit is off by one' };
      const good = { round: 2, last_reviewed_sha: h.r1, prior_findings: [finding] };
      const anchor = (value: string) => ({ ...good, prior_findings: [{ ...finding, anchor: value }] });
      const malformed: readonly (readonly [unknown, string])[] = [
        ['r2', 'review_delta must be an object'],
        [{ ...good, scope: 'all' }, 'review_delta has unknown field "scope"'],
        [{ ...good, round: 1 }, 'review_delta.round must be an integer from 2 to 1000'],
        [{ ...good, round: 2.5 }, 'review_delta.round must be an integer from 2 to 1000'],
        [{ ...good, round: '2' }, 'review_delta.round must be an integer from 2 to 1000'],
        [{ ...good, last_reviewed_sha: 'main' }, 'review_delta.last_reviewed_sha must be an exact commit id'],
        [{ round: 2, prior_findings: [finding] }, 'review_delta.last_reviewed_sha must be an exact commit id'],
        [{ ...good, prior_findings: finding }, 'review_delta.prior_findings must be an array when supplied'],
        [{ ...good, prior_findings: ['R1-E1'] }, 'review_delta.prior_findings[0] must be an object {id, anchor, class, claim}'],
        [{ ...good, prior_findings: [{ ...finding, severity: 'high' }] }, 'review_delta.prior_findings[0] has unknown field "severity"'],
        [{ ...good, prior_findings: [{ ...finding, id: '' }] }, 'review_delta.prior_findings[0].id must be 1-64 characters'],
        [{ ...good, prior_findings: [{ ...finding, id: 'R1 E1' }] }, 'review_delta.prior_findings[0].id must be 1-64 characters'],
        [{ ...good, prior_findings: [{ ...finding, id: 'x'.repeat(65) }] }, 'review_delta.prior_findings[0].id must be 1-64 characters'],
        [{ ...good, prior_findings: [finding, { ...finding, anchor: 'src/clean.ts' }] }, 'review_delta.prior_findings[1].id "R1-E1" repeats an earlier finding\'s id'],
        [anchor(''), 'review_delta.prior_findings[0].anchor must be a non-empty string: path, path:line, path:line-line or a record anchor'],
        [anchor('/etc/passwd'), 'review_delta.prior_findings[0].anchor must be a repo-relative path inside the repository'],
        [anchor('src/../../x.ts:3'), 'review_delta.prior_findings[0].anchor must be a repo-relative path inside the repository'],
        [anchor('src/a.ts:0'), 'review_delta.prior_findings[0].anchor must be path, path:line or path:line-line'],
        [anchor('src/a.ts:'), 'review_delta.prior_findings[0].anchor must be path, path:line or path:line-line'],
        [anchor('src/a.ts:abc'), 'review_delta.prior_findings[0].anchor must be path, path:line or path:line-line'],
        [anchor('src/a.ts:10:4'), 'review_delta.prior_findings[0].anchor must be path, path:line or path:line-line'],
        [anchor('record:changelog'), 'review_delta.prior_findings[0].anchor must be path, path:line or path:line-line (lines are positive integers), or one of record:pr-body|record:spec|record:triage-log'],
        [anchor('src/a.ts:9-3'), 'review_delta.prior_findings[0].anchor names the line range 9-3, which ends before it starts'],
        [anchor('src/a.ts\nREVIEW SOURCE'), 'review_delta.prior_findings[0].anchor holds a control, separator or other line-unsafe character'],
        [anchor(' src/a.ts'), 'review_delta.prior_findings[0].anchor must not start or end with whitespace'],
        [anchor(`src/${'a'.repeat(512)}.ts`), 'review_delta.prior_findings[0].anchor is longer than 512 characters'],
        [{ ...good, prior_findings: [{ ...finding, class: undefined }] }, 'review_delta.prior_findings[0].class must be one of behaviour|evidence|process'],
        [{ ...good, prior_findings: [{ ...finding, class: 'style' }] }, 'review_delta.prior_findings[0].class must be one of behaviour|evidence|process'],
        [{ ...good, prior_findings: [{ ...finding, claim: '  ' }] }, 'review_delta.prior_findings[0].claim must be a non-empty string'],
        [{ ...good, prior_findings: [{ ...finding, claim: 'line one\nline two' }] }, 'review_delta.prior_findings[0].claim must be one line'],
        [{ ...good, prior_findings: [{ ...finding, claim: 'c'.repeat(501) }] }, 'review_delta.prior_findings[0].claim is longer than 500 characters'],
        [{ ...good, prior_findings: Array.from({ length: 65 }, (_unused, index) => ({ ...finding, id: `F${index}` })) },
          'review_delta.prior_findings carries 65 findings; at most 64 are accepted — with more, review the whole change as a first round'],
      ];
      for (const [delta, detail] of malformed) {
        const res = await post('rev-bad', delta);
        expect(res.status, detail).toBe(400);
        expect(res.json['error'], detail).toBe('review_delta_invalid');
        expect(String(res.json['detail']), detail).toContain(detail);
        expect(res.json['retry_authorized'], detail).toBe(false);
      }
      expect(r.ledger.getJob('rev-bad')).toBeNull();
      expect(r.spawns.count).toBe(0);

      const admitted = await post('rev-good', { ...good, prior_findings: [
        { ...finding, anchor: 'src/flagged.ts:1-1' },
        { ...finding, id: 'R1-V2', anchor: 'record:triage-log', class: 'evidence' },
        { ...finding, id: 'R1-V3', anchor: 'record:spec', class: 'evidence' },
      ] });
      expect(admitted.status).toBe(202);
      // An empty prior_findings is none, at the boundary as in the service.
      const empty = await post('rev-empty', { ...good, prior_findings: [] });
      expect(empty.status).toBe(202);
      expect(r.spawns.count).toBe(2);
      expect(r.ledger.latestJobEvent('rev-good', REVIEW_DELTA_EVENT)!.payload).toMatchObject({
        round: 2, last_reviewed_sha: h.r1, delta_paths: ['src/added.ts', 'src/clean.ts', 'src/flagged.ts'],
      });
      expect(r.ledger.latestJobEvent('rev-empty', REVIEW_DELTA_EVENT)!.payload).toMatchObject({ prior_findings: [] });
    } finally {
      await http.close();
      r.close();
    }
  });

  it('answers 422 for a blind lens with prior findings, 400 for a target_base mismatch and 503 when no preflight is wired', async () => {
    const h = history();
    const r = rig();
    const bare = rig({ wired: false });
    const http = await serve(r);
    const unwired = await serve(bare);
    try {
      const delta = { round: 2, last_reviewed_sha: h.r1, prior_findings: [{ id: 'R1-E1', anchor: 'src/flagged.ts:1', class: 'behaviour', claim: 'off by one' }] };
      const blind = await http.post(httpReview('rev-blind', h, { review_role: 'blind', review_delta: delta }));
      expect(blind.status).toBe(422);
      expect(blind.json['error']).toBe('blind_input_refused');
      expect(blind.json['violations']).toEqual([expect.objectContaining({ code: 'prior-findings', where: 'review_delta.prior_findings' })]);
      const mismatch = await http.post(httpReview('rev-base', h, { target_base: h.base, review_delta: delta }));
      expect(mismatch.status).toBe(400);
      expect(mismatch.json['error']).toBe('review_delta_invalid');
      expect(String(mismatch.json['detail'])).toContain(`is not the round's target_base ${h.base}`);
      const missing = await unwired.post(httpReview('rev-unwired', h, { review_delta: delta }));
      expect(missing.status).toBe(503);
      expect(missing.json).toMatchObject({ error: 'review_source_unwired', retry_authorized: false });
      expect(String(missing.json['detail'])).toContain('review source preflight is not wired');
      for (const jobId of ['rev-blind', 'rev-base']) expect(r.ledger.getJob(jobId)).toBeNull();
      expect(bare.ledger.getJob('rev-unwired')).toBeNull();
      expect(r.spawns.count + bare.spawns.count).toBe(0);
    } finally {
      await http.close();
      await unwired.close();
      r.close();
      bare.close();
    }
  });
});

// ------------------------------------------------------------------
// #703: one full review, then a check of only the fixes.
// ------------------------------------------------------------------

const PARENT = 'job-1';
const FIX_FINDING: ReviewPriorFinding = { id: 'R1-E1', anchor: 'src/feature.ts:1', class: 'behaviour', claim: 'the limit is off by one' };
const REGRESSION = { path: 'test/regression.test.ts', reason: 'regression test for R1-E1' } as const;

/** Check out `parent` (detached) and commit the files on it. */
function commitOn(repo: FixtureRepo, parent: string, files: Readonly<Record<string, string>>, message: string): string {
  repo.git(['checkout', '--quiet', '--detach', parent]);
  return commitFiles(repo, files, message);
}

interface FixWorld {
  readonly repo: FixtureRepo;
  /** The base the lane was cut from, and origin/main. */
  readonly base: string;
  /** The head round 1 reviewed: the whole change. */
  readonly round: string;
}

/** A parent job with its lane, the base the worktree manager recorded and
 * origin/main at that base; the change at `round`, which a full round of
 * two lenses reviewed. */
async function fixWorld(r: Rig, jobId = PARENT, options: { readonly recordBase?: boolean } = {}): Promise<FixWorld> {
  const repo = makeFixtureRepo('fix-app');
  repos.push(repo);
  const base = commitFiles(repo, { 'src/app.ts': 'export const app = 1;\n', 'docs/guide.md': 'guide\n' }, 'base');
  repo.git(['update-ref', 'refs/remotes/origin/main', base]);
  const round = commitOn(repo, base, {
    'src/feature.ts': 'export const limit = 10;\n',
    'test/feature.test.ts': 'feature test\n',
  }, 'the change');
  r.ledger.addJob({ id: jobId, repo: 'fix-app', title: jobId, briefing: 'the change' });
  await r.worktrees.createJobWorktree({ repoPath: repo.path, jobId });
  if (options.recordBase !== false) {
    r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId, payload: { id: jobId, base_branch: 'main', base_sha: base } });
  }
  lensAt(r, round, { parent: jobId });
  lensAt(r, round, { parent: jobId });
  return { repo, base, round };
}

let lensCount = 0;

/** A delivered review job of the parent on `head`: a round's lens, or a
 * fix-check's (its delta record says so). */
function lensAt(r: Rig, head: string, options: { readonly parent?: string; readonly kind?: 'round' | 'fix-check' | 'legacy'; readonly from?: string } = {}): string {
  lensCount += 1;
  // Padded: jobs made in the same millisecond list by id.
  const id = `lens-${String(lensCount).padStart(4, '0')}`;
  r.ledger.addJob({ id, repo: 'fix-app', title: id, briefing: 'review', deliverable: 'review', parentJobId: options.parent ?? PARENT, targetSha: head });
  const from = options.from ?? head;
  const delta = { round: 2, last_reviewed_sha: from, target_sha: head, range_commits: 1, delta_paths: [], prior_findings: [] };
  if (options.kind === 'fix-check') {
    r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: id, payload: {
      ...delta, kind: 'fix-check', round_head: from, carry_receipt: null, outside_reviewed: [],
    } });
  } else if (options.kind === 'legacy') {
    r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: id, payload: delta });
  }
  r.ledger.setJobStatus(id, 'working');
  r.ledger.setJobStatus(id, 'delivered');
  return id;
}

function fixCheck(jobId: string, w: FixWorld, target: string, start: string, delta: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) {
  return review(jobId, w.repo.path, target, {
    parentJobId: PARENT,
    reviewDelta: { round: 2, lastReviewedSha: start, priorFindings: [FIX_FINDING], kind: 'fix-check', ...delta },
    ...extra,
  });
}

async function refusedWith(r: Rig, promise: Promise<unknown>, jobId: string, text: string): Promise<void> {
  const error = await rejection(promise);
  expect(error, text).toBeInstanceOf(ReviewDeltaError);
  expect((error as Error).message, text).toContain(text);
  expect(r.ledger.getJob(jobId), text).toBeNull();
}

describe('fix-checks (#703, service)', () => {
  it('admits a fix-check of one commit on a head a full round reviewed, records what it stands on and briefs each lens with the outside paths, never the reasons', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, {
        'src/feature.ts': 'export const limit = 11;\n',
        [REGRESSION.path]: 'regression\n',
      }, 'review fixes');

      const claims = await r.service.dispatch(fixCheck('rev-claims', w, fix, w.round, { outsideReviewed: [REGRESSION] }));
      expect((await claims.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-claims', REVIEW_DELTA_EVENT)!.payload).toEqual({
        round: 2, last_reviewed_sha: w.round, target_sha: fix, range_commits: 1,
        delta_paths: ['src/feature.ts', REGRESSION.path], prior_findings: [{ ...FIX_FINDING }],
        kind: 'fix-check', round_head: w.round, carry_receipt: null, outside_reviewed: [{ ...REGRESSION }],
      });
      const block = deltaBlock(r.prompts[0]!);
      expect(block[0]).toBe('REVIEW DELTA (round 2: a focused check of one commit, not a full round; the host read it from git):');
      expect(block).toContain('- R1-E1 [behaviour] src/feature.ts:1 (changed in this delta): the limit is off by one');
      // M2 (#703 review): no lens reads the commissioner's reasons — the
      // edge-case lens gets no claims, the intent lens no author's
      // explanation. Each judges the outside file for itself.
      expect(block).toContain('Files this commit changes outside the change the last full round reviewed (1): say for each whether it changes behaviour; one that does is a finding.');
      expect(block).toContain(`- ${REGRESSION.path}`);
      expect(r.prompts[0]).not.toContain(REGRESSION.reason);
      expect(block.at(-1)).toBe(CLAIMS_SCOPE);
      // A fresh session of the lane is briefed from the record, the same block.
      expect(freshReviewInput(r.ledger, 'rev-claims', claims.worktree.path)[1]).toBe(block.join('\n'));

      // The blind lens is told the same: the files, never the reasons.
      const blind = await r.service.dispatch(fixCheck('rev-blind', w, fix, w.round, { priorFindings: [], outsideReviewed: [REGRESSION] }, {
        reviewRole: 'blind',
        inputPackage: { baseSha: w.round, targetSha: fix, files: [{ path: 'src/feature.ts', content: 'export const limit = 11;\n' }] },
      }));
      expect((await blind.settled).ok).toBe(true);
      const blindBlock = deltaBlock(r.prompts[1]!);
      expect(blindBlock).toContain('Files this commit changes outside the change the last full round reviewed (1): say for each whether it changes behaviour; one that does is a finding.');
      expect(blindBlock).toContain(`- ${REGRESSION.path}`);
      expect(r.prompts[1]).not.toContain(REGRESSION.reason);
      expect(r.prompts[1]).not.toContain('Findings to re-check');
      expect(blindBlock.at(-1)).toBe(BLIND_SCOPE);
      expect(freshReviewInput(r.ledger, 'rev-blind', blind.worktree.path).join('\n')).not.toContain(REGRESSION.reason);

      // A full round still reads exactly as before: it names no outside files.
      const full = await r.service.dispatch(review('rev-round', w.repo.path, fix, {
        parentJobId: PARENT, reviewDelta: { round: 2, lastReviewedSha: w.round, priorFindings: [FIX_FINDING] },
      }));
      expect((await full.settled).ok).toBe(true);
      expect(deltaBlock(r.prompts[2]!)[0]).toBe('REVIEW DELTA (round 2: this round is incremental; the host read the delta from git):');
      expect(r.ledger.latestJobEvent('rev-round', REVIEW_DELTA_EVENT)!.payload).toMatchObject({ kind: 'round' });
      expect(r.ledger.latestJobEvent('rev-round', REVIEW_DELTA_EVENT)!.payload).not.toHaveProperty('round_head');

      // A fix-check record missing what it stood on is malformed, never re-briefed.
      const recorded = r.ledger.latestJobEvent('rev-claims', REVIEW_DELTA_EVENT)!.payload as Record<string, unknown>;
      for (const broken of [{ round_head: undefined }, { carry_receipt: 'seq-1' }, { outside_reviewed: [{ path: REGRESSION.path }] }, { outside_reviewed: undefined }]) {
        r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-claims', payload: { ...recorded, ...broken } });
        expect(() => freshReviewInput(r.ledger, 'rev-claims', claims.worktree.path), JSON.stringify(broken)).toThrow(/review delta record \(event \d+\) is malformed/u);
      }
    } finally {
      r.close();
    }
  });

  it('starts a fix-check only from a head a full round reviewed: never from one only a fix-check reviewed, while a replacement on the same head stays allowed', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      lensAt(r, fix, { kind: 'fix-check', from: w.round });
      const again = commitOn(w.repo, fix, { 'src/feature.ts': 'export const limit = 12;\n' }, 'a second fix');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-chain', w, again, fix)), 'rev-chain',
        `review_delta.last_reviewed_sha ${fix} was not reviewed by a full round of job "${PARENT}"`);
      // A head nobody reviewed is refused the same way.
      await refusedWith(r, r.service.dispatch(fixCheck('rev-nobody', w, fix, w.base)), 'rev-nobody', 'A focused check starts only from a head a full round reviewed');

      // A replacement for a fix-check lens that failed on the same commit starts from the same round head.
      const replacement = await r.service.dispatch(fixCheck('rev-replacement', w, fix, w.round));
      expect((await replacement.settled).ok).toBe(true);
      // One lone round review at the fix-checked head does not make it a
      // round head: a full round there has as many lenses as the round before.
      lensAt(r, fix);
      await refusedWith(r, r.service.dispatch(fixCheck('rev-lone', w, again, fix)), 'rev-lone',
        `review_delta.last_reviewed_sha ${fix} was not reviewed by a full round of job "${PARENT}"`);
      expect(r.service.reviewRounds(PARENT).heads.find((head) => head.sha === fix)).toMatchObject({
        kind: 'round', counted_rounds: 1, rounds_needed: 2, round_head: false,
      });
      // Once a full round reviews the fixed head, a check of the next fix starts from it.
      lensAt(r, fix);
      const next = await r.service.dispatch(fixCheck('rev-next', w, again, fix));
      expect((await next.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-next', REVIEW_DELTA_EVENT)!.payload).toMatchObject({ round_head: fix, carry_receipt: null });
    } finally {
      r.close();
    }
  });

  it('starts a fix-check from a head carried from a full round, naming the receipt, but not from one carried from a fix-check', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const docs = commitOn(w.repo, w.round, { 'docs/guide.md': 'guide, corrected\n' }, 'docs');
      w.repo.git(['update-ref', `refs/heads/gru/${PARENT}`, docs]);
      const carried = r.service.coverageCarry(PARENT, { lastReviewedSha: w.round, targetSha: docs });
      // The answer and its receipt name the kind of review the source head had.
      expect(carried).toMatchObject({ carried: true, class: 'documentation', source_kind: 'round' });
      const receipt = (carried as { readonly receipt: number }).receipt;
      expect(r.ledger.latestJobEvent(PARENT, COVERAGE_CARRIED_EVENT)!.payload).toMatchObject({ source_kind: 'round' });
      const fix = commitOn(w.repo, docs, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      const outcome = await r.service.dispatch(fixCheck('rev-carried', w, fix, docs));
      expect((await outcome.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-carried', REVIEW_DELTA_EVENT)!.payload).toMatchObject({
        kind: 'fix-check', last_reviewed_sha: docs, round_head: w.round, carry_receipt: receipt,
      });

      // A carry from a head only a fix-check reviewed brings no full round's coverage.
      const fixChecked = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes again');
      lensAt(r, fixChecked, { kind: 'fix-check', from: w.round });
      const docs2 = commitOn(w.repo, fixChecked, { 'docs/guide.md': 'guide, corrected twice\n' }, 'docs again');
      w.repo.git(['update-ref', `refs/heads/gru/${PARENT}`, docs2]);
      expect(r.service.coverageCarry(PARENT, { lastReviewedSha: fixChecked, targetSha: docs2 })).toMatchObject({ carried: true, source_kind: 'fix-check' });
      const later = commitOn(w.repo, docs2, { 'src/feature.ts': 'export const limit = 12;\n' }, 'a second fix');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-carried-check', w, later, docs2)), 'rev-carried-check',
        'no carried receipt brings a full round\'s coverage to it');

      // A head only a lone round review covered carries as a partial round.
      const lone = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 15;\n' }, 'a lone round');
      lensAt(r, lone);
      const docs4 = commitOn(w.repo, lone, { 'docs/guide.md': 'guide, corrected a fourth way\n' }, 'docs, fourth');
      w.repo.git(['update-ref', `refs/heads/gru/${PARENT}`, docs4]);
      expect(r.service.coverageCarry(PARENT, { lastReviewedSha: lone, targetSha: docs4 })).toMatchObject({ carried: true, source_kind: 'partial-round' });

      // A receipt recorded before kinds reads as unknown.
      const docs3 = commitOn(w.repo, w.round, { 'docs/guide.md': 'guide, corrected a third way\n' }, 'docs, third');
      w.repo.git(['update-ref', `refs/heads/gru/${PARENT}`, docs3]);
      const old = r.ledger.appendCustomEvent({ kind: COVERAGE_CARRIED_EVENT, jobId: PARENT, payload: {
        range: `${w.round}..${docs3}`, last_reviewed_sha: w.round, target_sha: docs3, class: 'documentation', lane_base_sha: w.base,
      } });
      expect(r.service.coverageCarry(PARENT, { lastReviewedSha: w.round, targetSha: docs3 }))
        .toEqual({ carried: true, class: 'documentation', receipt: old.seq, source_kind: 'unknown' });

      // A receipt judged under another lane base never starts a fix-check.
      r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: PARENT, payload: { id: PARENT, base_branch: 'main', base_sha: w.round } });
      await refusedWith(r, r.service.dispatch(fixCheck('rev-old-base', w, fix, docs)), 'rev-old-base',
        'no carried receipt brings a full round\'s coverage to it');
    } finally {
      r.close();
    }
  });

  it('checks one fix commit with one parent, and only for a claims lens that names the findings it answers', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const first = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'fix one');
      const second = commitOn(w.repo, first, { 'src/feature.ts': 'export const limit = 12;\n' }, 'fix two');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-two', w, second, w.round)), 'rev-two',
        `a fix-check checks one fix commit with one parent on the reviewed head, but ${w.round}..${second} holds 2 commits — a full round is earned`);
      const merge = w.repo.git([...IDENTITY, 'commit-tree', `${w.round}^{tree}`, '-p', w.round, '-p', w.base, '-m', 'a merge']);
      await refusedWith(r, r.service.dispatch(fixCheck('rev-merge', w, merge, w.round)), 'rev-merge', `${merge} is a merge commit`);
      await refusedWith(r, r.service.dispatch(fixCheck('rev-none', w, first, w.round, { priorFindings: [] })), 'rev-none',
        'a fix-check answers the findings this lens raised — name them in review_delta.prior_findings');
      await refusedWith(r, r.service.dispatch(review('rev-orphan', w.repo.path, first, {
        reviewDelta: { round: 2, lastReviewedSha: w.round, priorFindings: [FIX_FINDING], kind: 'fix-check' },
      })), 'rev-orphan', 'a fix-check is commissioned by the job whose change it checks: send parent_job_id');
      expect(r.spawns.count).toBe(0);
    } finally {
      r.close();
    }
  });

  it('refuses a fix that changes a file outside the reviewed change unless it is named with a reason, and refuses a name that does not fit', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const withTest = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [REGRESSION.path]: 'regression\n' }, 'fix and test');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-unnamed', w, withTest, w.round)), 'rev-unnamed',
        `the fix commit changes 1 file(s) outside the change the round reviewed ("${REGRESSION.path}"): name each in review_delta.outside_reviewed`);
      const inside = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'fix only');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-absent', w, inside, w.round, { outsideReviewed: [REGRESSION] })), 'rev-absent',
        `review_delta.outside_reviewed names "${REGRESSION.path}", which the fix commit does not change; every file it changes outside the reviewed change is already named`);
      // A misspelling (another case, git's quoted form, NFD) is refused with git's own spelling of what is still unnamed.
      const accented = 'test/régression.test.ts';
      const withAccent = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [accented]: 'regression\n' }, 'fix and an accented test');
      for (const misspelled of ['test/Régression.test.ts', '"test/r\\303\\251gression.test.ts"', accented.normalize('NFD')]) {
        await refusedWith(r, r.service.dispatch(fixCheck('rev-misspelled', w, withAccent, w.round, { outsideReviewed: [{ path: misspelled, reason: 'regression test for R1-E1' }] })),
          'rev-misspelled', `which the fix commit does not change; the files it changes outside the reviewed change still unnamed, exactly as git spells them, are "${accented}"`);
      }
      // Only what is still unnamed is listed: a file named rightly is not.
      const both = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [accented]: 'regression\n', [REGRESSION.path]: 'regression\n' }, 'fix and two tests');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-misspelled-one', w, both, w.round, {
        outsideReviewed: [REGRESSION, { path: 'test/Régression.test.ts', reason: 'regression test for R1-E1' }],
      })), 'rev-misspelled-one', `exactly as git spells them, are "${accented}"`);
      const message = ((await rejection(r.service.dispatch(fixCheck('rev-misspelled-one', w, both, w.round, {
        outsideReviewed: [REGRESSION, { path: 'test/Régression.test.ts', reason: 'regression test for R1-E1' }],
      })))) as Error).message;
      expect(message).not.toContain(`"${REGRESSION.path}"`);
      await refusedWith(r, r.service.dispatch(fixCheck('rev-in', w, inside, w.round, { outsideReviewed: [{ path: 'src/feature.ts', reason: 'only a rename' }] })), 'rev-in',
        'review_delta.outside_reviewed names "src/feature.ts", which is inside the change the round reviewed: name only files outside it');
      // A file the base holds but the change never touched is outside it too.
      const baseFile = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', 'src/app.ts': 'export const app = 2;\n' }, 'fix reaches the app');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-app', w, baseFile, w.round)), 'rev-app', '("src/app.ts")');
      const named = await r.service.dispatch(fixCheck('rev-named', w, withTest, w.round, { outsideReviewed: [REGRESSION] }));
      expect((await named.settled).ok).toBe(true);
    } finally {
      r.close();
    }
  });

  it('an earned round on the fix commit itself reaches every lens: the one that fix-checked it starts from its last full-round head', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const round = (jobId: string, from: string) => r.service.dispatch(review(jobId, w.repo.path, fix, {
        parentJobId: PARENT, reviewDelta: { round: 3, lastReviewedSha: from, priorFindings: [], kind: 'round' },
      }));
      const deliver = (jobId: string): void => { r.ledger.setJobStatus(jobId, 'delivered'); };
      const standing = () => r.service.reviewRounds(PARENT).heads.find((head) => head.sha === fix);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [REGRESSION.path]: 'regression\n' }, 'review fixes');
      // Lens A checks the fix; the file outside changes behaviour, as intended: the full round runs on the fix itself.
      // A fix-check that has not delivered names nothing.
      r.ledger.addJob({ id: 'rev-pending-check', repo: 'fix-app', title: 'pending', briefing: 'review', deliverable: 'review', parentJobId: PARENT, targetSha: fix });
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-pending-check', payload: {
        round: 2, last_reviewed_sha: w.round, target_sha: fix, range_commits: 1, delta_paths: [], prior_findings: [],
        kind: 'fix-check', round_head: w.round, carry_receipt: null, outside_reviewed: [],
      } });
      r.ledger.setJobStatus('rev-pending-check', 'working');
      expect(((await rejection(round('rev-a-early', fix))) as Error).message).not.toContain('A fix-check was delivered');
      const check = await r.service.dispatch(fixCheck('rev-a-check', w, fix, w.round, { outsideReviewed: [REGRESSION] }));
      expect((await check.settled).ok).toBe(true);
      deliver('rev-a-check');
      // A fix-check asked with nothing new is not pointed at a round.
      const again = await rejection(r.service.dispatch(fixCheck('rev-a-again', w, fix, fix, { outsideReviewed: [REGRESSION] })));
      expect((again as Error).message).toContain('nothing new since the last reviewed head');
      expect((again as Error).message).not.toContain('A fix-check was delivered');
      // Lens B: from its last counted head, the round head.
      const b = await round('rev-b-round', w.round);
      expect((await b.settled).ok).toBe(true);
      deliver('rev-b-round');
      expect(standing()).toMatchObject({ counted_rounds: 1, rounds_needed: 2, round_head: false });
      // Lens A from its last counted head (the fix it checked): refused, naming the route.
      await refusedWith(r, round('rev-a-empty', fix), 'rev-a-empty',
        `A fix-check was delivered on ${fix}: if this lens's review of it was that fix-check and a full round is earned on it, ` +
        `commission the lens's round from its last full-round head instead (the check stood on ${w.round}): set review_delta.last_reviewed_sha and target_base to it`);
      // From its last full-round head: admitted, and the fix commit is a round head.
      const a = await round('rev-a-round', w.round);
      expect((await a.settled).ok).toBe(true);
      deliver('rev-a-round');
      expect(standing()).toMatchObject({ counted_rounds: 2, rounds_needed: 2, round_head: true });
      // A head no fix-check was delivered on gets the plain refusal.
      const plain = await rejection(r.service.dispatch(review('rev-plain', w.repo.path, w.round, {
        parentJobId: PARENT, reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' },
      })));
      expect((plain as Error).message).toContain('nothing new since the last reviewed head');
      expect((plain as Error).message).not.toContain('A fix-check was delivered');
    } finally {
      r.close();
    }
  });

  it('refuses a fix-check, and names no merge base for a red head, when the round head and origin/main have more than one merge base', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      // A criss-cross history: the lane merged y into x, main merged x into y.
      const x = commitOn(w.repo, w.base, { 'src/x.ts': 'x\n' }, 'x');
      const y = commitOn(w.repo, w.base, { 'src/y.ts': 'y\n' }, 'y');
      w.repo.git(['checkout', '--quiet', '--detach', x]);
      w.repo.git([...IDENTITY, 'merge', '--quiet', '--no-edit', y]);
      const laneMerge = w.repo.head();
      w.repo.git(['checkout', '--quiet', '--detach', y]);
      w.repo.git([...IDENTITY, 'merge', '--quiet', '--no-edit', x]);
      w.repo.git(['update-ref', 'refs/remotes/origin/main', w.repo.head()]);
      const round = commitOn(w.repo, laneMerge, { 'src/feature.ts': 'export const limit = 10;\n' }, 'the change');
      lensAt(r, round);
      lensAt(r, round);
      const fix = commitOn(w.repo, round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-criss-cross', w, fix, round)), 'rev-criss-cross',
        'cannot be read against origin/main (no single merge base with origin/main) — a full round is earned');
      verificationRun(r, 'full', fix, false);
      const red = (await rejection(r.service.dispatch(review('rev-red', w.repo.path, fix, { parentJobId: PARENT })))) as ReviewHeadFailingError;
      expect(red).toBeInstanceOf(ReviewHeadFailingError);
      expect(red.mergeBaseSha).toBeNull();
      expect(red.message).toContain("The lane's merge base cannot be read (no single merge base with origin/main)");
    } finally {
      r.close();
    }
  });

  it('refuses a fix-check when the change the round reviewed cannot be read: no recorded lane base, or no base branch', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r, PARENT, { recordBase: false });
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      await refusedWith(r, r.service.dispatch(fixCheck('rev-unrecorded', w, fix, w.round)), 'rev-unrecorded',
        `job "${PARENT}" has no recorded base for its lane, so the change its round reviewed cannot be read — a full round is earned`);
      r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: PARENT, payload: { id: PARENT, base_branch: 'trunk', base_sha: w.base } });
      await refusedWith(r, r.service.dispatch(fixCheck('rev-no-branch', w, fix, w.round)), 'rev-no-branch',
        'cannot be read against origin/trunk (the base branch origin/trunk is not in the repository)');
    } finally {
      r.close();
    }
  });
});

/** A completed verification run of the parent on `sha`, as the scheduler records it. */
function verificationRun(r: Rig, scope: string, sha: string, ok: boolean, options: { readonly dirty?: boolean; readonly timedOut?: boolean; readonly jobId?: string } = {}): void {
  lensCount += 1;
  r.ledger.appendCustomEvent({ kind: 'verification.completed', jobId: options.jobId ?? PARENT, payload: {
    run_id: `run-${lensCount}`, scope, sha, ok, exit_code: ok ? 0 : 1, timed_out: options.timedOut === true,
    signal: null, tracked_dirty: options.dirty === true,
  } });
}

describe('a replaced review (#703 review round 3)', () => {
  it('a replaced lens does not raise the bar: the replacement takes its place, the head and the next round read 2 of 2, and the hand-off is reached', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const standing = (sha: string) => r.service.reviewRounds(PARENT).heads.find((head) => head.sha === sha)!;
      const [a1, b] = standing(w.round).jobs;
      const missing = 'its report said the content was missing';
      // D1: lens A's report came back unusable; its replacement reviews the same head, naming it.
      const a2 = await r.service.dispatch(review('rev-a2', w.repo.path, w.round, { parentJobId: PARENT, replacesReview: { jobId: a1!, reason: missing } }));
      expect((await a2.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-a2', REVIEW_REPLACES_EVENT)!.payload).toEqual({ replaces: a1, reason: missing, target_sha: w.round, kind: 'round' });
      expect(standing(w.round)).toMatchObject({
        jobs: [a1, b, 'rev-a2'], counted_reviews: 2, counted_rounds: 2, rounds_needed: 1, round_head: true,
        replaced: [{ job_id: a1, replaced_by: 'rev-a2', reason: missing }],
      });
      // The fix is checked; a medium earns a full round on G, with both lenses.
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      const check = await r.service.dispatch(fixCheck('rev-f-check', w, fix, w.round));
      expect((await check.settled).ok).toBe(true);
      const g = commitOn(w.repo, fix, { 'src/feature.ts': 'export const limit = 12;\n' }, 'the medium, fixed');
      for (const jobId of ['rev-g-a', 'rev-g-b']) {
        const lens = await r.service.dispatch(review(jobId, w.repo.path, g, {
          parentJobId: PARENT, reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' },
        }));
        expect((await lens.settled).ok).toBe(true);
      }
      expect(standing(g)).toMatchObject({ counted_rounds: 2, rounds_needed: 2, round_head: true, replaced: [] });
      // A fix-check from G is admitted, and G2 is fix-checked: the hand-off is reached.
      const g2 = commitOn(w.repo, g, { 'src/feature.ts': 'export const limit = 13;\n' }, 'the next fix');
      const last = await r.service.dispatch(fixCheck('rev-g2-check', w, g2, g));
      expect((await last.settled).ok).toBe(true);
      expect(standing(g2)).toMatchObject({ kind: 'fix-check', counted_reviews: 1 });

      // Anything but the same lane, head and kind is refused by name, before any job row.
      r.ledger.addJob({ id: 'job-2', repo: 'fix-app', title: 'job-2', briefing: 'another change' });
      lensAt(r, w.round, { parent: 'job-2' });
      const otherLane = `lens-${String(lensCount).padStart(4, '0')}`;
      const replacing = (jobId: string, target: string, replaces: string, extra: Record<string, unknown> = {}) =>
        r.service.dispatch(review(jobId, w.repo.path, target, { parentJobId: PARENT, replacesReview: { jobId: replaces, reason: missing }, ...extra }));
      for (const [jobId, attempt, text] of [
        ['rev-x-unknown', replacing('rev-x-unknown', w.round, 'no-such-review'), 'names "no-such-review", which is not a job'],
        ['rev-x-parent', replacing('rev-x-parent', w.round, PARENT), `names "${PARENT}", which is not a review`],
        ['rev-x-lane', replacing('rev-x-lane', w.round, otherLane), 'which job "job-2" commissioned, not "job-1": a replacement stays in the same lane'],
        ['rev-x-head', replacing('rev-x-head', g, b!, { reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' } }), `which reviewed ${w.round}, not ${g}: a replacement reviews the same head`],
        ['rev-x-kind', replacing('rev-x-kind', fix, 'rev-f-check', { reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' } }), 'which was a fix-check, not a round: a replacement is the same kind of review'],
        ['rev-x-again', replacing('rev-x-again', w.round, a1!), `which "rev-a2" already replaced`],
        ['rev-x-self', replacing('rev-x-self', w.round, 'rev-x-self'), 'which is this review itself'],
        ['rev-x-orphan', r.service.dispatch(review('rev-x-orphan', w.repo.path, w.round, { replacesReview: { jobId: b!, reason: missing } })), 'only a review a job commissions'],
      ] as const) {
        const error = await rejection(attempt);
        expect(error, jobId).toBeInstanceOf(ReviewReplacementError);
        expect((error as Error).message, jobId).toContain(text);
        expect(r.ledger.getJob(jobId), jobId).toBeNull();
      }
    } finally {
      r.close();
    }
  });
});

describe('the ready gate before a first round (#703)', () => {
  it("refuses a first round on a head whose standing check last failed, until a passing run of that scope clears it; a job's own scopes and dirty runs never block", async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const head = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change, finished');
      const first = (jobId: string) => r.service.dispatch(review(jobId, w.repo.path, head, { parentJobId: PARENT }));

      verificationRun(r, 'full', head, true);
      verificationRun(r, 'full', head, false);
      const error = await rejection(first('rev-red'));
      expect(error).toBeInstanceOf(ReviewHeadFailingError);
      expect((error as Error).message).toContain(`the repository's own checks failed on ${head} (scope "full" run run-${lensCount} exit 1)`);
      expect((error as Error).message).toContain('a passing run clears this');
      expect(r.ledger.getJob('rev-red')).toBeNull();

      // A job's own scope may fail on purpose (proving a test fails first): it never blocks.
      r.ledger.declareJobVerifyScope({ jobId: PARENT, scope: 'red-first', command: 'make test-red', lint: { counts: {}, notChecked: [] } });
      verificationRun(r, 'red-first', head, false);
      // A dirty-tree run is no evidence either way: the newest clean run still decides.
      verificationRun(r, 'full', head, true, { dirty: true });
      await expect(first('rev-still-red')).rejects.toBeInstanceOf(ReviewHeadFailingError);
      verificationRun(r, 'quick', head, false, { timedOut: true });
      expect(((await rejection(first('rev-two-red'))) as ReviewHeadFailingError).failures.map((failure) => [failure.scope, failure.timedOut]))
        .toEqual([['full', false], ['quick', true]]);

      verificationRun(r, 'full', head, true);
      verificationRun(r, 'quick', head, true);
      const green = await first('rev-green');
      expect((await green.settled).ok).toBe(true);

      // Only a first round is gated: a later round, or a review without a parent job, is not.
      verificationRun(r, 'full', head, false);
      const later = await r.service.dispatch(review('rev-later', w.repo.path, head, {
        parentJobId: PARENT, reviewDelta: { round: 2, lastReviewedSha: w.round, priorFindings: [] },
      }));
      expect((await later.settled).ok).toBe(true);
      // A first round called round 2 — its last_reviewed_sha a head none of
      // this job's reviews was delivered on — is gated all the same.
      const disguised = await rejection(r.service.dispatch(review('rev-disguised', w.repo.path, head, {
        parentJobId: PARENT, reviewDelta: { round: 2, lastReviewedSha: w.base, priorFindings: [] },
      })));
      expect(disguised).toBeInstanceOf(ReviewHeadFailingError);
      expect(r.ledger.getJob('rev-disguised')).toBeNull();
      // A review there that has not delivered, or never will, answers nothing either.
      r.ledger.addJob({ id: 'rev-at-base', repo: 'fix-app', title: 'rev-at-base', briefing: 'review', deliverable: 'review', parentJobId: PARENT, targetSha: w.base });
      r.ledger.setJobStatus('rev-at-base', 'working');
      const fromWorking = () => r.service.dispatch(review('rev-from-undelivered', w.repo.path, head, {
        parentJobId: PARENT, reviewDelta: { round: 2, lastReviewedSha: w.base, priorFindings: [] },
      }));
      await expect(fromWorking()).rejects.toBeInstanceOf(ReviewHeadFailingError);
      r.ledger.setJobStatus('rev-at-base', 'blocked');
      r.ledger.setJobStatus('rev-at-base', 'binned');
      await expect(fromWorking()).rejects.toBeInstanceOf(ReviewHeadFailingError);
      // A fix-check from a head carried from a full round answers a review: not gated.
      const docs = commitOn(w.repo, w.round, { 'docs/guide.md': 'guide, corrected\n' }, 'docs');
      w.repo.git(['update-ref', `refs/heads/gru/${PARENT}`, docs]);
      expect(r.service.coverageCarry(PARENT, { lastReviewedSha: w.round, targetSha: docs })).toMatchObject({ carried: true });
      const fixOnDocs = commitOn(w.repo, docs, { 'src/feature.ts': 'export const limit = 12;\n' }, 'review fixes');
      verificationRun(r, 'full', fixOnDocs, false);
      const carriedCheck = await r.service.dispatch(fixCheck('rev-carried-check', w, fixOnDocs, docs));
      expect((await carriedCheck.settled).ok).toBe(true);
      // Another job's runs on the same commit never gate this job's review.
      const other = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 13;\n' }, 'another head');
      r.ledger.addJob({ id: 'job-other', repo: 'fix-app', title: 'another job', briefing: 'another change' });
      verificationRun(r, 'full', other, false, { jobId: 'job-other' });
      const notOurs = await r.service.dispatch(review('rev-not-ours', w.repo.path, other, { parentJobId: PARENT }));
      expect((await notOurs.settled).ok).toBe(true);
      const orphan = await r.service.dispatch(review('rev-orphan', w.repo.path, head));
      expect((await orphan.settled).ok).toBe(true);
    } finally {
      r.close();
    }
  });
});

describe('blind coverage across review kinds on one head (#703 review)', () => {
  it("a blind fix-check on a commit does not own the blind lens of a full round later earned on it, while two blind reviews of one kind still do", async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      const blindInput = { reviewRole: 'blind', inputPackage: { baseSha: w.round, targetSha: fix, files: [{ path: 'src/feature.ts', content: 'export const limit = 11;\n' }] } };
      // A sibling whose kind cannot be read might own the coverage: refused by name, never replaced.
      const claims = await r.service.dispatch(fixCheck('rev-claims', w, fix, w.round));
      expect((await claims.settled).ok).toBe(true);
      const recorded = r.ledger.latestJobEvent('rev-claims', REVIEW_DELTA_EVENT)!.payload as Record<string, unknown>;
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-claims', payload: { ...recorded, round_head: undefined } });
      const unreadable = await rejection(r.service.dispatch(fixCheck('rev-blind-unreadable', w, fix, w.round, { priorFindings: [] }, blindInput)));
      expect((unreadable as BlindInputRefusal).code).toBe('blind_coverage_unreadable');
      expect((unreadable as Error).message).toContain('the review kind of sibling review "rev-claims" cannot be read');
      r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId: 'rev-claims', payload: recorded });

      const check = await r.service.dispatch(fixCheck('rev-blind-check', w, fix, w.round, { priorFindings: [] }, blindInput));
      expect((await check.settled).ok).toBe(true);
      expect(blindCoverageOf(r.ledger, 'rev-blind-check').qualifying).toBe(true);

      // The check found a behaviour change outside the reviewed change: a full round on the same commit.
      const round = await r.service.dispatch(review('rev-blind-round', w.repo.path, fix, {
        parentJobId: PARENT, reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' }, ...blindInput,
      }));
      expect((await round.settled).ok).toBe(true);
      expect(blindCoverageOf(r.ledger, 'rev-blind-round').qualifying).toBe(true);

      // #513 stands within one kind: a second blind full round of that commit is owned.
      const again = await rejection(r.service.dispatch(review('rev-blind-round-2', w.repo.path, fix, {
        parentJobId: PARENT, reviewDelta: { round: 3, lastReviewedSha: w.round, priorFindings: [], kind: 'round' }, ...blindInput,
      })));
      expect(again).toBeInstanceOf(BlindInputRefusal);
      expect((again as BlindInputRefusal).code).toBe('blind_coverage_owned');
      expect((again as Error).message).toContain('"rev-blind-round"');
      // And a second blind fix-check of it is owned by the first.
      const checkAgain = await rejection(r.service.dispatch(fixCheck('rev-blind-check-2', w, fix, w.round, { priorFindings: [] }, blindInput)));
      expect((checkAgain as BlindInputRefusal).code).toBe('blind_coverage_owned');
      expect((checkAgain as Error).message).toContain('"rev-blind-check"');
    } finally {
      r.close();
    }
  });
});

describe('a head red the way its base is (#703 review, M4)', () => {
  it("starts a first round on a red head only when the newest clean run of each failing scope on the lane's merge base failed too, and records it", async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const head = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change, finished');
      const first = (jobId: string) => r.service.dispatch(review(jobId, w.repo.path, head, { parentJobId: PARENT }));
      verificationRun(r, 'full', head, false);
      const headRun = `run-${lensCount}`;

      // No run at the merge base yet: refused, naming where to show it.
      const unshown = await rejection(first('rev-unshown'));
      expect(unshown).toBeInstanceOf(ReviewHeadFailingError);
      expect((unshown as ReviewHeadFailingError).mergeBaseSha).toBe(w.base);
      expect((unshown as Error).message).toContain(`show that the same scope fails on the lane's merge base ${w.base} too`);
      // It passes there: the change caused it.
      verificationRun(r, 'full', w.base, true);
      await expect(first('rev-ours')).rejects.toBeInstanceOf(ReviewHeadFailingError);
      // A dirty failing run at the base is no evidence.
      verificationRun(r, 'full', w.base, false, { dirty: true });
      await expect(first('rev-dirty-base')).rejects.toBeInstanceOf(ReviewHeadFailingError);

      // It fails on the base too: the round starts, and its record says why.
      verificationRun(r, 'full', w.base, false);
      const baseRun = `run-${lensCount}`;
      const started = await first('rev-red-on-base');
      expect((await started.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-red-on-base', REVIEW_HEAD_RED_ON_BASE_EVENT)!.payload).toEqual({
        target_sha: head, merge_base_sha: w.base, base_branch: 'main',
        scopes: [{ scope: 'full', head: { run_id: headRun, exit_code: 1, timed_out: false }, base: { run_id: baseRun, exit_code: 1, timed_out: false } }],
      });

      // A second scope red on the head alone still blocks, and only it is named.
      verificationRun(r, 'quick', head, false);
      const mixed = (await rejection(first('rev-mixed'))) as ReviewHeadFailingError;
      expect(mixed.failures.map((failure) => failure.scope)).toEqual(['quick']);
      verificationRun(r, 'quick', head, true);
      // A green head records nothing.
      verificationRun(r, 'full', head, true);
      const green = await first('rev-green');
      expect((await green.settled).ok).toBe(true);
      expect(r.ledger.latestJobEvent('rev-green', REVIEW_HEAD_RED_ON_BASE_EVENT)).toBeNull();
    } finally {
      r.close();
    }
  });

  it('refuses a red head whose merge base cannot be read, and says to report blocked', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r, PARENT, { recordBase: false });
      const head = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change, finished');
      verificationRun(r, 'full', head, false);
      verificationRun(r, 'full', w.base, false);
      const error = (await rejection(r.service.dispatch(review('rev-no-base', w.repo.path, head, { parentJobId: PARENT })))) as ReviewHeadFailingError;
      expect(error).toBeInstanceOf(ReviewHeadFailingError);
      expect(error.mergeBaseSha).toBeNull();
      expect(error.message).toContain("The lane's merge base cannot be read (its lane has no recorded base)");
      expect(error.message).toContain('report blocked with the failing run');
      expect(r.ledger.getJob('rev-no-base')).toBeNull();
    } finally {
      r.close();
    }
  });
});

describe('fix-checks and the ready gate (#703, HTTP)', () => {
  it('answers 400 for a malformed kind or outside_reviewed, 409 review_head_failing for a red head, and admits a fix-check', async () => {
    const r = rig();
    const http = await serve(r);
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [REGRESSION.path]: 'regression\n' }, 'review fixes');
      const finding = { id: 'R1-E1', anchor: 'src/feature.ts:1', class: 'behaviour', claim: 'the limit is off by one' };
      const good = { round: 2, last_reviewed_sha: w.round, prior_findings: [finding], kind: 'fix-check', outside_reviewed: [REGRESSION] };
      const post = (jobId: string, extra: Record<string, unknown>) => http.post({
        job_id: jobId, repo_path: w.repo.path, title: 'review', briefing: 'review the change',
        deliverable: 'review', target_ref: PR, target_sha: fix, parent_job_id: PARENT, ...extra,
      });
      const entry = (value: Record<string, unknown>) => ({ ...good, outside_reviewed: [{ ...REGRESSION, ...value }] });
      const malformed: readonly (readonly [unknown, string])[] = [
        [{ ...good, kind: 'focused' }, 'review_delta.kind must be one of round|fix-check (got "focused")'],
        [{ ...good, kind: null }, 'review_delta.kind must be one of round|fix-check (got null)'],
        [{ ...good, kind: 'round' }, 'review_delta.outside_reviewed applies to a fix-check only'],
        [{ ...good, outside_reviewed: REGRESSION }, 'review_delta.outside_reviewed must be an array'],
        [{ ...good, outside_reviewed: ['test/regression.test.ts'] }, 'review_delta.outside_reviewed[0] must be an object {path, reason}'],
        [entry({ why: 'x' }), 'review_delta.outside_reviewed[0] has unknown field "why"'],
        [entry({ reason: ' ' }), 'review_delta.outside_reviewed[0].reason must say why the file changes no behaviour'],
        [entry({ reason: 'one\ntwo' }), 'review_delta.outside_reviewed[0].reason must be one line'],
        [entry({ reason: 'r'.repeat(501) }), 'review_delta.outside_reviewed[0].reason is longer than 500 characters'],
        [entry({ path: '/etc/passwd' }), 'review_delta.outside_reviewed[0].path must be a repo-relative path inside the repository'],
        [entry({ path: '' }), 'review_delta.outside_reviewed[0].path must be a non-empty repo-relative path'],
        [entry({ path: 'test/../src/app.ts' }), 'review_delta.outside_reviewed[0].path must be a repo-relative path inside the repository'],
        [entry({ path: './test/t.ts' }), 'review_delta.outside_reviewed[0].path must be a repo-relative path inside the repository'],
        [entry({ path: 'test//t.ts' }), 'review_delta.outside_reviewed[0].path must be a repo-relative path inside the repository'],
        [entry({ path: 'test/t.ts\nreason: none' }), 'review_delta.outside_reviewed[0].path holds a control, separator or other line-unsafe character'],
        [entry({ path: ' test/t.ts' }), 'review_delta.outside_reviewed[0].path must not start or end with whitespace'],
        [{ ...good, outside_reviewed: [REGRESSION, REGRESSION] }, 'review_delta.outside_reviewed[1].path "test/regression.test.ts" is named twice'],
        [{ ...good, outside_reviewed: Array.from({ length: 65 }, (_unused, index) => ({ path: `test/t${index}.ts`, reason: 'a test' })) },
          'review_delta.outside_reviewed names 65 files; at most 64 are accepted'],
      ];
      for (const [delta, detail] of malformed) {
        const res = await post('rev-bad', { review_delta: delta });
        expect(res.status, detail).toBe(400);
        expect(res.json['error'], detail).toBe('review_delta_invalid');
        expect(String(res.json['detail']), detail).toContain(detail);
      }
      // #703: a replaces_review that is malformed, or names a review this one cannot replace.
      for (const [replaces, detail] of [
        ['lens-0001', 'replaces_review must be an object {job_id, reason}'],
        [{ job_id: 'lens-0001', reason: 'missing', why: 'x' }, 'replaces_review has unknown field "why"'],
        [{ job_id: ' lens-0001', reason: 'missing' }, 'replaces_review.job_id must be the id of the review it replaces'],
        [{ job_id: 'lens-0001', reason: '' }, 'replaces_review.reason must say why, in 1-500 characters on one line'],
        [{ job_id: 'lens-0001', reason: 'one\ntwo' }, 'replaces_review.reason must say why, in 1-500 characters on one line'],
        [{ job_id: 'lens-0001', reason: 'r'.repeat(501) }, 'replaces_review.reason must say why, in 1-500 characters on one line'],
        [{ job_id: 'no-such-review', reason: 'missing' }, 'replaces_review names "no-such-review", which is not a job'],
      ] as const) {
        const res = await post('rev-bad', { review_delta: good, replaces_review: replaces });
        expect(res.status, detail).toBe(400);
        expect(res.json, detail).toMatchObject({ error: 'review_replacement_invalid', retry_authorized: false });
        expect(String(res.json['detail']), detail).toContain(detail);
      }
      // A fix-check the service cannot admit is the same named refusal.
      const chained = await post('rev-chain', { review_delta: { ...good, last_reviewed_sha: w.base } });
      expect(chained.status).toBe(400);
      expect(String(chained.json['detail'])).toContain('a full round is earned');
      expect(r.ledger.getJob('rev-bad')).toBeNull();

      const admitted = await post('rev-good', { review_delta: good });
      expect(admitted.status).toBe(202);
      expect(r.ledger.latestJobEvent('rev-good', REVIEW_DELTA_EVENT)!.payload).toMatchObject({ kind: 'fix-check', outside_reviewed: [REGRESSION] });

      verificationRun(r, 'full', fix, false);
      const red = await post('rev-red', {});
      expect(red.status).toBe(409);
      expect(red.json).toMatchObject({
        error: 'review_head_failing', target_sha: fix, merge_base_sha: w.base, retry_authorized: false,
        scopes: [{ scope: 'full', run_id: `run-${lensCount}`, exit_code: 1, timed_out: false }],
      });
      expect(r.ledger.getJob('rev-red')).toBeNull();
    } finally {
      await http.close();
      r.close();
    }
  });
});

describe('reading the effect from the ledger (#703)', () => {
  it("counts a job's reviewer jobs, the heads full rounds reviewed and the heads only fix-checks reviewed, reading a delta without a kind as a round", async () => {
    const r = rig();
    const http = await serve(r);
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n' }, 'review fixes');
      const fixLens = lensAt(r, fix, { kind: 'fix-check', from: w.round });
      const later = commitOn(w.repo, fix, { 'src/feature.ts': 'export const limit = 12;\n' }, 'more');
      const legacy = lensAt(r, later, { kind: 'legacy', from: fix });
      // A head fix-checked first and then given a round reads as a round.
      const both = commitOn(w.repo, later, { 'src/feature.ts': 'export const limit = 13;\n' }, 'checked, then a round');
      lensAt(r, both, { kind: 'fix-check', from: later });
      lensAt(r, both);
      // A head whose only review never delivered is listed, never counted.
      const undelivered = commitOn(w.repo, both, { 'src/feature.ts': 'export const limit = 14;\n' }, 'reviewed by nobody');
      r.ledger.addJob({ id: 'lens-failed', repo: 'fix-app', title: 'lens-failed', briefing: 'review', deliverable: 'review', parentJobId: PARENT, targetSha: undelivered });
      r.ledger.setJobStatus('lens-failed', 'working');
      r.ledger.setJobStatus('lens-failed', 'blocked');
      r.ledger.setJobStatus('lens-failed', 'binned');
      const rounds = r.service.reviewRounds(PARENT);
      expect(rounds).toMatchObject({ job_id: PARENT, reviewer_jobs: 7, rounds: 3, fix_checks: 1 });
      expect(rounds.heads.map((head) => [head.sha, head.kind, head.jobs.length, head.counted_reviews])).toEqual([
        [w.round, 'round', 2, 2], [fix, 'fix-check', 1, 1], [later, 'round', 1, 1], [both, 'round', 2, 2], [undelivered, 'round', 1, 0],
      ]);
      expect(rounds.heads[1]!.jobs).toEqual([fixLens]);
      expect(rounds.heads[2]!.jobs).toEqual([legacy]);
      // What the service reads of each head's standing: the first round's two
      // lenses make it a round head; a lone round later does not.
      expect(rounds.heads.map((head) => [head.counted_rounds, head.rounds_needed, head.round_head])).toEqual([
        [2, 1, true], [0, 2, false], [1, 2, false], [1, 2, false], [0, 2, false],
      ]);

      const res = await fetch(`${http.url}/api/dispatch/jobs/${PARENT}/review-rounds`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual(JSON.parse(JSON.stringify(rounds)));
      const missing = await fetch(`${http.url}/api/dispatch/jobs/no-such-job/review-rounds`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(missing.status).toBe(404);
      const anonymous = await fetch(`${http.url}/api/dispatch/jobs/${PARENT}/review-rounds`);
      expect(anonymous.status).toBe(401);
    } finally {
      await http.close();
      r.close();
    }
  });

  it('reads a fix-check back with its kind of coverage and the files named outside the reviewed change', async () => {
    const r = rig();
    try {
      const w = await fixWorld(r);
      const fix = commitOn(w.repo, w.round, { 'src/feature.ts': 'export const limit = 11;\n', [REGRESSION.path]: 'regression\n' }, 'review fixes');
      for (const [jobId, kind] of [['rev-check', 'fix-check'], ['rev-full', 'round']] as const) {
        r.ledger.addJob({
          id: jobId, repo: 'fix-app', title: jobId, briefing: 'review', deliverable: 'review', parentJobId: PARENT, targetRef: PR, targetSha: fix,
          reviewRequest: { requestId: `${jobId}-request`, payloadSha256: 'a'.repeat(64) },
        });
        r.ledger.appendCustomEvent({ kind: REVIEW_DELTA_EVENT, jobId, payload: {
          round: 2, last_reviewed_sha: w.round, target_sha: fix, range_commits: 1, delta_paths: ['src/feature.ts', REGRESSION.path],
          prior_findings: [{ ...FIX_FINDING }], kind,
          ...(kind === 'fix-check' ? { round_head: w.round, carry_receipt: null, outside_reviewed: [{ ...REGRESSION }] } : {}),
        } });
        r.ledger.setJobStatus(jobId, 'working');
        r.ledger.setJobStatus(jobId, 'delivered');
      }
      expect(r.service.reviewRequest('rev-check')).toMatchObject({
        state: 'delivered', counts_as_coverage: true, coverage_kind: 'fix-check', outside_reviewed: [{ ...REGRESSION }],
        coverage_reason: `report delivered; a fix-check: it covers the one fix commit ${w.round}..${fix} for the findings it answers, ` +
          'not a full round — the lenses not commissioned for it have not seen that commit',
      });
      expect(r.service.reviewRequest('rev-full')).toMatchObject({
        state: 'delivered', counts_as_coverage: true, coverage_kind: 'round', outside_reviewed: [], coverage_reason: 'report delivered',
        replaced_by: null,
      });
      // #703: once a later review of its lens replaces it, it reads as on record and not counted.
      const replacement = await r.service.dispatch(review('rev-full-again', w.repo.path, fix, {
        parentJobId: PARENT, reviewDelta: { round: 2, lastReviewedSha: w.round, priorFindings: [FIX_FINDING], kind: 'round' },
        replacesReview: { jobId: 'rev-full', reason: 'its report said the content was missing' },
      }));
      expect((await replacement.settled).ok).toBe(true);
      expect(r.service.reviewRequest('rev-full')).toMatchObject({
        state: 'delivered', counts_as_coverage: false, replaced_by: 'rev-full-again',
        coverage_reason: 'report delivered, but review "rev-full-again" replaced it (its report said the content was missing): it is on record and no longer counts',
      });
    } finally {
      r.close();
    }
  });
});

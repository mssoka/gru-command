import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { BlindInputRefusal } from '../src/dispatch/blind-input.js';
import { freshReviewInput, ReviewInputUnavailableError } from '../src/dispatch/fix-directive.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';
import {
  gitReviewSourcePreflight,
  parseReviewDelta,
  REVIEW_DELTA_EVENT,
  REVIEW_DELTA_MAX_PATHS,
  ReviewDeltaError,
  ReviewSourceUnavailableError,
  type ReviewPriorFinding,
} from '../src/dispatch/review-source.js';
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
    ...(opts.wired === false ? {} : { reviewSource: gitReviewSourcePreflight }),
    spawner: async (role): Promise<AgentHandle> => {
      spawns.count += 1;
      return {
        role, id: `agent-${spawns.count}`, sessionFile: null, capabilities: CAPS,
        async prompt(text: string) { prompts.push(text); },
        async steer() {}, async followUp() {},
        subscribe() { return () => {}; },
        health() { return { state: 'idle', lastActivity: null, sessionFile: null }; },
        async dispose() {},
      };
    },
  });
  return { service, ledger, prompts, spawns, home, close: () => db.close() };
}

/** The dispatch route over a rig, on a loopback port. */
async function serve(r: Rig): Promise<{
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

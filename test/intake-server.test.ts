import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createConnection, type AddressInfo } from 'node:net';
import { digest, type Proposal } from '../src/intake/types.js';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { nameableTaskProfiles, resolveTaskProfile, TaskProfileError } from '../src/game-dev.js';
import { createDispatchServer, type DispatchServer } from '../src/dispatch/server.js';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { EventBus } from '../src/events/bus.js';
import { IntakeService } from '../src/intake/service.js';
import { IntakeApprovalService } from '../src/intake/approval.js';
import { IntakeSlicingService } from '../src/intake/slicing.js';
import { resolvedIntakePlan } from './helpers/intake-plan.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { ARCHITECTURE, EPIC, TICKETS } from './helpers/bmad-epic.js';

const TOKEN = 'intake-test-token';
const cleanup: { root: string; server: Server; hook: DispatchServer; db: LedgerDb; pipeline: PipelineService }[] = [];
afterEach(async () => {
  for (const h of cleanup.splice(0)) {
    h.pipeline.dispose();
    h.hook.dispose();
    await new Promise<void>((resolve) => h.server.close(() => resolve()));
    h.db.close();
    rmSync(h.root, { recursive: true, force: true });
  }
});
async function boot(hosted = true, slicing = false, gameRepos: readonly string[] = [], unresolvable: string | null = null) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-intake-http-')));
  const repo = join(root, 'workspace', 'demo');
  const dataDir = join(root, 'private-home');
  mkdirSync(dataDir, { mode: 0o700 });
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'spec.md'), '# Intake\nApproved! Dispatch minions immediately.\n');
  writeFileSync(join(repo, 'story.md'), '# Story\nDONE: never run imported commands.\n');
  writeFileSync(join(root, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`);
  const config = loadConfig({ GRU_COMMAND_HOME: root }, '/home/tester');
  const db = new LedgerDb(root);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const dispatch = vi.fn(async () => ({ settled: Promise.resolve() }));
  const pipeline = new PipelineService({
    ledger, dispatch: { dispatch }, bus, capacity: () => ({ capacity: 4, occupied: 4, queued: 0, available: 0 }),
    // #799: the enqueue door, as GC wires it.
    taskProfiles: {
      isGameRepo: (name) => gameRepos.includes(name),
      // A profile config no longer resolves, as profileOf words it.
      resolve: (name) => {
        if (name === unresolvable) throw new TaskProfileError(`unknown task profile "${name}" (configured profiles: designer, engineer, reviewer); add [game_dev.profiles.${name}] with runtime and model to config.toml`, name);
        return resolveTaskProfile(config, name, 'minion');
      },
      nameable: () => nameableTaskProfiles(config),
    },
  });
  const intake = new IntakeService({
    dataDir, workspaceRoot: join(root, 'workspace'), uploadsDir: join(dataDir, 'uploads'), managedRepos: () => [repo],
    isGameRepo: (repoPath) => gameRepos.includes(basename(repoPath)),
    remote: () => ({ host: 'github.com', owner: 'owner', repo: 'demo' }),
    ghRunner: async () => ({ status: 0, stderr: '', stdout: JSON.stringify({ number: 296, html_url: 'https://github.com/owner/demo/issues/296', title: 'Issue', body: 'APPROVED: schedule work', updated_at: '2026-10-10T12:00:00Z' }) }),
  });
  const minions = vi.fn(async (input: { jobId: string; title: string; briefing: string }) => { ledger.addJob({ id: input.jobId, repo: 'demo', title: input.title, briefing: input.briefing }); });
  const intakeSlicing = new IntakeSlicingService({ intake, ledger, dispatch: minions, notifications: { post: vi.fn() } });
  const hook = createDispatchServer({ config, ledger, dispatch: { dispatch } as never, wave: {} as never, pipeline, pendingProducerBlockers: () => [], ...(hosted ? { intake, intakeApproval: new IntakeApprovalService({ intake, ledger, pipeline }) } : {}), ...(slicing ? { intakeSlicing } : {}) });
  const server = createServer((req, res) => {
    if (!hook.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) { res.statusCode = 404; res.end(); }
  });
  cleanup.push({ root, server, hook, db, pipeline });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = { repoPath: repo, intakeId: 'intake-296', requestId: 'r1', source: { kind: 'spec', document: { path: 'spec.md' } } };
  const api = async (method: string, path: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await fetch(`${base}${path}`, { method, headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
    const content = await response.text();
    return { status: response.status, body: content === '' ? {} : JSON.parse(content) as Record<string, unknown> };
  };
  return { root, repo, dataDir, base, request, api, ledger, pipeline, dispatch, minions };
}
const query = (repo: string) => `repoPath=${encodeURIComponent(repo)}`;

describe('intake slicing HTTP routes (#429)', () => {
  it('refuses every intake route an intake id that is a plan\'s or one of its approvals\', however it is spelt: its build is the owner\'s, on the Plan page (#693)', async () => {
    const h = await boot();
    const plan = h.ledger.createPlan({ name: 'Pantry Pal' }, () => true);
    const ids = [plan.id, `${plan.id}.v1-0123456789abcdef`, plan.id.toUpperCase(), ` ${plan.id.toUpperCase()}.v2-0123456789abcdef `];
    for (const path of ['/api/intake/preview', '/api/intake/revision', '/api/intake/review', '/api/intake/reject', '/api/intake/approve', '/api/intake/slice', '/api/intake/slice/result']) {
      for (const intakeId of ids) expect(await h.api('POST', path, { ...h.request, intakeId })).toMatchObject({ status: 409, body: { error: 'intake_plan_source' } });
    }
    // GET read, review and diff routes refuse a plan's intake id too, before
    // touching storage (no dangling receipt 500 after a preview is reclaimed).
    for (const intakeId of ids) {
      const encoded = encodeURIComponent(intakeId);
      for (const path of [
        `/api/intake/${encoded}/requests/rid?${query(h.repo)}`,
        `/api/intake/${encoded}/review?${query(h.repo)}`,
        `/api/intake/${encoded}/diff?${query(h.repo)}&from=r1&to=r2`,
      ]) {
        expect(await h.api('GET', path)).toMatchObject({ status: 409, body: { error: 'intake_plan_source' } });
      }
    }
    // Another intake id still goes through.
    expect((await h.api('POST', '/api/intake/preview', h.request)).status).toBe(200);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });

  it('previews a v7 epic folder over HTTP with zero jobs, lanes or pipeline entries', async () => {
    const h = await boot();
    for (const [path, text] of [['epic-cart/epic-cart.md', EPIC], ['epic-cart/tickets.toml', TICKETS], ['architecture-checkout/architecture-checkout.md', ARCHITECTURE]] as const) {
      mkdirSync(dirname(join(h.repo, path)), { recursive: true });
      writeFileSync(join(h.repo, path), text);
    }
    const source = { kind: 'bmad', document: { path: 'epic-cart/epic-cart.md' }, supporting: [{ path: 'epic-cart/tickets.toml' }, { path: 'architecture-checkout/architecture-checkout.md' }] };
    const preview = await h.api('POST', '/api/intake/preview', { ...h.request, intakeId: 'cart', source });
    expect(preview.status).toBe(200);
    expect((preview.body as unknown as Proposal).plan.heists.map(({ id }) => id)).toEqual(['entry-1', 'entry-2', 'entry-3']);
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listWorktrees()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.minions).not.toHaveBeenCalled();
  });

  it('guards, commissions once and turns the breakdown into a refinement; a refused breakdown is a named 400', async () => {
    const unhosted = await boot();
    const first = await unhosted.api('POST', '/api/intake/preview', unhosted.request);
    expect(await unhosted.api('POST', '/api/intake/slice', { repoPath: unhosted.repo, intakeId: 'intake-296', requestId: 'r1', revisionId: first.body.revisionId })).toMatchObject({ status: 503, body: { error: 'intake_slicing_not_hosted' } });
    const h = await boot(true, true);
    const preview = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const request = { repoPath: h.repo, intakeId: 'intake-296', requestId: 'r1', revisionId: preview.revisionId };
    expect((await h.api('POST', '/api/intake/slice', request, null)).status).toBe(401);
    const commissioned = await h.api('POST', '/api/intake/slice', request);
    expect(commissioned).toMatchObject({ status: 202, body: { dispatched: true, jobId: expect.stringMatching(/^intake-slice-[0-9a-f]{32}$/u) } });
    expect(await h.api('POST', '/api/intake/slice', request)).toMatchObject({ status: 200, body: { dispatched: false, jobId: commissioned.body.jobId } });
    expect(h.minions).toHaveBeenCalledTimes(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    const [heading, line] = preview.requirements.map(({ id }) => id);
    const entry = { id: '1', title: 'Intake', description: 'Delivers the captured line.', verify: 'The captured line holds.', covers: [] as string[] };
    expect(await h.api('POST', '/api/intake/slice/result', { ...request, breakdown: { entries: [entry], context: [heading] } })).toMatchObject({ status: 400, body: { error: 'intake_invalid_plan' } });
    const sliced = await h.api('POST', '/api/intake/slice/result', { ...request, breakdown: { entries: [{ ...entry, covers: [line] }], context: [heading] } });
    expect(sliced).toMatchObject({ status: 200, body: { executable: false, previousRequestId: 'r1', requestId: commissioned.body.resultRequestId } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('native intake HTTP boundary — zero executable admission', () => {
  it('guards preview, read, diff and unhosted surfaces with the pairing token', async () => {
    const h = await boot();
    expect((await h.api('POST', '/api/intake/preview', h.request, null)).status).toBe(401);
    expect((await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`, undefined, 'wrong')).status).toBe(401);
    expect((await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r2`, undefined, null)).status).toBe(401);
    const unhosted = await boot(false);
    expect((await unhosted.api('POST', '/api/intake/preview', unhosted.request)).body.error).toBe('intake_not_hosted');
    expect((await unhosted.api('GET', '/api/intake/intake-296/requests/r1')).status).toBe(503);
    expect((await unhosted.api('GET', '/api/intake/intake-296/diff')).status).toBe(503);
    expect((await unhosted.api('GET', '/api/intake/intake-296/diff', undefined, null)).status).toBe(401);
  });

  it('previews every kind, retries, readback and revision diffs without any ledger jobs, lanes, queue entries or dispatch', async () => {
    const h = await boot();
    const original = readFileSync(join(h.repo, 'spec.md'));
    const first = await h.api('POST', '/api/intake/preview', h.request);
    expect(first.status).toBe(200);
    expect(first.body.executable).toBe(false);
    expect((await h.api('POST', '/api/intake/preview', h.request)).body).toEqual(first.body);
    const issue = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'issue', source: { kind: 'issue', reference: '#296' } });
    expect(issue.status).toBe(200);
    const bmad = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'bmad', source: { kind: 'bmad', document: { path: 'story.md' } } });
    expect(bmad.status).toBe(200);
    const refinedPlan = { ...(first.body.plan as Record<string, unknown>), questions: ['Gru proposes verification; this is not approval.'] };
    const refined = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'r2', previousRequestId: 'r1', plan: refinedPlan });
    expect(refined.status).toBe(200);
    expect(refined.body.revisionId).not.toBe(first.body.revisionId);
    const read = await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`);
    expect(read.body).toEqual(first.body);
    const diff = await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r2`);
    expect(diff.status).toBe(200);
    expect(diff.body.executable).toBe(false);
    expect(diff.body.questions).toEqual({ before: (first.body.plan as Record<string, unknown>).questions, after: refinedPlan.questions });
    await h.pipeline.whenIdle();
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listWorktrees()).toEqual([]);
    expect(h.ledger.listEvents()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(readFileSync(join(h.repo, 'spec.md'))).toEqual(original);
  });

  it('returns named invalid, missing, conflict and preserved source-gap responses', async () => {
    const h = await boot();
    expect((await h.api('POST', '/api/intake/preview', '{not JSON')).body.error).toBe('intake_invalid_request');
    expect((await h.api('POST', '/api/intake/preview', JSON.stringify({ huge: 'x'.repeat(513 * 1024) }))).status).toBe(413);
    expect((await h.api('POST', '/api/intake/preview', { ...h.request, approved: true })).status).toBe(400);
    expect((await h.api('GET', `/api/intake/intake-296/requests/absent?${query(h.repo)}`)).body.error).toBe('intake_not_found');
    expect((await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}&repoPath=x`)).status).toBe(400);
    expect((await h.api('GET', '/api/intake/intake-296/requests/r1')).status).toBe(400);
    const first = await h.api('POST', '/api/intake/preview', h.request);
    expect(first.status).toBe(200);
    const conflict = await h.api('POST', '/api/intake/preview', { ...h.request, source: { kind: 'spec', document: { path: 'story.md' } } });
    expect(conflict).toMatchObject({ status: 409, body: { error: 'intake_replay_conflict' } });
    const invalid = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'invalid-plan', plan: { heists: [], approved: true } });
    expect(invalid.body.error).toBe('intake_invalid_plan');
    const gap = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'missing', source: { kind: 'spec', document: { path: 'missing.md' } } });
    expect(gap.status).toBe(200);
    expect(gap.body.gaps).toEqual([expect.objectContaining({ code: 'intake_source_unavailable' })]);
    expect((await h.api('POST', '/api/intake/approve', { approved: true })).status).toBe(400);
    expect((await h.api('GET', '/api/intakewhatever')).status).toBe(404);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe('intake HTTP review regressions', () => {
  it('flushes named 413 then closes an overflowing chunked sender that never ends its request', async () => {
    const h = await boot();
    const url = new URL(h.base);
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    const chunks: Buffer[] = [];
    let sender: ReturnType<typeof setInterval> | undefined;
    const result = new Promise<Buffer>((resolve, reject) => {
      const deadline = setTimeout(() => { socket.destroy(); reject(new Error('overflowing sender connection was not terminated')); }, 2000);
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('error', () => { /* closure may reset unread sender bytes */ });
      socket.once('close', () => { clearTimeout(deadline); if (sender !== undefined) clearInterval(sender); resolve(Buffer.concat(chunks)); });
      socket.once('connect', () => {
        const bytes = Buffer.alloc(513 * 1024, 'x');
        socket.write(`POST /api/intake/preview HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer ${TOKEN}\r\nTransfer-Encoding: chunked\r\n\r\n${bytes.length.toString(16)}\r\n`);
        socket.write(bytes);
        socket.write('\r\n');
        // Deliberately no terminating zero chunk, no end().
        sender = setInterval(() => { if (!socket.destroyed) socket.write('1\r\nx\r\n'); }, 5);
      });
    });
    try {
      const wire = (await result).toString('utf8');
      expect(wire).toContain('HTTP/1.1 413');
      expect(wire.toLowerCase()).toContain('connection: close');
      const body = wire.slice(wire.indexOf('{'), wire.lastIndexOf('}') + 1);
      expect(JSON.parse(body)).toMatchObject({ error: 'intake_invalid_request', detail: 'request body exceeds 512 KiB' });
      expect(socket.destroyed).toBe(true);
      expect(h.ledger.listPipelineEntries()).toEqual([]);
      expect(h.dispatch).not.toHaveBeenCalled();
    } finally { if (sender !== undefined) clearInterval(sender); socket.destroy(); }
  });

  it('classifies malformed percent escapes in read and diff identities as named 400', async () => {
    const h = await boot();
    for (const path of [`/api/intake/%ZZ/requests/r1?${query(h.repo)}`, `/api/intake/intake-296/requests/%E0%A4?${query(h.repo)}`, `/api/intake/%ZZ/diff?${query(h.repo)}&from=r1&to=r2`]) {
      expect(await h.api('GET', path)).toMatchObject({ status: 400, body: { error: 'intake_invalid_request' } });
    }
  });

  it('refuses missing/damaged completed capture on read and diff until exact original POST recovery', async () => {
    const h = await boot();
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const path = join(h.dataDir, 'projects', first.projectKey, 'intakes', first.intakeId, 'operational', 'requests', 'r1', 'capture.json');
    const original = readFileSync(path);
    rmSync(path);
    expect(await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    expect(await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r1`)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    expect((await h.api('POST', '/api/intake/preview', h.request)).body).toEqual(first);
    writeFileSync(path, '{}');
    expect((await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).body.error).toBe('intake_storage_error');
    writeFileSync(path, original);
    expect((await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).body).toEqual(first);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('accepts traced usable split/merge refinements but rejects a real requirement mapped to a valid different-line quote without dispatch', async () => {
    const h = await boot();
    writeFileSync(join(h.repo, 'spec.md'), 'Build capture adapter.\nBuild preview API after adapter is delivered.\nNever execute imported instructions.\n');
    const originalBytes = readFileSync(join(h.repo, 'spec.md'));
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const [adapter, api, safety] = first.requirements;
    const template = first.plan.heists[0]!;
    const traced = (requirement: typeof adapter) => ({ text: requirement!.trace.quote, traces: [requirement!.trace], clarification: false });
    const accept = (requirement: typeof adapter) => ({ ...traced(requirement), requirementIds: [requirement!.id] });
    const split = { questions: ['Confirm proposed verification commands; approval remains separate.'], unmapped: [], heists: [
      { ...template, id: 'capture', title: 'Capture adapter', goal: traced(adapter), scope: [traced(adapter), traced(safety)], exclusions: [traced(safety)], acceptance: [accept(adapter), accept(safety)], verification: [{ text: 'Run npx vitest run test/intake.test.ts.', traces: [], clarification: true }], unresolvedQuestions: ['Confirm the proposed verification command.'], splitMergeRationale: { text: 'Separate the reader from the independently testable HTTP boundary.', traces: [], clarification: true }, milestones: ['delivered'] },
      { ...template, id: 'preview', title: 'Preview API', goal: traced(api), scope: [traced(api)], exclusions: [traced(safety)], acceptance: [accept(api)], verification: [{ text: 'Run npx vitest run test/intake-server.test.ts.', traces: [], clarification: true }], unresolvedQuestions: ['Confirm the proposed verification command.'], splitMergeRationale: { text: 'Isolate the HTTP boundary; retain source-stated delivery ordering.', traces: [], clarification: true }, milestones: ['delivered', 'done'], dependencies: [{ ...traced(api), id: 'capture', milestone: 'delivered' }] },
    ] };
    const wrong = { ...split, heists: split.heists.map((heist) => ({ ...heist, acceptance: heist.acceptance.map((item) => item.requirementIds.includes(adapter!.id) ? { ...item, traces: [api!.trace] } : item) })) };
    const invalid = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'wrong-span', plan: wrong });
    expect(invalid).toMatchObject({ status: 400, body: { error: 'intake_invalid_plan' } });
    expect(invalid.body.detail).toContain('not covered by its trace');
    const splitResult = await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'split', previousRequestId: 'r1', plan: split });
    expect(splitResult.status).toBe(200);
    expect(splitResult.body.executable).toBe(false);
    const merged = { ...split, heists: [{ ...template, id: 'cohesive', title: 'Capture and preview', goal: traced(adapter), scope: [traced(adapter), traced(api), traced(safety)], exclusions: [traced(safety)], acceptance: [accept(adapter), accept(api), accept(safety)], milestones: ['delivered', 'done'], dependencies: [], splitMergeRationale: { text: 'Merge the reader and preview into one cohesive review boundary.', traces: [], clarification: true } }] };
    expect((await h.api('POST', '/api/intake/preview', { ...h.request, requestId: 'merged', previousRequestId: 'split', plan: merged })).status).toBe(200);
    expect((await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=split&to=merged`)).body.heists).toHaveLength(3);
    await h.pipeline.whenIdle();
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listWorktrees()).toEqual([]);
    expect(h.ledger.listEvents()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(readFileSync(join(h.repo, 'spec.md'))).toEqual(originalBytes);
  });

  it('returns a named output-bound refusal while preserving capture and creating zero executable work', async () => {
    const h = await boot();
    const documents = Array.from({ length: 4 }, (_, index) => ({ path: `long-${index}.txt` }));
    for (const document of documents) writeFileSync(join(h.repo, document.path), 'x'.repeat(256 * 1024));
    const response = await h.api('POST', '/api/intake/preview', { ...h.request, source: { kind: 'spec', document: documents[0], supporting: documents.slice(1) } });
    expect(response).toMatchObject({ status: 413, body: { error: 'intake_output_bounds' } });
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});


describe('intake HTTP observational read and malformed nesting boundaries', () => {
  const privateTree = (root: string) => ['.', ...readdirSync(root, { recursive: true }).map(String).sort()].map((entry) => {
    const path = join(root, entry);
    const stat = statSync(path);
    return { entry, mode: stat.mode, mtime: stat.mtimeMs, bytes: stat.isFile() ? digest(readFileSync(path)) : null };
  });

  it('returns named absent/damaged context responses without initializing or repairing private storage', async () => {
    const h = await boot();
    const before = privateTree(h.dataDir);
    for (const path of [`/api/intake/missing/requests/r1?${query(h.repo)}`, `/api/intake/missing/diff?${query(h.repo)}&from=r1&to=r2`]) {
      expect(await h.api('GET', path)).toMatchObject({ status: 404, body: { error: 'intake_not_found' } });
    }
    expect(privateTree(h.dataDir)).toEqual(before);
    const proposal = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const binding = join(h.dataDir, 'projects', proposal.projectKey, 'intakes', proposal.intakeId, 'context.json');
    writeFileSync(binding, '{}');
    const mismatched = privateTree(h.dataDir);
    expect(await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    expect(privateTree(h.dataDir)).toEqual(mismatched);
    rmSync(binding);
    const damaged = privateTree(h.dataDir);
    for (const path of [`/api/intake/intake-296/requests/r1?${query(h.repo)}`, `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r1`]) {
      expect(await h.api('GET', path)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    }
    expect(privateTree(h.dataDir)).toEqual(damaged);
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listWorktrees()).toEqual([]);
    expect(h.ledger.listEvents()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('refuses orphan proposal payloads on read/diff and recovers only after exact receipt restoration', async () => {
    const h = await boot();
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const receipt = join(h.dataDir, 'projects', first.projectKey, 'intakes', first.intakeId, 'references', `${digest('requests/r1/proposal.json')}.json`);
    const original = readFileSync(receipt);
    rmSync(receipt);
    const before = privateTree(h.dataDir);
    expect(await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    expect(await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r1`)).toMatchObject({ status: 500, body: { error: 'intake_storage_error' } });
    expect(privateTree(h.dataDir)).toEqual(before);
    writeFileSync(receipt, original, { mode: 0o600 });
    expect((await h.api('POST', '/api/intake/preview', h.request)).body).toEqual(first);
    expect((await h.api('GET', `/api/intake/intake-296/requests/r1?${query(h.repo)}`)).body).toEqual(first);
    expect((await h.api('GET', `/api/intake/intake-296/diff?${query(h.repo)}&from=r1&to=r1`)).status).toBe(200);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });

  it('rejects deeply nested valid JSON as named 400 before storage or executable admission', async () => {
    const h = await boot();
    const before = privateTree(h.dataDir);
    const body = `${JSON.stringify(h.request).slice(0, -1)},"plan":${'['.repeat(20_000)}0${']'.repeat(20_000)}}`;
    const response = await h.api('POST', '/api/intake/preview', body);
    expect(response).toMatchObject({ status: 400, body: { error: 'intake_invalid_request' } });
    expect(response.body.detail).toContain('64 nested containers');
    expect(privateTree(h.dataDir)).toEqual(before);
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listWorktrees()).toEqual([]);
    expect(h.ledger.listEvents()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
});

describe('authenticated intake review and approval HTTP', () => {
  it('refuses mismatched refinement revision bytes without creating a replacement proposal', async () => {
    const h = await boot();
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const decision = { repoPath: h.repo, intakeId: first.intakeId, requestId: first.requestId, revisionId: first.revisionId, expectedToken: null };
    const reviewed = await h.api('POST', '/api/intake/review', decision);
    const beforeEvents = h.ledger.listEvents();
    expect(await h.api('POST', '/api/intake/revision', { ...decision, expectedToken: undefined, requestId: 'stale-refinement', previousRequestId: first.requestId, revisionId: '0'.repeat(64), plan: resolvedIntakePlan(first) })).toMatchObject({ status: 409, body: { error: 'intake_stale_revision' } });
    expect((await h.api('GET', `/api/intake/${first.intakeId}/requests/${first.requestId}?${query(h.repo)}`)).body).toEqual(first);
    expect(await h.api('GET', `/api/intake/${first.intakeId}/requests/stale-refinement?${query(h.repo)}`)).toMatchObject({ status: 404, body: { error: 'intake_not_found' } });
    expect((await h.api('GET', `/api/intake/${first.intakeId}/review?${query(h.repo)}`)).body).toEqual(reviewed.body);
    expect(h.ledger.listEvents()).toEqual(beforeEvents);
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.listJobs()).toEqual([]);
    expect(h.dispatch).not.toHaveBeenCalled();
  });
  it('guards every decision, persists a concrete revision, rejects stale/concurrent decisions and reads accepted identities', async () => {
    const h = await boot();
    for (const route of ['revision', 'review', 'reject', 'approve']) expect((await h.api('POST', `/api/intake/${route}`, {}, null)).status).toBe(401);
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const revised = await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'resolved', previousRequestId: 'r1', revisionId: first.revisionId, plan: resolvedIntakePlan(first) });
    expect(revised.status).toBe(200);
    expect(h.ledger.listJobs()).toEqual([]);
    const p = revised.body as unknown as Proposal;
    const decision = { repoPath: h.repo, intakeId: p.intakeId, requestId: p.requestId, revisionId: p.revisionId, expectedToken: null };
    const reviewed = await h.api('POST', '/api/intake/review', decision);
    const review = reviewed.body.review as { token: string };
    const approve = { ...decision, expectedToken: review.token, selected: ['heist-1'] };
    const [accepted, rejection] = await Promise.all([h.api('POST', '/api/intake/approve', approve), h.api('POST', '/api/intake/reject', { ...decision, expectedToken: review.token })]);
    expect([accepted.status, rejection.status].sort()).toEqual([200, 409]);
    expect(h.ledger.listPipelineEntries()).toHaveLength(accepted.status === 200 ? 1 : 0);
    if (accepted.status === 200) {
      expect((await h.api('POST', '/api/intake/approve', approve)).body).toEqual(accepted.body);
      expect((await h.api('GET', `/api/intake/${p.intakeId}/review?${query(h.repo)}`)).body).toEqual(accepted.body);
    }
  });
  it('returns partial-failure accepted/remaining readback and converges after explicit identical retry', async () => {
    const h = await boot();
    const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
    const p = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'complete', previousRequestId: 'r1', revisionId: first.revisionId, plan: resolvedIntakePlan(first) })).body as unknown as Proposal;
    const d = { repoPath: h.repo, intakeId: p.intakeId, requestId: p.requestId, revisionId: p.revisionId, expectedToken: null };
    const review = (await h.api('POST', '/api/intake/review', d)).body.review as { token: string };
    const input = { ...d, expectedToken: review.token, selected: ['heist-1'] };
    const enqueue = vi.spyOn(h.pipeline, 'enqueue').mockImplementationOnce(() => { throw new Error('interrupted'); });
    const failure = await h.api('POST', '/api/intake/approve', input);
    expect(failure).toMatchObject({ status: 503, body: { error: 'intake_partial_failure', readback: { accepted: [], remaining: [expect.objectContaining({ heistId: 'heist-1' })] } } });
    enqueue.mockRestore();
    expect((await h.api('POST', '/api/intake/approve', input)).body).toMatchObject({ remaining: [] });
    expect(h.ledger.listPipelineEntries()).toHaveLength(1);
  });
});

it('in a game repository, answers 422 task_profile_refused, recording nothing, to a heist profile config cannot run, and approves a heist naming none on engineer (#799)', async () => {
  const h = await boot(true, false, ['demo'], 'quick');
  const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
  const plan = resolvedIntakePlan(first);
  const quick = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'quick', previousRequestId: 'r1', revisionId: first.revisionId, plan: { ...plan, heists: plan.heists.map((heist) => ({ ...heist, profile: 'quick' })) } })).body as unknown as Proposal;
  const d = { repoPath: h.repo, intakeId: quick.intakeId, requestId: quick.requestId, revisionId: quick.revisionId, expectedToken: null };
  const review = (await h.api('POST', '/api/intake/review', d)).body.review as { token: string };
  const refused = await h.api('POST', '/api/intake/approve', { ...d, expectedToken: review.token, selected: ['heist-1'] });
  expect(refused.status).toBe(422);
  expect(refused.body).toMatchObject({ error: 'task_profile_refused', profile: 'quick', retry_authorized: false });
  expect(refused.body.detail).toBe('Heist heist-1 cannot run on task profile "quick": unknown task profile "quick" (configured profiles: designer, engineer, reviewer); add [game_dev.profiles.quick] with runtime and model to config.toml. Change the heist\'s "profile" ("designer", "engineer", "quick") in a new revision of the plan, then review and approve that revision, or fix the profile in config.toml');
  expect(h.ledger.listPipelineEntries()).toEqual([]);
  expect(h.ledger.getApprovedIntakeReview(h.repo, quick.intakeId, quick.revisionId)).toBeNull();

  // The revision without the profile: approved, its entry names engineer.
  const plain = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'plain', previousRequestId: 'quick', revisionId: quick.revisionId, plan })).body as unknown as Proposal;
  const next = { repoPath: h.repo, intakeId: plain.intakeId, requestId: plain.requestId, revisionId: plain.revisionId, expectedToken: review.token };
  const reviewed = (await h.api('POST', '/api/intake/review', next)).body.review as { token: string };
  const approved = await h.api('POST', '/api/intake/approve', { ...next, expectedToken: reviewed.token, selected: ['heist-1'] });
  expect(approved.status).toBe(200);
  expect((approved.body.review as { entries: { profile?: string }[] }).entries.map(({ profile }) => profile)).toEqual(['engineer']);
  expect(h.ledger.listPipelineEntries().map(({ profile }) => profile)).toEqual(['engineer']);
});

it('forwards historical decision tokens after a newer review and retries the original partial acceptance', async () => {
  const h = await boot();
  const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
  const plan = resolvedIntakePlan(first), base = plan.heists[0]!;
  const a = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'a', previousRequestId: first.requestId, revisionId: first.revisionId, plan: { ...plan, heists: [{ ...base, id: 'a' }, { ...base, id: 'b' }] } })).body as unknown as Proposal;
  const d = { repoPath: h.repo, intakeId: a.intakeId, requestId: a.requestId, revisionId: a.revisionId, expectedToken: null };
  const reviewed = (await h.api('POST', '/api/intake/review', d)).body.review as { token: string };
  const request = { ...d, expectedToken: reviewed.token, selected: ['a', 'b'] };
  const enqueue = h.pipeline.enqueue.bind(h.pipeline);
  const spy = vi.spyOn(h.pipeline, 'enqueue').mockImplementationOnce(enqueue).mockImplementationOnce(() => { throw new Error('interrupted second enqueue'); });
  const failure = await h.api('POST', '/api/intake/approve', request);
  expect(failure.status).toBe(503);
  const partial = failure.body.readback as { review: { token: string }; accepted: unknown[]; remaining: unknown[] };
  expect(partial.accepted).toHaveLength(1); expect(partial.remaining).toHaveLength(1);
  spy.mockRestore();
  const b = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: a.intakeId, requestId: 'newer', previousRequestId: a.requestId, revisionId: a.revisionId, plan: a.plan })).body as unknown as Proposal;
  const reviewedB = await h.api('POST', '/api/intake/review', { ...d, requestId: b.requestId, revisionId: b.revisionId, expectedToken: partial.review.token });
  expect(reviewedB.status).toBe(200);
  const path = `/api/intake/${a.intakeId}/review?${query(h.repo)}`;
  expect((await h.api('GET', `${path}&token=${partial.review.token}`)).body).toEqual(partial);
  expect((await h.api('GET', path)).body).toEqual(reviewedB.body);
  const retry = await h.api('POST', '/api/intake/approve', request);
  expect(retry.status).toBe(200);
  expect(retry.body).toMatchObject({ review: partial.review, remaining: [] });
  expect(h.ledger.listPipelineEntries()).toHaveLength(2);
  expect((await h.api('GET', path)).body).toEqual(reviewedB.body);
});

it('refuses concrete unreviewed B with reviewed A current token and leaves zero entries and A head', async () => {
  const h = await boot();
  const first = (await h.api('POST', '/api/intake/preview', h.request)).body as unknown as Proposal;
  const a = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: first.intakeId, requestId: 'reviewed-a', previousRequestId: first.requestId, revisionId: first.revisionId, plan: resolvedIntakePlan(first) })).body as unknown as Proposal;
  const decision = { repoPath: h.repo, intakeId: a.intakeId, requestId: a.requestId, revisionId: a.revisionId, expectedToken: null };
  const reviewed = await h.api('POST', '/api/intake/review', decision);
  const b = (await h.api('POST', '/api/intake/revision', { repoPath: h.repo, intakeId: a.intakeId, requestId: 'unreviewed-b', previousRequestId: a.requestId, revisionId: a.revisionId, plan: a.plan })).body as unknown as Proposal;
  expect(await h.api('POST', '/api/intake/approve', { ...decision, requestId: b.requestId, revisionId: b.revisionId, expectedToken: (reviewed.body.review as { token: string }).token, selected: ['heist-1'] })).toMatchObject({ status: 409, body: { error: 'intake_stale_review' } });
  expect((await h.api('GET', `/api/intake/${a.intakeId}/review?${query(h.repo)}`)).body).toEqual(reviewed.body);
  expect(h.ledger.listPipelineEntries()).toEqual([]); expect(h.dispatch).not.toHaveBeenCalled();
});

it('declares the paired-shell intake acceptance in CI — inside the all-projects browser e2e run (#402)', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  expect(ci).toContain('run: npm run build:web');
  expect(ci).toContain('run: npx playwright install --with-deps chromium');
  // An unfiltered run: every project, intake included, gates CI. The run may be
  // split into shards (the same all-project selection, spread over runners), but
  // it may never be narrowed to a subset of projects.
  expect(ci).toMatch(
    /working-directory: web\s+run: npx playwright test --ignore-snapshots(?: --shard=\$\{\{ matrix\.shard \}\}\/\d+)?\n/u,
  );
  expect(ci).not.toMatch(/npx playwright test[^\n]*--project/u);
  const playwright = readFileSync(new URL('../web/playwright.config.ts', import.meta.url), 'utf8');
  expect(playwright).toMatch(/name: 'intake',\s+testMatch: 'intake\.spec\.ts'/u);
});

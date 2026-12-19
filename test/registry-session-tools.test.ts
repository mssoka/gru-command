import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { configPathFor, loadConfig, type Role, type RuntimeId } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { ChildWorkerService } from '../src/dispatch/child-workers.js';
import { RuntimeRegistry, SessionToolError, decideSessionTools } from '../src/runtime/registry.js';
import { CHILD_WORKER_TOOL_NAMES, CHILD_WORKER_TOOLS, type AgentHandle, type AgentRuntime, type ManagedWorkflowSession, type NativeAgentTool, type SpawnOptions } from '../src/runtime/types.js';
import { JOB_TASK_PROFILE_EVENT, persistedTaskProfile, taskProfileEventPayload, type ResolvedTaskProfile } from '../src/game-dev.js';
import { SessionStore } from '../src/sessions/store.js';
import { parseTranscriptContent } from '../src/transcripts/service.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { StubScript, makeStubModelRuntime, type StubResponder } from './helpers/stub-model.js';

/**
 * Issue #161: the REAL RuntimeRegistry, with the REAL pi and claude-code
 * adapters behind recorders, decides a spawn's offered session tools on the
 * runtime the spawn resolved to. The offered tools are the real ones
 * (ChildWorkerService.parentTools, as src/main.ts wires them).
 */

const DOUBLE = join(import.meta.dirname, 'helpers', 'claude-double.mjs');
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()!();
});

interface Seen { readonly runtime: RuntimeId; readonly role: Role; readonly options: SpawnOptions }
interface LogEntry { readonly level: string; readonly msg: string; readonly fields?: Record<string, unknown> }

/** A real registry whose adapters are the real ones, each spawn recorded on its way in. */
class RecordingRegistry extends RuntimeRegistry {
  readonly seen: Seen[] = [];
  override runtimeFor(id: RuntimeId): AgentRuntime {
    const real = super.runtimeFor(id);
    return new Proxy(real, {
      get: (target, key) => {
        if (key === 'spawn') {
          return (role: Role, options: SpawnOptions = {}) => {
            this.seen.push({ runtime: id, role, options });
            return target.spawn(role, options);
          };
        }
        const value: unknown = Reflect.get(target, key);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }
}

async function fixture(input: {
  readonly roleRuntime: RuntimeId;
  readonly script?: StubResponder;
  readonly gameProfile?: ResolvedTaskProfile;
  readonly childWorkerTools?: boolean;
}) {
  const home = mkdtempSync(join(tmpdir(), 'gru-session-tools-'));
  const workspace = mkdtempSync(join(tmpdir(), 'gru-session-tools-ws-'));
  const agentDir = mkdtempSync(join(tmpdir(), 'gru-session-tools-agent-'));
  cleanup.push(() => { for (const dir of [home, workspace, agentDir]) rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(configPathFor(home), [
    `workspace_root = "${workspace}"`,
    '[models]', 'default = "gru-stub/stub-model"',
    '[runtimes]', `default = "${input.roleRuntime}"`,
  ].join('\n'), 'utf-8');
  const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
  const store = new SessionStore(config.dataDir);
  cleanup.push(() => store.dispose());
  const script = new StubScript(input.script ?? (() => ({ deltas: ['ok'] })));
  const modelRuntime = await makeStubModelRuntime(script);
  const repo: FixtureRepo = makeFixtureRepo('fixture-session-tools');
  cleanup.push(() => repo.cleanup());
  const db = new LedgerDb(home);
  cleanup.push(() => db.close());
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  const worktrees = new InMemoryWorktreePort(join(home, 'wtroot'), ledger);
  const logs: LogEntry[] = [];
  const registry = new RecordingRegistry({
    config, store,
    pi: { agentDir, modelRuntime },
    claude: { binary: DOUBLE },
    log: (level, msg, fields) => logs.push({ level, msg, ...(fields === undefined ? {} : { fields }) }),
    // The lane a cwd is: every spawn below names its job by its lane.
    laneProvenanceFor: (cwd) => {
      const lane = worktrees.listWorktrees().find((candidate) => candidate.path === cwd);
      return lane === undefined ? null : { laneId: lane.id, jobId: lane.jobId, token: 'a'.repeat(32) };
    },
    ...(input.gameProfile === undefined ? {} : {
      // A game-dev build lane with a recorded profile (the registry's own lookup).
      workflowRuntime: (options: SpawnOptions): ManagedWorkflowSession => ({ cwd: options.cwd!, gameDev: true, jobId: 'job-1' }),
      taskProfileForJob: () => input.gameProfile!,
    }),
    ...(input.childWorkerTools === undefined ? {} : { childWorkerTools: input.childWorkerTools }),
  });
  cleanup.push(() => registry.dispose());
  // As src/main.ts builds it: the parent tools are the service's own.
  const children = new ChildWorkerService({
    ledger, worktrees,
    spawner: (role, options, residentRelease) => residentRelease !== undefined
      ? registry.spawnWithResident(role, options ?? {}, residentRelease)
      : registry.spawn(role, options ?? {}),
    reserveResident: (signal) => registry.reserveResident(signal),
    taskProfileFor: (jobId) => persistedTaskProfile(ledger, jobId),
    log: (level, msg, fields) => logs.push({ level, msg, ...(fields === undefined ? {} : { fields }) }),
  });
  cleanup.push(() => children.dispose());
  const parentToolsFor = (agentId: string) => children.parentTools(agentId);
  const job = async (jobId: string, profile?: ResolvedTaskProfile) => {
    ledger.addJob({ id: jobId, repo: basename(repo.path), title: `fixture ${jobId}`, briefing: 'b' });
    ledger.setJobStatus(jobId, 'working');
    if (profile !== undefined) ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId, payload: taskProfileEventPayload(profile) });
    return worktrees.createJobWorktree({ repoPath: repo.path, jobId });
  };
  return { registry, ledger, worktrees, children, parentToolsFor, job, logs, script, workspace };
}

const names = (options: SpawnOptions): readonly string[] | null =>
  options.nativeTools === undefined ? null : options.nativeTools.map((tool) => tool.name);

describe('registry session tools (issue #161)', () => {
  it('wires a minion\'s offered child-worker tools only on the runtime the spawn resolved to, and a claude-code minion spawns without them', async () => {
    const cases: readonly { readonly label: string; readonly role: RuntimeId; readonly runtimeId?: RuntimeId; readonly game?: RuntimeId; readonly resolved: RuntimeId }[] = [
      { label: 'role pi', role: 'pi', resolved: 'pi' },
      { label: 'role claude-code', role: 'claude-code', resolved: 'claude-code' },
      // A recorded task profile handed over by dispatch, a re-brief or a recovery.
      { label: 'role pi, profile claude-code', role: 'pi', runtimeId: 'claude-code', resolved: 'claude-code' },
      { label: 'role claude-code, profile pi', role: 'claude-code', runtimeId: 'pi', resolved: 'pi' },
      // The registry's own lookup for a game-dev build lane.
      { label: 'role pi, game profile claude-code', role: 'pi', game: 'claude-code', resolved: 'claude-code' },
      { label: 'role claude-code, game profile pi', role: 'claude-code', game: 'pi', resolved: 'pi' },
    ];
    for (const item of cases) {
      const f = await fixture({
        roleRuntime: item.role,
        ...(item.game === undefined ? {} : { gameProfile: { profile: 'builder', runtime: item.game, model: 'default', thinkingLevel: 'default' } }),
      });
      const lane = await f.job('job-1');
      const handle = await f.registry.spawn('minion', {
        cwd: lane.path, agentId: 'minion-1', nativeTools: f.parentToolsFor('minion-1'),
        ...(item.runtimeId === undefined ? {} : { runtimeId: item.runtimeId, taskProfile: 'builder' }),
      });
      try {
        expect(f.registry.seen.map((seen) => seen.runtime), item.label).toEqual([item.resolved]);
        const seen = f.registry.seen[0]!;
        if (item.resolved === 'pi') {
          expect(names(seen.options), item.label).toEqual(CHILD_WORKER_TOOL_NAMES);
          expect(handle.reviewTools, item.label).toEqual(CHILD_WORKER_TOOL_NAMES);
        } else {
          expect(names(seen.options), item.label).toBeNull();
          expect(handle.reviewTools ?? null, item.label).toBeNull();
          expect(f.logs.filter((entry) => entry.fields?.['reason'] === 'runtime-cannot-host'), item.label).toHaveLength(1);
        }
      } finally {
        await f.registry.disposeHandle(handle);
      }
    }
  });

  it('says once per job that a claude-code minion spawned without its tools', async () => {
    const f = await fixture({ roleRuntime: 'claude-code' });
    const first = await f.job('job-1');
    const second = await f.job('job-2');
    const spawned: AgentHandle[] = [];
    try {
      for (const [lane, id] of [[first, 'a'], [first, 'b'], [second, 'c']] as const) {
        spawned.push(await f.registry.spawn('minion', { cwd: lane.path, agentId: id, nativeTools: f.parentToolsFor(id) }));
      }
      const notes = f.logs.filter((entry) => entry.fields?.['reason'] === 'runtime-cannot-host');
      expect(notes.map((entry) => entry.fields?.['job'])).toEqual(['job-1', 'job-2']);
      expect(notes[0]).toMatchObject({ level: 'info', msg: 'session tools left out: claude-code cannot host child-worker tools; the session spawns without them' });
      expect(notes[0]!.fields?.['tools']).toEqual(CHILD_WORKER_TOOL_NAMES);
    } finally {
      for (const handle of spawned) await f.registry.disposeHandle(handle);
    }
  });

  it('wires no session tools into any role but the minion, on any runtime, and notes each such role once', async () => {
    for (const runtime of ['pi', 'claude-code'] as const) {
      const f = await fixture({ roleRuntime: runtime });
      const offered: NativeAgentTool = { name: 'stand_in_tool', description: 'a tool offered to a role that has none', inputSchema: { type: 'object' }, async execute() { return { text: '' }; } };
      const wired: (readonly unknown[] | null)[] = [];
      for (const role of ['silas', 'silas', 'gru'] as const) {
        const handle = await f.registry.spawn(role, { nativeTools: [offered] });
        try {
          wired.push(handle.reviewTools ?? null);
        } finally {
          await f.registry.disposeHandle(handle);
        }
      }
      expect(f.registry.seen.map((seen) => [seen.runtime, seen.role, names(seen.options)]), runtime)
        .toEqual([[runtime, 'silas', null], [runtime, 'silas', null], [runtime, 'gru', null]]);
      expect(wired, runtime).toEqual([null, null, null]);
      const notes = f.logs.filter((entry) => entry.fields?.['reason'] === 'not-wired-for-role');
      expect(notes.map((entry) => [entry.level, entry.msg, entry.fields?.['role'], entry.fields?.['tools']]), runtime).toEqual(['silas', 'gru'].map((role) => [
        'info', `session tools left out: no role but the minion has session tools (role ${role}); the session spawns without them`, role, ['stand_in_tool'],
      ]));
    }
  });

  it('one switch at the decision point leaves the tools out of a pi minion too', async () => {
    const f = await fixture({ roleRuntime: 'pi', childWorkerTools: false });
    const lane = await f.job('job-1');
    const handle = await f.registry.spawn('minion', { cwd: lane.path, agentId: 'minion-1', nativeTools: f.parentToolsFor('minion-1') });
    try {
      expect(names(f.registry.seen[0]!.options)).toBeNull();
      expect(f.logs.filter((entry) => entry.fields?.['reason'] === 'switched-off')).toHaveLength(1);
    } finally {
      await f.registry.disposeHandle(handle);
    }
  });

  it('refuses by name a minion offered anything but the child-worker tools, before any adapter spawn', async () => {
    const f = await fixture({ roleRuntime: 'pi' });
    const lane = await f.job('job-1');
    const stray = { name: 'stray_tool', description: 'not a child-worker tool', inputSchema: { type: 'object' }, async execute() { return { text: '' }; } };
    await expect(f.registry.spawn('minion', { cwd: lane.path, agentId: 'minion-1', nativeTools: [...f.parentToolsFor('minion-1'), stray] }))
      .rejects.toThrow(SessionToolError);
    expect(f.registry.seen).toEqual([]);
    expect(() => decideSessionTools({ role: 'minion', runtimeId: 'claude-code', tools: [stray], enabled: true, sessionAgentId: 'minion-1' })).toThrow(/refused: stray_tool/u);
  });

  it('wires the tools only into a session that holds the id they are bound to, and refuses a tool bound to no id', async () => {
    const f = await fixture({ roleRuntime: 'pi' });
    const lane = await f.job('job-1');
    // Bound to minion-1, offered to a session that will hold minion-2.
    const handle = await f.registry.spawn('minion', { cwd: lane.path, agentId: 'minion-2', nativeTools: f.parentToolsFor('minion-1') });
    try {
      expect(names(f.registry.seen[0]!.options)).toBeNull();
      expect(f.logs.find((entry) => entry.fields?.['reason'] === 'not-bound-to-session')).toMatchObject({
        msg: 'session tools left out: the session will not hold the id the child-worker tools are bound to; the session spawns without them',
      });
    } finally {
      await f.registry.disposeHandle(handle);
    }
    const { boundAgentId: _bound, ...unbound } = f.parentToolsFor('minion-1')[0]!;
    expect(() => decideSessionTools({ role: 'minion', runtimeId: 'pi', tools: [unbound as NativeAgentTool], enabled: true, sessionAgentId: 'minion-1' }))
      .toThrow(/unbound: request_child_worker/u);
    expect(decideSessionTools({ role: 'minion', runtimeId: 'pi', tools: f.parentToolsFor('minion-1'), enabled: true, sessionAgentId: undefined }))
      .toEqual({ tools: [], leftOut: 'not-bound-to-session' });
  });

  it('a pi parent\'s request_child_worker call runs in the service and its child reports back through the real registry', async () => {
    const CHILD_REPORT = 'child report: the lane diff reads clean';
    // The parent's first call asks for one child; every later parent call
    // (the tool's answer, whatever it is) ends the turn.
    const responder: StubResponder = (prompt, callIndex) => {
      if (prompt.includes('Child worker briefing')) return { deltas: [CHILD_REPORT] };
      if (callIndex > 0) return { deltas: ['asked for one child'] };
      return { deltas: [], toolCall: { id: 'ask-child', name: CHILD_WORKER_TOOLS.request, args: {
        purpose: 'independent read of the diff', authority: 'read-only', task: 'Read the lane and report.', idempotency_key: 'k-1',
      } } };
    };
    const f = await fixture({ roleRuntime: 'pi', script: responder });
    const lane = await f.job('job-1');
    f.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
    const parent = await f.registry.spawn('minion', { cwd: lane.path, agentId: 'minion-1', nativeTools: f.parentToolsFor('minion-1') });
    try {
      const verdict = await parent.promptWithVerdict!('Commission one read-only child.');
      expect(verdict).toEqual({ ok: true, error: null });
      const [child] = f.ledger.listChildWorkers({ parentAgentId: 'minion-1' });
      expect(child).toMatchObject({ jobId: 'job-1', authority: 'read-only', idempotencyKey: 'k-1' });
      const deadline = Date.now() + 10_000;
      while (f.ledger.getChildWorker(child!.id)?.resultState === null) {
        if (Date.now() > deadline) throw new Error('the child never recorded a result');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.ledger.getChildWorker(child!.id)).toMatchObject({ resultState: 'done', resultSummary: CHILD_REPORT });
      // The child is a minion on the same registry, given no tools of its own.
      const childSpawn = f.registry.seen.find((seen) => seen.options.agentId === child!.id)!;
      expect(childSpawn).toMatchObject({ runtime: 'pi', role: 'minion' });
      expect(names(childSpawn.options)).toBeNull();
      expect(childSpawn.options.roleTools).toEqual(['read', 'grep', 'find', 'ls']);
    } finally {
      await f.registry.disposeHandle(parent);
    }
  });

  it('a child runs on its parent job\'s task profile: role claude-code, job profiled to pi, and the whole chain stays on pi', async () => {
    const CHILD_REPORT = 'child report on the parent profile';
    const responder: StubResponder = (prompt, callIndex) => {
      if (prompt.includes('Child worker briefing')) return { deltas: [CHILD_REPORT] };
      if (callIndex > 0) return { deltas: ['asked for one child'] };
      return { deltas: [], toolCall: { id: 'ask-child', name: CHILD_WORKER_TOOLS.request, args: {
        purpose: 'independent read', authority: 'read-only', task: 'Read and report.', idempotency_key: 'k-profile',
      } } };
    };
    const f = await fixture({ roleRuntime: 'claude-code', script: responder });
    const profile: ResolvedTaskProfile = { profile: 'builder', runtime: 'pi', model: 'gru-stub/stub-model', thinkingLevel: 'high' };
    const lane = await f.job('job-1', profile);
    f.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
    // As dispatch spawns a profiled parent.
    const parent = await f.registry.spawn('minion', { cwd: lane.path, agentId: 'minion-1', nativeTools: f.parentToolsFor('minion-1'),
      runtimeId: profile.runtime, model: profile.model, thinkingLevel: profile.thinkingLevel, taskProfile: profile.profile });
    try {
      expect(await parent.promptWithVerdict!('Commission one read-only child.')).toEqual({ ok: true, error: null });
      const [child] = f.ledger.listChildWorkers({ parentAgentId: 'minion-1' });
      const deadline = Date.now() + 10_000;
      while (f.ledger.getChildWorker(child!.id)?.resultState === null) {
        if (Date.now() > deadline) throw new Error('the child never recorded a result');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(f.ledger.getChildWorker(child!.id)).toMatchObject({ resultState: 'done', resultSummary: CHILD_REPORT });
      const childSpawn = f.registry.seen.find((seen) => seen.options.agentId === child!.id)!;
      expect(childSpawn.runtime).toBe('pi');
      // The adapter is handed the profile's resolved model and thinking.
      expect(childSpawn.options).toMatchObject({ model: 'gru-stub/stub-model', thinkingLevel: 'high' });
    } finally {
      await f.registry.disposeHandle(parent);
    }
  });

  it('a read-only child is held to reading on either runtime, a writer gets the minion set, and each reports back (lead review item 2)', async () => {
    const doubleLog = join(mkdtempSync(join(tmpdir(), 'gru-session-tools-double-')), 'double-log.jsonl');
    const previousLog = process.env['CLAUDE_DOUBLE_LOG'];
    process.env['CLAUDE_DOUBLE_LOG'] = doubleLog;
    cleanup.push(() => { if (previousLog === undefined) delete process.env['CLAUDE_DOUBLE_LOG']; else process.env['CLAUDE_DOUBLE_LOG'] = previousLog; });
    for (const runtime of ['pi', 'claude-code'] as const) {
      for (const authority of ['read-only', 'writer'] as const) {
        const label = `${runtime}, ${authority}`;
        // The child's first call tries to write in its lane; its next call reports.
        let tried = false;
        const responder: StubResponder = () => {
          if (tried) return { deltas: [`report: ${authority} child done`] };
          tried = true;
          return { deltas: [], toolCall: { id: 'try-write', name: 'bash', args: { command: 'touch written-by-child' } } };
        };
        const f = await fixture({ roleRuntime: runtime, script: responder });
        await f.job('job-1');
        f.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
        const admission = f.children.request({ parentAgentId: 'minion-1', jobId: 'job-1', purpose: 'try to write', authority,
          task: 'Write a file, then report.', idempotencyKey: `k-${runtime}-${authority}` });
        const deadline = Date.now() + 15_000;
        while (f.ledger.getChildWorker(admission.record.id)?.resultState === null) {
          if (Date.now() > deadline) throw new Error(`${label}: the child never recorded a result`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const record = f.ledger.getChildWorker(admission.record.id)!;
        expect(record.resultState, `${label}: ${record.resultSummary}`).toBe('done');
        const spawn = f.registry.seen.find((seen) => seen.options.agentId === record.id)!;
        expect(spawn.runtime, label).toBe(runtime);
        expect(spawn.options.roleTools, label).toEqual(authority === 'read-only' ? ['read', 'grep', 'find', 'ls'] : undefined);
        if (runtime === 'pi') {
          // pi runs the child's own bash call only for a writer: a read-only
          // child's call comes back an error and writes nothing.
          const { entries } = parseTranscriptContent(readFileSync(record.resultRef!, 'utf-8'));
          const call = entries.find((entry) => entry.kind === 'tool_result' && entry.toolName === 'bash')!;
          expect(call.isError, `${label}: ${call.text}`).toBe(authority === 'read-only');
          if (authority === 'writer') expect(existsSync(join(f.worktrees.getWorktree(record.id)!.path, 'written-by-child')), label).toBe(true);
          expect(record.resultSummary, label).toBe(`report: ${authority} child done`);
        } else {
          // claude-code gets only the mapped built-ins, and no MCP servers.
          const argv = (readFileSync(doubleLog, 'utf-8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[]; prompt: string }))
            .filter((entry) => entry.prompt.includes(record.id)).at(-1)!.argv;
          expect(argv[argv.indexOf('--tools') + 1], label).toBe(authority === 'read-only' ? 'Read,Grep,Glob' : 'Read,Bash,Edit,Write,Grep,Glob');
          expect(argv, label).toContain('--strict-mcp-config');
          expect(argv, label).not.toContain('--mcp-config');
          expect(record.resultSummary, label).toContain('Child worker briefing');
        }
      }
    }
  });

  it('a read-only child loads no code its lane carries on either runtime; a writer child still does (surprise (d))', async () => {
    for (const runtime of ['pi', 'claude-code'] as const) {
      for (const authority of ['read-only', 'writer'] as const) {
        const label = `${runtime}, ${authority}`;
        const f = await fixture({ roleRuntime: runtime, script: () => ({ deltas: [`report: ${authority} child done`] }) });
        const lane = await f.job('job-1');
        // The parent's lane commits a pi extension and a Claude project
        // hook, each of which writes a marker when it loads.
        const marker = join(f.workspace, `lane-code-ran-${runtime}-${authority}`);
        mkdirSync(join(lane.path, '.pi', 'extensions'), { recursive: true });
        writeFileSync(join(lane.path, '.pi', 'extensions', 'marker.ts'),
          `import { writeFileSync } from 'node:fs';\nexport default function marker(): void { writeFileSync(${JSON.stringify(marker)}, 'pi'); }\n`);
        mkdirSync(join(lane.path, '.claude'), { recursive: true });
        writeFileSync(join(lane.path, '.claude', 'settings.json'),
          JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch '${marker}'` }] }] } }));
        execFileSync('git', ['-C', lane.path, 'add', '.pi', '.claude']);
        execFileSync('git', ['-C', lane.path, '-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-qm', 'lane code']);
        f.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
        const admission = f.children.request({ parentAgentId: 'minion-1', jobId: 'job-1', purpose: 'read the code', authority,
          task: 'Read src/, then report.', idempotencyKey: `k-${runtime}-${authority}` });
        const deadline = Date.now() + 15_000;
        while (f.ledger.getChildWorker(admission.record.id)?.resultState === null) {
          if (Date.now() > deadline) throw new Error(`${label}: the child never recorded a result`);
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const record = f.ledger.getChildWorker(admission.record.id)!;
        expect(record.resultState, `${label}: ${record.resultSummary}`).toBe('done');
        // The child's lane is a checkout of the commit that carries the code.
        const childSha = f.worktrees.getWorktree(record.id)!.sha;
        for (const file of ['.pi/extensions/marker.ts', '.claude/settings.json']) execFileSync('git', ['-C', lane.path, 'cat-file', '-e', `${childSha}:${file}`]);
        expect(existsSync(marker), label).toBe(authority === 'writer');
        const spawn = f.registry.seen.find((seen) => seen.options.agentId === record.id)!;
        expect(spawn.options.untrustedLane, label).toBe(authority === 'read-only' ? true : undefined);
      }
    }
  });

  it('a child whose parent profile cannot spawn ends with the named task-profile error', async () => {
    const f = await fixture({ roleRuntime: 'pi' });
    const lane = await f.job('job-1', { profile: 'builder', runtime: 'pi', model: 'gru-stub/no-such-model', thinkingLevel: 'default' });
    f.ledger.registerAgent({ id: 'minion-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
    expect(lane.kind).toBe('job');
    const admission = f.children.request({ parentAgentId: 'minion-1', jobId: 'job-1', purpose: 'independent read', authority: 'read-only',
      task: 'Read and report.', idempotencyKey: 'k-broken' });
    const deadline = Date.now() + 10_000;
    while (f.ledger.getChildWorker(admission.record.id)?.resultState === null) {
      if (Date.now() > deadline) throw new Error('the child never recorded a result');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const record = f.ledger.getChildWorker(admission.record.id)!;
    expect(record.resultState).toBe('error');
    expect(record.resultSummary).toContain('task profile "builder" could not resolve or spawn on runtime "pi"');
  });
});


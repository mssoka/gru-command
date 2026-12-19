import { captureLaneHandoff } from '../worktrees/handoff.js';
import { join } from 'node:path';
import { createArtifactContext } from '../artifacts/context.js';
import { materializeBmadRuntime, PACKAGE_ROOT, readBmadRuntimeBinding } from '../bmad/runtime.js';
import type { WorktreeLane, WorktreePort } from '../dispatch/worktree-port.js';
import type { AgentRecord, JobRecord } from '../ledger/api.js';
import type { ManagedSkillSet, ManagedWorkflowSession, SpawnOptions } from '../runtime/types.js';
import { workerVerificationPolicy, type PolicyJobScope } from '../runtime/worker-verification-policy.js';
import { REQUIRED_GAME_DESIGNER_WORKFLOW_FILE, REQUIRED_GAME_DEV_WORKFLOW_FILE, WORKFLOW_SOURCE } from './manifest.js';
import { verifiedWorkflowResourceText, createWorkflowRuntimeBinder, loadBundledWorkflowRuntime, renderWorkflow, validateWorkflowContext, workflowRuntimeForInvocation, WorkflowResourceError, type WorkflowContext } from './runtime.js';

export class WorkflowSessionError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'WorkflowSessionError';
  }
}

type WorkflowAgent = Pick<AgentRecord, 'id' | 'jobId' | 'sessionFile' | 'role' | 'parentage'>;

interface WorkflowOwners {
  getAgent(id: string): WorkflowAgent | null;
  listAgents(): readonly WorkflowAgent[];
}

/** One ownership interpretation for both assigned cwd and logical identity. */
function recordedWorkflowAgent(options: SpawnOptions, ledger: WorkflowOwners): WorkflowAgent | null {
  const resumed = options.resumeFile === undefined ? [] : ledger.listAgents().filter((agent) => agent.sessionFile === options.resumeFile);
  if (resumed.length > 1) throw new WorkflowSessionError(`ambiguous workflow assignment for session ${options.resumeFile}; repair the agent records`);
  if (options.resumeFile !== undefined && resumed.length === 0) {
    throw new WorkflowSessionError(`workflow resume requires the registered session owner for ${options.resumeFile}; restore its agent record before resuming`);
  }
  const named = options.agentId === undefined ? null : ledger.getAgent(options.agentId);
  if (resumed[0] !== undefined && options.agentId !== undefined && options.agentId !== resumed[0].id) {
    throw new WorkflowSessionError('workflow resume identity conflicts with the registered session owner');
  }
  return named ?? resumed[0] ?? null;
}

/** Read only the existing assignment records, never derive a job from a basename.
 * A supervised resume with no cwd recovers the same lane through its session row. */
export function registeredWorkflowLane(
  options: SpawnOptions,
  worktrees: Pick<WorktreePort, 'getWorktree' | 'listWorktrees'>,
  ledger: WorkflowOwners,
): WorktreeLane | null {
  const agent = recordedWorkflowAgent(options, ledger);
  const assigned = agent === undefined || agent === null ? null
    : worktrees.getWorktree(agent.id) ?? (agent.jobId === null || agent.parentage === 'child' ? null : worktrees.getWorktree(agent.jobId));
  if (assigned !== null) {
    if (assigned.jobId !== agent?.jobId) {
      throw new WorkflowSessionError(`registered workflow lane ${assigned.id} does not belong to worker ${agent?.id}; repair its job/worktree ownership records`);
    }
    if (options.cwd !== undefined && options.cwd !== assigned.path) {
      throw new WorkflowSessionError(`workflow cwd conflicts with registered assignment ${assigned.id}: ${options.cwd}`);
    }
    captureLaneHandoff(assigned)();
    return assigned;
  }
  if (agent !== undefined && agent !== null) return null; // never redirect a known owner to another lane
  if (options.cwd === undefined) return null;
  const candidates = worktrees.listWorktrees().filter((lane) => lane.path === options.cwd && lane.status !== 'swept');
  if (candidates.length > 1) throw new WorkflowSessionError(`ambiguous registered workflow lane at ${options.cwd}`);
  const candidate = candidates[0];
  if (candidate?.kind === 'job') {
    if (ledger.listAgents().some((owner) => owner.jobId === candidate.jobId && owner.role === 'minion' && owner.parentage !== 'child')) {
      throw new WorkflowSessionError(`registered job ${candidate.jobId} already has a logical worker; resume its recorded session/identity instead of attaching an unknown worker by cwd`);
    }
  }
  if (candidate !== undefined) captureLaneHandoff(candidate)();
  return candidate ?? null;
}

/** Production build selection: #292 immutable resources + #293 registered storage.
 * Bounded child/report tasks are not another top-level implementation workflow. */
export function createWorkflowSessionBinder(
  dataDir: string,
  laneFor: (options: SpawnOptions) => WorktreeLane | null,
  packageRoot = PACKAGE_ROOT,
  runsBuildFor: (lane: WorktreeLane) => boolean = () => true,
  agentFor?: (options: SpawnOptions) => string | undefined,
  verificationConfigFile?: string,
  /** #665: the job's own registered verify scopes (the ledger's rows). The
   * service wires it through {@link serviceWorkflowAuthority}; omitted = the
   * job has none (unit fixtures). */
  jobScopesFor: (jobId: string) => readonly PolicyJobScope[] = () => [],
  /** Explicit per-repository game mode: only game-mode build lanes receive
   * the owned game playbook and resolve their task profile. */
  gameDevForRepo?: (repoName: string) => boolean,
): (options: SpawnOptions) => ManagedWorkflowSession {
  const storeRoot = join(dataDir, 'bmad-runtime'); // retain the historical store and private Git binding
  const bind = createWorkflowRuntimeBinder(storeRoot, packageRoot);
  let gamePlaybookText: { readonly gameDevPlaybook: string; readonly gameDesignerPlaybook: string } | undefined;
  /** The game playbook and its designer-only part; the registry drops the
   * latter for a heist whose profile is not `designer`. */
  const gamePlaybook = (): { readonly gameDevPlaybook: string; readonly gameDesignerPlaybook: string } => {
    if (gamePlaybookText === undefined) {
      const bundle = loadBundledWorkflowRuntime(packageRoot);
      const text = (file: string): string => {
        const bytes = bundle.files.get(file);
        if (bytes === undefined) throw new WorkflowResourceError(`GC workflow package lacks ${file}; rebuild or reinstall GC`);
        return bytes.toString('utf-8');
      };
      gamePlaybookText = { gameDevPlaybook: text(REQUIRED_GAME_DEV_WORKFLOW_FILE), gameDesignerPlaybook: text(REQUIRED_GAME_DESIGNER_WORKFLOW_FILE) };
    }
    return gamePlaybookText;
  };
  return (options) => {
    const lane = laneFor(options);
    if (lane === null || lane.status === 'swept') {
      throw new WorkflowSessionError(`GC workflow requires the live registered assignment for ${options.cwd ?? options.resumeFile ?? options.agentId ?? 'this minion'}; restore its job/worktree records before resuming`);
    }
    captureLaneHandoff(lane)();
    const agentId = agentFor?.(options) ?? options.agentId;
    // Host-owned policy is derived from the registered lane's own declaration
    // and the job's registered scopes (#665), never from the prompt or the
    // workflow binding (issue #315). It is built once per session spawn.
    const workerVerification = workerVerificationPolicy(lane, verificationConfigFile,
      lane.kind === 'job' && lane.jobId !== null ? jobScopesFor(lane.jobId) : []);
    const buildLane = lane.kind === 'job' && runsBuildFor(lane) &&
      (options.roleTools === undefined || options.roleTools.includes('edit'));
    const gameDev = buildLane && gameDevForRepo?.(lane.repoName) === true;
    const assignment = { cwd: lane.path, ...(agentId !== undefined ? { agentId } : {}),
      ...(workerVerification !== undefined ? { workerVerification } : {}),
      ...(gameDev ? { gameDev: true, jobId: lane.jobId ?? lane.id } : {}) };
    const reference = readBmadRuntimeBinding(lane.path, storeRoot);
    let retained: ManagedSkillSet | undefined;
    if (reference !== null) {
      try {
        retained = bind(lane.path);
      } catch (error) {
        throw new WorkflowSessionError(`job ${lane.jobId} retains workflow ${reference.id} at ${reference.dir}; restore that exact retained package and retry the same worker/lane. ${String(error)}`, error);
      }
      // Historical bindings precede the NEW-job build/report routing decision.
      if (retained.source !== WORKFLOW_SOURCE) {
        return { ...assignment, managedSkills: gameDev ? { ...retained, ...gamePlaybook() } : retained };
      }
    }
    if (!buildLane) {
      return assignment;
    }
    // Select read-only, then validate paths/context and render before publishing
    // a first lane binding. Failed initialization must not pin a never-started job.
    const bundle = workflowRuntimeForInvocation(lane.path, storeRoot, packageRoot);
    const artifacts = createArtifactContext({ dataDir, worktree: lane,
      workflow: { id: bundle.id, sha256: bundle.contentSha256 } });
    const context: WorkflowContext = {
      projectId: artifacts.projectKey, projectRoot: lane.repoPath, worktreeRoot: lane.path,
      jobId: artifacts.jobId, artifactRoot: artifacts.operationalDirectory, knowledgeRoot: artifacts.knowledgeDirectory,
    };
    validateWorkflowContext(bundle, context, [join(storeRoot, bundle.dirName)]);
    const invocation = renderWorkflow(materializeBmadRuntime(bundle, storeRoot), context);
    artifacts.writeOperational({ path: 'workflow-context.json', contents: `${JSON.stringify(context, null, 2)}\n`, sources: [] });
    const managed = retained ?? bind(lane.path);
    if (managed.runtimeId !== bundle.id || managed.contentSha256 !== bundle.contentSha256) {
      throw new WorkflowSessionError(`job ${lane.jobId} acquired a conflicting workflow binding during initialization; restore its exact artifact/runtime records before retrying`);
    }
    return { ...assignment, managedSkills: { ...managed,
      ...(gameDev ? gamePlaybook() : {}),
      workflow: {
        context, invocation, contextFile: join(context.artifactRoot, 'workflow-context.json'),
      } } };
  };
}

/** The fallback uses a single owned adversarial helper, not the build/review
 * orchestrator or an ambient bmad-review skill. Legacy build bindings stay intact. */
export function ownedFallbackReviewResources(
  session: ManagedWorkflowSession, dataDir: string, packageRoot = PACKAGE_ROOT,
): { readonly skillPath: string; readonly skillContent: string; readonly artifactRoot: string } {
  const managed = session.managedSkills;
  const workflow = managed?.workflow;
  const resource = 'skills/gc-build/review-prompts/adversarial.md';
  if (workflow !== undefined && managed !== undefined) return {
    skillPath: join(workflow.invocation.snapshotDir, resource),
    skillContent: verifiedWorkflowResourceText({ id: managed.runtimeId, dir: managed.root, contentSha256: managed.contentSha256 }, resource),
    artifactRoot: workflow.context.artifactRoot,
  };
  const runtime = materializeBmadRuntime(loadBundledWorkflowRuntime(packageRoot), join(dataDir, 'bmad-runtime'));
  return { skillPath: join(runtime.dir, resource), skillContent: verifiedWorkflowResourceText(runtime, resource), artifactRoot: join(dataDir, 'reviews') };
}

/** Shared production wiring, exercised directly by dispatch/runtime/gate proofs.
 * The lazy ledger accessor preserves boot order without copying assignment rules. */
export function serviceWorkflowAuthority(dataDir: string, records: () => Pick<WorktreePort, 'getWorktree' | 'listWorktrees'> & {
  getAgent(id: string): WorkflowAgent | null;
  listAgents(): readonly WorkflowAgent[];
  getJob(id: string): Pick<JobRecord, 'id' | 'deliverable'> | null;
  listJobVerifyScopes(jobId: string): readonly PolicyJobScope[];
}, packageRoot = PACKAGE_ROOT, verificationConfigFile?: string): {
  readonly workflowLaneFor: (options: SpawnOptions) => WorktreeLane | null;
  readonly workflowBuildFor: (lane: WorktreeLane) => boolean;
  readonly workflowAgentFor: (options: SpawnOptions) => string | undefined;
  /** #665: the job's own registered verify scopes, for its worker policy. */
  readonly workflowJobScopesFor: (jobId: string) => readonly PolicyJobScope[];
  readonly resolveReviewResources: (jobId: string) => { readonly skillPath: string; readonly skillContent: string; readonly artifactRoot: string };
} {
  const workflowLaneFor = (options: SpawnOptions): WorktreeLane | null => registeredWorkflowLane(options, records(), records());
  const workflowJobScopesFor = (jobId: string): readonly PolicyJobScope[] => records().listJobVerifyScopes(jobId);
  return {
    workflowLaneFor,
    workflowJobScopesFor,
    workflowAgentFor: (options) => recordedWorkflowAgent(options, records())?.id,
    workflowBuildFor: (lane) => {
      const job = records().getJob(lane.id);
      if (job === null) throw new WorkflowSessionError(`GC workflow requires the registered job record for ${lane.id}`);
      return job.deliverable === null || job.deliverable === 'pr';
    },
    resolveReviewResources: (jobId) => {
      const lane = records().getWorktree(jobId);
      if (lane === null || lane.kind !== 'job' || lane.jobId !== jobId || lane.status === 'swept') {
        throw new WorkflowSessionError(`GC fallback review requires the live registered job worktree for ${jobId}`);
      }
      // Resource selection is authorized by the explicit registered JOB, not
      // permission to spawn a replacement implementation worker by its cwd.
      const session = createWorkflowSessionBinder(dataDir, () => lane, packageRoot, undefined, undefined, verificationConfigFile, workflowJobScopesFor)({ cwd: lane.path });
      return ownedFallbackReviewResources(session, dataDir, packageRoot);
    },
  };
}

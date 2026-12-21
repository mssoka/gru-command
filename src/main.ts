import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { configPathFor, loadConfig, ConfigError, resolveSpawnPolicy, retiredSectionsNotice } from './config.js';
import { announceConfigDefaults, logConfigDefaultsOutcome, runConfigDefaultsStep } from './config-defaults.js';
import { bootServiceEnvironment, type ServiceEnvironment } from './service-environment.js';
import { loadOrCreateIdentity } from './identity.js';
import { registerFatalExitHandlers, reportUnfinishedPredecessorShutdown, startServiceShutdown, type ServiceShutdownState } from './service-shutdown.js';
import { Logger } from './logger.js';
import { RuntimeRegistry, ledgerReviewOwnerCessation, serviceRegistryOptions } from './runtime/registry.js';
import { thisProcessIdentity } from './runtime/review-host-exit.js';
import { compileRateLimitPatterns, resolvePacingPolicy } from './runtime/pacing.js';
import { SessionStore } from './sessions/store.js';
import { LedgerDb } from './ledger/db.js';
import { LedgerMigrationCopyError, LedgerMigrationError } from './ledger/migration-copy.js';
import { LedgerApi, type NotificationRecord } from './ledger/api.js';
import { EventBus } from './events/bus.js';
import { BoardEngine, type BreakRoomView } from './board/engine.js';
import { createBoardServer } from './board/server.js';
import { DeployDriftTracker } from './board/deploy-drift.js';
import { defaultPackageRoot, readBuildInfo } from './build-info.js';
import { createServiceReviewWave, liveReviewSessionIds, publicationPrLookup } from './dispatch/service-review-wave.js';
import { NotificationCenter } from './notifications/center.js';
import { reconcileLegacyOwnerAttention } from './notifications/legacy-owner.js';
import { bindSupervisorNotificationDisposition } from './supervision/notification-disposition.js';
import { Supervisor } from './supervision/supervisor.js';
import { startLoopStallWatchdog } from './supervision/loop-stall-watchdog.js';
import { startStallContext } from './supervision/stall-context.js';
import {
  FREEZE_RESTART_NOTE_KIND,
  FREEZE_RESTART_REQUESTED_BY,
  FREEZE_UNRECOVERED_KIND,
  createFreezeAwareExit,
  createFreezeRestart,
  freezeRestartNote,
  postFreezeUnrecovered,
  startPoolFreezeWatchdog,
  startPoolWorkerRotation,
} from './supervision/pool-freeze.js';
import { captureThreadStacks } from './supervision/thread-capture.js';
import { TranscriptService } from './transcripts/service.js';
import { gitReviewSourcePreflight, prEvidenceReviewGate, readGitHubCommitStatusCount, readGitHubPrBody } from './dispatch/review-source.js';
import { DispatchService } from './dispatch/service.js';
import { WorktreeManager } from './worktrees/manager.js';
import { postSweepPausedCard, settleSweptLaneCards, SweepDecisionFollower } from './worktrees/sweep-decisions.js';
import { laneProvenanceFromLedger } from './worktrees/lane-provenance.js';
import { createJobTokenAuthority, jobTokenForLane, jobTokenRouteGate } from './job-token.js';
import { createWorktreeServer } from './worktrees/server.js';
import { createReviewEscalationNotifier } from './dispatch/escalation-identity.js';
import { createStartupVerdictPoster } from './dispatch/perkins-github-app.js';
import {
  assessVerdictPublicationIdentity,
  reportVerdictPublicationIdentity,
  verdictPublicationIdentityWarning,
} from './dispatch/verdict-publication-identity.js';
import { BOB_STATE_FILE, BobScheduler, bobStateFile, singleFlightSlot } from './dispatch/bob-scheduler.js';
import { SilasDriver, computeSilasDigest, consolidatedBlockersFor, supervisionLookup } from './dispatch/silas-driver.js';
import { composeDeterministicPass, createSilasAutopilotHook } from './dispatch/silas-autopilot-pass.js';
import { createSilasAutopilotOps } from './dispatch/silas-autopilot-ops.js';
import { createProductionDeterministicPass } from './dispatch/durable-reconcile.js';
import { reconcileInterruptedDispatches, reconcileInterruptedLaneLessDispatches } from './dispatch/interrupted-dispatch.js';
import { binningCloseoutRoute, CanceledRequestCloseout, runBootDirectiveRecovery } from './dispatch/canceled-request-closeout.js';
import { DirectiveProgressService, executeAcceptedDirective } from './dispatch/directive-progress.js';
import { createChildResultWaker } from './dispatch/child-wake.js';
import { ProviderRecoverySensor, bootProviderRecovery, establishProviderWait, handBackThenStartSupervision } from './provider-recovery/sensor.js';
import { ModelRuntimeProbe } from './provider-recovery/probe.js';
import {
  composeMetadataReaders,
  type NativeCommandPort,
  type NativeContextPort,
} from './provider-recovery/composition.js';
import { claimProviderRecoveryContinuation } from './provider-recovery/resume.js';
import { defaultGhRunner, GhCliApi, GitHubSignalPoll, type LaneRemoteResolver } from './dispatch/github-poll.js';
import { AutoMerger, AutoMergeUndoRefusal, autoMergeHeadUntil, managedRepoNameResolver } from './dispatch/auto-merge.js';
import { HeadChecksWatch, gitFullVerifyDeclared, headChecksRereadMs } from './dispatch/head-checks.js';
import { ownerReadyFact } from './board/owner-actions.js';
import { GhReviewedApi } from './dispatch/reviewed-merge.js';
import { GitLabSignalPoll } from './dispatch/gitlab-poll.js';
import { GitLabRepoOverviewApi } from './repos/gitlab-overview.js';
import { GhRepoOverviewApi } from './repos/overview.js';
import { DefaultBranchCiWatch } from './repos/default-branch-ci.js';
import { createManagedRepoOverviewTracker } from './repos/runtime.js';
import { createConflictReader } from './plans/conflict-reader.js';
import { createConflictResumer } from './plans/conflict-resume.js';
import { createPlanHelpers } from './plans/helpers.js';
import { createPlanFilmRunner } from './plans/film-runner.js';
import { sweepPlanPictureFiles } from './plans/picture-store.js';
import { createPlanner } from './plans/planner.js';
import { createPlanServer } from './plans/server.js';
import { createExplainerServer } from './explainers/server.js';
import { createBuildHandoff } from './plans/build-handoff.js';
import { createBuildStatusReader } from './plans/build-status-reader.js';
import { createNewRepoService, defaultGitRunner } from './plans/new-repo.js';
import { addManagedRepo, managedRepoAddProblem } from './config-managed-repos.js';
import { planBuildCapture } from './plans/build-slice.js';
import { managedRepoPathByName, placeCachedRepoPath } from './repos/managed-names.js';
import { liveManagedRepos, ManagedRepoRegistry } from './repos/registry.js';
import { routeFixDirectiveToMinion } from './dispatch/fix-directive.js';
import { reconcilePendingLegacyDirectives, reconcilePendingRebriefs } from './dispatch/rebrief-recovery.js';
import { adoptBlockedLanes, observeFollowUpDelivery, observePhaseCompletion, reconcilePhaseHandoffs, reconcileUnmarkedHandbacks } from './dispatch/obligations.js';
import { createDispatchServer } from './dispatch/server.js';
import { hostReviewWaits } from './dispatch/review-wait.js';
import { createPropertyCampaignService } from './dispatch/property-campaigns.js';
import { PipelineService } from './dispatch/pipeline.js';
import { IntakeService } from './intake/service.js';
import { IntakeApprovalService } from './intake/approval.js';
import { IntakeSlicingService } from './intake/slicing.js';
import { ChildWorkerService } from './dispatch/child-workers.js';
import { JobExecutionStop, jobStopFailedNotice, jobStopUnprovenNotice, watchParkedJobs } from './dispatch/job-stop.js';
import { createVerificationServer, type VerificationBudget } from './verify/server.js';
import { laneLifecycleHooks, ReportLaneSlimmer, startLaneSlimmer } from './worktrees/slimming.js';
import { ExpiryService, startExpiry } from './maintenance/expiry.js';
import { createDiskServer, diskFloorFor, diskServiceFor, silasReleaseBound, startDisk, type DiskBoardView } from './maintenance/disk.js';
import { RepoMoveReconciler } from './maintenance/repo-moves.js';
import type { VerificationQueueView } from './verify/scheduler.js';
import { createService } from './server.js';
import { adoptRollMarker, reconcileStaleRoll } from './roll/adopt.js';
import { RollController, ROLL_SWAP_EXIT_CODE } from './roll/controller.js';
import { createRollProbes } from './roll/probes.js';
import { createRollServer } from './roll/server.js';
import { readRollState } from './roll/state.js';
import { createAttachmentsServer } from './attachments/server.js';
import { createMediaServer } from './media/server.js';
import { PrMediaPublisher } from './media/publisher.js';
import { CameraDirector } from './media/director.js';
import { AgentBrowserDriver } from './media/web-adapter.js';
import { uploadsDirNeedsHardening } from './attachments/resolver.js';
import { JournalStore } from './lessons/journal.js';
import { BibleStore } from './lessons/bible.js';
import { DailyLessonCache } from './lessons/daily.js';
import { DailyCardStore } from './lessons/daily-card-store.js';
import { DailyCardWriter, DAILY_CARD_SESSION_ROLE, dailyCardSessionDir, dailyCardSpawnOptions, reviewTurnIfFree } from './lessons/daily-card-writer.js';
import { createBibleReferences } from './lessons/references.js';
import {
  DreamEngine,
  DreamScheduler,
  DREAM_STATE_FILE,
  dreamFailureIncidents,
  LessonProposals,
  lessonProposalNotifier,
  loadDreamState,
  repairCommand,
} from './lessons/dream.js';
import { AgentLessonsDistiller } from './lessons/distiller.js';
import { createSessionLessonsCapture } from './lessons/capture.js';
import { createReviewOutcomeCapture } from './lessons/review-capture.js';
import { createLessonsServer } from './lessons/server.js';
import { startVectorHalves, VectorService } from './vector/service.js';
import type { VectorBoardView } from './vector/board.js';
import { BriefingReviewService } from './briefing-review/service.js';
import type { BriefingReviewBoardCounts } from './briefing-review/board.js';
import { createVectorServer } from './vector/server.js';
import { createOwnerApprovalService, withdrawUnhostedOwnerApprovals, type OwnerApprovalService } from './dispatch/owner-approvals.js';
import { OnboardingService, startOnboarding, type OnboardingDispatchInput, type OnboardingProofDirective } from './onboarding/service.js';
import { DEFAULT_BUILD_HEIST_PROFILE } from './plans/profile-names.js';
import { onboardingProbesDir } from './onboarding/proof.js';
import { createOnboardingServer } from './onboarding/server.js';
import { heistWorkWaiting as raidHeistWorkWaiting, VectorRaidRunner } from './vector/runner.js';
import { closeJevIncidents } from './notifications/retired-provider-incidents.js';
import { DECISION_THRESHOLDS, DeterministicDecisionService } from './supervision/guidance.js';
import type { Role, RuntimeId } from './config.js';
import type { GruCommandConfig } from './config.js';
import { defaultListenerProbe, foreignListener, type ListenerOwner } from './listener-probe.js';
import { dialHost } from './cli/service.js';
import {
  assertWorktreeListenPort,
  WorktreePortSquatRefused,
} from './service-port-guard.js';
import {
  isGitHubRemote,
  isGitLabRemote,
  probeGitHubRemote,
  probeGitLabRemote,
  probeReviewPolicy,
  repoRemote,
  runRuntimeReviewPreflight,
  type ReviewLensModelProof,
} from './dispatch/review-path.js';
import { loadPerkinsPolicy } from './dispatch/perkins-review/policy.js';
import type { NativeAgentTool, SpawnOptions } from './runtime/types.js';
import { serviceWorkflowAuthority } from './workflows/session.js';
import { loadBundledWorkflowRuntime } from './workflows/runtime.js';
import { REQUIRED_GAME_PLAN_WORKFLOW_FILE } from './workflows/manifest.js';
import { gameRepoLookup, heistProfileChoices, isGameRepo, nameableTaskProfiles, persistedTaskProfile, proveGameLensModels, reportGameDevRuntimes, resolveTaskProfile, REVIEWER_PROFILE, taskProfileSpawnOptions } from './game-dev.js';
import { runtimeCliBinary, whichBinary } from './runtime/probe.js';

/** The process LISTENING on the configured instance port when it is not us
 * (null: free, ours, ephemeral, or the platform has no probe). Port-squat
 * prevention, owner incident 2026-09-23 — see src/listener-probe.ts. */
function instancePortForeignListener(config: GruCommandConfig): Promise<ListenerOwner | null> {
  if (config.server.port === 0) return Promise.resolve(null);
  return foreignListener({
    probe: defaultListenerProbe,
    host: dialHost(config.server.host),
    port: config.server.port,
    selfPid: process.pid,
  });
}

/** Hard error + action-required for a foreign listener on the instance port
 * (never a silent loopback 503). `when` distinguishes the pre-bind check
 * from the post-bind pid check in the log/detail. */
function reportForeignListener(
  foreign: ListenerOwner,
  config: GruCommandConfig,
  port: number,
  logger: Logger,
  notifications: NotificationCenter,
  when: 'before' | 'while',
): void {
  logger.log('error', 'foreign listener owns the instance port — refusing to serve', {
    host: config.server.host,
    port,
    foreign_pid: foreign.pid,
    foreign_command: foreign.command,
    detected: when,
  });
  notifications.post({
    kind: 'port-squat',
    routing: 'needs-owner',
    severity: 'error',
    title: 'Another program is using the port Gru Command needs',
    detail:
      `Port ${port} is held by ${foreign.command === '' ? 'an unknown command' : foreign.command} (pid ${foreign.pid}), ` +
      `which owns ${dialHost(config.server.host)}:${port} ` +
      `${when === 'before' ? 'before this service could bind it' : 'while this service bound the same port'} ` +
      '— loopback clients would reach the squatter. Stop it, then restart the service.',
  });
}

/** Fail-closed four-leg review pre-flight (user amendment 2026-09-20),
 * plus the non-blocking verdict-publication-identity advisory (issue #444). */
async function reviewPreflightCheck(
  config: ReturnType<typeof loadConfig>,
  registry: RuntimeRegistry,
  repoPath: string,
  repo: string = basename(repoPath),
  isGame: (repo: string) => boolean = (name) => isGameRepo(config, name),
): Promise<Awaited<ReturnType<typeof runRuntimeReviewPreflight>>> {
  let thinking: string | undefined;
  let lensModels: readonly ReviewLensModelProof[] | undefined;
  const gameReview = isGame(repo);
  const preflight = await runRuntimeReviewPreflight(async () => {
    if (!gameReview) {
      // Software repositories keep today's perkins role resolution exactly.
      const model = await registry.prepareReviewModel('perkins');
      thinking = registry.reviewThinkingLevel('perkins');
      return model;
    }
    // Game reviews resolve the reviewer profile by default (Slice 1 default
    // claude-code/opus) plus any configured per-lens profile override. The
    // lens pack comes from the pinned policy, never from repository files.
    // Each distinct profile is probed once per request (#749 review).
    const policy = loadPerkinsPolicy();
    const { defaultProof, proofs } = await proveGameLensModels(
      (profile) => registry.prepareReviewModelForProfile(profile, 'perkins'),
      policy.gamePack.fullLenses,
      config.gameDev.lensProfiles ?? {},
    );
    lensModels = proofs;
    thinking = defaultProof.thinkingLevel;
    return defaultProof.model;
  }, {
    'resource-integrity': () => {
      loadPerkinsPolicy();
    },
    'code-host': async () => {
      const remote = repoRemote(repoPath);
      if (remote === null) throw new Error(`repository origin is not a parseable https/ssh remote: ${repoPath}`);
      if (isGitHubRemote(remote.host)) probeGitHubRemote(remote);
      else if (isGitLabRemote(remote.host)) await probeGitLabRemote(remote, process.env['GITLAB_TOKEN'] ?? process.env['GL_TOKEN']);
      else {
        throw new Error(
          `unsupported code host '${remote.host}' — the review gate supports GitHub (gh) and GitLab (GITLAB_TOKEN) remotes`,
        );
      }
    },
    'review-policy': () => probeReviewPolicy({ reviewEnabled: () => config.review.enabled }),
  });
  const result = preflight.ok && thinking !== undefined
    ? { ...preflight, reviewThinkingLevel: thinking, ...(lensModels === undefined ? {} : { lensModels }) }
    : preflight;
  // Named, non-blocking advisory (issue #444): `[review] enabled = true`
  // with no Perkins App bundle means this round would run and then fail to
  // publish on a self-author 422. The route is deliberately unchanged (the
  // documented legacy publisher stays a compatibility boundary); the gap is
  // named at the request instead of after a full wasted round. The remote
  // probe runs only when the gap exists, so App-mode requests pay nothing.
  const identity = assessVerdictPublicationIdentity({
    instanceDir: config.instanceDir,
    dataDir: config.dataDir,
    reviewEnabled: config.review.enabled,
  });
  // The advisory belongs to the Perkins route only: a failed leg already
  // routes to the fallback gate, which posts no Perkins verdict.
  const warning = !result.ok || identity.gap === null
    ? null
    : verdictPublicationIdentityWarning(identity, repoRemote(repoPath));
  return warning === null ? result : { ...result, warnings: [...(result.warnings ?? []), warning] };
}
import { ChatFrameLog } from './chat/frame-log.js';
import { createChatServer, supervisedGruSlotOptions, surfaceNotificationInChat } from './chat/server.js';
import { resolveChatAbout } from './chat/about.js';
import { GruAwareness } from './chat/awareness.js';
import { BOARD_WS_PATH } from './board/frames.js';
import { GruSessionPointer } from './chat/session-state.js';
import { createStaticRoot, defaultStaticRoot } from './static.js';
import { SERVICE_NAME, VERSION } from './version.js';

/** Non-secret override flags from the Claude settings file (presence
 * booleans only; values never read into memory beyond the check). A
 * missing/unreadable file counts as NO override — the env overrides and
 * the keychain item itself remain the binding proofs. */
function claudeSettingsOverridesPresent(): boolean {
  try {
    const raw = readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (typeof parsed['apiKeyHelper'] === 'string' && parsed['apiKeyHelper'] !== '') return true;
    const env = parsed['env'];
    if (typeof env !== 'object' || env === null) return false;
    const keys = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN'];
    return keys.some((key) => (env as Record<string, unknown>)[key] !== undefined);
  } catch {
    return false;
  }
}

async function main(): Promise<number> {
  const bootHr = process.hrtime.bigint();
  // New shipped defaults for settings the owner never changed
  // (src/config-defaults.ts), applied before the first config load. It never
  // stops the boot, and it writes nothing where the worktree listen guard
  // below would refuse this process.
  const configDefaults = runConfigDefaultsStep({
    guard: (next) => assertWorktreeListenPort({ checkoutRoot: defaultPackageRoot(), port: next.server.port, env: process.env }),
  });
  /** A boot refused before the logger exists still reports a failed step. */
  const reportConfigDefaultsEarly = (): void => logConfigDefaultsOutcome(configDefaults, (level, msg, fields) => {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields })}\n`);
  });
  // Capture once, then remove the provider key from the ambient process
  // environment before probes, agents, setup hooks, git, or gh can spawn;
  // then load the config and supply its [env] (#494) the same way.
  let boot: ServiceEnvironment;
  try {
    boot = bootServiceEnvironment();
  } catch (error) {
    if (error instanceof ConfigError) {
      reportConfigDefaultsEarly();
      process.stderr.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          msg: 'configuration invalid — refusing to start',
          detail: error.message,
        })}\n`,
      );
      return 1;
    }
    throw error;
  }
  const { config } = boot;

  // The managed repositories while GC runs (#693): config.toml's list, and
  // one GC creates for a plan the owner approved, managed at once.
  const managedRepos = new ManagedRepoRegistry(config.managedRepos);
  const live = liveManagedRepos(config.workspaceRoot, managedRepos);

  // Port-squat prevention (owner incident 2026-09-23): a service spawned
  // from a git worktree must never bind the instance port — macOS lets a
  // loopback squatter coexist with the real wildcard/LAN bind, so this is
  // refused BEFORE any instance state is touched or any socket binds.
  try {
    assertWorktreeListenPort({
      checkoutRoot: defaultPackageRoot(),
      port: config.server.port,
      env: process.env,
    });
  } catch (error) {
    if (error instanceof WorktreePortSquatRefused) {
      reportConfigDefaultsEarly();
      process.stderr.write(
        `${JSON.stringify({
          ts: new Date().toISOString(),
          level: 'error',
          msg: 'refusing to listen from a worktree checkout',
          detail: error.message,
        })}\n`,
      );
      return 1;
    }
    throw error;
  }

  const logger = new Logger(config.dataDir, true, {
    maxBytes: config.logging.maxBytes,
    keep: config.logging.keep,
  });
  const identity = loadOrCreateIdentity(config.dataDir);
  const buildInfo = readBuildInfo();
  const repoRoot = defaultPackageRoot();
  logger.info('boot', {
    service: SERVICE_NAME,
    version: VERSION,
    pid: process.pid,
    workspace_root: config.workspaceRoot,
    data_dir: config.dataDir,
    config_file: configPathFor(config.instanceDir),
    config_loaded: config.sourceFile !== null,
    default_runtime: config.runtimes.default,
    install_id: identity.installId,
    build_sha: buildInfo.rev,
    // [env] names only: its values are secrets and never reach the log.
    ...(config.env.names.length > 0 ? { config_env: { supplied: boot.supplied, inherited: boot.inherited } } : {}),
  });
  logConfigDefaultsOutcome(configDefaults, (level, msg, fields) => logger.log(level, msg, fields));
  const retiredNotice = retiredSectionsNotice(config.retiredSections);
  if (retiredNotice !== null) logger.log('warn', retiredNotice, { sections: config.retiredSections });
  // Self-roll adoption (issue #34): the previous process wrote the swap
  // marker and exited for relaunch; this boot consumes it — logs
  // "rolled to <sha>", marks the record done, clears the marker. Sessions
  // resume through the existing boot path (#42 cure); the roll's drain
  // phase is what keeps a swap from interrupting a live turn by design.
  const rollAdoption = adoptRollMarker({
    dataDir: config.dataDir,
    runningSha: buildInfo.rev,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // A roll record that never swapped (restart for another reason mid-roll)
  // must not read as live: reconcile it to failed after adoption.
  reconcileStaleRoll({
    dataDir: config.dataDir,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // E9 / SPEC ruling 19: uploads-dir scaffolding next to the other
  // instance dirs (logs/, chat/) — DIRECTORY CREATION ONLY in E9; the
  // attach flow (this lane) rides it for clipboard/phone material.
  // Instance state stays under the data dir, never inside the workspace
  // root (ruling 7). Failure is loud and named (EACCES/ENOSPC never
  // surface as a raw stack).
  const uploadsDir = join(config.dataDir, 'uploads');
  const preBootstrapPatchRoot = join(config.dataDir, 'prebootstrap-patches');
  try {
    // 0700 like every other instance dir (chat/, sessions/, ledger/) —
    // uploads will carry user material; not group/world traversable.
    mkdirSync(uploadsDir, { recursive: true, mode: 0o700 });
    // W-D (E9 r3 carry): creation-only 0700 left a pre-existing 0755
    // uploads dir loose forever — harden at EVERY boot, refuse to start
    // when the chmod fails (a perms regression must never boot quiet).
    if (uploadsDirNeedsHardening(uploadsDir)) {
      const previousMode = statSync(uploadsDir).mode & 0o777;
      chmodSync(uploadsDir, 0o700);
      logger.info('uploads_dir hardened to 0700 (was loose)', {
        path: uploadsDir,
        previous_mode: previousMode.toString(8),
      });
    }
    logger.info('uploads_dir', { path: uploadsDir });
  } catch (error) {
    logger.error('uploads dir creation failed — refusing to start (SPEC ruling 19)', {
      path: uploadsDir,
      error: String(error),
    });
    return 1;
  }
  // Hash-pinned pre-bootstrap package material is private instance data,
  // separate from project checkouts and protected at every service start.
  try {
    mkdirSync(preBootstrapPatchRoot, { recursive: true, mode: 0o700 });
    const patchRootStat = lstatSync(preBootstrapPatchRoot);
    if (!patchRootStat.isDirectory() || patchRootStat.isSymbolicLink()) throw new Error('prebootstrap package root must be a real directory, not a symlink');
    if ((patchRootStat.mode & 0o777) !== 0o700) chmodSync(preBootstrapPatchRoot, 0o700);
    logger.info('prebootstrap_patch_root', { path: preBootstrapPatchRoot });
  } catch (error) {
    logger.error('private prebootstrap package directory creation failed — refusing to start', {
      path: preBootstrapPatchRoot,
      error: String(error),
    });
    return 1;
  }

  const state: ServiceShutdownState = {};
  // Crash forensics (amendment #2): structured fatal lines for anything that
  // escapes, AND the durable shutdown record's terminal `fatal` entry naming
  // the failure, so a fatal exit is not mistaken for an external kill by the
  // next boot. Best-effort: a dying process is never kept alive by bookkeeping.
  // `process.exit` joins the thread pool's threads, so it never returns
  // while the pool is frozen (src/supervision/pool-freeze.ts). Every exit
  // below asks first: with the freeze watchdog's job unanswered, or once a
  // self-restart has begun, the process ends itself outright instead. Both
  // are false until the watchdog exists, so boot exits as it always did.
  let poolUnanswered: () => boolean = () => false;
  let freezeRestartBegun = false;
  const exitProcess = createFreezeAwareExit({ hard: () => freezeRestartBegun || poolUnanswered() });
  registerFatalExitHandlers({
    store: () => state.store,
    logger,
    exit: exitProcess,
    on: (event, handler) => { process.on(event, handler); },
  });
  let shuttingDown = false;
  /** Service-stopping signal (pacing): aborts QUEUED admission waits and
   * lets delivery settlement observe shutdown instead of hanging. */
  const serviceStop = new AbortController();
  const shutdown = (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    startServiceShutdown({ signal, exitCode, logger, state, serviceStop, exit: exitProcess });
  };
  // Registered before the server starts so a signal in the boot window is
  // still a graceful, logged exit.
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Runtime layer (E2): durable session store + adapter registry, booted
  // BEFORE the server so /health can answer with real signals from the
  // first request. Growth findings also hit the log (SPEC ruling 12).
  const store = new SessionStore(config.dataDir, { log: (level, msg, fields) => logger.log(level, msg, fields) });
  // Lazy authoritative records preserve boot order; dispatch and fallback use
  // the same tested assignment and deliverable-selection wiring.
  const workflowAuthority = serviceWorkflowAuthority(config.dataDir, () => ledger, undefined, configPathFor(config.instanceDir));
  // #464: review-owner markers carry this process's start identity, read
  // once here, before anything can write one, so a failure is loud at boot.
  if (thisProcessIdentity() === null) {
    logger.log('warn', 'process start identity cannot be read; review-owner markers and session locks carry none, so a restart cannot prove their holder gone while its pid is taken', {
      pid: process.pid, platform: process.platform,
    });
  }
  // #678: this boot's job tokens. The key lives in memory only, so a restart
  // re-mints every lane's token at its next session.
  const jobTokens = createJobTokenAuthority();
  const registry = new RuntimeRegistry(serviceRegistryOptions({
    config,
    store,
    verificationConfigFile: configPathFor(config.instanceDir),
    workflowLaneFor: workflowAuthority.workflowLaneFor,
    workflowBuildFor: workflowAuthority.workflowBuildFor,
    workflowAgentFor: workflowAuthority.workflowAgentFor,
    workflowJobScopesFor: workflowAuthority.workflowJobScopesFor,
    gameDevForRepo: (repoName) => isGame(repoName),
    taskProfileForJob: (jobId) => persistedTaskProfile(ledger, jobId),
    // #161: [dispatch] child_workers is the one switch for a minion's
    // child-worker tools; the registry decides each spawn by it.
    childWorkerTools: config.dispatch.childWorkers,
    log: (level, msg, fields) => logger.log(level, msg, fields),
    // #464: review-owner cessation outlives the process that observed it.
    reviewOwnerCessation: ledgerReviewOwnerCessation(() => ledger),
    // #486: a session spawned in a registered lane carries the lane's token,
    // and once the lane's sessions have all settled, what they left running
    // in it is reaped (the manager lands below).
    laneProvenanceFor: (cwd) => laneProvenanceFromLedger(ledger, (level, msg, fields) => logger.log(level, msg, fields))(cwd),
    // #678: a worker in its job's own lane carries that job's token.
    jobTokenFor: (lane) => jobTokenForLane(ledger, jobTokens)(lane),
    // Not once the service stops: its shutdown disposes every session, and
    // the ledger closes under a reap.
    onLaneQuiet: (laneId) => {
      if (!serviceStop.signal.aborted) void laneManager?.reapLaneAfterTurn(laneId, serviceStop.signal);
    },
  }));
  const growth = registry.boot();
  state.store = store;
  state.registry = registry;
  logger.info('session store ready', {
    sessions_dir: store.sessionsDir,
    growth_findings: growth.findings.length,
  });

  // Ledger + board (E6): the SQLite record opens (and migrates) before
  // the HTTP server so a schema failure refuses boot loudly. The board
  // engine feeds on the registry tap; the transcript service reads the
  // session store.
  // An update that migrates copies the ledger first (docs/LEDGER.md, "Copy
  // before a migration"). Any failure to open it (a copy that cannot be made,
  // a migration that fails, a guard) stops the boot named in the service log,
  // with where the way back is, not on stderr alone.
  let ledgerDb: LedgerDb;
  try {
    ledgerDb = new LedgerDb(config.dataDir, {
      log: (level, msg, fields) => logger.log(level, msg, fields),
      copyBeforeMigration: config.ledger.copyBeforeMigration,
    });
  } catch (error) {
    if (error instanceof LedgerMigrationCopyError) {
      logger.error('ledger copy before migration failed — this start migrated nothing, refusing to start', {
        error: error.name,
        detail: error.message,
        ledger: error.ledger,
        copy: error.copy,
        schema_version: error.fromVersion,
        previous_build_opens: error.previousBuildOpens ?? error.ledger,
        needed_bytes: error.neededBytes,
        free_bytes: error.freeBytes,
        existing_copies: error.existingCopies,
      });
      return 1;
    }
    logger.error('ledger did not open — refusing to start', {
      error: error instanceof Error ? error.name : 'error',
      detail: error instanceof Error ? error.message : String(error),
      copy: error instanceof LedgerMigrationError ? error.copy : null,
      previous_build_opens: error instanceof LedgerMigrationError ? error.previousBuildOpens : null,
    });
    return 1;
  }
  const bus = new EventBus({
    onListenerError: (message) => logger.log('error', 'event bus listener failed', { detail: message }),
  });
  const ledger = new LedgerApi(ledgerDb.handle, { bus, log: (level, msg, fields) => logger.log(level, msg, fields) });
  // Game-dev mode (#744): a repository in [game_dev] repos, or one GC
  // created for a plan the owner marked a game (owner ruling 2026-12-19:
  // the plan's own flag, carried by the plan's repository link until
  // config lists it). Every game check below asks this one lookup.
  const isGame = gameRepoLookup(config, ledger, bus);
  // A crash between a picture file's write and its event's commit leaves a
  // file no event names: sweep those at boot, before anything serves them.
  const sweptPictures = sweepPlanPictureFiles(config.dataDir, ledger);
  if (sweptPictures.length > 0) logger.info('removed plan picture files no event names', { count: sweptPictures.length });
  // Restart forensics: a previous process whose shutdown began and never
  // reached a terminal record left its session lock behind and died without a
  // trace. Say so once — one log line and one durable service event naming the
  // predecessor's pid and the last stage it reached — so the next silence is
  // diagnosable. The report never fails the boot.
  reportUnfinishedPredecessorShutdown({ store, logger, ledger });
  // Amendment #6 / E1: the same report runs again just before this process's
  // own shutdown checkpoint replaces the record, so an unmarked predecessor
  // record is never destroyed by a graceful stop.
  state.predecessorReport = () => reportUnfinishedPredecessorShutdown({ store, logger, ledger });
  // Book of Lessons (owner design 2026-09-23): the journal is deliberate
  // capture; the bible is the distilled, pointer-referenceable memory. The
  // store is created here so the HTTP surface and the dispatch injection
  // share one instance; the dream cadence starts with Bob's slot below.
  const journal = new JournalStore(join(config.dataDir, 'journal'), {
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const bible = new BibleStore(join(config.dataDir, 'bible'), {
    chapterCapBytes: config.lessons.chapterCapBytes,
    indexCapBytes: config.lessons.indexCapBytes,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // A pristine book is seeded; a damaged one (chapters or state but no
  // INDEX.md) is never silently recreated — logged here, and every dream
  // pass fails loudly on it (an action-required incident).
  try {
    bible.ensureSeeded();
  } catch (error) {
    logger.log('error', 'the Book of Lessons is damaged — not seeded', { error: String(error) });
  }
  const lessonReferences = createBibleReferences({
    bible,
    maxReferences: config.lessons.maxReferences,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Break Room: one Book of Lessons entry per UTC day, cached in memory so
  // frequent board snapshots never re-read chapters. The GIPHY beta key
  // reaches the browser through the snapshot (GIPHY requires client-side
  // calls); the boot step keeps it out of every child's environment.
  const breakRoomGiphyKey = boot.giphyApiKey;
  const dailyLessons = new DailyLessonCache({
    readChapters: () => bible.readChapters(),
    stamp: () => statSync(bible.chaptersDir).mtimeMs,
    onReadFailed: (error) => logger.log('warn', 'Break Room lesson could not be read — retrying at most once a minute', { error: String(error) }),
  });
  const lessonsCapture = createSessionLessonsCapture({
    journal,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Perkins verdicts are learning inputs (issue #221): every posted round
  // verdict journals its consolidated blockers as deliberate finding
  // entries (source perkins:<round>), so the dream learns from reviews
  // without waiting for Bob's periodic pass. Idempotent per round via a
  // sidecar next to the review artifacts; runs regardless of [lessons]
  // enabled — capture
  // is deliberate and must never be lost.
  createReviewOutcomeCapture({
    bus,
    journal,
    artifactRoot: join(config.dataDir, 'reviews'),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // E7: late-bound supervision feed — the engine is constructed before
  // the supervisor exists; the closure resolves per snapshot.
  let supervisor: Supervisor | null = null;
  // Deploy drift (board UX v4): the running build's revision vs
  // origin/main. The tracker checks in the background (boot is never
  // blocked by git/network) and the snapshot carries the cached view.
  const deployDrift = new DeployDriftTracker({
    repoRoot: defaultPackageRoot(),
    build: readBuildInfo(),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Managed repository overview (owner-approved compact rows A): the
  // read-only GitHub/GitLab projection of the configured managed-repo
  // registry. Own bounded cadence (never per-render, never per-tab),
  // coalesced, server-side through the user's gh and glab CLI logins
  // (#480); the snapshot carries the cached view. Rows are
  // absent (null) until the first pass runs. Each committed GitHub
  // observation also feeds the default-branch CI alert (#446), built once
  // the notification center exists below — the tracker starts only after
  // that, so no first pass is lost.
  const repoOverview = createManagedRepoOverviewTracker(config, {
    liveRepos: live.names,
    api: new GhRepoOverviewApi(),
    gitlabApi: new GitLabRepoOverviewApi(),
    log: (level, msg, fields) => logger.log(level, msg, fields),
    onDefaultBranchRuns: (observation) => defaultBranchCi.observe(observation),
    // A jammed thread pool says what its threads are blocked in, beside service.log.
    captureThreads: () => captureThreadStacks({ dir: join(config.dataDir, 'logs') }),
  });
  // Late-bound (the verification server lands below) — same pattern as
  // supervisionFor above.
  let verificationView: () => VerificationQueueView | null = () => null;
  // The disk row (#427 PR 3): late-bound too — the disk service needs the
  // worktree manager, expiry and the verification server below.
  let diskBoardView: () => DiskBoardView | null = () => null;
  // The raids card (#351): late-bound too — the Vector service is built
  // after the engine.
  let vectorBoardView: () => VectorBoardView | null = () => null;
  // Nefario's block (GH-505): late-bound too — the briefing-review service
  // needs the dispatcher, which lands after the engine.
  let briefingReviewBoardCounts: () => BriefingReviewBoardCounts | null = () => null;
  // Durable pipeline queue (owner approvals j-239/j-1064): late-bound too —
  // the mechanical consumer is constructed after the dispatcher it feeds.
  let pipelineView: () => import('./ledger/pipeline.js').PipelineBoardView | null = () => null;
  let pipeline: PipelineService | null = null;
  // Provider pacing (owner heist 2026-09-29): one resolved policy for the
  // process — the optional rate-limit backoff plus the FIFO admission gate
  // shared by worker dispatches, directive deliveries, and Perkins rounds.
  // Every queue/admission lands on the ledger; the board snapshot carries
  // the live gate view. Default admission is enabled and unlimited; operators set
  // turn caps independently of the resident-session budget.
  // A minion turn that is granted its slot first restores the job's slim
  // lanes (#427); so do a verification and a provider continuation (the
  // service's stop ends its restore and the continuation), a release that
  // saved a lane's work tells the owner, and a lane refused over submodule
  // work or restored without what its setup made tells Gru. One factory
  // makes these hooks (the tests run the same ones). Late-bound: the
  // worktree manager and the notification center land below.
  let laneManager: WorktreeManager | null = null;
  const laneHooks = laneLifecycleHooks({
    manager: () => laneManager,
    notifications: { post: (input) => notifications.post(input) },
    ledger,
    stopSignal: serviceStop.signal,
  });
  // A slow-removal row the process before left open names a removal that
  // ended with it (#707): closed before any release runs.
  try {
    laneHooks.closeStoppedRemovalRows();
  } catch (error) {
    logger.log('warn', 'the slow-removal rows of the process before could not be closed; they close when their lanes are released', { error: String(error) });
  }
  const pacing = resolvePacingPolicy(config.pacing, {
    record: (event) => {
      ledger.appendCustomEvent({
        kind: event.kind,
        agentId: event.agentId ?? null,
        jobId: event.jobId ?? null,
        payload: event.payload,
      });
    },
    prepareWorkerTurn: laneHooks.beforeWorkerTurn,
  });
  // The Break Room card's daily line (owner rulings 2026-12-19): one small
  // isolated session on Bob's model per UTC day and lesson, in
  // Gru's voice, cached durably. The snapshot only reads the cache; the
  // session runs from the writer's own timer (started below with the other
  // helpers), takes a place and a review turn only when both are free now,
  // and never waits for either, so it never holds up a minion.
  const dailyCardStore = new DailyCardStore(join(config.dataDir, 'break-room', 'cards.json'), (level, msg, fields) => logger.log(level, msg, fields));
  dailyCardStore.load();
  const dailyCardWriter = new DailyCardWriter({
    store: dailyCardStore,
    lesson: () => dailyLessons.view(),
    enabled: () => config.lessons.enabled && config.lessons.dailyCardWriter,
    wantPhrases: breakRoomGiphyKey !== null,
    names: () => live.names(),
    tryPlace: () => registry.tryReserveResident(),
    tryTurn: (id) => reviewTurnIfFree(pacing.gate, id),
    // Bob's runtime, model and thinking, on Perkins's pool role (as Vector):
    // a second live bob row would read as a duplicate of resident Bob.
    spawn: async (policy, place, signal) => {
      const bobRuntime = registry.runtimeIdFor('bob');
      const bobPolicy = resolveSpawnPolicy(config, bobRuntime, 'bob');
      const cwd = dailyCardSessionDir(join(config.dataDir, 'break-room', 'session'));
      const handle = await registry.spawnWithResident(DAILY_CARD_SESSION_ROLE, dailyCardSpawnOptions(
        { runtimeId: bobRuntime, model: bobPolicy.model, thinkingLevel: bobPolicy.thinkingLevel }, policy, cwd, signal,
      ), place);
      ledger.registerAgent({ id: handle.id, role: DAILY_CARD_SESSION_ROLE, label: 'daily card', sessionFile: handle.sessionFile, parentage: 'top-level' });
      return handle;
    },
    dispose: (handle) => registry.disposeHandle(handle),
    limitPatterns: compileRateLimitPatterns(config.pacing),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const breakRoomView = (): BreakRoomView | null => {
    if (!config.lessons.enabled) return null;
    const { date, lesson } = dailyLessons.view();
    return { date, lesson, giphyApiKey: breakRoomGiphyKey, card: dailyCardWriter.card(date, lesson) };
  };
  // How each plan's build stands (#693 phase 3): the PLANS band, the job
  // rows, the plan routes and the Plan room's stream read it. A head GC
  // merges by itself (#702) is "merging", never one for the owner: the same
  // answer that keeps it off FOR YOU (`autoMergeHasHead`), with the moment
  // it can end. A repository GC no longer manages keeps its records under
  // the workspace, where intake put them.
  const buildStatus = createBuildStatusReader({
    ledger,
    bus,
    // Each repository looked up once, again only when its place changes:
    // a read of the plans runs no git.
    repoPath: placeCachedRepoPath(config.workspaceRoot, (name) => managedRepoPathByName(config.workspaceRoot, live.names(), name)),
    recordsPath: placeCachedRepoPath(config.workspaceRoot, (name) => managedRepoPathByName(config.workspaceRoot, [name], name)),
    mergesItself: (jobId, sha, now) => autoMergeHeadUntil(ledger, jobId, sha, now),
    isGameRepo: (repo) => isGame(repo),
    workflow: () => intake.workflow(),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const engine = new BoardEngine({
    ledger,
    bus,
    isGameRepo: (repo) => isGame(repo),
    planBuilds: (plans) => buildStatus.board(plans),
    // PR media (docs/PR-MEDIA.md): FOR YOU ready-PR rows carry the captures
    // bound to their exact head.
    prMedia: () => config.prMedia,
    // The publisher rides the Silas signal poll (below): with Silas or its
    // poll off, the card says publishing is off instead of "posting".
    prMediaPublishing: () => config.silas.enabled && config.silas.pollIntervalMs > 0,
    supervisionFor: (agentId) => supervisor?.viewFor(agentId) ?? null,
    // Issue #171 truthful agent status: the live registry's handle set is
    // the authoritative current-runtime ownership probe. Together with the
    // supervision feed (adoptions + hydrated durable stops) it classifies
    // every ledger row as current / historical / unverified — stale rows
    // left by an unclean stop no longer read as live crew.
    runtimeOwnership: () => ({
      ownedAgentIds: new Set(registry.listHandles().map((handle) => handle.id)),
    }),
    pacing: () => (config.pacing.enabled ? pacing.gate.view() : null),
    buildDrift: () => deployDrift.view(),
    // Each row says whether GC merges code there by itself (#712).
    repoOverview: () => {
      const view = repoOverview.view();
      if (view === null || autoMerger === undefined) return view;
      const merger = autoMerger;
      return { rows: view.rows.map((row) => ({ ...row, merge: merger.repositoryLabel(row) })) };
    },
    breakRoom: () => breakRoomView(),
    verifyQueue: () => verificationView(),
    disk: () => diskBoardView(),
    vector: () => vectorBoardView(),
    briefingReview: () => briefingReviewBoardCounts(),
    briefingReviewStage: config.briefingReview.stage,
    pipeline: () => pipelineView(),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  registry.onAgentEvent((envelope) => {
    engine.onRuntimeEvent(envelope);
    pipeline?.noteRuntimeEvent(envelope);
  });
  deployDrift.start();
  state.deployDrift = deployDrift;

  // Chat (E4): the single Gru session behind /ws. The durable frame log
  // loads and boot-settles BEFORE the HTTP server accepts anything (r1
  // N13): a corrupt log refuses boot without ever having listened, and no
  // client can attach to an unsettled log. The Gru spawn is lazy-warm
  // (warmup is best-effort, first message retries under the chat spawn
  // backoff) so a model outage can never keep the service down. Since E7
  // the Gru session runs behind a SUPERVISED slot: the supervisor adopts
  // it, watches turn liveness, restarts it up the ladder, and trips the
  // crash-loop breaker.
  const chatDir = join(config.dataDir, 'chat');
  const frameLog = ChatFrameLog.load(
    chatDir,
    (level, msg, fields) => logger.log(level, msg, fields),
    { maxBytes: config.chat.frameLogMaxBytes, keep: config.chat.frameLogKeep },
  );
  // Needs-owner notifications surface in chat (SPEC ruling 13; owner routing
  // split 2026-09-23: action-required is MACHINE attention and never renders
  // in a human-facing band — the awareness wake carries it to Gru instead).
  // The chat server arrives one step below; late-bind the callback.
  let surfaceInChat: (notification: NotificationRecord) => void = () => {};
  const notifications = new NotificationCenter({
    ledger,
    bus,
    onNeedsOwner: (notification) => surfaceInChat(notification),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // What the default-upgrade step rewrote, now that it can be recorded: this
  // start's, and any an earlier start ended without telling.
  announceConfigDefaults(
    { instanceDir: config.instanceDir, stamp: config.defaultsVersion },
    { ledger, notifications, log: (level, msg, fields) => logger.log(level, msg, fields) },
  );
  // Default-branch CI alert (#446): a managed repo's default-branch
  // workflow turning red wakes Gru; a newer passing run resolves it.
  const defaultBranchCi = new DefaultBranchCiWatch({
    ledger,
    notifications,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  repoOverview.start();
  state.repoOverview = repoOverview;
  // Owner-attention migration (owner release 2026-10-11): unacked
  // needs-owner rows from before the responsibility chain was enforced are
  // re-triaged to Gru's machine queue with a recorded note (full detail
  // preserved). Registered owner kinds keep their place; nothing is acked,
  // resolved, dropped or executed. Bounded and idempotent.
  try {
    const ownerReconcile = reconcileLegacyOwnerAttention({
      ledger,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    if (ownerReconcile.retriaged > 0 || ownerReconcile.failed > 0) {
      logger.info('legacy owner attention reconciled', {
        examined: ownerReconcile.examined,
        retriaged: ownerReconcile.retriaged,
        kept: ownerReconcile.kept,
        failed: ownerReconcile.failed,
      });
    }
  } catch (error) {
    // Never fail boot on the migration; the next boot retries it.
    logger.warn('legacy owner attention reconciliation failed — retried next boot', { error: String(error) });
  }
  // Owner-approved Book of Lessons (owner decision 2026-10-07): the dream
  // proposes, the owner decides in For You, and only Accept writes.
  const lessonProposals = new LessonProposals({
    bible,
    notifier: lessonProposalNotifier({ notifications, ledger }),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // A decision interrupted by a crash or restart is finished, a stale
  // proposal withdrawn, and a pending one's For You notice re-ensured. A
  // corrupt record is logged here and fails the next dream pass loudly.
  try {
    lessonProposals.reconcile();
  } catch (error) {
    logger.log('error', 'lesson proposal reconcile failed at startup', { error: String(error) });
  }
  // Vector's raids, planning half (#351): code builds the candidate list,
  // Gru picks, FOR YOU holds proposals. Off unless [vector] enabled.
  // The dispatcher is built further down; a fix heist reaches it late-bound.
  let dispatchFixHeist: ((input: { readonly jobId: string; readonly repoPath: string; readonly title: string; readonly briefing: string }) => Promise<unknown>) | null = null;
  const vector = new VectorService({
    vector: config.vector,
    workspaceRoot: config.workspaceRoot,
    managedRepos: config.managedRepos,
    ledger,
    bus,
    notifications,
    dispatchFix: async (input) => {
      if (dispatchFixHeist === null) throw new Error('the dispatch service is not up yet');
      return await dispatchFixHeist(input);
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Silas's raid queue (#351): Vector runs on Perkins's read-only role with
  // his own prompt, through the same resident pool and pacing as every role.
  const vectorRaids = new VectorRaidRunner({
    vector: config.vector,
    workspaceRoot: config.workspaceRoot,
    ledger,
    raidsDir: join(config.dataDir, 'vector', 'raids'),
    spawnVector: async ({ policy, cwd, signal }) => {
      const handle = await registry.spawn('perkins', { cwd, signal, isolatedReview: policy });
      ledger.registerAgent({ id: handle.id, role: 'perkins', label: 'vector', sessionFile: handle.sessionFile, parentage: 'top-level' });
      return handle;
    },
    disposeVector: (handle) => registry.disposeHandle(handle),
    acquireTurn: (input) => pacing.gate.acquireReviewTurn(input),
    heistWorkWaiting: () => raidHeistWorkWaiting(pacing.gate.view()),
    notifications,
    onBreakIn: (breakIn) => {
      void vector.onBreakIn(breakIn.id).catch((error: unknown) => logger.log('error', 'vector break-in follow-through failed', { breakIn: breakIn.id, error: String(error) }));
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  vectorBoardView = () => vector.boardView();
  const vectorServer = createVectorServer({ token: config.auth.token, service: vector, log: (level, msg, fields) => logger.log(level, msg, fields) });
  // Onboarding heists (#427): code finds managed repositories whose origin
  // has no manifest and proposes (or dispatches) a manifest PR for each. The
  // dispatcher is built further down; a heist reaches it late-bound. So do
  // a proof's verification budget and its failure directive (#427 PR 1b).
  let dispatchOnboardingHeist: ((input: OnboardingDispatchInput) => Promise<unknown>) | null = null;
  let onboardingBudget: (() => VerificationBudget) | null = null;
  let directOnboardingProof: ((input: OnboardingProofDirective) => Promise<void>) | null = null;
  const onboarding = new OnboardingService({
    onboarding: config.onboarding,
    workspaceRoot: config.workspaceRoot,
    managedRepos: config.managedRepos,
    liveRepos: live.names,
    instanceDir: config.instanceDir,
    ledger,
    bus,
    notifications,
    dispatch: async (input) => {
      if (dispatchOnboardingHeist === null) throw new Error('the dispatch service is not up yet');
      return await dispatchOnboardingHeist(input);
    },
    proof: {
      probesDir: onboardingProbesDir(config.dataDir),
      setupTimeoutMs: config.worktrees.setupTimeoutMs,
      runTimeoutMs: config.verify.runTimeoutMs,
      budget: () => {
        if (onboardingBudget === null) throw new Error('the verification server is not up yet');
        return onboardingBudget();
      },
      github: new GhCliApi(),
      direct: async (input) => {
        if (directOnboardingProof === null) throw new Error('the directive path is not up yet');
        await directOnboardingProof(input);
      },
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const onboardingServer = createOnboardingServer({ token: config.auth.token, service: onboarding, log: (level, msg, fields) => logger.log(level, msg, fields) });
  const lessonsServer = createLessonsServer({
    config,
    journal,
    bible,
    references: lessonReferences,
    proposals: lessonProposals,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Durable follow-through observers: (a) an explicitly marked bounded
  // phase whose VALIDATED correlated completion landed records the owed
  // Gru decision durably (one obligation + one stable-kind action-required
  // hand-back on the existing wake path, even with no head move and on a
  // NONblocked lane); (b) the legacy blocked-only hand-back stays for
  // unmarked silas deliveries. Registered before boot recovery so
  // recovered deliveries are observed too. Observer failures are logged,
  // never bus-breaking.
  bus.subscribe((event) => {
    try {
      observePhaseCompletion(
        { ledger, notifications, log: (level, msg, fields) => logger.log(level, msg, fields) },
        event,
      );
    } catch (error) {
      logger.log('error', 'phase-completion observer failed', {
        kind: event.kind,
        job: event.jobId,
        error: String(error),
      });
    }
    try {
      observeFollowUpDelivery(
        { ledger, notifications, log: (level, msg, fields) => logger.log(level, msg, fields) },
        event,
      );
    } catch (error) {
      logger.log('error', 'follow-through observer failed', {
        kind: event.kind,
        job: event.jobId,
        error: String(error),
      });
    }
  });
  // Provider-recovery sensor (owner-approved 2026-09-28): constructed
  // BEFORE the supervisor so its recorder can observe wall stops, with
  // late-bound wake (SilasDriver lands below) and guarded re-arm ports.
  // Disabled by config = fully inert (no waits, no probes, no wakes).
  const silasWakePort: {
    trigger: (input: { kind: 'provider.restored'; routeKey: string }) => Promise<void>;
  } = {
    trigger: async (input) => {
      const driver = state.silas;
      if (driver === undefined) {
        logger.log('warn', 'provider-restored wake dropped — silas driver not yet started (the sweep retries)', {
          route: input.routeKey,
        });
        return;
      }
      await driver.trigger({ kind: 'provider.restored' });
    },
  };
  const slotReArmPort = {
    ownedProviderReArm: (agentId: string, waitId: string): boolean =>
      supervisorLive.ownedProviderReArm(agentId, waitId),
  };
  // Non-generation metadata readers (owner-approved overlay), composed
  // from read-only installed source interfaces: codex rides a nonmutating
  // one-off auth.json read (readStoredCredential — no store run, no
  // refresh); claude composes against the typed native snapshot port whose
  // platform proof is the keychain item itself (never a hardcoded brand
  // flag). ZERO generation on these paths, and their failures never fall
  // back to generation.
  const providerRecoverySensor = new ProviderRecoverySensor({
    config: config.providerRecovery,
    ledger,
    probe: new ModelRuntimeProbe({
      runtime: () => registry.piModelRuntime(),
      // The documented conservative finite bound governs the generation
      // probe too — not only the metadata readers/reservation expiry.
      timeoutMs: config.providerRecovery.probeTimeoutMs,
    }),
    metadataReaders: composeMetadataReaders({
      config: config.providerRecovery,
      codexAuthPath: undefined, // readStoredCredential resolves the installed auth.json itself
      fetch: {
        get: async ({ url, authorization, accept, timeoutMs, extraHeaders }) => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          timer.unref?.();
          try {
            const response = await fetch(url, {
              headers: { authorization, accept, ...(extraHeaders ?? {}) },
              signal: controller.signal,
              redirect: 'manual',
            });
            return { status: response.status, body: await response.text() };
          } finally {
            clearTimeout(timer);
          }
        },
      },
      claude: {
        // Traced native protocol: one bounded `security find-generic-password`
        // against the ACTUAL selected store/account. Never invoked while
        // recovery for the native Claude route is off
        // ([provider_recovery] claude_native, on by default since 2026-10-15).
        // Output stays in-process — never logged.
        command: {
          findGenericPassword: async ({ service, account }) => {
            const { execFile } = await import('node:child_process');
            return await new Promise((resolve) => {
              execFile(
                'security',
                ['find-generic-password', '-s', service, '-a', account, '-w'],
                { timeout: 10_000 },
                (error, stdout) => {
                  if (error !== null) resolve(null);
                  else resolve({ exitCode: 0, stdout: String(stdout) });
                },
              );
            });
          },
        } satisfies NativeCommandPort as NativeCommandPort,
        // OBSERVED context only (phase3 ruling: never assert a selected
        // platform): env overrides plus non-secret flags from the Claude
        // settings file. Presence booleans only — values never logged.
        context: (): NativeContextPort => ({
          overridesPresent:
            process.env['ANTHROPIC_API_KEY'] !== undefined ||
            process.env['ANTHROPIC_AUTH_TOKEN'] !== undefined ||
            process.env['ANTHROPIC_BASE_URL'] !== undefined ||
            process.env['CLAUDE_CODE_OAUTH_TOKEN'] !== undefined ||
            process.env['CLAUDE_CODE_USE_BEDROCK'] !== undefined ||
            process.env['CLAUDE_CODE_USE_VERTEX'] !== undefined ||
            process.env['CLAUDE_CODE_USE_FOUNDRY'] !== undefined ||
            process.env['CLAUDE_CONFIG_DIR'] !== undefined ||
            claudeSettingsOverridesPresent(),
        }),
        account: () => process.env['USER'] ?? '',
      },
      log: (level, msg, fields) => logger.log(level, msg, fields),
    }),
    notifications,
    wake: silasWakePort,
    slotReArm: slotReArmPort,
    silasHosted: () => config.silas.enabled,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.providerRecovery = providerRecoverySensor;
  const supervisorLive = new Supervisor({
    config: config.supervision,
    registry,
    ledger,
    notifications,
    // Code decides recovery: a known wall stops, any other failure restarts
    // on the ladder. The deterministic service answers at the fixed
    // thresholds every Jev-off install ran with.
    decisions: new DeterministicDecisionService(DECISION_THRESHOLDS),
    // #680 M2: a provider policy stop an earlier process left unproven is
    // discharged once OS evidence proves its producer gone (#464 ruling).
    policyProducerExitPass: () => registry.policyProducerExitPass(),
    // Game-dev jobs keep their recorded task profile across supervision
    // restarts (#799: the record is the authority, the briefing need not
    // name it); software jobs read nothing more, and a game job dispatched
    // before profiles were required stays on role config. A repository GC
    // created for a game plan counts before config lists it.
    taskProfileSpawnOptionsFor: (jobId) => {
      const job = ledger.getJob(jobId);
      if (job === null || !isGame(job.repo)) return {};
      const full = ledger.getJobWithBriefing(jobId);
      return taskProfileSpawnOptions(ledger, jobId, full?.briefing ?? null);
    },
    // A stall must name its cause: a watchdog thread captures what the main
    // thread is doing while its heartbeat is silent, and the supervisor adds
    // it to the stall record. Supervision off = no stall detection, so no
    // watchdog either. Disposed with the supervisor.
    // #705: the power the machine ran on (read once per recorded stall,
    // after it ended) and the launchd class the service runs in (read once
    // now, logged as `service process class`).
    ...(config.supervision.enabled
      ? {
          stallEvidence: startLoopStallWatchdog({ log: (level, msg, fields) => logger.log(level, msg, fields) }),
          stallContext: startStallContext({ log: (level, msg, fields) => logger.log(level, msg, fields) }),
        }
      : {}),
    rateLimitBackoff: pacing.backoff,
    workerGate: pacing.gate,
    providerWalls: {
      // Machine-vs-owner classification BEFORE any owner stop (phase3 r1
      // #2): the sink persists an eligible machine-owned wait FIRST and
      // answers true; false/throw keeps the conservative needs-owner stop.
      ownsProviderWall: async (input) => {
        const wait = await establishProviderWait(providerRecoverySensor, {
          agentId: input.agentId,
          role: input.role,
          slotId: input.slotId,
          jobId: input.jobId,
          sessionFile: input.sessionFile,
          failureClass: input.failureClass,
          provider: input.source?.provider ?? null,
          model: input.source?.model ?? null,
          errorMessage: input.source?.error ?? '',
          typed: input.source?.typed ?? null,
          incidentId: null,
          continuation: input.continuation,
        }).catch((error: unknown) => {
          logger.log('error', 'provider wait establishment failed (conservative owner stop kept)', {
            agent_id: input.agentId,
            error: String(error),
          });
          return null;
        });
        return wait !== null;
      },
      // Link the machine-owned action-required notice onto the persisted
      // wait: the incident resolves with the wait's own terminal lifecycle.
      linkProviderWaitIncident: ({ agentId, incidentId }) => {
        const wait = ledger.openProviderWaitForAgent(agentId);
        if (wait !== null) ledger.setProviderWaitIncident(wait.id, incidentId);
      },
      // The observation report for NON-machine-owned stops (incidentId
      // null): the sink re-classifies; ineligible/unknown classes are
      // machine attention (action-required) — Gru decides the direction.
      onProviderWall: (observation) => {
        void establishProviderWait(providerRecoverySensor, {
          agentId: observation.agentId,
          role: observation.role,
          slotId: observation.slotId,
          jobId: observation.jobId,
          sessionFile: observation.sessionFile,
          failureClass: observation.failureClass,
          provider: observation.source?.provider ?? null,
          model: observation.source?.model ?? null,
          errorMessage: observation.source?.error ?? '',
          typed: observation.source?.typed ?? null,
          incidentId: observation.incidentId,
          continuation: observation.continuation,
        }).catch((error: unknown) => {
          logger.log('error', 'provider wait establishment failed', {
            agent_id: observation.agentId,
            error: String(error),
          });
        });
      },
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  supervisor = supervisorLive;
  // Reclaim quiescence: supervisor truth only. An UNKNOWN openControl
  // (field absent) is explicitly non-reclaimable and observed once per
  // affected handle — never silently treated as closed.
  const openControlUnknownSeen = new Set<string>();
  registry.setReclaimProbe((agentId) => {
    const view = supervisorLive.viewFor(agentId);
    if (view === null) return false;
    if (view.openControl === undefined) {
      if (!openControlUnknownSeen.has(agentId)) {
        openControlUnknownSeen.add(agentId);
        ledger.appendCustomEvent({
          kind: 'resident.open-control-unknown', jobId: null,
          payload: { agentId, note: 'supervision view lacks openControl evidence; handle treated as non-reclaimable' },
        });
      }
      return false;
    }
    return view.state === 'watching' && view.slotId === null &&
      !view.openTurn && view.openControl === false && view.openToolCalls === 0;
  });
  // Durable, deduplicated reclaim-failure relay: one event per handle per
  // drain epoch (the budget guarantees the bound); capacity accounting is
  // untouched — a failed disposal keeps its permit.
  // Per-boot dedup only (memory set): the durable bound is the budget's
  // one-attempt-per-handle-per-epoch rule; nothing here promises an
  // across-restart guarantee. The relayed error is truncated and scrubbed
  // of credential-shaped content — diagnostics never carry secrets.
  const reclaimFailedSeen = new Set<string>();
  registry.residents.onReclaimFailure = (observation) => {
    const dedupeKey = `${observation.agentId}:${observation.generation}:${observation.attempt}`;
    if (reclaimFailedSeen.has(dedupeKey)) return;
    reclaimFailedSeen.add(dedupeKey);
    // Controlled reason codes only: no arbitrary exception text (which can
    // embed bearer/basic headers, URL credentials, or assignments) enters
    // the durable record.
    const reason = /token|secret|password|api[_-]?key|authorization|bearer|basic\s/iu.test(observation.error)
      ? 'disposal-rejected-credential-shaped'
      : 'disposal-rejected';
    ledger.appendCustomEvent({
      kind: 'resident.reclaim-failed', jobId: null,
      payload: { agentId: observation.agentId, generation: observation.generation, attempt: observation.attempt, reason },
    });
  };
  const gruSlot = supervisorLive.declareSlot({
    id: 'gru-main',
    role: 'gru',
    spawn: (spawnOptions) => registry.spawn('gru', spawnOptions ?? {}),
  });
  // Gru awareness (dispatch briefing 2026-09-22): ledger-derived escalations
  // + lane digest for the chat brain. Constructed before the chat server so
  // each prompt can pull a block; the wake sink binds once chat exists.
  const awareness = new GruAwareness({
    dir: chatDir,
    ledger,
    bus,
    // A wake about a plan heist's job names its plan and requirements.
    jobPlans: () => buildStatus.board(ledger.listPlansInPlanning()).jobs,
    mailbox: engine.mailbox,
    mailboxReconcileIntervalMs: config.chat.mailboxReconcileIntervalMs,
    // A READY verdict's line says what FOR YOU shows for the job (the
    // board's own gate), so Gru never reports a row the board lacks.
    readyRowFact: (jobId) => {
      const at = Date.now();
      return ownerReadyFact(ledger, jobId, at, (job, sha) => autoMergeHeadUntil(ledger, job, sha, at) !== null);
    },
    wakeMode: config.chat.notifyWake,
    wakeMinIntervalMs: config.chat.wakeMinIntervalMs,
    wakeMinSeverity: config.chat.wakeMinSeverity,
    wakeQuietHours: config.chat.wakeQuietHours,
    wakeDeferCovered: config.chat.wakeDeferCovered,
    morningDigestGapMs: config.chat.morningDigestGapMs,
    onFollowUpPosted: (notification) => surfaceInChat(notification),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const chat = createChatServer({
    config,
    frameLog,
    pointer: new GruSessionPointer(
      chatDir,
      (level, msg, fields) => logger.log(level, msg, fields),
      // Same rule the registry spawns by: a pointer recorded under another
      // runtime is not resumable (the transcript format belongs to its writer).
      () => registry.runtimeIdFor('gru'),
    ),
    // Chat message = user intent, wake = autonomous, and the slot's stop is
    // what chat names (#619); one helper so a test pins this wiring.
    ...supervisedGruSlotOptions(gruSlot),
    // New chat deliberately bypasses ensure(): it must mint without resume
    // even while the old supervised slot is healthy. Activation then advances
    // the slot generation so no stale restart can swap the old epoch back in.
    spawnFreshGru: () => registry.spawn('gru', {}),
    siblingUpgradePaths: [BOARD_WS_PATH],
    awareness,
    // FOR YOU "Ask Gru": a message about a row carries that row's facts,
    // read here from its id (the ledger's card, the board's ready list).
    resolveAbout: (ref) => resolveChatAbout(ref, {
      notification: (id) => ledger.getNotification(id),
      ownerPrs: () => engine.snapshot().ownerPrs,
      // "Ask Gru about this step" of one of his How it works drawings.
      explainer: (id) => ledger.getExplainer(id),
    }),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Bind the backlog wake only after the HTTP listener and the board/chat
  // routes are ready; Gru must be able to disposition the alert in-turn.
  state.awareness = awareness;
  gruSlot.onSwap((handle) => chat.adoptRestartedGru(handle));
  surfaceInChat = (notification) => surfaceNotificationInChat(chat, notifications, notification);
  // Install prerequisite (issue #444): github.com verdicts are published by
  // the installed Perkins App (`perkins-review[bot]`), never the personal
  // `gh` identity — and the poster is selected once, at startup. A missing
  // bundle is therefore a BOOT fact: say so now (error line + one
  // owner-required incident, resolved once the bundle resolves or reviews
  // are off) instead of letting a complete review round die on a
  // self-author 422. Posted after `surfaceInChat` is bound so the owner bell
  // (chat notice) actually rings, and guarded like every other boot notice:
  // a prerequisite must never keep the service from starting.
  try {
    reportVerdictPublicationIdentity({
      instanceDir: config.instanceDir,
      dataDir: config.dataDir,
      reviewEnabled: config.review.enabled,
      notifications,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
  } catch (error) {
    logger.error('verdict publication identity check failed — booting anyway', {
      error: String(error),
      instance_dir: config.instanceDir,
    });
  }
  // Game-dev mode (#744): with a repository in game mode, each task
  // profile's runtime CLI is looked up once here. A missing one is a
  // warning (an owner notice, and "not installed" beside its choice on
  // the waves), never a refusal to start.
  const runtimeCliFound = new Map<RuntimeId, boolean>();
  const runtimeInstalled = (runtime: RuntimeId): boolean => {
    let found = runtimeCliFound.get(runtime);
    if (found === undefined) {
      found = whichBinary(runtimeCliBinary(runtime), process.env['PATH'] ?? '') !== null;
      runtimeCliFound.set(runtime, found);
    }
    return found;
  };
  try {
    reportGameDevRuntimes({ config, installed: runtimeInstalled, notifications, log: (level, msg, fields) => logger.log(level, msg, fields) });
  } catch (error) {
    logger.error('game-dev runtime check failed — booting anyway', { error: String(error) });
  }
  state.supervisor = supervisorLive;
  // A Jev-off start always closed what an enabled Jev left open; Jev is
  // removed, so every start does.
  try {
    closeJevIncidents(notifications);
  } catch (error) {
    logger.error('Jev incident close failed; the rows stay open', { error: String(error) });
  }

  // Canceled-request closeout (#523): built once the worktree manager and the
  // directive progress service exist, after the board — the same late-binding
  // pattern as `briefingReviewBoardCounts`. Until it is set the board's
  // binning route answers `null` and today's status write runs.
  let closeout: CanceledRequestCloseout | undefined = undefined;
  // The automatic merge step exists once Silas does; until then Undo is
  // refused (#712).
  let autoMerger: AutoMerger | undefined = undefined;
  const board = createBoardServer({
    config,
    isGameRepo: (repo) => isGame(repo),
    engine,
    ledger,
    transcripts: new TranscriptService(store.sessionsDir, { ledger }),
    bus,
    notifications,
    binningCloseout: binningCloseoutRoute(() => closeout),
    undoAutoMerge: (id) => {
      if (autoMerger === undefined) throw new AutoMergeUndoRefusal('in_progress', 'GC is still starting; try Undo again in a moment');
      return autoMerger.undo(id);
    },
    onNotificationAck: (id) => supervisorLive.onNotificationAcked(id),
    onNotificationDisposition: bindSupervisorNotificationDisposition(supervisorLive),
    siblingUpgradePaths: ['/ws'],
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.ledgerDb = ledgerDb;
  state.ledger = ledger;
  state.board = board;
  logger.info('ledger ready', { db_path: ledgerDb.dbPath });

  // Worktree manager (SPEC ruling 18; its own review lane): the port the
  // dispatch flow rides on, plus the release/answer endpoints it owns.
  const worktreeManager = new WorktreeManager({
    ledger,
    root: config.worktrees.root,
    preserveRoot: config.worktrees.preserveRoot,
    setupTimeoutMs: config.worktrees.setupTimeoutMs,
    preBootstrapPatchRoot,
    onBaseFallback: ({ repoName, worktreeId, defaultBranch, sha, detail }) => {
      // Degraded lane creation (owner incident 2026-09-23): origin could
      // not be fetched, so the lane branched from the host clone's local
      // HEAD. The registry row carries base_source; this FYI makes the
      // staleness visible on the operator's surfaces instead of silent.
      notifications.post({
        kind: 'worktree-base-fallback',
        routing: 'fyi',
        severity: 'info',
        title: `Worktree base fell back to local HEAD: ${repoName}`,
        detail:
          `${defaultBranch === null ? 'origin default branch unresolvable' : `origin/${defaultBranch} fetch failed`} (${detail}) — ` +
          `lane ${worktreeId} branched from local HEAD ${sha}; its base may be stale until origin is reachable`,
      });
    },
    onSweepPaused: ({ worktree, pauseId, details }) => {
      // Destructive-op confirmation: what still runs in the lane is not
      // provably the lane's (#486: its own token-carrying processes were
      // already reaped), so stopping it is the owner's call — needs-owner,
      // never a machine wake. One row per pause, with a worktree-scoped id
      // so the completed sweep resolves its own card on positive evidence
      // (owner release 2026-10-11); the card names what runs and offers the
      // one action, carried out by the follower below. The legacy exact kind
      // stays registered for rows written before the change.
      postSweepPausedCard({ ledger, notifications, log: (level, msg, fields) => logger.log(level, msg, fields) }, { worktree, pauseId, details });
    },
    onSwept: ({ worktree }) => {
      // A completed sweep IS the evidence its pause cards asked for, and the
      // end of the lane's submodule-work and restore rows (#427). Only this
      // lane's cards, matched exactly (#486): an unanswered one is withdrawn
      // (what it asked about ended), an answered one closes saying the lane
      // was swept, and one Gru took over resolves.
      try {
        settleSweptLaneCards({ ledger, log: (level, msg, fields) => logger.log(level, msg, fields) }, worktree.id);
      } catch (error) {
        logger.log('error', 'a swept lane\'s sweep cards could not be settled; the next sweep of it, or the owner, closes them', { id: worktree.id, error: String(error) });
      }
      laneHooks.onSwept({ worktree });
    },
    // #486: a lane's token-carrying processes may be a busy session's own.
    laneQuiet: (laneId) => registry.laneQuiet(laneId),
    // A release that saved a lane's work tells the owner where it is
    // (#427): one FYI board row per release, never FOR YOU. A release refused
    // over submodule work or a sparse checkout, and a restore without what
    // setup made, tell Gru.
    onWorkSaved: laneHooks.onWorkSaved,
    onSubmoduleWorkRefused: laneHooks.onSubmoduleWorkRefused,
    onRestoreIncomplete: laneHooks.onRestoreIncomplete,
    onSparseCheckoutRefused: laneHooks.onSparseCheckoutRefused,
    // A lane removal that runs long tells Gru which repository waits (#707).
    onRemovalSlow: laneHooks.onRemovalSlow,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  laneManager = worktreeManager;
  // Moved repositories (#427 PR 2b): before any turn runs, a lane whose
  // repository moved (its folder, with workspace_root updated) is reconnected
  // to it, and one whose name now holds a different repository is proposed
  // for discard. This first slice repairs at most MOVED_LANES_PER_CHECK
  // lanes; the first maintenance reconcile, right after start, repairs the
  // rest in slices, and the hourly one checks again.
  const repoMoves = new RepoMoveReconciler({
    worktrees: worktreeManager,
    ledger,
    bus,
    notifications,
    workspaceRoot: config.workspaceRoot,
    managedRepos: config.managedRepos,
    liveRepos: live.names,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  try {
    repoMoves.check();
  } catch (error) {
    logger.log('error', 'the moved-repository check failed at start; the hourly reconcile retries it', { error: String(error) });
  }
  // #486: the owner's answer to a paused sweep's card is carried out here,
  // once moved lanes are reconnected, and never after the service stops; an
  // answer that waits is retried at the hourly reconcile (below).
  const sweepAnswers = new SweepDecisionFollower({
    ledger,
    bus,
    notifications,
    release: (input) => worktreeManager.release(input),
    stopSignal: serviceStop.signal,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  sweepAnswers.start();
  const worktreeServer = createWorktreeServer({
    config,
    manager: worktreeManager,
    ledger,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // The disk floor (#427 PR 3): below [worktrees] min_free_disk_gb free on
  // the disk lanes are created on (or data_dir's), a new job or
  // writer-child lane waits in this FIFO (its note says why) while the disk
  // service frees space.
  const diskFloor = diskFloorFor(config, { ledger, log: (level, msg, fields) => logger.log(level, msg, fields) });
  // Tracked child workers (issue #161): GC-owned nested workers. Kids
  // ride the SAME spawner, resident budget and pacing gate as any other
  // minion turn; GC owns admission, parentage, lifecycle and results.
  // Constructed BEFORE the dispatcher: a dispatched parent's scoped
  // capability is minted here and named in its briefing.
  const childWorkers = new ChildWorkerService({
    ledger,
    worktrees: worktreeManager,
    spawner: (role: Role, spawnOptions?: SpawnOptions, residentRelease?: () => void) =>
      residentRelease !== undefined
        ? registry.spawnWithResident(role, spawnOptions ?? {}, residentRelease)
        : registry.spawn(role, spawnOptions ?? {}),
    workerGate: pacing.gate,
    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
    stopSignal: serviceStop.signal,
    diskFloor,
    reserveResident: (signal) => registry.reserveResident(signal),
    // A child runs on its parent job's task profile, as the parent does.
    taskProfileFor: (jobId) => persistedTaskProfile(ledger, jobId),
    residentProbe: () => ({
      // The REAL budget eligibility (idle + its own reclaim predicate),
      // never a bare health-state guess.
      available: registry.residents.available,
      reclaimable: registry.residents.eligibleIdleCount(),
    }),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.childWorkers = childWorkers;
  // A child's supervision restart returns it to ITS lane with ITS bounded
  // tools — never the default role spawn (which would widen a read-only
  // child and move it out of its worktree).
  supervisorLive.setRestartPolicy((agentId, role) => childWorkers.restartPolicy(agentId, role));
  // Issue #161: every parent spawn is OFFERED its child-worker tools; the
  // registry decides on the runtime the spawn resolved to (a task profile
  // may move a minion either way): pi hosts them in this process, and a
  // claude-code minion spawns without them (its tool bridge is a same-uid
  // socket another worker could call).
  const parentToolsFor = (agentId: string): readonly NativeAgentTool[] =>
    childWorkers.parentTools(agentId);
  const dispatcher = new DispatchService({
    ledger,
    worktrees: worktreeManager,
    spawner: (role: Role, spawnOptions?: SpawnOptions) => registry.spawn(role, spawnOptions ?? {}),
    resolveTaskProfile: (profileName) => resolveTaskProfile(config, profileName, 'minion'),
    nameableTaskProfiles: () => nameableTaskProfiles(config),
    isGameRepo: (repoName) => isGame(repoName),
    workerGate: pacing.gate,
    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
    stopSignal: serviceStop.signal,
    diskFloor,
    bus,
    parentTools: parentToolsFor,
    reviewSource: gitReviewSourcePreflight,
    // Issue #635: a review lens's PR body is checked before its job row.
    reviewEvidence: prEvidenceReviewGate({ ledger, readPrBody: readGitHubPrBody, readStatusCount: readGitHubCommitStatusCount }),
    preBootstrapPatchRoot,
    ...(config.lessons.enabled ? { lessons: lessonReferences, lessonsCapture } : {}),
    // #678: a review request waiting for a worker slot reports the pool.
    residency: () => {
      const { capacity, occupied, queued } = registry.residencySnapshot();
      return { capacity, occupied, queued };
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // A Vector break-in's fix heist goes through the same dispatch path as POST /api/dispatch (#351).
  // In a game-dev repository it runs on the coding profile (#799).
  dispatchFixHeist = (input) => dispatcher.dispatch({
    jobId: input.jobId, repoPath: input.repoPath, title: input.title, briefing: input.briefing,
    fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE,
  });
  // So does an onboarding heist (#427).
  dispatchOnboardingHeist = (input) => dispatcher.dispatch({
    jobId: input.jobId, repoPath: input.repoPath, title: input.title, briefing: input.briefing,
    fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE,
  });
  // Issue #339: a prohibited read during a resume/re-brief invalidates blind
  // coverage — the same observation the dispatch settle seam runs. One wiring
  // for every resume/re-brief path (boot re-brief, silas re-brief, provider
  // recovery), so none can bypass it.
  const observeBlindTurn = (jobId: string, sessionFile: string | null): void =>
    dispatcher.observeBlindSession(jobId, sessionFile);
  // Issue #339: a supervisor restart-recovered turn is a resume too. The
  // supervisor is built before the dispatcher, so install the same observer
  // late — otherwise a restarted blind reviewer that reads prohibited
  // material keeps qualifying coverage.
  supervisorLive.setObserveBlindTurn(observeBlindTurn);
  // Nefario, the pre-dispatch briefing review (GH-505): a Gru-side, zero-
  // context review of the exact briefing before POST /api/dispatch. Lens jobs
  // ride the normal dispatch path; the cockpit block is late-bound below.
  // Constructed BEFORE the pipeline: admission runs the same gate, and a lazy
  // getter would throw in the TDZ during boot reconciliation or silently
  // fail open. Its `dispatcher` dependency is live here.
  const briefingReview = new BriefingReviewService({
    config: config.briefingReview,
    ledger,
    notifications,
    // A Nefario lens in a game-dev repository runs on the reviewer profile (#799).
    dispatch: (input) => dispatcher.dispatch({ ...input, fallbackProfile: REVIEWER_PROFILE }),
    apiBase: () => config.server.port === 0 ? null : `http://${dialHost(config.server.host)}:${String(config.server.port)}`,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  briefingReviewBoardCounts = () => briefingReview.boardCounts();
  // The durable queue's mechanical consumer: one shared-budget-aware
  // reconsider pass over the ledger-backed pipeline, triggered by enqueue,
  // bus transitions and runtime capacity events. No timer, no second
  // scheduler; the shared resident budget remains the capacity authority.
  pipeline = new PipelineService({
    ledger,
    dispatch: dispatcher,
    briefingReview,
    capacity: () => {
      const snapshot = registry.residencySnapshot();
      return {
        capacity: snapshot.capacity,
        occupied: snapshot.occupied,
        queued: snapshot.queued,
        available: snapshot.capacity - snapshot.occupied,
      };
    },
    // Demand registration with the SAME shared budget every admission
    // uses: while eligible work is capacity-blocked, one queued acquire
    // stays open so the budget's demand-driven idle-minion reclaim can
    // serve approved pipeline work (released the instant it grants).
    budget: { acquire: (signal) => registry.residents.acquire(1, signal) },
    bus,
    notifications,
    // #799: the enqueue door refuses what dispatch would refuse at admission.
    taskProfiles: {
      isGameRepo: (repo) => isGame(repo),
      resolve: (profileName) => resolveTaskProfile(config, profileName, 'minion'),
      nameable: () => nameableTaskProfiles(config),
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  pipelineView = () => pipeline?.view() ?? null;
  state.pipeline = pipeline ?? undefined;
  // A PROVEN resident-permit release (after the disposed envelope) is the
  // signal a capacity-blocked queue may re-register demand / admit — the
  // pre-release envelope cannot prove it (Perkins r3 blocker 4).
  registry.onResidentReleased(() => pipeline?.schedule());
  const pipelineRecovery = pipeline.reconcileAtBoot();
  if (pipelineRecovery.examined > 0) {
    logger.info('pipeline admission reconciliation', {
      examined: pipelineRecovery.examined,
      adopted: pipelineRecovery.adopted,
      requeued: pipelineRecovery.requeued,
    });
  }
  // Issue #560 (#503 P2): an initial dispatch interrupted between its
  // recorded handoff and its first minion leaves the job `working` forever —
  // the in-process handler never runs and the pipeline's own interrupted-
  // startup check needs an `admitting` entry a plain POST /api/dispatch never
  // has. Runs here, right after the pipeline's claim recovery, so installs
  // with Silas disabled are covered too. Issue #583 runs the lane-less half
  // of the same window right after it (see the second call). Boot order
  // caveat: both run BEFORE `runBootDirectiveRecovery` and
  // `bootProviderRecovery`; the reconcilers' ownership guards (live
  // admission, continuation lane owner, open provider waits, verification)
  // are what keep them from pre-empting them. Each pass records a
  // per-candidate read failure in its own `failed` channel, but the boot
  // calls themselves are guarded: a ledger error here must never abort the
  // service before any of its recovery paths run.
  try {
    const interruptedDispatches = reconcileInterruptedDispatches({
      ledger,
      notifications,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    if (interruptedDispatches.examined > 0) {
      logger.info('interrupted dispatch reconciliation', {
        examined: interruptedDispatches.examined,
        truncated: interruptedDispatches.truncated,
        blocked: interruptedDispatches.blocked,
        skipped: interruptedDispatches.skipped,
        failed: interruptedDispatches.failed,
      });
    }
    // Issue #583: the same window one step earlier — the dispatch died before
    // its lane row, initial or continuation. BOOT-ONLY: this runs before the
    // HTTP listener exists and assumes one service process per `data_dir`;
    // a live pass cannot tell this shape from a dispatch in flight.
    const interruptedLaneLessDispatches = reconcileInterruptedLaneLessDispatches({
      ledger,
      notifications,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    if (interruptedLaneLessDispatches.examined > 0) {
      logger.info('interrupted lane-less dispatch reconciliation', {
        examined: interruptedLaneLessDispatches.examined,
        truncated: interruptedLaneLessDispatches.truncated,
        blocked: interruptedLaneLessDispatches.blocked,
        skipped: interruptedLaneLessDispatches.skipped,
        failed: interruptedLaneLessDispatches.failed,
      });
    }
  } catch (error) {
    logger.log('error', 'interrupted dispatch reconciliation failed at boot — continuing', {
      error: String(error).slice(0, 300),
    });
  }
  const wave = createServiceReviewWave({ registry, options: {
    ledger,
    worktrees: worktreeManager,
    spawner: (role: Role, spawnOptions?: SpawnOptions) => registry.spawn(role, spawnOptions ?? {}),
    reviewGate: pacing.gate,
    workerGate: pacing.gate,
    rateLimitBackoff: pacing.backoff,
    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
    poster: createStartupVerdictPoster(config),
    // A conclusive review whose lane opened a PR but never registered it
    // finds that PR at publication instead of aborting `no_pr_link`.
    ...publicationPrLookup({ gh: new GhCliApi(), resolveRemote: (repoPath) => repoRemote(repoPath), dispatch: dispatcher }),
    reserveReviewRound: (signal) => registry.reserveReviewRound(signal),
    reconcileReviewAgent: async (agentId, marker) => registry.reviewOwnerCeased(agentId, marker),
    proveReviewHostExit: (proofInput) => registry.proveReviewHostExit(proofInput),
    maxConcurrentChildren: config.review.maxConcurrentChildren,
    bus,
    reviewArtifactRoot: join(config.dataDir, 'reviews'),
    evidenceUploadsDir: join(config.dataDir, 'uploads'),
    reviewPreflight: (input) => reviewPreflightCheck(config, registry, input.repoPath, input.repo, isGame),
    repoModeFor: (repo) => (isGame(repo) ? 'game' : 'software'),
    fallbackGate: {
      resolveReviewResources: workflowAuthority.resolveReviewResources,
      fixDirectiveSink: (directiveInput) => routeFixDirectiveToMinion({
        workerGate: pacing.gate,
        retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
        observeBlindTurn,
        registry,
        ledger,
        worktrees: worktreeManager,
        jobId: directiveInput.jobId,
        directive: directiveInput.directive,
        // A fresh fallback minion is briefed with the effective contract
        // (original + accepted amendments), never the original alone.
        contract: ledger.effectiveContract(directiveInput.jobId)?.text ?? null,
        signal: directiveInput.signal,
        owner: 'bmad-review-gate',
        parentTools: parentToolsFor,
      }),
    },
    // Wave escalations carry bounded per-call identity context; the
    // notifier binds the row through the existing agentId field only when
    // that identity is consistent (see src/dispatch/escalation-identity.ts).
    escalate: createReviewEscalationNotifier(ledger, notifications),
    // A transient admission refusal retries on its own (1 min, then 5 min):
    // each scheduled or skipped retry is an FYI; only the last refusal
    // escalates action-required through `escalate`. A routine review
    // supersession (owner rule 3) reports here too — never an Ack.
    inform: (title, detail) => {
      notifications.post({ kind: 'review-fyi', routing: 'fyi', severity: 'info', title, detail });
    },
    // Supersession proof (owner rule 3): a review session is stopped only
    // when the runtime no longer holds a live handle for it.
    liveReviewSessions: (agentIds) => liveReviewSessionIds(registry, agentIds),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  } });
  state.wave = wave;
  // Issue #455: parking is an explicit owner hold, so the service physically
  // stops the job's live producers instead of relying on the model to reread
  // the amended contract. The stop's own verdict is durable and separate
  // from the hold: a producer whose cessation cannot be proven stays
  // `unproven` rather than being reported stopped.
  const jobStopIncident = (jobId: string): string => `job-stop-unproven:${jobId}`;
  const openJobStopIncident = (jobId: string, title: string, detail: string): void => {
    const { record, created } = notifications.openIncident({
      kind: jobStopIncident(jobId),
      routing: 'needs-owner',
      severity: 'error',
      title,
      detail,
      dedupe: 'active',
    });
    // A boot re-proof or a re-park reuses the one open owner row; a changed
    // residue refreshes it instead of ringing the bell again.
    if (!created) notifications.updateDetail(record.id, detail, title);
  };
  const jobExecutionStop = new JobExecutionStop({
    ledger,
    handles: { list: () => registry.listHandles() },
    children: childWorkers,
    reviews: wave,
    notifyUnproven: (outcome) => {
      const notice = jobStopUnprovenNotice(outcome);
      openJobStopIncident(outcome.jobId, notice.title, notice.detail);
    },
    notifyResolved: (jobId) => {
      notifications.resolveExactKind(jobStopIncident(jobId), 'job-service-stop');
    },
    // Issue #559: the stop pass cancels the job's scheduled verification
    // through the verification service. `state.verify` is read lazily and is
    // safe to: the service is assigned far below, before this stop pass can
    // ever run (the boot re-proof waits for the review/child recovery seams,
    // and the bus-driven passes follow `service.start()`), so a pass always
    // sees the real server. A thunk keeps the construction order honest, and
    // carries the scheduler's OWN reason for an unproven verdict through to
    // the residue — a live group, a bound-out settle, a holder this process
    // cannot signal — instead of replacing it with a guess.
    cancelVerification: async (input) => {
      if (state.verify === undefined) return { state: 'unproven', detail: 'no verification service is wired' };
      const outcome = await state.verify.cancelJob(input.jobId, { by: input.by, reason: input.reason });
      return { state: outcome.state, detail: outcome.detail };
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.jobExecutionStop = jobExecutionStop;
  watchParkedJobs({
    bus,
    stop: jobExecutionStop,
    notifyFailed: (jobId, error) => {
      const notice = jobStopFailedNotice(jobId, error);
      openJobStopIncident(jobId, notice.title, notice.detail);
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Notification-driven re-arms share Perkins' current-candidate writer
  // fence, including in-flight setup operations that have no round row yet.
  supervisorLive.setActiveReviewProbe((jobId) => wave.activeReview(jobId) !== null);
  await wave.recoverInterruptedRounds();
  wave.resumeQueuedHandoffs();
  // Automatic admission retries live in memory (owner decision 2026-10-08):
  // one pending when the service stopped escalates now instead of resuming.
  wave.escalateInterruptedAdmissionRetries();
  // Historical re-brief markers never authorize replay. Observe a bounded
  // page for genuine spent/terminal evidence or concrete Gru judgment;
  // DirectiveProgressService ticks fairly visit the remaining generations.
  const rebriefRecovery = await reconcilePendingRebriefs({
    registry,
    ledger,
    worktrees: worktreeManager,
    notifications,
    workerGate: pacing.gate,
    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
    parentTools: parentToolsFor,
    stopSignal: serviceStop.signal,
    observeBlindTurn,
    log: (level, msg, fields) => logger.log(level, msg, fields),
    stopping: () => shuttingDown,
  });
  if (rebriefRecovery.examined > 0 || rebriefRecovery.failed > 0) {
    logger.info('re-brief reconciliation', {
      examined: rebriefRecovery.examined,
      completed: rebriefRecovery.completed,
      redispatched: rebriefRecovery.redispatched,
      retired: rebriefRecovery.retired,
      failed: rebriefRecovery.failed,
    });
  }
  // Child-worker restart safety (issue #161): a child that never bound a
  // session re-runs under the same identity; one that had a live session
  // is terminally failed with the honest reason (its transcript stays
  // readable) — never a fabricated `done`.
  const childRecovery = childWorkers.reconcileOnBoot();
  if (childRecovery.resumed > 0 || childRecovery.failed > 0) {
    logger.info('child worker reconciliation', childRecovery);
  }
  // Preserve event-only recovery for pre-native protocol rows at boot.
  // Current requests are reconciled below only through their exact native
  // checkpoint and producer-cessation evidence.
  const legacyDirectiveRecovery = reconcilePendingLegacyDirectives({ ledger, notifications,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  if (legacyDirectiveRecovery.examined > 0) {
    logger.info('legacy directive reconciliation', {
      examined: legacyDirectiveRecovery.examined,
      completed: legacyDirectiveRecovery.completed,
      escalated: legacyDirectiveRecovery.escalated,
    });
  }
  // A named recovery successor that ended unadmitted before #470 stranded
  // its predecessor's debt on a consumed generation; reopen it for Gru.
  const strandedRecovery = ledger.reopenStrandedRecoveryDebts();
  if (strandedRecovery.reopened > 0) logger.info('stranded directive recovery debt reopened', { reopened: strandedRecovery.reopened });
  for (const failure of strandedRecovery.failures) {
    logger.log('error', 'stranded directive recovery debt could not be reopened', { job: failure.jobId, request: failure.predecessorId,
      successor: failure.successorId, error: failure.error });
  }
  const directiveProgress = new DirectiveProgressService({ ledger, registry, worktrees: worktreeManager, notifications, observeBlindTurn,
    clearLaneForWriter: (input) => wave.clearLaneForWriter(input),
    pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren), signal: serviceStop.signal,
    workerGate: pacing.gate, retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId), parentTools: parentToolsFor,
    ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
  });
  state.directiveProgress = directiveProgress;
  const canceledRequestCloseout = new CanceledRequestCloseout({ ledger, worktrees: worktreeManager,
    pendingProducerBlockers: (jobId) => supervisorLive.pendingProducerBlockers(jobId), workerGate: pacing.gate,
    log: (level, msg, fields) => logger.log(level, msg, fields) });
  closeout = canceledRequestCloseout;
  const closeoutBoot = runBootDirectiveRecovery({ directiveProgress, closeout: canceledRequestCloseout });
  if (closeoutBoot.examined > 0) {
    logger.info('canceled-request closeout recovery', { examined: closeoutBoot.examined, completed: closeoutBoot.completed,
      stopped: closeoutBoot.stopped, superseded: closeoutBoot.superseded, untouched: closeoutBoot.untouched, failures: closeoutBoot.failures.length });
  }
  // Explicit phase-handoff restart safety (pr136-chief-handoff): closes
  // crash windows after the correlated delivery commit and before/after
  // the obligation write and the notification publication. Runs AFTER the
  // directive/rebrief reconcilers so recovered admissions are visible;
  // bounded, idempotent, no re-dispatch, no new daemon.
  const phaseRecovery = reconcilePhaseHandoffs({
    ledger,
    notifications,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  if (phaseRecovery.examined > 0) {
    logger.info('phase handoff reconciliation', {
      examined: phaseRecovery.examined,
      completed: phaseRecovery.completed,
      published: phaseRecovery.published,
      closed: phaseRecovery.closed,
    });
  }
  // Unmarked blocked-phase hand-backs (the legacy event-sequence identity):
  // the boot backstop for the two windows the live observer cannot cover —
  // a delivery that committed before the observer ran, and an obligation
  // that committed before its card posted. One stable-kind machine card is
  // the recovery; nothing re-dispatches, nothing rings the owner.
  const unmarkedRecovery = reconcileUnmarkedHandbacks({
    ledger,
    notifications,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  if (unmarkedRecovery.deliveries > 0 || unmarkedRecovery.published > 0) {
    logger.info('unmarked follow-through reconciliation', {
      deliveries: unmarkedRecovery.deliveries,
      recovered: unmarkedRecovery.recovered,
      published: unmarkedRecovery.published,
    });
  }
  // Conservative migration of pre-existing blocked lanes: triage owed to
  // Gru for lanes with NO obligation history; lanes the live system
  // already tracks (active or settled) are left exactly as they are.
  const adoption = adoptBlockedLanes({
    ledger,
    notifications,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  if (adoption.adopted > 0) {
    logger.info('blocked-lane triage adoption', { scanned: adoption.scanned, adopted: adoption.adopted });
  }
  const bobSlot = supervisorLive.declareSlot({
    id: 'bob-consolidator',
    role: 'bob',
    spawn: (spawnOptions) => registry.spawn('bob', spawnOptions ?? {}),
  });
  // One memory agent, two triggers: the dream pass and Bob's knock can both
  // be due at boot, so their concurrent ensures are coalesced onto one spawn
  // instead of creating two bob sessions before either adopts.
  const memorySlot = singleFlightSlot(bobSlot);
  const bob = new BobScheduler({
    intervalMs: config.dispatch.bobIntervalMs,
    slot: memorySlot,
    // Due-based cadence (issue #451): the schedule persists in the data
    // home, so a restart no longer resets a week-long interval.
    state: bobStateFile(join(config.dataDir, BOB_STATE_FILE)),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // The dream pass shares Bob's supervised slot (one memory agent, two
  // triggers): the scheduled consolidation knock and the structured dream.
  const dream = new DreamScheduler({
    intervalMs: config.lessons.dreamIntervalMs,
    dreamOnBoot: config.lessons.dreamOnBoot,
    // Due-based cadence (issue #221): the schedule persists in the dream
    // state, so a service restart no longer resets it.
    lastDreamAt: () => loadDreamState(join(bible.dir, DREAM_STATE_FILE)).lastDreamAt,
    run: () =>
      new DreamEngine({
        journal,
        bible,
        distiller: new AgentLessonsDistiller({
          slot: memorySlot,
          bibleDir: bible.dir,
          log: (level, msg, fields) => logger.log(level, msg, fields),
        }),
        proposals: lessonProposals,
        log: (level, msg, fields) => logger.log(level, msg, fields),
      }).run(),
    // A failing dream is an incident, not just a log line (owner incident
    // 2026-10-07): one open incident per failure streak, carrying the exact
    // repair command for this instance; the next completed pass resolves it.
    ...dreamFailureIncidents(
      notifications,
      repairCommand({
        nodePath: process.execPath,
        toolPath: join(repoRoot, 'tools', 'repair-bible-provenance.mjs'),
        instanceDir: config.instanceDir,
        dataDir: config.dataDir,
      }),
    ),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.dream = dream;
  // Silas ops hosting (E8 follow-through; owner ruling 2026-09-21): the
  // supervised slot follows the gru-main / bob-consolidator pattern exactly
  // — model and thinking resolve from config ([models.roles] silas /
  // [thinking.roles] silas) at spawn, never hardcoded here.
  const silasSlot = config.silas.enabled
    ? supervisorLive.declareSlot({
        id: 'silas-ops',
        role: 'silas',
        spawn: (spawnOptions) => registry.spawn('silas', spawnOptions ?? {}),
      })
    : null;
  const resolveIntakeRepos = live.intake;
  const intake = new IntakeService({
    dataDir: config.dataDir,
    workspaceRoot: config.workspaceRoot,
    managedRepos: resolveIntakeRepos,
    uploadsDir,
    isGameRepo: (repoPath) => isGame(basename(repoPath)),
    // A plan's agreed version, captured for its build's hand-off (#693 phase 3).
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
  });
  const intakeApproval = new IntakeApprovalService({ intake, ledger, pipeline });
  // A plan without a repository gets one in its approval (#693 phase 3):
  // private, on the host GC's repositories use, added to managed_repos the
  // way the boot's own defaults step writes config.toml.
  const newRepo = createNewRepoService({
    workspaceRoot: config.workspaceRoot,
    managedRepos: live.names,
    gh: defaultGhRunner(),
    glab: defaultGhRunner('glab'),
    git: defaultGitRunner(),
    configProblem: (name) => managedRepoAddProblem(configPathFor(config.instanceDir), name),
    addToConfig: (name) => addManagedRepo(configPathFor(config.instanceDir), name, {
      guard: (next) => assertWorktreeListenPort({ checkoutRoot: defaultPackageRoot(), port: next.server.port, env: process.env }),
    }),
    manage: live.add,
  });
  // The owner's approval of a plan's build hands its heists to intake and
  // the pipeline (#693 phase 3), never while a planner turn runs, in one
  // transaction: an interruption leaves nothing to finish.
  let plannerBusy: () => string | null = () => null;
  const buildHandoff = createBuildHandoff({
    ledger,
    intake,
    approval: intakeApproval,
    pipeline,
    repoPath: live.repoPath,
    busy: () => plannerBusy(),
    notify: (row) => { notifications.post({ id: row.id, kind: 'plan-build-approved', routing: 'fyi', severity: 'info', title: row.title }); },
    log: (level, msg, fields) => logger.log(level, msg, fields),
    newRepo,
    gameDev: {
      isGameRepo: (repo) => isGame(repo),
      listedInConfig: (repo) => isGameRepo(config, repo),
      profileChoices: heistProfileChoices(config, runtimeInstalled),
    },
    // GC merges by itself only where the repository's own line says
    // "reviewed" and it has not stopped there (#712): as its board row says.
    mergedBy: (name) => {
      if (autoMerger === undefined) return 'owner';
      const row = repoOverview.view()?.rows.find((candidate) => candidate.key === name) ?? { key: name, host: null, fullName: null };
      return autoMerger.repositoryLabel(row)?.state === 'reviewed' ? 'gc' : 'owner';
    },
  });
  // GC's cleanup gets the first go at a finished job's lane: every Silas
  // digest offers only what it left (see {@link silasReleaseBound}).
  const silasRelease = silasReleaseBound(config.worktrees);
  const silasApiDigest = () =>
    computeSilasDigest({
      ledger,
      worktrees: worktreeManager,
      blockersForRound: consolidatedBlockersFor(ledger),
      config: config.silas,
      ...silasRelease,
      trigger: 'api',
      supervisionFor: supervisionLookup(() => supervisor),
    });
  const propertyCampaigns = createPropertyCampaignService({ ledger, registry, worktrees: worktreeManager, wave, notifications, observeBlindTurn, artifactsRoot: join(config.dataDir, 'property-campaigns'), pendingProducerBlockers: (jobId) => supervisorLive.pendingProducerBlockers(jobId), workerGate: pacing.gate, retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId), parentTools: parentToolsFor, ...(config.lessons.enabled ? { lessons: lessonReferences } : {}) });
  state.propertyCampaigns = propertyCampaigns;
  // A failed onboarding proof goes to the minion the way an approved
  // property repair does (#427 PR 1b): one durable directive request, run
  // through the native-admission path. A review owning the lane, or a live
  // writer request, refuses it before any row; the next reconcile retries.
  directOnboardingProof = async (input) => {
    wave.assertWriterAdmissible(input.jobId);
    ledger.beginDirectiveIntent({ jobId: input.jobId, directive: input.directive, holder: 'onboarding-proof', requestId: input.requestId });
    await executeAcceptedDirective({
      ledger, registry, worktrees: worktreeManager, notifications, signal: input.signal, observeBlindTurn,
      pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren), workerGate: pacing.gate,
      retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId), parentTools: parentToolsFor,
      ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
    }, input.requestId);
  };
  // Owner approvals (#523): hosted where the abandon route is hosted (Silas
  // ops), because both read the same worktrees and producer evidence. Gru
  // proposes, the owner's Approve on the card carries out the abandonment.
  const ownerApprovals: OwnerApprovalService | undefined = config.silas.enabled && silasSlot !== null
    ? createOwnerApprovalService({
        ledger,
        notifications,
        bus,
        worktrees: worktreeManager,
        workerGate: pacing.gate,
        pendingProducerBlockers: (jobId) => supervisorLive.pendingProducerBlockers(jobId),
        log: (level, msg, fields) => logger.log(level, msg, fields),
      })
    : undefined;
  // Not hosted (Silas ops off): an approval card an earlier boot left open
  // would take the owner's Approve and nothing would carry it out. End what
  // is open now, before any route can record a decision on it.
  if (ownerApprovals === undefined) withdrawUnhostedOwnerApprovals({ ledger, log: (level, msg, fields) => logger.log(level, msg, fields) });
  // #704: a lane waits for its reviews and CI with one call that the event
  // bus settles; the service's stop answers every open wait.
  const reviewWaits = hostReviewWaits({
    bus,
    ledger,
    readReview: (jobId) => dispatcher.reviewRequest(jobId),
    providerRecovery: providerRecoverySensor,
    silas: config.silas,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.reviewWaits = reviewWaits;
  const dispatchServer = createDispatchServer({
    config,
    intake,
    briefingReview,
    intakeApproval,
    // Intake slicing (#429): a planning-only minion through the normal dispatch path.
    intakeSlicing: new IntakeSlicingService({
      intake,
      ledger,
      notifications,
      // A planning-only minion: in a game-dev repository it runs on the
      // coding profile, as the heists it slices default to (#799).
      dispatch: (input) => dispatcher.dispatch({ ...input, fallbackProfile: DEFAULT_BUILD_HEIST_PROFILE }),
      apiBase: () => config.server.port === 0 ? null : `http://${dialHost(config.server.host)}:${String(config.server.port)}`,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    }),
    propertyCampaigns,
    dispatch: dispatcher,
    wave,
    ledger,
    jobTokens,
    reviewWaits,
    childWorkers,
    workerGate: pacing.gate,
    pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren),
    closeout: canceledRequestCloseout,
    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
    observeBlindTurn,
    ...(ownerApprovals !== undefined ? { ownerApprovals } : {}),
    ...(pipeline !== null ? { pipeline } : {}),
    ...(config.silas.enabled && silasSlot !== null
      ? {
          silasOps: {
            registry,
            worktrees: worktreeManager,
            notifications,
            slotReArm: slotReArmPort,
            providerRecovery: {
              claim: (waitId: string, by: string) =>
                claimProviderRecoveryContinuation(
                  {
                    registry,
                    ledger,
                    worktrees: worktreeManager,
                    slotReArm: slotReArmPort,
                    retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
                    observeBlindTurn,
                    // A slim lane is restored before the continuation (#427);
                    // the service's stop ends its setup and the continuation.
                    ensureReady: laneHooks.beforeContinuation,
                    log: (level, msg, fields) => logger.log(level, msg, fields),
                  },
                  waitId,
                  by,
                ),
            },
            // Read-only digest endpoint (issue #217): the wake prompt's
            // delta pointer resolves here, computed with the SAME seams the
            // driver uses (worktrees, blockers port, supervision stop
            // truth) so the API can never disagree with what wakes Silas.
            digest: silasApiDigest,
          },
        }
      : {}),
    ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // The verification surface (contention fix, 2026-09-22): lanes request
  // their project's verify command through POST /api/verify; the scheduler
  // owns the machine's ONE global test budget (FIFO, stale holders,
  // worker cap) and records every run as review-consumable evidence.
  const verifyServer = createVerificationServer({
    config,
    isGameRepo: (repo) => isGame(repo),
    ledger,
    worktrees: worktreeManager,
    jobTokens,
    // A slim lane gets its setup back before its verification runs (#427);
    // the run's cancellation ends its setup.
    ensureReady: laneHooks.beforeVerification,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  verificationView = () => verifyServer.view();
  // GC's camera (PR media, docs/PR-MEDIA.md): films each live job's shot list
  // at its lane's exact committed head, in a throwaway checkout of that head
  // (never in the lane), under the verification budget, and journals whether
  // each head owes media. A delivery asks for a tick at once, so the
  // delivered head is filmed without waiting for the next one.
  const camera = new CameraDirector({
    ledger,
    dataDir: config.dataDir,
    config: () => config.prMedia,
    budget: () => verifyServer.budget(),
    driver: new AgentBrowserDriver(),
    setupTimeoutMs: config.worktrees.setupTimeoutMs,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Report-lane slimming (#427): a delivered, idle report job's lane loses
  // its manifest's reclaim folders; the lane's setup brings them back.
  const laneSlimmer = new ReportLaneSlimmer({
    ledger,
    bus,
    worktrees: worktreeManager,
    workerTurns: (jobId) => pacing.gate.workerTurnsFor(jobId),
    verificationBusy: (jobId) => verifyServer.jobHasRun(jobId),
    // Each reconcile also closes the lane rows whose lane is gone.
    onReconcile: laneHooks.settleLaneRows,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Expiry (#427 PR 2b): review folders of jobs ended 14 days ago go;
  // saved work of jobs ended 30 days ago is proposed to the owner. Its
  // hourly reconcile runs the moved-repository check too.
  const expiry = new ExpiryService({
    ledger,
    bus,
    notifications,
    reviewsRoot: join(config.dataDir, 'reviews'),
    preserveRoot: config.worktrees.preserveRoot,
    // A job's review folders stay while a Perkins review owns it (#427 PR 3).
    reviewActive: (jobId) => wave.activeReview(jobId) !== null,
    onReconcile: async () => {
      // A moved-repository check that fails never holds back the answers.
      try {
        await repoMoves.reconcile();
      } finally {
        await sweepAnswers.follow();
      }
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // The disk view, budget and floor (#427 PR 3): GC's usage by category;
  // over the budget (or under the floor) GC frees space losslessly, or, with
  // reclaim_mode = "proposed", asks the owner in FOR YOU. With no pressure,
  // "automatic" still releases the lanes of finished jobs (housekeeping).
  const disk = diskServiceFor(config, {
    ledger,
    bus,
    notifications,
    worktrees: worktreeManager,
    expiry,
    floor: diskFloor,
    workerTurns: (jobId) => pacing.gate.workerTurnsFor(jobId),
    verificationBusy: (jobId) => verifyServer.jobHasRun(jobId),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  diskBoardView = () => disk.boardView();
  const diskServer = createDiskServer({ token: config.auth.token, service: disk, log: (level, msg, fields) => logger.log(level, msg, fields) });
  onboardingBudget = () => verifyServer.budget();
  state.verify = verifyServer;
  state.camera = camera;
  // Started (its boot cleanup first) before any delivery can ask for a tick.
  camera.start();
  bus.subscribe((event) => {
    if (event.kind === 'job.delivered') camera.requestTick();
  });
  // The ONE attach flow's HTTP surface (SPEC ruling 19, this lane): the
  // same seam chat and dispatch both ride — workspace browse (on-disk
  // picks send paths, never bytes) + uploads materialization
  // (clipboard/phone bytes → <data_dir>/uploads/ → that path).
  const attachmentsServer = createAttachmentsServer({
    config,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // Plan room (#693, docs/PLAN-ROOM.md): plans, the Blueprint and the
  // question deck, for the Plan room page and the planner. The planner is
  // her own supervised session, apart from Gru's chat; her turns only start
  // from an owner's message, so the address below is known by then.
  const plannerSlot = supervisorLive.declareSlot({
    id: 'margo-planner',
    role: 'margo',
    spawn: (spawnOptions) => registry.spawn('margo', spawnOptions ?? {}),
  });
  let gamePlanTemplate: string | undefined;
  const planner = createPlanner({
    ledger,
    bus,
    slot: plannerSlot,
    gameTemplate: (plan) => {
      if (plan.game !== true && !isGame(plan.repo)) return null;
      if (gamePlanTemplate === undefined) {
        const bundle = loadBundledWorkflowRuntime();
        const bytes = bundle.files.get(REQUIRED_GAME_PLAN_WORKFLOW_FILE);
        if (bytes === undefined) throw new Error(`GC workflow package lacks ${REQUIRED_GAME_PLAN_WORKFLOW_FILE}; rebuild or reinstall GC`);
        gamePlanTemplate = bytes.toString('utf-8');
      }
      return gamePlanTemplate;
    },
    ops: () => {
      if (state.handle === undefined) throw new Error('the service is not listening yet');
      return { baseUrl: `http://${dialHost(state.handle.host)}:${state.handle.port}`, configPath: configPathFor(config.instanceDir) };
    },
    buildLimits: (planId) => buildHandoff.limits(planId),
    pendingTurnPlans: () => ledger.plansWithPendingPlannerTurns(),
    dataDir: config.dataDir,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  plannerBusy = () => planner.busy();

  // Margo reads each heist's conflict report in a session of her own with
  // no tools at all, one report at a time (#693 phase 6, docs/PLAN-ROOM.md).
  const conflictReader = createConflictReader({
    ledger,
    bus,
    session: () => registry.spawn('margo', { roleTools: [] }),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });

  // Challenge (#693 phase 4): readers on Margo's runtime and model, each an
  // isolated read-only session as Perkins's specialists and Vector are,
  // on review turns from the pacing gate. Only the owner starts one; a
  // restart closes any left open. Margo's own session is exempt from the
  // cap on sessions; her readers are not: each waits for a place, as
  // Vector and Perkins's specialists do, and never holds a place while it
  // waits for its turn, or a turn while it waits for a place.
  const closedFilms = ledger.closeUnfinishedPlanFilms();
  if (closedFilms > 0) logger.log('info', 'film runs closed after a restart', { films: closedFilms });
  const closedReaders = ledger.closeUnfinishedPlanHelpers();
  if (closedReaders > 0) logger.log('info', 'challenge readers closed after a restart', { readers: closedReaders });
  const closedResearch = ledger.closeUnfinishedPlanResearch();
  if (closedResearch > 0) logger.log('info', 'research runs closed after a restart', { runs: closedResearch });
  const planHelpers = createPlanHelpers({
    ledger,
    workspaceRoot: config.workspaceRoot,
    emptyDir: join(config.dataDir, 'plans', 'challenge-empty'),
    reservePlace: (signal) => registry.reserveResident(signal),
    tryPlace: () => registry.tryReserveResident(),
    searchAvailable: registry.runtimeIdFor('margo') === 'claude-code',
    fetchOptions: { ownPorts: () => (state.handle === undefined ? [] : [state.handle.port]) },
    spawnReader: async ({ kind, policy, cwd, signal, place }) => {
      const handle = await registry.spawnWithResident('margo', { cwd, signal, isolatedReview: policy }, place);
      ledger.registerAgent({ id: handle.id, role: 'margo', label: kind, sessionFile: handle.sessionFile, parentage: 'top-level' });
      return handle;
    },
    disposeReader: (handle) => registry.disposeHandle(handle),
    acquireTurn: (input) => pacing.gate.acquireReviewTurn(input),
    limitPatterns: compileRateLimitPatterns(config.pacing),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  dailyCardWriter.start();
  serviceStop.signal.addEventListener('abort', () => { void dailyCardWriter.stop(); }, { once: true });
  // Research filming (#722): GC's camera films a page the owner confirmed
  // from a Research answer, local or public, with a fresh session and no
  // proxy or allowlist, bounded by caps; nothing runs without the press.
  const planFilms = createPlanFilmRunner({
    ledger,
    dataDir: config.dataDir,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // A held plan-conflict heist resumes in its worktree with one directive
  // (#693 phase 6): the owner keeps the plan as it is, or Margo answers the
  // report from the plan. The directive runs through the same native
  // admission machinery as Silas's (#640), on Claude Code and Pi alike.
  const conflictResumeControllers = new Set<AbortController>();
  const conflictResumer = createConflictResumer({
    ledger,
    bus,
    run: async ({ requestId }) => {
      const controller = new AbortController();
      conflictResumeControllers.add(controller);
      try {
        await executeAcceptedDirective({
          ledger, registry, worktrees: worktreeManager, notifications, signal: controller.signal, observeBlindTurn,
          pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren), workerGate: pacing.gate,
          retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId), parentTools: parentToolsFor,
          ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
        }, requestId);
      } finally {
        conflictResumeControllers.delete(controller);
      }
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  const planServer = createPlanServer({
    config,
    isManagedRepo: live.has,
    isGameRepo: isGame,
    ledger,
    planner,
    helpers: planHelpers,
    films: planFilms,
    build: buildHandoff,
    status: buildStatus,
    jobTokens,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.planRoom = {
    dispose: () => {
      planServer.dispose();
      planner.dispose();
      conflictReader.dispose();
      conflictResumer.dispose();
      for (const controller of conflictResumeControllers) controller.abort();
      buildStatus.dispose();
      void planHelpers.dispose().catch((error: unknown) => logger.log('error', 'helper readers shutdown failed', { error: String(error) }));
      void planFilms.dispose().catch((error: unknown) => logger.log('error', 'film runs shutdown failed', { error: String(error) }));
    },
  };
  // PR media (owner rulings 2026-11-15, docs/PR-MEDIA.md): minions submit
  // captures of their lane's committed head; the board reads the bytes back
  // for the FOR YOU previews.
  const mediaServer = createMediaServer({
    ledger,
    dataDir: config.dataDir,
    token: config.auth.token,
    config: () => config.prMedia,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.bob = bob;

  // Graceful self-roll (issue #34): the operator surface + the state
  // machine. preflight/drain run in-process while the old build serves;
  // swap writes the marker and calls shutdown('roll') so the supervisor
  // relaunches the unit into the new build (exit 75 = restart-worthy).
  const rollController = new RollController({
    dataDir: config.dataDir,
    repoRoot,
    drainTimeoutMs: config.roll.drainTimeoutMs,
    probeInFlight: createRollProbes({ ledger, registry }),
    readBuiltSha: () => readBuildInfo(repoRoot).rev ?? buildInfo.rev,
    // Port-squat prevention (owner incident 2026-09-23): a roll swaps the
    // build and then verifies /health — if a foreign process owns the
    // port, the verification reads the squatter. Refuse the roll instead.
    probeForeignListener: () => instancePortForeignListener(config),
    onForeignListener: (owner, roll) => {
      // A restart the freeze watchdog asked for is not the owner's update,
      // and is asked for again every 15 looks: its own notice names the
      // squatter, once.
      if (roll.requestedBy === FREEZE_RESTART_REQUESTED_BY) return;
      notifications.post({
        kind: 'roll-port-squat',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Update refused: another program is using the port',
        detail:
          `Port ${config.server.port} is held by ${owner.command === '' ? 'an unknown command' : owner.command} (pid ${owner.pid}), which owns ` +
          `${dialHost(config.server.host)}:${config.server.port}, so the post-roll /health check would ` +
          'read the squatter. Kill it and re-run the roll.',
      });
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
    // A restart the freeze watchdog asked for ends the process outright once
    // the shutdown has written its record, whatever the pool does meanwhile.
    onSwap: (roll) => {
      if (roll.requestedBy === FREEZE_RESTART_REQUESTED_BY) freezeRestartBegun = true;
      shutdown('roll', ROLL_SWAP_EXIT_CODE);
    },
  });
  const rollServer = createRollServer({
    config,
    controller: rollController,
    // Post-restart GETs read the record from disk: this process has no
    // in-memory roll of its own, but the previous one left the file.
    loadState: () => {
      const live = rollController.state();
      if (live !== null) return live;
      try {
        return readRollState(config.dataDir);
      } catch (error) {
        logger.warn('roll state record unreadable', { error: String(error) });
        return null;
      }
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  // #161 (6): a parent minion whose turn ended while its child worker ran
  // is woken with the child's result: one directive request per batch of
  // ended children, through the same native admission machinery as a
  // conflict resume. No wake starts while a roll is under way; the next
  // boot sweeps for what is still owed.
  const childWakeControllers = new Set<AbortController>();
  const childResultWaker = createChildResultWaker({
    ledger,
    bus,
    rollUnderWay: () => {
      const phase = rollController.state()?.phase;
      return phase !== undefined && phase !== 'done' && phase !== 'failed';
    },
    run: async ({ requestId }) => {
      const controller = new AbortController();
      childWakeControllers.add(controller);
      try {
        await executeAcceptedDirective({
          ledger, registry, worktrees: worktreeManager, notifications, signal: controller.signal, observeBlindTurn,
          pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren), workerGate: pacing.gate,
          retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId), parentTools: parentToolsFor,
          ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
        }, requestId);
      } finally {
        childWakeControllers.delete(controller);
      }
    },
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  state.childResultWaker = {
    dispose: () => {
      childResultWaker.dispose();
      for (const controller of childWakeControllers) controller.abort();
    },
  };
  // Pool-freeze self-restart: when a no-op thread-pool job has not come
  // back for about 15 minutes, every file and network call is waiting for
  // ever and only a new process clears it. The service then restarts
  // itself through the roll above (restart mode, no drain), and not again
  // within an hour of the boot that followed; a path that does not restart
  // posts the owner notice, since a frozen service cannot wake Gru.
  // Detection runs with the restart turned off too, so the owner is still
  // told.
  const freezeRestart = createFreezeRestart({
    enabled: () => config.roll.restartOnFreeze,
    roll: (input) => rollController.roll(input),
    lastRoll: () => readRollState(config.dataDir),
    notifyUnrecovered: (notice) => postFreezeUnrecovered(notifications, notice),
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });
  if (!serviceStop.signal.aborted) {
    const poolFreezeWatchdog = startPoolFreezeWatchdog({
      onFrozen: (freeze) => {
        // It never rejects by contract; a rejection here must still not
        // become an unhandled one, which would end the process.
        freezeRestart(freeze).catch((error: unknown) => {
          logger.error('pool freeze: the self-restart decision failed', { error: String(error) });
        });
      },
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    // Read at exit time, after the watchdog has stopped looking too.
    poolUnanswered = () => poolFreezeWatchdog.unanswered();
    serviceStop.signal.addEventListener('abort', () => poolFreezeWatchdog.stop(), { once: true });
    // What freezes the pool is a macOS kernel fault (libuv/libuv#5280): a
    // pool thread left parked for millions of waits can no longer be woken,
    // and then none can. Waking every pool thread at once every 15 seconds
    // keeps any of them from falling that far behind. Other systems do not
    // have the fault.
    if (process.platform === 'darwin') {
      const poolRotation = startPoolWorkerRotation({ log: (level, msg, fields) => logger.log(level, msg, fields) });
      serviceStop.signal.addEventListener('abort', () => poolRotation.stop(), { once: true });
    }
  }

  // Gru's How it works drawings (2026-12-20): stored, then the card goes
  // into his chat.
  const explainerServer = createExplainerServer({
    config,
    ledger,
    chat,
    log: (level, msg, fields) => logger.log(level, msg, fields),
  });

  const jobTokenGate = jobTokenRouteGate({ instanceToken: config.auth.token, log: (level, msg, fields) => logger.log(level, msg, fields) });
  const service = createService(
    config,
    identity,
    (level, msg, fields) => logger.log(level, msg, fields),
    () => registry.status(),
    {
      staticRoot: createStaticRoot(defaultStaticRoot(import.meta.url)),
      supervisionStatus: () => supervisorLive.status(),
      providerRecoveryView: () => providerRecoverySensor.waitingView(),
      buildInfo: () => buildInfo,
      // #678: a job token is refused by name on every route but its own
      // review routes, before any other handler sees it.
      requestHook: (req, res, path) =>
        jobTokenGate(req, res, path) ||
        lessonsServer.requestHook(req, res, path) ||
        vectorServer.requestHook(req, res, path) ||
        onboardingServer.requestHook(req, res, path) ||
        diskServer.requestHook(req, res, path) ||
        rollServer.requestHook(req, res, path) ||
        attachmentsServer.requestHook(req, res, path) ||
        mediaServer.requestHook(req, res, path) ||
        planServer.requestHook(req, res, path) ||
        explainerServer.requestHook(req, res, path) ||
        worktreeServer.requestHook(req, res, path) ||
        dispatchServer.requestHook(req, res, path) ||
        verifyServer.requestHook(req, res, path) ||
        board.requestHook(req, res, path),
    },
  );
  // Foreign-listener boot checks (owner incident 2026-09-23): on macOS a
  // loopback squatter coexists with our wildcard/LAN bind, so a clean
  // listen is NOT proof that clients reach us. The listener pid is.
  //
  // (a) PRE-bind: while this process is not yet listening, ANY listener on
  // the port is foreign — refuse before the socket exists (this also keeps
  // /health from being answered by a squatter during boot).
  if (config.server.port !== 0) {
    const prebind = await instancePortForeignListener(config);
    if (prebind !== null) {
      reportForeignListener(prebind, config, config.server.port, logger, notifications, 'before');
      return 1;
    }
  }
  // Issue #171: supervision hydration (restored durable stops) must land
  // BEFORE the listener serves snapshots — the ownership probe is wired
  // and answering from the first request, so a not-yet-hydrated stop
  // would classify as historical until some later push corrected it. A
  // provider switch turned off hands its open waits to Gru FIRST, so a stop
  // whose provider-wall row the hand-back resolves hydrates with a fresh
  // re-arm control rather than one bound to a resolved row.
  handBackThenStartSupervision(providerRecoverySensor, supervisorLive, (level, msg, fields) => logger.log(level, msg, fields));
  // Issue #547: a turn a previous process left spawning/streaming has no
  // handle here and no further events, yet every live-work fence counts it as
  // an open worker turn. Once per boot, after the registry and supervision are
  // up and the boot recoveries above (re-brief, child, directive) have read
  // the ledger as they found it and started whatever they re-run, move each
  // such row out of the live states and surface it as orphaned.
  const hostAbsentTurns = supervisorLive.settleHostAbsentTurns();
  if (hostAbsentTurns.examined > 0) {
    logger.info('host-absent agent turns settled at boot', {
      examined: hostAbsentTurns.examined,
      live: hostAbsentTurns.live,
      settled: hostAbsentTurns.settled.length,
      failed: hostAbsentTurns.failed.length,
    });
  }
  // A crash between `requested` and the verdict, or a stop that could not be
  // proven, is re-attempted once the review/child recovery seams are up. It
  // runs after the settlement above so its verdict reads a ghost turn as the
  // settled row it is, whichever parked job it visits first.
  void jobExecutionStop.reconcileOnBoot().then(
    (passes) => {
      if (passes > 0) logger.log('info', 'job execution stop boot re-proof', { passes });
    },
    (error: unknown) => {
      logger.log('error', 'job execution stop boot re-proof failed', { error: String(error) });
    },
  );
  state.handle = await service.start();
  planner.wakePendingTurns();
  // Any held conflict whose decision was already made before a restart is
  // carried out now.
  void conflictResumer.resumeHeld();
  // Children that ended while their parent was between turns, or before a
  // restart, are reported to their parents now.
  void childResultWaker.sweep();
  const handle = state.handle;
  chat.attach(handle.httpServer);
  board.attach(handle.httpServer); // last: its upgrade handler terminates unclaimed paths
  state.chat = chat;
  // (b) POST-bind: the literal listener-pid check (selfPid filtered), run
  // after the socket handlers are attached so a healthy /health answer is
  // never served while /ws is still unattached. Catches a squatter that
  // appeared in the (tiny) pre-bind race window.
  if (config.server.port !== 0) {
    const foreign = await instancePortForeignListener(config);
    if (foreign !== null) {
      reportForeignListener(foreign, config, handle.port, logger, notifications, 'while');
      await handle.stop();
      return 1;
    }
  }
  // Owner-only port-squat notices clear on positive evidence (owner release
  // 2026-10-11): a successful bind proves the squatter is gone, so these
  // rows resolve themselves instead of waiting for a human Ack. A failed
  // bind above already posted (or kept) the notice.
  notifications.resolveExactKind('port-squat', 'service-boot');
  notifications.resolveExactKind('roll-port-squat', 'service-boot');
  // A frozen process is gone once any boot gets here, so its notice is moot.
  notifications.resolveExactKind(FREEZE_UNRECOVERED_KIND, 'service-boot');
  // Post-roll self-check (phase d): the relaunched build logs uptime+sha
  // once the socket is actually serving.
  if (rollAdoption.marker !== null) {
    logger.info('post-roll self-check', {
      build_sha: buildInfo.rev,
      uptime_ms: Number(process.hrtime.bigint() - bootHr) / 1_000_000,
      from_sha: rollAdoption.marker.fromSha,
      to_sha: rollAdoption.marker.toSha,
      port: handle.port,
    });
    // A restart the service gave itself is never silent: one board note,
    // idempotent on the roll it followed.
    if (rollAdoption.marker.requestedBy === FREEZE_RESTART_REQUESTED_BY) {
      const note = freezeRestartNote(rollAdoption.marker);
      notifications.post({ id: note.id, kind: FREEZE_RESTART_NOTE_KIND, routing: 'fyi', severity: 'info', title: note.title, detail: note.detail });
    }
  }
  awareness.setWakeSink(() => chat.wakeAwareness());
  chat.warmup();
  bob.start();
  if (config.lessons.enabled) dream.start();
  else logger.info('lesson dream disabled by config', {});
  // Registered for shutdown before starting, so a failed start still stops.
  // Raids are off the heist path: a failure is loud, never fatal, and one
  // half failing never keeps the other from starting.
  state.vector = vector;
  state.vectorRaids = vectorRaids;
  startVectorHalves({ planning: vector, runner: vectorRaids }, (level, msg, fields) => logger.log(level, msg, fields));
  // Onboarding (#427) scans off the boot path and is never fatal; registered
  // for shutdown first, so a stop during a scan aborts its origin probes.
  state.onboarding = onboarding;
  startOnboarding(onboarding, (level, msg, fields) => logger.log(level, msg, fields));
  // Owner approvals (#523) follow the owner's decisions and finish what a
  // crash left half done; registered for shutdown before starting.
  if (ownerApprovals !== undefined) {
    state.ownerApprovals = ownerApprovals;
    ownerApprovals.start();
  }
  // Lane slimming (#427) runs off the boot path and is never fatal.
  state.laneSlimmer = laneSlimmer;
  startLaneSlimmer(laneSlimmer, (level, msg, fields) => logger.log(level, msg, fields));
  // Expiry and the moved-repository follow-through (#427 PR 2b) run off the
  // boot path and are never fatal.
  state.expiry = expiry;
  state.repoMoves = repoMoves;
  startExpiry({ expiry, repoMoves }, (level, msg, fields) => logger.log(level, msg, fields));
  // The disk budget and floor (#427 PR 3) run off the boot path and are
  // never fatal.
  state.disk = disk;
  startDisk(disk, (level, msg, fields) => logger.log(level, msg, fields));
  if (silasSlot !== null) {
    // The driver starts after listen so its wake prompt carries the real
    // bound port (config port 0 = ephemeral); until then no sweeps run and
    // event wakes wait for the first sweep — the sweep is the safety net.
    // The GitHub signal poll rides the same driver (POLL-ONLY; owner ruling
    // 2026-09-23): it observes tracked lanes through `gh api` and applies
    // the state-change mappings mechanically. A missing `gh` auth fails per
    // tick, loudly, and never takes the service down.
    const remoteCache = new Map<string, ReturnType<typeof repoRemote>>();
    const resolveLaneRemote: LaneRemoteResolver = (repoPath) => {
      if (!remoteCache.has(repoPath)) remoteCache.set(repoPath, repoRemote(repoPath));
      const remote = remoteCache.get(repoPath) ?? null;
      return remote === null ? null : { host: remote.host, owner: remote.owner, repo: remote.repo };
    };
    // Silas autopilot (issue #243): the unambiguous rule families executed
    // in code, before any LLM wake. It reaches the service through the SAME
    // functions the HTTP endpoints compose (never HTTP), and it is bound to
    // the SAME seams the driver's own digest uses, so the rows it acts on
    // are the rows Silas was about to read. It ships on and enforcing as an
    // opt-out (owner ruling 2026-11-29), except verification repair, which
    // ships off: `enabled = false` turns every family off, and each family's
    // own entry sets its mode.
    const autopilotGh = new GhCliApi();
    const autopilotOps = createSilasAutopilotOps({
      ledger,
      wave,
      registry,
      worktrees: worktreeManager,
      dispatch: dispatcher,
      gh: autopilotGh,
      resolveRemote: resolveLaneRemote,
      // The poll cache may outlive a lane's origin. Discovery reads it fresh
      // before credentials and again before it registers the returned link.
      resolveDiscoveryRemote: (repoPath) => repoRemote(repoPath),
      workerGate: pacing.gate,
      retrySettlement: (agentId) => supervisorLive.awaitRetrySettlement(agentId),
      parentTools: parentToolsFor,
      notifications,
      pendingProducerBlockers: (jobId, currentNative, awaitedChildren) => supervisorLive.pendingProducerBlockers(jobId, currentNative, awaitedChildren),
      observeBlindTurn,
      ...(config.lessons.enabled ? { lessons: lessonReferences } : {}),
      // Service-stop ownership (issue #243 R2-H9): the shutdown signal aborts
      // a QUEUED directive/re-brief admission so a stopped service never
      // starts one; `drain` joins the in-flight producers without claiming
      // cessation.
      stopSignal: serviceStop.signal,
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    state.autopilot = autopilotOps;
    const autopilotHook = createSilasAutopilotHook({
      ledger,
      config: config.silas.autopilot,
      ops: autopilotOps,
      digest: (trigger) =>
        computeSilasDigest({
          ledger,
          worktrees: worktreeManager,
          blockersForRound: consolidatedBlockersFor(ledger),
          config: config.silas,
          ...silasRelease,
          trigger,
          supervisionFor: supervisionLookup(() => supervisor),
        }),
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    const durablePass = createProductionDeterministicPass({
      ledger,
      notifications,
      log: (level, msg, fields) => logger.log(level, msg, fields),
      getWave: () => state.wave,
      directiveProgress,
      closeout: canceledRequestCloseout,
    });
    const githubApi = new GhCliApi();
    const silas = new SilasDriver({
      slot: silasSlot,
      ledger,
      worktrees: worktreeManager,
      config: config.silas,
      ...silasRelease,
      ops: {
        baseUrl: `http://${handle.host}:${handle.port}`,
        configPath: configPathFor(config.instanceDir),
      },
      bus,
      // Same live stop truth the board renders: a supervision-stopped
      // worker is waiting on a human re-arm, never a stalled lane. The
      // getter keeps the lookup late-bound like the engine's closure — a
      // construction-order change can never freeze a null handle (A4).
      supervisionFor: supervisionLookup(() => supervisor),
      // Chief phase-3 seam: every deterministic Silas pass runs the
      // production hook — the in-memory review-handoff reconsideration
      // plus the bounded durable reconciliation (issue #163) — BEFORE any
      // LLM wake, and then the autopilot (issue #243). The composition is
      // the exported factory (issue #243 F-M4) so the asymmetric failure
      // behavior is behaviorally tested through a real driver, not a regex.
      onDeterministicPass: composeDeterministicPass(durablePass, autopilotHook),
      githubPoll: new GitHubSignalPoll({
        ledger,
        notifications,
        api: githubApi,
        resolveRemote: resolveLaneRemote,
        // "No checks run on this pull request" as an observed fact: read
        // after the approval, again while it waits, for FOR YOU's ready row.
        headChecks: new HeadChecksWatch({
          ledger,
          host: githubApi,
          fullVerifyDeclared: gitFullVerifyDeclared(ledger),
          rereadMs: headChecksRereadMs(config.silas.pollIntervalMs),
          log: (level, msg, fields) => logger.log(level, msg, fields),
        }),
        // Pull requests GC merges by itself (#702 low-risk, #712
        // "reviewed"), decided on the same observation, inside the same
        // per-tick call budget.
        autoMerge: (autoMerger = new AutoMerger({
          ledger,
          notifications,
          host: githubApi,
          reviewedHost: new GhReviewedApi(),
          config: () => config.merge,
          managedRepos: live.names,
          repoNameFor: managedRepoNameResolver(config.workspaceRoot, live.names),
          laneRemote: resolveLaneRemote,
          isGameRepo: (repoName) => isGame(repoName),
          log: (level, msg, fields) => logger.log(level, msg, fields),
        })),
        log: (level, msg, fields) => logger.log(level, msg, fields),
      }),
      // The GitLab merge-request poll (#568) rides the same interval and the
      // same lane-origin resolver: one read per tracked merge request per
      // tick, no token off the lane's own host, and the shared merge map.
      gitlabPoll: new GitLabSignalPoll({
        ledger,
        resolveRemote: resolveLaneRemote,
        log: (level, msg, fields) => logger.log(level, msg, fields),
      }),
      // PR media publication rides the same tick, after both providers'
      // observations: it writes captures bound to the observed head only.
      mediaPublisher: new PrMediaPublisher({
        ledger,
        dataDir: config.dataDir,
        config: () => config.prMedia,
        isGameRepo: (repo) => isGame(repo),
        log: (level, msg, fields) => logger.log(level, msg, fields),
      }),
      log: (level, msg, fields) => logger.log(level, msg, fields),
    });
    state.silas = silas;
    silas.start();
  }
  // The provider-recovery sensor runs in the service, independent of
  // Silas's model availability: its timer starts after listen (same
  // pattern as the drivers) and its boot reconciliation re-wakes any
  // recovery whose delivery was lost across a restart — never silently
  // re-baselined away. Boot reconciliation runs even with the sensor off: a
  // provider switch turned off hands its open waits to Gru.
  void bootProviderRecovery(providerRecoverySensor, (level, msg, fields) => logger.log(level, msg, fields));

  logger.info('listening', { host: handle.host, port: handle.port });
  return new Promise<number>(() => {
    // long-running: exit happens via signal handlers
  });
}

main()
  .then((code) => process.exit(code))
  .catch((error: unknown) => {
    process.stderr.write(
      `${JSON.stringify({
        ts: new Date().toISOString(),
        level: 'error',
        msg: 'fatal',
        error: String(error),
      })}\n`,
    );
    process.exit(1);
  });

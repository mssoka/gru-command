import type { Role, RuntimeId } from '../config.js';
import type { WorkerVerificationPolicy } from './worker-verification-policy.js';
import type { ClaudeReviewSnapshot } from './claude-review-settings.js';
import type { DirectiveCheckpoint, DirectiveNativeBinding, DirectiveProducer, DirectiveTurnIdentity } from './directive-checkpoint.js';
import type { WorkflowContext, WorkflowInvocation } from '../workflows/runtime.js';
import type { JobToken } from '../job-token.js';
import type { LaneProvenance } from '../worktrees/lane-provenance.js';

/**
 * Runtime adapter interface (EPICS E2 story 1; SPEC ruling 4).
 *
 * Everything above the adapter layer consumes THIS module only — never a
 * concrete adapter import. A runtime hosts agent sessions; a handle is one
 * live agent session (one session file, one single-writer queue).
 */

/** Adapter-level capability declaration (SPEC ruling 4: gaps declared, never silent). */
export interface AgentCapabilities {
  /** Streaming message deltas (text/thinking) are emitted as they arrive. */
  readonly streaming: boolean;
  /**
   * Steering support: 'native' = mid-turn interruption is delivered to the
   * live turn; 'queued' = the runtime cannot steer mid-turn — the interface
   * layer queues the text until idle (see fallbacks.ts).
   */
  readonly steer: 'native' | 'queued';
  /** Session persistence across process restarts ('file' = durable jsonl). */
  readonly resume: 'file' | 'none';
  /** The runtime accepts image content in prompts. */
  readonly images: boolean;
  /** Thinking/reasoning output is surfaced. */
  readonly thinking: boolean;
  /**
   * The adapter can SET the thinking level per spawn. When false, a
   * non-default thinkingLevel request degrades to warn + proceed
   * (SPEC ruling 16 capability-gap fallback).
   */
  readonly thinkingLevelControl: boolean;
  /** followUp (queue-until-idle from the SAME owner) is supported natively. */
  readonly followUp: boolean;
}

/** Project adapter transport support onto one resolved model. Unknown model
 * metadata is conservative: callers decline vision rather than guessing. */
export function capabilitiesForModelInput(
  adapter: AgentCapabilities,
  input: readonly ('text' | 'image')[] | undefined,
): AgentCapabilities {
  return { ...adapter, images: adapter.images && input?.includes('image') === true };
}

/** Lifecycle state of an agent session, mirrored into /health liveness. */
export type AgentState = 'spawning' | 'idle' | 'streaming' | 'error' | 'disposed';

const AGENT_STATES: readonly AgentState[] = ['spawning', 'idle', 'streaming', 'error', 'disposed'];

/** Runtime guard for write surfaces (the ledger records what adapters emit). */
export function isAgentState(value: string): value is AgentState {
  return (AGENT_STATES as readonly string[]).includes(value);
}

export interface AgentHealth {
  readonly state: AgentState;
  /** ISO timestamp of the last observed event; null when nothing happened yet. */
  readonly lastActivity: string | null;
  /** Set when state === 'error'. */
  readonly error?: string;
  /** Absolute path of the session jsonl (declared per SPEC ruling 12). */
  readonly sessionFile: string | null;
}

export interface RuntimeHealth {
  /** 'ok' = adapter constructed and able to spawn. */
  readonly state: 'ok' | 'degraded' | 'down';
  readonly note?: string;
}

/** Provider/runtime-owned context accounting. Callers must never infer this
 * from transcript or frame-log bytes. A null result means that the runtime
 * has no current, trustworthy measurement. */
export interface ContextUsage {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly percent: number;
}

export interface NativeAgentToolResult {
  /** Bounded text returned to the lead model. */
  readonly text: string;
  /** Structured host evidence retained in the session/tool result. */
  readonly details?: Readonly<Record<string, unknown>>;
  /** Skip another model turn only when every tool in the batch terminates. */
  readonly terminate?: boolean;
}

/** Issue #161: the GC-mediated child-worker tools a parent minion is
 * offered — the only session tools the registry wires into an ordinary
 * session ({@link SpawnOptions.nativeTools}). */
export const CHILD_WORKER_TOOLS = {
  request: 'request_child_worker',
  list: 'list_child_workers',
  cancel: 'cancel_child_worker',
} as const;
export const CHILD_WORKER_TOOL_NAMES: readonly string[] = Object.values(CHILD_WORKER_TOOLS);

/** Product-owned narrow tool callable by a review lead. It is deliberately
 * runtime-neutral; adapters expose the same callback through Pi custom tools
 * or the scoped Claude MCP bridge. */
export interface NativeAgentTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** Stable, non-secret identity for authority-bearing values captured by execute().
   * Required by restartable native turns; omitted declarations cannot prove the same closure authority. */
  readonly authorityManifest?: string;
  /** Issue #161: the agent id whose authority this tool's closure carries (a
   * child-worker tool's parent). The registry wires such a tool only into a
   * session that holds this id, never into one that would act as another. */
  readonly boundAgentId?: string;
  execute(input: unknown, signal?: AbortSignal): Promise<NativeAgentToolResult>;
}

export interface IsolatedReviewPolicy {
  readonly systemPrompt: string;
  readonly tools: readonly ('read' | 'grep' | 'find' | 'ls')[];
  /**
   * Product-owned tools declared for this isolated review session — a
   * harness-independent contract, not a hint. The ADAPTER exposes exactly
   * these on every runtime (pi: in-process custom tools; claude-code: the
   * session-scoped MCP bridge); callers declare WHAT is available and never
   * branch on harness. Omitted = the session exposes no native tools; a
   * declared list is exposed exactly, nothing more. The adapter also records
   * the wired names on the handle (`reviewTools`), so a caller that needs a
   * capability check reads the honored declaration, not the request.
   */
  readonly nativeTools?: readonly NativeAgentTool[];
  /**
   * Claude Code's own web search (WebSearch) for a Research reader: a
   * declared capability, never a hint. Pi has no web search and refuses a
   * policy that asks for it, loud. Omitted = no web search.
   */
  readonly webSearch?: boolean;
}

/**
 * Skills Gru Command supplies to a session from a bound, read-only runtime
 * directory (GC-owned resources or a retained historical BMAD runtime). The session keeps its
 * project cwd; these skills are added beside the project's own and win a
 * name collision, so the job runs exactly the runtime it is bound to.
 */
export interface ManagedSkillSet {
  /** Provenance label; Claude Code namespaces the skills under it. */
  readonly source: string;
  readonly runtimeId: string;
  readonly contentSha256: string;
  /** Runtime root (Claude Code loads it as a plugin directory). */
  readonly root: string;
  /** `<root>/skills` — one directory per skill. */
  readonly skillsDir: string;
  readonly skills: readonly string[];
  /** True when the binding is recorded for the job lane (survives GC updates). */
  readonly laneBound: boolean;
  /** Game-development build playbook, present only for game-mode repos.
   * Appended to the session system prompt; absent for software repos. */
  readonly gameDevPlaybook?: string;
  /** The playbook's designer-only part (decision boards). The workflow
   * binder supplies it with the playbook; the registry keeps it only for a
   * heist whose task profile is `designer`. */
  readonly gameDesignerPlaybook?: string;
  /** Present only for GC-owned jobs; historical workflows keep their old contract. */
  readonly workflow?: {
    readonly context: WorkflowContext;
    readonly invocation: WorkflowInvocation;
    /** Raw caller context for the skill launcher (not the augmented snapshot receipt). */
    readonly contextFile: string;
  };
}

export interface ManagedWorkflowSession {
  readonly cwd: string;
  /** True only for an implementation job lane in a game-dev repository. */
  readonly gameDev?: boolean;
  /** The registered job id of this lane, when it is a job lane. */
  readonly jobId?: string;
  /** Host-owned verification admission for this registered lane (issue #315). */
  readonly workerVerification?: WorkerVerificationPolicy;
  /** Recorded logical owner, including resumes that supplied only a file. */
  readonly agentId?: string;
  readonly managedSkills?: ManagedSkillSet;
}

/** Options for spawn(). */
export interface SpawnOptions {
  /**
   * Host-owned registered-lane verification admission (issue #315): a
   * minion on a lane that declares `[verify]` scopes must not run the known
   * producer commands directly. Omitted = no declared scopes to enforce.
   */
  readonly workerVerification?: WorkerVerificationPolicy;
  /** Cancel a queued resident admission without starting an adapter spawn. */
  readonly signal?: AbortSignal;
  /** Called once the resident budget granted this spawn its worker slot,
   * before the adapter starts (#678: a review request reads `queued` at the
   * worker slot only until then). */
  readonly residentAdmitted?: () => void;
  /**
   * Resume an existing session file instead of creating a new one.
   * When omitted a fresh session is created.
   */
  readonly resumeFile?: string;
  /** Exact physical predecessor, inspected by the checkpoint coordinator.
   * Only original host absence permits reclaiming its native session lock. */
  readonly directiveRecoveryProducer?: DirectiveProducer;
  /**
   * Working directory for the session (SPEC ruling 17): the dispatch
   * flow roots minions and reviewers in the PROJECT they serve. Must be
   * an absolute path to an existing directory; omitted = the workspace
   * root (the chat Gru's home, by design).
   */
  readonly cwd?: string;
  /** Explicit runtime for this spawn (a resolved task profile may differ
   * from the role's configured runtime). Omitted = the role's runtime. */
  readonly runtimeId?: RuntimeId;
  /** Task profile name that produced this spawn's runtime/model/thinking;
   * failures name it. */
  readonly taskProfile?: string;
  /**
   * Model override: "provider/model", or "default" (or "") for the
   * runtime harness's own configured model (SPEC ruling 16 passthrough).
   */
  readonly model?: string;
  /**
   * Thinking level override; "default" (or "") passes through to the
   * runtime's own setting (SPEC ruling 16 passthrough).
   */
  readonly thinkingLevel?: string;
  /**
   * Product-owned identity for this session (issue #161). The adapter
   * binds the handle id to this value instead of its own minted session
   * id, so a tracked child's durable identity exists BEFORE the session
   * (the admission row, the lane and the agent row share one id) and a
   * resumed child keeps it across supervision restarts. Omitted = the
   * adapter's own id. The underlying session file and its lock are
   * unchanged — only the ledger identity is product-owned.
   */
  readonly agentId?: string;
  /**
   * Product-owned narrow tools for a NON-review session (issue #161): the
   * GC-mediated parent-worker control plane. Identity is bound by the
   * CLOSURE the caller builds — no bearer secret ever reaches the session's
   * filesystem or context. Callers OFFER them; the registry decides on the
   * runtime the spawn resolved to (`decideSessionTools`): a minion's
   * child-worker tools reach a pi session (in-process custom tools), a
   * claude-code session spawns without them, and no other role's tools are
   * wired. The adapter records what it wired on the handle (`reviewTools`),
   * which is what a briefing may describe. Omitted = none.
   */
  readonly nativeTools?: readonly NativeAgentTool[];
  /**
   * Product-controlled tool subset for this spawn (issue #161): a child
   * worker's bounded task authority is enforced by the runtime itself —
   * a `read-only` child is spawned with the read-only role tools, a
   * `writer` child with the role's full set. Omitted = the role's
   * declared tool set (a declared override can ONLY narrow it; an
   * unknown tool name refuses loud).
   */
  readonly roleTools?: readonly string[];
  /**
   * The session's lane is untrusted: no code the lane carries loads (a
   * read-only child worker, surprise (d)). On pi the lane's project is not
   * trusted (no `.pi/` extensions, packages, skills, prompts or settings);
   * on claude-code only user settings load (no project or local settings,
   * so no project hooks or plugins), with no slash commands or skills and
   * no project MCP servers. The owner's own global settings and extensions
   * still load. Omitted = an ordinary session.
   */
  readonly untrustedLane?: true;
  /**
   * Fresh ambient-free lens child. The adapter replaces the role prompt and
   * tools, disables project/global resources, and forbids resume.
   */
  readonly isolatedReview?: IsolatedReviewPolicy;
  /** Request-owned resolved review model proof; Pi carries only the
   * non-secret provider/model, Claude additionally carries private auth. */
  readonly reviewModel?: ClaudeReviewSnapshot;
  /** Issue #746: the game review lens this isolated child reviews as (absent
   * for the lead). The host picks the frozen per-lens model from it. */
  readonly reviewLens?: string;
  /** Runtime-registry ownership generation for this isolated review round.
   * Used only to bind adapter cessation to the durable round marker. */
  readonly reviewOwnerGeneration?: string;
  /** Fresh ambient-free Perkins lead with product-owned orchestration tools. */
  readonly reviewLead?: IsolatedReviewPolicy & {
    readonly nativeTools: readonly NativeAgentTool[];
  };
  /**
   * Skills the product supplies from a bound, read-only runtime directory
   * (GC-owned workflow of the job lane, or its retained historical runtime).
   * The registry fills this for build-workflow roles; adapters add the
   * skills beside the project's own (winning a name collision) and name
   * the binding in the system prompt. Never applied to review sessions.
   */
  readonly managedSkills?: ManagedSkillSet;
  /**
   * #486: the registered lane the session's cwd is. The adapter puts the
   * lane's GRU_LANE_TOKEN (and GRU_LANE_JOB) in the environment of every
   * process the session starts (claude-code: the CLI's; pi: its bash tool's),
   * so a process that detaches from the session is still known as the
   * lane's. The registry fills it from the cwd; omitted = no lane.
   */
  readonly laneProvenance?: LaneProvenance;
  /**
   * #678: the job token of a session spawned in its job's own lane. The
   * adapter puts it in the same environments as the lane's provenance, as
   * GRU_JOB_TOKEN, and nowhere else. The registry fills it for every
   * non-review session in a job lane; omitted = none.
   */
  readonly jobToken?: JobToken;
}

/**
 * Emitted through subscribe(). The typed event surface every consumer
 * (future chat UI, board, supervisor) builds on.
 */
export type RuntimeEvent =
  | { readonly type: 'state'; readonly state: AgentState; readonly error?: string }
  | { readonly type: 'text_delta'; readonly delta: string }
  | { readonly type: 'thinking_delta'; readonly delta: string }
  | {
      readonly type: 'tool_start';
      readonly callId: string;
      readonly tool: string;
    }
  | { readonly type: 'tool_update'; readonly callId: string }
  | { readonly type: 'tool_end'; readonly callId: string; readonly isError: boolean }
  | { readonly type: 'turn_start' }
  | { readonly type: 'turn_end' }
  | {
      /** The turn has replied and its CLI only waits on background tasks it
       * still runs (claude-code): their descriptions, or none once that wait
       * is over. The turn stays open until the CLI ends. */
      readonly type: 'background_wait';
      readonly tasks: readonly string[];
    }
  | { readonly type: 'cessation_evidence'; readonly evidence: 'ceased' | 'unknown' }
| { readonly type: 'compaction_start' }
  | {
      readonly type: 'compaction_end';
      readonly success: boolean;
      readonly error?: string;
    }
  | {
      /** A message was queued because a turn is live (single-writer, SPEC ruling 1). */
      readonly type: 'queued';
      readonly reason: 'single-writer' | 'steer-unable';
      readonly owner: string;
    }
  | {
      /** A runtime/turn failure. `fatal` marks process-level failures;
      * in-band provider errors carry the provider/model identity so
      * provider-aware consumers (the recovery sensor) can bind a route
      * without guessing from prose. `typed` carries structured
      * provider-response provenance (r1 #13): present ONLY for real
      * provider responses (SDK error with status/headers, or a provider
      * terminal message) — arbitrary turn exceptions carry none, so they
      * can never be misread as provider rejections. */
      readonly type: 'error';
      readonly error: string;
      readonly fatal: boolean;
      /** A native directive refusal (#485): the turn failed with a
       * DirectiveCheckpointError GC raised for its own directive control —
       * its fences and authority checks, its protocol checks, and its
       * directive bookkeeping I/O inside a turn (transcript, binding,
       * receipt, producer journal, and the GC ledger calls `beforeAdmission`
       * and `onAdmitted`), a GC bug inside those calls included — or with the
       * AggregateError that replaced one whose receipt could not be
       * journaled. The pre-turn checks reject the prompt before any event,
       * so they carry no tag. An error from code GC does not own (an
       * extension hook, the SDK, the provider), or GC's wrapper around one,
       * never carries it (see `isNativeDirectiveRefusal`). Pi correlates the
       * failure with the refusals it recorded: by object identity while it
       * holds the thrown object, by exact message equality where its SDK
       * reduced it to text, never by substring. Claude tags a failure whose
       * named cause is such a refusal. A tagged event names no provider or
       * model. Supervision skips only a nonfatal, untyped tagged error on a
       * directive turn (the directive's recovery path owns it); a fatal or
       * typed one, or one on a turn that carries no directive, is routed. */
      readonly nativeControl?: 'directive-refusal';
      readonly provider?: string;
      readonly model?: string;
      readonly typed?: {
        readonly origin: 'sdk-error' | 'provider-message';
        readonly status?: number;
        readonly bodyCode?: string;
        readonly retryAfterMs?: number;
      };
    };

export type RuntimeEventListener = (event: RuntimeEvent) => void;

export type PromptOwner = string;

export interface PromptOptions {
  /** Who is asking (single-writer identity). Defaults to the handle's own
   * principal — all unnamed callers of one handle share it; two distinct
   * sessions always attribute differently (SPEC ruling 1). */
  readonly owner?: PromptOwner;
  /** Images attached to the prompt (capability-checked). */
  readonly images?: ReadonlyArray<{ readonly mediaType: string; readonly data: string }>;
  /**
   * Opt-in cap on how long THIS call may wait in a queue-until-idle hold
   * (E2 deferral, E7 home): when the wait exceeds the budget the call
   * REJECTS — only this caller, never the queue or the live turn. The
   * supervision watchdog owns un-hanging the turn itself.
   */
  readonly timeoutMs?: number;
  /** Exact accepted request correlation; retained while queued. */
  readonly directive?: {
    readonly identity: DirectiveTurnIdentity;
    readonly beforeAdmission: () => void;
    readonly onAdmitted: (binding: DirectiveNativeBinding) => void;
  };
}

/**
 * The turn a handle is currently executing, as far as the runtime can
 * describe it. Supervision snapshots this BEFORE killing an open turn so
 * the restarted session can be handed the same prompt again instead of
 * silently orphaning the lane (E7 hung-turn false-positive fix).
 */
export interface PendingTurn {
  readonly text: string;
  /** Single-writer owner the prompt was delivered under, when known. */
  readonly owner: string | null;
  readonly images?: PromptOptions['images'];
  readonly directive?: PromptOptions['directive'];
}

/** Terminal evidence for the turn a prompt call settled. Captured by the
 * transport IN its settle path, before any queued successor turn can start
 * (single-writer queues pump inside the settle path, ahead of the caller's
 * continuation) — so the caller can never mistake a successor's health for
 * this turn's outcome. `ok:true` requires the turn's own LAST assistant
 * message to prove a successful completion (`stopReason: 'stop'`);
 * `ok:false` covers an in-band runtime error (Claude `result.isError`, Pi
 * assistant `stopReason: 'error'`), an abort/disposal, and any other
 * failed/unknown terminal outcome — none of which is a successful delivery
 * merely because the Promise resolved. */
export interface PromptTurnVerdict {
  readonly ok: boolean;
  readonly error: string | null;
}

/** One live agent session hosted by a runtime. */
export interface AgentHandle {
  /** Adapter-owned cessation evidence. 'ceased': the adapter observed the
   * real completion of ALL work and cleanup resources it owns for this
   * handle (runs, retries, continuations, compaction, summaries, native
   * child exit where applicable, bridges/locks/control). 'unknown':
   * anything less — missing/throwing evidence, unobserved exits, deadline
   * settlement, or owned-but-independently-running work (e.g. an SDK bash
   * controller still active). Metadata flags, dispose fulfillment, and
   * heartbeat predicates are NEVER proof. Optional: absence = unknown. */
  cessationEvidence?: () => 'ceased' | 'unknown';
  readonly role: Role;
  readonly id: string;
  readonly sessionFile: string | null;
  /** Fresh ambient-free review attempt whose retry lifecycle belongs to its workflow. */
  readonly reviewIsolation?: true;
  /**
   * Names of product-native review tools actually wired into this isolated
   * session (runtime capability declaration, SPEC ruling 4). Absent/empty
   * when none were requested or the runtime cannot host them; callers key
   * their submission path off this, never off the spawn-time request.
   */
  readonly reviewTools?: readonly string[];
  /** The hosting runtime's capability declaration (SPEC ruling 4):
   * surfaces read the SAME gaps the adapter declared — the chat surface
   * gates vision on it (SPEC ruling 19: graceful decline, never a guess). */
  readonly capabilities: AgentCapabilities;
  /**
   * Send a prompt and resolve when the resulting turn completes. A prompt
   * from a second owner while a turn is live is QUEUED (single-writer, SPEC
   * ruling 1) and resolves after it is eventually delivered.
   */
  prompt(text: string, options?: PromptOptions): Promise<void>;
  /**
   * Like prompt(), but resolves with the settled turn's captured terminal
   * verdict, taken in the settle path before any queued successor starts.
   * The value is safe to hold across awaits (retry settlement, successor
   * turns). Runtimes that cannot attest per-turn omit it; callers then fall
   * back to prompt() + settle-time health
   * (`promptWithTerminalVerdict` encodes that fallback).
   */
  promptWithVerdict?(text: string, options?: PromptOptions): Promise<PromptTurnVerdict>;
  /** Adapter-owned safe native continuation: never replays a user prompt. */
  prepareDirectiveProducer?(identity: DirectiveTurnIdentity): DirectiveProducer;
  inspectDirective?(identity: DirectiveTurnIdentity): DirectiveCheckpoint;
  resumeDirective?(identity: DirectiveTurnIdentity, checkpointId: string, beforeContinuation: () => void, claimContinuation?: () => void): Promise<PromptTurnVerdict>;
  /**
   * Interrupt/redirect the live turn. Native on pi; runtimes declaring
   * steer 'queued' get the fallback wrapper's queue-until-idle behavior.
   */
  steer(text: string, options?: PromptOptions): Promise<void>;
  /** Queue a message for after the current turn completes. */
  followUp(text: string, options?: PromptOptions): Promise<void>;
  /**
   * Live-work probe: does this session have a tool/process genuinely
   * executing right now? Supervision consults it before treating an open
   * turn as hung — an open tool call with a live process is activity, not
   * silence (E7). Runtimes that cannot tell omit it; the event/byte-growth
   * rule then remains the only evidence.
   */
  readonly hasLiveProcess?: () => boolean;
  /**
   * The prompt behind the currently-open turn, snapshotted by supervision
   * before a restart so it can re-deliver it on the resumed session.
   * Runtimes that cannot name the live prompt omit it; supervision then
   * posts a durable recoverable-lane note instead of resuming.
   */
  readonly pendingTurn?: () => PendingTurn | null;
  /**
   * A message is waiting for this session. A turn that has replied and only
   * waits on its background tasks stops them now; the promise settles once
   * that turn has. A turn still working, or still being prepared, skips that
   * wait when it replies, and the promise settles at once. It never rejects.
   * Runtimes without such a wait omit it.
   */
  readonly endBackgroundWait?: () => Promise<void>;
  /**
   * The open turn has already replied successfully and only waits on
   * background work: a restart interrupts nothing and has no prompt to send
   * again. Runtimes without such a wait omit it.
   */
  readonly turnAnswered?: () => boolean;
  /** Current native/provider context usage, or null when unavailable/stale. */
  readonly getContextUsage?: () => ContextUsage | null;
  /** Run the runtime's native context compaction on this same session. */
  readonly compact?: () => Promise<void>;
  /** Whether native compaction can currently start (distinct from support). */
  readonly canCompact?: () => boolean;
  /** Whether native compaction is currently active. */
  readonly isCompacting?: () => boolean;
  subscribe(listener: RuntimeEventListener): () => void;
  health(): AgentHealth;
  dispose(): Promise<void>;
}

/**
 * Contained adapter-owned cessation query (issue #341, Option A; F60-P1/P2/P3).
 * Ownership (resident permits, review-pair proof, child lane/terminal
 * finalization, restart replacement) may be released ONLY when the adapter
 * itself attests `'ceased'`. A missing method, a throwing adapter, or any
 * other value is `'unknown'` — never proof. Terminal health, disposed
 * metadata, dispose fulfillment/rejection settlement, lock release and native
 * retirement are NEVER evidence of cessation.
 *
 * Runtime-neutral: each adapter owns its own proof. pi: a bounded native
 * abort/waitForIdle plus an inactive independent-bash controller set
 * (`CESSATION_IDLE_TIMEOUT_MS`). claude-code: the ORIGINAL child's observed
 * `close` (live, or late after the kill deadline) with the review bridge
 * settled; an error/deadline exit stays 'unknown' until a late close.
 */
export function adapterCessationEvidence(
  handle: Pick<AgentHandle, 'cessationEvidence'>,
): 'ceased' | 'unknown' {
  try {
    return handle.cessationEvidence?.() === 'ceased' ? 'ceased' : 'unknown';
  } catch {
    return 'unknown'; // throwing evidence is unknown, never false
  }
}

/** A runtime adapter (pi today; claude-code in E3). */
export interface AgentRuntime {
  readonly id: string;
  readonly capabilities: AgentCapabilities;
  spawn(role: Role, options?: SpawnOptions): Promise<AgentHandle>;
  health(): RuntimeHealth;
  dispose(): Promise<void>;
}

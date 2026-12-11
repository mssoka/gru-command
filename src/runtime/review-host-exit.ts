import { execFile, execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import type { ProcessTable, TreeProcess } from '../worktrees/manager.js';
import type { ReviewOwnerMarker } from './registry.js';

/**
 * The dead-host proof (#464, owner ruling 2026-10-21): a review owner hosted
 * by ANOTHER process that left no durable cessation record (a crash, or a
 * round older than the record) is proven gone only when every check holds.
 * PID death alone is never enough for Claude, whose CLI child can outlive
 * its host:
 *
 * - the marker's host is gone: its pid is dead, or the process now holding
 *   it has a different start identity than the one the marker recorded (a
 *   reused pid, or this service restarted under the same pid). A marker
 *   with no identity under a live foreign pid cannot be told apart and
 *   refuses;
 * - no live process is rooted (argv or cwd) in the round's review worktree;
 * - no live process names one of the round's session ids (a Claude review
 *   CLI carries `--session-id`/`--resume <id>` in argv);
 * - no session lock of the round is held by this process, or by a live pid
 *   other than the gone host.
 *
 * Evidence that cannot be read refuses, naming the file to clear where
 * there is one; every later review request re-checks.
 */

/** What a later process knows of a review owner's sessions. */
export interface ReviewHostExitInput {
  readonly marker: ReviewOwnerMarker;
  /** The round's registered review worktree; it may already be swept. */
  readonly worktreePath: string | null;
  /** The round's registered review sessions. */
  readonly sessions: readonly { readonly agentId: string; readonly sessionFile: string | null }[];
}

/** What a passing proof checked, kept with its durable record. */
export interface ReviewHostExitEvidence {
  readonly worktreePath: string;
  readonly sessionIds: readonly string[];
  readonly sessionFiles: number;
  /** How the host was found gone. */
  readonly host: 'dead' | 'pid-reused' | 'restarted';
  /** The start identities compared (`pid-reused`, `restarted`): the one the
   * marker recorded and the one now holding the pid. */
  readonly markerIdentity?: string | null;
  readonly observedIdentity?: string | null;
}

export type ReviewHostExitResult =
  | { readonly ok: true; readonly evidence: ReviewHostExitEvidence }
  | { readonly ok: false; readonly problem: string };

export interface ReviewHostExitProbes {
  readonly pidState: (pid: number) => 'dead' | 'alive' | 'unknown';
  /** The start identity of the process now holding `pid`, or null. */
  readonly processIdentity: (pid: number) => Promise<string | null>;
  readonly processTable: () => Promise<ProcessTable>;
  /** The session directory a review session rooted at `cwd` writes to. */
  readonly sessionDir: (cwd: string) => string;
  readonly lockFileFor: (sessionFile: string) => string;
  /** Whether THIS process holds the session's lock. */
  readonly heldHere: (sessionFile: string) => boolean;
}

const SESSION_FILE = /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/u;

/** The start time in clock ticks since boot from one `/proc/<pid>/stat`
 * line: field 22, counted past the parenthesized name (which may itself hold
 * spaces or parentheses). */
export function linuxStartTicks(stat: string): string | null {
  const close = stat.lastIndexOf(')');
  if (close === -1) return null;
  const ticks = stat.slice(close + 2).split(' ')[19];
  return ticks !== undefined && /^\d+$/u.test(ticks) ? ticks : null;
}

/** Linux: the boot id and the start ticks of `/proc/<pid>/stat`. */
function linuxIdentity(pid: number): string | null {
  try {
    const ticks = linuxStartTicks(readFileSync(`/proc/${String(pid)}/stat`, 'utf8'));
    const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return ticks === null || boot === '' ? null : `linux:${boot}:${ticks}`;
  } catch {
    return null;
  }
}

/** macOS keeps a process's start as an absolute time, which `ps` prints in
 * the zone it is given: read in UTC it never moves. (The BSDs derive it
 * from a boot time a clock step adjusts, so they get no identity.) */
const PS = '/bin/ps';
const PS_START = ['-o', 'lstart=', '-p'] as const;

/** `ps`'s environment, built per call rather than at import: the service's
 * own as it is now (provider keys isolated, `[env]` supplied), in UTC. */
export function psEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, TZ: 'UTC', LC_ALL: 'C' };
}

/** A clock-free start identity for the process now holding `pid`: Linux's
 * boot id and start ticks, or macOS's UTC `ps -o lstart`. Null when it
 * cannot be read, or on any other platform. */
export async function processIdentity(pid: number): Promise<string | null> {
  if (process.platform === 'linux') return linuxIdentity(pid);
  if (process.platform !== 'darwin') return null;
  return new Promise((resolve) => {
    execFile(PS, [...PS_START, String(pid)], { encoding: 'utf8', timeout: 10_000, env: psEnvironment() }, (error, stdout) => {
      const started = error === null ? stdout.trim() : '';
      resolve(started === '' ? null : `ps:${started}`);
    });
  });
}

/** How long the synchronous read may take: this process's own, read once at
 * boot, and another process's, read while a session lock is judged and the
 * event loop waits. */
const OWN_IDENTITY_TIMEOUT_MS = 10_000;
const OTHER_IDENTITY_TIMEOUT_MS = 2_000;

/** What the synchronous read runs on (tests supply one). */
export interface IdentityHost {
  readonly platform: NodeJS.Platform;
  readonly run: typeof execFileSync;
}

/** {@link processIdentity}, read synchronously. */
function readIdentityNow(pid: number, timeoutMs: number, host: IdentityHost): string | null {
  if (host.platform === 'linux') return linuxIdentity(pid);
  if (host.platform !== 'darwin') return null;
  try {
    const started = String(host.run(PS, [...PS_START, String(pid)], { encoding: 'utf8', timeout: timeoutMs, env: psEnvironment() })).trim();
    return started === '' ? null : `ps:${started}`;
  } catch {
    return null;
  }
}

const thisHost = (): IdentityHost => ({ platform: process.platform, run: execFileSync });

let ownIdentity: string | null | undefined;

/** This process's start identity, read once, synchronously (the owner
 * marker is written where setup must not yield; the service reads it at
 * boot, so a failure is reported there). The first answer is kept for the
 * life of the process, an unreadable one included: every marker this
 * process writes then carries the same identity, or none, and is always
 * recognized as its own. */
export function thisProcessIdentity(): string | null {
  if (ownIdentity === undefined) ownIdentity = readIdentityNow(process.pid, OWN_IDENTITY_TIMEOUT_MS, thisHost());
  return ownIdentity;
}

/** The start identity of the process now holding `pid`, for a caller that
 * must not yield (a session lock is judged and taken in one step). This
 * process's own is the one it keeps. */
export function processIdentitySync(pid: number, host: IdentityHost = thisHost()): string | null {
  return pid === process.pid ? thisProcessIdentity() : readIdentityNow(pid, OTHER_IDENTITY_TIMEOUT_MS, host);
}

/** Whether THIS process hosts the marker's owner (its own adapter evidence
 * then decides, never a dead-host proof). Every marker this process writes
 * carries its own (kept) identity, so one under this pid with another
 * identity, or with none, was left by an earlier process. When this process
 * has no identity, every same-pid marker is taken as its own. */
export function hostedByThisProcess(marker: ReviewOwnerMarker, own: string | null = thisProcessIdentity()): boolean {
  return marker.pid === process.pid && (own === null || marker.hostIdentity === own);
}

/** OS liveness: EPERM still proves the pid exists. */
export function pidState(pid: number): 'dead' | 'alive' | 'unknown' {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ESRCH' ? 'dead' : code === 'EPERM' ? 'alive' : 'unknown';
  }
}

/** The first five items, and how many more there are. */
export function firstFive(items: readonly string[]): string {
  const shown = items.slice(0, 5).join(', ');
  return items.length > 5 ? `${shown} and ${String(items.length - 5)} more` : shown;
}

function named(processes: readonly TreeProcess[]): string {
  return firstFive(processes.map((entry) => `pid ${String(entry.pid)} (${entry.evidence})`));
}

type HostCheck =
  | { readonly gone: ReviewHostExitEvidence['host']; readonly observedIdentity?: string | null }
  | { readonly problem: string };

/** The marker's host is gone: dead, its pid now held by a process with
 * another start identity, or this service restarted under that pid. */
async function hostGone(marker: ReviewOwnerMarker, probes: ReviewHostExitProbes): Promise<HostCheck> {
  const pid = String(marker.pid);
  if (marker.pid === process.pid) return { gone: 'restarted', observedIdentity: thisProcessIdentity() };
  const state = probes.pidState(marker.pid);
  if (state === 'dead') return { gone: 'dead' };
  if (state === 'unknown') return { problem: `its host pid ${pid} cannot be probed` };
  if (marker.hostIdentity === undefined) {
    return { problem: `its host pid ${pid} is still running (the marker records no host identity to tell a reused pid apart); the replacement starts once it exits` };
  }
  const identity = await probes.processIdentity(marker.pid);
  if (identity === null) return { problem: `its host pid ${pid} is alive and its start identity cannot be read` };
  return identity === marker.hostIdentity
    ? { problem: `its host pid ${pid} is still running; the replacement starts once it exits` }
    : { gone: 'pid-reused', observedIdentity: identity };
}

/** Every session the round may own: its registered sessions, plus any
 * session file in their directories (a session spawned just before a crash
 * may never have been registered). */
function roundSessions(input: ReviewHostExitInput, worktreePath: string, probes: ReviewHostExitProbes):
  { readonly ids: ReadonlySet<string>; readonly files: ReadonlySet<string> } | { readonly problem: string } {
  const ids = new Set<string>();
  const files = new Set<string>();
  const dirs = new Set<string>([probes.sessionDir(worktreePath)]);
  for (const session of input.sessions) {
    if (session.agentId.trim() !== '') ids.add(session.agentId);
    if (session.sessionFile !== null) {
      files.add(session.sessionFile);
      dirs.add(dirname(session.sessionFile));
    }
  }
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return { problem: `session directory ${dir} cannot be listed (${String(error)})` };
    }
    for (const entry of entries) {
      const id = SESSION_FILE.exec(entry)?.[1];
      if (id === undefined) continue;
      ids.add(id);
      files.add(join(dir, entry));
    }
  }
  return { ids, files };
}

/** A session lock is free when absent, left by the gone host itself, or
 * left by another dead pid on this host. Only GC writes these locks, and a
 * finished review session is never reopened: a lock naming the gone host's
 * pid is that host's, unless this process holds it. */
function heldLock(sessionFile: string, host: number, probes: ReviewHostExitProbes): string | null {
  const lockFile = probes.lockFileFor(sessionFile);
  if (probes.heldHere(sessionFile)) return `session lock ${lockFile} is held by this process`;
  let holder: { host?: unknown; pid?: unknown };
  try {
    holder = JSON.parse(readFileSync(lockFile, 'utf8')) as { host?: unknown; pid?: unknown };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return `session lock ${lockFile} is unreadable (${String(error)}); remove it once no process holds it`;
  }
  if (typeof holder !== 'object' || holder === null || !Number.isSafeInteger(holder.pid) || (holder.pid as number) <= 0) {
    return `session lock ${lockFile} names no owner pid; remove it once no process holds it`;
  }
  // The host's own lock, whatever hostname it recorded: that host is gone.
  if (holder.pid === host) return null;
  if (holder.host !== hostname()) {
    return `session lock ${lockFile} is held on host ${String(holder.host)}; remove it once no process holds it`;
  }
  const state = probes.pidState(holder.pid as number);
  return state === 'dead' ? null : `session lock ${lockFile} is held by ${state} pid ${String(holder.pid)}`;
}

export async function proveReviewHostExit(input: ReviewHostExitInput, probes: ReviewHostExitProbes): Promise<ReviewHostExitResult> {
  const { marker } = input;
  if (hostedByThisProcess(marker)) {
    return { ok: false, problem: 'its host is this process, so only its own adapter evidence proves cessation' };
  }
  const host = await hostGone(marker, probes);
  if ('problem' in host) return { ok: false, problem: host.problem };
  if (input.worktreePath === null) return { ok: false, problem: `round ${marker.roundId} has no registered review worktree to check` };
  const sessions = roundSessions(input, input.worktreePath, probes);
  if ('problem' in sessions) return { ok: false, problem: sessions.problem };
  let table: ProcessTable;
  try {
    table = await probes.processTable();
  } catch (error) {
    return { ok: false, problem: `the process table cannot be listed (${String(error)})` };
  }
  if (!table.cwdsListed) return { ok: false, problem: 'the working directories of running processes cannot be listed' };
  const rooted = table.rootedIn(input.worktreePath);
  if (rooted.length > 0) {
    return { ok: false, problem: `${named(rooted)} still rooted in review worktree ${input.worktreePath}; the replacement starts once it exits` };
  }
  for (const id of sessions.ids) {
    const naming = table.naming(id);
    if (naming.length > 0) {
      return { ok: false, problem: `${named(naming)} still names review session ${id}; the replacement starts once it exits` };
    }
  }
  for (const file of sessions.files) {
    const held = heldLock(file, marker.pid, probes);
    if (held !== null) return { ok: false, problem: held };
  }
  return {
    ok: true,
    evidence: {
      worktreePath: input.worktreePath, sessionIds: [...sessions.ids].sort(), sessionFiles: sessions.files.size, host: host.gone,
      ...(host.gone === 'dead' ? {} : { markerIdentity: marker.hostIdentity ?? null, observedIdentity: host.observedIdentity ?? null }),
    },
  };
}

/** What a later process knows of a policy-refused producer (#680 M2): the
 * host facts its stop event recorded. */
export interface PolicyProducerExitInput {
  /** The runtime that hosted the refused producer when it was stopped. */
  readonly runtimeId: string | null;
  /** The GC process that recorded the stop, and its start identity. */
  readonly hostPid: number;
  readonly hostIdentity: string | null;
  /** The refused producer's session file (Claude names its id in argv). */
  readonly sessionFile: string | null;
}

/** What a passing producer-exit proof checked. */
export interface PolicyProducerExitEvidence {
  readonly runtimeId: string;
  readonly host: ReviewHostExitEvidence['host'];
  readonly markerIdentity?: string | null;
  readonly observedIdentity?: string | null;
  /** Claude only: the session id no live process names. */
  readonly sessionId?: string;
}

export type PolicyProducerExitResult =
  | { readonly ok: true; readonly evidence: PolicyProducerExitEvidence }
  | { readonly ok: false; readonly problem: string };

export type PolicyProducerExitProbes = Pick<ReviewHostExitProbes, 'pidState' | 'processIdentity' | 'processTable' | 'lockFileFor' | 'heldHere'>;

/**
 * The automatic producer-exit proof for a provider policy stop a previous
 * GC process recorded (#680 M2, following the owner's #464 ruling: a
 * dead-host proof plus a durable ceased record, never an attestation
 * endpoint). The stop's host must be gone (its pid dead, reused, or this
 * service restarted under it). A Pi producer ran inside that host, so it is
 * gone with it. A Claude CLI can outlive its host, so for Claude no live
 * process may name the session id (`--session-id`/`--resume <id>` in argv)
 * and no live pid other than the gone host may hold the session lock. Any
 * other runtime, or evidence that cannot be read, refuses.
 */
export async function provePolicyProducerExit(
  input: PolicyProducerExitInput,
  probes: PolicyProducerExitProbes,
): Promise<PolicyProducerExitResult> {
  if (!Number.isSafeInteger(input.hostPid) || input.hostPid <= 0) return { ok: false, problem: 'the stop records no host pid' };
  const marker = {
    roundId: 'policy-stop', runtimeId: input.runtimeId ?? 'unknown', pid: input.hostPid, generation: 'policy-stop',
    ...(input.hostIdentity === null ? {} : { hostIdentity: input.hostIdentity }),
  } satisfies ReviewOwnerMarker;
  if (hostedByThisProcess(marker)) {
    return { ok: false, problem: 'its host is this process, so only its own adapter evidence proves cessation' };
  }
  const host = await hostGone(marker, { ...probes, sessionDir: () => '' });
  if ('problem' in host) return { ok: false, problem: host.problem };
  const identities = host.gone === 'dead' ? {} : { markerIdentity: input.hostIdentity, observedIdentity: host.observedIdentity ?? null };
  if (input.runtimeId === 'pi') return { ok: true, evidence: { runtimeId: 'pi', host: host.gone, ...identities } };
  if (input.runtimeId !== 'claude-code') {
    return { ok: false, problem: `runtime ${input.runtimeId ?? '(unrecorded)'} has no producer-exit proof` };
  }
  const sessionId = input.sessionFile === null ? undefined : SESSION_FILE.exec(input.sessionFile)?.[1];
  if (input.sessionFile === null || sessionId === undefined) {
    return { ok: false, problem: 'the stop records no Claude session id to check running processes against' };
  }
  let table: ProcessTable;
  try {
    table = await probes.processTable();
  } catch (error) {
    return { ok: false, problem: `the process table cannot be listed (${String(error)})` };
  }
  const naming = table.naming(sessionId);
  if (naming.length > 0) return { ok: false, problem: `${named(naming)} still names Claude session ${sessionId}` };
  const held = heldLock(input.sessionFile, input.hostPid, { ...probes, sessionDir: () => '' });
  if (held !== null) return { ok: false, problem: held };
  return { ok: true, evidence: { runtimeId: 'claude-code', host: host.gone, ...identities, sessionId } };
}

/** One pass of {@link provePolicyProducerExit} over many stops: the process
 * table is listed at most once for the whole pass (its first answer, a
 * failure included, serves every Claude stop the pass checks). */
export function policyProducerExitPass(probes: PolicyProducerExitProbes): (input: PolicyProducerExitInput) => Promise<PolicyProducerExitResult> {
  let table: Promise<ProcessTable> | null = null;
  const passProbes: PolicyProducerExitProbes = { ...probes, processTable: () => (table ??= probes.processTable()) };
  return (input) => provePolicyProducerExit(input, passProbes);
}

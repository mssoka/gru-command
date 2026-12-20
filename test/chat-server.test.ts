import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { connect as netConnect, type Socket } from 'node:net';
import { randomBytes } from 'node:crypto';
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as web from '../web/src/lib/protocol.js';
import { ChatFrameLog } from '../src/chat/frame-log.js';
import {
  OWNER_MESSAGE_LABEL,
  OWNER_MESSAGE_MID_TURN_LABEL,
  GRU_WARMUP_RETRY_ATTEMPTS,
  createChatServer,
  type ChatServer,
  type ChatServerOptions,
} from '../src/chat/server.js';
import { SupervisedSlotStoppedError } from '../src/supervision/supervisor.js';
import { AWARENESS_WAKE_INSTRUCTION, type AwarenessInjection, type GruAwarenessPort } from '../src/chat/awareness.js';
import { ABOUT_BLOCK_HEADER, ABOUT_BLOCK_RULE, EXPLAINER_BLOCK_HEADER, EXPLAINER_BLOCK_RULE, resolveChatAbout } from '../src/chat/about.js';
import { parseExplainerBody, type ExplainerDocument } from '../src/explainers/explainer-doc.js';
import type { NotificationRecord } from '../src/ledger/api.js';
import { GruSessionPointer, SESSION_STATE_NAME } from '../src/chat/session-state.js';
import { CorruptSessionTreeError } from '../src/runtime/session-tree.js';
import { configPathFor, loadConfig, type GruCommandConfig } from '../src/config.js';
import { ClaudeCodeRuntime } from '../src/runtime/claude-adapter.js';
import { withFallbacks } from '../src/runtime/fallbacks.js';
import { SessionStore } from '../src/sessions/store.js';
import { thisProcessIdentity } from '../src/runtime/review-host-exit.js';
import type {
  AgentCapabilities,
  AgentHandle,
  AgentRuntime,
  AgentState,
  PromptOptions,
  RuntimeEvent,
  RuntimeEventListener,
} from '../src/runtime/types.js';

/**
 * The E4 chat server over REAL sockets (story 4). Every frame the client
 * harness receives is parsed with the WEB contract validator — any frame
 * the server emits that the frontend would reject shows up as
 * `__malformed__` and fails the exact-sequence assertions.
 */

const TOKEN = 'test-token';
/** The stubbed `claude` CLI and one recorded turn it can replay (#461). */
const CLAUDE_DOUBLE = join(import.meta.dirname, 'helpers', 'claude-double.mjs');
const RECORDED_TURN = join(import.meta.dirname, 'fixtures', 'claude-stream', 'context-usage-turn.jsonl');
const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Scriptable stub Gru session
// ---------------------------------------------------------------------------

interface StubCall {
  readonly op: 'prompt' | 'steer';
  readonly text: string;
  readonly owner: string | undefined;
}

class StubGruHandle implements AgentHandle {
  readonly role = 'gru' as const;
  readonly id: string;
  /** Vision-capable by default; the SPEC ruling 19 gate tests flip it. */
  capabilities: AgentCapabilities = {
    streaming: true,
    steer: 'native',
    resume: 'file',
    images: true,
    thinking: true,
    thinkingLevelControl: true,
    followUp: true,
  };
  sessionFile: string | null;
  readonly calls: StubCall[] = [];
  /** Deltas emitted per prompt turn. */
  deltas: readonly string[] = ['Hello', ' boss'];
  /** When set, the turn emits tool start/end around the deltas. */
  toolName: string | null = null;
  /** Hold the NEXT prompt's turn open until this resolves. */
  nextHold: Promise<void> | null = null;
  /** Times a held message or wake asked the live turn to end its background wait. */
  endBackgroundWaitCalls = 0;
  endBackgroundWait = async (): Promise<void> => { this.endBackgroundWaitCalls += 1; };
  /** The NEXT prompt rejects with this error before any event. */
  nextPromptError: string | null = null;
  /** The NEXT prompt emits a fatal runtime error mid-turn (no turn end). */
  nextFatal: string | null = null;
  /** The NEXT prompt emits a non-fatal runtime error mid-turn (turn completes). */
  nextSoftError: string | null = null;
  /** The NEXT steer rejects with this error (W2 leg). */
  nextSteerError: string | null = null;
  compactCalls = 0;
  nextCompactError: string | null = null;
  nextCompactHold: Promise<void> | null = null;
  disposeHold: Promise<void> | null = null;
  nextDisposeError: Error | null = null;
  disposalStarted = false;
  private disposalPromise: Promise<void> | null = null;
  throwOnUnsubscribe = false;
  throwHealthProbe = false;
  throwUsageProbe = false;
  throwCompactProbe = false;
  startCompactionOnNextHealth = false;
  disposed = false;
  private state: AgentState = 'idle';
  private readonly listeners = new Set<RuntimeEventListener>();

  constructor(sessionFile: string | null, id = 'stub-gru') {
    this.sessionFile = sessionFile;
    this.id = id;
  }

  async prompt(text: string, options?: PromptOptions): Promise<void> {
    this.calls.push({ op: 'prompt', text, owner: options?.owner });
    if (this.nextPromptError !== null) {
      const message = this.nextPromptError;
      this.nextPromptError = null;
      throw new Error(message);
    }
    const hold = this.nextHold;
    this.nextHold = null;
    const fatal = this.nextFatal;
    this.nextFatal = null;
    const softError = this.nextSoftError;
    this.nextSoftError = null;
    this.setState('streaming');
    this.emit({ type: 'turn_start' });
    if (this.toolName !== null) {
      this.emit({ type: 'tool_start', callId: 'c1', tool: this.toolName });
    }
    for (const delta of this.deltas) this.emit({ type: 'text_delta', delta });
    if (softError !== null) {
      this.emit({ type: 'error', error: softError, fatal: false });
    }
    if (fatal !== null) {
      this.setState('error');
      this.emit({ type: 'error', error: fatal, fatal: true });
      return; // the turn never ends (dead runtime)
    }
    if (this.toolName !== null) {
      this.emit({ type: 'tool_end', callId: 'c1', isError: false });
    }
    if (hold !== null) await hold;
    this.setState('idle');
    this.emit({ type: 'turn_end' });
  }

  async steer(text: string, options?: PromptOptions): Promise<void> {
    this.calls.push({ op: 'steer', text, owner: options?.owner });
    if (this.nextSteerError !== null) {
      const message = this.nextSteerError;
      this.nextSteerError = null;
      throw new Error(message);
    }
  }

  async followUp(_text: string, _options?: PromptOptions): Promise<void> {
    throw new Error('not used by the chat layer');
  }

  getContextUsage() {
    if (this.throwUsageProbe) throw new Error('usage probe failed');
    return this.state === 'idle'
      ? { tokens: 20, contextWindow: 100, percent: 20, source: 'provider' as const }
      : null;
  }

  async compact(): Promise<void> {
    this.compactCalls += 1;
    this.emit({ type: 'compaction_start' });
    const hold = this.nextCompactHold;
    this.nextCompactHold = null;
    if (hold !== null) await hold;
    const failure = this.nextCompactError;
    this.nextCompactError = null;
    if (failure !== null) {
      this.emit({ type: 'compaction_end', success: false, error: failure });
      throw new Error(failure);
    }
    this.emit({ type: 'compaction_end', success: true });
  }

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      if (this.throwOnUnsubscribe) throw new Error('stub unsubscribe failed');
      this.listeners.delete(listener);
    };
  }

  health() {
    if (this.throwHealthProbe) throw new Error('health probe failed');
    if (this.startCompactionOnNextHealth) {
      this.startCompactionOnNextHealth = false;
      this.emit({ type: 'compaction_start' });
    }
    return {
      state: this.state,
      lastActivity: null,
      sessionFile: this.sessionFile,
    };
  }

  canCompact = (): boolean => {
    if (this.throwCompactProbe) throw new Error('compact probe failed');
    return !this.disposed && this.state === 'idle';
  };

  dispose(): Promise<void> {
    if (this.disposalPromise !== null) return this.disposalPromise;
    this.disposalStarted = true;
    const hold = this.disposeHold;
    const failure = this.nextDisposeError;
    this.disposalPromise = (async () => {
      if (hold !== null) await hold;
      if (failure !== null) throw failure;
      this.disposed = true;
      this.setState('disposed');
    })();
    return this.disposalPromise;
  }

  /** Test hook: emit a runtime event directly (lens guards, edge shapes). */
  fire(event: RuntimeEvent): void {
    this.emit(event);
  }

  private setState(state: AgentState): void {
    this.state = state;
    this.emit({ type: 'state', state });
  }

  private emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class StubGruRuntime implements AgentRuntime {
  readonly id = 'stub-gru-runtime';
  readonly capabilities: AgentCapabilities;
  readonly handle: StubGruHandle;

  constructor(handle: StubGruHandle, steer: 'native' | 'queued') {
    this.handle = handle;
    this.capabilities = {
      streaming: true,
      steer,
      resume: 'file',
      images: false,
      thinking: true,
      thinkingLevelControl: true,
      followUp: false, // honest: the stub's followUp() throws
    };
  }

  async spawn(): Promise<AgentHandle> {
    return this.handle;
  }

  health() {
    return { state: 'ok' as const };
  }

  async dispose(): Promise<void> {}
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  readonly dir: string;
  /** Real workspace fixture (ruling 19 provenance): ws/repo-a/*. */
  readonly workspaceRoot: string;
  /** Real uploads fixture (ruling 19 provenance): <dir>/uploads. */
  readonly uploadsDir: string;
  readonly chatDir: string;
  readonly frameLog: ChatFrameLog;
  readonly chat: ChatServer;
  readonly http: HttpServer;
  readonly port: number;
  readonly handle: StubGruHandle;
  readonly spawnCalls: (string | null)[];
  readonly freshHandles: StubGruHandle[];
  readonly resumedHandles: StubGruHandle[];
  /** Structured lines the chat server logged (why it spawned, retried, etc.). */
  readonly logs: { readonly level: string; readonly msg: string; readonly fields?: Record<string, unknown> }[];
  close(): Promise<void>;
}

async function makeHarness(options: {
  readonly token?: string;
  readonly authDeadlineMs?: number;
  readonly heartbeatMs?: number;
  readonly controlTimeoutMs?: number;
  readonly steer?: 'native' | 'queued';
  readonly reuseDir?: string;
  readonly failFirstSpawn?: Error;
  readonly failFirstFreshSpawn?: Error;
  readonly failFirstPointerAdvance?: Error;
  readonly freshSpawnHold?: Promise<void>;
  readonly freshDisposeHold?: Promise<void>;
  readonly returnMismatchedOnResume?: boolean;
  readonly reuseActiveOnFresh?: boolean;
  readonly reuseActiveAliasOnFresh?: boolean;
  readonly reuseActiveHardLinkOnFresh?: boolean;
  readonly reuseActiveIdOnFresh?: boolean;
  readonly replaceDisposedOnResume?: boolean;
  readonly canAdoptFreshGru?: () => boolean;
  readonly adoptFreshGru?: (handle: AgentHandle) => Promise<void>;
  readonly canWakeGru?: () => boolean;
  readonly gruStop?: ChatServerOptions['gruStop'];
  readonly siblingUpgradePaths?: readonly string[];
  readonly awareness?: GruAwarenessPort;
  /** FOR YOU "Ask Gru": how `about` resolves (absent: refused by name). */
  readonly resolveAbout?: ChatServerOptions['resolveAbout'];
  /** Spawn-retry gate overrides: 0 disables the gate (default here so the
   * legacy single-failure tests keep retrying immediately). */
  readonly spawnBackoffBaseMs?: number;
  readonly spawnBackoffMaxMs?: number;
  /** Gru on a real runtime instead of the stub (the stub stays `h.handle`). */
  readonly spawnGru?: (resumeFile: string | null) => Promise<AgentHandle>;
  /** The runtime the harness's pointer believes it would spawn (null keeps the
   * legacy no-runtime pointer, which resumes unconditionally). */
  readonly pointerRuntime?: string | null;
} = {}): Promise<Harness> {
  const dir = options.reuseDir ?? mkdtempSync(join(tmpdir(), 'gru-command-e4-'));
  cleanupDirs.push(dir);
  const chatDir = join(dir, 'chat');
  mkdirSync(chatDir, { recursive: true });
  // The stub's session file must EXIST for the resume pointer to take it.
  const sessionsDir = join(dir, 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const sessionFile = join(sessionsDir, 'stub-gru-session.jsonl');
  writeFileSync(sessionFile, '', { flag: 'a' });

  // Ruling 19 provenance fixtures: chip paths must REALLY live under the
  // workspace root or the uploads dir (the delivery gate realpaths them).
  const workspaceRoot = join(dir, 'ws');
  const uploadsDir = join(dir, 'uploads');
  mkdirSync(join(workspaceRoot, 'repo-a'), { recursive: true });
  writeFileSync(join(workspaceRoot, 'repo-a', 'notes.md'), 'notes', 'utf-8');
  writeFileSync(join(workspaceRoot, 'repo-a', 'shot.png'), 'png', 'utf-8');
  mkdirSync(uploadsDir, { recursive: true });

  const frameLog = ChatFrameLog.load(chatDir);
  const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
  const pointer = new GruSessionPointer(
    chatDir,
    () => {},
    options.pointerRuntime === undefined ? undefined : () => options.pointerRuntime!,
  );
  if (options.failFirstPointerAdvance !== undefined) {
    const advance = pointer.advance.bind(pointer);
    let failure: Error | null = options.failFirstPointerAdvance;
    pointer.advance = (file, floor) => {
      if (failure !== null) {
        const error = failure;
        failure = null;
        throw error;
      }
      return advance(file, floor);
    };
  }
  const handle = new StubGruHandle(pointer.resumeCandidate() ?? sessionFile);
  const runtime = new StubGruRuntime(handle, options.steer ?? 'native');
  const wrapped = options.steer === 'queued' ? withFallbacks(runtime) : runtime;
  const spawnCalls: (string | null)[] = [];
  const freshHandles: StubGruHandle[] = [];
  const resumedHandles: StubGruHandle[] = [];
  let spawnFailure: Error | null = options.failFirstSpawn ?? null;
  let freshSpawnFailure: Error | null = options.failFirstFreshSpawn ?? null;
  const chat = createChatServer({
    config: {
      auth: { token: options.token ?? TOKEN },
      workspaceRoot,
      dataDir: dir,
    } as GruCommandConfig,
    frameLog,
    pointer,
    ...(options.siblingUpgradePaths !== undefined ? { siblingUpgradePaths: options.siblingUpgradePaths } : {}),
    spawnGru: (resumeFile) => {
      spawnCalls.push(resumeFile);
      if (options.spawnGru !== undefined) return options.spawnGru(resumeFile);
      if (spawnFailure !== null) {
        const error = spawnFailure;
        spawnFailure = null;
        return Promise.reject(error);
      }
      if (resumeFile !== null && options.returnMismatchedOnResume === true) {
        const mismatched = new StubGruHandle(
          join(sessionsDir, 'mismatched-resume.jsonl'),
          'mismatched-resume',
        );
        freshHandles.push(mismatched);
        return Promise.resolve(mismatched);
      }
      if (resumeFile !== null && handle.disposed && options.replaceDisposedOnResume === true) {
        const resumed = new StubGruHandle(resumeFile, `stub-resumed-${resumedHandles.length + 1}`);
        resumedHandles.push(resumed);
        return Promise.resolve(resumed);
      }
      return wrapped.spawn('gru');
    },
    spawnFreshGru: async () => {
      if (options.freshSpawnHold !== undefined) await options.freshSpawnHold;
      if (options.reuseActiveOnFresh === true) return handle;
      if (options.reuseActiveAliasOnFresh === true) {
        const alias = join(sessionsDir, 'active-session-alias.jsonl');
        symlinkSync(handle.sessionFile!, alias);
        const fresh = new StubGruHandle(alias, 'stub-aliased-active');
        freshHandles.push(fresh);
        return fresh;
      }
      if (options.reuseActiveHardLinkOnFresh === true) {
        const alias = join(sessionsDir, 'active-session-hard-link.jsonl');
        linkSync(handle.sessionFile!, alias);
        const fresh = new StubGruHandle(alias, 'stub-hard-linked-active');
        freshHandles.push(fresh);
        return fresh;
      }
      if (freshSpawnFailure !== null) {
        const error = freshSpawnFailure;
        freshSpawnFailure = null;
        throw error;
      }
      const file = join(sessionsDir, `fresh-${freshHandles.length + 1}.jsonl`);
      writeFileSync(file, '');
      const fresh = new StubGruHandle(
        file,
        options.reuseActiveIdOnFresh === true
          ? handle.id
          : `stub-fresh-${freshHandles.length + 1}`,
      );
      fresh.disposeHold = options.freshDisposeHold ?? null;
      freshHandles.push(fresh);
      return fresh;
    },
    ...(options.canAdoptFreshGru !== undefined
      ? { canAdoptFreshGru: options.canAdoptFreshGru }
      : {}),
    ...(options.adoptFreshGru !== undefined
      ? { adoptFreshGru: options.adoptFreshGru }
      : {}),
    ...(options.canWakeGru !== undefined ? { canWakeGru: options.canWakeGru } : {}),
    ...(options.gruStop !== undefined ? { gruStop: options.gruStop } : {}),
    ...(options.awareness !== undefined ? { awareness: options.awareness } : {}),
    ...(options.resolveAbout !== undefined ? { resolveAbout: options.resolveAbout } : {}),
    authDeadlineMs: options.authDeadlineMs,
    heartbeatMs: options.heartbeatMs ?? 0, // off by default; the heartbeat test opts in
    controlTimeoutMs: options.controlTimeoutMs,
    log: (level, msg, fields) => {
      logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) });
    },
    spawnBackoffBaseMs: options.spawnBackoffBaseMs ?? 0,
    spawnBackoffMaxMs: options.spawnBackoffMaxMs ?? 60_000,
  });
  const http = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  chat.attach(http);
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  const port = (http.address() as AddressInfo).port;
  return {
    dir,
    workspaceRoot,
    uploadsDir,
    chatDir,
    frameLog,
    chat,
    http,
    port,
    handle,
    spawnCalls,
    freshHandles,
    resumedHandles,
    logs,
    async close() {
      await chat.dispose();
      await new Promise<void>((resolveClose) => {
        http.closeAllConnections();
        http.close(() => resolveClose());
      });
    },
  };
}

type Received = web.ServerFrame | { readonly type: '__malformed__'; readonly raw: string };

class TestClient {
  readonly frames: Received[] = [];
  readonly closed: Promise<number>;
  private readonly socket: WebSocket;
  private epoch = 0;
  /** Older client fixtures ignore the additive ephemeral context frame. */
  private contextControls = false;

  constructor(port: number, path: string = '/ws') {
    this.socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    this.closed = new Promise((resolveClose) => {
      this.socket.on('close', (code: number) => resolveClose(code));
      // A failed handshake (e.g. refused upgrade) errors instead of
      // closing — resolve -1 so tests can await either death shape.
      this.socket.on('error', () => resolveClose(-1));
    });
    this.socket.on('message', (data: unknown) => {
      const raw = String(data);
      const parsed = web.parseServerFrame(raw) ?? { type: '__malformed__' as const, raw };
      if (parsed.type === 'context') this.epoch = parsed.epoch;
      if (parsed.type === 'context' && !this.contextControls) return;
      this.frames.push(parsed);
    });
  }

  async open(): Promise<void> {
    if (this.socket.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolveOpen, rejectOpen) => {
      this.socket.once('open', () => resolveOpen());
      this.socket.once('error', rejectOpen);
    });
  }

  sendRaw(payload: unknown): void {
    this.socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload));
  }

  auth(token: string, lastSeenSeq?: number, contextControls = false): void {
    this.contextControls = contextControls;
    this.sendRaw({
      type: 'auth',
      token,
      ...(lastSeenSeq !== undefined ? { last_seen_seq: lastSeenSeq } : {}),
    });
  }

  control(action: 'compact' | 'new_chat', requestId: string): void {
    this.sendRaw({ type: 'control', action, request_id: requestId });
  }

  send(text: string, clientMsgId: string): void {
    this.sendRaw({ type: 'user', text, client_msg_id: clientMsgId, epoch: this.epoch });
  }

  async waitFor(
    pred: (frame: Received) => boolean,
    label: string,
    timeoutMs = 5_000,
  ): Promise<Received> {
    const started = Date.now();
    for (;;) {
      const hit = this.frames.find(pred);
      if (hit !== undefined) return hit;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`waitFor(${label}) timed out; frames: ${JSON.stringify(this.frames)}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async waitForCount(count: number, timeoutMs = 5_000): Promise<void> {
    await this.waitFor(() => this.frames.length >= count, `frame count ${count}`, timeoutMs);
  }

  close(): Promise<number> {
    this.socket.close();
    return this.closed;
  }

  terminate(): Promise<number> {
    this.socket.terminate();
    return this.closed;
  }
}

const isType = (type: string) => (frame: Received) => (frame as { type: string }).type === type;

/** Poll a non-frame condition (server-side state the client can't see). */
async function pollUntil(pred: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (pred()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`pollUntil(${label}) timed out`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A masked client→server WebSocket text frame (client frames MUST be
 * masked; payloads here are small, <126 bytes). */
function maskedTextFrame(payload: string): Buffer {
  const mask = randomBytes(4);
  const data = Buffer.from(payload, 'utf-8');
  const header = Buffer.alloc(2);
  header[0] = 0x81; // FIN + text opcode
  header[1] = 0x80 | data.length; // MASK + length
  const masked = Buffer.from(data);
  for (let index = 0; index < data.length; index++) {
    masked[index] = data[index]! ^ mask[index % 4]!;
  }
  return Buffer.concat([header, mask, masked]);
}

/** A raw-socket WS client that NEVER answers pings — the heartbeat
 * terminate path exercised with a genuinely pong-blind peer. */
class PongBlindClient {
  readonly closed: Promise<void>;
  private readonly socket: Socket;
  private handshaked = false;

  constructor(port: number) {
    this.socket = netConnect(port, '127.0.0.1');
    this.closed = new Promise((resolveClose) => {
      this.socket.once('close', () => resolveClose());
    });
    this.socket.on('error', () => {
      /* terminate surfaces as close */
    });
    this.socket.on('data', (chunk: Buffer) => {
      if (!this.handshaked && chunk.toString('utf-8').includes(' 101 ')) {
        this.handshaked = true;
      }
      // After the handshake EVERYTHING is ignored — pings go unanswered.
    });
    const key = randomBytes(16).toString('base64');
    this.socket.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\n` +
        `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
  }

  /** Auth + one user message, back-to-back (the reader's broadcast is the
   * observable confirmation — this client parses nothing). */
  authAndSend(token: string, text: string, clientMsgId: string): void {
    this.socket.write(maskedTextFrame(JSON.stringify({ type: 'auth', token })));
    this.socket.write(
      maskedTextFrame(JSON.stringify({ type: 'user', text, client_msg_id: clientMsgId, epoch: 0 })),
    );
  }
}

async function authedClient(
  port: number,
  token: string = TOKEN,
  lastSeenSeq?: number,
  contextControls = false,
): Promise<TestClient> {
  const client = new TestClient(port);
  await client.open();
  client.auth(token, lastSeenSeq, contextControls);
  await client.waitFor(isType('auth_ok'), 'auth_ok');
  return client;
}

const isTurnEndFrame = (frame: Received): boolean =>
  (frame as { type: string; state?: string }).type === 'turn' &&
  (frame as { state?: string }).state === 'end';

/** Capture BEFORE the send, then await: resolves when a NEW turn end
 * arrives (replays contain old turn ends, so a naive first-match after
 * the fact returns instantly and races the delivery chain). */
function nextTurnEnd(client: TestClient): Promise<void> {
  const before = client.frames.filter(isTurnEndFrame).length;
  return client.waitFor(
    () => client.frames.filter(isTurnEndFrame).length > before,
    `turn end #${before + 1}`,
  ).then(() => undefined);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('chat server (real sockets, stub Gru)', () => {
  it('round-trip: auth, user+ack, then the live turn stream with consecutive seqs', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    expect(client.frames[0]).toEqual({ type: 'auth_ok', seq: 0 });

    const done = nextTurnEnd(client);
    client.send('hello gru', 'm1');
    await done;
    // r2 W2': the writer does NOT receive its own user frame live (the
    // client renders it locally; history restores it on replay).
    const kinds = client.frames.map((frame) => frame.type);
    expect(kinds).toEqual(['auth_ok', 'ack', 'turn', 'delta', 'delta', 'turn']);
    expect(client.frames[1]).toMatchObject({ type: 'ack', client_msg_id: 'm1', seq: 2 });
    expect(client.frames[2]).toMatchObject({ type: 'turn', state: 'start', seq: 3 });
    expect(client.frames[3]).toMatchObject({ type: 'delta', text: 'Hello', seq: 4 });
    expect(client.frames[4]).toMatchObject({ type: 'delta', text: ' boss', seq: 5 });
    expect(client.frames[5]).toMatchObject({ type: 'turn', state: 'end', seq: 6 });
    // Every frame parsed web-valid (no __malformed__) and the seqs are 1..N.
    expect(kinds).not.toContain('__malformed__');
    expect(harness.frameLog.highWaterSeq).toBe(6);
    // The user frame IS in the durable log (seq 1) for replay.
    expect(harness.frameLog.history[0]).toMatchObject({
      type: 'user',
      text: 'hello gru',
      client_msg_id: 'm1',
      seq: 1,
    });
    expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'hello gru', owner: 'chat' }]);
    await client.close();
    await harness.close();
  });

  it('streams tool activity as tool start/end frames inside the turn', async () => {
    const harness = await makeHarness();
    harness.handle.toolName = 'read';
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('use a tool', 'm1');
    await done;
    const kinds = client.frames.map((frame) => frame.type);
    expect(kinds).toEqual(['auth_ok', 'ack', 'turn', 'tool', 'delta', 'delta', 'tool', 'turn']);
    expect(client.frames[3]).toMatchObject({ type: 'tool', name: 'read', state: 'start' });
    expect(client.frames[6]).toMatchObject({ type: 'tool', name: 'read', state: 'end' });
    await client.close();
    await harness.close();
  });

  it('fresh page load: full history replay restores both sides of the conversation', async () => {
    const harness = await makeHarness();
    const first = await authedClient(harness.port);
    let done = nextTurnEnd(first);
    first.send('first message', 'm1');
    await done;
    done = nextTurnEnd(first);
    first.send('second message', 'm2');
    await done;

    const fresh = await authedClient(harness.port);
    await fresh.waitForCount(1 + harness.frameLog.highWaterSeq); // auth_ok + the whole log
    const replayed = fresh.frames.slice(1);
    expect(replayed).toEqual([...harness.frameLog.history] as web.ServerFrame[]);
    // Both sides of the conversation restored, in seq order.
    expect(replayed.filter((frame) => frame.type === 'user')).toHaveLength(2);
    await first.close();
    await fresh.close();
    await harness.close();
  });

  it('reconnect: last_seen_seq replays exactly the missed frames after auth_ok', async () => {
    const harness = await makeHarness();
    const first = await authedClient(harness.port);
    let done = nextTurnEnd(first);
    first.send('one', 'm1');
    await done;
    done = nextTurnEnd(first);
    first.send('two', 'm2');
    await done;

    const highWater = harness.frameLog.highWaterSeq;
    const reconnected = await authedClient(harness.port, TOKEN, 1);
    await reconnected.waitForCount(1 + (highWater - 1));
    expect(reconnected.frames[0]).toEqual({ type: 'auth_ok', seq: highWater });
    // Exactly the log frames with seq > 1, in order.
    const replayed = reconnected.frames.slice(1);
    expect(replayed).toEqual([...harness.frameLog.replayAfter(1)] as web.ServerFrame[]);
    expect(replayed[0]).toMatchObject({ seq: 2 });
    await first.close();
    await reconnected.close();
    await harness.close();
  });

  it('rejects a bad token and a non-auth first frame fatally, logging nothing', async () => {
    const harness = await makeHarness();

    const badToken = new TestClient(harness.port);
    await badToken.open();
    badToken.auth('wrong-token');
    const fatal1 = await badToken.waitFor(isType('error'), 'fatal error');
    expect(fatal1).toEqual({ type: 'error', message: 'unauthorized: bad token', fatal: true });
    await badToken.closed;

    const noAuth = new TestClient(harness.port);
    await noAuth.open();
    noAuth.send('skipping auth', 'm1');
    const fatal2 = await noAuth.waitFor(isType('error'), 'fatal error');
    expect(fatal2).toEqual({ type: 'error', message: 'first frame must be auth', fatal: true });
    await noAuth.closed;

    expect(harness.frameLog.highWaterSeq).toBe(0);
    expect(harness.handle.calls).toEqual([]);
    await harness.close();
  });

  it('rejects on auth timeout, and rejects every connection when no token is configured', async () => {
    const slow = await makeHarness({ authDeadlineMs: 50 });
    const idle = new TestClient(slow.port);
    await idle.open();
    const timeoutError = await idle.waitFor(isType('error'), 'auth timeout');
    expect(timeoutError).toEqual({
      type: 'error',
      message: 'auth timeout: first frame must be auth',
      fatal: true,
    });
    await idle.closed;
    await slow.close();

    const unconfigured = await makeHarness({ token: '' });
    const client = new TestClient(unconfigured.port);
    await client.open();
    client.auth(TOKEN);
    const notConfigured = await client.waitFor(isType('error'), 'not configured');
    expect(notConfigured).toMatchObject({
      type: 'error',
      fatal: true,
      message: expect.stringContaining('chat is not configured'),
    });
    await client.closed;
    await unconfigured.close();
  });

  it('malformed frames and re-auth are non-fatal, seq-logged, and the connection survives', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    client.sendRaw('this is not json');
    await client.waitForCount(2);
    expect(client.frames[1]).toMatchObject({ type: 'error', message: 'malformed frame', seq: 1 });
    client.auth(TOKEN); // a second auth while authed
    await client.waitForCount(3);
    expect(client.frames[2]).toMatchObject({
      type: 'error',
      message: 'already authenticated',
      seq: 2,
    });
    const done = nextTurnEnd(client);
    client.send('still alive', 'm1');
    await done;
    expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'still alive', owner: 'chat' }]);
    await client.close();
    await harness.close();
  });

  it('second client attaches read-only: live broadcast in, sends rejected ephemerally', async () => {
    const harness = await makeHarness();
    const writer = await authedClient(harness.port);
    const firstTurn = nextTurnEnd(writer);
    writer.send('for the readers', 'm1');
    await firstTurn;

    const reader = await authedClient(harness.port);
    await reader.waitForCount(1 + harness.frameLog.highWaterSeq); // auth_ok + full replay
    const before = harness.frameLog.highWaterSeq;
    reader.send('trying to write', 'r1');
    const rejection = await reader.waitFor(
      (frame) => frame.type === 'error',
      'read-only rejection',
    );
    expect(rejection).toEqual({ type: 'error', message: 'read-only: another client holds the pen' });
    // Ephemeral: no seq, nothing logged, nothing delivered.
    expect(rejection).not.toHaveProperty('seq');
    expect(harness.frameLog.highWaterSeq).toBe(before);
    expect(harness.handle.calls).toHaveLength(1);

    // The reader sees the writer's traffic live.
    const done = nextTurnEnd(writer);
    writer.send('another update', 'm2');
    await done;
    await reader.waitFor(
      (frame) => frame.type === 'user' && (frame as web.ReplayedUserFrame).client_msg_id === 'm2',
      'live user broadcast',
    );
    await reader.waitFor(
      (frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'end',
      'live turn end',
    );
    expect(reader.frames.length).toBeGreaterThanOrEqual(writer.frames.length - 1);
    await writer.close();
    await reader.close();
    await harness.close();
  });

  it('the pen promotes FIFO on writer disconnect: the earliest reader can then send', async () => {
    const harness = await makeHarness();
    const writer = await authedClient(harness.port);
    const readerA = await authedClient(harness.port);
    const readerB = await authedClient(harness.port);

    // While the writer lives, both readers are rejected.
    readerA.send('nope', 'ra1');
    await readerA.waitFor(isType('error'), 'rejection');
    await writer.close();

    // Earliest reader promoted — retry through the promotion race: rejected
    // attempts are ephemeral (unlogged, undelivered), and a landed attempt
    // dedups any re-send, so retrying 'ra2' is always safe.
    let promoted = false;
    for (let attempt = 0; attempt < 25 && !promoted; attempt++) {
      readerA.send('promoted', 'ra2');
      try {
        await readerA.waitFor(
          (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'ra2',
          'promoted ack',
          200,
        );
        promoted = true;
      } catch {
        /* not promoted yet */
      }
    }
    expect(promoted).toBe(true);
    readerB.send('still read-only', 'rb1');
    const rejectionB = await readerB.waitFor(isType('error'), 'second rejection');
    expect(rejectionB).toEqual({
      type: 'error',
      message: 'read-only: another client holds the pen',
    });
    // The promoted turn may already have completed during the retry loop:
    // wait for its turn end by count (readerA saw no earlier turns).
    await pollUntil(
      () => readerA.frames.filter(isTurnEndFrame).length >= 1,
      'promoted turn end',
    );
    expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'promoted', owner: 'chat' }]);
    await readerA.close();
    await readerB.close();
    await harness.close();
  });

  it('mid-turn messages are delivered as steer on a native-steer runtime', async () => {
    const harness = await makeHarness({ steer: 'native' });
    let releaseTurn!: () => void;
    harness.handle.nextHold = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    const client = await authedClient(harness.port);
    client.send('start a long turn', 'm1');
    await client.waitFor(
      (frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'start',
      'turn start',
    );
    client.send('adjust course', 'm2');
    await client.waitFor(
      (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'm2',
      'steer ack',
    );
    // The steer reached the live session WITHOUT waiting for turn end
    // (the ack precedes delivery — poll for the server-side call).
    await pollUntil(() => harness.handle.calls.length === 2, 'steer delivered');
    // The steer carries the mid-turn owner label (roles/gru.md "Owner
    // messages come first"); the idle prompt with no service block does not.
    expect(harness.handle.calls).toEqual([
      { op: 'prompt', text: 'start a long turn', owner: 'chat' },
      { op: 'steer', text: `${OWNER_MESSAGE_MID_TURN_LABEL}\nadjust course`, owner: 'chat' },
    ]);
    const done = nextTurnEnd(client);
    releaseTurn();
    await done;
    // A native steer reaches the live turn at once: no queued notice.
    expect(harness.frameLog.history.some((frame) => frame.type === 'notice')).toBe(false);
    await client.close();
    await harness.close();
  });

  it('mid-turn messages on a queued-steer runtime serialize through the fallback', async () => {
    const harness = await makeHarness({ steer: 'queued' });
    let releaseTurn!: () => void;
    harness.handle.nextHold = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    const client = await authedClient(harness.port);
    client.send('first', 'm1');
    await client.waitFor(
      (frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'start',
      'first turn start',
    );
    client.send('second', 'm2');
    // Acked immediately (never lose a typed word), delivered after the turn.
    await client.waitFor(
      (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'm2',
      'second ack',
    );
    expect(harness.handle.calls).toHaveLength(1);
    // The held message is announced under it while the first turn still
    // runs, in the web contract's exact wording (rendered beside the message).
    const queuedNotice = await client.waitFor(
      (frame) => frame.type === 'notice',
      'queued notice',
    );
    expect((queuedNotice as web.NoticeFrame).text).toBe(web.QUEUED_OWNER_MESSAGE_NOTICE);
    expect(harness.handle.calls).toHaveLength(1);
    const userAt = harness.frameLog.history.findIndex(
      (frame) => frame.type === 'user' && frame.client_msg_id === 'm2',
    );
    const noticeAt = harness.frameLog.history.findIndex((frame) => frame.type === 'notice');
    expect(userAt).toBeGreaterThan(-1);
    expect(noticeAt).toBeGreaterThan(userAt);
    releaseTurn();
    await client.waitForCount(12, 10_000); // auth_ok + two exchanges (ack+turn+delta+delta+turn each) + the notice
    expect(harness.handle.calls).toEqual([
      { op: 'prompt', text: 'first', owner: 'chat' },
      { op: 'prompt', text: `${OWNER_MESSAGE_MID_TURN_LABEL}\nsecond`, owner: 'chat' },
    ]);
    expect(client.frames.filter((frame) => frame.type === 'notice')).toHaveLength(1);
    // Two settled turns in order, no interleaving.
    const turnStates = client.frames
      .filter((frame) => frame.type === 'turn')
      .map((frame) => (frame as web.TurnFrame).state);
    expect(turnStates).toEqual(['start', 'end', 'start', 'end']);
    await client.close();
    await harness.close();
  });

  it('re-sent client_msg_id gets a fresh ack with no re-delivery and no duplicate user frame', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('only once', 'dup-1');
    await done;
    const before = harness.frameLog.highWaterSeq;

    client.send('only once', 'dup-1'); // re-send (unacked-across-drop case)
    const reAck = await client.waitFor(
      (frame) => frame.type === 'ack' &&
        (frame as web.AckFrame).client_msg_id === 'dup-1' &&
        (frame as web.AckFrame).seq === before + 1,
      're-ack',
    );
    expect(reAck).toBeDefined();
    expect(harness.handle.calls).toHaveLength(1);
    expect(
      harness.frameLog.history.filter((frame) => frame.type === 'user'),
    ).toHaveLength(1);
    await client.close();
    await harness.close();
  });

  it('a fatal runtime error mid-turn is logged WITHOUT the fatal flag (replay-safe) and settles the turn', async () => {
    const harness = await makeHarness();
    harness.handle.toolName = 'bash';
    harness.handle.nextFatal = 'the runtime exploded';
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('doomed prompt', 'm1');
    await done;
    const kinds = client.frames.map((frame) => frame.type);
    expect(kinds).toEqual(['auth_ok', 'ack', 'turn', 'tool', 'delta', 'delta', 'error', 'tool', 'turn']);
    // r1 B2: the shipped client closes on ANY fatal:true frame — live or
    // replayed. Logged runtime deaths carry seq but NEVER the flag.
    const loggedFatal = client.frames[6] as web.ErrorFrame;
    expect(loggedFatal.type).toBe('error');
    expect(loggedFatal.message).toBe('the runtime exploded');
    expect(loggedFatal.seq).toBe(7);
    expect(loggedFatal.fatal).toBeUndefined();
    expect(client.frames[7]).toMatchObject({ type: 'tool', name: 'bash', state: 'end' });
    expect(client.frames[8]).toMatchObject({ type: 'turn', state: 'end' });
    // History is settled; the session recovers for the next prompt.
    expect(harness.frameLog.hasOpenTurn).toBe(false);

    // A FRESH page load (full replay) must never hit a poison fatal frame.
    const fresh = await authedClient(harness.port);
    await fresh.waitForCount(1 + harness.frameLog.highWaterSeq);
    const poison = fresh.frames.filter(
      (frame) => (frame as web.ErrorFrame).type === 'error' && (frame as web.ErrorFrame).fatal === true,
    );
    expect(poison).toEqual([]);

    harness.handle.toolName = null;
    client.send('recovery prompt', 'm2');
    await pollUntil(() => harness.handle.calls.length === 2, 'recovery delivered');
    await client.waitForCount(14); // + ack, turn, delta, delta, turn
    expect(harness.handle.calls[1]).toEqual({ op: 'prompt', text: 'recovery prompt', owner: 'chat' });
    await client.close();
    await fresh.close();
    await harness.close();
  });

  it('a prompt rejection logs a delivery failure without settling a turn that never opened', async () => {
    const harness = await makeHarness();
    harness.handle.nextPromptError = 'model exploded';
    const client = await authedClient(harness.port);
    client.send('doomed', 'm1');
    // The failure is logged (conversation-relevant) and non-fatal.
    await client.waitFor(
      (frame) => frame.type === 'error' &&
        (frame as web.ErrorFrame).message.includes('message delivery failed: model exploded'),
      'delivery failure',
    );
    expect(client.frames.some((frame) => frame.type === 'turn')).toBe(false);
    expect(client.frames.filter((frame) => frame.type === 'error')).toHaveLength(1);
    // The log holds exactly user + ack + error — no turn boundary noise.
    expect(harness.frameLog.history.map((frame) => frame.type)).toEqual(['user', 'ack', 'error']);
    expect((client.frames.at(-1) as web.ErrorFrame).fatal).toBeUndefined();

    // Recovery: the next message delivers normally on the same session.
    const done2 = nextTurnEnd(client);
    client.send('after the failure', 'm2');
    await done2;
    expect(harness.handle.calls).toEqual([
      { op: 'prompt', text: 'doomed', owner: 'chat' },
      { op: 'prompt', text: 'after the failure', owner: 'chat' },
    ]);
    await client.close();
    await harness.close();
  });

  it('a failed frame-log append during delivery is caught, reported, and never fatal (r3 blocker)', async () => {
    const harness = await makeHarness();
    try {
      const client = await authedClient(harness.port);
      const done1 = nextTurnEnd(client);
      client.send('baseline before disk failure', 'm1');
      await done1;

      // Fail the next two non-transport appends (user/ack already landed):
      // the turn-start frame (mid-prompt) and the inner delivery-error
      // frame that follows. Before the r3 fix the second throw escaped the
      // void-ed deliver() task as an unhandled rejection — which the
      // service treats as fatal (process.exit).
      const originalAppend = harness.frameLog.append.bind(harness.frameLog);
      let remainingFailures = 2;
      (harness.frameLog as unknown as { append: typeof originalAppend }).append = (
        frame: Parameters<typeof originalAppend>[0],
      ) => {
        if (remainingFailures > 0 && frame.type !== 'user' && frame.type !== 'ack') {
          remainingFailures -= 1;
          throw new Error('simulated ENOSPC: disk full');
        }
        return originalAppend(frame);
      };

      client.send('hit the broken log', 'm2');
      const bounded = await client.waitFor(
        (frame) => frame.type === 'error' &&
          (frame as web.ErrorFrame).message.includes(
            'message delivery failed; the conversation stays usable',
          ),
        'bounded durable delivery failure',
      );
      // The backstop frame is durable (replayable), never fatal.
      expect(typeof (bounded as web.ErrorFrame).seq).toBe('number');
      expect((bounded as web.ErrorFrame).fatal).toBeUndefined();

      // The service is alive and the delivery gate recovered.
      const done3 = nextTurnEnd(client);
      client.send('still alive after ENOSPC', 'm3');
      await done3;
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('a persistently broken frame log degrades to an ephemeral error without killing the service', async () => {
    const harness = await makeHarness();
    try {
      const client = await authedClient(harness.port);
      const done1 = nextTurnEnd(client);
      client.send('baseline before persistent failure', 'm1');
      await done1;

      // Every turn/error append fails while user/ack appends still pass —
      // so the message is accepted, the delivery chain hits the failure,
      // and the outer backstop must fall back to the ephemeral channel.
      const originalAppend = harness.frameLog.append.bind(harness.frameLog);
      let sabotage = true;
      (harness.frameLog as unknown as { append: typeof originalAppend }).append = (
        frame: Parameters<typeof originalAppend>[0],
      ) => {
        if (sabotage && (frame.type === 'turn' || frame.type === 'error')) {
          throw new Error('simulated EACCES: log unwritable');
        }
        return originalAppend(frame);
      };

      client.send('hit the unwritable log', 'm2');
      const ephemeral = await client.waitFor(
        (frame) => frame.type === 'error' &&
          (frame as web.ErrorFrame).message.includes(
            'message delivery failed; the conversation stays usable',
          ),
        'ephemeral delivery failure',
      );
      expect((ephemeral as web.ErrorFrame).seq).toBeUndefined();
      expect((ephemeral as web.ErrorFrame).fatal).toBeUndefined();

      // Recovery: repair the log and the same session keeps working.
      sabotage = false;
      const done3 = nextTurnEnd(client);
      client.send('recovered after repair', 'm3');
      await done3;
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('a steer rejection mid-live-turn logs the failure but never force-settles the running turn', async () => {
    const harness = await makeHarness();
    let releaseTurn!: () => void;
    harness.handle.nextHold = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    harness.handle.nextSteerError = 'steer rejected';
    const client = await authedClient(harness.port);
    client.send('start a long turn', 'm1');
    await client.waitFor(
      (frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'start',
      'turn start',
    );
    client.send('adjust course', 'm2');
    await client.waitFor(
      (frame) => frame.type === 'error' &&
        (frame as web.ErrorFrame).message.includes('message delivery failed: steer rejected'),
      'steer failure logged',
    );
    // The runtime turn is STILL live — no settle frames may appear.
    expect(
      client.frames.some((frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'end'),
    ).toBe(false);
    expect(
      harness.frameLog.history.some((frame) => frame.type === 'tool' && frame.state === 'end'),
    ).toBe(false);

    const done = nextTurnEnd(client);
    releaseTurn();
    await done;
    // History reads: user, ack, turn start, delta, delta, then the m2
    // exchange (user, ack), the steer failure, and the real turn end —
    // nothing settled early, no deltas after a closed turn.
    const logKinds = harness.frameLog.history.map((frame) => frame.type);
    expect(logKinds).toEqual(['user', 'ack', 'turn', 'delta', 'delta', 'user', 'ack', 'error', 'turn']);
    expect(harness.frameLog.history.at(-1)).toMatchObject({ type: 'turn', state: 'end' });
    await client.close();
    await harness.close();
  });

  it('a non-fatal runtime error mid-turn is logged and the turn completes', async () => {
    const harness = await makeHarness();
    harness.handle.nextSoftError = 'soft failure';
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('tell me things', 'm1');
    await done;
    const kinds = client.frames.map((frame) => frame.type);
    expect(kinds).toEqual(['auth_ok', 'ack', 'turn', 'delta', 'delta', 'error', 'turn']);
    const soft = client.frames[5] as web.ErrorFrame;
    expect(soft.message).toBe('soft failure');
    expect(soft.fatal).toBeUndefined();
    expect(soft.seq).toBe(6);
    await client.close();
    await harness.close();
  });

  it('a duplicate turn_end event is swallowed by the open-turn guard (no dangling boundary)', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('warm up', 'm1');
    await done;
    const before = harness.frameLog.highWaterSeq;

    // Adapter misbehavior: turn ends, then a stray turn_end arrives.
    harness.handle.fire({ type: 'turn_start' });
    harness.handle.fire({ type: 'turn_end' });
    harness.handle.fire({ type: 'turn_end' }); // duplicate — must be skipped
    await pollUntil(
      () => harness.frameLog.history.filter((frame) => frame.type === 'turn').length === 4,
      'fired turn frames logged',
    );
    expect(harness.frameLog.highWaterSeq).toBe(before + 2); // start + end only
    expect(harness.frameLog.history.at(-1)).toMatchObject({ type: 'turn', state: 'end' });
    await client.close();
    await harness.close();
  });

  it('spawn failure surfaces once, closes the unacked stream; reconnect retries and succeeds', async () => {
    const harness = await makeHarness({ failFirstSpawn: new Error('model unavailable') });
    const client = await authedClient(harness.port);
    client.send('wake the brain', 'm1');
    const surfaced = await client.waitFor(
      (frame) => frame.type === 'error' && /Gru could not start: model unavailable/.test(frame.message),
      'spawn failure surfaced',
    );
    // ONE durable surface: the actionable cause + the bounded backoff policy.
    expect(surfaced).toMatchObject({ type: 'error', seq: 1 });
    // A message-driven spawn has NO automatic warmup retry behind it: the text
    // may not promise one (owner amendment #7 / S2, #9 / B4).
    expect((surfaced as web.ErrorFrame).message).toContain('Spawn retries are backed off');
    expect((surfaced as web.ErrorFrame).message).not.toContain('The service retries a failed boot start by itself');
    const notice = await client.waitFor(
      (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
      'reconciliation notice',
    );
    expect(notice).not.toHaveProperty('seq');
    expect(await client.closed).toBe(1011);
    expect(harness.handle.calls).toEqual([]);

    const retry = await authedClient(harness.port);
    const done = nextTurnEnd(retry);
    retry.send('wake the brain', 'm1');
    await done;
    expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'wake the brain', owner: 'chat' }]);
    expect(harness.spawnCalls).toEqual([null, null]); // fresh brain both times
    await retry.close();
    await harness.close();
  });

  it('a stopped Gru (#619): the warmup names the stop and its alert once and spawns nothing', async () => {
    let stop: ReturnType<NonNullable<ChatServerOptions['gruStop']>> =
      { agentId: 'gru-wall', stopReason: 'authentication_wall', notificationId: 'alert-619' };
    const harness = await makeHarness({ canWakeGru: () => false, gruStop: () => stop });
    try {
      harness.chat.warmup();
      await pollUntil(() => harness.frameLog.history.some((frame) => frame.type === 'notice'), 'stop notice');
      harness.chat.warmup();
      await new Promise((resolveTick) => setTimeout(resolveTick, 20));
      const notices = () => harness.frameLog.history.filter((frame) => frame.type === 'notice');
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toMatchObject({
        text:
          'Gru is stopped (authentication wall; alert alert-619) and will not restart on its own. ' +
          'Send Gru a message to re-arm it.',
      });
      expect(harness.frameLog.history.some((frame) => frame.type === 'error')).toBe(false);
      expect(harness.spawnCalls).toEqual([]);
      // The refusal is the stopped-Gru path, never a warmup failure: it does
      // not arm an automatic retry.
      expect(
        harness.logs.some((line) => line.msg === 'gru warmup failed — the service retries on its own'),
      ).toBe(false);
      // Another stop, with no cause or alert recorded: its own notice, which
      // names neither.
      stop = { agentId: 'gru-other', stopReason: null, notificationId: null };
      harness.chat.warmup();
      await pollUntil(() => notices().length === 2, 'second stop notice');
      expect(notices()[1]).toMatchObject({
        text: 'Gru is stopped and will not restart on its own. Send Gru a message to re-arm it.',
      });
    } finally {
      await harness.close();
    }
  });

  it('a stopped Gru (#619): a refused wake spawn is not a spawn failure, so the re-arming chat message is not backed off', async () => {
    const harness = await makeHarness({
      failFirstSpawn: new SupervisedSlotStoppedError({
        slotId: 'gru-main',
        agentId: 'gru-legacy',
        stopReason: 'authentication_wall',
        notificationId: 'alert-legacy',
        by: 'autonomous ensure',
      }),
      // A tripped gate would turn the chat message below away for a minute.
      spawnBackoffBaseMs: 60_000,
      spawnBackoffMaxMs: 60_000,
    });
    try {
      harness.chat.warmup();
      await pollUntil(() => harness.frameLog.history.some((frame) => frame.type === 'notice'), 'stop notice');
      expect(harness.frameLog.history.find((frame) => frame.type === 'notice')).toMatchObject({
        text: expect.stringContaining('Gru is stopped (authentication wall; alert alert-legacy)'),
      });
      expect(harness.frameLog.history.some((frame) => frame.type === 'error')).toBe(false);
      // The refusal's own identity ended the episode: no automatic retry was
      // armed even though this server has no `gruStop` seam (amendment #3).
      expect(harness.logs.some((line) => line.msg === 'gru warmup failed — the service retries on its own')).toBe(false);
      // The supervisor re-arms on the chat message's user-intent ensure.
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('are you back?', 'm-619');
      await done;
      expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'are you back?', owner: 'chat' }]);
      expect(harness.spawnCalls).toEqual([null, null]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('a stopped Gru (#619): a spawn failure that is not a stop refusal still backs off and says why', async () => {
    const harness = await makeHarness({
      failFirstSpawn: new Error('model unavailable'),
      gruStop: () => ({ agentId: 'gru-wall', stopReason: 'authentication_wall', notificationId: 'alert-619' }),
      spawnBackoffBaseMs: 60_000,
      spawnBackoffMaxMs: 60_000,
    });
    try {
      const client = await authedClient(harness.port);
      client.send('wake the brain', 'm-plain');
      await client.waitFor(
        (frame) => frame.type === 'error' && /Gru could not start: model unavailable/.test(frame.message),
        'spawn failure surfaced',
      );
      expect(await client.closed).toBe(1011);
      expect(harness.frameLog.history.some((frame) => frame.type === 'notice')).toBe(false);
      // The gate is armed: a reconnect inside the window is not retried.
      const retry = await authedClient(harness.port);
      retry.send('wake the brain', 'm-plain');
      await retry.waitFor(
        (frame) => frame.type === 'error' && /temporarily unavailable/.test(frame.message),
        'backoff fast-fail',
      );
      expect(harness.spawnCalls).toEqual([null]);
      await retry.close();
    } finally {
      await harness.close();
    }
  });

  it('a warmup failure that is not a stopped Gru is retried by the service and activates with no client message', async () => {
    // Restart recovery: the boot warmup hits a session lock a predecessor
    // left behind (or any other transient failure). The service retries by
    // itself; the owner does not have to send a message or open a new chat.
    const harness = await makeHarness({
      failFirstSpawn: new Error(
        'session file /tmp/stub-gru-session.jsonl is locked by pid 81834 (acquired 2026-11-14T15:04:53.098Z); ' +
          'refusing second writer — single-writer rule (SPEC ruling 1/12)',
      ),
      spawnBackoffBaseMs: 5,
      spawnBackoffMaxMs: 25,
    });
    try {
      harness.chat.warmup();
      // Generous poll bounds: the retry waits are real timers on a worker
      // shared with the rest of the suite, so a starved loop may space them
      // out; the assertion is the count and the activation, not the wall time.
      await pollUntil(() => harness.spawnCalls.length === 2, 'automatic warmup retry', 20_000);
      await pollUntil(
        () => harness.logs.some((line) => line.msg === 'gru session live'),
        'session activated by the retry',
        20_000,
      );
      expect(harness.logs.filter((line) => line.msg === 'gru warmup failed — the service retries on its own')).toHaveLength(1);
      expect(
        harness.logs.some(
          (line) => line.msg === 'gru warmup failed — automatic retries are exhausted',
        ),
      ).toBe(false);
      // No client ever connected: the activation above came from the service.
      expect(harness.spawnCalls).toEqual([null, null]);
      // The rendered chat surface tells the owner the truth: the boot failure
      // is on record, and the service retries by itself — the owner need not
      // send a message.
      const surfaced = harness.frameLog.history.find(
        (frame) => frame.type === 'error' && frame.message.startsWith('Gru could not start:'),
      );
      expect(surfaced?.type).toBe('error');
      expect((surfaced as { message?: string }).message).toContain('The service retries a failed boot start by itself');
      // Plain words, with the bound the owner can act on: how many tries and
      // the longest wait, never the name of an internal part.
      expect((surfaced as { message?: string }).message)
        .toContain('up to 3 tries in all, waiting longer between them (never more than 25 ms)');
      expect((surfaced as { message?: string }).message).not.toMatch(/spawn gate/i);
      expect((surfaced as { message?: string }).message).not.toContain('Spawn retries are backed off');
      // The activated session serves the owner's next message without a
      // third spawn; the durable failure frame replays above it.
      const client = await authedClient(harness.port);
      expect(
        client.frames.some((frame) => frame.type === 'error' && frame.message.startsWith('Gru could not start:')),
      ).toBe(true);
      const done = nextTurnEnd(client);
      client.send('are you back?', 'm-warmup-retry');
      await done;
      expect(harness.spawnCalls).toEqual([null, null]);
      expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'are you back?', owner: 'chat' }]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it.skipIf(thisProcessIdentity() === null)('a start after a lock whose recorded pid another process now holds brings the chat back with no owner action', async () => {
    // A host restart hands the old service's pid to someone else; in a
    // container it is often the new service itself, as here. The pid is
    // alive, so only its start identity says the holder is gone.
    const dataDir = mkdtempSync(join(tmpdir(), 'gru-command-warmup-lock-'));
    cleanupDirs.push(dataDir);
    const store = new SessionStore(dataDir, { log: () => {} });
    const sessionDir = store.sessionDirFor('gru', dataDir);
    mkdirSync(sessionDir, { recursive: true });
    const sessionFile = join(sessionDir, 'resumed.jsonl');
    writeFileSync(sessionFile, '{"type":"session","version":3}\n');
    const own = thisProcessIdentity()!;
    const fresh = new Date().toISOString();
    writeFileSync(store.lockFileFor(sessionFile), JSON.stringify({
      host: hostname(), pid: process.pid, bootId: 'before-the-restart', acquiredAt: fresh, heartbeatAt: fresh,
      startIdentity: own.startsWith('ps:') ? 'ps:Thu Jan  1 00:00:00 1970' : own.replace(/[0-9]+$/u, '1'),
    }));
    const harness = await makeHarness({
      spawnGru: async () => {
        store.acquireLock(sessionFile);
        return new StubGruHandle(sessionFile, 'stub-after-restart');
      },
      spawnBackoffBaseMs: 5,
      spawnBackoffMaxMs: 25,
    });
    try {
      harness.chat.warmup();
      await pollUntil(
        () => harness.logs.some((line) =>
          line.msg === 'gru session live' || line.msg === 'gru warmup failed — automatic retries are exhausted'),
        'the boot warmup to end',
        20_000,
      );
      // Live on the first attempt, with no client and no message.
      expect(harness.logs.some((line) => line.msg === 'gru session live')).toBe(true);
      expect(harness.logs.some((line) => line.msg === 'gru spawn failed')).toBe(false);
      expect(store.isHeld(sessionFile)).toBe(true);
    } finally {
      await harness.close();
      store.dispose();
    }
  });

  it('automatic warmup retries are bounded at three attempt, spaced by the gate and clamped to its cap', async () => {
    // The owner amendment's literal bound, not just the implementation's own
    // constant: a regression from three to seven must fail here.
    expect(GRU_WARMUP_RETRY_ATTEMPTS).toBe(3);
    // base 2 ms, cap 3 ms: the gate's own delays double (2 -> 4) and the cap
    // clamps the second to 3, so the logged spacing proves both halves.
    const harness = await makeHarness({
      spawnGru: () => Promise.reject(new Error('model unavailable')),
      spawnBackoffBaseMs: 2,
      spawnBackoffMaxMs: 3,
    });
    try {
      harness.chat.warmup();
      // Generous poll bound: the bounded episode is real timer waits on a
      // worker shared with the rest of the suite.
      await pollUntil(
        () => harness.logs.some((line) => line.msg === 'gru warmup failed — automatic retries are exhausted'),
        'the bounded warmup episode',
        20_000,
      );
      expect(harness.spawnCalls).toHaveLength(3);
      expect(harness.spawnCalls).toHaveLength(GRU_WARMUP_RETRY_ATTEMPTS);
      // Load-proof property only: every logged wait is positive and inside the
      // configured cap. The exact gate-derived spacing is asserted with fake
      // timers below — a millisecond-resolution wall-clock value would red
      // under load for reasons unrelated to the code (amendment #14 / S1).
      const spacing = harness.logs
        .filter((line) => line.msg === 'gru warmup failed — the service retries on its own')
        .map((line) => line.fields?.['next_attempt_in_ms']);
      expect(spacing).toHaveLength(2);
      for (const wait of spacing) {
        expect(typeof wait).toBe('number');
        expect(wait).toBeGreaterThan(0);
        expect(wait).toBeLessThanOrEqual(3);
      }
      // A quiet window: the episode is over, not an endless retry loop.
      await new Promise((resolveTick) => setTimeout(resolveTick, 150));
      expect(harness.spawnCalls).toHaveLength(3);
      expect(
        harness.logs.filter((line) => line.msg === 'gru warmup failed — automatic retries are exhausted'),
      ).toHaveLength(1);
      expect(harness.logs.some((line) => line.msg === 'gru session live')).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('the warmup retry timer is disposed in every end state: success, refusal, and service shutdown (amendment #5)', async () => {
    // No sockets: the timer itself is the subject. Only setTimeout is faked,
    // so the server's real disposal path (nextTick/setImmediate) still runs.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-warmup-timers-'));
    cleanupDirs.push(dir);
    mkdirSync(join(dir, 'chat'), { recursive: true });
    const chatDir = join(dir, 'chat');
    const makeServer = (spawn: (resumeFile: string | null) => Promise<StubGruHandle>): ChatServer => {
      return createChatServer({
        config: { auth: { token: TOKEN }, workspaceRoot: dir, dataDir: dir } as GruCommandConfig,
        frameLog: ChatFrameLog.load(chatDir),
        pointer: new GruSessionPointer(chatDir, () => {}),
        spawnGru: spawn,
        spawnFreshGru: async () => { throw new Error('unused'); },
        spawnBackoffBaseMs: 60_000,
        spawnBackoffMaxMs: 60_000,
      });
    };
    const settle = async (): Promise<void> => {
      await new Promise((resolveTick) => { setImmediate(resolveTick); });
    };
    try {
      // End state 1: the episode is refused (a stopped Gru) — no timer stays.
      let refusedCalls = 0;
      const refused = makeServer(() => {
        refusedCalls += 1;
        return Promise.reject(new SupervisedSlotStoppedError({
          slotId: 'gru-main', agentId: 'gru-stopped', stopReason: 'authentication_wall', notificationId: 'alert-1', by: 'autonomous ensure',
        }));
      });
      refused.warmup();
      await settle();
      expect(refusedCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
      await refused.dispose();

      // End state 2: the retry succeeds — the timer it consumed leaves none.
      const sessionFile = join(chatDir, 'retried-session.jsonl');
      writeFileSync(sessionFile, '', { flag: 'a' });
      let retryCalls = 0;
      const retried = makeServer(() => {
        retryCalls += 1;
        if (retryCalls === 1) return Promise.reject(new Error('model unavailable'));
        return Promise.resolve(new StubGruHandle(sessionFile, 'stub-retried'));
      });
      retried.warmup();
      await settle();
      expect(retryCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(1); // the pending retry
      // The APPLIED timer is the gate's cooldown (60 s here): one millisecond
      // short of it nothing fires, so a changed gate cannot pass on log text.
      await vi.advanceTimersByTimeAsync(59_999);
      expect(retryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(retryCalls).toBe(2);
      expect(vi.getTimerCount()).toBe(0); // the episode ended with no timer
      await retried.dispose();

      // End state 2c: the APPLIED spacing follows the gate and its cap
      // deterministically (fake clock): base 2 ms doubles to 4, capped at 3.
      let spacingCalls = 0;
      const spacingWaits: unknown[] = [];
      const spaced = createChatServer({
        log: (_level, msg, fields) => {
          if (msg === 'gru warmup failed — the service retries on its own') spacingWaits.push(fields?.['next_attempt_in_ms']);
        },
        config: { auth: { token: TOKEN }, workspaceRoot: dir, dataDir: dir } as GruCommandConfig,
        frameLog: ChatFrameLog.load(chatDir),
        pointer: new GruSessionPointer(chatDir, () => {}),
        spawnGru: () => {
          spacingCalls += 1;
          return Promise.reject(new Error('model unavailable'));
        },
        spawnFreshGru: async () => { throw new Error('unused'); },
        spawnBackoffBaseMs: 2,
        spawnBackoffMaxMs: 3,
      });
      spaced.warmup();
      await settle();
      expect(spacingCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(spacingCalls).toBe(1); // the first applied wait is the 2 ms base
      await vi.advanceTimersByTimeAsync(1);
      expect(spacingCalls).toBe(2);
      await vi.advanceTimersByTimeAsync(2);
      expect(spacingCalls).toBe(2); // the second applied wait is the 3 ms cap
      await vi.advanceTimersByTimeAsync(1);
      expect(spacingCalls).toBe(3);
      // Each wait it chose is the gate's own, so no retry wakes early only to
      // be turned away. (The clock is faked, so the values are exact.)
      expect(spacingWaits).toEqual([2, 3]);
      await spaced.dispose();

      // End state 2b: the applied timer is CLAMPED to the gate's cap.
      let clampCalls = 0;
      const clamped = createChatServer({
        config: { auth: { token: TOKEN }, workspaceRoot: dir, dataDir: dir } as GruCommandConfig,
        frameLog: ChatFrameLog.load(chatDir),
        pointer: new GruSessionPointer(chatDir, () => {}),
        spawnGru: () => {
          clampCalls += 1;
          return Promise.reject(new Error('model unavailable'));
        },
        spawnFreshGru: async () => { throw new Error('unused'); },
        spawnBackoffBaseMs: 60_000,
        spawnBackoffMaxMs: 5,
      });
      clamped.warmup();
      await settle();
      expect(clampCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(4);
      expect(clampCalls).toBe(1); // a 60 s wait would never have fired
      await vi.advanceTimersByTimeAsync(1);
      expect(clampCalls).toBe(2); // the applied wait was the 5 ms cap
      await clamped.dispose();

      // End state 3: service shutdown clears a still-pending retry.
      let shutdownCalls = 0;
      const shutdown = makeServer(() => {
        shutdownCalls += 1;
        return Promise.reject(new Error('model unavailable'));
      });
      shutdown.warmup();
      await settle();
      expect(shutdownCalls).toBe(1);
      expect(vi.getTimerCount()).toBe(1);
      await shutdown.dispose();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(shutdownCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a persistently broken spawn backs off: a reconnect within the window does not retry it', async () => {
    // The 2026-09-22 07:30 shape: a client reconnect flushes the unacked
    // word, the spawn fails, the server closes for no-ack recovery — and
    // the next reconnect repeats it ~per second. With the bounded gate the
    // reconnect is fast-rejected (no spawn, no close) until the window
    // expires; one durable error names the cause.
    const harness = await makeHarness({
      failFirstSpawn: new Error('unknown model "deepseek/deepseek-flash"'),
      // Long enough that the reconnect + resend below lands INSIDE the
      // window even on a loaded machine; the post-window wait outlasts it.
      spawnBackoffBaseMs: 500,
      spawnBackoffMaxMs: 500,
    });
    const client = await authedClient(harness.port);
    client.send('wake the brain', 'm1');
    await client.waitFor(
      (frame) => frame.type === 'error' && /Gru could not start/.test(frame.message),
      'spawn failure surfaced',
    );
    expect(await client.closed).toBe(1011);
    expect(harness.spawnCalls).toEqual([null]);

    // Reconnect + resend INSIDE the window: no second spawn attempt, no
    // socket close, and the word stays unacked for a later attempt.
    const retry = await authedClient(harness.port);
    retry.send('wake the brain', 'm1');
    await retry.waitFor(
      // The full-history replay ALSO carries the durable "backed off"
      // error, so match the ephemeral fast-fail text specifically.
      (frame) => frame.type === 'error' && /temporarily unavailable/.test(frame.message),
      'backoff fast-fail',
    );
    expect(harness.spawnCalls).toEqual([null]);
    expect(retry.frames.some((frame) => frame.type === 'ack')).toBe(false);
    // ONE durable surface for the whole failure episode; the fast-fail is
    // ephemeral (never written to history).
    expect(harness.frameLog.history.filter((frame) => frame.type === 'error')).toHaveLength(1);

    // After the window: the next word takes a genuinely new attempt, which
    // succeeds (failFirstSpawn consumed) — bounded, not wedged. The gate's
    // clock started at the first failure (before the fast-fail arrived),
    // so 800 ms comfortably outlasts the 500 ms window.
    await new Promise((resolveWait) => setTimeout(resolveWait, 800));
    const done = nextTurnEnd(retry);
    retry.send('wake the brain now', 'm2');
    await done;
    expect(harness.spawnCalls).toEqual([null, null]);
    expect(
      retry.frames.some((frame) => frame.type === 'ack' && frame.client_msg_id === 'm2'),
    ).toBe(true);
    await retry.close();
    await harness.close();
  });

  it('an unusable resume boundary mints one fresh session instead of backing off (D2)', async () => {
    const first = await makeHarness();
    const client = await authedClient(first.port);
    client.send('record the boundary', 'boundary-1');
    await pollUntil(() => first.handle.calls.length === 1, 'first delivery');
    await client.close();
    await first.close();
    const prior = new GruSessionPointer(first.chatDir).current()!;
    expect(prior.sessionFile).toBe(first.handle.sessionFile);

    const freshFile = join(first.dir, 'sessions', 'fresh-after-unusable.jsonl');
    writeFileSync(freshFile, '');
    const fresh = new StubGruHandle(freshFile, 'stub-fresh-after-unusable');
    const second = await makeHarness({
      reuseDir: first.dir,
      spawnGru: (resumeFile) =>
        resumeFile === null
          ? Promise.resolve(fresh)
          : Promise.reject(new CorruptSessionTreeError(resumeFile, 'aa000001', 'duplicate-id')),
    });
    try {
      const retry = await authedClient(second.port);
      retry.send('carry on', 'after-unusable');
      // The repair advances the boundary, so the in-flight word has no ack:
      // the socket closes and the persisted outbox replays under the new
      // epoch — the same contract the vanished-session repair already pins.
      await retry.waitFor(
        (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
        'boundary change rejects the in-flight word',
      );
      expect(await retry.closed).toBe(1011);
      await retry.close();

      // Exactly one resume attempt, then exactly one fresh mint.
      expect(second.spawnCalls).toEqual([prior.sessionFile, null]);
      const state = new GruSessionPointer(second.chatDir).current()!;
      expect(state.sessionFile).toBe(freshFile);
      // The replacement boundary is durable: epoch advanced, floor lifted.
      expect(state.epoch).toBe(prior.epoch + 1);
      expect(state.replayFloorSeq).toBeGreaterThan(prior.replayFloorSeq);
      // ONE durable surface naming the cause, and no retry-gate failure.
      const adopting = second.frameLog.history.filter(
        (frame) => frame.type === 'notice' && /could not adopt/.test(frame.text),
      );
      expect(adopting).toHaveLength(1);
      // The notice must live ABOVE the floor the repair lifted: a client that
      // reconnects replays it beside the fresh session, never a bare chat.
      const notice = adopting[0]!;
      const noticeSeq = (notice as { readonly seq?: number }).seq;
      expect(noticeSeq).toBeGreaterThan(state.replayFloorSeq);
      expect(
        second.frameLog.history.some(
          (frame) => frame.type === 'error' && /could not start|temporarily unavailable/.test(frame.message),
        ),
      ).toBe(false);

      // The replay lands on the fresh session, and no backoff window stands
      // between the operator's next word and the brain that is already live.
      const resumedClient = await authedClient(second.port);
      // The replayed history carries the cause, not just the fresh session.
      await resumedClient.waitFor(
        (frame) => frame.type === 'notice' && /could not adopt/.test(frame.text),
        'the repair notice survives replay',
      );
      resumedClient.send('carry on', 'after-unusable');
      await pollUntil(
        () => fresh.calls.some((call) => call.text === 'carry on'),
        'delivery to the fresh session',
      );
      resumedClient.send('and again', 'after-unusable-2');
      await pollUntil(
        () => fresh.calls.some((call) => call.text === 'and again'),
        'second delivery without backoff',
      );
      expect(second.spawnCalls).toEqual([prior.sessionFile, null]);
      await resumedClient.close();
    } finally {
      await second.close();
    }
  });

  it('a failed fresh retry never re-projects the refused transcript, and the notice lands when it can (D2)', async () => {
    const first = await makeHarness();
    const client = await authedClient(first.port);
    client.send('record the boundary', 'boundary-retry-1');
    await pollUntil(() => first.handle.calls.length === 1, 'first delivery');
    await client.close();
    await first.close();
    const prior = new GruSessionPointer(first.chatDir).current()!;

    const freshFile = join(first.dir, 'sessions', 'fresh-after-failed-retry.jsonl');
    writeFileSync(freshFile, '');
    const fresh = new StubGruHandle(freshFile, 'stub-fresh-after-failed-retry');
    let freshAttempts = 0;
    const second = await makeHarness({
      reuseDir: first.dir,
      spawnGru: (resumeFile) => {
        if (resumeFile !== null) {
          return Promise.reject(new CorruptSessionTreeError(resumeFile, 'aa000001', 'duplicate-id'));
        }
        freshAttempts += 1;
        if (freshAttempts === 1) return Promise.reject(new Error('fresh spawn unavailable'));
        return Promise.resolve(fresh);
      },
    });
    try {
      const firstTry = await authedClient(second.port);
      firstTry.send('carry on', 'after-failed-retry-1');
      await firstTry.waitFor(
        (frame) => frame.type === 'error' && /Gru could not start/.test(frame.message),
        'the failed repair surfaces as a spawn failure',
      );
      await firstTry.close();
      // No notice is claimed for a repair that never happened.
      expect(
        second.frameLog.history.some(
          (frame) => frame.type === 'notice' && /could not adopt/.test(frame.text),
        ),
      ).toBe(false);

      // The refused transcript is remembered: the next attempt goes STRAIGHT
      // to the fresh mint instead of re-opening (and re-parsing) it.
      const secondTry = await authedClient(second.port);
      secondTry.send('carry on now', 'after-failed-retry-2');
      await pollUntil(
        () => fresh.calls.some((call) => call.text === 'carry on now'),
        'delivery after the recovered retry',
      );
      expect(second.spawnCalls).toEqual([prior.sessionFile, null, null]);
      const state = new GruSessionPointer(second.chatDir).current()!;
      expect(state.sessionFile).toBe(freshFile);
      expect(state.epoch).toBe(prior.epoch + 1);
      // The deferred notice is published once the replacement is real, above
      // its floor so a reconnect still learns why the chat restarted.
      const adopting = second.frameLog.history.filter(
        (frame) => frame.type === 'notice' && /could not adopt/.test(frame.text),
      );
      expect(adopting).toHaveLength(1);
      expect((adopting[0] as { readonly seq?: number }).seq).toBeGreaterThan(state.replayFloorSeq);
      await secondTry.close();
    } finally {
      await second.close();
    }
  });

  it('a pointer recorded under another runtime replaces the boundary with a notice (D1-C)', async () => {
    const first = await makeHarness({ pointerRuntime: 'claude-code' });
    const client = await authedClient(first.port);
    client.send('record the boundary', 'boundary-mismatch-1');
    await pollUntil(() => first.handle.calls.length === 1, 'first delivery');
    await client.close();
    await first.close();
    const prior = new GruSessionPointer(first.chatDir).current()!;
    expect(prior.runtime).toBe('claude-code');

    // Same install, runtime switched: the pointer must refuse its own file
    // before the spawner ever sees the path, and the chat must say so.
    const second = await makeHarness({ reuseDir: first.dir, pointerRuntime: 'pi' });
    try {
      const retry = await authedClient(second.port);
      retry.send('carry on', 'after-runtime-switch');
      await retry.waitFor(
        (frame) => frame.type === 'notice' && /different runtime/.test(frame.text),
        'the runtime switch is explained in chat',
      );
      expect(second.spawnCalls).toEqual([null]);
      const state = new GruSessionPointer(second.chatDir).current()!;
      expect(state.epoch).toBe(prior.epoch + 1);
      expect(state.runtime).toBe('pi');
      await retry.close();
    } finally {
      await second.close();
    }
  });

  it('dispose closes clients with 1001 and refuses later upgrades (no zombies)', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const gone = client.closed;
    await harness.chat.dispose(); // detach the upgrade handler + close clients
    // The going-away code lets the UI queue before the runtime turns die.
    await expect(gone).resolves.toBe(1001);

    const zombie = new TestClient(harness.port);
    // With no 'upgrade' listener the HTTP server closes the connection:
    // the client dies without ever reaching auth (no frames, no hang).
    const code = await Promise.race([
      zombie.closed,
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error('zombie connection lingered')), 3_000),
      ),
    ]);
    expect(typeof code).toBe('number');
    expect(zombie.frames).toEqual([]);
    await new Promise<void>((resolveClose) => {
      harness.http.closeAllConnections();
      harness.http.close(() => resolveClose());
    });
  });

  it('E6: declared sibling upgrade paths pass through (unclaimed paths still die)', async () => {
    const harness = await makeHarness({ siblingUpgradePaths: ['/board/ws'] } as never);
    // A sibling wss claims the passed-through path on the same server.
    const { WebSocketServer: WSS } = await import('ws');
    const boardWss = new WSS({ noServer: true });
    const boardConnected = new Promise<void>((resolveConnect) => {
      boardWss.on('connection', () => resolveConnect());
    });
    harness.http.on('upgrade', (request, socket, head) => {
      if (new URL(request.url ?? '/', 'http://localhost').pathname === '/board/ws') {
        boardWss.handleUpgrade(request, socket, head, (ws) => boardWss.emit('connection', ws, request));
      }
    });
    const board = new TestClient(harness.port, '/board/ws');
    await board.open();
    await boardConnected; // passed through, not destroyed
    // Unclaimed non-sibling paths still die (standalone semantics kept).
    const stray = new TestClient(harness.port, '/nope');
    const code = await Promise.race([
      stray.closed,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error('stray lingered')), 3_000)),
    ]);
    expect(typeof code).toBe('number');
    await board.close();
    boardWss.close();
    await harness.close();
  });

  it('upgrade requests to a non-/ws path are destroyed without any frames', async () => {
    const harness = await makeHarness();
    const stray = new TestClient(harness.port, '/nope');
    const code = await Promise.race([
      stray.closed,
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error('stray connection lingered')), 3_000),
      ),
    ]);
    expect(typeof code).toBe('number');
    expect(stray.frames).toEqual([]);
    expect(harness.frameLog.highWaterSeq).toBe(0);
    await harness.close();
  });

  it('pre-auth malformed frames are ephemeral: client-visible, never written to the durable log', async () => {
    const harness = await makeHarness();
    const client = new TestClient(harness.port);
    await client.open();
    client.sendRaw('garbage before auth');
    const notice = await client.waitFor(isType('error'), 'ephemeral notice');
    expect(notice).toEqual({ type: 'error', message: 'malformed frame' });
    expect(notice).not.toHaveProperty('seq');
    // The connection survives and can still authenticate.
    client.auth(TOKEN);
    await client.waitFor(isType('auth_ok'), 'auth_ok');
    // Nothing was logged by the unauthenticated socket.
    expect(harness.frameLog.highWaterSeq).toBe(0);
    await client.close();
    await harness.close();
  });

  it('a corrupt resume pointer surfaces as a spawn failure and never wedges the spawn gate', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('first', 'm1');
    await done;
    expect(harness.spawnCalls).toEqual([null]);

    // The session dies (crash) AND the pointer is corrupt: the next spawn
    // must fail per-send (naming the pointer), not wedge the gate forever.
    harness.handle.fire({ type: 'state', state: 'disposed' });
    writeFileSync(join(harness.chatDir, SESSION_STATE_NAME), '{"sessionFile":', 'utf-8');
    client.send('second', 'm2');
    const failure = await client.waitFor(
      (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
      'spawn failure surfaced',
    );
    expect((failure as web.ErrorFrame).message).toContain('could not be reconciled');
    expect(await client.closed).toBe(1011);

    // Repair (remove the corrupt pointer): the gate must be free — a
    // reconnect can retry the same unacked word without restarting service.
    rmSync(join(harness.chatDir, SESSION_STATE_NAME));
    const retry = await authedClient(harness.port);
    const done3 = nextTurnEnd(retry);
    retry.send('third', 'm3');
    await done3;
    expect(harness.handle.calls.map((call) => call.text)).toEqual(['first', 'third']);
    expect(harness.spawnCalls).toEqual([null, null]); // fresh brain after repair
    await retry.close();
    await harness.close();
  });

  it('heartbeat: a pong-suppressed writer is terminated and the pen promotes to the ponging reader', async () => {
    const harness = await makeHarness({ heartbeatMs: 40 });
    // A raw WS client that NEVER answers pings — and holds the pen first.
    const blind = new PongBlindClient(harness.port);
    blind.authAndSend(TOKEN, 'hello from the blind writer', 'blind-m1');
    const reader = await authedClient(harness.port);
    await reader.waitFor(
      (frame) => frame.type === 'user' && (frame as web.ReplayedUserFrame).client_msg_id === 'blind-m1',
      'reader saw the blind writer traffic',
    );
    reader.send('trying while blind holds pen', 'r1');
    await reader.waitFor(isType('error'), 'read-only while blind lives');

    // The blind writer misses pongs → terminated → the reader is promoted.
    await blind.closed;
    let promoted = false;
    for (let attempt = 0; attempt < 25 && !promoted; attempt++) {
      reader.send('promoted after heartbeat', 'r2');
      try {
        await reader.waitFor(
          (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'r2',
          'promoted ack',
          200,
        );
        promoted = true;
      } catch {
        /* not promoted yet */
      }
    }
    expect(promoted).toBe(true);
    const done = nextTurnEnd(reader);
    reader.send('now streaming', 'r3');
    await done;
    // The ponging reader survived every heartbeat interval throughout.
    expect(reader.frames.filter((frame) => frame.type === 'delta').length).toBeGreaterThanOrEqual(4);
    await reader.close();
    await harness.close();
  });

  it('oversized frames (past the 64 KiB cap) are refused with close 1009', async () => {
    const harness = await makeHarness();
    const client = new TestClient(harness.port);
    await client.open();
    client.sendRaw('x'.repeat(70 * 1024));
    const code = await Promise.race([
      client.closed,
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error('oversize frame not refused')), 3_000),
      ),
    ]);
    expect(code).toBe(1009);
    expect(client.frames).toEqual([]);
    expect(harness.frameLog.highWaterSeq).toBe(0);
    await new Promise<void>((resolveClose) => {
      harness.http.closeAllConnections();
      harness.http.close(() => resolveClose());
    });
  });

  it('runtime-supplied empty strings are clamped before persisting (reload never bricks)', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const done = nextTurnEnd(client);
    client.send('degenerate adapter', 'm1');
    await done;

    // r2 B2'': an adapter emitting '' must not write a frame load()
    // rejects — clamp first, brick never.
    harness.handle.fire({ type: 'error', error: '', fatal: false });
    harness.handle.fire({ type: 'tool_start', callId: 'empty', tool: '' });
    harness.handle.fire({ type: 'tool_end', callId: 'empty', isError: false });
    await pollUntil(
      () => harness.frameLog.history.some((frame) => frame.type === 'tool' && frame.name === 'unknown'),
      'clamped tool frames',
    );
    const clampedError = harness.frameLog.history.find(
      (frame) => frame.type === 'error' && frame.message === 'unknown runtime error',
    );
    expect(clampedError).toBeDefined();
    // The persisted log reloads clean — the durability invariant holds.
    const reloaded = ChatFrameLog.load(harness.chatDir);
    expect(reloaded.highWaterSeq).toBe(harness.frameLog.highWaterSeq);
    await client.close();
    await harness.close();
  });

  it('a disposal mid-turn settles the open turn immediately (no dangling boundary)', async () => {
    const harness = await makeHarness();
    let releaseTurn!: () => void;
    harness.handle.nextHold = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    const client = await authedClient(harness.port, TOKEN, undefined, true);
    client.send('turn that outlives the session', 'm1');
    await client.waitFor(
      (frame) => frame.type === 'turn' && (frame as web.TurnFrame).state === 'start',
      'turn start',
    );
    expect(harness.frameLog.hasOpenTurn).toBe(true);

    harness.handle.throwOnUnsubscribe = true;
    harness.handle.fire({ type: 'state', state: 'disposed' });
    await pollUntil(() => !harness.frameLog.hasOpenTurn, 'settled on disposal');
    expect(harness.frameLog.history.at(-1)).toMatchObject({ type: 'turn', state: 'end' });
    expect(
      client.frames.some(
        (frame) => frame.type === 'context' && frame.session_active === false,
      ),
    ).toBe(true);
    releaseTurn(); // the leaked stub turn ends into no listeners
    await client.close();
    await harness.close();
  });

  it('rejects and disposes a resume spawn that returns a different session file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-resume-mismatch-'));
    cleanupDirs.push(dir);
    const first = await makeHarness({ reuseDir: dir });
    let pointerBefore: ReturnType<GruSessionPointer['current']> = null;
    try {
      const client = await authedClient(first.port);
      client.send('establish resume identity', 'resume-identity-before');
      await client.waitFor(isTurnEndFrame, 'establish resume identity');
      pointerBefore = new GruSessionPointer(first.chatDir).current();
      await client.close();
    } finally {
      await first.close();
    }

    const restarted = await makeHarness({ reuseDir: dir, returnMismatchedOnResume: true });
    try {
      const client = await authedClient(restarted.port);
      client.send('must not switch brains', 'resume-identity-after');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
          'resume identity rejection',
        ),
      ).toBeDefined();
      expect(new GruSessionPointer(restarted.chatDir).current()).toEqual(pointerBefore);
      expect(restarted.freshHandles[0]?.disposed).toBe(true);
      await client.close();
    } finally {
      await restarted.close();
    }
  });

  it('service restart: seq and history continue, an open turn boot-settles, the same Gru resumes', async () => {
    const first = await makeHarness();
    const clientA = await authedClient(first.port);
    const doneA = nextTurnEnd(clientA);
    clientA.send('before the restart', 'm1');
    await doneA;
    // Leave a turn OPEN (held) to simulate a mid-turn process death.
    let releaseTurn!: () => void;
    first.handle.nextHold = new Promise((resolve) => {
      releaseTurn = resolve;
    });
    clientA.send('interrupted', 'm2');
    await clientA.waitFor(
      (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'm2',
      'second ack',
    );
    const recordedSession = first.handle.sessionFile;
    const seqAtDeath = first.frameLog.highWaterSeq;
    await first.close(); // chat dispose: clients get 1001; the turn never ends
    releaseTurn(); // let the leaked prompt settle quietly (unsubscribed)

    // "Restart": fresh chat server over the same dirs.
    const second = await makeHarness({ reuseDir: first.dir });
    // Boot settled the open turn.
    expect(second.frameLog.highWaterSeq).toBe(seqAtDeath + 1);
    expect(second.frameLog.hasOpenTurn).toBe(false);
    expect(second.frameLog.history.at(-1)).toEqual({
      type: 'turn',
      state: 'end',
      seq: seqAtDeath + 1,
    });

    const clientB = await authedClient(second.port);
    // Full replay: everything from before the restart, including the settle.
    await clientB.waitForCount(1 + second.frameLog.highWaterSeq);
    expect(clientB.frames.slice(1)).toEqual([...second.frameLog.history] as web.ServerFrame[]);

    // New traffic continues the seq, and the spawn RESUMED the same session.
    const doneB = nextTurnEnd(clientB);
    clientB.send('after the restart', 'm3');
    await doneB;
    expect(second.spawnCalls).toEqual([recordedSession]);
    const lastAck = clientB.frames.find(
      (frame) => frame.type === 'ack' && (frame as web.AckFrame).client_msg_id === 'm3',
    );
    expect(lastAck).toMatchObject({ seq: seqAtDeath + 3 }); // user, then ack
    await clientB.close();
    await second.close();
  });
});

describe('chat server — failed control outcomes are durable (GH-105)', () => {
  it('logs a failed compact as a replayable notice while the requester keeps its immediate result', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port);
      writer.send('establish', 'establish-g8');
      await writer.waitFor(isTurnEndFrame, 'established turn');
      h.handle.nextCompactError = 'provider failure: quota exhausted';
      writer.control('compact', 'failed-compact-g8');
      const result = await writer.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'failed-compact-g8',
        'compact failure result',
      );
      expect(result).toMatchObject({ ok: false, code: 'failed' });
      await pollUntil(
        () => h.frameLog.history.some((frame) => frame.type === 'notice'),
        'logged failed-control notice',
      );
      const logged = h.frameLog.history.find((frame) => frame.type === 'notice') as { text: string };
      expect(logged.text).toBe('⚠️ compact context failed: provider failure: quota exhausted');
      // Reload / full replay rebuilds it from the durable log.
      const replay = await authedClient(h.port);
      await replay.waitForCount(1 + h.frameLog.highWaterSeq);
      expect(replay.frames.some((f) => f.type === 'notice' && String((f as { text?: string }).text).includes('compact context failed'))).toBe(true);
      // The result itself stays ephemeral (never replayed).
      expect(replay.frames.some((f) => f.type === 'control_result')).toBe(false);
      await writer.close();
      await replay.close();
    } finally {
      await h.close();
    }
  });
});

describe('chat server — supervision integration (E7)', () => {
  it('surfaceNotice logs + broadcasts a notice frame the web validator accepts', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    const before = harness.frameLog.highWaterSeq;
    harness.chat.surfaceNotice('⚠ Action required: breaker tripped');
    await client.waitForCount(1 + harness.frameLog.highWaterSeq);
    const notice = client.frames.find((f) => f.type === 'notice');
    expect(notice).toMatchObject({ type: 'notice', text: '⚠ Action required: breaker tripped', seq: before + 1 });
    expect(harness.frameLog.history.at(-1)).toMatchObject({ type: 'notice' });
    // A reconnect replays the notice (durable frame).
    const clientB = await authedClient(harness.port);
    await clientB.waitForCount(1 + harness.frameLog.highWaterSeq);
    expect(clientB.frames.some((f) => f.type === 'notice')).toBe(true);
    await client.close();
    await clientB.close();
    await harness.close();
  });

  it('adoptRestartedGru rewires a supervisor restart: open turn settles, notice lands, prompts route to the NEW handle', async () => {
    const harness = await makeHarness();
    const client = await authedClient(harness.port);
    // Hold a turn open on the OLD handle (the hang the supervisor killed).
    let releaseTurn!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    harness.handle.nextHold = hold;
    const inFlight = nextTurnEnd(client);
    client.send('about to be restarted', 'm1');
    await new Promise((resolve) => setTimeout(resolve, 5));

    // The supervisor produces a fresh handle over the SAME session file.
    const replacement = new StubGruHandle(harness.handle.sessionFile);
    harness.chat.adoptRestartedGru(replacement as unknown as import('../src/runtime/types.js').AgentHandle);
    releaseTurn();
    await inFlight;

    // The settle + restart notice are in the stream.
    expect(client.frames.some((f) => f.type === 'notice' && (f as { text?: string }).text?.includes('restarted'))).toBe(true);
    expect(harness.frameLog.hasOpenTurn).toBe(false);

    // New prompts reach the REPLACEMENT handle, not the old one.
    harness.handle.calls.length = 0;
    const done = nextTurnEnd(client);
    client.send('hello again', 'm2');
    await done;
    expect(replacement.calls.map((c) => c.text)).toContain('hello again');
    expect(harness.handle.calls).toEqual([]);
    await client.close();
    await harness.close();
  });
});

// ---------------------------------------------------------------------------
// SPEC ruling 19 — the ONE attach flow: chips on the wire, PATHS to the
// agent, graceful vision decline (this lane).
// ---------------------------------------------------------------------------

describe('chat server — a message about a FOR YOU row (FOR YOU "Ask Gru")', () => {
  const card = {
    id: 'notif-ask-1', ts: '2026-12-20T09:00:00.000Z', kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error',
    title: 'Merge #42?', detail: 'evidence', agentId: null, shownAt: null, shownBy: null, ackedAt: null, ackedBy: null,
    resolvedAt: null, resolvedBy: null, resolutionDetail: null,
    decision: {
      question: 'Merge the ready pull request?', context: 'Perkins passed it.', recommendation: 'Merge it.',
      recommendedOption: 'merge', ifNothing: 'If you do nothing, nothing merges.', reservedClass: 'merge',
      whyNotDelegable: 'Every merge is the owner’s call.', discussion: false,
      options: [
        { id: 'merge', label: 'Merge the PR', consequence: 'It merges.' },
        { id: 'hold', label: 'Hold the PR', consequence: 'Nothing merges.' },
      ],
    },
    decidedAt: null, decidedBy: null, decidedOption: null, decidedNote: null,
  } as const satisfies NotificationRecord;
  const rows = new Map<string, NotificationRecord>([[card.id, card], ['notif-closed', { ...card, id: 'notif-closed', resolvedAt: '2026-12-20T09:30:00.000Z' }]]);
  const resolveAbout: ChatServerOptions['resolveAbout'] = (ref) => resolveChatAbout(ref, {
    notification: (id) => rows.get(id) ?? null,
    ownerPrs: () => [],
  });

  it("logs the row's server-resolved title, acks, and Gru reads the card's facts before the owner's words", async () => {
    const h = await makeHarness({ resolveAbout });
    try {
      const client = await authedClient(h.port);
      // The browser sends the row by id only; a title it adds is ignored.
      client.sendRaw({ type: 'user', text: 'Is the demo branch in this one?', client_msg_id: 'ask-1', epoch: 0, about: { kind: 'notification', id: card.id, title: 'forged' } });
      await client.waitFor((frame) => frame.type === 'ack', 'ack');
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered');
      const prompt = h.handle.calls[0]!.text;
      expect(prompt.indexOf(ABOUT_BLOCK_HEADER)).toBe(0);
      expect(prompt).toContain(`card: [${card.id}] title="Merge #42?"`);
      expect(prompt).toContain('question: "Merge the ready pull request?"');
      expect(prompt).toContain('- "Merge the PR" (option "merge") (Gru’s pick) — "It merges."');
      expect(prompt).toContain('not answered yet');
      expect(prompt).toContain(ABOUT_BLOCK_RULE);
      expect(prompt).toContain(`${OWNER_MESSAGE_LABEL}\nIs the demo branch in this one?`);
      expect(prompt.indexOf(ABOUT_BLOCK_RULE)).toBeLessThan(prompt.indexOf(OWNER_MESSAGE_LABEL));
      expect(prompt).not.toContain('forged');
      expect(h.frameLog.history.find((frame) => frame.type === 'user')).toMatchObject({
        type: 'user', text: 'Is the demo branch in this one?', client_msg_id: 'ask-1',
        about: { kind: 'notification', id: card.id, title: 'Merge #42?' },
      });
      // A fresh page replays the bubble with its chip (web-valid frame).
      const fresh = await authedClient(h.port);
      await fresh.waitFor((frame) => frame.type === 'user', 'replayed user');
      expect(fresh.frames.find((frame) => frame.type === 'user')).toMatchObject({ about: { kind: 'notification', id: card.id, title: 'Merge #42?' } });
      await fresh.close();
      await client.close();
    } finally {
      await h.close();
    }
  });

  it("tells Gru the card stays open and its options are the owner's, while the words are the owner's to answer or act on", () => {
    // Owner 2026-12-20: "none of the options fits, do X instead" is a real
    // request. The rule keeps the card's own answer with the owner.
    expect(ABOUT_BLOCK_RULE).toContain('does not answer it');
    expect(ABOUT_BLOCK_RULE).toContain('do not record one of its options for the owner');
    expect(ABOUT_BLOCK_RULE).toContain('answer or act on');
    expect(ABOUT_BLOCK_RULE).toContain('attach the agreed options to the card');
    expect(ABOUT_BLOCK_RULE).not.toContain('carry nothing out');
  });

  it('refuses an unknown or closed row to the sender alone: nothing logged, acked or delivered', async () => {
    const h = await makeHarness({ resolveAbout });
    const bare = await makeHarness();
    try {
      const client = await authedClient(h.port);
      client.sendRaw({ type: 'user', text: 'Why?', client_msg_id: 'ask-gone', epoch: 0, about: { kind: 'notification', id: 'notif-nope' } });
      client.sendRaw({ type: 'user', text: 'Why?', client_msg_id: 'ask-closed', epoch: 0, about: { kind: 'notification', id: 'notif-closed' } });
      client.sendRaw({ type: 'user', text: 'Why?', client_msg_id: 'ask-pr', epoch: 0, about: { kind: 'pr', id: 'owner-pr:j-1' } });
      await client.waitFor(() => client.frames.filter((frame) => frame.type === 'refused').length === 3, 'three refusals');
      const refusals = client.frames.filter((frame) => frame.type === 'refused');
      expect(refusals).toEqual([
        { type: 'refused', client_msg_id: 'ask-gone', code: 'about_not_found', message: 'GC has no such card any more, so nothing was sent' },
        { type: 'refused', client_msg_id: 'ask-closed', code: 'about_not_open', message: 'This card is closed, so nothing was sent' },
        { type: 'refused', client_msg_id: 'ask-pr', code: 'about_not_open', message: 'This pull request no longer waits for you, so nothing was sent' },
      ]);
      expect(client.frames.some((frame) => frame.type === 'ack')).toBe(false);
      expect(h.frameLog.highWaterSeq).toBe(0);
      expect(h.handle.calls).toEqual([]);
      // Refused before anything starts: no Gru session was spawned for them.
      expect(h.spawnCalls).toEqual([]);
      // A chat that cannot look rows up refuses too, never delivering a
      // message without its card.
      const other = await authedClient(bare.port);
      other.sendRaw({ type: 'user', text: 'Why?', client_msg_id: 'ask-bare', epoch: 0, about: { kind: 'notification', id: card.id } });
      expect(await other.waitFor((frame) => frame.type === 'refused', 'refusal')).toMatchObject({ code: 'about_unreadable' });
      expect(bare.frameLog.highWaterSeq).toBe(0);
      await other.close();
      await client.close();
    } finally {
      await h.close();
      await bare.close();
    }
  });
});

describe('resolveChatAbout — rows resolve from their id alone', () => {
  it('a ready pull request, a notice, and a board that cannot be read', () => {
    const pr = {
      id: 'owner-pr:j-7', jobId: 'j-7', jobTitle: 'Fix the login', repo: 'acme/app', prUrl: 'https://github.com/acme/app/pull/7',
      sha: 'a'.repeat(40), checkedAt: '2026-12-20T09:00:00.000Z', provider: 'github', autoMergeNote: 'The branch waits to be updated.',
    } as const;
    const notice = {
      id: 'notif-notice', ts: '2026-12-20T09:00:00.000Z', kind: 'port-squat', routing: 'needs-owner', severity: 'error',
      title: 'Port 8787 is taken', detail: 'pid 4242 holds it', agentId: null, shownAt: null, shownBy: null, ackedAt: null, ackedBy: null,
      resolvedAt: null, resolvedBy: null, resolutionDetail: null, decision: null, decidedAt: null, decidedBy: null, decidedOption: null, decidedNote: null,
    } as const satisfies NotificationRecord;
    const sources = { notification: (id: string) => (id === notice.id ? notice : null), ownerPrs: () => [pr] };
    const found = resolveChatAbout({ kind: 'pr', id: pr.id }, sources);
    expect(found).toMatchObject({ ok: true, about: { kind: 'pr', id: pr.id, title: 'Fix the login' } });
    const facts = found.ok ? found.facts : '';
    expect(facts).toContain('https://github.com/acme/app/pull/7');
    expect(facts).toContain('why GC did not merge it: "The branch waits to be updated."');
    expect(resolveChatAbout({ kind: 'notification', id: notice.id }, sources)).toMatchObject({
      ok: true, about: { title: 'Port 8787 is taken' }, facts: expect.stringContaining('detail: "pid 4242 holds it"'),
    });
    // An acknowledged notice and a machine row are not open FOR YOU rows.
    expect(resolveChatAbout({ kind: 'notification', id: notice.id }, { ...sources, notification: () => ({ ...notice, ackedAt: '2026-12-20T10:00:00.000Z' }) }))
      .toMatchObject({ ok: false, code: 'about_not_open' });
    expect(resolveChatAbout({ kind: 'notification', id: notice.id }, { ...sources, notification: () => ({ ...notice, routing: 'action-required' }) }))
      .toMatchObject({ ok: false, code: 'about_not_open' });
    expect(resolveChatAbout({ kind: 'pr', id: pr.id }, { ...sources, ownerPrs: () => { throw new Error('ledger busy'); } }))
      .toMatchObject({ ok: false, code: 'about_unreadable', message: expect.stringContaining('ledger busy') });
    // A notification read that throws is refused the same way, never thrown
    // (a throw closes the socket and the outbox resends it for ever).
    expect(resolveChatAbout({ kind: 'notification', id: notice.id }, { ...sources, notification: () => { throw new Error('database is locked'); } }))
      .toMatchObject({ ok: false, code: 'about_unreadable', message: expect.stringContaining('database is locked') });
    // A long title is shortened for the chip, within the frame's bound.
    const long = resolveChatAbout({ kind: 'pr', id: pr.id }, { ...sources, ownerPrs: () => [{ ...pr, jobTitle: 't'.repeat(400) }] });
    expect(long.ok && long.about.title.length).toBe(300);
    expect(long.ok && long.about.title.endsWith('…')).toBe(true);
  });
});

describe('chat server — Gru\'s How it works drawings', () => {
  const drawing: ExplainerDocument = {
    id: 'exp-0123456789ab',
    createdAt: '2026-12-20T10:00:00.000Z',
    ...parseExplainerBody({
      title: 'How a heist gets merged',
      asked: 'how does a change get merged?',
      sources: ['docs/HEISTS.md', 'the board'],
      flow: {
        lanes: [{ id: 'you', name: 'You' }, { id: 'app', name: 'Gru Command', app: true }],
        steps: [
          { id: 'ask', lane: 'you', kind: 'start', title: 'You ask for a change', next: 'review' },
          { id: 'review', lane: 'app', kind: 'decision', title: 'Perkins reviews it', branches: [{ label: 'Passes', to: 'merge' }, { label: 'Finds a bug', to: 'ask', side: true }] },
          { id: 'merge', lane: 'you', kind: 'end', title: 'You merge it' },
        ],
      },
    }),
  };
  const resolveAbout: ChatServerOptions['resolveAbout'] = (ref) => resolveChatAbout(ref, {
    notification: () => null,
    ownerPrs: () => [],
    explainer: (id) => (id === drawing.id ? drawing : null),
  });
  const card = { id: drawing.id, title: drawing.title, steps: 3 } as const;

  it('logs the card into the active chat like a notice raised outside a turn: no Gru started, replayed after a reconnect and a restart', async () => {
    const first = await makeHarness();
    const client = await authedClient(first.port);
    expect(first.chat.surfaceExplainer(card)).toBe(true);
    const live = await client.waitFor((frame) => frame.type === 'explainer', 'explainer card');
    expect(live).toMatchObject({ type: 'explainer', id: drawing.id, title: 'How a heist gets merged', steps: 3, seq: first.frameLog.highWaterSeq });
    // The web validator takes the logged card whole.
    const logged = first.frameLog.history.at(-1)!;
    expect(web.parseServerFrame(logged)).toEqual(logged);
    expect(logged).toMatchObject({ at: expect.any(String) });
    // A card is not a turn: Gru was not started for it.
    expect(first.spawnCalls).toEqual([]);
    expect(first.handle.calls).toEqual([]);
    const fresh = await authedClient(first.port);
    expect(await fresh.waitFor((frame) => frame.type === 'explainer', 'replayed card')).toMatchObject({ id: drawing.id, steps: 3 });
    await fresh.close();
    await client.close();
    await first.close();
    // Once disposed the chat takes no card (the route answers 503 by name).
    expect(first.chat.surfaceExplainer(card)).toBe(false);
    const second = await makeHarness({ reuseDir: first.dir });
    try {
      const after = await authedClient(second.port);
      expect(await after.waitFor((frame) => frame.type === 'explainer', 'card after restart')).toMatchObject({ id: drawing.id, title: 'How a heist gets merged' });
      await after.close();
    } finally {
      await second.close();
    }
  });

  it('holds a card raised while New chat commits its floor, then logs it above that floor', async () => {
    let release!: () => void;
    const h = await makeHarness({
      freshSpawnHold: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'card-during-reset');
      await client.waitFor((frame) => frame.type === 'context' && frame.state === 'resetting', 'resetting before the card');
      expect(h.chat.surfaceExplainer(card)).toBe(true);
      expect(h.frameLog.history.some((frame) => frame.type === 'explainer')).toBe(false);
      release();
      await client.waitFor((frame) => frame.type === 'control_result' && frame.request_id === 'card-during-reset', 'reset result');
      await client.waitFor((frame) => frame.type === 'explainer', 'held card');
      const state = new GruSessionPointer(h.chatDir).current()!;
      expect(h.frameLog.history.find((frame) => frame.type === 'explainer')?.seq).toBeGreaterThan(state.replayFloorSeq);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('a question about a step: the chip names the drawing and the step, Gru reads the step first, and an unknown drawing or step is refused before anything starts', async () => {
    const h = await makeHarness({ resolveAbout });
    try {
      const client = await authedClient(h.port);
      client.sendRaw({ type: 'user', text: 'Why can it go back?', client_msg_id: 'gone-drawing', epoch: 0, about: { kind: 'explainer', id: 'exp-ffffffffffff', step: 'review' } });
      client.sendRaw({ type: 'user', text: 'Why?', client_msg_id: 'gone-step', epoch: 0, about: { kind: 'explainer', id: drawing.id, step: 'nope' } });
      await client.waitFor(() => client.frames.filter((frame) => frame.type === 'refused').length === 2, 'two refusals');
      expect(client.frames.filter((frame) => frame.type === 'refused')).toEqual([
        { type: 'refused', client_msg_id: 'gone-drawing', code: 'about_not_found', message: 'GC has no such drawing, so nothing was sent' },
        { type: 'refused', client_msg_id: 'gone-step', code: 'about_not_found', message: 'This drawing has no such step, so nothing was sent' },
      ]);
      expect(h.frameLog.highWaterSeq).toBe(0);
      expect(h.spawnCalls).toEqual([]);

      client.sendRaw({ type: 'user', text: 'Why can it go back?', client_msg_id: 'ask-step', epoch: 0, about: { kind: 'explainer', id: drawing.id, step: 'review', title: 'forged' } });
      await client.waitFor((frame) => frame.type === 'ack', 'ack');
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered');
      const prompt = h.handle.calls[0]!.text;
      expect(prompt.indexOf(EXPLAINER_BLOCK_HEADER)).toBe(0);
      expect(prompt).toContain('step: ["review"] title="Perkins reviews it" (kind "decision")');
      expect(prompt).toContain('where it leads: "Passes" → "You merge it"; "Finds a bug" (a side trip) → "You ask for a change"');
      expect(prompt.indexOf(EXPLAINER_BLOCK_RULE)).toBeLessThan(prompt.indexOf(`${OWNER_MESSAGE_LABEL}\nWhy can it go back?`));
      expect(prompt).not.toContain('forged');
      expect(h.frameLog.history.find((frame) => frame.type === 'user')).toMatchObject({
        client_msg_id: 'ask-step',
        about: { kind: 'explainer', id: drawing.id, step: 'review', title: 'How a heist gets merged · Perkins reviews it' },
      });
      await client.close();
    } finally {
      await h.close();
    }
  });
});

describe('chat server — attach flow (SPEC ruling 19)', () => {
  it('chips ride the logged user frame and the delivered prompt is a PATH manifest (no bytes)', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      client.sendRaw({
        type: 'user',
        text: 'look at these',
        client_msg_id: 'attach-1',
        epoch: 0,
        attachments: [
          { path: join(h.workspaceRoot, 'repo-a', 'notes.md'), name: 'notes.md', kind: 'file' },
          { path: join(h.workspaceRoot, 'repo-a', 'shot.png'), name: 'shot.png', kind: 'image' },
        ],
      });
      await client.waitFor((f) => f.type === 'ack', 'ack');
      // Delivery landed on the Gru handle as a manifest prompt.
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered');
      const prompt = h.handle.calls[0]!.text;
      expect(prompt).toContain('look at these');
      expect(prompt).toContain('[attached files — read them yourself at these paths]');
      expect(prompt).toContain(`- ${join(h.workspaceRoot, 'repo-a', 'notes.md')}`);
      expect(prompt).toContain(`- ${join(h.workspaceRoot, 'repo-a', 'shot.png')} (image)`);
      // NO bytes anywhere: the manifest is paths only (ruling 19(c)).
      expect(prompt).not.toContain('base64');
      // The logged user frame carries the chips (replay renders them).
      const logged = h.frameLog.history.find((f) => f.type === 'user');
      expect(logged).toMatchObject({
        type: 'user',
        attachments: [
          { path: join(h.workspaceRoot, 'repo-a', 'notes.md'), kind: 'file' },
          { path: join(h.workspaceRoot, 'repo-a', 'shot.png'), kind: 'image' },
        ],
      });
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('vision gate: an image chip on an images-incapable runtime DECLINES gracefully — notice + never-guess line, never an error, never a drop', async () => {
    const h = await makeHarness();
    h.handle.capabilities = { ...h.handle.capabilities, images: false };
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      const uploadedImage = join(h.uploadsDir, '1-shot.png');
      writeFileSync(uploadedImage, 'real provenance fixture', 'utf-8');
      client.sendRaw({
        type: 'user',
        text: 'what is in this picture',
        client_msg_id: 'attach-decline-1',
        epoch: 0,
        attachments: [{ path: uploadedImage, name: 'shot.png', kind: 'image' }],
      });
      // The decline is VISIBLE: a logged notice frame (not an error frame).
      const notice = await client.waitFor(
        (f) => f.type === 'notice' && String((f as { text?: string }).text).includes('Vision is unavailable'),
        'vision decline notice',
      );
      expect((notice as { seq: number }).seq).toBeGreaterThan(0);
      await client.waitFor(isType('ack'), 'ack');
      // The path STILL delivered (never a silent drop)…
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered despite gate');
      const prompt = h.handle.calls[0]!.text;
      expect(prompt).toContain(uploadedImage);
      // …with the never-guess instruction for the blind model.
      expect(prompt).toContain('do NOT guess');
      // And NO error frame was logged for the gated attach.
      expect(h.frameLog.history.some((f) => f.type === 'error')).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('an attachment-only message (empty text, chips) is legal end-to-end', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      client.sendRaw({
        type: 'user',
        text: '',
        client_msg_id: 'attach-only-1',
        epoch: 0,
        attachments: [{ path: join(h.workspaceRoot, 'repo-a', 'notes.md'), name: 'notes.md', kind: 'file' }],
      });
      await client.waitFor(isType('ack'), 'ack for attachment-only');
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered');
      expect(h.handle.calls[0]!.text).toContain(join(h.workspaceRoot, 'repo-a', 'notes.md'));
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('re-sent frames (dedup) re-ack without re-delivering chips', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      const dedupFile = join(h.workspaceRoot, 'one.txt');
      writeFileSync(dedupFile, 'exists so the provenance leg is non-vacuous', 'utf-8');
      const frame = {
        type: 'user' as const,
        text: 'once only',
        client_msg_id: 'attach-dedupe-1',
        epoch: 0,
        attachments: [
          { path: dedupFile, name: 'one.txt', kind: 'file' as const },
        ],
      };
      client.sendRaw(frame);
      await client.waitFor(isType('ack'), 'first ack');
      await pollUntil(() => h.handle.calls.length === 1, 'delivered');
      client.sendRaw(frame);
      await client.waitFor(
        () => client.frames.filter(isType('ack')).length >= 2,
        'second ack (dedup re-ack)',
      );
      expect(h.handle.calls.length).toBe(1);
      expect(h.handle.calls[0]!.text).toContain(dedupFile);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('provenance: chips outside the workspace and uploads drop GRACEFULLY — notice, no manifest entry, no error frame', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      const outside = join(h.dir, 'outside-secret.txt'); // real file, OUTSIDE both homes
      writeFileSync(outside, 'shh', 'utf-8');
      client.sendRaw({
        type: 'user',
        text: 'read this too',
        client_msg_id: 'attach-prov-1',
        epoch: 0,
        attachments: [
          { path: join(h.workspaceRoot, 'repo-a', 'notes.md'), name: 'notes.md', kind: 'file' },
          { path: outside, name: 'outside-secret.txt', kind: 'file' },
        ],
      });
      const notice = await client.waitFor(
        (f) =>
          f.type === 'notice' && String((f as { text?: string }).text).includes('Attachment path not allowed'),
        'provenance notice',
      );
      expect((notice as { text?: string }).text).toContain('outside-secret.txt');
      await pollUntil(() => h.handle.calls.length === 1, 'prompt delivered');
      const prompt = h.handle.calls[0]!.text;
      // The allowed chip delivered; the rejected one never reached the agent.
      expect(prompt).toContain(join(h.workspaceRoot, 'repo-a', 'notes.md'));
      expect(prompt).not.toContain('outside-secret.txt');
      expect(h.frameLog.history.some((f) => f.type === 'error')).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('all rejected chips plus empty text are acked and noticed but NEVER delivered as an empty prompt', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      const outside = join(h.dir, 'outside-only.png');
      writeFileSync(outside, 'x', 'utf-8');
      client.sendRaw({
        type: 'user',
        text: '',
        client_msg_id: 'attach-empty-after-filter',
        epoch: 0,
        attachments: [{ path: outside, name: 'outside-only.png', kind: 'image' }],
      });
      await client.waitFor(isType('ack'), 'ack');
      await client.waitFor(
        (f) => f.type === 'notice' && String((f as { text?: string }).text).includes('No deliverable content'),
        'empty delivery skipped notice',
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.handle.calls).toHaveLength(0);
      expect(h.frameLog.history.some((f) => f.type === 'error')).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('malformed chips (bad kind / too many) are rejected as malformed frames, never delivered', async () => {
    const h = await makeHarness();
    try {
      const client = new TestClient(h.port);
      await client.open();
      client.auth(TOKEN);
      await client.waitFor(isType('auth_ok'), 'auth_ok');
      client.sendRaw({
        type: 'user',
        text: 'bad kind',
        client_msg_id: 'attach-bad-1',
        epoch: 0,
        attachments: [{ path: '/x', name: 'x', kind: 'video' }],
      });
      const err = await client.waitFor(isType('error'), 'malformed error');
      expect((err as { message?: string }).message).toContain('malformed frame');
      const errorsBeforeNineChipFrame = client.frames.filter(isType('error')).length;
      client.sendRaw({
        type: 'user',
        text: 'too many',
        client_msg_id: 'attach-bad-2',
        epoch: 0,
        attachments: Array.from({ length: 9 }, (_, i) => ({
          path: join(h.workspaceRoot, `f${i}`),
          name: `f${i}`,
          kind: 'file' as const,
        })),
      });
      // Count must advance: a generic predicate would consume the earlier
      // bad-kind error and leave this nine-chip leg vacuously green.
      await client.waitFor(
        () => client.frames.filter(isType('error')).length === errorsBeforeNineChipFrame + 1,
        'distinct nine-chip malformed error',
      );
      expect(h.handle.calls.length).toBe(0);
      await client.close();
    } finally {
      await h.close();
    }
  });
});

describe('chat context controls and durable new-chat boundaries', () => {
  it('sends fresh writer-aware context snapshots and compact is native, serialized, and non-durable', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish session', 'establish-control-session');
      await writer.waitFor(isTurnEndFrame, 'establish turn');
      const writerContext = await writer.waitFor(
        (frame) =>
          frame.type === 'context' && frame.compact_supported && frame.state === 'idle',
        'writer context after session spawn',
      );
      expect(writerContext).toMatchObject({
        type: 'context',
        epoch: 0,
        state: 'idle',
        writer: true,
        compact_supported: true,
        usage: { tokens: 20, context_window: 100, percent: 20 },
      });
      const historyBeforeCompact = [...h.frameLog.history];
      const reader = await authedClient(h.port, TOKEN, undefined, true);
      expect(await reader.waitFor(isType('context'), 'reader context')).toMatchObject({ writer: false });
      reader.control('compact', 'reader-compact');
      expect(
        await reader.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reader-compact',
          'reader rejection',
        ),
      ).toMatchObject({ ok: false, code: 'read_only' });

      writer.control('compact', 'writer-compact');
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'context' && frame.state === 'compacting',
          'compacting snapshot',
        ),
      ).toMatchObject({ usage: null });
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'writer-compact',
          'compact result',
        ),
      ).toMatchObject({ ok: true, epoch: 0 });
      expect(h.handle.compactCalls).toBe(1);
      expect(h.frameLog.history).toEqual(historyBeforeCompact);
      await writer.close();
      expect(
        await reader.waitFor(
          (frame) => frame.type === 'context' && frame.writer,
          'promoted writer context',
        ),
      ).toMatchObject({ state: 'idle', writer: true });
      await reader.close();
    } finally {
      await h.close();
    }
  });

  it('a claude-code Gru idle after a measured turn reports its provider usage; busy and compacting carry none (#461)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gru-command-claude-chat-'));
    const workspace = mkdtempSync(join(tmpdir(), 'gru-command-claude-chat-ws-'));
    cleanupDirs.push(home, workspace);
    writeFileSync(configPathFor(home), `workspace_root = "${workspace}"\n`, 'utf-8');
    const config = loadConfig({ GRU_COMMAND_HOME: home }, '/home/tester');
    const claude = withFallbacks(new ClaudeCodeRuntime({
      config,
      store: new SessionStore(config.dataDir),
      binary: CLAUDE_DOUBLE,
      reviewSettingsFile: join(home, 'absent-review-settings.json'),
    }));
    // chat.dispose() leaves the agent handle to its owner, so the test disposes it.
    const spawned: AgentHandle[] = [];
    onTestFinished(async () => {
      delete process.env['CLAUDE_DOUBLE_REPLAY'];
      for (const handle of spawned) await handle.dispose();
    });
    process.env['CLAUDE_DOUBLE_REPLAY'] = RECORDED_TURN;
    const h = await makeHarness({
      spawnGru: async () => {
        const handle = await claude.spawn('gru');
        spawned.push(handle);
        return handle;
      },
    });
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('how full is the context?', 'claude-measure');
      await writer.waitFor(isTurnEndFrame, 'measured claude turn', 10_000);
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'context' && frame.state === 'idle' && frame.usage !== null,
          'measured idle context',
          10_000,
        ),
      ).toMatchObject({ session_active: true, usage: { tokens: 77_909, context_window: 1_000_000, percent: 7.7909 } });
      const busy = writer.frames.filter((frame) => frame.type === 'context' && frame.state === 'busy');
      expect(busy.length).toBeGreaterThan(0);
      expect(busy.every((frame) => frame.type === 'context' && frame.usage === null)).toBe(true);

      writer.control('compact', 'claude-compact');
      const compacting = await writer.waitFor((frame) => frame.type === 'context' && frame.state === 'compacting', 'compacting context');
      expect(compacting).toMatchObject({ usage: null });
      const after = (index: number) => (frame: Received) => writer.frames.indexOf(frame) > index;
      const compactingAt = writer.frames.indexOf(compacting);
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'claude-compact',
          'compact result',
          10_000,
        ),
      ).toMatchObject({ ok: true });
      // Compaction leaves no measurement until the next measured turn.
      const compacted = await writer.waitFor(
        (frame) => after(compactingAt)(frame) && frame.type === 'context' && frame.state === 'idle',
        'idle after compact',
      );
      expect(compacted).toMatchObject({ session_active: true, usage: null });
      writer.send('and after compacting?', 'claude-after-compact');
      expect(
        await writer.waitFor(
          (frame) => after(writer.frames.indexOf(compacted))(frame) && frame.type === 'context' && frame.state === 'idle' && frame.usage !== null,
          'measured again after compact',
          10_000,
        ),
      ).toMatchObject({ usage: { tokens: 77_909, context_window: 1_000_000, percent: 7.7909 } });
      await writer.close();
    } finally {
      await h.close();
    }
  });

  it('isolates throwing provider probes behind conservative context snapshots', async () => {
    const h = await makeHarness();
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before probe faults', 'probe-establish');
      await client.waitFor(isTurnEndFrame, 'probe setup turn');

      h.handle.throwHealthProbe = true;
      h.handle.fire({ type: 'state', state: 'idle' });
      expect(
        await client.waitFor(
          (frame) => frame.type === 'context' && frame.state === 'busy' && frame.usage === null,
          'health probe fallback',
        ),
      ).toBeDefined();
      h.handle.throwHealthProbe = false;

      h.handle.throwUsageProbe = true;
      h.handle.fire({ type: 'state', state: 'idle' });
      await client.waitFor(
        (frame) =>
          frame.type === 'context' &&
          frame.state === 'idle' &&
          frame.session_active &&
          frame.usage === null,
        'usage probe fallback',
      );
      h.handle.throwUsageProbe = false;

      h.handle.throwCompactProbe = true;
      h.handle.fire({ type: 'state', state: 'idle' });
      await client.waitFor(
        (frame) =>
          frame.type === 'context' &&
          frame.state === 'idle' &&
          frame.session_active &&
          !frame.compact_supported,
        'compact probe fallback',
      );
      h.handle.throwCompactProbe = false;
      client.send('still usable after probe faults', 'probe-after');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'still usable after probe faults'),
        'delivery after probe faults',
      );
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('keeps a promoted writer serialized behind an unresolved native compaction', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish before held compact', 'establish-held-compact');
      await writer.waitFor(isTurnEndFrame, 'establish held compact session');
      const reader = await authedClient(h.port, TOKEN, undefined, true);
      let release!: () => void;
      h.handle.nextCompactHold = new Promise<void>((resolve) => {
        release = resolve;
      });
      writer.control('compact', 'held-compact');
      await writer.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'compacting',
        'held compact started',
      );
      await writer.close();
      expect(
        await reader.waitFor(
          (frame) => frame.type === 'context' && frame.writer && frame.state === 'compacting',
          'reader promoted during compact',
        ),
      ).toMatchObject({ writer: true, state: 'compacting' });

      reader.send('queued behind held compact', 'queued-held-compact');
      reader.control('compact', 'overlap-held-compact');
      expect(
        await reader.waitFor(
          (frame) =>
            frame.type === 'control_result' && frame.request_id === 'overlap-held-compact',
          'overlapping compact rejection',
        ),
      ).toMatchObject({ ok: false, code: 'busy' });
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'queued-held-compact',
        ),
      ).toBe(false);
      expect(h.handle.calls.some((call) => call.text === 'queued behind held compact')).toBe(false);

      release();
      await reader.waitFor(
        (frame) => frame.type === 'ack' && frame.client_msg_id === 'queued-held-compact',
        'queued message ack after compact',
      );
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'queued behind held compact'),
        'queued delivery after held compact',
      );
      await reader.close();
    } finally {
      await h.close();
    }
  });

  it('serializes user delivery behind provider-initiated compaction events', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish before automatic compact', 'establish-auto-compact');
      await writer.waitFor(isTurnEndFrame, 'establish automatic compact session');
      h.handle.fire({ type: 'compaction_start' });
      await writer.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'compacting',
        'automatic compact snapshot',
      );
      writer.send('queued behind automatic compact', 'queued-auto-compact');
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'queued-auto-compact',
        ),
      ).toBe(false);
      expect(h.handle.calls.some((call) => call.text === 'queued behind automatic compact')).toBe(false);

      h.handle.fire({ type: 'compaction_end', success: true });
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'context_event' && frame.action === 'compact',
          'automatic compact outcome',
        ),
      ).toMatchObject({ ok: true });
      await writer.waitFor(
        (frame) => frame.type === 'ack' && frame.client_msg_id === 'queued-auto-compact',
        'automatic compact queued ack',
      );
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'queued behind automatic compact'),
        'delivery after automatic compact',
      );
      await writer.close();
    } finally {
      await h.close();
    }
  });

  it('rechecks provider compaction after ack and immediately before prompt delivery', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish before ack race', 'ack-race-establish');
      await writer.waitFor(isTurnEndFrame, 'ack race setup');
      const callsBefore = h.handle.calls.length;
      h.handle.startCompactionOnNextHealth = true;
      writer.send('must wait after ack', 'ack-before-provider-compact');
      await writer.waitFor(
        (frame) => frame.type === 'ack' && frame.client_msg_id === 'ack-before-provider-compact',
        'durable ack before provider compact',
      );
      await writer.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'compacting',
        'provider compact after ack',
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(h.handle.calls).toHaveLength(callsBefore);
      h.handle.fire({ type: 'compaction_end', success: true });
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'must wait after ack'),
        'prompt after provider compact terminal',
      );
      await writer.close();
    } finally {
      await h.close();
    }
  });

  it('projects provider-initiated compaction failures to every live user', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish before provider failure', 'establish-provider-failure');
      await writer.waitFor(isTurnEndFrame, 'provider failure setup');
      const reader = await authedClient(h.port, TOKEN, undefined, true);
      h.handle.fire({ type: 'compaction_start' });
      h.handle.fire({ type: 'compaction_end', success: false, error: 'automatic compact failed' });
      for (const client of [writer, reader]) {
        expect(
          await client.waitFor(
            (frame) => frame.type === 'context_event' && frame.action === 'compact',
            'provider failure outcome',
          ),
        ).toMatchObject({ ok: false, message: 'automatic compact failed' });
      }
      await writer.close();
      await reader.close();
    } finally {
      await h.close();
    }
  });

  it('uses the native terminal event as explicit compaction result authority', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);
      writer.send('establish terminal authority', 'establish-terminal-authority');
      await writer.waitFor(isTurnEndFrame, 'terminal authority setup');
      Object.defineProperty(h.handle, 'compact', {
        configurable: true,
        value: async () => {
          h.handle.fire({ type: 'compaction_start' });
          h.handle.fire({
            type: 'compaction_end',
            success: false,
            error: 'terminal says compaction failed',
          });
          // Deliberately resolve to emulate a broken adapter. The server must
          // still trust the typed native terminal rather than report success.
        },
      });
      writer.control('compact', 'terminal-authority');
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'terminal-authority',
          'terminal-authority result',
        ),
      ).toMatchObject({ ok: false, code: 'failed', message: 'terminal says compaction failed' });
      expect(
        writer.frames.filter(
          (frame) => frame.type === 'context_event' && frame.action === 'compact',
        ),
      ).toHaveLength(0);
      await writer.close();
    } finally {
      await h.close();
    }
  });

  it('rejects no-session, busy, failed, and unsupported compaction without damaging chat', async () => {
    const h = await makeHarness();
    try {
      const writer = await authedClient(h.port, TOKEN, undefined, true);

      const contextsBeforeNoSession = writer.frames.filter(isType('context')).length;
      writer.control('compact', 'no-session');
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'no-session',
          'no-session rejection',
        ),
      ).toMatchObject({ ok: false, code: 'no_session' });
      await writer.waitFor(
        () => writer.frames.filter(isType('context')).length === contextsBeforeNoSession + 1,
        'canonical context after pre-lifecycle rejection',
      );

      writer.send('establish', 'establish-for-errors');
      await writer.waitFor(isTurnEndFrame, 'established turn');
      let release!: () => void;
      h.handle.nextHold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const heldEnd = nextTurnEnd(writer);
      writer.send('hold turn', 'held-turn');
      await writer.waitFor(
        (frame) => frame.type === 'turn' && frame.state === 'start',
        'held turn start',
      );
      writer.control('compact', 'busy-compact');
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'busy-compact',
          'busy rejection',
        ),
      ).toMatchObject({ ok: false, code: 'busy' });
      release();
      await heldEnd;

      h.handle.nextCompactError = `provider failure ${'x'.repeat(500)}`;
      writer.control('compact', 'failed-compact');
      const failed = await writer.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'failed-compact',
        'bounded compact failure',
      );
      expect(failed).toMatchObject({ ok: false, code: 'failed' });
      expect(failed.type === 'control_result' ? failed.message?.length : 0).toBeLessThanOrEqual(240);
      writer.send('usable after compact failure', 'after-compact-failure');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'usable after compact failure'),
        'delivery after compact failure',
      );

      Object.defineProperty(h.handle, 'compact', { value: undefined, configurable: true });
      writer.control('compact', 'unsupported-compact');
      expect(
        await writer.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'unsupported-compact',
          'unsupported rejection',
        ),
      ).toMatchObject({ ok: false, code: 'unsupported' });
      await writer.close();
    } finally {
      await h.close();
    }
  });

  it('caps user frames deferred behind a held control', async () => {
    const h = await makeHarness();
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before queue cap', 'queue-cap-establish');
      await client.waitFor(isTurnEndFrame, 'queue cap setup');
      let release!: () => void;
      h.handle.nextCompactHold = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.control('compact', 'queue-cap-compact');
      await client.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'compacting',
        'queue cap compacting',
      );
      for (let index = 0; index < 129; index += 1) {
        client.send(`deferred ${index}`, `deferred-cap-${index}`);
      }
      expect(
        await client.waitFor(
          (frame) => frame.type === 'error' && /too many messages/.test(frame.message),
          'deferred queue overflow',
        ),
      ).toBeDefined();
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'deferred-cap-128',
        ),
      ).toBe(false);
      expect(await client.closed).toBe(1013);
      release();
    } finally {
      await h.close();
    }
  });

  it('consumes deferred-frame failures and closes for no-ack reconnect recovery', async () => {
    const h = await makeHarness();
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish deferred failure', 'deferred-failure-establish');
      await client.waitFor(isTurnEndFrame, 'deferred failure setup');
      let release!: () => void;
      h.handle.nextCompactHold = new Promise<void>((resolve) => {
        release = resolve;
      });
      client.control('compact', 'deferred-failure-compact');
      await client.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'compacting',
        'deferred failure compacting',
      );
      const append = h.frameLog.append.bind(h.frameLog);
      h.frameLog.append = ((frame) => {
        if (frame.type === 'user' && frame.client_msg_id === 'deferred-failure-message') {
          throw new Error('injected append failure');
        }
        return append(frame);
      }) as ChatFrameLog['append'];
      client.send('fail after barrier', 'deferred-failure-message');
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      release();
      expect(
        await client.waitFor(
          (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
          'deferred failure surfaced',
        ),
      ).toBeDefined();
      expect(await client.closed).toBe(1011);
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'deferred-failure-message',
        ),
      ).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('bounds a non-settling native compact and fresh-session spawn', async () => {
    const compactHarness = await makeHarness({ controlTimeoutMs: 25 });
    try {
      const client = await authedClient(compactHarness.port, TOKEN, undefined, true);
      client.send('establish before timeout', 'establish-timeout');
      await client.waitFor(isTurnEndFrame, 'establish before timeout');
      compactHarness.handle.nextCompactHold = new Promise<void>(() => {});
      client.control('compact', 'compact-timeout');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'compact-timeout',
          'compact timeout result',
        ),
      ).toMatchObject({ ok: false, code: 'failed' });
      expect(compactHarness.handle.disposed).toBe(true);
      await client.close();
    } finally {
      await compactHarness.close();
    }

    const spawnHarness = await makeHarness({
      controlTimeoutMs: 25,
      freshSpawnHold: new Promise<void>(() => {}),
    });
    try {
      const client = await authedClient(spawnHarness.port, TOKEN, undefined, true);
      const before = new GruSessionPointer(spawnHarness.chatDir).current();
      client.control('new_chat', 'spawn-timeout');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'spawn-timeout',
          'fresh spawn timeout result',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(spawnHarness.chatDir).current()).toEqual(before);
      expect(spawnHarness.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await spawnHarness.close();
    }
  });

  it('reports a recovery-blocked wake instead of leaving the active batch stranded', async () => {
    const blocked: string[] = [];
    const h = await makeHarness({
      controlTimeoutMs: 25,
      replaceDisposedOnResume: true,
      awareness: {
        prepare: () => ({ text: '[gru awareness · service context — not a user message]', coveredThroughSeq: 1 }),
        commit: () => {},
        noteWakeBlocked: (reason) => { blocked.push(reason); },
      },
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish disposal failure', 'dispose-failure-establish');
      await client.waitFor(isTurnEndFrame, 'disposal failure setup');
      const spawnsBefore = h.spawnCalls.length;
      h.handle.nextCompactHold = new Promise<void>(() => {});
      h.handle.nextDisposeError = new Error('native writer still alive');
      client.control('compact', 'dispose-failure-compact');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'dispose-failure-compact',
          'disposal failure result',
        ),
      ).toMatchObject({ ok: false, code: 'failed' });
      expect(h.spawnCalls).toHaveLength(spawnsBefore);
      expect(await client.closed).toBe(1011);
      h.chat.wakeAwareness();
      await pollUntil(() => blocked.length === 1, 'recovery-blocked wake failure');
      expect(blocked[0]).toContain('restart the service');
      expect(h.spawnCalls).toHaveLength(spawnsBefore);
    } finally {
      await h.close();
    }
  });

  it('never disposes the active handle when a timed-out fresh spawn later returns it', async () => {
    let releaseSpawn!: () => void;
    const h = await makeHarness({
      controlTimeoutMs: 25,
      reuseActiveOnFresh: true,
      freshSpawnHold: new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      }),
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before late reuse', 'late-reuse-establish');
      await client.waitFor(isTurnEndFrame, 'late reuse setup');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'late-reuse-timeout');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'late-reuse-timeout',
          'late reuse timeout result',
        ),
      ).toMatchObject({ ok: false, code: 'failed' });
      releaseSpawn();
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(h.handle.disposed).toBe(false);
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      client.send('active survives late reuse', 'late-reuse-after');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'active survives late reuse'),
        'active delivery after late reuse',
      );
      await client.close();
    } finally {
      releaseSpawn?.();
      await h.close();
    }
  });

  it('keeps compact timeout delivery gated until disposal and committed-session recovery finish', async () => {
    const h = await makeHarness({ controlTimeoutMs: 100, replaceDisposedOnResume: true });
    let releaseCompact!: () => void;
    let releaseDispose!: () => void;
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish timeout recovery', 'timeout-recovery-establish');
      await client.waitFor(isTurnEndFrame, 'timeout recovery setup');
      h.handle.nextCompactHold = new Promise<void>((resolve) => {
        releaseCompact = resolve;
      });
      h.handle.disposeHold = new Promise<void>((resolve) => {
        releaseDispose = resolve;
      });
      client.control('compact', 'timeout-recovery-compact');
      client.send('wait until resumed', 'timeout-recovery-message');
      await pollUntil(() => h.handle.disposalStarted, 'retiring handle disposal started');
      await new Promise<void>((resolve) => setTimeout(resolve, 35));
      expect(
        client.frames.some(
          (frame) =>
            frame.type === 'control_result' && frame.request_id === 'timeout-recovery-compact',
        ),
      ).toBe(false);
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'timeout-recovery-message',
        ),
      ).toBe(false);

      releaseDispose();
      expect(
        await client.waitFor(
          (frame) =>
            frame.type === 'control_result' && frame.request_id === 'timeout-recovery-compact',
          'timeout result after recovery',
        ),
      ).toMatchObject({ ok: false, code: 'failed' });
      await client.waitFor(
        (frame) => frame.type === 'ack' && frame.client_msg_id === 'timeout-recovery-message',
        'deferred frame after recovery',
      );
      expect(h.resumedHandles).toHaveLength(1);
      await pollUntil(
        () => h.resumedHandles[0]!.calls.some((call) => call.text === 'wait until resumed'),
        'deferred prompt routed to resumed handle',
      );
      expect(h.handle.calls.some((call) => call.text === 'wait until resumed')).toBe(false);
      releaseCompact();
      await client.close();
    } finally {
      releaseDispose?.();
      releaseCompact?.();
      await h.close();
    }
  });

  it('new chat advances one atomic epoch/floor, preserves old bytes, and supports repeated resets', async () => {
    const h = await makeHarness();
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('old epoch words', 'cross-epoch-id');
      await client.waitFor(isTurnEndFrame, 'old turn');
      const oldSession = h.handle.sessionFile!;
      const oldBytes = readFileSync(oldSession);
      const floor = h.frameLog.highWaterSeq;
      h.handle.throwOnUnsubscribe = true;

      client.control('new_chat', 'new-1');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'new-1',
          'first reset',
        ),
      ).toMatchObject({ ok: true, epoch: 1 });
      const boundarySnapshotIndex = client.frames.findIndex(
        (frame) => frame.type === 'context' && frame.epoch === 1,
      );
      const resetResultIndex = client.frames.findIndex(
        (frame) => frame.type === 'control_result' && frame.request_id === 'new-1',
      );
      expect(boundarySnapshotIndex).toBeGreaterThanOrEqual(0);
      expect(boundarySnapshotIndex).toBeLessThan(resetResultIndex);
      const firstFresh = h.freshHandles[0]!;
      expect(new GruSessionPointer(h.chatDir).current()).toMatchObject({
        sessionFile: firstFresh.sessionFile,
        epoch: 1,
        replayFloorSeq: floor,
      });
      await pollUntil(() => h.handle.disposed, 'retired handle disposal');
      expect(
        client.frames.some(
          (frame) => frame.type === 'context' && frame.epoch === 1 && frame.session_active,
        ),
      ).toBe(true);
      expect(readFileSync(oldSession)).toEqual(oldBytes);
      client.send('typed after reset', 'after-reset-id');
      await pollUntil(() => firstFresh.calls.length === 1, 'fresh epoch delivery');
      expect(firstFresh.calls[0]?.text).toBe('typed after reset');

      // Dedup scope is the active epoch, so the same browser id is legal.
      client.send('new epoch words', 'cross-epoch-id');
      await pollUntil(() => firstFresh.calls.length === 2, 'fresh delivery');
      const reconnect = await authedClient(h.port, TOKEN, 0, true);
      await reconnect.waitFor(isType('context'), 'reconnect context');
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(
        reconnect.frames.some(
          (frame) => frame.type === 'user' && frame.text === 'old epoch words',
        ),
      ).toBe(false);
      expect(
        reconnect.frames.some(
          (frame) => frame.type === 'user' && frame.text === 'new epoch words',
        ),
      ).toBe(true);
      const reconnectContextIndex = reconnect.frames.findIndex(
        (frame) => frame.type === 'context' && frame.epoch === 1,
      );
      const reconnectFreshFrameIndex = reconnect.frames.findIndex(
        (frame) => frame.type === 'user' && frame.text === 'new epoch words',
      );
      expect(reconnectContextIndex).toBeGreaterThanOrEqual(0);
      expect(reconnectContextIndex).toBeLessThan(reconnectFreshFrameIndex);

      client.control('new_chat', 'new-2');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'new-2',
          'second reset',
        ),
      ).toMatchObject({ ok: true, epoch: 2 });
      expect(new GruSessionPointer(h.chatDir).current()).toMatchObject({ epoch: 2 });
      // Post-commit retirement is deliberately released after this control's
      // result (the reset barrier never waits on best-effort cleanup), so
      // observe the retirement through the same bounded poll the first reset
      // uses; the oracle still requires disposed to become true.
      await pollUntil(() => firstFresh.disposed, 'fresh handle disposal after second reset');
      expect(firstFresh.disposed).toBe(true);
      await reconnect.close();
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('holds the reset barrier independent of the retired handle disposal on a committed reset', async () => {
    let release!: () => void;
    const retirementHold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await makeHarness();
    // Hold the retired handle's disposal: the committed reset must still
    // release its control result and idle view instead of pinning the barrier
    // behind the cleanup (finalizeCommittedNewChat is post-commit).
    h.handle.disposeHold = retirementHold;
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      // The committed-retirement path needs an ACTIVE handle to retire.
      client.send('establish before retirement', 'retirement-establish');
      await client.waitFor(isTurnEndFrame, 'retirement setup');
      client.control('new_chat', 'retirement-held');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'retirement-held',
          'committed result while retirement is held',
        ),
      ).toMatchObject({ ok: true, epoch: 1 });
      expect(
        await client.waitFor(
          (frame) => frame.type === 'context' && frame.epoch === 1 && frame.state === 'idle',
          'idle reset state while retirement is held',
        ),
      ).toBeDefined();
      // The post-commit finalizer started retiring the old handle and is stuck
      // on the test's hold. The delivery barrier is released independently:
      // new-epoch work reaches the fresh handle while the retired disposal is
      // still held, and the retired handle receives nothing.
      await pollUntil(() => h.handle.disposalStarted, 'retired handle disposal started');
      expect(h.handle.disposed).toBe(false);
      const retiredCallsBefore = h.handle.calls.length;
      const deliveredTurn = nextTurnEnd(client);
      client.send('delivered while retirement is held', 'retirement-held-delivery');
      // The client sees the delivery end-to-end while retirement is still
      // held: its ack and completed turn, not only the fresh handle's call.
      await deliveredTurn;
      expect(client.frames).toContainEqual(
        expect.objectContaining({ type: 'ack', client_msg_id: 'retirement-held-delivery' }),
      );
      await pollUntil(
        () =>
          h.freshHandles[0]?.calls.some(
            (call) => call.text === 'delivered while retirement is held',
          ) === true,
        'fresh-epoch delivery while retirement is held',
      );
      // Exactly-once on the real surface: the fresh handle got the message
      // once, not merely at least once.
      const freshDeliveries = (): number =>
        h.freshHandles[0]!.calls.filter((call) => call.text === 'delivered while retirement is held').length;
      expect(freshDeliveries()).toBe(1);
      expect(h.handle.calls.length).toBe(retiredCallsBefore);
      expect(h.handle.disposed).toBe(false);
      release();
      await pollUntil(() => h.handle.disposed, 'retired handle disposal settled');
      // Settlement of the retired handle must not replay the message.
      expect(freshDeliveries()).toBe(1);
      await client.close();
    } finally {
      release();
      await h.close();
    }
  });

  it('rejects stale old-epoch resends server-side and scopes dedup to epoch', async () => {
    const h = await makeHarness();
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('old epoch id', 'epoch-scoped-id');
      await client.waitFor(isTurnEndFrame, 'old epoch delivery');
      client.control('new_chat', 'epoch-stale-reset');
      await client.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'epoch-stale-reset',
        'epoch reset',
      );
      client.sendRaw({
        type: 'user',
        text: 'must never cross the boundary',
        client_msg_id: 'stale-other-tab',
        epoch: 0,
      });
      expect(
        await client.waitFor(
          (frame) => frame.type === 'error' && /reconciled/.test(frame.message),
          'stale epoch rejection',
        ),
      ).toBeDefined();
      expect(await client.closed).toBe(1011);
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.text === 'must never cross the boundary',
        ),
      ).toBe(false);

      const current = await authedClient(h.port, TOKEN, undefined, true);
      current.send('same id is legal in epoch one', 'epoch-scoped-id');
      await current.waitFor(isTurnEndFrame, 'current epoch same-id delivery');
      expect(
        h.frameLog.history.flatMap((frame) =>
          frame.type === 'user' && frame.client_msg_id === 'epoch-scoped-id'
            ? [frame.epoch]
            : [],
        ),
      ).toEqual([0, 1]);
      await current.close();
    } finally {
      await h.close();
    }
  });

  it('logs notices raised during reset above the committed replay floor', async () => {
    let release!: () => void;
    const h = await makeHarness({
      freshSpawnHold: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'notice-during-reset');
      await client.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'resetting',
        'resetting before notice',
      );
      h.chat.surfaceNotice('action required while reset is staging');
      expect(
        h.frameLog.history.some(
          (frame) => frame.type === 'notice' && frame.text.includes('action required'),
        ),
      ).toBe(false);
      release();
      await client.waitFor(
        (frame) =>
          frame.type === 'control_result' && frame.request_id === 'notice-during-reset',
        'reset result before notice',
      );
      await client.waitFor(
        (frame) => frame.type === 'notice' && frame.text.includes('action required'),
        'deferred notice',
      );
      const state = new GruSessionPointer(h.chatDir).current()!;
      const notice = h.frameLog.history.find(
        (frame) => frame.type === 'notice' && frame.text.includes('action required'),
      );
      expect(notice?.seq).toBeGreaterThan(state.replayFloorSeq);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('reloads the durable epoch/floor and resumes the fresh session after service restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-epoch-restart-'));
    cleanupDirs.push(dir);
    const first = await makeHarness({ reuseDir: dir });
    let freshFile = '';
    let floor = 0;
    try {
      const client = await authedClient(first.port, TOKEN, undefined, true);
      client.send('retired before service restart', 'retired-before-restart');
      await client.waitFor(isTurnEndFrame, 'retired turn');
      client.control('new_chat', 'restart-boundary');
      await client.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'restart-boundary',
        'new chat before restart',
      );
      const state = new GruSessionPointer(first.chatDir).current()!;
      freshFile = state.sessionFile;
      floor = state.replayFloorSeq;
      await client.close();
    } finally {
      await first.close();
    }

    const restarted = await makeHarness({ reuseDir: dir });
    try {
      const client = await authedClient(restarted.port, TOKEN, 0, true);
      expect(await client.waitFor(isType('context'), 'restarted context')).toMatchObject({
        epoch: 1,
        replay_floor_seq: floor,
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 30));
      expect(
        client.frames.some(
          (frame) => frame.type === 'user' && frame.text === 'retired before service restart',
        ),
      ).toBe(false);
      client.send('after service restart', 'after-epoch-restart');
      await pollUntil(() => restarted.spawnCalls[0] === freshFile, 'resume fresh session after restart');
      await client.close();
    } finally {
      await restarted.close();
    }
  });

  it('invokes fresh-handle adoption after durable New chat activation', async () => {
    let adopted: AgentHandle | null = null;
    let retired: AgentHandle | null = null;
    const h = await makeHarness({
      adoptFreshGru: async (fresh) => {
        adopted = fresh;
        await retired?.dispose();
      },
    });
    retired = h.handle;
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'adopt-fresh');
      await client.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'adopt-fresh',
        'fresh adoption result',
      );
      // Post-commit adoption is intentionally started on the next event-loop
      // turn AFTER the control result is released (chat/server.ts postCommit
      // timer), so waiting for the result alone still races the server's
      // timer under load. Wait for the adoption itself before asserting.
      await pollUntil(() => adopted !== null, 'fresh handle adoption');
      expect(adopted).toBe(h.freshHandles[0]);
      expect(new GruSessionPointer(h.chatDir).current()?.sessionFile).toBe(
        h.freshHandles[0]?.sessionFile,
      );
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('rejects New chat before commit while the supervised slot breaker is open', async () => {
    const h = await makeHarness({ canAdoptFreshGru: () => false });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'breaker-open-reset');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'breaker-open-reset',
          'breaker-open reset rejection',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('bounds never-settling rejected-session cleanup before returning control failure', async () => {
    const never = new Promise<void>(() => {});
    const h = await makeHarness({
      controlTimeoutMs: 25,
      canAdoptFreshGru: () => false,
      freshDisposeHold: never,
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'cleanup-never-settles');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'cleanup-never-settles',
          'bounded rejected-session cleanup',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(h.freshHandles[0]?.disposalStarted).toBe(true);
      expect(h.handle.disposed).toBe(false);
      client.send('old chat remains usable', 'after-bounded-cleanup');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'old chat remains usable'),
        'delivery after bounded cleanup',
      );
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('bounds never-settling post-commit adoption without pinning the reset barrier', async () => {
    const h = await makeHarness({
      controlTimeoutMs: 25,
      adoptFreshGru: () => new Promise<void>(() => {}),
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'adopt-never-settles');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'adopt-never-settles',
          'committed result before adoption timeout',
        ),
      ).toMatchObject({ ok: true, epoch: 1 });
      expect(
        await client.waitFor(
          (frame) => frame.type === 'context' && frame.epoch === 1 && frame.state === 'idle',
          'idle reset state',
        ),
      ).toBeDefined();
      expect(
        await client.waitFor(
          (frame) => frame.type === 'context_event' && frame.action === 'new_chat' && !frame.ok,
          'bounded adoption degradation',
        ),
      ).toMatchObject({ message: expect.stringContaining('supervision is degraded') });
      client.send('usable after adoption timeout', 'after-adoption-timeout');
      await pollUntil(
        () => h.freshHandles[0]?.calls.some((call) => call.text === 'usable after adoption timeout') === true,
        'delivery after adoption timeout',
      );
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('reports committed New chat success and separately surfaces failed supervision adoption', async () => {
    const h = await makeHarness({
      adoptFreshGru: async (fresh) => {
        await fresh.dispose();
        throw new Error('slot inactive');
      },
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.control('new_chat', 'adopt-failed');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'adopt-failed',
          'committed adoption result',
        ),
      ).toMatchObject({ ok: true, epoch: 1 });
      expect(
        await client.waitFor(
          (frame) => frame.type === 'context_event' && frame.action === 'new_chat',
          'supervision degradation event',
        ),
      ).toMatchObject({ ok: false, message: expect.stringContaining('supervision is degraded') });
      expect(new GruSessionPointer(h.chatDir).current()).toMatchObject({ epoch: 1 });
      expect(
        client.frames.some(
          (frame) => frame.type === 'context' && frame.epoch === 1 && !frame.session_active,
        ),
      ).toBe(true);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('refuses startup when the durable replay floor is ahead of the frame log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-ahead-floor-'));
    cleanupDirs.push(dir);
    const chatDir = join(dir, 'chat');
    mkdirSync(chatDir, { recursive: true });
    const sessionFile = join(dir, 'session.jsonl');
    writeFileSync(sessionFile, '');
    const pointer = new GruSessionPointer(chatDir);
    pointer.advance(sessionFile, 1);
    const frameLog = ChatFrameLog.load(chatDir);
    expect(() =>
      createChatServer({
        config: {
          auth: { token: TOKEN },
          workspaceRoot: dir,
          dataDir: dir,
        } as GruCommandConfig,
        frameLog,
        pointer,
        spawnGru: async () => new StubGruHandle(sessionFile),
        spawnFreshGru: async () => new StubGruHandle(join(dir, 'fresh.jsonl'), 'fresh'),
        heartbeatMs: 0,
      }),
    ).toThrow(/replay floor 1 exceeds chat frame high-water 0/);
  });

  it('retries the same unacked words after vanished-session repair initially fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-vanished-retry-'));
    cleanupDirs.push(dir);
    const first = await makeHarness({ reuseDir: dir });
    let vanishedFile = '';
    try {
      const client = await authedClient(first.port, TOKEN, undefined, true);
      client.control('new_chat', 'prepare-vanished-retry');
      await client.waitFor(
        (frame) =>
          frame.type === 'control_result' && frame.request_id === 'prepare-vanished-retry',
        'prepare vanished retry boundary',
      );
      vanishedFile = new GruSessionPointer(first.chatDir).current()!.sessionFile;
      await client.close();
    } finally {
      await first.close();
    }
    rmSync(vanishedFile, { force: true });

    const restarted = await makeHarness({
      reuseDir: dir,
      failFirstSpawn: new Error('repair temporarily unavailable'),
    });
    try {
      const firstAttempt = await authedClient(restarted.port, TOKEN, 0, true);
      firstAttempt.send('retry these exact words', 'vanished-retry-id');
      await firstAttempt.waitFor(
        (frame) => frame.type === 'error' && /could not be reconciled/.test(frame.message),
        'repair failure notice',
      );
      expect(await firstAttempt.closed).toBe(1011);
      expect(
        restarted.frameLog.history.some(
          (frame) => frame.type === 'user' && frame.client_msg_id === 'vanished-retry-id',
        ),
      ).toBe(false);
      expect(
        firstAttempt.frames.some(
          (frame) => frame.type === 'ack' && frame.client_msg_id === 'vanished-retry-id',
        ),
      ).toBe(false);

      const retry = await authedClient(restarted.port, TOKEN, 0, true);
      retry.send('retry these exact words', 'vanished-retry-id');
      await pollUntil(
        () => restarted.handle.calls.some((call) => call.text === 'retry these exact words'),
        'delivery after repair retry',
      );
      const state = new GruSessionPointer(restarted.chatDir).current()!;
      const logged = restarted.frameLog.history.find(
        (frame) => frame.type === 'user' && frame.client_msg_id === 'vanished-retry-id',
      );
      expect(state.epoch).toBe(2);
      expect(logged?.seq).toBeGreaterThan(state.replayFloorSeq);
      await retry.close();
    } finally {
      await restarted.close();
    }
  });

  it('advances the epoch before accepting words when a pointed native session vanished', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-vanished-boundary-'));
    cleanupDirs.push(dir);
    const first = await makeHarness({ reuseDir: dir });
    let vanishedFile = '';
    let highWaterBeforeRepair = 0;
    try {
      const client = await authedClient(first.port, TOKEN, undefined, true);
      client.send('before vanished session', 'before-vanished');
      await client.waitFor(isTurnEndFrame, 'turn before vanished session');
      client.control('new_chat', 'vanished-new-chat');
      await client.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'vanished-new-chat',
        'new chat before vanished session',
      );
      const fresh = first.freshHandles[0]!;
      client.send('fresh words before loss', 'fresh-before-loss');
      await pollUntil(() => fresh.calls.length === 1, 'fresh words delivered before loss');
      vanishedFile = fresh.sessionFile!;
      highWaterBeforeRepair = first.frameLog.highWaterSeq;
      await client.close();
    } finally {
      await first.close();
    }
    rmSync(vanishedFile, { force: true });

    const restarted = await makeHarness({ reuseDir: dir });
    try {
      const client = await authedClient(restarted.port, TOKEN, 0, true);
      client.send('first words after repair', 'after-vanished-repair');
      await pollUntil(
        () => restarted.handle.calls.some((call) => call.text === 'first words after repair'),
        'first delivery after vanished boundary repair',
      );
      const state = new GruSessionPointer(restarted.chatDir).current()!;
      expect(restarted.spawnCalls[0]).toBeNull();
      expect(state).toMatchObject({
        sessionFile: restarted.handle.sessionFile,
        epoch: 2,
        replayFloorSeq: highWaterBeforeRepair,
      });
      const repairedUser = restarted.frameLog.history.find(
        (frame) => frame.type === 'user' && frame.client_msg_id === 'after-vanished-repair',
      );
      expect(repairedUser?.seq).toBeGreaterThan(state.replayFloorSeq);
      // The prompt can land server-side before the ack frame is observed on
      // this socket; wait for the ack instead of racing the poll (flaky pin).
      await client.waitFor(
        (frame) => frame.type === 'ack' && frame.client_msg_id === 'after-vanished-repair',
        'repair word ack',
      );
      await client.close();
    } finally {
      await restarted.close();
    }
  });

  it('publishes a repaired epoch before flushing notices above its replay floor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-e4-repair-notice-order-'));
    cleanupDirs.push(dir);
    const first = await makeHarness({ reuseDir: dir });
    let vanishedFile = '';
    try {
      const client = await authedClient(first.port, TOKEN, undefined, true);
      client.control('new_chat', 'repair-notice-prepare');
      await client.waitFor(
        (frame) => frame.type === 'control_result' && frame.request_id === 'repair-notice-prepare',
        'prepare repair boundary',
      );
      vanishedFile = new GruSessionPointer(first.chatDir).current()!.sessionFile;
      await client.close();
    } finally {
      await first.close();
    }
    rmSync(vanishedFile, { force: true });

    const restarted = await makeHarness({ reuseDir: dir });
    try {
      const client = await authedClient(restarted.port, TOKEN, 0, true);
      restarted.chat.surfaceNotice('notice preserved across repair');
      client.send('trigger repair', 'repair-notice-trigger');
      await client.waitFor(
        (frame) => frame.type === 'notice' && frame.text === 'notice preserved across repair',
        'notice after repaired context',
      );
      const repairedContextIndex = client.frames.findIndex(
        (frame) => frame.type === 'context' && frame.epoch === 2,
      );
      const noticeIndex = client.frames.findIndex(
        (frame) => frame.type === 'notice' && frame.text === 'notice preserved across repair',
      );
      expect(repairedContextIndex).toBeGreaterThanOrEqual(0);
      expect(noticeIndex).toBeGreaterThan(repairedContextIndex);
      const state = new GruSessionPointer(restarted.chatDir).current()!;
      const notice = restarted.frameLog.history.find(
        (frame) => frame.type === 'notice' && frame.text === 'notice preserved across repair',
      );
      expect(notice?.seq).toBeGreaterThan(state.replayFloorSeq);
      await client.close();
    } finally {
      await restarted.close();
    }
  });

  it('aborts New chat if the retiring runtime starts provider compaction during fresh minting', async () => {
    let releaseSpawn!: () => void;
    const h = await makeHarness({
      freshSpawnHold: new Promise<void>((resolve) => {
        releaseSpawn = resolve;
      }),
    });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before reset race', 'reset-compact-race-establish');
      await client.waitFor(isTurnEndFrame, 'reset compact race setup');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'reset-compact-race');
      await client.waitFor(
        (frame) => frame.type === 'context' && frame.state === 'resetting',
        'reset staging',
      );
      h.handle.fire({ type: 'compaction_start' });
      releaseSpawn();
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reset-compact-race',
          'reset race result',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: before?.epoch ?? 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      h.handle.fire({ type: 'compaction_end', success: true });
      client.send('old session still usable', 'reset-compact-race-after');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'old session still usable'),
        'old session after aborted reset',
      );
      await client.close();
    } finally {
      releaseSpawn?.();
      await h.close();
    }
  });

  it('rejects a fresh spawn that reuses the active native session', async () => {
    const h = await makeHarness({ reuseActiveOnFresh: true });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish old native session', 'establish-before-reuse');
      await client.waitFor(isTurnEndFrame, 'establish before reuse');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'reused-fresh');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reused-fresh',
          'reused fresh rejection',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('rejects a fresh path alias that resolves to the active native session', async () => {
    const h = await makeHarness({ reuseActiveAliasOnFresh: true });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before alias reuse', 'establish-before-alias-reuse');
      await client.waitFor(isTurnEndFrame, 'establish before alias reuse');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'reused-alias');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reused-alias',
          'reused alias rejection',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('rejects a fresh hard link that aliases the active native session', async () => {
    const h = await makeHarness({ reuseActiveHardLinkOnFresh: true });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before hard-link reuse', 'establish-before-hard-link-reuse');
      await client.waitFor(isTurnEndFrame, 'establish before hard-link reuse');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'reused-hard-link');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reused-hard-link',
          'reused hard-link rejection',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('rejects a fresh file that reuses the active native session id', async () => {
    const h = await makeHarness({ reuseActiveIdOnFresh: true });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish old native id', 'establish-before-id-reuse');
      await client.waitFor(isTurnEndFrame, 'establish before id reuse');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'reused-id');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'reused-id',
          'reused id rejection',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('a failed durable activation disposes the staged session and keeps the old chat usable', async () => {
    const h = await makeHarness({ failFirstPointerAdvance: new Error('pointer write failed') });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      client.send('establish before pointer failure', 'establish-pointer-failure');
      await client.waitFor(isTurnEndFrame, 'establish before pointer failure');
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'pointer-fail');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'pointer-fail',
          'pointer activation failure',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      expect(h.freshHandles[0]?.disposed).toBe(true);
      expect(h.handle.disposed).toBe(false);
      client.send('old usable after pointer failure', 'after-pointer-failure');
      await pollUntil(
        () => h.handle.calls.some((call) => call.text === 'old usable after pointer failure'),
        'old delivery after pointer failure',
      );
      await client.close();
    } finally {
      await h.close();
    }
  });

  it('a failed fresh spawn leaves the old epoch/session usable', async () => {
    const h = await makeHarness({ failFirstFreshSpawn: new Error('mint failed') });
    try {
      const client = await authedClient(h.port, TOKEN, undefined, true);
      const before = new GruSessionPointer(h.chatDir).current();
      client.control('new_chat', 'new-fail');
      expect(
        await client.waitFor(
          (frame) => frame.type === 'control_result' && frame.request_id === 'new-fail',
          'failed reset',
        ),
      ).toMatchObject({ ok: false, code: 'failed', epoch: 0 });
      expect(new GruSessionPointer(h.chatDir).current()).toEqual(before);
      client.send('old remains usable', 'after-failed-reset');
      await pollUntil(() => h.handle.calls.length === 1, 'old delivery after failed reset');
      expect(h.handle.calls[0]?.text).toBe('old remains usable');
      await client.close();
    } finally {
      await h.close();
    }
  });
});

describe('chat server — Gru awareness (dispatch briefing 2026-09-22)', () => {
  const sampleInjection = (): AwarenessInjection => ({
    text: '[gru awareness · service context — not a user message]\nSince your last turn:\n- job j1: working → in-review',
    coveredThroughSeq: 41,
  });

  it('rides the prepared awareness block ahead of a user prompt and commits only after delivery', async () => {
    const injection = sampleInjection();
    const commits: AwarenessInjection[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => injection,
        commit: (value) => commits.push(value),
      },
    });
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('where are we', 'm1');
      await done;
      // The owner's words follow the block under their own label, so Gru
      // answers them instead of reading them as one more service item.
      expect(harness.handle.calls).toEqual([
        { op: 'prompt', text: `${injection.text}\n\n${OWNER_MESSAGE_LABEL}\nwhere are we`, owner: 'chat' },
      ]);
      expect(commits).toEqual([injection]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('delivers a plain user prompt when the awareness layer has nothing to inject', async () => {
    const commits: AwarenessInjection[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => null,
        commit: (value) => commits.push(value),
      },
    });
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('plain message', 'm1');
      await done;
      expect(harness.handle.calls).toEqual([{ op: 'prompt', text: 'plain message', owner: 'chat' }]);
      expect(commits).toEqual([]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('records owner presence on an accepted turn with no awareness block (GH-119)', async () => {
    const presence: number[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => null,
        commit: () => { throw new Error('no block to commit'); },
        recordOwnerPresence: () => { presence.push(presence.length); },
      },
    });
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('plain message', 'm1');
      await done;
      expect(presence).toEqual([0]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('does not record presence when the awareness layer failed to prepare (GH-119)', async () => {
    const presence: number[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => { throw new Error('ledger offline'); },
        commit: () => {},
        recordOwnerPresence: () => { presence.push(1); },
      },
    });
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('plain message', 'm1');
      await done;
      expect(presence).toEqual([]);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('wakeAwareness starts a turn from the injected block plus the wake instruction', async () => {
    const injection = sampleInjection();
    const commits: AwarenessInjection[] = [];
    const outcomes: { ok: boolean; detail?: string }[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => injection,
        commit: (value) => commits.push(value),
        noteWakeOutcome: (ok, detail) => outcomes.push({ ok, ...(detail !== undefined ? { detail } : {}) }),
      },
    });
    try {
      harness.chat.wakeAwareness();
      await pollUntil(() => harness.handle.calls.length === 1, 'awareness wake turn');
      expect(harness.handle.calls).toEqual([
        { op: 'prompt', text: `${injection.text}\n\n${AWARENESS_WAKE_INSTRUCTION}`, owner: 'chat' },
      ]);
      await pollUntil(() => commits.length === 1, 'awareness wake commit');
      // The wake turn is an ordinary durable turn in the stream (replayable).
      expect(
        harness.frameLog.history.some((frame) => frame.type === 'turn' && frame.state === 'start'),
      ).toBe(true);
      expect(outcomes).toEqual([{ ok: true }]);
    } finally {
      await harness.close();
    }
  });

  it('a wake held behind a live turn ends that turn\'s wait on background work, then runs (#471 follow-up)', async () => {
    const injection = sampleInjection();
    const harness = await makeHarness({ awareness: { prepare: () => injection, commit: () => {} } });
    try {
      const client = await authedClient(harness.port, TOKEN, undefined, true);
      let release!: () => void;
      harness.handle.nextHold = new Promise<void>((resolve) => { release = resolve; });
      client.send('start the dev server', 'background-wait-1');
      await pollUntil(() => harness.handle.calls.length === 1, 'held chat turn');
      harness.chat.wakeAwareness();
      expect(harness.handle.endBackgroundWaitCalls).toBe(1);
      release();
      await pollUntil(() => harness.handle.calls.length === 2, 'the wake turn after it');
      expect(harness.handle.calls[1]?.text).toContain(AWARENESS_WAKE_INSTRUCTION);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('a wake held behind a running wake turn ends that turn\'s wait on background work (#471 follow-up)', async () => {
    const injection = sampleInjection();
    const harness = await makeHarness({ awareness: { prepare: () => injection, commit: () => {} } });
    try {
      let release!: () => void;
      harness.handle.nextHold = new Promise<void>((resolve) => { release = resolve; });
      harness.chat.wakeAwareness();
      await pollUntil(() => harness.handle.calls.length === 1, 'held wake turn');
      harness.chat.wakeAwareness();
      expect(harness.handle.endBackgroundWaitCalls).toBe(1);
      release();
      await pollUntil(() => harness.handle.calls.length === 2, 'the trailing wake turn');
    } finally {
      await harness.close();
    }
  });

  it('a wake held while Gru is still being started ends the wait of the turn that then starts (#471 follow-up)', async () => {
    const injection = sampleInjection();
    let releaseSpawn!: () => void;
    const spawnHold = new Promise<void>((resolve) => { releaseSpawn = resolve; });
    let spawning = false;
    const sessionDir = mkdtempSync(join(tmpdir(), 'gru-command-chat-wake-spawn-'));
    cleanupDirs.push(sessionDir);
    const sessionFile = join(sessionDir, 'held-spawn-gru.jsonl');
    writeFileSync(sessionFile, '');
    const gru = new StubGruHandle(sessionFile, 'held-spawn-gru');
    const harness = await makeHarness({
      awareness: { prepare: () => injection, commit: () => {} },
      spawnGru: async () => { spawning = true; await spawnHold; return gru; },
    });
    try {
      const client = await authedClient(harness.port, TOKEN, undefined, true);
      client.send('start the dev server', 'background-wait-spawn');
      await pollUntil(() => spawning, 'Gru spawn held');
      harness.chat.wakeAwareness();
      expect(gru.endBackgroundWaitCalls).toBe(0);
      releaseSpawn();
      await pollUntil(() => gru.calls.length >= 1, 'the chat turn');
      expect(gru.endBackgroundWaitCalls).toBe(1);
      await client.close();
    } finally {
      releaseSpawn();
      await harness.close();
      await gru.dispose();
    }
  });

  it('logs the accepted wake context as a replayable service notice, never the instruction (GH-114)', async () => {
    const injection = sampleInjection();
    const harness = await makeHarness({
      awareness: { prepare: () => injection, commit: () => {} },
    });
    try {
      const live = await authedClient(harness.port);
      harness.chat.wakeAwareness();
      await pollUntil(() => harness.handle.calls.length === 1, 'awareness wake turn');
      await pollUntil(
        () => harness.frameLog.history.some((frame) => frame.type === 'notice'),
        'wake context notice',
      );
      const logged = harness.frameLog.history.find((frame) => frame.type === 'notice') as { text: string };
      expect(logged.text).toContain('Wake context');
      expect(logged.text).toContain('job j1: working → in-review');
      expect(logged.text).not.toContain(AWARENESS_WAKE_INSTRUCTION);
      expect(logged.text).not.toContain('[gru awareness · service context');
      // A fresh page replays it from the durable log.
      const replay = await authedClient(harness.port);
      await replay.waitForCount(1 + harness.frameLog.highWaterSeq);
      expect(replay.frames.some((f) => f.type === 'notice' && String((f as { text?: string }).text).includes('Wake context'))).toBe(true);
      await live.close();
      await replay.close();
    } finally {
      await harness.close();
    }
  });

  it('#219: the wake prompt is re-read after the awaited spawn — never the stale pre-spawn block', async () => {
    const stale = sampleInjection();
    const fresh: AwarenessInjection = {
      text: '[gru awareness · service context — not a user message]\n- only-still-eligible remains',
      coveredThroughSeq: 42,
    };
    const prepares: (string | null)[] = [];
    const commits: AwarenessInjection[] = [];
    const outcomes: boolean[] = [];
    const harness = await makeHarness({ awareness: {
      admitWake: () => true,
      prepare: () => {
        // First call: pre-spawn composition (a row later closed or became
        // covered). Second call: the admission-boundary re-read (issue
        // #102) — only the still-eligible ids render.
        const value = prepares.length === 0 ? stale : fresh;
        prepares.push(value.text);
        return value;
      },
      commit: (value) => commits.push(value),
      noteWakeOutcome: (ok) => outcomes.push(ok),
    } });
    try {
      harness.chat.wakeAwareness();
      await pollUntil(() => harness.handle.calls.length === 1, 'awareness wake turn');
      // The delivered prompt carries the RE-READ block: the stale row text
      // is gone, the eligible row text is in.
      expect(harness.handle.calls).toEqual([
        { op: 'prompt', text: `${fresh.text}\n\n${AWARENESS_WAKE_INSTRUCTION}`, owner: 'chat' },
      ]);
      expect(prepares).toHaveLength(2);
      expect(commits).toEqual([fresh]);
      expect(outcomes).toEqual([true]);
    } finally {
      await harness.close();
    }
  });

  it('receipts a wake at turn start while its tool is still running and records a later turn failure separately', async () => {
    let rejectTurn!: (error: Error) => void;
    const hold = new Promise<void>((_resolve, reject) => { rejectTurn = reject; });
    const injection = { ...sampleInjection(), notificationIds: ['machine-id'] };
    const events: string[] = [];
    const harness = await makeHarness({
      awareness: {
        prepare: () => injection,
        commit: () => { events.push('committed'); },
        noteWakeOutcome: (ok) => { events.push(ok ? 'delivered' : 'retry'); },
        noteWakeTurnFailure: (detail, delivered) => { events.push(`failed: ${detail}: ${delivered.notificationIds?.[0]}`); },
      },
    });
    harness.handle.nextHold = hold;
    try {
      harness.chat.wakeAwareness();
      await pollUntil(() => events.includes('delivered'), 'wake receipt while turn held');
      expect(events).toEqual(['committed', 'delivered']);
      expect(harness.frameLog.hasOpenTurn).toBe(true);
      rejectTurn(new Error('tool stopped'));
      await pollUntil(() => events.length === 3, 'late wake failure');
      expect(events).toEqual(['committed', 'delivered', 'failed: tool stopped: machine-id']);
    } finally {
      await harness.close();
    }
  });

  it('G26/G27 receipts passive context at accepted turn start, before a long failing tool settles', async () => {
    let rejectTurn!: (error: Error) => void;
    const hold = new Promise<void>((_resolve, reject) => { rejectTurn = reject; });
    const injection = sampleInjection();
    const commits: AwarenessInjection[] = [];
    const harness = await makeHarness({ awareness: { prepare: () => injection, commit: (value) => { commits.push(value); } } });
    harness.handle.nextHold = hold;
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('inspect mailbox', 'passive');
      await pollUntil(() => harness.frameLog.hasOpenTurn, 'accepted passive turn');
      expect(commits).toEqual([injection]);
      rejectTurn(new Error('tool failed after acceptance'));
      await done;
      expect(commits).toEqual([injection]);
      await client.close();
    } finally { rejectTurn(new Error('test cleanup')); await harness.close(); }
  });

  it('reports an automatic spawn failure so the awareness policy can retry the same notification', async () => {
    const injection = { ...sampleInjection(), notificationIds: ['machine-id'] };
    const outcomes: { ok: boolean; ids?: readonly string[] }[] = [];
    const harness = await makeHarness({
      failFirstSpawn: new Error('provider unavailable'),
      awareness: {
        prepare: () => injection,
        commit: () => {},
        noteWakeOutcome: (ok, _detail, delivered) => outcomes.push({ ok, ...(delivered?.notificationIds !== undefined ? { ids: delivered.notificationIds } : {}) }),
      },
    });
    try {
      harness.chat.wakeAwareness();
      await pollUntil(() => outcomes.length === 1, 'failed automatic spawn reported');
      expect(outcomes).toEqual([{ ok: false }]);
      expect(harness.handle.calls).toHaveLength(0);
      harness.chat.wakeAwareness();
      await pollUntil(() => outcomes.length === 2, 'automatic spawn retry');
      expect(outcomes[1]).toEqual({ ok: true, ids: ['machine-id'] });
      expect(harness.handle.calls[0]?.text).toContain('machine attention');
    } finally {
      await harness.close();
    }
  });

  it('GH-305 mailbox attention requested mid-turn coalesces into one same-session trailing turn', async () => {
    const injection = { ...sampleInjection(), text: '[gru awareness] FOR GRU mailbox job:blocked basis=exact state=needs-gru owner=gru', notificationIds: ['mailbox:delivery-key'] };
    let releaseTurn!: () => void;
    const hold = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    const harness = await makeHarness({
      awareness: {
        prepare: () => injection,
        commit: () => {},
      },
    });
    harness.handle.nextHold = hold;
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('busy now', 'm1');
      await pollUntil(() => harness.handle.calls.length === 1, 'user turn live');
      harness.chat.wakeAwareness();
      harness.chat.wakeAwareness();
      harness.chat.wakeAwareness();
      // Mid-turn: never steered into the live conversation.
      expect(harness.handle.calls).toHaveLength(1);
      releaseTurn();
      await done;
      await pollUntil(() => harness.handle.calls.length === 2, 'trailing wake turn');
      expect(harness.handle.calls[1]).toMatchObject({ op: 'prompt', owner: 'chat' });
      expect(harness.handle.calls[1]?.text).toContain(AWARENESS_WAKE_INSTRUCTION);
      expect(harness.handle.calls[1]?.text).toContain('FOR GRU mailbox job:blocked basis=exact state=needs-gru owner=gru');
      expect(harness.spawnCalls).toHaveLength(1);
      await client.close();
    } finally {
      await harness.close();
    }
  });

  it('rechecks wake admission after a held user turn before opening the trailing turn', async () => {
    let releaseTurn!: () => void;
    const held = new Promise<void>((resolve) => { releaseTurn = resolve; });
    let allowed = true;
    const outcomes: boolean[] = [];
    const harness = await makeHarness({ awareness: {
      admitWake: () => allowed,
      prepare: () => sampleInjection(),
      commit: () => {},
      noteWakeOutcome: (ok) => outcomes.push(ok),
    } });
    harness.handle.nextHold = held;
    try {
      const client = await authedClient(harness.port);
      const done = nextTurnEnd(client);
      client.send('busy before quiet hours', 'm1');
      await pollUntil(() => harness.handle.calls.length === 1, 'held user turn');
      harness.chat.wakeAwareness();
      allowed = false; // time entered quiet hours while wake was queued
      releaseTurn();
      await done;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(harness.handle.calls).toHaveLength(1);
      expect(outcomes).toEqual([]);
      allowed = true; // awareness timer opens the next eligible window
      harness.chat.wakeAwareness();
      await pollUntil(() => harness.handle.calls.length === 2, 'admitted trailing wake');
      expect(outcomes).toEqual([true]);
      await client.close();
    } finally { await harness.close(); }
  });

  it('a wake with nothing to inject neither spawns a session nor burns a turn', async () => {
    const harness = await makeHarness({
      awareness: {
        prepare: () => null,
        commit: () => {},
      },
    });
    try {
      harness.chat.wakeAwareness();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(harness.handle.calls).toEqual([]);
      expect(harness.spawnCalls).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});

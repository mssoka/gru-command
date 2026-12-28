/**
 * Board client (E6): fetches the snapshot over the authenticated HTTP API
 * and keeps it live via the /board/ws push. Reconnects with backoff; a
 * reconnect refetches the snapshot from HTTP first (the WS push starts
 * from a fresh auth anyway — snapshots are idempotent, so there is no
 * replay contract to honor).
 */

import {
  BOARD_WS_PATH,
  isNotificationView,
  isValidLessonProposal,
  isValidLessonProposalDecision,
  isValidSnapshot,
  withoutMalformedBreakRoom,
  parseBoardServerFrame,
  type BoardSnapshot,
  type LessonProposalDecisionView,
  type LessonProposalView,
  type NotificationDecisionView,
  type NotificationView,
  type TranscriptInfo,
  type TranscriptPage,
  type TranscriptSearchResult,
} from './board-protocol.js';
import { parseRollReply, type RollView } from './board-update.js';

export interface ReceiptPage {
  readonly receipts: readonly NotificationView[];
  readonly nextOffset: number;
  readonly hasMore: boolean;
}

export type BoardConnectionState =
  | 'idle'
  | 'connecting'
  | 'authenticating'
  | 'open'
  /** No inbound frame inside the liveness window — the socket is presumed
   * dead (sleep-killed/zombie) and recovery is already under way. */
  | 'stale'
  | 'reconnecting'
  | 'offline';

export type BoardSnapshotSource = 'http' | 'push';

export interface BoardClientEvents {
  connection(state: BoardConnectionState): void;
  snapshot(snapshot: BoardSnapshot, source?: BoardSnapshotSource): void;
  /** Current membership is unavailable; retained rows/counts are last-known only. */
  unavailable?(message: string): void;
  /** Fatal (bad token) — pairing must redo. */
  fatal(message: string): void;
}

export interface BoardClientOptions {
  readonly token: string;
  readonly host: string;
  readonly secure?: boolean;
  readonly webSocketCtor?: new (url: string) => WebSocket;
  readonly fetchImpl?: typeof fetch;
  /** No inbound frame for this long ⇒ the socket is presumed dead.
   * Default 2.5× the server's 30 s ping cadence. */
  readonly livenessWindowMs?: number;
  /** How often the liveness clock is checked. */
  readonly livenessCheckMs?: number;
}

const BACKOFF_MS = [800, 1_600, 3_200, 6_400, 12_000] as const;
const DEFAULT_LIVENESS_WINDOW_MS = 75_000;
const DEFAULT_LIVENESS_CHECK_MS = 5_000;
/** R7-05: board snapshots and owner-review GETs are bounded across fetch and body reads. */
const HTTP_REQUEST_DEADLINE_MS = 15_000;
/** R7-04: trailing refetches run back to back this many times in a chain... */
const TRAILING_BURST = 2;
/** ...then wait, capped — owed demand is kept, never dropped. */
const TRAILING_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000] as const;

/** The card kinds whose decision the owner makes: one per owner-reserved
 * action the server carries out from the card (#523, #565). Every other card
 * records `web`. */
const OWNER_RESERVED_DECISION_KINDS: ReadonlySet<string> = new Set([
  'owner-approval.directive-abandon',
  'owner-approval.rebrief-abandon',
  'owner-approval.recovery-owner-resolution',
  'owner-approval.recovery-owner-stop',
]);

/** The wait before trailing refetch number `run + 1` of one chain. */
function trailingDelay(run: number): number {
  if (run < TRAILING_BURST) return 0;
  return TRAILING_BACKOFF_MS[Math.min(run - TRAILING_BURST, TRAILING_BACKOFF_MS.length - 1)] ?? 8_000;
}

export class BoardClient {
  private socket: WebSocket | null = null;
  private state: BoardConnectionState = 'idle';
  private attempts = 0;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Last inbound frame (any parsed frame, incl. server pings). */
  private lastFrameAt = 0;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private readonly options: BoardClientOptions;
  private readonly webSocketCtor: new (url: string) => WebSocket;
  private readonly fetchImpl: typeof fetch;
  /** Pushes and connection loss invalidate HTTP snapshots requested before them. */
  private snapshotEpoch = 0;
  /** The newest HTTP snapshot request; older answers are dropped. */
  private fetchSeq = 0;
  /** One trailing refetch is in flight or waiting (C13); later discards coalesce. */
  private trailingRefetch = false;
  /** An authoritative answer is owed: set by a discarded answer, met only
   * by a delivered one (R8-02) or stop(). */
  private refreshOwed = false;
  /** Trailing refetches started in the current chain (R7-04). */
  private trailingRun = 0;
  /** A trailing refetch waiting out its backoff (R7-04). */
  private trailingTimer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by stop(): a chain from before it never acts again. */
  private trailingGeneration = 0;
  /** In-flight snapshot requests, cancelled by stop() (R7-05). */
  private readonly snapshotRequests = new Set<AbortController>();
  /** Settles when the newest snapshot read does; null while none is in
   * flight. A trailing read never overtakes it. */
  private newestRead: Promise<void> | null = null;

  constructor(
    options: BoardClientOptions,
    private readonly events: BoardClientEvents,
  ) {
    this.options = options;
    this.webSocketCtor = options.webSocketCtor ?? WebSocket;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  getState(): BoardConnectionState {
    return this.state;
  }

  private setState(state: BoardConnectionState): void {
    this.state = state;
    this.events.connection(state);
  }

  connect(): void {
    this.stopped = false;
    this.startLivenessWatch();
    void this.refetchSnapshot();
    this.openSocket();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // Queued and in-flight snapshot work belongs to this session (R7-04/05).
    if (this.trailingTimer !== null) clearTimeout(this.trailingTimer);
    this.trailingTimer = null;
    this.trailingGeneration += 1;
    this.trailingRefetch = false;
    this.refreshOwed = false;
    this.trailingRun = 0;
    for (const request of this.snapshotRequests) request.abort();
    this.snapshotRequests.clear();
    this.stopLivenessWatch();
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onclose = null;
      socket.onmessage = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        /* already gone */
      }
    }
    this.setState('offline');
  }

  /**
   * Wake hook (document visibilitychange → visible, window 'online').
   * Refetches the snapshot unconditionally — a phone that slept for an
   * hour must show now, not the frozen frame — and re-verifies socket
   * liveness: a socket silent past the window is force-reopened, and a
   * pending backoff timer is accelerated instead of waited out.
   */
  wake(): void {
    if (this.stopped) return;
    void this.refetchSnapshot();
    if (this.socket !== null) {
      if (Date.now() - this.lastFrameAt > this.livenessWindowMs) this.forceReopen();
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.openSocket();
    }
  }

  private get livenessWindowMs(): number {
    return this.options.livenessWindowMs ?? DEFAULT_LIVENESS_WINDOW_MS;
  }

  private startLivenessWatch(): void {
    if (this.livenessTimer !== null) return;
    this.livenessTimer = setInterval(
      () => this.checkLiveness(),
      this.options.livenessCheckMs ?? DEFAULT_LIVENESS_CHECK_MS,
    );
  }

  private stopLivenessWatch(): void {
    if (this.livenessTimer !== null) clearInterval(this.livenessTimer);
    this.livenessTimer = null;
  }

  /** A socket with no inbound frame past the window is presumed dead —
   * sleep-killed sockets fire no close event, so waiting on onclose is how
   * the board used to freeze. Force the reopen; the reconnect path
   * refetches the snapshot and the board resumes without a manual reload. */
  private checkLiveness(): void {
    if (this.stopped || this.socket === null) return;
    if (Date.now() - this.lastFrameAt <= this.livenessWindowMs) return;
    this.setState('stale');
    this.forceReopen(true);
  }

  /** Detach and close the current socket, then schedule the standard
   * reconnect (refetch + reopen). Detaching matters: a zombie close() may
   * never fire, and a late onclose must not double-schedule. When
   * `fromStale` is set the 'stale' state persists through the backoff so
   * the dot shows why the board is behind. */
  private forceReopen(fromStale = false): void {
    this.snapshotEpoch += 1; // A pre-disconnect HTTP answer cannot clear the stale fence.
    const socket = this.socket;
    this.socket = null;
    if (socket !== null) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        /* already gone */
      }
    }
    this.scheduleReconnect(fromStale);
  }

  private openSocket(): void {
    if (this.stopped) return;
    this.setState(this.attempts === 0 ? 'connecting' : 'reconnecting');
    const ws = new this.webSocketCtor(
      `${this.options.secure === true ? 'wss' : 'ws'}://${this.options.host}${BOARD_WS_PATH}`,
    );
    this.socket = ws;
    this.lastFrameAt = Date.now();
    ws.onopen = () => {
      if (this.socket !== ws) return;
      this.setState('authenticating');
      ws.send(JSON.stringify({ type: 'auth', token: this.options.token }));
    };
    ws.onmessage = (event: MessageEvent) => {
      if (this.socket !== ws) return; // stale socket from a prior attempt
      let raw: unknown;
      try {
        raw = JSON.parse(String(event.data));
      } catch {
        return; // ignore noise; the snapshot contract has no half-frames
      }
      const frame = parseBoardServerFrame(raw);
      if (frame === null) return;
      // ANY parsed frame proves the socket is alive — pings included.
      this.lastFrameAt = Date.now();
      if (this.state === 'stale') this.setState('reconnecting');
      if (frame.type === 'auth_ok') return; // Authentication is not a fresh snapshot.
      if (frame.type === 'board') {
        this.attempts = 0;
        this.setState('open');
        this.snapshotEpoch += 1;
        this.events.snapshot(frame.snapshot, 'push');
        return;
      }
      if (frame.type === 'ping') return;
      if (frame.fatal) {
        this.stop();
        this.events.fatal(frame.message);
      } else {
        this.snapshotEpoch += 1; // A pre-error HTTP answer cannot clear this failure.
        this.events.unavailable?.(frame.message);
        this.setState('offline');
      }
    };
    ws.onclose = () => {
      if (this.socket !== ws) return; // already force-reopened
      this.snapshotEpoch += 1; // A pre-disconnect HTTP answer cannot restore stale actions.
      this.socket = null;
      if (this.stopped) return;
      this.scheduleReconnect();
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleReconnect(keepStaleState = false): void {
    const backoff = BACKOFF_MS[Math.min(this.attempts, BACKOFF_MS.length - 1)];
    const delay = backoff ?? 12_000;
    this.attempts += 1;
    if (!keepStaleState) this.setState('reconnecting');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.refetchSnapshot(); // catch up on what was missed
        this.openSocket();
      }
    }, delay);
  }

  private async api<T>(path: string, signal?: AbortSignal): Promise<T> {
    // Relative paths: the API is served from the same origin as the UI in
    // production, and vite's dev proxy carries /api to the mock.
    const doFetch = this.fetchImpl;
    const res = await doFetch(path, {
      headers: { authorization: `Bearer ${this.options.token}` },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return this.refused(path, res);
    return (await res.json()) as T;
  }

  /** A non-2xx answer as a BoardApiError with the server's reason. A
   * stopped client's late 401 never unpairs the session that replaced it —
   * it belongs to the old pairing. */
  private async refused(path: string, res: Response): Promise<never> {
    // A refused pairing ends this client AT ONCE (R10-01) — before its error
    // body is read (which may never finish): stop() cancels the refresh
    // chain, its debt, any waiting retry and every in-flight request, so
    // nothing polls after a fatal answer.
    if (res.status === 401 && !this.stopped) {
      this.stop();
      this.events.fatal('unauthorized (board api)');
    }
    let code: string | null = null;
    let detail: string | null = null;
    try {
      const body = (await res.json()) as { error?: unknown; code?: unknown; detail?: unknown };
      // Domain refusals carry a transport-level `error` (for example,
      // `decision_refused`) and a more precise `code` (for example,
      // `decision_recorded`). Callers need the latter to reconcile stale
      // owner choices instead of presenting the conflict as retryable.
      code = typeof body.code === 'string' ? body.code : typeof body.error === 'string' ? body.error : null;
      detail = typeof body.detail === 'string' ? body.detail : null;
    } catch {
      /* a non-JSON error body keeps the status alone */
    }
    throw new BoardApiError(path, res.status, code, detail);
  }

  /** One-shot HTTP snapshot fetch (initial load + reconnect catch-up). */
  refetchSnapshot(): Promise<void> {
    const read = this.readSnapshot();
    const settled = read.then(
      () => { if (this.newestRead === settled) this.newestRead = null; },
      () => { if (this.newestRead === settled) this.newestRead = null; },
    );
    this.newestRead = settled;
    return read;
  }

  private async readSnapshot(): Promise<void> {
    const request = ++this.fetchSeq;
    const epoch = this.snapshotEpoch;
    try {
      // A malformed Break Room hides the card, never the board.
      const snapshot = withoutMalformedBreakRoom(await this.snapshotWithinDeadline());
      if (!isValidSnapshot(snapshot)) throw new Error('board api returned a malformed snapshot');
      // Only the newest answer, and only if no pushed snapshot arrived since
      // it was asked for: an older HTTP answer never overwrites newer truth.
      // A stopped (re-paired) client's late answer never reaches the board.
      if (this.stopped || request !== this.fetchSeq) return;
      if (epoch === this.snapshotEpoch) {
        this.events.snapshot(snapshot, 'http');
        this.demandMet();
      } else {
        // C13: the push that won may itself be OLDER (queued before a
        // decision this answer already shows). The authoritative answer is
        // owed until one is delivered (R8-02) — asked for by one coalesced
        // trailing refetch; a refetch already trailing keeps it (R6-04).
        this.refreshOwed = true;
        if (!this.trailingRefetch) this.startTrailingRefetch();
      }
    } catch (error) {
      // The connection state carries the error surface. The newest request
      // failing or timing out still owes its answer (R9-01): it is asked
      // for again through the same bounded trailing chain. A refused
      // pairing (401) is fatal, never retried; an older request's failure
      // is covered by the newer one.
      if (this.stopped || request !== this.fetchSeq) return;
      if (error instanceof BoardApiError && error.status === 401) return;
      if (epoch !== this.snapshotEpoch) return; // New pushed evidence supersedes this old failure.
      this.events.unavailable?.(error instanceof Error ? error.message : String(error));
      this.refreshOwed = true;
      if (!this.trailingRefetch) this.startTrailingRefetch();
    }
  }

  /** GET /api/board, fetch and body alike, bounded by a private deadline
   * (R7-05): a hung request is cancelled and rejects, so the trailing
   * refetch it holds is released and owed demand drains. */
  private async snapshotWithinDeadline(): Promise<unknown> {
    const request = new AbortController();
    this.snapshotRequests.add(request);
    const expired = new Promise<never>((_, reject) => {
      request.signal.addEventListener('abort', () => reject(new Error('board snapshot request abandoned')), { once: true });
    });
    const timer = setTimeout(() => request.abort(), HTTP_REQUEST_DEADLINE_MS);
    try {
      return await Promise.race([this.api<unknown>('/api/board', request.signal), expired]);
    } finally {
      clearTimeout(timer);
      this.snapshotRequests.delete(request);
    }
  }

  /** A newest, epoch-matched answer landed: every owed refresh is met, a
   * trailing refetch waiting out its backoff is cancelled (R8-02), and the
   * whole trailing chain is retired — even one whose request is still in
   * flight and was overtaken (#275). Advancing the generation means that
   * request's continuation can never start another chain, and a fresh
   * failure may start its own at once instead of waiting on the old
   * request's deadline. */
  private demandMet(): void {
    this.refreshOwed = false;
    if (this.trailingTimer !== null) clearTimeout(this.trailingTimer);
    this.trailingTimer = null;
    this.trailingGeneration += 1;
    this.trailingRefetch = false;
    this.trailingRun = 0;
  }

  private startTrailingRefetch(): void {
    const generation = this.trailingGeneration;
    this.trailingRefetch = true;
    this.trailingRun += 1;
    void this.refetchSnapshot().finally(() => this.continueTrailing(generation));
  }

  /** A trailing read settled: end the chain, or ask again when still owed. */
  private continueTrailing(generation: number): void {
    if (generation !== this.trailingGeneration) return; // stop() or a delivery released the chain
    if (!this.refreshOwed || this.stopped) {
      this.trailingRefetch = false;
      this.trailingRun = 0;
      return;
    }
    // Overtaken by a newer read still in flight: if that one delivers, it
    // is the owed answer, and asking again now would only discard it. The
    // chain waits for it and looks again.
    const newer = this.newestRead;
    if (newer !== null) {
      void newer.then(() => this.continueTrailing(generation));
      return;
    }
    // Still owed: discarded again, failed, timed out or superseded by a
    // request that did not deliver (R8-02). R7-04: under sustained pushes
    // every answer is discarded; a short burst runs back to back, then the
    // chain backs off (capped), so a GET never loops unbounded.
    const delay = trailingDelay(this.trailingRun);
    if (delay === 0) {
      this.startTrailingRefetch();
      return;
    }
    this.trailingTimer = setTimeout(() => {
      this.trailingTimer = null;
      this.resumeTrailing(generation);
    }, delay);
  }

  /** The backoff is over: ask again, unless a newer read is in flight —
   * then wait for it, as continueTrailing does. */
  private resumeTrailing(generation: number): void {
    if (generation !== this.trailingGeneration || this.stopped) return;
    const newer = this.newestRead;
    if (newer !== null) {
      void newer.then(() => this.resumeTrailing(generation));
      return;
    }
    this.startTrailingRefetch();
  }

  listTranscripts(): Promise<{ transcripts: readonly TranscriptInfo[] }> {
    return this.api<{ transcripts: readonly TranscriptInfo[] }>('/api/transcripts');
  }

  /** D3: paged closed-receipt history for the bell's FEED section. The
   * snapshot carries only the newest receipt window; this fetches older
   * pages on demand with the raw-row offset cursor. */
  fetchReceipts(offset = 0, limit = 30): Promise<ReceiptPage> {
    const params = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    return this.api<ReceiptPage>(`/api/notifications/receipts?${params.toString()}`);
  }

  pageTranscript(file: string, opts: { before?: number; limit?: number } = {}): Promise<TranscriptPage> {
    const params = new URLSearchParams({ file });
    if (opts.before !== undefined) params.set('before', String(opts.before));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    return this.api<TranscriptPage>(`/api/transcripts/file?${params.toString()}`);
  }

  searchTranscript(file: string, query: string): Promise<TranscriptSearchResult> {
    const params = new URLSearchParams({ file, q: query });
    return this.api<TranscriptSearchResult>(`/api/transcripts/file?${params.toString()}`);
  }

  /** E7: display receipt (shown:true doctrine) — idempotent per surface.
   * Resolves true when the receipt landed; false on failure (the caller
   * unmarks so a later surface upgrade retries). */
  async markNotificationShown(id: string, surface: string): Promise<boolean> {
    try {
      await this.postApi(`/api/notifications/${encodeURIComponent(id)}/shown`, { surface });
      return true;
    } catch {
      return false; // a lost receipt never blocks rendering
    }
  }

  /** The pending Book of Lessons proposal, for the owner's review. */
  async getLessonProposal(signal?: AbortSignal): Promise<LessonProposalView> {
    const request = new AbortController();
    let deadlineExpired = false;
    const timeoutMessage = `lesson proposal review timed out after ${HTTP_REQUEST_DEADLINE_MS / 1000} seconds`;
    let rejectAborted!: (error: Error) => void;
    const aborted = new Promise<never>((_resolve, reject) => { rejectAborted = reject; });
    const onAbort = (): void => {
      rejectAborted(deadlineExpired ? new Error(timeoutMessage) : new DOMException('aborted', 'AbortError'));
    };
    request.signal.addEventListener('abort', onAbort, { once: true });
    const abortFromCaller = (): void => request.abort();
    if (signal?.aborted) request.abort();
    else signal?.addEventListener('abort', abortFromCaller, { once: true });
    const deadline = setTimeout(() => {
      deadlineExpired = true;
      request.abort();
    }, HTTP_REQUEST_DEADLINE_MS);
    try {
      const proposal = await Promise.race([
        this.api<unknown>('/api/lessons/proposal', request.signal),
        aborted,
      ]);
      if (!isValidLessonProposal(proposal)) throw new Error('lesson proposal review is malformed');
      return proposal;
    } finally {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abortFromCaller);
      request.signal.removeEventListener('abort', onAbort);
    }
  }

  /** The owner's decision on a lesson proposal — the ONLY way it closes
   * (owner decision 2026-10-07); the snapshot then retires the row. */
  /** Accept all / Reject all — or, with `drop`, "Save my choices": an
   * Accept that leaves the named changes out (owner request 2026-11-26). */
  async decideLessonProposal(id: string, decision: 'accept' | 'reject', drop: readonly string[] = []): Promise<LessonProposalDecisionView> {
    const { status, body } = await this.postApiWithStatus(
      `/api/lessons/proposal/${encodeURIComponent(id)}/${decision}`,
      drop.length > 0 ? { drop: [...drop] } : {},
    );
    const expected = decision === 'accept' ? 'accepted' : 'rejected';
    // C9: a reply counts only when it answers THIS request — this proposal,
    // this choice — in its own phase: 200 finished, 202 recorded but
    // incomplete. Anything else leaves the outcome unconfirmed.
    if (!isValidLessonProposalDecision(body) || body.id !== id || body.decision !== expected ||
      !((status === 200 && body.incomplete !== true) || (status === 202 && body.incomplete === true))) {
      throw new Error(`the server's reply (HTTP ${status}) does not confirm this ${decision}`);
    }
    return body;
  }

  /** MERGE on a ready row: GC merges the job's GitHub pull request at
   * exactly `sha`, or refuses with the reason. */
  async mergeOwnerPr(jobId: string, sha: string): Promise<void> {
    const body = await this.postApi('/api/merge/owner', { jobId, sha });
    if (typeof body !== 'object' || body === null || (body as { readonly merged?: unknown }).merged !== true) {
      throw new Error('the server did not confirm the merge');
    }
  }

  /** Undo of a merge GC made (#712): GitHub opens a pull request that
   * reverts it, for the owner to merge. */
  async undoAutoMerge(notificationId: string): Promise<AutoMergeUndoView> {
    const body = await this.postApi('/api/merge/undo', { notificationId });
    if (!isAutoMergeUndoView(body)) throw new Error('the server\'s reply does not name the revert pull request');
    return body;
  }

  /** Issue #746: record the owner's waiver for one owner-only game test
   * check. The server records the reason and never reads it as a pass. */
  async waiveTestChecklist(jobId: string, itemId: string, reason: string): Promise<void> {
    const body = await this.postApi('/api/test-checklist/waiver', { job_id: jobId, item_id: itemId, reason });
    if (typeof body !== 'object' || body === null || (body as { readonly recorded?: unknown }).recorded !== true) {
      throw new Error('the server did not confirm the checklist waiver');
    }
  }

  /** #749 review (#6): the owner ticks one owner-only game test check done
   * for the reviewed commit; it releases an automatic merge held on it. */
  async tickTestChecklist(jobId: string, itemId: string): Promise<void> {
    const body = await this.postApi('/api/test-checklist/done', { job_id: jobId, item_id: itemId });
    if (typeof body !== 'object' || body === null || (body as { readonly recorded?: unknown }).recorded !== true) {
      throw new Error('the server did not confirm the checklist tick');
    }
  }

  /** E7: human ack (feed/notice clearance; machine rows refuse). */
  async ackNotification(id: string): Promise<void> {
    await this.postApi(`/api/notifications/${encodeURIComponent(id)}/ack`, { by: 'web' });
  }

  /** Record the owner's typed decision (owner release 2026-10-11). The
   * server validates both the option and the displayed decision snapshot;
   * the returned row carries the authoritative decided state. Recording a
   * decision is not completion — the row stays until its producer resolves it.
   *
   * `kind` is the card's kind: an owner-reserved action's proposal (#523,
   * #565) records its decider as `owner` so the server's follow-through may
   * carry the action out, and every other card keeps `web`.
   *
   * `note` is the owner's words from the card's "Add context or ask" box,
   * sent only when there are some (the server trims, bounds and stores it). */
  async decideNotification(
    id: string,
    optionId: string,
    expectedDecision: NotificationDecisionView,
    kind: string,
    note: string | null = null,
  ): Promise<NotificationView> {
    const { body } = await this.postApiWithStatus(`/api/notifications/${encodeURIComponent(id)}/decision`, {
      optionId,
      by: OWNER_RESERVED_DECISION_KINDS.has(kind) ? 'owner' : 'web',
      expectedDecision,
      ...(note === null ? {} : { note }),
    });
    if (!isNotificationView(body)) throw new Error('decision reply is malformed');
    return body;
  }

  /** One PR media capture's bytes (docs/PR-MEDIA.md) for the FOR YOU
   * previews: fetched with the pairing token, since an <img> or <video>
   * cannot send it, and handed back as a Blob for an object URL. */
  async fetchMedia(id: string, signal?: AbortSignal): Promise<Blob> {
    const path = `/api/media/${encodeURIComponent(id)}`;
    // A local, as every call here: invoking `fetch` as a method of this
    // client throws "Illegal invocation" in browsers.
    const doFetch = this.fetchImpl;
    const res = await doFetch(path, {
      headers: { authorization: `Bearer ${this.options.token}` },
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!res.ok) return this.refused(path, res);
    return res.blob();
  }

  /** The Update button (board-update.ts): ask the service to update itself
   * the way a terminal `gru update` does — no drain wait. Resolves with the
   * accepted update's record (202), or with the record of the update
   * already running (409), which the caller follows instead. */
  async startUpdate(): Promise<{ readonly roll: RollView; readonly alreadyRunning: boolean }> {
    const path = '/api/roll';
    const doFetch = this.fetchImpl;
    const res = await doFetch(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.options.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ mode: 'update', now: true, requested_by: 'board' }),
    });
    if (res.status !== 202 && res.status !== 409) return this.refused(path, res);
    const roll = parseRollReply(await res.json());
    if (roll === null) throw new Error(`the update reply (HTTP ${res.status}) carries no update record`);
    return { roll, alreadyRunning: res.status === 409 };
  }

  /** The service's update record (null before its first update). */
  async rollState(): Promise<RollView | null> {
    return parseRollReply(await this.api<unknown>('/api/roll'));
  }

  private async postApi(path: string, body: unknown): Promise<unknown> {
    return (await this.postApiWithStatus(path, body)).body;
  }

  private async postApiWithStatus(path: string, body: unknown): Promise<{ readonly status: number; readonly body: unknown }> {
    const doFetch = this.fetchImpl;
    const res = await doFetch(path, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.options.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) return this.refused(path, res);
    return { status: res.status, body: await res.json() };
  }
}

/** The revert pull request an Undo opened (#712). */
export interface AutoMergeUndoView {
  readonly revertNumber: number;
  readonly revertUrl: string;
  readonly already: boolean;
}

export function isAutoMergeUndoView(value: unknown): value is AutoMergeUndoView {
  if (typeof value !== 'object' || value === null) return false;
  const { revertNumber, revertUrl, already } = value as Record<string, unknown>;
  return typeof revertNumber === 'number' && Number.isSafeInteger(revertNumber) && revertNumber > 0 &&
    typeof revertUrl === 'string' && revertUrl.startsWith('https://') && typeof already === 'boolean';
}

/** A board API refusal with the server's reason: the HTTP status, its
 * error code and detail. A fetch failure (network ambiguity) is never one
 * of these — callers can tell "the server said no" from "we don't know". */
export class BoardApiError extends Error {
  readonly path: string;
  readonly status: number;
  readonly code: string | null;
  readonly detail: string | null;

  constructor(path: string, status: number, code: string | null, detail: string | null) {
    super(`board api ${path} → ${status}${detail !== null ? `: ${detail}` : ''}`);
    this.name = 'BoardApiError';
    this.path = path;
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

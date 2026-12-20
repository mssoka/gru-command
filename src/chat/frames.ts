/**
 * Server-side mirror of the chat socket protocol (EPICS E4 story 1).
 *
 * The contract's source of truth is the web UI's protocol module
 * (`web/src/lib/protocol.ts`) — built and mutation-proven against the
 * frontend. The backend build cannot import across the workspace
 * boundary (tsc rootDir), so this module mirrors it EXACTLY; a corpus
 * parity test (test/chat-frames.test.ts) feeds both implementations the
 * same inputs and fails on any divergence, in either direction.
 *
 * Contract summary (see docs/CHAT.md for the full server-side contract):
 * endpoint `/ws`, JSON text frames both directions. Client → server:
 * `auth` (first frame), `user`, and `control`. Server → client: `auth_ok`,
 * `context`, `control_result`, `ack`, `delta`, `tool`, `turn`, `error`,
 * `notice`, `explainer`, and `user` (replays). Durable/logged frames carry a monotonic `seq`;
 * context snapshots/events, control results, and fatal/transport errors are ephemeral.
 */

export const WS_PATH = '/ws';

// ---------------------------------------------------------------------------
// Frame shapes
// ---------------------------------------------------------------------------

export interface AuthFrame {
  readonly type: 'auth';
  readonly token: string;
  readonly last_seen_seq?: number;
}

/** An attachment chip (SPEC ruling 19): a PATH reference the agent
 * reads itself — never a byte payload. Mirrored exactly from the web
 * protocol module (the contract's source of truth); parity-tested. */
export interface AttachmentChip {
  readonly path: string;
  readonly name: string;
  readonly kind: 'file' | 'image';
}

/** Composer caps mirrored from src/attachments/resolver.ts. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 8;
export const MAX_ATTACHMENT_PATH_CHARS = 1024;
export const MAX_ATTACHMENT_NAME_CHARS = 200;

/** What an owner message can be about (2026-12-20): a FOR YOU row, either
 * a notification card (a decision, a notice, a Book of Lessons proposal) or
 * a ready pull request (`owner-pr:<job>`); or a step of one of Gru's "How it
 * works" drawings (`explainer`, "Ask Gru about this step"). */
export type ChatAboutKind = 'notification' | 'pr' | 'explainer';

/** What the page sends: the row or drawing by id only. The server resolves
 * the facts and title itself; the browser never supplies card text. */
export interface ChatAboutRef {
  readonly kind: ChatAboutKind;
  readonly id: string;
  /** The drawing's step, by its id: required with kind `explainer`, refused
   * with the other kinds. */
  readonly step?: string;
}

/** What the log keeps: the reference plus the row's title as the server
 * resolved it, so a replay draws the bubble's chip. */
export interface ChatAbout extends ChatAboutRef {
  readonly title: string;
}

export const MAX_ABOUT_ID_CHARS = 256;
export const MAX_ABOUT_TITLE_CHARS = 300;
/** A step id is a Blueprint slug: at most 64 characters. */
export const MAX_ABOUT_STEP_CHARS = 64;

export interface UserFrame {
  readonly type: 'user';
  readonly text: string;
  readonly client_msg_id: string;
  /** Durable active-chat epoch observed before this frame left the client.
   * The server rejects stale/future epochs before logging or delivery. */
  readonly epoch: number;
  /** Ready-to-send chips from the ONE attach flow (SPEC ruling 19).
   * Optional + absent on legacy frames; validated chip-by-chip. */
  readonly attachments?: readonly AttachmentChip[];
  /** The FOR YOU row this message is about ("Ask Gru"); absent on a
   * message typed in the composer. */
  readonly about?: ChatAboutRef;
}

export type ControlAction = 'compact' | 'new_chat';

export interface ControlFrame {
  readonly type: 'control';
  readonly action: ControlAction;
  readonly request_id: string;
}

export type ClientFrame = AuthFrame | UserFrame | ControlFrame;

export type ToolState = 'start' | 'end';
export type TurnState = 'start' | 'end';

export interface AuthOkFrame {
  readonly type: 'auth_ok';
  readonly seq: number;
}

/** When the server logged a durable frame: ISO-8601 UTC exactly as
 * `Date#toISOString` writes it. Absent on frames logged before stamping
 * shipped, on streamed reply chunks (`delta`, stamped by their turn's
 * frames instead), and on the closing frames the server appends at boot for
 * a turn a dead process left open (nobody knows when that turn died). */
export interface FrameStamp {
  readonly at?: string;
}

export interface AckFrame extends FrameStamp {
  readonly type: 'ack';
  readonly client_msg_id: string;
  readonly seq: number;
}

export interface DeltaFrame extends FrameStamp {
  readonly type: 'delta';
  readonly text: string;
  readonly seq: number;
}

export interface ToolFrame extends FrameStamp {
  readonly type: 'tool';
  readonly name: string;
  readonly state: ToolState;
  readonly seq: number;
}

export interface TurnFrame extends FrameStamp {
  readonly type: 'turn';
  readonly state: TurnState;
  readonly seq: number;
}

export interface ErrorFrame extends FrameStamp {
  readonly type: 'error';
  readonly message: string;
  readonly fatal?: boolean;
  readonly seq?: number;
}

/** A product notice surfaced in the chat stream (E7, SPEC ruling 13):
 * action-required items Gru surfaces in chat. Logged + replayed like
 * every other durable frame; never fatal. */
export interface NoticeFrame extends FrameStamp {
  readonly type: 'notice';
  readonly text: string;
  readonly seq: number;
}

/** One of Gru's "How it works" drawings, posted in the chat as a card
 * (2026-12-20). Logged + replayed like a notice. The page reads the drawing
 * itself (`GET /api/explainers/:id`) when it draws the card; `steps` counts
 * the steps drawn by default (behind-the-scenes ones not counted). */
export interface ExplainerFrame extends FrameStamp {
  readonly type: 'explainer';
  readonly id: string;
  readonly title: string;
  readonly steps: number;
  readonly seq: number;
}

/** A drawing's id: `exp-` and twelve lowercase hex digits (src/explainers/explainer-doc.ts). */
export const EXPLAINER_ID_PATTERN = /^exp-[0-9a-f]{12}$/u;
export const MAX_EXPLAINER_TITLE_CHARS = 120;

/** The notice under an owner message that a runtime unable to steer holds
 * until Gru's live turn ends. Byte-identical to the web contract's copy,
 * which renders it beside the message instead of in the service band. */
export const QUEUED_OWNER_MESSAGE_NOTICE =
  'Gru is still working on its current turn — your message is queued and Gru will answer it when that turn ends.';

export interface ReplayedUserFrame extends FrameStamp {
  readonly type: 'user';
  readonly text: string;
  readonly client_msg_id: string;
  /** Absent only on logs written before epoch-stamped user frames shipped. */
  readonly epoch?: number;
  readonly attachments?: readonly AttachmentChip[];
  /** The FOR YOU row the message was about, with its server-resolved title. */
  readonly about?: ChatAbout;
  readonly seq: number;
}

/** Why the server would not take an owner message about a FOR YOU row. */
export type UserRefusalCode = 'about_not_found' | 'about_not_open' | 'about_unreadable';

/** A user frame the server refused before logging it (the row it is about
 * is unknown or closed). Ephemeral and per sender, like a control result:
 * never logged, never replayed. The sender drops the message from its
 * outbox; the words stay where the owner typed them. */
export interface RefusedFrame {
  readonly type: 'refused';
  readonly client_msg_id: string;
  readonly code: UserRefusalCode;
  readonly message: string;
}

/** Application-level keepalive (contract parity with the web client):
 * proves the socket is alive while chat is quiet. NEVER logged/replayed —
 * it carries no seq and reconnect/outbox semantics ignore it. */
export interface PingFrame {
  readonly type: 'ping';
}

export type ContextControlState = 'idle' | 'busy' | 'compacting' | 'resetting';

export interface ContextUsageFrame {
  readonly tokens: number;
  readonly context_window: number;
  readonly percent: number;
}

/** Fresh, server-owned control state. It is intentionally ephemeral: every
 * authentication receives a new snapshot rather than replaying stale state. */
export interface ContextFrame {
  readonly type: 'context';
  readonly epoch: number;
  readonly replay_floor_seq: number;
  readonly state: ContextControlState;
  readonly usage: ContextUsageFrame | null;
  readonly compact_supported: boolean;
  readonly session_active: boolean;
  readonly writer: boolean;
}

export type ControlResultCode =
  | 'busy'
  | 'no_session'
  | 'unsupported'
  | 'read_only'
  | 'failed';

export interface ControlResultFrame {
  readonly type: 'control_result';
  readonly action: ControlAction;
  readonly request_id: string;
  readonly ok: boolean;
  readonly epoch: number;
  readonly code?: ControlResultCode;
  readonly message?: string;
}

/** Unsolicited provider lifecycle outcome. Unlike control_result, this is
 * broadcast to every connected view and has no client request to correlate. */
export interface ContextEventFrame {
  readonly type: 'context_event';
  readonly action: ControlAction;
  readonly ok: boolean;
  readonly message?: string;
}

export type ServerFrame =
  | AuthOkFrame
  | ContextFrame
  | ControlResultFrame
  | ContextEventFrame
  | AckFrame
  | DeltaFrame
  | ToolFrame
  | TurnFrame
  | ErrorFrame
  | NoticeFrame
  | ExplainerFrame
  | ReplayedUserFrame
  | RefusedFrame
  | PingFrame;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isSeq(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** `Date#toISOString` output: the only stamp form the server writes. */
const STAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A real instant written exactly as `Date#toISOString` writes it. The
 * round trip refuses dates an engine would roll over (V8 reads 30 February
 * as 2 March; others refuse it), so every engine agrees. */
function isStamp(value: unknown): value is string {
  if (typeof value !== 'string' || !STAMP_PATTERN.test(value)) return false;
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

/** The optional `at` of a logged frame: `{}` when absent, the stamp when
 * valid, null when malformed (the whole frame is then malformed). */
function stampOf(value: Record<string, unknown>): FrameStamp | null {
  if (value.at === undefined) return {};
  return isStamp(value.at) ? { at: value.at } : null;
}

/** Validate an optional attachments array (SPEC ruling 19 chips).
 * undefined (absent) and a valid array pass; anything malformed is null.
 * Mirrored exactly from the web protocol module — the parity corpus
 * pins it. */
function parseAttachments(
  value: unknown,
): readonly AttachmentChip[] | undefined | null {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    return null;
  }
  const chips: AttachmentChip[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    if (
      !isNonEmptyString(entry.path) ||
      entry.path.length > MAX_ATTACHMENT_PATH_CHARS ||
      !isNonEmptyString(entry.name) ||
      entry.name.length > MAX_ATTACHMENT_NAME_CHARS ||
      (entry.kind !== 'file' && entry.kind !== 'image')
    ) {
      return null;
    }
    chips.push({ path: entry.path, name: entry.name, kind: entry.kind });
  }
  return chips;
}

const ABOUT_KINDS: readonly ChatAboutKind[] = ['notification', 'pr', 'explainer'];
const REFUSAL_CODES: readonly UserRefusalCode[] = ['about_not_found', 'about_not_open', 'about_unreadable'];

/** Validate an optional `about`: undefined (absent) and a valid reference
 * pass; anything malformed is null. `withTitle` is the logged form, which
 * also carries the server-resolved title. Mirrored exactly from the web
 * protocol module; the parity corpus pins it. */
function parseAbout(value: unknown, withTitle: false): ChatAboutRef | undefined | null;
function parseAbout(value: unknown, withTitle: true): ChatAbout | undefined | null;
function parseAbout(value: unknown, withTitle: boolean): ChatAboutRef | ChatAbout | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  if (!ABOUT_KINDS.includes(value.kind as ChatAboutKind)) return null;
  if (!isNonEmptyString(value.id) || value.id.length > MAX_ABOUT_ID_CHARS) return null;
  // A drawing's step is named with it; no other kind has steps.
  if (value.kind === 'explainer') {
    if (!isNonEmptyString(value.step) || value.step.length > MAX_ABOUT_STEP_CHARS) return null;
  } else if (value.step !== undefined) {
    return null;
  }
  const ref: ChatAboutRef = value.kind === 'explainer'
    ? { kind: 'explainer', id: value.id, step: value.step as string }
    : { kind: value.kind as ChatAboutKind, id: value.id };
  if (!withTitle) return ref;
  if (!isNonEmptyString(value.title) || value.title.length > MAX_ABOUT_TITLE_CHARS) return null;
  return { ...ref, title: value.title };
}

/** Parse a raw client→server frame; returns null when malformed. */
export function parseClientFrame(raw: unknown): ClientFrame | null {
  const value = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'auth': {
      if (!isNonEmptyString(value.token)) return null;
      if (value.last_seen_seq !== undefined && !isSeq(value.last_seen_seq)) return null;
      const frame: AuthFrame = { type: 'auth', token: value.token };
      if (isSeq(value.last_seen_seq)) return { ...frame, last_seen_seq: value.last_seen_seq };
      return frame;
    }
    case 'user': {
      if (
        typeof value.text !== 'string' ||
        !isNonEmptyString(value.client_msg_id) ||
        !isSeq(value.epoch)
      ) return null;
      const attachments = parseAttachments(value.attachments);
      if (attachments === null) return null;
      const about = parseAbout(value.about, false);
      if (about === null) return null;
      // Attachment-only messages are legal (chips carry the content);
      // a frame with neither text nor chips is malformed (ruling 19).
      if (value.text.trim() === '' && attachments === undefined) return null;
      // A question about a FOR YOU row is the owner's words: never empty.
      if (about !== undefined && value.text.trim() === '') return null;
      return {
        type: 'user',
        text: value.text,
        client_msg_id: value.client_msg_id,
        epoch: value.epoch,
        ...(attachments === undefined ? {} : { attachments }),
        ...(about === undefined ? {} : { about }),
      };
    }
    case 'control':
      return (value.action === 'compact' || value.action === 'new_chat') &&
        isNonEmptyString(value.request_id)
        ? { type: 'control', action: value.action, request_id: value.request_id }
        : null;
    default:
      return null;
  }
}

/** Parse a raw server→client frame; returns null when malformed. */
export function parseServerFrame(raw: unknown): ServerFrame | null {
  const value = typeof raw === 'string' ? safeJson(raw) : raw;
  if (!isRecord(value)) return null;
  switch (value.type) {
    case 'ping':
      return { type: 'ping' };
    case 'auth_ok':
      return isSeq(value.seq) ? { type: 'auth_ok', seq: value.seq } : null;
    case 'context': {
      if (
        !isSeq(value.epoch) ||
        !isSeq(value.replay_floor_seq) ||
        (value.state !== 'idle' &&
          value.state !== 'busy' &&
          value.state !== 'compacting' &&
          value.state !== 'resetting') ||
        typeof value.compact_supported !== 'boolean' ||
        typeof value.session_active !== 'boolean' ||
        typeof value.writer !== 'boolean'
      ) return null;
      let usage: ContextUsageFrame | null = null;
      if (value.usage !== null) {
        if (!isRecord(value.usage)) return null;
        if (
          typeof value.usage.tokens !== 'number' ||
          !Number.isFinite(value.usage.tokens) ||
          value.usage.tokens < 0 ||
          typeof value.usage.context_window !== 'number' ||
          !Number.isFinite(value.usage.context_window) ||
          value.usage.context_window <= 0 ||
          typeof value.usage.percent !== 'number' ||
          !Number.isFinite(value.usage.percent) ||
          value.usage.percent < 0 ||
          value.usage.percent > 100
        ) return null;
        usage = {
          tokens: value.usage.tokens,
          context_window: value.usage.context_window,
          percent: value.usage.percent,
        };
      }
      return {
        type: 'context',
        epoch: value.epoch,
        replay_floor_seq: value.replay_floor_seq,
        state: value.state,
        usage,
        compact_supported: value.compact_supported,
        session_active: value.session_active,
        writer: value.writer,
      };
    }
    case 'control_result': {
      if (
        (value.action !== 'compact' && value.action !== 'new_chat') ||
        !isNonEmptyString(value.request_id) ||
        typeof value.ok !== 'boolean' ||
        !isSeq(value.epoch)
      ) return null;
      const codes: readonly ControlResultCode[] = [
        'busy', 'no_session', 'unsupported', 'read_only', 'failed',
      ];
      if (value.code !== undefined && !codes.includes(value.code as ControlResultCode)) return null;
      if (value.ok ? value.code !== undefined : value.code === undefined) return null;
      if (value.message !== undefined && !isNonEmptyString(value.message)) return null;
      return {
        type: 'control_result',
        action: value.action,
        request_id: value.request_id,
        ok: value.ok,
        epoch: value.epoch,
        ...(value.code !== undefined ? { code: value.code as ControlResultCode } : {}),
        ...(typeof value.message === 'string' ? { message: value.message } : {}),
      };
    }
    case 'context_event':
      if (
        (value.action !== 'compact' && value.action !== 'new_chat') ||
        typeof value.ok !== 'boolean' ||
        (value.message !== undefined && !isNonEmptyString(value.message))
      ) return null;
      return {
        type: 'context_event',
        action: value.action,
        ok: value.ok,
        ...(typeof value.message === 'string' ? { message: value.message } : {}),
      };
    case 'ack': {
      const stamp = stampOf(value);
      return stamp !== null && isNonEmptyString(value.client_msg_id) && isSeq(value.seq)
        ? { type: 'ack', client_msg_id: value.client_msg_id, seq: value.seq, ...stamp }
        : null;
    }
    case 'delta': {
      const stamp = stampOf(value);
      return stamp !== null && typeof value.text === 'string' && isSeq(value.seq)
        ? { type: 'delta', text: value.text, seq: value.seq, ...stamp }
        : null;
    }
    case 'tool': {
      const stamp = stampOf(value);
      return stamp !== null &&
        isNonEmptyString(value.name) &&
        (value.state === 'start' || value.state === 'end') &&
        isSeq(value.seq)
        ? { type: 'tool', name: value.name, state: value.state, seq: value.seq, ...stamp }
        : null;
    }
    case 'turn': {
      const stamp = stampOf(value);
      return stamp !== null && (value.state === 'start' || value.state === 'end') && isSeq(value.seq)
        ? { type: 'turn', state: value.state, seq: value.seq, ...stamp }
        : null;
    }
    case 'notice': {
      const stamp = stampOf(value);
      return stamp !== null && isNonEmptyString(value.text) && isSeq(value.seq)
        ? { type: 'notice', text: value.text, seq: value.seq, ...stamp }
        : null;
    }
    case 'explainer': {
      const stamp = stampOf(value);
      return stamp !== null &&
        typeof value.id === 'string' &&
        EXPLAINER_ID_PATTERN.test(value.id) &&
        isNonEmptyString(value.title) &&
        value.title.length <= MAX_EXPLAINER_TITLE_CHARS &&
        isSeq(value.steps) &&
        value.steps > 0 &&
        isSeq(value.seq)
        ? { type: 'explainer', id: value.id, title: value.title, steps: value.steps, seq: value.seq, ...stamp }
        : null;
    }
    case 'user':
      // Server→client user frames appear in reconnect replays (they carry
      // seq) so a fresh page restores both sides of the conversation —
      // attachment chips included (SPEC ruling 19).
      {
        if (typeof value.text !== 'string' ||
          !isNonEmptyString(value.client_msg_id) ||
          !isSeq(value.seq)) return null;
        if (value.epoch !== undefined && !isSeq(value.epoch)) return null;
        const stamp = stampOf(value);
        if (stamp === null) return null;
        const attachments = parseAttachments(value.attachments);
        if (attachments === null) return null;
        const about = parseAbout(value.about, true);
        if (about === null) return null;
        if (value.text.trim() === '' && attachments === undefined) return null;
        return {
          type: 'user',
          text: value.text,
          client_msg_id: value.client_msg_id,
          ...(isSeq(value.epoch) ? { epoch: value.epoch } : {}),
          seq: value.seq,
          ...stamp,
          ...(attachments === undefined ? {} : { attachments }),
          ...(about === undefined ? {} : { about }),
        };
      }
    case 'refused':
      return isNonEmptyString(value.client_msg_id) &&
        REFUSAL_CODES.includes(value.code as UserRefusalCode) &&
        isNonEmptyString(value.message)
        ? { type: 'refused', client_msg_id: value.client_msg_id, code: value.code as UserRefusalCode, message: value.message }
        : null;
    case 'error': {
      if (!isNonEmptyString(value.message)) return null;
      const stamp = stampOf(value);
      if (stamp === null) return null;
      const frame: ErrorFrame = { type: 'error', message: value.message };
      return {
        ...frame,
        ...(typeof value.fatal === 'boolean' ? { fatal: value.fatal } : {}),
        ...(isSeq(value.seq) ? { seq: value.seq } : {}),
        ...stamp,
      };
    }
    default:
      return null;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Frames that replay out of the durable log. Control state/outcomes are
 * always fresh and never persisted. */
export type LoggedFrame = Exclude<
  ServerFrame,
  AuthOkFrame | ContextFrame | ControlResultFrame | ContextEventFrame | RefusedFrame | PingFrame
>;

export function loggedFrameSeq(frame: LoggedFrame): number {
  // All logged frames carry a mandatory seq except `error`, where it is
  // optional by shape; logged error frames always carry one (ephemeral
  // seq-less errors are never logged — see docs/CHAT.md).
  return frame.seq ?? 0;
}

// ---------------------------------------------------------------------------
// Builders (server side emits valid frames by construction)
// ---------------------------------------------------------------------------

/** A logged frame before seq assignment. The `error` member is narrowed
 * WITHOUT `fatal` (r2 W3): fatal frames are never persisted — the
 * shipped client treats any replayed fatal frame as pairing-fatal, so
 * the type itself must make the poison unpersistable. */
export type UnseqedFrame =
  | Omit<AckFrame, 'seq' | 'at'>
  | Omit<DeltaFrame, 'seq' | 'at'>
  | Omit<ToolFrame, 'seq' | 'at'>
  | Omit<TurnFrame, 'seq' | 'at'>
  | Omit<NoticeFrame, 'seq' | 'at'>
  | Omit<ExplainerFrame, 'seq' | 'at'>
  | { readonly type: 'error'; readonly message: string }
  | Omit<ReplayedUserFrame, 'seq' | 'at'>;

/** Assign the seq and, when given, the log stamp (the frame log is the only
 * caller that stamps; see `FrameStamp` for which frames carry none). */
export function withSeq(frame: UnseqedFrame, seq: number, at?: string): LoggedFrame {
  return (at === undefined ? { ...frame, seq } : { ...frame, seq, at }) as LoggedFrame;
}

/** Ephemeral per-client error: never logged, never replayed (docs/CHAT.md). */
export function ephemeralError(message: string, fatal = false): ErrorFrame {
  return fatal ? { type: 'error', message, fatal: true } : { type: 'error', message };
}

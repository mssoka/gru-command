import type { BusEvent, EventBus } from '../events/bus.js';
import type { LedgerApi } from '../ledger/api.js';
import { PLAN_MESSAGE_MAX_CHARS, PlanError, type PlanMessage, type PlanQuestion, type PlanRecord } from '../ledger/plans.js';
import { describePlanAnswer } from '../ledger/plans.js';
import type { LogLevel } from '../logger.js';
import { isRefusedReasonCharacter } from '../notifications/owner-language.js';
import { promptWithTerminalVerdict } from '../runtime/prompt-verdict.js';
import type { AgentHandle, RuntimeEvent } from '../runtime/types.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * The planner's turns (#693, docs/PLAN-ROOM.md).
 *
 * The owner talks to the planner in a plan's own conversation, never in the
 * Gru chat. This service owns that conversation's turns: an owner message is
 * recorded, then a turn of the one planner session reads everything the
 * owner has said since her last reply and answers. She acts on the plan
 * through the plan routes, like any caller; this service only carries the
 * conversation.
 *
 * One planner session serves every plan, one turn at a time. She does not
 * rely on its history: a turn names its plan and tells her to read it, and a
 * session that has not just served this plan is also given the recent
 * conversation. So a restart, or a change of plan, loses nothing.
 *
 * An owner message stays owed until a turn that read it ends with a verdict
 * of success. A turn that cannot start or fails says so in the conversation
 * and leaves the message owed; nothing retries by itself, the owner does.
 */

/** Who prompts the planner session (single-writer identity). */
export const PLAN_ROOM_OWNER = 'plan-room';

/** The opening words of every planner turn, for turn attribution. */
export const PLANNER_TURN_PREFIX = 'Plan room turn';

/** How much earlier conversation a session new to a plan is given. */
const RECAP_MESSAGES = 12;
const RECAP_MESSAGE_CHARS = 1_500;

export type PlanTurnState = 'idle' | 'queued' | 'thinking';

export interface PlanTurnView {
  readonly state: PlanTurnState;
  /** What the planner has said so far in the turn that is running. */
  readonly partial: string;
}

export type PlanStreamEvent =
  | { readonly type: 'turn'; readonly state: PlanTurnState; readonly partial: string }
  | { readonly type: 'delta'; readonly text: string }
  /** The planner started a tool: she is working, not stuck. */
  | { readonly type: 'tool'; readonly name: string }
  /** Something recorded about the plan changed: read it again. */
  | { readonly type: 'plan' };

export type PlannerLedger = Pick<
  LedgerApi,
  'addPlanOwnerMessage' | 'pendingPlanMessages' | 'listPlanMessages' | 'getPlanView' | 'recordPlannerReply' | 'recordPlanNotice'
>;

export interface PlannerOptions {
  readonly ledger: PlannerLedger;
  readonly bus: EventBus;
  /** The supervised planner slot: the live session, or a new one. */
  readonly slot: { ensure(options?: { readonly intent?: 'user' | 'autonomous' }): Promise<AgentHandle> };
  /** Where the planner reaches GC, and the file its token is kept in. Read
   * at each turn: the address is known only once the service listens. */
  readonly ops: () => { readonly baseUrl: string; readonly configPath: string };
  readonly log?: Log;
}

export interface Planner {
  /** Record what the owner said and owe the planner a turn for it. */
  say(planId: string, value: unknown): PlanMessage;
  /** Run a turn for messages a failed turn left owed. */
  retry(planId: string): void;
  turnOf(planId: string): PlanTurnView;
  subscribe(planId: string, listener: (event: PlanStreamEvent) => void): () => void;
  /** Resolves when no turn is running or queued, or at once after dispose. */
  idle(): Promise<void>;
  dispose(): void;
}

function quoted(text: string): string {
  return text.split('\n').map((line) => `> ${line}`).join('\n');
}

function clipped(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)} […]`;
}

/** One line a person can read: the first line of an error, bounded, with no
 * characters that could change how the notice reads. */
function reasonOf(error: unknown): string {
  const text = String(error instanceof Error ? error.message : error);
  const line = [...(text.split('\n')[0] ?? '')].filter((char) => !isRefusedReasonCharacter(char.codePointAt(0) ?? 0)).join('').trim();
  return line === '' ? 'no reason was given' : clipped(line, 200);
}

/** The planner's words as they are stored: nothing that reorders or hides
 * text, and no longer than a message may be. */
function replyText(raw: string): string {
  const clean = [...raw.replaceAll('\r\n', '\n')].filter((char) => !isRefusedReasonCharacter(char.codePointAt(0) ?? 0)).join('').trim();
  return clean.length <= PLAN_MESSAGE_MAX_CHARS ? clean : `${clean.slice(0, PLAN_MESSAGE_MAX_CHARS - 40).trimEnd()}\n\n[reply cut: it was too long to keep]`;
}

export interface PlannerPromptInput {
  readonly plan: PlanRecord;
  readonly ops: { readonly baseUrl: string; readonly configPath: string };
  /** What the owner has said since the planner's last reply, oldest first. */
  readonly owed: readonly PlanMessage[];
  /** Earlier conversation, for a session that has not just served this plan. */
  readonly recap: readonly PlanMessage[];
  /** Cards answered since the planner's last reply. */
  readonly answered: readonly PlanQuestion[];
  /** The questions by key, to name the card an owner message is about. */
  readonly questions: readonly PlanQuestion[];
}

/** The message that opens a planner turn. Pure. */
export function buildPlannerPrompt(input: PlannerPromptInput): string {
  const { plan, ops } = input;
  const url = `${ops.baseUrl}/api/plans/${plan.id}`;
  const lines = [
    `${PLANNER_TURN_PREFIX} — plan "${plan.name}" (${plan.id}), ` +
      (plan.repo === null ? 'a project that has no repository yet.' : `for the repository "${plan.repo}" in the workspace.`),
    '',
    `GC is at ${ops.baseUrl}. Its token is the [auth] token in ${ops.configPath}. Read it into a variable and never print it:`,
    `  TOKEN=$(sed -n 's/^token = "\\(.*\\)"/\\1/p' ${ops.configPath})`,
    `  curl -sf -H "Authorization: Bearer $TOKEN" ${url}`,
    'That call reads the plan. Make it before anything else.',
  ];
  if (input.recap.length > 0) {
    lines.push('', 'Earlier in this conversation (oldest first):');
    for (const message of input.recap) {
      const who = message.author === 'owner' ? 'Owner' : message.author === 'planner' ? 'You' : 'GC';
      lines.push(`${who}: ${clipped(message.body, RECAP_MESSAGE_CHARS)}`);
    }
  }
  if (input.answered.length > 0) {
    lines.push('', 'Cards answered since your last reply:');
    for (const question of input.answered) {
      if (question.answer === null) continue;
      const by = question.answeredBy === 'planner' ? ' (you recorded it)' : '';
      lines.push(`- ${question.key}: ${describePlanAnswer(question.card, question.answer)}${by}${question.note === null ? '' : ` — note: ${question.note}`}`);
    }
  }
  for (const message of input.owed) {
    const card = message.questionKey === null ? undefined : input.questions.find((question) => question.key === message.questionKey);
    lines.push('', card === undefined ? 'The owner says:' : `The owner says, about the card "${card.key}" (${card.card.question}):`, quoted(message.body));
  }
  return lines.join('\n');
}

export function createPlanner(options: PlannerOptions): Planner {
  const log = options.log ?? (() => {});
  const { ledger } = options;
  const listeners = new Map<string, Set<(event: PlanStreamEvent) => void>>();
  const queue: string[] = [];
  let running: { readonly planId: string; partial: string } | null = null;
  /** The session and plan of the last finished turn: that session still has
   * this plan's conversation in front of it. */
  let served: { readonly handleId: string; readonly planId: string } | null = null;
  let disposed = false;
  let idleWaiters: (() => void)[] = [];

  function emit(planId: string, event: PlanStreamEvent): void {
    for (const listener of listeners.get(planId) ?? []) {
      try {
        listener(event);
      } catch (error) {
        log('warn', 'plan stream listener failed', { plan_id: planId, error: String(error) });
      }
    }
  }

  function turnOf(planId: string): PlanTurnView {
    if (running?.planId === planId) return { state: 'thinking', partial: running.partial };
    return { state: queue.includes(planId) ? 'queued' : 'idle', partial: '' };
  }

  function announce(planId: string): void {
    emit(planId, { type: 'turn', ...turnOf(planId) });
  }

  const unsubscribeBus = options.bus.subscribe((event: BusEvent) => {
    if (!event.kind.startsWith('plan.')) return;
    const planId = (event.payload as { planId?: unknown } | null)?.planId;
    if (typeof planId === 'string') emit(planId, { type: 'plan' });
  });

  function schedule(planId: string): void {
    if (disposed) return;
    if (running?.planId !== planId && !queue.includes(planId)) {
      queue.push(planId);
      announce(planId);
    }
    void pump();
  }

  async function pump(): Promise<void> {
    if (running !== null || disposed) return;
    const planId = queue.shift();
    if (planId === undefined) {
      for (const done of idleWaiters.splice(0)) done();
      return;
    }
    running = { planId, partial: '' };
    let again = false;
    try {
      again = await runTurn(planId);
    } catch (error) {
      // A fault in GC's own bookkeeping: say it, never loop on it.
      log('error', 'plan turn failed inside GC', { plan_id: planId, error: String(error) });
      notice(planId, `Something went wrong inside GC before Margo could reply (${reasonOf(error)}). Your message is kept; try again when you are ready.`);
    }
    running = null;
    announce(planId);
    if (again) schedule(planId);
    void pump();
  }

  function notice(planId: string, text: string): void {
    if (disposed) return;
    try {
      ledger.recordPlanNotice(planId, text);
    } catch (error) {
      log('error', 'plan notice could not be recorded', { plan_id: planId, error: String(error) });
    }
  }

  /** One turn. Returns true when the owner said more while it ran. */
  async function runTurn(planId: string): Promise<boolean> {
    const owed = ledger.pendingPlanMessages(planId);
    if (owed.length === 0) return false;
    const through = owed[owed.length - 1]!.id;
    const view = ledger.getPlanView(planId);
    announce(planId);

    let handle: AgentHandle;
    try {
      handle = await options.slot.ensure({ intent: 'user' });
    } catch (error) {
      log('warn', 'planner session did not start', { plan_id: planId, error: String(error) });
      notice(planId, `Margo could not start (${reasonOf(error)}). Your message is kept; try again when you are ready.`);
      return false;
    }

    const history = ledger.listPlanMessages(planId);
    const lastReply = [...history].reverse().find((message) => message.author === 'planner') ?? null;
    const fresh = served === null || served.handleId !== handle.id || served.planId !== planId;
    const prompt = buildPlannerPrompt({
      plan: view.plan,
      ops: options.ops(),
      owed,
      recap: fresh ? history.filter((message) => message.id < owed[0]!.id).slice(-RECAP_MESSAGES) : [],
      answered: view.questions.filter((question) => question.answeredAt !== null && (lastReply === null || question.answeredAt > lastReply.createdAt)),
      questions: view.questions,
    });

    const turn = running!;
    const say = (text: string): void => {
      turn.partial += text;
      emit(planId, { type: 'delta', text });
    };
    const unsubscribe = handle.subscribe((event: RuntimeEvent) => {
      if (event.type === 'text_delta') say(event.delta);
      else if (event.type === 'tool_start') {
        // Words on either side of a tool call are separate paragraphs.
        if (turn.partial !== '' && !turn.partial.endsWith('\n\n')) say('\n\n');
        emit(planId, { type: 'tool', name: event.tool });
      }
    });
    let verdict: { readonly ok: boolean; readonly error: string | null };
    try {
      verdict = await promptWithTerminalVerdict(handle, prompt, { owner: PLAN_ROOM_OWNER });
    } catch (error) {
      verdict = { ok: false, error: reasonOf(error) };
    } finally {
      unsubscribe();
    }
    if (disposed) return false;
    served = { handleId: handle.id, planId };
    if (!verdict.ok) {
      log('warn', 'planner turn failed', { plan_id: planId, error: verdict.error });
      notice(planId, `Margo stopped before she finished (${reasonOf(verdict.error ?? '')}). Your message is kept; try again when you are ready.`);
      return false;
    }
    const reply = ledger.recordPlannerReply(planId, { text: replyText(turn.partial), throughMessageId: through });
    if (reply === null) notice(planId, 'Margo finished without a reply. The Blueprint and the questions show what she changed.');
    return ledger.pendingPlanMessages(planId).length > 0;
  }

  return {
    say(planId, value): PlanMessage {
      const message = ledger.addPlanOwnerMessage(planId, value);
      schedule(planId);
      return message;
    },
    retry(planId): void {
      ledger.getPlanView(planId);
      if (ledger.pendingPlanMessages(planId).length === 0) {
        throw new PlanError('nothing_owed', 'Margo has replied to everything you said in this plan; send a new message instead');
      }
      schedule(planId);
    },
    turnOf,
    subscribe(planId, listener): () => void {
      const set = listeners.get(planId) ?? new Set();
      listeners.set(planId, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (set.size === 0) listeners.delete(planId);
      };
    },
    idle(): Promise<void> {
      if (disposed || (running === null && queue.length === 0)) return Promise.resolve();
      return new Promise((resolve) => { idleWaiters.push(resolve); });
    },
    dispose(): void {
      disposed = true;
      unsubscribeBus();
      queue.length = 0;
      listeners.clear();
      for (const done of idleWaiters.splice(0)) done();
      idleWaiters = [];
    },
  };
}

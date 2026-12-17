/**
 * ──────────────────────────── DEV TOOLING ONLY ────────────────────────────
 * The mock's Plan room routes (#693, docs/PLAN-ROOM.md): the page's routes
 * in memory, the live stream, and a scripted planner whose replies are the
 * same every run. Her turns run one at a time, like the real planner's:
 * working talk, a tool call, then she writes through her routes while she
 * is still thinking (the first turn of a plan asks two questions and writes
 * the Blueprint, Pantry Pal's document from web/mock/plan-examples.ts with
 * the demo's flow; every later one adds to it and drafts Pantry Pal's build
 * plan, and once no card waits, an owner message with the word "agree" has
 * her write it agreed), each write sending `plan`;
 * then her reply word by word, recorded at the end of the turn. Every
 * document she writes goes through the real parser
 * (src/plans/blueprint-doc.ts), as GC's would. The owner's keep and star
 * routes, the revision list and one revision answer as GC's do.
 *
 * Test controls (token-authed, on the mock's own server): POST
 * /__plan-turn-hold parks the next turn after its last words until POST
 * /__plan-turn-release (a release that arrives before the turn reaches its
 * last words is kept: the turn goes straight on); POST /__plan-turn-fail
 * makes the next turn fail the way a real one does (a notice, the message
 * left owed) before she writes anything. /__reset clears it all through
 * `resetPlans`. GRU_MOCK_PLAN_DELTA_MS sets the wait between her words.
 * ───────────────────────────────────────────────────────────────────────────
 */

import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BlueprintDocumentError, parseBlueprintDocument, type BlueprintDocument, type BuildPlan } from '../../src/plans/blueprint-doc.js';
import { buildHolds, holdWords, joinNames } from '../../src/plans/build-plan.js';
import { HEIST_STATES, attentionState, type BuildStatus, type BuildSummary, type HeistState, type HeistStatus } from '../../src/plans/build-status-types.js';
import type {
  PlanBuildApprovalJson,
  PlanBuildApprovedJson,
  PlanBuildDroppedJson,
  PlanBuildJson,
  PlanBuildLimitJson,
  PlanHandover,
  PlanAnswerJson,
  PlanBlueprintJson,
  PlanMarkJson,
  PlanMessageAboutJson,
  PlanMessageJson,
  PlanNewRepositoryJson,
  PlanQuestionJson,
  PlanRecordJson,
  PlanRepoCheckJson,
  PlanRepoStep,
  PlanStreamEventJson,
  PlanSummaryJson,
  PlanTurnJson,
  PlanViewQuestionJson,
} from '../src/lib/plan-client.js';
import { hasVisibleCharacters } from '../src/lib/visible-text.js';
import { PANTRY_BUILD, PANTRY_NEW_REPO_BUILD, PANTRY_ONE_HEIST_BUILD, pantryPalDocument, pantryWideBuild } from './plan-examples.js';

const PREFIX = '/api/plans';
const DELTA_MS = Number(process.env.GRU_MOCK_PLAN_DELTA_MS ?? 40);
const PING_MS = Number(process.env.GRU_MOCK_PLAN_PING_MS ?? 25_000);
/** The mock manages no repository: a plan starts without one. */
const MANAGED_REPOS: readonly string[] = [];

interface MockPlan {
  record: PlanRecordJson;
  blueprint: PlanBlueprintJson | null;
  /** Every revision, oldest first. */
  revisions: PlanBlueprintJson[];
  marks: PlanMarkJson[];
  questions: PlanQuestionJson[];
  messages: PlanMessageJson[];
  partial: string;
  /** Each answered card's answer and note, as JSON, as her running turn
   * last read them (GC's planner read, taken when she reads the plan); null
   * while no turn of hers runs. */
  turnRead: Record<string, string> | null;
  /** The same, as the current revision's writer knew them (GC's `knew`). */
  knew: Record<string, string>;
  readonly streams: Set<(event: PlanStreamEventJson) => void>;
  /** The owner's approvals of its build plan, oldest first. */
  approvals: PlanBuildApprovalJson[];
  /** Each heist handed over, by key: as it read then (JSON), with its entry. */
  handed: Map<string, MockHanded>;
  /** The build plan (its sha256) the repository's copy of the Blueprint reads as. */
  copyFor: string | null;
  /** The repository GC creates for it (new-repository mode): the step it is
   * on, how the newest try failed, what it created. */
  repository?: { -readonly [K in keyof PlanNewRepositoryJson]: PlanNewRepositoryJson[K] };
}

interface MockHanded {
  readonly heist: string;
  readonly title: string;
  readonly entryId: string;
  readonly revision: number;
}

const plans = new Map<string, MockPlan>();
const queue: string[] = [];
let running: string | null = null;
let messageSeq = 0;
let planSeq = 0;
/** The next turn waits here after its last words. Released early, the
 * promise is already settled, so the turn does not wait at all. */
let hold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
let failNext = false;
/** The build test controls (POST /__plan-build-*): the repository every
 * plan builds in, how many heists her build plan has, what each heist is
 * now (else worked out from the approvals), and a refusal for the next
 * approval. */
let buildRepo: string | null = null;
let buildSize: 1 | 5 | 30 = 5;
const buildStates = new Map<string, HeistState>();
let refuseNext: string | null = null;
/** New-repository mode (POST /__plan-new-repo): a plan without a repository
 * starts with a set-up heist, and its approval creates one, a step each
 * `slowMs`; `fail` makes the next try fail at its step, `taken` names what
 * the host has already. Off, a plan without a repository can't be built. */
let newRepo: { slowMs: number; fail: { step: PlanRepoStep; words: string } | null; readonly taken: Set<string>; readonly ciOff: boolean; noWorkflow: boolean } | null = null;
/** The test's word for how a heist stands, over what the approvals say. */
const buildHandovers = new Map<string, PlanHandover>();
/** Heists the test says a newer version dropped, on every plan. */
const buildDropped: PlanBuildDroppedJson[] = [];
/** What the test says is too large, on every plan. */
const buildLimits: { readonly kind: PlanBuildLimitJson['kind']; readonly heists: readonly string[] }[] = [];
/** In-process tests only: the next turn waits here, at its read or at its
 * write, until released. */
let pause: { readonly at: 'read' | 'write'; readonly reached: () => void; readonly promise: Promise<void> } | null = null;
/** Every pause not yet released: a reset lets its turn go. */
const pauseReleases = new Set<() => void>();
/** Bumped by a reset: a turn from before it never writes again. */
let generation = 0;
const openStreams = new Set<() => void>();

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, detail: string) {
    super(detail);
  }
}

function now(): string {
  return new Date().toISOString();
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(`${JSON.stringify(body)}\n`);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf-8');
    });
    req.on('end', () => {
      if (text === '') {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Refusal(400, 'plan_invalid', 'request body must be a JSON object'));
      }
    });
    req.on('error', () => reject(new Refusal(400, 'plan_invalid', 'request body could not be read')));
  });
}

function plan(id: string): MockPlan {
  const found = plans.get(id);
  if (found === undefined) throw new Refusal(404, 'plan_not_found', `no plan "${id}"; GET /api/plans lists them`);
  return found;
}

function planning(entry: MockPlan): void {
  if (entry.record.status === 'archived') throw new Refusal(409, 'plan_archived', 'this plan is archived and takes no more changes');
}

function touch(entry: MockPlan): void {
  entry.record = { ...entry.record, updatedAt: now() };
}

function emit(entry: MockPlan, event: PlanStreamEventJson): void {
  for (const send of entry.streams) send(event);
}

function turnOf(id: string): PlanTurnJson {
  if (running === id) return { state: 'thinking', partial: plans.get(id)?.partial ?? '' };
  return { state: queue.includes(id) ? 'queued' : 'idle', partial: '' };
}

function owed(entry: MockPlan): readonly PlanMessageJson[] {
  return entry.messages.filter((message) => message.author === 'owner' && message.deliveredAt === null);
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Refusal(400, 'plan_invalid', `${what} must be a non-blank string`);
  if (value.trim().length > max) throw new Refusal(400, 'plan_invalid', `${what} must be at most ${max} characters`);
  return value.trim();
}

function record(entry: MockPlan, author: PlanMessageJson['author'], body: string, questionKey: string | null, about: PlanMessageAboutJson | null = null): PlanMessageJson {
  messageSeq += 1;
  const message: PlanMessageJson = { id: messageSeq, planId: entry.record.id, author, questionKey, about, createdAt: now(), deliveredAt: null, body };
  entry.messages.push(message);
  return message;
}

/** Every answered card's answer and note, as GC compares them. */
function answersOf(entry: MockPlan): Record<string, string> {
  return Object.fromEntries(entry.questions
    .filter((question) => question.status === 'answered')
    .map((question) => [question.key, JSON.stringify({ answer: question.answer, note: question.note })]));
}

/** The view's cards, each saying whether its answer changed since the
 * current revision was drawn, as GC decides it. */
function viewQuestions(entry: MockPlan): readonly PlanViewQuestionJson[] {
  const document = entry.blueprint?.format === 2;
  return entry.questions.map((question) => ({
    ...question,
    changedSinceBlueprint: document && question.status === 'answered' &&
      entry.knew[question.key] !== JSON.stringify({ answer: question.answer, note: question.note }),
  }));
}

function currentDocument(entry: MockPlan): BlueprintDocument | null {
  return entry.blueprint?.format === 2 ? entry.blueprint.document : null;
}

/** Her write, through the real parser: a mock document that breaks a rule
 * fails as loudly as GC would refuse it. A keep whose words changed lapses. */
function writeBlueprint(entry: MockPlan, sent: unknown): void {
  let document: BlueprintDocument;
  try {
    document = parseBlueprintDocument(sent, { previous: currentDocument(entry), cards: entry.questions, setUpFirst: newRepo !== null && (entry.record.repo === null || (entry.repository?.created ?? null) !== null) });
  } catch (error) {
    if (error instanceof BlueprintDocumentError) throw new Error(`the mock planner wrote a document GC would refuse: ${error.message}`);
    throw error;
  }
  // What she knew when she wrote it: her turn's read (GC's planner read),
  // or the answers as they stand for a write outside her turn.
  entry.knew = entry.turnRead ?? answersOf(entry);
  if (JSON.stringify(currentDocument(entry)) === JSON.stringify(document)) return;
  const revision = (entry.blueprint?.revision ?? 0) + 1;
  entry.blueprint = { planId: entry.record.id, revision, createdAt: now(), format: 2, document };
  entry.revisions.push(entry.blueprint);
  entry.marks = entry.marks.filter((mark) => mark.kind !== 'kept' || document.assumptions.some((assumption) => assumption.key === mark.key && assumption.says === mark.text));
  entry.record = { ...entry.record, blueprintRevision: revision };
  touch(entry);
}

function firstQuestions(entry: MockPlan): void {
  // Asked one after the other, a millisecond apart: the list's longest wait
  // is the first card's.
  const at = Date.parse(now());
  const askedAt = (index: number): string => new Date(at + index).toISOString();
  const base = { planId: entry.record.id, status: 'open' as const, cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null };
  entry.questions.push(
    {
      ...base,
      key: 'data-storage',
      seq: entry.questions.length + 1,
      askedAt: askedAt(0),
      card: {
        kind: 'options',
        question: 'Where does the list live?',
        context: 'Both of you need the same list on two phones.',
        tag: 'hard to undo later',
        options: [
          { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree. Needs a small server.' },
          { id: 'local', label: 'On each phone', consequence: 'No server. The list can be hours out of date.' },
        ],
        recommendedOption: 'shared',
        recommendation: 'A shared account: the only one that keeps both phones in step.',
        keep: null,
      },
    },
    {
      ...base,
      key: 'sign-in',
      seq: entry.questions.length + 2,
      askedAt: askedAt(1),
      card: {
        kind: 'keep',
        question: 'How do you two sign in?',
        context: 'Nobody wants another password.',
        tag: null,
        options: [],
        recommendedOption: null,
        recommendation: 'An emailed link: nothing to remember.',
        keep: 'Sign in with a link sent by email',
      },
    },
  );
  touch(entry);
}

function words(reply: string): string[] {
  return reply.match(/\S+\s*/g) ?? [reply];
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function say(entry: MockPlan, mine: number, reply: string): Promise<void> {
  for (const word of words(reply)) {
    if (mine !== generation) return;
    entry.partial += word;
    emit(entry, { type: 'delta', text: word });
    await wait(DELTA_MS);
  }
}

/** Waits at `at` when an in-process test paused the turn there. */
async function pauseAt(at: 'read' | 'write'): Promise<void> {
  const paused = pause;
  if (paused?.at !== at) return;
  pause = null;
  paused.reached();
  await paused.promise;
}

/** One turn; true when a message sent while she replied is still owed. */
async function runTurn(id: string, mine: number): Promise<boolean> {
  const entry = plans.get(id);
  if (entry === undefined) return false;
  try {
    return await serveTurn(entry, mine);
  } finally {
    // Her turn is over, well or not: a write after it is outside any turn.
    entry.turnRead = null;
  }
}

async function serveTurn(entry: MockPlan, mine: number): Promise<boolean> {
  entry.partial = '';
  emit(entry, { type: 'turn', state: 'thinking', partial: '' });
  await say(entry, mine, 'Reading the plan first. ');
  if (mine !== generation) return false;
  entry.partial = '';
  emit(entry, { type: 'tool', name: 'Bash' });
  await wait(DELTA_MS * 3);
  await pauseAt('read');
  if (mine !== generation) return false;
  // Her read of the plan: what she draws from (GC's `?for=planner`).
  entry.turnRead = answersOf(entry);
  await pauseAt('write');
  if (mine !== generation) return false;
  if (failNext) {
    // She stops before she writes anything: GC records why, the message stays owed.
    failNext = false;
    record(entry, 'notice', 'Margo stopped before she finished (the mock was told to fail this turn). Your message is kept: ask her again.', null);
    touch(entry);
    entry.partial = '';
    emit(entry, { type: 'plan' });
    return false;
  }
  const heard = owed(entry);
  const last = heard.at(-1);
  const first = entry.blueprint === null;
  // Agreed only when no card waits and the owner says they agree, as she
  // asks them to before she calls it settled.
  const agrees = !first && !entry.questions.some((question) => question.status === 'open') && heard.some((message) => /\bagree/iu.test(message.body));
  const reply = first
    ? 'Got it. Before I draft more: who uses it first, and what goes wrong for them today? I have started the Blueprint and put two questions in your deck.'
    : agrees
      ? `Agreed, then: the Blueprint is settled (version ${(entry.blueprint?.revision ?? 0) + 1}), with its build plan.`
      : `Noted. I have added that to the Blueprint (version ${(entry.blueprint?.revision ?? 0) + 1}).`;
  // She writes through her routes while she is still thinking, as the real
  // planner does: the page hears `plan` mid-turn. The cards first: a dashed
  // step names the card it waits on.
  const current = currentDocument(entry);
  if (first) {
    firstQuestions(entry);
    writeBlueprint(entry, pantryPalDocument(last?.body ?? null));
  } else if (current !== null) {
    const notes = heard.map((message) => message.body.replaceAll('\n', ' ')).join(' / ');
    // An assumption the owner asked to change takes their words, as she
    // would reword it: a keep on its old words lapses.
    const reworded = new Map(heard
      .filter((message) => message.about?.kind === 'assumption' && message.about.intent === 'change')
      .map((message) => [message.about!.key, message.body.split('\n')[0]!.slice(0, 300)]));
    // A dashed step names only a card that waits, as GC holds her to: one
    // whose card is answered by now is drawn as decided by it. An answer
    // given after her read is not one she drew from, so its step still
    // reads "You changed this since".
    const answered = answersOf(entry);
    writeBlueprint(entry, {
      ...current,
      shape: agrees ? 'agreed' : current.shape,
      // Her build plan, drafted from her second turn on (roles/margo.md,
      // "The build plan").
      build: current.build ?? (newRepo !== null && repoOf(entry) === null ? PANTRY_NEW_REPO_BUILD : buildSize === 1 ? PANTRY_ONE_HEIST_BUILD : buildSize === 30 ? pantryWideBuild() : PANTRY_BUILD),
      sections: { ...current.sections, what: `${current.sections.what}\n\n**Notes from you:** ${notes}` },
      assumptions: current.assumptions.map((assumption) => ({ ...assumption, says: reworded.get(assumption.key) ?? assumption.says })),
      flow: current.flow === null ? null : {
        ...current.flow,
        steps: current.flow.steps.map((step) => (step.unsure !== null && step.unsure in answered
          ? { ...step, unsure: null, decidedBy: [...step.decidedBy, step.unsure] }
          : step)),
      },
    });
  }
  emit(entry, { type: 'plan' });
  await say(entry, mine, reply);
  const held = hold;
  if (held !== null) {
    await held.promise;
    if (hold === held) hold = null;
  }
  if (mine !== generation) return false;
  const about = heard.length > 0 && heard.every((message) => message.questionKey === heard[0]!.questionKey) ? heard[0]!.questionKey : null;
  const delivered = now();
  entry.messages = entry.messages.map((message) => (heard.includes(message) ? { ...message, deliveredAt: delivered } : message));
  record(entry, 'planner', reply, about);
  touch(entry);
  entry.partial = '';
  emit(entry, { type: 'plan' });
  return owed(entry).length > 0;
}

async function drain(): Promise<void> {
  if (running !== null) return;
  const mine = generation;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    running = next;
    let more = false;
    try {
      more = await runTurn(next, mine);
    } finally {
      if (mine === generation) {
        running = null;
        const entry = plans.get(next);
        if (entry !== undefined) emit(entry, { type: 'turn', state: 'idle', partial: '' });
      }
    }
    if (mine !== generation) return;
    // A message sent while she replied: she answers it in a turn of its
    // own, as the real planner's follow-up turn does (src/plans/planner.ts).
    if (more && !queue.includes(next)) queue.push(next);
  }
}

function enqueue(entry: MockPlan): void {
  if (running === entry.record.id || queue.includes(entry.record.id)) return;
  queue.push(entry.record.id);
  if (running !== null) emit(entry, { type: 'turn', state: 'queued', partial: '' });
  void drain();
}

function stream(req: IncomingMessage, res: ServerResponse, entry: MockPlan): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const send = (event: PlanStreamEventJson): void => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  send({ type: 'turn', ...turnOf(entry.record.id) });
  entry.streams.add(send);
  const ping = setInterval(() => res.write(': keep-alive\n\n'), PING_MS);
  const end = (): void => {
    if (!openStreams.delete(end)) return;
    clearInterval(ping);
    entry.streams.delete(send);
    res.end();
  };
  openStreams.add(end);
  res.on('close', end);
  req.resume();
}

function answerOf(question: PlanQuestionJson, value: unknown): PlanAnswerJson {
  if (typeof value !== 'object' || value === null) throw new Refusal(400, 'plan_invalid', 'answer must be an object');
  const raw = value as Record<string, unknown>;
  const { kind } = question.card;
  switch (raw['kind']) {
    case 'your-call':
      return { kind: 'your-call' };
    case 'option':
      if (kind === 'options' && question.card.options.some((option) => option.id === raw['optionId'])) return { kind: 'option', optionId: String(raw['optionId']) };
      break;
    case 'keep':
      if (kind === 'keep') return { kind: 'keep' };
      break;
    case 'change':
      if (kind === 'keep') return { kind: 'change', text: text(raw['text'], 'change text', 2_000) };
      break;
    case 'text':
      if (kind === 'open') return { kind: 'text', text: text(raw['text'], 'answer text', 2_000) };
      break;
  }
  throw new Refusal(400, 'plan_invalid', `that answer does not fit a ${kind} card`);
}

async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET';
  const segments = url.pathname.slice(PREFIX.length).split('/').filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
  let body: Record<string, unknown> = {};
  if (method === 'POST') body = await readBody(req);
  else req.resume();
  if (segments.length === 0) {
    if (method === 'GET') {
      json(res, 200, { plans: listPlanSummaries() });
      return;
    }
    const name = text(body['name'], 'plan name', 80);
    // As GC's ledger: a name of only zero-width, format or combining
    // characters would show the owner nothing.
    if (!hasVisibleCharacters(name)) throw new Refusal(400, 'plan_invalid', 'plan name must carry a visible character; give the plan a name the owner can read');
    const repo = body['repo'];
    if (repo !== undefined && repo !== null && (typeof repo !== 'string' || !MANAGED_REPOS.includes(repo))) {
      throw new Refusal(400, 'plan_invalid', `plan repo ${JSON.stringify(repo)} is not one of this instance's managed repositories; leave it out for a project that has no repository yet`);
    }
    planSeq += 1;
    const at = now();
    const id = `plan-${planSeq.toString(16).padStart(12, '0')}`;
    const record: PlanRecordJson = { id, name, repo: typeof repo === 'string' ? repo : null, status: 'planning', blueprintRevision: 0, createdAt: at, updatedAt: at };
    plans.set(id, { record, blueprint: null, revisions: [], marks: [], questions: [], messages: [], partial: '', turnRead: null, knew: {}, streams: new Set(), approvals: [], handed: new Map(), copyFor: null });
    json(res, 201, { plan: record });
    return;
  }
  const entry = plan(segments[0] ?? '');
  const [, part, key, action] = segments;
  if (method === 'GET' && part === undefined) {
    json(res, 200, { plan: entry.record, blueprint: entry.blueprint, questions: viewQuestions(entry), marks: entry.marks });
    return;
  }
  if (method === 'GET' && part === 'blueprint' && key !== undefined && action === undefined) {
    if (key === 'revisions') {
      json(res, 200, { revisions: entry.revisions.map(({ revision, createdAt, format }) => ({ revision, createdAt, format })) });
      return;
    }
    const found = entry.revisions.find((revision) => String(revision.revision) === key);
    if (found === undefined) throw new Refusal(404, 'blueprint_not_found', `this plan has no Blueprint revision ${key}`);
    json(res, 200, { blueprint: found });
    return;
  }
  if (method === 'GET' && part === 'build' && key === undefined) {
    json(res, 200, { build: buildView(entry) });
    return;
  }
  if (method === 'GET' && part === 'build' && key === 'repository') {
    json(res, 200, { check: repoCheck(entry, url.searchParams.get('name') ?? '', url.searchParams.get('host')) });
    return;
  }
  if (method === 'POST' && part === 'build' && key === 'approve') {
    const { repository, ...rest } = body;
    if (repository !== undefined) await createRepo(entry, repository);
    json(res, 200, approveBuild(entry, rest));
    return;
  }
  if (method === 'GET' && part === 'messages' && key === undefined) {
    const after = Number(url.searchParams.get('after') ?? '0');
    json(res, 200, { messages: entry.messages.filter((message) => message.id > after), turn: turnOf(entry.record.id), owed: owed(entry).length });
    return;
  }
  if (method === 'GET' && part === 'stream') {
    stream(req, res, entry);
    return;
  }
  if (method !== 'POST') throw new Refusal(404, 'not_found', url.pathname);
  if (part === 'messages' && key === undefined) {
    planning(entry);
    const questionKey = typeof body['questionKey'] === 'string' ? body['questionKey'] : null;
    const about = typeof body['about'] === 'object' && body['about'] !== null ? body['about'] as PlanMessageAboutJson : null;
    const message = record(entry, 'owner', text(body['text'], 'message text', 20_000), questionKey, about);
    touch(entry);
    emit(entry, { type: 'plan' });
    enqueue(entry);
    json(res, 202, { message, turn: turnOf(entry.record.id) });
    return;
  }
  if (part === 'messages' && key === 'retry') {
    planning(entry);
    if (owed(entry).length === 0) throw new Refusal(409, 'nothing_owed', 'every message has its answer; say something new instead');
    enqueue(entry);
    json(res, 202, { turn: turnOf(entry.record.id) });
    return;
  }
  if (part === 'archive') {
    entry.record = { ...entry.record, status: 'archived', updatedAt: now() };
    emit(entry, { type: 'plan' });
    json(res, 200, { plan: entry.record });
    return;
  }
  if (part === 'assumptions' && key !== undefined && action === 'keep') {
    planning(entry);
    const shown = entry.revisions.find((revision) => revision.revision === body['revision']);
    const was = shown?.format === 2 ? shown.document.assumptions.find((assumption) => assumption.key === key) : undefined;
    if (was === undefined) throw new Refusal(400, 'plan_invalid', `that revision of the Blueprint has no assumption "${key}"`);
    const reads = currentDocument(entry)?.assumptions.find((assumption) => assumption.key === key);
    if (reads === undefined || reads.says !== was.says) throw new Refusal(409, 'blueprint_changed', `the planner changed the assumption "${key}" since; read the Blueprint again`);
    const mark: PlanMarkJson = entry.marks.find((candidate) => candidate.kind === 'kept' && candidate.key === key) ?? { kind: 'kept', key, text: reads.says, markedAt: now() };
    entry.marks = [...entry.marks.filter((candidate) => candidate !== mark), mark];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { mark });
    return;
  }
  if (part === 'ideas' && key !== undefined && action === 'star') {
    planning(entry);
    if (typeof body['starred'] !== 'boolean') throw new Refusal(400, 'plan_invalid', 'starred must be true or false');
    const existing = entry.marks.find((candidate) => candidate.kind === 'starred' && candidate.key === key) ?? null;
    let mark: PlanMarkJson | null = null;
    if (body['starred']) {
      const idea = currentDocument(entry)?.ideas.find((candidate) => candidate.key === key);
      if (idea === undefined) throw new Refusal(409, 'blueprint_changed', `the Blueprint has no parked idea "${key}" now; read it again`);
      mark = existing ?? { kind: 'starred', key, text: idea.text, markedAt: now() };
      if (existing === null) entry.marks = [...entry.marks, mark];
    } else {
      entry.marks = entry.marks.filter((candidate) => candidate !== existing);
    }
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { mark });
    return;
  }
  if (part === 'questions' && key !== undefined && (action === 'answer' || action === 'park')) {
    planning(entry);
    const index = entry.questions.findIndex((question) => question.key === key);
    const question = entry.questions[index];
    if (question === undefined) throw new Refusal(404, 'question_not_found', `no card "${key}" in this plan`);
    if (question.status === 'withdrawn') throw new Refusal(409, 'question_withdrawn', 'the planner took this card back');
    let next: PlanQuestionJson;
    if (action === 'park') {
      if (question.status !== 'open') throw new Refusal(409, 'question_answered', 'an answered card cannot be parked');
      next = { ...question, parkedAt: now() };
    } else {
      if (body['cardRevision'] !== question.cardRevision) {
        throw new Refusal(409, 'question_changed', 'the card was reworded since you saw it; read the plan again and answer the card as it is now');
      }
      const note = typeof body['note'] === 'string' && body['note'].trim() !== '' ? body['note'].trim() : null;
      next = { ...question, status: 'answered', answer: answerOf(question, body['answer']), note, answeredBy: 'owner', answeredAt: now(), parkedAt: null };
    }
    entry.questions[index] = next;
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { question: next });
    return;
  }
  throw new Refusal(404, 'not_found', url.pathname);
}

// ---------------------------------------------------------------------
// The build view and the approval (#693 phase 3), as GC's routes answer
// ---------------------------------------------------------------------

class BuildRefusal extends Refusal {
  constructor(status: number, code: string, detail: string, readonly details: Record<string, unknown> = {}) {
    super(status, code, detail);
  }
}

const sha256 = (build: BuildPlan): string => createHash('sha256').update(JSON.stringify(build)).digest('hex');

/** The repository a plan builds in: its own, or the one the test set. */
function repoOf(entry: MockPlan): string | null {
  return entry.record.repo ?? buildRepo;
}

const STARTED: ReadonlySet<HeistState> = new Set<HeistState>(['working', 'with-perkins', 'ready-to-merge', 'merging', 'merged']);

type Doc = BlueprintDocument & { readonly build: BuildPlan };
type Heist = BuildPlan['heists'][number];

/** How a heist stands against what was handed over: the test's word for
 * it, else compared with the heist as it was handed over. */
function handoverOf(entry: MockPlan, heist: Heist): PlanHandover {
  const set = buildHandovers.get(heist.key);
  if (set !== undefined) return set;
  const was = entry.handed.get(heist.key);
  if (was === undefined) return 'new';
  const state = buildStates.get(heist.key);
  if (state === 'failed') return 'failed';
  if (was.heist === JSON.stringify(heist)) return 'handed-over';
  return state !== undefined && STARTED.has(state) ? 'started' : 'changed';
}

/** Each heist's state: the test's word for it, else planned until it is
 * handed over, then waiting for what it waits on, or queued. */
function heistStates(entry: MockPlan, doc: Doc): ReadonlyMap<string, HeistState> {
  const states = new Map<string, HeistState>();
  for (const heist of doc.build.heists) {
    const handover = handoverOf(entry, heist);
    const set = buildStates.get(heist.key) ?? (handover === 'started' ? 'working' : handover === 'failed' ? 'failed' : undefined);
    states.set(heist.key, set ?? (handover === 'new' ? 'planned' : heist.after.every((key) => (buildStates.get(key) ?? '') === 'merged') ? 'queued' : 'waiting'));
  }
  return states;
}

/** Heists handed over before that this version no longer has. */
function droppedOf(entry: MockPlan, doc: Doc): readonly PlanBuildDroppedJson[] {
  const keys = new Set(doc.build.heists.map((heist) => heist.key));
  const gone = [...entry.handed]
    .filter(([key]) => !keys.has(key))
    .map(([key, was]) => ({ key, title: was.title, entryId: was.entryId, started: STARTED.has(buildStates.get(key) ?? 'queued') }));
  return [...gone, ...buildDropped.filter((heist) => !keys.has(heist.key) && !gone.some((other) => other.key === heist.key))];
}

function stateWords(state: HeistState, waitsOn: readonly { readonly title: string; readonly state: HeistState }[]): string {
  switch (state) {
    case 'planned': return 'Not approved yet';
    case 'waiting': {
      // As GC's status function says it (src/plans/build-status.ts).
      const open = waitsOn.filter((other) => other.state !== 'merged');
      const yours = open.filter((other) => other.state === 'ready-to-merge').map((other) => other.title);
      const rest = open.filter((other) => other.state !== 'ready-to-merge').map((other) => other.title);
      const failed = open.filter((other) => other.state === 'failed').map((other) => other.title);
      const base = yours.length > 0
        ? `Waiting for you to merge ${joinNames(yours)}${rest.length > 0 ? `, and on ${joinNames(rest)}` : ''}`
        : `Waiting on ${joinNames(rest)}`;
      return failed.length === 0 ? base : `${base}: ${joinNames(failed)} ${failed.length === 1 ? 'has' : 'have'} failed`;
    }
    case 'queued': return 'Waiting for a free minion';
    case 'working': return 'A minion is building it';
    case 'with-perkins': return 'Perkins is checking it';
    case 'ready-to-merge': return 'Ready for you to merge';
    case 'merging': return 'Merging';
    case 'merged': return 'Merged';
    case 'failed': return 'It stopped: GC could not finish it';
    case 'held': return 'Held by you';
  }
}

function buildStatus(entry: MockPlan, doc: Doc): BuildStatus {
  const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
  const states = heistStates(entry, doc);
  const heists: HeistStatus[] = doc.build.heists.map((heist, index) => {
    const state = states.get(heist.key)!;
    const waitingOn = heist.after.map((key) => ({ key, title: titles.get(key)!, state: states.get(key)! }));
    return {
      key: heist.key,
      state,
      requirements: heist.covers,
      steps: (doc.flow?.steps ?? []).filter((step) => step.requirements.some((id) => heist.covers.includes(id))).map((step) => step.id),
      words: stateWords(state, waitingOn),
      waitingOn,
      reason: state === 'failed' ? 'The checks failed three times; GC stopped it so you can look.' : null,
      heldBy: state === 'held' ? 'owner' : null,
      jobId: state === 'planned' ? null : `job-${index + 1}`,
      prUrl: state === 'ready-to-merge' || state === 'merging' || state === 'merged' ? `https://example.com/pantry-pal/pull/${index + 1}` : null,
      revision: state === 'planned' ? null : entry.handed.get(heist.key)?.revision ?? entry.blueprint?.revision ?? null,
    };
  });
  // Dropped heists come after the plan's, as GC's status function puts them.
  const dropped = droppedOf(entry, doc).map((heist): HeistStatus => {
    const state = buildStates.get(heist.key) ?? (heist.started ? 'working' : 'queued');
    return {
      key: heist.key, state, requirements: [], steps: [], words: stateWords(state, []), waitingOn: [], reason: null, heldBy: null,
      jobId: `job-${heist.key}`, prUrl: null, revision: entry.handed.get(heist.key)?.revision ?? null,
    };
  });
  const part = (id: string, keys: readonly string[]): { id: string; state: HeistState; heists: readonly string[] } =>
    ({ id, state: attentionState(keys.map((key) => states.get(key)!)), heists: keys });
  const of = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return {
    heists: [...heists, ...dropped],
    requirements: doc.requirements.map((requirement) => part(requirement.id, doc.build.heists.filter((heist) => heist.covers.includes(requirement.id)).map((heist) => heist.key))),
    steps: (doc.flow?.steps ?? []).map((step) => part(step.id, doc.build.heists.filter((heist) => heist.covers.some((id) => step.requirements.includes(id))).map((heist) => heist.key))),
    summary: { total: heists.length, merged: of('merged'), ready: of('ready-to-merge'), failed: of('failed'), held: of('held'), started: heists.some((heist) => heist.state !== 'planned') },
    lines: [],
  };
}

/** The heists whose entries, not started, wait on `key`'s, near or far. */
function movesOf(entry: MockPlan, doc: Doc, key: string): readonly string[] {
  if (!entry.handed.has(key) && !buildHandovers.has(key)) return [];
  const states = heistStates(entry, doc);
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const heist of doc.build.heists) {
      if (found.has(heist.key) || heist.key === key) continue;
      const handover = handoverOf(entry, heist);
      if (handover !== 'handed-over' && handover !== 'changed') continue;
      if (STARTED.has(states.get(heist.key)!)) continue;
      if (heist.after.some((other) => other === key || found.has(other))) {
        found.add(heist.key);
        grew = true;
      }
    }
  }
  return doc.build.heists.map((heist) => heist.key).filter((other) => found.has(other));
}

/** What GC says is too large, in its words. */
function limitsOf(doc: Doc): readonly PlanBuildLimitJson[] {
  const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
  return buildLimits.map((limit): PlanBuildLimitJson => {
    switch (limit.kind) {
      case 'answers': return { kind: 'answers', heists: doc.build.heists.map((heist) => heist.key), words: 'The answers are too long for a minion to read whole: fold them into the Blueprint.' };
      case 'heist': return { kind: 'heist', heists: limit.heists, words: `“${titles.get(limit.heists[0] ?? '') ?? limit.heists[0] ?? ''}” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.` };
      case 'plan': return { kind: 'plan', heists: doc.build.heists.map((heist) => heist.key), words: 'The plan is too long to hand to the minions in one piece: shorten the Blueprint.' };
      case 'blueprint': return { kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' };
      case 'approval': return { kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' };
      case 'setup': return { kind: 'setup', heists: doc.build.heists.map((heist) => heist.key), words: `${doc.build.heists[0]?.title ?? 'A heist'} and the others wait on nothing: one heist sets the new repository up first.` };
    }
  });
}

/** Where the Blueprint's copy goes in the repository. */
function copyPath(entry: MockPlan): string {
  const slug = entry.record.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '') || 'plan';
  return `.gru-command/plans/${slug}-${entry.record.id.replace(/^plan-/u, '').slice(0, 8)}.md`;
}

/** The plans list's build words, as GC's GET /api/plans gives them: null
 * when the newest Blueprint has no build plan, else the status summary. */
function buildSummary(entry: MockPlan): BuildSummary | null {
  const doc = currentDocument(entry);
  if (doc === null || doc.build === null) return null;
  return buildStatus(entry, doc as Doc).summary;
}

function buildView(entry: MockPlan): PlanBuildJson {
  const doc = currentDocument(entry);
  const build = doc?.build ?? null;
  const full = doc === null || build === null ? null : (doc as Doc);
  const states = full === null ? new Map<string, HeistState>() : heistStates(entry, full);
  return {
    planId: entry.record.id,
    revision: entry.blueprint?.revision ?? 0,
    shape: doc?.shape ?? null,
    sha256: build === null ? null : sha256(build),
    repo: repoOf(entry),
    holds: doc === null ? [] : buildHolds(doc, viewQuestions(entry)),
    limits: full === null ? [] : limitsOf(full),
    heists: full === null ? [] : full.build.heists.map((heist) => {
      const handover = handoverOf(entry, heist);
      return {
        key: heist.key,
        title: heist.title,
        handover,
        entry: handover === 'new' ? null : { id: entry.handed.get(heist.key)?.entryId ?? `entry-${heist.key}`, state: states.get(heist.key) === 'failed' ? 'failed' : 'queued', job: null },
        moves: movesOf(entry, full, heist.key),
      };
    }),
    dropped: full === null ? [] : droppedOf(entry, full),
    blueprintFile: { path: copyPath(entry), current: build !== null && entry.copyFor === sha256(build) },
    approvals: entry.approvals,
    ...(full === null ? {} : { status: buildStatus(entry, full) }),
    ...(newRepo === null || (repoOf(entry) !== null && (entry.repository?.created ?? null) === null) ? {} : { newRepository: repositoryOf(entry) }),
  };
}

// A plan without a repository (new-repository mode), as GC's routes answer
// ---------------------------------------------------------------------

const MOCK_ACCOUNT = 'mona';

function repositoryOf(entry: MockPlan): NonNullable<MockPlan['repository']> {
  const suggested = entry.record.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64) || 'new-project';
  entry.repository ??= { suggested, creating: null, failure: null, created: null };
  return entry.repository;
}

function repoCheck(entry: MockPlan, name: string, host: string | null): PlanRepoCheckJson {
  const base = { name, host: 'github.com', kind: 'github' as const, account: MOCK_ACCOUNT, hosts: [{ host: 'github.com', kind: 'github' as const, account: MOCK_ACCOUNT, problem: null }] };
  if (host !== null && host !== 'github.com') return { ...base, host: null, kind: null, account: null, ready: false, words: `GC doesn't create repositories on ${host}: choose one of the hosts it offers.` };
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(name)) return { ...base, ready: false, words: 'A repository name is lowercase letters, digits and dashes, at most 64, starting and ending with a letter or digit: change the name to fit.' };
  if (MANAGED_REPOS.includes(name)) return { ...base, ready: false, words: `${name} is one of GC's repositories already. Choose another name.` };
  if (newRepo?.noWorkflow === true) return { ...base, ready: false, words: "gh's sign-in can't push the CI file a new repository needs: run `gh auth refresh -h github.com -s workflow`, then check again." };
  if (newRepo?.taken.has(name) === true) return { ...base, ready: false, words: `${name} is taken on GitHub (${MOCK_ACCOUNT}/${name}). Choose another name.` };
  return { ...base, ready: true, words: `GC will create a private repository, ${name}, on GitHub as ${MOCK_ACCOUNT}, when you approve.` };
}

/** Each step in turn, a pause apart; a failure the test asked for at its
 * step, recorded for the page and FOR YOU, nothing handed over. */
async function createRepo(entry: MockPlan, sent: unknown): Promise<void> {
  if (newRepo === null || repoOf(entry) !== null) throw new Refusal(400, 'plan_invalid', 'this plan takes no repository');
  const wanted = sent as { name?: unknown; host?: unknown };
  if (typeof wanted?.name !== 'string' || typeof wanted.host !== 'string') throw new Refusal(400, 'plan_invalid', 'repository is { name, host }');
  const { name, host } = wanted as { name: string; host: string };
  const repository = repositoryOf(entry);
  const startedAt = now();
  const mode = newRepo;
  try {
    for (const step of ['check', 'folder', 'commit', 'remote', 'private', 'push', 'config', 'manage'] as const) {
      repository.creating = { approvalId: 'v-mock', name, host, step, startedAt };
      await wait(mode.slowMs);
      const failing = mode.fail;
      const takenNow = step === 'remote' && mode.taken.has(name);
      if (failing?.step === step || takenNow) {
        mode.fail = null;
        const words = takenNow ? `${name} is taken on GitHub (${MOCK_ACCOUNT}/${name}). Choose another name.` : failing!.words;
        // Past the remote step the repository is on GitHub: it stays.
        const past = ['private', 'push', 'config', 'manage'].indexOf(step);
        const finish = step === 'private' ? 'make it private there, then Try again finishes it.' : 'Try again finishes it.';
        const stays = takenNow || past < 0
          ? null
          : `${name} is on GitHub now, ${step === 'private' ? 'public' : 'private'} and ${past >= 2 ? 'with only its first page' : 'empty'}: ${finish} With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.`;
        repository.failure = { approvalId: 'v-mock', name, host, step, words, stays, failedAt: now() };
        touch(entry);
        throw new BuildRefusal(409, 'build_repository', words, { step, name, host });
      }
    }
  } finally {
    repository.creating = null;
  }
  repository.failure = null;
  const ci = mode.ciOff
    ? `GitHub Actions is off for ${MOCK_ACCOUNT}/${name}, so its CI can't run and the set-up heist can't pass: turn Actions on in ${MOCK_ACCOUNT}/${name}'s Settings, under Actions → General.`
    : null;
  repository.created = { approvalId: 'v-mock', name, host, account: MOCK_ACCOUNT, url: `https://github.com/${MOCK_ACCOUNT}/${name}.git`, createdAt: now(), ci };
  entry.record = { ...entry.record, repo: name };
  touch(entry);
}

/** Why GC could not create a plan's repository, for the board's FOR YOU row. */
export function planRepoFailure(id: string): { readonly name: string; readonly words: string; readonly failedAt: string } | null {
  const failure = plans.get(id)?.repository?.failure ?? null;
  return failure === null ? null : { name: failure.name, words: failure.words, failedAt: failure.failedAt };
}

/** A refusal the test asked for, in GC's own words. */
function askedRefusal(entry: MockPlan, code: string): BuildRefusal {
  const name = entry.record.name;
  const latest = entry.blueprint?.revision ?? 0;
  switch (code) {
    case 'build_owner_only': return new BuildRefusal(403, code, 'Only the owner approves a build plan, on the Plan page. Tell them it is ready.');
    case 'planner_working': return new BuildRefusal(409, code, `Margo is working on ${name} right now. Approve once she has finished, so the plan you approve is the one you read.`);
    case 'build_no_repository': return new BuildRefusal(409, code, `${name} has no repository yet, so its build can't start.`);
    case 'build_not_ready': return new BuildRefusal(409, code, `Version ${latest} of ${name} is still a draft: agree the Blueprint with Margo first, then approve its build plan.`);
    case 'build_stale': return new BuildRefusal(409, code, `Margo wrote version ${latest + 1} after version ${latest}, the one you read: she changed Live updates. Read version ${latest + 1}, then approve it.`, { revision: latest + 1, changes: [] });
    case 'build_changed': return new BuildRefusal(409, code, `This is not the build plan of version ${latest} as GC keeps it: read it again, then approve what you see.`);
    case 'build_selection': return new BuildRefusal(409, code, 'Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.');
    case 'build_held': return new BuildRefusal(409, code, '“How do you two sign in?” waits for your answer, and it holds Barcode scanning.', {
      holds: [{ key: 'sign-in', reason: 'waiting', steps: [], wholePlan: false, heists: ['barcode-scanning'] }], limits: [],
    });
    case 'build_started': return new BuildRefusal(409, code, 'Quick add is already being built: read the plan again, then approve.', { heists: ['quick-add'] });
    case 'build_overtaken': return new BuildRefusal(409, code, `Another approval of ${name} went through a moment ago: read the plan again, then approve what is left.`);
    case 'build_too_large': return new BuildRefusal(413, code, 'These heists carry more of the plan than GC hands over in one approval: tick fewer heists, approve them, then approve the rest.');
    case 'build_history_full': return new BuildRefusal(409, code, `GC can't record more approvals of ${name}: its record of them is full. Ask Margo to start a new plan from this Blueprint.`);
    case 'build_interrupted': return new BuildRefusal(503, code, 'GC was interrupted while handing the heists over. It finishes them at its next start, or now if you approve again with the same ticks. Nothing is handed over twice.');
    default: return new BuildRefusal(409, code, `GC refused the approval (${code}).`);
  }
}

const APPROVE_FIELDS = ['blueprintFile', 'revision', 'selected', 'sha256', 'surface'];

/** The approval, as GC's route takes it: the owner's ticks bound to the
 * version read, refused in GC's words, handing over what was ticked and
 * what moves with it, cancelling what was replaced or dropped. */
function approveBuild(entry: MockPlan, body: Record<string, unknown>): PlanBuildApprovedJson {
  if (body['surface'] !== 'plan-room') throw askedRefusal(entry, 'build_owner_only');
  const selected = body['selected'];
  if (Object.keys(body).sort().join(',') !== APPROVE_FIELDS.join(',') || typeof body['blueprintFile'] !== 'boolean' || !Array.isArray(selected) || !selected.every((key) => typeof key === 'string')) {
    throw new Refusal(400, 'plan_invalid', `an approval is { ${APPROVE_FIELDS.join(', ')} } and nothing else`);
  }
  if (refuseNext !== null) {
    const code = refuseNext;
    refuseNext = null;
    throw askedRefusal(entry, code);
  }
  if (running !== null) throw askedRefusal(entry, 'planner_working');
  planning(entry);
  if (repoOf(entry) === null) throw askedRefusal(entry, 'build_no_repository');
  const doc = currentDocument(entry);
  const latest = entry.blueprint?.revision ?? 0;
  const revision = body['revision'];
  if (typeof revision !== 'number' || revision > latest) throw new Refusal(400, 'plan_invalid', `${entry.record.name} has no version ${String(revision)}`);
  if (revision < latest) throw askedRefusal(entry, 'build_stale');
  if (doc?.shape !== 'agreed' || doc.build === null) throw askedRefusal(entry, 'build_not_ready');
  const full = doc as Doc;
  const sha = sha256(full.build);
  if (body['sha256'] !== sha) throw askedRefusal(entry, 'build_changed');
  const byKey = new Map(full.build.heists.map((heist) => [heist.key, heist]));
  const titles = new Map(full.build.heists.map((heist) => [heist.key, heist.title]));
  const ticked = new Set(selected as string[]);
  const unknown = [...ticked].find((key) => !byKey.has(key));
  if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `${JSON.stringify(unknown)} is not a heist of version ${latest}`);
  const handover = (key: string): PlanHandover => handoverOf(entry, byKey.get(key)!);
  const stands = (key: string): boolean => handover(key) === 'handed-over';
  for (const hold of buildHolds(full, viewQuestions(entry))) {
    if (!hold.heists.some((key) => ticked.has(key))) continue;
    const card = entry.questions.find((question) => question.key === hold.key);
    const words = holdWords(hold, card?.card.question ?? hold.key, titles);
    throw new BuildRefusal(409, 'build_held', `${words.lead} ${words.why}`, { holds: [hold], limits: [] });
  }
  for (const limit of limitsOf(full)) {
    if (limit.heists.some((key) => ticked.has(key)) || (limit.kind === 'blueprint' && body['blueprintFile'] === true)) {
      throw new BuildRefusal(409, 'build_held', limit.words, { holds: [], limits: [limit] });
    }
  }
  const order = full.build.heists.map((heist) => heist.key);
  // The same approval sent again finishes what was cut off: nothing twice.
  const chosen = order.filter((key) => ticked.has(key));
  const last = entry.approvals.at(-1);
  // Unless a heist of it failed since: then the same ticks hand that over again.
  const failedSince = last?.selected.some((key) => byKey.has(key) && handover(key) === 'failed') ?? false;
  if (last !== undefined && !failedSince && last.revision === latest && last.sha256 === sha && last.blueprintFile === body['blueprintFile'] && last.selected.join(',') === chosen.join(',')) {
    return { approval: last, handedOver: [], cancelled: [], again: true, words: `The build plan for ${entry.record.name} was approved again on the Plan page: nothing was handed over twice.` };
  }
  const twice = order.filter((key) => ticked.has(key) && handover(key) === 'handed-over');
  if (twice.length > 0) {
    const one = twice.length === 1;
    throw new BuildRefusal(409, 'build_selection', `${joinNames(twice.map((key) => titles.get(key)!))} ${one ? 'is' : 'are'} already handed over as ${one ? 'it reads' : 'they read'} in this version: untick ${one ? 'it' : 'them'}.`);
  }
  for (const key of order.filter((other) => ticked.has(other))) {
    const missing = byKey.get(key)!.after.filter((before) => !ticked.has(before) && !stands(before));
    if (missing.length === 0) continue;
    const names = joinNames(missing.map((before) => titles.get(before)!));
    throw new BuildRefusal(409, 'build_selection', `${titles.get(key)} waits on ${names}: tick ${names} too, or approve ${missing.length === 1 ? 'it' : 'them'} first.`);
  }
  const moved = order.filter((key) => !ticked.has(key) && order.some((other) => ticked.has(other) && ['changed', 'failed'].includes(handover(other)) && movesOf(entry, full, other).includes(key)));
  const copy = body['blueprintFile'] === true && entry.copyFor !== sha;
  const dropped = droppedOf(entry, full).filter((heist) => !heist.started);
  if (ticked.size === 0 && !copy && dropped.length === 0) {
    throw new BuildRefusal(409, 'build_selection', 'There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.');
  }
  const going = order.filter((key) => ticked.has(key) || moved.includes(key));
  const replaced = going.filter((key) => entry.handed.has(key) && ['changed', 'handed-over'].includes(handover(key)));
  const approval: PlanBuildApprovalJson = {
    approvalId: `v${latest}-${entry.approvals.length + 1}`, planId: entry.record.id, revision: latest, sha256: sha,
    selected: chosen, moved, cancelled: [...replaced, ...dropped.map((heist) => heist.key)],
    blueprintFile: body['blueprintFile'] === true, repo: repoOf(entry)!, approvedAt: now(),
  };
  const cancelled = [
    ...replaced.map((key) => ({ key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId })),
    ...dropped.map((heist) => ({ key: heist.key, title: heist.title, entryId: heist.entryId })),
  ];
  for (const key of going) {
    entry.handed.set(key, { heist: JSON.stringify(byKey.get(key)), title: titles.get(key)!, entryId: `entry-${key}-${entry.approvals.length + 1}`, revision: latest });
    buildHandovers.delete(key);
    if (buildStates.get(key) === 'failed') buildStates.delete(key);
  }
  for (const heist of dropped) {
    entry.handed.delete(heist.key);
    const at = buildDropped.findIndex((other) => other.key === heist.key);
    if (at >= 0) buildDropped.splice(at, 1);
  }
  if (copy) entry.copyFor = sha;
  entry.approvals.push(approval);
  touch(entry);
  emit(entry, { type: 'plan' });
  const startsNow = going.filter((key) => byKey.get(key)!.after.every((before) => buildStates.get(before) === 'merged')).length;
  return {
    approval,
    handedOver: going.map((key) => ({ key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId, state: 'queued' })),
    cancelled,
    again: false,
    words: `The build plan for ${entry.record.name} was approved on the Plan page: GC started ${startsNow} ${startsNow === 1 ? 'heist' : 'heists'}, ${going.length - startsNow} wait.`,
  };
}

/** Every plan as `GET /api/plans` lists it, newest change first: the
 * board's mock reads the plans' state from here too. */
export function listPlanSummaries(): readonly PlanSummaryJson[] {
  return [...plans.values()]
    .map((entry): PlanSummaryJson => {
      const waiting = entry.record.status === 'archived' ? [] : entry.questions.filter((question) => question.status === 'open');
      return {
        ...entry.record,
        openQuestions: waiting.length,
        oldestWaitingAt: waiting.map((question) => question.askedAt).sort()[0] ?? null,
        shape: entry.blueprint?.format === 2 ? entry.blueprint.document.shape : null,
        build: buildSummary(entry),
      };
    })
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** In-process tests only: the next turn stops at `at` ('read': before she
 * reads the plan; 'write': after, before she writes) until `release`;
 * `reached` resolves when it got there. */
export function pausePlanTurn(at: 'read' | 'write'): { readonly reached: Promise<void>; readonly release: () => void } {
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const got = new Promise<void>((resolve) => { reached = resolve; });
  const promise = new Promise<void>((resolve) => {
    release = () => {
      pauseReleases.delete(release);
      resolve();
    };
  });
  pauseReleases.add(release);
  pause = { at, reached, promise };
  return { reached: got, release };
}

/** Claim the request when it is a plan route; false lets the mock go on. */
export function handlePlanRequest(req: IncomingMessage, res: ServerResponse, url: URL, token: string): boolean {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
  if (req.headers.authorization !== `Bearer ${token}`) {
    req.resume();
    json(res, 401, { error: 'unauthorized' });
    return true;
  }
  handle(req, res, url).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof BuildRefusal) json(res, error.status, { error: error.code, detail: error.message, ...error.details });
    else if (error instanceof Refusal) json(res, error.status, { error: error.code, detail: error.message });
    else json(res, 500, { error: 'plan_failed', detail: String(error) });
  });
  return true;
}

/** The test controls: hold, release and fail the planner's next turn; and
 * for the build (#693 phase 3): `/__plan-build-repo?name=` (every plan
 * builds there), `/__plan-build-size?heists=1|5|30` (her build plan from
 * the next version on), `/__plan-build-state?key=&state=` (what a heist is
 * now; every plan hears it), `/__plan-build-refuse?code=` (the next
 * approval is refused so), `/__plan-build-handover?key=&handover=` (how a
 * heist stands against what was handed over), `/__plan-build-drop?key=&title=&started=1`
 * (a heist a newer version dropped) and `/__plan-build-limit?kind=&heists=a,b`
 * (what is too large). */
export function planControl(path: string, query: URLSearchParams = new URLSearchParams()): boolean {
  // New-repository mode: `/__plan-new-repo?slow=ms` turns it on;
  // `/__plan-new-repo-fail?step=&words=` fails the next try at that step;
  // `/__plan-new-repo-taken?name=` says the host has that name already.
  if (path === '/__plan-new-repo') {
    newRepo = { slowMs: Number(query.get('slow') ?? '0') || 0, fail: null, taken: new Set(), ciOff: query.get('ci') === 'off', noWorkflow: false };
    return true;
  }
  if (path === '/__plan-new-repo-scope' && newRepo !== null) {
    newRepo.noWorkflow = query.get('workflow') === 'missing';
    return true;
  }
  if (path === '/__plan-new-repo-fail' && newRepo !== null) {
    newRepo.fail = { step: (query.get('step') ?? 'remote') as PlanRepoStep, words: query.get('words') ?? 'GitHub refused to create it.' };
    return true;
  }
  if (path === '/__plan-new-repo-taken' && newRepo !== null) {
    newRepo.taken.add(query.get('name') ?? '');
    return true;
  }
  if (path === '/__plan-build-repo') {
    buildRepo = query.get('name');
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-size') {
    const size = Number(query.get('heists'));
    if (size !== 1 && size !== 5 && size !== 30) return false;
    buildSize = size;
    return true;
  }
  if (path === '/__plan-build-state') {
    const key = query.get('key');
    const state = query.get('state');
    if (key === null || state === null || !(HEIST_STATES as readonly string[]).includes(state)) return false;
    buildStates.set(key, state as HeistState);
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-refuse') {
    refuseNext = query.get('code');
    return refuseNext !== null;
  }
  if (path === '/__plan-build-handover') {
    const key = query.get('key');
    const handover = query.get('handover');
    if (key === null || handover === null || !['new', 'handed-over', 'changed', 'started', 'failed'].includes(handover)) return false;
    buildHandovers.set(key, handover as PlanHandover);
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-drop') {
    const key = query.get('key');
    const title = query.get('title');
    if (key === null || title === null) return false;
    buildDropped.push({ key, title, entryId: `entry-${key}`, started: query.get('started') === '1' });
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-limit') {
    const kind = query.get('kind');
    if (kind !== 'answers' && kind !== 'plan' && kind !== 'heist' && kind !== 'blueprint' && kind !== 'approval') return false;
    buildLimits.push({ kind, heists: (query.get('heists') ?? '').split(',').filter((key) => key !== '') });
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-turn-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = { promise, release };
    return true;
  }
  if (path === '/__plan-turn-release') {
    // Kept when the turn has not reached its last words yet.
    hold?.release();
    return true;
  }
  if (path === '/__plan-turn-fail') {
    failNext = true;
    return true;
  }
  return false;
}

export function resetPlans(): void {
  generation += 1;
  for (const end of [...openStreams]) end();
  plans.clear();
  queue.length = 0;
  running = null;
  messageSeq = 0;
  planSeq = 0;
  failNext = false;
  buildRepo = null;
  buildSize = 5;
  buildStates.clear();
  refuseNext = null;
  buildHandovers.clear();
  buildDropped.length = 0;
  buildLimits.length = 0;
  newRepo = null;
  hold?.release();
  hold = null;
  pause = null;
  for (const release of [...pauseReleases]) release();
}

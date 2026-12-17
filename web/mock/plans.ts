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
 * routes, the revision list and one revision answer as GC's do; so do the
 * owner's notes (the tray, send, change, take back, reopen), checked
 * against the latest version with src/plans/notes.ts. Her later turns close
 * each note sent to her: as changed in her new version when it is on What
 * this is (the section those turns rewrite), else as a reply that changed
 * nothing.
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
import { buildHolds, joinNames, type BuildHold } from '../../src/plans/build-plan.js';
import {
  BUILD_REFUSAL_WORDS,
  alreadyWords,
  approvalEffect,
  approvalWords,
  heldRefusal,
  isBodyRefusal,
  readApproveBody,
  versionChanges,
  type ApproveBody,
} from '../../src/plans/build-rules.js';
import { BLUEPRINT_FILE_TITLE, HEIST_STATES, attentionState, type BuildStatus, type BuildSummary, type HeistState, type HeistStatus } from '../../src/plans/build-status-types.js';
import type {
  PlanBuildApprovalJson,
  PlanHandedOverJson,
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
  PlanQuestionJson,
  PlanRecordJson,
  PlanStreamEventJson,
  PlanSummaryJson,
  PlanTurnJson,
  PlanViewQuestionJson,
} from '../src/lib/plan-client.js';
import { approvableNow, buildFactsOf, type BuildViewFacts } from '../src/lib/plan-waves.js';
import { notePartName, notePartText, PLAN_NOTE_PARTS, PLAN_NOTES_TRAY_MAX, quoteStarts, type PlanNote, type PlanNotePart } from '../../src/plans/notes.js';
import { hasVisibleCharacters } from '../src/lib/visible-text.js';
import { PANTRY_BUILD, PANTRY_ONE_HEIST_BUILD, pantryPalDocument, pantryWideBuild } from './plan-examples.js';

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
  /** The owner's notes, oldest first (none withdrawn), and how many were
   * ever added: the next id. */
  notes: PlanNote[];
  /** Notes an event GC cannot read left out: only an example sets it. */
  unreadableNotes?: number;
  notesAdded: number;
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
  /** What each approval handed over, by its id: the answer a repeat of it gets, as the route keeps its entries. */
  handedBy: Map<string, readonly PlanHandedOverJson[]>;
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
/** Who merges the pull requests in the build's repository, as the test sets it. */
let buildMergedBy: 'owner' | 'gc' = 'owner';
/** The test's word for how a heist stands, over what the approvals say. */
const buildHandovers = new Map<string, PlanHandover>();
/** Heists the test says a newer version dropped, on every plan. */
const buildDropped: { readonly key: string; readonly title: string; readonly entryId: string; readonly started: boolean }[] = [];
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
    document = parseBlueprintDocument(sent, { previous: currentDocument(entry), cards: entry.questions });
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
    const reworded = new Map(heard.flatMap((message) => (message.about?.kind === 'assumption' && message.about.intent === 'change'
      ? [[message.about.key, message.body.split('\n')[0]!.slice(0, 300)] as const]
      : [])));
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
      build: current.build ?? (buildSize === 1 ? PANTRY_ONE_HEIST_BUILD : buildSize === 30 ? pantryWideBuild() : PANTRY_BUILD),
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
  if (!first) closeNotes(entry);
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

/** She closes every note sent to her, in the version she just wrote: one
 * on What this is (which her later turns rewrite) as changed there, any
 * other as a reply that changed nothing, which the page never shows as done. */
function closeNotes(entry: MockPlan): void {
  const revision = entry.blueprint?.revision ?? 0;
  const at = now();
  entry.notes = entry.notes.map((note): PlanNote => {
    if (note.status !== 'sent') return note;
    return note.on.part === 'section' && note.on.key === 'what'
      ? { ...note, status: 'done', closing: { how: 'version', key: null, revision, reply: 'I put your note into What this is.', at } }
      : { ...note, status: 'replied', closing: { how: 'reply', key: null, revision, reply: 'I read it and kept this as it is for now: my reply says why.', at } };
  });
}

/** The owner's note routes, as GC's: the tray holds what is not sent yet. */
function notes(entry: MockPlan, res: ServerResponse, key: string | undefined, action: string | undefined, body: Record<string, unknown>): void {
  planning(entry);
  const latest = entry.blueprint;
  if (key === undefined) {
    const noteText = text(body['text'], 'note text', 1000);
    const on = typeof body['on'] === 'object' && body['on'] !== null ? body['on'] as Record<string, unknown> : {};
    const part = on['part'] as PlanNotePart;
    const partKey = String(on['key'] ?? '');
    if (!PLAN_NOTE_PARTS.includes(part)) throw new Refusal(400, 'plan_invalid', `note on.part must be one of ${PLAN_NOTE_PARTS.join(', ')}`);
    if (latest === null || latest.format !== 2 || on['revision'] !== latest.revision) {
      throw new Refusal(409, 'blueprint_changed', 'that is not the latest version of the Blueprint any more; read it again');
    }
    const shown = notePartText(latest.document, part, partKey);
    if (shown === undefined) throw new Refusal(400, 'plan_invalid', `version ${latest.revision} of the Blueprint does not have ${notePartName(part, partKey)}`);
    if (shown === null) throw new Refusal(400, 'plan_invalid', `${notePartName(part, partKey)} is empty in version ${latest.revision} of the Blueprint`);
    const quote = typeof on['quote'] === 'string' ? on['quote'] : null;
    const occurrence = quote === null ? null : Number(on['occurrence']);
    if (quote !== null && quoteStarts(shown, quote).length < (occurrence ?? 1)) {
      throw new Refusal(400, 'plan_invalid', `the words do not show that often in ${notePartName(part, partKey)}`);
    }
    if (entry.notes.filter((note) => note.status === 'draft').length >= PLAN_NOTES_TRAY_MAX) {
      throw new Refusal(409, 'notes_full', `the tray holds ${PLAN_NOTES_TRAY_MAX} notes; send them first`);
    }
    entry.notesAdded += 1;
    const note: PlanNote = {
      id: `N${entry.notesAdded}`, from: 'owner', text: noteText,
      on: { part, key: partKey, quote, occurrence, revision: latest.revision },
      status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
    };
    entry.notes = [...entry.notes, note];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { note });
    return;
  }
  if (key === 'send' && action === undefined) {
    const tray = entry.notes.filter((note) => note.status === 'draft');
    if (tray.length === 0 || latest === null) throw new Refusal(409, 'no_notes', 'the tray is empty: add a note first');
    const message = record(entry, 'owner', tray.length === 1 ? 'Here is a note on the Blueprint.' : `Here are ${tray.length} notes on the Blueprint.`, null,
      { kind: 'notes', notes: tray.map((note) => note.id), revision: latest.revision });
    const sending = { at: message.createdAt, messageId: message.id, revision: latest.revision };
    entry.notes = entry.notes.map((note) => (note.status === 'draft' ? { ...note, status: 'sent', sent: sending } : note));
    touch(entry);
    emit(entry, { type: 'plan' });
    enqueue(entry);
    json(res, 202, { message, notes: entry.notes.filter((note) => note.sent?.messageId === message.id), turn: turnOf(entry.record.id) });
    return;
  }
  const note = entry.notes.find((candidate) => candidate.id === key);
  if (note === undefined) throw new Refusal(404, 'note_not_found', `this plan has no note ${key}`);
  let next: PlanNote | null;
  if (action === 'withdraw' && note.status === 'sent') {
    // With her, it comes back while no turn of hers runs, as GC's.
    if (turnOf(entry.record.id).state === 'thinking') throw new Refusal(409, 'note_sent', `Margo is working with note ${key} now: take it back once her turn ends`);
    next = null;
  } else if (action === 'change' || action === 'withdraw') {
    if (note.status !== 'draft') throw new Refusal(409, 'note_sent', `note ${key} went to the planner already`);
    next = action === 'change' ? { ...note, text: text(body['text'], 'note text', 1000) } : null;
  } else if (action === 'reopen') {
    if (note.closing === null) throw new Refusal(409, 'note_not_closed', `note ${key} is not closed`);
    next = { ...note, status: 'draft', sent: null, closing: null, earlier: [...note.earlier, note.closing] };
  } else {
    throw new Refusal(404, 'not_found', `no note route "${action ?? ''}"`);
  }
  entry.notes = next === null ? entry.notes.filter((candidate) => candidate !== note) : entry.notes.map((candidate) => (candidate === note ? next! : candidate));
  touch(entry);
  emit(entry, { type: 'plan' });
  json(res, 200, next === null ? { withdrawn: key } : { note: next });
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
    plans.set(id, { record, blueprint: null, revisions: [], marks: [], notes: [], notesAdded: 0, questions: [], messages: [], partial: '', turnRead: null, knew: {}, streams: new Set(), approvals: [], handed: new Map(), copyFor: null, handedBy: new Map() });
    json(res, 201, { plan: record });
    return;
  }
  const entry = plan(segments[0] ?? '');
  const [, part, key, action] = segments;
  if (method === 'GET' && part === undefined) {
    json(res, 200, { plan: entry.record, blueprint: entry.blueprint, questions: viewQuestions(entry), marks: entry.marks, notes: entry.notes, unreadableNotes: entry.unreadableNotes ?? 0 });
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
  if (method === 'POST' && part === 'build' && key === 'approve') {
    json(res, 200, approveBuild(entry, body));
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
  if (part === 'notes') {
    notes(entry, res, key, action, body);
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
  return [...gone, ...buildDropped.filter((heist) => !keys.has(heist.key) && !gone.some((other) => other.key === heist.key))]
    .map((heist) => ({ ...heist, moves: droppedMoves(entry, doc, heist.key) }));
}

/** A state the test asked for that no build can be in. */
export class MockBuildStateError extends Error {
  override readonly name = 'MockBuildStateError';
}

/** Only what all it waits for is merged has started (or stopped); queued
 * means nothing it waits for is left, waiting that something is; merged
 * stays merged. Checked on every plan whose build plan has the heist, so a
 * picture taken from the mock is one a build can be in. */
function checkState(key: string, state: HeistState): void {
  for (const entry of plans.values()) {
    const doc = currentDocument(entry);
    if (doc === null || doc.build === null) continue;
    const full = doc as Doc;
    const heist = full.build.heists.find((each) => each.key === key);
    if (heist === undefined) continue;
    const states = heistStates(entry, full);
    const open = heist.after.filter((other) => states.get(other) !== 'merged');
    const title = (other: string): string => full.build.heists.find((each) => each.key === other)?.title ?? other;
    if (states.get(key) === 'merged' && state !== 'merged') throw new MockBuildStateError(`${heist.title} is merged: it stays merged`);
    if ((STARTED.has(state) || state === 'failed' || state === 'queued') && open.length > 0) {
      throw new MockBuildStateError(`${heist.title} can't be ${state}: it waits for ${joinNames(open.map(title))}, not merged yet`);
    }
    if (state === 'waiting' && open.length === 0) throw new MockBuildStateError(`${heist.title} can't be waiting: all it waits for is merged`);
  }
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
    // As GC's status function says them (src/plans/build-status.ts).
    case 'queued': return 'Queued for the next free minion';
    case 'working': return 'A minion is building it';
    case 'with-perkins': return 'With Perkins';
    case 'ready-to-merge': return 'Ready for you to merge';
    case 'merging': return 'Passed: GC is merging it';
    case 'merged': return 'Merged';
    case 'failed': return `Failed: ${FAILED_REASON}`;
    case 'held': return `Held: ${HELD_REASON}`;
  }
}

/** Why a heist failed or is held, in the words GC's status function uses
 * for a job that ended without a pull request, and one Gru parked. */
const FAILED_REASON = 'it ended without a pull request to merge';
const HELD_REASON = 'Gru parked it: ask Gru why, or to start it again';

/** How a heist handed over stands against the version it was approved on,
 * as GC's status function says it. */
function movedWords(state: HeistState, revision: number): string {
  const how = state === 'merged' ? 'Merged' : STARTED.has(state) ? 'Being built' : 'Approved';
  return `${how} as version ${revision} read it`;
}

function buildStatus(entry: MockPlan, doc: Doc): BuildStatus {
  const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
  const states = heistStates(entry, doc);
  const heists: HeistStatus[] = doc.build.heists.map((heist, index) => {
    const state = states.get(heist.key)!;
    const approvedAs = entry.handed.get(heist.key)?.revision ?? latestOf(entry);
    const waitingOn = heist.after.map((key) => ({ key, title: titles.get(key)!, state: states.get(key)! }));
    return {
      key: heist.key,
      state,
      requirements: heist.covers,
      steps: (doc.flow?.steps ?? []).filter((step) => step.requirements.some((id) => heist.covers.includes(id))).map((step) => step.id),
      words: stateWords(state, waitingOn),
      waitingOn,
      reason: state === 'failed' ? FAILED_REASON : state === 'held' ? HELD_REASON : null,
      heldBy: state === 'held' ? 'gru' : null,
      jobId: state === 'planned' ? null : `job-${index + 1}`,
      prUrl: PR_STATES.has(state) ? `https://example.com/pantry-pal/pull/${index + 1}` : null,
      revision: state === 'planned' ? null : approvedAs,
      changed: changedWords(entry, heist, state, approvedAs),
    };
  });
  // Dropped heists come after the plan's, as GC's status function puts them.
  const dropped = droppedOf(entry, doc).map((heist): HeistStatus => {
    const state = buildStates.get(heist.key) ?? (heist.started ? 'working' : 'queued');
    const approvedAs = entry.handed.get(heist.key)?.revision ?? null;
    return {
      key: heist.key, state, requirements: [], steps: [], words: stateWords(state, []), waitingOn: [],
      reason: state === 'failed' ? FAILED_REASON : state === 'held' ? HELD_REASON : null, heldBy: state === 'held' ? 'gru' : null,
      jobId: `job-${heist.key}`, prUrl: PR_STATES.has(state) ? `https://example.com/pantry-pal/pull/${heist.key}` : null, revision: approvedAs,
      changed: `${movedWords(state, approvedAs ?? latestOf(entry))}; version ${latestOf(entry)} drops it`,
    };
  });
  const part = (id: string, keys: readonly string[]): { id: string; state: HeistState; heists: readonly string[] } =>
    ({ id, state: attentionState(keys.map((key) => states.get(key)!)), heists: keys });
  const of = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return {
    heists: [...heists, ...dropped],
    requirements: doc.requirements.map((requirement) => part(requirement.id, doc.build.heists.filter((heist) => heist.covers.includes(requirement.id)).map((heist) => heist.key))),
    steps: (doc.flow?.steps ?? []).map((step) => part(step.id, doc.build.heists.filter((heist) => heist.covers.some((id) => step.requirements.includes(id))).map((heist) => heist.key))),
    // Ready counts every pull request of the plan waiting for the owner, a
    // dropped heist's too, as FOR YOU offers them.
    summary: {
      total: heists.length, merged: of('merged'), ready: [...heists, ...dropped].filter((heist) => heist.state === 'ready-to-merge').length,
      failed: of('failed'), held: of('held'), started: heists.some((heist) => heist.state !== 'planned'), unreadable: false,
      approvable: approvableNow(doc, { ...viewFacts(entry, doc), repo: repoOf(entry) }),
    },
    lines: [],
  };
}

/** The states a heist has a pull request in. */
const PR_STATES: ReadonlySet<HeistState> = new Set<HeistState>(['ready-to-merge', 'merging', 'merged']);

function latestOf(entry: MockPlan): number {
  return entry.blueprint?.revision ?? 0;
}

/** A heist approved before that this version reads differently, as GC's
 * status function says it: ticking it queues the change, unless its work
 * has started (until step 6 it is built as approved). */
function changedWords(entry: MockPlan, heist: Heist, state: HeistState, approvedAs: number): string | null {
  const handover = handoverOf(entry, heist);
  if (handover !== 'changed' && handover !== 'started') return null;
  const changes = handover === 'started' ? `version ${latestOf(entry)} changes it` : `version ${latestOf(entry)} changes it: ticking it queues the change`;
  return `${movedWords(state, approvedAs)}; ${changes}`;
}

/** What the shared rules read from the build view (`buildFactsOf`). */
function viewFacts(entry: MockPlan, doc: Doc): BuildViewFacts {
  return {
    heists: heistViews(entry, doc),
    dropped: droppedOf(entry, doc),
    holds: buildHolds(doc, viewQuestions(entry)),
    limits: limitsOf(doc),
    approvals: entry.approvals,
  };
}

/** Each heist as GC's build view lists it. */
function heistViews(entry: MockPlan, doc: Doc): PlanBuildJson['heists'] {
  const states = heistStates(entry, doc);
  return doc.build.heists.map((heist) => {
    const handover = handoverOf(entry, heist);
    const was = entry.handed.get(heist.key);
    return {
      key: heist.key,
      title: heist.title,
      handover,
      entry: handover === 'new' ? null : {
        id: was?.entryId ?? `entry-${heist.key}`,
        state: entryState(states.get(heist.key)),
        job: states.get(heist.key) === 'merged' ? 'merged' : null,
      },
      moves: movesOf(entry, doc, heist.key),
    };
  });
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

/** The heists whose entries, not started, wait on a dropped heist's. */
function droppedMoves(entry: MockPlan, doc: Doc, key: string): readonly string[] {
  const states = heistStates(entry, doc);
  const found = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const heist of doc.build.heists) {
      if (found.has(heist.key) || !entry.handed.has(heist.key) || STARTED.has(states.get(heist.key)!)) continue;
      const was = JSON.parse(entry.handed.get(heist.key)!.heist) as Heist;
      if (was.after.some((other) => other === key || found.has(other))) {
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

/** The notes the owner sent that Margo has not closed, as the route names
 * them: while one waits, nothing of the plan is approved. */
function notesWaiting(entry: MockPlan): readonly { readonly id: string; readonly on: string }[] {
  return entry.notes.filter((note) => note.status === 'sent').map((note) => ({ id: note.id, on: notePartName(note.on.part, note.on.key) }));
}

function buildView(entry: MockPlan): PlanBuildJson {
  const doc = currentDocument(entry);
  const build = doc?.build ?? null;
  const full = doc === null || build === null ? null : (doc as Doc);
  return {
    planId: entry.record.id,
    revision: entry.blueprint?.revision ?? 0,
    shape: doc?.shape ?? null,
    sha256: build === null ? null : sha256(build),
    repo: repoOf(entry),
    holds: doc === null ? [] : buildHolds(doc, viewQuestions(entry)),
    limits: full === null ? [] : limitsOf(full),
    heists: full === null ? [] : heistViews(entry, full),
    dropped: full === null ? [] : droppedOf(entry, full),
    mergedBy: buildMergedBy,
    notesWaiting: notesWaiting(entry),
    blueprintFile: { path: copyPath(entry), current: build !== null && entry.copyFor === sha256(build) },
    approvals: entry.approvals,
    ...(full === null ? {} : { status: buildStatus(entry, full) }),
  };
}

/** A refusal the test asked for, in GC's own words. */
function askedRefusal(entry: MockPlan, code: string): BuildRefusal {
  const name = entry.record.name;
  const latest = entry.blueprint?.revision ?? 0;
  const firstHeist = currentDocument(entry)?.build?.heists[0]?.title ?? 'Quick add';
  switch (code) {
    case 'planner_working': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.plannerWorking(name));
    case 'build_no_repository': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.noRepository(name));
    case 'build_not_ready': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.draft(name, latest));
    // The queue moved under the press: the route names the heists.
    case 'build_stale': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.queueMoved([firstHeist]), { heists: [currentDocument(entry)?.build?.heists[0]?.key ?? 'quick-add'], revision: latest, changes: [] });
    // A newer version (its own control, so both are drawn).
    case 'build_newer': return new BuildRefusal(409, 'build_stale', BUILD_REFUSAL_WORDS.stale(latest, latest + 1, 'she changed Live updates'), { revision: latest + 1, changes: [] });
    case 'build_changed': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.changed(latest));
    case 'build_overtaken': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.overtaken(name));
    case 'build_owner_only': {
      // What the route says to a body that is not from the Plan page.
      const body = readApproveBody({});
      return isBodyRefusal(body) ? new BuildRefusal(body.status, body.code, body.words) : new BuildRefusal(403, code, '');
    }
    case 'build_selection': return new BuildRefusal(409, code, 'Quick add waits on Shared list and Barcode scanning: tick Shared list and Barcode scanning too, or approve them first.');
    case 'build_held': {
      const sign = entry.questions.find((question) => question.key === 'sign-in');
      const hold: BuildHold = { key: 'sign-in', reason: 'waiting', steps: [{ id: 'sign-in', title: 'Sign in' }], wholePlan: false, heists: ['barcode-scanning'] };
      const held = heldRefusal([hold], [], new Set(['barcode-scanning']), () => sign?.card.question ?? 'How do you two sign in?', new Map([['barcode-scanning', 'Barcode scanning']]));
      return new BuildRefusal(409, code, held!.words, { holds: [hold] });
    }
    case 'build_too_large': return new BuildRefusal(413, code, BUILD_REFUSAL_WORDS.approvalTooLarge());
    case 'build_interrupted': return new BuildRefusal(503, code, BUILD_REFUSAL_WORDS.interrupted());
    default: return new BuildRefusal(409, code, `GC refused the approval (${code}).`);
  }
}

/** The approval id of a body, as the route makes it: the version, and a
 * digest of what was ticked and the approval it follows. */
function approvalIdOf(input: ApproveBody, after: string | null): string {
  const what = JSON.stringify({ after, blueprintFile: input.blueprintFile, selected: [...input.selected].sort(), sha256: input.sha256 });
  return `v${input.revision}-${createHash('sha256').update(what).digest('hex').slice(0, 16)}`;
}

/** The pipeline's state of a heist's entry, as GC's build view gives it. */
function entryState(state: HeistState | undefined): NonNullable<PlanBuildJson['heists'][number]['entry']>['state'] {
  switch (state) {
    case undefined:
    case 'planned':
    case 'waiting':
    case 'held':
      return 'waiting';
    case 'queued': return 'ready';
    case 'failed': return 'failed';
    default: return 'admitted';
  }
}

/** The approval, as GC's route takes it: its body read and refused as the
 * route reads and refuses it, its ticks judged by the shared rules
 * (src/plans/build-rules.ts), and handing over what was ticked and what
 * moves with it, cancelling what was replaced or dropped. */
function approveBuild(entry: MockPlan, body: Record<string, unknown>): PlanBuildApprovedJson {
  const read = readApproveBody(body);
  if (isBodyRefusal(read)) throw new BuildRefusal(read.status, read.code, read.words);
  if (refuseNext !== null) {
    const code = refuseNext;
    refuseNext = null;
    throw askedRefusal(entry, code);
  }
  const name = entry.record.name;
  if (running !== null) throw new BuildRefusal(409, 'planner_working', BUILD_REFUSAL_WORDS.plannerWorking(name));
  planning(entry);
  if (repoOf(entry) === null) throw new BuildRefusal(409, 'build_no_repository', BUILD_REFUSAL_WORDS.noRepository(name));
  const view = buildView(entry);
  const doc = currentDocument(entry);
  const latest = entry.blueprint?.revision ?? 0;
  const last = entry.approvals.at(-1);
  // The same approval sent again: it went through already, unless a heist
  // of it failed since; then what failed goes again.
  const same = last !== undefined && last.approvalId === approvalIdOf(read, entry.approvals.at(-2)?.approvalId ?? null);
  const full = doc as Doc;
  const failedSince = same && full.build !== null && last.selected.some((key) => view.heists.find((heist) => heist.key === key)?.handover === 'failed');
  if (same && !failedSince) {
    // Its own entries, as the pipeline sees them now.
    const handed = (entry.handedBy.get(last.approvalId) ?? []).map((item) => ({ ...item, state: view.heists.find((heist) => heist.key === item.key)?.entry?.state ?? item.state }));
    return { approval: last, handedOver: handed, cancelled: [], again: true, words: alreadyWords(name) };
  }
  if (read.revision > latest) throw new BuildRefusal(400, 'plan_invalid', BUILD_REFUSAL_WORDS.noVersion(name, read.revision, latest));
  if (read.revision < latest) {
    const before = entry.revisions.find((revision) => revision.revision === read.revision);
    const changed = before?.format === 2 && doc !== null ? versionChanges(before.document, doc) : { words: 'the Blueprint changed', changes: [] };
    throw new BuildRefusal(409, 'build_stale', BUILD_REFUSAL_WORDS.stale(read.revision, latest, changed.words), { revision: latest, changes: changed.changes });
  }
  if (doc?.shape !== 'agreed' || doc.build === null) throw new BuildRefusal(409, 'build_not_ready', BUILD_REFUSAL_WORDS.draft(name, latest));
  const waiting = notesWaiting(entry);
  if (waiting.length > 0) throw new BuildRefusal(409, 'build_not_ready', BUILD_REFUSAL_WORDS.notesWaiting(waiting), { notes: waiting.map((note) => note.id) });
  const sha = sha256(full.build);
  if (read.sha256 !== sha) throw new BuildRefusal(409, 'build_changed', BUILD_REFUSAL_WORDS.changed(latest));
  const byKey = new Map(full.build.heists.map((heist) => [heist.key, heist]));
  const titles = new Map(full.build.heists.map((heist) => [heist.key, heist.title]));
  const unknown = read.selected.filter((key) => !byKey.has(key));
  if (unknown.length > 0) throw new BuildRefusal(400, 'plan_invalid', BUILD_REFUSAL_WORDS.unknownHeists(latest, unknown));
  const facts = buildFactsOf(full.build, { ...view, holds: [], limits: [] }, true);
  const ticked = new Set(same ? read.selected.filter((key) => facts.standing.get(key)?.handover !== 'handed-over') : read.selected);
  const copyWanted = read.blueprintFile && !view.blueprintFile.current;
  const effect = approvalEffect(facts, ticked, copyWanted);
  if (effect.refusal !== null) throw new BuildRefusal(409, effect.refusal.code, effect.refusal.words, effect.refusal.heists.length === 0 ? {} : { heists: effect.refusal.heists });
  const going = new Set(effect.going);
  const holds = buildHolds(full, viewQuestions(entry));
  const limits = limitsOf(full);
  const held = heldRefusal(holds, limits.filter((limit) => limit.kind !== 'blueprint' && limit.kind !== 'approval'), going, (key) => entry.questions.find((question) => question.key === key)?.card.question ?? key, titles);
  const copyLimit = copyWanted ? limits.find((limit) => limit.kind === 'blueprint') : undefined;
  if (held !== null || copyLimit !== undefined) {
    throw new BuildRefusal(409, 'build_held', [held?.words ?? '', copyLimit === undefined ? '' : BUILD_REFUSAL_WORDS.copyHeld(copyLimit.words)].filter(Boolean).join(' '), {
      holds: holds.filter((hold) => hold.heists.some((key) => going.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => going.has(key)) })),
      limits: limits.filter((limit) => limit.heists.some((key) => going.has(key)) || limit === copyLimit),
    });
  }
  const dropped = droppedOf(entry, full).filter((heist) => !heist.started);
  const replaced = effect.going.filter((key) => entry.handed.has(key) && ['changed', 'handed-over'].includes(facts.standing.get(key)?.handover ?? 'new'));
  const failedAgain = effect.ticked.filter((key) => facts.standing.get(key)?.handover === 'failed').map((key) => titles.get(key)!);
  const approval: PlanBuildApprovalJson = {
    approvalId: approvalIdOf(read, last?.approvalId ?? null), planId: entry.record.id, revision: latest, sha256: sha,
    selected: effect.ticked, moved: effect.moved, cancelled: [...replaced, ...dropped.map((heist) => heist.key)],
    blueprintFile: effect.copy, repo: repoOf(entry)!, after: last?.approvalId ?? null, approvedAt: now(),
  };
  const cancelled = [
    ...replaced.map((key) => ({ key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId })),
    ...dropped.map((heist) => ({ key: heist.key, title: heist.title, entryId: heist.entryId })),
  ];
  for (const key of effect.going) {
    entry.handed.set(key, { heist: JSON.stringify(byKey.get(key)), title: titles.get(key)!, entryId: `entry-${key}-${entry.approvals.length + 1}`, revision: latest });
    buildHandovers.delete(key);
    if (buildStates.get(key) === 'failed') buildStates.delete(key);
  }
  for (const heist of dropped) {
    entry.handed.delete(heist.key);
    const at = buildDropped.findIndex((other) => other.key === heist.key);
    if (at >= 0) buildDropped.splice(at, 1);
  }
  if (effect.copy) entry.copyFor = sha;
  entry.approvals.push(approval);
  touch(entry);
  emit(entry, { type: 'plan' });
  // The pipeline's states once it has looked: free to start, or waiting.
  const handedOver = effect.going.map((key) => ({ key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId, state: (effect.waits.get(key) ?? []).length === 0 ? 'ready' : 'waiting' }));
  const own = [...handedOver, ...(effect.copy ? [{ key: 'plan.blueprint', title: BLUEPRINT_FILE_TITLE, entryId: `entry-blueprint-${entry.approvals.length}`, state: 'ready' }] : [])]
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  entry.handedBy.set(approval.approvalId, own);
  return {
    approval,
    handedOver: own,
    cancelled,
    again: false,
    words: approvalWords(name, handedOver, effect.copy, cancelled, failedAgain),
  };
}

/** The jobs the mock board holds for the plans' heists, so a heist's link
 * to its job on BUILD opens a row there. */
export function listPlanJobs(repo: string): readonly {
  readonly id: string; readonly repo: string; readonly title: string; readonly status: string; readonly updatedAt: string;
  readonly prUrl: string | null; readonly prState: string | null; readonly baseBranch: string | null; readonly note: string | null;
  readonly rounds: readonly never[]; readonly lane: null; readonly lastAgentActivity: null;
}[] {
  const jobs = new Map<string, ReturnType<typeof listPlanJobs>[number]>();
  for (const entry of plans.values()) {
    if (entry.record.status === 'archived') continue;
    const doc = currentDocument(entry);
    if (doc === null || doc.build === null) continue;
    const full = doc as Doc;
    const status = buildStatus(entry, full);
    for (const heist of status.heists) {
      if (heist.jobId === null || jobs.has(heist.jobId)) continue;
      const title = full.build.heists.find((item) => item.key === heist.key)?.title ?? entry.handed.get(heist.key)?.title ?? buildDropped.find((item) => item.key === heist.key)?.title ?? heist.key;
      const jobStatus = heist.state === 'merged' ? 'merged' : heist.state === 'failed' ? 'done'
        : heist.state === 'with-perkins' || heist.state === 'ready-to-merge' || heist.state === 'merging' ? 'in-review' : 'working';
      jobs.set(heist.jobId, {
        id: heist.jobId, repo, title, status: jobStatus, updatedAt: entry.record.updatedAt,
        prUrl: heist.prUrl, prState: heist.prUrl === null ? null : heist.state === 'merged' ? 'merged' : 'open',
        baseBranch: 'main', note: heist.words, rounds: [], lane: null, lastAgentActivity: null,
      });
    }
  }
  return [...jobs.values()];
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
 * now; every plan hears it; one no build can be in is refused with 409 and
 * why), `/__plan-build-refuse?code=` (the next
 * approval is refused so), `/__plan-build-handover?key=&handover=` (how a
 * heist stands against what was handed over), `/__plan-build-drop?key=&title=&started=1`
 * (a heist a newer version dropped), `/__plan-build-limit?kind=&heists=a,b`
 * (what is too large) and `/__plan-build-merged-by?who=owner|gc` (who
 * merges the pull requests). */
export function planControl(path: string, query: URLSearchParams = new URLSearchParams()): boolean {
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
    checkState(key, state as HeistState);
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
  if (path === '/__plan-build-merged-by') {
    const who = query.get('who');
    if (who !== 'owner' && who !== 'gc') return false;
    buildMergedBy = who;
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
  buildMergedBy = 'owner';
  hold?.release();
  hold = null;
  pause = null;
  for (const release of [...pauseReleases]) release();
}

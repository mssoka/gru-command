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
 * nothing. Challenge answers as GC's (as many readers as the stakes card
 * says, one Challenge at a time, Stop, sorting a finding into the tray or
 * away): its readers start reading after a moment and end with the same
 * findings on Pantry Pal every run (`MOCK_FINDINGS`), those whose words the
 * version no longer has on their part as a whole.
 *
 * Test controls (token-authed, on the mock's own server): POST
 * /__plan-turn-hold parks the next turn after its last words until POST
 * /__plan-turn-release (a release that arrives before the turn reaches its
 * last words is kept: the turn goes straight on); POST /__plan-turn-fail
 * makes the next turn fail the way a real one does (a notice, the message
 * left owed) before she writes anything. POST /__plan-challenge-hold keeps
 * Challenge's readers reading until POST /__plan-challenge-release; POST
 * /__plan-challenge-limit has the next Challenge's readers stop at a usage limit,
 * and POST /__plan-challenge-nothing has them find nothing. As GC's, the
 * readers end one after the other, and Stop answers before they have ended.
 * While held, POST /__plan-challenge-step ends the next reader only. POST
 * /__plan-challenge-fail has the next Challenge's last reader fail, POST
 * /__plan-challenge-many has its readers find four things each, on every
 * kind of part, POST /__plan-challenge-restart ends every reader still at
 * work as a restart of GC does, POST /__plan-challenge-three gives the
 * next new plan a stakes card answered for everyone (three readers), and
 * POST /__plan-challenge-wait?for=place (or reviews, or turn) has the next
 * Challenge's readers wait for that first, as GC's say when they have to.
 * /__reset clears it all through `resetPlans`. GRU_MOCK_PLAN_DELTA_MS sets
 * the wait between her words, GRU_MOCK_CHALLENGE_MS how long the first
 * reader reads, GRU_MOCK_CHALLENGE_GAP_MS how long each next one reads on,
 * and GRU_MOCK_CHALLENGE_STOP_MS how long readers take to end after Stop.
 * ───────────────────────────────────────────────────────────────────────────
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { BlueprintDocumentError, parseBlueprintDocument, type BlueprintDocument } from '../../src/plans/blueprint-doc.js';
import type {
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
import { notePartName, notePartText, PLAN_NOTE_PARTS, PLAN_NOTES_OPEN_MAX, PLAN_NOTES_TRAY_MAX, quoteStarts, type PlanNote, type PlanNotePart } from '../../src/plans/notes.js';
import { challengeReaders, HELPER_WAITS, PLAN_STAKES_KEY, type ChallengeReader, type FindingDraft, type HelperWait, type PlanHelperRun } from '../../src/plans/challenge.js';
import { hasVisibleCharacters } from '../src/lib/visible-text.js';
import { PANTRY_BUILD, pantryPalDocument } from './plan-examples.js';
import { checkDrawing, drawingSvg, DrawingError, type Drawing, type DrawingTheme } from '../../src/plans/drawing.js';
import {
  PICTURE_FILE_MAX_BYTES, PICTURE_KEY_RESERVED_MESSAGE, PLAN_PICTURE_BYTES_MAX, PLAN_PICTURES_MAX,
  pictureKeyProblem, pinFigure, type PictureMediaType, type PlanPicture,
} from '../../src/plans/pictures.js';
import { EXTREME_DRAWINGS, hostileDrawing, MOCK_CLIP_BASE64, MOCK_DRAWINGS, MOCK_STILL_BASE64 } from './plan-pictures.js';

const PREFIX = '/api/plans';
const DELTA_MS = Number(process.env.GRU_MOCK_PLAN_DELTA_MS ?? 40);
const CHALLENGE_MS = Number(process.env.GRU_MOCK_CHALLENGE_MS ?? 900);
/** Between one reader's end and the next one's, as GC's end one after the other. */
const CHALLENGE_GAP_MS = Number(process.env.GRU_MOCK_CHALLENGE_GAP_MS ?? 700);
/** From Stop's answer to its readers' end: GC closes their sessions first. */
const CHALLENGE_STOP_MS = Number(process.env.GRU_MOCK_CHALLENGE_STOP_MS ?? 600);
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
  /** Challenge runs, oldest first. */
  helpers: PlanHelperRun[];
  /** Helper runs an event GC cannot read left out: only an example sets it. */
  unreadableHelpers?: number;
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
  /** Margo's pictures, every version: a drawing's tree as GC keeps it, raw
   * text served as it is (the lock test's), or a file's bytes. */
  pictures: { readonly picture: PlanPicture; readonly drawing: Drawing | null; readonly raw: string | null; readonly bytes: Buffer | null }[];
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
/** While set, Challenge's readers keep reading until it is released. */
let challengeHold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
/** How the next Challenge's readers end: with their findings, at a usage
 * limit, or with nothing found. */
let nextEnd: 'found' | 'limit' | 'nothing' | 'fail' = 'found';
/** The next Challenge's readers find four things each, on every kind of part. */
let manyNext = false;
/** What the next Challenge's readers wait for before they read, if anything. */
let waitsNext: HelperWait | null = null;
/** The next new plan gets a stakes card answered for everyone. */
let stakesNext = false;
/** Steps asked for while no held reader waited, and the one that waits. */
let stepsOwed = 0;
let stepWaiter: (() => void) | null = null;
/** In-process tests only: the next turn waits here, at its read or at its
 * write, until released. */
let pause: { readonly at: 'read' | 'write'; readonly reached: () => void; readonly promise: Promise<void> } | null = null;
/** Every pause not yet released: a reset lets its turn go. */
const pauseReleases = new Set<() => void>();
/** Bumped by a reset: a turn from before it never writes again. */
let generation = 0;
const openStreams = new Set<() => void>();

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, detail: string, readonly problems?: readonly unknown[]) {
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

/** The picture route's raw body, up to 14 MiB (like PLAN_PICTURE_BODY_MAX_BYTES). */
function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      seen += chunk.length;
      if (seen > 14 * 1024 * 1024) {
        refused = true;
        chunks.length = 0;
        reject(new Refusal(413, 'picture_too_large', 'the request is over 14680064 bytes: a picture or clip is at most 10000000 bytes'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!refused) resolve(Buffer.concat(chunks)); });
    req.on('error', () => { if (!refused) reject(new Refusal(400, 'picture_invalid', 'the body could not be read')); });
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
    document = parseBlueprintDocument(sent, {
      previous: currentDocument(entry), cards: entry.questions,
      pinPictures: (listed) => pinFigure(listed, entry.pictures.map((stored) => stored.picture)),
    });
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
  if (stakesNext) {
    stakesNext = false;
    entry.questions.push({
      ...base, key: PLAN_STAKES_KEY, seq: entry.questions.length + 1, askedAt: askedAt(2),
      status: 'answered', answer: { kind: 'option', optionId: 'launch' }, answeredBy: 'owner', answeredAt: askedAt(3),
      card: {
        kind: 'options', question: 'Who is it for, in the end?', context: 'It sets how hard the plan is pushed on the details.', tag: null,
        options: [
          { id: 'hobby', label: 'Just us', consequence: 'A short plan.' },
          { id: 'internal', label: 'Our team', consequence: 'Enough to maintain.' },
          { id: 'launch', label: 'Everyone', consequence: 'Full requirements.' },
        ],
        recommendedOption: 'hobby', recommendation: 'Just us: it is a household app.', keep: null,
      },
    });
  }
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
      build: current.build ?? PANTRY_BUILD,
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

/** What each reader finds in Pantry Pal's Blueprint, the same every run:
 * what a good reader could find in it, never what the plan already answers
 * (the newest change wins a clash, and a few typed letters add what has no
 * barcode). */
const MOCK_FINDINGS: Readonly<Record<ChallengeReader, readonly FindingDraft[]>> = {
  skeptic: [
    { weight: 'sink', says: 'When two changes clash the newest wins, but newest by when it was made or when it arrives? A phone with no signal all afternoon can catch up and tick off the oat milk your partner added again since.', on: { part: 'requirement', key: 'R4', quote: 'catches up later', occurrence: 1 } },
    { weight: 'look', says: 'Nobody counts what they did not buy, so a month with no doubles is hard to tell.', on: { part: 'section', key: 'done', quote: 'Nobody buys a double for a month.', occurrence: 1 } },
    { weight: 'look', says: 'It names a small server but not who looks after it or keeps a copy of the list: lose the server and the household loses its list.', on: { part: 'section', key: 'how', quote: null, occurrence: null } },
  ],
  newcomer: [
    { weight: 'look', says: 'Nothing says how a new version of the app reaches both phones, or what happens to a list an older version saved.', on: { part: 'section', key: 'how', quote: 'A web app you add to the home screen', occurrence: 1 } },
  ],
  audience: [
    { weight: 'look', says: "Adding ten things after a look in the cupboard buzzes your partner's phone ten times.", on: { part: 'assumption', key: 'quiet-buzz', quote: 'buzzes quietly when you add something', occurrence: 1 } },
  ],
};

/** What each reader finds when asked for many: four each, on every kind of
 * part, one of them as long as a finding may be. Parts the version does not
 * have (the build plan before it is written) are left out. */
const MANY_FINDINGS: Readonly<Record<ChallengeReader, readonly FindingDraft[]>> = {
  skeptic: [
    { weight: 'sink', says: 'A minute is long in a shop: both of you can buy the same thing inside it.', on: { part: 'requirement', key: 'R2', quote: 'within a minute', occurrence: 1 } },
    { weight: 'look', says: 'Trying every few seconds with no signal drains the battery over a long shop.', on: { part: 'assumption', key: 'retry-often', quote: 'every few seconds', occurrence: 1 } },
    { weight: 'look', says: 'Recipes are out of scope, yet an idea for later is recipes: say which it is.', on: { part: 'idea', key: 'recipes', quote: null, occurrence: null } },
    { weight: 'sink', says: 'When the signal comes back after a long time in a shop with no signal, the phone sends every tick it kept, and the other phone may have changed the same things meanwhile: one of you added oat milk again at home while the other ticked it off in the shop. The plan says the newest change wins, but the newest by whose clock? Two phones keep their own time, and a phone that was offline for an hour may hold a tick older than the add, so the add wins and the oat milk stays on the list though it was bought.', on: { part: 'assumption', key: 'newest-wins', quote: 'the newest one wins', occurrence: 1 } },
  ],
  newcomer: [
    { weight: 'look', says: 'The order of the heists never says what can ship on its own if time runs out.', on: { part: 'build', key: 'build', quote: null, occurrence: null } },
    { weight: 'look', says: 'Out of scope names prices, but nothing says whether a price on a scanned packet is shown or hidden.', on: { part: 'section', key: 'scope', quote: 'prices, recipes and meal plans', occurrence: 1 } },
    { weight: 'look', says: 'Who keeps the small server going, and who pays for it after the first year?', on: { part: 'section', key: 'how', quote: 'a small server', occurrence: 1 } },
    { weight: 'look', says: 'A household of two is assumed, but a flatshare of four is the same kitchen.', on: { part: 'assumption', key: 'household', quote: null, occurrence: null } },
  ],
  audience: [
    { weight: 'sink', says: 'If my partner has an old phone, does it still open the list?', on: { part: 'requirement', key: 'R1', quote: null, occurrence: null } },
    { weight: 'look', says: 'I would want to see who added what, so I can ask them.', on: { part: 'section', key: 'what', quote: 'so nobody buys a double', occurrence: 1 } },
    { weight: 'sink', says: 'Most fresh food has no barcode: scanning helps only with packets.', on: { part: 'heist', key: 'barcode-scanning', quote: null, occurrence: null } },
    { weight: 'look', says: 'A reminder that buzzes at night would annoy me.', on: { part: 'idea', key: 'expiry-reminders', quote: 'goes off', occurrence: 1 } },
  ],
};

/** A reader of a run moves on: from waiting to reading, or to its end. */
function setReader(entry: MockPlan, runId: string, reader: ChallengeReader, from: readonly string[], next: Omit<PlanHelperRun['readers'][number], 'reader'>, found: readonly FindingDraft[] = []): void {
  entry.helpers = entry.helpers.map((run) => {
    const was = run.readers.find((candidate) => candidate.reader === reader);
    if (run.id !== runId || was === undefined || !from.includes(was.state)) return run;
    const readers = run.readers.map((candidate) => (candidate.reader === reader ? { reader, ...next } : candidate));
    let given = entry.helpers.reduce((total, candidate) => total + candidate.findings.length, 0);
    const findings = found.map((finding) => ({ id: `F${(given += 1)}`, reader, ...finding, sorted: null }));
    return { ...run, readers, findings: [...run.findings, ...findings], running: readers.some((candidate) => candidate.endedAt === null) };
  });
}

/** A reader's findings on the version it read: words that version no
 * longer has there go on their part as a whole. */
function foundIn(entry: MockPlan, reader: ChallengeReader, many: boolean): readonly FindingDraft[] {
  const doc = currentDocument(entry);
  return (many ? MANY_FINDINGS : MOCK_FINDINGS)[reader].flatMap((finding) => {
    const shown = doc === null ? undefined : notePartText(doc, finding.on.part, finding.on.key);
    if (shown === undefined || shown === null) return [];
    const quote = finding.on.quote;
    return [quote === null || quoteStarts(shown, quote).length > 0 ? finding : { ...finding, on: { ...finding.on, quote: null, occurrence: null } }];
  });
}

/** One reader's time to read: `ms`, or, while the readers are held,
 * until a step ends this one or the hold is released. */
async function readerTurn(ms: number): Promise<void> {
  const held = challengeHold;
  if (held === null) {
    await wait(ms);
    return;
  }
  if (stepsOwed > 0) {
    stepsOwed -= 1;
    return;
  }
  await new Promise<void>((resolve) => {
    stepWaiter = resolve;
    void held.promise.then(resolve);
  });
  stepWaiter = null;
}

function stillReading(entry: MockPlan, runId: string): boolean {
  return entry.helpers.some((run) => run.id === runId && run.running);
}

/** The readers of a run read, then end one after the other, as GC's do:
 * with their findings, at a usage limit, or the last one failing. */
async function readRun(entry: MockPlan, runId: string, readers: readonly ChallengeReader[], end: typeof nextEnd, many: boolean, waits: HelperWait | null): Promise<void> {
  const mine = generation;
  if (waits !== null) {
    await wait(DELTA_MS);
    if (mine !== generation) return;
    for (const reader of readers) setReader(entry, runId, reader, ['waiting'], { state: 'waiting', waits, detail: null, endedAt: null });
    emit(entry, { type: 'plan' });
    // Held: they wait until the hold is released.
    await readerTurn(DELTA_MS * 6);
    if (mine !== generation) return;
  }
  await wait(DELTA_MS * 3);
  if (mine !== generation) return;
  for (const reader of readers) setReader(entry, runId, reader, ['waiting'], { state: 'reading', waits: null, detail: null, endedAt: null });
  emit(entry, { type: 'plan' });
  for (const [index, reader] of readers.entries()) {
    await readerTurn(index === 0 ? CHALLENGE_MS : CHALLENGE_GAP_MS);
    if (mine !== generation || !stillReading(entry, runId)) return;
    const from = ['waiting', 'reading'];
    if (end === 'limit') setReader(entry, runId, reader, from, { state: 'limit', waits: null, detail: 'the limit resets in about two hours', endedAt: now() });
    // GC records a failed session's own first words; the page says what to do.
    else if (end === 'fail' && index === readers.length - 1) setReader(entry, runId, reader, from, { state: 'failed', waits: null, detail: 'Error: socket hang up', endedAt: now() });
    else setReader(entry, runId, reader, from, { state: 'done', waits: null, detail: null, endedAt: now() }, end === 'nothing' ? [] : foundIn(entry, reader, many));
    touch(entry);
    emit(entry, { type: 'plan' });
  }
}

/** GC's Stop: it answers at once, and each reader ends once its session
 * has closed. */
async function stopRun(entry: MockPlan, runId: string): Promise<void> {
  const mine = generation;
  await wait(CHALLENGE_STOP_MS);
  const run = entry.helpers.find((candidate) => candidate.id === runId);
  for (const reader of run?.readers ?? []) {
    if (mine !== generation) return;
    setReader(entry, runId, reader.reader, ['waiting', 'reading'], { state: 'stopped', waits: null, detail: null, endedAt: now() });
    touch(entry);
    emit(entry, { type: 'plan' });
    await wait(DELTA_MS * 2);
  }
}

/** GC's room for one more note (src/ledger/api.ts, `roomForANote`): the
 * plan's open notes first, then the tray, in GC's words. */
function roomForANote(entry: MockPlan): void {
  const open = entry.notes.filter((note) => note.status === 'draft' || note.status === 'sent').length;
  if (open >= PLAN_NOTES_OPEN_MAX) {
    throw new Refusal(409, 'notes_full', `plan "${entry.record.id}" has ${open} open notes, as many as a plan holds at once: there is room again once Margo closes some`);
  }
  const tray = entry.notes.filter((note) => note.status === 'draft').length;
  if (tray >= PLAN_NOTES_TRAY_MAX) throw new Refusal(409, 'notes_full', `${tray} notes wait in the tray, as many as it holds: send them to Margo first`);
}



/** Challenge's routes, as GC's: start, stop, and sort a finding. */
function challenge(entry: MockPlan, res: ServerResponse, part: string, key: string | undefined, action: string | undefined, body: Record<string, unknown>): void {
  planning(entry);
  if (part === 'challenge' && key === undefined) {
    const latest = entry.blueprint;
    if (latest === null || latest.format !== 2) throw new Refusal(400, 'plan_invalid', 'this plan has no Blueprint yet: Challenge reads one');
    const busy = entry.helpers.find((run) => run.running);
    if (busy !== undefined) throw new Refusal(409, 'helper_busy', `Challenge ${busy.id} is still reading version ${busy.revision}: stop it, or wait for its findings`);
    const stakes = entry.questions.find((question) => question.key === PLAN_STAKES_KEY);
    const readers = challengeReaders(stakes?.status === 'answered' && stakes.answer?.kind === 'option' ? stakes.answer.optionId : null);
    const run: PlanHelperRun = {
      id: `H${entry.helpers.length + 1}`, kind: 'challenge', revision: latest.revision, startedAt: now(),
      readers: readers.map((reader) => ({ reader, state: 'waiting', waits: null, detail: null, endedAt: null })), findings: [], running: true,
    };
    entry.helpers = [...entry.helpers, run];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 202, { run });
    void readRun(entry, run.id, readers, nextEnd, manyNext, waitsNext);
    nextEnd = 'found';
    manyNext = false;
    waitsNext = null;
    return;
  }
  if (part === 'helpers' && key !== undefined && action === 'stop') {
    const run = entry.helpers.find((candidate) => candidate.id === key);
    if (run === undefined) throw new Refusal(404, 'helper_not_found', `this plan has no helper run "${key}"`);
    if (!run.running) throw new Refusal(409, 'helper_ended', `Challenge ${run.id} has ended: what its readers found is kept`);
    json(res, 200, { run });
    void stopRun(entry, run.id);
    return;
  }
  if (part === 'findings' && key !== undefined && action === 'sort') {
    const how = body['how'];
    if (how !== 'note' && how !== 'dropped') throw new Refusal(400, 'plan_invalid', 'how must be "note" or "dropped"');
    const run = entry.helpers.find((candidate) => candidate.findings.some((finding) => finding.id === key));
    const finding = run?.findings.find((candidate) => candidate.id === key);
    if (run === undefined || finding === undefined) throw new Refusal(404, 'finding_not_found', `this plan has no finding "${key}"`);
    if (finding.sorted !== null) throw new Refusal(409, 'finding_sorted', `finding ${finding.id} is sorted already`);
    let note: PlanNote | null = null;
    if (how === 'note') {
      const latest = entry.blueprint;
      const where = notePartName(finding.on.part, finding.on.key);
      const shown = latest?.format === 2 ? notePartText(latest.document, finding.on.part, finding.on.key) : undefined;
      if (latest === null || shown === undefined || shown === null) {
        throw new Refusal(409, 'finding_part_gone', `version ${latest?.revision ?? 0} of the Blueprint no longer has ${where}: say it in the conversation, or call it not a problem`);
      }
      roomForANote(entry);
      const times = finding.on.quote === null ? 0 : quoteStarts(shown, finding.on.quote).length;
      entry.notesAdded += 1;
      note = {
        id: `N${entry.notesAdded}`, from: 'challenge', finding: { run: run.id, id: finding.id, reader: finding.reader }, text: finding.says,
        on: times === 0
          ? { part: finding.on.part, key: finding.on.key, quote: null, occurrence: null, revision: latest.revision }
          : { ...finding.on, occurrence: Math.min(finding.on.occurrence ?? 1, times), revision: latest.revision },
        status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
      };
      entry.notes = [...entry.notes, note];
    }
    const sorted = { how, note: note?.id ?? null, at: now() } as const;
    entry.helpers = entry.helpers.map((candidate) => (candidate === run
      ? { ...candidate, findings: candidate.findings.map((one) => (one.id === finding.id ? { ...one, sorted } : one)) }
      : candidate));
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { run: entry.helpers.find((candidate) => candidate.id === run.id), note });
    return;
  }
  throw new Refusal(404, 'not_found', `no Challenge route "${part}"`);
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
    roomForANote(entry);
    entry.notesAdded += 1;
    const note: PlanNote = {
      id: `N${entry.notesAdded}`, from: 'owner', finding: null, text: noteText,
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
    if (action === 'change' && note.finding !== null) {
      throw new Refusal(409, 'note_from_challenge', `note ${key} is what a Challenge reader found, in their words: take it back, or add a note of your own`);
    }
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

function nextPictureVersion(entry: MockPlan, key: string): number {
  return entry.pictures.filter((stored) => stored.picture.key === key).reduce((latest, stored) => Math.max(latest, stored.picture.version), 0) + 1;
}

/** The picture limits before a file is stored (versions and bytes). */
function checkPictureRoom(entry: MockPlan, bytes: number): void {
  if (entry.pictures.length >= PLAN_PICTURES_MAX) {
    throw new Refusal(409, 'pictures_full', `this plan holds ${entry.pictures.length} pictures, every version counted, as many as a plan holds: show the ones you have`);
  }
  const total = entry.pictures.reduce((sum, stored) => sum + stored.picture.bytes, 0);
  if (total + bytes > PLAN_PICTURE_BYTES_MAX) {
    throw new Refusal(409, 'pictures_full', `this plan's pictures hold ${total} bytes, and this one would take them past ${PLAN_PICTURE_BYTES_MAX}: show the ones you have, or a smaller file`);
  }
}

/** The six picture-from-file types by their magic number (dev tooling: a
 * small local sniff rather than the service's media store). */
function sniffPictureType(bytes: Buffer): Exclude<PictureMediaType, 'image/svg+xml'> | null {
  const ascii = (from: number, to: number): string => bytes.subarray(from, to).toString('latin1');
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ascii(4, Math.min(64, bytes.length)).includes('webm')) return 'video/webm';
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') return 'video/mp4';
  return null;
}

function pictureWords(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Refusal(400, 'plan_invalid', `${what} must be a non-blank string`);
  if (value.includes('\n') || value.includes('\r')) throw new Refusal(400, 'plan_invalid', `${what} must be a single line`);
  if (value.trim().length > max) throw new Refusal(400, 'plan_invalid', `${what} must be at most ${max} characters`);
  return value.trim();
}

/** Store one posted picture (SVG or JSON file) as the real route does. */
function addPicture(entry: MockPlan, res: ServerResponse, key: string, raw: Buffer, contentType: string): void {
  planning(entry);
  const keyProblem = pictureKeyProblem(key);
  if (keyProblem !== null) throw new Refusal(400, 'picture_invalid', keyProblem);
  if (contentType === 'image/svg+xml') {
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new Refusal(400, 'picture_invalid', 'the drawing is not UTF-8 text');
    }
    let checked: ReturnType<typeof checkDrawing>;
    try {
      checked = checkDrawing(source);
    } catch (error) {
      if (error instanceof DrawingError) throw new Refusal(400, 'picture_invalid', error.message, error.problems);
      throw error;
    }
    const bytes = Buffer.byteLength(JSON.stringify(checked.drawing));
    checkPictureRoom(entry, bytes);
    const [, , width, height] = checked.drawing.viewBox;
    const picture: PlanPicture = {
      key, version: nextPictureVersion(entry, key), kind: 'drawing', mediaType: 'image/svg+xml',
      title: checked.drawing.title, description: checked.drawing.description, reads: checked.reads,
      width, height, bytes, addedAt: now(),
    };
    entry.pictures.push({ picture, drawing: checked.drawing, raw: null, bytes: null });
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { picture, hints: checked.hints });
    return;
  }
  if (contentType === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf-8')) as unknown;
    } catch {
      throw new Refusal(400, 'picture_invalid', 'the body is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Refusal(400, 'plan_invalid', 'the body must be an object');
    const record = parsed as Record<string, unknown>;
    const unknown = Object.keys(record).find((field) => !['title', 'description', 'content_base64'].includes(field));
    if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `the body has an unknown field "${unknown}" (allowed: title, description, content_base64)`);
    if (typeof record['content_base64'] !== 'string' || record['content_base64'].trim() === '') throw new Refusal(400, 'plan_invalid', 'content_base64 must be the file, base64');
    const title = pictureWords(record['title'], 'title', 120);
    const description = pictureWords(record['description'], 'description', 1_000);
    const base64 = record['content_base64'].replace(/\s+/gu, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64) || base64.length % 4 !== 0) throw new Refusal(400, 'picture_invalid', 'content_base64 is not base64');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > PICTURE_FILE_MAX_BYTES) {
      throw new Refusal(413, 'picture_too_large', `the file is ${bytes.length} bytes; a picture or clip is at most ${PICTURE_FILE_MAX_BYTES}: shorten the clip or lower its resolution`);
    }
    if (bytes.subarray(0, 512).toString('utf-8').trimStart().startsWith('<')) {
      throw new Refusal(415, 'picture_unsupported', 'that is text, not a picture: send a drawing as the SVG itself, with Content-Type: image/svg+xml');
    }
    const mediaType = sniffPictureType(bytes);
    if (mediaType === null) {
      throw new Refusal(415, 'picture_unsupported', 'unsupported picture: send PNG, JPEG, GIF or WebP stills, or WebM/MP4 clips');
    }
    checkPictureRoom(entry, bytes.length);
    const picture: PlanPicture = {
      key, version: nextPictureVersion(entry, key), kind: mediaType.startsWith('video/') ? 'clip' : 'picture',
      mediaType, title, description, reads: [], width: null, height: null, bytes: bytes.length, addedAt: now(),
    };
    entry.pictures.push({ picture, drawing: null, raw: null, bytes });
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { picture, hints: [] });
    return;
  }
  throw new Refusal(415, 'picture_unsupported', 'send a drawing as the SVG itself with Content-Type: image/svg+xml, or a picture or clip as JSON {title, description, content_base64} with Content-Type: application/json');
}

async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET';
  const segments = url.pathname.slice(PREFIX.length).split('/').filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
  const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const picturePost = method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] !== 'show';
  const showPost = method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] === 'show';
  let rawPicture: Buffer | null = null;
  let body: Record<string, unknown> = {};
  if (method === 'POST') {
    if (picturePost || (showPost && contentType === 'image/svg+xml')) rawPicture = await readRawBody(req);
    else body = await readBody(req);
  } else req.resume();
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
    plans.set(id, { record, blueprint: null, revisions: [], marks: [], notes: [], notesAdded: 0, helpers: [], questions: [], messages: [], partial: '', turnRead: null, knew: {}, streams: new Set(), pictures: [] });
    json(res, 201, { plan: record });
    return;
  }
  const entry = plan(segments[0] ?? '');
  const [, part, key, action] = segments;
  if (method === 'GET' && part === undefined) {
    json(res, 200, { plan: entry.record, blueprint: entry.blueprint, questions: viewQuestions(entry), marks: entry.marks, notes: entry.notes, unreadableNotes: entry.unreadableNotes ?? 0,
      helpers: entry.helpers, unreadableHelpers: entry.unreadableHelpers ?? 0, pictures: entry.pictures.map((stored) => stored.picture) });
    return;
  }
  if (method === 'GET' && part === 'pictures' && key !== undefined && action !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/u.test(action)) throw new Refusal(400, 'plan_invalid', "a picture's version is a whole number from 1");
    const themeText = url.searchParams.get('theme');
    if (themeText !== null && themeText !== 'light' && themeText !== 'dark') throw new Refusal(400, 'plan_invalid', 'theme is light or dark');
    const version = Number(action);
    const stored = entry.pictures.find((each) => each.picture.key === key && each.picture.version === version);
    if (stored === undefined) throw new Refusal(404, 'picture_not_found', `plan "${entry.record.id}" has no picture "${key}" at version ${version}`);
    const theme: DrawingTheme = themeText === 'dark' ? 'dark' : 'light';
    let responseType: string;
    let responseBody: string | Buffer;
    if (stored.raw !== null) {
      responseType = 'image/svg+xml; charset=utf-8';
      responseBody = stored.raw;
    } else if (stored.drawing !== null) {
      responseType = 'image/svg+xml; charset=utf-8';
      responseBody = drawingSvg(stored.drawing, theme);
    } else if (stored.bytes !== null) {
      responseType = stored.picture.mediaType;
      responseBody = stored.bytes;
    } else {
      throw new Refusal(404, 'picture_not_found', `plan "${entry.record.id}" has no picture "${key}" at version ${version}`);
    }
    res.writeHead(200, {
      'content-type': responseType,
      'content-length': String(Buffer.byteLength(responseBody)),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      // The lock test's drawing is served without GC's sandbox: the page's
      // own lock is what is tested.
      ...(stored.raw === null ? { 'content-security-policy': "default-src 'none'; sandbox" } : {}),
      'cross-origin-resource-policy': 'same-origin',
    });
    res.end(responseBody);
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
  if (part === 'pictures' && key !== undefined && action === undefined) {
    if (key === 'show') {
      planning(entry);
      if (rawPicture !== null || Object.hasOwn(body, 'content_base64') || Object.hasOwn(body, 'title') || Object.hasOwn(body, 'description')) {
        throw new Refusal(400, 'picture_invalid', PICTURE_KEY_RESERVED_MESSAGE);
      }
      const unknown = Object.keys(body).find((field) => field !== 'pictures');
      if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `the body has an unknown field "${unknown}" (allowed: pictures)`);
      const pinned = pinFigure(body['pictures'], entry.pictures.map((stored) => stored.picture));
      if ('no' in pinned) throw new Refusal(400, 'picture_invalid', `pictures ${pinned.no}`);
      json(res, 200, { pictures: pinned.ok });
      return;
    }
    addPicture(entry, res, key, rawPicture ?? Buffer.alloc(0), contentType);
    return;
  }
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
  if (part === 'challenge' || part === 'helpers' || part === 'findings') {
    challenge(entry, res, part, key, action, body);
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
    if (error instanceof Refusal) json(res, error.status, { error: error.code, detail: error.message, ...(error.problems === undefined ? {} : { problems: error.problems }) });
    else json(res, 500, { error: 'plan_failed', detail: String(error) });
  });
  return true;
}

/** The test controls: hold, release and fail the planner's next turn;
 * hold and release Challenge's readers, or stop the next ones at a limit. */
export function planControl(path: string, query: URLSearchParams = new URLSearchParams()): boolean {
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
  if (path === '/__plan-pictures' || path === '/__plan-pictures-hostile') {
    showPictures(path === '/__plan-pictures-hostile');
    return true;
  }
  if (path === '/__plan-pictures-media') {
    seedMediaPictures();
    return true;
  }
  if (path === '/__plan-pictures-extreme') {
    seedExtremePictures();
    return true;
  }
  if (path === '/__plan-pictures-tile-shapes') {
    seedTileShapePictures();
    return true;
  }
  if (path === '/__plan-challenge-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    challengeHold = { promise, release };
    return true;
  }
  if (path === '/__plan-challenge-release') {
    challengeHold?.release();
    challengeHold = null;
    return true;
  }
  if (path === '/__plan-challenge-limit') {
    nextEnd = 'limit';
    return true;
  }
  if (path === '/__plan-challenge-nothing') {
    nextEnd = 'nothing';
    return true;
  }
  if (path === '/__plan-challenge-fail') {
    nextEnd = 'fail';
    return true;
  }
  if (path === '/__plan-challenge-many') {
    manyNext = true;
    return true;
  }
  if (path === '/__plan-challenge-three') {
    stakesNext = true;
    return true;
  }
  if (path === '/__plan-challenge-wait') {
    const waits = query.get('for');
    if (!(HELPER_WAITS as readonly (string | null)[]).includes(waits)) throw new Error('/__plan-challenge-wait needs ?for=place, reviews or turn');
    waitsNext = waits as HelperWait;
    return true;
  }
  if (path === '/__plan-challenge-step') {
    if (stepWaiter === null) stepsOwed += 1;
    else stepWaiter();
    return true;
  }
  if (path === '/__plan-challenge-restart') {
    // As GC's start after a restart: every reader still at work ends, saying why.
    for (const entry of plans.values()) {
      for (const run of entry.helpers.filter((candidate) => candidate.running)) {
        for (const reader of run.readers) {
          const detail = reader.state === 'reading' ? 'GC restarted while they were reading' : 'GC restarted before they could start';
          setReader(entry, run.id, reader.reader, ['waiting', 'reading'], { state: 'stopped', waits: null, detail, endedAt: now() });
        }
      }
      touch(entry);
      emit(entry, { type: 'plan' });
    }
    return true;
  }
  return false;
}

function withPictures(entry: MockPlan, message: PlanMessageJson, pictures: readonly string[]): void {
  entry.messages[entry.messages.indexOf(message)] = { ...message, pictures };
}

/** Margo shows pictures on the newest plan: a card whose options each
 * have one, Pantry Pal's three screens under "What this is" and under a
 * reply of hers. With `hostile`, a reply shows the drawing GC would refuse,
 * served as it is. */
function showPictures(hostile: boolean): void {
  const entry = [...plans.values()].at(-1);
  if (entry === undefined) throw new Error('the mock has no plan to show pictures in: start one first');
  const at = now();
  const add = (key: string, source: string | null, raw: string | null): string => {
    const version = entry.pictures.filter((stored) => stored.picture.key === key).length + 1;
    if (raw !== null) {
      entry.pictures.push({
        picture: { key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: 'A drawing that tries everything', description: 'For the page\'s own lock.', reads: [], width: 390, height: 200, bytes: raw.length, addedAt: at },
        drawing: null,
        raw,
        bytes: null,
      });
      return `${key}@${version}`;
    }
    const checked = checkDrawing(source!);
    const [, , width, height] = checked.drawing.viewBox;
    entry.pictures.push({
      picture: { key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: checked.drawing.title, description: checked.drawing.description, reads: checked.reads, width, height, bytes: JSON.stringify(checked.drawing).length, addedAt: at },
      drawing: checked.drawing,
      raw: null,
      bytes: null,
    });
    return `${key}@${version}`;
  };
  if (hostile) {
    const ref = add('hostile', null, hostileDrawing(`http://localhost:${process.env.GRU_MOCK_PORT ?? 8788}`));
    withPictures(entry, record(entry, 'planner', 'This one tries to run and to load things: it is shown as a picture, so nothing in it does.', null), [ref]);
  } else {
    for (const [key, source] of Object.entries(MOCK_DRAWINGS)) add(key, source, null);
    const pictures = entry.pictures.map((stored) => stored.picture);
    const pin = (listed: readonly string[]): readonly string[] => {
      const pinned = pinFigure(listed, pictures);
      if ('no' in pinned) throw new Error(`the mock's pictures do not pin: ${pinned.no}`);
      return pinned.ok;
    };
    const screens = pin(['pantry-home', 'pantry-empty', 'pantry-scan']);
    const document = currentDocument(entry);
    if (document !== null) writeBlueprint(entry, { ...JSON.parse(JSON.stringify(document)), pictures: { what: screens } });
    entry.questions.push({
      key: 'list-layout', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
      askedAt: now(),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Both of you open it in the shop, often with one hand.', tag: 'your taste',
        options: [
          { id: 'list', label: 'A list', consequence: 'Quickest to read down in the shop.', pictures: pin(['layout-list']) },
          { id: 'tiles', label: 'Tiles', consequence: 'Bigger to tap, fewer on a screen.', pictures: pin(['layout-grid']) },
        ],
        recommendedOption: 'list', recommendation: 'A list: in the shop you read more than you tap.', keep: null,
      },
    });
    withPictures(entry, record(entry, 'planner', 'Here are the three screens you will see most, in the order you meet them.', null), screens);
  }
  touch(entry);
  emit(entry, { type: 'plan' });
}

function newestPlan(): MockPlan {
  const entry = [...plans.values()].at(-1);
  if (entry === undefined) throw new Error('the mock has no plan to show pictures in: start one first');
  return entry;
}

function addDrawingPicture(entry: MockPlan, key: string, source: string): string {
  const checked = checkDrawing(source);
  const [, , width, height] = checked.drawing.viewBox;
  const version = nextPictureVersion(entry, key);
  const picture: PlanPicture = {
    key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: checked.drawing.title, description: checked.drawing.description,
    reads: checked.reads, width, height, bytes: Buffer.byteLength(JSON.stringify(checked.drawing)), addedAt: now(),
  };
  entry.pictures.push({ picture, drawing: checked.drawing, raw: null, bytes: null });
  return `${key}@${version}`;
}

function addFilePicture(entry: MockPlan, key: string, kind: 'picture' | 'clip', mediaType: PictureMediaType, bytes: Buffer, title: string, description: string): string {
  const version = nextPictureVersion(entry, key);
  const picture: PlanPicture = { key, version, kind, mediaType, title, description, reads: [], width: null, height: null, bytes: bytes.length, addedAt: now() };
  entry.pictures.push({ picture, drawing: null, raw: null, bytes });
  return `${key}@${version}`;
}

/** Seed a still and a clip on the newest plan: a reply with each, and a
 * card whose options show them. */
function seedMediaPictures(): void {
  const entry = newestPlan();
  addFilePicture(entry, 'shelf', 'picture', 'image/png', Buffer.from(MOCK_STILL_BASE64, 'base64'), 'The pantry shelf', 'A photo of the pantry shelf.');
  addFilePicture(entry, 'walk', 'clip', 'video/webm', Buffer.from(MOCK_CLIP_BASE64, 'base64'), 'A walk to the shop', 'A short clip of the walk to the shop.');
  const pictures = entry.pictures.map((stored) => stored.picture);
  const pin = (listed: readonly string[]): readonly string[] => {
    const pinned = pinFigure(listed, pictures);
    if ('no' in pinned) throw new Error(`the mock's pictures do not pin: ${pinned.no}`);
    return pinned.ok;
  };
  withPictures(entry, record(entry, 'planner', 'Here is the shelf photo.', null), pin(['shelf']));
  withPictures(entry, record(entry, 'planner', 'Here is the walk clip.', null), pin(['walk']));
  record(entry, 'planner', 'Both are in the plan now.', null);
  entry.questions.push({
    key: 'media-choice', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Photo or clip?', context: 'Two ways to see the shelf and the walk.', tag: 'your taste',
      options: [
        { id: 'still', label: 'The photo', consequence: 'One clear picture.', pictures: pin(['shelf']) },
        { id: 'clip', label: 'The clip', consequence: 'A few seconds of walking.', pictures: pin(['walk']) },
      ], recommendedOption: 'still', recommendation: 'The photo is quickest to see.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** Seed two extreme drawings (a very wide board and a very tall list) on a
 * card whose options show them. */
function seedExtremePictures(): void {
  const entry = newestPlan();
  const wide = addDrawingPicture(entry, 'wide-board', EXTREME_DRAWINGS['wide-board']!);
  const tall = addDrawingPicture(entry, 'tall-list', EXTREME_DRAWINGS['tall-list']!);
  entry.questions.push({
    key: 'extreme-choice', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Which shape?', context: 'A very wide board or a very tall list.', tag: 'your taste',
      options: [
        { id: 'wide', label: 'The wide board', consequence: 'Everything in one row.', pictures: [wide] },
        { id: 'tall', label: 'The tall list', consequence: 'Everything down one screen.', pictures: [tall] },
      ], recommendedOption: 'wide', recommendation: 'The board fits one glance.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** Seed a normal screen, a phone screen and a 4:3 still on one card. */
function seedTileShapePictures(): void {
  const entry = newestPlan();
  const normal = addDrawingPicture(entry, 'tile-normal', MOCK_DRAWINGS['layout-list']!);
  const phone = addDrawingPicture(entry, 'tile-phone', MOCK_DRAWINGS['pantry-scan']!);
  const still = addFilePicture(entry, 'tile-still', 'picture', 'image/png', Buffer.from(MOCK_STILL_BASE64, 'base64'), 'The pantry shelf', 'A photo of the pantry shelf.');
  entry.questions.push({
    key: 'tile-shapes', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Which picture shape?', context: 'A normal screen, a phone screen or a photo.', tag: 'your taste',
      options: [
        { id: 'normal', label: 'The normal screen', consequence: 'A 390 by 600 screen.', pictures: [normal] },
        { id: 'phone', label: 'The phone screen', consequence: 'A 390 by 844 screen.', pictures: [phone] },
        { id: 'still', label: 'The photo', consequence: 'A 4:3 photo.', pictures: [still] },
      ], recommendedOption: 'normal', recommendation: 'The normal screen is easiest to read.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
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
  challengeHold?.release();
  challengeHold = null;
  nextEnd = 'found';
  manyNext = false;
  waitsNext = null;
  stakesNext = false;
  stepsOwed = 0;
  stepWaiter = null;
  hold?.release();
  hold = null;
  pause = null;
  for (const release of [...pauseReleases]) release();
}

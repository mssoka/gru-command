import type { IncomingMessage, ServerResponse } from 'node:http';
import { hashToken, tokenConfigured, tokenMatches } from '../auth.js';
import type { GruCommandConfig } from '../config.js';
import { isGameRepo } from '../game-dev.js';
import { IntakeError } from '../intake/types.js';
import type { LedgerApi } from '../ledger/api.js';
import { PlanError } from '../ledger/plans.js';
import type { LogLevel } from '../logger.js';
import { isJobTokenShaped, type JobTokenAuthority } from '../job-token.js';
import { BuildHandoffError, type BuildHandoff } from './build-handoff.js';
import type { BuildLimit } from './build-status-types.js';
import type { BuildStatusReader } from './build-status-reader.js';
import { PlanConflictError, type PlanConflictOutcome, type PlanConflictReporter } from './plan-conflict.js';
import { PlanBoardError } from './board.js';
import type { PlanHelpers } from './helpers.js';
import type { PlanFilms } from './film-runner.js';
import { readOwnerMediaFile, readPictureBody, removeOwnerMediaFile, serveOwnerMedia, servePicture, storePicture, storePictureFromJob, writeOwnerMediaFile } from './picture-store.js';
import { PICTURE_KEY_RESERVED_MESSAGE } from './pictures.js';
import type { Planner, PlanStreamEvent } from './planner.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Plan room HTTP surface (#693, docs/PLAN-ROOM.md): the token-authed routes
 * the Plan room page and the planner both drive. The planner has no typed
 * tools on every runtime, so she writes the Blueprint and asks her questions
 * here, the way Gru reaches GC.
 *
 *   GET  /api/plans                              every plan, newest change first
 *   POST /api/plans                              start a plan {name, repo?}
 *   GET  /api/plans/:id                          plan + current Blueprint + questions
 *   GET  /api/plans/:id?for=planner              the same, read by the planner: during her turn it is her turn's read
 *   POST /api/plans/:id/archive                  close a plan for good
 *   POST /api/plans/:id/blueprint                write the Blueprint {document}
 *   POST /api/plans/:id/blueprint/agree          the owner agrees the version they read on the Plan page {surface, revision, sha256}: GC writes the next version agreed (#808)
 *   GET  /api/plans/:id/blueprint/revisions      every revision, without content
 *   GET  /api/plans/:id/blueprint/:n             one revision, in its format
 *   POST /api/plans/:id/assumptions/:key/keep    the owner keeps an assumption {revision}
 *   POST /api/plans/:id/ideas/:key/star          the owner stars a parked idea, or not {starred}
 *   POST /api/plans/:id/questions                put cards in the deck {questions: [...]}
 *   POST /api/plans/:id/questions/:key/answer    the owner answers {answer, note?, cardRevision}
 *   POST /api/plans/:id/questions/:key/park      the owner puts a card to the back
 *   POST /api/plans/:id/questions/:key/withdraw  the planner takes a card back
 *   POST /api/plans/:id/questions/:key/settle    the planner records what the owner said
 *   GET  /api/plans/:id/messages?after=<id>      the conversation, and the turn's state
 *   POST /api/plans/:id/messages                 the owner says something {text, questionKey?, about?}
 *   POST /api/plans/:id/messages/retry           run a turn for messages a failed turn left owed
 *   POST /api/plans/:id/notes                    the owner adds a note to the tray {text, on}
 *   POST /api/plans/:id/notes/send               the owner sends the tray to the planner {text?}
 *   POST /api/plans/:id/notes/:note/change       the owner rewrites a note in the tray {text}
 *   POST /api/plans/:id/notes/:note/withdraw     the owner takes a note back out of the tray
 *   POST /api/plans/:id/notes/:note/reopen       the owner reopens a note the planner closed
 *   POST /api/plans/:id/notes/:note/resolve      the planner closes a sent note {how, key?, reply}
 *   POST /api/plans/:id/challenge                the owner asks readers to challenge the latest version
 *   POST /api/plans/:id/research                 the owner asks Research a question about a card, an assumption or words {question, about}
 *   POST /api/plans/:id/research/:run/film       the owner confirms an address and films it with GC's camera {url, kind}
 *   POST /api/plans/:id/films/:film/stop         the owner stops a film run still going
 *   POST /api/plans/:id/helpers/:run/stop        the owner stops a Challenge's or Research's run still reading
 *   POST /api/plans/:id/findings/:finding/sort   the owner sorts a finding {how: note | dropped}
 *   POST /api/plans/:id/research/:run/sort       the owner sorts a Research result {how: note | dropped}
 *   POST /api/plans/:id/pictures/:key            the planner draws (image/svg+xml) or posts a picture or clip (JSON)
 *   POST /api/plans/:id/pictures/show            the planner names pictures to show under her reply {pictures}
 *   GET  /api/plans/:id/pictures/:key/:version   one version, GC's SVG for a drawing (?theme=light|dark)
 *   GET  /api/plans/:id/stream                   live events while a page is open (text/event-stream)
 *   GET  /api/plans/:id/build                    the build plan: version, sha256, holds, limits, each heist's hand-over, dropped heists, the copy's path, approvals, and each heist's status
 *   GET  /api/plans/:id/build/repository?name=&host=&owner=   only reads: whether GC can create a plan's repository under that name, and where (owner: the account or one of its organisations)
 *   POST /api/plans/:id/build/approve            the owner approves heists of the build on the Plan page {surface, revision, sha256, selected, blueprintFile, repository?: {name, host, owner?}}
 *   GET  /api/plans/:id/boards/:key/history      one board's published snapshots and decisions, newest 20 (#745)
 *   POST /api/jobs/:id/plan-conflict             a heist's plan can't be built as written {part, says, instead, proof, proposal?} (#693 phase 6)
 *   POST /api/jobs/:id/plan-pictures/:key        a heist's board picture or clip, in the plan's Pictures store (#745)
 *   POST /api/jobs/:id/plan-board                a heist's decision board {key, question, context, options, recommendation, releases?} (#745)
 *
 * The approval is meant for the owner alone (src/plans/build-handoff.ts):
 * a job token is refused before any route here sees it (src/job-token.ts),
 * a body without `surface: "plan-room"` is refused, and so is any approval
 * while a planner turn runs, since Margo holds this token. GC can't tell
 * the Plan page from another holder of the instance token; the roles
 * forbid the others to call it, and each approval is shown on the FEED.
 * Agreeing the Blueprint on the page (#808) has the same guards, starts
 * no planner turn, and is shown on the FEED the same way.
 */

export type PlanServerLedger = Pick<
  LedgerApi,
  | 'createPlan'
  | 'listPlans'
  | 'getPlanView'
  | 'plannerReadsPlan'
  | 'archivePlan'
  | 'recordPlanBlueprint'
  | 'listPlanBlueprints'
  | 'getPlanBlueprint'
  | 'keepPlanAssumption'
  | 'starPlanIdea'
  | 'askPlanQuestions'
  | 'answerPlanQuestion'
  | 'parkPlanQuestion'
  | 'withdrawPlanQuestion'
  | 'listPlanMessages'
  | 'pendingPlanMessages'
  | 'plannerOwedAnswers'
  | 'reportPlanConflict'
  | 'addPlanNote'
  | 'changePlanNote'
  | 'withdrawPlanNote'
  | 'resolvePlanNote'
  | 'reopenPlanNote'
  | 'sortPlanFinding'
  | 'sortPlanResearch'
  | 'addPlanPicture'
  | 'addPlanPictureFromJob'
  | 'publishPlanBoard'
  | 'listPlanBoardHistory'
  | 'getPlanPicture'
  | 'getPlanMessageMedia'
  | 'showPlanPictures'
>;

export interface PlanServerOptions {
  readonly config: Pick<GruCommandConfig, 'auth' | 'dataDir'> & Partial<Pick<GruCommandConfig, 'managedRepos' | 'gameDev' | 'profiles'>>;
  /** Whether a name is a managed repository now (src/repos/registry.ts):
   * asked per request, so one GC created for a plan counts at once. Falls
   * back to the boot list when a caller has no live registry. */
  readonly isManagedRepo?: (name: string) => boolean;
  /** Whether a repository is a game repository: `[game_dev] repos`, or one
   * GC created for a plan the owner marked a game (gameRepoLookup). Falls
   * back to the config list alone. */
  readonly isGameRepo?: (repo: string) => boolean;
  readonly ledger: PlanServerLedger;
  /** The planner's conversation turns and their live events. */
  readonly planner: Pick<Planner, 'say' | 'sendNotes' | 'retry' | 'turnOf' | 'subscribe' | 'busy'>;
  /** The readers of a Challenge and Research (src/plans/helpers.ts). */
  readonly helpers: Pick<PlanHelpers, 'searchAvailable' | 'challenge' | 'research' | 'stop' | 'archived'>;
  /** GC's camera filming a Research answer's page (#722, src/plans/film-runner.ts). */
  readonly films: Pick<PlanFilms, 'start' | 'stop' | 'archived'>;
  readonly log?: Log;
  /** How often an open stream is sent a keep-alive comment. */
  readonly streamPingMs?: number;
  /** The build hand-off (#693 phase 3); its routes answer 503 without it. */
  readonly build?: Pick<BuildHandoff, 'view' | 'agree' | 'approve' | 'limits' | 'repository'>;
  /** How each plan's build stands (src/plans/build-status-reader.ts): the
   * plan list's `build`, the build view's `status`, and the stream's nudge
   * when a heist changes state. Without it both read null. */
  readonly status?: Pick<BuildStatusReader, 'status' | 'summaries' | 'watch'>;
  /** The job tokens of this boot (#678): a heist's minion reports a
   * conflict with its plan with its own (`POST /api/jobs/:id/plan-conflict`). */
  readonly jobTokens?: Pick<JobTokenAuthority, 'jobOf'>;
}

export interface PlanServer {
  requestHook(req: IncomingMessage, res: ServerResponse, path: string): boolean;
  /** End every open stream (service shutdown). */
  dispose(): void;
}

/** 1 MiB. A full Blueprint fits even with every character escaped: 100 000
 * characters of text (PLAN_BLUEPRINT_MAX_CHARS) at the six bytes of a
 * `\uXXXX` escape each are 600 000 bytes, and a document's own field names
 * and punctuation at its largest (40 steps, 200 requirements, 100
 * assumptions and ideas) stay well under the rest. */
export const PLAN_MAX_BODY_BYTES = 1024 * 1024;
/** A message with a picture or clip carries it as base64: 10 MB of bytes
 * plus the JSON words, with headroom. Only `POST /messages` takes this. */
export const PLAN_MESSAGE_BODY_MAX_BYTES = 14 * 1024 * 1024;

/** How often an open stream is sent a comment line, so nothing between the
 * page and GC closes it for being idle. */
export const PLAN_STREAM_PING_MS = 25_000;

const PREFIX = '/api/plans';
/** A heist's report about its plan: under the job it is about, like the
 * other routes a heist calls for its own job. */
const CONFLICT_ROUTE = /^\/api\/jobs\/([^/]+)\/plan-conflict$/u;
/** A heist's own decision board routes (#745), under its job like the
 * conflict report. */
const JOB_BOARD_ROUTE = /^\/api\/jobs\/([^/]+)\/plan-board$/u;
const JOB_PICTURE_ROUTE = /^\/api\/jobs\/([^/]+)\/plan-pictures\/([^/]+)$/u;

/** What the reporter is told to do next, in the words its role expects. */
export function planConflictWords(outcome: PlanConflictOutcome): string {
  const rest = 'Leave that part as it is, build the rest of this heist, and end your turn saying what you left and why; the owner\'s answer comes to this heist.';
  const last = outcome.reportsLeft === 0
    ? ' That was this heist\'s last report for this approval: if more of the plan can\'t be built, stop its work and end your turn saying so; the owner talks the plan over with Margo.'
    : '';
  if (outcome.state === 'decided') {
    const decision = outcome.decision;
    if (decision !== null) {
      return `The owner decided this conflict already: ${decision.says}.${decision.note === null ? '' : ` Their note, for this work only: ${decision.note}`} Build from that decision.`;
    }
    return 'The owner decided this conflict already: build from their decision.';
  }
  if (outcome.state === 'answered' && outcome.planAnswer !== null) {
    return `Margo found that the plan answers this: "${outcome.planAnswer.quote}" (${outcome.planAnswer.part}). ${outcome.planAnswer.words}`;
  }
  if (outcome.state === 'waiting') {
    return `Reported. It waits for a place among the conflicts the owner is shown at once, in the order reported. ${rest}${last}`;
  }
  return `Reported: the owner sees it on the Plan page. ${rest}${last}`;
}

export function createPlanServer(options: PlanServerOptions): PlanServer {
  const log = options.log ?? (() => {});
  const tokenHash = hashToken(options.config.auth.token);
  const configured = tokenConfigured(options.config.auth.token);
  const ledger = options.ledger;
  const planner = options.planner;
  const streamPingMs = options.streamPingMs ?? PLAN_STREAM_PING_MS;
  const streams = new Set<() => void>();
  let closing = false;
  const isManagedRepo = options.isManagedRepo ?? ((name: string): boolean => (options.config.managedRepos ?? []).includes(name));
  // A game plan: the owner's switch on a plan begun with no repository, or
  // a repository that is a game repository (config, or one GC created for
  // a game plan).
  const gameRepo = options.isGameRepo ?? ((repo: string): boolean => isGameRepo(options.config, repo));
  const gameOf = (plan: { readonly repo: string | null; readonly game?: true }): boolean =>
    plan.game === true || (plan.repo !== null && gameRepo(plan.repo));

  function json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(text);
  }

  function authed(req: IncomingMessage, res: ServerResponse): boolean {
    if (!configured) {
      json(res, 503, { error: 'not_configured', detail: 'no pairing token configured' });
      return false;
    }
    const header = req.headers.authorization;
    const match = typeof header === 'string' ? /^Bearer (.+)$/.exec(header.trim()) : null;
    const token = match === null ? null : match[1] ?? null;
    if (token === null || !tokenMatches(token, tokenHash)) {
      json(res, 401, { error: 'unauthorized' });
      return false;
    }
    return true;
  }

  function readBody(req: IncomingMessage, maxBytes = PLAN_MAX_BODY_BYTES): Promise<Record<string, unknown>> {
    return new Promise((resolveBody, rejectBody) => {
      let seen = 0;
      const chunks: Buffer[] = [];
      let rejected = false;
      req.on('data', (chunk: Buffer) => {
        if (rejected) return;
        seen += chunk.length;
        if (seen > maxBytes) {
          rejected = true;
          chunks.length = 0;
          // Keep draining: destroying the request races the response write,
          // and the caller would see a reset instead of the 413.
          rejectBody(new BodyError(413, `request body exceeds ${maxBytes} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (rejected) return;
        if (chunks.length === 0) {
          resolveBody({});
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            rejectBody(new BodyError(400, 'request body must be a JSON object'));
            return;
          }
          resolveBody(parsed as Record<string, unknown>);
        } catch {
          rejectBody(new BodyError(400, 'request body is not valid JSON'));
        }
      });
      req.on('error', (error: Error) => {
        if (!rejected) rejectBody(new BodyError(400, String(error)));
      });
    });
  }

  /** A plan's live events for one open page: the turn's state first, then
   * every event as it happens, until the page goes away. The page reads the
   * plan and the conversation again after `plan`, so nothing is replayed. */
  function stream(res: ServerResponse, planId: string): void {
    const view = ledger.getPlanView(planId);
    if (closing) {
      json(res, 503, { error: 'shutting_down', detail: 'the service is stopping; open the stream again once it is back' });
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const send = (event: PlanStreamEvent): void => {
      res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    };
    send({ type: 'turn', ...planner.turnOf(planId) });
    const unsubscribe = planner.subscribe(planId, send);
    // A heist of the plan changed state: the page reads the plan again,
    // its build included.
    const unwatch = options.status?.watch(view.plan, () => send({ type: 'plan' })) ?? (() => {});
    const ping = setInterval(() => { res.write(': keep-alive\n\n'); }, streamPingMs);
    const end = (): void => {
      if (!streams.delete(end)) return;
      clearInterval(ping);
      unsubscribe();
      unwatch();
      res.end();
    };
    streams.add(end);
    // The response's close, not the request's: a request with no body is
    // "closed" as soon as it has been read.
    res.on('close', end);
  }

  /**
   * The planner's own routes take a write only while that plan's turn is
   * running. Both sides hold the same token, so this is what keeps her to
   * the plan she was asked about: a call with another plan's id, or one made
   * after her turn ended, is refused.
   */
  function duringItsTurn(planId: string): void {
    // An unknown plan is not found, and an archived one is refused as
    // archived by the write itself: neither has a turn to speak of.
    if (ledger.getPlanView(planId).plan.status === 'archived') return;
    if (planner.turnOf(planId).state === 'thinking') return;
    throw new PlanError('not_your_turn',
      'this route is the planner\'s, and it takes a write only during the turn of the plan it names; no turn of this plan is running');
  }

  /** The newest version's build limits for a planner write's reply
   * (`buildLimits`), or nothing: none without a hand-off, and none when
   * working them out fails, which is logged. */
  function buildLimitsOf(planId: string): { readonly buildLimits?: readonly BuildLimit[] } {
    if (options.build === undefined) return {};
    try {
      return { buildLimits: options.build.limits(planId) };
    } catch (error) {
      log('error', 'plan build limits could not be worked out', { plan_id: planId, error: String(error) });
      return {};
    }
  }

  /** Filming is the owner's press, and Margo holds the page's token too:
   * film start/stop take no write while her planner turn runs, on this plan
   * or any other (the same guard as a build approval). */
  function filmOwnerGuard(planId: string): void {
    const refuse = (name: string): never => {
      throw new PlanError('planner_working', `Margo is working on ${name} right now. Start or stop filming once she has finished, so the page you film is the one you confirmed.`);
    };
    const busy = planner.busy();
    if (busy !== null) {
      let name = 'a plan';
      try { name = ledger.getPlanView(busy).plan.name; } catch { /* the busy plan's name is a courtesy */ }
      refuse(name);
    }
    if (planner.turnOf(planId).state === 'thinking') {
      let name = 'this plan';
      try { name = ledger.getPlanView(planId).plan.name; } catch { /* the plan's name is a courtesy */ }
      refuse(name);
    }
  }

  function hostedBuild(): Pick<BuildHandoff, 'view' | 'agree' | 'approve' | 'repository'> {
    if (options.build === undefined) throw new BuildHandoffError('build_refused', 'this service does not hand plans to the minions', {}, 503);
    return options.build;
  }

  /** Who calls a heist's own route: the heist's minion, with its job token
   * (and only for its own job), or Gru, with the instance token, for a heist
   * whose report or board came another way (its last words, a chat). */
  function jobCaller(req: IncomingMessage, res: ServerResponse, jobId: string, scopeDetail: string): PlanConflictReporter | null {
    const header = req.headers.authorization;
    const bearer = typeof header === 'string' ? /^Bearer (.+)$/u.exec(header.trim())?.[1] ?? null : null;
    if (bearer === null || !isJobTokenShaped(bearer) || (configured && tokenMatches(bearer, tokenHash))) return authed(req, res) ? 'gru' : null;
    const owner = options.jobTokens?.jobOf(bearer) ?? null;
    if (owner === null) {
      log('warn', 'job token refused', { code: 'job_token_invalid', job: jobId });
      json(res, 401, {
        error: 'job_token_invalid',
        detail: 'This job token is not current: GC mints new job tokens when the service restarts, and the next turn of your lane carries the current one in GRU_JOB_TOKEN.',
      });
      return null;
    }
    if (owner !== jobId) {
      log('warn', 'job token refused', { code: 'job_token_scope_refused', job: owner, path: jobId });
      json(res, 403, { error: 'job_token_scope_refused', job_id: owner, detail: scopeDetail, retry_authorized: false });
      return null;
    }
    return 'minion';
  }

  /** Who files a report: the heist's own minion, or Gru for it. */
  function reporter(req: IncomingMessage, res: ServerResponse, jobId: string): PlanConflictReporter | null {
    return jobCaller(req, res, jobId, 'A job token reports only its own heist\'s conflicts with its plan.');
  }

  async function reportConflict(req: IncomingMessage, res: ServerResponse, rawJob: string): Promise<void> {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed', detail: 'report a conflict with POST' });
      return;
    }
    let jobId: string;
    try { jobId = decodeURIComponent(rawJob); } catch { jobId = rawJob; }
    const by = reporter(req, res, jobId);
    if (by === null) return;
    const body = await readBody(req);
    const outcome = ledger.reportPlanConflict({ jobId, by, body });
    // Ids only: what a report says is the reporter's, not the log's.
    log('info', 'plan conflict reported', { job: jobId, by, plan: outcome.planId, key: outcome.key, state: outcome.state, again: outcome.again });
    json(res, outcome.again ? 200 : 201, { ...outcome, detail: planConflictWords(outcome) });
  }

  async function postPlanBoard(req: IncomingMessage, res: ServerResponse, rawJob: string): Promise<void> {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed', detail: 'publish a decision board with POST' });
      return;
    }
    let jobId: string;
    try { jobId = decodeURIComponent(rawJob); } catch { jobId = rawJob; }
    const by = jobCaller(req, res, jobId, 'A job token publishes only its own heist\'s board and pictures, to its own plan.');
    if (by === null) return;
    const body = await readBody(req);
    const outcome = ledger.publishPlanBoard({ jobId, by, body });
    log('info', 'plan board published', { job: jobId, by, plan: outcome.planId, key: outcome.key, again: outcome.again });
    json(res, outcome.again ? 200 : 201, { question: outcome.question, ...(outcome.again ? { again: true } : {}) });
  }

  async function postJobPicture(req: IncomingMessage, res: ServerResponse, rawJob: string, rawKey: string): Promise<void> {
    if (req.method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed', detail: 'post a picture with POST' });
      return;
    }
    let jobId: string;
    let key: string;
    try { jobId = decodeURIComponent(rawJob); key = decodeURIComponent(rawKey); } catch { json(res, 400, { error: 'plan_board_invalid', detail: 'the job or picture key is not a valid path segment' }); return; }
    const by = jobCaller(req, res, jobId, 'A job token publishes only its own heist\'s board and pictures, to its own plan.');
    if (by === null) return;
    const raw = await readPictureBody(req);
    const stored = storePictureFromJob(options.config.dataDir, ledger, { jobId }, key, req.headers['content-type'], raw);
    log('info', 'plan picture added', { job: jobId, by, key: stored.picture.key, version: stored.picture.version, kind: stored.picture.kind, bytes: stored.picture.bytes });
    json(res, stored.again ? 200 : 201, stored.again ? { picture: stored.picture, hints: stored.hints, again: true } : { picture: stored.picture, hints: stored.hints });
  }

  async function handle(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const report = CONFLICT_ROUTE.exec(path);
    if (report !== null) {
      await reportConflict(req, res, report[1]!);
      return;
    }
    const board = JOB_BOARD_ROUTE.exec(path);
    if (board !== null) {
      await postPlanBoard(req, res, board[1]!);
      return;
    }
    const jobPicture = JOB_PICTURE_ROUTE.exec(path);
    if (jobPicture !== null) {
      await postJobPicture(req, res, jobPicture[1]!, jobPicture[2]!);
      return;
    }
    const segments = path.slice(PREFIX.length).split('/').filter((segment) => segment !== '');
    const method = req.method ?? 'GET';
    if (!authed(req, res)) return;
    if (method !== 'GET' && method !== 'POST') {
      json(res, 405, { error: 'method_not_allowed' });
      return;
    }
    // The body listener is attached before anything else runs: the service
    // has already resumed the request, so a later listener would miss it.
    // A picture's body is the drawing or the file, larger than a JSON one.
    if (method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] !== 'show') {
      const raw = await readPictureBody(req);
      const planId = segments[0] ?? '';
      duringItsTurn(planId);
      const stored = storePicture(options.config.dataDir, ledger, planId, segments[2] ?? '', req.headers['content-type'], raw);
      log('info', 'plan picture added', { plan_id: planId, key: stored.picture.key, version: stored.picture.version, kind: stored.picture.kind, bytes: stored.picture.bytes });
      json(res, 201, stored);
      return;
    }
    // `/pictures/show` is the show route: a drawing sent to that key is
    // refused by name rather than read as a show request's bad JSON.
    if (method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] === 'show' &&
      (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() === 'image/svg+xml') {
      await readPictureBody(req);
      duringItsTurn(segments[0] ?? '');
      throw new PlanError('picture_invalid', PICTURE_KEY_RESERVED_MESSAGE);
    }
    const messagePost = method === 'POST' && segments.length === 2 && segments[1] === 'messages';
    const body = method === 'POST' ? await readBody(req, messagePost ? PLAN_MESSAGE_BODY_MAX_BYTES : PLAN_MAX_BODY_BYTES) : {};

    if (segments.length === 0) {
      if (method === 'GET') {
        const plans = ledger.listPlans();
        const builds = options.status?.summaries(plans);
        json(res, 200, { plans: plans.map((plan) => ({ ...plan, build: builds?.get(plan.id) ?? null, ...(gameOf(plan) ? { gameDev: true } : {}) })) });
        return;
      }
      const plan = ledger.createPlan(body, isManagedRepo);
      log('info', 'plan created', { plan_id: plan.id, repo: plan.repo, ...(plan.game === true ? { game: true } : {}) });
      json(res, 201, { plan: { ...plan, ...(gameOf(plan) ? { gameDev: true } : {}) } });
      return;
    }

    // Ids and keys go to the ledger as they are: an unknown one is not found.
    const planId = segments[0] ?? '';
    if (segments.length === 1 && method === 'GET') {
      // `?for=planner` is her read (the page never sends it): during her
      // turn, what it shows is what she draws from.
      const reader = new URL(req.url ?? '/', 'http://localhost').searchParams.get('for');
      if (reader !== null && reader !== 'planner') throw new PlanError('plan_invalid', '"for" names who reads the plan, and only "planner" is one: the planner\'s turn sends it');
      if (reader === null) {
        const view = ledger.getPlanView(planId);
        json(res, 200, {
          ...view,
          plan: { ...view.plan, ...(gameOf(view.plan) ? { gameDev: true } : {}) },
          researchSearch: options.helpers.searchAvailable,
          turn: planner.turnOf(planId),
        });
        return;
      }
      // The tray, Research and films are the owner's until they send a note
      // about them: her read leaves them out.
      const { helpers: _helpers, research: _research, films: _films, unreadableFilms: _unreadableFilms, ...view } = planner.turnOf(planId).state === 'thinking' ? ledger.plannerReadsPlan(planId) : ledger.getPlanView(planId);
      json(res, 200, {
        ...view,
        researchSearch: options.helpers.searchAvailable,
        notes: view.notes.filter((note) => note.status !== 'draft'),
        turn: planner.turnOf(planId),
      });
      return;
    }
    if (segments.length === 2 && segments[1] === 'messages' && method === 'GET') {
      const after = new URL(req.url ?? '/', 'http://localhost').searchParams.get('after');
      if (after !== null && !/^(?:0|[1-9][0-9]{0,15})$/.test(after)) throw new PlanError('plan_invalid', 'after must be a message id');
      json(res, 200, {
        messages: ledger.listPlanMessages(planId, after === null ? 0 : Number(after)),
        turn: planner.turnOf(planId),
        owed: ledger.pendingPlanMessages(planId).length,
        owedAnswers: ledger.plannerOwedAnswers(planId).length,
      });
      return;
    }
    if (segments.length === 2 && segments[1] === 'stream' && method === 'GET') {
      stream(res, planId);
      return;
    }
    if (segments.length === 4 && segments[1] === 'boards' && segments[3] === 'history' && method === 'GET') {
      json(res, 200, { entries: ledger.listPlanBoardHistory(planId, segments[2] ?? '') });
      return;
    }
    if (segments.length === 2 && segments[1] === 'build' && method === 'GET') {
      const build = hostedBuild().view(planId);
      json(res, 200, { build: { ...build, status: options.status?.status(ledger.getPlanView(planId).plan) ?? null } });
      return;
    }
    if (segments.length === 3 && segments[1] === 'build' && segments[2] === 'repository' && method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const name = query.get('name');
      if (name === null || name.length > 200) throw new PlanError('plan_invalid', 'name is the repository name to check');
      const owner = query.get('owner');
      if (owner !== null && (owner === '' || owner.length > 200)) throw new PlanError('plan_invalid', 'owner is where the repository goes: your account, or one of the organisations the check offers');
      json(res, 200, { check: await hostedBuild().repository(planId, name, query.get('host'), owner) });
      return;
    }
    if (segments.length === 3 && segments[1] === 'blueprint' && method === 'GET') {
      if (segments[2] === 'revisions') {
        json(res, 200, { revisions: ledger.listPlanBlueprints(planId) });
        return;
      }
      const revision = segments[2] ?? '';
      if (!/^[1-9][0-9]{0,8}$/.test(revision)) throw new PlanError('plan_invalid', 'a Blueprint revision is a whole number from 1');
      json(res, 200, { blueprint: ledger.getPlanBlueprint(planId, Number(revision)) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'messages' && segments[3] === 'media' && method === 'GET') {
      const messageText = segments[2] ?? '';
      if (!/^[1-9][0-9]{0,15}$/.test(messageText)) throw new PlanError('plan_invalid', 'a message id is a whole number from 1');
      const media = ledger.getPlanMessageMedia(planId, Number(messageText));
      if (media === null) throw new PlanError('media_gone', 'This file is gone from the plan.');
      const bytes = readOwnerMediaFile(options.config.dataDir, planId, media);
      serveOwnerMedia(res, media, bytes);
      return;
    }
    if (segments.length === 4 && segments[1] === 'pictures' && method === 'GET') {
      const theme = new URL(req.url ?? '/', 'http://localhost').searchParams.get('theme');
      servePicture(options.config.dataDir, ledger, res, planId, segments[2] ?? '', segments[3] ?? '', theme, (message, fields) => log('warn', message, fields));
      return;
    }
    if (method !== 'POST') {
      json(res, 404, { error: 'not_found', path });
      return;
    }
    if (segments.length === 3 && segments[1] === 'pictures' && segments[2] === 'show') {
      duringItsTurn(planId);
      if (Object.hasOwn(body, 'content_base64') || Object.hasOwn(body, 'title') || Object.hasOwn(body, 'description')) {
        throw new PlanError('picture_invalid', PICTURE_KEY_RESERVED_MESSAGE);
      }
      json(res, 200, { pictures: ledger.showPlanPictures(planId, body) });
      return;
    }
    if (segments.length === 2 && segments[1] === 'messages') {
      const message = planner.say(planId, body, (extension, bytes) => {
        const stored = writeOwnerMediaFile(options.config.dataDir, planId, extension, bytes);
        return { ...stored, remove: () => removeOwnerMediaFile(options.config.dataDir, planId, stored.file) };
      });
      json(res, 202, { message, turn: planner.turnOf(planId) });
      return;
    }
    if (segments.length === 3 && segments[1] === 'messages' && segments[2] === 'retry') {
      planner.retry(planId);
      json(res, 202, { turn: planner.turnOf(planId) });
      return;
    }
    if (segments.length === 3 && segments[1] === 'build' && segments[2] === 'approve') {
      const approved = await hostedBuild().approve(planId, body);
      log('info', 'plan build approved', { plan_id: planId, approval: approved.approval.approvalId, heists: approved.handedOver.length });
      json(res, 200, approved);
      return;
    }
    if (segments.length === 2 && segments[1] === 'notes') {
      json(res, 201, { note: ledger.addPlanNote(planId, body) });
      return;
    }
    if (segments.length === 3 && segments[1] === 'notes' && segments[2] === 'send') {
      json(res, 202, { ...planner.sendNotes(planId, body), turn: planner.turnOf(planId) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'notes') {
      const note = segments[2] ?? '';
      if (segments[3] === 'change') {
        json(res, 200, { note: ledger.changePlanNote(planId, note, body) });
        return;
      }
      if (segments[3] === 'withdraw') {
        // One she has not closed comes back too, but not while her turn runs.
        ledger.withdrawPlanNote(planId, note, body, undefined, planner.turnOf(planId).state === 'thinking' ? 'running' : 'not running');
        json(res, 200, { withdrawn: note });
        return;
      }
      if (segments[3] === 'reopen') {
        json(res, 200, { note: ledger.reopenPlanNote(planId, note, body) });
        return;
      }
      if (segments[3] === 'resolve') {
        duringItsTurn(planId);
        json(res, 200, { note: ledger.resolvePlanNote(planId, note, body) });
        return;
      }
    }
    if (segments.length === 2 && segments[1] === 'challenge') {
      noFields(body, 'Challenge');
      json(res, 202, { run: options.helpers.challenge(planId) });
      return;
    }
    if (segments.length === 2 && segments[1] === 'research') {
      json(res, 202, { run: options.helpers.research(planId, body) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'helpers' && segments[3] === 'stop') {
      noFields(body, 'Stop');
      json(res, 200, { run: options.helpers.stop(planId, segments[2] ?? '') });
      return;
    }
    if (segments.length === 4 && segments[1] === 'findings' && segments[3] === 'sort') {
      json(res, 200, ledger.sortPlanFinding(planId, segments[2] ?? '', body));
      return;
    }
    if (segments.length === 4 && segments[1] === 'research' && segments[3] === 'sort') {
      json(res, 200, ledger.sortPlanResearch(planId, segments[2] ?? '', body));
      return;
    }
    if (segments.length === 4 && segments[1] === 'research' && segments[3] === 'film') {
      filmOwnerGuard(planId);
      const film = options.films.start(planId, segments[2] ?? '', body);
      log('info', 'plan film started', { plan_id: planId, film: film.id, run: film.run, kind: film.kind });
      json(res, 202, { film });
      return;
    }
    if (segments.length === 4 && segments[1] === 'films' && segments[3] === 'stop') {
      noFields(body, 'Stop');
      filmOwnerGuard(planId);
      json(res, 200, { film: options.films.stop(planId, segments[2] ?? '') });
      return;
    }
    if (segments.length === 2 && segments[1] === 'archive') {
      const archived = ledger.archivePlan(planId);
      // A Challenge or Research still reading, or a film still going, ends as Stop ends it.
      options.helpers.archived(planId);
      options.films.archived(planId);
      json(res, 200, { plan: archived });
      return;
    }
    if (segments.length === 3 && segments[1] === 'blueprint' && segments[2] === 'agree') {
      // The owner's press, never the planner's: no turn starts from it.
      const agreed = hostedBuild().agree(planId, body);
      log('info', 'plan blueprint agreed', { plan_id: planId, revision: agreed.revision });
      json(res, 200, agreed);
      return;
    }
    if (segments.length === 2 && segments[1] === 'blueprint') {
      duringItsTurn(planId);
      const blueprint = ledger.recordPlanBlueprint(planId, body, undefined, { gameDev: gameOf(ledger.getPlanView(planId).plan) });
      // What GC can't hand to the minions as written, so she fixes it now.
      // The version is recorded already: a failure to work the limits out
      // is logged and the reply goes without them, as her turn does
      // (planner.ts `buildLimitsOf`), so she never sends it again.
      json(res, 200, { blueprint, ...buildLimitsOf(planId) });
      return;
    }
    if (segments.length === 2 && segments[1] === 'questions') {
      const unknown = Object.keys(body).find((key) => key !== 'questions');
      if (unknown !== undefined) throw new PlanError('plan_invalid', `the body has an unknown field "${unknown}" (allowed: questions)`);
      duringItsTurn(planId);
      json(res, 201, { questions: ledger.askPlanQuestions(planId, body['questions']) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'assumptions' && segments[3] === 'keep') {
      json(res, 200, { mark: ledger.keepPlanAssumption(planId, segments[2] ?? '', body) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'ideas' && segments[3] === 'star') {
      json(res, 200, { mark: ledger.starPlanIdea(planId, segments[2] ?? '', body) });
      return;
    }
    if (segments.length === 4 && segments[1] === 'questions') {
      const key = segments[2] ?? '';
      if (segments[3] === 'answer') {
        json(res, 200, { question: ledger.answerPlanQuestion(planId, key, body, 'owner') });
        return;
      }
      if (segments[3] === 'settle') {
        duringItsTurn(planId);
        json(res, 200, { question: ledger.answerPlanQuestion(planId, key, body, 'planner') });
        return;
      }
      if (segments[3] === 'park') {
        json(res, 200, { question: ledger.parkPlanQuestion(planId, key) });
        return;
      }
      if (segments[3] === 'withdraw') {
        duringItsTurn(planId);
        json(res, 200, { question: ledger.withdrawPlanQuestion(planId, key) });
        return;
      }
    }
    json(res, 404, { error: 'not_found', path });
  }

  return {
    requestHook(req, res, path): boolean {
      if (path !== PREFIX && !path.startsWith(`${PREFIX}/`) && !CONFLICT_ROUTE.test(path) && !JOB_BOARD_ROUTE.test(path) && !JOB_PICTURE_ROUTE.test(path)) return false;
      handle(req, res, path).catch((error: unknown) => {
        const message = String(error instanceof Error ? error.message : error);
        if (error instanceof PlanConflictError) {
          log('info', 'plan conflict refused', { method: req.method, path, status: error.status, error: error.code });
          if (!res.headersSent) json(res, error.status, { error: error.code, detail: message });
          return;
        }
        if (error instanceof PlanBoardError) {
          log('info', 'plan board refused', { method: req.method, path, status: error.status, error: error.code });
          if (!res.headersSent) json(res, error.status, { error: error.code, detail: message });
          return;
        }
        if (error instanceof BuildHandoffError) {
          log('info', 'plan api request refused', { method: req.method, path, status: error.status, error: error.code });
          if (!res.headersSent) json(res, error.status, { error: error.code, detail: message, ...error.details });
          return;
        }
        // Intake's refusal keeps its own status and code; its words name
        // plan text, so they go to the caller only. One of intake's own
        // failures (5xx) is GC's, below.
        if (error instanceof IntakeError && error.status < 500) {
          log('info', 'plan api request refused', { method: req.method, path, status: error.status, error: error.code });
          if (!res.headersSent) json(res, error.status, { error: error.code, detail: message });
          return;
        }
        if (error instanceof PlanError || error instanceof BodyError) {
          const code = error instanceof PlanError ? error.code : error.status === 413 ? 'body_too_large' : 'plan_invalid';
          // The refusal's words go to the caller only: one of them quotes the
          // owner's stored answer and note, which do not belong in the log.
          log('info', 'plan api request refused', { method: req.method, path, status: error.status, error: code });
          // A refused Blueprint document also names each problem by its path.
          const problems = error instanceof PlanError && error.problems.length > 0 ? { problems: error.problems } : {};
          if (!res.headersSent) json(res, error.status, { error: code, detail: message, ...problems });
          return;
        }
        log('error', 'plan api request failed', { method: req.method, path, status: 500, error: message });
        if (!res.headersSent) json(res, 500, { error: 'plan_failed', detail: 'the plan request failed inside GC; the service log has the cause' });
      });
      return true;
    },
    dispose(): void {
      closing = true;
      for (const end of [...streams]) end();
    },
  };
}

/** A route that takes no fields refuses any. */
function noFields(body: Record<string, unknown>, what: string): void {
  const unknown = Object.keys(body)[0];
  if (unknown !== undefined) throw new PlanError('plan_invalid', `${what} takes no fields, and the body has "${unknown}"`);
}

class BodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'BodyError';
  }
}

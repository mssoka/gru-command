import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BRIEFING_REVIEW_NOTIFICATION_KIND, BriefingReviewService, type BriefingReviewDispatchInput, type BriefingReviewServiceOptions } from '../src/briefing-review/service.js';
import {
  BRIEFING_REVIEW_ARMED,
  BRIEFING_REVIEW_LENS_CLOSED,
  BRIEFING_REVIEW_OBLIGATION_ACTION,
  BRIEFING_REVIEW_PUSHBACK,
  BRIEFING_REVIEW_REFUSED,
  BRIEFING_REVIEW_VERDICT,
  readArmed,
  readVerdict,
  type ArmedReview,
} from '../src/briefing-review/events.js';
import { jobTerminalSince } from '../src/ledger/states.js';
import {
  briefingMarkers,
  briefingReviewIdentity,
  briefingSha256Of,
  BriefingReviewError,
  lensJobId,
  reviewedBriefing,
  type BriefingReviewFinding,
  type BriefingReviewStage,
  type BriefingReviewTier,
} from '../src/briefing-review/types.js';
import { briefingReviewGate } from '../src/briefing-review/gate.js';
import { loadBundledWorkflowRuntime } from '../src/workflows/runtime.js';
import { reconcileReportClosures } from '../src/dispatch/durable-reconcile.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * Nefario, the pre-dispatch briefing review (GH-505): the service half —
 * commission identity and convergence, tier raises, evidence-bound results,
 * aggregation, push-back, the round cap and the staged dispatch gate. The
 * cockpit count derivations live in briefing-review-board.test.ts.
 */

/** A realistic draft briefing; findings must quote spans of it. */
const BRIEFING = [
  'Heist: add the refunds endpoint.',
  '- GET /api/refunds returns the caller\'s own refunds, newest first.',
  '- Acceptance: one test adds a refund then reads it back in the same order.',
  '- Do not touch the payments module sources.',
].join('\n');

const SPAN = 'GET /api/refunds returns the caller\'s own refunds';

const roots: string[] = [];
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Harness {
  readonly repo: FixtureRepo;
  readonly ledger: LedgerApi;
  readonly service: BriefingReviewService;
  readonly dispatch: ReturnType<typeof vi.fn>;
  readonly post: ReturnType<typeof vi.fn>;
  readonly notices: Map<string, Record<string, unknown>>;
  readonly log: ReturnType<typeof vi.fn>;
  readonly dispatchedJobIds: readonly string[];
  readonly briefing: string;
}

function harness(options: {
  readonly enabled?: boolean;
  readonly stage?: BriefingReviewStage;
  readonly failOnce?: string;
  readonly workflow?: BriefingReviewServiceOptions['workflow'];
} = {}): Harness {
  const repo = makeFixtureRepo('refunds-api');
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-briefing-review-'));
  roots.push(dir);
  cleanups.push(() => repo.cleanup());
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle);
  cleanups.push(() => db.close());
  const dispatchedJobIds: string[] = [];
  let armedFailure = options.failOnce;
  const dispatch = vi.fn(async (input: BriefingReviewDispatchInput) => {
    // One shot only: the retry must be able to crash-repair the missing row.
    if (armedFailure !== undefined && input.jobId.endsWith(`-${armedFailure}`)) {
      armedFailure = undefined;
      throw new Error(`spawn refused for ${input.jobId}`);
    }
    ledger.addJob({
      id: input.jobId,
      repo: 'refunds-api',
      title: input.title,
      briefing: input.briefing,
      deliverable: input.deliverable,
    });
    dispatchedJobIds.push(input.jobId);
    return { settled: Promise.resolve() };
  });
  const notices = new Map<string, Record<string, unknown>>();
  const post = vi.fn((input: Record<string, unknown> & { readonly id?: string }) => {
    const id = input['id'] ?? `generated-${String(notices.size)}`;
    if (!notices.has(id)) notices.set(id, input);
    return notices.get(id);
  });
  const log = vi.fn();
  const service = new BriefingReviewService({
    config: { enabled: options.enabled ?? true, stage: options.stage ?? 1 },
    ledger,
    notifications: { post: post as never },
    dispatch,
    apiBase: () => 'http://127.0.0.1:4100',
    headSha: () => repo.head(),
    log,
    ...(options.workflow === undefined ? {} : { workflow: options.workflow }),
  });
  return { repo, ledger, service, dispatch, post, notices, log, dispatchedJobIds, briefing: BRIEFING };
}

function commission(h: Harness, overrides: { title?: string; briefing?: string; tier?: BriefingReviewTier; justification?: string } = {}) {
  return {
    repoPath: h.repo.path,
    title: overrides.title ?? 'Refunds endpoint',
    briefing: overrides.briefing ?? h.briefing,
    tier: overrides.tier ?? 'low',
    justification: overrides.justification ?? 'Touches the refunds API and its tests.',
  };
}

function armedOf(h: Harness): { reviewId: string; briefingSha256: string; lenses: readonly string[] } {
  const events = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] });
  const newest = readArmed(events[events.length - 1]!);
  if (newest === null) throw new Error('no armed review');
  return newest;
}

/** What a lens submits: its own job id, the review's sha and evidence quoted
 * from the marked briefing. */
function resultFor(h: Harness, armed: { readonly reviewId: string; readonly briefingSha256: string }, input: {
  readonly lens: string;
  readonly findings?: readonly BriefingReviewFinding[];
  readonly verdict?: 'READY' | 'CHANGES-NEEDED';
}) {
  // The wire carries snake_case finding fields; the service reads them into
  // the internal camelCase shape.
  const findings = (input.findings ?? []).map((finding) => ({
    code: finding.code,
    severity: finding.severity,
    evidence: finding.evidence,
    why_it_blocks: finding.whyItBlocks,
  }));
  return {
    repoPath: h.repo.path,
    briefingSha256: armed.briefingSha256,
    jobId: lensJobId(armed.reviewId, input.lens as never),
    lens: input.lens,
    verdict: input.verdict ?? (findings.some((finding) => finding.severity === 'blocking') ? 'CHANGES-NEEDED' : 'READY'),
    findings,
  };
}

function result(h: Harness, input: {
  readonly lens: string;
  readonly findings?: readonly BriefingReviewFinding[];
  readonly verdict?: 'READY' | 'CHANGES-NEEDED';
}) {
  return resultFor(h, armedOf(h), input);
}

function armedByRound(h: Harness, round: number): { readonly reviewId: string; readonly briefingSha256: string } {
  const armed = h.ledger
    .listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })
    .map((event) => readArmed(event))
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .find((entry) => entry.round === round);
  if (armed === undefined) throw new Error(`no armed review for round ${String(round)}`);
  return armed;
}

/** A finding as the wire carries it (snake_case, exactly four fields). */
function wire(finding: BriefingReviewFinding): Record<string, unknown> {
  return { code: finding.code, severity: finding.severity, evidence: finding.evidence, why_it_blocks: finding.whyItBlocks };
}

const blocking = (evidence = SPAN): BriefingReviewFinding => ({
  code: 'undefined-endpoint',
  severity: 'blocking',
  evidence,
  whyItBlocks: 'the lane cannot tell what the route returns for an empty history',
});

const advisory: BriefingReviewFinding = {
  code: 'thin-acceptance',
  severity: 'advisory',
  evidence: 'one test adds a refund then reads it back',
  whyItBlocks: 'one case only; an ordering bug would not fail it',
};

/** Assertions normalise message whitespace first, so a wrapped line can
 * neither pass a negative check nor hide a phrase. */
const normalise = (value: string): string => value.replace(/\s+/gu, ' ');

/** The pre-cap route keeps its re-commission branch and never claims the cap. */
function expectOrdinaryPushbackGuidance(message: string): void {
  expect(message).toContain('re-commission at this tier');
  expect(message).toContain('push-back');
  expect(message).not.toContain('POST /api/dispatch/amendment');
  expect(message).not.toContain('round cap');
  expect(message).not.toMatch(/escalat/iu);
  expect(message).not.toMatch(/needs-owner/iu);
}

/** The cap route names the exact push-back / dispatch-with-correction
 * sequence (#640): the amendment route is only for an admitted entry. */
function expectCapGuidance(message: string): void {
  expect(message).toContain('round cap');
  expect(message).toContain('push-back');
  expect(message).toContain('POST /api/briefing-review/pushback');
  expect(message).toContain('dispatch that exact text');
  expect(message).toContain('without a briefing_review block, with one correction');
  expect(message).toContain("Direct dispatch: send it in the dispatch's correction field.");
  expect(message).toContain(
    'Pipeline entry, held or not: attach it FIRST (POST /api/pipeline/entries/<id>/correction), then push back, which can admit the entry.',
  );
  expect(message).toContain('Only if already admitted, use POST /api/dispatch/amendment');
  expect(message).not.toContain('immediately append');
  expect(message).toContain('journal j-1200');
  expect(message).not.toContain('re-commission at this tier');
  expect(message).not.toMatch(/POST \/api\/briefing-review(?!\/pushback)/u);
  expect(message).not.toMatch(/escalat/iu);
  expect(message).not.toMatch(/needs-owner/iu);
  // Order matters: push back, then dispatch the exact text with its
  // correction; the amendment route comes last, as the late case.
  expect(message.indexOf('push-back')).toBeLessThan(message.indexOf('dispatch that exact text'));
  expect(message.indexOf('dispatch that exact text')).toBeLessThan(message.indexOf('POST /api/dispatch/amendment'));
}

/** Capture a refusal (a passing call breaks the test rather than reading as
 * an absent message). */
function refusalOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

const refusalMessage = (error: unknown): string => normalise((error as Error).message);

/** The async form for service calls that reject instead of throwing. */
async function asyncRefusalOf(action: () => Promise<unknown>): Promise<unknown> {
  try {
    await action();
  } catch (error) {
    return error;
  }
  throw new Error('expected a refusal');
}

describe('Nefario briefing review — commission and identity', () => {
  it('arms one review and dispatches one read-only lens job per lens, carrying the verbatim briefing, its own helper section and the result contract', async () => {
    const h = harness();
    const outcome = await h.service.commission(commission(h));
    expect(outcome.status).toBe(202);
    expect(outcome.body).toMatchObject({
      round: 1,
      generation: 1,
      tier: 'low',
      lenses: ['stranger'],
      dispatched: true,
      upgraded: false,
      headSha: h.repo.head(),
    });
    const armed = armedOf(h);
    expect(outcome.body.reviewId).toBe(armed.reviewId);
    expect(outcome.body.jobs).toEqual([{ lens: 'stranger', jobId: lensJobId(armed.reviewId, 'stranger'), status: 'dispatched' }]);
    // Exactly one armed event, and it carries the documented provenance.
    const armedEvents = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] });
    expect(armedEvents).toHaveLength(1);
    expect(armedEvents[0]!.payload).toMatchObject({
      review_id: armed.reviewId,
      commission_key: briefingReviewIdentity({ ...commission(h) }).commissionKey,
      briefing_sha_256: armed.briefingSha256,
      repo_path: h.repo.path,
      title: 'Refunds endpoint',
      tier: 'low',
      justification: 'Touches the refunds API and its tests.',
      round: 1,
      generation: 1,
      lenses: ['stranger'],
      head_sha: h.repo.head(),
    });
    // The lens job is a read-only investigation planning job whose row holds
    // the exact briefing between this review's markers.
    const job = h.ledger.getJobWithBriefing(lensJobId(armed.reviewId, 'stranger'))!;
    expect(job.deliverable).toBe('investigation');
    const prompt = job.briefing!;
    const { open, close } = briefingMarkers(armed.reviewId);
    expect(prompt).toContain(open);
    expect(prompt).toContain(close);
    expect(prompt).toContain(BRIEFING);
    expect(reviewedBriefing(prompt, armed.reviewId)).toBe(BRIEFING);
    // Its own verified helper section, named by package id and sha256.
    const helper = loadBundledWorkflowRuntime();
    expect(prompt).toContain(`${helper.id} skills/briefing-review/lenses.md, sha256 ${helper.manifest.files['skills/briefing-review/lenses.md']}`);
    expect(prompt).toContain('## Lens: stranger');
    expect(prompt).not.toContain('## Lens: acceptance');
    // The result contract: endpoint, bearer instruction, the exact body, the
    // retry rule.
    expect(prompt).toContain('POST http://127.0.0.1:4100/api/briefing-review/result');
    expect(prompt).toContain('Authorization: Bearer <token>');
    expect(prompt).toContain('"jobId":"' + lensJobId(armed.reviewId, 'stranger') + '"');
    expect(prompt).toContain('"briefingSha256":"' + armed.briefingSha256 + '"');
    expect(prompt).toContain('A 400 names the finding to fix');
    // Read-only standing orders, repeated in the briefing's own orders.
    expect(prompt).toContain('READ-ONLY');
    expect(prompt).toContain('change nothing,');
    expect(prompt).toContain('commit nothing');
    expect(prompt).toContain('open no pull request');
    // Zero context: exactly one lens section, no other lens's question and no
    // prior-round finding.
    expect(prompt.match(/^## Lens: /gmu)).toHaveLength(1);
    expect(prompt).not.toContain('## Lens: acceptance');
    expect(prompt).not.toContain('undefined-endpoint');
    expect(prompt).not.toContain('round 2');
  });

  it('converges on the same commission: one review, one lens job set, no second row, and a missing lens row is crash-repaired', async () => {
    const h = harness({ failOnce: 'acceptance' });
    await expect(h.service.commission(commission(h, { tier: 'medium' }))).rejects.toThrow('spawn refused');
    // The armed record and the first lens job survive the failed dispatch.
    const failing = armedOf(h);
    expect(h.ledger.getJob(lensJobId(failing.reviewId, 'stranger'))).not.toBeNull();
    expect(h.ledger.getJob(lensJobId(failing.reviewId, 'acceptance'))).toBeNull();
    const repaired = await h.service.commission(commission(h, { tier: 'medium' }));
    expect(repaired.status).toBe(202);
    expect(repaired.body.jobs.map((entry) => entry.status)).toEqual(['dispatched', 'dispatched', 'dispatched']);
    const again = await h.service.commission(commission(h, { tier: 'medium' }));
    expect(again.status).toBe(200);
    expect(again.body.dispatched).toBe(false);
    expect(again.body.reviewId).toBe(repaired.body.reviewId);
    expect(again.body.round).toBe(repaired.body.round);
    // Two calls in the failed attempt (the second threw) plus two repairs.
    expect(h.dispatch).toHaveBeenCalledTimes(4);
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })).toHaveLength(1);
  });

  it('a revised briefing is a new round with a new reviewId, sha and lens job ids, and leaves the prior round untouched', async () => {
    const h = harness();
    const first = await h.service.commission(commission(h));
    const revised = await h.service.commission(commission(h, { briefing: `${BRIEFING}\n- Add one 409 case for a foreign refund id.` }));
    expect(revised.body.reviewId).not.toBe(first.body.reviewId);
    expect(revised.body.briefingSha256).not.toBe(first.body.briefingSha256);
    expect(revised.body.round).toBe(2);
    expect(revised.body.jobs[0]!.jobId).not.toBe(first.body.jobs[0]!.jobId);
    // The prior round's armed record and job are unchanged.
    const armedEvents = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] });
    expect(armedEvents).toHaveLength(2);
    expect(readArmed(armedEvents[0]!)).toMatchObject({ reviewId: first.body.reviewId, round: 1, briefingSha256: first.body.briefingSha256 });
    expect(h.ledger.getJobWithBriefing(first.body.jobs[0]!.jobId)!.briefing).toContain(BRIEFING);
  });

  it('a live tier raise unions the lenses, keeps the round and review, inherits the results already submitted, and dispatches only the new lenses', async () => {
    const h = harness();
    const medium = await h.service.commission(commission(h, { tier: 'medium' }));
    // One READY lens of three: the review is still pending, so it can raise.
    expect(h.service.submitResult(result(h, { lens: 'stranger', findings: [advisory] })).aggregate).toBeNull();
    const raised = await h.service.commission(commission(h, { tier: 'high' }));
    expect(raised.body.reviewId).toBe(medium.body.reviewId);
    expect(raised.body.round).toBe(1);
    expect(raised.body.generation).toBe(2);
    expect(raised.body.tier).toBe('high');
    expect(raised.body.upgraded).toBe(true);
    expect(raised.body.lenses).toEqual(['stranger', 'acceptance', 'verification', 'repo', 'scope']);
    expect(raised.body.jobs.map((entry) => entry.lens)).toEqual(['stranger', 'acceptance', 'verification', 'repo', 'scope']);
    // The three inherited lens jobs were never re-dispatched: only the two
    // lenses the raise added got jobs.
    expect(raised.body.jobs.slice(0, 3).map((entry) => entry.jobId)).toEqual(medium.body.jobs.map((entry) => entry.jobId));
    expect(h.dispatch).toHaveBeenCalledTimes(5);
    expect(raised.status).toBe(202);
    // The inherited READY result still counts: the remaining lenses decide
    // the raised generation.
    expect(h.service.submitResult(result(h, { lens: 'acceptance' })).aggregate).toBeNull();
    expect(h.service.submitResult(result(h, { lens: 'verification' })).aggregate).toBeNull();
    expect(h.service.submitResult(result(h, { lens: 'repo' })).aggregate).toBeNull();
    expect(h.service.submitResult(result(h, { lens: 'scope' }))).toMatchObject({ aggregate: 'READY', decisive: true });
  });

  it('a lower-tier re-commission returns the effective tier without removing a lens, and a decided review refuses a raise', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'high' }));
    const lower = await h.service.commission(commission(h, { tier: 'low' }));
    expect(lower.status).toBe(200);
    expect(lower.body.tier).toBe('high');
    expect(lower.body.lenses).toHaveLength(5);
    // Any blocking result decides the review; a raise on it is refused.
    h.service.submitResult(result(h, { lens: 'repo', findings: [blocking()] }));
    await expect(h.service.commission(commission(h, { tier: 'high' }))).resolves.toMatchObject({ body: { tier: 'high' } });
    // A decided review cannot be re-opened by a tier change.
    const medium = harness();
    await medium.service.commission(commission(medium, { tier: 'low' }));
    medium.service.submitResult(result(medium, { lens: 'stranger', findings: [blocking()] }));
    await expect(medium.service.commission(commission(medium, { tier: 'high' }))).rejects.toMatchObject({
      code: 'briefing_review_decided',
      status: 409,
    });
  });

  it('refuses an out-of-bound commission before any side effect', async () => {
    const h = harness();
    const cases: readonly [Record<string, unknown>, RegExp][] = [
      [{ ...commission(h), tier: 'critical' }, /tier must be one of/u],
      [{ ...commission(h), justification: '' }, /justification must be at least 1/u],
      [{ ...commission(h), justification: 'x'.repeat(501) }, /justification must be at most 500/u],
      [{ ...commission(h), title: 'x'.repeat(201) }, /title must be at most 200/u],
      [{ ...commission(h), repoPath: `/${'x'.repeat(4096)}` }, /repoPath must be at most 4096/u],
      [{ ...commission(h), briefing: 'x'.repeat(131_073) }, /briefing exceeds 131072 bytes/u],
      [{ ...commission(h), extra: true }, /unknown field "extra"/u],
    ];
    for (const [body, message] of cases) {
      await expect(h.service.commission(body), JSON.stringify(body).slice(0, 40)).rejects.toThrow(message);
    }
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })).toHaveLength(0);
  });
});

describe('Nefario briefing review — evidence-bound results', () => {
  it('refuses a blocking finding whose evidence is not a verbatim span of the marked briefing, naming the finding', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const fromHelper: BriefingReviewFinding = { ...blocking('The five lens sections follow'), code: 'helper-quote' };
    expect(() => h.service.submitResult(result(h, { lens: 'stranger', findings: [fromHelper] }))).toThrow(
      /findings\[0\]\.evidence is not a verbatim span/u,
    );
    const tooShort = blocking('GET /ap');
    expect(() => h.service.submitResult(result(h, { lens: 'stranger', findings: [tooShort] }))).toThrow(
      /findings\[0\]\.evidence must be 8–2000 characters/u,
    );
    const tooLong = blocking('x'.repeat(2001));
    expect(() => h.service.submitResult(result(h, { lens: 'stranger', findings: [tooLong] }))).toThrow(
      /must be 8–2000 characters/u,
    );
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] })).toHaveLength(0);
  });

  it('enforces the finding shape and the verdict/severity consistency at the boundary', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const base = result(h, { lens: 'stranger' });
    const cases: readonly [Record<string, unknown>, RegExp][] = [
      [{ ...base, verdict: 'READY', findings: [wire(blocking())] }, /READY verdict may not carry a blocking finding/u],
      [{ ...base, verdict: 'CHANGES-NEEDED', findings: [wire(advisory)] }, /CHANGES-NEEDED verdict requires at least one blocking finding/u],
      [{ ...base, findings: [{ ...wire(advisory), code: '9bad' }] }, /findings\[0\]\.code must be 1–80/u],
      [{ ...base, findings: [{ ...wire(advisory), severity: 'critical' }] }, /findings\[0\]\.severity must be blocking\|advisory/u],
      [{ ...base, findings: [{ ...wire(advisory), why_it_blocks: '' }] }, /findings\[0\]\.why_it_blocks must be 1–1000/u],
      [{ ...base, findings: [{ ...wire(advisory), extra: 1 }] }, /findings\[0\] has unknown field "extra"/u],
      [{ ...base, findings: Array.from({ length: 51 }, () => wire(advisory)) }, /more than 50 entries/u],
      [{ ...base, verdict: 'PASS' }, /verdict must be one of READY\|CHANGES-NEEDED/u],
      [{ ...base, lens: 'architecture' }, /lens must be one of/u],
      [{ ...base, briefingSha256: 'abc' }, /briefingSha256 must be a lowercase sha256/u],
    ];
    for (const [body, message] of cases) {
      expect(() => h.service.submitResult(body), JSON.stringify(body).slice(0, 40)).toThrow(message);
    }
  });

  it('binds a result to the armed review: unknown lens, wrong job id and a missing job row are named refusals', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const armed = armedOf(h);
    expect(() => h.service.submitResult({ ...result(h, { lens: 'stranger' }), lens: 'acceptance' })).toThrow(
      expect.objectContaining({ code: 'briefing_review_lens_unknown', status: 400 }),
    );
    expect(() => h.service.submitResult({ ...result(h, { lens: 'stranger' }), jobId: 'briefing-review-elsewhere-stranger' })).toThrow(
      expect.objectContaining({ code: 'briefing_review_job_mismatch', status: 409 }),
    );
    expect(() => h.service.submitResult({ ...result(h, { lens: 'stranger' }), repoPath: '/elsewhere/refunds' })).toThrow(
      expect.objectContaining({ code: 'briefing_review_not_commissioned', status: 409 }),
    );
    // A job row that carries no marked briefing is not dispatched evidence.
    h.ledger.noteJob(lensJobId(armed.reviewId, 'stranger'), 'touched');
    expect(h.ledger.getJob(lensJobId(armed.reviewId, 'stranger'))).not.toBeNull();
    expect(() => h.service.submitResult({ ...result(h, { lens: 'stranger' }), briefingSha256: 'f'.repeat(64) })).toThrow(
      expect.objectContaining({ code: 'briefing_review_not_commissioned' }),
    );
  });

  it('converges an identical result retry with no second event or notification, and refuses a different one', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const first = h.service.submitResult(result(h, { lens: 'stranger', findings: [advisory] }));
    const retry = h.service.submitResult(result(h, { lens: 'stranger', findings: [advisory] }));
    expect(retry).toEqual(first);
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] })).toHaveLength(1);
    expect(() => h.service.submitResult(result(h, { lens: 'stranger' }))).toThrow(
      expect.objectContaining({ code: 'briefing_review_result_conflict', status: 409 }),
    );
  });

  it('any CHANGES-NEEDED is decisive at once, and later lens results stay non-decisive', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const decision = h.service.submitResult(result(h, { lens: 'acceptance', findings: [blocking()] }));
    expect(decision).toMatchObject({ decisive: true, aggregate: 'CHANGES-NEEDED', caught: 0 });
    const later = h.service.submitResult(result(h, { lens: 'stranger' }));
    expect(later).toMatchObject({ decisive: false, aggregate: null });
    const decisiveEvents = h.ledger
      .listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] })
      .filter((event) => (event.payload as { decisive?: unknown }).decisive === true);
    expect(decisiveEvents).toHaveLength(1);
    expect(decisiveEvents[0]!.payload).toMatchObject({ aggregate: 'CHANGES-NEEDED', lens_verdict: 'CHANGES-NEEDED', round: 1, generation: 1 });
    // One notification, addressed to Gru's machine queue.
    expect(h.notices.size).toBe(1);
    const [notice] = [...h.notices.values()];
    expect(notice).toMatchObject({ kind: BRIEFING_REVIEW_NOTIFICATION_KIND, routing: 'action-required', severity: 'error' });
    expect(String(notice!['title'])).toContain('CHANGES-NEEDED');
    // The routed guidance is the ordinary push-back route, never the cap
    // route and never an owner escalation. This inverts the pre-ruling
    // assertion that required the needs-owner URL.
    expectOrdinaryPushbackGuidance(normalise(String(notice!['detail'])));
  });

  it('all lenses READY is one decisive verdict whose caught count is the blocking findings of the superseded round', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking(), advisory] }));
    h.service.submitResult(result(h, { lens: 'acceptance', findings: [blocking('Do not touch the payments module sources.'), advisory] }));
    h.service.submitResult(result(h, { lens: 'verification', findings: [blocking()] }));
    const revised = await h.service.commission(commission(h, { tier: 'medium', briefing: `${BRIEFING}\n- The empty history returns an empty array.` }));
    expect(revised.body.round).toBe(2);
    const decisions = ['stranger', 'acceptance'].map((lens) => h.service.submitResult(result(h, { lens, findings: [advisory] })));
    expect(decisions.every((entry) => entry.decisive === false)).toBe(true);
    const ready = h.service.submitResult(result(h, { lens: 'verification' }));
    expect(ready).toMatchObject({ decisive: true, aggregate: 'READY' });
    // Three lenses of the superseded round each reported one blocking finding.
    expect(ready.caught).toBe(3);
    const readyNotice = normalise(String([...h.notices.values()].at(-1)!['detail']));
    expect(readyNotice).toContain('Dispatch the reviewed text with its briefing_review block');
    const decisive = h.ledger
      .listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] })
      .map((event) => event.payload as { readonly decisive?: boolean; readonly caught?: number; readonly chain_key?: string })
      .filter((payload) => payload.decisive === true);
    expect(decisive).toHaveLength(2);
    expect(decisive[1]).toMatchObject({ caught: 3 });
    expect(decisive[1]!.chain_key).toBe(decisive[0]!.chain_key);
    // A converged retry adds nothing at all.
    const before = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] }).length;
    h.service.submitResult(result(h, { lens: 'verification' }));
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] })).toHaveLength(before);
    expect(h.notices.size).toBe(2);
  });
});

describe('Nefario briefing review — push-back and the bounded loop', () => {
  it('a push-back is durable and idempotent, refused on a READY review, and conflicts on a different reason', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
    const pushback = h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armedOf(h).briefingSha256,
      reason: 'Owner ruled the refunds shape in the consult; ship it as written.',
      by: 'gru',
    });
    expect(pushback).toMatchObject({ generation: 1, by: 'gru' });
    expect(h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armedOf(h).briefingSha256,
      reason: 'Owner ruled the refunds shape in the consult; ship it as written.',
      by: 'gru',
    })).toEqual(pushback);
    expect(() => h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armedOf(h).briefingSha256,
      reason: 'A different reason.',
      by: 'gru',
    })).toThrow(expect.objectContaining({ code: 'briefing_review_pushback_conflict', status: 409 }));
    // A READY review has nothing to push back: dispatch it.
    const ready = harness();
    await ready.service.commission(commission(ready));
    ready.service.submitResult(result(ready, { lens: 'stranger' }));
    expect(() => ready.service.pushback({
      repoPath: ready.repo.path,
      briefingSha256: armedOf(ready).briefingSha256,
      reason: 'skip it',
      by: 'gru',
    })).toThrow(expect.objectContaining({ code: 'briefing_review_already_ready', status: 409 }));
  });

  it('caps a chain at three trailing CHANGES-NEEDED rounds, names the push-back/dispatch/amendment path, still converges an exact re-commission, and resets on READY', async () => {
    const h = harness();
    const revision = (n: number): string => `${BRIEFING}\n- Revision ${String(n)} settles the empty-history case.`;
    // Rounds 1 and 2 reach CHANGES-NEEDED; round 3 reaches READY, which ends
    // the streak so the cap starts counting again.
    for (const round of [1, 2]) {
      const outcome = await h.service.commission(commission(h, { briefing: round === 1 ? BRIEFING : revision(round) }));
      expect(outcome.body.round).toBe(round);
      h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
    }
    const third = await h.service.commission(commission(h, { briefing: revision(3) }));
    expect(third.body.round).toBe(3);
    expect(h.service.submitResult(result(h, { lens: 'stranger' })).aggregate).toBe('READY');
    // Three fresh trailing CHANGES-NEEDED rounds (4, 5, 6) reach the cap.
    for (const round of [4, 5, 6]) {
      const outcome = await h.service.commission(commission(h, { briefing: revision(round) }));
      expect(outcome.body.round).toBe(round);
      h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
    }
    const capped = commission(h, { briefing: revision(7) });
    const capRefusal = await asyncRefusalOf(() => h.service.commission(capped));
    expect(capRefusal).toMatchObject({ code: 'briefing_review_round_cap', status: 409 });
    const cappedMessage = refusalMessage(capRefusal);
    expectCapGuidance(cappedMessage);
    const sixth = readArmed(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] }).at(-1)!)!;
    // The refusal names the chain tail's round, review and exact sha.
    expect(cappedMessage).toContain(`round 6 (review ${sixth.reviewId}, briefing sha256 ${sixth.briefingSha256})`);
    // The third trailing round's decisive notification must already name the
    // cap path; re-commissioning there is refused.
    const capNotice = [...h.notices.values()].at(-1);
    expectCapGuidance(normalise(String(capNotice!['detail'])));
    // The refused revision created nothing; an exact re-commission of the
    // decided sixth round still converges.
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })).toHaveLength(6);
    await expect(h.service.commission(commission(h, { briefing: revision(6) }))).resolves.toMatchObject({
      status: 200,
      body: { reviewId: sixth.reviewId, round: 6 },
    });
    // The advertised route works: push back the tail, then dispatch the exact
    // text without the provenance block.
    expect(h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: sixth.briefingSha256,
      reason: 'owner ruling j-1200 cap path',
      by: 'gru',
    })).toMatchObject({ generation: 1, by: 'gru' });
    expect(h.service.admitDispatch({
      jobId: 'job-cap-pushback',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: revision(6),
      requested: undefined,
    })).toMatchObject({ verdict: 'PUSHED-BACK', round: 6 });
  });

  it('announces the cap when an out-of-order older result completes the trailing run', async () => {
    const h = harness();
    const revision = (n: number): string => `${BRIEFING}\n- Revision ${String(n)} settles the empty-history case.`;
    // Arm three revisions while every head is still pending, then decide them
    // newest-first: the oldest result is the one that crosses the cap.
    for (const round of [1, 2, 3]) {
      await h.service.commission(commission(h, { briefing: round === 1 ? BRIEFING : revision(round) }));
    }
    for (const round of [3, 2]) {
      h.service.submitResult(resultFor(h, armedByRound(h, round), { lens: 'stranger', findings: [blocking()] }));
      expect(normalise(String([...h.notices.values()].at(-1)!['detail']))).not.toContain('round cap');
    }
    const newest = armedByRound(h, 3);
    h.service.submitResult(resultFor(h, armedByRound(h, 1), { lens: 'stranger', findings: [blocking()] }));
    const finalNotice = normalise(String([...h.notices.values()].at(-1)!['detail']));
    expectCapGuidance(finalNotice);
    // The cap belongs to the chain's newest text, not to the late round-1 row.
    expect(finalNotice).toContain(`last reviewed text is round 3 (review ${newest.reviewId}, briefing sha256 ${newest.briefingSha256})`);
    expect(finalNotice).not.toContain('Last reviewed text:');
  });

  it('does not call a still-pending newest review the last reviewed text', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    await h.service.commission(commission(h, { briefing: `${BRIEFING}\n- A later revision is still under review.` }));
    h.service.submitResult(resultFor(h, armedByRound(h, 1), { lens: 'stranger', findings: [blocking()] }));
    const notice = normalise(String([...h.notices.values()].at(-1)!['detail']));
    expect(notice).not.toMatch(/last reviewed text/iu);
    expect(notice).not.toContain('is READY');
    expect(notice).toContain('re-commission at this tier');
  });

  it('a late older CHANGES-NEEDED result routes to the READY chain tail', async () => {
    const h = harness();
    const readyText = `${BRIEFING}\n- The revision the owner approved.`;
    await h.service.commission(commission(h));
    await h.service.commission(commission(h, { briefing: readyText }));
    const readyReview = armedByRound(h, 2);
    h.service.submitResult(resultFor(h, readyReview, { lens: 'stranger' }));
    h.service.submitResult(resultFor(h, armedByRound(h, 1), { lens: 'stranger', findings: [blocking()] }));
    const notice = normalise(String([...h.notices.values()].at(-1)!['detail']));
    expect(notice).toContain('is READY');
    expect(notice).toContain(`review ${readyReview.reviewId}`);
    expect(notice).toContain(readyReview.briefingSha256);
    expect(notice).toContain('dispatch that reviewed text with its briefing_review provenance');
    expect(notice).not.toContain('re-commission at this tier');
    // The advertised route itself admits the READY text with its block.
    expect(h.service.admitDispatch({
      jobId: 'job-late-ready',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: readyText,
      requested: { rounds: 2, verdict: 'READY', briefingSha256: readyReview.briefingSha256 },
    })).toMatchObject({ verdict: 'READY', round: 2 });
  });
});

describe('Nefario briefing review — the staged dispatch gate', () => {
  it('stage 1 admits a dispatch without provenance and attaches a matching READY review automatically', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    // Pending is fine at stage 1: readiness is advisory here.
    expect(h.service.admitDispatch({
      jobId: 'job-1',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
    h.service.submitResult(result(h, { lens: 'stranger' }));
    const attached = h.service.admitDispatch({
      jobId: 'job-1',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    });
    expect(attached).toMatchObject({ verdict: 'READY', round: 1, generation: 1, tier: 'low', pushbackReason: null });
    // A false claim is refused in stage 1 too.
    expect(() => h.service.admitDispatch({
      jobId: 'job-1',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'CHANGES-NEEDED', briefingSha256: armedOf(h).briefingSha256 },
    })).toThrow(expect.objectContaining({ code: 'briefing_review_pending', status: 409 }));
    // ...and so is a different briefing's sha, naming both values.
    expect(() => h.service.admitDispatch({
      jobId: 'job-1',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: `${BRIEFING}\n- Late edit.`,
      requested: { rounds: 1, verdict: 'READY', briefingSha256: armedOf(h).briefingSha256 },
    })).toThrow(/does not match|differs from|but the briefing being dispatched is/u);
    // A matching CHANGES-NEEDED review is admitted at stage 1 (advisory).
    const advisoryStage = harness();
    await advisoryStage.service.commission(commission(advisoryStage));
    advisoryStage.service.submitResult(result(advisoryStage, { lens: 'stranger', findings: [blocking()] }));
    expect(advisoryStage.service.admitDispatch({
      jobId: 'job-2',
      repoPath: advisoryStage.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'CHANGES-NEEDED', briefingSha256: armedOf(advisoryStage).briefingSha256 },
    })).toMatchObject({ verdict: 'CHANGES-NEEDED' });
  });

  it('stage 1 admits a truthful CHANGES-NEEDED provenance and refuses a block once the review is pushed back', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    h.service.submitResult(result(h, { lens: 'stranger', verdict: 'CHANGES-NEEDED', findings: [blocking()] }));
    const armed = armedOf(h);
    const requested = { rounds: 1, verdict: 'CHANGES-NEEDED' as const, briefingSha256: armed.briefingSha256 };
    const provenance = h.service.admitDispatch({
      jobId: 'heist-stage1-changes',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: h.briefing,
      requested,
    });
    expect(provenance).toMatchObject({ verdict: 'CHANGES-NEEDED', reviewId: armed.reviewId, round: 1, generation: 1 });
    h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armed.briefingSha256,
      reason: 'the reviewer misread the owner ruling',
      by: 'gru',
    });
    let refusal: unknown;
    try {
      h.service.admitDispatch({
        jobId: 'heist-stage1-changes-2',
        repoPath: h.repo.path,
        title: 'Refunds endpoint',
        briefing: h.briefing,
        requested,
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(BriefingReviewError);
    expect(refusal).toMatchObject({ code: 'briefing_review_invalid_request', status: 400 });
  });

  it('stage 2 refuses a high-tier pending, CHANGES-NEEDED or older-round dispatch before any job and records the refusal', async () => {
    const h = harness({ stage: 2 });
    await h.service.commission(commission(h, { tier: 'high' }));
    const attempt = () => h.service.admitDispatch({
      jobId: 'job-9',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    });
    expect(attempt).toThrow(expect.objectContaining({ code: 'briefing_review_pending', status: 409 }));
    h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
    const notReady = refusalOf(attempt);
    expect(notReady).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    // The no-block branch names the ordinary push-back path, never the cap
    // route and never an escalation.
    expectOrdinaryPushbackGuidance(refusalMessage(notReady));
    // A revised briefing is a new sha: the older round does not cover it.
    const revised = `${BRIEFING}\n- The empty history returns an empty array.`;
    const required = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-9',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: undefined,
    }));
    expect(required).toMatchObject({ code: 'briefing_review_required', status: 409 });
    expect(refusalMessage(required)).toContain('commission POST /api/briefing-review');
    expect(refusalMessage(required)).not.toContain('round cap');
    expect(refusalMessage(required)).not.toContain('POST /api/dispatch/amendment');
    const refusals = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_REFUSED] });
    expect(refusals.map((event) => (event.payload as { readonly reason?: string }).reason)).toEqual(['pending', 'changes-needed', 'missing']);
    expect(refusals[0]!.payload).toMatchObject({ job_id: 'job-9', tier: 'high' });
    expect(refusals[2]!.payload).toMatchObject({ repo_path: h.repo.path, title: 'Refunds endpoint', job_id: 'job-9', tier: 'high' });
    // A build that never reached the service leaves no job row behind.
    expect(h.ledger.getJob('job-9')).toBeNull();
    // Below the cap the unknown branch keeps the ordinary commission route.
    const unknown = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-9',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: { rounds: 2, verdict: 'CHANGES-NEEDED', briefingSha256: briefingSha256Of(revised) },
    }));
    expect(unknown).toMatchObject({ code: 'briefing_review_unknown', status: 409 });
    expect(refusalMessage(unknown)).toContain('commission one with POST /api/briefing-review');
    expect(refusalMessage(unknown)).not.toContain('round cap');
    expect(refusalMessage(unknown)).not.toContain('POST /api/dispatch/amendment');
  });

  it('a matching CHANGES-NEEDED block on an enforced tier names the push-back path, never an owner escalation', async () => {
    // The supplied-block `briefing_review_not_ready` branch is separate from
    // the no-block branch: only a caller that carries the block reaches it, so
    // it needs its own dispatch test.
    const h = harness({ stage: 3 });
    await h.service.commission(commission(h, { tier: 'medium' }));
    const armed = armedOf(h);
    h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
    const refusal = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-block-changes',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'CHANGES-NEEDED', briefingSha256: armed.briefingSha256 },
    }));
    expect(refusal).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expectOrdinaryPushbackGuidance(refusalMessage(refusal));
  });

  it('a capped chain routes every gate refusal to the push-back/dispatch/amendment path', async () => {
    // The gate has four routing branches (not_ready with and without a block,
    // required, unknown). At the cap none of them may send the caller to a
    // re-commission the service refuses.
    const h = harness({ stage: 3 });
    const revision = (n: number): string => `${BRIEFING}\n- Revision ${String(n)} settles the empty-history case.`;
    for (const round of [1, 2, 3]) {
      await h.service.commission(commission(h, { tier: 'medium', briefing: round === 1 ? BRIEFING : revision(round) }));
      h.service.submitResult(result(h, { lens: 'stranger', findings: [blocking()] }));
      if (round === 2) {
        // One below the cap the gate still gives the ordinary route.
        const below = refusalOf(() => h.service.admitDispatch({
          jobId: 'job-below-cap',
          repoPath: h.repo.path,
          title: 'Refunds endpoint',
          briefing: revision(2),
          requested: undefined,
        }));
        expect(below).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
        expectOrdinaryPushbackGuidance(refusalMessage(below));
      }
    }
    const last = armedOf(h);
    const lastText = revision(3);
    const noBlock = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-cap-no-block',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: lastText,
      requested: undefined,
    }));
    expect(noBlock).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expectCapGuidance(refusalMessage(noBlock));
    expect(refusalMessage(noBlock)).toContain(`round 3 (review ${last.reviewId}, briefing sha256 ${last.briefingSha256})`);

    const withBlock = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-cap-block',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: lastText,
      requested: { rounds: 3, verdict: 'CHANGES-NEEDED', briefingSha256: last.briefingSha256 },
    }));
    expect(withBlock).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expectCapGuidance(refusalMessage(withBlock));
    expect(refusalMessage(withBlock)).toContain(`round 3 (review ${last.reviewId}, briefing sha256 ${last.briefingSha256})`);

    const revised = revision(4);
    const required = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-cap-required',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: undefined,
    }));
    expect(required).toMatchObject({ code: 'briefing_review_required', status: 409 });
    expectCapGuidance(refusalMessage(required));

    const unknown = refusalOf(() => h.service.admitDispatch({
      jobId: 'job-cap-unknown',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: { rounds: 4, verdict: 'CHANGES-NEEDED', briefingSha256: briefingSha256Of(revised) },
    }));
    expect(unknown).toMatchObject({ code: 'briefing_review_unknown', status: 409 });
    expectCapGuidance(refusalMessage(unknown));
  });

  it('a mixed-tier capped chain names the chain tail, never an older enforced READY review', () => {
    const sha = (char: string): string => char.repeat(64);
    const chain = [
      { reviewId: 'review-r1', tier: 'medium', round: 1, verdict: 'READY', briefingSha256: sha('a') },
      { reviewId: 'review-r2', tier: 'low', round: 2, verdict: 'CHANGES-NEEDED', briefingSha256: sha('b') },
      { reviewId: 'review-r3', tier: 'low', round: 3, verdict: 'CHANGES-NEEDED', briefingSha256: sha('c') },
      { reviewId: 'review-r4', tier: 'low', round: 4, verdict: 'CHANGES-NEEDED', briefingSha256: sha('d') },
    ] as const;
    const briefing = 'A revised briefing has no review of its own.';
    const base = {
      stage: 3 as const,
      briefing,
      repoPath: '/repo',
      title: 'Refunds endpoint',
      jobId: 'job-mixed-cap',
      exact: null,
      exactVerdict: null,
      exactPushback: null,
      chain,
    };
    const required = briefingReviewGate({ ...base, requested: undefined });
    expect(required.admitted).toBe(false);
    if (required.admitted) throw new Error('expected a refusal');
    const requiredMessage = normalise(required.error.message);
    expect(requiredMessage).toContain('review review-r4');
    expect(requiredMessage).toContain(sha('d'));
    expect(requiredMessage).not.toContain('review-r1');
    expectCapGuidance(requiredMessage);

    const unknown = briefingReviewGate({
      ...base,
      requested: { rounds: 4, verdict: 'CHANGES-NEEDED', briefingSha256: briefingSha256Of(briefing) },
    });
    expect(unknown.admitted).toBe(false);
    if (unknown.admitted) throw new Error('expected a refusal');
    const unknownMessage = normalise(unknown.error.message);
    expect(unknownMessage).toContain('review review-r4');
    expect(unknownMessage).toContain(sha('d'));
    expectCapGuidance(unknownMessage);

    // The not-ready branch can name an older enforced review when a newer
    // advisory review is the chain tail; the cap action must still target the
    // tail.
    const mixed = [
      { reviewId: 'review-r1', tier: 'medium', round: 1, verdict: 'CHANGES-NEEDED', briefingSha256: sha('a') },
      { reviewId: 'review-r2', tier: 'low', round: 2, verdict: 'CHANGES-NEEDED', briefingSha256: sha('b') },
      { reviewId: 'review-r3', tier: 'low', round: 3, verdict: 'CHANGES-NEEDED', briefingSha256: sha('c') },
      { reviewId: 'review-r4', tier: 'low', round: 4, verdict: 'CHANGES-NEEDED', briefingSha256: sha('d') },
    ] as const;
    const exact: ArmedReview = {
      reviewId: 'review-r1',
      commissionKey: 'commission',
      chainKey: 'chain',
      briefingSha256: sha('a'),
      repoPath: '/repo',
      title: 'Refunds endpoint',
      tier: 'medium',
      justification: 'test',
      round: 1,
      generation: 1,
      lenses: ['stranger'],
      headSha: null,
      upgradedFrom: null,
      seq: 1,
      ts: '2026-01-01T00:00:00.000Z',
    };
    const notReady = briefingReviewGate({ ...base, exact, exactVerdict: 'CHANGES-NEEDED', requested: undefined, chain: mixed });
    expect(notReady.admitted).toBe(false);
    if (notReady.admitted) throw new Error('expected a refusal');
    const notReadyMessage = normalise(notReady.error.message);
    expect(notReadyMessage).toContain('last reviewed text is round 4 (review review-r4');
    expect(notReadyMessage).not.toContain('last reviewed text is round 1');
    expectCapGuidance(notReadyMessage);
  });

  it('stage 3 enforces medium as well as high; low stays advisory, and stage 2 leaves medium advisory', async () => {
    // Stage 2: a pending medium review is advisory, and a truthful
    // CHANGES-NEEDED block for it is admitted and recorded (not a 409).
    const s2 = harness({ stage: 2 });
    await s2.service.commission(commission(s2, { tier: 'medium' }));
    const m2 = armedOf(s2);
    expect(s2.service.admitDispatch({
      jobId: 'job-medium-s2',
      repoPath: s2.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
    s2.service.submitResult(result(s2, { lens: 'stranger', findings: [blocking()] }));
    expect(s2.service.admitDispatch({
      jobId: 'job-medium-s2-changes',
      repoPath: s2.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'CHANGES-NEEDED', briefingSha256: m2.briefingSha256 },
    })).toMatchObject({ verdict: 'CHANGES-NEEDED', tier: 'medium', round: 1 });

    // Stage 3: the same medium review is held pending, then CHANGES-NEEDED.
    const s3 = harness({ stage: 3 });
    await s3.service.commission(commission(s3, { tier: 'medium' }));
    expect(() => s3.service.admitDispatch({
      jobId: 'job-medium-s3',
      repoPath: s3.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toThrow(expect.objectContaining({ code: 'briefing_review_pending', status: 409 }));
    s3.service.submitResult(result(s3, { lens: 'stranger', findings: [blocking()] }));
    const mediumNotReady = refusalOf(() => s3.service.admitDispatch({
      jobId: 'job-medium-s3',
      repoPath: s3.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    }));
    expect(mediumNotReady).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expectOrdinaryPushbackGuidance(refusalMessage(mediumNotReady));
    expect(s3.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_REFUSED] })[0]!.payload).toMatchObject({ tier: 'medium', reason: 'pending' });

    // Low is advisory even at stage 3: a pending low review never holds a dispatch.
    const low = harness({ stage: 3 });
    await low.service.commission(commission(low, { tier: 'low' }));
    expect(low.service.admitDispatch({
      jobId: 'job-low-s3',
      repoPath: low.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
  });

  it('stage 3 still enforces high, and the enforced-tier chain fallback cannot be bypassed by a medium revision', async () => {
    // Stage 3 high: pending and CHANGES-NEEDED are held exactly like stage 2.
    const high = harness({ stage: 3 });
    await high.service.commission(commission(high, { tier: 'high' }));
    expect(() => high.service.admitDispatch({
      jobId: 'job-high-s3',
      repoPath: high.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toThrow(expect.objectContaining({ code: 'briefing_review_pending', status: 409 }));
    high.service.submitResult(result(high, { lens: 'stranger', findings: [blocking()] }));
    const highNotReady = refusalOf(() => high.service.admitDispatch({
      jobId: 'job-high-s3',
      repoPath: high.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    }));
    expect(highNotReady).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expectOrdinaryPushbackGuidance(refusalMessage(highNotReady));

    // Stage 3 medium: a revised briefing under the reviewed chain is refused
    // as required (with the medium tier on the refusal event), not admitted.
    const medium = harness({ stage: 3 });
    await medium.service.commission(commission(medium, { tier: 'medium' }));
    medium.service.submitResult(result(medium, { lens: 'stranger', findings: [blocking()] }));
    const revised = `${BRIEFING}\n- The empty history returns an empty array.`;
    expect(() => medium.service.admitDispatch({
      jobId: 'job-medium-revised-s3',
      repoPath: medium.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: undefined,
    })).toThrow(expect.objectContaining({ code: 'briefing_review_required', status: 409 }));
    expect(medium.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_REFUSED] })[0]!.payload).toMatchObject({ tier: 'medium', reason: 'missing' });

    // Stage 2 leaves medium advisory: the same revised briefing is admitted.
    const s2 = harness({ stage: 2 });
    await s2.service.commission(commission(s2, { tier: 'medium' }));
    s2.service.submitResult(result(s2, { lens: 'stranger', findings: [blocking()] }));
    expect(s2.service.admitDispatch({
      jobId: 'job-medium-revised-s2',
      repoPath: s2.repo.path,
      title: 'Refunds endpoint',
      briefing: revised,
      requested: undefined,
    })).toBeNull();
  });

  it('the shipped auto stage enforces every non-low tier and leaves low advisory', async () => {
    const medium = harness({ stage: 'auto' });
    await medium.service.commission(commission(medium, { tier: 'medium' }));
    expect(() => medium.service.admitDispatch({
      jobId: 'job-auto-medium',
      repoPath: medium.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toThrow(expect.objectContaining({ code: 'briefing_review_pending', status: 409 }));
    medium.service.submitResult(result(medium, { lens: 'stranger', findings: [blocking()] }));
    let refusal: unknown;
    try {
      medium.service.admitDispatch({
        jobId: 'job-auto-medium',
        repoPath: medium.repo.path,
        title: 'Refunds endpoint',
        briefing: BRIEFING,
        requested: undefined,
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: 'briefing_review_not_ready', status: 409 });
    expect((refusal as Error).message).toContain('auto-by-tier');
    expectOrdinaryPushbackGuidance(refusalMessage(refusal));

    const low = harness({ stage: 'auto' });
    await low.service.commission(commission(low, { tier: 'low' }));
    expect(low.service.admitDispatch({
      jobId: 'job-auto-low',
      repoPath: low.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
  });

  it('stage 2 admits the exact READY sha or a recorded push-back, and never auto-attaches another repository\'s review', async () => {
    const h = harness({ stage: 2 });
    await h.service.commission(commission(h, { tier: 'high' }));
    for (const lens of ['stranger', 'acceptance', 'verification', 'repo']) {
      expect(h.service.submitResult(result(h, { lens, findings: [advisory] })).aggregate).toBeNull();
    }
    expect(h.service.submitResult(result(h, { lens: 'scope', findings: [advisory] })).aggregate).toBe('READY');
    expect(h.service.admitDispatch({
      jobId: 'job-10',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'READY', briefingSha256: armedOf(h).briefingSha256 },
    })).toMatchObject({ verdict: 'READY' });
    // A push-back admits the exact sha without a block.
    const pushed = harness({ stage: 2 });
    await pushed.service.commission(commission(pushed, { tier: 'high' }));
    pushed.service.submitResult(result(pushed, { lens: 'stranger', findings: [blocking()] }));
    pushed.service.pushback({
      repoPath: pushed.repo.path,
      briefingSha256: armedOf(pushed).briefingSha256,
      reason: 'The owner ruled this exact shape.',
      by: 'gru',
    });
    expect(pushed.service.admitDispatch({
      jobId: 'job-11',
      repoPath: pushed.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toMatchObject({ verdict: 'PUSHED-BACK', pushbackReason: 'The owner ruled this exact shape.' });
    // The same briefing text reviewed in another repository never attaches.
    expect(h.service.admitDispatch({
      jobId: 'job-12',
      repoPath: '/somewhere/else/refunds-api',
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
  });
});

describe('Nefario briefing review — stop state and missing helper', () => {
  it('enabled = false refuses a commission with 503, admits every dispatch and sends a zeroed card', async () => {
    const h = harness({ enabled: false });
    await expect(h.service.commission(commission(h))).rejects.toMatchObject({ code: 'briefing_review_disabled', status: 503 });
    expect(h.service.admitDispatch({
      jobId: 'job-1',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: undefined,
    })).toBeNull();
    // A stale provenance block is ignored, not turned into a 503: the stop
    // state admits every dispatch (a rollback must not break dispatch).
    expect(h.service.admitDispatch({
      jobId: 'job-2',
      repoPath: h.repo.path,
      title: 'Refunds endpoint',
      briefing: BRIEFING,
      requested: { rounds: 1, verdict: 'READY', briefingSha256: 'a'.repeat(64) },
    })).toBeNull();
    expect(h.log).toHaveBeenCalledWith(
      'warn',
      'ignoring briefing_review provenance while the briefing review is disabled',
      { job: 'job-2' },
    );
    expect(h.service.boardView()).toEqual({
      armed: 0,
      round: null,
      tier: null,
      verdictsToday: 0,
      caught: 0,
      refusalsToday: 0,
      stage: 'advisory',
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })).toHaveLength(0);
  });

  it('a workflow package without the verified lens helper refuses the commission with a named 503 and dispatches nothing', async () => {
    const bundle = loadBundledWorkflowRuntime();
    const withoutHelper = {
      ...bundle,
      files: new Map([...bundle.files].filter(([path]) => path !== 'skills/briefing-review/lenses.md')),
    };
    const h = harness({ workflow: () => withoutHelper as typeof bundle });
    await expect(h.service.commission(commission(h))).rejects.toMatchObject({
      code: 'briefing_review_workflow_unavailable',
      status: 503,
    });
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_ARMED] })).toHaveLength(0);
  });

  it('settles a lens job\'s report debt from the accepted result when the lane delivers afterwards, so no action-required row is carded', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const jobId = lensJobId(armedOf(h).reviewId, 'stranger');
    h.service.submitResult(result(h, { lens: 'stranger', findings: [advisory] }));
    // The lane's turn ends after it submitted: the debt opens on the next
    // reconcile, and that same pass answers it from the accepted result.
    h.ledger.setJobStatus(jobId, 'working');
    const delivered = h.ledger.setJobStatus(jobId, 'delivered');
    h.ledger.openReportObligation({ jobId, observedAtSeq: delivered === null ? 0 : 1 });
    const postIncident = vi.fn(() => ({ id: 'incident-1' }));
    const report = reconcileReportClosures({ ledger: h.ledger, notifications: { postIncident } });
    expect(report.answered).toBe(1);
    expect(postIncident).not.toHaveBeenCalled();
    expect(h.ledger.findReportObligation(jobId)?.state).toBe('settled');
  });

  it('a lens result answers its own job\'s report debt so a commission leaves no action-required row per lens', async () => {
    const h = harness();
    await h.service.commission(commission(h));
    const armed = armedOf(h);
    const jobId = lensJobId(armed.reviewId, 'stranger');
    // The lane delivered before its result arrived: the report debt is open.
    h.ledger.setJobStatus(jobId, 'working');
    const delivered = h.ledger.setJobStatus(jobId, 'delivered');
    h.ledger.openReportObligation({ jobId, observedAtSeq: delivered === null ? 0 : 1 });
    expect(h.ledger.findReportObligation(jobId)?.state).toBe('open');
    h.service.submitResult(result(h, { lens: 'stranger', findings: [advisory] }));
    // The accepted result answers its own debt; nothing is left for Gru.
    expect(h.ledger.findReportObligation(jobId)?.state).toBe('settled');
    expect(armed.reviewId).toBe(armedOf(h).reviewId);
  });
});

describe('Nefario briefing review — lens jobs end with their round (#612)', () => {
  const LENSES = ['stranger', 'acceptance', 'verification'] as const;
  const REVISED = `${BRIEFING}\n- The empty history returns an empty array.`;

  const jobOf = (armed: { readonly reviewId: string }, lens: string): string => lensJobId(armed.reviewId, lens as never);
  const status = (h: Harness, jobId: string): string | undefined => h.ledger.getJob(jobId)?.status;
  const closed = (h: Harness) => h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_LENS_CLOSED] });
  const closedFor = (h: Harness, jobId: string) => closed(h).find((event) => event.jobId === jobId)?.payload;

  /** The lens lane's turn starts (the dispatch moved its job to working). */
  const start = (h: Harness, jobId: string): void => {
    h.ledger.setJobStatus(jobId, 'working');
  };

  /** The lens lane's turn ends: the job is delivered and its report debt
   * opens, as the dispatch settle records them. */
  const deliver = (h: Harness, jobId: string): void => {
    h.ledger.setJobStatus(jobId, 'working');
    h.ledger.setJobStatus(jobId, 'delivered');
    h.ledger.openReportObligation({ jobId, observedAtSeq: 1 });
  };

  /** A lens that submits its result during its turn, then delivers. */
  const answer = (h: Harness, armed: { readonly reviewId: string; readonly briefingSha256: string }, lens: string, findings: readonly BriefingReviewFinding[] = []): void => {
    start(h, jobOf(armed, lens));
    h.service.submitResult(resultFor(h, armed, { lens, findings }));
    deliver(h, jobOf(armed, lens));
  };

  /** One deterministic report-closure pass, the kinds of the cards it posted observed. */
  const pass = (h: Harness, budget: { readonly pageSize?: number; readonly maxPages?: number } = {}) => {
    const postIncident = vi.fn((input: { readonly kind: string }) => ({ id: `incident:${input.kind}` }));
    const report = reconcileReportClosures({ ledger: h.ledger, notifications: { postIncident } }, { ...budget });
    return { report, postIncident, cards: postIncident.mock.calls.map(([input]) => input.kind) };
  };
  const cardKind = (jobId: string): string => `silas.report-handback.${jobId}`;

  const verdictOf = (h: Harness, jobId: string) =>
    h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_VERDICT] }).find((event) => event.jobId === jobId);

  it('a READY round: every delivered lens job closes delivered → done, its debt answered by its own result, nothing carded and its findings kept', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const armed = armedOf(h);
    for (const lens of LENSES) answer(h, armed, lens, lens === 'stranger' ? [advisory] : []);

    const first = pass(h);
    expect(first.report).toMatchObject({ answered: 3, lensesClosed: 3, failed: 0 });
    expect(first.postIncident).not.toHaveBeenCalled();
    for (const lens of LENSES) {
      const jobId = jobOf(armed, lens);
      const job = h.ledger.getJob(jobId)!;
      expect(job.status, lens).toBe('done');
      // The lane release times a finished job's lane from this status change.
      expect(jobTerminalSince(h.ledger, job), lens).not.toBeNull();
      expect(h.ledger.findReportObligation(jobId), lens).toMatchObject({ state: 'settled', settlement: { kind: 'executed-action' } });
      expect(closedFor(h, jobId), lens).toMatchObject({
        review_id: armed.reviewId,
        round: 1,
        lens,
        ended: 'decided',
        evidence_kind: BRIEFING_REVIEW_VERDICT,
        result_seq: verdictOf(h, jobId)!.seq,
        obligation_id: null,
      });
    }
    // No lens output is lost: the result, findings included, is on its verdict event.
    expect(readVerdict(verdictOf(h, jobOf(armed, 'stranger'))!)?.findings).toEqual([advisory]);
    // Idempotent: nothing is left to close, and nothing is recorded twice.
    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect(closed(h)).toHaveLength(3);
  });

  it('a CHANGES-NEEDED round followed by a new commission: the old round\'s lens jobs close, one that never submitted included, and the new round\'s stay open', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const round1 = armedOf(h);
    answer(h, round1, 'stranger', [blocking()]);
    answer(h, round1, 'acceptance');
    // The verification lane ended its turn without submitting a result.
    deliver(h, jobOf(round1, 'verification'));
    // Gru fixes the briefing and re-commissions: round 2 is under review.
    await h.service.commission(commission(h, { tier: 'medium', briefing: REVISED }));
    const round2 = armedByRound(h, 2);
    answer(h, round2, 'stranger');
    start(h, jobOf(round2, 'acceptance'));

    const { report, postIncident } = pass(h);
    expect(report).toMatchObject({ lensesClosed: 3, failed: 0 });
    expect(postIncident).not.toHaveBeenCalled();
    for (const lens of LENSES) {
      expect(status(h, jobOf(round1, lens)), lens).toBe('done');
      expect(closedFor(h, jobOf(round1, lens)), lens).toMatchObject({ review_id: round1.reviewId, ended: 'decided' });
    }
    // The lens that never answered owed Gru a disposition; its ended round
    // supersedes it instead of carding it.
    expect(h.ledger.findReportObligation(jobOf(round1, 'verification'))).toMatchObject({
      state: 'closed',
      settlement: { kind: 'superseded' },
    });
    expect(closedFor(h, jobOf(round1, 'verification'))).toMatchObject({ result_seq: null });
    // The blocking finding is still on round 1's verdict event.
    expect(readVerdict(verdictOf(h, jobOf(round1, 'stranger'))!)?.findings).toEqual([blocking()]);
    // Round 2 is in progress: its delivered lens keeps its job (debt answered), the rest run on.
    expect(status(h, jobOf(round2, 'stranger'))).toBe('delivered');
    expect(h.ledger.findReportObligation(jobOf(round2, 'stranger'))?.state).toBe('settled');
    expect(status(h, jobOf(round2, 'acceptance'))).toBe('working');
    expect(closedFor(h, jobOf(round2, 'stranger'))).toBeUndefined();
  });

  it('a round superseded while pending: a revised briefing\'s commission closes the earlier round\'s answered lens jobs, a late answer too, and leaves a lens that never answered with Gru', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const round1 = armedOf(h);
    answer(h, round1, 'stranger');
    start(h, jobOf(round1, 'acceptance'));
    start(h, jobOf(round1, 'verification'));
    // Two lenses have not answered: the round is pending and nothing closes.
    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect(status(h, jobOf(round1, 'stranger'))).toBe('delivered');

    await h.service.commission(commission(h, { tier: 'medium', briefing: REVISED }));
    const round2 = armedByRound(h, 2) as ArmedReview;
    expect(pass(h).report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(round1, 'stranger'))).toBe('done');
    expect(closedFor(h, jobOf(round1, 'stranger'))).toMatchObject({
      review_id: round1.reviewId,
      ended: 'superseded',
      evidence_seq: round2.seq,
      evidence_kind: BRIEFING_REVIEW_ARMED,
    });
    // Lanes of the superseded round still in their turn are left to finish it.
    expect(status(h, jobOf(round1, 'acceptance'))).toBe('working');
    expect(status(h, jobOf(round1, 'verification'))).toBe('working');
    // The acceptance lens answers late: its result lands on round 1, and the
    // next pass closes the job.
    h.service.submitResult(resultFor(h, round1, { lens: 'acceptance', findings: [] }));
    deliver(h, jobOf(round1, 'acceptance'));
    // The verification lens delivers without a result: a later review does not
    // settle its debt, so it is carded to Gru as any unanswered report is.
    deliver(h, jobOf(round1, 'verification'));
    const later = pass(h);
    expect(later.report).toMatchObject({ answered: 1, lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(round1, 'acceptance'))).toBe('done');
    expect(status(h, jobOf(round1, 'verification'))).toBe('delivered');
    expect(h.ledger.findReportObligation(jobOf(round1, 'verification'))?.state).toBe('open');
    expect(later.cards).toEqual([cardKind(jobOf(round1, 'verification'))]);
    // The revised round's lens jobs were never touched.
    expect(closed(h).every((event) => (event.payload as { review_id?: string }).review_id === round1.reviewId)).toBe(true);
  });

  it('a different heist commissioned under the same title: the answered lens closes, the one that never answered stays with Gru until the review decides', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const refunds = armedOf(h);
    answer(h, refunds, 'stranger');
    deliver(h, jobOf(refunds, 'acceptance'));
    start(h, jobOf(refunds, 'verification'));
    // Another heist reuses the title in the same repository. A chain is keyed
    // by repository and title, so its review reads as a newer revision.
    await h.service.commission(commission(h, { tier: 'low', briefing: 'Heist: rename the payments module.\n- Keep every public export.' }));
    expect(armedByRound(h, 2).reviewId).not.toBe(refunds.reviewId);

    const first = pass(h);
    expect(first.report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(refunds, 'stranger'))).toBe('done');
    expect(closedFor(h, jobOf(refunds, 'stranger'))).toMatchObject({ review_id: refunds.reviewId, ended: 'superseded' });
    // The refunds review may still be live: the lens that never answered keeps
    // its debt, and Gru its card.
    expect(status(h, jobOf(refunds, 'acceptance'))).toBe('delivered');
    expect(h.ledger.findReportObligation(jobOf(refunds, 'acceptance'))?.state).toBe('open');
    expect(first.cards).toEqual([cardKind(jobOf(refunds, 'acceptance'))]);
    // Its result still lands and decides the review; the next pass closes it.
    h.service.submitResult(resultFor(h, refunds, { lens: 'acceptance', findings: [blocking()] }));
    const decided = pass(h);
    expect(decided.report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(refunds, 'acceptance'))).toBe('done');
    expect(closedFor(h, jobOf(refunds, 'acceptance'))).toMatchObject({ ended: 'decided' });
  });

  it('a tier raise after a newer review re-opens the older review: its lens jobs stay open until a review commissioned after the raise supersedes it', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const older = armedOf(h);
    answer(h, older, 'stranger');
    await h.service.commission(commission(h, { tier: 'medium', briefing: REVISED }));
    // Gru raises the older, still undecided review after the newer one exists.
    const raised = await h.service.commission(commission(h, { tier: 'high' }));
    expect(raised.body).toMatchObject({ reviewId: older.reviewId, upgraded: true, generation: 2 });
    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect(status(h, jobOf(older, 'stranger'))).toBe('delivered');

    // A review commissioned after the raise supersedes it.
    await h.service.commission(commission(h, { tier: 'medium', briefing: `${REVISED}\n- One more revision.` }));
    const third = armedByRound(h, 3) as ArmedReview;
    expect(pass(h).report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(older, 'stranger'))).toBe('done');
    expect(closedFor(h, jobOf(older, 'stranger'))).toMatchObject({ ended: 'superseded', evidence_seq: third.seq });
  });

  it('a push-back ends a pending round: its delivered lens jobs close', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const armed = armedOf(h);
    answer(h, armed, 'stranger');
    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect(status(h, jobOf(armed, 'stranger'))).toBe('delivered');

    h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armed.briefingSha256,
      reason: 'Owner ruled the refunds shape in the consult; ship it as written.',
      by: 'gru',
    });
    const pushback = h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_PUSHBACK] })[0]!;
    expect(pass(h).report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(armed, 'stranger'))).toBe('done');
    expect(closedFor(h, jobOf(armed, 'stranger'))).toMatchObject({
      ended: 'pushed-back',
      evidence_seq: pushback.seq,
      evidence_kind: BRIEFING_REVIEW_PUSHBACK,
    });
  });

  it('a push-back followed by a tier raise: the answered lens closes, the one that never answered stays with Gru, and the raised round runs on until its verdict', async () => {
    const h = harness();
    await h.service.commission(commission(h, { tier: 'medium' }));
    const armed = armedOf(h);
    answer(h, armed, 'stranger');
    deliver(h, jobOf(armed, 'acceptance'));
    start(h, jobOf(armed, 'verification'));
    h.service.pushback({
      repoPath: h.repo.path,
      briefingSha256: armed.briefingSha256,
      reason: 'Owner ruled the refunds shape in the consult; ship it as written.',
      by: 'gru',
    });
    const pushedBack = pass(h);
    expect(pushedBack.report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect(status(h, jobOf(armed, 'stranger'))).toBe('done');
    expect(status(h, jobOf(armed, 'acceptance'))).toBe('delivered');
    expect(h.ledger.findReportObligation(jobOf(armed, 'acceptance'))?.state).toBe('open');
    expect(pushedBack.cards).toEqual([cardKind(jobOf(armed, 'acceptance'))]);

    // Gru raises the tier: the push-back named generation 1, so the review is live again.
    const raised = await h.service.commission(commission(h, { tier: 'high' }));
    expect(raised.body).toMatchObject({ upgraded: true, generation: 2 });
    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect(status(h, jobOf(armed, 'acceptance'))).toBe('delivered');

    // The raised round answers (acceptance on a follow-up turn); its verdict
    // closes every lens job left.
    const generation2 = armedOf(h);
    for (const lens of ['acceptance', 'verification', 'repo', 'scope']) answer(h, generation2, lens);
    const decided = pass(h);
    expect(decided.report).toMatchObject({ lensesClosed: 4, failed: 0 });
    for (const lens of ['acceptance', 'verification', 'repo', 'scope']) {
      expect(status(h, jobOf(armed, lens)), lens).toBe('done');
      expect(closedFor(h, jobOf(armed, lens)), lens).toMatchObject({ ended: 'decided' });
    }
  });

  it('backfill: lens jobs of rounds that ended before this rule existed, their debts long answered, close on the next passes through the paged cursor', async () => {
    const h = harness();
    const jobs: string[] = [];
    for (const n of [1, 2, 3]) {
      await h.service.commission(commission(h, { title: `Refunds endpoint ${String(n)}`, briefing: `${BRIEFING}\n- Revision ${String(n)}.` }));
      const armed = armedOf(h);
      const jobId = jobOf(armed, 'stranger');
      answer(h, armed, 'stranger');
      // What an older build left behind: the debt answered from the accepted
      // result and the job still delivered.
      h.ledger.settleObligation({
        obligationId: h.ledger.findReportObligation(jobId)!.id,
        settlement: {
          kind: 'executed-action',
          action: BRIEFING_REVIEW_OBLIGATION_ACTION,
          evidenceEventSeq: verdictOf(h, jobId)!.seq,
          evidenceEventKind: BRIEFING_REVIEW_VERDICT,
        },
      });
      jobs.push(jobId);
    }
    expect(jobs.map((jobId) => status(h, jobId))).toEqual(['delivered', 'delivered', 'delivered']);
    // One row a pass: the durable cursor walks every one of them.
    for (let index = 0; index < jobs.length; index += 1) {
      expect(pass(h, { pageSize: 1, maxPages: 1 }).report).toMatchObject({ answered: 0, lensesClosed: 1, failed: 0 });
    }
    expect(jobs.map((jobId) => status(h, jobId))).toEqual(['done', 'done', 'done']);
    expect(jobs.map((jobId) => (closedFor(h, jobId) as { ended?: string } | undefined)?.ended)).toEqual(['decided', 'decided', 'decided']);
  });

  it('a round in progress is left alone until its verdict lands; then a lens under live directive control stays open, and so does a job made under an armed lens\'s id without the review markers', async () => {
    const h = harness();
    // Created before the commission, under the id the verification lens is
    // about to be armed with, and carrying no review markers: the id alone
    // must never bind it.
    const { reviewId } = briefingReviewIdentity({ briefing: BRIEFING, repoPath: h.repo.path, title: 'Refunds endpoint', tier: 'medium' });
    const borrowed = lensJobId(reviewId, 'verification');
    h.ledger.addJob({ id: borrowed, repo: 'refunds-api', title: 'Not a lens', briefing: 'An ordinary investigation that predates the review.', deliverable: 'investigation' });
    await h.service.commission(commission(h, { tier: 'medium' }));
    const armed = armedOf(h);
    expect(armed.reviewId).toBe(reviewId);
    expect(armed.lenses).toContain('verification');
    expect(h.dispatchedJobIds).not.toContain(borrowed);
    answer(h, armed, 'stranger');
    start(h, jobOf(armed, 'acceptance'));
    deliver(h, borrowed);

    expect(pass(h).report).toMatchObject({ lensesClosed: 0, failed: 0 });
    expect([status(h, jobOf(armed, 'stranger')), status(h, jobOf(armed, 'acceptance')), status(h, borrowed)])
      .toEqual(['delivered', 'working', 'delivered']);
    expect(closed(h)).toHaveLength(0);
    // The ledger refuses to retire a lens job that has not delivered.
    expect(() => h.ledger.retireDeliveredReport({
      jobId: jobOf(armed, 'acceptance'),
      reason: 'not yet',
      event: { kind: BRIEFING_REVIEW_LENS_CLOSED, payload: {} },
    })).toThrow(/only a DELIVERED report is retired/u);

    // A follow-up is live on the stranger lane when acceptance's
    // CHANGES-NEEDED decides the round.
    h.ledger.beginDirectiveIntent({ jobId: jobOf(armed, 'stranger'), requestId: 'live-follow-up', directive: 'say more about the empty case', holder: 'fixture' });
    h.service.submitResult(result(h, { lens: 'acceptance', findings: [blocking()] }));
    deliver(h, jobOf(armed, 'acceptance'));
    const decided = pass(h);
    expect(decided.report).toMatchObject({ lensesClosed: 1, failed: 0 });
    expect([status(h, jobOf(armed, 'stranger')), status(h, jobOf(armed, 'acceptance')), status(h, borrowed)])
      .toEqual(['delivered', 'done', 'delivered']);
    expect(closedFor(h, borrowed)).toBeUndefined();
    // The decided round's id did not bind it: its debt reaches Gru like any report's.
    expect(decided.cards).toEqual([cardKind(borrowed)]);
  });
});

describe('Nefario briefing review — refusal vocabulary', () => {
  it('is a named error with the status that says what to fix', () => {
    const error = new BriefingReviewError('briefing_review_not_hosted', 'not hosted', 503);
    expect(error).toMatchObject({ name: 'BriefingReviewError', code: 'briefing_review_not_hosted', status: 503 });
    expect(error.message).toBe('not hosted');
  });
});

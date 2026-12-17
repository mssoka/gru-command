import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { BoardEngine } from '../src/board/engine.js';
import { BlankProvenanceCredentialError, LedgerApi, NotificationDecisionRefusal } from '../src/ledger/api.js';
import { ownerDecisionFixture } from './helpers/owner-decision-fixture.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  parseNotificationDecision,
  parseStoredNotificationDecision,
  serializeNotificationDecision,
  type NotificationDecision,
} from '../src/ledger/notification-decision.js';
import {
  DECISION_REQUIRED_KINDS,
  OWNER_ALLOWED_PREFIXES,
  OWNER_REQUIRED_KINDS,
  OWNER_REQUIRED_PREFIXES,
  ownerAttentionFor,
  producerFollowsDecisionThrough,
  requiresTypedDecision,
  resolveNotificationRouting,
} from '../src/notifications/attention.js';
import { PRODUCER_WITHDRAWABLE_KINDS, PRODUCER_WITHDRAWABLE_PREFIXES, producerWithdrawable } from '../src/ledger/notification-decision.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { hasForbiddenControlChars, WITHDRAWAL_ROUTE_KIND, withdrawalVerdict } from '../src/notifications/withdrawal.js';
import { assertOwnerFacingText, isRefusedReasonCharacter, OWNER_NOTHING_DEFAULT, ownerNoticeGuidance } from '../src/notifications/owner-language.js';
import { reconcileLegacyOwnerAttention } from '../src/notifications/legacy-owner.js';

/** Test callers run in-process, with no paired credential. */
const INTERNAL = { credential: 'internal', declaredActor: null } as const;

/**
 * Owner release 2026-10-11: the responsibility chain
 * (Silas → Gru → owner), the typed owner-decision record, and the
 * backwards-compatible legacy re-triage. These tests pin the routing
 * matrix, the decision side-effect boundary and the honest handling of
 * legacy/unknown rows.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-owner-decisions-'));
  cleanupDirs.push(dir);
  return dir;
}

function boot(): { api: LedgerApi; db: LedgerDb; bus: EventBus; center: NotificationCenter; needsOwner: string[]; actionRequired: string[] } {
  const db = new LedgerDb(tmpDir());
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  const needsOwner: string[] = [];
  const actionRequired: string[] = [];
  const center = new NotificationCenter({
    ledger: api,
    bus,
    onNeedsOwner: (row) => needsOwner.push(row.id),
    onActionRequired: (row) => actionRequired.push(row.id),
  });
  return { api, db, bus, center, needsOwner, actionRequired };
}

const decision = ownerDecisionFixture;

describe('owner attention registry (Silas → Gru → owner)', () => {
  it('classifies registered owner kinds, allowed kinds and machine/unknown kinds', () => {
    for (const kind of [
      'lessons.proposal',
      'lessons.proposal-conflict',
      'gru.owner-escalation',
      'port-squat',
      'roll-port-squat',
      'worktree-sweep-paused',
      'gru.wake-blocked.n1',
      'gru.wake-blocked-mailbox.incident',
      'gru.wake-failed-escalation.job1',
    ]) {
      expect(ownerAttentionFor(kind), kind).toBe('owner-required');
    }
    expect(ownerAttentionFor('decisions.degraded.credential_missing')).toBe('owner-allowed');
    expect(ownerAttentionFor('decisions.enforce-gate.triage')).toBe('owner-required');
    for (const kind of [
      'supervision.breaker',
      'supervision.provider-wall.agent1.authentication_wall',
      'supervision.turn-orphaned.agent1',
      'silas.directive-unreconciled.req1',
      'provider.false-recovery.route',
      'job.status',
      'test.unregistered',
    ]) {
      expect(ownerAttentionFor(kind), kind).toBe('owner-forbidden');
    }
    expect(requiresTypedDecision('gru.owner-escalation')).toBe(true);
    expect(requiresTypedDecision('port-squat')).toBe(false);
    // #506: producer services execute these recorded choices themselves, so
    // their decided cards must not wake Gru into a duplicate operation.
    for (const kind of [
      'vector.raid-proposal',
      'vector.fix-proposal',
      'onboarding.proposal',
      'worktree.preserve-expiry',
      'worktree.repo-mismatch',
      'disk.reclaim-proposal',
      'worktree-sweep-paused:lane-1:3',
    ]) {
      expect(producerFollowsDecisionThrough(kind), kind).toBe(true);
    }
    for (const kind of ['gru.owner-escalation', 'lessons.proposal', 'test.unregistered']) {
      expect(producerFollowsDecisionThrough(kind), kind).toBe(false);
    }
  });

  it('resolves routing: owner-required forces owner, machine requests downgrade to Gru, ordinary requests pass through', () => {
    expect(resolveNotificationRouting('port-squat', 'action-required')).toEqual({ routing: 'needs-owner', overridden: true });
    expect(resolveNotificationRouting('lessons.proposal', 'fyi')).toEqual({ routing: 'needs-owner', overridden: true });
    expect(resolveNotificationRouting('decisions.degraded.timeout', 'needs-owner')).toEqual({ routing: 'needs-owner', overridden: false });
    expect(resolveNotificationRouting('decisions.degraded.timeout', 'fyi')).toEqual({ routing: 'fyi', overridden: false });
    expect(resolveNotificationRouting('supervision.breaker', 'needs-owner')).toEqual({ routing: 'action-required', overridden: true });
    expect(resolveNotificationRouting('test.unregistered', 'needs-owner')).toEqual({ routing: 'action-required', overridden: true });
    expect(resolveNotificationRouting('test.unregistered', 'action-required')).toEqual({ routing: 'action-required', overridden: false });
    expect(resolveNotificationRouting('test.unregistered', 'fyi')).toEqual({ routing: 'fyi', overridden: false });
  });

  it('refuses a bare owner escalation: typed reserved-decision metadata is required', () => {
    const rig = boot();
    expect(() =>
      rig.center.post({ kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Coordination note', detail: 'ops work' }),
    ).toThrow(/typed decision metadata/);
    expect(rig.needsOwner).toEqual([]);
  });

  it('records the typed decision on a Gru escalation and rings the owner exactly once', () => {
    const rig = boot();
    const row = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'Evidence: manifest.json, sha a40…',
      decision: decision(),
    });
    expect(row.routing).toBe('needs-owner');
    expect(row.decision).toMatchObject({ reservedClass: 'scope-design', options: expect.any(Array) });
    expect(rig.needsOwner).toEqual([row.id]);
    expect(rig.actionRequired).toEqual([]);
  });
});

describe('typed decision validation', () => {
  it('rejects malformed shapes with actionable messages', () => {
    expect(() => parseNotificationDecision(undefined)).toThrow(/decision must be an object/);
    expect(() => parseNotificationDecision({ ...decision(), question: '' })).toThrow(/question must not be blank/);
    expect(() => parseNotificationDecision({ ...decision(), reservedClass: 'anything' })).toThrow(/reservedClass must be one of/);
    expect(() => parseNotificationDecision({ ...decision(), whyNotDelegable: undefined })).toThrow(/whyNotDelegable/);
    expect(() => parseNotificationDecision({ ...decision(), options: [] })).toThrow(/at least one option/);
    expect(() =>
      parseNotificationDecision({
        ...decision(),
        options: [
          { id: 'same', label: 'A', consequence: 'a' },
          { id: 'same', label: 'B', consequence: 'b' },
        ],
      }),
    ).toThrow(/duplicated/);
    expect(() => parseNotificationDecision({ ...decision(), options: [{ id: 'Bad ID', label: 'A', consequence: 'a' }] })).toThrow(/lowercase slug/);
    expect(() => parseNotificationDecision({ ...decision(), options: new Array(5).fill(0).map((_, i) => ({ id: `o${i}`, label: 'A', consequence: 'a' })) })).toThrow(/at most 4/);
    expect(() => parseNotificationDecision({ ...decision(), question: 'x'.repeat(301) })).toThrow(/at most 300/);
  });

  it('allows a discussion-only decision (no safe one-click option)', () => {
    const parsed = parseNotificationDecision({ ...decision(), options: [], discussion: true });
    expect(parsed.discussion).toBe(true);
    expect(parsed.options).toEqual([]);
  });

  it('a recommended option names one of the decision’s own options and travels with the decision', () => {
    const marked = parseNotificationDecision({ ...decision(), recommendedOption: 'approve' });
    expect(marked.recommendedOption).toBe('approve');
    // It survives storage, and it is part of what the browser displayed: a
    // decision that gains, loses or moves its mark is a different decision.
    expect(parseStoredNotificationDecision(serializeNotificationDecision(marked))).toEqual(marked);
    const plain = parseNotificationDecision(decision());
    expect(serializeNotificationDecision(marked)).not.toBe(serializeNotificationDecision(plain));
    expect(serializeNotificationDecision(marked)).not.toBe(
      serializeNotificationDecision(parseNotificationDecision({ ...decision(), recommendedOption: 'keep' })),
    );
    // Unmarked, the field is absent — a row written before the field existed
    // reads and compares exactly as it did.
    expect('recommendedOption' in plain).toBe(false);
    expect(parseNotificationDecision({ ...decision(), recommendedOption: null })).toEqual(plain);
    expect(parseNotificationDecision({ ...decision(), recommendedOption: '  ' })).toEqual(plain);
    // A mark that names nothing, is not text, or has no stated reason is a
    // producer bug, refused loudly.
    expect(() => parseNotificationDecision({ ...decision(), recommendedOption: 'first' })).toThrow(
      /recommendedOption "first" is not one of this decision's option ids \(approve, keep\)/,
    );
    expect(() => parseNotificationDecision({ ...decision(), recommendedOption: 7 })).toThrow(/recommendedOption must be a string or null/);
    expect(() => parseNotificationDecision({ ...decision(), recommendation: null, recommendedOption: 'approve' })).toThrow(
      /recommendedOption needs decision\.recommendation/,
    );
    expect(() =>
      parseNotificationDecision({ ...decision(), options: [], discussion: true, recommendedOption: 'approve' }),
    ).toThrow(/is not one of this decision's option ids \(it has none\)/);
  });

  it('round-trips through storage and reads corrupt columns as no decision', () => {
    const parsed = parseNotificationDecision(decision());
    expect(parseStoredNotificationDecision(serializeNotificationDecision(parsed))).toEqual(parsed);
    expect(parseStoredNotificationDecision(null)).toBeNull();
    expect(parseStoredNotificationDecision('')).toBeNull();
    expect(parseStoredNotificationDecision('{not json')).toBeNull();
    expect(parseStoredNotificationDecision('{"question":"x"}')).toBeNull();
  });

  it('a decision link is optional, https-only, bounded and round-trips through storage', () => {
    const plain = parseNotificationDecision(decision());
    expect('link' in plain).toBe(false);
    expect(parseNotificationDecision({ ...decision(), link: null })).toEqual(plain);
    expect(parseNotificationDecision({ ...decision(), link: undefined })).toEqual(plain);
    const linked = parseNotificationDecision({
      ...decision(),
      link: { url: 'https://github.com/example/demo/pull/7', label: '  Open the payment pull request  ' },
    });
    expect(linked.link).toEqual({ url: 'https://github.com/example/demo/pull/7', label: 'Open the payment pull request' });
    const maxLabel = 'x'.repeat(120);
    expect(
      parseNotificationDecision({ ...decision(), link: { url: 'https://github.com/example/demo/pull/7', label: maxLabel } }).link,
    ).toEqual({ url: 'https://github.com/example/demo/pull/7', label: maxLabel });
    expect(parseStoredNotificationDecision(serializeNotificationDecision(linked))).toEqual(linked);
    expect(serializeNotificationDecision(linked)).not.toBe(serializeNotificationDecision(plain));
    // A stored link the boundary would refuse is dropped on read, never
    // costing the owner the question itself.
    expect(
      parseStoredNotificationDecision(
        JSON.stringify({ ...decision(), link: { url: 'http://example.test/pr/7', label: 'Open it' } }),
      ),
    ).toEqual(plain);
  });

  it('a decision link refuses unsafe URLs, blank or malformed labels and malformed shapes', () => {
    const withLink = (link: unknown): NotificationDecision =>
      parseNotificationDecision({ ...decision(), link });
    for (const url of [
      '',
      '   ',
      'not a url',
      'http://github.com/example/demo/pull/7',
      'ftp://example.test/pr/7',
      'javascript:alert(1)',
      'https://user:pass@example.test/pr/7',
      'https://user@example.test/pr/7',
      'https://example.test:8443/pr/7',
      'https://example.test/a b',
      'https://example.test/a\nb',
      'https://example.test/a\tb',
      'https://example.test/\u0000',
      ' https://example.test/pr/7 ',
    ]) {
      expect(() => withLink({ url, label: 'Open the pull request' }), url).toThrow(/decision\.link\.url/u);
    }
    expect(() => withLink({ url: 'http://example.test/pr/7', label: 'Open the pull request' })).toThrow(/must use https/u);
    expect(() => withLink({ url: 'https://user:pass@example.test/pr/7', label: 'Open the pull request' })).toThrow(
      /credentials/u,
    );
    expect(() => withLink({ url: 'https://user@example.test/pr/7', label: 'Open the pull request' })).toThrow(
      /credentials/u,
    );
    expect(() => withLink({ url: 'https://example.test:8443/pr/7', label: 'Open the pull request' })).toThrow(
      /alternate port/u,
    );
    for (const link of [7, 'https://example.test/pr/7', []]) {
      expect(() => withLink(link), JSON.stringify(link)).toThrow(/decision\.link must be an object/);
    }
    for (const link of [{ url: 'https://example.test/pr/7' }, { label: 'Open it' }, { url: 7, label: 'Open it' }]) {
      expect(() => withLink(link), JSON.stringify(link)).toThrow(/decision\.link/u);
    }
    for (const label of [
      '',
      '   ',
      '\u200b',
      '\u0301',
      'Open\u200bPR',
      'Open\u202ePR',
      'Open\tPR',
      'Open\nPR',
      'Open\u0007PR',
      'x'.repeat(121),
      7,
    ]) {
      expect(() => withLink({ url: 'https://example.test/pr/7', label }), JSON.stringify(label)).toThrow(
        /decision\.link\.label/u,
      );
    }
  });

  it('a decision link label is owner-facing text: the write boundary refuses internal vocabulary and stores nothing', () => {
    const rig = boot();
    expect(() =>
      rig.center.post({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Approve the external merge?',
        detail: 'evidence',
        decision: decision({
          reservedClass: 'merge',
          link: { url: 'https://github.com/example/demo/pull/7', label: 'Open the breaker page' },
        }),
      }),
    ).toThrow(/internal vocabulary/u);
    expect(rig.api.listNotifications({ limit: 10 })).toHaveLength(0);
  });
});

describe('write-boundary decision validation (center, not just the helper)', () => {
  it('rejects a malformed decision through post and openIncident with no row stored', () => {
    const rig = boot();
    const malformed = { ...decision(), reservedClass: 'anything' } as unknown as NotificationDecision;
    expect(() =>
      rig.center.post({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Bad escalation',
        detail: 'evidence',
        decision: malformed,
      }),
    ).toThrow(/reservedClass must be one of/);
    expect(() =>
      rig.center.openIncident({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Bad escalation',
        detail: 'evidence',
        dedupe: 'unacked',
        decision: malformed,
      }),
    ).toThrow(/reservedClass must be one of/);
    // A non-boolean discussion is the other malformed shape the boundary
    // must refuse before anything durable exists.
    expect(() =>
      rig.center.post({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Bad escalation',
        detail: 'evidence',
        decision: { ...decision(), discussion: 'yes' } as unknown as NotificationDecision,
      }),
    ).toThrow(/discussion must be a boolean/);
    expect(rig.api.listNotifications({ limit: 10 })).toHaveLength(0);
  });
});

describe('the owner-language boundary covers every write of owner-facing text (#570)', () => {
  /** A row seeded before the standard, so an update/adoption path is exercised
   * against a row the boundary did not create. */
  function seedOwnerRow(rig: ReturnType<typeof boot>, decisionValue: NotificationDecision | null): string {
    return rig.api.recordNotification({
      id: 'owner-language-seed',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'Evidence lives here.',
      ...(decisionValue !== null ? { decision: decisionValue } : {}),
    }).id;
  }

  it('openIncident refuses the same copy post does, and stores nothing', () => {
    const rig = boot();
    expect(() =>
      rig.center.openIncident({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Approve the slim contract?',
        detail: 'evidence',
        dedupe: 'unacked',
        decision: decision({ question: 'Gru breaker is open; authorized re-arm required' }),
      }),
    ).toThrow(/internal vocabulary/u);
    expect(rig.api.listNotifications({ limit: 10 })).toHaveLength(0);
  });

  it('every registered owner kind that can post a notice has its guidance pinned by the registry', () => {
    const noticeKinds = [
      ...OWNER_REQUIRED_KINDS.filter((kind) => !DECISION_REQUIRED_KINDS.includes(kind)),
      ...OWNER_REQUIRED_PREFIXES.map((prefix) => `${prefix}example`),
      ...OWNER_ALLOWED_PREFIXES.map((prefix) => `${prefix}example`),
    ];
    for (const kind of noticeKinds) {
      expect(ownerNoticeGuidance(kind), kind).not.toBeNull();
    }
  });

  it('attachDecisionOptions settles a pre-upgrade discussion row by validating only the incoming options', () => {
    const rig = boot();
    const legacy: NotificationDecision = {
      question: 'Which plan should continue?',
      context: 'Talked through in chat.',
      recommendation: null,
      reservedClass: 'scope-design',
      whyNotDelegable: 'Only the owner may select the plan.',
      options: [],
      discussion: true,
    };
    const id = rig.api.recordNotification({
      id: 'legacy-discussion',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Which plan should continue?',
      detail: 'Talked through in chat.',
      decision: legacy,
    }).id;
    expect(() =>
      rig.center.attachDecisionOptions(id, [{ id: 'go', label: 'Go', consequence: 'Gru re-arms the lane.' }], 'gru'),
    ).toThrow(/internal vocabulary/u);
    const attached = rig.center.attachDecisionOptions(
      id,
      [{ id: 'go', label: 'Go ahead', consequence: 'Gru starts the agreed work and reports back.' }],
      'gru',
    );
    expect(attached?.decision?.options.map((option) => option.id)).toEqual(['go']);
  });

  it('attachDecisionOptions refuses agreed options written as machinery, and attaches plain ones', () => {
    const rig = boot();
    const id = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Which shape should continue?',
      detail: 'Talked through in chat.',
      // The documented default is honest here: no answer changes nothing, and
      // the request stays open. The boundary accepts it (it is owner language).
      decision: decision({ options: [], discussion: true, ifNothing: OWNER_NOTHING_DEFAULT }),
    }).id;
    expect(() =>
      rig.center.attachDecisionOptions(id, [{ id: 'go', label: 'Go', consequence: 'Gru re-arms the lane.' }], 'gru'),
    ).toThrow(/internal vocabulary/u);
    expect(rig.api.getNotification(id)?.decision?.options).toEqual([]);
    const attached = rig.center.attachDecisionOptions(
      id,
      [{ id: 'go', label: 'Go ahead', consequence: 'Gru starts the agreed work and reports back.' }],
      'gru',
    );
    expect(attached?.decision?.options.map((option) => option.id)).toEqual(['go']);
  });

  it('adoptLegacyDecision refuses a decision that breaks the standard, and adopts a plain one', () => {
    const rig = boot();
    const id = seedOwnerRow(rig, null);
    expect(() => rig.center.adoptLegacyDecision(id, decision({ context: 'See /srv/gru/state/run.json.' }), INTERNAL)).toThrow(/detail/u);
    expect(rig.api.getNotification(id)?.decision).toBeNull();
    const adopted = rig.center.adoptLegacyDecision(id, decision(), INTERNAL);
    expect(adopted?.decision?.question).toBe('Approve the slim contract?');
  });

  it('adoptLegacyDecision checks the incoming decision, not a stored title that predates the standard', () => {
    const rig = boot();
    // The title was written before this rule existed and is never rewritten by
    // the adoption; refusing it would make every affected replay unreachable.
    const id = rig.api.recordNotification({
      id: 'legacy-title',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Parked job job-7f3: producer stop is unproven',
      detail: 'Evidence lives here.',
    }).id;
    const adopted = rig.center.adoptLegacyDecision(id, decision(), INTERNAL);
    expect(adopted?.decision?.question).toBe('Approve the slim contract?');
    expect(adopted?.title).toBe('Parked job job-7f3: producer stop is unproven');
  });

  it('updateNotificationDetail refuses a refreshed machine title on an owner row, and leaves detail verbatim', () => {
    const rig = boot();
    const id = seedOwnerRow(rig, decision());
    expect(() => rig.api.updateNotificationDetail(id, 'new evidence', 'Parked job job-7f3: producer stop is unproven')).toThrow(/internal job id/u);
    expect(rig.api.getNotification(id)?.title).toBe('Approve the slim contract?');
    // The evidence slot is never checked: the same text is fine in `detail`.
    const refreshed = rig.api.updateNotificationDetail(id, 'the stop for job-7f3 is unproven (pid 12)', 'Approve the slim contract?');
    expect(refreshed?.detail).toBe('the stop for job-7f3 is unproven (pid 12)');
    // A machine row's own title is its producer's business, not the owner's.
    const machine = rig.api.recordNotification({ id: 'machine', kind: 'supervision.breaker', routing: 'action-required', severity: 'error', title: 'slow', detail: 'd' });
    expect(rig.api.updateNotificationDetail(machine.id, 'd2', 'Breaker tripped on lane-1')?.title).toBe('Breaker tripped on lane-1');
  });

  it('matches whole words and allows the subjects a plain sentence needs', () => {
    const passes = (text: string): boolean => {
      try {
        assertOwnerFacingText('probe', text);
        return true;
      } catch {
        return false;
      }
    };
    // Repo slugs, PR/MR numbers, durations and versions are the subject, not noise.
    for (const text of ['Open mssoka/gru-command.', 'PR256 and MR 12 are ready.', 'GC asks again in 30 days.', 'It frees about 4.0 GB of a 30 GB budget.', 'Version 1.0.2 is running.']) {
      expect(passes(text), text).toBe(true);
    }
    // Whole words only: a longer word that merely contains one is untouched.
    expect(passes('The plane and the gateway are late.')).toBe(true);
    for (const text of ['unblock lane 7', 'the heist is queued', 'check the /srv/gru/state folder', 'refs/heads/main moved', 'sha256 differs', 'Error: boom', '[worktrees] reclaim_mode = "proposed"', 'MANIFEST_PATH is missing']) {
      expect(passes(text), text).toBe(false);
    }
    // The plural is the same internal word, not a different one.
    for (const text of ['Two lanes were re-run.', 'The heists are queued.', 'Two breakers tripped.', 'Both gates failed.', 'Three dispatches are waiting.']) {
      expect(passes(text), text).toBe(false);
    }
  });
});

describe('the recommended option at the write boundary and at the choice', () => {
  const post = (rig: ReturnType<typeof boot>, value: NotificationDecision): string =>
    rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'evidence',
      decision: value,
    }).id;

  it('a no-preference decision marks no option; a recommendation may mark one, and the row keeps it', () => {
    const rig = boot();
    expect(() =>
      post(rig, decision({ recommendation: 'No recommendation — either choice is fine, because both are safe.', recommendedOption: 'approve' })),
    ).toThrow(/decision\.recommendedOption: a "No recommendation" decision marks no option \(it names "approve"\)/);
    expect(rig.api.listNotifications({ limit: 10 })).toHaveLength(0);
    const id = post(rig, decision({ recommendedOption: 'approve' }));
    expect(rig.api.getNotification(id)?.decision?.recommendedOption).toBe('approve');
  });

  it('the choice is checked against the decision the browser displayed, mark included', () => {
    const rig = boot();
    const id = post(rig, decision({ recommendedOption: 'approve' }));
    // The decision route parses what the browser echoes before comparing
    // it, exactly as here. A browser that displayed the card without its
    // mark (or with another one) did not display this decision.
    const echoed = (value: NotificationDecision): NotificationDecision => parseNotificationDecision(value);
    for (const stale of [echoed(decision()), echoed(decision({ recommendedOption: 'keep' }))]) {
      let refusal: unknown = null;
      try {
        rig.api.recordNotificationDecision(id, 'keep', 'web', stale);
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(NotificationDecisionRefusal);
      expect((refusal as NotificationDecisionRefusal).code).toBe('decision_changed');
    }
    expect(rig.api.getNotification(id)?.decidedAt).toBeNull();
    // The owner is free to choose the option Gru did not pick.
    const recorded = rig.api.recordNotificationDecision(id, 'keep', 'web', echoed(decision({ recommendedOption: 'approve' })));
    expect(recorded).toMatchObject({ decidedOption: 'keep', decidedBy: 'web' });
  });
});

describe('recordNotificationDecision — the side-effect boundary', () => {
  function seedDecision(rig: ReturnType<typeof boot>): string {
    return rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'evidence',
      decision: decision(),
    }).id;
  }

  it('records the option durably, emits one audit event, and never acks or resolves the row', () => {
    const rig = boot();
    const id = seedDecision(rig);
    const recorded = rig.center.decide(id, 'approve', 'web');
    expect(recorded).toMatchObject({ decidedOption: 'approve', decidedBy: 'web', ackedAt: null, resolvedAt: null });
    expect(recorded?.decidedAt).not.toBeNull();
    const events = rig.api
      .listEvents({ limit: 100 })
      .filter((event) => event.kind === 'notification.decision' && (event.payload as { id?: string }).id === id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ optionId: 'approve', by: 'web' });
  });

  it('is idempotent for the same option and refuses a different one (a decision is never silently replaced)', () => {
    const rig = boot();
    const id = seedDecision(rig);
    rig.center.decide(id, 'approve', 'web');
    const replay = rig.center.decide(id, 'approve', 'web');
    expect(replay?.decidedOption).toBe('approve');
    const decisionEvents = rig.api
      .listEvents({ limit: 100 })
      .filter((event) => event.kind === 'notification.decision' && (event.payload as { id?: string }).id === id);
    expect(decisionEvents).toHaveLength(1);
    expect(() => rig.center.decide(id, 'keep', 'web')).toThrow(NotificationDecisionRefusal);
    try {
      rig.center.decide(id, 'keep', 'web');
      expect.unreachable();
    } catch (error) {
      expect((error as NotificationDecisionRefusal).code).toBe('decision_recorded');
    }
    expect(rig.api.getNotification(id)?.decidedOption).toBe('approve');
  });

  it('refuses unknown options, machine rows, no-decision rows and resolved rows with typed codes', () => {
    const rig = boot();
    const id = seedDecision(rig);
    const codeOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (error) {
        if (error instanceof NotificationDecisionRefusal) return error.code;
        throw error;
      }
      return 'no-error';
    };
    expect(codeOf(() => rig.center.decide(id, 'nope', 'web'))).toBe('unknown_option');
    const machine = rig.center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Breaker' });
    expect(machine.routing).toBe('action-required');
    expect(codeOf(() => rig.center.decide(machine.id, 'approve', 'web'))).toBe('not_owner_decision');
    const notice = rig.center.post({ kind: 'port-squat', routing: 'needs-owner', severity: 'error', title: 'Squat' });
    expect(codeOf(() => rig.center.decide(notice.id, 'approve', 'web'))).toBe('no_decision');
    rig.center.decide(id, 'approve', 'web');
    rig.api.resolveNotificationById(id, 'producer');
    expect(rig.center.decide(id, 'approve', 'web')).toMatchObject({
      decidedOption: 'approve',
      resolvedBy: 'producer',
    });
    expect(codeOf(() => rig.center.decide(id, 'keep', 'web'))).toBe('decision_recorded');
    const unresolvedDecision = seedDecision(rig);
    expect(codeOf(() => rig.api.resolveNotificationById(unresolvedDecision, 'producer'))).toBe('undecided');
    expect(rig.api.getNotification(unresolvedDecision)).toMatchObject({ resolvedAt: null, decidedAt: null });
    expect(rig.center.decide(unresolvedDecision, 'approve', 'web')).toMatchObject({
      decidedOption: 'approve',
      resolvedAt: null,
    });
    expect(rig.center.decide('missing', 'approve', 'web')).toBeNull();
  });

  it('generic, id-prefix and exact-kind resolution treat both decided fields as answered', () => {
    const prefixRig = boot();
    const unanswered = seedDecision(prefixRig);
    const partialOption = seedDecision(prefixRig);
    prefixRig.db.handle.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(partialOption);
    const partialTime = seedDecision(prefixRig);
    prefixRig.db.handle.prepare("UPDATE notifications SET decided_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(partialTime);
    // Both partial shapes are decided, so the generic producer path may close
    // them; the unanswered typed decision stays open.
    expect(prefixRig.api.resolveNotificationsByKindPrefix('gru.owner-escalation', 'producer').map((row) => row.id).sort())
      .toEqual([partialOption, partialTime].sort());
    expect(prefixRig.api.getNotification(unanswered)).toMatchObject({ resolvedAt: null, decidedAt: null, decidedOption: null });

    const idRig = boot();
    const idPartial = seedDecision(idRig);
    idRig.db.handle.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(idPartial);
    expect(idRig.api.resolveNotificationsByIdPrefix(idPartial, 'producer').map((row) => row.id)).toEqual([idPartial]);

    const exactRig = boot();
    const exactUnanswered = seedDecision(exactRig);
    const exactPartial = seedDecision(exactRig);
    exactRig.db.handle.prepare("UPDATE notifications SET decided_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(exactPartial);
    expect(exactRig.api.resolveNotificationsByExactKind('gru.owner-escalation', 'producer').map((row) => row.id)).toEqual([exactPartial]);
    expect(exactRig.api.getNotification(exactUnanswered)).toMatchObject({ resolvedAt: null, decidedAt: null, decidedOption: null });
  });
});

describe('the result a follow-through closes an owner card with is kept on the card (#523)', () => {
  it('stores the resolution detail of a follow-through and of a producer withdrawal on the row itself', () => {
    const rig = boot();
    const followed = rig.center.post({ kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Approve?', detail: 'evidence', decision: decision() }).id;
    // An open card has no result yet.
    expect(rig.api.getNotification(followed)).toMatchObject({ resolutionDetail: null });
    rig.center.decide(followed, 'approve', 'web');
    expect(rig.api.getNotification(followed)).toMatchObject({ resolutionDetail: null });
    rig.api.resolveOwnerDecision(followed, 'Not run: live_work\nlive lane process(es): lane-1 pid 4242', INTERNAL);
    expect(rig.api.getNotification(followed)).toMatchObject({
      resolvedBy: 'gru', detail: 'evidence', resolutionDetail: 'Not run: live_work\nlive lane process(es): lane-1 pid 4242' });
    // A repeated follow-through keeps the first result, as it keeps the first resolution.
    rig.api.resolveOwnerDecision(followed, 'a later claim', INTERNAL);
    expect(rig.api.getNotification(followed)?.resolutionDetail).toBe('Not run: live_work\nlive lane process(es): lane-1 pid 4242');

    const withdrawn = rig.center.post({ kind: 'disk.reclaim-proposal', routing: 'needs-owner', severity: 'error', title: 'Reclaim?', detail: 'proposal', decision: decision() }).id;
    rig.api.withdrawOwnerProposal(withdrawn, 'The disk is under budget again; nothing from this card is run.');
    expect(rig.api.getNotification(withdrawn)).toMatchObject({
      resolvedBy: 'producer-withdrawn', resolutionDetail: 'The disk is under budget again; nothing from this card is run.' });
    // The ordinary machine resolution keeps its null: no result text was given.
    const machine = rig.center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Breaker' });
    rig.api.disposeMachineNotification(machine.id, 'cleared');
    expect(rig.api.getNotification(machine.id)?.resolutionDetail).toBeNull();
  });
});

describe('side-effect permissions across the notification routes', () => {
  it('an owner escalation cannot be deduped past the typed-decision requirement', () => {
    const rig = boot();
    expect(() =>
      rig.center.openIncident({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Coordination note',
        detail: 'ops work',
        dedupe: 'unacked',
      }),
    ).toThrow(/typed decision metadata/);
    expect(rig.api.listNotifications({ limit: 10 })).toHaveLength(0);
  });

  it('a machine disposition never clears an owner decision; an ack never clears machine attention', () => {
    const rig = boot();
    const owner = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve?',
      detail: 'evidence',
      decision: decision(),
    });
    expect(() => rig.api.disposeMachineNotification(owner.id, 'not applicable')).toThrow(
      /only action-required notifications/u,
    );
    expect(rig.api.getNotification(owner.id)).toMatchObject({ resolvedAt: null, ackedAt: null });
    const machine = rig.center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Breaker' });
    expect(machine.routing).toBe('action-required');
    expect(() => rig.center.ack(machine.id, 'operator')).toThrow(/action-required notifications require a Gru disposition/u);
    const proposal = rig.center.post({ kind: 'lessons.proposal', routing: 'fyi', severity: 'info', title: 'Proposal' });
    expect(proposal.routing).toBe('needs-owner');
    expect(() => rig.center.ack(proposal.id, 'operator')).not.toThrow(); // ack is a record; the lessons endpoint owns the decision
  });
});

describe('decision follow-through and cross-route guards', () => {
  it('resolves a DECIDED owner row with the follow-through record, and refuses an undecided one', () => {
    const rig = boot();
    const id = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve?',
      detail: 'evidence',
      decision: decision(),
    }).id;
    // Undecided: resolution must never silence the question.
    expect(() => rig.api.resolveOwnerDecision(id, 'done', INTERNAL)).toThrow(NotificationDecisionRefusal);
    try {
      rig.api.resolveOwnerDecision(id, 'done', INTERNAL);
      expect.unreachable();
    } catch (error) {
      expect((error as NotificationDecisionRefusal).code).toBe('undecided');
    }
    expect(rig.api.getNotification(id)).toMatchObject({ resolvedAt: null, decidedAt: null });
    rig.center.decide(id, 'approve', 'web');
    const resolved = rig.api.resolveOwnerDecision(id, 'Executed the approved plan', INTERNAL);
    expect(resolved).toMatchObject({ resolvedBy: 'gru', decidedOption: 'approve', ackedAt: null });
    // Idempotent replay; the decision record survives.
    expect(rig.api.resolveOwnerDecision(id, 'repeat', INTERNAL)).toMatchObject({ decidedOption: 'approve' });
    const events = rig.api
      .listEvents({ limit: 100 })
      .filter((event) => event.kind === 'notification.resolved' && (event.payload as { id?: string }).id === id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      detail: 'Executed the approved plan',
      owner_decision: 'approve',
      // An in-process caller is labelled `internal`, never a bearer (#396).
      credential: 'internal',
      declaredActor: null,
    });
    // Machine attention keeps its own path.
    const machine = rig.center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Breaker' });
    expect(() => rig.api.resolveOwnerDecision(machine.id, 'nope', INTERNAL)).toThrow(/use the disposition route/u);
    // Machine attention never adopts a typed owner decision either (#395).
    expect(() => rig.api.adoptLegacyOwnerDecision(machine.id, decision(), INTERNAL)).toThrow(/only owner decisions adopt a typed decision/u);
    // Provenance is required and never blank (#396) — on every path, by name,
    // before anything is written.
    expect(() => rig.api.resolveOwnerDecision(machine.id, 'x', { credential: ' ', declaredActor: null })).toThrow(/credential must be non-empty/u);
    expect(() => rig.api.disposeMachineNotification(machine.id, 'x', { credential: '  ', declaredActor: null })).toThrow(BlankProvenanceCredentialError);
    expect(() => rig.api.disposeMachineNotification(machine.id, 'x', { credential: '\t', declaredActor: null })).toThrow('machine disposition credential must be non-empty');
    expect(rig.api.getNotification(machine.id)?.resolvedAt).toBeNull();
    expect(() => rig.api.adoptLegacyOwnerDecision(id, decision(), { credential: '', declaredActor: null })).toThrow(BlankProvenanceCredentialError);
    // Routing is checked FIRST: a machine row refuses adoption as no owner
    // decision even when its decision column is populated.
    (rig.api as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
      .prepare('UPDATE notifications SET decision_json = ? WHERE id = ?').run('{"options":[]}', machine.id);
    let refusal: unknown = null;
    try { rig.api.adoptLegacyOwnerDecision(machine.id, decision(), INTERNAL); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(NotificationDecisionRefusal);
    expect((refusal as NotificationDecisionRefusal).code).toBe('not_owner_decision');
  });

  it('an ack can never erase a typed owner decision (feed clears stay separate)', () => {
    const rig = boot();
    const id = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve?',
      detail: 'evidence',
      decision: decision(),
    }).id;
    expect(() => rig.center.ack(id, 'web')).toThrow(/typed owner decision/u);
    expect(rig.api.getNotification(id)).toMatchObject({ ackedAt: null, resolvedAt: null, decidedAt: null });
  });

  it('a machine stop deduping onto a surviving legacy owner row re-triages it to Gru instead of stranding it', () => {
    const rig = boot();
    // A legacy owner-routed provider wall from before the registry (mimic
    // the pre-migration state directly: registration happens at boot).
    const legacy = rig.api.recordNotification({
      id: 'legacy-owner-wall',
      kind: 'supervision.provider-wall.a1.authentication_wall',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Legacy owner wall',
      detail: 'old',
    });
    const stop = rig.center.postIncident({
      kind: 'supervision.provider-wall.a1.authentication_wall',
      routing: 'action-required',
      severity: 'error',
      title: 'Agent stopped',
      dedupe: 'unacked',
    });
    expect(stop.id).toBe(legacy.id);
    expect(stop.routing).toBe('action-required');
    expect(stop.detail).toContain('[attention-registry]');
    expect(rig.api.disposeMachineNotification(legacy.id, 'cause addressed')).toMatchObject({ resolvedBy: 'gru' });
  });

  it('rejects a non-boolean discussion flag instead of silently rendering option buttons', () => {
    expect(() => parseNotificationDecision({ ...decision(), discussion: 'yes' })).toThrow(/discussion must be a boolean/u);
  });
});

describe('updateNotificationDecisionOptions — the supported discussion bridge', () => {
  function seedDiscussion(rig: ReturnType<typeof boot>): string {
    return rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Which shape?',
      detail: 'Talk it through with Gru first',
      decision: decision({ options: [], discussion: true }),
    }).id;
  }

  it('attaches agreed options to a discussion-only row: audited, no inferred approval, then the typed path decides', () => {
    const rig = boot();
    const id = seedDiscussion(rig);
    const attached = rig.api.updateNotificationDecisionOptions(
      id,
      [
        { id: 'go', label: 'Go with A', consequence: 'Gru commissions A.' },
        { id: 'stop', label: 'Stop', consequence: 'Nothing moves.' },
      ],
      'gru',
    );
    expect(attached?.decision?.options.map((option) => option.id)).toEqual(['go', 'stop']);
    // Attaching options is not a decision: the row stays undecided and
    // follow-through remains refused until the owner records a choice.
    expect(attached?.decidedAt).toBeNull();
    expect(attached?.resolvedAt).toBeNull();
    expect(() => rig.api.resolveOwnerDecision(id, 'premature', INTERNAL)).toThrow(NotificationDecisionRefusal);
    const events = rig.api
      .listEvents({ limit: 100 })
      .filter((event) => event.kind === 'notification.decision-options' && (event.payload as { id?: string }).id === id);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ by: 'gru', option_ids: ['go', 'stop'] });
    // The owner's recorded choice is the only thing that records a decision.
    const decided = rig.center.decide(id, 'go', 'owner');
    expect(decided?.decidedOption).toBe('go');
    expect(rig.api.resolveOwnerDecision(id, 'executed', INTERNAL)?.resolvedAt).not.toBeNull();
  });

  it('attached options are unmarked: a marked discussion card keeps its typed decision when its options are replaced', () => {
    // A discussion card may carry starter options and a marked one. The
    // stored recommendation was written about the discussion, so a mark
    // carried over to the agreed options would name an id that is gone
    // (the row then read back as "no typed decision": no options, no way
    // to answer) or an id reused for a choice it never assessed.
    for (const agreed of [
      [
        { id: 'slim', label: 'The slim plan', consequence: 'Gru starts the slim plan.' },
        { id: 'full', label: 'The full plan', consequence: 'Gru starts the full plan.' },
      ],
      // The same id, reused for a different choice.
      [{ id: 'approve', label: 'Approve the other plan', consequence: 'Gru starts the other plan.' }],
    ]) {
      const rig = boot();
      const id = rig.center.post({
        kind: 'gru.owner-escalation',
        routing: 'needs-owner',
        severity: 'error',
        title: 'Which shape?',
        detail: 'Talk it through with Gru first',
        decision: decision({ discussion: true, recommendedOption: 'approve' }),
      }).id;
      expect(rig.api.getNotification(id)?.decision?.recommendedOption).toBe('approve');
      const attached = rig.api.updateNotificationDecisionOptions(id, agreed, 'gru');
      const ids = agreed.map((option) => option.id);
      // Still a typed decision, with the agreed options and no mark.
      expect(attached?.decision?.options.map((option) => option.id), ids.join()).toEqual(ids);
      expect(attached?.decision !== null && attached?.decision !== undefined && 'recommendedOption' in attached.decision, ids.join()).toBe(false);
      // The mark is gone from the STORED row, not merely hidden by the
      // tolerant read: what is stored is what a strict parse accepts.
      const stored = (rig.db.handle.prepare('SELECT decision_json FROM notifications WHERE id = ?').get(id) as { decision_json: string }).decision_json;
      expect(stored, ids.join()).not.toContain('recommendedOption');
      expect(() => parseNotificationDecision(JSON.parse(stored)), ids.join()).not.toThrow();
      expect(rig.api.getNotification(id)?.decision?.recommendation, ids.join()).toBe('Approve the slim contract.');
      // And the owner can answer it.
      expect(rig.center.decide(id, ids[0]!, 'owner')?.decidedOption, ids.join()).toBe(ids[0]);
    }
  });

  it('re-attaching the marked option unchanged keeps the mark, so nothing in flight is invalidated', () => {
    const rig = boot();
    const starter = decision({ discussion: true, recommendedOption: 'approve' });
    const id = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Which shape?',
      detail: 'Talk it through with Gru first',
      decision: starter,
    }).id;
    const displayed = rig.api.getNotification(id)!.decision!;
    // The same options again (order aside): the decision is byte-identical,
    // so a click the owner already made against it still matches.
    const again = rig.api.updateNotificationDecisionOptions(id, [...starter.options], 'gru');
    expect(again?.decision?.recommendedOption).toBe('approve');
    expect(serializeNotificationDecision(again!.decision!)).toBe(serializeNotificationDecision(displayed));
    expect(rig.api.recordNotificationDecision(id, 'approve', 'web', displayed)?.decidedOption).toBe('approve');

    // The marked option kept among others, unchanged: the mark stands.
    const rig2 = boot();
    const id2 = rig2.center.post({
      kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Which shape?', detail: 'evidence', decision: starter,
    }).id;
    const widened = rig2.api.updateNotificationDecisionOptions(
      id2,
      [...starter.options, { id: 'later', label: 'Decide later', consequence: 'Nothing changes for now.' }],
      'gru',
    );
    expect(widened?.decision?.recommendedOption).toBe('approve');
    // The same id with a different consequence is a different choice.
    const rig3 = boot();
    const id3 = rig3.center.post({
      kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Which shape?', detail: 'evidence', decision: starter,
    }).id;
    const reworded = rig3.api.updateNotificationDecisionOptions(
      id3,
      starter.options.map((option) => (option.id === 'approve' ? { ...option, consequence: 'Gru starts a different plan.' } : option)),
      'gru',
    );
    expect(reworded?.decision !== null && reworded?.decision !== undefined && 'recommendedOption' in reworded.decision).toBe(false);
  });

  it('a stored mark that names no stored option is dropped on read, never the whole question', () => {
    const stored = JSON.stringify({ ...decision(), recommendedOption: 'gone' });
    // The write boundary still refuses it loudly.
    expect(() => parseNotificationDecision(JSON.parse(stored))).toThrow(/is not one of this decision's option ids/);
    // Read back, the card keeps its question and options, unmarked.
    const read = parseStoredNotificationDecision(stored);
    expect(read).toEqual(parseNotificationDecision(decision()));
    expect(read !== null && 'recommendedOption' in read).toBe(false);
    // Every mark the write boundary refuses is dropped the same way: one
    // that is not text, and one with no recommendation beside it.
    for (const refused of [
      { ...decision(), recommendedOption: 7 },
      { ...decision(), recommendedOption: ['approve'] },
      { ...decision(), recommendedOption: { id: 'approve' } },
      { ...decision(), recommendedOption: true },
    ]) {
      expect(() => parseNotificationDecision(refused), JSON.stringify(refused.recommendedOption)).toThrow(/recommendedOption/);
      expect(parseStoredNotificationDecision(JSON.stringify(refused)), JSON.stringify(refused.recommendedOption)).toEqual(
        parseNotificationDecision(decision()),
      );
    }
    const unreasoned = { ...decision(), recommendation: null, recommendedOption: 'approve' };
    expect(() => parseNotificationDecision(unreasoned)).toThrow(/needs decision\.recommendation/);
    expect(parseStoredNotificationDecision(JSON.stringify(unreasoned))).toEqual(parseNotificationDecision({ ...decision(), recommendation: null }));
    // A mark that does name an option is kept; other corruption still
    // reads as no decision.
    expect(parseStoredNotificationDecision(JSON.stringify({ ...decision(), recommendedOption: 'keep' }))?.recommendedOption).toBe('keep');
    expect(parseStoredNotificationDecision(JSON.stringify({ ...decision(), recommendedOption: 'gone', question: '' }))).toBeNull();
  });

  it('refuses every other row shape with typed codes and an empty option list', () => {
    const rig = boot();
    const codeOf = (fn: () => unknown): string => {
      try {
        fn();
      } catch (error) {
        if (error instanceof NotificationDecisionRefusal) return error.code;
        throw error;
      }
      return 'no-error';
    };
    const options = [{ id: 'go', label: 'Go', consequence: 'moves' }];
    const typed = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Typed',
      detail: 'producer-authored options',
      decision: decision(),
    });
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(typed.id, options, 'gru'))).toBe('not_discussion');
    expect(() => rig.api.updateNotificationDecisionOptions(typed.id, [], 'gru')).toThrow(/at least one option/u);
    expect(() => rig.api.updateNotificationDecisionOptions(typed.id, options, '  ')).toThrow(/by must be non-empty/u);
    // The writer deep-validates the option SHAPE at its own boundary: a
    // malformed set would otherwise persist as silently-dropped corruption.
    expect(() =>
      rig.api.updateNotificationDecisionOptions(
        typed.id,
        [{ id: 'BAD', label: 'x', consequence: 'c' }],
        'gru',
      ),
    ).toThrow(/lowercase slug/u);
    expect(() =>
      rig.api.updateNotificationDecisionOptions(
        typed.id,
        [
          { id: 'dup', label: 'One', consequence: 'c' },
          { id: 'dup', label: 'Two', consequence: 'c' },
        ],
        'gru',
      ),
    ).toThrow(/duplicated/u);
    const machine = rig.center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Breaker' });
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(machine.id, options, 'gru'))).toBe('not_owner_decision');
    const notice = rig.center.post({ kind: 'port-squat', routing: 'needs-owner', severity: 'error', title: 'Squat' });
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(notice.id, options, 'gru'))).toBe('no_decision');
    const decidedId = seedDiscussion(rig);
    rig.api.updateNotificationDecisionOptions(decidedId, options, 'gru');
    rig.center.decide(decidedId, 'go', 'owner');
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(decidedId, options, 'gru'))).toBe('decision_recorded');
    const optionOnlyDiscussion = seedDiscussion(rig);
    rig.api.updateNotificationDecisionOptions(optionOnlyDiscussion, options, 'gru');
    rig.db.handle.prepare("UPDATE notifications SET decided_option = 'go' WHERE id = ?").run(optionOnlyDiscussion);
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(optionOnlyDiscussion, options, 'gru'))).toBe('decision_recorded');
    const resolvedId = seedDiscussion(rig);
    rig.api.updateNotificationDecisionOptions(resolvedId, options, 'gru');
    rig.center.decide(resolvedId, 'go', 'owner');
    rig.api.resolveOwnerDecision(resolvedId, 'discussion follow-through completed', INTERNAL);
    expect(codeOf(() => rig.api.updateNotificationDecisionOptions(resolvedId, options, 'gru'))).toBe('not_open');
    expect(rig.api.updateNotificationDecisionOptions('missing', options, 'gru')).toBeNull();
  });
});

describe('settlement paths for owner-only notices', () => {
  it('decisions.enforce-gate incidents resolve when a gated call passes (registry-routed owner row)', () => {
    const rig = boot();
    const incident = rig.center.postIncident({
      kind: 'decisions.enforce-gate.triage',
      routing: 'needs-owner',
      severity: 'error',
      title: 'A safety check is holding up a decision',
      detail: 'missing backtest evidence',
      dedupe: 'active',
    });
    expect(incident.routing).toBe('needs-owner');
    expect(rig.center.resolveIncidents('decisions.enforce-gate.triage', 'enforce-gate-passed').map((row) => row.id)).toEqual([incident.id]);
    expect(rig.api.getNotification(incident.id)?.resolvedBy).toBe('enforce-gate-passed');
  });

  it('worktree-scoped sweep pauses are owner-required, and a completed sweep resolves only that worktree', () => {
    const rig = boot();
    const laneA = rig.center.post({
      kind: 'worktree-sweep-paused:lane-a:pause-1',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Worktree sweep paused: live processes in repo-a',
      detail: 'lane-a',
    });
    const laneB = rig.center.post({
      kind: 'worktree-sweep-paused:lane-b:pause-1',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Worktree sweep paused: live processes in repo-b',
      detail: 'lane-b',
    });
    expect(laneA.routing).toBe('needs-owner');
    const resolved = rig.center.resolveIncidents('worktree-sweep-paused:lane-a:', 'sweep-completed');
    expect(resolved.map((row) => row.id)).toEqual([laneA.id]);
    expect(rig.api.getNotification(laneB.id)?.resolvedAt).toBeNull();
  });

  it('a delivered wake resolves blocked/failed wake stops but leaves machine alerts open', () => {
    const rig = boot();
    const blocked = rig.center.post({ kind: 'gru.wake-blocked.n1', routing: 'needs-owner', severity: 'error', title: 'Wake blocked' });
    const failed = rig.center.post({ kind: 'gru.wake-failed-escalation.incident-x', routing: 'needs-owner', severity: 'error', title: 'Wake failed' });
    const machine = rig.center.post({ kind: 'test.machine', routing: 'action-required', severity: 'error', title: 'Machine alert' });
    rig.center.resolveIncidents('gru.wake-blocked.', 'chat-recovered');
    rig.center.resolveIncidents('gru.wake-failed-escalation.', 'chat-recovered');
    expect(rig.api.getNotification(blocked.id)?.resolvedBy).toBe('chat-recovered');
    expect(rig.api.getNotification(failed.id)?.resolvedBy).toBe('chat-recovered');
    expect(rig.api.getNotification(machine.id)).toMatchObject({ resolvedAt: null, ackedAt: null });
  });
});

describe('legacy owner-attention reconciliation', () => {
  it('re-triages legacy coordination notes and unknown kinds to Gru without dropping the stop', () => {
    const rig = boot();
    const legacyEscalation = rig.api.recordNotification({
      id: 'legacy-escalation',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'PR256 resumption requested',
      detail: 'Operational coordination: this is not a decision.',
    });
    const unknownKind = rig.api.recordNotification({
      id: 'legacy-unknown',
      kind: 'legacy.unregistered.stop',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Unknown stop',
      detail: 'details',
    });
    const mailboxBlocked = rig.api.recordNotification({
      id: 'legacy-mailbox-wake-stop',
      kind: 'gru.wake-blocked-mailbox.incident-1',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Mailbox wake blocked',
      detail: 'restore mailbox access',
    });
    const report = reconcileLegacyOwnerAttention({ ledger: rig.api });
    expect(report.examined).toBe(3);
    expect(report.retriaged).toBe(2);
    expect(report.kept).toBe(1);
    const moved = rig.api.getNotification(legacyEscalation.id);
    expect(moved).toMatchObject({ routing: 'action-required', ackedAt: null, resolvedAt: null });
    expect(moved?.detail).toContain('Operational coordination: this is not a decision.');
    expect(moved?.detail).toContain('[owner-attention migration 2026-10-11]');
    expect(rig.api.getNotification(unknownKind.id)).toMatchObject({ routing: 'action-required', ackedAt: null });
    expect(rig.api.getNotification(mailboxBlocked.id)).toMatchObject({ routing: 'needs-owner', ackedAt: null, resolvedAt: null });
    // The move is auditable and idempotent: a second pass finds nothing.
    expect(rig.api.listEvents({ limit: 100 }).filter((event) => event.kind === 'notification.triaged')).toHaveLength(2);
    expect(reconcileLegacyOwnerAttention({ ledger: rig.api }).retriaged).toBe(0);
  });

  it('keeps registered owner kinds: notices, allowed degradations, proposals and typed escalations', () => {
    const rig = boot();
    const portSquat = rig.api.recordNotification({ id: 'keep-squat', kind: 'port-squat', routing: 'needs-owner', severity: 'error', title: 'Squat' });
    const degraded = rig.api.recordNotification({
      id: 'keep-degraded', kind: 'decisions.degraded.credential_missing', routing: 'needs-owner', severity: 'error', title: 'Degraded',
    });
    const proposal = rig.api.recordNotification({ id: 'keep-proposal', kind: 'lessons.proposal', routing: 'needs-owner', severity: 'info', title: 'Proposal' });
    const typed = rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Typed',
      detail: 'evidence',
      decision: decision(),
    });
    const report = reconcileLegacyOwnerAttention({ ledger: rig.api });
    expect(report.retriaged).toBe(0);
    expect(report.kept).toBe(4);
    for (const id of [portSquat.id, degraded.id, proposal.id, typed.id]) {
      expect(rig.api.getNotification(id)?.routing).toBe('needs-owner');
    }
  });

  it('re-triages an unattributable legacy sweep pause to Gru and keeps the scoped one', () => {
    const rig = boot();
    rig.api.recordNotification({
      id: 'legacy-sweep-pause',
      kind: 'worktree-sweep-paused',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Worktree sweep paused: live processes',
      detail: 'pre-registry pause with no worktree id',
    });
    const scoped = rig.center.post({
      kind: 'worktree-sweep-paused:lane-x:pause-1',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Cleanup paused: two processes still running',
      detail: 'scoped',
    });
    const report = reconcileLegacyOwnerAttention({ ledger: rig.api });
    expect(report.retriaged).toBe(1);
    expect(rig.api.getNotification('legacy-sweep-pause')).toMatchObject({ routing: 'action-required' });
    expect(rig.api.getNotification('legacy-sweep-pause')?.detail).toContain('without a worktree attribution');
    expect(rig.api.getNotification(scoped.id)?.routing).toBe('needs-owner');
  });

  it('resolves an EXACT kind without bleeding into a lookalike prefix', () => {
    const rig = boot();
    const triage = rig.center.post({ kind: 'decisions.enforce-gate.triage', routing: 'needs-owner', severity: 'error', title: 'A safety check is holding up a decision' });
    const extra = rig.center.post({ kind: 'decisions.enforce-gate.triage-extra', routing: 'needs-owner', severity: 'error', title: 'A safety check is holding up a decision' });
    const resolved = rig.center.resolveExactKind('decisions.enforce-gate.triage', 'enforce-gate-passed');
    expect(resolved.map((row) => row.id)).toEqual([triage.id]);
    expect(rig.api.getNotification(extra.id)?.resolvedAt).toBeNull();
  });

  it('never touches acked or resolved rows (history stays exact)', () => {
    const rig = boot();
    rig.api.recordNotification({
      id: 'already-acked',
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Old stop',
      detail: 'old',
    });
    rig.center.ack('already-acked', 'operator');
    const report = reconcileLegacyOwnerAttention({ ledger: rig.api });
    expect(report.examined).toBe(0);
    expect(rig.api.getNotification('already-acked')).toMatchObject({ routing: 'needs-owner', ackedBy: 'operator', resolvedAt: null });
  });
});

/**
 * Amendment 1/2 (the binding contract): the existing producer-withdrawal
 * mechanism is extended to Gru's own `gru.owner-escalation`; the
 * authenticated route is the narrow door Gru could not reach. There is no
 * second withdrawal implementation, no new column, and no new event kind.
 */
describe('withdrawing a Gru escalation that no longer needs the owner', () => {
  // Every `notification.resolved` for the card, not only the flagged one: a
  // second plain event on replay must be visible.
  const withdrawalEvents = (api: LedgerApi, id: string) =>
    api.listEventsAfter(0, { kinds: ['notification.resolved'] })
      .filter((event) => (event.payload as { id?: string }).id === id);
  const postDecisionCard = (rig: ReturnType<typeof boot>, overrides: Record<string, unknown> = {}) =>
    rig.center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'evidence',
      decision: decision(),
      ...overrides,
    });

  it('withdraws an undecided Gru escalation through the existing mechanism: it leaves the open set, keeps the durable shape, one event', () => {
    const rig = boot();
    const row = postDecisionCard(rig);
    expect(rig.api.countPendingNeedsOwner()).toBe(1);
    const reason = 'The checks are passing again, so this question no longer needs an answer.';
    const withdrawn = rig.api.withdrawOwnerProposal(row.id, reason);
    expect(withdrawn).toMatchObject({
      id: row.id,
      // The existing durable shape: no actor column, no new closure role.
      resolvedBy: 'producer-withdrawn',
      resolutionDetail: reason,
      decidedAt: null,
      // Nothing is deleted: the question and its evidence stay readable.
      title: 'Approve the slim contract?',
      detail: 'evidence',
      decision: { question: 'Approve the slim contract?' },
    });
    expect(withdrawn?.resolvedAt).not.toBeNull();
    expect(rig.api.countPendingNeedsOwner()).toBe(0);
    expect(rig.api.listNotifications({ unackedOnly: true, routing: 'needs-owner' })).toEqual([]);
    const events = withdrawalEvents(rig.api, row.id);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload).toMatchObject({ id: row.id, by: 'producer-withdrawn', detail: reason, withdrawn: true });
    expect(events[0]!.payload).not.toHaveProperty('withdrawnBy');
  });

  it('a repeated withdrawal is an idempotent replay that writes nothing', () => {
    const rig = boot();
    const row = postDecisionCard(rig);
    const reason = 'The condition healed.';
    const first = rig.api.withdrawOwnerProposal(row.id, reason);
    expect(first).toMatchObject({ resolvedBy: 'producer-withdrawn' });
    // A replay with a DIFFERENT reason still returns the SAME row: no
    // timestamp, reason or closure rewrite.
    const replay = rig.api.withdrawOwnerProposal(row.id, 'A different reason that must not overwrite.');
    expect(replay).toEqual(first);
    expect(withdrawalEvents(rig.api, row.id)).toHaveLength(1);
  });

  it('refuses a Gru escalation another producer already resolved without a decision', () => {
    const rig = boot();
    // A bare row (no typed decision) can be closed by the generic producer
    // path; the withdraw route must not overwrite that closure.
    const row = rig.api.recordNotification({
      id: 'resolved-elsewhere', kind: 'gru.owner-escalation', routing: 'needs-owner',
      severity: 'error', title: 'Resolved elsewhere', detail: 'evidence',
    });
    rig.api.resolveNotificationById(row.id, 'producer');
    expect(withdrawalVerdict(row.id, rig.api.getNotification(row.id)!)).toMatchObject({
      kind: 'refused',
      code: 'not_open',
    });
    expect(rig.api.getNotification(row.id)).toMatchObject({ resolvedBy: 'producer', resolutionDetail: null });
    // The generic producer resolution is not a withdrawal event.
    expect(withdrawalEvents(rig.api, row.id).filter((event) => (event.payload as { withdrawn?: boolean }).withdrawn === true)).toEqual([]);
  });

  it('refuses every Unicode format character in a withdrawal reason, on top of a shared owner-reason class it leaves alone', () => {
    // The explicit marks the media caption guard names, plus peers of the Cf class.
    const formatMarks = [0x00ad, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f, 0x2060, 0xfeff, 0x061c, 0x180e];
    for (const code of formatMarks) {
      expect(hasForbiddenControlChars(`healed${String.fromCodePoint(code)}now`), code.toString(16)).toBe(true);
    }
    // The reason is one line.
    expect(hasForbiddenControlChars('healed\tnow')).toBe(true);
    expect(hasForbiddenControlChars('healed\nnow')).toBe(true);
    expect(hasForbiddenControlChars('Healed after 12 minutes: caf\u00e9 \u2014 ok')).toBe(false);
    // The shared class, which the owner-approval proposal uses, still takes tab,
    // line feed, the zero-width marks (emoji sequences use the joiner) and the
    // soft hyphen, as it always has.
    for (const code of [0x09, 0x0a, ...formatMarks]) expect(isRefusedReasonCharacter(code), code.toString(16)).toBe(false);
    // Whatever the shared class refuses, a withdrawal refuses too: one base
    // list, not two that can drift.
    let shared = 0;
    for (let code = 0; code <= 0xffff; code += 1) {
      if (!isRefusedReasonCharacter(code)) continue;
      shared += 1;
      expect(hasForbiddenControlChars(String.fromCharCode(code)), code.toString(16)).toBe(true);
    }
    expect(shared).toBeGreaterThan(60);
  });

  it('treats either recorded field alone as an owner decision, never a withdrawal', () => {
    const rig = boot();
    // A partial row may carry only the recorded option...
    const optionOnly = postDecisionCard(rig).id;
    rig.db.handle.prepare("UPDATE notifications SET decided_option = 'approve' WHERE id = ?").run(optionOnly);
    expect(rig.api.getNotification(optionOnly)).toMatchObject({ decidedAt: null, decidedOption: 'approve' });
    expect(withdrawalVerdict(optionOnly, rig.api.getNotification(optionOnly)!)).toMatchObject({
      kind: 'refused',
      code: 'decision_recorded',
    });
    expect(() => rig.api.withdrawOwnerProposal(optionOnly, 'stale')).toThrow(/already records an owner decision/u);
    // The follow-through path treats the option-only row as decided.
    expect(rig.api.resolveOwnerDecision(optionOnly, 'followed the option-only choice', INTERNAL)).toMatchObject({
      resolvedBy: 'gru',
      resolutionDetail: 'followed the option-only choice',
      decidedOption: 'approve',
    });
    // The idempotent same-option replay repairs the missing audit fields;
    // the choice itself is unchanged, and the repair is audited once.
    expect(rig.center.decide(optionOnly, 'approve', 'web')).toMatchObject({
      decidedOption: 'approve',
      decidedAt: expect.any(String),
      decidedBy: 'web',
    });
    const repairEvents = rig.api.listEventsAfter(0, { kinds: ['notification.decision'] })
      .filter((event) => (event.payload as { id?: string }).id === optionOnly);
    expect(repairEvents).toMatchObject([{ payload: { id: optionOnly, optionId: 'approve', by: 'web' } }]);
    expect(repairEvents).toHaveLength(1);

    // ...or only the recorded time.
    const timeOnly = postDecisionCard(rig).id;
    rig.db.handle.prepare("UPDATE notifications SET decided_at = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(timeOnly);
    expect(rig.api.getNotification(timeOnly)).toMatchObject({
      decidedAt: '2026-01-01T00:00:00.000Z',
      decidedOption: null,
    });
    expect(withdrawalVerdict(timeOnly, rig.api.getNotification(timeOnly)!)).toMatchObject({
      kind: 'refused',
      code: 'decision_recorded',
    });
    expect(() => rig.api.withdrawOwnerProposal(timeOnly, 'stale')).toThrow(/already records an owner decision/u);

    // The producer-withdrawable registry still owns the disk path; the route
    // scope is a separate, narrower predicate.
    expect(producerWithdrawable('disk.reclaim-proposal')).toBe(true);
  });

  it('a recorded owner decision is follow-through debt, never withdrawn', () => {
    const rig = boot();
    const id = postDecisionCard(rig).id;
    rig.center.decide(id, 'approve', 'web');
    expect(() => rig.api.withdrawOwnerProposal(id, 'stale')).toThrow(/already records an owner decision; it is carried out, never withdrawn/u);
    expect(rig.api.getNotification(id)).toMatchObject({ resolvedAt: null, decidedOption: 'approve' });
    expect(withdrawalEvents(rig.api, id)).toEqual([]);
    // The follow-through path is unchanged.
    expect(rig.api.resolveOwnerDecision(id, 'Executed the approved work', INTERNAL)).toMatchObject({
      resolvedBy: 'gru',
      resolutionDetail: 'Executed the approved work',
    });
  });

  it("every other kind is outside the route while the withdrawable producer paths still work", () => {
    const rig = boot();
    // F1: the route grants only gru.owner-escalation. A kind without a
    // producer reconcile on a closed card (vector's fix proposal) and the
    // existing producer families are all refused by the route; their own
    // paths are unchanged.
    const refusedKinds: readonly (readonly [string, string, boolean])[] = [
      ['vector.fix-proposal', 'Fix the break-in?', true],
      ['vector.raid-proposal', 'Start a raid on the billing module?', true],
      ['lessons.proposal', 'A lesson proposal', false],
    ];
    for (const [kind, title, typed] of refusedKinds) {
      const card = rig.center.post({
        kind, routing: 'needs-owner', severity: 'error', title, detail: 'evidence',
        ...(typed ? { decision: decision() } : {}),
      });
      expect(withdrawalVerdict(card.id, rig.api.getNotification(card.id)!), kind).toMatchObject({
        kind: 'refused',
        code: 'not_withdrawable',
      });
    }
    // A legacy Gru escalation the boot re-triaged off the owner surface is
    // not withdrawable through the owner route, and the pre-check says so.
    const legacy = rig.api.recordNotification({
      id: 'legacy-gru-escalation', kind: 'gru.owner-escalation', routing: 'needs-owner',
      severity: 'error', title: 'Legacy coordination note', detail: 'old',
    });
    reconcileLegacyOwnerAttention({ ledger: rig.api });
    expect(rig.api.getNotification(legacy.id)?.routing).toBe('action-required');
    expect(withdrawalVerdict(legacy.id, rig.api.getNotification(legacy.id)!)).toMatchObject({
      kind: 'refused',
      code: 'not_withdrawable',
    });
    // The ledger's own guard agrees on the cause, not just the code.
    expect(() => rig.api.withdrawOwnerProposal(legacy.id, 'stale')).toThrow(/only a needs-owner card is on the owner surface/u);
    const disk = rig.center.post({
      kind: 'disk.reclaim-proposal',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Free disk space?',
      detail: 'reclaim evidence',
      decision: decision(),
    });
    expect(withdrawalVerdict(disk.id, rig.api.getNotification(disk.id)!)).toMatchObject({
      kind: 'refused',
      code: 'not_withdrawable',
    });
    // Its existing producer path is untouched.
    expect(rig.api.withdrawOwnerProposal(disk.id, 'The disk is under budget again.')).toMatchObject({
      resolvedBy: 'producer-withdrawn',
      resolutionDetail: 'The disk is under budget again.',
    });
    expect(withdrawalEvents(rig.api, disk.id)).toHaveLength(1);
  });

  it("pins which kinds may be withdrawn and by which door: the producers' own call for the listed kinds, the route for Gru's escalation alone", () => {
    // The whole in-process registry. A change here changes which owner
    // questions an agent may close, and docs/FOR-YOU.md names these families.
    // The owner stop stays on it: the owner-approval service withdraws an
    // undecided approval card whose subject ended. A stopped "reviewed"
    // repository's question (#712) is withdrawn when it gets a new setting.
    expect(PRODUCER_WITHDRAWABLE_KINDS).toEqual([
      'gru.owner-escalation', 'vector.raid-proposal', 'onboarding.proposal', 'worktree.repo-mismatch', 'disk.reclaim-proposal',
      'owner-approval.directive-abandon', 'owner-approval.rebrief-abandon',
      'owner-approval.recovery-owner-resolution', 'owner-approval.recovery-owner-stop', 'merge.auto-on', 'merge.auto-stopped',
    ]);
    expect(PRODUCER_WITHDRAWABLE_PREFIXES).toEqual(['worktree-sweep-paused:']);
    // The route's door is narrower than the registry: one kind.
    const open = { routing: 'needs-owner', ackedAt: null, decidedAt: null, decidedOption: null, resolvedAt: null, resolvedBy: null } as const;
    const everyKind = [...PRODUCER_WITHDRAWABLE_KINDS, 'worktree-sweep-paused:lane:1', 'vector.fix-proposal', 'worktree.preserve-expiry', 'lessons.proposal'];
    expect(everyKind.filter((kind) => withdrawalVerdict('card', { ...open, kind }).kind === 'allowed')).toEqual([WITHDRAWAL_ROUTE_KIND]);
    expect(producerWithdrawable(WITHDRAWAL_ROUTE_KIND)).toBe(true);
    // A typed owner question off the registry stays open until answered, even in process.
    const rig = boot();
    for (const kind of ['vector.fix-proposal', 'worktree.preserve-expiry']) {
      const card = rig.center.post({ kind, routing: 'needs-owner', severity: 'error', title: 'A question that waits?', detail: 'evidence', decision: decision() });
      expect(() => rig.api.withdrawOwnerProposal(card.id, 'stale'), kind).toThrow(/not a producer-withdrawable owner proposal/u);
      expect(rig.api.getNotification(card.id)?.resolvedAt, kind).toBeNull();
    }
  });

  it('a withdrawn card leaves the owner queue; a still-undecided card still raises one', () => {
    const rig = boot();
    const withdrawn = rig.center.post({
      kind: 'port-squat',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Another program is using the port Gru Command needs',
      detail: 'port 7665 is held',
    });
    const open = postDecisionCard(rig);
    expect(rig.api.countPendingNeedsOwner()).toBe(2);
    expect(rig.api.listNotifications({ unackedOnly: true, routing: 'needs-owner' }).map((row) => row.id).sort())
      .toEqual([withdrawn.id, open.id].sort());
    rig.api.withdrawOwnerProposal(open.id, 'The merge no longer needs your answer.');
    expect(rig.api.countPendingNeedsOwner()).toBe(1);
    expect(rig.api.listNotifications({ unackedOnly: true, routing: 'needs-owner' }).map((row) => row.id))
      .toEqual([withdrawn.id]);
    // The board's FOR YOU count rides the same live rows.
    const snapshot = new BoardEngine({ ledger: rig.api, bus: rig.bus }).snapshot();
    expect(snapshot.unackedNeedsOwner).toBe(1);
  });
});

import { randomUUID } from 'node:crypto';
import type { LogLevel } from '../logger.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { DecisionService } from '../decisions/types.js';
import { DECISION_SURFACE_EVENT_TRIAGE, eventDecisionRequest, redactedText } from '../decisions/questions.js';
import { eventTriageRouting } from '../decisions/effects.js';
import { requiresTypedDecision, resolveNotificationRouting } from './attention.js';
import { assertOwnerCardLanguage, assertOwnerDecisionLanguage, assertOwnerOptionsLanguage } from './owner-language.js';
import {
  parseNotificationDecision,
  type NotificationDecision,
  type NotificationDecisionOption,
} from '../ledger/notification-decision.js';
import {
  LedgerApi,
  type NotificationRecord,
  type NotificationRouting,
  type NotificationSeverity,
  type NotificationProvenance,
} from '../ledger/api.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * NotificationCenter (EPICS E7 story 2; SPEC ruling 13; owner routing
 * split 2026-09-23): the single write path for notifications. Everything
 * the operator must see lands here — direct posts (supervisor escalations)
 * and FYI derivation from board events (the E6 notification-center feed,
 * made durable) — and every mutation echoes on the event bus so all
 * surfaces converge. Routing is the attention channel: 'action-required'
 * is MACHINE attention (wakes Gru via the awareness policy; never rings
 * the owner bell), 'needs-owner' is the only human-facing class (FOR YOU
 * + bell + digest), 'fyi' is the standing feed. Ack columns stay the
 * proven-ack contract (nothing is "shown" without a receipt).
 *
 * Derivation is event-time only: one bus event → at most one durable row.
 * Snapshots never derive — the standing feed IS the table.
 */

function transcriptTailOf(payload: Record<string, unknown>): string | null {
  for (const key of ['error', 'detail', 'note', 'text']) {
    const value = payload[key];
    if (typeof value === 'string' && value.trim() !== '') {
      // REDACT FIRST, then tail: slicing first could split a secret away
      // from its field-name marker, and the tail's redaction pass cannot
      // match a marker it never sees (the raw secret would ride to the
      // provider). Redaction over the bounded window kills the secret
      // wherever its marker sits; the final slice then bounds the payload.
      return redactedText(value, 4_000).slice(-400);
    }
  }
  return null;
}

/** Kinds derived from board events (FYI by nature). */
const DERIVED_KINDS: Readonly<Record<string, { severity: NotificationSeverity; title: (e: BusEvent, payload: Record<string, unknown>) => string; detail: (payload: Record<string, unknown>) => string | null }>> = {
  'job.status': {
    severity: 'error',
    title: (e) => `Job ${e.jobId ?? ''} blocked`,
    detail: (p) => `${String(p.from ?? '')} → blocked`,
  },
  'agent.state': {
    severity: 'error',
    title: (e) => `Agent ${e.agentId ?? ''} errored`,
    detail: (p) => (typeof p.error === 'string' && p.error !== '' ? p.error : null),
  },
  'agent.error': {
    severity: 'error',
    title: (e) => `Agent ${e.agentId ?? ''} runtime error`,
    detail: (p) => (typeof p.error === 'string' ? p.error : null),
  },
  'round.verdict': {
    severity: 'info',
    title: (e) => `Round ${e.roundId ?? ''} verdict`,
    detail: (p) => (typeof p.verdict === 'string' ? p.verdict : null),
  },
  'lens.status': {
    severity: 'error',
    title: (e) => `Lens ${e.lens ?? ''} failed`,
    detail: (p) => (typeof p.note === 'string' && p.note !== '' ? p.note : null),
  },
};

export interface NotificationCenterOptions {
  readonly ledger: LedgerApi;
  readonly bus: EventBus;
  /** Fired for action-required rows — the machine attention queue that
   * wakes Gru (the awareness layer subscribes independently; this hook is
   * for machine-side observers). */
  readonly onActionRequired?: (notification: NotificationRecord) => void;
  /** Fired for needs-owner rows — the ONLY human-facing class (the chat
   * notice / owner bell surface rides this). */
  readonly onNeedsOwner?: (notification: NotificationRecord) => void;
  readonly log?: Log;
}

/** An incident post (see NotificationCenter.postIncident). */
export interface IncidentInput {
  readonly kind: string;
  readonly routing: NotificationRouting;
  readonly severity: NotificationSeverity;
  readonly title: string;
  readonly detail?: string | null;
  readonly agentId?: string | null;
  readonly dedupe: 'unacked' | 'active' | 'all';
  /** Typed owner-decision metadata, required for owner escalations. */
  readonly decision?: NotificationDecision | null;
}

export class NotificationCenter {
  private readonly ledger: LedgerApi;
  private readonly onActionRequired: (notification: NotificationRecord) => void;
  private readonly onNeedsOwner: (notification: NotificationRecord) => void;
  private readonly log: Log;
  private decisions: DecisionService | null = null;
  private decisionsReady: () => boolean = () => false;

  constructor(opts: NotificationCenterOptions) {
    this.ledger = opts.ledger;
    this.onActionRequired = opts.onActionRequired ?? (() => {});
    this.onNeedsOwner = opts.onNeedsOwner ?? (() => {});
    this.log = opts.log ?? (() => {});
    // Existing machine-routed rows stay in Gru's first-wake backlog. Only
    // newly posted owner stops or explicit Gru escalations ring the bell.
    // Derive AFTER the write that published the event: the bus delivers
    // synchronously in write order, so the source row is already durable
    // when the FYI row lands.
    opts.bus.subscribe((event) => this.derive(event));
  }

  /** Attach the optional async triage observer after composition. */
  setDecisionService(decisions: DecisionService, ready: () => boolean = () => true): void {
    this.decisions = decisions;
    this.decisionsReady = ready;
  }

  /** Direct post — supervisor escalations and product surfaces. An
   * explicit `id` makes the post idempotent: a row that already exists is
   * returned as-is (no second ring), so a crash between posting and saving
   * the id can never leave an orphan row behind.
   *
   * Owner-attention registry (owner release 2026-10-11): the requested
   * routing is honored only inside the registry's rules. Owner-required
   * kinds always ring the owner; a `needs-owner` request for any other
   * unregistered/machine kind is routed to Gru's machine queue instead
   * and logged — routine recovery can never quietly occupy FOR YOU, and
   * an unrecognized stop is triaged by Gru rather than dropped.
   *
   * Plain language (issue #570): once the effective routing is known to be
   * `needs-owner`, the owner-facing text is checked at this boundary — a
   * card the owner cannot read is refused at its producer, never stored
   * and shown. */
  post(input: {
    id?: string;
    kind: string;
    routing: NotificationRouting;
    severity: NotificationSeverity;
    title: string;
    detail?: string | null;
    agentId?: string | null;
    decision?: NotificationDecision | null;
  }): NotificationRecord {
    if (requiresTypedDecision(input.kind) && (input.decision === undefined || input.decision === null)) {
      throw new Error(
        `${input.kind} is an owner escalation and requires typed decision metadata ` +
          '(question, context, reservedClass, whyNotDelegable, options) — an owner chore is never posted as a bare notice',
      );
    }
    // Validate the typed decision at the write boundary itself, so a
    // direct (non-HTTP) producer cannot store an unanswerable row that
    // reads back as 'no decision'.
    const decision = input.decision === undefined || input.decision === null ? null : parseNotificationDecision(input.decision);
    const resolved = resolveNotificationRouting(input.kind, input.routing);
    if (resolved.overridden) {
      this.log(
        'warn',
        resolved.routing === 'needs-owner'
          ? 'owner-required kind forced onto the owner surface by the attention registry'
          : 'owner attention refused by the attention registry — routed to Gru',
        {
          id: input.id ?? null,
          kind: input.kind,
          requested: input.routing,
          effective: resolved.routing,
        },
      );
    }
    if (input.id !== undefined) {
      const existing = this.ledger.getNotification(input.id);
      if (existing !== null) return existing;
    }
    this.assertOwnerLanguage(input.kind, input.title, decision, resolved.routing);
    const record = this.ledger.recordNotification({
      ...input,
      id: input.id ?? randomUUID(),
      routing: resolved.routing,
      decision,
    });
    this.log(input.severity === 'error' ? 'warn' : 'info', 'notification posted', {
      id: record.id,
      kind: record.kind,
      routing: record.routing,
      severity: record.severity,
      title: record.title,
      agent_id: record.agentId ?? null,
    });
    if (record.routing === 'action-required') this.onActionRequired(record);
    if (record.routing === 'needs-owner') this.onNeedsOwner(record);
    return record;
  }

  /** Incident post with durable restart-safe deduplication. */
  postIncident(input: IncidentInput): NotificationRecord {
    return this.openIncident(input).record;
  }

  /** postIncident, also saying whether THIS call created the row (false:
   * an open row of the kind was reused) — so a producer counting a streak
   * never has to infer it from the row's content. */
  openIncident(input: IncidentInput): { readonly record: NotificationRecord; readonly created: boolean } {
    // The typed-decision requirement holds on the DEDUPE path too: an
    // owner escalation can never reuse an old row to avoid stating the
    // reserved question it is asking.
    if (requiresTypedDecision(input.kind) && (input.decision === undefined || input.decision === null)) {
      throw new Error(
        `${input.kind} is an owner escalation and requires typed decision metadata ` +
          '(question, context, reservedClass, whyNotDelegable, options) — an owner chore is never posted as a bare notice',
      );
    }
    const decision =
      input.decision === undefined || input.decision === null ? null : parseNotificationDecision(input.decision);
    const created = (record: NotificationRecord) => ({ record, created: true });
    const reused = (record: NotificationRecord) => ({ record, created: false });
    const effective = resolveNotificationRouting(input.kind, input.routing).routing;
    // Same boundary as post(): the dedupe path never stores new owner text
    // unchecked, so a re-post of a stale non-compliant incident is refused
    // at the producer that would have written it.
    this.assertOwnerLanguage(input.kind, input.title, decision, effective);
    const existing = this.ledger.findNotificationByKind(
      input.kind,
      input.dedupe === 'all' ? 'any' : input.dedupe,
    );
    if (existing !== null) {
      if (effective !== 'needs-owner' && existing.routing === 'needs-owner' && existing.ackedAt === null) {
        // A machine stop deduping onto a surviving legacy owner row must
        // not strand the lane behind an owner-only notice: an owner-forbidden
        // kind (breaker/provider-wall) is re-triaged to machine attention
        // with a note, so Gru can act and the guarded re-arm still resolves
        // through the disposition path. A registered owner kind never
        // reaches here (effective would be needs-owner).
        const retriaged = this.ledger.updateNotificationTriage(
          existing.id,
          'action-required',
          [existing.detail, '[attention-registry] machine stop re-triaged this legacy owner row to Gru'].filter((part): part is string => part !== null && part !== '').join('\n\n'),
        );
        if (retriaged !== null) return reused(retriaged);
      }
      // A routing mismatch must not strand an owner-held stop (gh-97): an
      // UNACKED machine row is not owner-Ack-able (ledger.ackNotification
      // throws for action-required), so honoring the effective owner routing
      // means an owner-held row. The legacy row stays machine-held for Gru
      // triage: never migrated, auto-acked, resolved, or grandfathered into
      // FOR YOU. Same-routing hits and previously ACKED rows still reuse the
      // old ID. With the attention registry in place, only registered
      // owner-required/allowed kinds can resolve to `needs-owner` here.
      if (effective === 'needs-owner' && existing.routing !== 'needs-owner' && existing.ackedAt === null) {
        // Perkins R1/R2: the kind lookup tie-breaks by id (ts DESC, id
        // ASC), so a same-millisecond legacy row can keep WINNING this
        // dedupe after the owner row exists. Reuse the open owner incident
        // before inserting — one owner row, one bell ring per incident —
        // with the producer's OWN dedupe mode: 'unacked' reuse requires an
        // unacked owner row (an ack spends the row, so a NEW trip mints a
        // NEW owner row), 'active' reuse keeps the one unresolved owner
        // row even if acked until something resolves it.
        const openOwnerRow = this.ledger.findNotificationByKindAndRouting(
          input.kind,
          'needs-owner',
          input.dedupe === 'all' ? 'any' : input.dedupe,
        );
        if (openOwnerRow !== null) return reused(openOwnerRow);
        return created(this.post({ ...input, decision }));
      }
      // Do not grandfather an old machine row into FOR YOU merely because
      // a newer post of the same kind is owner-held. Gru triages the old ID.
      return reused(existing);
    }
    return created(this.post(input));
  }

  /** Record the owner's typed decision (see LedgerApi.recordNotificationDecision). */
  decide(
    id: string,
    optionId: string,
    by: string,
    expectedDecision?: NotificationDecision,
  ): NotificationRecord | null {
    return this.ledger.recordNotificationDecision(id, optionId, by, expectedDecision);
  }

  /** Attach agreed options to a discussion-only decision (see
   * LedgerApi.updateNotificationDecisionOptions). Only the incoming options
   * are new owner text: the stored question/recommendation may predate the
   * standard (a pre-upgrade discussion row), and re-validating it would
   * make the documented bridge unusable on the rows it exists for. */
  attachDecisionOptions(id: string, options: readonly NotificationDecisionOption[], by: string): NotificationRecord | null {
    const current = this.ledger.getNotification(id);
    if (current !== null && current.routing === 'needs-owner' && current.decision !== null) {
      assertOwnerOptionsLanguage(options);
    }
    return this.ledger.updateNotificationDecisionOptions(id, options, by);
  }

  /** A pre-upgrade owner row adopts a replayed typed decision (see
   * LedgerApi.adoptLegacyOwnerDecision, #395). The incoming decision is new
   * owner text and is checked; the row's stored title is not rewritten by
   * the adoption and may predate the standard. */
  adoptLegacyDecision(
    id: string,
    decision: NotificationDecision,
    provenance: NotificationProvenance,
  ): NotificationRecord | null {
    const current = this.ledger.getNotification(id);
    if (current !== null && current.routing === 'needs-owner') {
      assertOwnerDecisionLanguage(decision);
    }
    return this.ledger.adoptLegacyOwnerDecision(id, decision, provenance);
  }

  /** Refresh an open incident's detail (and title, when given) — same id, same ack state. */
  updateDetail(id: string, detail: string, title?: string): NotificationRecord | null {
    return this.ledger.updateNotificationDetail(id, detail, title);
  }

  resolveIncidents(kindPrefix: string, by: string): readonly NotificationRecord[] {
    return this.ledger.resolveNotificationsByKindPrefix(kindPrefix, by);
  }

  /** Producer-evidence settlement for an EXACT kind (no prefix bleed). */
  resolveExactKind(kind: string, by: string): readonly NotificationRecord[] {
    return this.ledger.resolveNotificationsByExactKind(kind, by);
  }

  /** Producer-declared routing migration (issue #215): an UNACKED row of
   * this kind left by an older producer tier is re-triaged to the
   * producer's current routing, so a mechanical downgrade (a conflict
   * alert that used to cascade action-required, now fyi) cannot keep
   * waking Gru through its own historical row. Acked and resolved rows
   * are never touched; the re-triaged row stays visible as passive
   * context with a note naming who moved it. */
  retriageUnacked(kind: string, routing: NotificationRouting, by: string): NotificationRecord | null {
    const existing = this.ledger.findNotificationByKind(kind, 'unacked');
    if (existing === null || existing.routing === routing) return existing;
    return this.ledger.updateNotificationTriage(existing.id, routing, by);
  }

  /** Display receipt (shown:true doctrine) — idempotent per surface. */
  markShown(id: string, surface: string): NotificationRecord | null {
    return this.ledger.markNotificationShown(id, surface);
  }

  /** Human ack; returns the row (null when unknown). */
  ack(id: string, by: string): NotificationRecord | null {
    return this.ledger.ackNotification(id, by);
  }

  /** Withdraw an open FOR YOU card that no longer needs the owner: recorded
   * by the card's producer with a reason, never a decision, never a deletion
   * (see LedgerApi.withdrawNotification). */
  withdraw(
    id: string,
    by: string,
    reason: string,
    provenance?: NotificationProvenance,
  ): NotificationRecord | null {
    return this.ledger.withdrawNotification(id, by, reason, provenance);
  }

  /** The owner-language boundary (issue #570): applied to every write of
   * owner-facing text, but only once the effective routing is
   * `needs-owner` — a machine or feed row may carry machine text. */
  private assertOwnerLanguage(
    kind: string,
    title: string,
    decision: NotificationDecision | null,
    routing: NotificationRouting,
  ): void {
    if (routing !== 'needs-owner') return;
    assertOwnerCardLanguage(kind, title, decision);
  }

  /** Bus derivation: board-worthy events become durable rows, once. */
  private derive(event: BusEvent): void {
    // Ack/shown echoes must never re-derive (no loops, no dupes).
    if (event.kind.startsWith('notification.')) return;
    if (event.kind === 'supervision.restart') return; // posted directly with richer context
    const rule = DERIVED_KINDS[event.kind];
    if (rule === undefined) return;
    // Conditional severities: only the error-ish transitions derive. This
    // filter also prevents model calls on token/runtime traffic.
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    if (event.kind === 'job.status' && String(payload.to ?? '') !== 'blocked') return;
    if (event.kind === 'agent.state' && String(payload.to ?? '') !== 'error') return;
    if (event.kind === 'lens.status' && String(payload.to ?? '') !== 'error') return;
    if (this.decisions === null || !this.decisionsReady()) {
      // Preserve the pre-Jev synchronous durability/order when the optional
      // provider is disabled or degraded. No microtask crash window.
      this.recordDerived(event, payload, 'fyi', null);
      return;
    }
    // Commit a provisional deterministic row BEFORE any fallible work:
    // provider latency never blocks EventBus ordering, and a process crash
    // (or a sensor-read throw) cannot erase the operator-visible incident.
    // Jev may enrich this same row.
    const provisional = this.recordDerived(event, payload, 'fyi', null);
    if (provisional === null) return;
    // Bounded sensor context per the amendment: recent same-source history
    // from the durable ledger (STRICTLY PRIOR events — the triggering event
    // is already committed) plus a redacted tail of the event's primary
    // text — never a whole session history, never unredacted bytes.
    const recentEvents = this.ledger.listEvents({ limit: 40 });
    const request = eventDecisionRequest(event, {
      transcriptTail: transcriptTailOf(payload),
      recentSameSourceEvents: recentEvents.filter(
        (row) => row.seq < event.seq && row.agentId !== null && row.agentId === event.agentId,
      ).length,
      recentSameKindEvents: recentEvents.filter(
        (row) => row.seq < event.seq && row.kind === event.kind,
      ).length,
    });
    void this.decisions
      .decide(request, { surface: DECISION_SURFACE_EVENT_TRIAGE })
      .then((outcome) => {
        const actionRoute = outcome.routes.needs_action;
        const classRoute = outcome.routes.event_class;
        const severityRoute = outcome.routes.severity;
        const classAnswer = classRoute.path === 'fallback'
          ? request.fallback.event_class
          : outcome.answers.event_class;
        const severityAnswer = severityRoute.path === 'fallback'
          ? request.fallback.severity
          : outcome.answers.severity;
        // Jev may only route UP (fyi → action-required); see eventTriageRouting.
        const routing: NotificationRouting = eventTriageRouting(outcome);
        const severityLabels = ['low', 'medium', 'high'] as const;
        const severityIndex = Math.min(
          severityLabels.length - 1,
          Math.max(0, Math.round(severityAnswer.score)),
        );
        const detail =
          outcome.provenance.source === 'jev'
            ? `Jev ${classAnswer.choice}/${classRoute.path}; severity ${severityLabels[severityIndex]}/${severityRoute.path}; action ${actionRoute.path} (${actionRoute.metricKind} ${actionRoute.metric.toFixed(2)})`
            : null;
        const original = rule.detail(payload);
        const updated = this.ledger.updateNotificationTriage(
          provisional.id,
          routing,
          [original, detail].filter((part): part is string => part !== null && part !== '').join(' — ') || null,
        );
        if (updated !== null && provisional.routing !== 'action-required' && updated.routing === 'action-required') {
          this.onActionRequired(updated);
        }
      })
      .catch((error: unknown) => {
        this.log('error', 'event decision triage failed; provisional deterministic FYI retained', {
          event_kind: event.kind,
          seq: event.seq,
          error: String(error),
        });
      });
  }

  private recordDerived(
    event: BusEvent,
    payload: Record<string, unknown>,
    routing: NotificationRouting,
    triage: string | null,
  ): NotificationRecord | null {
    const rule = DERIVED_KINDS[event.kind];
    if (rule === undefined) return null;
    try {
      const original = rule.detail(payload);
      return this.post({
        kind: event.kind,
        routing,
        severity: rule.severity,
        title: rule.title(event, payload),
        detail: [original, triage].filter((part): part is string => part !== null && part !== '').join(' — ') || null,
        agentId: event.agentId,
      });
    } catch (error) {
      // The feed is an observer: a derivation failure must never take the
      // write path (which already committed) down.
      this.log('error', 'notification derivation failed', {
        event_kind: event.kind,
        seq: event.seq,
        error: String(error),
      });
      return null;
    }
  }
}

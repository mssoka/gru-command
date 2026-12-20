import { hasRefusedReasonChars, hasVisibleCharacters } from '../notifications/owner-language.js';

/**
 * Typed owner-decision metadata (owner release 2026-10-11).
 *
 * A FOR YOU card is a decision, not an acknowledgement queue: it must
 * present a short title, the precise question, Gru's recommendation (when
 * one exists), concrete options with their consequences, and the full
 * diagnostics behind a disclosure. The metadata is supplied by the
 * producer as a typed object, validated at the server write boundary and
 * rendered as data — NEVER extracted from, or executed from, notification
 * prose. The browser submits the displayed typed decision alongside its
 * option id; the server rejects the choice if the stored decision changed.
 *
 * `reservedClass` records which reserved owner boundary the question
 * falls under, and `whyNotDelegable` records why Silas/Gru cannot safely
 * decide it — both required, so an escalation cannot quietly turn an
 * operational item into an owner chore.
 */

export const OWNER_RESERVED_CLASSES = [
  'scope-design',
  'authority-cost',
  'destructive',
  'merge',
  'lessons',
] as const;
export type OwnerReservedClass = (typeof OWNER_RESERVED_CLASSES)[number];

export const OWNER_RESERVED_CLASS_LABELS: Readonly<Record<OwnerReservedClass, string>> = {
  'scope-design': 'scope or design tradeoff',
  'authority-cost': 'authority or cost beyond delegation',
  destructive: 'destructive or irreversible choice',
  merge: 'merge decision',
  lessons: 'lesson proposal',
};

export interface NotificationDecisionOption {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
}

/** Maximum length of the plain label naming a decision link (#691). */
export const OWNER_DECISION_LINK_LABEL_MAX = 120;

/** An optional provider page on a question card (#691): an https-only URL
 * (no credentials, no alternate port — the same rule as ownerPrs) plus a
 * short plain label that names it to the owner. Opening it only opens the
 * provider page; a link click is never a merge and records nothing. */
export interface NotificationDecisionLink {
  readonly url: string;
  readonly label: string;
}

export interface NotificationDecision {
  /** The precise question the owner is answering (one line). */
  readonly question: string;
  /** One or two sentences of context, in the producer's own words. */
  readonly context: string;
  /** Gru's recommendation, or the explicit no-preference form
   * (`OWNER_NO_RECOMMENDATION_PREFIX` in src/notifications/owner-language.ts).
   * Required by the write boundary; null only survives on a row written by
   * an older build. */
  readonly recommendation: string | null;
  /** The option the recommendation picks, by id (owner pick 2026-11-20): the
   * card marks that choice, so the owner never has to map "choose the first
   * option" onto a button. Optional: a recommendation that is not one of the
   * options, the no-preference form, a discussion-only decision and a row
   * written by an older build have none. It is stated by the producer and
   * never inferred from the recommendation's prose. */
  readonly recommendedOption?: string;
  /** Optional https-only provider link on a question card (#691), shown as
   * the same OPEN PR ↗ action the ready row uses. Absent on decisions that
   * need no external page and on rows written by an older build. */
  readonly link?: NotificationDecisionLink;
  /** What happens if the owner does nothing (issue #570). Required by the
   * write boundary — there is no automatic default, so a producer states the
   * real consequence (OWNER_NOTHING_DEFAULT when nothing changes) — and
   * optional when READING, so a pre-upgrade row still renders its controls
   * with no invented line. */
  readonly ifNothing?: string;
  /** Which reserved owner boundary this decision falls under. */
  readonly reservedClass: OwnerReservedClass;
  /** Why this cannot safely be decided by Silas/Gru. */
  readonly whyNotDelegable: string;
  /** Concrete options (1..4) — every option merely RECORDS the choice. */
  readonly options: readonly NotificationDecisionOption[];
  /** When true, the decision needs discussion with Gru first; options may
   * be empty and the card offers the existing chat route instead of
   * inventing an executable control. */
  readonly discussion: boolean;
}

/** Owner proposals whose PRODUCER may withdraw them undecided, because the
 * thing proposed changed before the owner answered (#351: a raid target's
 * code moved; #427: the repository left managed_repos, or onboarding was
 * turned off; #427 PR 2b: a lane proposed for discard was reconnected to
 * its repository, or swept; #427 PR 3: GC got under its disk budget and
 * above the floor without the proposed reclaim; #523/#565: the request,
 * marker generation or recovery subject proposed for an owner action changed
 * or ended some other way). A `gru.owner-escalation` is the same question
 * asked by Gru: its producer withdraws it through
 * `POST /api/notifications/:id/withdraw` when the condition healed or the
 * proposal went stale. Every other undecided owner row stays open until
 * answered. */
export const PRODUCER_WITHDRAWABLE_KINDS: readonly string[] = ['gru.owner-escalation', 'vector.raid-proposal', 'onboarding.proposal', 'worktree.repo-mismatch',
  'disk.reclaim-proposal', 'owner-approval.directive-abandon', 'owner-approval.rebrief-abandon',
  'owner-approval.recovery-owner-resolution', 'owner-approval.recovery-owner-stop',
  // #702: the automatic-merge question is withdrawn once the owner's config
  // answers it for every managed repository.
  'merge.auto-on',
  // #712: a stop's question is withdrawn once the repository has a new
  // merge setting, which is the owner's new answer.
  'merge.auto-stopped'];

/** #486: a paused sweep's card (`worktree-sweep-paused:<lane>:<pause>`) is
 * withdrawn undecided when its lane is swept without it, or a newer pause of
 * the lane asks about what is running now. */
export const PRODUCER_WITHDRAWABLE_PREFIXES: readonly string[] = ['worktree-sweep-paused:'];

/** True when the row records an owner decision: the recorded time OR the
 * recorded option is present. Both are written together today, but a
 * pre-upgrade/partial row can carry only one, and a recorded choice must never
 * be overwritten, withdrawn or replayed as undecided. Every check that decides
 * whether a card may be closed, withdrawn, re-recorded or given new options
 * uses this one predicate: the ledger's own writers, the HTTP route's
 * `withdrawalVerdict` and each producer's check before it withdraws (Vector's
 * raid reconcile asks the ledger instead and takes its `decision_recorded`
 * refusal). The ledger's bulk resolvers say the same rule in SQL (both columns
 * null = unanswered). A follow-through that needs to know WHICH option was
 * chosen reads `decidedOption`; that is a different question, and the
 * owner-approval service still carries an answer out only when the decision
 * time is recorded. */
export function notificationIsDecided(row: {
  readonly decidedAt: string | null;
  readonly decidedOption: string | null;
}): boolean {
  return row.decidedAt !== null || row.decidedOption !== null;
}

export function producerWithdrawable(kind: string): boolean {
  return PRODUCER_WITHDRAWABLE_KINDS.includes(kind) || PRODUCER_WITHDRAWABLE_PREFIXES.some((prefix) => kind.startsWith(prefix));
}

const OPTION_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Code points that draw as nothing (neither control nor ordinary combining
 * marks): refused anywhere inside a short link label. */
const DRAWN_AS_NOTHING = new Set([0x034f, 0x115f, 0x1160, 0x2800, 0x3164, 0xffa0]);

/** Reject C0 controls (except tab/LF) and DEL without a raw control range
 * literal in the source. */
function hasControlChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x7f) return true;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a) return true;
  }
  return false;
}

function boundedString(
  value: unknown,
  what: string,
  max: number,
  opts: { readonly allowNewlines?: boolean } = {},
): string {
  if (typeof value !== 'string') throw new Error(`${what} must be a string`);
  if (hasControlChars(value)) throw new Error(`${what} must not contain control characters`);
  if (opts.allowNewlines !== true && value.includes('\n')) throw new Error(`${what} must be a single line`);
  const trimmed = value.trim();
  if (trimmed === '') throw new Error(`${what} must not be blank`);
  if (trimmed.length > max) throw new Error(`${what} must be at most ${max} characters`);
  return trimmed;
}

function boundedOptionalString(value: unknown, what: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new Error(`${what} must be a string or null`);
  const trimmed = value.trim();
  if (trimmed === '') return null;
  return boundedString(trimmed, what, max, { allowNewlines: true });
}

/** Strict parse at the write boundary: a malformed decision is a loud
 * producer bug, never a silently dropped owner question. */
/** Validate one concrete option list (1..4 entries). Shared by the
 * escalation write boundary and the supported discussion follow-up that
 * attaches agreed options to an existing discussion-only decision. */
export function parseDecisionOptions(value: unknown): readonly NotificationDecisionOption[] {
  if (!Array.isArray(value)) throw new Error('decision.options must be a list');
  if (value.length > 4) throw new Error('decision.options supports at most 4 options');
  const options: NotificationDecisionOption[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error('decision.options entries must be objects');
    }
    const option = entry as Record<string, unknown>;
    const id = boundedString(option['id'], 'decision option id', 64);
    if (!OPTION_ID.test(id)) {
      throw new Error(`decision option id "${id}" must be a lowercase slug (a-z, 0-9, hyphen)`);
    }
    if (seen.has(id)) throw new Error(`decision option id "${id}" is duplicated`);
    seen.add(id);
    options.push({
      id,
      label: boundedString(option['label'], `decision option "${id}" label`, 120),
      consequence: boundedString(option['consequence'], `decision option "${id}" consequence`, 400, {
        allowNewlines: true,
      }),
    });
  }
  return options;
}

/** ASCII controls/whitespace and Unicode whitespace make a URL ambiguous
 * (WHATWG URL parsing silently strips tab/newline), so the raw link URL
 * refuses them rather than storing a different spelling. */
function hasWhitespaceOrControl(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || /\s/u.test(char)) return true;
  }
  return false;
}

/** The URL rule shared by owner projection links: https only, no
 * credentials, no alternate port, and no whitespace/control characters
 * (the browser's isHttpsUrlOrNull plus the clean-URL guard). */
export function isSafeOwnerLinkUrl(url: string): boolean {
  if (hasWhitespaceOrControl(url)) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' && parsed.port === '';
  } catch {
    return false;
  }
}

/** A short plain label may not hide or reorder text: controls (including
 * tab and line breaks), Unicode format characters (zero-width, bidi, soft
 * hyphen), line/paragraph separators and drawn-as-nothing code points are
 * all refused. Mirrored by the browser's isDecisionLinkLabel so a 201 can
 * never poison the board snapshot. */
function hasForbiddenLinkLabelChars(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
    if (code === 0x2028 || code === 0x2029) return true;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
    if (/\p{Cf}/u.test(char) || DRAWN_AS_NOTHING.has(code)) return true;
  }
  return false;
}

function parseDecisionLink(value: unknown): NotificationDecisionLink | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('decision.link must be an object with url and label');
  }
  const raw = value as Record<string, unknown>;
  const urlRaw = raw['url'];
  if (typeof urlRaw !== 'string') throw new Error('decision.link.url must be a string');
  if (urlRaw.trim() === '') throw new Error('decision.link.url must not be blank');
  if (hasWhitespaceOrControl(urlRaw)) {
    throw new Error('decision.link.url must not contain whitespace or control characters');
  }
  const url = urlRaw;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`decision.link.url "${url}" must be an absolute https URL`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`decision.link.url "${url}" must use https (got ${parsed.protocol})`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error(`decision.link.url "${url}" must not include credentials`);
  }
  if (parsed.port !== '') {
    throw new Error(`decision.link.url "${url}" must not use an alternate port (got ${parsed.port})`);
  }
  const labelRaw = raw['label'];
  if (typeof labelRaw !== 'string') throw new Error('decision.link.label must be a string');
  if (hasForbiddenLinkLabelChars(labelRaw)) {
    throw new Error('decision.link.label must not contain control or invisible characters');
  }
  const label = boundedString(labelRaw, 'decision.link.label', OWNER_DECISION_LINK_LABEL_MAX);
  if (!hasVisibleCharacters(label)) {
    throw new Error('decision.link.label must contain visible characters');
  }
  return { url, label };
}

export function parseNotificationDecision(value: unknown): NotificationDecision {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('decision must be an object');
  }
  const raw = value as Record<string, unknown>;
  const question = boundedString(raw['question'], 'decision.question', 300);
  const context = boundedString(raw['context'], 'decision.context', 600, { allowNewlines: true });
  const recommendation = boundedOptionalString(raw['recommendation'], 'decision.recommendation', 300);
  // Bounded like the recommendation; presence is the write boundary's rule
  // (parser must keep reading legacy rows, which have no such field).
  const ifNothing = boundedOptionalString(raw['ifNothing'], 'decision.ifNothing', 300);
  const reservedClass = raw['reservedClass'];
  if (typeof reservedClass !== 'string' || !(OWNER_RESERVED_CLASSES as readonly string[]).includes(reservedClass)) {
    throw new Error(
      `decision.reservedClass must be one of ${OWNER_RESERVED_CLASSES.join(', ')}`,
    );
  }
  const whyNotDelegable = boundedString(raw['whyNotDelegable'], 'decision.whyNotDelegable', 400, {
    allowNewlines: true,
  });
  const discussionRaw = raw['discussion'];
  if (discussionRaw !== undefined && typeof discussionRaw !== 'boolean') {
    throw new Error('decision.discussion must be a boolean when present');
  }
  const discussion = discussionRaw === true;
  const optionsRaw = raw['options'];
  if (!Array.isArray(optionsRaw)) throw new Error('decision.options must be a list');
  if (optionsRaw.length === 0 && !discussion) {
    throw new Error('decision.options requires at least one option unless decision.discussion is true');
  }
  const options = parseDecisionOptions(optionsRaw);
  // The recommended option names one of THIS decision's options, and only
  // beside a recommendation: an id that matches nothing would mark no
  // choice, and a pick with no stated reason is not advice.
  const recommendedOption = boundedOptionalString(raw['recommendedOption'], 'decision.recommendedOption', 64);
  if (recommendedOption !== null) {
    if (!options.some((option) => option.id === recommendedOption)) {
      throw new Error(
        `decision.recommendedOption "${recommendedOption}" is not one of this decision's option ids (${options.map((option) => option.id).join(', ') || 'it has none'})`,
      );
    }
    if (recommendation === null) {
      throw new Error('decision.recommendedOption needs decision.recommendation: a marked choice states its reason');
    }
  }
  const link = parseDecisionLink(raw['link']);
  return {
    question,
    context,
    recommendation,
    ...(recommendedOption !== null ? { recommendedOption } : {}),
    ...(ifNothing !== null ? { ifNothing } : {}),
    reservedClass: reservedClass as OwnerReservedClass,
    whyNotDelegable,
    options,
    discussion,
    ...(link !== null ? { link } : {}),
  };
}

/** Read-side parse: rows written by an older build or a corrupted column
 * render honestly as "no typed decision" (the caller keeps the detail and
 * shows no invented control), never crash a surface. */
export function parseStoredNotificationDecision(json: string | null): NotificationDecision | null {
  if (json === null || json.trim() === '') return null;
  try {
    return parseNotificationDecision(withoutDanglingLink(withoutDanglingMark(JSON.parse(json))));
  } catch {
    return null;
  }
}

/** Read side only, like the dangling mark: a stored link the boundary
 * would refuse renders no link rather than costing the owner the whole
 * question. The write boundary still refuses such a link loudly. */
function withoutDanglingLink(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  if (record['link'] === undefined || record['link'] === null) return raw;
  try {
    parseDecisionLink(record['link']);
    return raw;
  } catch {
    const { link: _refusedLink, ...rest } = record;
    void _refusedLink;
    return rest;
  }
}

/** Read side only. A stored mark the write boundary would refuse — one that
 * is not text, names none of the stored options, or has no recommendation
 * beside it — marks nothing, and must not cost the owner the whole
 * question: the strict parser would refuse it, and a refused stored
 * decision reads as "no typed decision" (no options, no way to answer).
 * The write boundary still refuses such a mark loudly; this keeps a row
 * readable if one is ever stored anyway. */
function withoutDanglingMark(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const record = raw as Record<string, unknown>;
  const mark = record['recommendedOption'];
  if (mark === undefined || mark === null) return raw;
  const options: readonly unknown[] = Array.isArray(record['options']) ? record['options'] : [];
  const named =
    typeof mark === 'string' &&
    options.some((option) => typeof option === 'object' && option !== null && (option as Record<string, unknown>)['id'] === mark.trim());
  const recommendation = record['recommendation'];
  const reasoned = typeof recommendation === 'string' && recommendation.trim() !== '';
  if (named && reasoned) return raw;
  const { recommendedOption: _refusedMark, ...rest } = record;
  void _refusedMark;
  return rest;
}

export function serializeNotificationDecision(decision: NotificationDecision): string {
  return JSON.stringify(decision);
}

/** The longest note an owner may send with a decision (FOR YOU "Add context
 * or ask"): the same bound as a Plan room card's note (`PLAN_NOTE_MAX_CHARS`
 * in src/ledger/plans.ts), so the two boxes hold the same words. */
export const DECISION_NOTE_MAX_CHARS = 1_000;

export type DecisionNoteRefusalCode = 'note_not_text' | 'note_bad_characters' | 'note_too_long' | 'note_not_taken';

/** A card GC's own code carries out the moment its option is recorded
 * (`producerFollowsDecisionThrough`) takes no note: nobody would read it.
 * Thrown by the center and again at the ledger's write boundary. */
export function noteNotTaken(id: string): DecisionNoteError {
  return new DecisionNoteError(
    'note_not_taken',
    `GC carries out the option you press on "${id}" as it is, so a note would reach nobody. ` +
      'Press the option without a note, or ask Gru first to change what happens',
  );
}

/** A decision note GC will not store. Nothing is recorded when it is thrown:
 * the board keeps the owner's words and says what to change. */
export class DecisionNoteError extends Error {
  constructor(readonly code: DecisionNoteRefusalCode, message: string) {
    super(message);
    this.name = 'DecisionNoteError';
  }
}

/** The owner's note as stored: absent, null or blank after trimming is no
 * note (null). Anything else is plain text of at most
 * {@link DECISION_NOTE_MAX_CHARS} characters after trimming, line breaks and
 * tabs allowed, never cut to fit: a longer note is refused by name. */
export function parseDecisionNote(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new DecisionNoteError('note_not_text', 'note must be text');
  const trimmed = value.replaceAll('\r\n', '\n').trim();
  if (trimmed === '') return null;
  if (hasRefusedReasonChars(trimmed)) {
    throw new DecisionNoteError('note_bad_characters', 'note must not contain control or text-direction characters');
  }
  if (trimmed.length > DECISION_NOTE_MAX_CHARS) {
    throw new DecisionNoteError(
      'note_too_long',
      `note is ${trimmed.length} characters; a note holds at most ${DECISION_NOTE_MAX_CHARS}. Shorten it, or ask Gru in the chat instead`,
    );
  }
  return trimmed;
}

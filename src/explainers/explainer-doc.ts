import {
  echo,
  isAbsent,
  parseBareFlow,
  parseList,
  parseOptionalText,
  parseText,
  Problems,
  type BlueprintFlow,
  type FlowStep,
} from '../plans/blueprint-doc.js';

/**
 * Gru's "How it works" drawings (owner, 2026-12-20): when the owner asks Gru
 * how something works, Gru reads the code, the docs, the board or a plan and
 * draws what he read, in the Blueprint's own diagram. A card in Gru's chat
 * opens it, with Play and "Ask Gru about this step". The internal name is
 * explainer; the owner reads "How it works".
 *
 * Margo's Blueprint draws what is intended; a drawing draws what exists, so
 * it names what Gru read (`sources`): a wrong picture can be traced. Its
 * flow is the Blueprint's flow, held to every lane, step, branch and road
 * rule word for word (`parseBareFlow`), with no plan around it: a step's
 * plan fields stay empty. A drawing is never edited; a correction is a new
 * drawing with a new id.
 *
 * Pure, with no Node import, so the page and its mock import it as it is.
 */

/** `exp-` and twelve lowercase hex digits, made by GC. */
export const EXPLAINER_ID_PATTERN = /^exp-[0-9a-f]{12}$/u;
export const EXPLAINER_TITLE_MAX_CHARS = 120;
export const EXPLAINER_ASKED_MAX_CHARS = 300;
export const EXPLAINER_MIN_SOURCES = 1;
export const EXPLAINER_MAX_SOURCES = 12;
export const EXPLAINER_SOURCE_MAX_CHARS = 200;
/** The fields a drawing is sent with (`POST /api/explainers`). */
export const EXPLAINER_FIELDS = ['title', 'asked', 'sources', 'flow'] as const;

/** A drawing as Gru sends it, parsed: every optional field filled in. */
export interface ExplainerBody {
  /** What the drawing shows ("How a heist gets merged"). */
  readonly title: string;
  /** The owner's question in their words, or null. */
  readonly asked: string | null;
  /** What Gru read to draw it: file paths, docs, "the board", a plan's name. */
  readonly sources: readonly string[];
  /** The Blueprint's flow, with no plan's fields. */
  readonly flow: BlueprintFlow;
}

/** A drawing as GC stores and serves it (`GET /api/explainers/:id`). */
export interface ExplainerDocument extends ExplainerBody {
  readonly id: string;
  readonly createdAt: string;
}

/** One problem with a drawing, by its path in the body (`flow.steps[3].next`). */
export interface ExplainerProblem {
  readonly at: string;
  readonly message: string;
}

/** A drawing refused, with every problem found (up to the Blueprint's
 * `BLUEPRINT_MAX_PROBLEMS`, then a count of the rest), so Gru can fix them
 * all at once. */
export class ExplainerDocumentError extends Error {
  constructor(readonly problems: readonly ExplainerProblem[], readonly more: number) {
    const count = problems.length + more;
    super([
      `the drawing has ${count === 1 ? 'a problem' : `${count} problems`}; fix ${count === 1 ? 'it' : 'them all'} and send the whole drawing again:`,
      ...problems.map((problem) => `- ${problem.at}: ${problem.message}`),
      ...(more > 0 ? [`- and ${more} more`] : []),
    ].join('\n'));
    this.name = 'ExplainerDocumentError';
  }
}

/**
 * Strict parse of a drawing at the write boundary. Returns it as GC stores
 * it; throws an `ExplainerDocumentError` naming every problem by its path.
 * The text rules are the Blueprint's: one line (the question may run over
 * several), trimmed, bounded, and no control, invisible or text-direction
 * characters.
 */
export function parseExplainerBody(value: unknown): ExplainerBody {
  const p = new Problems();
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    p.add('body', `must be an object with ${EXPLAINER_FIELDS.join(', ')}`);
    throw refusal(p);
  }
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(EXPLAINER_FIELDS as readonly string[]).includes(key)) p.add(echo(key), `is not a field here (allowed: ${EXPLAINER_FIELDS.join(', ')})`);
  }
  const title = parseText(p, raw['title'], 'title', { max: EXPLAINER_TITLE_MAX_CHARS });
  const asked = parseOptionalText(p, raw['asked'], 'asked', { max: EXPLAINER_ASKED_MAX_CHARS, multiline: true });
  const sources = parseSources(p, raw['sources']);
  let flow: BlueprintFlow | undefined;
  if (isAbsent(raw['flow'])) p.add('flow', 'is missing: a drawing is its flow, {"lanes": [...], "steps": [...]}');
  else flow = parseBareFlow(p, raw['flow'], 'flow');
  if (p.any || title === undefined || asked === undefined || sources === undefined || flow === undefined) throw refusal(p);
  return { title, asked, sources, flow };
}

function parseSources(p: Problems, value: unknown): readonly string[] | undefined {
  const entries = parseList(p, value, 'sources', EXPLAINER_MAX_SOURCES, EXPLAINER_MIN_SOURCES);
  if (entries === undefined) return undefined;
  const out: string[] = [];
  let whole = true;
  entries.forEach((entry, index) => {
    const source = parseText(p, entry, `sources[${index}]`, { max: EXPLAINER_SOURCE_MAX_CHARS });
    if (source === undefined) whole = false;
    else if (out.includes(source)) p.add(`sources[${index}]`, `"${echo(source)}" is named twice`);
    else out.push(source);
  });
  return whole ? out : undefined;
}

function refusal(p: Problems): ExplainerDocumentError {
  return new ExplainerDocumentError(p.list.map((problem) => ({ at: problem.path, message: problem.detail })), p.more);
}

/** The steps the diagram draws by default: behind-the-scenes ones are shown
 * only when the owner asks. What the chat card counts. */
export function explainerShownSteps(flow: BlueprintFlow): number {
  return flow.steps.filter((step) => !step.behind).length;
}

/** A step of a drawing by its id, or null. */
export function explainerStep(flow: BlueprintFlow, stepId: string): FlowStep | null {
  return flow.steps.find((step) => step.id === stepId) ?? null;
}

import {
  BLUEPRINT_SECTION_KEYS,
  BLUEPRINT_SECTION_TITLES,
  blueprintShownBlock,
  blueprintShownText,
  type BlueprintDocument,
  type BlueprintSectionKey,
  type BuildHeist,
  type BuildPlan,
} from './blueprint-doc.js';
import { buildOrderLines, markdownWithoutHeadings } from './build-plan.js';
import type { PlanPicture } from './pictures.js';

/**
 * Notes on the Blueprint (#693 phase 4, docs/PLAN-ROOM.md "Notes"). The owner
 * selects words in one part of the latest version, or picks a part as a
 * whole, and writes a line about it. Notes wait in a tray until the owner
 * sends them to Margo as one batch; she closes each one, and how she closed
 * it shows: with a new version that changes that part, a card, an
 * assumption, an idea for later, or only a reply. A note closed with only a
 * reply reads as answered, never as done, and the owner can reopen it.
 *
 * Notes are `plan.note.*` events, never rows: this module folds them into
 * what the plan's view shows. It is pure, so the page imports it too.
 */

export const PLAN_NOTE_PARTS = ['section', 'requirement', 'assumption', 'idea', 'build', 'heist', 'picture'] as const;
/** What a note is on: one of the six sections, a requirement by id, one of
 * Margo's assumptions or an idea for later, by key, the build plan as a
 * whole or its order (`build`, key `build`), one heist of it, by key, or a
 * picture of Margo's at one version (`picture`, keyed by its slug). */
export type PlanNotePart = (typeof PLAN_NOTE_PARTS)[number];

/** The key of the one `build` part: the build plan. */
export const PLAN_NOTE_BUILD_KEY = 'build';


/** The three reactions to a picture, offered under it in the large view. */
export const PLAN_PICTURE_REACTIONS = ['like', 'not', 'change'] as const;
/** `like`: "Yes, like this"; `not`: "Not this"; `change`: the owner pins a
 * numbered spot and writes what should change there. */
export type PlanPictureReaction = (typeof PLAN_PICTURE_REACTIONS)[number];

/** Where on a picture a change was pinned: fractions of its width and
 * height from the top-left (0 to 1), and the number the spot keeps for that
 * picture version. */
export interface PlanPictureSpot {
  readonly x: number;
  readonly y: number;
  readonly number: number;
}

/** What a picture note is on: the version of the picture the owner saw, the
 * reaction, and the numbered spot for `change`. */
export interface PlanPictureNoteOn {
  readonly version: number;
  readonly reaction: PlanPictureReaction;
  readonly spot: PlanPictureSpot | null;
}

/** The words a `like` or `not` reaction stands for; a `change` note carries
 * the owner's own line. */
export const PLAN_PICTURE_REACTION_TEXT: Readonly<Record<'like' | 'not', string>> = {
  like: 'Yes, like this.',
  not: 'Not this.',
};

export function isPictureNoteOn(on: { readonly part: string; readonly picture?: PlanPictureNoteOn | null }): on is { readonly part: 'picture'; readonly picture: PlanPictureNoteOn } {
  return on.part === 'picture' && on.picture !== undefined && on.picture !== null;
}

/** Where a note can sit: a part of the Blueprint, or a card waiting for the
 * owner (`card`, keyed by the card's key). Only a Research result sits on a
 * card: the owner's own notes and Challenge's findings are on parts. */
export const PLAN_NOTE_ANCHORS = [...PLAN_NOTE_PARTS, 'card'] as const;
export type PlanNoteAnchor = (typeof PLAN_NOTE_ANCHORS)[number];

export const PLAN_NOTE_FROM = ['owner', 'challenge', 'research'] as const;
/** Who wrote a note: the owner, a Challenge reader whose finding the owner
 * sent on, or a Research the owner sent on. */
export type PlanNoteFrom = (typeof PLAN_NOTE_FROM)[number];

export const PLAN_NOTE_STATUSES = ['draft', 'sent', 'done', 'replied'] as const;
/** `draft`: in the tray, not sent yet; the owner may change it or take it
 * back. `sent`: with Margo. `done`: she closed it with a change to the
 * plan. `replied`: she closed it with only a reply. */
export type PlanNoteStatus = (typeof PLAN_NOTE_STATUSES)[number];

export const PLAN_NOTE_CLOSINGS = ['version', 'card', 'assumption', 'idea', 'reply'] as const;
/** How Margo closed a note: a version she wrote after it was sent changes
 * that part, she asked a card about it, made it one of her assumptions or
 * an idea for later, or she only replied. */
export type PlanNoteClosingKind = (typeof PLAN_NOTE_CLOSINGS)[number];

/** A note's own words. */
export const PLAN_NOTE_TEXT_MAX_CHARS = 1_000;
/** Margo's line when she closes a note. */
export const PLAN_NOTE_REPLY_MAX_CHARS = 500;
/** The tray: notes not sent yet. A send takes them all. */
export const PLAN_NOTES_TRAY_MAX = 20;
/** Notes in the tray and with Margo together. */
export const PLAN_NOTES_OPEN_MAX = 40;
/** A note's id: `N1`, `N2`, … within its plan, never reused. */
export const PLAN_NOTE_ID = /^N[1-9][0-9]{0,5}$/;

/** Where a note is. */
export interface PlanNoteOn {
  readonly part: PlanNoteAnchor;
  /** The section's key, the requirement's id, the assumption's or the
   * idea's key, or the card's. */
  readonly key: string;
  /** The words, as the page shows them (`notePartText`), or null for a note
   * on the part as a whole. One line. On a card: its question as it was
   * asked when the note was made, kept however the card changes since. */
  readonly quote: string | null;
  /** Which time the words show in the part, from 1 (`quoteStarts`); null
   * when `quote` is, and on a card. */
  readonly occurrence: number | null;
  /** The version the owner was reading: the latest when the note was added. */
  readonly revision: number;
  /** Present exactly for a note on a picture (`part: 'picture'`). */
  readonly picture?: PlanPictureNoteOn;
}

/** How Margo closed a note. */
export interface PlanNoteClosing {
  readonly how: PlanNoteClosingKind;
  /** The card's, the assumption's or the idea's key; null for `version`
   * and `reply`. */
  readonly key: string | null;
  /** The latest version when she closed it. For `version`, the one that
   * changed the part. */
  readonly revision: number;
  /** Her line, which the owner reads on the note. */
  readonly reply: string;
  readonly at: string;
}

export interface PlanNoteSending {
  readonly at: string;
  /** The owner message that carried it to Margo. */
  readonly messageId: number;
  /** The latest version when it was sent. A `version` closing must come
   * after this one. */
  readonly revision: number;
}

/** The finding a note came from: a reader's, which the owner sent on
 * (src/plans/challenge.ts). */
export interface PlanNoteFinding {
  readonly run: string;
  readonly id: string;
  /** Who found it: `skeptic`, `newcomer` or `audience`. */
  readonly reader: string;
}

/** The Research a note came from (src/plans/research.ts): its run. */
export interface PlanNoteResearch {
  readonly run: string;
}

export interface PlanNote {
  readonly id: string;
  /** `owner`: their own words. `challenge`: a reader's finding the owner
   * sent on, its words the reader's. `research`: a Research result the
   * owner sent on, its words the researcher's answer. */
  readonly from: PlanNoteFrom;
  /** The finding of a `challenge` note; null otherwise. */
  readonly finding: PlanNoteFinding | null;
  /** The Research of a `research` note; null otherwise. */
  readonly research: PlanNoteResearch | null;
  readonly text: string;
  readonly on: PlanNoteOn;
  readonly status: PlanNoteStatus;
  readonly addedAt: string;
  /** Its latest send; null while it is in the tray. */
  readonly sent: PlanNoteSending | null;
  /** How Margo closed it; null until she does, and again once the owner
   * reopens it. */
  readonly closing: PlanNoteClosing | null;
  /** Her earlier closings, oldest first, each one the owner reopened. */
  readonly earlier: readonly PlanNoteClosing[];
}

function isSectionKey(key: string): key is BlueprintSectionKey {
  return (BLUEPRINT_SECTION_KEYS as readonly string[]).includes(key);
}

/**
 * The text of a part as the page shows it, where a note's words are found:
 * a section's Markdown and a requirement's line through the page's own
 * rules (`blueprintShownBlock`), an assumption's or an idea's words as they
 * are, the build plan's order (`buildOrderShown`) and a heist's own words
 * (`heistShown`). Undefined when the document has no such part; null for a
 * section left empty.
 */
export function notePartText(doc: BlueprintDocument, part: PlanNotePart, key: string): string | null | undefined {
  switch (part) {
    case 'section': return isSectionKey(key) ? blueprintShownBlock(doc, key) : undefined;
    case 'requirement': return doc.requirements.some((requirement) => requirement.id === key) ? blueprintShownBlock(doc, key) : undefined;
    case 'assumption': return doc.assumptions.find((assumption) => assumption.key === key)?.says;
    case 'idea': return doc.ideas.find((idea) => idea.key === key)?.text;
    case 'build': return key === PLAN_NOTE_BUILD_KEY && doc.build !== null ? buildOrderShown(doc.build) : undefined;
    case 'heist': {
      const heist = doc.build?.heists.find((candidate) => candidate.key === key);
      return heist === undefined ? undefined : heistShown(heist);
    }
    case 'picture': return undefined;
  }
}

/**
 * The build plan's order as the page shows it, where words in it are found:
 * one line per wave ("First: Shared list and Barcode scanning, at the same
 * time."), and a later wave of several as its lead, then one line per heist.
 */
export function buildOrderShown(build: BuildPlan): string {
  return buildOrderLines(build)
    .flatMap((line) => (line.said === '' ? [line.text, ...line.items.map((item) => item.text)] : [line.text]))
    .join('\n');
}

/**
 * A heist's own words as the page shows them: its title, its goal, then how
 * anyone can tell it works, each through the page's rules. GC's words beside
 * them ("Builds R1", "Waits on you", "Done when:") are not the heist's and
 * are left out.
 */
export function heistShown(heist: BuildHeist): string {
  return [heist.title, blueprintShownText(markdownWithoutHeadings(heist.goal)), blueprintShownText(markdownWithoutHeadings(heist.verify))].join('\n');
}

/** Words as the owner reads them: a run of spaces is one space, and a
 * line's spaces at either end are not seen. */
function asRead(text: string): string {
  return text.split('\n').map((line) => line.replace(/[ \t]+/gu, ' ').trim()).join('\n');
}

/**
 * What the owner reads of a part, to tell whether a version changed it: its
 * words as the page shows them (`notePartText`), with what the page shows
 * beside them: whether a requirement is dropped, where an assumption shows,
 * what a heist builds and waits on and why, and for the build plan as a
 * whole every heist as it shows. Keys, spacing and
 * the order fields are stored in are not seen. Undefined when the document
 * has no such part.
 */
export function notePartSeen(doc: BlueprintDocument, part: PlanNotePart, key: string): string | undefined {
  const shown = notePartText(doc, part, key);
  if (shown === undefined) return undefined;
  const words = asRead(shown ?? '');
  const beside = ((): unknown => {
    switch (part) {
      case 'requirement': return doc.requirements.find((requirement) => requirement.id === key)?.dropped;
      case 'assumption': {
        const assumption = doc.assumptions.find((candidate) => candidate.key === key);
        return [assumption?.on ?? null, assumption?.quote === null || assumption?.quote === undefined ? null : asRead(assumption.quote)];
      }
      case 'heist': {
        const heist = doc.build?.heists.find((candidate) => candidate.key === key);
        return heist === undefined ? null : [heist.covers, heist.after.map((after) => titleOf(doc, after)), asRead(heist.because ?? '')];
      }
      // The build plan as a whole shows every heist in it.
      case 'build': return doc.build?.heists.map((heist) => notePartSeen(doc, 'heist', heist.key));
      default: return null;
    }
  })();
  return JSON.stringify([words, beside]);
}

function titleOf(doc: BlueprintDocument, heist: string): string {
  return asRead(doc.build?.heists.find((candidate) => candidate.key === heist)?.title ?? heist);
}

/** Whether `words` (a part's words as the owner read them) still show in
 * a part of the same kind of `doc`, under any key. */
function wordsStillThere(doc: BlueprintDocument, part: PlanNotePart, words: string): boolean {
  const keys = ((): readonly string[] => {
    switch (part) {
      case 'section': return BLUEPRINT_SECTION_KEYS;
      case 'requirement': return doc.requirements.map((requirement) => requirement.id);
      case 'assumption': return doc.assumptions.map((assumption) => assumption.key);
      case 'idea': return doc.ideas.map((idea) => idea.key);
      case 'build': return doc.build === null ? [] : [PLAN_NOTE_BUILD_KEY];
      case 'heist': return doc.build?.heists.map((heist) => heist.key) ?? [];
      case 'picture': return [];
    }
  })();
  return keys.some((key) => {
    const shown = notePartText(doc, part, key);
    return shown !== undefined && shown !== null && asRead(shown) === words;
  });
}

/** Whether `text` reads, as the owner reads it, as the words of one of
 * `doc`'s parts of this kind, under any key: an assumption or an idea for
 * later that was there in other words or under another key is not new. */
export function partWordsIn(doc: BlueprintDocument, part: PlanNotePart, text: string): boolean {
  return wordsStillThere(doc, part, asRead(text));
}

/**
 * Whether `after` changed a part from what `before` showed, as the owner
 * reads it (`notePartSeen`). A part that is gone counts only when its words
 * are gone too: one moved to another key, with the same words, is not a
 * change. A part that was not there and is now, is.
 */
export function notePartChanged(before: BlueprintDocument, after: BlueprintDocument, part: PlanNotePart, key: string): boolean {
  const was = notePartSeen(before, part, key);
  const is = notePartSeen(after, part, key);
  if (is !== undefined) return was !== is;
  if (was === undefined) return false;
  const words = notePartText(before, part, key);
  return !wordsStillThere(after, part, asRead(words ?? ''));
}

/** Where `quote` starts in `text`, every time, in order; a time may overlap
 * the one before it ("aa" is in "aaa" twice). A note's `occurrence` counts
 * these from 1. */
export function quoteStarts(text: string, quote: string): readonly number[] {
  const starts: number[] = [];
  if (quote === '') return starts;
  for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) starts.push(at);
  return starts;
}

/** Where a note sits as the owner and Margo read its name: `the section
 * "What done looks like"`, `requirement R3`, `the assumption "sync"`, `the
 * idea for later "dark-mode"`, `the build plan`, `the heist "quick-add" of
 * the build plan`, `the picture "home", version 2`, or, for a Research
 * result on a waiting card, `the card "Where does the list live?"` with the
 * card's question as it was asked. */
export function notePartName(part: PlanNoteAnchor, key: string, detail: string | number | null | undefined = null): string {
  switch (part) {
    case 'section': return isSectionKey(key) ? `the section "${BLUEPRINT_SECTION_TITLES[key]}"` : `the section "${key}"`;
    case 'requirement': return `requirement ${key}`;
    case 'assumption': return `the assumption "${key}"`;
    case 'idea': return `the idea for later "${key}"`;
    case 'build': return 'the build plan';
    case 'heist': return `the heist "${key}" of the build plan`;
    case 'picture': return `the picture "${key}"${typeof detail === 'number' ? `, version ${detail}` : ''}`;
    case 'card': return `the card "${typeof detail === 'string' ? detail : key}"`;
  }
}

/** Where a note sits, as the owner and Margo read it: a part's name
 * (`notePartName`), or `the card "Where does the list live?"` with the
 * card's question as it was asked. */
export function noteOnName(on: Pick<PlanNoteOn, 'part' | 'key' | 'quote'>): string {
  return notePartName(on.part, on.key, on.quote);
}

/** Whether a sent note's words are still where it was put, in `doc` (the
 * latest version): `here`, `words-gone` (the part is there without them) or
 * `part-gone`. A note on a part as a whole is `here` while the part is. A
 * note on a card is `here`: what became of the card is told from the
 * card itself. */
export function noteStillThere(doc: BlueprintDocument | null, on: PlanNoteOn, pictures?: readonly Pick<PlanPicture, 'key' | 'version'>[]): 'here' | 'words-gone' | 'part-gone' {
  if (on.part === 'card') return 'here';
  if (on.part === 'picture') {
    if (pictures === undefined) return 'here';
    const version = on.picture?.version;
    return pictures.some((picture) => picture.key === on.key && picture.version === version) ? 'here' : 'part-gone';
  }
  const text = doc === null ? undefined : notePartText(doc, on.part, on.key);
  if (text === undefined) return 'part-gone';
  if (on.quote === null) return 'here';
  return text !== null && text.includes(on.quote) ? 'here' : 'words-gone';
}

/** The words of a picture as GC read them out: its title, description and
 * the drawing's own words in reading order, one string (data, quoted in
 * Margo's prompt and named in the tray). */
export function pictureNoteWords(picture: Pick<PlanPicture, 'title' | 'description' | 'reads'>): string {
  return [picture.title, picture.description, ...picture.reads].join('\n');
}

export const PLAN_NOTE_EVENT_KINDS = [
  'plan.note.added',
  'plan.note.changed',
  'plan.note.withdrawn',
  'plan.note.sent',
  'plan.note.resolved',
  'plan.note.reopened',
] as const;
export type PlanNoteEventKind = (typeof PLAN_NOTE_EVENT_KINDS)[number];

/** One `plan.note.*` event as the ledger stored it, in order. */
export interface PlanNoteEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
}

/** A stored note event that does not read as GC writes them. */
export class PlanNoteEventError extends Error {
  constructor(seq: number, detail: string) {
    super(`plan note event ${seq} ${detail}; the events table holds a note GC did not write`);
    this.name = 'PlanNoteEventError';
  }
}

type Raw = Record<string, unknown>;

function field(event: PlanNoteEvent, raw: Raw, name: string): string {
  const value = raw[name];
  if (typeof value !== 'string') throw new PlanNoteEventError(event.seq, `has no "${name}"`);
  return value;
}

function count(event: PlanNoteEvent, raw: Raw, name: string): number {
  const value = raw[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PlanNoteEventError(event.seq, `has no whole "${name}"`);
  return value;
}

function oneOf<T extends string>(event: PlanNoteEvent, raw: Raw, name: string, allowed: readonly T[]): T {
  const value = field(event, raw, name);
  if (!(allowed as readonly string[]).includes(value)) throw new PlanNoteEventError(event.seq, `has "${name}" "${value}"`);
  return value as T;
}

function nullable(event: PlanNoteEvent, raw: Raw, name: string): string | null {
  return raw[name] === null ? null : field(event, raw, name);
}

function findingOf(event: PlanNoteEvent, from: PlanNoteFrom, value: unknown): PlanNoteFinding | null {
  if (from !== 'challenge') {
    if (value !== undefined && value !== null) throw new PlanNoteEventError(event.seq, `is a note from ${from} with a finding`);
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PlanNoteEventError(event.seq, 'has no "finding"');
  const raw = value as Raw;
  return { run: field(event, raw, 'run'), id: field(event, raw, 'id'), reader: field(event, raw, 'reader') };
}

function researchOf(event: PlanNoteEvent, from: PlanNoteFrom, value: unknown): PlanNoteResearch | null {
  if (from !== 'research') {
    if (value !== undefined && value !== null) throw new PlanNoteEventError(event.seq, `is a note from ${from} with a Research`);
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PlanNoteEventError(event.seq, 'has no "research"');
  return { run: field(event, value as Raw, 'run') };
}

function whole(event: PlanNoteEvent, raw: Raw, name: string, min: number): number {
  const value = raw[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw new PlanNoteEventError(event.seq, `has no whole "${name}"`);
  return value;
}

function pictureOnOf(event: PlanNoteEvent, value: unknown): PlanPictureNoteOn {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PlanNoteEventError(event.seq, 'has no "picture" on');
  const raw = value as Raw;
  const version = count(event, raw, 'version');
  const reaction = oneOf(event, raw, 'reaction', PLAN_PICTURE_REACTIONS);
  const spotValue = raw['spot'];
  let spot: PlanPictureSpot | null;
  if (spotValue === null) spot = null;
  else if (typeof spotValue === 'object' && !Array.isArray(spotValue)) {
    const spotRaw = spotValue as Raw;
    const x = spotRaw['x'];
    const y = spotRaw['y'];
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1 || typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) {
      throw new PlanNoteEventError(event.seq, 'has an invalid picture spot');
    }
    spot = { x, y, number: count(event, spotRaw, 'number') };
  } else throw new PlanNoteEventError(event.seq, 'has an invalid picture spot');
  if ((reaction === 'change') !== (spot !== null)) throw new PlanNoteEventError(event.seq, 'has a picture spot that does not fit its reaction');
  return { version, reaction, spot };
}

function onOf(event: PlanNoteEvent, value: unknown, from: PlanNoteFrom): PlanNoteOn {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new PlanNoteEventError(event.seq, 'has no "on"');
  const raw = value as Raw;
  const part = oneOf(event, raw, 'part', PLAN_NOTE_ANCHORS);
  if (part === 'card') {
    // Only a Research result sits on a card, with the card's question.
    if (from !== 'research') throw new PlanNoteEventError(event.seq, `puts a note from ${from} on a card`);
    return { part, key: field(event, raw, 'key'), quote: field(event, raw, 'quote'), occurrence: null, revision: count(event, raw, 'revision') };
  }
  if (part === 'picture') {
    const quote = nullable(event, raw, 'quote');
    if (quote !== null) throw new PlanNoteEventError(event.seq, 'has a picture note with words quoted');
    if (raw['occurrence'] !== null && raw['occurrence'] !== undefined) throw new PlanNoteEventError(event.seq, 'has a picture note with an occurrence');
    return {
      part, key: field(event, raw, 'key'), quote: null, occurrence: null,
      revision: whole(event, raw, 'revision', 0),
      picture: pictureOnOf(event, raw['picture']),
    };
  }
  if (raw['picture'] !== undefined && raw['picture'] !== null) throw new PlanNoteEventError(event.seq, 'has a picture on a note that is not on a picture');
  const quote = nullable(event, raw, 'quote');
  return {
    part,
    key: field(event, raw, 'key'),
    quote,
    occurrence: quote === null ? null : count(event, raw, 'occurrence'),
    revision: count(event, raw, 'revision'),
  };
}

/** An event GC could not read, and the note it cost. */
export interface PlanNoteUnreadable {
  readonly seq: number;
  /** The note it names; null when it names none GC can read. */
  readonly note: string | null;
  readonly error: PlanNoteEventError;
}

export interface PlanNotesRead {
  readonly notes: readonly PlanNote[];
  /** Each event that does not read as GC writes them: the note it names is
   * left out from there on, never guessed at, and the rest of the plan's
   * notes read on. A later version of GC may have written it (a rollback). */
  readonly unreadable: readonly PlanNoteUnreadable[];
}

/** The note ids an event names, as far as they can be read. */
function namedNotes(payload: unknown): readonly string[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return [];
  const raw = payload as Raw;
  if (typeof raw['note'] === 'string') return [raw['note']];
  return Array.isArray(raw['notes']) ? raw['notes'].filter((id): id is string => typeof id === 'string') : [];
}

/**
 * A plan's notes from its `plan.note.*` events, oldest first: what the plan's
 * view shows. A note taken back is left out. An event GC would not have
 * written (a note added twice, a change to a note that is not in the tray,
 * a field missing) costs the note it names, not the plan: that note is
 * left out and the event listed in `unreadable`; nothing is guessed.
 */
export function readPlanNotes(events: readonly PlanNoteEvent[]): PlanNotesRead {
  const notes = new Map<string, PlanNote>();
  const unreadable: PlanNoteUnreadable[] = [];
  const lost = new Set<string>();
  for (const event of events) {
    const ids = namedNotes(event.payload);
    // The note this event is about is already lost: so is the event.
    if (ids.length > 0 && ids.every((id) => lost.has(id))) continue;
    const kept = ids.some((id) => lost.has(id)) ? { ...event, payload: { ...(event.payload as Raw), notes: ids.filter((id) => !lost.has(id)) } } : event;
    try {
      applyNoteEvent(notes, kept);
    } catch (error) {
      if (!(error instanceof PlanNoteEventError)) throw error;
      unreadable.push({ seq: event.seq, note: ids[0] ?? null, error });
      for (const id of ids) {
        lost.add(id);
        notes.delete(id);
      }
    }
  }
  return { notes: [...notes.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))), unreadable };
}

/** `readPlanNotes`, strictly: throws the first event's `PlanNoteEventError`. */
export function foldPlanNotes(events: readonly PlanNoteEvent[]): readonly PlanNote[] {
  const read = readPlanNotes(events);
  const first = read.unreadable[0];
  if (first !== undefined) throw first.error;
  return read.notes;
}

function applyNoteEvent(notes: Map<string, PlanNote>, event: PlanNoteEvent): void {
  const need = (event: PlanNoteEvent, id: string, status: readonly PlanNoteStatus[]): PlanNote => {
    const note = notes.get(id);
    if (note === undefined) throw new PlanNoteEventError(event.seq, `names note ${id}, which is not there`);
    if (!status.includes(note.status)) throw new PlanNoteEventError(event.seq, `names note ${id}, which is ${note.status}`);
    return note;
  };
  if (typeof event.payload !== 'object' || event.payload === null || Array.isArray(event.payload)) throw new PlanNoteEventError(event.seq, 'has no payload');
  const raw = event.payload as Raw;
  const at = field(event, raw, 'at');
  switch (event.kind) {
    case 'plan.note.added': {
      const id = field(event, raw, 'note');
      if (notes.has(id)) throw new PlanNoteEventError(event.seq, `adds note ${id} again`);
      const from = oneOf(event, raw, 'from', PLAN_NOTE_FROM);
      notes.set(id, {
        id, from, finding: findingOf(event, from, raw['finding']), research: researchOf(event, from, raw['research']),
        text: field(event, raw, 'text'), on: onOf(event, raw['on'], from),
        status: 'draft', addedAt: at, sent: null, closing: null, earlier: [],
      });
      break;
    }
    case 'plan.note.changed': {
      const note = need(event, field(event, raw, 'note'), ['draft']);
      notes.set(note.id, { ...note, text: field(event, raw, 'text') });
      break;
    }
    case 'plan.note.withdrawn':
      notes.delete(need(event, field(event, raw, 'note'), ['draft', 'sent']).id);
      break;
    case 'plan.note.sent': {
      const ids = raw['notes'];
      if (!Array.isArray(ids) || ids.length === 0) throw new PlanNoteEventError(event.seq, 'sends no notes');
      const sent: PlanNoteSending = { at, messageId: count(event, raw, 'messageId'), revision: count(event, raw, 'revision') };
      for (const id of ids) {
        if (typeof id !== 'string') throw new PlanNoteEventError(event.seq, 'sends a note with no id');
        const note = need(event, id, ['draft']);
        notes.set(id, { ...note, status: 'sent', sent });
      }
      break;
    }
    case 'plan.note.resolved': {
      const note = need(event, field(event, raw, 'note'), ['sent']);
      const how = oneOf(event, raw, 'how', PLAN_NOTE_CLOSINGS);
      const closing: PlanNoteClosing = { how, key: nullable(event, raw, 'key'), revision: count(event, raw, 'revision'), reply: field(event, raw, 'reply'), at };
      notes.set(note.id, { ...note, status: how === 'reply' ? 'replied' : 'done', closing });
      break;
    }
    case 'plan.note.reopened': {
      const note = need(event, field(event, raw, 'note'), ['done', 'replied']);
      notes.set(note.id, { ...note, status: 'draft', sent: null, closing: null, earlier: [...note.earlier, note.closing!] });
      break;
    }
  }
}

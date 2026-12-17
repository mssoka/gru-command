/**
 * Pictures in a plan (#693 phase 5, docs/PLAN-ROOM.md "Pictures"): Margo's
 * drawn screens (src/plans/drawing.ts), and pictures and clips from files.
 * Each has a key Margo chooses; drawing or posting a key again makes its next
 * version, and nothing is ever deleted while the plan is kept.
 *
 * A card, an option, a section of the Blueprint or one of her replies names
 * pictures by key; GC pins each to the version it was when written
 * (`home@2`), so an earlier version of the Blueprint, a card's wording or a
 * message shows what was there. Two to six stills make a flip-through; a
 * clip is shown alone.
 *
 * Pictures are `plan.picture.*` events, never rows: this module folds them.
 * It is pure, so the page imports it too.
 */

import { hasRefusedReasonChars } from '../notifications/owner-language.js';
import { filmAddressCheck, FILM_ID } from './film.js';

export const PICTURE_KINDS = ['drawing', 'picture', 'clip'] as const;
/** `drawing`: GC's SVG from Margo's; `picture`: a still from a file;
 * `clip`: a short video from a file. */
export type PictureKind = (typeof PICTURE_KINDS)[number];

export const PICTURE_MEDIA_TYPES = ['image/svg+xml', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4'] as const;
export type PictureMediaType = (typeof PICTURE_MEDIA_TYPES)[number];

/** A key: a slug Margo chooses, unique in the plan. */
export const PICTURE_KEY = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** Keys the picture routes themselves use (`POST …/pictures/show`): a
 * drawing or a file cannot be named for one, or its upload would be read
 * as that route. */
export const RESERVED_PICTURE_KEYS: readonly string[] = ['show'];
export const PICTURE_KEY_RESERVED_MESSAGE = 'the picture key "show" is reserved: POST /api/plans/:id/pictures/show shows pictures under a reply, so choose another key';

export function pictureKeyProblem(key: string): string | null {
  if (!PICTURE_KEY.test(key)) return 'must be a lowercase slug (a-z, 0-9, hyphen), at most 48 characters';
  if (RESERVED_PICTURE_KEYS.includes(key)) return PICTURE_KEY_RESERVED_MESSAGE;
  return null;
}
/** A reference as written: `home`, or `home@2` for one version. */
export const PICTURE_REF = /^([a-z0-9][a-z0-9-]{0,47})(?:@([1-9][0-9]{0,4}))?$/;
/** Pictures in one figure: one, or a flip-through of two to six. */
export const PICTURES_PER_FIGURE_MAX = 6;
/** Versions a plan holds, of every key together. */
export const PLAN_PICTURES_MAX = 60;
/** Bytes a plan's pictures hold together. */
export const PLAN_PICTURE_BYTES_MAX = 200_000_000;
/** New versions in one of Margo's turns. */
export const PICTURES_PER_TURN_MAX = 8;
/** A picture or clip from a file: PR media's cap. */
export const PICTURE_FILE_MAX_BYTES = 10_000_000;

export const PLAN_PICTURE_ADDED = 'plan.picture.added';
/** During her turn Margo asks for pictures to go with her reply. */
export const PLAN_PICTURE_SHOW = 'plan.picture.show';
/** Her reply was recorded: these pictures are shown under it. */
export const PLAN_PICTURE_SHOWN = 'plan.picture.shown';
export const PLAN_PICTURE_EVENT_KINDS = [PLAN_PICTURE_ADDED, PLAN_PICTURE_SHOW, PLAN_PICTURE_SHOWN] as const;

/** The owner's own picture or clip attached to a message in the plan's
 * conversation (#693 phase 5 part 2). It is GC's copy, stored under the
 * plan's own folder; the message view folds it on. */
export const OWNER_MEDIA_KINDS = ['picture', 'clip'] as const;
export type OwnerMediaKind = (typeof OWNER_MEDIA_KINDS)[number];
export const OWNER_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4'] as const;
export type OwnerMediaType = (typeof OWNER_MEDIA_TYPES)[number];
export const OWNER_MEDIA_PER_PLAN_MAX = 40;
export const OWNER_MEDIA_BYTES_MAX = 100_000_000;
export const OWNER_MEDIA_NAME_MAX_CHARS = 200;
export const PLAN_MESSAGE_MEDIA_ADDED = 'plan.message.media.added';

/** What a message's attachment shows the page and the planner: never a
 * path or a hash. `addedBy` names who put it there (the owner). */
export interface PlanMessageMedia {
  readonly kind: OwnerMediaKind;
  readonly mediaType: OwnerMediaType;
  readonly bytes: number;
  /** The owner's own label for the file, if they gave one (data only). */
  readonly name: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly addedBy: 'owner';
  readonly at: string;
}

/** A message's attachment as stored: where GC's copy is and its hash. */
export interface StoredPlanMessageMedia extends PlanMessageMedia {
  readonly sha256: string;
  readonly file: string;
}

export interface PlanMessageMediaEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly ts: string;
}

const OWNER_FILE = /^o-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|gif|webp|webm|mp4)$/;

/** One `plan.message.media.added` event read back; null when it does not
 * read as GC writes them (never served, never shown). */
export function readOwnerMediaAdded(event: PlanMessageMediaEvent): { readonly messageId: number; readonly media: StoredPlanMessageMedia } | null {
  if (event.kind !== PLAN_MESSAGE_MEDIA_ADDED || !isRecord(event.payload)) return null;
  const p = event.payload;
  const messageId = p['messageId'];
  const raw = p['media'];
  if (typeof messageId !== 'number' || !Number.isSafeInteger(messageId) || messageId < 1 || !isRecord(raw)) return null;
  const { kind, mediaType, bytes, name, width, height, sha256, file } = raw;
  if (typeof kind !== 'string' || !(OWNER_MEDIA_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof mediaType !== 'string' || !(OWNER_MEDIA_TYPES as readonly string[]).includes(mediaType)) return null;
  if ((kind === 'clip') !== mediaType.startsWith('video/')) return null;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > PICTURE_FILE_MAX_BYTES) return null;
  if (name !== null && (typeof name !== 'string' || name === '' || name.trim() !== name || [...name].length > OWNER_MEDIA_NAME_MAX_CHARS || name.includes('\n') || hasRefusedReasonChars(name))) return null;
  const size = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);
  if (!size(width) || !size(height)) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof file !== 'string' || !OWNER_FILE.test(file)) return null;
  const at = typeof raw['at'] === 'string' ? raw['at'] : event.ts;
  return {
    messageId,
    media: {
      kind: kind as OwnerMediaKind, mediaType: mediaType as OwnerMediaType, bytes, name, width, height,
      addedBy: 'owner', at, sha256, file,
    },
  };
}

/** Every message's attachment, by message id, oldest event first (a second
 * event for one message does not replace the first, as GC writes one). */
export function foldMessageMedia(events: readonly PlanMessageMediaEvent[]): ReadonlyMap<number, StoredPlanMessageMedia> {
  const media = new Map<number, StoredPlanMessageMedia>();
  for (const event of events) {
    const read = readOwnerMediaAdded(event);
    if (read === null || media.has(read.messageId)) continue;
    media.set(read.messageId, read.media);
  }
  return media;
}

export function messageMediaView(media: StoredPlanMessageMedia): PlanMessageMedia {
  const { kind, mediaType, bytes, name, width, height, addedBy, at } = media;
  return { kind, mediaType, bytes, name, width, height, addedBy, at };
}

/** Where a picture came from when GC's camera filmed it from the web
 * (#722): data, never Margo's own picture. */
export interface PictureFilmed {
  readonly film: string;
  readonly url: string;
  readonly site: string;
  readonly at: string;
}

/** One version of one picture, as the plan's view gives it. */
export interface PlanPicture {
  readonly key: string;
  /** From 1, one more each time the key is drawn or posted again. */
  readonly version: number;
  readonly kind: PictureKind;
  readonly mediaType: PictureMediaType;
  /** Margo's title: what a screen reader names it by; for a film picture,
   * GC's label "Filmed from <site>, <date>" (never Margo's words). */
  readonly title: string;
  /** Margo's description: what it is for; for a film picture, the address
   * and what it is (never Margo's words). */
  readonly description: string;
  /** A drawing's own words in reading order, one line each, worked out by
   * GC; empty for a picture or a clip. */
  readonly reads: readonly string[];
  /** A drawing's size in its own units; null for a picture or a clip. */
  readonly width: number | null;
  readonly height: number | null;
  readonly bytes: number;
  readonly addedAt: string;
  /** Present only on a picture GC's camera filmed from the web. */
  readonly filmed?: PictureFilmed;
}

/** A picture's version as stored: the view's fields and where its file is. */
export interface StoredPlanPicture extends PlanPicture {
  readonly sha256: string;
  /** The file's name in the plan's picture folder: GC's own, never a key. */
  readonly file: string;
  /** Margo's turn that made it; 0 for a picture a heist posted with its
   * own job token (#745). */
  readonly turn: number;
  /** Present only on a picture a heist posted with its job token (#745). */
  readonly by?: { readonly jobId: string; readonly heist: string };
}

export interface PlanPictureEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
  readonly ts: string;
}

type Raw = Record<string, unknown>;

function isRecord(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const FILE = /^p-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:json|png|jpg|gif|webp|webm|mp4)$/;

/** One `plan.picture.added` event read back; null when it does not read as
 * GC writes them (that version is left out, never served). */
export function readPictureAdded(event: PlanPictureEvent): StoredPlanPicture | null {
  if (event.kind !== PLAN_PICTURE_ADDED || !isRecord(event.payload)) return null;
  const p = event.payload;
  const { key, version, kind, mediaType, title, description, reads, width, height, bytes, sha256, file, turn } = p;
  if (typeof key !== 'string' || pictureKeyProblem(key) !== null) return null;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
  if (typeof kind !== 'string' || !(PICTURE_KINDS as readonly string[]).includes(kind)) return null;
  if (typeof mediaType !== 'string' || !(PICTURE_MEDIA_TYPES as readonly string[]).includes(mediaType)) return null;
  if ((kind === 'drawing') !== (mediaType === 'image/svg+xml') || (kind === 'clip') !== mediaType.startsWith('video/')) return null;
  if (typeof title !== 'string' || title === '' || typeof description !== 'string' || description === '') return null;
  if (!Array.isArray(reads) || reads.some((line) => typeof line !== 'string')) return null;
  const size = (value: unknown): value is number | null => value === null || (typeof value === 'number' && Number.isFinite(value) && value > 0);
  if (!size(width) || !size(height) || (kind === 'drawing') !== (width !== null && height !== null)) return null;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0) return null;
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) return null;
  if (typeof file !== 'string' || !FILE.test(file) || (kind === 'drawing') !== file.endsWith('.json')) return null;
  if (typeof turn !== 'number' || !Number.isSafeInteger(turn) || turn < 0) return null;
  let filmed: PictureFilmed | undefined;
  if (p['filmed'] !== undefined) {
    const raw = p['filmed'];
    if (!isRecord(raw) || Object.keys(raw).some((field) => !['film', 'url', 'site', 'at'].includes(field))) return null;
    const film = raw['film'];
    const address = filmAddressCheck(raw['url']);
    const site = raw['site'];
    const at = raw['at'];
    if (typeof film !== 'string' || !FILM_ID.test(film) || !address.ok || typeof site !== 'string' || site === '' || typeof at !== 'string' || at === '') return null;
    filmed = { film, url: address.url, site, at };
  }
  let by: { readonly jobId: string; readonly heist: string } | undefined;
  if (p['by'] !== undefined) {
    const raw = p['by'];
    if (!isRecord(raw) || Object.keys(raw).some((field) => !['jobId', 'heist'].includes(field))) return null;
    const jobId = raw['jobId'];
    const heist = raw['heist'];
    if (typeof jobId !== 'string' || jobId === '' || typeof heist !== 'string' || heist === '') return null;
    by = { jobId, heist };
  }
  return {
    key, version, kind: kind as PictureKind, mediaType: mediaType as PictureMediaType, title, description, reads: reads as string[],
    width, height, bytes, sha256, file, turn, addedAt: typeof p['at'] === 'string' ? p['at'] : event.ts,
    ...(filmed === undefined ? {} : { filmed }),
    ...(by === undefined ? {} : { by }),
  };
}

/** A plan's pictures, every version, oldest first. */
export function foldPlanPictures(events: readonly PlanPictureEvent[]): readonly StoredPlanPicture[] {
  const pictures: StoredPlanPicture[] = [];
  for (const event of events) {
    const picture = readPictureAdded(event);
    if (picture === null) continue;
    // A version is written once; a second event for it is not GC's.
    if (pictures.some((other) => other.key === picture.key && other.version === picture.version)) continue;
    pictures.push(picture);
  }
  return pictures;
}

/** What a reply shows, by the message's id. */
export function foldShownPictures(events: readonly PlanPictureEvent[]): ReadonlyMap<number, readonly string[]> {
  const shown = new Map<number, readonly string[]>();
  for (const event of events) {
    if (event.kind !== PLAN_PICTURE_SHOWN || !isRecord(event.payload)) continue;
    const { messageId, pictures } = event.payload;
    if (typeof messageId !== 'number' || !Array.isArray(pictures) || pictures.some((ref) => typeof ref !== 'string' || readPictureRef(ref) === null || RESERVED_PICTURE_KEYS.includes(readPictureRef(ref)!.key))) continue;
    shown.set(messageId, pictures as string[]);
  }
  return shown;
}

/** What a turn asked to show with its reply so far, pinned, in order. */
export function pendingShow(events: readonly PlanPictureEvent[], turn: number): readonly string[] {
  const pictures: string[] = [];
  for (const event of events) {
    if (event.kind !== PLAN_PICTURE_SHOW || !isRecord(event.payload) || event.payload['turn'] !== turn) continue;
    const listed = event.payload['pictures'];
    if (!Array.isArray(listed)) continue;
    for (const ref of listed) {
      if (typeof ref !== 'string') continue;
      const read = readPictureRef(ref);
      if (read !== null && !RESERVED_PICTURE_KEYS.includes(read.key) && !pictures.includes(ref)) pictures.push(ref);
    }
  }
  return pictures;
}

/** A picture's words as the build's hand-off carries them: its key and
 * version, title and description, and never `reads` or its file. */
export interface PlanPictureWords {
  readonly key: string;
  readonly version: number;
  readonly title: string;
  readonly description: string;
}

export function pictureWords(picture: Pick<PlanPicture, 'key' | 'version' | 'title' | 'description'>): PlanPictureWords {
  const { key, version, title, description } = picture;
  return { key, version, title, description };
}

/** The view's fields of a stored version. */
export function pictureView(picture: StoredPlanPicture): PlanPicture {
  const { key, version, kind, mediaType, title, description, reads, width, height, bytes, addedAt, filmed } = picture;
  return { key, version, kind, mediaType, title, description, reads, width, height, bytes, addedAt, ...(filmed === undefined ? {} : { filmed }) };
}

/** `key@version`. */
export function pictureRef(picture: Pick<PlanPicture, 'key' | 'version'>): string {
  return `${picture.key}@${picture.version}`;
}

/** A pinned reference read: its key and version. */
export function readPictureRef(ref: string): { readonly key: string; readonly version: number | null } | null {
  const match = PICTURE_REF.exec(ref);
  return match === null ? null : { key: match[1]!, version: match[2] === undefined ? null : Number(match[2]) };
}

/** The version a pinned reference names; undefined when the plan has none. */
export function findPicture<T extends Pick<PlanPicture, 'key' | 'version'>>(pictures: readonly T[], ref: string): T | undefined {
  const read = readPictureRef(ref);
  if (read === null) return undefined;
  const versions = pictures.filter((picture) => picture.key === read.key);
  return read.version === null ? versions.reduce<T | undefined>((latest, next) => (latest === undefined || next.version > latest.version ? next : latest), undefined)
    : versions.find((picture) => picture.version === read.version);
}

/**
 * One figure's references as written (`["home", "list@2"]`), checked and
 * pinned against the plan's pictures: each names a version the plan has
 * (`key` alone is its latest), one to six of them, a clip only alone, no
 * picture twice. Returns the pinned list, or what is wrong.
 */
export function pinFigure(value: unknown, pictures: readonly Pick<PlanPicture, 'key' | 'version' | 'kind'>[]): { readonly ok: readonly string[] } | { readonly no: string } {
  if (!Array.isArray(value) || value.length === 0 || value.length > PICTURES_PER_FIGURE_MAX) {
    return { no: `must list 1 to ${PICTURES_PER_FIGURE_MAX} pictures by key ("home", or "home@2" for one version)` };
  }
  const pinned: string[] = [];
  const kinds: PictureKind[] = [];
  for (const ref of value) {
    const read = typeof ref === 'string' ? readPictureRef(ref) : null;
    if (read === null) return { no: `names ${JSON.stringify(ref).slice(0, 70)}, which is no picture key ("home", or "home@2")` };
    if (RESERVED_PICTURE_KEYS.includes(read.key)) return { no: `names ${JSON.stringify(ref).slice(0, 70)}: ${PICTURE_KEY_RESERVED_MESSAGE}` };
    const picture = findPicture(pictures, ref);
    if (picture === undefined) {
      const key = readPictureRef(ref)!.key;
      return { no: pictures.some((other) => other.key === key) ? `names ${ref}, a version this plan does not have` : `names "${key}", which is no picture of this plan: post it first` };
    }
    const exact = pictureRef(picture);
    if (pinned.some((other) => readPictureRef(other)?.key === picture.key)) return { no: `names "${picture.key}" twice` };
    pinned.push(exact);
    kinds.push(picture.kind);
  }
  if (pinned.length > 1 && kinds.includes('clip')) return { no: 'has a clip among other pictures: a clip is shown alone, in a figure of its own' };
  return { ok: pinned };
}

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { LedgerApi, PlanPictureInput } from '../ledger/api.js';
import { parsePictureFileBody, PlanError } from '../ledger/plans.js';
import { MediaError, mediaExtension, mediaKind, validateMediaBytes } from '../media/store.js';
import { checkDrawing, DRAWING_THEMES, drawingSvg, DrawingError, readStoredDrawing, StoredDrawingError, type DrawingProblem, type DrawingTheme } from './drawing.js';
import { PICTURE_FILE_MAX_BYTES, type PictureMediaType, type PlanMessageMedia, type PlanPicture, type StoredPlanMessageMedia, type StoredPlanPicture } from './pictures.js';

/**
 * Where a plan's pictures are kept, and Margo's two picture routes
 * (#693 phase 5, docs/PLAN-ROOM.md "Pictures").
 *
 * The files are under `<data_dir>/plans/<plan key>/pictures/`, the plan key a
 * hash of its id, each file named by GC (`p-<uuid>.<ext>`): no key, title or
 * other word from outside ever becomes part of a path. Folders are 0700,
 * files 0600, written once (`wx`), read without following a link and
 * hashed again on every read: a file missing or changed is never served.
 * A drawing's file is GC's own tree (JSON), and every read writes the SVG
 * anew from it in the theme asked for.
 */

/** A request body to the picture route: a picture or clip of
 * `PICTURE_FILE_MAX_BYTES` as base64, with its words. */
export const PLAN_PICTURE_BODY_MAX_BYTES = 14 * 1024 * 1024;

export function plansRoot(dataDir: string): string {
  return join(dataDir, 'plans');
}

/** The plan's folder name: a hash, so no plan id spelling becomes a path. */
export function planKey(planId: string): string {
  return createHash('sha256').update(planId).digest('hex').slice(0, 32);
}

export function planPicturesDir(dataDir: string, planId: string): string {
  return join(plansRoot(dataDir), planKey(planId), 'pictures');
}

/** Where the owner's own pictures and clips attached to messages are kept:
 * a sibling folder of the drawings, never mixed with Margo's pictures. */
export function planOwnerMediaDir(dataDir: string, planId: string): string {
  return join(plansRoot(dataDir), planKey(planId), 'owner-media');
}

/** A private folder GC owns: made 0700, never a link. */
function privateDir(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`plan picture store ${path} is not a plain folder`);
}

/** Write one file into the plan's picture folder, under a name GC makes. */
export function writePictureFile(dataDir: string, planId: string, extension: string, bytes: Buffer): { readonly file: string; readonly sha256: string } {
  privateDir(plansRoot(dataDir));
  privateDir(join(plansRoot(dataDir), planKey(planId)));
  privateDir(planPicturesDir(dataDir, planId));
  const file = `p-${randomUUID()}.${extension}`;
  writeFileSync(join(planPicturesDir(dataDir, planId), file), bytes, { flag: 'wx', mode: 0o600 });
  return { file, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Write one owner attachment into the plan's own folder, under a name GC
 * makes (`o-<uuid>.<ext>`): no owner file name ever becomes a path. */
export function writeOwnerMediaFile(dataDir: string, planId: string, extension: string, bytes: Buffer): { readonly file: string; readonly sha256: string } {
  privateDir(plansRoot(dataDir));
  privateDir(join(plansRoot(dataDir), planKey(planId)));
  privateDir(planOwnerMediaDir(dataDir, planId));
  const file = `o-${randomUUID()}.${extension}`;
  writeFileSync(join(planOwnerMediaDir(dataDir, planId), file), bytes, { flag: 'wx', mode: 0o600 });
  return { file, sha256: createHash('sha256').update(bytes).digest('hex') };
}

/** Remove every picture or owner-media file no event names: a crash between
 * a file's write and its event's commit leaves one behind, and nothing else
 * sweeps `plans/`. The plan folder is never followed as a link; a link
 * inside a file folder is removed as itself. Returns the paths removed. */
export function sweepPlanPictureFiles(dataDir: string, ledger: Pick<LedgerApi, 'listPlanPictureFiles' | 'listPlanMessageMediaFiles'>): readonly string[] {
  const root = plansRoot(dataDir);
  let keys: string[];
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`plan picture store ${root} is not a plain folder`);
    keys = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const named = new Set([
    ...ledger.listPlanPictureFiles().map(({ planId, file }) => `${planKey(planId)}/pictures/${file}`),
    ...ledger.listPlanMessageMediaFiles().map(({ planId, file }) => `${planKey(planId)}/owner-media/${file}`),
  ]);
  const removed: string[] = [];
  for (const key of keys) {
    const keyDir = join(root, key);
    try {
      if (!lstatSync(keyDir).isDirectory() || lstatSync(keyDir).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    for (const folder of ['pictures', 'owner-media', 'film-runs']) {
      const dir = join(keyDir, folder);
      try {
        if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) continue;
      } catch {
        continue;
      }
      for (const name of readdirSync(dir)) {
        if (named.has(`${key}/${folder}/${name}`)) continue;
        const path = join(dir, name);
        let stat;
        try {
          stat = lstatSync(path);
        } catch {
          continue;
        }
        if (folder !== 'film-runs' && stat.isDirectory()) continue;
        rmSync(path, { recursive: folder === 'film-runs', force: true });
        removed.push(path);
      }
    }
  }
  return removed;
}

/** Read a version's file back, its size and hash checked; anything else is
 * `picture_gone`, never served. */
export function readPictureFile(dataDir: string, planId: string, picture: Pick<StoredPlanPicture, 'key' | 'version' | 'file' | 'sha256'> & { readonly size: number }): Buffer {
  const gone = (_why: string): PlanError => new PlanError('picture_gone', 'This picture is gone from the plan.');
  const root = plansRoot(dataDir);
  for (const path of [root, join(root, planKey(planId)), planPicturesDir(dataDir, planId)]) {
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not a plain folder');
    } catch {
      throw gone('is no longer in the plan\'s picture folder');
    }
  }
  let fd: number;
  try {
    fd = openSync(join(planPicturesDir(dataDir, planId), picture.file), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    throw gone('is no longer in the plan\'s picture folder');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== picture.size) throw gone('changed after it was stored');
    const bytes = Buffer.alloc(picture.size);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== picture.sha256) throw gone('changed after it was stored');
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Remove one owner attachment GC wrote but could not record (a refusal
 * after the write). */
export function removeOwnerMediaFile(dataDir: string, planId: string, file: string): void {
  if (!/^o-[0-9a-f-]{36}\.(?:png|jpg|gif|webp|webm|mp4)$/.test(file)) return;
  rmSync(join(planOwnerMediaDir(dataDir, planId), file), { force: true });
}

/** Read an owner attachment back: GC's copy, size and hash checked; a file
 * missing, changed or linked is `media_gone`, never served. */
export function readOwnerMediaFile(dataDir: string, planId: string, media: Pick<StoredPlanMessageMedia, 'file' | 'sha256' | 'bytes'>): Buffer {
  const gone = (): PlanError => new PlanError('media_gone', 'This file is gone from the plan.');
  const root = plansRoot(dataDir);
  for (const path of [root, join(root, planKey(planId)), planOwnerMediaDir(dataDir, planId)]) {
    try {
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('not a plain folder');
    } catch {
      throw gone();
    }
  }
  let fd: number;
  try {
    fd = openSync(join(planOwnerMediaDir(dataDir, planId), media.file), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  } catch {
    throw gone();
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size !== media.bytes) throw gone();
    const bytes = Buffer.alloc(media.bytes);
    let offset = 0;
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (read === 0) break;
      offset += read;
    }
    if (offset !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== media.sha256) throw gone();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

/** Serve one owner attachment with its fixed type and the same locks as a
 * picture route: nothing in it loads or runs, wherever it is opened. */
export function serveOwnerMedia(res: ServerResponse, media: Pick<PlanMessageMedia, 'mediaType'>, bytes: Buffer): void {
  res.writeHead(200, {
    'content-type': media.mediaType,
    'content-length': String(bytes.length),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
  });
  res.end(bytes);
}

/** The picture route's body, raw: refused past its cap, drained so the
 * caller still reads the refusal. */
export function readPictureBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      seen += chunk.length;
      if (seen > PLAN_PICTURE_BODY_MAX_BYTES) {
        refused = true;
        chunks.length = 0;
        reject(new PlanError('picture_too_large', `the request is over ${PLAN_PICTURE_BODY_MAX_BYTES} bytes: a picture or clip is at most ${PICTURE_FILE_MAX_BYTES} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!refused) resolve(Buffer.concat(chunks)); });
    req.on('error', (error: Error) => { if (!refused) reject(new PlanError('picture_invalid', String(error))); });
  });
}

export type PictureLedger = Pick<LedgerApi, 'addPlanPicture' | 'getPlanPicture'>;
export type JobPictureLedger = PictureLedger & Pick<LedgerApi, 'addPlanPictureFromJob'>;

export interface StoredPictureAnswer {
  readonly picture: PlanPicture;
  /** What GC saw that may be meant: Margo reads them to make it better. */
  readonly hints: readonly DrawingProblem[];
}

export interface StoredJobPictureAnswer extends StoredPictureAnswer {
  /** True when the same job posted the same content under this key before:
   * no new version was written. */
  readonly again: boolean;
}

interface ParsedPictureContent {
  readonly input: PlanPictureInput;
  readonly bytes: Buffer;
  readonly extension: string;
  readonly hints: readonly DrawingProblem[];
}

/** Read a picture route's body into the ledger's input: a drawing
 * (`image/svg+xml`) read by GC's own reader and kept as its tree, or a
 * picture or clip (`application/json` `{title, description,
 * content_base64}`), checked by its magic number. Refusals are named
 * `PlanError`s. */
function parsePictureContent(contentType: string | undefined, body: Buffer): ParsedPictureContent {
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  let input: PlanPictureInput;
  let bytes: Buffer;
  let extension: string;
  let hints: readonly DrawingProblem[] = [];
  if (type === 'image/svg+xml') {
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      throw new PlanError('picture_invalid', 'the drawing is not UTF-8 text');
    }
    let checked;
    try {
      checked = checkDrawing(source);
    } catch (error) {
      if (error instanceof DrawingError) throw new PlanError('picture_invalid', error.message, error.problems);
      throw error;
    }
    bytes = Buffer.from(JSON.stringify(checked.drawing), 'utf-8');
    extension = 'json';
    hints = checked.hints;
    const [, , width, height] = checked.drawing.viewBox;
    input = { kind: 'drawing', mediaType: 'image/svg+xml', title: checked.drawing.title, description: checked.drawing.description, reads: checked.reads, width, height, bytes: bytes.length };
  } else if (type === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString('utf-8')) as unknown;
    } catch {
      throw new PlanError('picture_invalid', 'the body is not valid JSON');
    }
    const words = parsePictureFileBody(parsed);
    const base64 = words.contentBase64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) throw new PlanError('picture_invalid', 'content_base64 is not base64');
    bytes = Buffer.from(base64, 'base64');
    if (bytes.length > PICTURE_FILE_MAX_BYTES) throw new PlanError('picture_too_large', `the file is ${bytes.length} bytes; a picture or clip is at most ${PICTURE_FILE_MAX_BYTES}: shorten the clip or lower its resolution`);
    if (bytes.subarray(0, 512).toString('utf-8').trimStart().startsWith('<')) {
      throw new PlanError('picture_unsupported', 'that is text, not a picture: send a drawing as the SVG itself, with Content-Type: image/svg+xml');
    }
    let mediaType;
    try {
      mediaType = validateMediaBytes(bytes);
    } catch (error) {
      if (error instanceof MediaError) throw new PlanError(error.status === 413 ? 'picture_too_large' : 'picture_unsupported', error.message.replaceAll('capture', 'picture'));
      throw error;
    }
    extension = mediaExtension(mediaType);
    input = {
      kind: mediaKind(mediaType) === 'video' ? 'clip' : 'picture', mediaType: mediaType as PictureMediaType, title: words.title, description: words.description,
      reads: [], width: null, height: null, bytes: bytes.length,
    };
  } else {
    throw new PlanError('picture_unsupported', 'send a drawing as the SVG itself with Content-Type: image/svg+xml, or a picture or clip as JSON {title, description, content_base64} with Content-Type: application/json');
  }
  return { input, bytes, extension, hints };
}

/**
 * Store what Margo posted for `key`: a drawing (`image/svg+xml`), read by
 * GC's own reader and kept as its tree, or a picture or clip
 * (`application/json` `{title, description, content_base64}`), checked by
 * its magic number. Refusals are named `PlanError`s.
 */
export function storePicture(dataDir: string, ledger: PictureLedger, planId: string, key: string, contentType: string | undefined, body: Buffer): StoredPictureAnswer {
  const { input, bytes, extension, hints } = parsePictureContent(contentType, body);
  let written: string | null = null;
  try {
    const picture = ledger.addPlanPicture(planId, key, input, () => {
      const stored = writePictureFile(dataDir, planId, extension, bytes);
      written = stored.file;
      return stored;
    });
    return { picture, hints };
  } catch (error) {
    // A refusal after the write leaves no file behind.
    if (written !== null) rmSync(join(planPicturesDir(dataDir, planId), written), { force: true });
    throw error;
  }
}

/**
 * Store what a heist posted for its plan's board with its job token (#745):
 * the same checks and Pictures store as Margo's route, under the job's own
 * cap (JOB_PICTURES_MAX versions, JOB_PICTURE_BYTES_MAX bytes) and the
 * plan's. The same job, key and content again returns the same version
 * (`again: true`) and writes nothing.
 */
export function storePictureFromJob(
  dataDir: string,
  ledger: JobPictureLedger,
  source: { readonly jobId: string },
  key: string,
  contentType: string | undefined,
  body: Buffer,
): StoredJobPictureAnswer {
  const { input, bytes, extension, hints } = parsePictureContent(contentType, body);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const written: { planId: string | null; file: string | null } = { planId: null, file: null };
  try {
    const stored = ledger.addPlanPictureFromJob(source.jobId, key, input, (planId) => {
      const file = writePictureFile(dataDir, planId, extension, bytes);
      written.planId = planId;
      written.file = file.file;
      return file;
    }, sha256);
    return { picture: stored.picture, hints, again: stored.again };
  } catch (error) {
    if (written.planId !== null && written.file !== null) rmSync(join(planPicturesDir(dataDir, written.planId), written.file), { force: true });
    throw error;
  }
}

/** Serve one version: GC's SVG for a drawing, in the theme asked for, or
 * the file's bytes. Nothing in it may run or load, wherever it is opened. */
export function servePicture(
  dataDir: string,
  ledger: PictureLedger,
  res: ServerResponse,
  planId: string,
  key: string,
  versionText: string,
  themeText: string | null,
  log: (message: string, fields: Record<string, unknown>) => void,
): void {
  if (!/^[1-9][0-9]{0,4}$/.test(versionText)) throw new PlanError('plan_invalid', 'a picture\'s version is a whole number from 1');
  if (themeText !== null && !(DRAWING_THEMES as readonly string[]).includes(themeText)) throw new PlanError('plan_invalid', 'theme is light or dark');
  const theme: DrawingTheme = (themeText as DrawingTheme | null) ?? 'light';
  const picture = ledger.getPlanPicture(planId, key, Number(versionText));
  const bytes = readPictureFile(dataDir, planId, { ...picture, size: picture.bytes });
  let body: Buffer = bytes;
  let type: string = picture.mediaType;
  if (picture.kind === 'drawing') {
    try {
      body = Buffer.from(drawingSvg(readStoredDrawing(JSON.parse(bytes.toString('utf-8')) as unknown), theme), 'utf-8');
    } catch (error) {
      if (!(error instanceof StoredDrawingError) && !(error instanceof SyntaxError)) throw error;
      log('a stored drawing did not read as GC writes them', { plan_id: planId, key, version: picture.version, error: error.message });
      throw new PlanError('picture_gone', 'This picture is gone from the plan.');
    }
    type = 'image/svg+xml; charset=utf-8';
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': String(body.length),
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
    'cross-origin-resource-policy': 'same-origin',
  });
  res.end(body);
}

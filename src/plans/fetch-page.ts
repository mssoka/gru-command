import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import type { Readable } from 'node:stream';

/**
 * `fetch_page`: GC reading a web page on a researcher's word (#693 phase 4,
 * docs/PLAN-ROOM.md "Research"). It is GC reaching out from the owner's
 * machine, so it reaches only what anyone on the internet could:
 *
 * - http or https, on port 80 or 443, with no user name or password in the
 *   address;
 * - a public address only: the name is resolved once, every address it
 *   gives must be public, and GC connects to the address it checked (a name
 *   that answers differently the second time is never asked twice). No
 *   loopback, private, link-local (cloud metadata), shared, multicast or
 *   reserved range, no `0.0.0.0`, no IPv6 that carries an IPv4 address
 *   (mapped, NAT64, 6to4, Teredo), and none of this machine's own addresses
 *   or GC's own ports, whatever name leads there;
 * - every redirect is checked the same way, at most `FETCH_PAGE_REDIRECTS`;
 * - no cookies are sent or kept;
 * - `FETCH_PAGE_MAX_BYTES` at most, counted after unpacking (gzip, deflate,
 *   brotli), and `FETCH_PAGE_MS` for the whole: every redirect, every read;
 * - web pages and plain text only, given back as text, at most
 *   `FETCH_PAGE_MAX_CHARS` characters, with no invisible or control
 *   characters.
 *
 * Everything it refuses is a `PageRefusal`, in words the researcher (and
 * the owner, in the log) can act on.
 */

export const FETCH_PAGE_PORTS: readonly number[] = [80, 443];
export const FETCH_PAGE_REDIRECTS = 5;
export const FETCH_PAGE_MAX_BYTES = 2_000_000;
export const FETCH_PAGE_MS = 10_000;
export const FETCH_PAGE_MAX_CHARS = 20_000;
/** An address, at most: longer is not a page anyone names. */
export const FETCH_PAGE_URL_MAX_CHARS = 2_000;

/** Why a page was not read, for the researcher to act on. */
export type PageRefusalCode = 'address' | 'private' | 'redirects' | 'status' | 'type' | 'time' | 'network';

export class PageRefusal extends Error {
  constructor(readonly code: PageRefusalCode, message: string) {
    super(message);
    this.name = 'PageRefusal';
  }
}

/** A page GC read. */
export interface FetchedPage {
  /** Where it was read, after any redirects. */
  readonly url: string;
  /** The site, as the owner reads it: the host without `www.`. */
  readonly site: string;
  /** The page's own title, or null. */
  readonly title: string | null;
  /** Its text, at most `FETCH_PAGE_MAX_CHARS`. */
  readonly text: string;
  /** The page went on past what GC read (bytes or characters). */
  readonly cut: boolean;
}

export interface FetchPageOptions {
  /** Every address a name has (default: the system's resolver). */
  readonly resolve?: (host: string) => Promise<readonly string[]>;
  /** Where a checked address is reached. Tests only: a stand-in server on
   * this computer stands for a public address; GC itself dials the
   * address it checked. */
  readonly dial?: (address: string, port: number) => { readonly host: string; readonly port: number };
  /** This machine's own addresses (default: its network interfaces). */
  readonly ownAddresses?: () => readonly string[];
  /** GC's own ports, never reached however the address reads. A function
   * reads them when a page is fetched (GC's address is known once it
   * listens). */
  readonly ownPorts?: readonly number[] | (() => readonly number[]);
  readonly ms?: number;
  readonly maxBytes?: number;
  readonly maxChars?: number;
  readonly signal?: AbortSignal;
}

const NOT_PUBLIC = (() => {
  const list = new BlockList();
  const ranges: readonly (readonly [string, number])[] = [
    ['0.0.0.0', 8], // this network, 0.0.0.0 among it
    ['10.0.0.0', 8],
    ['100.64.0.0', 10], // shared address space
    ['127.0.0.0', 8],
    ['169.254.0.0', 16], // link-local, cloud metadata among it
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4], // multicast
    ['240.0.0.0', 4], // reserved, the broadcast address among it
  ];
  for (const [address, prefix] of ranges) list.addSubnet(address, prefix, 'ipv4');
  // IPv6 is public only in 2000::/3, and not where it carries IPv4 or
  // documents examples.
  const v6: readonly (readonly [string, number])[] = [
    ['2001::', 32], // Teredo: IPv4 inside
    ['2001:2::', 48], // benchmarking
    ['2001:10::', 28], // ORCHID
    ['2001:20::', 28], // ORCHIDv2
    ['2001:db8::', 32], // documentation
    ['2002::', 16], // 6to4: IPv4 inside
    ['3fff::', 20], // documentation
  ];
  for (const [address, prefix] of v6) list.addSubnet(address, prefix, 'ipv6');
  return list;
})();

const GLOBAL_V6 = (() => {
  const list = new BlockList();
  list.addSubnet('2000::', 3, 'ipv6');
  return list;
})();

/** Whether anyone on the internet reaches this address as GC would: a
 * public IPv4 address, or a global IPv6 one that carries no IPv4. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !NOT_PUBLIC.check(address, 'ipv4');
  if (family === 6) return GLOBAL_V6.check(address, 'ipv6') && !NOT_PUBLIC.check(address, 'ipv6');
  return false;
}

function ownInterfaceAddresses(): readonly string[] {
  return Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((entry) => entry.address));
}

async function systemResolve(host: string): Promise<readonly string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

/** The host without brackets, as `isIP` reads it. */
function bare(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/** The address GC checks and will connect to, for an address the
 * researcher or a redirect gave. */
async function checkedTarget(url: URL, options: FetchPageOptions): Promise<{ readonly address: string; readonly port: number }> {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new PageRefusal('address', `GC reads http and https pages only, not ${url.protocol.replace(/:$/u, '')}`);
  }
  if (url.username !== '' || url.password !== '') throw new PageRefusal('address', 'an address with a user name or password in it is not one GC reads');
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (!FETCH_PAGE_PORTS.includes(port)) throw new PageRefusal('address', `GC reads pages on ports 80 and 443 only, not ${port}`);
  const ownPorts = typeof options.ownPorts === 'function' ? options.ownPorts() : options.ownPorts ?? [];
  if (ownPorts.includes(port)) throw new PageRefusal('private', `port ${port} is GC's own`);
  const host = bare(url.hostname);
  const literal = isIP(host) !== 0;
  let addresses: readonly string[];
  if (literal) addresses = [host];
  else {
    try {
      addresses = await (options.resolve ?? systemResolve)(host);
    } catch (error) {
      throw new PageRefusal('network', `no site answers to ${host}: ${errorWords(error)}`);
    }
    if (addresses.length === 0) throw new PageRefusal('network', `no site answers to ${host}`);
  }
  const own = new Set((options.ownAddresses ?? ownInterfaceAddresses)().map((address) => address.toLowerCase()));
  for (const address of addresses) {
    if (!isPublicAddress(address) || own.has(address.toLowerCase())) {
      throw new PageRefusal('private', literal
        ? `${host} is not a public address: GC reads only what anyone on the internet could`
        : `${host} leads to ${address}, which is not a public address: GC reads only what anyone on the internet could`);
    }
  }
  return { address: addresses[0]!, port };
}

function errorWords(error: unknown): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : null;
  const message = error instanceof Error ? error.message : String(error);
  return (code ?? message).split('\n')[0]!.slice(0, 120);
}

const PAGE_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain'] as const;
const USER_AGENT = 'Mozilla/5.0 (compatible; GruCommand page reader)';

/** One request to one checked address: the response, or a refusal. */
function ask(url: URL, target: { readonly address: string; readonly port: number }, options: FetchPageOptions, signal: AbortSignal): Promise<IncomingMessage> {
  const dialed = options.dial?.(target.address, target.port) ?? { host: target.address, port: target.port };
  const host = bare(url.hostname);
  const https = url.protocol === 'https:';
  const send = https ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send({
      host: dialed.host,
      port: dialed.port,
      method: 'GET',
      path: `${url.pathname}${url.search}`,
      // The name the page is for, and for https the name its certificate
      // must have; the socket goes to the address GC checked.
      ...(https && isIP(host) === 0 ? { servername: host } : {}),
      headers: {
        host: url.port === '' ? url.hostname : `${url.hostname}:${url.port}`,
        'user-agent': USER_AGENT,
        accept: 'text/html, application/xhtml+xml, text/plain;q=0.9',
        'accept-encoding': 'gzip, deflate, br',
        'accept-language': 'en',
      },
      agent: false,
      signal,
    }, resolve);
    req.on('error', reject);
    req.end();
  });
}

/** The body, unpacked, at most `maxBytes` of it. */
async function body(response: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<{ readonly bytes: Buffer; readonly cut: boolean }> {
  const encoding = String(response.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  let stream: Readable = response;
  if (encoding === 'gzip' || encoding === 'x-gzip') stream = response.pipe(createGunzip());
  else if (encoding === 'deflate') stream = response.pipe(createInflate());
  else if (encoding === 'br') stream = response.pipe(createBrotliDecompress());
  else if (encoding !== 'identity' && encoding !== '') {
    response.destroy();
    throw new PageRefusal('type', `the page is packed as "${encoding.slice(0, 40)}", which GC does not unpack`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  try {
    for await (const chunk of stream) {
      if (signal.aborted) break;
      const piece = chunk as Buffer;
      if (size + piece.length > maxBytes) {
        chunks.push(piece.subarray(0, maxBytes - size));
        size = maxBytes;
        cut = true;
        break;
      }
      chunks.push(piece);
      size += piece.length;
    }
  } finally {
    response.destroy();
    if (stream !== response) stream.destroy();
  }
  return { bytes: Buffer.concat(chunks), cut };
}

/** Reads one page: see the module's comment for what it holds to. */
export async function fetchPage(address: string, options: FetchPageOptions = {}): Promise<FetchedPage> {
  const ms = options.ms ?? FETCH_PAGE_MS;
  const timeout = AbortSignal.timeout(ms);
  const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
  const limit = ms >= 1000 ? `${Math.round(ms / 1000)} seconds` : `${ms} ms`;
  const timedOut = (): PageRefusal => new PageRefusal('time', `the page took longer than ${limit}, every redirect and read together`);
  if (address.length > FETCH_PAGE_URL_MAX_CHARS) throw new PageRefusal('address', `an address is ${FETCH_PAGE_URL_MAX_CHARS} characters at most`);
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    throw new PageRefusal('address', `"${address.slice(0, 200)}" is not a web address: give the whole of it, with https://`);
  }
  try {
    for (let hop = 0; ; hop += 1) {
      const target = await checkedTarget(url, options);
      if (signal.aborted) throw timedOut();
      let response: IncomingMessage;
      try {
        response = await ask(url, target, options, signal);
      } catch (error) {
        if (signal.aborted) throw timedOut();
        throw new PageRefusal('network', `GC could not reach ${url.hostname}: ${errorWords(error)}`);
      }
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && response.headers.location !== undefined) {
        response.destroy();
        if (hop >= FETCH_PAGE_REDIRECTS) throw new PageRefusal('redirects', `the page sent GC on more than ${FETCH_PAGE_REDIRECTS} times`);
        try {
          url = new URL(response.headers.location, url);
        } catch {
          throw new PageRefusal('address', 'the page sent GC on to something that is not a web address');
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        response.destroy();
        throw new PageRefusal('status', `the page answered ${status}${response.statusMessage ? ` ${response.statusMessage.slice(0, 60)}` : ''}`);
      }
      const type = String(response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (!(PAGE_TYPES as readonly string[]).includes(type)) {
        response.destroy();
        throw new PageRefusal('type', `GC reads web pages and plain text, and this is ${type === '' ? 'not said' : `"${type.slice(0, 60)}"`}`);
      }
      let read: { readonly bytes: Buffer; readonly cut: boolean };
      try {
        read = await body(response, options.maxBytes ?? FETCH_PAGE_MAX_BYTES, signal);
      } catch (error) {
        if (signal.aborted) throw timedOut();
        if (error instanceof PageRefusal) throw error;
        throw new PageRefusal('network', `GC could not read the page: ${errorWords(error)}`);
      }
      if (signal.aborted) throw timedOut();
      const decoded = decode(read.bytes, String(response.headers['content-type'] ?? ''));
      const page = type === 'text/plain' ? { title: null, text: cleanText(decoded) } : htmlText(decoded);
      const maxChars = options.maxChars ?? FETCH_PAGE_MAX_CHARS;
      const clipped = page.text.length > maxChars;
      return {
        url: url.href,
        site: url.hostname.replace(/^www\./u, ''),
        title: page.title,
        text: clipped ? page.text.slice(0, maxChars) : page.text,
        cut: read.cut || clipped,
      };
    }
  } catch (error) {
    if (error instanceof PageRefusal) throw error;
    if (signal.aborted) throw timedOut();
    throw new PageRefusal('network', `GC could not read the page: ${errorWords(error)}`);
  }
}

function decode(bytes: Buffer, contentType: string): string {
  const label = /charset\s*=\s*"?([\w.:-]+)/iu.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(label).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: '\'', nbsp: ' ', ndash: '–', mdash: '—', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•',
  copy: '©', reg: '®', trade: '™', euro: '€', pound: '£', yen: '¥', cent: '¢', times: '×', deg: '°',
};

function entities(text: string): string {
  return text.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,8});/giu, (whole, name: string) => {
    if (name.startsWith('#')) {
      const code = name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' ';
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

/**
 * Text as the researcher and the owner read it: lines trimmed, runs of
 * spaces one space, at most one empty line in a row, and no control,
 * invisible or text-direction character (a fact quotes it, and quoted words
 * are held to the rule Margo's own text keeps).
 */
export function cleanText(text: string): string {
  const visible = [...text.replaceAll('\r\n', '\n').replaceAll('\r', '\n')].map((char) => {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x0a) return '\n';
    if (code === 0x09 || code === 0xa0 || code === 0x2028 || code === 0x2029) return code === 0x2028 || code === 0x2029 ? '\n' : ' ';
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return '';
    // Format characters, the joiners of emoji and scripts kept.
    if (/\p{Cf}/u.test(char) && code !== 0x200c && code !== 0x200d) return '';
    return char;
  }).join('');
  return visible.split('\n').map((line) => line.replace(/[^\S\n]+/gu, ' ').trim()).join('\n').replace(/\n{3,}/gu, '\n\n').trim();
}

const DROPPED = ['head', 'title', 'script', 'style', 'noscript', 'template', 'svg', 'math', 'iframe', 'object', 'canvas'];
const BREAKS = /<\/?(?:br|p|div|li|h[1-6]|tr|td|th|section|article|header|footer|nav|aside|main|blockquote|pre|ul|ol|table|dl|dt|dd|hr|figure|figcaption|form|details|summary)\b[^>]*>/giu;

/** A web page's title and text: what a person reading it sees, without
 * its scripts, styles and markup. */
export function htmlText(html: string): { readonly title: string | null; readonly text: string } {
  const titleWords = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/iu.exec(html)?.[1];
  const title = titleWords === undefined ? null : cleanText(entities(titleWords.replace(/<[^>]*>/gu, ' '))).replace(/\n+/gu, ' ').slice(0, 200) || null;
  let text = html.replace(/<!--[\s\S]*?-->/gu, ' ');
  for (const tag of DROPPED) text = text.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, 'giu'), ' ');
  text = text.replace(/<li\b[^>]*>/giu, '\n- ').replace(BREAKS, '\n').replace(/<[^>]*>/gu, ' ');
  return { title, text: cleanText(entities(text)) };
}

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { cleanText, fetchPage, htmlText, isPublicAddress, PageRefusal, type FetchPageOptions } from '../src/plans/fetch-page.js';

/**
 * `fetch_page` (#693 phase 4, Research): GC reaching out on a researcher's
 * word reaches only what anyone on the internet could. Every test runs
 * against a stand-in server on this computer: the resolver gives public
 * addresses for test names, and `dial` takes the address GC checked to the
 * stand-in, recording it, so a test sees which address GC connected to.
 * Nothing here reaches the real web.
 */

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  })));
});

async function standIn(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<number> {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

/** Test names and the addresses they resolve to. */
const NAMES: Readonly<Record<string, readonly string[]>> = {
  'site.test': ['93.184.216.34'],
  'second.test': ['93.184.216.35'],
  'internal.test': ['10.0.0.5'],
  'metadata.test': ['169.254.169.254'],
  'mixed.test': ['93.184.216.36', '192.168.1.20'],
  'mapped.test': ['::ffff:127.0.0.1'],
  'home.test': ['203.0.114.9'],
};

function options(port: number, more: Partial<FetchPageOptions> = {}): FetchPageOptions & { readonly dialed: string[]; readonly asked: string[] } {
  const dialed: string[] = [];
  const asked: string[] = [];
  return {
    resolve: async (host) => {
      asked.push(host);
      const found = NAMES[host];
      if (found === undefined) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
      return found;
    },
    dial: (address, to) => {
      dialed.push(`${address}:${to}`);
      return { host: '127.0.0.1', port };
    },
    ownAddresses: () => ['203.0.114.9'],
    dialed,
    asked,
    ...more,
  };
}

async function refusal(promise: Promise<unknown>): Promise<[string, string]> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PageRefusal) return [error.code, error.message];
    throw error;
  }
  throw new Error('the page was read, and should not have been');
}

const PAGE = '<!doctype html><html><head><title>Pantry &amp; lists</title><style>p{color:red}</style><script>alert("hi")</script></head>'
  + '<body><nav>Home</nav><h1>Shared lists</h1><p>Two phones keep one list&nbsp;in step.</p><ul><li>Milk</li><li>Bread</li></ul><!-- hidden --></body></html>';

describe('fetch_page (#693)', () => {
  it('holds an address public only when anyone on the internet reaches it', () => {
    const publicOnes = ['8.8.8.8', '93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '2a00:1450:4001:82a::200e'];
    const privateOnes = [
      '0.0.0.0', '0.1.2.3', '10.1.2.3', '100.64.0.1', '100.100.100.200', '127.0.0.1', '127.255.255.254', '169.254.169.254',
      '172.16.0.1', '172.31.255.255', '192.0.0.170', '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.7', '203.0.113.9',
      '224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255',
      '::', '::1', 'fe80::1', 'fc00::1', 'fd00:ec2::254', 'ff02::1', '::ffff:127.0.0.1', '::ffff:8.8.8.8', '::127.0.0.1',
      '64:ff9b::808:808', '2002:7f00:1::1', '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:db8::1', '3fff::1', 'localhost', 'site.test', '',
    ];
    expect([publicOnes.filter((address) => !isPublicAddress(address)), privateOnes.filter((address) => isPublicAddress(address))]).toEqual([[], []]);
  });

  it('reads a page as a person sees it, from the address it checked, sending no cookie', async () => {
    const heard: (string | undefined)[] = [];
    const port = await standIn((req, res) => {
      heard.push(req.headers.cookie, req.headers.host);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'id=1' });
      res.end(PAGE);
    });
    const how = options(port);
    const page = await fetchPage('http://www.site.test/lists?x=1', { ...how, resolve: async (host) => (host === 'www.site.test' ? ['93.184.216.34'] : []) });
    expect(page).toEqual({
      url: 'http://www.site.test/lists?x=1', site: 'site.test', title: 'Pantry & lists',
      text: 'Home\n\nShared lists\n\nTwo phones keep one list in step.\n\n- Milk\n\n- Bread', cut: false,
    });
    expect([how.dialed, heard]).toEqual([['93.184.216.34:80'], [undefined, 'www.site.test']]);
  });

  it('refuses before it connects anywhere not public, however the address is written', async () => {
    const port = await standIn((_req, res) => res.end('never'));
    const how = options(port);
    const tries = [
      'http://127.0.0.1/', 'http://[::1]/', 'http://0x7f.1/', 'http://2130706433/', 'http://0/', 'http://0.0.0.0/',
      'http://169.254.169.254/latest/meta-data/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/', 'http://[fd00:ec2::254]/',
      'http://internal.test/', 'http://metadata.test/', 'http://mixed.test/', 'http://mapped.test/', 'http://home.test/',
    ];
    const codes: string[] = [];
    for (const address of tries) codes.push((await refusal(fetchPage(address, how)))[0]);
    expect(codes).toEqual(tries.map(() => 'private'));
    expect(await refusal(fetchPage('http://internal.test/', how))).toEqual(['private', 'internal.test leads to 10.0.0.5, which is not a public address: GC reads only what anyone on the internet could']);
    expect(how.dialed).toEqual([]);
  });

  it('reads http and https on ports 80 and 443 only, with no name or password in the address, and never GC\'s own port', async () => {
    const port = await standIn((_req, res) => res.end('never'));
    const how = options(port);
    const got: [string, string][] = [];
    for (const address of ['http://site.test:8080/', 'https://site.test:8443/', 'ftp://site.test/', 'file:///etc/hosts', 'http://user:secret@site.test/', 'http://user@site.test/', 'not an address']) {
      got.push(await refusal(fetchPage(address, how)));
    }
    expect(got).toEqual([
      ['address', 'GC reads pages on ports 80 and 443 only, not 8080'],
      ['address', 'GC reads pages on ports 80 and 443 only, not 8443'],
      ['address', 'GC reads http and https pages only, not ftp'],
      ['address', 'GC reads http and https pages only, not file'],
      ['address', 'an address with a user name or password in it is not one GC reads'],
      ['address', 'an address with a user name or password in it is not one GC reads'],
      ['address', '"not an address" is not a web address: give the whole of it, with https://'],
    ]);
    expect(await refusal(fetchPage('https://site.test/', { ...how, ownPorts: [443] }))).toEqual(['private', 'port 443 is GC\'s own']);
    expect(await refusal(fetchPage('https://site.test/', { ...how, ownPorts: () => [443] }))).toEqual(['private', 'port 443 is GC\'s own']);
    expect(how.dialed).toEqual([]);
    // https goes to the address it checked too (the stand-in speaks no TLS).
    expect((await refusal(fetchPage('https://site.test/', how)))[0]).toBe('network');
    expect(how.dialed).toEqual(['93.184.216.34:443']);
  });

  it('asks the name once and connects to what it checked, so a name that answers otherwise the second time is never asked again', async () => {
    const port = await standIn((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('Fine.');
    });
    let calls = 0;
    const how = options(port, { resolve: async () => ((calls += 1) === 1 ? ['93.184.216.34'] : ['127.0.0.1']) });
    expect((await fetchPage('http://rebind.test/', how)).text).toBe('Fine.');
    expect([calls, how.dialed]).toEqual([1, ['93.184.216.34:80']]);
  });

  it('checks every redirect as the first address, connects to each checked address, keeps no cookie, and stops after five', async () => {
    const cookies: (string | undefined)[] = [];
    const port = await standIn((req, res) => {
      cookies.push(req.headers.cookie);
      const host = req.headers.host ?? '';
      if (req.url === '/inside') {
        res.writeHead(302, { location: 'http://internal.test/admin', 'set-cookie': 'session=1' });
        res.end();
      } else if (req.url?.startsWith('/loop')) {
        res.writeHead(301, { location: `/loop${(req.url.length)}` });
        res.end();
      } else if (host === 'site.test') {
        res.writeHead(302, { location: 'http://second.test/end', 'set-cookie': 'session=1' });
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end(`At ${host}${req.url ?? ''}.`);
      }
    });
    const how = options(port);
    const page = await fetchPage('http://site.test/start', how);
    expect([page.url, page.text, how.dialed]).toEqual(['http://second.test/end', 'At second.test/end.', ['93.184.216.34:80', '93.184.216.35:80']]);
    expect(await refusal(fetchPage('http://site.test/inside', how))).toEqual(['private', 'internal.test leads to 10.0.0.5, which is not a public address: GC reads only what anyone on the internet could']);
    expect(await refusal(fetchPage('http://site.test/loop', how))).toEqual(['redirects', 'the page sent GC on more than 5 times']);
    expect(cookies.every((cookie) => cookie === undefined)).toBe(true);
  });

  it('counts the size after unpacking, not before, and reads no more than its limit', async () => {
    const packed = gzipSync(Buffer.from(`<p>${'a'.repeat(3_000_000)}</p>`));
    const port = await standIn((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip', 'content-length': String(packed.length) });
      res.end(packed);
    });
    const page = await fetchPage('http://site.test/', options(port, { maxBytes: 100_000, maxChars: 1_000_000 }));
    expect([packed.length < 100_000, page.cut, page.text.length <= 100_000, page.text.length > 90_000]).toEqual([true, true, true, true]);
  });

  it('times the whole read, every redirect and every read together, not each one alone', async () => {
    const port = await standIn((req, res) => {
      if (req.url === '/trickle') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        const timer = setInterval(() => res.write('a'), 40);
        res.on('close', () => clearInterval(timer));
        return;
      }
      // Each hop answers in 150 ms: three of them take longer than 400.
      const hop = Number(req.url?.slice(1) ?? '0');
      setTimeout(() => {
        if (hop < 3) {
          res.writeHead(302, { location: `/${hop + 1}` });
          res.end();
        } else {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('late');
        }
      }, 150);
    });
    expect(await refusal(fetchPage('http://site.test/trickle', options(port, { ms: 400 })))).toEqual(['time', 'the page took longer than 400 ms, every redirect and read together']);
    expect((await refusal(fetchPage('http://site.test/0', options(port, { ms: 400 }))))[0]).toBe('time');
    expect((await fetchPage('http://site.test/0', options(port, { ms: 2_000 }))).text).toBe('late');
  });

  it('reads web pages and plain text only, and says what a page answered', async () => {
    const port = await standIn((req, res) => {
      if (req.url === '/picture') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(Buffer.from([0x89, 0x50]));
      } else if (req.url === '/packed') {
        res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'zstd' });
        res.end('x');
      } else {
        res.writeHead(404, 'Not Found');
        res.end();
      }
    });
    const how = options(port);
    expect([
      await refusal(fetchPage('http://site.test/picture', how)),
      await refusal(fetchPage('http://site.test/packed', how)),
      await refusal(fetchPage('http://site.test/gone', how)),
      await refusal(fetchPage('http://nowhere.test/', how)),
    ]).toEqual([
      ['type', 'GC reads web pages and plain text, and this is "image/png"'],
      ['type', 'the page is packed as "zstd", which GC does not unpack'],
      ['status', 'the page answered 404 Not Found'],
      ['network', 'no site answers to nowhere.test: ENOTFOUND'],
    ]);
  });

  it('gives text with no control, invisible or text-direction character, and a page\'s words without its markup', () => {
    expect(cleanText('One​ list‮ here\u0007.\r\n\r\n\r\n\tTwo  phones  sync. Three')).toBe('One list here.\n\nTwo phones sync.\nThree');
    expect(htmlText('<title>A <b>bold</b> &#x41;&#66; &unknown;</title><p>x &lt;y&gt; &#0; &#xD800;</p>')).toEqual({ title: 'A bold AB &unknown;', text: 'x <y>' });
    // Closed and unclosed dropped tags and comments in one linear pass.
    expect(htmlText('<script>ignored</script><p>kept</p><style>x{}</style><!-- hidden -->')).toEqual({ title: null, text: 'kept' });
    expect(htmlText('<script>ignored to the end').text).toBe('');
    expect(htmlText('<p>before<!-- unclosed').text).toBe('before');
  });

  it('parses an HTML storm in linear time, never blocking for long, and refuses at the whole deadline', async () => {
    const storms = ['<!--'.repeat(50_000), '<'.repeat(200_000), '<script>'.repeat(25_000), '<a'.repeat(100_000)];
    for (const storm of storms) {
      const started = Date.now();
      htmlText(storm);
      expect(Date.now() - started, `storm ${storm.slice(0, 8)}`).toBeLessThan(500);
    }
    // 200 KB of unclosed comments through fetchPage finishes fast and holds
    // nothing; 2 MB of '<' cannot finish by a short deadline and is refused at it.
    const commentPort = await standIn((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!--'.repeat(50_000));
    });
    const started = Date.now();
    const page = await fetchPage('http://site.test/', options(commentPort, { ms: 200 }));
    expect([Date.now() - started < 1_000, page.text]).toEqual([true, '']);
    const stormPort = await standIn((_req, res) => {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<'.repeat(2_000_000));
      }, 150);
    });
    const slow = Date.now();
    expect(await refusal(fetchPage('http://site.test/', options(stormPort, { ms: 200 })))).toEqual([
      'time', 'the page took longer than 200 ms, every redirect and read together',
    ]);
    expect(Date.now() - slow).toBeLessThan(1_500);
  });

  it('times DNS resolution within the whole request: a slow or never-settling resolver is refused at the deadline', async () => {
    const port = await standIn((_req, res) => res.end('never'));
    const slow = options(port, {
      ms: 300,
      resolve: async () => new Promise<readonly string[]>((resolve) => setTimeout(() => resolve(['93.184.216.34']), 1_500)),
    });
    const started = Date.now();
    expect(await refusal(fetchPage('http://site.test/', slow))).toEqual([
      'time', 'the page took longer than 300 ms, every redirect and read together',
    ]);
    expect(Date.now() - started < 1_000).toBe(true);
    expect(slow.dialed).toEqual([]);
    const never = options(port, { ms: 200, resolve: () => new Promise<readonly string[]>(() => undefined) });
    const hanging = Date.now();
    expect(await refusal(fetchPage('http://site.test/', never))).toEqual([
      'time', 'the page took longer than 200 ms, every redirect and read together',
    ]);
    expect(Date.now() - hanging < 1_000).toBe(true);
    expect(never.dialed).toEqual([]);
  });

  it('leaves no unhandled rejection when the signal is already aborted and the resolver rejects', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const resolve = async (): Promise<readonly string[]> => {
        await new Promise((done) => setTimeout(done, 20));
        throw Object.assign(new Error('getaddrinfo ENOTFOUND site.test'), { code: 'ENOTFOUND' });
      };
      expect(await refusal(fetchPage('http://site.test/', { signal: AbortSignal.abort(), resolve }))).toEqual([
        'time', 'the page took longer than 10 seconds, every redirect and read together',
      ]);
      await new Promise((done) => setTimeout(done, 60));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

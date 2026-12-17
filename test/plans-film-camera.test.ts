import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentBrowserDriver,
  CaptureCapError,
  filmBrowserEnv,
  ShotStepError,
  stepArgs,
  type CliResult,
  type CliRunner,
  type WebShotPlan,
  type WebShotRequest,
} from '../src/media/web-adapter.js';

/**
 * The camera adapter's Research film path (#722): no domain allowlist, no
 * proxy, no inherited token, its own fresh session and empty config, the
 * film steps (open a whole address, scroll, press a named link), and the
 * page-load cap read from agent-browser's own request log. Everything runs
 * against a fake CLI; no browser, host or page is touched.
 */

function tmp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function recorder(answer: (argv: readonly string[]) => Partial<CliResult> = () => ({ code: 0 })) {
  const calls: { readonly argv: readonly string[]; readonly cwd: string; readonly env: NodeJS.ProcessEnv }[] = [];
  const run: CliRunner = async (argv, options) => {
    calls.push({ argv, cwd: options.cwd, env: options.env });
    const result = answer(argv);
    return { code: result.code ?? 0, stdout: result.stdout ?? '', stderr: result.stderr ?? '', error: result.error ?? null };
  };
  return { run, calls };
}

function plan(kind: 'screenshot' | 'clip' = 'screenshot'): WebShotPlan {
  return {
    shotId: 'F1',
    kind,
    viewport: { name: 'desktop', width: 1280, height: 800 },
    steps: [
      { action: 'open_url', url: 'https://www.pantryapps.example/pricing?plan=two' },
      { action: 'scroll', direction: 'down', pixels: 600 },
      { action: 'press_link', name: 'Shared list pricing' },
    ],
  };
}

function request(workDir: string, more: Partial<WebShotRequest> = {}): WebShotRequest {
  return {
    baseUrl: 'https://www.pantryapps.example/pricing?plan=two',
    plan: plan(),
    outFile: join(workDir, 'shot.png'),
    workDir,
    signal: new AbortController().signal,
    allowedDomains: null,
    ...more,
  };
}

function documents(count: number): string {
  const requests: Record<string, string>[] = Array.from({ length: count }, (_, index) => ({ url: `https://site.test/${index}`, resourceType: 'document' }));
  requests.push({ url: 'https://site.test/a.png', resourceType: 'image' });
  return JSON.stringify({ success: true, data: { requests }, error: null });
}

describe('GC\'s camera for Research filming (#722)', () => {
  it('films with no allowlist and no proxy, a fresh session and empty config, and the film steps', async () => {
    const workDir = tmp('gru-film-adapter-');
    const { run, calls } = recorder();
    const env = filmBrowserEnv({
      PATH: '/usr/bin', HOME: '/home/tester', TERM: 'xterm',
      GRU_TOKEN: 'secret', GRU_JOB_TOKEN: 'job-token', SOME_SECRET: 's', API_KEY: 'k',
      AWS_ACCESS_KEY_ID: 'aws', GITHUB_PAT: 'pat', DATABASE_URL: 'postgres://db', KUBECONFIG: 'kube', CUSTOM_FLAG: 'x',
      HTTPS_PROXY: 'http://proxy.test:8080', http_proxy: 'http://proxy.test:8080', NO_PROXY: 'localhost',
      AGENT_BROWSER_PROFILE: 'Default', AGENT_BROWSER_SESSION: 'mine',
    });
    const driver = new AgentBrowserDriver(run, () => env);
    await driver.shoot(request(workDir));
    const tails = calls.map((call) => call.argv.slice(5));
    expect(tails).toEqual([
      ['set', 'viewport', '1280', '800'],
      ['open', 'https://www.pantryapps.example/pricing?plan=two'],
      ['scroll', 'down', '600'],
      ['find', 'role', 'link', 'click', '--name', 'Shared list pricing'],
      ['screenshot', join(workDir, 'shot.png')],
      ['close'],
    ]);
    const head = calls[0]!.argv;
    expect(head.slice(0, 5)).toEqual(['agent-browser', '--config', expect.stringMatching(/agent-browser-[0-9a-f-]{36}\.json$/u), '--session', expect.stringMatching(/^gc-capture-[0-9a-f]{8}$/u)]);
    expect(head).not.toContain('--allowed-domains');
    expect(head).not.toContain('--proxy');
    expect(readFileSync(head[2]!, 'utf-8')).toBe('{}\n');
    for (const call of calls) {
      expect(call.cwd).toBe(workDir);
      expect(call.env['GRU_TOKEN']).toBeUndefined();
      expect(call.env['GRU_JOB_TOKEN']).toBeUndefined();
      expect(call.env['SOME_SECRET']).toBeUndefined();
      expect(call.env['API_KEY']).toBeUndefined();
      expect(call.env['AWS_ACCESS_KEY_ID']).toBeUndefined();
      expect(call.env['GITHUB_PAT']).toBeUndefined();
      expect(call.env['DATABASE_URL']).toBeUndefined();
      expect(call.env['KUBECONFIG']).toBeUndefined();
      expect(call.env['CUSTOM_FLAG']).toBeUndefined();
      expect(call.env['HTTPS_PROXY']).toBeUndefined();
      expect(call.env['http_proxy']).toBeUndefined();
      expect(call.env['NO_PROXY']).toBeUndefined();
      expect(call.env['AGENT_BROWSER_PROFILE']).toBeUndefined();
      expect(call.env['AGENT_BROWSER_SESSION']).toBeUndefined();
      expect(call.env['AGENT_BROWSER_DEFAULT_TIMEOUT']).toBe('15000');
      expect(call.env['PATH']).toBe('/usr/bin');
      expect(call.env['HOME']).toBe('/home/tester');
    }
    // A second shoot is a fresh session and a fresh empty config.
    await driver.shoot(request(workDir, { outFile: join(workDir, 'second.png') }));
    expect(calls[6]!.argv[4]).not.toBe(head[4]);
    expect(calls[6]!.argv[2]).not.toBe(head[2]);
    expect(stepArgs({ action: 'open_url', url: 'http://[::1]:9/x' }, 'http://ignored')).toEqual(['open', 'http://[::1]:9/x']);
    expect(stepArgs({ action: 'scroll', direction: 'up', pixels: 200 }, 'http://ignored')).toEqual(['scroll', 'up', '200']);
    expect(stepArgs({ action: 'press_link', name: 'Pricing' }, 'http://ignored')).toEqual(['find', 'role', 'link', 'click', '--name', 'Pricing']);
    rmSync(workDir, { recursive: true, force: true });
  });

  it('counts document loads and ends past the cap; the counter is shared across a film run\'s stills', async () => {
    const workDir = tmp('gru-film-adapter-');
    let networkCalls = 0;
    const { run, calls } = recorder((argv) => {
      if (!argv.includes('network')) return { code: 0 };
      networkCalls += 1;
      const index = Math.floor((networkCalls - 1) / 2);
      return { code: 0, stdout: networkCalls % 2 === 1 ? documents(0) : documents(index === 0 ? 6 : 6) };
    });
    const driver = new AgentBrowserDriver(run, () => ({}));
    const shared = { total: 0 };
    await driver.shoot(request(workDir, { pageLoads: shared, maxPageLoads: 12 }));
    expect(shared.total).toBe(6);
    await driver.shoot(request(workDir, { outFile: join(workDir, 'phone.png'), pageLoads: shared, maxPageLoads: 12 }));
    expect(shared.total).toBe(12);
    expect(calls.filter((call) => call.argv.includes('network')).map((call) => call.argv.slice(5))).toEqual([
      ['network', 'requests', '--json'], ['network', 'requests', '--json'],
      ['network', 'requests', '--json'], ['network', 'requests', '--json'],
    ]);
    // One more load past the cap: a named failure, and the session still closes.
    let reads = 0;
    const capped = recorder((argv) => {
      if (!argv.includes('network')) return { code: 0 };
      reads += 1;
      return { code: 0, stdout: reads === 1 ? documents(0) : documents(13) };
    });
    const cappedDriver = new AgentBrowserDriver(capped.run, () => ({}));
    const failed = cappedDriver.shoot(request(workDir, { maxPageLoads: 12 }));
    await expect(failed).rejects.toThrow(CaptureCapError);
    await expect(failed).rejects.toThrow('the page loaded 13 times, past the 12-page cap');
    expect(capped.calls.at(-1)!.argv.slice(5)).toEqual(['close']);
    rmSync(workDir, { recursive: true, force: true });
  });

  it('counts a clip\'s two recorded page loads by hand and the rest from its request log, including the tail', async () => {
    const workDir = tmp('gru-film-adapter-');
    let reads = 0;
    const { run, calls } = recorder((argv) => {
      if (!argv.includes('network')) return { code: 0 };
      reads += 1;
      return { code: 0, stdout: reads === 1 ? documents(0) : documents(10) };
    });
    const shared = { total: 0 };
    await new AgentBrowserDriver(run, () => ({})).shoot(request(workDir, {
      plan: plan('clip'), outFile: join(workDir, 'clip.webm'), pageLoads: shared, maxPageLoads: 12,
    }));
    expect(shared.total).toBe(12);
    const tails = calls.map((call) => call.argv.slice(5));
    expect(tails.map((tail) => tail[0])).toEqual(['record', 'set', 'record', 'network', 'scroll', 'find', 'wait', 'record', 'network', 'close']);
    expect(tails.at(-2)).toEqual(['network', 'requests', '--json']);
    let more = 0;
    const capped = recorder((argv) => {
      if (!argv.includes('network')) return { code: 0 };
      more += 1;
      return { code: 0, stdout: more === 1 ? documents(0) : documents(11) };
    });
    const failed = new AgentBrowserDriver(capped.run, () => ({})).shoot(request(workDir, {
      plan: plan('clip'), outFile: join(workDir, 'over.webm'), maxPageLoads: 12,
    }));
    await expect(failed).rejects.toThrow(CaptureCapError);
    await expect(failed).rejects.toThrow('the page loaded 13 times, past the 12-page cap');
    expect(capped.calls.at(-1)!.argv.slice(5)).toEqual(['close']);
    rmSync(workDir, { recursive: true, force: true });
  });

  it('keeps PR media\'s loopback allowlist by default and names a failed film step', async () => {
    const workDir = tmp('gru-film-adapter-');
    const { run, calls } = recorder();
    await new AgentBrowserDriver(run, () => ({})).shoot({
      baseUrl: 'http://127.0.0.1:4321', plan: plan(), outFile: join(workDir, 'app.png'), workDir, signal: new AbortController().signal,
    });
    expect(calls[0]!.argv.slice(5, 7)).toEqual(['--allowed-domains', '127.0.0.1']);
    const failing = recorder((argv) => (argv.includes('find') ? { code: 1, stdout: '\u001b[31m✗ Element not found.\u001b[0m' } : { code: 0 }));
    const shot = new AgentBrowserDriver(failing.run, () => ({})).shoot(request(workDir));
    await expect(shot).rejects.toThrow(ShotStepError);
    await expect(shot).rejects.toThrow('shot "F1" step 3 (press link "Shared list pricing") failed at desktop: ✗ Element not found.');
    rmSync(workDir, { recursive: true, force: true });
  });

  it('drops every GC token, secret and proxy variable from the film camera\'s environment', () => {
    const env = filmBrowserEnv({
      PATH: '/usr/bin', HOME: '/home/tester', LANG: 'en_US.UTF-8', LC_ALL: 'C', TMPDIR: '/tmp',
      GRU_TOKEN: 'a', GRU_JOB_TOKEN: 'b', GITHUB_TOKEN: 'c', GITHUB_PAT: 'p', MY_SECRET: 'd', PASSWORD: 'e', CREDENTIAL: 'f', AUTH_SOCK: 'g',
      AWS_ACCESS_KEY_ID: 'aws', AWS_SECRET_ACCESS_KEY: 'aws-secret', DATABASE_URL: 'postgres://db', KUBECONFIG: 'kube',
      GOOGLE_APPLICATION_CREDENTIALS: '/secret.json', AZURE_CLIENT_SECRET: 'azure', CUSTOM_FLAG: 'x',
      HTTP_PROXY: 'h', HTTPS_PROXY: 'i', ALL_PROXY: 'j', http_proxy: 'k', no_proxy: 'l',
      AGENT_BROWSER_PROFILE: 'm', AGENT_BROWSER_HEADED: '1',
    });
    expect(env).toEqual({
      PATH: '/usr/bin', HOME: '/home/tester', LANG: 'en_US.UTF-8', LC_ALL: 'C', TMPDIR: '/tmp', AGENT_BROWSER_DEFAULT_TIMEOUT: '15000',
    });
  });
});

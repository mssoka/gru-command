/**
 * The default-upgrade step in the compiled service boot: applied before the
 * first config load, announced once, and never able to stop the start.
 * The registry is the test's own (test/helpers/config-defaults-preload.mjs);
 * the instance is a throwaway home with a fake token.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { CONFIG_DEFAULTS_EVENT, CONFIG_DEFAULTS_NOTICE_KIND, latestDefaultsVersion } from '../src/config-defaults.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { pickFreePort, startRealService } from './helpers/real-service.mjs';

const preload = join(import.meta.dirname, 'helpers', 'config-defaults-preload.mjs');

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function instanceDirs(): { home: string; workspace: string; moved: string } {
  const root = mkdtempSync(join(tmpdir(), 'gru-config-defaults-service-'));
  cleanupDirs.push(root);
  const dirs = { home: join(root, 'home'), workspace: join(root, 'workspace'), moved: join(root, 'moved-workspace') };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  return dirs;
}

const backups = (home: string): readonly string[] =>
  readdirSync(home).filter((name) => name.startsWith('config.toml.before-defaults-'));

const pendingRecords = (home: string): readonly string[] =>
  readdirSync(home).filter((name) => name.startsWith('config.toml.defaults-pending-'));

function logRecords(home: string): readonly Record<string, unknown>[] {
  return readFileSync(join(home, 'logs', 'service.log'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** What the stopped service left in its ledger. */
function told(home: string): { events: readonly string[]; notices: readonly { routing: string; title: string }[] } {
  const db = new LedgerDb(home);
  try {
    const events = db.handle.prepare('SELECT payload FROM events WHERE kind = ?').all(CONFIG_DEFAULTS_EVENT)
      .map((row) => String((row as { payload: unknown }).payload));
    const notices = new LedgerApi(db.handle).listNotifications({ limit: 100 })
      .filter((row) => row.kind === CONFIG_DEFAULTS_NOTICE_KIND)
      .map(({ routing, title }) => ({ routing, title }));
    return { events, notices };
  } finally {
    db.close();
  }
}

describe('new default settings at the compiled service start', () => {
  it('rewrites the config before the first load and tells the owner once, across a restart', async () => {
    const { home, workspace, moved } = instanceDirs();
    const options = {
      port: await pickFreePort(),
      token: 'defaults-service-token',
      home,
      workspace,
      reviewEnabled: false,
      requireWebDist: false,
      nodeImport: preload,
      extraEnv: { GRU_TEST_OLD_WORKSPACE: workspace, GRU_TEST_NEW_WORKSPACE: moved },
      extraConfig: ['[silas.autopilot]', 'enabled = false # mine to keep', 'default_mode = "dry-run"'],
    };
    const first = await startRealService(options);
    await first.stop();

    const upgraded = readFileSync(join(home, 'config.toml'), 'utf8');
    expect(upgraded).toContain('enabled = true # mine to keep\ndefault_mode = "enforce"');
    expect(upgraded).toContain('defaults_version = 1');
    expect(backups(home)).toHaveLength(1);
    const original = readFileSync(join(home, backups(home)[0] as string), 'utf8');
    expect(original).toContain(`workspace_root = "${workspace}"`);
    expect(original).not.toContain('defaults_version');
    // The service loaded the rewritten file, not the one it found.
    expect(logRecords(home).find((record) => record['msg'] === 'boot')?.['workspace_root']).toBe(moved);
    expect(logRecords(home).filter((record) => record['msg'] === 'new default settings checked against config.toml')).toHaveLength(1);
    expect(told(home).events).toHaveLength(1);
    expect(told(home).notices).toEqual([{ routing: 'fyi', title: expect.stringContaining('new recommended values') }]);
    expect(pendingRecords(home)).toEqual([]);

    const second = await startRealService({ ...options, keepConfig: true });
    await second.stop();
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(upgraded);
    expect(backups(home)).toHaveLength(1);
    expect(told(home).events).toHaveLength(1);
    expect(told(home).notices).toHaveLength(1);
    expect(readFileSync(join(home, 'logs', 'service.log'), 'utf8')).not.toContain('defaults-service-token');
  }, 180_000);

  it('switches the old generated autopilot block over at a real start, and tells the owner once', async () => {
    const { home, workspace } = instanceDirs();
    // The shipped registry: no preload.
    const options = {
      port: await pickFreePort(),
      token: 'defaults-service-token',
      home,
      workspace,
      reviewEnabled: false,
      requireWebDist: false,
      extraConfig: ['[silas.autopilot]', 'enabled = false', 'default_mode = "dry-run"', '[silas.autopilot.rules]'],
    };
    const first = await startRealService(options);
    await first.stop();
    const upgraded = readFileSync(join(home, 'config.toml'), 'utf8');
    expect(upgraded).toContain('[silas.autopilot]\nenabled = true\ndefault_mode = "enforce"\n[silas.autopilot.rules]\n');
    // The same start adds the settings the file lacks, as comments (#724).
    expect(upgraded).toContain(`defaults_version = ${String(latestDefaultsVersion())}`);
    expect(upgraded).toContain('\n# [merge]\n');
    const second = await startRealService({ ...options, keepConfig: true });
    await second.stop();
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toBe(upgraded);
    expect(backups(home)).toHaveLength(1);
    expect(told(home).events).toHaveLength(1);
    expect(JSON.parse(told(home).events[0] as string)).toMatchObject({
      version: latestDefaultsVersion(),
      changes: [{ key: 'silas.autopilot.enabled', old: false, new: true }, { key: 'silas.autopilot.default_mode', old: 'dry-run', new: 'enforce' }],
    });
    expect(told(home).notices).toEqual([{ routing: 'fyi', title: expect.stringContaining('new recommended values') }]);
    expect(pendingRecords(home)).toEqual([]);
  }, 180_000);

  it('still tells the owner at the next start when a start died after the rewrite and before telling them', async () => {
    const { home, workspace, moved } = instanceDirs();
    const options = {
      port: await pickFreePort(),
      token: 'defaults-service-token',
      home,
      workspace,
      reviewEnabled: false,
      requireWebDist: false,
      nodeImport: preload,
      extraEnv: { GRU_TEST_OLD_WORKSPACE: workspace, GRU_TEST_NEW_WORKSPACE: moved },
      extraConfig: ['[silas.autopilot]', 'enabled = false', 'default_mode = "dry-run"'],
    };
    // A corrupt chat log refuses the start after the config is rewritten and
    // the ledger is open, before anything is said.
    const frames = join(home, 'chat', 'gru.frames.jsonl');
    mkdirSync(join(home, 'chat'), { recursive: true });
    writeFileSync(frames, 'not a frame\nnot a frame either\n');
    await expect(startRealService(options)).rejects.toThrow(/exited/u);
    expect(readFileSync(join(home, 'config.toml'), 'utf8')).toContain('defaults_version = 1');
    expect(told(home)).toEqual({ events: [], notices: [] });
    expect(pendingRecords(home)).toHaveLength(1);

    rmSync(frames);
    for (let start = 0; start < 2; start += 1) {
      const service = await startRealService({ ...options, keepConfig: true });
      await service.stop();
      expect(told(home).events, `start ${start}`).toHaveLength(1);
      expect(told(home).notices, `start ${start}`).toHaveLength(1);
      expect(pendingRecords(home), `start ${start}`).toEqual([]);
    }
    expect(backups(home)).toHaveLength(1);
  }, 180_000);

  it('starts on the unchanged config when the step fails, and says so by name', async () => {
    const { home, workspace } = instanceDirs();
    const service = await startRealService({
      port: await pickFreePort(),
      token: 'defaults-service-token',
      home,
      workspace,
      reviewEnabled: false,
      requireWebDist: false,
      nodeImport: preload,
      // The new workspace would hold the data folder, which the loader
      // refuses: the proof fails, and only the new text is refused.
      extraEnv: { GRU_TEST_OLD_WORKSPACE: workspace, GRU_TEST_NEW_WORKSPACE: dirname(home) },
      extraConfig: ['[silas.autopilot]', 'enabled = false', 'default_mode = "dry-run"'],
    });
    let config = '';
    try {
      config = readFileSync(join(home, 'config.toml'), 'utf8');
      expect((await fetch(`${service.baseUrl}/health`)).ok).toBe(true);
    } finally {
      await service.stop();
    }
    expect(config).toContain('enabled = false\ndefault_mode = "dry-run"');
    expect(config).toContain(`workspace_root = "${workspace}"`);
    expect(config).not.toContain('defaults_version');
    expect(backups(home)).toEqual([]);
    expect(logRecords(home).find((record) => record['msg'] === 'boot')?.['workspace_root']).toBe(workspace);
    expect(logRecords(home).filter((record) => record['level'] === 'error' && record['error'] === 'ConfigDefaultsError')).toHaveLength(1);
    expect(told(home)).toEqual({ events: [], notices: [] });
  }, 120_000);
});

import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { previewRefusedMarker } from '../src/artifacts/context.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { IntakeError } from '../src/intake/types.js';
import {
  DISK_EVENTS, DISK_RECLAIM_KIND, diskFloorFor, diskServiceFor, type DiskService,
} from '../src/maintenance/disk.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { planIntakeId } from '../src/plans/build-slice.js';
import { handoffFixture, REPO, type HandoffFixture } from './helpers/plans-handoff-fixture.js';

/**
 * Plan previews written to intake's operational store by the Plan room's
 * approval are reclaimed by the disk lifecycle once the press settled —
 * recorded approval or refused press — and only while no ledger record
 * mentions the folder, a file path in it or an exact file hash (#727).
 */

const GIB = 1024 ** 3;
const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

interface DiskOptions {
  readonly budgetGb?: number;
  readonly floorGb?: number;
  readonly mode?: 'automatic' | 'proposed';
  readonly notifications?: NotificationCenter;
  readonly usage?: (path: string) => Promise<{ readonly bytes: number; readonly sharedBytes: number }>;
}

function diskFor(h: HandoffFixture, options: DiskOptions = {}): DiskService {
  const dataDir = join(h.root, 'data');
  const root = join(h.root, 'lanes');
  const preserveRoot = join(h.root, 'preserve');
  mkdirSync(root, { recursive: true });
  mkdirSync(preserveRoot, { recursive: true });
  const config = {
    dataDir,
    worktrees: {
      root, preserveRoot,
      diskBudgetGb: options.budgetGb ?? 0,
      minFreeDiskGb: options.floorGb ?? 0,
      reclaimMode: options.mode ?? 'automatic' as const,
    },
  };
  const floor = diskFloorFor(config, {
    ledger: h.ledger,
    log: () => {},
    statfs: async () => ({ freeBytes: 100 * GIB, totalBytes: 500 * GIB }),
    device: async () => 'test-disk',
    now: () => Date.now(),
  });
  return diskServiceFor(config, {
    ledger: h.ledger,
    bus: h.bus,
    notifications: (options.notifications ?? new NotificationCenter({ ledger: h.ledger, bus: h.bus })) as never,
    worktrees: { listWorktrees: () => [] } as never,
    expiry: {
      expirableReviews: () => [],
      expireJobReviews: async () => null,
      reviewsInUse: () => null,
    },
    floor,
    workerTurns: () => ({ held: 0, queued: 0 }),
    verificationBusy: () => false,
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    log: () => {},
  });
}

function previewFiles(folder: string): readonly { readonly path: string; readonly bytes: Buffer }[] {
  return ['input.json', 'capture.json', 'proposal.json'].map((name) => {
    const path = join(folder, name);
    return { path, bytes: readFileSync(path) };
  });
}

interface RefusedOptions {
  readonly selected?: readonly string[];
  readonly blueprintFile?: boolean;
}

async function refusedPreview(h: HandoffFixture, options: RefusedOptions = {}): Promise<{ readonly planId: string; readonly folder: string }> {
  const planId = h.agreedPlan();
  let folder = '';
  const preview = h.intake.previewPlan.bind(h.intake);
  const spy = vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
    const request = input as { readonly intakeId: string; readonly requestId: string };
    folder = h.intake.previewRequestFolder(h.repoPath, request.intakeId, request.requestId);
    const proposal = await preview(input);
    h.ledger.answerPlanQuestion(planId, 'sign-in', { answer: { kind: 'text', text: 'A code by text message' }, cardRevision: 1 });
    return proposal;
  });
  const reply = await h.approve(planId, [...(options.selected ?? ['shared-list'])], options.blueprintFile === false ? { blueprintFile: false } : {});
  spy.mockRestore();
  expect(reply).toMatchObject({ status: 409, body: { error: 'build_held' } });
  expect(folder).not.toBe('');
  expect(existsSync(join(folder, 'proposal.json'))).toBe(true);
  expect(existsSync(previewRefusedMarker(folder))).toBe(true);
  return { planId, folder };
}

function latestEvent(h: HandoffFixture, kind: string): Record<string, unknown> | undefined {
  const event = h.ledger.listEvents({ limit: 1000 }).filter((row) => row.kind === kind).sort((left, right) => right.seq - left.seq)[0];
  return event?.payload as Record<string, unknown> | undefined;
}

describe('plan previews are reclaimed by the disk lifecycle (#727)', () => {
  it('removes a recorded approval\'s preview folder and keeps the approval, its hand-overs and handedOverEntry whole', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const reply = await h.approve(planId, ALL);
    expect(reply.status).toBe(200);
    await h.pipeline.whenIdle();
    const approval = reply.body['approval'] as { readonly approvalId: string };
    const intakeId = planIntakeId(planId, approval.approvalId);
    const folder = h.intake.previewRequestFolder(h.repoPath, intakeId, approval.approvalId);
    expect(existsSync(join(folder, 'input.json'))).toBe(true);
    expect(existsSync(join(folder, 'capture.json'))).toBe(true);
    expect(existsSync(join(folder, 'proposal.json'))).toBe(true);
    const beforeState = h.ledger.planBuildState(planId);
    expect(beforeState).not.toBeNull();
    const hand = beforeState!.handOvers.find((item) => item.key === 'shared-list')!;
    const beforeEntry = h.build.handedOverEntry(planId, 'shared-list', hand.entryId);
    expect(beforeEntry?.entry.briefing.length).toBeGreaterThan(0);

    const disk = diskFor(h, { budgetGb: 30, floorGb: 0 });
    try {
      await disk.check('reconcile');
    } finally {
      await disk.stop();
    }

    expect(existsSync(folder)).toBe(false);
    expect(h.ledger.planBuildState(planId)).toEqual(beforeState);
    expect(h.build.handedOverEntry(planId, 'shared-list', hand.entryId)).toEqual(beforeEntry);
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { id: string } | null }[] };
    expect(view.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      handover: 'handed-over', entry: { id: hand.entryId },
    });
    expect(latestEvent(h, DISK_EVENTS.step)).toMatchObject({
      step: 'reclaim-preview', outcome: 'done', trigger: 'housekeeping:reconcile',
    });
    expect(latestEvent(h, DISK_EVENTS.pass)).toMatchObject({ trigger: 'housekeeping:reconcile' });
  });

  it('removes a refused press\'s preview folder and its marker, leaving no approval', async () => {
    const h = await handoffFixture();
    const { planId, folder } = await refusedPreview(h);
    expect(h.ledger.listPlanBuildApprovals(planId)).toEqual([]);
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
    } finally {
      await disk.stop();
    }
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(previewRefusedMarker(folder))).toBe(false);
    expect(h.ledger.listPlanBuildApprovals(planId)).toEqual([]);
  });

  it('keeps folders a ledger record still mentions by path or file hash, and keeps an active press\'s folder until released', async () => {
    const h = await handoffFixture();
    const byPath = await refusedPreview(h, { selected: ['shared-list'], blueprintFile: true });
    const byHash = await refusedPreview(h, { selected: ['shared-list'], blueprintFile: false });
    const active = await refusedPreview(h, { selected: ['barcode-scanning'], blueprintFile: true });
    const hash = createHash('sha256').update(readFileSync(join(byHash.folder, 'proposal.json'))).digest('hex');
    h.ledger.appendCustomEvent({ kind: 'test.preview-reference', payload: { path: join(byPath.folder, 'capture.json') } });
    h.ledger.appendCustomEvent({ kind: 'test.preview-reference', payload: { sha256: hash } });
    const filesBefore = [...previewFiles(byPath.folder), ...previewFiles(byHash.folder)];
    const release = h.intake.holdPreview(active.folder);
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
      expect(existsSync(byPath.folder)).toBe(true);
      expect(existsSync(byHash.folder)).toBe(true);
      expect(existsSync(active.folder)).toBe(true);
      for (const file of filesBefore) expect(readFileSync(file.path)).toEqual(file.bytes);
      release();
      await disk.check('reconcile');
      expect(existsSync(active.folder)).toBe(false);
      expect(existsSync(byPath.folder)).toBe(true);
      expect(existsSync(byHash.folder)).toBe(true);
    } finally {
      release();
      await disk.stop();
    }
  });

  it('keeps a timed-out preview guarded until it settles, then reclaims it without a late unmarked orphan', async () => {
    const h = await handoffFixture({ previewTimeoutMs: 60 });
    const planId = h.agreedPlan();
    let folder = '';
    const preview = h.intake.previewPlan.bind(h.intake);
    const spy = vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const request = input as { readonly intakeId: string; readonly requestId: string };
      folder = h.intake.previewRequestFolder(h.repoPath, request.intakeId, request.requestId);
      const proposal = await preview(input);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 180));
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, 'late.txt'), 'late write\n');
      return proposal;
    });
    const reply = await h.approve(planId, ['shared-list']);
    spy.mockRestore();
    expect(reply).toMatchObject({ status: 503, body: { error: 'build_interrupted' } });
    expect(folder).not.toBe('');
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
      expect(existsSync(folder)).toBe(true);
      await vi.waitFor(() => expect(existsSync(join(folder, 'late.txt'))).toBe(true), { timeout: 2000 });
      await new Promise((resolveTick) => setTimeout(resolveTick, 40));
      expect(existsSync(previewRefusedMarker(folder))).toBe(true);
      await disk.check('reconcile');
      expect(existsSync(folder)).toBe(false);
      expect(existsSync(previewRefusedMarker(folder))).toBe(false);
      await new Promise((resolveTick) => setTimeout(resolveTick, 80));
      expect(existsSync(folder)).toBe(false);
    } finally {
      spy.mockRestore();
      await disk.stop();
    }
  });

  it('cleans stale refusal markers, logs a missing preview namespace, and preserves the original refusal when the marker fails', async () => {
    const h = await handoffFixture();
    // A refusal before any preview folders exist: no marker, original response, logged.
    const noFolderPlan = h.agreedPlan();
    let noFolder = '';
    const missing = vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const request = input as { readonly intakeId: string; readonly requestId: string };
      noFolder = h.intake.previewRequestFolder(h.repoPath, request.intakeId, request.requestId);
      throw new IntakeError('intake_storage_error', 'storage failed before the folder was written', 500);
    });
    const noFolderReply = await h.approve(noFolderPlan, ['shared-list']);
    missing.mockRestore();
    expect(noFolderReply).toMatchObject({ status: 500, body: { error: 'build_refused' } });
    expect(noFolder).not.toBe('');
    expect(existsSync(noFolder)).toBe(false);
    expect(existsSync(previewRefusedMarker(noFolder))).toBe(false);
    expect(h.logs.some((line) => line.level === 'warn' && line.msg.includes('no preview request namespace'))).toBe(true);

    // A marker write failure never replaces the real refusal.
    const failedMarkerPlan = h.agreedPlan();
    let failedFolder = '';
    const preview = h.intake.previewPlan.bind(h.intake);
    const previewSpy = vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const request = input as { readonly intakeId: string; readonly requestId: string };
      failedFolder = h.intake.previewRequestFolder(h.repoPath, request.intakeId, request.requestId);
      const proposal = await preview(input);
      h.ledger.answerPlanQuestion(failedMarkerPlan, 'sign-in', { answer: { kind: 'text', text: 'A code by text message' }, cardRevision: 1 });
      return proposal;
    });
    const markerSpy = vi.spyOn(h.intake, 'markPreviewRefused').mockImplementation(() => {
      throw new Error('ENOSPC writing the refusal marker');
    });
    const failedMarkerReply = await h.approve(failedMarkerPlan, ['shared-list']);
    previewSpy.mockRestore();
    markerSpy.mockRestore();
    expect(failedMarkerReply).toMatchObject({ status: 409, body: { error: 'build_held' } });
    expect(existsSync(failedFolder)).toBe(true);
    expect(existsSync(previewRefusedMarker(failedFolder))).toBe(false);
    expect(h.logs.some((line) => line.level === 'error' && line.msg.includes('original refusal stands'))).toBe(true);

    // A stale marker whose folder is gone is removed by the disk lifecycle.
    const orphan = await refusedPreview(h, { selected: ['barcode-scanning'], blueprintFile: false });
    rmSync(orphan.folder, { recursive: true, force: true });
    expect(existsSync(orphan.folder)).toBe(false);
    expect(existsSync(previewRefusedMarker(orphan.folder))).toBe(true);
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
    } finally {
      await disk.stop();
    }
    expect(existsSync(previewRefusedMarker(orphan.folder))).toBe(false);
  });

  it('keeps the operational path forms and JSON-escaped file paths in ledger mentions', async () => {
    const h = await handoffFixture();
    const target = await refusedPreview(h);
    const dataDir = join(h.root, 'data');
    const parts = relative(dataDir, target.folder).split(sep);
    const intakeId = parts[3]!;
    const requestId = parts[6]!;
    const odd = 'odd "name" \\ file.txt';
    writeFileSync(join(target.folder, odd), 'odd file\n');
    const proposal = join(target.folder, 'proposal.json');
    const hash = createHash('sha256').update(readFileSync(proposal)).digest('hex');
    const forms = [
      target.folder,
      proposal,
      relative(dataDir, target.folder),
      relative(dataDir, proposal),
      `intakes/${intakeId}/operational/requests/${requestId}`,
      `intakes/${intakeId}/operational/requests/${requestId}/proposal.json`,
      `operational/requests/${requestId}`,
      `operational/requests/${requestId}/proposal.json`,
      `requests/${requestId}`,
      `requests/${requestId}/proposal.json`,
      join(target.folder, odd),
      hash,
    ];
    const event = h.ledger.appendCustomEvent({ kind: 'test.preview-holder', payload: { value: '' } });
    const disk = diskFor(h);
    try {
      for (const form of forms) {
        h.db.handle.prepare('UPDATE events SET payload = ? WHERE seq = ?').run(JSON.stringify({ value: form }), event.seq);
        await disk.check('reconcile');
        expect(existsSync(target.folder), form).toBe(true);
      }
      h.db.handle.prepare('UPDATE events SET payload = ? WHERE seq = ?').run('{}', event.seq);
      await disk.check('reconcile');
      expect(existsSync(target.folder)).toBe(false);
    } finally {
      await disk.stop();
    }
  });

  it('scans every free-text ledger column and JSON-escaped strings for references', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    h.ledger.addJob({ id: 'mention-job', repo: REPO, title: 'Mention job', briefing: 'Mention briefing' });
    h.ledger.addRound({ jobId: 'mention-job', lenses: ['stranger'] });
    const now = '2026-01-01T00:00:00.000Z';
    const db = h.db.handle;
    db.prepare("INSERT INTO plan_marks (plan_id, kind, key, marked_at, text) VALUES (?, 'kept', 'mark', ?, 'mark text')").run(planId, now);
    db.prepare(
      `INSERT INTO decisions (id, subject, decision, covers, reason, by, created_at)
       VALUES ('mention-decision', 'job:mention-job', 'hold', '["sweep-ack"]', 'reason', 'owner', ?)`,
    ).run(now);
    db.prepare(
      `INSERT INTO job_amendments
         (id, job_id, version, body, body_sha256, supersedes, approval_by, approval_reference,
          previous_contract_sha256, contract_sha256, request_sha256, created_at)
       VALUES ('mention-amendment', 'mention-job', 1, 'body', 'body-sha', '[]', 'owner', 'reference', 'prev', 'contract', 'request', ?)`,
    ).run(now);
    if (db.prepare('SELECT 1 FROM job_briefings WHERE job_id = ?').get('mention-job') === undefined) {
      db.prepare('INSERT INTO job_briefings (job_id, briefing) VALUES (?, ?)').run('mention-job', 'Mention briefing');
    }
    const targets: readonly (readonly [string, string])[] = [
      ['events', 'payload'], ['intake_reviews', 'record'],
      ['pipeline_entries', 'briefing'], ['pipeline_entries', 'title'], ['pipeline_entries', 'failure_reason'],
      ['pipeline_entries', 'correction'], ['pipeline_entries', 'hold_reason'], ['pipeline_entries', 'defer_reason'],
      ['pipeline_entries', 'reconcile_note'], ['pipeline_entries', 'claim'],
      ['job_briefings', 'briefing'], ['jobs', 'title'], ['jobs', 'note'],
      ['notifications', 'title'], ['notifications', 'detail'], ['notifications', 'resolution_detail'], ['notifications', 'decision_json'],
      ['plan_blueprints', 'body'], ['plan_blueprints', 'knew'],
      ['plan_questions', 'card'], ['plan_questions', 'answer'], ['plan_questions', 'note'],
      ['plan_messages', 'body'], ['plan_marks', 'text'],
      ['plans', 'planner_read'], ['plans', 'planner_dealt'],
      ['decisions', 'reason'], ['decisions', 'cleared_reason'],
      ['rounds', 'target_ref'], ['rounds', 'verdict'], ['rounds', 'lenses'],
      ['job_amendments', 'body'], ['job_amendments', 'approval_by'], ['job_amendments', 'approval_reference'], ['job_amendments', 'supersedes'],
    ];
    let index = 0;
    const columnNames = (table: string): readonly string[] =>
      (db.prepare(`PRAGMA table_info("${table}")`).all() as { readonly name: string }[]).map((column) => column.name);
    for (const [table, column] of targets) {
      if (!columnNames(table).includes(column)) continue;
      const row = db.prepare(`SELECT rowid AS id FROM "${table}" LIMIT 1`).get() as { readonly id: number } | undefined;
      if (row === undefined) throw new Error(`${table} has no row to test ${column}`);
      index += 1;
      const needle = `mention:${table}.${column}:${index}`;
      db.prepare(`UPDATE "${table}" SET "${column}" = ? WHERE rowid = ?`).run(needle, row.id);
      expect(h.ledger.ledgerMentions([needle]), `${table}.${column}`).toBe(true);
    }
    const escaped = 'path with "quote" and \\ slash and\nnewline';
    h.ledger.appendCustomEvent({ kind: 'test.escaped-mention', payload: { value: escaped } });
    expect(h.ledger.ledgerMentions([escaped])).toBe(true);
    expect(h.ledger.ledgerMentions(['a string no ledger record contains'])).toBe(false);
  });

  it('refuses symlinked ancestors and mismatched intake or project ownership before removal', async () => {
    const h = await handoffFixture();
    const linked = await refusedPreview(h, { selected: ['shared-list'], blueprintFile: true });
    const operational = join(linked.folder, '..', '..');
    const outside = join(h.root, 'outside');
    mkdirSync(outside, { recursive: true });
    const moved = join(outside, 'operational');
    renameSync(operational, moved);
    symlinkSync(moved, operational, 'dir');
    const movedFolder = join(moved, 'requests', linked.folder.split('/').at(-1)!);
    const mismatch = await refusedPreview(h, { selected: ['barcode-scanning'], blueprintFile: true });
    const wrongRequest = join(mismatch.folder, '..', 'wrong-request');
    renameSync(mismatch.folder, wrongRequest);
    renameSync(previewRefusedMarker(mismatch.folder), previewRefusedMarker(wrongRequest));
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
    } finally {
      await disk.stop();
    }
    expect(existsSync(join(movedFolder, 'proposal.json'))).toBe(true);
    expect(existsSync(previewRefusedMarker(movedFolder))).toBe(true);
    expect(existsSync(join(wrongRequest, 'proposal.json'))).toBe(true);

    const h2 = await handoffFixture();
    const wrongProject = await refusedPreview(h2);
    const dataDir = join(h2.root, 'data');
    const parts = relative(dataDir, wrongProject.folder).split(sep);
    const projectDir = join(dataDir, 'projects', parts[1]!);
    const movedProject = join(dataDir, 'projects', '0'.repeat(64));
    renameSync(projectDir, movedProject);
    const movedFolder2 = join(movedProject, 'intakes', parts[3]!, 'operational', 'requests', parts[6]!);
    const disk2 = diskFor(h2);
    try {
      await disk2.check('reconcile');
    } finally {
      await disk2.stop();
    }
    expect(existsSync(join(movedFolder2, 'proposal.json'))).toBe(true);
  });

  it('posts a settled preview in the proposed reclaim card and removes it on Accept', async () => {
    const h = await handoffFixture();
    const { folder } = await refusedPreview(h);
    const notifications = new NotificationCenter({ ledger: h.ledger, bus: h.bus });
    const disk = diskFor(h, {
      budgetGb: 0.001, floorGb: 0, mode: 'proposed', notifications,
      usage: async () => ({ bytes: 10 * GIB, sharedBytes: 0 }),
    });
    disk.start();
    await disk.idle();
    const card = h.ledger.listOpenNotificationsByKinds([DISK_RECLAIM_KIND])[0];
    expect(card?.detail).toContain('Delete the plan preview request folder');
    expect(existsSync(folder)).toBe(true);
    notifications.decide(card!.id, 'accept', 'owner');
    await disk.check('decision');
    await disk.idle();
    expect(existsSync(folder)).toBe(false);
    await disk.stop();
  });

  it('refuses GET read, review and diff for a plan intake id after its preview was reclaimed', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const reply = await h.approve(planId, ALL);
    expect(reply.status).toBe(200);
    const approval = reply.body['approval'] as { readonly approvalId: string };
    const intakeId = planIntakeId(planId, approval.approvalId);
    const folder = h.intake.previewRequestFolder(h.repoPath, intakeId, approval.approvalId);
    const disk = diskFor(h);
    try {
      await disk.check('reconcile');
    } finally {
      await disk.stop();
    }
    expect(existsSync(folder)).toBe(false);

    const token = 'reclaim-http-token';
    const hook = createDispatchServer({
      config: { auth: { token }, dataDir: join(h.root, 'data') } as never,
      ledger: h.ledger,
      dispatch: { dispatch: async () => ({ settled: Promise.resolve() }) } as never,
      wave: {} as never,
      pipeline: h.pipeline,
      pendingProducerBlockers: () => [],
      intake: h.intake,
      intakeApproval: h.approval,
    });
    const server = createServer((req, res) => {
      if (!hook.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) {
        res.statusCode = 404;
        res.end();
      }
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
      const query = `repoPath=${encodeURIComponent(h.repoPath)}`;
      for (const path of [
        `/api/intake/${encodeURIComponent(intakeId)}/requests/${encodeURIComponent(approval.approvalId)}?${query}`,
        `/api/intake/${encodeURIComponent(intakeId)}/review?${query}`,
        `/api/intake/${encodeURIComponent(intakeId)}/diff?${query}&from=${encodeURIComponent(approval.approvalId)}&to=next`,
      ]) {
        const response = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
        expect(response.status, path).toBe(409);
        expect(await response.json(), path).toMatchObject({ error: 'intake_plan_source' });
      }
    } finally {
      hook.dispose();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

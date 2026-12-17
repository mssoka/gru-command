import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { previewRefusedMarker } from '../src/artifacts/context.js';
import { diskFloorFor, diskServiceFor, type DiskService } from '../src/maintenance/disk.js';
import { planIntakeId } from '../src/plans/build-slice.js';
import { handoffFixture, type HandoffFixture } from './helpers/plans-handoff-fixture.js';

/**
 * Plan previews written to intake's operational store by the Plan room's
 * approval are reclaimed by the disk lifecycle once the press settled —
 * recorded approval or refused press — and only while no ledger record
 * mentions the folder, a file path in it or an exact file hash (#727).
 */

const GIB = 1024 ** 3;
const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

function diskFor(h: HandoffFixture): DiskService {
  const dataDir = join(h.root, 'data');
  const root = join(h.root, 'lanes');
  const preserveRoot = join(h.root, 'preserve');
  mkdirSync(root, { recursive: true });
  mkdirSync(preserveRoot, { recursive: true });
  const config = {
    dataDir,
    worktrees: { root, preserveRoot, diskBudgetGb: 0, minFreeDiskGb: 0, reclaimMode: 'automatic' as const },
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
    notifications: { post: () => {} } as never,
    worktrees: { listWorktrees: () => [] } as never,
    expiry: {
      expirableReviews: () => [],
      expireJobReviews: async () => null,
      reviewsInUse: () => null,
    },
    floor,
    workerTurns: () => ({ held: 0, queued: 0 }),
    verificationBusy: () => false,
    log: () => {},
  });
}

function previewFiles(folder: string): readonly { readonly path: string; readonly bytes: Buffer }[] {
  return ['input.json', 'capture.json', 'proposal.json'].map((name) => {
    const path = join(folder, name);
    return { path, bytes: readFileSync(path) };
  });
}

async function refusedPreview(h: HandoffFixture): Promise<{ readonly planId: string; readonly folder: string }> {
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
  const reply = await h.approve(planId, ['shared-list']);
  spy.mockRestore();
  expect(reply).toMatchObject({ status: 409, body: { error: 'build_held' } });
  expect(folder).not.toBe('');
  expect(existsSync(join(folder, 'proposal.json'))).toBe(true);
  expect(existsSync(previewRefusedMarker(folder))).toBe(true);
  return { planId, folder };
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

    const disk = diskFor(h);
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
    const byPath = await refusedPreview(h);
    const byHash = await refusedPreview(h);
    const active = await refusedPreview(h);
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
});

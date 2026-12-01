import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { ROLL_RECORD_SCHEMA_VERSION, readRollMarker, writeRollMarker, writeRollState } from '../src/roll/state.js';
import {
  FREEZE_RESTART_NOTE_KIND,
  FREEZE_RESTART_REQUESTED_BY,
  FREEZE_UNRECOVERED_KIND,
  FREEZE_UNRECOVERED_TITLE,
} from '../src/supervision/pool-freeze.js';
import { pickFreePort, startRealService } from './helpers/real-service.mjs';

/**
 * The boot that follows a pool-freeze self-restart, through the REAL
 * composition: the compiled service adopts the watchdog's roll marker, posts
 * the one board note for it and clears the frozen process's owner notice.
 * Removing either line from main's boot fails this test. The same boot
 * starts the pool rotation that prevents the freeze, on macOS only.
 */

const cleanup: string[] = [];
afterEach(() => {
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

describe('compiled service: the boot after a pool-freeze self-restart', () => {
  it('posts one board note naming the freeze and resolves the frozen process\'s owner notice', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gru-pool-freeze-service-home-'));
    const workspace = mkdtempSync(join(tmpdir(), 'gru-pool-freeze-service-workspace-'));
    cleanup.push(home, workspace);

    // What the frozen process left: its owner notice from an earlier refused
    // restart, and the record and marker of the self-restart that then ran.
    const db = new LedgerDb(home);
    try {
      new LedgerApi(db.handle, { bus: new EventBus() }).recordNotification({
        id: 'frozen-notice',
        kind: FREEZE_UNRECOVERED_KIND,
        routing: 'needs-owner',
        severity: 'error',
        title: FREEZE_UNRECOVERED_TITLE,
      });
    } finally {
      db.close();
    }
    const sha = 'f'.repeat(40);
    const reason = 'background file and network work stopped answering at 2026-11-30T04:27:40.000Z (still pending after 15 min, 15 checks)';
    const at = '2026-11-30T04:42:41.000Z';
    writeRollState(home, {
      schemaVersion: ROLL_RECORD_SCHEMA_VERSION,
      rollId: 'roll-freeze-boot',
      phase: 'swap',
      mode: 'restart',
      now: true,
      reason,
      requestedBy: FREEZE_RESTART_REQUESTED_BY,
      repoRoot: workspace,
      fromSha: sha,
      toSha: sha,
      startedAt: at,
      updatedAt: at,
      preflight: null,
      drain: null,
      error: null,
      verify: null,
    });
    writeRollMarker(home, {
      schemaVersion: ROLL_RECORD_SCHEMA_VERSION,
      rollId: 'roll-freeze-boot',
      fromSha: sha,
      toSha: sha,
      markedAt: at,
      reason,
      requestedBy: FREEZE_RESTART_REQUESTED_BY,
    });

    const service = await startRealService({
      port: await pickFreePort(), token: 'pool-freeze-token', home, workspace, keepHome: true, requireWebDist: false, reviewEnabled: false,
    });
    try {
      await vi.waitFor(() => {
        const ledger = new DatabaseSync(join(home, 'ledger', 'ledger.db'), { readOnly: true });
        try {
          const notes = ledger.prepare('SELECT id, routing, severity, title, detail FROM notifications WHERE kind = ?').all(FREEZE_RESTART_NOTE_KIND) as
            { id: string; routing: string; severity: string; title: string; detail: string }[];
          expect(notes).toHaveLength(1);
          expect(notes[0]).toMatchObject({
            id: 'service.freeze-restart.roll-freeze-boot',
            routing: 'fyi',
            severity: 'info',
            title: 'Gru Command restarted itself after its background work froze',
          });
          expect(notes[0]?.detail).toContain(`Restarted at ${at}: ${reason}.`);
          const notice = ledger.prepare('SELECT resolved_at FROM notifications WHERE id = ?').get('frozen-notice') as { resolved_at: string | null };
          expect(notice.resolved_at).not.toBeNull();
        } finally {
          ledger.close();
        }
      }, { timeout: 20_000, interval: 250 });
      // The marker was consumed: a later boot posts nothing more.
      expect(readRollMarker(home)).toBeNull();
      // The macOS condition-variable fault is what freezes the pool; the
      // rotation that keeps it from striking runs where the fault exists.
      const serviceLog = readFileSync(join(home, 'logs', 'service.log'), 'utf-8');
      expect(serviceLog.includes('"msg":"thread pool rotation started"')).toBe(process.platform === 'darwin');
    } finally {
      await service.stop();
    }
  }, 60_000);
});

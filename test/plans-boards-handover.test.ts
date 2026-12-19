import { describe, expect, it } from 'vitest';
import { planHeistPartHashes } from '../src/plans/build-slice.js';
import { ALL, entriesByHeist, handoffFixture, REPO, type HandoffFixture } from './helpers/plans-handoff-fixture.js';

/** Decision boards after a hand-over (#745 review, 2026-12-19): a board's
 * choice reaches only the heists it releases, a heist-published board is
 * approved from the board itself, its released heists wait for the choice
 * in the pipeline, and an answered board takes no second decision. */

const option = (id: string): Record<string, unknown> => ({
  id, label: id === 'list' ? 'A list' : 'A grid', consequence: `Choosing ${id} means this.`, tradeoffs: 'You give this up.',
});

const BOARD_BODY = {
  key: 'board-layout',
  question: 'How should the pantry look?',
  context: 'The shared list is where you check what you have.',
  recommendation: 'A list reads quickest in the shop.',
  recommendedOption: 'list',
  options: [option('list'), option('grid')],
};

/** Margo's board card on the plan, releasing `releases`. */
function askBoard(h: HandoffFixture, planId: string, releases: readonly string[]): void {
  h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, kind: 'options', board: { releases } }]);
}

/** Admit a handed-over entry and start its job, as the pipeline would. */
function start(h: HandoffFixture, entry: { readonly id: string; readonly briefing: string }, title: string): void {
  h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(entry.id);
  h.ledger.addJob({ id: entry.id, repo: REPO, title, briefing: entry.briefing });
  h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entry.id);
  h.db.handle.prepare("UPDATE jobs SET status = 'working' WHERE id = ?").run(entry.id);
}

type HeistRow = { readonly key: string; readonly handover: string; readonly changes: readonly { readonly what: string }[] };

async function heists(h: HandoffFixture, planId: string): Promise<ReadonlyMap<string, HeistRow>> {
  const view = await h.buildView(planId) as unknown as { heists: HeistRow[] };
  return new Map(view.heists.map((heist) => [heist.key, heist]));
}

describe('a board decision reaches only the heists it releases (#745 review)', () => {
  it('keeps unrelated work as approved: no follow-up for a running heist, the choice only in released slices, and the Blueprint copy keeps it', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    askBoard(h, planId, ['shared-list']);
    // The heists the board does not release go while it waits, and one starts.
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    start(h, entriesByHeist(h).get('barcode-scanning')!, 'Barcode scanning');
    const view = await h.buildView(planId);
    const decided = await h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['shared-list'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'grid', note: null, cardRevision: 1 },
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    const after = await heists(h, planId);
    // The running heist the board never concerned is not offered a follow-up.
    expect(after.get('barcode-scanning')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(after.get('shared-list')).toMatchObject({ handover: 'handed-over' });
    // The choice is in the released heist's slice, not in the others'.
    const source = h.ledger.planBuildSource(planId, view.revision);
    expect([...planHeistPartHashes(source, 'shared-list')!.keys()]).toContain('decision-board-layout');
    for (const key of ['barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']) {
      expect([...planHeistPartHashes(source, key)!.keys()], key).not.toContain('decision-board-layout');
    }
    expect(entriesByHeist(h).get('shared-list')!.briefing).toContain('A grid');
    const copy = JSON.parse(entriesByHeist(h).get('plan.blueprint')!.briefing) as { plan: { blueprintFile: { markdown: string } } };
    expect(copy.plan.blueprintFile.markdown).toContain('**How should the pantry look?** A grid.');
  });

  it('marks only the released heists changed when the board is answered separately after every heist was approved', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    askBoard(h, planId, ['quick-add', 'live-updates']);
    expect((await h.approve(planId, ['shared-list', 'barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    start(h, entriesByHeist(h).get('shared-list')!, 'Shared list');
    const answered = await h.call('POST', `/api/plans/${planId}/questions/board-layout/answer`, {
      answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1,
    });
    expect(answered.status).toBe(200);
    const after = await heists(h, planId);
    expect(after.get('shared-list')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(after.get('barcode-scanning')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(ALL.filter((key) => after.get(key)!.handover === 'new')).toEqual(['quick-add', 'live-updates', 'offline-ticks']);
  });
});

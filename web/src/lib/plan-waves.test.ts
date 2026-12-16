import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument, type BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { HEIST_STATES } from '../../../src/plans/build-status-types.js';
import { PANTRY_AGREED, exampleDocument, largestBuildDocument } from '../../mock/plan-examples.js';
import {
  WAVE_TONES,
  WavesError,
  approveSentence,
  approveWait,
  blockedTicks,
  firstTicks,
  heistSteps,
  heldHeists,
  leftOutWords,
  linesBottom,
  roundedPath,
  tick,
  untick,
  waitLines,
  waveColumns,
  whyItWaits,
  type CardBox,
  type WaitLine,
} from './plan-waves.js';

const pantry = (): BlueprintDocument => exampleDocument(PANTRY_AGREED);
const build = (doc: BlueprintDocument): BuildPlan => doc.build!;
const keys = (set: ReadonlySet<string>): readonly string[] => [...set].sort();

/** Cards laid out as the page lays them: columns `width` wide with `gap`
 * between, each card's height from `height`, 12 apart. */
function boxesOf(doc: BlueprintDocument, height: (key: string, index: number) => number, width = 200, gap = 48): readonly CardBox[] {
  return waveColumns(doc).flatMap((column, index) => {
    let top = 30;
    return column.cards.map((card, nth) => {
      const h = height(card.key, nth);
      const out = { key: card.key, column: index, left: index * (width + gap), right: index * (width + gap) + width, top, bottom: top + h };
      top += h + 12;
      return out;
    });
  });
}

/** Whether a straight piece of a line goes through a card's inside. */
function crosses(a: { x: number; y: number }, b: { x: number; y: number }, box: CardBox): boolean {
  if (a.x === b.x) return a.x > box.left && a.x < box.right && Math.max(a.y, b.y) > box.top && Math.min(a.y, b.y) < box.bottom;
  if (a.y === b.y) return a.y > box.top && a.y < box.bottom && Math.max(a.x, b.x) > box.left && Math.min(a.x, b.x) < box.right;
  throw new Error('a line turns only at right angles');
}

function crossings(lines: readonly WaitLine[], boxes: readonly CardBox[]): readonly string[] {
  return lines.flatMap((line) => line.points.slice(1).flatMap((point, index) =>
    boxes.filter((box) => crosses(line.points[index]!, point, box)).map((box) => `${line.from}>${line.to} crosses ${box.key}`)));
}

describe('the waves as columns', () => {
  it('stands each heist in the column the order in words gives it, with what it builds in the requirements\' words and why it waits', () => {
    const columns = waveColumns(pantry());
    expect(columns.map((column) => [column.lead, column.together, column.cards.map((card) => card.title)])).toEqual([
      ['First', '2 at the same time', ['Shared list', 'Barcode scanning']],
      ['Then', '2 at the same time', ['Quick add', 'Live updates']],
      ['Last', null, ['Offline ticks']],
    ]);
    const quick = columns[1]!.cards[0]!;
    expect(quick.builds).toEqual([{ id: 'R3', text: 'Adding something takes one scan or a few typed letters.' }]);
    expect(quick.after.map((entry) => entry.title)).toEqual(['Shared list', 'Barcode scanning']);
    expect(quick.why).toBe('After Shared list and Barcode scanning are merged, because it puts what you scan on the shared list.');
    expect(columns[0]!.cards[0]!.why).toBeNull();
  });

  it('says why a heist waits as a sentence of its own, whatever its reason ends with', () => {
    expect(whyItWaits(['Accounts'], 'lists belong to an account')).toBe('After Accounts is merged, because lists belong to an account.');
    expect(whyItWaits(['A', 'B', 'C'], 'it needs all three!')).toBe('After A, B and C are merged, because it needs all three!');
    expect(whyItWaits(['A'], null)).toBe('After A is merged.');
    expect(whyItWaits([], null)).toBeNull();
  });

  it('refuses by name a document with no build plan', () => {
    expect(() => waveColumns({ requirements: [], build: null })).toThrow(WavesError);
  });
});

describe('ticks', () => {
  const plan = build(pantry());
  const all = new Set(plan.heists.map((heist) => heist.key));

  it('leaves out what waits for a heist left out, near or far', () => {
    expect(keys(untick(plan, all, 'shared-list'))).toEqual(['barcode-scanning']);
    expect(keys(untick(plan, all, 'live-updates'))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    expect(keys(untick(plan, all, 'offline-ticks'))).toEqual(['barcode-scanning', 'live-updates', 'quick-add', 'shared-list']);
  });

  it('brings along what a ticked heist waits for, unless it is handed over already', () => {
    expect(keys(tick(plan, new Set(), 'offline-ticks', new Set()))).toEqual(['live-updates', 'offline-ticks', 'shared-list']);
    expect(keys(tick(plan, new Set(), 'offline-ticks', new Set(['shared-list'])))).toEqual(['live-updates', 'offline-ticks']);
    expect(keys(tick(plan, new Set(['barcode-scanning']), 'quick-add', new Set()))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
  });

  it('says what waits for a later approval before the owner presses, each heist left out on its own with what goes with it', () => {
    expect(leftOutWords(plan, all, new Set())).toEqual([]);
    expect(leftOutWords(plan, untick(plan, all, 'shared-list'), new Set())).toEqual([
      'Shared list waits for a later approval, and so do Quick add, Live updates and Offline ticks: they wait for it.',
    ]);
    expect(leftOutWords(plan, untick(plan, all, 'offline-ticks'), new Set())).toEqual(['Offline ticks waits for a later approval.']);
    expect(leftOutWords(plan, untick(plan, untick(plan, all, 'live-updates'), 'barcode-scanning'), new Set())).toEqual([
      'Barcode scanning waits for a later approval, and so does Quick add: it waits for it.',
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
    // Heists handed over already are not left out.
    expect(leftOutWords(plan, new Set(['quick-add']), new Set(['shared-list', 'barcode-scanning']))).toEqual([
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
  });
});

describe('what can be ticked', () => {
  const plan = build(pantry());

  it('holds back a heist a question holds, and what waits on it near or far, each saying why on its card', () => {
    const held = heldHeists([{ reason: 'waiting', heists: ['shared-list'] }, { reason: 'newer', heists: ['barcode-scanning', 'shared-list'] }]);
    expect([...held]).toEqual([['shared-list', 'answer'], ['barcode-scanning', 'redraw']]);
    const blocked = blockedTicks(plan, held, new Set());
    expect([...blocked]).toEqual([
      ['shared-list', 'Waits on your answer.'],
      ['barcode-scanning', 'Waits for Margo to redraw it with your answer.'],
      ['quick-add', 'Waits for Shared list, which waits on your answer.'],
      ['live-updates', 'Waits for Shared list, which waits on your answer.'],
      ['offline-ticks', 'Waits for Shared list, which waits on your answer.'],
    ]);
    // Handed over already: neither it nor what waits on it is held back by it.
    expect([...blockedTicks(plan, new Map([['shared-list', 'answer']]), new Set(['shared-list']))]).toEqual([]);
    expect(keys(firstTicks(plan, blockedTicks(plan, new Map([['live-updates', 'answer']]), new Set()), new Set(['shared-list'])))).toEqual(['barcode-scanning', 'quick-add']);
  });

  it('says why Approve waits, in the order GC refuses, and nothing once it can be pressed', () => {
    const ready = { planName: 'Pantry Pal', turn: 'idle', agreed: true, repo: 'pantry-pal', sameVersion: true, ticked: 5, open: 5 } as const;
    expect(approveWait(ready)).toBeNull();
    expect(approveWait({ ...ready, turn: 'thinking', repo: null })).toBe('Margo is working on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, turn: 'queued' })).toBe('Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, repo: null, agreed: false })).toBe("Pantry Pal has no repository yet, so its build can't start.");
    expect(approveWait({ ...ready, sameVersion: false, agreed: false })).toBe('Reading the newest version…');
    expect(approveWait({ ...ready, agreed: false, ticked: 0 })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    expect(approveWait({ ...ready, ticked: 0 })).toBe('Tick at least one heist to approve it.');
  });

  it('finds the steps of How it works that build what a heist covers', () => {
    const doc = pantry();
    expect(heistSteps(doc, { covers: ['R1'] })).toEqual([{ id: 'save', title: 'It goes on the shared list' }]);
    expect(heistSteps(doc, { covers: ['R9'] })).toEqual([]);
    expect(heistSteps({ flow: null }, { covers: ['R1'] })).toEqual([]);
  });
});

describe('the sentence over Approve', () => {
  const plan = build(pantry());
  const all = new Set(plan.heists.map((heist) => heist.key));

  it('says how many start now, how many as they become free to start, and where', () => {
    expect(approveSentence(plan, all, new Set(), 'pantry-pal')).toBe('GC starts 2 heists now and the other 3 as they become free to start, in pantry-pal.');
    expect(approveSentence(plan, new Set(['shared-list']), new Set(), 'pantry-pal')).toBe('GC starts it now, in pantry-pal.');
    expect(approveSentence(plan, new Set(['shared-list', 'barcode-scanning']), new Set(), 'pantry-pal')).toBe('GC starts 2 heists now, in pantry-pal.');
    expect(approveSentence(plan, new Set(['shared-list', 'live-updates']), new Set(), 'pantry-pal')).toBe('GC starts 1 heist now and the other one as it becomes free to start, in pantry-pal.');
    expect(approveSentence(plan, new Set(['live-updates']), new Set(), 'pantry-pal')).toBe('GC starts it as it becomes free to start, in pantry-pal.');
    // What it waits for is merged: it starts now too.
    expect(approveSentence(plan, new Set(['live-updates']), new Set(['shared-list']), 'pantry-pal')).toBe('GC starts it now, in pantry-pal.');
    expect(approveSentence(plan, new Set(['live-updates', 'offline-ticks']), new Set(), 'pantry-pal')).toBe('GC starts 2 heists as they become free to start, in pantry-pal.');
    expect(() => approveSentence(plan, new Set(), new Set(), 'pantry-pal')).toThrow(WavesError);
  });
});

describe('the lines', () => {
  it('joins each heist to the heists that wait for it, from its right side to their left side, through the gap between', () => {
    const doc = pantry();
    const boxes = boxesOf(doc, () => 90);
    const lines = waitLines(build(doc), boxes);
    expect(lines.map((line) => `${line.from}>${line.to}`)).toEqual([
      'shared-list>quick-add', 'barcode-scanning>quick-add', 'shared-list>live-updates', 'live-updates>offline-ticks',
    ]);
    const box = new Map(boxes.map((entry) => [entry.key, entry]));
    for (const line of lines) {
      expect(line.points[0]!.x).toBe(box.get(line.from)!.right);
      expect(line.points.at(-1)!.x).toBe(box.get(line.to)!.left);
      // It turns only in the gap between the two columns.
      for (const point of line.points.slice(1, -1)) expect(point.x > box.get(line.from)!.right && point.x < box.get(line.to)!.left).toBe(true);
    }
    expect(crossings(lines, boxes)).toEqual([]);
    // Two lines turning in one gap each have a place of their own there.
    const turns = lines.filter((line) => line.points.length === 4).map((line) => line.points[1]!.x);
    expect(new Set(turns.slice(0, 3)).size).toBe(3);
  });

  it('leaves each card toward where the other end stands, so lines going the same way never cross and no two run along each other', () => {
    const doc = pantry();
    const lines = waitLines(build(doc), boxesOf(doc, () => 90));
    const pieces = lines.flatMap((line) => line.points.slice(1).map((point, index) => ({ line: `${line.from}>${line.to}`, a: line.points[index]!, b: point })));
    const along: string[] = [];
    const crossing: string[] = [];
    for (const [index, one] of pieces.entries()) {
      for (const other of pieces.slice(index + 1)) {
        if (one.line === other.line) continue;
        const flat = (piece: typeof one): boolean => piece.a.y === piece.b.y;
        if (flat(one) === flat(other)) {
          const [at1, at2, from1, to1, from2, to2] = flat(one)
            ? [one.a.y, other.a.y, one.a.x, one.b.x, other.a.x, other.b.x]
            : [one.a.x, other.a.x, one.a.y, one.b.y, other.a.y, other.b.y];
          if (at1 === at2 && Math.max(Math.min(from1, to1), Math.min(from2, to2)) < Math.min(Math.max(from1, to1), Math.max(from2, to2))) along.push(`${one.line} / ${other.line}`);
          continue;
        }
        const [h, v] = flat(one) ? [one, other] : [other, one];
        const x = v.a.x;
        const y = h.a.y;
        if (x > Math.min(h.a.x, h.b.x) && x < Math.max(h.a.x, h.b.x) && y > Math.min(v.a.y, v.b.y) && y < Math.max(v.a.y, v.b.y)) crossing.push(`${h.line} x ${v.line}`);
      }
    }
    expect(along).toEqual([]);
    // Barcode scanning's line up to Quick add has to cross Shared list's
    // down to Live updates; nothing else crosses.
    expect(crossing).toEqual(['barcode-scanning>quick-add x shared-list>live-updates']);
    // Shared list's line to Quick add, beside it, leaves above its line to
    // Live updates, below.
    const exit = (to: string): number => lines.find((line) => line.from === 'shared-list' && line.to === to)!.points[0]!.y;
    expect(exit('quick-add')).toBeLessThan(exit('live-updates'));
  });

  it('runs a line that passes a column under its lowest card, so it never crosses one, and two such lines never run along each other', () => {
    const plan: BuildPlan = { heists: [
      { key: 'a', title: 'A', goal: 'g', verify: 'v', covers: ['R1'], after: [], because: null },
      { key: 'b', title: 'B', goal: 'g', verify: 'v', covers: ['R1'], after: ['a'], because: 'x' },
      { key: 'c', title: 'C', goal: 'g', verify: 'v', covers: ['R1'], after: ['b', 'a'], because: 'x' },
      { key: 'd', title: 'D', goal: 'g', verify: 'v', covers: ['R1'], after: ['c', 'a', 'b'], because: 'x' },
    ] };
    const doc = { requirements: [{ id: 'R1', text: 'One.' }], build: plan } as unknown as BlueprintDocument;
    const boxes = boxesOf(doc, (key) => (key === 'b' ? 240 : 80));
    const lines = waitLines(plan, boxes);
    expect(crossings(lines, boxes)).toEqual([]);
    const under = lines.filter((line) => line.points.length === 6);
    expect(under.map((line) => `${line.from}>${line.to}`)).toEqual(['a>c', 'a>d', 'b>d']);
    // Each under the lowest card of the columns it passes (B's is 240 tall,
    // C's 80), and two passing the same column at depths of their own.
    const depths = under.map((line) => line.points[2]!.y);
    expect(depths).toEqual([30 + 240 + 14, 30 + 240 + 14 + 7, 30 + 80 + 14]);
    expect(linesBottom(lines)).toBe(Math.max(...depths));
  });

  it('never crosses a card with the largest build plan, whatever height each card is drawn', () => {
    const doc = parseBlueprintDocument(largestBuildDocument(), { previous: null, cards: [] });
    for (const seed of [1, 7, 31]) {
      const boxes = boxesOf(doc, (key, nth) => 70 + ((key.length * seed + nth * 13) % 90));
      const lines = waitLines(build(doc), boxes);
      expect(lines).toHaveLength(build(doc).heists.reduce((total, heist) => total + heist.after.length, 0));
      expect(crossings(lines, boxes)).toEqual([]);
    }
  });

  it('refuses by name a card standing before what it waits for, or one not drawn', () => {
    const doc = pantry();
    const boxes = boxesOf(doc, () => 90);
    expect(() => waitLines(build(doc), boxes.filter((entry) => entry.key !== 'quick-add'))).toThrow(/no card was drawn for quick-add/u);
    expect(() => waitLines(build(doc), boxes.map((entry) => (entry.key === 'offline-ticks' ? { ...entry, column: 0 } : entry)))).toThrow(/earlier column/u);
  });

  it('rounds each turn of a line, no more than half its shorter side', () => {
    expect(roundedPath([{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 40 }, { x: 40, y: 40 }])).toBe('M0 0 L12 0 Q20 0 20 8 L20 32 Q20 40 28 40 L40 40');
    expect(roundedPath([{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 6, y: 40 }])).toBe('M0 0 L3 0 Q6 0 6 3 L6 40');
    expect(() => roundedPath([{ x: 0, y: 0 }])).toThrow(WavesError);
  });
});

describe('status colours', () => {
  it('puts a pull request waiting for the owner\'s merge in coral, with a failed or held heist; work under way in yellow; merged in green', () => {
    expect(Object.keys(WAVE_TONES).sort()).toEqual([...HEIST_STATES].sort());
    expect([WAVE_TONES['ready-to-merge'], WAVE_TONES.failed, WAVE_TONES.held, WAVE_TONES.working, WAVE_TONES['with-perkins'], WAVE_TONES.merged, WAVE_TONES.merging, WAVE_TONES.planned])
      .toEqual(['you', 'stopped', 'stopped', 'work', 'perkins', 'done', 'done', 'quiet']);
  });
});

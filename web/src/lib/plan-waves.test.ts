import { describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument, type BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { HEIST_STATES, type HeistState } from '../../../src/plans/build-status-types.js';
import { PANTRY_AGREED, exampleDocument, largestBuildDocument } from '../../mock/plan-examples.js';
import {
  WAVE_TONES,
  WavesError,
  approveSentence,
  approvedStill,
  pressOf,
  approveWait,
  approvedBeforeWords,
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
  type ApproveWhat,
  type CardBox,
  type Handover,
  type Handovers,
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
  const none: Handovers = new Map();
  const nothing = new Map<string, string>();

  it('leaves out what waits for a heist left out, near or far', () => {
    expect(keys(untick(plan, all, 'shared-list', none))).toEqual(['barcode-scanning']);
    expect(keys(untick(plan, all, 'live-updates', none))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    expect(keys(untick(plan, all, 'offline-ticks', none))).toEqual(['barcode-scanning', 'live-updates', 'quick-add', 'shared-list']);
  });

  it('leaves out what waits on a heist left out even when it was approved before: it would wait on what the plan no longer says', () => {
    const live = (handover: Handover): Handovers => new Map([['shared-list', 'handed-over'], ['live-updates', handover]]);
    const ticked = new Set(['live-updates', 'offline-ticks']);
    for (const handover of ['changed', 'started', 'failed'] as const) expect(keys(untick(plan, ticked, 'live-updates', live(handover))), handover).toEqual([]);
    // Handed over as it reads now: what waits on it waits on that.
    expect(keys(untick(plan, new Set(['offline-ticks', 'live-updates']), 'offline-ticks', new Map([['shared-list', 'handed-over']])))).toEqual(['live-updates']);
  });

  it('brings along what a ticked heist waits for, unless it is handed over as it reads now, and never what can\'t be ticked', () => {
    expect(keys(tick(plan, new Set(), 'offline-ticks', none, nothing))).toEqual(['live-updates', 'offline-ticks', 'shared-list']);
    expect(keys(tick(plan, new Set(), 'offline-ticks', new Map([['shared-list', 'handed-over']]), nothing))).toEqual(['live-updates', 'offline-ticks']);
    expect(keys(tick(plan, new Set(['barcode-scanning']), 'quick-add', none, nothing))).toEqual(['barcode-scanning', 'quick-add', 'shared-list']);
    // Changed, being built as it read before, or stopped: it comes along too.
    for (const handover of ['changed', 'started', 'failed'] as const) {
      expect(keys(tick(plan, new Set(), 'offline-ticks', new Map([['shared-list', 'handed-over'], ['live-updates', handover]]), nothing)), handover).toEqual(['live-updates', 'offline-ticks']);
    }
    // A heist handed over as it reads now can't be ticked.
    expect(keys(tick(plan, new Set(), 'shared-list', new Map([['shared-list', 'handed-over']]), nothing))).toEqual([]);
    // What it waits for is held back: it stays unticked.
    expect(keys(tick(plan, new Set(), 'offline-ticks', none, new Map([['shared-list', 'Waits on your answer.']])))).toEqual([]);
  });

  it('says what waits for a later approval before the owner presses, each heist left out on its own with what goes with it', () => {
    expect(leftOutWords(plan, all, new Set())).toEqual([]);
    expect(leftOutWords(plan, untick(plan, all, 'shared-list', none), new Set())).toEqual([
      'Shared list waits for a later approval, and so do Quick add, Live updates and Offline ticks: they wait for it.',
    ]);
    expect(leftOutWords(plan, untick(plan, all, 'offline-ticks', none), new Set())).toEqual(['Offline ticks waits for a later approval.']);
    expect(leftOutWords(plan, untick(plan, untick(plan, all, 'live-updates', none), 'barcode-scanning', none), new Set())).toEqual([
      'Barcode scanning waits for a later approval, and so does Quick add: it waits for it.',
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
    // Heists said elsewhere are not left out.
    expect(leftOutWords(plan, new Set(['quick-add']), new Set(['shared-list', 'barcode-scanning']))).toEqual([
      'Live updates waits for a later approval, and so does Offline ticks: it waits for it.',
    ]);
  });

  it('says what an approval means for heists approved before: a changed one left unticked, and what moves onto one handed over again', () => {
    const handovers: Handovers = new Map([['shared-list', 'handed-over'], ['barcode-scanning', 'failed'], ['quick-add', 'changed'], ['live-updates', 'changed'], ['offline-ticks', 'handed-over']]);
    const moves = new Map([['barcode-scanning', ['quick-add']], ['live-updates', ['offline-ticks']]]);
    expect(approvedBeforeWords(plan, new Set(['barcode-scanning', 'live-updates']), handovers, moves, nothing)).toEqual([
      'GC hands Quick add over again too: it waits on Barcode scanning.',
      'GC hands Offline ticks over again too: it waits on Live updates.',
    ]);
    expect(approvedBeforeWords(plan, new Set(['barcode-scanning', 'quick-add']), handovers, moves, nothing)).toEqual([
      'Live updates changed since you approved it: left unticked, it is built as you approved it.',
    ]);
    // Held back, it says why on its card instead.
    expect(approvedBeforeWords(plan, new Set(), handovers, moves, new Map([['live-updates', 'Waits on your answer.'], ['quick-add', 'Waits on your answer.']]))).toEqual([]);
  });
});

describe('what can be ticked', () => {
  const plan = build(pantry());
  const none: Handovers = new Map();

  it('holds back a heist a question holds, and what waits on it near or far, each saying why on its card', () => {
    const held = heldHeists([{ reason: 'waiting', heists: ['shared-list'] }, { reason: 'newer', heists: ['barcode-scanning', 'shared-list'] }]);
    expect([...held]).toEqual([['shared-list', 'answer'], ['barcode-scanning', 'redraw']]);
    const blocked = blockedTicks(plan, held, none);
    expect([...blocked]).toEqual([
      ['shared-list', 'Waits on your answer.'],
      ['barcode-scanning', 'Waits for Margo to redraw it with your answer.'],
      ['quick-add', 'Waits for Shared list, which waits on your answer.'],
      ['live-updates', 'Waits for Shared list, which waits on your answer.'],
      ['offline-ticks', 'Waits for Shared list, which waits on your answer.'],
    ]);
    // Handed over as it reads now: neither it nor what waits on it is held back by it.
    expect([...blockedTicks(plan, new Map([['shared-list', 'answer']]), new Map([['shared-list', 'handed-over']]))]).toEqual([]);
    // Changed: what waits on it would wait on its new version, so it is held back too.
    expect([...blockedTicks(plan, new Map([['shared-list', 'answer']]), new Map([['shared-list', 'changed']]))].map(([key]) => key)).toEqual(['shared-list', 'quick-add', 'live-updates', 'offline-ticks']);
    expect(keys(firstTicks(plan, blockedTicks(plan, new Map([['live-updates', 'answer']]), new Map([['shared-list', 'handed-over']])), new Map([['shared-list', 'handed-over']])))).toEqual(['barcode-scanning', 'quick-add']);
  });

  it('holds back what GC says is too large: one heist, or every heist when the answers are too long', () => {
    const held = heldHeists([{ reason: 'waiting', heists: ['quick-add'] }], [
      { kind: 'heist', heists: ['quick-add', 'live-updates'] },
      { kind: 'blueprint', heists: [] },
      { kind: 'approval', heists: [] },
    ]);
    expect([...held]).toEqual([['quick-add', 'answer'], ['live-updates', 'too-large']]);
    expect([...blockedTicks(plan, held, none)].slice(2)).toEqual([['offline-ticks', 'Waits for Live updates, which is too much for one minion.']]);
    expect([...blockedTicks(plan, held, none)][1]).toEqual(['live-updates', 'Too much for one minion: ask Margo to split it.']);
    const answers = heldHeists([], [{ kind: 'answers', heists: plan.heists.map((heist) => heist.key) }]);
    expect(new Set(blockedTicks(plan, answers, none).values())).toEqual(new Set(['Waits until the answers are folded into the Blueprint.']));
    const whole = heldHeists([], [{ kind: 'plan', heists: plan.heists.map((heist) => heist.key) }]);
    expect(new Set(blockedTicks(plan, whole, none).values())).toEqual(new Set(['Waits until the Blueprint is shorter.']));
  });

  it('starts with every heist never approved or changed since ticked; one that stopped or is being built waits for the owner to tick it', () => {
    const handovers: Handovers = new Map([['shared-list', 'handed-over'], ['barcode-scanning', 'failed'], ['live-updates', 'changed'], ['offline-ticks', 'started']]);
    // Quick add waits on Barcode scanning, which stopped and is not ticked: it can't go alone.
    expect(keys(firstTicks(plan, new Map(), handovers))).toEqual(['live-updates']);
    expect(keys(firstTicks(plan, new Map(), new Map([['shared-list', 'handed-over'], ['barcode-scanning', 'handed-over'], ['live-updates', 'changed']])))).toEqual(['live-updates', 'offline-ticks', 'quick-add']);
  });

  it('says why Approve waits, in the order GC refuses, and nothing once it can be pressed', () => {
    const ready = { planName: 'Pantry Pal', turn: 'idle', agreed: true, repo: 'pantry-pal', sameVersion: true, ticked: 5, tickable: 5, alsoDoes: true } as const;
    expect(approveWait(ready)).toBeNull();
    expect(approveWait({ ...ready, turn: 'thinking', repo: null })).toBe('Margo is working on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, turn: 'queued' })).toBe('Margo is about to work on the plan. Approve once she has finished, so what you approve is what you read.');
    expect(approveWait({ ...ready, repo: null, agreed: false })).toBe("Pantry Pal has no repository yet, so its build can't start.");
    expect(approveWait({ ...ready, sameVersion: false, agreed: false })).toBe('Reading the newest version…');
    expect(approveWait({ ...ready, agreed: false, ticked: 0 })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
    // Nothing ticked: Approve still puts the copy in, or cancels what was dropped.
    expect(approveWait({ ...ready, ticked: 0 })).toBeNull();
    expect(approveWait({ ...ready, ticked: 0, alsoDoes: false })).toBe('Tick at least one heist to approve it.');
    expect(approveWait({ ...ready, ticked: 0, tickable: 0, alsoDoes: false })).toBe('Nothing can be approved yet: what holds it back is said above.');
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
  const what = (ticked: ReadonlySet<string>, extra: Partial<ApproveWhat> = {}): string =>
    approveSentence({ build: plan, ticked, handovers: new Map(), merged: new Set(), repo: 'pantry-pal', copy: false, cancels: [], ...extra });

  it('says how many start now, how many as they become free to start, and where, naming a heist that is alone', () => {
    expect(what(all)).toBe('GC starts 2 heists now and the other 3 as they become free to start, in pantry-pal.');
    expect(what(new Set(['shared-list']))).toBe('GC starts Shared list now, in pantry-pal.');
    expect(what(new Set(['shared-list', 'barcode-scanning']))).toBe('GC starts 2 heists now, in pantry-pal.');
    expect(what(new Set(['shared-list', 'live-updates']))).toBe('GC starts Shared list now and Live updates as it becomes free to start, in pantry-pal.');
    expect(what(new Set(['shared-list', 'barcode-scanning', 'quick-add']))).toBe('GC starts 2 heists now and Quick add as it becomes free to start, in pantry-pal.');
    expect(what(new Set(['shared-list', 'live-updates', 'offline-ticks']))).toBe('GC starts Shared list now and the other 2 as they become free to start, in pantry-pal.');
    expect(what(new Set(['live-updates']))).toBe('GC starts Live updates as it becomes free to start, in pantry-pal.');
    // What it waits for is merged: it starts now too.
    expect(what(new Set(['live-updates']), { merged: new Set(['shared-list']) })).toBe('GC starts Live updates now, in pantry-pal.');
    expect(what(new Set(['live-updates', 'offline-ticks']))).toBe('GC starts 2 heists as they become free to start, in pantry-pal.');
    expect(what(new Set())).toBe('');
  });

  it('says too what it builds again after the version being built, the copy it puts in the repository, and what it cancels', () => {
    const handovers: Handovers = new Map([['shared-list', 'started'], ['barcode-scanning', 'started']]);
    expect(what(new Set(['shared-list', 'live-updates']), { handovers: new Map([['shared-list', 'started']]) }))
      .toBe('GC starts Live updates as it becomes free to start, in pantry-pal. GC also builds Shared list again as it reads now, once the version being built finishes.');
    expect(what(new Set(['shared-list', 'barcode-scanning']), { handovers }))
      .toBe('GC builds Shared list and Barcode scanning again as they read now, once the versions being built finish.');
    expect(what(new Set(), { copy: true, cancels: ['Sync'] }))
      .toBe('GC puts this version of the Blueprint in pantry-pal. GC also cancels Sync, which this version no longer has.');
    expect(what(new Set(['shared-list']), { copy: true })).toBe('GC starts Shared list now, in pantry-pal. GC also puts this version of the Blueprint in pantry-pal.');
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
  it('gives a pull request waiting for the owner\'s merge its own tone (green, a chip to it), a failed or held heist coral, work under way yellow, merged green', () => {
    expect(Object.keys(WAVE_TONES).sort()).toEqual([...HEIST_STATES].sort());
    expect([WAVE_TONES['ready-to-merge'], WAVE_TONES.failed, WAVE_TONES.held, WAVE_TONES.working, WAVE_TONES['with-perkins'], WAVE_TONES.merged, WAVE_TONES.merging, WAVE_TONES.planned])
      .toEqual(['you', 'stopped', 'stopped', 'work', 'perkins', 'done', 'done', 'quiet']);
  });
});

describe('how long "Approved" stays', () => {
  const before = new Map<string, HeistState>([['a', 'planned'], ['b', 'planned'], ['c', 'failed'], ['d', 'working']]);
  const press = pressOf(['a', 'b'], before);
  const now = (entries: readonly (readonly [string, HeistState])[]): ReadonlyMap<string, HeistState> => new Map([...before, ...entries]);

  it('holds while what it handed over waits or is queued, or still reads as at the press', () => {
    expect(approvedStill(press, now([]))).not.toBeNull();
    const settled = approvedStill(press, now([['a', 'queued'], ['b', 'waiting']]));
    expect([...settled!.settled].sort()).toEqual(['a', 'b']);
    // Another heist moving on, or one that had stopped before, changes nothing it said.
    expect(approvedStill(settled!, now([['a', 'queued'], ['b', 'waiting'], ['d', 'merged']]))).not.toBeNull();
  });

  it('goes once a heist it handed over moves on, once one settled goes back to how it read, or once another heist stops', () => {
    expect(approvedStill(press, now([['a', 'working']]))).toBeNull();
    const settled = approvedStill(press, now([['a', 'queued']]))!;
    expect(approvedStill(settled, now([['a', 'planned']]))).toBeNull();
    expect(approvedStill(press, now([['d', 'failed']]))).toBeNull();
    expect(approvedStill(press, now([['d', 'held']]))).toBeNull();
    // A heist handed over again after it stopped: failed until the status hears of it, then queued, then failed again.
    const retry = pressOf(['c'], before);
    const queued = approvedStill(retry, now([]))!;
    expect(queued).not.toBeNull();
    expect(approvedStill(approvedStill(queued, now([['c', 'queued']]))!, now([['c', 'failed']]))).toBeNull();
  });
});

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { notePartText } from '../../../src/plans/notes.js';
import { exampleDocument, PANTRY_AGREED, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { shownWalk } from '../lib/plan-notes.js';
import { holdNoteForm, type NoteForm } from './plan-notes.js';
import { PlanClientError, type PlanBlueprintJson, type PlanMarkJson, type PlanNoteJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import {
  BLUEPRINT_READING_EVENT,
  BLUEPRINT_SHOWN_EVENT,
  CREW_SUMMARY,
  blueprintPaneTitle,
  blueprintSections,
  markQuotes,
  type BlueprintActions,
  type BlueprintPartHandle,
  type BlueprintReading,
  type BlueprintSlots,
  type BlueprintView,
} from './plan-blueprint.js';

/**
 * The Blueprint page (#693 phase 2, step 2): the sections part. Its order
 * and ids, what Margo assumed in yellow with Keep, Change and Ask Margo,
 * the stars, the revision picker and Compare. Keeping and starring start
 * no turn; Change and Ask Margo send a message `about` the assumption.
 */

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const pantry: BlueprintDocument = exampleDocument(PLAN_EXAMPLES[0]!);
const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 2, createdAt: 't', updatedAt: 't' };

function revision(n: number, document: BlueprintDocument = pantry): PlanBlueprintJson {
  return { planId: plan.id, revision: n, createdAt: `2026-12-16T10:0${n}:00.000Z`, format: 2, document };
}

const answered: PlanViewQuestionJson = {
  planId: plan.id, key: 'data-storage', seq: 1, status: 'answered', cardRevision: 1,
  card: {
    kind: 'options', question: 'Where does the list live?', context: 'c', tag: null,
    options: [{ id: 'shared', label: 'A shared account', consequence: 'x' }, { id: 'local', label: 'On each phone', consequence: 'y' }],
    recommendedOption: 'shared', recommendation: null, keep: null,
  },
  answer: { kind: 'option', optionId: 'shared' }, note: 'We both shop.', answeredBy: 'owner', askedAt: 't', answeredAt: 't', parkedAt: null, changedSinceBlueprint: false,
};

interface Rig {
  readonly mount: HTMLElement;
  readonly part: BlueprintPartHandle;
  readonly actions: { [K in keyof BlueprintActions]: ReturnType<typeof vi.fn> };
  readonly shown: (number | null)[];
  /** What it told the host it shows, in order. */
  readonly reading: string[];
  view(input?: Partial<Omit<BlueprintView, 'actions'>>): BlueprintView;
  $<T extends Element = HTMLElement>(selector: string): T;
  $$(selector: string): HTMLElement[];
}

/** The part in a mount, with actions that record what they were asked and
 * revisions 1.. read as `older` says. */
function rig(older: Readonly<Record<number, PlanBlueprintJson>> = {}, slots?: BlueprintSlots): Rig {
  const host = document.createElement('div');
  const mount = document.createElement('div');
  host.append(mount);
  document.body.append(host);
  const shown: (number | null)[] = [];
  host.addEventListener(BLUEPRINT_SHOWN_EVENT, (event) => shown.push((event as CustomEvent<number | null>).detail));
  const reading: string[] = [];
  host.addEventListener(BLUEPRINT_READING_EVENT, (event) => {
    const told = (event as CustomEvent<BlueprintReading>).detail;
    reading.push(told.kind === 'earlier' ? `earlier ${told.revision} ${told.blueprint === null ? 'opening' : `r${told.blueprint.revision}`}` : told.kind);
  });
  const actions = {
    keep: vi.fn(async () => undefined),
    star: vi.fn(async () => undefined),
    say: vi.fn(async () => undefined),
    addNote: vi.fn(async () => undefined),
    changeNote: vi.fn(async () => undefined),
    withdrawNote: vi.fn(async () => undefined),
    sendNotes: vi.fn(async () => undefined),
    reopenNote: vi.fn(async () => undefined),
    revisions: vi.fn(async () => []),
    revision: vi.fn(async (n: number) => {
      const found = older[n];
      if (found === undefined) throw new PlanClientError('blueprint_not_found', `this plan has no Blueprint revision ${n}`, 404);
      return found;
    }),
    openDeckAt: vi.fn(),
  };
  const part = blueprintSections(mount, slots);
  return {
    mount,
    part,
    actions,
    shown,
    reading,
    view: (input = {}) => ({ plan, blueprint: revision(2), questions: [], marks: [], notes: [], ...input, actions: actions as unknown as BlueprintActions }),
    $: <T extends Element = HTMLElement>(selector: string) => {
      const found = mount.querySelector<T>(selector);
      if (found === null) throw new Error(`nothing matches ${selector}`);
      return found;
    },
    $$: (selector: string) => [...mount.querySelectorAll<HTMLElement>(selector)],
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise the test settles. */
function gate<T = undefined>(): { readonly promise: Promise<T>; readonly open: (value: T) => void; readonly fail: (error: unknown) => void } {
  let open!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    open = resolve;
    fail = reject;
  });
  return { promise, open, fail };
}

function pickVersion(r: Rig, selector: '#plan-bp-revision' | '#plan-bp-against', value: string): void {
  r.$<HTMLSelectElement>(selector).value = value;
  r.$(selector).dispatchEvent(new Event('change', { bubbles: true }));
}
const kept = (key: string, text: string): PlanMarkJson => ({ kind: 'kept', key, text, markedAt: 't' });
const starred = (key: string): PlanMarkJson => ({ kind: 'starred', key, text: 'x', markedAt: 't' });
const says = (key: string): string => pantry.assumptions.find((assumption) => assumption.key === key)!.says;

describe('the Blueprint page: the sections', () => {
  it('draws the blocks in their fixed order, each requirement with its id, a dropped one struck in its place, and the decisions', () => {
    const r = rig();
    const dropped: BlueprintDocument = { ...pantry, requirements: pantry.requirements.map((requirement) => (requirement.id === 'R3' ? { ...requirement, dropped: true } : requirement)) };
    r.part.update(r.view({ blueprint: revision(2, dropped), questions: [answered] }));
    expect(r.$$('.plan-bp__block').map((block) => block.dataset['block'])).toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'decisions', 'assumed', 'parked']);
    expect(r.$$('.plan-bp__block > .plan-bp__title').map((title) => title.textContent)).toEqual([
      'What this is', 'Who it is for', 'What done looks like', 'In and out', 'Requirements', 'How it is built', 'Decisions', 'What Margo assumed', 'Ideas for later',
    ]);
    // Markdown inside a section, drawn.
    expect(r.$('[data-block="scope"] strong').textContent).toBe('In:');
    expect(r.$$('.plan-bp__req').map((item) => [item.dataset['id'], item.querySelector('.plan-bp__rid')!.textContent, item.classList.contains('plan-bp__req--dropped')]))
      .toEqual([['R1', 'R1', false], ['R2', 'R2', false], ['R3', 'R3', true], ['R4', 'R4', false]]);
    expect(r.$('.plan-bp__req[data-id="R3"]').textContent).toBe(`R3 ${pantry.requirements[2]!.text} Dropped`);
    expect(r.$('.plan-bp__dec').textContent).toBe('✓Where does the list live?A shared accountWe both shop.');
  });

  it('marks what Margo assumed in yellow where its words are, across Markdown marks too, and counts it: N made by Margo, M kept by you', () => {
    const r = rig();
    const bold: BlueprintDocument = {
      ...pantry,
      sections: { ...pantry.sections, done: 'Both of you **agree** within a minute.' },
      assumptions: [...pantry.assumptions, { key: 'agree', says: 'You two agree fast.', on: 'done', quote: 'agree within a minute' }],
    };
    r.part.update(r.view({ blueprint: revision(2, bold), marks: [kept('sync-speed', says('sync-speed'))] }));
    expect(r.$$('[data-block="who"] mark[data-assume]').map((mark) => [mark.dataset['assume'], mark.textContent, mark.getAttribute('role')]))
      .toEqual([['household', 'two people', 'button']]);
    // Across `**agree**`: two pieces, only the first takes the focus.
    expect(r.$$('[data-block="done"] mark[data-assume="agree"]').map((mark) => [mark.textContent, mark.tabIndex])).toEqual([['agree', 0], [' within a minute', -1]]);
    expect(r.$('[data-block="done"] .plan-bp__md').textContent).toBe('Both of you agree within a minute.');
    // A kept one says so, in the text and in Assumed.
    expect(r.$('.plan-bp__req[data-id="R2"] mark[data-assume="sync-speed"]').classList.contains('plan-bp__assume--kept')).toBe(true);
    expect(r.$('#plan-bp-count').textContent).toBe('6 made by Margo · 1 kept by you');
    expect(r.$$('.plan-bp__arow').map((row) => [row.dataset['key'], row.textContent])).toEqual([
      ['household', `${says('household')}Keep or change`],
      ['sync-speed', `${says('sync-speed')}✓ Kept by you`],
      ['quiet-buzz', `${says('quiet-buzz')}Keep or change`],
      ['retry-often', `${says('retry-often')}Keep or change`],
      ['newest-wins', `${says('newest-wins')}Keep or change`],
      ['agree', 'You two agree fast.Keep or change'],
    ]);
    // A keep on words she has changed since counts for nothing.
    r.part.update(r.view({ blueprint: revision(2, bold), marks: [kept('sync-speed', 'Older words.')] }));
    expect(r.$('#plan-bp-count').textContent).toBe('6 made by Margo · 0 kept by you');
  });

  it('marks a quote by the text the renderer shows: lines and blocks apart, a code block\'s language label left out', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>one two<br>three</p><pre class="md-code"><span class="md-code__lang">ts</span><code>four five</code></pre>';
    const found: string[] = [];
    // "two three" crosses a line; "twothree" is there only if the line break
    // is lost; "tsfour" would join the label to the code.
    expect(markQuotes(root, [
      { key: 'a', quote: 'two three' }, { key: 'e', quote: 'twothree' }, { key: 'f', quote: 'threefour' },
      { key: 'b', quote: 'tsfour' }, { key: 'c', quote: 'four' }, { key: 'd', quote: 'two' },
    ], (mark, key) => found.push(`${key}:${mark.textContent}`))).toBe(2);
    expect(found.sort()).toEqual(['c:four', 'd:two']);
    expect(root.textContent).toBe('one twothreetsfour five');
  });
});

describe('the Blueprint page: an assumption\'s panel', () => {
  it('opens from its words with the line it hangs on, keeps it with no message to Margo, and shows it kept once the plan is read again', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$('[data-block="who"] mark[data-assume="household"]').click();
    const panel = r.$('#plan-bp-panel');
    // It opens under the words it was opened from, with the focus in it.
    expect(panel.parentElement!.dataset['block']).toBe('who');
    expect(r.$('[data-block="who"] mark[data-assume="household"]').classList.contains('plan-bp__assume--open')).toBe(true);
    expect(r.$('.plan-bp__says').textContent).toBe(says('household'));
    expect(document.activeElement).toBe(r.$('.plan-bp__says'));
    expect(r.$('.plan-bp__where').textContent).toBe('Where it shows, in “Who it is for”: The two people who share a kitchen, each on their own phone.');
    expect(r.$('.plan-bp__where .plan-bp__quote').textContent).toBe('two people');
    r.$('.plan-bp__keepbtn').focus();
    r.$('.plan-bp__keepbtn').click();
    expect(r.actions.keep).toHaveBeenCalledWith('household', 2);
    expect(r.$('.plan-bp__keepbtn').textContent).toBe('Keeping…');
    // The page reads the plan again before the write resolves.
    r.part.update(r.view({ marks: [kept('household', says('household'))] }));
    await settle();
    expect(r.actions.say).not.toHaveBeenCalled();
    expect(r.actions.star).not.toHaveBeenCalled();
    expect(r.$('#plan-bp-panel .plan-bp__kept').textContent).toBe('✓ Kept by you');
    expect(r.mount.querySelector('.plan-bp__keepbtn')).toBeNull();
    // Keep went with the keep: the focus stays in the panel, on what it says.
    expect(document.activeElement).toBe(r.$('.plan-bp__says'));
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Kept. Margo wasn\'t messaged.');
    expect(r.$('#plan-bp-count').textContent).toBe('5 made by Margo · 1 kept by you');
    expect(r.$('mark[data-assume="household"]').classList.contains('plan-bp__assume--kept')).toBe(true);
  });

  it('says so when she reworded it since, and closes with Escape back on the words it was opened from', async () => {
    const r = rig();
    r.part.update(r.view());
    r.actions.keep.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'the planner changed it since', 409));
    r.$('.plan-bp__abtn[data-key="newest-wins"]').click();
    expect(r.$('#plan-bp-panel').parentElement!.dataset['key']).toBe('newest-wins');
    expect(r.$('.plan-bp__where').textContent).toBe('It is not in the text: Margo noted it only in this list.');
    r.$('.plan-bp__keepbtn').click();
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Margo reworded it since: read it again.');
    r.$('.plan-bp__says').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    expect(document.activeElement).toBe(r.$('.plan-bp__abtn[data-key="newest-wins"]'));
    expect(r.$('.plan-bp__abtn[data-key="newest-wins"]').getAttribute('aria-expanded')).toBe('false');
  });

  it('sends Change and Ask Margo as a message about the assumption and the revision shown, and nothing without words', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__req[data-id="R2"] mark[data-assume="sync-speed"]').click();
    expect(r.$('#plan-bp-panel').parentElement!.dataset['id']).toBe('R2');
    r.$('.plan-bp__change').click();
    await settle();
    expect(r.actions.say).not.toHaveBeenCalled();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Say what it should be first.');
    const input = r.$<HTMLTextAreaElement>('.plan-bp__input');
    input.value = '  A few seconds: we are often in the shop together.  ';
    r.$('.plan-bp__change').click();
    await settle();
    expect(r.actions.say).toHaveBeenCalledWith('A few seconds: we are often in the shop together.', { kind: 'assumption', key: 'sync-speed', intent: 'change', revision: 2 });
    expect(input.value).toBe('');
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    input.value = 'Why a minute?';
    r.$('.plan-bp__ask').click();
    await settle();
    expect(r.actions.say).toHaveBeenLastCalledWith('Why a minute?', { kind: 'assumption', key: 'sync-speed', intent: 'ask', revision: 2 });
    expect(r.actions.keep).not.toHaveBeenCalled();
    // A refusal keeps the words.
    r.actions.say.mockRejectedValueOnce(new PlanClientError('plan_archived', 'the plan is archived', 409));
    input.value = 'Once more';
    r.$('.plan-bp__ask').click();
    await settle();
    expect(input.value).toBe('Once more');
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Not sent: the plan is archived');
  });

  it('keeps what the owner typed and the focus through a read of the plan, a new revision included, and their words through closing it', () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    const input = r.$<HTMLTextAreaElement>('.plan-bp__input');
    input.focus();
    input.value = 'Three of us';
    input.dispatchEvent(new Event('input'));
    r.part.update(r.view({ marks: [starred('recipes')] }));
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, sections: { ...pantry.sections, what: 'New words.' } }) }));
    expect(r.$('.plan-bp__input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Three of us');
    expect(r.$('[data-block="what"]').textContent).toContain('New words.');
    r.$('.plan-bp__close').click();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('Three of us');
    // A revision that leaves the assumption out closes its panel.
    r.part.update(r.view({ blueprint: revision(4, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
  });

  it('on an archived plan shows what she assumed and where, with no Keep, no message and no star', () => {
    const r = rig();
    r.part.update(r.view({ plan: { ...plan, status: 'archived' } }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.mount.querySelector('.plan-bp__keepbtn')).toBeNull();
    expect(r.$('.plan-bp__talk').hidden).toBe(true);
    expect(r.$('#plan-bp-panel').textContent).toContain('This plan is archived: nothing in it changes now.');
    expect(r.$$('.plan-bp__ahint')).toEqual([]);
    expect(r.$$('.plan-bp__idea').every((chip) => (chip as HTMLButtonElement).disabled)).toBe(true);
  });
});

describe('the Blueprint page: parked ideas', () => {
  it('stars an idea and takes the star off with no message to Margo, and keeps the focus on its chip', async () => {
    const r = rig();
    r.part.update(r.view());
    const chip = r.$('.plan-bp__idea[data-key="recipes"]');
    expect([chip.getAttribute('aria-pressed'), chip.textContent]).toEqual(['false', '☆Suggest a recipe from what is in the pantry.']);
    chip.focus();
    chip.click();
    expect(r.actions.star).toHaveBeenCalledWith('recipes', true);
    // While it is written, the chip shows what was asked.
    expect(r.$('.plan-bp__idea[data-key="recipes"]').getAttribute('aria-pressed')).toBe('true');
    r.part.update(r.view({ marks: [starred('recipes')] }));
    await settle();
    const now = r.$('.plan-bp__idea[data-key="recipes"]');
    expect([now.getAttribute('aria-pressed'), now.textContent, now.classList.contains('plan-bp__idea--starred')]).toEqual(['true', '★Suggest a recipe from what is in the pantry.', true]);
    expect(document.activeElement).toBe(now);
    now.click();
    expect(r.actions.star).toHaveBeenLastCalledWith('recipes', false);
    await settle();
    expect(r.actions.say).not.toHaveBeenCalled();
    expect(r.actions.keep).not.toHaveBeenCalled();
    // A refused star says so, and shows the chip as it is.
    r.actions.star.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'the Blueprint has no parked idea "recipes" now', 409));
    r.part.update(r.view({ marks: [] }));
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    await settle();
    expect(r.$('[data-block="parked"] .plan-bp__status').textContent).toBe('Not starred: the Blueprint has no parked idea "recipes" now');
    expect(r.$('.plan-bp__idea[data-key="recipes"]').getAttribute('aria-pressed')).toBe('false');
  });
});

describe('the Blueprint page: revisions and Compare', () => {
  it('shows an earlier revision to read, tells the page which one, and goes back to the latest', async () => {
    const older = revision(1, { ...pantry, sections: { ...pantry.sections, what: 'The first draft.' } });
    // One version: no picker.
    const solo = rig();
    solo.part.update(solo.view({ blueprint: revision(1), plan: { ...plan, blueprintRevision: 1 } }));
    expect(solo.mount.querySelector('#plan-bp-revision')).toBeNull();
    const r = rig({ 1: older });
    r.part.update(r.view());
    const select = r.$<HTMLSelectElement>('#plan-bp-revision');
    expect([...select.options].map((option) => [option.value, option.textContent, option.selected])).toEqual([['2', '2 · latest', true], ['1', '1', false]]);
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(r.$('.plan-bp__reading').textContent).toBe('Opening version 1…');
    await settle();
    expect(r.actions.revision).toHaveBeenCalledWith(1);
    expect(r.$('.plan-bp__older').textContent).toContain('You\'re reading version 1 of 2, from ');
    expect(r.$('.plan-bp__older').textContent).toContain('. It can\'t be changed.');
    expect(r.$('[data-block="what"]').textContent).toContain('The first draft.');
    expect(r.shown).toEqual([1]);
    // To read only: no Keep, no stars.
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.mount.querySelector('.plan-bp__keepbtn')).toBeNull();
    expect(r.$('#plan-bp-panel').textContent).toContain('This is an earlier version, to read.');
    expect(r.$$('.plan-bp__idea').every((chip) => (chip as HTMLButtonElement).disabled)).toBe(true);
    // A read of the plan keeps it there; a revision already read is not read again.
    r.part.update(r.view({ marks: [starred('recipes')] }));
    expect(r.$('.plan-bp__older').textContent).toContain('version 1 of 2');
    r.$('.plan-bp__back').click();
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
    expect(r.$<HTMLSelectElement>('#plan-bp-revision').value).toBe('2');
    expect(r.shown).toEqual([1, null]);
    select.value = '1';
    r.$<HTMLSelectElement>('#plan-bp-revision').value = '1';
    r.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.actions.revision).toHaveBeenCalledTimes(1);
    // One that cannot be read says so, and the latest stays. (Version 3
    // was never on this page: the plan was read at 2, then at 4.)
    r.part.update(r.view({ blueprint: revision(4) }));
    expect(r.$('.plan-bp__older').textContent).toContain('version 1 of 4');
    pickVersion(r, '#plan-bp-revision', '3');
    await settle();
    expect(r.$('.plan-bp__barstatus').textContent).toBe('Could not open version 3: this plan has no Blueprint revision 3');
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
    expect(r.shown).toEqual([1, null, 1, 3, null]);
  });

  it('compares the version shown with the one before it or any earlier one, word by word, and keeps the pair it opened on when a new version comes', async () => {
    const one = revision(1, { ...pantry, sections: { ...pantry.sections, who: 'The two people who share a kitchen, each on one phone.' }, requirements: pantry.requirements.slice(0, 3) });
    const r = rig({ 1: one, 2: revision(2) });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__comparebtn').getAttribute('aria-pressed')).toBe('true');
    expect(r.$('.plan-bp__against').textContent).toBe('Changes from version 1 to version 2');
    expect(r.$('.plan-bp__csum').textContent).toBe('1 section changed. Requirements: 1 new (R4).');
    expect(r.$('.plan-bp__creq[data-id="R4"]').textContent).toBe(`R4 New ${pantry.requirements[3]!.text}`);
    // New is green, a dropped one coral.
    expect(r.$('.plan-bp__creq[data-id="R4"] .plan-bp__cchip').classList.contains('pp-chip--done')).toBe(true);
    const who = r.$('.plan-bp__cpart[data-section="Who it is for"]');
    expect(who.querySelector('.plan-bp__cchip')!.textContent).toBe('Small edit');
    expect([...who.querySelectorAll('del')].map((node) => node.textContent)).toEqual(['one']);
    expect([...who.querySelectorAll('ins')].map((node) => node.textContent)).toEqual(['their own']);
    expect(who.querySelector('.plan-bp__diff')!.textContent).toBe('The two people who share a kitchen, each on onetheir own phone.');
    expect(r.$('.plan-bp__same').textContent).toContain('The same in both: How it works, What this is,');
    expect(r.mount.querySelector('.plan-bp__since')).toBeNull();
    // Margo writes version 3 while it is up: what the owner reads stays,
    // and a line says a newer one is in.
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, sections: { ...pantry.sections, done: 'Nobody buys a double, ever.' } }) }));
    await settle();
    expect(r.$('.plan-bp__against').textContent).toBe('Changes from version 1 to version 2');
    expect(r.$('.plan-bp__csum').textContent).toBe('1 section changed. Requirements: 1 new (R4).');
    expect(r.$('.plan-bp__since').textContent).toBe('Margo has written version 3 since.');
    // Done goes to the latest; opened again, it compares that one.
    r.$('.plan-bp__cdone').click();
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    expect(r.$('[data-block="done"]').textContent).toContain('Nobody buys a double, ever.');
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__against').textContent).toBe('Changes from version 2version 1 to version 3');
    expect(r.mount.querySelector('.plan-bp__since')).toBeNull();
    expect(r.$('.plan-bp__csum').textContent).toBe('1 section changed.');
    expect(r.$('.plan-bp__cpart[data-section="What done looks like"] .plan-bp__cchip').textContent).toBe('Rewritten');
    expect(r.$$('.plan-bp__cpart[data-section="What done looks like"] .plan-bp__side > .lbl').map((label) => label.textContent)).toEqual(['Before', 'After']);
    // Against any earlier one.
    pickVersion(r, '#plan-bp-against', '1');
    await settle();
    expect(r.$('.plan-bp__csum').textContent).toBe('2 sections changed. Requirements: 1 new (R4).');
    r.$('.plan-bp__cdone').click();
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    expect(document.activeElement).toBe(r.$('.plan-bp__comparebtn'));
  });

  it('marks a new paragraph from its first word, the line break before it left plain', async () => {
    const r = rig({ 1: revision(1, { ...pantry, sections: { ...pantry.sections, what: 'First paragraph.' } }) });
    r.part.update(r.view({ blueprint: revision(2, { ...pantry, sections: { ...pantry.sections, what: 'First paragraph.\n\nSecond paragraph.' } }) }));
    r.$('.plan-bp__comparebtn').click();
    await settle();
    const what = r.$('.plan-bp__cpart[data-section="What this is"] .plan-bp__diff');
    expect([...what.querySelectorAll('ins')].map((node) => node.textContent)).toEqual(['Second paragraph.']);
    expect(what.textContent).toBe('First paragraph.\nSecond paragraph.');
  });

  it('compares phase 1\'s text with a document as text, and shows phase 1\'s revision as it was written', async () => {
    const phase1: PlanBlueprintJson = { planId: plan.id, revision: 1, createdAt: 't', format: 1, body: '# Pantry Pal\n\n## Who it is for\n\nThe two people who cook.' };
    const r = rig({ 1: phase1 });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__compare').textContent).toContain('Version 1 was written before the Blueprint had numbered requirements, so the two are compared as text.');
    expect(r.mount.querySelector('.plan-bp__creqs')).toBeNull();
    expect(r.$('.plan-bp__cpart[data-section="Requirements"] .plan-bp__cchip').textContent).toBe('New');
    // Only the plan's name before the first section: not "taken out".
    expect(r.mount.querySelector('.plan-bp__cpart[data-section="Opening"]')).toBeNull();
    expect(r.$('.plan-bp__cpart[data-section="Who it is for"] .plan-bp__cchip').textContent).toBe('Rewritten');
    r.$('.plan-bp__cdone').click();
    r.$<HTMLSelectElement>('#plan-bp-revision').value = '1';
    r.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.$('.plan-doc__md .md-h1').textContent).toBe('Pantry Pal');
    expect(r.mount.querySelector('.plan-bp__block')).toBeNull();
  });

  it('keeps the version that was the latest when Margo writes another, and shows it without reading it again', async () => {
    const r = rig();
    r.part.update(r.view());
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, sections: { ...pantry.sections, what: 'Version three.' } }) }));
    pickVersion(r, '#plan-bp-revision', '2');
    await settle();
    expect(r.actions.revision).not.toHaveBeenCalled();
    expect(r.$('.plan-bp__older').textContent).toContain('version 2 of 3');
    expect(r.$('[data-block="what"]').textContent).toContain(pantry.sections.what);
  });

  it('names the version shown in the pane\'s heading', () => {
    expect(blueprintPaneTitle(null, null)).toBe('Blueprint');
    expect(blueprintPaneTitle(3, null)).toBe('Blueprint · version 3');
    expect(blueprintPaneTitle(3, 3)).toBe('Blueprint · version 3');
    expect(blueprintPaneTitle(3, 1)).toBe('Blueprint · version 1 of 3');
  });

  it('lets go of its listeners when the plan is left, so the next plan\'s part alone answers in the mount', () => {
    const r = rig();
    r.part.update(r.view());
    r.part.dispose();
    r.mount.replaceChildren();
    const next = blueprintSections(r.mount);
    next.update(r.view());
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    expect(r.actions.star).toHaveBeenCalledTimes(1);
  });
});

describe('the Blueprint page: a message to Margo while it is sent', () => {
  it('sends one message at a time per assumption: a panel closed and opened again shows "Sending…" with its buttons off, then the result', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sending…');
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sending…');
    expect([r.$<HTMLButtonElement>('.plan-bp__change').disabled, r.$<HTMLButtonElement>('.plan-bp__ask').disabled]).toEqual([true, true]);
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('Three people.');
    r.$('.plan-bp__change').click();
    r.$('.plan-bp__ask').click();
    expect(r.actions.say).toHaveBeenCalledTimes(1);
    sent.open(undefined);
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    expect(r.$<HTMLButtonElement>('.plan-bp__change').disabled).toBe(false);
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('');
    // Once it is in, closing the panel lets the word go.
    r.$('.plan-bp__close').click();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('');
  });

  it('shows a refusal on the panel opened again, the words still in the box', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__ask').click();
    r.$('.plan-bp__close').click();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    sent.fail(new PlanClientError('plan_archived', 'the plan is archived', 409));
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Not sent: the plan is archived');
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('Three people.');
  });

  it('keeps the focus in the panel when the button pressed goes off, and keeps words typed while it sends', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    const input = r.$<HTMLTextAreaElement>('.plan-bp__input');
    input.value = 'Three people.';
    r.$('.plan-bp__change').focus();
    r.$('.plan-bp__change').click();
    expect(document.activeElement).toBe(input);
    input.value = 'Three people. And a cat.';
    input.dispatchEvent(new Event('input'));
    sent.open(undefined);
    await settle();
    expect(input.value).toBe('Three people. And a cat.');
    expect(document.activeElement).toBe(input);
  });
});

describe('the Blueprint page: requirements read as one line', () => {
  it('draws a requirement by the inline rules, as GC reads it, so its quote is marked whatever it starts with', () => {
    const r = rig();
    const lines = ['# Not a heading, the quote here', '> Not a quote, words here', '``` both phones agree', '1. The numbered words', '| a | b | cells here', '- Not a list, **bold** here'];
    const doc: BlueprintDocument = {
      ...pantry,
      requirements: lines.map((text, index) => ({ id: `R${index + 1}`, text, dropped: false })),
      assumptions: [
        { key: 'q1', says: 'One.', on: 'R1', quote: 'the quote here' },
        { key: 'q2', says: 'Two.', on: 'R2', quote: 'words here' },
        { key: 'q3', says: 'Three.', on: 'R3', quote: 'both phones agree' },
        { key: 'q4', says: 'Four.', on: 'R4', quote: 'numbered words' },
        { key: 'q5', says: 'Five.', on: 'R5', quote: 'cells here' },
        { key: 'q6', says: 'Six.', on: 'R6', quote: 'bold here' },
      ],
    };
    r.part.update(r.view({ blueprint: revision(2, doc) }));
    expect(r.mount.querySelector('.plan-bp__reqs :is(h1, h2, blockquote, pre, ol, ul, table, p)')).toBeNull();
    expect(r.$$('.plan-bp__rtext').map((text) => text.textContent)).toEqual([...lines.slice(0, 5), '- Not a list, bold here']);
    expect(r.$('.plan-bp__req[data-id="R6"] strong').textContent).toBe('bold');
    expect(r.$$('.plan-bp__reqs mark[data-assume]').map((mark) => mark.dataset['assume'])).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q6']);
  });
});

describe('the Blueprint page: what it says, and when', () => {
  it('says nothing of a version that failed to open after the owner left it', async () => {
    const r = rig();
    r.part.update(r.view());
    const opening = gate<PlanBlueprintJson>();
    r.actions.revision.mockImplementationOnce(() => opening.promise);
    pickVersion(r, '#plan-bp-revision', '1');
    r.$('.plan-bp__back').click();
    opening.fail(new PlanClientError('plan_unreachable', 'GC did not answer', 0));
    await settle();
    expect(r.mount.querySelector('.plan-bp__barstatus')).toBeNull();
    // In Compare the same: Done before the older version fails to open.
    const comparing = gate<PlanBlueprintJson>();
    r.actions.revision.mockImplementationOnce(() => comparing.promise);
    r.$('.plan-bp__comparebtn').click();
    r.$('.plan-bp__cdone').click();
    comparing.fail(new PlanClientError('plan_unreachable', 'GC did not answer', 0));
    await settle();
    expect(r.mount.querySelector('.plan-bp__barstatus')).toBeNull();
  });

  it('says GC did not answer in plain words, and clears what the bar said when the owner picks again', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view({ blueprint: revision(3) }));
    r.actions.revision.mockRejectedValueOnce(new PlanClientError('plan_unreachable', 'fetch failed', 0));
    pickVersion(r, '#plan-bp-revision', '2');
    await settle();
    expect(r.$('.plan-bp__barstatus').textContent).toBe('Could not open version 2: GC did not answer. Check the connection and try again.');
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.mount.querySelector('.plan-bp__barstatus')).toBeNull();
  });

  it('refuses a version GC answered with another one, by name', async () => {
    const r = rig({ 1: revision(2) });
    r.part.update(r.view());
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.$('.plan-bp__barstatus').textContent).toBe('Could not open version 1: asked for version 1 of plan "plan-0123456789ab", got version 2 of plan "plan-0123456789ab"');
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
  });

  it('opens a version once while it is being opened', async () => {
    const r = rig();
    r.part.update(r.view({ blueprint: revision(3) }));
    const opening = gate<PlanBlueprintJson>();
    r.actions.revision.mockImplementationOnce(() => opening.promise);
    pickVersion(r, '#plan-bp-revision', '1');
    pickVersion(r, '#plan-bp-revision', '1');
    expect(r.actions.revision).toHaveBeenCalledTimes(1);
    opening.open(revision(1));
    await settle();
    expect(r.$('.plan-bp__older').textContent).toContain('version 1 of 3');
  });

  it('draws nothing again for a read that changes nothing it shows', () => {
    const r = rig();
    r.part.update(r.view());
    const block = r.$('[data-block="who"]');
    r.part.update(r.view({ marks: [] }));
    expect(r.$('[data-block="who"]')).toBe(block);
    r.part.update(r.view({ marks: [starred('recipes')] }));
    expect(r.$('[data-block="who"]')).not.toBe(block);
  });

  it('wears its class while it is the plan\'s page, and lets it go with the plan', () => {
    const r = rig();
    expect(r.mount.classList.contains('plan-bp')).toBe(true);
    r.part.dispose();
    expect(r.mount.classList.contains('plan-bp')).toBe(false);
  });
});

describe('the Blueprint page: the panel moves in once', () => {
  it('moves the panel in when it opens, not when it is drawn again', () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    // It wears the panel's own class with the move, so its layout and the
    // reduced-motion rule hold.
    expect([...r.$('#plan-bp-panel').classList]).toEqual(['plan-bp__panel', 'plan-bp__panel--opening']);
    r.part.update(r.view({ marks: [starred('recipes')] }));
    expect(r.$('#plan-bp-panel').classList.contains('plan-bp__panel--opening')).toBe(false);
    r.$('.plan-bp__close').click();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel').classList.contains('plan-bp__panel--opening')).toBe(true);
  });
});

describe('the Blueprint page: names, keys and focus', () => {
  it('names each yellow mark by its own words and describes it by what Margo assumed and whether it is kept, says when its panel is open, and names each star by its idea', () => {
    const r = rig();
    r.part.update(r.view({ marks: [kept('sync-speed', says('sync-speed'))] }));
    const description = (mark: HTMLElement): string | null => {
      const id = mark.getAttribute('aria-describedby');
      return id === null ? null : document.getElementById(id)?.textContent ?? null;
    };
    const household = r.$('mark[data-assume="household"]');
    // The name is the words on screen: no label or title over them.
    expect([household.textContent, household.getAttribute('aria-label'), household.getAttribute('title'), household.getAttribute('aria-expanded')]).toEqual(['two people', null, null, 'false']);
    expect(description(household)).toBe(`Margo assumed: ${says('household')}`);
    const syncSpeed = r.$('mark[data-assume="sync-speed"]');
    expect([syncSpeed.textContent, syncSpeed.getAttribute('aria-label'), description(syncSpeed)]).toEqual(['within a minute', null, `Margo assumed: ${says('sync-speed')}, kept by you`]);
    // The descriptions are hidden and outside every block, so no quote is
    // found in them and none of the page's text changes.
    const descriptions = r.$('.plan-bp__descs');
    expect([descriptions.hidden, descriptions.closest('.plan-bp__block')]).toEqual([true, null]);
    expect(r.$$('.plan-bp__descs mark')).toEqual([]);
    // Its title, its own Add a note, then its words: nothing else.
    expect(r.$('[data-block="who"]').textContent).toBe('Who it is forAdd a noteThe two people who share a kitchen, each on their own phone.');
    household.click();
    expect(r.$('mark[data-assume="household"]').getAttribute('aria-expanded')).toBe('true');
    expect(r.$('.plan-bp__idea[data-key="recipes"]').getAttribute('aria-label')).toBe('Star: Suggest a recipe from what is in the pantry.');
    expect(r.$$('.plan-bp__arow').map((row) => row.classList.contains('plan-bp__arow--kept'))).toEqual([false, true, false, false, false]);
    expect(r.$$('.plan-bp__legend').map((legend) => legend.textContent)).toEqual([
      'Yellow is what Margo assumed. Tap one to keep it or change it.',
      'Star the ideas you want to keep in the plan. Starring doesn\'t message Margo.',
    ]);
  });

  it('opens a panel from the yellow words with Enter or Space, closes it by tapping them again, and with Escape wherever the focus is', () => {
    const r = rig();
    r.part.update(r.view());
    const press = (target: HTMLElement, key: string): void => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    };
    press(r.$('[data-block="who"] mark[data-assume="household"]'), 'Enter');
    expect(r.$('#plan-bp-panel').dataset['key']).toBe('household');
    r.$('[data-block="who"] mark[data-assume="household"]').click();
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    press(r.$('[data-block="who"] mark[data-assume="household"]'), ' ');
    expect(r.$('#plan-bp-panel').dataset['key']).toBe('household');
    // The focus back on the words, outside the panel: Escape still closes it.
    r.$('[data-block="who"] mark[data-assume="household"]').focus();
    press(r.$('[data-block="who"] mark[data-assume="household"]'), 'Escape');
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    expect(document.activeElement).toBe(r.$('[data-block="who"] mark[data-assume="household"]'));
  });

  it('puts the focus on the version picker back at the latest, and on the "from" picker when Compare opens', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    r.$('.plan-bp__back').focus();
    r.$('.plan-bp__back').click();
    expect(document.activeElement).toBe(r.$('#plan-bp-revision'));
    r.$('.plan-bp__comparebtn').click();
    expect(document.activeElement).toBe(r.$('#plan-bp-against'));
  });

  it('keeps a panel closed by a version that left its assumption out closed when a later one brings it back', () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    r.part.update(r.view({ blueprint: revision(4) }));
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
  });
});

describe('the Blueprint page: what changes while it is open', () => {
  it('shows a card answered while the page is open under Decisions, in asking order and answered ones only', () => {
    const r = rig();
    r.part.update(r.view());
    expect(r.mount.querySelector('[data-block="decisions"]')).toBeNull();
    const second: PlanViewQuestionJson = { ...answered, key: 'sign-in', seq: 2, card: { ...answered.card, question: 'How do you sign in?' } };
    const withdrawn: PlanViewQuestionJson = { ...answered, key: 'gone', seq: 0, status: 'withdrawn', card: { ...answered.card, question: 'Gone?' } };
    r.part.update(r.view({ questions: [second, withdrawn, answered] }));
    expect(r.$$('.plan-bp__dec').map((item) => item.dataset['key'])).toEqual(['data-storage', 'sign-in']);
  });

  it('takes Keep, Change and the stars away when the plan is archived while the page is open', () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.part.update(r.view({ plan: { ...plan, status: 'archived' } }));
    expect(r.mount.querySelector('.plan-bp__keepbtn')).toBeNull();
    expect(r.$('.plan-bp__talk').hidden).toBe(true);
    expect((r.$('.plan-bp__idea[data-key="recipes"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('marks two quotes in one run of text', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>The two people who share a kitchen, each on their own phone.</p>';
    const found: string[] = [];
    markQuotes(root, [{ key: 'a', quote: 'two people' }, { key: 'b', quote: 'own phone' }], (mark, key) => found.push(`${key}:${mark.textContent}`));
    expect(found.sort()).toEqual(['a:two people', 'b:own phone']);
    expect(root.textContent).toBe('The two people who share a kitchen, each on their own phone.');
  });
});

describe('the Blueprint page: stars in flight', () => {
  it('writes one star at a time per idea, shows it busy, and shows a star taken off at once', async () => {
    const r = rig();
    r.part.update(r.view({ marks: [starred('recipes')] }));
    const writing = gate();
    r.actions.star.mockImplementationOnce(() => writing.promise);
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    expect(r.$('.plan-bp__idea[data-key="recipes"]').getAttribute('aria-pressed')).toBe('false');
    expect(r.$('.plan-bp__idea[data-key="recipes"]').getAttribute('aria-busy')).toBe('true');
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    expect(r.actions.star).toHaveBeenCalledTimes(1);
    writing.open(undefined);
    await settle();
    expect(r.$('.plan-bp__idea[data-key="recipes"]').hasAttribute('aria-busy')).toBe(false);
  });

  it('clears a refused star\'s word when the owner stars again', async () => {
    const r = rig();
    r.part.update(r.view());
    r.actions.star.mockRejectedValueOnce(new PlanClientError('plan_archived', 'the plan is archived', 409));
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    await settle();
    expect(r.$('[data-block="parked"] .plan-bp__status').textContent).toBe('Not starred: the plan is archived');
    r.$('.plan-bp__idea[data-key="recipes"]').click();
    expect(r.mount.querySelector('[data-block="parked"] .plan-bp__status')).toBeNull();
  });
});

describe('the Blueprint page: the picker and Compare', () => {
  it('goes back to the latest when "· latest" is picked, and the picker names the version shown', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.$<HTMLSelectElement>('#plan-bp-revision').value).toBe('1');
    expect([...r.$<HTMLSelectElement>('#plan-bp-revision').options].map((option) => option.selected)).toEqual([false, true]);
    pickVersion(r, '#plan-bp-revision', '2');
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
    expect((r.$('.plan-bp__idea[data-key="recipes"]') as HTMLButtonElement).disabled).toBe(false);
  });

  it('opens Compare from the version before the one shown, closes it from its button, and has none for version 1', async () => {
    const r = rig({ 1: revision(1), 2: revision(2) });
    r.part.update(r.view({ blueprint: revision(3) }));
    r.$('.plan-bp__comparebtn').click();
    expect(r.$('.plan-bp__reading').textContent).toBe('Opening the versions…');
    await settle();
    expect(r.$<HTMLSelectElement>('#plan-bp-against').value).toBe('2');
    r.$('.plan-bp__comparebtn').click();
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.$<HTMLButtonElement>('.plan-bp__comparebtn').disabled).toBe(true);
  });

  it('shows a version picked while Compare is up, and leaves Compare saying so when a version cannot be opened', async () => {
    const r = rig({ 1: revision(1), 2: revision(2) });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    expect(r.$('.plan-bp__older').textContent).toContain('version 1 of 2');
    const s = rig({ 2: revision(2) });
    s.part.update(s.view({ blueprint: revision(3) }));
    s.$('.plan-bp__comparebtn').click();
    await settle();
    pickVersion(s, '#plan-bp-against', '1');
    await settle();
    expect(s.$('.plan-bp__barstatus').textContent).toBe('Could not open version 1: this plan has no Blueprint revision 1');
    expect(s.mount.querySelector('.plan-bp__compare')).toBeNull();
  });

  it('shows each requirement change with its chip: new green, changed blue, dropped coral, and one rewritten end to end before and after', async () => {
    const older: BlueprintDocument = { ...pantry, requirements: pantry.requirements.slice(0, 3) };
    const newer: BlueprintDocument = {
      ...pantry,
      requirements: [
        { id: 'R1', text: 'Every phone in the house gets its own copy, emailed nightly.', dropped: false },
        { id: 'R2', text: 'A change made by one shows for the other within a few seconds.', dropped: false },
        { id: 'R3', text: pantry.requirements[2]!.text, dropped: true },
        pantry.requirements[3]!,
      ],
    };
    const r = rig({ 1: revision(1, older) });
    r.part.update(r.view({ blueprint: revision(2, newer) }));
    r.$('.plan-bp__comparebtn').click();
    await settle();
    const chip = (id: string): HTMLElement => r.$(`.plan-bp__creq[data-id="${id}"] .plan-bp__cchip`);
    expect(['R1', 'R2', 'R3', 'R4'].map((id) => [chip(id).textContent, ['pp-chip--done', 'pp-chip--rev', 'pp-chip--park'].find((name) => chip(id).classList.contains(name))])).toEqual([
      ['Rewritten', 'pp-chip--rev'], ['Changed', 'pp-chip--rev'], ['Dropped', 'pp-chip--park'], ['New', 'pp-chip--done'],
    ]);
    expect(r.$$('.plan-bp__creq[data-id="R1"] .plan-bp__side > .lbl').map((label) => label.textContent)).toEqual(['Before', 'After']);
    expect(r.mount.querySelector('.plan-bp__creq[data-id="R2"] .plan-bp__pair')).toBeNull();
  });

  it('says when a section is too long to compare word by word, and shows it whole: what was there and what is', async () => {
    const long = `Start ${'word '.repeat(1500).trim()} end.`;
    const changed = long.replace('Start', 'Begin').replace('end.', 'finish.');
    const r = rig({ 1: revision(1, { ...pantry, sections: { ...pantry.sections, how: long } }) });
    r.part.update(r.view({ blueprint: revision(2, { ...pantry, sections: { ...pantry.sections, how: changed } }) }));
    r.$('.plan-bp__comparebtn').click();
    await settle();
    const how = r.$('.plan-bp__cpart[data-section="How it is built"]');
    expect(how.querySelector('.plan-bp__cchip')!.textContent).toBe('Too long to compare word by word');
    expect([[...how.querySelectorAll('del')].map((node) => node.textContent), [...how.querySelectorAll('ins')].map((node) => node.textContent)]).toEqual([[long], [changed]]);
  });

  it('says two versions cannot be compared, and why, when the newer lost a requirement id', async () => {
    const older: BlueprintDocument = { ...pantry, requirements: [...pantry.requirements, { id: 'R5', text: 'Gone later.', dropped: false }] };
    const r = rig({ 1: revision(1, older) });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__compare .plan-bp__status').textContent).toBe('These two cannot be compared: version 2 has no R5, which version 1 has: a requirement id is never removed');
  });
});

describe('the Blueprint page: one write per assumption', () => {
  it('turns Ask Margo off in the panel where Change it was pressed, sends one message, and a press that reaches it anyway sends nothing', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    expect([r.$<HTMLButtonElement>('.plan-bp__change').disabled, r.$<HTMLButtonElement>('.plan-bp__ask').disabled]).toEqual([true, true]);
    r.$('.plan-bp__ask').click();
    expect(r.actions.say).toHaveBeenCalledTimes(1);
    // A button off drops the click; one left on (a draw that missed it)
    // still sends nothing while the message is out.
    r.$<HTMLButtonElement>('.plan-bp__ask').disabled = false;
    r.$('.plan-bp__ask').click();
    expect(r.actions.say).toHaveBeenCalledTimes(1);
    sent.open(undefined);
    await settle();
    expect([r.$<HTMLButtonElement>('.plan-bp__change').disabled, r.$<HTMLButtonElement>('.plan-bp__ask').disabled]).toEqual([false, false]);
  });

  it('keeps the focus in the panel when Ask Margo is pressed', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    const input = r.$<HTMLTextAreaElement>('.plan-bp__input');
    input.value = 'Why two?';
    r.$('.plan-bp__ask').focus();
    r.$('.plan-bp__ask').click();
    expect(document.activeElement).toBe(input);
    sent.open(undefined);
    await settle();
    expect(document.activeElement).toBe(input);
  });

  it('turns Keep off while a message about it is out, and the message off while Keep is out, "Sending…" staying until it is in', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="sync-speed"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Make it instant.';
    r.$('.plan-bp__change').click();
    expect(r.$<HTMLButtonElement>('.plan-bp__keepbtn').disabled).toBe(true);
    // Left on by a draw that missed it, it still keeps nothing.
    r.$<HTMLButtonElement>('.plan-bp__keepbtn').disabled = false;
    r.$('.plan-bp__keepbtn').click();
    expect(r.actions.keep).not.toHaveBeenCalled();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sending…');
    sent.open(undefined);
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    expect(r.$<HTMLButtonElement>('.plan-bp__keepbtn').disabled).toBe(false);
    // And the other way: Keep out, no message.
    const keeping = gate();
    r.actions.keep.mockImplementationOnce(() => keeping.promise);
    r.$('.plan-bp__keepbtn').click();
    expect([r.$<HTMLButtonElement>('.plan-bp__change').disabled, r.$<HTMLButtonElement>('.plan-bp__ask').disabled]).toEqual([true, true]);
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Make it instant.';
    r.$<HTMLButtonElement>('.plan-bp__change').disabled = false;
    r.$('.plan-bp__change').click();
    expect(r.actions.say).toHaveBeenCalledTimes(1);
    keeping.open(undefined);
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Kept. Margo wasn\'t messaged.');
    expect(r.$<HTMLButtonElement>('.plan-bp__change').disabled).toBe(false);
  });

  it('takes the sent words out of the box when the send lands with the panel closed, and keeps words typed after it', async () => {
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    r.$('.plan-bp__close').click();
    sent.open(undefined);
    await settle();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('');
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    // Words typed after the press, in a panel closed again before it lands.
    const second = gate();
    r.actions.say.mockImplementationOnce(() => second.promise);
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    r.$('.plan-bp__close').click();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people. And a cat.';
    r.$('.plan-bp__close').click();
    second.open(undefined);
    await settle();
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$<HTMLTextAreaElement>('.plan-bp__input').value).toBe('Three people. And a cat.');
  });
});

describe('the Blueprint page: when a new version takes out what is open', () => {
  it('moves a panel opened from the yellow words to its row when the words are gone, with what was typed, what it said and the focus', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$('[data-block="who"] mark[data-assume="household"]').click();
    const input = r.$<HTMLTextAreaElement>('.plan-bp__input');
    input.value = 'Three of us.';
    input.dispatchEvent(new Event('input'));
    r.$('.plan-bp__change').focus();
    r.$('.plan-bp__change').click();
    await settle();
    expect(document.activeElement).toBe(input);
    const unquoted: BlueprintDocument = { ...pantry, assumptions: pantry.assumptions.map((assumption) => (assumption.key === 'household' ? { ...assumption, on: null, quote: null } : assumption)) };
    r.part.update(r.view({ blueprint: revision(3, unquoted) }));
    const panel = r.$('#plan-bp-panel');
    expect(panel.parentElement!.dataset['key']).toBe('household');
    expect(panel.closest('[data-block]')!.getAttribute('data-block')).toBe('assumed');
    expect(r.$('.plan-bp__abtn[data-key="household"]').getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(input);
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    expect(r.$('.plan-bp__where').textContent).toBe('It is not in the text: Margo noted it only in this list.');
  });

  it('says what Margo took out, where the list is, and puts the focus there, when a new version takes out the open assumption', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$('.plan-bp__input').focus();
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    const status = r.$('[data-block="assumed"] .plan-bp__tookout');
    expect([status.textContent, status.getAttribute('role'), status.previousElementSibling?.id]).toEqual([`Margo took this out: ${says('household')}`, 'status', 'plan-bp-count']);
    // A line a browser focuses only with a tabindex, out of the tab order.
    expect(r.$('#plan-bp-count').getAttribute('tabindex')).toBe('-1');
    expect(document.activeElement).toBe(r.$('#plan-bp-count'));
    // Opening another panel lets it go.
    r.$('.plan-bp__abtn[data-key="sync-speed"]').click();
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
  });

  it('lets the took-out line go when a version is picked, or What changed? is pressed', async () => {
    const taken: BlueprintDocument = { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') };
    const without = revision(3, taken);
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.part.update(r.view({ blueprint: without }));
    expect(r.mount.querySelector('.plan-bp__tookout')).not.toBeNull();
    // Version 2 still has it: the line would say it was taken out of a
    // list that shows it.
    pickVersion(r, '#plan-bp-revision', '2');
    await settle();
    expect(r.$('.plan-bp__older').textContent).toContain('version 2 of 3');
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
    r.$('.plan-bp__back').click();
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
    // Again, then What changed?: not above Compare, nor after Done.
    r.part.update(r.view({ blueprint: revision(4) }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.part.update(r.view({ blueprint: revision(5, taken) }));
    expect(r.mount.querySelector('.plan-bp__tookout')).not.toBeNull();
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.mount.querySelector('.plan-bp__compare')).not.toBeNull();
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
    r.$('.plan-bp__cdone').click();
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
  });

  it('says in the took-out line how a message out when the assumption went turned out, with the words of one not sent, and opens clean if a version brings it back', async () => {
    const without = revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') });
    const r = rig();
    r.part.update(r.view());
    const sent = gate();
    r.actions.say.mockImplementationOnce(() => sent.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    r.part.update(r.view({ blueprint: without }));
    expect(r.$('.plan-bp__tookout .plan-bp__tookresult').textContent).toBe('Sending…');
    sent.fail(new PlanClientError('plan_unreachable', 'GC did not answer', 0));
    await settle();
    const line = r.$('.plan-bp__tookout');
    expect(line.querySelector('.plan-bp__tookresult')!.textContent).toBe('Not sent: GC did not answer. Check the connection and try again.');
    expect([line.querySelector('.plan-bp__tookwords')!.textContent, line.querySelector('.plan-bp__words')!.textContent]).toEqual(['What you wrote: Three people.', 'Three people.']);
    expect(line.firstChild!.textContent).toBe(`Margo took this out: ${says('household')}`);
    // A version that brings it back: its panel opens with nothing said
    // and both buttons on.
    r.part.update(r.view({ blueprint: revision(4) }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('');
    expect([r.$<HTMLButtonElement>('.plan-bp__change').disabled, r.$<HTMLButtonElement>('.plan-bp__ask').disabled]).toEqual([false, false]);
  });

  it('says it in the line again when the owner moved on before the message landed, and says one that was sent without its words', async () => {
    const without = revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') });
    const r = rig();
    r.part.update(r.view());
    const failed = gate();
    r.actions.say.mockImplementationOnce(() => failed.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    r.part.update(r.view({ blueprint: without }));
    // The owner opens another one: the line goes.
    r.$('.plan-bp__abtn[data-key="sync-speed"]').click();
    expect(r.mount.querySelector('.plan-bp__tookout')).toBeNull();
    failed.fail(new PlanClientError('plan_unreachable', 'GC did not answer', 0));
    await settle();
    expect(r.$('.plan-bp__tookout .plan-bp__tookresult').textContent).toBe('Not sent: GC did not answer. Check the connection and try again.');
    expect(r.$('.plan-bp__tookout .plan-bp__words').textContent).toBe('Three people.');
    // Sent: said, with no words.
    const s = rig();
    s.part.update(s.view());
    const sent = gate();
    s.actions.say.mockImplementationOnce(() => sent.promise);
    s.$('.plan-bp__abtn[data-key="household"]').click();
    s.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    s.$('.plan-bp__ask').click();
    s.part.update(s.view({ blueprint: without }));
    sent.open(undefined);
    await settle();
    expect(s.$('.plan-bp__tookout .plan-bp__tookresult').textContent).toBe('Sent. Margo answers in the conversation.');
    expect(s.mount.querySelector('.plan-bp__tookwords')).toBeNull();
  });

  it('says in the took-out line how a Keep out when the assumption went turned out, and keeps no word of it for a version that brings it back', async () => {
    const without = revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') });
    const r = rig();
    r.part.update(r.view());
    const keeping = gate();
    r.actions.keep.mockImplementationOnce(() => keeping.promise);
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$('.plan-bp__keepbtn').click();
    r.part.update(r.view({ blueprint: without }));
    expect(r.$('.plan-bp__tookout .plan-bp__tookresult').textContent).toBe('Keeping…');
    keeping.fail(new PlanClientError('blueprint_changed', 'the Blueprint changed', 409));
    await settle();
    expect(r.$('.plan-bp__tookout .plan-bp__tookresult').textContent).toBe('Margo reworded it since: read it again.');
    expect(r.$('.plan-bp__tookout').firstChild!.textContent).toBe(`Margo took this out: ${says('household')}`);
    expect(r.mount.querySelector('.plan-bp__tookwords')).toBeNull();
    r.part.update(r.view({ blueprint: revision(4) }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('');
  });

  it('opens clean on a version that brings back an assumption taken out with a result still in its panel', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$<HTMLTextAreaElement>('.plan-bp__input').value = 'Three people.';
    r.$('.plan-bp__change').click();
    await settle();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Sent. Margo changes it and answers in the conversation.');
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(r.mount.querySelector('.plan-bp__tookresult')).toBeNull();
    r.part.update(r.view({ blueprint: revision(4) }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('');
  });

  it('counts focus on the yellow words or the row that opened the panel as focus in it, when a new version takes them out', () => {
    // The words taken out: to the moved panel.
    const r = rig();
    r.part.update(r.view());
    r.$('[data-block="who"] mark[data-assume="household"]').click();
    r.$('[data-block="who"] mark[data-assume="household"]').focus();
    const unquoted: BlueprintDocument = { ...pantry, assumptions: pantry.assumptions.map((assumption) => (assumption.key === 'household' ? { ...assumption, on: null, quote: null } : assumption)) };
    r.part.update(r.view({ blueprint: revision(3, unquoted) }));
    expect(document.activeElement).toBe(r.$('#plan-bp-panel .plan-bp__says'));
    // The assumption taken out: to the count line.
    const s = rig();
    s.part.update(s.view());
    s.$('[data-block="who"] mark[data-assume="household"]').click();
    s.$('[data-block="who"] mark[data-assume="household"]').focus();
    s.part.update(s.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(document.activeElement).toBe(s.$('#plan-bp-count'));
    // From its row, the same.
    const t = rig();
    t.part.update(t.view());
    t.$('.plan-bp__abtn[data-key="household"]').click();
    t.$('.plan-bp__abtn[data-key="household"]').focus();
    t.part.update(t.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(document.activeElement).toBe(t.$('#plan-bp-count'));
  });

  it('says it under the bar, and puts the focus there, when she took out the last one, and leaves the focus alone when it was not in the panel', () => {
    const one: BlueprintDocument = { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key === 'household') };
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, one) }));
    r.$('.plan-bp__abtn[data-key="household"]').click();
    r.$('.plan-bp__input').focus();
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, assumptions: [] }) }));
    expect(r.mount.querySelector('[data-block="assumed"]')).toBeNull();
    const status = r.$('.plan-bp__tookout');
    expect([status.textContent, status.getAttribute('tabindex')]).toEqual([`Margo took this out: ${says('household')}`, '-1']);
    expect(document.activeElement).toBe(status);
    // Focus elsewhere: told, not moved.
    const s = rig();
    s.part.update(s.view());
    s.$('.plan-bp__abtn[data-key="household"]').click();
    s.$('.plan-bp__idea[data-key="recipes"]').focus();
    s.part.update(s.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect(s.$('.plan-bp__tookout').textContent).toBe(`Margo took this out: ${says('household')}`);
    expect(document.activeElement).toBe(s.$('.plan-bp__idea[data-key="recipes"]'));
  });
});

describe('the Blueprint page: Escape while composing', () => {
  it('leaves the panel open on Escape that ends an input method\'s composition, or that something else took', () => {
    const r = rig();
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    const input = r.$('.plan-bp__input');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }));
    expect(r.mount.querySelector('#plan-bp-panel')).not.toBeNull();
    // Safari's confirming key: keyCode 229.
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true }));
    expect(r.mount.querySelector('#plan-bp-panel')).not.toBeNull();
    const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    taken.preventDefault();
    input.dispatchEvent(taken);
    expect(r.mount.querySelector('#plan-bp-panel')).not.toBeNull();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
  });
});

describe('the Blueprint page: What changed? read closely', () => {
  it('names the "from" picker on its own', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('#plan-bp-against').getAttribute('aria-label')).toBe('Changes from');
  });

  it('says a version that fails to open while What changed? waits for it, and closes What changed?', async () => {
    const r = rig({ 2: revision(2) });
    r.part.update(r.view({ blueprint: revision(4) }));
    const opening = gate<PlanBlueprintJson>();
    r.actions.revision.mockImplementation(async (n: number) => {
      if (n === 3) return opening.promise;
      if (n === 2) return revision(2);
      throw new PlanClientError('blueprint_not_found', `this plan has no Blueprint revision ${n}`, 404);
    });
    pickVersion(r, '#plan-bp-revision', '3');
    r.$('.plan-bp__comparebtn').click();
    expect(r.$('.plan-bp__against').textContent).toBe('Changes from version 2version 1 to version 3');
    opening.fail(new PlanClientError('plan_unreachable', 'GC did not answer', 0));
    await settle();
    expect(r.$('.plan-bp__barstatus').textContent).toBe('Could not open version 3: GC did not answer. Check the connection and try again.');
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
  });

  it('marks a section taken out "Taken out", a requirement brought back "Restored", and a new one without its Markdown marks', async () => {
    const older: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, today: 'A paper list on the fridge.' }, requirements: pantry.requirements.map((requirement) => (requirement.id === 'R3' ? { ...requirement, dropped: true } : requirement)) };
    const newer: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, today: null }, requirements: [...pantry.requirements, { id: 'R5', text: 'Works **offline** too.', dropped: false }] };
    const r = rig({ 1: revision(1, older) });
    r.part.update(r.view({ blueprint: revision(2, newer) }));
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__cpart--removed .plan-bp__cchip').textContent).toBe('Taken out');
    expect(r.$('.plan-bp__creq[data-id="R3"] .plan-bp__cchip').textContent).toBe('Restored');
    expect(r.$('.plan-bp__creq[data-id="R5"]').textContent).toBe('R5 New Works offline too.');
  });
});

describe('the Blueprint page: one page with How it works', () => {
  it('tells the host what it shows, an earlier version once it is read, What changed? and the latest, so the diagram shows the same', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    expect(r.reading).toEqual([]);
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    r.part.update(r.view({ marks: [starred('recipes')] }));
    r.$('.plan-bp__back').click();
    r.$('.plan-bp__comparebtn').click();
    await settle();
    r.$('.plan-bp__cdone').click();
    expect(r.reading).toEqual(['earlier 1 opening', 'earlier 1 r1', 'latest', 'compare', 'latest']);
  });

  it('goes back to the latest for the deck\'s "See how … works", from an earlier version or What changed?, leaving the focus where it is', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    const away = document.body.appendChild(document.createElement('button'));
    // A panel open on version 1 closes with it.
    expect(r.part.showAssumption!('sync-speed')).toBe(true);
    away.focus();
    r.part.showLatest!();
    expect([r.mount.querySelector('.plan-bp__older'), r.$<HTMLSelectElement>('#plan-bp-revision').value, r.reading.at(-1), document.activeElement]).toEqual([null, '2', 'latest', away]);
    expect(r.mount.querySelector('#plan-bp-panel')).toBeNull();
    r.$('.plan-bp__comparebtn').click();
    await settle();
    away.focus();
    r.part.showLatest!();
    expect([r.mount.querySelector('.plan-bp__compare'), r.reading.at(-1), document.activeElement]).toEqual([null, 'latest', away]);
  });

  it('opens an assumption at its row under What Margo assumed with the focus in its panel, for the diagram\'s step; none in What changed? or not on the version shown', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    expect(r.part.showAssumption!('sync-speed')).toBe(true);
    const panel = r.$('#plan-bp-panel');
    expect([panel.closest('.plan-bp__arow, [data-block="assumed"]') !== null, document.activeElement?.className, document.activeElement?.textContent]).toEqual([true, 'plan-bp__says', says('sync-speed')]);
    // Asked again: the same panel stays open, the focus in it.
    r.$('.plan-bp__close').focus();
    expect(r.part.showAssumption!('sync-speed')).toBe(true);
    expect([r.$('#plan-bp-panel'), document.activeElement?.className]).toEqual([panel, 'plan-bp__says']);
    expect(r.part.showAssumption!('no-such-thing')).toBe(false);
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect([r.part.showAssumption!('sync-speed'), r.mount.querySelector('#plan-bp-panel')]).toEqual([false, null]);
  });

  it('says in What changed? that the drawing of How it works is set aside, when one is drawn over the sections and the versions have a flow', async () => {
    const line = 'The drawing of How it works is set aside while you compare: it is compared here as words. Done brings it back.';
    const r = rig({ 1: revision(1) });
    r.part.update({ ...r.view(), flowDrawn: true });
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__aside').textContent).toBe(line);
    // No diagram drawn (the Markdown page), or no flow in either version: no such line.
    const plain = rig({ 1: revision(1) });
    plain.part.update(plain.view());
    plain.$('.plan-bp__comparebtn').click();
    await settle();
    const flowless: BlueprintDocument = { ...pantry, flow: null };
    const none = rig({ 1: revision(1, flowless) });
    none.part.update({ ...none.view({ blueprint: revision(2, flowless) }), flowDrawn: true });
    none.$('.plan-bp__comparebtn').click();
    await settle();
    // The latest has no flow and version 1 has: Done brings no drawing back, so no such line.
    const gone = rig({ 1: revision(1) });
    gone.part.update({ ...gone.view({ blueprint: revision(2, flowless) }), flowDrawn: true });
    gone.$('.plan-bp__comparebtn').click();
    await settle();
    expect([plain.mount.querySelector('.plan-bp__aside'), none.mount.querySelector('.plan-bp__aside'), gone.mount.querySelector('.plan-bp__aside')]).toEqual([null, null, null]);
  });
});

describe('the Blueprint page: What is there today, plain first (owner 2026-12-19)', () => {
  const PLAIN = 'Pantry Pal already has a shopping list, but it lives on one phone only. Nothing yet shares it with a second phone.';
  const CREW = '- `src/list/store.ts` keeps the list in the phone\'s `localStorage`.\n- There is no server and no sign-in.';
  const today = (text: string): BlueprintDocument => ({ ...pantry, sections: { ...pantry.sections, today: text } });
  const plain = today(`${PLAIN}\n\n**For the crew:**\n\n${CREW}`);
  const crew = (r: Rig): HTMLDetailsElement | null => r.mount.querySelector<HTMLDetailsElement>('[data-block="today"] details.plan-bp__crew');
  const note = (id: string, quote: string): PlanNoteJson => ({
    id, from: 'owner', finding: null, research: null, text: `Note ${id}.`, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
    on: { part: 'section', key: 'today', quote, occurrence: 1, revision: 2 },
  });

  it('shows the plain sentences and folds the crew\'s points under a closed "For the crew: the technical detail"; opened, it stays open through a read', () => {
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, plain) }));
    const body = r.$('[data-block="today"] .plan-bp__md');
    // The plain opening is the section's own first block, always shown.
    expect(body.firstElementChild?.tagName).toBe('P');
    expect(body.firstElementChild?.textContent).toBe(PLAIN);
    const folded = crew(r)!;
    expect([folded.open, folded.querySelector('summary')?.textContent, CREW_SUMMARY]).toEqual([false, 'For the crew: the technical detail', 'For the crew: the technical detail']);
    expect([...folded.querySelectorAll('li')].map((item) => item.textContent)).toEqual(['src/list/store.ts keeps the list in the phone\'s localStorage.', 'There is no server and no sign-in.']);
    // The crew's line is the summary's to say, not said twice.
    expect(folded.querySelector<HTMLElement>('.plan-bp__crew-body > p')?.hidden).toBe(true);
    // The words a note can name are the section's as GC reads them.
    expect(shownWalk(body).text).toBe(`${notePartText(plain, 'section', 'today')}\n`);
    folded.open = true;
    folded.dispatchEvent(new Event('toggle'));
    r.part.update(r.view({ blueprint: revision(3, plain) }));
    expect(crew(r)?.open).toBe(true);
  });

  it('shows a Blueprint written before the plain opening whole: no crew line, a crew line first or last, nothing folded', () => {
    for (const text of [CREW, `**For the crew:**\n\n${CREW}`, `${PLAIN}\n\n**For the crew:**`]) {
      const r = rig();
      r.part.update(r.view({ blueprint: revision(2, today(text)) }));
      expect(crew(r), text).toBeNull();
      expect(r.$('[data-block="today"]').textContent, text).toContain(text.includes('server') ? 'There is no server and no sign-in.' : PLAIN);
    }
    // A paragraph that opens with the line in bold folds from that paragraph, whole.
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, today(`${PLAIN}\n\n**For the crew:** \`src/list/store.ts\` keeps the list.`)) }));
    expect(crew(r)?.querySelector('.plan-bp__crew-body > p')?.textContent).toBe('For the crew: src/list/store.ts keeps the list.');
    expect(crew(r)?.querySelector<HTMLElement>('.plan-bp__crew-body > p')?.hidden).toBe(false);
  });

  it('takes notes in the folded part: its words marked there, the tray\'s way to them opens it, and words selected in it name the quote GC reads', async () => {
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, plain), notes: [note('N1', 'no sign-in')] }));
    const mark = r.$('mark[data-note="N1"]');
    expect([crew(r)!.contains(mark), crew(r)!.open, mark.textContent]).toEqual([true, false, 'no sign-in']);
    r.$<HTMLButtonElement>('.plan-notes [data-note="N1"] .plan-note__words').click();
    expect([crew(r)!.open, document.activeElement]).toEqual([true, mark]);
    // Words selected inside it take a note with the time they show.
    const words = [...crew(r)!.querySelector('li p')!.childNodes].find((node): node is Text => node instanceof Text && node.data.includes('the phone'))!;
    const range = document.createRange();
    range.setStart(words, words.data.indexOf('phone'));
    range.setEnd(words, words.data.indexOf('phone') + 'phone'.length);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
    document.querySelector<HTMLButtonElement>('.plan-note-bar .plan-note-bar__add')!.click();
    const form = r.$('[data-block="today"] .plan-note-form');
    expect(form.querySelector('.plan-note-form__on')?.textContent).toBe('On What is there today: phone');
    form.querySelector('textarea')!.value = 'Which phone?';
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    // "phone" shows twice in the plain words before it: this is the third,
    // counted as GC counts it, the summary and the hidden line adding none.
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Which phone?', { part: 'section', key: 'today', quote: 'phone', occurrence: 3, revision: 2 });
  });

  it('What changed? marks a change in the crew\'s part, as in any words', async () => {
    const before = today(`${PLAIN}\n\n**For the crew:**\n\n- \`src/list/store.ts\` keeps the list in the phone's \`localStorage\`.\n- There is no server.`);
    const r = rig({ 1: revision(1, before), 2: revision(2, plain) });
    r.part.update(r.view({ blueprint: revision(2, plain) }));
    r.$('.plan-bp__comparebtn').click();
    await settle();
    const part = r.$('.plan-bp__cpart[data-section="What is there today"]');
    expect([...part.querySelectorAll('ins')].map((node) => node.textContent).join(' ')).toContain('sign-in');
  });
});

describe('the Blueprint page: notes', () => {
  const note = (id: string, more: Partial<PlanNoteJson> = {}): PlanNoteJson => ({
    id, from: 'owner', finding: null, research: null, text: `Note ${id}.`, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
    on: { part: 'section', key: 'done', quote: 'it', occurrence: 2, revision: 2 }, ...more,
  });
  const blocksWithAdd = (r: Rig): string[] => r.$$('.plan-note-add').map((add) => add.closest<HTMLElement>('[data-block]')!.dataset['block']!);
  const submit = (form: HTMLElement): void => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); };
  const frame = (): Promise<void> => new Promise((resolve) => { requestAnimationFrame(() => resolve()); });
  /** Select `length` characters of `text` from `at`, as the owner would, and let the bar read it. */
  /** Select `length` characters of `text` from `at`, or up to `endAt` in
   * `end` (words across a bold title), and let the bar read it. */
  const selectWords = async (text: Text, at: number, length: number, end?: { readonly node: Text; readonly at: number }): Promise<void> => {
    const range = document.createRange();
    range.setStart(text, at);
    if (end === undefined) range.setEnd(text, at + length);
    else range.setEnd(end.node, end.at);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    await frame();
  };

  it('gives every block but the decisions its own Add a note on the latest version of a plan being planned; none on an earlier version or an archived plan', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view({ questions: [answered] }));
    expect(blocksWithAdd(r)).toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'assumed', 'parked']);
    expect(r.$('[data-block="who"] .plan-note-add').getAttribute('aria-label')).toBe('Add a note on Who it is for');
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(blocksWithAdd(r)).toEqual([]);
    pickVersion(r, '#plan-bp-revision', '2');
    expect(blocksWithAdd(r)).toHaveLength(8);
    r.part.update(r.view({ plan: { ...plan, status: 'archived' } }));
    expect(blocksWithAdd(r)).toEqual([]);
  });

  it('takes a note on a whole section from its Add a note by keyboard: Ctrl+Enter adds it on the version shown and the focus goes back; Escape cancels', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    const form = r.$('[data-block="who"] .plan-note-form');
    expect(form.querySelector('.plan-note-form__on')?.textContent).toBe('On Who it is for, the whole part');
    expect(r.$('[data-block="who"] .plan-note-add').getAttribute('aria-expanded')).toBe('true');
    const input = form.querySelector('textarea')!;
    expect(document.activeElement).toBe(input);
    input.value = 'Add a third person: our lodger.';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await settle();
    expect(r.actions.addNote).toHaveBeenCalledWith('Add a third person: our lodger.', { part: 'section', key: 'who', quote: null, occurrence: null, revision: 2 });
    expect(r.$$('.plan-note-form')).toEqual([]);
    expect(document.activeElement).toBe(r.$('[data-block="who"] .plan-note-add'));
    r.$<HTMLButtonElement>('[data-block="done"] .plan-note-add').click();
    r.$('.plan-note-form textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect([r.$$('.plan-note-form').length, r.actions.addNote.mock.calls.length]).toEqual([0, 1]);
    expect(document.activeElement).toBe(r.$('[data-block="done"] .plan-note-add'));
  });

  it('is the one note form open on the page: a form opened elsewhere (the build plan\'s waves) leaves this one as a draft, and opening it leaves that one', () => {
    const r = rig();
    r.part.update(r.view());
    const elsewhere = vi.fn();
    holdNoteForm({} as NoteForm, elsewhere);
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    expect(elsewhere).toHaveBeenCalledOnce();
    r.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea').value = 'Our lodger too.';
    holdNoteForm({} as NoteForm, vi.fn());
    expect(r.$$('.plan-note-form')).toEqual([]);
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    expect(r.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea').value).toBe('Our lodger too.');
  });

  it('leaves the focus where the owner went while a note was being added', async () => {
    const r = rig();
    r.part.update(r.view());
    let added = (): void => {};
    r.actions.addNote.mockImplementationOnce(() => new Promise<undefined>((resolve) => { added = () => { resolve(undefined); }; }));
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    const input = r.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea');
    input.value = 'Add a third person: our lodger.';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await settle();
    // While it is written (and the plan read again), they go to another part.
    r.$<HTMLButtonElement>('[data-block="done"] .plan-note-add').focus();
    added();
    await settle();
    expect(r.$$('.plan-note-form')).toEqual([]);
    expect(document.activeElement).toBe(r.$('[data-block="done"] .plan-note-add'));
  });

  it('asks which requirement, assumption or idea a list\'s Add a note is on, one form at a time', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$<HTMLButtonElement>('[data-block="requirements"] .plan-note-add').click();
    const pick = r.$<HTMLSelectElement>('[data-block="requirements"] .plan-note-form select');
    expect([...pick.options].map((option) => option.value)).toEqual(['', 'requirement:R1', 'requirement:R2', 'requirement:R3', 'requirement:R4']);
    // A choice to make: the focus starts on it, none made for the owner.
    expect([pick.value, document.activeElement]).toEqual(['', pick]);
    expect(pick.options[2]!.textContent).toBe('R2: A change made by one shows for the other within a minute.');
    pick.value = 'requirement:R2';
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Within ten seconds.';
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.actions.addNote).toHaveBeenCalledWith('Within ten seconds.', { part: 'requirement', key: 'R2', quote: null, occurrence: null, revision: 2 });
    r.$<HTMLButtonElement>('[data-block="assumed"] .plan-note-add').click();
    expect(r.$<HTMLSelectElement>('[data-block="assumed"] .plan-note-form select').options[1]!.value).toBe('assumption:household');
    r.$<HTMLButtonElement>('[data-block="parked"] .plan-note-add').click();
    expect(r.$$('.plan-note-form')).toHaveLength(1);
    expect(r.$<HTMLSelectElement>('[data-block="parked"] .plan-note-form select').options[1]!.value).toBe(`idea:${pantry.ideas[0]!.key}`);
    // Pressed again, it closes.
    r.$<HTMLButtonElement>('[data-block="parked"] .plan-note-add').click();
    expect(r.$$('.plan-note-form')).toEqual([]);
    // In the tray, a note on one of them says which, in the latest version's words.
    const whole = { quote: null, occurrence: null, revision: 2 };
    const notes = [
      note('N1', { on: { part: 'idea', key: pantry.ideas[0]!.key, ...whole } }),
      note('N2', { on: { part: 'assumption', key: 'household', ...whole } }),
      note('N3', { on: { part: 'section', key: 'who', ...whole } }),
    ];
    r.part.update(r.view({ notes }));
    const heads = (): string[] => r.$$('.plan-notes .plan-note__head').map((head) => head.textContent ?? '');
    expect(heads()).toEqual([
      `To sendIdeas for later${pantry.ideas[0]!.text}`,
      `To sendWhat Margo assumed${pantry.assumptions[0]!.says}`,
      'To sendWho it is forthe whole part',
    ]);
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, assumptions: pantry.assumptions.filter((assumption) => assumption.key !== 'household') }), notes }));
    expect(heads()[1]).toBe('To sendWhat Margo assumedno longer in the latest version');
  });

  it('marks the open notes\' words in blue at the time each names, never a closed one\'s or on an earlier version, and a mark leads to its note in the tray under the Blueprint', async () => {
    const r = rig({ 1: revision(1) });
    const closed = { how: 'reply', key: null, revision: 2, reply: 'Kept.', at: 't' } as const;
    r.part.update(r.view({
      notes: [
        note('N1'),
        note('N2', { status: 'sent', on: { part: 'requirement', key: 'R2', quote: 'within a minute', occurrence: 1, revision: 2 } }),
        note('N3', { status: 'replied', closing: closed, on: { part: 'section', key: 'who', quote: 'two people', occurrence: 1, revision: 1 } }),
        note('N4', { on: { part: 'section', key: 'what', quote: null, occurrence: null, revision: 2 } }),
      ],
    }));
    const marks = r.$$('mark[data-note]');
    // N2's words are in her yellow, which is a control already: no button in it.
    expect(marks.map((mark) => [mark.dataset['note'], mark.textContent, mark.getAttribute('role'), mark.tabIndex])).toEqual([['N1', 'it', 'button', 0], ['N2', 'within a minute', null, -1]]);
    // The second time "it" shows; the text itself is unchanged.
    expect(marks[0]!.previousSibling?.textContent).toBe('You open it and ');
    expect(r.$('[data-block="done"] .plan-bp__md').textContent).toBe(pantry.sections.done);
    // Her yellow words keep their mark; the note's sits in them, and the one
    // control says both, by name and description.
    const yellow = marks[1]!.parentElement!;
    expect(yellow.dataset['assume']).toBe('sync-speed');
    expect(r.$$('[role="button"] [role="button"]')).toEqual([]);
    expect([yellow.getAttribute('role'), yellow.getAttribute('aria-label')]).toEqual(['button', 'within a minute: what Margo assumed, with your note on it']);
    expect(yellow.getAttribute('aria-describedby')!.split(' ').map((id) => document.getElementById(id)?.textContent)).toEqual([
      `Margo assumed: ${pantry.assumptions.find((assumption) => assumption.key === 'sync-speed')!.says}`, 'Your note, with Margo: Note N2.',
    ]);
    expect(document.getElementById(marks[0]!.getAttribute('aria-describedby')!)?.textContent).toBe('Your note, to send: Note N1.');
    const tray = r.$('.plan-notes');
    expect([tray.previousElementSibling?.className, r.$$('.plan-notes .plan-note').map((item) => item.dataset['note'])]).toEqual(['plan-bp__descs', ['N1', 'N2', 'N3', 'N4']]);
    marks[1]!.click();
    expect([document.activeElement, r.$$('#plan-bp-panel')]).toEqual([tray.querySelector('[data-note="N2"]'), []]);
    marks[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(document.activeElement).toBe(tray.querySelector('[data-note="N1"]'));
    // From the tray back to the words, lit for a moment.
    r.$<HTMLButtonElement>('.plan-notes [data-note="N1"] .plan-note__words').click();
    expect([document.activeElement, r.$('mark[data-note="N1"]').classList.contains('plan-note__mark--lit')]).toEqual([r.$('mark[data-note="N1"]'), true]);
    // A closed note's words are only quoted in the tray, with nothing to press.
    expect([r.$$('.plan-notes [data-note="N3"] .plan-note__words'), r.$('.plan-notes [data-note="N3"] .plan-note__head mark').textContent]).toEqual([[], 'two people']);
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect([r.$$('mark[data-note]'), r.$$('.plan-notes')]).toEqual([[], []]);
  });

  it('makes a note around her yellow words one control, named for all its words: her yellow keeps its own button, and no button is named for one piece', () => {
    const r = rig();
    r.part.update(r.view({ notes: [note('N1', { on: { part: 'section', key: 'who', quote: 'The two people who', occurrence: 1, revision: 2 } })] }));
    const pieces = r.$$('mark[data-note="N1"]');
    expect(pieces.map((piece) => [piece.textContent, piece.getAttribute('role'), piece.getAttribute('aria-label')])).toEqual([
      ['The ', 'button', 'The two people who'], ['two people', null, null], [' who', null, null],
    ]);
    const yellow = r.$('[data-block="who"] mark[data-assume]');
    expect([yellow.getAttribute('role'), yellow.getAttribute('aria-label'), yellow.textContent]).toEqual(['button', null, 'two people']);
  });

  it('brings the first note to send into view with the focus for Waiting on you, at the latest version, from an earlier one or What changed?; none to send, nothing', async () => {
    const r = rig({ 1: revision(1) });
    const notes = [note('N1', { status: 'sent' }), note('N2'), note('N3')];
    r.part.update(r.view({ notes }));
    expect(r.part.showNotes!()).toBe(true);
    expect(document.activeElement).toBe(r.$('.plan-notes [data-note="N2"]'));
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.$$('.plan-notes')).toEqual([]);
    expect(r.part.showNotes!()).toBe(true);
    expect([r.reading.at(-1), r.$<HTMLSelectElement>('#plan-bp-revision').value, document.activeElement]).toEqual(['latest', '2', r.$('.plan-notes [data-note="N2"]')]);
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.part.showNotes!()).toBe(true);
    expect([r.mount.querySelector('.plan-bp__compare'), r.reading.at(-1), document.activeElement]).toEqual([null, 'latest', r.$('.plan-notes [data-note="N2"]')]);
    r.part.update(r.view({ notes: [note('N1', { status: 'sent' })] }));
    const away = document.body.appendChild(document.createElement('button'));
    away.focus();
    expect([r.part.showNotes!(), document.activeElement]).toEqual([false, away]);
  });

  it('leads from what Margo closed a note with to it: the deck at the card, the assumption or the idea in the latest version, focused and lit; a card taken back is only named as gone', () => {
    const r = rig();
    const assumption = pantry.assumptions[0]!;
    const idea = pantry.ideas[0]!;
    const done = (id: string, how: 'card' | 'assumption' | 'idea', key: string): PlanNoteJson =>
      note(id, { status: 'done', sent: { at: 't', messageId: 1, revision: 2 }, closing: { how, key, revision: 2, reply: 'Seen to.', at: 't' } });
    const withdrawn: PlanViewQuestionJson = { ...answered, key: 'gone', status: 'withdrawn' };
    r.part.update(r.view({ questions: [answered, withdrawn], notes: [done('N1', 'card', answered.key), done('N2', 'assumption', assumption.key), done('N3', 'idea', idea.key), done('N4', 'card', 'gone')] }));
    const by = (id: string): HTMLElement => r.$(`.plan-notes [data-note="${id}"] .plan-note__by`);
    expect(['N1', 'N2', 'N3', 'N4'].map((id) => by(id).textContent)).toEqual([
      'The card: Where does the list live?', `The assumption: ${assumption.says}`, `The idea: ${idea.text}`, 'The card was taken back.',
    ]);
    by('N1').querySelector('button')!.click();
    expect(r.actions.openDeckAt.mock.calls).toEqual([[answered.key]]);
    by('N2').querySelector('button')!.click();
    const row = r.$(`.plan-bp__abtn[data-key="${assumption.key}"]`);
    expect([document.activeElement, row.classList.contains('plan-note__lit')]).toEqual([row, true]);
    by('N3').querySelector('button')!.click();
    const chip = r.$(`.plan-bp__idea[data-key="${idea.key}"]`);
    expect([document.activeElement, chip.classList.contains('plan-note__lit')]).toEqual([chip, true]);
    // Archived, the idea's star is disabled: its row takes the focus, as the assumption does.
    r.part.update(r.view({ plan: { ...plan, status: 'archived' }, questions: [answered, withdrawn], notes: [done('N2', 'assumption', assumption.key), done('N3', 'idea', idea.key)] }));
    r.$<HTMLElement>('#plan-notes-title').focus();
    by('N3').querySelector('button')!.click();
    const archived = r.$<HTMLButtonElement>(`.plan-bp__idea[data-key="${idea.key}"]`);
    expect([archived.disabled, document.activeElement, archived.classList.contains('plan-note__lit')]).toEqual([true, archived.closest('li'), true]);
  });

  it('offers Add a note for words selected in a section or a requirement, adds it on them at the time they show, and a click that ends a selection opens nothing', async () => {
    const r = rig();
    r.part.update(r.view());
    const done = r.$('[data-block="done"] .plan-bp__md p').firstChild as Text;
    await selectWords(done, done.data.indexOf('it already'), 2);
    const bar = document.querySelector<HTMLElement>('.plan-note-bar')!;
    expect(bar.hidden).toBe(false);
    bar.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    const form = r.$('[data-block="done"] .plan-note-form');
    expect(form.querySelector('.plan-note-form__on')?.textContent).toBe('On What done looks like: it');
    form.querySelector('textarea')!.value = 'Say what "it" is.';
    submit(form);
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Say what "it" is.', { part: 'section', key: 'done', quote: 'it', occurrence: 2, revision: 2 });
    // In a requirement, inside her yellow words: the form opens on that requirement.
    const yellow = r.$('mark[data-assume="sync-speed"]');
    await selectWords(yellow.firstChild as Text, 0, 6);
    yellow.click();
    expect(r.$$('#plan-bp-panel')).toEqual([]);
    bar.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    expect(r.$('li[data-id="R2"] .plan-note-form .plan-note-form__on').textContent).toBe('On Requirement R2: within');
    // No bar on an archived plan.
    r.part.update(r.view({ plan: { ...plan, status: 'archived' } }));
    await selectWords(r.$('[data-block="done"] .plan-bp__md p').firstChild as Text, 0, 3);
    expect(bar.hidden).toBe(true);
    // The part let go (another plan, or the page): the bar goes with it.
    r.part.dispose();
    expect(document.querySelector('.plan-note-bar')).toBeNull();
  });

  it('takes notes on the build plan like the rest: the whole of it or one heist, and words in its order or a heist, never GC\'s words beside them', async () => {
    const built = exampleDocument(PANTRY_AGREED);
    const r = rig();
    // An answer newer than this version holds Shared list: it wears "Waits on you".
    r.part.update(r.view({ blueprint: revision(2, built), questions: [{ ...answered, changedSinceBlueprint: true }] }));
    expect(r.$$('.plan-build__heist .plan-build__waits').map((chip) => chip.closest<HTMLElement>('.plan-build__heist')!.dataset['key'])).toEqual(['shared-list']);
    // The page's text is GC's (with the line break that ends a block), so
    // words found on one are found on the other, at the same time.
    expect(shownWalk(r.$('.plan-build__order')).text).toBe(`${notePartText(built, 'build', 'build')}\n`);
    for (const heist of r.$$('.plan-build__heist')) expect(shownWalk(heist).text).toBe(`${notePartText(built, 'heist', heist.dataset['key']!)}\n`);
    // Its own Add a note: the whole build plan, or which heist.
    r.$<HTMLButtonElement>('[data-block="build"] .plan-note-add').click();
    const pick = r.$<HTMLSelectElement>('[data-block="build"] .plan-note-form select');
    expect([...pick.options].map((option) => [option.value, option.textContent])).toEqual([
      ['', 'Choose one'],
      ['build:build', 'The whole build plan'],
      ...built.build!.heists.map((heist) => [`heist:${heist.key}`, heist.title]),
    ]);
    pick.value = 'heist:quick-add';
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Typing first.';
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Typing first.', { part: 'heist', key: 'quick-add', quote: null, occurrence: null, revision: 2 });
    // Words in a heist: the form opens in that heist.
    const goal = r.$('.plan-build__heist[data-key="quick-add"] .plan-build__goal p').firstChild as Text;
    await selectWords(goal, goal.data.indexOf('one scan'), 'one scan'.length);
    const bar = document.querySelector<HTMLElement>('.plan-note-bar')!;
    bar.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    const inHeist = r.$('.plan-build__heist[data-key="quick-add"] .plan-note-form');
    expect(inHeist.querySelector('.plan-note-form__on')?.textContent).toBe('On Build plan, “Quick add”: one scan');
    // The form inside the heist is not the heist's text.
    expect(shownWalk(r.$('.plan-build__heist[data-key="quick-add"]')).text).toBe(`${notePartText(built, 'heist', 'quick-add')}\n`);
    inHeist.querySelector('textarea')!.value = 'Or a photo.';
    submit(inHeist);
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Or a photo.', { part: 'heist', key: 'quick-add', quote: 'one scan', occurrence: 1, revision: 2 });
    // Words in the order are the build plan's, and the form opens under it.
    // "once Live updates is merged": a title in bold between two runs of words.
    const last = [...r.$('.plan-build__order .plan-build__line[data-lead="Last"]').childNodes].filter((node): node is Text => node instanceof Text);
    const before = last.find((node) => node.data.endsWith('once '))!;
    const after = last.find((node) => node.data.startsWith(' is merged'))!;
    await selectWords(before, before.data.indexOf('once'), 0, { node: after, at: ' is merged'.length });
    bar.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    expect(r.$('.plan-build__note + .plan-note-form .plan-note-form__on').textContent).toBe('On Build plan: once Live updates is merged');
    // GC's words beside a heist's are not its: no note on them, and the bar says so.
    r.$<HTMLButtonElement>('.plan-note-form__cancel').click();
    const covers = r.$('.plan-build__heist[data-key="quick-add"] .plan-build__covers').firstChild as Text;
    await selectWords(covers, 0, covers.data.length);
    expect([bar.hidden, bar.querySelector<HTMLElement>('.plan-note-bar__add')!.hidden, bar.querySelector('.plan-note-bar__reason')?.textContent]).toEqual([
      false, true, 'These are the page\'s own words, not Margo\'s. Select her words, or press Add a note by Build plan.',
    ]);
    // Its notes' words in blue, and the tray says which heist.
    const on = (part: string, key: string, quote: string | null): PlanNoteJson['on'] => ({ part: part as PlanNoteJson['on']['part'], key, quote, occurrence: quote === null ? null : 1, revision: 2 });
    r.part.update(r.view({ blueprint: revision(2, built), notes: [
      note('N1', { on: on('heist', 'quick-add', 'one scan') }),
      note('N2', { on: on('build', 'build', 'once Live updates is merged') }),
      note('N3', { on: on('heist', 'shared-list', null) }),
      note('N4', { on: on('build', 'build', null) }),
    ] }));
    // Words across a bold title are marked a piece at a time.
    const blue = new Map<string, string[]>();
    for (const mark of r.$$('mark[data-note]')) {
      const key = `${mark.dataset['note']} ${mark.closest<HTMLElement>('[data-note-part]')!.dataset['notePart']}`;
      blue.set(key, [...(blue.get(key) ?? []), mark.textContent ?? '']);
    }
    expect([...blue].map(([key, pieces]) => [key, pieces.join('')])).toEqual([
      ['N2 build', 'once Live updates is merged'],
      ['N1 heist', 'one scan'],
    ]);
    expect(r.$$('.plan-notes .plan-note__head').map((head) => head.textContent)).toEqual([
      'To sendBuild planQuick addone scan',
      'To sendBuild planonce Live updates is merged',
      'To sendBuild planShared list',
      'To sendBuild planthe whole part',
    ]);
  });

  it('keeps the note being written, its words and the focus, through a read that draws the page again', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$<HTMLButtonElement>('[data-block="what"] .plan-note-add').click();
    const input = r.$<HTMLTextAreaElement>('.plan-note-form textarea');
    input.value = 'Two lists, one per shop.';
    r.part.update(r.view({ notes: [note('N1')] }));
    expect([r.$('.plan-note-form textarea'), input.value, document.activeElement]).toEqual([input, 'Two lists, one per shop.', input]);
    // That read brought a note's words in blue.
    expect(r.$$('mark[data-note="N1"]')).toHaveLength(1);
    r.$<HTMLButtonElement>('.plan-note-form__cancel').click();
  });

  it('moves a note being written to Margo\'s new version: as it was, on the whole part once its words are gone, or to another part once its part is gone; pressing again adds it', async () => {
    const r = rig();
    r.part.update(r.view());
    // What the form says once it shows; null while it is hidden.
    const moved = (): string | null => { const line = r.$('.plan-note-form [role="status"]'); return line.hidden ? null : line.textContent; };
    // A whole section: still there.
    r.$<HTMLButtonElement>('[data-block="what"] .plan-note-add').click();
    const input = r.$<HTMLTextAreaElement>('.plan-note-form textarea');
    input.value = 'Two lists, one per shop.';
    r.part.update(r.view({ blueprint: revision(3) }));
    expect([moved(), input.value, document.activeElement]).toEqual(['Margo wrote version 3 while you were writing. Your note now goes on that version.', 'Two lists, one per shop.', input]);
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Two lists, one per shop.', { part: 'section', key: 'what', quote: null, occurrence: null, revision: 3 });
    // A version written as the note is added: GC refuses it, the words stay,
    // and once the page reads it, pressing again adds it there.
    r.$<HTMLButtonElement>('[data-block="what"] .plan-note-add').click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'One list.';
    r.actions.addNote.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'version 3 is not the latest version any more', 409));
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.$('.plan-note-form [role="alert"]').textContent).toBe('Margo wrote a new version just as you added this. Your words are kept: press Add to your notes again.');
    r.part.update(r.view({ blueprint: revision(4) }));
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('One list.', { part: 'section', key: 'what', quote: null, occurrence: null, revision: 4 });
    // Words in a requirement that the new version rewords: the whole requirement.
    const yellow = r.$('mark[data-assume="sync-speed"]');
    await selectWords(yellow.firstChild as Text, 0, 6);
    document.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Seconds.';
    const reworded = { ...pantry, requirements: pantry.requirements.map((requirement) => (requirement.id === 'R2' ? { ...requirement, text: 'A change made by one shows for the other at once.' } : requirement)) };
    r.part.update(r.view({ blueprint: revision(5, reworded) }));
    expect([moved(), r.$('li[data-id="R2"] .plan-note-form .plan-note-form__on').textContent]).toEqual([
      'Margo wrote version 5 while you were writing. The words you selected are no longer in Requirement R2, so your note now goes on the whole of it.',
      'On Requirement R2, the whole part',
    ]);
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Seconds.', { part: 'requirement', key: 'R2', quote: null, occurrence: null, revision: 5 });
    // An assumption the new version takes out: choose another, none chosen for the owner.
    r.$<HTMLButtonElement>('[data-block="assumed"] .plan-note-add').click();
    const pick = r.$<HTMLSelectElement>('[data-block="assumed"] .plan-note-form select');
    pick.value = 'assumption:household';
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Three of us.';
    r.part.update(r.view({ blueprint: revision(6, { ...reworded, assumptions: reworded.assumptions.filter((assumption) => assumption.key !== 'household') }) }));
    expect([r.$<HTMLSelectElement>('[data-block="assumed"] .plan-note-form select').value, r.$<HTMLTextAreaElement>('.plan-note-form textarea').value]).toEqual(['', 'Three of us.']);
    submit(r.$('.plan-note-form'));
    await settle();
    expect(r.$('.plan-note-form [role="alert"]').textContent).toBe('Choose which one your note is on first.');
    r.$<HTMLButtonElement>('.plan-note-form__cancel').click();
  });

  it('never chooses for the owner after a new version: the idea they chose, taken out, leaves nothing chosen even with one left, and the form names it', async () => {
    const r = rig();
    r.part.update(r.view());
    const [first, second] = [pantry.ideas[0]!, pantry.ideas[1]!];
    // What the form says once it shows; null while it is hidden.
    const moved = (): string | null => { const line = r.$('.plan-note-form [role="status"]'); return line.hidden ? null : line.textContent; };
    const pick = (): HTMLSelectElement => r.$<HTMLSelectElement>('[data-block="parked"] .plan-note-form select');
    r.$<HTMLButtonElement>('[data-block="parked"] .plan-note-add').click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Not yet.';
    // Nothing chosen: one left is still not chosen for them.
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, ideas: [first] }) }));
    expect([moved(), pick().value]).toEqual(['Margo wrote version 3 while you were writing. Your note now goes on that version.', '']);
    // Chosen and kept: it stays chosen.
    r.part.update(r.view({ blueprint: revision(4) }));
    pick().value = `idea:${second.key}`;
    r.part.update(r.view({ blueprint: revision(5, { ...pantry, ideas: [{ ...second, text: `${second.text} Or two.` }, first] }) }));
    expect(pick().value).toBe(`idea:${second.key}`);
    // Chosen and taken out, one left: nothing chosen, and the form names it.
    r.part.update(r.view({ blueprint: revision(6, { ...pantry, ideas: [first] }) }));
    expect([moved(), pick().value, r.$<HTMLTextAreaElement>('.plan-note-form textarea').value]).toEqual([
      `Margo wrote version 6 while you were writing. It no longer has “${second.text} Or two.” Your note can go on another one: choose which.`, '', 'Not yet.',
    ]);
    submit(r.$('.plan-note-form'));
    await settle();
    expect([r.actions.addNote.mock.calls, r.$('.plan-note-form [role="alert"]').textContent]).toEqual([[], 'Choose which one your note is on first.']);
    r.$<HTMLButtonElement>('.plan-note-form__cancel').click();
  });

  it('opens a draft again as the owner left it: nothing chosen stays nothing chosen with its notice, and the one they chose comes back', async () => {
    const r = rig();
    r.part.update(r.view());
    const [first, second] = [pantry.ideas[0]!, pantry.ideas[1]!];
    const form = (block: string): HTMLElement => r.$(`[data-block="${block}"] .plan-note-form`);
    const add = (block: string): HTMLButtonElement => r.$<HTMLButtonElement>(`[data-block="${block}"] .plan-note-add`);
    const notice = (block: string): string | null => {
      const line = form(block).querySelector<HTMLElement>('[role="status"]')!;
      return line.hidden ? null : line.textContent;
    };
    const pick = (block: string): HTMLSelectElement => form(block).querySelector('select')!;
    // The reviewer's steps: the idea the owner chose is taken out with the form open.
    add('parked').click();
    pick('parked').value = `idea:${second.key}`;
    form('parked').querySelector('textarea')!.value = 'Not yet.';
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, ideas: [first] }) }));
    const said = `Margo wrote version 3 while you were writing. It no longer has “${second.text}” Your note can go on another one: choose which.`;
    expect([notice('parked'), pick('parked').value]).toEqual([said, '']);
    // 1. The draft is left for another form.
    add('who').click();
    expect(r.$$('[data-block="parked"] .plan-note-form')).toEqual([]);
    // 2. Finish your note.
    expect(add('parked').textContent).toBe('Finish your note');
    add('parked').click();
    // 3. Still nothing chosen, the only idea left not chosen for them, and the notice as it was.
    expect([pick('parked').value, notice('parked'), form('parked').querySelector('textarea')!.value, document.activeElement === pick('parked')]).toEqual(['', said, 'Not yet.', true]);
    submit(form('parked'));
    await settle();
    expect([r.actions.addNote.mock.calls, form('parked').querySelector('[role="alert"]')!.textContent]).toEqual([[], 'Choose which one your note is on first.']);
    // The choice that was lost: R2, left and opened again, is still R2.
    add('requirements').click();
    pick('requirements').value = 'requirement:R2';
    form('requirements').querySelector('textarea')!.value = 'Even on a plane?';
    add('who').click();
    add('requirements').click();
    expect([pick('requirements').value, notice('requirements'), form('requirements').querySelector('textarea')!.value]).toEqual(['requirement:R2', null, 'Even on a plane?']);
    submit(form('requirements'));
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Even on a plane?', { part: 'requirement', key: 'R2', quote: null, occurrence: null, revision: 3 });
    // Drafts are kept for the page: the one left in the ideas goes with Cancel.
    add('parked').click();
    r.$<HTMLButtonElement>('[data-block="parked"] .plan-note-form__cancel').click();
    expect(add('parked').textContent).toBe('Add a note');
  });

  it('moves a note on one part that is gone under its title, with the words kept, and says what it no longer has', async () => {
    const built = exampleDocument(PANTRY_AGREED);
    const r = rig();
    r.part.update(r.view({ blueprint: revision(2, built) }));
    const goal = r.$('.plan-build__heist[data-key="quick-add"] .plan-build__goal p').firstChild as Text;
    await selectWords(goal, goal.data.indexOf('one scan'), 'one scan'.length);
    document.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Or a photo.';
    r.part.update(r.view({ blueprint: revision(3, { ...built, build: { ...built.build!, heists: built.build!.heists.filter((heist) => heist.key !== 'quick-add').map((heist) => ({ ...heist, after: heist.after.filter((key) => key !== 'quick-add') })) } }) }));
    const form = r.$('[data-block="build"] > .plan-note-form');
    expect([form.querySelector('[role="status"]')?.textContent, form.querySelector('select')?.value, form.querySelector('textarea')?.value]).toEqual([
      'Margo wrote version 3 while you were writing. It no longer has Build plan, “Quick add”. Your note can go on another one: choose which.', '', 'Or a photo.',
    ]);
    form.querySelector('select')!.value = 'build:build';
    submit(form);
    await settle();
    expect(r.actions.addNote).toHaveBeenLastCalledWith('Or a photo.', { part: 'build', key: 'build', quote: null, occurrence: null, revision: 3 });
  });

  it('draws no form on an earlier version or What changed?, and brings it back with its words on the latest', async () => {
    const r = rig({ 1: revision(1) });
    r.part.update(r.view());
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Our lodger too.';
    pickVersion(r, '#plan-bp-revision', '1');
    await settle();
    expect(r.$$('.plan-note-form')).toEqual([]);
    pickVersion(r, '#plan-bp-revision', '2');
    expect(r.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea').value).toBe('Our lodger too.');
    r.$<HTMLButtonElement>('.plan-note-form__cancel').click();
  });

  it('keeps a note being written when another form opens, per plan and part while the page is open: its Add a note reads Finish your note and brings the words back, after another plan too, on the same page or a new one', async () => {
    const r = rig();
    r.part.update(r.view());
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Our lodger too.';
    // Another form: the first is left as it is.
    const done = r.$('[data-block="done"] .plan-bp__md p').firstChild as Text;
    await selectWords(done, done.data.indexOf('it already'), 2);
    document.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    expect([r.$$('.plan-note-form').length, r.$('[data-block="who"] .plan-note-add').textContent, r.$('[data-block="who"] .plan-note-add').getAttribute('aria-label')]).toEqual([
      1, 'Finish your note', 'Finish your note on Who it is for',
    ]);
    r.$<HTMLTextAreaElement>('.plan-note-form textarea').value = 'Say what it is.';
    r.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    expect([r.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea').value, document.activeElement]).toEqual(['Our lodger too.', r.$('[data-block="who"] .plan-note-form textarea')]);
    // The words on "it" were left in turn, and come back with the same words selected.
    await selectWords(r.$('[data-block="done"] .plan-bp__md p').firstChild as Text, done.data.indexOf('it already'), 2);
    document.querySelector<HTMLButtonElement>('.plan-note-bar__add')!.click();
    expect(r.$<HTMLTextAreaElement>('[data-block="done"] .plan-note-form textarea').value).toBe('Say what it is.');
    // Another plan on the same page: no form of this one shows on it, and
    // back on this one the note waits as a draft.
    r.part.update(r.view({ plan: { ...plan, id: 'plan-ba9876543210' } }));
    expect([r.$$('.plan-note-form').length, r.$('[data-block="done"] .plan-note-add').textContent]).toEqual([0, 'Add a note']);
    r.part.update(r.view());
    expect([r.$$('.plan-note-form').length, r.$('[data-block="done"] .plan-note-add').textContent]).toEqual([0, 'Finish your note']);
    // Another plan, then this one again: still there.
    r.part.dispose();
    const other = rig();
    other.part.update(other.view({ plan: { ...plan, id: 'plan-ba9876543210' } }));
    expect(other.$('[data-block="who"] .plan-note-add').textContent).toBe('Add a note');
    other.part.dispose();
    const again = rig();
    again.part.update(again.view());
    expect(again.$('[data-block="who"] .plan-note-add').textContent).toBe('Finish your note');
    again.$<HTMLButtonElement>('[data-block="who"] .plan-note-add').click();
    expect(again.$<HTMLTextAreaElement>('[data-block="who"] .plan-note-form textarea').value).toBe('Our lodger too.');
    // Cancel drops a note's words; an added note is no draft.
    again.$<HTMLButtonElement>('.plan-note-form__cancel').click();
    again.$<HTMLButtonElement>('[data-block="done"] .plan-note-add').click();
    expect(again.$<HTMLTextAreaElement>('.plan-note-form textarea').value).toBe('Say what it is.');
    submit(again.$('.plan-note-form'));
    await settle();
    expect(again.$$('.plan-note-add').map((add) => add.textContent)).not.toContain('Finish your note');
  });

  it('says in the bar why words in a list, the decisions or across two parts take no note', async () => {
    const r = rig();
    r.part.update(r.view({ questions: [answered] }));
    const bar = (): [boolean, string | null | undefined] => [document.querySelector<HTMLElement>('.plan-note-bar__add')!.hidden, document.querySelector('.plan-note-bar__reason')?.textContent];
    const walker = document.createTreeWalker(r.$('[data-block="assumed"] ul'), NodeFilter.SHOW_TEXT);
    let words = walker.nextNode() as Text;
    while (words.data.trim().length < 4) words = walker.nextNode() as Text;
    await selectWords(words, 0, 4);
    expect(bar()).toEqual([true, 'Words here take a note through Add a note by What Margo assumed: choose the assumption there.']);
    const who = r.$('[data-block="who"] .plan-bp__md p').firstChild as Text;
    const done = r.$('[data-block="done"] .plan-bp__md p').firstChild as Text;
    await selectWords(who, 0, 2, { node: done, at: 3 });
    expect(bar()).toEqual([true, 'These words are in two parts. Select words in one part, or press its Add a note.']);
  });

  it('offers Research this on an assumption\'s panel and for selected words, with only the part, words and version', async () => {
    const r = rig();
    const research = vi.fn();
    (r.actions as unknown as { research: typeof research }).research = research;
    r.part.update(r.view());
    r.$('.plan-bp__abtn[data-key="household"]').click();
    const button = r.$<HTMLButtonElement>('.plan-bp__researchbtn');
    expect(button.textContent).toBe('Research this');
    button.click();
    expect(research).toHaveBeenLastCalledWith({
      part: 'assumption', key: 'household', quote: null, occurrence: null, revision: 2, subject: says('household'),
    });
    // Selected words carry the words and which time they show.
    const done = r.$('[data-block="done"] .plan-bp__md p').firstChild as Text;
    await selectWords(done, done.data.indexOf('it already'), 2);
    const bar = document.querySelector<HTMLElement>('.plan-note-bar')!;
    bar.querySelector<HTMLButtonElement>('.plan-note-bar__research')!.click();
    expect(research).toHaveBeenLastCalledWith({
      part: 'section', key: 'done', quote: 'it', occurrence: 2, revision: 2, subject: 'it',
    });
  });

  it('sends the tray, changes, takes back and reopens notes through the page\'s actions', async () => {
    const r = rig();
    const closed = { how: 'version', key: null, revision: 2, reply: 'Seconds now.', at: 't' } as const;
    r.part.update(r.view({ notes: [note('N1'), note('N2', { status: 'done', closing: closed })] }));
    const button = (label: string): HTMLButtonElement => [...r.$$('.plan-notes button')].find((candidate) => candidate.textContent === label) as HTMLButtonElement;
    button('Send your note to Margo').click();
    await settle();
    button('Take back').click();
    await settle();
    button('Reopen').click();
    await settle();
    expect([r.actions.sendNotes.mock.calls, r.actions.withdrawNote.mock.calls, r.actions.reopenNote.mock.calls]).toEqual([[[]], [['N1']], [['N2']]]);
    expect(r.$('.plan-notes [data-note="N2"] .plan-note__closing').textContent).toBe('Changed in version 2: Seconds now.');
  });
});


describe('the Blueprint page in chapters (owner ruling 2026-12-19, look C)', () => {
  it('puts the version picker and What changed? in the bar the page gives, answers them there, and clears it when it goes', async () => {
    const bar = document.createElement('span');
    document.body.append(bar);
    const r = rig({ 1: revision(1, { ...pantry, sections: { ...pantry.sections, what: 'The first draft.' } }) }, { bar });
    r.part.update(r.view());
    expect(r.mount.querySelector('#plan-bp-revision, .plan-bp__comparebtn')).toBeNull();
    const compare = (): HTMLButtonElement => bar.querySelector<HTMLButtonElement>('.plan-bp__comparebtn')!;
    expect(compare().textContent).toBe('What changed?');
    // What changed? from the bar opens the comparison in the sections, the
    // focus on its picker there; closed, the focus is back on the button.
    compare().focus();
    compare().click();
    expect(r.mount.querySelector('.plan-bp__compare')).not.toBeNull();
    expect([compare().getAttribute('aria-pressed'), document.activeElement]).toEqual(['true', r.$('[data-focus="against"]')]);
    compare().click();
    expect(r.mount.querySelector('.plan-bp__compare')).toBeNull();
    expect(document.activeElement).toBe(compare());
    const select = bar.querySelector<HTMLSelectElement>('#plan-bp-revision')!;
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.actions.revision).toHaveBeenCalledWith(1);
    expect(r.$('.plan-bp__older').textContent).toContain('You\'re reading version 1 of 2');
    expect(r.$('[data-block="what"]').textContent).toContain('The first draft.');
    r.part.dispose();
    expect(bar.childElementCount).toBe(0);
  });

  it('tells the page the spot a link brings into view before it takes the focus, so its chapter is open first', () => {
    const revealed: string[] = [];
    let focusedFirst = false;
    const r = rig({}, {
      reveal: (target) => {
        revealed.push(target.className.split(' ')[0]! + (target.dataset['id'] ?? target.dataset['key'] ?? target.dataset['assume'] ?? ''));
        focusedFirst ||= document.activeElement === target;
      },
    });
    r.part.update(r.view());
    expect(r.part.showRequirement?.('R2')).toBe(true);
    expect(document.activeElement).toBe(r.$('.plan-bp__req[data-id="R2"]'));
    expect(r.part.showAssumption?.('household')).toBe(true);
    expect(revealed).toEqual(['plan-bp__reqR2', 'plan-bp__arowhousehold']);
    expect(focusedFirst).toBe(false);
    // From What Margo assumed, the place in "Where it shows" leads to her
    // words in the text, the panel left open.
    const place = r.$<HTMLButtonElement>('#plan-bp-panel .plan-bp__where-go');
    expect([place.textContent, r.$('#plan-bp-panel .plan-bp__where').textContent]).toEqual(['“Who it is for”', 'Where it shows, in “Who it is for”: The two people who share a kitchen, each on their own phone.']);
    place.click();
    expect(revealed.at(-1)).toBe('plan-bp__assumehousehold');
    expect(document.activeElement).toBe(r.$('[data-block="who"] mark[data-assume="household"]'));
    expect(r.mount.querySelector('#plan-bp-panel')).not.toBeNull();
    // Opened from the words themselves, the place is only words.
    r.$<HTMLElement>('[data-block="who"] mark[data-assume="household"]').click();
    expect(r.mount.querySelector('#plan-bp-panel .plan-bp__where-go')).toBeNull();
    expect(r.$('#plan-bp-panel .plan-bp__where-on').textContent).toBe('Where it shows, in “Who it is for”: ');
  });

  it('shows an answer in Decisions for the build plan\'s "See your answer", lit and focused', () => {
    const revealed: HTMLElement[] = [];
    const r = rig({}, { reveal: (target) => revealed.push(target) });
    r.part.update(r.view({ questions: [answered] }));
    expect(r.part.showDecision?.('data-storage')).toBe(true);
    const row = r.$('[data-block="decisions"] .plan-bp__dec[data-key="data-storage"]');
    expect([revealed, document.activeElement]).toEqual([[row], row]);
    expect(r.part.showDecision?.('no-such-card')).toBe(false);
  });

  it('keeps the focus on a requirement or a decision a link focused through a read that draws them again', () => {
    const r = rig();
    r.part.update(r.view({ questions: [answered] }));
    expect(r.part.showRequirement?.('R2')).toBe(true);
    const before = r.$('.plan-bp__req[data-id="R2"]');
    // A read the plan's stream asked for brings a note from another tab:
    // the sections are drawn again.
    const noted = (id: string): PlanNoteJson => ({
      id, from: 'owner', finding: null, research: null, text: `Note ${id}.`, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
      on: { part: 'section', key: 'who', quote: 'The two people who', occurrence: 1, revision: 2 },
    });
    r.part.update(r.view({ questions: [answered], notes: [noted('N1')] }));
    const req = r.$('.plan-bp__req[data-id="R2"]');
    expect([req === before, document.activeElement === req, req.getAttribute('tabindex')]).toEqual([false, true, '-1']);
    expect(r.part.showDecision?.('data-storage')).toBe(true);
    r.part.update(r.view({ questions: [answered], notes: [noted('N1'), noted('N2')] }));
    const dec = r.$('[data-block="decisions"] .plan-bp__dec[data-key="data-storage"]');
    expect([document.activeElement === dec, dec.getAttribute('tabindex')]).toEqual([true, '-1']);
    // A row no link focused is not in the tab order, and takes no tabindex.
    expect(r.$('.plan-bp__req[data-id="R1"]').hasAttribute('tabindex')).toBe(false);
  });

  it('lists in Decisions how each was decided, a board with its way back to it, as the old Decided list did', () => {
    const r = rig();
    const board: PlanViewQuestionJson = {
      ...answered, key: 'board-layout', seq: 2, note: null, answeredBy: 'planner',
      card: { ...answered.card, question: 'How should the pantry look?', board: { releases: ['shared-list'] } } as PlanViewQuestionJson['card'],
    };
    r.part.update(r.view({ questions: [answered, board] }));
    const rows = r.$$('[data-block="decisions"] .plan-bp__dec');
    expect(rows.map((row) => row.querySelector('.plan-bp__dec-body')!.textContent)).toEqual([
      'Where does the list live?A shared accountWe both shop.',
      'How should the pantry look?A shared accountMargo recorded it from what you saidOpen board',
    ]);
    const open = rows[1]!.querySelector<HTMLButtonElement>('.plan-bp__dec-board')!;
    expect(open.getAttribute('aria-label')).toBe('Open the board: How should the pantry look?');
    open.click();
    expect(r.actions.openDeckAt).toHaveBeenCalledWith('board-layout');
  });
});

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { PlanClientError, type PlanBlueprintJson, type PlanMarkJson, type PlanRecordJson, type PlanViewQuestionJson } from '../lib/plan-client.js';
import {
  BLUEPRINT_SHOWN_EVENT,
  blueprintPaneTitle,
  blueprintSections,
  markQuotes,
  type BlueprintActions,
  type BlueprintPartHandle,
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
  view(input?: Partial<Omit<BlueprintView, 'actions'>>): BlueprintView;
  $<T extends Element = HTMLElement>(selector: string): T;
  $$(selector: string): HTMLElement[];
}

/** The part in a mount, with actions that record what they were asked and
 * revisions 1.. read as `older` says. */
function rig(older: Readonly<Record<number, PlanBlueprintJson>> = {}): Rig {
  const host = document.createElement('div');
  const mount = document.createElement('div');
  host.append(mount);
  document.body.append(host);
  const shown: (number | null)[] = [];
  host.addEventListener(BLUEPRINT_SHOWN_EVENT, (event) => shown.push((event as CustomEvent<number | null>).detail));
  const actions = {
    keep: vi.fn(async () => undefined),
    star: vi.fn(async () => undefined),
    say: vi.fn(async () => undefined),
    revisions: vi.fn(async () => []),
    revision: vi.fn(async (n: number) => {
      const found = older[n];
      if (found === undefined) throw new PlanClientError('blueprint_not_found', `this plan has no Blueprint revision ${n}`, 404);
      return found;
    }),
    openDeckAt: vi.fn(),
  };
  const part = blueprintSections(mount);
  return {
    mount,
    part,
    actions,
    shown,
    view: (input = {}) => ({ plan, blueprint: revision(2), questions: [], marks: [], ...input, actions: actions as unknown as BlueprintActions }),
    $: <T extends Element = HTMLElement>(selector: string) => {
      const found = mount.querySelector<T>(selector);
      if (found === null) throw new Error(`nothing matches ${selector}`);
      return found;
    },
    $$: (selector: string) => [...mount.querySelectorAll<HTMLElement>(selector)],
  };
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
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
      'What this is', 'Who it is for', 'What done looks like', 'In and out', 'Requirements', 'How it is built', 'Decisions', 'Assumed', 'Parked',
    ]);
    // Markdown inside a section, drawn.
    expect(r.$('[data-block="scope"] strong').textContent).toBe('In:');
    expect(r.$$('.plan-bp__req').map((item) => [item.dataset['id'], item.querySelector('.plan-bp__rid')!.textContent, item.classList.contains('plan-bp__req--dropped')]))
      .toEqual([['R1', 'R1', false], ['R2', 'R2', false], ['R3', 'R3', true], ['R4', 'R4', false]]);
    expect(r.$('.plan-bp__req[data-id="R3"]').textContent).toBe(`R3 ${pantry.requirements[2]!.text} dropped`);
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
      ['sync-speed', `${says('sync-speed')}✓ kept by you`],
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
    // "two three" crosses a line; "tsfour" would join the label to the code.
    expect(markQuotes(root, [{ key: 'a', quote: 'two three' }, { key: 'b', quote: 'tsfour' }, { key: 'c', quote: 'four' }, { key: 'd', quote: 'two' }], (mark, key) => found.push(`${key}:${mark.textContent}`))).toBe(2);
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
    expect(r.$('.plan-bp__where').textContent).toBe('It rests on Who it is for: The two people who share a kitchen, each on their own phone.');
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
    expect(r.$('#plan-bp-panel .plan-bp__status').textContent).toBe('Kept. Nothing is sent to her now.');
    expect(r.$('#plan-bp-count').textContent).toBe('5 made by Margo · 1 kept by you');
    expect(r.$('mark[data-assume="household"]').classList.contains('plan-bp__assume--kept')).toBe(true);
  });

  it('says so when she reworded it since, and closes with Escape back on the words it was opened from', async () => {
    const r = rig();
    r.part.update(r.view());
    r.actions.keep.mockRejectedValueOnce(new PlanClientError('blueprint_changed', 'the planner changed it since', 409));
    r.$('.plan-bp__abtn[data-key="newest-wins"]').click();
    expect(r.$('#plan-bp-panel').parentElement!.dataset['key']).toBe('newest-wins');
    expect(r.$('.plan-bp__where').textContent).toBe('It is not in the text: Margo noted it only under Assumed.');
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
    const r = rig({ 1: older });
    // One revision: no picker.
    r.part.update(r.view({ blueprint: revision(1), plan: { ...plan, blueprintRevision: 1 } }));
    expect(r.mount.querySelector('#plan-bp-revision')).toBeNull();
    r.part.update(r.view());
    const select = r.$<HTMLSelectElement>('#plan-bp-revision');
    expect([...select.options].map((option) => [option.value, option.textContent, option.selected])).toEqual([['2', '2 · latest', true], ['1', '1', false]]);
    select.value = '1';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    expect(r.$('.plan-bp__reading').textContent).toBe('Reading revision 1…');
    await settle();
    expect(r.actions.revision).toHaveBeenCalledWith(1);
    expect(r.$('.plan-bp__older').textContent).toContain('Revision 1 of 2, written ');
    expect(r.$('[data-block="what"]').textContent).toContain('The first draft.');
    expect(r.shown).toEqual([1]);
    // To read only: no Keep, no stars.
    r.$('.plan-bp__abtn[data-key="household"]').click();
    expect(r.mount.querySelector('.plan-bp__keepbtn')).toBeNull();
    expect(r.$('#plan-bp-panel').textContent).toContain('This is an earlier revision, to read.');
    expect(r.$$('.plan-bp__idea').every((chip) => (chip as HTMLButtonElement).disabled)).toBe(true);
    // A read of the plan keeps it there; a revision already read is not read again.
    r.part.update(r.view({ marks: [starred('recipes')] }));
    expect(r.$('.plan-bp__older').textContent).toContain('Revision 1 of 2');
    r.$('.plan-bp__back').click();
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
    expect(r.$<HTMLSelectElement>('#plan-bp-revision').value).toBe('2');
    expect(r.shown).toEqual([1, null]);
    select.value = '1';
    r.$<HTMLSelectElement>('#plan-bp-revision').value = '1';
    r.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.actions.revision).toHaveBeenCalledTimes(1);
    // One that cannot be read says so, and the latest stays.
    r.part.update(r.view({ blueprint: revision(3) }));
    expect(r.$('.plan-bp__older').textContent).toContain('Revision 1 of 3');
    r.$<HTMLSelectElement>('#plan-bp-revision').value = '2';
    r.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.$('.plan-bp__barstatus').textContent).toBe('Could not read revision 2: this plan has no Blueprint revision 2');
    expect(r.mount.querySelector('.plan-bp__older')).toBeNull();
    expect(r.shown).toEqual([1, null, 1, 2, null]);
  });

  it('compares the revision shown with the one before it or any earlier one, word by word, and follows a new revision', async () => {
    const one = revision(1, { ...pantry, sections: { ...pantry.sections, who: 'The two people who share a kitchen, each on one phone.' }, requirements: pantry.requirements.slice(0, 3) });
    const r = rig({ 1: one, 2: revision(2) });
    r.part.update(r.view());
    r.$('.plan-bp__comparebtn').click();
    await settle();
    expect(r.$('.plan-bp__comparebtn').getAttribute('aria-pressed')).toBe('true');
    expect(r.$('.plan-bp__against').textContent).toMatch(/^Revision 2 against /u);
    expect(r.$('.plan-bp__csum').textContent).toBe('1 section changed · R4 added');
    expect(r.$('.plan-bp__creq[data-id="R4"]').textContent).toBe(`R4 added ${pantry.requirements[3]!.text}`);
    const who = r.$('.plan-bp__cpart[data-section="Who it is for"]');
    expect(who.querySelector('.plan-bp__cchip')!.textContent).toBe('Small edit');
    expect([...who.querySelectorAll('del')].map((node) => node.textContent)).toEqual(['one']);
    expect([...who.querySelectorAll('ins')].map((node) => node.textContent)).toEqual(['their own']);
    expect(who.querySelector('.plan-bp__diff')!.textContent).toBe('The two people who share a kitchen, each on onetheir own phone.');
    expect(r.$('.plan-bp__same').textContent).toContain('The same in both: How it works, What this is,');
    // Margo writes revision 3 while it is up: it compares the new one,
    // against the revision the owner set it against.
    r.part.update(r.view({ blueprint: revision(3, { ...pantry, sections: { ...pantry.sections, done: 'Nobody buys a double, ever.' } }) }));
    await settle();
    expect(r.$('.plan-bp__against').textContent).toMatch(/^Revision 3 against /u);
    expect([...r.$<HTMLSelectElement>('#plan-bp-against').options].map((option) => [option.value, option.selected])).toEqual([['2', false], ['1', true]]);
    expect(r.$('.plan-bp__csum').textContent).toBe('2 sections changed · R4 added');
    // Against any earlier one.
    r.$<HTMLSelectElement>('#plan-bp-against').value = '2';
    r.$('#plan-bp-against').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.$('.plan-bp__csum').textContent).toBe('1 section changed');
    expect(r.$('.plan-bp__cpart[data-section="What done looks like"] .plan-bp__cchip').textContent).toBe('rewritten');
    expect(r.$$('.plan-bp__cpart[data-section="What done looks like"] .plan-bp__side > .lbl').map((label) => label.textContent)).toEqual(['Before', 'After']);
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
    expect(r.$('.plan-bp__compare').textContent).toContain('Revision 1 was written before the Blueprint had numbered requirements, so the two are compared as text.');
    expect(r.mount.querySelector('.plan-bp__creqs')).toBeNull();
    expect(r.$('.plan-bp__cpart[data-section="Requirements"] .plan-bp__cchip').textContent).toBe('new');
    expect(r.$('.plan-bp__cpart[data-section="Opening"] .plan-bp__cchip').textContent).toBe('taken out');
    r.$('.plan-bp__cdone').click();
    r.$<HTMLSelectElement>('#plan-bp-revision').value = '1';
    r.$('#plan-bp-revision').dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(r.$('.plan-doc__md .md-h1').textContent).toBe('Pantry Pal');
    expect(r.mount.querySelector('.plan-bp__block')).toBeNull();
  });

  it('names the revision shown in the pane\'s heading', () => {
    expect(blueprintPaneTitle(null, null)).toBe('Blueprint');
    expect(blueprintPaneTitle(3, null)).toBe('Blueprint · revision 3');
    expect(blueprintPaneTitle(3, 3)).toBe('Blueprint · revision 3');
    expect(blueprintPaneTitle(3, 1)).toBe('Blueprint · revision 1 of 3');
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

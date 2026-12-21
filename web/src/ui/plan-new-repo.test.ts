// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseBlueprintDocument, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { PANTRY_AGREED, pantryPalNewRepoDocument } from '../../mock/plan-examples.js';
import { approveWait } from '../lib/plan-waves.js';
import { blockedTicks, buildFactsOf, heldHeists } from '../../../src/plans/build-rules.js';
import { hostLabel, newRepoWait, ownerLabel, repoChoice, stepStates } from '../lib/plan-new-repo.js';
import {
  PlanClientError,
  type PlanBuildApprovedJson,
  type PlanBuildApproveInput,
  type PlanBuildJson,
  type PlanNewRepositoryJson,
  type PlanRecordJson,
  type PlanRepoCheckJson,
  type PlanViewQuestionJson,
} from '../lib/plan-client.js';
import type { BlueprintView } from './plan-blueprint.js';
import { wavesPart } from './plan-waves.js';

/**
 * A plan without a repository on the Plan page (#693 phase 3): Approve names
 * the repository GC creates, says in GC's words where and as whom, waits
 * while the name can't be used, shows each step while GC works, and after a
 * try that failed offers Try again and Use another name.
 */

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const plan: PlanRecordJson = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 3, createdAt: 't', updatedAt: 't' };
const doc: BlueprintDocument = parseBlueprintDocument(pantryPalNewRepoDocument(), { previous: null, cards: PANTRY_AGREED.cards, setUpFirst: true });
const KEYS = doc.build!.heists.map((heist) => heist.key);

function card(key: string): PlanViewQuestionJson {
  return {
    planId: plan.id, key, seq: key.length, status: 'answered', cardRevision: 1,
    card: { kind: 'open', question: key, context: 'c', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null },
    answer: { kind: 'your-call' }, note: null, answeredBy: 'owner', askedAt: 't', answeredAt: 't', parkedAt: null, changedSinceBlueprint: false,
  };
}

const fresh: PlanNewRepositoryJson = { suggested: 'pantry-pal', creating: null, failure: null, created: null };

function buildView(repository: PlanNewRepositoryJson = fresh): PlanBuildJson {
  return {
    planId: plan.id, revision: 3, shape: 'agreed', sha256: 'a'.repeat(64), repo: null, holds: [], limits: [],
    heists: doc.build!.heists.map((heist) => ({ key: heist.key, title: heist.title, handover: 'new', entry: null, base: null, changes: [], moves: [] })),
    dropped: [], blueprintFile: { path: '.gru-command/plans/pantry-pal-01234567.md', current: false }, approvals: [], mergedBy: 'owner', notesWaiting: [], newRepository: repository,
  };
}

function check(name: string, ready = true, words = `GC will create a private repository, ${name}, on GitHub as mona, when you approve.`): PlanRepoCheckJson {
  return { name, host: 'github.com', kind: 'github', account: 'mona', hosts: [{ host: 'github.com', kind: 'github', account: 'mona', problem: null }], ready, words };
}

/** The choices on GitHub for an owner with two organisations (#805), as GC
 * lists them: the account first, then by name. */
const OWNERS = [
  { owner: 'mona', kind: 'account' as const }, { owner: 'octo-org', kind: 'organisation' as const }, { owner: 'solarity-services', kind: 'organisation' as const },
];

/** GC's own sentences (src/plans/new-repo.ts), word for word, so the page
 * is tested with what GC says. */
const GC = {
  /** `organisationsOf`: the sign-in can't read the organisations. */
  hidden: "GC can't see your organisations on GitHub: gh's sign-in may not read them. To create the repository in one of them, run `gh auth refresh -h github.com -s read:org`, then check again.",
  /** `organisationsOf`: the host didn't list them just now. */
  unlisted: "GitHub didn't list your organisations just now, so GC offers only mona's own account: check again to see them.",
  /** `listNotes`: GitHub left out organisations that require single sign-on. */
  sso: "GitHub left out organisations that require single sign-on, since gh's sign-in isn't authorised for them: for each, sign in at https://github.com/orgs/<organisation>/sso, then run `gh auth refresh -h github.com` and check again.",
  /** `listNotes`: GC read only the first page. */
  cut: 'GC read only the first 100 of your organisations on GitHub, so one you belong to may be missing from the list.',
  /** `organisationProblem`: an invitation not accepted yet. */
  invited: "mona is invited to octo-org on GitHub but hasn't joined yet, so GC can't create repositories there: accept the invitation (https://github.com/orgs/octo-org/invitation), then check again.",
  /** `organisationProblem`: members may not create private repositories. */
  ownersOnly: "octo-org lets only its owners create private repositories on GitHub, and mona is a member: ask an owner of octo-org to allow members to create them (octo-org's Settings, under Member privileges), or choose another owner, then check again.",
  /** `ownerRefusal`: an owner GC does not offer. */
  refused: (owner: string): string => `GC doesn't create repositories under ${owner} on GitHub: choose one of the owners it offers.`,
};

/** GC's check as a GC with #805 answers it (contract A1, A2): under the
 * owner asked, else the one GC remembers for that name (its marker's owner,
 * from a test's `remembered`), else the account; `owner` null when it
 * refuses the owner asked. */
function owned(name: string, asked: string | null, owners: PlanRepoCheckJson['owners'] = OWNERS, ownersNote: string | null = null, remembered: Readonly<Record<string, string>> = {}): PlanRepoCheckJson {
  const account = owners!.find((choice) => choice.kind === 'account')!.owner;
  const under = asked ?? remembered[name] ?? account;
  if (!owners!.some((choice) => choice.owner === under)) return { ...check(name, false, GC.refused(under)), owner: null, owners, ownersNote };
  const words = under === 'mona' ? `GC will create a private repository, ${name}, on GitHub as mona, when you approve.` : `GC will create a private repository, ${name}, on GitHub under ${under}, as mona, when you approve.`;
  return { ...check(name, true, words), owner: under, owners, ownersNote };
}

function rig(checks: (name: string, host: string | null, owner: string | null) => Promise<PlanRepoCheckJson> = async (name) => check(name)) {
  const mount = document.createElement('section');
  document.body.append(mount);
  const actions = {
    keep: vi.fn(async () => undefined), star: vi.fn(async () => undefined), say: vi.fn(async () => undefined),
    addNote: vi.fn(async () => undefined), changeNote: vi.fn(async () => undefined), withdrawNote: vi.fn(async () => undefined),
    sendNotes: vi.fn(async () => undefined), reopenNote: vi.fn(async () => undefined),
    revisions: vi.fn(async () => []), revision: vi.fn(async () => { throw new Error('not read here'); }), openDeckAt: vi.fn(),
    approveBuild: vi.fn(async (input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson> => ({
      approval: { approvalId: 'v3-1', planId: plan.id, revision: 3, sha256: input.sha256, selected: input.selected, moved: [], cancelled: [], blueprintFile: true, repo: input.repository?.name ?? 'pantry-pal', after: null, approvedAt: 't' },
      handedOver: input.selected.map((key, index) => ({ key, title: key, entryId: `e${index}`, state: 'queued' })),
      cancelled: [], again: false, words: 'Approved.',
    })),
    checkRepository: vi.fn(checks),
  };
  const part = wavesPart(mount);
  let last: BlueprintView = {
    plan, blueprint: { planId: plan.id, revision: 3, createdAt: 't', format: 2, document: doc }, questions: [card('data-storage'), card('sign-in')],
    marks: [], notes: [], actions, build: buildView(), turn: 'idle', showStep: vi.fn(() => true),
  };
  return {
    mount, actions,
    draw(input: Partial<BlueprintView> = {}): void {
      last = { ...last, ...input };
      part.update(last);
    },
    $: <T extends HTMLElement = HTMLElement>(selector: string): T => mount.querySelector<T>(selector)!,
    settle: async (): Promise<void> => { for (let i = 0; i < 6; i += 1) await Promise.resolve(); },
  };
}

describe('the repository GC creates, before the press', () => {
  it('names GC\'s suggestion, checks it, and says in GC\'s words where and as whom', async () => {
    const r = rig();
    r.draw();
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenCalledWith('pantry-pal', null, null);
    expect(r.$<HTMLInputElement>('#plan-new-repo-name').value).toBe('pantry-pal');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    // One host: nothing to pick. No steps before the press.
    expect(r.$('#plan-new-repo-host').hidden).toBe(true);
    expect(r.$('.plan-new-repo__steps').hidden).toBe(true);
    // Approve can go: every heist ticked, the set-up first, in the new repository.
    expect(r.$('.plan-waves__why-wait').textContent).toBe('');
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBeNull();
    expect(r.$('.plan-waves__sentence').textContent).toContain('pantry-pal');
    expect(r.$('.plan-waves__card[data-key="set-up"] .plan-waves__goal').textContent).toBe(doc.build!.heists[0]!.goal);
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ selected: KEYS, repository: { name: 'pantry-pal', host: 'github.com' } }));
  });

  it('waits, in GC\'s words, while the name can\'t be used; a name typed is checked once the owner pauses', async () => {
    vi.useFakeTimers();
    const r = rig(async (name) => (name === 'taken' ? check(name, false, 'taken is taken on GitHub (mona/taken). Choose another name.') : check(name)));
    r.draw();
    await vi.runAllTimersAsync();
    const input = r.$<HTMLInputElement>('#plan-new-repo-name');
    input.focus();
    input.value = 'taken';
    input.dispatchEvent(new Event('input'));
    expect(r.$('.plan-waves__why-wait').textContent).toBe('Waiting for GC to check the name.');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('Checking the name…');
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBe('true');
    expect(r.actions.checkRepository).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('taken', 'github.com', null);
    // GC's words once, under the name; Approve points there.
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('taken is taken on GitHub (mona/taken). Choose another name.');
    expect(r.$('.plan-waves__why-wait').textContent).toBe('Waiting for a name GC can use: see under the name.');
    expect(r.$('#plan-new-repo-sentence').dataset['tone']).toBe('stop');
    // The field kept the focus through Approve's redraw.
    expect(document.activeElement).toBe(r.$('#plan-new-repo-name'));
    r.$('.plan-waves__go').click();
    expect(r.actions.approveBuild).not.toHaveBeenCalled();
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.$('.plan-waves__why-wait').textContent).toBe('Name the new repository first.');
  });

  it('lets the owner pick the host when GC could use several, and says so as GC answers for each', async () => {
    const hosts = [{ host: 'github.com', kind: 'github' as const, account: 'mona', problem: null }, { host: 'gitlab.com', kind: 'gitlab' as const, account: 'mona-lab', problem: null }];
    const r = rig(async (name, host) => ({ ...check(name), hosts, host: host ?? 'github.com', account: host === 'gitlab.com' ? 'mona-lab' : 'mona', words: `GC will create a private repository, ${name}, on ${host === 'gitlab.com' ? 'GitLab as mona-lab' : 'GitHub as mona'}, when you approve.` }));
    r.draw();
    await r.settle();
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-host');
    expect(pick.hidden).toBe(false);
    expect([...pick.options].map((option) => option.textContent)).toEqual(['GitHub as mona', 'GitLab as mona-lab']);
    pick.value = 'gitlab.com';
    pick.dispatchEvent(new Event('change'));
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'gitlab.com', null);
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitLab as mona-lab, when you approve.');
  });
});

describe('who the repository belongs to (#805)', () => {
  it('offers no choice to an owner with no organisations: the row and the words are as before; the first check names no owner, later ones carry GC\'s', async () => {
    vi.useFakeTimers();
    const r = rig(async (name, _host, owner) => owned(name, owner, [OWNERS[0]!]));
    r.draw();
    await vi.runAllTimersAsync();
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
    expect(r.$<HTMLSelectElement>('#plan-new-repo-owner').options).toHaveLength(0);
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect(r.$('#plan-new-repo-owners-note').hidden).toBe(true);
    expect(r.actions.checkRepository).toHaveBeenCalledWith('pantry-pal', null, null);
    // A name typed after carries the owner GC named: the account.
    r.$('#plan-new-repo-name').dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'github.com', 'mona');
    r.$('.plan-waves__go').click();
    await vi.runAllTimersAsync();
    // The press names the owner GC's ready check named: the account.
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ repository: { name: 'pantry-pal', host: 'github.com', owner: 'mona' } }));
  });

  it('offers the account and its organisations, in GC\'s order, labelled for the owner; choosing one checks again under it and the press carries it', async () => {
    const r = rig(async (name, _host, owner) => owned(name, owner));
    r.draw();
    await r.settle();
    const field = r.$('.plan-new-repo__owner-field');
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    expect(field.hidden).toBe(false);
    expect(field.textContent).toContain('Belongs to');
    expect(pick.getAttribute('aria-label')).toBe('Who the new repository belongs to');
    expect([...pick.options].map((option) => [option.value, option.textContent])).toEqual([
      ['mona', 'mona (your own account)'], ['octo-org', 'octo-org'], ['solarity-services', 'solarity-services'],
    ]);
    // GC's answer picks: the account, until the owner chooses.
    expect(pick.value).toBe('mona');
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', null, null);
    pick.focus();
    pick.value = 'octo-org';
    pick.dispatchEvent(new Event('change'));
    // While GC checks, Approve waits and the picker stays where it was.
    expect(r.$('.plan-waves__why-wait').textContent).toBe('Waiting for GC to check the name.');
    expect(field.hidden).toBe(false);
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'github.com', 'octo-org');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
    expect(pick.value).toBe('octo-org');
    // The picker kept the focus through Approve's redraw.
    expect(document.activeElement).toBe(pick);
    // A name typed after is checked under the owner picked.
    vi.useFakeTimers();
    const input = r.$<HTMLInputElement>('#plan-new-repo-name');
    input.value = 'cattery';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('cattery', 'github.com', 'octo-org');
    vi.useRealTimers();
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledWith(expect.objectContaining({ repository: { name: 'cattery', host: 'github.com', owner: 'octo-org' } }));
  });

  it('shows the owner GC remembers (a press refused under octo-org, then a reload); another name typed stays under it, and the press goes there', async () => {
    vi.useFakeTimers();
    // GC remembers octo-org for the name it was refused under, and only that.
    const r = rig(async (name, _host, owner) => owned(name, owner, OWNERS, null, { 'pantry-pal': 'octo-org' }));
    r.draw();
    await vi.runAllTimersAsync();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', null, null);
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(false);
    expect(pick.value).toBe('octo-org');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
    // GC's words tell the owner to try another name: it is checked under
    // octo-org, which GC remembers only for pantry-pal, so the repository
    // never moves to the account by itself.
    const input = r.$<HTMLInputElement>('#plan-new-repo-name');
    input.value = 'cattery';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('cattery', 'github.com', 'octo-org');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, cattery, on GitHub under octo-org, as mona, when you approve.');
    expect(pick.value).toBe('octo-org');
    r.$('.plan-waves__go').click();
    await vi.runAllTimersAsync();
    expect(r.actions.approveBuild).toHaveBeenLastCalledWith(expect.objectContaining({ repository: { name: 'cattery', host: 'github.com', owner: 'octo-org' } }));
    // The owner's own pick is sent, the account included, and kept.
    pick.value = 'mona';
    pick.dispatchEvent(new Event('change'));
    await vi.runAllTimersAsync();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('cattery', 'github.com', 'mona');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, cattery, on GitHub as mona, when you approve.');
    input.value = 'cattery-app';
    input.dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('cattery-app', 'github.com', 'mona');
  });

  it('another host forgets the owner: GC answers with that host\'s own choices', async () => {
    const hosts = [{ host: 'github.com', kind: 'github' as const, account: 'mona', problem: null }, { host: 'gitlab.com', kind: 'gitlab' as const, account: 'mona-lab', problem: null }];
    const lab = [{ owner: 'mona-lab', kind: 'account' as const }, { owner: 'kitchen/apps', kind: 'organisation' as const }];
    const r = rig(async (name, host, owner) => (host === 'gitlab.com'
      ? { ...owned(name, owner, lab), hosts, host: 'gitlab.com', account: 'mona-lab' }
      : { ...owned(name, owner), hosts }));
    r.draw();
    await r.settle();
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    pick.value = 'octo-org';
    pick.dispatchEvent(new Event('change'));
    await r.settle();
    const hostPick = r.$<HTMLSelectElement>('#plan-new-repo-host');
    hostPick.value = 'gitlab.com';
    hostPick.dispatchEvent(new Event('change'));
    // Until GitLab answers, GitHub's organisations are not offered.
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'gitlab.com', null);
    expect([...pick.options].map((option) => option.textContent)).toEqual(['mona-lab (your own account)', 'kitchen/apps']);
    expect(pick.value).toBe('mona-lab');
    // A name typed after carries GitLab's answer, never GitHub's pick.
    vi.useFakeTimers();
    r.$('#plan-new-repo-name').dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'gitlab.com', 'mona-lab');
  });

  it('GC\'s note on a list that may be short shows under its sentence, also when the name is ready, and never holds Approve', async () => {
    let note: string | null = GC.hidden;
    const r = rig(async (name, _host, owner) => owned(name, owner, note === null ? OWNERS : [OWNERS[0]!], note));
    r.draw();
    await r.settle();
    const box = r.$('#plan-new-repo-owners-note');
    expect(box.hidden).toBe(false);
    expect(box.querySelector('.plan-new-repo__owners-note-words')?.textContent).toBe("GC can't see your organisations on GitHub: gh's sign-in may not read them. To create the repository in one of them, run the line below, then check again.");
    expect(box.querySelector('.plan-new-repo__terminal-line')?.textContent).toBe('gh auth refresh -h github.com -s read:org');
    // It stands right under GC's sentence.
    expect(r.$('#plan-new-repo-sentence').nextElementSibling).toBe(box);
    expect(r.$('#plan-new-repo-sentence').dataset['tone']).toBe('ready');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
    // Approve goes all the same.
    expect(r.$('.plan-waves__why-wait').textContent).toBe('');
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBeNull();
    // Once the line is run: Check again reads the list whole.
    const recheck = r.$<HTMLButtonElement>('.plan-new-repo__recheck');
    expect(recheck.hidden).toBe(false);
    note = null;
    recheck.click();
    await r.settle();
    expect(box.hidden).toBe(true);
    expect(recheck.hidden).toBe(true);
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(false);
  });

  it('Check again stands wherever GC\'s note or sentence asks for it, with or without a command (A4)', async () => {
    let reply = (name: string, owner: string | null): PlanRepoCheckJson => owned(name, owner, [OWNERS[0]!], GC.unlisted);
    const r = rig(async (name, _host, owner) => reply(name, owner));
    r.draw();
    await r.settle();
    const recheck = r.$<HTMLButtonElement>('.plan-new-repo__recheck');
    // The host didn't list the organisations just now: the name is ready,
    // the note asks to check again, and holds no command.
    expect(r.$('#plan-new-repo-sentence').dataset['tone']).toBe('ready');
    expect(r.$('#plan-new-repo-owners-note').textContent).toBe(GC.unlisted);
    expect(r.$('#plan-new-repo-owners-note').querySelector('.plan-new-repo__terminal')).toBeNull();
    expect(recheck.hidden).toBe(false);
    expect(r.$('.plan-waves__why-wait').textContent).toBe('');
    // Pressed: GC reads the list again, and finds the organisations.
    reply = (name, owner) => owned(name, owner);
    recheck.click();
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenCalledTimes(2);
    expect(recheck.hidden).toBe(true);
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    expect(pick.options).toHaveLength(3);
    // An invitation not accepted yet, then members who may not create
    // private repositories: GC's words ask to check again, with no command.
    for (const words of [GC.invited, GC.ownersOnly]) {
      reply = (name, owner) => (owner === 'octo-org' ? { ...owned(name, owner), ready: false, words } : owned(name, owner));
      pick.value = 'octo-org';
      pick.dispatchEvent(new Event('change'));
      await r.settle();
      expect(r.$('#plan-new-repo-sentence').textContent).toBe(words);
      expect(recheck.hidden).toBe(false);
      pick.value = 'mona';
      pick.dispatchEvent(new Event('change'));
      await r.settle();
      expect(recheck.hidden).toBe(true);
    }
    // Words that ask for another name, not a check: no Check again.
    reply = (name) => check(name, false, `${name} is taken on GitHub (mona/${name}). Choose another name.`);
    recheck.hidden = false;
    pick.value = 'octo-org';
    pick.dispatchEvent(new Event('change'));
    await r.settle();
    expect(recheck.hidden).toBe(true);
  });

  it('GitHub left out the organisations that require single sign-on: the list stands with GC\'s note under it, and Check again once the owner signed in', async () => {
    let note: string | null = GC.sso;
    const r = rig(async (name, _host, owner) => owned(name, owner, OWNERS, note));
    r.draw();
    await r.settle();
    const box = r.$('#plan-new-repo-owners-note');
    expect(box.querySelector('.plan-new-repo__owners-note-words')?.textContent).toBe("GitHub left out organisations that require single sign-on, since gh's sign-in isn't authorised for them: for each, sign in at https://github.com/orgs/<organisation>/sso, then run the line below and check again.");
    expect(box.querySelector('.plan-new-repo__terminal-line')?.textContent).toBe('gh auth refresh -h github.com');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(false);
    expect(r.$('.plan-waves__why-wait').textContent).toBe('');
    const recheck = r.$<HTMLButtonElement>('.plan-new-repo__recheck');
    expect(recheck.hidden).toBe(false);
    // The first 100 only: a note that asks for no check, so no Check again.
    note = GC.cut;
    recheck.click();
    await r.settle();
    expect(box.textContent).toBe(GC.cut);
    expect(recheck.hidden).toBe(true);
  });

  it('an owner GC no longer offers: GC names none (A1), its words show, and the picker keeps the pick greyed so another can be chosen', async () => {
    vi.useFakeTimers();
    let owners: PlanRepoCheckJson['owners'] = OWNERS;
    const r = rig(async (name, _host, owner) => owned(name, owner, owners));
    r.draw();
    await vi.runAllTimersAsync();
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    pick.value = 'octo-org';
    pick.dispatchEvent(new Event('change'));
    await vi.runAllTimersAsync();
    // GC no longer lists octo-org (the owner left it): only the account is
    // left when the name is checked again.
    owners = [OWNERS[0]!];
    r.$('#plan-new-repo-name').dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'github.com', 'octo-org');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe(GC.refused('octo-org'));
    expect(r.$('.plan-waves__go').getAttribute('aria-disabled')).toBe('true');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(false);
    expect([...pick.options].map((option) => [option.value, option.disabled])).toEqual([['octo-org', true], ['mona', false]]);
    expect(pick.value).toBe('octo-org');
    pick.value = 'mona';
    pick.dispatchEvent(new Event('change'));
    await vi.runAllTimersAsync();
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
  });

  it('GC refuses the owner it remembers itself (nothing picked, GC names none): a blank to choose from, so the account can be chosen', async () => {
    const r = rig(async (name, _host, owner) => owned(name, owner, [OWNERS[0]!], null, { 'pantry-pal': 'octo-org' }));
    r.draw();
    await r.settle();
    expect(r.$('#plan-new-repo-sentence').textContent).toBe(GC.refused('octo-org'));
    // GC named none and nothing is picked: a name typed names none either.
    vi.useFakeTimers();
    r.$('#plan-new-repo-name').dispatchEvent(new Event('input'));
    await vi.advanceTimersByTimeAsync(400);
    vi.useRealTimers();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'github.com', null);
    expect(r.$('#plan-new-repo-sentence').textContent).toBe(GC.refused('octo-org'));
    const pick = r.$<HTMLSelectElement>('#plan-new-repo-owner');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(false);
    expect([...pick.options].map((option) => [option.textContent, option.disabled])).toEqual([['Choose who it belongs to', true], ['mona (your own account)', false]]);
    // (happy-dom reads a disabled pick's selectedIndex as -1; the option itself says it.)
    expect(pick.options[0]!.selected).toBe(true);
    expect(pick.value).toBe('');
    pick.value = 'mona';
    pick.dispatchEvent(new Event('change'));
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenLastCalledWith('pantry-pal', 'github.com', 'mona');
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
  });

  it('a GC from before #805 sends no owner, no list and no note: the page reads as before and the press names no owner', async () => {
    const r = rig();
    r.draw();
    await r.settle();
    expect(r.$('.plan-new-repo__owner-field').hidden).toBe(true);
    expect(r.$('#plan-new-repo-owners-note').hidden).toBe(true);
    expect(r.$('#plan-new-repo-sentence').textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect(r.$('.plan-new-repo__recheck').hidden).toBe(true);
    r.$('.plan-waves__go').click();
    await r.settle();
    const sent = r.actions.approveBuild.mock.calls[0]![0].repository;
    expect(sent).toEqual({ name: 'pantry-pal', host: 'github.com' });
    expect(Object.keys(sent!)).toEqual(['name', 'host']);
  });
});

describe('the repository GC creates, after the press', () => {
  it('shows the step GC is on while it works, from GC\'s build view, the field locked', async () => {
    const r = rig();
    r.draw({ build: buildView({ ...fresh, creating: { approvalId: 'v3-1', name: 'pantry-pal', host: 'github.com', step: 'push', startedAt: 't' } }) });
    await r.settle();
    expect(r.$('.plan-new-repo__steps').hidden).toBe(false);
    const steps = [...r.mount.querySelectorAll<HTMLElement>('.plan-new-repo__step')];
    expect(steps.map((step) => [step.textContent, step.className.replace('plan-new-repo__step ', '')])).toEqual([
      ['Checking the name is still free', 'is-done'], ['Making its folder', 'is-done'], ['Writing its first page', 'is-done'], ['Putting it on GitHub', 'is-done'],
      ['Checking GitHub keeps it private', 'is-done'], ['Sending its first page to GitHub', 'is-now'], ["Adding it to GC's settings", 'is-next'], ['Handing the heists over', 'is-next'],
    ]);
    expect(steps[5]?.getAttribute('aria-current')).toBe('step');
    expect(r.$<HTMLInputElement>('#plan-new-repo-name').disabled).toBe(true);
    // A page opened while another press creates it: Approve waits for it.
    expect(r.$('.plan-waves__why-wait').textContent).toBe('GC is creating pantry-pal now: its build starts when it is done.');
  });

  it('after a try that failed: its one line in coral with Use another name, and Approve is the one Try again; another name brings Approve back', async () => {
    const r = rig();
    const failure = { approvalId: 'v3-1', name: 'pantry-pal', host: 'github.com', step: 'remote', words: 'GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with `gh auth login --hostname github.com`, or ask whoever manages mona on GitHub to allow it, then try again.', failedAt: '2026-12-16T12:00:00.000Z' };
    r.actions.approveBuild.mockRejectedValueOnce(new PlanClientError('build_repository', failure.words, 409, { step: 'remote', name: 'pantry-pal', host: 'github.com' }));
    r.draw();
    await r.settle();
    r.$('.plan-waves__go').click();
    await r.settle();
    // GC's view, read again after the press, carries the failure.
    r.draw({ build: buildView({ ...fresh, failure }) });
    await r.settle();
    const box = r.$('.plan-new-repo__failure');
    expect(box.hidden).toBe(false);
    expect(box.getAttribute('role')).toBe('alert');
    expect(r.$('.plan-new-repo__failure-words').textContent).toBe('GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with the line below, or ask whoever manages mona on GitHub to allow it, then try again.');
    expect(box.querySelector('.plan-new-repo__terminal-line')?.textContent).toBe('gh auth login --hostname github.com');
    // Said once: not again as Approve's refusal.
    expect(r.mount.querySelector('.plan-waves__refusal')).toBeNull();
    // One button for each thing: the box offers another name, Approve tries again.
    expect([...box.querySelectorAll<HTMLButtonElement>('button')].map((button) => button.textContent)).toEqual(['Copy', 'Use another name']);
    expect(r.$('.plan-waves__go').textContent).toBe('Try again');
    r.$('.plan-waves__go').click();
    await r.settle();
    expect(r.actions.approveBuild).toHaveBeenCalledTimes(2);
    // Use another name: to the field; a new name is no longer the one that failed.
    r.draw({ build: buildView({ ...fresh, failure }) });
    await r.settle();
    [...box.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Use another name')!.click();
    const input = r.$<HTMLInputElement>('#plan-new-repo-name');
    expect(document.activeElement).toBe(input);
    input.value = 'pantry-pal-app';
    input.dispatchEvent(new Event('input'));
    expect(box.hidden).toBe(true);
    expect(r.$('.plan-waves__go').textContent).toBe('Approve');
    // Nothing made on the host: nothing said to stay.
    expect(r.mount.querySelector('.plan-new-repo__stays')).toBeNull();

    // Made on the host before it failed: that it stays, before Use another name.
    const stays = 'pantry-pal is on GitHub now, private and empty: Try again finishes it. With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.';
    input.value = 'pantry-pal';
    input.dispatchEvent(new Event('input'));
    r.draw({ build: buildView({ ...fresh, failure: { ...failure, step: 'push', words: 'git took too long to push to the new repository on GitHub: the connection may be slow, or the computer GC runs on was asleep. Try again.', stays, failedAt: '2026-12-16T12:05:00.000Z' } }) });
    await r.settle();
    expect([...box.children].map((child) => child.className)).toEqual(['plan-new-repo__failure-words', 'plan-new-repo__stays', 'plan-new-repo__failure-row']);
    expect(r.$('.plan-new-repo__stays').textContent).toBe(stays);
  });

  it('when the host said CI can\'t run in it, the set-up card says so and what to do, until the set-up is merged', () => {
    const ci = 'GitHub Actions is off for mona/pantry-pal, so its CI can\'t run and the set-up heist can\'t pass: turn Actions on in mona/pantry-pal\'s Settings, under Actions → General.';
    const created = { approvalId: 'v3-1', name: 'pantry-pal', host: 'github.com', account: 'mona', url: 'u', createdAt: 't', ci };
    const r = rig();
    const view = (state: 'queued' | 'merged', ciNote: string | null = null): PlanBuildJson => ({
      ...buildView({ ...fresh, created }), repo: 'pantry-pal',
      status: {
        heists: KEYS.map((key) => ({ key, state: key === 'set-up' ? state : 'waiting', requirements: [], steps: [], words: 'w', waitingOn: [], reason: null, heldBy: null, jobId: null, prUrl: null, revision: 3, changed: null, ...(key === 'set-up' && ciNote !== null ? { ciNote } : {}) })),
        requirements: [], steps: [], summary: { total: KEYS.length, merged: state === 'merged' ? 1 : 0, ready: 0, failed: 0, held: 0, started: true, unreadable: false }, lines: [],
      },
    });
    r.draw({ plan: { ...plan, repo: 'pantry-pal' }, build: view('queued') });
    const note = r.$('.plan-waves__card[data-key="set-up"] .plan-waves__ci');
    expect(note.textContent).toBe(ci);
    expect(note.getAttribute('role')).toBe('note');
    expect(r.mount.querySelectorAll('.plan-waves__ci')).toHaveLength(1);
    // A host's reason a job never started comes from the live status and wins over the note read at creation.
    const reason = "GitHub didn't start the job for mona/pantry-pal: the account's payments failed or its spending limit needs raising, so the set-up heist's CI can't run. In GitHub, open Settings → Billing and plans and fix the payment or raise the spending limit, then run the workflow again.";
    r.draw({ build: view('queued', reason) });
    expect(r.$('.plan-waves__card[data-key="set-up"] .plan-waves__ci').textContent).toBe(reason);
    r.draw({ build: view('merged') });
    expect(r.mount.querySelector('.plan-waves__ci')).toBeNull();
  });

  it('a command GC names stands alone with where to run it and Copy, and Check again once it is run', async () => {
    let words = 'gh\'s sign-in can\'t push the CI file a new repository needs: run `gh auth refresh -h github.com -s workflow`, then check again.';
    const r = rig(async (name) => check(name, words === '', words || undefined));
    r.draw();
    await r.settle();
    const sentence = r.$('#plan-new-repo-sentence');
    expect(sentence.querySelector('.plan-new-repo__sentence-words')?.textContent).toBe('gh\'s sign-in can\'t push the CI file a new repository needs: run the line below, then check again.');
    expect(sentence.querySelector('.plan-new-repo__terminal-how')?.textContent).toBe('On the computer GC runs on, open the Terminal app, paste this line and press Enter:');
    expect(sentence.querySelector('.plan-new-repo__terminal-line')?.textContent).toBe('gh auth refresh -h github.com -s workflow');
    expect(sentence.textContent).not.toContain('`');
    // Copy: on the clipboard, said so.
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    const copy = sentence.querySelector<HTMLButtonElement>('.plan-new-repo__copy')!;
    copy.click();
    await r.settle();
    expect(writeText).toHaveBeenCalledWith('gh auth refresh -h github.com -s workflow');
    expect(sentence.querySelector('.plan-new-repo__copied')?.textContent).toBe('Copied.');
    // A redraw with the same words keeps the box, its focus and what it said.
    copy.focus();
    r.draw();
    expect(document.activeElement).toBe(copy);
    expect(sentence.querySelector('.plan-new-repo__copied')?.textContent).toBe('Copied.');
    // Where the browser won't: the line is selected for the keyboard.
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: vi.fn(async () => { throw new Error('denied'); }) } });
    copy.click();
    await r.settle();
    expect(window.getSelection()?.toString()).toBe('gh auth refresh -h github.com -s workflow');
    expect(sentence.querySelector('.plan-new-repo__copied')?.textContent).toBe('Selected: copy it with your keyboard.');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    // Run, then Check again: GC asks once more.
    const recheck = r.$<HTMLButtonElement>('.plan-new-repo__recheck');
    expect(recheck.hidden).toBe(false);
    words = '';
    recheck.click();
    await r.settle();
    expect(r.actions.checkRepository).toHaveBeenCalledTimes(2);
    expect(sentence.textContent).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect(recheck.hidden).toBe(true);
  });

  it('is gone once the plan has its repository, and never shown by a GC that does not create one', async () => {
    const r = rig();
    r.draw({ plan: { ...plan, repo: 'pantry-pal' }, build: { ...buildView(), repo: 'pantry-pal', newRepository: { ...fresh, created: { approvalId: 'v3-1', name: 'pantry-pal', host: 'github.com', account: 'mona', url: 'u', createdAt: 't', ci: null } } } });
    expect(r.mount.querySelector('.plan-new-repo')).toBeNull();
    const old = rig();
    const { newRepository: _, ...before } = buildView();
    old.draw({ build: before });
    expect(old.mount.querySelector('.plan-new-repo')).toBeNull();
    expect(old.$('.plan-waves__why-wait').textContent).toBe("Pantry Pal has no repository yet, so its build can't start.");
  });
});

describe('the words around it', () => {
  it('steps, the choice, why Approve waits and the host\'s label', () => {
    expect(stepStates('check', 'github.com').map((entry) => entry.state)).toEqual(['now', 'next', 'next', 'next', 'next', 'next', 'next', 'next']);
    expect(stepStates('manage', 'gitlab.com').map((entry) => entry.state)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done', 'now']);
    const ready = { kind: 'checked', check: check('pantry-pal') } as const;
    expect(repoChoice('pantry-pal', ready)).toEqual({ name: 'pantry-pal', host: 'github.com' });
    expect(repoChoice('pantry-pals', ready)).toBeNull();
    expect(repoChoice('pantry-pal', { kind: 'checked', check: check('pantry-pal', false, 'no') })).toBeNull();
    expect(newRepoWait('pantry-pal', ready, fresh, false)).toBeNull();
    expect(newRepoWait('pantry-pal', { kind: 'unchecked', name: 'pantry-pal', words: 'GC couldn\'t check the name: offline' }, fresh, false)).toBe('Waiting until GC can check the name.');
    expect(stepStates('remote', 'git.example.org')[3]).toEqual({ step: 'remote', words: 'Putting it on git.example.org', state: 'now' });
    expect(stepStates('push', 'gitlab.com')[5]?.words).toBe('Sending its first page to GitLab');
    expect(hostLabel({ host: 'git.example.org', kind: 'gitlab', account: null, problem: 'signed out' })).toBe('git.example.org (not signed in)');
    // Who it belongs to (#805): the owner the check named goes with the choice.
    expect(repoChoice('pantry-pal', { kind: 'checked', check: owned('pantry-pal', 'octo-org') })).toEqual({ name: 'pantry-pal', host: 'github.com', owner: 'octo-org' });
    expect(repoChoice('pantry-pal', { kind: 'checked', check: { ...owned('pantry-pal', null), owner: null } })).toEqual({ name: 'pantry-pal', host: 'github.com' });
    expect(ownerLabel({ owner: 'mona', kind: 'account' })).toBe('mona (your own account)');
    expect(ownerLabel({ owner: 'kitchen/apps', kind: 'organisation' })).toBe('kitchen/apps');
  });

  it('a plan whose build plan does not start with its set-up: every heist waits for Margo to redraw it', () => {
    const limits = [{ kind: 'setup', heists: KEYS, words: 'w' }];
    const held = heldHeists([], limits);
    expect([...new Set(held.values())]).toEqual(['setup']);
    const facts = buildFactsOf(doc.build!, { heists: [], dropped: [], holds: [], limits, approvals: [] }, true);
    expect(blockedTicks(facts).get('set-up')).toBe('Waits for Margo to start the plan with one heist that sets the new repository up.');
    const wait = { planName: 'Pantry Pal', turn: 'idle' as const, agreed: true, repo: null, sameVersion: true, ticked: 1, tickable: 1, alsoDoes: true, notesWaiting: [], unknown: false, refusal: null };
    expect(approveWait({ ...wait, newRepo: 'Waiting for GC to check the name.' })).toBe('Waiting for GC to check the name.');
    expect(approveWait({ ...wait, newRepo: null })).toBeNull();
    expect(approveWait({ ...wait, agreed: false, newRepo: 'Waiting for GC to check the name.' })).toBe('This is a draft: agree the Blueprint with Margo first, then approve its build plan.');
  });
});

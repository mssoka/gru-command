import '../styles/plan-new-repo.css';
import type { PlanNewRepositoryJson, PlanRepoCheckJson } from '../lib/plan-client.js';
import { hostLabel, newRepoWait, ownerLabel, ownersNoteOf, ownersOf, repoChoice, stepStates, type NameCheck } from '../lib/plan-new-repo.js';
import { el } from './dom.js';

/**
 * The repository GC creates for a plan that has none (#693 phase 3,
 * docs/PLAN-ROOM.md, "A plan without a repository"), in the Approve box:
 * its name (GC's suggestion first), the host when there is more than one,
 * who it belongs to when the owner has organisations there (#805), and GC's
 * own sentence for what the press does or why it can't, with GC's note when
 * the list of organisations may be short. While GC
 * creates it, the step it is on; when it could not, its one line with Use
 * another name, while Approve says Try again. A command GC names stands in a
 * box with where to run it and Copy. The block keeps its own nodes across the
 * Approve box's redraws, so the field keeps what the owner typed.
 */

export interface NewRepoActions {
  /** GC's check of a name, on `host` under `owner` (null: GC's choice);
   * only reads. */
  check(name: string, host: string | null, owner: string | null): Promise<PlanRepoCheckJson>;
  /** What Approve says may have changed. */
  changed(): void;
}

/** How long the field waits after a keystroke before GC checks the name. */
const CHECK_AFTER_MS = 350;

export class NewRepoBlock {
  readonly element = el('div', 'plan-new-repo');
  private readonly input = el('input', 'plan-new-repo__name');
  private readonly hostPick = el('select', 'plan-new-repo__host');
  /** Who it belongs to, with its words: shown when there is a choice. */
  private readonly ownerField = el('label', 'plan-new-repo__owner-field');
  private readonly ownerPick = el('select', 'plan-new-repo__owner');
  private readonly sentence = el('p', 'plan-new-repo__sentence');
  /** GC's note on why the list of owners may be short. */
  private readonly ownersNote = el('div', 'plan-new-repo__owners-note');
  private readonly steps = el('ol', 'plan-new-repo__steps');
  private readonly failure = el('div', 'plan-new-repo__failure');
  private repository: PlanNewRepositoryJson | null = null;
  private approving = false;
  /** The owner changed the name: GC's suggestion no longer replaces it. */
  private typed = false;
  private host: string | null = null;
  /** Who it belongs to, as the owner picked it in the picker; null until
   * they pick, and on another host. */
  private owner: string | null = null;
  /** The owner GC's last answer named: its remembered owner, the account,
   * or the pick; null when it refused the owner asked (A1), and from a GC
   * before #805. */
  private answered: string | null = null;
  /** The pickers' choices as GC last gave them: they stay while a name is
   * checked, so a picker keeps its place and the focus. Another host
   * forgets the owners, which are that host's. */
  private hosts: PlanRepoCheckJson['hosts'] = [];
  private owners: ReturnType<typeof ownersOf> = [];
  private note: string | null = null;
  private state: NameCheck;
  private asked = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failureSeen: string | null = null;
  /** What the sentence and the failure show now, so they are drawn again only when that changes. */
  private sentenceSaid: string | null = null;
  private noteSaid: string | null = null;
  private failureSaid: string | null = null;
  /** The owner picker's options and pick as drawn, so they are drawn again only when that changes. */
  private ownersDrawn: string | null = null;
  private readonly recheck = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-new-repo__recheck', 'Check again');
  private disposed = false;

  constructor(private readonly actions: NewRepoActions) {
    this.state = { kind: 'checking', name: '' };
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-labelledby', 'plan-new-repo-label');
    const label = el('label', 'plan-new-repo__label', 'Its new repository');
    label.id = 'plan-new-repo-label';
    label.htmlFor = 'plan-new-repo-name';
    this.input.id = 'plan-new-repo-name';
    this.input.type = 'text';
    this.input.autocomplete = 'off';
    this.input.spellcheck = false;
    this.input.maxLength = 64;
    this.input.dataset['focus'] = 'repo-name';
    this.input.setAttribute('aria-describedby', 'plan-new-repo-sentence');
    this.input.addEventListener('input', () => {
      this.typed = true;
      this.schedule();
    });
    this.hostPick.id = 'plan-new-repo-host';
    this.hostPick.setAttribute('aria-label', 'Where GC creates it');
    this.hostPick.dataset['focus'] = 'repo-host';
    this.hostPick.addEventListener('change', () => {
      this.host = this.hostPick.value;
      // Each host has its own owners: GC answers with that host's.
      this.owner = null;
      this.answered = null;
      this.owners = [];
      this.note = null;
      this.checkNow();
    });
    this.ownerPick.id = 'plan-new-repo-owner';
    this.ownerPick.setAttribute('aria-label', 'Who the new repository belongs to');
    this.ownerPick.dataset['focus'] = 'repo-owner';
    this.ownerPick.addEventListener('change', () => {
      this.owner = this.ownerPick.value;
      this.checkNow();
    });
    this.ownerField.htmlFor = 'plan-new-repo-owner';
    this.ownerField.append(el('span', 'plan-new-repo__owner-words', 'Belongs to'), this.ownerPick);
    this.ownersNote.id = 'plan-new-repo-owners-note';
    this.sentence.id = 'plan-new-repo-sentence';
    this.sentence.setAttribute('aria-live', 'polite');
    this.steps.setAttribute('aria-label', 'What GC is doing');
    this.failure.setAttribute('role', 'alert');
    this.recheck.type = 'button';
    this.recheck.dataset['focus'] = 'repo-recheck';
    this.recheck.hidden = true;
    this.recheck.addEventListener('click', () => this.checkNow());
    const row = el('div', 'plan-new-repo__row');
    row.append(this.input, this.hostPick, this.ownerField);
    this.element.append(label, row, this.sentence, this.ownersNote, this.recheck, this.steps, this.failure);
  }

  /** GC's build view of it, and whether the owner's press is under way. */
  update(repository: PlanNewRepositoryJson, approving: boolean): void {
    if (this.disposed) return;
    const first = this.repository === null;
    this.repository = repository;
    this.approving = approving;
    if (!this.typed && this.input.value !== repository.suggested) {
      this.input.value = repository.suggested;
      if (!first) this.check();
    }
    if (first) this.check();
    // A try that failed since: the name may be taken now, so ask again.
    const failed = repository.failure?.failedAt ?? null;
    if (failed !== null && failed !== this.failureSeen && !first) this.check();
    this.failureSeen = failed;
    this.draw();
  }

  /** The repository the press creates, under the owner GC's last ready
   * check named; null while the name can't be used. */
  choice(): { readonly name: string; readonly host: string; readonly owner?: string } | null {
    return repoChoice(this.input.value, this.state);
  }

  /** A try failed for the name in the field and nothing runs now: Approve
   * says Try again, the one button for it. */
  retrying(): boolean {
    const repository = this.repository;
    return repository !== null && !this.approving && repository.creating === null
      && repository.failure !== null && repository.failure.name === this.input.value;
  }

  /** Why Approve waits on the repository; null when it doesn't. */
  wait(): string | null {
    return this.repository === null ? 'Checking the name…' : newRepoWait(this.input.value, this.state, this.repository, this.approving);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.state = { kind: 'checking', name: this.input.value };
    this.draw();
    this.changed();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.check();
    }, CHECK_AFTER_MS);
  }

  /** The owner changed what GC checks: Approve waits for GC's answer at
   * once, so a press meanwhile is never lost. */
  private checkNow(): void {
    this.check();
    this.changed();
  }

  private check(): void {
    if (this.disposed) return;
    const name = this.input.value;
    const asked = ++this.asked;
    this.state = { kind: 'checking', name };
    this.draw();
    if (name.trim() === '') {
      this.changed();
      return;
    }
    // The first check after a load or another host names no owner, so GC
    // answers with the one it remembers; every later check (another name,
    // Check again) carries the owner the picker shows, so a name typed never
    // moves the repository to another owner. After a refusal GC named none:
    // the pick if there is one, else none (#805, A2).
    this.actions.check(name, this.host, this.owner ?? this.answered).then(
      (check) => {
        if (this.disposed || asked !== this.asked) return;
        this.state = { kind: 'checked', check };
        if (this.host === null && check.host !== null) this.host = check.host;
        this.answered = check.owner ?? null;
        this.hosts = check.hosts;
        this.owners = ownersOf(check);
        this.note = ownersNoteOf(check);
        this.draw();
        this.changed();
      },
      (error: unknown) => {
        if (this.disposed || asked !== this.asked) return;
        this.state = { kind: 'unchecked', name, words: `GC couldn't check the name: ${error instanceof Error ? error.message : String(error)}` };
        this.draw();
        this.changed();
      },
    );
  }

  /** Approve redraws: the field keeps the focus and the caret it had. */
  private changed(): void {
    const focused = document.activeElement;
    const caret = focused === this.input ? [this.input.selectionStart, this.input.selectionEnd] as const : null;
    this.actions.changed();
    if (focused === this.input && document.activeElement !== this.input) {
      this.input.focus({ preventScroll: true });
      if (caret !== null && caret[0] !== null && caret[1] !== null) this.input.setSelectionRange(caret[0], caret[1]);
    } else if (focused === this.hostPick && document.activeElement !== this.hostPick) {
      this.hostPick.focus({ preventScroll: true });
    } else if (focused === this.ownerPick && document.activeElement !== this.ownerPick) {
      this.ownerPick.focus({ preventScroll: true });
    }
  }

  private drawOwners(): void {
    const owners = this.owners;
    // The owner's pick while GC checks it, else the owner GC named.
    const named = this.owner ?? this.answered;
    const { shown, listed } = ownerPicked(owners, named);
    this.ownerField.hidden = !shown;
    const key = shown ? JSON.stringify([owners, named]) : null;
    if (key === this.ownersDrawn) return;
    this.ownersDrawn = key;
    const options = shown ? owners.map((choice) => {
      const option = el('option', '', ownerLabel(choice));
      option.value = choice.owner;
      option.selected = choice.owner === named;
      return option;
    }) : [];
    if (shown && !listed) {
      // Refused: the owner picked stays, greyed; GC's own refused choice,
      // which its answer doesn't name, is a blank to choose from.
      const gone = el('option', '', named ?? 'Choose who it belongs to');
      gone.value = named ?? '';
      gone.disabled = true;
      gone.selected = true;
      options.unshift(gone);
    }
    this.ownerPick.replaceChildren(...options);
  }

  private draw(): void {
    const repository = this.repository;
    if (repository === null) return;
    const creating = repository.creating;
    const busy = this.approving || creating !== null;
    this.input.disabled = busy;
    this.hostPick.disabled = busy;
    this.ownerPick.disabled = busy;
    // The hosts GC offers, when there is a choice.
    const hosts = this.hosts;
    this.hostPick.hidden = hosts.length < 2;
    if (hosts.length >= 2) {
      const current = this.host ?? (this.state.kind === 'checked' ? this.state.check.host : null);
      this.hostPick.replaceChildren(...hosts.map((choice) => {
        const option = el('option', '', hostLabel(choice));
        option.value = choice.host;
        option.selected = choice.host === current;
        return option;
      }));
    }
    this.drawOwners();
    const state = this.state;
    const ready = state.kind === 'checked' && state.check.name === this.input.value && state.check.ready;
    const said = state.kind === 'checked' && state.check.name === this.input.value
      ? state.check.words
      : state.kind === 'unchecked' ? state.words : this.input.value.trim() === '' ? 'Name the new repository.' : 'Checking the name…';
    // GC's words are drawn again only when they change, so a Copy keeps its focus and what it said.
    if (said !== this.sentenceSaid) {
      this.sentenceSaid = said;
      this.sentence.replaceChildren(...commandWords(said, 'plan-new-repo__sentence-words'));
    }
    this.sentence.dataset['tone'] = ready ? 'ready' : state.kind === 'checking' ? 'quiet' : 'stop';
    // Why the list of owners may be short, with the way out: also when the
    // name is ready, and it never holds Approve.
    const note = this.note;
    this.ownersNote.hidden = note === null;
    if (note !== this.noteSaid) {
      this.noteSaid = note;
      this.ownersNote.replaceChildren(...(note === null ? [] : commandWords(note, 'plan-new-repo__owners-note-words')));
    }
    // Once the owner did what GC asked: check again (#805, A4).
    const asks = (state.kind === 'checked' && !state.check.ready && asksToCheckAgain(state.check.words)) || (note !== null && asksToCheckAgain(note));
    this.recheck.hidden = busy || !(state.kind === 'unchecked' || asks);
    // While GC creates it: the step it is on.
    const step = creating?.step ?? (this.approving ? 'check' : null);
    const where = creating?.host ?? this.choice()?.host ?? null;
    this.steps.hidden = step === null || where === null;
    this.steps.replaceChildren(...(step === null || where === null ? [] : stepStates(step, where).map((entry) => {
      const item = el('li', `plan-new-repo__step is-${entry.state}`, entry.words);
      if (entry.state === 'now') item.setAttribute('aria-current', 'step');
      return item;
    })));
    // A try that failed, while the name is the one that failed: Approve says Try again.
    const failure = this.retrying() ? repository.failure : null;
    this.failure.hidden = failure === null;
    const key = failure === null ? null : `${failure.failedAt}\n${failure.words}\n${failure.stays ?? ''}`;
    if (key === this.failureSaid) return;
    this.failureSaid = key;
    if (failure === null) {
      this.failure.replaceChildren();
      return;
    }
    const rename = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Use another name');
    rename.type = 'button';
    rename.dataset['focus'] = 'repo-rename';
    rename.addEventListener('click', () => {
      this.input.focus();
      this.input.select();
    });
    const buttons = el('div', 'plan-new-repo__failure-row');
    buttons.append(rename);
    // What GC made on the host stays there: said before another name is chosen.
    const stays = failure.stays === undefined || failure.stays === null ? [] : [el('p', 'plan-new-repo__stays', failure.stays)];
    this.failure.replaceChildren(...commandWords(failure.words, 'plan-new-repo__failure-words'), ...stays, buttons);
  }
}

/** The owner picker: shown when there is a choice (#805), and when GC
 * refused the owner (its answer then names none, A1), so another can be
 * chosen. A refused owner stays picked, greyed, so any choice is a change. */
function ownerPicked(owners: readonly { readonly owner: string }[], owner: string | null): { readonly shown: boolean; readonly listed: boolean } {
  const listed = owner !== null && owners.some((choice) => choice.owner === owner);
  return { shown: owners.length >= 2 || (owners.length > 0 && !listed), listed };
}

/** GC's words ask the owner to check again once they did something: they
 * say so (#805, A4), or name a command to run. */
function asksToCheckAgain(words: string): boolean {
  return commandsIn(words).length > 0 || /\bcheck again\b/iu.test(words);
}

/** GC's words, a command it names between backticks shown as code. */
export function withCommands(words: string): (string | HTMLElement)[] {
  return words.split('`').map((part, index) => (index % 2 === 1 ? el('code', 'plan-new-repo__command', part) : part)).filter((part) => part !== '');
}

/** The commands GC's words name, between backticks. */
export function commandsIn(words: string): readonly string[] {
  return words.split('`').filter((_, index) => index % 2 === 1);
}

/** The words with each command they name said as "the line below". */
export function pointingBelow(words: string): string {
  const parts = words.split('`');
  const count = Math.floor(parts.length / 2);
  return parts.map((part, index) => (index % 2 === 0 ? part : count === 1 ? 'the line below' : `line ${String((index + 1) / 2)} below`)).join('');
}

/** What to do with a command, for an owner who may never have opened a terminal. */
export const TERMINAL_WORDS = 'On the computer GC runs on, open the Terminal app, paste this line and press Enter:';

/**
 * GC's words for the owner: one paragraph, and for each command it names a
 * box that says where to run it, the line alone, and Copy. Copy puts the
 * line on the clipboard, or selects it where the browser won't.
 */
export function commandWords(words: string, className: string): HTMLElement[] {
  const commands = commandsIn(words);
  const text = el('p', className, commands.length === 0 ? words : pointingBelow(words));
  return [text, ...commands.map((line, index) => {
    const box = el('div', 'plan-new-repo__terminal');
    const how = el('p', 'plan-new-repo__terminal-how', commands.length === 1 ? TERMINAL_WORDS : `Line ${String(index + 1)}. ${TERMINAL_WORDS}`);
    // Each word whole on its line: a narrow screen breaks the line only between words.
    const code = el('code', 'plan-new-repo__terminal-line');
    line.split(' ').forEach((word, at) => {
      if (at > 0) code.append(' ');
      code.append(el('span', 'plan-new-repo__terminal-word', word));
    });
    const copy = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm plan-new-repo__copy', 'Copy');
    copy.type = 'button';
    // The page's redraw gives the focus back by this key.
    copy.dataset['focus'] = `${className}:copy:${String(index)}`;
    copy.setAttribute('aria-label', `Copy the line ${line}`);
    const said = el('span', 'plan-new-repo__copied');
    said.setAttribute('aria-live', 'polite');
    const select = (): void => {
      const range = document.createRange();
      range.selectNodeContents(code);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      said.textContent = 'Selected: copy it with your keyboard.';
    };
    copy.addEventListener('click', () => {
      const clipboard = navigator.clipboard as Clipboard | undefined;
      if (clipboard === undefined) {
        select();
        return;
      }
      clipboard.writeText(line).then(() => { said.textContent = 'Copied.'; }, select);
    });
    const row = el('div', 'plan-new-repo__terminal-row');
    row.append(code, copy);
    box.append(how, row, said);
    return box;
  })];
}

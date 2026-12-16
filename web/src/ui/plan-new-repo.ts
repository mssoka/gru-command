import '../styles/plan-new-repo.css';
import type { PlanNewRepositoryJson, PlanRepoCheckJson } from '../lib/plan-client.js';
import { hostLabel, newRepoWait, repoChoice, stepStates, type NameCheck } from '../lib/plan-new-repo.js';
import { el } from './dom.js';

/**
 * The repository GC creates for a plan that has none (#693 phase 3,
 * docs/PLAN-ROOM.md, "A plan without a repository"), in the Approve box:
 * its name (GC's suggestion first), the host when there is more than one,
 * and GC's own sentence for what the press does or why it can't. While GC
 * creates it, the step it is on; when it could not, its one line with Try
 * again and Use another name. The block keeps its own nodes across the
 * Approve box's redraws, so the field keeps what the owner typed.
 */

export interface NewRepoActions {
  /** GC's check of a name; only reads. */
  check(name: string, host: string | null): Promise<PlanRepoCheckJson>;
  /** Approve again, as it was pressed. */
  tryAgain(): void;
  /** What Approve says may have changed. */
  changed(): void;
}

/** How long the field waits after a keystroke before GC checks the name. */
const CHECK_AFTER_MS = 350;

export class NewRepoBlock {
  readonly element = el('div', 'plan-new-repo');
  private readonly input = el('input', 'plan-new-repo__name');
  private readonly hostPick = el('select', 'plan-new-repo__host');
  private readonly sentence = el('p', 'plan-new-repo__sentence');
  private readonly steps = el('ol', 'plan-new-repo__steps');
  private readonly failure = el('div', 'plan-new-repo__failure');
  private repository: PlanNewRepositoryJson | null = null;
  private approving = false;
  /** The owner changed the name: GC's suggestion no longer replaces it. */
  private typed = false;
  private host: string | null = null;
  private state: NameCheck;
  private asked = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failureSeen: string | null = null;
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
      this.check();
    });
    this.sentence.id = 'plan-new-repo-sentence';
    this.sentence.setAttribute('aria-live', 'polite');
    this.steps.setAttribute('aria-label', 'What GC is doing');
    this.failure.setAttribute('role', 'alert');
    const row = el('div', 'plan-new-repo__row');
    row.append(this.input, this.hostPick);
    this.element.append(label, row, this.sentence, this.steps, this.failure);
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

  /** The repository the press creates; null while the name can't be used. */
  choice(): { readonly name: string; readonly host: string } | null {
    return repoChoice(this.input.value, this.state);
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
    this.actions.check(name, this.host).then(
      (check) => {
        if (this.disposed || asked !== this.asked) return;
        this.state = { kind: 'checked', check };
        if (this.host === null && check.host !== null) this.host = check.host;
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
    }
  }

  private draw(): void {
    const repository = this.repository;
    if (repository === null) return;
    const creating = repository.creating;
    const busy = this.approving || creating !== null;
    this.input.disabled = busy;
    this.hostPick.disabled = busy;
    // The hosts GC offers, when there is a choice.
    const hosts = this.state.kind === 'checked' ? this.state.check.hosts : [];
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
    const state = this.state;
    const ready = state.kind === 'checked' && state.check.name === this.input.value && state.check.ready;
    this.sentence.replaceChildren(...withCommands(state.kind === 'checked' && state.check.name === this.input.value
      ? state.check.words
      : state.kind === 'unchecked' ? state.words : this.input.value.trim() === '' ? 'Name the new repository.' : 'Checking the name…'));
    this.sentence.dataset['tone'] = ready ? 'ready' : state.kind === 'checking' ? 'quiet' : 'stop';
    // While GC creates it: the step it is on.
    const step = creating?.step ?? (this.approving ? 'check' : null);
    const where = creating?.host ?? this.choice()?.host ?? null;
    this.steps.hidden = step === null || where === null;
    this.steps.replaceChildren(...(step === null || where === null ? [] : stepStates(step, where).map((entry) => {
      const item = el('li', `plan-new-repo__step is-${entry.state}`, entry.words);
      if (entry.state === 'now') item.setAttribute('aria-current', 'step');
      return item;
    })));
    // A try that failed, until the next press.
    const failure = busy ? null : repository.failure;
    this.failure.hidden = failure === null;
    if (failure === null) {
      this.failure.replaceChildren();
      return;
    }
    const again = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Try again');
    again.type = 'button';
    again.dataset['focus'] = 'repo-again';
    again.addEventListener('click', () => this.actions.tryAgain());
    const rename = el('button', 'plan-flow__btn plan-flow__btn--2 plan-flow__btn--sm', 'Use another name');
    rename.type = 'button';
    rename.dataset['focus'] = 'repo-rename';
    rename.addEventListener('click', () => {
      this.input.focus();
      this.input.select();
    });
    const buttons = el('div', 'plan-new-repo__failure-row');
    buttons.append(again, rename);
    const words = el('p', 'plan-new-repo__failure-words');
    words.append(...withCommands(failure.words));
    this.failure.replaceChildren(words, buttons);
  }
}

/** GC's words, a command it names between backticks shown as code. */
export function withCommands(words: string): (string | HTMLElement)[] {
  return words.split('`').map((part, index) => (index % 2 === 1 ? el('code', 'plan-new-repo__command', part) : part)).filter((part) => part !== '');
}

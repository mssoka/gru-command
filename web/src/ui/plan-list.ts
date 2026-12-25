/**
 * The Plan room's two lists of plans (owner 2026-12-25: the dropdown of
 * every plan would grow "a long cumbersome list"):
 *
 *   PlanMenu — the header's menu: the plan on screen, what is live, a
 *     search that finds every plan, and All plans;
 *   PlanAllPage — every plan, with a search and four filters.
 *
 * Every row is a plain link to its plan, so it also opens in a new tab.
 */

import { formatAgo, formatDay } from '../lib/chat-time.js';
import { PLAN_GROUP_LABELS } from '../lib/plan-band.js';
import {
  LIVE_PLAN_GROUPS, PLAN_FILTERS, PLAN_SEARCH_FROM, filterPlans, findPlans, groupPlans, newestFirst,
  type PlanFilter, type PlanListEntry,
} from '../lib/plan-list.js';
import { PLAN_ALL_HREF, planRoomHref } from '../lib/plan-stage.js';
import { el, keepingFocus } from './dom.js';
import { isComposing } from './plan-deck.js';

/** A press that opens the link here; with a key held, or another button,
 * the browser opens it its own way (a new tab). */
function onPlainClick(link: HTMLAnchorElement, run: () => void): void {
  link.addEventListener('click', (event) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    run();
  });
}

function planRow(entry: PlanListEntry, current: boolean, open: (planId: string) => void): HTMLAnchorElement {
  const row = el('a', 'plan-list__row');
  row.href = planRoomHref(entry.id);
  row.dataset['planId'] = entry.id;
  row.dataset['focus'] = `plan:${entry.id}`;
  if (current) row.setAttribute('aria-current', 'page');
  const status = el('span', 'plan-list__status', entry.status);
  status.dataset['tone'] = entry.tone;
  row.append(el('span', 'plan-list__name', entry.name), status);
  onPlainClick(row, () => open(entry.id));
  return row;
}

function searchBox(id: string, label: string): HTMLInputElement {
  const search = el('input', 'pp-input plan-list__search');
  search.id = id;
  search.type = 'search';
  search.autocomplete = 'off';
  search.placeholder = 'Find a plan';
  search.setAttribute('aria-label', label);
  return search;
}

export interface PlanMenuView {
  readonly entries: readonly PlanListEntry[];
  /** The plan on screen, when it is one of the entries. */
  readonly currentId: string | null;
  /** What the button says: the plan on screen, or what to do. */
  readonly words: string;
}

export interface PlanMenuActions {
  /** The menu opens: the list is read again. */
  readonly onOpen: () => void;
  readonly onPick: (planId: string) => void;
  readonly onAll: () => void;
}

export class PlanMenu {
  readonly root = el('div', 'plan-menu');
  private readonly button = el('button', 'pp-input plan-menu__button');
  private readonly words = el('span', 'plan-menu__words');
  private readonly panel = el('div', 'plan-menu__panel');
  private readonly search = searchBox('plan-menu-search', 'Find a plan');
  private readonly list = el('div', 'plan-menu__list');
  private view: PlanMenuView = { entries: [], currentId: null, words: '' };
  private drawn = '';

  constructor(private readonly actions: PlanMenuActions, signal: AbortSignal) {
    this.button.type = 'button';
    this.button.id = 'plan-picker';
    this.button.setAttribute('aria-haspopup', 'dialog');
    this.button.setAttribute('aria-expanded', 'false');
    this.button.setAttribute('aria-controls', 'plan-menu');
    const chevron = el('span', 'plan-menu__chevron');
    chevron.setAttribute('aria-hidden', 'true');
    this.button.append(this.words, chevron);
    this.button.addEventListener('click', () => (this.panel.hidden ? this.open() : this.close(true)));
    this.panel.id = 'plan-menu';
    this.panel.hidden = true;
    this.panel.setAttribute('role', 'dialog');
    this.panel.setAttribute('aria-label', 'Plans');
    this.panel.append(this.search, this.list);
    this.search.addEventListener('input', () => this.draw());
    this.root.append(this.button, this.panel);
    this.root.hidden = true;
    this.root.addEventListener('keydown', (event) => this.onKey(event));
    // Left by a press or the keys: put away, the focus where it went.
    this.root.addEventListener('focusout', (event) => {
      if (event.relatedTarget instanceof Node && !this.root.contains(event.relatedTarget)) this.close();
    });
    document.addEventListener('pointerdown', (event) => {
      if (event.target instanceof Node && !this.root.contains(event.target)) this.close();
    }, { signal });
  }

  update(view: PlanMenuView): void {
    this.view = view;
    this.root.hidden = view.entries.length === 0;
    if (this.root.hidden) this.close();
    if (this.words.textContent !== view.words) this.words.textContent = view.words;
    this.button.title = view.words;
    this.button.setAttribute('aria-label', `Plan: ${view.words}`);
    if (!this.panel.hidden) this.draw();
  }

  focus(): void {
    this.button.focus({ preventScroll: true });
  }

  close(returnFocus = false): void {
    if (this.panel.hidden) return;
    this.panel.hidden = true;
    this.button.setAttribute('aria-expanded', 'false');
    if (returnFocus) this.focus();
  }

  private open(): void {
    this.search.value = '';
    this.panel.hidden = false;
    this.button.setAttribute('aria-expanded', 'true');
    this.draw();
    (this.search.hidden ? this.rows()[0] : this.search)?.focus({ preventScroll: true });
    this.actions.onOpen();
  }

  private rows(): HTMLElement[] {
    return [...this.list.querySelectorAll<HTMLElement>('a')];
  }

  private onKey(event: KeyboardEvent): void {
    if (this.panel.hidden || isComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.close(true);
      return;
    }
    // Enter in the search opens the first plan found.
    if (event.key === 'Enter' && event.target === this.search) {
      event.preventDefault();
      if (this.search.value.trim() !== '') this.list.querySelector<HTMLElement>('[data-plan-id]')?.click();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    const stops = [...(this.search.hidden ? [] : [this.search]), ...this.rows()];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = event.key === 'ArrowDown' ? Math.min(at + 1, stops.length - 1) : Math.max(at - 1, 0);
    stops[next]?.focus();
  }

  private draw(): void {
    const { entries, currentId } = this.view;
    // A search in use stays while the list is read again.
    this.search.hidden = entries.length < PLAN_SEARCH_FROM && this.search.value === '';
    // Drawn again only when it changed: a menu open on screen is left alone.
    const said = JSON.stringify([entries, currentId, this.search.value]);
    if (said === this.drawn) return;
    this.drawn = said;
    keepingFocus(this.list, () => this.list.replaceChildren(...this.contents()), () => (this.search.hidden ? this.button : this.search));
  }

  private contents(): HTMLElement[] {
    const { entries, currentId } = this.view;
    const pick = (planId: string): void => {
      this.close(true);
      this.actions.onPick(planId);
    };
    const section = (label: string, listed: readonly PlanListEntry[]): HTMLElement => {
      const group = el('div', 'plan-menu__group');
      group.setAttribute('role', 'group');
      group.setAttribute('aria-label', label);
      const head = el('div', 'lbl plan-menu__label', label);
      head.setAttribute('aria-hidden', 'true');
      group.append(head, ...listed.map((entry) => planRow(entry, entry.id === currentId, pick)));
      return group;
    };
    const sections: HTMLElement[] = [];
    if (this.search.value.trim() !== '') {
      const found = groupPlans(findPlans(entries, this.search.value));
      sections.push(...found.map(({ group, entries: listed }) => section(PLAN_GROUP_LABELS[group], listed)));
      if (found.length === 0) sections.push(el('p', 'plan-list__none', 'No plan has that name.'));
    } else {
      // The plan on screen is always here, a cold or archived one first.
      const current = entries.find((entry) => entry.id === currentId);
      if (current !== undefined && !LIVE_PLAN_GROUPS.includes(current.group)) sections.push(section('Open now', [current]));
      sections.push(...groupPlans(entries, LIVE_PLAN_GROUPS).map(({ group, entries: listed }) => section(PLAN_GROUP_LABELS[group], listed)));
    }
    const all = el('a', 'plan-list__row plan-menu__all');
    all.href = PLAN_ALL_HREF;
    all.dataset['focus'] = 'all';
    all.append(el('span', 'plan-list__name', 'All plans'), el('span', 'plan-list__status', String(entries.length)));
    onPlainClick(all, () => {
      this.close();
      this.actions.onAll();
    });
    return [...sections, all];
  }
}

function changedWords(changedAt: string, now: number): string {
  const at = Date.parse(changedAt);
  return Number.isFinite(at) ? formatAgo(at, now) ?? formatDay(at, now) : '';
}

export class PlanAllPage {
  readonly root = el('section', 'pp-card plan-all');
  private readonly title = el('h1', 'plan-all__title', 'All plans');
  private readonly search = searchBox('plan-all-search', 'Find a plan in All plans');
  private readonly filters = el('div', 'plan-all__filters');
  private readonly list = el('ul', 'plan-all__rows');
  private readonly none = el('p', 'plan-list__none');
  private filter: PlanFilter = 'all';
  private entries: readonly PlanListEntry[] = [];
  private drawn = '';

  constructor(private readonly onPick: (planId: string) => void) {
    this.root.id = 'plan-all';
    this.root.hidden = true;
    this.title.id = 'plan-all-title';
    this.title.tabIndex = -1;
    this.root.setAttribute('aria-labelledby', this.title.id);
    this.filters.setAttribute('role', 'group');
    this.filters.setAttribute('aria-label', 'Show');
    for (const { id } of PLAN_FILTERS) {
      const button = el('button', 'pp-btn pp-btn--secondary plan-all__filter');
      button.type = 'button';
      button.dataset['filter'] = id;
      button.addEventListener('click', () => {
        this.filter = id;
        this.draw();
      });
      this.filters.append(button);
    }
    this.search.addEventListener('input', () => this.draw());
    this.none.setAttribute('role', 'status');
    const tools = el('div', 'plan-all__tools');
    tools.append(this.search, this.filters);
    this.root.append(this.title, tools, this.list, this.none);
  }

  /** On screen, as it opens: every plan, nothing searched. */
  show(): void {
    this.filter = 'all';
    this.search.value = '';
    this.root.hidden = false;
    this.draw();
    this.title.focus({ preventScroll: true });
  }

  hide(): void {
    this.root.hidden = true;
  }

  update(entries: readonly PlanListEntry[]): void {
    this.entries = entries;
    if (!this.root.hidden) this.draw();
  }

  private draw(): void {
    const now = Date.now();
    const found = findPlans(this.entries, this.search.value);
    const listed = newestFirst(filterPlans(found, this.filter)).map((entry) => ({ entry, changed: changedWords(entry.changedAt, now) }));
    for (const { id, label } of PLAN_FILTERS) {
      const button = this.filters.querySelector<HTMLElement>(`[data-filter="${id}"]`)!;
      button.textContent = `${label} ${filterPlans(found, id).length}`;
      button.setAttribute('aria-pressed', String(id === this.filter));
    }
    const none = listed.length > 0 ? '' : this.search.value.trim() !== '' ? 'No plan here has that name.' : 'No plans here.';
    if (this.none.textContent !== none) this.none.textContent = none;
    const said = JSON.stringify(listed);
    if (said === this.drawn) return;
    this.drawn = said;
    keepingFocus(this.list, () => this.list.replaceChildren(...listed.map(({ entry, changed }) => {
      const item = el('li');
      const row = planRow(entry, false, this.onPick);
      row.append(el('span', 'plan-list__changed', changed));
      item.append(row);
      return item;
    })), () => this.title);
  }
}

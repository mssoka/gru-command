/**
 * Managed repository overview — the compact-row panel rendered inside the
 * crew rail, below the crew list (owner-approved Option A). Read-only:
 * rows disclose GitHub/GitLab state and link out; nothing here ACKs,
 * executes or changes code-host state. One list, shared border; status
 * always carries visible text + glyph as well as colour.
 */
import type { RepoOverviewRowView, RepoOverviewView } from '../lib/board-protocol.js';
import {
  repoAgeParts,
  repoBadgeTitle,
  repoCiView,
  repoRowAriaLabel,
  repoRowBadge,
  repoRowNote,
  repoRunContextTitle,
  repoTerms,
} from '../lib/repo-overview.js';
import { REPO_ROWS_FOLDED, countWindow } from '../lib/count-window.js';
import { el } from './dom.js';
import { settleRail } from './rail-stick.js';

export interface RepoOverviewPanelDeps {
  /** The board's shared age counter (keeps "Checked 2m ago" ticking). */
  readonly ageNode: (className: string, since: string | null, prefix?: string, suffix?: string) => HTMLElement;
}

/** href assignment is fail-closed: anything but https — or anything whose
 * host differs from the row's proven host — stays unlinked. */
function safeHref(raw: string | null, host: string | null): string | null {
  if (raw === null) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return null;
    if (host !== null && url.hostname.toLowerCase() !== host.toLowerCase()) return null;
    // Credentials and alternate ports never render as this row's link.
    if (url.username !== '' || url.password !== '' || url.port !== '') return null;
    return raw;
  } catch {
    return null;
  }
}

export class RepoOverviewPanel {
  private readonly mount: HTMLElement;
  private readonly deps: RepoOverviewPanelDeps;
  /** #712: the rows whose merge reason the owner opened; a push keeps it
   * open (review round 2, L3). */
  private readonly openMerges = new Set<string>();
  /** The list shows its first rows by count; "Show all N" opens the rest
   * (owner, 2026-12-20: no scroll window inside the rail). */
  private expanded = false;
  private lastView: RepoOverviewView | null = null;

  constructor(mount: HTMLElement, deps: RepoOverviewPanelDeps) {
    this.mount = mount;
    this.deps = deps;
    // Programmatic focus fallback home (a removed row leaves keyboard
    // users inside the module, never on <body>).
    this.mount.tabIndex = -1;
  }

  /** `null`/`undefined` (feature not wired or no refresh yet) renders
   * nothing — the CSS `:empty` rule hides the section. The focused row and
   * "Show all" survive the board's periodic full-snapshot rebuilds. */
  render(view: RepoOverviewView | null | undefined): void {
    this.lastView = view ?? null;
    const active = document.activeElement;
    const hadFocus = active instanceof HTMLElement && this.mount.contains(active);
    let focusKey: string | null = null;
    let focusIndex = 0;
    if (hadFocus && active.dataset.focusKey !== undefined) {
      focusKey = active.dataset.focusKey;
      focusIndex = Math.max(
        0,
        [...this.mount.querySelectorAll<HTMLElement>('[data-focus-key]')].indexOf(active),
      );
    }
    this.mount.replaceChildren();
    if (view === null || view === undefined) {
      // The section is going away (feature off / pre-upgrade): hand
      // keyboard focus back to the CREW tab that owns it rather than
      // dropping it to <body> — including when the module itself held it.
      if (hadFocus) document.getElementById('rail-tab-agents')?.focus({ preventScroll: true });
      return;
    }
    const head = el('div', 'repo-overview__head');
    head.append(el('strong', 'repo-overview__title', '📁 Managed repositories'));
    this.mount.append(
      head,
      el(
        'p',
        'repo-overview__sub',
        'CI = default-branch only · not deployment health',
      ),
    );
    if (view.rows.length === 0) {
      this.mount.append(
        el(
          'p',
          'repo-overview__empty',
          'No managed repositories are configured. ' +
            'Add explicit names to managed_repos in config.toml, then restart the service.',
        ),
      );
    } else {
      const shown = countWindow(view.rows.length, REPO_ROWS_FOLDED, this.expanded);
      const list = el('div', 'repo-overview__list');
      for (const row of view.rows.slice(0, shown.shown)) list.append(this.row(row));
      this.mount.append(list);
      if (shown.control !== 'none') this.mount.append(this.allToggle(shown.control, view.rows.length));
    }
    if (focusKey !== null) {
      const controls = [...this.mount.querySelectorAll<HTMLElement>('[data-focus-key]')];
      // The exact row may have disappeared between pushes: keep the
      // keyboard position inside the module on the nearest survivor (the
      // control at the remembered index, else the last one, else the
      // module itself) instead of dropping focus to the body.
      const exact = controls.find((node) => node.dataset.focusKey === focusKey);
      const nearest = controls.length === 0 ? null : controls[Math.min(focusIndex, controls.length - 1)];
      // preventScroll: restoring focus must never scroll the page to an
      // off-screen focused row (the reader scrolled away on purpose).
      (exact ?? nearest ?? this.mount).focus({ preventScroll: true });
    }
  }

  /** "Show all N" / "Show fewer" under the list. Folding brings the
   * control back into view: the rows above it are gone. */
  private allToggle(control: 'show-all' | 'show-fewer', rows: number): HTMLElement {
    const toggle = el('button', 'board-agent-toggle board-agents__all repo-overview__all', control === 'show-fewer' ? 'Show fewer' : `Show all ${rows}`);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(control === 'show-fewer'));
    toggle.dataset.section = 'repos-all';
    toggle.dataset.focusKey = 'repos-all';
    toggle.addEventListener('click', () => {
      this.expanded = !this.expanded;
      this.render(this.lastView);
      const next = this.mount.querySelector<HTMLElement>('[data-section="repos-all"]');
      if (next === null) {
        this.mount.focus({ preventScroll: true });
        return;
      }
      next.focus({ preventScroll: true });
      if (!this.expanded) {
        settleRail(this.mount);
        next.scrollIntoView?.({ block: 'nearest' });
      }
    });
    return toggle;
  }

  private row(row: RepoOverviewRowView): HTMLElement {
    const badge = repoRowBadge(row);
    const article = el('article', 'repo-row');
    article.dataset.freshness = row.freshness;
    article.dataset.runState = row.linked ? (row.run?.state ?? 'none') : 'unlinked';
    article.setAttribute('aria-label', repoRowAriaLabel(row, badge));

    const top = el('div', 'repo-row__top');
    top.append(this.repoName(row), this.badgeNode(row, badge));
    article.append(top, this.metrics(row), this.meta(row));

    const note = repoRowNote(row);
    if (note !== null) {
      const isWarning = !row.linked || row.freshness === 'unavailable' || row.freshness === 'stale';
      article.append(el('p', `repo-row__note${isWarning ? '' : ' repo-row__note--grey'}`, note));
    }
    return article;
  }

  private repoName(row: RepoOverviewRowView): HTMLElement {
    const href = row.linked ? safeHref(row.link, row.host) : null;
    if (href === null) {
      return el('span', 'repo-row__name', row.displayName);
    }
    const link = el('a', 'repo-row__name', row.displayName);
    link.href = href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.dataset.focusKey = `repo:${row.key}`;
    const host = repoTerms(row).host;
    link.title = row.fullName !== null ? `${row.fullName} on ${host}` : `open repository on ${host}`;
    return link;
  }

  private badgeNode(row: RepoOverviewRowView, badge: ReturnType<typeof repoRowBadge>): HTMLElement {
    // The established tone contract (pp-chip--<tone>) is the ONLY chip
    // colour mechanism in the loaded stylesheets; emitting it here keeps
    // status colour visible in both themes and pinned by the browser spec.
    const node = el('span', `pp-chip pp-chip--${badge.tone} repo-row__badge`);
    const provider = repoBadgeTitle(row);
    if (provider !== null) node.title = `provider: ${provider}`;
    const glyph = el('span', 'repo-row__badge-glyph', badge.glyph);
    glyph.setAttribute('aria-hidden', 'true');
    node.append(glyph, el('span', 'repo-row__badge-text', badge.text));
    return node;
  }

  private metrics(row: RepoOverviewRowView): HTMLElement {
    const metrics = el('div', 'repo-row__metrics');
    const terms = repoTerms(row);
    metrics.append(
      this.metric(row.openPrs, `OPEN ${terms.requests}`, `open ${terms.requestsLong}`),
      this.metric(
        row.openIssues,
        'OPEN issues',
        `open issues excluding ${terms.requestsLong}`,
        `excl. ${terms.requests}`,
      ),
    );
    return metrics;
  }

  private metric(value: number | null, label: string, title: string, subLabel?: string): HTMLElement {
    const metric = el('div', 'repo-row__metric');
    const count = el('strong', 'repo-row__metric-count', value === null ? '—' : String(value));
    count.title = value === null ? `${title}: not proven` : `${value} ${title}`;
    const caption = el('span', 'repo-row__metric-label', label);
    if (subLabel !== undefined) {
      // A separator keeps copied/serialized text readable ("OPEN issues
      // excl. PRs"); the sub-label still stacks visually.
      caption.append(document.createTextNode(' '), el('em', 'repo-row__metric-sub', subLabel));
    }
    metric.append(count, caption);
    return metric;
  }

  private meta(row: RepoOverviewRowView): HTMLElement {
    const meta = el('div', 'repo-row__meta');
    const ci = repoCiView(row);
    const ciNode = el('span', 'repo-row__ci');
    ciNode.append(el('b', 'repo-row__ci-label', 'CI: '));
    const href = safeHref(ci.url, row.host);
    if (href !== null) {
      const workflow = el('a', 'repo-row__ci-link', ci.label);
      workflow.href = href;
      workflow.target = '_blank';
      workflow.rel = 'noopener noreferrer';
      workflow.dataset.focusKey = `repo-run:${row.key}`;
      ciNode.append(workflow);
    } else {
      ciNode.append(document.createTextNode(ci.label));
    }
    if (ci.branch !== null) ciNode.append(document.createTextNode(` · ${ci.branch}`));
    const context = repoRunContextTitle(row);
    if (context !== null) ciNode.title = context;
    meta.append(ciNode);
    // #712: GC merges code here by itself, or has stopped doing so.
    if (row.merge !== undefined && row.merge !== null) {
      // The reason opens under the label on a tap or a key, so a phone and a
      // screen reader can read it (a title is hover-only).
      const merge = document.createElement('details');
      merge.className = `repo-row__merge repo-row__merge--${row.merge.state}`;
      merge.dataset.mergeState = row.merge.state;
      // Open and focus survive the board's rebuilds (review round 2, L3).
      merge.open = this.openMerges.has(row.key);
      merge.addEventListener('toggle', () => {
        if (merge.open) this.openMerges.add(row.key);
        else this.openMerges.delete(row.key);
      });
      const summary = el('summary', 'repo-row__merge-label', row.merge.label);
      summary.dataset.focusKey = `repo-merge:${row.key}`;
      merge.append(summary, el('span', 'repo-row__merge-detail', row.merge.detail));
      meta.append(merge);
    }

    const age = el('span', 'repo-row__age');
    for (const part of repoAgeParts(row)) {
      if (part.kind === 'age') {
        age.append(this.deps.ageNode('repo-row__age-part', part.since, part.prefix, part.suffix));
      } else {
        age.append(document.createTextNode(part.text));
      }
    }
    meta.append(age);
    return meta;
  }
}

// @vitest-environment happy-dom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RepoOverviewRowView, RepoOverviewView } from '../lib/board-protocol.js';
import { el } from './dom.js';
import { RepoOverviewPanel } from './repo-overview.js';

const CHECKED = '2026-10-07T12:00:00.000Z';

function row(over: Partial<RepoOverviewRowView> = {}): RepoOverviewRowView {
  return {
    key: 'alpha',
    displayName: 'alpha',
    linked: true,
    provider: 'github',
    host: 'github.com',
    link: 'https://github.com/acme/alpha',
    linkReason: null,
    fullName: 'acme/alpha',
    openPrs: 2,
    openIssues: 3,
    run: {
      state: 'passed',
      status: 'completed',
      conclusion: 'success',
      workflow: 'checks',
      branch: 'main',
      runNumber: 12,
      url: 'https://github.com/acme/alpha/actions/runs/12',
      runCreatedAt: CHECKED,
      runStartedAt: CHECKED,
      runUpdatedAt: CHECKED,
    },
    freshness: 'fresh',
    checkedAt: CHECKED,
    lastAttemptAt: CHECKED,
    error: null,
    ...over,
  };
}

function panel(): { mount: HTMLElement; view: RepoOverviewPanel } {
  const mount = el('section', 'repo-overview');
  document.body.replaceChildren(mount);
  return {
    mount,
    view: new RepoOverviewPanel(mount, {
      ageNode: (className, since, prefix = '', suffix = '') => {
        const node = el('span', className);
        node.dataset.since = since ?? '';
        node.textContent = `${prefix}${since}${suffix}`;
        return node;
      },
    }),
  };
}

describe('managed repository overview panel', () => {
  beforeEach(() => {
    document.body.replaceChildren();
  });

  it('renders nothing when the feature is absent or has not refreshed yet', () => {
    const { mount, view } = panel();
    view.render(null);
    expect(mount.childElementCount).toBe(0);
    view.render(undefined);
    expect(mount.childElementCount).toBe(0);
  });

  it('renders an explicit empty-registry note instead of an empty list', () => {
    const { mount, view } = panel();
    view.render({ rows: [] } satisfies RepoOverviewView);
    expect(mount.textContent).toContain('Managed repositories');
    expect(mount.textContent).toContain('No managed repositories are configured. Add explicit names to managed_repos in config.toml, then restart the service.');
    expect(mount.querySelector('.repo-overview__list')).toBeNull();
  });

  it('renders one row per repository with identity, counts, CI context, checked age and safe links', () => {
    const { mount, view } = panel();
    view.render({ rows: [row()] });
    // The approved disclosure is pinned: default-branch CI only, never a
    // deployment-health claim.
    const caption = mount.querySelector('.repo-overview__sub')?.textContent ?? '';
    expect(caption).toBe('CI = default-branch only · not deployment health');
    const article = mount.querySelector<HTMLElement>('.repo-row')!;
    expect(article.dataset.runState).toBe('passed');
    expect(article.dataset.freshness).toBe('fresh');
    const name = article.querySelector<HTMLAnchorElement>('.repo-row__name')!;
    expect(name.textContent).toBe('alpha');
    expect(name.href).toBe('https://github.com/acme/alpha');
    expect(name.target).toBe('_blank');
    expect(name.rel).toBe('noopener noreferrer');
    expect(name.title).toBe('acme/alpha on GitHub');
    const badge = article.querySelector('.repo-row__badge')!;
    // The established tone contract is what colours the chip (there are no
    // repo-row__badge--<tone> rules); the browser spec pins the computed
    // colour difference between tones.
    expect(badge.classList.contains('pp-chip--done')).toBe(true);
    expect(badge.querySelector('.repo-row__badge-glyph')?.textContent).toBe('✓');
    expect(badge.querySelector('.repo-row__badge-text')?.textContent).toBe('PASSED');
    const counts = [...article.querySelectorAll('.repo-row__metric-count')].map((node) => node.textContent);
    expect(counts).toEqual(['2', '3']);
    expect([...article.querySelectorAll('.repo-row__metric-label')].map((node) => node.textContent)).toEqual([
      'OPEN PRs',
      'OPEN issues excl. PRs',
    ]);
    const ciLink = article.querySelector<HTMLAnchorElement>('.repo-row__ci-link')!;
    expect(ciLink.textContent).toBe('checks');
    expect(ciLink.href).toBe('https://github.com/acme/alpha/actions/runs/12');
    expect(article.querySelector('.repo-row__ci')?.textContent).toBe('CI: checks · main');
    expect(article.querySelector('.repo-row__age')?.textContent).toContain('Checked ');
    expect(article.getAttribute('aria-label')).toBe(
      'alpha — PASSED — 2 open pull requests, 3 open issues excluding pull requests',
    );
  });

  it('shows exact zero counts and an em dash for unproven counts', () => {
    const { mount, view } = panel();
    view.render({ rows: [row({ openPrs: 0, openIssues: 0 }), row({ key: 'beta', displayName: 'beta', openPrs: null, openIssues: null })] });
    const counts = [...mount.querySelectorAll('.repo-row__metric-count')].map((node) => node.textContent);
    expect(counts).toEqual(['0', '0', '—', '—']);
    expect(mount.querySelectorAll('.repo-row__metric-count')[2]?.getAttribute('title')).toContain('not proven');
  });

  it('renders a not-linked row with its reason, no link and no invented counts', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({
          linked: false,
          provider: null,
          host: null,
          link: null,
          linkReason: 'no usable origin remote',
          fullName: null,
          openPrs: null,
          openIssues: null,
          run: null,
          freshness: 'unchecked',
          checkedAt: null,
          lastAttemptAt: null,
        }),
      ],
    });
    const article = mount.querySelector<HTMLElement>('.repo-row')!;
    expect(article.querySelector('.repo-row__name')?.tagName).toBe('SPAN');
    expect(article.querySelector('.repo-row__badge-text')?.textContent).toBe('NOT LINKED');
    expect(article.querySelector('.repo-row__note')?.textContent).toContain('no usable origin remote');
    expect(article.dataset.runState).toBe('unlinked');
    // No provider, so no host's vocabulary is claimed.
    expect([...article.querySelectorAll('.repo-row__metric-label')].map((node) => node.textContent)).toEqual([
      'OPEN PRs/MRs',
      'OPEN issues excl. PRs/MRs',
    ]);
  });

  it('renders the stale overlay and the no-health-claim note for cached data', () => {
    const { mount, view } = panel();
    view.render({
      rows: [row({ freshness: 'stale', lastAttemptAt: '2026-10-07T12:30:00.000Z', error: 'GitHub rate limit (HTTP 403)' })],
    });
    const article = mount.querySelector<HTMLElement>('.repo-row')!;
    expect(article.querySelector('.repo-row__badge-text')?.textContent).toBe('STALE · last passed');
    expect(article.querySelector('.repo-row__note')?.textContent).toContain('not current health');
    expect(article.dataset.freshness).toBe('stale');
  });

  it('renders hostile provider labels as inert text, never markup, and refuses non-https hrefs', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({
          displayName: '<img src=x onerror=alert(1)>',
          run: { ...row().run!, workflow: '<script>alert(2)</script>', url: 'javascript:alert(3)' },
        }),
      ],
    });
    const article = mount.querySelector<HTMLElement>('.repo-row')!;
    expect(article.querySelector('img, script')).toBeNull();
    expect(article.querySelector('.repo-row__name')?.textContent).toBe('<img src=x onerror=alert(1)>');
    // The invalid URL fails the render-side guard: the workflow stays text.
    expect(article.querySelector('.repo-row__ci-link')).toBeNull();
    expect(article.querySelector('.repo-row__ci')?.textContent).toContain('<script>alert(2)</script>');
  });

  it('keeps the list ordered as delivered and carries stable hooks per row', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({ key: 'alpha', displayName: 'alpha', run: { ...row().run!, state: 'running', status: 'in_progress' } }),
        row({ key: 'beta', displayName: 'beta', run: { ...row().run!, state: 'no-workflow', workflow: null, url: null } }),
      ],
    });
    const rows = [...mount.querySelectorAll<HTMLElement>('.repo-row')];
    expect(rows.map((node) => node.querySelector('.repo-row__name')?.textContent)).toEqual(['alpha', 'beta']);
    expect(rows.map((node) => node.dataset.runState)).toEqual(['running', 'no-workflow']);
    expect(rows[1]?.querySelector('.repo-row__ci')?.textContent).toBe('CI: none · main');
  });

  it('keeps the focused link across snapshot rebuilds', () => {
    const { mount, view } = panel();
    view.render({ rows: [row()] });
    const link = mount.querySelector<HTMLAnchorElement>('a.repo-row__name')!;
    link.focus();
    expect(document.activeElement).toBe(link);

    view.render({ rows: [row({ openPrs: 9 })] });
    expect(document.activeElement).toBe(mount.querySelector('a.repo-row__name'));

    // A push that removes the focused row (or the whole feature) never
    // throws and leaves the section in its honest empty/hidden state.
    view.render({ rows: [] });
    expect(mount.textContent).toContain('No managed repositories are configured');
    view.render(null);
    expect(mount.childElementCount).toBe(0);
  });

  it('renders a live push that drops the overview back to empty', () => {
    const { mount, view } = panel();
    view.render({ rows: [row(), row({ key: 'beta', displayName: 'beta' })] });
    expect(mount.querySelectorAll('.repo-row')).toHaveLength(2);
    view.render({ rows: [] });
    expect(mount.querySelectorAll('.repo-row')).toHaveLength(0);
  });

  it('shows the first three repositories by count, and "Show all N" opens the rest in place: the list has no scrollbar (owner, 2026-12-20)', () => {
    const { mount, view } = panel();
    const rows = ['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta'].map((name) => row({ key: name, displayName: name, link: `https://github.com/acme/${name}`, fullName: `acme/${name}` }));
    const names = (): string[] => [...mount.querySelectorAll('.repo-row__name')].map((node) => node.textContent ?? '');
    // Four fit: hiding one row behind a control saves nothing.
    view.render({ rows: rows.slice(0, 4) });
    expect(names()).toEqual(['alpha', 'beta', 'gamma', 'delta']);
    expect(mount.querySelector('[data-section="repos-all"]')).toBeNull();

    view.render({ rows });
    expect(names()).toEqual(['alpha', 'beta', 'gamma']);
    let toggle = mount.querySelector<HTMLButtonElement>('[data-section="repos-all"]')!;
    expect(toggle.textContent).toBe('Show all 6');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    // It follows the list, as the last thing in the section.
    expect(mount.lastElementChild).toBe(toggle);
    toggle.click();
    expect(names()).toEqual(['alpha', 'beta', 'gamma', 'delta', 'eps', 'zeta']);
    toggle = mount.querySelector<HTMLButtonElement>('[data-section="repos-all"]')!;
    expect(toggle.textContent).toBe('Show fewer');
    expect(document.activeElement).toBe(toggle);
    // A push keeps it open and focused.
    view.render({ rows });
    toggle = mount.querySelector<HTMLButtonElement>('[data-section="repos-all"]')!;
    expect(toggle.textContent).toBe('Show fewer');
    expect(document.activeElement).toBe(toggle);
    // Folding settles the crew rail, then brings the control into view.
    const order: string[] = [];
    mount.addEventListener('gru:rail-settle', () => order.push('settle'));
    const scrolled = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function scrollIntoView(this: HTMLElement) {
      order.push(`scroll:${this.dataset.section}`);
    });
    try {
      toggle.click();
    } finally {
      scrolled.mockRestore();
    }
    expect(order).toEqual(['settle', 'scroll:repos-all']);
    expect(names()).toEqual(['alpha', 'beta', 'gamma']);
    expect(mount.querySelector('.repo-overview__list')?.getAttribute('style') ?? '').toBe('');
  });

  it('keeps keyboard position inside the module when the focused row disappears', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row(),
        row({ key: 'beta', displayName: 'beta', link: 'https://github.com/acme/beta', fullName: 'acme/beta' }),
      ],
    });
    const ciLinks = mount.querySelectorAll<HTMLAnchorElement>('.repo-row__ci-link');
    (ciLinks[1] as HTMLAnchorElement).focus();
    // The focused (last) row is gone; focus lands on the control nearest
    // its old position — the first row's CI link — not the first control
    // and never the body.
    view.render({ rows: [row()] });
    expect(document.activeElement).toBe(mount.querySelector('a.repo-row__ci-link'));

    // When every control disappears focus stays on the module itself.
    view.render({ rows: [] });
    expect(document.activeElement).toBe(mount);
  });

  it('fails closed on credential-bearing or alternate-port links even if validation was bypassed', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({ link: 'https://user:secret@github.com/acme/alpha' }),
        row({
          key: 'beta',
          displayName: 'beta',
          link: 'https://github.com/acme/beta',
          fullName: 'acme/beta',
          run: { ...row().run!, url: 'https://github.com:8443/acme/alpha/actions/runs/12' },
        }),
      ],
    });
    const articles = mount.querySelectorAll<HTMLElement>('.repo-row');
    // The credential-bearing repository link renders as text, not an href.
    expect(articles[0]?.querySelector('a.repo-row__name')).toBeNull();
    expect(articles[0]?.querySelector('.repo-row__name')?.textContent).toBe('alpha');
    // The alternate-port run URL is never a link (the valid row link still is).
    expect(articles[1]?.querySelector('a.repo-row__name')).not.toBeNull();
    expect(articles[1]?.querySelector('.repo-row__ci-link')).toBeNull();
  });

  it('fails closed on a link whose host differs from the row host, even if validation was bypassed', () => {
    const { mount, view } = panel();
    view.render({ rows: [row({ link: 'https://evil.example/acme/alpha', host: 'github.com' })] });
    expect(mount.querySelector('a.repo-row__name')).toBeNull();
    expect(mount.querySelector('.repo-row__name')?.textContent).toBe('alpha');
  });

  it('carries the raw provider context as accessible titles', () => {
    const { mount, view } = panel();
    view.render({ rows: [row()] });
    expect(mount.querySelector('.repo-row__badge')?.getAttribute('title')).toBe('provider: completed / success');
    const ci = mount.querySelector('.repo-row__ci')!;
    expect(ci.getAttribute('title')).toContain('run #12');
    expect(ci.textContent).toBe('CI: checks · main');
  });

  it('renders a branchless row without an invented branch suffix', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({
          run: { ...row().run!, state: 'no-branch', workflow: null, url: null, branch: null, status: null, conclusion: null },
        }),
      ],
    });
    expect(mount.querySelector('.repo-row__ci')?.textContent).toBe('CI: —');
    expect(mount.querySelector('.repo-row__note')?.textContent).toContain('No default branch exists');
  });

  it('hands focus back to the CREW tab when the module disappears on a push', () => {
    const { mount, view } = panel();
    const tab = document.createElement('button');
    tab.id = 'rail-tab-agents';
    document.body.append(tab);
    view.render({ rows: [row()] });
    mount.querySelector<HTMLAnchorElement>('a.repo-row__name')!.focus();
    view.render(null);
    expect(document.activeElement).toBe(tab);

    // The module itself can own focus (nearest-survivor fallback); that
    // case must hand back too.
    tab.blur();
    view.render({ rows: [row()] });
    mount.focus();
    expect(document.activeElement).toBe(mount);
    view.render(null);
    expect(document.activeElement).toBe(tab);
  });

  it('restores focus with preventScroll so a rebuild never scrolls the page', () => {
    const { mount, view } = panel();
    const tab = document.createElement('button');
    tab.id = 'rail-tab-agents';
    document.body.append(tab);
    view.render({ rows: [row()] });
    // Focus before the spy: the test's own focus() call is not the code
    // under test.
    mount.querySelector<HTMLAnchorElement>('a.repo-row__name')!.focus();

    const focusSpy = vi.spyOn(HTMLElement.prototype, 'focus');
    try {
      // Row restoration on a rebuild, then the module-removal handback:
      // both must pass preventScroll, not just the one the e2e spec
      // discards by scrolling.
      view.render({ rows: [row()] });
      view.render(null);
      const options = focusSpy.mock.calls.map((call) => call[0] as FocusOptions | undefined);
      expect(options).toHaveLength(2);
      for (const option of options) expect(option).toStrictEqual({ preventScroll: true });
    } finally {
      focusSpy.mockRestore();
    }
  });

  it('links an unnamed workflow run under its run-number label', () => {
    const { mount, view } = panel();
    view.render({ rows: [row({ run: { ...row().run!, workflow: null } })] });
    const link = mount.querySelector<HTMLAnchorElement>('.repo-row__ci-link');
    expect(link?.textContent).toBe('run #12');
    expect(link?.href).toBe('https://github.com/acme/alpha/actions/runs/12');
  });

  it('renders a GitLab row in merge requests and pipelines, never GitHub, Actions or PRs', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({
          key: 'project',
          displayName: 'project',
          provider: 'gitlab',
          host: 'gitlab.example.com',
          link: 'https://gitlab.example.com/group/sub/project',
          fullName: 'group/sub/project',
          openPrs: 7,
          openIssues: 0,
          run: {
            state: 'failed',
            status: 'failed',
            conclusion: null,
            workflow: null,
            branch: 'main',
            runNumber: 41,
            url: 'https://gitlab.example.com/group/sub/project/-/pipelines/9001',
            runCreatedAt: CHECKED,
            runStartedAt: null,
            runUpdatedAt: CHECKED,
          },
        }),
      ],
    });
    const article = mount.querySelector<HTMLElement>('.repo-row')!;
    const name = article.querySelector<HTMLAnchorElement>('a.repo-row__name')!;
    expect(name.href).toBe('https://gitlab.example.com/group/sub/project');
    expect(name.title).toBe('group/sub/project on GitLab');
    expect([...article.querySelectorAll('.repo-row__metric-count')].map((node) => node.textContent)).toEqual(['7', '0']);
    expect([...article.querySelectorAll('.repo-row__metric-label')].map((node) => node.textContent)).toEqual([
      'OPEN MRs',
      'OPEN issues excl. MRs',
    ]);
    expect(article.querySelector('.repo-row__metric-count')?.getAttribute('title')).toBe('7 open merge requests');
    const ciLink = article.querySelector<HTMLAnchorElement>('.repo-row__ci-link')!;
    expect(ciLink.textContent).toBe('pipeline #41');
    expect(ciLink.href).toBe('https://gitlab.example.com/group/sub/project/-/pipelines/9001');
    expect(article.querySelector('.repo-row__ci')?.getAttribute('title')).toContain('pipeline #41');
    expect(article.querySelector('.repo-row__badge-text')?.textContent).toBe('FAILED');
    expect(article.getAttribute('aria-label')).toBe(
      'project — FAILED — 7 open merge requests, 0 open issues excluding merge requests',
    );
    // Nothing the row renders — text, titles, labels — names GitHub's terms.
    const rendered = [
      article.textContent ?? '',
      article.getAttribute('aria-label') ?? '',
      ...[...article.querySelectorAll('[title]')].map((node) => node.getAttribute('title') ?? ''),
    ].join('\n');
    expect(rendered).not.toMatch(/GitHub|Actions|PRs|pull request/u);
    expect(mount.querySelector('.repo-overview__sub')?.textContent).not.toMatch(/Actions/u);
  });
});

describe('#712: whether GC merges code in a repository by itself', () => {
  it('the row says so, or says GC stopped, and a row without it says nothing', () => {
    const { mount, view } = panel();
    view.render({
      rows: [
        row({ key: 'alpha', merge: { state: 'reviewed', label: 'Merges code Perkins passed by itself', detail: 'Code that Perkins passed reaches your main branch without you reading it first.' } }),
        row({ key: 'beta', displayName: 'beta', merge: { state: 'stopped', label: 'Automatic merges stopped', detail: 'GC stopped: you pressed Undo.' } }),
        row({ key: 'gamma', displayName: 'gamma' }),
      ],
    });
    const labels = [...mount.querySelectorAll<HTMLElement>('.repo-row')].map((article) => article.querySelector<HTMLElement>('.repo-row__merge'));
    expect(labels[0]?.querySelector('summary')?.textContent).toBe('Merges code Perkins passed by itself');
    expect(labels[0]?.dataset.mergeState).toBe('reviewed');
    // The reason is text in the row, not a hover-only title.
    expect(labels[0]?.tagName).toBe('DETAILS');
    expect(labels[0]?.querySelector('.repo-row__merge-detail')?.textContent).toBe('Code that Perkins passed reaches your main branch without you reading it first.');
    expect(labels[0]?.title).toBe('');
    expect(labels[1]?.querySelector('summary')?.textContent).toBe('Automatic merges stopped');
    expect(labels[1]?.classList.contains('repo-row__merge--stopped')).toBe(true);
    expect(labels[2]).toBeNull();
  });

  it('a reason the owner opened stays open, and keeps focus, when the board pushes again', async () => {
    const { mount, view } = panel();
    const rows = { rows: [row({ key: 'alpha', merge: { state: 'reviewed', label: 'Merges code Perkins passed by itself', detail: 'Why.' } })] };
    view.render(rows);
    const first = mount.querySelector<HTMLDetailsElement>('.repo-row__merge')!;
    first.open = true;
    first.dispatchEvent(new Event('toggle'));
    first.querySelector<HTMLElement>('summary')!.focus();
    view.render(rows);
    const again = mount.querySelector<HTMLDetailsElement>('.repo-row__merge')!;
    expect(again).not.toBe(first);
    expect(again.open).toBe(true);
    expect(document.activeElement).toBe(again.querySelector('summary'));
    // Closed by the owner, it stays closed.
    again.open = false;
    again.dispatchEvent(new Event('toggle'));
    view.render(rows);
    expect(mount.querySelector<HTMLDetailsElement>('.repo-row__merge')!.open).toBe(false);
  });
});

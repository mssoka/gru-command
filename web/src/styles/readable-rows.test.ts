/**
 * Readable heist rows (owner pick 2026-11-20): the line under a heist's
 * title reads as a sentence. It was 10.5px uppercase monospace with the
 * branch name taking most of the line; these pins fail if the label
 * treatment creeps back.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const COMPONENTS_CSS = readFileSync(new URL('./components.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');

/** One declaration from the LAST rule whose selector list names `selector`
 * exactly (the cascade's winner among equal-specificity rules). */
function declared(selector: string, property: string): string | null {
  let value: string | null = null;
  for (const match of COMPONENTS_CSS.matchAll(/([^{}]+)\{([^{}]*)\}/gu)) {
    if (!match[1]!.split(',').map((entry) => entry.trim()).includes(selector)) continue;
    const declaration = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+);`, 'u').exec(match[2]!);
    if (declaration !== null) value = declaration[1]!.trim();
  }
  return value;
}

describe('readable heist rows', () => {
  it('the meta line is ordinary case in the body font at a readable size', () => {
    // The element also carries `.lbl` (uppercase, wide tracking): the row's
    // own rule must undo both, and come after `.lbl` to win the tie.
    expect(declared('.board-job__meta', 'text-transform')).toBe('none');
    expect(declared('.board-job__meta', 'letter-spacing')).toBe('0');
    expect(declared('.board-job__meta', 'font-family')).toBe('var(--font-body)');
    expect(Number.parseFloat(declared('.board-job__meta', 'font-size') ?? '0')).toBeGreaterThanOrEqual(12);
    expect(COMPONENTS_CSS.lastIndexOf('.board-job__meta {')).toBeGreaterThan(COMPONENTS_CSS.indexOf('.lbl {'));
  });

  it('the repo is a tag and the branch is last on the line, in the code font', () => {
    expect(declared('.board-job__repo', 'border')).toBe('2px solid var(--line)');
    expect(declared('.board-job__repo', 'color')).toBe('var(--ink)');
    expect(declared('.board-job__repo', 'background')).toBe('var(--card)');
    // Visual order only: the DOM keeps repo, branch, ages, link.
    expect(Number.parseInt(declared('.board-job__branch', 'order') ?? '0', 10)).toBeGreaterThan(0);
    expect(declared('.board-job__branch', 'font-family')).toContain('monospace');
  });

  it('the open/close arrow is a boxed control, not a bare glyph', () => {
    expect(declared('.board-job__chevron', 'border')).toBe('2px solid var(--line)');
    expect(Number.parseFloat(declared('.board-job__chevron', 'width') ?? '0')).toBeGreaterThanOrEqual(20);
    expect(Number.parseFloat(declared('.board-job__chevron', 'height') ?? '0')).toBeGreaterThanOrEqual(20);
  });

  it('a long branch name ellipsizes inside the row instead of widening the board', () => {
    // At 320px a nested row's unbreakable branch name pushed the page 21px
    // sideways: an implicit `auto` grid track cannot shrink below its
    // content's minimum. The row and the nested-row list use one shrinkable
    // track, and the branch itself may shrink.
    expect(declared('.board-job', 'grid-template-columns')).toBe('minmax(0, 1fr)');
    expect(declared('.board-job__family', 'grid-template-columns')).toBe('minmax(0, 1fr)');
    expect(declared('.board-job__branch', 'min-width')).toBe('0');
    expect(declared('.board-job__branch', 'overflow')).toBe('hidden');
    expect(declared('.board-job__branch', 'text-overflow')).toBe('ellipsis');
  });
});

describe('number cards: even rows', () => {
  const rule = (query: string): string => {
    const start = COMPONENTS_CSS.indexOf(`@container kpis ${query}`);
    if (start === -1) throw new Error(`no @container kpis ${query} block`);
    let depth = 0;
    for (let index = COMPONENTS_CSS.indexOf('{', start); index < COMPONENTS_CSS.length; index += 1) {
      if (COMPONENTS_CSS[index] === '{') depth += 1;
      if (COMPONENTS_CSS[index] === '}') {
        depth -= 1;
        if (depth === 0) return COMPONENTS_CSS.slice(start, index + 1);
      }
    }
    throw new Error(`unterminated @container kpis ${query} block`);
  };

  /** One row holds k cards from 190k - 10 px of strip (a 180px card and a
   * 10px gap each): the widths at which auto-fit itself gains a column. */
  const from = (cards: number): number => 190 * cards - 10;
  const between = (low: number, high: number): string => `(${from(low)}px <= width < ${from(high)}px)`;

  it('seven cards that cannot share a row split 4 + 3, then 3 + 2 + 2, then pairs with a full-width last card', () => {
    // 4 + 3 from the width that fits four up to the width that fits seven.
    const wide = rule(between(4, 7));
    expect(wide).toContain(".cockpit-kpis__grid[data-count='7'] { grid-template-columns: repeat(12, minmax(0, 1fr)); }");
    expect(wide).toContain(".cockpit-kpis__grid[data-count='7'] > .cockpit-card { grid-column: span 3; }");
    expect(wide).toContain(".cockpit-kpis__grid[data-count='7'] > .cockpit-card:nth-child(n + 5) { grid-column: span 4; }");
    const middle = rule(between(3, 4));
    expect(middle).toContain(".cockpit-kpis__grid[data-count='7'] { grid-template-columns: repeat(6, minmax(0, 1fr)); }");
    expect(middle).toContain(".cockpit-kpis__grid[data-count='7'] > .cockpit-card:nth-child(n + 4) { grid-column: span 3; }");
    const narrow = rule(`(width < ${from(3)}px)`);
    expect(narrow).toContain(".cockpit-kpis__grid[data-count='7'] > .cockpit-card:last-child");
    expect(narrow).toContain('grid-column: span 2;');
    // Two neighbouring ranges can both match at a fractional width in
    // Chromium (559.98px). The narrow rule is last and resets the spans the
    // wider rules set, so it wins outright instead of mixing with them.
    expect(narrow).toContain(".cockpit-kpis__grid[data-count='7'] > .cockpit-card,");
    expect(narrow).toContain(".cockpit-kpis__grid[data-count='5'] > .cockpit-card { grid-column: auto; }");
    expect(narrow.indexOf('grid-column: auto;')).toBeLessThan(narrow.indexOf('grid-column: span 2;'));
    const lastKpiQuery = [...COMPONENTS_CSS.matchAll(/@container kpis \(([^)]*)\)/gu)].map((match) => match[1]!).at(-1);
    expect(lastKpiQuery).toBe(`width < ${from(3)}px`);
  });

  it('six cards split 3 + 3 and five split 3 + 2, each up to the width that fits them in one row', () => {
    expect(rule(between(3, 6))).toContain(
      ".cockpit-kpis__grid[data-count='6'] { grid-template-columns: repeat(3, minmax(0, 1fr)); }",
    );
    const five = rule(between(3, 5));
    expect(five).toContain(".cockpit-kpis__grid[data-count='5'] > .cockpit-card { grid-column: span 2; }");
    expect(five).toContain(".cockpit-kpis__grid[data-count='5'] > .cockpit-card:nth-child(n + 4) { grid-column: span 3; }");
  });

  it('the even-rows rules are ranges with no gap between them: a fractional width always matches one', () => {
    // `(min-width: 750px) and (max-width: 1319px)` left 749.5px and 1319.5px
    // to auto-fit, which packs 6 + 1 or 3 + 3 + 1.
    const queries = [...COMPONENTS_CSS.matchAll(/@container kpis \(([^)]*)\)/gu)].map((match) => match[1]!);
    // EVERY strip query is a range, the two-column floor included: none
    // keeps an integer min-/max-width bound a fractional width can miss.
    expect(queries.length).toBeGreaterThanOrEqual(6);
    expect(queries.filter((query) => /min-width|max-width/u.test(query))).toEqual([]);
    expect(queries).toContain('width < 370px');
    const evenRows = queries.filter((query) => query.includes('width <'));
    // Seven cards: the three ranges meet exactly at the widths where a row
    // gains a card, from zero up to the one-row width.
    expect(evenRows).toContain(`width < ${from(3)}px`);
    expect(evenRows).toContain(`${from(3)}px <= width < ${from(4)}px`);
    expect(evenRows).toContain(`${from(4)}px <= width < ${from(7)}px`);
  });

  it('a card whose headline is zero steps back by colour only', () => {
    expect(declared('.cockpit-card--quiet .cockpit-card__big', 'color')).toBe('var(--muted)');
  });
});

describe('health pill: one calm line', () => {
  it('folds only the readings that need no look, and gives up the list\'s room when none shows', () => {
    expect(declared(".command-health[data-details='closed'] .command-health__part[data-problem='false']", 'display')).toBe('none');
    expect(
      declared(".command-health[data-details='closed'] .command-health__parts:not(:has([data-problem='true']))", 'display'),
    ).toBe('none');
    // A phone folds the calm readings unconditionally, so the control that
    // could not show them is hidden there too.
    expect(COMPONENTS_CSS).toMatch(
      /@media \(max-width: 640px\) \{[\s\S]*?\.command-health__part\[data-problem='false'\] \{ display: none; \}[\s\S]*?\.command-health__more \{ display: none; \}/u,
    );
    // No rule hides a reading that needs a look.
    expect(COMPONENTS_CSS).not.toMatch(/\.command-health__part\[data-problem='true'\]\s*\{[^}]*display:\s*none/u);
  });
});

describe('crew rail: a readable role line', () => {
  it('the line under a crew name is ordinary case at 11px and wraps instead of cutting the role', () => {
    expect(declared('.board-agent__sub', 'text-transform')).toBe('none');
    expect(declared('.board-agent__sub', 'letter-spacing')).toBe('0');
    expect(declared('.board-agent__sub', 'flex-wrap')).toBe('wrap');
    expect(Number.parseFloat(declared('.board-agent__sub', 'font-size') ?? '0')).toBeGreaterThanOrEqual(11);
    // It used to ellipsize on one line, which cut the role to "M..".
    expect(declared('.board-agent__sub', 'white-space')).toBeNull();
    expect(declared('.board-agent__sub', 'overflow')).toBeNull();
    expect(declared('.board-agent__role', 'flex')).toBe('none');
    // A long role wraps its own words beside its emoji: it is never wider
    // than the line less the emoji, so it cannot drop below it.
    expect(declared('.board-agent__role', 'max-width')).toBe('calc(100% - 2em)');
    expect(declared('.board-agent__role', 'text-overflow')).toBeNull();
    // Nothing on the line is wider than the line: a long chip wraps inside
    // the rail instead of printing over the state chip.
    expect(declared('.board-agent__sub > *', 'max-width')).toBe('100%');
    expect(declared('.board-agent__sub > *', 'min-width')).toBe('0');
    expect(declared('.board-agent__sub .board-agent__child-counts', 'white-space')).toBe('normal');
    // The chips on the line follow its case and size.
    expect(declared('.board-agent__sub .lbl', 'text-transform')).toBe('none');
    expect(declared('.board-agent__sub .lbl', 'font-size')).toBe('inherit');
  });

  it('the name gets the room before the ID code, and "show all" is a plain control under the list', () => {
    expect(declared('.board-agent__hash', 'flex')).toBe('0 100 auto');
    // …but never below four characters: the code is what tells same-named
    // crew apart. `4ch` alone held two (it leaves out the letter spacing
    // after each character), so the floor adds it.
    expect(declared('.board-agent__hash', 'letter-spacing')).toBe('0.04em');
    expect(declared('.board-agent__hash', 'min-width')).toBe('calc(4ch + 4 * 0.04em + 1px)');
    expect(declared('.board-agent__hash', 'text-overflow')).toBe('ellipsis');
    // No longer pinned inside a scrolling list: the list has no scroll.
    expect(declared('.board-agent-toggle.board-agents__all', 'position')).toBeNull();
    expect(declared('.board-agent-toggle.board-agents__all', 'background')).toBe('var(--card)');
  });
});

describe('BUILD has one scrollbar: the page\'s (owner, 2026-12-20: "what am I scrolling?")', () => {
  it('no list in the crew rail, and not the rail itself, is a scroll window', () => {
    for (const selector of ['.board-agents', '.repo-overview__list', '.console .agents-rail', '.board-side']) {
      for (const property of ['max-height', 'overflow', 'overflow-y', 'overscroll-behavior']) {
        expect(declared(selector, property), `${selector} ${property}`).toBeNull();
      }
    }
    // The lists fold by count instead (lib/count-window.ts): no height
    // limit to lift.
    expect(COMPONENTS_CSS).not.toContain('.board-agents.board-agents--all');
    expect(declared('.board-agents', 'scroll-padding-bottom')).toBeNull();
  });

  it('the rail rides the page: sticky, its edge and place set by RailStick, never the scroll anchor', () => {
    expect(declared('.console .agents-rail', 'position')).toBe('sticky');
    expect(declared('.console .agents-rail', 'overflow-anchor')).toBe('none');
    expect(declared(".console .agents-rail[data-stick='down']", 'top')).toBe('var(--rail-stick-inset)');
    expect(declared(".console .agents-rail[data-stick='down']", 'margin-top')).toBe('var(--rail-stick-offset)');
    expect(declared(".console .agents-rail[data-stick='up']", 'bottom')).toBe('var(--rail-stick-inset)');
    expect(declared(".console .agents-rail[data-stick='up']", 'align-self')).toBe('end');
    expect(declared(".console .agents-rail[data-stick='up']", 'margin-bottom')).toBe('var(--rail-stick-offset)');
  });

  it('the cockpit has no brain button and keeps no room for one (owner, 2026-12-20)', () => {
    // The hiding rule comes after the button's own `display: flex`, so it wins.
    const cockpitHide = COMPONENTS_CSS.search(/@media \(min-width: 1100px\) \{\s*\.gru-fab \{\s*display: none;/u);
    expect(cockpitHide).toBeGreaterThan(COMPONENTS_CSS.indexOf('.gru-fab {'));
    // The page's foot: 96px under 1100px (the button's room), 16px in the cockpit.
    expect(declared('.app-main', '--gru-fab-room')).toBe('96px');
    expect(COMPONENTS_CSS).toMatch(/@media \(min-width: 1100px\) \{\s*\.app-main \{\s*padding-bottom: 16px;/u);
    // The collapsed chat's rail shows the unread count in its place.
    expect(declared('.console__rail-badge', 'background')).toBe('var(--alert)');
  });
});


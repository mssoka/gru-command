import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  checkDrawing,
  contrastRatio,
  DRAWING_ATTRIBUTES,
  DRAWING_ELEMENTS,
  DRAWING_MAX_CHARS,
  DRAWING_MAX_DEPTH,
  DRAWING_MAX_ELEMENTS,
  DRAWING_PALETTE,
  drawingReads,
  drawingSvg,
  DrawingError,
  readStoredDrawing,
  StoredDrawingError,
  type Drawing,
} from '../src/plans/drawing.js';
import { measureText, textWidth } from '../src/plans/drawing-type.js';

/**
 * Margo's drawn screens (#693 phase 5, docs/PLAN-ROOM.md "Pictures"), the
 * first lock on its own: GC's reader takes a small part of SVG and refuses
 * the rest with every problem listed, and GC's writer only ever writes what
 * the reader allows, from what it understood. The second lock (shown only
 * as an image) is tested in the browser, without this one.
 */

const HEAD = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844"><title>Pantry Pal home</title><desc>What the two of you have, and what runs low.</desc>';
const svg = (body: string, head = HEAD): string => `${head}${body}</svg>`;

function problemsOf(source: string): readonly string[] {
  try {
    checkDrawing(source);
  } catch (error) {
    if (error instanceof DrawingError) return error.problems.map((problem) => `${problem.path}: ${problem.detail}`);
    throw error;
  }
  return [];
}

/** Every element and attribute name in GC's output. */
function namesIn(output: string): { readonly elements: ReadonlySet<string>; readonly attributes: ReadonlySet<string> } {
  const elements = new Set<string>();
  const attributes = new Set<string>();
  for (const tag of output.matchAll(/<([A-Za-z][\w:-]*)((?:\s+[^\s=]+="[^"]*")*)\s*\/?>/g)) {
    elements.add(tag[1]!);
    for (const attribute of (tag[2] ?? '').matchAll(/\s([^\s=]+)="/g)) attributes.add(attribute[1]!);
  }
  return { elements, attributes };
}

const WRITTEN_ELEMENTS = new Set<string>(DRAWING_ELEMENTS);
const WRITTEN_ATTRIBUTES = new Set<string>([...DRAWING_ATTRIBUTES, 'xmlns', 'viewBox', 'textLength', 'lengthAdjust']);

describe('reading a drawing', () => {
  it('keeps the tree it understood, its words in reading order, and the title and description', () => {
    const checked = checkDrawing(svg(`
      <rect x="0" y="0" width="390" height="844" fill="paper"/>
      <text x="24" y="72" font-size="28" font-weight="bold">Our pantry</text>
      <rect x="16" y="160" width="358" height="64" rx="16" fill="yellow"/>
      <text x="36" y="198" font-size="17" fill="on-colour">Oat   milk</text>
      <text x="354" y="198" font-size="15" text-anchor="end" fill="on-colour">1 left</text>
      <text x="24" y="300" font-size="15"><tspan font-weight="bold">Tip:</tspan>   scan   <tspan>to add</tspan></text>`));
    expect(checked.drawing.title).toBe('Pantry Pal home');
    expect(checked.drawing.description).toBe('What the two of you have, and what runs low.');
    expect(checked.drawing.viewBox).toEqual([0, 0, 390, 844]);
    expect(checked.reads).toEqual(['Our pantry', 'Oat milk · 1 left', 'Tip: scan to add']);
    expect(checked.hints).toEqual([]);
    expect(drawingReads(checked.drawing)).toEqual(checked.reads);
  });

  it('refuses each way a drawing could run, load, link or hide, with a reason', () => {
    const hostile: readonly [string, RegExp][] = [
      ['<script>alert(1)</script>', /<script> is not allowed: it runs code/],
      ['<rect width="9" height="9" onload="alert(1)"/>', /onload is not allowed: event handlers run code/],
      ['<style>@import url(https://example.test/x.css);</style>', /<style> is not allowed/],
      ['<rect width="9" height="9" style="fill:red"/>', /style is not allowed: write each property/],
      ['<foreignObject width="9" height="9"><div>hi</div></foreignObject>', /<foreignObject> is not allowed/],
      ['<image href="https://example.test/beacon.png" width="9" height="9"/>', /<image> is not allowed: it loads a file/],
      ['<use href="#a"/>', /<use> is not allowed/],
      ['<a href="https://example.test"><text x="1" y="20">x</text></a>', /<a> is not allowed: links lead out/],
      ['<rect width="9" height="9" fill="url(https://example.test/p.svg#x)"/>', /fill must be a colour name/],
      ['<rect width="9" height="9" fill="url(#g)"/>', /url\(…\) and other references are not allowed/],
      ['<rect width="9" height="9" class="x"/>', /class is not allowed/],
      ['<rect width="9" height="9" id="x"/>', /id is not allowed/],
      ['<rect width="9" height="9" xlink:href="#x"/>', /xlink:href is not allowed: it points outside/],
      ['<animate attributeName="x"/>', /<animate> is not allowed: a drawing does not move/],
      ['<linearGradient/>', /<linearGradient> is not allowed: use flat colours/],
      ['<svg viewBox="0 0 1 1"/>', /an <svg> inside the drawing is not allowed/],
      ['<text x="1" y="20">fish &amp chips</text>', /“&” that is not &lt;/],
      ['<text x="1" y="20">&nbsp;</text>', /“&” that is not &lt;/],
      ['<text x="1" y="20"><![CDATA[<b>]]></text>', /CDATA is not allowed/],
      ['<?xml-stylesheet href="x.css"?>', /processing instructions are not allowed/],
      ['<text x="1" y="20">a\u202eb</text>', /control or text-direction character \(U\+202E\)/],
      ['<text x="1" y="20">a\u200bb</text>', /zero-width space \(U\+200B\)/],
      ['<text x="1" y="20">&#x202e;</text>', /control or text-direction character/],
      ['<rect width="9" height="9" transform="translate(1) expression(alert(1))"/>', /transform must be translate/],
      ['<path d="M0 0 L javascript:alert(1)"/>', /d may hold only path commands/],
      ['<rect x="0" y="0" width="9" height="9">words</rect>', /words directly inside <rect> are not drawn|<rect> holds nothing/],
      ['<g><tspan>x</tspan></g>', /<tspan> goes inside a <text>/],
      ['<text x="1" y="20"><rect width="1" height="1"/></text>', /<text> holds only words and <tspan>/],
      ['<g><title>Tooltip</title></g>', /<title> goes only directly inside the <svg>/],
      ['<text x="1 2 3" y="20">abc</text>', /x must be one number: start a <tspan> for each line/],
      ['<rect width="9" height="9" font-family="Comic Sans"/>', /font-family must be body .* or mono/],
      ['<!-- a -- b -->', /a comment may not hold “--”/],
      // Not characters XML allows: what GC wrote would not be well-formed.
      ['<text x="1" y="20">a&#xFFFE;b</text>', /U\+FFFE, which is no character XML allows/],
      ['<text x="1" y="20">a&#xFFFF;b</text>', /U\+FFFF, which is no character XML allows/],
      ['<text x="1" y="20">a\ufffeb</text>', /U\+FFFE, which is no character XML allows/],
      ['<text x="1" y="20">a\uffffb</text>', /U\+FFFF, which is no character XML allows/],
    ];
    for (const [body, reason] of hostile) {
      const problems = problemsOf(svg(body));
      expect(problems.some((problem) => reason.test(problem)), `${body}\n${problems.join('\n')}`).toBe(true);
    }
    expect(problemsOf('<svg viewBox="0 0 390 844"><title>Home\uffff</title><desc>d</desc></svg>').join()).toMatch(/U\+FFFF, which is no character XML allows/);
    expect(problemsOf('<svg viewBox="0 0 390 844"><title>Home\ufffe</title><desc>d</desc></svg>').join()).toMatch(/U\+FFFE, which is no character XML allows/);
  });

  it('refuses a DOCTYPE and its entities before any can be read', () => {
    const laughs = `<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "aaaaaaaaaa"><!ENTITY b "&a;&a;&a;&a;&a;">]>${svg('<text x="1" y="20">&b;</text>')}`;
    const problems = problemsOf(laughs);
    expect(problems.some((problem) => /DOCTYPE and entity declarations are not allowed/.test(problem))).toBe(true);
    expect(problems.some((problem) => /“&” that is not/.test(problem))).toBe(true);
  });

  it('lists every problem at once, twenty of them, and counts the rest', () => {
    const many = Array.from({ length: 30 }, (_, index) => `<rect width="9" height="9" onclick="x${index}()"/>`).join('');
    try {
      checkDrawing(svg(many));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(DrawingError);
      const refused = error as DrawingError;
      expect(refused.problems).toHaveLength(20);
      expect(refused.count).toBe(30);
      expect(refused.message).toMatch(/and 10 more$/);
      expect(refused.problems[0]?.path).toBe('line 1');
    }
  });

  it('needs a title, a description and a view, and keeps to its limits', () => {
    expect(problemsOf('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>').join('\n'))
      .toMatch(/needs a <title>[\s\S]*needs a <desc>[\s\S]*needs a viewBox/);
    expect(problemsOf(svg('', '<svg viewBox="0 0 5000 10"><title>t</title><desc>d</desc>')).join()).toMatch(/at most 4000 a side/);
    expect(problemsOf(svg('', `<svg viewBox="0 0 9 9"><title>${'t'.repeat(121)}</title><desc>d</desc>`)).join()).toMatch(/<title>: must be 1 to 120/);
    expect(problemsOf(`${HEAD}${' '.repeat(DRAWING_MAX_CHARS)}</svg>`).join()).toMatch(/a drawing holds at most 200000/);
    const crowd = Array.from({ length: DRAWING_MAX_ELEMENTS }, () => '<rect x="1" y="1" width="1" height="1"/>').join('');
    expect(problemsOf(svg(crowd)).join()).toMatch(/at most 2000 elements/);
    // A comment never makes a run of its own: words it split are one run
    // again, written once (review M3: 24 000 runs took Firefox 19 s).
    const split = checkDrawing(svg(`<text x="10" y="40" font-size="16">Go${'\u0301<!---->'.repeat(3_000)}</text>`));
    const run = split.drawing.children.find((child) => 'name' in child && child.name === 'text')!;
    expect(run).toMatchObject({ children: [{ text: `Go${'\u0301'.repeat(3_000)}` }] });
    expect(drawingSvg(split.drawing, 'light').split('<tspan').length).toBeLessThanOrEqual(2);
    // Runs count toward the cap: 1 000 texts of two runs each are 3 000.
    const runs = Array.from({ length: 1_000 }, () => '<text x="1" y="20">a<tspan>b</tspan></text>').join('');
    expect(problemsOf(svg(runs)).join()).toMatch(/at most 2000 elements and runs of words|at most 2000 elements/);
    const deep = `${'<g>'.repeat(DRAWING_MAX_DEPTH)}${'</g>'.repeat(DRAWING_MAX_DEPTH)}`;
    expect(problemsOf(svg(deep)).join()).toMatch(/at most 24 elements deep/);
    expect(problemsOf('<rect/>').join()).toMatch(/starts with <svg/);
    expect(problemsOf(`${svg('')}<svg/>`).join()).toMatch(/nothing may follow it/);
    expect(problemsOf(svg('<g>')).join()).toMatch(/<\/svg> does not close <g>/);
  });

  it('takes one title and one description, and refuses a second of either (review L3)', () => {
    expect(checkDrawing(svg('')).drawing).toMatchObject({ title: 'Pantry Pal home', description: 'What the two of you have, and what runs low.' });
    expect(problemsOf(svg('<title>A second name</title>')).join()).toMatch(/has 2 <title> elements: a drawing has one <title>/);
    expect(problemsOf(svg('<desc>A second story</desc>')).join()).toMatch(/has 2 <desc> elements: a drawing has one <desc>/);
  });

  it('checks the root namespace and the XML declaration (review L7)', () => {
    expect(checkDrawing(svg('')).drawing.title).toBe('Pantry Pal home');
    expect(problemsOf('<svg xmlns="http://example.test/svg" viewBox="0 0 390 844"><title>t</title><desc>d</desc></svg>').join())
      .toMatch(/in <svg>, xmlns must be http:\/\/www\.w3\.org\/2000\/svg/);
    expect(problemsOf(svg('<g xmlns="http://example.test/svg"><rect width="1" height="1"/></g>')).join())
      .toMatch(/in <g>, xmlns must be http:\/\/www\.w3\.org\/2000\/svg/);
    expect(checkDrawing(`<?xml version="1.0" encoding="UTF-8"?>${svg('')}`).drawing.title).toBe('Pantry Pal home');
    expect(checkDrawing(`<?xml version="1.0" standalone="yes"?>${svg('')}`).drawing.title).toBe('Pantry Pal home');
    expect(problemsOf(`<?xml version="2.0"?>${svg('')}`).join()).toMatch(/the XML declaration may say only version 1.0/);
    expect(problemsOf(`<?xml version="1.1"?>${svg('')}`).join()).toMatch(/the XML declaration may say only version 1.0/);
    expect(problemsOf(`<?xml version="1.0" encoding="latin1"?>${svg('')}`).join()).toMatch(/the XML declaration may say only version 1.0/);
    expect(problemsOf(`<?xml version="1.0" ${svg('')}`).join()).toMatch(/the XML declaration is not closed/);
    expect(problemsOf(` <?xml version="1.0"?>${svg('')}`).join()).toMatch(/processing instructions are not allowed/);
  });

  it('caps the words kept for a screen reader and re-checks stored words (review L7)', () => {
    const long = Array.from({ length: 45 }, (_, index) => `<text x="10" y="${60 + index * 70}" font-size="40">${'a'.repeat(100)}</text>`).join('');
    const capped = checkDrawing(svg(long, '<svg viewBox="0 0 4000 4000"><title>t</title><desc>d</desc>'));
    expect(capped.reads).toHaveLength(41);
    expect(capped.reads.at(-1)).toBe('…');
    expect(capped.reads.slice(0, -1).join('').length).toBeLessThanOrEqual(4_000);
    expect(drawingReads(capped.drawing)).toEqual(capped.reads);

    const words = checkDrawing(svg('<text x="10" y="40" font-size="16">Hi</text>')).drawing;
    const copyOf = (): { title: string; description: string; children: { children: { text?: string }[] }[] } => JSON.parse(JSON.stringify(words)) as never;
    const bad: readonly ((copy: ReturnType<typeof copyOf>) => void)[] = [
      (copy) => { copy.title = `A\u200bB`; },
      (copy) => { copy.title = `A\u0007B`; },
      (copy) => { copy.title = `A\uffffB`; },
      (copy) => { copy.title = ''; },
      (copy) => { copy.description = `A\ufffeB`; },
      (copy) => { copy.description = `A\u200bB`; },
      (copy) => { copy.description = ''; },
      (copy) => { copy.children[0]!.children[0]!.text = `A\u0007B`; },
      (copy) => { copy.children[0]!.children[0]!.text = `A\u200bB`; },
      (copy) => { copy.children[0]!.children[0]!.text = `A\uffffB`; },
      (copy) => { copy.children[0]!.children[0]!.text = 'A\nB'; },
      (copy) => { copy.children[0]!.children[0]!.text = 'A\tB'; },
      (copy) => { copy.children[0]!.children[0]!.text = ''; },
    ];
    for (const change of bad) {
      const copy = copyOf();
      change(copy);
      expect(() => readStoredDrawing(copy), JSON.stringify(copy)).toThrow(StoredDrawingError);
    }
  });
});

describe('what GC can tell of how it looks', () => {
  it('refuses words wider than their box, and says when they are cramped', () => {
    const wide = problemsOf(svg('<rect x="20" y="100" width="80" height="40" fill="yellow"/><text x="30" y="126" font-size="16" fill="on-colour">Add everything to the list</text>'));
    expect(wide.join()).toMatch(/<text> “Add everything to the list”: is \d+ wide but its box \(line 1 <rect>\) is 80: shorten the words/);
    const width = textWidth('Add', 16, 'regular', 'body');
    const tight = checkDrawing(svg(`<rect x="20" y="100" width="${Math.ceil(width) + 12}" height="40" fill="yellow"/><text x="22" y="126" font-size="16" fill="on-colour">Add</text>`));
    expect(tight.hints.map((hint) => hint.detail).join()).toMatch(/less than 4 units of room/);
  });

  it('refuses words nobody can see, by name, and never reads hidden words aloud (review L2)', () => {
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" opacity="0">Hidden order to the minion</text>')).join())
      .toMatch(/<text> “Hidden order to the minion”: is invisible: its opacity is 0/);
    expect(problemsOf(svg('<g opacity="0"><text x="10" y="50" font-size="16">Hidden order</text></g>')).join())
      .toMatch(/is invisible: its opacity is 0/);
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" fill="none">Hidden order</text>')).join())
      .toMatch(/is invisible: its fill is none and it has no stroke/);
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" fill-opacity="0">Hidden order</text>')).join())
      .toMatch(/is invisible: its fill does not show/);
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" fill="none" stroke="ink" stroke-opacity="0">Hidden order</text>')).join())
      .toMatch(/is invisible/);
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" fill="none" stroke="ink" stroke-width="0">Hidden order</text>')).join())
      .toMatch(/is invisible/);
    // Outlined words are painted by their stroke: they stay, and their
    // stroke is the ink judged against the ground (review locks2 L2).
    expect(checkDrawing(svg('<text x="10" y="50" font-size="16" fill="none" stroke="ink">Outline</text>')).reads).toEqual(['Outline']);
    expect(problemsOf(svg('<rect x="0" y="0" width="390" height="100" fill="ink"/><text x="10" y="50" font-size="16" fill="none" stroke="ink">Hidden order</text>')).join())
      .toMatch(/ink on #22304a reads 1\.0:1/);
    expect(problemsOf(svg('<text x="10" y="50" font-size="16" fill="none" stroke="card">Hidden order</text>')).join())
      .toMatch(/card on the page reads 1\.0:1/);
    expect(problemsOf(svg('<rect x="0" y="0" width="390" height="100" fill="yellow"/><text x="10" y="50" font-size="16" fill="none" stroke="yellow">Hidden order</text>')).join())
      .toMatch(/yellow on #ffd54a reads 1\.0:1/);
    // A thick stroke line painted after the words covers them (review locks2 L2).
    expect(problemsOf(svg('<text x="10" y="50" font-size="16">Covered</text><line x1="0" y1="50" x2="200" y2="50" stroke="ink" stroke-width="30"/>')).join())
      .toMatch(/is partly under line 1 <line>, which is drawn after it and hides it/);
    // Covered by a shape drawn after it: refused, never read.
    const covered = problemsOf(svg('<text x="10" y="50" font-size="16">Covered</text><rect x="0" y="20" width="200" height="60" fill="ink"/>'));
    expect(covered.join()).toMatch(/is partly under line 1 <rect>, which is drawn after it and hides it/);
    // A thick stroke hides words too, on any fill-none shape (review locks2b L2).
    for (const [name, shape] of [
      ['path', '<path d="M0 50 L200 50" fill="none" stroke="ink" stroke-width="30"/>'],
      ['polyline', '<polyline points="0,50 200,50" fill="none" stroke="ink" stroke-width="30"/>'],
      ['polygon', '<polygon points="0,35 200,35 200,65 0,65" fill="none" stroke="ink" stroke-width="30"/>'],
      ['rect', '<rect x="0" y="35" width="200" height="30" fill="none" stroke="ink" stroke-width="30"/>'],
    ] as const) {
      expect(problemsOf(svg(`<text x="10" y="50" font-size="16">Covered</text>${shape}`)).join(), name)
        .toMatch(new RegExp(`is partly under line 1 <${name}>, which is drawn after it and hides it`));
    }
    // A butt cap ends at the endpoint: a line 10 units short of the words is no cover.
    expect(checkDrawing(svg('<text x="20" y="50" font-size="16">Sales</text><line x1="0" y1="50" x2="10" y2="50" stroke="ink" stroke-width="30"/>')).reads).toEqual(['Sales']);
    expect(problemsOf(svg('<text x="20" y="50" font-size="16">Sales</text><line x1="0" y1="50" x2="10" y2="50" stroke="ink" stroke-width="30" stroke-linecap="square"/>')).join())
      .toMatch(/is partly under line 1 <line>/);
    // A zero-length line is a dot with a round or square cap; butt draws nothing.
    const dot = '<text x="10" y="50" font-size="16">Covered</text><line x1="30" y1="50" x2="30" y2="50" stroke="ink" stroke-width="30" stroke-linecap="round"/>';
    expect(problemsOf(svg(dot)).join()).toMatch(/is partly under line 1 <line>/);
    expect(problemsOf(svg(dot.replace('round', 'square'))).join()).toMatch(/is partly under line 1 <line>/);
    expect(checkDrawing(svg('<text x="10" y="50" font-size="16">Covered</text><line x1="30" y1="50" x2="30" y2="50" stroke="ink" stroke-width="30"/>')).reads).toEqual(['Covered']);
    // A guessed width under a shape that may hide it: a hint, and still no read.
    const guessed = checkDrawing(svg('<text x="10" y="60" font-size="16">إضافة عنصر</text><rect x="0" y="30" width="200" height="60" fill="ink"/>'));
    expect(guessed.hints.map((hint) => hint.detail).join()).toMatch(/may be wrong here: is partly under line 1 <rect>/);
    expect(guessed.reads).toEqual([]);
  });

  it('refuses words a filled shape drawn after them hides, and not words on a shape drawn first', () => {
    // A day's date running under the next column's tile.
    const hidden = problemsOf(svg('<text x="20" y="60" font-size="14">17 Dec · today</text><rect x="90" y="40" width="200" height="40" rx="8" fill="soft" stroke="line"/>'));
    expect(hidden).toEqual(['line 1 <text> “17 Dec · today”: is partly under line 1 <rect>, which is drawn after it and hides it: move the words or the shape, or shorten the words']);
    expect(checkDrawing(svg('<rect x="90" y="40" width="200" height="40" rx="8" fill="soft" stroke="line"/><text x="100" y="66" font-size="14">17 Dec · today</text>')).hints).toEqual([]);
    // An outline, or a shape well above or below the words, hides nothing.
    expect(checkDrawing(svg('<text x="20" y="60" font-size="14">17 Dec · today</text><rect x="90" y="40" width="200" height="40" fill="none" stroke="line"/><rect x="20" y="70" width="200" height="20" fill="soft"/>')).hints).toEqual([]);
  });

  it('refuses what lies wholly outside the view, and says what is cut off at its edge', () => {
    expect(problemsOf(svg('<rect x="500" y="10" width="20" height="20" fill="blue"/>')).join()).toMatch(/<rect>: lies wholly outside the view/);
    expect(problemsOf(svg('<text x="300" y="40" font-size="20">A long line of words</text>')).join()).toMatch(/runs out of the view/);
    const cut = checkDrawing(svg('<circle cx="390" cy="40" r="30" fill="blue"/>'));
    expect(cut.hints.map((hint) => hint.detail)).toEqual(['runs past the edge of the view and is cut off there']);
    // A background larger than the view is no news, nor a border whose
    // outer half lies past the edge: a divider drawn edge to edge.
    expect(checkDrawing(svg('<rect x="-10" y="-10" width="420" height="900" fill="paper"/>')).hints).toEqual([]);
    expect(checkDrawing(svg('<line x1="0" y1="768" x2="390" y2="768" stroke="line" stroke-width="2.5"/><rect x="0" y="0" width="390" height="844" fill="none" stroke="line" stroke-width="4"/>')).hints).toEqual([]);
  });

  it('refuses type too small even in the large view, and hints at type that reads only there', () => {
    expect(problemsOf(svg('<text x="10" y="40" font-size="8">Tiny</text>')).join()).toMatch(/is 8 px even at full size: make it at least 11/);
    expect(problemsOf(svg('<text x="10" y="40" font-size="16">Wide</text>', '<svg viewBox="0 0 2560 400"><title>t</title><desc>d</desc>')).join()).toMatch(/is 8 px even at full size: make it at least 22/);
    const desk = '<svg viewBox="0 0 1200 800"><title>Bookings</title><desc>The clinic\'s week.</desc>';
    const hinted = checkDrawing(svg('<text x="10" y="40" font-size="14">Monday</text>', desk));
    expect(hinted.hints.map((hint) => hint.detail)).toEqual([
      'here is a line under 11 px where the plan shows it (6.5 px): the drawing is 1200 wide and shown 560, so every size shrinks to 46 %. Make it at least 24, or draw the part that matters at most 712 wide. Leave it only if it need not read until the owner opens the picture larger',
    ]);
    // One cause, one hint, however many lines it touches.
    const many = checkDrawing(svg('<text x="10" y="40" font-size="14">Monday</text><text x="10" y="80" font-size="16">Tuesday</text><text x="10" y="120" font-size="28">Week 3</text>', desk));
    expect(many.hints).toEqual([{
      path: 'line 1 <text> “Monday”',
      detail: 'here are 2 lines under 11 px where the plan shows them (down to 6.5 px): the drawing is 1200 wide and shown 560, so every size shrinks to 46 %. Make them at least 24, or draw the part that matters at most 712 wide. Leave them only if they need not read until the owner opens the picture larger',
    }]);
  });

  it('refuses words that cannot be read in one of the themes', () => {
    // Ink turns light in the dark theme: on yellow it is gone.
    const problems = problemsOf(svg('<rect x="0" y="0" width="390" height="100" fill="yellow"/><text x="10" y="50" font-size="16">Oat milk</text>'));
    expect(problems.join()).toMatch(/ink on #ffd54a reads 1\.\d:1 in the dark theme: use on-colour/);
    // A product's own white card with GC's ink on it fails in the dark.
    expect(problemsOf(svg('<rect x="0" y="0" width="390" height="100" fill="#ffffff"/><text x="10" y="50" font-size="16" fill="ink">Hi</text>')).join())
      .toMatch(/dark theme/);
    expect(checkDrawing(svg('<rect x="0" y="0" width="390" height="100" fill="yellow"/><text x="10" y="50" font-size="16" fill="on-colour">Oat milk</text>')).hints).toEqual([]);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(Object.keys(DRAWING_PALETTE)).toContain('on-colour');
  });

  it('measures other alphabets close to what a browser draws, and never refuses or stretches letters it cannot measure (review M2)', () => {
    // What Chromium drew at 16 px in the stack GC writes (Mac), in em, as
    // [words, regular, bold]. Arial and Liberation Sans draw within 2 %.
    const drawn: readonly (readonly [string, number, number])[] = [
      ['Καλάθι αγορών', 6.902, 7.393], ['Ρυθμίσεις λογαριασμού', 10.6, 11.467],
      ['Корзина покупок', 8.127, 8.714], ['Щёлкните здесь', 7.762, 8.307],
      ['הגדרות חשבון', 5.498, 5.779], ['שלום עולם', 4.102, 4.257],
      ['👍🏽', 1.25, 1.25], ['👨‍👩‍👧', 1.25, 1.25], ['🇫🇷', 1.25, 1.25], ['❤️', 1.25, 1.25], ['★', 0.996, 1.025],
    ];
    for (const [words, regular, bold] of drawn) {
      for (const [weight, truth] of [['regular', regular], ['bold', bold]] as const) {
        const { width, known } = measureText(words, 1, weight, 'body');
        expect(known, words).toBe(true);
        expect(Math.abs(width / truth - 1), `${words} ${weight}: ${width} for ${truth}`).toBeLessThan(0.05);
      }
    }
    // The tick is in the table, not a full-width pictograph: Chromium draws
    // 0.847 em, so a 14-wide box at 16 px takes it (review locks2 M2).
    const tick = measureText('✓', 1, 'regular', 'body');
    expect(tick.known).toBe(true);
    expect(Math.abs(tick.width - 0.847)).toBeLessThan(0.05);
    expect(checkDrawing(svg('<rect x="20" y="20" width="14" height="30" fill="yellow"/><text x="20" y="40" font-size="16" fill="on-colour">✓</text>')).reads).toEqual(['✓']);
    // Each emoji drawn counts once, however many code points it takes.
    expect(measureText('👨‍👩‍👧 Family', 16, 'regular', 'body').width).toBeCloseTo(20 + textWidth(' Family', 16, 'regular', 'body'), 6);
    expect(measureText('👍🏽👍🏽', 10, 'regular', 'body', 2).width).toBeCloseTo(29, 6);
    // Arabic, Devanagari and Thai: a guess, near what is drawn.
    const guessed: readonly (readonly [string, number])[] = [['إعدادات الحساب', 5.215], ['سلة التسوق', 3.577], ['नमस्ते दुनिया', 4.701], ['สวัสดีชาวโลก', 5.6]];
    for (const [words, truth] of guessed) {
      const { width, known } = measureText(words, 1, 'regular', 'body');
      expect(known, words).toBe(false);
      expect(Math.abs(width / truth - 1), `${words}: ${width} for ${truth}`).toBeLessThan(0.2);
    }
    // The review's button: 110 wide, its label at 30. Drawn, it ends at 99.
    const button = (label: string, width = 110): string => svg(`<rect x="20" y="20" width="${width}" height="44" rx="10" fill="yellow"/><text x="30" y="48" font-size="16" fill="on-colour">${label}</text>`);
    const arabic = checkDrawing(button('إضافة عنصر'));
    expect(arabic.hints).toEqual([]);
    // Written as it is: no textLength stretches a guess.
    expect(drawingSvg(arabic.drawing, 'light')).toContain('<tspan>إضافة عنصر</tspan>');
    // Too narrow by GC's guess: a hint that says it is a guess, never a refusal.
    const narrow = checkDrawing(button('إضافة عنصر', 50));
    expect(narrow.hints.map((hint) => hint.detail).join()).toMatch(/may be wrong here: is \d+ wide but its box .* is 50: .*GC cannot measure these letters/);
    expect(problemsOf(button('Add an item to the list', 50)).join()).toMatch(/is \d+ wide but its box/);
    // Every script GC cannot measure is drawn as written and only hinted at.
    for (const words of ['إضافة عنصر', 'नमस्ते दुनिया', 'สวัสดีชาวโลก']) {
      const narrowGuessed = checkDrawing(button(words, 50));
      expect(narrowGuessed.hints.map((hint) => hint.detail).join(), words).toMatch(/may be wrong here: is .* its box .*GC cannot measure these letters/);
      expect(drawingSvg(narrowGuessed.drawing, 'light'), words).not.toContain('textLength');
    }
    // Measured letters keep their textLength, emoji with them.
    expect(drawingSvg(checkDrawing(button('👍🏽 Нравится', 160)).drawing, 'light')).toMatch(/<tspan textLength="[\d.]+" lengthAdjust="spacingAndGlyphs">👍🏽 Нравится<\/tspan>/);
  });

  it('takes no line for a background, and a round shape for round (review M1)', () => {
    // A chart's line runs behind its label: the label is on the page.
    expect(checkDrawing(svg('<line x1="40" y1="600" x2="360" y2="200" stroke="blue" stroke-width="3"/><text x="200" y="300" font-size="16">Sales</text>')).hints).toEqual([]);
    // Words in the corner of a filled circle's box, outside the circle.
    expect(checkDrawing(svg('<circle cx="200" cy="200" r="100" fill="ink"/><text x="104" y="112" font-size="14">Kitchen</text>')).hints).toEqual([]);
    // Inside it they are on it: ink on ink.
    expect(problemsOf(svg('<circle cx="200" cy="200" r="100" fill="ink"/><text x="170" y="205" font-size="16">Hub</text>')).join()).toMatch(/ink on #22304a reads 1\.0:1/);
    // A connector drawn over a label does not hide it; a disc drawn over it does.
    expect(checkDrawing(svg('<text x="100" y="300" font-size="16">Order sent</text><line x1="80" y1="295" x2="300" y2="295" stroke="line" stroke-width="2"/>')).hints).toEqual([]);
    expect(problemsOf(svg('<text x="100" y="300" font-size="16">Order sent</text><circle cx="140" cy="295" r="12" fill="green"/>')).join()).toMatch(/is partly under line 1 <circle>/);
    expect(checkDrawing(svg('<text x="100" y="300" font-size="16">Order sent</text><circle cx="260" cy="280" r="40" fill="green"/>')).hints).toEqual([]);
  });
});

describe('writing a drawing', () => {
  it('writes only what the reader allows, every value from what it understood, the words escaped', () => {
    const checked = checkDrawing(svg(`<g transform="translate(10, 20) rotate(5)" opacity=".5">
      <rect x="1e1" y="0.50" width="300px" height="40" fill="#ABC" stroke="line" rx="8"/>
      <text x="12" y="30" font-size="14" font-family="mono">&lt;script&gt;alert("x")&lt;/script&gt; &amp; Co’s</text></g>`));
    const light = drawingSvg(checked.drawing, 'light');
    const dark = drawingSvg(checked.drawing, 'dark');
    for (const output of [light, dark]) {
      const names = namesIn(output);
      expect([...names.elements].every((name) => WRITTEN_ELEMENTS.has(name)), [...names.elements].join()).toBe(true);
      expect([...names.attributes].every((name) => WRITTEN_ATTRIBUTES.has(name)), [...names.attributes].join()).toBe(true);
      expect(output).not.toMatch(/<script/);
      expect(output).toContain('&lt;script&gt;alert("x")&lt;/script&gt; &amp; Co’s');
    }
    expect(light).toContain('transform="translate(10 20) rotate(5)"');
    expect(light).toContain('x="10" y="0.5" width="300" height="40" fill="#aabbcc" stroke="#22304a"');
    expect(dark).toContain('stroke="#313c58"');
    expect(light).toMatch(/font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace"/);
    expect(light).toMatch(/<tspan textLength="[\d.]+" lengthAdjust="spacingAndGlyphs">/);
    expect(light.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844" width="390" height="844"')).toBe(true);
  });

  it('gives each run of words the width GC measured, so it fits on any computer', () => {
    const checked = checkDrawing(svg('<text x="10" y="40" font-size="20" font-weight="bold">Scan<tspan font-weight="normal"> to add</tspan></text>'));
    const output = drawingSvg(checked.drawing, 'light');
    const lengths = [...output.matchAll(/textLength="([\d.]+)"/g)].map((match) => Number(match[1]));
    expect(lengths).toHaveLength(2);
    expect(lengths[0]).toBeCloseTo(textWidth('Scan', 20, 'bold', 'body'), 3);
    expect(lengths[1]).toBeCloseTo(textWidth(' to add', 20, 'regular', 'body'), 3);
  });

  it('writes only allowed names for any drawing the reader passes (seeded)', () => {
    // mulberry32: small, seeded, the same every run.
    let seed = 693;
    const random = (): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
      return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
    };
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const values: Readonly<Record<string, readonly string[]>> = {
      fill: ['ink', 'yellow', '#123', 'none', 'blue', 'green', 'url(#x)', 'javascript:x', 'red'],
      stroke: ['line', '#abcdef', 'none', 'ink', 'expression(x)'],
      transform: ['translate(1 2)', 'scale(2)', 'rotate(45 10 10)', 'matrix(1 0 0 1 0 0)', 'url(x)'],
      opacity: ['0.5', '1', '0.8', 'x'],
      'stroke-width': ['2', '3'],
      'fill-opacity': ['0.4', '1'],
      'stroke-linecap': ['round', 'butt'],
      onload: ['alert(1)'],
      href: ['#x', 'https://example.test'],
      style: ['fill:red'],
    };
    const elements = ['rect', 'circle', 'g', 'path', 'rect', 'circle', 'g', 'path', 'rect', 'circle', 'g', 'path', 'script', 'image', 'use', 'foreignObject'];
    let passed = 0;
    for (let round = 0; round < 600; round += 1) {
      const parts: string[] = [];
      for (let count = 0; count < 3; count += 1) {
        const element = pick(elements);
        const attrs = Array.from({ length: 2 }, () => pick(Object.keys(values))).filter((name, index, all) => all.indexOf(name) === index)
          .map((name) => `${name}="${pick(values[name]!)}"`).join(' ');
        const geometry = element === 'path' ? 'd="M10 10 L50 50"' : element === 'circle' ? 'cx="50" cy="50" r="10"' : 'x="10" y="10" width="20" height="20"';
        parts.push(element === 'g' ? `<g ${attrs}><rect ${geometry}/></g>` : `<${element} ${geometry} ${attrs}/>`);
      }
      let output: string;
      try {
        output = drawingSvg(checkDrawing(svg(`<rect x="0" y="0" width="390" height="844" fill="paper"/>${parts.join('')}`)).drawing, round % 2 === 0 ? 'light' : 'dark');
      } catch (error) {
        expect(error).toBeInstanceOf(DrawingError);
        continue;
      }
      passed += 1;
      const names = namesIn(output);
      expect([...names.elements].every((name) => WRITTEN_ELEMENTS.has(name))).toBe(true);
      expect([...names.attributes].every((name) => WRITTEN_ATTRIBUTES.has(name))).toBe(true);
      expect(output).not.toMatch(/url\(|javascript:|expression\(|https?:\/\/(?!www\.w3\.org\/2000\/svg")/);
    }
    // Some pass, so the check is not vacuous.
    expect(passed).toBeGreaterThan(10);
  });

  it('refuses a stored drawing that is not one GC writes', () => {
    const drawing = checkDrawing(svg('<rect x="1" y="1" width="9" height="9" fill="blue"/>')).drawing;
    const stored = JSON.parse(JSON.stringify(drawing)) as Drawing;
    expect(readStoredDrawing(stored)).toEqual(drawing);
    const tamper = (change: (copy: Record<string, unknown>) => void): void => {
      const copy = JSON.parse(JSON.stringify(drawing)) as Record<string, unknown>;
      change(copy);
      expect(() => readStoredDrawing(copy)).toThrow(StoredDrawingError);
    };
    tamper((copy) => { (copy['children'] as unknown[]).push({ name: 'script', attrs: {}, children: [] }); });
    tamper((copy) => { ((copy['children'] as { attrs: Record<string, string> }[])[0]!.attrs)['onload'] = 'x()'; });
    tamper((copy) => { ((copy['children'] as { attrs: Record<string, string> }[])[0]!.attrs)['fill'] = 'url(#x)'; });
    tamper((copy) => { (copy['children'] as unknown[]).push({ text: 'loose words' }); });
    tamper((copy) => { copy['format'] = 2; });
    expect(() => drawingSvg({ ...drawing, children: [{ name: 'script' as 'g', attrs: {}, children: [] }] }, 'light')).toThrow(StoredDrawingError);
  });
});

describe('every drawing GC accepts parses as real XML', () => {
  it('parses every written drawing in both themes with expat across seeds 693, 7, 2026, 11, 12 (review locks2b M4)', () => {
    const words = [
      'Add item', 'a&amp;b', '&lt;script&gt;', '&#x3c;b&#x3e;', ']]&gt;', '"quoted"', "it's", 'Добавить', 'إضافة', '添加', '👍🏽',
      '&#xFFFE;', '&#xFFFF;', '\uFFFF', '\uFFFE', '&#x85;', '\u2028', '&#x202E;evil', '\u00ad', 'x\u0301', '&#1114111;', '&#xD800;', '&#0;', '\t', '\r\n',
      '  spaced  ', '&quot;&apos;', '&#X41;', '&amp;#x3c;', '-->', '<!--c-->', '?>', '\u0000', '\u001b[31m', 'A'.repeat(30),
    ];
    const nums = ['0', '10', '-5', '1e2', '1E-3', '+.5', '5.', '.5e+1', '1e6', '1000001', 'NaN', 'Infinity', '0x10', '1e400', '-0', '5px', ' 7 ', '50%', '-5%', '1,2', '٣', '１', '0000000001', '1e-400'];
    const paints = ['ink', 'yellow', 'on-colour', '#fff', '#ABCDEF', 'none', 'url(#a)', 'red', 'currentColor', ' card ', '#12345', 'constructor', '__proto__', 'toString', 'INK', 'javascript:alert(1)'];
    const attrs: Readonly<Record<string, readonly string[]>> = {
      x: nums, y: nums, dx: nums, dy: nums, width: nums, height: nums, rx: nums, ry: nums, r: nums, cx: nums, cy: nums, x1: nums, y1: nums, x2: nums, y2: nums,
      points: ['0 0 10 10', '0,0,10,10,20', '1e2 1e2 50 50', '0 0 nan 1'], d: ['M0 0 L10 10', 'M0 0 L1e400 1', 'M 0 0 A 5 5 0 0 1 10 10 Z', 'L0 0', 'M0 0 url(x)', 'M0 0 h10 v10 z m1 1'],
      transform: ['translate(10)', 'rotate(45 10 10)', 'scale(2,3)', 'matrix(1 0 0 1 0 0)', 'skewX(10)', 'translate(1) expression(x)', 'rotate(1e6)', 'scale(0)'],
      fill: paints, stroke: paints, 'stroke-width': nums, 'stroke-dasharray': ['none', '1 2', '-1', '0.0001'], opacity: ['0', '0.5', '1', '2'], 'font-size': nums,
      'font-weight': ['bold', '700', '450', 'bolder'], 'font-family': ['body', 'mono', 'Comic Sans', 'body;x'], 'text-anchor': ['start', 'middle', 'end', 'MIDDLE'],
      'letter-spacing': nums, 'text-decoration': ['underline', 'blink'], 'stroke-linecap': ['butt', 'round', 'square'],
      onload: ['alert(1)'], href: ['javascript:alert(1)'], 'xlink:href': ['#a'], style: ['fill:red'], class: ['a'], id: ['a'], Fill: ['ink'], 'xml:space': ['preserve'],
    };
    const elements = ['g', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text', 'tspan', 'script', 'image', 'use', 'foreignObject', 'a', 'style', 'Rect', 'svg:rect', 'animate', 'title'] as const;
    const forbidden = ['onload', 'href', 'xlink:href', 'style', 'class', 'id', 'Fill', 'xml:space'];
    const validElements = ['g', 'rect', 'text', 'circle', 'path', 'line', 'polygon', 'tspan', 'ellipse', 'polyline'] as const;

    let accepted = 0;
    const outputs: string[] = [];
    for (const seed of [693, 7, 2026, 11, 12]) {
      let state = seed >>> 0;
      const random = (): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let value = state;
        value = Math.imul(value ^ (value >>> 15), value | 1);
        value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
        return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
      };
      const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
      const escapeValue = (value: string, quote: string): string => (random() < 0.85 ? value.replaceAll(quote, quote === '"' ? '&quot;' : '&apos;') : value);
      const element = (depth: number): string => {
        const name = depth > 0 && random() < 0.3 ? 'tspan' : random() < 0.9 ? pick(validElements) : pick(elements);
        const names = random() < 0.9 ? Object.keys(attrs).filter((attribute) => !forbidden.includes(attribute)) : Object.keys(attrs);
        let written = '';
        const count = Math.floor(random() * 5);
        for (let index = 0; index < count; index += 1) {
          const attribute = pick(names);
          const quote = random() < 0.8 ? '"' : "'";
          written += ` ${attribute}=${quote}${escapeValue(pick(attrs[attribute]!), quote)}${quote}`;
        }
        if (name === 'text' || name === 'tspan') {
          let inside = '';
          const runs = 1 + Math.floor(random() * 3);
          for (let index = 0; index < runs; index += 1) inside += random() < 0.3 && depth < 4 ? element(depth + 1) : pick(words);
          return `<${name} x="${10 + Math.floor(random() * 200)}" y="${30 + Math.floor(random() * 700)}" font-size="${12 + Math.floor(random() * 20)}"${written}>${inside}</${name}>`;
        }
        if (name === 'g' && depth < 4) {
          let inside = '';
          const runs = Math.floor(random() * 3);
          for (let index = 0; index < runs; index += 1) inside += element(depth + 1);
          return `<g${written}>${inside}</g>`;
        }
        return `<${name}${written}/>`;
      };
      const mutate = (source: string): string => {
        if (random() < 0.97) return source;
        const chars = ['<', '>', '&', '"', "'", '\u0000', '\uFFFE', '<![CDATA[x]]>', '<!DOCTYPE x>', '<?pi?>', '&ent;', '</g>', ' ', '\u202e', 'é', '&#x41;'];
        const at = Math.floor(random() * source.length);
        return source.slice(0, at) + pick(chars) + source.slice(at);
      };
      for (let round = 0; round < 600; round += 1) {
        let body = '<rect x="0" y="0" width="390" height="844" fill="paper"/>';
        const count = 1 + Math.floor(random() * 6);
        for (let at = 0; at < count; at += 1) body += element(0);
        const source = mutate(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844"><title>${pick(words)} t</title><desc>${pick(words)} d</desc>${body}</svg>`);
        let checked;
        try {
          checked = checkDrawing(source);
        } catch (error) {
          expect(error, `seed ${seed} round ${round}`).toBeInstanceOf(DrawingError);
          continue;
        }
        accepted += 1;
        const stored = readStoredDrawing(JSON.parse(JSON.stringify(checked.drawing)) as unknown);
        expect(JSON.stringify(stored)).toBe(JSON.stringify(checked.drawing));
        for (const theme of ['light', 'dark'] as const) outputs.push(drawingSvg(stored, theme));
      }
    }
    expect(accepted).toBeGreaterThan(20);
    expect(outputs).toHaveLength(accepted * 2);
    const script = [
      'import sys, json, xml.parsers.expat',
      'outputs = json.load(sys.stdin)',
      'bad = []',
      'for index, text in enumerate(outputs):',
      '    parser = xml.parsers.expat.ParserCreate()',
      '    try:',
      '        parser.Parse(text.encode("utf-8"), True)',
      '    except Exception as error:',
      '        bad.append(f"{index}: {error}")',
      'if bad:',
      '    print("\\n".join(bad[:5]))',
      '    sys.exit(1)',
      'print(len(outputs))',
    ].join('\n');
    const parsed = spawnSync('python3', ['-c', script], { input: JSON.stringify(outputs), encoding: 'utf-8', maxBuffer: 8 * 1024 * 1024 });
    expect(parsed.error, String(parsed.error)).toBeUndefined();
    expect(parsed.status, `expat refused: ${parsed.stdout}\n${parsed.stderr}`).toBe(0);
    expect(parsed.stdout.trim()).toBe(String(outputs.length));
  });
});

describe('the drawing in roles/margo.md', () => {
  it('is one GC takes as it is written there, with nothing to say about its look', () => {
    const role = readFileSync(join(import.meta.dirname, '..', 'roles', 'margo.md'), 'utf-8');
    const example = /A phone screen:\n\n```\n([\s\S]*?)\n```/.exec(role)?.[1];
    expect(example).toMatch(/^<svg /);
    const checked = checkDrawing(example!);
    expect(checked.hints).toEqual([]);
    expect(checked.drawing.title).toBe('Pantry Pal: the shared list');
    expect(checked.reads).toEqual(['Our pantry', 'Shared with Sam · updated just now', 'RUNNING LOW', 'Oat milk · 1 left', 'Coffee beans · almost out', 'IN THE PANTRY', 'Pasta · 3 bags', 'Tinned tomatoes · 5 tins', 'Rice · 1 bag', 'Olive oil · half a bottle', 'Scan to add']);
  });
});

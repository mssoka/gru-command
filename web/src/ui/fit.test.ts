// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { showWhileItFits as fitFor } from './fit.js';

/**
 * The tagline is shown by measurement (#693): the bar is measured with and
 * without it, and it shows only where it costs the bar nothing. happy-dom
 * lays nothing out, so the boxes are stand-ins: the bar is one row while
 * its pieces fit in `room`, two rows when they do not.
 */

const stops: (() => void)[] = [];

/** Each test's measuring stops after it: none listens on into the next. */
function showWhileItFits(bar: HTMLElement, holder: HTMLElement): () => void {
  const stop = fitFor(bar, holder);
  stops.push(stop);
  return stop;
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const TAGLINE = 126;

function bar(room: { width: number }) {
  const node = document.createElement('header');
  const holder = document.createElement('span');
  const pill = document.createElement('span');
  pill.textContent = 'x'.repeat(80);
  node.append(holder, pill);
  document.body.append(node);
  let reads = 0;
  node.getBoundingClientRect = () => {
    reads += 1;
    // A measurement that sets itself off again would never end: stop it,
    // and the count of reads shows it.
    if (reads > 40) for (const stop of stops) stop();
    // 10px a letter in the pill, plus the tagline while it is shown.
    const used = (pill.textContent ?? '').length * 10 + (holder.dataset['fit'] === 'shown' ? TAGLINE : 0);
    return { height: used > room.width ? 104 : 58 } as DOMRect;
  };
  return { node, holder, pill, reads: () => reads };
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe('showWhileItFits', () => {
  it('shows it where it adds no height and hides it where it would add a row, measured again on a resize', () => {
    const room = { width: 1000 };
    const { node, holder } = bar(room);
    showWhileItFits(node, holder);
    // 800 + 126 fits in 1000.
    expect(holder.dataset['fit']).toBe('shown');
    room.width = 900;
    window.dispatchEvent(new Event('resize'));
    expect(holder.dataset['fit']).toBe('hidden');
    // Exactly as much room as it needs: it adds nothing, so it shows.
    room.width = 926;
    window.dispatchEvent(new Event('resize'));
    expect(holder.dataset['fit']).toBe('shown');
  });

  it('hides it where the bar keeps its height but another piece drops a row or is squeezed; an empty spacer is only room', () => {
    const room = { width: 2000 };
    const { node, holder, pill } = bar(room);
    const button = document.createElement('button');
    button.textContent = '⚙️';
    const spacer = document.createElement('span');
    node.append(spacer, button);
    const shown = (): boolean => holder.dataset['fit'] === 'shown';
    // The spacer gives the tagline its room: only the room changes.
    spacer.getBoundingClientRect = () => ({ top: 0, width: shown() ? 74 : 200, height: 0 }) as DOMRect;
    let drops = false;
    button.getBoundingClientRect = () => ({ top: shown() && drops ? 60 : 10, width: 38, height: 38 }) as DOMRect;
    let squeezed = false;
    pill.getBoundingClientRect = () => ({ top: 10, width: shown() && squeezed ? 300 : 426, height: 30 }) as DOMRect;
    const stop = showWhileItFits(node, holder);
    expect(holder.dataset['fit']).toBe('shown');
    stop();
    // Two rows either way: the button drops to the second beside the pill.
    drops = true;
    showWhileItFits(node, holder);
    expect(holder.dataset['fit']).toBe('hidden');
    drops = false;
    // The pill cuts more of its readings to make the room.
    squeezed = true;
    window.dispatchEvent(new Event('resize'));
    expect(holder.dataset['fit']).toBe('hidden');
    squeezed = false;
    window.dispatchEvent(new Event('resize'));
    expect(holder.dataset['fit']).toBe('shown');
  });

  it('measures again when anything in the bar changes, and its own writes never set it off again', async () => {
    const room = { width: 1000 };
    const { node, holder, pill, reads } = bar(room);
    showWhileItFits(node, holder);
    expect(holder.dataset['fit']).toBe('shown');
    expect(reads()).toBe(2);
    // The pill grows (a busier wake chip) without the bar being resized.
    pill.textContent = 'x'.repeat(88);
    await flush();
    expect(holder.dataset['fit']).toBe('hidden');
    // One measurement (two reads) for the change, and none after it.
    expect(reads()).toBe(4);
    await flush();
    await flush();
    expect(reads()).toBe(4);
    // The pill shrinks again: room comes back without a resize too.
    pill.textContent = 'x'.repeat(80);
    await flush();
    expect(holder.dataset['fit']).toBe('shown');
  });

  it('measures again when the bar is resized another way, and stops when told to', async () => {
    let resized: (() => void) | null = null;
    const observed: Element[] = [];
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        resized = callback;
      }

      observe(target: Element): void {
        observed.push(target);
      }

      disconnect(): void {
        resized = null;
      }
    });
    const room = { width: 1000 };
    const { node, holder, pill, reads } = bar(room);
    const stop = showWhileItFits(node, holder);
    expect(observed).toEqual([node]);
    // A scrollbar takes 15px: no window resize, only the bar's own size.
    room.width = 920;
    (resized as (() => void) | null)?.();
    expect(holder.dataset['fit']).toBe('hidden');
    stop();
    expect(resized).toBeNull();
    const before = reads();
    room.width = 2000;
    window.dispatchEvent(new Event('resize'));
    pill.textContent = 'x';
    await flush();
    expect(reads()).toBe(before);
    expect(holder.dataset['fit']).toBe('hidden');
  });
});

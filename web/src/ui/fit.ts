/**
 * Show an optional piece of a bar only while it costs the bar nothing
 * (#693: the "ONE GRU · ONE WINDOW" tagline beside the PLAN | BUILD
 * switch). Fixed width bands cannot promise that: the health pill, the wake
 * chip and the plan names change the room there is.
 *
 * It costs nothing when, shown, the bar is no taller and nothing else in it
 * moves to another row, grows or shrinks: only the room between the pieces
 * gives. (A bar of two rows can stay as tall while a button drops to the
 * second, and a health pill can cut more of its readings without growing.)
 * An empty element is room, not a piece.
 *
 * `holder.dataset.fit` is "shown" or "hidden"; the stylesheet says how each
 * looks. Both are measured in one synchronous pass, so nothing is painted
 * between the two reads and it never flickers. The answer depends only on
 * the bar's width and contents, never on the state it was in, so measuring
 * again gives the same answer and it never swings back and forth.
 *
 * It is measured again when the window is resized (before the frame is
 * laid out, so the bar is never drawn in the wrong state), when the bar's
 * size changes any other way (a scrollbar coming or going), and when
 * anything inside the bar changes, which may not resize it at all.
 */
export function showWhileItFits(bar: HTMLElement, holder: HTMLElement): () => void {
  const view = bar.ownerDocument.defaultView;
  let contents: MutationObserver | null = null;
  const layout = (): string => {
    const sizes = [bar.getBoundingClientRect().height];
    for (const piece of bar.children) {
      if (piece.contains(holder) || (piece.childElementCount === 0 && (piece.textContent ?? '').trim() === '')) continue;
      const box = piece.getBoundingClientRect();
      sizes.push(box.top, box.width, box.height);
    }
    return sizes.join(' ');
  };
  const fit = (): void => {
    // Shown first and hidden last, and shown again only when the two are
    // equal: the last layout forced is always the one drawn, so the bar's
    // other observers are never handed a size it does not keep.
    holder.dataset['fit'] = 'shown';
    const withIt = layout();
    holder.dataset['fit'] = 'hidden';
    if (layout() === withIt) holder.dataset['fit'] = 'shown';
    // The two writes above are its own, not a change to the bar's contents.
    contents?.takeRecords();
  };
  contents = typeof MutationObserver === 'undefined' ? null : new MutationObserver(fit);
  const size = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
  fit();
  view?.addEventListener('resize', fit);
  contents?.observe(bar, { subtree: true, childList: true, characterData: true, attributes: true });
  size?.observe(bar);
  return () => {
    view?.removeEventListener('resize', fit);
    contents?.disconnect();
    size?.disconnect();
  };
}

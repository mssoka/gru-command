/**
 * The top bar's measured height, for whatever sits or scrolls under it
 * (#693). On both pages the bar is the only sticky chrome, and it wraps by
 * fit: on BUILD the health pill takes a row of its own, on PLAN the plan
 * picker does, on a phone the PLAN and BUILD tabs take theirs, and page zoom
 * moves them all. So the bar's own size drives the re-measure, not only
 * window resizes. `--chrome-h` on the root carries it; the stylesheets keep a
 * fallback for the first paint, before the first measure. Returns the
 * measure, for a caller that also re-measures on its own events.
 */
export function watchChromeHeight(bar: HTMLElement, root: HTMLElement): () => void {
  const measure = (): void => {
    const height = bar.offsetHeight;
    if (height > 0) root.style.setProperty('--chrome-h', `${height}px`);
  };
  measure();
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(bar);
  return measure;
}

/**
 * The banners' height above the console (`#banners`: "Connecting to Gru…",
 * "Reconnecting…", "Connection lost…", "Board unavailable…"). They push the
 * console, and the sticky crew rail with it, down the page while it is at
 * its top, so the rail's window is that much shorter and its foot still
 * ends above the Gru button. `--banners-h` on the root carries it, 0px when
 * none shows; the stack's own size drives the re-measure, as a banner comes,
 * goes or wraps.
 */
export function watchBannerHeight(stack: HTMLElement, root: HTMLElement): void {
  const measure = (): void => {
    root.style.setProperty('--banners-h', `${stack.offsetHeight}px`);
  };
  measure();
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(stack);
}

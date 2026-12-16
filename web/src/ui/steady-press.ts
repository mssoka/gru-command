/**
 * A pointer press counts only on a control that has held still (#714).
 *
 * Pressing one control can change the layout around it: "details" opens
 * the calm readings, the bar re-places the health pill, and the control
 * beside it moves. A double-click then lands its second press on whatever
 * moved under the pointer: Update Now, a restart. So a pointer press on a
 * guarded control counts only when the control has been where it is, and
 * drawn, for STEADY_MS before the press began. Keyboard presses (and
 * programmatic clicks, `detail` 0) always count: the control has the focus,
 * nothing moved it under anything. An ignored press does nothing and says
 * nothing.
 */

/** How long a control must have held still for a pointer press to count. */
export const STEADY_MS = 600;

export interface SteadyPress {
  /** Whether this click counts. Call it first in the control's handler. */
  counts(event: MouseEvent): boolean;
  /** Reads where the control is now: a new place, or a first showing,
   * starts the wait. The watcher calls it on every change it sees. */
  check(): void;
}

/** Where the control is laid out inside `area`, or null when it is not
 * drawn. Layout offsets, not the drawn box: a button's hover lift and
 * press are transforms, and they are not moves. */
function placeOf(control: HTMLElement | null, area: HTMLElement): string | null {
  if (control === null || !control.isConnected || control.offsetParent === null) return null;
  let left = 0;
  let top = 0;
  for (let node: Element | null = control; node instanceof HTMLElement && node !== area; node = node.offsetParent) {
    left += node.offsetLeft;
    top += node.offsetTop;
  }
  return `${String(left)},${String(top)},${String(control.offsetWidth)},${String(control.offsetHeight)}`;
}

/**
 * Watches the control `find` returns (it may be rebuilt on every render,
 * so it is found again each time) inside `area`: every change in the area,
 * a resize of the window or the area, and the press itself read where it
 * is. `now` is the clock presses and changes are timed by.
 */
export function watchSteadyPress(
  area: HTMLElement,
  find: () => HTMLElement | null,
  win: Window & typeof globalThis,
  now: () => number = () => win.performance.now(),
): SteadyPress {
  let place: string | null = null;
  let movedAt = Number.NEGATIVE_INFINITY;
  let pressedAt: number | null = null;
  const check = (): void => {
    const next = placeOf(find(), area);
    if (next !== null && next !== place) movedAt = now();
    place = next;
  };
  check();
  new win.MutationObserver(check).observe(area, { subtree: true, childList: true, attributes: true, characterData: true });
  if (typeof win.ResizeObserver !== 'undefined') new win.ResizeObserver(check).observe(area);
  win.addEventListener('resize', () => win.requestAnimationFrame(check));
  // A press starts at its pointerdown. The control is read again there, so
  // a move no change announced still counts as a move.
  area.addEventListener(
    'pointerdown',
    (event) => {
      const control = find();
      check();
      pressedAt = control !== null && event.target instanceof Node && control.contains(event.target) ? now() : null;
    },
    { capture: true },
  );
  return {
    check,
    counts: (event) => {
      if (event.detail === 0) return true;
      check();
      const at = pressedAt ?? now();
      pressedAt = null;
      return at - movedAt >= STEADY_MS;
    },
  };
}

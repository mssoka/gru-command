/** Tiny DOM helpers — no framework, just terse element construction. */

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function mustGet<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (node === null) throw new Error(`missing element #${id}`);
  return node as T;
}

/** A button that cannot be pressed now keeps the focus: it says so with
 * `aria-disabled` (never `disabled`, which drops the focus to the page),
 * and whoever runs it ignores a press while it is held. */
export function holdButton(button: HTMLButtonElement, held: boolean): void {
  if (held) button.setAttribute('aria-disabled', 'true');
  else button.removeAttribute('aria-disabled');
}

/** Run `draw`, which draws `box`'s contents again, and keep the focus: a
 * control in `box` that had it, if the draw took it out, passes it to its
 * twin (the control with the same `data-focus`), else to `fallback()`. */
export function keepingFocus(box: HTMLElement, draw: () => void, fallback: () => HTMLElement | null): void {
  const active = document.activeElement;
  const had = active instanceof HTMLElement && box.contains(active) ? active : null;
  draw();
  if (had === null || had.isConnected) return;
  const key = had.dataset['focus'];
  const twin = key === undefined ? null : box.querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`);
  (twin ?? fallback())?.focus({ preventScroll: true });
}

// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from 'vitest';
import { STEADY_MS, watchSteadyPress, type SteadyPress } from './steady-press.js';

/** A control laid out at `place` inside an area, on a clock the test sets. */
function setup(): {
  readonly area: HTMLElement;
  readonly guard: SteadyPress;
  readonly at: (ms: number) => void;
  readonly button: () => HTMLButtonElement;
  readonly rebuild: () => void;
  readonly moveTo: (left: number) => void;
  readonly hide: (hidden: boolean) => void;
} {
  let clock = 0;
  let left = 200;
  let shown = true;
  const area = document.createElement('header');
  document.body.append(area);
  const make = (): HTMLButtonElement => {
    const button = document.createElement('button');
    button.className = 'update';
    Object.defineProperty(button, 'offsetParent', { get: () => (shown ? area : null) });
    Object.defineProperty(button, 'offsetLeft', { get: () => left });
    Object.defineProperty(button, 'offsetTop', { get: () => 8 });
    Object.defineProperty(button, 'offsetWidth', { get: () => 96 });
    Object.defineProperty(button, 'offsetHeight', { get: () => 20 });
    return button;
  };
  area.append(make());
  const button = (): HTMLButtonElement => {
    const found = area.querySelector<HTMLButtonElement>('.update');
    if (found === null) throw new Error('test area: no button');
    return found;
  };
  const guard = watchSteadyPress(area, () => area.querySelector<HTMLElement>('.update'), window, () => clock);
  return {
    area,
    guard,
    at: (ms) => {
      clock = ms;
    },
    button,
    // The board builds the button again on every snapshot.
    rebuild: () => button().replaceWith(make()),
    moveTo: (next) => {
      left = next;
    },
    hide: (hidden) => {
      shown = !hidden;
    },
  };
}

const pointer = (): MouseEvent => new MouseEvent('click', { detail: 1 });
const keyboard = (): MouseEvent => new MouseEvent('click', { detail: 0 });
const pressDown = (target: HTMLElement): void => {
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('watchSteadyPress: a pointer press counts only on a control that held still (#714)', () => {
  it('ignores a pointer press until the control has been where it is for 600ms since it appeared', () => {
    const { guard, at } = setup();
    at(STEADY_MS - 1);
    expect(guard.counts(pointer())).toBe(false);
    at(STEADY_MS);
    expect(guard.counts(pointer())).toBe(true);
  });

  it('always counts a keyboard press, even on a control that has just moved', () => {
    const { guard, at, moveTo } = setup();
    at(5_000);
    moveTo(60);
    guard.check();
    at(5_001);
    expect(guard.counts(keyboard())).toBe(true);
    expect(guard.counts(pointer())).toBe(false);
  });

  it('times the press from its pointerdown: a press begun right after a move does not count when it lands later', () => {
    const { guard, at, button, moveTo } = setup();
    at(5_000);
    moveTo(60);
    guard.check();
    at(5_100);
    pressDown(button());
    at(5_700);
    expect(guard.counts(pointer())).toBe(false);
    pressDown(button());
    at(5_710);
    expect(guard.counts(pointer())).toBe(true);
  });

  it('reads the control again at the press, so a move nothing announced still counts as a move', () => {
    const { guard, at, button, moveTo } = setup();
    at(5_000);
    moveTo(60);
    pressDown(button());
    at(5_010);
    expect(guard.counts(pointer())).toBe(false);
  });

  it('takes a control built again in the same place as the one that was there', () => {
    const { guard, at, rebuild } = setup();
    at(5_000);
    rebuild();
    guard.check();
    expect(guard.counts(pointer())).toBe(true);
  });

  it('takes a control shown again as one that has just appeared', () => {
    const { guard, at, hide } = setup();
    at(1_000);
    hide(true);
    guard.check();
    at(5_000);
    hide(false);
    guard.check();
    at(5_000 + STEADY_MS - 1);
    expect(guard.counts(pointer())).toBe(false);
    at(5_000 + STEADY_MS);
    expect(guard.counts(pointer())).toBe(true);
  });
});

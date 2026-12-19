/**
 * The composer textarea's behaviour, shared by Gru's chat and Margo's
 * conversation: Enter sends on a desktop pointer and inserts a newline on
 * touch or with Shift; modifier combos, key auto-repeat and IME composition
 * never send; enterkeyhint follows the pointer; the textarea auto-grows with
 * its content up to the CSS cap and collapses when empty.
 */

export const COARSE_POINTER_QUERY = '(pointer: coarse)';

export interface ComposerBehaviorOptions {
  readonly form: HTMLFormElement;
  readonly input: HTMLTextAreaElement;
  /** The live coarse-pointer query; ChatView keeps the one it already has. */
  readonly coarse?: Pick<MediaQueryList, 'matches' | 'addEventListener'>;
}

export interface ComposerBehavior {
  readonly autosize: () => void;
}

function coarseQuery(): Pick<MediaQueryList, 'matches' | 'addEventListener'> {
  if (typeof window.matchMedia === 'function') {
    try {
      return window.matchMedia(COARSE_POINTER_QUERY);
    } catch {
      // Fall through to a fine-pointer query.
    }
  }
  return { matches: false, addEventListener: () => {} };
}

export function wireComposerBehavior(options: ComposerBehaviorOptions): ComposerBehavior {
  const { form, input } = options;
  const coarse = options.coarse ?? coarseQuery();
  // True while an Enter press that was intercepted (sent) is still held
  // down: its auto-repeats must keep suppressing the native default even
  // when modifiers change mid-hold.
  let enterPressSent = false;

  const setEnterKeyHint = (): void => {
    input.setAttribute('enterkeyhint', coarse.matches ? 'enter' : 'send');
  };

  /** Grow the composer to fit its content (one row at rest); the CSS
   * `max-height` cap clamps it, then the textarea scrolls internally.
   * An empty composer gets NO inline height: intrinsic rows="1" sizing is
   * one row, and Chromium folds a WRAPPED placeholder (narrow sheet) into
   * scrollHeight when collapsed — placeholder must never drive layout. */
  const autosize = (): void => {
    if (input.value === '') {
      input.style.removeProperty('height');
      return;
    }
    input.style.height = '0';
    const borders = input.offsetHeight - input.clientHeight;
    input.style.height = `${input.scrollHeight + borders}px`;
  };

  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    if (event.repeat) {
      if (enterPressSent) event.preventDefault();
      return;
    }
    enterPressSent = false;
    if (event.shiftKey) return;
    if (coarse.matches) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    enterPressSent = true;
    form.requestSubmit();
  });
  input.addEventListener('keyup', (event) => {
    if (event.key === 'Enter') enterPressSent = false;
  });
  input.addEventListener('input', autosize);
  window.addEventListener('resize', autosize);
  setEnterKeyHint();
  if (typeof coarse.addEventListener === 'function') coarse.addEventListener('change', setEnterKeyHint);
  autosize();
  return { autosize };
}

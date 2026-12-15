/**
 * The Plan room page (#693) — boot & wiring. Its own address (`/plan`,
 * `/plan/<planId>`), so it opens in a second tab or on a phone; it shares
 * BUILD's pairing and theme, and talks to the plan routes only.
 */

import './styles/tokens.css';
import './styles/components.css';
import './styles/plan-room.css';

import { safeStorage } from './lib/chat-storage.js';
import { PAIRING_TOKEN_KEY } from './lib/pairing-token.js';
import { PlanClient } from './lib/plan-client.js';
import { applyTheme, getTheme, setTheme } from './theme.js';
import { mustGet } from './ui/dom.js';
import { PlanRoomView, planIdFromPath, planPath, type PlanRoomRouter } from './ui/plan-room.js';

const storage = safeStorage(() => window.localStorage);
applyTheme(document, getTheme(storage));

const themeToggle = mustGet<HTMLButtonElement>('theme-toggle');
const paintThemeToggle = (): void => {
  themeToggle.textContent = getTheme(storage) === 'dark' ? '☀️' : '🌙';
};
paintThemeToggle();
themeToggle.addEventListener('click', () => {
  const next = getTheme(storage) === 'dark' ? 'light' : 'dark';
  setTheme(storage, next);
  applyTheme(document, next);
  paintThemeToggle();
});

function showPairing(text: string): void {
  mustGet('plan-pairing-text').textContent = text;
  mustGet('plan-pairing').hidden = false;
  mustGet('plan-room').hidden = true;
  mustGet('plan-picker-mount').replaceChildren();
}

const router: PlanRoomRouter = {
  current: () => planIdFromPath(location.pathname),
  go: (planId, replace) => {
    const path = planPath(planId);
    if (location.pathname === path) return;
    if (replace) history.replaceState(null, '', path);
    else history.pushState(null, '', path);
  },
  listen: (onChange) => window.addEventListener('popstate', onChange),
};

const token = storage.getItem(PAIRING_TOKEN_KEY);
if (token === null || token === '') {
  showPairing('This browser is not paired yet. Pair it in BUILD; the Plan room uses the same pairing.');
} else {
  const view = new PlanRoomView({
    root: mustGet('plan-room'),
    pickerRoot: mustGet('plan-picker-mount'),
    client: new PlanClient({ token, host: location.host, secure: location.protocol === 'https:' }),
    router,
    storage,
    // The question deck mounts here once it is built (web/src/ui/plan-deck.ts).
    mountDeck: null,
    onUnauthorized: showPairing,
  });
  void view.start();
  // A slept tab may hold a stream that died without a word: open it again.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') view.wake();
  });
  window.addEventListener('online', () => view.wake());
}

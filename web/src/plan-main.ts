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
import { showWhileItFits } from './ui/fit.js';
import { mountPlanDeck } from './ui/plan-deck.js';
import { PlanRoomView, planIdFromPath, planPath, type PlanRoomRouter } from './ui/plan-room.js';

const storage = safeStorage(() => window.localStorage);
applyTheme(document, getTheme(storage));

// The tagline beside PLAN | BUILD shows only where it costs the bar
// nothing: the plan names in the picker change the room it has.
showWhileItFits(mustGet('command-bar'), mustGet('command-bar-sub'));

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
    mountDeck: mountPlanDeck,
    onUnauthorized: showPairing,
  });
  void view.start();
  // A slept tab may hold a stream that died without a word: open it again.
  view.wakeOn(document, window);
}

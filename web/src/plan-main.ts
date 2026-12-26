/**
 * The Plan room page (#693) — boot & wiring. Its own address (`/plan`,
 * `/plan/<planId>`), so it opens in a second tab or on a phone; it shares
 * BUILD's pairing and theme, and talks to the plan routes only.
 */

import './styles/tokens.css';
import './styles/components.css';
import './styles/plan-room.css';

import { BoardClient } from './lib/board-client.js';
import { safeStorage } from './lib/chat-storage.js';
import { ownerRows } from './lib/owner-band.js';
import { PAIRING_TOKEN_KEY } from './lib/pairing-token.js';
import { PlanClient } from './lib/plan-client.js';
import { allPlansAsked, boardAsked, buildAsked, cardAsked, deckAsked, PLAN_ALL_HREF, PLAN_BOARD_PARAM, PLAN_BUILD_PARAM, PLAN_CARD_PARAM, PLAN_DECK_PARAM } from './lib/plan-stage.js';
import { applyTheme, getTheme, setTheme } from './theme.js';
import { watchChromeHeight } from './ui/chrome-height.js';
import { mustGet } from './ui/dom.js';
import { mountPlanDeck } from './ui/plan-deck.js';
import { PlanRoomView, planIdFromPath, planPath, type PlanRoomRouter } from './ui/plan-room.js';
import { paintRoomTabCounts } from './ui/room-tab-counts.js';
import { SplitterController } from './ui/splitters.js';

const storage = safeStorage(() => window.localStorage);
applyTheme(document, getTheme(storage));
// The conversation's height leaves room for the bar as it is drawn (a row
// taller where the picker or the tabs take one of their own).
watchChromeHeight(mustGet('command-bar'), document.documentElement);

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
  all: () => planIdFromPath(location.pathname) === null && allPlansAsked(location.search),
  goAll: () => {
    if (`${location.pathname}${location.search}` !== PLAN_ALL_HREF) history.pushState(null, '', PLAN_ALL_HREF);
  },
  listen: (onChange) => window.addEventListener('popstate', onChange),
};

const token = storage.getItem(PAIRING_TOKEN_KEY);
if (token === null || token === '') {
  showPairing('This browser is not paired yet. Pair it in BUILD; the Plan room uses the same pairing.');
} else {
  // The board's "Open the deck" lands at /plan/<id>?deck=1: the deck opens
  // after the plan's first read, and the query leaves the address so a
  // reload or a link copied later does not open it again.
  const openDeck = deckAsked(location.search);
  const openCard = cardAsked(location.search);
  const openBoard = boardAsked(location.search);
  const openBuild = buildAsked(location.search);
  if (openDeck || openCard !== null || openBoard || openBuild) {
    const address = new URL(location.href);
    address.searchParams.delete(PLAN_DECK_PARAM);
    address.searchParams.delete(PLAN_CARD_PARAM);
    address.searchParams.delete(PLAN_BOARD_PARAM);
    address.searchParams.delete(PLAN_BUILD_PARAM);
    history.replaceState(history.state, '', `${address.pathname}${address.search}${address.hash}`);
  }
  const view = new PlanRoomView({
    root: mustGet('plan-room'),
    pickerRoot: mustGet('plan-picker-mount'),
    client: new PlanClient({ token, host: location.host, secure: location.protocol === 'https:' }),
    router,
    storage,
    mountDeck: mountPlanDeck,
    onUnauthorized: showPairing,
    deckAsked: openDeck,
    buildAsked: openBuild,
    ...(openCard === null ? {} : { cardAsked: openCard }),
    forYouRoot: mustGet('plan-for-you'),
    onCounts: (counts) => {
      const tabs = document.querySelector<HTMLElement>('#command-bar > nav.room-tabs');
      if (tabs !== null) paintRoomTabCounts(tabs, counts);
    },
  });
  void view.start();
  // Margo's pane is BUILD's chat column (owner 2026-12-20): the same
  // boundary, gestures and stored width, so it sits where BUILD's chat does.
  // PLAN has no crew rail; the rail width BUILD stored is left as it is.
  new SplitterController({ root: mustGet('plan-room'), chatHandle: mustGet('plan-splitter'), storage });
  // FOR YOU on PLAN is BUILD's band for the plan shown (owner ruling
  // 2026-12-19, option A): the same board feed BUILD reads, pushed over
  // its socket, so the two never disagree. No request of its own.
  const board = new BoardClient(
    { token, host: location.host, secure: location.protocol === 'https:' },
    {
      connection: () => undefined,
      snapshot: (snapshot) => view.setOwnerRows(ownerRows(snapshot)),
      // The plan routes say when the pairing is refused (onUnauthorized).
      fatal: () => board.stop(),
    },
  );
  board.connect();
  // An answer on this page changes BUILD's rows: read them at once.
  view.onAnswered(() => board.wake());
  // A slept tab may hold a stream that died without a word: open it again.
  view.wakeOn(document, window);
  for (const event of ['visibilitychange', 'online'] as const) {
    (event === 'online' ? window : document).addEventListener(event, () => {
      if (document.visibilityState === 'visible') board.wake();
    });
  }
}

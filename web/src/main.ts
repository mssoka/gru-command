/**
 * Gru Command web shell — boot & wiring (E5).
 * Pairing gate → chat against the socket; theme + banners + settings.
 */

import './styles/tokens.css';
import './styles/components.css';

import { ChatClient, ChatUnavailableError, type ConnectionState } from './lib/chat-client.js';
import { migrateLegacyOutbox, safeStorage } from './lib/chat-storage.js';
import { AttachClient, readFileBytes } from './lib/attach-client.js';
import { IntakeClient } from './lib/intake-client.js';
import { PlanClient } from './lib/plan-client.js';
import { PAIRING_TOKEN_KEY } from './lib/pairing-token.js';
import { IntakeView } from './ui/intake.js';
import { WS_PATH, type ChatAbout, type LoggedFrame } from './lib/protocol.js';
import { BoardClient } from './lib/board-client.js';
import { ownerRows } from './lib/owner-band.js';
import { roomCounts } from './lib/plan-for-you.js';
import { paintRoomTabCounts } from './ui/room-tab-counts.js';
import { applyTheme, getTheme, setTheme } from './theme.js';
import { clearBanner, showBanner } from './ui/banner.js';
import { ChatView, renderConnectionDot } from './ui/chat.js';
import { ExplainerClient } from './lib/explainer-client.js';
import { BoardView } from './ui/board.js';
import { CommandBar, renderChatOnline } from './ui/command-bar.js';
import { CONSOLE_QUERY, ConsoleShell, type ChatPaneHandle } from './ui/console.js';
import { RailStick } from './ui/rail-stick.js';
import { RailTabs } from './ui/rail-tabs.js';
import { SplitterController } from './ui/splitters.js';
import { ToastStack } from './ui/toast.js';
import { TranscriptView } from './ui/transcript.js';
import { mustGet } from './ui/dom.js';
import { watchBannerHeight, watchChromeHeight } from './ui/chrome-height.js';
import { watchHealthRow } from './ui/health-row.js';
import { initPairing, showPairingError } from './ui/pairing.js';
import { initSettings, THEME_EVENT } from './ui/settings.js';
import { OwnerChime } from './ui/owner-chime.js';

const TOKEN_KEY = PAIRING_TOKEN_KEY;

const storage = safeStorage(() => window.localStorage);
// Chat drafts/outbox are tab-scoped: a writer tab must never overwrite a
// read-only tab's queued words. sessionStorage survives reloads in that tab.
// Move and merge the pre-context-controls shared outbox atomically; a failed
// target write leaves the source untouched for a later recovery attempt.
const chatStorage = safeStorage(() => window.sessionStorage);
migrateLegacyOutbox(storage, chatStorage);

// Theme applies before first paint decision; default is light.
applyTheme(document, getTheme(storage));

const secure = location.protocol === 'https:';
const wsUrl = `${secure ? 'wss' : 'ws'}://${location.host}${WS_PATH}`;

let client: ChatClient | null = null;
let chatView: ChatView | null = null;
let intakeView: IntakeView | null = null;
let boardClient: BoardClient | null = null;
let boardView: BoardView | null = null;
let transcriptView: TranscriptView | null = null;
/** E7: the live toast surface — one stack, reused across re-pairs. */
const toastStack = new ToastStack(document.getElementById('toasts'));
/** Owner chime: the ONE sound — needs-owner arrivals only (owner ruling
 * 2026-09-23). Armed by the first user interaction; mute is persisted. */
const ownerChime = new OwnerChime({
  storage,
  indicator: mustGet<HTMLButtonElement>('sound-toggle'),
  bell: mustGet<HTMLButtonElement>('notification-bell'),
});
/** E7: browser Notification permission — requested on the pair gesture,
 * used opportunistically when granted (toasts remain the in-app floor). */
let browserNotifications: NotificationPermission = typeof Notification === 'undefined' ? 'denied' : Notification.permission;

function requestBrowserNotifications(): void {
  if (typeof Notification === 'undefined') return;
  browserNotifications = Notification.permission;
  if (browserNotifications === 'default') {
    void Notification.requestPermission().then((permission) => {
      browserNotifications = permission;
    });
  }
}

/** The live notification surface (E7): toast ALWAYS (in-app floor) +
 * browser notification when permission was granted. */
function surfaceNotification(notification: { id: string; title: string; detail: string | null; severity: string }): () => boolean {
  const onScreen = toastStack.show({
    id: notification.id,
    title: notification.title,
    detail: notification.detail,
    severity: notification.severity === 'error' ? 'error' : 'info',
    onShown: () => {
      /* the receipt is sent by BoardView.sendShown (it owns the client) */
    },
  });
  if (browserNotifications === 'granted') {
    try {
      const browserNotification = new Notification(notification.title, {
        body: notification.detail ?? undefined,
        tag: notification.id,
      });
      browserNotification.addEventListener('click', () => {
        window.focus();
        void browserNotification.close();
      });
      receiptFor(notification.id, 'browser');
    } catch {
      /* some browsers restrict constructor use — the toast already landed */
    }
  }
  return onScreen;
}

/** Post a display receipt for a surface this module owns (browser
 * notifications, chat-side surfaces) — the shown:true doctrine. */
function receiptFor(id: string, surface: string): void {
  void boardClient?.markNotificationShown(id, surface);
}
/** First fatal wins: chat + board share one token, so both sockets fail
 * together — the user sees ONE pairing error, not two racing rewrites. */
let pairingFailed = false;

function failPairing(message: string): void {
  if (pairingFailed) return;
  pairingFailed = true;
  clearBanner('conn');
  storage.removeItem(TOKEN_KEY);
  showPairing();
  // Transport/credential failure does not abandon an ambiguous decision.
  // Disable effects, retaining identities for read-only recovery after pairing.
  intakeView?.bind(null);
  showPairingError(`Pairing failed: ${message}`);
}

// ---------------------------------------------------------------------
// Command bar + cockpit chrome (cockpit rework): the RADAR/ROUND pills, the
// measured chrome height (sticky offsets), and the drag splitters.
// ---------------------------------------------------------------------

const commandBar = new CommandBar();
renderChatOnline('idle');

// Feed the sticky offsets their real height (CSS carries a 100px fallback
// for the pre-measure first paint).
const measureChrome = watchChromeHeight(mustGet('command-bar'), document.documentElement);
// The banners above the console shorten the sticky crew rail's window.
watchBannerHeight(mustGet('banners'), document.documentElement);
// The health pill joins row 1 where it reads there in full (#693).
watchHealthRow(mustGet('command-bar'), mustGet('command-health'), window);

const splitterController = new SplitterController({
  root: mustGet('console'),
  chatHandle: mustGet('splitter-chat'),
  railHandle: mustGet('splitter-rail'),
  storage,
});

// The agents rail's CREW / TRANSCRIPTS tabs (v6).
new RailTabs(mustGet('agents-rail'));

// The crew rail rides the page in the cockpit, no scroll window of its own:
// held at its foot going down, at its top going up (owner, 2026-12-20).
const appMain = mustGet('app-main');
new RailStick({
  rail: mustGet('agents-rail'),
  area: mustGet('console'),
  panes: [mustGet('board-view'), mustGet('chat-main-mount'), mustGet('chat-rail')],
  view: window,
  active: window.matchMedia(CONSOLE_QUERY),
  // Where the sticky panes rest under the command bar (the stylesheet's
  // calc(var(--chrome-h) + 16px), the same gap as PLAN's Margo pane).
  topGap: () => mustGet('command-bar').offsetHeight + 16,
  // The page's own foot gap: the rail's foot rests where the page ends.
  footGap: () => Number.parseFloat(getComputedStyle(appMain).paddingBottom),
});

/** Keep the splitter bounds and the sticky offsets in step with the
 * viewport (the shell's matchMedia owns the FAB contract). */
function syncCockpit(): void {
  splitterController.sync();
  measureChrome();
}
syncCockpit();
window.addEventListener('resize', syncCockpit);

// ---------------------------------------------------------------------
// Console shell (board UX v5/v6): board first, chat as pane or overlay.
// At/above 1100px the estate is the cockpit — chat | board | agents-rail
// with drag splitters — and the FAB toggles the chat pane; below it the
// board carries the page and the FAB opens the chat overlay (SPEC ruling
// 11's dashboard-first stance, extended to laptop widths). The command
// bar carries no lens toggle (v6.1): the chat pane is always docked on
// desktop, the board is always on the page, and the FAB owns mobile chat.
// ---------------------------------------------------------------------

/** The shell drives the chat through this handle; the view is created at
 * pair time, so before that every call is a no-op. */
const chatPaneHandle: ChatPaneHandle = {
  focusComposer: () => chatView?.focusComposer(),
  openSheet: () => chatView?.openSheet(),
  closeSheet: () => chatView?.closeSheet(),
  setPaneCollapsed: (collapsed) => chatView?.setPaneCollapsed(collapsed),
};

// The shell owns the FAB/rail/collapse gestures itself; main only
// constructs it (the chat view is handed over through the handle above).
const consoleShell = new ConsoleShell({
  root: mustGet('console'),
  fab: mustGet<HTMLButtonElement>('gru-fab'),
  rail: mustGet<HTMLButtonElement>('chat-rail'),
  collapseButton: mustGet<HTMLButtonElement>('chat-collapse'),
  chat: chatPaneHandle,
  storage,
});

// Pairing replaces the whole app surface (it precedes any authed view).
function showPairing(): void {
  // A modal over the board would stay over (and block) the pairing screen.
  boardView?.closeOverlays();
  mustGet('pairing-view').hidden = false;
  mustGet('console').hidden = true;
  mustGet('chat-view').hidden = true;
  mustGet('board-view').hidden = true;
  mustGet('gru-fab').hidden = true;
}

function onConnection(state: ConnectionState): void {
  // The chat socket's state is the chat pane's badge; RADAR's dot belongs
  // to the board socket (its word reads the board state beside it).
  renderChatOnline(state);
  // `open` is emitted at auth_ok, just before the required fresh context
  // snapshot. Keep stale controls disabled until that snapshot arrives.
  if (state !== 'open') chatView?.setControlsConnected(false);
  if (state === 'reconnecting' || state === 'offline') {
    chatView?.markStreamIncomplete();
    showBanner(
      'conn',
      'work',
      state === 'reconnecting'
        ? 'Reconnecting to Gru — messages stay queued in this tab…'
        : 'Connection lost — typed words stay queued in this tab.',
    );
  } else if (state === 'connecting' || state === 'authenticating') {
    showBanner('conn', 'info', 'Connecting to Gru…');
  } else if (state === 'open') {
    clearBanner('conn');
  }
}

function startChat(token: string): void {
  pairingFailed = false;
  mustGet('pairing-view').hidden = true;
  // v5: the board is always on the page; the chat panel is the console
  // pane (>=1280) or the overlay sheet (below). The FAB is live once
  // paired — there is no unpaired app surface to float over.
  mustGet('console').hidden = false;
  mustGet('chat-view').hidden = false;
  mustGet('board-view').hidden = false;
  mustGet('gru-fab').hidden = false;
  // The console has real layout now: re-clamp/refresh the pane sizes and
  // the measured chrome (the constructor ran while the console was hidden).
  syncCockpit();
  chatView ??= new ChatView((text, attachments) => {
    if (client === null) return false;
    client.send(text, attachments); // throws surface in the composer's guard
    return true;
  });
  // The ONE attach flow's resolution surface (SPEC ruling 19): bound per
  // pair — the token rotates with re-pairing, the view stays.
  const attachClient = new AttachClient({ token, host: location.host, secure });
  chatView.bindAttach({
    browse: (path) => attachClient.browse(path),
    upload: async (file) => attachClient.upload(file.name, await readFileBytes(file)),
  });
  // Gru's "How it works" drawings: their cards read the drawing with this
  // pairing's token and ask about a step through this pairing's chat.
  const explainers = new ExplainerClient({ token, host: location.host, secure });
  chatView.bindDrawings({
    read: (id) => explainers.get(id),
    ask: askGru,
    openChat: () => consoleShell.openChat(),
  });
  intakeView ??= new IntakeView(mustGet('intake-mount'), chatView, {
    getItem: (key) => window.sessionStorage.getItem(key),
    setItem: (key, value) => window.sessionStorage.setItem(key, value),
    removeItem: (key) => window.sessionStorage.removeItem(key),
  });
  intakeView.bind(new IntakeClient({ token, host: location.host, secure }));
  client?.stop();
  let replaying = false;
  let contextReady = false;
  client = new ChatClient(
    { token, host: location.host, secure, storage: chatStorage },
    {
      connection: onConnection,
      messageStatus: (message) => chatView?.upsertMessage(message),
      frame: (frame: LoggedFrame) => chatView?.addFrame(frame, !replaying),
      replayStart: (full) => {
        replaying = true;
        contextReady = false;
        if (full) {
          chatView?.reset();
          // reset() wipes the DOM — re-render locally-queued bubbles so a
          // never-delivered typed word stays visible during replay.
          for (const message of client?.getMessages() ?? []) {
            if (message.status !== 'acked') chatView?.upsertMessage({ ...message });
          }
        }
      },
      replayEnd: () => {
        replaying = false;
        chatView?.setControlsConnected(contextReady);
      },
      context: (snapshot) => {
        contextReady = true;
        chatView?.setContext(snapshot);
        // The authoritative snapshot arrives before replay by contract, but
        // controls cannot be sent until replay has reached its high-water.
        chatView?.setControlsConnected(!replaying);
      },
      controlResult: (result) => chatView?.showControlResult(result),
      contextEvent: (event) => chatView?.showContextEvent(event),
      epochChange: () => {
        chatView?.reset();
        // A durable boundary retains only browser-local, never-sent words.
        for (const message of client?.getMessages() ?? []) {
          if (message.status === 'queued') chatView?.upsertMessage({ ...message });
        }
      },
      fatal: (message) => {
        failPairing(message);
      },
    },
  );
  if (client.hasPendingNewChat()) chatView.restorePendingNewChat();
  chatView.bindControls((action) => {
    if (client === null) return false;
    try {
      client.requestControl(action);
      return true;
    } catch {
      return false;
    }
  });
  client.connect();
  startBoard(token);
}

/** FOR YOU "Ask Gru": the board's one way into the chat, through this
 * pairing's client (the same socket, outbox and acks as a typed message). */
function askGru(text: string, about: ChatAbout): Promise<{ readonly at: string | null }> {
  if (client === null) throw new ChatUnavailableError('Gru’s chat is not connected, so nothing was sent.');
  return client.ask(text, about);
}

/** Transcript refresh is signature-gated: only agent identity/file
 * changes (not every snapshot push) warrant re-listing transcripts. */
let transcriptSignature = '';

function startBoard(token: string): void {
  boardView ??= new BoardView(
    (request) => {
      void transcriptView?.open({
        file: request.file,
        role: '',
        sizeBytes: 0,
        modifiedAt: '',
        agentId: null,
        agentLabel: request.label,
      });
    },
    null, // the client is bound below — one source of truth, rebound per pair
    storage, // card disclosure persists per job (safeStorage-wrapped localStorage)
    () => consoleShell.openChat(), // "Discuss with Gru"
  );
  boardView.bindChatAsk(askGru);
  boardClient?.stop();
  // The stop above reports `offline` while the old client is still current:
  // the command bar starts this pairing's RADAR fresh.
  commandBar.reset();
  // Every callback checks it still belongs to the CURRENT board client:
  // work an older pairing started (a fetch, a late 401) never touches this
  // session.
  const current: BoardClient = new BoardClient(
    { token, host: location.host, secure },
    {
      connection: (state) => {
        if (boardClient !== current) return;
        // The board degrades to its last snapshot; the nav dot carries the
        // connection truth — including the stale window that used to read
        // as "open" while the board was frozen. Last-known actions and
        // visibility receipts stay read-only until a fresh snapshot arrives.
        renderConnectionDot(state);
        boardView?.setSocketState(state);
        if (state === 'stale' || state === 'reconnecting' || state === 'offline') {
          boardView?.markSnapshotStale();
        }
        commandBar.setBoardState(state);
      },
      unavailable: (message) => {
        if (boardClient !== current) return;
        boardView?.markUnavailable(message);
        showBanner('board-unavailable', 'work', `Board unavailable — rows and counts are last-known. ${message}`);
      },
      snapshot: (snapshot, source) => {
        if (boardClient !== current) return;
        clearBanner('board-unavailable');
        boardView?.render(snapshot, source);
        // The PLAN and BUILD tabs' counts, from FOR YOU's rows (the Plan
        // page counts the same rows the same way).
        const tabs = document.querySelector<HTMLElement>('#command-bar > nav.room-tabs');
        if (tabs !== null) paintRoomTabCounts(tabs, roomCounts(ownerRows(snapshot)));
        chatView?.setManagedRepositoryNames(snapshot.repoOverview?.rows.map(({ key }) => key) ?? []);
        commandBar.setSnapshot(snapshot);
        // State joins the signature: a live agent turning disposed must
        // re-list transcripts so the collapsed rows move behind the toggle.
        const disposedAgents = new Set(
          snapshot.agents.filter((agent) => agent.state === 'disposed').map((agent) => agent.id),
        );
        const signature = snapshot.agents
          .map((agent) => `${agent.id}:${agent.state}:${agent.sessionFile ?? ''}`)
          .join('|');
        if (signature !== transcriptSignature) {
          transcriptSignature = signature;
          transcriptView?.refreshList(disposedAgents);
        }
      },
      fatal: (message) => {
        if (boardClient !== current) return;
        failPairing(message);
      },
    },
  );
  boardClient = current;
  // E7: the view gains the live client (receipts + acks) and the toast
  // surface for newly-arrived notifications. New arrivals also ring the
  // owner chime — it decides on routing (needs-owner only) and throttle.
  boardView.bindClient(boardClient);
  boardView.setPlanClient(new PlanClient({ token, host: location.host, secure }));
  boardView.setToastHandler((notification) => {
    const onScreen = surfaceNotification(notification);
    ownerChime.notify(notification);
    return onScreen;
  });
  // Rebound on EVERY startBoard: a re-pair mints a fresh client, and a
  // stale view holding the old client would 401-and-bounce valid sessions.
  transcriptView = new TranscriptView(boardClient, mustGet('board-transcripts'));
  boardClient.connect();
}

function pair(token: string): void {
  storage.setItem(TOKEN_KEY, token);
  requestBrowserNotifications();
  startChat(token);
}

// ---------------------------------------------------------------------
// Wake hooks: a slept tab resumes the board WITHOUT a manual reload.
// A sleep-killed socket can fire no close event, so both clients re-verify
// liveness on wake (force-reopen past the heartbeat window) and the board
// refetches its snapshot unconditionally before the socket comes back.
// ---------------------------------------------------------------------

function wakeClients(): void {
  boardClient?.wake();
  client?.wake();
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') wakeClients();
  });
  window.addEventListener('online', () => wakeClients());
}

// Theme toggles stay in sync via a window event (nav + settings).
function applyThemeChoice(theme: 'light' | 'dark'): void {
  setTheme(storage, theme);
  applyTheme(document, theme);
  mustGet<HTMLButtonElement>('theme-toggle').textContent = theme === 'dark' ? '☀️' : '🌙';
  window.dispatchEvent(new CustomEvent(THEME_EVENT, { detail: theme }));
}

mustGet<HTMLButtonElement>('theme-toggle').addEventListener('click', () => {
  applyThemeChoice(getTheme(storage) === 'dark' ? 'light' : 'dark');
});
mustGet<HTMLButtonElement>('theme-toggle').textContent =
  getTheme(storage) === 'dark' ? '☀️' : '🌙';

initPairing(pair);
initSettings({
  storage,
  wsUrl,
  onUnpair: () => {
    intakeView?.bind(null);
    intakeView?.clearRecovery();
    client?.stop();
    boardClient?.stop();
    client = null;
    boardClient = null;
    storage.removeItem(TOKEN_KEY);
    location.reload();
  },
});

const savedToken = storage.getItem(TOKEN_KEY);
if (savedToken !== null && savedToken !== '') {
  startChat(savedToken);
} else {
  showPairing();
}

# UI — Gru Command web shell (E5 + E6)

The browser front-end: Playful Planet design system, app shell, the chat
view against the chat WebSocket, and (E6) the live board dashboard +
per-agent transcripts. Everything lives in `web/` (a npm workspace).
Framework-free vanilla TypeScript + Vite; the only runtime dependency is
`qrcode` (pairing screen). Board + transcript surfaces:
[BOARD.md](./BOARD.md).

## Runbook

```bash
npm install                 # clean clone: installs root + web workspace
npm test                    # lint + typecheck + backend build + all vitest
                            # (incl. the W5 LAN-phone raw-client suite)
npm run mock                # dev-only mock chat socket + board feed on :8787
npm run dev:web             # vite dev server on :5173 (proxies /ws +
                            # /board/ws + /api → mock)
npm run build:web           # production bundle → web/dist/ (no mock inside)
npm run e2e                 # playwright smoke (mock + real service, serial)
```

Open http://localhost:5173 and pair with the mock's default token
`dev-token` — typed, never prefilled (the UI never guesses a token). The
mock binds `127.0.0.1` by default and warns loudly while using that
development-only token. Its token is configurable via `GRU_MOCK_TOKEN`,
its port via `GRU_MOCK_PORT`, and its bind via `GRU_MOCK_HOST`. A
non-loopback mock bind is refused unless `GRU_MOCK_TOKEN` is explicitly
set to at least 16 characters.

The mock's ready card carries no PR captures by default. To see them, and
the capture viewer ([PR-MEDIA.md](./PR-MEDIA.md#the-capture-viewer)), switch
its board mode and reload:

```bash
curl -X POST localhost:8787/__board-mode -H 'authorization: Bearer dev-token' \
  -H 'content-type: application/json' -d '{"mode":"captures"}'
```

> **Real socket (E5c, converged):** the UI now ships against the REAL
> `/ws` — see the [real-socket section](#real-socket-e5c) below. The mock
> remains the dev-only socket for `npm run dev:web` and the mock half of
> e2e.

## Design tokens (Playful Planet)

Defined in `web/src/styles/tokens.css`; components in
`web/src/styles/components.css`. Light is the default face; `.dark` on
`<html>` flips the set (manual toggle, persisted in `localStorage`
key `gru-theme`).

| Token | Light | Dark | Use |
|---|---|---|---|
| `--paper` | `#faf6ef` | `#141a2b` | page background |
| `--card` | `#ffffff` | `#1c2438` | cards, nav |
| `--soft` | `#fdf8ee` | `#182033` | wells, composer, user bubbles |
| `--ink` | `#22304a` | `#e8ecf4` | primary text |
| `--line` | `#22304a` | `#313c58` | chunky outlines |
| `--muted` / `--faint` | `#5b6a84` / `#6d6a5d` | `#93a0b8` / `#8b96ac` | secondary text (AA-pinned in `web/src/lib/palette-contrast.test.ts`) |
| `--work` | `#ffd54a` | `#ffd54a` | minion yellow: work in motion (working/dispatched), Gru bubbles |
| `--done` | `#7ee08a` | `#6fd68a` | merged/done states |
| `--rev` | `#9ad7f5` | `#7cc4ef` | review states, and delivered work (out of the worker's hands) |
| `--park` | `#e8e3d8` | `#2a3350` | parked/vaulted |
| `--alert` | `#ffb3ba` | `#ff8f9c` | blocked/errors |
| `--perkins` | `#c9b8ff` | `#b7a3ff` | Perkins rounds |
| `--accent` | `#22304a` | `#ffd54a` | primary buttons |
| `--on-state` | `#22304a` | `#1a2236` | text ON saturated state colors |
| `--band-needs-you` / `-ink` | `#f2868f` / `#b03e4a` | `#ff8f9c` / `#ff9fae` | NEEDS GRU accent (edge/pill · readable ink) |
| `--band-in-flight` / `--band-settled` / `--band-cold` | work / done / park | work / done / park | IN FLIGHT / SETTLED / COLD band accents |

Shape language: 2.5–3px ink outlines (`--outline*`), 14–22px radii,
hard offset shadows (`--shadow-card`, `--shadow-btn`), `--ease-pop`
springy bezier for micro-interactions.

Components: `.pp-card`, `.pp-soft`, `.pp-chip` (+ `--work/--done/--rev/
--alert/--park/--perkins` variants), `.pp-btn` (+ `--secondary`,
`--icon`), `.pp-row`, `.pp-input`, `.banner` (degraded modes),
`.msg--user` / `.msg--gru` chat bubbles, `.tool-line` status chips.

## Chat socket protocol (contract as built)

Endpoint `/ws`, JSON text frames. Shared source of truth:
`web/src/lib/protocol.ts` (types + validators). The mock
(`web/mock/server.ts`, **dev tooling only**) implements it exactly; the
real E4 socket will match.

Client → server:

| Frame | Fields | Notes |
|---|---|---|
| `auth` | `token`, `last_seen_seq?` | MUST be first; re-auth carries the high-water mark and receives fresh context state |
| `user` | `epoch`, `text`, `client_msg_id` | queued client-side while offline; server rejects a stale epoch before logging/delivery |
| `control` | `action: compact\|new_chat`, `request_id` | fixed writer-only controls; no free-form slash command |

Server → client (durable conversation frames carry a monotonic `seq`):

| Frame | Fields | Notes |
|---|---|---|
| `auth_ok` | `seq` | auth accepted; `seq` = log high-water mark |
| `ack` | `client_msg_id`, `seq` | a user message was received |
| `user` | `text`, `client_msg_id`, `seq` | restores own history on replay; the E4 server also broadcasts it live to other attached clients |
| `delta` | `text`, `seq` | streamed reply chunk |
| `tool` | `name`, `state: start\|end`, `seq` | live tool status line |
| `turn` | `state: start\|end`, `seq` | reply lifecycle |
| `error` | `message`, `fatal?`, `seq?` | fatal → socket closes (bad token) |
| `context` | `epoch`, `replay_floor_seq`, `state`, `usage`, capability/session/writer flags | fresh ephemeral control state; provider usage or explicit unavailable |
| `control_result` | action/request id, `ok`, `epoch`, failure details | ephemeral correlated terminal result; never replayed as chat |
| `context_event` | action, `ok`, optional bounded message | ephemeral broadcast outcome for provider compaction or post-commit supervision degradation |

**Reconnect:** re-auth with `last_seen_seq`; server sends `auth_ok`, a
fresh `context`, then replays logged frames above both the client seq and
the durable replay floor. An epoch advance clears only the active visible
history and sent/acked messages; browser-local never-sent outbox words are
atomically restamped and flushed after the new snapshot. A tab-local
pending-reset marker suppresses retired replay across reload until an
idle snapshot proves commit or rollback. The client dedupes by
`seq`/`client_msg_id` within the active epoch.

**Mock control plane (tests):** token-authenticated `POST /__reset` on
the mock port clears the frame log and sequence — keeps e2e snapshots
hermetic. Token-authenticated `POST /__drop` terminates every connected
socket — drives degraded-mode e2e. Gru's drawings (see
[How it works in Gru's chat](#how-it-works-in-grus-chat)):
`POST /__explainer` logs a drawing's card in the chat as GC does with no
turn running (`{id}` picks one; the default is the heist's road,
`exp-0000000000ff` is one GC does not have); `POST /__explainer-reads
{mode: ok|fail|hold}` makes `GET /api/explainers/:id` answer, fail
(503) or wait, for the card's picture states. A question typed in the
mock chat that asks how something works gets the drawing in the middle
of Gru's turn, as GC logs it: his first words, a `Bash` tool run (his
curl) during which the card is logged, then his closing words.

**Client guards:** messages are capped at 4 000 chars (`MAX_MESSAGE_CHARS`,
mirrored by the composer's `maxlength`); a socket that never finishes
handshaking is abandoned after 10 s; a server whose `auth_ok.seq`
arrives below the client's high-water mark (truncated store) triggers an
automatic full-replay resync.

**E4 status:** transport-level heartbeats landed with the real socket
(ws ping/pong, two unanswered pongs terminate — no JSON-contract
frames, see [CHAT.md](./CHAT.md)). The pairing token still persists
indefinitely in `localStorage` (`gru-pairing-token`) — lifetime/rotation
belongs to the E9 token flow.

**Typed-word recovery in the active tab:** unacked messages persist in
tab-scoped `sessionStorage` (`gru-outbox`, id + epoch + text + chips), survive
ordinary reload/reconnect, render as queued bubbles, and flush in order after
re-auth; replay ends exactly when the stream reaches the `auth_ok` high-water
mark. Initial persistence failure rejects send so the composer keeps its
text/chips. Later storage failure keeps the in-memory queue and surfaces the
failure, but site-data clearing, browser eviction, or catastrophic storage loss
can still remove it; this is not server-side message durability.

**Multi-line composer:** the composer is a one-row `<textarea>` that auto-grows
with content (re-measured on input, window resize, and the mobile/desktop
reparent) up to a hard `max-height: 10rem` cap — past the cap it scrolls
internally — and collapses back to one row after send/clear. **Enter sends**;
**Shift+Enter inserts a newline**; modifier combos (Alt/Ctrl/Cmd+Enter) are
not sends; key auto-repeat never re-sends; IME composition is respected —
Enter during composition (`isComposing`, legacy `keyCode` 229) confirms the
text instead of sending.

**Touch devices (composer fork 1, user ruling 2026-09-20):** detection is the
`(pointer: coarse)` media query — the PRIMARY input modality, which is what a
virtual keyboard's return-key semantics follow. Width-only sniffing was
rejected: it misclassifies narrow desktop windows and touch-screen laptops
(fine primary pointer). On coarse-pointer devices the return key inserts a
newline via the native default (so IME confirmation stays native too),
`enterkeyhint` is `enter`, and sending is the always-visible Send button's
job (tap). On fine-pointer devices `enterkeyhint` is `send` and Enter sends.
The hint re-evaluates live when the pointer modality flips (keyboard
attach/detach on tablets). Desktop semantics are unchanged by the touch
pattern, and vice versa.

## The composer attach flow (SPEC ruling 19)

The composer carries an attach button (📎) — the ONE flow for bringing
material into a conversation. **The user never types or pastes paths.**

- **On-disk files:** the button opens a picker that browses the
  service's workspace root (the canonical namespace) over
  `/api/attach/browse` — directories navigate, files pick. The picked
  file becomes a ready-to-send chip carrying its ABSOLUTE path; no
  bytes ever move (no byte copy). Out-of-workspace symlink targets are
  shown disabled. Listings say when only the first 500 entries are
  shown, and a late response cannot overwrite newer navigation.
- **Device files (phone camera/gallery, desktop picks):** "📁 from this
  device…" opens the browser's real file chooser; bytes POST to
  `/api/attach/uploads` and MATERIALIZE into `<data_dir>/uploads/`; the
  chip carries that path. The UI rejects a file over 8 MiB from its
  metadata **before reading it into memory**.
- **Clipboard paste:** pasting a file/image into the composer
  materializes it the same way (Mac-screenshot class).
- **Chips:** ready-to-send pills above the input (🖼️ image / 📎 file,
  ✕ removes); they ride the `user` frame, render on the sent bubble,
  and replay with history. An attachment-only send (no typed text) is
  legal. Cap: 8 chips per message.
- The picker closes on pick, ✕, or Escape; upload failures surface as
  ephemeral in-log notices (never modal). Device uploads cap at 8 MiB
  per file and 8 chips per message; sending holds until **every** upload
  gesture settles, including concurrent files with the same name
  (nothing slips silently into a later message).
- Attach requests time out after 10 s — a hung service surfaces as the
  picker's inline error, never a stuck "browsing…" state.
- History replay (chips included) is bounded by the chat frame log's
  rotation window (3 × 8 MB shards) — the same bound every message
  shares.

## Message rendering (GFM contract — issue #10)

**USER CANON: users must never see raw markdown output** — especially
when chatting with Gru. Assistant replies render through the GFM-subset
renderer (`web/src/lib/markdown.ts`, wired into the existing chat delta
path in `web/src/ui/chat.ts`); user messages stay plain text.

| Construct | Behavior |
|---|---|
| Headers (`#`…`######`) | real `h1`–`h6` elements, scaled for bubble context |
| GFM tables | real `<table>` with `thead`/`tbody`; `:--:` alignments honored; `\|` escapes; header-only rows (separator still streaming) still render as a table |
| Fenced code (``` and ~~~) | `<pre class="md-code"><code>` + language label; unclosed fences render as a growing block |
| Lists | ordered/unordered, nesting by indentation |
| Blockquotes, `---` rules | bordered quote, `<hr>` |
| Inline | `**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `[links](https://…)` |
| Links | only `http(s):`, `mailto:`, and site-relative hrefs are linkable; other schemes render as literal text. Images render as labelled links (no remote loading in v1) |
| Raw HTML | NEVER parsed — displayed literally. The renderer builds DOM via `textContent`/`createTextNode` only (no `innerHTML` anywhere), so XSS-safety is structural |
| Emoji | Unicode passthrough |

**Streaming safety:** each delta re-renders the accumulated reply atomically
(`replaceChildren` — one paint per delta, no flicker). Incomplete constructs
hold stable: an open fence grows as a code block, a table streams row by
row, and a trailing partial marker (1–2 backticks, a bare `#`, a growing
`---`) is held back until more deltas arrive or the turn ends (turn end
re-renders once in final mode). Soft newlines inside paragraphs render as
`<br>` (chat convention).

**The invariant gate (hard v1 acceptance):**
`web/src/ui/chat-gfm-invariant.test.ts` streams a Gru reply containing a
table + code block through the real `ChatView.addFrame` path and FAILS if
raw pipes/fences reach the DOM — asserted at every streaming prefix, not
just at rest. Mutation-proven: disabling the renderer (raw text-node path)
turns the gate red (both delta-only and full disable — run the mutation
yourself when touching the renderer; the recipe is in the test header).
Renderer construct coverage is pinned in `web/src/lib/markdown.test.ts`.

**Boundary:** the E6 transcript drawer (`web/src/ui/transcript.ts`) still
shows entry text as plain text — a different surface; GFM there is a
follow-up lane, not part of this contract.

## Cockpit layout (board UX v6)

The estate is a full-width cockpit — dense but calm, monospace data
readouts, hairline structure. Breakpoints (`web/src/lib/console-layout.ts`
owns the numbers; CSS mirrors them):

- **≥ 1100px — cockpit:** `[ chat | board | crew-rail ]` (the rail element
  keeps its stable `agents-rail` id/class), every
  boundary a **4px drag splitter**. Dragging resizes the pane live; the
  pair persists per breakpoint in localStorage (`gru-pane-sizes`; the
  Plan room's Margo pane shares the chat width and writes only it),
  double-click resets to the defaults, Arrow keys nudge a focused handle
  (Home resets). Minimums: chat 420px, board 480px, rail 240px — at the
  1100px edge the three numbers sum past the viewport, so the board (the
  `1fr` remainder) takes the soft squeeze rather than the page
  overflowing. The chat pane is pinned 16px under the command bar and
  16px above the window's foot, the same box as the Plan room's Margo pane
  (no empty banner row above it; the two-line health pill takes 2px of
  the bar's padding rather than making the bar taller than PLAN's). The
  chat pane defaults to ~30% of the viewport and
  collapses to the slim 🧠 rail (persisted: `gru-chat-pane-collapsed`),
  which shows the unread count while it is collapsed. The cockpit has no
  Gru FAB (owner 2026-12-20: "remove the brain button. we already have
  gru always on the left."): the pane head collapses it, the rail and
  FOR YOU's "Ask Gru" buttons (Ask Gru first, Discuss with Gru, Ask Gru
  about this: docs/BOARD.md, "Add context or ask") open it, and the
  page's foot keeps the normal 16px gap, not the FAB's room.

  **One scrollbar: the page's** (owner 2026-12-20: "what am I
  scrolling?"). Nothing on BUILD outside Gru's chat scrolls on its own.
  The crew rail is no scroll window: when it fits the window it sticks
  under the command bar; when it is taller it rides the page
  (`web/src/ui/rail-stick.ts`). Scrolling down, it moves with the page
  until its foot reaches the window's foot, then holds there; scrolling
  back up, it moves with the page until its top reaches the command bar,
  then holds. So the whole rail, the Break Room's GIF and GIPHY credit
  included, is reachable with the page's own scroll. It stays put for
  one scroll step where the direction turns. Its lists fold by count
  instead of a height (`web/src/lib/count-window.ts`): the crew's first
  7 live rows, the repositories' first 3 and the transcripts' first 10,
  then `Show all N` opens the rest in place and `Show fewer` folds it,
  keeping the control on screen. A list only folds when that hides two
  rows or more. The history and disposed bands keep their own toggles,
  after the live crew.
- **900–1099px — two panes:** board + rail; the chat panel reparents
  into the overlay sheet and the Gru FAB (bottom-right, 🧠) opens it over
  a dimmed board (scrim). `.app-main` keeps `--gru-fab-room` (96px) below
  the board at these widths, so the FAB never covers the last card. The
  rail sits beside the board and grows with the page.
- **< 900px — single column:** board-first (SPEC ruling 11) with the
  rail stacked below; the FAB opens the bottom-sheet chat. The command bar
  wraps: the health pill sits on its own row (on two lines where one would
  cut its checks off). RADAR and ROUND show only where row 1 has room for
  them whole, and below 880px RADAR steps aside unless the board socket is
  lost (stale, reconnecting or offline, until it reopens) — then it returns
  under the tabs, on a row of its own, in its warning or alert colour.
  Below 720px the PLAN and BUILD tabs take a full-width row of their own,
  half each; the compact buttons always share the brand's row, so the bar
  stays sticky: the brand row, the tabs, then the health pill with its
  chips and any checks that need a look.

The **global command bar** (cockpit rework, owner-approved 2026-10-17) is
the only sticky chrome above the board column, at every width (inside the
column, the section shortcut strip and the band heads pin under it): the
logo badge with the title, the **PLAN** and **BUILD** tabs
(see [the Plan room page](#the-plan-room-page)), two mono pills — **RADAR** (the board socket's state; its dot is
the connection dot) and **ROUND** (the top live/pending review round,
dashed `NO ROUND` when none) — the **health pill**, then the owner-chime
speaker, the notification bell, theme and settings. RADAR follows the
board socket only; the chat socket's state is the chat pane's ONLINE
badge. No Chat/Board lens toggle (v6.1): chat is always docked on desktop
and the FAB owns chat under 1100px. The bar wraps by fit rather than at a fixed
width (so page zoom and a narrow pane wrap it too, never overflow it), and
its measured height feeds the sticky offsets whenever it changes. On a
desktop it is one row wherever the health pill reads in full on it (#693,
owner 2026-12-16: a row of board on a laptop is worth more than the two
pills). RADAR and ROUND take only the room left once the brand, the tabs,
the health pill and the buttons have theirs, each only while it fits
whole, so ROUND steps aside first (the REVIEWS card names the top round),
then RADAR. The health pill sits on row 1 on one line where that line
fits; where it would not, on two (the summary, its controls and the chips,
then the checks in full under them, 48px tall, so the row is 67px); and
only where even two lines would not fit does it take a row of its own,
under the brand, the tabs, the pills and the buttons. On row 1 the pill
comes right after RADAR and ROUND, as wide as what it shows, and the free
room sits before the buttons, so a check growing (`deploy 9 behind` to
`deploy 10 behind`) moves nothing before it. Media queries cannot see the
pill's content, so `web/src/ui/health-row.ts` measures the pieces and
decides where the pill goes and which of RADAR and ROUND show, on every
resize, every change to the pill or the board socket, and once the fonts
load. A count changing never changes the bar's height (#714): the fit
counts every number at its reserved width (two digits), so 9 and 10
decide the same; once the bar has a shape it keeps it while the pill's
content changes, as long as it fits, and grows at once where it no longer
does; it goes back to a smaller shape only on a resize, or once that shape
has fitted with 48px to spare for 10 seconds, and never by itself while
the pointer rests on the bar or the focus is in the pill: it then waits
for both to leave, and reads the fit again. It grows in lines first,
beside the same RADAR and ROUND, so opening "details" keeps the pill's
left edge where it is wherever the width allows; and every number in the
summary and the checks sits in a reserved two-digit slot, so a pill on a
row of its own wraps the same at 9 and at 10. A press on "details" never
leaves Update Now where the press was: "details" keeps one width open or
closed, and where no taller shape fits beside the same RADAR and ROUND
the pill takes a row of its own rather than slide along row 1 (a shape in
which Update Now covers any part of where "details" was is never taken).
A change of digits inside their slots alone (the wake age, every second)
costs no fit. With the mock's board (two
checks need a look) the bar is one row down to 1335px, the pill on two
lines (on one from 1755px); with a healthy pill (one short line, 63px)
down to 1255px. A lost board socket always shows
RADAR, at every width, even at the cost of a row: on row 1 from 880px,
the health pill giving way to it if it must, and below 880px on a row of
its own under the tabs. Below 720px the tabs take a row of their own.
RADAR and ROUND hold one width whatever they read, so a reconnect or a
round going live never reflows the bar.

The **health pill** (a group named “System health”) carries the system
checks (deploy, Silas, verify, disk, cure) in one line, the ones that need
a look first — a warning, an alert, or any check carrying a flag such as
`1 QUEUED`, shown with that flag (`deploy 3 behind RESTART PENDING`, or
`deploy v1.0.2 UPDATE AVAILABLE` when origin has a newer release tag than
the build contains) — then the rest; it ends with the Gru wake chip. Its summary reads `2 need a look` (pink, ▲), `All healthy` (some
check reads ok and none needs a look), `No problems reported` (wired checks
report only neutral facts such as no wakes yet; muted dot), or `Checks not
wired` (muted dot) — unknown never reads healthy. From the moment the
board socket is lost (stale, reconnecting, offline) until it reopens — an
HTTP catch-up meanwhile is still last-known — or while the board is
unavailable, the summary is prefixed `last-known ·` and the dot is muted
unless something needs a look. A check whose source is
not wired (`n/a`) stays out of the text and in the tooltip. The calm
checks fold behind a `details` control beside the summary (the choice is
remembered per browser); a check that needs a look always shows. On a
phone the calm checks always fold, with no control, and the ones that need
a look keep a line of their own inside the pill.

The **KPI cards** sit at the top of the board column: **HEISTS** (the total
on the board, a stage bar working → in review → merged → done, and every
status count), **MEGAMINIONS** (every job a minion commissioned — nested,
surfaced, or top-level because its parent left the board — live,
finished, across how many heists on the board, and how many whose heist
left it), **CREW** (minions, mid-turn, disposed,
and sub-minions — #161 child workers, `2 sub-minions`, or `2 sub-minions
active · 1 queued` once some wait —
only when the server reported counters), **PRS**, **REVIEWS** (rounds active, the top
round, verdicts and failures today) and **VECTOR RAIDS** (dashed `off`
until `[vector] enabled = true`; when on, the running raid and its attack,
raids awaiting you, queued, fixes awaiting you, break-ins, and the busiest
repository's use of its cap over the last 24 hours — `1/2 in 24h`, every
repository in the tooltip; a dashed `— unavailable` card when the server
could not read the raids; no card at all from a server that sends no
raids block). A row holds one card per 190px of board column, never
fewer than two; cards that cannot share one row split into rows that each
fill the width (seven as 4 + 3, six as 3 + 3, five as 3 + 2, then pairs
with a full-width last card), so there is never an empty corner. Every count is a
`data-kpi` span tied to the derivation the v4 strip used, and carries its
label beside it; the context lines (a raid's attack, `across 2 heists`)
and the card asides are text. Zeros fade; a count that needs attention
turns pink with ▲. A card's headline number stands alone on its line and
grows freely; fact counts and the wake chip's numbers reserve a two-digit
slot (`tabular-nums` + a floor), so a count crossing 9→10 never moves a
label beside it, and larger counts grow honestly and wrap — never clip.
The cards scroll with the board; they are never sticky.

**Display vocabulary (v6.1):** the render boundary renders `lane` /
`job(s)` as **heist(s)** and the worker-meta word as **minion**; the
agents rail renders as **CREW** (`web/src/lib/board-vocabulary.ts`). This
is display-only: API payloads, code identifiers, and the ledger keep
`lane`, `job`, and `agent`.

`web/src/ui/console.ts` owns the way into chat (`openChat`: expand the
pane in the cockpit, open the sheet below it, where the FAB calls it);
`web/src/ui/rail-stick.ts` owns how the crew rail rides the page; `web/src/ui/splitters.ts`
owns pane sizes; `web/src/ui/command-bar.ts` owns the RADAR/ROUND pills
(`web/src/lib/cockpit.ts` derives the health pill and the KPI cards);
`web/src/ui/rail-tabs.ts` owns the CREW/TRANSCRIPTS tabs. `ChatView`
owns the unread math (a message counts only while no chat surface is in
sight).

### Attention bands (v4 → v6: dense rows)

A permanent **FOR YOU** owner band (owner approval 2026-09-28;
decision-inbox release 2026-10-11) sits
ABOVE the job bands — typed owner decisions with recorded choices,
owner-only notices (no fake Ack) and evidence-bound ready PRs/MRs
(`OPEN PR` / `OPEN MR`, external https link only, with a two-press
`MERGE` beside `OPEN PR`, the row carrying the
exact approved head, `CI green at that head`, and `observed <age> ago`) —
see [BOARD.md](./BOARD.md) for the semantics and the fail-closed
readiness rule. A question card may also carry an optional provider link
(`decision.link: {url, label}`), rendered beside the question as the same
`OPEN PR ↗` external action the ready row uses, in green (beside MERGE the
row's own is plain) (`target="_blank"`,
`rel="noopener noreferrer"`, https-only with no credentials or alternate
port); the label is its tooltip and names the destination in its
accessible name (`OPEN PR ↗ — <label>`, keeping the visible action in the
name), and opening the link records nothing — a link click is never a
merge. An answered card keeps
the link on its face until follow-through resolves, and cards with no job
use the same action. Owner-facing copy follows [FOR-YOU.md](./FOR-YOU.md): the
question card's face is guidance and choices only — never the short
`detail` — it carries the typed context, Gru's recommendation ("Gru
recommends: …", or the explicit no-recommendation form rendered without
that prefix) and the producer's full "If you do nothing, …" sentence
(rendered bare, never doubled with a label), and a notice
renders "why you're seeing this / if you do nothing / what to do" from the
central per-kind guidance (no generic sentence).

**The owner look** (owner picks 2026-11-20). An OPEN owner row — awaiting
the owner's answer or Gru's follow-through — wears a headline strip over a
calm body, and the strip's colour says how things stand before a word is
read:

| Strip | Meaning | Where |
| --- | --- | --- |
| coral | a question only the owner can answer | an open decision or owner notice; a plan's waiting cards (one row per plan, **Open the deck**; [BOARD.md](./BOARD.md)) |
| yellow | answered, Gru is on it | a decided card awaiting follow-through |
| green | good news, one step from the owner | the ready PR/MR row |

- The strip carries the title, the kind-of-ask badge (`reservedClass` in
  plain words: Merge, Access or cost, Can't be undone, Scope or design,
  Lesson; an unknown class gets no badge) and the short `time · FOR YOU`
  label. A destructive ask also carries a red left edge
  (`--band-destructive`).
- The body puts the story beside the owner's call and stacks them on a
  narrow surface (a phone, the bell panel). The story is "What happened"
  (the typed context) with the "Why this needs you" and "If you do
  nothing" notes under it; the call is the question, Gru's advice in a
  butter speech bubble (`--gru-soft`, dark ink in both themes), and one
  tile per choice: the button, then what happens. The option the producer
  named in `recommendedOption` wears "★ Gru's pick", a yellow ring and
  the filled button; an unmarked decision marks none (never the first
  option by default). See [FOR-YOU.md](./FOR-YOU.md).
- Severity no longer floods an owner card. Machine rows, feed rows
  (an acked or resolved owner row included) and closed receipts keep the
  compact card, where an error row still paints the alert surface with
  on-state ink on every line.
- An answered card leads with the recorded choice and folds the ask under
  a "What you were asked" recap; its open state survives snapshot pushes
  like Details. It stays on the band until its follow-through resolves,
  but it no longer counts as something the owner owes: `N pending` and
  the headline count only what still needs the owner, and a muted line
  beside the headline names Gru's share (`Gru is carrying out 1 answer`).
  Answered cards sort after everything still owed, and the expander names
  what it hides (`+N older pending`, `+N answered`).
- A question card's optional `OPEN PR ↗` link sits beside the question,
  with its plain label as tooltip and in its accessible name
  (`OPEN PR ↗ — <label>`); an answered card keeps the link on its face
  (not folded into the recap) until follow-through resolves. Clicking it
  opens the provider page and records nothing.
- The ready row states its three facts in plain words (Reviewed and
  approved, Checks are green, Can be merged) above the exact evidence
  line, and its strip says when that evidence was last observed
  (`checked 3h ago`): the facts are as of that observation. A pull
  request that runs no checks never says "Checks are green": its row
  says "No checks run on this pull request" and either "GC's full test
  run passed" or "No tests were run", with a sentence under the facts
  saying what "ready" rests on ([BOARD.md](./BOARD.md)); PLAN's band
  line repeats the same words.
- The FOR YOU pill follows what is waiting (`data-attention` on the band):
  coral for a question, green for good news only, each with a pulsing dot
  that stays still under reduced motion; calm otherwise. The count beside
  it still carries the fact.

It reads as the attention
card
(cockpit rework): under
its `FOR YOU · N pending` heading, `2 things need you` (`Nothing needs you`
when the only rows are answered ones), Gru's share of answered decisions
when there is one, then one line about
Gru's own queue — the live NEEDS GRU count, a muted sub-line because it
is Gru's work, never yours (`Gru is handling 2 live alerts`, or `nothing
needs Gru either · the crew is on it`, which is left out while Gru is
carrying out an answer; prefixed `last-known ·` while the
board socket is lost or the board is unavailable — an empty FOR GRU folded
while the socket is lost carries the same prefix, and an unavailable FOR
GRU keeps its full card with its warning). Its empty state is the calm clear state (an empty owner
list is healthy); its rows are keyboard-focusable and a snapshot
re-render preserves focus (stable action ids) and never toasts or rings
a chime.

**The rest of the board** (owner picks 2026-11-20, the same readability
pass):

- **Heist rows.** The line under a title reads as a sentence: ordinary
  case at 12px in the body font, the repo as a small tag, the branch last
  among the left-hand items in small code type (visual order only), and a
  boxed arrow to open the row. Yellow means work in motion only
  (`working`, `dispatched`); a `delivered` heist is out of the worker's
  hands and wears the review blue.
- **Number cards.** Even rows, never an empty corner: cards that cannot
  share one row split into rows that each fill the width (seven as 4 + 3,
  six as 3 + 3, five as 3 + 2, then pairs with a full-width last card). A
  row never holds more cards than before, so no card gets narrower. A card
  whose headline is zero steps back by colour; zero lines keep their faint
  ink and their reserved places, so nothing moves when a count changes.
- **Health pill.** Readings that need no look fold behind `details`; a
  reading that needs a look always shows. The choice is remembered per
  browser (`gru-command.health-details`). A phone always folds them and
  shows no control.
- **Crew rail.** The line under a name is ordinary case at 11px and wraps
  rather than cutting the role, and no chip on it is wider than the rail;
  the name gets the room before the ID code, which keeps four characters;
  a crew longer than five live rows shows its first four and a
  `Show all N` control under them (2026-12-20: no scrollbar of its own;
  four, so the Break Room under the crew needs no scroll).
- **FOR GRU.** Its counts use real singular and plural forms.
- **Chat replies.** The parts of a reply used to run together across tool
  calls. Text that resumes after tool work is now joined by a rule
  (`web/src/lib/chat-reply.ts`), re-applied as the resumed text arrives: a
  new paragraph after a finished sentence, after a closed code block, a
  heading, a table or a list, and before text that opens one; the next
  line of the same list or table when it carries on; and exactly as
  written when the text plainly continues (it opens with white space or
  closing punctuation), inside a code block that is still open, or when
  the tool work interrupted a sentence mid-way. A reply
  longer than about six lines reads on the pale butter bubble
  (`--gru-soft`) while short replies keep the bright yellow. The composer
  is unchanged.

Jobs bucket NEEDS GRU → IN FLIGHT → SETTLED → COLD (recency inside each
band; see [BOARD.md](./BOARD.md)). v6 renders every band as a full-width
**dense row list**, not a card grid: line 1 = status dot + title +
status chip (right-aligned, with the compact signal/stale chips inline);
line 2 = repo + branch + heist age + minion age + PR link, small and muted
in monospace. Band headers are **sticky separators with counts**;
dividers are hairlines (zebra-free); failing rows (blocked/error status,
aborted newest round, unresolved lens errors) are tinted with a left
alert accent. Clicking anywhere on a row expands the v3 detail inline —
a row is never a card until it is expanded. A band with rows sits in a
card (cockpit rework; full-bleed when the board column is under 440px);
every EMPTY section folds into one Empty row of pills after the cards,
each keeping its section id and its reason (an empty FOR GRU reads
“nothing needs Gru · the crew is on it”); with no open plan, PLANS folds
there too, as the row's first pill (count `0`, "no open plans · All
plans"), a link to All plans that the **Plans** shortcut lands on, and
its band after FOR YOU is not drawn; a section the server does not
send reads `—` on a dashed pill (unknown, never a zero); SETTLED is a
rolling window — the latest 10 rows, then `+K older settled`
(session-expanded), and a concluded job's round history renders
quiescent (no blocker/failure pills; a “review history on the ledger”
pointer).

Two section-truth rules keep the bands honest (2026-09-29):

- **Closed receipts stay closed.** A terminal job (merged/done/binned)
  never re-enters NEEDS YOU, whatever is left over — leftover unacked
  escalation rows keep living in the notification record as closed
  receipts (they clear through a Gru disposition, never a human Ack),
  but they no longer promote the lane, alert its row, or count into the
  attention card's live NEEDS GRU count (the service counts live rows only); in the bell
  they render under FEED, not in the live NEEDS GRU queue. A merged lane
  renders in SETTLED/COLD as a receipt.
- **Stopped lanes wait with their reason.** A working lane whose minion
  worker is supervision-stopped (breaker open) shows an explicit
  `waiting · <reason>` status chip (e.g. `waiting · quota wall`) instead
  of a bare `working` — the supervisor records why it stopped, and the
  board relays it. The lane's CURRENT worker decides: a newer live
  (non-stopped, non-disposed) worker clears an older stop, a fresh worker
  registered before its first frame counts as live (its registration
  stamps the stall clock), and when several stops exist the newest
  recorded one speaks — by activity stamp, else by registration order.
  Only the lane's own minion speaks for the lane:
  workflow-owned stops (e.g. an aborted isolated review attempt) belong
  to the round lifecycle and never render a working lane as waiting.
  Such a lane is never flagged `stalled` and never sinks to COLD: COLD
  stays for genuinely-silent lanes.

## Views

- **Pairing** — token field + QR (encodes `{url, token}` JSON payload
  built from `location.origin` + the typed token — the real payload
  against the served UI; the wizard's token generation arrives with E9).
  Bad token → inline error. The field starts EMPTY everywhere — mock or
  real, localhost or LAN — the token is per-install, never a guess.
- **Chat** — one DOM tree, two placements. **≥1100px:** the left cockpit
  pane — head reads `GRU BRAIN ENGINE` + the live `ONLINE` badge —
  collapsible to the 🧠 rail, resizable via the drag splitter; no FAB.
  **<1100px:** reparented into the overlay sheet — bottom sheet on a
  phone, right drawer on a tablet — opened by the Gru FAB (scrim dims
  the board behind); unread badge counts frames arriving while closed or
  while the pane is collapsed.
  Gru replies render as
  GFM markdown (see the [rendering contract](#message-rendering-gfm-contract--issue-10));
  streaming deltas re-render token-by-token with a caret; tool activity is
  a live status line. User messages stay plain text. A quiet row above the
  composer shows provider context percent (or explicit unavailable),
  **Compact context**, and **New chat**. Busy/read-only/unsupported states
  disable the relevant controls. New chat uses native confirmation and
  immediately opens an empty pending-reset view, persisted per tab across
  reload; a pre-commit failure restores the retired render model, while a
  durable epoch finalizes the empty view. Words entered while reset is pending
  stay visible and are sent once to the authoritative winning epoch.
  Compact success/failure and unsolicited provider outcomes are announced in
  a dedicated persistent live region that idle usage refreshes cannot erase.
- **Board (E6/v6)** — always on the page: the KPI cards above, then
  attention-banded dense job rows (each band with rows is a card; empty
  bands fold into one Empty row of pills) + the CREW (n) /
  TRANSCRIPTS rail, whose rows name each worker's role in words —
  `megaminion` for the worker of a commissioned job, `vector raid` (🦑)
  for Vector's raid session, and a `🧬 sub-minion` marker on a #161 child
  worker — in the row and its accessible name; each sub-minion sits
  indented right under the minion that created it, in every band. At ≥1100px the chat pane joins it on the left with
  drag splitters; below that the board is the full page and chat
  overlays. Round rows carry their per-lens live chips (the round's own
  recorded catalog; 9 for a current full round) behind the row's
  disclosure; the notification center rides the bell, and the header
  speaker enables/mutes the `needs-owner` owner chime (see
  [BOARD.md](./BOARD.md)). **Phone:** board-first (SPEC ruling 11) — the
  landing view, with chat one FAB tap away.
- **Break Room (crew rail)** — right under the crew list in the CREW
  tab, above Managed repositories (so a long repository list never pushes
  it out of sight): a collapsible card with today's deterministic Book of Lessons
  entry (picked per UTC day; the Book is read again when a chapter is
  written, and the day's lesson stays, with its current text, while it is
  in the Book; a Book that cannot be read is read again at most once a
  minute) and, when `GIPHY_API_KEY` is set in the service environment (for
  example through `[env]` in `config.toml`), one minion GIF from GIPHY.
  The browser calls GIPHY's search endpoint (`q=minions`, `rating=pg`)
  client-side once when the card is shown (beta key, 100 calls/hour),
  asking for exactly one result at the UTC day's place in the top 25
  (`limit=1`, `offset`) with only the fields the card shows (`fields`,
  every rendition kept, so the reduced-motion still is there): about 10 KB
  instead of 237 KB for 25 results, and GIPHY's order stands; repeated snapshots
  reuse the card and do not refetch. A call that fails for a passing
  reason (no network, a 429 or a 5xx) is tried again when the page comes
  back online, is shown again, is expanded, or gets a later snapshot (no
  sooner than 30 s after the last try), at most 3 calls per card; a
  refused key or an answer with no usable GIF is not retried. The card shows “Powered by GIPHY”
  and the GIF credit link (the board's pages send `Referrer-Policy:
  same-origin`, so GIPHY's media hosts never learn the board's address);
  with no key, an API failure, or reduced-motion
  it shows the lesson alone or GIPHY's still rendition. `breakRoom` is
  optional in the snapshot, so an older server hides the card. A malformed
  block hides the card, never the board: the server cuts the lesson to
  what the board accepts (a title with nothing visible reads as the
  chapter's slug), and the board drops a block it still refuses.
  **The day's line** (`breakRoom.card`, owner rulings 2026-12-19): the
  card shows one sentence of plain wisdom for the lesson, “— Gru” under it
  when Gru's session wrote it ([LESSONS.md](./LESSONS.md#the-break-room-card)),
  no byline when it is GC's own words for the lesson's mood; the lesson,
  word for word, and its chapter sit behind “Read the lesson”. With a key
  the GIF search walks the card's moods in order (`q=minions <mood>`, one
  GIF at the day's place in its top 5), moving on only when GIPHY has none
  for a mood, and ends on plain `minions`; at most 5 calls a card. A
  failure stops the walk and the retry goes on from the mood that failed.
  The browser remembers which mood had the day's GIF (`gru-break-room-gif`
  in local storage: the day, the moods and an index, never GIPHY's
  answer), so a reload asks once. A malformed card is dropped alone and
  the card shows the lesson as before; a server from before the daily card
  sends none.
- **Transcripts (E6)** — drawer from the crew rail / transcripts list:
  newest-first paging, server-side search with jump-to-entry, wrap
  toggle (long lines unwrap, never clip), collapsed thinking.
- **Degraded modes** — banners for connecting/reconnecting/offline; the
  nav dot mirrors socket state (open/busy/down).
- **Settings stub** — theme toggle, socket endpoint, unpair. Grows with
  E7/E9.
- **Plan room (#693)** — its own page at `/plan`; see
  [the Plan room page](#the-plan-room-page).
- **How it works (owner 2026-12-20)** — Gru's own drawings, a card in his
  chat that opens the Blueprint's large view over BUILD; see
  [How it works in Gru's chat](#how-it-works-in-grus-chat).

## How it works in Gru's chat

When the owner asks how something works, Gru draws it himself (no plan,
no FOR YOU card; the drawing, its route and its frame are in
docs/EXPLAINERS.md). The page shows it in two places, both the
Blueprint's own diagram (`web/src/ui/plan-flow.ts`'s `FlowDiagram`,
with Gru's layer in `web/src/ui/gru-flow.ts`, so there is one layout to
learn).

- **The card** (`web/src/ui/gru-flow-card.ts`, styled by
  `web/src/styles/gru-flow.css`). The `explainer` frame
  `{id, title, steps}` puts a card in the transcript at its place in the
  stream, as a reply does: Gru's words before it close in their bubble,
  his words after it start a new one, and a tool band running when it
  lands stays above it. A replay or a reconnect draws it at the same
  place. The card shows 🗺, the title, "· N steps" (the steps drawn by
  default), a small still picture of the road, **Open** and **▶ Play**
  (real buttons named "Open <title>" and "Play <title>"). The page reads
  the drawing with `GET /api/explainers/:id` (`web/src/lib/explainer-client.ts`,
  the instance token, the answer held to the drawing's parser) once per
  page and keeps it by id. Before it comes the card says "Drawing the
  road…"; when it cannot come it says "The picture did not load: <why>"
  (GC no longer has this drawing, GC did not answer, GC would not send
  it) with **Try again**. Open and Play pressed while it loads open the
  view once it comes. The card is at most 460px wide, right-aligned like
  Gru's bubbles, and fits the chat pane from its narrowest (420px) to its
  widest and the phone's chat sheet down to 320px, light and dark.
- **The large view.** Open shows the Blueprint's large view over BUILD
  (a dialog on the page, the rest inert): the title, a chip per lane,
  Play, Next step, Start again, "Show what happens behind the scenes",
  the road with its decisions, and the key. **Play** on the card opens it
  already playing; at a decision Play stops and offers a way to go on.
  What belongs to a plan is not there: no dashed steps, no check or pen
  badges, no versions or "changed since", no cards or assumptions behind
  a step, no "Change this step", no notes or deck links. The foot reads
  "Drawn from: <every source> · Gru drew it on <date> at <time>". On a
  desktop the whole view fits the window when it can, as the Plan page's
  large view does (one rule for both, `windowRoom` in `plan-flow.ts`;
  [PLAN-ROOM.md](./PLAN-ROOM.md), "How it works"): the road is drawn
  smaller, down to the large-view floor (three quarters of full size),
  until the bar, the road, the caption with a decision's ways, the key and
  the foot fit without scrolling. An open step's panel sits beside the
  road at its own height, at most down to the window's foot, and scrolls
  inside itself when longer; a resize draws the road again. The heist
  fixture fits at 1440×900 (about 0.91 of full size) and 1440×800 (0.77);
  below about 790px tall it stays at the floor and the view scrolls.
- **A step's panel** says what happens there, **Who does it** (the lane;
  for a step behind the scenes "<the app lane's name>, behind the scenes",
  or "Behind the scenes" when the drawing has no app lane, since a drawing
  of the owner's product is not GC's work) and **Where it leads** ("Next: …", the two
  or three ways a decision goes, or "Here it ends."), then **Ask Gru
  about this step**: a box whose words go to Gru's chat
  (`ChatClient.ask` with `about: {kind: "explainer", id, step}`;
  ⌘/Ctrl+Enter sends). While it goes Ask Gru rests (off, but keeping
  the focus, as the Plan page's buttons do) and the line says "Sending to Gru…"
  (and, after 20 s with no answer, that Gru has not confirmed it yet);
  once the chat takes it the box empties, the line says "Sent. Gru
  answers in the chat, under your question." and **Go to the chat**
  puts the view away and puts the focus in the chat's box. A refusal or
  a chat that is not connected keeps the words and says what happened.
  The bubble's chip reads "🗺 About: <drawing> · <step>".
- **Focus and keys.** Escape closes the step's panel, then the view, also
  after a send, a pick at a decision, or ‹ and › reaching an end (the
  focus never falls to the page: [PLAN-ROOM.md](./PLAN-ROOM.md));
  closing gives the focus back to the button that opened it, or, when
  the chat drew the card again meanwhile, to that drawing's Open button
  as the chat shows it now. The view belongs to the drawing, not to the
  chat's DOM: a board push, a new chat frame, or a reconnect's replay
  leaves an open view, its panel and a half-typed question where they
  are.
- **Phone.** As the Plan page's large view: it fills the screen and a
  step opens as a sheet; the chat sheet stays open under it.

## The Plan room page

Planning never happens in the Gru chat. The top bar of both pages names
the two rooms with two big tabs of their own, **🗺️ PLAN** and
**🛠️ BUILD**, right after the brand (which is only the logo and the
title, centred on the logo), in a `nav` named Rooms. They are the main
choice on the page: 44px tall, 16px heavy text with an icon each, an ink
outline on a card fill. The current one (`aria-current="page"`) is filled
minion yellow and pressed in — an inner shadow, no drop shadow — so its
shape says it as well as its colour; the other is raised with a hard
shadow, lifts 1px under the pointer and pushes in 2px on a press, and the
keyboard's focus gets the page's ink ring. The movement is a transform
alone and none under reduced motion. Their text keeps at least 4.5:1 in
light and dark, hovered too. In forced colours (Windows High Contrast)
the current tab takes the system's selected colours (`Highlight`), its
focus ring too. The tabs sit in the same place at the same
size on both pages at every width, so nothing moves when the owner
switches rooms: only the brand comes before them, they hold to the top of
row 1, and they never shrink — the rest of the bar gives way first (on
BUILD ROUND, then RADAR, then the health pill takes its own row; on PLAN
the plan picker, which takes its own row below 1024px). Below 720px they take a full-width row
of their own under the brand and the buttons, half each. Both pages
measure the bar into `--chrome-h` (`web/src/ui/chrome-height.ts`), so
what sticks or scrolls under it follows its height.
BUILD is the cockpit at `/`, untouched; PLAN is a page of its own,
`web/plan.html`, at `/plan` and `/plan/<planId>`. Each room is a plain
link, so PLAN opens in a second tab or on a phone, and a plan's address
can be bookmarked and reloaded. The service serves `plan.html` at those
addresses (`pageForAddress` in `src/static.ts`); the Vite dev and preview
servers do the same (`planRoomAddresses` in `web/vite.config.ts`).

The page shares BUILD's pairing (the token in this browser's storage) and
theme. Unpaired, it says so and links to BUILD to pair; a refused token
stops it the same way. It talks to the plan routes only
([PLAN-ROOM.md](./PLAN-ROOM.md#routes)), through
`web/src/lib/plan-client.ts`: a typed call per page route, and the
stream read with `fetch` (it needs the Authorization header) by an
incremental parser that takes chunks split anywhere and skips the
keep-alive comments. A stream silent for 60 s, keep-alives included (GC
sends one every 25 s), was cut without a word: it is dropped and the page
connects again. A failed first read of the plan list or of a plan is tried
again after the reconnect waits, and at once when the tab wakes. Reads are
numbered as they start: one that lands after a later-started read painted
the plan is dropped, and a first read that fails after that leaves the
plan on screen and only opens its stream. The view is `web/src/ui/plan-room.ts`, styled by
`web/src/styles/plan-room.css`; the planner's name ("Margo", a working
name) is the one constant `PLANNER_NAME` in `web/src/lib/plan-deck.ts`,
whose card types the client uses too.

- **Plan menu** (top bar) — the live plans, the one on screen, a search
  over every plan from 8 plans on, and **All plans** (`/plan?all=1`), the
  page that lists every one with a search and filters
  ([PLAN-ROOM.md](./PLAN-ROOM.md)). Arrow keys walk it; Escape or a press
  outside puts it away. The list is read when the room
  starts, when the menu or All plans opens, and after a plan
  is started or archived, never on a `plan` event; the plan shown is named
  as its own reads have it, its count from its open cards. A list read
  that fails says so in the notice and leaves the menu as it was.
  **+ New plan** opens the form
  (a name and, optionally, one of the managed repositories, read from the
  board's repository overview). With no plans the form is the page, a
  centred card. Above a shown plan it opens in a centred modal dialog
  (`.plan-new-dialog`, named "Start a plan"), so the room behind it stays
  where it is (owner 2026-12-19: the card used to push the room down); the
  focus goes to Name, and Escape or Cancel put it away with the focus back
  on **+ New plan**; a press on the dimmed room around it does too, but only
  while the form is as it opened (no name typed, repository and "This is a
  game" untouched), so a stray click never takes away what was begun. A bare
  `/plan` opens the plan this browser showed last, else the newest, and
  puts its id in the address.
- **The conversation** — the turn chip says what she is doing (thinking,
  waiting her turn, ready, or a quiet "archived" on an archived plan, whose
  disabled Send keeps a solid fill like every disabled button in the room).
  The owner's messages as plain text, hers as
  formatted text, GC's notices as their own dashed line; a message sent
  from a card says which. While she works, a live bubble shows her words
  as they stream (`delta`), "working…" with the tool's name after a
  `tool` event (what she said before it was working talk), or that she
  answers as soon as she is free (`queued`); it stays until her recorded
  reply is read, so nothing blinks away, and goes as soon as a read brings
  her reply, so the reply is never shown twice. The recorded messages are
  a polite `role=log` into which only a new message is put, so a screen
  reader reads each once; the live bubble sits outside it, so her words
  are not read out one by one. When messages or answers are owed and she
  is idle, **Ask her again** calls `messages/retry`; a conflict answer no
  version is drawn from yet reads "Margo is writing version N+1 from your
  answer." only while her turn is queued or running, and "Margo has not
  written version N+1 from your answer yet." beside Ask her again once she
  is idle without it. A line says the conversation
  is about this plan only. It shares Gru's chat look and behaviour: a small
  time under every bubble with day and gap dividers (`web/src/ui/chat-timeline.ts`),
  bubbles matching Gru's including the calm long-reply treatment, entries
  set by the shared composer rules (`web/src/ui/chat-composer-behavior.ts`:
  desktop Enter sends and Shift+Enter is a newline, touch Enter is a newline,
  auto-grow; a send empties the box only of what it sent, so words typed
  while it was out stay), attachment chips above the input, and stick-to-bottom with
  **↓ Latest** while the reader is in history (kept when a phone's switch
  shows the log again or its box changes size). Both chats open at their
  last message at once on a page load, so a BUILD ↔ PLAN switch never runs
  through the history; only later messages and **↓ Latest** glide (#825).
  At 1100px and wider the
  page is BUILD's cockpit layout (owner 2026-12-20): Margo's pane is
  BUILD's chat pane, pinned on the left under the bar at the window's
  height, then BUILD's drag boundary (`#plan-splitter`, the
  `SplitterController` of `web/src/ui/splitters.ts` built with no crew
  rail: it moves and stores only the chat width, `gru-pane-sizes` →
  `cockpit.chat`, so the boundary is where BUILD's is), then the right
  column, FOR YOU over the Blueprint (in a wide pane The idea puts its
  blocks side by side and a block, a one-column chapter, the notes and
  What changed? keep to a page's width, 880 px, prose to 72 characters).
  The right column moves with the page; folded, at 720px tall or more,
  the Blueprint fits what FOR YOU leaves of the window (440px at least)
  and the page does not scroll, the log and a long chapter scroll inside,
  and the composer stays at the pane's foot. No pane with nothing to
  scroll keeps the wheel from the page (no `overscroll-behavior: contain`
  on the log, the Blueprint or a chapter; the full-window layers keep
  theirs). Shorter, the page scrolls to give the chapter half the window
  or more, opening at its top; Margo stays beside it. Under 1100px one
  pane shows at a time and Margo's view keeps the window's height. A requirement id she names that the
  Blueprint has ("R7") is a link (`.plan-msg__place`) to it in
  Requirements.
- **Blueprint** — six chapters on a road (`web/src/ui/plan-chapters.ts`;
  [PLAN-ROOM.md](./PLAN-ROOM.md#the-blueprint-in-six-chapters)): a
  tablist "Blueprint sections" of numbered stops (The idea, How it works,
  Requirements, How it's built, Decisions, Build plan), one chapter's card
  at a time (its `tabpanel`), Back / "N of 6" / Next under it, Finish and
  an end card at the last until a build plan is approved (then the
  standing band, below). The header's first row holds Where this stands
  and, when there are some, the conflict reports waiting for a place, the
  notes to send and a Challenge's findings to sort; the second
  the version picker, What changed?, the profile chip, **Archive plan**
  and **Challenge it**. The Blueprint host (`mountPlanBlueprint`) takes the page's slots:
  `bar` for the version picker and What changed?, and `reveal`, which a
  part calls with the spot a link goes to before it takes the focus, so
  the chapter is open first. Inside the chapters, the revision, numbered: the sections in their
  fixed order with requirement ids, what Margo assumed in yellow (Keep,
  Change it, Ask Margo), the ideas for later with stars, a version picker
  (the heading names an earlier version shown, "version 1 of 3"),
  What changed? ([PLAN-ROOM.md](./PLAN-ROOM.md), "The Blueprint page"),
  paged like the chapters, each showing its own changes and a small blue
  mark on every stop with some,
  and the owner's notes: Add a note on each part and on selected words,
  the open notes' words in blue, and the tray with Send notes to Margo
  ([PLAN-ROOM.md](./PLAN-ROOM.md#notes), "On the page"). What is there
  today shows Margo's plain sentences and folds her points for the crew
  under **For the crew: the technical detail** (`.plan-bp__crew`, closed
  by default; [PLAN-ROOM.md](./PLAN-ROOM.md#the-blueprint-in-six-chapters)). A
  phase-1 revision is rendered with the chat's markdown module. A
  document revision with a flow opens with **How it
  works**, the flow diagram (`web/src/ui/plan-flow.ts`, laid out by
  `web/src/lib/plan-flow-layout.ts`, styled by
  `web/src/styles/plan-flow.css`): a lane per person and one for the app.
  In the column it is a picture of the road with **⤢ Expand**
  on the heading's line (under the picture on a phone), fitted to the
  column's width; in a chapter that fits the window a road that reads
  across the column whole (0.85 of its size or more) is drawn whole, and
  one that would be smaller fills the chapter's free height, keeping its
  shape, up to full size, so its words read without Expand, and moves
  sideways by **‹** and **›** (a road that fits whole at full size grows
  to the column's width, at most 1.5 times its size); a tap on the
  picture or the button moves the same diagram into a large view, a
  modal layer over the window (Escape or **✕ Close** puts it back); a
  road wider than the view scrolls, with **‹** and **›** buttons. There
  the steps are buttons in reading order, a 340 px panel says what decided
  a step (with **Change my answer**, **Answer it** for a dashed step, and
  **Change this step** / **Ask Margo about this step**), Play has a pick
  at each decision, and **Show what happens behind the scenes** is off by
  default. The deck's end screen opens the large view with **See how
  <plan> works** (at the latest version). It is one page with the
  sections: an earlier version picked draws that version's flow to read
  only ("Version 1 of 3 · can't be changed", no box), What changed? sets
  the drawing aside and says so, a step Margo assumed leads to **Open it
  in What Margo assumed**, and its rings are the page's ink. See
  [PLAN-ROOM.md](./PLAN-ROOM.md#how-it-works). Under it (or first, with
  no flow) comes the build plan: the order in words, each heist, and on
  the latest version what holds it back ([PLAN-ROOM.md](./PLAN-ROOM.md),
  "The build plan"; `web/src/ui/plan-build.ts`), then the other sections.
- **FOR YOU** — at the head of the right column from 1100px, beside
  Margo's pane and over the Blueprint, as BUILD's is beside Gru's chat
  (owner 2026-12-20); above the room under 1100px (`#plan-for-you`, `web/src/ui/plan-for-you.ts`, styled by
  `web/src/styles/plan-for-you.css`; owner ruling 2026-12-19, option A):
  BUILD's band for the plan shown, from BUILD's own rows of the board
  stream (`web/src/lib/plan-for-you.ts`). A `region` named by its
  headline ("2 things wait on you in Pantry Pal"), the pill, a link to
  the rest of BUILD, and one folded row per thing with its kind, words,
  age and one button. A decision board (the shared `plan-board.ts`) or
  the build plan's waves open under their row; questions and a conflict
  card open the deck; a pull request opens on its host. An answer given
  on the page shows yellow ("Margo is on it", "GC is on it") until it is
  taken on; nothing waiting is one dashed line; a count change is said
  once from a polite status line. The PLAN and BUILD tabs carry coral
  counts on both pages (`web/src/ui/room-tab-counts.ts`, on the tab's
  corner as the bell's is), and the picker says
  "· 2 for you" per plan. BUILD's **Open the build plan** arrives with
  `?build=1` and opens the build plan under this band's row. The **Waiting on you · N** chip, its list
  (`#plan-wait-pop`) and **Answer the deck** in the header are gone.
  What was decided, and who recorded it, is the Decisions chapter
  ([PLAN-ROOM.md](./PLAN-ROOM.md#for-you-on-plan)).
- **Archive plan** — at the right of the header's second row, before
  Challenge it, on every plan not archived: a quiet secondary button
  (`#plan-archive-open`) whose confirm is the themed `confirmModal`
  (`web/src/ui/modal.ts`, its `points` list one consequence a line) saying
  what archiving does to this plan now: the cards still waiting, the
  heists still being built and those held on a plan conflict, counted from
  the plan and its build view. Archived, the page shows the plan archived
  and the button goes; a refusal says GC's words in the notice. Once every
  heist of the build is merged, the standing band says the plan is done
  (`#plan-standing-done`): "All 5 heists are merged, so the plan is done.
  It stays open: Change the plan reopens it." Archive plan stays the one
  Archive; nothing archives by itself
  ([PLAN-ROOM.md](./PLAN-ROOM.md#the-standing-band)).
- **The standing band** (`#plan-standing`, `web/src/ui/plan-standing.ts`,
  the rule in `web/src/lib/plan-standing.ts`) — at the top of the
  Blueprint pane once a build plan is approved: Plan approved or Partly
  approved (green) · Being built (yellow) · Built (green), one sentence, a coral count of
  heists stopped or held, Go to Approve while more waits, Margo drafting a
  change, and **Read / Fold the Blueprint** (`#plan-reader-toggle`) and
  **Change the plan** (`#plan-change`). Folded, the walk shows the build
  plan alone; once approved the walk has no Finish and no end card
  ([PLAN-ROOM.md](./PLAN-ROOM.md#the-standing-band)).

**The question deck** (`web/src/ui/plan-deck.ts`, state in
`web/src/lib/plan-deck.ts`, styled by `web/src/styles/plan-deck.css`) is
mounted by the page with `mountPlanDeck` into a dialog layer over the
page: a solid backdrop, everything outside the dialog inert (the top
bar's PLAN and BUILD tabs and theme toggle too), the focus on the card, and
Close, Done or Escape to put it away (the focus goes back to the FOR YOU
button or the end card's **Answer the deck** that opened it, else to FOR
YOU's first button, or its yellow row once the answers are in). What the owner typed
and did not send stays for the next time that plan's deck opens, so
Escape never drops words (a deck closed while an answer or question was
being sent settles it first: a question sent leaves the box, a refusal
leaves its line); a draft made for an older wording of its card keeps
only its note; an Enter or Escape that ends an input method's
composition is the input method's. The page hands it every
card of the plan, whatever its status, on opening and after every read,
and owns the network: an answer carries the `cardRevision` shown, Park it
calls `park`, and Ask Margo first sends a message with the card's
`questionKey`. A refusal rejects with the API's `code` after the plan is
read again, so after `question_changed` the deck already holds the new
wording.

- One card at a time with Margo's pick chosen already (Keep it on a
  `keep` card): **Lock it in** stamps it and it flies off; **Your call,
  Margo** and **Park it** are always there, and a parked card comes round
  again at the end.
- The dots, **Previous** and **Next** move to any question of the sitting
  without answering or parking (#820; PLAN-ROOM.md, "Move to any
  question"). On a phone or a touch screen each is at least 44 px.
- **Add context or ask** is the one box: its words go with the answer as
  the note, or **Ask Margo first** sends them as a question and the card
  stays. On an `open` card the answer has its own field and the box only
  asks. Under a note box, a quiet line: "Margo and the minions read your
  note. It stays out of the repository."
- Keys: 1–4 choose (2 on a `keep` card is Change it, which focuses "What
  instead?"), Enter locks it in (Ctrl or Cmd+Enter from a text box), C
  opens the box, M is Your call. A key typed in a text field is text,
  never a shortcut. A held Enter counts once, and after a move made
  with the keyboard Enter waits until the owner does something on the card
  (#820; PLAN-ROOM.md, "Keys").
- The end screen lists the sitting's answers, each with **Change**, and a
  Done button. A refused action leaves the card with a plain line and the
  owner's words in place.
- Motion is transform only. Nothing fades and no busy control is dimmed: a
  translucent yellow on the dark card reads as mustard (owner ruling: no
  muddy brown), so the card flies out of the deck, which clips it. Under
  reduced motion there is no stamp, fly-off or confetti.

A `plan` event, a turn that ends, and a reconnect read the plan, the
messages and the build again, not the plan list (nothing is replayed): the messages after the newest id a
read brought, never after one the page added from a write's answer, so a
message recorded in between is still read. A read still out after 4
seconds when another is asked for is let go, silently, and the next one
starts at once; each one let go in a row doubles the next one's limit (8,
16 seconds, then none), and a read that ends sets it back to 4 seconds. A read that fails is tried again after the reconnect waits. A plan read but not drawn is not a failed
read: the notice says "The plan could not be shown." in the error's words,
the console has its stack, the other parts are still drawn, and nothing is
read again for it; the next read draws again and, when that works, takes
the notice down. The real planner writes the Blueprint
and her cards during her turn, so `plan` events arrive while she thinks;
while the stream is up it, not a read, says what her turn is doing. A dropped stream
reconnects after 1, 2, 5, 10, then every 15 seconds; a tab that wakes or
comes back online reopens it at once. Below 1100px one pane shows at a
time, by a **Margo | Blueprint** switch, with a slim coral "Waiting on
you · N" line, the six stops as coins with "3 of 6 · Requirements" under
them, and a big Next with Back beside it; below 1024px the picker takes
its own row in the top bar, and on a phone the deck takes the whole
screen.

## Tests

- Unit (`npm run test:web`, vitest): protocol validators, theme
  fallback, chat-client contract tests against an in-test WS server
  (send/ack, offline queue, reload survival, reconnect replay dedup,
  bad-token fatal, malformed frames), the GFM markdown renderer suite,
  and the raw-markdown invariant gate (issue #10 — happy-dom DOM tests).
- Plan room (#693): `plan-client.test.ts` (each route, refusals, the
  stream parser with split chunks, `\r\n` and keep-alive comments, a
  character split across chunks) and `plan-room.test.ts` (happy-dom: the
  picker and address, the conversation and live bubble, send and retry,
  reconnect, the Blueprint, the waiting cards, the deck's handlers through
  a test double, and a sitting through the real deck), `plan-deck.test.ts`
  in `lib/` (the deck's state) and `ui/` (the deck on screen), and
  `plan-deck-motion.test.ts` (the deck's and the room's CSS fade nothing,
  and reduced motion stops every deck animation; a reduce block narrowed
  by a width counts only there), and
  `mock-plans.test.ts` (the mock planner writes mid-turn, keeps a
  release sent before its hold, drafts the build plan and agrees only once
  no card waits), and the Blueprint page's
  `plan-blueprint.test.ts` in `lib/` (the order, the counter, where a
  quote sits, Compare in both formats, block by block between two
  documents, paragraph by paragraph past the word-diff limit),
  `plan-blueprint-page.test.ts` in `ui/` (the sections, the panel's Keep,
  Change and Ask and one message at a time, stars, the picker and
  Compare, names, keys and focus, and the notes: Add a note, selected
  words, blue words, the tray), `plan-notes.test.ts` in `lib/` (where
  selected words sit) and `ui/` (the blue words, the form, the tray, the
  bar), `plan-notes-look.test.ts` (tokens only, 44px on a phone, the bar
  at the bottom of a touch screen, no motion under reduced motion),
  `plan-challenge.test.ts` in `lib/` (who reads for which stakes, the
  ask, the readers' trouble, a finding's line cut at a word and its place
  in the page's words) and `ui/` (Challenge it, Start and Stop held and
  pressed once, one finding at a time by key and press, the stamp, the
  focus after each write, refusals in the page's words, runs this
  version cannot read), `plan-challenge-look.test.ts` (tokens only,
  coral for what a finding is about, transform-only motion and none
  under reduced motion, 44px on a phone),
  `plan-chapters.test.ts` (the six stops: names, places, roving Tab,
  arrows round the ends, Home and End, the grouping of blocks, the dots,
  Back and Next with the focus on the heading, the slide, Finish and the
  end card, links that open a chapter and flash the spot, the watch let
  go between plans), `plan-build.test.ts` in `ui/` (the build plan's order, heists and what
  holds them, on the latest version only, drawn again when a hold
  changes), `plan-blueprint-motion.test.ts` (the
  deck's reduced-motion rule, and the panel moving in once) and
  `plan-blueprint-look.test.ts` (ink rings, underlined new words, no text
  under 11px, 44px controls on a phone). The `plan-blueprint` e2e project
  keeps an assumption through a reload, sends Change with its `about`,
  shows her next version in What changed?, stars an idea through a reload,
  shows the build plan and what holds it until the cards are answered,
  redrawn from and agreed, and checks the phone width and 44px controls;
  with `plan-challenge.spec.ts` it runs a Challenge against the mock's
  readers (the ask and its cost, Stop, each finding sorted by key and
  press into the tray or away, a usage limit, a phone in light and dark;
  the mock's `/__plan-challenge-hold`, `-release` and `-limit` hold its
  readers or stop the next at a limit). The
  `plan-room` e2e project runs BUILD → PLAN, starting a plan, her reply
  streaming in, the Blueprint, a failed turn asked again, the deck (ask
  about a card, park, change, lock in her pick with the stamp, Change from
  the end screen, the answers in the Decisions chapter), a dark-theme
  watch that nothing in the deck fades, the room fitting the window (no
  page scroll; the log and a long chapter scroll inside, the composer,
  road and Next on screen) at 1440x760, the page scrolling at 1280x560
  and 720x450 (200%) to give the chapter half the window, opening at its
  top with Margo's composer on screen, and the phone layout (the Margo |
  Blueprint switch, the waiting line, the coins, a chapter half the screen
  and Next a scroll away) against the mock's plan routes
  (`web/mock/plans.ts`). It also measures the PLAN and BUILD tabs on `/`
  and `/plan` side by side at every breakpoint's edges from 360 to
  1920px (same place, same size, right after the brand, a full row half
  each below 720px), their look and states in light and dark (44px, 16px
  heavy, the yellow pressed-in current tab, hover and press, the ink
  ring, 4.5:1, none of it moving under reduced motion), and the PLAN
  bar's rows with a short and an 80-character plan name. The `cockpit`
  project walks BUILD's bar from 1920 to 641px with three checks that need
  a look, a busier wake chip, a healthy pill and a lost board socket (one
  row wherever the pill reads in full there, ROUND aside before RADAR, a
  lost RADAR at every width, no check cut off), reads the mock's board
  at 1440px as one row with the pill on two lines, and turns 9 into 10
  just either side of every width where the bar changes shape (found
  wherever the fonts put them) without the bar or the board moving;
  `ui/room-tabs.test.ts` pins both pages' markup,
  `ui/chrome-height.test.ts` the bar's measure and
  `ui/health-row.test.ts` where BUILD's health pill sits, and
  `ui/steady-press.test.ts` when a press on Update Now counts.
- How it works in Gru's chat: `ui/gru-flow.test.ts` (the large view, a
  step's panel, Play to a decision, the ask box's sent, refused,
  not-connected and unconfirmed lines, focus back), `ui/gru-flow-card.test.ts`
  (the card's picture states, Try again, Open before the picture, Play,
  focus after a replay, the step's chip title), `lib/explainer-client.test.ts`
  (the route, its failures in words, the parser), the explainer cases in
  `lib/chat-client.test.ts` (the step on the wire) and
  `ui/chat-timestamps.test.ts` (the card's place mid-turn during a tool
  run and with no turn running, live and on replay). The `gru-flow`
  Playwright project (`web/e2e/gru-flow.spec.ts`) checks it in a browser
  against the mock, screenshots to `GRU_FLOW_SHOTS` when set.
- E2E (`npm run e2e`, Playwright, serial, two projects):
  - **mock** — the dev-only mock via vite preview: pair → chat → streamed
    reply, reload keeps history, socket-drop recovery, mobile sheet,
    theme snapshots (committed under `web/e2e/smoke.spec.ts-snapshots/`).
  - **real** — the REAL service (`test/helpers/real-service.mjs` boots
    `dist/main.js` with a real token config and the offline claude CLI
    double as the Gru runtime): pair with the real token, streamed echo
    reply, reload + service-restart reconnect keeps history and flushes
    the typed word, mobile sheet + unread badge, wrong-token fatal,
    theme snapshots (`web/e2e/real-server.spec.ts-snapshots/`).
  Uses the Playwright chromium already installed on the dev machine
  (`@playwright/test` 1.58 ↔ chromium-1208); on machines without it,
  `npx playwright install chromium` once.

## Real socket (E5c)

E5 shipped against the mock; E4 landed the real `/ws`; E5c converged
them. The UI's socket wiring was already target-agnostic — the client
builds `ws(s)://location.host/ws` and the service serves both the built
UI and the socket on one port, so the flip needed **zero client rewiring**.

**What changed:**

- The pairing token field no longer prefills `dev-token` on localhost —
  that mock convenience leaked the WRONG token into every real install
  browsed from localhost. Devs against the mock type `dev-token` once.
- e2e grew the `real` project (above) alongside the kept-green mock
  smoke; the reconnect case is a REAL service restart (the real server
  has no test control plane, and network emulation does not cut loopback
  sockets) — which also proves durable-history-across-restart.
- `test/lan-phone-raw-client.test.ts` (W5): raw `ws` clients walk the
  phone-shaped flow against the real token flow — full replay on pair,
  read-only while another client holds the pen, silent pen promotion,
  send-after-promotion, incremental `last_seen_seq` catch-up.

**What stayed:**

- The frame contract is one source of truth (`web/src/lib/protocol.ts`);
  the corpus parity test (`test/chat-frames.test.ts`) still fails on any
  divergence in either direction.
- The mock stays as dev tooling (`npm run dev:web`, mock e2e half) —
  validated against the real server, not replaced.
- All client behavior (outbox, dedup by `seq`/`client_msg_id`, resync on
  truncated stores, degraded banners) is unchanged and now proven
  against the real socket.

**Running against a real service locally:** `npm run build &&
npm run build:web && npm start`, then open `http://localhost:7665` and
pair with the `[auth] token` from your `config.toml` (see
[CONFIG.md](./CONFIG.md)); set `[server] host` to the machine's LAN
address to pair a phone — the QR on an already-paired device carries the
real payload.

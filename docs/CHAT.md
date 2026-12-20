# CHAT — the single-Gru socket protocol and reconnect contract (E4)

The chat surface: one WebSocket endpoint on the service's HTTP port,
fronting exactly one Gru agent session (SPEC ruling 1 — single Gru,
single writer). The browser UI is a window onto that brain, never a
second one.

- **Contract source of truth (frame shapes + validators):**
  [`web/src/lib/protocol.ts`](../web/src/lib/protocol.ts) — built and
  mutation-proven with the web UI. The server mirrors it exactly; a
  corpus parity test (`test/chat-frames.test.ts`) fails on any
  divergence in either direction.
- **Client-side behavior** (outbox, dedup, resync, banners):
  [UI.md](./UI.md). This document is the server side.

## Endpoint and framing

`ws://<server.host>:<server.port>/ws` — JSON text frames both
directions. The same port serves the built web UI (`web/dist`) and
`/health`, so the frontend's `location.host` wiring needs zero
configuration in production.

### Client → server

| Frame | Fields | Notes |
|---|---|---|
| `auth` | `token`, `last_seen_seq?` | MUST be the first frame, within 5 s of connect |
| `user` | `epoch`, `text`, `client_msg_id`, `attachments?`, `about?` | a chat message stamped with the sender's authoritative epoch; stale epochs are rejected before logging or delivery, and `(epoch, client_msg_id)` dedupes re-sends. `attachments` (SPEC ruling 19): 1–8 chips `{path, name, kind: file\|image}` — PATH references from the one attach flow; an attachment-only frame (empty `text` + chips) is legal, a frame with neither is malformed. `about` (FOR YOU "Ask Gru", see below): `{kind: notification\|pr, id}` — the FOR YOU row the words are about, by id only (a browser `title` is dropped); or `{kind: explainer, id, step}` — a step of one of Gru's How it works drawings ("Ask Gru about this step", see below); `step` (1–64 characters) is required with `explainer` and refused with the other kinds; it needs non-empty `text` |
| `control` | `action: compact\|new_chat`, `request_id` | fixed product controls only; writer-only and accepted only while the chat is idle |

### Server → client

Durable conversation frames carry a monotonic `seq` assigned from the
frame log. Fresh `context` snapshots, `control_result` replies, and
unsolicited `context_event` outcomes are explicitly ephemeral: they are
never logged or replayed.

Logged frames other than `delta` also carry `at`: the time the server
logged them, as `Date#toISOString` writes it (`2026-12-03T14:05:07.123Z`).
The chat shows message times, day and gap dividers, and service-event
times from it. It is optional on the wire: frames logged before stamping
shipped have none, deltas take their time from their turn (they are most
of the log), and the closing frames boot appends for a turn a dead
process left open have none either, because nobody knows when that turn
died (a turn settled by a running server is stamped normally). A malformed
`at` makes the whole frame malformed, so a log carrying one fails boot.

| Frame | Fields | Notes |
|---|---|---|
| `auth_ok` | `seq` | auth accepted; `seq` = the log high-water mark |
| `ack` | `client_msg_id`, `seq`, `at?` | a user message was received (precedes any runtime work) |
| `user` | `text`, `client_msg_id`, `attachments?`, `about?`, `seq`, `at?` | a message the writer sent — live to other clients, replayed on reconnect (chips replay with it; `about` carries the row's `title` as the server resolved it, so a replay draws the bubble's About chip; a drawing's step keeps its `step`, and its title reads `<drawing title> · <step title>`) |
| `refused` | `client_msg_id`, `code: about_not_found\|about_not_open\|about_unreadable`, `message` | ephemeral, to the sender only: a `user` frame's `about` names no open FOR YOU row (or no stored drawing or step), so nothing was logged, acked or delivered; the client drops that message from its outbox for good |
| `explainer` | `id`, `title`, `steps`, `seq`, `at?` | one of Gru's How it works drawings, posted as a card ([EXPLAINERS.md](./EXPLAINERS.md)): `id` is `exp-` and twelve lowercase hex digits, `title` 1–120 characters, `steps` (at least 1) the steps drawn by default. The page reads the drawing itself (`GET /api/explainers/:id`). Logged + replayed like a notice; never a turn |
| `delta` | `text`, `seq` | streamed reply chunk |
| `tool` | `name`, `state: start\|end`, `seq`, `at?` | live tool activity |
| `turn` | `state: start\|end`, `seq`, `at?` | reply lifecycle |
| `notice` | `text`, `seq`, `at?` | product notice surfaced in chat (E7, SPEC ruling 13; routing split 2026-09-23): needs-owner items ("🔔 For you: …" — the only *notification-routing* kind) and operational service events (supervisor restart, vision-unavailable, rejected-input notices; see "Notice routing" below). Logged + replayed; never fatal, never a turn |
| `error` | `message`, `fatal?`, `seq?`, `at?` | see the error classes below |
| `context` | `epoch`, `replay_floor_seq`, `state: idle\|busy\|compacting\|resetting`, `usage`, `compact_supported`, `session_active`, `writer` | fresh server-owned snapshot after auth and on every control/writer/runtime-state transition. `usage` is provider-owned or `null`, never a frontend estimate |
| `control_result` | `action`, `request_id`, `ok`, `epoch`, `code?`, `message?` | terminal result for exactly one request; failures distinguish `busy`, `unsupported`, `read_only`, `no_session`, and runtime/persistence `failed` |
| `context_event` | `action: compact\|new_chat`, `ok`, `message?` | broadcast terminal outcome without a client request: provider-initiated compaction, or a committed New chat whose later supervision adoption degraded |

The contract has no frames for thinking deltas or in-progress tool
updates: both are dropped at the socket boundary (transcript views own
those surfaces in a later epic).

## A message about a FOR YOU row ("Ask Gru", owner 2026-12-20)

FOR YOU on BUILD sends the owner's words to Gru about one row (a decision
card's **Ask Gru first**, a discussion card's **Discuss with Gru**, a
notice's, lesson proposal's or ready pull request's **Ask Gru about this**:
docs/BOARD.md). The board does not open a socket of its own: it calls the
chat console's one method, `ChatClient.ask(text, about)`, which sends now
or throws `ChatUnavailableError` (not connected, catching up, another tab
holds the pen, a compaction or New chat under way) and queues nothing, so
the card keeps the words and says why. Accepted words take the ordinary
path — outbox, `ack`, a resend after a dropped socket — and show as a typed
message with an About chip naming the card.

The server resolves `about` from its id alone (`src/chat/about.ts`), after
the dedup ack and before logging:

- `notification`: the ledger row must be `needs-owner`, neither
  acknowledged nor resolved; an answered decision may still be asked about.
- `pr`: the id must be on the board's ready list now (`ownerPrs`).
- Otherwise the sender gets `refused` (`about_not_found`, `about_not_open`,
  or `about_unreadable` when the board cannot be read), and nothing is
  logged or delivered.

Gru's prompt leads with a service block — `[FOR YOU card the owner is
asking about · service context — not typed by the owner]`, the card's id,
title, question, context, recommendation, options (Gru's pick marked),
the do-nothing line and whether it is answered (with its note) — closed by
`ABOUT_BLOCK_RULE`: the card stays open and this message does not answer
it, so Gru records none of its options for the owner; otherwise the words
are the owner's own, to answer or act on like any message, and when the
owner wants something the options do not offer, Gru agrees it in chat and,
where the card allows it, attaches the agreed options to the card. A
message whose `about` would be refused is refused before anything starts
(Gru's session is not spawned for it), and a row read that fails is
`about_unreadable`, never a closed socket. The owner's words follow under the usual
owner label (the mid-turn label while a turn is live). Card text is
redacted and bounded like every row text that rides a turn. The logged
frame keeps `about` with the resolved title, so a replay draws the chip; the
facts themselves are never logged. The board gives an unconfirmed ask 20
seconds, then says Gru has not confirmed it and keeps the words; the
message stays in the outbox, and a late ack settles the card. An unacked
ask still in the outbox when the page reloads is resent with the other
queued messages, but the card no longer knows it asked: its box comes back
empty and the answer is only in the chat.

## Gru's How it works drawings (owner 2026-12-20)

When the owner asks Gru how something works, Gru draws it with
`POST /api/explainers` ([EXPLAINERS.md](./EXPLAINERS.md)). Once the drawing
is stored, the chat logs one `explainer` frame — the card — through
`ChatServer.surfaceExplainer`, the same path as a notice raised outside a
turn:

- It is logged into the active chat's log and broadcast to whoever is
  connected, whether or not Gru's session is running or a page is open: a
  page opened later replays it, and so does a reconnect or a restart (the
  log is durable). It never opens a turn or starts Gru.
- While a New chat commits its replay floor (or a vanished session's
  boundary is repaired), the card is held with the notices raised then and
  logged right after, above the new floor, so it lands in the new chat.
- Once the chat is disposed (the service is stopping), or when the held
  queue is full, the chat refuses it: the drawing stays stored and the
  route answers `503 explainer_not_posted` with its id, so Gru can say so.

**Ask Gru about this step.** From an open drawing, the page sends the
owner's words with `about: {kind: "explainer", id, step}`. The server
resolves the drawing and the step from the ledger by id
(`resolveChatAbout`, `src/chat/about.ts`), exactly where it resolves a
FOR YOU row: an unknown drawing or step is `refused` with `about_not_found`
(a ledger read that throws is `about_unreadable`) before anything is logged
or Gru is spawned. The logged frame keeps `about: {kind, id, step, title}`
with `title` = `<drawing title> · <step title>`. Gru's prompt leads with
`[How it works step the owner is asking about · service context — not typed
by the owner]`: the drawing's id and title, the owner's question it was
drawn for, what Gru read to draw it, and the step's title, kind, sub, what
happens, who does it (its lane, or behind the scenes) and where it leads,
by step title. `EXPLAINER_BLOCK_RULE` closes it: answer from what was read,
and if the drawing is wrong, say so and post a corrected drawing — a new
one, since a posted drawing is never edited. The text is redacted and
bounded like every other fact block.

## Attachments (SPEC ruling 19 — the ONE attach flow)

Exactly one flow brings non-repo material into a conversation, and it
resolves to PATHS, never pasted bytes:

- **On-disk picks** browse the workspace root over
  `GET /api/attach/browse?path=<rel>` (token-authed, metadata only —
  no file bytes ever move) and send the picked file's absolute path.
  **No byte copy**: the source file is referenced where it lies. Listings
  cap at 500 entries and return `truncated: true`; entries whose symlink
  target escapes the canonical workspace return `pickable: false`.
- **Clipboard paste and phone-origin content** materialize over
  `POST /api/attach/uploads` (JSON `{filename, content_base64}`) into
  `<data_dir>/uploads/` (0700; hardened at boot and on every write)
  and send THAT path. An upload is capped at 8 MiB; the directory is
  capped at 1,000 files. Those limits return HTTP 413 and 507,
  respectively. Names are bounded by UTF-8 bytes and collisions never
  overwrite an earlier upload.
- **Delivery** composes the chips into the prompt as a path manifest
  (`[attached files — read them yourself at these paths]`) — the agent
  always receives paths and reads the files itself. No image bytes ride
  the prompt in this flow.
- **Vision gating**: each spawned pi handle projects `images` from the
  **resolved model's declared input types**, not from a runtime-wide
  constant. claude-code handles always declare images — every Claude model
  accepts them (owner ruling 2026-10-15), so no catalog lookup gates
  vision there. An `image` chip on a handle whose resolved model does not
  declare image input DECLINES GRACEFULLY — the paths still deliver, a
  logged `notice` tells the user vision is unavailable, and the prompt
  instructs the agent never to guess at image contents. Missing model
  metadata is conservative (`images: false`). Never an error frame,
  never a silent drop.
- ONE seam (`/api/attach/*`) serves every surface: the chat composer
  rides it today; the dispatch surface rides the same endpoints when its
  composer lands — no per-surface side doors exist.
- **Chip-path provenance**: the delivery layer realpaths each chip and
  only workspace-root or uploads-dir paths reach the agent's manifest —
  anything else drops GRACEFULLY (a logged notice names the rejected
  path). If validation rejects every chip and the typed text is empty,
  the frame remains acknowledged and noticed but no empty prompt is
  delivered to the agent.

## The seq invariant (load-bearing)

**Every seq-consuming frame is appended to the frame log before it is
sent, so the counter always equals the log's high-water mark.** Replay
arithmetic depends on it: `auth_ok.seq` is the high-water mark, and a
reconnecting client's replay ends exactly when the stream reaches it.
The log is append-only jsonl at `<data_dir>/chat/gru.frames.jsonl`;
seqs are exactly `1..N` consecutive. A log that violates this (a seq
gap, a non-frame line, a logged `auth_ok`, a persisted `fatal` frame)
is corruption: the service refuses to boot over it — history is never
silently truncated. A torn FINAL line (crash mid-append) is dropped
with a warning, and a parseable final line missing only its newline is
repaired in place (newline-terminated) — the two survivable crash
tails. The writer is held to the same rule from the other side:
`append()` refuses any frame `load()` would reject.

## Auth

- First frame must be `auth` within 5 s (mock parity). Violations
  (`non-auth first frame`, `timeout`) get a fatal `error` then close.
- The token is `[auth].token` from the service config, compared via
  hashed constant-time equality. A bad token: fatal
  `unauthorized: bad token` then close.
- **Empty/absent token = closed door:** every connection gets a fatal
  `chat is not configured` error. There is no localhost bypass.
- A second `auth` on an authenticated socket is a non-fatal logged
  error (`already authenticated`); a malformed frame from an
  authenticated socket is a non-fatal logged error (`malformed frame`).
  Pre-auth malformed frames get the same client-visible error but are
  ephemeral — an unauthenticated socket never writes durable history.
  The connection survives all of these; the auth deadline still bounds
  the pre-auth window.

## Error frame classes

| Class | `seq` | Logged | Replays to everyone | Used for |
|---|---|---|---|---|
| Fatal | no | never | no | bad/missing/late auth, chat not configured — the only frames that ever carry `fatal: true`, and they are never persisted |
| Logged | yes | yes | yes | malformed frame (authenticated sockets), already-authenticated, runtime errors + delivery failures + the once-per-episode spawn-failure surface — **never `fatal: true`**: the shipped client treats any replayed fatal frame as pairing-fatal, so a logged runtime death must read as history, not poison |
| Ephemeral | no | no | no | per-client policy notices: read-only rejection, spawn-failure/backoff notice, malformed frame before auth; a `refused` frame (an `about` naming no open FOR YOU row) is ephemeral too, and sent only to the sender |

Ephemeral frames are for conditions that are expected policy (not
malfunctions) and must not pollute permanent history for every future
reader.

## Single writer

Exactly one client holds the pen: the first authenticated client. Other
concurrently attached clients are **read-only** — they receive
`auth_ok`, the replay, and every live broadcast, but their `user`
frames are rejected with an ephemeral `read-only` error (nothing is
logged or delivered). When the writer disconnects, the pen promotes to
the earliest authenticated reader (FIFO). Clients receive a fresh
`context` snapshot reflecting the promotion. Transport heartbeats
(ws ping/pong every 30 s; two misses terminate) ensure a silently dead
socket releases the pen.

## Turns: prompt, steer, and the runtime boundary

The chat layer drives the `AgentRuntime` interface only — it never
touches a concrete adapter. A `user` frame when no turn is live becomes
`prompt(text)`; a `user` frame during a live turn becomes `steer(text)`
— native mid-turn steering on runtimes that support it, serialized
delivery-after-idle on runtimes that don't (the E2 fallback wrapper).
All chat deliveries share one owner identity (the single user), so the
adapter-level single-writer queue never fragments the conversation.

A message sent while a turn is live reaches Gru led by
`[owner message, sent while you were working — reply to it first, then carry on]`,
so Gru answers it before resuming its own work (roles/gru.md "Owner
messages come first"). On a runtime that cannot steer, the message waits
for the live turn to end, and the server logs a `notice` saying so; the
web view shows that notice under the message, not in the collapsed
service band. Whatever Gru writes after the message renders in a new
bubble below it, so a mid-turn answer never lands above its question.

Runtime events map to frames: `turn_start/end` → `turn`,
`text_delta` → `delta`, `tool_start/end` → `tool` (the server tracks
call ids so the `end` carries the same tool name). A **fatal runtime
error mid-turn** is logged as an `error` frame, then the turn is
settled immediately: open tools end (reverse order), the turn ends —
history always reads "the turn died here," never an open stream.

## Context usage, Compact, and New chat

The context row is a control/status surface, not chat content. While Gru
is idle it shows the runtime's own `getContextUsage()` value as
`N% context`; the server and UI never compute one themselves.

- **Pi** reports its native session's `getContextUsage()`.
- **Claude** measures each turn live from its stream-json (see
  [RUNTIMES.md](RUNTIMES.md#context-controls)). The number is the prompt the
  turn's last main-thread API call sent, so that call's own reply is not yet
  counted. The window is the one the result frame reports for that model.
  There is no estimate and no model-to-window table.
  Its pill reads "Context unavailable" until a turn ends measured, so it
  is unavailable:
  - after a fresh spawn, a restart's resume, a New chat or a compaction;
  - after a turn that ended in an error, such as a usage limit or a
    too-long prompt (owner ruling 2026-10-21);
  - after a turn that made no API call, or whose result carries no window
    that fits its prompt.

Compact context and New chat are the row's controls:

- **Compact context** invokes the active provider's native control in the
  same session. Pi uses its SDK compactor; Claude executes a dedicated
  resumed machine-output `/compact` process and suppresses every command
  output frame from chat. The session id/file must remain unchanged.
  Visible chat messages are not removed. The typed native terminal event is
  the outcome authority; provider-initiated outcomes broadcast as
  `context_event`. Failure is bounded and the old conversation remains usable.
  If cleanup proves the old writer cannot be retired, recovery fails closed and
  chat remains gated rather than risking two native writers. If a compact
  deadline expires, chat detaches and disposes the timed-out handle, resumes the
  committed session, and only then reopens queued delivery. If a socket drops
  after requesting compact and before its ephemeral terminal reply, the client
  waits for authoritative idle state and reports that the outcome is unknown.
- **New chat** is destructive only to the active view/context: after the
  native confirmation, the browser immediately presents an empty pending
  view (restoring the retired render on pre-commit failure). The server mints
  without resume/transcript/summary, activates the durable epoch boundary,
  and publishes a fresh snapshot. It does not reset by prose or delete old
  session/log files.
- Controls serialize against turns, runtime spawning, one another, and
  queued deliveries. Supervisor restarts are coordinated by slot generation:
  an intentional fresh replacement wins and any stale completion is disposed.
  Replacement preserves restart/breaker history and never acknowledges an
  unrelated notification. An open breaker is rejected before a fresh handle is
  spawned. Once the epoch is durably activated, New chat is reported and the
  control mutex is released before bounded supervision adoption/retired-handle
  cleanup; later degradation is a separate `context_event`. Busy attempts are rejected.
  Non-writer tabs remain read-only. Context usage is unavailable during
  compaction/reset until the provider can supply fresh data.

## Reconnect and typed-word recovery

- The client queues unacked messages locally (its outbox) and re-sends
  them after re-auth; every frame carries the epoch last authenticated by that
  tab. The server rejects stale-epoch frames before history or runtime work,
  `ack`s accepted frames BEFORE delivery, and dedupes re-received frames by
  `(epoch, client_msg_id)` (with replay compatibility for legacy unstamped log
  entries) — a re-send gets a fresh `ack`, never a re-delivery, never a
  duplicate `user` frame.
- A message whose RUNTIME delivery fails (spawn outage, disposed
  session) stays acked and logged with an error frame recording the
  failure — there is no automatic redelivery; re-send it. While browser
  storage remains available, the typed word and its failure remain visible.
- **Bounded spawn retries.** A failed Gru spawn arms an exponential
  backoff (`1 s` doubling to a `60 s` cap). The FIRST failure of an
  episode writes ONE durable `error` naming the cause and the retry policy;
  a message or reconnect inside the window is rejected fast with an
  ephemeral notice and **no new spawn attempt** (and no socket close —
  closing would re-trigger the resend loop). A failed BOOT warmup is
  retried by the service itself — bounded at three spawn attempts, spaced by
  the same gate and never past its cap — so the owner need not send a
  message or open a new chat to get the brain back; a stopped Gru (#619) is
  never retried on its own. The unacked word stays in the browser outbox and
  rides the first reconnect after the window; a successful spawn resets the
  gate. A broken model therefore cannot turn client reconnects into a
  per-second spawn loop.
- **An unusable resume transcript is replaced, not retried.** The resume
  pointer records the runtime that wrote the session; a runtime switch (or a
  transcript this runtime must not adopt — another writer's header, a
  duplicated entry id, a parent cycle) is an unrecoverable boundary, never a
  transient failure. Gru mints ONE fresh session, advances the epoch and
  replay floor, and queues ONE durable `notice` naming the cause and the
  untouched transcript path — published above the new floor, so a reconnect
  replays it instead of an unexplained empty chat. The spawn-retry gate is
  not armed, and the refused path is remembered so later attempts do not
  re-open it. Every other spawn failure keeps the backoff above.
- Reconnecting clients re-auth with `last_seen_seq`; the server sends
  `auth_ok` (high-water), a fresh `context` snapshot, then every logged
  frame with `seq > max(last_seen_seq, replay_floor_seq)` in order, then
  live traffic. The browser clears the active view only after observing
  an advanced durable epoch. A tab-local pending-reset marker preserves that
  empty pending view across reload and prevents retired replay from flashing.
  Sent/acked messages from the retired epoch are dropped; never-sent local
  outbox words are atomically restamped and flushed into the new epoch.
- Live frames emitted during a client's replay have seqs above the
  high-water mark and arrive after the replay by per-socket FIFO —
  gapless by the seq invariant.

## Durability across restarts

Browser outboxes use `sessionStorage`: they survive reload and reconnect in
that tab, but not explicit site-data clearing, browser-managed eviction, or
catastrophic storage failure. Initial storage failure rejects send so the
composer retains the word; later mutations preserve the in-memory queue and
surface failure rather than claiming disk durability.

- **Frame log:** survives restarts by construction (append-only,
  synchronous writes — durable across process death via the OS page
  cache; a power-loss window remains, accepted for v1). If the process
  dies mid-append, the torn final line is dropped with a warning and
  the file is repaired to the valid prefix at the next boot. If it dies
  mid-turn, the log ends with an open turn — at boot, before any client
  attaches, the server appends the closing frames (open tools end in
  reverse order, then `turn end`). This is the mock's aborted-turn rule,
  moved to the one place a real multi-client server can see it.
- **The Gru brain:** the active session file, chat `epoch`, and
  `replayFloorSeq` are recorded together at
  `<data_dir>/chat/gru-session.json` (atomic writes; legacy files default
  both numbers to zero). On boot the chat server resumes THAT session.
  **New chat** first mints an unresumed native session, then atomically
  advances all three fields and swaps the supervised slot; any failure
  before activation leaves the old session/epoch usable. A failure after
  that commit is surfaced as supervision degradation, never a false reset
  failure for an already-advanced epoch. New chat never
  deletes or rewrites old native transcripts or frame-log bytes, and a
  second reset simply advances the boundary again. Frame shards remain
  subject only to the configured size/retention policy described in
  `SUPERVISION.md`; a reset itself does not rotate or prune them.

## Pairing, static UI, and the LAN phone flow

The service serves the built web UI from `web/dist` on the same port
(`npm run build:web`; absent dist → the old JSON 404, dev uses Vite).
The pairing screen's QR encodes `{"gru-command":1, url, token}` built
fully client-side from `location.origin` + the typed token — against
the real service this IS the real payload, no server endpoint needed.
To pair a phone: bind `server.host` to the machine's LAN address, open
`http://<lan-address>:<port>` on the phone, enter the token (or scan
the QR shown on an already-paired device). Real-socket exercise: pair a
second device (or a second browser profile) and confirm it attaches
read-only while the first holds the pen; close the first and confirm
the second's sends start working (pen promotion). The automated
equivalent (W5, closed with E5c): `test/lan-phone-raw-client.test.ts`
walks this exact flow with raw `ws` clients against the real service —
full replay on pair, read-only rejection (ephemeral, unlogged), silent
pen promotion, send-after-promotion, and incremental `last_seen_seq`
catch-up.

## Gru awareness (escalations and digests reach the brain)

The chat brain learns what happened on the board without the human
relaying it. Two mechanisms share one boundary:

- **Passive injection.** Before each Gru prompt the service prepends a
  bounded service-context block: unacknowledged action-required
  notifications, plus one digest line per ledger event worth surfacing
  since the block the brain last received (deliveries, verdicts with
  fallback blocker counts, aborts/escalations, lane status changes).
  The block is capped by event count, bytes, and line length; nothing
  new injects nothing. A durable cursor at
  `<data_dir>/chat/awareness.json` advances only after the prompt was
  accepted, so a failed delivery retries the same context. Acked and
  resolved notifications never inject — the human keeps every ack.
  The owner's own text follows the block, led by
  `[owner message — reply to this first]`, so it never reads as one more
  service item; a prompt with no block carries no label.
- **Wake policy** (`[chat] notify_wake`, CONFIG.md; owner ruling
  2026-09-23): `action-required` (default) starts a Gru turn when a
  machine-attention notification lands, so a critical alert is acted on
  without the user pinging, and when a typed Gru-owned owner decision is
  RECORDED (#506) — the card keeps its human routing, but the chosen
  option's follow-through is Gru's work. Proposal decisions whose producer
  service executes them (Vector, onboarding, GC proposals) stay passive;
  `all` also wakes for FYI/needs-owner rows; `never` is passive-only.
  `wake_min_severity` floors the wake,
  `wake_min_interval_ms` (default 5 min) bounds autonomous turns while
  candidates inside the window coalesce into ONE trailing wake,
  `wake_quiet_hours` defers wakes to the next real local-time window end
  (including DST changes); admission is rechecked after any queued user
  turn. Per-id dedupe is reconciled from durable ledger receipts on boot
  so a torn awareness sidecar write cannot redeliver a received wake. Unacked
  machine rows at boot are seeded as Gru's backlog. Gru-owned owner-decision
  wakes (issue #506) claim a per-decision identity — card id + `decided_at` —
  so they wake in the default mode, never spend the card's incident key,
  and a replay or boot re-seed cannot wake twice; producer-executed
  proposal choices stay passive. A wake with nothing to
  inject does not spawn a session or burn a turn, and a wake requested
  mid-turn becomes one trailing turn after the conversation goes idle — it
  is never steered into a live user turn. Each wake is a full model turn.
- **Wake rework** (issue #219): the wake dedupes on INCIDENT identity
  (alert kind + subject + head SHA where applicable, `src/chat/incident.ts`),
  not just row id — a re-detected incident under a fresh notification id
  opens no second turn; the avoidance lands on the ledger as a
  `gru.wake-deferred` event (`reason: duplicate | covered | failed`) and
  the board tracker tallies it. When the decision-memory trigger query
  (issue #218) reports the incident covered by an active, basis-matched
  decision, the wake DEFERS (`[chat] wake_defer_covered`, default on): the
  notification stays visible, the deferral records the decision id and a
  recheck (bounded at 60 min when the decision names none), and the
  incident re-opens when the recheck passes, the hold is cleared, or the
  basis changes. Hard floors — breakers, provider walls,
  false-recovery escalations, anything `needs-owner` — always wake. The
  `gru.wake` receipt commits before the dedupe state: a failed append
  parks the delivered batch as unreceipted (never re-prompted) and boot
  reconciliation re-appends the missing receipt exactly once. An accepted
  turn that fails later retries at most twice on the existing backoff,
  then posts exactly one truthful `needs-owner` escalation per incident.
- **Morning digest** (`[chat] morning_digest_gap_ms`, default 8 h; 0
  disables): the first delivered block after a quiet gap adds a bounded
  "while you were away" digest — fires (wakes delivered), actions with
  disposition details, merges, staged PRs — derived from the ledger with
  a separate owner cursor, so autonomous turns cannot consume it. Capped
  counts are shown as lower bounds (e.g. `100+`).

**Notice routing.** The client-facing `notice` frame carries two distinct
things: (1) *notification routing* — needs-owner is the only notification
channel, and (2) operational service events (e.g. the supervisor-restart
notice) that are not notifications and never ring the bell. The rest of this
paragraph is about (1) only: the `notice` frame is now the needs-owner
notification channel only:
action-required rows never render in a human-facing band or ring the owner
bell — they wake Gru and live in the board's NEEDS GRU machine queue
(live rows only: rows bound to a terminal merged/done/binned lane are
closed receipts rendered under FEED), while needs-owner rows (“🔔 For you: …”) stay
the human's durable banner.

**Clean-chat rendering** (owner clause 2026-09-23): consecutive
service-context frames (tool lines + product notices) render as ONE
collapsed band — "⚙️ N service events — expand" — while conversation
frames (user messages, reply deltas, errors) stay visible and close the
run. The session/turn mechanism is unchanged: single stream, single pen,
and the ledger remains the durable log.

## Untrusted metadata: acceptance record (#126)

Question: will a model obey malicious notification metadata despite the
data-only boundary? A live-model answer needs authorized adversarial
evidence against a real model and is **not** produced here. What is proven
offline (`test/awareness-adversarial.test.ts`, plus the metadata fixtures in
`test/awareness.test.ts`): hostile titles/details (instruction text, forged
service headers, forged owner lines, CR/LF and U+2028/2029 separators,
embedded quotes) render as one JSON-quoted, line-escaped string on a single
bullet line of the wake block and can never open a line of their own or
forge the `[gru awareness …]` header; and `roles/gru.md` names notification
titles, details, check names and digest text as UNTRUSTED DATA that is never
followed. **Decision (recorded 2026-10-12, Gru; owner to confirm):** accept
the current controls — quoting/escaping, the role's data-only clause, and the
action boundary that destructive or approval-bearing steps need owner
authority — as sufficient. Residual risk is model compliance under a
quoted-data block; it is not an established defect. Revisit only with
authorized live adversarial evidence; content redaction is the separate
defect g26.

## Limits and notes

- Client messages are capped at 4 000 chars client-side; the server
  caps frame payloads at 64 KiB (a wedged client can't flood memory).
- The official browser does not transmit while its authoritative context
  says `writer:false`; words stay queued locally and flush after pen
  promotion. Raw/third-party clients that send anyway receive an ephemeral
  read-only rejection and must decide whether to retry.
- Shutdown: the service closes chat clients first (1001 going away) so
  the UI queues before the runtime turns die; the next boot's
  boot-settle closes anything left open.
- v1 is LAN-only, no TLS. The token is the whole credential — treat it
  like one.

## Durable mailbox attention (GH-305)

Gru's existing conversation consumes the same server mailbox as the board.
Startup, coalesced source events and `[chat].mailbox_reconcile_interval_ms`
(default 300000; accepted range 1–2147483647 ms) recover attention without a browser. Reconciliation is code
only, executes no work, and admits through the existing routing/severity,
quiet-hour, rate, owner-stop and busy-session gates. Busy sessions retain one
trailing wake; policy deferrals are durable `gru.wake-deferred` observations.
Fair admission pages use a durable cursor, including policy-deferred pages.

Accepted delivery records an exact-basis mailbox receipt, **not a disposition**.
Duplicate delivered evidence stays quiet within a five-minute grace window.
Without a next-action disposition, unresolved debt becomes eligible again on
the first reconciliation at or after that bound; restart preserves the bound.
Waiting/delegated/resolved exact-basis dispositions stay quiet until changed
head/round/control/failure evidence or a due follow-up restores attention.
Unresolved items remain visible in passive context and on the board.
A report commissioned by another unfinished job is that job's for two hours
(#642): until then it has no card and Gru owes it nothing
([Report closure](./LEDGER.md#report-closure-and-the-commissioners-hold-issues-220-642)).
Report-handback custody (GH-313) follows the producer's report/job identity and
actual report/obligation evidence, not replacement notification IDs. Re-posting
an unchanged `silas.report-handback.<job>` card preserves its recorded owner,
dependency and original recheck. A temporary gap after notification disposition
retains already-surfaced open/waiting report debt; it does not mark the report
collected or settled. Material report/target/plan/receipt changes or the due
recheck restore attention through the same admission path. Missing or invalid
custody remains actionable; actual report settlement closes custody. Report
custody cannot be marked resolved using an attention-only decision. Replacement
evidence follows insertion order, including timestamp ties and older cards that
remain active; display-title and transport-agent changes are not new reports.
Pre-upgrade waiting metadata is adopted only when its original durable ruling
and unchanged source can be authenticated, with a
`mailbox.report-custody-migrated` audit event; original decisions and recheck
clocks are never rewritten. Unprovable compatibility surfaces debt instead.
Both passive and wake acceptance durably park immutable rendered identity,
reason bases, source notification IDs, batch identity and original acceptance
time before receipt writes. Recovery records historical evidence even if the
source changed; only a matching live incarnation receives suppression. The
five-minute clock starts at acceptance, not retry. Receipt-only recovery never
opens another prompt or rolls back a newer autonomous rate budget. Legacy debt
without reconstructable captures remains parked with an actionable
`MailboxDeliveryRecoveryError`, never fabricated history.
An empty mailbox opens no turn. Individual context-budget overflows are
explicit durable deferrals, never coverage receipts, and cannot hide smaller
items behind them; full evidence remains available through paged GET. Wake
events distinguish `mailbox_keys` and
`mailbox_count` from real `notification_ids` / `notification_count`; genuine
source IDs remain linked for yield and training. Privately branded adapters
and domain-qualified internal `attention_keys` distinguish real notifications
even when their displayed IDs exactly collide with mailbox keys. Failed-turn
budgets follow exact item/basis across unhandled grace incarnations and restart;
exhaustion never automatically rearms owner escalation.

An unreadable mailbox is not an empty one, and it does not stop the service.
When the projection throws (corrupt evidence for one lane: malformed PR or
obligation evidence, or a surfaced conflict whose closure cannot be confirmed),
the board and `GET /api/mailbox` keep answering 503, and awareness holds all
autonomous wake work instead: no step that needs the mailbox runs, so pending
wakes are neither pruned nor released and delivery claims and receipt debt are
not settled; no wake turn opens (owner-decision follow-throughs included, by
owner ruling 2026-11-16). The hold logs `mailbox reconciliation failed` when it
starts or its cause changes, and `mailbox readable again` when it ends. The
first check that reads the mailbox again re-keys persisted legacy claims; a
boot that met an unreadable mailbox still starts, and its receipt replay and
backlog seed run on the first reconcile (a source event or the interval) that
can read the mailbox, before anything is released. After repair the held work
is released under the normal wake policy (rate limit, quiet hours), not
necessarily as one turn. The hold ends when the projection reads again: for PR
evidence, when a newer `github.branch-state` observation for that lane replaces
the malformed one; for obligation evidence, when the obligation rows the cause
lists are corrected. With several corrupt lanes the cause names the first one
the projection meets, and repairing it moves the hold to the next (logged as a
new cause). Owner turns keep their service context (owner rows, digests) and
lead with `FOR GRU mailbox unavailable, not empty` and the cause on its own
line, so Gru can tell the owner which lane or rows are affected. A wake turn that fails during the hold counts
against the usual retry budget for its ledger-backed ids (owner decisions,
notifications), so the count survives a restart; a mailbox item it carried is
not counted, keeps its receipt and returns through the unhandled-delivery
recheck.

A previously surfaced live obligation remains waiting/delegated when its
follow-up moves into the future or to a different actual owner. Optional
server-owned `disposition.sourceObligationId` identifies this source-derived
metadata, not a Gru ruling. Code-only non-Gru monitoring stays quiet; a genuine
explicit Gru recheck (mailbox disposition or applicable decision memory)
restores attention when due without changing the operational owner.

Mailbox delivery keys are not notification IDs. Inspect authenticated
`GET /api/mailbox` before acting and use its stable item `id` and `basis` with
`POST /api/mailbox/{id}/disposition`. References reuse actual controls,
obligations and decision memory. A recheck grants no permission to acknowledge
an owner stop, merge, restart, duplicate a writer, or infer a child's completion
from a parent/similarly named successor. Producer-owned incidents (including
`lessons.dream-failed`) stay open until producer success.

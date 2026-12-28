# Board — the live dashboard (E6)

The board is the product's flagship window: repo-grouped job rows with
state chips, review rounds with per-lens live chips, the crew rail
(gru, silas, minions, and lens children), the notification center, and
per-agent transcript views — all fed live from the ledger through the
event bus. The browser is the only required window; the board is
read-only by design (dispatch authorship UI lands with E8).

Data flow:

```text
runtime adapters ──(registry event tap)──► board engine ──► ledger rows + events
                                                │
ledger API writes ──► event bus ──► board WS push (fresh snapshot)
```

The engine maps adapter events to ledger rows/events (spawn → agent
registered; state → agent state; turn lifecycle → activity + lens-chip
derivation; fatal error → lens error + notification). Every snapshot is
read straight from the ledger — a restart can never diverge from the
record. Agent rows additionally carry the #171 runtime classification
(`current` / `historical` / `unverified`) derived per snapshot from live
ownership evidence (registry handles ∪ supervision views) and a
supervision-corrected `status` — pure reads, so startup, reconnect and
restart produce the same truth without data edits.

## HTTP API (token-authed: `Authorization: Bearer <pairing-token>`)

| Method + path | Purpose |
|---|---|
| `GET /api/board` | the full snapshot: `repos[]` (grouped jobs + rounds + lens chips), `agents[]`, `notifications[]` |
| `GET /api/transcripts` | session transcript list (newest first; ledger-bound agents carry ids/labels) |
| `GET /api/transcripts/file?file=<rel>[&q=&before=&limit=]` | one transcript: paged entries (`before` = exclusive upper index, newest-first, `nextCursor`) or case-insensitive search — newest-first scan under a bounded cap, `scanned`/`total` disclose truncation |
| `POST /api/jobs` | `{id, repo, title, baseBranch?}` → job (`dispatched`) |
| `POST /api/media` · `GET /api/media?job_id=` · `GET /api/media/:id` | PR media: a minion submits a capture of its lane's committed head; the list also carries GC's camera's latest run and the newest media coverage; the board reads one capture's bytes (hash re-verified) for the FOR YOU previews ([PR-MEDIA.md](./PR-MEDIA.md)) |
| `POST /api/jobs/:id/status` | `{status}` — validated against the [job machine](./LEDGER.md); `binned` is the terminal discard (any non-terminal source; never resumable). A `binned` request for a job whose only live request was deferred before reaching its worker is closed out by the service (optional `reason` ≤ 500 chars, optional `by`): `200` adds `closeout: {state, id, generation}`; `409 request_closeout_refused`/`_stopped`/`_superseded` and `400 invalid_reason` are its typed refusals ([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#canceled-request-closeout-523)); every other job is unchanged (a `reason` over 500 characters is refused first, whatever the job) |
| `POST /api/jobs/:id/closeout` | `{expected_status, expected_pr_url, provider, reason}` — guarded administrative closeout of a parked PR-backed lane whose recorded provider observation is CLOSED-without-merge; audited, idempotent, refusals are `409 closeout_refused` + `code` ([OPERATIONS.md](./OPERATIONS.md)) |
| `POST /api/silas/directives/:request/closeout` | `{reason}` — the keep-parked closeout (#564) of a deferred request whose job stays `parked`: the request is retired, its debt closed and its card resolved, and no job status is written. `200` is the job object plus `closeout`; `409 request_closeout_refused`/`_stopped`/`_superseded`/`_mode_conflict`/`_target_mismatch`/`_not_applicable`, `409 job_not_parked`, `400 invalid_reason`, `404 not_found` ([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#canceled-request-closeout-523)) |
| `POST /api/rounds` | `{jobId, lenses? (default 9), targetRef?}` → round (`pending`) |
| `POST /api/rounds/:id/status` / `:id/verdict` | `{status}` / `{verdict}` |
| `POST /api/agents` | `{id, role, label?, jobId?, roundId?, sessionFile?}` (upsert) |
| `POST /api/agents/state` | `{id, state}` |
| `POST /api/notifications/needs-owner` | `{title (1-500), detail (1-4000), decision (required typed object: question, context, recommendation, recommendedOption? (the id of the option the recommendation picks), link? ({url, label}: https only, no whitespace/control characters, no credentials or alternate port, short visible plain label), ifNothing, reservedClass, whyNotDelegable, discussion, options), idempotencyKey? (1-128 of [A-Za-z0-9._:-])}` — Gru's owner escalation into FOR YOU (decision #100, 2026-10-12); a bare title/detail post is `400` — and so is a card that breaks the plain-language standard (internal vocabulary or a machine token on the face, no recommendation, no `ifNothing`, no notice guidance for its kind: [FOR-YOU.md](./FOR-YOU.md)). Without a key every valid request is its own row. With a key the key names ONE escalation: a retry with the same key and same title/detail/decision returns the existing row (`200`, no second row or bell; first creation is `201`); the same key with a changed title/detail/decision is `409 idempotency_conflict`; a new key is a new decision. A row written before typed decisions were required (stored `decision: null`) that an identical title/detail replay names is upgraded in place while it is still open — it adopts the typed decision (`200`, the same single FOR YOU item, a `notification.decision-adopted` event recording the authenticating `credential` — `shared-bearer` — and `declaredActor: null`, since the bearer proves only a paired caller) — and is `409 idempotency_conflict` with `code: legacy_closed` once the owner has already acked or resolved it, or `code: decision_present` when the row stores a decision (even one that no longer parses) or already records a choice; a row that vanished before adoption is `404`. The adopted decision is checked against the plain-language standard; the row's stored legacy title is not rewritten, so it is not re-judged (a row whose title predates the rule still adopts). Only owner-escalation rows adopt: a machine row is refused as `not_owner_decision` (checked before anything else on the row), and every provenance credential must be non-empty — the routes always supply `shared-bearer`, so a blank one is an in-process programming error, thrown as `BlankProvenanceCredentialError` before anything is written and never an HTTP outcome (#395, #396). Retry an uncertain outcome with the SAME key. A key whose card was later **withdrawn** answers `409 idempotency_conflict` with `code: "withdrawn"` (the question was retracted, not answered); re-post with a new key to ask the owner again. A withdrawn legacy row answers the same `withdrawn` code |
| `POST /api/notifications/:id/shown` | `{surface}` — display receipt (idempotent per surface; the shown:true doctrine) |
| `POST /api/merge/owner` | `{jobId, sha}` — MERGE on a FOR YOU ready row: merges the job's GitHub pull request at exactly `sha` → `{merged: true, number, url}`. `404 not_found`; The owner's button: Gru, Silas and minions never call it. `409` `not_ready`, `in_progress`, `already_merged` or `github_refused`; `502 github_failed` when GitHub could not be read or never answered; the `detail` is what the owner reads |
| `POST /api/notifications/:id/ack` | `{by?}` — feed/notice acknowledgement only; refuses machine rows (400). The UI shows it only on FYI rows (`Mark seen`) |
| `POST /api/notifications/:id/decision` | `{optionId, expectedDecision, by?, note?}` — records the owner's choice only when the full typed decision still matches what the caller displayed, so a reused option ID cannot bind an old label to a new consequence (`409 decision_changed`). A recorded decision is distinct from resolution; duplicates are idempotent and a different option is refused (409). `note` is the owner's words from the card's "Add context or ask" box: trimmed (CRLF to LF), blank or absent means none, and a note that is not text, carries control characters or runs past 1000 characters is `400 bad_note` with `code` `note_not_text` / `note_bad_characters` / `note_too_long` — never cut to fit. A card GC's own code carries out as pressed (`carriedOutByGc` on the snapshot row, from `producerFollowsDecisionThrough`: raid and fix proposals, disk reclaim, worktree and onboarding cards, `merge.auto-*`, …) takes no note: `400 bad_note` `note_not_taken`, checked again at the ledger's write boundary, and nothing is recorded. It is stored with the decision (`decidedNote` on the row and the snapshot, `note` in the `notification.decision` event); replaying the same option with a different note is `409 decision_recorded`, and a replay on a pre-upgrade row that holds the option without a time stores the note it carries |
| `POST /api/notifications/:id/withdraw` | `{by, reason}` (both non-blank; `by` must be `"gru"`; `reason` is checked as owner-facing text and is one line with no control or invisible formatting characters) — Gru takes back its own open, undecided `gru.owner-escalation` card because the question no longer needs an answer. Only that kind is in this route's scope; every other kind is `409 not_withdrawable` and keeps its producer's own path. `by` is a **declaration, not proof** (any other value is `400`): the shared bearer proves a paired caller, not an actor, so it goes on the route's own log line, with the outcome, once the card has passed its checks, never onto the durable row (the row keeps the existing `producer-withdrawn` shape: `resolvedBy: "producer-withdrawn"`, `resolvedAt`, reason in `resolutionDetail`, one `notification.resolved` with `by: "producer-withdrawn"`, `withdrawn: true`; no new column). A decided card is `decision_recorded` whether open or already resolved; a card the owner already acknowledged is `acknowledged` and is left as it is; an already withdrawn card replays `200` with no second event; another resolved card is `not_open`. Unknown id `404`; blank input `400`; refusals are typed `409 decision_refused` ([FOR-YOU.md](./FOR-YOU.md)) |
| `POST /api/notifications/:id/decision-options` | `{options, by?}` — the supported discussion bridge: attaches agreed options to an undecided, unresolved, discussion-only `needs-owner` decision (audited as `notification.decision-options`). It records NO choice and every other row shape is refused (409: `not_discussion`, `decision_recorded`, `not_open`, `no_decision`, `not_owner_decision`). Only the incoming option labels and consequences are checked against the plain-language standard ([FOR-YOU.md](./FOR-YOU.md)); a pre-upgrade discussion row's stored question/recommendation is not re-judged, so the bridge still settles it |
| `POST /api/notifications/:id/disposition` | `{detail, action?, actor?}` (non-empty detail). **Actorship (decision #99, 2026-10-12):** `actor` may only be omitted or `"gru"`, else 400; the shared bearer proves a paired caller, not Gru — `notification.resolved` records `credential: 'shared-bearer'` and the caller-declared `declaredActor`) — authenticated Gru disposition for an action-required ID after substantive action; resolves it with a ledger event and closes any unresolved-attention owner follow-up; never clears unrelated owner stops. A blank detail is refused (400) before anything runs. Disposing an open `supervision.breaker` (or re-arm-fenced) alert re-arms the stopped lane through the guarded recovery-authority fence: a refusal is a typed `409 rearm_refused` and consumes nothing; a row that takes no machine disposition (not action-required), open or already resolved, is `409 disposition_refused` (`{error, code: "disposition_refused", rearm, detail}` naming the rule — distinct from `rearm_refused`; `rearm` is `not_applicable` when refused before the supervisor is consulted) before the supervisor is consulted; if the row is retriaged while the supervisor is consulted, the disposal's own re-check refuses it the same way, and a row removed meanwhile answers `404` (`{error: "not_found", rearm, detail}`), and a disposal that fails any other way after the supervisor acted answers `500 disposition_failed` (`{error, code, rearm, detail}`); either way, when the supervisor had already acted the `detail` says so, `rearm` names what it did and a `notification.disposition-refused-after-rearm` event (`{id, rearm, outcome: refused | removed | failed, reason}`) records it, best effort (the alert stays open for a person); a superseded-stop closure that cannot be recorded — a failed write, or a replay naming another agent or job — is `409 rearm_refused` (`{error, code, detail}`; `superseded stop closure could not be recorded: …`); a throwing guard is `502 rearm_failed` (`{error, detail}`); the response carries `rearm: accepted \| not_applicable \| superseded \| closed` (accepted = a stopped lane was re-armed, not_applicable = pure record, superseded = the stop closed without a restart because its captured turn was superseded by a park/resume or fresh authority — continue the lane with a fresh re-brief/directive, #385; closed = a JOBLESS stop was closed without a restart by the named `action`, no completion and no cessation, #561). **The optional `action` (#561)** names one supported disposition action: `action: "close-stop"` closes a jobless stopped breaker's alert instead of re-arming it (an at-most-once `supervision.stop-closed` record; an open provider recovery, a live handle or restart, and a job-bound stop all still refuse with the alert open; a retried disposition answers `closed` from that record, while a retried disposition on an already-resolved row is the idempotent `not_applicable`). Any other value, including an empty one, is `400 invalid_action` before the hook runs, and `action` on a `needs-owner` row is `400` (it is action-required-only: `action` never accompanies an owner follow-through). A fence appearing after acceptance keeps the stop visible and raises a fresh bound alert, so the debt always has a live control. On a `needs-owner` row it records FOLLOW-THROUGH for an already-recorded owner decision (an undecided row is refused: resolution never silences an unanswered question), with the same `credential`/`declaredActor` provenance on its `notification.resolved` event (#396) |
| `POST /api/lenses/bind` | `{roundId, lens, agentId}` — chip follows the agent's events |
| `POST /api/lenses/outcome` | `{roundId, lens, state: done\|error, note?}` (live derives from agent events — never posted) |

401 without/with a bad token; **503 `not_configured`** when no pairing
token exists (empty token = locked door, never open). Illegal
transitions and unknown entities are 400/404 with the reason in
`detail`; a guarded closeout refusal is a typed `409 closeout_refused`
whose `code` names the refusing guard. Bodies are capped (200 KB).

PR state derives from the record: a `merged` job reports `merged`; a
terminal non-merge job (`done`, including a closed-without-merge
administrative closeout, and `binned`, a discarded lane) is a closed
receipt — its registered PR is never presented or counted as open (and
closure never infers a merge); any other lane with a registered URL
reports `open`. A binned row renders with the distinct dashed muted
`binned` badge and stays in COLD behind an explicit “Show N binned
records” disclosure (the band's complete count includes it; opening the
disclosure is inspection only — never an ACK, a transition or an
approval). Binned rows keep their full round history in the expanded
body: the discard is inspected, not erased.

## Board WebSocket — `/board/ws`

JSON frames; **first frame must be `auth`** (same pairing token, 5 s
deadline); transport-level ws pings keep half-open connections from
lingering (two missed pongs terminate → client reconnects):

```jsonc
→ { "type": "auth", "token": "…" }
← { "type": "auth_ok" }
← { "type": "board", "snapshot": { … } }   // immediately, and on EVERY change
← { "type": "error", "message": "…", "fatal": true }  // then close
```

Deliberately simpler than the chat contract: snapshots are **idempotent
and last-write-wins** — no replay/seq machinery. Rapid changes coalesce
(~150 ms) into one push. A reconnect starts over (auth → fresh
snapshot). Post-auth inbound frames are ignored (board clients only
listen). Bad token / non-auth first frame / timeout → fatal error +
close. The client validators live in `web/src/lib/board-protocol.ts`
(parity-tested against the server parser in `test/board-frames.test.ts`
— both directions).

Upgrade routing on the one HTTP server: the chat handler owns `/ws`
(passing declared sibling paths), the board handler owns `/board/ws`
and — as the last-attached handler — terminates unclaimed upgrade paths
(no stray socket lingers).

## The UI (`web/`)

- **Cockpit (rework, owner-approved 2026-10-17):** the estate is
  full-width. The sticky **command bar** — the only sticky chrome above the
  board column at every width (the shortcut strip and band heads pin under
  it) — carries the logo badge and the title, the PLAN and BUILD tabs
  (#693; a full-width row of their own below 720px; each with a coral
  count of what waits on the owner there, FOR YOU's rows: PLAN those of
  plans, BUILD all, none at zero, the same on both pages — owner ruling
  2026-12-19, option A, [PLAN-ROOM.md](./PLAN-ROOM.md#for-you-on-plan)), the RADAR and
  ROUND pills (only where row 1 has room for them whole: ROUND steps aside
  first, then RADAR, except that a lost board socket always shows RADAR),
  the **health pill** (on row 1 where it reads in full there, on one line
  or two, else on a row of its own, a shape it keeps while a count
  changes; deploy, Silas, verify, disk and cure,
  the ones that need a look first, then the Gru wake chip), the
  owner-chime speaker, the notification bell, theme and
  settings — no lens toggle: chat is always docked on desktop and the FAB
  owns chat under 1100px. The board column opens with the **KPI cards**:
  HEISTS (with a stage bar toward done), MEGAMINIONS (every job a minion
  commissioned), CREW (sub-minions, active and queued, folded in when
  reported), PRS, REVIEWS and VECTOR RAIDS (from the snapshot's `vector`
  block; dashed `off` until raids are enabled, absent from an older
  server), plus **NEFARIO** (GH-505) when the snapshot carries a
  `briefingReview` block: how many briefing reviews are under test, the
  newest live round and tier (`round N · <tier>`, suffixed `· advisory` at
  stage 1), today's verdicts, the blocking findings caught before dispatch,
  and — at any enforced stage — today's refusals as an alert fact. The
  snapshot's `briefingReview.stage` is `'advisory' | 'high' | 'high+medium'`;
  there is no compatibility shim for the unshipped `'medium'` spelling. The card shows
  the round's aggregate verdict only, never per-lens chips; a server that
  could not read the events sends `null` and the card renders dashed
  `unavailable`, while an older server sends no block and no card renders.
  Seven cards still fill one row on the wide board (`data-count='7'`). Every
  count is a `data-kpi` span tied to the same derivations
  the v4 strip used; a headline number stands alone and grows freely, fact
  counts reserve a two-digit slot (`tabular-nums` + a floor), so crossing
  9→10 never reflows a label. At ≥1100px it is three panes — chat (~30%, collapsible,
  resizable) | board | crew rail — with 4px drag splitters (sizes persist
  per breakpoint; double-click resets), no Gru FAB, and one scrollbar, the
  page's: the crew rail rides the page rather than scrolling on its own
  (docs/UI.md, "Cockpit layout"). At 900–1099px the board + rail
  hold the page and chat overlays via the Gru FAB (right drawer, dimmed
  board behind); below 900px the rail stacks under the board and the FAB
  opens a bottom sheet.
- **Dashboard:** a permanent **FOR YOU** owner band sits ABOVE the job
  bands (owner approval 2026-09-28; decision-inbox release 2026-10-11):
  the owner's pending obligations — typed owner decisions (question,
  recommendation, options with consequences; choosing one RECORDS the
  choice and the row stays "awaiting follow-through" until its producer
  resolves it), owner notices whose action is outside the app (no fake
  Ack), lesson proposals, and the server-projected, evidence-bound
  **ready PRs** (see below). Viewing completes nothing: the header count
  is owed actions, not unseen rows; a row settles only on recorded
  follow-through or confirmed merged/closed state. An ANSWERED decision
  keeps its row until that follow-through, but it is Gru's work, not the
  owner's (owner pick 2026-11-20): it leaves `N pending`, the
  `N things need you` headline, the section strip's FOR YOU count and the
  bell's unread badge, and it never toasts or chimes when it arrives
  already answered. The band names it beside the headline (`Gru is
  carrying out 1 answer`); with only answered rows the headline reads
  `Nothing needs you`, the rows stay visible, and the quiet "nothing needs
  Gru either" line steps aside (it would contradict the line before it).
  Rows are deterministic: what still needs the owner first, then answered
  rows, newest first within each (stable `owner-decision:{id}` /
  `owner-notice:{id}` / `owner-proposal:{id}` / `owner-pr:{jobId}` action
  keys), so an open question never sits behind answered cards.

  **Add context or ask** (owner 2026-12-20: "something akin to
  planning"): PLAN's question-deck box, same words and look, with Gru in
  Margo's place (`web/src/ui/for-you-ask-box.ts`, words in
  `web/src/lib/for-you-ask.ts`). Quiet until used:
  - A decision card with live options has a 💬 **Add context or ask**
    toggle under its options. Its box ("Your words on this one") says
    "Press an option and these words go with your answer as a note." and
    "Gru reads your note with your answer."; closed with words in it, the
    toggle reads **Note added**. Pressing an option sends the trimmed
    words as the decision's `note` (a note past 1000 characters is said
    while typing and refused by name at the press; the words stay). The
    answered card shows **Your note: …** under the recorded choice.
    **Ask Gru first** sends the words to Gru's chat instead, about the
    card, without answering it. While a question is on its way, its
    words are the question's: an option pressed then carries no note,
    and the box's hint says so.
  - A decision GC's own code carries out as pressed (`carriedOutByGc`)
    gets the ask half only, under one plain line: "GC carries out the
    option you press as it is. To change what happens, ask Gru first."
    Its toggle and button read **Ask Gru first**; its words never ride an
    option press.
  - A discussion-only card's box is out from the start; its one button,
    **Discuss with Gru**, sends the words to the chat about the card.
  - An owner notice, a Book of Lessons proposal and a ready pull request
    get the ask half only: **Ask Gru about this** opens the box with one
    **Ask Gru** button. Plan rows keep their own buttons (PLAN has the
    deck).
  Sent words go through the chat's own path (docs/CHAT.md, "A message
  about a FOR YOU row"): the chat comes into view with the owner's bubble
  and its About chip, the card stays open and says "You asked Gru at
  HH:MM. The answer is in the chat." When the chat cannot take the words
  (not connected, another tab holds it, a New chat under way) or the
  server refuses the card (closed meanwhile), the words stay and one line
  says why. With neither an ack nor a refusal after 20 seconds, the card
  says "Gru has not confirmed your question yet…" and keeps the words;
  the message stays the chat's (no second send), and a late ack settles
  the card. A draft lives per row for the sitting, shared by the band and
  the bell: a snapshot push keeps the open box, the words, the caret and
  the focus (put back with `preventScroll`), and it is spent when sent or
  when the card is answered with it. A card answered without the box's
  words (another tab, or a `409` because the answer landed first) keeps
  them on the answered card, band and bell, under "Your note did not go:
  this card was answered without it. Send it to Gru, or discard it.",
  with **Send to Gru** and **Discard**, until the owner does one. Escape
  closes the box and keeps the words; ⌘/Ctrl+Enter sends a question
  (never presses an option). A stale board shows no box. Who reads the
  note: Gru, on its next wake or the owner's next turn (the decision line
  carries it whole once, `src/chat/awareness.ts`; a block that shows the
  card again says the note was delivered and to read it as the card's
  `decidedNote` in `GET /api/board`). Focus
  survives snapshot re-renders, and the tail hides behind an expander
  that says what it holds (`+N older pending`, `+N answered`, or both)
  — the engine already merges EVERY unacked needs-owner row
  into the snapshot, so no pending obligation is lost to the bounded
  feed. The row's action is **OPEN PR** for a GitHub pull and **OPEN
  MR** for a GitLab merge request (external https link only) — a link
  click is never a merge. Beside OPEN PR, **MERGE** merges a GitHub pull
  request without opening it (`POST /api/merge/owner`): the first press
  asks to be sure (for 15 seconds; a double click or a held key never
  answers it), the second has GC ask the readiness gate again, read
  the pull request on GitHub (open, not a draft, same head, the base
  branch the work was given, still `clean`), and merge with a merge commit naming exactly the head the row
  shows; a refusal is shown in words on the row. A repository that does not
  allow merge commits refuses it: merge there with OPEN PR. It is recorded
  as `merge.owner-requested`, then `merge.owner-merged` (the row leaves at
  once; the job turns `merged` on the next GitHub poll) or
  `merge.owner-refused`. GitLab merge requests and the PLAN page's band
  have no MERGE; the provider is the job's own link, never
  inferred from whichever observation exists. A question card may carry an
  optional provider link (`decision.link`): one https-only URL with no
  whitespace or control characters, no credentials or alternate port and a
  short visible plain label, rendered beside the question as the same
  **OPEN PR ↗** action the ready row uses (an external https anchor with
  `target="_blank"` and `rel="noopener noreferrer"`; the label is its title
  and its accessible name is `OPEN PR ↗ — <label>`, keeping the visible
  action in the name). Opening it only opens the
  provider page — a link click is never a merge and records nothing. It
  works on question cards with no job (promotions, documentation changes),
  neither changes the ready row nor projects readiness, and stays on the
  answered card face (outside the folded recap) until follow-through
  resolves. A heist of a plan names it
  above its facts ("📐 Pantry Pal", `plan` on the row, a link to the plan),
  as its job row does, so two heists of one name in two plans are told
  apart. Readiness is projected
  SERVER-side (`ownerPrs` on the snapshot) from the conjunction of
  durable exact-head facts: `in-review` job + a recorded PR/MR link that
  parses on a supported host, an observation of that same provider — a
  `github.branch-state` whose `pr_url` matches the recorded pull, or the
  `gitlab.mr-observed` read the GitLab signal poll (or a review round)
  recorded for the MR with the same host/project/iid (see
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#gitlab-merge-requests)) — with the
  change explicitly OPEN (a closed-without-merge pull or MR is never an
  open obligation), `merged:false`, mergeability **proved clean** for
  THAT head (a moved head invalidates the old mergeability — the poll,
  and the MR read, fail closed until the host answers for the new head),
  CI observed **green at that exact sha**, and the job's NEWEST review
  round `verdict-posted` / `approved` with its frozen `targetRef` equal
  to that sha. **A pull request that runs no checks** (a repository whose
  pull requests run no GitHub checks at all) gets its row on an observed
  fact instead of green CI: no check run was ever observed at that head,
  and a `github.head-checks` read the GitHub poll takes **after** the
  newest round's approval found zero check runs and zero commit statuses,
  each against GitHub's own total. The poll takes that read only for a
  head that is approved and shows no check run (a hold on the job does not
  stop it), at most 4 reads a tick across all lanes, and again while the
  head waits, backing off as the answer stays the same: 5 minutes after the
  first read, then 10, 20, 40 and every 60 minutes (never sooner than one
  poll interval). A read that fails records nothing and is taken again on
  the next tick. Each read records the period until its next one, and the
  row stands only while the newest read is at most two of those periods
  old (10 minutes after the first read, 2 hours once reads are hourly), so
  a poll that stopped withdraws the row; an open BUILD or PLAN tab drops it
  on its own clock at that moment, with no new snapshot. A check run that
  registers late is seen on the poll's next tick and decides at once; a
  commit status that appears later is seen on the next head-check read.
  Rows stay continuous while the reads that fall due within one period fit
  in it: at a 60-second tick, 20 lanes per 5 minutes (lanes approved at
  about the same time) and 240 per hour (lanes that have waited longer).
  Where the head declares GC's full verify command
  (`[verify] full` in its committed `.gru-command/worktree.toml`, or a job
  scope named `full`), GC's newest full run at that exact head must have
  passed; where it declares none, the row is still offered. The row says
  which: "No checks run on this pull request. GC's full test run passed
  and Perkins found no blockers." or "... this repository sets no test
  command for GC, so nothing was run." A head with commit statuses but no
  check runs, more checks than one read holds, or pending or failed checks
  gets no row, as before; GitLab is unchanged (a merge request with no
  pipeline gets no row: GC cannot prove "none" there). The GitLab signal poll re-records an unchanged observation
  once it is 24 hours old, so a merge request's evidence must be younger
  than 24 hours to count (the row shows the observation age); older
  evidence, a newer failed read, or a link on a host this service does not
  support for GitLab renders no row. The poll keeps that evidence current
  where the round only reads on freeze, but it acts on merges alone: a
  conflicted or red-pipeline MR changes no lane, and a closed-without-merge
  MR simply stops rendering. Anything
  missing, stale, moved, dirty, blocked, pending/failed, or
  changes-requested renders no row (fail closed — no heuristic).
  Known limitation (deliberate): GitHub-native review approvals beyond
  `mergeable_state` are not separately projected; the Perkins verdict is
  represented by the head-bound approved round. This freshness bound is
  evidence aging, not owner escalation: nothing is timed out or nagged.
  A ready row also carries the job's **PR media** bound to that exact
  head ([PR-MEDIA.md](./PR-MEDIA.md)): a strip of stills (each opens full
  size) and clips (each plays in place), then one line naming the head,
  any superseded older-head captures, and where the captures stand on the
  PR/MR (`posted to the PR ✓`, `posting to the PR…` with the failed
  attempt when one did, `not posted to the PR: <reason>`, or `board only`
  with its reason). Captures of an older head are never shown as current.
  The board fetches the bytes with the pairing token, once per pairing; a
  refused fetch names its reason. Preview nodes survive re-renders (a
  playing clip keeps playing) and a card that blinks out for a snapshot
  keeps its previews for 10 minutes. Captures GC's camera filmed say
  `filmed by Gru Command`. Below them the row says whether the head
  **owes media** ([PR-MEDIA.md](./PR-MEDIA.md#when-media-is-owed)):
  `📸 media owed: …` (in the alert color) when the diff touches
  `[capture] paths` with no capture and no skip reason, `📸 no media: <reason>`
  for a shot-list skip reason, and one line on GC's camera (filming, waiting
  for the head to settle, a refused shot list, or the failure it could not
  get past).

  **Plans** (#693 phase 2, [PLAN-ROOM.md](./PLAN-ROOM.md#on-the-board)).
  While Margo's cards wait on a plan, FOR YOU carries ONE row for that
  plan, never one per card (`owner-plan:{planId}`): a coral strip,
  `Margo has 4 questions on Pantry Pal` and how long the oldest has
  waited, then "Planning carries on with Margo's picks. The build plan
  waits for your answers." and **Open the deck**, a link to
  `/plan/<planId>?deck=1`, where the Plan room opens that plan's deck. The
  row counts once in `N pending`, the headline and the section strip, and
  asks the pill for a question (`data-attention="question"`); it sorts
  among the owed rows by when the plan's oldest waiting card was asked.
  Like a ready PR it is a projection, not a notification: it raises no
  bell, badge, toast or chime, and goes when the last card is answered.
  The bell's FOR YOU list shows the same row. Then the **PLANS** band,
  right after FOR YOU: the plans in motion and those settled today, in
  BUILD's order (one rule, `web/src/lib/plan-band.ts`, see
  [PLAN-ROOM.md](./PLAN-ROOM.md#on-the-board)): those that wait on the
  owner first (newest card wait first, then the newest change; every one
  is shown), then those in flight (newest change first), then those
  settled today (newest done first) in the calm done look, their name
  quiet with "settled today" and a green dot beside it; up to five beside
  every plan that waits on the owner. Each is a row that opens the
  plan in the Plan room, with its three stages as chips — Shape, Decide,
  Build plan — drawn from the same table as the Plan room's "Where this
  stands" strip, so the two read alike (see
  [PLAN-ROOM.md](./PLAN-ROOM.md#on-the-board) for the words): passed
  ticked green, in motion yellow (Shape while Margo drafts, also beside
  waiting cards; Build plan once agreed), Decide coral with the number
  waiting, the rest dashed; each chip's words follow for a screen reader,
  and no chip has hover text. Once heists are handed over, Build plan
  counts them ("Build plan · 2 of 8 merged", ticked green once all are; a
  screen reader hears "Build plan, 2 of 8 merged", once), and a plan with
  a heist Perkins passed that waits for the owner's merge says so in green
  under its steps ("1 ready for you to merge"), and beside it, in coral,
  the heists that stopped or are held ("1 stopped, 2 held"). The band's
  head counts what it lists in its rows' words ("2 in motion · 1 settled
  today"). A build GC can't read says
  "Build plan · GC can't tell how it stands" and nothing more, and is never
  done. Then **All plans** (`/plan?all=1`), `+N more` past five, and `+K cold`:
  the plans done before today, which the band counts in BUILD's quiet way
  ("+K older settled") and never draws; a screen reader hears "+2 cold,
  done before today, in All plans". A done plan is one whose newest
  Blueprint is agreed, whose build is all merged (`BuildSummary.doneAt`
  says when the last heist merged) and that waits on nothing of the
  owner's; it is settled on that local day and cold after it, by itself,
  never archived (with no `doneAt`, an older server, it stays settled).
  One that changes is in motion again by the same rule. In IN FLIGHT, a heist
  of a plan names it in its row ("📐 Pantry Pal"), a link to the plan. The stage is Decide while a card waits (parked ones too),
  Build plan once the Blueprint is agreed, and Shape otherwise; a phase-1
  plan has no shape, so it is Shape or Decide. While the band shows, the
  sticky section nav carries a **Plans** shortcut (with the number the
  band lists, in motion and settled today, its name saying what: "Plans
  3: 2 in motion · 1 settled today"; `—` when they could not be read)
  between FOR YOU and IN FLIGHT. With nothing in motion and nothing
  settled today (no open plan: every plan archived, or none yet, the
  server sends `plans: []`; or every open plan cold) the band is not drawn
  and PLANS folds into the Empty row like an empty section, its first pill
  (`#board-plans-folded`, count `0`, the band's accent, its reason "no
  open plans · All plans", or "nothing in motion · 2 cold · All plans");
  the pill is a link to **All plans**, and the **Plans** shortcut, `0`,
  lands on it. Archiving the last open plan, or the last plan in motion
  going cold, folds PLANS on the next snapshot; a plan in motion again
  brings the band back. PLANS is nowhere when the
  server sends no `plans` block (one from before the band). The server
  sends `plans: null` when it could not read them, logged once when the
  read starts failing and once when it reads again; the band then says
  "The plans could not be read, so questions from Margo may be waiting"
  with the link, never a calm "no plans". A present `plans` list is
  validated strictly (`isPlanBoardView` in
  `web/src/lib/board-protocol.ts`): field types, each plan once, a
  waiting count only with the time its oldest card was asked, a shape
  only with a drawn revision, no card waiting on an agreed Blueprint, and
  a build's `doneAt` (a time) only with every heist merged;
  a malformed list refuses the snapshot, as any malformed block does. A
  plan's name is the one exception: it takes any text the ledger reads
  back from `plans.name`, so a row stored before names needed a visible
  character never refuses the board; the band and the FOR YOU row draw
  such a name as "A plan with no name" ("a plan with no name" inside a
  sentence). Focus on a plan name that leaves the band moves to **All
  plans**; when the band folds with the focus in it, the focus moves to
  the PLANS pill, and from the pill back to **All plans** when the band
  returns (both carry the `plans:all` focus key); when PLANS goes with the
  focus in it (no `plans` block), the focus moves to the **In flight**
  shortcut, never to the page. The board engine reads the plans
  still in planning on every snapshot, in one statement that leaves
  archived plans out in SQL (an archived row costs nothing and cannot
  fail the read), and every plan write appends a `plan.*` event, so a new
  card, an answer or a park pushes a fresh snapshot.

  Then the **attention
  bands** — NEEDS GRU → IN FLIGHT → SETTLED →
  COLD, recency inside each band — rendered as full-width **dense rows**
  (line 1: dot + title + status chip; line 2: repo + branch + heist/minion
  ages + PR link), with sticky band headers carrying counts and hairline
  dividers. Failing rows (blocked/error, aborted round, errored lenses
  without a verdict) are tinted with a left alert accent. Each band with
  rows is a card (cockpit rework); every EMPTY section folds into one
  Empty row of pills after the cards, each pill keeping its section's id
  (so the shortcut strip still lands on it) and saying why it is empty
  (an empty FOR GRU reads “nothing needs Gru · the crew is on it”, with a
  `last-known ·` prefix while the board socket is lost). PLANS with
  nothing in motion is the row's first pill, the one that is also a link (All
  plans); every pill is 24px tall or more. An unavailable
  FOR GRU keeps its full card, so its warning stays visible.
  FOR YOU belongs only to the owner band, which reads as the attention
  card: what needs you, then a muted line about Gru's own queue (`Gru is
  handling 2 live alerts`, or `nothing needs Gru either`; `last-known ·`
  from the moment the board socket is lost until it reopens, or while the
  board is unavailable). A section the server does not send folds as
  a dashed `—` pill (unknown, never a zero). SETTLED is a rolling
  window (latest 10 + `+K older settled`, session-expanded; concluded
  jobs render their last round quiescent — no stale blocker pills). Click
  a row to disclose lane + rounds (v3 collapse, persisted per job).
  Round rows carry per-lens chips (`○ pending` gray · `◉ live` yellow ·
  `✓ done` green · `✕ error` red · `— not used` neutral gray, no pass mark)
  behind a click.
- **Crew rail (#171 truthful agent status):** CREW (n) / TRANSCRIPTS
  tabs above dense rows — a status dot + name + short hash (minion rows
  lead with the heist's short name: the authored `display_name` when
  present, otherwise a display-only shortening of the title, plus a
  normally four-character id suffix extended only on same-heist
  collisions; full title and id stay in the row's tooltip and accessible
  name), a `role · state` subline (with turn age, supervision marks and
  runtime marks), and a right-aligned state chip; error rows carry the alert
  accent; disposed rows collapse behind a dashed `+N disposed` footer. A
  #161 sub-minion sits indented right under the minion that created it
  (when that minion is in the same band), with its `🧬 sub-minion`
  marker and a link to the parent.
  Liveness is runtime ownership, not the raw stored state: each row
  carries a `runtime` classification — `current` (the live runtime owns
  it: registry handle, supervision adoption or a hydrated durable stop —
  a stopped/restarting lane stays current, and an owner-held stop keeps
  its live-crew row even after the released handle left the record
  `disposed`), `historical` (ownership probes are wired and no live
  runtime owns the record — a previous run or import left it; collapsed
  behind a `+N history` disclosure with transcripts intact, never
  counted or sorted as crew) or `unverified` (no ownership evidence —
  visible and explicitly marked, never guessed dead; on a classifying
  server an ambiguous row stays visible but is NOT claimed in the CREW
  count). A pre-upgrade server (no classification on any row) keeps the
  legacy attribution and counting. The chip reads the DERIVED `status`:
  a raw `idle` with an open supervision turn/control/tool call presents
  the work it is doing (`streaming`), and the quiet clock reads the newer
  of the ledger stamp and the supervision event stream. A duplicated
  CURRENT singleton-role owner (`gru`/`silas`/`bob`) is marked `⚠
  duplicate` — an anomaly surfaced, never silently discarded; a review
  pool (`perkins`) runs lead + specialists concurrently and never
  triggers the mark. The CREW card counts follow the same
  classification and derived status, so the card and the rail cannot
  disagree. Clicking an agent with a session file opens its transcript.
  Supervision activity (open turn/control/tool calls) changes without a
  ledger event, so the board also refreshes every heartbeat interval —
  a connected rail can never stay stale. The silas chip is
  LIVE when `[silas] enabled` (default): the hosted ops session
  (`silas-ops` slot) appears there whenever its wake turns run, and its
  follow-through lands on the ledger as `silas.*` events
  (`silas.pr-registered`, `silas.review-triggered`,
  `silas.directive-sent`, `silas.rebrief`, `silas.escalated`,
  `silas.wake`) — visible in the event stream like every other
  transition.
- **Managed repository overview (owner-approved compact rows A):** below
  the CREW list, one read-only module per explicit name in root-level
  `managed_repos` (relative to `workspace_root`). The shared workspace root
  may contain unrelated repositories; installer discovery offers candidates
  but never enrolls siblings at runtime. An absent/empty list produces an
  empty overview with setup guidance. Each compact row shows the repository identity (an https
  link only when the origin remote proves a safe GitHub or GitLab
  identity, otherwise `Not linked (<reason>)` — `unsupported code host`
  for an origin on any other host), exact repo-wide open-PR and
  open-issue counts (issues EXCLUDING PRs, via GitHub's aggregate search;
  zero is a real count and unknown is never shown as zero), and the newest
  Actions run on the repository's discovered default branch as
  `workflow · branch` plus a status badge (passed/failed/timed-out/
  startup-failure/cancelled/skipped/neutral/action-required/stale-run/
  running/queued/no-workflow/never-run/no-branch/unknown; Actions-disabled
  rows read unavailable — text and glyph, never colour alone) with a
  safe run link and the checked age. This is default-branch CI context,
  never deployment health, aggregate CI or merge readiness. The server
  tracker refreshes every 5 minutes (bounded per-refresh call budget and
  wall-clock phases, search calls paced to the sustained quota, coalesced,
  server-side `gh` auth only; the browser never polls GitHub)
  and the row's `checkedAt` is the last SUCCESSFUL fetch: cached data kept
  after a failure or older than three cadences renders as `STALE · last …`
  with the age and the failure, so an old green never reads as current.
  The snapshot field is additive (`repoOverview`; absent/null hides the
  module). Rows live in their own bounded scroll list under the crew's
  independent scroll; the module follows the CREW tab and disappears with
  it on TRANSCRIPTS. Reads and disclosures are display-only — nothing
  here acks, executes or changes GitHub state.
  **GitLab repositories (#480):** an origin on a GitLab host —
  `gitlab.com`, or a self-hosted host whose first label is `gitlab` (the
  same `isGitLabRemote` rule Perkins delivery uses; no config key) — over
  SSH or HTTPS, nested groups included, is a linked GitLab row. The
  tracker reads it through the user's `glab` login, as GitHub rows use
  `gh` (`glab api --hostname <host> --include`, 15 s and bounded output
  per call; GC never reads or handles a GitLab token). The overview needs
  a login with the `read_api` or `api` scope; Perkins GitLab delivery
  still uses `GITLAB_TOKEN` with `api`, unchanged. See
  [CONFIG.md](./CONFIG.md#managed-repositories) to log in and check it.
  The tracker reads the project's default branch, exact open
  merge-request and open-issue counts (the list endpoints' `X-Total`;
  GitLab omits it above 10,000 results, and the observation then fails
  as "count not exact" instead of guessing), and the newest
  default-branch pipeline by (created, id) among the 20 newest, skipping
  merge-request and child (`parent_pipeline`) pipelines. The row reads
  `OPEN MRs` / `excl. MRs` (an unlinked row, whatever its host, reads the
  neutral `OPEN PRs/MRs` / `excl. PRs/MRs`), links `on GitLab`, labels an
  unnamed pipeline `pipeline #N`, reads `NO RUNS` with no default-branch
  pipeline on that page (GitLab never claims no-workflow), `UNAVAILABLE`
  when the project turns CI/CD off, and no-branch for an empty
  repository; the module's sub-heading reads `CI = default-branch only ·
  not deployment health` for both hosts. With glab not installed, or not
  logged in to the host, the row is unavailable and names the fix (`glab
  auth login --hostname <host>`); a rejected login (HTTP 401) names the
  same fix and notes that a `GITLAB_TOKEN` in the service environment
  overrides the glab login. A missing glab, a missing or rejected glab
  login, a 403 `insufficient_scope` (no `read_api` or `api`) or a 429
  aborts that GitLab host for the pass — its later rows read `refresh
  aborted before this repository was checked` — while GitHub rows and
  other GitLab hosts are still observed; a GitHub rate limit or `gh` auth
  failure likewise never stops GitLab rows. Other 403s, 404, 5xx, network
  failures, timeouts, oversized output and transient spawn failures are
  per-repository, and cached data renders `STALE · last …` like any other
  row. GitLab pipelines never feed the default-branch CI alert below: a
  red GitLab pipeline shows on its row without waking Gru.
  **A root validation that misses its deadline says where it was.** Each
  pass gives root validation 60 s in all. When a repository's validation
  is still unanswered at that deadline, the warn line `repo overview: root
  validation exceeded its deadline` names the cause instead of only the
  repository: `resolver` (`still pending`; `returned after the deadline`
  — it answered late, and a large `timerLateMs` beside it means the main
  thread was blocked rather than the step slow; or `not started`),
  `pendingStep` with `pendingStepDetail` and `pendingStepMs`
  (the resolver step that was awaited and for how long: `workspace
  realpath`, `candidate lstat`, `candidate realpath`, `git marker lstat`,
  `git marker access`, `git pointer read`, `git directory access`, `git
  HEAD access`, `git rev-parse spawn`, `git rev-parse running` with the
  child's pid, `git rev-parse exited, output still open` with its exit
  code or signal, `reported root realpath`), `steps` (every step so far
  with its duration, the pending one marked `+`), `waitedMs`, and
  `timerLateMs` (how late the deadline timer itself fired; seconds here
  mean the main thread was blocked). The fields are read after a health
  look bounded at one second: `threadPoolMs` (how long a no-op job waited for a libuv
  pool thread; `null` = none came free, the pool is full of work that is
  not finishing), `workspaceStatMs` (a `stat` of `workspace_root`; slow or
  `null` beside a small `threadPoolMs` points at that filesystem),
  `probeLimitMs`, and `activeResources` (`process.getActiveResourcesInfo()`
  counted by type). The row and its reason are unchanged.
  **A health look that gets no answer captures the threads.** When
  `threadPoolMs` or `workspaceStatMs` is `null`, the service takes its own
  thread stacks once per jam and logs `repo overview: the health look got
  no answer — thread stacks captured` with `file` (the full capture,
  `<data_dir>/logs/thread-capture-<time>.txt`; the newest five are kept),
  `tool`, and `workers`: one entry per libuv pool thread saying where it
  was. On macOS (`sample`, three seconds) an entry lists the thread's
  innermost frames by share of the samples, so `__open 100%` is a thread
  that never left `open`. On Linux (`/proc/<pid>/task`) it is the thread's
  state, the kernel function it waits in and its system call number, and
  the file also lists the open file descriptors. A capture that fails logs
  at error level and is tried again at the next deadline, three times per
  jam; a jam ends when a health look answers or a validation returns in
  time. The capture runs one child process and synchronous file calls
  only, so it works while the pool is jammed.
  A pool that stays unanswering restarts the service
  ([OPERATIONS.md](./OPERATIONS.md), "Frozen thread pool"); that check is
  its own once-a-minute job and does not depend on this look.
  **Default-branch CI alert (#446):** the one runs call reads the 20
  newest default-branch runs; the chip shows the newest of them that tested
  the branch itself — `pull_request*` and fork runs that merely share its
  name are skipped, and with no default-branch run among the 20 the chip
  reads never-run — and the full page feeds an alert that is always on for
  every `managed_repos` entry (no config key, no extra GitHub call). Per
  `workflow_id`, the verdict is the newest decisive run by (created, id) —
  passed, failed, timed-out or startup-failure; queued (incl. waiting/
  pending/requested), running, cancelled, skipped, neutral,
  action-required, stale-run and unknown runs never mask it, alert or
  resolve, and `pull_request*` or fork runs never count. Fork state is
  read from the run's own payload: an unknown one (a deleted fork) counts,
  as does a `workflow_run` started by a same-repo PR run, which the
  payload cannot tell apart. A workflow turning red posts one
  `action-required` incident per repo + workflow + head sha
  (`github.default-branch-ci-failed:<owner>/<repo>:<workflow id>:<sha>`,
  severity error) that wakes Gru whatever the check is named — never the
  owner bell, never a Silas digest row — and resolves that workflow's row
  for the previous red head. A newer passing run of that workflow, or the
  failing run re-run green, resolves its open incidents (without a red
  cursor: once per process per workflow until the next raise, and past a
  passed cursor only for a newer pass). Changes are recorded as
  `repo.default-branch-ci` events and deduped against the latest one, so a
  restart never re-raises. A watcher error is logged at error level and
  never degrades the row or the pass.
- **Notification center (E7; routing split 2026-09-23; owner-attention
  registry 2026-10-11; section truth 2026-09-29):** the bell panel
  renders the durable notification log in three bands — FOR YOU (pending
  typed decisions, owner notices, proposals and ready PRs, even older
  than the bounded latest feed), NEEDS GRU (all pending machine rows,
  including those older than the recent feed; it wakes Gru once and
  refuses human Ack. Rows bound to a terminal merged/done/binned lane are
  CLOSED RECEIPTS: they render under FEED, never as live queue entries,
  and the attention card's live NEEDS GRU count does not count them), and FEED (FYI rows
  plus closed receipts). Route assignment is enforced server-side: only
  registered owner-reserved kinds can reach FOR YOU; a `needs-owner`
  request from any unregistered or machine kind is routed to Gru
  (action-required) and logged, and an unknown stop is triaged by Gru
  rather than dropped. Vector's raid and fix proposals
  (`vector.raid-proposal`, `vector.fix-proposal`, [VECTOR.md](./VECTOR.md))
  are registered owner kinds with typed Accept/Decline decisions. Raid
  launches and outcomes are FYI board activity. The onboarding card
  (`onboarding.proposal`, [ONBOARDING.md](./ONBOARDING.md)) is a registered
  owner kind with the same typed Accept/Decline; a dispatched onboarding
  heist is FYI activity, and a failed dispatch is Gru's
  (`onboarding.dispatch-failed`), as is a stuck onboarding proof
  (`onboarding.proof-attention`, one row per stuck episode, naming its
  reason) and a crashed proof's verify slot kept for a process group GC
  cannot confirm (`onboarding.proof-slot-held`). A planning minion's sliced
  intake plan (`intake.slicing-result`, [INTAKE.md](./INTAKE.md)) is a
  registered owner kind without a typed decision: it lists source conflicts
  first and is reviewed in intake, then acknowledged. Routine recovery (crash-loop breakers,
  provider-wall stops, re-brief/directive reconciliation) stays machine
  attention. Every card is the same readable shared component in both
  surfaces: mixed-case prose, a short metadata label, typed decision
  blocks and a Details disclosure holding the full diagnostics. Owner-facing
  text follows the plain-language standard ([FOR-YOU.md](./FOR-YOU.md),
  issue #570): a question card states a recommendation (or the explicit
  no-preference form) and what happens if the owner does nothing, a notice
  carries why/do-nothing/what-to-do guidance for its kind, and no id, path,
  hash, log line or settings name appears on the face — `detail` is the one
  evidence slot, behind Details. The write boundary refuses a card that
  breaks it. The bell
  is the alert/history surface: it shares the SAME authoritative owner
  projection as the board's permanent FOR YOU band, so the two surfaces
  never disagree about what the owner owes (the badge and toasts still
  count needs-owner notifications only, and neither counts a decision the
  owner has already answered); opening it never completes an
  obligation. There is no timed escalation: machine alerts never promote
  to owner attention by age alone (docs/FLOW.md forbids promotion by age);
  a machine row leaves the queue when its producer resolves
  it, and only a concrete typed escalation (never a timer) places an owner
  decision in FOR YOU. The badge and live
  toasts serve needs-owner only; every displayed row earns a shown receipt
  per surface (a display receipt is not an acknowledgement). Owner
  decisions are recorded through the decision endpoint; owner notices
  carry no in-app control that acts on them (the "Ask Gru about this" box
  only asks Gru in chat) and clear when their producer resolves them on
  evidence. Informational owner stops earn the same unread badge as
  errors. The
  wake tracker chip counts durable Gru wakes (`gru.wake` events). Live
  needs-owner arrivals toast (plus a browser notification when permission
  was granted).
- **Owner chime (owner ruling 2026-09-23):** the ONE sound — a soft
  two-note Web Audio chime on NEW unresolved `needs-owner` arrivals
  only (`action-required`/NEEDS GRU/FYI stay silent by design — machine
  queue, machine noise). Audio arms on the first user gesture; an
  unarmed arrival pulses the bell badge instead (visual fallback). The
  header speaker toggles a persisted mute, separate from the bell's
  panel navigation (badges still count), and chimes are throttled to
  one per 30 s (a burst is one sound + the merged badge).
- **Transcripts:** drawer with newest-first pages (`load older` by entry
  cursor), debounced server-side search with snippet matches that
  scroll+flash the entry, a wrap toggle (default `pre-wrap` — long lines
  unwrap, never clip), thinking collapsed under `<details>`, and torn/
  skipped line counts disclosed. Parsed with the pi SDK's own session
  parser; claude-code raw-frame forensics render as user/assistant/turn
  entries (delta `stream_event` frames dedupe away).

### Dev feed (mock)

`npm run dev:web` proxies `/api` + `/board/ws` to the dev-only mock
(`web/mock/server.ts`), which serves a GENERIC sample snapshot
(`demo-api`, `sample-site`, one live 9-lens round in mixed states) —
`POST /__pulse` on the mock port pushes a fresh copy. Its `plans` are the
mock planner's (`web/mock/plans.ts`) as they stand when a snapshot is
sent: the mock pushes on `/__pulse`, not on each plan write. No real
project names anywhere, ever.

## Tests

- Backend (`test/`): ledger migrations + API of record + state machines;
  board engine (adapter-event mapping, lens lifecycle, restart rebuild,
  notifications); board server (HTTP auth/validation, WS push, locked
  door, upgrade terminator); transcripts (list/page/search/torn-tail/
  traversal/claude-frames); frame parity vs the web validators.
- Web (`web/src/lib/*.test.ts`): board validators + client contract
  against an in-test WS/HTTP server (auth, snapshot push, fatal, noise
  tolerance, stop).
- E2E (`web/e2e/`): mock board render + transcript drawer; the PLANS band
  and FOR YOU's plan row against the mock planner (`plans-band.spec.ts`),
  and PLANS folding into the Empty row once the last open plan is archived
  from its page, and a built plan settling today, going cold the day after
  (folding PLANS), under Open now in the plan menu and back when something
  new waits on the owner (`plans-band-build.spec.ts`);
  real-service
  board (API-seeded jobs, live push, crew rail, real transcript open +
  search, 401 doors, phone board-first).

## Shared FOR GRU mailbox (GH-305)

The server's `mailbox` snapshot is the only FOR GRU membership authority.
Job threads aggregate exact-basis reasons (blocked/error, current review failure,
PR conflict, machine alerts and live obligations); unbound incidents have their
own rows. A concluded parent never hides a blocked child. The header separately
counts **threads**, **incidents**, and source **notifications**. Waiting and
delegated items remain inspectable with their owner, dependency, recheck,
control/follow-up references, restrictions and delivery receipt. Source job
statuses and child reports are never rewritten by mailbox reconciliation.

A surfaced PR conflict stays until the pull is observed again. Right after a
push GitHub has not yet computed mergeability for the new head, so the thread
reads **PR conflict unconfirmed** until the next observation either confirms
the conflict (**PR conflicting**) or settles the thread. An unobserved pull
never clears a conflict and never makes the mailbox unavailable; a settled
thread is not reopened by a later push.

An absent mailbox means **unavailable**, not guessed eligibility or a clean
queue. FOR YOU, notification acknowledgements, and other bands keep their
existing authority. The mailbox is read-only on the board; disclosure does not
acknowledge or resolve anything.

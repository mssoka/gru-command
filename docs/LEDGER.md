# Ledger — the durable operational record (E6)

The SQLite ledger is the **API of record** for jobs, review rounds,
agents, and events. The board, later supervision (E7), and the dispatch
flow (E8) all read and write through it; the ledger never silently
coerces state and every mutation is atomic with its event row.

- **Location:** `<data_dir>/ledger/ledger.db` (instance data dir, SPEC
  ruling 7 — never inside the workspace root). WAL journaling; foreign
  keys enforced.
- **Engine:** the built-in `node:sqlite` module — no native compile step
  for clean clones. Requires Node ≥ 22.13 unflagged (`engines` pins
  ≥ 22.19). Node prints a one-time `ExperimentalWarning` when the module
  loads; that is expected and harmless.

## Schema & migrations

Migrations are **numbered, forward-only, contiguous from 1**, applied in
id order inside a transaction, and recorded in `schema_migrations`
(`id`, `name`, `applied_at`).

- Fresh data dir → all migrations apply in order, exactly once.
- Up-to-date DB → the runner is a no-op.
- **Fail-loud guards** (boot refuses rather than guessing):
  - an applied version unknown to the running binary (older binary vs
    newer DB — never run backwards),
  - a numbering gap in the migration list,
  - a migration whose SQL fails (transaction rolls back; whatever
    committed earlier stays durable; the handle closes),
  - a pending migration whose copy cannot be made first
    (`LedgerMigrationCopyError`, below; nothing is migrated).

Add a migration by appending to `MIGRATIONS` in
`src/ledger/db.ts` with the next id; never renumber or edit an applied
one.

### Copy before a migration

A build refuses a ledger migrated past what it knows, so after an update
that migrates, the previous build does not start on that ledger. The boot
therefore copies the ledger before it applies the first pending migration
(`src/ledger/migration-copy.ts`), when the ledger already has applied
migrations and this build has at least one more. A new ledger (nothing
applied yet), a ledger with nothing pending, and a ledger newer than the build
(refused by the guard above, first) are not copied.

- **How.** SQLite's `VACUUM INTO` on the open connection, never a file copy: it
  runs as a read transaction, so the copy is consistent, includes rows still
  only in the WAL, and does not block a writer. Unlike a plain `VACUUM` it keeps
  every rowid, which the ledger orders several tables by. It writes the used
  pages only, so the copy is no larger than the ledger. The copy's file is
  created exclusively and owner-only (`0600`); before anything migrates it is
  synced to disk and read back: it must open, hold exactly the applied
  migrations and pass `PRAGMA quick_check`.
- **Where.** Beside the ledger:
  `<data_dir>/ledger/ledger.db.before-migration-<from>-to-<to>-<UTC time>`, for
  example `ledger.db.before-migration-41-to-42-20261129T165012123Z`, in the style
  of the config backup (`config.toml.before-defaults-<version>-<time>`).
  `<from>` is the schema version the copy holds: a build whose newest migration
  is `<from>` opens it.
- **An update across several starts.** A migration that fails is rolled back
  and the service exits; launchd and systemd start it again within seconds, and
  each start copies again before it retries. Once a start's copy has been read
  back, every older copy holding the same schema version is removed (the new
  one is a later snapshot of the same schema), so a migration that fails at
  every start keeps one copy per schema version, not one per start. GC does not
  try to reuse an earlier copy: in WAL mode SQLite does not reliably advance the
  file's change counter, so showing the ledger unchanged would mean reading it
  whole, which costs as much as the copy.
- **The update's records.** The ledger records each update in two events,
  written inside the migrations' own transactions, so they commit with them:
  `ledger.migration-started` with the first migration the update commits,
  naming the copy taken before it, and `ledger.migration-completed` with its
  last migration, naming that copy (`copy`) and the previous update's
  (`previous_copy`). A start that finds a started record with no completed
  record after it continues that update.
- **When the copy cannot be made** (less free space than the pages it writes,
  no permission in the folder, any SQLite error): a partial copy is removed,
  this start migrates nothing, and the open throws `LedgerMigrationCopyError`.
  Its message names what failed, how much space the copy needs and how much is
  free, GC's own copies in the folder with their sizes and what each is for
  (the one the previous build opens must stay; copies from failed starts can be
  deleted), the ledger's schema version now (an earlier start of the same
  update may have migrated part of it), which copy, or the ledger itself, the
  build that ran before opens, and the two ways on: free the space (or fix the
  permission) and start again, or set `copy_before_migration = false` under
  `[ledger]`.
- **Told.** The service log line `ledger copied before migration` (path,
  versions, bytes, duration) and the two records above. Any failure to open the
  ledger at boot is logged in the service log (`gru logs`) before the service
  exits 1: `ledger copy before migration failed — this start migrated nothing,
  refusing to start` for a copy, `ledger did not open — refusing to start` for
  anything else, with the copy this start took (`copy`) and the copy the
  previous build opens (`previous_build_opens`). `report-backfill --apply`
  prints the same messages and the copy's path.
- **Kept.** When an update completes (a start applies its last pending
  migration), GC keeps the copy taken before that update's first start, which
  is what the build that ran before the update opens, and the same copy of the
  update before it. Every other copy it made is removed then: the copies of the
  failed starts in between, and older ones. So the two builds before the
  current one can always come back. Retention looks only at regular files named
  exactly in this pattern for this ledger file: anything else in the folder,
  your own copies included, is never touched. A copy that cannot be removed is
  logged (`warn`) and the boot goes on.
- **Off.** `[ledger] copy_before_migration = false` migrates without a copy
  and logs `ledger migrating without a copy` (`warn`); the records are still
  written. Going back then needs a copy of the ledger folder you made yourself,
  with the service stopped.
- **Disk.** The copies live in the ledger folder, which the disk view already
  counts whole under "the ledger database"; reclaim never deletes them, and
  `gru reset` deletes them with the ledger.
- **Cost.** The copy runs at boot, before the service listens, and only a
  boot that migrates waits for it. On a fixture of 1,300 jobs with their
  briefings and events (a 30.1 MiB ledger, `node tools/measure-migration-copy.mjs`,
  warm cache on an arm64 Mac) it took about 90 ms (median of five: about 57 ms
  for `VACUUM INTO`, 9 ms to sync, 10 ms to read it back) and wrote 30.0 MiB;
  opening and migrating that ledger took 193 ms instead of 110 ms. The time
  and the size grow with the ledger, and a cold cache or a slow disk is
  slower. Two copies are kept once an update completes.

### Going back to the previous build

1. **Stop the service:** `gru stop`.
2. **Pick the copy.** Take the copy whose `<from>` is the schema version the
   build you go back to ran on. After a single update it is the copy the
   update's first `ledger copied before migration` line in `gru logs` names,
   and the copy a refused start names as what the previous build opens. If
   several copies hold that version, take the one with the latest `<time>`
   (UTC). Copies with a higher `<from>` come from failed starts of the update
   and no build you ran opens them.
3. **Put it in place.** In `<data_dir>/ledger/`, move the migrated ledger aside
   into a new folder, `ledger.db` together with any `ledger.db-wal` and
   `ledger.db-shm` beside it (a WAL left beside the copy would be replayed into
   it), then copy the copy into place as `ledger.db`. The folder's name carries
   the time, so a second rollback never overwrites the first one's:

   ```bash
   cd ~/.gru-command/ledger
   aside="migrated-$(date -u +%Y%m%dT%H%M%SZ)"
   mkdir "$aside"
   mv ledger.db "$aside"/
   for f in ledger.db-wal ledger.db-shm; do [ -e "$f" ] && mv "$f" "$aside"/; done
   cp ledger.db.before-migration-41-to-42-20261129T165012123Z ledger.db
   ```

4. **Put the deploy clone back on that build, on `main`.** In the deploy clone
   (the checkout `gru update` pulls), check that `git status --short` prints
   nothing, then find the commit you ran before: `git reflog -n 5 main` lists
   the update's pull at the top (`pull --ff-only: Fast-forward`), and the line
   below it is the build you ran before. Move `main` back to it and build it:

   ```bash
   git switch main
   git reset --hard <that commit>
   npm ci && npm run build && npm run build:web
   ```

   Stay on `main`: a `git checkout <commit>` leaves a detached HEAD, and then
   `gru update`, `gru roll` and the board's Update Now all fail
   (`pull --ff-only` needs a branch and the roll's preflight reads
   `@{upstream}`). With `main` moved back they fast-forward as usual.
5. **Remove a `[ledger]` table first if you added one.** A build from before
   the copy existed refuses `config.toml` with a `[ledger]` table in it (its
   loader rejects unknown tables). An update never writes one; delete it only
   if you did.
6. **Start it:** `gru start`.

Everything recorded after the copy was taken is lost: it lives only in the
migrated ledger you moved aside. The next `gru update` pulls `main` again,
migrates again and takes a new copy, so wait for a fix on `main` before
updating if the migration was the problem.

### v1 tables (migration 1)

| Table | Purpose | Key columns |
|---|---|---|
| `jobs` | one dispatched work item per repo | `id` (slug), `repo`, `title`, `status`, `base_branch`, `pr_url`, `note` |
| `rounds` | a review round on a job | `id` (`<job>-r<seq>`), `job_id` → jobs, `seq` (unique per job), `status`, `verdict`, `target_ref` |
| `lens_states` | one chip per (round, lens) | `(round_id, lens)` PK, `state`, `agent_id`, `note` |
| `agents` | every hosted agent session | `id` (session id), `role`, `label`, `job_id`, `round_id`, `state`, `last_activity`, `session_file` |
| `events` | append-only history feeding the board | `seq` AUTOINCREMENT, `ts`, `kind`, denormalized `agent_id`/`job_id`/`round_id`/`lens`, JSON `payload` |

Row tables hold **current state**; the `events` table is the
**append-only history**. The board rebuilds entirely from the rows after
any restart (the engine's in-memory cache is never the source of truth).

## State machines

Illegal transitions **throw** (`src/ledger/states.ts`); nothing is
coerced and no event is written for a rejected change.

```text
job:    dispatched → working → delivered → in-review → merged | done
        (any non-terminal ⇄ blocked / parked as recoverable side-states;
         merged/done/binned are terminal; a PR registered before the turn
         settles keeps working → in-review legal)
        discard: ANY non-terminal → binned (terminal, no outbound edges;
         merged/done can NOT be binned)
        administrative closeout: parked → done ONLY through
         `adminCloseParkedJob` (audited, evidence-bound — never the
         generic status write)

round:  pending → live → verdict-posted | aborted   (terminal: the last two)

lens:   pending → live → done | error               (terminal: the last two)
```

- `delivered` is the settle point: the minion's briefing turn completed
  and no PR is on record yet. The settle handler moves `ok → delivered`
  and `error → blocked`; a registered PR moves `working|delivered →
  in-review`. A Silas follow-through (directive or re-brief) re-opens a
  delivered lane (`delivered → working`) — the fresh attempt supersedes
  the prior delivery.
- `merged` has **no internal writer**: merge detection belongs to the
  external sweep (Silas) — the remaining external caller of the job
  machine. Nothing in the ledger infers a merge.
- **`binned` is the terminal DISCARDED state** (owner/chief cancelled a
  lane): every non-terminal status may be binned through the ordinary
  authenticated `POST /api/jobs/<id>/status` write WHEN no target-owned
  producer remains. The same status transaction refuses open worker turns,
  non-terminal children, pending/live rounds, unsettled verification
  runs, active initial dispatch or provider-recovery admissions that have
  not registered their worker yet, every live directive request and every
  pending re-brief marker, each by name; each first settles, is retired
  through its evidence-fenced path, or (custody unknown) is abandoned by the
  owner, and cannot be hidden by binning. The same write refuses `done`
  over either; `merged` is an observed fact and is recorded, and the
  directive reconcilers keep processing a live request on a terminal job. An idle `working` job can still be binned when those
  controls are terminal. Claimed provider waits are not perpetual runtime
  blockers after the attempt settles; last-side-effect guards also refuse
  late prompts if a job became terminal during an asynchronous boundary. Gru's shipped role
  teaches this intentional action through its permitted shell and the
  configured service token; no background process automatically bins
  work. `binned` never leaves — it shares the terminal contract with `merged`/`done`
  (`isJobTerminal`, `TERMINAL_JOB_STATUSES`). The transition appends the
  ordinary `job.status` `{from, to}` event (the prior status and every
  earlier event stay on the record) and settles the lane's applicable
  obligations as `job-terminal` abandonment in the SAME transaction.
  Binning is a disposition, NOT evidence: it never means the work
  succeeded, a PR merged, a gate passed, an obligation was satisfied, a
  worktree was destroyed or a live process stopped. `merged`/`done`
  lanes cannot be binned (their history is closed), and a binned lane
  can never resume, be re-briefed, amended, directed or re-reviewed.
- **Administrative closeout** (`adminCloseParkedJob`, owner ruling
  j-1115) is the ONE exception path that closes a parked PR-backed lane
  without faking a hop: the generic machine still refuses parked → done,
  and only this guarded operation admits the direct `parked → done` edge.
  (A lane resumed through its normal lifecycle still reaches `done` by
  the ordinary route — this edge exists for a lane that never resumes.) It requires an
  explicit expected status + PR url + head, the job's LATEST recorded
  `github.branch-state` observation to say the PR is CLOSED and not
  merged at exactly that url/head, and no target-owned live work (live
  directive requests, pending re-brief markers, spawning/streaming worker
  turns, non-terminal child workers, pending/live rounds, unsettled
  verification runs). ONE transaction
  appends the `job.admin-closeout` audit (request evidence + the cited
  observation seq), records the direct status hop, and closes the
  applicable obligations `job-terminal` (abandonment, never a success
  claim). A repeated identical request returns the recorded closeout
  idempotently; a changed request is refused — the recorded one is never
  overwritten. Idle/historical bookkeeping rows are not read; a live
  directive request or pending re-brief marker refuses by name; no control
  row is rewritten.
- `setRoundVerdict` also transitions the round to `verdict-posted` — a
  posted verdict IS that state (and a verdict on a still-`pending` round
  fails loud, machine and all, leaving no trace).
- `bindLens` backfills the agent's round/job wiring — runtime-registered
  agents (no round context at spawn) connect to their round with this
  ONE call.
- Lens chips derive `live` from their bound agent's turn events
  (idempotent); `done`/`error` are explicit outcomes (the wave runner or
  error derivation sets them).

**Default lens set** (`DEFAULT_LENSES`, 9): blind, edge, acceptance,
security, architecture, codebase, tests, performance, operations — the
fallback for a future round created without an explicit list. Production
rounds pass the pinned policy's applicable catalog (9, or 8 for explicit
no-spec) at creation; every new round carries those chips, and historical
rounds keep exactly the chips they recorded.

## Event kinds

Every mutation appends one event row in the same transaction and
publishes it on the in-process event bus (`src/events/bus.ts`).

| Kind | Payload (essentials) |
|---|---|
| `job.created` | repo, title, display_name |
| `job.status` / `job.note` / `job.pr` / `job.target` | from→to / note / url / ref (`binned` uses the ordinary from→to event) |
| `silas.closeout-intent` / `silas.closeout-stopped` / `silas.closeout-superseded` / `silas.closeout-complete` | the canceled-request closeout (#523): `closeout_id`, `request_id`, `generation`, `by: "canceled-request-closeout"`; intent adds `payload_hash`, `job_status`, `requested_by`, `reason`; stopped adds `blockers` and `blocker_fingerprint`; superseded adds `superseded_reason` |
| `job.admin-closeout` | disposition (`closed-without-merge`), expected status/url, provider evidence (state/merged/head/closed_at), the cited `github.branch-state` observation (event seq + identity), reason, request sha256 |
| `gitlab.mr-observed` / `gitlab.mr-read-failed` | a GitLab merge-request read: the one a native round makes before its freeze (#519) and the one the GitLab signal poll makes per tracked lane per tick (#568): host, project, mr_iid, round_id (`null` for a poll read, which no round may bind); observed adds state, head_sha, head_pipeline (id, sha, status, source, web_url, or null), merge_commit_sha (`null` while unmerged) and mergeable (`clean`, `not-clean` or `unknown`, #527), plus the conflict proof (#675): request_host, request_project and request_mr_iid (the MR that was asked for, independent of the answer), url_mr_iid (the IID the answer's own https web_url names, or `null`), conflict_proof, git mergeability only (`conflict` only for `detailed_merge_status: conflict` with `has_conflicts: true`; `clean` only for `has_conflicts: false` with `detailed_merge_status: mergeable`, or with `merge_status: can_be_merged` while the detailed status is not `conflict`, `checking`, `unchecked` or `preparing`, so approval and CI rules do not hide it; otherwise `unknown`), source_branch, source_project_id and target_project_id (`null` when absent or not a positive integer); read-failed adds error_kind (`token-missing`, `auth`, `permission`, `not-found`, `rate-limit`, `timeout`, `other`) and a redacted detail of at most 300 characters. See REVIEW-INPUTS.md §2 |
| `gitlab.mr-merged` | the GitLab signal poll's merge map (#568): host, project, mr_iid, url, sha (the observed head), merge_commit_sha and `applied`; a refused or no-effect observation adds `reason` (`job is binned`, or the transition error). The lane walks `in-review → merged` (through the `in-review` hop when it is legal) exactly as `github.pr-merged` does, one row per merge; no notification is posted |
| `job.execution-stop` | `requested` before any effect, then `stopped` only when every live producer has positive cessation evidence AND at least one target was proven; otherwise `unproven` with per-agent/child/review detail and the outstanding residue (unsettled verification, in-flight admission). A job's scheduled verification is a producer too (issue #559): the pass cancels it through the scheduler, and only a cancel PROVEN gone (`process_group_gone: 1`) settles the run and drops that residue; an unproven cancel stays named with the scheduler's own reason (a live group, or a holder this process cannot signal). A proven-gone cancel is itself a proven target: a lane whose only live producer was its verification still reaches `stopped`, and the proof is the `verification.cancelled` row written after the hold's fence — so the boot re-proof credits it too instead of falling back to registry absence. An empty target set never proves a stop: the residue names `parked before stop events existed; registry absence is not evidence` (the lane has no `job.execution-stop` yet, so the phrase names the record condition, not when the feature shipped) or `no stop target exists — registry absence is not evidence of cessation`. A review stop is proven by a superseded round, or by a `job.review-supersession-confirmed` written after the start of the current hold (the later of the lane's newest `job.status` park and its prior stop event; only a lane with no park event at all fences against the pass's own `requested` write). A receipt written after the current hold's park proves cessation for that hold even when an interrupted pass of the same hold wrote it — the boot re-proof honours it; a receipt from before the hold proves nothing. A boot re-proof of a legacy parked lane writes `requested` → `unproven`, never `stopped`. An unproven stop also opens one `needs-owner` `job-stop-unproven:<jobId>` incident (issue #455), refreshed on later passes and resolved when a pass proves the stop or in the transaction that moves the job out of `parked` (`resolved_by: job-hold-ended`, #810). `proven_targets` counts what the pass proved; a later pass of the same hold credits an earlier unproven pass's count, unless a worker's or child's last outcome in the hold was unproven. A pass run because named residue settled is `by: service:residue-settled` |
| `plan.created` / `plan.archived` / `plan.blueprint` | the Plan room (#693, [PLAN-ROOM.md](./PLAN-ROOM.md)): `planId` with name and repo / `planId` / `planId`, `revision`, `format` (2, a document), `shape` (`drafting` or `agreed`) and `chars` (the stored document's length) |
| `plan.blueprint.read` | the planner sent the current Blueprint document again unchanged, and the revision's record of what its writer knew changed with it (her turn read answers it did not record, or a later turn than the one that wrote it sent it): `planId`, `revision`; that revision now records her turn's read (no new revision) |
| `explainer.drawn` | Gru stored a How it works drawing ([EXPLAINERS.md](./EXPLAINERS.md)): `id`, `steps` (every step), `shown` (the steps drawn by default) and `sources` (how many); never the drawing's words |
| `plan.mark` | the owner kept an assumption or starred a parked idea, or took the mark off: `planId`, `kind` (`kept` or `starred`), `key`, `marked`; a keep adds the `revision` it was made on, and a keep a new revision ended adds `lapsed: true` |
| `plan.question.asked` / `plan.question.revised` / `plan.question.answered` / `plan.question.parked` / `plan.question.withdrawn` | `planId`, `key`; asked (also a withdrawn key asked again) and revised add the card `kind` and its `cardRevision`; an answer adds `cardRevision`, `answer`, `note`, `by` (`owner` or `planner`), `says` (the answer in words) and `changed` (true when it replaces an earlier answer). An owner's answer that can wake Margo (not her own settle, not a conflict answered "Leave the plan as it is") also carries `wakeClaim: {planId, key, answeredAt}`, written when the answer is recorded |
| `plan.answer-wake.claimed` | an owner-answer claim was spent: a planner turn that reads the answer began (written with its read), or a turn already read it. A replay, retry or restart never wakes twice on it. An open Plan page is not told of it (the plan it shows is the same): `planId`, `key`, `answeredAt` |
| `plan.message` | a message in a plan's conversation: `planId`, `messageId`, `author` (`owner`, `planner` or `notice`), `questionKey`, `about` (the step or assumption an owner message is about, `{kind: "notes", notes, revision}` for the one that sent the tray's notes, or null) |
| `plan.message.media.added` | the owner's own picture or clip attached to a message ([PLAN-ROOM.md](./PLAN-ROOM.md#pictures)): `planId`, `messageId`, `media` (`kind` (`picture` or `clip`), `mediaType`, `bytes`, `name`, `width`, `height`, `addedBy` (`owner`), `at`, `sha256`, `file` — the name GC gave it under `data_dir/plans/<plan key>/owner-media/`) |
| `plan.picture.added` / `plan.picture.show` / `plan.picture.shown` | Margo's pictures ([PLAN-ROOM.md](./PLAN-ROOM.md#pictures)), the record of them (no table holds them; the files are under `data_dir/plans/`). Added: `planId`, `key`, `version`, `kind` (`drawing`, `picture` or `clip`), `mediaType`, `title`, `description`, `reads` (a drawing's words in reading order), `width`, `height`, `bytes`, `sha256`, `file` (the name GC gave it), `turn`, `at`; a picture GC's camera filmed from the web (#722) also carries `filmed` (`{film, url, site, at}`) and has `turn: 0` with GC's label in `title` and address in `description`. Show: `planId`, `turn`, `pictures` (pinned), what she named during a turn. Shown: `planId`, `messageId`, `pictures`: what her reply showed |
| `plan.film.started` / `plan.film.ended` | a Research film run by GC's camera (#722, [PLAN-ROOM.md](./PLAN-ROOM.md#research)): `planId`, `film` (`F1`, `F2`, … never reused), `at`. Started: `run` (the Research run), `url`, `site`, `kind` (`stills` or `clip`), `steps` (`open`, `scroll`, `press`), `local`. Ended: `outcome` (`done`, `stopped`, `time`, `size`, `pages`, `step`, `tool` or `failed`), `detail`, `pictures` (pinned refs stored, empty unless `done`) |
| `plan.note.added` / `plan.note.changed` / `plan.note.withdrawn` / `plan.note.sent` / `plan.note.resolved` / `plan.note.reopened` | the owner's notes on the Blueprint ([PLAN-ROOM.md](./PLAN-ROOM.md#notes)), the record of them (no table holds them): every payload has `planId` and `at`. Added: `note` (`N1`, `N2`, … never reused), `from` (`owner`, `challenge` or `research`), `finding` (`run`, `id`, `reader` of a `challenge` note; left out otherwise), `research` (`run` of a `research` note; left out otherwise), `text`, `on` (`part`, `key`, `quote`, `occurrence`, `revision`; `part` may be `card` only for a `research` note, with the card's question in `quote` and no `occurrence`; a picture note adds `picture` with `version`, `reaction` (`like`, `not` or `change`) and `spot` (`x`, `y`, `number`) or null). Changed: `note`, `text`. Withdrawn: `note`. Sent: `notes` (their ids), `messageId`, `revision` (the latest version then). Resolved: `note`, `how` (`version`, `card`, `assumption`, `idea` or `reply`), `key`, `revision`, `reply`. Reopened: `note` |
| `plan.helper.started` / `plan.helper.waiting` / `plan.helper.reading` / `plan.helper.ended` / `plan.helper.sorted` | a Challenge of the Blueprint ([PLAN-ROOM.md](./PLAN-ROOM.md#challenge)), the record of it (no table holds it): every payload has `planId`, `run` (`H1`, `H2`, … never reused) and `at`. Started: `kind` (`challenge`), `revision` (the version read), `readers`. Waiting: `reader`, `for` (`place`, `reviews` or `turn`). Reading: `reader`. Ended: `reader`, `outcome` (`done`, `stopped`, `failed`, `limit` or `timeout`), `detail`, `findings` (each `id` (`F1`, `F2`, … never reused), `weight`, `says`, `on`). Sorted: `finding`, `how` (`note` or `dropped`), `note` (the note it became, or null) |
| `plan.research.started` / `plan.research.reading` / `plan.research.page` / `plan.research.ended` / `plan.research.sorted` | a Research run ([PLAN-ROOM.md](./PLAN-ROOM.md#research)), the record of it (no table holds it): every payload has `planId`, `run` (`Q1`, `Q2`, … never reused) and `at`. Started: `revision`, `question` (the exact words sent), `about` (`kind` `card` with `key` and `question`, or `kind` `part` with `part`, `key`, `quote`, `occurrence`, `revision`), `search`. Page: `page` (`url`, `site`, `title`). Ended: `outcome` (`done`, `stopped`, `failed`, `limit` or `timeout`), `detail`, `result` (`found`, `answer`, `facts` with `says`, `quote`, `source` `{url, site, title}`; `options` with `label`, `why`; null unless `done`), `queries` (what it searched the web for). Sorted: `how` (`note` or `dropped`), `note` (the note it became, or null) |
| `round.created` / `round.status` / `round.verdict` / `round.target` | seq, lenses / from→to / verdict / ref |
| `lens.bound` / `lens.status` | agentId / from→to (+note) |
| `agent.spawned` / `agent.state` / `agent.error` | role, label / from→to (+error) / error, fatal |
| `verification.started` / `verification.completed` | run id, scope, command, sha, workers, queued ms / ok, exit code, duration, bounded output hash+tail, per-check status (`passed`/`failed`/`reused`/`not-run`). A `reused` build step never ran; a same-lane build already in flight is refused as `build-in-flight`. A cancelled run never records `verification.completed`: its terminal is `verification.cancelled` (a started cancel does have its `verification.started` row) |
| `verification.cancelled` | the job's run was stopped on its behalf (issue #559), or (#637, `by: "gru-command"`, `reason` starting `head superseded`) a queued run whose lane moved past the head it was requested for was cancelled before it spawned, so it stops fencing the lane: run id, request ids, scope, command, cwd, head, `cancelled: true`, `by`, `reason`, `started` (false = it never spawned), `process_group_gone` and, for a started run, the same outcome fields a completion carries (`ok: false`, exit code, `timed_out`, output hash/tail) — a timeout and a cancel that coincide record the cancel and `timed_out: true`. Exactly ONE terminal per run, and the row is **not** verification evidence: `perkins`, the corrective-debt reader and the directive gate never treat it as an answer. It settles the run for `hasUnsettledVerificationRun` ONLY with `process_group_gone: 1`, so a surviving process group keeps the stop/bin refusal standing |
| `supervision.producer-fence-released` | open turn/tool/control state the supervisor held for a minion whose handle runs no turn was released on read (#637): `job_id`, `basis` (`handle` held/disposed, `handle_state`, `row_state`, `open_turn`, `open_control`, `open_tool_calls`) |
| `verification.requested` / `verification.attached` | admitted single-flight attempt: request id, run id, dedupe key (job+lane+scope+head+command) / a duplicate submission attached to that producer |
| `verification.reconciled` | a completed request identity replayed its recorded outcome — no rerun |
| `verification.lock-timeout` / `verification.stale-released` | wait ms + holder counts + request id / pid, reason (`holder-dead` \| `no-runner` \| `max-age`), age, interrupted request ids |
| `verification.refused` | scope, `code: job_held`, job status — a new verification request on an explicitly parked lane was refused before any producer existed (issue #455) |
| `verification.scope-declared` | a job declared one of its own verify scopes (#665): scope, revision, `command_sha256`, `command_bytes`, `previous_revision`/`previous_command_sha256` (null for the first declaration), `declared_at`, and the scope lint as the service ran it as counts per check and the checks not run (`counts`, `not_checked`). No command text and no finding text: the command is in the revision's `job_verify_scopes` row, so a job's newest events stay its real work. Written in the transaction that writes the row; the same command declared again writes nothing. Nothing on the verify path reads these events. The `verification.*` records of a run of a job scope carry `job_scope_revision`, the revision its request resolved |
| `branch-idle.refused` / `branch-idle.forced` | phase (`arm`/`freeze`), targetBranch, blockers — the review-arm branch-idle guard (forced rounds also carry the tag in their frozen manifest). The fallback route's two RECORD-EMITTING arm checks are the intake guard and the post-pre-flight re-entry, so a forced fallback admission records TWO `arm`-phase override records where the native route records `arm` + `freeze`. The running gate's boundary re-proofs (round intake, default-reviewer worker admission) emit NO branch-idle rows — a stop there is a `job.fallback-review` phase `aborted` |
| `silas.review-deferred` | target_branch, phase, blockers — Silas defers a refused arm to its next sweep; `reason: fallback_unavailable` + `note` when Perkins pre-flight failed and the fallback gate could not engage, or `reason: fallback_failed` when the gate engaged and already terminated (`blocked`/`aborted`) before the receipt (the clean-abort provenance travels here, non-consuming) |
| `silas.review-triggered` | route, and `round_id` + `rule_id`/`source_round_id` ONLY when a Perkins round is actually armed — the consuming clean-abort receipt; fallback/queued routes record the route without the provenance |
| `job.amendment-accepted` / `job.amendment-rejected` | amendment id, version, body sha256+bytes, supersedes, approval by/reference, `effect` (`material`/`evidence`/`administrative`), `required_work_revision`, previous/effective contract hashes, idempotency key / refusal code+reason + current hash/version. A correction a dispatch carried (#640) is accepted in the job's creating transaction and adds `carried_by_dispatch: true` |
| `job.delivered` `work_revision` | the required work revision the answered request was composed with (dispatch: 0, or the revision its first prompt carried when the dispatch carried a correction, #640; directive intent; re-brief marker) — the service-bound acknowledgement of that revision; review admission requires `work_revision` ≥ the job's highest material amendment version (owner rule 2, 2026-10-08) |
| `round.superseded` | reason, by, the round's status/target at supersession, `settled_specialists` (lens, attempt, checkpoint sha256) and `artifact_directory` — written BEFORE the abort; partial findings stay on disk |
| `round.supersession-confirmed` / `round.supersession-unconfirmed` | by (+ `detail` naming what was not proven stopped: unsettled operations, non-terminal rounds, live review sessions) — an unconfirmed stop also escalates action-required and refuses the writer |
| `job.review-superseded` / `job.review-supersession-confirmed` / `job.review-supersession-unconfirmed` | the same supersession for a review operation that owns no round (the bmad-review fallback gate) |
| `job.review-handoff-withdrawn` | requestSeq, reason — a queued review request withdrawn because an approved material change made its candidate obsolete (terminal for restart resume) |
| `round.review-inputs-frozen` | acceptance version/base+effective hashes/amendment ids, evidence attachment hashes (no pixels, no paths), bound CI record state |
| `round.admission-preflight` | ok, full check list (`head-binding`, `frozen-packet:<file>`, `spec-context`, `verification-evidence`, `ci-evidence`, `evidence:<id>`), and on refusal the exhaustive named missing-input list — recorded after the freeze receipts and BEFORE any lead/child spawn (gh-169) |
| `round.review-owner` | owner marker, written once before any lead/child may spawn (a duplicate is a ledger defect: it refuses the no-spawn receipt and blocks replacement): roundId, targetSha, runtimeId (`pi`/`claude-code`), pid, generation, hostIdentity (the host's start identity, #464) — binds the runtime host whose cessation a replacement round must prove |
| `round.review-no-spawn` | the negative owner receipt, written atomically with the abort of a round that never went live (setup refusal, interruption, or startup recovery, #466): roundId, generation, ownerGeneration (the marker's generation, or null without one) — the replacement gate's trusted no-spawn proof |
| `round.parent-incident` | exactly ONE per parent-aborted round: note, startedAttempts, startedLenses, notStartedLenses — a lead disconnect is one parent incident; never-started lenses keep their `pending` chip (not-started ≠ failed execution) (gh-169). A never-live round whose no-spawn receipt the ledger refuses at startup recovery gets one too, its note naming the refusal (#466) |
| `job.review-handoff-conflict` / `job.review-handoff-superseded` | request seq + folded scope; a differing evidence set is recorded as count + opaque request fingerprint, never paths |
| `job.review-source-verified` | the admission binding recorded AFTER the review-source preflight proves the actual selected object store, BEFORE any job row/worktree/spawn completes: `object_store` (canonical git common dir), `target_sha` (resolved full oid), `target_base`, `range_commits`, `inputs` (path/lens/blob), `source` (`repository`/`source-package`), `package_sha256` — issue #317 |
| `job.review-delta-bound` | a review round after the first (#636), recorded with `job.review-source-verified` before any worktree/spawn: `round`, `last_reviewed_sha` and `target_sha` (resolved full oids), `range_commits`, `delta_paths` (exactly the paths `last_reviewed_sha..target_sha` changes, sorted) and `prior_findings` (`id`/`anchor`/`class`/`claim`; always empty for a blind reviewer). A fresh session on the lane is briefed from it; see [REVIEW-INPUTS.md](REVIEW-INPUTS.md#8-incremental-review-rounds-issues-636-634) |
| `job.review-coverage-carried` | the last counted review covers a new head (#644): `range` (`<last>..<target>`), `last_reviewed_sha` and `target_sha` (resolved full oids), `class` (`documentation` / `base-integration`), `changed_path_count`, `changed_paths` (in order, at most 50 paths and 4 KiB), `changed_paths_sha256` (of the whole list, each path followed by a NUL), `base_sha` and `base_branch` (base integration only), `manifest_blob` (the `.gru-command/worktree.toml` read at the lane's recorded base; `null` when there was none) and `lane_base_sha` (that recorded base, `base_sha` of `worktree.base-branch-recorded`). About 5 KiB at most. One per pair of heads and recorded base; its sequence number is the receipt, re-issued only while the lane's recorded base is still `lane_base_sha`; see [REVIEW-INPUTS.md](REVIEW-INPUTS.md#9-coverage-carry-issue-644) |
| `job.review-coverage-not-carried` | a coverage-carry question answered no (#644): `last_reviewed_sha` and `target_sha` (resolved full oids), the `reason` code, and `refusal` (`<last>..<target> <reason>`). Written only once both heads resolved to commits of the job lane's repository, once per pair and reason: the same refusal again appends nothing, and a refusal before both resolved (no lane, an unknown head, the cool-down, the answer budget) appends nothing at all. A job adds at most 20 of these two records an hour. The new head needs a review round |
| `briefing.review-armed` | Nefario's commission (GH-505, docs/BRIEFING-REVIEW.md): `review_id` (sha256 of briefing + repo), `commission_key` (tier-scoped), `chain_key` (repo + title), `briefing_sha_256`, `repo_path`, `title`, `tier`, `justification`, `round`, `generation`, `lenses`, `head_sha` (null when HEAD is unresolvable), and `upgraded_from` on a tier raise. The exact briefing text itself is durable on each lens job row between the review's markers, never in the event |
| `briefing.review-verdict` | one lens result (or the decisive aggregate) : `review_id`, `chain_key`, `briefing_sha_256`, `lens`, `lens_verdict`, `findings` (code/severity/evidence/why_it_blocks), `round`, `generation`, and `decisive`/`aggregate`/`caught` (non-decisive submissions carry `aggregate: null`; a decisive READY always carries `caught`, 0 when nothing was superseded) |
| `briefing.review-refused` | a readiness refusal at an enforced stage, recorded BEFORE any job row: `repo_path`, `title`, `briefing_sha_256`, `job_id`, `tier` (the review's tier; for `missing`, the chain's newest enforced review), `reason` (`missing` \| `pending` \| `changes-needed`) |
| `briefing.review-pushback` | Gru's recorded override of a non-READY review: `review_id`, `briefing_sha_256`, `generation`, `reason`, `by`. Idempotent by reason; it admits the exact sha at an enforced stage and never changes the review's findings |
| `briefing.review-dispatched` | the provenance a dispatched lane carries: `job_id`, `review_id`, `briefing_sha_256`, `round`, `generation`, `verdict` (`READY` \| `CHANGES-NEEDED` \| `PUSHED-BACK`), `tier`, and `pushback_reason` when pushed back |
| `briefing.review-lens-closed` | a delivered Nefario lens job closed delivered → done because its review round ended (#612, docs/BRIEFING-REVIEW.md), in one transaction with the status change: `review_id`, `chain_key`, `round`, `lens`, `ended` (`decided` \| `pushed-back` \| `superseded`), `evidence_seq` and `evidence_kind` (the decisive verdict, the push-back or the newer review's first armed record), `result_seq` (the lens's own accepted result, null when it never submitted), `reason`, and `obligation_id` (a report debt still open that the close settled as superseded, else null) |
| `pipeline.correction-attached` | a pipeline entry took its one dispatch correction (#640, docs/PIPELINE.md): `entry_id`, `body_sha256`, `body_bytes`, `supersedes`, `approval_by`, `approval_reference`, `by`; never the body |
| `pipeline.correction-superseded` | an operator replaced a held, unadmitted entry's correction, once (docs/PIPELINE.md, "Guarded replacement on a held entry"): `entry_id`, `predecessor_version`, `correction_version`, `hold_witness`, `body_sha256`, `body_bytes`, `supersedes`, `approval_by`, `approval_reference`, `by`; never either body |
| `job.obligation-raised` | a report debt held for its commissioning job became Gru's before its due time (#642): `id` (the obligation), `reason` (that job ended or no longer exists), `due_at`, `was_due_at`; next action, plan revision and claim are unchanged. A held debt's `job.obligation-recorded` carries the future `due_at` |
| `ledger.migration-started` / `ledger.migration-completed` | an update that migrates an existing ledger ([Copy before a migration](#copy-before-a-migration)), written by the migration runner inside the migrations' own transactions. Started, with the first migration the update commits: `copy` (the copy taken before it, null when the copy is off), `from_version`, `to_version`. Completed, with its last: `copy` (what the build that ran before the update opens), `previous_copy` (the previous update's), `from_version`, `to_version`, `start_copy` (the completing start's own copy), `kept`, `to_remove` (retention's plan, carried out right after the commit) |

Events are appended for **state changes**; idempotent enrichment writes
(re-registering an agent, same-state activity refreshes) update rows
without minting events.

`events` rows are queryable (`LedgerApi.listEvents({ limit })`, newest
first); the notification center derives its feed from recent events.

## The API of record (`src/ledger/api.ts`)

All writes go through `LedgerApi`; every method validates, updates the
row, appends the event, and (with a bus attached) publishes it:

- jobs: `addJob` · `setJobStatus` · `noteJob` · `setJobPr` · `setJobTargetRef` ·
  `adminCloseParkedJob` (guarded administrative closeout, owner ruling
  j-1115: evidence-bound parked → done for a closed-without-merge PR)
- rounds: `addRound` · `setRoundStatus` · `setRoundVerdict` · `setRoundTarget`
- lenses: `bindLens` · `setLensOutcome` · `markLensLive`
- agents: `registerAgent` (upsert) · `setAgentState`
- events: `appendCustomEvent` · `listEvents`
- re-briefs: `beginPendingRebrief` · `bindPendingRebriefWorker` ·
  `listPendingRebriefs` · `clearPendingRebriefs` · `retirePendingRebriefs`
  (the only cancellation seam: identity-checked deletion + one terminal
  `silas.rebrief-retired` audit in the same transaction)
- amendments: `addJobAmendment` (required `effect`) · `listJobAmendments` ·
  `effectiveContract` · `workRevisionState` (required vs delivered work
  revision) · `correctiveVerificationDebt` (the corrective delivery's
  unpaid exact-head verification, option A) — append-only,
  expected-contract-hash concurrency, per-refusal audit. A dispatch's
  correction (#640) is `addJob({ correction })`: amendment #1 in the job's own
  transaction, under the same content rules (`assertDispatchCorrection` checks
  them before any effect, `dispatchCarriedAmendmentIds` reads which amendments
  a dispatch carried, and `attachPipelineCorrection` holds one on a waiting
  pipeline entry). Migration 24 adds `job_amendments.effect` (NULL = unclassified
  history) and `pending_directives.work_revision`. Migration 40 (`amendment-evidence-effect`) rebuilds
  `job_amendments` to admit the `evidence` effect (#633), every row and index unchanged.
- reads: `getJob` · `listJobs(repo?)` · `getRound` · `listRounds` ·
  `getAgent` · `listAgents`

The thin HTTP write surface (validated, token-authed — the base E8's
dispatch flow builds on) exposes a SUBSET of these (jobs, rounds,
agents, lens binding/outcomes); see [BOARD.md](./BOARD.md).


### E7: notifications (migration 3)

The `notifications` table is the durable notification log (SPEC ruling
13): one row per notification, written once at event time. Columns:
`id` (uuid — the ack contract), `ts`, `kind`, `routing`
(`fyi` | `action-required` | `needs-owner`), `severity` (`info` |
`error`), `title`, `detail`, `agent_id`, plus typed owner-decision
metadata and a recorded decision (`decision_json`, `decided_at/by/option`).
`decision_json` also carries `ifNothing` — what happens if the owner does
nothing (issue #570): required when a card is written, optional when read so
a pre-upgrade row still renders. No new column: the standard lives inside
the existing decision body ([FOR-YOU.md](./FOR-YOU.md)).
`shown_at`/`shown_by` are display receipts (one per surface, idempotent);
`acked_at`/`acked_by` is the feed/notice clearance. A producer withdrawal
(the older `withdrawOwnerProposal` for its proposals, and the authenticated
`POST /api/notifications/:id/withdraw` for Gru's own `gru.owner-escalation`)
sets `resolved_at`, `resolved_by = 'producer-withdrawn'` and the reason in
`resolution_detail`, and appends exactly one `notification.resolved` event
with `by: "producer-withdrawn"` and `withdrawn: true`; the question, its
decision and its ack history stay readable. No new column. Every mutation appends
a `notification.created` / `notification.shown` / `notification.acked` /
`notification.decision` / `notification.resolved` event and publishes on
the bus — the board pushes, machine-attention rows wake Gru, owner rows
surface in chat, a recorded owner decision opens its follow-through wake
(one claim per `(id, decided_at)`), and the breaker re-arm rides the
disposition. Legacy
owner rows are re-triaged to Gru at boot with a recorded note — never by
age or display; `notification.resolved` with Gru's action detail closes
machine work and a decided owner row's follow-through, and the same event
with `by: "producer-withdrawn"`/`withdrawn: true` closes an undecided owner
question its producer withdrew (a decision that no longer needs to be made) —
the existing proposals' path and, through the authenticated route, Gru's own
`gru.owner-escalation` — while only a registered `needs-owner` kind creates a
human decision stop.
The board's notification center renders this table directly; nothing is
derived per-snapshot.

### E8: pending re-briefs (migration 8)

The `pending_rebriefs` table is the restart-safety marker for Silas
re-brief requests (finding 2026-09-23: an in-flight re-brief lost both
its worker and its event recording at restart). One row per guarded
event — `kind` is `silas.rebrief` or `job.delivered` — with `job_id`,
the request `payload` (note + briefing) and its sha256 `payload_hash`,
the `baseline_seq` event watermark the request must post-date, the bound
worker (`agent_id`, `session_file`), and `requested_at`. The marker pair
is written BEFORE any worker spawns and cleared when its events land — or
retired administratively when the job is already `merged`/`done`/`binned`
(below);
`UNIQUE (job_id, kind)` means a newer request supersedes an older
marker. Boot reconciliation (`src/dispatch/rebrief-recovery.ts`)
consumes leftovers: resume the interrupted session (or re-dispatch fresh
on the same lane), record the missing events, or escalate
action-required when recovery fails. A leftover whose job has since
reached `merged`/`done`/`binned` is instead retired administratively: the
identity-checked marker deletion and a single `silas.rebrief-retired`
audit commit in one transaction, with no spawn and no escalation.
Retirement fires wherever the terminal state is met — the boot scan, a
settling turn, or the re-dispatch boundary — not only at boot. Spent
markers (both guarded events already landed) are the exception: they
clear as the completed request they are, with no retirement audit. A
malformed pair (missing kind or mismatched phase id, payload hash, or
watermark) stays visible and escalates for repair instead of being
completed or retired, even when terminal. A completed pair publishes
`silas.rebrief-settled` in the same transaction that clears its markers
(a settlement failure rolls the clear back, so the next pass can still
release the queued handoff); retirement and escalation do not publish
settlement. The boot summary's units are mixed by design:
`examined` counts markers while `completed`/`redispatched`/`retired` count
jobs, so one retired
marker pair reads `examined: 2 … retired: 1` — not a partial failure. A
group counts once per scan in which at least one of its markers retires;
a group partially retired by one scan and completed by a later scan is
counted by each scan that retired part of it.

### Residency admission + durable review handoffs (custom events)

The resident-budget cap emits durable custom events (all carry truthful
provenance; none grant admission authority): `round.residency-queued` /
`round.residency-admitted` / `round.residency-cancelled` track a review
round's paired lead+child admission through the FIFO budget;
`job.review-handoff-queued` / `-claimed` / `-requeued` / `-started` /
`-failed` / `-skipped` / `-conflict` (a differing duplicate records its
folded scope truthfully) track a minion's durable 202 review receipt — a
claim with no terminal marker reconciles fail-closed at boot (never a
blind replay), same-job re-busy re-queues, and terminal/swept lanes skip
truthfully. `resident.reclaim-failed` records a deduplicated (per boot; one attempt
per handle per drain-epoch by construction) failed idle-disposal
observation — the failed
worker keeps its permit; `resident.open-control-unknown` records (once
per affected handle) that supervision lacked openControl evidence, which
makes the handle non-reclaimable rather than presumed idle.

### E8: worktree base provenance (migration 9)

`worktrees.base_source` records HOW a lane's registered `sha` was
resolved: `origin` = the freshly-fetched, LIVE-VERIFIED origin
default-branch tip (a cache-guessed default whose live probe failed is
NEVER `origin`, even when its fetch succeeds — the fetch proves the
branch exists, not that it is the default); `local-head-fallback` = the
declared degraded path. Rows written before this migration keep NULL —
a legacy lane's provenance is genuinely unknown, never guessed — as do
REVIEW rows pinned to an exact commit or fully-qualified ref: their
`sha` is their provenance. On JOB lanes the manager declares the source
on every row it creates, the `worktree.created` event carries it, and a
`local-head-fallback` creation also posts a `worktree-base-fallback`
FYI (owner incident 2026-09-23: lanes branched up to hours stale,
silently). An `origin` job lane is followed by
`worktree.base-branch-recorded { id, base_branch, base_sha }` (#644): the
verified default branch and commit the lane was cut from, which the review
coverage carry reads (it takes the `[review]` rules from the manifest at
`base_sha`). No other lane has one. On REVIEW lanes `origin` covers any freshly fetched origin
branch named by the target — not only the default branch.

### E9: short heist names (migration 17)

`jobs.display_name` is the optional short name the crew rail shows on
minion cards (nullable: legacy rows read as NULL and fall back to a
display-only, grapheme-bounded shortening of the title). `addJob` trims
an authored value, rejects blank or visible-character-free names, and
caps it at `JOB_DISPLAY_NAME_MAX_LENGTH` (100 UTF-16 code units — the same unit JavaScript `.length` counts, so an emoji-rich name can hit the cap at 50 characters); the dispatch
API accepts the same value as `display_name`, maps a missing, blank or
mistyped field to "no authored name" rather than an error, answers a
too-long name with 400, and `job.created` payloads carry the stored
value. Reads: `JobView.displayName` on `GET /api/board`; the full title
and the full agent id stay on the job and in each row's tooltip, so
nothing is lost when a name is shortened for display.
### E10: durable follow-through obligations and directive requests (migration 11)

Two tables carry the blocked-heist follow-through contract. Neither
executes work, schedules anything or wakes anyone by itself: they make
the NEXT obligation durable. This slice wires attention for the
phase-completion hand-back only (`observeFollowUpDelivery` posts one
action-required Gru row); obligations recorded by blocked transitions
and boot adoption are durable triage debt that the digest / FOR YOU
projection slices consume later — not yet surfaced by a notification.

**`job_obligations`** — one row per (job, logical step, incident key)
incarnation. A blocked transition records its obligation in the SAME
transaction as the status write (`LedgerApi.setJobStatus`), with a typed
blocker category (a closed list; anything else is `unknown` → Gru
triage, never guessed into authority), the responsible role, the next
action, optional typed authority, wake condition, bounded due/deadline
state, optional human description (evidence for triage, never
authority) and firing-rule provenance (issue #117). Identity survives
duplicate observations (coalesce, no generation advance); distinct
incidents coexist; a settled incident recurring mints a NEW incarnation
(`id#n`) — the partial unique index enforces one active incarnation per
tuple. `plan_revision` bumps when a duplicate observation CHANGES the
plan (next action / authority / wake condition) and fences claims taken
under the older plan. Receipts cite REAL ledger events (existence, kind,
job, correlation) and never settle; evidence settlements and mechanical
authority are validated against ledger facts (`verifyObligationAuthority`
→ an unverifiable reference is a visible non-executable decision). Claim
replacement across an expired lease requires positive reconciliation
proof recorded with the full prior identity in `claim_log`. Parking
suspends, terminal closes, `invalidateStaleContinuations` reclassifies
stale continuations onto a LINKED successor — debt is never silently
erased.

**`pending_directives`** — one row per accepted Silas directive request,
keyed by the caller's stable `request_id`. The atomic intent→dispatch
claim is persisted BEFORE any prompt/spawn side effect, so a crash
before the insert is provably side-effect-free while a crash after it
is ADMISSION-UNKNOWN — never read as safe to retry. States:

| state | meaning |
|---|---|
| `dispatching` | accepted; a claim was taken before any side effect; native admission not yet recorded (or unknown after a crash) |
| `admitted` | a correlated `silas.directive-sent` event bound an actual awaited turn; terminal receipt pending |
| `settled` | the correlated `job.delivered` terminal receipt was recorded |
| `failed` | a durable positive no-effect failure was recorded; resubmit changed work under a NEW request id |
| `retired` | **control ownership closed** by the guarded, evidence-fenced retirement after server-verified writer cessation; no delivery and no no-effect outcome is claimed, the work remains unfinished, and the request id is consumed |
| `abandoned` | an owner abandonment, stored `failed`: producer custody was unknown; no completion, no no-effect and no cessation is claimed, and a continuation hold stays until binning or a fresh request the owner accepts |

`POST /api/silas/directive` returns **202** with the stable `request_id`
once the durable intent is accepted — accepted ≠ admitted. The async
turn stays owned and tracked by the existing dispatch server instance
(no detached helper, no second chief); late errors surface durably.
`GET /api/silas/directives/{request_id}` is the authenticated readback
of the same request. Same id + same canonical payload replays to the
SAME row; same id + different payload is a 409 conflict. The lane is
single-writer: while ANY live request exists for the job, ANY different
request id — identified or not — fails closed (409 `ambiguous_repeat`)
with the live request NAMED; only a replay of that same id proceeds, so
a fresh id can never start a second concurrent turn.

A GitLab conflict-integration request (`rule_id` `pr-conflict-rebase` on
a lane registered to a GitLab MR, #675) stores the MR and episode it was
proved for in its payload as `gitlab_conflict`
(`{"prUrl": "<canonical MR link>", "episodeStartSeq": <seq of the first
proved conflict of that head>}`), and its `silas.directive-sent` receipt
carries them as `conflict_pr_url` and `conflict_episode_start_seq` (a
decimal string) next to `blocker_fingerprint`. A fresh ask whose GitLab
proof does not hold is refused before any intent: `400 bad_request` when
`conflict_pr_url` is missing or not a GitLab MR link, or the
`blocker_fingerprint` is not `pr-conflict:<full head sha>`; `409
ambiguous_repeat` naming the live request that owns the lane; `409
lane_fenced` for another fence (a re-brief, a recovery or decision hold,
a verification in flight, or the episode's failure cutoff); `409
conflict_offer_stale` naming the fact that moved (the newest read failed,
proves neither a conflict nor a clean merge, proves a clean merge, is older than 24 hours, names another head or MR).
A request-id replay is read back, never re-proved, and never retargeted
to another MR. Boot reconciliation
(`reconcilePendingDirectives` in the existing recovery coordinator)
completes a request from its own correlated evidence when it exists —
admission first, then the terminal receipt — and otherwise posts ONE
bounded, stable-kind action-required escalation naming the request: no
automatic retry, no fabricated delivery, no fresh alert ids to bypass
dedupe. A settled/failed request id never re-runs; recovered capacity is
not permission. The live-request duplicate guard and the boot pass
both query the LIVE states directly, and the boot pass pages by
`request_id` cursor — terminal history can never crowd a live request
out of examination.

**Guarded retirement (migration 23, owner approval j-1348).** When a
prompt was delivered and the worker ceased mid-turn with no correlated
terminal receipt, the request's CONTROL ownership can be closed without
claiming success or no-effect: `POST
/api/silas/directives/{request_id}/retire` runs one ledger transaction
that re-verifies every live-ownership mark (open agent turns, child
workers, in-process admissions, re-brief markers, other live requests,
provider waits, verification runs, review rounds, live lane processes,
unconfirmed restart-cleanup custody),
binds the caller's `expected_job_id` / `expected_state` /
`expected_payload_hash` / `expected_head` (freshly resolved from the
lane), the recovery obligation's `expected_generation` /
`expected_plan_revision` / `expected_obligation_state` (all null when none
exists) and the current `expected_authority_epoch` / `expected_work_revision`
/ `expected_contract_sha256`, and therefore refuses stale or conflicting
intent, refuses unknown producer custody (no producer identity or journal,
an unregistered admission minion), preserves any
correlated admission evidence by binding it first
(`admitted-without-terminal`), refuses a correlated terminal receipt so
normal settlement owns it, flips the state to `retired`, appends exactly
one `silas.directive-retired` audit event, and CLOSES (never completes)
an awaiting phase handoff. The row keeps a durable continuation hold
(`hold_released_by`/`hold_released_at`): while open it fences review
arming, digest offers and stall offers exactly like a live request, and
only a fresh accepted directive/re-brief identity releases it. Unknown,
stale or missing evidence fails closed; replays of the same canonical
intent are idempotent with one audit transition. No worker is spawned,
no job/obligation/approval is rewritten, and activation remains a
separate owner decision — see [DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md).
Restart-cleanup custody is **generation-bound**: a refused replacement's
unconfirmed pending entry, refusal audit or fallback (unjournaled) audit
refuses retirement until the ORIGINAL native owner records a disposal
acknowledgment plus positive cessation proof carrying the same exact
physical generation. A same-id successor's clean disposal mints its own
generation and never releases the predecessor; an ACK, a restart or a
successor cleanup are not proof, and a hard crash that loses the original
owner leaves the debt fenced (fail closed).

### Report closure and the commissioner's hold (issues #220, #642)

A delivered report job (`deliverable` `review`, `artifact` or
`investigation`) owes its commissioner ONE disposition: a `job_obligations`
row with incident key `report:<jobId>` and a `gru-decision` next action.
`POST /api/jobs/<jobId>/disposition` settles it (`acted` with the job the
findings were routed to, or `dismissed`/`superseded` with a reason) and moves
the job delivered → done; only the commissioner or Gru may settle. The
deterministic pass retires it as `superseded` when the ledger proves the
target PR merged or its head moved past the reviewed sha. A Nefario lens's
debt is settled by its accepted result, and the pass closes a delivered lens
job (delivered → done, `briefing.review-lens-closed`) once its review round has
ended (#612). A lens that never answered closes only with a decided round,
which settles its debt as superseded; after a push-back or a later review it
keeps its debt and card.

The obligation's `dueAt` says when the debt becomes Gru's:

- **Held for the commissioner.** The commissioner names another job that has
  not finished. `dueAt` is two hours after the debt opens
  (`REPORT_COMMISSIONER_GRACE_MS`). Until then the FOR GRU mailbox owes Gru
  nothing (it rechecks at that time) and no handback card is posted.
- **Gru's at once.** Everything else has no `dueAt`: commissioner `gru`, no
  commissioner, a name that is not a job, the report job itself, a
  commissioning job already finished, and a backfilled debt. A debt opened
  before the hold existed keeps no `dueAt`; nothing is migrated.

The deterministic pass makes a held debt due early only once the
commissioning job is terminal or no longer exists: `dueAt` moves to now and
one `job.obligation-raised` event records why, leaving the next action, plan
revision and any claim as they are. A commissioning job that is `blocked` or
`in-review`, or whose minion is idle, keeps the debt: neither says whether the
minion will act on it. A due debt gets one stable-kind
`silas.report-handback.<jobId>` card, and when the debt was held first the
card says why it is now Gru's. A held debt whose target is already provably
dead is retired instead, with no card; that is the usual case when a
commissioning job ends because its own reviewed PR merged.

The early raise and the card belong to the deterministic pass, which runs
with the Silas driver (`[silas] enabled`). Without it the mailbox still owes
Gru a held debt from its `dueAt`. The board's Silas "next owed" line shows
the oldest live obligation whatever its due time; its text names the
commissioner first.

### Explicit phase-completion handoffs (migration 12, pr136-chief-handoff)

The durable-follow-through contract above started with blocked lanes. A
bounded phase can also complete on a lane that is NOT blocked and whose
HEAD never moves (the fresh artifact-only dispatch and the same-head
re-brief are the observed shapes). Migration 11 closes that gap with an
EXPLICIT, durable intent — never inferred from a final message, an HTTP
status, `job.delivered` alone, an idle board or an assistant claim.

**The intent.** The phase-authorizing requests accept an optional typed
field:

```json
"completion_handoff": { "kind": "gru-decision", "decision": "rule on the completed audit follow-through" }
```

on `POST /api/dispatch` (fresh artifact phase), `POST /api/silas/directive`
(bounded fix/repair phase) and `POST /api/silas/rebrief` (fresh-worker
phase). Omitting the field preserves the ordinary flow exactly. A
malformed intent answers 400 BEFORE any job, marker or side effect. The
decision text is a label for the owed obligation — never authority and
never identity.

**`phase_handoffs`** — one guard row per marked phase, written in the
SAME transaction as the authorized request (before admission/side
effects). Identity is host-owned:
`phase-handoff:<job>:<source>:<generation>` (per-job monotonic
generation). States:

| state | meaning |
|---|---|
| `awaiting` | the intent is durable; the phase has not completed (the request's own reconcilers still own admission-unknown escalation) |
| `completed` | a VALIDATED correlated terminal delivery landed; the obligation and its one card are reconciled from here |
| `closed` | terminal without a hand-back (failed/cancelled/superseded/parked/terminal-job); closed never reopens |

**Validated completion.** Only a `job.delivered` event carrying the
phase's `phase_id` AND postdating its `intent_seq` AND passing the
source's admission gate completes a phase: a directive request must be
`admitted`/`settled` with the matching `request_id`; a re-brief must have
recorded its `silas.rebrief` request event with the same phase id; a
dispatch delivery must come from the phase's bound minion. A phase-tagged
delivery is recorded ONLY when the prompt settled without an in-band
runtime error: both adapters resolve a fulfilled prompt on an error turn
(Claude `result.isError`; Pi assistant `stopReason: 'error'`), so every
marked path correlates the handle's terminal health at settle
(`promptTerminalVerdict`) before stamping a delivery. A failed turn
records `job.minion-error` and NO delivery: the dispatch guard row
closes, the directive request stays `admitted` with a reconcile note (the
boot pass escalates it), and a re-brief keeps its marker pair for the
recovery ladder — none can masquerade as completion. Disposed and
admission-unknown attempts likewise record nothing. An older receipt
cannot complete a newer phase (correlation, not sequence).

**The hand-back.** On completion the service records ONE
`phase-completion` obligation (`incidentKey phase-handoff@<phaseId>`,
category `phase-completion`, firing rule
`phase-completion-gru-decision`, no authority) and publishes ONE
action-required row on the existing Gru wake path
(`NotificationCenter.postIncident`, stable kind
`silas.phase-handback.<phaseId>`, `dedupe: all`). No watcher, minion
callback, model classification or second wake pipeline participates.
Durable guards: a terminal job settles the debt `job-terminal`; a parked
job SUSPENDS it — neither publishes a card, and neither is revived
automatically. Shown/ACK/disposition is never settlement.

**Reconciliation.** `reconcilePhaseHandoffs` rides the existing boot
sequence (after the directive/re-brief reconcilers): an awaiting phase
whose delivery committed before the observer ran is completed and
published; a completed phase missing its obligation or card finishes
them. It reads only ACTIONABLE rows (`awaiting` intents plus `completed`
rows missing the obligation or card — already-published history is
excluded, so no prefix can consume its budget) and persists a durable
round-robin cursor (`reconcile_cursors`, migration 13): a pass that
exhausts its page budget resumes from its last examined rowid on the next
pass, and a pass that reaches the end wraps to the first row. Every
actionable row is therefore examined within a bounded number of passes.
Every step is idempotent, so duplicates, replays and restarts yield
exactly one logical hand-back per phase — no re-dispatch, no duplicate
Gru turn, no fresh alert ids. The legacy blocked-only observer skips any
delivery naming an existing phase row, so a marked blocked hand-back is
never double-published.

**Unmarked hand-back crash windows.** The legacy event-sequence hand-back
(`silas.phase-handback.<job>@<seq>` + obligation `phase-handback@<seq>`)
is written by the live bus observer, which runs AFTER the delivery
commits — a crash in that gap would lose it. `reconcileUnmarkedHandbacks`
(boot, after the phase sweep) restores both windows from durable state:
(a) follow-up `job.delivered` events on still-blocked lanes with no
hand-back obligation yet, and (b) live `phase-handback@` obligations
whose stable-kind card was never published. Both ride the SAME
record/publish routine as the live observer; both candidate sets drop
rows as they are processed, so bounded passes reach the tail and re-runs
are no-ops. Recovery never spawns a worker, never rings the owner and
never re-posts an existing card (even a resolved one); the one card is
machine `action-required`.

**Limits.** This slice adds no runtime attestation interface, no
provider recovery and no timer/scheduler: a crash mid-dispatch with no
admission evidence leaves the phase `awaiting` (never a fabricated
success). Migration 12 is additive; nothing here changes owner stops,
merge/deploy/restart policy or any callers' notification semantics.

**Interrupted initial dispatch (issue #560).** Once the job lane row
exists, a crash between the dispatch handoff and the first spawn leaves
the job `working` with nothing owing it: the in-process failure handler
never ran, the pipeline's interrupted-startup check needs an `admitting`
entry a plain `POST /api/dispatch` never creates, and Silas's stall
detector excludes initial dispatch. `reconcileInterruptedDispatches`
([`src/dispatch/interrupted-dispatch.ts`](../src/dispatch/interrupted-dispatch.ts))
is the witness for that part of the window, and it runs both at boot and
inside the bounded durable pass. Candidate shape
(`listInterruptedDispatchCandidates`, plus the single-row
`hasLiveJobLane`): `working`, a `job.handoff` event, no
`job.minion-spawned` event, no top-level `minion` agent row, and an
**active** job lane — `paused` means a sweep or release paused on live
processes, so it is never a candidate. The service then re-checks what
SQL cannot see: an in-memory dispatch admission, a continuation lane
owner, an open provider wait, and an unsettled verification run; it
declines while a pipeline entry is still `admitting` (it reads the entry,
it does not ignore pipeline work). A candidate that survives every guard
is noted first (`no worker ever started; resolve the interrupted
dispatch and re-arm` — it shares the pipeline note's `no worker ever
started` obligation wording), then the card is posted, and then the job
is moved to `blocked`, with ONE `dispatch.interrupted.<jobId>`
`action-required` card deduped `active`: one card per job until it is
resolved, and a fresh interruption after a resolve posts a new one. The
pass never dispatches, sweeps, bins or mutates a worktree.

**Interrupted dispatch before the lane row (issue #583).** The witness
above needs the job lane row. A crash after `working` and the handoff but
before `registerWorktree` (the disk-floor wait included, and it can be the
longest part of the window) has none, and nothing else observes it: the
pipeline's own check needs an `admitting` entry and Silas's stall detector
excludes initial dispatch by design.
`reconcileInterruptedLaneLessDispatches` is the witness for that half, and
it is **boot-only**. The class is "an interrupted dispatch that never
reached the lane row — initial or **continuation**": a continuation writes
no second handoff (`service.ts:835-839`), sets `working`, and registers its
lane only at the end of `createRetainedJobWorktree`, so its crash is
durably identical to the initial one (the in-memory admission dies with the
process) and neither the note nor the card may narrow the class to a first
dispatch. Candidate shape (`listInterruptedLaneLessDispatchCandidates`,
plus the single-row `hasAnyJobLane`): the lane-required query's
`job.handoff` and no-`job.minion-spawned` clauses, its lane clause
complemented — the job owns **no worktree row at all** (any kind, any
status, so `paused`/`swept` stay out and the two classes are disjoint) —
and **no agent row of any role or parentage** (the continuation fence's
own "job-owned agent" notion, `api.ts:2107`; it subsumes the
lane-required query's top-level minion clause, so that clause is not
repeated). The service guards are the same, and a survivor gets the same
note → card → status order and the same `dispatch.interrupted.<jobId>`
`action-required` card deduped `active` — one card per job across both
halves of the window. The pass never creates, repairs, sweeps or rolls
back a worktree.

Two premises make the boot-only call safe, and both are load-bearing. It
runs **before the HTTP listener exists**, so no `POST /api/dispatch` can be
in flight; and **exactly one service process owns a `data_dir`**, because
the dispatch admission is process-local (`activeJobAdmissions`,
`api.ts:5727`) and a second process starting mid-dispatch would block that
live dispatch. No durable pre-admission marker exists to fence this, and an
age guard would be unsound because the floor wait can legitimately be long.

The class has three named limitations. A crash inside `createJobWorktree`
can leave a retained creation receipt, branch or locked checkout with **no
ledger row**; the pass deliberately only owes the visible card. Ordinary
re-creation reconciles that custody (`reconcileInterruptedCreation` adopts
or abandons a receipt-owned orphan), but under `requireRetained` a receipt
is a refusal (`manager.ts:3637`) and a pre-bootstrap-patch lane refuses any
prior receipt (`manager.ts:1857-1859`), so a half-created lane **may need
operator cleanup before a continuation is accepted**. A job parked in the
disk-floor FIFO loses its turn on restart (the wait is in memory) and is now
blocked rather than silently re-queued, and a pipeline-requeued orphan is
surfaced as the card above rather than silently adopted. An unresolved
`job.creation-continuation` request (`accepted`/`queued`) also keeps the
continuation fence with no abandon route today (only `POST`/`GET
/api/dispatch/creation-continuation`), so re-arming a continued job may
need operator action.

Note-first is load-bearing. The whole guard block and the write run in
one synchronous turn (no `await` in that module), so a concurrent
dispatch cannot take its admission or create its lane between them; and
because the note lands before the card and the status, a lost status
write leaves the row a candidate the next pass retries with the
obligation already recorded and the same deduped card — a repeated
identical note rather than a silent block. There is deliberately no
durable cursor: one bounded query (`limit` default 200) reads the crash
leftover, not a multi-page population, and a row that cannot be written
keeps its place at the head so the next pass retries it instead of
rotating past it like the phase-handoff scans above. The pass examines
the `limit` oldest candidates (`ORDER BY rowid`) and a guard-skipped row
keeps its place, so a permanently guarded prefix can delay the tail; the
report's additive `truncated` flag (the boot log line carries it too) is
true when the query filled its `limit`, so a full `examined` is never
read as “nothing was left”. The status write is the last step of the
three, so the card and its note can be observed a moment before the row
reads `blocked`.

### Bounded reconcile cursors (migration 13, PR136 r4 repair)

One tiny durable table backs fair bounded reconciliation:

**`reconcile_cursors`** — `scope` (TEXT PRIMARY KEY), `cursor` (INTEGER
rowid), `updated_at`. `LedgerApi.readReconcileCursor` /
`writeReconcileCursor` are the only accessors. The `phase-handoffs`
scope is used by `reconcilePhaseHandoffs`; the cursor rowid is the last
row EXAMINED by a pass that hit its page budget, and `0` means “start
from the first actionable row”. A cursor is operational state, never a
write license: it only decides WHICH bounded slice of already-authorized
reconciliation runs next. Migration 13 is additive and carries the same
landing-collision convention as migrations 10/11.

### Canonical job amendments (migration 14, review-input handoff)

One append-only table carries the effective acceptance for later Perkins
rounds. The original briefing row is never rewritten.

**`job_amendments`** — `id` (TEXT PRIMARY KEY), `job_id` (FK to `jobs`),
`version` (INTEGER; `UNIQUE (job_id, version)`), `body` + `body_sha256`,
`supersedes` (JSON array of `original:<anchor>` / `amendment:<id>`),
`approval_by` + `approval_reference`, `previous_contract_sha256`,
`contract_sha256`, `request_sha256` (the exact-request fingerprint that backs
idempotent retry), `idempotency_key` (partial `UNIQUE (job_id,
idempotency_key)` index where not null) and `created_at`. Writers present the
contract hash they read; a stale writer is refused and audited, never merged.
See [REVIEW-INPUTS.md](./REVIEW-INPUTS.md) for the HTTP surface and
[`src/review-inputs/amendments.ts`](../src/review-inputs/amendments.ts) for the
renderer. Migration 14 is additive and carries the same landing-collision
convention as migrations 10-13.

### Tracked child workers (migration 15, issue #161)

Two additive shapes make nested GC-managed workers first-class records:

- **`agents.parent_agent_id` + `agents.parentage`** — the durable parent
  link and the honest parentage category (`'top-level'` = explicitly
  parentless, `'child'` = parented, `NULL` = legacy/unknown, never
  reconstructed from names or job patterns). Indexed by
  `idx_agents_parent`.
- **`child_workers`** — the admission record AND the lifetime-creation
  counter. Columns: `id` (the admission identity), `agent_id` (the
  spawned session, bound after spawn), `parent_agent_id`, `job_id`,
  `purpose`, `authority` (`read-only` | `writer`), `task`, `label`,
  `idempotency_key` + `payload_hash` (UNIQUE `(parent_agent_id,
  idempotency_key)`), `state` (`queued` → `admitted` → `active` →
  `done` | `error` | `cancelled`), `worktree_id` + `branch`,
  `session_file`, `result_state` + `result_summary` + `result_ref`, and
  the lifecycle timestamps. A retry with the same key replays the same
  row; a changed payload under the same key fails loud
  (`ChildWorkerConflictError`). Session resumes and replacement sessions
  never insert a second row.

**Counter semantics (present + lifetime).** `LedgerApi.countChildWorkers`
and `childCountsByParent` are SQL aggregates over these rows:
`queued` = `state` is `queued` or `admitted` (a child whose lane exists
but whose resident admission is still waiting is not active);
`active` = a live session is running the task (`active`); `finished` =
`done`/`error`/`cancelled`; `lifetimeCreations` = the ROW COUNT (one per
logical child creation). Restart changes nothing — the aggregates are
computed from the durable table, and event replay never touches them.

`result_summary` carries the child's own final report on `done`, and the
named failure/cancellation reason on `error`/`cancelled`; `result_ref`
is the session transcript referenced by that result (never a bare null
when a session existed).

Migration 15 also rebuilds the `worktrees` table in place to admit
`kind = 'child'` (a child lane's owner id is the child agent id; SQLite
cannot alter a CHECK constraint). The migration declares
`foreignKeysOff: true`, so the runner disables foreign keys around the
rebuild transaction and verifies `PRAGMA foreign_key_check` BEFORE
COMMIT — a violation rolls the whole migration back loudly. It carries
the same landing-collision convention as migrations 10-14.

### Decision memory (migration 20, issue #218)

Decisions Gru and Silas make — holds, dismissals, acted dispositions —
are STATE, not prose. Before this table, "resolved under the existing
ownership hold" lived only in memory notes, so every re-detection of the
same signal re-woke the chief to rediscover the hold. The `decisions`
table makes the hold queryable:

| Column | Purpose |
|---|---|
| `id` | uuid |
| `subject` | `'job:<id>'` \| `'pr:<repo>#<n>'` \| `'incident:<kind>:<key>'` — a kind-prefixed stable key |
| `decision` | `hold` \| `dismissed` \| `acted` \| `superseded` \| `covered` |
| `covers` | JSON array of signal kinds, e.g. `["pr-conflict","ci-failed"]` (canonical: deduped, sorted) |
| `basis_fingerprint` | state hash at decision time (head SHA / incident hash); `NULL` = any basis |
| `reason` | non-empty, bounded (2000) |
| `by` | `gru` \| `silas` \| `owner` \| `code` — a CLAIM, never identity proof (#99: the bearer token is shared) |
| `client_key` | UNIQUE idempotency key — a retry with the same key and content returns the original row; changed content fails loud (`DecisionConflictError`) |
| `created_at`, `recheck_at` | `recheck_at NULL` = no scheduled re-look (a basis change still re-opens) |
| `cleared_at`, `cleared_by`, `cleared_reason` | stamped by `clearDecision`; rows are never rewritten or deleted |

**The trigger query** is `LedgerApi.coveringDecision({ subject, signal,
basis, now })`: it returns a decision only when the row is not cleared,
its `covers` include the signal, its `basis_fingerprint` is null or
equals the current basis, and its `recheck_at` is null or in the future.
A changed basis OR a passed recheck re-opens the subject — suppression
never outlives its evidence. Only the NEWEST active decision listing the
signal is the candidate: when it fails, the subject re-opens even if an
older, broader hold on the same subject still matches. A replacement hold
should clear its predecessor with `clearDecision`: rows are immutable, so
recording a newer decision row (including a `superseded` marker) does not
stamp the predecessor's `cleared_at` and does not end an older no-recheck
sweep-ack `hold`. The scan is exhaustive for the subject (pages past any
listing window).

**Primary-lane preservation:** unattended release independently checks for
any uncleared, no-recheck `hold` covering `sweep-ack` for the actual terminal
job and its current status basis (or no basis). A later monitoring decision
does not clear that promise. After the lane and repository locks and release
preparation, the manager rechecks immediately before starting removal. A hold
recorded during preparation therefore wins; a hold recorded after removal starts
does not undo the completed removal. When the lane's tree is already gone, the
unattended checks let the release reach the manager's missing-tree
reconciliation instead of refusing: both the durable hold check and the
generic newest-decision `sweep-ack` coverage query are tree-aware there, that
path records the completed removal and launches no removal, and the hold
stays authoritative whenever a tree still exists. Only `clearDecision` on the
predecessor row ends a durable no-recheck hold; a newer decision row, including
`decision: 'superseded'`, does not. Failed-dispatch rollback carries a
terminal-aware unattended intent: a job that becomes terminal while dispatch
waits and matches such a hold is preserved, while nonterminal rollback is
unchanged. Temporary decisions, explicit operator releases, and
owner-controlled reclaim retain their prior controls.

**Writes** go through `LedgerApi` (`recordDecision`, `clearDecision`,
each appending a `decision.recorded` / `decision.cleared` event in the
same transaction as the row) or the board server's bearer-authed routes
(`POST /api/decisions`, `POST /api/decisions/{id}/clear`,
`GET /api/decisions?subject=&active=1`). Both Gru (`roles/gru.md`) and
Silas (`resources/silas-skills/ops-dispatch`) record holds through this
API instead of prose: hold a lane → record the decision with covers +
basis + recheck, then resolve the alert.

**Board visibility:** the snapshot carries `activeDecisions` (subject,
decision, by, recheck — a bounded newest-first window) plus
`activeDecisionCount`, the untruncated total, so an overflow past the
window is visible rather than silent. The decision listing returns its newest
50 matches. No owner-facing notification is ever
hidden by a decision — decisions suppress re-detection noise, never the
needs-owner bell.

**Sequencing (the issue's own plan):** #218 is the foundation. The
production wiring lands in the lanes it unblocks — hold suppression in
#215, the `recheck_at` re-look sweep in #217, and the #219/#220/#117
lanes stacking on this branch. Until those land, the table is the
readable state they build on; recording through the API is live now.

**Wake side (issue #219):** every wake the decision layer avoids is on
the ledger as `gru.wake-deferred` — `reason: 'covered'` names the
decision id that held the incident, `duplicate` the incident key already
woken, `failed` the bounded-retry exhaustion that escalated. The board
wakes tracker and the #214 yield report (wakes/day, avoided share) read
this stream; nothing avoids a wake silently.

### Lane process rows that exited on their own (#464)

Migration 30 (`worktree-processes-exited`) rebuilds `worktree_processes`
to allow a third state, `exited`, next to `live` and `killed`. A row
moves there in two cases:
- a release's fresh enumeration no longer finds its process rooted in
  the tree, and the pid is dead;
- the tree is swept (`registry` rows excepted).

Each move is audited by a `worktree.processes-exited` event naming the
pids and the reason. Pid liveness never returns a row to `live`; only a
pause that finds a process rooted in the tree again does (`revived`).
The migration also moves the rows that sweeps left `live` under
already-swept trees, with one audited event per tree. The directive
producer fence counts only `live` rows of lanes that are not swept.

### Retirement context and owner abandonment (#493)

Migration 32 (`directive-retirement-context`) is additive. A live
retirement's six context expectations live on the row beside
`retire_expected_state`/`_head`, so reading a retired row scans no events;
a row retired earlier keeps NULL ("not recorded") and replays its original
intent. `abandoned_at`/`_by`/`abandon_reason` record an owner abandonment of
a live request whose custody the service cannot establish: stored `failed`,
read `abandoned`, with one `silas.directive-abandoned` audit naming what
stays unknown and why retirement was refused, and an open continuation hold
on the existing `hold_released_*` columns. `rebrief_abandonments` keeps the
same facts and hold for an abandoned re-brief marker generation, whose
markers are deleted. Neither claims anything; see
[DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#owner-abandonment-unknown-custody).

### Canceled-request closeouts (#523)

Migration 33 (`request-closeouts`) is additive: no existing table changes.
`request_closeouts` holds one row per (request, generation) —
`closeout_id` (primary key), `job_id`, `request_id`, `generation`,
`payload_hash`, the `job_status` at S1, `intent_seq` (the seq of the
`silas.closeout-intent` event), `state` (`open`, `stopped`, `complete`,
`superseded`), `superseded_reason` (`job-status`, `request-state`,
`later-work`, `control-event`), `requested_by` (`gru` or `unattributed`),
`reason`, `blockers` (JSON) and `blocker_fingerprint` (the sha256 of the sorted
blocker codes and details), `mode` (see migration 37) and timestamps.
`UNIQUE (request_id, generation)`;
a partial unique index allows at most one `open` or `stopped` row per request.
Events: `silas.closeout-intent` (payload `closeout_id`, `request_id`,
`generation`, `payload_hash`, `job_status`, `mode`, `requested_by`, `reason`,
`by`), `silas.closeout-stopped`, `silas.closeout-superseded` and
`silas.closeout-complete` (each carries `by: "canceled-request-closeout"`; the
keep-parked S3' adds `mode: "keep-parked"` to its completion because it writes
no job status to read the variant from). See
[DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#canceled-request-closeout-523).

Migration 37 (`request-closeout-mode`) is additive and defaulted (#564):
`request_closeouts.mode TEXT NOT NULL DEFAULT 'bin' CHECK (mode IN
('bin','keep-parked'))` records which S3 the intent owes — `bin` bins the job,
`keep-parked` settles only the request's recovery obligation and leaves the job
parked. Every intent written before it is a `bin` intent. The column cannot be
derived: `job_status` is the status at S1, and a bin intent started on a parked
job stores the same `parked` a keep-parked one does. See
[DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#canceled-request-closeout-523).

Migration 38 (`pipeline-defer-reason`) adds the nullable
`pipeline_entries.defer_reason`: the `briefing_review_*: <detail>` reason an
enforced-tier entry waits on when pipeline admission runs the briefing-review
gate (#551). It is a WAIT, not a failed attempt — `failure_count` and
`failure_reason` stay untouched — and `pipelineBlockingReason` reports it after
the owner hold and before prerequisites and scopes. A row written before the
migration, or an admitted entry, reads null.

Migration 41 (`pipeline-correction`) adds the nullable
`pipeline_entries.correction`: the one dispatch correction an entry carries to
its admission (#640), as JSON `{ body, supersedes, approval: { by, reference },
attached_at }`. It is set once, only while the entry is `waiting` or `ready`,
and the accepted briefing is never edited (migration 44 below adds the one
guarded replacement of a held entry's correction). A row written before the migration
reads null; a damaged value fails the read by name. See
[PIPELINE.md](./PIPELINE.md#correction).

### Process identity is the raw command's digest (#534)

Migration 34 (`worktree-process-command-digest`) is additive: it adds
`worktree_processes.command_sha256`, the SHA-256 hex of the **raw** command
line a process was listed with. The row's `command` is recorded masked
(credentials replaced, see [WORKTREES.md §2](./WORKTREES.md)), and two
commands whose credentials differ mask to the same text, so every write
records the digest beside it and every decision that a live process is the
one a row describes (an acknowledged kill, the terminal readback of a
verification run) compares the digest. A row written before the migration
keeps NULL: its identity is unknown, so it never matches by its masked
text; its process is asked about again and a registry row of that kind is
left to the sweep's reap. The digest is a column, never an event field.

### Owner approvals of owner-reserved actions (#523, #565)

Migration 35 (`owner-approvals`) is additive: no existing table changes.
`owner_approvals` holds one row per proposal: `id` (`oa-<uuid>`), `kind`
(`directive-abandon`), `request_id`, `job_id`, the four fences read when Gru
asked (`fence_state`, `fence_payload_hash`, `fence_debt_generation` and the
row's `job_id`), `reason`, `idempotency_key` (unique), `body_fingerprint`
(sha256 over the proposal the key belongs to: kind, target, reason and `by`,
widened by migration 39 below), `notification_id`
(`owner-approval:<id>`, unique), `state` (`proposed`, `approved`,
`executing`, `succeeded`, `denied`, `refused`, `withdrawn`), `attempts`,
`executing_seq`, `abandonment_event_seq` (the seq of the event that carried
the action out), `refusal_code`,
`refusal_blockers` (JSON) and timestamps. A partial unique index allows at
most one row per request in `proposed`, `approved` or `executing`. Every
state change is one transaction that appends an `owner-approval.<state>`
event (a failed attempt appends `owner-approval.attempt-failed`), so a
restart's reconcile finishes what a crash left and the native action
never runs twice. The service is `src/dispatch/owner-approvals.ts`; see
[DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#owner-approval-of-owner-reserved-actions).

Migration 39 (`owner-approvals-subject-kind`) rebuilds that table (SQLite
cannot widen a CHECK in place, so the table is rebuilt as in migration 30)
for the other owner-reserved actions: `kind` widens to `directive-abandon`,
`rebrief-abandon`, `recovery-owner-resolution` and `recovery-owner-stop`, the
target moves to `subject_kind` (`directive`, `rebrief-marker`, `recovery`)
plus `subject_id` with `request_id` kept for the directive subject only,
`fence_state` becomes nullable (only a live directive has a state),
`fence_contract_json` keeps the recovery kinds' ten-field contract,
`resolution_id` and `expected_resolution_fingerprint` carry the recovery
identity, and one CHECK keeps every kind's subject and fence columns
consistent with it. Every row written before the migration is a directive
abandonment, and the `INSERT…SELECT` maps it to exactly that. The one-active
index is re-keyed from `request_id` to `(subject_kind, subject_id)`, so a
marker generation and a recovery subject fence exactly as a request does, and
`idx_owner_approvals_job` is preserved.

`body_fingerprint` is re-derived over the kind, the subject kind and id, the
recovery identity (`resolution_id` and, for a stop, the ruling's
expected `resolution_fingerprint`), the stored ten-field contract, the reason
and `by`. Migration 39 copies each existing row's digest unchanged, so a row
written before it keeps the digest its proposal was answered with; a retry of
that same proposal now answers `409 owner_approval_key_conflict` instead of
the `200` replay a post-migration proposal gets.

Migration 36 (`notification-resolution-detail`) adds the nullable
`notifications.resolution_detail`: the result a follow-through
(`resolveOwnerDecision`) or a producer's withdrawal (`withdrawOwnerProposal`,
including the authenticated `gru.owner-escalation` route that delegates to it)
closed the card with, kept on
the row so the board shows it on the card and
not only in the `notification.resolved` event. A row resolved before the
migration, or by a path that gives no detail, reads null. The migration also
adds the partial index `idx_notifications_resolved_at`, which the board's
read of owner cards resolved in the last 24 hours (newest 20) uses.

### Lane tokens and processes reaped by them (#486)

Migration 31 (`worktree-lane-token`) adds `worktrees.lane_token`: a random
128-bit hex token per lane incarnation, minted when the row is registered,
unique across rows, and never carried in an event. Lanes not yet swept
get theirs in the migration, so a session spawned after the upgrade
carries it; a lane swept before it keeps NULL. Every session GC spawns in
the lane passes it on as `GRU_LANE_TOKEN` ([WORKTREES.md
§3a](./WORKTREES.md#3a-lane-provenance-486)). The migration also rebuilds
`worktree_processes` once more, to admit evidence `lane-token`: a process
rooted in the lane that carried the lane's token and was reaped, recorded
`killed` directly. A pid already on the record takes `lane-token` when it is
reaped by its token; a row recorded `live` again after it left `live` takes
the evidence it is seen by then (a recycled pid never inherits a stale
`registry` or `lane-token` proof); a live row keeps the evidence it was
first found by.

### Exact directive/rebrief restart progress

Migration 28 (`directive-native-progress`) is additive/nullable. Historical
request rows retain NULL request kind/contract SHA/native target/native admission/
checkpoint/authority epoch: NULL is unprovable, not safe-to-replay. New
requests bind kind, immutable contract snapshot, revision and native
control epoch at acceptance. Exact native target and admission binding
cannot be replaced; actual admission and per-turn terminal readback are
adapter-owned, not inferred from spawn, turn-start, health or Promise
fulfillment. Native association precedes the ledger callback, so restart
can restore a lost ledger bind without repeating a consumed request.

A durable recovery checkpoint claim has no expiry-based retry. Recovery
judgment is a generation-fenced `restart-recovery` Gru obligation, settled
only by correlated actual handoff/completion, a concrete reserved-owner
decision, or (for a retired request, #470) an explicit `reconcile-admitted`
judgment citing a later request's actual native admission. A named
successor that ends without admission supersedes its predecessor's debt
into a fresh generation instead of stranding it. `silas.directive-recovery-decided` plus the retired request and
fresh successor acceptance commit transactionally. Historical marker
recovery uses `rebrief_recovery_decisions` for exact decision replay and
records the marker pair in `silas.rebrief-retired` audit; the fresh
`silas.rebrief-recovery-handoff` advances the control epoch. No historical
outcomes, native transcripts, verification run IDs/partial UNKNOWN
captures, or review readiness are rewritten. Native error/abort is not a
successful delivery, and retirement is neither completion nor no-effect.
See `DIRECTIVE-RECOVERY.md` for readback and authenticated decision fields.

Current-approved revision/contract expectations are distinct from the
predecessor generation/hash. Amendment acceptance fences the old native
request through the control epoch. Only an amendment-only mismatch can
permit exact retirement plus a fresh current-snapshot successor; stops,
holds and other/unprovable control changes do not. Durable
`silas.directive-producer-unknown` cleanup events continue to fence the
lane across restart, until an actual adapter cessation query records the
matching `silas.directive-producer-ceased`; disposal fulfillment alone
cannot release that ownership or mint readiness.

### Restart-recovery historical evidence and reserved-owner lineage

Migration 28 adds nullable native progress and latest recovery pointers without inferring old facts. Immutable `silas.{directive,rebrief}-recovery-decided` events are uniquely indexed by exact subject + debt generation; pointers are compatibility/latest views, never mutable history. Audits retain canonical decision fingerprint, full exact marker/native subject snapshot, versioned legacy accepted/unproven receipt evidence and any concrete reserved-owner target binding.

Legacy receipt SHA is server-computed and compared inside judgment transactions; clocks/watermarks alone are not correlation. Missing historical HEAD/revision are never supplied from current state. `silas.rebrief-control-closed` is non-executing administrative closure of proven-completed control with absent delivery facts: full immutable evidence remains; a concrete current-inspection obligation owns the next fresh directive/verification action. No historical delivery/current revision/verification/READY is emitted by closure.

`ruling.recorded` with permission `fresh-current-approved-recovery-successor` and separate `silas.recovery-owner-stop-confirmed` are explicit owner-attributed records bound to transfer/subject/target generation/plan/current scope/stop lineage. Shared bearer attribution is not independently verified identity. Confirmation legally resumes/settles only its exact suspended real owner target; neither writer changes job parking, notification Ack, other holds or execution. Nongenuine target closure/plan changes create new suspended Gru incarnations, not permission. Original-generation decision replay remains immutable after subsequent incarnations.

### GH-286 physical restart and verification evidence

`silas.directive-producer-reserved` is only a pre-effect dispatch reservation.
`silas.directive-producer-started` binds a prepared physical native incarnation
(UUID/host/PID/request/session plus accepted authority); neither proves prompt
admission. The exact native user receipt owns `silas.directive-sent` admission.
Cleanup receipts consume only their exact producer start, or an explicitly
named original UNKNOWN receipt. Logical minion reuse cannot erase older debt.
The adapter's append-only `.producers.jsonl` journal precedes native execution;
legacy, torn, live, foreign-host and uncertain tool evidence stays unknown.
Original host ESRCH plus a safe persisted checkpoint and independent producer
fences permits bounded same-session continuation, never original prompt replay.

`verification.no-start` durably settles only scheduler-owned queued/granted
attempts that shutdown revoked before spawn. Original request/run IDs remain
readable across restart; no completion/PASS is invented. Same-ID terminal
readback may append `verification.process-reconciled` and close a matching
registry PID row only when both original PID and detached process group are
absent. Terminal failures/SIGTERM, partial output and native review provenance
are unchanged. Unsupported historical evidence stays actionable UNKNOWN.
These controls authorize no owner Ack, production restart/deploy or merge.

## FOR GRU mailbox metadata (GH-305)

Migration 25 adds `gru_mailbox` only. Reconciliation changes metadata, never
jobs, rounds, obligations, directives, notification lifecycle or owner stops.
The forward-only migration runs with the ordinary ledger boot; this change
performs no installed-ledger migration, deployment or restart.

Authenticated `GET /api/mailbox?limit=50&cursor=<last item id>` returns `items`,
`counts` and `nextCursor` (null at the end). Limit is 1–200; item ordering is
stable locale ID order (cursor comparison uses the same ordering). Each item carries stable identity/subject, reason-specific
bases and aggregate `basis`, next-action `owner`, lifecycle `state`, restrictions,
control/follow-up references, disposition and delivery receipt. Terminal source
receipts are retained; a merged parent never settles a child's mailbox item.

`POST /api/mailbox/{encoded id}/disposition` accepts JSON:

```json
{
  "basis": "exact basis returned by GET",
  "state": "waiting",
  "owner": "owner",
  "detail": "continuation requires an explicit owner ruling",
  "dependency": "owner continuation decision",
  "recheckAt": "2026-11-01T00:00:00.000Z",
  "references": [{ "kind": "decision", "id": "existing hold id" }]
}
```

States are `needs-gru`, `delegated`, `waiting`, `resolved`. References are
`decision`, `directive`, `obligation`, `agent` or `event`, validated against the
same subject at the transactional boundary. Waiting/delegation require a real
next-action owner, dependency and future canonical ISO recheck. Delegation also
requires actual live control/work owned by that minion and an open follow-up
obligation. Resolution requires an exact-basis acted/dismissed/superseded
decision covering **every** reason, or a scoped correlated settled-obligation
receipt accounting for the entire item. Generic read/wake receipts and wildcard
holds cannot certify resolution. Producer-owned incident closure is refused.
Malformed input returns 400; stale basis/references or unsupported resolution
returns 409; unknown items return 404. Identical dispositions replay without
minting another follow-up incarnation, including identical replay after the
original deadline expires. Supporting references are revalidated on reads;
cleared decisions and ended work cannot keep suppressing unresolved debt.
Captured delivery receipts persist original reasons, source IDs, basis,
incarnation and acceptance time even after source changes. Idempotent recovery
never suppresses newer evidence; delivery without a next-action disposition
rechecks five minutes after original acceptance. Due follow-ups reopen
attention, not operational authority.

Previously surfaced exact live obligations remain source-derived
waiting/delegated metadata under their actual owner/dependency. Optional nested
`disposition.sourceObligationId` cites the real obligation and is server-owned:
disposition POST rejects caller-supplied provenance. Quiet code-only monitoring
of non-Gru debt is distinct from a genuinely recorded Gru follow-up. Neither
ownership transition nor a temporarily future-due obligation implies settlement.

Malformed source evidence returns HTTP 503 `board_unavailable`, separate from
input errors. WebSocket snapshot failures send a nonfatal error then close 1011;
valid pairing tokens remain valid. Retained web rows/counts are explicitly
last-known/unavailable until fresh evidence arrives. Notification IDs may use
`mailbox:` and other ordinary prefixes; NUL characters are rejected before
writes because Node SQLite cannot round-trip that identity.

The shared bearer token authenticates access, not a caller's claimed role.
Mailbox metadata adds no new operational capabilities or impersonated owner
approval. Existing lifecycle/control boundaries remain authoritative.

Obligation-only admission is restricted to live `gru-decision` debt: an open
unscheduled/due decision or an actually due waiting receipt/dependency with
recorded Gru follow-up. Healthy Silas-mechanical, owner-decision and
external-wait debt alone do not widen FOR GRU. Independently eligible threads
retain all applicable obligations and their follow-up clocks. A report debt
held for its commissioning job is scheduled, not yet due
([Report closure](#report-closure-and-the-commissioners-hold-issues-220-642)).

## Job briefings live beside the job row (migration 42)

`job_briefings (job_id TEXT PRIMARY KEY REFERENCES jobs(id), briefing TEXT NOT
NULL)` holds each job's briefing. A job with no row has no briefing. The text
used to be `jobs.briefing`; because six columns were added after it, reading any
of them walked the briefing's overflow pages
(`docs/EVENT-LOOP-STALLS.md`). The migration copies every non-null value into
the new table and sets the column to NULL, in one transaction.

- `jobs.briefing` stays, always NULL: dropping it would rewrite every row again.
  Two triggers refuse text written into it, so an older process still running
  against the ledger, or a mistake in new code, fails loudly instead of storing
  text that nothing reads.
- `getJobWithBriefing`, `listJobsWithBriefings` and `listLegacyDeliveredJobs`
  join the side table; `addJob` and `setJobBriefing` write it in the job row's
  transaction. On a ledger opened on an older migration prefix the same calls
  use the column.
- The migration runs no `VACUUM`. The database file grows by about the size of
  the briefings, and the pages they freed are reused by later writes.

**Rolling back.** A build without migration 42 refuses this ledger when it opens
it (`ledger schema version 42 is applied but unknown to this build`), so it does
not start. A build that has the [copy before a migration](#copy-before-a-migration)
took one before migrating; [go back](#going-back-to-the-previous-build) with it,
and everything recorded since the copy is lost. An update from a build without
it to a build with it is copied too, since the newer build takes the copy.
Otherwise fix forward.

The check runs only when a build opens the ledger:

- do not run a newer build's `report-backfill --apply`, or a second service,
  against a data directory an older service is still running on. Either one
  migrates under it (a second service migrates before it finds the port taken),
  and the older process then reads every briefing as empty until it restarts.
  The copy taken first is consistent and holds the older schema, but what the
  older process writes after it lands only in the migrated ledger, so going
  back with that copy loses those writes.
  `gru update` and `gru roll` do not do this: they build, then restart;
- `report-backfill` without `--apply` opens the ledger read-only and skips the
  check. An older build's dry run against a migrated ledger sees every briefing
  as empty and lists those lanes for the owner. It writes nothing.

## A job's own verify scopes (migration 43)

Migration 43 (`job-verify-scopes`) adds `job_verify_scopes (job_id, scope,
revision, declared_at, command_sha256, command_bytes, lint, command)`, keyed by
`(job_id, scope, revision)`. Each row is one declaration of one of a job's own
verify scopes (#665, [WORKTREES.md](WORKTREES.md#a-jobs-own-verify-scopes)); the
highest revision of a name is its current command, and the earlier ones stay
for the job's reviewers. Each declaration is also a
`verification.scope-declared` event with the command's digest and length. The
table is additive: no existing table changes.

- `getJobVerifyScope` reads the current row of one name through the key's
  index, and `jobVerifyScopeNames` reads the names alone, which that index
  covers. `POST /api/verify` reads the current row of the scope it was asked
  for (also when the manifest declares the name, to refuse a shadowed one) and,
  when that misses, the names. It never reads the job's events.
  `listJobVerifyScopes` reads the current row of each of that one job's names
  (the worker's verification policy at a session spawn, the read route).
- `jobVerifyScopesView` is what a reviewer's block reads: the current rows, the
  completed runs of those names on the head under review counted per scope and
  recorded `job_scope_revision` in one grouped query (clean passes, failures,
  dirty-tree runs, the newest run of each group; SQLite extracts the fields, so
  no payload is copied into the process), and the earlier revisions those runs
  recorded, read by key.
- `declareJobVerifyScope` holds the name and command rules for every caller,
  refuses a finished or parked job, and caps names (64), revisions per name
  (16), declarations per job (128) and command bytes per job (512 KiB). The
  route adds the rules that need the caller: its lane token, checked first,
  and no clash with the lane's manifest. The `lint` column holds counts per
  check and the checks not run, never finding text. `command` is the last
  column, so a long command's overflow pages are walked only by a read of it.
- A command with a literal that reads as a credential is refused at
  registration, so this table holds none (#534's rule for the ledger's command
  lines), at the top level or inside a `$(…)`, backtick span or `${…}` word;
  a variable or command substitution that supplies one at run time is not a
  literal.

**Rolling back.** A build without migration 43 refuses this ledger when it opens
it (`ledger schema version 43 is applied but unknown to this build`), so it does
not start. As with migration 42 above, the build that migrates takes the
[copy before a migration](#copy-before-a-migration) first; [go
back](#going-back-to-the-previous-build) with it (everything recorded since the
copy is lost), or fix forward.

## A held pipeline correction can be replaced once (migration 44)

Migration 44 (`pipeline-held-correction-supersession`) is additive. It adds two
nullable columns to `pipeline_entries` and two tables
([PIPELINE.md](./PIPELINE.md#guarded-replacement-on-a-held-entry)):

- `hold_witness`: a random identity for the entry's current hold, written by
  every hold (at enqueue or later) and cleared by a hold release or a cancel.
  The migration gives every entry already held a witness. A replacement must
  name it, so a hold released and set again in between makes the request stale.
- `protected_claim_token`: the admission claim's capability for a superseded
  entry. The pipeline writes it with the claim and clears it when the claim is
  released; it is never read back through any route or event.
- `pipeline_correction_supersessions`, one row per entry at most: the original
  correction and its version and attaching actor, the complete replacement and
  its version, the hold witness, the operator and the time. The entry's
  `correction` column holds the replacement, which is the one its dispatch
  carries.
- `pipeline_protected_admissions`, one row per superseded entry that created its
  job: the job, the claim token, the correction version, repository path,
  briefing hash and the id of the job's first amendment, written in the job's
  creating transaction. Boot and live recovery adopt a superseded entry's job
  only when this proof matches the live claim.

**Rolling back.** A build without migration 44 refuses this ledger when it opens
it (`ledger schema version 44 is applied but unknown to this build`), so it does
not start. The build that migrates takes the
[copy before a migration](#copy-before-a-migration) first; [go
back](#going-back-to-the-previous-build) with it (everything recorded since the
copy is lost), or fix forward.

## Plans, the Blueprint and the question deck (migration 45)

Migration 45 (`plans`) is additive. It creates three tables for the Plan room
([PLAN-ROOM.md](./PLAN-ROOM.md)):

- `plans (id, name, repo, status, blueprint_revision, created_at, updated_at)`:
  one row per plan. `repo` is a managed repository's name or null.
  `blueprint_revision` is 0 until the first Blueprint is written.
- `plan_blueprints (plan_id, revision, created_at, body)`: every revision of a
  plan's Blueprint, append-only, keyed by `(plan_id, revision)`.
- `plan_questions (plan_id, key, seq, status, card_revision, asked_at,
  answered_at, parked_at, note, answer, card)`: the deck. `(plan_id, key)` is
  the card's identity, `seq` its asking order, `card_revision` the count of
  its wordings. `card` and `answer` are JSON.

The status columns have no `CHECK`, so a later state needs no table rebuild.
The row mappers in `src/ledger/plans.ts` refuse a status they do not know, so
a new state still ships with its own migration: an older build must refuse
the ledger at boot, not fail on the first row it cannot read.

**Rolling back.** A build without migration 45 refuses this ledger when it opens
it (`ledger schema version 45 is applied but unknown to this build`), so it does
not start. The build that migrates takes the
[copy before a migration](#copy-before-a-migration) first; [go
back](#going-back-to-the-previous-build) with it (everything recorded since the
copy is lost), or fix forward.

## The planner's conversation (migration 46)

Migration 46 (`plan-messages`) is additive ([PLAN-ROOM.md](./PLAN-ROOM.md)):

- `plan_messages (id, plan_id, author, question_key, created_at, delivered_at,
  body)`: one row per message of a plan's conversation, in id order, with an
  index on `(plan_id, id)`. `delivered_at` is set on an owner message when a
  planner turn that read it replied; until then the message is owed to her.
- `plan_questions.answered_by`: who recorded an answer, `owner` or `planner`.
  A row answered before this migration has none and reads as `owner`.

**Rolling back.** A build without migration 46 refuses this ledger when it opens
it (`ledger schema version 46 is applied but unknown to this build`), so it does
not start. The build that migrates takes the
[copy before a migration](#copy-before-a-migration) first; [go
back](#going-back-to-the-previous-build) with it (everything recorded since the
copy is lost), or fix forward.

## The Blueprint document and the owner's marks (migration 47)

Migration 47 (`plan-blueprint-documents`) is additive
([PLAN-ROOM.md](./PLAN-ROOM.md#the-blueprint)):

- `plan_blueprints.format`: `1` for a Markdown revision (every row written
  before this migration, by the column's default) and `2` for a JSON
  document, which `body` then holds. The row mapper refuses a format it does
  not know, so a later format ships with its own migration.
- `plan_marks (plan_id, kind, key, marked_at, text)`, keyed by `(plan_id,
  kind, key)`: the owner's kept assumptions (`kept`) and starred parked ideas
  (`starred`), outside the revisions. `text` is the assumption's or idea's
  words when it was marked. A Blueprint write deletes a keep whose words it
  changed or removed, in the same transaction.
- `plan_messages.about`: JSON naming the step or assumption, and the
  revision, an owner message was sent from; null otherwise.
- `plans.planner_read`: JSON, what the plan's newest planner turn read of
  it (`{turn, answers, kept, starred, running}`: every answered card's
  answer and note by key, the kept assumptions' and starred ideas' words),
  taken when the turn began; each of her own reads (`?for=planner`)
  replaces its answers (the keeps and stars stay as the turn began), and the
  answers she records herself after it are added.
  `running` is true until GC sees the turn end, well or not.
  `plans.planner_dealt` is the same, without `running`, for the newest turn
  that ended well, copied when its reply is recorded; the next turn's
  message lists what differs from it. Both are null before the plan's first
  turn; a plan phase 1 served is treated as having dealt with the cards
  answered by the time the owner wrote the newest delivered message.
- `plan_blueprints.knew`: JSON, what a document revision's writer knew of
  the answers (`{turn, answers}`), from `planner_read` while its turn runs
  (or the answers as they stood, `turn` null, for a write outside a running
  turn). Sending the same
  document again refreshes it in place. The plan's view compares each
  answered card with it (`changedSinceBlueprint`). Markdown rows have none.

**Rolling back.** A build without migration 47 refuses this ledger when it opens
it (`ledger schema version 47 is applied but unknown to this build`), so it does
not start. The build that migrates takes the
[copy before a migration](#copy-before-a-migration) first; [go
back](#going-back-to-the-previous-build) with it (everything recorded since the
copy is lost), or fix forward.

## Gru's How it works drawings (migration 50)

Migration 50 (`explainers`) adds one table
([EXPLAINERS.md](./EXPLAINERS.md)):

- `explainers (id, title, asked, sources, flow, created_at)`, keyed by `id`
  (`exp-` and twelve lowercase hex digits, made by GC). `sources` and `flow`
  are JSON; `asked` is the owner's question or null. A row is never
  updated: a correction is a new drawing with a new id.
  `LedgerApi.recordExplainer` parses the body before it writes and
  `getExplainer` parses the row again on every read, so a row that no longer
  parses is thrown by name, never served half-read.

**Rolling back.** A build without migration 50 refuses this ledger when it
opens it, as for every migration; take the
[copy before a migration](#copy-before-a-migration) back, or fix forward.

## A pipeline entry's task profile (migration 51)

Migration 51 (`pipeline-entry-profile`) adds the nullable
`pipeline_entries.profile`: the game task profile an entry named at enqueue
(#799), which admission passes to dispatch
([PIPELINE.md](./PIPELINE.md#task-profiles)). A row written before the
migration, and an entry that named none, read null. The entry stores only the
name: dispatch resolves its runtime, model and thinking level at admission
and records them as the job's `job.task-profile` event, the one record of the
assignment that resume, retry, fix directives and restarts reuse.

**Rolling back.** A build without migration 51 refuses this ledger when it
opens it, as for every migration; take the
[copy before a migration](#copy-before-a-migration) back, or fix forward.

# Operations

Running Gru Command on your machine: service management, the emergency
console, supervision, forensics, and backups & restore. Operator-facing
companion to [SUPERVISION.md](./SUPERVISION.md) (the supervision +
service-install internals), [CONFIG.md](./CONFIG.md) (the config
schema), [CHAT.md](./CHAT.md) (the chat contract), and
[YIELD-REPORT.md](./YIELD-REPORT.md) (the GH-214 cost/yield telemetry).

## Where everything lives

| Path | Contents |
|---|---|
| `<data_dir>/config.toml` | instance configuration (default `~/.gru-command/`) |
| `<data_dir>/logs/service.log` | structured JSON-lines service log (rotated, 10 MB × 5) |
| `<data_dir>/sessions/` | append-only agent transcripts (jsonl), locks, hourly backups |
| `<data_dir>/chat/` | chat frame log (`gru.frames.jsonl`) + the Gru session pointer |
| `<data_dir>/uploads/` | attach-flow storage home: materialized clipboard/phone content (SPEC ruling 19). 0700, hardened at every boot and on every write; 8 MiB per file (413 beyond), capped at 1 000 files (507 beyond). Allocation is serialized across service processes; names are UTF-8 byte-bounded and never overwrite. Prune manually — nothing deletes user material on its own |
| `<data_dir>/ledger/ledger.db` | the SQLite record of record (jobs, rounds, agents, events, notifications) |
| workspace root | shared project directory (default `~/code`); `managed_repos` in `config.toml` explicitly selects managed children — never instance state |

The workspace root may contain unrelated repositories. An absent or empty
`managed_repos` list means none; discovery never enrolls siblings. To add
repositories after installation, edit the exact direct-child names in
`<data_dir>/config.toml`, keep unrelated settings intact, and restart the
service through its normal OS service lifecycle. The running process does not
hot-reload the list. See [CONFIG.md](./CONFIG.md#managed-repositories).

`/health` declares the live values: workspace root, data dir, session
path, version, install id (the identity fingerprint), and the 3-signal
liveness (see below).

## Service management

The OS service manager is the SERVICE's out-of-band watcher (SPEC ruling
5) — crash → restart, clean stop stays down. One mechanism everywhere:
`install.sh`.

```bash
./install.sh              # full setup (deps + build → wizard)
./install.sh --service    # register + start the service (launchd/systemd), refresh gru
./install.sh --print      # render the platform unit; change nothing
./install.sh --uninstall  # stop the service and remove the unit (and the gru launcher)
./install.sh --stop       # stop the owned service (down until --start, a reboot or next login)
./install.sh --start      # start it
./install.sh --restart    # restart it now (turns in flight resume through boot recovery)
```

Install and update also write the `gru` launcher to `~/.local/bin` (or
`GRU_COMMAND_BIN_DIR`). It runs the deploy clone's CLI with the same pinned
Node as the unit, from any directory, and the installer never replaces a
`gru` there that it did not write:

```bash
gru update                # install.sh --update from anywhere
gru restart [--now]       # graceful by default: drain, relaunch the installed build, verify
gru stop | gru start      # install.sh --stop / --start
gru status [--json]       # running vs installed build, drift from main; exit 1 when down
gru logs [-f] [-n N]      # the service log
gru roll                  # self-roll: pull + rebuild + relaunch + verify
gru version               # installed version + build SHA (offline; --json)
gru reset                 # service stopped: remove GC lanes, empty the data dir, keep config.toml
```

`gru restart` is the self-roll in restart mode: no pull and no build, the
same bounded drain (`[roll] drain_timeout_ms`, default 15 minutes; new
turns are not held back, so a busy fleet may wait the whole bound), then
the relaunch and the `/health` check. Use it to apply `config.toml` edits.
`gru restart --now` restarts through the service manager at once; boot
recovery resumes the turns it cut.

`gru update` runs the deploy clone's `install.sh --update` from that
checkout, on your shell's Node.js as running it yourself would (a Node
upgrade is picked up, and the unit and launcher move to it). A shell with
no `node`, or one older than 22.19, falls back to the Node.js `gru` runs
on.

From inside the service (an agent's shell), `gru stop` and
`gru restart --now` refuse, because the service manager would end them with
the service. Use `gru restart --detach` or `gru roll --detach` there:
`--detach` follows the roll through preflight (a refused roll still fails,
loud) and returns once the drain begins. `gru update` from inside already
hands off to `gru roll --detach`. Waiting longer is pointless there: the
drain counts the calling session's own turn, and the relaunch ends that
shell with the service before any verification.

The CLI reads the instance's `config.toml` to reach the service, so an edit
to `[server]` host/port or `[auth]` token is applied with `gru restart
--now` from a terminal. The service cannot apply it from inside, and that
restart cuts the turns in flight.

**Noticing a release.** The board's `deploy` check is the operator-facing
update signal. Every 5 minutes the service reads `origin/main` and the
newest stable `vX.Y.Z` reachable from it: a build older than that release
renders the tag with an `UPDATE AVAILABLE` flag (this state wins over the
commit count); otherwise a build behind main renders `N behind` with a
`RESTART PENDING` flag. A release on another ref is never advertised —
pulling main could not deliver it — and is named in `checkError` instead.
The check starts from the revision stamped into `dist/build-rev.json` at
build time (never the live `git HEAD`), falls back to the last fetched
refs when origin is unreachable (the fallback is named once; a count that
could not be proven shows the full error), and reports `unknown` rather
than guessing. `gru version` prints the version stamped at build
time plus the build SHA, with no config read and no network.

The service can also roll **itself** — `gru roll` (CLI) or
`POST /api/roll` (pairing-token guarded) pulls and rebuilds the deploy
clone while the old process keeps serving, drains in-flight review
rounds and agent turns (bounded), writes the swap marker, exits 75 so
the service manager relaunches the unit, and verifies the new build SHA
on `/health` before the CLI exits 0. `install.sh --update` delegates to
this path when it detects it is running inside the managed service (an
agent-owned shell), where `launchctl unload`/`load` would kill the
updater before it could reload the unit. Design, phases, drain bounds,
and rollback safety: [FLOW.md](./FLOW.md#self-roll-the-service-deploys-itself).

The board's **Update Now** button runs the same update from the browser. It
appears on the deploy reading whenever that reading flags (a newer
release, or the build is behind main). One press is a self-roll with
`now: true`: the service pulls and rebuilds while it keeps serving, then
restarts at once, without the drain wait, as `gru update` from a terminal
does. Turns still running are cut, and boot recovery resumes them. The
deploy reading shows each step, and the page reloads into the new board
when the relaunched service reports the update done. A refusal (a dirty
deploy clone, a failed build) shows its reason there (on a phone the
reason wraps and the button stays in view), and the old build keeps
serving. A click counts only once the button has held still for 600ms:
a double-click on "details" beside it, which moves it under the pointer,
presses nothing; Enter on the focused button counts at once. A self-roll cannot rewrite the service unit, so an update
whose commits change `install/launchd` or `install/systemd` is refused
before anything is pulled, with a note to run `gru update` in a terminal.
That refusal applies to `gru roll`, `POST /api/roll` and a `gru update` run
inside the service (by a minion, say) too.

Every update path ends by starting the new build, and that start is when
new shipped defaults reach an existing `config.toml`: only settings you
never changed, with the previous file kept beside it, and the board lists
what changed. New settings the file does not have yet are added as
comments, which change nothing
([CONFIG.md](./CONFIG.md#new-settings-for-existing-installs)). Updating
never rewrites the rest of the file. See
[CONFIG.md](./CONFIG.md#new-defaults-for-existing-installs).

That start is also when an update migrates the ledger, and a build refuses a
ledger migrated past what it knows: once the new build has migrated it, the
previous build does not start on it. So before the first migration runs, the
service copies the ledger beside itself
(`<data_dir>/ledger/ledger.db.before-migration-<from>-to-<to>-<time>`) and
logs where. When the copy cannot be made (no space, no permission) that start
migrates nothing and the service does not start; `gru logs` names what failed,
how much space the copy needs and which of GC's own copies hold space. A
migration that fails is logged there too, with the copy's path. To go back to
the previous build: `gru stop`, put the copy in place of the ledger, move the
deploy clone's `main` back to the previous commit (`git reset --hard`, not
`git checkout`, which would leave every later update failing) and build it,
`gru start` (the exact steps:
[LEDGER.md](./LEDGER.md#going-back-to-the-previous-build)). When an update
completes, the copies for the two builds before it are kept;
`[ledger] copy_before_migration = false` turns the copy off.

macOS (launchd):

```bash
launchctl list | grep gru-command          # status (or: gru status)
launchctl kickstart -k gui/$(id -u)/com.gru-command.service   # restart now (or: gru restart --now)
tail -f ~/.gru-command/logs/service.log    # the structured stream (or: gru logs -f)
```

The unit runs the service as launchd's `Interactive` class, the way apps and
terminals run (#705). launchd's `Standard` class, which the unit used before,
is throttled by macOS. What it costs: builds and tests that minions run now
compete with your apps as equals, as they would when started from a
terminal. The boot log line `service process class` names the class the
running service has; an install made before #705 gets the new unit from
`gru update` run in a terminal once (the board's Update Now, `gru roll` and
a `gru update` run inside the service refuse an update that changes the
unit). Near an empty battery every program on the Mac slows down, and the
service can still freeze for a while: plugging in the charger is the only
sure remedy. See
[EVENT-LOOP-STALLS.md](./EVENT-LOOP-STALLS.md#705-what-the-process-waits-for).

Linux (systemd user unit):

```bash
systemctl --user status gru-command      # (or: gru status)
systemctl --user restart gru-command     # restart now (or: gru restart --now)
journalctl --user -u gru-command -f        # systemd's capture mirror (or: gru logs -f)
loginctl enable-linger $USER               # keep it running when logged out
```

Without the OS service: `npm start` (or `node dist/main.js`) in the
repo. Sessions resume from disk on every start (SPEC ruling 12).

## Port-squat prevention (owner incident 2026-09-23)

macOS lets a specific bind (`127.0.0.1:7665`) coexist with a wildcard bind
(`0.0.0.0:7665`), so a stray service can sit on the loopback address while
the real instance serves the LAN — loopback clients then hit the squatter
(`503 not_configured`) for as long as nobody notices. Three durable
defenses, each with its own loud failure:

- **Worktree-spawned services never bind the instance port.** A service
  started from a linked git worktree (or with
  `GRU_COMMAND_WORKTREE_CONTEXT=1`) must use an ephemeral port
  (`port = 0`) or an explicit `GRU_SERVICE_PORT=<high port>` handoff;
  anything else refuses at boot, named. The test/e2e harness does exactly
  this for every service it spawns.
- **The roll preflight checks listener ownership.** If any pid other than
  the service itself listens on the instance port, `gru roll` and
  `gru restart` (and `POST /api/roll`) fail in preflight with an
  action-required notification; the old service keeps serving. The `gru` follow-up
  trusts `/health` only when the listener pid is the process that adopted
  the roll — a squatter answering 200 is never read as success.
- **Boot checks the listener pid.** A service that binds but finds a
  foreign listener on its port logs the squatter pid + command, posts an
  owner-only `port-squat` notice (it clears on a later successful bind),
  and exits — never a silent loopback 503.

## Supervision and the crash-loop breaker

The in-process supervisor watches every hosted agent (liveness = runtime
events OR session-file growth OR a live open tool; a hung turn climbs a
restart ladder with resume — the conversation survives, and the
interrupted prompt is re-delivered or the lane is escalated as
recoverable). Sleep/wake gaps grant a fresh silence window instead of
restarting. ≥ 3 restarts inside 10 minutes trips the **crash-loop
breaker**: the agent is stopped and an action-required machine alert wakes
Gru; **Gru's guarded disposition on that alert re-arms** supervision (an
operator using the lane's slot does too) — the owner is never asked to
ack. A service restart also clears an open breaker — the resolution record
is durable, the breaker state is not.

Knobs (`[supervision]` in `config.toml`): `turn_silence_ms` (default 15
min), `restart_window_ms` / `max_restarts` / `restart_backoff_ms`, and
`enabled`. The full policy: [SUPERVISION.md](./SUPERVISION.md);
`/health` carries the live per-agent supervision state.

## Frozen thread pool: the service restarts itself

Node's background thread pool can stop returning work (seen on macOS with
Node 22.22.0: the pool threads sit idle, yet no `fs.promises` call or DNS
lookup comes back). The event loop is healthy, so `/health` and the board
answer while nothing starts or finishes: repository observation goes
stale, in-process model calls time out, a new job waits on the disk floor
read. Only a new process clears it.

The cause is a macOS kernel fault, open upstream as
[libuv/libuv#5280](https://github.com/libuv/libuv/issues/5280) (Apple
FB25289447). No Node or libuv release fixes it (libuv 1.53.0 included).
The pool's threads wait on one condition variable, and macOS numbers each
wait with a 32-bit sequence. When work arrives one job at a time, as in
GC's sequential disk-usage walk, the kernel keeps waking the same thread
and the others stay asleep. Once one of them is 2^23 waits behind (half
the sequence range), no signal wakes any thread again.

The prevention runs on macOS only: every 15 seconds the service hands the
pool one short job per thread at once (a 20,000-round PBKDF2, about 2 ms
each), so every thread wakes and parks again with a fresh sequence. Boot
logs `thread pool rotation started`. A batch is skipped while any job of
the last one is still out.

A watchdog hands the pool one no-op job and looks at it once a minute.
Fifteen looks in a row that find the same job pending (about 15 minutes;
looks, not clock time, so a machine that slept adds one) log `thread pool
frozen: a no-op job never came back`, and the service restarts itself
with the `gru restart` roll and no drain (`requestedBy` `freeze-watchdog`
in the roll record). It relaunches the build on disk, as `gru restart`
does. Work in flight is cut, because nothing finishes while frozen; boot
recovery resumes it. The next boot posts one board note,
`service.freeze-restart`.

The frozen-pool log line and the restart reason say what the pool did
with the watchdog's job. The pool thread writes the job's random bytes
straight into a buffer the main thread reads, so the reading needs no
answer from the pool:

- `job_ran: false` ("the check job was never started"): the job is still
  queued and every thread is asleep. This is the macOS fault above; the
  rotation did not prevent it.
- `job_ran: true` ("the check job ran but its result never came back"):
  the threads work, but finished work never reaches the event loop. This
  is a different fault; keep the log and the thread capture.

`process.exit` joins the pool threads and never returns while one is
stuck, so no exit goes through it while the watchdog's job is unanswered:
the self-restart, a fatal error, and a `gru restart` or a stop asked for
during a freeze all end the process with SIGKILL once the shutdown record
is written. launchd and systemd relaunch a unit that died that way,
unless the stop came through them. A pool that froze less than a minute
before such an exit is not seen, and that exit can still hang; `gru
restart --now` ends it.

A self-restart is refused within an hour of the boot that followed the
last one. A roll the service runs itself in between (`gru restart`, `gru
roll`, the board's Update Now) replaces the roll record and lifts that
hold; `gru update` and `gru restart --now` do not write the record, so
the hour keeps counting through them. The owner gets the `service-freeze-unrecovered` notice in FOR
YOU instead, with the command to run (`gru restart --now`), when:

- the pool froze again inside that hour;
- the roll refused (an incomplete build, a foreign listener on the port);
- another roll was already running and had still not relaunched the
  service at the next report;
- `[roll] restart_on_freeze = false`.

The notice shows the newest reason and clears at the next boot. While
the pool stays frozen the decision is taken again every 15 looks, so a
restart that was held back or refused is tried again.

## Emergency console

To talk to the Gru brain directly with a runtime CLI (pi or claude):

1. **Stop the service first** (`gru stop`, or `./install.sh --stop`). The stop
   releases every session lock — single-writer is preserved BY the stop,
   never raced.
2. Find the newest session file: `/health` declares the session path
   (`<data_dir>/sessions/…`); transcripts are append-only jsonl.
   - pi-hosted sessions: resume with the `pi` CLI in the same
     workspace.
   - claude-hosted sessions: `claude --resume <session-uuid>` (the uuid
     is the transcript filename's suffix) in the workspace root.
3. Edit/inspect as needed. The product transcript is the forensic
   record, not the console's input — for claude, the CLI reads its own
   store; the emergency edit applies to pi-style session files.
4. Restart the service (`gru start`). **Boot growth detection** (SPEC ruling 12)
   re-scans every session file: anything that grew, shrank, or vanished
   while you were in there is reported via `/health`
   (`liveness.signals.session_growth`) and a warn log line — an
   emergency-console edit never passes silently.

## Forensics

- **Sessions** — append-only jsonl under `<data_dir>/sessions/`, in
  standard patterns (`sessions/<role>/--<dashed-cwd>--<hash8>/…`); the
  active file holds an exclusive lock with a pid + heartbeat sidecar.
  This is the ground truth of what every agent said and did.
- **Shutdown record** — `sessions/store-shutdown-checkpoint.json` names the
  process that began a shutdown, every teardown stage it entered, and the
  terminal entry its own process wrote: `complete`, `failed`, a forced exit,
  or a fatal exit naming the error the crash-forensics handler caught (written
  before that process exits, when the record is writable). A fatal exit during
  ordinary operation — before any shutdown checkpoint — opens a minimal record
  at stage `fatal-exit` so the crash is durable and the next boot reports it.
  A fatal exit whose record write fails leaves no terminal entry. During a
  shutdown the record stays readable at its last stage, so the next boot
  reports that unfinished shutdown; during ordinary operation there is no
  record of that crash at all. Either way the human-readable fatal line in
  `logs/service.log` names the cause. A record with no terminal entry means the
  process did not finish its shutdown through its own seam — it was killed
  outright (SIGKILL, OOM, a kill no handler ran for) or it is still shutting
  down (a normal service-manager `SIGTERM` goes through the seam and does
  write one; a guard-forced exit writes `forced`). When the recorded pid is
  positively gone, or the record names another host,
  the next boot says so in one log line and one durable service event —
  `service.shutdown-unfinished`, or `service.shutdown-fatal` when the terminal
  entry names a fatal error — naming the predecessor's pid, host and last
  recorded stage (and the failure, for a fatal end), then marks the record
  reported so one predecessor is not blamed twice. A live pid belongs to a
  shutdown still in progress: the boot does not report it, and the record is
  CARRIED FORWARD to `sessions/store-shutdown-deferred.json` — the next boot
  that can prove the pid gone reports it (the local pid is the proof: a reused
  pid held by an unrelated live process defers the report the same way). An
  absent, earlier-release or unparseable (this release's) record is logged at
  debug only, never auto-reported, and never blocks a start. A boot whose
  durable event cannot be recorded leaves the record unmarked so a later boot
  retries it; a graceful shutdown also re-reports it first. Whatever replaces
  the main record — a shutdown, or a fatal exit during ordinary operation —
  first carries forward a record that still owes a report, and brings a copy it
  already carried up to date, so a predecessor that finished is not reported
  as unfinished from an older copy. A record is lost only if that carry fails
  too, which is logged. The report is at least once: if the event is recorded
  but its marker cannot be written anywhere, a later boot records it again. A
  `complete` or `failed` terminal entry is a decision: that shutdown reached
  its own end and its own log line (or the crash line) is the record; it is
  never re-reported here. The record carries a monotonic `generation` claimed
  under the store's cross-process coordination lock — not a wall clock — so
  two shutdowns that begin in the same millisecond (or across a backwards
  clock step) still get distinct, ordered generations. Exactly one writer owns
  the file at a time: the writer with the highest generation may take it over
  (logged when the record it replaces has no terminal entry, so an ordinary
  restart over a finished record says nothing); a writer with an equal or lower
  generation is refused by name and logged, and an older, still-draining
  writer's terminal entry goes to the carried-forward index (which the next
  boot settles silently when that shutdown completed). A terminal entry that
  cannot be written is tried once more before the process exits; one that never
  reached the disk is not treated as written. The carried-forward index's own
  writes are serialised by the same kind of coordination lock, so one process
  never overwrites another's entry; a write that finds the index busy is
  refused and logged rather than waiting. Both files are written to a staging
  name and renamed into place, so a killed process leaves the old or the new
  record, never half of one. They are not synced to disk: after a power cut a
  record may be old or unreadable, and an unreadable one never blocks a start.
- **Service log** — `logs/service.log`, one JSON object per line (boot,
  requests, lifecycle, supervision actions). Rotated at 10 MB, 5 shards
  kept.
- **Ledger** — `ledger/ledger.db` (SQLite, WAL): jobs, review rounds,
  agents, the append-only events table, and the notification log. The
  board is a projection of it; nothing shown is computed per-snapshot.
  Inspect read-only while running (`sqlite3 file:…?mode=ro`), or after
  a stop. Schema + migration rules: [LEDGER.md](./LEDGER.md).
- **Chat history** — `chat/gru.frames.jsonl`, seq-consecutive frames;
  `chat/gru-session.json` atomically selects the active native session, the
  runtime that wrote it, epoch, and replay floor. New chat advances that
  boundary without deleting historical frames or native transcripts. A
  pointer recorded under a different runtime is not resumable: the chat
  mints a fresh session and says so in one durable notice. Reconnect replay
  spans rotation shards (8 MB × 3). A corrupt log
  refuses boot — history is never silently truncated
  ([CHAT.md](./CHAT.md)).
- **Worktree lanes** — job worktrees under `<data_dir>/worktrees/`,
  preserved deliverables under `<data_dir>/worktree-preserves/`; the
  ledger is the authoritative map job → worktree → branch → processes
  ([WORKTREES.md](./WORKTREES.md)).

## Parking a job (explicit owner hold)

Parking (`POST /api/jobs/:id/status` with `{"status":"parked"}`) is an
explicit owner hold. It is an administrative state, not proof that a
producer stopped, so the service answers the two facts separately.

- **The hold refuses new work.** Initial dispatch already refuses a parked
  lane; a fresh child worker is refused (`409 job_held`) and a new
  verification is refused with `409 job_held` (`verification.refused` is
  recorded); a duplicate `request_id` still attaches or replays.
  Review handoffs already require a working/delivered/in-review
  status and are revoked by parking.
- **Live producers are physically stopped.** The service disposes every
  runtime handle bound to the job, cancels tracked child workers and
  supersedes live review rounds. It writes `job.execution-stop` with
  `state: "stopped"` only when every target has positive cessation
  evidence (the adapter's own observation, a terminal child result, a
  confirmed review supersession) **and at least one target was actually
  proven**. A review confirmation counts only when it proves something: a
  superseded round, or the job-level fallback receipt written after the
  start of the current hold (the later of the lane's newest `job.status`
  park and its prior stop event; only a lane with no park event at all
  fences against the pass's own `requested` write). A receipt written by an
  interrupted pass of the same hold still proves it — the boot re-proof
  honours it. A receipt from before the hold — the writer gate, an accepted
  material amendment — proves nothing about it. The vacuous
  `confirmed: true` a lane with no review operation receives proves
  nothing and is neither a target nor a residue.
- **Registry absence is not cessation.** An empty target set — nothing
  spawned, everything already disposed, or rows a restart settled — never
  yields `state: "stopped"`. The pass records `unproven` and names the
  residue: `parked before stop events existed; registry absence is not
  evidence` for a lane with no `job.execution-stop` history at all, or
  `no stop target exists — registry absence is not evidence of cessation`
  otherwise. The first sentence names the record condition — there is no
  stop history for this lane, which includes a lane's first stop — and not
  a claim about when the feature shipped. A lane with no live producer can
  still be held: resuming or closing the job lifts the hold, and the
  same write settles the notice and its incident.
- **A scheduled verification is cancelled, not left to chance.** A job's
  in-flight verification is a producer like any other (issue #559): when the
  job stops, the pass asks the verification scheduler to end it — a queued
  wait is dropped, a run still readying its lane never spawns, and a running
  one gets SIGTERM to its whole process group, then SIGKILL after the
  cancel's own short grace (a second, not the run-timeout grace). The cancel
  — TERM grace, SIGKILL and the group-absence proof together — is bounded
  under the shutdown join, so the cancel is never still running underneath a
  disposed scheduler (the rest of the pass, review supersession, is not
  bounded).
  The verdict is evidence, never intent: the run counts as stopped only when
  `kill(-pgid, 0)` shows no member of that group left, so a TERM-resistant
  descendant is killed and a group that survives the bound keeps the stop
  `unproven` — with the scheduler's own reason (the live group it observed)
  as the residue text; the run's own drain is never the proof, so a killed
  group whose shell has not finished reaping still counts as stopped. A run
  this process does not own (a holder an earlier process minted, or a slot no
  in-flight attempt backs) is never signalled: it is reported `unproven`
  with that reason, never as a live group this process claimed to see. A
  proven-gone cancel is itself a proven stop target, so a lane whose only
  live producer was its verification still reaches `stopped` — and the
  proof is the `verification.cancelled` row, not the pass that wrote it, so
  the next pass (the boot re-proof) reads it back instead of concluding that
  registry absence proves nothing. The run is recorded once as
  `verification.cancelled` — never as `verification.completed`, because a
  cancelled run is not evidence that the suite passed — and never as a
  shutdown `verification.no-start`.
- **An unproven stop is named, never fabricated.** A failed dispose, a
  ledger open turn the runtime no longer holds, an unsettled verification
  run or an in-flight producer admission leaves `state: "unproven"` with the
  exact residue in the event, and opens one `needs-owner`
  `job-stop-unproven:<jobId>` incident (reused across boot re-proofs and
  resolved when a later pass proves the stop). A verification that could not
  be proven gone keeps the scheduler's own residue text — a named live
  process group, or a holder this process holds no signal for — and the run
  stays unsettled, so the lane stays held.
- **Residue that settles is read again, without a restart (#810).** A
  disposed worker's turn holds its admission until its owner has unwound, so
  the pass waits up to 2 s for the job's admissions to be released before it
  reads them, then stops any worker that reached the runtime meanwhile. An
  admission that outlives the wait is residue, named once however many nested
  reservations it has. When it is released, when a verification ends or when a
  review stop is confirmed late, a new pass (`by: "service:residue-settled"`)
  proves the lane again: it settles the incident, or corrects the residue it
  names. That pass finds no worker left to stop, so it credits what an earlier
  pass of the same hold proved in the same process, unless that hold left any
  worker or child unproven. A restart drops the credit, because it also
  forgets the admissions. A verification the scheduler releases by age alone
  stays residue: its process was never proven gone. A job resumed and parked
  again while a pass runs gets a fresh pass: the running one answers only for
  the hold it started under.
- **Stopping is not closing.** The job stays parked until the owner moves it
  back to a working status. The stop record and the hold are separate rows,
  so a later reader can tell an administrative hold from a proven producer
  stop.
- **A restart re-proves the stop.** A crash between `requested` and the
  verdict, or an unproven residue, is retried at the next boot for lanes
  that are still parked; shutdown joins an in-flight pass (bounded) before
  the wave and runtime teardown it drives. A parked lane with no stop
  event at all (parked before stop events existed) is visited exactly
  once: the boot pass writes `requested` then `unproven`, preserves the
  park, and later boots re-prove the now-`unproven` lane the ordinary way.
  The owner incident clears when a later pass proves the stop, or in the
  same transaction as the status change when the job leaves `parked`
  (resumed, binned or closed).

## Administrative closeout of a parked PR-backed lane

When a parked lane's PR is confirmed CLOSED on the host (never merged),
GitHub is terminal but the ledger still holds the parked job: the generic
status write deliberately refuses `parked → done`. The supported closeout
is the guarded, audited operation below — it never fakes a
`working`/`in-review` hop, never infers a merge, and never rewrites
preservation evidence, directives/re-briefs, worktrees, rounds, agents or
children (`docs/LEDGER.md` has the record-level contract).

Preconditions (all enforced; every refusal is a loud no-effect failure):

- the job is `parked`, PR-owing, and registers exactly the requested PR url;
- the poll's own latest `github.branch-state` observation says the PR is
  CLOSED (`pr_open: false`) and NOT merged (`merged: false`) at the
  requested head — no observation, an open PR, a merge or a moved head is
  refused;
- no target-owned live work: live directive requests and pending re-brief
  markers (each named; settle, retire or have the owner abandon it first),
  spawning/streaming worker turns, non-terminal tracked child workers,
  pending/live review rounds or unsettled verification runs.

Request (pairing token in `Authorization: Bearer`):

```bash
curl -sS -X POST "http://127.0.0.1:<port>/api/jobs/<job-id>/closeout" \
  -H "Authorization: Bearer $GRU_TOKEN" -H 'content-type: application/json' \
  -d '{
    "expected_status": "parked",
    "expected_pr_url": "https://github.com/<owner>/<repo>/pull/<n>",
    "provider": {
      "provider": "github",
      "state": "closed",
      "merged": false,
      "head_sha": "<full PR head sha>",
      "closed_at": "<ISO-8601 UTC, optional>"
    },
    "reason": "<why this administrative closure is authorized>"
  }'
```

- `200` — the job is `done`; the response carries the job, the
  `job.admin-closeout` audit event (seq + payload) and `idempotent: false`.
  Re-sending the identical request returns the SAME event with
  `idempotent: true`; a changed request against the closed lane is refused.
- `409 closeout_refused` — a guard refused (`code` names it: `not-parked`,
  `not-pr-backed`, `not-pr-owing`, `target-mismatch`, `unconfirmed-pr`,
  `pr-open`, `pr-merged`, `stale-head`, `live-work`, `already-closed`);
  nothing changed.
- `400` malformed body · `401` missing/bad token · `404` unknown job. A
  wrong `expected_status` **value** is a 400 body error. A lane that has
  moved off `parked` (or was closed by another path) is refused by the
  first failing guard in order: `already-closed` for an already-done
  lane, then `not-pr-backed` / `not-pr-owing` / `target-mismatch`, then
  `not-parked`.

Read back with the idempotent replay plus `GET /api/board`: the job is
`done`, `prState` is `null` (never `open`), and the lane no longer appears
in PR/review work. The operation performs no other side effect — no worker
spawn, re-brief, review arm, verification launch, worktree release, PR
write or notification ACK.

## Binning a job (terminal discard)

When the owner/chief discards a lane that will never resume (superseded,
cancelled, obsolete), close it as **binned** — the terminal discarded
state, distinct from the resumable `parked` hold. Binning works from any
non-terminal status (`dispatched`, `working`, `delivered`, `in-review`,
`blocked`, `parked`); `merged`/`done` lanes refuse it, and a binned lane
can never move again (no resume, re-brief, amendment, directive or
review). The prior status and every historical event stay on the record;
applicable obligations close as `job-terminal` abandonment in the same
transaction — binning is a disposition, never a success or cleanup
claim.

Preconditions (Gru's shipped role teaches this same action; no new endpoint
or automatic binning — the write itself is the ordinary status surface):

- confirm the lane is genuinely discarded and will not be resumed;
- inspect live ownership first (`GET /api/board`, `/health`): binning
  does NOT stop a running worker, cancel a queue entry, release a
  worktree, delete artifacts or ack notifications. The status transaction
  refuses target-owned open worker turns, unfinished child workers,
  pending/live review rounds, unsettled verification runs, in-flight
  initial dispatch, directive or provider-recovery admission, live
  directive requests and pending re-brief markers (each named), with no
  status or event mutation. A historical claimed wait does not hold the
  lane after its runtime attempt settles. Stop live work through its own
  authorized surfaces first — the board keeps showing the live producer and
  the worktree stays on the record. A scheduled verification is one of those
  surfaces: `POST /api/verify/cancel {job_id, by, reason}` — the same
  per-job cancel the stop pass runs — ends the job's queued or running run.
  A run whose process group is PROVEN gone settles as
  `verification.cancelled`, so the bin's own live-work transaction no longer
  refuses over it; a cancel the service could not prove leaves that refusal
  standing — a bin never rides an unproven stop. The route refuses a lane
  that is neither being stopped (its latest stop pass is `requested` or
  `unproven`) nor in an active closeout: a working lane's run is that lane's
  own evidence, not the owner's to discard. A live directive or re-brief marker
  whose producer custody the service cannot establish is closed by the
  owner's abandonment, never by binning: for a directive request or a pending
  re-brief marker Gru proposes it with `POST /api/owner-approvals` and the
  owner's Approve on the card
  carries it out ([Owner approval of owner-reserved actions](./DIRECTIVE-RECOVERY.md#owner-approval-of-owner-reserved-actions)),
  which makes the terminal call (`by: "owner"`, `confirm_intent: true`; Gru
  never calls it) on the server; it refuses while any producer is known to
  run ([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#owner-abandonment-unknown-custody)). A `working` label alone is not proof of a live
  producer; idle `working` jobs remain bin-eligible.

Request (pairing token in `Authorization: Bearer`):

```bash
curl -sS -X POST "http://127.0.0.1:<port>/api/jobs/<job-id>/status" \
  -H "Authorization: Bearer $GRU_TOKEN" -H 'content-type: application/json' \
  -d '{"status":"binned"}'
```

- `200` — the job is `binned`; the ordinary `job.status` event records
  `<prior> → binned`. On the board, COLD is count-only by default:
  expand COLD (“Show records”), then the “Show N binned records”
  disclosure inside it reveals the discarded row.
- `400` — illegal transition (from `merged`/`done`, or any DIFFERENT
  status after `binned`), live-work refusal, or unknown status; nothing changed. Re-sending
  `{"status":"binned"}` to an already-binned lane is an idempotent
  200 no-op (the generic same-status write never mints a duplicate
  event) — a timed-out retry is safe.
- `401` missing/bad token · `404` unknown job.

A job whose only live request is a directive request that was deferred
before reaching its worker is closed out by the service itself (#523): the
same request retires the request (`by: "canceled-request-closeout"`), bins
the job, closes the debt, resolves the request's recovery card and completes
a durable intent, resuming after a crash or restart. Optional body fields:
`reason` (at most 500 characters, stored and appended to the retire reason)
and `by` (`gru` is kept, anything else is stored `unattributed`; `owner` is
never recorded). It adds `409 request_closeout_refused` /
`request_closeout_stopped` / `request_closeout_superseded` and
`400 invalid_reason`; every other job is unchanged except that a `reason`
longer than 500 characters is refused first, whatever the job
([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md#canceled-request-closeout-523)).

Such a request has two ways to finish (#564), and only the owner's hold
decides which:

- **bin** — the `{"status":"binned"}` request above: the job is discarded
  because the work is canceled.
- **keep parked** — `POST /api/silas/directives/<request-id>/closeout`
  `{reason}` (Silas ops, like `/retire`): the request is retired, its debt is
  closed and its card resolved, and the job stays `parked` with its hold in
  place — nothing is discarded and the readback shows the job unchanged. A
  fresh request (no active intent, for the request or the job) requires the
  job to be parked (`409 job_not_parked` otherwise); an active intent for the
  request is resumed first, and one whose basis no longer holds is superseded
  (`409 request_closeout_superseded`) rather than answered with the hold. It
  is refused `409 request_closeout_mode_conflict` while a closeout of the
  other mode is active, and `409 request_closeout_target_mismatch` when the
  job's closeout acts on a different request than the one the URL names. On a
  current gate duty it stops (`409 request_closeout_stopped`, blocker
  `code: "gate_duty"`): resolving the duty — that is what the gate protects —
  is the exit, and the next pass finishes the closeout. Binning is not an exit
  while the intent is active: a binning request is refused
  `request_closeout_mode_conflict`, which names the active mode and closeout.
  Park is still a hold, not a cancel: a later fresh request on that job needs
  the owner like any other.

There is no unbin: a mistaken bin is corrected by recording the honest
next action as a NEW lane/job, never by rewriting the closed record.

## Backups & restore

The service self-manages:

- **Session transcripts** — an hourly pass (and one at boot) copies only
  the transcripts whose content changed since their last recorded copy
  into `<data_dir>/sessions/backups/` (ISO-hour slots); the change
  baseline is `<data_dir>/sessions/backup-baseline.json` (the source's
  size, mtime and ctime when the pass scanned it, plus the generation's file
  name). Change means that fingerprint moved, so an in-place rewrite is
  copied and a metadata-only touch costs one harmless extra copy. Unchanged
  transcripts are never re-copied, however recently they were written; a
  transcript whose recorded generation is missing, unreadable or truncated is
  copied once more, with a `warn`, so an out-of-band reclaim (or damage) of
  the backup directory cannot leave a live transcript without a snapshot. Per live transcript
  the newest 24 backups are kept, and any generation whose ISO hour ended
  more than 7 days ago is pruned — never the newest generation and never the
  generation the baseline records. After a clock step or a failed baseline
  write those two can differ and the pass keeps both, because it cannot tell
  which one holds the last bytes: restore from the one with the newest
  content, not from the name alone. A transcript that is
  gone keeps its last recorded backup while its older generations age out, so
  it can hold up to a week
  of hourly generations; its recorded entry stays in the baseline so the
  pass knows which backup is that transcript's last. Recovery tooling must
  tolerate a torn tail line.
- **Chat frames + service log** — size-based rotation with retained
  shards (see above).
- **The ledger before a migration** — an update that migrates the ledger
  copies it first, beside it in `<data_dir>/ledger/`, keeping the copies for
  the two builds before the current one. This is the way back to the previous
  build, not a schedule: a start that migrates nothing copies nothing
  ([LEDGER.md](./LEDGER.md#copy-before-a-migration)).

You should additionally back up the whole `<data_dir>/` (config,
identity, ledger, sessions, chat) on whatever schedule you trust — stop
the service (or rely on SQLite's WAL) before copying `ledger.db`. To
restore on a new machine: install, stop the service, lay the old
`<data_dir>/` contents into the new instance dir, start — sessions and
the ledger resume. The pairing token, install id, and full history come
along for the ride.

## Install rehearsal

The README's install promise is provable on a machine (or fixture home)
that has never seen Gru Command:

```bash
bash scripts/rehearsal.sh      # pristine fixture HOME + workspace, fresh
                               # file:// clone, non-interactive install,
                               # health smoke — evidence to the PR
bash scripts/hygiene-grep.sh   # zero personal paths / project names
                               # outside the allowlisted install URL
```

The vitest equivalent is env-gated (`GRU_COMMAND_REHEARSAL=1`); the
hygiene grep runs in the default suite.

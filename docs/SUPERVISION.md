# Supervision & notifications (E7)

Gru Command keeps every hosted agent alive and observable, and surfaces
what needs human attention — all product-native, no terminal window
required.

Two layers, one ruling each (SPEC rulings 5 and 13):

```text
OS service manager (launchd/systemd)  ← the SERVICE's out-of-band watcher
        │ KeepAlive / Restart=on-failure: crash → restart, clean stop stays down
        ▼
gru-command service
        │ in-process Supervisor: per-AGENT liveness, restart ladder,
        │ crash-loop breaker; NotificationCenter: FYI vs action-required
        ▼
agents (gru today; minions + perkins + bob with the dispatch flow)
```

## The in-process supervisor

The supervisor watches every agent the runtime registry hosts. It never
leaves the process and never imports a concrete adapter — it feeds on the
registry's event tap, handle health, and session-file sizes.

**Liveness = events OR bytes.** While a turn is open (or the adapter
reports `streaming`/`spawning`), any runtime event — or growth of the
session jsonl — resets the turn-silence clock. A slow-but-alive tool run
never trips the watchdog; a turn silent past `turn_silence_ms` (default
15 min) is hung and climbs the ladder.

**An open tool call is activity, not silence.** A tool that produces no
output — `npx vitest run` with its output redirected, a quiet build —
leaves the event surface silent for its whole run. Runtimes therefore
emit a periodic long-tool heartbeat (`tool_update` "still running" per
open call, cadence = a quarter of the silence window, capped at 1 min)
and expose a live-process probe; the supervisor consults the probe at the
silence threshold and resets the clock rather than killing the process
(it fails toward NOT killing live work). A turn with no events, no
growth, and no live tool is still hung and climbs the ladder; a probe
error reads as live.

**A replied Claude turn waiting on background work is live, not hung.**
After a Claude Code minion replies, its CLI keeps running while background
work it left running goes on (see RUNTIME-PARITY.md, "Background work
after a reply"). The live-process probe reports that wait as live, and the
adapter itself ends it at `[runtimes.claude-code] background_wait_ms`. Its
prompt is already answered, so a restart in that window neither sends it
again nor posts a lost-turn note. A turn whose reply was an in-band error
is no answer: its prompt stays pending for the rate-limit retry.

**An open native compaction is waited for, never silence-restarted.**
Provider compaction (`compaction_start` … `compaction_end`) can run
silent far longer than a normal turn, so while it is open the silence
threshold does not climb the restart ladder: at the threshold the
supervisor makes at most ONE factual FYI attempt per episode
(`supervision.native-compaction-wait` — "compaction has not reported
completion; continuing to wait", `fyi`/info — no owner bell, and no
machine wake under the default action-required wake policy; an explicit
`notify_wake=all` configuration routes every notification kind, this FYI
included) and keeps waiting. The attempt is best-effort at-most-one: the
episode latch is set before the synchronous post, so a post that throws
— before the row persists or after it — is never retried, and repeated
ticks cannot duplicate the FYI. Repeated ticks and duplicate start
signals never warn twice within one episode;
`compaction_end` (success or failure) clears the latch and the warning
state through the existing ownership path, so the next genuine episode
may warn once again. Waiting is indefinite by design — a truly stalled
provider is out-waited, and the owner's manual stop/reset remains the way
to end one; there is no second automatic deadline. This exclusion is
silence-only: a genuine fatal error, an explicit owner control, or a
known provider-error control still lands during open compaction, and an
independently authorized review-isolation deadline still aborts an
isolated review attempt with an open compaction (no ordinary replacement
spawns). A silence
classification already in flight when compaction starts is discarded as
stale, so old silence evidence can never kill a handle that entered
compaction.

**A Pi directive's own automatic compaction is not a foreign control.**
Pi compacts a long session on its own; each compaction appends a summary
entry that runs no tool and sends no message. While a directive runs, the
adapter publishes that compaction's terminal as soon as Pi's compaction
flag clears, admission publishes one still withheld once the flag has
cleared (and otherwise refuses the directive before Pi writes its
receipt), and next-turn preparation waits for it before the authority
check, so supervision never holds the directive's own compaction against
it. A terminal stays withheld past Pi's settle point, and a later start
joins its episode, only while another holder (a manual compaction or a
branch summary) keeps Pi's flag set.
Directive proof (admission, the tool fence before every effect, and the
checkpoint read for completion or recovery) walks past a compaction only
when it is a Pi-authored summary, with a timestamp, a summary and a token
count, linked directly on the active chain, with its kept entry on that
chain. `fromHook: false` marks a Pi-authored summary: an automatic one, or
a manual compact, which GC runs only on an idle session and so never inside
a live turn. The SDK GC ships (^1.4.0) always writes `fromHook`; a
compaction without it is refused. Such a compaction is walked past in one
of four places:

- **pre-prompt:** between the directive's baseline and its user receipt;
- **mid-run:** after a completed tool round, before the next model call. A
  turn lost right there is resumable at the compaction;
- **post-run:** directly after the final reply, which stays the turn's
  checkpoint;
- **compact-and-retry:** an error reply, or a length reply without tool
  calls, a compaction linked on it, and a reply continued from that
  compaction. The failed reply is history: an error reply's tool calls
  never ran, and it may hold only text, thinking and tool calls, as an
  auto-retried one must; anything else is refused by name. A length reply
  holding calls is never compacted and retried:
  Pi answers its calls with its own "not executed" results and goes on
  ([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md) lists what Pi does with
  each stop's calls). A turn lost between that compaction and the continued
  reply reads as the failed reply's terminal (not ok), with or without tool
  calls in it, and is never resumed: the run ended on that error, and only
  Pi's compaction ran after it. An error reply that also carries a
  `retry-start` receipt is refused by name: Pi auto-retries a reply or
  compacts and retries it, never both.

Pi 1.x adds three entry shapes to a directive's transcript, each walked past
only in the form it is written in, linked on the chain:

- **system messages:** the prompt sections and tool declarations Pi persists
  directly ahead of the prompt that carries them (the session's first, and a
  patch when the sections or tools changed, for example after an `AGENTS.md`
  edit on a resumed session). Walked past before a directive's receipt and
  before a later bound request; one inside a turn is refused as another
  writer's authority change. The authority manifest binds the prompt the run
  carries (the SDK's effective prompt). Before the receipt and the first
  request (over the stored messages plus the prompt patch the SDK hands the
  run), at admission, and before a continuation, the prompt the transcript
  replays (the net of all its system messages) must be that prompt (the same
  sections, in whatever order the transcript first wrote them): text that
  survives the replay beyond it, such as a persisted `content` the SDK never
  corrects, would reach the model unapproved, so it refuses the directive by
  name. The check bounds the net replay, not each persisted message: an
  earlier system message is history, like an earlier turn, and the SDK
  rewrites a stale section or tool declaration with a corrective patch (the
  agent loop reconciles the transcript's tools with the live ones before
  every request). From admission on, the replay may not change for the rest
  of the turn;
- **omitting context edits:** before Pi retries a failed reply, or compacts
  and retries it, it durably omits that reply from the model's context with a
  `context_edit` entry (null replacement) linked on it. The edit is part of
  the retry history and of the compact-and-retry; a turn lost after it, with
  or without the recovery compaction, still reads as the failed reply's
  terminal (not ok). An edit that names another row or replaces it is
  refused;
- **cache-warm usage entries:** with prompt-cache warming on, Pi appends a
  `usage` entry of kind `cache_warm` on a timer. It joins no conversation,
  so the turn is read as if it were not there (a warm entry that is its own
  parent is a malformed entry). A usage entry of any other kind is refused as
  the unknown entry it is. The timer can also append between the read that
  finds the end of the transcript and the check of its size, so that growth is
  read on when it is whole cache-warm lines and nothing else; any other
  growth, a torn warm line included, still refuses by name. Warming follows
  the SDK's default and the user's own Pi settings (`cacheWarming` in the
  agent directory's `settings.json`): GC does not override the mode and
  never writes those settings. Isolated review sessions run on in-memory
  settings that never read that file, so they take the SDK default whatever
  the user has set. A warm is a paid provider request that the directive
  fence does not see and the yield report does not count.

Two more 1.x differences are refused by name rather than walked: a Pi
directive carries text only (1.x re-encodes prompt images, so the receipt
could never match the accepted prompt), and a continuation of a checkpoint a
pre-1.x host wrote (its transcript holds no system message, and 1.x adds none
to a continuation) is not safely resumable.

Anything else is refused by name and the request stays UNKNOWN: a
hook-authored or malformed summary, a wrong parent, a kept entry off the
chain or one of the turn's own compactions, a compaction inside an open
tool round, directly after the user entry or on another compaction, and a
compaction after the terminal followed by a prompt that is not durably
bound.

**A clock gap is not a hang, but sleep and an event-loop stall are told
apart.** A watchdog tick separated from the previous one by a gap beyond
the tick cadence is not hang evidence: nothing could run. The supervisor
reads two clocks. When the clocks disagree by at least the wake threshold,
the machine slept (a Linux suspend pauses `CLOCK_MONOTONIC` while the wall
clock keeps counting). When they disagree by less than the threshold — a
macOS sleep, where every Node clock keeps counting through sleep, or an
event-loop stall — the OS
settles it: the macOS kernel's last wake (`kern.waketime`, read within one
second) after the previous tick proves a suspend. Both cases grant every
open turn a fresh silence window **once, before the classification**, so
the evidence lookup never delays recovery and nothing is restarted. A
sleep then records a `supervision.wake` ledger event and an FYI naming the
affected lanes (job, branch, phase). A stall — no suspend evidence, on any
OS, and unreadable evidence reads as none — records a
`supervision.loop-stall` event (`gap_ms`, `monotonic_gap_ms`) and one FYI
per clock hour, id `supervision.loop-stall.<YYYYMMDDThh>`, titled `Service
event loop stalled N times, longest X s, this hour`. The count only rises
inside the process that created the row, a row a previous process posted
for the same hour is never lowered after a restart, and a resolved row
keeps the count it had. A gap whose clocks disagree by less than the
threshold is classified by evidence, not by the sleep rule.

**A stall names what the main thread was doing.** A watchdog thread
(`src/supervision/loop-stall-watchdog.ts`) watches a heartbeat the main
thread beats every second. After ten seconds of silence it pauses the main
thread through an inspector session that exists only for that capture,
reads its JavaScript call frames and resumes it at once; a silence that
lasts gets up to three stacks, thirty seconds apart. The main thread, on
its first late beat, reads how its event loop spent the gap and how much
CPU the process used. The `supervision.loop-stall` event and the `event-loop stall
detected` log line carry the result. The FYI's detail says what caused the
stall only when the record shows battery power at 10% or below ("The Mac was
on battery at 4%. Stalls like this one come when the battery is nearly
empty: plug in the charger."), and otherwise "What caused it is not known."
While a unit the installer made still runs as launchd's `Standard`, it adds
"Run `gru update` in a terminal once, so macOS stops slowing the service."
It ends with one `Latest stall:` sentence
([EVENT-LOOP-STALLS.md](./EVENT-LOOP-STALLS.md#705-what-the-process-waits-for)):

| Field | Meaning |
| --- | --- |
| `main_thread` | `running-javascript`: the pause was served within a second, so `stacks` is the code that was running. `inside-native-call`: it was served only when a call that cannot be interrupted returned (for example a synchronous child process, SQLite, a file read, a blocking write), so `stacks` is where JavaScript resumed — the blocking call is the one the innermost frames had just made. `idle-in-poll`: the loop sat in the OS poll for most of the silence while the watchdog thread kept running; no code of the service was blocking it and any stack is only the first callback that ran afterwards. `process-not-running`: the watchdog thread was late for most of the silence too, so the whole process was stopped, suspended or starved. `unknown`: not enough evidence to say; `evidence_note` says why. |
| `silent_ms` | The heartbeat silence the watchdog measured inside the gap. |
| `loop_active_ms`, `loop_idle_ms` | How the main event loop spent that silence (`performance.eventLoopUtilization`). |
| `cpu_ms` | CPU time (user + system) the whole process used during that silence. About the silence: something was computing (a JavaScript loop, garbage collection, native work). Near zero: it was waiting (a child process, a lock, blocking I/O, or not scheduled). |
| `watchdog_lag_ms` | The largest lateness of the watchdog thread's own timer during the silence. |
| `major_page_faults`, `voluntary_context_switches`, `involuntary_context_switches`, `block_reads` | What the kernel counted for the whole process across the silence (`getrusage`, the same call that measures `cpu_ms`): pages read back from disk, times the process gave up the CPU to wait (for the disk, a lock, a child), times the OS took the CPU away while it still wanted it, and reads the file system fetched from disk. Null when not measured. On macOS the two switch counts and `block_reads` are always null: its kernel counts a blocking wait as involuntary switches, and block reads were not seen to count (#705). |
| `load_1m` | The machine's one-minute load average when the silence ended. |
| `stacks` | Up to three of `{ silent_ms, pause_latency_ms, frames }`, oldest first. `silent_ms` is the silence when the stack was requested and `pause_latency_ms` how long the pause took to be served. `frames` are innermost first, each `function (file:line:column)` with the file relative to the install (`dist/…`, `node_modules/…`) or a `node:` module; a deep stack keeps its twelve innermost and four outermost frames. No arguments, values or source text are recorded. |
| `evidence_note` | Present only when something above is missing or needs a caveat, with the reason (the watchdog thread failed or did not answer, an inspector is attached, the pause was not served, the stack request may have woken an idle loop). |
| `power` | Stall records only: `{ source, percent, charging }`, where `source` is `battery`, `ac` or `other`, and `percent`/`charging` are null without a battery. Read once after the stall ended, off the event loop: `pmset -g batt` on macOS, given 30 s and ended with SIGKILL a second later if it ignores SIGTERM; `/sys/class/power_supply` on Linux, skipping a peripheral's battery (`scope` `Device`). Never during a silence or for a sleep. No machine name, battery id or path is recorded. Null when it could not be read, with `power_note` saying why; a reading that has not come within 32 s is recorded as missing, so the stall's record and notice never wait longer. |
| `power_read_ms` | Stall records only: how long the power reading took. Seconds mean the whole machine was slow when the stall ended. |
| `service_class` | Stall records only: the launchd class the service runs in, read once at boot (`interactive`, `standard`, `background`, `adaptive` or `unknown`); null off macOS or when launchd did not start the process. `standard` is throttled by macOS (#705). |

Every silence of ten seconds or more also leaves one `main thread went
silent` info line with the same fields and `from`, so a block too short for
the 30-second stall record is still attributable. The watchdog runs only
while supervision is enabled. While an inspector is attached to the process
it measures silences but asks for no stack (its pause would resume a
developer's breakpoint). A watchdog thread that cannot start or dies is
logged at error level once; stalls are then recorded with `main_thread:
unknown` and the reason, and still carry the loop and CPU measurements.

One limit: asking the main thread for a stack wakes its event loop. A loop
that was parked in the OS poll with timers due — blocked by nothing — runs
again at the first request, ten seconds in. Such a silence is recorded as
`idle-in-poll` with an `evidence_note` saying the request may have ended
it. It is usually too short for the stall record and FYI, so look for its
`main thread went silent` line.

**Interrupted turns are resumed, never silently orphaned.** Before a
restart rung (or a wall stop / breaker trip) kills an open turn, the
supervisor snapshots the runtime's `pendingTurn` (prompt text, owner,
images). After the resumed session comes up, the prompt is re-delivered
under the same single-writer owner; the recovery attempt and outcome are
recorded as `supervision.turn-recovery` events. When the runtime cannot
name the prompt (or the re-delivery fails), the supervision posts an
**action-required** `supervision.turn-orphaned.<agent>` note naming the
lane (job, branch, worktree, job phase), so recovery is a lane action,
not archaeology.

**A turn the previous service process left open is settled at boot (#547).**
An agent row still `spawning` or `streaming` when the service stopped has no
process and no registry handle in the new one, yet every live-work fence
counts it as an open worker turn: binning, retirement, abandonment and
recovery of its job would be refused for good. Once per boot, after
supervision hydration, the boot recoveries (re-brief, child worker,
directive) and before the listener serves, each such row moves to `error`
unless this process owns it: a registry handle (published or not), a
supervised record, or an unfinished tracked child worker that the boot just
re-ran under the same agent id. The move is an `agent.state` event whose
payload names `host-absent at boot`, and the turn is recorded as orphaned
(`supervision.turn-recovery`). When its job is still unfinished it also
surfaces through the same **action-required** `supervision.turn-orphaned.<agent>`
note; a turn of a finished job, or of no job (Gru, Bob, Silas), has no lane
left to recover and gets the record without the note. Every settled row also
gets the ordinary "Agent … errored" FYI. Agent rows only: the turn is not resumed, and no producer cessation, directive
retirement, abandonment, completion or delivery is recorded. A directive
request whose agent was such a ghost keeps its state and its recovery
evidence; only the "open worker turn" blocker the ghost row caused goes
away, and every other blocker (a native session lock, an unproven producer,
a live lane process, a queued turn) is still reported. A turn this process
spawns is never touched. A row whose move fails stays open for the next
boot; an agent listing that fails refuses boot.

The parked-job stop re-proof (`job.execution-stop`) starts after the
settlement, so it reads a ghost turn as the settled row it is instead of
reporting an open turn "unproven" for as long as the service runs. The
evidence behind that is the same host-absent inference the settlement
makes (this process holds no handle for the row), not an observed process
exit; a stop pass at any later time reads the settled row the same way.
The settled ghost no longer blocks the lane as an open worker turn, but it
is not cessation either: when nothing else is proven, the boot stop reads
it as `no stop target exists — registry absence is not evidence of
cessation` and records `unproven` (never `stopped`), so the lane stays
parked and the owner incident stays open until a later pass proves a stop.
An owner resume or close lifts the hold; the incident then settles on the
next boot's stop reconcile. A child
worker the boot re-runs for a parent that was itself a ghost follows the
child-worker rule that an errored parent has no authority to delegate: it
may end with a terminal `error` naming the parent, as it did not before. A
child that ends before any session exists (that, a lane or spawn failure, a
cancel while queued) now also moves its own agent row out of `spawning`, so
it never becomes an open worker turn that nothing clears.

**Restart ladder.** A hang or a *fatal* runtime error triggers one
restart rung: dispose the wedged handle (its pending prompts reject),
respawn with `resumeFile` (crash = resume — the conversation survives),
swap listeners for declared slots (the chat Gru session re-wires
itself and the user sees a notice). Failed rungs back off (2 s base,
doubling, 60 s cap) and retry.

An intentional **New chat** is not a restart rung. The chat layer first
preflights the slot (`canReplace()`); an open breaker rejects the reset before
any fresh runtime is spawned. It then mints and durably activates a fresh
unresumed handle, reports the committed epoch, and releases the chat control
mutex before bounded intentional adoption/retired-handle cleanup. Adoption
advances the slot generation; any older restart already in flight is disposed
on completion and cannot swap the retired conversation back in.
Restart-ring/breaker bookkeeping follows the stable slot onto the replacement,
and intentional replacement does not acknowledge or erase an existing breaker
notification. Post-commit adoption failure is a degradation event, not a false
reset failure.

**What is NOT a restart:** an in-band turn error (`state: 'error'`) —
the adapter contract already recovers on the next turn. Only hangs and
fatal errors climb.

**A native directive refusal is not provider-routed (#485).** A refusal is a
`DirectiveCheckpointError` GC raises for its own directive control:

- its fences and authority checks (the directive is held, superseded or
  terminal; a tool fence fails; on Pi, a compaction is still open at
  admission);
- its protocol checks (on Claude: an answer before the CLI's echo, a second
  prompt, a lost frame, the permission channel's own deny). The channel has
  a backstop for a GC bug in the host's refusal and turn-failure calls,
  which don't throw in production: it logs, then fails the turn as a tagged
  handling refusal, unless the turn has already reported a failure; if that
  throws too, it ends the CLI;
- its directive bookkeeping I/O inside a turn: transcript, binding, receipt
  and producer-journal I/O, and the GC ledger calls made for the directive
  (`beforeAdmission`, `onAdmitted`). A fault there, even one whose text names
  a wall word such as `EDQUOT: disk quota exceeded`, or a GC bug inside those
  calls, is converted where it happens into `directive bookkeeping failed:
  <call>: <fault>`; directive recovery owns it, and it is still reported and
  logged. Two kinds are not converted: the pre-turn checks (Claude's
  `prepareDirectiveTurn`; Pi's `runTurn` opening and `resumeDirective`)
  reject the prompt before any event and reach no supervision, and Pi's
  `executeBash` controller receipt runs outside any turn;
- the `AggregateError` that replaces one of these when its receipt cannot be
  journaled.

An error from code GC does not own (an extension hook, the SDK, the
provider), or GC's wrapper around one, is never a refusal and always routes.
GC runs each of its own bookkeeping calls by itself, never together with an
extension hook, so a wrapper's cause is a refusal only when it is one.

The adapter tags a refusal `nativeControl: 'directive-refusal'` (Pi by
matching the failure to the refusal it recorded, Claude by the failure's
cause). A directive turn reports its first failure: one still owed its report
stays the turn's failure, with its own text, through GC's own later failures
(a lost write, a second prompt, the channel's deny). A failure of the CLI
process, or of the permission channel's transport or protocol (transport
unavailable or failed, a foreign or repeated response, a result before
initialization), reports itself, untagged, as before #485; the owed refusal
stays durable in its guard receipt, and the channel's own failure texts name
no wall word.
No tool is allowed once the turn has a recorded failure: an allow is
re-checked as it is written, and denied with a durable guard receipt. After a
failure of the CLI process, or of the permission channel's transport or
protocol, nothing is recorded: the allow is dropped at the stdin GC has
ended, with no deny and no receipt, and no tool runs. GC's own texts name a
thrown non-error value (`a non-error value was thrown: null`): verdicts,
receipts and the events GC builds. On Pi, an event its SDK reduces from such
a throw can still read a bare `null`.

On a directive turn the supervisor neither paces a tagged, nonfatal,
untyped error as a rate limit nor classifies it as a wall: the directive's
recovery path owns it (it disposes the handle, fails or reconciles the
directive, and surfaces the recovery to Gru). Each skipped refusal leaves a
`supervision.native-refusal-retained` ledger event naming the agent, with
`error` (at most 500 characters, cut on a code-point boundary; a cut one adds
`error_truncated: true` and the original `error_length`).

Open turn, tool and compaction state never outlives the turn it describes
(#637). A refused turn's tool never sees a `tool_end`, so the record could
keep saying `open turn/control/tool` after the minion read `idle` or
`disposed`, and that ghost fenced the job's writers, bin and recovery until
a restart. Disposal now clears the open tools too, and the producer read
releases open turn and tool state whose handle reports `idle` or
`disposed` with no prompt pending in the runtime, no live process, no
background task and no event for 5 seconds (an open compaction only once the
handle is disposed). An errored handle keeps its open turn: the hang ladder
restarts it from that state. It never judges a record while a restart, retry or
recovery is pending for it, nor one whose replacement handle the registry is
still adopting. Each release records `supervision.producer-fence-released`
with `job_id` and its `basis` (handle held or disposed, handle state, row
state, the open turn, control and tool call ids). A streaming or spawning
handle keeps the fence. A fatal or typed
tagged error is still routed, and a tag on a turn that carries no directive
is logged as a warning and routed. After a refusal GC reports the last
main-thread API error it saw, even one the CLI's own result would drop (a
wall seen is a wall), unless a later real main-thread call cleared it (the
CLI's own `<synthetic>` replies do not). It is reported untagged, with an
error result's text when there is one, through the ordinary path's text
helper; a subagent's API error, or a result error GC's own abort caused, is
not reported.

**Crash-loop breaker.** ≥ `max_restarts` (default 3) restarts within a
rolling `restart_window_ms` (default 10 min) trips the breaker: the agent
is **stopped** (no further restarts), an **action-required** machine alert
wakes Gru, and the board marks the agent (`⛔ stopped` on the rail + the
alert). Gru **re-arms** supervision through the guarded disposition on
that alert (or an operator resumes the lane by using its slot): the ring
clears, a fresh window opens, one restart attempt resumes the agent. A stop
survives a service restart: the ledger keeps it, with the slot it stopped,
and the next process restores it at boot (#619). A restored stop on a slot
is decided before any session is spawned for it:

- an autonomous ensure (a Gru wake) is refused with
  `SupervisedSlotStoppedError`, which names the stopped agent, the cause and
  the alert;
- a user action on the slot (a chat message) re-arms it and resolves its
  alert, as it does before a restart;
- a Gru disposition on its alert re-arms it too, unless an open provider
  recovery owns the stop: with no session adopted yet, the slot's next use
  spawns it; when another producer had resumed the stopped session first,
  that record is bound to the slot and restarts through it;
- an ensure without an intent (the Bob and Silas schedulers, which mint
  fresh sessions) leaves it as it was, and would refuse a session that
  resumed the stopped one.

Chat says once per process that Gru is stopped, with the cause and the alert
when they are recorded. A refused spawn (`SupervisedSlotStoppedError`) never
arms the spawn-retry backoff, so the re-arming chat message is never turned
away; every other spawn failure keeps it. When the stopped agent is Gru
itself, its alerts say that a chat message to Gru re-arms it. A stop recorded
before slots were persisted names no slot: the first wake that resumes the
stopped session is refused and binds it for that process, until a chat
message re-arms it. A handle arriving for a stopped slot agent is disposed,
never attached, so no ensure hands out a dead session; a slotless producer
(directive checkpoint recovery resuming a stopped minion) keeps the attach it
always had. The owner is never asked to ack a breaker.

**Superseded stops close (owner decision 2026-10-15, #385).** When the
stopped turn's captured prompt was SUPERSEDED — the job was parked and
resumed, or a fresh directive/re-brief took over — that prompt never
replays, so the disposition **closes the stop** instead of re-arming it:

- No restart of the stale worker. A `supervision.stop-superseded` event
  records the dropped turn: `notification_id` and `job_id` (strings),
  `captured_epoch` and `current_epoch` (integers), `producer_changed`,
  `had_open_turn` and `prompt_named` (booleans) and `stop_reason` (string).
- The event is written FIRST: a failed write refuses and changes nothing.
  Once it lands the closure stands — every retirement cleanup step runs (a
  failing one is logged as an error) — and the ledger records it at most
  once per alert, atomically.
- The response says `rearm: superseded`; a retried disposition says so again,
  answered from that durable event (restarts and a disabled supervisor
  included). If that lookup fails, a retry on a breaker alert — or on an
  alert whose kind cannot be read either — refuses so it can ask again; an
  alert known not to be a breaker stays a pure record, and a disabled
  supervisor never refuses.
- The lane no longer reads as stopped: its supervision record is retired
  in-process and durably alike, and the fresh re-brief or directive is
  supervised as a new watching record.
- A disposition the ledger would refuse is refused before the supervisor
  acts on it: a self-closing alert kind as `409 producer_resolved`, a
  non-machine routing as `409 disposition_refused`.
- Any other fence (an active park, a hold, a live producer, a live handle or
  restart, an unreadable authority) still refuses with the debt retained.

**Jobless stops close without a restart (#561, #503 P4).** A stopped breaker
whose agent has NO job can never take the superseded closure above (that
needs a captured job authority) and a re-arm would spawn a replacement that
has no lane and no directive authority. Such a stop is CLOSED instead, by
naming the action on the same disposition:

```
POST /api/notifications/:id/disposition
{"detail": "closed: the stop has no lane to resume", "action": "close-stop"}
```

- No restart, no completion, no cessation. A `supervision.stop-closed` event
  records the closure: `notification_id`, `by` (who disposed the alert,
  `gru`), `reason` (string) and `claims` (`none: no completion, no no-effect,
  no cessation`). The event carries no job (`job_id` is NULL) and is the
  durable record a retried disposition is answered from.
- The stop is retired in-process and durably alike — its record, its
  backoff/retry/admission waits and its restore maps — so the lane no longer
  reads as stopped and a restart never re-hydrates the stop or re-raises its
  alert. Every retirement step runs (a failing one is logged as an error) and
  the ledger records the closure at most once per alert, atomically.
- The response says `rearm: closed`; a retry answers `closed` again from the
  durable event (a restart included). A retried disposition on an
  already-RESOLVED row is instead the ordinary idempotent record
  (`rearm: not_applicable`): the guarded hook is only consulted for
  unresolved rows.
- Refusals, with the alert left open and its debt retained: an open provider
  recovery still owns the stop (`an open provider recovery owns this stop`;
  a Silas slot's wait settles by itself once its stopped session is
  disposed and a later session of the slot completes a turn without an
  error after the wait opened, see RUNTIMES.md, "The claude.ai usage
  read"), the agent still holds a live handle or is restarting, and a JOB-BOUND stop
  keeps its own re-arm path (`a job-bound stop keeps its own re-arm path`).
  An action with nothing bound is refused by name (`no stopped breaker is
  bound to this alert`), never answered as a bare record; a failed write
  refuses and changes nothing.
- The action is action-required-only: on a `needs-owner` row it is a `400`.
  Every other value — including an empty one — is `400 invalid_action`, so a
  malformed action can never silently re-arm. On a supervisor that is off
  the disposition is a pure record (`rearm: not_applicable`) and no closure
  is recorded.

**Watchdog config** (`[supervision]` in `config.toml`):

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | supervision off = pure registry behavior |
| `turn_silence_ms` | `900000` | open turn with no event, no byte growth, and no live tool process this long = hung |
| `restart_window_ms` | `600000` | rolling breaker window |
| `max_restarts` | `3` | restarts allowed per window before the breaker trips |
| `restart_backoff_ms` | `2000` | base backoff between failed rungs (doubling, 60 s cap) |

`/health` carries the full supervision state under `supervision`:
per-agent state (`watching`/`restarting`/`stopped`), restart counts, breaker
flags, open tool-call counts, watchdog config.

### Turns their own surface reports (the planner)

The planner's turns ([PLAN-ROOM.md](./PLAN-ROOM.md)) are reported to the owner
by the Plan room: a turn that fails says so in the plan's conversation and the
owner retries there. Supervision leaves those turns to it
(`OWNER_SURFACED_ROLES` in `src/supervision/supervisor.ts`):

- It never sends such a turn again: no automatic rate-limit retry, no
  re-delivery after a restart, and no "turn orphaned" note. A replayed reply
  would be recorded nowhere, and the owner would then run the turn twice.
- An in-band failure of one (a rate limit, a usage limit, an error the
  provider sent back) is settled in place: the turn is closed so it is not
  read as a hang, the session stays up, and there is no stop and no alert. A
  `supervision.owner-surfaced-failure` event (`{role, class}`) records it;
  the runtime's repeated frames for one failure add none, whatever their
  order. It is a record, not a count of the owner's failed messages: a
  failure before the runtime starts a turn may share the last failed turn's
  event, and each attempt of Pi's own automatic retry records one. The Plan
  room's notice is what the owner sees.
- A provider policy refusal is the exception: it stops her as it stops any
  other agent (see "A provider policy refusal ends the attempt (#680)" below),
  with the same alert, and her refused session is never resumed. Until that
  session is proven gone and a fresh start passes that section's gates, the
  owner's next message in the Plan room is answered with "Margo could not
  start (…)" and stays owed.
- A hang restarts her session (her turn is not sent again). A fatal failure
  takes the ordinary path: a known provider wall or a policy refusal stops her
  with an alert, anything else climbs the restart ladder, and a session that
  keeps failing still trips the breaker. The wall and breaker alerts that ask
  Gru to decide also say that a message to her in the Plan room re-arms her.

## Notifications

Every notification is a **durable ledger row** (the notification log —
`notifications` table, migration 3). Rows are created once, at event
time; the board's notification center renders the table, nothing is
computed per-snapshot.

**Routing (SPEC ruling 13):**

- **FYI** — informational; derived automatically from board-worthy
  events (job blocked, agent errored, lens failed, round verdict) and
  posted directly by the supervisor (hang detected, restart engaged).
- **Action-required** — machine attention for Gru. Eligible rows open a
  rate-limited Gru wake turn; Gru diagnoses and dispositions them. They appear
  in NEEDS GRU (live rows only) and not the owner bell; rows bound to a
  terminal merged/done/binned lane are closed receipts rendered under FEED.
  Crash-loop breakers and provider-wall stops are machine attention; only
  registered reserved owner decisions and owner-only notices use
  **needs-owner** (the attention registry enforces it server-side).
- **Stopped-worker truth (2026-09-29)** — a supervision-stopped or
  breaker-open worker leaves the job status working, but the lane renders an
  explicit waiting state with its recorded reason (`waiting · quota wall`);
  the Silas stall channel never wakes such a lane — only genuinely silent
  live workers stall. The lane's current worker decides whether a stop
  shows: a newer live worker clears an older stop, a fresh worker
  registered before its first frame counts as live (its registration
  stamps the stall clock), and among stops the newest recorded one speaks
  (activity stamp first, registration order when unknown). A re-dispatched
  lane is never COLD on the superseded stop's stamp.

**A temporary provider usage window is never a chat stop (owner ruling
2026-10-31).** A non-fatal, typed, temporary-recoverable provider rejection —
HTTP 429 or a GLM `1302`/`1308` usage-window body code — on a **Gru chat turn**
settles the failed turn IN PLACE instead of stopping the agent: the turn's open
state (`openTurn`, `openControl`, open tool calls, background tasks) is cleared
so it cannot read as a hang, no captured turn is retained for a restart rung to
replay, no restart or re-arm is scheduled, and the wall stays VISIBLE as ONE
`action-required`/`error` machine row of its own kind
(`supervision.provider-window.<agent>.quota_wall`, deduplicated while unacked)
saying the turn failed on the window and the agent stayed up. One ledger event,
`supervision.provider-window`, records `{class, role, provider, model, status,
body_code, retry_after_ms, had_open_turn}` once per WINDOW (the open card is the
window's durable tick, so the adapter's second frame for one failure, or a
restart inside the window, adds neither an event nor a log line), and the row
states the wait the provider asked for when its evidence carries one. It is not a durable stop (the boot
lookup and the sensor hand-back key on `supervision.provider-wall.*` only), and
the chat slot keeps serving the next message. Every other role and every
ineligible wall — 401, 402, 403, billing `1113`, prose-only quota text with no
typed evidence, or a fatal error — still stops with the durable provider-wall
row. Provider pacing still spends its bounded retry budget before the settle
path is reached.

**A provider policy refusal ends the attempt (#680).** A failure carrying the
provider's exact `cyber_policy` code (typed body code, or text starting
`cyber_policy:` behind GC's own wrappers) is the terminal class
`provider_policy_refusal`, decided before fatal restart, pacing or a provider
wait. The ordinary (non-review) attempt stops once: its automatic retry and
recovery admission are cancelled, no prompt is kept for replay, no provider
wait opens, and its guidance records both restart flags false
(`supervision.escalated` with `class: provider_policy_refusal`, plus one
`action-required` card). A model guess cannot create this class; only the
deterministic signature can.
- *Dispositions are refused.* Disposing the card, a provider re-arm and an
  ordinary re-arm answer `ok: false` ("the provider refused this attempt; a
  disposition cannot restart or replay it"). Closing the stop (`closeStop`)
  needs the stop's cessation proof first.
- *Fresh user intent plus proof reopens a slot.* A new user-requested use of
  the slot (a chat message to Gru, `ensure({intent: 'user'})`) is separate
  work: it spawns only once the refused producer's exact stop has a durable
  `supervision.policy-cessation-confirmed` record bound to its `stop_seq`, and
  the ordinary gates pass. Gru's autonomous ensures (a wake) stay refused
  while the stop is open.
- *A job lane is terminal for automatic writers.* A directive or re-brief on
  a lane whose implementer holds an open policy stop is refused before any
  spawn: the HTTP routes answer `409 provider_policy_stopped` naming the stop,
  routing throws `ProviderPolicyStoppedError`, a request accepted before the
  stop fails by name, and Silas's autopilot refuses the row every pass (never
  sent, never retried) and, in enforce mode, escalates once per stop. A
  property repair on such a lane is refused the same way. The exit is to bin the job
  and dispatch fresh work (the owner can overrule this ruling).
- *A stop left by an earlier process is discharged automatically.* The stop
  event records its host (pid and start identity), runtime and session file.
  At start, and again (at most every 30 s) when a slot refusal or a job's
  producer blockers (closeout, retirement, binning) name an unproven stop, the
  supervisor runs the dead-host proof (#464 ruling; no attestation
  endpoint): the host must be gone; a Pi producer ran inside it, so it is gone
  too; a Claude CLI can outlive its host, so no live process may name its
  session id and no live pid may hold its session lock (the process table is
  listed once per pass). A passing proof is
  recorded as the cessation record (`basis: host-exit`), which unblocks
  close-stop, New chat, cancel closeout and directive retirement.
- *Pi codex stream refusals keep their code.* pi-ai's openai-codex transport
  keeps a stream failure's code in a separate field; the Pi adapter reads it
  from the raw stream event and types the terminal error with it. A codex
  refusal sent as an HTTP error instead (not a stream event) loses its code in
  pi-ai and classifies from its text alone; pi-ai does not retry it (codex
  `DEFAULT_MAX_RETRIES = 0`).
- Isolated Perkins review attempts follow the review workflow (#681).

**Ack ids — nothing shown is unproven.** Every notification carries a
stable id (the ack contract). When a client displays one — a toast, the
bell panel, a browser notification — it posts
`POST /api/notifications/:id/shown {surface}` and the row records the
receipt (`shown_at`, one per surface, idempotent). An **ack**
(`POST /api/notifications/:id/ack`) is the feed/notice clearance: the UI
offers it only on FYI rows (`Mark seen`), and it refuses machine rows and
typed decision rows. The bell badge counts all unseen needs-owner rows,
including info; the NEEDS GRU machine queue is tracked separately and
never rings the bell. Typed owner decisions are recorded with
`POST /api/notifications/:id/decision`; their follow-through resolves
through the disposition endpoint. Gru dispositions machine rows through
the notification disposition endpoint. Routing never changes by age or
display; pre-registry legacy owner rows are re-triaged to Gru at boot with
a recorded note. Gru may post an explicit needs-owner decision
through the authenticated endpoint; a blocked wake creates a durable
needs-owner stop asking for manual service recovery.

**Surfaces:** in-app toasts (always — the floor), the browser
Notification API (permission requested at pairing; toasts carry the load
when denied), the board bell panel, and chat notices for
needs-owner items.

The log is append-only by design (the record of what was escalated and
when). Retention/pruning of very old notification rows is a known
follow-up — at chat-scale volumes the table stays trivial for years.

## OS service install

```bash
npm install && npm run build   # dist/main.js must exist
./install.sh --service        # detect OS, render + install + start the unit
./install.sh --print           # render the unit to stdout, change nothing
./install.sh --uninstall       # stop + remove
```

Everything resolves absolutely at install time — the repo root, the node
binary (resolved through version-manager symlinks to its stable install
path), and `GRU_COMMAND_HOME` (default `~/.gru-command`). launchd gets
`KeepAlive {SuccessfulExit: false}` (restart on crash; a clean stop stays
down); systemd user units get `Restart=on-failure` + `RestartSec=2`
(enable `loginctl enable-linger $USER` for an always-on machine). Logs
land in `<instance>/logs/` — `service.log` for the structured JSON
stream, `launchd.*.log` for the service-manager capture.

Sessions resume from disk on every restart (SPEC ruling 12): the session
store's boot growth detection reports any emergency-console edits that
happened while the service was down.

## Log rotation (bounded growth)

| Log | Rotate at | Keep | Notes |
|---|---|---|---|
| `<instance>/logs/service.log` | 10 MB | 5 rotated | size-based, checked per line |
| `<instance>/chat/gru.frames.jsonl` | 8 MB | 3 shards | replay spans shards — reconnect history stays intact within retention |

Chat frame-log shards are `gru.frames.jsonl.1` (newest rotated) …
`.3` (oldest); `load()` reads oldest→newest then the live file, and seqs
stay consecutive across the whole chain. Frame-log rotation knobs:
`[chat] frame_log_max_bytes` / `frame_log_keep`; service log:
`[logging] max_bytes` / `keep`.

## Queued-wait timeouts

Callers may cap their own queue wait: `prompt(text, { timeoutMs: 5000 })`
rejects *that caller* when the turn never goes idle — the queue, the
live turn, and other callers are untouched. The supervision watchdog
owns un-hanging the turn itself; `timeoutMs` is caller-side relief.

## Testing

`test/supervisor.test.ts` drives a controllable runtime: a killed stub
agent climbs the ladder and is restored (resumed from its session file);
three fast failures trip the breaker exactly once with an
action-required machine alert; a Gru disposition (or human slot use)
re-arms through the guarded recovery-authority fence; in-band errors
never restart. The same
suite pins the compaction wait policy: an open silent compaction holding
a real pending-turn snapshot warns at most once per episode and is never
restarted (same handle retained, no pending-turn take or re-delivery, no
breaker, no fake progress — lastEventAt stays at the real start),
duplicate start signals warn once per episode, `compaction_end` re-arms
the warning for the next episode, a stale silence decision returning
after compaction started is discarded, a synchronous warning-post
failure (before persistence or after a durable row) neither duplicates
the FYI nor restarts the handle, and a fatal error or an
isolated-review deadline still lands during open compaction. The same
suite pins the hung-turn follow-ups: a live open tool never trips the
watchdog, heartbeats keep a quiet run alive, an interrupted turn is
re-delivered on the resumed session, an unresumable turn posts its
recoverable-lane note, and a sleep/wake gap grants a fresh window.
`test/tool-heartbeat.test.ts` covers the heartbeat cadence/stop/dispose
contract; the pi and claude adapter suites prove a long quiet bash run
heartbeats end to end and answers the live-process probe.
`test/notifications.test.ts` covers the ack round-trip end to end
(post → show → ack → events + board snapshot fields). OS units are
covered by `install.sh --print` rendering tests (path escaping,
placeholder substitution).

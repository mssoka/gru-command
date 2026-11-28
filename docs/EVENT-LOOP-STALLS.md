# Event-loop stalls: the job table read the briefing onto the loop

Diagnosis of the 30 s – 5 min freezes the owner sees on the board and in the
chat (job `gc-stall-job-read`). Every claim below is tied to a record or a
command that reproduces it.

## The record

`event-loop stall detected` lines in `~/.gru-command/logs/launchd.err.log`
(one JSON line per supervisor stall, emitted by
`Supervisor.recordStall` in `src/supervision/supervisor.ts`):

```
grep "event-loop stall detected" ~/.gru-command/logs/launchd.err.log \
  | awk -F'"ts":"' '{print substr($2,1,10)}' | sort | uniq -c
```

| day (UTC) | records |
|---|---|
| 2026-11-22 | 1 |
| 2026-11-25 | 7 |
| 2026-11-26 | 17 |
| 2026-11-27 | 7 |
| 2026-11-28 | 1 |
| **2026-11-22..28** | **33** |

32 of the 33 carry `main_thread: "inside-native-call"`; the single
`running-javascript` record is 2026-11-25T15:39:31Z. The longest silence is
310 760 ms at 2026-11-27T18:19:59Z (311 251 ms silent, `cpu_ms: 5 279`). The
2026-11-26 14:10–14:25Z window holds 14 of them (11 at 30–60 s, 3 above 60 s):

```
2026-11-26T14:10:51.015Z  60 575 ms   2026-11-26T14:16:41.495Z  51 765 ms
2026-11-26T14:11:30.365Z  41 586 ms   2026-11-26T14:18:49.366Z  56 693 ms
2026-11-26T14:12:19.891Z  30 451 ms   2026-11-26T14:18:52.092Z  41 875 ms
2026-11-26T14:13:26.257Z  44 925 ms   2026-11-26T14:18:52.927Z  52 734 ms
2026-11-26T14:15:08.698Z  61 888 ms   2026-11-26T14:18:53.464Z  45 233 ms
2026-11-26T14:21:42.775Z  62 038 ms   2026-11-26T14:22:45.141Z  33 734 ms
2026-11-26T14:24:16.918Z  56 557 ms   2026-11-26T14:25:52.322Z  33 703 ms
```

Counting the innermost JavaScript frame of every captured stack across the 33
records puts one shape far ahead of the rest:

```
20 jobFromRow   4 projectMailbox  3 listRounds   3 toString    2 agentFromRow
 2 worktreeFromRow  2 currentPhaseStart  2 isJobTerminal  1 decisionFromRow
 1 notificationFromRow  1 eventFromRow  1 snapshot  1 slimJob  1 computeSilasDigest
 1 transaction  1 str  1 rememberManagedLane  1 listOnTimeout  1 nextTick
```

Twenty of those stacks resume in `jobFromRow` — the row mapper of the `jobs`
table — called from `listJobs` (`dist/ledger/api.js:1589`) from the board
snapshot, the mailbox projection, the GitHub/GitLab polls, the media publisher
and lane slimming:

```
2026-11-26T14:18:52.927Z  stack silent 40 635 ms
  jobFromRow (dist/ledger/api.js:5214:9)
  (anonymous) (dist/ledger/api.js:1589:39)
  listJobs (dist/ledger/api.js:1589:21)
  snapshot (dist/board/engine.js:350:34)
  … pushSnapshot … processTimers

2026-11-27T18:37:25.321Z  stack silent 86 978 ms
  str (dist/ledger/api.js:490:5)
  jobFromRow (dist/ledger/api.js:5234:17)
  (anonymous) (dist/ledger/api.js:1589:39)
  listJobs (dist/ledger/api.js:1589:21)
  trackedLanes (dist/dispatch/github-poll.js:254:35)
  pollOnce … runPoll …
```

## The blocking call

The stalls are one synchronous SQLite read on the service's single
`DatabaseSync` connection (`src/ledger/db.ts`), issued on the event loop:

```sql
SELECT * FROM jobs ORDER BY updated_at DESC, id            -- LedgerApi.listJobs
SELECT * FROM jobs WHERE id = ?                            -- LedgerApi.getJob
```

`jobs.briefing` is the row's largest column by orders of magnitude, and SQLite
stores it in overflow pages, so the read has to step through that payload for
every row. A sampled native stack of the stalled process
(`~/.gru-command/logs/thread-capture-2026-11-26T14-12-10-636Z.txt`) catches the
main thread inside exactly that read:

```
node::sqlite::StatementSync::All(v8::FunctionCallbackInfo<v8::Value> const&)
  sqlite3_step
    sqlite3VdbeExec
      vdbeColumnFromOverflow          ← overflow-page payload of a large column
        accessPayload
          unixRead
            pread  (in libsystem_kernel.dylib)
```

6 of that capture's 13 main-thread samples are in `pread`; the process footprint
in the same capture is 248.3 MB (peak 910.1 MB).

Measured on the live ledger (`~/.gru-command/ledger/ledger.db`, 1 187 jobs,
13 296 280 bytes of `briefing` — 13.3 MB, 12.7 MiB — max 79 026, mean 11 202):

```
SELECT * FROM jobs ORDER BY updated_at DESC, id     33–46 ms  13.5 MiB of JS rows
the same projection without `briefing`               4 ms      0.6 MiB of JS rows
```

That `SELECT *` is not one call per minute. The board pushes a snapshot on
**every bus event** (`src/board/server.ts` `schedulePush`, 150 ms debounce), and
each snapshot used to issue **3 824 statements**, 3 791 of them per-job fan-out:

```
2 374 × SELECT id FROM rounds WHERE job_id = ? ORDER BY seq     (twice per job)
1 187 × SELECT * FROM worktrees WHERE job_id IS ? ORDER BY …
   92 × SELECT * FROM rounds WHERE id = ?          (+ 92 lens_states reads)
   46 × SELECT * FROM events WHERE round_id = ? AND kind = 'round.specialist-started'
    5 × SELECT * FROM jobs …                       (the full rows, briefing included)
```

118 ms of synchronous work per snapshot on an idle host with a warm page cache,
on top of the 13.3 MB of overflow-page payload each pass materialises.

## Why it waits — and why a separate process does not

`inside-native-call` is the watchdog's name for exactly this: the main thread
did not serve the inspector's pause request until the native call returned
(`src/supervision/loop-stall-watchdog.ts`, `classifyMainThread`), and
`cpu_ms` far below `silent_ms` says the loop was waiting, not computing
(311 251 ms silent, 5 279 ms CPU on the worst record). A synchronous
`node:sqlite` statement cannot be interrupted: SQLite steps the payload through
`accessPayload` → `pread`, and V8 runs no JavaScript — and serves no debugger
pause — until the statement is done. The stack the watchdog records is the
JavaScript that resumes when it finally returns, which is why the top frame is
`jobFromRow` and not `InsideNativeCall`.

The out-of-process read is fast because it is a *different read*: one fresh
process, one pass, a warm unified buffer cache, no 13 MB-per-second re-read and
no 910 MB peak footprint of its own. The two measurements do not contradict
each other; they measure different loads on the same bytes. What the service
does to itself is the load: every pass re-materialises the whole briefing column
through overflow pages, on the loop, several times a second.

## Candidates, ruled in or out

**In — the briefing payload on every shared job read.** Proven above: the
sampled native stack is `sqlite3_step`/`vdbeColumnFromOverflow`/`pread`, the
resumed JS frame is `jobFromRow`, and the column the callers never use is the
one that is 22× the rest of the row (13.3 MB of 14.1 MB). The fix narrows these
reads (`JobSummary`), and a caller that needs the text asks for
`getJobWithBriefing` / `listJobsWithBriefings` explicitly.

**In — the per-job statement fan-out.** 3 791 of the snapshot's 3 824 statements
were `listRounds`/`listWorktrees` re-derived per job, plus one specialist-start
read per round. Every one of them is a synchronous native call on the loop. The
board renders every job, so these reads now run once per relation, batched.

**Out — a SQLite lock or busy wait inside `node:sqlite`.** `src/ledger/db.ts`
builds one `DatabaseSync` with no `timeout`, so the connection's busy handler is
0 ms: it does not wait for a lock, it throws.

```
PRAGMA busy_timeout                →  { timeout: 0 }
read while another process holds BEGIN IMMEDIATE  →  0.2 ms, ok (WAL reader)
write while another process holds BEGIN IMMEDIATE  →  0.1 ms, ERR_SQLITE_ERROR "database is locked"
```

A write transaction on *this* connection also cannot hold *this* connection's
reader: the ledger's reads and writes are the same thread on the same handle.
And the log holds no `database is locked` line at all
(`grep -c "database is locked" ~/.gru-command/logs/launchd.err.log` → 0), so no
stall in the window was a lock conflict swallowed somewhere.

**Out as the cause, in as an amplifier — disk contention from lane slimming.**
Three stacks in the 2026-11-27T18:19–18:20Z record do show `slimJob`/`drain`
(`src/worktrees/slimming.ts`) alongside the reads, so deleting `node_modules`
trees on the same device does make those `pread`s slower. But the fan cannot
account for the 14 records in the 2026-11-26 14:10–14:25Z window — no
`slimJob`/`drain` frame appears in any of them — and the slimming path is itself
one of the `listJobs` callers whose read this change narrows.

**Out — a bigger cache, a longer timer, a retry.** None of them removes the
read; each just moves the same 13.3 MB somewhere else (see the briefing's
boundary: whatever changes must remove the wait, not hide it).

## The reproduction a reviewer can run

Everything below runs against a scratch copy of the live ledger, never the live
one.

```sh
npm run build                       # the report runs against dist/, like the service does
node tools/measure-board-snapshot.mjs            # add --db <copy> to point elsewhere

# The pinned regression: it fails on the base commit by assertion, not by a
# timing bound. See the table below for what it pins.
npx vitest run test/ledger-shared-reads.test.ts
```

On the live ledger's shape the report prints (candidate head):

```
  1187 jobs, 13.3 MB of briefing (longest 79026 bytes)

the shared job read (warm page cache):
  SELECT *              46.2 ms   1187 rows  13.5 MiB of JS rows
  without briefing       4.2 ms   1187 rows   0.6 MiB of JS rows

first snapshot (cold: also reconciles the mailbox projection): 1588 statements, 115.8 ms, 1187 jobs, 0 statement(s) selecting briefing
steady-state snapshot:                                         37 statements,  46.4 ms, 1187 jobs, 0 statement(s) selecting briefing
```

Run the same tool on the base commit (`git archive 8151ff2a | tar -x -C <dir>`,
symlink `node_modules`, `tsc`, then the tool) and the same ledger reads:

```
first snapshot (cold): 5628 statements, 212.2 ms, 1187 jobs, 2 statement(s) selecting briefing
steady-state snapshot: 3824 statements, 118.2 ms, 1187 jobs, 1 statement(s) selecting briefing
   2374 × SELECT id FROM rounds WHERE job_id = ? ORDER BY seq
   1187 × SELECT * FROM worktrees WHERE job_id IS ? ORDER BY created_at, id
     92 × SELECT * FROM rounds WHERE id = ?            (+ 92 × lens_states)
     46 × SELECT * FROM events WHERE round_id = ? AND kind = 'round.specialist-started'
```

3 791 of those statements are the per-job fan-out and the remaining one is the
`SELECT * FROM jobs` that carries the briefings; each pass materialises the
13.3 MB of overflow-page payload again on the event loop.

`test/ledger-shared-reads.test.ts` is the durable form: it seeds 1 157 jobs with
≈11 KB briefings (≈13 MB, the live shape), spies the SQL `node:sqlite` actually
runs, and asserts

- no on-loop path (board snapshot, mailbox projection, GitHub poll, the ledger's
  shared reads) issues a statement that selects `briefing` — by name or by `*`;
- `getJobWithBriefing` still selects it, and `planLegacyReportBackfill` still
  classifies a legacy lane by its briefing text;
- a board snapshot is 37 statements and stays 37 whether each job carries one
  round and one lane or five of each (the fan-out is gone, not amortised);
- a cold pass is ≤ 6 statements per job including the mailbox's per-job evidence
  reads, none of them a briefing read;
- the board still shows all 1 157 jobs with the fields it shows today, and the
  poller's tracked-lane set is complete at that scale.

A timing bound is deliberately **not** part of it: on an idle host the base
commit reads 13 MB in tens of milliseconds, so no honest wall-clock assertion
could fail before the fix or prove anything after it. The SQL shape is what
changed.

## What this fixes, and what it does not

Addressed: the briefing payload on every on-loop job read (the `jobFromRow`
family, 20 of 33 stacks) and the board's per-job rounds/lanes fan-out (3 791 of
3 824 statements per snapshot). Both are gone from the SQL a board snapshot, a
mailbox reconcile, a poll, a digest or a slimming pass issues.

Not addressed here, and named so it is not mistaken for solved: the mailbox
projection still reads per job (implementer, obligations, decisions, directives,
two latest events) — ≈5 small indexed statements per **non-terminal** job, 5 800
for this fixture, ≈127 ms warm-cache on an idle host, and cached between writes.
That is the next-order cost on this path; it reads no briefing text, and no
record in the window points at it as the silence. The chat-turn settle path
(#597) and the shutdown/session-lock path are other heists' scopes.

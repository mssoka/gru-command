# Event-loop stalls: the job table read the briefing onto the loop

Diagnosis of the 30 s – 5 min freezes the owner sees on the board and in the
chat (job `gc-stall-job-read`). Every number below names the artifact and the
command it was derived from.

**Read this first.** Two changes came out of this diagnosis. The first (#628)
narrowed the shared job reads, so they stopped copying every briefing into the
process, and batched the board's per-job reads. It did not stop SQLite reading
the briefing's pages. The second (migration 42) moved the briefing out of the
`jobs` row, so a job read no longer walks those pages: see *Narrowing the read,
then moving the briefing out of the row*. Whether the stalls stop is for the
live record to show.

They did not stop. #705 looked at what the process was waiting for in the
freezes that remained: see *#705: what the process waits for*, at the end.
Since the Mac's power log was kept, 22 of the 23 freezes of 30 s or more that
were not a sleep came with the battery at 10% or below, and the service ran in
a class macOS throttles. Near an empty battery every program on the Mac slows
down, but programs in the normal class kept working in seconds while the
service stopped for minutes. Since #705 the service's launchd unit runs as
`Interactive`, which removes that throttle. It is likely to shorten these
freezes to the slowness every other program has then, not to remove it:
plugging in the charger is the only sure remedy. Each stall record now names
the power the machine ran on and how the process waited.

Where each kind of number comes from:

* **Fixture numbers** are printed by committed code: statement counts by the
  regression test and `tools/measure-board-snapshot.mjs --fixture`, page reads
  by `tools/measure-briefing-pages.mjs`. Run them again at any commit.
* **Record, capture and live-ledger numbers** come from the live instance's
  logs and ledger. They were read while #628 was built and are a
  snapshot of that time: later merges of `main` did not re-derive them, and
  reproducing them needs those files.
* **Page-read numbers on a copy of the live ledger** were measured by the
  review of #628, on the schema before migration 42, and are not re-run here.

## The record

`event-loop stall detected` lines in `~/.gru-command/logs/launchd.err.log` (one
JSON line per supervisor stall, emitted by `Supervisor.recordStall` in
`src/supervision/supervisor.ts`). The exact filter used for every count here:

```sh
grep "event-loop stall detected" ~/.gru-command/logs/launchd.err.log \
  | jq -c 'select(.ts[0:10] >= "2026-11-22" and .ts[0:10] <= "2026-11-28")' > /tmp/stalls-22-28.jsonl
wc -l < /tmp/stalls-22-28.jsonl                      # 33
jq -r '.ts[0:10]' /tmp/stalls-22-28.jsonl | sort | uniq -c
#   1 2026-11-22   7 2026-11-25  17 2026-11-26   7 2026-11-27   1 2026-11-28   = 33
jq -r '.main_thread' /tmp/stalls-22-28.jsonl | sort | uniq -c
#  32 inside-native-call   1 running-javascript   (the latter: 2026-11-25T15:39:31.636Z)
jq -r '.gap_ms'          /tmp/stalls-22-28.jsonl | sort -n | tail -1        # 310760
jq -r 'select(.gap_ms == 310760) | .ts'  /tmp/stalls-22-28.jsonl            # 2026-11-27T18:19:59.210Z
jq -r 'select(.gap_ms == 310760) | [.silent_ms, .cpu_ms] | @tsv' …          # 311251  5279
jq -r 'select(.ts >= "2026-11-26T14:10" and .ts < "2026-11-26T14:26") | .gap_ms' … \
  | awk '{n++; if ($1 > 60000) big++; else if ($1 >= 30000) mid++} END {print n, mid, big}'
#  14 records: 11 between 30 s and 60 s, 3 above 60 s
```

Each record carries up to three JavaScript stacks. Counting the literal
innermost frame of every captured stack (60 stacks over the 33 records):

```sh
jq -r '.stacks[].frames[0]' /tmp/stalls-22-28.jsonl | sed 's/ (.*//' | sort | uniq -c | sort -rn
#  20 jobFromRow   11 (anonymous)   4 projectMailbox   3 toString   3 listRounds
#   2 agentFromRow  2 currentPhaseStart  2 isJobTerminal  2 worktreeFromRow
#   1 each: notificationFromRow, decisionFromRow, nextTick, rememberManagedLane,
#           listOnTimeout, eventFromRow, snapshot, slimJob, transaction, str,
#           computeSilasDigest                     (20+11+4+3+3+2·4+11 = 60)
```

`(anonymous)` is V8's name for an inline frame inside an async continuation, not
a function; the named frames around it are the ones above and below it in the
record. `20 + 11 + 4 + 3 + 3 + 2 + 2 + 2 + 2 + 11 = 60`, i.e. the table accounts
for every stack.

**Which of these the two changes address.** The 20 `jobFromRow` stacks come
from the job reads. #628 stopped them copying the briefing into the process;
migration 42 stopped them reading its pages. `listRounds` (3) and
`worktreeFromRow` (2) frames can
come from the board snapshot, whose per-job reads are now batched, or from
paths that still read per job (below); the innermost frame alone does not say
which. The other families are left. The counts are of stacks: this document
does not map them back to individual records. To list the records that have a
`jobFromRow` stack:

```sh
jq -r 'select(any(.stacks[]; (.frames[0] | split(" (")[0]) == "jobFromRow")) | .ts' /tmp/stalls-22-28.jsonl
```

The largest family in the record is a synchronous SQLite read on the service's
single `DatabaseSync` connection (`src/ledger/db.ts`), issued on the event loop:

```sql
SELECT * FROM jobs ORDER BY updated_at DESC, id            -- LedgerApi.listJobs
SELECT * FROM jobs WHERE id = ?                            -- LedgerApi.getJob
```

A sampled native stack of the stalled process catches the main thread inside a
statement that is paging in overflow data. Artifact: `~/.gru-command/logs/thread-capture-2026-11-26T14-12-10-636Z.txt`
(`sample`, 1 ms interval). Recount from the file itself:

```sh
python3 - "$HOME/.gru-command/logs/thread-capture-2026-11-26T14-12-10-636Z.txt" <<'PY'
import sys
lines = open(sys.argv[1]).read().split('\n')
start = next(i for i, l in enumerate(lines) if 'com.apple.main-thread' in l)
end   = next(i for i, l in enumerate(lines[start+1:], start+1) if 'Thread_' in l)
block = lines[start:end]
import re
print(block[0].strip())                                  # 13 samples on the main thread
print(sum(int(m) for l in block if (m := re.search(r'(\d+) node::sqlite::StatementSync::All', l))))
print(sum(int(m) for l in block if (m := re.search(r'(\d+) pread ', l))))
print(sum(int(m) for l in block if (m := re.search(r'(\d+) pwrite ', l))))
PY
#  13 Thread_… com.apple.main-thread          (13)
#  13  samples inside node::sqlite::StatementSync::All  (10 in one branch, 3 in the other)
#   3  samples in pread   (2 + 1)
#   5  samples in pwrite  (3 + 2)
```

So **all 13** main-thread samples of that capture are inside
`node::sqlite::StatementSync::All`, **3** of them in `pread` under
`sqlite3_step → sqlite3VdbeExec → vdbeColumnFromOverflow → accessPayload →
unixRead` (reading a column stored on overflow pages) and **5** in
`pwrite` (the WAL write of an unrelated statement on the same connection). The
process footprint in the same header is 248.3 MB (peak 910.1 MB).

## Why it waits — and why a separate process does not

`inside-native-call` is the watchdog's name for exactly this: the main thread did
not serve the inspector's pause request until a native call returned
(`src/supervision/loop-stall-watchdog.ts`, `classifyMainThread`), and `cpu_ms`
far below `silent_ms` says the loop was waiting, not computing (311 251 ms
silent, 5 279 ms CPU on the worst record; the same ratio holds on 32 of the 33
records). A synchronous `node:sqlite` statement cannot be interrupted: SQLite
steps the payload through `accessPayload` → `pread`, V8 runs no JavaScript — and
serves no debugger pause — until the statement returns. The stack the watchdog
records is the JavaScript that resumes when it finally returns, which is why the
top frame is `jobFromRow` and not an "inside native call" marker.

On the live ledger at the time of writing
(`~/.gru-command/ledger/ledger.db`; `node tools/measure-table-payloads.mjs`):

```
jobs                rows   1290  bytes    14.10 MiB  per row  11462  top: briefing=14075KiB, title=79KiB, target_ref=54KiB
worktrees           rows   1321  bytes     0.48 MiB  per row    379  top: path=116KiB, sha=52KiB, branch=49KiB
rounds              rows     46  bytes     0.01 MiB  per row    258
lens_states         rows    414  bytes     0.04 MiB  per row    110
agents              rows   1467  bytes     0.53 MiB  per row    380  top: session_file=299KiB
decisions           rows   1285  bytes     0.89 MiB  per row    726  top: reason=448KiB
notifications       rows   2810  bytes     1.43 MiB  per row    535  top: detail=823KiB
events              rows 109633  bytes   155.89 MiB  per row   1491  top: payload=152328KiB
job_obligations     rows   1285  bytes     1.08 MiB  per row    884
pending_directives  rows     80  bytes     1.18 MiB  per row  15484  top: contract_snapshot=1007KiB
events round.specialist-started   rows 94  payload 7 KiB  max 87 B
```

`briefing` is 14 075 KiB of the jobs table's 14.10 MiB — 97 % of the table's
bytes in one column, 11 462 bytes per row on average. Read cost, same ledger,
warm page cache (`node tools/measure-board-snapshot.mjs`):

```
  SELECT *              57.3 ms   1290 rows  14.6 MB of JS rows
  without briefing       5.4 ms   1290 rows   0.6 MB of JS rows
```

24× the bytes and ~10× the time, for a column none of these callers reads. That
is what it costs to copy the rows into the process from a warm cache. It is not
a count of the pages SQLite reads: see the page-read section below.

The out-of-process read is fast because it is a *different read*: one fresh
process, one pass, a warm unified buffer cache, no repeated re-read and no
248 MB (peak 910 MB) footprint of its own. The two measurements do not
contradict each other; they measure different loads on the same bytes. What the
service did to itself at base was the load: every pass re-materialised the whole
`briefing` column through overflow pages, on the loop, on every board push (a
snapshot is scheduled on **every bus event**, 150 ms debounce,
`src/board/server.ts` `schedulePush`).

**What is and is not shown.** The capture shows where the main thread was: in
`StatementSync::All`, partly paging in overflow data. That the briefing is most
of the table's bytes, and that `SELECT *` copied all of it into the process, is
measured. Why one such read could take minutes on the busy host is inferred, not
reproduced: no test here, and no fixture run on an idle host, produces a 30 s
wait. How much of that time went to reading pages and how much to copying is not
measured. The two changes remove both for the job reads, copying first (#628)
and then the briefing's pages (migration 42). Whether that is enough to stop the
stalls is for the live record to show after a deploy.

## Narrowing the read, then moving the briefing out of the row

SQLite stores a row as one record, with the values in the table's column order.
What does not fit the page goes to a chain of overflow pages, each pointing to
the next, so reading a value stored beyond the briefing means walking that
chain. `briefing` was added by `ALTER TABLE` **before** `display_name`,
`deliverable`, `commissioner`, `target_ref`, `target_sha` and `parent_job_id`
(`src/ledger/db.ts`), so those six sat behind it. A NULL takes no bytes and is
known from the record's header; only a value that is not NULL forced the walk.

So #628's narrower projection:

* **removed** copying the briefing text into the process: one `listJobs` over
  the fixture materialises 414 256 characters of JSON instead of 13 391 168;
* **did not remove** reading the briefing's overflow pages, for every row with
  any of those six set: the same `vdbeColumnFromOverflow → accessPayload →
  pread` path the capture shows.

On a copy of the live ledger, before migration 42 (1 290 jobs, 1 235 of them
with one of the six set), one read of the whole table cost these page-cache
misses (`sqlite3`, `.stats on`, a new process for each query), measured by the
review of #628: `*` 3 870, the shared projection **3 809**, only the nine
columns stored before `briefing` 842. On a fixture with all six NULL the shared
projection cost the same as those nine columns, which is what showed the cause.

### Migration 42

`job-briefing-table` creates `job_briefings (job_id, briefing)`, copies every
non-null `jobs.briefing` into it and sets the column to NULL, in one
transaction. The column stays, always NULL (dropping it would rewrite every row
again), and two triggers refuse text written into it. Every read of the text
joins the side table and every write goes to it in the job row's transaction. A
ledger on an older migration prefix still uses the column.

`node tools/measure-briefing-pages.mjs` builds a ledger on the previous schema
(1 157 jobs, an 11 200-character briefing each, every later column set),
measures it, migrates it and measures again:

| | before (schema 41) | after migration 42, no `VACUUM` | after a `VACUUM` (comparison only) |
|---|---|---|---|
| page-cache misses, `SELECT *` | 3 487 | 1 173 | 91 |
| page-cache misses, the shared read | 3 487 | **1 173** | 91 |
| page-cache misses, the nine columns before `briefing` | 1 173 | 1 173 | 91 |
| `jobs` leaf pages / overflow pages | 1 157 / 2 314 | 1 157 / **0** | 78 / 0 |
| database file | 14.3 MiB | 27.9 MiB (2 314 pages free) | 14.6 MiB |

Page counts can differ by a page or so between SQLite versions.

**Without a `VACUUM` the read still benefits:** there is no chain left to walk,
and the shared read costs a third of what it did. It does not reach what a
packed table costs. After the update `jobs` still has as many leaf pages as
before, 1 157, now holding one small row each. The file grows by about
the size of the briefings, which are copied before their old pages are freed;
later writes reuse those free pages.

**The migration runs no `VACUUM`:** that rewrites the whole file under an
exclusive lock while the service boots. Two follow-ups are possible and are not
done here: rewriting only the `jobs` table (SQLite's table-rebuild procedure, in
a later migration) would pack it without touching the rest of the file; a
`VACUUM` run with the service stopped would also give the free pages back.

**Older builds.** A build without migration 42 refuses the migrated ledger when
it opens it (the unknown-version guard in `LedgerDb`), before it reads a job. No
copy of the ledger is made before migrating: `docs/LEDGER.md` says what rolling
back takes.

## Candidates, ruled in or out

**In — the briefing payload on every shared job read.** From the evidence
above: the sampled native stack is `StatementSync::All` / `vdbeColumnFromOverflow` /
`pread`, the resumed JS frame is `jobFromRow`, and the column the callers never
use is 97 % of the table's bytes. #628 narrowed these reads (`JobSummary`), so
they stopped copying the text; a caller that needs it asks for
`getJobWithBriefing` / `listJobsWithBriefings` / `listLegacyDeliveredJobs`.
Migration 42 moved the text beside the row, so the narrowed reads no longer page
through it either (above).

**In — the board snapshot's per-job statement fan-out.** On the live ledger at
base `8151ff2a`, one steady-state snapshot issued 4 140 statements; the shapes
that account for 4 100 of them are per-job or per-round
(`SELECT id FROM rounds WHERE job_id = ?` 2 580 = 2 × 1 290 jobs;
`SELECT * FROM worktrees WHERE job_id IS ?` 1 290; `SELECT * FROM rounds WHERE
id = ?` 92; `SELECT * FROM lens_states WHERE round_id = ?` 92;
`SELECT * FROM events WHERE round_id = ? AND kind = 'round.specialist-started'`
46). Every one is a synchronous native call on the loop. The board renders every
job, so these reads now run once per relation, batched.

**Out — a SQLite lock or busy wait inside `node:sqlite`.** `src/ledger/db.ts`
builds one `DatabaseSync` with no `timeout`, so the connection's busy handler is
0 ms: it does not wait for a lock, it throws.

```
PRAGMA busy_timeout                                →  { timeout: 0 }
read while another process holds BEGIN IMMEDIATE   →  0.2 ms, ok (WAL reader)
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
trees on the same device does make those `pread`s slower. But slimming cannot
account for the 14 records in the 2026-11-26 14:10–14:25Z window — no
`slimJob`/`drain` frame appears in any of them — and slimming is itself one of
the `getJob`/`listJobs` callers #628 narrowed.

**Out — a bigger cache, a longer timer, a retry.** None of them removes the
read; each moves the same 14 MB somewhere else.

## The reproduction a reviewer can run

```sh
npm run build                                            # the reports run against dist/, like the service
node tools/measure-board-snapshot.mjs --fixture          # the regression test's 1 157-job fixture
node tools/measure-board-snapshot.mjs --fixture --rounds 5 --lanes 5
node tools/measure-briefing-pages.mjs                    # page reads before and after migration 42 (needs sqlite3)
npx vitest run test/ledger-shared-reads.test.ts          # the pinned regression (fails on #628's base by assertion)
npx vitest run test/ledger-job-briefings.test.ts         # where the text is stored, and every ledger read of it
```

For a real ledger, leave `--fixture` off: the tool copies
`~/.gru-command/ledger/ledger.db` (or `--db <path>`) with `VACUUM INTO` and
measures the copy. `node tools/measure-table-payloads.mjs [--db <path>]` reads a
ledger read-only and prints which table owes the bytes.

To measure a base commit, build that tree and run this copy of the tool in it.

`test/ledger-shared-reads.test.ts` seeds 1 157 jobs with ≈11 KB briefings
(≈13 MB, the live shape), spies the SQL `node:sqlite` actually runs, and asserts

* no on-loop path it drives (board snapshot, mailbox projection, the GitHub
  poll's tracked-lane read, one Silas digest, the two shared candidate scans,
  `listJobs` and `getJob`) issues a statement that selects `briefing` — by name
  or by `*` — and each candidate scan returns the fixture job of its shape
  without that field. The other pollers and passes read through `listJobs` /
  `getJob`, whose result type has no `briefing`, so the type check covers them;
* the shared projection is every `jobs` column but `briefing` (a later column
  cannot silently drop out);
* a shared read materialises < 1 MiB over the same 1 157 jobs whose stored
  briefings are > 12 MB (the text it no longer copies);
* `getJobWithBriefing` still selects the text, and `planLegacyReportBackfill`
  still classifies a legacy lane by its briefing text;
* a steady-state board snapshot is 37 statements and stays 37 whether each job
  carries one round and one lane or five of each;
* a cold pass stays ≤ 6 statements per job plus 40, none of them a briefing read;
* the board shows all 1 157 jobs with the fields it shows today, and the
  poller's tracked-lane set is complete at that scale.

A timing bound is deliberately **not** part of it: on an idle host the base
commit reads the fixture's briefings in tens of milliseconds, so no honest
wall-clock assertion could fail before the fix or prove anything after it. The
SQL shape and the materialised payload are what changed. For pages and storage,
`test/ledger-job-briefings.test.ts` asserts that after migration 42 no `jobs`
row has an overflow chain, with large briefings and the later columns set; that
every stored briefing survives the migration byte for byte; and that a build
without the migration refuses the ledger.

Overlaid on base `8151ff2a` (the job's `gc-stall-job-read-red` verify scope), the
three named cases fail with `AssertionError`: 8 statements selecting `briefing`
where the test requires none; 9 289 steady statements where it pins 37;
13 391 168 characters materialised where it bounds 1 048 576. Three more cases
fail there too (the shared projection is `*`, the cold pass is 18 551
statements, and `getJobWithBriefing` does not exist yet); the board-fields and
backfill cases pass on both sides, as guards should.

## The numbers, each with its derivation

SQL is counted by wrapping `DatabaseSync.prototype.prepare`/`exec`.
**Steady-state** = the board snapshot after a first one; **cold** = the first
snapshot on a new connection, which also runs the first mailbox projection.
They are different measurements and are never added together.

### The fixture

1 157 jobs, every row `working` with a GitHub PR, an 11 200-character briefing,
and one round and one lane unless the row says five. `node
tools/measure-board-snapshot.mjs --fixture [--rounds 5 --lanes 5]` prints each
line. Base is `8151ff2a`; `main` at `99cab981`, merged into #628, prints
the same base counts.

| pass | base statements | since #628 | briefing-selecting, base → since #628 |
|---|---|---|---|
| steady-state board snapshot | 9 289 | **37** | 1 → **0** |
| … five rounds and lanes per job | 32 429 | **37** | 1 → **0** |
| cold board snapshot | 18 551 | **5 831** | 2 → **0** |
| … five rounds and lanes per job | 50 947 | **5 831** | 2 → **0** |
| one mailbox projection on its own | 9 262 | **5 793** | 1 → **0** |
| the GitHub poll's tracked-lane read | 1 158 | 1 158 | 1 → **0** |
| one Silas digest | 33 557 | 33 557 | 1 → **0** |

How the counts add up (one round and one lane):

* base steady 9 289 = 33 other statements + 9 256 of fan-out: 2 314 round-id
  reads, 2 314 round rows and 2 314 lens reads (`listRounds` twice per job),
  1 157 lane reads and 1 157 specialist-start reads (one per round);
* the steady 37 since #628 = the same 33 + 4 batched reads (`rounds`,
  `lens_states`, `worktrees`, specialist starts);
* cold 5 831 = 37 + 5 793 for the first mailbox projection + 1
  `PRAGMA table_info(jobs)`, run once per connection to resolve the projection.
  Base cold 18 551 = 9 289 + 9 262;
* mailbox projection 5 793 = 5 reads for each of the 1 157 non-terminal jobs
  (5 785) + 8. Base has 3 more per job, for that job's newest round;
* tracked-lane read 1 158 = 1 `listJobs` + 1 `listWorktrees` per job;
* Silas digest 33 557 = 29 per job + 4. Neither change lowers the count; #628
  removed the briefing from the one job read.

The payload moved with it: one `listJobs` over the fixture materialises 414 256
characters of JSON, against 13 391 168 at base. Migration 42 changes none of
these counts.

### The live ledger, at the time #628 was built

Measured on a copy of the live ledger (1 290 jobs, most of them terminal) while
#628 was built; not re-derived since (see the note at the top). Base is
`8151ff2a`.

| pass | base | #628 as then built | derivation |
|---|---|---|---|
| steady-state statements | 4 140 | **44** | `node tools/measure-board-snapshot.mjs` on each tree |
| … of which per-job/per-round fan-out | 4 100 | **0** | 2 580 + 1 290 + 92 + 92 + 46 = 4 100 (shapes the tool printed at base) |
| … of which select `briefing` | 1 | **0** | the tool's `statement(s) selecting briefing` count |
| cold statements | 6 166 | **1 790** | the tool's `first snapshot` line |
| … of which select `briefing` | 5 | **0** | same |

Its steady-state count, 44, was above the fixture's 37 because the live ledger
pages a longer event history. The pinned number is the fixture's, which depends
on the fixture alone.

## Who still reads the briefing, and why

The rule is *no briefing a caller does not use*, not "no briefing at all". Each
read below asks for the text by name, for one job on one request or step, or in
the one-shot backfill CLI, and since migration 42 each joins `job_briefings`.
None is part of a board, mailbox, poll or digest pass. The Silas deterministic
pass also acts on pending work (review handoffs, directive and re-brief
requests, open closeouts), and acting on one can reach some of these reads, for
that one job.

| read | what uses the text |
|---|---|
| `LedgerApi.acceptCreationContinuation` | refuses a continuation with no original briefing; compares its hash with the request's |
| `LedgerApi.effectiveContract` | renders the contract from it. Its callers (directive admission and authority checks, the contract readback, resume, blind admission) each ask about one job |
| `LedgerApi.addJobAmendment` | no briefing, no amendment; the accepted text renders from the original bytes |
| `LedgerApi.markPipelineAdmitted` | the committed job must carry the accepted entry's exact briefing |
| `LedgerApi` writes (`addJob`, `setJobBriefing`, `applyReportBackfill`) | the written row is returned with its briefing |
| `admitBlindReview` (`src/dispatch/blind-review.ts`) | derives the blind isolation rule |
| `routeFixDirectiveToMinion` (`src/dispatch/fix-directive.ts`) | re-briefs when a resumed session has no contract |
| `setupRound` (`src/dispatch/perkins.ts`) | a complete review refuses without a briefing or spec; the frozen review inputs render it |
| `reconcileClaim` and `admit` (`src/dispatch/pipeline.ts`) | adoption only when the committed row carries the accepted briefing |
| `requestCreationContinuation` (`src/dispatch/service.ts`) | the continuation identity hashes it; the continuation dispatches that text again |
| `claimJobMinion` (`src/provider-recovery/resume.ts`) | the interrupted session's re-brief |
| `submitResult` (`src/briefing-review/service.ts`) | the lens job's briefing must carry the review markers |
| `closeEndedLensJob` (`src/dispatch/durable-reconcile.ts`, #612) | binds a delivered lens job that never submitted a result to its review by the markers; a lens whose result was accepted is bound by that result, with no briefing read |
| `planLegacyReportBackfill` (`listJobsWithBriefings`, `listLegacyDeliveredJobs`) | classifies a legacy lane by its text (CLI only) |
| HTTP job writes (board status and administrative closeout, the PR link, the canceled-request closeout) | the response is the whole job record (`requireJobWithBriefing`) |

`listLegacyDeliveredJobs` is the one *candidate* scan that still reads the
text. The other candidate scans, `listInterruptedDispatchCandidates` and
`listInterruptedLaneLessDispatchCandidates` among them, read the shared row and
map it with the summary mapper — the regression test drives those two.

## The wider on-loop inventory: what changed, what was left

Row payloads are the live-ledger table above.

| family (top frames in the 33 records) | measured row payload | what changed |
|---|---|---|
| `jobFromRow` (20) — `SELECT * FROM jobs` | 14 075 KiB of `briefing` in a 14.10 MiB table, 11 462 B per row | **changed**: the shared read no longer copies the briefing (#628; the test pins <1 MiB materialised over the fixture) and, since migration 42, no `jobs` row carries it, so no job read pages through it |
| `worktreeFromRow` (2) — `listWorktrees({ jobId })` per job | 0.48 MiB over 1 321 rows, 379 B each | **changed for the board only (statements, not bytes)**: one `listWorktreesByJob()` read per snapshot replaces one statement per job; the pollers and the digest still read per job (below) |
| `listRounds` (3) — `listRounds(jobId)` per job | 46 rounds × 258 B + 414 chips × 110 B | **changed for the board and the mailbox projection (statements)**: `listRoundsByJob()` and, on the board, `specialistStartsByRound()`. The projection now also reads finished jobs' rounds, which its loop skips. The digest still reads per job (below) |
| `projectMailbox` (4) — per-job evidence reads | obligations 1.08 MiB/1 285 rows, decisions 0.89 MiB/1 285, directives 1.18 MiB/80 rows at 15 484 B each | **left, named**: 5 indexed reads per non-terminal job on the fixture, none a briefing read; the board caches the projection between writes |
| `agentFromRow` (2) — `listAgents()` | 0.53 MiB over 1 467 rows, 380 B each | **left**: the board renders every agent row; one row is 30× smaller than one briefing |
| `decisionFromRow` (1) — `listDecisions()` | 0.89 MiB over 1 285 rows, 726 B each | **left**: the board asks for at most 50 active decisions and renders them |
| `notificationFromRow` (1) — `findNotificationByKind` | 1.43 MiB over 2 810 rows, 535 B each | **left**: one row per call, found through an index |
| `eventFromRow` (1) — `latestJobEvent` / `currentPhaseStart` | 155.89 MiB over 109 633 rows, 1 491 B per row | **left**: the table is large, but each read walks one job's events through `idx_events_job` |
| `SilasDriver.trigger` → the deterministic pass | `listJobs()` (now the shared row) + the per-job reads below | **changed by the narrowing only**: its reads over every job carry no briefing text, and the narrowing changes which columns they select, not how many statements run. Acting on one pending request, handoff or closeout can still read that job's full row (above) |

## What this fixes, and what it does not

Removed from the loop: on every shared and candidate job read except the
backfill's, copying the briefing text into the process (#628) and reading its
pages (migration 42); and the board snapshot's per-job
rounds/lanes/specialist-start fan-out (#628).

Left after migration 42, and not claimed as solved:

* the `jobs` table's leaf pages stay sparse, one row each on the fixture, until
  the table is rewritten or the file vacuumed (above);
* the board's pipeline view reads every pipeline entry with `SELECT *`
  (`listPipelineEntries`), including each entry's own `briefing` column in
  `pipeline_entries`, when the board asks for it. The fixtures here have no
  pipeline, so none of the counts above includes it, and it was not measured.

Still issued per job, named so they are not mistaken for solved:

* the GitHub poll's `trackedLanes` (`src/dispatch/github-poll.ts:474`) — one
  `listWorktrees({ jobId })` per job in a trackable status: **1 157
  statements** over the fixture. The GitLab poll's
  (`src/dispatch/gitlab-poll.ts:390`) does the same for each such job whose PR
  link is a supported GitLab merge request. Each is an index read of that job's
  lanes (`idx_worktrees_job`), with no `briefing`;
* `computeSilasDigest` (`src/dispatch/silas-driver.ts:1519`) — on the fixture,
  29 statements per non-terminal job: 22 that read `events`, 3 for
  `listRounds` with one round (2 more for each further round), 2 on
  directives, 1 on amendments and 1 on agents. For every finished job it also
  issues one `listWorktrees({ jobId })`, and more only while that job still
  holds a lane;
* `projectMailbox` — 5 per non-terminal job on the fixture (implementer,
  latest delivery event, obligations, active decisions, directives), more for
  a job whose state adds evidence;
* lane slimming (`src/worktrees/slimming.ts`) — for each delivered report job,
  a lane read and an event read, then for each lane still to slim the idle
  checks, a narrow `getJob` among them.

None of these selects `briefing` and none is inside the board-snapshot pin. The
mailbox and digest reads counted on the fixture all go through an index. They
are further costs on these paths. The chat-turn settle path (#597) and
the shutdown/session-lock path are other heists' scopes.

## What the review rounds changed here

Reviewers read earlier heads of #628. What they found, all fixed:

* two shared candidate scans (`listInterruptedDispatchCandidates`,
  `listInterruptedLaneLessDispatchCandidates`) still mapped a full job row —
  they now map the shared row. The test's checks of what they return ran over
  empty lists until a later review: its fixture had no job of either shape. It
  has one of each now;
* this document said the narrowed read no longer paged through the briefing.
  The same review measured page reads on a copy of the live ledger and showed
  that it still did wherever a later column was set. Migration 42 is the fix for
  that;
* the native capture was quoted as six `pread` samples; it is **3** (of 13
  main-thread samples, all inside `StatementSync::All`), and the recount script
  is above;
* "the per-job fan-out is gone" was broader than the code — it is the board
  snapshot's fan-out and the payload that are gone, and the remaining per-job
  reads are named above;
* steady-state and cold passes were presented as one column — they are separate
  measurements on separate rows;
* the split heavy verification groups did not cover the heavy phase — they now
  name every file of `heavyTestPaths()` once each and provision the locked
  property fixture as CI does;
* HTTP job-write responses had quietly lost `briefing`. The status and PR-link
  answers were restored in that round, but the administrative closeout answer
  was still missing it until a later pass; all of them now take the full read,
  and the board and dispatch server tests assert the field.

## #705: what the process waits for

The freezes went on after migration 42. This section is the #705 diagnosis:
what is proven, what is likely, and what is still open. The numbers are
aggregates of the live instance's log and the Mac's power log, read on
2026-12-16; reproducing them needs those files.

### The record, 30 November – 15 December

```sh
grep -h "event-loop stall detected" ~/.gru-command/logs/launchd.err.log \
  | jq -c 'select(.ts >= "2026-11-30" and .ts < "2026-12-17")' > /tmp/stalls-705.jsonl
grep -h "main thread went silent" ~/.gru-command/logs/launchd.err.log \
  | jq -c 'select(.ts >= "2026-11-30" and .ts < "2026-12-17")' > /tmp/silences-705.jsonl
wc -l < /tmp/stalls-705.jsonl          # 93 stalls (30 s or more)
wc -l < /tmp/silences-705.jsonl        # 405 silences (10 s or more)
jq -r '.ts[0:10]' /tmp/stalls-705.jsonl | sort | uniq -c
#  1 11-30  28 12-01  11 12-02  9 12-03  3 12-04  5 12-06
#  9 12-07   6 12-08   5 12-09 12 12-10  1 12-12  3 12-15        = 93
jq -r '.main_thread' /tmp/stalls-705.jsonl | sort | uniq -c
#  88 inside-native-call   3 running-javascript   2 unknown
jq -s '[.[] | select(.cpu_ms != null)] | [(map(.cpu_ms) | add), (map(.silent_ms) | add)]' /tmp/stalls-705.jsonl
#  [248974, 8296543]: CPU for 3% of the silent time
jq -s '[.[] | .watchdog_lag_ms // empty] | [min, max]' /tmp/stalls-705.jsonl
#  [17, 5167]
```

In a stall the main thread sat inside one native call, the process used the
CPU for about 3% of the silence, the watchdog thread's own timer was up to
5 s late, and requests for a stack were served 1–30 s late, several times
within one stall. The process was waiting, not computing. It was not waiting
on the ledger: the log has no `database is locked`, `SQLITE_BUSY`,
`SQLITE_PROTOCOL` or `disk I/O error` line. It was not waiting on memory: the
machine had no swap in use and the service had read one page back from disk
since it started.

### Proven: the service ran in a class macOS throttles

`man launchd.plist`, on `ProcessType`: with none set, "the system will apply
light resource limits to the job, throttling its CPU usage and I/O
bandwidth"; `Standard` is the same as none; `Interactive` jobs "run with the
same resource limitations as apps, that is to say, none". The October change
from `Background` to `Standard` (commit 32a39fc4) asked for normal priority;
`Standard` does not give it.

```sh
launchctl print gui/$(id -u)/com.gru-command.service | grep "spawn type"
#  spawn type = daemon (3)          ← Standard; Interactive reads "interactive (4)"
```

On the live service every second of CPU time was counted in the utility
class (`proc_pid_rusage`, `ri_cpu_time_qos_utility`: 186.6 s of 186.6 s),
at scheduling priority 20, where apps and terminals run at 31. Two
throwaway launchd agents, one `Standard` and one `Interactive`, ran the same
program and showed the same split: `daemon (3)` at 20, `interactive (4)` at
31. On a charged battery under heavy load (load average 30–34) their timings
matched each other and a terminal's: the throttle cost nothing measurable
then.

### Proven: the long freezes came with a nearly empty battery

The Mac's power log (`pmset -g log`) is kept for about a week. When this was
first read, on 16 December, it covered the 168 hours before. Its
battery warnings mark when the battery reached 10% (`Warning level: 2 …
cap: 10`), nearly empty (`Warning level: 3`), and when the warning ended
because the charger went in (`Warning level: 1`, with the charge then):

```sh
pmset -g log | grep -E 'BatteryHealth.*Warning level'
pmset -g log | grep -E 'Using (AC|Batt) ?\(Charge: ?[0-9]+'   # the charge, every few minutes
```

In those 168 hours, 23 silences of 30 s or more were not next to a sleep.
22 of them came while the battery was at or below 10%; those stretches add
up to about 2.4 hours, 1.4% of the time. The 23rd began 2 min 14 s after the
charger went in at 1% and woke the Mac. Of the six times the battery fell to
10%, the four that went on to 1–4% had freezes and the two that ended at
5–6% had none. In one of them the service was idle (only its five-minute
ticks ran) and the system log kept writing every few seconds, so the Mac was
not asleep.

### 16 December: what other programs did while the service froze

The battery fell from 10% to 2% in about 18 minutes, and then the charger
went in. In that time the service's main thread was silent twice, for 4 min
19 s and 6 min 2 s, inside ledger reads (the board snapshot, the job list,
the mailbox). Each stack request was served 18–115 s late, and the process
used 3.4–3.8 s of CPU in each silence. Three silences of about 13 s
followed, the last ending 2 min 15 s after the charger went in. In the nearly
three hours before, there was no silence, although our test suites loaded
the Mac on battery for 44 minutes of them.

Programs in the normal class, the agents' sessions started from terminals,
kept working through both silences: their transcripts grew by dozens of
entries in each. They were slowed too. The short shell commands they ran
(`cat`, `grep`, `git log` and the like, one process each), from the time
between the command and its result in their transcripts:

| When | Commands | Median | 90th percentile | Longest |
| --- | --- | --- | --- | --- |
| The hours before, battery above 10% | 217 | 0.04 s | 0.46 s | 4.6 s |
| Battery at 10% or below | 21 | 2.9 s | 8.2 s | 27 s |
| The 45 minutes after, charger in | 39 | 0.05 s | 0.91 s | 3.1 s |

`pmset -g batt` from a terminal took 0.5–2.3 s at 3%, against 14 ms at 84%.

The load average was near 280 in that window, most of it our own test
suites. That is a confounder: the load before that window is not recorded, so its
share in the slowdown is not ruled out. What the numbers do show: near an
empty battery every program slowed, by about seventy times for a short
command, but programs in the normal class finished in seconds while the
service's main thread stopped for minutes.

### Likely, not proven

That macOS slows a job in the utility class much harder than the normal
class when the battery is nearly empty, so the service stops where an app
only slows. 16 December fits that, and it narrows the claim for
`Interactive`: the unit change is likely to shorten these freezes to the
slowness every program has then, not to remove it. Plugging in the charger
is the only sure remedy. The record does not show the scheduler's
decisions. A low-battery test was left out on purpose: it would mean
draining the owner's battery under load. The stall record below gives the
same answer from real freezes.

### Open

* The 1 December cluster (16 stalls between 18:56 and 20:51) came before the
  power log starts. A second cause is not ruled out.
* A smaller contributor: a synchronous child process on the main thread.

```sh
jq -c 'select([(.stacks // [])[].frames[]] | any(test("^(spawnSync|execFileSync|execSync) ")))' \
  /tmp/silences-705.jsonl | wc -l     # 63 of 405 silences (5 of 93 stalls)
```

| Where the main thread waited (innermost GC frames) | Silences | Median | Longest |
| --- | --- | --- | --- |
| `spawnGit` ← `runGitSteps` ← `resolveBase` ← `finishSweep` (lane cleanup) | 53 | 12.3 s | 76.2 s |
| `spawnGit` ← `deleteBranchContained` ← `finishSweep` | 4 | 15.2 s | 76.2 s |
| `reviewDirectoryTree` ← review build identity | 3 | 12.6 s | 12.7 s |
| `spawnGit` ← `gitmodulesEntries` ← `submoduleWork` | 1 | 76.2 s | |
| `spawnGit` ← `resolveBase` ← `assertAutomaticReleaseProofs` | 1 | 24.6 s | |
| `spawnGit` ← `runGit` ← `assertNoOperationInProgress` | 1 | 18.3 s | |
| `githubPrHead` ← `resolveFreshPrHead` (Perkins round set-up) | 1 | 71.5 s | |
| `git` ← `expiredRefs` ← `proposeExpiredWork` | 1 | 70.2 s | |

One silence can name more than one site. Most of these calls are bounded
(the fetch inside `resolveBase` by the lane remote timeout), but a bounded
wait on the main thread is still a freeze, and the `git` in `expiredRefs`
(`src/maintenance/expiry.ts`) had no timeout at all. #705 made the Perkins
head probe asynchronous; #707 moved the lane cleanup sites and
`expiredRefs` off the main thread (see *#707: lane cleanup off the event
loop* below). #713 moved `reviewDirectoryTree` off it (see *#713: review
build identity off the event loop* below).

### What #705 changed

* **The unit runs as `Interactive`**
  (`install/launchd/com.gru-command.service.plist.template`). It removes a
  throttle macOS puts on the service. It is likely to shorten these freezes
  to the slowness every program has near an empty battery, not to remove
  it; plugging in is the only sure remedy. What it costs: builds and tests
  that minions run now compete with the owner's apps as equals, as they
  would when started from a terminal. An existing install gets the new unit
  from `gru update` run in a terminal, which rewrites and reloads the unit.
  The board's Update Now, `gru roll`, and a `gru update` run inside the
  service (by a minion, say) cannot load it, and refuse such an update
  before pulling it, with that note.
* **Every silence** (`main thread went silent`) and stall now carries what the
  kernel counted across it, from the same one `getrusage` call per heartbeat
  that measured CPU before: `major_page_faults`, `voluntary_context_switches`,
  `involuntary_context_switches`, `block_reads`, and `load_1m`. On macOS the
  two switch counts and `block_reads` are null: its kernel does not split
  switches the way Linux does (a blocking wait of about a second, with 4 ms
  of CPU, counted no voluntary switch and 59 involuntary ones), and reading
  1.6 GB of files counted no block read.
* **Every stall record** carries `power` (`source`, `percent`, `charging`),
  `power_read_ms` and `service_class`. The power is read once, after the
  stall ended, off the event loop, and only for a stall long enough to be
  recorded: never during a silence, never for a sleep. `pmset -g batt` on
  macOS is given 30 s (it took up to 2.3 s near an empty battery) and is
  ended with SIGKILL a second later if it ignores SIGTERM. On Linux the
  reader takes `/sys/class/power_supply`, skipping a peripheral's battery
  (`scope` `Device`); a battery that reports no `capacity` has no percent.
  If no reading comes within 32 s the stall is recorded and its notice sent
  without one. It records no machine name, battery id or path. When it
  cannot be read, `power` is null and `power_note` says why.
* **At boot** the service logs `service process class` once, with
  `process_type`, `launchd_spawn_type`, `throttled_by_macos` and
  `installed_by_gru` (a warning while it is not `interactive`).
* **The stall notice** says what caused it only when the record shows battery
  power at 10% or below: "The Mac was on battery at 4%. Stalls like this one
  come when the battery is nearly empty: plug in the charger." Otherwise:
  "What caused it is not known." While a unit the installer made still runs
  as `Standard`, it adds: "Run `gru update` in a terminal once, so macOS stops
  slowing the service."
* **The Perkins head probe** runs `gh` off the event loop.

### #707: lane cleanup off the event loop

Of the sites in the table above, all but the review build identity and the
Perkins head probe were lane cleanup or `expiredRefs`. Since #707 none of
those runs on the main thread:

* **Every release** (the owner's, Silas's, the autopilot's, the disk
  budget's) asks origin off the event loop: its proof before anything is
  touched, and the fetch that judges the lane's branch just before the
  removal. A call to origin is bounded by the fetch bound; past it, a
  release other than the disk budget's falls back to the local HEAD and
  keeps the branch, and origin is not asked again in that resolution. The
  missing-tree reconcile and the swept-row heal ask the same way.
* **The checks** (an operation in progress, a sparse checkout, the
  submodule walk with its `.gitmodules` reads), the untracked listing, the
  branch judgement and the removal run off the event loop. Each local call
  is bounded by 120 s; a check past it refuses the release by name with the
  tree retained, and a judgement past it keeps the branch. The removal is
  not bounded (see [WORKTREES.md](WORKTREES.md), step 5).
* **`expiredRefs`** lists and measures the snapshot refs off the event
  loop, each call bounded by 120 s. A listing past it proposes nothing from
  that repository now and logs a warning; a measurement past it proposes the
  ref without a size.

What still runs on the main thread during a release, so #707 is not read as
"cleanup never blocks the service":

* **The snapshot** of the lane's tracked edits (`buildSnapshot`,
  `saveSnapshot`: `read-tree`, `add -u`, `write-tree`, `commit-tree`,
  `update-ref` on a copy of the lane's index). On a large lane with many
  edits this is the longest of what is left.
* **The process listing** of a release that pauses on a process (the
  owner's and Silas's): `ps`, and `lsof` on macOS. The disk budget's release
  lists off the event loop already.
* **The branch delete** after the removal: `rev-parse` and `branch -D`,
  2 s in all, so that nothing else runs between the removal and the
  registry's flip. Past 2 s git is stopped and the branch kept.
* **File reads** after the removal (what is left of the lane, and its
  folder in the repository's git folder) and the part-way path that removes
  a tree git left half removed (`removeLaneRemains`).
* Outside a release: **lane creation** resolves its base with a bounded
  fetch on the main thread, and the **accept path** of an expired snapshot
  (`rev-parse`, `update-ref -d`) is on it too.

### #713: review build identity off the event loop

The review runtime identity is the same bounded proof over held no-follow
descriptors: the Python enumerator walks the inherited descriptors, every
directory and file receipt is checked before and after its read, and every
selected path and the installed root are re-opened and re-checked before the
digest is returned. The service now uses `reviewRuntimeVersionAsync`
(`reviewServiceRuntimeIdentity` awaits it in Perkins round setup). Each
`reviewDirectoryTree` child is spawned asynchronously with a 20 s timeout and
32 MB output bound; timeout, output overflow or an abort immediately SIGKILLs
the child and rejects, and the proof generator unwinds every held descriptor.
Perkins passes its setup abort signal through the identity callback, so a
shutdown or supersession stops an in-flight scan instead of waiting out its
budget. (`reviewDirectoryTreeSync` keeps the blocking `spawnSync` driver for
the deterministic race-seam tests; its timeout keeps Node's default SIGTERM.)
After the child returns, parsing its bounded listing and (on macOS) the
selected-file reads and hashing still run synchronously; the 12.6 s walk was
the child scan. The identity is not cached: a cheap unchanged-build key could
miss changed bytes. On Linux the proof pass has no child scan and its
synchronous file reads are unchanged.

### At the next freeze

```sh
grep "event-loop stall detected" ~/.gru-command/logs/launchd.err.log | tail -1 \
  | jq '{ts, gap_ms, main_thread, cpu_ms, power, power_read_ms, service_class, load_1m,
         major_page_faults, voluntary_context_switches, involuntary_context_switches, block_reads}'
grep "service process class" ~/.gru-command/logs/launchd.err.log | tail -1
```

How to read it: battery power at 10% or below is the pattern above. A
`power_read_ms` of seconds says the whole Mac was slow when the stall ended.
Major page faults mean memory was read back from disk. On Linux, many
voluntary switches with block reads mean the process waited on the disk,
and many involuntary switches with little CPU mean the OS kept taking the
CPU away while it wanted it; on macOS those three are null and say nothing.

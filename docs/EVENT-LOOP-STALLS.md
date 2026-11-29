# Event-loop stalls: the job table read the briefing onto the loop

Diagnosis of the 30 s – 5 min freezes the owner sees on the board and in the
chat (job `gc-stall-job-read`). Every number below names the artifact and the
command it was derived from; nothing is restated from memory.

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

The stalls are one synchronous SQLite read on the service's single
`DatabaseSync` connection (`src/ledger/db.ts`), issued on the event loop:

```sql
SELECT * FROM jobs ORDER BY updated_at DESC, id            -- LedgerApi.listJobs
SELECT * FROM jobs WHERE id = ?                            -- LedgerApi.getJob
```

A sampled native stack of the stalled process catches the main thread in exactly
that read. Artifact: `~/.gru-command/logs/thread-capture-2026-11-26T14-12-10-636Z.txt`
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
unixRead` (the overflow-page payload of a large TEXT column) and **5** in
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

The payload is the point. On the live ledger at the time of writing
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

24× the bytes and ~10× the time, for a column none of these callers reads.

The out-of-process read is fast because it is a *different read*: one fresh
process, one pass, a warm unified buffer cache, no 14 MB-per-second re-read and
no 248 MB (peak 910 MB) footprint of its own. The two measurements do not
contradict each other; they measure different loads on the same bytes. What the
service does to itself is the load: every pass re-materialises the whole
`briefing` column through overflow pages, on the loop, on every board push (a
snapshot is scheduled on **every bus event**, 150 ms debounce,
`src/board/server.ts` `schedulePush`).

## Candidates, ruled in or out

**In — the briefing payload on every shared job read.** Proven above: the
sampled native stack is `StatementSync::All` / `vdbeColumnFromOverflow` /
`pread`, the resumed JS frame is `jobFromRow`, and the column the callers never
use is 97 % of the table's bytes. The fix narrows these reads (`JobSummary`);
a caller that needs the text asks for `getJobWithBriefing` /
`listJobsWithBriefings` / `listLegacyDeliveredJobs`.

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
trees on the same device does make those `pread`s slower. But the fan cannot
account for the 14 records in the 2026-11-26 14:10–14:25Z window — no
`slimJob`/`drain` frame appears in any of them — and slimming is itself one of
the `getJob`/`listJobs` callers this change narrows.

**Out — a bigger cache, a longer timer, a retry.** None of them removes the
read; each moves the same 14 MB somewhere else.

## The reproduction a reviewer can run

Everything below runs against a copy of the live ledger, never the live one
(`VACUUM INTO`).

```sh
npm run build                                   # the reports run against dist/, like the service
node tools/measure-board-snapshot.mjs           # what a board snapshot reads and issues
node tools/measure-table-payloads.mjs           # which table owes the bytes, per row

npx vitest run test/ledger-shared-reads.test.ts # the pinned regression (fails on base by assertion)
```

`test/ledger-shared-reads.test.ts` seeds 1 157 jobs with ≈11 KB briefings
(≈13 MB, the live shape), spies the SQL `node:sqlite` actually runs, and asserts

* no on-loop path (board snapshot, mailbox projection, GitHub poll, the two
  shared candidate scans, the ledger's shared reads) issues a statement that
  selects `briefing` — by name or by `*` — and none of them maps a full row;
* the shared projection is every `jobs` column but `briefing` (a later column
  cannot silently drop out);
* a shared read materialises < 1 MiB over the same 1 157 jobs whose stored
  briefings are > 12 MB (the diagnosed payload volume);
* `getJobWithBriefing` still selects the text, and `planLegacyReportBackfill`
  still classifies a legacy lane by its briefing text;
* a steady-state board snapshot is 37 statements and stays 37 whether each job
  carries one round and one lane or five of each;
* a cold pass stays ≤ 6 statements per job, none of them a briefing read;
* the board shows all 1 157 jobs with the fields it shows today, and the
  poller's tracked-lane set is complete at that scale.

A timing bound is deliberately **not** part of it: on an idle host the base
commit reads 14 MB in tens of milliseconds, so no honest wall-clock assertion
could fail before the fix or prove anything after it. The SQL shape and the
materialised payload are what changed.

`gc-stall-job-read-red` overlays the test on a `git archive` of base `8151ff2a`
and runs it there: the named cases fail with `AssertionError` (5 statements
selecting `briefing` where the test requires none; 9 289 steady statements where
it pins 37 of the fixture; 13 391 168 bytes materialised where it bounds
1 048 576), and the shared classifier records "3 named assertion(s) RED
behaviorally".

## The numbers, each with its derivation

Stock SQL was counted by patching `DatabaseSync.prototype.prepare`/`exec` and
running the same module against each tree — `tools/measure-board-snapshot.mjs`
for the live ledger, and the fixture probe used by the regression test for the
1 157-job fixture. **Steady-state** = the pass after the mailbox projection's
cache is warm; **cold** = the first pass, which also re-derives that projection.
They are different measurements and are never added together.

Live ledger (1 290 jobs at the capture above, most of them terminal):

| pass | base `8151ff2a` | this head | derivation |
|---|---|---|---|
| steady-state statements | 4 140 | **44** | `node tools/measure-board-snapshot.mjs` on each tree |
| … of which per-job/per-round fan-out | 4 100 | **0** | 2 580 + 1 290 + 92 + 92 + 46 = 4 100 (shapes printed by the tool at base) |
| … of which select `briefing` | 1 | **0** | the tool's `statement(s) selecting briefing` line |
| cold statements | 6 166 | **1 790** | the tool's `first snapshot` line |
| … of which select `briefing` | 5 | **0** | same |

The head's steady-state count on the live ledger is 44 rather than the fixture's
37 because the live ledger pages a longer event history (7 event pages vs 5);
the fixture number is the pinned one, because it is a function of the fixture
alone.

Fixture (1 157 jobs, every row `working`, ≈11 KB briefings, ≈13 MB):

| pass | base `8151ff2a` | this head | derivation |
|---|---|---|---|
| steady-state statements | 9 289 | **37** | `probe-fixture` against each tree / `test/ledger-shared-reads.test.ts` |
| … with 5 rounds + 5 lanes per job | 9 289 | **37** | the test's fan-out invariance case |
| cold statements | 18 551 | **5 831** | the probe's `A (1 round, 1 lane)` line; `cold mailbox` alone is 5 801 + the board's 30 |
| briefing-selecting statements | 1 per pass | **0** | the spy's `briefingReads` assertion |

The board's *own* share of a cold pass over the fixture is 37 statements; the
rest of the 5 831 is the mailbox projection's per-job evidence reads, named in
the next section.

## Who still reads the briefing, and why

The rule the change enforces is *no briefing a caller does not use*, not "no
briefing at all". These reads keep it, each an explicit
`getJobWithBriefing` / `listJobsWithBriefings` / `listLegacyDeliveredJobs` call
off the per-pass loop:

| read | line that uses the text |
|---|---|
| `src/ledger/api.ts` creation-continuation scope (2135) | 419 — refuses a continuation with no original briefing; 2139 — hashes it against the request's `briefing_sha256` |
| `src/ledger/api.ts` `effectiveContract` (3151) | 3153 — `renderEffectiveContract(job.briefing, …)` |
| `src/ledger/api.ts` `addJobAmendment` (3176) | 3185-3188 — no briefing, no amendment; the accepted text renders from the original bytes |
| `src/ledger/api.ts` pipeline commitment (12699) | 12701 — the committed job must carry the accepted entry's exact briefing |
| `src/ledger/api.ts` writes (`addJob` 2660, `setJobBriefing` 3133, `applyReportBackfill` 8807+) | the written row is returned with its briefing |
| `src/ledger/api.ts` `listLegacyDeliveredJobs` (8774) | the backfill's candidate scan: 139, 207 classify a legacy lane by its text |
| `src/dispatch/blind-review.ts` (223) | 228 — `deriveBlindIsolationRule({ briefing: parent.briefing, … })` |
| `src/dispatch/fix-directive.ts` (562) | 563 — `input.contract ?? job?.briefing` when a resumed session has no contract |
| `src/dispatch/perkins.ts` (5652) | 5663 — a complete review refuses without a briefing/spec; 5701 — the frozen review inputs render it |
| `src/dispatch/pipeline.ts` (369, 618) | 311 — adoption only when the committed row carries the accepted briefing |
| `src/dispatch/service.ts` (388) | 396 — the continuation identity hashes it; 478 — the continuation re-dispatches that text |
| `src/provider-recovery/resume.ts` (185) | 379-380 — the interrupted session's re-brief |
| `src/briefing-review/service.ts` (479) | 487 — the lens job's briefing must carry the review markers |

`listLegacyDeliveredJobs` is the one *candidate* scan that still selects the
text; it is a one-shot planning read (`planLegacyReportBackfill`), not a pass.
The two other candidate scans (`listInterruptedDispatchCandidates`,
`listInterruptedLaneLessDispatchCandidates`) read the shared row and map it with
the summary mapper — the regression test drives both.

## The wider on-loop inventory: what changed, what was left

| family (top frames in the 33 records) | measured row payload | this change |
|---|---|---|
| `jobFromRow` (20) — `SELECT * FROM jobs` | 14 075 KiB of `briefing` in a 14.10 MiB table, 11 462 B per row | **changed**: the shared read is the narrowed `JobSummary`; the payload test pins <1 MiB materialised over the same fixture |
| `worktreeFromRow` (2) — `listWorktrees({ jobId })` per job | 0.48 MiB over 1 321 rows, 379 B each | **changed (statements, not bytes)**: one `listWorktreesByJob()` read per board snapshot replaces 1 290 per-job statements; the bytes were never the cost |
| `listRounds` (3) — `listRounds(jobId)` twice per job | 46 rounds × 258 B + 414 chips × 110 B | **changed (statements)**: one `listRoundsByJob()` pair and one `specialistStartsByRound()` read per snapshot |
| `projectMailbox` (4) — per-job evidence reads | obligations 1.08 MiB/1 285 rows, decisions 0.89 MiB/1 285, directives 1.18 MiB/80 rows at 15 484 B each | **left, named**: ≈5 indexed reads per *non-terminal* job — 5 801 statements over the 1 157-job fixture, 0 of them a briefing read, cached between writes |
| `agentFromRow` (2) — `listAgents()` | 0.53 MiB over 1 467 rows, 380 B each | **left**: the board renders every agent row; one row is 30× smaller than one briefing |
| `decisionFromRow` (1) — `listDecisions()` | 0.89 MiB over 1 285 rows, 726 B each | **left**: same reason; bounded to active decisions and rendered in full |
| `notificationFromRow` (1) — `findNotificationByKind` | 1.43 MiB over 2 810 rows, 535 B each | **left**: one indexed row per call |
| `eventFromRow` (1) — `latestJobEvent` / `currentPhaseStart` | 155.89 MiB over 109 633 rows — **1 491 B per row**, indexed point reads | **left**: the total is large, the read is one row |
| `SilasDriver.trigger` → the deterministic pass | `listJobs()` (now the shared row) + one `listRounds(job.id)` per non-terminal job + ~10 indexed event point reads per job | **changed by the narrowing** (its `listJobs()` is the shared row); its per-job reads are named below |

## What this fixes, and what it does not

Removed from the loop: the `briefing` payload on every shared and candidate job
read (the `jobFromRow` family, 20 of 60 stacks), and the board snapshot's
per-job rounds/lanes/specialist-start fan-out (4 100 of the 4 140 steady
statements at base on the live ledger).

Still issued per job, named so they are not mistaken for solved:

* `trackedLanes` (`src/dispatch/github-poll.ts:470-477`,
  `src/dispatch/gitlab-poll.ts:386-391`) — one indexed `listWorktrees({ jobId })`
  per trackable job: **1 157 statements** over the 1 157-job fixture (measured by
  the fixture probe), each a single indexed row, no `briefing`;
* `computeSilasDigest` (`src/dispatch/silas-driver.ts:1517` and the digest's
  event reads) — one `listRounds(job.id)` per non-terminal job plus ~10 indexed
  point reads per job;
* `projectMailbox` — the per-job evidence reads in the table above;
* lane slimming — one narrow `getJob` per candidate job.

None of them selects `briefing`, none is bounded by the board-snapshot pin, and
each is an indexed read of small rows. They are the next-order cost on these
paths, and they are the reason the sentence "the per-job fan-out is gone" is
false: what is gone is the board's fan-out and the payload. The chat-turn settle
path (#597) and the shutdown/session-lock path are other heists' scopes.

## What the review rounds changed here

Four independent reviewers read an earlier head of this change (a blind
adversarial lens, edge cases, verification against the approved intent, and
intent alignment). Their findings are the reason this document labels its
numbers the way it does; every one was accepted and fixed:

* two shared candidate scans (`listInterruptedDispatchCandidates`,
  `listInterruptedLaneLessDispatchCandidates`) still mapped a full job row —
  they now map the shared row, and the regression test drives both;
* the native capture was quoted as six `pread` samples; it is **3** (of 13
  main-thread samples, all inside `StatementSync::All`), and the recount script
  is above;
* "the per-job fan-out is gone" was broader than the code — it is now the board
  snapshot's fan-out and the payload that are gone, with the remaining per-job
  reads named;
* steady-state and cold passes were presented as one column — they are separate
  measurements on separate rows, per ledger;
* the split heavy verification groups did not cover the heavy phase — they are
  generated from `heavyTestPaths()` (73 files) and provision the locked property
  fixture as CI does;
* HTTP job-write responses had quietly lost `briefing` — they take the explicit
  full read for their one job, and two existing tests assert the field.

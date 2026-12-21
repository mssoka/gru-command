# The pipeline (pending work)

The pipeline is the durable queue of approved heists that are not dispatched
yet. An entry holds one complete briefing in the ledger. The service admits it
as a normal heist when nothing blocks it and a resident worker slot is free.

Gru keeps pending work here, never only in conversation or notes: a briefing
that lives in a chat context is lost when the context is compacted, and an
entry in the ledger is not. Gru's side of this is in
[`roles/gru.md`](../roles/gru.md) ("The pipeline (pending work)"). Intake
approval enqueues its frozen heists through the same service
([INTAKE.md](./INTAKE.md)).

Source of truth: `src/ledger/pipeline.ts` (vocabulary and evaluation),
`src/ledger/api.ts` (persistence), `src/dispatch/pipeline.ts` (the admitting
consumer) and the `/api/pipeline` routes in `src/dispatch/server.ts`. There is
no `config.toml` key for it.

## Endpoints

Every route needs `Authorization: Bearer <token>`, the instance `[auth]` token.
A missing or wrong token answers `401 unauthorized` (`503 not_configured` when
the instance has no token). A build that does not host the queue answers
`503 pipeline_not_hosted`. A task profile refused at enqueue is
`422 task_profile_refused` (see `profile` below). Any other refusal is
`400 bad_request` with a `detail` for a malformed field or an entry state that
refuses the action. An enqueue conflict is `409 conflict` and an unknown entry
read is `404 not_found` (both below).

| Route | Does |
|---|---|
| `POST /api/pipeline/enqueue` | accepts one briefing as a `waiting` entry |
| `GET /api/pipeline` | lists the active entries, compact, with live state and reason |
| `GET /api/pipeline/entries/<id>` | reads one entry in full, briefing included |
| `POST /api/pipeline/entries/<id>/hold` | holds an entry |
| `POST /api/pipeline/entries/<id>/clear-hold` | releases a hold |
| `POST /api/pipeline/entries/<id>/cancel` | cancels an entry that is not admitted |
| `POST /api/pipeline/entries/<id>/correction` | attaches the one correction the entry's dispatch will carry |
| `POST /api/pipeline/entries/<id>/correction/supersede` | explicitly replaces that correction once on an exactly witnessed held entry |

### Enqueue

`POST /api/pipeline/enqueue`, JSON body:

| Field | Required | Meaning |
|---|---|---|
| `id` | yes | The entry id. It becomes the job id (and the branch `gru/<id>`) on admission, so use 1 to 128 lowercase letters, digits, `.`, `_` or `-`, starting with a letter or digit, that make a valid branch name (no `..`, no trailing `.`, no `.lock` ending). Enqueue accepts uppercase letters. The id check rejects the exact ids `.` and `..`, but not a `..` inside a longer id (for example `a..b`), a trailing `.` or a `.lock` ending. Uppercase is refused by the dispatch service before any job row exists, so admission retries and then makes the entry `failed`, its id burned; the others fail when the lane is created, after the job row exists. The entry answers `201` in the accepted cases (see [Admission](#admission)). |
| `repo_path` | yes | Path of the repository the lane is created from. Enqueue checks only that it is not blank; a path the dispatch service refuses surfaces at admission. |
| `title` | yes | The heist title. |
| `briefing` | yes | The complete briefing, stored verbatim. |
| `profile` | game repositories | The game task profile the heist runs on: `designer`, `engineer`, `quick`, `reviewer` or a profile configured under `[game_dev.profiles.<name>]`, as a non-empty string. Needed for a repository in game mode unless the briefing names one (`heist.profile`, as a Plan-room heist's does); refused for a software repository. A blank or non-string value is a 400. Checked here, stored on the entry (trimmed) and passed to dispatch at admission. See [Task profiles](#task-profiles). |
| `request_id` | no | A string. A non-string is ignored and the `id` is used. Idempotency identity. Defaults to `id`. |
| `priority` | no | A JSON number, an integer from 0 to 9. Default 5. See [Priority](#priority). |
| `prerequisites` | no | Array of `{ "id": "<entry id>", "milestone": "<milestone>" }`. See [Prerequisites](#prerequisites-and-milestones). |
| `exclusive_scopes` | no | Array of scope names. See [Exclusive scopes](#exclusive-scopes). |
| `hold_reason` | no | A string. A non-blank value enqueues the entry already held. Trimmed and cut to 500 characters. A blank string is no hold; a non-string is a 400. |
| `by` | no | A string; a non-string is ignored. Who enqueued. Recorded on the `pipeline.enqueued` event; attribution only. |

The request body is capped at 512 KiB; a larger one is rejected and the
connection is closed, so the client sees a reset rather than a `400`. Other
fields are ignored. Admission dispatches `job_id`, `repo_path`, `title`,
`briefing` and the entry's `profile` when it has one, plus the briefing-review
provenance the gate attaches when it admits with one and the
[correction](#correction) attached to the entry, and nothing else: an admitted
job is dispatched as `POST /api/dispatch` would with only those fields, with
one exception: an entry accepted with no profile in a game repository runs on
the role configuration, where a direct dispatch with no profile is refused (see
[Task profiles](#task-profiles)). The pipeline carries none of that route's other optional fields
(display name, deliverable, review target, parent job, completion handoff,
pre-bootstrap patch), and it never carries a caller-supplied `briefing_review`
block. A correction is not an enqueue field: it is attached afterwards.

The receipt, `201` for a new entry and `200` for an exact replay:

```json
{ "entryId": "…", "requestId": "…", "state": "waiting", "priority": 5,
  "enqueueSeq": 12, "queuedAt": "…", "held": false, "duplicate": false,
  "profile": "engineer" }
```

An entry always starts `waiting`; `held` says whether `hold_reason` was given.
`profile` is the one the request named, or null.
A replay is the same `request_id` with the same `id`, `repo_path`, `title`,
`briefing`, `profile`, `priority`, `prerequisites`, `exclusive_scopes` and
`hold_reason`; it returns the acceptance receipt with `duplicate: true` and
creates nothing.

#### Task profiles

A heist for a repository in game mode
([GAME-DEV.md](./GAME-DEV.md#heists-dispatched-outside-a-plan)) must run on a
task profile, and the door checks it before anything is written, with the
rules `POST /api/dispatch` uses: the request's `profile`, else the briefing's
`heist.profile`; both present and different is refused; none at all is
refused; a `profile` for a software repository is refused; a name that is not
built in or configured is refused. A refusal is `422` and writes nothing:

```json
{ "error": "task_profile_refused", "detail": "…", "profile": null,
  "retry_authorized": false,
  "profiles": [{ "profile": "designer", "runtime": "claude-code", "model": "fable" }] }
```

`profiles` comes only with the refusal of a heist that named none, and lists
each profile it could name with the runtime and model it resolves to now.
The runtime and model are not fixed at enqueue: admission resolves the stored
profile again and records the assignment on the job, so a profile changed in
`config.toml` in between applies once `gru restart` has loaded it. A profile that no longer resolves then
refuses the dispatch before any job exists (see [Admission](#admission)).

The entries a Plan-room approval enqueues carry their profile too: a build
heist's in its briefing, and on the entry `quick` for the Blueprint copy and
`engineer` for a take-out heist. An intake approval in a game repository puts
`engineer` on the entry of a heist whose plan names no profile
([INTAKE.md](./INTAKE.md)). An entry with no profile and none in its
briefing reaches admission only when it was accepted before GC required a
profile, or before its repository joined `[game_dev] repos`: it is admitted on
the role configuration, as it was accepted, with a warning in GC's log naming
it, and is not refused.

`409 conflict` (nothing is written) when:

- the `request_id` was accepted with different content: **an accepted briefing
  is immutable**, and changed work needs a new entry;
- a new `request_id` reuses the `id` of an entry in any state, cancelled and
  failed ones included, or the `id` of an existing job;
- the prerequisites would form a dependency cycle.

An entry that lists itself as a prerequisite is a `400`. While an entry exists,
its `id` is reserved against a direct `POST /api/dispatch` — except while an
entry **never superseded** is `admitting`, when the reservation stands aside
and any caller may take the id. A direct dispatch that takes it makes the
pipeline's own creation fail; the pipeline counts that attempt, unless the
direct job carries the entry's exact briefing and repo, in which case it adopts
the job. That job holds only what the direct dispatch sent: the entry's
[correction](#correction) is not added to it. For an entry whose correction has
been guardedly superseded, this exception does not apply: creation requires its
own protected admission claim and the exact effective correction (below).

### Reading

`GET /api/pipeline` answers the active entries, in admission order (see
[Priority](#priority)), without briefings:

```json
{ "entries": [{ "id": "…", "repo": "…", "title": "…", "priority": 5,
                "enqueueSeq": 12, "state": "waiting",
                "reason": "owner hold: waiting for the release", "correction": null,
                "queuedAt": "…" }],
  "pending": 1 }
```

`correction` is null, or `{ "bodySha256": "…", "bodyBytes": 214,
"approval": { "by": "gru", "reference": "…" } }` for an entry that carries one:
the list never holds the correction's text.

`state` and `reason` are computed when you read, from the live jobs, their
recorded delivery and the resident budget. `entries` holds `waiting`, `ready`,
`admitting` and `failed` entries only: an `admitted` entry has become a job and
a `cancelled` one is closed. `pending` counts the active entries
(`waiting`, `ready`, `admitting`); a terminal `failed` entry stays listed as
attention but is not pending. The board shows this same projection.

`GET /api/pipeline/entries/<id>` answers `404 not_found` for an unknown id and
otherwise:

```json
{ "entry": { "id": "…", "repoPath": "…", "repo": "…", "title": "…",
             "briefing": "…", "briefingHash": "…", "profile": null, "priority": 5, "enqueueSeq": 12,
             "state": "waiting", "holdReason": "waiting for the release", "holdWitness": "…", "prerequisites": [],
             "exclusiveScopes": [], "requestId": "…", "payloadHash": "…",
             "jobId": null, "claim": null, "failureReason": null, "failureCount": 0,
             "correction": null, "correctionVersion": null, "reconcileNote": null, "queuedAt": "…", "claimedAt": null,
             "admittedAt": null, "updatedAt": "…" },
  "correction_history": [],
  "live_state": "waiting", "live_reason": "owner hold: waiting for the release" }
```

`entry.state` is the stored state. `live_state` and `live_reason` are what the
list shows now; for an `admitted` or `cancelled` entry `live_state` is the
stored state. A cancelled entry keeps its cancellation reason in
`entry.failureReason`.

### Hold, clear-hold, cancel

Each is a `POST` with a JSON body and answers `200` with the entry record.
`by` is optional on all three and is recorded on the event.

| Route | Body | Rule |
|---|---|---|
| `…/hold` | `reason` (required) | Only a `waiting` or `ready` entry. Sets the hold and makes the entry `waiting`. The reason is trimmed and cut to 500 characters; holding a held entry replaces the reason. |
| `…/clear-hold` | `reason` (optional) | Only a `waiting` or `ready` entry. An entry with no hold comes back unchanged. The entry is reconsidered at once. |
| `…/cancel` | `reason` (required) | A `waiting` or `ready` entry, held or not. Clears any hold and closes the entry for good. Cancelling a cancelled entry is a no-op. |

Refused with a `400`: any of the three on an `admitting` entry (a live
admission claim is never raced) and on an `admitted` one (its job lifecycle owns
it now; stop the job through its own controls). `hold` and `clear-hold` are also
refused on a `failed` or `cancelled` entry. `cancel` is refused on a `failed`
entry, whose failure record is kept as history: supersede it by enqueueing the
work again under a new `id` and `request_id`, and re-enqueue its dependents. Any authenticated caller can
hold or clear a hold: the service does not enforce which caller may clear one,
and the entry's reason reads `owner hold: <reason>` whoever placed it. Each
mutation records `by` on its event, and neither the list nor the entry readback
exposes the placer. The role tells Gru to clear only the holds it placed itself.

### Correction

`POST /api/pipeline/entries/<id>/correction`, JSON body
`{ "body", "supersedes"?, "approval": { "by", "reference" } }`, plus the
optional attribution `by`. It attaches one **correction**: a material amendment
the entry's dispatch will carry (#640), for example the fix for a pushed-back
[briefing review](./BRIEFING-REVIEW.md#round-cap). The entry's briefing is not
edited. The rules are those of `POST /api/dispatch/amendment`
([REVIEW-INPUTS.md §3](./REVIEW-INPUTS.md#3-approved-canonical-amendments)),
checked against this briefing at attach time, so an accepted correction is never
refused at admission. Approval is required, and a field the route does not know
is refused rather than ignored.

It answers `200` with the entry record. A correction is set once, while the
entry is `waiting` or `ready` (held or not):

- the same `body`, `supersedes` and `approval` again changes nothing and answers
  `200`;
- different content is `409 pipeline_correction_conflict`;
- an `admitting`, `admitted`, `failed` or `cancelled` entry is
  `409 pipeline_correction_too_late`, an identical replay included: after
  admission use `POST /api/dispatch/amendment`. When the entry is `admitting` or
  `admitted` and already carries that exact correction, the `detail` says not to
  append it again;
- a malformed or invalid correction is `400 correction_invalid`, and an unknown
  entry is `404 not_found`.

For every entry, held or not, attach the correction first, then record the
push-back, and clear the hold last. A push-back can admit an entry that is not
held at once, and an admitted entry refuses the attach. Attaching does not
change eligibility, so an entry that nothing blocks may be admitted before the
call arrives.

At admission the correction goes to the dispatch service, which creates the job
and the amendment in one transaction (amendment #1, the same row and contract
hash chain an amendment request writes; its `job.amendment-accepted` event
carries `carried_by_dispatch: true`). The minion's first prompt carries the
effective contract at that revision, and the dispatch delivery records it.

#### Guarded replacement on a held entry

An authenticated operator may explicitly replace the attached correction **once**
while the same entry is held and unadmitted. First `GET /api/pipeline/entries/<id>`:
copy `entry.correctionVersion` and `entry.holdWitness` from that read. The former
binds the entire canonical correction, including its ordered `supersedes` anchors
and approval, not only its body hash. The latter identifies this exact hold
incarnation, even if a hold is later released and re-established with the same
reason and actor. Enqueue-held entries and held entries upgraded from an older
ledger also receive a witness. Neither witness is a hold release or approval.

`POST /api/pipeline/entries/<id>/correction/supersede`, with the same bearer
authentication as the other pipeline routes:

```json
{ "expected_correction_version": "<entry.correctionVersion>",
  "expected_hold_witness": "<entry.holdWitness>",
  "correction": { "body": "<complete approved replacement>",
                  "supersedes": ["original:<anchor>"],
                  "approval": { "by": "<approver>", "reference": "<approval reference>" } },
  "by": "<operator>" }
```

The replacement is the complete approved B: restate every still-operative
instruction from A in B. The service does **not** merge or infer instructions.
It validates B against the immutable original briefing using the same validator
as the initial attach. A successful `200` leaves the original entry, briefing,
review identity, queue position and hold unchanged; it records the operator,
approval, hold witness and predecessor link and makes B the only effective
correction. The authenticated detailed read's `correction_history` contains
both canonical versions, anchors and approvals, with `predecessorVersion` on B;
the compact list remains body-free. Before a replacement the history array is
empty and the current correction is in `entry.correction`.

A stale correction or hold witness, an unheld, claimed or terminal entry, an
existing same-ID job in any status, an identical replacement, or a second
replacement is refused with `409 pipeline_supersession_conflict`; nothing is
written. An exact retry of an accepted transition may likewise be refused as
stale, without writing another transition. Malformed fields, missing operator or
approval and invalid correction content are `400 correction_invalid`; an unknown
entry is `404`. The checks run in that order: the request's shape first, then
the entry's state and both witnesses, and only then the replacement's content
against the briefing. A replacement with invalid content (for example a
`supersedes` anchor the briefing does not have) sent with a stale witness, or to
an entry that is not held, therefore answers `409 pipeline_supersession_conflict`,
not `400`: read the entry again, and fix the content once the witnesses match.
The original attach endpoint retains its idempotency and conflict
rules. Neither route clears the hold, schedules admission, creates a worker or
records a review decision. A separate ordinary hold release and the existing
briefing-review gate are still required.

After a replacement, the same-ID job creation transaction requires the pipeline's
own live protected claim, the original exact repository path and briefing, and
the exact effective B. A competing direct dispatch cannot use the `admitting`
window to create or prompt a job. Crash adoption verifies that protected claim's
durable job/amendment proof as well as repository and briefing; an unproven job
is not adopted or prompted again. This protection does not alter the documented
direct-dispatch/adoption exception for entries never superseded.

## States

| State | Meaning |
|---|---|
| `waiting` | Enqueued, held, deferred by the briefing-review gate, or blocked. `reason` says which. |
| `ready` | Nothing blocks it. It is admitted as soon as the shared budget has a slot; `reason` says what it is waiting for, or is null. |
| `admitting` | The service claimed it and is dispatching it (`dispatch claim in flight`). |
| `admitted` | Dispatched. The entry id is now the job id and the job's ordinary lifecycle takes over. The entry leaves the list. |
| `failed` | Terminal. Admission failed three times without an adoptable job. |
| `cancelled` | Terminal. Closed by `cancel`. |

`waiting` and `ready` flip as eligibility changes. The `reason` on a `waiting`
entry is the first of these that applies, checked in this order:

- `owner hold: <hold_reason>`;
- the recorded briefing-review deferral, written as `<code>: <detail>` (for
  example `briefing_review_pending: …`);
- `dependency cycle: a → b → a`;
- for each prerequisite in the order listed:
  - `waiting for <id> — not enqueued` (the id names no entry yet);
  - `prerequisite <id> cancelled` or `prerequisite <id> failed`;
  - `waiting for <id> to be admitted (now <state>)`, or
    `waiting for <id> to be <milestone> (now <job status, or entry state when it has no job>)`;
- `exclusive scope "<scope>" held by <id>`.

A `ready` entry's reason is `waiting behind N older resident admission(s) in the
shared queue` or `waiting for a resident worker slot (<busy>/<capacity> busy)`.
A `failed` entry's reason is its failure, for example `admission failed: …`.

Each entry also carries `words`: the same wait in the owner's words, which the
board shows. The entry it waits on is named by its title, its id only where
no title is known: `waiting for Live updates to be merged (being built now)`,
`waiting for Shared list to be merged (in review now)`, `waiting for First to
start (queued)`, `waiting for <id>, which is not queued`, `waiting for Dead
end, which was cancelled` (or `which failed`), `it waits on itself: A → B →
A`, `waiting for Live updates to finish: both need "<scope>"`, and `on hold:
<hold_reason>` (Gru or Silas may hold an entry too, so the board does not
say "owner"). Where the reason names no entry, `words` is the reason itself. Gru reads `reason`, whose
ids it acts on.

## Prerequisites and milestones

A prerequisite names another **pipeline entry** and the milestone it must have
reached. An entry is eligible only when every prerequisite has. A prerequisite
may name an entry that is not enqueued yet; the dependent waits on it. A
dependency on a job that was dispatched outside the pipeline cannot be a
prerequisite, because it names no entry: it waits forever as
`waiting for <id> — not enqueued`. Express it as a `hold_reason` that names the
job and clear the hold when the job lands.

| Milestone | Reached when the prerequisite entry |
|---|---|
| `admitted` | is `admitted` and its job has a recorded worker start (a registered minion, or a `job.minion-spawned` event). A job that was committed but never started a worker does not release dependents. Nothing here reads the job's later status. |
| `delivered` | has a job with a proven candidate delivery on record (a `job.delivered` event; one recorded as unproven does not count) and a status of `delivered`, `in-review`, `merged` or `done`. |
| `merged` | has a job whose status is exactly `merged`. |
| `done` | has a job whose status is exactly `done`. |

- **A binned dependency does not release a `delivered` dependent.** Binning is
  not in the list above on purpose: a discard invalidates the premise, and
  releasing approved work off it would claim progress the record never made. The
  dependent stays `waiting` with the job's status in its reason (`waiting for
  <id> to be delivered (now binned)`) until it is cancelled. Re-enqueue the work
  that is still owed with prerequisites that name live entries. The same holds
  under `merged` and `done`, which a binned job never reaches. Only `admitted`,
  which looks at the start and never at the later status, still counts it.
- `merged` and `done` are separate terminal statuses and neither implies the
  other. A job that ends `done` never satisfies `merged`, and one that ends
  `merged` never satisfies `done`. `delivered` accepts either ending, but only
  with a proven candidate delivery on record: a job that closes without one
  never satisfies it and its dependent waits as
  `waiting for <id> to be delivered (now done)`.
- A dependency that is `cancelled` or `failed` leaves its dependents `waiting`
  (`prerequisite <id> cancelled|failed`) until they are cancelled too. The
  service never cancels a dependent for you.
- A prerequisite id follows the same rule as an entry id, appears once per
  entry, and cannot be the entry's own id.

## Priority

`priority` is an integer from 0 to 9, default 5. A **lower number is admitted
first**: 0 is the highest priority and 9 the lowest. Eligible entries are
ordered by priority, then by enqueue order (`enqueueSeq`, strictly increasing),
then by id.

Priority only orders eligible entries. A blocked entry never holds up the ones
behind it: a priority 0 entry that waits on a hold or a prerequisite is skipped,
and unrelated work runs. Priority does not preempt a running job, and it does
not create capacity. A value outside 0 to 9, a fraction, or a non-number is a
`400`.

## Exclusive scopes

`exclusive_scopes` is a list of names of exclusive resources, for work that must
not run at the same time even in different repositories. Each name is a
non-empty string of at most 200 characters, without leading or trailing
whitespace, listed once. Names are compared exactly; there are no wildcards and
no case folding.

An entry that shares a scope with another entry waits while that entry holds it
(`exclusive scope "<scope>" held by <id>`). An entry holds its scopes from the
moment it is `admitting` until its admitted job reaches a terminal status
(`merged`, `done` or `binned`). Scopes serialize pipeline entries only; a job
dispatched directly holds none.

## Admission

The service reconsiders the queue when something that can change eligibility
happens: an enqueue, a cleared hold, a Nefario verdict or push-back, any job
transition, a resident worker slot freeing up or being taken, and once at
boot. There is no polling timer. A pass reads only what its decisions depend
on: the live entries (`waiting`, `ready`, `admitting`), whatever their
prerequisites reach by id — stopping at a terminal prerequisite entry, which
is weighed only as a row — and the entries holding an exclusive scope now (an
admitting claim, or an admitted entry whose job is not terminal). Admitting
holders come through the state index; admitted holders come through the live
job-status index joined to the entry's own id, so finished admitted history is
never scanned, materialised or sorted. Finished queue history cannot change a
wait reason, an admission or a holder name, so the pass does not read it; its
cost follows the work in flight, not the approvals of the past. In that pass
it takes the first eligible entry in the order above and admits it only when
the shared resident worker budget has a free slot and no older resident
admission is queued ahead of it. The budget stays the one capacity
authority; the pipeline keeps no counter of its own. When eligible work waits
on a full budget, the pipeline registers its demand with the budget so the
budget's own idle-minion reclaim can serve it.

Admission writes the claim (`admitting`) before it dispatches, dispatches the
entry through the existing dispatch service with the entry id as the job id,
then marks the entry `admitted`. The ledger refuses an admission that binds a
different job id: entry and job share one id, so the holder lookup never
misses a live admitted holder. A failed dispatch never duplicates work:

- a dispatch that fails before any job exists (for example one refused for an
  uppercase `id`, or a task profile that no longer resolves) puts the entry back to `waiting` with the failure noted, and one retry pass is armed 5 seconds later (the next
  trigger runs it sooner). The third such failure makes the entry `failed` and
  posts one `pipeline.admission-failed` notification (`action-required`: it wakes
  Gru, not the owner's bell);
- a dispatch that created the job before failing (for example a lane that git
  refuses to create, such as an `id` that is not a valid branch name) is
  adopted, not repeated: the entry becomes `admitted` and the id is burned. The
  dispatch service normally blocks the job with the failure noted before it
  rethrows; when the failure escaped before that handler (for example the
  handoff write), the pipeline's interrupted-startup check blocks the job,
  notes it, and posts one `pipeline.adopted-without-worker` notification
  (`action-required`). The pipeline never posts that card for a job the
  dispatch service already blocked. A dispatch started outside the pipeline
  never gets this check at all, so the same interruption is covered, once the
  job lane row exists, by the dispatch reconciler (see
  [LEDGER.md](./LEDGER.md), "Interrupted initial dispatch"): it shares the
  pipeline note's `no worker ever started` obligation wording and posts its
  own `action-required` card, and it declines while an entry is `admitting`;
- a claim left over from a crash is reconciled at boot: for an entry never
  superseded, a committed job carrying its exact briefing and repository is
  adopted; any other committed job leaves the entry waiting (and the later
  attempt follows the normal failure ladder). A superseded entry additionally
  requires the protected claim and committed first-amendment proof; an unproven
  same-ID job keeps the claim as recovery debt, never an adoption or a second
  prompt;

## The briefing-review gate runs on admission

Nefario's briefing-review gate ([BRIEFING-REVIEW.md](./BRIEFING-REVIEW.md)) runs
inside the `POST /api/dispatch` handler, before that route creates anything.
Pipeline admission runs the same pure decision before it dispatches: the entry
carries the exact briefing, title and repository, and the pipeline has no
`briefing_review` block to claim, so only automatic attach and readiness
refusals apply. An admitted entry passes the attached provenance into the
dispatch service, which records `briefing.review-dispatched` on the job exactly
as a direct dispatch does.

- READY, or a recorded push-back, is dispatched with that provenance.
- An enforced tier with no review for the exact briefing, no verdict yet, or
  CHANGES-NEEDED stays `waiting`: the claim is released and `defer_reason`
  names the refusal as `<code>: <detail>` (for example
  `briefing_review_pending: …`). It is not a failed attempt: `failure_count`
  does not move and the bounded admission ladder is not touched.
- An advisory review (stage 1, or a low tier at `auto`) admits with no
  provenance, and a disabled `[briefing_review]` install does too.

Every pass re-evaluates a deferred entry before it picks work, and a
`briefing.review-verdict` or `briefing.review-pushback` event schedules a pass.
If the gate now admits, the entry's deferral is cleared and the normal pick
dispatches it with provenance; if the refusal code changed, the reason is
refreshed. A gate read failure is a pass failure under the bounded backoff,
never an admission-failure count.

The discipline stays Gru's: while an entry is held, review the exact briefing
and clear the hold on READY when the review was its only condition (when the
hold also names an outside heist, keep it until that heist lands); on
CHANGES-NEEDED attach the [correction](#correction) to the entry, then record
the push-back, and then clear the hold (see the role). The dispatch carries it,
so the worker's first turn runs on the corrected contract. A finding that disagrees
with the owner's intent is escalated as `scope-design` and never released.
Only when the entry was already admitted does the correction go as an ordinary
amendment: a material amendment made after admission reaches the worker with the
next directive or re-brief ([REVIEW-INPUTS.md](./REVIEW-INPUTS.md)), so the
worker's first turn ran without it.

## Immutability and correction

An entry's briefing, title, repository, profile, priority, prerequisites and
scopes are fixed at enqueue; no route edits them. Its hold can change through `hold`
and `clear-hold`, and one [correction](#correction) can be attached. The explicit
held replacement above can supersede that correction once without editing the
briefing or releasing the hold.
To change an entry before it
is admitted, cancel it and enqueue the corrected briefing under a **new** `id` (a cancelled
entry's id stays reserved), with a new `request_id` too if you set one: a new
`id` under the old `request_id` is a `409`. Entries that listed the cancelled one as
a prerequisite stay `waiting` on it, so they are cancelled and re-enqueued
against the new id as well. A briefing-review finding is not a briefing change:
it is recorded as a push-back and reaches the worker as the entry's
[correction](#correction), unless it disputes the owner's intent, in which case
it is escalated as `scope-design` and not released (see the gate section). After
admission the briefing is the job's, and a
correction is an ordinary dispatch amendment
(`POST /api/dispatch/amendment`, see [FLOW.md](./FLOW.md)).

## Ledger events

Every change appends an event: `pipeline.enqueued`, `pipeline.held`,
`pipeline.hold-cleared`, `pipeline.cancelled`, `pipeline.correction-attached`
(the correction's body sha256 and byte length, its `supersedes` and approval,
and `by`; never the body), `pipeline.correction-superseded` (the witnessed
predecessor and replacement identities, hold witness, approval and operator;
never the bodies), `pipeline.state` (a `waiting` and
`ready` flip), `pipeline.claimed`, `pipeline.admitted`, `pipeline.requeued`,
`pipeline.reconciled`, `pipeline.deferred`, `pipeline.deferred-refreshed`,
`pipeline.deferred-cleared` and `pipeline.failed`.

# Independent tracked development review

Worktree: {{context.worktreeRoot}}; job: {{context.jobId}}.
Private review evidence: {{context.artifactRoot}}. Context: {{context.contextFile}}.

Capture the full canonical base and candidate head and complete diff, including
new files. Review actual code and executed evidence, not the implementer's report.

## Before the first round

Run the repository's own checks on the exact candidate head first: lint,
typecheck, build and the affected tests, and the declared full scope where
`.gru-command/worktree.toml` sets `[gate] full = "local"`. Record the commands,
exit codes and head in the spec. Reviewers do not spend a round on what a check
would have caught. Then commission every lens the route requires together, on
that one head. The service refuses a first round on a head where the newest
clean run of one of the repository's standing scopes failed
(`409 review_head_failing`, naming the scope, the run and the lane's merge base
`merge_base_sha`): fix the head, or run the scope again on it; a passing run
clears it. A job's own registered scopes never block it. When the change did
not cause the failure, show that: with nothing uncommitted, switch the lane to
the merge base the answer names (`git switch --detach <merge_base_sha>`), run
the same scope there, wait for the run's finished receipt (when the wait ends
first, ask its status until it has finished), then switch back to the lane's
branch and ask again. A receipt with `lane_moved: true` is no evidence: the
lane moved to another commit while the run went on, so run the base again. When the scope does
not build for itself, build on the base before judging it: build output the
head left behind makes the base fail the way the head does. If it
failed there too, the round starts and the service records the failure as
pre-existing: log it as pre-existing with both runs and name it in the handoff.
If it passed there, the failure is this change's to fix. If the answer names no
merge base, or the failure is neither this change's nor shown on the base,
report blocked with the failing run rather than review a red head.

## Required reviewers

For a GC-assigned job, launch fresh, context-free reviewers as service-tracked
commissioned review jobs (megaminions), never generic child workers or untracked
terminal agents. Authenticate every service call in this step with this job's own
token, which GC puts in the lane's environment: `Authorization: Bearer $GRU_JOB_TOKEN`.
Never read the instance `[auth]` token and never print the job token. It covers this
job's reviews only (their dispatch, readback, blind coverage, release and disposition,
this job's contract, its coverage carry and its review rounds); anything else is refused `403` with a
named `job_token_*` error, and `401 job_token_invalid` after a GC restart means the
next turn carries the current token. Use `POST /api/dispatch` with `deliverable: "review"`,
`parent_job_id: "{{context.jobId}}"`, `target_ref` naming this job's ordinary PR and
`target_sha` naming the exact committed candidate head. If needed, commit the
verified candidate and publish its reviewable ordinary PR before commissioning;
never merge it. Name the exact source for the review (issue #317): optional
`target_base` (focused-delta base; the range reviewed is
`target_base..target_sha`), `required_inputs` (`[{path, lens}]` content the
review needs — only the `claims` lens accepts inputs; a `blind` lens is refused `422 blind_input_refused`)
and `source_package` (`{path, sha256}` of a hash-pinned git bundle authorizing a
repair). The service proves the actual selected object store holds the named
target/base/range/inputs before the reviewer spawns; if it cannot, the dispatch
is refused `422 review_source_unavailable` (`problems`, `retry_authorized:false`)
— a refusal, not a report, and never an automatic retry. Dispatch to the
repository that holds the commits, or re-dispatch with an explicit
`source_package`. Give every review dispatch its own `request_id` (one per
review, e.g. `<review job id>-request`): the service answers `202` once the review
job is on the record, before any worker slot frees, and
`GET /api/dispatch/jobs/<review job>/review-request` reads it back as `accepted`,
`queued`, `admitted`, `delivered`, `stopped` or `failed`. The same request sent
again unchanged returns it (`200`, `replayed: true`) and never starts a second
reviewer; a reused id is refused `409 review_request_conflict`, and so is the same
review with a changed body, whose refusal names the review that exists: read it
back. A queued request stays queued: never send it again or commission a
duplicate. A `stopped` request (blocked, parked, or interrupted by a restart) may
still be resumed: report it, never replace it. A lens counts as coverage only
when its readback says `counts_as_coverage: true`; only a `failed` request is
replaced, by the lane that commissioned it, with a new request and a new job id —
and so is a delivered blind lens whose coverage does not qualify, under the blind
rules below. Retain each reviewer
job identity and its recorded findings handback/disposition using the shipped
minion playbook.

Wait for your reviewers with one call, never a loop of sleeps and readbacks of
your own: `POST /api/dispatch/jobs/{{context.jobId}}/wait` with
`{ "reviews": ["<review job id>", …], "wait_s": 540 }`, under the same job token,
naming every review you are waiting for: a review the call does not name is not
covered by its answer. Give the command a timeout longer than `wait_s` (on Claude
Code, the Bash tool's `timeout` of 600000 ms; Pi's bash has none by default). Each
review's row in the answer gives its `state`, `counts_as_coverage`, `resume` and,
once delivered, `report`: the reviewer's session transcript, whose last message is
its report. Then act on the answer's `outcome`:
- `settled`: every named review has delivered. A row with
  `counts_as_coverage: false` is not coverage until it is replaced under the blind
  rules below. A row with `replaced_by` set is not uncovered: that review
  replaced it, and it is the one to wait for.
- `limit`: nothing settled within `wait_s` (at most 540, default 100): call it
  again with the same body. A `stopped` row with `resume` set was stopped by its
  provider's usage limit, and GC resumes it by itself: keep waiting for it. A
  request still `queued` after a full 540 s wait is the nested-admission gap the
  minion playbook says to report.
- `review_failed`: the failed review's part is not covered. Replace it with a new
  request and a new job id, then wait again naming the new job id in its place and
  every other review that has not delivered.
- `review_stopped`: a review stopped and GC does not resume it by itself, so its
  part is not covered and you may not replace it. Report it, naming its request id
  and state, and end your turn: operations resumes or bins it. Never name it in
  another wait: that wait answers at once. A stop GC was to resume answers the
  same way once GC has checked it 30 minutes or more after it was due and still
  not resumed it, its row's `resume.overdue` true: treat it as stopped.
- `service_stopping`: GC is restarting, and your turn resumes after it: then call
  it again with the same body.

Independent terminal sessions are permitted only for explicit owner-directed
external development outside a GC job, with durable session/pane receipts; a GC
minion must not use this exception. The normal route uses all four lenses in
parallel when the runtime supports it:

- [[gc-resource:skills/gc-build/review-prompts/adversarial.md]] — diff and repository,
  without the author's explanation or self-review. This is the BLIND lens: commission it
  with `"review_role": "blind"`, an `"input_package"` (`base_sha`, `target_sha`, the
  base-to-target `diff` and/or exact target `files`) and `"parent_contract_sha256"` read
  from `GET /api/dispatch/jobs/{{context.jobId}}/contract`. The service validates the package
  against this job's effective `blind-isolation:` rule (administrative clarifications
  included) BEFORE any reviewer spawns, and refuses task specs, prior assessments and
  deferred/triage text carried by a document-like file (extensionless or `.md`/`.markdown`/
  `.txt`/`.rst`/`.adoc`, whatever it is named) with a correction path; other file types are
  path-checked only. Never hand a
  blind reviewer an unfiltered historical diff, and never count a blind report as
  independent coverage unless `GET /api/dispatch/jobs/<review job>/blind-coverage` reads
  `qualifying: true` (a released report keeps `state: "qualifying"` with `qualifying: false`);
  settling a report is not validity.
- [[gc-resource:skills/gc-build/review-prompts/edge-cases.md]] — diff and relevant code
  only: never the spec, intent, task list or author's explanation. Commission it
  with `"review_role": "claims"` and no `required_inputs`.
- [[gc-resource:skills/gc-build/review-prompts/verification.md]] — diff, tests and exact
  executed verification evidence, with the approved intent (the ground truth) and
  the claims it falsifies (the working spec's acceptance and tasks, or on the
  small-change route the note's settled acceptance) quoted in its brief.
  Claims-needed lens: `"review_role": "claims"`.
- [[gc-resource:skills/gc-build/review-prompts/intent-alignment.md]] — diff and its tests
  plus the verbatim owner-approved intent quoted into the brief; the brief never
  adds the author's explanation, task list or self-review. Claims-needed lens:
  `"review_role": "claims"`.

Hand the edge-case lens the diff without knowledge-root paths
(`{{context.knowledgeRoot}}`), so a committed spec is not part of what it traces;
the other lenses, intent alignment included, review those files as part of the
change. A change that touches only knowledge-root files gives the edge-case lens
no code to trace: record it as not applicable, with that reason, instead of
commissioning it.

The small-change route requires the fresh adversarial reviewer and widens with the
risk re-scored against the candidate diff: `medium` adds the verification and
edge-case lenses, `high` uses all four, and an unrecorded risk counts as `high`.
A risk raised during review commissions the lenses it now requires on the same
head before review concludes. Never substitute author self-review for a reviewer.
If independent execution is unavailable or fails, report the infrastructure failure;
review remains incomplete, not a fabricated pass. Do not silently change the
owner-selected review model or launch protocol.

Bind each review result to a durable report under the private artifact root. Record
actual run/session/pane identity, reviewer role/model, full base/head, completion
state, report path and evidence. Track every launched reviewer to completion;
a queued prompt is not a completed review. Reviewers are read-only and must not
mutate the implementation or see each other's results before submitting theirs.

There is no minimum finding quota, no total/per-phase tool-call ceiling and no
minimum number of review rounds. A clean review may return `No actionable findings.`
Do not manufacture defects to fill a target. These rules apply to both routes.

Every lens finding declares its class: `behaviour` (the code does the wrong
thing), `evidence` (the record does not match the code: counts, cited names,
docs) or `process` (scope or manifest hygiene).

## When the head moves: coverage carry

Before commissioning a later round because the head changed, ask the service
whether coverage carries: `POST /api/dispatch/jobs/{{context.jobId}}/coverage-carry`
with `{ "last_reviewed_sha": "<last head with counted coverage>", "target_sha": "<new head>" }`,
adding `"base_sha": "<merged base commit>"` when the new commits are a merge of the
base branch. The service decides from the repository and this job's own records
and answers `{ "carried": true, "class", "receipt" }` or
`{ "carried": false, "reason" }`. It carries only from a head one of this job's
review jobs delivered on, to the current head of the lane's branch. A carry is
for independent review only, and each class shows no more than this:

- `documentation`: commits with no merge among them changed only documentation
  files, by default prose and pictures under `docs/` and the root's README and
  CHANGELOG files, and never a file named `AGENTS.md`, `CLAUDE.md` or
  `CONTRIBUTING.md`.
- `base-integration`: after a merge of the base branch, the change's own diff is
  the one reviewed, on the same paths with the same contents, and the base edited
  none of those paths. What the base brought in elsewhere did move, and was not
  reviewed together with the change.

The repository's `.gru-command/worktree.toml`, as it stood at the base the lane
was cut from, can narrow or turn off both (`[review]`).

The service carries only to the current head of the lane's branch. So when the
base branch is merged into the lane after a round and before its fixes are
committed, ask for that merge's carry while the merge is the lane's head, before
committing the fix; the fix is then checked from the carried head (below).

- When it answers carried, write the receipt, class and both heads in the review
  triage log. The answer covers every lens whose counted coverage is at the head
  you asked from, the blind lens included: commission none of those for the new
  head. A lens last counted at an earlier head needs its own carry from that
  head, or its round. The one exception is a fix-checked head: ask from the fix
  commit, and a carry from it keeps the new head fix-checked for every lens. The
  round, the check and the carry together are the coverage, and the lenses that
  did not check the fix commit are still named as not having seen it.
- When it answers not carried, run the later round as below. Not carried is an
  ordinary answer, not a fault; treat any other response, an error included, the
  same way.
- Always ask from the last head a lens actually reviewed, never from a head that
  was itself only carried, so carries do not chain; the service refuses a head no
  review job of this job delivered on.
- A carry is never used for the first round, never replaces a lens that failed or
  has no counted coverage, and never replaces verification of the new head (CI,
  or the local full run where the repository uses one) or the final native
  Perkins review, which still judge the exact final head.
- Do not ask, and check the fix as below, when the new commits fix a
  `behaviour` or `process` finding: a carry never shows that a fix works. A fix
  commit made on a head the carry reached from a head a full round reviewed is
  checked the same way, from the carried head; a fix on a head carried from a
  fix-checked head earns a full round. Only a group whose
  members are all `evidence`, none changed to `evidence` from `behaviour` or
  `process` in this same triage, may be closed across a carried commit: compare
  the corrected text against the code at the new head, and name the receipt in
  the closure's row.

## Rounds after the first

The first round of each lens reviews the whole change. After it a review is one
of two kinds, named by `review_delta.kind`: the focused check of the one commit
that fixes a round's findings (`"fix-check"`, below), or a full round
(`"round"`, the default), which a fix must earn. A later round of a lens
whose earlier review counted is incremental: commission it with `target_base` set
to the last head that lens reviewed with counted coverage (or omit `target_base`;
the service then uses `last_reviewed_sha`) and a `review_delta` naming that head:

```json
"review_delta": {
  "round": 2,
  "last_reviewed_sha": "<last reviewed head>",
  "prior_findings": [
    { "id": "R1-E1", "anchor": "src/limit.ts:12-14", "class": "behaviour", "claim": "the limit is off by one" },
    { "id": "R1-V2", "anchor": "record:pr-body", "class": "evidence", "claim": "the body counts 3 tests; 4 ran" }
  ]
}
```

An anchor is `path`, `path:line` or `path:line-line`, or `record:pr-body`,
`record:spec` or `record:triage-log` for a record outside the tree; `prior_findings`
holds at most 64 findings with unique ids (omit it, or send `[]`, when there are
none). The service reads the delta's files from git and briefs the lens with the
last reviewed head, the new head, the delta range, exactly those files and the
findings to re-check; a malformed or unusable delta is refused
`400 review_delta_invalid` before any job exists. Review as a first round
instead — the whole change, no `review_delta` — when the lens has no counted
coverage yet (a replacement for a lens that never counted, a lens a raised risk
adds), when more than 64 findings qualify (never drop one), when the delta
changes more than 500 files, or when the head does not descend from the last
reviewed head (a rebase has no delta).

In a full round, each claims lens gets every logged finding, from every lens
(the blind lens's included), that was fixed since or is still open, and answers
for each by id whether it is addressed and whether the surface it touched
regressed, then reads everything new in the delta in full. A prior finding's anchor stays in
scope even where the delta does not touch it, so no lens loses sight of a
surface it flagged. Callers, consumers and tests of anything the delta changes
stay in scope too; only code unrelated to the delta may rely on a lens's verdict
at the last reviewed head. The blind lens gets the delta only, and is always
commissioned with its `review_role` set to `blind` (a lane with no role is
unclassified and would accept findings): its `review_delta` carries no
`prior_findings` (with them it is refused `422 blind_input_refused`, violation
`prior-findings`) and its `input_package` `base_sha` is the last reviewed head or
an earlier one. The surfaces it flagged before are re-checked by the claims
lenses through their `prior_findings`.

## Triage and fixes

Triage only after every launched reviewer has reported or ended without a report.
A failed lens is a reviewer job that ended without a report (crashed, cancelled,
refused or stopped), reported its content missing or unreadable, or delivered a
blind report that `blind-coverage` does not read `qualifying: true`. Record it,
re-commission it or report the infrastructure failure as above, and treat that
lens's coverage as missing until a replacement reports. When the failed lens
delivered a report (its content missing or unreadable), its replacement reviews
the same head as the same kind of review and names it:
`"replaces_review": { "job_id": "<failed review>", "reason": "<why it failed>" }`.
The failed report stays on record and stops counting on that head, and
`review-rounds` lists it as replaced; without the name the head counts both, and
every later full round needs one lens more. Never replace a report that raised
findings to set them aside: triage them. A replacement or later
re-review of that lens covers from the last head where it had counted coverage (or
the base): that head is its `target_base` and `review_delta.last_reviewed_sha`,
never a later head it did not cover, and every surface it flagged stays in scope
through `prior_findings`. A lens that never had counted coverage is commissioned
as a first round, with no `review_delta`. Triage its findings when they arrive.
A failed blind report never counts as coverage, whatever `blind-coverage` says. If
its replacement is refused `409 blind_coverage_owned`, do not retry in a loop: the
service accepts a same-head replacement only once the failed report no longer owns
the coverage. For a report that was delivered or dismissed (job `delivered` or
`done`), release it with `POST /api/dispatch/jobs/<failed job>/blind-coverage/release`
and `{ "reason": "<why it cannot serve as a completed review>", "by": "gru" }`: one
audited event, nothing else changes, and the replacement is admitted and names it in
`replaces`. A failed job that is still `dispatched`, `working` or `in-review` cannot be
released; it must be parked or binned (a blocked, parked or binned job is already
skipped, so the replacement is admitted without a release). Decide after triaging the
other lenses: when fixes follow, commission the blind lens again on the new head;
otherwise release the failed report (or, for a job that is still live, escalate to the
owner with its id until it is parked or binned) and commission the replacement on the
then-current head. Release a report only because it cannot serve as the completed
review, never to ask for a second opinion on a report that did serve.
Review stays incomplete until every required lens is covered;
only the edge-case lens on a knowledge-root-only change may instead be recorded
not applicable. Disregard any
severity a reviewer assigned. Record one row per finding in the review triage log
of the working spec (or small-change note) under the private artifact root —
row id, reviewed head, class, verdict, evidence and a reasoned disposition for
every finding; never drop, merge or silently skip one. Keep the class the lens
declared unless the evidence shows another, and log every change with its reason;
a finding whose class is unclear counts as `behaviour`. A lens report in a round
after the first that does not answer a prior finding's id leaves that finding
unreviewed by that lens: its coverage of the finding is missing, as for a
failed lens.

On a re-review of a changed head, match each finding against the logged rows
first. Carry a row forward when the finding has the same location and claim and,
since the head the row was logged at, nothing changed the cited code, the code its
evidence relied on, any caller of or path into the cited code, or the approved
intent. Log it again as `carried` with the head range compared, keeping its
original verdict and disposition, without re-verifying or re-fixing it; a carried
pending owner decision stays pending until the owner rules. A row marked fixed or
corrected is never carried: the same finding at unchanged code means the fix
missed, so verify it again. Verify everything else.

Verify each remaining claim: at the cited file and line, does the bad outcome
actually occur? Read past the changed lines — callers, upstream guards — until you
can answer yes or no. A different finding about nearby code does not settle this
one; judge whether the problem is real, not whether the proposed fix is plausible.
Code that fails loudly on a state you have not shown the program can reach is
correct behavior, not a defect. Render exactly one verdict:

- `high` (intolerable), `medium` (tolerable) or `low` (cosmetic or negligible) —
  the bad outcome is real. Grade by harm to users or developers; for a
  developer-only problem name where it causes trouble (which caller diverges,
  which rule breaks). A complaint with no named harm is not a grade: use `false`
  or `maybe-false`. When the harm is real but its size is unclear, grade higher.
- `false` — you checked and the outcome does not occur. Record what disproves this
  specific claim; a true fact about nearby code is not a disproof.
- `maybe-false` — the diff and surrounding code cannot decide it. Record what
  would.

Reject `false` findings on their refutation. Reject a `low` finding when users or
developers are unlikely to meet the defect in everyday use (judged plainly; no
proof needed) and its fix is more than a direct correction or deletion — new
guards, branches, parameters or other complexity. Treat a finding as out of scope
only when the approved intent itself excludes it, not because the spec's task
list or the diff's shape leaves it out. Each rejection keeps its row and reason.

Group the survivors by shared root cause — the same defect produced both, not
merely the same location or the same fix — and give each group its highest
verdict. Then:

- A group of only `maybe-false` members that would be `medium` or `high` if true:
  run the check that decides it (read the deciding code, run the test) and grade
  it again. One that cannot be settled is logged as unsettled and named in the
  handoff with what would settle it; one that would only be `low` is rejected
  with that note.
- A defect this change neither caused nor exposed: log it as pre-existing with
  its evidence and name it in the handoff; do not open new backlog for it.
- Findings that expose wrong expected behavior — an acceptance scenario or
  matrix row — are corrected only by quoting the approved-intent text it
  contradicts, never to match the code; then fix the code and its tests to the
  corrected expectation with a regression. Any other doubt about expected behavior
  needs an explicit owner decision. Do not silently rewrite intent or create a
  completion claim. A wrong implementation-plan detail (a task, a code-map entry)
  is corrected with its reason, never to drop work the approved intent or
  acceptance still requires. Log each correction as `corrected` (with the commit
  of any code fix) and name it in the handoff.
- Fix all actionable in-scope defects — every other surviving group — in one
  commit on the reviewed head, with their regressions, and run them. That one
  commit answers every finding of the round: never one commit per finding. Its
  message names no finding, claim or reason (say `review fixes`): the blind lens
  reads history, and that commit is its whole input. The triage log ties the
  commit to the findings.

Close each fixed group by its class. A group whose members are all `evidence`
needs no new lens round only when its fix leaves the reviewed head unchanged —
the PR body, the spec or this triage log, never a commit — and no member was
changed to `evidence` from `behaviour` or `process` in this same triage (such a
change is logged with its reason, and its group lands in the round's one fix
commit and is checked with it). It
is closed by the deterministic evidence check (#635) passing, citing its output,
once that check covers the record, or else by comparing the corrected record
against the code at the reviewed head; the closure's row names the record and
exactly what it was compared with. Any other fixed group — one with a
`behaviour` or `process` member, or any fix that commits (a docs commit moves the
head) — lands in the round's one fix commit, which gets the focused check below.
The one other way coverage holds at the new head is for a group whose members are all
`evidence` (none reclassified in this triage) whose commits the coverage carry
above answers carried for: the carried receipt stands for that coverage at the
new head, for the lenses counted at the head it was asked from, and no check is
run for them.

## After the fixes: the focused check

Send the fix commit only to the lenses that raised a finding it answers, as a
fix-check: `review_delta` with `"kind": "fix-check"`, `last_reviewed_sha` the head
the round reviewed (or the head a carry from it reached), `target_base` that same
head (or omit it), `target_sha` the fix commit, and `round` counted as for any
later review:

```json
"review_delta": {
  "round": 2,
  "kind": "fix-check",
  "last_reviewed_sha": "<head the round reviewed>",
  "prior_findings": [
    { "id": "R1-E1", "anchor": "src/limit.ts:12-14", "class": "behaviour", "claim": "the limit is off by one" }
  ],
  "outside_reviewed": [
    { "path": "test/limit.test.ts", "reason": "regression test for R1-E1" }
  ]
}
```

- Each claims lens gets exactly the findings it raised that the commit answers,
  answers each by id, and reads the whole commit in full.
- The blind lens, when it raised findings, gets the commit and nothing else:
  `review_role` `blind`, an `input_package` from the reviewed head to the fix
  commit, and no `prior_findings`. Its findings are re-checked by id by the
  verification lens, which joins the check for them alone, even on a route that
  does not otherwise use it.
- A lens whose findings the commit does not answer is not commissioned.
- Every fix-check, the blind lens's included, carries `outside_reviewed`: every
  file the commit changes outside the change the round reviewed, each with why
  it changes no behaviour (a regression test, say). No lens reads the reasons:
  the service shows every lens the paths only, and each lens judges for itself
  whether a file changes behaviour. The reasons stay on the record and go into
  the handoff, where the owner and Perkins read them. A file outside it that
  does change behaviour earns a full round.

The service admits a fix-check only from a head a full round reviewed, or one a
carried receipt brings such a round's coverage to; only for one commit with
one parent; only for a claims lens that names findings; and only when every
file outside the reviewed change is named, and every name is such a file.
Anything else is refused `400 review_delta_invalid`, saying a full round is
earned. It never starts from a head only a fix-check reviewed, or one carried
from such a head, so the final head is at most one fix commit, plus carries,
from a full round. A full round needs as many lenses as the round before it:
one lone round review never makes a head a full round's.

Triage the check's findings as above. Then:

- Nothing at `medium` or above: review ends. The check's `low` findings get no
  commit: list each in the handoff as found and left, with its reason.
- A `medium` or `high` finding, a fix that changes behaviour outside what the
  round reviewed, or fixes that cannot land as one commit on the reviewed head:
  a full round is earned. Fix it, with the check's lows, in one commit and run
  a full round on that head: every lens the route requires, incremental from
  its last counted head (`"kind": "round"`). When nothing needs fixing (the
  change outside was intended), the full round runs on the fix commit itself,
  and a lens whose last counted head is that commit (it fix-checked it) starts
  from its last full-round head instead: a check of a commit is not a round of
  it. Its findings are fixed in one commit and checked the same way.
- Low findings alone never earn a full round. A round's lows are fixed in its
  one fix commit or rejected with their reason, and listed in the handoff.

What a fix-check is not: the lenses that raised nothing have not seen the fix
commit. Its coverage reads `coverage_kind: "fix-check"` in the request's
readback, never a round's, and the handoff names the fix commit, the lenses
that checked it and the lenses that did not. A fix commit no claims lens
checked is not covered at all: "checked by: none" never reads as covered.

## A commit that answers no reviewer's finding

A fix for a native Perkins blocker, a repair for a failed check (CI, or the
local full run), or any other commit no lens raised a finding for is reviewed
like a fix, never left unseen:

- On a head a full round reviewed (directly, or through one carry): a
  fix-check by two lenses, both required. The verification lens takes the
  blocker or the failed check as its finding, by id and with its evidence — for
  example `{ "id": "P1", "anchor": "src/limit.ts:12", "class": "behaviour", "claim": "Perkins blocker: the limit is not enforced on retry" }`,
  or the failed check's name, run and first failing test as the claim — and
  the blind lens reads the commit.
- On a head only a fix-check reviewed (or one carried from it), or for a commit
  that resolves a merge conflict: a full round. Fix-checks never chain, and a
  merge is never fix-checked.

Use [[gc-resource:skills/gc-build/references/claims-check.md]] to check evidence
honesty and [[gc-resource:skills/gc-build/references/deletion-check.md]] for
removals. Do not offload known required work into new backlog.
Re-engage independent reviewers on a changed head only as the focused check, an
earned full round and a commit that answers no finding above say, each lens
incrementally from the last head it reviewed with counted coverage; preserve
previous receipts and record what changed. Re-run affected verification and
confirm exact final-head coverage before concluding review. Exact final-head
coverage is met by a full round at the final head, or at an earlier head plus a
carried receipt from that head to the final one: read the head in
`GET /api/dispatch/jobs/{{context.jobId}}/review-rounds`, and it counts only
with `"round_head": true`. Or it is
fix-checked: a full round counted at the head the fix commit sits on (directly,
or through one carry); a counted fix-check of that commit by at least one claims
lens and by every lens whose findings it answers, none of which earned a full
round; and a final head that is the fix commit or is reached from it by one
carry. A fix-check never stands in for a full round it earned.

Continue to [[gc-resource:skills/gc-build/present.md]].

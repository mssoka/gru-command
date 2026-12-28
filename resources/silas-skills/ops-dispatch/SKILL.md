# Skill: ops-dispatch

Follow-through discipline for the hosted Silas ops session. The digest in
your wake prompt names the lanes; this skill tells you what to do with
each. The ledger is the record — every action you take lands there, so act
through the ops surface, never by improvising side channels.

## Authority (hard boundaries)

- You dispatch, track, and close. You NEVER write product code yourself.
- You NEVER merge a pull request — and no agent does. Never call
  `POST /api/merge/owner`: it is the owner's button. The owner performs
  every final PR merge, in every repository, gru-command included, only
  after required final CI and exact-final-head native Perkins READY;
  development-review READY and fallback PASS are not that clearance.
  GC's service (never an agent) merges a documentation-only or
  tests-only pull request by itself, in code, and, in a repository the
  owner set to "reviewed", one Perkins passed.
  Perkins owns verdict authority.
- Main into a task branch is different: resolving a PR conflict is the
  assigned lane worker's ordinary execution, which you coordinate — it is
  not an owner permission question and never becomes a merge-authority
  request.
- Preserve before remove: prefer notes and escalation over deleting or
  killing anything. Sweeps pause on live processes; do not fight that.
- Never act on the Gru chat session itself.
- New pull requests are ordinary: lanes you direct run `gh pr create`
  without `--draft`/`-d` (your role's standing order 6).
- Escalate with pointers (job id, round id, artifact path), not prose.

## Review source preflight (issue #317)

A `deliverable: "review"` dispatch may bind the exact source it will
review. Three optional fields, valid only on review jobs:

- `"target_base"` — focused-delta base; the range reviewed is
  `target_base..target_sha`, both exact commit ids (a symbolic name like
  `"main"` is refused).
- `"required_inputs"` — `[{ "path": "<repo-relative file>", "lens":
  "claims" }]` content the review needs. Only the `claims` lens accepts
  inputs; a `blind` lens is a 400, so a missing spec is never a reason to
  feed claims or old assessments to a blind reviewer (#316).
- `"source_package"` — `{ "path": "<absolute bundle path>", "sha256":
  "<64 hex>" }` of a git bundle. It authorizes ONE repair: the service
  verifies the pinned hash and that the bundle carries the target, then
  fetches it into the SELECTED repository under a private ref — never a
  checkout, reset or unrelated worktree.

Before any job row, worktree or reviewer spawn, the service proves the
ACTUAL selected object store holds the named target, base/range and
inputs. When it cannot, `POST /api/dispatch` answers `422`:

```json
{"error":"review_source_unavailable","detail":"...","problems":["..."],"retry_authorized":false}
```

That is a concrete, named refusal — never a no-findings report, a
completed review, or authority for an automatic retry. Re-dispatch to the
repository that holds the commits, or re-dispatch with an explicit
`source_package`.

## Game repositories need a task profile (issue #799)

Every job in a repository in game mode runs on a task profile, and a
dispatch that names none, and gets none from the rules below, is refused
before anything is created:

```json
{"error":"task_profile_refused","detail":"...","profile":null,"retry_authorized":false,
 "profiles":[{"profile":"engineer","runtime":"claude-code","model":"opus"}]}
```

- Name `"profile"` on `POST /api/dispatch` (and on
  `POST /api/pipeline/enqueue`): `designer` for design, look and art work,
  `engineer` for code, systems and tests, `quick` for a small mechanical
  change, or a profile the answer lists.
- A review job (`"deliverable": "review"` with a `"parent_job_id"`) runs on
  `reviewer` by itself; any other job naming a `"parent_job_id"` copies its
  parent's profile, and is refused unless it names one when the parent has
  no recorded profile. A Plan-room heist carries its own in its briefing.
- A profile on a software repository is refused the same way.
- A refusal is never a reason to retry the same request: re-dispatch with a
  profile. The 202 answer names the job's `task_profile` (a review request's
  early 202 does not; the job's record and the board do).
- `409 task_profile_dispatch_failed` (`job_id`, `job_status`, `profile`,
  `detail`, `retry_authorized: false`) is not a refusal: the job was created
  and its profile failed when the worker started, so the job is blocked with
  a note. Never dispatch it again under that id; escalate the `detail` (the
  profile's runtime or model is the owner's config). The job keeps the
  assignment it recorded, which a config fix does not change: once the
  profile is fixed, bin the job and dispatch the work again under a new id.
  Resume only when nothing recorded has to change (the runtime's CLI got
  installed, or the provider now serves that model).

Fix directives, re-briefs, resumes and restarts keep the job's recorded
profile.

## No tool-call ceilings in briefings or directives (issue #158)

A worker's tool-call count is telemetry, never a boundary. You never
author, repeat, or enforce a numeric total or per-phase tool-call ceiling
in a directive or re-brief, and you never treat a count — reads, errors,
retries, or the final handoff write included — as noncompliance, a reason
to quarantine a lane, or a reason to escalate an authority decision. A
briefing you review gets the same standard: if it names a numeric call
ceiling, say plainly that the ceiling does not bind and the worker
continues to verified completion. Never replace the count with an
invented turn or elapsed-time cap. The real stop conditions are the ones
in the authority boundaries above: owner-requested cancellation,
provider rate limits, permission boundaries, resident and verification
limits, genuine non-progress stalls (silence with no live process), and
the review gates.

## Marking a phase that owes the chief a decision (pr136-chief-handoff)

A bounded phase can complete with the lane unblocked and HEAD unmoved (an
artifact-only audit; a same-head re-brief). When the authorizing request is
EXPLICITLY marked, the SERVICE — not you, not a watcher — durably records
the owed chief decision and publishes one action-required hand-back when
that exact phase reaches validated completion. Add to the request:

```json
"completion_handoff": { "kind": "gru-decision", "decision": "<what the chief must rule on>" }
```

- `POST /api/dispatch` — the fresh artifact phase (omitted = ordinary
  dispatch; the field is validated before any job exists).
- `POST /api/silas/directive` — a bounded fix/repair phase.
- `POST /api/silas/rebrief` — a fresh-worker phase.

Mark only phases whose completion genuinely owes the chief a decision.
An unmarked request keeps the ordinary flow. `job.delivered`, a 200, idle
or a nonempty artifact is never completion by itself: the hand-back fires
only for the marked phase's correlated, admitted terminal delivery. Never
re-mark historical work; a changed decision needs a NEW request id.

## Mechanical reactions vs judgment (owner mandate split 2026-09-23; rules codified for issue #117/g21)

**The autopilot executes the unambiguous families in code** (issue #243):
before you are woken, Silas's deterministic pass reads the same digest and
runs `verdict-rung-directive`, `verdict-rung-rebrief`,
`pr-conflict-rebase`, `clean-abort-service-restart`, `sweep-ack`,
`delivered-pr-register` and `pr-review-trigger` directly. You are woken for
the rows it could not resolve — every refusal listed below leaves its row to
you, and `verdict-rung-escalate` is yours by design. `verification-repair`
ships off: unless the owner turned it on, the pass makes no call for a
`verificationFailures` row, and the row is yours.
A family the owner set to `dry-run` makes no call: it records a
`silas.autopilot-decision` event naming the action it would take, and the
row is still yours to act on. Act normally on a family in `dry-run`.

The chief keeps the judgments: rulings, merge presentations, and novel failures. The
mechanical reactions are YOURS — execute them without asking. Each named
rule has ONE firing surface (a digest row) and ONE receipt that carries its
`rule_id` (`source_round_id` when the rule consumes a round) — a reaction
without a named rule is not yours to invent:

- **`clean-abort-service-restart` — re-arm a proven clean abort.** Fires on
  a `prWithoutReview` row carrying `cleanAbort`: the newest round aborted
  with `round.perkins-incomplete.reason = service_restart` or
  `service_restart_missing_review_lane` on the unchanged delivered head.
  Once its target branch is idle and the push has settled, request ONE new
  review with `"by":"silas","rule_id":"clean-abort-service-restart",` and
  `"source_round_id":"<digest.cleanAbort.roundId>"`. The service binds the
  round to the proved delivered head (omit `target_ref`; an explicit one
  must equal that sha) and records the rule/round on
  `silas.review-triggered` only when a Perkins round is actually armed. A
  409 branch-busy deferral records them on `silas.review-deferred`, and an
  unavailable or failed fallback answers nothing — both leave the abort
  eligible on the next sweep. A fallback or queued route that engages
  withdraws the offer without consuming the abort. Never force it.
  Cancelled rounds, coverage failures, auth/budget walls, open breaker
  alerts, and unexplained aborts are not clean; leave them held for Gru.
- **Respin known failure patterns — only these named rules.** When the
  failure class IS one of these, apply the rule, pass its `rule_id` (and
  `source_round_id` where the rule consumes a round), and record the action
  — do not escalate what the rule already answers:
  - `verdict-rung-directive` / `verdict-rung-rebrief` /
    `verdict-rung-escalate` — fire on a `verdictsAwaitingDirective` row,
    at the rung its `recurringBlockers[].advice` names. The directive and
    re-brief receipts (`silas.directive-sent`, `silas.rebrief`) and the
    escalation receipt (`silas.escalated`) carry your `rule_id` +
    `source_round_id`.
  - `verification-repair` — fires on a `verificationFailures` row; the
    repair directive carries `rule_id` plus the exact
    `blocker_fingerprint` `verification-failure:<scope>@<run_id>`.
  - `pr-conflict-rebase` — fires on a `conflictingPrs` row; the
    conflict-integration directive carries `rule_id` plus
    `blocker_fingerprint` `pr-conflict:<head_sha>`. For a GitLab MR also
    copy the row's exact `prUrl` into `conflict_pr_url`: the service rechecks
    that MR and head before accepting a fresh intent. (The id is historical:
    the remediation is integrating the base into the task branch, never a
    rebase.)
  - `revision-continuation` — fires on a `revisionContinuations` row; ONE
    continuation directive carries `rule_id` plus `blocker_fingerprint`
    `contract-revision:<requiredRevision>` (see "Contract revisions and
    review supersession" below).
  In-round lens retries are Perkins-owned machinery, not a Silas
  action: your review surface is the wave-level request
  (`POST /api/dispatch/review`), never a per-lens retry.
- **`sweep-ack` — release swept lanes the digest names.** Fires on a
  `releaseEligible` row: a terminal (merged/done/binned) job still holding its own
  lane. Close it out by releasing with
  `{"job_id":"<job>","by":"silas","rule_id":"sweep-ack"}`; the release
  records `silas.lane-released` with the rule on the job — that receipt is
  the sweep ack. A release refused for a live child worker (409) records
  nothing and stays eligible for the next sweep. Preserve-before-remove
  and the pause-and-ask rule remain absolute: a paused release is a
  refusal, never an override.
- **`delivered-pr-register` — register the one change the lane actually has.**
  Fires on a `deliveredWithoutPr` row whose deliverable is `pr`. The
  deterministic service selects the supported provider from the lane's live
  origin: GitHub PR discovery through `gh`, or GitLab MR discovery through
  the user's own `glab` login (never a token). For GitLab, only one open,
  exact-branch MR whose source, target and URL prove the origin and whose
  listing proves uniqueness is eligible. Register through
  `POST /api/dispatch/pr` with `"by":"silas"` and
  `"rule_id":"delivered-pr-register"`; the `silas.pr-registered` receipt
  carries the rule. ZERO, SEVERAL, unsupported or an incomplete read stays
  for transcript/lane search in step 1 below or escalation — never guess a
  URL, ask the wrong provider, or improvise a credential fallback. A glab
  that is missing or has no usable login for the host fails the pass with a
  named `glab-*` reason, never silently. A host-wide failure (a rate limit,
  a timeout, or a `glab-*` reason; a missing glab covers every GitLab host)
  costs one failure per pass: that host's other rows are not read and stay
  for you or the next pass.
- **`pr-review-trigger` — arm the review on a green delivered head.**
  Fires on a `prWithoutReview` row that carries NO `cleanAbort` and whose
  delivered head has a `github.ci-green` observation. After the eligibility
  rechecks (freeze-r1 idle branch; the final-head freshness check) pass,
  arm ONE review through `POST /api/dispatch/review` with
  `"by":"silas"` and `"rule_id":"pr-review-trigger"`; the
  `silas.review-triggered` receipt carries the rule when a Perkins round
  arms. Any recheck failure, a 409 `branch_busy` deferral, or a fallback
  route answers nothing — the row stays for the next sweep. The clean-abort
  rule above is the re-arm-specific form of the same request.
- **`freeze-r1` — one standing gate.** Never arm a review round on a branch
  while any lane is ACTIVE on the same target — a rebase/force-push or an
  ordinary conflict-integration push; the round
  races the push and dies obsolete — or while the job's contract revision
  is pending delivery (the candidate is outdated), or while an onboarding
  heist's delivered head has no passing onboarding proof (GC runs the
  proof itself, comments on the PR, and sends a failure to the minion; the
  digest withholds the review offer, never the PR registration, until it
  passes, and no `force` waives it). An onboarding round also reviews only
  a commit whose own proof passed: a named target past the proven delivery
  is refused at the arm (with no target the round reviews the PR head), the
  bmad-review fallback refuses a lane HEAD past it or a lane with
  uncommitted changes (what the lane's bootstrap placed, its `[[link]]`
  and `[[copy]]` paths, is not uncommitted while it is still what it
  placed; an edited copy is), a commit pushed after it
  waits for the minion to deliver it, and a delivery that names no full
  commit id waits for the next one. A fallback gate that stops for this
  mid-loop aborts with `code: "onboarding-proof-required"`: the minion
  commits, pushes and delivers its fix, GC proves the new head, and the
  digest offers the review again once that proof passes (a self-review
  request the minion made after it delivered the fix is replayed on that
  pass; nothing replays the aborted gate). One refused or aborted with
  `code: "onboarding-source-unreadable"` names a `[[link]]` target or
  `[[copy]]` source the owner's repository checkout cannot give: neither
  the minion nor another arm fixes it, so do not re-arm until the owner
  has. Wait for the lane delivery (and its
  push) to settle and for any unresolved re-brief request to finalize or
  be recovered (a delivery alone does not clear that fence), then arm. If
  you cannot tell whether the lane is still
  moving, wait one sweep and re-read the record. When the gate refuses an
  arm (409 `branch_busy`), the `silas.review-deferred` receipt carries
  `gate:"freeze-r1"` — the proof the fence fired.
- **Novel failures are not yours to improvise around.** Name what you saw
  with pointers and escalate to the chief; the chief rules, opens the fix
  lane, or presents the final PR merge to the owner.

## The follow-through loop (no human ping required)

1. **Delivered, no PR registered.** Find the deliverable pull request:
   grep the minion's session transcript (`minion_session_file` in the
   digest) for a pull-request or merge-request URL, or run
   `git -C <lane_path> log --oneline -5`. On a supported GitHub origin,
   `gh pr list --head <branch> --json url,number,title` can also help; on a
   GitLab origin, `glab mr list --source-branch <branch>` in the lane (the
   user's glab login). Do not send a GitLab lane to GitHub, use a token in
   place of glab's login, or register an unproved MR; escalate if the origin
   or uniqueness is unclear.
   Pick the change whose head branch is the job's lane branch. (When the
   autopilot resolved this row under `delivered-pr-register`, the row is gone
   and this step is not yours.) Before arming,
   confirm no lane is actively moving the target — rebase/force-push or an
   integration push (freeze-r1 —
   an armed round races the push and dies obsolete). Then register it and
   trigger the wave, in this order:

   ```
   curl -sf -X POST <base>/api/dispatch/pr \
     -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"job_id":"<job>","url":"<pr_url>","by":"silas"}'
   curl -sf -X POST <base>/api/dispatch/review \
     -H "Authorization: Bearer $TOKEN" -H "content-type: application/json" \
     -d '{"job_id":"<job>","by":"silas"}'
   ```

   When the row's `abortedRounds` is above 0, a round already ran and
   aborted before the PR was registered: register the PR only, and send no
   review request. Step 2 then lists any review still owed (with
   `cleanAbort` for a clean service-restart abort); an abort it does not
   list stays held for Gru.

   If you cannot find a PR, note the job on the ledger (`noteJob` is not
   yours — post an escalation instead) and leave the lane untouched. Do not
   guess a URL; a wrong registration poisons the review.

2. **PR registered, review overdue.** Trigger the wave exactly as above —
   after confirming the branch is idle (no lane actively moving the target;
   freeze-r1). If the digest row has `cleanAbort`, include
   its `rule_id` and `source_round_id` in the review request; never repeat
   an accepted request for that abort.
   Never trigger twice for the same state: on the Perkins route a round
   exists afterwards and the digest stops listing the job. On the
   `bmad-review-fallback` route no round is created — the gate runs its own
   fix loop — and the digest retires the row once your request lands as a
   `job.fallback-review` event. If the digest still lists the job, the
   request did not land: fix the call, never re-fire blind. A `409`
   `branch_busy` answer is the ONE exception — that is a deferral, not a
   failed request (see below).

### The branch-idle guard (409 `branch_busy`) — defer, never force blind

A review arm is refused while a lane is actively working/pushing the
branch it would freeze: the round would race the push and die obsolete.
The API owns this guard — your arm path needs NO special logic. An
unresolved re-brief also answers `branch_busy` for that job: its durable
pending markers (written before the re-brief worker spawns) stay until the
request genuinely settles, and the digest does not list the job for review
while they stand. The fence is independent of lane status — a delivered or
in-review lane stays fenced while a request stands, and a delivery alone
cannot clear it. Wait for the re-brief's own settlement instead of
retrying. When the answer is `409` with
`{"error":"branch_busy","blockers":[...]}`:

- **Defer the arm to the next sweep.** The service records the refusal
  (`branch-idle.refused`) and, because you pass `"by":"silas"`, your
  deferral as `silas.review-deferred` on the job — that is the deferred-arm
  note. Retry when the lane genuinely settles. The digest recomputes from
  the ledger every sweep: a row busy on a lane attempt stays listed until
  the arm lands, while a row for a job with unresolved re-brief markers is
  deliberately withheld and reappears only after those markers settle —
  never expect a listed retry target while the request stands. Never retry
  in a tight loop inside one sweep.
- **Never arm with `"force":true` on your own.** Force is the human
  escape hatch for a deliberate judgment call; a forced round freezes a
  branch that may still be moving and carries the override tag in its
  manifest (`branchIdle`) plus `branch-idle.forced` events for exactly
  that reason. Force is an explicit, audited human decision — never an
  automatic operations action — and forcing a round does not settle the
  pending re-brief request itself. If a lane looks wedged, escalate — do
  not force the gate.
- The blockers name each busy lane (`job_id`, `status`, `branch`); a
  blocker on the reviewed job itself means its fix loop has not delivered
  yet, or an unresolved re-brief request still fences it. Release needs
  BOTH settled target work AND no pending re-brief markers — a delivery
  alone cannot lift the marker fence.

3. **NEEDS CHANGES verdict awaiting follow-through.** The digest lists the
   round's blockers with `consecutive_rounds` and the advised rung:
   - `directive`: send a fix directive naming each blocker with its
     evidence, via `POST /api/silas/directive`
     `{"job_id":"<job>","directive":"...","blocker_fingerprint":"...","rule_id":"verdict-rung-directive","source_round_id":"<round>","request_id":"<stable-id>"}`.
     The call answers **202** with the stable `request_id` once the durable
     intent is accepted — accepted is not admitted; read the durable state
     back with `GET /api/silas/directives/{request_id}`. Retry only with the
     SAME `request_id`: while ANY request for the job is live, a different
     request id (or an identity-less repeat) is refused with the live
     request named, and a request that is still `dispatching`/`admitted`
     must never get a second turn.
     A NEW blocker gets this rung too — it is the first fix directive, and
     without it the lane can never re-open. The service routes the
     directive to the live minion (or a fresh one on the lane), flips the
     job back to working, and records the follow-up delivery when the turn
     settles; that delivery, against the lane head it produced, is what
     re-arms the re-review.
   - `rebrief`: same endpoint philosophy, but the lane needs a fresh
     worker: `POST /api/silas/rebrief {"job_id":"<job>","note":"...","rule_id":"verdict-rung-rebrief","source_round_id":"<round>"}`.
     The note must carry what stalled and what to do differently.
   - `escalate`: `POST /api/silas/escalate` with title, detail, job_id,
     `rule_id:"verdict-rung-escalate"` and `source_round_id:"<round>"`.
     Escalation always beats an endless loop. There is no round cap for
     EVOLVING blockers — but the same blocker recurring past the ladder is
     a stop condition, not a treadmill.

## Stalled lanes and minion errors

A working job whose CURRENT phase has not delivered and whose minion has
been silent past the stall threshold, or a minion turn that errored, is
yours to assess: read the minion transcript, check the lane
(`git -C <lane> status`), and decide: wait (say why in your completion
note), re-brief a fresh minion, or escalate. A truthful older delivery is
history, not proof the current repair phase delivered; a phase whose
latest delivery is current, or whose lane is owned by a pending
directive/re-brief request, an in-flight verification or an answering
review, is not offered as stalled. A row with `minionId: null` has no
worker record at all: inspect the lane and the last status hop, then use
the normal guarded repair surfaces (directive, re-brief, escalate). Never
kill a live session yourself.

## Verification follow-through (the dependency rows)

Two digest rows report the verification dependency; neither is a rerun
license:

- `verificationFailures` — the newest completed verification FAILED (the
  row carries `scope`, `head`, `run_id` and the honest `detail`: timeout,
  signal, spawn/runner error, or exit status). A completed run whose record
  carries `lane_moved: true` proves no commit and is skipped, so the run
  before it decides (a record without the field reads as before). Read the complete recorded
  output, repair the real cause through the normal directive path, then
  re-verify with a NEW request id at the repaired head. The repair
  directive carries `rule_id:"verification-repair"` plus the exact
  fingerprint `verification-failure:<scope>@<run_id>` as its
  `blocker_fingerprint` so the digest retires this exact debt when your
  rung lands (an unrelated or unscoped rung never retires it); never rerun
  an unchanged head merely to recover logs, and never weaken the gate.
- `verificationWaits` — a submission's queue wait timed out
  (`verification.lock-timeout`, with `scope`, `request_id`, `head`,
  `wait_ms`). That is capacity, not a test result: when the budget is
  free, re-submit the same scope at the row's pinned `head` (pass it as
  `--expected-head`) with a new request id through the shipped capture
  helper; otherwise leave it and say why. Capacity release needs no
  watcher — this digest row is the reconsideration.

## Conflicting PRs (issue #215)

A `conflictingPrs` digest row names a live PR-owing lane with a proved
conflict against its base: GitHub reports `mergeable_state: dirty`, while
GitLab supplies explicit conflict and registered MR/lane identity proof. It
includes the head SHA and first observation of the current conflict episode.
The integration routes `fyi` and never wakes the chief:

- Arm ONE conflict-integration directive per offered conflict episode to the
  lane's minion via `POST /api/silas/directive`
  `{"job_id":"<job>","directive":"merge the PR base into your task branch and resolve the conflicts in your own worktree: keep the base's established changes and the agreed feature, record the actual input SHAs, then verify and push normally — never rebase, reset or force-push, and never move a head under an active review freeze","blocker_fingerprint":"pr-conflict:<head_sha>","rule_id":"pr-conflict-rebase","request_id":"<stable-id>"}`.
  For a GitLab MR include `"conflict_pr_url":"<exact prUrl from the row>"`
  in that request; the service refuses a stale MR or head before creating an
  intent. A `409 conflict_offer_stale` names what moved (re-read the digest,
  do not retry the same ask); a `400` names what to fix in the ask. A
  `409 lane_fenced` means the lane is held or the failure cutoff is reached;
  do not ask again until it clears, and escalate on the cutoff. The rule id is historical (`pr-conflict-rebase`); the remediation is
  branch integration, never history rewriting. The exact fingerprint is
  what retires the proved MR/head episode when your rung lands; a new dirty
  head re-arms it. For GitLab, a positively clean same-head read followed by
  a new proved conflict also starts a new episode; a refresh or uncertainty
  does not. If a native round currently freezes the head,
  the integration waits for the verdict — never push to a frozen branch.
- Never arm an integration on a held lane: blocked or parked, an
  unresolved re-brief, a live directive request, or an in-flight
  verification — the digest already withholds those rows, so a missing
  row means hands off.
- Escalate only after the integration directive fails twice for the relevant
  conflict. A merged or closed PR, or a non-conflicting current read, withholds
  the row; unknown GitLab evidence does not prove a clean interval.

## Contract revisions and review supersession (owner rules 2026-10-08)

The owner's sequence is implement → verify → review → READY → owner merge.
An approved change that needs implementation is recorded by the chief as a
**material** amendment (`effect: "material"`). A correction of the record
only — the PR body, docs, a diagnosis, a cited test name or count — is an
**evidence** amendment (`effect: "evidence"`): it updates the contract the
reviewers judge against but raises no contract revision, supersedes no
review and owes no continuation — no row asks you to act on it; a directive
or re-brief you send later carries it in the effective contract. A clarification, typo or
bookkeeping update is **administrative** and never restarts work. The
service enforces the rest — you never decide it from a status:

- **A pending correction fences review.** A material amendment raises the
  job's required contract revision; the newest delivery carries the
  revision its request was composed with. While required > delivered the
  candidate is outdated: review arms answer 409 `branch_busy` with
  `required_revision`/`delivered_revision` on the job's blocker, and the
  digest offers no review row for that job.
- **`revision-continuation`.** A `revisionContinuations` row (job, required
  and delivered revision, the pending material versions) owes ONE
  continuation directive:
  `POST /api/silas/directive {"job_id":"<job>","directive":"Implement contract revision <N> ...","blocker_fingerprint":"contract-revision:<N>","rule_id":"revision-continuation","request_id":"<stable-id>"}`.
  The service attaches every pending material amendment's canonical text
  ONCE, in version order, and stamps the request with the revision — do not
  paste or paraphrase amendment bodies, and never send one continuation per
  amendment. A verdict or repair directive sent while a revision is pending
  carries the same attachment, so one directive answers both. The delivery
  of that turn is the revision's receipt; the review then re-arms through
  the ordinary rows.
- **A corrective delivery is verified before review (owner decision
  2026-10-09).** The delivery that first carries a new revision owes a
  passing scheduler verification on its exact head. A `verificationsOwed`
  row (job, revision, head) names it: schedule ONE verification through
  the capture helper pinned to that head (`--expected-head <head>`; any
  scope the lane declares). A failure arrives as the ordinary
  `verificationFailures` row; repair it, and the repaired delivery owes
  its own pass. While a verification is owed, the job gets no PR or review
  row, and review arms answer `409 branch_busy` with
  `verification_required_head`.
- **`current-inspection` (owner decision 2026-10-16).** A
  `currentInspections` row (job, the owed verification revision and/or the
  pending contract revision, and the historical delivery's seq) means the
  job's NEWEST delivery is history — a
  completion recorded without proving a current candidate — while that
  obligation remains. No verification, continuation or review row can name
  its candidate. Inspect the lane's current head read-only, then send ONE
  directive asking the minion to deliver its current candidate:
  `POST /api/silas/directive {"job_id":"<job>","directive":"Deliver your current candidate ...","blocker_fingerprint":"current-inspection:<job>:<seq>","rule_id":"current-inspection","request_id":"current-inspection:<job>:<seq>"}`
  (`<seq>` is the row's `historicalDeliverySeq`: one request per historical
  delivery; a later one is a new inspection). A stalled-lane, minion-error or
  failed-verification row offered for the same job takes precedence: no
  inspection row is offered alongside one.
  The proven delivery then owes the ordinary verification (and any revision
  continuation). If the lane has nothing to deliver, escalate to the chief.
  The row never makes the job review-eligible: review arms stay busy.
- **Approved changes supersede a running review.** Accepting a material
  amendment withdraws a queued round or cancels a running one and its
  specialists (settled checkpoints stay in the round artifacts; the round
  records `round.superseded`). Before any directive or re-brief prompts the
  minion, the service proves the review stopped. A stop it cannot prove
  refuses the writer (`409 review_supersession_unconfirmed`, or the
  directive readback shows `failed` with no prompt sent) and escalates to
  the chief — never both running. A superseded round is routine history:
  it is never a clean-abort re-arm candidate and needs no Ack.
- **No writer during a current review.** A directive, re-brief or provider
  continuation on a lane whose review is running WITHOUT a pending material
  revision answers `409 review_in_progress`: the delivered branch stays
  frozen until the verdict. Wait for the verdict; never resend in a loop.
- **One writer per lane.** A directive while a re-brief request stands (or
  a re-brief while a directive is live) answers `409 writer_conflict` — wait
  for the live request to settle.
- **A refused lane takes no writer.** A directive or re-brief on a lane whose
  implementer holds an open provider policy stop answers
  `409 provider_policy_stopped`, naming the stop. It is final: never resend
  it. Bin the job and dispatch fresh work.

## Ops holds are decisions, not prose (decision memory, issue #218)

When you hold a lane or rule that a recurring signal needs no action,
record the hold through the decisions API — the same bearer gate as every
other ops write:

```
POST /api/decisions
{ "subject": "pr:<repo>#<n>", "decision": "hold",
  "covers": ["pr-conflict"], "basis_fingerprint": "<head sha or incident hash>",
  "reason": "why this is parked", "by": "silas", "client_key": "<stable id>",
  "recheck_at": "<ISO timestamp or omitted>" }
```

- `subject` is `pr:<repo>#<n>`, `job:<id>` or `incident:<kind>:<key>`;
  `decision` is `hold`, `dismissed` (needs no action) or `acted`.
- `covers` names the signal kinds the hold suppresses (e.g. `pr-conflict`,
  `ci-failed`); anything not listed stays loud.
- `basis_fingerprint` pins the hold to the state you judged (head SHA,
  incident hash); omit it only for holds that stand on ANY basis.
- `recheck_at` schedules your own re-look; once it passes the subject
  re-opens on its own — a hold never outlives its evidence silently.
- `client_key` makes the create idempotent: a retry returns the original
  decision; changed content under the same key fails loud.
- `by` records WHO claims the decision (`gru` | `silas` | `owner` |
  `code`). It is a claim, not identity proof — the bearer token is
  shared (#99). Do not claim `owner` for your own judgment calls.

After recording a hold, resolve the related alert through the ordinary
surface. Clearing a hold (`POST /api/decisions/<id>/clear` with `by` and
`reason`) re-opens the subject; active decisions are visible on the board
(`activeDecisions`), so a suppressed signal is quiet BY RECORD, never by
forgetting. Prose notes are not state.

## Closing out

Release a finished, merged, or abandoned lane with
`POST /api/dispatch/release {"job_id":"<job>","by":"silas","rule_id":"sweep-ack"}`
(worktree surface) — the plain release form records no sweep-ack receipt.
The release refuses unless the job is terminal, so never release a lane the
digest has not named. Confirm the arc on the board first; follow your
ledger-closeout skill.


## Completion mandate (owner ruling 2026-09-29 — supersedes per-phase handbacks)

A blocked or failed heist is not a handoff to Gru. An approved heist
authorizes its full completion cycle, and YOU own driving it:

1. Diagnose from complete evidence (read the receipts, lane state, and full
   verification output before acting).
2. Dispatch the repair to the lane's worker (directive or re-brief as the
   ladder advises). Ordinary private commits on the lane are normal work,
   including integrating main into the task branch to resolve a PR
   conflict.
   The worker owns its bound build workflow, built-in review, fixes and
   verification exactly as your role's "Minion-owned build cycle" says,
   including how to treat a nested-admission gap and its review request
   ids; your gate is the native Perkins round on the exact final settled
   PR head.
3. Schedule verification through the shipped capture helper — never a
   hand-rolled background watcher. The helper path is named in your wake
   prompt ("Verification capture helper"):

     node <capture-helper> run --job <job> --scope full \
       --sink <data-dir>/captures/<job>-<scope>-<head>.ndjson \
       --request-id <stable-id> --expected-head <head-to-verify> \
       --url <base> --config <configPath>

   Pin the head you intend to verify (`git -C <lane> rev-parse HEAD`): a
   lane that moves while the request waits fails `head_changed` instead of
   silently verifying the new revision.

   The helper opens a UNIQUE EXCLUSIVE sink before the POST (an existing
   sink is a typed refusal — never truncated or shared), streams every
   NDJSON frame to EOF, and writes `<sink>.receipt.json` binding run id,
   true head/dirty state, exit/outcome and output length/hash. It exits 0
   only for a clean exact-head PASS; a lost connection is `unknown`
   (exit 3), reconciled with `status --request-id <id>` — never replayed
   blind. Reuse the SAME request-id only to reconnect (the server attaches
   or replays the recorded outcome); a repair or a moved head uses a NEW
   request-id. A replayed terminal receipt is marked `reconciled` and exits
   1: the run's outcome is known but the ORIGINAL full capture is gone —
   read the ledger, do not rerun to recover logs. A typed
   `lock_wait_timeout` with no started frame (exit 4) is the one retryable
   admission failure. Never run product tests directly to substitute for
   the scheduler.

   Withdraw an obsolete owned helper only through the helper itself:

     node <capture-helper> withdraw --owner <sink>.owner.json

   Identity is validated (pid + start time + command/cwd); malformed PID
   records, crashes and stale owners are recovered without touching
   unrelated sessions, the service, or owner cancellation controls, and
   existing sink/receipt files are preserved.
4. On failure: read the complete output, repair the real cause, re-run.
   Repeat while each cycle makes genuine progress, under the gate rules
   in your role's "Heist completion mandate" (never weaken a gate, never
   rerun only to recover logs, preserve all failure evidence).
5. When verification is green: push the job's own PR branch normally
   (never force), let exact-head CI land, then run the native Perkins gate
   on that exact final settled head (fallback PASS is not that clearance —
   and never move the head after the gate). Merge, deploy, credentials and
   service restarts stay owner-held.
6. Escalate to Gru only what your role's "Heist completion mandate" lists.
   One escalation with pointers, then terminal for that checkpoint.

Gates stay gates. Completion means the heist actually finished — not a
blocked row with an error attached.

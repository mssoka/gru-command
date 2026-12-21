# The dispatch flow

The heist arc, in-product (EPICS E8; SPEC rulings 2, 17, 18). Every step
lands on the ledger — the record of record — and the board renders the
whole arc live.

```
 Gru (chat)          ops (Silas role)            minion                  Perkins hybrid
 ──────────          ─────────────────           ───────                 ───────────────
 consult → plan
 briefing ─────────► job row (briefing verbatim)
                      │ fresh worktree + branch
                      ├─────────────────────────► spawned IN the worktree
                      │                           briefing turn …
                      │                           deliverable + PR link ◄─┤
                      │                                                   one lead
                      │                                                   9/8 whole-change lenses
                      │                                                   (lead-selected batches)
                      │                                                   verify + audit
                      │                                                   report → PR comment
 release ◄─────────── sweep (preserve-first)                            (chips live on the board)
```

## 1. Briefing (Gru, chat-side)

The user brings intent; Gru consults and settles the plan
(plan-before-heist is Gru-side canon). The output is a briefing a
stranger could execute: goal, boundaries, acceptance, verification.

## 2. Ops handoff (dispatch)

`POST /api/dispatch` `{job_id, repo_path, title, briefing, display_name?, profile?, prebootstrap_patch?, correction?}` — the
mechanical handoff behind the chat surface. `display_name` is an optional
short heist label authored at handoff; it does not replace the full title or
worker identity. Older jobs without it use a shortened title on minion cards.
`prebootstrap_patch` is an optional, narrowly scoped, hash-pinned dependency
package reference; its authorization, schema and failure/readback contract are
specified in [WORKTREES.md §1a](./WORKTREES.md#1a-guarded-pre-bootstrap-dependency-patch).
It is not a setup-skip switch or arbitrary source-write API.
`profile` (#799) names the game task profile the job runs on (`designer`,
`engineer`, `quick`, `reviewer` or one configured under
`[game_dev.profiles.<name>]`). Every job in a repository in game mode needs
one, from this field or from the rules in
[GAME-DEV.md](./GAME-DEV.md#heists-dispatched-outside-a-plan) (a Plan-room
briefing's `heist.profile`, `reviewer` for a review child, the parent's
for another child); a game job with none, or a `profile` on a software
repository, is refused `422 task_profile_refused` before anything is
created. A blank or non-string `profile` is a `400`. The `202` answer adds
`task_profile: {profile, runtime, model, thinking_level}` when the job has an
assignment (a review request's early `202`, below, does not: the job's record
and the board have it), and the job records it as its `job.task-profile`
event. A profile that fails only when the worker starts, after the job was
created, answers `409 task_profile_dispatch_failed` with `job_id`,
`job_status`, `profile`, `detail` and `retry_authorized: false`: the job
exists, blocked with a note, and is not dispatched again under that id.
`correction` (`{body, supersedes?, approval: {by, reference}}`, #640) is one
material amendment that travels with an ordinary implementation dispatch, for
example the fix for a pushed-back briefing review: it is committed with the job
row, the first prompt (step 4) carries the effective contract at that revision,
and the dispatch delivery records it
([REVIEW-INPUTS.md §3](./REVIEW-INPUTS.md#3-approved-canonical-amendments)).
A review dispatch (`deliverable: "review"`) may carry a `request_id` (#678):
it is then answered `202` once the job row and its handoff are recorded, and
steps 2–4 continue in the background; the request is read back at
`GET /api/dispatch/jobs/<job>/review-request`
([REVIEW-INPUTS.md §10](./REVIEW-INPUTS.md#10-asynchronous-review-requests-issue-678)).
A lane makes these calls with its own job token (`GRU_JOB_TOKEN`), which works
only for its own job's reviews and its game test checklist (its evidence and
the live checklist read), never
with the instance `[auth]` token
([REVIEW-INPUTS.md §11](./REVIEW-INPUTS.md#11-job-tokens-issue-678)). It waits
for its reviews and its head's CI with one call,
`POST /api/dispatch/jobs/<job>/wait`, that answers as soon as they settle
([REVIEW-INPUTS.md §12](./REVIEW-INPUTS.md#12-waiting-for-reviews-and-ci-issue-704)).

1. **Job row** — briefing recorded verbatim; status `dispatched`.
2. **Disk floor and lane** — one git worktree per job on branch `gru/<job>` at
   the FETCHED origin default-branch head (worktree manager, below; a fetch
   failure degrades to local HEAD with `base_source:
   'local-head-fallback'` recorded, never silently). A pre-bootstrap patch
   refuses that fallback and must name this exact fetched base.
3. **Optional patch, then unchanged setup** — only an explicitly contracted
   exact package may change the allowlisted dependency file inside the new
   owned lane. The committed manifest, links/copies and setup commands remain
   unchanged and must all succeed. Without a package this step is the existing
   setup path. A patch/setup failure blocks the job and retains the patch lane,
   its creation receipt and the evidence; no worker starts and no automatic
   retry runs.
4. **Minion** — a fresh agent session spawned with `cwd` = the worktree
   (SPEC ruling 17: dispatch cwd is the PROJECT root on every runtime;
   project conventions remain applicable there). New jobs receive the
   GC-owned workflow plus explicit registered job/private artifact context;
   ambient BMAD does not select execution settings. The lane keeps its exact
   binding for its life; historical BMAD jobs retain their original contract
   ([GC-WORKFLOWS.md](./GC-WORKFLOWS.md)). The briefing prompt is
   delivered as the session's first turn: the briefing as dispatched, or, for a
   dispatch that carried a correction, the effective contract and its revision
   note.

Failures are loud. A regular spawn failure sweeps the fresh worktree back out
and blocks the job with a note. A consumed pre-bootstrap patch is different:
any failure before its worker is admitted keeps the lane, its creation receipt
and the readback evidence; see [WORKTREES.md §1a](./WORKTREES.md#1a-guarded-pre-bootstrap-dependency-patch).

A heist that is approved but not dispatched yet is not held in conversation: it
is enqueued in the durable pipeline (`POST /api/pipeline/enqueue`) with its full
briefing, and the service dispatches it when its prerequisites are met and a
resident worker slot is free. The pipeline calls the dispatch service directly,
not this route: an entry carries only the job id, repository, title and
briefing, plus the one correction attached to it while it waited, and
admission runs the same briefing-review gate before it dispatches,
so an enforced-tier entry waits on its review and is dispatched with the
attached provenance. Endpoints, states and the admission rules are in
[PIPELINE.md](./PIPELINE.md).

## 3. Lifecycle on the board

The ledger's event stream drives the board: `job.handoff`,
`job.minion-spawned`, `job.delivered` (or `job.minion-error`), the PR
link (`POST /api/dispatch/pr`), review rounds with per-lens chips, and
the sweep. Statuses track that stream automatically: the settling turn
moves `working → delivered` (ok) or `working → blocked` (error), and a
registered PR opens the review window (`working|delivered →
in-review`). Merge detection is NOT internal — nothing here writes
`merged`; the external sweep (Silas) is the remaining caller. The board
groups by repo; the phone is board-first.

## 4. Review waves (Perkins)

`POST /api/dispatch/review` `{job_id, target_ref?, no_spec?, evidence?}`
freezes one exact target/base/diff/spec set in a detached review worktree. An
arm may carry private evidence uploads; the frozen round binds the effective
amended acceptance and the exact-target CI receipt, and the amendment/contract
endpoints (`POST /api/dispatch/amendment`,
`GET /api/dispatch/jobs/<id>/contract`) manage that acceptance. A
**material** amendment (owner rules 2026-10-08) makes the delivered candidate
outdated: review stays fenced until a delivery carrying that revision lands
(a continuation's, or, for a dispatch-carried correction, the dispatch's own),
and a review already owning the lane is superseded — proven stopped
before any directive or re-brief prompts the minion (REVIEW-INPUTS.md §4). An
**evidence** amendment corrects only the record (a PR body's count, a cited
test name, a doc): it raises no revision and supersedes no review, and a round
armed after it judges the record against it. See
[REVIEW-INPUTS.md](./REVIEW-INPUTS.md); a private-evidence arm is refused on
the bmad-review fallback route rather than silently reviewed without it. The arm
first passes the **branch-idle guard**: while any lane is actively
working/pushing the target branch (`dispatched`/`working`/`in-review`
with no settled delivery for its current attempt — a PR link flips a lane
to `in-review` mid-attempt, so that status alone is not proof of
settlement; a `delivered → in-review` flip starts no attempt), the API
answers `409 branch_busy` with
`blockers: [{job_id, status, branch}]` and the same check re-runs
immediately before the freeze, so a lane re-opened mid-setup is refused
the same way. The guard compares a lane's RECORDED branch (or the
`gru/<jobId>` branch a `dispatched` job is about to create). A lane that
checks out its own branch but pushes a FOREIGN PR branch (a rebase/
salvage lane) is invisible to that comparison — no lane declares a push
target yet (issue #121 records the evidence and the declared-push-target
extension). Silas's standing freeze-r1 rule — never arm while any known
lane is actively moving/pushing the target (rebase/force-push or
integration) — is the control for that class. The same recheck runs after a failed pre-flight and before
the bmad-review fallback gate admits — a re-brief or lane re-open landing
during the awaited pre-flight refuses the fallback arm (409, or a queued
replay re-queue) instead of starting a fallback reviewer; the fallback
recheck enters through the same `arm`-phase guard, so a forced fallback
admission carries two `arm`-phase `branch-idle.forced` records where the
native route carries `arm` + `freeze`. A running fallback gate also
re-proves its lane, marker and replay-authorization facts at each round
intake, after the default reviewer's worker admission and asynchronous
spawn, and after the reviewer returns. It compares the current attempt,
delivery and branch owners to the audited admission snapshot: a new working
attempt, newly busy foreign lane, or replaced checkout cannot approve the
old diff. `force` in the fallback covers only blockers present at the
original arm, not a new request during preflight or an active reviewer.
It also compares the durable re-brief settlement watermark from admission
and each round's diff intake: a request that begins and settles while the
reviewer runs cannot approve the old diff. Those boundary re-proofs
emit no branch-idle audit rows: at admission a replay whose job is
blocked/parked is HELD (`job.review-handoff-held` plus escalation,
requiring a new validated request), while after admission the gate stops
as `job.fallback-review` phase `aborted` with a free-text reason and no
held identity. Terminal (`merged`/`done`/`binned`) jobs take the
canonical terminal refusal before any busy check — a stale marker never answers
`branch_busy` and never resurrects the job. The reviewed job's OWN
unresolved request fences the review regardless of an explicit
`target_ref` naming another lane; unrelated foreign lanes keep their own
branch-matched busy semantics. A `blocked` gate terminal reports the
failing round in `iterations`; an `aborted` terminal reports only
completed rounds (the aborted event's `iteration` names the round not
taken). The arm passes
only when the target work is genuinely
settled AND no re-brief request is unresolved — a delivery alone does not
release a fenced lane. A lane with an unresolved re-brief request counts
busy the same way: the durable pending markers written before a re-brief
worker spawns (cleared only when the request genuinely settles, via
finalization or boot recovery) fence the target regardless of an older
delivery or a status flip — the fence can coexist with a delivered or
in-review status — and the Silas digest rechecks every proposed review
at final publication, after any async blocker-history work. A live re-brief
finalizer matches the exact admitted marker IDs as well as any phase ID:
ordinary requests have no phase ID, so an older turn cannot consume a
newer request's markers. Settlement publishes `silas.rebrief-settled` in
the SAME transaction that clears the markers, so a queued handoff that
re-queued on the earlier delivery can retry without waiting for another
sweep — and a settlement publication failure rolls the clear back instead
of stranding the handoff behind already-cleared markers. `force: true` is the owner's explicit override —
never an automatic operations action; a forced round is tagged in its
frozen manifest
(`branchIdle`) and the event log (`branch-idle.forced`), refusals land as
`branch-idle.refused`, and a Silas auto-arm deferral lands as
`silas.review-deferred` (retry on the next sweep). For a job
with a registered PR, the target is resolved from the pull request's own
live head: the code host's `headRefName` decides WHICH branch is fetched
from `origin` — a lane ref synthesized from the job id (`gru/<jobId>`) is
never the freeze source — and the fetched tip must equal the live
pull/merge-request head. A resolved ref that fetches nothing, a moved
head, or an unverifiable host answer aborts the request before a round or
lens exists (an action-required escalation names the resolved mismatch).
A round has
one real Perkins lead reviewing the complete frozen change. The pinned
policy's catalog makes nine whole-change specialist lenses available (blind,
edge, acceptance, security, architecture, codebase, tests, performance,
operations) — eight when `no_spec: true` explicitly removes the
spec-dependent acceptance lens. The lead's system prompt lists each lens of
its catalog with that lens's policy brief, and the lead
SELECTS which specialists help the
change: availability is never a mandatory coverage gate, and a subset (or
none) is a valid review. Specialists run in explicit tool-call batches
bounded by the round's admitted resident wave and provider pacing; the lead
splits oversized work across calls, and any number of batches completes
inside the SAME round, frozen target and lead. A round is bounded to 16 real
specialist runs (retries included), two attempts per lens, and two real
terminal submissions (free preflight is distinct); failed attempts count and
stay recorded, and a completed lens cannot be rerun for a second opinion.
An attempt the provider refused on policy grounds (`cyber_policy`) is never
retried on its handle or admitted again for its lens, even after a restart;
the lens stays without coverage (#681).
Every specialist result fits one tool response the lead can read (a larger
one fails its attempt with feedback to report fewer, shorter findings); a
response lists any result it could not carry whole as `withheld`, and the
lead collects it by calling the tool again for that lens, which starts no
child. A result never collected stays recorded as not delivered.
Lenses the lead did not use are reported as `not used`, never as coverage.
Immediately after the freeze (and before the run promise or any lead/child
spawn), an **admission preflight** re-validates the complete frozen packet
read-only — head binding, every declared artifact digest, evidence
attachment bytes, the CI record's shape, and the spec's explicit CI and
verification sections (a no-binding verification run freezes an explicit
UNAVAILABLE disclosure, never silence) — and refuses with one exhaustive,
named missing-input list (`round.admission-preflight`); a refused round
aborts without spawn. Parent-failure truth (gh-169): a round whose PARENT
fails after a review owner spawned (lead transport death, restart,
finalization crash) records exactly one `round.parent-incident` event;
lenses with a started attempt carry an honest interrupted-execution error,
and never-started lenses keep their `pending` chips — one lead disconnect
is one parent incident, never a slate of failed specialists. A PRE-SPAWN
interruption (setup shutdown or a pre-spawn workflow failure) is not a
parent incident: it leaves the durable negative owner receipt
(`round.review-no-spawn`) and an INCOMPLETE report whose heading says
setup refusal/interruption — no incident event exists to find.

A crash during setup is the same case, found at startup (#466).
`beginSpawn` records the round `live` before any spawner runs, so a round
that never went `live` spawned nothing. Startup recovery aborts it with
that receipt, written atomically with the abort, even when the crash came
before the owner marker (`round.review-owner`). Its INCOMPLETE reason is
the one startup recovery always records: `service_restart`,
`service_restart_missing_review_lane` when no review lane is registered,
or `superseded` for a superseded round. The receipt admits the replacement
review; on a restart reason, Silas's `clean-abort-service-restart` row
re-arms it. A round that went `live` never gets a receipt: its owner
marker binds the cessation proof instead. A pending round whose receipt
the ledger refuses (a duplicate owner marker, or agents or specialist
starts on a round that never went live) is aborted as if it had gone
live, with a parent incident naming the refusal, and escalated; its
replacement is admitted only once its ownership is proven.

A revision-expression or tag pin
(`origin/topic~1`, `origin/v1`) is not a branch spelling: the
advertised-tip movement probe skips it (the pin still binds through local
resolution and the pristine-checkout proof), so pinned rounds no longer
degenerate into check-failed movement.

- The lead receives only its declared product-native tools: four
  whole-change orchestration tools (run tracked specialist children, store
  bounded notes, preflight a candidate terminal submission, submit terminal
  proof) plus the bounded prior-revision reader on a re-review. It reads the
  complete frozen change with its confined read tools and owns delegation,
  investigation, verification, deduplication, prior audit, verdict
  calculation, and report authorship. Recording runs the exact terminal
  decision validator at store time; preflight uses the exact terminal
  validator without spending a terminal attempt, sealing the round, or
  accepting anything; a rejected terminal submission returns every
  violation in one bounded response, can be amended with a `{"mode":"delta"}`
  resubmission carrying only changed fields (merged host-side and
  re-validated as the whole), and still counts as one real attempt.
- Lens children are fresh, ambient-free sessions. Blind has no tools or
  repository/spec context; other lenses get confined read/grep/find/list
  tools. No reviewer gets shell, edit, write, ambient skills, extensions,
  settings, unrelated MCP servers, or nested delegation. A review session
  may declare product-native tools, and the ADAPTER exposes exactly those
  declared tools on every harness: pi injects them in-process, claude-code
  attaches a session-scoped, product-owned MCP bridge. The lead declares
  its whole-change orchestration tools; a lens child that declares native
  tools gets only its own (the `perkins_submit_findings` channel) and never
  sees the lead's. That seam is harness-independent by design — review
  isolation and tool exposure live in the adapter implementation, never in
  caller branches on harness.
- Child findings are evidence-paired at envelope construction: a finding that
  cites a real file must quote that file (or its frozen diff), so an attempt
  that mixes a candidate with foreign-file evidence fails at the child, well
  before the lead inherits it; the attempt stays retryable within the pinned
  lens bound.
- Findings leave a lens child only through `perkins_submit_findings` when
  the hosting runtime wires it; its input is validated against the exact
  finding schema and assistant text is never parsed back on that path. A
  runtime without the tool keeps the strict JSON-array envelope, whose
  tolerant recovery (fences, preamble, embedded array) only locates the
  array before the same exact schema validates every finding.
- The integrity-pinned package policy is the sole prompt authority for lead
  and child review behavior; interpolated repository/spec/convention text is
  untrusted evidence, never instruction. The host bounds attempts,
  concurrency, candidate/report bytes, and wall time; records every child;
  verifies exact run accounting (selected lenses, attempts, round budget),
  candidate ownership,
  frozen-commit evidence, prior audit, source stability, report contents,
  delivery, and canonical blocker arithmetic. Zero blockers is READY TO
  MERGE, 1–3 is NEEDS CHANGES, and 4+ is MAJOR REWORK NEEDED. Warnings and
  notes never block.
- A malformed child output consumes one attempt and may be retried within the
  pinned bound; a failed or exhausted specialist attempt is recorded
  lens-failure truth and never terminalizes the round by itself.
  Cancellation, restart, changed
  source/checkout, unsupported evidence, invalid audit, or delivery failure
  durably terminalizes the round as INCOMPLETE. It can
  neither post nor record approval. Startup reconciliation marks interrupted
  rounds INCOMPLETE and releases their owned detached lanes.
- A round cut by a graceful service shutdown records its INCOMPLETE reason
  as `service_restart` (#464). Startup recovery uses the same reason for a
  round that a crash interrupted. It applies at every stage:
  - during setup;
  - while waiting for resident slots;
  - mid-review;
  - after the workflow returned, before finalization;
  - during report delivery.

  A supersession, recorded or in flight, is never labelled
  `service_restart`; setup and mid-review cuts record `superseded`, as
  startup recovery does. Silas's `clean-abort-service-restart` row then
  re-arms the round on the unchanged delivered head after boot.

  A round cut during delivery keeps its delivery failure beside the reason,
  and stays held while its in-flight post is unreconciled. The next start
  asks the provider, read-only, as startup recovery does for a live round.
  Each later start asks again while the lookup cannot answer.
  - **Proven absent:** the row opens.
  - **Proven landed:** the post is retained uncredited and the round stays
    held for manual reconciliation; no later start asks again.

  A refused re-arm keeps the row, and each sweep tries again.
- A replacement round is admitted only once every earlier round's review
  owner is proven ceased. Ledger disposal state is not proof.
  - **Durable record.** When the owning process's adapter reports a review
    session `ceased`, the process writes `round.review-owner-ceased`
    (source `adapter`), bound to the round's unique owner marker. A
    restarted service still accepts it (#464).
  - **Dead-host proof.** An owner hosted by another process that left no
    record (a crash, or a round older than the record) may instead be
    proven gone. Claude Code needs all of these:
    - the host is gone. Its pid is dead, or the process now holding it has
      a different start identity from the one the marker recorded: a reused
      pid, or this service restarted under that pid. A marker with no
      identity under another live process's pid refuses;
    - no live process is rooted (argv or cwd) in the round's review
      worktree;
    - no live process names one of the round's session ids;
    - no session lock of the round is held by a live pid other than the gone
      host.

    pi still accepts its host's OS-proven death. Unreadable evidence
    refuses. A passing proof is recorded once (source `host-exit`), so it is
    never re-decided. The same proof clears a writer that is waiting on a
    supersession a restart interrupted.
  - **Refusal.** A refused request answers 400. The refusal names a
    process that may still run, or a file to clear, where there is one.
    Every later request re-checks. See [RUNTIME-PARITY.md](./RUNTIME-PARITY.md) ("A
    review owner from another process").
- The base is changed source only when the locally resolved base ref no
  longer contains the frozen merge-base (rewritten past it) or no longer
  resolves; nothing is fetched, so a host-side rewrite counts once it is
  visible locally, and the frozen base stays recorded as provenance.
- Installed builds load the integrity-pinned policy and Claude MCP server
  relative to the compiled package. Missing, tampered, symlinked, or
  source-fallback resources fail closed.
- The Claude stream-json CLI does not expose a deterministic lead-turn
  discriminator. Claude coverage therefore pins total lead time and terminal
  tool acceptance, while direct turn-count discrimination remains covered by
  the Pi/offline session path; no direct Claude turn-count coverage is claimed.

## 4b. Review-path selection: the bmad-review fallback gate (user amendment 2026-09-20, fork-3 extension)

Perkins is the PRIMARY review gate. At review request time — before any
round is created — a fail-closed four-leg capability pre-flight decides the
route:

1. **Bundled resource integrity** — the SHA-256-pinned Perkins policy loads
   (and the compiled MCP server carries its pin).
2. **Review model provider** — the configured review model resolves and its
   provider holds credentials (cheap probe; no generation call). On the
   claude-code runtime this is a CLI-availability probe; on pi it checks
   model resolution plus provider auth.
3. **Code-host integration** — a GitHub (`gh`) or GitLab (`GITLAB_TOKEN`)
   token valid for the exact repository remote: the preflight leg. (A GitLab
   token is also what reads a merge request's head pipeline for the round's CI
   evidence.) Verdict
   delivery rides the `gh` token only when no Perkins App bundle is
   installed; with a bundle, github.com publication is App-authored (see
   [PERKINS-APP-PUBLICATION.md](./PERKINS-APP-PUBLICATION.md)). Only GitHub
   and GitLab hosts are supported; other origins fail the leg closed
   (credentials are never sent to unknown hosts).
4. **Review policy enabled** — `[review] enabled = true` in config.

All legs pass → Perkins review (the gate). Any leg fails → the request
routes to GC's verified owned fallback review helper. The stable API route is
still `bmad-review-fallback`; no external BMAD skill is discovered or required.
The fallback carries FULL GATE semantics: the session returns
findings; the host triages them (release-safety categories — correctness,
security, data loss, broken builds, and related crash/regression/
vulnerability/injection/secret-leak tags — are BLOCKERS; the rest are
notes); BLOCKERS > 0 routes a fix directive to the implementing MINION
session, the lane's working diff is re-read, and the gate re-reviews after
fixes (bounded rounds); 0 blockers = PASS that clears review/fix routing
only — the fallback PASS is the review gate of record for routing and
fixes, never a Perkins READY and never merge clearance. The
fallback session is a bounded minion report task with read tools and one JSON
report write, without build-workflow injection, implementation edit or shell tools.
It reads the owned helper and is instructed never to gate, approve, merge, or
modify implementation code; every gate decision is the host's. The fallback
never records a Perkins verdict and never moves merge authority: only
required final CI plus an exact-head Perkins READY can authorize a final
PR merge, and the owner performs every final PR merge, everywhere — this
repository included — except a low-risk pull request (documentation, tests
or text people read that Perkins confirmed), and in a repository the owner
set to `"reviewed"` one Perkins passed, that GC's service merges by itself, in code
([CONFIG.md](./CONFIG.md), "Automatic merging" and "Merging code Perkins
passed"); no agent merges. A failed pre-flight is never a silent downgrade — the failed
legs, their remediations, and both recovery options (restore the exact retained
owned package/context or repair a new GC install / restore Perkins) are escalated
and recorded on the job as
`job.fallback-review` events. GitLab merge requests get the same SHA-bound
delivery discipline as GitHub (the frozen HEAD is verified before a note is
posted; a PR's recorded base is refreshed into the delivery record rather
than gating, since a pinned base is expected to trail a moving main), and
the GitLab probe, the poster and the freeze's CI-evidence read resolve their
token identically (`GITLAB_TOKEN`, falling back to `GL_TOKEN`). For a job whose
PR link is a GitLab merge request, the round's frozen CI evidence is the merge
request's own head pipeline, read once by the host just before the freeze
(`gitlab.mr-observed` / `gitlab.mr-read-failed`, bound to the exact reviewed SHA;
a merged-results pipeline never binds; the signal poll below observes live lanes
separately and no round binds its records; see
[REVIEW-INPUTS.md](./REVIEW-INPUTS.md#gitlab-merge-requests)). GitLab runs every
note body through its quick-action extractor and executes a line such as
`/merge`, `/approve`, `/close` or `/label …` as the posting account. The
report part of a publication is written by the review lead after it reads
code the MR author controls, so the whole GitLab publication body (the report
and the host appendix) is made canonical before anything is hashed, recorded
or sent: after redaction, every CR is deleted, one `\` is inserted
before the `/` of every line whose first non-whitespace character is `/`
(everywhere in the body — code, quote and HTML blocks included; GitLab's
extractor and command table are deliberately not modeled, and inside a code
block the `\` renders literally), and trailing whitespace is stripped. A line
that already starts with `\/` is left alone, so the rule is idempotent. These
canonical bytes are the artifact, the digest, the recorded attempt, the POST
body and the only body the provider receipt may echo (no whitespace, CR or
quick-action equivalence); the provider body bound counts them too. GitHub
publication bytes are unchanged. Attempts recorded before the rule are
compared by their frozen CR/rstrip-only form during reconciliation, which
still never becomes a receipt, and historical artifacts and receipts are never
rewritten. On GitHub the
delivery carries the eligible native judgment as its WANTED event: a
completed whole-change READY that owes no final whole-change pass is
published as a formal approval (`APPROVE`), a confirmed blocker set as a
formal change request (`REQUEST_CHANGES`), and every other conclusive
judgment — notably a delta READY still owing its final pass — as a
commit-bound comment. The delivery receipt must prove the state the
provider ACTUALLY enacted on the frozen head, so a wrong-state receipt
never records a formal decision; GitLab notes stay non-formal by
contract. During ambiguous `gh` recovery, an exact frozen-head/publication-
body review from a different known account in any submitted state other than
`PENDING` (including `DISMISSED`) remains unresolved: it is never credited to
the lookup account and never proves absence. GitHub
**publication** authenticates through the `gh` CLI when no Perkins App
bundle is installed; with a bundle, github.com publication is App-authored
while the review preflight still probes remotes through `gh` (see
[PERKINS-APP-PUBLICATION.md](./PERKINS-APP-PUBLICATION.md)).
A conclusive review is published only to a linked PR. When the job had no
link as its round started, publication first re-reads the job (a link
registered during the review is used), then asks GitHub for the open PRs
whose head is the job lane's branch. Exactly one at the reviewed head is
linked to the job (`round.pr-discovered`) and receives the review. Anything
else — none, several, a different head, a non-GitHub origin or a failed
lookup — aborts the round `no_pr_link`, and the escalation names what the
lookup found and the next step (link the PR, then re-arm). An active owner
decision holding `delivered-pr-register` for the delivery holds this link
too. A shutdown during the lookup ends the round as the restart's clean
abort, never as a missing PR.

Beside the four route-deciding legs, the same pass evaluates the
**non-blocking advisory leg `verdict-publication-identity`** (issue #444):
on a github.com remote with `[review] enabled = true` and no Perkins App
bundle resolving, the advisory names the gap — `verdict publication
identity: MISSING — reviews will run but verdicts cannot post (self-author
422)` — and logs it with the round. An advisory never changes the route
(the round still runs through Perkins) and never counts as a failed leg;
the boot check raises the same gap as one owner-required incident, so the
prerequisite is visible at install time and at every restart, not only
after a round's delivery fails.

Report artifacts persist before delivery, but the local round verdict is
recorded only after SHA-bound delivery proof succeeds; delivery failure
terminalizes the round as durable INCOMPLETE alongside the preserved
report — it never erases already-preserved findings.

## 4c. Verification scheduler — one global test budget (contention fix 2026-09-22)

Concurrent lanes used to each run their full suite with a worker pool
sized to the machine's cores; N co-tenant lanes oversubscribed the box
(observed load 15–22, vitest RPC timeouts killing green runs). That is a
coordination problem, not a capacity one: the service owns ONE cross-lane
verification budget.

- **Lanes request a run** through the authenticated ops surface —
  `POST /api/verify {job_id, scope}` (`scope` defaults to `full`) —
  instead of running the suite themselves. The command comes from the
  project's own declaration in `.gru-command/worktree.toml` (`[verify]`,
  `scope = "command"` pairs: the standing scopes every job uses), then from
  the job's own registered scopes (#665): a command one job needs for its own
  proof is registered for that job with
  `PUT /api/verify/jobs/<job>/scopes/<name> {"command": …}` (or the capture
  helper's `register-scope`), never added to the tracked manifest
  ([WORKTREES.md](WORKTREES.md#a-jobs-own-verify-scopes)). It runs inside the
  job's lane worktree. A job with no verify command from either gets a loud
  409 — no guessed command, ever — and an unknown scope a 400 that lists both
  sets.
- **The scheduler owns concurrency.** At most `[verify] max_concurrent`
  runs (default 1) run at once; further requests queue FIFO (except a long
  scope whose own cap is full, below). A queued request's wait is bounded
  by `lock_wait_timeout_ms` (default 15 min) as a **floor** and by the
  bounds of the runs ahead of it (each holder's `run_timeout_ms` plus its
  kill grace, re-derived whenever a run is admitted ahead of it or its run
  clock starts — issue #537), so a request is never failed while the work
  it waits for could still end.
  Outlasting both fails LOUD: the lane receives a typed `error` frame and
  the ledger a `verification.lock-timeout` record — nothing hangs
  silently, and the holder is never killed. A **reserved slot keeps short
  runs beside a long one** (issue #537). Whenever two or more runs may run
  at once (the effective concurrency, `max_concurrent` clamped by
  `worker_budget`, is at least 2), one slot is kept for short runs: a long
  run is admitted while fewer than `max_concurrent - 1` slots are in use,
  and the queue grants the first request that FITS rather than its head, so
  a queued short run is admitted past a waiting long one. The kept slot does
  not sit idle while a long run waits: with no short run queued it is lent to
  it, and a short run that arrives later waits for the next slot to free
  (#637). At an effective concurrency of 1 nothing is kept (the one slot
  cannot be withheld from a whole class without starving it), which is the
  case at the shipped `max_concurrent` default of 1. Long runs are
  deliberately deprioritized: with a persistent backlog of short runs a
  queued long one waits until that backlog drains. That is a deferral, never
  a permanent block: once no short run is queued the long one is granted, and
  its derived deadline follows the holders instead of failing it early. The
  worker-side capture-helper wrapper's own ~590 s bound lives outside this
  service. Either way the same-head dirty-at-spawn window (a run queues at a
  pinned head while the worker keeps editing) is recorded, never refused —
  only a moved head is refused.
- **A scope is long when it ran long** (#645). A scope whose recent runs
  took five minutes or more is treated as long automatically: any of the
  last three runs remembered for it in that repository lasted five minutes or
  more, or was cut by `run_timeout_ms`. A run is remembered when it
  succeeded, lasted five minutes or more, or was cut by the timeout: one that
  failed quickly says nothing about how long the scope takes, so it cannot
  push a long run out of the three. A scope with no remembered run is short,
  and `[verify] long_scopes` is for naming one in advance: a name listed
  there is long whatever its runs took (a name no repo declares simply never
  matches). The same scope name is different work
  in different repositories, so durations are remembered per repository (as
  the job names it) and scope name, in
  `<data_dir>/verify/scope-durations.json`: the 500 most recently updated,
  and a missing or unreadable file starts empty, which the log says. A
  cancelled run, a run that never started, an attached duplicate and a run
  that a service shutdown cut short are not remembered. The class is read
  each time a slot is decided, so a run that ends long changes how its
  queued siblings are treated. The `queued` and `started` frames carry it as
  `class` (`long` or `short`); `started` names the class the run was
  admitted as.
- **Identical submissions are single-flight, never duplicate producers**
  (issue #159). Same job + lane + scope + head + command shares ONE run:
  the duplicate stream gets an `attached` frame naming the run and then
  receives the same terminal outcome; a restart orphan that already
  represents the submission answers with a typed `duplicate_in_flight`
  error instead of a second producer. A completed run, a failed-run
  repair, or a changed head is never permanently suppressed — a fresh
  submission runs.
- **A submission can carry durable identity.** `POST /api/verify` accepts
  an optional client `request_id` (and `expected_head`; a lane that moved
  answers 409 `head_changed` before any producer exists). Replaying the
  same `request_id` attaches to the in-flight run or replays the recorded
  terminal outcome — a lost response is reconciled, never replayed blind.
  The run's exact head is re-read at spawn: a lane that moved while the
  request waited fails as `head_changed` instead of verifying the new
  revision. `GET /api/verify/status?request_id=…` answers
  `unknown | accepted | running | completed | admission-failed |
  interrupted`; only a task confirmed never-started (typed
  `lock_wait_timeout`, no `started` frame) may be retried under its old
  identity. Terminal identities append to `<data_dir>/verify/requests.ndjson`,
  so history eviction and crash/restart never turn a completed or
  interrupted identity into `unknown`: it reports its terminal state and
  refuses a rerun — a re-verification mints a NEW request id.
- **A stopping or binning lane ends its run on request.**
  `POST /api/verify/cancel {job_id, by, reason}` is the same per-job cancel
  the stop pass uses: a queued wait is dropped, a run still readying its lane
  never spawns, and a running one gets SIGTERM to its whole process group
  and then SIGKILL after the cancel's own short grace. The answer is
  evidence, never intent — `stopped` only when `kill(-pgid, 0)` proves the
  group gone (the run's own drain is not the proof);
  `unproven`, with the reason, for a group that survives the bound, a
  holder this process cannot signal, or nothing
  held at all. The run is recorded once as `verification.cancelled` (never
  `verification.completed`), and only a proven-gone row settles it for the
  stop and bin gates — the stop pass reads that row back, so a later pass
  credits the same proof. The route accepts a lane whose latest stop pass is
  `requested`/`unproven`, a lane with an active closeout intent, or a
  `binned` lane: 401/503 through the ops token, 400 on a missing field, 404
  `job_not_found`, 409 `not_stopping` for a working lane's own run.
- **Capture is exclusive and receipted.** The shipped capture helper
  (`dist/verify/capture-cli.js`, named in Silas's wake prompt) opens a
  unique `wx` sink BEFORE the POST, streams every NDJSON frame to EOF
  (transport `ping` frames included — the receipt records them as
  `pings`, separate from the producer-frame `frames` count), and writes
  `<sink>.receipt.json` binding run id, true head/dirty state,
  exit/outcome and output length/hash. A stream without a valid terminal
  completion, with torn/foreign records, or whose single run identity does
  not hold across the whole stream is `unknown` and is never promoted to
  success. A capture is complete only when the sink's reassembled `output`
  frames (text, in order) are exactly the run's recorded
  `output_bytes`/`output_sha256`; the receipt states both as
  `captured_output_bytes`/`captured_output_sha256`, so a gap can never be
  promoted. A completed run whose `lane_moved` is true proves no commit and is
  refused (exit 1) with that reason; an old receipt without the field reads as
  before.
  Connecting and receiving the response headers are bounded (60 s,
  #389). A headers timeout does NOT abandon an accepted request: `run`
  re-submits the same `request_id` and body, the scheduler attaches it to
  the in-flight run (handing back the output frames it missed, from byte 0)
  or replays the completed run's retained output, and the total wait is
  bounded by `--wait-budget-ms` (default 900,000 + 1,800,000 + 120,000 ms —
  the shipped `[verify]` bounds plus a margin; the helper never reads the
  service's limits). Only past that bound is the receipt an honest
  `unknown` naming the request id, `abandoned_after_ms` and the reconcile
  path (`status --request-id`, then `verification.completed` in the ledger).
  A refused connection still fails at once, and a stream severed after the
  headers keeps today's `unknown`. Retained output lives in the service's
  memory only: up to 8 MiB per run and 64 MiB across runs, kept 30 minutes
  after completion; a replay past the window or the caps says
  `replayed_output: "none"`/`"incomplete"` and stays unpromotable instead
  of becoming a silent 0-byte success. The body itself has no idle timeout,
  so a long quiet run is never cut off. Owned helpers are withdrawn only
  with identity validation (pid + start time + command/cwd); malformed pid
  records, crashes and stale owners are cleared without touching unrelated
  processes, and sinks/receipts are preserved.
- **One worker budget across runs.** Total test workers stay within
  `[verify] worker_budget` (default: CPU cores − 2), enforced by the run
  wrapper through the vitest pool knobs and `GRU_VERIFY_*` variables for
  other runners.
- **Compatible gates reuse one build.** A declared `npm run build` step
  may be satisfied by the immediately preceding successful build in the
  same lane when head, clean tree, configuration, installed dependencies
  (npm's `node_modules/.package-lock.json`), environment and the whole
  `dist/` tree are all unchanged — every other step still runs and is
  reported. Reuse is ON by default: a deliberate policy (#318; owner
  decision 2026-10-16, #360 A1), switched off only in code. The proof is
  taken when a gate's BUILD STEP comes, not when the gate was admitted: a
  build step that comes while that lane's build is in flight never inherits
  it (`build-in-flight`) and runs its own build, while a gate admitted
  during that build whose own build step comes after it finished may
  inherit it — its inputs are proven identical at that moment (#360 R5-B9).
  A dist tree holding a link or any non-regular entry is no output proof
  (`outputs-missing`). A build from a run whose lane moved while it ran — including
  a lane switched away and back during the build, read from the lane's HEAD
  history around the build — is never kept for reuse (#717).
- **Project harness budgets compose with the run budget.** A repo may
  classify process-heavy integration files with their own finite ceilings
  and a smaller worker cap (gru-command: 120s and two workers, see
  `test/helpers/test-budgets.ts`). The classified phase runs sequentially
  after the fast phase inside the declared `full` command, so the two
  phases never overlap and a smaller scheduler pin still wins.
- **Holders are durable and self-healing.** Active holders persist at
  `<data_dir>/verify/scheduler.json` with the runner pid; a persisted
  holder whose pid is dead — or was never recorded — is released
  (stale-holder detection), and each run is
  wall-clock bounded (`run_timeout_ms`) with the whole process group
  killed on expiry.
- **Outcomes are recorded evidence.** Every run lands as
  `verification.started` / `verification.completed` with ok, exit code,
  duration, sha, worker count, and bounded output hash/tail; a run the
  scheduler's shutdown ended says so (`ended_by_shutdown: true`), and
  every run says whether the lane's HEAD moved to another commit while it
  ran (`lane_moved`, read again when it ends) and whether its tracked tree
  changed (`tracked_changed`, on record only). A run with `lane_moved: true`
  proves no commit: the review ready gate, Perkins's recorded evidence, the
  capture receipt's success predicate, build reuse, Silas's follow-through,
  corrective verification debt and the job-scope block all ignore it, so the
  run before it decides; an old record without the field reads as before. Review
  consumes the RECORDED run: when a completed run binds to the exact
  frozen review target SHA (clean tracked tree), the host freezes a
  clearly-delimited evidence block into the review spec context, so the
  tests lens weighs ledger-backed evidence instead of a pasted report.
  The job's COMPLETE `verification.completed` history is read in bounded
  keyset pages with no finite lifetime window: the newest run binding the
  frozen target governs, a long history never refuses a review, and the
  explicit absence section appears only after the whole history is read.
- **Progress streams** back as NDJSON: `queued` → `started` → `output…`
  → `completed` (or `error`), with transport `ping` frames interleaved
  into any silence. A duplicate submission to an in-flight run instead
  begins with `attached` and then receives only that run's later frames
  (an already-running attach has no `queued`/`started`; a terminal
  attach gets `attached` → `completed`). While the body would otherwise
  be silent —
  a queued slot wait (up to `lock_wait_timeout_ms`, or the longer bound of
  the runs ahead of it), or a producer that
  has not written yet — the surface emits application-level `ping`
  frames (default every 15 s, worst-case gap 2 × cadence ≈ 30 s) so a
  streaming client's default 300 s HTTP body-idle timeout does not
  truncate a valid run. A `ping` is transport liveness only: no run
  identity, never producer output, never a terminal frame, and never
  written after `completed`/`error`. A `ping` may be the FIRST body
  frame when the first producer frame is delayed past one cadence, so a
  consumer must tolerate a leading `ping` (and must never count it as a
  producer frame). The protection assumes the event loop services the
  timer; a stall longer than the client's idle limit is outside it.

- **Workers cannot bypass a declared contract (issue #315).** A job lane
  whose `.gru-command/worktree.toml` declares `[verify]` scopes, or whose job
  registered its own (#665), carries a host-owned admission policy into both
  runtime adapters; the job's scopes add the producer commands they name. The
  policy is a snapshot taken at the session's spawn: a scope declared later,
  by either route, joins it at the next spawn. A normal worker
  Bash call that runs a known unscheduled producer (the raw `npm test`,
  `npx vitest run …`, declared `npm run …` scripts, or their bare/local-bin
  equivalents) is refused BEFORE any child process starts: the pi runtime
  blocks the SDK `tool_call`, and claude-code loads a private PreToolUse
  hook plus native Bash ask routing to the host policy. The refusal names the declared
  scopes (and which of them are the job's own), the authenticated capture
  helper's `run`/`status` actions, and its `register-scope` action for a
  command no scope declares, so the supported path and the timeout-reconcile
  step are always one message away. The guard never rewrites the command string, never submits a run
  itself and never infers coverage; ordinary reads, Git operations and the
  capture helper run normally, unless a declared scope names one of them as a
  producer through `npx`. A job scope that would do so for Git, the helper's
  interpreter, a shell or a short list of read tools is refused when it is
  registered (#665), best effort; a manifest's own scopes are not checked for
  it. A command nested deeper than the reader descends is refused. It is a bounded refusal for the known
  conventional producer forms, NOT a general-purpose shell sandbox — opaque
  scripts, interpreters and adversarial evasion are out of scope.

  Claude's private native `permissions.ask: ["Bash"]` routes each Bash
  permission to an original-child-bound host stdio handler, including in
  bypass mode and when the explanatory hook fails or is unavailable. The host
  applies the immutable manifest policy, returning unchanged valid input for
  source/Git/helper/diagnostic reads and denying known producers; malformed,
  foreign or failed permission transport fails closed. No MCP authority or new
  tools are granted. Private files survive disposal until every original
  policy child actually closes. Error settlement and deadlines are not close.

  Supported conventional normalization includes assignments, nested simple
  env/command/time/exec/nohup/nice wrappers, npm aliases/options/workspace
  operands, npx flags and known lane-local tool paths. Literal quoted text and
  plaintext heredoc bodies remain data; supported executable substitutions in
  expanding text are checked. Help/config inspection (including `vitest run
  --help`) remains an ordinary read; `--` ends option interpretation. This
  bounded grammar does not inspect arbitrary script/interpreter bodies.

  The independent offline CLI double proves raw corpus dispositions, settings
  and stdio wiring, not execution by a vendor CLI or paid model. The declared
  native component scope exercises the installed Claude CLI (any release — its
  exact version and sha256 are recorded with the evidence) with the configured
  `gpt-6-luna`/`max`, isolated state, fake credentials and deterministic
  loopback upstream; it verifies matching successful Bash read results and
  zero refused producer starts. That is actual vendor permission-engine
  evidence for its captured exact head, not paid-model behavior or native
  Perkins READY. Final integrated/FULL/remote CI acceptance remains separate.

- **Integration rounds retain coverage only under proof, and never stall the
  final pass (#392, #393, #397).** When the merge base moves under a
  reviewed candidate, an integration round may retain the prior coverage
  and review only the integration unit — but only after the engine itself
  re-proves the lineage (the reviewed head descends into the candidate, the
  prior base into the new one) and the unit is bounded (at most 4000
  changed paths, 8 MiB of diff, strict UTF-8 paths; every `git diff --raw`
  record parsed exactly, with rename detection disabled so a rename/copy,
  stray, duplicate, unparseable record, or any status other than `A`, `D`,
  `M` or `T` (such as `U`, `X` or `B`, named with its path), fails closed).
  Any failed proof reviews the whole change instead, with the reason
  disclosed as `deltaUnavailable`; an offending path is quoted as a JSON
  literal of at most 200 UTF-16 code units — quotes, escapes and the `…`
  marking a cut included. A partial integration READY still owes
  the final whole-change pass; if the base moves again before that pass
  runs, the next round reviews whole (whatever the candidate, policy or
  lineage), so a moving base can never defer approval forever.

- **Fail-before baselines are scheduled scopes, not hand runs (#394).** A
  repair's fail-before claim is proved by a scope the scheduler runs, which
  checks out the uncorrected base, runs only the named regressions with
  `--reporter=json`, and hands the report to a classifier. A new fail-before
  leg is a scope the job registers for itself (#665,
  [WORKTREES.md](WORKTREES.md#a-jobs-own-verify-scopes)). The classifier legs
  this repository already ships stay manifest scopes, because they are its
  standing fixtures: the `perkins-int*-baseline*` scopes in
  `.gru-command/worktree.toml` with
  `tools/assert-perkins-integration-review-baseline.mjs`, and the `gc-570-*`
  scopes with `tools/assert-for-you-plain-language-baseline.mjs` (#570).
  The classifier accepts a RED only when every named regression failed by
  its OWN assertion — the failure's first line is the matcher failure or
  rejects/resolves report, raised in a test file — and anything else
  (setup/import/collection errors, a helper-raised assertion, an unlisted
  failure, a green baseline) exits 2 as `FAILS-BEFORE CLAIM BROKEN`. A test
  pins that every shipped classifier leg is wired to such a manifest scope.

Managed repos still own their CI: this endpoint coordinates LOCAL
verification runs inside lane worktrees — the orchestrator never hosts a
tenant's CI.

## 4d. Resident worker admission

`[concurrency] max_workers` (default 4) bounds live non-core worker sessions
across every heist, including idle minions, review leads and children, on both
runtime adapters. Gru, Silas, Bob and the separate `[verify]` scheduler are not
charged to this pool. At capacity, new sessions wait FIFO; an eligible idle
minion is disposed through its normal session path before a waiting request is
admitted. A display `idle` state alone is insufficient: pending prompts,
control/tool activity, supervision's open-turn truth, and an as-yet-undelivered
first prompt prohibit eviction. A residency release never sweeps the transcript
or job worktree.

A Perkins round waits for two permits together before starting its lead,
reserving room for at least one child. Optional parallel lens children use
spare slots only when no older admission is waiting; the configured
`[review] max_concurrent_children` (default 2) is a ceiling *inside* the
shared pool, not extra capacity. A minion sending `POST /api/dispatch/review`
with `by: "minion"` while its own branch is busy receives a durable queued
handoff receipt (202) immediately. The branch-idle guard still prevents
freezing until that minion's delivery event; a queued round then appears in
the ledger as `round.residency-queued` until its lead/child pair is admitted.
Queued waits consume no reviewer turn or spawn timeout.

## 4e. Tracked child workers (sub-minions, issue #161)

A parent minion can commission one independent child worker through GC's
own authenticated control plane: `POST /api/dispatch/child`
`{parent_agent_id, job_id, purpose, authority, task, idempotency_key,
label?}`. GC — not a provider-native delegation extension — owns
admission, identity, lifecycle, cancellation and the result record.

**GC-mediated parent tools.** A dispatched top-level minion receives
three product-native tools bound to its own agent id by closure —
`request_child_worker`, `list_child_workers` and `cancel_child_worker`.
They execute INSIDE the GC service process, so no bearer secret is
written into session space and a sibling worker cannot impersonate the
parent by reading a file. The HTTP child endpoints remain the operator
surface (pairing token) and are not the minion-facing path.

Declared capability gap (review round 3): the tools are hosted only on
runtimes that execute them in the service process (**pi**). A
claude-code session's tools ride a discoverable same-uid loopback bridge,
which another worker process could call to impersonate the parent — so
the claude-code adapter REFUSES non-review product tools loudly, and a
claude-code minion receives no parent-tool surface (the board, HTTP and
ledger surfaces remain runtime-agnostic).

**Who gets them.** Every top-level minion spawn is OFFERED the tools:
dispatch, both fix re-brief doors, directive recovery, and a supervision
restart. The registry decides, once per spawn, on the runtime the spawn
actually resolved to (the role default, an explicit runtime, or a Game
Dev task profile, in either direction), in `decideSessionTools`
(`src/runtime/registry.ts`):

- a pi session gets them;
- a claude-code session spawns without them, never throws, and the
  service logs `session tools left out: claude-code cannot host
  child-worker tools` once per job;
- they are wired only into a session that holds the agent id they are
  bound to;
- a minion offered anything else is refused by name (`SessionToolError`)
  before any session starts.

The briefing names the tools only when the session got them (the
handle's wired tool list), never from what was offered. Directive
recovery re-offers exactly the tools its checkpoint binding recorded; a
binding with no recorded tool set (every session before this fix) resumes
with none. A blind reviewer and a minion with no job are offered none.
The switch is `[dispatch] child_workers` in config.toml (on by default;
it matters only on pi). Off, no session gets the tools or is told about
them, and a parent resumed after it is turned off gets none; a directive
checkpoint taken while its session had them is not continued, since its
tools changed, and ends with the usual recovery card. No role but the
minion has session tools: tools offered to another role are left out on
every runtime, logged once per role.

**Runtime of a child.** A child runs on its parent job's recorded task
profile (runtime, model, thinking) when the job has one, as its parent
does; otherwise on the minion role's config. A profile record that cannot
be read, or a profile that cannot spawn, ends the child with that named
error (`TaskProfileError`) as its result. Either runtime holds a child to
its authority: a read-only child gets only read, grep, find and ls
(claude-code: `Read`, `Grep`, `Glob`, with no MCP servers), and a writer
gets the minion set. Its final report is collected on both.

- **Parentage is a relationship, not another role.** A child is a
  minion-role session whose agent row carries `parentage = 'child'` and
  `parent_agent_id`. Only top-level minions may commission workers
  (nested delegation is refused), and one parent admits at most four
  logical children (`MAX_CHILDREN_PER_PARENT`).
- **Idempotent admission.** The child's admission row AND its agent row
  are written before any spawn (one product-owned id for the admission
  record, the agent row and the lane), so a queued child is visible on
  the board with parent navigation immediately. A duplicate or
  lost-response retry with the same `(parent_agent_id,
  idempotency_key)` returns the existing child and creates no second
  worker; the same key with a different payload is a 409 conflict.
  Refusals name the failed precondition: unknown parent, parent not
  permitted, nested delegation, job mismatch, expired/terminal job,
  disposed parent, missing parent lane, fanout cap, budget/capacity
  (the shared resident pool is full and no ELIGIBLE idle minion is
  reclaimable by the budget's own predicate — a refusal, never an
  unsatisfiable wait that would deadlock parents), a task that names
  the parent's own lane path (`task_names_parent_lane`), invalid task or
  authority (`{error, detail}`). A refusal writes no record, so it uses
  none of the parent's four creations and its key can be retried.
- **Bounded authority and isolation.** `authority: "read-only"` spawns
  the child with the read-only tool set (`read`, `grep`, `find`, `ls`) in
  a detached lane based at the parent lane's HEAD (its last commit: the
  child sees committed work only, never the parent's uncommitted
  changes, so the tool description and the briefing tell the parent to
  commit first and to give the task in words and repository-relative
  paths, never its own lane path); `authority: "writer"`
  gets the minion tool set and its own branch
  `gru/<jobId>-child-<childId>`. A child never mutates the parent's
  working tree implicitly and never inherits more than its own declared
  authority. A read-only child also loads no code its lane carries
  (`SpawnOptions.untrustedLane`, the trust switch isolated reviews use).
  On pi the lane's project is not trusted, so no `.pi/` extension,
  package, skill, prompt or setting loads. On claude-code only user
  settings load (`--setting-sources user`), so no project or local
  settings, hooks or plugins load; there are no slash commands or skills
  (`--disable-slash-commands`) and no project MCP servers. The owner's own
  global pi settings and extensions, and their Claude user settings, still
  load. A writer child, which runs the lane's code anyway, is unchanged.
- **Lifecycle and result.** The child record moves
  `queued → admitted → active → done | error | cancelled`. Child
  admission waits in the SAME FIFO resident-worker admission as any other
  worker session (an atomic budget RESERVATION is taken when the run
  starts, so a free-seat probe race cannot admit an unsatisfiable
  queue); the provider pacing pool is taken only AFTER the resident
  permit (so a capacity-blocked child never holds a turn slot), and the
  child turn consumes that shared pool. `active` means the briefing is
  about to be delivered — a pacing wait still reads queued/admitted.
  `done` is a successful terminal outcome recorded from the transport's
  own terminal evidence INCLUDING any automatic rate-limit retry
  settlement, AND requires the child's own FINAL report (the turn's last
  transcript message) in `result_summary`, with the session file as
  `result_ref`; a clean turn with no collectable final report is a named
  `error`, never a fully reported `done`. Cancellation awaits handle
  disposal and records `cancelled` only when cessation is proven; an
  unproven stop stays NON-TERMINAL with durable `child.stop-unproven`
  debt (and never releases the lane). `GET
  /api/dispatch/children/:id`, `GET /api/dispatch/jobs/:jobId/children`
  (operator) and `GET /api/dispatch/agents/:agentId/children` (the
  parent's own scope) are the discovery paths; `POST
  /api/dispatch/children/:id/cancel` stops a live child (terminal records
  are immutable).
- **Counters.** The board snapshot carries `children {queued, active,
  finished, lifetimeCreations}`; `lifetimeCreations` counts ROWS in
  `child_workers` (one per logical creation), so retries, session resumes
  and service restarts never double-count. See [LEDGER.md](./LEDGER.md)
  for the full semantics.
- **Ownership and recovery.** Child lanes are registered worktree lanes
  (kind `child`) and sweep through the same release path; read-only lanes
  are swept automatically once their run is terminal (including on boot
  reconciliation after a crash), writer lanes keep their branch for
  inspection, and a release refuses (409 `active_child_workers`)
  while a non-terminal child still owns one — whichever selector the
  caller used (job id, job lane, or the child lane itself). Parent/job
  eligibility is revalidated immediately before the lane, after the
  lane, after resident admission, after the pacing wait, and on boot;
  supervision-stopped/errored parents fence the child instead of
  starting a writer late. At boot, a child that never bound a session is
  re-run under the same identity (only when still eligible); one that
  had a live session is terminally failed with the honest reason (its
  transcript stays readable) — never a fabricated `done`. A supervision
  restart is REFUSED for a tracked child: a child is a single-run
  logical worker, and a replacement session would duplicate its result
  and put two writers in one lane; the parent requests a new child
  instead (the breaker/stop machinery still applies in full). A
  supervision restart of a top-level parent is offered its child-worker
  tools again, bound to its agent id, and pins no id: the restart keeps
  the identity it always had. A pi parent that resumes its recorded
  session holds that id and gets them; a restart that would start under
  another identity gets none.
- **When a child ends after its parent's turn** (`src/dispatch/child-wake.ts`).
  A parent that reads a child's ended result itself (`list_child_workers`,
  or `cancel_child_worker` on its own child) has it; nothing more is sent.
  A child that ends while its parent is between turns wakes the parent:
  GC sends one directive ("a child worker on your job ended after your
  last turn did": a child may come from the parent's own tool or from
  the operator route, and the record does not say which) with the
  purpose, outcome and report of every ended child the parent has not
  read (a long report is cut, and the
  directive says `list_child_workers` has the rest). The wake goes through
  the same directive machinery as a conflict resume, so it resumes the
  live session or its recorded one, on the parent's runtime. One wake
  carries a batch: GC waits while a sibling child still works, and while
  anything else holds the lane. No wake starts while the parent is in a
  turn, errored or stopped by supervision, or superseded by a newer
  minion on the job; while the job is ended, parked or held for a plan
  conflict; while a roll is under way; or while another directive,
  re-brief or producer holds the lane. The end of each of those wakes it,
  and a sweep every minute (and at boot) catches the rest.
- **While the parent waits.** A turn of the minion that ends while a
  child it commissioned is owed is a wait, not the delivery. Owed means
  the waker would carry it: queued after the job's latest delivery, and
  still working, or ended with a result the minion never read itself and
  no wake carried (the ledger's `childResultsOwed`, the one rule the
  waker and every turn end read). This holds for the briefing turn, a
  fix directive's turn, a wake's turn and a re-brief's turn (the fresh
  minion's children). GC records no delivery, so no
  report reaches Gru and no review starts (the branch-idle guard keeps
  an undelivered lane busy), and the job stays `working`. Silas's
  stalled-lane check treats a job with a running child as owned, not
  stalled. Supervision's stall and silence checks watch open turns only,
  the automatic retries re-run only a failed turn, and Gru is woken by a
  minion's error, never by an idle one, so none of them touches a
  waiting parent. The wake's turn settles the same way: it delivers, or
  waits again for the children it commissioned. A turn that opened its
  pull request (the job moved to `in-review`, or for a directive a
  `job.pr` record after its admission) is the delivery, as before; so is
  a current inspection directive (its delivery discharges a named debt).
- **A directive turn's own children.** A directive turn's checks before
  each tool call and at its end fence the lane against every other
  producer. The child workers its own minion commissioned during it
  (queued after its native admission, `directiveOwnChildren`) are not
  others: they work in lanes of their own and never write the turn's
  lane, so, like the turn's own verification runs, they do not fence its
  own calls. Without this a turn that started a child failed at its next
  check. A child that ran before the request was admitted still fences
  it.
- **A directive that waits.** A fix, wake or re-brief request whose turn
  ends as a wait passes every check its delivery would (the exact native
  completion, the producer's cessation, the authority and admission
  fences), except that the children it waits for (their sessions and
  records) do not fence it. It then settles with no delivery
  (`recordDirectiveWait`): the request is `settled` with a null
  `delivery_seq`, and its `silas.directive-settled` event names the
  children (`awaits_children`, no `candidate_delivery_proven`). No #632
  candidate decision, report or gate debt is written for it; those come
  with the delivery that follows the wake. An awaiting phase handoff
  closes as it does for a waiting briefing turn, and the request's
  recovery debt settles on the wait. A re-brief still records its
  `silas.rebrief` event, and its `silas.rebrief-settled` event (null
  `delivery_seq`, the children named) moves the watermark a review that
  started before it reads, as a delivery does. A legacy re-brief (its
  `pending_rebriefs` markers, which no current request writes) and a
  request from before request kinds were recorded never wait, so no
  marker or table changes and no migration runs; an old ledger opens and
  replays as before. The decision is read from the ledger
  alone (the minion's children and its own seen marks), and the write
  re-reads it, so a restart that reconciles a completed turn reaches the
  same answer; once settled there is nothing to reconcile, and the waker
  finds the parent at its boot sweep.
- **Waits in a row.** A minion that keeps commissioning a child and
  ending its turn cannot loop for ever. A minion commissions at most
  `MAX_CHILDREN_PER_PARENT` (four) children in its session's life, and
  each wait needs one, so a minion that keeps its session delivers by
  its fifth turn. A job whose minion is replaced would start over, so
  the job is bounded too: after `CHILD_WAITS_BEFORE_DELIVERY` (four)
  directive turns waited with no delivery between them (counted from
  their settled events), the next turn end is the delivery even if
  children are owed, and GC notes why on the job (a briefing turn logs
  it).
- **When no wake gets through.** A wait owes nothing of its own: its
  request is settled and its recovery debt with it. If every wake for
  its children fails (`CHILD_WAKE_MAX_FAILED`, logged per child) or the
  parent errors, no turn ends, so nobody delivers, and the job stays
  `working`. It is not stuck: once no child runs, Silas's stalled-lane
  check picks the quiet lane up after its usual threshold, exactly as
  after a waiting briefing turn, and Silas's continuation is an ordinary
  fix turn (with no child owed, it delivers). A stopped parent is a
  waiting lane the owner re-arms, as any stopped worker is. A wake that
  Gru retires from a recovery card leaves that retirement's hold, which
  Gru's next directive releases, as for any retired directive.
- **Which jobs a wake goes to.** A wake goes only to a `working` job, and
  carries only children queued after the job's latest delivery: a turn
  that delivered did not wait for them. A delivered or in-review job
  belongs to Gru's report or the review, and a blocked or not yet
  started one to whoever must unblock it; a child result there stays
  readable through `list_child_workers`. The minion's
  briefing and the `request_child_worker` description say a turn of
  theirs that ends while a child is owed is woken. Restart-safe:
  each wake is recorded with its directive request in one transaction
  (`child.parent-wake`), a read result with a `child.results-seen` mark,
  so a restart neither repeats a live wake nor loses an owed one. A wake
  whose request fails or is retired is sent again, never at once: by the
  next sweep, a later release (the parent's turn ending, another
  directive ending, a job status change) or a restart; after three such
  wakes for one child GC stops and logs it, and the parent can still
  list the result. The first time the waker starts it writes one durable
  mark (`child.wake-epoch`): a child that ended before it ended under a
  build with no waker, where a parent's reads left no mark, and is never
  carried. The waker keeps the parents that may be owed a wake
  in memory: one indexed query at boot (parents with an ended child on a
  job that has not ended), then each child result. Every other event is
  a lookup, so an install with nothing owed makes no ledger read for it,
  and an owed parent's reads cover only its own job and children, never
  the install's history. Wakes for different parents run side by side
  (the pacing gate bounds the turns): a parent whose wake turn is still
  open holds up no other parent, and gets one wake at a time.

## 4f. Minion-owned build cycle (owner ruling 2026-10-02)

Implementation briefings hand the worker the whole job. The minion follows the
GC-owned workflow and explicit registered job context named in its system prompt.
Private operational material stays under the configured GC data home; approved
portable knowledge stays in the assigned `gru-output/`. Project conventions remain
applicable, but ambient BMAD skills/config cannot select GC execution authority.
Historical lane bindings and output references remain unchanged. The workflow's built-in
review runs on fresh, context-free reviewer contexts the minion
commissions as separately tracked review jobs — each with its own session
and worktree, a read-only brief, and the immutable diff head; never an
untracked launcher, an extension subagent, or a model-native child
session. The worker owns the cycle end to end (implementation, finding
resolution, verification, the authorized ordinary non-draft PR); Silas
gives goal/boundaries/acceptance, coordinates capacity and expensive
verification through the existing scheduler, and arms native Perkins on
the exact final settled PR head. NEEDS CHANGES returns to the same
implementing worker; the owner performs every final PR merge (GC's
service merges a low-risk one by itself, never an agent).

**Policy vs implemented.** These obligations ship in the installed
playbook, and the deliverable kind is implemented: reviewer, artifact and
investigation dispatches carry `deliverable` (E19, `jobs.deliverable`)
and their handbacks are no longer classified as PR-overdue by the Silas
digest. Everything else here — reviewer tool confinement, automated
commission re-arm, escalation-notification repair — remains shipped
policy that the runtime does not fully enforce; do not read the playbook
as a runtime guarantee.

## 5. Release (the sweep)

**Who releases a finished job's lane.** GC's cleanup first, then the autopilot
or Silas for what cleanup could not release. With `[worktrees] reclaim_mode =
"automatic"` (the default) cleanup releases a finished job's lane itself, about
ten minutes after the job ends (merged, done or binned), whether or not the disk
is over its budget ([WORKTREES.md §8](./WORKTREES.md#8-disk-view-budget-and-floor-427)).
That release never pauses to ask and kills nothing: a lane with a process in
it, a paused release, a `sweep-ack` hold or a job a review still owns is left,
and a release that refuses is asked again only after news of the job or an
hour. The autopilot (its `sweep-ack` rule, on by default) and Silas are offered
a finished lane only when cleanup has not released it after 30 minutes: the
autopilot releases it in code, and Silas gets what the autopilot leaves
([Ops follow-through](#ops-follow-through-silas-hosted-owner-ruling-2026-09-21)).
With `[silas] sweep_interval_ms = 0`, a lane cleanup could not release reaches
them at the next wake, which may be later than 30 minutes. `"proposed"` opts
cleanup out: it releases nothing unasked, and the autopilot and Silas are
offered a finished lane at once, so the autopilot releases it unless
`sweep-ack` is `"off"` or `"dry-run"` under `[silas.autopilot.rules]` (Silas is
still offered it). The disk limits do not turn cleanup off: it runs with
`disk_budget_gb` and `min_free_disk_gb` both 0 too.

`POST /api/dispatch/release` `{job_id, confirm_kill?, base_branch?}` —
the ordered, preserve-first sweep (ruling 18c):

1. **Preserve** untracked deliverables into the instance data dir
   (before anything else; deliverables are never hostages).
2. **Reap tracked services** — processes the orchestrator itself spawned
   for the lane (verification runs, recorded in the ledger with evidence
   `registry`) are signalled on teardown: process-group SIGTERM, grace,
   then SIGKILL. Dual-keyed on the live registry row AND a current
   in-tree enumeration, so a recycled pid can never redirect the kill.
   Processes rooted in the tree that carry the lane's own token (every
   session spawned in the lane passes `GRU_LANE_TOKEN` to what it starts,
   #486) are reaped the same way, with the token read again before each
   signal; see [WORKTREES.md §3a](./WORKTREES.md#3a-lane-provenance-486).
3. **Enumerate** processes rooted in the tree: a process counts when
   the registered path appears in its ARGV as a whole path
   (path-boundary match — a sibling lane `job-a-2` is never confused
   with `job-a`) OR when the process's actual working directory is
   inside the tree (resolved via lsof on macOS / procfs on Linux; other
   platforms are argv-only, declared). Every pid a pause or confirmed
   kill is grounded on lands in the ledger's worktree-process records —
   the ask always names exactly what was live.
4. **Pause and ask** — any other live process pauses the sweep, records a
   needs-owner escalation (destructive steps require the owner's ruling),
   and touches nothing. `confirm_kill` is
   the human's answer to the RECORDED ask: it kills exactly the pids the
   pause put on the record (never a fresh enumeration — pids that
   appeared since were never acknowledged), with a SIGTERM grace before
   SIGKILL. Processes that survive both signals re-pause; processes that
   appeared after the acknowledged kill get their own ask.
   `confirm_kill` without a recorded pause is not honored — the ask
   always comes first. Silent kills do not exist for processes nothing
   ties to the lane.
5. **Remove** the worktree; **containment-verified** branch delete (a
   branch is deleted only when its commits are provably contained in an
   existing ref — otherwise it is retained and noted, never
   force-deleted).
6. **Re-resolve the fresh head** at release: follow-on work always
   starts from the current head, never a held sha.

## The worktree subsystem (ruling 18)

The dispatch flow rides a **worktree port** (`src/dispatch/worktree-port.ts`)
whose CONTRACT is documented in the interface and pinned by
`test/helpers/worktree-port-contract.ts` — lane ids ARE owner ids
(job/round), discovery is by job scope, statuses are exactly
active/paused/swept, unknown ids reject. Every implementation (the
in-memory double here, the manager on its lane) runs the contract:
the five-subsystem manager — bootstrap manifest, ledger-owned registry
(sweeps match registry paths only), the preserve-first sweep with
pause-and-ask, detached-for-reviews/branch-for-jobs, sequential
fresh-head creation — lands as its OWN review lane (`src/worktrees/`,
`docs/WORKTREES.md` on that lane). Until it merges, the core's port is
unavailable and dispatch fails loud, never silent.


## Ops follow-through (Silas, hosted; owner ruling 2026-09-21)

The Silas role is a HOSTED session: a supervised slot (`silas-ops`, the
gru-main / bob-consolidator pattern) woken by its driver
(`src/dispatch/silas-driver.ts`). The driver is the watchtower; Silas is
the judgment; the dispatch surface is the mechanical hand.

- **Wakes** fire on the events that matter (`job.delivered`,
  `job.minion-error`, `round.verdict`) plus a periodic sweep
  (`[silas] sweep_interval_ms`, default 5 min). One exception (issue
  #643): when a report-type job (`deliverable` `review`, `investigation`
  or `artifact`, review and briefing-review lenses among them) delivers,
  Silas gets no turn. The report is for whoever commissioned it. The
  delivery still records its `silas.tick` and runs the deterministic
  pass, then stops: no `silas.wake`, no prompt, nothing queued. The next
  sweep, or a wake with another cause, reads the digest as it then
  stands (with the sweep off, only another wake does). An implementation
  job's delivery wakes, as does a report job's `job.minion-error`; if
  the delivered job cannot be read, the driver wakes and logs it. Any
  other trigger arriving while a silas turn is open queues ONE latest
  trigger (the decisions runtime's one-slot replay) — never dropped,
  never stacked. A sweep wakes only
  when the digest's decision-relevant fingerprint CHANGED (issue #217):
  rows projected to identity + actionable fields (volatile timestamps,
  ages and session/lane paths excluded) so an identical operational
  state never re-wakes Silas — 88 % of sweep wakes used to carry a
  digest identical to the previous one. Rows appear when a lane crosses
  a due threshold (stall, queue timeout, recovery), so threshold
  crossings wake by construction. A recorded decision `recheck_at`
  passing since the last delivered wake also wakes (#218) — exactly
  once, and even when the digest is empty — and
  `[silas] unchanged_rewake_ms` (default 6 h; 0 = never) bounds a safety
  re-look at unchanged state. The fingerprint of the last DELIVERED wake
  persists in the `silas.wake-delivered` event (the `silas.wake`
  attempt marker still lands before the prompt, so #214's yield
  telemetry attributes Silas's in-turn actions to the wake that
  prompted them), and driver start seeds the gate from the newest
  delivered event, so a restart never re-wakes what Silas has already
  seen. A queued event trigger is never displaced by a later sweep —
  only a newer event supersedes it. An event trigger whose digest is empty
  does not wake either (issue #243): with the autopilot enforced the code
  already handled the rows the event raised, and LLM Silas wakes only when
  rows remain that need judgment.
- **The autopilot runs first, on by default** (issue #243; owner ruling
  2026-11-29). The pass at the top of every trigger runs rule families in
  code (`src/dispatch/silas-autopilot.ts`) over the same digest. Seven ship
  on: the fix directive and re-brief rungs, PR conflict integration,
  delivered-PR registration, the review trigger, the clean-abort re-arm and
  the release of finished lanes GC's cleanup left (`sweep-ack`,
  [§5](#5-release-the-sweep)). Escalation stays Silas's. The
  wake digest is computed after the pass, so a row the code handled costs no
  model turn. It ships ON and enforcing, as an opt-out: `[silas.autopilot]
  enabled = false` turns all of it off, and a family can be set to `"off"` or
  `"dry-run"` under `[silas.autopilot.rules]` (an explicit value always
  wins, and a per-family entry beats `default_mode`). The eighth family,
  `verification-repair`, **ships off**: the digest raises a row for every
  failed verification run, runs that fail on purpose included, and nothing on
  the row says which is which, so each `verificationFailures` row stays with
  Silas. Only its own entry changes that, not `default_mode`. The autopilot
  runs in Silas's pass, so `[silas] enabled = false` stops it too.
  **Existing installs:**
  generated configs of the earlier default carry `enabled = false` and
  `default_mode = "dry-run"` explicitly. The first service start with this
  default switches such a file over once, while it holds both and no rule of
  its own (the generated `verification-repair = "off"` line does not count;
  [CONFIG.md](./CONFIG.md#new-defaults-for-existing-installs)); a file whose
  owner changed any of the three is left as it is. A file with no such
  table, or without one of those keys, takes the new default for it.
  Because a pass runs on every trigger, a family does not repeat on every
  pass work that did not finish. A paused release waits for its FOR YOU card
  (it is planned again once that card is answered). A call that threw, a
  review that was deferred (a busy branch, or an unavailable gate) and a fix
  directive, verification repair or re-brief that ended `failed` wait for
  news from the job or an hour, the disk budget's rule (thrown and deferred
  calls are held in memory, so a restart tries them once more).
  `pr-conflict-rebase` keeps its own cutoff of two failed requests per head;
  for a GitLab MR the cutoff is per MR and conflict episode (a request
  failed for another MR, an earlier episode, or with no recorded GitLab
  binding does not count toward it).
  One pass makes at most three enforced releases (the disk budget's
  `MAX_RELEASES_PER_PASS`), because the pass waits for each one, and each
  asks origin (off the event loop since #707).
- **The GitHub signal poll (POLL-ONLY; owner ruling 2026-09-23)** rides
  the same driver on its own faster interval (`[silas] poll_interval_ms`,
  default 60 s; 0 disables) and needs no model turn: every tracked job
  branch is read through authenticated `gh api` (`repos/{o}/{r}/pulls`
  for merged state and `mergeable_state`;
  `repos/{o}/{r}/commits/{sha}/check-runs` for conclusions), batched one
  call per repo per tick where possible. Each observed state CHANGE
  applies exactly once: PR merged → `in-review → merged` transition plus
  a `github.pr-merged` event; PR conflicting (`mergeable_state: dirty`) →
  `github.pr-conflict` plus an fyi notification (mechanical tier — Silas
  coordinates the conflict integration within mandate; the conflict lands
  in his digest's `conflictingPrs` rows and never wakes Gru, issue #215); CI
  failed → `github.ci-failed` plus a notification carrying the run URL,
  routed by check kind (mechanical → fyi, judgment → wake-eligible
  action-required); CI green → `github.ci-green` review-gate signal.
  Dedupe is by the last recorded `github.branch-state` event — restarts
  re-read the same cursor, so nothing double-applies. The per-tick call
  budget keeps the poll under 40 % of the authenticated GitHub rate
  limit; a rate-limit response aborts the tick instead of hammering.
  Webhooks are not built (no inbound tunnel). The tier ladder is
  unchanged: no new autonomy. On the wake side (issue #219) a
  re-detected failing head under a fresh notification id is ONE incident
  (`github.ci-failed:<job>:<sha>` is the incident key) — the wake policy
  opens no second turn for it; a hold recorded through
  `POST /api/decisions` (issue #218) with a matching basis defers the
  wake to the hold's recheck instead.
  **No checks at the head.** `ci: null` in `github.branch-state` means
  only that no check run was read (none, or not read that tick); the poll
  never reads commit statuses. So for a lane in review whose newest round
  approved the PR's head and whose head shows no check run, the pass also
  reads the head's check runs and combined commit status with GitHub's
  totals and records a `github.head-checks` event (`none`, `some` or
  `unreadable`, bound to the head and the round) — after the approval,
  whatever holds stand on the job, at most 4 reads a tick, again while the
  head waits at 5, 10, 20, 40 and then every 60 minutes as the answer stays
  `none` (each record carries its period in `reread_ms`); a failed read
  records nothing and is retried next tick, and a manifest that cannot be
  read is asked again on the same schedule, warned about once per head.
  FOR YOU's
  ready row reads it ([BOARD.md](./BOARD.md)); automatic merging keeps its
  own rule and never merges a head with no passed check.
  **Automatic merging (#702, wording #711).** After a lane's signals, the same pass
  considers its open pull request once Perkins is READY on the exact head:
  a pull request that only changes documentation, tests or wording (text
  people read, confirmed by Perkins in its verdict), on every condition
  [CONFIG.md](./CONFIG.md) ("Automatic merging") names, is
  merged by the service with a merge commit naming that head
  (`PUT …/pulls/{n}/merge`, `sha` = the head), at most one per repository
  per pass, inside the same call budget. Each head is decided once and
  recorded: `merge.auto-requested` before the call, then
  `merge.auto-merged` or `merge.auto-left` (with its reason). In a game
  repository a required owner check of the frozen test checklist that the
  owner has neither ticked nor waived holds the head (`merge.auto-held` with
  `owner_check`): a wait that never becomes a leave, released by the tick or
  waiver (#749 review). A request
  without an outcome (a timeout, or a restart in between) is never asked
  again: the next observation of the pull request settles it — merged at
  that head is GC's merge, anything else is the owner's. The merge itself
  then reaches the ledger through the ordinary `PR merged` mapping.
- **The GitLab signal poll (#568)** rides that same timer and needs no
  model turn: every tracked lane whose recorded link is a supported
  GitLab merge request is read once per tick
  (`GET /api/v4/projects/<path>/merge_requests/<iid>`, the request the
  round's own freeze read makes), and only what CHANGED is recorded.
  The newest observation is the cursor: an unchanged one is not
  re-recorded (so a restart double-applies nothing) until it is 24 hours
  old, when the next tick re-records it so an idle lane does not stay out
  of the board's FOR YOU band (the row can be withheld for up to one poll
  interval past the bound); a run of the same failed read records one
  `gitlab.mr-read-failed`, and a later successful read supersedes it.
  A merged MR walks the SAME merge map as the GitHub arm — `in-review`
  (when the hop is legal) → `merged` plus one `gitlab.mr-merged` event,
  a binned lane gets only its one no-effect receipt, an illegal hop is
  recorded as a loud refusal and never coerced — and posts no
  notification. Nothing else is mapped onto the lane: a red pipeline
  changes no lane and wakes nobody, and a conflicted merge request changes
  no lane and wakes nobody either, but it can give Silas a
  `conflictingPrs` row. That row needs the newest read of the lane's
  registered MR to be a fresh proved conflict (`detailed_merge_status:
  conflict` with `has_conflicts: true`). A clean merge is git mergeability
  only: `has_conflicts: false` with `detailed_merge_status: mergeable`, or
  with `merge_status: can_be_merged` while GitLab reports neither a conflict
  nor an unfinished check, so approval, CI and discussion rules
  (`not_approved`, `ci_must_pass`, ...) do not hide it; anything else
  proves nothing. The MR must be open and same-project, with a source
  branch that is the lane's checked-out branch and an origin that matches.
  The row is anchored to the first proved conflict of that MR/head episode
  (a clean read of the head, or any matched read of another head, ends
  the episode) and is retired by a directive sent for that MR and episode.
  The `pr-conflict-rebase` rule can then arm an autopilot directive, and
  `POST /api/silas/directive` takes the same ask with `conflict_pr_url`;
  both re-prove the MR, episode and head before the intent. Before the
  prompt only contrary proof refuses (a clean read, another head, a closed
  MR, another MR): GitLab rechecks an open MR after every push to its base,
  so a failed newest read, or one that proves neither a conflict nor a
  clean merge, neither refuses the request nor spends an attempt. Only a lane registered to a GitLab MR link takes this
  path; every other link keeps the GitHub cursor. The token never leaves
  the lane's own origin host: only a link that `isGitLabMrHost` accepts
  AND names the lane's origin remote is read (a lane with no resolvable
  origin, a link naming another project or host, and a link on an
  unsupported host make no request and record nothing; each skip logs one
  line per lane per process), and an answer whose host/project/iid does
  not match the link never merges the lane. Cost is one request per
  tracked lane per tick, bounded by a per-tick wall-clock deadline
  (`30 s`: no read starts past it, so a slow host cannot stretch one tick
  across several intervals) and cut short by a `429`; a closed or merged
  merge request is re-read every tick (named, accepted: there is no list
  endpoint to cursor on). `[silas] poll_interval_ms` 0 disables both
  polls, and each poll fails and logs on its own — one provider's throw
  never suppresses the other's tick.
- **The default-branch CI alert (#446)** rides the managed repository
  overview pass, not the lane poll: each committed GitHub observation hands
  its default-branch run page (20 runs, the same single call) to a watch.
  GitLab rows (#480) are overview-only: their pipelines never reach the
  watch, so a red GitLab pipeline shows on its row without waking Gru. Per
  `workflow_id`, the newest decisive run (passed, failed, timed-out,
  startup-failure) is the verdict; queued (incl. waiting/pending/
  requested), running, cancelled, skipped, neutral, action-required,
  stale-run and unknown runs never count, nor do `pull_request*` or fork
  runs (fork read from the run's own head/base repository) that merely
  share the branch name; an unknown fork state (a deleted fork) counts, as
  does a `workflow_run` started by a same-repo PR run, which the payload
  cannot tell apart. Each observed change is
  recorded once as a `repo.default-branch-ci` event (payload `scope` =
  `<owner>/<repo>:<workflow id>`) and deduped against the latest one, so a
  restart re-reads the cursor and a verdict never steps back to an older
  run. Turning red posts
  `github.default-branch-ci-failed:<owner>/<repo>:<workflow id>:<sha>` as
  `action-required` (severity error) — it wakes Gru for any check name;
  there is no mechanical tier and no Silas digest row — then resolves the
  workflow's row for the previous red head. A newer passing run of the
  workflow, or the failing run re-run green, resolves that workflow's open
  incidents; without a red cursor a pass still resolves them, once per
  process per workflow until the next raise (past a passed cursor only a
  newer pass), and writes nothing. No lane
  owns a default branch, so the subject is
  `incident:github.default-branch-ci-failed:<owner>/<repo>` (signal
  `ci-failed`): Gru diagnoses the run, opens a fix heist from the current
  head, holds that subject (covers `ci-failed`) with no
  `basis_fingerprint` so it reaches every later head and later red heads
  of the repository carry the in-flight fix as a mailbox restriction, and
  dispositions each item as waiting on the fix job; a later red head is a
  new item that resolves the earlier head's item and wakes once. Always on
  for every `managed_repos` entry; no config key.
- **The digest** handed to every wake carries the actionable states,
  computed from the ledger: delivered jobs with no PR registered (again
  once every round armed before the link aborted, since the clean-abort
  re-arm needs the link); PRs
  whose follow-up delivery proves the lane head moved past the newest
  round's reviewed target (first review AND re-review after a fix round);
  or a proven `service_restart` abort on the unchanged delivered head (a
  round cut by a graceful shutdown, or found interrupted at startup),
  once per source round under `clean-abort-service-restart`. Other aborts
  and unchanged heads warrant no round. The re-arm is bound to the proved
  delivered head: an explicit `target_ref` must name that sha and an
  omitted one freezes it — a moved live PR head is never substituted — and
  the freeze boundary re-proves the delivered head is still the recorded
  one: a newer delivery during the awaited pre-flight refuses the stale
  re-arm (the next sweep offers the changed-head re-review instead). A
  review already REQUESTED for the current state retires the row —
  including the bmad-review fallback route, which creates no round and
  owns its own fix loop; a fallback that never engaged (`unavailable`)
  retires nothing, so a missing/again-repaired gate leaves the row due. A
  queued handoff that ends `failed`/`held`/`skipped` without arming a
  round answers nothing either. The clean-abort row retires only on a
  state that answered it: an armed Perkins round records the consuming
  `silas.review-triggered` rule/round receipt (a fallback, queued or
  unavailable route does not), while any other ACCEPTED review request
  still withdraws the offer. Failed attempts stay eligible: a 409
  deferral and a fallback that never engaged (`unavailable`) or ended
  `blocked`/`aborted` answer nothing, so the same abort reappears for the
  next sweep. Conflicting PR heads (issue #215) are digest rows too: a
  live PR-owing lane whose open head is dirty against its base is Silas's
  mechanical conflict-integration work — suppressed while a directive, re-brief or
  verification owns the lane, and never a Gru wake. NEEDS CHANGES
  verdicts awaiting follow-through, with per-blocker recurrence analysis;
  working lanes whose minion has been silent past `stall_threshold_ms`;
  finished jobs still holding their lane (`releaseEligible`, the
  `sweep-ack` rule), but where GC's cleanup releases such lanes itself
  ([§5](#5-release-the-sweep)) only once the job has been finished 30
  minutes, so the autopilot and Silas are offered what cleanup left (a job
  whose end time cannot be read is offered at once); plus recent minion errors for context. Since issue #217 a wake prompt
  carries the digest DELTA — added, changed and resolved rows keyed by
  category + identity since the last delivered wake — plus the
  authenticated pointer `GET /api/silas/digest` (read-only, computes the
  current digest with the same seams the driver uses) and a
  `Digest fingerprint:` line so yield telemetry can attribute every
  wake to a stable digest identity. The first wake after a restart
  sends the full digest once; a failed wake never advances the delta
  baseline. The static operating brief — authority orders, ops surface,
  capture helper, recurrence policy, provider recovery and the skills
  pack — is injected ONCE per session (re-injected only when the brief
  hash changes, the session handle changes, or a compaction may have
  dropped it, including one that fired mid-turn); later wakes carry
  only the marker line `Operating brief unchanged (hash …)`.
- **The loop closes without a human ping**: on a delivered job, Silas
  finds the PR (transcript/`gh`), registers it
  (`POST /api/dispatch/pr … by=silas`), and triggers the wave
  (`POST /api/dispatch/review … by=silas`). Attribution lands as
  `silas.pr-registered` / `silas.review-triggered` ledger events.
- **The recurrence ladder (no hard round cap).** While blockers evolve,
  fix rounds re-enter review without limit. A changes-requested verdict
  awaiting follow-through always gets at least the first fix directive per
  blocker (a new blocker included — otherwise the lane could never
  re-open). A settled directive/re-brief turn lands as a `job.delivered`
  event carrying the lane head it produced; the digest only fires the
  re-review when that head moved past the round's reviewed target. When
  the SAME canonical blocker (fingerprint of normalized category, file
  path without line numbers, and normalized title — a line-number suffix
  never participates, so an edit that shifts the defect's lines keeps its
  streak; issue #216) recurs across consecutive verdict rounds, the digest names
  the rung and Silas executes it through `/api/silas/*`: `directive_at`
  (default 2) → fix directive to the implementing minion; `rebrief_at`
  (default 3) → re-brief a FRESH minion on the same lane; `escalate_at`
  (default 4) → action-required notification that wakes Gru to rule.
  Distinct defects sharing one file, category and title tie-break on a
  normalized hash of the finding's evidence — only inside that colliding
  group, so evidence churn never resets anyone else's streak. A rung marker
  is read kinds-scoped, so unrelated job traffic cannot age an
  already-handled verdict back into the digest.
  Escalation always beats an endless loop. Every rung lands as
  `silas.directive-sent`, `silas.rebrief`, or `silas.escalated`.
- **Restart safety.** A re-brief REQUEST is durable BEFORE any worker
  spawns (`pending_rebriefs`): a marker pair (`silas.rebrief` +
  `job.delivered`) that clears only when its guarded events land. A
  service restart mid-turn loses the worker but never the request — at
  boot the reconciler resumes the interrupted worker's session (or
  re-dispatches a fresh worker on the same lane) and records the missing
  events when that turn settles; a failed recovery escalates
  action-required and keeps the markers for the next boot, so the lane
  can never stall silently on a lost turn. A leftover marker whose job
  has since reached terminal (`merged`/`done`/`binned`) before the request
  was honored cannot be served: the boot scan — or a settling turn or
  re-dispatch boundary that meets the terminal job — retires it
  administratively (the identity-checked deletion and one
  `silas.rebrief-retired` audit commit together, with no spawn and no
  escalation); spent markers (both guarded events already landed) still
  clear as a completion, with no retirement audit. A malformed pair
  (missing kind or mismatched phase id, payload hash, or watermark) is
  instead retained and escalated for repair, even on a terminal job; it
  cannot be treated as one request or retired. The boot summary
  counts `examined` in markers but `completed`/`redispatched`/`retired`
  in jobs, so one retired pair reads `examined: 2 … retired: 1` by design.
- **Authority boundaries are unchanged** (`roles/silas.md`): dispatch,
  track, close; never product code; never merge a PR (the owner performs
  every final PR merge; GC's service, never an agent, merges a low-risk
  one by itself); preserve before remove; escalate with pointers. Silas acts only through the authenticated ops
  surface — the pairing token is read from the instance config at call
  time, never echoed.
- **Skills** — `ops-dispatch` and `ledger-closeout` ship in-repo under
  `resources/silas-skills/` and are injected into the wake prompt (the
  delivery mechanism: Silas hosts at the workspace root, so plain project
  skill discovery does not apply; a clean install needs nothing else on
  disk). The files are the source of truth. Since issue #217 the whole
  static operating brief (orders, ops surface, capture helper, policies
  and the skills pack) is injected ONCE per session — a wake whose brief
  hash, session handle and compaction boundary are unchanged carries
  only the marker line `Operating brief unchanged (hash …)`; a brief
  change, a new session handle, or a `compaction_end` that may have
  dropped it re-injects exactly once.
- **Off switch** — `[silas] enabled = false` hosts no slot and fires no
  wakes; the `/api/silas/*` surface answers 503. Model and thinking come
  from config (`[models.roles] silas` / `[thinking.roles] silas`), never
  hardcoded.

## Wake-on-alert (owner ruling 2026-09-23)

Before this ruling the awareness pipe delivered service context into Gru
TURNS but never opened one. With `notify_wake = "never"` and nothing of
Gru running between user messages, an action-required alert sat unacked
until the owner pinged — proven by the 2026-09-23 morning observation.
Wake-on-alert closes that hole: a critical notification OPENS a Gru turn
by itself, and the turn is expected to ACT.

**Wake policy** (`[chat]`, see CONFIG.md). `wake-policy.ts` decides; the
awareness layer batches, persists, and calls the chat wake sink.

- **Routing gate** — `notify_wake = "action-required"` (default) wakes for
  machine-attention rows and for a RECORDED owner decision (#506) whose
  follow-through is owed; `"all"` also wakes for FYI/needs-owner; `"never"`
  stays passive-only (context rides the next human turn).
- **Owner decisions wake (issue #506)** — recording a choice on a
  Gru-owned typed `needs-owner` card opens a Gru turn even in the default
  mode: the card stays in FOR YOU, but Gru owes the chosen option's
  follow-through and the card's resolution. The turn names the card, the
  recorded option and the owed follow-through. Proposal cards whose
  producer service executes the choice itself (Vector raids/fixes,
  onboarding, GC reclaim/preserve/lane discard/sweep-pause) stay passive —
  waking Gru would duplicate the operation or let a premature resolution
  hide it from its producer. The wake claim is per `(notification id,
  decided_at)`, so a replay or restart cannot wake twice, a decision never
  spends the card's incident key, and a decision recorded while the service
  was down is seeded on boot. `notify_wake = "never"`, the severity floor,
  the rate limit and quiet hours still apply.
- **Severity gate** — `wake_min_severity = "info" | "error"` floors a wake
  without changing routing.
- **Rate limit + coalescing** — `wake_min_interval_ms` (default 5 min)
  bounds autonomous turns; candidates inside the window coalesce into ONE
  trailing wake carrying the whole batch.
- **Quiet hours** — `wake_quiet_hours = "HH:MM-HH:MM"` (local time, may wrap
  midnight; default off) defers wakes to the next real local window end,
  including DST transitions. Admission is checked again after a queued
  user turn and immediately before a wake starts; no turn opens in-window.
- **Dedupe** — one wake per open notification id, persisted (`awareness.json`);
  open receipts are never evicted after an arbitrary number of other wakes.
  Closed IDs are pruned. A failed attempt consumes the configured interval
  (including across restarts) but never claims the notification ID.
- **Backlog migration** — existing routing is immutable: even legacy rows
  with owner-like kinds remain machine attention if recorded as
  `action-required`. Open machine rows seed bounded wake turns; an owner
  decision is a new explicit `needs-owner` post, never an automatic rewrite.
  All mode includes FYI/owner context too.
- **Owner-attention registry (owner release 2026-10-11)** — the
  notification center enforces who an incident may reach: only registered
  owner-reserved kinds (typed `gru.owner-escalation` decisions, lessons
  proposals, port squats, sweep confirmations, degraded decision
  providers, blocked wakes) may occupy FOR YOU; a `needs-owner` request
  from a machine or unregistered kind routes to Gru (`action-required`)
  and is logged. Crash-loop breakers and provider-wall stops are machine
  attention. At boot a bounded, note-preserving pass re-triages unacked
  legacy owner rows that predate the registry (including
  `gru.owner-escalation` rows without typed decision metadata) to Gru —
  never dropped, never acked, never executed.

**Mechanics.** A wake calls the chat server's `wakeAwareness()`: when the
lane is idle it opens one ordinary turn whose prompt is the awareness
block plus the wake instruction, clearly marked `[gru awareness · service
context — not a user message]`. The single stream and single pen are
unchanged — the wake rides the same session and the same frame log as any
other turn (chat renders its machinery as a collapsed service band). A
wake requested mid-turn becomes one trailing turn; a wake with nothing to
inject neither spawns a session nor burns a model turn; a failed wake is a
durable notice, never a message-delivery error. Notification IDs stay
pending independently of the event cursor until a durable turn-start frame
confirms the prompt accepted a block containing those IDs. This receipt
survives sidecar-write failure because boot reconciles delivered IDs from
ledger `gru.wake` events. A later turn failure is logged separately without
re-waking an already delivered ID; pre-acceptance spawn/prompt failures
retry after at least five
seconds AND the configured wake interval. Long intervals use safe timer
slices rather than Node's overflowing timeout. Only the IDs actually present in the bounded block count as woken; overflow
travels in later, rate-limited turns. The backlog sink binds only after
listen, chat and board route attachment, and the foreign-listener check:
Gru's in-turn disposition API is available before any boot wake opens.
If unsafe chat recovery prevents delivery, a `gru.wake-failed` receipt and
an idempotent `needs-owner` stop ask for manual service recovery; the machine
IDs remain pending for rate-limited retry.

**Mandate — act (tier-2).** A wake is machine attention meant to be acted
on in-turn: Gru diagnoses the incident and takes one substantive step per
incident (a fix lane, a re-arm, a disposition) within budget, staging the
rest; novel failures and judgment calls stay with Gru. Every final PR merge is
the owner's, in this repository and everywhere else, except a low-risk
pull request GC's service merges by itself; no agent merges a PR. The owner
is reached only through `needs-owner` — and sparingly; an empty FOR YOU
band is the healthy state.

**Routing split** (same ruling). Routing is the attention channel; `never`
disables autonomous wakes but still carries pending owner stops in Gru's
next user-directed context block:

| routing | meaning | surface |
|---|---|---|
| `action-required` | machine attention: Gru resolves/acts in-turn | NEEDS GRU queue (live rows only; terminal-job rows are closed receipts under FEED); wakes Gru; never rings the owner bell |
| `needs-owner` | reserved owner decisions (scope/design or risk tradeoffs, authority/cost beyond delegation, destructive or irreversible choices, lesson proposals, merges) with typed decision metadata, plus owner-only notices whose action is outside the app | FOR YOU band + owner bell + morning digest |
| `fyi` | standing feed | board feed only |

**Unresolved follow-up.** A successful prompt is delivery, not resolution.
Open machine and owner stops remain eligible for bounded context in later
user turns even after the ledger event cursor advances; both routing classes
receive space when each has pending rows. No age-based owner escalation is
made: only Gru's explicit, justified `POST /api/notifications/needs-owner`
creates an owner stop. A machine disposition closes the original incident.

**Machine disposition.** A successful prompt is delivery, not resolution.
After acting on an `action-required` row Gru calls the authenticated
`POST /api/notifications/{id}/disposition` with a nonempty JSON `detail`
(the action taken or why no safe action was possible). The ledger records
`notification.resolved` by `gru` with the action detail; the endpoint refuses FYI
and UNDECIDED `needs-owner` rows (a decided owner row resolves its
follow-through through the same route, below). Disposing an open `supervision.breaker` alert is also the
supported re-arm control for the stopped lane (same guarded
recovery-authority fence as the historical ack). A jobless stop can instead
be closed with `action: "close-stop"`, which records the closure without a
restart (no completion, no cessation) and keeps the alert open when the stop
is live or job-bound. The authenticated `/ack`
API itself refuses machine rows, not just the web UI. Both open machine
alerts and owner stops remain in their
board bands regardless of newer feed traffic.

**Owner decisions, not acknowledgements.** A FOR YOU decision carries
typed metadata validated server-side (question, context, Gru's
recommendation, reserved class, why it cannot be delegated, options with
consequences). `POST /api/notifications/{id}/decision` records the
owner's choice durably and idempotently — it never acks or resolves the
row, and a decision receipt is not proof its follow-on operation ran; the
row stays visible as "decision recorded — awaiting follow-through" until
its owner records the follow-through (`POST /api/notifications/{id}/disposition`
with the action detail; an undecided row is refused). Recording the
choice on a Gru-owned card opens a follow-through wake unless
`notify_wake = "never"` (and subject to the severity floor, rate limit and
quiet hours) (#506), so the operation does not wait for an unrelated turn;
producer-owned proposal cards keep their producer's own follow-through.
A discussion-only
decision (no options yet) is settled through the supported bridge: Gru
attaches the agreed options with
`POST /api/notifications/{id}/decision-options` after the chat discussion —
audited, records no choice, and refused once the owner has decided — then
the owner's recorded choice and the follow-through proceed normally. Owner-only notices
carry no in-app control that acts on them (BUILD's "Ask Gru about this"
box only asks Gru in chat); they clear when their producer sees the
condition end: a successful bind for port squats, decision-service
recovery for degraded providers, a passing gated call for enforce-gate
incidents, a delivered wake for blocked/failed wake stops, and a completed
sweep for a paused worktree. An ack cannot erase a typed decision (409).
A `gru.owner-escalation` that no longer needs an owner answer is withdrawn
with `POST /api/notifications/{id}/withdraw` `{by: "gru", reason}`; the existing
producer proposals keep their in-process path. A card the owner already
acknowledged is not withdrawn. The card leaves FOR YOU with
its question and history intact and records exactly one
`notification.resolved` event (`by: "producer-withdrawn"`, `withdrawn:
true`) with the reason the owner reads on the card; the declared `by` goes on
the route's log line and is not stored as the withdrawal's author.

**Morning digest.** The first delivered block after `morning_digest_gap_ms`
(default 8 h; 0 disables) carries a ledger-derived "while you were away"
digest — fires (wake turns delivered), actions, merges, staged PRs — so the
chief catches up without the owner relaying anything. The persisted owner
watermark is independent of the wake/event cursor: overnight wake turns
never consume actions or fires from the next owner-directed digest.

**Observability.** Every delivered wake is logged, appended to the ledger as a
`gru.wake` event (a failed attempt or later failed turn adds `gru.wake-failed`),
and counted by the board's wake tracker. Delivery is not an action taken;
actual resolutions and job events must be counted separately.

**Silas mandate split** (same lane). Mechanical reactions move to Silas's
ops driver — re-arm review rounds after clean aborts, pattern respins for
known failure classes, sweep acks under recorded rules. Gru keeps the
judgments: rulings, merge presentations, and novel failures. One standing
rule from the
2026-09-23 freeze: never auto-arm a review round on a branch while any
lane is actively moving/pushing the target (rebase/force-push or an
ordinary integration push; the round races the push and dies obsolete);
arm only after the lane genuinely settles — the
attempt delivered AND no unresolved re-brief request standing (marker/
control settlement, not delivery alone; see the branch-idle guard
section). Service restarts remain manual until self-roll-34 lands.

## Bob (periodic memory)

Bob's consolidation trigger is **live and weekly by default** (`[dispatch]
bob_interval_ms = 604800000`, issue #451; the weekly cadence answers the
"hourly knock found nothing" evidence of #221). The knock is
**due-based**, like the dream: the next consolidation is due
`lastBobAt + bob_interval_ms`, with `lastBobAt` persisted under the data
home (`<data_dir>/bob-state.json`), so a restart inherits the week
instead of resetting it. The boot beat fires only when already due; a
restart mid-week waits out the remainder as the first beat. `0` stays
the hard off switch and any positive value is honored verbatim. It knocks
on the bob role's supervised slot with consolidation instructions; the
role's persona (`roles/bob.md`) governs the craft. Never overlapping (a
slow consolidation skips its beat and says so), never blocking a live
operation; a failed knock does not advance the schedule and retries at
the next cadence.

## Self-roll (the service deploys itself)

The service rolls ITSELF — there is no shelf-stable restart path that a
non-interactive shell can drive safely by hand. Two triggers, one state
machine:

- `gru roll` (CLI; `dist/cli/service.js`, also the `gru` / `gru-service`
  bin) — wait mode follows the roll to verified completion; `--detach`
  follows it through preflight only, for a caller inside the service.
- `POST /api/roll` (operator-guarded, pairing token). The board's
  **Update Now** button posts `{"mode":"update","now":true}`: `now` skips the
  drain (see below), as a terminal `gru update` does, and the page follows
  `GET /api/roll` until the relaunched service marks the record `done`.

A roll has a mode. `update` (the default) is the path below. `restart`
(`gru restart`, `{"mode":"restart"}`, #463) relaunches the build already on
disk: preflight keeps the foreign-listener refusal, skips the dirty-tree
check, the pull and the build, and targets the on-disk build stamp
(`dist/build-rev.json`; no stamp or a missing artifact fails loud). Swap
re-checks that stamp instead of `HEAD`. Drain, swap and verify are
unchanged, and the record carries `mode`. `force_build` with a restart is
refused.

Both write a disk record at `<data_dir>/roll-state.json` and drive four
idempotent phases:

1. **preflight** — in the deploy clone (the checkout containing this
   `dist`): refuse a dirty tree; **refuse a foreign listener on the
   instance port** (owner incident 2026-09-23: a loopback squatter would
   make the post-swap `/health` verification read the wrong process —
   the roll fails loud + action-required before any pull/build);
   `git fetch`, then **refuse an update whose incoming commits change the
   service unit** (`install/launchd`, `install/systemd`): a roll relaunches
   the unit already installed, and only `gru update` from a terminal can
   rewrite it, so the refusal names that command and nothing is pulled;
   `git pull --ff-only` (divergence refuses,
   never resets); `npm ci` + `npm run build` + `npm run build:web` while
   the OLD process keeps serving (the build replaces files under `dist/`;
   the old binary holds its own inodes). The build stamps
   `dist/build-rev.json` (via `tools/write-build-rev.mjs`) with the
   checkout SHA; when the clone is already stamped at the target SHA the
   rebuild is skipped.
2. **drain** — bounded wait (`[roll] drain_timeout_ms`, default 15 min)
   for non-terminal review rounds (`pending`/`live`) and mid-turn agent
   sessions (`spawning`/`streaming`) to settle. Early settle → immediate
   swap. Deadline reached → the in-flight work is logged, recorded as
   `abandoned` in the roll record, and the swap proceeds; startup recovery
   terminalizes interrupted rounds INCOMPLETE and resumes interrupted
   turns (#42). A `now` roll (the board's Update Now button) has a bound of
   zero: one probe records what is in flight as `abandoned`, the swap
   follows at once, and the record carries `now: true`.
3. **swap** — re-check the target SHA, write `<data_dir>/roll-marker.json`
   (the built SHA), then exit with code **75**. The marker is the only
   handoff state — no launchctl/systemctl juggling, no TTY.
4. **verify** — the relaunched binary consumes the marker at boot: logs
   `rolled to <sha>`, flips the record to `done` with the boot pid + build
   sha, clears the marker, and logs a post-listen self-check
   (uptime + sha). `/health` reports the running build identity in the
   token-gated payload (`build: { rev, committed_at, built_at }`); the CLI exits 0 only
   once `/health` reports the target SHA **and the port's listener pid is
   the process that adopted the roll** (a squatter answering a matching
   `/health` is caught by pid, not trusted).

**Why exit 75 and not exit(0).** The shipped units are
`launchd KeepAlive {SuccessfulExit=false}` and `systemd Restart=on-failure`:
a clean exit is a stop and stays down, so a roll that exited 0 would leave
the service dead until a manual bounce. A non-zero maintenance exit is
restart-worthy for both managers while `launchctl unload` /
`systemctl stop` still stop the unit for real. Verified against launchd
with a scratch job (exit 0 stayed down; exit 75 relaunched).

**The bug this lane removes (diagnosed 2026-09-23).** `install.sh --update`
from an agent-owned shell used `launchctl unload`/`load` to restart the
unit. The service spawns agent sessions as ordinary children — same
process group as the launchd job / systemd cgroup. launchd teardown of a
job SIGTERMs every remaining process in that group (default
`AbandonProcessGroup=false`), so the updater was killed *during* `unload`:
the unit was left unloaded and the `load` that would re-register it never
ran. Reproduced with a scratch job: the in-group child trapped SIGTERM
during unload and never reached load; an out-of-group process (the human
terminal case) completed both calls and the service came back. The same
shape leaves a `/dev/tty` register prompt blocking forever on an
agent-owned pty.

**install.sh --update is now a client of this path.** When the updater
detects it is running inside the managed service's process group (the
service main pid IS the group leader), it delegates the restart to
`gru roll --detach` and never calls `unload`/`load`. `--detach` follows the
roll through preflight, so a refused roll fails the update, then returns:
the relaunch ends that shell with the service, so it could never wait for
verification. The register prompt is skipped with an announced default
instead of reading `/dev/tty`. Run from a human terminal, the update path
is unchanged.

**Rollback safety (no auto-rollback v1).** If the new build fails to boot,
launchd throttles (5 s `ThrottleInterval`) and systemd backs off
(`RestartSec`) while the existing alerts fire; the operator bails
manually — the old dist is git, so re-pulling/rebuilding and restarting
the unit restores service. The bail command is printed by the CLI on
failure. A new build that migrated the ledger before failing leaves a ledger
the old build refuses: put back the copy it took before migrating
([LEDGER.md](./LEDGER.md#going-back-to-the-previous-build)), which the bail
names. An in-service trigger (an agent running the roll as a tool call)
counts its own open turn as in-flight work; run the CLI from a terminal
or an outside shell to avoid waiting out the drain bound.

## Configuration

```toml
[worktrees]
# root = "/absolute/path"          # default: <data_dir>/worktrees
# preserve_root = "/absolute/path" # default: <data_dir>/worktree-preserves
# setup_timeout_ms = 120000

[dispatch]
# bob_interval_ms = 604800000      # weekly; due lastBobAt + interval (restarts inherit it)

[silas]
# hosted ops session (see "Ops follow-through" above); live by default
# enabled = true
# sweep_interval_ms = 300000
# stall_threshold_ms = 1800000
# directive_at = 2
# rebrief_at = 3
# escalate_at = 4

[roll]
# bounded drain wait before a self-roll swaps the build (0 = swap now)
# drain_timeout_ms = 900000
# restart by itself when background file and network work stops answering
# restart_on_freeze = true

[verify]
# Verification scheduler (see §4c); lanes request runs, the service owns
# the machine's one global test budget.
# max_concurrent = 1               # concurrent runs; further requests queue FIFO (except a long scope whose own cap is full)
# long_scopes = []                 # scopes to treat as long in advance; a scope that ran long is found automatically (§4c)
# worker_budget = 0                # total test workers across runs; 0 = auto (cores - 2)
# lock_wait_timeout_ms = 900000    # queued request: FLOOR of its wait (a longer run ahead waits longer)
# run_timeout_ms = 1800000         # per-run wall clock; expiry kills the process group
```

# GC-owned delivery resources

GC ships directly editable delivery resources in `resources/gc-workflows/`.
They adapt selected useful BMAD templates, with license/attribution retained,
not an upstream fork, synchronization service or compatibility promise.
Project BMAD is optional and independent: this package never reads its config,
renderer, skills or output and never modifies its installation.

**Production new-job execution uses these resources (#294), with #293 storage.**
Both Pi and Claude receive the owned skill, verified rendered instructions and
explicit registered assignment through the existing managed-skill mechanism.
Resume resolves the same worktree and logical minion identity from recorded
agent/session ownership when cwd or agentId is absent; repeated supervised
restarts do not invent duplicate owners for the same transcript. Unknown/conflicting/swept assignments fail loudly, never at a guessed
workspace. Once a job has an implementer record, it requires that logical minion,
not an unknown identity attached by cwd. Authorized sessionless fix/re-brief
recovery keeps its recorded identity and parentage as well as the retained lane.
A job with no implementer record can still admit its first minion by registered
assignment; merely retaining helper bytes is not worker execution. Child assignments
never fall back into their parent's lane. Bounded child/report tasks do not start
another top-level build cycle. Fresh dispatch validates the safe lowercase job-id
storage contract before creating any ledger or worktree state; historical IDs and
bindings are not migrated.
Project AGENTS.md, testing conventions and approved source documents still apply.
No project/global skill or malformed `_bmad/custom`/legacy answer selects GC's
workflow. Setup validates only Git/GC prerequisites and no longer provisions BMAD;
independent installations, historical records and live sessions are not modified.
Retire obsolete GC bootstrap references only through the owner-run procedure in
[BMAD-RUNTIME.md](BMAD-RUNTIME.md).

Production fallback review verifies the assigned owned package and uses its
adversarial review helper. Reports stay under the same private job operational
root. Historical build lanes retain their original bindings and use an owned
fallback helper without reinterpreting their historical build/output contract;
their existing private review store remains addressable. The fallback runtime
runs one ambient-free read-only report task using the existing isolated review
host on both adapters. Its only write capability is `gc_submit_fallback_findings`,
a host-bound private report submission; ordinary shell/Edit/Write tools are absent.
The host captures the helper's declared bytes in the same verified package read,
then supplies that frozen content without reopening a mutable helper path after
admission. Git intake strips inherited repository/worktree/index routing variables
using the existing repository environment guard. It supplies canonical
base/HEAD/complete working-diff hash, including full binary patches/full blob identities and disabling configured
textconv (which could otherwise hide code bytes). Failed Git preparation and
oversize input block before spawning, never
pass an incomplete/truncated diff. Before triage, the host captures the input
again; moved HEAD or changed working bytes invalidate the old report even when
no ledger event was emitted. Conflicting report submissions also block, including
when the model ignores the tool error and replies DONE. A submitted report alone
cannot pass: the runtime must positively attest the review turn's terminal
completion (or its authoritative successful automatic retry settlement).
Missing owned resources or the required report-tool capability record an actionable
blocked result, never borrow an
ambient skill. Stable `bmad-review-fallback` API/event identifiers are retained;
this is routing compatibility, not an external BMAD dependency.

## Supported delivery paths

- `gc-build`: normal route — investigate/plan, implement, independent tracked
  four-lens review via commissioned service review jobs (blind adversarial,
  edge-case path tracing, verification gaps, intent alignment), reasoned fixes,
  verification and ordinary PR handoff. Generic child workers/untracked terminals
  do not replace a GC job's commissioned review handback/disposition.
- Small-change route — reduced planning plus at least one fresh independent
  adversarial reviewer, widened by the risk re-scored against the candidate diff
  (`medium` adds the verification and edge-case lenses, `high` or unrecorded uses
  all four; a risk raised during review adds its lenses on the same head),
  reasoned fixes, verification and ordinary PR handoff.
- Planning and review helper entrypoints are also independently resolvable.
- Since `gru-command-workflows@7`, the hand-off (`skills/gc-build/present.md`)
  takes the CI result on the exact final head as the full check wherever the code
  host reports CI checks for the PR or MR head, with no local full-suite run on
  top; with no CI, the repository's full checks still run locally. The
  verification lens and the claims check accept that recorded CI result as
  evidence for the suite it ran (#641). This is the default for every repository.
  One that needs its local full run (when its CI does not run the whole suite,
  say) opts out with `[gate] full = "local"` in `.gru-command/worktree.toml`
  ([WORKTREES.md](WORKTREES.md#1-bootstrap-manifest-18a)): the hand-off then
  requires the declared full verification scope locally even where CI runs, and
  the verification lens counts a missing local run as a gap.
- Since `gru-command-workflows@5`, `skills/gc-build/review.md` sends a failed
  blind report that was delivered or dismissed to the coverage release
  (`POST /api/dispatch/jobs/<job>/blind-coverage/release`, #513, documented in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md)) instead of waiting for it to be parked
  or binned, and names the readback field a worker reads (`qualifying: true`).
- Since `gru-command-workflows@6`, the acceptance lens in
  `skills/briefing-review/lenses.md` cites two codes from Gru's briefing canon
  (#639): `mechanism-unnamed` (a universal or absence-shaped criterion that
  names no mechanism making it true, nor a test that fails without it) and
  `wrong-rule-passes` (a check that would still pass with an adjacent
  predicate or a stale copy).
- Since `gru-command-workflows@8`, every lens finding declares a class
  (`behaviour`, `evidence` or `process`, #634) that the triage row records; an
  evidence-only group whose fix leaves the reviewed head unchanged (the PR body,
  the spec, the triage log) closes on its deterministic check (#635) or a logged
  direct comparison, without a new lens round. Rounds after
  the first are incremental (#636): `review.md` commissions each lens with
  `target_base` and `review_delta` set to the last head it reviewed, plus the
  open findings for claims lenses, and the lens prompts answer per finding id
  whether it is addressed and whether its surface regressed (dispatch contract
  in [REVIEW-INPUTS.md](REVIEW-INPUTS.md#8-incremental-review-rounds-issues-636-634)).
- Since `gru-command-workflows@9`, before commissioning a later round because
  the head changed, `review.md` asks the service whether coverage carries
  (`POST /api/dispatch/jobs/<job>/coverage-carry`, #644): when the head moved
  by documentation only, or by a base merge that leaves the change alone, the
  last counted review stands for the lenses counted at that head, and none of
  them is commissioned again. `present.md` counts that one carried receipt
  towards exact final-head coverage. A carry is for independent review only: it
  never covers the first round, a lens with no counted coverage, verification
  of the new head (CI or the local full run) or the native Perkins review, is
  always asked from a head a lens reviewed, and is not asked for commits that
  fix a `behaviour` or `process` finding. It is on by default; a
  repository opts out with `[review] carry = false` in
  `.gru-command/worktree.toml` (dispatch contract and proof in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#9-coverage-carry-issue-644)).
- Since `gru-command-workflows@10`, `review.md` gives every lens dispatch its
  own `request_id` (#678): the service answers at acceptance instead of once a
  worker slot frees, the lane reads each request back, a queued request is
  never sent again, and a lens counts only when its readback says
  `counts_as_coverage: true` (contract in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#10-asynchronous-review-requests-issue-678)).
- Since `gru-command-workflows@11`, `review.md` authenticates every service
  call of the review step with the lane's own job token
  (`Authorization: Bearer $GRU_JOB_TOKEN`) and never reads the instance
  `[auth]` token (#678; routes and limits in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#11-job-tokens-issue-678)).
- Since `gru-command-workflows@12`, `review.md` and `present.md` wait for the
  reviewers and for a head's CI with one call,
  `POST /api/dispatch/jobs/<job>/wait`, and name no other way to wait (#704;
  contract in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#12-waiting-for-reviews-and-ci-issue-704)).
- Since `gru-command-workflows@13`, review runs one full round, then a check of
  only the fixes (#703). The minion's own checks pass first and every lens
  starts together on one head; the service refuses a first round on a head
  where a standing scope last failed. A round's fixes land as one commit, which
  goes as a focused check (`review_delta.kind: "fix-check"`) only to the lenses
  whose findings it answers. A full round again is earned only by a `medium` or
  `high` finding in that check, a fix that changes behaviour outside what was
  reviewed, or fixes that cannot land as one commit; low findings alone never
  earn one. A commit no lens raised a finding for (a Perkins blocker's fix, a
  CI repair) gets the same check from the verification and blind lenses, and a
  head red the way its base is starts its round with the failure recorded as
  pre-existing. `present.md` counts fix-checked coverage towards the final head
  only when a claims lens checked the fix commit, and names the lenses that did
  not see it (contract in
  [REVIEW-INPUTS.md](REVIEW-INPUTS.md#13-one-full-review-then-a-check-of-only-the-fixes-issue-703)).
- Since `gru-command-workflows@14`, the game-dev playbook and planning template
  describe the game test checklist GC plans at dispatch and freezes for review;
  the package ships three game-dev
  resources loaded only for repositories in explicit game-dev mode: the build
  playbook (`skills/gc-build/game-dev.md`, appended to the session system
  prompt of game build minions), its designer part
  (`skills/gc-build/game-designer.md`, decision boards, appended after it for
  a heist whose task profile is `designer` only) and Margo's planning template
  (`skills/gc-build/game-plan.md`, sent whole in her first turn of a session
  for a game plan and named in later turns). Software repositories receive
  none of them. All three are covered by the same integrity manifest as the
  rest of this package.
- Since `gru-command-workflows@15`, the game-dev playbook tells a minion that
  its dispatch header names its task profile (`Task profile: …`), whether the
  plan, the dispatch, its parent job or GC chose it, and that only a job
  dispatched before GC required a profile runs on the role configuration
  (#799).
- Intake helpers, read by intake rather than rendered into a lane:
  `skills/gc-build/intake.md` (the planning contract) and, since
  `gru-command-workflows@3`, `skills/gc-build/slice.md` (#429).
  Since `gru-command-workflows@4`, `skills/briefing-review/lenses.md` is
  Nefario's lens method (#505): a shared preamble plus one `## Lens:` section
  per lens (`stranger`, `acceptance`, `verification`, `repo`, `scope`). The
  briefing review embeds the preamble and the selected section in each
  read-only lens job and names the package id and file sha256 in the briefing;
  see [BRIEFING-REVIEW.md](BRIEFING-REVIEW.md). The directory carries no
  `SKILL.md`, so the manifest's `skills` stays `['gc-build']` and lane skill
  enumeration is unchanged. The slicing
  helper ports the "Epic into stories" method of BMad's `bmad-ticket`: one
  minion-session slice per step toward the epic's Done when, a tracer bullet
  first, lanes that never touch the same code, one runnable check per slice,
  split never shrink, eight to twelve slices typical. It drops the ticket store,
  the closing refactor sweep and every deferred-work list. When the owner asks
  for an epic with no breakdown to be sliced, intake embeds the verified helper
  bytes and their sha256 in a planning-only investigation job's briefing; see
  [INTAKE.md](INTAKE.md#slicing-an-epic-with-a-planning-minion).

All required templates, reviewer prompts, evidence/deletion checks and the
standard-library-only Node helper are shipped. No project `_bmad`, Python/uv,
global skill or unshipped checkout file is required for these new resources.
No minimum finding quota or total/per-phase tool-call ceiling applies; a clean
review may return `No actionable findings.` Review needs actual independent
tracked runs/sessions, not author self-review or merely sending a prompt.

Triage verifies every finding at its cited location and gives exactly one verdict:
`high`, `medium`, `low`, `false` or `maybe-false`. Reviewer-assigned severity is
ignored. `false` findings are rejected on their refutation. A `low` finding is
rejected when users or developers are unlikely to meet it in everyday use and its
fix adds complexity beyond a direct correction or deletion (owner ruling
2026-10-17). On a re-review, a matching row is carried forward without
re-verification while nothing changed its cited code, evidence code, the callers
of or paths into the cited code, or the approved intent since its logged head; a
row marked fixed or corrected is never carried, because the same finding means the
fix missed.
The edge-case lens
receives no claims (owner ruling 2026-10-17) and no knowledge-root files, so no
claims are handed to its path tracing; the verification lens falsifies the spec's
claims against the code and the approved intent. Expected behavior (acceptance
scenarios, matrix rows) changes only by quoting the approved intent it
contradicts, then the code follows it, or by owner decision — never to match the
code. Every finding keeps a
row and reason in the private triage log; pre-existing defects and unsettled
`maybe-false` findings are named in the handoff, not opened as new backlog.
Development/fallback PASS is never native exact-final-head Perkins READY.

## Explicit invocation context

The caller supplies an absolute JSON file (or the typed API's `WorkflowContext`):

```json
{
  "projectId": "registered-project-7",
  "projectRoot": "/workspace/app",
  "worktreeRoot": "/lanes/app/job-42",
  "jobId": "j-42",
  "artifactRoot": "/private/gc-data/projects/registered-project-7/jobs/j-42",
  "knowledgeRoot": "/lanes/app/job-42/gru-output"
}
```

`projectId`/`jobId` are stable caller-authorized identities, not inferred from a
folder name or source document. Roots must be absolute, real non-symlinked paths.
Project/worktree roots must already exist. The artifact root must be private
(0700), outside project/worktree/runtime roots, and must not contain those roots.
The knowledge root must be a descendant of the assigned worktree. It is validated
but never created or populated by rendering; approved portable knowledge can be
written there later through that worktree. Private prompts/logs/review reports
belong in the artifact root, never in repository knowledge.

The CLI performs full read-only context validation **before** installing a runtime
or publishing a lane binding. It reads any existing lane reference without
mutation and executes the **selected** workflow's verified `scripts/context.mjs`
bytes in memory; the retained renderer uses that same validator, avoiding two
context contracts. Bound A uses A's validator, never installed B's stricter or
broken contract; a valid retained A remains invokable with no current B bundle.
New lanes validate B before binding. Invalid identities, escaping/linked roots and nonprivate
artifact roots cannot pin a rejected request's workflow version.

The helper resolves all operational `[[gc-resource:...]]` links and context tokens
into an immutable snapshot under `<artifactRoot>/workflow-snapshots/<hash>/`.
It records the exact context plus selected workflow identity/content hash in
`invocation.json`. Repeating the context reuses the verified snapshot; modified,
partial or symlinked snapshots fail by name rather than being overwritten. It
never consults ambient config, guesses missing context, writes the shared runtime
or changes project conventions. Changing context produces another snapshot.

```sh
# Explicit fixture/example invocation, not a production-session cutover:
node dist/cli/workflow-runtime.js render --context /absolute/context.json \
  --store /private/gc-data/bmad-runtime --package-root /absolute/gc-install \
  --route normal
# Other routes: small-change, plan, review. Output is a JSON receipt with entrypoint.
```

`renderWorkflow(runtime, context, route)` invokes the retained runtime's helper
via argv/stdin, with no shell interpolation. `gc-build/SKILL.md` contains the
same package-relative helper launcher using a supplied absolute context file;
`workflowLauncherCommand` passes quoted environment variables for paths.

## Identity, integrity and lane continuity

`runtime.json` uses schema 2, a GC name/version (`gru-command-workflows@<version>`),
supported entrypoints/skill names and per-resource sha256. There are no upstream
archive/identity sections. Missing/corrupt/undeclared/symlinked files fail with
`WorkflowResourceError`; no ambient workflow fallback is permitted. Required
helpers and reference closure must remain complete even during manifest refresh.
A manifest refresh requires the intake and slicing helpers, and commissioning a
planning minion refuses a package without the slicing helper. Neither helper is
in the manifest's required list, so a lane bound to `@1` or `@2`, which predate
the slicing helper, keeps validating and keeps its package.

`loadBundledWorkflowRuntime`, `materializeBmadRuntime` and
`bindWorkflowRuntime` reuse #283's content-addressed immutable store and atomic
first-writer lane binding. Files are installed read-only; running lanes record
exact identity/path/content in their private git dir's existing
`gru-command/bmad-runtime.json`. Keep the same store root when crossing to the
owned package so retained #283 bindings remain addressable. No automatic store
migration or historical cleanup is performed.

A lane bound to A retains A when B ships; a new lane can bind B. A valid existing
#283 binding retains its original BMAD identity, namespace and skill list even
when no new bundle is available. GC does not reinterpret that old workflow as
`gc-build` or supply an invented new invocation contract. The existing session
consumer must honor the returned historical skill set until the lane retires.
A missing runtime can be restored only when the current package ships identical
bytes; corrupt retained bytes fail loudly, never silently switch the lane.
`createWorkflowSessionBinder` wires this selection into the production registry
and composes `createArtifactContext` with the verified renderer. It records raw
caller context privately in `workflow-context.json` (usable by the skill launcher)
and renders a separate immutable invocation receipt with package identity. The
system prompt names exact skill/entrypoint/context/output paths. Setup does not
provision project BMAD state; operational paths are initialized at job binding.

## Editing and shipping (maintainers)

Edit GC templates/helpers directly, then refresh **local GC integrity**:

```sh
npx tsc
node dist/cli/workflow-runtime.js manifest .   # current version still unreleased: keep it
# or, once per release after the current version shipped:
# node dist/cli/workflow-runtime.js manifest . --version N   # N: the next unused version
npm test
npm pack
```

Bump the version once per instruction release: while the current version is still
unreleased (not yet merged), refresh without `--version`; after it ships, pass the
next unused integer. Content hashes independently distinguish every set of
bytes. There is no BMAD fetch/re-vendoring step or byte-for-byte upstream comparison on GC resources.
`npm run build` verifies the owned manifest; `npm pack` rebuilds backend/web and
ships the complete resource directory plus this document. The old bundle is
still separately verified for retained historical lanes and transitional setup.

`test/workflow-runtime.test.ts` covers edits, integrity, closure, explicit context,
ambient independence, isolation, shell-special paths, immutable snapshots, lane
updates/races and historical continuity. `test/workflow-runtime-packaged.test.ts`
extracts the actual npm archive, without source/config/global BMAD or even a
`node_modules` tree, and drives the compiled CLI for both build routes. These
prove deterministic mechanics, not paid model execution or live rollout.
`test/workflow-session.test.ts` plus the real Pi offline SDK and Claude CLI double
assert production spawn/loader/plugin/prompt/cwd selection, raw context, output
destinations, resume, conflicts and retained-package failure. Fallback-gate tests
assert the selected owned helper, private report routing, blocked resource failure
and absence of native READY.

No automatic migration/deletion of old outputs, bindings, captures or independent
BMAD installs accompanies this package. Existing owner-run legacy handling remains
in [BMAD-RUNTIME.md](BMAD-RUNTIME.md); merge and rollout remain owner decisions.

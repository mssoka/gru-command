# Review-input handoff — operator runbook

Owner ruling j-969. Three review inputs travel one supported handoff into a
frozen Perkins round: **private evidence attachments**, the **exact-target CI
receipt**, and **approved canonical amendments**. This document is the operator
runbook; it describes the shipped mechanism only. Nothing here activates any
live PR or edits historical rounds.

## 1. Private evidence attachments

1. Materialize the private material through the existing attach flow (0700
   uploads dir, bounded media):

   ```
   POST /api/attach/uploads
   Authorization: Bearer <pairing token>
   { "filename": "reference.png", "content_base64": "<base64>" }
   ```

   The response's `path` is the service-managed upload identity. The path
   must be absolute and name a direct child of that uploads dir;
   subdirectories, symlinks and foreign paths are refused. Uploads are never
   copied into git, a review tree, PR comments, or logs.

2. Arm a review naming that identity (at most 4 attachments; PNG/JPEG/GIF/WebP
   only; 8 MiB per file, 16 MiB total):

   ```
   POST /api/dispatch/review
   Authorization: Bearer <pairing token>
   {
     "job_id": "...",
     "evidence": [{
       "upload_path": "<the uploads-dir path>",
       "purpose": "what this material is — say so if it predates the reviewed revision",
       "consent_ref": "<durable consent/approval reference>",
       "captured_at": "YYYY-MM-DD"
     }]
   }
   ```

3. At freeze the bytes are read once, magic-byte validated, hashed and copied
   to `<data_dir>/reviews/<round>/evidence/` with a private `receipt.json`.
   The frozen manifest records the attachment metadata. Review prompts receive
   the pixels through the capability-checked image transport; blind lenses
   receive neither text nor pixels.

**Fail-closed behavior.** Missing/empty/oversized/wrong-type material,
structurally invalid images (a bare signature with no image data),
traversal, symlinks (including a symlink swapped in between validation and
the read — the freeze opens the validated identity without following
symlinks), foreign paths, non-upload names, mutated frozen bytes (re-verified
at EVERY prompt delivery), or a text-only review model all refuse loudly. A
refusal is never replaced by a written description, and the round/turn does
not pretend the evidence was delivered. Check the review model's image
capability before arming: a round whose review model cannot accept images
freezes and then fails closed as INCOMPLETE naming the capability, so arm
evidence only for image-capable models.

**Queued handoffs.** A worker arm while its own lane is busy is queued with
its request (the durable `job.review-handoff-queued` payload carries the
service upload path so a restart can replay it — private ledger state only,
never a public artifact or log). The queue keeps the first-request identity: a
later arm with a different evidence set records `job.review-handoff-conflict`
with an opaque request fingerprint (no paths) and the queued request's
evidence is the one delivered; clearing a hold records
`job.review-handoff-superseded`.

**Retention and quota.** Uploads and frozen copies are private durable state.
The uploads dir is capped at 1,000 files (posting past the cap answers `507`
and names the dir to prune), and freeze copies each accepted attachment into
`<data_dir>/reviews/<round>/evidence/` alongside its receipt. Prune old
uploads through the existing attach/ops path when the cap is reached; frozen
copies stay with their round record.

**Honesty rule.** A purpose label must not claim the image was rendered at the
reviewed SHA when it was not. Reference material may predate the revision; the
frozen receipt includes capture time so readers can tell.

## 2. Exact-target CI evidence

No operator action is required for a GitHub PR. The GitHub poll records
`github.ci-green` / `github.ci-failed` / `github.branch-state` for tracked
lanes; at freeze the host binds the latest observation to the exact
repository/PR/SHA and renders it into the frozen spec context (beside, and
distinct from, the local scheduler verification block) and into the manifest.
A job whose PR link is a GitLab merge request freezes the same way, on the
merge request's own head pipeline: the host reads it at the freeze (see [GitLab
merge requests](#gitlab-merge-requests) below), which needs `GITLAB_TOKEN` (or
`GL_TOKEN`) in the service environment. Beside that round-scoped read, the
GitLab signal poll observes a live lane's merge request once per
`[silas] poll_interval_ms` tick and records what it saw as its own
`gitlab.mr-observed` event; that record feeds the board's owner readiness (see
[BOARD.md](BOARD.md), the FOR YOU band), where it is read job-scoped and must be
younger than 24 hours, and it is never bound to a round: the freeze binding
below stays round-scoped and never reuses an earlier or poll-written read.

- GREEN/PENDING/FAILED render the recorded state with check names/URLs,
  observation time and source event (kind + seq). A host string that lands in
  the block has control characters/newlines collapsed first, so no check name
  can forge a block boundary.
- A stale SHA, wrong repository/PR, a PR-less observation standing in for the
  expected PR, malformed payload or check list, or absent observation renders
  an explicit `UNAVAILABLE` / `NOT-MATCHED` limitation — never a PASS and
  never a fabricated failure. A job with no resolvable PR URL renders
  UNAVAILABLE: a receipt cannot be repository-bound, and an unverified
  observation is never rendered as one. A link that is a GitLab merge request
  on a host the service does not send credentials to (see below) renders
  UNAVAILABLE with the reason `PR link is a GitLab merge request on an
  unsupported host`.
- The latest recorded observation at the target SHA governs: a newer
  observation carrying no usable CI result (no check runs yet, malformed
  payload) degrades to an explicit UNAVAILABLE and never falls back to an
  older green.
- A CI block too large for the frozen spec bound renders an explicit
  `UNAVAILABLE — CI EVIDENCE OMITTED` notice; if even that notice cannot
  fit, the freeze is refused rather than shipping a spec with no CI
  limitation. The structured record stays in the manifest.
- Frozen rounds stay historically stable; late results do not rewrite them.

### GitLab merge requests

A job whose PR link is `https://<host>/<group>[/<subgroup>…]/<project>/-/merge_requests/<iid>`
on a host the service supports for GitLab binds the **head pipeline of that merge
request**. A supported host is `gitlab.com`, or a host whose first label is
`gitlab` and that GitHub's host rule does not claim (as in the head probe, but
asked about the host name without its port); it is the same rule that decides
where a GitLab token may go. Any other link, or none, makes no request and
records no `gitlab.*` event.

**One read per round.** After the freeze-time guards and immediately before the
round's inputs are assembled, the host makes exactly one request, the same one
the freeze head probe makes: `GET https://<host>/api/v4/projects/<url-encoded
path>/merge_requests/<iid>` with `PRIVATE-TOKEN` from `GITLAB_TOKEN` (falling
back to `GL_TOKEN`) and a 30 s timeout, except that it does not follow redirects
(the token never follows one). The round's read is round-scoped: a second round
reads again, and an earlier round's read is never reused. (The signal poll's
observations are a separate, job-scoped record — see *Owner readiness reads the
newest record* below — and no binding ever consults one.) The request
ends with the round's setup: a shutdown or supersession during the read cancels
it, and the cancelled read is recorded as an `other` failure like any other.

**Owner readiness reads the newest record, bounded.** The board's FOR YOU
projection (`BOARD.md`) reads the job's newest `gitlab.mr-observed` /
`gitlab.mr-read-failed` by ledger seq — whether a review round or the GitLab
signal poll recorded it — and requires it to be younger than 24 hours
(`GITLAB_EVIDENCE_MAX_AGE_MS`). A newer failed read withholds, exactly as rule 1
below refuses an older success. The signal poll keeps that record current: it
re-records an unchanged observation once the newest one is that old, so a lane
the poll is succeeding on does not stay aged out — the refresh lands at the
next tick, so the row can be withheld for up to one interval past the bound —
while a poll that stopped (or a
recorded read failure) does withhold. That bound is evidence freshness, never
escalation. The honest residual is narrower than "no GitLab poll": the poll
records observations, not provider signals. A merge moves the lane to `merged`
(see [FLOW.md](FLOW.md)), a closed-without-merge merge request stops rendering,
but a conflicted merge request or a red pipeline changes no lane and wakes
nobody.

**The link must name the lane.** Before any request, the link's host and project
must be the origin remote of the job's repository, compared case-insensitively
like the verdict poster compares them: the host with its port and the project path.
The one difference is that the default `:443` is not a port, so an origin written
with it also matches the same link without it. An ssh origin names no web port, so
it does not match a link on a non-default port, just as the poster refuses to
deliver to it. A
minion-reported link to another project or host, or a lane with no resolvable
origin, makes **no request** (no token goes anywhere) and records one
`gitlab.mr-read-failed` with `error_kind` `other` whose `detail` says so; the
block reads `UNAVAILABLE`.

**No credential is recorded.** The token never appears in a recorded event, a log
line, the frozen block or the manifest: `detail` is credential-redacted and every
occurrence of the token value is replaced with `[redacted]` first.

**Recorded events.** Each read records exactly one job event. A round's read tags
it with the round; the signal poll's read tags it `round_id: null`, and a null
record is never bindable to a round. The event's `host` and `project` come from
the response's `web_url` and `mr_iid` from its `iid`, never from the request URL.

- `gitlab.mr-observed`, for a parsed 2xx response:
  `{ host, project, mr_iid, state, head_sha, head_pipeline: { id, sha, status,
  source, web_url } | null, merge_commit_sha, mergeable, round_id }`. `head_sha`
  is the response's `sha`; `merge_commit_sha` is the commit GitLab created when
  it merged (`null` while unmerged, and on every payload recorded before the
  field existed); `mergeable` is the normalized mergeability described next.
- `gitlab.mr-read-failed`, otherwise:
  `{ host, project, mr_iid, error_kind, detail, round_id }`, with `host`,
  `project` and `mr_iid` from the request URL. `error_kind` is `token-missing`
  (no token; no request is made), `auth` (401), `permission` (403), `not-found`
  (404), `rate-limit` (429), `timeout` (the request timed out) or `other` (any
  other status, including 5xx and a redirect, any other failure, or a body that
  is not valid JSON, is not a JSON object, lacks `web_url`, `iid`, `state` or
  `sha`, has a `web_url` that is not a merge request URL, a non-integer `iid`, a field
  longer than 2048 characters,
  or has a `head_pipeline` without a numeric `id`, a `sha` or a `status`; or the
  read was refused before any request because the link does not name the lane's
  origin, or was cancelled with the round's setup).
  `detail` is at most 300 characters. It stays in the event: the frozen reason is fixed text per kind, and for `other` (which joins several causes) it points at the round's `gitlab.mr-read-failed` ledger event; every reason fits the 200-character line of the published appendix whole.

**Mergeability.** `gitlab.mr-observed` records `mergeable` as one of
`clean` / `not-clean` / `unknown`, normalized at the read (never a raw
passthrough of GitLab's fields): a present `detailed_merge_status` decides —
`mergeable` is `clean`, any other value is `not-clean`; with no
`detailed_merge_status`, `clean` requires `merge_status` `can_be_merged` AND
`has_conflicts` `false` AND `blocking_discussions_resolved` `true`, and
everything else records `unknown`. A response that omits all three fields is a
valid observation (never a read failure) whose `mergeable` is `unknown`, so it
cannot certify owner readiness. The freeze binding ignores the field; the
owner gate treats only `clean` as ready.

**Binding order.** Only the event this round's read recorded governs; earlier
`gitlab.*` events are never used, and no `github.*` event is consulted. The first
rule that applies wins:

1. `gitlab.mr-read-failed` → `UNAVAILABLE`; the reason names the `error_kind`.
2. The response's `host`, `project` or `mr_iid` differs from the job's MR link
   (hosts compare case-insensitively, project paths, subgroups included,
   exactly) → `NOT-MATCHED`.
3. `state` is not `opened` → `UNAVAILABLE`; the reason names the state.
4. `head_pipeline` is null → `UNAVAILABLE` ("no head pipeline").
5. `head_sha` differs from the frozen target SHA, or `head_pipeline.sha`
   differs from `head_sha` → `NOT-MATCHED`.
6. `head_pipeline.status`: `success` → `GREEN`; `failed`, `canceled`, `skipped`
   → `FAILED`; `created`, `waiting_for_resource`, `preparing`, `pending`,
   `running`, `scheduled`, `manual` → `PENDING — NOT PASS`; any other status →
   `UNAVAILABLE`.

The governing pipeline is GitLab's `head_pipeline`; its `source` is recorded and
named, not gated.

**Merged-results pipelines never bind.** A merged-results pipeline runs on a
merge commit GitLab creates, so `head_pipeline.sha` is not the MR head and rule 5
renders `NOT-MATCHED`; its reason says so (a pipeline for an earlier head, which
a freeze right after a push can also read, is rejected the same way). Only a
pipeline that ran on the exact reviewed commit certifies it.

**Frozen record.** The manifest record keeps the same keys as for GitHub.
`repo` is `<host>/<project>`, `pr` is the MR iid, `sha` is the pipeline's sha,
and `observedAt`, `sourceKind` and `sourceSeq` are the recording event's time,
kind and seq.

Every rendered block names the recording event's kind (in a `source:` line, or in
the `observed:` line of `NOT-MATCHED`) but not when the read happened or its ledger
seq; the record carries both. Two rounds that read the same facts therefore freeze
the same spec bytes, and a replacement round at the same head can still reuse the
earlier round's specialist work (recovery treats `observedAt` and `sourceSeq` of a
`gitlab.*` record as provenance of the read, not as an effective input; GitHub
records are compared whole, as before).

A bound record's check (or, for `FAILED`, failure, with `conclusion` equal to the
pipeline status) is `pipeline #<id> (<source>)` with
the pipeline URL. A `NOT-MATCHED` record carries the observed host/project,
iid and head sha; an `UNAVAILABLE` record from a GitLab event carries only the
event provenance and a reason. Local scheduled verification never satisfies this
block, and no `github.*` event is ever synthesized for a merge request.

### A job's registered verify scopes (#665)

A job's own verify scopes live in the ledger, not in
`.gru-command/worktree.toml`, so they are not in the diff a reviewer reads
([WORKTREES.md](WORKTREES.md#a-jobs-own-verify-scopes)). The host hands them to
the job's non-blind reviewers as a `HOST-RECORDED JOB VERIFY SCOPES` block.

Every registered scope gets a summary line first:

- its name and current revision;
- its completed runs on the head under review, counted per revision: clean
  passes, failures, and runs on a dirty tracked tree, which are no evidence
  either way. The revision is the one each run recorded when its request
  resolved it, never matched afterwards. The counts come from one grouped read
  of all such runs, not a window of the newest;
- the last result, with its revision and run id;
- a `RE-DECLARED AFTER A FAILING RUN ON THIS HEAD` line when a revision failed
  on that head and a later revision replaced its command, so a passing run of
  a weaker command cannot pass unnoticed.

Then, as room allows, each scope's detail follows: its current command, the
lint's counts per check and the checks not run, and the command of each earlier
revision that ran on the head. A scope whose detail does not fit is skipped and
counted; it never hides the others. Every command is one line-safe JSON literal
with its length and SHA-256. A command past 6,000 characters shows its first
4,000 and its last 2,000, so its end (an `|| true`, say) is never what is cut.
The block is at most 64 KiB, and the fixed short omission notice stands in when
even the summaries do not fit. A job that registered no scope gets no block, so
it reviews exactly as before.

**What changes for reviewers: the gate is unchanged.** The newest clean run of
any scope discharges the job's corrective verification debt and is the round's
bound run. Before job scopes, such a run could only come from a command
committed in the head's manifest, so it was in the diff. Now a registered
`true` does it with no tracked change, and what shows it is the host-recorded
verification block (the command the run executed) and this block.

Where it goes:

- **A Perkins review round, in both spec modes:** the host freezes the block
  into the round's manifest (`reviewEvidence.jobScopes`, pinned with the
  manifest's own bytes like the CI record) and hands it to the lead and to
  every non-blind lens as a host prompt section. It comes last among the host
  sections, after the complete frozen diff, so it cannot push the diff, the CI
  record or the verification record out of a prompt. The spec context does not
  carry it: a supplied spec freezes exactly its evidence blocks, and a no-spec
  round's spec context stays exactly the no-spec marker. The block is rendered
  to the room the rest of the manifest leaves; the fixed omission notice stands
  in when nothing else fits, and a manifest with no room even for that notice
  is refused rather than frozen with neither. A change of the block
  between rounds is a changed frozen input, so a resumed round reuses no
  specialist work across it. A manifest frozen before job scopes existed has no
  such record and loads, verifies and resumes as before.
- **The fallback review gate:** in its prompt, before the working diff.
- **A non-blind review job the minion commissions** (`deliverable: "review"`
  with a `parent_job_id`): in its briefing, and again for a fresh session of
  that reviewer. It shows the parent job's scopes and runs on the reviewed head.
  A review job with no parent job has no job whose scopes it could show, and
  gets none.

**Blind lenses do not see a job's verify scopes.** Perkins' blind lens reads
only the diff and the changed-file list, and a blind commissioned reviewer's
input is its admitted package (#316, #360, #520). That contract is unchanged.
The scopes are seen by the Perkins lead, the non-blind Perkins lenses (the
verification lens among them), the fallback reviewer and the non-blind
commissioned reviewers. This is a change from when a job's scope line sat in
`.gru-command/worktree.toml` and therefore in the diff every lens, blind ones
included, read.

The host-recorded verification block above names the command each bound run
executed. A command that could break a line (a multi-line script) is shown
there as one line-safe JSON literal too, so it cannot forge a line of that
block or a block of its own.

### PR-body evidence at admission (#635)

The same live head probe that names the freeze's head also reads the pull
request's description (one `gh api` call; the GitLab merge request's
`description`). Admission then checks two claims that have a recorded source,
before any lens starts:

- `pr-body-ci-count`: an explicit check-count claim ("all 16 checks",
  "16/16 checks", "16 checks passed") whose sentence names CI, GitHub or "at the
  head", or that sits on a line starting `CI:`, is compared with the frozen
  GREEN GitHub check-run record above. Only the last such claim is judged; a
  sentence about a round, an earlier, previous or local run is history, not a
  claim. Green runs may be skipped or neutral and the record does not say
  which, so a claim at or below the recorded total passes. GitHub's own "All
  N checks" also counts legacy commit statuses (Vercel, codecov), which the
  record does not hold: only for a claim above the check runs does GC read the
  head's status count (`gh api repos/{o}/{r}/commits/{sha}/status`, one short
  call), and it refuses only a claim above check runs plus statuses — a failed
  read leaves the claim noted, never refused. No
  green GitHub record (a GitLab record holds one pipeline entry; a record cut at
  its 50-check bound): not checked. A test count ("302 tests") has no recorded
  source and is not checked.
- `pr-body-cited-test`: a test file cited with a test name right after it
  (`` `name.test.ts` › **test name** ``, `test/x.test.ts:12 "test name"`,
  `` `test/x.test.ts > test name` ``) must exist at the frozen head (a path
  missing there is looked up by suffix first), the line must exist, and the
  name must occur in a file the paragraph cites. Curly and straight quotes
  compare equal, `%s`/`$var`/`${…}` placeholders in a declared title match
  anything, and a file that builds titles at run time (`.each`, template or
  non-literal titles) is never judged for a missing name.

Quotations, code, fenced blocks (at any indentation), blockquotes, and
paragraphs about moving, removing, renaming, replacing, splitting or follow-up
work are never read as claims (the rules are in
`src/review-inputs/pr-evidence.ts`). A finding refuses admission naming the
check and the body line; it is never retried automatically, because only an
edited body (`gh pr edit`) changes it. An operational git failure never
refuses: the check passes with a "not checked" note in the admission record.

**Opt-out.** A body carrying `<!-- gru-command: evidence-checks off -->`
skips both checks (recorded as "not checked"), so a false positive is never a
dead end; every refusal names this marker.

**Development-review lenses.** A `POST /api/dispatch` review job
(`deliverable: "review"`) whose `target_ref` is the PR (or whose parent job
has a registered PR) gets the same checks against its proven `target_sha`,
before any job row exists: a finding answers `422 review_evidence_refused`
with `checks`, `findings` (check, line, detail) and `opt_out`. That gate fails
open: no PR, a body that cannot be read (only GitHub bodies are read, through
`gh`), the marker, a replay of a job id that already exists, or any unexpected
error admits the dispatch with a logged note. An admitted outcome is reused
for ten minutes for the same PR, target and body, so a round's later lenses
skip the git and status reads (each still reads the body); a refusal is judged
again on the next dispatch. Its git reads share a 5-second budget (past it,
citations are noted "not fully checked").

Run `node tools/check-pr-evidence.mjs --body <file> --repo . [--rev <sha>]
[--rollup <json>] [--statuses <n>]` to check a body before requesting a
review. The checks are
built for GitHub pull requests on npm/vitest repositories (GC's own). A round
without a pull request (a local pin) has no body and runs neither check.

## 3. Approved canonical amendments

Amendments are append-only and versioned. The original briefing is never
rewritten; later rounds render the effective acceptance, earlier rounds keep
their frozen record.

Read the current contract (version, both hashes, full effective text, and the
accepted amendments):

```
GET /api/dispatch/jobs/<job_id>/contract
Authorization: Bearer <pairing token>
```

Returns `version`, `base_sha256`, `contract_sha256`, `effective_contract` and
an `amendments[]` array (`id`, `version`, `created_at`, `body_sha256`,
`supersedes`, `approval`, `previous_contract_sha256`, `contract_sha256`).

Append an approved amendment:

```
POST /api/dispatch/amendment
Authorization: Bearer <pairing token>
{
  "job_id": "...",
  "body": "the accepted amendment text",
  "supersedes": ["original:Acceptance 1", "amendment:<id>"],
  "approval": { "by": "owner", "reference": "epoch12 seq194760 client_msg_id ..." },
  "expected_contract_sha256": "<the hash you just read>",
  "effect": "material",
  "idempotency_key": "<optional retry key>"
}
```

`effect` is required and names what the approved change asks of the lane:

- `material` — it changes code or behaviour. The required contract revision
  rises to this version, the delivered candidate is outdated until a delivery
  carries it, and any running review of the old candidate is superseded.
- `evidence` (#633) — it corrects only the record: the PR body, docs, a
  diagnosis, a cited test name or count. The effective contract carries it
  (`effect: EVIDENCE`), but the required revision does not move, no review
  is superseded, no continuation is owed for it and nothing wakes for it.
  It prompts no turn by itself: whoever owns the record corrects it — Gru
  edits a PR body it owns, or sends the minion a directive naming the
  correction. A directive or re-brief continuation carries it, because it
  carries the whole effective contract; a resumed provider-recovery turn
  carries only pending material amendments, so it does not. A round armed
  after it freezes the new acceptance and reviews the whole change rather
  than reusing earlier coverage, and an approval frozen before it no longer
  settles a current-gate duty (its frozen acceptance differs). Nothing
  re-reviews the head by itself: ask for a review when the corrected record
  should be judged — on the same head, with no new delivery and no new
  revision.
- `administrative` — a clarification, typo or bookkeeping update. It asks
  the lane for nothing.

**A dispatch may carry its correction (owner ruling 2026-11-29, #640).**
`POST /api/dispatch` takes an optional
`correction: { "body", "supersedes"?, "approval": { "by", "reference" } }`, and a
pipeline entry takes the same through
`POST /api/pipeline/entries/<id>/correction` before it is admitted
([PIPELINE.md](./PIPELINE.md#correction)). It is an ordinary `material`
amendment under every rule below, except that it is written before there is a
contract to read, so it names no `expected_contract_sha256` and no
`idempotency_key`. It is the job's amendment #1, with the same row, approval
fields and contract hash chain an amendment request writes, committed in the
transaction that creates the job: a job created by a corrected dispatch never
exists without it, and a refused correction creates no job
(`400 correction_invalid`). Only an ordinary implementation dispatch takes one
(`400 correction_unsupported_lane` for a `review`, `investigation` or `artifact`
deliverable, a read-only lane, a child lane or a pre-bootstrap patch lane). Its
`job.amendment-accepted` event adds `carried_by_dispatch: true`. It owes no
continuation, so unlike a later material amendment that event triggers nothing in
Silas.

The minion's first prompt then carries the job's effective contract (what the
contract read above returns) and the `CONTRACT REVISION` note, as a fresh
session's does, and the dispatch delivery records that revision (§4). A
same-job creation continuation reads the same stored contract, so it sends the
same text; an amendment accepted after the dispatch still refuses one. An
amendment accepted after the first prompt was sent behaves like any other.

**Round-cap corrective amendment (owner ruling journal j-1200; #640).** When a
heist reaches the briefing-review round cap (three trailing CHANGES-NEEDED
rounds), Gru records a push-back on the last reviewed text and dispatches that
exact text without the `briefing_review` block and WITH one correction that
fixes that round's blocking findings: the dispatch's `correction`, or, for a
pipeline entry, held or not, a correction attached before the push-back is
recorded. Only when the entry was already admitted does Gru append it afterwards as one
`effect: "material"` amendment through `POST /api/dispatch/amendment`. Either
way its `approval.reference` cites owner ruling journal j-1200. A round cap
never escalates to the owner, except for a finding whose content says the
owner's requested outcome cannot be met as stated: that finding cannot be
repaired by an amendment without changing the owner's scope, so it takes the
owner-escalation path and holds only the step it gates; a plain disagreement
never escalates. This is the product's rule on every install, not a per-install
choice.

- `effect` is required (owner rule 1, 2026-10-08):
  - `"material"`: the approved change requires implementation. It raises the job's
    required work revision to this amendment's version, makes the delivered candidate
    outdated, and supersedes any review of it (see §4).
  - `"administrative"`: a clarification, typo or bookkeeping update. It never restarts
    work and never blocks review.

  A request without a valid `effect` is refused (`400`) and audited. Amendments accepted
  before the field existed stay unclassified (`effect: null`). They render exactly as
  before, so frozen contract hashes do not move, and they never gate review.
- The response carries `work_revision` (`required`, `delivered`, `pending`) and
  `review_supersession` (`"started"` when a material amendment found a review owning the
  lane, otherwise `"none"`). `GET /api/dispatch/jobs/<id>/contract` returns the same
  `work_revision` block and each amendment's `effect`.

- `expected_contract_sha256` is optimistic concurrency: a stale or concurrent
  writer is refused (`409`) with the current hash/version and the refusal is
  audited (`job.amendment-rejected`). A `job-not-found` request answers `404`
  and is audited too.
- The same `idempotency_key` + same request retries deterministically; a key
  reused for a different request answers `409` (`idempotency-conflict`).
- Each acceptance is audited (`job.amendment-accepted`) with amendment id,
  version, body hash, approval provenance and contract hashes.
- Bounds: `body` ≤ 32 KiB UTF-8; `supersedes` ≤ 32 entries, each
  `original:<anchor>` (the anchor must occur in the original briefing — a typo
  is refused) or `amendment:<id>` (an already-accepted amendment id); the
  rendered effective contract ≤ 192 KiB. `400` for malformed/
  improperly-authorized requests (a blank or missing approval reference is
  refused); terminal jobs and jobs without a recorded briefing take no
  amendments. Every authenticated refusal at the amendment boundary is
  audited (unauthenticated attempts answer `401` without ledger writes),
  including an unreadable request body.

**Authorization honesty.** The service's paired bearer token is the only
authentication primitive. `approval.by`/`reference` are recorded provenance,
not an identity system — never accept an amendment whose reference does not
resolve to a real owner decision, and never treat a repository document or a
worker/caller-declared role as approval.

## 4. Supersede-and-resume (owner rules 2026-10-08)

The sequence is implement → verify → review → READY → owner merge. A material amendment
accepted during review becomes: supersede the review → confirm it stopped → implement the
latest revision → verify → fresh review. The service enforces it centrally.

- **Work revision.** The *required* revision is the highest material amendment version.
  **A delivery counts for a revision only when its turn was given that revision's text**
  (owner rule 2, 2026-10-08, as adjusted by the 2026-11-29 ruling on #640). Every request
  records the revision it was composed with: the directive intent (`work_revision`, echoed
  on the 202 and the readback), the re-brief marker, and the dispatch turn. The dispatch
  turn's is 0, the original contract only, unless the dispatch carried a correction (§3):
  then its first prompt holds the effective contract, so it is the revision that prompt
  carried, captured when the prompt was composed and never re-read at delivery. An
  amendment accepted while that turn ran stays pending. The `job.delivered` that settles
  the request carries `work_revision`. That delivery is the revision's acknowledgement.
  The prompt also names the revision, but a text echo alone never counts.
- **One continuation.** While delivered < required, the next directive or re-brief carries
  every pending material amendment's canonical text once, in version order. Each request
  is stamped with its revision. A fresh minion (re-brief, or the resume fallback) is briefed
  with the full effective contract, not only the original briefing. Silas's digest owes ONE
  continuation (`revisionContinuations`, rule `revision-continuation`) while no writer owns
  the lane.
- **Pending corrections fence review.** The shared branch-idle predicate treats
  delivered < required as busy, so every route refuses:
  - arm and freeze;
  - queued handoff;
  - fallback admission;
  - automatic admission retry.

  The `409 branch_busy` blocker carries `required_revision`/`delivered_revision`. A review of
  an explicit `target_ref` cannot bypass the job's own fence, and neither can `force`: like
  an open retirement hold, a pending correction is never an overridable blocker. That holds
  at the arm, at the freeze recheck, and at the fallback gate's admission and iteration
  boundaries.
- **Corrective deliveries are verified before review (owner decision 2026-10-09, option A).**
  The first delivery that carries a new work revision owes a passing scheduler verification
  (`verification.completed` with `ok: true`) on its exact delivered head. A run whose record
  carries `lane_moved: true` proves no commit and does not pay the debt; the run before it
  decides, and a record without the field reads as before. A dispatch that
  carried a correction is such a delivery; a passing run its own turn made on that head already
  counts, because it follows the correction. Any scope the lane
  declares counts. Until that pass exists, the lane stays busy: the blocker carries
  `verification_required_head`, and the digest offers `verificationsOwed` instead of a
  review row. A repair after a failed run owes its own pass. Once a review round has
  admitted the corrected work, later ordinary deliveries keep today's behavior (no
  verification may be in flight). This debt is a busy fact, so owner `force` may override
  it; it never overrides a pending revision. A pass re-offers a review request that was
  waiting on it. An active `dismissed` decision for `verification-failure` on
  `job:<id>`, bound to the exact `verification-failure:<scope>@<run_id>` basis,
  retires that run's repair attention only. Independent scopes retain their own
  exact dispositions, but a newer ANY-basis `verification-failure` decision fences
  older exact dismissals; an ANY-basis dismissal cannot retire a specific run.
  Cleared or expired exact decisions and newer failures reopen repair.
  When no unresolved same-head repair remains, the full Silas digest still offers
  `verificationsOwed`. Dismissal never rewrites FAILED receipts or grants review:
  the unchanged corrective-verification gate remains until eligible proof exists.
- **Onboarding heists are reviewed only on a proven head (#427 PR 1b).** A job an
  `onboarding.dispatched` event names owes a passing `onboarding.proof` on its newest
  delivered head: GC clones that head, applies its manifest, runs `verify.full` under the
  verification budget, and measures it ([ONBOARDING.md](./ONBOARDING.md#proof-before-review)).
  The head is read as the corrective-verification gate reads the newest delivery: one that is
  not a proven current candidate, or whose sha is not a full commit id, identifies no head, and
  review waits for the minion's next delivery. The first proof of a head stands, and a record
  the one proof reader cannot read is never a pass. Until it passes, the lane is busy on every
  route the corrective verification fences (arm, freeze, queued handoff, fallback admission
  and iteration, the Silas review offer); the blocker carries `onboarding_proof_required_head`
  (null when there is no head) and `onboarding_proof_reason` (`no-delivery`, `no-commit`,
  `unproven`, `failed`, or `uncommitted`). The exact commit under review must pass too: an arm
  that names a target is refused at the arm with a `409` before any round exists (an arm with
  no target reviews the live PR head, never a commit left unpushed in the lane); the freeze
  checks the exact sha it reviews last (a live PR head pushed after the delivery); and the
  bmad-review fallback, which reviews the lane's working tree, needs a passing proof of the
  lane HEAD and a lane with no uncommitted changes the proof never ran (tracked edits or
  untracked files git does not ignore, leaving out the `[[link]]` and `[[copy]]` paths the
  lane's bootstrap placed while each is still what it placed: a link whose real path is the
  manifest target's, a copied file whose bytes equal its source's in the repository checkout
  now; a copy whose source changed since the lane was made is refused, naming it), at
  admission and at each iteration. A link target or copy source the repository checkout
  cannot give (gone, unreadable) refuses at admission and aborts a running gate with `code:
  "onboarding-source-unreadable"`, a reason naming it, and a hint that the owner must fix the
  checkout. A gate that stops at an iteration for this (its fix left an unproven lane HEAD, a
  new unproven delivery, or uncommitted changes) aborts with `code:
  "onboarding-proof-required"` and a hint: the minion commits, pushes and delivers the fix, GC
  proves the new head, and once that proof passes the Silas digest offers the review again; a
  self-review request made after the fix was delivered is queued and replayed on that pass
  (nothing replays the aborted gate itself). Like a pending
  correction, `force` never waives it, and the `409 branch_busy` hint says so (or says the
  minion must deliver again, has not delivered yet, or must commit or discard its lane's
  changes). Every `branch-idle.refused` audit records `forced` (force was
  applied: blockers waived) and `force_requested` (the request asked for force), so an
  onboarding refusal under force records `forced: false, force_requested: true`. A worker's own
  review request is queued and replayed on the `onboarding.proof` event, also after a restart.
  The proof is never verification evidence (no `verification.*` event exists for it,
  `POST /api/verify` refuses the reserved `onboarding-proof` scope with `400 reserved_scope`,
  and a manifest that declares that scope is refused by name). When the proof's head is the
  reviewed sha, the frozen packet carries an `ONBOARDING PROOF` block between the recorded
  verification and the CI evidence; every minion-written field in it is one line that cannot
  carry the block's end marker. The block, or its omission notice, never takes the room the CI
  section needs: the CI block's when that block fits on its own, else the CI omission notice's.
  A block that does not fit freezes as an omission notice; a notice that does not fit beside
  the CI block still freezes beside the CI omission notice, which the CI section then renders.
  Only when the notice fits beside neither is the freeze refused, naming the section that did
  not fit.
- **A historical-only delivery owes a current inspection (owner decision 2026-10-16, #361).**
  When a job's newest delivery is history (a completion recorded without proving a current
  candidate) while a corrective verification or a contract revision is still owed, no
  verification, continuation or review row can name its candidate. The Silas digest offers a
  `currentInspections` row instead: Silas inspects the lane head and asks the minion, with one
  `current-inspection` directive, for a proven current delivery. The row never restores
  review eligibility; the lane stays busy until that delivery owes and pays its own gates.
- **Supersession.** Accepting a material amendment supersedes any review that owns the lane.
  A queued round is withdrawn, or a running round and its specialists are cancelled.
  `round.superseded` is recorded first, with the settled specialist checkpoints. Partial
  findings stay in the round's artifact directory. The stop is then *confirmed*:
  - every review operation settled within the bound;
  - every round is terminal;
  - no review session still holds a live runtime handle.

  The stop is proven the same way the next round's setup proves a predecessor stopped: a
  trusted no-spawn receipt, or the runtime proving the round's owner marker and every
  registered session ceased. Startup recovery writes that receipt for a round that never
  went live (#466), so a restart that interrupted the supersession of a round still in setup
  re-proves it without the runtime. A superseded fallback gate's reviewer sessions are proven too;
  its debt lives on the job (`job.review-superseded` / `job.review-supersession-*`). The outcome is recorded as `round.supersession-confirmed`, or as
  `round.supersession-unconfirmed` plus one action-required escalation. A round whose stop
  stays unproven keeps owning the lane, even though it is terminal: every later writer
  re-proves it before prompting. A supersession with no newer confirmation (for example
  after a restart interrupted it) counts as unproven. A failed re-proof of an
  already-escalated stop is an FYI, not a second alert. A superseded round records `round.perkins-incomplete` with
  reason `superseded`. That is routine FYI, never an Ack, including after a restart that
  interrupted it, and it is never a clean-abort re-arm candidate.
- **Queued review requests.** A review request queued before the material change (a
  handoff waiting for delivery) asked for the obsolete candidate. It is withdrawn durably
  (`job.review-handoff-withdrawn`), so neither the corrective delivery nor a restart replays
  it. Any queued request older than an accepted material amendment is treated as withdrawn,
  even if a crash lost the withdrawal. A new request for a candidate that a pending revision
  already made obsolete is refused rather than queued. The corrected candidate is reviewed through the ordinary rows. A superseded fallback
  gate stops at its next decision point and records `aborted` with `superseded: true`; it
  never records a late PASS or sends a fix directive.
- **Writer gate.** Before a directive or re-brief prompts the lane's minion, the service
  supersedes and *proves stopped* every review that owns the lane.
  - **Unproven stop.** The writer is refused and nothing is sent. A directive records a
    positive no-effect failure; a re-brief answers `409 review_supersession_unconfirmed`
    before any marker exists.
  - **Review running, no material revision pending.** The branch stays frozen: directives,
    re-briefs and provider-recovery claims answer `409 review_in_progress`. A
    provider-recovery claim on a lane whose review a material correction made obsolete
    takes the same supersede-and-prove gate first.
  - **One writer per lane.** A directive while a re-brief stands, or a re-brief while a
    directive is live, answers `409 writer_conflict`.
- **READY binds to the reviewed contract.** The board withholds the owner-ready (merge)
  offer in two cases: while a material correction is pending delivery, and when the
  approved round froze an older contract than the required revision. An administrative
  amendment never withdraws READY. A correction retracted after it superseded a review
  re-offers the standing delivery for review. A superseded review answers no review
  request.
- **Restarts.** Boot recovery terminalizes live rounds. The writer's durable intent (the
  directive row or re-brief marker) keeps fencing review until it settles.

### Game test checklist and game lens pack (#746)

See [GAME-DEV.md](./GAME-DEV.md) for when to enable game mode and how the
checklist and game lens pack work for the owner.

In an explicit game-dev repository (`[game_dev] repos`), the job's checklist is
seeded as `job.test-checklist` at handoff from the briefing and the repository
`[[test_check]]` items plus GC's generic defaults, and frozen authoritative at
review start from the changed paths. GC binds `verify:<scope>` and `ci` items
itself from its own records, at freeze and again at the terminal gate: the
newest clean head-bound `verification.completed` run of the scope, and for
`ci` the recorded CI observation at the head, else a clean run of the scope
named `full` (a `job.test-checklist.evidence` record with `actor: "host"`,
appended only when it differs from the item's newest record at that head).
GC's generic `gc-full-check` freezes optional, its label ending "— no full
check declared", when the repository declares neither CI (a CI configuration
at the head, or any CI result recorded for the job) nor a `[verify]` or job
scope named `full`. The worker records evidence through
`POST /api/test-checklist/evidence` with the job token in `$GRU_JOB_TOKEN` as
the bearer and its lane token (`x-gru-lane-token`, from `$GRU_LANE_TOKEN`),
naming `job_id`, `item_id`, `head_sha` and the pointer (the job token binds
only its own job; the lane token binds only that job's active lane): a
`verify:<scope>` item binds only a clean, head-bound `verification.completed`
run; `ci` binds the recorded CI observation (or a clean full verify run);
`capture` binds a media record at that head; `link` is a bounded http(s) URL;
`note` is bounded text. Unknown items, unbound records and every attempt to
tick an owner-only item refuse by name. An item the job's latest checklist
does not list yet (a fix commit touched new paths) takes its definition from
the lane's `[[test_check]]` items, then GC's generic checks, so a fix round
records its evidence before the next review freezes the item. The worker
reads its job's live checklist with `GET /api/test-checklist/jobs/<job>`
(its job token, or the instance token): `200` with `source`, `head_sha` (the
lane's current HEAD for a frozen checklist, null for a planned one),
`checklist_head_sha`, the bounded `checklist` view and its `text`, evaluated
at that head, so evidence for an older head reads stale. It records nothing;
verify and CI checks show what GC has bound so far. `403
job_token_job_mismatch` for another job's token, `404 job_not_found`, `409
not_game_repo` and `409 checklist_missing` refuse by name. Every checklist
route (evidence, the live read, the owner's tick and waiver) asks the
service's one game-repository lookup: `[game_dev] repos` plus the repository
GC created for a plan the owner marked a game. Evidence may be recorded at the lane's
current head after the review freezes (never for another head than the one
the gate evaluates): the terminal gate re-evaluates the frozen item
definitions against live evidence at the reviewed head, so a required agent
check can still gain passing evidence after freeze, while evidence recorded
at an older head stays stale and does not count. Owner waivers are recorded with the owner bearer token through
`POST /api/test-checklist/waiver` with a required reason and the checklist's
current `headSha`, and render as "waived by owner — reason", never as passed.
The owner's tick, `POST /api/test-checklist/done` (`{"job_id", "item_id"}`,
same bearer), records the same record with `decision: "done"` and renders as
"checked by you". Both are refused (`409 checklist_not_frozen`) on a planned
checklist, and both apply only to the head they were recorded for: a record
on the planned list (null head) never covers a reviewed commit, and when a
later review freezes a new head the owner checks wait for the owner again.
A required owner check neither ticked nor waived holds GC's automatic merge
(GAME-DEV.md, "Owner checks hold GC's automatic merge"); it never blocks
`READY TO MERGE`.

The lead and the verification lens receive the frozen checklist block; the
other specialists do not (#749 review), and the blind child receives neither
it nor the checklist. At terminal submission a
`READY TO MERGE` verdict is refused with the named `GameChecklistGateError`
when any required agent check lacks bound passing evidence or an agent ticked
an owner-only check; optional and owner-only checks never block, and NEEDS
CHANGES or INCOMPLETE remain available. When a game review takes the
bmad-review fallback (a failed preflight leg), none of the game lenses run:
before that gate passes, GC derives and records the checklist for the
fallback's head, binds its own evidence and applies the same gate. A
violation ends the gate BLOCKED with the checks listed, and both the BLOCKED
and the PASS results say the game review lenses did not run and name the
failed legs (the PASS event carries `gameLenses: "not-run"`,
`gameChecklist: "passed"`). Game reviews select the pinned
`gamePack` lens catalog from the host-resolved repository mode, frozen as
`manifest.lensPack` with host-owned non-secret `manifest.lensModels` (resolved
from the `reviewer` profile (built-in or a `[game_dev.profiles.reviewer]`
override) and optional `[game_dev] lens_profiles`, whose names must be built-in
or configured `[game_dev.profiles.<name>]` profiles) and the
structured `manifest.reviewEvidence.gameChecklist` (head-bound). Admission
refuses a frozen pack that disagrees with the host mode/policy (`lens-pack`)
or a game packet missing the frozen checklist, and recovery skips an
incompatible mode/lens pack or lens model lineage so a fresh review can run
while refusing a mode/lens pack or lens model change since freeze with
"mode/lens pack changed since freeze — a new review is required". Lenses
without a `[game_dev] lens_profiles` override inherit the `reviewer` default
binding at freeze; task profiles live under `[game_dev.profiles.<name>]` and
are unrelated to the decision provider profiles under
`[decisions.providers.<name>]`. Software repositories freeze no game fields and run the
unchanged software catalog, prompts and snapshot bytes. The host-owned PR
description section (`<!-- gc-test-checklist:begin/end -->`) is spliced and
repaired idempotently while `[pr_media]` allows autonomous writes, and
PR-body evidence checks strip GC host sections before counting claims.

## 5. What freeze binds (audit trail)

Every frozen round records:

- `manifest.acceptance`: contract version, base/effective hashes, amendment
  ids — present only when the round froze a spec (`no_spec` rounds have none).
- `manifest.reviewEvidence`: frozen attachment metadata (possibly empty) and
  the CI record; always present because the CI record is explicit, including
  `UNAVAILABLE`/`NOT-MATCHED` when nothing binds. Game rounds also carry the
  structured, head-bound `gameChecklist`.
- `manifest.lensPack` and `manifest.lensModels` (game rounds only): the frozen
  game lens pack identity/version/catalog/briefs and the non-secret per-lens
  model bindings; absent on software rounds.
- A `round.review-inputs-frozen` ledger event with the same hashes/provenance
  (no pixels, no upload paths).
- A `round.admission-preflight` ledger event (gh-169): the read-only gate
  that ran after the freeze and BEFORE any lead or child spawn. Its payload
  carries `ok`, the complete check list, and on refusal the exhaustive named
  missing inputs (`head-binding`, `frozen-packet:<file>`, `spec-context`,
  `verification-evidence`, `ci-evidence`, `evidence:<id>`). A refused round
  aborts without spawn and escalates naming every missing input; fully
  accessible material passes and the packet stays frozen head-bound. A
  TRANSIENT refusal — every missing input a `head-binding` git step that
  failed and PROVED its whole process group stopped (`retryable: true`) —
  instead retries on its own, 1 minute and then 5 minutes later (owner
  decision 2026-10-08). Retries live in memory: when one is due, a single
  check confirms the job is where it was refused, then the same request
  (never its `force`) runs as an ordinary review request with every
  ordinary fence. A newer delivery or round, a non-reviewable status,
  another request under way or a busy branch skips it with an FYI. A fresh
  request refused while a retry waits keeps that retry (same attempt and
  due time). Only the last refusal escalates action-required. Nothing
  resumes a retry after a restart: one still pending escalates
  action-required once at the next start (`round.admission-retry-
  scheduled` / `-settled` are bookkeeping for that check only). A git step
  that would not stop after SIGKILL ("cleanup unconfirmed") is never
  retried: the round is refused and one action-required alert names the
  still-running process group — nothing is quarantined (owner decision
  2026-10-08). Every review git step runs with the repository-routing
  environment (`GIT_DIR`, `GIT_WORK_TREE`, …) removed.
  Missing
  evidence never refuses admission by itself: an explicit UNAVAILABLE CI
  record is a PASS at preflight (its missing-vs-failed distinction is a
  display/report duty — see §2); only inaccessible, corrupt or unbound
  material refuses. The preflight is read-only: packet bytes are never
  mutated by admission, display or recovery code.

The frozen `spec-context.md`, `manifest.json` and `evidence/receipt.json` are
host files under `<data_dir>/reviews/<round>/`; there is no public read
endpoint for them — operators inspect them on the host.

**Verification absence is explicit (gh-169).** A supplied-spec round with no
completed scheduler verification run bound to the frozen target freezes an
`UNAVAILABLE — NO BOUND VERIFICATION RUN` section beside the spec (the same
ledger-backed, untrusted-evidence framing as a real run) — never silence. A
spec with no room for that disclosure refuses the freeze. Explicit no-spec
rounds keep their mode and are exempt from the section check. The host
searches the job's COMPLETE `verification.completed` history newest-first in
bounded pages (no finite per-job lifetime window): the newest run binding
the frozen target governs (a run whose record carries `lane_moved: true` does
not bind; the run before it decides, and a record without the field reads as
before), and the explicit absence section is rendered only after that search
exhausts the history. A read that fails mid-history aborts
the freeze loudly (no spawn) instead of rendering UNAVAILABLE — unreadable
evidence is never fabricated absence.

**Published reports carry the frozen CI state.** The host appendix of a
published review states the frozen CI evidence distinctly — `GREEN`,
`PENDING — NOT PASS`, `FAILED — NOT PASS`, `UNAVAILABLE — NO BOUND CI
RECEIPT (missing evidence, not a measured failure)`, or `NOT-MATCHED` —
derived only from the frozen manifest record, so missing evidence can never
read as a CI failure (and a measured failure is never softened).

## 6. Activating a previously blocked PR (owner-controlled, later)

This lane ships the mechanism only. When the owner chooses to supply evidence
or amendments to an existing PR:

1. Re-check the live head, ownership and gates first — historical reviewed
   heads are not clearance.
2. Materialize the evidence upload, read the current contract hash, then arm a
   **new** review round (never edit old manifests/specs/verdicts). The new
   round freezes the effective acceptance and evidence; old rounds are
   untouched.
3. For PR165-style renamed-skill corrections, append the approved amendment
   with its real provenance reference, then freeze a new round.
4. Existing pending source/control records are never replaced; re-arm only
   through the supported endpoints above. Final PR merges, restarts and
   deployments stay owner-held.

## 7. Blind-review input isolation (issue #316)

A clean checkout and a reproducible diff are not proof that a blind reviewer
stayed blind. Root cause of the repeated invalid rounds: the child's briefing was
free-form text the parent composed from its ORIGINAL contract; commissioning
never consulted the parent's EFFECTIVE contract (amendments, administrative
clarifications included), never inspected the input the child would receive, and
report settlement (`delivered`/`done`, disposition `acted`) was the only
lifecycle fact — so a settled report read as independent coverage.

`POST /api/dispatch` with `deliverable: "review"` now carries:

- `review_role`: `"blind"` (isolated input) or `"claims"` (a reviewer that
  legitimately needs claims, a separate contract). Omitted: a lane titled
  `blind` is blind, anything else stays unclassified and untouched (historical
  bindings unchanged).
- `input_package`: `{base_sha, target_sha, diff?: {text, sha256?},
  files?: [{path, content, sha256?, blob_sha?}]}`. Validated BEFORE any job row,
  worktree or reviewer exists. Refused with `422 blind_input_refused`, the
  exhaustive violations (never the private text) and a correction path when it
  names private job material (`_bmad-output/**`, `docs/issues/**`,
  `investigations/**`, `.gru-command/{jobs,reports,reviews,artifacts,journal}/**`,
  plus anything the parent excludes), carries task-spec / prior-assessment /
  deferred-work / triage text in a document-like file (extensionless or
  `.md`/`.markdown`/`.txt`/`.rst`/`.adoc`), or embedded in a larger such document
  (structure-anchored). Other file types are not content-scanned: they are
  judged by path only, and a source line merely mentioning a planning path is
  not exposure. It is also refused when it mismatches its declared digests or git
  blob ids, or targets another sha. An unfiltered diff is judged per file section
  (git's C-quoted `diff --git "a/…" "b/…"` headers included, every `./` and empty
  segment normalized, and a document renamed to a source extension still judged by
  its text). A diff the gate cannot read — an empty text, prose, lines before the
  first header, an unreadable header, or any line inside a section outside git's
  own grammar (extended headers, then hunks holding exactly the lines their headers
  count: prose, a `diff --cc` line, a hunk overrun or cut short, a binary patch, a
  rename/copy/`---`/`+++` line naming another path than the header) — is refused
  as `unparsed-diff`: a diff that judged nothing admits nothing (#360). An
  unquoted header naming one path twice is split at its middle, so a path holding
  ` b/` is read whole; a rename header is split only by its own rename lines.
- **Bound to the target (#360).** The review-source preflight (always wired by the
  service) binds the package: it must name the verified target and a base that is
  in the object store and an ancestor of the target; every file must be the target
  tree's own blob at that path; every path its diff names must be one
  `base..target` really changes; and every line a hunk shows must be that file's
  own line where the hunk header says (removals and context at the base, additions
  and context at the target). Anything else is `unbound-package`. Self-consistent
  digests alone bind nothing. With no preflight wired, a blind package is refused
  by name (an embedding may opt out with `allowUnboundBlindPackages`, which only
  test harnesses set). Coverage is admitted under the
  RESOLVED target, so an abbreviated `target_sha` never splits already-owned coverage.
- **Delivered (#360).** The admitted package is the reviewer's input: its briefing
  carries a `BLIND INPUT PACKAGE` block with the exact diff and files, fenced and
  framed as data (a package file path holding a control, format — bidi,
  zero-width — separator, private-use or unassigned character is refused, so
  nothing can escape a fence or disguise its heading). A refusal's text names
  every path as a JSON literal with each line-unsafe character escaped. A
  violation's `where` (and a recorded read's `path`) holds a line-safe path as
  written, and any other path as that literal. A path that itself opens with
  `"` counts as "any other", so a leading quote always marks the escaped form.
  The package bytes are kept (`review.blind-input-package`, written before the
  admission), so a fresh replacement reviewer (provider recovery, a Silas
  re-brief, or a directive whose session cannot resume, including a session
  whose transcript is missing, empty or holds no conversation) gets the
  package block again, once, even when its carried-over prompt already held
  it; a resumed session already holds it. Any review job whose dispatch
  recorded `job.review-source-verified` gets its REVIEW SOURCE block back the
  same way, after checking that the lane can still read the verified target,
  base and input objects (a moved and repaired repository still can). A package that was not kept (one admitted
  before packages were kept), a malformed record or objects the lane cannot read
  are refused by name before the lane is cleared, any session is stopped or
  spawned, or a provider wait is claimed (that wait is cancelled) — never a
  replacement briefed without its input. A git failure is a fault, not a
  refusal: the request or the wait stays for a later pass.
- **No claims (#360).** `required_inputs` (claims inputs) on a blind reviewer are
  refused as `claims-input`; a reviewer that needs them is `review_role: "claims"`.
  A blind reviewer named with `review_delta.prior_findings` (section 8) is
  refused as `prior-findings`: a later blind round gets the delta only.
- **Role-specific host context.** The admitted role decides what GC adds to a
  reviewer's prompt. A blind reviewer gets no Book of Lessons lookup or pointer on
  any path (dispatch, directive, re-brief, provider recovery), and no child
  workers: a new session is spawned without the child-worker tools (a checkpoint
  continuation keeps the tools its session was bound with, and a binding that
  recorded none resumes with none) and a
  `request_child_worker` call from an admitted blind job is refused as
  `parent_not_permitted`, since a child holds neither the package nor the
  isolation rule and its reads are not observed. Every review job's re-brief and
  fresh directive session carries the read-only review orders. Ordinary workers
  and `claims` reviewers keep the lesson references.
- `parent_contract_sha256`: the parent contract hash the package was built
  against. A stale hash answers `409 stale_parent_contract` with the current hash.

The parent's effective rule comes from `blind-isolation:` lines in its briefing
or any still-effective amendment: `exclude <glob>`, `permit <path>` (lifts an
exclusion for versioned `.toml/.json/.yaml/.yml` config only, never private job
material) and `require-package`. A malformed directive fails loud.

A valid package records `review.blind-input-admitted` with the rule digest, the
parent contract version/hash and package provenance (base/target sha, per-file
sha256 and git blob id, diff digest and paths). A refusal records
`review.blind-input-refused`.

**Validity is not settlement.** `GET /api/dispatch/jobs/<id>/blind-coverage`
answers `qualifying | invalidated | unattested | unobserved | not-blind | unclassified`,
derived only from the admission, `review.blind-access-observed` and
`job.blind-access-unobservable` facts (plus, for whether a `qualifying` report
still owns its coverage, the commissioner's release below). The reviewer's session tool results are
scanned at turn settle (grep lines landing in excluded paths — also in the forms
`git grep` prints against a revision and for context lines, where the recorded
path is the repository path, never the revision, and never a line's text where
the line's own delimiters settle the path end; the one shape that keeps a tail
is an extensionless excluded name whose line text holds a dotted token before a
delimiter, which is recorded as written; the `git grep --heading` form is
observed too: a line that is no `path:N:text` or `path:N-text` line of its own
and stands above numbered lines is a heading exactly when the isolation globs
exclude the path it names (a worktree name, a spaced name, a `<rev>:<path>` head
— the globs decide, never the shape of the name, and a heading is a
repository-relative name as git prints it whole, so an absolute, drive-letter or
UNC name is no heading shape, and text before a colon is no revision, so a line
whose text holds a colon is judged as one name, never by what follows it), and
the first numbered line under it adds the equivalent `path:1:text` line,
synthesised from the heading alone because the numbered line only proves content
followed it, so the record names the heading's repository path; that attribution
ends at a blank line, at `--`, at any non-numbered line or at the next heading,
and a numbered line never replaces a heading in force; a name followed by
numbered-looking text is conservatively read as access (fail-closed), so a name
whose first component begins with digits is judged by the globs like any other; a
`git grep` run without `-n` (`path:text`), a `Binary file … matches` line and
`--color=always` output are not observed; a worktree context line is read by
its own path region, so a quoted `name:N:` in its text is not recorded, and the
spaced-path rule reads a spaced capture only where the line itself ended no
earlier — paged reads returning
history-bearing text, and any file-content tool call — pi `read`/`edit`,
Claude `Read`/`Edit`/`MultiEdit`/`NotebookRead`/`NotebookEdit`, and a content
search (pi `grep`, Claude `Grep`) — whose result returned, even empty or binary,
for a path that is excluded, however its bytes look. A call is judged by the path
it names: an absolute path inside the job's lane by its repository path, one
outside the checkout as outside the package, and the repository root itself as no
file. A path inside the checkout is access exactly when it matches an excluded
glob; a directory that matches none (the usual case — `docs/issues` does not match
`docs/issues/**`) leaves the search judged by the paths and text its output shows,
as every listing (`Glob`, `find`, `ls`) is). A settled session whose
transcript cannot be read at all (absent, unreadable or over the size bound)
records `job.blind-access-unobservable` once while it stands — never an empty,
clean-reading observation — and its coverage is `unobserved`, not qualifying,
until a LATER scan of that same session reads it; another session's read, an
earlier read or an operator post never supersede it. A turn with no transcript
at all has nothing a later scan could read, so its job stays `unobserved`: what
that turn read is unknown, whatever came after (#360). And
`POST /api/dispatch/blind-access {job_id, tool_results:[{tool_name?, text}]}`
records a LATER read. Any prohibited observation makes the coverage
`invalidated`; the report, its findings, its status and its disposition are left
exactly as recorded (no replay, no debt revival and no binning or revival of a
terminal report). A blind commission for a target whose blind coverage is
already `qualifying` under the same parent answers `409 blind_coverage_owned`
naming the job to reuse (or `409 blind_coverage_unreadable` naming a sibling
whose recorded blind-access facts cannot be counted — repair them in the ledger
first). A blocked, parked or binned sibling is skipped, and so is a sibling of
another review kind (#703): a blind fix-check of a commit never owns the blind
lens of a full round later earned on that commit, nor the other way round. Two
reviews of one kind keep this rule. A sibling whose review delta record cannot
be read answers `409 blind_coverage_unreadable` too. Any other blind sibling
whose coverage is not `qualifying` (`invalidated`, `unattested` or `unobserved`,
terminal or not, or `qualifying` but released, below) may be replaced: the new
admission lists it in `replaces`, and its report stays exactly as recorded.
Replacing does not stop it: a sibling still running keeps running, and a report
it delivers later is recorded as it is.

**Releasing coverage (#513).** A clean blind reviewer can still deliver a report
that cannot serve as a completed review (its package lacked material its
commission required, and it correctly stopped without reading excluded files).
Dismissing that handback does not change what the reviewer read, so its coverage
stays `qualifying` and a corrected commission of the same target is refused
`409 blind_coverage_owned`. The commissioner releases it explicitly:

    POST /api/dispatch/jobs/<job>/blind-coverage/release
    { "reason": "<1-500 characters>", "by": "gru" }

It appends one `review.blind-coverage-released` event on that job
(`{ reason, by, target_sha, package_sha256 }`, plus `job_token_of: "<job>"` when
a lane made the call with its job token, §11) and changes nothing else: no
access event, no status change, no disposition, no report edit. `reason` is
trimmed before it is checked and kept. Only a blind report whose status is
`delivered` or `done` and whose coverage `state` is `qualifying` is releasable.
Everything else is answered with a named refusal that writes no event:

- `400 invalid_request`: `reason` missing, blank, not a string or over 500
  characters; `by` other than `gru`; or a body that is not a JSON object.
- `404 job_not_found`: no such job.
- `409 blind_coverage_not_blind`: no blind admission, or a role other than
  `blind` (a claims, unclassified or historical review holds no blind coverage).
- `409 blind_coverage_live`: any other status (`dispatched`, `working`,
  `in-review`, `blocked`, `parked`, `binned`, `merged`; the offending one is in
  `job_status`). A `blocked`, `parked` or `binned` reviewer is already skipped by
  the reuse check, so it needs no release; a failed reviewer that is still
  working is parked or binned instead.
- `409 blind_coverage_not_owned`: the state is `invalidated`, `unattested` or
  `unobserved` (named in `coverage_state`); such a report owns nothing, so the
  corrected commission is already admitted.
- `409 blind_coverage_already_released`: released earlier with a different
  reason; the first reason is in `released`.

The same release repeated (the reason compared after trimming) answers `200`
with the existing event and `idempotent: true`, whatever the job's status or
state has become since, and appends nothing. A success answers `200`
`{ job_id, idempotent, event: { seq, ts, kind, payload }, coverage }`.

Readback (`GET /api/dispatch/jobs/<job>/blind-coverage`, and the `coverage` in
the answer above) gains `released`: `null`, or `{ by, reason, at, event_seq }`.
`state` is exactly what the admission and the observed access say; a release
never rewrites it. `qualifying` is `state === "qualifying"` and not released,
and a release adds the reason `coverage released by gru: <reason>`. A release is
permanent: a released job that is later re-opened by a directive and delivers
again is still released, and a later prohibited read still moves `state` to
`invalidated` while `released` stays. With the release in place the reuse check
no longer refuses on that sibling and lists it in `replaces` (a `blocked`,
`parked` or `binned` sibling is skipped before its coverage is read, released or
not, and is never listed); a live, unreleased `qualifying` sibling still refuses,
so such a reviewer is never duplicated, and the replacement owns the coverage from
its own admission on, however its handback is later dispositioned. A release record that cannot be read fails loud
by name (the job's readback errors, and a commission with it as a sibling is
answered `409 blind_coverage_unreadable` whose correction names the
`review.blind-coverage-released` event to repair) instead of reading as not
released.

## 8. Incremental review rounds (issues #636, #634)

The first round of a development-review lens reviews the whole change. A later
round of a lens whose earlier review counted is incremental: the commissioner's
`POST /api/dispatch` (review jobs only) adds

```json
"review_delta": {
  "round": 2,
  "last_reviewed_sha": "<the head this lens last reviewed with counted coverage>",
  "prior_findings": [
    { "id": "R1-E1", "anchor": "src/limit.ts:12-14", "class": "behaviour", "claim": "the limit is off by one" },
    { "id": "R1-V2", "anchor": "record:pr-body", "class": "evidence", "claim": "the body counts 3 tests; 4 ran" }
  ]
}
```

- `kind` is `round` (the default: a full round) or `fix-check` (a focused
  check of one fix commit, which alone may carry `outside_reviewed`; §13).
- `round` is an integer from 2 to 1000; `last_reviewed_sha` an exact commit id.
  `target_base` must name the same commit, or be omitted (the service then uses
  `last_reviewed_sha`), so the REVIEW SOURCE range is the delta.
- `prior_findings` is optional: absent or `[]` is none, else at most 64
  findings with unique ids (letters, digits, `.`, `_`, `-`; at most 64
  characters). When more qualify, review the whole change as a first round
  rather than drop any.
- `anchor` is a repo-relative `path`, `path:line` or `path:line-line` inside
  the repository (at most 512 characters; lines are positive integers and any
  other `:` suffix is refused), or `record:pr-body`, `record:spec` or
  `record:triage-log` for an evidence finding about a record outside the tree.
  `claim` is one line of at most 500 characters; `class` is `behaviour` (the
  code does the wrong thing), `evidence` (the record does not match the code:
  counts, cited names, docs) or `process` (scope or manifest hygiene). No field
  holds a control, separator or other line-unsafe character, and unknown fields
  are refused.

Refusals come before any job row, worktree or reviewer exists:

- `400 review_delta_invalid` (`retry_authorized: false`): a malformed delta; a
  non-review job; nothing new since the last reviewed head (the target is that
  head or an earlier one — checked before the review-source preflight, so it is
  never reported as a package repair; when a fix-check of the job was delivered
  on that head, the answer also names the full-round head that check stood on,
  from which a full round earned on the head starts, #703); a `target_base` that is not
  `last_reviewed_sha`; a new head that does not descend from it (a rebase has no
  delta: review it as a first round); a delta that changes more than 500 files
  (review it as a first round); or a blind `input_package` whose `base_sha` is
  newer than `last_reviewed_sha` (it would cover less than the delta).
- `422 review_source_unavailable`: a last reviewed head the selected object
  store lacks.
- `422 blind_input_refused`, violation `prior-findings`: a blind reviewer with
  `prior_findings`.
- `503 review_source_unwired`: the embedding wired no review-source preflight,
  so no delta (and no `target_base`, `required_inputs`, `source_package` or blind
  package) can be proven.

The service reads the delta from git (`git diff --name-only --no-renames
<last>..<target>` in the verified object store, with every git setting that
could drop or rewrite an entry pinned to git's default: a moved submodule
pointer is listed whatever `diff.ignoreSubmodules` or a `.gitmodules`
`ignore` says; see `reviewDiffArgv` in `src/git-env.ts`), records it as
`job.review-delta-bound` (before `job.review-source-verified`), and briefs the
reviewer with a `REVIEW DELTA` block: the last reviewed head, the new head, the
delta range, exactly the files the delta changes, and — claims lenses only —
each prior finding with its id, class and anchor (marked changed in the delta,
outside it and still in scope, or a record outside the tree) and the two
questions it must answer: is it addressed at the new head, and did the surface
it touched regress. Every listed file gets a full read, and callers, consumers
and tests of anything the delta changes stay in scope; only code unrelated to
the delta may rely on the last review. A blind reviewer's block states its scope
only (the delta and what it reaches), since it never saw an earlier review.

The blind lens is commissioned with `review_role: "blind"` and never receives
`prior_findings`: blind isolation forbids handing it a prior assessment. The
surfaces it flagged in earlier rounds are re-checked instead by the claims
lenses. In a full round their `prior_findings` carry every open or fixed
finding from every lens, the blind lens's included. In a fix-check (§13) each
claims lens carries only the findings it raised that the fix answers, and the
blind lens's findings go to the verification lens. That is the accepted design:
the blind lens reviews the delta fresh, and the claims lenses keep its earlier
findings in sight.

A fresh session on the same lane (provider recovery, a re-brief or a
directive that cannot resume) gets the same block back from the record. The
readback checks only the record's structure, never the current admission
limits, so a later change to a bound cannot strand an admitted round. A
malformed record, or a delta record with no matching `job.review-source-verified`
(a crash between the two writes), is refused by name before any effect.

## 9. Coverage carry (issue #644)

A head can move without changing anything a reviewer would judge: a
documentation correction, or a merge of the base branch that leaves the change
alone. The service can prove that, and the last counted review then covers the
new head, for independent review only. It is on by default; a repository opts
out in its manifest. This relaxes a review gate, so every doubt answers "not
carried".

**What it is for, and what it is not.** The carry spares an honest worker from
judging "did anything reviewable move?". It is not a defence against a worker
that rewrites the repository's git directory: such a worker could as easily skip
its review round. **Not covered**, for example: a forged
`refs/remotes/origin/<branch>` tracking ref (it is a local ref, and the service
does not ask the remote), the shared `config` (say `remote.origin.url` pointed
elsewhere), forged objects written into the object store, a patched
commit-graph (git's cache of parents, which the service reads as git does), and
a base branch force-moved on the remote. CI and the native Perkins review still
judge the exact final head.

**A range is judged by its two trees**, not by the commits between them. A code
commit followed by its revert and a documentation commit carries as
documentation; a base merge that also merged a foreign branch whose changes net
to nothing carries as a base integration. When the pull request is merged
without squashing, those intermediate commits enter the base branch's history
unreviewed, though the tree they leave is the reviewed one.

`POST /api/dispatch/jobs/<job_id>/coverage-carry` (board bearer):

```json
{ "last_reviewed_sha": "<head with counted coverage>", "target_sha": "<new head>",
  "base_sha": "<the base commit merged in; only for a base merge>" }
```

It answers `200` with `{ "carried": true, "class", "receipt", "source_kind" }` or
`{ "carried": false, "reason" }`. "Not carried" is an ordinary answer: run the
review round. `receipt` is the carried record's event sequence number.
`source_kind` (#703), recorded on the receipt too, is the kind of review
`last_reviewed_sha` had when the receipt was written: `round` (a round head,
§13), `fix-check` (a fix-check was delivered there) or `partial-round` (only a
round thinner than the one before it); a receipt written before #703 answers
`unknown`. Other
statuses: `400 invalid_request` (each id must be an exact commit id of 7-64 hex
characters; unknown fields are refused), `404 job_not_found`, `409 job_terminal`,
and `409 report_job` for a `review`, `investigation` or `artifact` job (ask on
the job whose change was reviewed).

The service decides from the repository the job's lane branched in and from its
own ledger; nothing the caller says about the content is used. Its git reads
see the commits as they are (`git --no-replace-objects`, no grafts,
`--ignore-submodules=none`, repository-routing variables removed), fetch nothing
(`GIT_NO_LAZY_FETCH`, every transport closed: a partial clone's missing object
fails the read), and share one deadline of 5 seconds (`deadline_exceeded`), each
call cut off at what is left of it and its output at 4 MiB. The loops over the
changed paths (reading the diff, matching the globs) check the same deadline:
the whole judgement runs on the service's event loop.

**Repeated questions.** A question identical to one refused in the last 3
minutes (same job, lane and ids as sent) is refused again from memory, with no
git call and no ledger read beyond the job and lane lookup every request makes,
while the lane branch's loose ref still names the commit it named then (a
packed ref is never remembered). `last_not_reviewed` is not remembered, since a
review delivered later lifts it. A carried answer is never remembered. When a
job's questions have run for more than one second in total inside the last
minute, its next questions are refused before any git call until enough of
them have left that minute (`cooling_down`). Once a job has 20 recorded
answers (carried or not) in the last hour, its questions are refused before
any git call (`answer_budget_spent`). A remembered refusal can only be stale
towards "review it again". Every minion shares the service token, so one job
can put another into cool-down or spend its answers by asking on its id; that
costs the other job a review round and nothing else.

**Both classes need all of these** (reason code when one fails):

- the job has a job lane (`lane_unavailable`) whose repository can be read
  (`repository_unavailable`) and is not shallow (`shallow_repository`: a
  shallow history hides parents, so it proves no ancestry);
- both commits are in that object store (`last_reviewed_unknown`,
  `target_unknown`; a branch spelled like an id does not count) and they differ
  (`same_head`);
- **`last_reviewed_sha` is the `target_sha` of a review job this job
  commissioned** (read by `parent_job_id`; the full id exactly, never a
  prefix, which git would resolve as a branch first) that delivered (status `delivered`,
  or `done` with a `job.delivered` receipt) and, if it was admitted as a blind
  review, whose blind coverage still qualifies: not released by the
  commissioner, not invalidated by observed access, attested and observed
  (`last_not_reviewed`). So a carry never starts from a head that was itself
  only carried, nor from a commit no such review delivered on. The service
  does not know which lenses counted at that head: the workflow rule below
  does;
- **`target_sha` is the current head of the lane's branch**
  (`target_not_lane_head`), so another job's commits cannot be carried onto
  this one. These two ties are checked on every question: a stored receipt is
  re-issued only while they hold;
- `last_reviewed_sha` is an ancestor of `target_sha` (`not_ancestor`: a rebase
  never carries);
- the files `last_reviewed_sha..target_sha` changes can be read
  (`delta_unreadable`, `delta_record_unreadable`) and number at most 500
  (`delta_too_large`, also for a diff past the 4 MiB read). A rename is read as
  a deletion and an addition, each judged by its own path;
- no changed path is longer than 4096 bytes (`path_too_long`), refused before
  any glob sees it;
- none is under `.gru-command/`, in any letter case (`gru_command_changed`);
- the job lane recorded its base at creation (`lane_base_unrecorded`): the
  event `worktree.base-branch-recorded`, written only when the base was a
  verified origin fetch ([WORKTREES.md](WORKTREES.md#5a-base-provenance-owner-incident-2026-09-23)).
  Lanes created before this release, local-fallback lanes and adopted creation
  receipts have none, so they carry nothing;
- **the manifest as it stood at that recorded base commit** can be read
  (`manifest_unreadable`: not a valid manifest, larger than 1 MiB, a symlink, or
  the folder or file spelled in another letter case) and does not set
  `[review] carry = false` (`disabled`). A change therefore never brings its own
  exemption, and **a rule changed on the base branch applies to lanes cut after
  it**.

**Class `documentation`** (tried first):

- no changed path has a segment that starts with a dot (`hidden_path`):
  dotfiles and hidden folders such as `.claude/` or `.github/` are
  configuration, whatever their extension;
- no changed file is in the instruction-file family (`instruction_file`): a
  name that is, or starts with, `AGENTS.`, `CLAUDE.`, `GEMINI.`, `WARP.` or
  `QWEN.` (so `AGENTS.md`, `AGENTS.override.md`, `CLAUDE.local.md`,
  `GEMINI.md`, `WARP.md`, `QWEN.md`), or is
  `SKILL.md` or `CONTRIBUTING.md`, at any depth and whatever `[review] docs`
  says. Names are compared after Unicode compatibility normalisation and full
  case folding, so `agents.md` and `AGENTſ.md` (a long s, which a
  case-folding volume opens as `AGENTS.md`) count too. The runtimes GC hosts
  load these files as instructions or skills, and native review reads every
  `<dir>/AGENTS.md` above a changed file, and the root's `CONTRIBUTING.md`, as
  the project's conventions. **What the rule does not catch:** a Markdown file
  that an instruction file imports by path, or names as a prompt, carries as
  documentation when the globs name it. The final native Perkins review still
  reads every changed file;
- every changed path matches the repository's documentation paths
  (`not_documentation`). Without `[review] docs` they are prose and pictures in
  the conventional places: under `docs/`, files ending `.md`, `.markdown`,
  `.rst`, `.adoc`, `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp`; and at the root
  exactly `README`, `README.md`, `README.rst`, `README.txt`, `CHANGELOG` and
  `CHANGELOG.md`. Not the whole folder (`docs/` holds builds, scripts and
  requirement lists), not SVG, not MDX (its imports and exports run in the docs
  build), not Markdown outside `docs/` (where prompts and role files often
  live; inside `docs/` the default cannot tell them apart), and not a licence
  or notice (a legal change keeps its review). **The default assumes files
  under `docs/` and the README are not built, published or executed.** A
  repository with a docs site that executes Markdown, with doctests that
  include the README, or with install commands in its docs narrows `docs` or
  sets `docs = []`, which turns the class off (`documentation_off`). The globs
  are the whole of the rule: the file-type checks below are a backstop and
  never make a folder glob such as `docs/**` safe;
- every changed entry is a regular, non-executable file on both sides
  (`not_a_plain_file`: a symlink, a submodule, an executable bit or a change of
  type);
- the range holds no merge commit (`merge_in_range`). A merge can drop the other
  side's work while changing no file between the two heads (`git merge -s ours`
  of the base branch leaves the tree identical, and the pull request then
  reverts the base), so a merge is only ever judged as a base integration.

**Class `base-integration`** (only with `base_sha`; its reason is then the
answer when documentation did not apply):

- `base_sha` is in the store (`base_unknown`) and is an ancestor of the target
  (`base_not_in_target`);
- the recorded base branch's `refs/remotes/origin/<branch>` resolves
  (`base_branch_unresolved`), and `base_sha` is reachable from it
  (`base_not_on_base_branch`). `jobs.base_branch` and `origin/HEAD` never stand
  in. A pull request aimed at another branch merges commits the recorded branch
  cannot reach, so it gets a review round;
- with `m1` the merge base of `last_reviewed_sha` and `base_sha`, and `m2` that
  of `target_sha` and `base_sha` (exactly one each, `merge_base_ambiguous`), the
  paths changed in `m1..last_reviewed_sha` and in `m2..target_sha` are the same
  set (`change_paths_differ`), and each has the same tree entry at both heads:
  object, mode and kind (`change_files_differ`);
- `base_sha` is the newest base-branch commit the target holds, that is, the
  merge base of the target and the base branch (`newer_base_in_target`).
  Otherwise a later base commit merged with `-s ours` goes unexamined while the
  pull request reverts it;
- the base's own movement `m1..base_sha` touches none of the change's paths
  (`base_changed_change_files`). A merge that keeps the change's copy of a file
  the base also edited leaves the file identical at both heads, and the change
  now undoes the base's edit.

Together these mean the change against its new base is the change that was
reviewed against its old one, entry for entry, and every other file is the base
branch's own. What the base brought in was not reviewed together with the change
and can interact with it.

**Record.** A carried answer appends one `job.review-coverage-carried` with both
heads, the class, the changed paths (all counted, with a SHA-256 of the whole
list; listed in order up to 50 paths and 4 KiB), `base_sha` and `base_branch`
when used, the blob of the manifest that was read (`null` when there was none)
and `lane_base_sha`, the recorded base whose rules were read. Asking again for
the same two heads returns the same receipt and writes nothing, while the
job's ties still hold (a qualifying review at the last head; the target is
still the lane's head) and the lane's recorded base is still `lane_base_sha`.
When a tie fails, the answer is not carried with that tie's reason; when the
recorded base changed, the pair is judged again under the new rules. Either
way the old record stands. A refusal is
recorded as `job.review-coverage-not-carried` with both heads and the reason,
once per pair and reason, and only once both heads resolved to commits of the
lane's repository. A refusal before that (no job lane, an unreadable or
shallow repository, an unknown head, `cooling_down`, a deadline reached before
both resolved, `answer_budget_spent`) is answered and not recorded. So a
caller retrying the same question, or sending ids that name no commit, does
not grow the ledger, and a job adds at most 20 records an hour, each a few KiB
at most ([LEDGER.md](LEDGER.md)).

**What it does not do.** The service records the proof; no service step
enforces review coverage. The shipped gc-build guidance
([GC-WORKFLOWS.md](GC-WORKFLOWS.md)) asks before a later round and keeps these
rules: a carry covers only the lenses whose counted coverage is at the head it
starts from; it is never used for the first round, never replaces a lens that
failed or has no counted coverage, never replaces verification of the new head
(CI, or the local full run where the repository uses one) or the final native
Perkins review, which still judge the exact final head; and it is not asked for
commits that fix a `behaviour` or `process` finding.

**Opting out** ([WORKTREES.md](WORKTREES.md#1-bootstrap-manifest-18a)):

```toml
[review]
carry = false            # every head move is reviewed again
# docs = ["handbook/**"] # or only change what counts as documentation ([] = none)
```

## 10. Asynchronous review requests (issue #678)

`POST /api/dispatch` waits, by default, until the new job's lane exists and its
minion is spawned: the disk floor, the worktree and its setup, the worker gate
and the shared worker pool (`[concurrency] max_workers`) all come first. A lane
that holds a worker slot and commissions several reviewers can time out at the
client before any of them starts, with the job rows on the record and no
receipt. A review dispatch that carries a `request_id` is answered at
acceptance instead.

**Request.** The ordinary review dispatch body (`deliverable: "review"`) plus
`request_id`, a record id the caller picks (at most 128 characters), one per
review. On any other deliverable, blank, or not a safe record id, it is a
`400`. Every check that runs before a job row
exists runs as before and answers at once — target, review source (§7, §8),
PR-body evidence, blind input isolation (§7) — so a refusal still creates
nothing. The job is then created with `{request_id, payload_sha256}` on its
`job.created` event, in the same transaction (the SHA-256 of the request body
as canonical JSON, keys sorted). The answer is `202` with the readback below and
`readback: "/api/dispatch/jobs/<job>/review-request"`; the lane, the worker gate
and the spawn continue on the unchanged dispatch path.

**The same request again.** A request whose job already exists is never
dispatched a second time:

| Request | Answer |
| --- | --- |
| same `job_id`, `request_id` and body (key order does not matter) | `200`, `replayed: true`, the current readback; no second reviewer |
| same `job_id` and `request_id`, another body | `409 review_request_conflict`, with `readback` and the current `state`: the review exists, so the caller reads it back instead of making another |
| same `job_id`, another `request_id` | `409 review_request_conflict`, with that job's `readback` and `state` |
| another `job_id`, a `request_id` that already names a job | `409 review_request_conflict`, with the named job's `readback` and `state` |
| an existing job dispatched without a `request_id` | `409 review_request_conflict` |

A conflict writes nothing and carries `retry_authorized: false`. Two calls of
one request at the same moment end with one job: the call that finds the job
taken answers with the other call's record.

**Readback.** `GET /api/dispatch/jobs/<job>/review-request` (`404 job_not_found`,
or `404 review_request_not_found` for a job dispatched without a request id):

| `state` | Meaning |
| --- | --- |
| `accepted` | on the record; its lane is being prepared, or its reviewer is starting in a granted slot |
| `queued` | waiting at the disk floor, the worker gate or the worker pool, until the pool grants it a slot; `queue` names the gate, the reason, since when it waits there, and the pool (`capacity`, `occupied`, `queued`) |
| `admitted` | a reviewer started (`admission.agent_id`, from its spawn receipt; null for one a later directive started) and no counted delivery yet |
| `delivered` | a delivery GC counts (`delivery`): the job is `delivered`, or `done` with its delivery — the same rule the coverage carry (§9) uses |
| `stopped` | the job is blocked or parked, or neither a dispatch in this service nor a reviewer holds it (for example a restart interrupted it; the boot pass then blocks a `working` one as an interrupted dispatch). It may still be resumed: never replace it with a duplicate — operations resumes or bins it, unless the owner holds it |
| `failed` | the job finished (binned, done, merged) without a delivery that counts: the lane that commissioned it makes a new request with a new job id; operations never does |

For `stopped` and `failed`, `reason` names the job's status and the newer of
its last note and its last reviewer error, labelled as such. `stage` is the
step the service holds the request at (`preparing-lane`, `disk-floor`,
`worker-pacing`, `worker-slot`, `starting-reviewer`), or null once a reviewer
exists. `counts_as_coverage` is true only for `delivered`, and for a blind
lens only while `GET /api/dispatch/jobs/<job>/blind-coverage` qualifies (§7);
`coverage_reason` says why. A queued, stopped, failed or missing review never
counts, nor does a delivery the job was re-opened, blocked or binned past.
The readback carries no package content, briefing or report.

A failure once the call recorded its request — a synchronous one in the step
of acceptance, or a record write just before it — is answered `202` with the
readback, never an error for a job that exists: a failure after acceptance
blocks the job and it reads `stopped`. The one check that runs only once the
lane exists — that the lane can read the review's object store (§8) — fails
this way too: the job is blocked with `dispatch failed: …`, operations bins
it, and the lane replaces the `failed` request. A delivered blind lens whose
coverage does not qualify is replaced under the blind-coverage rules (§7).

**What it does not change.** Without `request_id` a dispatch is answered as
before. Slot counts and admission order are unchanged: a queued request waits
FIFO like any lane, and is not refused because the pool is full — a lane that
ends its turn frees its own slot while its requests stay queued. A lane
authenticates with its job token (§11); Gru, Silas and the owner keep the
instance `[auth]` token.

## 11. Job tokens (issue #678)

A worker commissions and reads back the reviews of its own job with a token
bound to that job, never with the instance `[auth]` token.

**Where it comes from.** GC mints one token per job and puts it in the
environment of every session it spawns in that job's own lane, as
`GRU_JOB_TOKEN`, in the same places as the lane's provenance
([WORKTREES.md §3a](WORKTREES.md#3a-lane-provenance-486)): on claude-code the
CLI's environment, on Pi every command of its `bash` tool. Every process the
session starts inherits it. A child-worker lane, a Perkins review-round lane,
the lane of a commissioned review (a job with a parent, which commissions
nothing), an isolated review session and a session outside a lane get none. A token the
service itself inherited (a service started from inside a lane) never reaches
a session. Both adapters refuse a token for another job's lane.

**How it is checked.** The token is an HMAC of the job id under a key drawn at
random when the service boots and held only in memory; it is not derived from
the instance token, and nothing per job is stored. Every session of one job in
one boot (later turns, a re-briefed or fresh minion on the same lane) carries
the same token. A restart draws a new key: every older token then answers
`401 job_token_invalid`, and the lane's next session carries the current one.
Once the job is terminal (`merged`, `done`, `binned`) its token answers
`403 job_token_expired`.

**What it may call.** Only a lane's review workflow and its plan report, and only for its own job:

| Route | Accepted when |
| --- | --- |
| `POST /api/dispatch` | `deliverable: "review"`, `parent_job_id` is the token's job, `commissioner` and `by` (when given) are the token's job, and `job_id` does not name an existing job that is not one of its reviews |
| `GET /api/dispatch/jobs/<job>/review-request` | the job is a review whose parent is the token's job |
| `GET /api/dispatch/jobs/<job>/blind-coverage` | the same |
| `POST /api/jobs/<job>/disposition` | the token's job commissioned the report (its parent and its commissioner); `by` and `directive_job_id`, when given, are the token's job, and the disposition is recorded as by the token's job |
| `POST /api/dispatch/jobs/<job>/blind-coverage/release` | the token's job commissioned the report; the release rules (§7) are unchanged, and the event also records `job_token_of`, the token's job, so the audit tells a lane's release from Gru's |
| `GET /api/dispatch/jobs/<job>/contract` | the job is the token's job |
| `POST /api/dispatch/jobs/<job>/coverage-carry` | the same |
| `POST /api/dispatch/jobs/<job>/wait` | the same, and every review it names is one the token's job commissioned (§12) |
| `GET /api/dispatch/jobs/<job>/review-rounds` | the same (#703: the lane reads it to confirm final-head coverage) |
| `POST /api/jobs/<job>/plan-conflict` | the job is the token's job: a heist's report that its plan can't be built as written (#693 phase 6, [PLAN-ROOM.md](PLAN-ROOM.md#when-the-work-and-the-plan-disagree)) |
| `POST /api/test-checklist/evidence` | `job_id` is the token's job, with its lane token (#746, "Game test checklist and game lens pack") |
| `GET /api/test-checklist/jobs/<job>` | the job is the token's job: its live game test checklist, read-only (#749 review) |

Any other job is refused `403 job_token_scope_refused` (with `job_id`, `detail`
and `retry_authorized: false`) before anything is written. A review-request
conflict (§10) names the existing review (its job id, request id, `readback`
and `state`) only when that review is the token's job's own; otherwise it says
only that the id is taken. Any other route, on any server of the
service (the board and static files included), is refused
`403 job_token_route_refused` before any handler sees the request. A job token
never falls through to instance authority. An instance token that happens to
look like a job token is still the instance token. Refusals are logged with
the job and the path, never the token. `/health` stays a liveness answer for
any caller: a job token gets the public shape.

**Never printed.** Logs, events, prompts and the board carry the job a token
belongs to, never the token. The credential redaction that GC applies to what
it publishes or hands on also masks a bare job token (`gcjob.<job>.<mac>`).

**Stated limit.** A worker runs as the owner's OS user and could read the
instance token from the config file. A job token guards against mistakes, such
as a lane acting on another job's reviews. It does not guard against a hostile
worker. The prompts pass the token to `curl` in a header argument, as they
did the instance token, so another account on the same machine could see it
with `ps` while the call runs.

## 12. Waiting for reviews and CI (issue #704)

A lane that has commissioned its reviewers, or published a head for CI, waits
with one call instead of sleeping and reading back in a loop of its own:

```
POST /api/dispatch/jobs/<its job>/wait
{ "reviews": ["<review job id>", …], "ci_sha": "<full head sha>", "ci_after_seq": 1234, "wait_s": 540 }
```

At least one of `reviews` (at most 16 review jobs, each one the lane
commissioned with a `request_id`, §10) and `ci_sha` (a full 40- or
64-character commit id); `ci_after_seq` (optional, only with `ci_sha`, the
`observed_seq` of an earlier answer) waits for a re-run on the same head (below);
`wait_s` is a whole number of seconds from 1 to 540, default 100. Any other field, or a malformed one, is `400 invalid_request` with
a correction. The call takes the lane's own job token only (§11): the instance
token is refused `403 review_wait_job_token_only`, another job's token or a
review another job commissioned `403 job_token_scope_refused`, and a review
dispatched without a request id `404 review_request_not_found`. A record the
wait cannot read (a named review that can no longer be read back, a malformed
readback) answers at once `500 review_wait_failed`, naming it, and ends the
wait; nothing is left waiting.

**When it answers.** At once when what it names has already settled, and
otherwise as soon as it does:

| `outcome` | When | What the lane does next |
| --- | --- | --- |
| `settled` | every named review is `delivered` (§10) and the CI on `ci_sha` passed | a row with `counts_as_coverage: false` is still uncovered until it is replaced under the blind rules; a row with `replaced_by` set is not uncovered: that review replaced it, and it is the one to wait for (§13) |
| `review_failed` | a named review is `failed` | its part is uncovered: it replaces it with a new request and a new job id, then waits naming the new id in its place and every other review not yet delivered |
| `review_stopped` | a named review is `stopped` and GC does not resume it by itself (below) — blocked by a crash or a failed dispatch, parked, or never started because a restart interrupted it — or GC has checked it 30 minutes or more after it was due and not resumed it (`resume.overdue`) | its part is uncovered and may not be replaced: it reports it and ends its turn, and never names it in another wait, which would answer at once |
| `ci_failed` | the CI on `ci_sha` failed | it fixes it and waits on the new head, or after a re-run on the same head waits with `ci_after_seq` set to the answer's `ci.observed_seq` |
| `limit` | `wait_s` seconds passed first | it calls again with the same body |
| `service_stopping` | the service is stopping (below) | it calls again with the same body once its turn resumes |

A wait covers only the reviews it names. **A stop GC resumes by itself keeps
the wait open.** A reviewer stopped by its provider's usage limit is `blocked`,
and the provider-recovery sensor later resumes the same review job
(`src/provider-recovery/resume.ts`). The wait goes on for such a review, by the rules that
resumption uses: the job is blocked by its reviewer's own failing turn, no
directive recovery hold stands, and an open provider wait names the job. Its
row then carries `resume`: `{ "by": "provider-limit", "state": "waiting" |
"resuming", "retry_at", "overdue" }`, `retry_at` being when GC next checks
whether the limit lifted (the later of the route's next check and its
suspension), and a `limit` answer says so. A stop is `overdue: true`, and
answers `review_stopped`, once the provider-recovery sensor has itself checked
30 minutes or more after `retry_at` (or, once `resuming`, after the limit
lifted) and it is still not resumed, so a lane never waits on a provider wait
the sensor holds without moving it. The sensor says when its last pass
started, and after a restart or a sleep it has made none until its first, so a
stop it is about to resume keeps waiting however late the clock says it is. The dispatch can record the block a
moment before the sensor records its wait; while the reviewer's last
supervision stop is a provider usage limit (`quota_wall`) and provider recovery
is on, the row's `resume` is `"deciding"` for at most 60 s after that stop
(`decide_by`), and the wait reads it again then. A provider wait the sensor
cancels, any other block, and a parked job are final: `review_stopped` at once.

The answer (`200`) carries `outcome`, a plain `detail`, `waited_ms`, `wait_s`,
one row per named review — `state`, `counts_as_coverage`, `coverage_reason`,
`replaced_by` (§13), `reason`, `queue` as the readback gives them (§10), and, once delivered,
`report`: the reviewer's `agent_id` and `session_file`, the transcript whose
last message is its report, and `resume` (above) — and `ci`: the head asked
about, its `state` (`green`, `pending`, `failed`, or `not-observed` while the
watch has recorded no CI on that head newer than `ci_after_seq`), the head the
watch last recorded (`observed_sha`), the event that recorded it and when
(`observed_seq`, `observed_at`), the `after_seq` asked for, `unseen` when the
watch knows why it shows no CI (`no-pull-request`: the GitHub watch found no
pull request for the lane's branch, and it reads CI only on one;
`read-failed`: its last read of the merge request failed; `no-newer-result`:
with `after_seq`, what it has on the head is the result recorded there), and
the checks and failures it recorded. A `limit` answer with `unseen` set ends
its `detail` with what the lane does once a full 540 s wait still says so:
publish the head on its pull request, or run the full checks itself if it is
published (`no-pull-request`); run the full checks itself and say why in its
hand-off (`read-failed`: the watch shows nothing until a read succeeds, which
an expired token or a deleted merge request never does without a person); read
the run on the code host itself (`no-newer-result`). A `delivered` review whose blind coverage does
not qualify is settled with `counts_as_coverage: false`.

**CI comes from the pull-request watch.** The wait reads no code host. It
takes CI from what Silas's poll records: `github.branch-state` for a GitHub
pull request, and the head pipeline in `gitlab.mr-observed` for a GitLab merge
request, so it answers within one poll interval (`[silas] poll_interval_ms`,
default 60 s) of CI finishing. The newest of these events decides: a newer
`gitlab.mr-read-failed` withholds the result read before it, as owner
readiness withholds it, until the next successful read. A wait for CI is
refused at once `409 ci_not_watched`, naming why, when the watch does not see
the lane: Silas is off or its poll interval is 0, or the lane has neither a
GitHub pull request (its link, or its branch on a GitHub origin) nor a GitLab
merge request link on the job's record that names the lane's origin remote (the
GitLab poll's own rule, `originMismatch`). The shipped workflow then runs the
repository's full checks as for a head without CI. A GitHub lane without a pull
request is not refused: it is the usual state just after the lane publishes its
head and before the watch's next tick, and the wait then sees the pull request
and its CI. If the watch still finds none, the answer says so (`unseen:
"no-pull-request"`).

**A re-run on the same head.** Both watches record an observation whenever
anything they track changes, not only CI (a pull request's mergeability, its
merge commit, which moves with main, a merge request's mergeability), so an
event newer than `ci_after_seq` can carry the old result. With `ci_after_seq`,
an observation counts only when it is newer than that event and either another
result than the one recorded there (another state or failing set, new links
of its failing checks, or, for a pass, new links of any check) or one after a
run was seen pending on the head since. Other checks finishing after an early
failure leave it the same result. A re-run gets new run links, so one that
ends the way the run before it did is still another result: the GitHub watch
records a failure whose failing checks' links changed, or a pass whose run
links changed, even between two polls, and applies no new signal for it (its failure and green
signals compare the state and the failing set); on GitLab a new pipeline has
a new id, and a retried one is seen while it runs unless it ends within one
poll interval. What the watch could still miss answers `unseen:
"no-newer-result"`. A `ci_after_seq` that is not one of the lane's own CI
observations is `400 invalid_request`.

**How it waits.** One read of the record when the call arrives; after that the
ledger's event bus drives it: a review is read again only when an event names
its job, and CI only changes with the lane's own observation events. At the
limit it reads every named review and the CI once more, so the answer is
current where a change wrote no event (a request reaching the worker-slot
queue); the only other timed read is a provider stop's `decide_by`. An open wait holds an HTTP connection and one timer, and no
worker slot. On both runtimes the lane's command is an open tool call, which
the runtimes report as activity, so supervision never counts the lane as
silent while it waits (SUPERVISION.md). A caller that leaves (its command
was killed at its timeout, or stopped) ends its wait. On Claude Code with
background tasks on (an ordinary turn), a command still running at its timeout
moves to the background instead of being killed: the wait goes on, and its
answer arrives with the background task's notification in the lane's next
turn. The shipped workflow asks for a timeout above `wait_s`, so that happens
only to a call made without one.

**Limits on each runtime.** The default of 100 s fits Claude Code's default
command timeout of two minutes; 540 s fits its longest, 600 s, which the
shipped workflow asks for with the Bash tool's `timeout`. Pi's bash tool has no
default timeout.

**Shutdown and restart.** When the service stops, every open wait answers
`service_stopping` just before the runtime stops the sessions that made them,
and a wait that arrives after that is answered the same way at once. A roll's
drain (FLOW.md) does not end open waits: a lane waiting in its turn is work in
flight, as any lane in the middle of a turn is. The lane's interrupted turn
resumes after the restart with a new job token in its environment, and waits
again; a call with the old token is `401 job_token_invalid` (§11).

## 13. One full review, then a check of only the fixes (issue #703)

A minion's review runs one full round, then checks only the fixes. A review
after the first is one of two kinds, named by `review_delta.kind`:

- `"round"` (the default, and how a delta recorded before kinds existed reads):
  a full round, incremental from the last head the lens covered (§8).
- `"fix-check"`: a focused check of the one commit that fixes a round's
  findings, sent only to the lenses whose findings it answers. A claims lens
  names those findings in `prior_findings`; a blind lens gets the commit and
  nothing else. A commit no lens raised a finding for (a Perkins blocker's
  fix, a CI repair) on a head a full round reviewed is fix-checked by the
  verification lens, which takes the blocker or failed check as its finding,
  and the blind lens. The workflow states these routes; the service cannot
  tell lenses apart.

A fix-check names the files its commit changes outside the change the round
reviewed, each with why it changes no behaviour, the blind lens's included:

```json
"outside_reviewed": [{ "path": "test/limit.test.ts", "reason": "regression test for R1-E1" }]
```

At most 64 entries; each `path` is repo-relative, named once, at most 512
characters; each `reason` is one line of at most 500 characters. A round names
none. Every lens's brief lists the files only, never the reasons, and each
lens judges for itself whether a file changes behaviour: the edge-case lens
gets no claims and the intent lens no author's explanation (owner ruling
2026-10-17). The record and the readback keep the reasons, for the handoff the
owner and Perkins read.

**What the service admits.** Before any job row, a fix-check must:

1. name a `parent_job_id`, the job whose change it checks;
2. start from a head a full round of that job reviewed with coverage that
   still counts (a first round or a `round`; a released or invalidated blind
   report does not count), or from a head a carried receipt (§9) brings such a
   round's coverage to, under the lane base recorded now. A head only a
   fix-check reviewed is refused, and so is one carried from it, so a final
   head is at most one fix commit, plus carries, from a full round. A
   replacement on the same head starts from the same round head and is
   admitted. The service cannot tell which lens a review job is, so it knows
   a full round by its size: a head is a round head when the first or full
   rounds that still count there are at least as many as at the round head
   before it (at least one at the first). One lone round review — a
   replacement, or one lens sent where a check or a full round was due — never
   makes a head a round head. How many lenses the first round needs is the
   commissioner's to send: the service takes that first count as given;
3. check exactly one commit with one parent;
4. for a claims lens, name at least one finding;
5. name in `outside_reviewed` every file the commit changes outside the change
   the round reviewed, and nothing else. That change is what the round head
   changes since its single merge base with `origin/<lane base branch>`. A
   name for a file the commit does not change, or for one inside that change,
   is refused too, and so is a fix-check whose lane has no recorded base or
   whose base branch is not in the repository.

Each refusal is `400 review_delta_invalid` and says a full round is earned.
The service never refuses a full round: it cannot grade findings. The
`job.review-delta-bound` record gains `kind` and, for a fix-check,
`round_head` (the head the full round reviewed), `carry_receipt` (the carried
receipt it stands on, or `null`) and `outside_reviewed`.

**What a fix-check is not.** It covers its one commit for the findings it
answers. The lenses not commissioned for it have not seen that commit. The
review-request readback (§10) says which kind a delivery gives:
`coverage_kind` is `"round"` or `"fix-check"`, `outside_reviewed` lists the
named files, and a delivered fix-check's `coverage_reason` says what it covers.
The workflow counts a head as fix-checked only when at least one claims lens
checked the fix commit and the final head is that commit or one carry from it;
a carry from a fix-checked head keeps the new head fix-checked.

**Ready before the first round.** A first-round review commissioned by a job
is refused `409 review_head_failing` when the newest clean-tree completed run,
on `target_sha`, of one of the repository's standing scopes failed or timed
out. A review is a first round unless it answers one: a fix-check, or a
`review_delta` whose `last_reviewed_sha` is a head one of this job's reviews
was delivered on. Calling a first round round 2 does not pass the gate. A run
that never started because the lane moved (`error` starting `head_changed:`),
that the shutdown ended (`ended_by_shutdown: true` on its record), or whose
lane moved to another commit while it ran (`lane_moved: true`) is no evidence,
on the head and on the merge base alike: the run before it decides. Every
completed run records `lane_moved`: the scheduler reads the lane's HEAD again
when the run ends, the same way as at its start, and the field is `true` when
it differs. A run that rewrote a tracked file (a formatter, a generated file,
a lock file) records `tracked_changed: true` and is still evidence: its
failure counts on the head and on the base. Every reader of a completed run
treats `lane_moved: true` as no evidence for its commit: the ready gate and the
pass that clears a failing standing scope skip it, the recorded evidence given
to Perkins does not bind it, the capture receipt does not promote it to success
(its refusal names `lane_moved: true`), build reuse remembers no build from a
run whose lane moved — nor a build whose lane switched away and back while the
build ran — Silas's follow-through skips it so the run before it decides, and a
moved run neither pays a corrective verification debt nor settles a protected
duty; the job's own registered-scope block counts no moved run either. A record
from before the field existed (no `lane_moved`) reads as before. The answer names the head and, per scope, `scope`,
`run_id`, `exit_code` and `timed_out`; `retry_authorized` is `false`. A later
passing run of the same scope on that head clears it. A dirty-tree run is no
evidence either way. A job's own registered scopes (§2, #665) never block a
review: a job may register one that fails on purpose. With no run recorded the
review is admitted, since the service cannot see runs outside its scheduler.

A head red the way its base is starts its round. The answer also names
`merge_base_sha`, the single merge base of the head and
`origin/<lane base branch>`. When the newest clean completed run of each
failing scope on that commit failed too, the round is admitted and its review
job records `job.review-head-red-on-base`: `target_sha`, `merge_base_sha`,
`base_branch`, and per scope its `head` and `base` runs (`run_id`, `exit_code`,
`timed_out`). A verify run records the lane's HEAD, so a minion shows it by
switching its lane to the merge base (detached, nothing uncommitted), running
the scope and switching back. A scope that passed there, or has no clean run
there, still blocks, and only such scopes are named. When the merge base
cannot be read (no lane, no recorded lane base, the base branch missing, no
single merge base), `merge_base_sha` is `null` and the detail says to report
blocked. GC compares scopes, not causes: a scope that failed on the base
admits a head that fails the same scope, even with another exit code or for
another reason. The record keeps both runs and their exit codes, for Perkins
and the owner to judge.

**A replaced review.** A lens whose report came back unusable (delivered, but
its content missing or unreadable) is replaced on the same head. The
replacement names it in `replaces_review`:
`{ "job_id": "<the review it replaces>", "reason": "<1-500 characters, one line>" }`.
The service admits it only when the named job is a review the same job
commissioned, of the same `target_sha` and the same kind (`round` or
`fix-check`), not this review itself and not replaced already; anything else,
or a malformed field, is `400 review_replacement_invalid`
(`retry_authorized: false`), naming the reason, before any job row. The new
job records `job.review-replaces` (`replaces`, `reason`, `target_sha`, `kind`).
From then on the replaced review no longer counts on its head, so the head needs
one review per lens, not one per job. It stays on record: its report and
findings are kept, its readback says `counts_as_coverage: false`, names the
review that replaced it in `replaced_by` (null for a review none replaced) and
says why in `coverage_reason`, and `review-rounds` lists it under the head's
`replaced` with `replaced_by` and `reason`. A blind lens's replacement is the one
§7 already records (a released or non-qualifying report never counts).

**Reading the effect.** `GET /api/dispatch/jobs/<job>/review-rounds` (the
instance token, or the job's own token, §11) reads the job's review jobs from
the ledger:

```json
{ "job_id": "…", "reviewer_jobs": 4, "rounds": 2, "fix_checks": 1,
  "heads": [{ "sha": "…", "kind": "round", "jobs": ["…", "…"],
              "counted_reviews": 2, "counted_rounds": 2, "rounds_needed": 1,
              "round_head": true, "replaced": [] }, …] }
```

Each reviewed head appears once, in the order its first review was
commissioned. Its kind is `round` when any review on it was a first or full
round, else `fix-check`. `counted_reviews` is how many of its reviews were
delivered and still count. `rounds` and `fix_checks` count the heads of each
kind with at least one counted review; a head with none is listed, never
counted. `reviewer_jobs` counts every review job. A job reviewed before kinds existed
reads as rounds only, so heists before and after compare directly.
`counted_rounds` is how many first or full rounds still count on the head,
`rounds_needed` how many a round head needs there, and `round_head` whether
a fix-check may start from it. A `round` head that is not a round head had a
thinner round than the one before it.

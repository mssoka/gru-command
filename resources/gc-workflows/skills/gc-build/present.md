# Verify and hand off

Assignment {{context.jobId}} in {{context.worktreeRoot}}. Keep private execution
receipts under {{context.artifactRoot}}; publish relevant approved portable
project knowledge under {{context.knowledgeRoot}} through the assigned worktree.

1. Confirm every acceptance/task/edge case is implemented, independently reviewed
   and verified. Run applicable affected regressions and repository lint,
   typecheck and build as local checks. Capture exact commands, exit codes,
   outcomes and full canonical tested commit. Before choosing the full check, read
   the repository's `.gru-command/worktree.toml`; when it sets
   `[gate] full = "local"`, run the declared full verification scope locally as a
   required check even where CI runs, whatever the first case below says. For the
   full check, when publication is authorized, first publish the final head on its
   PR or MR (step 2) so the code host can run its checks. Then:
   - When the code host reports CI checks for the PR or MR head, the CI result on
     the exact final head is the full check. Wait for it with the wait call
     [[gc-resource:skills/gc-build/review.md]] describes, naming the head:
     `{ "ci_sha": "<full final head>", "wait_s": 540 }`. It answers `settled` when
     CI passed; `limit` while it runs: call it again with the same body; and
     `ci_failed` when it failed: fix it and wait on the new head, or, after you
     re-run CI on the same head, wait again adding `"ci_after_seq"` set to the
     answer's `ci.observed_seq`, so the old result is not read again. If a full
     540 s wait with `ci_after_seq` still says `ci.unseen` `no-newer-result`, GC
     has seen only the old result since: read the run on the code host yourself
     and act on what it says. Record the check names, their conclusions, the run
     link and the head SHA as the evidence. Do not also require a local
     full-suite run.
   - When the code host reports no CI for the head, run the repository's full
     checks (its declared full verification scope, where it has one). A wait
     that ends at the full 540 s limit with `ci.state` `not-observed`, no
     `ci.unseen`, and `ci.observed_sha` that head means the code host reports no
     CI for it; so does a wait refused `409 ci_not_watched` (GC cannot see this
     lane's CI): say which in the handoff. A wait whose `ci.unseen` is
     `no-pull-request` means GC found no pull request for the lane's branch, and
     it reads CI only on one: publish the head on its pull request and call it
     again; if it is published and a full 540 s wait still says so, run the full
     checks and say why in the handoff. A full 540 s wait whose `ci.unseen` is
     `read-failed` means GC cannot read the merge request: run the full checks
     and say why in the handoff.

   A red CI result, or a missing one for this head, is never evidence of a pass,
   and an old head's CI never covers a new head. If the head changes, affected
   checks and independent review must cover the new final head. Never claim an
   old-head result covers newly edited executable bytes.

   For independent review only, before commissioning a later round because the
   head changed, ask the service whether coverage carries, as
   [[gc-resource:skills/gc-build/review.md]] describes. Exact final-head coverage
   is met by a full round at the final head, or at an earlier head plus a
   carried receipt from that head to the final one; a head counts only when
   `review-rounds` reads it `"round_head": true`. That is
   one carry spanning from the reviewed head to the final head: carries do not
   chain, and the service refuses to start one from a head no review job of this
   job delivered on. Or it is fix-checked, as review.md describes: a full round
   counted at the head the fix commit sits on (directly, or through one carry);
   a counted fix-check of that commit by at least one claims lens and by every
   lens whose findings it answers, none of which earned a full round; and a
   final head that is the fix commit or is reached from it by one carry. A
   fix-check never stands in for a full round it earned. A commit no reviewer raised a finding for (a
   Perkins blocker's fix, a CI repair) is checked as review.md describes, never
   left unseen. Fix-checked is not a full round: the lenses that raised nothing
   have not seen the fix commit, and a fix commit no claims lens checked is not
   covered at all. A carry is never used for the first round, never replaces a
   lens that failed or has no counted coverage, and never replaces verification
   of the new head (CI, or the local full run where the repository uses one) or
   the final native Perkins review, which still judge the exact final head.
2. Prepare one focused ordinary non-draft PR when publication is authorized.
   Include purpose, scope, requirements traceability, exact reviewed/tested head
   (for a lens counted at an earlier head, the one carry that spans from that
   reviewed head to the final head: its receipt, class and both heads; for
   fix-checked coverage, the fix commit, the lenses that checked it and the
   lenses that did not), the number of full rounds and fix-checks, review
   receipts/dispositions, verification and honest residual limitations.
   Do not enqueue another job, mutate production state, merge or roll out unless
   separately authorized. The owner retains merge/rollout authority.
3. Development review is not native Perkins clearance. Preserve the existing
   native independent-review and exact-final-head Perkins release gates.
   A fallback or development PASS must never be presented as native READY.
4. Give a concise handoff: changed paths, PR/commit, executed checks, the recorded
   risk and review outcome — naming every finding not fixed in this change
   (rejected, owner ruling, owner decision pending, pre-existing or unsettled, or
   a fix-check's low found and left, with its reason) and every corrected spec
   detail with its evidence, and for fix-checked coverage the fix commit, the
   lenses that checked it, the lenses that did not, and each file it changes
   outside the reviewed change with the reason it changes no behaviour. Name a
   standing check that failed on the base too, so the first round started on a
   red head, as pre-existing with both runs. Name every review a replacement
   took the place of (`review-rounds` lists each as replaced), with the review
   that replaced it and why. Do not create a
   documentation-only or run-all-tests completion issue, and do not hide missing
   required work behind a success summary.

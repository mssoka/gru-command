# Game development mode

Game development mode lets Gru Command plan and build a game or 3D project
with the same Plan room, dispatch, worktree and review engine it uses for
software, plus game-specific instructions, configurable task profiles, native
decision boards, a test checklist and a game review lens pack.

It is **explicit per managed repository** and off by default. Software
repositories keep today's prompts, workflow, review lenses and reads. GC
never guesses the mode from an engine file, asset or model name.

- [When to turn it on](#when-to-turn-it-on)
- [A game plan end to end](#a-game-plan-end-to-end)
- [Configuration: what each key does and when it is needed](#configuration-what-each-key-does-and-when-it-is-needed)
- [Task profiles](#task-profiles)
- [Decision boards](#decision-boards)
- [Game test checklist](#game-test-checklist)
- [Game review lenses](#game-review-lenses)
- [Host prerequisites and limits](#host-prerequisites-and-limits)
- [Troubleshooting and validation errors](#troubleshooting-and-validation-errors)
- [Related docs](#related-docs)

## When to turn it on

Turn it on for a repository whose work benefits from game-style planning and
evidence: a game, a 3D/simulation project, or a creative project where design
and look choices need owner review on real frames and where changes need a
project-specific test checklist.

You do **not** need it to plan a game in the Plan room, and native decision
boards are ordinary plan cards available without game mode. What game mode
adds is:

| Area | What game mode changes for the named repositories | What stays the same |
| --- | --- | --- |
| Planning | Margo gets the game planning template (design pillars, player experience, content, art/audio, platform/technical limits, test plan, design-first build waves) | The Plan room, Blueprint shape, question deck, notes, Research, Pictures and decision boards |
| Build work | Game-dev build playbook for minions; every heist runs on a task profile (`designer`, `engineer`, `quick`, or `reviewer` for reviews), whether a plan, Gru or the pipeline dispatched it, and a heist with none is refused; plan/wave/job UI shows `GAME DEV` and the profile | Worktree lanes, briefings, pipeline, verification, PR handoff, `[verify]` scopes |
| Design choices | Designer heists can publish native decision boards (stills/clips, recommendation first, owner pick + one-approval hand-over) | Pictures store/viewer, notes, deck and FOR YOU card patterns |
| Testing | Planned + frozen game test checklist from repo `[[test_check]]` rules and GC generic defaults; bound evidence; owner-only checks and waivers | Existing verify runs, CI observations, captures, PR media publisher |
| Review | Pinned game lens pack selected by mode; `reviewer` task profile (and optional per-lens profiles); checklist gate on READY | Perkins whole-PR review, frozen-diff integrity, round/attempt/convergence rules, software lens pack |

Software repositories take exactly the existing path with no game playbook,
game checklist, game lenses or extra reads.

## A game plan end to end

1. **Plan in the Plan room (`/plan`).** Start a plan for a managed game
   repository, or a new game with no repository yet: pick **No repository
   yet** and tick **This is a game** on New plan (see "A new game with no
   repository yet" below). Margo uses the game planning template to write the Blueprint:
   pillars and player experience, content, art and audio, technical limits
   (engine/platform/determinism/replay/save rules where the project states
   them), and a test plan. She asks decisions in the question deck and can use
   decision boards for taste/design choices. GC sends her the template once
   per session (again after a compaction or in a new session); later turns
   only remind her of it.
2. **Agree the build plan.** In a game repository every build heist carries a
   `profile` (`designer`, `engineer` or `quick`). The waves show each heist's
   profile and the resolved runtime/model; you can override the profile before
   approving. The chosen profile is frozen into the job's briefing and reused
   on resume or retry.
3. **Design/model heist → decision board.** A `designer` heist builds real
   options (stills or short clips, or SVG drawings) and publishes a native
   board on the plan with its job token. The board recommends one option first
   and shows what each option means and gives up. In Plan room or FOR YOU you
   compare options, open pictures large, pin/annotate pictures with notes, or
   **Ask for another take**. The board holds only the heists named in its
   `releases` list; any of them already handed over and not started waits in
   the pipeline under a hold naming the board, so none starts before your
   choice. The job token the heist publishes with keeps it on its own job
   and plan by mistake-proofing; it is not a boundary against a hostile
   worker (ruling #678).
4. **One approval codes.** Pick an option (optionally with a note) and press
   **Approve and build: <the pick>**. GC atomically records the choice and hands
   over the released heists (one handed over before the choice that has not
   started goes again carrying it; one already started keeps its work); the
   choice reaches Blueprint Decisions, the released heists' briefings and the
   repository copy's `## Decisions`, and no other heist counts as changed. A stale card or
   changed plan refuses cleanly; replaying the same request does not hand over
   twice.
5. **Coding heists build and verify.** `engineer`/`quick` heists run in their
   own worktrees. The game playbook tells minions to read the project's
   `AGENTS.md`, project context, GDD and decision log, look at real frames or
   renders before calling visible work done, check target platforms and
   determinism/replay rules where the project states them, and record evidence
   for the test checklist.
6. **Checklist and game review.** At review start GC freezes the checklist
   from the changed files and freezes the game lens pack and lens models.
   Perkins runs the selected game lenses, reads the checklist evidence, and
   refuses `READY TO MERGE` if any required agent check lacks bound passing
   evidence. Owner-only checks wait for you (play, look, listen): tick one
   **Done** once you checked it, or waive it with a reason. The checklist
   appears on the job, FOR YOU and the PR body.
7. **Merge and promote.** As on software repos, the PR and merge/promotion
   follow the repository's branch, CI and merge rules (low-risk auto-merge is
   on by default; `[merge] auto = "off"` turns it off, and `[merge.repos]` can
   set a repository's mode). A required owner check you have not ticked or
   waived holds GC's automatic merge (see "Owner checks and waivers"). In a game repo, the project's
   own `[verify]`/CI/capture commands remain the checks GC runs; GC does not
   bundle an engine or art toolchain.

## Configuration: what each key does and when it is needed

Everything below lives in `~/.gru-command/config.toml` unless noted. GC reads
config at startup; after editing it run `gru restart`. A generated config
includes commented game-mode sections (`[game_dev]` and
`[game_dev.profiles.*]`; `npm run config:generate -- --force` backs up and
preserves active values). The complete schema and validation
messages are in [CONFIG.md](./CONFIG.md).

### 1. Repository list and game mode

```toml
workspace_root = "~/code"
managed_repos = ["my-game", "my-tool"]

[game_dev]
repos = ["my-game"]
```

| Key | Required? | What it does |
| --- | --- | --- |
| `workspace_root` | Always | Directory containing your repositories. |
| `managed_repos` | Always | Exact child directory names GC manages. A repository must be listed here before game mode can name it. |
| `game_dev.repos` | Needed to turn game mode on | Managed repository names that are game-dev repositories. Default `[]` (every repository is software). Unknown names (not in `managed_repos`) or duplicates fail at startup. Never inferred from files/models. |

You only need `[game_dev] repos` when you want the game playbook, game
planning template, heist profiles, game checklist and game review lenses. A
game repository not listed here behaves as a software repository, except one
GC created for a plan you marked a game (below).

#### A new game with no repository yet

New plan shows a **This is a game** switch while **No repository yet** is
picked; it is saved with the plan. A plan with a repository takes its mode
from `[game_dev] repos` alone, so the switch is not shown once you pick one.
A plan marked a game is a game plan from the first message: Margo gets the
game planning template, the Blueprint's heists carry profiles, and the waves
show `GAME DEV` and the profile selectors.

When your first approval creates the repository, GC does not edit
`config.toml`. The approval's words (on the waves, in the plan's notices and
on the board) propose the line to add: `"<name>"` in `repos` under
`[game_dev]`, then a restart. Until you add it, GC still treats that
repository as a game repository because the plan is marked a game: the
plan's repository link carries the flag, so every heist, review, checklist
and PR media step of that repository runs in game mode, after a restart too.
Adding it to `[game_dev] repos` changes nothing you can see, and removing
the plan's flag is not offered.

### 2. Repo manifest: `.gru-command/worktree.toml`

Game repositories put their commands and checks in the tracked worktree
manifest, not in GC's config. The full manifest schema (and older-GC
compatibility rules) is in [WORKTREES.md](./WORKTREES.md). A typical game
manifest uses:

```toml
# Optional one-time setup when a lane is created (e.g. an engine import gate).
[[setup]]
command = "my-engine --headless --import"

# Standing verification scopes, run by GC verification.
[verify]
full = "my-engine --headless --import && my-engine --headless --run-tests"

# Optional PR media capture (used by 'capture' checklist evidence and PR media).
[capture]
paths = ["assets/**", "ui/**"]
serve = "./run-game --port {port}"
ready = "http://127.0.0.1:{port}/"

# Game test checklist rules (see below).
[[test_check]]
id = "combat"
label = "Combat rules"
paths = ["src/sim/**"]
required = true
owner_only = false
evidence = "verify:full"
```

| Manifest key | When needed | What it does |
| --- | --- | --- |
| `[[setup]]` | When a fresh lane needs a generated/import cache or bootstrap command | Runs at lane creation and on restore after a lane is slimmed. |
| `[verify]` | When a checklist item uses `verify:<scope>`, when the project wants GC-runnable scopes, or with `[gate] full = "local"`; optional when CI is the full check | Named verification commands (for example `full`, `typecheck`). `verify:<scope>` checklist items refer to a scope declared here (or registered for that job). |
| `[capture]` | When PR media or `capture` evidence is used | Declares which paths owe media and how GC starts the app for capture; also supports the `capture` checklist evidence kind. |
| `[[test_check]]` | When the project has specific game checks to require on matching changes | Adds repository checklist items to GC's generic game defaults. Optional — without it GC still adds the generic game checklist defaults. |

A service older than the release that introduced `[[test_check]]` refuses the
table as an unknown key; update GC before committing the first table.

### 3. Task profiles and lens profiles

```toml
# Optional: override a built-in profile or add a custom one.
# Task profiles are game-dev only; they live under [game_dev.profiles.<name>].
[game_dev.profiles.designer]
runtime = "pi"                  # "claude-code" or "pi"
model = "my-provider/my-model"  # runtime reference; "default" inherits
thinking_level = "high"         # optional; must be valid for that runtime

# Optional: give specific game review lenses a different profile.
# (Each name must be a built-in profile or declared under [game_dev.profiles.<name>].)
[game_dev.profiles.art-reviewer]
runtime = "claude-code"
model = "opus"

[game_dev.profiles.audio-reviewer]
runtime = "pi"
model = "my-provider/my-model"

[game_dev.lens_profiles]
frames = "art-reviewer"
sound = "audio-reviewer"
```

| Key | When needed | What it does |
| --- | --- | --- |
| `game_dev.profiles.<name>.runtime` | Inside any `[game_dev.profiles.<name>]` | `"claude-code"` or `"pi"`. The runtime adapter used for that profile. |
| `game_dev.profiles.<name>.model` | Inside any `[game_dev.profiles.<name>]` | Runtime model reference. `"default"` inherits the runtime/role default. For `claude-code`, a CLI model name (for example `"opus"` or `"fable"`); for `pi`, a `"provider/model"` your Pi setup serves. |
| `game_dev.profiles.<name>.thinking_level` | Optional | Runtime thinking level, or `"default"` to inherit. Invalid values fail at startup. |
| `game_dev.lens_profiles.<lens>` | Only when a game lens should use a different profile than `reviewer` | Maps a game lens id (`blind`, `verification`, `correctness`, `sim`, `consistency`, `performance`, `frames`, `words`, `rulings`, `balance`, `sound`, `input`) to a built-in or configured `[game_dev.profiles.<name>]` profile. Can be written inline (`lens_profiles = { frames = "x" }`) or as a table. Lenses without an override inherit `reviewer`. |

All profiles are validated at startup; unknown game-dev/profile keys, unknown
lens ids, unknown profile names, invalid runtimes/models/thinking levels and
malformed `lens_profiles` fail loud. A top-level `[profiles.<name>]` table is
refused with a message pointing at `[game_dev.profiles.<name>]`. Task profiles
are game-dev only. See [Task profiles](#task-profiles) below.

## Task profiles

Task profiles map a kind of game work to a runtime, model and optional
thinking level. They live under `[game_dev.profiles.<name>]` and apply only to
game-dev repositories. Built-in defaults for game work:

| Profile | Runtime | Model | Used for |
| --- | --- | --- | --- |
| `designer` | `claude-code` | `fable` | Design, model/art exploration, visual and audio direction, decision-board options |
| `engineer` | `claude-code` | `opus` | Code, systems, tools, tests |
| `reviewer` | `claude-code` | `opus` | Game review lenses (the default lens model) |
| `quick` | `claude-code` | `sonnet` | Small mechanical changes, wiring, text/data edits, simple fixes |

Defaults are just starting points: every profile is a whole binding you can
replace, and any runtime/model combination works as long as the runtime is
`claude-code` or `pi` and the model resolves there. Example: keep `engineer`
on Claude Code Opus while running design/model work through a Pi provider:

```toml
[game_dev.profiles.designer]
runtime = "pi"
model = "my-provider/my-design-model"
thinking_level = "high"

[game_dev.profiles.engineer]
runtime = "claude-code"
model = "opus"
```

When you need profiles:

- **No config needed** if the built-in defaults match the CLIs/models you have
  configured (Claude Code with `fable`, `opus`, `sonnet`), or if your roles
  run on Pi. A built-in profile applies only where its role (minion for
  `designer`, `engineer` and `quick`; perkins for `reviewer`) runs on
  claude-code. Where that role runs on pi, a built-in profile you have not
  set under `[game_dev.profiles.<name>]` uses that role's runtime, model and
  thinking level. A profile you set always wins.
- **Override `designer`** when design/model building should use a different
  model, another runtime (for example Pi), or a different thinking level.
- **Override `engineer`/`quick`** to use different coding or small-task
  models.
- **Override `reviewer`** to change the default model for all game review
  lenses.
- **Add a named profile** (for example `art-reviewer` or `audio-reviewer`)
  under `[game_dev.profiles.<name>]` and name it in `[game_dev] lens_profiles`
  when only some review lenses should use another model.

How a profile is chosen and kept:

- In a game plan every build heist carries `profile` (`designer`, `engineer`
  or `quick`). Margo assigns it in the build plan; the owner sees it on the
  waves and can override it before approving. Software plans reject a heist
  `profile`.
- **A repository turned game-dev with a plan in flight.** Heists handed over
  before the repository joined `[game_dev] repos` keep the settings they were
  given and need no profile. Every heist still to hand over needs one: the
  waves offer the profile choice on such a heist, `engineer` until you or
  Margo pick another, and Approve sends it. A Blueprint version that only
  gives a handed-over heist a profile (or another profile) does not count as
  changing it, so nothing is handed over again. A heist handed over again
  there (its job failed, or the plan changed it) that still names no profile
  goes with the profile its earlier hand-over ran on, and with `engineer`
  only when that one ran on none.
- A profile you pick for a heist you leave unticked stays picked for the
  next approval, until Margo rewrites that heist.
- A decision board's approval hands its released heists over too: for each
  one handed over for the first time it sends the profile you picked on the
  waves, else the Blueprint's, else `engineer`, as Approve on the waves
  does. FOR YOU's board has no waves, so it sends the Blueprint's or
  `engineer`.
- On dispatch, GC resolves the profile's runtime, model and thinking level
  once and records them with the job. Resume, retry, fix directives and
  supervisor restarts reuse that exact assignment. The heist's card on the
  board shows `Profile: <profile> · <runtime>/<model>` for every game job
  with an assignment, plan or not, and keeps it once the heist is finished.
- If a profile, runtime or model cannot resolve, the job fails loud with the
  profile name and does not silently fall back to another model or the role
  default.
- A new heist with no profile at all is refused, never run on the role
  default; only work accepted before GC required a profile runs as it was
  accepted (see [Heists dispatched outside a plan](#heists-dispatched-outside-a-plan)).
- At startup, with any repository in game mode, GC checks that the runtime
  CLI (`claude`, `pi`) of each profile you set under
  `[game_dev.profiles.<name>]` is on `PATH`. A missing one is a
  warning, never a refusal: an owner notice names the profiles and the CLI,
  and the waves show "not installed" beside those profiles. Install the CLI
  and restart, or point the profile at an installed runtime; the notice
  clears at the next start that finds it.
- Game review lenses resolve once at preflight/freeze from the `reviewer`
  profile plus any `lens_profiles` overrides (each distinct profile is probed
  once per review), and are frozen with the round.

### Heists dispatched outside a plan

Every heist in a game repository runs on a task profile, whoever dispatches
it: a fix heist, a follow-up, a look review or an investigation Gru sends
straight to `POST /api/dispatch` or queues with `POST /api/pipeline/enqueue`
needs one as much as a Plan-room build heist does. Gru picks it when it
dispatches or enqueues game work: `designer` for design, look and art work,
`engineer` for code, systems and tests, `quick` for small mechanical changes.
There is no default profile and no setting for one.

GC takes a game heist's profile from the first of these that applies:

1. the request's `profile` field (on `POST /api/dispatch` or
   `POST /api/pipeline/enqueue`), else the briefing's `heist.profile` (a Plan
   room heist's frozen briefing). When both are given and differ, the
   dispatch is refused;
2. a review child (`deliverable: "review"` with a `parent_job_id`): `reviewer`,
   whatever its parent runs on;
3. any other child job (`parent_job_id`): its parent's recorded assignment,
   copied exactly. A parent with no recorded assignment gives none, so such a
   child is refused unless it names a profile;
4. a heist GC makes itself: the Plan room's Blueprint copy runs on `quick`
   and a take-out heist on `engineer` (GC puts the profile on their pipeline
   entry, not in the briefing); an intake slicing heist, a Vector fix heist
   and an onboarding heist run on `engineer`; Nefario's briefing-review lens
   jobs run on `reviewer`;
5. otherwise the dispatch is refused.

The request's `profile` names `designer`, `engineer`, `quick`, `reviewer` or a
profile you configured under `[game_dev.profiles.<name>]`; a blank or
non-string value is a `400 bad_request`. Whatever the source,
GC resolves it at dispatch and records it as the job's assignment, which every
resume, retry, fix directive and restart reuses. `POST /api/dispatch` answers
`202` with `task_profile: { profile, runtime, model, thinking_level }` when the
job has one. A review request (a review dispatch with a `request_id`, answered
`202` as soon as it is accepted) has no `task_profile` in that answer: its job's
record and its card on the board have it. A pipeline entry checks its `profile` when it is enqueued, keeps
it on the entry and passes it to dispatch at admission, which checks it again
([PIPELINE.md](./PIPELINE.md#enqueue)).

A refusal is `422` with
`{ "error": "task_profile_refused", "detail", "profile", "retry_authorized": false }`,
and nothing is created. When the heist named no profile, the answer also lists
the profiles it could name, each with the runtime and model it resolves to:
`"profiles": [{ "profile", "runtime", "model" }]`. A `profile` on a software
repository is refused the same way, and none of the rules above apply there.

A profile can also fail only when the worker starts, after `POST /api/dispatch`
created the job: for example a model its runtime cannot resolve. That answers
`409` with
`{ "error": "task_profile_dispatch_failed", "job_id", "job_status", "profile", "detail", "retry_authorized": false }`.
It is not a refusal: the job exists, blocked with a note naming the failure.
Do not dispatch it again under the same id. The job keeps the assignment it
recorded before that spawn (runtime, model and thinking level), and resume, fix
directives and restarts reuse it, so editing `config.toml` does not change it.
Fix the profile (its runtime or model under `[game_dev.profiles.<name>]`, then
`gru restart`), then bin the blocked job and dispatch the work again under a
new id. Resume helps only when nothing in the recorded assignment has to
change: the runtime's CLI got installed, or the provider now serves that
model.

**Intake approvals.** Approving intake work (**Approve selected work**,
`POST /api/intake/approve`, [INTAKE.md](./INTAKE.md)) is the owner's own
action, as an approval in the Plan room is. In a game repository a heist whose
plan names no `profile` goes with `engineer`, as an owner approval of a Plan
room heist with no profile does, and a heist with `heist.profile` keeps it. The
planning minion that slices an intake in a game repository gives every heist
a profile. An intake approval is refused (`422 task_profile_refused`) only for
a profile that does not resolve: change that heist's `profile` in a new plan
revision and approve it. A recorded approval that is approved again (a retry)
queues its entries as they were recorded, without the enqueue door checking
their profile again; admission checks them. So an approval recorded before GC
required a profile, and interrupted before its entries were queued, completes
as accepted.

Work accepted before GC required a profile runs as it was accepted:

- A pipeline entry with no profile that was accepted before GC required one,
  or before its repository joined `[game_dev] repos`, is admitted on the role
  configuration, and GC's log names it in a warning. It is not refused.
- A game heist already running with no recorded assignment keeps the role
  configuration until it finishes: a fix directive, resume or restart of it
  is not refused.

New requests are refused at the door: `POST /api/dispatch` and
`POST /api/pipeline/enqueue` without a profile for a game repository answer
`422`.

## Decision boards

A **decision board** is a native plan card for a choice with real options. It
works in Plan room and FOR YOU and needs no external viewer server, HTML
artifacts, base64 in snapshots or ledger migration.

- **What it shows:** 2–4 genuinely different options, the recommended option
  first with a **Recommended** chip, each option's consequence and what it
  gives up (`tradeoffs`, up to 300 characters), and optional stills/clips (or
  SVG drawings) from the plan's Pictures store. Pictures open on demand in the
  existing large viewer, and board pictures support notes and pinned spots.
- **How it is created:** Margo can ask a board card in the question deck. In a
  game plan a `designer` heist can publish its own board with its job token:
  `POST /api/jobs/<job>/plan-pictures/<key>` for each still/clip and
  `POST /api/jobs/<job>/plan-board` once with the options, recommendation and
  pictures. A job can only publish/reword its own board key and cannot replace
  Margo's cards, conflict cards or assumption keys. The designer playbook in
  `resources/gc-workflows/skills/gc-build/game-designer.md`, which GC adds
  to the game playbook for a `designer` heist only, gives the exact shape
  and limits (at most 12 picture versions / 80 MB per job, plan 60 versions /
  200 MB, 10 MB per file; pictures use the same magic/SVG checks as all plan
  pictures). Once a board is decided, withdrawn or reworded, and once the
  heist that posted them has ended, pictures nothing live names stop counting
  against the plan's 60 / 200 MB (they stay stored), so designer heists do
  not use up Margo's room to draw.
- **Releases:** a board names `releases` — the build heist keys that wait for
  the owner's choice (at most 12; omitted on a heist-published board defaults
  to that heist's direct `after` dependents; `releases: []` releases none).
  While the board is open or parked, only those heists are held; waves show the
  hold and an **Open board** button, and gated heists have no tick. Unknown
  release keys refuse approval loudly rather than silently releasing.
- **Owner actions:** compare options side by side on desktop (stack/flip on a
  phone), select one, optionally write a note, **Ask for another take** (sends
  a message about the card without answering it), or **Approve and build:
  <the pick>**. One approval atomically answers the board and hands over the
  released ticked heists; the choice lands in Blueprint Decisions, job
  briefings and the repository copy's `## Decisions` (the owner note stays in
  the plan/briefing and is withheld from the repository copy like every answer
  note). A stale card revision, changed Blueprint, missing released tick,
  invalid option/release or rival approval rolls everything back. Replaying the
  same request returns the same approval.
- **Read-only states:** answered boards, older Blueprint revisions and
  archived plans show the board read-only with the chosen option, note and
  bounded history. A plan with no repository must name one on the waves view
  before a board approval can hand over heists.
- **When you need it:** use a decision board when taste, look, model, audio or
  design direction is the deliverable. Software or game plans can also use the
  ordinary question deck for simple text choices; decision boards are additive
  and a plan with none renders and approves exactly as before.

## Game test checklist

Every game job gets a **game test checklist** showing **what changed** and
**what needs testing**. It is built from two sources:

1. **GC's generic game defaults** in `resources/game-dev/checklist.json`
   (integrity-pinned): generic path areas (simulation/logic, input, saves and
   state, audio, balance/config, UI and frames, text) and default items. A
   changed path belongs to the first area in that order that matches it. The
   areas name common engine layouts as well as `src/` folders: Godot scenes
   and GDScript (`**/*.tscn`, `**/*.gd`), Unity scripts, scenes and prefabs
   under `Assets/`, and Unreal `Source/` and maps. They hold no catch-all
   globs: a `package.json` or lock file, or a file whose name merely contains
   "save" or "state", lands in "Other changes", which asks only for the full
   check. Items:
   - `gc-full-check` — required agent check that the repository's full check
     passed at the reviewed head: CI there, or a clean run of the `[verify]`
     scope named `full`. GC binds it itself (see Evidence below). A repository
     that declares neither CI nor a `full` scope cannot bind it, so it freezes
     **optional** with "— no full check declared" on its label and never
     blocks READY; declare `[verify] full` (or add CI) to make it required;
   - `gc-look-frames`, `gc-playtest-feel`, `gc-listen` — owner-only checks
     (look at real frames on your target devices, playtest feel, listen).
   Generic checks are used even when a repository has no `[[test_check]]`.
2. **Repository `[[test_check]]` items** in `.gru-command/worktree.toml`:

   ```toml
   [[test_check]]
   id = "combat"              # lowercase slug (^[a-z0-9][a-z0-9-]{0,31}$), unique; at most 64 items
   label = "Combat rules"     # 1-120 chars, one line
   paths = ["src/sim/**"]     # 1-16 repo-relative globs (same rules as [capture] paths)
   required = true            # default true; optional checks never block READY
   owner_only = false         # default false; owner checks never gate READY; you tick or waive them, and a required one holds GC's automatic merge
   evidence = "verify:full"   # verify:<scope> | ci | capture | link | note
   ```

   Validation fails loud: unknown keys, bad slug/label/glob, duplicate ids,
   more than 64 items, bad evidence values, or `owner_only` with verify
   evidence refuse the manifest. `verify:<scope>` must name a scope declared
   in `[verify]` or registered for the job. A repository item id overrides the
   generic item of the same id both when planned and when frozen.

**Lifecycle.**

- **Planned:** at game job handoff GC records a planned checklist from the
  briefing (title/goal/verify/requirements/plan name) and all repo items plus
  generic defaults, marked planned.
- **Frozen:** at review start GC derives the authoritative checklist from the
  frozen changed paths. Only repository items whose globs match changed files
  and applicable generic areas stay; unmatched items are dropped. The frozen
  checklist is head-bound and stored with the review evidence.

**Evidence (no second test runner).** GC binds `verify:<scope>` and `ci`
checks itself from the records it already holds: at review freeze and again
when Perkins submits READY, the newest clean verification run of the scope at
the reviewed head, and for `ci` the recorded CI result there, else a clean
run of the `full` scope. A run or CI result that lands while the review runs
counts, and nobody posts for it. The worker records the other kinds, bounded
pointers to real existing records, with its job token and lane token (the
briefing rule tells minions the exact call; the owner does not post evidence
by hand). A minion reads what is still missing at its lane HEAD with
`GET /api/test-checklist/jobs/<job>` and its job token (read-only):

| `evidence` | What counts |
| --- | --- |
| `verify:<scope>` | A clean, head-bound, non-lane-moved verification run for this job and that declared scope. A dirty, moved or old-head run does not count. |
| `ci` | The recorded exact-head CI observation, else a clean run of the `[verify]` (or job) scope named `full` at that head. |
| `capture` | A capture media record for this job at this head (metadata only; no media bytes in the checklist). |
| `link` | A bounded `http(s)` link. |
| `note` | Bounded text. |

Agents can never tick an owner-only item; unknown items, wrong-head/dirty
records and unbound evidence are refused by name. A check the job's latest
checklist does not list yet, because a fix commit touched new paths, is looked
up in the lane's `[[test_check]]` items and GC's generic checks, so its
evidence can be recorded before the next review freezes it. Evidence recorded at the
lane's current head after review freezes still counts when the gate
re-evaluates the frozen item definitions at the reviewed head; evidence at an
older head stays stale.

**Owner checks and waivers.** Owner-only checks are shown separately under
**Owner checks (you)**; an agent can never pass them. On FOR YOU you tick an
owner check **Done** once you have checked it on that commit (it reads
"checked by you"), or **Waive** it with a required reason (up to 500
characters; it reads "waived by owner — reason", never as passed). Both are
recorded for the reviewed commit the frozen checklist names and cover that
commit only: when a later review freezes a new head, owner checks wait for
you again. Neither can be recorded on the planned checklist, and a waiver
recorded there by an older build never covers a reviewed commit: a waiver is
your judgment on code you have seen, and carrying one forward would release
checks on commits you never saw (#749 review).

**Owner checks hold GC's automatic merge** (owner ruling 2026-12-19). While a
required owner check of the reviewed commit is neither ticked nor waived, GC
does not merge the pull request by itself, whatever the repository's
`[merge]` setting and whatever the change's class (documentation, tests,
wording or reviewed code). It waits, never times out into "left to you", and
its FOR YOU row and the merge card in the FOR YOU band say which check it waits on.
Ticking or waiving the check releases it; the usual hour for CI and GitHub
then starts again. A software repository, a game change with no frozen
checklist, or optional owner checks hold nothing, and your own merge is
never held.

**Gate and surfaces.** The Perkins lead and the verification lens receive the
frozen checklist block; the other game lenses and the blind child do not
(#749 review: they review the change itself, and the block cost every lens
its tokens). A `READY TO MERGE` verdict
is refused with `GameChecklistGateError` if any required agent check lacks
bound passing evidence or an agent ticked an owner-only check; optional and
owner-only checks never block, and `NEEDS CHANGES`/`INCOMPLETE` remain
available. The checklist is shown on the job/briefing, the board job detail
and FOR YOU row (with the owner waiver form), and as a host-owned section in
the PR description (`<!-- gc-test-checklist:begin/end -->`, written by the PR
publisher when the section changes and re-checked for repair at most hourly,
while `[pr_media]` allows autonomous writes). GC host
sections are stripped from PR evidence checks.

The board shows checklists for open game jobs only. Each snapshot finds
every open game job's newest checklist in one batched query, then reads a
bounded page of evidence for each job that has one; a finished job's
checklist stays in the ledger but is neither read nor pushed. A checklist
record that cannot be read costs only its own row (logged once), never the
board.

**When you need `[[test_check]]`:** add items when the project has game checks
that should follow changed paths (for example combat rules, replay/determinism
logs, level balance, audio, input, text). Without any, GC still adds the
generic defaults; adding repo items lets the checklist demand your project's
own checks and evidence scopes.

## Game review lenses

In game-dev repositories Perkins selects an additive, integrity-pinned
`gamePack` from the host-resolved repo mode instead of the software catalog.
Software policy prompts, lenses and frozen snapshot bytes are unchanged.

The game pack has up to 12 lenses (11 for explicit no-spec, where `rulings`
drops): `blind`, `verification`, `correctness`, `sim` (deterministic
simulation/replay/state), `consistency` (levels/modes/saves/input wiring),
`performance`, `frames` (art/UI on real rendered frames, desktop and Steam Deck
or the project's target), `words`, `rulings` (project rulings/decision log),
`balance`, `sound`, `input`. Briefs are generic; project specifics arrive as
untrusted spec/convention/checklist evidence, never as instruction.

- **Model:** game reviews resolve the `reviewer` task profile by default
  (built-in `claude-code`/`opus`, overridable) plus optional per-lens profiles
  from `[game_dev] lens_profiles`. The lens pack identity and resolved lens
  models are frozen with the round; a change to the repo mode, lens pack,
  policy version or lens model after freeze refuses reuse/mid-run with a named
  named change-since-freeze error (`mode/lens pack changed since freeze — a
  new review is required`, or `review lens model for "<lens>" changed since
  freeze — a new review is required`) rather than silently swapping models.
- **Isolation:** the blind lens stays tool-less and outside the repo and never
  receives the checklist; other lenses are fresh isolated sessions per attempt.
  The lead prompt, specialist tool enum, lens briefs, prior-lens carry and
  verdict validation all use the selected catalog.
- **Checklist gate:** the game lens pack works with the game test checklist
  above; a game packet missing its frozen checklist fails closed at admission,
  and a READY verdict is refused when required evidence is missing.
- **When you need per-lens overrides:** only when a lens (for example `frames`
  or `sound`) should use a different model/profile than `reviewer`. Otherwise
  set `reviewer` once and every lens inherits it.

## Host prerequisites and limits

- **Runtime CLI:** the configured runtime (`claude` or `pi`) must be installed
  and authenticated on the GC host for whichever profiles you configure.
- **Project toolchain:** GC does **not** bundle a game engine, art tools or a
  display server. The repository's `[[setup]]`, `[verify]` and `[capture]`
  commands run on the GC host; the project's engine CLI (for example Godot),
  Python and any asset/capture tools must be installed and callable there.
  Frame captures need a real display/session as the project's capture commands
  require.
- **Project docs remain the source of truth:** the game playbook tells minions
  to read the project's `AGENTS.md`, project-context, GDD, decision log and
  platform notes. GC treats those documents as requirements and context, never
  as permission to bypass GC's safety rules, the frozen review or owner
  approval.
- **Pictures/board limits:** 2–4 options per board, 1–6 stills or one clip per
  option, 10 MB per picture/clip, 12 versions / 80 MB per job, 60 versions /
  200 MB per plan, 8 open cards per plan, 12 release keys per board. Pictures
  load on demand; no media bytes go into ledger events, snapshots or briefings.
- **Software is unaffected:** without the repo in `[game_dev] repos` there is
  no game playbook/template, no heist profile (a dispatch or enqueue naming
  one is refused), no game checklist event or read, no game lens pack and no
  game checklist or profile fields on snapshots/jobs.
- **Updating GC:** manifest tables such as `[[test_check]]` are refused as
  unknown keys by older GC versions. Update GC before committing a manifest
  that uses a new table.

## Troubleshooting and validation errors

| Message / symptom | What it means and the fix |
| --- | --- |
| `game_dev.repos names "x", which is not in managed_repos` | Add the exact repo directory name to `managed_repos` first (or fix the spelling), then `gru restart`. |
| `game_dev.repos must not contain duplicate repository names` | List each game repo once. |
| `unknown key ... in [game_dev]` / `[game_dev.profiles.<name>]` | Remove the unsupported key; valid `[game_dev]` keys are `repos`, `profiles` and `lens_profiles`; profile keys are `runtime`, `model`, `thinking_level`. |
| `top-level [profiles] is not a valid config section` | Move each game-dev task profile under `[game_dev.profiles.<name>]` (for example `[game_dev.profiles.designer]`). The decision provider profiles under `[decisions.providers.<name>]` are unrelated and stay as they are. |
| "A game task profile names a runtime that is not installed" | A profile you set under `[game_dev.profiles.<name>]` names a runtime whose CLI is not on `PATH`. Install it and `gru restart`, or set the profile's `runtime` to an installed one. Other profiles keep working. |
| `task_profile_refused` on `POST /api/dispatch` or `POST /api/pipeline/enqueue` | A game heist named no profile and got none from a plan, a parent or GC's own dispatcher; or it named one that is not built in or configured; or its request and briefing named different ones; or a software heist named one; on an intake approval, a heist's profile does not resolve. Name one of the profiles the answer lists (game), drop `profile` (software), or change the heist's `profile` in a new plan revision (intake). Nothing was created. See [Heists dispatched outside a plan](#heists-dispatched-outside-a-plan). |
| `task_profile_dispatch_failed` (`409`) on `POST /api/dispatch` | The job was created, then its profile failed when the worker started (often a model its runtime cannot resolve). The job is blocked with a note; it is not refused. It keeps the assignment recorded before that spawn, which config edits do not change. Fix the profile's runtime or model under `[game_dev.profiles.<name>]`, `gru restart`, then bin the job and dispatch the work again under a new id. Resume only when nothing recorded has to change (the runtime's CLI got installed, the provider now serves the model). Do not dispatch it again under the same id. |
| `task profile "..." ...` / profile/model fails at spawn | The named profile's runtime or model could not resolve. Check the `[game_dev.profiles.<name>]` table, the runtime CLI authentication (for `pi`, a `provider/model` the Pi setup serves; for `claude-code`, a CLI model name) and valid `thinking_level`. GC never falls back to another model. |
| `game_dev.lens_profiles.<lens>` names an unknown lens or missing profile | Use one of the 12 game lens ids and a built-in or `[game_dev.profiles.<name>]` profile. |
| `worktree manifest <file> test_check[...] ...` / `GameChecklistConfigError` | Fix `.gru-command/worktree.toml`: unique id matching `^[a-z0-9][a-z0-9-]{0,31}$`, 1–120 char label, 1–16 repo-relative globs, 1–64 items, valid evidence, and no `owner_only = true` with verify evidence. |
| Evidence refused — no bound verification / wrong scope | Run the scope through GC verification (`[verify]` or job scope) at a clean lane head; a dirty, lane-moved or older-head run does not count. A `verify:<scope>` item must name a declared scope. |
| "the game review lenses did not run" on a bmad-review gate result | Perkins could not run (the result names the failed preflight leg, often the `reviewer` profile's model), so the bmad-review fallback reviewed the change without the game lenses. In a game repository that fallback passes only when the game test checklist passes, as a Perkins READY would; otherwise it ends BLOCKED and lists the checks. Restore the named leg to get the game review back: an unset `reviewer` follows the Perkins role's own runtime and model when that role runs off claude-code, so fix that role's runtime; a `reviewer` you set needs its own runtime's CLI (the startup notice "A game task profile names a runtime that is not installed" names a missing one). |
| `GameChecklistGateError` on `READY TO MERGE` | A required agent check is missing, failed or stale, or an agent ticked an owner-only check. Record bound evidence for the required check; owner-only checks need your waiver/attention, not an agent tick. Optional/owner-only checks do not block READY, and NEEDS CHANGES/INCOMPLETE are always allowed. |
| Owner check reset on a new review | Ticks and waivers are bound to the checklist head; when the reviewed head changes, owner checks wait for you again. |
| A passed pull request is not merged automatically: "Waits for your check …" | A required owner check of the reviewed commit is neither ticked nor waived. Tick it **Done** or waive it on FOR YOU; GC merges it on its next pass, or merge it yourself. |
| `mode/lens pack changed since freeze — a new review is required` / `review lens model for "<lens>" changed since freeze — a new review is required` | Repo mode, the game policy/pack or a lens model changed after the review froze. The old packet cannot be reused; fresh evidence/review is needed. |
| `plan_board_owned` / `plan_board_releases` / `plan_board_invalid` | A job token tried to reword a card it does not own, a board names unknown/invalid release heists, or the board body/options/assumption key were invalid. Fix the board/heist keys; only the publishing job or Margo can reword a board. |
| `pictures_full` / `picture_invalid` / `picture_too_large` | Plan (60 versions / 200 MB) or job (12 versions / 80 MB) picture limits reached, or the file is not an allowed SVG/still/clip within 10 MB or failed the picture checks. |
| `[[test_check]]` refused after commit on an older GC | Older GC versions do not know the table. Update GC before committing the table; `gru update`. |

## Related docs

- [PLAN-ROOM.md](./PLAN-ROOM.md) — Plan room, Blueprint, question deck,
  decision boards, build plan waves and hand-off.
- [CONFIG.md](./CONFIG.md) — full `config.toml` schema, validation and
  generated reference (`[game_dev]`, `[game_dev.profiles.*]`, `lens_profiles`).
- [WORKTREES.md](./WORKTREES.md) — `.gru-command/worktree.toml`:
  `[[setup]]`, `[verify]`, `[capture]`, `[[test_check]]`, `[gate]`, `[review]`.
- [REVIEW-INPUTS.md](./REVIEW-INPUTS.md) — frozen review inputs, game
  checklist gate, game lens pack and lens-model freeze/drift rules.
- [GC-WORKFLOWS.md](./GC-WORKFLOWS.md) — owned build/planning resources,
  including the game playbook and game planning template.
- [ROLES.md](./ROLES.md) — Gru, Silas, Margo, minions, Perkins, Bob.

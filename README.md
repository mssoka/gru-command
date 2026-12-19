# Gru Command

A standalone, installable multi-agent orchestrator. One Node.js service
hosts every agent as a headless session behind a pluggable runtime
adapter (Claude Code, the default for new installs, or `pi`), with a web front-end for chat with the
single Gru, the live heist board, and per-agent transcripts. The browser
is the only required window.

**v1.0.0** — chat with the single Gru, the SQLite ledger of record, the
live board dashboard with per-agent transcripts, in-process supervision
(restart ladders + crash-loop breakers), notifications with acks, the
dispatch flow (briefing → worktree lanes → minions → Perkins review
waves), and OS service install — see [docs/EPICS.md](docs/EPICS.md).

## How GC works

Gru Command runs on your machine as one service with one web UI and one
SQLite ledger of record. Work moves through a small, explicit loop:

1. **Plan in the Plan room (`/plan`).** You talk with Margo, GC's planner;
   she writes the living **Blueprint** and asks only the decisions that
   matter in a question deck (and, for visual or design choices, native
   **decision boards** with options, stills or clips). See
   [PLAN-ROOM.md](docs/PLAN-ROOM.md).
2. **Approve a build plan.** The Blueprint's build plan splits the work into
   **heists** — one pull request's worth each. You approve the plan or pick
   its heists; GC queues them as pipeline jobs.
3. **Build in isolated lanes.** Each job gets its own git worktree lane and a
   **minion** session with a frozen briefing. The repository's
   `.gru-command/worktree.toml` supplies setup and verification commands
   ([WORKTREES.md](docs/WORKTREES.md)).
4. **Review and hand off.** **Perkins** reviews the complete frozen change
   with optional specialist lenses, checks verification evidence and reports
   a SHA-bound verdict; the job ends in an ordinary pull request. You merge
   it, except that low-risk auto-merge is on by default (opt out with
   `[merge] auto = "off"`, or set a repository's mode under `[merge.repos]`)
   ([FLOW.md](docs/FLOW.md), [CONFIG.md](docs/CONFIG.md)).
5. **Keep watch.** **Silas** closes the delivered → PR → review loop and
   handles recurring blockers; **Gru** is the single chat/operations brain;
   the **board** (`/`) shows jobs, review rounds, notifications and FOR YOU
   decisions; **Bob** distils durable lessons. See [ROLES.md](docs/ROLES.md)
   and [BOARD.md](docs/BOARD.md).

Configuration lives in `~/.gru-command/config.toml` (by default), with
`workspace_root`, the explicit `managed_repos` list, runtime adapters and
optional per-role models. A runtime CLI (`claude` or `pi`) must be installed
and authenticated; repositories need `git` and their own toolchain.

## What's inside

- **Chat with one brain** — a single Gru session behind an authenticated
  WebSocket; reconnect-safe history with tab-local durable outbox recovery. See native
  context usage when the provider exposes it, compact in place, or start a
  fresh durable chat epoch without deleting old transcripts. Attach
  workspace files, phone camera/gallery files, or clipboard images through
  one path-based flow; text-only models decline image interpretation
  visibly instead of guessing ([CHAT.md](docs/CHAT.md)).
- **Review source intake** — preview GitHub issues, specs and BMAD documents
  in the existing chat without executing them. Edit immutable concrete plans,
  select dependency-complete work, explicitly approve into the existing pipeline,
  and recover accepted identities after reconnects ([INTAKE.md](docs/INTAKE.md)).
  No BMAD installation is required; imported statuses are data, not authority.
- **Plan room and decision boards** — Margo turns an idea into a living
  Blueprint and a question deck; native decision boards compare rich options
  with stills or clips, and one owner approval records the choice and
  releases the coding heists ([PLAN-ROOM.md](docs/PLAN-ROOM.md)).
- **The live board** — repo-grouped job cards, per-agent state chips,
  review rounds with per-lens live chips, notification center
  ([BOARD.md](docs/BOARD.md)).
- **Game development mode** — an explicit per-repository mode for game and
  creative projects: a game playbook and planning template, configurable
  task profiles (for example a design/model model and a coding model, each
  on Claude Code or pi), profile-routed heists, designer decision boards, a
  game test checklist with owner-only checks, and a pinned game lens pack
  for Perkins ([GAME-DEV.md](docs/GAME-DEV.md)).
- **Dispatch flow** — briefing → per-job git worktrees → minions →
  adversarial hybrid review waves → SHA-bound PR verdicts. One Perkins lead
  reviews the complete frozen change and selects optional specialist lenses
  from the nine-lens whole-change catalog (eight for explicit no-spec) — or
  the game lens pack in a game-dev repository.
  Specialists run in lead-submitted batches inside ONE round, bounded to 16
  real runs, two attempts per lens, and two terminal submissions, with
  failed and unused lenses reported as real coverage facts rather than a
  mandatory gate. Its install-relative, integrity-pinned policy is the sole
  prompt authority; repository text is untrusted evidence. Claude leads alone
  receive a fresh scoped MCP bridge for the same narrow native tools
  ([FLOW.md](docs/FLOW.md), [WORKTREES.md](docs/WORKTREES.md)).
- **Hosted ops (Silas)** — the operations role runs as a supervised session
  that closes the follow-through loop without a human ping (delivered job →
  PR registered → review wave) and breaks recurring blocker loops: same
  blocker twice → fix directive, third → re-brief a fresh minion, fourth →
  escalation. Evolving blockers keep looping — there is no round cap
  ([FLOW.md](docs/FLOW.md)).
- **Book of Lessons** — deliberate journal entries (Gru, Silas, and opt-in
  minion lessons blocks) are distilled by a cadence dream into a concise,
  deduplicated bible with provenance; briefings and directives carry
  pointer lines only, and agents read the pointed section on demand
  ([LESSONS.md](docs/LESSONS.md)).
- **Pluggable runtimes** — Claude Code (default for new installs) and `pi` adapters;
  models/thinking default to each runtime's own configuration
  ([RUNTIMES.md](docs/RUNTIMES.md)).
- **Robustness** — durable sessions with resume, restart ladders,
  crash-loop breakers, login-started OS service
  ([SUPERVISION.md](docs/SUPERVISION.md)).

## Game development mode

Game development mode is an explicit, opt-in mode **per managed repository**.
It is never inferred from engine files or model names; software repositories
keep the default workflow, prompts, checklist-free path and software review
lenses unchanged.

Turn it on in `config.toml` and restart (`gru restart`):

```toml
[game_dev]
repos = ["my-game"]
```

What it adds for that repository:

- **Game playbook and planning template** — minions read the project's
  `AGENTS.md`, project context, GDD and decision log, check real frames on
  each target platform the project names (for example desktop, handheld,
  mobile, web), follow the project's determinism and
  replay rules, and report what still needs owner testing. Margo's game
  template shapes design pillars, player experience, content, art/audio,
  technical limits and a test plan.
- **Task profiles** — configurable runtime/model/thinking bindings for the
  work. Task profiles are game-dev only and live under
  `[game_dev.profiles.<name>]`; they are unrelated to the decision provider
  profiles under `[decisions.providers.<name>]`. Built-in defaults: `designer`
  (`claude-code` / `fable`), `engineer` (`claude-code` / `opus`), `reviewer`
  (`claude-code` / `opus`) and `quick` (`claude-code` / `sonnet`). Any
  profile can be overridden or added — for example a designer model served
  by `pi`:

  ```toml
  [game_dev.profiles.designer]
  runtime = "pi"
  model = "my-provider/my-model"
  thinking_level = "high"
  ```

  In a game plan every build heist carries a profile (`designer`,
  `engineer` or `quick`); the owner sees it on the waves and can override it
  before approving. The resolved runtime/model/thinking is fixed for that
  job and reused on resume/retry; an unresolved profile fails loud.
- **Native decision boards** — a designer heist can build 2–4 genuinely
  different options and publish them as a native board on the plan (stills
  or clips through the Pictures store; recommendation first; compare, flip,
  viewer, notes and pins). You can ask for another take, then **Approve
  choice and build** once: the choice is recorded and the released coding
  heists are handed over atomically.
- **Game test checklist** — every game job seeds a planned checklist from
  the repository's `.gru-command/worktree.toml` `[[test_check]]` rules plus
  GC's generic game defaults; review freezes the authoritative checklist from
  the changed files. Agent checks need bound evidence from existing
  records (verify runs, CI observations, captures, links or notes);
  owner-only checks (look at real frames, playtest feel, listen) are never
  ticked by agents and can be waived with a reason.
  Required agent checks block a READY review when missing or failed; the
  checklist appears on the job, FOR YOU and the pull request body.
- **Perkins game lenses** — a pinned, additive game lens pack (blind,
  verification, correctness, sim, consistency, performance, frames, words,
  rulings, balance, sound, input) selected by repo mode; reviews default to
  the `reviewer` profile, with optional per-lens overrides under
  `[game_dev] lens_profiles`. Software reviews keep the existing lens
  catalog and prompts.

The underlying verification and capture checks are **project commands**, not
built-ins: the GC host needs the
project's engine and art/capture tools installed (for example the engine CLI,
Python and a display for frame captures), and the game repo provides `[[setup]]`,
`[verify]`, optional `[capture]` and `[[test_check]]` rules in
`.gru-command/worktree.toml`. Full setup, config key-by-key guidance and when
each option is needed: [docs/GAME-DEV.md](docs/GAME-DEV.md); exact schema and
validation: [docs/CONFIG.md](docs/CONFIG.md) and
[docs/WORKTREES.md](docs/WORKTREES.md).

## Screenshots

*(placeholder — the chat window, the board, and the phone layout land
here before the v1.0.0 tag)*

## Prerequisites

- **Node.js ≥ 22.19** — the service runtime and build toolchain.
- **Python 3 ≥ 3.8 on macOS** — required for descriptor-bound installed-code fingerprinting and Perkins review recovery; `install.sh` verifies inherited-directory-FD support before setup, update, or service registration.
- **git** — per-job worktree lanes and branch inspection.
- **GitHub CLI (`gh`) and/or GitLab CLI (`glab`), authenticated for the
  hosts your managed repos use.**
  - `gh` — the GitHub signal poll and the round's code-host preflight
    always ride `gh`. SHA-bound Perkins verdict delivery also rides `gh`
    unless a Perkins App bundle is installed, in which case github.com
    publication is App-authored while the preflight still uses `gh`
    ([PERKINS-APP-PUBLICATION.md](docs/PERKINS-APP-PUBLICATION.md)). Run
    `gh auth login` with a token that can read the repositories (`repo`
    scope for private repos) and confirm with `gh auth status`.
  - `glab` — `glab auth login [--hostname <host>]` with a `read_api` or
    `api` token, confirm with `glab auth status`; the Managed Repos
    overview reads GitLab repositories through it. Perkins review on
    GitLab still uses `GITLAB_TOKEN`; see [FLOW.md](docs/FLOW.md). Set it
    in `config.toml` under `[env]` so updates keep it
    ([CONFIG.md](docs/CONFIG.md#service-environment-env)).
- **Perkins App bundle — install prerequisite for review verdicts.** On
  github.com, Perkins publishes its verdicts as the installed GitHub App
  (`perkins-review[bot]`), never your personal `gh` account (owner ruling
  2026-09-27): GitHub rejects an account approving its own pull request,
  and every heist PR is created by that same `gh` identity. The service
  selects its publisher once at startup, so provision the bundle before
  the first review round:

  1. **GitHub App** — install it (id `4366368` for this deployment) in the
     org that hosts the reviewed repositories, with access to those
     repositories. Note each owner's **installation id** from the
     installation URL.
  2. **Bundle** — in the instance dir (default `~/.gru-command/`), as
     literal `KEY=VALUE` data (parsed as bytes, never sourced as a shell
     script):

     ```text
     ~/.gru-command/perkins/config        # 0600
       app_id=4366368
       key_path="/absolute/path/to/app-key.pem"
       installation_id_<owner>=<installation id>   # one per reviewed owner
     ~/.gru-command/perkins/app-key.pem   # 0600, the RSA PEM from the App settings page
     ```

     Regular files owned by the service user, owner-only (`0600`; a
     hardened `0400` is accepted); the bundle directory itself exactly
     `0700`. One `installation_id_<owner>` per reviewed repository owner
     (case-insensitive, hyphens fine).
  3. **Restart the service** — the poster resolves the bundle at startup
     only.
  4. **Verify** — run a review round; the verdict must post as
     `perkins-review[bot]`. If it posts as your personal account, the
     bundle did not resolve.

  With `[review] enabled = true`, the setup wizard and every service boot
  name the gap (`verdict publication identity: MISSING — reviews will run
  but verdicts cannot post (self-author 422)`) instead of letting a full
  round die on the `422`; the legacy personal-`gh` publisher remains a
  documented compatibility fallback, never a silent one. Full reference:
  [PERKINS-APP-PUBLICATION.md](docs/PERKINS-APP-PUBLICATION.md).

GitHub signal ingestion is poll-only — no webhooks, no inbound tunnel.

## Setup

1. **Install** — the one-liner (or clone + `./install.sh`) below installs
   dependencies, builds the service and web UI, and runs the wizard. The
   wizard writes the live config at `~/.gru-command/config.toml`,
   smoke-tests first boot, and prints whether the Perkins App bundle (the
   verdict-publication prerequisite above) is in place — with the setup
   guide inline when it is not. Re-running the one-liner is a safe updater;
   it keeps the existing config, skips the wizard, and surfaces a missing
   bundle at the next service boot.
2. **Register the service** — `./install.sh --service` registers and
   starts the login OS service (see [Run](#run)); `./install.sh
   --uninstall` removes it.
3. **GitHub signal poll** — the Silas watchtower polls every tracked job
   branch through authenticated `gh api` (`[silas] poll_interval_ms`,
   default 60000 ms; `0` disables). Once per tick it reads
   `repos/{owner}/{repo}/pulls` for merged state and `mergeable_state`,
   and `repos/{owner}/{repo}/commits/{sha}/check-runs` for the latest
   check-run conclusions. Each observed state CHANGE applies exactly
   once: a merged PR closes its lane (`github.pr-merged`), a conflicting
   PR (`mergeable_state: dirty`) cascades an fyi notification (mechanical
   tier — Silas coordinates the conflict integration), a CI failure posts
   a notification carrying the run URL
   (mechanical checks → fyi, judgment checks → action-required), and CI
   green records the review-gate signal event (`github.ci-green`). The
   per-tick call budget caps usage at 3 000 of the authenticated
   5 000 requests/hour GitHub budget. The same interval also drives the
   GitLab merge-request poll: one read per tracked merge request per tick
   through `GITLAB_TOKEN` (falling back to `GL_TOKEN`), bounded by a 30 s
   per-tick wall clock rather than a call cap; `0` disables both polls.
   Webhooks remain a possible future
   option and are not built.

   Verify the same data by hand:

   ```bash
   gh auth status
   gh api "repos/{owner}/{repo}/pulls?state=all&sort=updated&direction=desc&per_page=5" \
     --jq '.[] | {number, state, merged_at, mergeable_state, head: .head.ref}'
   gh api "repos/{owner}/{repo}/commits/{sha}/check-runs" \
     --jq '.check_runs[] | {name, status, conclusion, url: .details_url}'
   gh api rate_limit --jq '.resources.core'
   ```

## Install

One line (macOS + Linux, Node ≥ 22.19, git; **macOS also requires Python 3 ≥ 3.8**):

```bash
curl -fsSL https://raw.githubusercontent.com/mssoka/gru-command/main/install.sh | bash
```

On macOS, the installer verifies that Python 3 can enumerate an inherited
checked directory descriptor before setup, update or service registration.
It pins the resolved absolute interpreter in the launchd unit as
`GRU_COMMAND_REVIEW_PYTHON`, so startup does not depend on an interactive
shell or version-manager shim. Set `GRU_COMMAND_REVIEW_PYTHON` to a stable
absolute Python 3 executable if it is not found on `PATH`. Missing or
unusable Python stops installation before mutation; at runtime, review
identity fails closed rather than crediting incompatible checkpoints.
`--help`, `--print`, and `--uninstall` remain available without Python.
See [the prerequisite decision](docs/decisions/gh-168-darwin-python-review-enumeration.md).

That single invocation clones to `~/gru-command`, installs dependencies,
builds the service and web UI, and runs the setup wizard through
`/dev/tty` even though the script itself is piped. The wizard detects
Claude Code/`pi` (new installs default to Claude Code; pick `pi` explicitly if you use it), offers Git repositories under the configured
`workspace_root`, and persists the exact selected subset as `managed_repos`
in `~/.gru-command/config.toml`. The root may contain unselected sibling
projects; only configured names appear in the GitHub overview. An older
config without the list manages none until the owner edits the explicit
names and restarts the service ([CONFIG.md](docs/CONFIG.md)). The wizard
smoke-tests first boot and can register/start the owned OS service. A truly
headless environment fails immediately with the exact `--no-interact`
command instead of hanging.

Or clone it yourself and run the wizard in one go:

```bash
git clone https://github.com/mssoka/gru-command.git
cd gru-command
./install.sh            # deps + build, then the wizard
```

Explicit non-interactive defaults (the JSON is optional). Omit `token` to
generate the pairing token privately in-process; an explicitly supplied token
is an ordinary command-line argument and may be visible to local process
inspection:

```bash
./install.sh --no-interact
./install.sh --no-interact --answers '{}'
```

Re-running the one-liner or `./install.sh` for a configured instance is
a safe updater: it refuses a dirty/diverged clone, uses
`git pull --ff-only`, installs dependencies, rebuilds, preserves the
config, and restarts only a service unit that names this exact
repo/instance — and if that unit is missing entirely (deleted plist,
failed prior install), the updater registers it afresh: prompted
interactively, automatic under `--no-interact` or whenever no terminal is
available (cron/CI); declining keeps the run green and prints the
`./install.sh --service` hint. You do not have to poll the repository to
notice a release: the board's **deploy** check compares the build's
`dist/build-rev.json` with `origin/main` (every 5 minutes) and with the
newest stable `vX.Y.Z` reachable from `origin/main` (a tag on another ref
is never advertised — pulling main could not deliver it). A build older
than that release reads the tag with an `UPDATE AVAILABLE` flag and that
state wins over the commit count; otherwise a build behind main reads
`N behind` with a `RESTART PENDING` flag. `gru version` prints
the version stamped into the build plus its SHA, offline. Generate a
fresh complete config separately with:

```bash
npm run config:generate                 # refuses an existing file
npm run config:generate -- --force      # timestamped 0600 backup first
```

### GC-owned delivery resources

GC ships directly editable build/planning/review resources with their own
identity and content integrity in `resources/gc-workflows/`. Both normal and
small-change paths retain independent tracked review, reasoned fixes,
verification and ordinary PR handoff, without finding or tool-call quotas.
The new package resolves with explicit project/job/worktree/artifact/knowledge
context and no project/global BMAD, Python/uv or external skill dependency.
See [docs/GC-WORKFLOWS.md](docs/GC-WORKFLOWS.md) for invocation, local manifest
refresh, packaging tests and retained lane bindings.

New implementation jobs now receive this owned package and explicit registered
project/job context on both Pi and Claude Code. Operational material is private
under `<data_dir>/projects/<project-key>/jobs/<job-id>/operational/`; approved
portable knowledge belongs in the assigned worktree's `gru-output/`. GC-invoked
fallback review uses a verified owned helper, not a global `bmad-review` install.
Fallback PASS clears review/fix routing only, never native Perkins READY.
Independent BMAD installs and historical outputs/bindings remain untouched;
resumes retain their original package or fail with exact restoration guidance.
Setup validates Git/GC prerequisites without a BMAD provisioning step. It creates
no project BMAD files, skills or outputs; obsolete headless `bmad` answers must be
removed explicitly. User project setup commands remain authoritative. Retire old
GC-marked bootstrap blocks with the owner-run, backup-first procedure in
[docs/BMAD-RUNTIME.md](docs/BMAD-RUNTIME.md), not automatic cleanup.

### GC-managed BMAD runtime (historical)

The pinned `bmad-method@6.12.0` build package remains available for already-bound
historical lanes. New jobs select GC-owned delivery resources instead. An upgrade
never switches a running lane's workflow; missing retained bytes require restoring
that exact package, not recreating the worker/worktree/PR. Perkins (GitHub/GitLab)
remains the exact-head native release gate, and the owner performs every final PR
merge.

You need the selected runtime CLI (`claude` by default, or `pi`) for agents. Setup fails loud, naming the missing CLI and how to select the other runtime, instead of silently falling back. Existing installs keep the runtime their `config.toml` already says; only newly generated configs default to Claude Code. Only retained
historical BMAD rendering uses `uv`; current setup and owned GC execution do not.
Installing, breaking or removing independent BMAD does not affect GC setup or
workflow selection. [docs/BMAD-RUNTIME.md](docs/BMAD-RUNTIME.md) covers:

- the bundled set
- configuration precedence
- job binding
- the deliberate upstream-upgrade procedure
- license notices
- the tested commands for retiring an old repo-local `_bmad` install by hand

## Run

```bash
npm start               # serve the web UI + /health on the configured bind
./install.sh --service  # register + start as a login OS service (and refresh gru)
./install.sh --uninstall
```

Install and update also put a `gru` command in `~/.local/bin` (the
installer says when that directory is not on your PATH). It runs this
checkout's CLI from any directory:

```bash
gru update              # pull main, rebuild, restart (./install.sh --update, from anywhere)
gru restart             # apply config.toml edits: drain in-flight turns, relaunch the installed build
gru restart --now       # restart at once; boot recovery resumes the turns it cut
gru stop                # stop the service (down until gru start, a reboot or your next login)
gru start               # start it again
gru status              # running build, installed build, how far behind main
gru logs -f             # follow the service log
gru version             # installed version + build SHA (offline; --json)
gru reset               # with the service stopped: remove GC's lanes, empty the data dir, keep config.toml
gru roll [--detach]     # the self-roll; inside the service use --detach (gru update does)
```

`gru-service` is the same command under its older name. A `gru` already in
`~/.local/bin` that the installer did not write is left alone.

A board tab left open across an update still runs the old page: reload it
(the tab whose Update Now press started the update reloads itself).

An update that migrates the ledger copies it first, beside it, because the
previous build refuses a migrated ledger; that copy is the way back
([docs/LEDGER.md](docs/LEDGER.md#going-back-to-the-previous-build)).

`gru reset` is the clean fresh start. Stop the service first (`gru stop`); reset
lists what it will do and asks (or pass `--yes`). It removes every GC lane
from the repository that registers it (`git worktree remove --force
--force`, then `git worktree prune`) and deletes the data directory's
contents except `config.toml`, the install's own files and any worktree of
yours in it (with its repository when that is there too), the ledger last; a service started meanwhile refuses to open
its ledger until reset ends. `gru/*` branches go only with
`--delete-branches` and `refs/gru/*` only with `--delete-refs`; your own
branches, worktrees and files are never touched
([docs/WORKTREES.md](docs/WORKTREES.md#7-expiry-moved-repositories-and-reset-427)).

Open `http://127.0.0.1:7665`, enter the pairing token from the wizard
(or scan the QR from an already-paired device). To pair a phone, bind
the machine's LAN address (v1 is LAN + token only — no TLS, never
expose it to the WAN). Unauthenticated `GET /health` answers liveness
only (service/version/health signal); the full operator payload
(workspace paths, install fingerprint, supervision detail) requires
the pairing token — a deliberate disclosure limit on the pairing
surface. Service management, supervision behavior, the emergency
console, forensics and backups:
[docs/OPERATIONS.md](docs/OPERATIONS.md).

## Documentation

| Doc | What it covers |
|---|---|
| [SPEC.md](docs/SPEC.md) | the product constitution — 19 locked rulings |
| [CONFIG.md](docs/CONFIG.md) | configuration reference (schema + validation) |
| [OPERATIONS.md](docs/OPERATIONS.md) | running it: services, emergency console, forensics, backups |
| [CHAT.md](docs/CHAT.md) | the single-Gru chat socket protocol + reconnect contract |
| [BOARD.md](docs/BOARD.md) | the live board dashboard + transcripts |
| [FOR-YOU.md](docs/FOR-YOU.md) | the FOR YOU card standard: plain words for a non-technical owner |
| [PLAN-ROOM.md](docs/PLAN-ROOM.md) | planning a project inside GC: plans, the Blueprint, the question deck, decision boards |
| [GAME-DEV.md](docs/GAME-DEV.md) | game development mode: when to turn it on, task profiles, decision boards, checklist and game review lenses |
| [LEDGER.md](docs/LEDGER.md) | the SQLite ledger of record |
| [FLOW.md](docs/FLOW.md) | the dispatch flow: briefing → lanes → review waves |
| [WORKTREES.md](docs/WORKTREES.md) | the worktree manager (preserve-first sweeps) |
| [ONBOARDING.md](docs/ONBOARDING.md) | onboarding heists: a manifest PR for each managed repo that has none |
| [RUNTIMES.md](docs/RUNTIMES.md) | runtime adapters, capabilities, session store |
| [SUPERVISION.md](docs/SUPERVISION.md) | supervision, notifications, OS service install |
| [ROLES.md](docs/ROLES.md) | the six product-native roles |
| [UI.md](docs/UI.md) | the web front-end + design system |
| [EPICS.md](docs/EPICS.md) | epic/story plan (v1 scope) |

## Development

```bash
npm install
npm test        # full gate: lint + typecheck + build + fast + heavy + web
npm run build   # prerequisite for the standalone phase commands below (dist-dependent suites)
npm run test:backend        # fast suites (30s test/hook budget, up to 4 workers)
npm run test:backend:heavy  # process-heavy integration suites (120s budget, up to 2 workers)
npm run test:backend:heavy -- test/perkins-whole-review.test.ts  # debug one heavy file
npm run wizard  # fresh wizard; use -- --force to replace config with backup
```

The backend suite is routed by real workload. Fast unit/in-process suites keep
the 30s ceiling; the process-heavy integration files (real install/build
pipelines, spawned services and CLIs, PTY, git worktree/review flows) are
listed with per-file reasons in `test/helpers/test-budgets.ts`, run at a 120s
ceiling, and are capped at two workers. Both phases run sequentially inside
`npm test`, so the aggregate worker count never exceeds the verification
scheduler's single global budget. `npx vitest run` alone runs the fast phase;
use `npm run test:backend:heavy` for the classified files. Both standalone
phases assume `npm run build` has run first — several suites boot `dist/`
artifacts — while `npm test` builds before either phase.

CI ([.github/workflows/ci.yml](.github/workflows/ci.yml)) is the authoritative full gate — on every pull
request and push to `main` it runs each phase of `npm test` (lint, typecheck, build, fast backend, heavy
backend, web) plus the browser e2e, with the backend phases sharded across runners so the heavy,
two-worker-capped phase finishes in minutes instead of serialising into one 27-minute job. Nothing is
filtered by path or label, so a pull request and a landed commit get identical coverage; dispatch lanes
verify only their narrow suites locally.

The default test suite runs fully offline (stub model provider, stubbed
claude CLI double, fixture PATHs). Opt-in live smoke tests and the
fresh-machine install rehearsal are env-gated — see
[docs/RUNTIMES.md](docs/RUNTIMES.md) and
[docs/OPERATIONS.md](docs/OPERATIONS.md#install-rehearsal).

## License

MIT — see [LICENSE](LICENSE).

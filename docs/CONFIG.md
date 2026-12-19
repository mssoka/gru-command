# Configuration reference

Gru Command keeps all instance state in one per-user directory — by default
`~/.gru-command/`, never inside the workspace root. Configuration lives in
`config.toml` inside that directory.

## Locating the instance dir

| Source | Rule |
|---|---|
| `GRU_COMMAND_HOME` env | If set (and absolute), that directory is the instance dir. Intended for tests and multi-instance setups. An empty or relative value is rejected at startup. |
| Default | `~/.gru-command/` |

The config file is always `<instance dir>/config.toml`.

## The setup wizard

The setup wizard (`npm run wizard`, or `node dist/wizard/main.js`) is
the supported installation path. It reads prompts from `/dev/tty`, so a
`curl | bash` install remains one invocation, probes runtime CLIs, defaults new installs to Claude Code (`pi` stays selectable; a missing CLI for the chosen runtime stops setup with the fix, never a silent fallback; an existing config keeps its runtime), offers
real Git repository directories as candidates, validates selected Git roots
and GC worktree setup without provisioning or inspecting independent BMAD
([BMAD-RUNTIME.md](./BMAD-RUNTIME.md)), and writes the same **complete
teaching config** as the generator below. The exact selection is persisted
as root-level `managed_repos`; discovery does not enroll unselected siblings.
It then checks each selected repository's origin for a GC manifest and asks
once whether to onboard the ones without
([ONBOARDING.md](./ONBOARDING.md#installer-consent)).
Every concrete default is active; optional role/runtime overrides are shown
commented because activating a placeholder would change precedence. Interactive
setup excludes linked repo entries from choices; explicit headless selection
of a linked repo still fails before writes.

True headless use is explicit: `--no-interact` accepts documented
defaults, and optional `--answers '<json>'` may contain only non-secret
choices. Invalid answers fail before config writes. Neither path
replaces an existing config without `--force`; force first creates a
timestamped 0600 backup and aborts if backup creation fails. A re-run
is round-trip safe: existing config values become the prompt defaults
(`--answers` keys, when explicitly provided, win), every section the
wizard does not prompt for is carried forward as-is, and a malformed
existing config fails loud instead of being silently replaced.

Generate without the rest of onboarding using:

```bash
npm run config:generate                 # writes <instance>/config.toml
npm run config:generate -- --force      # backup, then atomic replacement
```

`docs/example.config.toml` is copy-only documentation. Editing it never
changes the running application.

The instance dir also carries state that is NOT config and has no keys
here: `sessions/`, `chat/`, `logs/`, `ledger/`, `worktrees/` and
`worktree-preserves/` (job lanes and swept-out deliverables —
[WORKTREES.md](./WORKTREES.md)), and `uploads/` (the attach-flow home,
created at boot — SPEC ruling 19). The Perkins App credential bundle is
also instance state: it is read from `perkins/` under the instance dir
(the directory holding this file), with `<data_dir>/perkins/` honored as
a fallback for relocated deployments — see
[PERKINS-APP-PUBLICATION.md](./PERKINS-APP-PUBLICATION.md).

## Managed repositories

`workspace_root` is a shared project directory and may contain unrelated
repositories. `managed_repos` is the explicit subset Gru Command treats as
managed (including overview membership and intake root validation);
names are exact direct-child directory names relative to `workspace_root`,
for example:

```toml
workspace_root = "~/code"
managed_repos = ["project-a", "project-c"]
```

A missing `managed_repos` field in an older config and an explicit empty list
both mean **no managed repositories**. Discovery only supplies installer
choices; new siblings are never enrolled automatically. To configure an
existing installation, choose the intended names yourself, edit the live
`<instance>/config.toml` list without changing unrelated settings, save it,
and run `gru restart` to apply it. No selection is
inferred or written for you, and there is no hot reload. A selected but
unavailable directory stays selected and is shown as unavailable rather than
being replaced by another workspace child. Existing jobs and history are not
removed when the overview list changes.

### Settings GC writes

Besides the new defaults an update brings ("New defaults for existing
installs"), GC changes `config.toml` itself in one case: when the owner
approves the build of a plan that has no repository, GC creates it and
adds its name to `managed_repos` ([PLAN-ROOM.md](./PLAN-ROOM.md), "A plan without a
repository"). That approval is the owner's choice of the name. The running
service takes the name at once, without `gru restart`.

The edit changes only `managed_repos`, a list on one line or over several,
with its comments; every other byte of the file stays as it was. The
previous file is kept beside it first, as
`config.toml.before-repo-<name>-<time>`, and the new one replaces it
through a temporary file. GC loads the edited file before writing it and
writes it only when it changes nothing but that list and lists the name. A
name already listed writes nothing, so the step can run again. A new line
in the list ends as the line before it does. GC checks before the press
that the edit can be made and that it may write the file, the folder it is
in and, for a link, the link's folder. A file the owner made read-only is
theirs: GC refuses it and never rewrites it. When it can't, GC says so
instead of creating anything, without a path: "GC can't add pantry-pal to
its settings file, config.toml: the file is read-only. Add pantry-pal to
managed_repos in that file yourself, then check again." That works
whatever the cause: the step finds the name listed. A symlinked
`config.toml` keeps its link: the file it points at is replaced, and the
previous file is kept beside the link.

If the name later leaves the list (an editor saving an older copy, say),
the plan's build stops with "Pantry Pal's repository, pantry-pal, is not
one GC manages now, so its build can't start: put pantry-pal back in
managed_repos in GC's settings file, config.toml, and restart GC, then
approve again."

The overview reads GitHub origins through the `gh` login and GitLab origins
(`gitlab.com`, or a self-hosted host whose first label is `gitlab`) through the
`glab` login; GC never reads or handles a GitLab token. Run `glab auth login`
(add `--hostname <host>` for a self-hosted host) with a token that has the
`read_api` or `api` scope, and confirm with `glab auth status`. No environment
variable and no `gru restart` are needed. A row on a host glab is not logged in
to, or with glab not installed, reads unavailable and names `glab auth login
--hostname <host>`; a login without `read_api` or `api` fails that host's rows
as an auth failure. GitHub rows are unaffected either way. Origins on any other
host read `Not linked (unsupported code host)`. See [BOARD.md](./BOARD.md) for
what each row shows.

Perkins GitLab delivery is separate and unchanged: it still uses `GITLAB_TOKEN`
with the `api` scope ([FLOW.md](./FLOW.md)). The same token also reads a GitLab
merge request's head pipeline once per review round, as the exact-head CI
evidence ([REVIEW-INPUTS.md](./REVIEW-INPUTS.md#gitlab-merge-requests)); with
no `GITLAB_TOKEN` or `GL_TOKEN` that block reads `UNAVAILABLE`
(`token-missing`). Set it in the service's environment, for example through
[`[env]`](#service-environment-env). glab itself prefers a `GITLAB_TOKEN` set in the service's environment over its
stored login, so when that variable is set the overview reads with it too.

## Service environment (`[env]`)

The installer regenerates the service unit (the launchd plist or the systemd
unit) on every update, so a variable you add to the unit by hand is lost the
next time you run `gru update`. Put such variables in `config.toml` instead:

```toml
[env]
GITLAB_TOKEN = "replace-locally"
CUSTOM_SERVICE_OPTION = "enabled"
```

The section is optional. Without it, nothing changes.

- **Who gets the values.** The service itself, from its boot step on (right
  after its modules load), and every process it starts (agents, git, gh, glab, verification
  commands), except the provider keys and the Break Room GIF key below,
  which only the service reads. GC's usual child-process filtering still
  applies on top.
- **Precedence.** The environment the service starts with wins. A name the
  service unit (or whoever starts the service) already sets keeps that
  value, even when the value is empty. `[env]` only supplies names that are
  not set at all. The unit always sets `GRU_COMMAND_HOME`, `PATH`, and on
  macOS `GRU_COMMAND_REVIEW_PYTHON`, so `[env]` cannot change those. The boot
  log line lists the names `[env]` supplied and the names the inherited
  environment kept (`config_env`). It shows names only, never values.
  Precedence is per name: a program that reads one of several names can
  pick an `[env]` name over a different name the unit sets. Perkins reads
  the GitLab token as `GITLAB_TOKEN`, then `GL_TOKEN`; gh prefers `GH_TOKEN`
  to `GITHUB_TOKEN`; the Claude CLI prefers `ANTHROPIC_API_KEY` to a login.
- **Reserved names.** `GRU_*` names and `HOME` are refused, in any letter
  case. GC uses them to select the instance, its config and the port and to
  carry lane and review authority, and those come only from the unit and
  from GC itself. `[env]` can never move the service to another instance or
  config: the config file is chosen before `[env]` is read.
- **Decision provider keys.** `OPENROUTER_API_KEY` and `TYPESAFE_API_KEY`
  in `[env]` reach Jev's credential lookup, exactly like the same variables
  set in the service unit. They take precedence over the
  `credentials/<slot>.key` files. They never reach a process the service
  starts. `node dist/decisions/cli.js status` and `check` read them the
  same way.
- **Break Room GIF key.** `GIPHY_API_KEY` in `[env]` (or set by the
  service unit, which wins as for any name) supplies the GIPHY beta key the
  browser uses for the crew rail's Break Room card
  ([UI.md](./UI.md#views)). GIPHY requires the call to be client-side, so
  the key is sent to paired browsers through the board snapshot. The boot
  step reads it and removes it from the environment, so it never reaches a
  process the service starts (agents, hooks, test runs). Use a dedicated
  beta key and keep the config private as with any `[env]` value. With a
  key, the daily card's writer (`[lessons] daily_card_writer`) also asks
  for the GIF's moods; without one it writes the line alone.
- **When it applies.** The service reads `[env]` once, at boot, right after
  it loads the config and before it starts any provider, client or child
  process. Every boot reads it: `gru start`, `gru restart`, `gru update`,
  login or reboot starts, the service manager restarting a crashed service,
  and a direct `node dist/main.js`. An edit takes effect at the next start
  or restart; there is no hot reload. An edit that makes the file invalid
  is still noticed at once, as in any other section: Jev's config watcher
  re-reads the whole file, and while it is invalid Jev (if enabled) falls
  back to deterministic routing with the reason `config_invalid`.
  Variables Node.js reads as it starts
  (`NODE_OPTIONS` or `NODE_EXTRA_CA_CERTS`, for example) take effect only in
  the processes the service starts: `[env]` is read after the running
  service's Node.js has started.
- **Literal values.** Values are plain strings. There is no `$VAR`
  expansion and no shell. Names must be valid environment variable names
  (letters, digits and underscores, not starting with a digit). Values must
  be strings without a NUL character; an empty string is allowed. The whole
  table is limited to 64 KiB of names and values, because every process the
  service starts carries it; put large data in a file and set its path.
- **Checked before starting.** `gru start`, `gru restart` (with or without
  `--now`) and `gru roll` load the config first and refuse when it is
  invalid, leaving the service as it is. The service runs the same check
  when it boots. `gru update` and a roll started from the board do not
  check first. That matters only after an edit nothing has checked yet:
  the running service keeps the config it loaded, so the update's restart
  is the first boot to read the edited file. It refuses it, and the service
  stays down while launchd (about every 5 s) or systemd (about every 2 s)
  retries; it comes back once the file is fixed (`gru start` if not).
- **Plaintext secrets.** `[env]` is not an encrypted secret store. Values
  sit in `config.toml` in plaintext, so the file must be private to you:
  `chmod 600 ~/.gru-command/config.toml`. If the file holds `[env]` values
  and its group or others have any access, GC refuses it. The setup wizard
  writes the file `0600`. GC never prints the values. Validation errors name
  the field, never its value. TOML syntax errors give the line and column
  without quoting the file. Neither the API nor `gru status` shows them.
- **Updates keep it.** `gru update` (`install.sh --update`) never rewrites
  `config.toml`, and the one change a following start may make (a
  [default upgrade](#new-defaults-for-existing-installs)) leaves `[env]`
  byte for byte. Re-running the setup wizard writes `[env]` back, with its
  values, and keeps a private backup of the previous file. A variable that a
  past update already removed from the unit cannot be recovered by this
  feature: add it to `[env]` again.

## Load & validation behavior

- **No config file** → the service boots on the documented defaults below.
- **Any parse or schema error** → the service **refuses to start** and exits
  non-zero with an error naming the file, the offending field, and what was
  expected (fail-loud; no partial boot, no silently ignored keys).
- Unknown keys are rejected at every level — this catches typos early
  instead of letting a misconfigured field silently fall back to a default.
- `~` and `~/…` expand to the user's home directory in path fields.
- All path fields must resolve to absolute paths after expansion.
- **`data_dir` must not live inside `workspace_root`** (and must not equal
  it) — instance state stays out of the shared workspace tree (SPEC ruling 7).
- Model policy: `[models].default` and `[thinking].default` may be empty
  or `"default"` (both mean "the runtime harness's own" — SPEC ruling
  16); any `[models.roles]` / `[thinking.roles]` override must be a
  non-empty string when present — an empty override is meaningless; omit
  it instead.

## Game development mode and task profiles

For the owner guide — when to turn game mode on, a walkthrough of a game
plan, decision boards, the game test checklist, repo `[[test_check]]` rules
and game review lenses — see [GAME-DEV.md](./GAME-DEV.md). This section is
the `config.toml` reference for the same feature.

Game mode is explicit per managed repository. Nothing is inferred from
engine files, assets or model names. It is off by default: every repository
is a software repository with today's prompts and workflow. To opt a managed
repository in, name it exactly as in `managed_repos`:

```toml
[game_dev]
repos = ["my-game"]
```

An unknown name (not in `managed_repos`) or a duplicate fails at startup with
the field named. The one other way in is the owner's: a plan started with no
repository and **This is a game** ticked on New plan is a game plan, and the
repository GC creates for it counts as a game repository until you list it
here (GC proposes the line when it creates it and never edits this file;
docs/GAME-DEV.md, "A new game with no repository yet"). Game mode adds a `GAME DEV` marker in the Plan room and on
the board, the game-dev build playbook for its build minions, Margo's game
planning template and game build-plan heist profiles, the game test checklist
(planned at job handoff, frozen with the review, shown on the job/FOR YOU/PR
body) and the game review lenses in Perkins (with `reviewer` as the default
lens model). A software repository gets none of those instructions, checklist
items, lenses or extra reads, and the mode lookup is held in memory (the loaded
config, plus the game plans' repositories read once at startup and kept as
GC creates them), so software paths do no extra queries or disk reads.

Task profiles are config-driven bindings under `[game_dev.profiles.<name>]`,
each a complete runtime/model/thinking binding. They are game-dev only: the
decision provider profiles under `[decisions.providers.<name>]` (and the
surfaces that route to them under `[decisions.surfaces]`) are unrelated and
keep their names. Built-in defaults for game work are:

| Profile | Runtime | Model | Used for |
|---|---|---|---|
| `designer` | `claude-code` | `fable` | design, model/art exploration, visual and audio direction |
| `engineer` | `claude-code` | `opus` | code, systems, tools, tests |
| `reviewer` | `claude-code` | `opus` | game review lenses (the default lens model) |
| `quick` | `claude-code` | `sonnet` | small mechanical changes and fixes |

A built-in profile applies only where its role (minion for `designer`,
`engineer` and `quick`; perkins for `reviewer`) runs on claude-code. Where
that role runs on pi, a built-in profile you have not set under
`[game_dev.profiles.<name>]` uses that role's runtime, model and thinking
level. A profile you set always wins. So a Pi-only install builds and
reviews game work on the roles it already runs, and a config regeneration
keeps every profile you set, even one written with the built-in values.

`runtime` must be `"claude-code"` or `"pi"`. `model` uses the runtime
reference syntax (`"default"` inherits the runtime/role default, otherwise a
claude-code CLI model name, or for `pi` a `"provider/model"` that your Pi
setup serves, for example `"my-provider/my-model"`). `thinking_level` is
optional and must be valid for the chosen runtime or `"default"`. Invalid
profiles fail at startup. When any repository is in game mode, GC also looks
up the runtime CLI (`claude` or `pi`) of each profile you set under
`[game_dev.profiles.<name>]` on `PATH` at startup (a built-in you have not
set runs on its role's runtime); a
missing one does not stop the service: GC posts one owner notice naming the
profiles and the CLI (cleared at the first start that finds it), and the
waves show "not installed" beside those profiles. A heist given such a
profile still fails when its minion starts, naming the profile. An owner can override a built-in profile (for
example `designer` on `pi` with an explicit provider/model) or add a new one;
a config regeneration preserves active `[game_dev.profiles.<name>]` overrides
and custom profiles:

```toml
[game_dev.profiles.designer]
runtime = "pi"
model = "my-provider/my-model"
thinking_level = "high"
```

A top-level `[profiles.<name>]` table is refused at startup with a message
pointing at `[game_dev.profiles.<name>]`.

The resolved runtime, model and thinking level are chosen once when a heist's
job is dispatched and recorded with it; resume, retry and supervisor restarts
reuse that exact assignment. If a profile or its model cannot resolve, the
job fails loud naming the profile instead of falling back to another model.
In a game plan every build heist carries a `profile` (`designer`, `engineer`
or `quick`); the owner sees it on the waves and can override it before
approving the build. Software plans reject a heist `profile`.

Game review lenses use the `reviewer` profile by default. A per-lens override
may name any configured profile, and is validated at config load against the
game lens ids (`blind`, `verification`, `correctness`, `sim`, `consistency`,
`performance`, `frames`, `words`, `rulings`, `balance`, `sound`, `input`) and
`[game_dev.profiles.<name>]`. Write it either inline or as a
`[game_dev.lens_profiles]` table; a config regeneration preserves an active
one:

```toml
[game_dev]
repos = ["my-game"]
lens_profiles = { frames = "art-reviewer", sound = "audio-reviewer" }

# Or the table form:
# [game_dev.lens_profiles]
# frames = "art-reviewer"
# sound = "audio-reviewer"

[game_dev.profiles.art-reviewer]
runtime = "claude-code"
model = "opus"

[game_dev.profiles.audio-reviewer]
runtime = "pi"
model = "my-provider/my-model"
```

Lenses without an override inherit the `reviewer` profile's runtime/model.
The lens models are resolved once at review preflight/freeze and frozen with
the round; a profile, model or lens pack change after freeze refuses reuse
with a named error that a new review is required. Unknown lenses, unknown
profiles or a malformed `lens_profiles` table fail at startup.

## New defaults for existing installs

An update never regenerates `config.toml`, and a generated file writes
every key out. So a release that changes a default ships a **default
upgrade** with it, and the service applies it to your file at its next
start, before it loads the config. `gru update`, `gru roll` and the
board's Update Now button all end in that start. No `gru` command applies
it. Upgrade 1 turns on [Silas's autopilot](#silas-autopilot-on-by-default)
in a file that never changed it. Upgrades 2 and 3 change no value: they add
the settings your file does not have yet, as comments
([below](#new-settings-for-existing-installs)).

- An upgrade covers settings that belong together. It applies only while
  **every one of them still holds an old default** (a key the file does not
  have counts as one). A setting can have more than one when a generated
  file could hold either: for upgrade 1 the rules table is untouched when it
  is empty or holds only the generated `verification-repair = "off"` line.
  If you changed any of them, all of them stay as they are.
- Only the values change. Comments, order and every other line stay
  byte for byte as they were. A key the file does not have is not given a
  value: the new built-in default already applies to it. (It may be added
  as a comment; see the next section.)
- **The stamp.** `defaults_version` records the newest upgrade the file
  has been checked against (no line means 0). It moves even when an upgrade
  was skipped, so each one is considered once: set a value back afterwards
  and no later start touches it. A new install is generated with the newest
  version. Leave the line as it is.
- **The backup.** Before anything is written, the previous file is copied
  beside `config.toml` as `config.toml.before-defaults-<version>-<UTC time>`,
  with the same permissions (it holds your pairing token). The new file
  then replaces the old one in one atomic rename.
- **A setting that cannot be changed safely.** A value is rewritten only
  where it is a plain `key = value` line. If one of an upgrade's settings is
  written inside an inline table or spread over several lines, that whole
  upgrade is skipped and named for you to change by hand. Later upgrades
  still apply, and the stamp moves.
- **What you see.** The service log and a `config.defaults-applied` ledger
  event name each change with its old and new value, each skipped upgrade
  with its reason, and the backup. Values of keys whose names look secret
  are hidden. When a value changed, or a setting is yours to change by
  hand, the board's FEED carries one notice with the lines to use. What is
  still to be told waits beside the config in an owner-only record
  (`config.toml.defaults-pending-*.json`) from before the file is replaced
  until it is posted, so a start that ends early tells you at the next one.
- **Undo** by putting those lines back, leaving `defaults_version` as it
  is, then `gru restart`. Copying the whole backup over `config.toml` also
  restores the old stamp, so the next start applies the upgrade again.
- **It never stops the service.** The new text must differ from the old in
  exactly the intended values and the stamp, and must load. On any failure
  the file is left as it was, the log names the error
  (`ConfigDefaultsError`), the service starts on the unchanged file, and
  the next start tries again. A temporary file a killed start left behind
  is removed at the next one; backups are never removed.
- **A new setting that is off** ships no value change: nothing changes
  until you write it. `"reviewed"` under `[merge.repos]` is one. Its lines
  still reach your file as comments.
- **Rolling back** to a build from before `defaults_version` existed: that
  build refuses the unknown key, so delete the line (or restore the backup)
  first. The same holds for a `[ledger]` table and a build from before it
  existed; an update adds `[ledger]` only as comments, which every build
  ignores. Going back after an update that migrated the ledger also needs
  the ledger's copy ([LEDGER.md](./LEDGER.md#going-back-to-the-previous-build)).

## New settings for existing installs

A new install's `config.toml` lists every setting with its explanation. An
update adds the ones your file does not have yet, so you see them in your
own file and not only here. It is the same step as above, at the same
start, with the same backup, stamp and notice.

- **Always as comments.** Every added line starts with `#`, so your file
  reads exactly as before and GC goes on using the same values: a setting
  that was on by default, such as automatic merging, stays on. The proof
  above checks it: the new file must hold the same values as the old one,
  but for `defaults_version`. For `[merge]` this matters twice: an active
  `auto` line would count as your answer and skip the FOR YOU card and its
  first-day wait.
- **In the generator's words.** The lines are taken from the file a new
  install gets, explanation included, so the two read the same. Each
  setting line shows GC's default, a suggestion or an example, and its
  explanation says which. Removing the `#` in front of a default changes
  nothing (but an `auto` line under `[merge]` counts as your answer, as
  above); in front of a suggestion or an example it does. The suggestions:
  the caps of 3 under `[pacing]` (GC's default is no cap) and each Jev
  surface's `mode = "shadow"` (a surface with no mode runs the older way
  its explanation describes). The examples: the repository names under
  `[merge.repos]` and `[merge.wait]`, the provider under
  `[pacing.providers]` and a role's own model under a runtime.
- **Where they go.** A whole section you do not have goes to the end of the
  file. A setting of a section you have goes to the end of that section.
  To change one, remove the `#` in front of its setting line (and its
  section line, when the section is new), edit the value, then
  `gru restart`. The explanation lines stay comments. In a runtime section
  that is commented out as a whole (`# [runtimes.pi]`), a setting line
  starts with `# #`: remove both, and the `#` in front of the section
  line.
- **What counts as having it.** A setting is left alone when your file has
  it in any way TOML allows: active or commented out, as a dotted key
  (`merge.auto = "off"`), in an inline table (`merge = { auto = "off" }`)
  or with a quoted name (`["merge"]`). A comment that only mentions a
  section in a sentence does not count. When it is in doubt where a setting
  would go (its section is written only inline, or commented out in two
  places), it is not added.
- **Once.** The stamp moves past the upgrade, so lines you delete are not
  added again. Copying the whole backup back restores the old stamp, and
  the next start adds them again.
- **Never added:** a line that would mislead once its `#` is removed: a
  secret (so no `[env]`, whose only line is a token), a path of this
  machine, a value made at random at install, and what you chose in the
  wizard (the repository list).
- **What you see.** The board's FEED says, in one line, which settings
  were added, for example: "GC wrote these settings into your config file
  as comments: Margo's settings and automatic merging. The comments change
  nothing: GC goes on using the same values for them." One name can cover
  several keys; the log and the `config.defaults-applied` event list each
  key.

For whoever changes the generator: a file stamped with an upgrade never
gets that upgrade again, so a setting the generator learns needs a **new**
`DEFAULT_UPGRADES` entry with the next version. It names the setting in
`add` (its table when the whole section is new, else the key) with plain
words for the owner, and its own list,
`test/fixtures/config-defaults/upgrade-<version>.txt`, holds every
setting it covers. A test fails while the generated file writes a setting
that neither v1.0.0's file, nor an upgrade's list, nor the short list of
settings never added (`never-added.txt`, each with its reason) holds, and
when an upgrade's list no longer matches the digest the test pins for it. Refresh that digest only for an upgrade
that is in no release yet. Upgrade 2 covers what the generator wrote by
then that a file it generated since v1.0.0 can lack. Upgrade 3 covers
game-dev mode and its nested task profiles (`[game_dev]` and
`[game_dev.profiles.*]`).

## Schema

The block below is GENERATED from `src/config-reference.ts` — the same
module that renders the wizard's `config.toml`, so the documented schema
and the emitted config cannot drift. Regenerate with `npm run config:docs`;
the test suite fails if the committed block ever diverges. Uncommenting an
example line activates that override.

<!-- BEGIN GENERATED CONFIG REFERENCE — source: src/config-reference.ts; regenerate: npm run config:docs -->
```toml
# Gru Command configuration.
# This is the live file read from <instance>/config.toml — and it doubles
# as the reference: every documented section is present with its default
# and a one-line purpose comment. Full per-runtime semantics (binding, session flags, effort mapping, resolution order): docs/RUNTIMES.md.
# Edit values in place, then apply them with `gru restart`.

# Shared project directory; it may also contain repositories Gru Command does not manage.
workspace_root = "~/code"
# Explicit project directory names relative to workspace_root; only these are managed.
# An empty list manages none. Add names here deliberately, then run `gru restart`.
managed_repos = ["project-a", "project-c"]
# Root: per-instance state. ~-anchored so a restored config re-anchors to
# the NEW machine's home — an absolute machine-specific path would
# redirect all state to the old machine on restore. Explicit
# GRU_COMMAND_HOME setups emit their exact absolute dir by design.
data_dir = "~/.gru-command"
# New default settings this file has been checked against, applied at service start; leave this line as it is.
defaults_version = 5

[server]
# Bind address. Loopback is safest; use a LAN address (or 0.0.0.0 for all
# interfaces) only on a trusted LAN. v1 has no TLS.
host = "127.0.0.1"
# Listen port; 0 chooses an ephemeral port. Integer 0–65535.
port = 7665

[auth]
# Pairing token for authenticated browser/WebSocket access. Keep this file private.
token = "a-random-pairing-token"

# [env]
# Optional variables for the service and every process it starts, such as
# a token a CLI the service runs reads. The service unit's own environment
# wins for any name it sets (an empty value too); [env] fills the rest.
# Literal strings, no expansion; GRU_* names and HOME are reserved. Read once per
# boot: apply an edit with `gru restart`. Values are plaintext, so this
# file must stay private to you (chmod 600; [env] values in a file others
# can read are refused).
# GITLAB_TOKEN = "replace-locally"

[runtimes]
# Session host runtime: "claude-code" (default for new installs) or "pi".
# Existing installs keep whatever is set here; switch by editing this line.
default = "claude-code"

[runtimes.roles]
# Optional per-role runtime overrides (valid roles: gru, silas, minion, perkins, bob, margo);
# omitted roles inherit runtimes.default.
# gru = "claude-code"
# silas = "claude-code"
# minion = "claude-code"
# perkins = "claude-code"
# bob = "claude-code"
# margo = "claude-code"

[models]
# Default model reference. pi takes an explicit "provider/model" reference as-is. claude-code is always Anthropic and needs no provider: use the CLI's own names ("opus", "claude-opus-5-5"); a provider segment, if present, is stripped for its --model flag (bedrock-style dotted ids survive: "bedrock/us.anthropic.x" → "us.anthropic.x"); a shared [models] entry naming another provider is a pi reference that claude-code passes over, unless its id has an Anthropic cloud shape (Bedrock "[region.]anthropic.…", Vertex "claude-…@YYYYMMDD"); resellers serving Claude under their own ids ("github-copilot/claude-…") are passed over too, as is a pi-only shared [thinking] level ("minimal"). The literal "default" means the runtime's own configuration (SPEC ruling 16).
default = "default"

[models.roles]
# Optional per-role model overrides (valid roles: gru, silas, minion, perkins, bob, margo);
# "default" means the runtime's own for that role. Per-runtime
# inline-table overrides live under [runtimes.<id>.roles].
# gru = "default"
# silas = "default"
# minion = "default"
# perkins = "default"
# bob = "default"
# margo = "default"

[thinking]
# Default thinking level. "default" delegates to the runtime; explicit
# levels are runtime-specific (pi: minimal/low/medium/high/xhigh/max; claude-code: low/medium/high/xhigh/max/ultracode).
default = "default"

[thinking.roles]
# Optional per-role thinking overrides (valid roles: gru, silas, minion, perkins, bob, margo); per-runtime
# inline-table overrides live under [runtimes.<id>.roles].
# gru = "default"
# silas = "default"
# minion = "default"
# perkins = "default"
# bob = "default"
# margo = "default"

# [runtimes.pi]
# # Optional runtime-wide policy; omitted keys inherit [models]/[thinking].
# # Thinking levels accepted: minimal | low | medium | high | xhigh | max.
# # pi takes an explicit "provider/model" reference as-is. claude-code is always Anthropic and needs no provider: use the CLI's own names ("opus", "claude-opus-5-5"); a provider segment, if present, is stripped for its --model flag (bedrock-style dotted ids survive: "bedrock/us.anthropic.x" → "us.anthropic.x"); a shared [models] entry naming another provider is a pi reference that claude-code passes over, unless its id has an Anthropic cloud shape (Bedrock "[region.]anthropic.…", Vertex "claude-…@YYYYMMDD"); resellers serving Claude under their own ids ("github-copilot/claude-…") are passed over too, as is a pi-only shared [thinking] level ("minimal"). The literal "default" means the runtime's own configuration (SPEC ruling 16).
# # Full per-runtime semantics (binding, session flags, effort mapping, resolution order): docs/RUNTIMES.md.
# # model = "default"
# # thinking_level = "default"
# # On an unknown model, allow ONE bounded network catalog refresh before
# # failing; set false for a strictly offline catalog.
# # model_refresh = true
# # model_refresh_timeout_ms = 10000

# [runtimes.pi.roles]
# # Optional per-role inline tables (at least one field when uncommented).
# # Example: minion = { model = "default", thinking_level = "low" }
# # gru = { model = "default", thinking_level = "low" }
# # silas = { model = "default", thinking_level = "low" }
# # minion = { model = "default", thinking_level = "low" }
# # perkins = { model = "default", thinking_level = "low" }
# # bob = { model = "default", thinking_level = "low" }
# # margo = { model = "default", thinking_level = "low" }

# [runtimes.claude-code]
# # Optional runtime-wide policy; omitted keys inherit [models]/[thinking].
# # Thinking levels accepted: low | medium | high | xhigh | max | ultracode (mapped to the CLI --effort; anything else fails loud at spawn naming the valid set).
# # pi takes an explicit "provider/model" reference as-is. claude-code is always Anthropic and needs no provider: use the CLI's own names ("opus", "claude-opus-5-5"); a provider segment, if present, is stripped for its --model flag (bedrock-style dotted ids survive: "bedrock/us.anthropic.x" → "us.anthropic.x"); a shared [models] entry naming another provider is a pi reference that claude-code passes over, unless its id has an Anthropic cloud shape (Bedrock "[region.]anthropic.…", Vertex "claude-…@YYYYMMDD"); resellers serving Claude under their own ids ("github-copilot/claude-…") are passed over too, as is a pi-only shared [thinking] level ("minimal"). The literal "default" means the runtime's own configuration (SPEC ruling 16).
# # Full per-runtime semantics (binding, session flags, effort mapping, resolution order): docs/RUNTIMES.md.
# # model = "default"
# # thinking_level = "default"
# # MCP servers for non-review sessions: "none" = only the role's tools
# # (like pi); "project" = only the cwd's .mcp.json as committed at HEAD,
# # for roles with a shell; "user" = your own Claude MCP configuration,
# # connectors included, without prompts.
# # mcp = "none"
# # After an agent replies, how long its turn may wait on background work
# # it left running (a test run, a dev server). Each turn is its own CLI;
# # past this, or once a message arrives, GC stops that work and tells
# # the agent in its next ordinary turn.
# # background_wait_ms = 900000

# [runtimes.claude-code.roles]
# # Optional per-role inline tables (at least one field when uncommented).
# # Example: minion = { model = "default", thinking_level = "low" }
# # gru = { model = "default", thinking_level = "low" }
# # silas = { model = "default", thinking_level = "low" }
# # minion = { model = "default", thinking_level = "low" }
# # perkins = { model = "default", thinking_level = "low" }
# # bob = { model = "default", thinking_level = "low" }
# # margo = { model = "default", thinking_level = "low" }

# [game_dev]
# Game-development repositories, by managed_repos name. Empty (the default) means every repository is software.
# Game mode adds the game build playbook, game planning template, task profiles, the game test checklist
# and the game review lenses. It is never inferred from files or models. Optional per-lens review models
# are named in a lens_profiles table mapping a game lens id (frames, sound, ...) to a task profile name.
# For example, with a managed repository named my-game:
# repos = ["my-game"]

# Task profiles for game-dev work only: runtime "claude-code" or "pi"; model is a runtime reference
# ("default" inherits the runtime/role default). For pi, model must name a provider/model your Pi setup
# serves (for example "my-provider/my-model"); claude-code takes a CLI model name. thinking_level is
# optional. A [game_dev.profiles.<name>] table replaces the built-in profile of that name or adds a new one.
# Built-ins: designer (claude-code/fable), engineer (claude-code/opus), reviewer
# (claude-code/opus, the default game review lens model), quick (claude-code/sonnet).
# A built-in applies only where its role (minion for designer, engineer and quick; perkins for reviewer)
# runs on claude-code; where that role runs on pi, a built-in you have not set here uses that role's
# runtime, model and thinking.
# Decision provider profiles are unrelated: decisions.providers.<name> and decisions.surfaces (see below).
# For example, these are the built-in designer values (an explicit thinking_level of "default"
# is the same as leaving it out); uncomment to pin them or edit them:
# [game_dev.profiles.designer]
# runtime = "claude-code"
# model = "fable"
# thinking_level = "default"

[supervision]
# Agent watchdog and crash-loop breaker (see SUPERVISION.md).
enabled = true
# Open turn with no runtime event, no session growth, and no live tool = hung.
turn_silence_ms = 900000
# >= max_restarts within this rolling window trips the breaker.
restart_window_ms = 600000
max_restarts = 3
# Backoff base between failed restart rungs (doubles, capped at 60s).
restart_backoff_ms = 2000

# [pacing]
# Provider pacing: FIFO admission caps for minion and Perkins review
# turns (queued waits are carried in the board snapshot data; live turns are never preempted),
# plus bounded automatic retry for the rate-limit error class
# (HTTP 429, "rate limit", "too many requests", throttling and the
# rate_limit token, so Claude Code's statusless "high load" off-switch
# is retried too). Every automatic retry is recorded as a
# pacing.auto-retry ledger event. A provider policy refusal
# (`cyber_policy`) is never retried or re-admitted, even when its text
# reads like a rate limit.
# Full ledger vocabulary: pacing.queued, pacing.admitted,
# pacing.wait-cancelled, pacing.queued-rollback, pacing.auto-retry,
# pacing.auto-retry-recovered, pacing.auto-retry-exhausted.
# Enabled by default with unlimited admission caps. Suggested starting
# point: cap minion and review turns at 3; 1s backoff, capped at 60s,
# 5 retries.
# max_auto_retries = 0 disables automatic retry (admission caps stay active).
# Caps count MINION and Perkins review turns only: silas/bob/distiller/
# chat core turns are outside this pool (the board view is not a
# provider-wide count).
# max_concurrent_minions = 3
# max_concurrent_review_turns = 3   # 0 = unlimited
# backoff_base_ms = 1000
# backoff_max_ms = 60000
# max_auto_retries = 5
# enabled = true
# Optional provider-keyed extra signatures (global text signatures), for
# example:
# [pacing.providers."<provider-id>"]
# rate_limit_patterns = ["pacing code \\d+"]
# [concurrency] controls resident sessions separately from these turn caps.

[logging]
# service.log size-based rotation.
max_bytes = 10485760
keep = 5

[chat]
# gru.frames.jsonl rotation; reconnect replay spans retained shards.
frame_log_max_bytes = 8388608
frame_log_keep = 3
# Gru awareness wake policy. Wakes OPEN a Gru turn so a critical alert
# is acted on without the user pinging. "action-required" (default) wakes
# for machine-attention rows and for a recorded owner decision Gru owns
# whose follow-through is owed; "all" also for FYI/needs-owner; "never"
# injects context passively before the next turn only (no autonomous
# turn). Each wake is a full model turn (provider tokens + latency).
notify_wake = "action-required"
# Minimum interval between autonomous wakes; candidates inside the
# window coalesce into ONE trailing wake. 0 disables the cap.
wake_min_interval_ms = 300000
# Severity floor for a wake: "info" wakes for every routed row,
# "error" only for error-severity rows.
wake_min_severity = "info"
# Local-time quiet window ("HH:MM-HH:MM", may wrap midnight); wakes
# inside it defer to the window end. Empty string = off.
wake_quiet_hours = ""
# Issue #219 kill switch: an incident covered by an active decision
# (issue #218) defers its wake to that decision's recheck instead of
# opening a turn; breakers, provider walls and needs-owner rows always
# wake. false restores waking for covered incidents.
wake_defer_covered = true
# Code-only FOR GRU mailbox recovery; startup/events/ticks use existing wake gates.
mailbox_reconcile_interval_ms = 300000
# First delivered block after this much quiet time carries a "while you
# were away" digest (wakes, actions, merges, staged PRs). 0 disables it.
morning_digest_gap_ms = 28800000

[worktrees]
# Job/review worktree roots follow data_dir by default; uncomment only to relocate.
# root = "~/.gru-command/worktrees"
# preserve_root = "~/.gru-command/worktree-preserves"
# Budget per one-time bootstrap setup command.
setup_timeout_ms = 120000
# Disk (#427, docs/WORKTREES.md): the board and GET /api/disk show what GC
# uses under data_dir, by category. Over disk_budget_gb (GB of 2^30 bytes),
# GC frees space losslessly: it releases the lanes of finished jobs, deletes
# their review folders, then slims idle lanes. The budget never stops a
# heist. 0 disables it.
disk_budget_gb = 30
# With less than min_free_disk_gb free on the disk, new job and writer-child
# lanes wait in a queue while GC frees space (review lanes never wait).
# 0 disables the floor.
min_free_disk_gb = 10
# "automatic" (default): GC frees space on its own, and releases a finished
# job's lane itself about ten minutes after the job ends, whether or not the
# disk is over its budget (also with the budget and the floor both 0).
# Cleanup goes first: the autopilot (sweep-ack) or Silas releases only a
# lane cleanup has not released after 30 minutes. "proposed" opts cleanup
# out: it frees nothing unasked (over the budget or under the floor it posts
# one FOR YOU card listing each step and the space it frees; Accept runs
# them), and the autopilot and Silas are offered a finished lane at once
# (set sweep-ack = "off" under [silas.autopilot.rules] to keep the
# autopilot from releasing it).
# With [silas] sweep_interval_ms = 0, a lane cleanup could not release
# reaches them at the next wake, which may be later than 30 minutes.
reclaim_mode = "automatic"

[dispatch]
# Bob consolidation knock, due-based like the dream: due at
# lastBobAt + bob_interval_ms from persisted state, so a restart inherits
# the cadence instead of resetting it. 0 disables it. Ships 7 days.
bob_interval_ms = 604800000
# Child workers: a minion on Pi may ask GC for up to four helper
# minions of its own, each tracked on the board. Only Pi can host this;
# on Claude Code the setting changes nothing. false turns it off.
child_workers = true

[lessons]
# Book of Lessons: deliberate journal entries → dream distillation →
# concise bible chapters → progressive-disclosure pointer lines in
# briefings (chapter bodies are never inlined). enabled = false disables
# the dream cadence and pointer injection; the journal API stays
# available because capture is deliberate and must never be lost.
enabled = true
# Dream cadence: due lastDreamAt + interval (ms); a restart waits out
# the remainder instead of resetting it. 0 = no periodic pass. Ships weekly.
dream_interval_ms = 604800000
dream_on_boot = true
# Hard caps (bytes): each chapter file, and the index — the only part
# ever embedded in briefings. The dream trims to fit; when the index
# cannot hold the chapters, the pass fails loud until they consolidate.
chapter_cap_bytes = 4096
index_cap_bytes = 1024
# Maximum pointer lines injected into one briefing/directive.
max_references = 3
# The Break Room card: once a day, one small session on Bob's model
# writes a sentence of plain wisdom for the day's lesson (and, with a
# GIPHY key, the moods for its GIF). false = no call; the card shows
# GC's own words for the lesson's mood.
daily_card_writer = true

[silas]
# Hosted ops session (Silas): closes the delivered→PR→review loop and
# breaks recurring blocker loops. enabled = false hosts no silas slot and
# fires no wakes. There is no review-round cap: while blockers evolve the
# loop continues; the directive/rebrief/escalate thresholds count
# CONSECUTIVE verdict rounds carrying the SAME canonical blocker.
enabled = true
sweep_interval_ms = 300000
# Sweep wake gate (issue #217): a sweep whose digest fingerprint is
# unchanged does not re-wake Silas until this much time has passed
# since the last delivered wake (a bounded safety re-look). 0 = never
# re-wake on an unchanged digest; a changed digest, an event whose
# digest is non-empty, or a passed decision recheck always wakes (an
# empty digest never wakes on its own; a due decision recheck still
# does). One event is excepted: the delivery of a report-type job
# (deliverable review, investigation or artifact) never wakes Silas,
# because the report is for whoever commissioned it. The next sweep, or
# a wake with another cause, reads the digest. The wake prompt carries
# digest DELTA rows plus a pointer to GET /api/silas/digest, and the
# static operating brief (orders, ops surface, skills) is injected
# once per session — re-injected only when the brief hash changes,
# the session handle changes, or a compaction may have dropped it).
unchanged_rewake_ms = 21600000
# GitHub signal poll (POLL-ONLY; webhooks are not built). Once per tick
# every tracked branch is read through authenticated `gh api` — merged
# PR state, mergeable_state conflicts, and check-run conclusions — and
# the state-change mappings apply once per observed change (merged PR
# closes the lane; conflict cascades an fyi notification (mechanical
# tier — Silas coordinates the conflict integration); CI failure posts
# a tiered notification with the run URL; CI green
# records the review-gate signal event). 0 disables the poll; requires
# an authenticated `gh` (see README Prerequisites). Rate-limit headroom:
# calls are capped per tick — at most 3000 of the authenticated 5000/h.
# The same interval also drives the GitLab merge-request poll: one read
# per tracked merge request per tick via `GITLAB_TOKEN` (or `GL_TOKEN`),
# bounded by wall clock (30 s per tick), never by a call count. 0
# disables both polls; without either token each GitLab lane records a
# token-missing read failure and its FOR YOU row stays withheld.
poll_interval_ms = 60000
stall_threshold_ms = 1800000
directive_at = 2
rebrief_at = 3
escalate_at = 4

[silas.autopilot]
# Routine ops steps run in code before Silas is woken, so they cost no model turn
# (issue #243): arming and re-arming reviews, fix directives and re-briefs,
# PR conflict integration, registering a delivered PR, and releasing a finished
# lane (at most three a pass). It is on by default.
# `enabled = false` turns all of it off.
# A rule can be set to "off" or "dry-run" under [silas.autopilot.rules].
# A step that did not finish is not repeated on every pass: a paused release
# waits for its FOR YOU card; a call that failed, a deferred review and a
# failed directive wait for news from the job, or an hour.
# A file generated before this was the default is switched over once, at a
# service start, if it still says `enabled = false` and
# `default_mode = "dry-run"` and sets no rule of its own below (the generated
# verification-repair line does not count while it says "off").
enabled = true
# Issue #443: the mode of every rule without its own entry below, including
# rules added by later releases. One rule is the exception: verification-repair
# stays off, whatever this says, until its own entry turns it on.
default_mode = "enforce"

[silas.autopilot.rules]
# Per-rule mode: "off" (records nothing, calls nothing), "dry-run" (records
# the call it would make) or "enforce" (makes it). A rule listed here
# overrides `default_mode`; `enabled = false` still turns it off.
# Rules: clean-abort-service-restart, verdict-rung-directive,
# verdict-rung-rebrief, verification-repair, pr-conflict-rebase, sweep-ack,
# delivered-pr-register, pr-review-trigger.
# verification-repair is off unless you turn it on: it sends a repair directive
# for every failed verification run, including runs that fail on purpose, so
# it stays off until it can tell them apart.
verification-repair = "off"

[provider_recovery]
# Provider-recovery sensor (owner-approved 2026-09-28): watches EXPLICIT
# temporary provider waits on supported routes (v1: the zai-coding-cn
# GLM coding route), probes each exact provider/model/credential binding
# on a shared bounded cadence (a tiny no-history/no-tools generation,
# ≤64 output tokens, no hidden retries), and on completed producer
# evidence wakes Silas once to claim guarded continuations — no owner
# ACK for eligible waits. The openai-codex route and claude-code lanes
# on the native claude.ai login are checked by read-only usage-metadata
# reads instead (no generation). GLM/Codex are DISABLED BY DEFAULT: owner
# activation is manual. Auth/billing/ambiguous failures and unsupported
# providers stay machine attention: Gru decides the direction and asks the
# owner only through a typed reserved decision.
enabled = false
# claude-code lanes on the native claude.ai login: a usage-limit wall
# waits on the claude.ai usage endpoint and resumes when the window
# resets. ON by default, independent of `enabled`. Off — and always for
# API-key/override contexts — Claude quota walls are left to Gru. Turning
# either switch off hands that provider's open waits to Gru at the next
# boot (an action-required notice per wait; none where the owner already
# holds the lane's stop) — never stranded.
claude_native = true
# Sensor tick (how often routes are re-examined). The check cadence
# itself cannot go below the approved 300 s floor.
tick_interval_ms = 30000
cadence_min_ms = 300000
# Rolling probe budget per route (approval cap: 12/hour; config may
# only lower it). Trustworthy provider Retry-After hints reschedule
# within [cadence_min_ms, retry_after_max_ms].
max_attempts_per_hour = 12
probe_backoff_base_ms = 60000
probe_backoff_max_ms = 1800000
# Bounded false-recovery ladder: after this many recovered-
# then-re-hit continuations the route escalates to Gru (action-
# required) and probing suspends for suspension_ms.
false_recovery_escalate_at = 3
suspension_ms = 21600000
retry_after_max_ms = 3600000
# Finite timeout for one probe I/O (generation or metadata read); also
# bounds the durable pre-I/O reservation expiry.
probe_timeout_ms = 30000
# GLM bounded generation fallback (<=64 output tokens, no history/tools,
# no hidden retries). The owner overlay keeps it DISABLED in production:
# false means GLM checks fail closed (no readiness endpoint exists yet).
glm_generation_fallback = false

[vector]
# Vector's raids (#351, docs/VECTOR.md): Gru-directed adversarial property
# campaigns against code already on the default branch, off the heist path.
# Raids gate nothing: no merge, review or verification waits on one, and a
# raid that finds nothing is never a pass. Raids spend quota, so they are
# off until you opt in: true lets Gru plan raids; false = no candidate list,
# no Gru turn, no Vector session, and a chat raid request is refused.
# A repository opts out with `[vector] enabled = false` in its own
# .gru-command/worktree.toml.
enabled = false
# "proposed": each raid Gru picks waits for your Accept in FOR YOU.
# "autonomous": Gru launches raids without asking (board activity only).
raid_mode = "proposed"
# "proposed": each break-in waits for your Accept in FOR YOU before Gru
# dispatches its fix heist. "autonomous": Gru dispatches it without asking.
fix_mode = "proposed"
# How often code rebuilds the raid candidate list (ms); only a changed list
# costs a Gru turn. 0 = raids only when you ask Gru in chat.
plan_interval_ms = 86400000
# Per-raid budgets, never raised after failures or an empty raid. Each
# attack runs a known-bad and a healthy control before it runs against the
# target, plus a baseline and a fresh replay when it fails, so one round
# costs three to five sandboxed runs. A round starts only while five runs
# are left, so max_runs is at least 5.
max_rounds = 4
max_runs = 16
max_raid_ms = 1800000
# Token cap where the runtime reports usage; when it does not, the round,
# run and time caps still bind and the raid report says so.
max_raid_tokens = 400000
# Raids per repository in any rolling 24 hours: started, waiting to run,
# or ended before starting (refused, or failed before they started).
max_raids_per_day = 2

[pr_media]
# Screenshots and clips in PRs (docs/PR-MEDIA.md): minions submit captures
# of their committed head, GC binds each one to that exact commit, shows
# them on the FOR YOU ready-PR card and writes them into the PR/MR
# description. A capture of an older head is shown as superseded, never
# as current. Captures use mock or seed data only.
# false = the capture API refuses and nothing is shown or published.
enabled = true
# "autonomous": GC writes the description's media section itself (on a
# public repository the media is public). "never": FOR YOU only.
publish = "autonomous"

[onboarding]
# Onboarding heists (#427, docs/ONBOARDING.md): a managed repository whose
# origin default branch has no .gru-command/worktree.toml gets no lane
# setup and no verify command. GC finds those repositories at start (only
# when origin answers; an unreachable origin is never taken as missing) and
# a minion opens a PR adding the manifest, derived from the repository's
# own CI, build files and README.
# "proposed": one FOR YOU card per repository; Accept dispatches the heist,
# Decline is remembered until you ask Gru to propose it again.
# "autonomous": GC dispatches the heist and posts a board FYI row.
# "off": nothing is checked, proposed or dispatched, and the installer's
# consent is not read. An open onboarding heist is still proven before
# review in every mode.
mode = "proposed"

[roll]
# Graceful self-roll drain policy: how long the service waits for
# in-flight review rounds and mid-turn agent sessions to settle before it
# swaps the build and lets the OS service manager relaunch the unit.
# 0 = snapshot the in-flight work and swap now (recovery marks
# interrupted rounds INCOMPLETE and resumes sessions).
drain_timeout_ms = 900000
# Restart the service by itself when its background file and network
# work stops answering (the board still opens, but nothing starts or
# finishes, and only a restart clears it). It waits about 15 minutes to
# be sure, restarts at most once an hour, and leaves a note on the board.
# false = never restart by itself; a FOR YOU notice asks you to instead.
restart_on_freeze = true

[ledger]
# Before an update migrates the ledger, GC copies it beside itself
# (ledger/ledger.db.before-migration-<from>-to-<to>-<time>), because the
# previous build refuses a migrated ledger; the copy is how you go back
# (docs/LEDGER.md). It keeps the copies for the last two completed updates.
# A copy that cannot be made (no space, no permission) stops the start
# and migrates nothing. false migrates without a copy.
copy_before_migration = true

[concurrency]
# Service-wide resident worker sessions (including idle minions, review
# leads and lens children). Gru, Silas and Bob do not use this pool.
# With Perkins reviews enabled (the default), at least 2 are required so
# a review lead and one child can be admitted together; at capacity new
# work queues FIFO and only genuinely idle workers are reclaimed
# (sessions, lanes and untracked work are preserved for resume).
# Positive integer <= 128 (documented sanity ceiling).
max_workers = 4

[review]
# Review gate policy. true keeps Perkins as the primary gate behind the
# fail-closed four-leg pre-flight (bundled resource integrity, review-model
# provider auth, code-host token for the round probe, review policy
# enabled); a failed leg is always reported, never a silent downgrade.
# github.com verdicts publish as the installed Perkins GitHub App
# (perkins-review[bot]); with enabled = true and no bundle the setup
# wizard and every boot name the gap — verdict publication identity:
# MISSING (self-author 422) (see docs/PERKINS-APP-PUBLICATION.md).
# false routes every review request to the installed bmad-review fallback
# gate (findings triaged; blockers routed to the implementing minion as fix
# directives; 0 blockers clear review/fix routing only — a fallback PASS is not a Perkins READY; merge stays user-held).
enabled = true
# Simultaneous lens children inside the global resident pool (not extra slots).
# Positive integer <= 32 (review-gated bound); effective concurrency also
# depends on spare global slots. Specialists are lead-selected whole-change
# lenses run in explicit batches inside ONE round; the round stays bounded
# to 16 real runs and two attempts per lens regardless of this ceiling.
max_concurrent_children = 2

# [merge]
# Low-risk pull requests GC merges by itself (docs/CONFIG.md, "Automatic
# merging"): only documentation, tests or wording (text people read in strings,
# confirmed by Perkins), on the exact head
# Perkins passed and CI finished green, with GitHub's own merge rules
# met. Everything else waits for you. "low-risk" (the default) or "off".
# Writing this line yourself is your answer: no FOR YOU card, no first-day
# wait. GitLab merge requests always wait for you.
# auto = "low-risk"

# [merge.repos]
# One repository's own setting, by its name in managed_repos: "low-risk",
# "off" or "reviewed".
# "reviewed" is off unless you write it (docs/CONFIG.md, "Merging code
# Perkins passed"): Code that Perkins passed reaches your main branch
# without you reading it first. Where that main branch goes live by itself,
# these merges go live too. GC merges only when Perkins passed the exact
# head and every check and the main branch are green. Only code, pages,
# translations, documents and pictures merge: settings and data files, CI,
# agent instructions, dependencies, deploys and migrations still wait for
# you, and each merge has Undo on the board.
# For example, with repositories of these names:
# my-site = "off"
# my-app = "reviewed"

# [merge.wait]
# Paths of one repository that always wait for you, whatever its setting,
# read like .gitignore lines: "payments" is a folder of that name at any
# depth and all under it, "*.sql" any such file, a leading "/" ties a path
# to the top of the repository. Letter case does not matter.
# For example, with a repository of this name:
# my-app = ["payments", "*.sql"]

[verify]
# Verification scheduler: lanes request their project's verify command
# through POST /api/verify; the scheduler owns ONE global test budget
# across lanes/repos. It governs only verification commands submitted
# through that API — it does not set AI-agent/reviewer counts and does
# not govern arbitrary commands run directly outside it. Requests
# beyond max_concurrent queue FIFO (except a long scope whose own cap
# is full) and wait at least lock_wait_timeout_ms, longer when the
# runs ahead of them can still be running; only a request that
# outlasts both fails loud. A holder whose pid is dead is released,
# and every run is recorded for review evidence.
# Maximum simultaneous verification commands; 1 serializes runs and
# later requests queue FIFO (a long_scopes class below caps under it).
# Not a per-command test-worker count.
max_concurrent = 1
# Scope names whose runs are LONG before any run has shown it, e.g.
# ["full", "typecheck"]: names from a repo's .gru-command/worktree.toml
# [verify] table (lowercase identifiers). You usually need none: a scope
# whose recent runs took five minutes or more is treated as long
# automatically (any of its last three counted runs in that repository,
# or one the run timeout cut; a quick failure is not counted). Use this
# to name one in advance.
# Whenever two or more runs may run at once (the effective concurrency, see
# worker_budget, is at least 2), ONE slot is kept for runs of every other
# scope, the short ones, while one of them is queued: a queued short scope is
# admitted ahead of a waiting long one. With no short scope queued the
# kept slot is lent to a long scope instead of sitting idle, so a short
# scope that arrives later waits for the next slot to free. A name no
# repo declares simply never matches. Empty = []; at an
# effective concurrency of 1 nothing is reserved (the one slot cannot be
# withheld from a whole class without starving it), so the setting is
# inert there.
long_scopes = []
# Total test-runner worker allowance across admitted runs, NOT AI
# agents/reviewers. 0 = auto: max(1, OS-available CPU parallelism - 2).
# The allowance is split across the effective concurrency (max_concurrent
# clamped so the budget is never exceeded; each run gets its share,
# minimum 1). Enforcement passes supported runner worker settings to
# each run (vitest pool env vars + GRU_VERIFY_*); it is not an OS CPU
# quota and reserves no cores.
worker_budget = 0
# Minimum wait for a queued request before it may give up, in
# milliseconds; 900000 = 15 minutes. The wait is the LATER of this floor
# and the bounds of the runs ahead of it (run_timeout_ms + kill grace),
# so a request is never failed while the work it waits for could still
# end. Expiry fails that queued request loud without
# starting it; the current holder is not terminated.
lock_wait_timeout_ms = 900000
# Execution deadline after a run starts (queue wait excluded), in
# milliseconds; 1800000 = 30 minutes. On expiry the scheduler SIGTERMs
# the run's process group, then SIGKILLs after the 5-second grace if
# needed, and records the run as timed out / non-success.
run_timeout_ms = 1800000

# [briefing_review]
# Nefario (docs/BRIEFING-REVIEW.md): Gru commissions a zero-context review
# of one briefing BEFORE POST /api/dispatch; tier picks the lenses (low =
# stranger, medium = +acceptance/verification, high = all five). The review
# is binding on readiness (it can hold a dispatch back) and advisory on
# content (it never changes scope or overrides an owner ruling).
# enabled = false is the stop state: no commission (503), no readiness
# refusal, and a zeroed board card. Leave it out of a config an older
# build must still parse.
# enabled = true
# stage = "auto" follows the tier: high and medium are enforced, low is
# advisory. stage = 1 records provenance and refuses only a FALSE claim;
# stage = 2 also refuses a high-tier dispatch; stage = 3 forces high + medium.
# stage = "auto"

# ── Jev decisions (optional) ─────────────────────────────────────────
# Jev is a small, cheap "System One" decision model (TypeSafe, via OpenRouter).
# Gru Command runs fully without it: with Jev off, deterministic code makes
# every decision and no provider is ever contacted.
#
# Credentials never belong in TOML. Store the OpenRouter key from stdin with:
#   pbpaste | node dist/decisions/cli.js credentials set --stdin           # macOS clipboard
#   node dist/decisions/cli.js credentials set --slot typesafe --stdin     # TypeSafe direct
# then verify (no key material printed):
#   node dist/decisions/cli.js status --json   and   node dist/decisions/cli.js check --json
[decisions.jev]
enabled = false # MASTER SWITCH. Off = no surface ever asks a provider. Hot-reloads; store the key first.
model = "~typesafe/jev-latest" # OpenRouter Jev alias; feeds the openrouter-jev profile below.
endpoint = "https://openrouter.ai/api/alpha/decisions" # Credential-bearing traffic is restricted to this exact HTTPS endpoint.
timeout_ms = 5000 # Per-call limit; on timeout the deterministic answer is used. Raise it if timeouts recur on a healthy network.

# ── Surface modes: how each decision point uses Jev ──────────────────
# With the master switch on, every [decisions.surfaces.<surface>] picks a mode:
#
#   mode = "off"      Deterministic only. Jev is never asked; zero cost.
#   mode = "shadow"   Jev IS asked and its answer is recorded next to the
#                     deterministic one (ledger event decisions.shadow), but
#                     Gru Command always USES the deterministic answer:
#                     behavior cannot change. START HERE. A single slow or
#                     failed ask is recorded, not an incident; 3 in a row
#                     mark Jev degraded (a board FYI while every acting
#                     surface is shadow/off) with automatic rechecks.
#   mode = "enforce"  Gru Command USES Jev's answer (deterministic fallback on
#                     failure or low confidence). Refuses to run until a
#                     recorded backtest meets its threshold, saved at
#                     <data_dir>/decisions/backtests/<surface>.json by:
#                       node dist/decisions/cli.js extract-cases --surface <s> --out <jsonl>
#                       node dist/decisions/cli.js backtest --surface <s> --profile <p> --cases <jsonl> --threshold <min> --save
#                     Not usable on any surface yet (see each one below).
#                     Setting it anywhere still makes a transient (timeout,
#                     network or provider-error) outage of the default
#                     openrouter-jev profile page you instead of a board FYI.
#   (no mode key)     Legacy, pre-#223: for event_triage and supervision_guidance
#                     Gru Command USES Jev's answer with NO backtest gate;
#                     escalation_triage, same_blocker and report_conclusion are never asked.
#                     A mode-less event_triage or supervision_guidance also makes
#                     a transient outage page you.
#                     Give every surface an explicit mode unless you mean that.
#
# Surfaces (the complete list; any other name fails to load):
#   event_triage          does an orchestration event need attention? (may only raise attention, never lower it)
#                         off or shadow today: no registered backtest, so enforce rejects every
#                         Jev ask (the deterministic answer still serves) and opens an owner incident
#   supervision_guidance  classifies a runtime failure: restart vs escalate (restart counters stay deterministic)
#                         off or shadow today: no registered backtest, so enforce rejects every
#                         Jev ask (the deterministic answer still serves) and opens an owner incident
#                         (its host asks even with the master switch off, so this incident opens then too)
#                         a known auth or quota wall stops at once, without asking
#   escalation_triage     is a Silas escalation a ruling or a status report?
#                         off or shadow today: it asks Jev only in shadow, so enforce never asks
#   same_blocker          is this review blocker the same defect as last round?
#                         off or shadow today: it asks Jev only in shadow, so enforce never asks
#   report_conclusion     clean pass / findings / inconclusive
#                         backtest only: no live host yet, so enforce never asks
#
# `provider` routes a surface to a provider profile (default: openrouter-jev);
# change it in the surface's own table.
[decisions.surfaces.event_triage]
provider = "openrouter-jev"
mode = "shadow"

[decisions.surfaces.supervision_guidance]
provider = "openrouter-jev"
mode = "shadow"

[decisions.surfaces.escalation_triage]
provider = "openrouter-jev"
mode = "shadow"

[decisions.surfaces.same_blocker]
provider = "openrouter-jev"
mode = "shadow"

# ── Provider profiles (optional) ─────────────────────────────────────
# Built-ins always exist: openrouter-jev (default), typesafe-direct and local.
# Override one by re-declaring it, or define your own under a new name.
# Probe any of them (master switch on) with:
#   node dist/decisions/cli.js check --profile <name>
# [decisions.providers.typesafe-direct]
# protocol = "systemone"
# endpoint = "https://api.typesafe.ai/v1/systemone"
# model = "jev-latest"
# credential = "typesafe" # env TYPESAFE_API_KEY or credentials/typesafe.key; bound to api.typesafe.ai
# timeout_ms = 5000
# input_price_per_mtok = 0.042 # cost fallback when a response carries no usage.cost
#
# [decisions.providers.local]
# protocol = "systemone"
# endpoint = "http://127.0.0.1:8088/v1/systemone"
# model = "laya-421m"
# credential = "none" # keyless is allowed ONLY for loopback hosts
# timeout_ms = 5000
# input_price_per_mtok = 0 # an omitted price falls back to 0.042, not the built-in's 0

# ── Confidence thresholds (by risk class) ────────────────────────────
# Read-only classification: mistakes are recoverable, so confidence bars are lower.
[decisions.thresholds.read_only]
act = 0.6 # metric >= act enters the high band.
confirm = 0.4 # confirm <= metric < act flags for confirmation.
require_confirm_on_act = false # High read-only routes need no added confirmation.

# Operational routing can spend turns/quota or alter restart guidance.
[decisions.thresholds.operational]
act = 0.75 # High-confidence operational guidance is eligible within existing authority.
confirm = 0.55 # Medium confidence flags; below this uses deterministic fallback.
require_confirm_on_act = false # Existing operational guards still apply.

# Destructive routing never grants permission: every passable band still requires a human.
[decisions.thresholds.destructive]
act = 0.85 # High bar for destructive triage.
confirm = 0.7 # Medium band pauses/asks; below uses deterministic fallback.
require_confirm_on_act = true # Must stay true; config validation rejects false.

```
<!-- END GENERATED CONFIG REFERENCE -->

See [`example.config.toml`](./example.config.toml) for a complete generic
example.

## Validation errors

| Violation | Error shape |
|---|---|
| TOML syntax error | `failed to parse TOML: Invalid TOML document: <reason> (line 3, column 9) (file: …)` (never quotes the file) |
| Unknown top-level key | `unknown top-level key \`x\` (valid keys: …)` |
| Unknown key in a table | `unknown key \`x\` in [server] (valid keys: …)` |
| Wrong type | `workspace_root must be a string, got number` |
| Bad defaults stamp | `defaults_version must be a non-negative integer, got: -1` |
| Wrong managed list type | `managed_repos must be an array of repository names` |
| Invalid managed name | `managed_repos[0] must be a plain directory name under workspace_root` |
| Duplicate managed name | `managed_repos must not contain duplicate repository names` |
| Unknown game repository | `game_dev.repos names "x", which is not in managed_repos` |
| Duplicate game repository | `game_dev.repos must not contain duplicate repository names` |
| Invalid task profile | `game_dev.profiles.designer.runtime` / `model` / `thinking_level` names the missing or invalid field and its valid values |
| Top-level `[profiles.<name>]` | `top-level [profiles] is not a valid config section` shows the matching `[game_dev.profiles.<name>]` table |
| Unknown game-dev/profile key | `unknown key` names the unsupported field in `[game_dev]` or `[game_dev.profiles.<name>]` |
| Unknown game review lens/profile | `game_dev.lens_profiles.<lens>` names the unknown lens or the missing `[game_dev.profiles.<name>]` |
| Invalid profile name | `profile name` names the allowed lowercase/underscore/dash form |
| Empty required string | `auth.token must not be empty` |
| Unknown runtime id | `unknown runtime \`x\` (valid runtimes: pi, claude-code)` |
| Unknown role | `unknown role \`x\` (valid roles: gru, silas, minion, perkins, bob, margo)` |
| Bad port | `server.port must be an integer between 0 and 65535 (0 = ephemeral)` |
| Unknown runtime policy key | `unknown key \`x\` in [runtimes.pi] (valid keys: model, thinking_level, model_refresh, model_refresh_timeout_ms, roles)` |
| Empty runtime role entry | `[runtimes.pi.roles.gru] must set at least one of model, thinking_level` |
| Bad claude-code MCP mode | `runtimes.claude-code.mcp must be one of "none", "project", "user", got "x"` |
| Bad claude-code background wait | `runtimes.claude-code.background_wait_ms must be a positive integer, got: 0` (at most 2147483647) |
| Unknown runtime id as a table | `unknown key \`x\` in [runtimes] (valid keys: default, roles, or a runtime id: pi, claude-code)` |
| Relative `GRU_COMMAND_HOME` | `GRU_COMMAND_HOME must be an absolute path` (an empty value is rejected the same way) |
| Path not absolute after expansion | `workspace_root must resolve to an absolute path` |
| `data_dir` inside `workspace_root` | `data_dir must not live inside workspace_root … — SPEC ruling 7` |
| TOML date where a table is expected | `server must be a table` (dates never pass as empty tables) |
| Non-positive supervision number | `supervision.turn_silence_ms must be a positive integer, got: 0` |
| Unreadable config file | `cannot read config file: EACCES — check permissions` (distinct from a TOML parse error) |
| `[env]` value not a string | `env.TOKEN must be a string, got number` |
| Bad `[env]` name | `env name "1BAD" is not a valid environment variable name …` |
| Reserved `[env]` name | `env.GRU_COMMAND_HOME is reserved: GRU_* variables are set by Gru Command and its service unit …` |
| NUL in an `[env]` value | `env.TOKEN must not contain a NUL character` |
| `HOME` in `[env]` | `env.HOME is reserved: it locates the instance and its config, so only the service unit sets it` |
| `[env]` over 64 KiB | `[env] holds 70000 bytes of names and values, over the 65536-byte limit: …` |
| `[env]` values in a shared file | `[env] holds values, so the config must be private to its owner, but its mode is 0644 — run: chmod 600 …` |

## What reads the config today

The foundation epic loads and validates the whole schema. The runtime
layer consumes `[runtimes]`, `[models]`, `[thinking]` whenever a spawn
happens: model references resolve fail-loud, thinking levels validate
per runtime, and the `"default"` sentinel passes through to the
harness's own configuration. The chat epic (E4) spawns the single Gru
session in production: `/ws` authenticates against `[auth].token`, and
`managed_repos` and `workspace_root` feed the server-side managed GitHub
overview; an absent/empty list makes no repository provider calls. `[server]`
host/port bind both the web UI (served from `web/dist` when built) and the
chat socket. `/health` surfaces a summary (`workspace_root`, `data_dir`) plus
real liveness. See
[CHAT.md](./CHAT.md) for the chat protocol and reconnect contract,
[RUNTIMES.md](./RUNTIMES.md) for the capability matrix, fallback
semantics, and the session-store contract, and
[SUPERVISION.md](./SUPERVISION.md) for the supervision policy the
`[supervision]` table drives plus the log-rotation knobs.

### PR media: on and autonomous by default

`[pr_media]` is on for every GC user (owner ruling 2026-11-15): screenshots and
clips are review evidence, not a risky action. A minion whose change is visible
submits captures of its committed head; GC binds each one to that exact commit,
shows it on the FOR YOU ready-PR card, and writes it into the PR/MR description
between two GC marker lines. `publish = "never"` keeps captures on the board
only; `enabled = false` turns every capture route off. Publication rides the
Silas signal poll; with Silas or its poll off, the card says publishing is off.
On a public repository, published media is public, so captures use mock or
seed data only.
[PR-MEDIA.md](./PR-MEDIA.md) describes the whole flow.

### Automatic merging: low-risk pull requests

`[merge]` is on for every GC user (owner ruling 2026-12-16): a pull request
that only changes documentation, tests or wording (text people read inside
strings) is merged by GC itself, and everything else waits for you as before.
GC decides it in code. No model decides that a change is low-risk, and every
doubt leaves the merge to you. A wording change is merged only when Perkins's
verdict also confirms every changed string is only shown to people (#711).

```toml
[merge]
auto = "low-risk"   # or "off": you merge every pull request

[merge.repos]
my-site = "off"     # one repository's own setting, by its managed_repos name
```

The setting lives in GC's own config, never in a repository, so a change
under review cannot grant itself a merge. **Writing it is your answer.**
Without it, GC asks you on FOR YOU ("Leave it on" or "Turn it off"), and the
first automatic merge waits until 24 hours after the board first showed you
that card (on FOR YOU, in the notification panel or as a toast), unless you
answer first. "Showed" means drawn on a page that is in view: the board
records a card only while its tab is visible and the card is on the page,
not that you read it. A card drawn below the part of the board you have
scrolled to, or in the notification panel while you look further down it,
still counts as shown. Until the board has shown you the card, nothing merges by
itself: it is on by default, never started behind your back. The notice the
card also leaves in Gru's chat does not count, because it is recorded when
the chat log is written, whether or not anyone reads it. The time comes from
the board's own display record, so a restart does not start the day again. A `[merge] auto` line you write yourself, or a repository's
own line, means GC asks nothing and waits for nothing; an unanswered card is
withdrawn once your lines cover every managed repository. A withdrawn card
is a question never answered: when a repository without its own line comes
back (a new managed repository, or a line you removed), GC asks again with a
new card and a new day.

**What counts.** Every file the pull request changes, from the merge base
with its target branch to its head, must be in one of three classes:

- **Tests**: a file with a test's name, in a place for tests. Anywhere in
  the repository, `*.test.*` and `*.spec.*` in a test language, and Go's
  `*_test.go`. Inside a test folder (`test/`, `tests/` or `spec/` at the top
  of the repository, `src/test/` for Maven and Gradle, or a `__tests__/`
  folder anywhere) also each language's own test names: `*_test.*`,
  `test_*.py`, `*_spec.rb`, `*_spec.lua`, and class-named tests such as
  `ParseTest.java`, `ParseTests.cs`, `ParseSpec.scala` or `ParseIT.java`.
  Every other source file in a test folder waits for you: helpers,
  bootstrap and setup files, `spec_helper.rb`, `conftest.py`,
  `__init__.py`, and Rust's integration tests, which have no test name.
  Data files under `fixtures/`, `__fixtures__/`, `__snapshots__/` or
  `testdata/` inside a test folder count. A test folder deeper in the path
  does not count (`django/test/client.py` is shipped code), and neither does
  a name that only ends like one (`api-spec/`, `ab-test/`). Nothing under a
  folder named `pages` or `routes` is a test, whatever its name: frameworks
  such as Next.js, Astro and SvelteKit serve the files there. Expo Router's
  `app/` folder is not ruled out: it serves its files as screens, so a
  test-named file there counts as a test. A test name
  holding `setup`, `teardown`, `global`, `hooks` or `helper`
  (`test_helper.py`, `global-setup.test.ts`) waits, and so do build and
  configuration files (`*.config.*`, `setup*`, `package.json` and the
  like). A Go test file that holds a `//go:` directive (`go:generate` runs
  in test files too) or imports cgo, anywhere in the file, waits, and so
  does one that defines `TestMain`, which decides whether its package's
  tests run at all.
- **Documentation**: a file the repository's `[review] docs` globs name, read
  from `.gru-command/worktree.toml` at the commit the work started from
  ([WORKTREES.md](./WORKTREES.md); by default `docs/**` pages and images,
  `README`, `CHANGELOG`), that is Markdown, plain text or a picture: `.md`,
  `.markdown`, `.txt`, `.png`, `.jpg`, `.jpeg`, `.gif` or `.webp`. MDX, HTML,
  SVG, reStructuredText and AsciiDoc wait. **A page with HTML in it waits**,
  whatever the change ("it changes a page with HTML in it"): when the old or
  the new version holds raw HTML outside fenced code, that is `<` followed
  by a letter, `/`, `!` or `?` anywhere in a line (a tag, a closing tag, a
  comment). An HTML block can swallow the lines after it, a fence included,
  and a tag can run over several lines, so GC does not read such a page
  line by line. Autolinks (`<https://…>`, `<name@example.com>`) are links,
  not HTML. Otherwise a document may not gain anything active: GC compares
  the whole file before and after (a new document with an empty one), and
  the change waits when the file afterwards has an active line it did not
  have before, counting repeats. Active lines are every line of front
  matter (`---` or `+++` at the top, after any blank lines, a byte order
  mark or trailing blanks), and, outside a fenced code block, a line
  holding a `{` (an MDX or template expression), a numeric character
  reference (`&#`, which a browser decodes in a link, so GC does not try),
  a `javascript:` link in any case or spelled with named references
  (`&colon;`), pymdownx's include `--8<--`, or starting, behind any quote or
  list marks, with `import`, `export` (site generators such as Docusaurus
  run those), `::` (a directive) or VitePress's include `<<<`. Inline code
  does not excuse a line. **A page whose code blocks may run waits**,
  whatever the change: when the old or the new version has a fence line,
  anywhere (indented, quoted, in a list), whose info string is more than
  one plain word (`python exec="on"`, `jsx live`, `{python}`,
  `js {1,3}`), because generators run such blocks at build time or in
  readers' browsers, and the code inside needs nothing active to change. A fence counts only in
  its plain form: three or more backticks or tildes at the start of a line,
  then at most one word. Any other line with three of them is active, and
  then no fence on that page excuses anything; a fence that is never closed
  is active too. So an old page with an expression can still have its words
  fixed, while removing a closing fence waits. Build and
  configuration files and code of any kind are ruled out before the globs
  are read, so `docs = ["docs/**"]` never makes `docs/package.json` or
  `docs/build.mjs` documentation. `docs = []` turns this class off.
- **Wording** (#711): a modified source file where only sentences inside
  `"…"` or `'…'` quotes changed, line for line. The mechanical check is a
  first filter: the old and the new text must both read as a sentence (a
  capital letter first, `.`, `!`, `?` or `…` last, at least two words, and
  nothing but letters, digits, spaces and sentence punctuation, so no
  placeholder, key, path or URL); only the string contents may change, in
  the same line count; and the old text must appear nowhere else in the
  repository's files at the new head. New source files, code changes outside
  quotes, template strings, prefixed strings, comments, docstrings, regex
  patterns and keys wait (a changed line holding a backtick, comment marker,
  triple quote, slash, or only a quoted sentence is refused, as is a line
  inside a multi-line template, docstring or block comment). **This filter
  alone never merges a wording change:** Perkins's verdict must list the
  exact changed strings (`path`, `line`, `before`, `after`) it confirmed are
  only shown to people, bound to the exact head commit and the frozen review
  (diff base, diff and spec hashes). GC checks the list is complete and
  agrees exactly with its own changed strings; absent, incomplete, extra or
  mismatched lists leave the change to you, as does a source path longer
  than 500 bytes or one the confirmation cannot carry. Perkins is trusted to
  judge whether each listed string is only shown to people; GC checks the
  list's completeness and binding, not its meaning. So a database query, text
  the program compares with or looks for in another program's output, a
  translation key, and an instruction to a model (including sentences
  telling a reviewer to treat a repository's content as data) all wait: they
  can read as sentences mechanically, but Perkins must not confirm them as
  shown only to people.

Code files with any other change wait for you ("it changes code").

Never low-risk, in any class: a **deleted file** (a rename reads as a
deletion and an addition, so it waits too); a hidden file or folder (`.github/`
and the like); an instruction file (`AGENTS.md`, `AGENT.md`, `CLAUDE.md`,
`SKILL.md`, …), and any file an instruction file, or a Markdown file in
`.claude/commands/`, `.claude/agents/` or `.claude/skills/`, imports with
`@path` at the merge base, followed through further imports (a `CLAUDE.md`
that says `@docs/agent-rules.md` makes that page instructions; when a file
in that chain cannot be read whole as UTF-8 text, every change waits); an
executable file, a symlink or a submodule; GC's own `.gru-command/` folder;
more than 500 changed files.

**When.** GC's GitHub poll considers a pull request once Perkins is READY
on its exact head (a complete review of the whole change), and merges it only
when every one of these holds; the first one that fails is recorded:

- for a wording change, Perkins's verdict carries the `human_text`
  confirmation: the exact changed strings listed, bound to this head commit
  and the frozen review, matching every changed string GC's first filter
  found (see **Wording** above); anything uncertain waits for you;
- the pull request is in the repository the work's own checkout comes from
  (its `origin`: host, owner and name), is the pull request recorded for the
  work, is not a draft, and targets the branch the work was given, which must
  be the repository's default branch (a stacked lane waits for you);
- GitHub reports it ready to merge (`mergeable_state` is `clean`; branch
  protection that blocks it keeps it waiting for you);
- CI on that head finished, nothing failed, and at least one check run or
  commit status passed (checks that were all skipped or neutral are no CI);
- no reviewer's latest review asks for changes;
- there is no hold on the work or the pull request, nothing open on the work,
  no question about it waiting for you, it is not being briefed again, and no
  minion is working on it;
- in a game repository (`[game_dev] repos`, or the repository GC created for
  a plan you marked a game), every required owner check of the game test
  checklist Perkins's review froze is ticked **Done** or waived with a reason
  (owner ruling 2026-12-19; [GAME-DEV.md](./GAME-DEV.md), "Owner checks and
  waivers"). A pending one holds the merge, in either setting and whatever
  the change's class: it waits, is never left to you after the hour, and its
  FOR YOU row says which check it waits on. Ticking or waiving it releases
  it, and the hour starts again from then; you can always merge it yourself;
- the change and its target branch have exactly one merge base, and it is
  the one GitHub names. A change with a merge commit in it is checked against
  the target branch's newest commit, which must already be in the work's
  repository; otherwise it waits for you.

GC reads checks, reviews and the merge base from GitHub, then checks every
condition above again, with nothing in between, before it records the merge
request: a hold, a Bin, a new review round or "Turn it off" that lands while
GitHub is being read stops the merge. Once the request is recorded, GC sends
it at once; a stop that arrives after that point cannot reach that request,
and the feed tells you what GitHub did with it.

GC merges with a merge commit and names the head in the request, so a push
in between is refused by GitHub. It merges at most one pull request per
repository per poll pass, so the next one is judged against the base the first
one left. CI still running, GitHub still working out mergeability, or a minion
still working waits; an hour after Perkins passed it, the pull request is
yours. Each head is decided once: the feed says what GC merged (with every
file and its class) and why a pull request it judged low-risk still waits for
you. A merge GitHub refused, or one whose answer GC never saw, is never asked
again: after a restart GC records what GitHub then shows. A throttled merge
request was never taken: GC asks again on a later pass.

FOR YOU offers no merge GC is already making: once GC merged a head, and for
5 minutes after it asked GitHub to, that pull request's ready row is not
shown. A request that has had no answer for 5 minutes gives the row back,
whether or not GC can read GitHub by then, so you can merge it yourself.
Before GC first looks at a newly passed head (at most one poll pass, about a
minute) the row can show; if you merge it first, GC sees it merged and does
nothing.

**Checks that report late.** GC reads the checks on the head once, right
before the merge. A check that only starts or posts its status after that read
(a coverage bot, a slow app) is not seen, and without branch protection
GitHub's merge does not wait for it either. Make the checks that matter
**required** in the branch's protection rules: GitHub then reports the pull
request as blocked (`mergeable_state` other than `clean`) until they pass,
and GC leaves it to you.

The same holds for reviews and the target branch: a review asking for
changes, or a new target branch for the pull request, that lands after GC
read them and before its merge request is not seen. GitHub merges the pull
request into the branch it then targets; branch protection that requires
approving reviews, or dismisses approvals on a new push, keeps such a pull
request waiting for you.

**What still waits for you** (left out of this version): wording that is not
only shown to people (queries, compared or matched text, translation keys,
model instructions), comments and docstrings, text in multi-line or template
strings, translation catalogs, reStructuredText and AsciiDoc pages, test
helpers and test files without a test's name, squash and rebase merges, and
GitLab merge requests. A test file
GC counts can still change how other tests in the same run behave where one
process runs them all (Mocha's root hooks, `RSpec.configure`, a pytest
module's imports), and so can a test-named base class that whole suites
extend (`AbstractIntegrationTest.java`, `tests/test_utils.py`): Perkins
reads it, and GC does not.

To see how a change would be judged, run `node tools/check-low-risk.mjs
--repo <dir> [--target <tip>] <base> <head>` (after `npm run build`);
`--merges-since <YYYY-MM-DD>` counts how many merged pull requests on `main`
would have qualified.

### Merging code Perkins passed

Code that Perkins passed reaches your main branch without you reading it
first. Where that main branch goes live by itself (a deploy on every push, a
site built from it), these merges go live too.

It is off unless you write it, one repository at a time, by its
`managed_repos` name, then `gru restart`:

```toml
[merge.repos]
my-app = "reviewed"

[merge.wait]
my-app = ["payments", "*.sql"]   # paths here that always wait for you
```

`[merge.wait]` holds a repository's paths for you in both settings, low-risk
merges included. Its paths read like `.gitignore` lines, with letter case
folded: `payments` is any file or folder of that name at any depth, and all
under it; `*.sql` matches at any depth; a leading `/` (or a `/` inside, as
in `docs/legal`) ties the path to the top of the repository; a trailing `/`
names only a folder; `*` stays within one folder and `**` spans any number.
A path that can match nothing is refused when the config loads, by name:
an empty one, one starting with `!` (GC has no exceptions) or with `#`
(which `.gitignore` reads as a comment), and one using `[ ]`, `{ }` or `\`,
which GC does not read here.

`[merge] auto = "reviewed"` is refused when the config loads: GC merges code
by itself only where you named the repository. A repository written
`"low-risk"` or `"off"` is never widened. Writing the line is your answer: no
FOR YOU card and no first day. The feed says once that the repository now
merges code by itself, and its row on the board says "Merges code Perkins
passed by itself" (or "Automatic merges stopped"). Going back to a build
from before this setting: it refuses `"reviewed"` and `[merge.wait]`, so
delete those lines first.

**When.** Every condition of [low-risk merging](#automatic-merging-low-risk-pull-requests)
holds except its two classes, and also:

- **The branch is up to date** with the main branch Perkins read it against:
  the merge base GitHub reports is the main branch's newest commit, and the
  same commit Perkins diffed against. Otherwise the pull request waits until
  its branch is updated and Perkins and CI pass the new head. Its FOR YOU
  row, the feed and Gru say that this is what it waits for; you can still
  merge it yourself.
- **The main branch is green**: the newest finished run of every GitHub
  Actions workflow on it passed, as the board's CI alert reads it (every
  five minutes). While one is red, no automatic merge in that repository
  happens, low-risk ones included; green lifts the pause. A red main branch
  stops nothing for good, whoever turned it red. Only a run a push started
  counts: each workflow's newest push run decides, and a manual or
  scheduled run neither holds merges nor hides or clears a push run's
  failure. A red workflow that has not run again for 7 days holds nothing
  more, and the feed says so once, naming it, where GC merges by itself.
- **One at a time.** GC merges the next pull request only once the checks
  on the merge commit of its previous one there passed. A merge commit on
  which nothing ran (no check run and no commit status, or only skipped and
  neutral ones) counts as passed ten minutes after the merge, so a
  repository whose workflows do not run on the main branch, or only for
  some paths, is never held for ever; GC still reads that commit until an
  hour after the merge, and a failure that shows up late stops it like any
  other. A cancelled run decides nothing: the next finished run of the same
  workflow on a later commit decides, and nothing else; until it comes, the
  hour still ends the wait. Merges from before the repository was set to
  `"reviewed"` do not count.
- **GC is not stopped** there (below).

All of these are checked again, with nothing in between, right before the
merge request is recorded: a stop or a red main branch that lands while
GitHub is being read holds the merge.

**What merges.** A changed file merges only when it is one of these kinds:
source code (by its language's extension), style sheets, pages and page
templates (an `index.html.erb`, but not a `database.yml.erb`), translations
(`.po`, `.strings`, `.arb`, `.ftl`, and JSON or YAML under a `locales`,
`locale`, `i18n`, `lang` or `translations` folder), documents, pictures
Perkins can see (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`), and data the
tests read (under a fixtures folder inside a test folder, or a
`__snapshots__` folder). **Everything else waits** ("it changes a settings
or data file"): JSON, YAML, TOML, XML, properties and INI files, a file
with no extension, one GC does not know, and a binary that is not one of
those pictures. A deleted file is judged by its path like any other.

**A file's job first.** Before its kind, GC asks what a file does, for
every extension:

- **words in its path:** each folder and file name is split into words (at
  `-`, `_`, `.`, digits and capitals), and any of deploy, deployment,
  release, publish, migrate, migration(s), evolutions, infra,
  infrastructure, terraform, pulumi, cdk, helm, serverless, settings,
  config, configuration, environments, secrets, credentials, requirements
  or ci holds the file (`config/deploy.rb`, `src/deployTarget.ts`,
  `config/settings/production.py` and `test-requirements.txt` wait;
  `publisher.ts` and `released.ts` merge). Documents (`.md`, `.markdown`)
  are exempt; `.txt` is not. The reason names the word: "its path names
  configuration" for `src/components/ConfigPanel.tsx`;
- **SQL, shell, PowerShell and batch files** wait everywhere: SQL can
  change a database, and scripts drive builds, CI and releases;
- **a project file in the tree:** beside a `cdk.json`, `cdktf.json`,
  `cdk8s.yaml`, `Pulumi.yaml` or `Chart.yaml` the whole folder waits; beside
  a `Capfile`, what Capistrano runs (`config/deploy*`, `lib/capistrano/`);
  `serverless.*`, `sst.config.*` and an `amplify/` folder themselves;
- **build code:** folders named exactly `build`, `buildSrc`, `build-logic`
  or `xtask`; sbt's `project/` beside a `build.sbt`; `meson_options.txt`,
  `magefile.*`, `configure` and `configure.*`; and the build languages
  (`.kts`, `.cmake`, `.mk`, `.bzl`, `.nix`, `.gradle`, `.sbt`, `.groovy`).
  Leiningen's `project.clj` waits as dependencies;
- **database seeds:** `seeds` or `fixtures` under a `db/` folder
  (`db/seeds.rb`, `db/seeds/admin.rb`): a revert does not take back data
  already loaded;
- **minified files** (`.min.js`, `.min.css`): nobody reads them.

No list can know every project. GC holds what it recognises; `[merge.wait]`
is where you add the rest: files whose job only your project knows, such as
Laravel's `bootstrap/app.php` (middleware, routing and error handling for
the whole app), a Next.js `middleware.ts`, or the file that sets up an
Express app.

**What waits although its kind could merge**, whatever Perkins said. Names
are matched without letter case, across languages:

- paths you listed under `[merge.wait]`, and GC's own `.gru-command/` folder;
- CI configuration (`.github/workflows/`, `.gitlab-ci.yml`, `.circleci/`,
  `Jenkinsfile`, `azure-pipelines.yml`, a top-level `ci/` folder, …);
- agent instructions (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `WARP.md`,
  `QWEN.md`, `SKILL.md`, `.claude/`,
  `.cursor/`, `.cursorrules`, `.mcp.json`, …), and any file one of them
  imports with `@path`, as low-risk merges read them;
- hidden files and folders, symlinks and submodules, `CODEOWNERS` and git
  hooks;
- dependencies: manifests and lock files in every language (`package.json`,
  `go.mod`, `Cargo.toml`, `requirements*.txt` and a `requirements/` folder,
  `mix.exs`, `Package.swift`, `build.zig`, `CMakeLists.txt`, `*.csproj`,
  `*.lock`, …) and `vendor/` or `third_party/` folders;
- what deploys or runs elsewhere: `Dockerfile*`, compose files, Terraform
  and OpenTofu (`*.tf`, `*.tf.json`, `*.tofu`, `*.tfvars`), platform files
  (`Procfile`, `runtime.txt`, `Capfile`, `fly.toml`, …), anything in a
  top-level `infra/`, `deploy/`, `terraform/`, `helm/`, `charts/`, `k8s/` or
  similar folder, and code named provision or rollout in a `scripts`,
  `bin`, `tools`, `ops` or `deploy` folder;
- database migrations (`migrations/`, `alembic/`, `flyway/`, Liquibase's
  `db/changelog/`, …) and schema files (`schema.prisma`, `schema.rb`, …);
- build, test and lint configuration (`tsconfig.json`, `*.config.*`,
  `Makefile`, `turbo.json`, …) and test setup files;
- a file Git LFS keeps elsewhere: git holds a short text pointer to it, so
  Perkins saw the pointer and never the file;
- more than 500 changed files, or a history GC cannot read whole.

Raw HTML in a document holds nothing here, unlike in a low-risk merge:
Perkins read the change.

Documents (`.md`, `.markdown`) in deploy and migration folders merge: they
run nothing. Other files there, pictures and `.txt` included, wait by the
words in their path. The feed says what GC merged, with every
changed file, the merge commit, and that it merges nothing more there until
the checks on it pass, or until ten minutes pass with nothing running on it.

**Undo.** Each merge GC made, low-risk ones included, has Undo in the feed. The first press says what
happens; the second has GitHub open its revert pull request, and the board
shows its link. You merge the revert; GC never does, in any repository.
Undo also stops GC merging by itself there. Merging that revert stops
nothing again. If a revert of that pull request is already open or merged
(the Revert button pressed by hand, or GitHub opened it just before GC was
cut off), Undo names it instead of opening a second one. If GitHub refuses
the revert, a FEED row says "GitHub did not open a revert", quotes GitHub's
own words, and says how to revert by hand (open the pull request on GitHub
and press Revert). If GC could not tell (GitHub's answer was late or
unreadable, or the look for an existing revert failed), the row says "GC
could not tell whether a revert exists" and asks you to look on GitHub. Each
failure leaves its own unseen row; the rows stay until you mark them seen,
Undo works, or a revert of that merge appears on the main branch or is
merged from GitHub's Revert button. The board's pairing token is what
presses Undo, so anything holding that token can.

**What stops GC**, until you answer "Start again" on the FOR YOU card it
asks, or give the repository a new setting:

- you pressed Undo;
- a pull request GC merged was reverted on the main branch (git's "This
  reverts commit …" naming its merge commit or head, GitHub's
  `revert-<number>-…` branch, "Reverts owner/repo#<number>", or a squash
  merge titled `Revert "<its title>"`, which counts only for merges GC made
  since it last looked); GC looks every five minutes, and always right
  before a merge; the revert that Undo opened is not counted again;
- a merge GC made is no longer on the main branch (a force-push or a reset
  dropped it): for 7 days after GC's newest merge, each look first asks
  whether that merge is still on the branch; when it is gone, GC also checks
  its older merges once, reads the reverts since its last look as usual, and
  stops once, naming the newest lost merge and any revert it found. A lost
  merge stops GC only once. A merge is checked only against the branch it
  went into: when the repository's main branch is another one now, or
  GitHub no longer has that branch, its merges are settled without a stop,
  and GC's log says why;
- the checks on a merge GC made failed, or had not finished an hour after
  it;
- GC could not read far enough back on the main branch to see whether a
  merge it made was reverted (more than 1000 commits since it last looked);
  it looks on from the branch's newest commit next time.

GC watches its own merges there each pass for 7 days, also when no open
pull request brings the repository up. A cause you already answered with
"Start again" does not stop GC a second time.

While stopped, GC merges nothing there by itself, low-risk pull requests
included: they wait, their FOR YOU rows say why, and you can merge them
yourself. A stop is never a reason to give a pull request up: once you answer
"Start again", GC looks at those still open again, and the hour each one may
wait counts from then. A pull request behind the main branch (as each one is
once a revert merged) must be updated first. Doing nothing keeps GC stopped; a stop never ends by
itself. A new line for the repository under `[merge.repos]` also ends it:
`"off"` means GC merges nothing there by itself, `"low-risk"` only
documentation, tests or text people read (with Perkins's confirmation).

### Vector's raids: `proposed` or `autonomous`

`[vector]` is off by default, because raids spend quota. Turn it on with
`enabled = true`. Two settings then decide how much Gru does without asking
you. [VECTOR.md](./VECTOR.md) describes the whole flow.

- **`raid_mode`** decides what happens when Gru picks a package to raid.
  - **`"proposed"` (default).** Say Gru picks `billing-api/src/refunds` because
    twelve commits landed there since its last raid. You get one FOR YOU card,
    "Vector raid proposed: billing-api/src/refunds", whose question is "Let
    Vector attack billing-api/src/refunds?", with the budget and the ranking
    signals on the face and Gru's reason in Details. Accept queues the raid
    for Silas. Decline is recorded, and that package is not proposed again
    until its code changes. If the code changes before you answer, the card
    is withdrawn.
  - **`"autonomous"`.** Say Gru makes the same pick overnight. The raid
    launches straight away and waits in Silas's queue until no heist work is
    waiting. You see "Vector raid launched: billing-api/src/refunds" in the
    board's activity, not in FOR YOU. The daily cap still binds: with
    `max_raids_per_day = 2`, a third raid on billing-api within 24 hours is
    refused, and the refusal names the cap.
- **`fix_mode`** decides what happens when a raid breaks in: a qualified
  counterexample that a fresh replay confirmed.
  - **`"proposed"` (default).** Say the raid finds that a refund of `-1`
    cents comes back negative, and a fresh replay reproduces it. You get one
    FOR YOU card, "Vector broke in: billing-api/src/refunds", whose question is
    "Send a minion to fix what Vector broke in billing-api/src/refunds?". It
    shows the invariant, the counterexample and
    the replay seed, and its Details hold the frozen contract, the shrink path
    and the receipts. Only Accept makes Gru dispatch the fix heist. Decline is
    recorded, and the same requirement and invariant is not proposed again
    until that package's code changes.
  - **`"autonomous"`.** The same break-in dispatches the fix heist at once,
    and you see "Vector fix heist dispatched" in the board's activity. If the
    dispatch fails, Gru gets an action-required row, and the dispatch is
    retried every five minutes.

  Either way, the fix runs through normal review, convergence, verification
  and readiness.

Asking Gru in chat to raid a package counts as your Accept. It is checked
against the same candidate list, so a package code excluded is refused, with
the reason. With `enabled = false`, a chat request is refused and says how to
turn raids on.

### Onboarding: `proposed`, `autonomous` or `off`

`[onboarding] mode` decides what GC does about a managed repository whose
origin default branch has no `.gru-command/worktree.toml`. Such a repository's
lanes get no setup and no verify command. [ONBOARDING.md](./ONBOARDING.md)
describes the whole flow.

- **`"proposed"` (default).** Say `swift-app`'s origin `main` has no manifest.
  At start you get one FOR YOU card, "Set up swift-app for Gru Command". Accept
  dispatches a heist whose minion reads the repository's CI, build files and
  README and opens "Onboard swift-app to GC". Decline is remembered:
  swift-app is not proposed again until you ask Gru to propose it. A restart
  while the card waits posts no second card.
- **`"autonomous"`.** The same scan dispatches the heist straight away. You see
  "Onboarding heist dispatched: swift-app" in the board's activity, not in FOR
  YOU. Only a repository's first onboarding heist starts this way. If it ends
  without the manifest reaching origin, the next scan asks you with a card.
- **`"off"`.** Nothing is checked, proposed or dispatched, and the installer's
  consent file is not read. An onboarding heist that is already open is still
  proven before review
  ([ONBOARDING.md](./ONBOARDING.md#proof-before-review)): `off` stops new
  onboarding, never the gate on an open PR.

If origin cannot be reached, nothing happens: GC logs why and checks again at
the next start. Answering yes to the wizard's "Onboard them now?" skips the
cards for those repositories in any mode except `"off"`.

### Disk: `disk_budget_gb`, `min_free_disk_gb` and `reclaim_mode`

Three `[worktrees]` keys keep GC from filling the disk (#427).
[WORKTREES.md](./WORKTREES.md#8-disk-view-budget-and-floor-427) describes the
whole flow. GB here is 2^30 bytes, as `df -h` counts. Each GB value is a
finite number from 0 to 1000000; anything else refuses to load, naming the
key.

- **`disk_budget_gb = 30`** (default). Say GC uses 34 GB under `data_dir`: three
  lanes of merged jobs, five idle lanes and their review folders. At its next
  check (every five minutes, and after each lane is created) GC removes the
  settled plan preview folders (recorded approvals or refused presses whose
  files no ledger record mentions), releases the merged jobs' lanes once they
  have settled (their work is saved first), deletes those jobs' review folders,
  then slims idle lanes, oldest idle first. It stops once it uses at most 27 GB
  (90% of the budget), and starts again only over 30 GB. Each step is recorded.
  The budget never stops or refuses a heist.
- **`min_free_disk_gb = 10`** (default). Say the disk lanes are created on (or
  `data_dir`'s) has 6 GB free. A new job lane, or a writer child's lane, waits
  in a queue, and its note says "queued: 6.0 GB free is below the 10 GB floor
  ([worktrees] min_free_disk_gb)" and what GC is doing about it ("GC is freeing
  space", "the reclaim card is waiting for the owner's decision", or "nothing
  more can be freed without losing work; Gru has been told"). GC frees space at
  once, and once the disk has 10 GB free the lanes are created one at a time.
  Review lanes never wait. A floor at or above the disk's size could never be
  met: GC treats it as off and tells Gru.
- **`reclaim_mode = "automatic"`** (default) frees the space on its own,
  removes settled plan preview folders even under budget, and
  releases a finished job's lane itself, about ten minutes after the job ends,
  whether or not the disk is over its budget. Say job 12 is merged at 10:00 and
  GC uses 8 GB of its 30: at a check from 10:10 on, GC saves what the lane
  holds, removes it, and deletes its branch if the branch's commits are kept
  elsewhere. It never kills a process or asks about one: a lane with a process
  in it, a paused release, a hold or a review still running is left. Cleanup
  goes first: the autopilot (`sweep-ack`) or Silas releases only a lane
  cleanup has not released after 30 minutes. With
  `[silas] sweep_interval_ms = 0`, such a lane reaches them at the next wake,
  which may be later than that. With **`"proposed"`**, cleanup's opt-out, it
  frees nothing unasked, and the autopilot and Silas are offered a finished
  lane at once; to keep the autopilot from releasing it, set
  `sweep-ack = "off"` under `[silas.autopilot.rules]`. Over the budget or
  under the floor, GC posts one FOR YOU card listing each step and the space
  it frees, and does nothing until you Accept. Decline changes nothing, and GC asks again once its usage
  grows by another 10% of the budget past its usage when you declined.
  Switching back to `"automatic"` withdraws an open card at the next start.

When GC is over the budget or under the floor and nothing it can free remains
(every lane in use, say), Gru gets one row naming GC's usage by category, the
largest lanes and how much of the disk is not GC's. The row closes itself once
the condition clears. `0` turns the budget or the floor off; the board's disk
row and `GET /api/disk` still show the numbers. With both at `0` there is no
disk limit to hold, but `"automatic"` still releases finished jobs' lanes;
`"proposed"` is what turns that off.

### Silas autopilot: on by default

`[silas.autopilot]` runs Silas's routine ops steps in code before the Silas
model is woken, so they cost no model turn
([FLOW.md](./FLOW.md#ops-follow-through-silas-hosted-owner-ruling-2026-09-21)
lists them). Say a heist's pull request turns green: the next pass starts its
review, and Silas gets no turn for it.

It is on and enforcing by default, with one rule off (below). To turn it down:

- **All of it:** `enabled = false`.
- **One rule:** set it to `"off"` (does nothing) or `"dry-run"` (only records
  what it would do) under `[silas.autopilot.rules]`, for example
  `sweep-ack = "off"`.
- **Every rule without its own entry:** `default_mode = "dry-run"` or `"off"`.

**One rule ships off.** `verification-repair` would send a repair directive for
every failed verification run, including runs that fail on purpose, so it
stays off until it can tell them apart. Meanwhile Silas judges each failed
run. `default_mode` does not turn it on. To turn it on anyway, give it its own
entry, `"enforce"` or `"dry-run"`:

```toml
[silas.autopilot.rules]
verification-repair = "enforce"
```

**After an update.** A file generated before this was the default states
`enabled = false` and `default_mode = "dry-run"`. The first service start of
a build with this default switches it over once
([default upgrade 1](#new-defaults-for-existing-installs)), as long as it
still holds both values and has no rule of your own under
`[silas.autopilot.rules]`. The generated `verification-repair = "off"` line,
which a re-run of the setup wizard adds, does not count. If you changed any
of the three, all of them stay as you set them. To opt in yourself then, set
these two lines under `[silas.autopilot]` and restart:

```toml
[silas.autopilot]
enabled = true
default_mode = "enforce"
```

A file with no `[silas.autopilot]` table, or without one of those two keys,
takes the new default for what it leaves out. That includes a file that says
`enabled = true` and has no `default_mode`: its unlisted rules now enforce,
all but `verification-repair`, which is off unless its own entry says
otherwise.

### Nefario's briefing review: stage auto, 1, 2 or 3

`[briefing_review]` configures Nefario, the pre-dispatch review of a heist
briefing ([BRIEFING-REVIEW.md](./BRIEFING-REVIEW.md)). Two keys:

- **`enabled`** (boolean, default `true`). `false` is the stop state: a
  commission answers 503 `briefing_review_disabled`, the dispatch gate admits
  everything, and the cockpit card shows zeros. Nothing else changes: Perkins,
  intake approval, merge authority and the verbatim-briefing contract are
  untouched either way.
- **`stage`** (exactly `auto`, `1`, `2` or `3`, default `auto`). `auto` follows
  the tier: high and medium are enforced, low is advisory. Stage 1 records
  provenance and refuses only a **false** provenance claim — a dispatch that
  says "READY" for a review that holds no verdict, or names a sha it is not
  dispatching. Stage 2 refuses a **high-tier** dispatch whose exact briefing sha
  has no `READY` review and no recorded push-back, before any job row exists.
  Stage 3 forces high and medium enforcement. Low stays advisory at every stage.

The default is **`stage = "auto"`**: enforcement follows the tier; every
non-low tier is held (today high and medium), and low is advisory. Auto is
forward-looking: a tier added later is enforced without a config edit; stage 3
pins today's high + medium set. Set `stage = 1` (advisory), `2` (high only)
or `3` (force high + medium) to override it. Promotion is a config change, not
a code change. Before a flip, in-flight reviews at the newly enforced tier are
revised or pushed back.

The section is emitted **as a commented example** in a freshly generated config
so a default config stays parseable by a pre-Nefario build after `gru roll`; a
re-run re-emits it active, like `[env]` and `[pacing]`. An install that has
enabled it and wants to roll back must remove the block first. Invalid values
fail loud: `briefing_review.stage must be "auto", 1, 2 or 3 …`.

### Mailbox recovery cadence

`[chat].mailbox_reconcile_interval_ms` is an integer **1–2147483647** in
milliseconds, default **300000**; larger values are rejected before Node can
clamp them into a one-millisecond timer. Recovery also runs at startup and on coalesced ledger source
events. It executes metadata reconciliation only; actual model turns still pass
all existing Gru admission gates. `notify_wake = "never"` remains passive-only
and records explicit admission deferrals. Rechecks do not grant owner-stop,
merge, deployment or restart authority.

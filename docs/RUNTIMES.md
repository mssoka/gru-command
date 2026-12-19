# Runtime adapters

Gru Command hosts every agent session behind the `AgentRuntime` interface
(`src/runtime/types.ts`). Nothing above the adapter layer may import a
concrete adapter — the interface is the contract (SPEC ruling 4).

## Default runtime

New installs and generated configs (`config-generate`, the setup wizard) write
`[runtimes] default = "claude-code"`. `pi` remains fully supported: choose it with
`config-generate --runtime pi` or `--answers '{"runtime":"pi"}'`. Existing
`config.toml` files keep whatever they say (including a config with no
`[runtimes]` table, which still resolves to `pi`); regenerating with `--force`
adopts the existing runtime unless one is chosen explicitly. Switch an existing
install by editing `[runtimes] default`.

A switch does not carry a conversation across: the Gru resume pointer records
the runtime that wrote its session, and a pointer recorded under the other
runtime spawns a fresh session (one warn in the log, one chat notice, the old
transcript untouched on disk). A pi session is never projected as claude-code
or the reverse — the formats differ, and the pi adapter refuses a transcript
whose header names another runtime by name.

[RUNTIME-PARITY.md](./RUNTIME-PARITY.md) holds the parity matrix between the
two runtimes, its guard, the declared gaps and the rollout notes for changing
the default. Both runtimes take Silas directives and re-briefs with exact
admission (#424); an interrupted directive is never resumed on Claude Code.

## Capability matrix

| Capability | `pi` | `claude-code` | Meaning |
|---|---|---|---|
| `streaming` | ✅ | ✅ | text/thinking deltas emitted live (claude: `--include-partial-messages`, with a complete-frame fallback) |
| `steer` | `native` | `queued` | mid-turn steering; claude's `-p` surface has no mid-turn channel → the interface layer queues-until-idle |
| `resume` | `file` | `file` | sessions resume from durable state (claude: `--session-id`/`--resume` chaining) |
| `images` | ✅ | ✅ | image content accepted in prompts (claude: base64 blocks in the stdin user frame; every Claude model accepts images, so no model metadata gates it) |
| `thinking` | ✅ | ✅ | thinking output surfaced as events |
| `thinkingLevelControl` | ✅ | ✅ | thinking level settable per spawn (claude: `--effort`) |
| `followUp` | ✅ | ❌ | claude has no native followUp channel — queued messages deliver as fresh prompt turns |

## Product-native tools in review sessions (SPEC ruling 4)

Review semantics are harness-independent: above the adapter layer the same
session declaration (`IsolatedReviewPolicy` — system prompt, confined file
tools, and optional `nativeTools`) drives both runtimes, and callers never
branch on harness. The ADAPTER implements the declaration:

- **pi** injects declared `nativeTools` in-process as custom tools on the
  same session (one shared helper, whether the source is `reviewLead` or
  `isolatedReview`), alongside the confined read-only review tools.
- **claude-code** starts one session-scoped `ReviewMcpBridge` for any
  isolated-review session that declares native tools and exposes EXACTLY
  that declared set over a private 0700 Unix socket; the CLI sees it via
  `--mcp-config` + `--allowedTools`. The bridge lives and dies with its
  handle — closed on dispose and on failed-spawn cleanup — so every
  concurrent lens child of a round owns one bridge and none leaks. The MCP
  server forwards a tool result to the CLI as its text only and drops the
  bridge's summary details, never sending `structuredContent`: Claude Code
  shows the model the structuredContent JSON instead of the text when both
  are present, which would hand the lead summary counts in place of
  specialist findings or preflight errors. Claude Code also replaces a
  result over its inline limits with a pointer to a file the confined lead
  cannot open, so each review tool declares
  `_meta["anthropic/maxResultSizeChars"]`, review sessions run with
  `MAX_MCP_OUTPUT_TOKENS` set, and the host bounds what a tool hands the lead
  below both (`src/runtime/review-mcp-bridge.ts`, the same bounds on pi). A
  specialist result the lead could never read whole fails its attempt with
  retry feedback; a batch that does not fit one response delivers whole
  results and lists the rest as `withheld` for the lead to collect; the
  preflight error list and the prior-revision listing carry what fits plus
  an exact omitted count. A tool error is cut by Claude Code past ~10,000
  characters, so a submission rejection stays under that and points at
  preflight for the full list. The bridge keeps a settled success for a
  caller whose transport wait ended (it re-attaches with the same request)
  and drops it once its response is flushed to a live caller, so a retry or
  a collect with the same arguments runs for real. The MCP server's
  15-minute wait answers still-running only on a quiet transport: a
  response already arriving is read to its end, not dropped.

Outside review sessions, a minion's child-worker tools (#161) are hosted
only on **pi**: the registry wires them only when a spawn resolves to pi,
and a claude-code minion spawns without them (logged once per job; see
[FLOW.md §4e](./FLOW.md)). `HOSTS_SESSION_TOOLS` in
`src/runtime/capabilities.ts` records which runtime can host them.

Every other adapter difference (steer channel, resume mechanics, context
accounting) remains a declared adapter-level capability; none of it changes
what a review session can see or do.

## Context controls

`AgentHandle` also has optional provider-owned controls:
`getContextUsage()` (fresh whole-context tokens/window/percent or `null`),
`compact()` (native in-place compaction), `canCompact()` (live idle/capability
check), and `isCompacting()`. `canCompact()` may be false even when the method
exists, while a turn, queue, or native reconciliation is active. These are not
inferred capability booleans: presence plus live state determines the chat
snapshot. Fallback wrappers forward them while preserving their
single-operation queue.

- **Pi:** usage comes directly from `AgentSession.getContextUsage()` and
  compaction from `AgentSession.compact()`. Native compaction lifecycle
  events map to runtime `compaction_start/end`; the adapter owns one lifecycle
  through post-terminal identity reconciliation, ignores provider duplicates,
  and emits exactly one failed terminal if disposal wins. The terminal event is
  the result authority (missing/failed terminals reject), and the adapter
  verifies the session id/file did not change.
  Pi also compacts automatically: before a prompt, between a completed tool
  round and the next model call, and after a run's final reply. After an
  error reply, or a truncated reply without tool calls, Pi may compact and
  continue the turn; GC reads only that linked shape (an error or call-less
  length reply, a compaction linked on it, a reply continued from it), never
  Pi's reason for it. A retryable provider error Pi auto-retries instead is
  read by its live `retry-start` receipt
  ([DIRECTIVE-RECOVERY.md](./DIRECTIVE-RECOVERY.md)). The adapter
  publishes an automatic compaction's terminal at Pi's settle point, as
  soon as Pi's compaction flag clears. Next-turn
  preparation waits for it before a directive's authority check. A
  continued reply has no preparation and relies on that settle point, so it
  is ordered while Pi's own compaction holds the flag alone; another holder
  (a manual compaction or a branch summary) can let the continued reply
  start first. A directive's admission publishes a terminal still withheld
  once the flag has cleared, and refuses the directive while a terminal is
  withheld, a compaction is still running, or its handle was disposed. Only
  while another holder keeps Pi's flag set can a terminal stay withheld past
  the settle point; a start that arrives then joins the open episode. A
  joined episode publishes one terminal: success when any compaction in it
  wrote its summary, otherwise the first failure's own error (the root
  cause; a later failure is logged); a cancelled cycle publishes `compaction
  aborted` only when nothing else ended the episode. A compaction still
  running (a joined one included) holds next-turn preparation as it holds
  Pi, until the run's abort or disposal. Once Pi has emitted a terminal, the
  reconcile bound disposes the handle only if Pi's flag is still set 5 s
  later. Each ends the wait with a refusal. Which automatic compactions
  directive proof walks past is in [SUPERVISION.md](./SUPERVISION.md).
- **Claude Code:** usage is measured live from each turn's stream-json and
  never seeded from transcripts (#461).
  - `tokens` is `input_tokens + cache_creation_input_tokens +
    cache_read_input_tokens` of the turn's latest main-thread assistant
    frame: the prompt that call sent, without its own reply. The blocks of
    one API message repeat that call's usage, so the latest frame replaces
    and never adds.
  - These frames never count:
    - frames with a `parent_tool_use_id`, which belong to subagents;
    - the CLI's flagged API-error message;
    - zero-token frames, which are the CLI's own `<synthetic>` replies such
      as "No response requested.".
  - A main-thread `compact_boundary` inside a turn resets the measurement
    until a later call.
  - `contextWindow` is the result frame's
    `modelUsage[<that frame's model>].contextWindow`. That map's token
    counts are cumulative over the turn and are not used.
  - Usage is `null` when any of these holds:
    - the turn made no API call, or its latest main-thread frame has
      malformed usage or no model;
    - the window is missing;
    - the prompt exceeds the window (a call that succeeded fit its window,
      so that window cannot be the call's);
    - the turn's result is an error (owner ruling 2026-10-21: an errored
      turn leaves no measurement);
    - a turn or compaction has started, until a turn ends with a measured
      result;
    - the handle is fresh or resumed and has not yet had such a turn.
- **Claude Code compaction** runs native
  `/compact` through a dedicated `--resume <same uuid>` machine-output
  process. Its frames append to the same product transcript for forensics,
  but a control-only translator suppresses all command output from chat.
  Init/session/result frames and the native compact status/boundary are
  validated; a successful slash-command result alone is not success, and
  failure leaves the session usable.

Both adapters reject controls while a turn/control is active. Claude disposal
is shared by concurrent callers and bounded through TERM/KILL plus transcript
settlement before releasing the session lock. New chat is not an adapter
`reset`: orchestration mints a wholly fresh unresumed handle and atomically
swaps it at the durable chat boundary.

## Claude Code adapter (`claude-code`)

Hosts sessions on the Claude Code **headless CLI** — `claude -p` with
stream-json I/O and session-resume flags (SPEC ruling 4: the CLI surface,
NOT the SDK/control protocol).

**Process-per-turn.** Every delivered prompt spawns one process:

```
claude -p --output-format stream-json --input-format stream-json \
  --verbose --include-partial-messages \
  (--session-id <uuid> | --resume <uuid>) [--model M] [--effort E] \
  --permission-mode bypassPermissions --tools <role tools> \
  --append-system-prompt <role prompt> \
  [--strict-mcp-config [--mcp-config <session>.jsonl.<handle>.project-mcp.json]]
```

fed with ONE stdin user frame (text, or image blocks + text) followed by
EOF; the turn ends with the `result` frame and the process exits (exit 0).
There is no long-lived process and no mid-turn channel: `steer` is a
declared gap (`queued`), served by the interface fallback — a mid-turn
steer is held and delivered as a fresh prompt turn once the agent is
idle, never interleaved.

**Session continuity.** The adapter mints the session UUID at spawn
(`--session-id` on the first turn) and chains later turns with `--resume`
on the same UUID. Continuity rides claude's own transcript store under
`~/.claude/` — that is the harness's private resume substrate; the product
never reads it. The PRODUCT transcript is the raw NDJSON frame stream
appended verbatim to the session-store file, plus one adapter-written
`{"type":"user", …, "gc_prompt":true}` frame right after each turn's
verified `init` recording what the turn was asked (stdout carries only
claude's side; the CLI's `--replay-user-messages` is deliberately not used
because it also echoes the worker-verification permission responses).
API failures carry the CLI's typed failure (`api_error_status` + `error`
code, e.g. `429`/`rate_limit` for a claude.ai usage limit) as typed
provider-response provenance with provider `anthropic-claude-native` and the
CLI-resolved model; the error text ends `(HTTP <status>[, <code>])`, or
`(<code>)` when the CLI attached no status, so a
Claude quota wall takes the same path as a pi lane's: bounded `[pacing]`
retries, the supervisor's quota-wall stop, and — by default
(`[provider_recovery] claude_native = true`, independent of the GLM/Codex
`enabled` switch) — a provider wait read from the claude.ai usage endpoint
that resumes the lane when the window resets (API-key/override contexts
are left to Gru; turning a provider's switch off hands its open waits to
Gru at the next boot as action-required notices — none where the owner
already holds the lane's stop — never stranded)
(`sessions/<role>/--<dashed-cwd>--<hash8>/<ISO-ts>_<session-uuid>.jsonl`),
so the lock / hourly backup / boot growth-detection machinery applies
unchanged (SPEC ruling 12). Resume by `resumeFile` reads the session id
back out of the transcript's frames, is confined to the store, locks
before reading, and rejects a file already hosted by this process.

**The claude.ai usage read** (#610). The wait's check is one read-only
`GET /api/oauth/usage` with the native login's own token, no generation.
It accepts two body shapes and checks each field it reads:

- the traced shape (2026-09-28): windows under `windows`, `utilization` a
  fraction, `resetsAtUtc`, optional `scopedLimits`;
- the shape the endpoint serves today (read 2026-12-10 and 2026-12-11):
  `five_hour` and `seven_day` at the root (`five_hour` is null while no
  session window applies), `utilization` a percentage, `resets_at`, an
  optional `locked_reason`, and a `limits` list whose entries name their
  `scope`. The other root keys (null per-model buckets, `extra_usage`,
  `meter`, `spend`, `seven_day_breakdown`, `weekly_scoped_shares`, ...)
  are not read; a per-model bucket counts only once it holds a window.

A window or listed limit at its cap, or locked, holds the wait while it
may cover the lane's model: an all-model window or unscoped limit always
does, and a per-model bucket or model-scoped limit does unless its model
family (opus/sonnet/haiku/fable) clearly differs from the lane's. A body
of neither shape fails closed (`owner-controlled (unsupported-contract)
— hold preserved`). The failed check and the body's key paths with their
JSON types, never a value, go on that `provider.probe-result` event
(`diagnostic: {mismatch, body_shape}`) and in a warn log line, so a
changed contract can be read without a credentialed request. A Silas slot
wait does not depend on the read. Once its stopped session is disposed
and a later session of the slot completes a turn without an error after
the wait opened, the wait settles as `superseded` (`why: outlived`,
`outlived_by: <agent>`). That frees and resolves the slot's stop alert,
and nothing is resumed or replayed.

**Emergency console** for a claude-hosted session: stop the service, then
`claude --resume <session-uuid>` (newer CLIs find the id from any directory;
pre-v2.1.223 CLIs only search the current project directory — run it from
the session's cwd, which the transcript's `system/init` frame records:
the lane worktree for a minion, the workspace root otherwise). The product transcript is not claude's
format — it is the forensic record, not the console's input.

**Events.** `system/init` starts the turn (state `streaming`, `turn_start`;
a session-id mismatch kills the process and rejects — never continue a
foreign session). `stream_event` partials become text/thinking deltas and
tool input updates; complete `assistant` frames are the no-partials
fallback (per-kind dedupe: never emitted twice); the CLI's synthetic
API-error message (`is_api_error_message`) is never streamed as the
agent's words — it becomes the turn's error detail; `tool_use`/`tool_result`
blocks become `tool_start`/`tool_end` (`is_error` → `isError`);
`tool_progress` heartbeats become `tool_update`. A `result` frame ends the
turn: `is_error: true` is an IN-BAND error (error event, sticky `error`
state, the prompt RESOLVES, the next turn recovers — pi parity); a process
that exits without any result frame is a transport failure (the prompt
REJECTS with the stderr tail). Informational frames
(`rate_limit_event`, hook events, `api_retry`, unknown future types) are
skipped by design. Dispose SIGTERMs (the CLI aborts and exits 143),
escalating to SIGKILL after a grace window.

**Permissions and roles.** Headless has no interactive approval channel,
so sessions run `--permission-mode bypassPermissions` with `--tools`
restricted to the role's mapped built-ins (read→Read, bash→Bash,
edit→Edit, write→Write, grep→Grep, find→Glob, ls→Glob — the CLI silently
ignores names it does not ship, and it no longer ships `LS`); the role
system prompt rides `--append-system-prompt`. `--tools` restricts built-ins
only, so MCP servers are governed separately by `[runtimes.claude-code] mcp`
(owner decision 2026-10-15, off by default): `"none"` (default) passes
`--strict-mcp-config`, so a session gets exactly its role's tools, like pi;
`"project"` loads only the session cwd's checked-in `.mcp.json` — the blob
committed at HEAD (a regular file, never a symlink), while the working file
is byte-identical to it — re-checked every turn and compaction (each is a
fresh CLI process) off the event loop. The CLI reads a private owner-only
copy of those verified bytes beside the session transcript (one per handle,
so a resumed session never shares its predecessor's), never the lane path.
An untracked, staged-only, edited, symlinked or missing file loads nothing
that turn. The comparison is byte-exact — git's eol/smudge conversion would
run lane-configured filters — so an autocrlf-converted checkout gets its own
line-ending reason. A git or file failure is logged at warn with its own
reason; git runs without inherited repository-routing variables. A file the
CLI itself would refuse on every turn (not JSON, not an object, no
`mcpServers` object) is refused with its reason. A server the CLI skips is
logged by name with the CLI's own skip code (or `unknown reason` when the code
is not code-shaped or holds a credential-shaped run) — never its free text,
which can echo rejected values; one it keeps but cannot start, or that needs a
sign-in a headless session cannot give, is logged by name with a fixed
description. A name is logged only when it is a label (a letter or number of
any script, then letters, numbers and combining marks with `_ . -`, parentheses
and spaces, or the CLI's `plugin:<plugin>:<server>` form, up to 80 code points)
with no credential-shaped run (24+ ASCII letters and digits in a row, or a
UUID); any other — a key can be a credential URL — is logged as
`(name withheld #N)`, numbered within each log entry. In user mode an entry
the CLI's validation rejects
leaves no signal, so GC cannot log it. The CLI's full diagnostics go to its
debug log (`~/.claude/debug/latest`): in project mode run
`claude -p "x" --strict-mcp-config --mcp-config .mcp.json --debug` in the lane
(the prompt must come before the variadic `--mcp-config`), in user mode
`claude -p "x" --debug`. Either makes a model call and starts the servers (in
project mode the commands the lane's `.mcp.json` names — read it first), and
the debug log can contain credentials — do not share it. HEAD is
lane state a session with a shell can commit to, so only roles whose own
tools include a shell load project servers (a server is a command such a
session could already run); a read-only role never runs a command another
session committed. `"user"` loads the operator's own
Claude MCP configuration (claude.ai connectors included), all without
prompts. Isolated review sessions and sessions with a narrowed role-tool
override (bounded child workers) are always strict regardless. The richer
per-role permission model is E8 territory; LAN bind + pairing token
(ruling 9) is the v1 security perimeter.

**Model & thinking.** `"default"` omits both flags (claude's own
configuration decides). Claude Code is always Anthropic, so a model needs
no provider: the CLI's own names (`opus`, `claude-opus-5-5`) are the native
form, and every Claude model accepts images (no catalog lookup gates vision
for any name, alias or `"default"`). An explicit `"provider/model"` reference strips
the provider segment for `--model` (`anthropic/claude-x` → `claude-x`;
Bedrock-style dotted ids survive: `bedrock/us.anthropic.claude-x` →
`us.anthropic.claude-x`). Thinking maps to `--effort`; claude accepts
`low | medium | high | xhigh | max | ultracode`. A pi-only level in the
shared `[thinking]` tiers (`minimal`) is passed over like a pi model ref;
anything else — an explicit `[runtimes.claude-code]` level or spawn option
outside the set, or a typo in any tier — fails loud at spawn naming the
valid set. `--effort` is a
recent CLI flag: a too-old binary fails at startup with a stderr naming
the flag, which surfaces as a loud transport failure at the first prompt.

**Failure health.** A `claude` binary that is missing/unrunnable at spawn
(probed once, cached, re-probed after failure) marks the adapter `down`
and the error names the binary; a mid-life ENOENT does the same. A turn
that crashes does NOT mark the adapter down — the binary demonstrably
worked. Caller-facing spawn failures (a stale/foreign/corrupt
`resumeFile`, a lock conflict, a double-resume) never touch adapter
health either. A spawned-but-never-prompted transcript (empty file —
service restart between spawn and first prompt) resumes by adopting the
session uuid from its FILENAME and re-minting it on the first turn —
the session never registered CLI-side, so there is nothing to `--resume`.

**Turn liveness** is NOT the adapter's job: there is deliberately no
turn-duration or frame-silence timeout here (a wedged `claude` process
pends its prompt until disposed). The supervision epic (E7) owns restart
ladders and crash-loop breakers; the operator escape is `dispose()`.

Note: piped stdin is capped at 10MB by the CLI — prompts with large image
sets must stay under it (fine for chat-scale attachments). The transcript
append stream ignores backpressure per frame — frame sizes are bounded by
the CLI's own tool-output truncation, so the buffer stays small in
practice.

## Runtime probe (E9 wizard feed)

`src/runtime/probe.ts` — `probeRuntimes()` detects the installed runtime
CLIs (`pi`, `claude`): resolves the binary on PATH, runs `--version` with
a timeout, parses the first semver token (raw line kept), and attaches the
adapter's declared capability set. Absence/failure/timeout report
`installed: false` — the probe never throws. Synchronous by design: it
runs at wizard/boot time, never on a hot path.

## Model & thinking level policy (SPEC ruling 16)

- **Default = the runtime harness's own configuration.** The sentinel
  `model = "default"` means "whatever pi / Claude Code is themselves
  configured to use" — the product never hardcodes a model. (An empty
  value means the same at the `[models].default` / `[thinking].default`
  tiers only — kept for configs written before the runtime layer shipped;
  every other tier rejects empty overrides.)
- Explicit overrides are `"provider/model"` strings (pi) validated
  **fail-loud** at spawn: an unresolvable reference is an error naming the
  reference, never a silent fallback. The pi adapter first tries ONE bounded
  network catalog refresh (see below) and only then fails.
- **Catalog freshness (pi).** The runtime is created offline
  (`refreshOnCreate: false`) so healthy spawns never wait on the network and
  the 2026-09-20 settings-default auth fix stays intact. When a reference
  misses the offline catalog, the adapter performs ONE bounded refresh
  (`ModelRuntime.refresh({ allowNetwork: true, signal })`, target only the
  referenced provider when it is known, full refresh otherwise) and then
  re-resolves. The deadline is `[runtimes.pi] model_refresh_timeout_ms`
  (default 10 000 ms); `[runtimes.pi] model_refresh = false` keeps the
  catalog strictly offline. A second miss fails loud with the reference, the
  refresh outcome, and the nearest registered models for that provider.
  Concurrent unknown-model failures share one in-flight refresh.
- Thinking levels: `"default"` passes through; pi accepts
  `minimal | low | medium | high | xhigh | max` and rejects anything else
  at spawn (fail-loud — pi CAN set the level). claude-code accepts
  `low | medium | high | xhigh | max | ultracode` (mapped to `--effort`)
  and likewise rejects the rest. An adapter that CANNOT set
  thinking declares `thinkingLevelControl: false`; a non-default request
  against it degrades to **warn + proceed**.
- Resolution precedence (most specific wins; an explicit `"default"` at a
  narrower tier shadows wider tiers — you can un-set a global per runtime):
  1. spawn options (`model`, `thinkingLevel`)
  2. `[runtimes.<id>.roles]` per-runtime per-role entries
  3. `[models.roles]` / `[thinking.roles]`
  4. `[runtimes.<id>]` per-runtime `model` / `thinking_level`
  5. `[models] default` / `[thinking] default`

  Claude Code is always Anthropic: for `claude-code`, a model in the shared
  tiers 3 and 5 applies only when it names no provider, `anthropic`, or has
  an Anthropic cloud-route id SHAPE — a Bedrock id (`[region.]anthropic.…`)
  or a Vertex id (`claude-…@YYYYMMDD`). Any other provider (`openai-codex/…`,
  or a reseller's own Claude id such as `github-copilot/claude-sonnet-4.6`)
  is a pi reference that claude-code resolution passes over. A shared-tier
  thinking level the claude CLI does not accept (pi's `minimal`) is passed
  over the same way. The registry logs every pass-over where it resolves the
  policy; resolution ends at `"default"` — Claude Code's own model/effort —
  when nothing else applies. Explicit `[runtimes.claude-code]` tiers and
  spawn options are never filtered.
- **Deliberate policy — pi's own default model precedence (owner ruling
  2026-10-16, #360 A3).** When the resolved reference is `"default"`, pi's
  own precedence decides, unchanged by GC. A resumed session's persisted
  model comes first. Then comes the settings default, read through pi's
  SettingsManager exactly as pi merges it: the project's `.pi/settings.json`
  over the global agent `settings.json`. Last is pi's own first available
  model. An explicit `"provider/model"` at any tier always wins over all
  three. This mirrors the harness rather than a GC choice, so a project
  setting or a resumed session may select a different model than a fresh
  global spawn would.
- **Known limit — resumed sessions (issue #24).** A resumed session's
  persisted model outranks the settings default, so a saved model whose
  provider has no credentials fails at prompt time instead of falling back
  to the default.

See [CONFIG.md](./CONFIG.md) for the exact schema and examples.

## Single-writer rule (SPEC ruling 1)

One prompt-owner per live turn:

- `prompt()` while ANY turn is live is queued (event `queued`,
  `reason: single-writer`) and delivered when the agent goes idle — turns
  never interleave, and the queued caller's promise resolves only after
  their turn completes.
- The live turn's owner keeps native mid-turn channels: `steer()` and
  `followUp()` pass straight through to the runtime.
- A non-owner's `steer()`/`followUp()` during a live turn queues like a
  prompt. Unnamed callers are attributed to the HANDLE's own principal
  (one chat brain per session); two distinct sessions always attribute
  differently, so a stranger can never steer natively. Attribution is
  identity-by-name, not authentication: a caller who knowingly claims the
  owner's name passes through. (Real auth arrives with pairing, E4/E9.)

## Fallback semantics (interface layer)

Runtimes declaring `steer: "queued"` (cannot interrupt mid-turn) get
`withFallbacks()` wrapping (`src/runtime/fallbacks.ts`): the uniform
never-interleave contract — while a turn is live, prompt() AND steer()
are held and delivered in arrival order once the agent reports a
non-busy state (idle OR error — an error-ended turn never strands the
queue). Held steer calls carry reason `steer-unable`; held prompt/
followUp calls carry reason `single-writer`. Callers observe the queue
event and their call resolves after their delivered turn completes —
the same guarantee a native-steer runtime offers, implemented above the
adapter.

No session spawns in production until the chat epic (E4) — the registry
exists, boots, and is health-observable; `agent_session` honestly reads
`no-session` until then.

## Session store (SPEC ruling 12)

Sessions persist as **append-only jsonl** under `<data_dir>/sessions/`,
in standard pi patterns: `sessions/<role>/--<dashed-cwd>--<hash8>/<timestamp>_<uuid>.jsonl`
where `<hash8>` is an 8-hex sha256 prefix of the resolved cwd (pi's own
dashed transform collides for `/a-b/c` vs `/a/b-c` — the suffix keeps
them distinct). The path is declared via `/health` (`session.path`).
The sessions dir is created owner-only (0700): transcripts carry full
prompt/tool content, so nothing but the owner should traverse it.

- **Exclusive lock**: the active session file holds an inter-process
  exclusive lock (sidecar `<file>.lock`: pid, heartbeat and the holder's OS
  start identity). A second writer is rejected loudly, naming the holder. A
  lock whose recorded holder is PROVABLY GONE on this host is reclaimed on the
  next attempt and logged: the record must be a complete identity bound to this
  host (host, pid, boot id, parseable heartbeat); the recorded process must be
  positively gone; and the exact lock pathname must be unchanged — device,
  inode and complete content re-checked right before the unlink, so a
  replacement installed during observation is never deleted. The process is
  gone when its pid is (`ESRCH`), or when the pid is alive but the process
  holding it started at another time than the lock records — a pid handed on
  by a host restart, or a container whose service always runs as one pid. The
  container case holds only while the host name is unchanged: a recreated
  container gets a new one by default, and the old lock is then refused. The
  start identity is the one the dead-review-host proof reads (Linux boot id and
  start ticks, macOS `ps` start time in UTC). A live pid (`EPERM` included)
  stays refused when the lock records no identity (an earlier build wrote it),
  when the identity cannot be read, or when the two are in different forms.
  Heartbeat age is evidence in the log line, never the proof: a fresh
  heartbeat does not block a proven reclaim. The reclaim's `heartbeat_age_ms`
  is the age, at the reclaim moment, of the holder's last recorded heartbeat
  (its last write to the lock file) — telemetry that says how long the lock was
  left behind. A lock recorded under another host name is refused, so renaming
  the host leaves its locks for an operator. A live holder of a readable lock
  is refused.
  **The limit:** the proof is local, because a pid and its start identity mean
  something only inside one pid namespace. Two instances on one data directory
  in different pid namespaces were never protected from each other, and with
  the start identity this now includes two that run as the same pid (refusing
  an equal live pid used to protect them by accident). Such instances must
  never overlap on one data directory.
- **Unreadable lock**: the lock is created and then written, not renamed into
  place and not synced, so a power cut or a kill in between can leave it empty
  or half written. Such a lock (text that does not parse) names no owner, so
  nothing can be proven: it is refused while fresh and reclaimed once it has
  gone unchanged for 60 s, with a log line. A running holder rewrites its own
  unreadable lock at its next 5 s heartbeat, and logs once if it cannot. A live
  holder's lock can still go unchanged for 60 s, and be reclaimed, when its
  heartbeat does not complete for that long (a stalled process, a suspended
  host, a rewrite that keeps failing) or when it runs the previous build, which
  does not rewrite it. Text that parses but names no owner is never reclaimed,
  and neither is any unreadable lock outside this ordinary acquisition: the
  native host-exit takeover refuses it, and so does the dead-review-host proof,
  until a person removes it. The refusal says which kind it is. A lock whose
  first write fails is removed by the process that created it. The lock is
  released on graceful shutdown and on handle dispose.
- **Another Claude CLI on the same conversation**: GC's session file has one
  writer, the service, but the CLI keeps its own conversation file, and a
  resumed turn passes `--resume` with the same id. The shipped launchd and
  systemd units end a service's CLI with it. A service killed outright without
  them can leave that CLI running, and someone can resume the conversation by
  hand. So each time the claude-code runtime reopens a conversation, it lists
  the host's processes once (`ps -axww -o pid=,ppid=,command=`, off the event
  loop, bounded at 10 s) and refuses, naming the pid, while a Claude CLI from
  outside the service has that conversation. Turns on an already open
  conversation are not checked, so a CLI started by hand beside a running
  service is not caught. The check runs whether or not a lock was reclaimed:
  a refusal releases the lock, so the next attempt would have no reclaim to
  see.
  - **What counts:** a command line with `--resume` or `--session-id` (the two
    flags GC passes; the short `-r` is not recognised) followed by this
    conversation's id as a whole word, where the words before that flag name
    Claude. A `grep`, a `tail` of the transcript or an editor does not count,
    unless its own earlier words name Claude too.
  - **Whose it is:** the service's own only when the match's parent chain, in
    that same listing, reaches the service's process, so an ordinary restart is
    never refused. Every other match counts: a CLI an earlier service left, one
    from a second instance, one opened by hand, and one whose chain cannot be
    followed. (A service running as pid 1 in a bare container takes everything
    under pid 1 for its own; restarting that container leaves no CLI behind.)
  - **When processes cannot be listed** (no usable `ps`, or no rows) there is
    nothing to judge: the resume goes ahead with a warning.
  - **What you see, and how it clears:** the refusal is like a busy lock: the
    adapter stays up and the transcript is kept. In chat, the first failure
    saves one `Gru could not start: …` line naming the pid. Later tries save no
    new line: whoever sent a message gets a passing "try again" error, and the
    pid is in the service log. Nothing ends the other CLI and nothing watches
    it. The boot's three tries span a few seconds; after them the chat comes
    back on the next try (a message, or any other wake) made once that CLI has
    exited.
  Pi sessions run inside the service, so they have no such child.
- **Hourly rolling backup**: an hourly pass (and one at boot) copies only
  the tracked session files whose content changed since that source's
  last recorded backup into `<data_dir>/sessions/backups/` with an
  ISO-hour suffix; unchanged sources are not copied at all. Change is
  detected from the source's size and mtime plus its ctime (a write
  cannot restore the ctime), sampled when the pass scans the source, so a
  same-size rewrite still reads as changed while a metadata-only touch
  costs one harmless extra copy; a generation can therefore hold slightly
  newer bytes than its recorded fingerprint (the next pass copies again). The
  change baseline is the separate file
  `<data_dir>/sessions/backup-baseline.json`
  (`{"version":1,"sources":{"<sessions-relative path>":{"size":N,"mtimeMs":M,"ctimeMs":C,"backup":"<generation file name>"}}}`),
  so a restart copies nothing for unchanged sources; each pass records its
  intended copies in `backup-baseline.json.pending` BEFORE copying and
  publishes that record when the pass completes (a pass that cannot record
  writes nothing; a record that cannot be published is preferred by the next
  pass, so a copy's identity is never lost). A missing or corrupt baseline
  copies each source once and rewrites it, and a live source whose recorded
  generation is missing, unreadable or truncated is copied again. Pruning keeps the newest
  24 generations of a live source and deletes generations whose ISO hour
  ended more than 7 days ago, but never the newest generation and never a
  generation the baseline records — they can differ after a clock step or a
  failed baseline write, and the pass keeps both rather than guess which holds
  the last bytes (a source the baseline does not know keeps its newest name):
  a live source's last snapshot is never
  deleted, and a source that is gone keeps its last recorded backup while its
  older generations age out (the count rule does not apply to a source that
  can no longer produce generations, so it can hold up to a week of hourly
  generations); the entry recorded for a source that is gone stays in the
  baseline, so its last snapshot is the one the pass protects. The slot IS
  the ISO hour: a second pass in the same hour refreshes that slot
  (freshest in-slot state wins). Backups copy live files, so a trailing
  line may be partial — recovery tooling must tolerate a torn tail.
- **Change detection on boot** (the emergency-console contract): the store
  snapshots session-file sizes at graceful shutdown and after each backup
  pass (the pass's snapshot carries that pass's scan sizes). On boot it
  re-scans; any file that grew OR shrank since the last snapshot is reported
  via `/health`, and a file that VANISHED is reported with kind `deleted` (a
  console delete must never pass silently).
  (`liveness.signals.session_growth`) and a `warn` log line naming the
  file, the kind of change, and the byte delta. A missing snapshot means
  a first-ever boot; a corrupt snapshot is reported as `corrupt`
  (degraded — findings run against an empty baseline). Resuming re-reads
  the file, so the console's edits are picked up naturally.

### Emergency console (documented workflow)

Stop the service (this releases every session lock — single-writer
preserved by the stop), open the newest session jsonl under the path
`/health` declares with the pi CLI (or any editor), edit/inspect, restart
the service. The boot scan surfaces files that grew, shrank, or vanished
while you were in there. If you resumed a Claude conversation by hand
(`claude --resume <id>`), close it before restarting: the service will not
resume a conversation another Claude CLI still has open.

## /health liveness (SPEC rulings 5/12)

Since this epic the three liveness signals carry real values from the
runtime registry and session store (`stubbed: false`):

- `health_reachable` — this very response.
- `agent_session` — aggregate session state (`no-session` / `idle` /
  `streaming`) plus the most recent activity timestamp.
- `session_growth` — the boot report: `none`, or the list of files that
  grew, shrank, or were deleted since the last snapshot — normally while the
  service was down; a hard stop during a pass can also surface writes from
  just before it (file, kind, byte delta).

Note: `/health` discloses absolute paths (workspace, data dir, session
files) — stage-consistent with the loopback-only bind of the pre-UI
epics; the pairing token (and the LAN bind) arrive with the UI epic.

## Testing

- The default suite runs fully offline: a stub model provider is
  registered into a real (offline) pi `ModelRuntime`, the claude-code
  adapter is exercised against a stubbed CLI double (a real child process
  speaking stream-json, driven by prompt sentinels), the runtime probe
  runs on fixture PATHs, and ambient machine credentials are stripped for
  the test run (`test/helpers/env-setup.ts`). The default suite never
  spawns a real `pi` or `claude`.
- **Opt-in live smoke tests** (require configured local installs):

  ```bash
  GRU_COMMAND_SMOKE=1 npx vitest run test/smoke-real-model.test.ts   # live pi
  GRU_COMMAND_SMOKE_CLAUDE=1 npx vitest run test/smoke-claude.test.ts # live claude
  ```

  Skipped in normal runs (the default suite never touches the network).
  The claude smoke exercises one live round-trip plus one resume turn.

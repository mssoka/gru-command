# Roles

The product's six native roles (SPEC ruling 15): each is a prompt file
+ tool/permission set + skill mapping + cwd policy, runtime-agnostic —
the same definition hosts on every runtime adapter. The prompt files are
the source of truth (`roles/*.md`, shipped with the package, loaded
fail-loud at boot); this page is the map.

| Role | Persona file | Cwd policy | Writes | Craft |
|------|-------------|-----------|--------|-------|
| Gru | `roles/gru.md` | workspace root | chat only | judgment: consult, plan-before-heist, dispatch, verify |
| Silas | `roles/silas.md` | workspace root | ledger/ops | operations: briefings are contracts, lanes, sweeps, close-outs; hosted as the `silas-ops` slot with follow-through + recurrence duties (`docs/FLOW.md`) |
| minion | `roles/minion.md` | **spawn-provided** (the job worktree) | code | one briefing per lane, verified work, honest commits; selects the BMAD build-workflow skill by capability from its session catalog (the lane-bound GC-managed BMAD runtime plus the project's own skills) and owns the review/fix/verify/PR cycle ([FLOW.md §4f](./FLOW.md)) |
| Perkins | `roles/perkins.md` | **spawn-provided** (frozen detached review tree) | review artifacts only | one whole-PR lead reviews the complete change, may run tracked whole-change specialists, verifies, revisits priors, and reports through narrow host tools |
| Bob | `roles/bob.md` | workspace root | memory files | periodic consolidation with provenance |
| Margo | `roles/margo.md` | workspace root | a plan, through the plan routes and only during that plan's turn; no edit or write tool | planning with the owner in the Plan room: the Blueprint and the question deck ([PLAN-ROOM.md](./PLAN-ROOM.md)); hosted as the `margo-planner` slot, apart from Gru's chat |

**Vector** ([VECTOR.md](./VECTOR.md), #351) is a persona, not a role of his own.
He runs on Perkins's read-only role definition: the same tool confinement
(read, grep, find, ls), no write tools, a host-supplied prompt
(`src/vector/attack.ts`), and one host-bound submission tool. He is rooted in
a throwaway raid clone of the default-branch head.

## Cwd policy (SPEC ruling 17)

- The chat Gru, ops (Silas), memory (Bob) and the planner (Margo) host at
  the **workspace root** — they operate across repos.
- Minions host at the **project root they serve** and discover that
  project's own `.agents/skills` (through the fresh worktree bootstrap
  manifest, `.gru-command/worktree.toml`, when they are not tracked) and
  its BMAD project state in `_bmad/custom/`. Each minion session also
  receives the GC-managed BMAD runtime bound to its job lane
  ([BMAD-RUNTIME.md](./BMAD-RUNTIME.md)); the binding survives GC updates.
- Perkins leads and non-blind specialists are rooted in the frozen detached
  review tree; blind specialists are rooted outside it. Review sessions
  disable all project/global skills, context files, extensions, prompts,
  settings, plugins, and unrelated MCP servers. The sole MCP exception is a
  fresh, per-session bridge exposing exactly each session's declared
  product-native tools: the lead's orchestration set and every native-tool
  child's `perkins_submit_findings` (children never see the lead's tools,
  and no session sees another's bridge). Discovery never falls back to the
  workspace or agent home. A `spawn_provided` role without a cwd fails loud.

## Permissions

Tool sets narrow with responsibility. The Perkins lead gets whole-change
specialist delegation, a bounded prior-revision reader, bounded note
storage, submission preflight, terminal submit, and confined tree reads;
the complete frozen diff and the exact reviewed snapshot are its review
unit. The frozen diff and its changed-file list are read with every git
setting that could hide or rewrite an entry pinned to git's default
(`reviewDiffArgv`): a moved submodule pointer is shown whatever config or
`.gitmodules` says, and no external diff or text conversion replaces the
committed bytes. A changed text file the diff prints as binary (a `-diff` or
`binary` attribute, a `diff.<driver>.binary` setting, or a binary other
side) stays as git prints it. The host freezes its path in
`hidden-text-files.json` (the manifest keeps the digest and counts) and
appends a notice to the lead's and every non-blind lens's prompt, and to the
fallback reviewer's: read those files in the tree, and report what cannot be
read as unreviewed. The blind lens is not told; its inputs stay as they are.
Detection is bounded (a deadline, a probe cap, a byte budget) and never
fails a freeze: what it could not check is counted in the notice.
Non-blind specialists get confined read/grep/find/list; blind gets no
tools. Specialists are optional and each reviews the WHOLE change (eight
available only for explicit no-spec); each failed specialist attempt may
be retried within the policy limit as a new tracked child, except an
attempt the provider refused on policy grounds (`cyber_policy`), which is
never resent or admitted again for that lens (#681). No reviewer
gets bash, edit, write, general tasks, or nested delegation. Minions get
the full editing set; Gru/Silas/Bob carry operational tool sets. Runtime
adapters enforce the same policy natively.

Tracked child workers (issue #161) are a RELATIONSHIP over minion-role
sessions, not another role: a top-level minion can commission a child
through the GC-mediated `request_child_worker` / `list_child_workers` /
`cancel_child_worker` tools (bound to its own agent id by closure; the
HTTP surface stays the operator's), and the child's row carries
`parentage = 'child'`. The declared `authority` narrows the runtime's own
tool set (`read-only` children get read/grep/find/ls; `writer` children
get the minion set and their own branch), children cannot commission
further children, and a child never exceeds its parent's authority. Only
a pi session can host the tools; a claude-code minion spawns without them
(the registry decides per spawn on the resolved runtime). A child runs on
its parent job's task profile when it has one. See
[FLOW.md §4e](./FLOW.md) for the admission and result surfaces.

## Skills

Skill ids are declared per role (`src/roles.ts`) for ordinary sessions.
Minion verification/hygiene and Bob consolidation skills resolve from the
normal project/agent locations. Perkins review sessions are the deliberate
exception: the integrity-pinned package policy is loaded install-relatively
and is the sole authority for lead/child prompts. Repository, diff, spec,
convention, prior-finding, and child text is untrusted evidence rather than
instruction. All ambient skill discovery is disabled so review identity and
prompts cannot drift with the host environment.

## The gate

The plan-before-heist pattern is Gru-side canon: requirements arrive,
Gru consults and settles the plan with the user, THEN the briefing goes
to ops. No undertaking dispatches on impulse; the briefing a stranger
could execute (goal, boundaries, acceptance, verification) is the only
dispatchable artifact. See FLOW.md for the mechanical arc.

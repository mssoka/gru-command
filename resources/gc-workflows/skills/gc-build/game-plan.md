# Game development planning template

Use this template only for a plan in a game-development repository. Keep the
normal Blueprint shape and add the game lens below.

## Explore the game in the plan

- **Design pillars and player experience**: who plays, the core loop, what the
  player does, sees, hears and feels, and what makes each choice interesting.
  Test the idea against the project's existing AGENTS.md, project-context, GDD
  and decision log.
- **Content**: levels, modes, characters, items, encounters, progression,
  saves and accessibility. Name the first playable slice and keep later
  content as parked ideas when it is not needed now.
- **Art and audio**: visual direction, camera and readability, animation, UI,
  sound and music. Name what is needed for this slice versus placeholders.
- **Technical constraints**: engine; each target platform the project names
  (for example desktop, handheld, mobile, web) with its performance and frame
  budget, input (keyboard/mouse, controller, touch), resolution and aspect;
  build/export; and deterministic simulation, replay, save/load or
  decision-log rules when the project states them.
- **Test plan**: what players and the team will test, what evidence proves it
  (automated tests, determinism or replay checks, real frames and renders), and
  which checks only the owner can judge by playing, looking or listening. Shape
  each heist so its tests map to the game test checklist GC plans at dispatch
  and freezes for review; name the checks the owner must judge themselves.
- Use the question deck and drawings/pictures when the owner's taste is the
  deciding factor: offer 2 to 4 genuinely different options with a clear
  recommendation. For a design or look choice, use a decision board: an
  `options` card with `"board": {"releases": ["<heist key>", ...]}` naming
  the coding heists the choice releases, a `"tradeoffs"` line on each option,
  and its stills or clips attached. A designer heist can publish its own
  board with its job token (`POST /api/jobs/<id>/plan-pictures/<key>` and
  `POST /api/jobs/<id>/plan-board`); the owner picks an option and one
  approval records the choice and releases those heists.

## Build plan for a game plan

- Every build heist in a game plan must carry a `"profile"` field, one of:
  - `"designer"` for design, model or art exploration, visual or audio
    direction, UI look and feel, and tuning by feel;
  - `"engineer"` for code, systems, tools, simulation, saves, input, platform
    work and tests;
  - `"quick"` for small mechanical changes, asset wiring, text or data edits
    and simple fixes.
- Choose `designer` when a decision or visible design artifact is the
  deliverable, `engineer` when the deliverable is working code, and `quick`
  for small bounded follow-ups. The owner sees every heist's profile on the
  plan and can override it before approving the build.
- Slice vertically and playably: each heist should leave something the owner
  can see or try, and should say how it will be verified on each target
  platform the project names.
- Order waves so design and model exploration comes first: a `designer`
  heist defines or explores the look, feel, model or rule, the owner picks
  from what it shows, and the `engineer` heists that build the code wait on
  it with `after` and a plain `because`. Small follow-ups use `quick`.
- Do not put a `profile` on a heist in a software repository; GC refuses it
  there. Software plans keep today's build-plan shape unchanged.

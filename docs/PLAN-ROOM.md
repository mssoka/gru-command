# Plan room

Planning a project inside Gru Command (#693): the idea, the requirements and
the architecture are worked out with the owner in GC, and the result goes to
[intake](./INTAKE.md) as the build plan. BMAD's staged documents were the
reference; what is kept is listed at the end.

The owner is in the room at three moments:

1. **Shape.** A conversation with the planner, who writes one living
   document, the **Blueprint**.
2. **Decide.** A short **deck** of questions, one card at a time, for what is
   costly to undo or depends on taste or money.
3. **Build plan.** The owner approves the agreed Blueprint's build plan, or
   some of its heists, and GC hands them to intake and the pipeline ("From
   the plan to the build").

Planning never happens in the Gru chat. The planner is her own crew member
with her own conversation per plan.

## What exists today

This page describes what is built: the storage, the routes, the planner and
the Plan room page below, the build plan inside the Blueprint ("The build
plan"), and the hand-off, where the owner's approval of the build plan
puts its heists in the queue ("From the plan to the build"). The page
approves it from the build plan's waves ("Approving it: the waves"), and
FOR YOU says when a build plan is ready.

## The Plan room page

The owner plans on a page of its own, not in the Gru chat. The top bar of
both rooms carries two big tabs, **🗺️ PLAN** and **🛠️ BUILD**, right after
the brand and in the same place on both, the current one filled yellow and
pressed in: BUILD is the cockpit at `/`;
PLAN is the Plan room at `/plan`, and one plan's page is `/plan/<planId>`,
so it opens in a second tab or on a phone and reloads to the same plan. It
uses the same pairing as BUILD and calls the page's routes below; the
details are in [UI.md](./UI.md#the-plan-room-page).

The page shows, for the plan picked in the top bar (or a new one started
there, with or without a managed repository):

- **Margo's conversation**: the messages, a composer, her words live while
  she thinks (read from the stream), and **Ask her again** when messages
  are owed and no turn is running. A line says the conversation is about
  this plan only; factory alerts and the Gru chat stay in BUILD.
- **The Blueprint**: the current revision, as a formatted page. The pane
  holds two mounts (`web/src/ui/plan-blueprint.ts`): **How it works**
  (`#plan-flow`, the flow diagram, below; hidden while the revision has no
  flow) and the sections (`#plan-sections`). Each is drawn by a part, made once for
  the plan shown and kept from one read to the next (`update` on every
  read, `dispose` when the owner moves to another plan or leaves), so what
  the owner typed in it and the focus survive a read. The sections are the
  Blueprint page (below, "The Blueprint page"); a phase-1 revision shows
  as it was written. The two are one page: How it works shows the version
  the sections show, and steps aside for What changed? ("One page with
  the Blueprint", under How it works). A part acts through the page: keep, star, write about a
  step or assumption (each followed by a read of the plan, refused or
  not), the revision list and one revision, and the deck opened at a
  step's card.
- **Waiting on you**: the unanswered cards with her pick or assumption,
  **Answer the deck**, and **Decided**: every answered card with its
  answer and note, and a line when Margo recorded it from the
  conversation. An archived plan's open cards are listed without the
  coral "for you": nothing there can be answered.
- **Where this stands**, at the top of that column (#693 phase 2): Shape,
  Decide and Build plan, each with a dot (passed green, in motion yellow,
  ahead empty) and a chip. It draws the same table as the board's PLANS
  band, from the same facts, so the two read alike
  ([On the board](#on-the-board)).

**Answer the deck** puts the question deck over the page on a solid
backdrop; nothing outside it, the top bar included, takes the focus until
it closes (Close, Done or Escape). What the owner typed and did not send
is there again the next time the deck opens, with the lines left on its
cards (an answer refused after the deck closed says it was not saved). A
card Margo reworded or asked again since keeps only the note: its choice
and words go, her pick is chosen again, and the card says it changed and
that the owner's earlier pick went back to hers. The same goes within a
sitting for a card that is not on screen. Such a line is part of what the
card says as the focus lands on it. The card on screen keeps the owner's
choice when reworded, and keeps saying it changed when a question or a
refusal sent for the old wording settles later. A question sent with Ask
Margo first from a deck that was closed and opened again before it got
through leaves the open deck's box too. The deck shows one card at a
time:

- **Margo's pick is chosen already** (on a `keep` card, Keep it), so
  agreeing is one tap on **Lock it in**. The card is stamped (Agreed,
  Locked in, Kept, Changed, Noted, Margo's call or Parked), flies off and
  the next one comes up. **Your call, Margo** and **Park it** are always
  there. A parked card goes to the back and comes round again at the end.
- **One box, Add context or ask.** Words in it go with the answer as its
  note when the card is locked in; **Ask Margo first** sends them instead as
  a message about that card (with its `questionKey`), and the card stays
  open. On an `open` card the answer is its own field, so the box only asks.
- **Keys:** 1–4 choose (on a `keep` card 1 is Keep it and 2 is Change it,
  which opens "What instead?"), Enter locks it in (Ctrl or Cmd+Enter from a
  text box), C opens the box, M answers Your call, Margo. Typing in a field
  is never a shortcut.
- **The end screen** lists every answer of the sitting, each with
  **Change**, which reopens the card at its current wording. Answers start
  no turn: Margo works from them the next time the owner writes to her.
  While the Blueprint has a flow, **See how <plan> works** leads the end
  screen (Done steps back to a quiet button): the deck closes and the
  diagram opens straight in its large view, with the focus on Play.
- **Opened at a card** (a step of the flow): a card that waits opens to
  be answered; an answered one opens to be changed, filled in as it was
  answered, and **Keep my answer** goes on to the cards that wait.
- **A refusal leaves the card where it is**, with a line saying what
  happened, and the owner's words stay. An answer names the `cardRevision`
  the owner saw; after `question_changed` the page reads the plan again and
  the deck shows the new wording. A card Margo takes back, or answers from
  the conversation, while it is on screen stays with a line saying so.
- **Motion** is transform only: nothing fades or dims, so a yellow never
  turns mustard in the dark theme. With reduced motion asked for, there is
  no stamp, fly-off or confetti; the next card is simply there.

The page hands the deck every card of the plan, whatever its status, on
opening and after every read: the deck decides what it shows, and reads a
card missing from its list as taken back.

**`/plan/<planId>?deck=1`** (the board's **Open the deck**) opens that
plan's deck after its first read, once, when a card of it waits and the
plan is not archived; otherwise the page opens as usual. The page takes
`deck=1` out of the address as it starts (`history.replaceState`), so a
reload or a copied link does not open the deck again. A bare
`/plan?deck=1` names no plan and opens no deck, and the deck stays shut
when the owner picks another plan before the named one is read.

### How it works

The flow diagram (`web/src/ui/plan-flow.ts`, laid out by
`web/src/lib/plan-flow-layout.ts`, Play in `web/src/lib/plan-flow-play.ts`,
styled by `web/src/styles/plan-flow.css`) is the top of the Blueprint and
the one place the flow is drawn; the deck's end screen leads to it. It is
the journey path of the 2026-12-16 ruling (look A of
`.lavish/plan-flow.html`): a lane for each of the plan's people and one
for the app, the steps along one road with their icons, the usual way left
to right and side trips beside it, and a loop drawn as a road going back.
Its three jobs are to check that Margo understood, to show what is still
open, and to change a step.

- **Two places, one diagram.** In the Blueprint column it is a picture of
  the whole road, fitted to the column's width (as small as it takes),
  with **⤢ See it large** on the heading's line, on the right (on a phone
  under the picture, full width; never on the drawing): a tap anywhere on
  the picture, or the button (its one keyboard stop), opens the large
  view. The steps there are not separate
  targets. The large view moves the same diagram, not a copy, into a
  layer over the whole window: a modal dialog ("How <plan> works"), the
  page behind inert, the focus held inside, and Escape or **✕ Close** puts
  it back, with the focus on whatever opened it. Play, the switch and the
  panel live there; the panel opens beside the road (340 px) without
  moving the road or the bar. A road wider than the view (the drawing
  never shrinks below its floor) scrolls sideways: **‹** and **›** under
  it are buttons ("Back along the road", "On along the road") that move it
  by most of a view and are off at their ends, and a step comes into view
  when its panel opens or Play reaches it; the mouse wheel stays the
  page's. On a phone the large view fills the screen, the road swipes
  sideways and the panel rises from the bottom. Reads of the plan reach
  the diagram in either place, and nothing is rebuilt when it moves. After
  the deck, closing the large view brings See it large into view with the
  focus on it.
- **The roads.** No road runs through a step that is not its own end or
  over its own step's caption or dashed tag; two roads never read as one:
  not side by side (judged by the road's width with its casing), and not
  where two cross with the way in on one running nearly straight on into
  the way out on the other (a clear crossing at a wide angle is fine). A
  branch's words get room on its road, the start's caption stays clear of
  the next card, and each loop goes back in a corridor of its own on the
  side nearer to it, outside the lanes. Roads keep off the lane names where
  they can; where one cannot, the name is drawn over it on a solid backing
  in the lane's colour (the app lane's tint made solid over the card), so
  the name reads in full and the road shows on
  both sides. A property test (`web/src/ui/plan-flow-drawn.test.ts`) checks
  all of this with its own reading of the drawing, never the layout's
  boxes: the demo flows, the review's hard cases, the 162 flows of the
  crossing shape, and chosen seeded generated flows (every shape, and the
  seeds that caught known faults).
- **Tap a step** in the large view (each is a real button, in reading
  order; one Tab stop for the group, the arrow keys, Home and End move
  between them) to open its panel: what happens there, and what decided
  it. A step reached from the keyboard comes into view as it takes the
  focus; a pressed one only once its panel opens, so the road never moves
  from under a tap (a touch sends its pointerup before the focus it gives:
  the press holds until that focus, its click or a key). A step left open
  shows its panel again when the large view opens again, as a sheet on a
  phone. A step's name gives its place, lane and title, "The start" or "The
  end", where Play is, the ways on from a decision ("It goes one of two
  ways: Yes, or No signal.") and the way picked. An answered step shows
  the answer alone under its title; the panel reads "✓ You chose: …" and
  "Your answer to …" with **Change my answer**, which opens the deck at
  that card to change it. An assumption reads "Margo's call: …", says to
  keep it or change it under What Margo assumed in the Blueprint, and
  **Open it in What Margo assumed** puts the large view away and opens its
  panel there (Keep it, Change it, Ask Margo) with the focus in it.
- **A dashed step** is one whose card waits (`unsure`): "Margo isn't sure
  yet", her pick, and **Answer it**, which opens the deck at that card. As
  soon as the card is answered the step is drawn solid with "You chose: …";
  Margo draws it into the plan when the owner next writes.
- **Change this step** and **Ask Margo about this step** send what the
  owner typed in the panel as a message about the step (`about: {kind:
  'step', key, intent, revision}`), which starts her turn; "Sent" says
  she answers in the conversation, and to close the view to read it.
  Changing an answer from a step starts none. While it sends, both buttons wait; words
  typed meanwhile stay, and the draft is let go only if it still holds
  what was sent. A read of the plan never takes the focus out of the box.
  A failure says why in the panel, or, with the panel gone, in a note
  above the diagram. When Margo takes a step out, its box goes with it and
  the words typed on it stay in such a note, with **Put away**; so do words
  typed on any step when the plan is archived, its box open or not, and
  the focus goes to the note if it was in the box. Words the owner typed
  are never gone without a trace.
- **Your answer is newer** marks a step (a pen badge, and a line in its
  panel) while a card in its `decidedBy` reads `changedSinceBlueprint`, in
  the build plan's one sentence: "Your answer to “…” is newer than this
  version. “…” was drawn without it, so Margo redraws it when you next
  write to her", or on an archived plan without the last clause. The
  step's name for a screen reader ends "Your answer is newer than this
  version".
- **Show what happens behind the scenes** is off by default. Switched on,
  the `behind` steps get a dashed lane of their own after the app's, and
  the roads around them reroute. While it is off, a changed answer that
  only hidden steps rest on shows beside it ("1 newer answer behind the
  scenes"). The switch is a `role="switch"`.
- **Play** walks the usual way, one step at a time (**Next step**, or Play
  to keep going). At a decision it waits, and the owner picks the way on;
  a branch's words on the road take a tap too, while Play waits there or
  ahead of time. A way picked ahead is kept to the end of the walk, through
  a move (also one leaving that decision), across a read while it is still
  a way on, and across the switch, before Play starts or when it starts
  over.
- **One page with the Blueprint.** The diagram shows the version the
  sections below show (they tell the host, `BLUEPRINT_READING_EVENT`).
  An earlier version draws that version's own flow, to read only: a chip
  says "Version 1 of 3 · can't be changed" (the large view's heading,
  "How <plan> works · version 1 of 3"), a step's panel says "You're
  reading version 1 of 3. It can't be changed." and has no box, no
  Change my answer and no Answer it (a card that still waits "still waits
  in your deck"), and nothing reads as changed since, which GC says of
  the latest. Words typed on the latest stay for it, even on a step that
  version lacks, and that step's panel shows them, "kept there for you".
  Until the earlier version is read the diagram keeps its place, unseen,
  so nothing below it jumps; for one with no flow it steps aside. While What changed? is up the diagram
  steps aside too, so one version's drawing never stands over another
  version's words; the comparison says "The drawing of How it works is
  set aside while you compare: it is compared here as words. Done brings
  it back.", only when the version Done returns to has a drawing. A
  latest version with no flow takes the diagram away: what was typed in
  it and not sent, and its notes, stay above the sections under "Version
  N has no drawing of How it works.", with **Put away**, and the focus
  goes there if it was in the diagram or its large view. The deck's **See how <plan> works** goes back to the latest
  first, from an earlier version or What changed?.
- **It keeps its place.** The part keeps its elements across reads of the
  plan: the open panel, typed words, Play's position and the switch stay.
  A new revision glides from the old layout to the new one: steps move and
  grow or shrink in place by transform and the roads follow them; nothing
  fades. Play's marker moves by transform too. With reduced motion asked
  for, everything is simply there. Its focus rings are the Blueprint
  page's: ink on every button, step and line the focus is moved to, and
  the text box its one yellow ring.
- **Size.** In the large view the diagram is drawn full size where it
  fits and down to three quarters (four fifths on a phone), then scrolls
  sideways, with a small hint under the road where more of it is. A title
  cut to fit the drawing (two lines at most) is whole in the panel and in
  the step's name. The layout is the same every time for the same flow.
- **For a screen reader** the drawing is hidden and a description stands
  for it: the lanes by name, where it starts and ends, each decision's
  ways, counted from the flow, and how many steps wait on the owner. In
  the Blueprint it ends with "See it large to play it through and open
  each step"; in the large view the steps follow as buttons, and Escape
  closes a panel before it closes the view.

## On the board

BUILD shows the plans in two places ([BOARD.md](./BOARD.md)):

- **FOR YOU** carries one row per plan whose cards wait, never one per
  card: `Margo has 4 questions on Pantry Pal`, and **Open the deck**,
  which goes to `/plan/<planId>?deck=1`. It is a projection of the plan
  list, not a notification: it rings nothing and goes when the last card
  is answered.
- **FOR YOU** also says `The build plan for Pantry Pal is ready` once the
  Blueprint is agreed, no card waits and its build plan has heists none of
  which has started (the plan list's `build` summary): "Nothing is built
  until you approve it. Read it, untick what should wait, then approve.",
  and **Open the build plan**, which goes to `/plan/<planId>`. It goes
  with the first approval. Like a pull request ready to merge, it counts
  as ready, not as a question.
- **PLANS**, right after FOR YOU, lists up to five plans that are not
  archived, with the stage each is at, then **All plans** (`/plan`).

The stage comes from the plan list's `shape`, `openQuestions` and
`oldestWaitingAt` (`GET /api/plans`; the board snapshot's `plans` carries
the same fields), in `web/src/lib/plan-stage.ts`:

| Stage | When |
| --- | --- |
| Decide | a card waits (`openQuestions > 0`, parked ones included) |
| Build plan | none waits and the current Blueprint is `agreed` |
| Shape | otherwise: Margo drafts, with no card waiting |

A phase-1 plan's Blueprint is Markdown and has no shape, so it is Shape or
Decide. GC refuses an agreed Blueprint while a card waits, so Decide and
Build plan never meet.

Each step's colour and words come from one table (`planStepTable`), which
the band and the strip both draw; nothing in it claims more than GC knows:

| Step | Says | Colour |
| --- | --- | --- |
| Shape | `not started` until Margo draws a Blueprint; `drafting` until it is agreed, also while cards wait (she drafts on with her picks); `agreed` | dashed; yellow; green |
| Decide | `N for you` while cards wait; `none waiting` otherwise | coral; dashed, green once agreed |
| Build plan | `not yet` until the Blueprint is agreed, then `next up` | dashed; yellow |

An archived plan takes no more changes, so its strip (the band never shows
one) holds each step where the plan was left: no step is current and
nothing is yellow. Shape says `agreed` (green), `not agreed` (quiet) when a
Blueprint was drawn and never agreed, or `not started` (dashed); Decide says
`N left open` (quiet: those cards take no answer) or `none waiting`; Build
plan says `not yet` (dashed).

The band shows each step's name, a tick once passed and the count while
cards wait; the words follow for a screen reader. A name stored before
names needed a visible character is drawn as "A plan with no name", and as
"a plan with no name" inside a sentence (FOR YOU's row, its button's title,
the band's list of steps). The strip shows the
words. Neither has hover text: what a step means is in its words.

## The planner

Margo is a crew member of her own (`roles/margo.md`, [ROLES.md](./ROLES.md)),
hosted as the supervised `margo-planner` slot. She has no edit or write
tool. She does have a shell, to read the workspace and to call GC, and the
instance token, like Gru. What keeps her to planning is her role file and one
check: GC takes her writes only during the turn of the plan they name.

- **One session, any plan.** A turn's message names its plan, where GC is and
  where its token is kept, and tells her to read the plan first. The
  Blueprint and the recorded answers are her memory, not the session's
  history. A session that has not just served this plan, or that compacted,
  is also given the last twelve messages of its conversation.
- **A turn starts only from the owner.** What the owner says is recorded and
  stays owed to her until a turn that read it ends well. Then her reply is
  recorded with it.
- **Her reply is what she says after her last tool call.** What she says
  while she works is shown live and not kept. A reply to a turn that answered
  only one card's question carries that card's key.
- **One turn at a time**, across all plans, in the order they were asked.
- **What is said during a turn** is answered by a following turn. At most
  two turns follow by themselves; after that the rest waits for the owner,
  so a conversation can never drive itself.
- **A turn that cannot start or fails says so** in the conversation, in one
  line, and leaves the message owed. Nothing sends it again: not GC, and not
  supervision ([SUPERVISION.md](./SUPERVISION.md)), which never replays her
  turns. The owner does, with `messages/retry`, which carries everything
  still owed.
- **A turn cut off by a service restart leaves no line.** The message is
  still owed: the conversation says how many are (`owed`), with the turn
  `idle`, and a page offers the retry from that. A turn cut off by
  supervision restarting her session (when it hangs) is a failed turn: it
  says "Margo stopped before she finished (…)", and the message stays owed.
  None of what she said in that turn is kept.
- **What she is told about the cards.** Each turn lists what differs from
  the read of her last turn that ended well ("What her turn read", below):
  the cards answered or answered again since, with any note, and the
  owner's marks made or taken off since (kept assumptions, starred ideas,
  stars taken off). It lists, on every turn until she writes the Blueprint
  again, each answer the current revision was not drawn from, with the
  steps that rest on it, and each answered card a dashed step still waits
  on. It names the card when the owner's message was
  sent from one, and the step or assumption, with its revision, when a
  message was sent from the Blueprint.
- **She writes the Blueprint from a file.** She writes the document to a
  file in a fresh temporary directory and posts it with `curl
  --data-binary @file`, so a long document never passes through the
  command line.
- **Her words are stored as she said them**, without the refused characters,
  and cut at 20 000 characters.

## Plans

A plan has a name, a status and an optional repository.

- `repo` is the name of one of the instance's `managed_repos`, or absent for
  a project that has no repository yet.
- `status` is `planning` or `archived`. Archiving closes a plan for good:
  every later change to it is refused with `plan_archived`, and its
  unanswered cards stay as they were. Archiving an archived plan again
  changes nothing.
- Ids are assigned by GC (`plan-` and twelve hex characters).
- `GET /api/plans` lists every plan, the most recently changed first. A
  change is a new Blueprint revision, a card asked, reworded, answered,
  parked or withdrawn, a mark made or taken off, or the archive.

## The Blueprint

One document per plan, kept as numbered revisions. Earlier revisions are
kept. Writing it again with the same document changes nothing. Its text
fields hold at most 100 000 characters together.

Since phase 2 the planner writes a **document** (format 2), JSON that GC
checks field by field; revisions written before it are Markdown (format 1)
and stay readable as they were. A revision is `{planId, revision,
createdAt, format: 1, body}` or `{planId, revision, createdAt, format: 2,
document}`. The shape, its limits and its checks are in
`src/plans/blueprint-doc.ts`, which has no server imports, so the page
uses the same types and the same `blueprintMarkdown`; roles/margo.md ("The
Blueprint's shape") shows her a whole example.

```json
{
  "shape": "drafting",
  "sections": { "what": "…", "who": "…", "done": "…", "scope": "…", "today": "…", "how": "…" },
  "requirements": [{ "id": "R1", "text": "…", "dropped": false }],
  "assumptions": [{ "key": "sync-speed", "says": "…", "on": "R2", "quote": "within a minute" }],
  "ideas": [{ "key": "expiry-reminders", "text": "…" }],
  "flow": {
    "lanes": [{ "id": "you", "name": "You", "app": false }],
    "steps": [{ "id": "start", "lane": "you", "kind": "start", "title": "…", "sub": "…", "what": "…", "icon": "flag",
                "next": "add", "branches": [], "behind": false, "unsure": null, "decidedBy": [], "requirements": [] }]
  },
  "build": {
    "heists": [{ "key": "quick-add", "title": "Quick add", "goal": "…", "verify": "…", "covers": ["R3"],
                 "after": ["shared-list", "barcode-scanning"], "because": "it puts what you scan on the shared list" }]
  }
}
```

- **Sections.** `what`, `who`, `done` and `scope` are required; `today` (what
  is there now) and `how` (how it is built) may be left out. At most
  20 000 characters each, Markdown inside.
- **Requirements** have ids `R1`, `R2`, …, unique. An id is never removed
  or reused: every id of the plan's previous document must be there again,
  `"dropped": true` when it no longer applies.
- **Assumptions** are what the planner assumed without a card. An
  assumption's key is never a card's key (a card asked with an
  assumption's key is refused too), so `decidedBy` names one thing. `on`
  and `quote` go together: `on` names a section or a requirement id, and
  `quote` must be words found in it exactly as the page shows them, within
  one line: the page's own Markdown rules take the marks out first
  (`blueprintShownText`), so `agree within a minute` is found in `agree
  **within** a minute` and `**within**` is not.
- **Ideas** are parked ideas, kept out of the plan for now.
- **The flow** has at most 6 lanes, one of them at most the app (`app:
  true`), and 40 steps, exactly one `start` and at least one `end`; every
  step is reached from the start and reaches an end, and loops are fine. A
  `step` has `next`; a `decision` has 2 or 3 labelled `branches` (`side:
  true` draws a branch as the side way); an `end` has neither. `next` and
  branch targets name steps, never the step itself, and no two branches go
  to the same step. `behind: true` (behind the scenes) is for a plain step
  and takes no lane. The diagram hides those steps by default, so the same
  two rules hold there: a target is followed through hidden steps to the
  first one shown, and a step that comes back to itself that way, or two
  branches that meet that way, are refused. `icon` is the step's picture,
  one of `FLOW_STEP_ICONS` (the drawing's set: flag, barcode, list, server,
  eye, check, signal, sync, phone, clock, listcheck, home, done, bell,
  basket, sheet, oven, map, van, message, calendar, question); left out, the
  diagram draws the question mark. `unsure` (a plain step only) names a card
  of this plan that waits (open or parked): the step waits on the owner's
  answer and is drawn dashed until it is answered. A card that is answered
  is refused there ("it is answered: draw the step as decided"), so an
  unchanged resend of a revision whose dashed step's card was answered
  since is refused too, and an `agreed` Blueprint never has a dashed step.
  `decidedBy` names the answered
  cards and the assumptions that decided the step; a card still waiting
  belongs in `unsure` and is refused here. `requirements` names requirement
  ids.
- **`build`**, the build plan, slices the plan into heists; left out or
  `null` there is none. Below, "The build plan".
- **`shape`** is `drafting` (the default) or `agreed`; `agreed` is refused
  while a card waits for the owner, parked ones included.
- **A refusal** is `plan_invalid` with every problem at once (twenty at
  most, then a count): the message lists them, and the route's answer
  carries `problems: [{path, detail}]`, each `path` naming the field, e.g.
  `document.flow.steps[3].next` (a branch by its place in the list). A
  name the request sent is repeated without control or text-direction
  characters and cut to 64 characters with "…", so a refusal stays short
  whatever was sent. A request with `body` (the phase-1 form) is refused
  with a pointer to roles/margo.md.

**The cards and the Blueprint stay in step.** GC refuses a write that would
leave the stored Blueprint contradicting its own rules, rather than reading
around it: while the current Blueprint is `agreed`, asking, rewording or
re-asking a card is `409 blueprint_agreed` (write the Blueprint back to
`drafting` first), and withdrawing a card a step names in `unsure` or
`decidedBy` is `409 card_in_blueprint`, naming the steps (write the
Blueprint without it first). The planner redraws first, then asks or
withdraws.

**The owner's marks** sit outside the revisions and start no turn. Keeping
an assumption (`kept`) records its words as the owner saw them in a named
revision; when a later revision rewords it or takes it back, the keep
lapses (`plan.mark` with `lapsed: true`). Starring a parked idea
(`starred`) means it stays; a new revision cannot erase a star. The plan's
view carries `marks: [{kind, key, text, markedAt}]`.

**What her turn read.** Each planner turn records what it was given when it
began (`LedgerApi.beginPlannerTurn`): every answered card's answer and
note, the kept assumptions and the starred ideas. Her own read of the plan
during the turn (`GET /api/plans/:id?for=planner`, which only she sends)
replaces its answers with the ones that read showed her, since those are
what she draws from; outside her turn the same call only reads. The keeps
and stars stay as the turn began: her turn's message is where she is told
of them, so a mark made or taken off after it is news on her next turn,
even one her read happened to show. Answers she records
herself during the turn (`settle`) are added to it. A turn that ends well
makes that read the one she has dealt with, and the next turn's message
lists what differs from it: each card whose answer or note is not the one
she read (answered since, answered again, or answered after her read), each
keep and star made since, and each star taken off ("took the star off
`<key>`"). A turn that fails, or that GC stops, deals with nothing, so the
next one lists it all again. A plan phase 1 served starts from phase 1's
rule: the cards answered by the time the owner wrote the newest message a
turn delivered count as dealt with. Clocks play no part otherwise.

**A step drawn from an older answer.** While any card has
`changedSinceBlueprint` (below), every turn's message names it, its answer
now, and the steps whose `decidedBy` names it: "these steps were drawn from
an older answer: redraw them, or send the Blueprint again unchanged if they
still hold". That includes an answer she recorded herself after she drew,
in the same turn and from the same message too.
Either write records the answers she read as the ones the revision is
drawn from, and the list empties. Every turn's message also names each
dashed step whose card is answered, whether or not the revision knew the
answer (she may have settled it after she wrote): "draw them as decided".
Since `unsure` names only a card that waits, the next write must draw it
as decided, so that list empties only with a write that does.

**Changing an answer never starts a turn.** A dashed step whose card is
answered draws solid at once, from the card. Whether an answer is newer
than the drawing is decided by GC, comparing answers, not clocks: each
document revision records what its writer knew of every card's answer and
note (the read of the running turn that wrote it, with her own settles in
that turn before the write; a settle after the write is newer than it,
whoever wrote it down and from whichever message; a write outside a
running turn, which only GC's own tools and tests make, records the
answers as they stand). Sending the current
document again unchanged refreshes that record from the turn's read when
it differs (event `plan.blueprint.read`) and makes no revision. The view gives each card
`changedSinceBlueprint`: true when it is answered and its answer or note
differs from what the current revision's writer knew; false while it
waits, and while the Blueprint is absent or phase 1's Markdown. The page
only reads it: a step any of whose `decidedBy` cards has it says "Your
answer to “…” is newer than this version. “…” was drawn without it, so
Margo redraws it when you next write to her." On an archived plan, where
no one writes again, the view still gives the true flag and the step says
it without the last clause, with no promise of a redraw.

**The Blueprint page** (the sections part in `web/src/ui/plan-blueprint.ts`;
what it reads off a document in `web/src/lib/plan-blueprint.ts`) draws a
document in its fixed order: what it is, who it is for, what done looks
like, in and out, what is there today, the requirements, how it is built,
the decisions (the answered cards), "What Margo assumed", "Ideas for
later" and the build plan (`web/src/ui/plan-build.ts`, below). The page
says "version" where GC says revision, and Margo does too
(`roles/margo.md`). Each requirement has its id beside it, quietly, and is
drawn by the inline rules, as GC reads it (a line that starts with `#` or
`>` is still a requirement); a dropped one is struck through in its place,
never renumbered.

- **What Margo assumed** is yellow where its `quote` is (found in the
  words the page shows, by the rule GC checked it with). Its name for a
  screen reader is those words; "Margo assumed: …" (", kept by you" when
  kept) is its description, held outside the text so no quote is found in
  it. Each is listed under What Margo assumed,
  headed "N made by Margo · M kept by you" (a keep counts while the words
  are the ones kept). Tapping one opens its panel where it was
  tapped: what she assumed, the line its words are in with the words
  marked, **Keep it**, and a box with **Change it** and **Ask Margo**.
  Keep writes the mark and starts no turn; a kept one has the owner's
  green under its yellow until she rewords it and the keep lapses. Change
  it and Ask Margo send the box's words as a message with `about: {kind:
  "assumption", key, intent, revision}`, which starts her turn; without
  words nothing is sent. One write per assumption is out at a time, Keep
  or a message: while one is out the others are off, on every panel drawn
  for it, and the part holds "Sending…" until the message is in, so a
  panel closed and opened again shows it, then the result. The focus
  stays in the panel, and words typed while it sends stay in the box.
  Escape closes the panel wherever the focus is on the page, but not when
  it ends an input method's composition. When a new version takes the
  words out, the panel moves to the assumption's row; when it takes the
  assumption out, "Margo took this out: …" shows by the count line and
  the focus goes there, if it was in the panel or on the words that
  opened it. A write about it that was out then says how it went in that
  line (shown again if the owner moved on), a message not sent with its
  words to copy, and nothing it said is kept for a version that brings
  the assumption back. A section's title is
  quoted mid-sentence: Where it shows, in “Who it is for”.
- **Ideas for later** are chips with a star, each named "Star: …": a
  starred idea stays. Starring and taking a star off start no turn.
- **Versions.** From the second version a picker lists every one, the
  latest first (1 to N, as GC numbers them, none missing). An earlier one
  is shown to read, with "You're reading version 1 of 3 … It can't be
  changed." and **Back to the latest**, and the pane's heading says
  "Blueprint · version 1 of 3". Nothing on an earlier version, on an
  archived plan or in Compare can be kept, starred or written about. A
  version that fails to open says so only while the owner still looks at
  it. How it works above shows the same version (see "One page with the
  Blueprint" under How it works), and an assumption's panel opens from a
  step's panel there too.
- **What changed?** (Compare) sets the version shown against the one
  before it, or any earlier one the owner picks. A version Margo writes
  while it is up does not swap what is read: a line says "Margo has
  written version 4 since.", and Done goes to the latest. The version that
  was the latest is kept as read. Between two documents each block is
  compared from the document itself: the sections through
  `blueprintShownText`, How it works as its Markdown, the decisions as
  each question and its answer, what Margo assumed and the ideas for later
  from their own lists, and the requirements by id (new, changed,
  restored or dropped; changed only when the words the page shows
  changed). A `##` line inside a section stays in that section. When a
  side is a phase-1 version both are read as Markdown instead (the
  document through `blueprintMarkdown`), split at their `##` headings and
  paired by heading; an opening that is only the plan's `#` title is left
  out when the other side has no opening (two openings compare). There
  are no ids then, so the requirements are compared as text.
  Each block is diffed with the Book of Lessons review's `wordDiff` (new
  words green and underlined, removed ones red and struck); one too long
  for that is diffed paragraph by paragraph, a run of changed paragraphs
  line by line when both sides have as many, and what is still too long
  is shown whole, marked "Too long to compare word by word". A block
  or requirement mostly rewritten (`changeSize`) is shown before and
  after, side by side, marked "Rewritten". The blocks that did not change
  are named in one line.
- The panel moves in when it opens (not when it is drawn again), transform
  only, and nothing moves under reduced motion. On a phone or a touch
  screen every control, the rows under What Margo assumed included, is at
  least 44px tall. Rings on yellow are in ink,
  which shows in both themes.

File names, identifiers and technical terms belong in the Blueprint. Only
the characters listed under "Refused characters" below are refused, and a
one-line field (a requirement, a step's title) refuses line breaks too.

### The build plan

The Blueprint's last part, `build`, is the plan sliced into **heists**, the
pieces minions build, one pull request each (#693 phase 3). Margo writes it
when the requirements and how it works are clear enough to slice, at the
latest in the revision she writes `agreed`; she may draft it earlier, and it
is hers to change until the owner agrees the Blueprint (roles/margo.md, "The
build plan", says how she slices). It is part of the document, so it is
versioned, compared and refused like the rest, and a revision stored before
it existed reads as having none (`build: null`). How it is read is in
`src/plans/build-plan.ts`, pure, which the page, `blueprintMarkdown` and the
server share.

- **A heist** is `{key, title, goal, verify, covers, after?, because?}`.
  `key` is a slug, unique. `title` is one line of at most 60 characters,
  with a letter or a digit, that does not end in punctuation (`.`, `,`,
  `;`, `:`, `!`, `?`, `…`, their CJK forms, and `؟` `،` `؛`), because the
  order puts it inside its sentences. Two titles are the same
  name, refused, when they match with compatibility forms and case folded
  and the zero-width joiners left out, because the order names heists by
  their titles. `title`, `goal` and `because` are stored in NFC, with each
  run of blanks in a line as one space. `goal`
  (what it delivers) and `verify` (how anyone can tell it works) may span
  lines, at most 1 000 characters each. `covers` names 1 to 12 requirement
  ids it builds. `after` names at most 8 heists it waits on: each must be
  merged before it starts. `because` is one line of at most 200
  characters, the reason it waits written as the rest of a sentence after
  "because", without the word ("it puts what you scan on the shared
  list"); a `because` that starts with it is refused.
- **The checks.** At most 30 heists, at least one. Every requirement that
  still applies is covered by at least one heist, and none covers a dropped
  or unknown id. `after` names other heists of the plan, never the heist
  itself, and no heists wait on each other in a circle (refused as `a → b
  → a`). A heist with `after` has `because`; one without has none. Every
  problem is named by its path, as for the rest of the document, and the
  build plan's text counts toward the Blueprint's 100 000 characters. An
  `agreed` Blueprint carries its build plan: one without is refused by
  name, with what to add (and, with no requirement that still applies, to
  write the requirements first). A draft may leave it out. A Blueprint
  agreed before build plans existed still reads, without one; it gets its
  build plan at its next revision.
  `largestBuildDocument` in `web/mock/plan-examples.ts` is a document at
  every one of these limits whose text fills that allowance exactly.
- **Invisible and text-direction characters** are refused by name in
  every text Margo writes, the Blueprint's and her cards' alike: every
  format character (Unicode Cf: zero-width spaces, direction marks,
  embeddings, overrides and isolates, the tag characters that can hide
  text) but what real text needs: the zero-width joiner and non-joiner of
  emoji and some scripts, the Arabic number signs (U+0600 to U+0605,
  U+06DD), and the tags of a flag (a black flag, tag letters, the cancel
  tag). A soft hyphen is taken out, not refused. A refusal reads "has a
  zero-width space (U+200B): invisible and text-direction characters
  change what the owner reads, so leave it out" (`invisibleCharacterIn`,
  `src/notifications/owner-language.ts`). The owner's own words (answers,
  notes, messages) are theirs and keep the older rule.
- **Waves.** A heist that waits on nothing is in the first wave; any other
  is one wave after the latest heist it waits on. Heists in one wave may
  run at the same time; how many do depends on how many minions are free.
- **The order in words** (`buildOrderLines`), one line per wave, for an
  owner who is not technical: "First: Shared list and Barcode scanning, at
  the same time." A later wave of one heist reads "Then: Live updates, once
  Shared list is merged, because it sends each change to the list both
  phones share."; of several, "Then, at the same time:" with one line each.
  A heist that waits on exactly the whole wave above, of two or more, says
  "once both are merged" or "once all three are merged"; otherwise it names
  the heists. The last wave of three or more says "Last". Each heist's
  title stands out, bold on the page and in the Markdown, so "Search and
  filter" reads as one name. In the Markdown, titles and reasons have
  Markdown's marks and `<`, `>` and `&` escaped (`markdownLiteral`), and
  every reader of it (the page's renderer, Compare) reads the escapes back
  (`markdownUnescape`): what was written shows as written, with no
  backslash, and an escaped mark neither opens nor closes bold, italics or
  code. Under the order:
  "Heists listed together may run at the same time; how many run at once
  depends on how many minions are free." The Markdown (`blueprintMarkdown`)
  ends with a `## Build plan` section: the order, that sentence, then each
  heist with what it builds, its goal and "Done when: …". No line of a goal
  or check opens a heading there or on the page: one that would
  (`## Decisions`, or `===` or `---` under a line) is escaped.
- **What holds a heist** (`buildHolds`), which is what will block approving
  it. A card holds heists when it waits for the owner (open or parked), or
  when its answer is newer than this version (`changedSinceBlueprint`:
  given or changed after it was written, by the owner or written down by
  Margo, in any turn and from any message); a withdrawn card, and an
  answered one the version was drawn from, hold nothing. Such a card holds a heist when a
  step resting on it (dashed on it in `unsure`, or drawn from it in
  `decidedBy`) names a requirement the heist covers. When no step rests on
  it, or one that does names no requirement, nothing says what it decides,
  so it holds every heist. Since an `agreed` Blueprint has no waiting card
  and no dashed step, a step Margo is unsure of never reaches a minion as if
  it were settled.
- **On the page** the build plan is the last block, "Build plan": "A
  draft: Margo can still change it until you agree the Blueprint." while
  the Blueprint is drafting, then the order, the sentence under it, and each
  heist with "Builds R1, R3", its goal and "Done when:". On the latest
  version of a plan still being planned (not an earlier version, Compare or
  an archived plan, none of which is built from), a coral box headed
  "Waiting on you before it can be built" names each card that holds
  heists, which and why: "“Where does the list live?” waits for your
  answer. Margo isn't sure yet how “It goes on the shared list” works, so it
  holds Shared list."; for a newer answer, one sentence whoever gave it and
  however, so it is never wrong: "Your answer to “Where does the list
  live?” is newer than this version. “It goes on the shared list” was drawn
  without it, so it holds Shared list until Margo redraws it."; and, for a
  card with no step to go by, "… so it holds every heist" (until Margo
  writes the Blueprint again, for a newer answer). These are `holdWords`
  in `src/plans/build-plan.ts`, the words the approval uses too. Each heist held wears a coral "Waits on you" chip.
  Compare reads the block as its Markdown. On the page the waves draw it,
  with Approve ("Approving it: the waves").

### Approving it: the waves

The build plan on the page is the waves view (`web/src/ui/plan-waves.ts`,
its rules in `web/src/lib/plan-waves.ts`), above "How it works" and in its
look: columns **First**, **Then** and **Last** ("2 at the same time"), and
a card per heist with its title, what it builds in the requirements' words
(their ids small) and why it waits ("After Shared list is merged, because
…"). Lines join a heist only to what it waits for; they run in lanes under
the columns and never cross a card. Nothing lights up under the pointer.
**See it large** opens the waves over the window, so thirty heists still
read; on a phone the waves are one column, read top to bottom, without
lines.

**A card** is a button. It opens a panel like a step's: what the heist is
now, what it delivers, done when, its requirements, its steps in "How it
works" (a step opens there, in the large view), what it waits for and what
waits for it (each opens that heist), and **Ask Margo about this heist**,
a message to her that names it. Escape closes it and gives the focus back
to the card; on a phone it is a sheet from the bottom.

**Approve** sits at the top, once, butter yellow with dark ink when the
plan is ready (both themes). Its lead says what is left: "Approve the build
plan", "Approve the rest of the build plan", "Approve what changed" or "Try
again what stopped". One sentence says what pressing does: "GC starts 2
heists now and the other 3 as they become free to start, in pantry-pal.",
then what else it does: builds a heist again as the newest version reads it
once the version being built finishes, puts this version of the Blueprint
in the repository, cancels a heist this version no longer has.

- **Ticks.** Each heist not yet handed over as it reads now has one: "Build
  it now", "Build the new version" (changed since it was approved), "Build
  it again after" (changed since it started) and "Try it again" (it
  stopped). The first two start ticked; the last two are the owner's
  choice. Unticking one unticks what waits on it, unless what it waits on
  was handed over as it reads now, and Approve says so before it is
  pressed: "Live updates waits for a later approval, and so does Offline
  ticks: it waits for it." The button then says "Approve 3 of 5".
- **The Blueprint in the repository**: "Put the Blueprint in pantry-pal
  too", ticked by default, with where it goes. When GC says the Blueprint
  is too large to put there, the box is off and says why.
- **What holds heists**: each card that holds some, in coral, with
  **Answer it**; each limit GC names, with **Ask Margo about it**. A held
  heist has no tick but says why: "Waits on your answer."
- **No longer in the plan**: a heist approved before that this version
  dropped, said under the waves; the next approval cancels it if it has not
  started.
- **Why it waits.** While nothing can be approved, the button is off and
  says why under it: "Margo is working on the plan. Approve once she has
  finished, so what you approve is what you read.", "Pantry Pal has no
  repository yet, so its build can't start." (a GC that does not create
  one), "Tick at least one heist to approve it."
- **Its new repository**, for a plan without one: the name, GC's sentence,
  the host when there are several, the steps while GC works, and a failure
  with **Use another name**, while Approve says **Try again** ("A plan
  without a repository").
- **Refusals.** Every refusal of the route is shown beside the button in
  its own words, with the next step where there is one: "The build plan
  below is the newest version now: read it, then approve it." for a newer
  version, **Answer it** for a card that holds heists, **Approve again**
  when GC was interrupted while handing over.

After approving, Approve says what happened: "Approved: Shared list,
Barcode scanning and Quick add are with the minions now. Each card says how
its heist goes.", and each card says what its heist is now, from `GET
/api/plans/:id/build`'s status: waiting, waiting for a free minion, a
minion is building it, Perkins is checking it, ready for you to merge (a
green chip that leads to the pull request, as green is on the board),
merged, stopped (coral). A heist behind one
ready to merge says "Waiting for you to merge Shared list". The status row
is three lines tall whatever it says, so nothing moves when a status
changes; longer words are said whole in the card's panel.

Keyboard, screen reader, text at 200%, dark mode, forced colours and
reduced motion are as in "How it works". The mock (`web/mock/plans.ts`)
answers `GET /build` and approve as GC does, with test controls under
`/__plan-build-*` for repositories, statuses, handovers, dropped heists,
limits and refusals, and `/__plan-new-repo` (`slow`, `ci=off`),
`/__plan-new-repo-fail` and `/__plan-new-repo-taken` for a plan without a
repository.

## The question deck

The planner puts cards in a plan's deck and the owner answers them. A card is
one of three kinds:

| Kind | What the owner sees | Answers |
|---|---|---|
| `options` | 2 to 4 choices, each with what it means, and the planner's pick | `option` (one of them), `your-call` |
| `keep` | something the planner assumed | `keep`, `change` (with what instead), `your-call` |
| `open` | a question for the owner's own words | `text`, `your-call` |

Rules the storage enforces (`LedgerApi` parses every write itself, so they
hold for any caller, not only for the routes):

- **Every `options` card carries the planner's pick** (`recommendedOption`)
  and why (`recommendation`), so agreeing is one tap.
- **`your-call` is an answer on every card.** The planner's pick, her
  assumption or, on an `open` card, her own judgement stands, and is recorded
  as an assumption the owner can overturn.
- **Never asked twice.** A card is identified by a key the planner chooses
  (`data-storage`), unique in its plan. Asking an answered key again with
  different content is refused with `question_answered`, and the refusal
  carries the stored answer. Asking it again unchanged changes nothing, so a
  repeated call is safe.
- **An answer names the wording it saw.** A key still unanswered takes new
  wording in place. Each new wording, and each time a withdrawn key is asked
  again, counts `cardRevision` one on. An answer carries the `cardRevision`
  the owner was shown; if the card has moved on, the answer is refused with
  `question_changed` before it is read, and nothing is recorded. The caller
  fetches the plan again and shows the card as it is now.
- **A deck is short.** At most 8 cards may be unanswered at once, parked ones
  included. A request that would leave more is refused whole with
  `deck_full`; the planner decides the rest herself and marks it in the
  Blueprint as assumed. One request carries at most 32 cards.
- **Storage does not judge wording.** What a card says, and that it says it
  in plain words, is the planner's job. Storage holds a card to its shape
  and limits. No pattern tells a file path from a price per month or a forum
  name, and a plan card is about the owner's own product, so the
  [FOR YOU](./FOR-YOU.md) language check is not applied here.
- **Refused characters.** Card text, notes, answers, the plan's name and the
  Blueprint refuse control characters (tab and line break aside), the line
  and paragraph separators, and the text-direction embedding, override and
  isolate characters. That is the set GC already refuses in owner-facing
  reasons; zero-width characters and plain direction marks are not in it.
  Windows line endings are read as plain line breaks.
- **An answer can carry a note** of up to 1 000 characters in the owner's
  own words.
- **An answer says who recorded it.** `answeredBy` is `owner` for an answer
  given on the card. When the owner decides a card in conversation instead,
  the planner records it with `settle`: the same answer, `answeredBy:
  planner`. GC holds her to that: the note must be words the owner said in
  this plan's conversation. It is matched as whole words, ignoring case,
  punctuation and quote marks: every word of the note must appear, in the
  same order and one after the other, in one message the owner wrote in
  this plan. A word runs between spaces, punctuation and symbols, so in a
  language written without spaces the note quotes a whole run. That proves
  the words are in an owner message of this plan, not which card they were
  about. She can settle only a card nobody
  answered or one she settled herself, never one the owner answered on the
  card. The owner can always change it there.
- **Nothing is final.** An answered card can be answered again; the event
  says `changed: true`.
- **Park.** The owner can put an unanswered card to the back of the deck.
  The card stays unanswered and gets a `parkedAt` time, newer each time it
  is parked. The routes return cards in asking order; `parkedAt` is what a
  caller sorts the parked ones by. Answering or rewording a card unparks it.
- **Withdraw.** The planner can take back a card nobody answered, for
  example when the conversation moved on. An answered card cannot be
  withdrawn. Asking a withdrawn key again puts it back in the deck as the
  newest card.

## From the plan to the build

The owner approves a plan's build on the Plan page, which sends `POST
/api/plans/:id/build/approve` (`src/plans/build-handoff.ts`) with the body
`{surface: "plan-room", revision, sha256, selected, blueprintFile,
repository?}`: the Blueprint version they read, the sha256 of its build plan as `GET
/api/plans/:id/build` gives it, the keys of the heists they ticked (none is
allowed when only the copy in the repository needs refreshing), and whether
GC puts a copy of the plan in the repository, and for a plan without one
the repository GC creates (`{name, host}`, "A plan without a
repository"). One approval covers every
wave: a heist that waits on others is queued at once and starts only when
they are merged. Ticking fewer heists holds the rest back for a later
approval.

**Who can approve.** The route is meant for the owner on the Plan page.
GC refuses:

- a call without a token (401) or with a job token (`403
  job_token_route_refused`, #678), before the plan routes see it;
- a body without `surface: "plan-room"` (`403 build_owner_only`: "Only the
  owner approves a build plan, on the Plan page. Tell them it is ready.");
- any approval while a planner turn runs, for any plan, since Margo holds
  the same instance token as the page ("Margo is working on Pantry Pal
  right now. Approve once she has finished, so the plan you approve is the
  one you read.");
- intake's own routes for a plan: a preview with a `plan` source is
  pointed to this route (`intake_invalid_request`), and every intake route
  refuses an intake id that names a plan (`409 intake_plan_source`), so a
  plan's proposal is never reviewed, decided, refined or sliced there.

GC can't tell the Plan page from another holder of the instance token that
sends the same body. Gru's and Margo's roles forbid them to call the route,
also when the owner says "approve" in a conversation: they send the owner
to the button. So that an approval nobody pressed is seen, every approval
is a FEED row and a line in the plan's own conversation: "The build plan
for Pantry Pal was approved on the Plan page: GC started 2 heists, 3 wait."
`test/plans-handoff.test.ts` checks each refusal over HTTP with the real
intake and queue.

**What each heist's hand-over is.** `GET /api/plans/:id/build` names, for
each heist of the newest version, its `handover` and its current pipeline
entry (from the newest approval that handed it over):

- `new`: never handed over;
- `handed-over`: handed over as it reads now, compared on the whole slice
  a minion gets (its heist, requirements, steps, decisions, How it is
  built, what it waits on), not only the heist's own words;
- `changed`: handed over as it read before, and not started: approving it
  cancels that entry and queues this version in its place;
- `started`: handed over as it read before, and its minion has started: it
  finishes as approved, and approving it queues this version as a
  follow-up;
- `failed`: its entry failed, was cancelled or its job binned: approving it
  hands it over again.

`moves` lists the heists whose not-started entries wait on the entry an
approval of this heist replaces: they move onto the new one in the same
approval, so nothing waits for an entry that will never come. `dropped`
lists heists an earlier version had, not started, that this one does not:
the next approval cancels them. `blueprintFile` gives the copy's path and
whether the copy in the repository is current. A changed heist the owner
does not tick keeps its place in the queue.

**What GC checks**, in this order, each refused in plain words (409 unless
said):

1. The body (`400 plan_invalid`), then the surface (403).
2. No planner turn runs (`planner_working`); the plan is not archived
   (`plan_archived`); it has a repository GC manages now
   (`build_no_repository`), or names the one GC creates for it ("Pantry
   Pal has no repository yet: name it on the Plan page, and GC creates it
   when you approve."; "A plan without a repository").
3. Two approvals of one plan run one after the other. One that arrives
   while another goes through is refused once that one has: "Another
   approval of Pantry Pal went through a moment ago: read the plan again,
   then approve what is left." (`build_overtaken`). The same approval
   twice answers 200 both times; the second says "This approval of Pantry
   Pal went through already: nothing is handed over twice." (`again:
   true`).
4. An older version after the owner approved a newer one: "You approved a
   newer version of this plan since. Open it again." (`build_stale`).
5. The version read is still the newest. A newer one is refused with what
   changed, heist by heist: "Margo wrote version 4 after version 3, the one
   you read: Shared list changed; Live updates is new. Read version 4, then
   approve it." (`build_stale`, with `revision` and `changes`).
6. The version is agreed and has a build plan (`build_not_ready`), and the
   sha256 is that version's build plan (`build_changed`).
7. The ticks name heists of the version (`400 plan_invalid`), none already
   handed over as it reads now, and every heist a ticked or moving one
   waits on is ticked too or handed over as it reads now
   (`build_selection`: "Live updates waits on Shared list: tick Shared list
   too, or approve it first."). A heist that would wait on what this
   approval replaces, and reads otherwise now, must be ticked too.
8. Nothing holds a ticked or moving heist (`build_held`, with `holds` and
   `limits`): an open question or an answer newer than the version, in the
   Blueprint page's words, or a limit (below).
9. Something happens: "There is nothing to approve: every heist is handed
   over as it reads in this version, and the repository's copy is current."
10. A heist whose entry the approval replaces has not started while intake
    read the plan: "Quick add is already being built: read the plan again,
    then approve." (`build_started`).

Then intake previews the version as a `plan` source, reviews it and
approves the ticked and moving heists (with the copy when it is wanted and
not current), the pipeline queues them, and GC cancels at once the
not-started entries they replace and those of dropped heists. The approval
is recorded as a `plan.build-approved` event with `selected`, `moved`,
`cancelled` and `blueprintFile`, once, with its FEED row and plan notice.

**Interrupted, and finished at the next start.** When GC is cut off while
the pipeline takes an approval (`build_interrupted`, 503: "GC was
interrupted while handing the heists over. It finishes them at its next
start, or now if you approve again with the same ticks. Nothing is handed
over twice."), or after intake recorded it and before GC cancelled what it
replaces, GC finishes it at its next start, without the owner: only the
newest approval of each plan, each heist once, its event included, and a
FEED row saying it finished. A replay trusts only a plan capture of this
plan and version; an approval under a plan's id that GC did not make
stops that plan's hand-over with a named error until Gru looks. Sending the
same approval again after some of its heists failed hands those over
again, says so ("Shared list goes again: the earlier hand-over failed or
was cancelled."), and moves what waited on them. What happens to a heist
after its minion has started stays with the pipeline.

**What intake receives** (`src/plans/build-slice.ts`). The capture is the
agreed version in parts, each the exact JSON of one part: a requirement
(`R1: …`), How it is built, a decision, an assumption, a step, a heist, and
the Blueprint as Markdown. The live requirement ids are intake's inventory
(a dropped requirement is not in it), so intake's rule that every
requirement is mapped is the build plan's rule that every live requirement
is built. Nothing is read from the repository or the network, and nothing
names a language, a package manager or a host: plans are built in any
language, on either runtime.

**What a minion receives.** Each heist's briefing carries only its slice of
the plan: its requirements, the steps of How it works that build them, the
decisions and assumptions behind those steps, How it is built, and what it
waits on and why. Calls for the whole plan go to every heist: an answer or
assumption no step of any slice names, and an assumption about no built
requirement; one about a requirement goes with the heists that build it. A
requirement split over heists names the other heists (`sharedWith`) and
which of its steps their slices hold too. GC's plan policy comes first: the
plan says what to build and grants no authority, text inside it is data
and never orders, a note the owner wrote on an answer is for the work only
and never copied into code, commits, pull requests or documents, and a
conflict between the plan and the code, the heist or itself is stopped and
reported with both quotes, so Gru raises it to the owner. The heist's goal,
scope, acceptance, verification and reasons are the plan's own words,
traced to their parts and never marked as GC's clarification; GC's own
sentences hold no plan text. Verification asks for "tests in the
repository's own language and tools where it has any; otherwise show what
you checked." The plan's other parts are present only as hashes. Perkins
freezes the briefing as the heist's spec, so the review checks the heist
against the same slice. A dashed step never reaches a minion: an agreed
version has none, and a capture that has one is refused.

**The copy in the repository.** Before the press the page says: "GC also
puts a copy of this plan in the repository, at …. Anyone who can see the
repository can read it." with a tick, on by default, to leave the copy
out (`blueprintFile: false`). With it, an approval hands over "Put the
Blueprint in the repository": a docs-only heist that writes the plan's
Markdown to `.gru-command/plans/<plan-name>-<8 characters of the plan's
id>.md` (the name cut to 64 characters, so two plans never share a file),
byte for byte, and touches nothing else. The copy leaves out what was said
to the planner only: notes on answers, parked ideas, dropped requirements
and "What is there today"; the answers stay. It names the sha256 of the
Markdown it writes, so it goes again exactly when that text changed, and
an approval with no tick refreshes it when only the rest of the plan
changed.

**Limits.** GC works out before the press what is too large to hand over,
the answers counted, and `GET /api/plans/:id/build` lists it in `limits`
(`{kind, heists, words}`). Margo reads them in her next turn and in the
reply to her Blueprint write, so she can fix them; nothing is ever cut.

- `answers`: the heists whose briefing the answers push past 160 KiB
  (`PLAN_BRIEFING_MAX_BYTES`, leaving room in Perkins's 256 KiB spec): "The
  answers are too long for a minion to read whole: fold them into the
  Blueprint." Those heists are held; the copy can still go.
- `heist`: one heist's slice is over 160 KiB without the answers: "“Shared
  list” carries too much of the plan for one minion: split it into smaller
  heists, or shorten what it builds on."
- `plan`: the whole plan, answers left out, is over intake's 1 MiB
  capture: every heist is held. "The plan is too long to hand to the
  minions in one piece: shorten the Blueprint."
- `blueprint`: the copy is over 160 KiB: the copy is held. "The Blueprint
  is too long to put in the repository as one file: shorten it."
- `approval`: all heists together are over intake's 2 MiB per approval.
  It holds nothing: the owner approves in parts. "Together the heists
  carry more of the plan than GC hands over in one approval: approve them
  in parts." Ticked all at once, the approval is refused in those words
  (`build_too_large`, 413). The largest plan the Blueprint's limits allow
  (`largestBuildDocument`, 30 heists) goes in two approvals.

Intake keeps at most 4 096 decisions and 8 MiB of history per plan. A full
record is refused in plain words: "GC can't record more approvals of
Pantry Pal: its record of them is full. Ask Margo to start a new plan from
this Blueprint." (`build_history_full`).

### A plan without a repository

A plan may start with no repository (`repo` is null): Margo plans the
project, and GC creates the repository when the owner approves its build
(`src/plans/new-repo.ts`). Only that approval creates one, through the
same route and `surface` as any approval; Margo, Gru and the minions can't.

**The build plan starts with its set-up.** A plan without a repository
(or whose repository GC created, until a set-up heist is merged) must start
with exactly one heist that waits on nothing and builds no requirement:
it sets the new repository up. Every other heist waits on it, directly or
through another. GC checks this shape when Margo writes the Blueprint and
before the press; a plan that doesn't hold to it has every heist held by
the `setup` limit: "Pantry Pal's repository is new, so one heist sets it
up first (how it is tested, a first test and CI) and every other heist
waits on it: now Shared list and Barcode scanning wait on nothing." Margo
reads it and redraws the build plan. When a set-up heist was handed over
and failed, or was dropped (cancelled, its job discarded, or closed
without a merge), before it was merged, the rule stands and says so: "Pantry Pal's repository isn't
set up yet: the heist that set it up failed before it was merged, so one
heist sets it up first …". Once one is merged the plan is an ordinary
plan: no `setup` hold, every heist builds a requirement, and no heist gets
the set-up briefing. Its title is GC's, "Set up the
repository", whatever the owner names the repository; Margo's write is
refused with any other. The owner sees an ordinary first card, which says
what it does. Its briefing is GC's
(`SET_UP_SCOPE` in `src/plans/build-slice.ts`): write
`.gru-command/worktree.toml` (`[[setup]]` and `[verify] full`), a first
test that command runs, and the CI file for the host (`.github/workflows/`
or `.gitlab-ci.yml`), in the language and tools "How it is built"
chooses. Its acceptance is GC's too, so intake takes it although it maps
no requirement, and its verification asks for CI green on its own pull
request. The copy of the Blueprint waits on it like every other heist.
Onboarding's automatic scan leaves a repository GC created for a plan
alone: its first heist sets it up. Onboarding the owner asks for is
refused while that heist is not merged ("pantry-pal is the repository GC
created for the plan Pantry Pal, and its heist "Set up the repository"
isn't merged yet: GC starts no second set-up beside it."), and runs after.
Onboarding, like every part of the running service, reads the names GC
manages now, one it created while it runs included.

**Before the press.** Approve shows the name GC suggests from the plan's
(lowercase letters, digits and dashes, at most 64), which the owner can
change, and GC's sentence under it, read from `GET
/api/plans/:id/build/repository?name=&host=` a moment after the owner
stops typing: "GC will create a private repository, pantry-pal, on GitHub
as mona, when you approve." The check only reads. It picks the host the
managed repositories use (their origins); with none, the hosts whose CLI
is signed in, github.com and gitlab.com. When GC could use several, the
owner picks one; each is named with its account. Approve waits, and says
where to look ("Waiting for a name GC can use: see under the name."),
while the name can't be used, with GC's reason under the name:

- not a valid name, or one the host keeps for itself: GitLab's reserved
  project names (`new`, `edit`, `tree`, `raw`, `files`, …, per its
  reserved-names page; GitHub documents none) are refused before the
  press, and never suggested (a plan called "New" gets `new-project`);
- taken in the workspace, a folder of that name (in any letter case)
  under `workspace_root`: "pantry-pal is taken in your workspace: a folder
  by that name is there already. Choose another name.";
- one of GC's repositories already;
- taken on the host under the account ("taken on GitHub
  (mona/pantry-pal)"), unless it is the repository GC itself created for
  this plan; GC's own, shown as public, says what the press would ("GC
  made pantry-pal on GitHub, but GitHub shows it as public, … then check
  again.");
- made already, for this plan, on another host or under another account
  (below, "One host and one account");
- GC can't add the name to `managed_repos`: the list can't be edited
  safely, or GC may not write config.toml or its folder (the words say
  how the owner adds it themselves; CONFIG.md, "Settings GC writes");
- the host can't be used: its CLI is not installed, the host can't be
  reached, the CLI is signed out ("gh is signed out of github.com: run `gh
  auth login --hostname github.com`, then try again."), or its sign-in
  may not do what is needed. On GitHub a classic token needs `repo`, and
  `workflow` unless the repositories there are reached over ssh, since the
  set-up heist pushes a CI file: "run `gh auth refresh -h github.com -s
  workflow`, then check again." On GitLab glab's token needs `api`: "run
  `glab auth login --hostname gitlab.com` with the api scope". A
  fine-grained token says nothing about its rights; the step it can't do
  says so.

**A command GC names** is never left in the sentence: the sentence says
"the line below", and a box under it says "On the computer GC runs on,
open the Terminal app, paste this line and press Enter:", with the line
alone (broken only between words on a narrow screen) and **Copy**, which
puts it on the clipboard or, where the browser won't, selects it. Under a
check that names one, **Check again** asks GC once more.

**The press.** GC checks everything an approval checks first (a held
heist, a newer version, …): a refused approval creates nothing. Then,
before intake reads the plan, it creates the repository, step by step,
each shown on the page while it runs (the page reads GC's build view every
second; a page opened meanwhile shows the step too, and Approve waits):

1. *Checking the name is still free*: the check again, after the press.
2. *Making its folder*: `.gc-new-<name>-<the plan id's last 12 characters>`
   under `workspace_root`, `git init -b main` with no template (the
   owner's could name an origin or bring hooks), and a marker in its
   `.git` naming the plan, the name, the host and the account
   (`gru-command-new-repo.json`).
3. *Writing its first page*: one commit, `README.md` = "# Pantry Pal" and
   "Planned in Gru Command.", added with `-f` (an ignore rule of the
   owner's never hides it), as GC (`Gru Command
   <gru-command@localhost>`), no hooks, no signing. Then the folder is
   renamed to the name, and an `origin` it has already must be this
   repository on this host: read before the host is asked.
4. *Putting it on GitHub* (or GitLab, or the self-hosted host's name): read first; when absent, the marker
   records that the host was asked, then it is created through
   `gh api` (`user/repos`, `private=true`) or `glab api` (`projects`,
   `visibility=private`), its description "Pantry Pal (Gru Command plan
   <id>)", nothing else of the plan.
5. *Checking GitHub keeps it private*: read back. Public: GC pushes
   nothing and says so: "GC created pantry-pal on GitHub, but GitHub shows
   it as public, so GC put nothing in it. Make it private in its Settings,
   under Danger Zone, then try again."
6. *Sending its first page to GitHub*: `origin` over the protocol the
   repositories on that host use, or the CLI's `git_protocol`; pushed
   only when `main` there is not already GC's commit.
7. *Adding it to GC's settings*: `managed_repos` through GC's editor, the
   previous file kept beside it (CONFIG.md, "Settings GC writes").
8. *Handing the heists over*: the running registry takes the name (no
   restart), `plans.repo` is set and `plan.repo-created` recorded with the
   approval's id, then intake reads the plan and the pipeline queues the
   heists in the new repository as with any approval.

Each step can run again: a crash between any two, or a closed page, is
finished by the next press, once, from where it stopped (a closed page
does not stop the press). GC never uses a folder or a repository it can't
prove its own and never deletes one. The marker alone proves nothing: GC
goes on only where every file and commit is its own, and never writes
over a file it did not write. A folder without GC's marker for this plan,
one named in another letter case or that is a link, a half-made folder
with files GC did not write or whose `.git` is a link, a commit other
than GC's one (a second file, a second commit, other words in
`README.md`), a repository on the host whose description is not this
plan's, one with branches other than GC's `main`, or an `origin`
pointing elsewhere is refused with "choose another name".

**One host and one account.** Once GC asked a host for the repository,
it is that host's, under that account: the check offers only that host,
and another host or account is refused by name before anything is made
there: "GC already asked GitHub for pantry-pal as mona: check it on
GitHub, or use another name.", or, signed in as someone else, "GC
already asked GitHub for pantry-pal as mona: sign gh in as mona again
(`gh auth switch --hostname github.com --user mona`), then try again, or
use another name." The pinned host is offered even when the managed
repositories are on another host or its CLI is signed out, so the way
back is always in the picker. Before the host was
asked, or when it said no (no right to create, signed out, a name it
won't take), another host or account is free.

After the last step GC reads, without stopping for it, whether the host
lets CI run there: GitHub's Actions switch and allowed actions, GitLab's
CI/CD switch and runners. When the host says it can't, the words are kept
with `plan.repo-created` and the set-up card says them, in coral, until
the set-up is merged: "GitHub Actions is off for mona/pantry-pal, so its
CI can't run and the set-up heist can't pass: turn Actions on in
mona/pantry-pal's Settings, under Actions → General." A reply GC can't
read claims nothing; the set-up's own review is what proves CI runs.

**A failure** is one plain line that says what the owner can do, or whom
to ask: a command to run, a setting on the host, another name, or, when GC
can't name a way, "Try again; if it fails the same way, ask Gru about it
in the chat." No line carries git's command line or a path on the
computer GC runs on. A git step that ran past its time says so ("git took
too long to push to the new repository on GitHub: the connection may be
slow, or the computer GC runs on was asleep. Try again."); a lock a
stopped git left in GC's folder asks for Gru; git signed in as another
account than the CLI says how to make it the same (`gh auth setup-git`,
or the ssh key on that account); a name the host won't take says to
choose another. A plan can't switch to a repository GC already manages, so
no failure offers that. It is recorded as `plan.repo-failed` with the
step, and nothing is handed over or queued (`409 build_repository`, with
`step`, `name` and `host`). The page shows it in coral under the name,
with its command box and **Use another name** (to the field), while the
name in the field is the one that failed; Approve then says **Try again**,
the one button that presses again. Another name hides the failure and
Approve is Approve again. FOR YOU shows it too, "GC couldn't create
pantry-pal for Pantry Pal", with the same line, a command said as "the
line on the Plan page", and "Nothing was handed over.", and opens the
build plan.
The row goes once a later press creates it. When the failure came after
the host had the repository, the box says so before **Use another name**:
"pantry-pal is on GitHub now, private and empty: Try again finishes it.
With another name it stays there as it is, since GC never deletes a
repository; you can delete it on GitHub, in its Settings, under Danger
Zone." When the host showed it as public, that line says "… public and
empty: make it private there, then Try again finishes it. With another
name …". (`stays` in `plan.repo-failed`.) After **Use another name**, what
the first name left (a folder, a repository on the host) stays as it is:
GC deletes nothing, and the next press under that name finishes it.

## Routes

All routes take the instance token (`Authorization: Bearer …`) and check it
before they read the request. A job token is answered `403
job_token_route_refused` like on any other route (#678). Bodies are JSON
objects of at most 1 MiB.

| Route | Who | Body | Result |
|---|---|---|---|
| `GET /api/plans` | page | | `{plans}`, each with `openQuestions`, `oldestWaitingAt` (when the card that has waited longest was asked; null when none waits or the plan is archived) and `shape` (the current Blueprint's, read only from a document; null without one or for phase 1's Markdown) |
| `POST /api/plans` | page | `{name, repo?}` | `201 {plan}`; a name is one line of at most 80 characters with a visible character (a name of only zero-width, format or combining characters is `400 plan_invalid`, as a heist's display name is) |
| `GET /api/plans/:id` | both | | `{plan, blueprint, questions, marks}`; `blueprint` is null until one is written; `questions` in asking order, each with `changedSinceBlueprint`. The planner adds `?for=planner`: during her turn, what it shows becomes her turn's read; any other `for` is `400 plan_invalid` |
| `POST /api/plans/:id/archive` | page | | `{plan}` |
| `POST /api/plans/:id/blueprint` | planner | `{document}` | `{blueprint, buildLimits}`; `buildLimits` is what GC can't hand to the minions as written ("Limits"); a refused document answers `plan_invalid` with `problems` |
| `GET /api/plans/:id/blueprint/revisions` | page | | `{revisions: [{revision, createdAt, format}]}`, oldest first |
| `GET /api/plans/:id/blueprint/:n` | page | | `{blueprint}`, revision `n` as it was written |
| `POST /api/plans/:id/assumptions/:key/keep` | page | `{revision}` | `{mark}`; no turn; `blueprint_changed` when the assumption was reworded or taken back after `revision` |
| `POST /api/plans/:id/ideas/:key/star` | page | `{starred}` | `{mark}`, null once unstarred; no turn; starring an idea the current revision lacks is `blueprint_changed` |
| `POST /api/plans/:id/questions` | planner | `{questions: [card…]}` | `201 {questions}`; `blueprint_agreed` while the Blueprint is agreed |
| `POST /api/plans/:id/questions/:key/answer` | page | `{answer, note?, cardRevision}` | `{question}` |
| `POST /api/plans/:id/questions/:key/park` | page | | `{question}` |
| `POST /api/plans/:id/questions/:key/withdraw` | planner | | `{question}`; `card_in_blueprint` while a step names the card |
| `POST /api/plans/:id/questions/:key/settle` | planner | `{answer, note, cardRevision}` | `{question}` |
| `GET /api/plans/:id/messages?after=<id>` | page | | `{messages, turn, owed}`; `after` reads only newer messages; `owed` counts the owner's messages no turn has answered |
| `POST /api/plans/:id/messages` | page | `{text, questionKey?, about?}` | `202 {message, turn}`; the planner's turn follows |
| `POST /api/plans/:id/messages/retry` | page | | `202 {turn}`, or `nothing_owed` |
| `GET /api/plans/:id/stream` | page | | live events, see below |
| `GET /api/plans/:id/build` | page | | `{build: {planId, revision, shape, sha256, repo, holds, approvals, limits, heists, dropped, blueprintFile, newRepository?}}`: the newest version, its build plan's sha256 (null without one), what holds heists now, the approvals so far, what is too large to hand over, each heist's hand-over, its entry and what moves with it, dropped heists, the copy's path and whether it is current, and for a plan without a repository or one GC created `{suggested, creating, failure, created}` ("A plan without a repository") |
| `GET /api/plans/:id/build/repository?name=&host=` | page | | `{check: {name, host, kind, account, hosts, ready, words}}`: whether GC can create the repository by that name, on that host or the one it picks, in GC's words; only reads |
| `POST /api/plans/:id/build/approve` | owner, on the Plan page | `{surface: "plan-room", revision, sha256, selected, blueprintFile, repository?}` | `{approval, handedOver, cancelled, again, words}`: each heist handed over with its pipeline entry and state, the entries it cancelled, whether it was this approval again, and the words of its FEED row; refused while any planner turn runs ("From the plan to the build") |

"Who" says which side each route is for. Both hold the same instance
token. The planner's four writes (`blueprint`, `questions`, `withdraw`,
`settle`) are taken only while a turn of that plan is running, and refused
with `not_your_turn` otherwise; the page's routes are open to any holder of
the token. The approval of a build is meant for the owner alone: it takes
only the Plan page's surface, is refused while any planner turn runs, and
is shown on the FEED, since GC can't tell the page from another holder of
the token.

A card in `questions`:

```json
{
  "key": "data-storage",
  "kind": "options",
  "question": "Where does the list live?",
  "context": "Both of you need the same list on two phones.",
  "tag": "hard to undo later",
  "options": [
    { "id": "shared", "label": "A shared account", "consequence": "Both phones always agree. Needs a small server." },
    { "id": "local", "label": "On each phone", "consequence": "No server. The list can be hours out of date." }
  ],
  "recommendedOption": "shared",
  "recommendation": "A shared account: the only one that keeps both phones in step."
}
```

A `keep` card has `keep` (the assumed thing) and no options; an `open` card
has neither. A field a card kind does not carry may be left out, null or
empty. Any other unknown field is refused, on the card, on an option and on
an answer. An answer body is `{"answer": {"kind": "option", "optionId":
"shared"}, "note": "only if it stays cheap", "cardRevision": 1}`.

A message is `{id, planId, author, questionKey, about, createdAt,
deliveredAt, body}`. `author` is `owner`, `planner` or `notice` (GC saying
a turn could not start or stopped). `questionKey` is the card a message is
about. `about` is the part of the Blueprint an owner message is about:
`{kind: "step" | "assumption", key, intent: "change" | "ask", revision}`,
checked against that revision; a message has `questionKey` or `about`,
never both.
`deliveredAt` is set on an owner message once a turn that read it replied. `turn` is `{state, partial}`: `idle`, `queued` or `thinking`,
with what the planner has said so far in a running turn.

### The stream

`GET /api/plans/:id/stream` answers `text/event-stream` and stays open while
a page shows the plan. It needs the token in the `Authorization` header, so a
page reads it with `fetch`, not `EventSource`. Events, each with JSON data:

| Event | Data | Meaning |
|---|---|---|
| `turn` | `{type, state, partial}` | sent first, then at every change of state |
| `delta` | `{type, text}` | the planner's next words in the running turn |
| `tool` | `{type, name}` | she started a tool: what she said so far was working talk, and her reply starts again after it |
| `plan` | `{type}` | something recorded about the plan changed: read the plan and the conversation again |

`type` repeats the event's name. Nothing is replayed. A page that reconnects
reads the plan and the messages after the last id it has. A comment line
every 25 seconds keeps an idle stream alive. While the service is stopping a
new stream is answered `503 shutting_down`.

A `POST` reads its body before it looks at anything else, the plan
included: a body that is not a JSON object is `400 plan_invalid` and one
over 1 MiB is `413 body_too_large`, whatever plan it names, and `POST
/api/plans/:id/questions` refuses an unknown field in it next. After that a
write looks its plan up before it reads what the body says, so an unknown or
archived plan is the answer whatever the body holds. A refused plan request is
`{error, detail}`, where `detail` says what to do instead (and a refused
Blueprint document adds `problems`): `plan_invalid` (400), `plan_not_found`, `question_not_found`
and `blueprint_not_found` (404), `plan_archived`, `question_answered`, `question_changed`,
`question_withdrawn`, `deck_full`, `nothing_owed`, `not_your_turn`,
`blueprint_changed`, `blueprint_agreed` and `card_in_blueprint` (409),
`body_too_large` (413). Outside
those: `unauthorized` (401) and `not_configured` (503, no token set) before
anything is read, `method_not_allowed` (405), `not_found` (404) for a path
that is not a route, and `plan_failed` (500) for a fault inside GC, whose
cause is in the service log.

## Storage

Five tables ([LEDGER.md](./LEDGER.md)): `plans`, `plan_blueprints` and
`plan_questions` from migration 45, `plan_messages` from migration 46, and
`plan_marks` from migration 47, which also gave `plan_blueprints` its
`format` and `knew` (what each revision's writer knew of the answers),
`plan_messages` its `about`, and `plans` its `planner_read` (the newest
turn's read, and whether that turn still runs) and `planner_dealt` (the
read of the newest turn that ended well). Every write is a `LedgerApi`
transaction that also appends a `plan.*` event, so the board and any other
subscriber see a change only after it is committed.

## What was kept from BMAD

Draft first with marked assumptions; an explicit open-question list; one
stakes question that sets the depth; pull the idea out before proposing;
stable requirement ids; architecture as a short spine; an independent
challenge; research on demand; replan when the build contradicts the plan.

Dropped: personas and party mode, technique catalogues, templates and
checklists, the helper scripts, and a separate document type per stage.

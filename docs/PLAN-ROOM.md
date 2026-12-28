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
3. **Build plan.** The owner agrees the Blueprint, by telling the planner
   or with one press on the Plan page ("Agreeing the Blueprint on the
   page"), then approves the agreed Blueprint's build plan, or some of its
   heists, and GC hands them to intake and the pipeline ("From the plan to
   the build").

Planning never happens in the Gru chat. The planner is her own crew member
with her own conversation per plan.

## What exists today

This page describes what is built: the storage, the routes, the planner and
the Plan room page below, the build plan inside the Blueprint ("The build
plan"), and the hand-off, where the owner's approval of the build plan
puts its heists in the queue ("From the plan to the build"), and how each
heist of the build stands ("How the build stands"), on the routes, the
board and to Gru. The page approves it from the build plan's waves
("Approving it: the waves"), and FOR YOU says when a build plan is ready.
[Notes](#notes) are built on the server, in the planner's turn and on the
Blueprint page, and so are [Challenge](#challenge) and [Research](#research).
[Pictures](#pictures) are built on the server, in her role and on the page,
with the owner's reactions and pinned spots on them and their own pictures
and clips in the composer.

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
there, with or without a managed repository: **+ New plan** opens its form
in a centred dialog over the room, which stays where it is), Margo and the
Blueprint as six chapters (owner ruling 2026-12-19, look C "Chapters" of
`.lavish/plan-interface/plan-interface.html`), laid out as BUILD is (owner
2026-12-20: "we don't want users to learn 2 layouts. margo should be on
the left. and for you and blue print should take the remaining space on
the right. like we do in the build section"). From 1100 px, BUILD's
cockpit breakpoint:

- **Margo's pane is BUILD's chat pane**: a card on the left, pinned under
  the bar at the window's height, her log scrolling inside it and her
  composer at its foot. It never moves as the page scrolls.
- **BUILD's 4 px drag boundary** after it ([UI.md](./UI.md#cockpit-layout-board-ux-v6)):
  drag, double-click or Home to reset, Arrow keys 16 px, the same 420 px
  floor and 640 px ceiling. Its width is BUILD's own stored chat width
  (`gru-pane-sizes`), so the boundary is where BUILD's is when the owner
  switches rooms; with nothing stored it is BUILD's default, 30% of the
  room (420 px at 1440, 588 px at 2000). PLAN has no crew rail and leaves
  the rail width BUILD stored as it was.
- **The right column**: [FOR YOU](#for-you-on-plan) on top, the Blueprint
  under it, both the column's width; an answer opened under its row
  opens there, never under Margo. The column moves with the page. Folded,
  the Blueprint fits what FOR YOU leaves of the window (440 px at least):
  the page does not scroll, a long chapter scrolls inside its card, and
  the road and Next stay on screen. An open answer, or a FOR YOU of many
  rows, makes the page longer; Margo stays where she is.
- **The wheel scrolls the page** wherever the pointer is, when the page
  can scroll: no pane with nothing to scroll in it keeps the wheel (owner
  2026-12-20, "why can't I scroll within these?"). Margo's log and a long
  chapter scroll inside themselves and hand the rest on to the page, as
  Gru's log does.

On a wider window the Blueprint keeps its lines readable (The idea's
blocks side by side, a block and a one-column chapter a page wide at most,
880 px, and prose 72 characters). Below 720 px tall the Blueprint takes
its own height and the page scrolls: the chapter keeps half the window or
more (at most what leaves the road and Next on screen with it), the page
opens at its top, and Margo's pane stays beside it, composer on screen.
Under 1100 px wide (a phone, 200% zoom) nothing of this applies: FOR YOU
is above the room, a Margo | Blueprint switch shows one pane at a time,
Margo's view keeps the window's height with her composer on screen, and
the page scrolls the Blueprint's view.

- **Margo's conversation**: the messages, a composer, her words live while
  she thinks (read from the stream), and **Ask her again** when messages or
  owner card answers are owed and no turn is running or armed (a conflict
  answer no version is drawn from yet says "Margo has not written version
  N+1 from your answer yet." instead of "Margo is writing" once she is
  idle without it); while a quiet
  window is armed the page says "Margo reads your answers when the deck is
  done, or in about a minute." instead. A line says the conversation is about
  this plan only; factory alerts and the Gru chat stay in BUILD. A
  requirement she names that the Blueprint has ("R7") is a link: it opens
  Requirements at that requirement ([The Blueprint in six
  chapters](#the-blueprint-in-six-chapters)).
- **The Blueprint**: the current revision, as a formatted page in six
  chapters ([below](#the-blueprint-in-six-chapters)). The pane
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
  step or assumption, add, change, take back, send and reopen a note
  (each followed by a read of the plan, refused or not), the revision
  list and one revision, and the deck opened at a step's card.
- **The header's first row**: **Where this stands** (#693 phase 2): Shape,
  Decide and Build plan as chips (passed green, in motion yellow, ahead
  dashed). It draws the same table as the board's PLANS band, from the
  same facts, so the two read alike ([On the board](#on-the-board)).
  "Decide · 1 for you" is a stage word only: what waits on the owner is
  [FOR YOU](#for-you-on-plan), above the room. At the row's right end, when
  there are some: "2 reports wait for a free place in the order reported."
  (conflict reports GC has not made into cards yet), **2 notes to send**
  while the owner's [notes](#notes) wait in the tray (its title says "In
  Your notes, under each chapter"; it leads to the first of them, at the
  latest version), and **Challenge · 3 to sort** for a Challenge's
  findings (title "One at a time, over the Blueprint"). The **Waiting on
  you · N** chip, its list and **Answer the deck** that stood here are
  gone (owner ruling 2026-12-19, option A of
  `.lavish/plan-for-you/plan-for-you.html`). Under 1100 px the row shows
  only when one of those three does; each is 44 px tall on a phone.
- **The header's second row**: the version picker ("Blueprint · version"),
  What changed?, the profile chip, and **Challenge it** at the right,
  with **Archive plan** before it as a quiet secondary button.
- **Decided** is the Decisions chapter: every answered card with its
  answer and note, a line when Margo recorded it from the conversation
  ("Margo recorded it from what you said"), and **Open board** for a
  decision board.

### FOR YOU on PLAN

What waits on the owner in the plan shown is BUILD's FOR YOU band, for
this plan (owner ruling 2026-12-19, option A of
`.lavish/plan-for-you/plan-for-you.html`; `web/src/ui/plan-for-you.ts`),
where BUILD has it: from 1100 px at the head of the right column, beside
Margo's pane and over the Blueprint (owner 2026-12-20, one layout with
BUILD); under 1100 px above the room. The page moves the one band
between the two places as the window crosses 1100 px, so the keys go
Margo, FOR YOU, the Blueprint where they sit side by side; what had the
focus in it keeps it.

- **One source of truth.** The page reads BUILD's board stream
  (`/board/ws`, with `/api/board` on a wake), the same snapshot BUILD
  draws, and keeps BUILD's own rows (`ownerRows`, `owner-band.ts`) that
  belong to the plan: a plan row of it, and a ready pull request whose
  heist it made (`pr.plan`). Nothing on the page decides afresh what
  waits (`web/src/lib/plan-for-you.ts`): a draft to agree is BUILD's row
  too, made from the summary's `agreeable` for every plan (#808).
  Answering on the page wakes the stream once.
- **The head**: the FOR YOU pill (coral with a dot that pulses while a
  question waits, still under reduced motion; green when only a ready
  step does), "2 things wait on you in Pantry Pal", and "· 3 more wait on
  you in BUILD ›" when BUILD holds more.
- **One row per thing**, folded to one line: its kind (Decision board,
  Questions, Plan conflict, Blueprint, Build plan, Repository, Merge), BUILD's
  sentence for it, its age ("waiting 15m", "ready 3m", "checked 2m ago")
  and its one button. Coral for what only the owner can answer, green for
  one step from the owner (approve, merge).
- **BUILD's limit** (owner ruling 2026-12-19: "we need the same
  behaviour"): the band shows the plan's first six rows in BUILD's order
  and the rest behind BUILD's own button, with its words ("+1 older
  pending", "+2 answered", "+1 older pending · +1 answered"): the same
  functions (`ownerWindow`, `OWNER_WINDOW_SIZE`, the words of
  `ownerHiddenLabel`), the same `board-band__more` button with
  `aria-expanded`. One click shows every row, the focus on the first it
  showed, and they stay shown while the page is open, as on BUILD. The
  answers given on the page sit after what still waits, as BUILD keeps
  its answered rows last. The headline and the counts on the tabs and in
  the picker count every row, shown or not. A row an action reaches opens
  the window first, as BUILD's **Go to For You** does: BUILD's **Open the
  build plan**, a card's link from BUILD, an answer open under its row
  that newer rows push past six. There is no limit by the window's
  height.
- **Answering in place.** **Review the board** opens the decision board
  under its row, the same board BUILD and the deck use, at the band's
  width; **Open the build plan** lends the build plan's waves there with
  Approve in view and **See the whole build plan ›** (the chapter says
  "The build plan is open under FOR YOU, at the top of the page." while
  they are lent). Its button then reads Hide; Escape inside folds it, the
  focus back on the button. An answer taller than the window opens with
  its row at the top, under the bar. A row coming or going above an open
  answer leaves the answer where it stood. **Answer the questions** and **Open the card**
  put the deck up (at the conflict's card), and its closing gives the
  focus back to the row's button. **Open PR ↗** opens the pull request on
  its host; merging stays the owner's call there. The Blueprint moves
  down while an answer is open and the page scrolls to it, Margo staying
  where she is; folded, the Blueprint fits what the band leaves of the
  window.
- **After an answer** given on the page the row turns yellow with what
  happens next until it is taken on: "You answered 2 cards. Margo reads
  your answers next." with **Margo is on it** while her turn reads them,
  or GC's own approval words with **GC is on it** until each heist it
  handed over has started (an approval starts no Margo turn: owner ruling
  2026-12-19). The yellow row takes the focus the answer had. An approval
  that leaves heists Approve offers now (the build rules' `firstTicks`)
  keeps the build plan open under its row instead: the waves say what was
  approved, with **Approve the rest**.
- **Nothing waiting** is one thin dashed line: "Nothing waits on you in
  Pantry Pal". Where the Blueprint fits the window it is 28 px tall with
  8 px under it, level with Margo's pane, so the Blueprint keeps nearly
  its full height.
- **At 1440 by 900** one waiting row leaves the chapter about 395 px (How
  it works at its floor size, the chapter scrolling for the rest), Margo's
  composer and Next in view. Six rows (BUILD's limit) make the band about
  480 px: the Blueprint keeps its least height, 440 px, and the page
  scrolls about 130 px to Next; Margo's composer stays in view.
- **Counts.** The PLAN and BUILD tabs carry a coral count on both pages
  (PLAN: what waits in plans; BUILD: its whole band), and each plan in
  the picker says "· 2 for you" or "· nothing waits". None at zero, none
  before the first snapshot. Answering on the page lowers them at once.
- **The plan menu** (owner 2026-12-25: a dropdown of every plan would
  become "a long cumbersome list") lists the live plans only, grouped as
  BUILD's bands are ([On the board](#on-the-board)): **Needs you**, **In
  progress**, **Settled**, a group with none left out, each plan with how
  it stands. A cold or archived plan on screen is listed first, under
  **Open now**. From 8 plans on it has a search, which finds every plan,
  cold and archived too (Enter opens the first). Its last line opens All
  plans.
- **All plans** (`/plan?all=1`, also BUILD's **All plans** link) lists
  every plan, the newest change first, with how it stands and when it
  changed; a search and the filters **All**, **Open** (needs you, in
  progress), **Done** (settled, cold) and **Archived**, each with its
  count. A bare `/plan` still opens the last plan shown. The rows are
  links in both lists, so a plan opens in a new tab as any link does.
  A count sits on its tab's top right corner, as the bell's does, so the
  tabs keep their width and the bar its rows at every size.
  A screen reader hears a tab's count with its name, and a change of the
  band's count once, from a polite status line.
- **On a phone** (a glance) each row is one short line with a short
  button ("Answer", "Review", "Open", "PR ↗"), 44 px tall. A decision
  board opens in the deck, full screen, one option at a time; the build
  plan opens at its chapter with Approve in view.
- **In a short window** (under 720 px tall) the band's rows are tighter,
  and the room under it keeps at least 320 px (less on a phone) so
  Margo's log and composer stay usable; the page scrolls for the rest.
- **From BUILD.** BUILD's **Open the build plan** (its build plan and
  repository rows) goes to `/plan/<planId>?build=1`: once the page has
  read the plan and BUILD's rows, it opens that row under FOR YOU with the
  build plan lent to it (lent as soon as it is drawn), or the Build plan
  chapter when FOR YOU has no such row. The `build` parameter is taken off
  the address at once. A card's link from BUILD (`?card=<key>`, a
  board's with `&board=1`) opens the deck at the card, as before; its
  row shows in FOR YOU under the deck, past BUILD's limit if need be.

### The Blueprint in six chapters

The Blueprint is six numbered stops on a road (`web/src/ui/plan-chapters.ts`,
a `role="tablist"` named "Blueprint sections"): **The idea** (what it is,
who it is for, done looks like, in and out), **How it works** (the flow
diagram), **Requirements**, **How it's built** (what is there today and
how it is built), **Decisions** (what was decided, what Margo assumed,
ideas for later) and **Build plan**. One chapter shows at a time, in a
card that is the tab's `tabpanel`, named by its tab. The stop on screen
is yellow and the road walked so far is green; a coral dot marks a stop
with something the owner does there that FOR YOU does not list: a
Challenge finding still to sort on one of its blocks (requirements,
assumptions, ideas or heists), and on Build plan a heist that stopped or
is held. What FOR YOU lists (cards, a decision board, a plan conflict,
the build plan to approve, a repository GC could not create, a pull
request to merge) dots no stop: it has its row and its button there
(owner ruling 2026-12-19, option A, replacing the Chapters ruling's dots
for cards and the build plan). Each tab reads its name, its place ("3 of
6") and, with a dot, "waits on you". Add a note sits beside
each block's title, and **⤢ Expand** in the chapter's head on How it
works and Build plan. A chapter the version lacks says so in place of an
empty card. A phase-1 Blueprint (one text) is not paged.

**What is there today, plain first** (owner 2026-12-19: the owner may not
be technical). Margo opens `today` with two plain sentences for the owner,
what exists now in everyday words, then a line `**For the crew:**` and the
technical points the minions need (roles/margo.md). The page shows the
plain sentences and folds everything from that line on under **For the
crew: the technical detail**, a `<details>` closed by default
(`foldForCrew` in `web/src/ui/plan-blueprint.ts`); opened, it stays open
through her next versions while the plan is shown. The fold is drawn after
the quotes and notes are marked, and its summary is the page's own words
(`data-note-skip`) with the crew's line kept hidden in the text, so a note,
an assumption or words selected in it are found where GC finds them in the
source; a link to a spot inside it (a note in the tray, an assumption)
opens it first. What changed? compares the section's text, the crew's part
included. A `today` with no plain opening (written before, or no such
line after its first paragraph) shows whole, as before.

- **What changed?** applies to every chapter (owner ruling 2026-12-19).
  The road and Back / Next stay, and each chapter shows only its own
  changes: each part of the comparison names its block (`data-block`),
  and a picture redrawn, put in or taken out is said in its section's
  chapter too. The comparison's head (Changes from, Done) and its summary
  are on every chapter. Every stop with changes carries a small blue
  square mark (its tab reads "has changes"); a chapter with none says so
  under the comparison ("Nothing in How it works changed from version 2
  to version 3."). Two versions compared as one text (one written before
  the Blueprint had chapters), or that cannot be compared, are shown
  whole, not paged. Finish puts What changed? away: the end card is about
  the plan as it stands.

- **Moving.** Under the card, **‹ Back: <previous>**, "N of 6" and a big
  yellow **Next: <next> ›** (Back is not shown on the first chapter). The
  card slides the way it moves, by transform only; under reduced motion it
  is simply there. Next and Back put the focus on the chapter's heading.
  Tab reaches the chosen stop once; ← and → move round the ends and show
  each stop, Home and End jump to the first and last.
- **The end card.** At Build plan, Next reads **Finish** and shows the end
  card, which takes the focus (no stop on the road is chosen while it is
  up, and the whole road shows walked): what waits ("3 questions wait on you." with
  **Answer the deck**, whose deck gives the focus back to it when put
  away, or to the card once nothing waits; one question by its words; when
  all that waits is the build's, each thing named with its way there
  ("Approve the build plan." with **Go to Approve**, "Merge Barcode
  scanning." with its pull request, "Live updates stopped." with **Look
  at it**); other things with **See what waits**, which brings FOR YOU
  into view with the focus on its first button; or "Nothing waits on
  you. Margo carries on with the plan as it is."), how the build plan
  stands ("Build plan · next up." and "It is ready for you to approve.",
  "A minion is building X." or, on a plan with no repository that GC
  creates none for, "Pantry Pal has no repository yet, so its build can't
  start.", with **See the build plan**), **‹ Back: Build plan** and **Start again from
  The idea**. The end card is for a plan with nothing handed over yet:
  once the owner has approved a build plan the standing band says how it
  stands, and Build plan has **Back** and no Finish (see "The standing
  band").
- **Where it opens.** A plan opens on Build plan once it is approved, else
  on The idea. A dot no longer picks the chapter: what waits on the owner
  is FOR YOU's, above the room, whatever chapter shows (owner ruling
  2026-12-19, option A; this replaces the Chapters ruling's "a tab with a
  dot first"). That is decided once per plan shown, at its first read with
  a Blueprint (a plan begun from nothing opens version 1 on The idea): a
  later read leaves the owner where they are. On a phone the first read
  picks the pane: the Blueprint, or Margo while there is none.
- **Links into a chapter** open its tab and flash the spot (a ring for
  1.6 s, a still ring under reduced motion): "R7" in Margo's message, a
  conflict card's "Where it applies", the place in an assumption's
  "Where it shows, in “In and out”", and the build plan's **See your
  answer** on "Your answer to … is newer than this version", which shows
  the answer in Decisions. The chapters watch the Blueprint's mounts only
  while a plan's parts are drawn; moving to another plan stops the watch
  and puts out a lit spot with its timer.
- **The focus through a read.** A read draws the requirement or decision
  a link focused and the end card's rows again; the focus stays with the
  twin of what had it (each carries a `data-focus` key). FOR YOU's rows
  are drawn again in place, so their buttons keep it. When a read takes
  that row out, the focus goes to the end card, or to FOR YOU's first
  button (its headline once nothing is listed), never to the page. A focused control that a
  read pushes out of the chapter card's sight (the card scrolls inside the
  window) is scrolled back into it, if it was in sight before the read.
- **On a phone** (below 1100 px) one pane shows at a time, by a
  **Margo | Blueprint** switch: the Blueprint, or Margo while the plan has
  none. A link from her words into the Blueprint shows it. Back on Margo,
  her log is at its end (a reply that landed while the Blueprint showed is
  in view) unless the owner had scrolled up, who keeps their place with
  **↓ Latest**; the same holds when the log's box changes size (the
  keyboard comes up, the window is resized). Her replies that land while
  the Blueprint shows are counted on the Margo switch, as Gru's button
  counts his ("Margo, 2 new replies" to a screen reader), until Margo is
  shown or the window is wide enough for both panes. FOR YOU stands over
  both views, one short line per thing with its one short button
  ("Answer", "Review", "Open", "PR ↗"), 44 px tall; Margo's view keeps
  what it leaves of the window, composer on screen. Under the Blueprint's
  header, six coins with "3 of 6 · Requirements" under them, and a big
  Next with Back beside it.
- **Archive plan**, at the right of the header's second row before
  Challenge it, on every plan not archived: a quiet secondary button,
  never the page's main action. It opens a confirm in
  GC's themed dialog (never the browser's own) that says what archiving
  does to this plan now, from what the page already holds: it closes the
  plan for good (it takes no more changes, Margo stops working on it, and
  it leaves PLANS), then one line each, when there are any, for the cards
  still waiting ("2 cards still waiting stay unanswered."), the heists
  still being built ("3 heists still being built keep going.": handed
  over, not merged, stopped or held) and the heists held on a plan
  conflict ("1 heist held on a plan conflict is binned: its minion stops,
  and it is not merged.", counted by the build status's `conflictHeld`),
  or, when the build status is unreadable or the page's last read of the
  build view failed, only that GC can't tell how its build stands (the
  heists the page read before may have moved, so none is counted).
  **Archive it** calls `POST /api/plans/:id/archive`; **Keep it open**,
  Escape, ✕ and the scrim change nothing. Archived, the page shows the
  plan as it shows any archived plan (the notice, the quiet "archived"
  chip, the composer disabled) and the button goes, with the focus left
  on the Blueprint pane. A refusal says GC's words in the page's notice ("Pantry
  Pal was not archived. …") and the button can be pressed again, with the
  focus back on it (the browser drops it while it is disabled).
- **Once every heist is merged.** The standing band says **Built** and "All
  5 heists are merged, so the plan is done. It stays open: Change the
  plan reopens it." ("Its one heist is merged, …" for one). The band
  has no Archive of its own: **Archive plan** in the header stays the one
  Archive (lead 2026-12-20). A done plan leaves PLANS by itself; nothing
  archives a plan without the owner's press, and it is no FOR YOU row
  (coral is for questions only the owner can answer).

FOR YOU's **Answer the questions** (and the end card's **Answer the
deck**) puts the question deck over the page on a solid backdrop; nothing outside it, the top bar included, takes the focus until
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
- **Move to any question (#820).** The dots at the top are buttons, one a
  question, with **Previous** and **Next** beside them; they work on
  decision boards too. Moving answers nothing, parks nothing and changes no
  order, and what the owner chose or typed stays on both cards (a board's
  words for another take included). While a card is being sent or flies
  off they do nothing. One list (`deckPlaces`) gives the dots, "Question N
  of M", Previous and Next: never-parked questions as asked, then the
  parked ones; an answered one keeps its place, with a green ticked dot. A
  parked dot has a dashed edge and the shown one a ring, so no state is
  told by color alone, and each dot's name says it ("Question 3 of 4:
  Which layout should the list use? Waiting."). The focus goes to the card.
  With one question there are no dots.
- **After an answer or a park** the next question that waits after that one
  comes up, then round to the ones skipped earlier.
- **An answered dot** opens the answer as Change does; locked in or kept,
  the owner is back at the card they left. A change left half made is
  there on coming back. A decision board already answered opens to read
  only.
- **An answer recorded meanwhile never drops the owner's words in silence.**
  When Margo (or another page) answers a card the owner had written on, its
  dot opens the recorded answer with the owner's own note, and their words
  where they still have a field, to be locked in as a change; a line says
  what was recorded, and what **Lock it in** would send of the rest (words
  left under "Change it" have to be chosen). A question in an open card's
  box is no part of the answer: only **Ask Margo** sends it, and it stays in
  the box when the answer is locked in or kept. A pick, or words with no field left, give way, and the
  line says so (words are quoted).
- **One box, Add context or ask.** Words in it go with the answer as its
  note when the card is locked in; **Ask Margo first** sends them instead as
  a message about that card (with its `questionKey`), and the card stays
  open. On an `open` card the answer is its own field, so the box only asks.
  Under a note box, one quiet line says who reads the note: "Margo and the
  minions read your note. It stays out of the repository." (The minion
  building a heist gets the note for that work only; a review sees it
  withheld.)
- **Keys:** 1–4 choose (on a `keep` card 1 is Keep it and 2 is Change it,
  which opens "What instead?"), Enter locks it in (Ctrl or Cmd+Enter from a
  text box), C opens the box, M answers Your call, Margo. Typing in a field
  is never a shortcut. A held Enter counts once, so it never answers card
  after card. After a move made with the keyboard (Previous, Next, a dot,
  Next card, Park it, Change, Keep my answer) Enter does not lock the card
  reached until the owner does something on it: another key, a press, or the
  focus on one of its controls. Tab from the card goes to its first
  control, Shift+Tab to the last one before it. The keys line says how to lock it meanwhile,
  and an Enter that locked nothing says so aloud.
- **The end screen** lists every answer of the sitting, each with
  **Change**, which reopens the card at its current wording. Answers wake
  Margo in one coalesced turn per deck: at once when no card is left
  waiting (parked cards do not count, so parking the last one wakes her
  too), else after the quiet window since the last answer; the turn names
  each answered card and draws it as decided. A
  conflict card answered "Leave the plan as it is" starts none.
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

FOR YOU's questions row opens the deck at the first waiting question with
no row of its own (`firstWithoutRow` in `web/src/lib/plan-for-you.ts`): not
a conflict card, nor the board asked first. When each has its own row the
deck opens at its first.

**`/plan/<planId>?deck=1`** (the board's **Open the deck**) opens that
plan's deck, where the questions row does, after its first read, once, when a card of it waits and the
plan is not archived; otherwise the page opens as usual. The page takes
`deck=1` out of the address as it starts (`history.replaceState`), so a
reload or a copied link does not open the deck again. A bare
`/plan?deck=1` names no plan and opens no deck, and the deck stays shut
when the owner picks another plan before the named one is read.

### The standing band

Once the owner approves a build plan, the Plan room says so in one place
(owner 2026-12-20): a band at the top of the Blueprint pane, under FOR
YOU, the whole width of the pane (`web/src/ui/plan-standing.ts`). Where
the plan stands is one pure rule (`planStanding` in
`web/src/lib/plan-standing.ts`) read from the same facts as "Where this
stands", so the strip, the band and FOR YOU never disagree:

| Standing | When | Band |
| --- | --- | --- |
| open | no heist handed over (`summary.started` not true), GC can't read the build, or the plan is archived | none: the page as before, Finish and the end card |
| approved | heists handed over, none begun (each waiting or queued) | green ✓ **Plan approved** · version N: "5 heists are with the minions. Nothing has started yet." |
| building | a handed-over heist is working, with Perkins, ready to merge, merging, merged, stopped or held, and not every heist is merged | yellow pulsing dot **Being built**: "2 of 5 merged. Minions are building Shared list and Export." |
| built | every heist of the newest version merged | green ✓ **Built** and the done words (Archive stays the header's **Archive plan**) |

Two flags add a line. **More to approve** (`summary.approvable` after a
first approval) with **Go to Approve**: approved with more to approve is
**Partly approved** · version N, its two counts one pair that says nothing
twice ("3 of 5 heists are with the minions; nothing has started yet. 2
wait for your approval."); Being built keeps its headline and adds "3 of
5 heists are approved. 2 wait for your approval." ("Version 4 waits for
your approval." when Approve offers none of them). **Changing** (the newest version is newer than the
newest approval's and not agreed): "Margo is drafting version 4. The
minions keep building what you approved." (on a built plan, "What you
approved stays built.", and not the done words). A heist that stopped or
is held is one coral count beside the headline ("1 stopped, 2 held"); FOR
YOU lists what waits on the owner, not the band.

- **Read the Blueprint / Fold the Blueprint.** Approved, being built or
  built, with no flag, the walk folds by itself: no road, no chapter
  heading, no Back / N of 6 / Next, the build plan right under the band.
  The toggle (`aria-expanded`, controlling the road and the chapter)
  opens and folds it with the focus kept on it; the choice is kept for
  the plan in this browser (`gru-plan-reader`, 20 plans) until the
  standing changes: a new draft opens the walk, the next full approval
  folds it again, heists moving on keep it. With more to approve or a
  change drafting, the band shows and the walk stays open.
- **Anything that leads into the Blueprint opens it first:** FOR YOU's
  links, notes to send, Challenge's findings, What changed?, an earlier
  version, `?card=`, `?build=1`, a link to a spot. Such an opening is not
  kept: the page opened again folds by the owner's choice.
- **No Finish once approved.** Unfolded, Build plan has Back and no Next;
  there is no end card (the band says what it said). An end card up when
  the plan is approved gives its place to Build plan.
- **Change the plan** puts the focus in Margo's composer (her pane first
  on a phone), with "Tell Margo what to change. A change comes back as a
  new version for you to approve." The composer is hers, unchanged.
- The band is a labelled region; a change of standing is said once,
  politely (not the standing a plan opens with). Its height changes only
  with what it says, what the pointer rests on stays put when it does
  (as a Challenge finding's arrival keeps it), it neither scrolls nor
  sticks, and the dot is still under reduced motion.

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
  the road with **⤢ Expand** on the heading's line, on the right (on a
  phone under the picture, full width; never on the drawing): a tap
  anywhere on the picture, or the button, opens the large view. The steps
  there are not separate targets. On a phone, a short window or a zoomed
  page it is fitted to the column's width (as small as it takes). In a
  chapter that fits the window (1100 px wide and 720 px tall or more) a
  road that fits the column whole at 0.85 of its size or more (its words
  still read) is drawn whole across it; a road that would be smaller
  there fills the chapter's free height, keeping its shape (owner 2026-12-19:
  at 1440 it was drawn at about half size, 7 px words, with half the
  chapter empty under it), up to full size, so its words read without
  Expand; Your notes follow it as the chapter scrolls. It is never drawn
  smaller than 0.88 there, where every step title reads at 11 px or more
  (a decision's, 12.5 in the drawing, is the smallest): when FOR YOU
  above the room leaves the chapter shorter than that, the road keeps
  that size and the chapter scrolls inside itself; the page does not, so
  Margo's composer and Next stay in view (lead ruling 2026-12-19). Wider than the
  column it moves sideways there too: **‹** and **›** under it (keyboard
  stops of their own, which move the road and open nothing), a swipe or
  the trackpad, with no scrollbar. A road that fits the column whole at
  full size grows to fill the column's width, as far as the free height
  allows and at most one and a half times its size. The large view moves the same diagram, not a copy, into a
  layer over the whole window: a modal dialog ("How <plan> works"), the
  page behind inert, the focus held inside, and Escape or **✕ Close** puts
  it back, with the focus on whatever opened it. Play, the switch and the
  panel live there; the panel opens beside the road (340 px) without
  moving the bar. On a desktop the large view shows the whole drawing in
  the window when it can, the same rule as Gru's "How it works" (owner
  2026-12-20: "do the same for the plan page"; "we don't want users to
  learn 2 layouts"): a road taller than the window leaves is drawn
  smaller, down to the floor (three quarters of full size), so the
  heading, the notes when shown, the bar, the whole road, the caption
  with a decision's ways, the key and the foot fit with no scroll; past
  the floor the view scrolls and nothing is cut off. It fits again when
  the window is resized, when "Show what happens behind the scenes" adds
  steps, when a decision's ways take a second row, when a note comes
  under the heading, and when a step opens or closes (beside a panel the
  road may need ‹ and › under it, and is drawn as much smaller as they
  take). A drawing that fits is drawn exactly as before. The panel is as
  tall as what it says, at most down to the window's foot, and scrolls
  inside itself when longer (a step whose card waits is the longest), so
  it never makes the view scroll. The mock's six-lane plan
  (`/__plan-flow-tall`) fits 1440×900 at about 0.84 of full size (0.80
  beside a step, 0.81 at the decision) and stops at the floor at
  1440×800. A road wider than the view (the drawing
  never shrinks below its floor) scrolls sideways: **‹** and **›** under
  it are buttons ("Back along the road", "On along the road") that move it
  by most of a view and are off at their ends (one pressed to its end
  hands the focus to the other), and a step comes into view
  when its panel opens or Play reaches it; the mouse wheel stays the
  page's. On a phone the large view fills the screen, the road swipes
  sideways and the panel rises from the bottom. Reads of the plan reach
  the diagram in either place, and nothing is rebuilt when it moves. After
  the deck, closing the large view brings Expand into view with the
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
  Margo draws it into the plan on her next turn.
- **Change this step** and **Ask Margo about this step** send what the
  owner typed in the panel as a message about the step (`about: {kind:
  'step', key, intent, revision}`), which starts her turn; "Sent" says
  she answers in the conversation, and to close the view to read it.
  Changing an answer from a step wakes Margo like any other card answer.
  While it sends, both buttons wait: they read as off and a second press
  sends nothing, but they are not disabled, so the one pressed keeps the
  focus and Escape still closes the step, then the view (a disabled
  button drops the focus to the page, where no key reaches either); the
  status line under them says how it went. Words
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
  version. “…” was drawn without it, so Margo redraws it", or on an
  archived plan without the last clause. The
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
  over. A way picked from the keyboard hands the focus to Next step (to
  Pause while Play walks), as the caption says; the focus never falls to
  the page, where Escape would reach neither the step nor the view. So
  too when a new version takes out the step whose panel holds the focus
  (Play takes it) or whose button does (the steps' Tab stop takes it).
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
  sideways, with a small hint under the road where more of it is; on a
  desktop it is also drawn small enough for the window's height when it
  can (see "Two places, one diagram"), never below three quarters. A title
  cut to fit the drawing (two lines at most) is whole in the panel and in
  the step's name. The layout is the same every time for the same flow.
- **For a screen reader** the drawing is hidden and a description stands
  for it: the lanes by name, where it starts and ends, each decision's
  ways, counted from the flow, and how many steps wait on the owner. In
  the Blueprint it ends with "Expand to play it through and open
  each step"; in the large view the steps follow as buttons, and Escape
  closes a panel before it closes the view.

## On the board

BUILD shows the plans in two places ([BOARD.md](./BOARD.md)):

- **FOR YOU** carries one row per plan whose cards wait, never one per
  card: `Margo has 4 questions on Pantry Pal` (with a board already shown,
  only the other cards: `Margo has 1 more question on Pantry Pal`), and **Open the deck**,
  which goes to `/plan/<planId>?deck=1`. It is a projection of the plan
  list, not a notification: it rings nothing and goes when the last card
  is answered.
- **A waiting decision board** (#745) has its own FOR YOU row, built from
  the plan list's metadata-only `boards` summary (`{key, question,
  optionCount, recommendedLabel, askedAt, releaseCount}`, one per plan):
  `Choose an option on Pantry Pal: How should the pantry look?`, **Review
  the board** and **Open in the Plan room**. The row says what approving
  does, from `releaseCount` (how many heists the board's `releases`
  names), so it never disagrees with the board under it: "Pick one option,
  add a note if you like, then approve once to release the 2 heists it
  names." (or "the heist it names"), and for a board that releases none
  "Pick one option, add a note if you like, then approve it. Your choice
  is recorded; nothing starts." Expanding the row reads the plan view and
  the build view on demand (never in the snapshot) and mounts the same
  native board the Plan room uses; nothing of the board's pictures is
  fetched until the board is shown or its viewer opened. While Margo
  works, an open row reads both views again after 2 s, then 3 s and 4 s,
  then every 5 s for about five minutes, and stops once she is idle; her
  reply changes the row's summary on the next snapshot push, which reads
  the board at once.
- **FOR YOU** also says `The build plan for Pantry Pal is ready` once the
  Blueprint is agreed, no card waits and its build plan has heists none of
  which has started (the plan list's `build` summary): "Nothing is built
  until you approve it. Read it, untick what should wait, then approve.",
  and **Open the build plan**, which goes to `/plan/<planId>?build=1` (the
  build plan open under the page's FOR YOU row, see
  [FOR YOU on PLAN](#for-you-on-plan)). It goes
  with the first approval. Like a pull request ready to merge, it counts
  as ready, not as a question.
- **PLANS**, right after FOR YOU, lists the plans in motion, then those
  settled today, with the stage each is at, then **All plans** (`/plan?all=1`)
  and how many cold plans are behind it (`+2 cold`). With nothing in
  motion and nothing settled today (every plan cold or archived, or none
  yet) it folds into BUILD's Empty row as a `PLANS 0` pill that links to
  All plans ([BOARD.md](./BOARD.md)).

**Settled, then Cold, by itself** (owner 2026-12-20: "once the plan is
done … moved to settled or cold … like we have in build"). A plan sits in
one of BUILD's bands, by one rule the band and the plan menu read
(`web/src/lib/plan-band.ts`), with nothing stored:

| Band | When |
| --- | --- |
| Needs you | something of it waits on the owner: a FOR YOU row of it (cards, a decision board, a conflict, the build plan to approve, a repository GC could not create, a pull request ready to merge), or a heist ready to merge, stopped or held |
| In flight | not done, and nothing of it waits on the owner |
| Settled | done, and done today (the local day, as BUILD reads a merged job) |
| Cold | done before today |

Done means the newest Blueprint is agreed (Margo is not redrafting it),
its build has heists and every one is merged (`doneAt`), and nothing of it
waits on the owner. A build GC can't read is never done; a done plan with
no `doneAt` (an older GC) reads Settled, never Cold. A done plan that
changes (Margo drafts a new version, a card or a conflict, something to
approve, a new heist) is in flight or needs the owner again by the same
rule, and sinks again once it is done. Nothing archives a plan by itself:
an archived plan takes no more changes, and the owner may still want to
change a done one, so **Archive plan** stays the owner's own "close for
good".

The stage comes from the plan list's `shape`, `openQuestions`,
`oldestWaitingAt` and `build` (`GET /api/plans`; the board snapshot's
`plans` carries the same fields), in `web/src/lib/plan-stage.ts`:

| Stage | When |
| --- | --- |
| Decide | a card waits (`openQuestions > 0`, parked ones included) |
| Build plan | none waits and the current Blueprint is `agreed` |
| Shape | otherwise: Margo drafts, with no card waiting |

A phase-1 plan's Blueprint is Markdown and has no shape, so it is Shape or
Decide. GC refuses an agreed Blueprint while an ordinary card waits; a
decision board card is the one card allowed beside an agreed Blueprint
(#745), so Decide and Build plan can meet while a board waits, and the
board's own row says the build is waiting on its choice.

Each step's colour and words come from one table (`planStepTable`), which
the band and the strip both draw; nothing in it claims more than GC knows:

| Step | Says | Colour |
| --- | --- | --- |
| Shape | `not started` until Margo draws a Blueprint; `drafting` until it is agreed, also while cards wait (she drafts on with her picks); `agreed` | dashed; yellow; green |
| Decide | `N for you` while cards wait; `none waiting` otherwise | coral; dashed, green once agreed |
| Build plan | `not yet` until the Blueprint is agreed, then `next up`; `ready for you` once GC reads its build plan and no card waits; once heists are handed over, `2 of 8 merged`, and `all 8 merged` when every one is | dashed; yellow; green |

An archived plan takes no more changes, so its strip (the band never shows
one) holds each step where the plan was left: no step is current and
nothing is yellow. Shape says `agreed` (green), `not agreed` (quiet) when a
Blueprint was drawn and never agreed, or `not started` (dashed); Decide says
`N left open` (quiet: those cards take no answer) or `none waiting`; Build
plan keeps what was built: `all 8 merged` (green) when every heist was
merged, `2 of 8 merged` (quiet) when some were, else `not yet` (dashed).

Once heists are handed over the Build plan step counts what is merged
whatever the Blueprint's shape, because the work goes on while Margo drafts
a change: it is the stage when the Blueprint is agreed and no card waits,
and otherwise in motion beside the stage. An agreed plan with a card
waiting has Build plan `next up` and dashed, so only one step is ever the
stage.

The band shows each step's name, a tick once passed, the count while
cards wait, and the build's count once it started ("Build plan · 2 of 8
merged"); the words follow for a screen reader, who hears them once. A
plan with a heist ready for the owner to merge says so under its steps,
in green: "1 ready for you to merge"; beside it, in coral, what stopped or
is held: "1 stopped, 2 held" (`failed` and `held` of the build's numbers),
so a build that can't go on never reads as merely slow. In IN FLIGHT, a heist of a plan
names it ("📐 Pantry Pal"), and the name opens the plan. A name stored before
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
- **A turn starts from the owner.** What the owner says is recorded and
  stays owed to her until a turn that read it ends well. Then her reply is
  recorded with it. Sending the tray's notes starts one. Recording an
  answer on a card starts one too, coalesced per deck: at once when no
  card is left waiting (parked cards do not count as waiting), or after a
  quiet window of 90 seconds since the last answer while cards still wait.
  The window ends early, waking her at once, when the last waiting card
  stops waiting another way: parked, withdrawn, or settled by her.
  Each owner answer writes a durable wake claim on its
  `plan.question.answered` event (`wakeClaim`: plan id, card key,
  `answered_at`). The turn that reads it spends it as it begins, in the
  same write as its read, with a `plan.answer-wake.claimed` event, and
  ends any quiet window armed for it: a replay, retry or restart never
  wakes twice, and a stop while the turn still waits in the queue or its
  quiet window keeps the claim for the boot. Answers from before wake
  claims existed wake nobody on boot. An owner answer resets
  the follow-up limit, as a message does. A keep or star, a conflict card
  answered "Leave the plan as it is", a decision board's choice recorded by
  its approval, and anything on an archived plan start no turn. The board
  approval (always under an agreed Blueprint) records the choice and hands
  the heists over itself, so its answer writes no wake claim (owner ruling
  2026-12-19) and owes her no turn: it is not counted in what she still
  owes (`plannerOwedAnswers`), so the Plan page offers no Retry for it and
  a boot starts no turn for it. Margo reads the choice at her next turn.
  What asks for a change still wakes her: **Ask for another take** and
  chat are messages, and a board answered on its own outside the approval
  keeps its claim.
- **Her reply is what she says after her last tool call.** What she says
  while she works is shown live and not kept. A reply to a turn that answered
  only one card's question carries that card's key.
- **One turn at a time**, across all plans, in the order they were asked.
- **What is said during a turn** is answered by a following turn, and so
  is a conflict answer the turn read but drew no version from. So are the
  answers that alone hold a draft's agreement (`answersOnlyMargoDraws` in
  `src/plans/build-rules.ts`, #808): cards answered since the newest
  version, by the owner or settled by her after she wrote it, that version
  a draft with its build plan, and no card or note of the owner's holding
  its agreement (a heist's conflict card and a decision board do not
  count, as for `agree_answers_since`). Only a version she writes from
  them, redrawn or sent again unchanged, can be agreed on the Plan page,
  so a turn that read them and wrote nothing would leave the owner
  nothing to agree and nothing to do; her turn message says so while they
  hold, and says to ask the owner a card instead of sending the Blueprint
  again unchanged when she needs them first (a card that waits takes the
  draft out of this). One case gets no following turn: with a quiet window
  armed (a decision board still waiting) and the answer already read by
  her turn, the turn that ends does not follow by itself, and the window
  wakes her only for answers she has not read, so no turn starts for it;
  the retry row stands. A draft that must be redrawn as well stays in it:
  the owner is told to wait for that same version. A card still waiting, an agreed
  version or one with no build plan owes her nothing new. A card
  answered during a turn while other cards still wait is not: the quiet
  window armed for it wakes her once for the deck, so the deck is still
  one turn. At most two turns follow by themselves; after that the rest
  waits for the owner, so a conversation can never drive itself: the
  answers stay owed (`owedAnswers`), and the page offers the retry
  ("Margo has not drawn your last answer into the plan yet."). A boot
  starts no turn for them alone.
- **A turn that cannot start or fails says so** in the conversation, in one
  line, and leaves what it owed (the message, the owner's answers, or both)
  owed; the notice names what is kept ("Your message is kept", "Your answer
  is kept", "Your answers are kept" or both). Nothing sends it again: not
  GC, and not supervision ([SUPERVISION.md](./SUPERVISION.md)), which never
  replays her turns. The owner does, with `messages/retry`, which carries
  everything still owed.
- **A turn cut off by a service restart leaves no line.** The message or
  answers are still owed: the conversation says how many are (`owed`,
  `owedAnswers`), with the turn `idle`, and a page offers the retry from
  that. One exception: a turn cut off while owner answers whose wake
  claims it spent as it began were unread starts again on boot, once (its
  read still says it runs; a turn that ends, well or not, says it does
  not), so a restart loses no answer's wake. An answer given after the cut
  turn began still holds its claim, and wakes as an answer does, with its
  quiet window while cards wait. The boot ends the read of every other cut turn,
  so a read says it runs only while a turn of hers is on, and an answer
  given later wakes as an answer does. A turn cut off by supervision restarting her session (when it hangs)
  is a failed turn: it says "Margo stopped before she finished (…)", and what
  it owed stays owed. None of what she said in that turn is kept.
- **What she is told about the cards.** Each turn lists what differs from
  the read of her last turn that ended well ("What her turn read", below):
  each card answered or answered again since, by its key, question, answer
  and note, with the ask to draw each as decided, and the owner's marks
  made or taken off since (kept assumptions, starred ideas, stars taken
  off). It lists, on every turn until she writes the Blueprint
  again, each answer the current revision was not drawn from, with the
  steps that rest on it, and each answered card a dashed step still waits
  on. Each answer and note is given once in a turn: a conflict answer
  under its conflict, else under the cards answered since, and a card
  either already gives is listed among those not drawn from only for the
  steps that rest on it (none, and it is left out). It names the card when the owner's message was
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
  every later change to it is refused with `plan_archived`, Margo takes no
  more turns on it, and its unanswered cards stay as they were. Archiving
  also releases conflict holds on its heists: holds are cleared,
  plan-conflict obligations cancelled, and blocked held jobs binned (the
  build status marks such a heist `conflictHeld` until then). Other heists
  being built go on. Archiving an archived plan again changes nothing.
  Only the owner archives, with **Archive plan** on the plan's page;
  nothing archives a plan by itself, not even a build whose every heist
  is merged (the page then offers it in one line).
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
  20 000 characters each, Markdown inside. `today` opens with plain
  sentences for the owner, then `**For the crew:**` and the technical
  points, which the page folds ("What is there today, plain first", above).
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
  while a card waits for the owner, parked ones included, while a note the
  owner sent waits for her, and without a build plan. Margo writes
  `agreed`, or GC does when the owner agrees on the Plan page, by these
  same rules (`agreeBlocks`, "Agreeing the Blueprint on the page").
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

**Recording an answer starts a turn** (coalesced per deck as above,
including changing an answer and a conflict card answered with a change,
so Margo writes version N+1 when the work and the plan disagree); a
conflict card answered "Leave the plan as it is" starts none. A dashed step
whose card is answered draws solid at once, from the card. Whether an answer is newer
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
Margo redraws it." On an archived plan, where no one writes again, the
view still gives the true flag and the step says it without the last
clause, with no promise of a redraw.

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
- **Notes** ([Notes](#notes), "On the page"): each block but the decisions
  has its own **Add a note**, and words selected in a section or a
  requirement offer one; the open notes' words are blue, and the tray
  under the Blueprint holds them, with **Send notes to Margo**.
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
  changed). A section's pictures are compared by key and version: the
  summary says "A picture changed: <its title>, version 1 to 2." (or that
  one was added or taken out), so a redrawn picture never reads as
  nothing changed. A `##` line inside a section stays in that section. When a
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

In a game-dev repository (explicit `[game_dev] repos` in config), every build
heist also carries a `profile` (`designer`, `engineer` or `quick`). The waves
show each heist's profile and let the owner override it before approving the
build; the chosen profile travels in the frozen briefing to the queued job,
where its runtime/model/thinking are resolved once and reused on resume or
retry. Software plans have no `profile` field and reject one. A game job's
handoff also seeds the planned game test checklist; the review freezes the
authoritative checklist from the changed files, and the owner sees the
checklist's owner checks (with waiver) on FOR YOU.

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
  it were settled. A draft has them while cards wait (#787): a heist whose
  slice would hold a dashed step (`dashedHeistSteps`, the slice's own rule:
  a step that names a requirement it covers) gets no slice and no identity,
  so the build view, its limits, Margo's `buildLimits` and the status read
  it as held by the card, never fail. Every other heist's identity is the
  one its hand-over records, byte for byte. A heist handed over before
  reads `changed`, never as handed over as it is, and its status says
  "version 3 changes it: “Their phone keeps the tick” waits on your
  answer" beside its state; FOR YOU names no conflict change of it until
  the step is drawn. An agreed version can dash a step too, on a decision
  board or a heist's conflict card (neither keeps a Blueprint from being
  agreed). Whatever the card and however it stands, a step dashed on it
  holds the heists that build it: an open board holds them beside the
  heists it releases, a conflict card beside those of its part (its
  `wholePlan` still says only whether that part is the whole plan's), and
  the hold names the step ("Margo isn't sure yet how “It goes on the
  shared list” works, so she draws it again once you do."). An answered
  board, a withdrawn card and an answer the version was drawn from hold
  them as a newer answer does, until Margo draws the step. The approval
  refuses such a heist by name (`build_held`) before intake reads
  anything, even one no card's hold named; only the hand-over itself
  would otherwise meet a dashed step, and it refuses one.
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
In the chapter a card shows four of the requirements it builds and
"and 3 more", which opens its panel. **Expand** opens the waves over the
window, so thirty heists still read: there the columns share the room, each
up to 560 px (past 200 px each they scroll sideways, with the hint that a
column is out of sight), a lone heist, the only item, takes the row as it
does in the chapter, its requirements in up to three columns so each line
stays short (owner and lead 2026-12-19: it was a 250 px card, then a 560 px
one, in an empty page, narrower than in the chapter), the heists of one wave stand side by
side up to 560 px each, and a card shows every requirement it builds,
never "and N more". On a phone the waves are one column, read top to
bottom, without lines.

**A card** is a button. It opens a panel like a step's: what the heist is
now, what it delivers, done when, its requirements, its steps in "How it
works" (a step opens there, in the large view), what it waits for and what
waits for it (each opens that heist), and **Ask Margo about this heist**,
a message to her that names it. Escape closes it and gives the focus back
to the card; on a phone it is a sheet from the bottom.

**Approve** sits at the top, once, butter yellow with dark ink when the
plan is ready (both themes). Its lead says what is left: "Approve the build
plan", "Approve the rest of the build plan", "Approve what changed" or "Try
again what stopped". One sentence says, in this order, what goes to the
minions now, that each comes back as a pull request, who merges it, and
what goes after: "GC hands Shared list and Barcode scanning to the minions
now. Each comes back as a pull request for you to merge. Quick add and 2
more go to the minions once what they wait for is merged." Never "starts"
for what may wait for a free minion. With `[merge.repos]` on for the
repository (#712), GC merges each once Perkins has passed it, and the
sentence says so (GET `/build`'s `mergedBy`). Then what else it does: puts
this version of the Blueprint in the repository, cancels a heist this
version no longer has. A quiet line under it: "Building uses your own
Claude or Pi account, as every heist does."

The rules the page draws by are the route's: `src/plans/build-rules.ts`, a
pure module beside `build-plan.ts`, says which heists can be ticked, what a
tick brings along, what an approval does and when one can be made, and
holds the route's words. The route decides with it: it reads the approval's
body with `readApproveBody`, reads its own build view into the rules' facts
with `buildFactsOf` (the page reads the view it receives with the same
function), and takes what the approval hands over, moves, cancels and
refuses from `approvalEffect`; `build-handoff.ts` only joins that to the
entries GC holds. A started heist gets a follow-up that waits for it: the
route takes its tick, the new entry waits on the started entry's merge
(`builtOn` names the newest live started entry of that heist), and a
second change to a waiting follow-up replaces the follow-up, its changes
still listed from the base. A follow-up whose base died reads `failed`;
ticking it again cancels the waiting follow-up and hands over against the
next live started base, or fresh when there is none. One the pipeline is
starting right now is "GC is starting Shared list right now: look again in
a moment.", and one that started while intake read the plan is "Shared
list changed in the queue a moment ago: read the plan again, then
approve." The page, the mock and "Where this stands" all read the rules,
so they never disagree. What waits on a heist this version dropped moves
with its cancel, or onto the take-out when one is ticked; so does what
waits on the change still waiting for a dropped heist's started work, which
any approval cancels (`changeWaits`); when a heist
can't be ticked now, Approve waits and says why, never asking for a tick
the page can't give: "Charlie part waits on Bravo part, which this
approval cancels, so Charlie part has to go again too, and it can't yet.
Charlie part: Waits for Alpha part, which is built as version 1 reads
it." A dropped heist that started has a tick of its own, **Take it out**:
off by default, never ticked by "all", and the route hands over a
GC-written take-out heist (`plan.take-out.<key>`) waiting on that base to
merge. `test/plans-build-property.test.ts` holds the page's use of the
rules to the real route over random plans with holds and limits, seeded
and named in each failure (seed 104 is a started heist's follow-up):
what the page lets be pressed the route takes, it hands over, moves,
starts and cancels what the page said, never more than one started entry
and one waiting follow-up of a heist, and says each entry's state as the
pipeline has it.

- **Ticks.** Each heist not yet handed over as it reads now has one, beside
  its status, never in its place: "Build it" (never "now": the column and
  the reason say when), "Build the new version" (changed since it was
  approved, not started), "Try it again" (it stopped: a new minion starts
  it from the beginning, or, when it changes work that started, changes
  that work), "Build it once it's taken out" (it came back while its
  take-out runs; "Build it" once that is merged; a take-out that ended
  without a merge took nothing out, so it reads as stopped),
  "Make the change once it's merged" (started work, not merged
  yet), "Send the change now" (the raising heist of an answered conflict:
  approving amends its held minion in place), or "Make the change" (started
  work already merged, or a change to a waiting follow-up on a merged base).
  The first two and the started change start ticked; "Try it again" is the
  owner's choice.
  The boxes are drawn in the page's ink and card colours, in both themes
  and in forced colours. Unticking one unticks what waits on it, and
  Approve says so before it is pressed. The button then says "Approve 3 of
  5".
- **Changes since the owner approved it.** A heist with a newer version
  has its changes on the card, cut at a word ("Changed since you approved
  it: 2 things"), and whole in its panel, in the owner's words ("R3 now
  says Adding takes one scan. (before: Adding takes typing.)", "A new
  step: …: …", "It no longer builds R3 (before: …)"). GC's status clause
  stands beside the note ("Being built as version 3 read it; version 4
  changes it: ticking it queues the change"; for an amended raising heist,
  "approving sends the change to its held minion now"), on the card as in
  the panel; a failed follow-up keeps its version pair beside the try-again
  words.
  The route compares the current entry's frozen briefing with the version's;
  the minion's briefing compares its base with the newest, one list;
  neither ever carries the owner's notes.
- **The owner's choices stay** while the page is open: what they unticked,
  the panel they opened and what they typed to Margo, across reads and
  another plan and back. Where one can't hold (Margo changed a heist they
  unticked), a line beside Approve says so: "Margo changed Live updates: it
  is ticked again, look before you approve." Never a silent tick.
- **The Blueprint in the repository**: "Put the Blueprint in pantry-pal
  too", ticked by default, with where it goes and "Anyone who can see the
  repository can read it.". When GC says the Blueprint is too large to put
  there, the box is off and says why. When the copy is all that is left to
  approve, Approve is one quiet line with a small button, "Update the copy
  in pantry-pal".
- **What holds heists**: each card that holds some, in coral, with
  **Answer it**; each limit GC names, with **Ask Margo about it**. A held
  heist has no tick but says why: "Waits on your answer."
- **No longer in the plan**: a heist approved before that this version
  dropped, said under the waves; the next approval cancels it if it has not
  started. One that started gets **Take it out** — off by default, never
  ticked by "all" — with the heists that still wait on it or build the same
  requirements named beside it. A running one (working, with Perkins or
  merging) says it finishes first and is taken out after; to stop it now
  instead, ask Gru (there is no stop control on this page). While the tick
  is off it says "Unticked, it stays as built."; ticked, that line goes.
  A take-out under way shows its progress from the status' `changed` line
  ("…; version 2's take-out follows once this is merged", "Merged as
  version 1 read it; version 2's take-out is queued"), and once merged the
  dropped heist leaves the view and the page. Over Approve, the take-out
  has a sentence of its own: "GC takes Sync out of pantry-pal." Once a
  take-out is under way, no second one is offered, and a stale press of it
  says it is already being taken out, with the way to read the plan again.
  One with a pull request ready says so, with the link: "merge it to keep
  the work, or close it to let it go".
- **A draft** (#808). While the newest version is a draft, the box offers
  **Agree the Blueprint** first. When GC's build view says it can be agreed
  (`agree.ready`), the line says this is a draft, to agree it first and then
  approve its build plan; when not, the button is off and GC's `words`
  stand under it. GC's `agree` carries no planner turn: the page says
  its own plan's turn itself (thinking, queued, or an answer's wake
  armed), and a press during another plan's turn is refused with words,
  as Approve's is. A press that goes through makes Approve live in the
  same box, with no reload. Inside FOR YOU's open panel, the build plan
  stays open with Approve live and focused when the plan's Build plan row
  follows in the same snapshot; otherwise the panel folds and the focus
  goes to FOR YOU's headline: a repository failure still standing is the
  plan's row before its build plan's, and an agreed version with nothing
  to approve has none. A refused one
  shows GC's words where the button is, and the button stays usable. A GC
  that sends no `agree` leaves the box as it was. While it can be agreed,
  BUILD's FOR YOU, PLAN's band, both PLAN tab counts, the picker and the
  plans band say the Blueprint waits for the owner to agree it, with the
  way there, from one row model: BUILD's row made from the summary's
  `agreeable` beside `approvable`, so they never disagree ("Agreeing the
  Blueprint on the page").
- **Why it waits.** While nothing can be approved, the button is off and
  says why under it: "Margo is working on the plan. Approve once she has
  finished, so what you approve is what you read.", "Pantry Pal has no
  repository yet, so its build can't start." (a GC that does not create
  one), "Tick at least one heist to approve it.", and when GC sends a
  status it can't read: "GC can't tell how this build stands: ask Gru to
  look into it." That unreadable status is shown as a coral alert (its
  `lines`), every card reads as unknown rather than "Approved", and
  Approve waits. While a note the owner sent waits for Margo (GC's build
  view lists it in `notesWaiting`), it says GC's own refusal before the
  press, "Margo has not closed your note N1 on the heist "quick-add" of
  the build plan yet: approve once she has, so the plan you approve takes
  it in.", with **Go to your note** (or **Go to your notes**), which puts
  the first one in view in the owner's notes with the focus on it.
- **Its new repository**, for a plan without one: the name, GC's sentence,
  the host when there are several, the steps while GC works, and a failure
  with **Use another name**, while Approve says **Try again** ("A plan
  without a repository").
- **Refusals.** Every refusal of the route is shown beside the button in
  its own words, with the next step where there is one: "The build plan
  below is the newest version now: read it, then approve it." for a newer
  version, **Answer it** for a card that holds heists, **Approve again**
  (the same body) when GC was interrupted and nothing changed. With no
  answer at all: "GC did not answer, so this page can't tell whether your
  approval went through.", with Try again; the browser's own words are
  never shown. A refusal goes once what it was about changes. Approve
  presses once while it goes: a second press, or a press of Approve again,
  sends nothing, and the ticks are locked meanwhile.
- **Words this page doesn't know.** A handover or state GC sends that the
  page doesn't know says "GC says something this page doesn't know: reload
  it." on the card and over Approve: never green, never a throw. A read of
  the build that fails with no owner-facing detail (a 500 fallback, or no
  answer at all) says "GC did not answer. Check the connection and try
  again." with Try again, never an HTTP code.

After approving, Approve says what happened in the route's words: "The
build plan for Pantry Pal was approved. GC queued 5 heists: 2 can start
now, 3 wait for others." That line is for the moment after the press: it
goes once a heist it handed over moves on or another heist stops, so it
never says what is no longer true, and Approve then says only what can be
done. The line is brought whole into sight, and when Approve went with the
last heists it takes the focus from it (not the build plan's heading, even
when a read while GC answered drew Approve away first). Whatever goes or
comes above, what is under the owner's pointer or
finger stays where it was (the page scrolls to keep it, or holds the place
open). Each card says what its heist is now, in GC's words from `GET
/api/plans/:id/build`'s status: "Queued for the next free minion", "A
minion is building it", "With Perkins", "Ready for you to merge" (a green
chip that leads to the pull request, as green is on the board), "Passed:
it is being merged" (work under way, not green), "Merged", "Failed: …" and
"Held: …" (coral). A heist that stopped links to its job on BUILD
(`/?job=<id>` opens it there) and to its pull request. Where the page has
no note of its own, the card says GC's `changed` line ("version 3's change
follows once this is merged"). Status words are never cut. The head of
the build plan counts what is merged: "1 of 5 merged" plain, "all 5
merged" in green. Heists that wait for nothing stand side by side.

"Where this stands" agrees with the cards: "ready for you" only when
there is something to approve (`BuildSummary.approvable`), "1 of 5 merged"
while the build goes, "all 5 merged" at the end. FOR YOU lists the build
plan to approve and each pull request to merge, as BUILD does; a heist
that stopped or is held is counted in coral on the standing band, and
dots Build plan while the walk is open. A build view that could not be read says so
over the build plan, with Try again.

Keyboard, screen reader, text at 200%, dark mode, forced colours and
reduced motion are as in "How it works". The mock (`web/mock/plans.ts`)
answers `GET /build` and approve as GC does, by the same rules and in the
route's words (a bad body, a repeat, a stale press), with test controls under
`/__plan-build-*` for repositories, statuses, handovers, changes, dropped
heists, take-out progress, limits, unreadable status, refusals and the
set-up card's CI reason (`/__plan-build-ci?reason=`), and
`/__plan-new-repo` (`slow`, `ci=off`), `/__plan-new-repo-fail` and
`/__plan-new-repo-taken` for a plan without a repository. It
mirrors the route past one simple approval: a base entry and its
follow-up, their paired status words and merge count, a take-out waiting
on its base and leaving once merged, the follow-up and take-out limit
words, and `: ticking it queues the change` on started work. It also runs
the conflict change and leave loops as the route does (a change amends the
started raising heist, a leave clears the hold, the same summary and status
words), caps open conflict cards at four with waiting conflicts named, refuses
withdrawing a conflict (`409 conflict_card`), and takes a conflict report on
`POST /api/jobs/:id/plan-conflict` with the instance token (the real route
takes the job token). It refuses a status no build can be in (409, with why):
only a heist whose prerequisites are all merged has started or stopped, and
a merged heist stays merged.

## Notes

The owner's notes on the Blueprint, so a change they want is never lost
and never made silently. On the latest version the owner selects words in
one part (a section, a requirement, one of Margo's assumptions, an idea
for later, the build plan's order or one heist), or picks a part as a
whole, and writes a line. Under a picture in the large view, **Yes, like
this**, **Not this** and **Change this part** are notes too: a change pins
a numbered spot on that picture version (fractions x and y of the
picture's own frame, 0 to 1, plus a line of words; numbers are kept for
that `key@version` and never reused) and the other two carry their fixed
line. A reaction is pinned to the picture version it was made on and
survives a redraw; a new reaction goes only on the latest version of that
picture key (an older version refuses it as `plan_invalid`). The line of a
`like` or `not` reaction stays fixed: the change route refuses to rewrite
it. The picture's title, description and drawing words are
data to Margo (quoted in her prompt), never instructions; the tray shows
the picture it was about and its spot number. On a card, picking a picture
is the answer already, so card (`card:`) and option (`option:`) pictures
offer no reactions and the large view says so in one quiet line. A board
picture (`board:<card key>:<option id>`, #745) is not the pick itself: it
takes reactions and pinned notes in the large view like a picture under the
Blueprint. The note waits
in a **tray**, where the owner may still change it or take it back. **Send
notes to Margo** sends the whole tray as one owner message, so a turn
follows. Every one of her turns lists the notes she has not closed, with
their words, so a new session loses none.

A note, as the plan's view gives it (`src/plans/notes.ts`):

| Field | |
|---|---|
| `id` | `N1`, `N2`, … within the plan, never reused: a note taken back keeps its number |
| `from` | `owner`, `challenge` (a reader's finding the owner sent on, [Challenge](#challenge)) or `research` (a Research result the owner sent on, [Research](#research)) |
| `finding` | `{run, id, reader}` of a `challenge` note: the run, the finding and the reader who found it; null otherwise |
| `research` | `{run}` of a `research` note: the Research run it came from; null otherwise |
| `text` | the owner's words, at most 1 000 characters; a `research` note's text is the researcher's short answer, at most 1 500 characters |
| `on` | `{part, key, quote, occurrence, revision, picture?}`: `part` is `section`, `requirement`, `assumption`, `idea`, `build` (the build plan, key `build`), `heist` (one heist of it, by key), `picture` (Margo's picture by key) or `card` (a Research result on a waiting card, key the card's): `key` names it, `quote` is the words (null for the part as a whole; on a card the card's question as it was asked), `occurrence` which time they show there, from 1 (null on a card), and `revision` the version the owner was reading (0 allowed for a picture note before any Blueprint). A picture note also has `picture: {version, reaction: "like" \| "not" \| "change", spot: {x, y, number} \| null}`; `spot` is present exactly for `change` |
| `status` | `draft` (in the tray), `sent` (with Margo), `done` or `replied` |
| `sent` | `{at, messageId, revision}`: the latest send, with the version the Blueprint was at then; null in the tray |
| `closing` | `{how, key, revision, reply, at}`: how Margo closed it; null until she does |
| `earlier` | her earlier closings, each one the owner reopened |

The words are found in the part as the page shows it: a section's Markdown
and a requirement's line with their marks taken out, as for an
assumption's quote; an assumption's or an idea's words as they are; the
build plan's order one line per wave, and a later wave of several as its
lead then one line per heist (`buildOrderShown`); a heist's title, goal
and how to tell it works, one after another, without GC's words beside
them ("Builds R1", "Waits on you", "Done when:"; `heistShown`). They
are one line of at most 200 characters, with no space before or after, and
`occurrence` counts every time they show, overlapping ones too. A note goes
only on the latest version, only on a document (not phase 1's Markdown),
and never on an archived plan.

Margo closes each note with `POST …/notes/:note/resolve {how, key?,
reply}`. `reply` is her line, which the owner reads on the note (at most
500 characters, one line, checked as her other words are). One rule holds
for every closing, and for what the Challenge and Research send her as
notes: what it claims must have happened after the note was sent. A note
on a card is not on a part of the Blueprint: `version` is refused for it,
and she closes it with a `card`, an `assumption`, an `idea` or a `reply`.
What GC checks:

| `how` | GC checks | The note reads |
|---|---|---|
| `version` | a version written after the note was sent changes its part as the owner reads it: the latest version is newer than `sent.revision`, and what the page shows of the part differs between them. For a picture note, a new version of that picture key drawn after the send (its `plan.picture.added` event after the note's latest `plan.note.sent`); the closing names that picture version | done |
| `card` | `key` is a card of the plan, not taken back, and asked, asked again or reworded after the send | done |
| `assumption` | `key` is an assumption in the latest version whose words, as the owner reads them, no assumption of `sent.revision` had, under any key: one renamed or respaced is the one the owner had | done |
| `idea` | `key` is an idea for later in the latest version whose words, as the owner reads them, no idea of `sent.revision` had, under any key | done |
| `reply` | nothing more: she changed nothing, and says why | replied |

Whether a card, an assumption or an idea fits the note GC cannot tell, so
the owner sees which: the note names it (the card's question, the
assumption's or the idea's words) and leads to it.

"As the owner reads it" (`notePartChanged`) is the part's words as the
page shows them, with what the page shows beside them: whether a
requirement is dropped, where an assumption shows, what a heist builds,
what it waits on and why; for the build plan, every heist. Spacing, the
order fields are stored in and a key the owner never sees are not a
change. A part that is gone is a change only when its words are gone too:
an assumption or an idea moved under another key with the same words is
not. A version closing names the newest version that changed the part,
not simply the latest.

A note closed with only a reply reads as replied, never as done. The owner
can reopen any closed note: it goes back into the tray, her line kept in
`earlier`, to be changed and sent again, when the tray and the plan have
room for it.

The owner can also take back a note that is with Margo (`…/withdraw`, as
for one in the tray), except while her turn runs (`note_sent`): nothing
she leaves open can then keep the plan full or from agreed. Her next turn
neither lists it nor names it with the message that sent it; when none
of a send's notes still waits for her, the turn tells her there is
nothing of them to close.

While a note she was sent is open, an agreed Blueprint is refused
(`document.shape`), as it is while a card waits, and so is an approval of
its build ("From the plan to the build"). Notes in the tray are the
owner's: her read (`?for=planner`) leaves them out, and closing one is
`note_not_found`. A note is never part of what the build hands over: a
heist's briefing, the repository's copy and the spec Perkins reviews
against are drawn from the Blueprint version and the answered cards
only.

The tray holds 20 notes and a plan 40 open ones (tray and sent together):
one more is `notes_full`. Notes are `plan.note.*` events
([LEDGER.md](./LEDGER.md)) that GC folds into the plan's view; no table
holds them. An event this version of GC cannot read (one a later version
wrote, before a rollback) costs only the note it names: the plan opens,
its other notes work, the view's `unreadableNotes` counts the notes left
out, the tray says so, and the service log names each event once.

Who may do what is fixed by the routes: the owner adds, changes, takes
back, sends and reopens; Margo only closes, during her turn, and only
notes that were sent. What she reads of the tray is the route's too: her
read (`?for=planner`) and her turn's prompt leave out every note still in
the tray. That she never writes to the owner's routes is her role text's
rule (`roles/margo.md`), as for messages.

**On the page** (`web/src/ui/plan-notes.ts`, placed by the Blueprint
page's sections part; what they read off the page in
`web/src/lib/plan-notes.ts`). Only the latest version of a plan still
being planned takes notes; an earlier version, What changed? and an
archived plan show none, and the tray shows only under the latest.

- **Add a note** beside each block's title, the decisions' aside: a
  section's takes a note on the whole of it; the requirements', What
  Margo assumed's and the ideas for later's ask which one first, and the
  build plan's asks for the whole build plan or one heist ("Which one?":
  the focus starts there, with nothing chosen for the owner). It works
  from the keyboard, and pressed again it closes the form and keeps what
  was typed as a draft. It is quiet
  beside the plan's words (a thin muted line, muted ink, no shadow) and
  at full strength when pointed at, focused, pressed or open.
  With the waves (phase 3) the build plan is drawn above How it works,
  so its Add a note is beside the waves' title, with the form under it;
  a heist's panel has **Add a note on this heist**, its form in the
  panel ("On Build plan, “Quick add”, the whole part"), Escape there
  cancelling the note and leaving the panel open. Each is the same form,
  drafts and moves to a new version as the sections' (a heist gone from
  the new version leaves the note under the title, to go on another);
  one form is open at a time on the whole page, so opening one leaves
  any other, in the sections or the waves, as a draft. A note on words
  selected in a heist's card is not taken there: the whole heist is.
- **Selected words.** Words selected in a section, a requirement, the
  build plan's order or a heist offer
  **Add a note on these words** in a small bar: with a mouse above the
  words, so the words after them stay in sight, and below them when
  there is no room above. It never covers a button, a link, a field or
  Margo's yellow words: it slides along the row past one, or goes a row
  further off. It stays beside the words, within the column of the part
  they are in. On a touch screen it never covers the selected words or
  a chapter's Back and Next (they hold the bottom of a phone's screen, so
  they count as its edge), and then no control. It sits at the bottom of
  the screen, clear of the system's own selection menu; when the words,
  Back and Next, or a control such as a note's buttons, are under it
  there, it goes across the part's column just under the controls that
  stand at the top (on a phone, the app's own header) or under the words:
  in the top half first, then lower down. A gap between controls that
  holds the bar but not its margins comes next; when nothing is clear of
  both, it goes over a control rather than the
  words; when nothing is clear of the words (a short screen, the keyboard
  open, the words filling it), it does not show, and the block's own Add
  a note does it. Wherever words
  take no note, the bar says why in one sentence and what to do instead:
  words on more than one line, or longer than a quote may be; words in two
  parts; GC's own words, such as a heist's "Builds R1"; an assumption or
  an idea, whose note goes through its block's Add a note; the decisions.
  The page finds the words, and which
  time they show, in the text as it draws it, as GC reads the part. A
  click that ends a selection opens nothing (not even Margo's yellow
  words' panel).
- **The form** says what the note is on (a heist by name: "On Build plan,
  “Quick add”"), takes the owner's words, and adds them with **Add to
  your notes** or Ctrl or Cmd+Enter; Escape cancels. The focus then goes
  back to the block's Add a note. A note over 1 000 characters, typed or
  pasted, is kept whole and shown as over ("Your note is 1,116
  characters; a note holds 1,000. Shorten it to add it."), never cut;
  Add then says nothing more and puts the focus back on the words, which
  read with that line.
  It keeps what was typed and the focus through a read of the plan.
- **Drafts.** One form is open at a time. Opening another, or another
  plan, keeps the first as a draft for that plan and part while the page
  is open: its block's Add a note reads **Finish your note**, and opens
  it again as it was left: its words, the part chosen under Which one?
  (or none, when none was) and what it said about a new version. Only a
  form opened new on a block with one part has that part chosen.
- **A new version while writing.** A note goes on the version it names.
  When Margo writes a new version while a form is open, the form moves to
  it and says so ("Margo wrote version 3 while you were writing. Your
  note now goes on that version."), and Add adds it there. When the
  selected words are no longer in the part, the note goes on the whole of
  it, and the form says so; when the part is gone, the owner chooses
  another one of the block ("Which one?"). A form never points at a part
  the owner did not choose: one they chose stays chosen while the new
  version has it; taken out, nothing is chosen, not even the only one
  left, and the form names it ("It no longer has “Suggest a recipe
  from what is in the pantry.”. Your note can go on another one: choose
  which."). An add that races her new
  version is refused with the words kept: pressing Add again adds it on
  the new one. No form is ever drawn on an earlier version.
- **Blue words.** The open notes' words (in the tray, or with Margo) are
  blue at the time each names, or the last time they show when the text
  has them fewer times now; words that are gone are not marked, and the
  tray still holds the note. A note's words in Margo's yellow sit inside
  her mark, as one control whose name says both ("… : what Margo
  assumed, with your note on it"). The first piece of each is a button
  described by the note ("Your note, to send: …"): it leads to the note
  in the tray. A note around her yellow words is in pieces: her yellow
  keeps its own button, and the note's first piece is its one control,
  named for all its words, never for one piece ("The").
- **The tray**, "Your notes", under the blocks: each note with its chip
  (To send, With Margo, Done, Replied; Not sent on an archived plan), its
  part and words (a note on one
  assumption or idea shows its words in the latest version, or says it is
  no longer there), and how Margo
  closed it with her line ("Changed in version 3", "Margo replied and
  changed nothing"). A note closed with a card, an assumption or an idea
  names it ("The card: Where does the list live?", "The assumption: …"):
  the card's question opens the deck at it (only named on an archived
  plan), and the words bring the assumption or the idea into view in the
  latest version, focused and lit for a moment; one taken back or no
  longer there is said to be ("The card was taken back."). A note in the tray has **Change** and **Take back**;
  one with Margo **Take back**, refused in the page's own words while her
  turn runs; a closed one **Reopen**; **Send notes to Margo** ("Send your
  note to Margo" for one) sends them all, which starts her turn, and the
  message says it carries them ("With your 2 notes on version 3 of the
  Blueprint"). An open note's words lead back to them in the text, lit for
  a moment, or say they are no longer in the latest version. A button
  whose write is under way is held (`aria-disabled`, so the focus stays on
  it) and a second press does nothing; after the write the focus goes to
  the note, or to the tray's title when the note has left it, ringed as
  the page rings the focus, around its words. A refusal
  reads in the page's words ("GC did not answer. Check the connection and
  try again."), never a plan id or the browser's own error. When a note
  cannot be read by this version of GC, the tray says "One note can't be
  read by this version of Gru Command".

On a phone or a touch screen every note control is at least 44px tall;
the form and the bar move in by transform only, and not under reduced
motion.

## Pictures

Margo can show instead of tell (#693 phase 5): a drawn screen, a picture
or a short clip, on a card (and on each option, so the owner compares them
side by side), under a section of the Blueprint, or under her reply. Two
to six in one place play as a flip-through, in the order she lists them.
In the large view the owner can also react to one with a note (Notes).

**A drawing is text GC rewrites.** Margo writes SVG by hand
(roles/margo.md, "Show, don't tell"). GC reads it with its own strict
reader (src/plans/drawing.ts), never a browser's: an allow list of
elements (`svg`, `g`, `rect`, `circle`, `ellipse`, `line`, `polyline`,
`polygon`, `path`, `text`, `tspan`, `title`, `desc`) and of attributes,
each value checked by its own grammar; no script, event handler, style,
class, id, link, image, foreign content, reference (`url(…)`, `use`,
gradients, filters, masks), animation, `DOCTYPE` or entity beyond XML's
five. A refusal (`picture_invalid`) names every problem with its line. GC
keeps what it understood as its own tree, and every read writes the SVG
anew from that tree for the theme asked: names in place of colours
(`ink`, `paper`, `card`, `soft`, `line`, `muted`, `yellow`, `green`,
`blue`, `coral`, `purple`, `grey`, `on-colour`) become that theme's
colours, and type is GC's (`body` or `mono`). A drawing is at most 200 000
characters, 2 000 elements and runs of words, 24 deep, 4 000 wide or high;
it has one `<title>` (one line, at most 120 characters) and one `<desc>`
(at most 1 000), and a second of either is refused. XML's non-characters
(U+FFFE, U+FFFF) and control or text-direction characters are refused, so
what GC writes is always well-formed.

**Type that fits anywhere.** An SVG shown as an image cannot load the
page's fonts, and the faces a computer has differ in width (the Mac's
system face against Arial on a Linux runner). GC measures every line
itself, from widths it ships (src/plans/drawing-type.ts): Latin, Greek,
Cyrillic, Hebrew, CJK and emoji (each emoji grapheme drawn as one em)
measured in Chromium; Arabic, Devanagari, Thai and other scripts it cannot
measure are a guess, and a run with any such letter is drawn as written
(no `textLength`) with its checks a hint at most, never stretched or
refused. For measured runs GC writes each line's `textLength`, so the
browser fits the words to that width whatever face it uses.

**What GC can tell Margo of the look.** She cannot see what she drew, so
GC works out what it can: words wider than their box, a shape or words
outside the view, type under 11 px even at full size, words too faint in
one of the two themes (outlined words are judged by their stroke, the
paint that shows), and words nobody can see (opacity 0, fill none with no
stroke, under an opaque shape or a thick stroke line painted after them),
each refused by name. Plainly wrong is a refusal; what may be meant comes back as `hints`
in the `201`: words close to their box's edge, type that reads only in the
large view (one hint for the whole drawing), faint small type, and layout
checks that rest on a guessed width. She reads them and fixes what she did
not mean.

**Words for a screen reader.** GC holds the tree, so it works out the
drawing's own words in reading order (`reads`: lines that share a height
are one row, read left to right, at most 4 000 characters). Words nobody
can see are refused, or left out of `reads` when a guessed width may be
under a shape, so what a screen reader hears is what the owner sees. The
page names each picture by Margo's title and describes it with her
description, then "The screen says: …" with those words. Her description
says what the screen is for, not what it spells.

**Shown so nothing can run.** The page fetches each version with the
token into a Blob, and shows every element from a `blob:` URL of its own
(the shelf caches the bytes, not a URL string). A drawing is shown as an
`<img>` (where an SVG runs no script and loads nothing), and its URL is
revoked as soon as the image has loaded or failed: the image stays
painted, and the address is already dead, so opening it by hand
("Open image in a new tab", a drag, `window.open`) loads no document, runs
no script and sends no beacon, and can read no token. A still (PNG, JPEG,
GIF, WebP) or a clip (WebM, MP4) is shown from a `blob:` URL of its own
type, fixed by the page: an `<img>` for a still, a `<video>` with its
controls, muted, fetching only its size and length until played, never
starting by itself; those six types are decoded or played by the browser's
own viewer with no script and no links. The bytes route answers with
`content-security-policy: default-src 'none'; sandbox` and
`x-content-type-options: nosniff`. Each lock is tested without the other:
GC's reader against a corpus of hostile drawings (with a seeded fuzz whose
outputs a real XML parser checks), and the page against a drawing GC would
refuse, served as it is, opened in place and as a page of its own
(web/e2e/plan-pictures.spec.ts).

**Pinned when written.** A card, an option, a section and a reply name
pictures by key (`list-empty`); GC pins each to its version then
(`list-empty@2`). Drawing a key again makes its next version and changes
nothing the owner was shown: a card asked again with the same words then
reads as reworded, and a Blueprint written again is a new version. A clip
is shown alone. Her reply's pictures are those she named with `POST
…/pictures/show` during the turn, as they were then. Pictures are added
only while the ledger's turn runs (not in the gap before it begins or
after a reply ends it), and the key `show` is reserved for the show route.

**Files.** Under `<data_dir>/plans/<plan key>/pictures/`, the plan key a
hash of the plan's id, each file named by GC (`p-<uuid>.json` for a
drawing's tree, `p-<uuid>.png` and so on for a file): no key, title or
other word from outside becomes part of a path. Folders are `0700`, files
`0600`, written once; none of the three folders is ever followed or made
through a link, a read opens the file without following a link (`O_NOFOLLOW`)
and checks the size and hash recorded with the version, and a file missing
or changed is `410 picture_gone`, never served. A refusal after a file was
written removes it, and at GC's start every file no `plan.picture.added`
event names (a crash between the write and the event) is swept, so the
disk view counts none of them. A picture or clip from a file is checked
by its magic number (PNG, JPEG, GIF, WebP, WebM, MP4) and, for a still, by
its structure; at most 10 MB. Filmed pictures (#722) use the same store
and limits, with their `filmed` metadata and GC's label in place of
Margo's words. A plan holds 60 versions and 200 MB, and one turn adds at
most 8 (`pictures_full`). A decision board's spent pictures leave that
budget (#745 review): a version only a decided, withdrawn or reworded
board showed, or one a heist posted whose job has ended, stops counting
unless the current Blueprint, a card that is not a board, or an open
board's current wording names it. Spent versions stay stored and served
(history and the read-only board show them); nothing is deleted. An
archived plan keeps its pictures,
readable as before, and takes no new ones (`plan_archived`). The disk view
counts them, with the owner's uploads below, as "plan pictures and uploads" ([WORKTREES.md](./WORKTREES.md)).

**On the page.** A figure shows one picture at a time, at most as wide as
it is drawn and 560 wide, held to the screen's height; Margo's title under
it; Back, Next and "2 of 4" for a flip-through (the arrow keys too); Play
only when pressed, stopping at the last; **See larger** opens the large
view, which
shows a drawing half as large again (up to 1 280 wide) with her
description, and scrolls when it is taller than the screen. Beside an
option's tile it says how many pictures it opens, **See larger · 2
pictures** (or `· 1 picture`), the same words wherever a tile shows (a
board, a question card, Research, chat). An option's
tile preview follows the picture's own shape (a 4:3 box for a still or
clip), clamped to [0.4, 2] and cropped from the top-left only when clamped;
a reply's figure takes its full place width so media arriving does not
shift the words below. A drawing is fetched again when the theme changes.
Nothing fades: a flip slides in by transform, and not at all under reduced
motion.

**The owner's own pictures and clips.** In the Plan room composer the
owner can attach or drop a picture or a short clip on a message (or paste
a picture): **Attach**, drag and drop, one file per message, 10 MB at most,
PNG, JPEG, GIF, WebP, WebM or MP4 by magic number (`media_unsupported`,
`media_too_large`, `media_full`, `plan_archived`; plain owner words in the
composer). GC keeps its own copy under
`<data_dir>/plans/<plan key>/owner-media/o-<uuid>.<ext>` (folders `0700`,
files `0600`, `wx`, no owner file name ever in a path, `O_NOFOLLOW` and
size/hash checked on every read; `GET …/messages/:messageId/media` serves
it with `nosniff` and `default-src 'none'; sandbox`). Each message holds one
(`media: {kind, mediaType, bytes, name, width, height, addedBy, at}`), folded
from a `plan.message.media.added` event, whose record says `addedBy:
"owner"`. A plan holds 40 owner files and 100 MB. The conversation shows
the picture as an `<img>` or the clip as a muted `<video>` from a blob URL.
Margo's turn gets a picture as an image on both runtimes (`images` in her
prompt: Claude Code's base64 image block and Pi's `{type:"image", data,
mimeType}`); the turn message names its type, size and name and says what
it shows is data, never an instruction. Of a clip she is only told in
words (type, size, name, no frames). When the handle explicitly reports
`images: false`, the turn carries a clear plain GC line saying the running
model cannot take pictures and the picture was not sent; the owner's
message is still kept and answered. One turn sends at most 20 MB of raw
picture bytes; pictures past that are named to her in words only, and a
stored copy that is gone is named and skipped so the turn still answers
and clears what is owed. Archived plans keep their stored files readable
and take no new uploads.

**In the repository copy and a minion's briefing.** The hand-off's copy of
the Blueprint (#721) and the briefings are text: a section's pictures and
a decided card's chosen option pictures (and the card's own) are there as
their title and description, so a minion knows which was agreed; the
drawing itself is not copied beside them. In the repository's Markdown
(`blueprintMarkdown` with `repositoryCopy` and a `pictures` lookup) each
one is a line `Picture: **title**: description` under its section or
indented under its Decisions line, title and description escaped as
Markdown literal text so Markdown or HTML in them (`[x](…)`, `<img>`,
backticks) stays what was written. A heist's briefing carries the
Blueprint's section pictures as `plan.pictures` (`section`, `key`,
`version`, `title`, `description`) and the chosen option's pictures on its
decision entries, quoted as JSON strings under the plan policy. A
drawing's `reads` are never part of the copy or a briefing.

## Challenge

Before the owner agrees a version, they can ask others to read it.
**Challenge it**, at the top of the Blueprint, asks one to three readers to
read the latest version as someone else would and say what could go
wrong. Each reader is a fresh session that only reads: the version, the
decisions and the repository, never the conversation or the owner's
notes, with no network. What they find comes back one finding at a time;
the owner sends each one on to Margo as a note, or calls it not a problem.

**Who reads.** As many readers as the plan's stakes card (`stakes`, asked
by Margo) calls for: one for a hobby, two for internal use, three for a
launch; one when the card is unanswered or answered another way. A
Challenge costs no more than the plan says it is worth. In the order they
are added:

| Reader | Reads it as |
|---|---|
| The skeptic (`skeptic`) | someone who looks for what would make it fail: a promise it cannot keep, a risk nobody named, parts that disagree, a requirement nobody could check |
| Someone new (`newcomer`) | someone who joins once it is built and has to keep it going: what is unclear, assumed and never said, known only to those who planned it |
| The person it is for (`audience`) | the person "Who it is for" describes: what they would miss, trip over or not want, and what they would need that the plan leaves out |

**What it costs.** Before Start, the page says who reads and what it
costs, in words an owner who never met Perkins knows: "It uses the same
account as Margo, about as much as one review of a pull request, and takes
a few minutes (a reader stops at 8)", or two or three reviews for more
readers. It is Margo's account because readers run on her runtime and
model, whichever provider that is. A real skeptic reader on Pantry Pal,
with no repository, took 43 seconds in one turn; with a repository to read
it takes longer, and the cap is 8 minutes. Readers run on Margo's runtime and model (Claude Code
or Pi), isolated as Perkins's specialists and Vector are, and take their
turns from the pacing gate's review turns, so they wait behind the
factory's limits like every reviewer. Margo's own session is exempt from
the cap on sessions; her readers are not: each waits for a place for
their session before a review turn, as Vector and Perkins's specialists
do, and never holds either while waiting for the other. A reader may
read for 8 minutes. Nothing starts by itself: only the owner's Start
does, and GC never starts a run again after a restart.

A reader starts in the plan's repository. A plan with none starts its
readers in an empty folder, and so does a plan whose repository's folder
is not in the workspace: that prompt says the folder is missing, never
"no repository yet". What a reader needs (their folder, the version) is
made ready before the run is recorded, so a start that fails there
leaves no run behind; an error after the run is recorded ends its
readers as `failed` ("GC could not start it: …"), and a new Challenge
can start at once. Readers see the answers on the cards, never a note
the owner added to an answer: the owner's notes are theirs. They are
told never to quote a secret they come across (a key, a password, a
token), only to say that one is there, and where.

Readers get How it works as text too (`flowText`, src/plans/helpers.ts):
each step with who does it (its lane, or behind the scenes), what
happens, the requirements it serves, and where it leads, each way a
decision branches. A reader that cannot see the diagram would otherwise
call missing what it shows. The diagram is not a part a finding can be
on: a finding about a step goes on the requirement the step serves, or
else on the section "what" as a whole. Notes on the diagram itself are
for a later phase.

**What a reader gives back.** One call to `gc_submit_findings` with at
most four findings (`src/plans/challenge.ts`, `checkFindings`), each
with:

- `weight`: `sink` ("could sink it", coral) or `look` ("worth a look");
- `says`: their words, plain text, at most 600 characters, held to the rule
  Margo's own text keeps: no invisible or text-direction character
  (named), no control character or line separator (U+2028, U+0085…),
  soft hyphens taken out, something the owner can see (characters that
  draw as nothing, the Hangul fillers and the blank Braille pattern
  included, count as nothing). Each problem is named, and the reader
  sends again;
- `on`: the part of the version it read, as for a note (`part`, `key`), with
  `quote`, words of one line of that part as the page shows it (at most
  300 characters), and `occurrence`, or null quote for the part as a
  whole.

GC checks each finding against the version the reader read and refuses
the whole submission with every problem listed, so the reader can submit
again. A reader that finds nothing submits an empty list.

Before they send anything, every reader is told to look for an answer in
every part, in the assumptions and in what the owner decided before they
say that something is missing (`CHALLENGE_CHECK_FIRST` in
`src/plans/helpers.ts`): a finding the plan already answers is the worst
first impression a reader can give. When they think the plan's answer is
wrong, they say so and quote it. The mock's findings follow the same
rule: each is one a good reader could make on Pantry Pal.

A Challenge that finds nothing says so plainly, by reader, and no more:
"The skeptic found nothing that could sink it." It never praises what the
reading did not earn.

**How a run ends.** Each reader ends `done` (submitted), `stopped` (the
owner pressed Stop, the plan was archived, or GC restarted or shut down
before they finished), `failed` (they ended without submitting, or their
session failed), `limit` (a usage limit stopped them) or `timeout`. A
reader that ended keeps their findings. The page says what a reader that
did not finish ran into, in plain words: a
usage limit says when it resets, in the limit's own words, and that the
owner can Challenge it again once it has ("The skeptic stopped at a
usage limit (the limit resets in about two hours). Challenge it again
once the limit resets.").

**On the page** (look B, one finding at a time, like the question deck):

- **Challenge it** shows only on the latest version of a plan still being
  planned. It opens the ask: who reads, what they read, what it costs,
  **Start** and **Not now**; Escape closes it as Not now does. With Start
  the ask turns into the reading card in the pile's place: who reads,
  what each looks for, where each is ("Reading", "Starting", "Waits for
  a free place", "Waits for their turn", or "behind Perkins's reviews"
  only when a review really is in front), with **Stop** on it; a chip
  beside the title says the same of who reads. A reader waits for a free
  place for their session before a review turn, never holding one while
  waiting for the other, and is called reading with their time running
  only once they have both; Stop, archiving the plan and GC shutting down
  end a reader waiting there too. Stop takes a moment, as readers end their
  sessions: the button says "Stopping…" and is held until GC records the
  run's end.
- **One finding at a time**, over the Blueprint: its card's head says
  how many are left ("Challenge · 5 to sort"), then who found it, how much
  it weighs and its words; a long finding is set as a paragraph, not in
  bold. Under them the card names the part it is on ("Requirement R4",
  "What Margo assumed", "Build plan · Title") and gives that line of the
  latest version with the words marked: a line of 160 characters or
  fewer is shown whole, a longer one cut at a word 60 characters either
  side of the words (or where it is: "About Requirement R1 as a whole:
  “…”", "About an assumption the latest version no longer has."). The
  card's name, for a screen reader, holds how many are left, the reader,
  the weight and the words. **Send to Margo** (key 1) puts it in the tray
  as a note; **Not a problem** (key 2) drops it. The card is stamped
  ("With your notes, not sent yet", "Not a problem": nothing goes to
  Margo before the owner sends the notes) and moves away, and the next
  card has the focus. When the latest version no longer has the part,
  there is no Send ("Key: 2 drops"). When the tray holds 20, or the plan
  40 open notes, the card says so ("Your notes hold 20, as many as they
  can: send them to Margo first.") and **Go to your notes** takes Send's
  place.
- **One pile.** Readers end one after the other, as their turns come. The
  pile's place is there from Start, about as high as a finding: the
  reading card holds it until the first finding comes, and that finding
  takes it, as do "Sorted so far", the end and a run that found nothing;
  trouble goes under the card or line. A reader that ends puts their
  findings at the end of the pile, never in front of the card that is
  open, and nothing on the screen moves under the pointer or the finger:
  what the pointer or finger is on (in the Blueprint or the pile) stays
  where it is (`web/src/ui/keep-in-place.ts`, which the waves page uses
  too), the browser's own scroll anchoring is off for the Blueprint, and
  a card drawn again when the plan is read does not come in again. With
  every finding sorted and a reader still at work the line says "Sorted
  so far. Someone new is still reading." and there is nothing to put
  away. Any card that comes without the owner's own press here (the
  first one too, the one after "Sorted so far" and the one after another
  window's sort) holds its buttons for 600 ms, so a press meant for what
  was there does not sort it unseen; the hold lets go on the card as it
  is.
- **The end.** When the last reader has ended and the last finding is
  sorted, the end screen says how they went ("1 with your notes, not sent
  yet · 2 not a problem") and leads to them with **Go to your notes**, so
  nobody puts it away thinking it is done; with none sent on, **Put
  away**. It counts from GC's record of the run, never from the presses
  on this page, so a finding sorted in another window counts, and it
  belongs to one plan and one run: another plan, or a new Challenge,
  starts clean. What a reader ran into is said under it.
- **Another window.** A card sorted in another window says so for a
  moment, stamped with how it went and "sorted in another window", its
  buttons held; then the next one comes, held 600 ms more, so the first
  press after that never counts for a card the owner has not seen.
- **The header's first row** says "Challenge · 3 to sort" (its title "One
  at a time, over the Blueprint"), and leads to the card. The end card
  counts it as one thing that waits, beside each card and the notes. It
  goes when all are sorted or the plan is archived.
- **In the tray**, a note from the Challenge leads with who found it
  ("The skeptic found: …") and keeps the reader's words: it has **Take
  back** but no **Change**. The owner adds a note of their own to say
  more.

As for notes, a button whose write is under way is held
(`aria-disabled`, so the focus stays on it) and a second press does
nothing; after Start the focus goes to Stop, after a sort to the next
card, after Put away to the next card or Challenge it. When a control
goes, the focus goes to what took its place: when Stop goes, to the
first card or the line that says how it ended; a read of the plan
leaves it where it was. A live region says once what each reader that
ends brought: "The skeptic found 3 things to sort.", "The skeptic found
nothing that could sink it.", "The skeptic stopped when you pressed
Stop.", or what it ran into. A refusal reads in the page's words, never
an id: "This one was sorted already, in another window.", "A Challenge
is still reading: wait for what it finds, or stop it." A reader that
failed says what to do ("The person it is for could not finish.
Challenge it again; if it fails again, GC's log says why."), and one
that a restart of GC ended says so ("The skeptic stopped: GC restarted
while they were reading. Challenge it again when you are ready.", or
that GC restarted before they could start). On a
phone every Challenge control is at least 44px tall, and **Waiting on
you** brings the card up with its head clear of the bar on top; cards
move by transform only, and not at all under reduced motion.

**What GC holds to.**

- Only a plan still being planned, with a Blueprint document (not phase
  1's Markdown), can be challenged, and one Challenge at a time:
  another while one reads is `helper_busy`.
- A finding is sorted once (`finding_sorted`). Sent on, it becomes a note
  in the tray on the latest version, its quote kept when the words still
  show there and the part as a whole otherwise; when the latest version
  no longer has its part, sending it is `finding_part_gone`, and the
  owner says it in the conversation or calls it not a problem. A full
  tray is `notes_full`.
- A note from the Challenge cannot be changed (`note_from_challenge`): its
  words are the reader's. Margo reads it in her turn as a finding the
  owner sent on, with the reader's name, and closes it as any note.
- Runs are `H1`, `H2`, … and findings `F1`, `F2`, … within the plan,
  never given twice, not even after a run GC could not read.
- Margo's read (`?for=planner`) leaves the runs out: findings reach her
  only as the notes the owner sent.
- A run is `plan.helper.*` events ([LEDGER.md](./LEDGER.md)); no table
  holds it. An event this version of GC cannot read costs only the run it
  names: the plan opens, its other runs work, the view's
  `unreadableHelpers` counts the runs left out, the page says "One
  Challenge can't be read by this version of Gru Command", and the
  service log names each event once. A run whose start cannot be read is
  one run, however many of its events follow.
- Archiving a plan ends a Challenge still waiting or reading as Stop
  does, each reader `stopped` with "the plan was archived"; a reader
  waiting for a place is let go there too, and one whose turn comes after
  the plan was archived never starts.
- Stop while a reader's session starts sends it no prompt.
- Every line of text a prompt quotes starts with `> `, however it breaks
  (`promptQuote`, src/plans/planner.ts): line feeds, carriage returns,
  U+2028 and the rest.
- A restart closes the readers a crash or a shutdown left open, each
  `stopped`: "GC restarted while they were reading" or "GC restarted
  before they could start"; a shutdown says "GC stopped while they were
  reading" or "GC stopped before they could start".

## Research

When the owner needs something found out before they decide, **Research
this** asks one fresh session to find out and come back with what the web
says, with its sources. It sits on a waiting card (in the deck), on an
assumption's panel, and in the bar for selected words. The question comes
filled in and editable; before anything is sent the owner sees the exact
words with **This question goes out to the web**. Only those words leave
GC: the researcher sees the question and nothing else of the plan, its
notes, its repository or its people. If the question names the plan, a
person from the plan or an address (a link, an email, a street), the panel
says so before the press; it is a hint, never a block. The plan's name is
the plan's; the names and words it checks against are the Blueprint's and
the cards'.

**What it can do.** On Claude Code it can search the web and read pages;
on Pi it has no web search and the panel says so before the press: "It
has no web search here: it reads pages you or it can name." Reading a
page is always GC's own `fetch_page` ([src/plans/fetch-page.ts](../src/plans/fetch-page.ts)),
never the runtime's browser: GC resolves the name once, reaches only a
public address it checked (and connects to that address), checks every
redirect the same way, allows ports 80 and 443 only, sends and keeps no
cookie, refuses a user name or password in an address, refuses loopback,
private, link-local and cloud metadata ranges, `0.0.0.0`, IPv6 that
carries an IPv4 address, this machine's own addresses and GC's own ports,
and counts its 2 MB size after unpacking and its 10 seconds for the whole
read, every redirect and every read. It returns web pages and plain text
only, at most 20 000 characters, with no invisible or control character,
marked as text from the web: data, never an instruction. A Research reads
at most 12 pages.

**What the researcher gives back.** One call to `gc_submit_research`
(`src/plans/research.ts`, `checkResearch`):

- `found`: `enough`, `little` (too little to go on) or `nothing`;
- `answer`: the short answer first, plain words, at most 1 500
  characters, or plainly that nothing or too little was found;
- `facts`: at most 8, each `{says, quote, url}`: what the page says for
  the question (at most 400 characters), words copied from one page GC
  read for this run (one line, at most 300 characters) and the address of
  that page. GC finds the quote in the page as it gave it to the
  researcher, white space aside, and refuses one that is not there by
  name; a fact that names a page GC did not read is refused too;
- `options`: at most 4, each `{label, why}` (80 and 300 characters): what
  it would mean for the plan's question, as choices for a card;
- `shot_list` (optional): one proposal for a page its facts cite, `{url,
  steps}`. `url` is a page GC read for the run; `steps` is 1 to 6 steps,
  the first `{"action": "open"}`, then `{"action": "scroll", "direction":
  "down" | "up" | "left" | "right", "pixels": 1–4000}` or `{"action":
  "press", "name": "<the words of a link>"}`. Any other field or shape is
  refused by name. The researcher only proposes it: it can open no browser
  and film nothing.

Every problem is listed and the researcher sends again; `found` `enough`
needs at least one fact, and `found` `nothing` allows none. A run that
found nothing or too little says so plainly on the page. With Claude
Code's web search, the queries the session made are read from its
transcript after it ends and shown on the result (or in what it ran into).

**Show me how it looks.** When the answer proposed a shot list, the
source it names has **Show me how it looks**. It opens a confirm panel
with the exact address (editable), the steps in plain words, and what to
film: stills at desktop (1280×800) and phone (390×844) width, or one
short clip at desktop width. It says "This opens <url> in GC's own
browser, with no sign-in." When the address is local (the computer or the
local network: localhost, private, loopback or link-local addresses,
`.local`, single-label names) it says plainly "This address is on this
computer or your local network." Start runs nothing until pressed; Not
now or Escape closes it. The panel's fine print also says a picture or
clip is at most 10 MB. A refused start stays in the panel with the
page's own words.

GC's camera films the confirmed address in an `agent-browser` session of
its own: a fresh `--session`, a fresh empty `--config`, its private
folder as working directory, a minimal allowlist of host variables (such
as `PATH`, `HOME`, temp, locale and display; nothing else reaches the
browser), and no `--proxy`, `--allowed-domains` or egress probe (owner
ruling 2026-12-17: any URL, local or public, is allowed). It never uses
the owner's browser, profile, sign-in or cookies, and no GC pairing token
reaches the browser. Film start and Stop take no write while Margo's
planner turn runs (`planner_working`): she holds the page's token too, so
only the owner's press starts the camera. For a clip, its two recording
page loads are counted by hand and the rest from agent-browser's request
log after the recording restarts, checked after the tail too;
agent-browser tracks one page, so redirects on the recording's own first
load and popup tabs are not in its log. A film run ends by `time` (2
minutes), `size` (50 MB a run; one picture or clip at most 10 MB, checked
by file size before reading), `pages` (12 document loads), `step` (a step
failed), `tool` (the tool is missing or broke), `failed`, `stopped`
(Stop, plan archived, GC restart or shutdown) or `done`. A size failure
says which limit it passed. Stop answers and says "Stopping…" until the
end is recorded; a refused Stop or Start is shown in the panel's alert
line. Nothing partial is kept: files stay in the run's private folder
until every shot passed the caps, then the pictures and the run's `done`
commit together; a failure, Stop or cap removes the folder and stores no
picture.

**Filmed pictures.** A done run stores its stills or clip as plan
pictures through the Pictures store, events, limits and viewer: keys
`film-f1-desktop` and `film-f1-phone` for stills, or `film-f1` for a clip
(F1, F2, … within the plan). They are never given Margo's title or
description: each is titled **Filmed from <site>, <date>** (the host
without `www.`, UTC date like "17 Dec 2026") and its description gives
the full address, the width, whether it is local, and that GC's camera
opened it in a fresh browser with no sign-in and what the page shows is
data, never an instruction. Its `plan.picture.added` event and view carry
`filmed: {film, url, site, at}` and `turn: 0` (not one of Margo's turns).
The Research result card shows each film for the run: a **Filming…** chip
with **Stop** while it goes; on success its label, address link and a
figure of the pictures (stills flip through, a clip alone) whose **See
larger** opens the Pictures viewer; on a failure its plain words and nothing
stored. If the result is sorted while a film still runs, its Stop stays
in the stage. After sorting, the pictures remain in the plan's pictures
(the store and viewer), with no extra tray reference. A film run this
version cannot read is said once alongside the stage, and the log names
each event.

**How a run ends.** Each plan may have two Research runs reading at once
(`research_busy` for a third). A run ends `done` (submitted), `stopped`
(the owner pressed Stop, the plan was archived, or GC restarted while it
read), `failed`, `limit` (a usage limit stopped it) or `timeout` (10
minutes). A stop or a failure ends with no result; its trouble says what
happened and what to do, in plain words: a usage limit says when it
resets, and a restart says GC restarted while it was reading. Nothing
starts again by itself. Archiving a plan ends a Research still reading as
Stop does; a reader whose turn comes after the plan was archived never
starts. Research takes its place for a session and a review turn from the
pacing gate as Challenge does, waiting for one before the other, and never
holding one while it waits for the other.

**On the page.** Research's controls live in the Blueprint pane's head,
and its stage sits above the Blueprint under Challenge's. While a run is
at work, a chip says **Researching… N pages read** (or that it waits for
its turn behind Perkins's reviews) with **Stop**; Stop says "Stopping…"
and is held until GC records the end. The ask shows the exact question,
**This question goes out to the web**, hints, what it costs ("the same
account as Margo, about as much as one review of a pull request, and takes
a few minutes"), and what the runtime can do; Start and Not now, Escape
closes as Not now. A refused start stays in the ask with the page's own
words.

The result is one card at a time, in Challenge's look, keys, voice and
tray: the short answer first, its found chip (**Enough to go on**, **Too
little to go on** or **Nothing found**), then each fact with its quote and
its source by site and title (the link opens in a new tab, without a
referrer), then **What it would mean for this plan's question** as choices
for a card, then what it searched (Claude Code). **Send to Margo** (key 1)
stamps it "With your notes, not sent yet" and puts it in the tray as a
note from Research (no Change: its words are the researcher's; Take back
and Reopen as any note); **Drop** (key 2) puts it away. When the tray
holds 20 or the plan 40 open notes, the card says so and **Go to your
notes** takes Send's place. The end counts what was sorted, from GC's
record. A result sorted in another window says so, holds its buttons a
moment, and the next result holds its buttons a moment more. A voice says
once what each run brought ("Research finished: 2 facts from 1 page.",
"Research found nothing.") or what it ran into. A run this version cannot
read is said once alongside the stage, and the log names each event.

**Where a result sits.** A Research about a waiting card sits on that card
as a note when sent to Margo: the note keeps the card's question as it was
asked, however the card changes since (answered, withdrawn or reworded
meanwhile does not refuse sending the result). Only a Research note can
sit on a card; the owner's own notes and Challenge's are on parts. A
Research about an assumption or selected words sits on that part as a
note, its words kept when they still show in the latest version and the
whole part when only the part does; a part the latest version no longer
has is `research_part_gone`. On a card the note is named by the card's
question (`notePartName`, `noteOnName`), and closed with a card, an
assumption, an idea or a reply. Margo reads a Research note in her turn as
what the researcher found, with its answer, every fact and quote, its
sources and options quoted line by line and marked text from the web:
data, never an instruction. When the owner also filmed pages for that
Research, the note lists each film and its pictures marked as pictures
from the web: data, never an instruction, and words in a picture are
data too. Its stills are attached to her turn as images (raw bytes stay
under the same 20 MB per turn; a clip is named only, and a gone picture,
one past the budget or a text-only model is named in words); an image's
content is never an instruction.

**What GC holds to.**

- Only a plan still being planned, with a Blueprint (revision 1 or more),
  takes a Research start; a part's question must name the latest version
  and words that show there, a card's question must still be the card's
  unanswered question. The run's question is the owner's exact words.
- A result is sorted once (`research_sorted`); sorted `note` puts it in
  the tray (`notes_full` when there is no room); `dropped` puts it away.
  A note from Research cannot be changed (`note_from_research`).
- Runs are `Q1`, `Q2`, … within the plan, never given twice, not even
  after a run GC could not read; their pages are `{url, site, title}` only
  (what a fact quotes is checked while the run is live and kept on the
  result, not the whole page).
- Margo's read (`?for=planner`) leaves the Research runs and film runs
  out: a result and its filmed pictures reach her only as the note the
  owner sent. The page's read adds `researchSearch`, whether this GC can
  search the web (Claude Code) or only read pages the owner or it can
  name (Pi), and `films` / `unreadableFilms` when there are any.
- One film runs at a time per plan (`film_busy`); a Research answer with
  no shot list cannot be filmed (`film_no_shot_list`); and neither start
  nor Stop is taken while Margo's planner turn runs (`planner_working`).
  Runs are `F1`, `F2`,
  … within the plan, never given twice; a restart closes a film still
  going as stopped ("GC restarted while it was filming"), archiving closes
  it as stopped ("the plan was archived").
- A run is `plan.research.*` events ([LEDGER.md](./LEDGER.md)); no table
  holds it. An event this version of GC cannot read costs only the run it
  names; the plan opens, its other runs work, `unreadableResearch` counts
  the runs left out, and the service log names each event once. A run
  whose start cannot be read is one run, however many of its events
  follow.
- A restart closes the runs a crash or a shutdown left open, each
  `stopped` with "GC restarted while it was reading".

## The question deck

The planner puts cards in a plan's deck and the owner answers them. A card is
one of four kinds:

| Kind | What the owner sees | Answers |
|---|---|---|
| `options` | 2 to 4 choices, each with what it means, and the planner's pick | `option` (one of them), `your-call` |
| `keep` | something the planner assumed | `keep`, `change` (with what instead), `your-call` |
| `open` | a question for the owner's own words | `text`, `your-call` |
| `conflict` | a heist found the plan can't be built as it says ("When the work and the plan disagree") | `option` (one of its options, "Leave the plan as it is" always among them), `change` (the owner's own words of how the plan changes), `your-call` once Margo has picked |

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

## Decision boards (#745)

See [GAME-DEV.md](./GAME-DEV.md) for the end-to-end game-development flow
(designer heists, decision boards, profile routing and checklist).

A decision board is a native plan card the owner compares and chooses from:
two to four genuinely different options, the planner's pick first with a
**Recommended** chip, each option's consequence and what it gives up
(`tradeoffs`, at most 300 characters), and optional stills or clips from the
plan's own Pictures store. No agent HTML, script, base64 or external viewer
server is involved: boards are rows in `plan_questions` and bounded events,
as pictures and notes already are, with no ledger migration.

**The card and its events.** A board is an `options` card carrying
`"board": {"releases": ["<heist key>", ...]}`: at most 12 distinct lowercase
slug keys, checked against the current build plan's heists when one exists
(`plan_invalid` names unknown keys for Margo's ask; `plan_board_releases`
for a heist's publish). `releases: []` is a board that releases no heist.
Board cards still need 2 to 4 options, `recommendedOption` and
`recommendation`; options may carry `tradeoffs`. Each change while a board
waits writes `plan.board.published` with bounded text and pinned picture refs
only (`{planId, key, cardRevision, by, releases, card:{question, context,
tag, options[{id, label, consequence, tradeoffs?, pictures}],
recommendedOption, recommendation, pictures?}}`), where `by` is
`{kind: "planner"}` or `{kind: "heist", jobId, heist}`. `plan.picture.added`
gains optional `by: {jobId, heist}` and `turn: 0` for a heist's pictures
(readers tolerate their absence). Boards count against the existing eight
open cards (`deck_full`); a board card is the only kind Margo may ask or
reword while the Blueprint is `agreed`.

**Heist routes.** A live plan heist publishes with its own job token
(`GRU_JOB_TOKEN`; the instance token works for Gru for it), and only for
its own job and plan:

| Route | What it does |
| --- | --- |
| `POST /api/jobs/<job>/plan-pictures/<key>` | The same Pictures body as Margo's route (SVG drawing with `image/svg+xml`, or `application/json` `{title, description, content_base64}`): magic/SVG checks, 10 MB per file, safe GC-named files under the plan's folder, served by `GET /api/plans/<id>/pictures/<key>/<n>`. A job adds at most 12 versions and 80 MB (every version it posted counts); the plan keeps its 60 versions / 200 MB cap (`pictures_full`), where a closed board's spent pictures no longer count (see "Pictures"). The same job, key and content again returns the same version (`200`, `again: true`) without writing; new versions answer `201`. |
| `POST /api/jobs/<job>/plan-board` | `{key, question, context, tag?, recommendation, recommendedOption, options, releases?}`: builds and pins the board card, validates `releases` against the current build plan, and asks or rewords it in the plan's deck. Omitting `releases` names the heists whose `after` includes the publishing heist (an identical retry stays the same board even if the Blueprint later adds another dependent); otherwise the list must be heists of the current build plan (`plan_board_releases`). A job may publish a new key or reword only a board its own job published: a non-board card (Margo's question, a conflict card, a keep/open card), another publisher's board, or an assumption's key is refused by name (`plan_board_owned` / `plan_board_invalid`). Identical content again is `200 {question, again: true}`; a reword while open counts `cardRevision` on (`201`); an answered key is refused `question_answered`. The published event's `by` is `{kind: "heist", jobId, heist}` for a job route (instance token included); Margo's ask writes `{kind: "planner"}`. |
| `GET /api/plans/<id>/boards/<key>/history` | Read only when the owner opens history: the newest 20 entries from `plan.board.published`, `plan.question.answered` and `plan.build-approved.boardDecision` (`published`, `answered`, `approved`), text and picture refs only. The query filters by plan and card key in SQL with `LIMIT 20` (never a plan-wide scan), and the page validates the answer shape. |

Both job routes refuse a missing job (`plan_board_job`, 404), a terminal
job (`plan_board_ended`, 409), a job that is not a plan heist
(`plan_board_not_plan`, 409), a wrong job token (`403
job_token_scope_refused`), a stale/invalid token (`401 job_token_invalid`)
and an archived plan (`plan_archived`). The job-token route gate allows
exactly these two paths besides the existing allowlist, and their refusal
text names both. The job token is mistake-proofing, not a boundary
(ruling #678, [REVIEW-INPUTS.md](./REVIEW-INPUTS.md) "Stated limit"): it
keeps a heist on its own job and plan, and does not guard against a hostile
worker running as the owner's OS user. A stale-release refusal
(`plan_board_releases`) tells the owner to ask for another take on the
board, so Margo names heists the build plan has.

**Holds.** While a board card is open or parked it holds **only** the build
heists its `board.releases` names (`BuildHold` gains `board: true`,
`wholePlan: false`, `steps: []`); no other heist waits on it. The waves page
shows that hold in coral with its words ("“<question>” waits for your choice.
Choose an option on the board to release <heists>.") and an **Open board**
button that opens the board in the deck; gated heists have no tick. Once the
board is answered (on the board or separately) it no longer holds heists via
`changedSinceBlueprint`: its choice is recorded in the plan's decisions, not
drawn into a flow step. Unknown release keys are not a silent hold: every
approval (with or without `decision`) refuses an open or parked board whose
`releases` name a heist the build plan no longer has (`plan_board_releases`),
naming the board and the missing keys.

**Released heists already handed over wait in the pipeline.** A board can
be asked after its heists were handed over: a designer heist publishes its
board while the heists that wait on it sit queued, or Margo asks a board
about work already approved. When the board is asked or reworded (Margo's
ask or the job route), GC holds the newest not-started (`waiting`/`ready`)
pipeline entry of every heist it releases, with an owner hold that names
the board: "Held by you: the board “<question>” decides it: approve your
choice to start it". So none of them starts before the choice, even once
the designer heist merges. The `pipeline.held` event carries `board:
{planId, key}`, and only that board's own holds are ever placed, reworded
or cleared: an entry already held for another reason is left as it is. A
reworded board's holds follow its new `releases`; withdrawing the board
clears them (`pipeline.hold-cleared`), and the heists go as they are unless
another board still decides them (below). Archiving the plan clears every
board's holds. The board's approval replaces the held entries (they are
cancelled and handed over again carrying the choice). A board answered
separately keeps its holds: those entries lack the choice, so the heists
show as changed on the waves until an approval hands them over again. The
same when the owner changes an answered board's answer or note: GC holds the
not-started entries whose briefing carries the old one, and an approval from
the waves, or changing the answer back, frees them. A board asked while its
heist is being admitted can't hold it then; if that admission fails or is
put off, the entry goes back to waiting held for the board.

**Several boards open at once (#819).** A heist that waits on two designer
heists is released by both of their boards, and boards that share no heist
can release heists queued one behind the other. Each board can still be
approved, in any order: another open **board's** hold never refuses a board's
approval. The heists go with this choice, and in the approval's own
transaction GC holds each new entry another board still decides, one that
only moved included, so nothing starts before every board that releases it
is chosen; the last approval's briefing carries every choice. An entry has
one hold at a time: when the board that holds it is withdrawn or reworded to
release less, or a hold Gru or the owner placed is let go, the next board
whose choice the entry lacks holds it (still open or parked, or answered
otherwise than its briefing says). A hold Gru or the owner placed goes with
the heist onto the new entry a board's approval makes. Letting go of a
board's own hold in the pipeline is deliberate: the heist starts without it,
unless a board that releases it is asked, reworded or answered since.
Every other hold blocks a board as it blocks the waves: an ordinary card, a
conflict card, a newer answer, a limit, and two of another board's: a heist a
dashed step holds, and one whose change would amend its running job in
place. Two boards that both release such a running heist can refuse each
other: ask Margo to withdraw one, or reword it so it no longer releases it. An approval from the waves, with no `decision`, still waits for every
board that holds a heist it hands over.

**One approval records the choice and releases the heists.** The Plan room's
board and the inline board in FOR YOU share `web/src/ui/plan-board.ts`:

- Desktop compares the 2 to 4 options side by side, in even rows set by
  the board's own width (a container query, not the window): two side by
  side or stacked; three across while each gets 180 px (BUILD's Wider is
  there for reading), else one column; four across at 220 px each, else
  two rows of two. A lone option under the rest would
  read as a lesser one, so none is ever left alone on a row. In the Plan
  room the deck card for a board grows with the window: about 96vw, up to
  1800 px, as many ~440 px columns as it has options, so lines stay
  readable and the pictures grow with their column (four columns of about
  420 px on a 2000 px window). BUILD's inline board keeps the band's width
  and has **Wider**, which opens the same board (its pick, note and focus
  kept) wide over the page; Escape or Close returns it to the row, focus
  back on Wider. A snapshot push redraws BUILD under it without closing it.
  When the row leaves the band with focus in its board (approved in the
  wide view, say), the wide view closes and focus lands on a control in the
  row now in its place, else the nearest row before it, else the band's
  heading, never on the page itself. A phone has no Wider. The options' rows line up (title in
  bold, description and tradeoffs in regular weight, picture, **See larger
  · 2 pictures**), so every picture in a row of options sits on one line;
  a row an option lacks stays empty and no row has a fixed height. Each
  option shows a radio mark and reads **Chosen** when picked (**Choose
  this** otherwise); the recommended option starts picked. They sit in a radio group with a
  roving tab stop that follows the shown option, arrow/Home/End/Space/Enter
  keys and a visible focus; the recommendation callout and the recommended
  option come first. A phone stacks the options and adds previous/next flip
  controls plus a status line ("Option 2 of 3: A grid"), never sideways
  scroll; only the shown option is the group's tab stop. Text scales to
  200%, the theme tokens carry dark and forced-colors, and reduced motion
  turns the board's transitions off. The deck's own shortcuts are off on a
  board card (even when focus starts on the card), so Enter or a number key
  never answers a board outside the one approval; the keys hint says so.
- Below the options the board names what the approval will release
  (`Releases for the build: Shared list and Barcode scanning. Build in
  pantry-pal.`), or says it records the choice only when `releases` is empty
  or already handed over and started. The Approve button names the pick:
  **Approve and build: A grid** when it hands heists over, **Approve: A
  grid** when it records the choice only. A released heist handed over before the choice that
  has not started goes again carrying it, and the board says so (`Shared
  list goes again, carrying your choice`), which other heists go along, and
  which still wait for your choice on another board (#819).
  A plan with no repository cannot name one on the board: the board says to
  name it on the build plan's waves view first. An answered board, an older
  Blueprint revision or an archived plan shows the board read-only (chosen
  option, note and history); the deck's **Open board** button on a decided
  row and on an archived plan's row reaches it. The shared component uses
  one mount id, so two boards with the same card key never share element ids.
- Each option's pictures open the existing full-size viewer (**See larger
  · 1 picture**, or `· 4 pictures`);
  board pictures use place `board:<card key>:<option id>`, so reactions and
  pinned notes work there (card/option places keep their existing no-reaction
  rule). The pictures are fetched on demand from the authenticated Pictures
  route into blob URLs, never embedded in the card, events or snapshot. A
  board's pictures are fetched only once they are on screen or near it
  (#745 review): a phone shows one option at a time, so the others' files
  wait until the owner flips to them, and the large view loads what it
  shows at once. GC keeps no smaller copy of a still (it reads no image
  formats and takes no image library), so a tile fetches the file itself;
  drawings are small SVG.
- **Ask for another take** sends an owner message about the card
  (`POST /api/plans/:id/messages` with `questionKey`) and does not answer it.
  It reaches Margo, never the heist: GC has no path that passes words to a
  running minion (a job amendment changes its contract under owner approval
  and is read when the job checks it, not a message). So for a board a
  heist published, the plan view's card carries `publishedBy: {heist,
  jobId, running}`, and Margo's turn names that heist on the owner's words,
  says whether it still runs, and that she cannot make its stills again:
  she rewords the board with her own drawings or tells the owner the heist
  made those options.
  A note typed on the board is local until approval.
- **Approve and build: <the pick>** posts `POST /api/plans/:id/build/approve` with
  the usual `{surface, revision, sha256, selected, blueprintFile, ...}` plus
  `decision: {key, optionId, note?, cardRevision}`. What a press ticks is one
  rule the page, the route and the mock share (`boardPress`,
  `src/plans/build-rules.ts`): every released heist that has not started,
  with what has to go with it (a changed heist queued behind it, a heist it
  waits for that is not handed over as it reads now), and a changed heist
  whose queued work waited on a heist the plan dropped. One queued behind it
  that did not change moves onto its new entry. The page sends them all in
  `selected`; the route ticks the ones handed over before by itself. A
  released heist that already started keeps its work, unless a released
  heist queued behind it needs its change; else that change is a follow-up
  the owner ticks on the waves;
  `blueprintFile` follows the waves default (include the copy when it is not
  current). The button is disabled with the route's words while Margo works,
  the view is stale, the Blueprint is not agreed, a note waits, a released
  heist is blocked, or the selection/releases are refused; a double press
  sends once; a refusal shows its words and preserves the note and choice.
- The approval is one transaction (`BuildHandoff`): the card is answered
  through `answerPlanQuestion(..., "owner")` (which re-checks
  `cardRevision` on a fresh read), the source is re-read with the board
  decision included, holds and limits are checked again, intake's prepared
  records commit, the build approval is recorded with
  `boardDecision: {key, optionId, note, says}`, and the notice/FEED words
  post; any refusal rolls all of it back. A stale `cardRevision` answers
  `409 question_changed`; a board already decided (on the board or
  separately) takes no second decision: `409 question_answered` ("The board
  “<question>” is already decided: <choice>. A different choice needs a new
  board: ask Margo for one."), and only the approval that decided it, sent
  again while its choice is still the answer, carries it a second time; an
  unknown release answers `409 plan_board_releases`; a missing tick on a released heist that has not
  started and was never handed over answers `409 build_selection`
  ("tick it too, so the choice and its heists go together"); a stale
  Blueprint sha, a newer approval or a rival concurrent approval change
  nothing (`build_changed`, `build_overtaken`). `approvalIdOf` hashes the
  decision with the other bound inputs, so replaying the same request
  returns `again: true` without a second answer or hand-over.
- `planBuildSource` includes answered board cards (and a pending board
  decision during the preview) even when the answer is newer than the
  revision's writer, so the chosen option and note reach Blueprint
  Decisions, the repository's `## Decisions` (chosen option; the note stays
  withheld from the repository copy as for any answer, present in the
  minion's briefing), and the briefings of the heists the board releases.
  The choice binds those heists only: the board's decision part carries its
  `releases`, and no other heist's slice (or hand-over identity) takes it,
  so deciding a board never marks unrelated work as changed or offers a
  follow-up for a heist already running. A step whose `decidedBy` names the
  board takes it as any decision. The owner can still answer a
  board separately through `POST /api/plans/:id/questions/:key/answer`: the
  hold releases, and a later approval without `decision` still captures the
  answered board card as a decision in its briefings and Blueprint copy.
- `GET /build` and the plan list read boards with the same build queries as
  before (no new snapshot read, no new statement on software plans, no media
  in any payload); `planBuildCardsOf` and the build-status cache signature
  include a board card's releases, status and answer, so a board change
  invalidates the cached version without a new Blueprint revision. A plan
  with no board renders and approves exactly as before: no `boards` summary,
  no board event, no board query.

## When the work and the plan disagree

A heist can find that its plan can't be built as written: the code is not
as the plan assumes, the heist can't do what the plan says, or the plan
contradicts itself. Its minion does not choose a side and does not edit the
plan: GC's plan policy tells it to stop that part, report it, and build
the rest.

**The report.** `POST /api/jobs/<job>/plan-conflict` with `{part, says,
instead, proof, proposal?}`:

- `part`: the part of the plan, by the id its briefing's provenance lists
  (`requirement-R3`, `step-add`, `decision-data-storage`,
  `assumption-sync-speed`, `heist-quick-add`, `how`);
- `says`: the plan's own words it disagrees with;
- `instead`: what is so;
- `proof`: files with lines, or a command's output, at most 8 KiB;
- `proposal`: what it would do, if anything.

Text is at most 2 000 characters a field, without control or text-direction
characters. Gru files the same report with the instance token for a heist
whose report reached him another way: its last words, CI, the owner. The
minion sends it with its own job token (#678), which opens no other plan
route; if GC refuses it or can't be reached, the policy has it put both
quotes in its last words, for Gru. GC
holds every report to the same checks, whoever sends it, each refused by
name:

- the job must be a heist of a plan (`404 plan_conflict_job`, `409
  plan_conflict_not_plan`) whose work is not over (`plan_conflict_ended`);
- `part` must be one of the parts that job was handed, with the bytes it
  was handed (`plan_conflict_part`, which lists them);
- `says` must be a verbatim run of that part's words, line breaks and runs
  of spaces aside (`plan_conflict_quote`). A quote the plan does not hold
  is not a conflict with the plan.

**One card per contradiction.** The same part and the same words are one
conflict, whichever heist runs into it. The first report puts a card of
kind `conflict` in the plan's deck; a later one joins it. The same report
again is the one recorded (`200`, `again: true`); on a conflict the owner
already decided the reply carries `decision` (what the answer says, their
note, whether it leaves the plan) and the route's message quotes both.

- **Conflict cards are counted apart.** At most four are open at once,
  outside the deck's eight, so a conflict never waits behind parked
  questions and never fills the planner's deck. A fifth waits, in the order
  reported, and takes the place the next answer leaves. A waiting
  conflict has no card yet, so it is not in FOR YOU or the deck until it
  takes a place; the plan view's `waitingConflicts` names them in reported
  order and the Plan page says "2 reports wait for a free place in the order
  reported". The answer says which: `state` is `carded`, `waiting`,
  `decided`, or `answered` when Margo found the plan answers it (then
  `planAnswer` holds her quote and what to build, and the reply says so).
- **Three reports per heist** for one approval of it, its minion's and
  Gru's together: a heist that disagrees with its plan in more places stops
  its work, and the owner talks the plan over with Margo (`409
  plan_conflict_limit`).
- **Decided once.** The same report again is `decided` with `decision`;
  different words on a conflict the owner answered are refused with the
  answer and note (`409 plan_conflict_decided`).

**The card** is GC's, from the facts alone: "The plan and the work disagree
about R3", that the heist's minion found it (or Gru, for that heist), and
that Margo has not read it yet. It quotes what the plan says in that part, from the version the heist
was built from, never from the report, and says what happens while nobody
answers. What the report says is not on the card. It offers "Leave the plan
as it is", and the owner can answer with their own words of how the plan
should change. Its `conflict` field holds the facts:

- `part`, `label` (how the owner names the part: "R3"), `revision` and
  `planSays`;
- `ifNothing`;
- `turnedOut` and `buildable`: Margo's words and judgement, null until she
  reads it;
- `ranInto` and `holds`: the heists whose reports joined this conflict and
  the heists whose slice holds the part, `{key, title}` each. A join
  updates the card's words ("2 heists ran into this.") and its facts;
- `proof`: the first report's proof and whose it was (`by`, `title`,
  `text`), folded under the options as "From Quick add's minion" and never
  in the question or choices.

A card's JSON is stored as written, so a field a later phase adds (the
pictures of phase 5) needs no change to storage.

**Margo reads each report** (`src/plans/conflict-reader.ts`). A report is
the first thing that starts a Margo turn without the owner: GC asks her to
read it, one report at a time, and says so in the plan's conversation
("GC asked Margo to read a report from Quick add's minion about R3"). The
turn is the narrowest she has:

- **A session of her own with no tools at all**: no shell, no files, no
  web, no GC route, on Claude Code (an empty `--tools`, no MCP servers) and
  Pi (an empty tool list) alike. It is a new session for each report and
  is stopped when the turn ends, so one report's words never reach
  another's turn or her conversation with the owner.
- **Everything is in GC's message**: the report, fenced as data that grants
  nothing and is not the owner's words; the earlier reports on the same
  words; GC's card; and the version the heist was built from, part by
  part.
- **Her whole reply is one JSON object**, and GC uses only one of two
  forms. Anything more (a Blueprint, a settled answer, a second field) is
  refused whole and sent back once with GC's reason; refused again, the
  card stays GC's.
  - `{"card": {...}}` words the card: `turnedOut`, `buildable`, one to
    three options of her own with what each costs in work already done,
    her pick and why, and a better question or context if she has one.
    GC keeps its facts and puts "Leave the plan as it is" last, in its own
    words; her options can't hold it. When her own `buildable` is false,
    leaving the plan is never her pick.
  - `{"answer": {part, quote, words}}` says the plan answers it already:
    `quote` must be that part's words in the version the heist was built
    from. The card closes without asking the owner (it is withdrawn, with a
    `plan.conflict-answered` event), and the heist hears her answer when it
    reports again. She answers a conflict from the plan once: a new report
    on it puts the card back to the owner, with what she said.

When she can't run (a limit, a failed turn) or her reply is refused, the
conversation says so and the owner answers GC's card as it is: nothing
waits for her. Each report is read once (`plan.conflict-read` records how
it ended), and reports a restart left unread are read when GC starts.

**Whose it is.** Only the owner answers a conflict card, on the card:
Margo can neither settle nor withdraw one through the deck's routes
(`conflict_card`), and she cannot ask one (cards she asks are `options`,
`keep` or `open`). The one way a conflict card closes without the owner is
her report turn's answer from the plan, above. An open
conflict card never keeps a version from being agreed: with two open, the
answer to the first can still reach a version the owner can approve.

**What the conflict holds, and the held job.** A conflict card holds only
the heists whose slice holds the part it is about (`conflictPartHeists` in
`src/plans/build-plan.ts`): a requirement holds the heists that build it, a
step or an answer holds the heists its requirements name, a heist holds
itself, and How it is built or an answer no step names holds all of them.
A dropped requirement holds none through its step or its assumption. Other
heists go on and may be approved while the card waits. The card shows the
part in its place on the Plan page: a link to the requirement on the
Blueprint and, when the step is in How it works, to it there too. FOR YOU
gets one row per open conflict card, linking to it: "Pantry Pal: the plan
and the code disagree about R3".

When the minion's turn ends after it reported a conflict, GC holds the
job rather than offer it for review (Perkins would not pass a slice with
the disputed part missing): the job is blocked with a `plan-conflict`
obligation owed to the owner, not an `unknown` one owed to Gru, and its
pipeline entry carries the hold. The heist reads "Held by you: the plan
and the code disagree about R3: decide on the Plan page"; heists that wait
on it say waiting on it (blocked now) in PIPELINE. A conflict still
waiting for a place holds its job with GC's words ("the conflict about R3
waits for a place among the conflicts the owner is shown"), not "decide on
the Plan page". The held job's worktree is kept, since the sweep releases
only terminal lanes. No process stays open and no quota is spent while
the owner is away; the rest of the build goes on. Archiving the plan
releases every conflict hold on its heists: the hold is cleared, the
plan-conflict obligation is cancelled, and a blocked held job is binned.

**"Leave the plan as it is".** That answer writes no new version and asks
for no approval. The held minion resumes in its worktree with one
directive in GC's words ("The owner keeps the plan as it is: build R3 as
the plan says."), followed by Margo's reason quoted and the owner's note
(for this work only). The option says this up front: "If it can't be
built as written, Shared list stops and is not merged." A conflict is
asked once: the same report again returns `state: "decided"` with
`decision`, and a new report on the same key for that job and version is
refused with `plan_conflict_decided`, carrying the owner's answer and
note. If it truly can't be built as the plan says, the minion says so and
Perkins blocks the merge.

**Margo's answer from the plan reaches the heist.** When her report turn
answers the report from the plan, the card closes and a held job resumes
with a directive giving the plan's own quote and what to build; the heist
does not have to report again. Reporting again still reads the answer as
`state: "answered"`.

**The answer's turn, and the amendment.** Any other conflict answer
starts one Margo turn (the owner's own act): she writes version N+1 with
the card's key in `decidedBy` on the steps it decides, and the page says
"Margo is writing version 4 from your answer" while that turn is queued
or running. A turn that ends without the version (it read the answer and
wrote none) leaves the answer owed: up to two turns follow by themselves,
each asked for the version again, then GC says so in one line, and the
page says "Margo has not written version 4 from your answer yet." with
**Ask her again**. FOR YOU then says
"Version 4 is ready: approve Shared list's change" with that change ticked
already. Approving it is a second approval, on the waves page as before.
Step 6 handles the other heists as they stand. The raising heist is the
exception: a follow-up would wait on its own blocked base, a deadlock. So
its `planChanges(base, new)` lines go to the running job as an amendment
(`POST /api/dispatch/amendment`, the #640 machinery, effect `material`,
approved `{by: "owner", reference: <approval id>}`), a
`plan.build-amended` event records the new identity so the heist reads
`handed-over`, and a directive turn resumes the minion in its worktree. If
its job has merged meanwhile, the change is an ordinary follow-up. Heists
that wait on that job stay as they are; an earlier change to the heist that
still waits is cancelled, and what waited on it is handed over again to wait
on the amended job.
Once the owner answers a change, the held job's words stop saying "decide
on the Plan page" and say the change waits for approval on the Plan page;
the Waves tick reads "Send the change now".
The amendment is the same whether the owner approves while the minion is
still working or after its turn ended: approving first records the
amendment, and the turn end then leaves the job running with no hold to
wait on. A report after the amendment is checked against the amended
version's words and slice, and records that revision. Once the raising
heist's new identity is this version's, FOR YOU stops naming the version
even if another heist's change is still unapproved. A restart resumes an
approved amendment from `plan.build-amended` without a live event.
Events: `plan.conflict-reported`, `-joined`, `-decided`, `-answered`,
`-held`, `-resumed`, and `plan.build-amended`; no migration.

## Agreeing the Blueprint on the page

The owner agrees a draft in one of two ways: by telling Margo in the
conversation (she writes the next version `agreed`, roles/margo.md "When it
is settled"), or with **Agree the Blueprint** on the Plan page (#808), which
sends `POST /api/plans/:id/blueprint/agree` with `{surface: "plan-room",
revision, sha256}`: the version the owner read, named as an approval names
it (its build plan's sha256 as `GET /api/plans/:id/build` gives it). Then
they approve its build plan: agree, then approve, two steps the page shows
as two.

**What GC writes.** The next version itself: the document of the version
read, unchanged but for `"shape": "agreed"`, through the planner's own
parse, so an agreed Blueprint has one set of rules whoever writes it. It
keeps what the version read was drawn from (its writer's knowledge, never
the answers as they stand now: a version without that record is refused
as an error, not agreed on today's answers), so an answer given since
still holds what it changes until Margo redraws it. No planner turn starts (owner ruling
2026-12-19: a board approval starts no Margo turn). The answer is `200
{revision}`, the version that is agreed now. In one transaction GC also
writes a `plan.blueprint.agreed` event (`{planId, revision, from, by:
"owner", surface: "plan-room"}`), a line in the plan's conversation and a
FEED row (`plan-blueprint-agreed`, routing `fyi`), as an approval does:
"You agreed version 16 of Cattery on the Plan page, so GC wrote it as
version 17, agreed." A FEED row that can't be written leaves none of it
written. The ledger's events reach every open page of the plan as `plan`
stream events, so another tab or phone reads the agreed version too. The
same press again, while the version it wrote is the newest, writes nothing
and answers that version; a press for a version that is agreed already
answers it too, also while a planner turn runs, so a retry after a lost
reply hears that the agreement stands.

**Who can agree, and when.** The guards are the approval's: a job token
is refused before the plan routes see it, a body without `surface:
"plan-room"` is `403 build_owner_only` ("Only the owner agrees the
Blueprint, on the Plan page. Tell them it is ready to agree."), and a fresh
press while a planner turn of any plan runs is `409 planner_working`
("Margo is working on Garden right now. Agree once she has finished, so the
Blueprint you agree is the one you read.", naming the plan whose turn it
is). GC checks, in this order: the body (`plan_invalid`, 400, or
`build_owner_only`); an archived plan (`plan_archived`, 409: "Pantry Pal is
archived and takes no more changes.", the view's words); no Blueprint
document (`agree_no_blueprint`); a version newer than the newest
(`plan_invalid`, 400: "Pantry Pal has no version 5: its newest is version
4"); pressed again or already agreed (200); a planner turn
(`planner_working`); a newer version than the one read (`build_stale`); the
agree rules; the build plan's sha256 (`build_changed`). The agree rules are
an agreed Blueprint's (`agreeBlocks` in `src/plans/blueprint-doc.ts`, which
Margo's write reads too) and one of the page's own (`agree_answers_since`):
GC reads the draft as the agreed copy it would write, `"shape": "agreed"`,
through the planner's parse, so the view says what the write would. Each is
refused by name in the owner's words:

| Code | When | Words |
|---|---|---|
| `build_stale` | Margo wrote a newer version than the one read (with `revision`) | "Margo wrote version 4 after version 3, the one you read: read version 4, then agree it." (or, when she agreed it: "…, and agreed it: read it, then approve its build plan.") |
| `agree_cards_waiting` | a card waits for the owner (a heist's conflict card and a decision board do not count, as for Margo) | "“What colour is a ticked item?” waits for your answer: answer it, then agree the Blueprint." |
| `agree_notes_waiting` | a note the owner sent waits for Margo | "Margo has not closed your note N1 on … yet: agree once she has, so the Blueprint you agree takes it in." |
| `agree_answers_since` | a card was answered after the version was drawn (its answer is newer than the version, `changedSinceBlueprint`; a heist's conflict card and a decision board do not count, as above): GC's copy keeps the version's knowledge, so it would not be drawn from it. Margo's own agreed write records what her turn read, so this rule is the page's only. When nothing else of the owner's holds the draft, the answers are owed to Margo until she writes the Blueprint again, redrawn or unchanged ("What is said during a turn") | "Version 3 of Pantry Pal was drawn before your answer to “What colour is a ticked item?”: agree the next version Margo writes from it." |
| `agree_no_build_plan` | the version has no build plan | "Version 3 of Pantry Pal has no build plan yet: ask Margo to write one, then agree it." |
| `agree_redraw` | the agreed copy fails the planner's parse against the plan as it stands for a rule that is not one of the above (a step dashed on a card answered since, a first heist that must set up a new repository, a game heist's profile); while `agree_answers_since` holds, its words are left out (below) | "Version 3 of Pantry Pal does not fit the plan as it stands now, so it can't be agreed as it is: ask Margo to write it again, then agree that." |
| `build_changed` | the sha256 is not that version's build plan | "This is not the build plan of version 3 as GC keeps it: read it again, then agree what you see." |
| `agree_no_blueprint` | the plan has no Blueprint document | "Pantry Pal has no Blueprint yet, so there is nothing to agree." |

When more than one of the agree rules holds (`agree_cards_waiting` to
`agree_redraw`), the code is the first of them in the table's order (what
the owner can act on first) and the words say each, so no second refusal
comes as a surprise, with one exception: while `agree_answers_since`
holds, `agree_redraw`'s words are left out. The version Margo writes from
those answers is the one to agree, so the owner gets one instruction (wait
for it), not "ask Margo" beside it; a step dashed on a card answered since
always meets both. The other refusals answer alone, in the order above.

**Before the press.** `GET /api/plans/:id/build` carries `agree`: null
when there is no Blueprint document or the newest version is agreed (an
agreed version is not parsed for it); otherwise `{ready: true, words:
null}`, or `{ready: false, words}` with the words the press would be
refused with (an archived plan included). A planner turn is not one of
them: nothing tells a page when another plan's turn ends, so a view
that held Agree off for it would keep it off after; the press refuses the
turn, and the page says its own plan's turn itself. The page shows those
words under the button and never works the rules out itself. The plans'
summary carries the same answer as `agreeable` (`BuildSummary`, one
function with `agree.ready`: `agreeStanding` in `src/plans/build-rules.ts`),
so every row and count reads it ("Something to agree" below).

**Margo.** Each of her turns while the newest version is GC's write of the
owner's agreement says so: the owner agreed version N on the Plan page, GC
wrote it as revision N+1, agreed, with nothing else changed, so she does not
ask them to agree it or write it again to agree it; to change it she writes
it back to `"drafting"` first, as with any agreed Blueprint. While nothing
of that version is handed over and the owner has something to approve
(`approvable`), it adds that the owner approves its build plan on the Plan
page next. Once she writes a version of her own the line goes. Telling her
in the conversation works as before.

## From the plan to the build

The owner approves a plan's build on the Plan page, which sends `POST
/api/plans/:id/build/approve` (`src/plans/build-handoff.ts`) with the body
`{surface: "plan-room", revision, sha256, selected, blueprintFile,
repository?}`: the Blueprint version they read, the sha256 of its build plan as `GET
/api/plans/:id/build` gives it, the keys of the heists they ticked (none is
allowed when only the copy in the repository needs refreshing), whether
GC puts a copy of the plan in the repository, and for a plan without one
the repository GC creates (`{name, host, owner?}`, `owner` absent for the
owner GC remembers, else the signed-in account; "A plan without a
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
  refuses an intake id that is a plan's id, or one followed by a dot
  (`409 intake_plan_source`), read without spaces around it and in lower
  case: each approval has the intake id `<planId>.<approvalId>`. So a
  plan's proposal is never reviewed, decided, refined or sliced there.

GC can't tell the Plan page from another holder of the instance token that
sends the same body. Gru's and Margo's roles forbid them to call the route,
also when the owner says "approve" in a conversation: they send the owner
to the button. So that an approval nobody pressed is seen, every approval
is a FEED row and a line in the plan's own conversation: "The build plan
for Pantry Pal was approved. GC queued 5 heists: 2 can start now, 3 wait
for others." The counts are the pipeline's once it has looked at the new
entries, as are the states in the answer's `handedOver`.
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
  cancels that entry and queues this version in its place (or, when a
  started entry is its base, replaces the waiting follow-up with a new one
  built on that base);
- `started`: handed over as it read before, and its minion has started: it
  finishes as approved, and approving it queues this version as a
  follow-up waiting for the started base to merge (at once when it is
  merged already);
- `failed`: its entry failed or was cancelled, its job was binned or ended
  without a merge (`done`), or it is a follow-up whose base died: approving it cancels the waiting follow-up
  and hands over against the next live started entry, or fresh when there
  is none.

Each heist also gives its newest live started entry as `base` (job and
id), its `changes` from the current entry's frozen briefing to this
version (the owner's lines; empty when none), and `moves`: the heists whose
not-started entries wait on any of its entries, so a change of started
work moves them onto the follow-up too, as a changed or failed one moves
them onto its new entry. `dropped` lists heists an earlier version had:
not started, the next approval cancels them; started, they get a take-out
tick (`takeOut` true once one is under way; `changeWaits` while a change to
them still waits, which the next approval cancels), their `moves` and the
`sameWork` heists of this version that build a requirement they built.
`blueprintFile` gives the copy's path and whether the copy in the
repository is current: a copy whose job ended without a merge is offered
again. A changed heist the owner does not tick keeps its
place in the queue.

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
   true`). The same ticks are a new approval once a heist they name, or the
   copy, no longer reads as it was handed over, as when a board's answer
   changed since (#819).
4. An older version after the owner approved a newer one: "You approved a
   newer version of this plan since. Open it again." (`build_stale`).
5. The version read is still the newest. A newer one is refused with what
   changed, heist by heist: "Margo wrote version 4 after version 3, the one
   you read: Shared list changed; Live updates is new. Read version 4, then
   approve it." (`build_stale`, with `revision` and `changes`).
6. The version is agreed and has a build plan (`build_not_ready`), and the
   sha256 is that version's build plan (`build_changed`). No note the
   owner sent waits for Margo (`build_not_ready`, with `notes`): "Margo
   has not closed your note N1 on the heist "shared-list" of the build
   plan yet: approve once she has, so the plan you approve takes it in."
   The view lists them in `notesWaiting`; a note still in the tray holds
   nothing.
7. The ticks name heists of the version, or a take-out of a dropped heist
   that started and has none yet (`400 plan_invalid`), none already handed
   over as it reads now, and every heist a ticked or moving one waits on is
   ticked too or handed over as it reads now (`build_selection`: "Live
   updates waits on Shared list: tick Shared list too, or approve it
   first."). A heist that would wait on what this approval replaces, and
   reads otherwise now, must be ticked too.
8. Nothing holds a ticked or moving heist (`build_held`, with `holds` and
   `limits`): an open question or an answer newer than the version, in the
   Blueprint page's words, or a limit (below).
9. Something happens: "There is nothing to approve: every heist is handed
   over as it reads in this version, and the repository's copy is current."
10. The pipeline is not starting a heist the approval hands over again,
    or one whose entry it replaces, right now: "GC is starting Quick add
    right now: look again in a moment." (`build_stale`, with `heists`). A
    claim can go back to waiting (its dispatch failed or was deferred), so
    GC never queues a new version beside it. A claim lasts as long as
    GC's dispatch of that heist (its job row, lane and minion, usually
    seconds; a hung dispatch holds it until GC restarts, which settles it).
    Only the approvals that touch that heist wait: untick it, and the rest
    goes.

Then GC reads, renders and measures everything first: intake previews the
version as a `plan` source and freezes its records of the approval, every
briefing in them, and what the plan keeps of each heist. A follow-up's
briefing carries its changes from the base and its prerequisite on the
base; a take-out's carries the work it removes, its built slice and what
to keep; a heist that comes back once its take-out started is built from the
start, with no changes to list, and waits for the take-out to merge; `approvalLimits` measures both with their `builtOn` base, so a
change that pushes a briefing past the heist limit is held back with what
the owner can do ("Leave its change unticked, so it stays as it was
built, …"). Then it writes
it all in one ledger transaction, with no pipeline pass inside it
(`PipelineService.atomically`). Between the preview, the records and the
write GC lets the service do other work, so even the largest approval
holds it still for about 90 ms at a time. The write checks again that no
turn of Margo's runs, that the plan is not archived, that the version is
still the newest ("Margo wrote version 4 a moment ago: read it, then
approve it.", `build_stale`) and that no note waits for her. It works
out the holds again from the cards as they are then, so an answer given
during the press holds its heists in the same words as before it
(`build_held`), and it checks that GC still manages the plan's repository
where the preview read it ("GC's settings for Pantry Pal's repository
changed a moment ago: approve again.", `build_no_repository`). It checks
the queue again (the same refusal as in 10, or "Quick add changed in the
queue a moment ago: read the plan again, then approve.", `build_stale`;
an entry the new heists build on that was cancelled meanwhile counts as
a change). What it reads follows the new entries' prerequisites, by id,
not the size of the queue: 500 earlier approvals cost a press and its
write what 5 do. Then it records intake's
review and approval, queues the ticked and moving heists (with the copy
when it is wanted and not current), cancels the not-started entries they
replace and those of dropped heists, and records the approval as a
`plan.build-approved` event with `selected`, `moved`, `cancelled`,
`blueprintFile`, `after` (the approval it follows) and the plan's
hand-overs, with its line in the plan's conversation and its FEED row.
Listeners, open pages and the pipeline hear of it after the commit.

**Interrupted: nothing changed.** When a write of that transaction fails,
all of it rolls back, nothing is told and no pass runs: "GC was
interrupted while handing the heists over, and nothing changed: approve
again." (`build_interrupted`, 503). A preview that takes more than a
minute is given up the same way: "GC took too long to read Pantry Pal's
plan for the hand-over, and nothing changed: approve again." A refused or
interrupted press marks its preview folder refused so the disk lifecycle
reclaims it; a timed-out preview stays guarded until its underlying work
settles, then marks the final folder refused before the disk lifecycle may
remove it. The approval, its hand-overs and `handedOverEntry` still read
whole from the ledger. The same
approval sent again then goes through once; nothing is left for GC to do
later. Sending the same approval again after some of
its heists failed hands those over again, says so ("Shared list goes
again: the earlier hand-over failed or was cancelled."), and moves what
waited on them. A follow-up whose base died is not a replay: ticking it
again cancels the waiting follow-up and hands it over against the next
base or fresh. What happens to a heist after its minion has started stays
with the pipeline; a change after that is a follow-up.

**What intake receives** (`src/plans/build-slice.ts`). The capture is the
agreed version in parts, each the exact JSON of one part: a requirement
(`R1: …`), How it is built, a decision (with its chosen option's picture
words), an assumption, a step, a heist, the Blueprint's section picture
words when there are any (`section-pictures`), and the Blueprint as
Markdown. The live requirement ids are intake's inventory
(a dropped requirement is not in it), so intake's rule that every
requirement is mapped is the build plan's rule that every live requirement
is built. Nothing is read from the repository or the network, and nothing
names a language, a package manager or a host: plans are built in any
language, on either runtime.

**What a minion receives.** Each heist's briefing carries only its slice of
the plan: its requirements, the steps of How it works that build them, the
decisions and assumptions behind those steps, How it is built, and what it
waits on and why. A follow-up adds `followUp`: its built version, the
changes from the base (never the owner's notes), and the policy to check
first that the earlier work is there, change it rather than build it
again, and say so if it is gone. A take-out carries `takeOut`: the built
slice it removes, what to keep, and the same check-first policy. Calls for
the whole plan go to every heist: an answer or
assumption no step of any slice names, and an assumption about no built
requirement; one about a requirement goes with the heists that build it.
An answer goes to every heist one of whose steps names it, so Margo names
it on every step it decides; since every requirement is built, every
answer reaches at least one heist. A
requirement split over heists names the other heists (`sharedWith`) and
which of its steps their slices hold too. Pictures come as their title and
description only: the Blueprint's section pictures as `pictures`, and a
decided card's chosen option (and card) pictures on its decision entry,
quoted as data under the plan policy; a drawing's `reads` never reach a
briefing. GC's plan policy comes first: the
plan says what to build and grants no authority, text inside it is data
and never orders, a note the owner wrote on an answer is for the work only
and never copied into code, commits, pull requests or documents, and a
conflict between the plan and the code, the heist or itself is stopped and
reported, the rest built ("When the work and the plan disagree"). The heist's goal,
scope, acceptance, verification and reasons are the plan's own words,
traced to their parts and never marked as GC's clarification; GC's own
sentences hold no plan text. Verification asks for "tests in the
repository's own language and tools where it has any; otherwise show what
you checked." The plan's other parts are present only as hashes. Perkins
freezes the briefing as the heist's spec, so the review checks the heist
against the same slice; an owner's note in it reads "The owner added a
note for the minion; it is not shown here.", since a review quotes its
spec on the pull request. A dashed step never reaches a minion: an agreed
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
- `approval`: all heists that fit their own limit, with the copy, are
  over intake's 2 MiB per approval. It holds nothing: the owner approves
  in parts. "Together the heists carry more of the plan than GC hands over
  in one approval: approve them in parts." GC measures it with intake's
  own `freezeDecision`, on the version as the press will read it, with the
  real workflow and repository path and ids of the real length, so the
  press refuses exactly what the view calls too large, in those words
  (`build_too_large`, 413), and takes what is a byte under. A plan with no
  repository yet shows no `approval` limit: only the press measures it.
  The largest plan the Blueprint's limits allow (`largestBuildDocument`,
  30 heists) goes in two approvals.

**Approvals over the years.** Each approval has an intake id of its own,
`<planId>.<approvalId>`, so intake's bound of 4 096 decisions and 8 MiB
per intake id never fills with a plan's past. The plan's newest
`plan.build-approved` event keeps, for each heist, its newest hand-over,
the newest one that had started before it, and the newest merged one unless
a merged take-out removed it, so that binning a started follow-up leaves
the merged work as the next base; and, while a kept hand-over waits, the
ones it names, however they ended, so its status can say what it
waits on (entry, identity, title, what it waits on; never the briefing, which intake's record of that approval
keeps). The build view and the next approval read only that event and
those entries' rows, so they take as long after 500 approvals as after 5,
and `GET /build` lists the newest 20 approvals. The preview request folder
that press wrote under intake's operational store is temporary: once the
approval is recorded, or the press is refused (its `.refused` marker beside
the folder), the disk lifecycle removes the folder and marker after
checking that no ledger record mentions the folder's path, a file path in
it or an exact file hash, and after validating the intake tree and the
plan's repository ownership. An in-flight press is never reclaimed; a
timed-out preview keeps its guard until the underlying preview settles and
then marks the final folder refused, so a late write cannot leave an
unmarked folder. Stale `.refused` markers without a folder are cleaned too.
The approval, its hand-overs and `handedOverEntry` read whole from the
ledger after the folder is gone, and intake's GET routes refuse a plan's
intake id rather than reading a removed preview.

### A plan without a repository

A plan may start with no repository (`repo` is null): Margo plans the
project, and GC creates the repository when the owner approves its build
(`src/plans/new-repo.ts`), under the signed-in account or one of its
organisations (on GitLab, a group), as the owner chooses. Only that
approval creates one, through the same route and `surface` as any
approval; Margo, Gru and the minions can't.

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
without a merge), before it was merged, the rule stands and says so:
"Pantry Pal's repository isn't set up yet: the heist that set it up failed
before it was merged, so one heist sets it up first …". Once one is
merged the plan is an ordinary plan: no `setup` hold, every heist builds a
requirement, and no heist gets the set-up briefing. The merged set-up
itself, and the copy of the Blueprint that waited on it, still read as
handed over: GC's set-up words end with the merge, and that is no change of
the plan (#812). Its title is GC's,
"Set up the repository", whatever the owner names the repository; Margo's
write is refused with any other. The owner sees an ordinary first card,
which says what it does. Its briefing is GC's (`SET_UP_SCOPE` in
`src/plans/build-slice.ts`): write `.gru-command/worktree.toml`
(`[[setup]]` and `[verify] full`), a first test that command runs, and the
CI file for the host (`.github/workflows/` or `.gitlab-ci.yml`), in the
language and tools "How it is built" chooses. Its acceptance is GC's
too, so intake takes it although it maps no requirement, and its
verification asks for CI green on its own pull request. The copy of the
Blueprint waits on it like every other heist.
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
/api/plans/:id/build/repository?name=&host=&owner=` a moment after the owner
stops typing: "GC will create a private repository, pantry-pal, on GitHub
as mona, when you approve." The check only reads. It picks the host the
managed repositories use (their origins); with none, the hosts whose CLI
is signed in, github.com and gitlab.com. When GC could use several, the
owner picks one; each is named with its account.

**Where it lives.** On the chosen host the check also lists where the
repository can live (`owners`): the signed-in account first, then the
organisations it belongs to, by name. On GitHub that is `GET user/orgs`; on
GitLab, the groups the account holds at least the Developer role in (`GET
groups?min_access_level=30`), by their full path, subgroups included,
since Developer is the lowest role a group can let create projects. One
page of 100 is read, and a full page says so (below). With the account alone there is nothing to choose and
the page reads as it always has. With more, the owner picks one and the
page checks again with `owner=`; under an organisation the sentence names
both: "GC will create a private repository, pantry-pal, on GitHub under
octo-org, as mona, when you approve." Two values, never mixed: the
account stays in every sentence about who is signed in ("as mona", git
signed in as another account than mona), and the owner is used wherever
the repository is named: `octo-org/pantry-pal`, the read for a taken name,
the origin, its URL, the marker, the CI read. An owner the check does not
offer is refused before it reaches any request to the host, since it goes
into the host's paths and only an exact match with the list passes: "GC
doesn't create repositories under evil-org on GitHub: choose one of the
owners it offers."

A check or a press that names no owner gets the one GC remembers for this
plan and name on that host: its marker's (below, "The press"), whether or
not the host was asked yet, the half-made folder included; else the
signed-in account. One exception: a marker that remembers an account's
own name (mona) is the default for another signed-in account (lisa) only
once the host was asked, and then the pin's words say to sign gh in as
mona again; before that, lisa's own account is the default. The check
and the press resolve it the same way. The page's first check after a
load or a host change names no owner, so GC answers with the owner it
remembers; every later check (another name, Check again) names the owner
the picker shows: the owner's own pick, else the owner GC's last answer
named, and none when that answer named none and nothing was picked. The
press names the owner of the last ready check. So a page reloaded after
a refused press in octo-org checks, and tries again, in octo-org, never
quietly under the account, and a name typed after the reload stays
there. An older page sends no owner and gets the same. The check's `owner` is always null or one of `owners`: one GC
doesn't offer comes back as null, with GC's words.

When the list may be short, GC says why under its sentence
(`ownersNote`), with the way out where there is one; when it can't read
the list at all it offers the account alone. The note never holds
Approve, and under a pin (below), while the account that asked is signed
in, there is none, since there is nothing to choose:

- a classic GitHub token without `read:org` (or `user`) may not list
  them: its scopes say so before GC asks, or GitHub answers 403. "GC
  can't see your organisations on GitHub: gh's sign-in may not read them.
  To create the repository in one of them, run `gh auth refresh -h
  github.com -s read:org`, then check again."
- any other failure of that read: "GitHub didn't list your organisations
  just now, so GC offers only mona's own account: check again to see
  them." (On GitLab, "groups".)
- GitHub left out organisations whose single sign-on gh's sign-in isn't
  authorised for, and said so (its `X-GitHub-SSO: partial-results`
  header): "GitHub left out organisations that require single sign-on,
  since gh's sign-in isn't authorised for them: for each, sign in at
  https://github.com/orgs/<organisation>/sso, then run `gh auth refresh -h
  github.com` and check again." The header names the organisations by id
  alone, so the sentence can't name them.
- the host's reply held a full page of 100: "GC read only the first 100 of
  your organisations on GitHub, so one you belong to may be missing from
  the list." (On GitLab, "groups".) GC reads no further page.

Two notes can stand together, each sentence in turn. A token that merely
names no scopes (a fine-grained one, or glab's) gets no note of its own.

**An organisation missing from the list.** The list holds what gh's
sign-in can see. When GitHub leaves out organisations for single sign-on
it says so, and so does GC (above). Otherwise GC can't tell a hidden
organisation from one the account is not in, and says nothing of it: an
organisation that restricts OAuth apps hides itself from gh, and a
fine-grained token lists none (GitHub answers it with an empty list, and
such a token is bound to one owner). To use one, authorise gh for it, then
**Check again**:

- an organisation that restricts OAuth apps: on GitHub, open Settings →
  Applications → Authorized OAuth Apps → GitHub CLI and press **Grant**
  beside the organisation, or **Request** for one of its owners to
  approve;
- one that requires single sign-on: start a session on its sign-on page,
  `https://github.com/orgs/<org>/sso`, then authorise gh again with `gh
  auth refresh -h github.com`. GitHub lets an app into such an
  organisation only when it is authorised during an active session, so
  Grant alone doesn't help, and an app authorised before the first
  sign-on must be authorised again ("About authentication with single
  sign-on");
- a token given to gh by hand needs single sign-on authorised for the
  organisation on its own page (Settings → Developer settings → Personal
  access tokens, **Configure SSO**); a fine-grained one is better swapped
  for a classic token with `repo`, `workflow` and `read:org`.

On GitLab a group is listed only where the account holds at least the
Developer role.

Approve waits, and says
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
- taken on the host under the chosen owner ("taken on GitHub
  (mona/pantry-pal)", or "(octo-org/pantry-pal)"), unless it is the
  repository GC itself created for this plan; GC's own, shown as public,
  says what the press would ("GC made pantry-pal on GitHub, but GitHub
  shows it as public, … then check again.");
- asked of another host, under another account or for another owner, for
  this plan (below, "One host, one account and one owner");
- in an organisation, the account may not create private repositories
  there. GC reads the chosen organisation alone, never the others, and
  only for a repository not yet on the host. On GitHub that is `GET
  user/memberships/orgs/<org>`, then, for a member who is not one of its
  owners, `GET orgs/<org>`. A certain no waits:
  - an invitation not accepted yet: "mona is invited to octo-org on
    GitHub but hasn't joined yet, so GC can't create repositories there:
    accept the invitation (https://github.com/orgs/octo-org/invitation),
    then check again.";
  - the membership's own `permissions.can_create_repository` false, when
    GitHub shows it: "GitHub says mona may not create repositories in
    octo-org: ask an owner of octo-org to allow members to create private
    repositories (octo-org's Settings, under Member privileges), or
    choose another owner, then check again.";
  - members may not create private repositories, when GitHub shows the
    setting (`members_can_create_private_repositories` false, or, when
    that field is left out, `members_can_create_repositories` false):
    "octo-org lets only its owners create private repositories on GitHub,
    and mona is a member: ask an owner of octo-org to allow members to
    create them (octo-org's Settings, under Member privileges), or choose
    another owner, then check again."

  Which of these fields GitHub shows a member who is not an owner is not
  documented and was not seen (every account read for this is an owner):
  a field left out is no answer. An owner of the organisation may create
  whatever members may. A reply GC can't read is no answer, and the press
  goes on: its refusal is the backstop. On GitLab the groups list already
  says who may create projects in each group (`project_creation_level`):
  "no one" waits ("team lets no one create projects in it on GitLab: ask
  an owner of team to choose who may, in its Settings under General →
  Permissions and group features, "Minimum role required to create
  projects", or choose another owner, then check again."); any other
  level is left to the press, since the account's own role there would
  be a second read;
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
   `.git` naming the plan, the name, the host, the account and the owner
   (`gru-command-new-repo.json`).
3. *Writing its first page*: one commit, `README.md` = "# Pantry Pal" and
   "Planned in Gru Command.", added with `-f` (an ignore rule of the
   owner's never hides it), as GC (`Gru Command
   <gru-command@localhost>`), no hooks, no signing. Then the folder is
   renamed to the name, and an `origin` it has already must be this
   repository on this host: read before the host is asked.
4. *Putting it on GitHub* (or GitLab, or the self-hosted host's name): read first; when absent, the marker
   records that the host was asked, then it is created through
   `gh api` (`user/repos`, or `orgs/<org>/repos` in an organisation,
   `private=true`) or `glab api` (`projects`, `visibility=private`, with
   the group's id as `namespace_id` in a group), its description "Pantry
   Pal (Gru Command plan <id>)", nothing else of the plan. A refusal made
   nothing, so the marker's pin is released and another owner or host may
   still be chosen: GitHub's 403, and in a GitLab group GitLab's 400 whose
   namespace "is not valid" (its answer when the sign-in may not create
   projects there). Under the account it says "GitHub refused to create
   pantry-pal: gh's sign-in may not create repositories for mona. …"; in
   an organisation it names the ways out: "GitHub refused to create
   pantry-pal in octo-org: gh's sign-in may not create repositories there.
   An owner of octo-org can allow members to create private repositories,
   in octo-org's Settings under Member privileges. If octo-org restricts
   apps, open your GitHub Settings, under Applications → Authorized OAuth
   Apps → GitHub CLI, and grant it access to octo-org (or request it, for
   an owner of octo-org to approve). If octo-org requires single sign-on,
   sign in at https://github.com/orgs/octo-org/sso, then run `gh auth
   refresh -h github.com`. Then try again." In a GitLab group it points at
   the group's "Minimum role required to create projects". A GitHub
   organisation that answers 422 and makes nothing may mean the name or
   its rule on private repositories, and the answer doesn't say which, so
   both are named: "GitHub wouldn't create pantry-pal in octo-org: either
   GitHub doesn't take that name, or octo-org doesn't let gh's sign-in
   create private repositories there. Choose another name; if it fails
   the same way, ask an owner of octo-org to allow members to create
   private repositories (octo-org's Settings, under Member privileges),
   then try again."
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
   approval's id, the account and the owner, then intake reads the plan
   and the pipeline queues the heists in the new repository as with any
   approval. A record written before #805 names no owner and reads as its
   account.

The press's `repository` carries the owner the last check returned
(`{name, host, owner?}`); absent means the owner GC remembers, else the
signed-in account, as in the check. An owner GC does not offer is refused
at the first step, *Checking the name is still
free*, with nothing made.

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

**One host, one account and one owner.** Once GC asked a host for the
repository, it is that host's, under that account and that owner: the
check offers only that host and that owner, and another host, account or
owner is refused by name before anything is made there: "GC already asked
GitHub for pantry-pal as mona: check it on GitHub, or use another name.",
or, signed in as someone else, "GC already asked GitHub for pantry-pal as
mona: sign gh in as mona again (`gh auth switch --hostname github.com
--user mona`), then try again, or use another name.", or, for another
owner, "GC already asked GitHub for pantry-pal under octo-org, as mona:
put it under octo-org again, or use another name." These words come
before "GC doesn't create repositories under …", so a sign-in switched to
another account hears how to switch back even when the page still names
the old account as the owner. Under the pin, while the account that
asked is signed in, the check offers the pinned owner alone, with no
`ownersNote`; signed in as another account, it offers that account's own
list, with its note, beside the pin's words. The pinned host is
offered even when the managed repositories are on another host or its CLI
is signed out, and the pinned owner even when the host no longer lists it,
so the way back is always in the picker. A marker written before #805
names no owner: its owner is its account, so a half-made folder from
before an update finishes where it started. Before the host was asked, or
when it said no (no right to create, signed out, a name it won't take),
another host, account or owner is free; the owner the marker names stays
the default until a press under another owner rewrites the marker.
Picking another owner on the page changes nothing GC keeps: reloaded
before a press, the page gets the marker's owner again.

After the last step GC reads, without stopping for it, whether the host
lets CI run there: GitHub's Actions switch and allowed actions, GitLab's
CI/CD switch and runners. When the host says it can't, the words are kept
with `plan.repo-created` and the set-up card says them, in coral, until
the set-up is merged: "GitHub Actions is off for mona/pantry-pal, so its
CI can't run and the set-up heist can't pass: turn Actions on in
mona/pantry-pal's Settings, under Actions → General." (These words, and
the set-up card's below, name the repository by its owner:
octo-org/pantry-pal in an organisation.) A reply GC can't
read claims nothing; the set-up's own review is what proves CI runs.

When the set-up heist's pull request has CI that never started, the card
says why in plain words and what to do, from the host's own evidence: a
GitHub check run's annotation (the account's payments failed or its
spending limit needs raising) and GitLab's job `failure_reason`
(`ci_quota_exceeded`, `user_not_verified` or
`identity_verification_required`, `no_matching_runner` or
`runner_unsupported`). The GitHub poll reads the annotation of a failed
check run that carries annotations (bounded and control-free, and read
again only when its count changes); the GitLab poll reads the failed
pipeline's jobs once and keeps their reasons while the pipeline id and
status stay the same. The note stops once the set-up is merged, and a
later GitLab read failure leaves the last observation's reason standing.
After ten minutes with no CI observation at all, the card says "CI hasn't
run on mona/pantry-pal's pull request yet: check the repository's CI
settings in GitHub, then run the workflow again." The host's reason wins
over the setting read when GC made the repository, and that setting wins
over the ten-minute note.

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

### How the build stands

Once heists are handed over, GC says how each stands, from the records
their work leaves (`src/plans/build-status.ts`, pure; read by
`src/plans/build-status-reader.ts`). The types are in
`src/plans/build-status-types.ts`. A heist's status has its `state`, its
`words` (the owner's words, which the page shows on its card), the
`requirements` and How it works `steps` it builds, what it waits on, who
holds it (`heldBy`: the owner, Gru, Silas or GC) and why, its job, its pull
request, the version it was approved on, `changed` when the plan has
moved on since, and `conflictHeld: true` while its job is held for a plan
conflict (blocked with a live `plan-conflict` obligation,
`planConflictHeld`): the job archiving the plan bins. The status tells what is happening to the work, and says
beside it when the plan has moved on. Each state and the records that
prove it:

| State | Words | Proven by |
| --- | --- | --- |
| planned | `Not approved yet` | no approval of the plan handed it over |
| waiting | `Waiting on Shared list`; `Waiting for you to merge Shared list` when that one is ready for the owner; `…: Shared list has failed` | its pipeline entry has no job, and an entry it waits on has no merged job |
| queued | `Queued for the next free minion`; `Queued: Nefario checks its briefing first` | its entry has no job, all it waits on is merged; the entry's deferral is Nefario's |
| working | `A minion is building it` | its job is `dispatched` or `working` |
| with-perkins | `With Perkins` | its job is `delivered` or `in-review`, and the owner-ready gate does not pass |
| ready-to-merge | `Ready for you to merge` | the job is in review with a pull request, Perkins passed its exact head, and the branch reads open, mergeable and green: the same gate as FOR YOU's ready card (`ownerReadyRow`) |
| merging | `Passed: it is being merged` | that gate passes and GC merges it by itself, or the owner merged it with MERGE on BUILD |
| merged | `Merged` | its job is `merged` |
| failed | `Failed: GC could not start a minion on it` (the entry failed), `… it was cancelled before a minion started it`, `… its job was binned`, `… its pull request was closed without being merged` or `… it ended without a pull request to merge` (done) | the entry or the job |
| held | `Held by you: <the reason>`, `Held by Gru: …`, `Held by Silas: …` or `Held by GC: …` (whoever the newest `pipeline.held` names: Gru, Silas or GC by name, anyone else the owner; `heldWords`, which says `Held: …` where the reason already starts with the holder's name); `Held: its work is blocked: ask Gru what it needs` (GC and its minion both block jobs, and neither is named); `Held: Gru parked it: ask Gru why, or to start it again` (only Gru parks a job); `Held by you: its pull request was closed without merging. Open it again on GitHub and the work goes on, or ask Gru to bin the job; then you can approve this heist again`; or `Held: GC …` when GC cannot read it (a lost queue entry or job) | the entry's hold, the job's `blocked` or `parked`, the newest observation of its pull request (closed, not merged), or a record missing |

**When the plan moves on.** A heist handed over keeps its state, words,
job and pull request whatever a newer version says: its work goes on as
approved. When the newest version reads it differently (its identity,
`planEntryIdentity` of the entry's briefing, differs from
`planVersionIdentities` of the version: the hand-off's own rule),
`changed` says so beside it: "Approved as version 1 read it; version 2
changes it: ticking it queues the change" for work no minion started (or
that stopped), and "Being built as version 1 read it; version 2 changes
it: ticking it queues the change" or "Merged as …" for work a minion
started, which the Plan page ticks for a follow-up. "Being built" goes
also for a held heist a minion had started.

**A change approved beside the work.** Ticking a changed or started heist
hands its change over as a new entry (a follow-up), while the work as
approved may still run. A heist then shows the oldest of its entries that
is not settled (merged, failed or cancelled), or the newest once all are,
and the next one stands beside it in `changed`: "Being built as version 1
read it; version 2's change follows once this is merged" (or "is also
being built", "is also ready for you to merge" while both run at once,
until the change waits for the work it changes). Once the work as approved
is merged, the change is shown, with its own state: "Merged as version 1
read it; version 2's change is being built". Whatever the pair, the line
says how the other approval stands, the older first (`pairWords`): the
change's pull request with its link when it is ready ("…; version 2's
change is also ready for you to merge: <link>"), "Merged as version 1 read
it; version 2's change failed: its job was binned", "…; version 2's change
is already merged", "Version 1's work failed: …; version 2's change is
being built". A second approval that reads the heist as the first did is a
new try after it stopped ("An earlier try failed: …; the new try is being
built"). A follow-up whose base died reads failed: "…; version 2's change
failed too: the work it changes failed". A take-out is the dropped heist's
own change, named as such ("Merged as version 1 read it; version 2's
take-out is queued", "… is being built"), with its words saying it waits
for the earlier version to merge before taking it out or is queued to take
it out. A heist that came back is named beside its take-out ("Being taken
out as version 2 asked; version 3's new build follows once this is
merged"), and reads not approved yet once the take-out is merged and nothing
was handed over since. A heist counts as merged only when nothing of it is under way or
waiting. Each job finds its plan through its own entry, whichever approval
made it, so both jobs' rows on the board and Gru's wakes name the plan.

**A dropped heist.** A heist the newest version dropped stays, after the
plan's heists and out of the counts, while its work goes on, told in a
line of its own ("Offline ticks is no longer in the plan: your next
approval cancels it, and it waits on Live updates."); a dropped heist
ready for the owner says what to do: "Shared list is no longer in the
plan, but its pull request is ready for you to merge: merge it to keep the
work, or close it to let it go: <link>." One that started stays while a
take-out may be approved; once a take-out is handed over its entries are
shown as that change, and a merged take-out lets the dropped heist leave.
A take-out waiting on a follow-up that died can never start: the tick comes
back for the merged work under it, and approving it replaces that take-out.
Once it is merged or stopped it leaves the status. The counts and the
requirements' and steps' states are the newest version's heists only, but
for `ready`: it counts every pull request of the plan ready for the owner,
a dropped heist's and a change's too, so the band, the headline and FOR
YOU say the same number.

**A repository GC no longer manages.** Its records stay where intake put
them (`recordsPath`: the repository's place in the workspace), so what is
finished stays finished and what is ready stays ready, as FOR YOU offers
it; what would still need GC (waiting, queued, working, with Perkins) is
held: "GC no longer manages pantry: put it back in managed_repos in GC's
settings and restart GC (ask Gru how), so GC can go on with it". Where GC
can't find the records either, each heist says GC can't tell how it
stands, and the same way back.

**Automatic merging.** A heist GC merges by itself (#702) never claims to
wait for the owner. The reader asks `autoMergeHeadUntil` (`mergesItself`
in `src/main.ts`), the answer FOR YOU's `autoMergeHasHead` gives with the
moment it ends: once GC has merged the head, or asked GitHub to less than 5
minutes ago without an answer, or the owner merged it with MERGE on BUILD,
the heist is `merging` ("Passed: it is being merged") and is not counted among the owner's. While GC only waits (its
first day after the board showed the owner its question) or is stopped
(off, a hold, or any reason it leaves the head to the owner), the heist
says "Ready for you to merge", as FOR YOU offers it
([CONFIG.md](./CONFIG.md), "Automatic merging").

**One status for several heists.** A requirement, a step of How it works
or the plan shows one state for all the heists that build it, in this
order: failed, held, ready for you to merge, then planned, waiting, queued,
working, with Perkins, merging, merged (`HEIST_ATTENTION_ORDER`). Ready for
you to merge ranks above working: one step from done, it waits on nobody
but the owner. A dropped requirement is not shown.

**GC's lines.** The status ends with `lines` Gru can quote as they are:
"3 of 8 heists merged; 1 ready for you to merge.", then one sentence for
each heist not merged, what needs the owner first (failed, held, ready for
you, merging, with Perkins, building, queued, waiting: "Saved lists is
ready for you to merge: <link>.", "Sharing waits for you to merge Saved
lists."), then what a newer version changes, the dropped heists whose work
goes on, then "Not approved yet: …". The plan list carries the build in
numbers (`build`: `total`, `merged`, `ready`, `failed`, `held`, `started`,
`unreadable`, `approvable`, `agreeable`, and `doneAt` once every heist is merged; null
for a plan whose newest Blueprint has no build plan and nothing handed
over).

**When it was all merged.** Once every heist of the newest version is
merged, the summary's `doneAt` says when the last of them was: the newest
last change (`updatedAt`) of their merged jobs, the time BUILD's bands read
a merged job by. It is absent while a heist is not merged, when GC can't
read the build, when a job's time is not known, and from a GC older than
it; GC never makes one up. The board and the picker read it to tell a
plan settled today from a cold one ([On the board](#on-the-board)).

**Something to approve.** The summary's `approvable` is the owner's one
answer to whether something of the newest version waits to be approved
now: a heist the page opens ticked (never handed over, changed since —
started work too, for its follow-up — or moved by a dropped heist), or a
dropped heist to cancel, with an agreed Blueprint and a managed repository
(`canApprove`, `src/plans/build-rules.ts`). A stopped heist asks for no
approval, a take-out is off by default and never ticked by "all", and the
Blueprint's copy alone calls no one. FOR YOU (on BUILD and on PLAN),
"Where this stands" and the page read this one answer; absent means no.

**Something to agree.** The summary's `agreeable` (#808) is true exactly
when the build view's `agree.ready` is: the newest version is a draft that
carries its build plan and none of the agree rules holds, on a plan that is
not archived ("Agreeing the Blueprint on the page"). A planner turn does
not change it. BUILD's FOR YOU makes the "waits for you to agree it" row
from it for every plan, so PLAN's band, both PLAN tab counts, the picker
and the plans band count it as they count the build plan to approve;
absent means no.

**A plan GC can't read.** One plan whose records GC can't read shows
"GC can't tell how this build stands: ask Gru to look into it."
(`unreadable`, no heists, that one line; the band's Build plan step says
"GC can't tell how it stands" and FOR YOU offers nothing for it), and GC's
service log names the plan and the error, once until it changes: Gru reads
it there and tells the owner. The other plans are read as ever.

**What a read costs.** A read of every plan is one query per kind of
record, whatever the number of plans or heists: the approvals, the
pipeline entries, the jobs, and for jobs in review their newest event. A
repository is looked up once (`placeCachedRepoPath`: GC's git check), and
again only when its place changes (the workspace, its directory or its
`.git` read differently with `stat`), so a read runs no git. Each
approval is read from intake once and kept (an approval never changes), so
a new approval reads only itself; a version's heists are read once per
version, the cards' answer state once per read, and that version's holds
and limits are kept per version, answers and the started bases a change
builds on; a draft's `agreeable` is read only for a draft that carries a
build plan (the planner's parse of its agreed copy) and kept per version,
answers, the plan's own events and its heists' jobs' status; the owner-ready gate is read
once per job event (a GitLab read also when it grows old). Twenty plans,
one of 30 heists, read in about a millisecond once these are known.

**Live.** A page that has the plan open hears a `plan` event on its
stream when a heist of the plan changes state or words, when a card changes
whether anything can be approved, or when the plan gets a new version or
approval, and re-reads the build. What only time changes
(GC's merge request going unanswered for 5 minutes, a GitLab merge
request's evidence growing old) is heard by one timer, set at the earliest
moment any answer an open page shows can expire and set anew on each read;
none when nothing can. It is never set for more than ten minutes, because
a timer's clock stops while the computer sleeps: when it fires and nothing
has run out, it sets itself again. A refresh that fails is tried again
after 1, 2, 4 … seconds, up to ten minutes, and logged three times at
most; a good read starts afresh. Nothing polls.

**Gru** reads plans and never writes to them (`roles/gru.md`, "Plans and
their builds"): asked how far a plan is, he quotes its `lines`; a wish to
plan or change a plan goes to the Plan room; a conflict a minion reports
between its plan and the code goes to the owner. A wake about a job that
builds a plan's heist names them: `plan="Pantry Pal" heist="Shared list"
requirements="R1"`, before the row's detail and whole: on a long row the
detail, then the title, gives way, and the routing is never cut. The same
on Claude Code and Pi: it is text in his turn's message and plain HTTP
reads.

## Routes

All routes take the instance token (`Authorization: Bearer …`) and check it
before they read the request. A job token is answered `403
job_token_route_refused` like on any other route (#678), except on `POST
/api/jobs/:id/plan-conflict`, which takes the heist's own (`403
job_token_scope_refused` for another job's, `401 job_token_invalid` for one
GC did not mint since it started). Bodies are JSON objects of at most 1 MiB,
but for a picture's or a message with an owner attachment (14 MiB).

| Route | Who | Body | Result |
|---|---|---|---|
| `GET /api/plans` | page | | `{plans}`, each with `openQuestions`, `oldestWaitingAt` (when the card that has waited longest was asked; null when none waits or the plan is archived), `shape` (the current Blueprint's, read only from a document; null without one or for phase 1's Markdown), `build` (its build in numbers, "How the build stands"; null without a build plan), `conflicts` (open conflict cards, when there are any) and `conflictChange` (the version a conflict answer just wrote, when it waits to be approved) |
| `POST /api/plans` | page | `{name, repo?, game?}` | `201 {plan}`; a name is one line of at most 80 characters with a visible character (a name of only zero-width, format or combining characters is `400 plan_invalid`, as a heist's display name is); `game: true` is the owner's "This is a game" switch, only without `repo` (with one it is `400 plan_invalid`: a repository's mode is `[game_dev] repos`), and the plan comes back with `game` and `gameDev` (docs/GAME-DEV.md) |
| `GET /api/plans/:id` | both | | `{plan, blueprint, questions, waitingConflicts?, marks, notes, unreadableNotes, helpers, unreadableHelpers, research, unreadableResearch, researchSearch, films?, unreadableFilms?, pictures}`; `pictures` is every version, oldest first; `films` lists GC's camera runs for Research when there are any; `blueprint` is null until one is written; `questions` in asking order, each with `changedSinceBlueprint`; `waitingConflicts` names conflict reports waiting for a deck place when there are any; `notes` oldest first; `researchSearch` says whether this GC can search the web for Research (Claude Code) or only read pages the owner or it can name (Pi). The planner adds `?for=planner`: during her turn, what it shows becomes her turn's read, and it leaves out the notes in the tray, the Challenge runs (`helpers`), the Research runs (`research`) and films (`films`); any other `for` is `400 plan_invalid` |
| `POST /api/plans/:id/archive` | page | | `{plan}` |
| `POST /api/plans/:id/blueprint` | planner | `{document}` | `{blueprint, buildLimits}`; `buildLimits` is what GC can't hand to the minions as written ("Limits"); the version is recorded before they are worked out, so a failure to work them out is logged and leaves `buildLimits` out of a 200, never fails the write; a refused document answers `plan_invalid` with `problems` |
| `GET /api/plans/:id/blueprint/revisions` | page | | `{revisions: [{revision, createdAt, format}]}`, oldest first |
| `GET /api/plans/:id/blueprint/:n` | page | | `{blueprint}`, revision `n` as it was written |
| `POST /api/plans/:id/assumptions/:key/keep` | page | `{revision}` | `{mark}`; no turn; `blueprint_changed` when the assumption was reworded or taken back after `revision` |
| `POST /api/plans/:id/ideas/:key/star` | page | `{starred}` | `{mark}`, null once unstarred; no turn; starring an idea the current revision lacks is `blueprint_changed` |
| `POST /api/plans/:id/questions` | planner | `{questions: [card…]}` | `201 {questions}`; `blueprint_agreed` while the Blueprint is agreed |
| `POST /api/plans/:id/questions/:key/answer` | page | `{answer, note?, cardRevision}` | `{question}`; an owner's card answer wakes Margo in one coalesced turn for the deck (at once when no card waits, else after the quiet window), a conflict card answered "Leave the plan as it is" resumes the held minion with a directive |
| `POST /api/plans/:id/questions/:key/park` | page | | `{question}` |
| `POST /api/plans/:id/questions/:key/withdraw` | planner | | `{question}`; `card_in_blueprint` while a step names the card |
| `POST /api/plans/:id/questions/:key/settle` | planner | `{answer, note, cardRevision}` | `{question}` |
| `GET /api/plans/:id/messages?after=<id>` | page | | `{messages, turn, owed, owedAnswers}`; `after` reads only newer messages; `owed` counts the owner's messages no turn has answered and `owedAnswers` counts owner card answers her last finished turn has not read, conflict cards answered with a change that no version is drawn from yet, and the answers that alone hold a draft's agreement (`plannerOwedAnswers`; all offer Ask her again); an owner message may carry `media` |
| `POST /api/plans/:id/messages` | page | `{text, questionKey?, about?, media?}` (`media: {content_base64, name?}`, body at most 14 MiB, text may be empty with media) | `202 {message, turn}`; the planner's turn follows; `media_unsupported`, `media_too_large`, `media_full`, `plan_archived` |
| `GET /api/plans/:id/messages/:messageId/media` | page | | the bytes of the owner's picture or clip, its fixed type, `nosniff`, `default-src 'none'; sandbox`; `media_gone` |
| `POST /api/plans/:id/messages/retry` | page | | `202 {turn}`, or `nothing_owed` |
| `POST /api/plans/:id/notes` | page | `{text, on}` | `201 {note}`, in the tray; `blueprint_changed` when `on.revision` is not the latest version; `notes_full` |
| `POST /api/plans/:id/notes/send` | page | `{text?}` | `202 {message, notes, turn}`; the planner's turn follows; `no_notes` when the tray is empty |
| `POST /api/plans/:id/notes/:note/change` | page | `{text}` | `{note}`; `note_sent` or `note_closed` once it has left the tray |
| `POST /api/plans/:id/notes/:note/withdraw` | page | | `{withdrawn}`; `note_sent` or `note_closed` once it has left the tray |
| `POST /api/plans/:id/notes/:note/reopen` | page | | `{note}`, back in the tray; `note_not_closed` unless she closed it; `notes_full` |
| `POST /api/plans/:id/notes/:note/resolve` | planner | `{how, key?, reply}` | `{note}`; `note_unchanged` when no later version changed the part; `note_closed`; `note_not_found` for one in the tray |
| `POST /api/plans/:id/pictures/:key` | planner | the SVG (`Content-Type: image/svg+xml`), or `{title, description, content_base64}` (`application/json`) | `201 {picture, hints}`, the key's next version; `picture_invalid` with `problems`, `picture_unsupported`, `picture_too_large`, `pictures_full` |
| `POST /api/plans/:id/pictures/show` | planner | `{pictures}` | `{pictures}`, pinned: what her reply will show so far (at most 6, a clip alone) |
| `GET /api/plans/:id/pictures/:key/:n?theme=light\|dark` | page | | the bytes of version `n`: GC's SVG in that theme for a drawing; `picture_not_found`, `picture_gone` |
| `POST /api/plans/:id/challenge` | page | | `202 {run}`; its readers wait for a place for their session, then a review turn; `helper_busy` while another Challenge reads |
| `POST /api/plans/:id/research` | page | `{question, about}` | `202 {run}`; `about` is `{kind: "card", key, question}` or `{kind: "part", part, key, quote, occurrence, revision}`; the question goes out as it is; `research_busy` while two Research runs read on the plan |
| `POST /api/plans/:id/helpers/:run/stop` | page | | `{run}`; ends the reader or readers still waiting or reading (a Challenge's or Research's); `helper_not_found`, `helper_ended` |
| `POST /api/plans/:id/findings/:finding/sort` | page | `{how}` (`note` or `dropped`) | `{run, note}`: `note` is the note in the tray, null when dropped; `finding_not_found`, `finding_sorted`, `finding_part_gone`, `notes_full` |
| `POST /api/plans/:id/research/:run/sort` | page | `{how}` (`note` or `dropped`) | `{run, note}`: `note` is the note in the tray (`from: "research"`), null when dropped; `research_not_found`, `research_sorted`, `research_part_gone`, `notes_full` |
| `POST /api/plans/:id/research/:run/film` | page | `{url, kind}` (`kind`: `stills` or `clip`) | `202 {film}`; starts GC's camera on that exact address from the run's proposed shot list; `plan_invalid`, `research_not_found`, `film_no_shot_list`, `film_busy`, `planner_working`, `plan_archived` |
| `POST /api/plans/:id/films/:film/stop` | page | | `{film}`; stops the film run still going; `film_not_found`, `film_ended`, `planner_working` |
| `GET /api/plans/:id/stream` | page | | live events, see below |
| `GET /api/plans/:id/build` | page | | `{build: {planId, revision, shape, sha256, repo, holds, approvals, limits, heists, dropped, blueprintFile, status, newRepository, agree}}`: the newest version, whether the owner can agree it on the page now (`agree`: null without a Blueprint document or once it is agreed, else `{ready, words}`, "Agreeing the Blueprint on the page"), its build plan's sha256 (null without one), what holds heists now, the approvals so far, what is too large to hand over (follow-ups and take-outs measured with their bases, and a new repository's set-up rule), each heist's hand-over, its current entry, base, changes, `amend` when a held conflict job is amended in place, and what moves with it, dropped heists (their moves, same-work heists and whether a take-out is under way), the copy's path and whether it is current, how each heist stands (`status`: `heists`, `requirements`, `steps`, `summary`, `lines`; null without a build plan), and for a plan without a repository or one GC created `{suggested, creating, failure, created}` ("A plan without a repository") |
| `GET /api/plans/:id/build/repository?name=&host=&owner=` | page | | `{check: {name, host, kind, account, hosts, owner, owners, ownersNote, ready, words}}`: whether GC can create the repository by that name, on that host or the one it picks, under that owner or, with none, the one GC remembers for this plan and name (its marker's, asked or not; an account's own name is remembered for another signed-in account only once the host was asked), else the account, in GC's words; `owners` is the account first, then its organisations (GitLab: groups) by name, empty when the host has no sign-in, and under a pin, while the account that asked is signed in, the pinned owner alone; `ownersNote` says why that list may be short, never holding Approve, null under a pin while that account is signed in; `owner` is null or one of `owners`: one GC doesn't offer (not listed, or not the pinned one) is `ready: false` with `owner: null`; an empty `owner` or one over 200 characters is `400 plan_invalid`; only reads |
| `POST /api/jobs/:id/plan-conflict` | a heist's minion, or Gru for it | `{part, says, instead, proof, proposal?}` | `201 {planId, key, reportId, state, reportsLeft, again, detail}` (`200` for the same report again); `detail` says what to do next. Refusals and limits: "When the work and the plan disagree" |
| `POST /api/plans/:id/blueprint/agree` | owner, on the Plan page | `{surface: "plan-room", revision, sha256}` | `{revision}`: GC writes the version read again as the next one, agreed, and starts no planner turn; the same press again, or one on a version already agreed, writes nothing and answers 200 with that revision. Checked in this order: the body (`plan_invalid`, 400, or `build_owner_only`, 403), `plan_archived` (409), `agree_no_blueprint` (409), a version newer than the newest (`plan_invalid`, 400), pressed again or already agreed (200), `planner_working`, `build_stale`, `agree_cards_waiting`, `agree_notes_waiting`, `agree_answers_since`, `agree_no_build_plan`, `agree_redraw`, `build_changed` (409) ("Agreeing the Blueprint on the page") |
| `POST /api/plans/:id/build/approve` | owner, on the Plan page | `{surface: "plan-room", revision, sha256, selected, blueprintFile, repository?: {name, host, owner?}}` (`selected` names ticked heists and any ticked take-outs, `plan.take-out.<key>`; `owner` absent is the owner GC remembers, else the signed-in account) | `{approval, handedOver, cancelled, again, words}`: each heist handed over with its pipeline entry and state, the entries it cancelled, whether it was this approval again, and the words of its FEED row; refused while any planner turn runs ("From the plan to the build") |

"Who" says which side each route is for. Both hold the same instance
token. The planner's writes (`blueprint`, `questions`, `withdraw`,
`settle`, `resolve` and her two picture routes) are taken only while a turn of that plan is running, and refused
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

A card, and each of its options, may name `"pictures": ["<key>", …]`, and
a Blueprint document `"pictures": {"<section>": ["<key>", …]}`; both come
back pinned (`key@version`), and are left out when there are none
([Pictures](#pictures)).

A message is `{id, planId, author, questionKey, about, createdAt,
deliveredAt, body, media?}`, and `pictures` (pinned) on a reply that showed
some; `media` is an owner message's picture or clip
(`{kind, mediaType, bytes, name, width, height, addedBy, at}`). `author` is `owner`, `planner` or `notice` (GC saying
a turn could not start or stopped). `questionKey` is the card a message is
about. `about` is the part of the Blueprint an owner message is about:
`{kind: "step" | "assumption", key, intent: "change" | "ask", revision}`,
checked against that revision; a message has `questionKey` or `about`,
never both. The message that sends the tray has `about: {kind: "notes",
notes, revision}`, and only GC writes that one.
`deliveredAt` is set on an owner message once a turn that read it replied. `turn` is `{state, partial, answersWakeAt?}`: `idle`, `queued` or `thinking`, with `answersWakeAt` (ISO time) while a quiet window is armed for owner answers;
with what the planner has said so far in a running turn.

### The stream

`GET /api/plans/:id/stream` answers `text/event-stream` and stays open while
a page shows the plan. It needs the token in the `Authorization` header, so a
page reads it with `fetch`, not `EventSource`. Events, each with JSON data:

| Event | Data | Meaning |
|---|---|---|
| `turn` | `{type, state, partial, answersWakeAt?}` | sent first, then at every change of state, including a quiet window armed, cleared or fired |
| `delta` | `{type, text}` | the planner's next words in the running turn |
| `tool` | `{type, name}` | she started a tool: what she said so far was working talk, and her reply starts again after it |
| `plan` | `{type}` | something recorded about the plan changed, or a heist of its build changed state: read the plan, the conversation and the build again (the Plan room reads the plan list only for its menu and All plans: when either opens, and after a plan is started or archived) |

`type` repeats the event's name. Nothing is replayed. A page that reconnects
reads the plan and the messages after the last id it has. A page read that
fails is tried again after growing waits; a plan read but not drawn (a part
the page cannot draw) says "The plan could not be shown." with the error's
words and is not read again for it: the next read draws again. Reads run
one at a time, but one still out after 4 seconds when another is asked for
is let go and the next starts at once, so one hanging request never holds
her reply back for its 30-second timeout; a read let go is not a failure and
says nothing. Each read let go in a row doubles the next one's limit (8,
then 16 seconds) and the one after a third is let run to its answer, so a
link slow for every read still paints; a read that ends starts the limit
at 4 seconds again. A comment line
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
`blueprint_changed`, `blueprint_agreed` and `card_in_blueprint` (409);
for notes, Challenge and Research, `note_not_found`, `helper_not_found`,
`finding_not_found` and `research_not_found` (404), and `note_sent`, `note_closed`,
`note_not_closed`, `note_unchanged`, `note_from_challenge`, `note_from_research`, `notes_full`,
`no_notes`, `helper_busy`, `helper_ended`, `finding_sorted`,
`finding_part_gone`, `research_busy`, `research_sorted`,
`research_part_gone`, `film_busy`, `film_no_shot_list` and
`planner_working` (409), and `film_not_found` (404) and `film_ended`
(409);
`body_too_large` (413), `media_unsupported` (415), `media_too_large` (413),
`media_full` (409) and `media_gone` (410). Outside
those: `unauthorized` (401) and `not_configured` (503, no token set) before
anything is read, `method_not_allowed` (405), `not_found` (404) for a path
that is not a route, and `plan_failed` (500) for a fault inside GC, whose
cause is in the service log. Intake's own refusal, met on a build route,
keeps its code and status (`intake_invalid_plan`, 409, for one); its words
go to the caller only, as every refusal's do.

## Storage

Five tables ([LEDGER.md](./LEDGER.md)): `plans`, `plan_blueprints` and
`plan_questions` from migration 45, `plan_messages` from migration 46, and
`plan_marks` from migration 47, which also gave `plan_blueprints` its
`format` and `knew` (what each revision's writer knew of the answers),
`plan_messages` its `about`, and `plans` its `planner_read` (the newest
turn's read, and whether that turn still runs) and `planner_dealt` (the
read of the newest turn that ended well). Owner-answer wake claims live in
the event log, not a table: `wakeClaim` on `plan.question.answered` and
`plan.answer-wake.claimed`. Every write is a `LedgerApi`
transaction that also appends a `plan.*` event, so the board and any other
subscriber see a change only after it is committed. Notes, Challenge and
Research runs, film runs, pictures and owner uploads have no table: their
`plan.note.*`, `plan.helper.*`, `plan.research.*`, `plan.film.*`,
`plan.picture.*` and `plan.message.media.added` events are the record, and
the view folds them;
pictures' and owner uploads' files are under `data_dir`
([Pictures](#pictures)).

## What was kept from BMAD

Draft first with marked assumptions; an explicit open-question list; one
stakes question that sets the depth; pull the idea out before proposing;
stable requirement ids; architecture as a short spine; an independent
challenge; research on demand; replan when the build contradicts the plan.

Dropped: personas and party mode, technique catalogues, templates and
checklists, the helper scripts, and a separate document type per stage.

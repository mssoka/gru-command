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
3. **Build plan.** The Blueprint becomes an intake proposal and the owner
   approves it as today.

Planning never happens in the Gru chat. The planner is her own crew member
with her own conversation per plan.

## What exists today

This page describes what is built: the storage, the routes, the planner and
the Plan room page below. The hand-off to intake is a later step of #693
and is not built yet.

## The Plan room page

The owner plans on a page of its own, not in the Gru chat. The top bar of
both rooms carries a **PLAN | BUILD** switch under the title, where the
decorative tagline was: BUILD is the cockpit at `/`;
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
- **The Blueprint**: the current revision, as a formatted page.
- **Waiting on you**: the unanswered cards with her pick or assumption,
  **Answer the deck**, and **Decided**: every answered card with its
  answer and note, and a line when Margo recorded it from the
  conversation. An archived plan's open cards are listed without the
  coral "for you": nothing there can be answered.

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
- **What she is told about the cards.** Each turn lists the cards answered
  since the message she last read was written, with any note, and names the
  card when the owner's message was sent from one.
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
  parked or withdrawn, or the archive.

## The Blueprint

One document per plan, in Markdown, kept as numbered revisions. Earlier
revisions are kept. Writing it again with the same text changes nothing. The
body is at most 100 000 characters.

File names, identifiers and technical terms belong in the Blueprint. Only
the characters listed under "Refused characters" below are refused.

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

## Routes

All routes take the instance token (`Authorization: Bearer …`) and check it
before they read the request. A job token is answered `403
job_token_route_refused` like on any other route (#678). Bodies are JSON
objects of at most 1 MiB.

| Route | Who | Body | Result |
|---|---|---|---|
| `GET /api/plans` | page | | `{plans}` with `openQuestions` per plan |
| `POST /api/plans` | page | `{name, repo?}` | `201 {plan}` |
| `GET /api/plans/:id` | both | | `{plan, blueprint, questions}`; `blueprint` is null until one is written; `questions` in asking order |
| `POST /api/plans/:id/archive` | page | | `{plan}` |
| `POST /api/plans/:id/blueprint` | planner | `{body}` | `{blueprint}` |
| `POST /api/plans/:id/questions` | planner | `{questions: [card…]}` | `201 {questions}` |
| `POST /api/plans/:id/questions/:key/answer` | page | `{answer, note?, cardRevision}` | `{question}` |
| `POST /api/plans/:id/questions/:key/park` | page | | `{question}` |
| `POST /api/plans/:id/questions/:key/withdraw` | planner | | `{question}` |
| `POST /api/plans/:id/questions/:key/settle` | planner | `{answer, note, cardRevision}` | `{question}` |
| `GET /api/plans/:id/messages?after=<id>` | page | | `{messages, turn, owed}`; `after` reads only newer messages; `owed` counts the owner's messages no turn has answered |
| `POST /api/plans/:id/messages` | page | `{text, questionKey?}` | `202 {message, turn}`; the planner's turn follows |
| `POST /api/plans/:id/messages/retry` | page | | `202 {turn}`, or `nothing_owed` |
| `GET /api/plans/:id/stream` | page | | live events, see below |

"Who" says which side each route is for. Both hold the same instance
token. The planner's four writes (`blueprint`, `questions`, `withdraw`,
`settle`) are taken only while a turn of that plan is running, and refused
with `not_your_turn` otherwise; the page's routes are open to any holder of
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

A message is `{id, planId, author, questionKey, createdAt, deliveredAt,
body}`. `author` is `owner`, `planner` or `notice` (GC saying a turn could
not start or stopped). `questionKey` is the card a message is about.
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
`{error, detail}`, where `detail` says what to do instead: `plan_invalid` (400), `plan_not_found` and `question_not_found`
(404), `plan_archived`, `question_answered`, `question_changed`,
`question_withdrawn`, `deck_full`, `nothing_owed` and `not_your_turn` (409),
`body_too_large` (413). Outside
those: `unauthorized` (401) and `not_configured` (503, no token set) before
anything is read, `method_not_allowed` (405), `not_found` (404) for a path
that is not a route, and `plan_failed` (500) for a fault inside GC, whose
cause is in the service log.

## Storage

Four tables ([LEDGER.md](./LEDGER.md)): `plans`, `plan_blueprints` and
`plan_questions` from migration 45, `plan_messages` from migration 46. Every write is a `LedgerApi`
transaction that also appends a `plan.*` event, so the board and any other
subscriber see a change only after it is committed.

## What was kept from BMAD

Draft first with marked assumptions; an explicit open-question list; one
stakes question that sets the depth; pull the idea out before proposing;
stable requirement ids; architecture as a short spine; an independent
challenge; research on demand; replan when the build contradicts the plan.

Dropped: personas and party mode, technique catalogues, templates and
checklists, the helper scripts, and a separate document type per stage.

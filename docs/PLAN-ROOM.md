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

This page describes what is built. The storage and the HTTP routes below are
in place. The planner, the Plan room page and the hand-off to intake are
later steps of #693 and are not built yet.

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

"Who" says which side each route is for. Both hold the same instance token
today, so it is a convention, not a check.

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

A write looks its plan up before it reads the body, so an unknown or
archived plan is the answer whatever was sent. A refused plan request is
`{error, detail}`, where `detail` says what to do instead: `plan_invalid` (400), `plan_not_found` and `question_not_found`
(404), `plan_archived`, `question_answered`, `question_changed`,
`question_withdrawn` and `deck_full` (409), `body_too_large` (413). Outside
those: `unauthorized` (401) and `not_configured` (503, no token set) before
anything is read, `method_not_allowed` (405), `not_found` (404) for a path
that is not a route, and `plan_failed` (500) for a fault inside GC, whose
cause is in the service log.

## Storage

Three tables, added by migration 45 ([LEDGER.md](./LEDGER.md)): `plans`,
`plan_blueprints` and `plan_questions`. Every write is a `LedgerApi`
transaction that also appends a `plan.*` event, so the board and any other
subscriber see a change only after it is committed.

## What was kept from BMAD

Draft first with marked assumptions; an explicit open-question list; one
stakes question that sets the depth; pull the idea out before proposing;
stable requirement ids; architecture as a short spine; an independent
challenge; research on demand; replan when the build contradicts the plan.

Dropped: personas and party mode, technique catalogues, templates and
checklists, the helper scripts, and a separate document type per stage.

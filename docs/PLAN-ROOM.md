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
- `status` is `planning` or `archived`. An archived plan refuses every write
  with `plan_archived`.
- Ids are assigned by GC (`plan-` and twelve hex characters).

## The Blueprint

One document per plan, in Markdown, kept as numbered revisions. Writing it
again with the same text changes nothing. A write may name the revision it
was composed against (`expectedRevision`); if the Blueprint has moved on, the
write is refused with `revision_conflict` and nothing is lost. The body is at
most 200 000 characters.

The Blueprint is a document, so its text is not held to the plain-language
standard: file names, identifiers and technical terms belong here.

## The question deck

The planner puts cards in a plan's deck and the owner answers them. A card is
one of three kinds:

| Kind | What the owner sees | Answers |
|---|---|---|
| `options` | 2 to 4 choices, each with what it means, and the planner's pick | `option` (one of them), `your-call` |
| `keep` | something the planner assumed | `keep`, `change` (with what instead), `your-call` |
| `open` | a question for the owner's own words | `text`, `nothing` |

Rules the storage enforces:

- **Every `options` card carries the planner's pick** (`recommendedOption`)
  and why (`recommendation`), so agreeing is one tap and "your call" always
  has something to record.
- **`your-call` is an answer.** The planner's pick, or her assumption, stands
  and is recorded as an assumption the owner can overturn.
- **Never asked twice.** A card is identified by a key the planner chooses
  (`data-storage`), unique in its plan. Asking an answered key again with
  different content is refused with `question_answered`, and the refusal
  carries the stored answer. Asking it again unchanged is a no-op, so a
  repeated call is safe. A key still unanswered takes the new wording.
- **A deck is short.** At most 8 cards may be unanswered at once. A batch
  that would exceed it is refused whole with `deck_full`; the planner decides
  the rest herself and marks it in the Blueprint as assumed.
- **Plain words on the card face.** The question, context, tag, options,
  recommendation and `keep` text are checked by `assertOwnerPlainText`
  (`src/notifications/owner-language.ts`): identifiers, hashes, config keys
  and paths are refused. Unlike a [FOR YOU](./FOR-YOU.md) card, GC's own
  internal words ("gate", "lane", "dispatch") are allowed, because here they
  may be the owner's product's words.
- **An answer can carry a note** of up to 1 000 characters in the owner's
  own words.
- **Nothing is final.** An answered card can be answered again; the event
  says `changed: true`.
- **Park.** The owner can put an unanswered card to the back of the deck
  (`parkedAt`). It stays unanswered.
- **Withdraw.** The planner can take back a card nobody answered. An answered
  card cannot be withdrawn.

## Routes

All routes take the instance token (`Authorization: Bearer …`). A job token
is refused on them like on any other route (#678). Bodies are JSON objects of
at most 1 MiB.

| Route | Who | Body | Result |
|---|---|---|---|
| `GET /api/plans` | page | | `{plans}` with `openQuestions` per plan, newest change first |
| `POST /api/plans` | page | `{name, repo?}` | `201 {plan}` |
| `GET /api/plans/:id` | both | | `{plan, blueprint, questions}`; `blueprint` is null until one is written |
| `POST /api/plans/:id/archive` | page | | `{plan}` |
| `POST /api/plans/:id/blueprint` | planner | `{body, expectedRevision?}` | `{blueprint}` |
| `POST /api/plans/:id/questions` | planner | `{questions: [card…]}` | `201 {questions}` |
| `POST /api/plans/:id/questions/:key/answer` | page | `{answer, note?}` | `{question}` |
| `POST /api/plans/:id/questions/:key/park` | page | | `{question}` |
| `POST /api/plans/:id/questions/:key/withdraw` | planner | | `{question}` |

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
has neither. An answer body is `{"answer": {"kind": "option", "optionId":
"shared"}, "note": "only if it stays cheap"}`.

A refusal is `{error, detail}`. `error` is one of `plan_invalid` (400),
`plan_not_found` and `question_not_found` (404), `plan_archived`,
`revision_conflict`, `question_answered`, `question_withdrawn` and
`deck_full` (409), `body_too_large` (413). `detail` says what to do instead.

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

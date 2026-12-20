# Gru's How it works drawings

When the owner asks Gru how something works, or for the flow of something,
Gru can answer with a drawing: the Blueprint's "How it works" diagram
(docs/PLAN-ROOM.md), posted in his chat as a card the owner opens, plays
step by step, and asks about one step at a time ("Ask Gru about this
step"). Owner, 2026-12-20: Gru draws it himself — no temporary plan, no
FOR YOU card.

Internally a drawing is an **explainer**; the owner reads **How it works**.
Margo's Blueprint draws what a plan intends; a drawing draws what exists, so
it names what Gru read (`sources`) and a wrong picture can be traced. A
drawing is never edited: a correction is a new drawing with a new id, and
the old card stays in the chat.

Code: `src/explainers/explainer-doc.ts` (the document and its parser, pure
so the page imports it), `src/explainers/server.ts` (the routes),
`LedgerApi.recordExplainer` / `getExplainer` (migration 50,
docs/LEDGER.md), `ChatServer.surfaceExplainer` and the step resolver in
`src/chat/about.ts` (docs/CHAT.md). Gru's instructions: `roles/gru.md`,
"How it works drawings".

## The document

`{ id, title, asked, sources, flow, createdAt }`:

| Field | What |
|---|---|
| `id` | made by GC: `exp-` and twelve lowercase hex digits |
| `title` | what the drawing shows, one line of 1–120 characters ("How a heist gets merged") |
| `asked` | the owner's question in their words, 1–300 characters (it may run over several lines), or null |
| `sources` | what Gru read to draw it: 1–12 entries of one line, 1–200 characters each, none twice (file paths, docs, "the board", a plan's name) |
| `flow` | `{ lanes, steps }`: the Blueprint's flow (`FlowLane`, `FlowStep`, `FlowBranch` in `src/plans/blueprint-doc.ts`) |
| `createdAt` | when GC stored it, ISO time |

The flow is held to every rule the Blueprint's flow is held to, with the
same words (`parseBareFlow`): one start, at least one end, every step
reached from the start and reaching an end, a `start` or `step` naming its
`next`, a decision with 2 or 3 labelled branches going to different steps,
an end leading nowhere, a lane on every step but a behind-the-scenes one,
the same kinds and icons, and the same checks with the behind-the-scenes
steps hidden; at most `FLOW_MAX_LANES` lanes and `FLOW_MAX_STEPS` steps. A
drawing has no plan around it, so a step's plan fields are fixed: `unsure`
is null and `decidedBy` and `requirements` are empty. A body may leave them
out (or send null or an empty list); any other value is refused by name.

Text is held to the Blueprint's rules too, at the write boundary: CRLF reads
as LF, a soft hyphen is dropped, control, invisible and text-direction
characters are refused (never silently removed), and each field is trimmed,
non-blank and bounded. What reaches Gru in a step's facts is also redacted
and bounded like every other fact block (`redactedText`).

## The routes

The instance token, as `Authorization: Bearer <token>`. A job token is
refused before any route here sees it (`403 job_token_route_refused`,
`src/job-token.ts`), as on the plan routes.

| Route | What |
|---|---|
| `POST /api/explainers` | draw `{title, asked?, sources, flow}`; the card goes into Gru's chat |
| `GET /api/explainers/:id` | the whole drawing |

Answers:

- `201 {id, title, steps, createdAt}`: stored, and the card is in the chat.
  `steps` counts the steps drawn by default (behind-the-scenes ones are not).
- `400 {error: "bad_explainer", problems: [{at, message}], more}`: every
  problem by its path in the body (`title`, `sources[2]`,
  `flow.steps[3].next`), up to the Blueprint's `BLUEPRINT_MAX_PROBLEMS`, with
  `more` counting the rest. Nothing is stored and no card is posted. A body
  that is not JSON is refused the same way, at `body`. The flow's roads are
  checked once its lanes and steps parse, as in the Blueprint.
- `413 explainer_too_large`: the body is over 512 KiB
  (`EXPLAINER_MAX_BODY_BYTES`; the largest drawing is about half that).
- `503 explainer_not_posted` with the stored `id`: the drawing was stored but
  the chat did not take its card (the service is stopping, or too many cards
  wait for a New chat to finish).
- `404 explainer_not_found`: no drawing has that id.
- `405 method_not_allowed`: a drawing is read with `GET` and never written
  to; `404 not_found` for any other path under `/api/explainers`.
- `400 bad_request`: the request stream itself failed before its body was
  read.
- `401 unauthorized`, `503 not_configured` as on every token route.
- `500 explainer_failed`: the request failed inside GC (a stored row that
  no longer parses, say); the service log has the cause.

## The card and "Ask Gru about this step"

After a drawing is stored, the chat logs the durable `explainer` frame
`{id, title, steps}`; with no chat to take it the route answers `503`. A
question about a step is a `user` frame with
`about: {kind: "explainer", id, step}`, resolved from the ledger by id;
unknown ids are refused before anything is logged. docs/CHAT.md has both.

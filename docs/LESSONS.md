# Book of Lessons

The operation's long-term memory: day-to-day journal entries are
distilled by the dream pass into a collated, deduplicated, **concise**
book of lessons. Briefings and directives then carry **pointers** into
it — never the text itself. An agent reads the pointed section on demand
at its location, so context stays small and the memory stays honest.

The mechanism ships with gru-command; the content accrues per user.

## The pipeline

```
deliberate capture          distillation              progressive disclosure
journal/*.jsonl      →      dream (Bob, due-based) →   bible/INDEX.md (≤1 KB)
  finding | ruling            dedupe + recurred        chapters/*.md (≤4 KB)
  observation                 provenance + caps        pointer lines in briefings
```

### 1. Journal (capture)

Append-only JSONL under `<data_dir>/journal/`, one file per source-day.
Entries are deliberate — nothing writes noise:

- **Gru** appends after incidents and decisions (the judgment trail).
- **Silas** appends ops observations from his sweeps.
- **Minions** may end a delivery report with an optional fenced
  `lessons` block; the host extracts it at settle.
- **Perkins** journals each posted review verdict's consolidated
  blockers as `finding` entries (source `perkins:<round>`, tags
  `repo:…`, `review:blocker`, `category:…`) — reviews are learning
  inputs, captured once per round, idempotently.
- **The owner** can append through the same API.

`POST /api/journal` with `{kind: 'finding'|'ruling'|'observation',
source: 'gru'|'silas'|'minion:<job>'|'owner', tags: [...], body}`.
`GET /api/journal?after=<seq>&limit=<n>` lists entries back. Both are
behind the pairing token, like every other mutating surface.

```json
{"seq":7,"id":"j-7","ts":"2026-09-23T18:22:31.000Z","kind":"finding","source":"gru","tags":["repo:x","topic:restarts"],"body":"…"}
```

### 2. Dream (distillation)

A cadence job, **due-based** (`[lessons]` `dream_interval_ms`,
`dream_on_boot`), shipping **weekly** since issue #451: the next pass is
due `lastDreamAt + interval`, read from the persisted dream state, so a
service restart inherits the running cadence instead of resetting it
(issue #221 — with a long interval and a service that restarts daily, a
boot-reset timer would never fire). The on-boot pass runs only when the
dream is already due, and a beat with no new journal entries never calls
the distiller. Bob reads the journal entries newer than the last dream,
merges repeats into their existing lesson (`recurred: N`, provenance
unioned), rewrites **only the affected chapters**, and enforces the caps
by trimming — never by appending journal text verbatim. Every lesson
cites its journal ids and dates.

The cursor only advances after a successful apply: a failed pass retries
the same entries at the next beat. Nothing new = no distiller call = no
model cost.

**The owner decides every update** (owner decision 2026-10-07). A pass
proposes instead of writing; nothing in the book changes until the owner
accepts in FOR YOU. The card says what the update does in plain words
(owner redesign 2026-11-26): a headline ("Gru wants to add 4 lessons and
update 11"), counts of new, updated, removed and cut-short lessons, and a
**Things to check** box that points at the parts worth a careful look —
lessons the chapter cap cuts short, removals, new lessons left out,
retired or renamed chapters, table-of-contents lines cut short. **See
what changes** opens the full review: every chapter and lesson the Accept
would write, each reworded lesson with its changes marked word by word
(in place for an edit, before and after side by side for a rewrite).
**Accept all** writes the update; **Reject all** keeps the book as it is
and consumes the batch. Every change the lesson writer made — a new
lesson, an updated one, a retired chapter — also has **Keep / Drop**;
**Save my choices** writes everything except what was dropped (a dropped
update keeps the old lesson, a dropped new lesson is left out, a chapter
whose every change is dropped stays as it is). Cuts and removals the
chapter cap forces are side effects, not choices. The server re-plans the
kept changes on the same book, and if they would cut or remove anything
the review did not show, nothing is recorded or written and the owner is
told what (HTTP 409 `proposal_overflow`). Bob also writes a one-sentence `overview` for the
owner in the same pass (no extra model call); the card and the review
show it as Gru speaking.

### 3. Bible (format)

Under `<data_dir>/bible/`:

- `INDEX.md` — hard cap (~1 KB): chapter list, one-line summaries,
  keyword tags. **The only part ever embedded in briefings.**
- `chapters/<slug>.md` — the chapters, with stable anchors. Each lesson
  is an `## <lesson-slug>` section (that heading **is** the anchor):

  ```md
  ## gru-shell-hang

  recurred: 2
  provenance: j-12@2026-09-23T18:22:31.000Z, j-27@2026-09-24T09:00:00.000Z

  Kill the shell before restarting the service.
  ```

- `README.md` — seeded documentation; `INDEX.md` ships as an empty
  template. The tree is machine-managed: corrections go through the
  journal and the next dream, never by hand.

### 4. Reference (injection)

Gru and Silas match task keywords against the index (v1: deterministic
grep-level matching, no embeddings) and the briefing/directive template
gains an optional section of pointer lines:

```
RELEVANT LESSONS (pointers only — read the section at its path on demand; nothing is inlined):
- read /path/to/bible/chapters/ops-restarts.md#gru-shell-hang (why: task mentions restart, shell)
```

A minion reads the pointed section with its own file tools when the task
needs it. Chapter bodies are **never** inlined into a briefing — a test
pins that. `GET /api/lessons?task=…` renders the same pointers for
callers that want them explicitly.

## Configuration

```toml
[lessons]
enabled = true               # false: no dream cadence, no pointer injection
dream_interval_ms = 604800000 # weekly; due lastDreamAt + interval; 0 disables the periodic pass
dream_on_boot = true         # boot pass only when the dream is already due
chapter_cap_bytes = 4096     # per chapter; the dream trims to fit
index_cap_bytes = 1024       # INDEX.md hard cap — the only embedded part
max_references = 3           # pointer lines per briefing/directive
daily_card_writer = true     # the Break Room card's daily line (below)
```

`enabled = false` disables the dream cadence and pointer injection; the
journal API stays available, because capture is deliberate and must
never be lost.

When the index cannot hold every chapter even after compaction, the
dream fails loud (the operator consolidates chapters or raises the cap):
the cap is the pressure that keeps the index worth reading.

## The Break Room card

The crew rail's Break Room shows one lesson a day (picked per UTC day from
the Book). The lesson as written means little to someone who never wrote
code, so the card leads with one sentence of plain wisdom that stands for
it (owner rulings 2026-12-19), and the lesson, word for word, and its
chapter sit one click away.

- **Who writes it.** Once per UTC day and lesson, one small session on
  Bob's runtime, model and thinking level sees the lesson alone. It is
  registered on Perkins's pool role, as Vector's sessions are, so the crew
  shows it as "daily card", never as a second Bob, and it never touches
  Gru's chat or resident Bob. It has no tools but
  `gc_submit_daily_card`, and answers in Gru's voice:
  about 1.5k tokens in and under 150 out. With a GIPHY key it also sends
  up to two GIF moods (one common word each, such as `oops` or `waiting`).
  The service runs it from its own timer (at start, then every 5 minutes
  while the day has no line), never while a board snapshot is built, and
  only when a session place and a review turn are free at that moment: it
  never waits for either, so it never holds up a minion.
- **What GC takes.** Checked in code, whatever the prompt said: one
  sentence of 20 to 140 characters and at most 22 words; letters, spaces
  and `, ' - — ; :` only, closing with `.`, `!` or `?`; no digits, no
  code-shaped or over-long word; no name but Gru, Bob or the minions; no
  word from the lesson's names, files or code words, the managed
  repositories, or a fixed list of tool words. A capital at a line start,
  after a list or heading marker, a colon or a quote mark opens a sentence
  rather than marking a name, and a fixed list of everyday words (`the`,
  `not`, `never`, `only`, `test`, `job`, `run` and their `-s` forms…) is
  never refused, even in a lesson that shouts them or builds code names
  from them. A mood is one lowercase word of 3 to 12 letters: one of a
  fixed list of about 40 reaction words, or a word the lesson and its
  chapter title never use, so a name written in lowercase never goes to
  GIPHY. A refusal says what to fix; a second refusal ends the session.
- **Where it is kept.** `<data_dir>/break-room/cards.json` (owner-only,
  written atomically, the last 14 entries), keyed by the day, the lesson
  and a hash of its text: an edited lesson is a new one, and a restart
  never pays for a line twice.
- **When it fails.** An error, a timeout (2 minutes) or two refusals: the
  card shows GC's own words for the lesson's mood (below) and the lesson
  is tried again an hour later, 3 tries a day at most; a try cut off by a
  restart counts. A usage limit is tried again an hour later and does not
  count. `daily_card_writer = false` (or `[lessons] enabled = false`)
  makes no call at all.
- **GC's own words.** Without a written line the card picks one of three
  sayings for the lesson's mood (oops, waiting, thinking, celebrate,
  confused or panic, read from a fixed word list, never from the lesson
  itself), by the day. They are plain wisdom, not a summary, and carry no
  byline.

## Failure modes (fail loud, never silent)

| Condition | Behavior |
|---|---|
| Malformed journal line | the read throws naming file:line; repair or remove it |
| Distiller cites unknown journal id | the pass fails; cursor unchanged; next beat retries |
| Distiller writes no output file | the pass fails loud; cursor unchanged |
| Chapter over cap | bodies trimmed, least-valuable lessons archived with provenance |
| Index over cap after compaction | the pass fails loud; chapters must consolidate |
| Dream disabled | journal still captures; no dream, no injection |

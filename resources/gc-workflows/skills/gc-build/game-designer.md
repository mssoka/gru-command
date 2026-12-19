# Game development: designer heists

This adds to the game development build playbook for a heist with the
`designer` task profile only.

## Decision boards

A designer heist can show the owner a choice as a native decision board on
the plan instead of describing it only in words:

- First post each still or clip with `POST /api/jobs/<your job id>/plan-pictures/<key>`
  and `Authorization: Bearer $GRU_JOB_TOKEN` (the job token GC puts in your
  environment; never read the instance token). A drawing is the SVG itself
  with `Content-Type: image/svg+xml` (GC's own reader refuses scripts,
  stylesheets, images, links and frames); a picture or clip is JSON
  `{title, description, content_base64}` with `Content-Type: application/json`
  (PNG, JPEG, GIF, WebP, WebM or MP4, at most 10 MB each). A job posts at most
  12 versions and 80 MB; the plan holds at most 60 versions and 200 MB. The
  same job, key and content again returns the same version.
- Then publish the board once with `POST /api/jobs/<your job id>/plan-board`
  and the same job token: `{"key": "...", "question": "...", "context": "...",
  "tag": "...", "recommendation": "...", "recommendedOption": "<option id>",
  "options": [{"id": "...", "label": "...", "consequence": "...",
  "tradeoffs": "...", "pictures": ["<key>@<version>"]}], "releases": ["<other heist key>", ...]}`.
  Give 2 to 4 genuinely different options, your recommendation first, with
  each option's consequence and what it gives up in plain words. Each option
  names 1 to 6 pictures pinned to their versions (or one clip alone). Omit
  `releases` to release the heists that wait directly on this heist, or name
  the coding heists the owner's choice should release. Publishing again with
  the same content is the same board; a reword while it waits bumps the card
  revision; once the owner has answered or a heist is terminal GC refuses.
- The owner compares the options, may add a note or ask for another take, and
  approves once: that records the choice and releases the named heists
  together. Never call the build approve route yourself; it is the owner's.
- Keep HTML, scripts, remote URLs, base64 or large text out of a board: GC
  shows only its own native board, and the pictures live in the plan's
  Pictures store.

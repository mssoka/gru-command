import { mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type FileChooser, type Page } from '@playwright/test';
import { pickFreePort, startRealService, type RealServiceHandle } from '../../test/helpers/real-service.mjs';
import { GruSessionPointer } from '../../src/chat/session-state.js';

/**
 * Real-server smoke (E5c): the REAL service (repo dist/main.js, real
 * config/token flow, real /ws contract) serving web/dist, with the Gru
 * runtime played by the offline claude CLI double — every reply echoes
 * the prompt as `echo: <text>` (test/helpers/claude-double.mjs).
 *
 * The service is managed HERE (not as a playwright webServer) so the
 * restart test can bounce it mid-flight: stopping the service drops
 * every socket (1001 going-away), which is the reconnect trigger —
 * the real server has no test control plane, and network emulation
 * does not cut loopback sockets.
 *
 * Chat texts deliberately avoid the double's sentinel words (crash,
 * error, garbage, partial, think, tool:, no-init, no-result-ok); the
 * `hold:<path>` sentinel is used ON PURPOSE to stall a reply until the
 * test releases it (deterministic unread-badge timing).
 */

/** Shared with test/helpers/real-service.mjs. */
const REAL_TOKEN = process.env.REAL_SERVICE_TOKEN ?? 'e2e-real-pairing-token';
const REAL_PORT = Number(process.env.REAL_SERVICE_PORT ?? 7790);

/** SPEC ruling 19 proof oracle: the claude double records the EXACT
 * prompt the agent received ({prompt, images}) — the agent-side receipt
 * for the full-gesture attach tests. Set before the service spawns. */
const DOUBLE_LOG = join(tmpdir(), `gru-e2e-double-${Date.now()}.jsonl`);
const JEV_FETCH_LOG = join(tmpdir(), `gru-e2e-jev-${Date.now()}.jsonl`);
const JEV_MODE_FILE = join(tmpdir(), `gru-e2e-jev-mode-${Date.now()}`);
const JEV_PRELOAD = join(import.meta.dirname, '..', '..', 'test', 'helpers', 'jev-fetch-double.mjs');
process.env.CLAUDE_DOUBLE_LOG = DOUBLE_LOG;

type AgentInvocation = { prompt: string; images: number; argv: string[] };

/** The newest invocation the agent-side double logged whose prompt carries
 * `text` — the one this test sent. Never just the log's last line: a
 * background service turn (a wake, an awareness pass) that ends after the
 * reply would be "last" and make the receipt depend on test order (#402).
 * Only the final line can be one a concurrent turn is still appending (not
 * a record yet); any earlier unparseable line is a corrupt log and throws. */
function newestInvocationContaining(text: string): AgentInvocation | null {
  let content: string;
  try {
    content = readFileSync(DOUBLE_LOG, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; // no turn has ended yet
    throw error;
  }
  const lines = content.split('\n');
  const last = lines.length - 1;
  for (let index = last; index >= 0; index -= 1) {
    const line = lines[index]!;
    if (line === '') continue;
    let record: AgentInvocation;
    try {
      record = JSON.parse(line) as AgentInvocation;
    } catch (error) {
      if (index === last) continue; // torn: still being appended
      throw error;
    }
    if (record === null || typeof record !== 'object') {
      throw new SyntaxError(`double log line ${String(index + 1)} is not a record: ${line.slice(0, 80)}`);
    }
    if (typeof record.prompt === 'string' && record.prompt.includes(text)) return record;
  }
  return null;
}

/** Waits (bounded) for the double to log the invocation carrying `text` —
 * it appends at turn end, which can trail the rendered reply — and returns
 * exactly the record the poll observed. Every probe text in this file is
 * unique to its test. */
async function agentPromptContaining(text: string): Promise<AgentInvocation> {
  // Assigned inside the poll callback, so typed explicitly (no narrowing).
  let found = null as AgentInvocation | null;
  // An unreadable or corrupt log ends the poll at once and is rethrown —
  // expect.poll would otherwise retry a throwing callback for the whole
  // timeout and report only its generic message.
  let fatal = null as Error | null;
  await expect
    .poll(() => {
      try {
        found = newestInvocationContaining(text);
      } catch (error) {
        const what = error instanceof SyntaxError ? 'has a corrupt record' : 'is unreadable';
        fatal = new Error(`claude double log ${DOUBLE_LOG} ${what}: ${String(error)}`, { cause: error });
        return true;
      }
      return found !== null;
    }, {
      message: `double logged a prompt carrying ${JSON.stringify(text)}`,
      timeout: 15_000,
    })
    .toBe(true);
  if (fatal !== null) throw fatal;
  // Invariant: the poll only passes with a record or a fatal error.
  if (found === null) throw new Error(`no double log record carries ${JSON.stringify(text)}`);
  return found;
}

let service: RealServiceHandle | null = null;
// Durable dirs owned by THIS file: captured at boot so afterAll can
// always clean up, even when a restart fails mid-test (service null).
let durableHome = '';
let durableWorkspace = '';

test.beforeAll(async () => {
  // keepHome: the home/workspace must survive stop() so the restart test
  // can reboot on the same durable state; afterAll removes them.
  writeFileSync(JEV_MODE_FILE, 'success', 'utf8');
  service = await startRealService({
    port: REAL_PORT,
    token: REAL_TOKEN,
    keepHome: true,
    decisionKey: 'E2E-FILE-CREDENTIAL-CANARY',
    nodeImport: JEV_PRELOAD,
    extraEnv: { JEV_FETCH_LOG, JEV_FETCH_MODE_FILE: JEV_MODE_FILE },
    reviewEnabled: false,
  });
  durableHome = service.home;
  durableWorkspace = service.workspace;
});

test.afterAll(async () => {
  await service?.stop();
  service = null;
  rmSync(durableHome, { recursive: true, force: true });
  rmSync(durableWorkspace, { recursive: true, force: true });
  durableHome = '';
  durableWorkspace = '';
  rmSync(JEV_FETCH_LOG, { force: true });
  rmSync(JEV_MODE_FILE, { force: true });
});

async function pair(page: Page, base = '/'): Promise<void> {
  await page.goto(base);
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(REAL_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

/** Pair on a phone viewport: the board is the DEFAULT view (SPEC ruling 11). */
async function pairMobile(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(REAL_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
}

/**
 * The double echoes the full prompt as `echo: <prompt>`. With service
 * awareness enabled (chat awareness rides prompts) a bounded digest can
 * precede the user's words, so match on the echo prefix AND the user's
 * text rather than the contiguous `echo: <text>` string. Filtering on
 * `.msg--gru` keeps user bubbles out.
 */
function echoReplies(page: Page, text: string): ReturnType<Page['locator']> {
  return page.locator('.msg--gru').filter({ hasText: 'echo:' }).filter({ hasText: text });
}

async function sendAndWaitReply(page: Page, text: string): Promise<void> {
  await page.locator('#chat-input').fill(text);
  await page.locator('#chat-send').click();
  await expect(page.locator('.msg--user', { hasText: text })).toBeVisible();
  // Awareness may prepend service context; match the echo with the user's words.
  const reply = echoReplies(page, text).last();
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
}

test('pair with the real token, send, streamed echo reply', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'real socket hello');
});

test('multi-line prompt rides the real socket intact (agent receives the newline)', async ({ page }) => {
  await pair(page);
  const line1 = 'first real line';
  const line2 = 'second real line';
  const input = page.locator('#chat-input');
  await input.click();
  await page.keyboard.type(line1);
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type(line2);
  await page.keyboard.press('Enter');
  await expect(page.locator('.msg--user', { hasText: line2 })).toBeVisible();
  const reply = echoReplies(page, line1).last();
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
  // The rendered user bubble keeps the newline (display side).
  const bubbleText = await page.locator('.msg--user .msg__text').last().textContent();
  expect(bubbleText).toBe(`${line1}\n${line2}`);
  // The composer cleared after the successful send.
  await expect(input).toHaveValue('');
  // AGENT-SIDE receipt: the double's prompt log carries the EXACT
  // composer text — the wire never flattened the newline.
  expect((await agentPromptContaining(`${line1}\n${line2}`)).prompt).toContain(`${line1}\n${line2}`);
});

test('real native compact preserves history and New chat starts unresumed behind a durable epoch', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'real context control old words');
  // The product's OWN pointer loader reads it: no copy of its shape rules
  // to drift (a corrupt pointer throws, naming the file).
  const pointer = new GruSessionPointer(join(durableHome, 'chat'));
  const readPointer = (): { readonly sessionFile: string; readonly epoch: number } => {
    const state = pointer.current();
    if (state === null) throw new Error(`no chat session pointer at ${pointer.file}`);
    return { sessionFile: state.sessionFile, epoch: state.epoch };
  };

  await expect(page.locator('#chat-compact')).toBeEnabled();
  await page.locator('#chat-compact').click();
  await expect(page.locator('.notice-line', { hasText: 'context compacted' })).toBeVisible();
  await expect(page.locator('.msg--user', { hasText: 'real context control old words' })).toHaveCount(1);
  const oldPointer = readPointer();
  const oldBytes = readFileSync(oldPointer.sessionFile);

  await page.locator('#chat-new').click();
  await page.locator('.gru-modal__confirm').click();
  await expect(page.locator('.msg--user', { hasText: 'real context control old words' })).toHaveCount(0);
  // The UI clears before the service has necessarily persisted the new
  // epoch pointer (the write is asynchronous): wait for the durable advance
  // rather than reading once — reading once made this test order/timing
  // sensitive (#402).
  // A transient read failure is retried. If the poll gives up, the failure
  // reports what the LAST poll saw — the epoch it read, or the read
  // failure it hit — and how many polls ran; the poll's own error stays
  // attached as the cause.
  let polls = 0;
  let lastPoll = 'no poll ran';
  const polledEpoch = (): number | null => {
    polls += 1;
    try {
      const { epoch } = readPointer();
      lastPoll = `read epoch ${String(epoch)}`;
      return epoch;
    } catch (error) {
      lastPoll = `read failed: ${String(error)}`;
      return null;
    }
  };
  const advanced = 'New chat never durably advanced the chat session epoch pointer';
  try {
    await expect.poll(polledEpoch, { message: advanced, timeout: 10_000 }).toBe(oldPointer.epoch + 1);
  } catch (error) {
    throw new Error(`${advanced} to ${String(oldPointer.epoch + 1)} within ${String(polls)} polls; the last poll ${lastPoll}`, { cause: error });
  }
  const freshPointer = readPointer();
  expect(freshPointer.sessionFile).not.toBe(oldPointer.sessionFile);
  expect(readFileSync(oldPointer.sessionFile)).toEqual(oldBytes);

  await page.reload();
  await expect(page.locator('.msg--user', { hasText: 'real context control old words' })).toHaveCount(0);
  await sendAndWaitReply(page, 'first real words in fresh epoch');
  const invocation = await agentPromptContaining('first real words in fresh epoch');
  expect(invocation.argv).toContain('--session-id');
  expect(invocation.argv).not.toContain('--resume');
});

test('reload keeps history from the real frame log (no duplicates)', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'remember this over the wire');
  await page.reload();
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect(
    page.locator('.msg--user', { hasText: 'remember this over the wire' }),
  ).toHaveCount(1);
  await expect(
    echoReplies(page, 'remember this over the wire'),
  ).toHaveCount(1);
});

test('service restart drops the socket; reconnect keeps history and flushes the typed word', async ({ page }) => {
  await pair(page);
  await sendAndWaitReply(page, 'before the restart');

  // Stop the real service: every client socket is closed (1001), the
  // client banners, and a typed word queues locally instead of being lost.
  await service!.stop();
  service = null;

  await expect(page.locator('#banners .banner')).toBeVisible();
  await page.locator('#chat-input').fill('typed while down');
  await page.locator('#chat-send').click();
  await expect(page.locator('.msg--user', { hasText: 'typed while down' })).toBeVisible();

  // Restart on the same durable state (frame log + session pointer live
  // in the home dir): the client re-auths from its high-water mark,
  // replays nothing it already saw, flushes the outbox, and the reply
  // streams. History reads exactly once throughout.
  service = await startRealService({
    port: REAL_PORT,
    token: REAL_TOKEN,
    home: durableHome,
    workspace: durableWorkspace,
    nodeImport: JEV_PRELOAD,
    extraEnv: { JEV_FETCH_LOG, JEV_FETCH_MODE_FILE: JEV_MODE_FILE },
    reviewEnabled: false,
  });
  await expect(page.locator('#banners .banner:visible')).toHaveCount(0, { timeout: 15_000 });
  const flushedReply = echoReplies(page, 'typed while down').last();
  await expect(flushedReply).toBeVisible();
  await expect(flushedReply).toHaveCount(1);
  await expect(page.locator('.msg--user', { hasText: 'before the restart' })).toHaveCount(1);
  await expect(page.locator('.msg--user', { hasText: 'typed while down' })).toHaveCount(1);
});

test('mobile viewport: board-first, corner bubble, sheet, unread badge over the real socket', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pairMobile(page);
  await expect(page.locator('#gru-fab')).toBeVisible();
  // The board (not chat) is the phone's landing view; the bubble opens chat.
  await expect(page.locator('#board-view')).toBeVisible();

  // Stall the reply (double `hold:` sentinel) so deltas arrive only
  // after the sheet is closed — the badge timing is deterministic.
  const releaseDir = `/tmp/gru-e2e-badge-${Date.now()}`;
  const releaseFile = `${releaseDir}/release`;
  const stalled = `hold:${releaseFile}`;

  await page.locator('#gru-fab').click();
  await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
  await page.locator('#chat-input').fill(stalled);
  await page.locator('#chat-send').click();
  await page.locator('#chat-sheet-grip').click();
  await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'false');

  // Release the stalled turn: deltas stream in while the sheet is closed.
  mkdirSync(releaseDir, { recursive: true });
  writeFileSync(releaseFile, 'go');
  await expect(page.locator('#chat-badge')).not.toHaveText('0');

  await page.locator('#gru-fab').click();
  await expect(page.locator('#chat-badge')).toHaveText('0');
  const reply = echoReplies(page, stalled).last();
  await expect(reply).toBeVisible();
  await expect(reply).not.toHaveClass(/msg--streaming/);
  rmSync(releaseDir, { recursive: true, force: true });
});

test('wrong token: fatal inline error, stays on pairing across reload', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  // The field starts EMPTY everywhere — no mock-token prefill to un-guess.
  await expect(page.locator('#pair-token')).toHaveValue('');
  await page.locator('#pair-token').fill('definitely-wrong');
  await page.locator('#pair-submit').click();
  await expect(page.locator('#pair-error')).toBeVisible();
  await expect(page.locator('#pair-error')).toContainText('unauthorized');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.reload();
  await expect(page.locator('#pairing-view')).toBeVisible();
  await expect(page.locator('#chat-view')).toBeHidden();
});

test.describe('board (E6)', () => {
  test('the real service wires Vector\'s raids block into the board: off by default, saying only that (#351)', async ({ page }) => {
    const response = await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, { headers: { authorization: `Bearer ${REAL_TOKEN}` } });
    expect(response.ok()).toBe(true);
    const snapshot = (await response.json()) as { vector?: unknown };
    expect(snapshot.vector).toEqual({ enabled: false, raidMode: 'proposed', maxRaidsPerDay: 2 });
  });

  test('seeded jobs render repo-grouped with lens chips; live push updates', async ({ page }) => {
    // Seed the ledger through the real write API.
    const base = { authorization: `Bearer ${REAL_TOKEN}` };
    const job = { id: 'e2e-board-job', repo: 'e2e-repo', title: 'Board e2e job', baseBranch: 'main' };
    const created = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs`, { headers: base, data: job });
    expect(created.status()).toBe(201);
    const round = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/rounds`, { headers: base, data: { jobId: job.id } });
    expect(round.status()).toBe(201);
    const lenses = (await round.json()).lenses as { lens: string; state: string }[];
    expect(lenses.length).toBe(9);

    await pair(page);
    await expect(page.locator('#board-view')).toBeVisible();
    // v5: each job card is its own grid cell and credits its repo on the face.
    const jobCard = page.locator('.board-job', { hasText: 'Board e2e job' });
    await expect(jobCard).toBeVisible();
    await expect(jobCard.locator('.board-job__repo')).toHaveText('📦 e2e-repo');
    // Collapsed by default; the round's 9 lens chips are behind the disclosures.
    await expect(jobCard).toHaveAttribute('data-expanded', 'false');
    await expect(jobCard.locator('.board-lens')).toHaveCount(0);
    await jobCard.locator('.board-job__toggle').click();
    await jobCard.locator('.board-round__toggle').click();
    await expect(jobCard.locator('.board-lens')).toHaveCount(9);

    // A status transition through the API pushes a fresh snapshot live.
    const blocked = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs/e2e-board-job/status`, { headers: base, data: { status: 'working' } });
    expect(blocked.status()).toBe(200);
    await expect(jobCard.locator('.pp-chip', { hasText: 'working' })).toBeVisible();
  });

  test('agent rail lists the gru session; transcripts open, search, page', async ({ page }) => {
    await pair(page);
    await sendAndWaitReply(page, 'board transcript probe');
    // The gru agent row (the live chat session) appears on the rail; its
    // transcript (claude-code raw-frame forensics) renders the turn.
    const gruRow = page.locator('#board-agents .board-agent', { hasText: 'gru' }).first();
    await expect(gruRow).toBeVisible();
    await gruRow.click();
    const drawer = page.locator('#transcript-drawer');
    await expect(drawer).toBeVisible();
    await expect(
      page.locator('.transcript-entry__text', { hasText: 'board transcript probe' }).first(),
    ).toBeVisible();
    await page.locator('#transcript-close').click();
    await expect(drawer).toBeHidden();

    // Seed a REAL session transcript (pi jsonl format) into the store and
    // bind a ledger agent to it — the full surface: list → open → search.
    const sessionsDir = `${durableHome}/sessions/gru/--e2e-transcript--a1b2c3d4`;
    mkdirSync(sessionsDir, { recursive: true });
    const sessionFile = `${sessionsDir}/2026-01-01T00-00-00-000Z_e2eseed.jsonl`;
    const header = { type: 'session', id: 'e2eseed', timestamp: '2026-01-01T00:00:00.000Z', cwd: '/tmp/e2e' };
    const userMsg = (id: string, parent: string | null, text: string) => ({
      type: 'message', id, parentId: parent, timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: text, timestamp: 1000 },
    });
    const asstMsg = (id: string, parent: string, text: string) => ({
      type: 'message', id, parentId: parent, timestamp: '2026-01-01T00:00:00.000Z',
      message: {
        role: 'assistant', content: [{ type: 'text', text }], api: 'demo', provider: 'demo', model: 'demo',
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop', timestamp: 2000,
      },
    });
    writeFileSync(
      sessionFile,
      [header, userMsg('m1', null, 'plan the launch'), asstMsg('m2', 'm1', 'on it, boss'), userMsg('m3', 'm2', 'find the secret sauce'), asstMsg('m4', 'm3', 'tracked on the board')]
        .map((entry) => JSON.stringify(entry))
        .join('\n') + '\n',
    );
    const headers = { authorization: `Bearer ${REAL_TOKEN}` };
    const agent = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/agents`, {
      headers,
      data: { id: 'e2e-seed-agent', role: 'gru', label: 'seeded transcript', sessionFile },
    });
    expect(agent.status()).toBe(201);

    // The seeded transcript appears in the transcripts list; open it
    // (v6: transcripts live behind the rail's second tab).
    await page.locator('#rail-tab-transcripts').click();
    const seedRow = page.locator('#board-transcripts .board-agent', { hasText: 'seeded transcript' });
    await expect(seedRow).toBeVisible();
    await seedRow.click();
    await expect(drawer).toBeVisible();
    await expect(page.locator('.transcript-entry__text', { hasText: 'plan the launch' }).first()).toBeVisible();
    // Search narrows with a snippet match.
    await page.locator('#transcript-search').fill('secret sauce');
    await expect(page.locator('.transcript-match', { hasText: 'secret sauce' }).first()).toBeVisible();
    await page.locator('#transcript-close').click();
    await expect(drawer).toBeHidden();
  });

  test('notification round-trip (E7 + routing split): a blocked job lands in the feed, never the bell; ack clears it', async ({ page }) => {
    // Seed a blocked job through the real API — the FYI derivation posts a
    // durable notification row server-side.
    const headers = { authorization: `Bearer ${REAL_TOKEN}` };
    const job = { id: 'e2e-ack-job', repo: 'e2e-repo', title: 'Ack round-trip job' };
    await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs`, { headers, data: job });
    await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs/e2e-ack-job/status`, { headers, data: { status: 'blocked' } });

    await pair(page);
    const bell = page.locator('#notification-bell');
    await expect(bell).toBeVisible();
    // Routing split: FYI (machine/feed) rows never ring the owner bell.
    await expect(bell).toHaveAttribute('data-unread', '0');
    await bell.click();
    const panel = page.locator('#notification-panel');
    await expect(panel).toBeVisible();
    const row = panel.locator('.board-notification', { hasText: 'e2e-ack-job blocked' });
    await expect(row).toBeVisible();
    // Opening the panel sent the shown receipt (proved on the record).
    const board = await (await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, { headers })).json();
    const seededRow = board.notifications.find((n: { title: string }) => n.title.includes('e2e-ack-job blocked'));
    expect(seededRow.shownAt).not.toBeNull();

    // The explicit feed control clears the row through the human ack. The
    // authoritative record is the truth; a fast snapshot push may re-render
    // the row into its 'seen' state mid-poll, so don't race the button text.
    await row.locator('.board-notification__ack').click();
    const after = await (await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, { headers })).json();
    const ackedRow = after.notifications.find((n: { title: string }) => n.title.includes('e2e-ack-job blocked'));
    expect(ackedRow.ackedAt).not.toBeNull();
    await bell.click(); // close the panel

    // A NEW FYI row arriving while paired stays off the owner's shoulder:
    // no toast (the FOR YOU band owns the live surface).
    const job2 = { id: 'e2e-ack-job-2', repo: 'e2e-repo', title: 'Toast probe job' };
    await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs`, { headers, data: job2 });
    await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs/e2e-ack-job-2/status`, { headers, data: { status: 'blocked' } });
    await bell.click();
    await expect(panel.locator('.board-notification', { hasText: 'e2e-ack-job-2 blocked' })).toBeVisible();
    await expect(page.locator('.toast', { hasText: 'e2e-ack-job-2 blocked' })).toHaveCount(0);
  });

  test('Gru escalates a typed owner decision to FOR YOU, the owner records a choice, and follow-through resolves it', async ({ page }) => {
    const headers = { authorization: `Bearer ${REAL_TOKEN}` };
    await pair(page);
    const bell = page.locator('#notification-bell');
    const unreadBefore = Number(await bell.getAttribute('data-unread'));
    const decision = {
      question: 'Approve the external merge route?',
      context: 'The pull request needs an owner-controlled integration route before anything moves.',
      recommendation: 'Approve it; keep the unrelated repair separate.',
      ifNothing: 'If you do nothing, nothing merges and the pull request stays open.',
      reservedClass: 'merge',
      whyNotDelegable: 'Every final merge stays owner-performed.',
      options: [
        { id: 'approve', label: 'Approve the merge route', consequence: 'Gru prepares the owner-controlled merge.' },
        { id: 'keep', label: 'Keep the pull request open', consequence: 'Nothing changes.' },
      ],
      discussion: false,
    };
    // A bare coordination note is refused; the ask must be a typed decision.
    expect(
      (await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/notifications/needs-owner`, {
        headers, data: { title: 'Owner decision probe', detail: 'Merge outside Gru authority' },
      })).status(),
    ).toBe(400);
    const unauthorized = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/notifications/needs-owner`, {
      data: { title: 'Owner decision probe', detail: 'evidence', decision },
    });
    expect(unauthorized.status()).toBe(401);
    const posted = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/notifications/needs-owner`, {
      headers, data: { title: 'Owner decision probe', detail: 'evidence', decision },
    });
    expect(posted.status()).toBe(201);
    const row = await posted.json();
    expect(row).toMatchObject({ routing: 'needs-owner', severity: 'error', decision: { reservedClass: 'merge' } });
    await expect.poll(async () => Number(await bell.getAttribute('data-unread'))).toBe(unreadBefore + 1);
    await expect(page.locator('.toast', { hasText: 'Owner decision probe' })).toHaveCount(1);
    await expect(page.locator('#chat-log .service-band', { hasText: 'Owner decision probe' })).toHaveCount(1);
    await bell.click();
    // The bell's copy of the shared card (the band renders the same
    // decision — the strict locator must pick one surface).
    const ownerRow = page.locator('#notification-list .board-notification', { hasText: 'Owner decision probe' });
    await expect(ownerRow).toBeVisible();
    await expect(ownerRow.locator('.board-notification__question')).toHaveText('Approve the external merge route?');
    await expect(ownerRow.locator('.board-notification__ack')).toHaveCount(0);
    const board = await (await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, { headers })).json();
    expect(board.notifications.find((item: { id: string }) => item.id === row.id).shownAt).not.toBeNull();
    // Record the choice, then record the follow-through: the two states are
    // distinct — 'decision recorded' is not completion.
    await ownerRow.locator('[data-action-id$=":option:approve"]').click();
    await expect(page.locator('#notification-list .board-notification', { hasText: 'Owner decision probe' })).toContainText('Decision recorded');
    const decided = await (await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, { headers })).json();
    const decidedRow = decided.notifications.find((item: { id: string }) => item.id === row.id);
    expect(decidedRow.decidedOption).toBe('approve');
    expect(decidedRow.resolvedAt).toBeNull();
    const followThrough = await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/notifications/${row.id}/disposition`, {
      headers, data: { detail: 'Owner-approved route prepared by Gru' },
    });
    expect(followThrough.status()).toBe(200);
    const resolved = await followThrough.json();
    expect(resolved).toMatchObject({ resolvedBy: 'gru', decidedOption: 'approve' });
  });

  test('the real service mounts the PR media API: token-locked, named refusals, metadata list (docs/PR-MEDIA.md)', async ({ page }) => {
    const base = `http://127.0.0.1:${REAL_PORT}/api/media`;
    const headers = { authorization: `Bearer ${REAL_TOKEN}` };
    expect((await page.request.post(base, { data: {} })).status()).toBe(401);
    const unknownJob = await page.request.post(base, {
      headers,
      data: { job_id: 'e2e-no-such-job', head_sha: 'a'.repeat(40), caption: 'Card', content_base64: 'iVBORw0KGgo=' },
    });
    expect(unknownJob.status()).toBe(404);
    expect(await unknownJob.json()).toMatchObject({ error: 'job_not_found' });
    await page.request.post(`http://127.0.0.1:${REAL_PORT}/api/jobs`, { headers, data: { id: 'e2e-media-job', repo: 'demo-repo', title: 'Media heist' } });
    const listed = await page.request.get(`${base}?job_id=e2e-media-job`, { headers });
    expect(listed.ok()).toBe(true);
    // The camera's latest run and the newest media coverage ride along (none yet).
    expect(await listed.json()).toEqual({ job_id: 'e2e-media-job', media: [], camera: null, coverage: null });
    expect((await page.request.get(`${base}/m-00000000-0000-0000-0000-000000000000`, { headers })).status()).toBe(404);
  });

  test('unauthenticated board API is a locked door', async ({ page }) => {
    const res = await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`);
    expect(res.status()).toBe(401);
    const bad = await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/board`, {
      headers: { authorization: 'Bearer nope' },
    });
    expect(bad.status()).toBe(401);
  });
});

test.describe('themes', () => {
  // Snapshot stability: the file's shared service carries a durable home,
  // so a full-suite run leaves earlier tests' frames, service bands and
  // board rows in the transcript — pixels the isolated baseline never
  // saw. Theme rendering is what this test proves, so it boots its OWN
  // hermetic instance (fresh home, free port) and pairs against it by
  // explicit URL: identical pixels in isolated and full runs.
  let themes: RealServiceHandle | null = null;
  let themesPort = 0;
  test.beforeAll(async () => {
    themesPort = await pickFreePort();
    themes = await startRealService({
      port: themesPort,
      token: REAL_TOKEN,
      requireWebDist: false,
      reviewEnabled: false,
      // The host's own free disk must not reach the pixels: below the
      // default 10 GB floor the service raises a disk incident that wakes
      // Gru, and the wake turn lands in the chat being captured.
      extraConfig: ['[worktrees]', 'min_free_disk_gb = 0'],
    });
  });
  test.afterAll(async () => {
    await themes?.stop();
    themes = null;
  });

  test('light default, dark toggle persists, both snapshotted', async ({ page }) => {
    await pair(page, `http://127.0.0.1:${themesPort}/`);
    await sendAndWaitReply(page, 'theme real check');

    // The whole-page capture must not race the board's owner band (the
    // chat wait above does not cover the board snapshot; observed as a RED
    // capture with the band missing while the DOM already had it).
    await expect(page.locator('#board-owner')).toBeVisible();
    await expect(page.locator('#board-owner .board-owner__clear')).toBeVisible();

    // The deploy check reads live build-vs-origin/main drift from the real
    // service, and in the cockpit it drives the whole health pill (its
    // summary, tint and the order of its checks): "current"/"N behind"
    // change with the head under test. Mask the pill so the theme
    // baselines stay deterministic across heads — the mock themes test
    // keeps the pill's theme coverage. The mask target must exist, so it
    // can never go silently dead again.
    const healthPill = page.locator('#command-health');
    await expect(healthPill).toBeVisible();
    await expect(healthPill.locator('.command-health__part[data-check="deploy"]')).toHaveCount(1);

    // Whole-page captures must be scroll-invariant (see the mock themes
    // test): pin the page origin before each capture.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    // Message times change every run: mask them too.
    const times = page.locator('.msg-stamp');
    await expect(times).toHaveCount(2);
    await expect(page).toHaveScreenshot('real-chat-light.png', { maxDiffPixelRatio: 0.02, mask: [healthPill, times] });

    await page.locator('#theme-toggle').click();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.locator('html')).toHaveClass(/dark/);
    await expect(times).toHaveCount(2);
    await expect(page).toHaveScreenshot('real-chat-dark.png', { maxDiffPixelRatio: 0.02, mask: [healthPill, times] });

    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);
  });
});

test('Settings recheck shows real degraded → recovered Jev state and resolved incident semantics', async ({ page }) => {
  const configFile = join(durableHome, 'config.toml');
  writeFileSync(configFile, '[decisions.jev]\nenabled = true\n', 'utf8');
  try {
    await pair(page);
    await page.locator('#settings-toggle').click();
    await expect(page.locator('#settings-view')).toBeVisible();
    // The modal owns the title: exactly one "Settings" heading renders
    // (the borrowed panel's own .lbl row is gone), and the classifier's
    // sub-label survives inside the body.
    await expect(page.locator('.gru-modal__title')).toHaveText('Settings');
    await expect(page.locator('.gru-modal__card .lbl')).toHaveCount(1);
    await expect(page.locator('#decisions-stamp')).toHaveText('READY');
    await expect(page.locator('#decisions-meta')).toContainText('file credential');

    writeFileSync(JEV_MODE_FILE, 'network-error', 'utf8');
    await page.locator('#decisions-recheck').click();
    await expect(page.locator('#decisions-stamp')).toHaveText('FALLBACK');
    await expect(page.locator('#decisions-summary')).toContainText('Deterministic fallback');

    writeFileSync(JEV_MODE_FILE, 'success', 'utf8');
    await page.locator('#decisions-recheck').click();
    await expect(page.locator('#decisions-stamp')).toHaveText('READY');
    await expect(page.locator('#decisions-recheck')).toBeEnabled();

    // The settings dialog is modal: close it before reaching past the
    // scrim for the notification bell.
    await page.locator('.gru-modal__close').click();
    await expect(page.locator('.gru-modal')).toHaveCount(0);
    await page.locator('#notification-bell').click();
    const incident = page.locator('.board-notification', { hasText: 'The optional decision helper is not responding' }).first();
    await expect(incident).toContainText('resolved');
    await expect(incident.locator('.board-notification__ack')).toHaveCount(0);
  } finally {
    writeFileSync(configFile, '[decisions.jev]\nenabled = false\n', 'utf8');
    await expect.poll(async () => {
      const response = await page.request.get(`http://127.0.0.1:${REAL_PORT}/api/decisions/status`, {
        headers: { authorization: `Bearer ${REAL_TOKEN}` },
      });
      return (await response.json()).status;
    }).toBe('disabled');
  }
});

test('missing-key enabled startup is durable degraded: a browser connected AFTER startup sees the actionable notice', async ({ page }) => {
  const port = await pickFreePort();
  const token = 'e2e-missing-key-token';
  // Enabled config with NO credential anywhere; OPENROUTER_API_KEY is
  // scrubbed from the child environment by the boot helper.
  const service = await startRealService({
    port,
    token,
    decisionsEnabled: true,
    nodeImport: JEV_PRELOAD,
    extraEnv: { JEV_FETCH_LOG, JEV_FETCH_MODE_FILE: JEV_MODE_FILE },
    reviewEnabled: false,
  });
  try {
    await page.goto(`http://127.0.0.1:${port}`);
    await expect(page.locator('#pairing-view')).toBeVisible();
    await page.locator('#pair-token').fill(token);
    await page.locator('#pair-submit').click();
    await expect(page.locator('#chat-view')).toBeVisible();
    // The Settings card shows the honest degraded state, never a ready badge.
    await page.locator('#settings-toggle').click();
    await expect(page.locator('#decisions-stamp')).toHaveText('FALLBACK');
    await expect(page.locator('#decisions-summary')).toContainText('credential');
    // The settings dialog is modal: close it before reaching past the
    // scrim for the notification bell.
    await page.locator('.gru-modal__close').click();
    await expect(page.locator('.gru-modal')).toHaveCount(0);
    // And the durable incident is on the authenticated BOARD surface for a
    // browser that connected after startup (no CLI-only error, no phantom
    // receipt). The panel lives inside #board-view — open it from the bell.
    await page.locator('#notification-bell').click();
    const degraded = page.locator('.board-notification', { hasText: 'The optional decision helper is not responding' }).first();
    await expect(degraded).toBeVisible();
    // Owner-only notice: the manual remediation is named, and no generic
    // Ack pretends to fix a degraded provider.
    await expect(degraded.locator('.board-notification__guidance')).toContainText('Fix the credential or setting named in Details');
    await expect(degraded.locator('.board-notification__ack')).toHaveCount(0);
  } finally {
    await service.stop();
  }
});

// ---------------------------------------------------------------------------
// The ONE attach flow (SPEC ruling 19) — FULL-GESTURE proof. The briefing
// rule: a UI flow that is green in the suite but dead in a real hand is
// the failure mode this lane must not repeat. Each leg performs the WHOLE
// gesture in a real browser against the real service: press attach →
// pick real material → chip appears → send → the AGENT receives a PATH
// (verified on the agent side via the double's prompt log, not just the
// UI). The on-disk leg carries the fails-pre-fix discriminator: a
// byte-copying implementation would land the file in uploads/ — it MUST
// stay empty.
// ---------------------------------------------------------------------------

test.describe('attach flow (SPEC ruling 19) — full gesture', () => {
  test('on-disk pick: attach → browse → pick a real file → chip → send → agent receives the PATH; uploads dir stays EMPTY (no byte copy)', async ({ page }) => {
    // Real material in the service's real workspace, on disk.
    mkdirSync(join(durableWorkspace, 'plans'), { recursive: true });
    const wsFile = join(durableWorkspace, 'plans', 'heist-plan.md');
    writeFileSync(wsFile, '# the plan\nsteal the moon\n', 'utf-8');
    // Browse resolves REALPATHS (containment) — macOS /var → /private/var.
    const realWsFile = realpathSync(wsFile);

    await pair(page);
    await page.locator('#chat-attach').click();
    await expect(page.locator('#attach-picker')).toBeVisible();
    await expect(page.locator('#attach-picker-path')).toHaveText('/'); // workspace root

    // FULL GESTURE: navigate into plans/, pick the real file.
    await page.locator('.attach-row--dir', { hasText: 'plans' }).click();
    const pick = page.locator('.attach-row--file', { hasText: 'heist-plan.md' });
    await expect(pick).toBeVisible();
    await pick.click();

    // The chip is ready-to-send.
    const chip = page.locator('#chat-chips .attach-chip', { hasText: 'heist-plan.md' });
    await expect(chip).toBeVisible();
    await expect(chip).toHaveAttribute('title', realWsFile);

    await page.locator('#chat-input').fill('read the plan');
    await page.locator('#chat-send').click();

    // Own bubble carries the chip; the reply echoes the delivered prompt.
    await expect(page.locator('.msg--user .attach-chip', { hasText: 'heist-plan.md' })).toBeVisible();
    await expect(page.locator('.msg--gru', { hasText: realWsFile })).toBeVisible();

    // AGENT-SIDE receipt (not just UI): the double's prompt log carries
    // the manifest with the absolute workspace path…
    const agentPrompt = await agentPromptContaining('read the plan');
    expect(agentPrompt.prompt).toContain('[attached files — read them yourself at these paths]');
    expect(agentPrompt.prompt).toContain(realWsFile);
    // …and NO image bytes were ever attached through the runtime.
    expect(agentPrompt.images).toBe(0);

    // FAILS-PRE-FIX DISCRIMINATOR (no byte copy): an implementation that
    // copied bytes would materialize the pick into uploads/ — it must
    // hold NOTHING for an on-disk attach.
    expect(readdirSync(join(durableHome, 'uploads'))).toEqual([]);
  });

  test('B2 fails-pre-fix discriminator — PHONE full gesture: attach → device button → chooser → chip → send → agent receives THAT path', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await pairMobile(page);
    await page.locator('#gru-fab').click();
    await page.locator('#chat-attach').click();
    await expect(page.locator('#attach-picker')).toBeVisible();

    // FULL PHONE ENTRY GESTURE: the visible device button must open the
    // chooser. Deleting its listener makes this promise time out and the
    // named B2 discriminator RED; driving the hidden input directly would
    // be the dock-drag-drop false green this lane exists to prevent.
    const chooserHandled = new Promise<void>((resolve, reject) => {
      const onChooser = (chooser: FileChooser): void => {
        page.off('filechooser', onChooser);
        void chooser
          .setFiles({
            name: 'camera-roll.png',
            mimeType: 'image/png',
            buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]),
          })
          .then(
            () => {
              clearTimeout(timer);
              resolve();
            },
            (error: unknown) => {
              clearTimeout(timer);
              reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
      };
      const timer = setTimeout(() => {
        page.off('filechooser', onChooser);
        reject(new Error('device button did not open a file chooser'));
      }, 5_000);
      page.on('filechooser', onChooser);
    });
    await page.locator('#attach-picker-device').click();
    await chooserHandled;

    const chip = page.locator('#chat-chips .attach-chip', { hasText: 'camera-roll.png' });
    await expect(chip).toBeVisible();
    // The ready chip appears with the upload; the busy placeholder clears
    // in the same settle. The composer refuses a send while an upload is
    // in flight ("one moment…"), so wait for the hand-off before clicking.
    await expect(page.locator('#chat-chips .attach-chip--busy')).toHaveCount(0);

    await page.locator('#chat-input').fill('what did I just shoot');
    await page.locator('#chat-send').click();
    await expect(page.locator('.msg--user .attach-chip', { hasText: 'camera-roll.png' })).toBeVisible();

    // The file EXISTS under the instance uploads dir (materialized).
    const uploadsDir = join(durableHome, 'uploads');
    const stored = readdirSync(uploadsDir).filter((name) => name.endsWith('camera-roll.png'));
    expect(stored).toHaveLength(1);
    const storedPath = join(uploadsDir, stored[0]!);

    // The sent path points AT it — the agent received THAT path.
    await expect(page.locator('.msg--gru', { hasText: storedPath })).toBeVisible();
    const agentPrompt = await agentPromptContaining('what did I just shoot');
    expect(agentPrompt.prompt).toContain(storedPath);
    expect(agentPrompt.prompt).toContain('(image)');
    expect(agentPrompt.images).toBe(0); // paths only, never bytes
    // Vision-capable runtime (claude declares images): no decline notice.
    await expect(page.locator('.notice-line', { hasText: 'Vision is unavailable' })).toHaveCount(0);
  });

  test('clipboard paste (Mac-screenshot class): paste bytes into the composer → materialized → chip → send', async ({ page }) => {
    await pair(page);
    await page.locator('#chat-input').click();
    await page.evaluate(() => {
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);
      const file = new File([bytes], 'paste-shot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      document
        .getElementById('chat-input')!
        .dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
        );
    });
    const chip = page.locator('#chat-chips .attach-chip', { hasText: 'paste-shot.png' });
    await expect(chip).toBeVisible();
    // Same hand-off wait as the device-picker leg: send is guarded while
    // the upload is still in flight.
    await expect(page.locator('#chat-chips .attach-chip--busy')).toHaveCount(0);

    // Attachment-only send: no typed words needed (empty text + chips).
    await page.locator('#chat-send').click();
    const uploadsDir = join(durableHome, 'uploads');
    const stored = readdirSync(uploadsDir).filter((name) => name.endsWith('paste-shot.png'));
    expect(stored).toHaveLength(1);
    await expect(
      page.locator('.msg--gru', { hasText: join(uploadsDir, stored[0]!) }),
    ).toBeVisible();
  });

  test('chips replay with history after reload (the durable log carries them)', async ({ page }) => {
    // Self-contained (review r1): no coupling to the earlier legs — this
    // test mints its own chip, reloads, and expects it back.
    mkdirSync(join(durableWorkspace, 'replay'), { recursive: true });
    writeFileSync(join(durableWorkspace, 'replay', 'replay-note.md'), 'replay me\n', 'utf-8');
    await pair(page);
    await page.locator('#chat-attach').click();
    await page.locator('.attach-row--dir', { hasText: 'replay' }).click();
    await page.locator('.attach-row--file', { hasText: 'replay-note.md' }).click();
    await expect(
      page.locator('#chat-chips .attach-chip', { hasText: 'replay-note.md' }),
    ).toBeVisible();
    await page.locator('#chat-input').fill('keep this chip');
    await page.locator('#chat-send').click();
    await expect(
      page.locator('.msg--user .attach-chip', { hasText: 'replay-note.md' }),
    ).toBeVisible();

    await page.reload();
    await expect(page.locator('#chat-view')).toBeVisible();
    // The chip replays on its user bubble from the durable frame log.
    // (History also legitimately carries earlier legs' chips — the
    // shared serial frame log — so no count assertions on those.)
    await expect(
      page.locator('.msg--user .attach-chip', { hasText: 'replay-note.md' }),
    ).toBeVisible();
  });
});

import { defineConfig } from '@playwright/test';
import { assertSafeTestServicePort } from '../test/helpers/real-service.mjs';

/**
 * Two smoke surfaces, one serial run:
 *
 *  - `mock`   — the dev-only mock socket (web/mock/server.ts) behind a
 *               vite preview proxy. Dev tooling; stays green.
 *  - `real`   — the REAL service (repo dist/main.js) serving web/dist on
 *               its own port with the real /ws socket, real token flow,
 *               and the offline claude CLI double as the Gru runtime
 *               (test/helpers/real-service.mjs — hermetic, no network).
 *               The service is TEST-managed (e2e/real-server.spec.ts
 *               boots/stops/restarts it) so the restart test can bounce
 *               it mid-flight.
 *
 * Serial workers: both servers' frame logs are shared state across tests.
 * snapshotPathTemplate keeps the committed E5 baseline names (no project
 * suffix); the real specs use distinct `real-*` snapshot names.
 */
const MOCK_PORT = 8788;
const PREVIEW_PORT = 4173;
const REAL_PORT = Number(process.env.REAL_SERVICE_PORT ?? 7790);
// Port-squat prevention (owner incident 2026-09-23): the e2e service is a
// test service — ephemeral or an explicit high-range override, never the
// instance port. Refuse before a single browser spec runs.
assertSafeTestServicePort(REAL_PORT, 'playwright real service');
assertSafeTestServicePort(MOCK_PORT, 'playwright mock service');
assertSafeTestServicePort(PREVIEW_PORT, 'playwright preview service');

export default defineConfig({
  testDir: './e2e',
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: [['list']],
  snapshotPathTemplate: '{snapshotDir}/{testFileName}-snapshots/{arg}-{platform}{ext}',
  // CI keeps a trace and a screenshot of every failing test so the workflow
  // can upload them (#402); local runs stay as fast as before.
  use: process.env.CI ? { trace: 'retain-on-failure', screenshot: 'only-on-failure' } : {},
  webServer: [
    {
      command: 'npm run mock',
      env: {
        GRU_MOCK_PORT: String(MOCK_PORT),
        GRU_MOCK_TOKEN: process.env.GRU_MOCK_TOKEN ?? 'dev-token',
      },
      port: MOCK_PORT,
      reuseExistingServer: false,
    },
    {
      command: `npx vite preview --port ${PREVIEW_PORT} --strictPort`,
      env: { GRU_MOCK_PORT: String(MOCK_PORT) },
      port: PREVIEW_PORT,
      reuseExistingServer: false,
    },
  ],
  projects: [
    {
      name: 'mock',
      testMatch: ['smoke.spec.ts', 'working-flavor.spec.ts', 'capture-viewer.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Lens-pill proof (ops-readiness-repair 2026-10-02): synthetic
      // WebSocket-seeded board snapshots only — no product/mock edits.
      name: 'lens-pills',
      testMatch: 'lens-pills.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Compact owner-first board proof (j-1064): synthetic WebSocket-
      // seeded snapshots; geometry at desktop/tablet/phone, no owner
      // control is ever clicked.
      name: 'pipeline-board',
      testMatch: 'pipeline-board.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Notification readability regression (owner release 2026-10-11):
      // synthetic WebSocket-seeded long-content fixtures; measured
      // overflow/contrast, keyboard Details, no side-effect requests.
      name: 'notification-readability',
      testMatch: 'notification-readability.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Crew-rail acceptance surface (isolated mock fixture): short
      // authored names, long/Unicode names and bounded rendering captured
      // for desktop/phone in light/dark. A dedicated project, like
      // lens-pills, so the capture run is a complete declared surface.
      // Its own output dir keeps the captures from being cleaned by a
      // later smoke run (each playwright invocation cleans its outputDir).
      name: 'crew-rail',
      testMatch: 'crew-rail.spec.ts',
      outputDir: 'test-results-crew',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The cockpit synthetic proof suite (health pill + KPI cards, which
      // replaced the slim strip): its own project so an unfiltered
      // `--project=mock` run keeps the base smoke/working-flavor roster.
      // The settle helper's self-test (#402) rides here: it needs no app.
      name: 'cockpit',
      testMatch: ['cockpit.spec.ts', 'settle-transitions.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Managed repository overview (owner-approved compact rows A):
      // synthetic WebSocket-seeded snapshots only (the dev mock's default
      // board is untouched); light/dark desktop+narrow geometry captures
      // land under the gitignored lane root. Its own output dir, same
      // reasoning as crew-rail.
      name: 'repo-overview',
      testMatch: 'repo-overview.spec.ts',
      outputDir: 'test-results-repo-overview',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Megaminion nesting proof: synthetic WebSocket-seeded snapshots;
      // specialists nest under their heist and never count as heists.
      name: 'megaminions',
      testMatch: 'megaminions.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The Break Room's daily card (owner rulings 2026-12-19): the mock's
      // break-room board mode, GIPHY routed in the browser (no live call);
      // and BUILD's one scrollbar with a busy crew rail (2026-12-20).
      // And each room's chat opening at its last message (#825).
      name: 'break-room',
      testMatch: ['break-room.spec.ts', 'rail-scroll.spec.ts', 'for-you-focus-scroll.spec.ts', 'chat-opens-at-end.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // FOR YOU "Add context or ask" (owner 2026-12-20): the mock's own
      // decision card, the chat socket resolving it from its id, a /__pulse
      // push over a draft.
      name: 'for-you-ask',
      testMatch: 'for-you-ask.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Book of Lessons proposal on a phone (owner decision 2026-10-07):
      // the card and its review sheet's real layout at 360/375/390 px. Synthetic
      // WebSocket-seeded snapshot + review fetch; no decision is clicked.
      name: 'lesson-proposal',
      testMatch: 'lesson-proposal.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The PLANS band and FOR YOU's plan row (#693 phase 2): the mock's
      // scripted planner asks, the mock board pushes on /__pulse; and the
      // band's build words once heists are handed over (phase 3).
      name: 'plans-band',
      testMatch: ['plans-band.spec.ts', 'plans-band-build.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The Plan room page (#693): the mock's plan routes and scripted
      // planner (web/mock/plans.ts) behind the preview's /plan address, and
      // its flow diagram, "How it works" (phase 2); and BUILD's layout on
      // PLAN (owner 2026-12-20).
      name: 'plan-room',
      testMatch: ['plan-room.spec.ts', 'plan-flow.spec.ts', 'plan-conflicts.spec.ts', 'plan-layout.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Gru's "How it works" (owner 2026-12-20): a drawing's card in Gru's
      // chat from the mock's /__explainer, the Blueprint's large view over
      // BUILD, Play, a step's panel, "Ask Gru about this step", a board push
      // and a reconnect while open, a phone and the dark theme.
      name: 'gru-flow',
      testMatch: 'gru-flow.spec.ts',
      outputDir: 'test-results-gru-flow',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The Blueprint page (#693 phase 2): keep, change, stars and Compare
      // against the mock's plan routes; the owner's notes and Challenge
      // (phase 4), and Margo's pictures (phase 5).
      name: 'plan-blueprint',
      testMatch: ['plan-blueprint.spec.ts', 'plan-notes.spec.ts', 'plan-challenge.spec.ts', 'plan-research.spec.ts', 'plan-pictures.spec.ts'],
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // Native decision boards (#745): compare/flip, full-size viewer with
      // reactions and pins, Ask for another take, one approval, FOR YOU
      // inline, desktop and phone, light and dark.
      name: 'plan-board',
      testMatch: 'plan-board.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // The build plan's waves (#693 phase 3): Approve, ticks, refusals and
      // what each heist is now, against the mock's build routes.
      name: 'plan-waves',
      testMatch: 'plan-waves.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      // A plan without a repository (#693 phase 3): Approve creates it,
      // against the mock's new-repository mode.
      name: 'plan-new-repo',
      testMatch: 'plan-new-repo.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      name: 'game-checklist',
      testMatch: 'game-checklist.spec.ts',
      use: { baseURL: `http://localhost:${PREVIEW_PORT}` },
    },
    {
      name: 'intake',
      testMatch: 'intake.spec.ts',
      use: { baseURL: `http://localhost:${REAL_PORT}` },
    },
    {
      name: 'real',
      testMatch: 'real-server.spec.ts',
      use: { baseURL: `http://localhost:${REAL_PORT}` },
    },
  ],
});

import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { bindBmadRuntime, inspectMaterializedBmadRuntime, loadBundledBmadRuntime, materializeBmadRuntime } from '../src/bmad/runtime.js';
import { runWorkflowRuntimeCli } from '../src/cli/workflow-runtime.js';
import { parseCoverageCarryRequest } from '../src/dispatch/review-source.js';
import { parseWorkflowManifest, WORKFLOW_ENTRYPOINTS, WORKFLOW_RESOURCE_DIR, WORKFLOW_SOURCE } from '../src/workflows/manifest.js';
import { bindWorkflowRuntime, createWorkflowRuntimeBinder, loadBundledWorkflowRuntime, renderWorkflow, workflowLauncherCommand, WorkflowResourceError, writeWorkflowManifest, type WorkflowContext } from '../src/workflows/runtime.js';

const repoRoot = join(import.meta.dirname, '..');
const cleanup: string[] = [];
afterAll(() => { for (const dir of cleanup) rmSync(dir, { recursive: true, force: true }); });
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'gc-workflows-')));
  cleanup.push(dir);
  return dir;
}
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' }).trim();
}
function fixture(name = 'app'): WorkflowContext {
  const root = temp();
  const projectRoot = join(root, name);
  mkdirSync(projectRoot);
  git(projectRoot, ['init', '-q']);
  writeFileSync(join(projectRoot, 'README.md'), '# fixture\n');
  git(projectRoot, ['add', 'README.md']);
  git(projectRoot, ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=fixture', 'commit', '-qm', 'fixture']);
  return { projectId: 'registered-17', jobId: 'j-42', projectRoot, worktreeRoot: projectRoot,
    artifactRoot: join(root, 'private', 'j-42'), knowledgeRoot: join(projectRoot, 'gru-output') };
}
function packageCopy(): string {
  const root = temp();
  cpSync(join(repoRoot, WORKFLOW_RESOURCE_DIR), join(root, WORKFLOW_RESOURCE_DIR), { recursive: true });
  return root;
}
function runtime() { return materializeBmadRuntime(loadBundledWorkflowRuntime(repoRoot), temp()); }
function textAt(snapshot: string, name: string): string { return readFileSync(join(snapshot, 'skills/gc-build', name), 'utf-8'); }

// Do not load at module scope: a missing package must fail the actual test, not silently collect zero.
describe('GC-owned workflow resources', () => {
  it('has a GC identity, ordinary local integrity, license/attribution and its own build verifier', () => {
    const bundle = loadBundledWorkflowRuntime(repoRoot);
    expect(bundle.id).toBe('gru-command-workflows@15');
    expect(bundle.manifest).not.toHaveProperty('upstream');
    expect(bundle.manifest).not.toHaveProperty('customization');
    expect(bundle.files.get('LICENSE')!.toString()).toContain('MIT License');
    expect(bundle.files.get('NOTICE.md')!.toString()).toContain('BMad Code, LLC');
    expect(bundle.manifest.entrypoints).toEqual(WORKFLOW_ENTRYPOINTS);
    const output: string[] = [];
    expect(runWorkflowRuntimeCli(['verify', repoRoot], (line) => output.push(line))).toBe(0);
    expect(output[0]).toContain(bundle.contentSha256);
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as { scripts: { build: string }; files: string[] };
    expect(pkg.scripts.build).toContain('node dist/cli/workflow-runtime.js verify .');
    expect(pkg.files).toContain(`${WORKFLOW_RESOURCE_DIR}/`);
  });

  it('edits templates and helpers with only a local manifest refresh, not an upstream install/archive', () => {
    const root = packageCopy();
    const before = loadBundledWorkflowRuntime(root);
    appendFileSync(join(root, WORKFLOW_RESOURCE_DIR, 'skills/gc-build/plan.md'), '\nGC-maintained planning rule.\n');
    appendFileSync(join(root, WORKFLOW_RESOURCE_DIR, 'scripts/render.mjs'), '\n// GC-maintained helper change.\n');
    expect(() => loadBundledWorkflowRuntime(root)).toThrow(/does not match its sha256/u);
    const lines: string[] = [];
    runWorkflowRuntimeCli(['manifest', root, '--version', '14'], (line) => lines.push(line));
    const after = loadBundledWorkflowRuntime(root);
    expect(after.id).toBe('gru-command-workflows@14');
    expect(after.contentSha256).not.toBe(before.contentSha256);
    expect(lines[0]).toContain('owned local resources');
    const invocation = renderWorkflow(materializeBmadRuntime(after, temp()), fixture());
    expect(textAt(invocation.snapshotDir, 'plan.md')).toContain('GC-maintained planning rule.');
    expect(existsSync(join(root, 'resources/bmad-runtime'))).toBe(false);
    expect(existsSync(join(root, '_bmad'))).toBe(false);
  });

  it('rejects missing, corrupt, undeclared and symlinked resources by name without ambient fallback', () => {
    const cases: Array<[string, (dir: string) => void, RegExp]> = [
      ['missing helper', (dir) => rmSync(join(dir, 'scripts/render.mjs')), /scripts\/render\.mjs/u],
      ['missing validator', (dir) => rmSync(join(dir, 'scripts/context.mjs')), /scripts\/context\.mjs/u],
      ['corrupt template', (dir) => appendFileSync(join(dir, 'skills/gc-build/small-change.md'), 'changed'), /small-change\.md.*sha256/u],
      ['undeclared', (dir) => writeFileSync(join(dir, 'extra.txt'), 'x'), /undeclared.*extra\.txt/u],
      ['prototype-named undeclared file', (dir) => writeFileSync(join(dir, 'toString'), 'x'), /undeclared.*toString/u],
      ['another prototype-named undeclared file', (dir) => writeFileSync(join(dir, 'constructor'), 'x'), /undeclared.*constructor/u],
      ['missing manifest', (dir) => rmSync(join(dir, 'runtime.json')), /missing runtime\.json/u],
      ['symlink', (dir) => { rmSync(join(dir, 'scripts/render.mjs')); symlinkSync(join(repoRoot, WORKFLOW_RESOURCE_DIR, 'scripts/render.mjs'), join(dir, 'scripts/render.mjs')); }, /symlink.*render\.mjs/u],
    ];
    for (const [label, mutate, message] of cases) {
      const root = packageCopy();
      mutate(join(root, WORKFLOW_RESOURCE_DIR));
      expect(() => loadBundledWorkflowRuntime(root), label).toThrow(WorkflowResourceError);
      expect(() => loadBundledWorkflowRuntime(root), label).toThrow(message);
      expect(() => loadBundledWorkflowRuntime(root), label).toThrow(/no ambient workflow fallback/u);
    }
    const root = packageCopy();
    rmSync(join(root, WORKFLOW_RESOURCE_DIR, 'skills/gc-build/review-prompts/verification.md'));
    expect(() => writeWorkflowManifest(root)).toThrow(/lacks required resource.*verification\.md/u);
  });

  it('rejects malformed identities, path declarations, omitted required helpers and broken reference closure', () => {
    const bundle = loadBundledWorkflowRuntime(repoRoot);
    for (const patch of [{ schema_version: 9 }, { id: 'bmad@latest' }, { version: 0 }, { name: 'external' }, { skills: [] }, { entrypoints: {} }, { files: { '../outside': '0'.repeat(64) } }]) {
      expect(() => parseWorkflowManifest(JSON.stringify({ ...bundle.manifest, ...patch }), 'fixture')).toThrow(WorkflowResourceError);
    }
    expect(() => parseWorkflowManifest('not-json', 'fixture')).toThrow(/not valid JSON/u);
    const root = packageCopy();
    appendFileSync(join(root, WORKFLOW_RESOURCE_DIR, 'skills/gc-build/plan.md'), '\n[[gc-resource:skills/gc-build/omitted-helper.md]]\n');
    expect(() => writeWorkflowManifest(root)).toThrow(/references missing.*omitted-helper\.md/u);
    const badContext = packageCopy();
    appendFileSync(join(badContext, WORKFLOW_RESOURCE_DIR, 'skills/gc-build/plan.md'), '\n{{context.unknown}}\n');
    expect(() => writeWorkflowManifest(badContext)).toThrow(/unknown context field unknown/u);
    const badPlugin = packageCopy();
    writeFileSync(join(badPlugin, WORKFLOW_RESOURCE_DIR, '.claude-plugin/plugin.json'), 'not JSON');
    expect(() => writeWorkflowManifest(badPlugin)).toThrow(/\.claude-plugin\/plugin\.json is not valid JSON/u);
  });

  it('resolves complete normal/small/review/planning routes from only packaged bytes and explicit context', () => {
    const context = fixture();
    const retained = runtime();
    for (const [route, entry] of Object.entries(WORKFLOW_ENTRYPOINTS)) {
      const invocation = renderWorkflow(retained, context, route as keyof typeof WORKFLOW_ENTRYPOINTS);
      expect(invocation.entrypoint).toBe(join(invocation.snapshotDir, entry));
      expect(invocation.snapshotDir.startsWith(context.artifactRoot)).toBe(true);
      expect(JSON.parse(readFileSync(invocation.contextFile, 'utf-8'))).toEqual({ ...context, runtimeId: retained.id, contentSha256: retained.contentSha256 });
      const sources = readdirSync(join(invocation.snapshotDir, 'skills'), { recursive: true, withFileTypes: true }).filter((file) => file.isFile());
      for (const file of sources) {
        const text = readFileSync(join(file.parentPath, file.name), 'utf-8');
        expect(text).not.toMatch(/\[\[gc-resource:|\{\{context\.|_bmad|bmad-build|bmad-review/u);
        for (const line of text.split('\n')) {
          for (const target of line.matchAll(new RegExp(`${invocation.snapshotDir}/skills/[A-Za-z0-9./-]+\\.md`, 'gu'))) {
            expect(existsSync(target[0]), target[0]).toBe(true);
          }
        }
      }
      expect(readFileSync(invocation.entrypoint, 'utf-8')).toContain(context.jobId);
    }
    expect(git(context.worktreeRoot, ['status', '--porcelain', '--untracked-files=all'])).toBe('');
    const snapshot = renderWorkflow(retained, context).snapshotDir;
    expect(existsSync(join(snapshot, 'skills/gc-build/SKILL.md'))).toBe(false);
    expect(existsSync(join(retained.skillsDir, 'gc-build/SKILL.md'))).toBe(true);
    expect(existsSync(join(context.worktreeRoot, '_bmad'))).toBe(false);
    expect(existsSync(context.knowledgeRoot)).toBe(false); // no premature repository writes
  });

  it('both routes preserve independent tracked review, reasoned fixes, verification and ordinary PR handoff without quotas', () => {
    const invocation = renderWorkflow(runtime(), fixture());
    const review = textAt(invocation.snapshotDir, 'review.md');
    const small = textAt(invocation.snapshotDir, 'small-change.md');
    expect(review).toContain('fresh, context-free reviewers');
    expect(review).toContain('actual run/session/pane identity');
    expect(review).toContain('reasoned disposition');
    expect(review).toContain('Re-engage independent reviewers');
    expect(small).toContain('genuinely independent adversarial reviewer');
    for (const text of [review, small]) {
      expect(text).toContain('No actionable findings.');
      expect(text).toContain('no total/per-phase tool-call ceiling');
      expect(text).not.toMatch(/find at least|finding floor|at most \d+ tool|minimum \d+ finding/iu);
    }
    expect(textAt(invocation.snapshotDir, 'present.md')).toContain('ordinary non-draft PR');
    expect(textAt(invocation.snapshotDir, 'present.md')).toContain('fallback or development PASS must never be presented as native READY');
    expect(textAt(invocation.snapshotDir, 'workflow.md')).toContain('small-change.md');
  });

  it('review commissions four lenses with fixed roles, sizes small-change review by risk and triages with one verdict per finding', () => {
    const context = fixture();
    const invocation = renderWorkflow(runtime(), context);
    const review = textAt(invocation.snapshotDir, 'review.md');
    const intent = textAt(invocation.snapshotDir, 'review-prompts/intent-alignment.md');
    const bullet = (lens: string): string => {
      const start = review.indexOf(join(invocation.snapshotDir, `skills/gc-build/review-prompts/${lens}.md`));
      expect(start, lens).toBeGreaterThan(-1);
      const rest = review.slice(start);
      return rest.slice(0, rest.search(/\n(?:- |\n)/u));
    };
    expect(review).toContain('The normal route uses all four lenses');
    // #678: every lens is a request read back, never re-sent while queued,
    // and counted only on its readback's word.
    const flatReview = review.replace(/\s+/gu, ' ');
    expect(flatReview).toContain('Give every review dispatch its own `request_id`');
    expect(flatReview).toContain('`GET /api/dispatch/jobs/<review job>/review-request` reads it back');
    expect(flatReview).toContain('A queued request stays queued: never send it again or commission a duplicate.');
    expect(flatReview).toContain('A `stopped` request (blocked, parked, or interrupted by a restart) may still be resumed: report it, never replace it.');
    expect(flatReview).toContain('only a `failed` request is replaced, by the lane that commissioned it, with a new request and a new job id');
    expect(flatReview).toContain('A lens counts as coverage only when its readback says `counts_as_coverage: true`');
    // #678: the lane authenticates with its own job token, never the instance token.
    expect(flatReview).toContain('`Authorization: Bearer $GRU_JOB_TOKEN`');
    expect(flatReview).toContain('Never read the instance `[auth]` token and never print the job token.');
    // #704: one call waits for the reviewers, and no other way is named.
    expect(flatReview).toMatch(/Wait for your reviewers with one call, never a loop of sleeps and readbacks of your own: `POST \/api\/dispatch\/jobs\/[^/\s`]+\/wait`/u);
    for (const outcome of ['settled', 'review_failed', 'review_stopped', 'limit', 'service_stopping']) expect(flatReview).toContain(`\`${outcome}\``);
    expect(flatReview).toContain('`report`: the reviewer\'s session transcript, whose last message is its report');
    expect(flatReview).toContain('Give the command a timeout longer than `wait_s`');
    // #704 round 1: what to do next for each outcome, and which ids go into the next wait.
    expect(flatReview).toContain('naming every review you are waiting for: a review the call does not name is not covered by its answer.');
    expect(flatReview).toContain('`limit`: nothing settled within `wait_s` (at most 540, default 100): call it again with the same body.');
    expect(flatReview).toContain('A `stopped` row with `resume` set was stopped by its provider\'s usage limit, and GC resumes it by itself: keep waiting for it.');
    expect(flatReview).toContain('then wait again naming the new job id in its place and every other review that has not delivered.');
    expect(flatReview).toContain('so its part is not covered and you may not replace it. Report it, naming its request id and state, and end your turn');
    expect(flatReview).toContain('Never name it in another wait: that wait answers at once.');
    expect(flatReview).toContain('A stop GC was to resume answers the same way once GC has checked it 30 minutes or more after it was due '
      + 'and still not resumed it, its row\'s `resume.overdue` true: treat it as stopped.');
    expect(flatReview).not.toMatch(/\bsleep\b(?! and)|\bpoll/u);
    const flatPresent = textAt(invocation.snapshotDir, 'present.md').replace(/\s+/gu, ' ');
    expect(flatPresent).toContain('Wait for it with the wait call');
    expect(flatPresent).toContain('`{ "ci_sha": "<full final head>", "wait_s": 540 }`');
    expect(flatPresent).toContain('a wait refused `409 ci_not_watched`');
    expect(flatPresent).toContain('wait again adding `"ci_after_seq"` set to the answer\'s `ci.observed_seq`, so the old result is not read again.');
    expect(flatPresent).toContain('If a full 540 s wait with `ci_after_seq` still says `ci.unseen` `no-newer-result`, GC has seen only the old result since: '
      + 'read the run on the code host yourself and act on what it says.');
    expect(flatPresent).toContain('A wait that ends at the full 540 s limit with `ci.state` `not-observed`, no `ci.unseen`, and `ci.observed_sha` that head '
      + 'means the code host reports no CI for it;');
    expect(flatPresent).toContain('A full 540 s wait whose `ci.unseen` is `read-failed` means GC cannot read the merge request: '
      + 'run the full checks and say why in the handoff.');
    expect(flatPresent).toContain('A wait whose `ci.unseen` is `no-pull-request` means GC found no pull request for the lane\'s branch, and it reads CI only on one: '
      + 'publish the head on its pull request and call it again; if it is published and a full 540 s wait still says so, run the full checks and say why in the handoff.');
    // Each lens is tied to its dispatch role: only the adversarial lens is blind.
    expect(bullet('adversarial')).toContain('"review_role": "blind"');
    for (const lens of ['edge-cases', 'verification', 'intent-alignment']) {
      expect(bullet(lens), lens).toContain('"review_role": "claims"');
      expect(bullet(lens), lens).not.toContain('"review_role": "blind"');
    }
    expect(bullet('adversarial')).not.toContain('"review_role": "claims"');
    // The path tracer gets no claims; the verification lens falsifies them.
    expect(bullet('edge-cases')).toMatch(/only: never the spec, intent, task list or author's explanation\. Commission it\s+with `"review_role": "claims"` and no `required_inputs`/u);
    expect(bullet('verification')).toMatch(/with the approved intent \(the ground truth\) and\s+the claims it falsifies \(the working spec's acceptance and tasks, or on the\s+small-change route the note's settled acceptance\) quoted in its brief/u);
    expect(review).toMatch(/Hand the edge-case lens the diff without knowledge-root paths/u);
    expect(review).toContain(`(\`${context.knowledgeRoot}\`), so a committed spec is not part of what it traces;`);
    expect(review).toMatch(/the other lenses, intent alignment included, review those files as part of the\s+change/u);
    expect(review).toMatch(/A change that\s+touches\s+only\s+knowledge-root\s+files\s+gives\s+the\s+edge-case\s+lens\s+no\s+code\s+to\s+trace:\s+record\s+it\s+as\s+not\s+applicable/u);
    expect(bullet('intent-alignment')).toMatch(/plus the verbatim owner-approved intent quoted into the brief; the brief never\s+adds the author's explanation, task list or self-review/u);
    expect(intent).toMatch(/surface at\s+which\s+the intent's\s+expectations\s+live/u);
    expect(intent).toMatch(/internal proxy/u);
    expect(intent).toMatch(/enumerated from the intent text alone\s+before you read the diff/u);
    expect(intent).toMatch(/Documents in the diff —\s+specs, decisions, notes — are part of the change: judge them against the intent\s+like code; they never settle what the intent means/u);
    // Risk sizes small-change review, is re-scored against the diff and raised lenses run on the same head.
    expect(review).toMatch(/`medium` adds the verification and\s+edge-case lenses, `high` uses all four, and an unrecorded risk counts as `high`/u);
    expect(review).toMatch(/A risk raised during review commissions the lenses it now requires on the same\s+head before review concludes/u);
    const small = textAt(invocation.snapshotDir, 'small-change.md');
    expect(small).toMatch(/the change's risk \(`low`, `medium`\s+or `high`: the business impact if it is wrong/u);
    expect(small).toMatch(/never lowered once a reviewer has run/u);
    expect(small).toMatch(/re-score the risk against that diff, raising it when the change reaches more\s+than step 1 expected/u);
    expect(small).toMatch(/`medium` adds the verification and edge-case\s+lenses, `high` uses all four/u);
    // Triage waits for every lens or records its failure; a failed blind report is never coverage.
    expect(review).toMatch(/Triage only after every launched reviewer has reported or ended without a report\./u);
    expect(review).toMatch(/A failed lens is a reviewer job that ended without a report \(crashed, cancelled,\s+refused or stopped\), reported its content missing or unreadable, or delivered a\s+blind report that `blind-coverage` does not read `qualifying: true`/u);
    expect(review).toMatch(/treat that\s+lens's coverage as missing until a replacement reports/u);
    // #636: a replacement or later re-review is incremental from the last head the lens covered, never a later one, and keeps every surface it flagged.
    const flat = review.replace(/\s+/gu, ' ');
    expect(review).not.toMatch(/never a narrower focused delta/u);
    expect(flat).toContain('A replacement or later re-review of that lens covers from the last head where it had counted coverage (or the base): that head is its `target_base` and `review_delta.last_reviewed_sha`, never a later head it did not cover, and every surface it flagged stays in scope through `prior_findings`. A lens that never had counted coverage is commissioned as a first round, with no `review_delta`.');
    expect(review).toMatch(/A failed blind report never counts as coverage, whatever `blind-coverage` says\. If\s+its replacement is refused `409 blind_coverage_owned`, do not retry in a loop/u);
    // #513: a delivered or dismissed failed report is released; only a live failed job is parked or binned.
    expect(review).toMatch(/service accepts a same-head replacement only once the failed report no longer owns\s+the coverage\. For a report that was delivered or dismissed \(job `delivered` or\s+`done`\), release it with `POST \/api\/dispatch\/jobs\/<failed job>\/blind-coverage\/release`\s+and `\{ "reason": "<why it cannot serve as a completed review>", "by": "gru" \}`: one\s+audited event, nothing else changes, and the replacement is admitted and names it in\s+`replaces`/u);
    expect(review).toMatch(/A failed job that is still `dispatched`, `working` or `in-review` cannot be\s+released; it must be parked or binned \(a blocked, parked or binned job is already\s+skipped, so the replacement is admitted without a release\)\. Decide after triaging the\s+other lenses: when fixes follow, commission the blind lens again on the new head;\s+otherwise release the failed report \(or, for a job that is still live, escalate to the\s+owner with its id until it is parked or binned\) and commission the replacement on the\s+then-current head/u);
    // A released report keeps `state: "qualifying"`, so the playbook names the boolean field.
    expect(review).toMatch(/unless `GET \/api\/dispatch\/jobs\/<review job>\/blind-coverage` reads\s+`qualifying: true` \(a released report keeps `state: "qualifying"` with `qualifying: false`\)/u);
    expect(review).toMatch(/Review stays incomplete until every required lens is covered;\s+only the edge-case lens on a knowledge-root-only change may instead be recorded\s+not applicable/u);
    // Exactly one defined verdict per finding.
    expect(review).toMatch(/Disregard any\s+severity a reviewer assigned/u);
    // #634: every finding carries a class, the triage row records it, and an unclear one counts as behaviour.
    expect(flat).toContain('Every lens finding declares its class: `behaviour` (the code does the wrong thing), `evidence` (the record does not match the code: counts, cited names, docs) or `process` (scope or manifest hygiene).');
    expect(flat).toContain('row id, reviewed head, class, verdict, evidence and a reasoned disposition for every finding');
    expect(flat).toContain('Keep the class the lens declared unless the evidence shows another, and log every change with its reason; a finding whose class is unclear counts as `behaviour`.');
    // #636: an unanswered prior finding is unreviewed by that lens.
    expect(flat).toContain("A lens report in a round after the first that does not answer a prior finding's id leaves that finding unreviewed by that lens: its coverage of the finding is missing, as for a failed lens.");
    for (const lens of ['adversarial', 'edge-cases', 'verification', 'intent-alignment']) {
      const prompt = textAt(invocation.snapshotDir, `review-prompts/${lens}.md`).replace(/\s+/gu, ' ');
      expect(prompt, lens).toContain('`behaviour` (the code does the wrong thing), `evidence` (the record does not match the code: counts, cited names, docs) or `process` (scope or manifest hygiene)');
      expect(prompt, lens).toContain("In a round after the first, your brief's REVIEW DELTA block names the last reviewed head, the new head, the delta range");
      // Cross-file regressions stay in scope: nothing the delta reaches relies on the last review.
      expect(prompt, lens).toContain('together with the callers, consumers and tests of anything it changes;');
      expect(prompt, lens).not.toMatch(/rely on the last review for code the delta does not touch/u);
      if (lens === 'adversarial') {
        // The blind lens never saw the last review: scope only, and no findings to answer.
        expect(prompt).toContain("code unrelated to the delta is outside this round's scope.");
        expect(prompt).not.toMatch(/rely on|findings to re-check|addressed yes\|no/u);
      } else {
        expect(prompt, lens).toContain('only code unrelated to the delta may rely on the last review.');
        expect(prompt, lens).toContain('Begin the report with one line per listed finding id — `<id>: addressed yes|no; regressed yes|no` — each answer with its evidence, read at the anchor on the new head whether or not the delta touches it');
      }
    }
    // #634: an evidence-only group closes without a round only when its fix leaves the reviewed head unchanged; anything else gets every lens.
    expect(flat).toContain('A group whose members are all `evidence` needs no new lens round only when its fix leaves the reviewed head unchanged — the PR body, the spec or this triage log, never a commit — and no member was changed to `evidence` from `behaviour` or `process` in this same triage (such a change is logged with its reason, and its group lands in the round\'s one fix commit and is checked with it).');
    expect(flat).toContain('It is closed by the deterministic evidence check (#635) passing, citing its output, once that check covers the record, or else by comparing the corrected record against the code at the reviewed head; the closure\'s row names the record and exactly what it was compared with.');
    expect(flat).toContain("Any other fixed group — one with a `behaviour` or `process` member, or any fix that commits (a docs commit moves the head) — lands in the round's one fix commit, which gets the focused check below.");
    expect(flat).toContain('Re-engage independent reviewers on a changed head only as the focused check, an earned full round and a commit that answers no finding above say, each lens incrementally from the last head it reviewed with counted coverage;');
    expect(flat).toContain('confirm exact final-head coverage before concluding review.');
    expect(flat).not.toMatch(/covered by those closures|unless every fixed group closed/u);
    // #636: rounds after the first are incremental by construction; the first round reviews the whole change.
    expect(flat).toContain('## Rounds after the first The first round of each lens reviews the whole change. After it a review is one of two kinds, named by `review_delta.kind`: the focused check of the one commit that fixes a round\'s findings (`"fix-check"`, below), or a full round (`"round"`, the default), which a fix must earn. A later round of a lens whose earlier review counted is incremental:');
    expect(flat).toContain('Review as a first round instead — the whole change, no `review_delta` — when the lens has no counted coverage yet (a replacement for a lens that never counted, a lens a raised risk adds), when more than 64 findings qualify (never drop one), when the delta changes more than 500 files, or when the head does not descend from the last reviewed head (a rebase has no delta).');
    expect(flat).toContain("In a full round, each claims lens gets every logged finding, from every lens (the blind lens's included), that was fixed since or is still open, and answers for each by id whether it is addressed and whether the surface it touched regressed, then reads everything new in the delta in full.");
    expect(flat).toContain("A prior finding's anchor stays in scope even where the delta does not touch it, so no lens loses sight of a surface it flagged.");
    expect(flat).toContain("Callers, consumers and tests of anything the delta changes stay in scope too; only code unrelated to the delta may rely on a lens's verdict at the last reviewed head.");
    expect(flat).toContain('The blind lens gets the delta only, and is always commissioned with its `review_role` set to `blind` (a lane with no role is unclassified and would accept findings): its `review_delta` carries no `prior_findings` (with them it is refused `422 blind_input_refused`, violation `prior-findings`)');
    expect(flat).toContain('The surfaces it flagged before are re-checked by the claims lenses through their `prior_findings`.');
    expect(review).toMatch(/Render exactly one verdict:/u);
    expect(review).toMatch(/- `high` \(intolerable\), `medium` \(tolerable\) or `low` \(cosmetic or negligible\) —\s+the bad outcome is real/u);
    expect(review).toMatch(/- `false` — you checked and the outcome does not occur/u);
    expect(review).toMatch(/- `maybe-false` — the diff and surrounding code cannot decide it/u);
    expect(review).toMatch(/Code that fails loudly on a state you have not shown the program can reach is\s+correct behavior, not a defect/u);
    // Carried rows: unchanged code, evidence, callers and intent since the logged head; never a row marked fixed.
    expect(review).toMatch(/Carry a row forward when the finding has the same location and claim and,\s+since the head the row was logged at, nothing changed the cited code, the code its\s+evidence relied on, any caller of or path into the cited code, or the approved\s+intent/u);
    expect(review).toMatch(/Log it again as `carried` with the head range compared, keeping its\s+original verdict and disposition, without re-verifying or re-fixing it/u);
    expect(review).toMatch(/A row marked fixed or\s+corrected is never carried: the same finding at unchanged code means the fix\s+missed/u);
    expect(review).toMatch(/a carried\s+pending owner decision stays pending until the owner rules/u);
    // Owner ruling 2026-10-17: unlikely low findings whose fix adds complexity are rejected.
    expect(review).toMatch(/Reject a `low` finding when users or\s+developers are unlikely to meet the defect in everyday use/u);
    expect(review).toMatch(/new\s+guards, branches, parameters or other complexity/u);
    expect(review).toMatch(/only when the approved intent itself\s+excludes it/u);
    // Routing replaces BMAD's defer list; only owner-approved acceptance needs the owner.
    expect(review).toMatch(/Group the survivors by shared root cause — the same defect produced both, not\s+merely the same location or the same fix — and give each group its highest\s+verdict/u);
    expect(review).toMatch(/One that cannot be settled is logged as unsettled and named in the\s+handoff with what would settle it/u);
    expect(review).toMatch(/log it as pre-existing with\s+its evidence and name it in the handoff; do not open new backlog for it/u);
    expect(review).toMatch(/Findings that expose wrong expected behavior — an acceptance scenario or\s+matrix row — are corrected only by quoting the approved-intent text it\s+contradicts, never to match the code; then fix the code and its tests to the\s+corrected expectation with a regression\. Any other doubt about expected behavior\s+needs an explicit owner decision/u);
    expect(review).toMatch(/A wrong implementation-plan detail \(a task, a code-map entry\)\s+is corrected with its reason, never to drop work the approved intent or\s+acceptance still requires\. Log each correction as `corrected` \(with the commit\s+of any code fix\) and name it in the handoff/u);
    expect(review).not.toMatch(/proves it unworkable/u);
    expect(review).toContain('Do not offload known required work into new backlog.');
    expect(review).not.toMatch(/deferred-work|defer list/iu);
    expect(textAt(invocation.snapshotDir, 'present.md')).toMatch(/the recorded\s+risk and review outcome — naming every finding not fixed in this change\s+\(rejected, owner ruling, owner decision pending, pre-existing or unsettled, or\s+a fix-check's low found and left, with its reason\) and every corrected spec\s+detail with its evidence/u);
  });

  it('lenses carry the verification-gap and path-tracing methods, and planning carries risk and the I/O matrix audit', () => {
    const invocation = renderWorkflow(runtime(), fixture());
    const verification = textAt(invocation.snapshotDir, 'review-prompts/verification.md');
    for (const shape of ['Regression gap', 'Missing-adoption gap', 'Broken-verification gap', 'Acceptance-evidence gap']) expect(verification).toContain(shape);
    expect(verification).toMatch(/name the Demonstration: the smallest realistic regression/u);
    expect(verification).toMatch(/search the whole repository by the symbol under\s+test and by import references/u);
    expect(verification).toMatch(/source-text assertions that match a file's wording/u);
    expect(verification).toContain('`expect(x ?? DEFAULT).toBe(DEFAULT)` passes when `x` is missing');
    expect(verification).toMatch(/## Claims\s+After tracing verification, take the claims your brief quotes — the working\s+spec's acceptance and tasks, or the small-change note's settled acceptance/u);
    expect(verification).toMatch(/The approved intent is not a claim; it is\s+what the claims are checked against/u);
    expect(verification).toMatch(/and against the approved intent\. Verified claims produce\s+nothing/u);
    expect(verification).toMatch(/what contradicts it — the code\s+\(`file:line`, with what it actually does\) or the approved intent \(quoted\)/u);
    expect(verification).toMatch(/the approved intent and the claims are quoted in the\s+brief/u);
    expect(verification).toMatch(/testimony, not evidence/u);
    expect(verification).toMatch(/Outside the claims step\s+below, do not hunt for correctness bugs/u);
    expect(verification).toMatch(/If the diff your brief\s+names, or the approved intent or claims it quotes, are missing, empty or\s+unreadable, say exactly that and stop/u);
    expect(verification).toMatch(/inspected scope\s+and the claims you checked/u);
    const edges = textAt(invocation.snapshotDir, 'review-prompts/edge-cases.md');
    expect(edges).toMatch(/report only what the change leaves\s+unhandled: reachable paths and boundaries, and removed contracts/u);
    expect(edges).toMatch(/Your brief\s+carries no claims about the change; do not seek the author's spec, intent or task\s+list, so nothing steers the trace/u);
    expect(edges).toMatch(/Implicit branches:/u);
    expect(edges).toMatch(/Handle lifetime:/u);
    expect(edges).toMatch(/read the callee's declaration/u);
    expect(edges).toMatch(/where\s+removed code was referenced, and where other writers or readers share the state/u);
    expect(edges).toMatch(/assign severity or confidence/u);
    expect(edges).not.toMatch(/high\/medium\/low\s+confidence|claims input|reach you anyway/u);
    expect(edges).not.toMatch(/carries claims about the change\s+anyway/u);
    for (const lens of [verification, edges, textAt(invocation.snapshotDir, 'review-prompts/intent-alignment.md')]) {
      expect(lens).toContain('No actionable findings.');
      expect(lens).toMatch(/Do not rank or\s+assign severity|no severity, confidence or\s+ranking/u);
      expect(lens).not.toMatch(/find at least|finding floor|do not stop with an empty/iu);
    }
    const spec = textAt(invocation.snapshotDir, 'spec-template.md');
    expect(spec).toMatch(/## Risk\s+`low`, `medium` or `high` — the business impact if this change is wrong/u);
    expect(spec).toMatch(/This route reviews with all four lenses whatever the\s+risk; the small-change route records the same field in its note, where it sizes\s+review breadth/u);
    expect(spec).toContain('| Scenario | Input / state | Expected output / behavior | Error handling |');
    expect(spec).toMatch(/outermost surface the intent names/u);
    expect(spec).toMatch(/## Review triage log\s+Append one row per reviewer finding on every review pass, carried rows included:\s+reviewed head/u);
    expect(spec).toMatch(/row id \(a later round's `review_delta` names it\), reviewer,\s+location, class \(`behaviour`, `evidence` or `process`\), claim, verdict/u);
    expect(spec).toMatch(/corrected \(a spec detail, with its evidence\), rejected with its reason, owner\s+ruling with the ruling, owner decision pending, pre-existing, or unsettled with\s+what would settle it/u);
    expect(spec).toMatch(/A carried row is marked\s+`carried`, records the head range it was compared over and keeps its original\s+verdict and disposition/u);
    expect(textAt(invocation.snapshotDir, 'plan.md')).toMatch(/Score its risk from the investigation/u);
    const implement = textAt(invocation.snapshotDir, 'implement.md');
    expect(implement).toMatch(/\(unregistered, filtered out,\s+skipped or disabled\) counts as missing/u);
    expect(implement).toMatch(/never\s+edit the expectation to match the code/u);
    expect(implement).toMatch(/An acceptance scenario or\s+row is corrected only by quoting the approved-intent text it contradicts, and the\s+code and tests then follow the corrected expectation; any other doubt about one\s+needs an owner decision/u);
    expect(implement).toMatch(/Tasks and code-map entries are implementation plan,\s+corrected with their reason but never to drop required work/u);
    expect(implement).toMatch(/Name every\s+correction in the handoff/u);
    expect(implement).not.toMatch(/proves it unworkable/u);
  });

  it('takes exact-head CI as the full check, keeps the local full checks without CI, and reviews accept that CI record (#641)', () => {
    const invocation = renderWorkflow(runtime(), fixture());
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const handoff = flat('present.md');
    expect(handoff).toContain('Run applicable affected regressions and repository lint, typecheck and build as local checks.');
    // CI runs only on a published head, so publishing comes before choosing which full check applies.
    expect(handoff).toContain('For the full check, when publication is authorized, first publish the final head on its PR or MR (step 2) so the code host can run its checks.');
    expect(handoff).toContain('When the code host reports CI checks for the PR or MR head, the CI result on the exact final head is the full check.');
    // #704: the lane waits for that CI with the one wait call, naming the head.
    expect(handoff).toMatch(/Wait for it with the wait call \S*review\.md describes, naming the head:/u);
    expect(handoff).toContain('Record the check names, their conclusions, the run link and the head SHA as the evidence. Do not also require a local full-suite run.');
    // A repository without CI keeps the local full gate.
    expect(handoff).toContain("When the code host reports no CI for the head, run the repository's full checks (its declared full verification scope, where it has one).");
    expect(handoff).toContain("A red CI result, or a missing one for this head, is never evidence of a pass, and an old head's CI never covers a new head.");
    expect(handoff).not.toContain('typecheck, build and full checks');
    const verification = flat('review-prompts/verification.md');
    expect(verification).toContain('A recorded CI result bound to the exact reviewed head counts as executed evidence for the suite it ran');
    // CI as the gate is the default, so the rule stands on its own: nothing has to declare it.
    expect(verification).toContain(
      'Where the code host ran CI on the reviewed head, that result is the full-suite gate, and the absence of a local full-suite ' +
        'run is not a gap, unless the repository\'s `.gru-command/worktree.toml` sets `[gate] full = "local"` (next rule).',
    );
    expect(verification).not.toContain('declared full-suite gate');
    expect(verification).toContain('CI for a different head is still a gap, and a red or missing result is never a pass.');
    const claims = flat('references/claims-check.md');
    expect(claims).toContain('A recorded CI result is such evidence for the suite it ran on the head it names, and for no other head.');
    expect(claims).toContain('Stale head, skipped checks, pending or red CI,');
  });

  it('keeps the local full run required where the repository manifest opts out of CI as the full check (#641)', () => {
    const invocation = renderWorkflow(runtime(), fixture());
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    expect(flat('present.md')).toContain(
      'Before choosing the full check, read the repository\'s `.gru-command/worktree.toml`; when it sets `[gate] full = "local"`, ' +
        'run the declared full verification scope locally as a required check even where CI runs, whatever the first case below says.',
    );
    expect(flat('review-prompts/verification.md')).toContain(
      'When the repository\'s `.gru-command/worktree.toml` sets `[gate] full = "local"`, a missing local full-suite run on the ' +
        'reviewed head is a gap, even where exact-head CI passed.',
    );
  });

  it('asks the service to carry coverage across a head move, and states every limit on a carry (#644)', () => {
    const context = fixture();
    const invocation = renderWorkflow(runtime(), context, 'normal');
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const review = flat('review.md');
    expect(review).toContain(
      'Before commissioning a later round because the head changed, ask the service whether coverage carries: ' +
        `\`POST /api/dispatch/jobs/${context.jobId}/coverage-carry\` with ` +
        '`{ "last_reviewed_sha": "<last head with counted coverage>", "target_sha": "<new head>" }`, ' +
        'adding `"base_sha": "<merged base commit>"` when the new commits are a merge of the base branch.',
    );
    // The body the playbook shows is one the boundary accepts, with and without the base commit.
    const example = /with `(\{[^`]*\})`, adding `("base_sha": "<merged base commit>")`/u.exec(review)!;
    const filled = (text: string): Record<string, unknown> => JSON.parse(
      text.replace('<last head with counted coverage>', 'a'.repeat(40)).replace('<new head>', 'b'.repeat(40)).replace('<merged base commit>', 'c'.repeat(40)),
    ) as Record<string, unknown>;
    expect(parseCoverageCarryRequest(filled(example[1]!))).toEqual({ lastReviewedSha: 'a'.repeat(40), targetSha: 'b'.repeat(40) });
    expect(parseCoverageCarryRequest(filled(`{ ${example[2]!}, ${example[1]!.slice(1)}`))).toMatchObject({ baseSha: 'c'.repeat(40) });
    expect(review).toContain("The service decides from the repository and this job's own records and answers `{ \"carried\": true, \"class\", \"receipt\" }` or `{ \"carried\": false, \"reason\" }`.");
    expect(review).toContain("It carries only from a head one of this job's review jobs delivered on, to the current head of the lane's branch. A carry is for independent review only, and each class shows no more than this:");
    expect(review).toContain("- `documentation`: commits with no merge among them changed only documentation files, by default prose and pictures under `docs/` and the root's README and CHANGELOG files, and never a file named `AGENTS.md`, `CLAUDE.md` or `CONTRIBUTING.md`.");
    expect(review).toContain("- `base-integration`: after a merge of the base branch, the change's own diff is the one reviewed, on the same paths with the same contents, and the base edited none of those paths. What the base brought in elsewhere did move, and was not reviewed together with the change.");
    expect(review).toContain("The repository's `.gru-command/worktree.toml`, as it stood at the base the lane was cut from, can narrow or turn off both (`[review]`).");
    expect(review).toContain('When it answers carried, write the receipt, class and both heads in the review triage log. The answer covers every lens whose counted coverage is at the head you asked from, the blind lens included: commission none of those for the new head. A lens last counted at an earlier head needs its own carry from that head, or its round.');
    expect(review).not.toContain('the answer covers every lens, the blind lens included');
    expect(review).toContain('When it answers not carried, run the later round as below. Not carried is an ordinary answer, not a fault; treat any other response, an error included, the same way.');
    expect(review).toContain('Always ask from the last head a lens actually reviewed, never from a head that was itself only carried, so carries do not chain; the service refuses a head no review job of this job delivered on.');
    expect(review).toContain('A carry is never used for the first round, never replaces a lens that failed or has no counted coverage, and never replaces verification of the new head (CI, or the local full run where the repository uses one) or the final native Perkins review, which still judge the exact final head.');
    // #634's closure rule stands: only an all-evidence group may close across a carried commit.
    expect(review).toContain('Do not ask, and check the fix as below, when the new commits fix a `behaviour` or `process` finding: a carry never shows that a fix works. A fix commit made on a head the carry reached from a head a full round reviewed is checked the same way, from the carried head; a fix on a head carried from a fix-checked head earns a full round.');
    expect(review).toContain("Only a group whose members are all `evidence`, none changed to `evidence` from `behaviour` or `process` in this same triage, may be closed across a carried commit: compare the corrected text against the code at the new head, and name the receipt in the closure's row.");
    expect(review).toContain("lands in the round's one fix commit, which gets the focused check below. The one other way coverage holds at the new head is for a group whose members are all `evidence` (none reclassified in this triage) whose commits the coverage carry above answers carried for: the carried receipt stands for that coverage at the new head, for the lenses counted at the head it was asked from, and no check is run for them.");
    expect(review).not.toContain('still hold. The one exception');
    expect(review).toContain('confirm exact final-head coverage before concluding review. Exact final-head coverage is met by a full round at the final head, or at an earlier head plus a carried receipt from that head to the final one:');
    // Asked before a round is commissioned, so it is read before how to commission one.
    expect(review.indexOf('## When the head moves: coverage carry')).toBeGreaterThan(-1);
    expect(review.indexOf('## When the head moves: coverage carry')).toBeLessThan(review.indexOf('## Rounds after the first'));

    const handoff = flat('present.md');
    expect(handoff).toContain('For independent review only, before commissioning a later round because the head changed, ask the service whether coverage carries, as ');
    expect(handoff).toContain(`${join(invocation.snapshotDir, 'skills/gc-build/review.md')}`);
    expect(handoff).toContain('Exact final-head coverage is met by a full round at the final head, or at an earlier head plus a carried receipt from that head to the final one; a head counts only when `review-rounds` reads it `"round_head": true`. That is one carry spanning from the reviewed head to the final head: carries do not chain, and the service refuses to start one from a head no review job of this job delivered on.');
    expect(handoff).toContain('A carry is never used for the first round, never replaces a lens that failed or has no counted coverage, and never replaces verification of the new head (CI, or the local full run where the repository uses one) or the final native Perkins review, which still judge the exact final head.');
    expect(handoff).toContain('exact reviewed/tested head (for a lens counted at an earlier head, the one carry that spans from that reviewed head to the final head: its receipt, class and both heads; for fix-checked coverage, the fix commit, the lenses that checked it and the lenses that did not), the number of full rounds and fix-checks, review receipts/dispositions');
    expect(handoff).not.toContain('each carry receipt');
    // CI is not carried: the old-head rule stands as it was.
    expect(handoff).toContain("A red CI result, or a missing one for this head, is never evidence of a pass, and an old head's CI never covers a new head.");
  });

  it('runs one full round, then checks only the fixes, and says what fix-checked coverage is not (#703)', () => {
    const invocation = renderWorkflow(runtime(), fixture(), 'normal');
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const review = flat('review.md');
    // Before the first round: the minion's own checks, then every lens together on one head.
    expect(review).toContain("## Before the first round Run the repository's own checks on the exact candidate head first: lint, typecheck, build and the affected tests, and the declared full scope where `.gru-command/worktree.toml` sets `[gate] full = \"local\"`.");
    expect(review).toContain('Then commission every lens the route requires together, on that one head.');
    expect(review).toContain("The service refuses a first round on a head where the newest clean run of one of the repository's standing scopes failed (`409 review_head_failing`, naming the scope, the run and the lane's merge base `merge_base_sha`): fix the head, or run the scope again on it; a passing run clears it. A job's own registered scopes never block it.");
    // Fixes land as one commit.
    expect(review).toContain('in one commit on the reviewed head, with their regressions, and run them. That one commit answers every finding of the round: never one commit per finding.');
    // The focused check goes only to the lenses whose findings it answers.
    expect(review).toContain('## After the fixes: the focused check Send the fix commit only to the lenses that raised a finding it answers, as a fix-check:');
    expect(review).toContain('- Each claims lens gets exactly the findings it raised that the commit answers, answers each by id, and reads the whole commit in full.');
    expect(review).toContain('- The blind lens, when it raised findings, gets the commit and nothing else: `review_role` `blind`, an `input_package` from the reviewed head to the fix commit, and no `prior_findings`. Its findings are re-checked by id by the verification lens, which joins the check for them alone, even on a route that does not otherwise use it.');
    expect(review).toContain('- A lens whose findings the commit does not answer is not commissioned.');
    // M1, M2 (#703 review): outside_reviewed goes into every fix-check; no lens reads the reasons.
    expect(review).toContain('- Every fix-check, the blind lens\'s included, carries `outside_reviewed`: every file the commit changes outside the change the round reviewed, each with why it changes no behaviour (a regression test, say). No lens reads the reasons: the service shows every lens the paths only, and each lens judges for itself whether a file changes behaviour. The reasons stay on the record and go into the handoff, where the owner and Perkins read them. A file outside it that does change behaviour earns a full round.');
    expect(review).not.toMatch(/The lens judges the reason/u);
    expect(review).toContain('It never starts from a head only a fix-check reviewed, or one carried from such a head, so the final head is at most one fix commit, plus carries, from a full round. A full round needs as many lenses as the round before it: one lone round review never makes a head a full round\'s.');
    // A full round again only when it is earned; lows alone never earn one.
    expect(review).toContain("- Nothing at `medium` or above: review ends. The check's `low` findings get no commit: list each in the handoff as found and left, with its reason.");
    expect(review).toContain("- A `medium` or `high` finding, a fix that changes behaviour outside what the round reviewed, or fixes that cannot land as one commit on the reviewed head: a full round is earned. Fix it, with the check's lows, in one commit and run a full round on that head");
    expect(review).toContain("- Low findings alone never earn a full round. A round's lows are fixed in its one fix commit or rejected with their reason, and listed in the handoff.");
    // What a fix-check is not, and the coverage it gives at the final head.
    expect(review).toContain('What a fix-check is not: the lenses that raised nothing have not seen the fix commit. Its coverage reads `coverage_kind: "fix-check"` in the request\'s readback, never a round\'s, and the handoff names the fix commit, the lenses that checked it and the lenses that did not. A fix commit no claims lens checked is not covered at all: "checked by: none" never reads as covered.');
    expect(review).toContain('Or it is fix-checked: a full round counted at the head the fix commit sits on (directly, or through one carry); a counted fix-check of that commit by at least one claims lens and by every lens whose findings it answers, none of which earned a full round; and a final head that is the fix commit or is reached from it by one carry.');
    expect(review).not.toMatch(/is re-reviewed on the new head by every lens its route requires/u);
    // The kept rules stand.
    expect(review).toContain('A row marked fixed or corrected is never carried');
    expect(review).toMatch(/Reject a `low` finding when users or developers are unlikely to meet the defect in everyday use/u);

    const handoff = flat('present.md');
    expect(handoff).toContain('Fix-checked is not a full round: the lenses that raised nothing have not seen the fix commit, and a fix commit no claims lens checked is not covered at all.');
    expect(handoff).toContain('a counted fix-check of that commit by at least one claims lens and by every lens whose findings it answers, none of which earned a full round; and a final head that is the fix commit or is reached from it by one carry.');
    expect(handoff).toContain("a fix-check's low found and left, with its reason) and every corrected spec detail with its evidence, and for fix-checked coverage the fix commit, the lenses that checked it, the lenses that did not, and each file it changes outside the reviewed change with the reason it changes no behaviour.");
    expect(flat('small-change.md')).toContain('Apply reasoned fixes in one commit and check it as review.md describes: a focused check by the lenses whose findings it answers (the verification lens joins it for the adversarial reviewer\'s findings), and a full round only when one is earned.');
    expect(flat('spec-template.md')).toContain('each fix-check (the fix commit, the head it stands on, the lenses that checked it, the lenses that did not, and every file named outside the reviewed change with its reason); and why any full round after the first was earned.');
    // Each lens prompt knows the focused check; no lens hears a reason (M2).
    expect(flat('review-prompts/adversarial.md')).toContain('it may list files the commit changes outside the change the last full round reviewed: say for each whether it changes behaviour, and report one that does as a finding.');
    expect(flat('review-prompts/adversarial.md')).not.toMatch(/reason/u);
    for (const lens of ['edge-cases', 'verification', 'intent-alignment']) {
      const prompt = flat(`review-prompts/${lens}.md`);
      expect(prompt, lens).toContain('it may list files the commit changes outside the change the last full round reviewed: say for each whether it changes behaviour, and report one that does as a finding. Your brief gives no reason why such a file was changed; judge it from the file.');
      expect(prompt, lens).not.toMatch(/judge each reason|commissioner's reason/u);
    }
  });

  it('names the failed report a replacement takes the place of, and the hand-off names it (#703 review round 3)', () => {
    const invocation = renderWorkflow(runtime(), fixture(), 'normal');
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const review = flat('review.md');
    expect(review).toContain('When the failed lens delivered a report (its content missing or unreadable), its replacement reviews the same head as the same kind of review and names it: `"replaces_review": { "job_id": "<failed review>", "reason": "<why it failed>" }`.');
    expect(review).toContain('The failed report stays on record and stops counting on that head, and `review-rounds` lists it as replaced; without the name the head counts both, and every later full round needs one lens more. Never replace a report that raised findings to set them aside: triage them.');
    expect(flat('present.md')).toContain('Name every review a replacement took the place of (`review-rounds` lists each as replaced), with the review that replaced it and why.');
    expect(review).toContain('A row with `replaced_by` set is not uncovered: that review replaced it, and it is the one to wait for.');
  });

  it('waits for a base run that the lane stays on, takes every lens into an earned round and reads the final head in review-rounds (#703 review round 2)', () => {
    const context = fixture();
    const invocation = renderWorkflow(runtime(), context, 'normal');
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const review = flat('review.md');
    // 1: a base run the lane left is no evidence; build output from the head is not the base's.
    expect(review).toContain('A receipt with `lane_moved: true` is no evidence: the lane moved to another commit while the run went on, so run the base again.');
    expect(review).toContain('When the scope does not build for itself, build on the base before judging it: build output the head left behind makes the base fail the way the head does.');
    // 2: the earned round reaches the lens that fix-checked the commit it runs on.
    expect(review).toContain('When nothing needs fixing (the change outside was intended), the full round runs on the fix commit itself, and a lens whose last counted head is that commit (it fix-checked it) starts from its last full-round head instead: a check of a commit is not a round of it.');
    expect(review).toContain(`read the head in \`GET /api/dispatch/jobs/${context.jobId}/review-rounds\`, and it counts only with \`"round_head": true\`.`);
    expect(review).toContain('A fix-check never stands in for a full round it earned.');
    expect(review).toContain("this job's contract, its coverage carry and its review rounds); anything else is refused `403`");
    expect(flat('present.md')).toContain('A fix-check never stands in for a full round it earned.');
  });

  it('routes every commit review must see, shows a red base and keeps findings out of the fix commit (#703 review round 1)', () => {
    const invocation = renderWorkflow(runtime(), fixture(), 'normal');
    const flat = (name: string): string => textAt(invocation.snapshotDir, name).replace(/\s+/gu, ' ');
    const review = flat('review.md');
    // H1: a commit no lens raised a finding for is checked, or earns a full round.
    expect(review).toContain('## A commit that answers no reviewer\'s finding A fix for a native Perkins blocker, a repair for a failed check (CI, or the local full run), or any other commit no lens raised a finding for is reviewed like a fix, never left unseen:');
    expect(review).toContain('- On a head a full round reviewed (directly, or through one carry): a fix-check by two lenses, both required. The verification lens takes the blocker or the failed check as its finding, by id and with its evidence');
    expect(review).toContain('and the blind lens reads the commit.');
    expect(review).toContain('- On a head only a fix-check reviewed (or one carried from it), or for a commit that resolves a merge conflict: a full round. Fix-checks never chain, and a merge is never fix-checked.');
    expect(review).toContain('Re-engage independent reviewers on a changed head only as the focused check, an earned full round and a commit that answers no finding above say');
    // M3: the base merge's carry is asked while it is the lane head; the check starts from the carried head.
    expect(review).toContain("So when the base branch is merged into the lane after a round and before its fixes are committed, ask for that merge's carry while the merge is the lane's head, before committing the fix; the fix is then checked from the carried head (below).");
    expect(review).toContain('`last_reviewed_sha` the head the round reviewed (or the head a carry from it reached), `target_base` that same head (or omit it), `target_sha` the fix commit');
    expect(review).toContain('The one exception is a fix-checked head: ask from the fix commit, and a carry from it keeps the new head fix-checked for every lens. The round, the check and the carry together are the coverage, and the lenses that did not check the fix commit are still named as not having seen it.');
    // M4: a head red the way its base is.
    expect(review).toContain('When the change did not cause the failure, show that: with nothing uncommitted, switch the lane to the merge base the answer names (`git switch --detach <merge_base_sha>`), run the same scope there, wait for the run\'s finished receipt (when the wait ends first, ask its status until it has finished), then switch back to the lane\'s branch and ask again.');
    expect(review).toContain('If it failed there too, the round starts and the service records the failure as pre-existing: log it as pre-existing with both runs and name it in the handoff.');
    expect(review).toContain('If the answer names no merge base, or the failure is neither this change\'s nor shown on the base, report blocked with the failing run rather than review a red head.');
    expect(flat('present.md')).toContain('Name a standing check that failed on the base too, so the first round started on a red head, as pre-existing with both runs.');
    // M5: the fix commit's message carries nothing the blind lens may not read.
    expect(review).toContain('Its message names no finding, claim or reason (say `review fixes`): the blind lens reads history, and that commit is its whole input.');
    expect(flat('spec-template.md')).toContain('This log, not the commit, ties a fix to its findings: a fix commit\'s message names no finding, claim or reason, since the blind lens reads history.');
    // L1: no sentence still sends a group to a re-review round.
    expect(review).not.toMatch(/re-reviewed this round/u);
  });

  it('a lane bound to the shipped @1 package keeps its retained copy after @2 replaces the package in place, while a new lane binds @2', () => {
    // Exact bytes of gru-command-workflows@1 as shipped at 408250ac; live lanes are bound to these.
    const shippedRoot = join(repoRoot, 'test/fixtures/gc-workflows-v1');
    const shipped = loadBundledWorkflowRuntime(shippedRoot);
    expect(shipped.id).toBe('gru-command-workflows@1');
    expect(shipped.contentSha256).toBe('d0bd8c82f608ab1d70fbc468509a6c6f8d1c731fad4964aec6d431b4e6700bc5');
    // The installed package root is upgraded in place, as an install update does.
    const installed = temp();
    cpSync(join(shippedRoot, WORKFLOW_RESOURCE_DIR), join(installed, WORKFLOW_RESOURCE_DIR), { recursive: true });
    const context = fixture();
    const old = join(dirname(context.projectRoot), 'bound-v1');
    const fresh = join(dirname(context.projectRoot), 'fresh-v2');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'bound-v1', old]);
    git(context.projectRoot, ['worktree', 'add', '-qb', 'fresh-v2', fresh]);
    const store = temp();
    const a = createWorkflowRuntimeBinder(store, installed)(old);
    expect(a.runtimeId).toBe('gru-command-workflows@1');
    expect(a.root.startsWith(`${store}/`)).toBe(true);
    rmSync(join(installed, WORKFLOW_RESOURCE_DIR), { recursive: true });
    cpSync(join(repoRoot, WORKFLOW_RESOURCE_DIR), join(installed, WORKFLOW_RESOURCE_DIR), { recursive: true });
    const current = createWorkflowRuntimeBinder(store, installed);
    expect(current(old)).toEqual(a);
    expect(current(fresh).runtimeId).toBe('gru-command-workflows@15');
    const rendered = renderWorkflow({ id: a.runtimeId, dir: a.root, contentSha256: a.contentSha256, skillsDir: a.skillsDir, skills: a.skills },
      { ...context, worktreeRoot: old, knowledgeRoot: join(old, 'gru-output') }, 'review');
    const review = readFileSync(rendered.entrypoint, 'utf-8');
    expect(review).toContain('The normal route uses all three lenses');
    expect(review).not.toContain('intent-alignment');
  });

  it('ignores absent, broken or symlinked ambient BMAD and does not modify its files', () => {
    const context = fixture();
    const elsewhere = temp();
    writeFileSync(join(elsewhere, 'config.toml'), 'broken; do not read\n');
    symlinkSync(elsewhere, join(context.worktreeRoot, '_bmad'));
    const ancestor = join(dirname(context.worktreeRoot), '_bmad');
    mkdirSync(ancestor);
    writeFileSync(join(ancestor, 'renderer.py'), 'raise RuntimeError("ambient")\n');
    const retained = runtime();
    const home = temp();
    mkdirSync(join(home, '.agents/skills/bmad-build'), { recursive: true });
    writeFileSync(join(home, '.agents/skills/bmad-build/SKILL.md'), 'HALT ambient\n');
    const contextFile = join(temp(), 'context.json');
    writeFileSync(contextFile, JSON.stringify(context));
    const launcher = workflowLauncherCommand(retained, contextFile);
    const result = spawnSync('/bin/sh', ['-c', launcher.command], { cwd: context.worktreeRoot, env: { HOME: home, PATH: process.env.PATH, ...launcher.env }, encoding: 'utf-8' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('read and follow ');
    expect(readFileSync(join(elsewhere, 'config.toml'), 'utf-8')).toBe('broken; do not read\n');
    expect(readFileSync(join(ancestor, 'renderer.py'), 'utf-8')).toContain('ambient');
    expect(lstatSync(join(context.worktreeRoot, '_bmad')).isSymbolicLink()).toBe(true);
  });

  it('handles quoted shell-special paths inertly through its own launcher and explicit stdin API', () => {
    const context = fixture('app quotes \' " $(not-executed)');
    const retained = runtime();
    const contextFile = join(temp(), 'context quotes \' " $(not-executed).json');
    writeFileSync(contextFile, JSON.stringify(context));
    const launcher = workflowLauncherCommand(retained, contextFile, 'small-change');
    const result = spawnSync('/bin/sh', ['-c', launcher.command], { env: { PATH: process.env.PATH, HOME: temp(), ...launcher.env }, encoding: 'utf-8' });
    expect(result.status, result.stderr).toBe(0);
    const entry = result.stdout.trim().slice('read and follow '.length);
    expect(readFileSync(entry, 'utf-8')).toContain(context.worktreeRoot);
    expect(renderWorkflow(retained, context, 'small-change').entrypoint).toBe(entry);
    expect(result.stderr).toBe('');
  });

  it('rejects missing explicit identity, unsafe output roots, symlinks and unsupported routes before writing', () => {
    const retained = runtime();
    for (const patch of [{ projectId: '' }, { jobId: '../other' }, { projectRoot: 'relative' }, { artifactRoot: 'relative' }, { knowledgeRoot: '/outside' }]) {
      const context = { ...fixture(), ...patch };
      expect(() => renderWorkflow(retained, context)).toThrow(WorkflowResourceError);
      expect(existsSync(context.artifactRoot)).toBe(false);
    }
    const context = fixture();
    expect(() => renderWorkflow(retained, { ...context, artifactRoot: join(context.worktreeRoot, 'private') })).toThrow(/outside project/u);
    expect(() => renderWorkflow(retained, { ...context, artifactRoot: retained.dir })).toThrow(/outside project/u);
    expect(() => renderWorkflow(retained, { ...context, knowledgeRoot: context.worktreeRoot })).toThrow(/beneath the assigned/u);
    const external = temp();
    symlinkSync(external, join(context.worktreeRoot, 'gru-output'));
    expect(() => renderWorkflow(retained, context)).toThrow(/symlink/u);
    expect(readdirSync(external)).toEqual([]);
    expect(() => renderWorkflow(retained, fixture(), 'unknown' as 'normal')).toThrow(/unsupported/u);
  });

  it('separates two projects/jobs and keeps snapshots and retained resources immutable', () => {
    const retained = runtime();
    const first = fixture('alpha');
    const second = fixture('beta');
    const a = renderWorkflow(retained, first);
    const b = renderWorkflow(retained, { ...second, jobId: 'j-43' });
    const c = renderWorkflow(retained, { ...first, jobId: 'j-44', artifactRoot: join(dirname(first.artifactRoot), 'j-44') });
    expect(new Set([a.snapshotDir, b.snapshotDir, c.snapshotDir]).size).toBe(3);
    expect(readFileSync(b.entrypoint, 'utf-8')).not.toContain(first.worktreeRoot);
    expect(renderWorkflow(retained, first)).toEqual(a);
    expect(inspectMaterializedBmadRuntime(retained.dir).contentSha256).toBe(retained.contentSha256);
    chmodSync(a.entrypoint, 0o600);
    appendFileSync(a.entrypoint, 'tampered');
    expect(() => renderWorkflow(retained, first)).toThrow(/snapshot is missing\/modified/u);
    expect(readFileSync(a.entrypoint, 'utf-8')).toContain('tampered');
  });

  it('a lane bound to A retains A when B ships while a new lane can use B', () => {
    const context = fixture();
    const one = join(dirname(context.projectRoot), 'lane-one');
    const two = join(dirname(context.projectRoot), 'lane-two');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'one', one]);
    git(context.projectRoot, ['worktree', 'add', '-qb', 'two', two]);
    const store = temp();
    const rootB = packageCopy();
    writeWorkflowManifest(rootB, 16);
    const bindA = createWorkflowRuntimeBinder(store, repoRoot);
    const bindB = createWorkflowRuntimeBinder(store, rootB);
    const a = bindA(one);
    expect(bindB(one)).toEqual(a);
    expect(bindB(two).runtimeId).toBe('gru-command-workflows@16');
    expect(a).toMatchObject({ source: WORKFLOW_SOURCE, runtimeId: 'gru-command-workflows@15', laneBound: true });
    const originalRecord = readFileSync(join(git(one, ['rev-parse', '--path-format=absolute', '--git-dir']), 'gru-command/bmad-runtime.json'), 'utf-8');
    rmSync(a.root, { recursive: true });
    expect(() => bindB(one)).toThrow(/never switches runtimes/u);
    expect(readFileSync(join(git(one, ['rev-parse', '--path-format=absolute', '--git-dir']), 'gru-command/bmad-runtime.json'), 'utf-8')).toBe(originalRecord);
  });

  it('reads retained #283 lane bindings without loading the new package or replacing identity/skills', () => {
    const context = fixture();
    const lane = join(dirname(context.projectRoot), 'historical');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'historical', lane]);
    const store = temp();
    const original = bindBmadRuntime(lane, { storeRoot: store, bundled: () => loadBundledBmadRuntime(repoRoot) });
    const oldRecord = readFileSync(original.bindingFile!, 'utf-8');
    const preserved = createWorkflowRuntimeBinder(store, temp())(lane); // no current package exists at all
    expect(preserved).toMatchObject({ source: 'gru-command-bmad', runtimeId: original.id, root: original.dir, skills: ['bmad-build'] });
    expect(readFileSync(original.bindingFile!, 'utf-8')).toBe(oldRecord);
    expect(inspectMaterializedBmadRuntime(original.dir).contentSha256).toBe(original.contentSha256);
  });

  it('keeps the first binding during a publication race even when the losing writer has another package', () => {
    const context = fixture();
    const lane = join(dirname(context.projectRoot), 'race');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'race', lane]);
    const store = temp();
    const a = loadBundledWorkflowRuntime(repoRoot);
    const rootB = packageCopy();
    writeWorkflowManifest(rootB, 16);
    const b = loadBundledWorkflowRuntime(rootB);
    const result = bindWorkflowRuntime(lane, { storeRoot: store, bundled: () => b,
      beforePublish: () => { bindWorkflowRuntime(lane, { storeRoot: store, bundled: () => a }); } });
    expect(result.id).toBe(a.id);
    expect(readdirSync(dirname(result.bindingFile!))).toEqual(['bmad-runtime.json']);
  });

  it('refuses corrupted retained bytes by name and restores a missing runtime only from identical shipped bytes', () => {
    const context = fixture();
    const lane = join(dirname(context.projectRoot), 'restore');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'restore', lane]);
    const store = temp();
    const bind = createWorkflowRuntimeBinder(store, repoRoot);
    const a = bind(lane);
    rmSync(a.root, { recursive: true });
    expect(bind(lane)).toEqual(a);
    const target = join(a.root, 'skills/gc-build/review.md');
    chmodSync(target, 0o600);
    appendFileSync(target, 'corrupt');
    expect(() => bind(lane)).toThrow(/review\.md.*sha256/u);
    expect(readFileSync(target, 'utf-8')).toContain('corrupt');
  });

  it('rejects full CLI context before creating a runtime store or publishing a lane binding', () => {
    const context = fixture();
    const lane = join(dirname(context.projectRoot), 'invalid-context-lane');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'invalid-context', lane]);
    const valid = { ...context, worktreeRoot: lane, knowledgeRoot: join(lane, 'gru-output') };
    const store = join(temp(), 'store-must-remain-absent');
    const bindingFile = join(git(lane, ['rev-parse', '--path-format=absolute', '--git-dir']), 'gru-command/bmad-runtime.json');
    const file = join(temp(), 'context.json');
    const external = temp();
    const publicArtifacts = join(temp(), 'public-artifacts');
    mkdirSync(publicArtifacts);
    chmodSync(publicArtifacts, 0o755);
    const linkedKnowledge = join(lane, 'linked-knowledge');
    symlinkSync(external, linkedKnowledge);
    for (const patch of [{ projectId: '' }, { jobId: '' }, { artifactRoot: join(lane, 'private') },
      { knowledgeRoot: external }, { knowledgeRoot: linkedKnowledge }, { artifactRoot: publicArtifacts }, { artifactRoot: join(store, 'wrong-place') }]) {
      writeFileSync(file, JSON.stringify({ ...valid, ...patch }));
      expect(() => runWorkflowRuntimeCli(['render', '--context', file, '--store', store, '--package-root', repoRoot], () => {})).toThrow(WorkflowResourceError);
      expect(existsSync(bindingFile), JSON.stringify(patch)).toBe(false);
      expect(existsSync(store), JSON.stringify(patch)).toBe(false);
      expect(existsSync(valid.artifactRoot)).toBe(false);
    }
    const packageB = packageCopy();
    writeWorkflowManifest(packageB, 16);
    writeFileSync(file, JSON.stringify(valid));
    const output: string[] = [];
    runWorkflowRuntimeCli(['render', '--context', file, '--store', store, '--package-root', packageB], (line) => output.push(line));
    expect(JSON.parse(output[0]!)).toMatchObject({ runtimeId: 'gru-command-workflows@16' });
    expect(JSON.parse(readFileSync(bindingFile, 'utf-8'))).toMatchObject({ runtime_id: 'gru-command-workflows@16' });
  });

  it('CLI invocation validates a bound lane under retained A, not the installed B validator', () => {
    const context = fixture();
    const lane = join(dirname(context.projectRoot), 'retained-validation');
    const fresh = join(dirname(context.projectRoot), 'new-validation');
    git(context.projectRoot, ['worktree', 'add', '-qb', 'retained-validation', lane]);
    git(context.projectRoot, ['worktree', 'add', '-qb', 'new-validation', fresh]);
    const store = join(temp(), 'store');
    const file = join(temp(), 'context.json');
    const valid = { ...context, projectId: 'legacy', worktreeRoot: lane, knowledgeRoot: join(lane, 'gru-output') };
    writeFileSync(file, JSON.stringify(valid));
    const invoke = (packageRoot: string): { runtimeId: string } => {
      const output: string[] = [];
      runWorkflowRuntimeCli(['render', '--context', file, '--store', store, '--package-root', packageRoot], (line) => output.push(line));
      return JSON.parse(output[0]!) as { runtimeId: string };
    };
    expect(invoke(repoRoot).runtimeId).toBe('gru-command-workflows@15');
    const bindingFile = join(git(lane, ['rev-parse', '--path-format=absolute', '--git-dir']), 'gru-command/bmad-runtime.json');
    const original = readFileSync(bindingFile, 'utf-8');
    rmSync((JSON.parse(original) as { runtime_dir: string }).runtime_dir, { recursive: true });
    expect(invoke(repoRoot).runtimeId).toBe('gru-command-workflows@15'); // identical-byte restoration after validation
    expect(readFileSync(bindingFile, 'utf-8')).toBe(original);
    const packageB = packageCopy();
    const validator = join(packageB, WORKFLOW_RESOURCE_DIR, 'scripts/context.mjs');
    writeFileSync(validator, readFileSync(validator, 'utf-8').replace('export function validateContext(raw, protectedRoots = []) {',
      'export function validateContext(raw, protectedRoots = []) {\n  if (raw?.projectId === "legacy") throw new Error("B rejects legacy");'));
    writeWorkflowManifest(packageB, 16);
    expect(invoke(packageB).runtimeId).toBe('gru-command-workflows@15');
    expect(readFileSync(bindingFile, 'utf-8')).toBe(original);
    const next = { ...valid, worktreeRoot: fresh, knowledgeRoot: join(fresh, 'gru-output'), artifactRoot: join(temp(), 'new-job') };
    writeFileSync(file, JSON.stringify(next));
    expect(() => invoke(packageB)).toThrow(/B rejects legacy/u);
    expect(existsSync(join(git(fresh, ['rev-parse', '--path-format=absolute', '--git-dir']), 'gru-command/bmad-runtime.json'))).toBe(false);
    expect(existsSync(next.artifactRoot)).toBe(false);
    rmSync(join(packageB, WORKFLOW_RESOURCE_DIR), { recursive: true });
    writeFileSync(file, JSON.stringify(valid));
    expect(invoke(packageB).runtimeId).toBe('gru-command-workflows@15'); // no current bundle available
  });

  it('the explicit render CLI records the bound workflow and rejects incomplete/unknown arguments', () => {
    const context = fixture();
    const file = join(temp(), 'context.json');
    writeFileSync(file, JSON.stringify(context));
    const lines: string[] = [];
    runWorkflowRuntimeCli(['render', '--context', file, '--store', temp(), '--package-root', repoRoot, '--route', 'small-change'], (line) => lines.push(line));
    expect(JSON.parse(lines[0]!)).toMatchObject({ runtimeId: 'gru-command-workflows@15' });
    for (const args of [[], ['verify', '--bogus'], ['manifest', repoRoot, '--version', '0'], ['render', '--context', file], ['render', '--unknown', 'x']]) {
      expect(() => runWorkflowRuntimeCli(args, () => {})).toThrow(/usage:/u);
    }
  });
});

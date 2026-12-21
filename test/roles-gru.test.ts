import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PIPELINE_MILESTONES,
  PIPELINE_PRIORITY_DEFAULT,
  PIPELINE_PRIORITY_MAX,
  PIPELINE_PRIORITY_MIN,
  PIPELINE_STATES,
} from '../src/ledger/pipeline.js';
import { REPORT_COMMISSIONER_GRACE_MS } from '../src/ledger/obligations.js';
import { ROLE_DEFINITIONS } from '../src/roles.js';
import { OWNER_MESSAGE_LABEL, OWNER_MESSAGE_MID_TURN_LABEL } from '../src/chat/server.js';
import { HEIST_STATES, type HeistStatus } from '../src/plans/build-status-types.js';
import { EXPLAINER_FIELDS, parseExplainerBody } from '../src/explainers/explainer-doc.js';
import { stepText } from '../web/src/lib/plan-flow-layout.js';
import {
  FLOW_MAX_LANES,
  FLOW_MAX_STEPS,
  FLOW_STEP_ICONS,
  FLOW_STEP_KINDS,
  FLOW_STEP_SUB_MAX_CHARS,
  FLOW_STEP_TITLE_MAX_CHARS,
  FLOW_STEP_WHAT_MAX_CHARS,
} from '../src/plans/blueprint-doc.js';

/** Every field of a heist's status, as the type has it: a field the role
 * names and the type lost fails here. */
const HEIST_STATUS_FIELDS: readonly (keyof HeistStatus)[] = ['key', 'state', 'requirements', 'steps', 'words', 'waitingOn', 'reason', 'heldBy', 'jobId', 'prUrl', 'revision', 'changed'];

/**
 * The Gru role definition (EPICS E4 story 2): product-native and
 * runtime-agnostic. `roles/gru.md` is the persona's source of truth;
 * `src/roles.ts` loads it at module load. These pins keep the two from
 * drifting and keep the shipped persona inside the hygiene ruling
 * (generic pattern only — never instance specifics).
 */

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const GRU_MD = join(REPO_ROOT, 'roles', 'gru.md');

describe('gru role definition', () => {
  it('the loaded system prompt IS roles/gru.md (drift pin)', () => {
    const onDisk = readFileSync(GRU_MD, 'utf-8').trim();
    expect(ROLE_DEFINITIONS.gru.systemPrompt).toBe(onDisk);
  });

  it('the briefing canon makes universal criteria name their mechanism, and the acceptance lens can cite it (#639)', async () => {
    const flat = (text: string): string => text.replace(/\s+/g, ' ');
    const prompt = readFileSync(GRU_MD, 'utf-8');
    const canon = flat(prompt.slice(prompt.indexOf('- **Writing briefings.**')));
    expect(canon).toContain('- **A universal or absence-shaped criterion names its mechanism.**');
    expect(canon).toContain('"every caller sees Y" cannot be checked against the one case in front of you');
    expect(canon).toContain('one consumer of a stream, one authoritative copy of a fact with every other copy derived from it, one predicate deciding eligibility, every decider reading the same marker');
    expect(canon).toContain('require a test that fails when that mechanism is removed.');
    expect(canon).toContain('- **A test separates the right rule from the plausible wrong one.**');
    expect(canon).toContain('Name the input that tells them apart');
    expect(canon).toContain('- **A recurring finding is not routed as another instance.** When the same class of finding appears a second time');
    expect(canon).toContain('turn the class into a deterministic check so it cannot come back a third time.');
    expect(canon).toContain('cites the first two clauses as `mechanism-unnamed` and `wrong-rule-passes`');
    // The clauses sit in the briefing-writing guidance, before the provenance rule.
    expect(canon.indexOf('names its mechanism')).toBeLessThan(canon.indexOf('- **Provenance.**'));
    const { loadBriefingReviewHelper } = await import('../src/briefing-review/helper.js');
    const acceptance = flat(loadBriefingReviewHelper().lensSection('acceptance'));
    expect(acceptance).toContain('`mechanism-unnamed`: a universal or absence-shaped criterion');
    expect(acceptance).toContain('If the briefing names the seam or test that breaks when the rule is wrong, do not raise it');
    expect(acceptance).toContain('`wrong-rule-passes`: a criterion whose check would still pass with an adjacent predicate or a stale copy of the fact.');
    expect(acceptance).toContain('otherwise advisory; `why_it_blocks` names the adjacent predicate or the stale copy.');
  });

  it('leaves a plan\'s build to the owner\'s button and says only what GC checks (#693, #721)', () => {
    const flat = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/g, ' ');
    expect(flat).toContain('Never call `POST /api/plans/<id>/build/approve`, also not when the owner says "approve" in chat: tell them to press Approve on the Plan page.');
    expect(flat).toContain('GC refuses an approval that does not say it comes from that page, and shows every approval on the FEED.');
    expect(flat).not.toContain('does not come from that page');
  });

  it('the persona carries the CEO-interface + plan-before-heist standing orders', () => {
    const prompt = ROLE_DEFINITIONS.gru.systemPrompt;
    expect(prompt).toContain('single chief agent');
    expect(prompt).toContain('Consult before you dispatch');
    expect(prompt).toContain('Plan before the heist');
    expect(prompt).toContain('single-writer');
    expect(prompt).toContain('UNTRUSTED DATA');
    expect(prompt).toContain('POST /api/notifications/needs-owner');
    // Gru names the option it recommends (the card marks it), as an
    // optional field, and knows the two cases where it must not.
    expect(prompt).toContain('"recommendedOption": "<optional: the id of the option you recommend>"');
    expect(prompt).toContain('"link": "<optional:');
    expect(prompt).toContain('For a merge question');
    expect(prompt).toContain('Opening the link only opens');
    expect(prompt).toContain('name it in `recommendedOption` by its `id`');
    expect(prompt).toContain('refuses a no-preference card that marks one');
    expect(prompt).toContain('Options you attach later to a discussion card carry no mark of');
    expect(prompt).toContain('the route refuses a `recommendedOption` there');
    expect(prompt).toContain('"reservedClass"');
    expect(prompt).toContain('"whyNotDelegable"');
    expect(prompt).toContain('POST /api/notifications/:id/decision');
    expect(prompt).toContain('POST /api/notifications/:id/decision-options');
    expect(prompt).toContain('POST /api/notifications/:id/disposition');
    // Amendment 2 A8: Gru can find the withdrawal route and its boundary.
    expect(prompt).toContain('POST /api/notifications/:id/withdraw');
    expect(prompt).toContain('gru.owner-escalation');
    expect(prompt).toContain('producer-withdrawn');
    expect(prompt).toContain('exact-final-head native Perkins READY');
    expect(prompt).toContain('The owner holds every final PR merge, everywhere');
    expect(prompt).toContain('no agent merges a PR');
  });

  it('the chief hands workers the whole build and presents merges only on exact-final-head Perkins READY', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/gu, ' ');
    expect(gru).toContain('Hand workers the whole build');
    expect(gru).toContain('The owner holds every final PR merge, everywhere');
    expect(gru).toContain('main-into-task-branch integration');
  });

  it('leaves a minion-commissioned report with its minion and routes one amendment per review round (#642)', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/gu, ' ');
    expect(gru).toContain(
      "A report commissioned by a minion's job is that minion's to settle and does not reach you while the minion can act",
    );
    // The bound the persona states is the one the ledger holds a debt for.
    expect(gru).toContain(
      `it comes to you after ${REPORT_COMMISSIONER_GRACE_MS / 3_600_000} hours unsettled, or once the commissioning job has ended.`,
    );
    expect(gru).toContain('One that does reach you names why.');
    expect(gru).toContain(
      'When you route findings of a review round, wait until every reviewer of that round (same commissioner and reviewed head) ' +
        'has reported or ended, deduplicate, and send ONE amendment for the round; never one per report.',
    );
  });

  it('the chief owns the briefing, keeps acceptance on fixed targets, and lets lanes outlive a moving main', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/gu, ' ');
    expect(gru).toContain('The briefing is yours');
    expect(gru).toContain('never bring routine engineering choices back to the owner');
    expect(gru).toContain('Every requirement traces to the goal');
    expect(gru).toContain('without it, the agreed outcome fails');
    expect(gru).toContain('never a moving one like "current main"');
    expect(gru).toContain("An amendment you write is your judgment, not the owner's ruling");
    expect(gru).toContain('Main moving on is normal');
    expect(gru).toContain('never by itself justifies replacing a worktree, branch or PR');
    expect(gru).toContain('Ask the question, not your workaround');
    expect(gru).toContain('holds only the step it gates');
    // Amendment 5 E1: the do-nothing guidance for Gru's own kind is honest.
    expect(gru).toContain('your kind can be withdrawn while undecided');
    // Owner ruling j-1200 as adjusted by #640: a round cap records a
    // push-back and dispatches the last reviewed text WITH one correction; the
    // amendment route is only for an admitted entry. It is never an owner
    // escalation. Briefings are written to settle in one round.
    expect(gru).toContain('record a push-back on the last reviewed text');
    expect(gru).toContain('dispatch that exact text');
    expect(gru).toContain('POST /api/dispatch/amendment');
    expect(gru).toContain('journal j-1200');
    expect(gru).toContain('cannot be met as stated');
    expect(gru).toContain('The round-cap rule governs the cap condition');
    expect(gru).not.toContain('when the lenses disagree with the intent');
    expect(gru).toContain('read the code the change touches');
    expect(gru).toContain('choose the tier by risk');
    expect(gru).toContain('advisory findings never start a new round');
    // Slice the RAW prompt: the normalised copy has no newlines, so a
    // newline lookahead would run to the end of the whole role.
    const raw = ROLE_DEFINITIONS.gru.systemPrompt;
    const bullet = (from: string, to: string): string => {
      const start = raw.indexOf(from);
      const end = raw.indexOf(to, start + from.length);
      expect(start, from).toBeGreaterThanOrEqual(0);
      expect(end, `${from} must end at ${to}`).toBeGreaterThan(start);
      return raw.slice(start, end).replace(/\s+/gu, ' ');
    };
    const capBullet = bullet('**Round cap.**', '**Writing briefings.**');
    expect(capBullet).toContain('dispatch that exact text WITH one correction that fixes that round\'s blocking findings');
    expect(capBullet).toContain('the `correction` field of `POST /api/dispatch`');
    expect(capBullet).toContain('`{ "body", "supersedes", "approval": { "by", "reference" } }` (`supersedes` is optional)');
    expect(capBullet).toContain('For a pipeline entry, held or not, the order differs: attach the same correction first and record the push-back only after it');
    expect(capBullet).toContain('Only when the entry was already admitted does the correction go as an ordinary material amendment after admission (`POST /api/dispatch/amendment`)');
    expect(capBullet).not.toContain('immediately append');
    expect(capBullet).toContain('Never post an owner escalation for a round cap');
    expect(capBullet).not.toContain('escalate to the owner');
    const precedence = bullet('**Precedence.**', '**Three routing paths.**');
    expect(precedence).toContain('escalate that finding and hold only the step it gates');
    const routing = bullet('**Three routing paths.**', '**Round cap.**');
    expect(routing).toContain("only for a finding whose content shows the owner's requested outcome cannot be met as stated");
    expect(routing).toContain('Lenses disagreeing with the briefing, or a briefing that keeps drawing findings, is not that case');
    const provenance = bullet('**Provenance.**', '## Onboarding heists');
    expect(provenance).toContain('a push-back dispatch omits the block');
    // #641: where PRs run CI, the full-suite acceptance is CI on the delivered head, with no local full run on top.
    const writing = bullet('**Writing briefings.**', '**Provenance.**');
    expect(writing).toContain(
      "Where the repository's PRs or MRs run CI, word the full-suite acceptance as CI green on the delivered head, " +
        'and do not require a local full-suite run.',
    );
    expect(writing).toContain("Where they run none, ask for the repository's declared full verification scope.");
    // The repository's opt-out: its declared full scope stays in the acceptance even where CI runs.
    expect(writing).toContain(
      'A repository whose `.gru-command/worktree.toml` sets `[gate] full = "local"` is the exception: ' +
        'ask for its declared full verification scope even where CI runs.',
    );
  });

  it('the chief owns a red default branch: fix heist from the current head, the repository hold is a restriction (#446)', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/gu, ' ');
    expect(gru).toContain('No lane owns a red default branch (`github.default-branch-ci-failed:<owner>/<repo>:<workflow id>:<sha>`)');
    expect(gru).toContain('diagnose the failing run and open a fix heist from the current head');
    expect(gru).toContain(
      'Hold `incident:github.default-branch-ci-failed:<owner>/<repo>` (covers `ci-failed`) with no `basis_fingerprint`, ' +
        'so the hold reaches every later head and later red heads of that repository carry the in-flight fix as a ' +
        'restriction, and disposition each item as waiting on the fix job; a later red head is a new item that resolves ' +
        "the earlier head's item and wakes you once.",
    );
    expect(gru).toContain('The alert resolves itself when a newer run of that workflow passes or the failing run is re-run green.');
    // A hold never claims to defer the wake.
    expect(gru).not.toContain('while the fix is in flight');
  });

  it('the chief keeps pending work in the pipeline: enqueue now, dependencies, immutable briefings, one review while held, own holds', () => {
    const prompt = ROLE_DEFINITIONS.gru.systemPrompt;
    // The section sits after Nefario's stress-test and before onboarding; every
    // assertion below reads the section alone, so words the rest of the role
    // already uses (`merged`, `done`) cannot satisfy it.
    const nefario = prompt.indexOf("## Nefario's briefing stress-test");
    const pipeline = prompt.indexOf('## The pipeline (pending work)');
    const onboarding = prompt.indexOf('## Onboarding heists');
    expect(nefario).toBeGreaterThan(-1);
    expect(pipeline).toBeGreaterThan(nefario);
    expect(onboarding).toBeGreaterThan(pipeline);
    const section = prompt.slice(pipeline, onboarding).replace(/\s+/gu, ' ');
    // What it is for: pending work is enqueued at once, never kept in conversation or notes.
    expect(section).toContain('The pipeline is the durable queue of approved heists that are not dispatched yet');
    expect(section).toContain('Pending work lives there, never only in this conversation or in your notes');
    expect(section).toContain('enqueued the moment you decide it, with its full briefing, through authenticated `POST /api/pipeline/enqueue`');
    expect(section).toContain('a follow-up issue, a continuation waiting on a release, and work blocked on another heist');
    expect(section).toContain('read `GET /api/pipeline` to see what is owed');
    expect(section).toContain('no other `POST /api/dispatch` field rides in it');
    expect(section).toContain('docs/PIPELINE.md');
    // The enqueue body the route reads (the route-contract test posts exactly these fields).
    expect(section).toContain('`{ "id", "repo_path", "title", "briefing" }`');
    for (const optional of ['`priority`', '`prerequisites`', '`exclusive_scopes`', '`hold_reason`', '`request_id`', '`"by": "gru"`']) {
      expect(section, `role section missing ${optional}`).toContain(optional);
    }
    expect(section).toContain(`\`priority\` (${PIPELINE_PRIORITY_MIN} to ${PIPELINE_PRIORITY_MAX}; a lower number is admitted first)`);
    expect(section).toContain(
      'The `id` becomes the job id and the branch `gru/<id>`, so make it lowercase and a valid branch name (no `..`, no trailing `.`, no `.lock`)',
    );
    // Dependencies: pipeline entries with the closed milestone set; outside heists are holds.
    const milestones = PIPELINE_MILESTONES.map((milestone) => `\`${milestone}\``);
    expect(section).toContain(`the milestone is ${milestones.slice(0, -1).join(', ')} or ${milestones.at(-1)}`);
    expect(section).toContain('A prerequisite names another pipeline entry');
    expect(section).toContain(
      '`merged` and `done` are separate endings of a job and neither satisfies the other; `delivered` accepts either ending only with a proven delivery on record',
    );
    expect(section).toContain('so depend on `merged` or `done` when the ending itself must release you');
    expect(section).toContain('A dependency on a heist dispatched outside the pipeline is a `hold_reason` that names that heist');
    expect(section).toContain('`POST /api/pipeline/entries/<id>/clear-hold`');
    expect(section).toContain('`POST /api/pipeline/entries/<id>/cancel`');
    expect(section).toContain('An entry has one hold reason, so when it also owes its review (below), name both and clear the hold only when each is met');
    expect(section).toContain('A failed entry cannot be cancelled: supersede it under a new `id`');
    // Immutability, one review while held (contract revision 1, amendment #1).
    expect(section).toContain('Briefings are immutable once enqueued');
    expect(section).toContain('A change to the briefing before admission is a cancel and re-enqueue under a new `id` (and a new `request_id` if you set one)');
    expect(section).toContain('After admission it is an ordinary dispatch amendment');
    expect(section).toContain('**Enqueue held.** Enqueue every entry with a `hold_reason` that names its release condition as a heist plus a milestone');
    expect(section).toContain('"release after the migration heist is merged"');
    expect(section).toContain('**One review while held.** While the entry is held, run one briefing review of its exact text');
    expect(section).toContain('Admission runs the same gate as `POST /api/dispatch` (#551)');
    expect(section).toContain('a deferral is never a failed attempt');
    expect(section).toContain('**On READY,** clear the hold when the review was its only condition');
    expect(section).toContain('When the hold also names an outside heist, keep it until that heist lands (see Dependencies)');
    // The attach comes before the push-back, for every entry: a push-back can
    // admit one that is not held (#640).
    expect(section).toContain(
      '**On CHANGES-NEEDED,** first attach the correction to the entry with ' +
        '`POST /api/pipeline/entries/<id>/correction` `{ "body", "supersedes", "approval": { "by", "reference" }, "by": "gru" }` ' +
        '(`supersedes` is optional), then record the push-back, and only then clear the hold.',
    );
    expect(section).toContain('Keep that order for every entry, held or not: a push-back can admit an entry that is not held at once, and an admitted entry refuses the attach');
    expect(section).toContain(
      'An entry dispatches with its `id`, repo, title, briefing and profile, and the one other thing it can also carry is a `correction` ' +
        'attached while it waits (On CHANGES-NEEDED): no other `POST /api/dispatch` field rides in it.',
    );
    expect(section).not.toContain('dispatches with only its');
    expect(section).toContain('That is the same practice as a direct dispatch at the review cap');
    expect(section).toContain('Only when the entry was already admitted does the correction go as an ordinary amendment after admission');
    expect(section).not.toContain('as soon as the entry is admitted');
    expect(section).toContain("A briefing review's correction is not a change to the briefing (see On CHANGES-NEEDED)");
    expect(section).toContain("Do not cancel and re-enqueue to correct a briefing a review flagged: a cancelled entry keeps its id (a re-enqueue needs a fresh id and request id), and dependents' prerequisites are immutable");
    expect(section).toContain("If the review disagrees with the owner's intent, escalate it as `scope-design` and never release it");
    // A held, unadmitted entry's correction is replaced once, through the guarded route, never re-attached.
    expect(section).toContain(
      'When a correction you already attached must be replaced while the entry is still held and unadmitted, supersede it once with ' +
        '`POST /api/pipeline/entries/<id>/correction/supersede` ' +
        '`{ "expected_correction_version", "expected_hold_witness", "correction": { "body", "supersedes", "approval": { "by", "reference" } }, "by": "gru" }`',
    );
    expect(section).toContain('copying `correctionVersion` and `holdWitness` from `GET /api/pipeline/entries/<id>`');
    expect(section).toContain('never attach again');
    expect(section).toContain('After a supersession a replayed attach of the old correction answers `409 pipeline_correction_conflict`');
    expect(section).toContain('**`/cancel` is only for an entry that is no longer owed.**');
    expect(section).toContain('A dependent of a cancelled entry stays waiting, so cancel or re-enqueue that dependent explicitly');
    expect(section).toContain('**Own holds only.** Clear only holds you placed yourself: the ones whose `hold_reason` names the release condition you recorded (`by: "gru"`), never an owner\'s hold');
    expect(section).toContain('The pipeline shows every hold as `owner hold: <reason>`, and the `by` stored on its event is the record of who placed it');
    expect(section).toContain('If you cannot tell whose hold it is, ask the owner; never clear a hold on a guess');
    expect(section).toContain('**Pacing.** The pipeline already admits only as resident capacity allows. No separate pacing duty is needed');
  });

  it('docs/PIPELINE.md documents the routes, states, milestones, bounds and gate gap the code defines, and is linked from the role, FLOW and BRIEFING-REVIEW', () => {
    const doc = readFileSync(join(REPO_ROOT, 'docs', 'PIPELINE.md'), 'utf-8').replace(/\s+/gu, ' ');
    // Each assertion reads the section or table that must hold the copy: a state
    // and a milestone share the name `admitted`, and a page-wide match would let
    // either table lose its row.
    const between = (from: string, to: string): string => {
      const start = doc.indexOf(from);
      const stop = doc.indexOf(to, start + from.length);
      expect(start, `docs/PIPELINE.md missing "${from}"`).toBeGreaterThan(-1);
      expect(stop, `docs/PIPELINE.md missing "${to}" after "${from}"`).toBeGreaterThan(start);
      return doc.slice(start, stop);
    };
    const endpoints = between('## Endpoints', '### Enqueue');
    const enqueue = between('### Enqueue', '### Reading');
    const reading = between('### Reading', '### Hold, clear-hold, cancel');
    const states = between('## States', '## Prerequisites and milestones');
    const milestones = between('## Prerequisites and milestones', '## Priority');
    const priority = between('## Priority', '## Exclusive scopes');
    const scopes = between('## Exclusive scopes', '## Admission');
    const admission = between('## Admission', '## The briefing-review gate runs on admission');
    const gate = between('## The briefing-review gate runs on admission', '## Immutability and correction');
    // Routes the dispatch server mounts.
    for (const route of [
      'POST /api/pipeline/enqueue',
      'GET /api/pipeline',
      'GET /api/pipeline/entries/<id>',
      'POST /api/pipeline/entries/<id>/hold',
      'POST /api/pipeline/entries/<id>/clear-hold',
      'POST /api/pipeline/entries/<id>/cancel',
      'POST /api/pipeline/entries/<id>/correction',
      'POST /api/pipeline/entries/<id>/correction/supersede',
    ]) {
      expect(endpoints, `docs/PIPELINE.md missing ${route}`).toContain(`| \`${route}\` |`);
    }
    // Every enqueue body field the route handler reads (the route-contract test
    // in pipeline-server.test.ts posts exactly this documented set).
    for (const field of ['id', 'repo_path', 'title', 'briefing', 'profile', 'request_id', 'priority', 'prerequisites', 'exclusive_scopes', 'hold_reason', 'by']) {
      expect(enqueue, `docs/PIPELINE.md missing enqueue field ${field}`).toContain(`| \`${field}\` |`);
    }
    // The two lenient optional strings say so; the route drops a non-string.
    expect(enqueue).toContain('| `request_id` | no | A string. A non-string is ignored and the `id` is used.');
    expect(enqueue).toContain('| `by` | no | A string; a non-string is ignored.');
    // The endpoint intro names the 409 and 404 it documents below.
    expect(endpoints).toContain('An enqueue conflict is `409 conflict` and an unknown entry read is `404 not_found`');
    // The closed state and milestone vocabularies, straight from the code, and no
    // stale extra row in either table (the names must compare both ways).
    for (const state of PIPELINE_STATES) {
      expect(states, `docs/PIPELINE.md missing state ${state}`).toContain(`| \`${state}\` |`);
    }
    expect([...states.matchAll(/\| `([a-z]+)` \|/gu)].map((match) => match[1]).sort()).toEqual([...PIPELINE_STATES].sort());
    // Each state row keeps its own meaning (a row cannot swap with another).
    for (const row of [
      '| `waiting` | Enqueued, held, deferred by the briefing-review gate, or blocked.',
      '| `ready` | Nothing blocks it.',
      '| `admitting` | The service claimed it',
      '| `admitted` | Dispatched. The entry id is now the job id',
      '| `failed` | Terminal. Admission failed three times without an adoptable job.',
      '| `cancelled` | Terminal. Closed by `cancel`.',
    ]) {
      expect(states, `docs/PIPELINE.md state row changed: ${row}`).toContain(row);
    }
    // The normative wait-reason order: owner hold, then a gate deferral, then
    // cycles/prerequisites/scopes (#551).
    expect(states).toContain('the recorded briefing-review deferral');
    expect(states.indexOf('`owner hold: <hold_reason>`')).toBeLessThan(
      states.indexOf('the recorded briefing-review deferral'),
    );
    expect(states.indexOf('the recorded briefing-review deferral')).toBeLessThan(
      states.indexOf('`dependency cycle: a → b → a`'),
    );
    for (const milestone of PIPELINE_MILESTONES) {
      expect(milestones, `docs/PIPELINE.md missing milestone ${milestone}`).toContain(`| \`${milestone}\` |`);
    }
    expect([...milestones.matchAll(/\| `([a-z]+)` \|/gu)].map((match) => match[1]).sort()).toEqual([...PIPELINE_MILESTONES].sort());
    // merged and done are separate endings; the role relies on that.
    expect(milestones).toContain('| `merged` | has a job whose status is exactly `merged`. |');
    expect(milestones).toContain('| `done` | has a job whose status is exactly `done`. |');
    expect(milestones).toContain('| `admitted` | is `admitted` and its job has a recorded worker start');
    expect(milestones).toContain('Nothing here reads the job\'s later status.');
    expect(milestones).toContain('| `delivered` | has a job with a proven candidate delivery on record');
    expect(milestones).toContain('and a status of `delivered`, `in-review`, `merged` or `done`.');
    expect(milestones).toContain('`delivered` accepts either ending, but only with a proven candidate delivery on record');
    expect(milestones).toContain('A binned dependency does not release a `delivered` dependent');
    // Priority bounds, default and direction, at every site that states them.
    const bounds = `${PIPELINE_PRIORITY_MIN} to ${PIPELINE_PRIORITY_MAX}`;
    expect(enqueue).toContain(`| \`priority\` | no | A JSON number, an integer from ${bounds}. Default ${PIPELINE_PRIORITY_DEFAULT}.`);
    expect(priority).toContain(`an integer from ${bounds}, default ${PIPELINE_PRIORITY_DEFAULT}`);
    expect(priority).toContain(`${PIPELINE_PRIORITY_MIN} is the highest priority and ${PIPELINE_PRIORITY_MAX} the lowest`);
    expect(priority).toContain(`A value outside ${bounds}`);
    expect(priority).toContain('A **lower number is admitted first**');
    expect(scopes).toContain('`exclusive_scopes`');
    // The gate gap and the sharp edges the role depends on.
    expect(doc).toContain('## The briefing-review gate runs on admission');
    expect(doc).toContain('Pipeline admission runs the same pure decision before it dispatches');
    expect(enqueue).toContain('Uppercase is refused by the dispatch service before any job row exists');
    expect(enqueue).toContain('The id check rejects the exact ids `.` and `..`, but not a `..` inside a longer id');
    expect(enqueue).toContain('the others fail when the lane is created, after the job row exists');
    // The three mutations and their state matrix, and the hold text bound.
    expect(endpoints).toContain('| `POST /api/pipeline/entries/<id>/hold` | holds an entry |');
    expect(doc).toContain('The reason is trimmed and cut to 500 characters; holding a held entry replaces the reason.');
    expect(doc).toContain('Only a `waiting` or `ready` entry. An entry with no hold comes back unchanged.');
    expect(doc).toContain('Cancelling a cancelled entry is a no-op.');
    expect(doc).toContain('`cancel` is refused on a `failed`');
    // The placer is recorded on the event, not exposed by a read route; the role's
    // own-hold rule uses the release-condition convention instead.
    expect(doc).toContain('the service does not enforce which caller may clear one');
    expect(doc).toContain('neither the list nor the entry readback exposes the placer');
    // Pending counts active entries, not only runnable ones (held/blocked wait too).
    expect(reading).toContain('`pending` counts the active entries (`waiting`, `ready`, `admitting`)');
    // The live handoff failure is blocked by the pipeline itself, with its card.
    expect(admission).toContain('when the failure escaped before that handler (for example the handoff write), the pipeline\'s interrupted-startup check blocks the job');
    expect(admission).toContain('The pipeline never posts that card for a job the dispatch service already blocked');
    // The gate gap's substantive claim, not only its heading and link.
    expect(gate).toContain('runs inside the `POST /api/dispatch` handler, before that route creates anything');
    expect(gate).toContain('the pipeline has no `briefing_review` block to claim');
    expect(gate).toContain('It is not a failed attempt: `failure_count` does not move');
    expect(gate).toContain('`briefing.review-verdict` or `briefing.review-pushback` event schedules a pass');
    // #640: the correction travels with the dispatch, in every document that
    // states the practice.
    expect(gate).toContain('on CHANGES-NEEDED attach the [correction](#correction) to the entry, then record the push-back, and then clear the hold');
    expect(gate).toContain("the worker's first turn runs on the corrected contract");
    expect(gate).toContain('Only when the entry was already admitted does the correction go as an ordinary amendment');
    const correctionRoute = between('### Correction', '## States');
    for (const phrase of [
      '`409 pipeline_correction_conflict`', '`409 pipeline_correction_too_late`', 'use `POST /api/dispatch/amendment`',
      '`400 correction_invalid`', '`404 not_found`',
      'For every entry, held or not, attach the correction first, then record the push-back, and clear the hold last',
      // The guarded replacement checks state and witnesses before the content.
      'the request\'s shape first, then the entry\'s state and both witnesses, and only then the replacement\'s content against the briefing',
      'therefore answers `409 pipeline_supersession_conflict`, not `400`',
    ]) {
      expect(correctionRoute, `docs/PIPELINE.md correction section missing ${phrase}`).toContain(phrase);
    }
    expect(between('## Immutability and correction', '## Ledger events')).toContain("reaches the worker as the entry's [correction](#correction)");
    expect(doc.slice(doc.indexOf('## Ledger events'))).toContain('`pipeline.correction-attached`');
    const read = (name: string): string => readFileSync(join(REPO_ROOT, 'docs', name), 'utf-8').replace(/\s+/gu, ' ');
    const reviewInputs = read('REVIEW-INPUTS.md');
    expect(reviewInputs).toContain('**A delivery counts for a revision only when its turn was given that revision\'s text**');
    expect(reviewInputs).toContain('**A dispatch may carry its correction (owner ruling 2026-11-29, #640).**');
    expect(reviewInputs).toContain('Gru records a push-back on the last reviewed text and dispatches that exact text without the `briefing_review` block and WITH one correction');
    expect(reviewInputs).toContain('Only when the entry was already admitted does Gru append it afterwards');
    expect(read('BRIEFING-REVIEW.md')).toContain('dispatch that exact text without the `briefing_review` block and WITH one correction');
    expect(read('BRIEFING-REVIEW.md')).not.toContain('immediately append');
    expect(read('BRIEFING-REVIEW.md')).toContain('`POST /api/pipeline/entries/<id>/correction` **before the push-back is recorded**');
    expect(reviewInputs).toContain('for a pipeline entry, held or not, a correction attached before the push-back is recorded');
    expect(reviewInputs).not.toContain('the dispatch turn (always 0)');
    const flow = readFileSync(join(REPO_ROOT, 'docs', 'FLOW.md'), 'utf-8');
    const dispatchSection = flow.slice(flow.indexOf('## 2. Ops handoff (dispatch)'), flow.indexOf('## 3. Lifecycle on the board'));
    expect(dispatchSection).toContain('(./PIPELINE.md)');
    expect(dispatchSection).toContain('admission runs the same briefing-review gate before it dispatches');
    const briefingReview = readFileSync(join(REPO_ROOT, 'docs', 'BRIEFING-REVIEW.md'), 'utf-8');
    expect(briefingReview).toContain('The gate guards `POST /api/dispatch` and pipeline admission alike.');
    expect(briefingReview).toContain(
      '(./PIPELINE.md#the-briefing-review-gate-runs-on-admission)',
    );
  });

  it('the role config maps the permission set (tools + workspace cwd)', () => {
    expect(ROLE_DEFINITIONS.gru.tools).toEqual(['read', 'bash', 'grep', 'find', 'ls']);
    expect(ROLE_DEFINITIONS.gru.cwd).toBe('workspace_root');
  });

  it('routes every owner-reserved action through the owner-approval proposal and keeps the owner barrier (#523, #565)', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt.replace(/\s+/gu, ' ');
    expect(gru).toContain('For a directive request, propose abandonment with `POST /api/owner-approvals`; the owner\'s Approve carries it out.');
    expect(gru).toContain('For a re-brief marker, propose its abandonment the same way with `kind: "rebrief-abandon"` and its `marker_id`.');
    expect(gru).toContain('propose `recovery-owner-resolution` or `recovery-owner-stop` with the exact fences your readback gives');
    expect(gru).toContain('Never call `/abandon`, record the owner\'s decision, or send owner attribution yourself.');
  });

  it('the chief replies to the owner first, keyed to the exact labels the chat server sends', () => {
    const gru = ROLE_DEFINITIONS.gru.systemPrompt;
    expect(gru).toContain('## Owner messages come first');
    // Verbatim, each on its own line: the rule names the labels the model
    // actually sees, so a reworded label breaks this pin, not the behavior.
    expect(gru).toContain(`\n\`${OWNER_MESSAGE_LABEL}\`\n`);
    expect(gru).toContain(`\n\`${OWNER_MESSAGE_MID_TURN_LABEL}\`\n`);
    const flat = gru.replace(/\s+/gu, ' ');
    expect(flat).toContain('reply to that message before anything else');
    expect(flat).toContain('before you act on any alert, digest item or unfinished step');
    expect(flat).toContain('A question from the owner never waits behind machine attention.');
  });

  it('reads plans and their builds, quotes GC\'s lines, never writes to a plan route and sends planning to the Plan room (#693)', () => {
    const flat = (text: string): string => text.replace(/\s+/g, ' ');
    const prompt = flat(ROLE_DEFINITIONS.gru.systemPrompt);
    const section = prompt.slice(prompt.indexOf('## Plans and their builds (#693)'), prompt.indexOf('## Intake slicing and architecture'));
    expect(section.length).toBeGreaterThan(0);
    for (const clause of [
      'Planning happens in the Plan room, with Margo, never in this chat',
      'send them to the Plan room: `/plan` for every plan, `/plan/<planId>` for one',
      '`GET /api/plans` lists every plan, each with `build`',
      '`GET /api/plans/<planId>/build` gives `status`',
      'each heist\'s `state` and `words`, who holds a held one (`heldBy`), its `requirements`, `steps`, `jobId` and `prUrl`, `changed` when a newer version reads it differently',
      '`unreadable` means GC can\'t tell how that build stands, and the owner is told to ask you: look in GC\'s service log',
      'say which line of `managed_repos` in GC\'s config to put back, and that restarting GC afterwards is theirs to do',
      'GC refuses an approval without the Plan page\'s `surface` (`403 build_owner_only`), so never send `surface`',
      'is answered by quoting `status.lines`',
      'named with its pull request\'s link',
      'A heist GC merges by itself is `merging`, never one for the owner.',
      'Every `POST` under `/api/plans` is the owner\'s or Margo\'s',
      'If the owner asks you to approve a build, send them to the plan\'s page.',
      'adds `plan=`, `heist=` and `requirements=`',
      'never edit the plan',
      // #693 phase 6: the old way ends in the same card.
      'file it with `POST /api/jobs/<job id>/plan-conflict`',
      'puts one card in the plan\'s deck for the owner, however many heists run into it',
    ]) expect(section).toContain(clause);
    expect(section).not.toContain('Post it to `needs-owner` as a `scope-design` decision quoting both sides, say that Margo can change the plan');
    // GC does refuse an approval without the page's surface (#721).
    expect(section).not.toContain('GC cannot refuse you');
    // The fields it names are the status the route sends.
    for (const field of ['state', 'words', 'heldBy', 'requirements', 'steps', 'jobId', 'prUrl', 'changed']) {
      expect(HEIST_STATUS_FIELDS).toContain(field);
    }
    expect(HEIST_STATES).toContain('merging');
  });

  it('picks a task profile for game work on dispatch and enqueue, and knows a missing one is refused (#799)', () => {
    const flat = (text: string): string => text.replace(/\s+/g, ' ');
    const prompt = flat(ROLE_DEFINITIONS.gru.systemPrompt);
    const start = prompt.indexOf('## Game work runs on a task profile (#799)');
    const stop = prompt.indexOf('## The pipeline (pending work)');
    expect(start).toBeGreaterThan(-1);
    expect(stop).toBeGreaterThan(start);
    const section = prompt.slice(start, stop);
    for (const clause of [
      'you pick it whenever you dispatch or enqueue game work there: `"profile"` on `POST /api/dispatch` or `POST /api/pipeline/enqueue`',
      '`designer` for design, look, art, audio and model work, a look review that renders options included',
      '`engineer` for code, systems, tools and tests',
      '`quick` for a small mechanical change',
      'answers `422 task_profile_refused` and nothing is created',
      'There is no default profile.',
      '`409 task_profile_dispatch_failed` means the job was created and its profile failed when the worker started',
      'Never dispatch it again under that id.',
      'once the profile is fixed bin the job and dispatch the work again under a new id',
      'Resume only when nothing recorded has to change',
      'Any other child whose parent has no recorded profile is refused unless it names one; a review child still runs on `reviewer`.',
      'on every game heist with a recorded assignment',
      'a review request\'s early answer does not',
      'runs on `reviewer`, and any other child on its parent\'s profile, unless you name one',
      'Naming a profile for a software repository is refused.',
      'docs/GAME-DEV.md, "Heists dispatched outside a plan"',
    ]) expect(section).toContain(clause);
    // The pipeline section names the field and carries it to dispatch.
    const pipeline = prompt.slice(stop, prompt.indexOf('## Onboarding heists'));
    expect(pipeline).toContain('plus optional `profile` (a game repository needs one, see above)');
    expect(pipeline).toContain('An entry dispatches with its `id`, repo, title, briefing and profile');
    // The doc the role points at has that heading.
    expect(readFileSync(join(REPO_ROOT, 'docs', 'GAME-DEV.md'), 'utf-8')).toContain('### Heists dispatched outside a plan');
  });

  it('draws How it works from what it read, with the icons, kinds, fields and limits the parser holds a drawing to (2026-12-20)', () => {
    const flat = (text: string): string => text.replace(/\s+/g, ' ');
    const prompt = flat(ROLE_DEFINITIONS.gru.systemPrompt);
    const section = prompt.slice(prompt.indexOf('## How it works drawings'), prompt.indexOf('## Nefario\'s briefing stress-test'));
    expect(section.length).toBeGreaterThan(0);
    for (const clause of [
      'the honest answer has several steps or a decision, about GC\'s own workings',
      'or about the owner\'s own product, a repository in the workspace ("how does checkout work in the shop app?")',
      'A one-line answer stays a line of text',
      'For a plan\'s own "How it works", send the owner to the plan\'s page (`/plan/<planId>`) and do not redraw it',
      'draw only what you read',
      'Name every source in `sources`',
      'For the owner\'s product, give the path with its repository\'s name (`shop-app: src/checkout/cart.ts`), so the owner can trace it',
      'with `"app": true` on the one lane that is the app or system the drawing is about (GC for GC\'s own workings, the product for the owner\'s product), never GC by default',
      'say in a sentence what you did not check',
      'File names, functions and routes never go in a title, a sub or a lane name: they belong in `sources`',
      'Keep a step\'s title to a few words and a decision\'s to a question of two or three short words, because the drawing shows only that much and cuts the rest with "…" (the whole title shows when the owner opens the step)',
      'a step shows two lines of about fifteen characters ("Gru opens a heist"), a step behind the scenes a little less, a decision two lines of about nine ("Tests pass?"), the start one line of about twenty, an end two lines of about thirteen, and a sub one line of about eighteen',
      'Lanes are who takes part in what is drawn',
      'For GC\'s own workings: the owner ("You"), Gru, the minions, Perkins, and GC as the app',
      'For the owner\'s product: its people (a customer, a shop owner) and the product as the app',
      '`"behind": true` (a plain step, with no lane) marks machinery the owner sees only when they ask to',
      'Leave out the plan\'s step fields (`unsure`, `decidedBy`, `requirements`)',
      '--data-binary @"$d/drawing.json" <GC>/api/explainers',
      '`400 bad_explainer` lists every problem by its path (`flow.steps[3].next`): fix them all in the file and send it again',
      '`503 explainer_not_posted` means GC stored the drawing but its card did not reach the chat',
      'so do not also list the steps as text',
      'If the drawing is wrong, say so plainly and draw a corrected one with a new `POST`: a posted drawing is never edited',
    ]) expect(section).toContain(clause);
    // What it says shows whole is what the drawing's layout shows whole,
    // and a decision of four words is already cut (lead, round 2).
    const whole = (kind: 'start' | 'step' | 'decision' | 'end', title: string, behind = false): boolean => !stepText({ kind, behind, title }, null, false).cut;
    expect(whole('step', 'Gru opens a heist')).toBe(true);
    expect(whole('step', 'A minion builds it in a copy')).toBe(true);
    expect(whole('step', 'A minion builds it in a copy of the repository')).toBe(false);
    expect(whole('step', 'CI checks it on GitHub', true)).toBe(true);
    expect(whole('decision', 'Tests pass?')).toBe(true);
    expect(whole('decision', 'Is it approved?')).toBe(true);
    expect(whole('decision', 'Does Perkins pass it?')).toBe(false);
    expect(whole('start', 'You ask for a change')).toBe(true);
    expect(whole('start', 'You ask Gru for a new feature')).toBe(false);
    expect(whole('end', 'The change is in main')).toBe(true);
    // A drawing of the owner's product never makes GC its app (round 2).
    expect(section).not.toContain('(GC itself)');
    // The icons and kinds are the parser's, every one and in its order, so
    // the role can never name one GC refuses or miss one it takes.
    const named = (label: string): string[] => [...(new RegExp(`${label}: ((?:\`[a-z]+\`(?:, )?)+)\\.`, 'u').exec(section)?.[1] ?? '').matchAll(/`([a-z]+)`/gu)].map((match) => match[1]!);
    expect(named('Icons')).toEqual([...FLOW_STEP_ICONS]);
    expect(named('Kinds')).toEqual([...FLOW_STEP_KINDS]);
    // The fields are the ones the parser reads, the plan's step fields aside.
    expect(section).toContain(`\`{${EXPLAINER_FIELDS.map((field) => `"${field}"`).join(', ')}}\``);
    const step = parseExplainerBody({ title: 't', sources: ['s'], flow: { lanes: [{ id: 'you', name: 'You' }], steps: [
      { id: 'a', lane: 'you', kind: 'start', title: 'A', next: 'b' }, { id: 'b', lane: 'you', kind: 'end', title: 'B' },
    ] } }).flow.steps[0]!;
    const drawn = Object.keys(step).filter((field) => !['unsure', 'decidedBy', 'requirements'].includes(field));
    expect(section).toContain(`\`{${drawn.map((field) => `"${field}"`).join(', ')}}\``);
    // The limits it states are the parser's.
    expect(section).toContain(`A flow has at most ${FLOW_MAX_LANES} lanes and ${FLOW_MAX_STEPS} steps`);
    expect(FLOW_STEP_SUB_MAX_CHARS).toBe(FLOW_STEP_TITLE_MAX_CHARS);
    expect(section).toContain(`a step's title and sub hold at most ${FLOW_STEP_TITLE_MAX_CHARS} characters each, its \`what\` at most ${FLOW_STEP_WHAT_MAX_CHARS}`);
  });

  it('the persona is generic: no personal paths, no instance or runtime specifics (hygiene ruling)', () => {
    const prompt = ROLE_DEFINITIONS.gru.systemPrompt;
    // Personal paths, instance/tooling specifics, and runtime names never
    // ship in the product-native role — the persona PATTERN only. The
    // regex is assembled from parts so this guard does not itself carry
    // the literal paths (the repo-wide hygiene gate greps the tree).
    // Worktrees and the ledger are product concepts (src/worktrees,
    // src/ledger), not instance specifics, so the persona may name them.
    const forbidden = new RegExp(
      ['\\/Use', 'rs\\/', '|\\/ho', 'me\\/', '|~\\/', '|he', 'rdr'].join('') +
        '|_bmad|\\bpi\\b|claude',
      'i',
    );
    expect(forbidden.test(prompt)).toBe(false);
  });
});

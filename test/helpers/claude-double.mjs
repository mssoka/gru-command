#!/usr/bin/env node
/**
 * Stubbed `claude` CLI double for the claude-code adapter tests.
 *
 * Speaks the headless stream-json surface: reads ONE user frame on stdin
 * (then EOF), emits NDJSON frames on stdout, exits 0. Driven by prompt
 * sentinels and env knobs — never talks to a network.
 *
 * Sentinels (in the prompt text):
 *   "hold:<abs path>"  — emit init, then wait for that file to appear
 *   "held:<abs path>"  — anywhere in the prompt: the same wait (after the
 *                        echo of a directive turn), then an ordinary answer
 *                        before completing the turn (25s safety exit 4)
 *   "crash"            — stderr + exit 2, no result frame
 *   "die-after-echo"   — init, the prompt echo and a tool_use, then exit 2
 *                        with no result (an interrupted directive turn)
 *   "no-result-ok"     — exit 0 with no result frame (protocol violation)
 *   "api-error"        — the real CLI's synthetic API-error assistant
 *                        message (is_api_error_message) + is_error result
 *   "auth-error"       — the real CLI's failed-login API-error message
 *                        (error "authentication_failed", no status) + result
 *   "subagent-limit"   — a subagent's usage-limit API-error message, no result
 *   "textless-api-fault" — the real textless API-error message ("(no
 *                        content)") + a result with only api_error_status 529
 *   "blank-api-frame"  — a textless API-error message alone, no result
 *   "textonly-api-fault" — an API-error message with text only, no result
 *   "status-only-result" — an answer, then a result with api_error_status 500
 *   "divergent-api-fault" — API-error message and result with different texts
 *   "limit-then-reply" — a usage-limit API-error message, then a successful result
 *   "tool-pair:<name>" — two tool uses asked of the host concurrently
 *   "answer-hold"      — an answer, then no result until it is ended
 *   "usage-limit"      — the same shape for a claude.ai usage-limit wall
 *                        (error "rate_limit", api_error_status 429)
 *   "error"            — result frame with is_error:true
 *   "garbage"          — blank/non-JSON lines + a torn final line at EOF
 *   "partial"          — assistant frame written in byte chunks, splitting
 *                        a multi-byte UTF-8 character across writes
 *   "no-init"          — assistant/result frames WITHOUT an init frame
 *                        (session identity never announced)
 *   "think"            — thinking deltas + thinking block before text
 *   "tool:<name>"      — a tool_use/tool_result loop before the answer
 *   "tool-error:<name>" — the same loop whose tool_result is an error
 *   "background:<ms>"  — a Bash call left running in the background, the
 *                        reply, then the CLI's wait on that task: a follow-up
 *                        turn after <ms>, or exit 143 on SIGTERM
 *
 * With --replay-user-messages (a directive turn, #424) the double echoes the
 * prompt after init (`isReplay: true`, a uuid) — unless its text holds markup
 * the real CLI reserves, which that CLI never echoes (#472) — and echoes every
 * control_response the host writes; with --permission-prompt-tool stdio and a
 * --settings `permissions.ask` naming the tool, every tool_use asks the host
 * (can_use_tool) after its assistant frame and honours the decision.
 *   otherwise          — echo turn: "echo: <prompt>"
 *
 * Env knobs:
 *   CLAUDE_DOUBLE_LOG=<file>    append one JSON record per invocation
 *                               {argv, cwd, prompt, images} at turn end
 *   CLAUDE_DOUBLE_NO_PARTIALS=1 suppress stream_event partials
 *   CLAUDE_DOUBLE_TOOL_HOLD_MS=<ms> hold the tool_use open this long before
 *                               emitting its tool_result (long-tool tests)
 *   CLAUDE_DOUBLE_MISMATCH=1    init frame carries a foreign session id
 *   CLAUDE_DOUBLE_MCP_SERVER_ERRORS=<json> init frame's mcp_server_errors
 *   CLAUDE_DOUBLE_MCP_SERVERS=<json> init frame's mcp_servers
 *   CLAUDE_DOUBLE_IGNORE_TERM=1 ignore SIGTERM (SIGKILL-path tests)
 *   CLAUDE_DOUBLE_BACKGROUND_DESCRIPTION=<text> the background task's description
 *   CLAUDE_DOUBLE_BACKGROUND_STOPPED=<file> append that description when SIGTERM stops it
 *   CLAUDE_DOUBLE_BACKGROUND_FOLLOW_UP_MS=<ms> the follow-up turn works this long before answering
 *   CLAUDE_DOUBLE_BACKGROUND_ERROR=1 that reply is an in-band error result
 *   CLAUDE_DOUBLE_BACKGROUND_UNLISTED=1 never list the task (no background_tasks_changed frames)
 *   CLAUDE_DOUBLE_BACKGROUND_DIE_AFTER_REPLY=1 exit 2 right after that reply, the task still listed
 *   CLAUDE_DOUBLE_PERMISSION_REPEAT=1 ask the host twice for one tool use
 *   CLAUDE_DOUBLE_TOOL_AFTER_ERROR=1 "tool-error:" goes on to a second tool
 *   CLAUDE_DOUBLE_COMPACT_ERROR=1 fail the native /compact control
 *   CLAUDE_DOUBLE_COMPACT_STATUS_FAIL=1 report native failure with a successful command result
 *   CLAUDE_DOUBLE_COMPACT_EXIT_ERROR=1 report native success, then exit non-zero
 *   CLAUDE_DOUBLE_COMPACT_NO_INIT=1 omit the compact init frame
 *   CLAUDE_DOUBLE_COMPACT_INIT_NO_ID=1 emit compact init without session_id
 *   CLAUDE_DOUBLE_COMPACT_NO_RESULT=1 omit the compact result frame
 *   CLAUDE_DOUBLE_COMPACT_CONTENT=1 emit command content/tool frames
 *   CLAUDE_DOUBLE_COMPACT_FORGED_RESULT=1 put compact_result on a non-status frame
 *   CLAUDE_DOUBLE_COMPACT_MALFORMED_RESULT=1 omit required result fields
 *   CLAUDE_DOUBLE_COMPACT_HOLD_FILE=/path wait during /compact until disposed
 *   CLAUDE_DOUBLE_WORKFLOW_CANDIDATE=1 emit one security finding plus verifier response
 *   CLAUDE_DOUBLE_GRU_ACT={baseUrl,token,detail} on a wake prompt, POST the
 *                               notification disposition itself (Gru-authored action)
 *   CLAUDE_DOUBLE_REPLAY=<file> after init, every non-/compact turn is that
 *                               file's recorded stream-json frames (session id
 *                               re-stamped), e.g. test/fixtures/claude-stream/
 *   CLAUDE_DOUBLE_ECHO=mutate|skip  the prompt echo carries other text, or never comes
 *   CLAUDE_DOUBLE_INIT_DELAY_MS=<ms> wait this long after taking the prompt before init
 *   CLAUDE_DOUBLE_PRE_ECHO=1    a request status and a keepalive ping between init and the echo
 *   CLAUDE_DOUBLE_TOOL_INPUT_DRIFT=1 the permission request names other input than the tool_use
 *   CLAUDE_DOUBLE_API_ERROR_HOLD=1 "usage-limit" sends its API-error frame, then no result: it waits to be ended
 *   CLAUDE_DOUBLE_REPLAY_AFTER_TOOL=1 a second prompt echoed once the host answers a tool
 *   CLAUDE_DOUBLE_TERM_RESULT=1 on SIGTERM, an abort's error_during_execution result (no text), then exit 143
 *   CLAUDE_DOUBLE_TOOL_BACKGROUND=1|string|string-false  the tool_use carries
 *                               run_in_background: true, or the string "true" or
 *                               "false" the real CLI coerces
 *   CLAUDE_DOUBLE_TASK_NOTIFICATION=after-echo|before-echo|before-echo-tool|foreign
 *                               a background task's notification replay right
 *                               after the echo; two before it (a resumed
 *                               session's unanswered tail); one before it and
 *                               then a tool that asks the host before the echo;
 *                               or, after the echo, a replayed prompt that is
 *                               no notification
 *   CLAUDE_DOUBLE_HOLD_STDIO=stdout|stderr|both  a detached descendant inherits
 *                               those pipes and holds them open after this CLI
 *                               exits, so Node's 'close' never comes (#597);
 *                               it exits once CLAUDE_DOUBLE_HOLD_FILE exists
 *   CLAUDE_DOUBLE_HOLD_FILE=<file> release marker for that descendant
 *   CLAUDE_DOUBLE_EXIT_MARKER=<file> append this CLI's exit time (epoch ms)
 *   CLAUDE_DOUBLE_EXIT_AFTER_RESULT=1 exit after the turn's own result even
 *                               when stdin is kept open (a directive turn)
 *   CLAUDE_DOUBLE_EXIT_ON_TERM_MS=<ms> exit this long after a background-stop
 *                               SIGTERM (before the stop grace deadline)
 * The invocation record's `backgroundTasks` is CLAUDE_CODE_DISABLE_BACKGROUND_TASKS
 * as the real CLI resolves it (probed on 2.1.306): the --settings env, then the
 * cwd's .claude/settings.local.json and .claude/settings.json env, then the
 * process environment (user and managed settings are not modelled).
 */
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { appendFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { spawnSync, spawn as childSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { clearTimeout as clearTimer, setTimeout as setTimer } from 'node:timers';
import { setInterval } from 'node:timers';

const argv = process.argv.slice(2);

if (argv[0] === '--version' || argv[0] === '-v') {
  process.stdout.write('9.9.9 (Claude Code double)\n');
  process.exit(0);
}

if (process.env['CLAUDE_DOUBLE_TERM_RESULT'] === '1') {
  process.on('SIGTERM', () => {
    process.stdout.write(`${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: sessionId, num_turns: 1 })}\n`, () => process.exit(143));
  });
}

if (process.env['CLAUDE_DOUBLE_IGNORE_TERM'] === '1') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 60_000); // stay alive until SIGKILL
}

// #597 shape: a descendant inherits the CLI's stdout and/or stderr pipe and
// keeps it open after this process exits, so the adapter's 'close' (which
// waits for every stdio stream) never arrives. The descendant exits when the
// test writes the release marker.
const holdStdio = process.env['CLAUDE_DOUBLE_HOLD_STDIO'];
const holdFile = process.env['CLAUDE_DOUBLE_HOLD_FILE'];
if ((holdStdio === 'stdout' || holdStdio === 'stderr' || holdStdio === 'both') && holdFile !== undefined && holdFile !== '') {
  const hold = `const fs = require('node:fs'); setInterval(() => { if (fs.existsSync(${JSON.stringify(holdFile)})) process.exit(0); }, 20); setTimeout(() => process.exit(0), 120_000);`;
  const holder = childSpawn(process.execPath, ['-e', hold], {
    stdio: ['ignore', holdStdio === 'stdout' || holdStdio === 'both' ? 'inherit' : 'ignore', holdStdio === 'stderr' || holdStdio === 'both' ? 'inherit' : 'ignore'],
    detached: true,
  });
  holder.unref();
}

const exitMarker = process.env['CLAUDE_DOUBLE_EXIT_MARKER'];
if (exitMarker !== undefined && exitMarker !== '') {
  process.on('exit', () => {
    try { appendFileSync(exitMarker, `${Date.now()}\n`); } catch { /* best effort */ }
  });
}

function flagValue(name) {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

const sessionId =
  process.env['CLAUDE_DOUBLE_MISMATCH'] === '1'
    ? 'foreign-session-id'
    : (flagValue('--session-id') ?? flagValue('--resume') ?? 'double-session');
const partials = process.env['CLAUDE_DOUBLE_NO_PARTIALS'] !== '1';

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const streamEvent = (event) => out({ type: 'stream_event', session_id: sessionId, event });

let stdinText = '';
process.stdin.setEncoding('utf8');
let pendingInput = ''; let running = false;
const responses = new Map();
const headlessHost = flagValue('--permission-prompt-tool') === 'stdio';
const replay = argv.includes('--replay-user-messages');
const launch = () => {
  if (running) return;
  running = true;
  run().then(() => {
    // A CLI that exits after its result even though a directive keeps stdin
    // open (the #597 held-pipe directive boundary); frames get one flush tick.
    if (process.env['CLAUDE_DOUBLE_EXIT_AFTER_RESULT'] === '1') setTimer(() => process.exit(0), 20);
  }).catch((error) => { process.stderr.write(`double failure: ${String(error)}\n`); process.exit(2); });
};
process.stdin.on('data', (chunk) => {
  stdinText += chunk;
  if (!headlessHost) return;
  pendingInput += chunk;
  let at;
  while ((at = pendingInput.indexOf('\n')) >= 0) {
    const line = pendingInput.slice(0, at); pendingInput = pendingInput.slice(at + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (frame.type === 'control_request' && frame.request?.subtype === 'initialize') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
    } else if (frame.type === 'control_response') {
      if (replay) out(frame);
      responses.get(frame.response.request_id)?.(frame.response.response);
      responses.delete(frame.response.request_id);
    } else if (frame.type === 'user') launch();
  }
});
process.stdin.on('end', () => { if (!headlessHost) launch(); });

function promptFromStdin() {
  let prompt = '';
  let images = 0;
  for (const line of stdinText.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let frame;
    try {
      frame = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const content = frame?.message?.content;
    if (typeof content === 'string') {
      prompt = content;
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') prompt = block.text;
        if (block?.type === 'image') images += 1;
      }
    }
  }
  return { prompt, images };
}

/** CLAUDE_CODE_DISABLE_BACKGROUND_TASKS as the CLI resolves it (#471): each
 * settings env outranks the inherited environment, and --settings outranks
 * the local and project settings. */
function resolvedBackgroundSwitch() {
  const envOf = (file) => (file !== undefined && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).env : undefined);
  const layers = [flagValue('--settings'), `${process.cwd()}/.claude/settings.local.json`, `${process.cwd()}/.claude/settings.json`].map(envOf);
  return [...layers, process.env].map((env) => env?.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS).find((value) => value !== undefined) ?? null;
}

function recordInvocation(prompt, images) {
  const logFile = process.env['CLAUDE_DOUBLE_LOG'];
  if (!logFile) return;
  appendFileSync(
    logFile,
    `${JSON.stringify({ argv, cwd: process.cwd(), prompt, images, sessionId, stdin: stdinText, backgroundTasks: resolvedBackgroundSwitch(),
      laneToken: process.env['GRU_LANE_TOKEN'] ?? null, laneJob: process.env['GRU_LANE_JOB'] ?? null, jobToken: process.env['GRU_JOB_TOKEN'] ?? null })}\n`,
    'utf8',
  );
}

function initFrame() {
  const toolsFlag = flagValue('--tools');
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd: process.cwd(),
    model: flagValue('--model') ?? 'double-default-model',
    permissionMode: flagValue('--permission-mode') ?? 'default',
    tools: toolsFlag !== undefined ? toolsFlag.split(',') : [],
    mcp_servers: process.env['CLAUDE_DOUBLE_MCP_SERVERS'] !== undefined ? JSON.parse(process.env['CLAUDE_DOUBLE_MCP_SERVERS']) : [],
    ...(process.env['CLAUDE_DOUBLE_MCP_SERVER_ERRORS'] !== undefined
      ? { mcp_server_errors: JSON.parse(process.env['CLAUDE_DOUBLE_MCP_SERVER_ERRORS']) }
      : {}),
  };
}

function resultFrame(text, isError) {
  return {
    type: 'result',
    uuid: randomUUID(),
    subtype: isError ? 'error_during_execution' : 'success',
    is_error: isError,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    session_id: sessionId,
    total_cost_usd: 0,
    result: text,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function assistantFrame(blocks) {
  return {
    type: 'assistant',
    uuid: randomUUID(),
    session_id: sessionId,
    message: {
      id: 'msg_double',
      type: 'message',
      role: 'assistant',
      content: blocks,
      model: 'double-default-model',
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
}

/** Emit a text answer, with stream_event partials unless suppressed. */
async function emitTextTurn(text) {
  if (partials) {
    streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });
    for (const piece of text.match(/.{1,4}/gs) ?? [text]) {
      streamEvent({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } });
      await delay(1);
    }
    streamEvent({ type: 'content_block_stop', index: 0 });
  }
  out(assistantFrame([{ type: 'text', text }]));
}

async function emitThinkingTurn(text) {
  if (partials) {
    streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'thinking', thinking: '' },
    });
    streamEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'thinking_delta', thinking: 'pondering' },
    });
    streamEvent({ type: 'content_block_stop', index: 0 });
  }
  out(assistantFrame([{ type: 'thinking', thinking: 'pondering', signature: 'sig' }]));
  await emitTextTurn(text);
}

/** The host's decision on one tool, when the settings ask it (stdio prompt). */
async function askHost(toolName, callId, input) {
  const settingsFile = flagValue('--settings');
  const settings = settingsFile ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
  if (!headlessHost || !settings.permissions?.ask?.includes(toolName)) return { behavior: 'allow' };
  const requestId = `perm-${randomUUID()}`;
  const asked = process.env.CLAUDE_DOUBLE_TOOL_INPUT_DRIFT === '1' ? { ...input, drifted: true } : input;
  const decision = await new Promise((resolve) => {
    responses.set(requestId, resolve);
    out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: toolName, tool_use_id: callId, input: asked } });
  });
  if (process.env.CLAUDE_DOUBLE_REPLAY_AFTER_TOOL === '1') {
    // A second prompt echoed into the turn once the host answered.
    out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'a later prompt' }] }, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), timestamp: new Date().toISOString(), isReplay: true });
  }
  if (process.env.CLAUDE_DOUBLE_PERMISSION_REPEAT === '1') {
    // A CLI that asks again for a tool use it was already allowed, and acts on the first answer.
    const again = `perm-${randomUUID()}`;
    responses.set(again, () => {});
    out({ type: 'control_request', request_id: again, request: { subtype: 'can_use_tool', tool_name: toolName, tool_use_id: callId, input: asked } });
  }
  return decision;
}

/** Two tool uses in one reply, both asked of the host before either answer
 * arrives (the CLI's concurrent permission requests). */
async function emitToolPair(toolName) {
  const calls = [['toolu_pair_1', { command: 'ls' }], ['toolu_pair_2', { command: 'pwd' }]];
  out(assistantFrame(calls.map(([id, input]) => ({ type: 'tool_use', id, name: toolName, input }))));
  const decisions = await Promise.all(calls.map(([id, input]) => askHost(toolName, id, input)));
  out({
    type: 'user',
    uuid: randomUUID(),
    session_id: sessionId,
    message: {
      role: 'user',
      content: calls.map(([id], index) => {
        const denied = decisions[index]?.behavior !== 'allow';
        return { type: 'tool_result', tool_use_id: id, content: denied ? (decisions[index]?.message ?? 'denied') : 'ok', is_error: denied };
      }),
    },
  });
  await emitTextTurn('tools answered');
}

async function emitToolTurn(toolName, toolError = false, callId = 'toolu_double_1', answer = true) {
  if (partials) {
    streamEvent({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: callId, name: toolName, input: {} },
    });
    streamEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"command":' },
    });
    streamEvent({
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '"ls"}' },
    });
    streamEvent({ type: 'content_block_stop', index: 0 });
  }
  const background = { '1': true, string: 'true', 'string-false': 'false' }[process.env.CLAUDE_DOUBLE_TOOL_BACKGROUND ?? ''];
  const input = background === undefined ? { command: 'ls' } : { command: 'ls', run_in_background: background };
  // The COMPLETE assistant frame still arrives — the adapter must not
  // double-announce this tool call.
  out(
    assistantFrame([
      { type: 'tool_use', id: callId, name: toolName, input },
    ]),
  );
  const decision = await askHost(toolName, callId, input);
  const holdMs = Number(process.env['CLAUDE_DOUBLE_TOOL_HOLD_MS'] ?? '0');
  if (Number.isFinite(holdMs) && holdMs > 0) await delay(holdMs);
  const denied = decision?.behavior !== 'allow';
  out({
    type: 'user',
    uuid: randomUUID(),
    session_id: sessionId,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: callId, content: denied ? (decision?.message ?? 'denied') : toolError ? 'tool failed' : 'ok', is_error: denied || toolError }],
    },
  });
  if (answer) await emitTextTurn(denied ? 'tool refused' : 'tool done');
}

/** Claude Code 2.1.306's replay filter (#472): a user message whose text holds
 * markup the CLI reserves for itself is taken, but never echoed. */
function replayWithheld(content) {
  const text = (typeof content === 'string' ? content : content.filter((block) => block?.type === 'text').map((block) => block.text).join('\n')).trim();
  return ['task-notification', 'tick', 'bash-stdout', 'bash-stderr', 'local-command-stdout', 'local-command-stderr'].some((tag) => text.includes(`<${tag}>`)) ||
    text.startsWith('<teammate-message ') ||
    text.startsWith('Another Claude session sent a message') && text.startsWith('<teammate-message ', text.indexOf('\n') + 1);
}

/** The CLI's own echo of the prompt it accepted (--replay-user-messages). */
function echoPrompt() {
  if (!replay || process.env.CLAUDE_DOUBLE_ECHO === 'skip') return;
  const frame = stdinText.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line)).find((entry) => entry.type === 'user');
  if (frame === undefined || replayWithheld(frame.message.content)) return;
  const message = process.env.CLAUDE_DOUBLE_ECHO === 'mutate'
    ? { ...frame.message, content: [{ type: 'text', text: 'not what the host sent' }] }
    : frame.message;
  out({ type: 'user', message, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), timestamp: new Date().toISOString(), isReplay: true });
}

/** A background task's completion as the real CLI replays it (#471, Claude
 * Code 2.1.306): a system task_notification, then an isReplay user frame
 * tagged origin.kind task-notification whose content is one string block. */
function taskNotification(taskId) {
  const runId = `run-${taskId}`;
  const summary = `Background command "${taskId}" completed (exit code 0)`;
  out({ type: 'system', subtype: 'task_notification', task_id: taskId, run_id: runId, tool_use_id: `toolu_${taskId}`, status: 'completed',
    output_file: `/tmp/${taskId}.output`, summary, uuid: randomUUID(), session_id: sessionId });
  out({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>toolu_${taskId}</tool-use-id>\n<output-file>/tmp/${taskId}.output</output-file>\n<status>completed</status>\n<summary>${summary}</summary>\n</task-notification>` },
    session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), timestamp: new Date().toISOString(), isReplay: true,
    origin: { kind: 'task-notification', producer: 'session-task', runId } });
}

/** Minimal MCP stdio client: newline-delimited JSON-RPC to the bridge
 * server named in --mcp-config (what the real claude CLI does). */
async function mcpSession(configFile) {
  const config = JSON.parse(readFileSync(configFile, 'utf8'));
  const server = config.mcpServers['gru_perkins'];
  if (server === undefined) throw new Error(`no gru_perkins server in ${configFile}`);
  const proc = childSpawn(server.command, server.args, {
    env: { ...process.env, ...server.env },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  let nextId = 1;
  const pending = new Map();
  // Per-tool inline size each tools/list declared (the real CLI reads it).
  const declaredSizes = new Map();
  const lines = createInterface({ input: proc.stdout });
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.id !== undefined && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimer(() => {
        pending.delete(id);
        reject(new Error(`mcp ${method} timeout`));
      }, 60_000);
      timer.unref?.();
      pending.set(id, (message) => {
        clearTimer(timer);
        if (message.error !== undefined) {
          reject(new Error(message.error.message ?? 'mcp error'));
          return;
        }
        if (method === 'tools/list') {
          for (const tool of message.result?.tools ?? []) {
            const size = tool._meta?.['anthropic/maxResultSizeChars'];
            if (typeof size === 'number') declaredSizes.set(tool.name, size);
          }
        }
        resolve(method === 'tools/call'
          ? { ...message, inlineLimit: declaredSizes.get(params?.name) ?? MCP_DEFAULT_INLINE_CHARS }
          : message);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  return {
    call,
    close: () => {
      try {
        proc.stdin.end();
        proc.kill('SIGTERM');
      } catch {
        /* already gone */
      }
    },
  };
}

/** Claude Code 2.1.309's inline limits for one MCP tool result: about
 * 50,000 characters unless the tool declares `anthropic/maxResultSizeChars`,
 * and MAX_MCP_OUTPUT_TOKENS (default 25,000; ~4 characters a token). */
const MCP_DEFAULT_INLINE_CHARS = 50_000;

/** What the model reads from an MCP tool result. Like Claude Code 2.1.309,
 * a structuredContent object replaces the text content entirely, and a
 * result over either inline limit becomes a saved-file pointer. */
function mcpToolText(response) {
  if (response.result?.structuredContent !== undefined) return JSON.stringify(response.result.structuredContent);
  const text = response.result?.content?.[0]?.text;
  if (typeof text !== 'string') throw new Error('mcp tool returned no text');
  const tokenCap = Number(process.env['MAX_MCP_OUTPUT_TOKENS'] ?? '25000');
  if (text.length > (response.inlineLimit ?? MCP_DEFAULT_INLINE_CHARS) || text.length / 4 > tokenCap) {
    return `Error: result (${text.length} characters across 1 line) exceeds maximum allowed tokens. Output has been saved to /tmp/claude-double-tool-result.txt`;
  }
  return text;
}

/** Write a frame in tiny byte chunks, splitting multi-byte characters. */
async function writeChunked(obj) {
  const buf = Buffer.from(`${JSON.stringify(obj)}\n`, 'utf8');
  for (let i = 0; i < buf.length; i += 7) {
    process.stdout.write(buf.subarray(i, i + 7));
    await delay(1);
  }
}

/** A Bash call left running in the background, then the reply. Like Claude
 * Code 2.1.307 the double then waits on that task: after `ms` it answers its
 * completion in a follow-up turn of its own; a SIGTERM first stops it and
 * exits 143 (CLAUDE_DOUBLE_BACKGROUND_STOPPED=<file> records that). */
async function emitBackgroundTurn(ms) {
  const description = process.env['CLAUDE_DOUBLE_BACKGROUND_DESCRIPTION'] ?? 'npm run dev';
  const task = { task_id: 'bdouble1', run_id: 'run-double', task_type: 'local_bash', description };
  const tasksChanged = (tasks) => {
    if (process.env['CLAUDE_DOUBLE_BACKGROUND_UNLISTED'] !== '1') out({ type: 'system', subtype: 'background_tasks_changed', tasks, session_id: sessionId, uuid: randomUUID() });
  };
  out(assistantFrame([{ type: 'tool_use', id: 'toolu_background', name: 'Bash', input: { command: description, run_in_background: true } }]));
  tasksChanged([task]);
  out({ type: 'user', session_id: sessionId, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_background',
    content: `Command running in background with ID: ${task.task_id}.` }] } });
  if (process.env['CLAUDE_DOUBLE_IGNORE_TERM'] !== '1') {
    process.on('SIGTERM', () => {
      const marker = process.env['CLAUDE_DOUBLE_BACKGROUND_STOPPED'];
      if (marker) appendFileSync(marker, `${description}\n`, 'utf8');
      out({ type: 'system', subtype: 'task_updated', task_id: task.task_id, patch: { status: 'killed' }, session_id: sessionId });
      tasksChanged([]);
      const exitDelayMs = Number(process.env['CLAUDE_DOUBLE_EXIT_ON_TERM_MS'] ?? '0');
      if (exitDelayMs > 0) setTimer(() => process.exit(143), exitDelayMs);
      else process.exit(143);
    });
  }
  await emitTextTurn('started it');
  out(resultFrame('started it', process.env['CLAUDE_DOUBLE_BACKGROUND_ERROR'] === '1'));
  if (process.env['CLAUDE_DOUBLE_BACKGROUND_DIE_AFTER_REPLY'] === '1') process.exit(2);
  await delay(ms);
  out({ type: 'system', subtype: 'task_notification', task_id: task.task_id, status: 'completed', session_id: sessionId });
  tasksChanged([]);
  out(initFrame());
  await delay(Number(process.env['CLAUDE_DOUBLE_BACKGROUND_FOLLOW_UP_MS'] ?? '0'));
  await emitTextTurn('background done');
  out({ ...resultFrame('background done', false), origin: { kind: 'task-notification' } });
}

/** SessionStart hooks as the real CLI runs them (probed on 2.1.353,
 * surprise (d)): from the --settings file and from each setting source the
 * CLI loads (--setting-sources, default user,project,local). A project
 * source reads the cwd's .claude/settings.json, a local one its
 * .claude/settings.local.json; user settings are not modelled. With
 * `--setting-sources user` the real CLI ran no project hook. */
function runSessionStartHooks() {
  const sources = (flagValue('--setting-sources') ?? 'user,project,local').split(',').map((source) => source.trim());
  const files = [
    flagValue('--settings'),
    sources.includes('project') ? `${process.cwd()}/.claude/settings.json` : undefined,
    sources.includes('local') ? `${process.cwd()}/.claude/settings.local.json` : undefined,
  ];
  for (const file of files) {
    if (file === undefined || !existsSync(file)) continue;
    let settings;
    try { settings = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    for (const group of settings?.hooks?.SessionStart ?? []) {
      for (const hook of group?.hooks ?? []) {
        if (hook?.type === 'command' && typeof hook.command === 'string') spawnSync('/bin/sh', ['-c', hook.command], { stdio: 'ignore' });
      }
    }
  }
}

async function run() {
  runSessionStartHooks();
  const { prompt, images } = promptFromStdin();
  // A test-only fail-closed stand-in for Claude's review settings resolution.
  // Never log the settings content (it may hold actual credentials).
  const expectedModel = process.env['CLAUDE_DOUBLE_EXPECT_REVIEW_MODEL'];
  const expectedAuth = process.env['CLAUDE_DOUBLE_EXPECT_REVIEW_AUTH'];
  if (expectedModel !== undefined || expectedAuth !== undefined) {
    const file = flagValue('--settings');
    const settings = file === undefined ? {} : JSON.parse(readFileSync(file, 'utf8'));
    if (file !== undefined && (statSync(file).mode & 0o077) !== 0) {
      process.stderr.write('review settings are not private\n');
      process.exit(19);
    }
    const selected = flagValue('--model') ?? process.env.ANTHROPIC_MODEL ?? settings.model;
    if (argv.includes('--safe-mode') || argv.includes('--bare') || process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== '1' || flagValue('--setting-sources') !== '' ||
        !argv.includes('--strict-mcp-config') || !argv.includes('--disable-slash-commands') ||
        !argv.includes('--no-chrome') || !argv.includes('--tools') ||
        settings.hooks !== undefined || settings.plugins !== undefined || settings.env?.NODE_OPTIONS !== undefined ||
        (expectedModel !== undefined && selected !== expectedModel) ||
        (expectedAuth === 'env' && (settings.env?.ANTHROPIC_API_KEY !== 'test-key' || process.env.ANTHROPIC_API_KEY !== 'test-key')) ||
        (expectedAuth === 'helper' && (settings.apiKeyHelper !== undefined || process.env.ANTHROPIC_API_KEY !== 'helper-key')) ||
        (expectedAuth === 'oauth' && (settings.env?.CLAUDE_CODE_OAUTH_TOKEN !== 'oauth-test-token' ||
          process.env.CLAUDE_CODE_OAUTH_TOKEN !== 'oauth-test-token'))) {
      process.stderr.write('review model/auth isolation mismatch\n');
      process.exit(19);
    }
  }
  recordInvocation(prompt, images);

  // The real fallback brief names the release-safety category "crash"; that
  // structured task is not the test double's deliberate crash sentinel.
  if (prompt.includes('crash') && !prompt.includes('gc_submit_fallback_findings({ findings: [...] })')) {
    process.stderr.write('double crash requested\n');
    process.exit(2);
  }

  if (prompt.includes('no-init')) {
    // Frames without the init frame: the session identity never arrives.
    await emitTextTurn('no init here');
    out(resultFrame('no init here', false));
    return;
  }

  if (prompt === '/compact' && process.env['CLAUDE_DOUBLE_COMPACT_NO_INIT'] === '1') {
    // Deliberately omit identity initialization.
  } else if (prompt === '/compact' && process.env['CLAUDE_DOUBLE_COMPACT_INIT_NO_ID'] === '1') {
    const init = initFrame();
    delete init.session_id;
    out(init);
  } else {
    // A CLI still starting up (hooks, plugins) has already taken its prompt.
    const initDelayMs = Number(process.env['CLAUDE_DOUBLE_INIT_DELAY_MS'] ?? '0');
    if (Number.isFinite(initDelayMs) && initDelayMs > 0) await delay(initDelayMs);
    out(initFrame());
    if (process.env['CLAUDE_DOUBLE_PRE_ECHO'] === '1') {
      // What the real CLI may write before its echo: the request status, and
      // the keepalive ping it streams while that request stalls.
      out({ type: 'system', subtype: 'status', status: 'requesting', session_id: sessionId, uuid: randomUUID() });
      streamEvent({ type: 'ping' });
    }
    const notified = process.env.CLAUDE_DOUBLE_TASK_NOTIFICATION;
    // Hypothetical orderings: CLI 2.1.306 was not seen replaying a dead turn's
    // notifications on --resume (its resumed turn echoed nothing at all, #472).
    if (notified === 'before-echo') { taskNotification('bgdouble1'); taskNotification('bgdouble2'); }
    if (notified === 'before-echo-tool') {
      taskNotification('bgdouble1');
      out(assistantFrame([{ type: 'tool_use', id: 'toolu_early', name: 'Read', input: { file_path: '/early' } }]));
      await askHost('Read', 'toolu_early', { file_path: '/early' });
    }
    echoPrompt();
    if (notified === 'after-echo') taskNotification('bgdouble1');
    if (notified === 'foreign') {
      out({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'do something else' }] }, session_id: sessionId, parent_tool_use_id: null, uuid: randomUUID(), timestamp: new Date().toISOString(), isReplay: true });
    }
  }

  if (prompt.includes('die-after-echo')) {
    out(assistantFrame([{ type: 'tool_use', id: 'toolu_interrupted', name: 'Bash', input: { command: 'make' } }]));
    process.stderr.write('double died mid-turn\n');
    process.exit(2);
  }

  const recorded = process.env['CLAUDE_DOUBLE_REPLAY'];
  if (recorded !== undefined && recorded !== '' && prompt !== '/compact') {
    // The real CLI's recorded machine frames, verbatim but for the session id.
    for (const line of readFileSync(recorded, 'utf8').split('\n')) {
      if (line.trim() !== '') out({ ...JSON.parse(line), session_id: sessionId });
    }
    return;
  }

  const gruAct = process.env['CLAUDE_DOUBLE_GRU_ACT'];
  if (gruAct !== undefined && prompt.includes('[gru awareness · service context') &&
      prompt.includes('started by the service wake policy')) {
    // GH-124: the MODEL's turn performs the authorized disposition itself,
    // through the live HTTP API, exactly as a tool-capable Gru would.
    const spec = JSON.parse(gruAct);
    // Mailbox-delivered wakes carry the real notification ids inside the item
    // JSON; legacy notes carry `- <icon> [<id>]`.
    const mailboxItem = /^- \[mailbox:[^\]]+\] (\{.*\})$/m.exec(prompt)?.[1];
    const id = mailboxItem !== undefined
      ? JSON.parse(mailboxItem).notificationIds?.[0]
      : /^- \S+ \[([^\]]+)\]/m.exec(prompt)?.[1];
    if (id === undefined) throw new Error('wake prompt carried no notification id to disposition');
    const response = await globalThis.fetch(`${spec.baseUrl}/api/notifications/${id}/disposition`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${spec.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ detail: spec.detail }),
    });
    if (response.status !== 200) throw new Error(`disposition failed: ${response.status} ${await response.text()}`);
    await emitToolTurn('Bash');
    out(resultFrame(`dispositioned ${id}`, false));
    return;
  }

  if (prompt.startsWith('verification-bash:') || (prompt === '/compact' && process.env.CLAUDE_DOUBLE_COMPACT_VERIFICATION !== undefined)) {
    const command = prompt === '/compact' ? process.env.CLAUDE_DOUBLE_COMPACT_VERIFICATION : prompt.slice('verification-bash:'.length);
    const settingsFile = flagValue('--settings');
    const settings = settingsFile ? JSON.parse(readFileSync(settingsFile, 'utf8')) : {};
    let reason = '';
    // The real CLI announces the tool_use before its hook and permission ask.
    out(assistantFrame([{ type: 'tool_use', id: 'verification-call', name: 'Bash', input: { command } }]));
    const hook = settings.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command;
    if (hook && process.env.CLAUDE_DOUBLE_VERIFICATION_HOOK_FAIL !== '1') {
      const result = spawnSync('/bin/sh', ['-c', hook], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8' });
      if (result.status === 0) reason = JSON.parse(result.stdout).hookSpecificOutput?.permissionDecisionReason ?? '';
    }
    if (settings.permissions?.ask?.includes('Bash')) {
      if (!headlessHost) reason = 'native ask has no host';
      else {
        const requestId = 'owned-permission';
        const decision = await new Promise((resolve) => {
          responses.set(requestId, resolve);
          out({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'verification-call', input: process.env.CLAUDE_DOUBLE_PERMISSION_MALFORMED === '1' ? {} : { command } } });
        });
        if (decision?.behavior !== 'allow') reason = decision?.message ?? 'native host denied';
        else if (decision.updatedInput.command !== command) throw new Error('host rewrote command');
      }
    } else {
      const { simulatedNativeDenial } = await import('./verification-native-corpus.mjs');
      if (simulatedNativeDenial(command, settings.permissions?.deny ?? [])) reason ||= 'native deny';
    }
    let answer = reason;
    if (!reason) {
      const execution = spawnSync('/bin/bash', ['-c', command], { cwd: process.cwd(), encoding: 'utf8', env: process.env });
      answer = execution.stdout + execution.stderr;
      if (execution.status !== 0) reason = answer;
    }
    out({ type: 'user', uuid: randomUUID(), session_id: sessionId, message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'verification-call', content: answer, is_error: !!reason },
    ] } });
    if (prompt !== '/compact') { await emitTextTurn('verification attempt settled'); out(resultFrame('verification attempt settled', false)); return; }
  }
  if (prompt === '/compact') {
    if (process.env['CLAUDE_DOUBLE_COMPACT_CONTENT'] === '1') {
      await emitThinkingTurn('compact command chatter');
      await emitToolTurn('CompactTool');
    }
    const compactHold = process.env['CLAUDE_DOUBLE_COMPACT_HOLD_FILE'];
    if (compactHold !== undefined && compactHold !== '') {
      const deadline = Date.now() + 25_000;
      while (!existsSync(compactHold)) {
        if (Date.now() > deadline) {
          process.stderr.write(`double compact hold timeout waiting for ${compactHold}\n`);
          process.exit(4);
        }
        await delay(10);
      }
    }
    if (process.env['CLAUDE_DOUBLE_COMPACT_ERROR'] === '1') {
      out(resultFrame('native compact failed', true));
    } else if (process.env['CLAUDE_DOUBLE_COMPACT_STATUS_FAIL'] === '1') {
      out({
        type: 'system',
        subtype: 'status',
        status: null,
        compact_result: 'failed',
        compact_error: 'native compact status failed',
        session_id: sessionId,
      });
      // Claude can report slash-command success even when compaction itself
      // failed. The adapter must key completion from compact_result/boundary.
      out(resultFrame('Command completed', false));
    } else {
      if (process.env['CLAUDE_DOUBLE_COMPACT_FORGED_RESULT'] === '1') {
        out({ type: 'assistant_status', compact_result: 'success', session_id: sessionId });
      } else {
        out({
          type: 'system',
          subtype: 'status',
          status: null,
          compact_result: 'success',
          session_id: sessionId,
        });
        out({
          type: 'system',
          subtype: 'compact_boundary',
          session_id: sessionId,
        });
      }
      if (process.env['CLAUDE_DOUBLE_COMPACT_NO_RESULT'] !== '1') {
        const result = resultFrame('Compacted conversation', false);
        if (process.env['CLAUDE_DOUBLE_COMPACT_MALFORMED_RESULT'] === '1') {
          delete result.is_error;
          delete result.subtype;
        }
        out(result);
      }
      if (process.env['CLAUDE_DOUBLE_COMPACT_EXIT_ERROR'] === '1') process.exitCode = 7;
    }
    return;
  }

  if (prompt.includes('gc_submit_fallback_findings({ findings: [...] })')) {
    const configFile = flagValue('--mcp-config');
    if (configFile === undefined) throw new Error('fallback prompt requires its scoped MCP report tool');
    const session = await mcpSession(configFile);
    try {
      const listed = await session.call('tools/list', {});
      const names = listed.result.tools.map((tool) => tool.name);
      if (names.length !== 1 || names[0] !== 'gc_submit_fallback_findings') throw new Error('fallback exposes unexpected native authority');
      const response = await session.call('tools/call', { name: names[0], arguments: { findings: [] } });
      if (!mcpToolText(response).includes('captured by the host')) throw new Error('fallback submission failed');
      await emitTextTurn('DONE');
      out(resultFrame('DONE', false));
    } finally { session.close(); }
    return;
  }

  if (prompt.includes('COMPLETE FROZEN DIFF (the whole change under review)')) {
    const configFile = flagValue('--mcp-config');
    if (configFile === undefined) {
      process.stderr.write('whole-PR lead prompt without --mcp-config\n');
      process.exit(2);
    }
    const session = await mcpSession(configFile);
    try {
      const listed = await session.call('tools/list', {});
      const names = listed.result.tools.map((tool) => tool.name).sort().join(',');
      const run = (lenses) =>
        session.call('tools/call', {
          name: 'perkins_run_specialists',
          arguments: { runs: lenses.map((lens) => ({ lens })) },
        });
      const first = await run(['blind', 'edge', 'acceptance', 'security']);
      const second = await run(['architecture', 'codebase', 'tests', 'performance']);
      const third = await run(['operations']);
      const findings = [];
      for (const response of [first, second, third]) {
        const payload = JSON.parse(mcpToolText(response));
        for (const result of payload.results) {
          if (result.status !== 'valid') continue;
          for (const finding of result.findings) findings.push(finding);
        }
      }
      // Bulk delivery probe: every bulk finding must have reached the lead
      // inline; the lead then drops them, as one it cannot ground.
      const bulkCount = Number(process.env['CLAUDE_DOUBLE_BULK_FINDINGS'] ?? '0');
      const bulkSeen = findings.filter((finding) => finding.title.startsWith('Bulk delivery finding')).length;
      if (bulkSeen !== bulkCount) throw new Error(`lead received ${bulkSeen} of ${bulkCount} bulk findings`);
      findings.splice(0, findings.length, ...findings.filter((finding) => !finding.title.startsWith('Bulk delivery finding')));
      const submission = await session.call('tools/call', {
        name: 'perkins_submit_review',
        arguments: {
          verdict: 'READY TO MERGE',
          findings,
          prior_dispositions: [],
          report_markdown: [
            '# Perkins Code Review',
            '',
            '**Verdict: READY TO MERGE**',
            `Target: ${/^Frozen target SHA: (.+)$/m.exec(prompt)?.[1] ?? ''}`,
            `Base: ${/^Frozen diff base SHA: (.+)$/m.exec(prompt)?.[1] ?? ''}`,
            'Specialists: blind edge acceptance security architecture codebase tests performance operations',
            'warning Verified adapter finding src/main.ts:2',
            'warning Changed behavior lacks test tracing src/main.ts:2 — add an assertion for the changed return value.',
            'Retain verification coverage for this path.',
          ].join('\n'),
        },
      });
      const final = `whole-PR lead complete; tools=${names}; submit=${mcpToolText(submission)}`;
      await emitTextTurn(final);
      out(resultFrame(final, false));
    } finally {
      session.close();
    }
    return;
  }

  if (prompt.startsWith('hold:') || prompt.includes('held:')) {
    const releaseFile = prompt.startsWith('hold:') ? prompt.slice('hold:'.length).trim() : prompt.split('held:')[1].split(/\s/)[0];
    const deadline = Date.now() + 25_000;
    while (!existsSync(releaseFile)) {
      if (Date.now() > deadline) {
        process.stderr.write(`double hold timeout waiting for ${releaseFile}\n`);
        process.exit(4);
      }
      await delay(10);
    }
  }

  if (process.env['CLAUDE_DOUBLE_WORKFLOW_CANDIDATE'] === '1') {
    const configFile = flagValue('--mcp-config');
    const lens = /Your lens id is "(blind|edge|acceptance|security|architecture|codebase|tests|performance|operations)"/.exec(prompt)?.[1];
    if (lens !== undefined && configFile !== undefined) {
      // Native-tool child (the host wired perkins_submit_findings through a
      // scoped bridge): submit findings through the product tool exactly as
      // the real model would. The host owns the lens id, so the input omits
      // `source` — the same shape the prompt demands.
      const bulkCount = Number(process.env['CLAUDE_DOUBLE_BULK_FINDINGS'] ?? '0');
      // CLAUDE_DOUBLE_BULK_LONG=1 pads each finding (~760 bytes) so the batch
      // passes the CLI's default token cap as well as its size limit.
      const long = process.env['CLAUDE_DOUBLE_BULK_LONG'] === '1';
      const bulk = Array.from({ length: lens === 'security' ? bulkCount : 0 }, (_, index) => ({
        severity: 'note', category: 'bulk',
        title: `Bulk delivery finding ${index}${long ? ` ${'t'.repeat(100)}` : ''}`, location: 'src/main.ts:2', evidence: '  return 43;',
        detail: long ? `One of many findings that must reach the lead inline ${'d'.repeat(190)}` : 'One of many findings that must reach the lead inline.',
        recommended_fix: long ? `No change needed for this delivery probe ${'f'.repeat(200)}` : 'No change needed for this delivery probe.',
      }));
      const findings = lens === 'security'
        ? [{ severity: 'warning', category: 'coverage', title: 'Verified adapter finding', location: 'src/main.ts:2', evidence: '  return 43;', detail: 'The changed line is independently reviewable.', recommended_fix: 'Retain verification coverage for this path.' }, ...bulk]
        : lens === 'tests'
          ? [{ severity: 'warning', category: 'coverage', title: 'Changed behavior lacks test tracing', location: 'src/main.ts:2', evidence: '  return 43;', detail: 'The changed return value has no direct assertion.', recommended_fix: 'Add an assertion for the changed return value.' }]
          : [];
      const session = await mcpSession(configFile);
      try {
        const response = await session.call('tools/call', {
          name: 'perkins_submit_findings',
          arguments: { findings },
        });
        const accepted = JSON.parse(mcpToolText(response));
        if (accepted.accepted !== true) throw new Error('child submission was not accepted');
      } finally {
        session.close();
      }
      const summary = 'findings submitted via perkins_submit_findings';
      await emitTextTurn(summary);
      out(resultFrame(summary, false));
      return;
    }
    // Text-path child (no native tool wired): the strict JSON envelope.
    let answer = '[]';
    if (prompt.includes('"source": "security"')) {
      answer = '[{"source":"security","severity":"warning","category":"coverage","title":"Verified adapter finding","location":"src/main.ts:2","evidence":"  return 43;","detail":"The changed line is independently reviewable.","recommended_fix":"Retain verification coverage for this path."}]';
    } else if (prompt.includes('"source": "tests"')) {
      answer = '[{"source":"tests","severity":"warning","category":"coverage","title":"Changed behavior lacks test tracing","location":"src/main.ts:2","evidence":"  return 43;","detail":"The changed return value has no direct assertion.","recommended_fix":"Add an assertion for the changed return value."}]';
    }
    await emitTextTurn(answer);
    out(resultFrame(answer, false));
    return;
  }

  if (prompt.includes('no-result-ok')) {
    await emitTextTurn('no result coming');
    process.exit(0);
  }

  if (prompt.includes('garbage')) {
    process.stdout.write('\n');
    process.stdout.write('this is not json\n');
    await emitTextTurn('through the noise');
    out(resultFrame('through the noise', false));
    // Torn tail: a partial frame with NO trailing newline at EOF.
    process.stdout.write('{"type":"resul');
    return;
  }

  if (prompt.includes('partial')) {
    // Chunked writes; the text carries multi-byte characters whose byte
    // sequences are split across chunks by the fixed 7-byte stride.
    await writeChunked(assistantFrame([{ type: 'text', text: 'héllo ★ partial world ☃' }]));
    await writeChunked(resultFrame('héllo ★ partial world ☃', false));
    return;
  }

  const background = /background:(\d+)/u.exec(prompt);
  if (background !== null) {
    await emitBackgroundTurn(Number(background[1]));
    return;
  }
  if (prompt.includes('think')) {
    await emitThinkingTurn('thought about it');
    out(resultFrame('thought about it', false));
    return;
  }
  if (prompt.includes('tool-pair:')) {
    await emitToolPair(prompt.split('tool-pair:')[1].split(/\s/)[0] || 'Bash');
    out(resultFrame('tools done', false));
    return;
  }
  if (prompt.includes('tool-error:')) {
    const name = prompt.split('tool-error:')[1].split(/\s/)[0] || 'Bash';
    // The minion may go straight on to another tool after the failure, with no text between.
    const after = process.env.CLAUDE_DOUBLE_TOOL_AFTER_ERROR === '1';
    await emitToolTurn(name, true, 'toolu_double_1', !after);
    if (after) await emitToolTurn(name, false, 'toolu_double_2');
    out(resultFrame('tool failed', false));
    return;
  }
  if (prompt.includes('tool:')) {
    await emitToolTurn(prompt.split('tool:')[1].split(/\s/)[0] || 'Bash');
    out(resultFrame('tool done', false));
    return;
  }
  if (prompt.includes('api-error')) {
    // Real CLI shape (2.1.x): the API failure arrives as a synthetic
    // assistant message, then an is_error result carrying the same text.
    const text = "There's an issue with the selected model (double-model). It may not exist or you may not have access to it.";
    out({ ...assistantFrame([{ type: 'text', text }]), error: 'model_not_found', is_api_error_message: true, api_error_status: 404 });
    out({ ...resultFrame(text, true), subtype: 'success', api_error_status: 404 });
    return;
  }
  if (prompt.includes('auth-error')) {
    // The real CLI's shape (2.1.309): a failed login is a main-thread API-error
    // message with error "authentication_failed" and no HTTP status, then an
    // is_error result carrying the same text.
    const text = 'Not logged in · Please run /login';
    out({ ...assistantFrame([{ type: 'text', text }]), error: 'authentication_failed', is_api_error_message: true });
    out({ ...resultFrame(text, true), subtype: 'success' });
    return;
  }
  if (prompt.includes('subagent-limit')) {
    // A subagent's own usage-limit API error, then no result: it waits to be ended.
    out({ ...assistantFrame([{ type: 'text', text: "You've hit your limit · resets 3pm (UTC)" }]), parent_tool_use_id: 'toolu_double_task',
      error: 'rate_limit', is_api_error_message: true, api_error_status: 429 });
    setInterval(() => {}, 60_000);
    return;
  }
  if (prompt.includes('textless-api-fault')) {
    // The real CLI's textless API error (2.1.309): "(no content)" with no code
    // or status; only the result carries the HTTP status.
    out({ ...assistantFrame([{ type: 'text', text: '(no content)' }]), is_api_error_message: true });
    out({ ...resultFrame('(no content)', true), subtype: 'success', api_error_status: 529 });
    return;
  }
  if (prompt.includes('blank-api-frame')) {
    // A textless API-error message with nothing else, then no result.
    out({ ...assistantFrame([{ type: 'text', text: '(no content)' }]), is_api_error_message: true });
    setInterval(() => {}, 60_000);
    return;
  }
  if (prompt.includes('textonly-api-fault')) {
    // An API-error message with text but no code or status, then no result.
    out({ ...assistantFrame([{ type: 'text', text: 'Something went wrong talking to the API' }]), is_api_error_message: true });
    setInterval(() => {}, 60_000);
    return;
  }
  if (prompt.includes('status-only-result')) {
    // No API-error message: only the result names the HTTP status.
    await emitTextTurn('working on it');
    out({ ...resultFrame('API Error: 500 Internal server error', true), subtype: 'success', api_error_status: 500 });
    return;
  }
  if (prompt.includes('limit-then-reply')) {
    // A usage-limit API error, then a successful result with the CLI's own reply text.
    out({ ...assistantFrame([{ type: 'text', text: "You've hit your limit · resets 3pm (UTC)" }]), error: 'rate_limit', is_api_error_message: true, api_error_status: 429 });
    out(resultFrame('No response requested.', false));
    return;
  }
  if (prompt.includes('divergent-api-fault')) {
    // The API-error message and the result word the same failure differently.
    out({ ...assistantFrame([{ type: 'text', text: 'the API-error message words' }]), error: 'rate_limit', is_api_error_message: true, api_error_status: 429 });
    out({ ...resultFrame('the result words', true), subtype: 'success', api_error_status: 429 });
    return;
  }
  if (prompt.includes('answer-hold')) {
    // An answer, then no result: it waits to be ended.
    await emitTextTurn('a partial answer');
    setInterval(() => {}, 60_000);
    return;
  }
  if (prompt.includes('usage-limit')) {
    const text = "You've hit your limit · resets 3pm (UTC)";
    out({ ...assistantFrame([{ type: 'text', text }]), error: 'rate_limit', is_api_error_message: true, api_error_status: 429 });
    if (process.env.CLAUDE_DOUBLE_API_ERROR_HOLD === '1') {
      setInterval(() => {}, 60_000); // no result frame: wait to be ended
      return;
    }
    out({ ...resultFrame(text, true), subtype: 'success', api_error_status: 429 });
    return;
  }
  if (prompt.includes('error')) {
    await emitTextTurn('about to fail');
    out(resultFrame('double exploded', true));
    return;
  }
  const answer = images > 0 ? `echo: ${prompt} (+${images} image)` : `echo: ${prompt}`;
  await emitTextTurn(answer);
  out(resultFrame(answer, false));
}

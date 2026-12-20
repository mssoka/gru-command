import { describe, expect, it } from 'vitest';
import * as web from '../web/src/lib/protocol.js';
import {
  WS_PATH,
  ephemeralError,
  parseClientFrame,
  parseServerFrame,
  withSeq,
  type UnseqedFrame,
} from '../src/chat/frames.js';

/**
 * Parser parity (briefing W1): the E5 frontend's protocol module is the
 * mutation-proven executable spec of the frame contract. The backend
 * mirrors it (tsc cannot import across the workspace boundary), so this
 * corpus feeds BOTH implementations identical inputs and asserts
 * identical verdicts + parsed output. A divergence on EITHER side —
 * a loosened server validator, a tightened web one — fails this suite.
 */

/** FOR YOU "Ask Gru" (2026-12-20): `about` on a user frame and the
 * per-sender `refused` frame. Each entry says whether it is valid, so a
 * parser that refused everything could not pass by agreeing with itself. */
const ABOUT_CLIENT_VERDICTS: readonly (readonly [unknown, boolean])[] = [
  [{ type: 'user', text: 'Why hold it?', client_msg_id: 'a-1', epoch: 0, about: { kind: 'notification', id: 'notif-1' } }, true],
  [{ type: 'user', text: 'Merge it?', client_msg_id: 'a-2', epoch: 1, about: { kind: 'pr', id: 'owner-pr:j-1' } }, true],
  // A title the browser adds is not part of the reference: dropped.
  [{ type: 'user', text: 'x', client_msg_id: 'a-3', epoch: 0, about: { kind: 'notification', id: 'n', title: 'forged' } }, true],
  [{ type: 'user', text: 'x', client_msg_id: 'a-4', epoch: 0, about: { kind: 'notification', id: 'n'.repeat(256) } }, true],
  [{ type: 'user', text: 'x', client_msg_id: 'a-5', epoch: 0, about: { kind: 'notification', id: 'n'.repeat(257) } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'a-6', epoch: 0, about: { kind: 'plan', id: 'p' } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'a-7', epoch: 0, about: { kind: 'notification', id: '' } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'a-8', epoch: 0, about: { kind: 'notification' } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'a-9', epoch: 0, about: 'notif-1' }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'a-10', epoch: 0, about: null }, false],
  // A question about a row is words: chips alone do not carry one.
  [{ type: 'user', text: ' ', client_msg_id: 'a-11', epoch: 0, attachments: [{ path: '/x.png', name: 'x.png', kind: 'image' }], about: { kind: 'notification', id: 'n' } }, false],
];
const ABOUT_SERVER_VERDICTS: readonly (readonly [unknown, boolean])[] = [
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-1', epoch: 0, seq: 3, about: { kind: 'notification', id: 'notif-1', title: 'Merge #42?' } }, true],
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-2', seq: 4, at: '2026-12-20T10:00:00.000Z', about: { kind: 'pr', id: 'owner-pr:j-1', title: 'Fix the login' } }, true],
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-3', seq: 5, about: { kind: 'notification', id: 'n', title: 't'.repeat(300) } }, true],
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-4', seq: 5, about: { kind: 'notification', id: 'n', title: 't'.repeat(301) } }, false],
  // The logged form always carries the server's title.
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-5', seq: 5, about: { kind: 'notification', id: 'n' } }, false],
  [{ type: 'user', text: 'Why?', client_msg_id: 'a-6', seq: 5, about: { kind: 'notification', id: 'n', title: '' } }, false],
  [{ type: 'refused', client_msg_id: 'a-7', code: 'about_not_open', message: 'This card is closed, so nothing was sent' }, true],
  [{ type: 'refused', client_msg_id: 'a-8', code: 'about_not_found', message: 'gone' }, true],
  [{ type: 'refused', client_msg_id: 'a-9', code: 'about_unreadable', message: 'unreadable' }, true],
  [{ type: 'refused', client_msg_id: 'a-10', code: 'busy', message: 'x' }, false],
  [{ type: 'refused', client_msg_id: '', code: 'about_not_open', message: 'x' }, false],
  [{ type: 'refused', client_msg_id: 'a-11', code: 'about_not_open', message: '' }, false],
  [{ type: 'refused', client_msg_id: 'a-12', code: 'about_not_open' }, false],
];
/** Gru's "How it works" drawings (2026-12-20): the `explainer` card frame
 * and "Ask Gru about this step" (`about` kind `explainer` with its `step`). */
const EXPLAINER_ID = 'exp-0123456789ab';
const EXPLAINER_CLIENT_VERDICTS: readonly (readonly [unknown, boolean])[] = [
  [{ type: 'user', text: 'Why does Perkins look first?', client_msg_id: 'e-1', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review' } }, true],
  // A title the browser adds is not part of the reference: dropped.
  [{ type: 'user', text: 'x', client_msg_id: 'e-2', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review', title: 'forged' } }, true],
  [{ type: 'user', text: 'x', client_msg_id: 'e-3', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 's'.repeat(64) } }, true],
  [{ type: 'user', text: 'x', client_msg_id: 'e-4', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 's'.repeat(65) } }, false],
  // The step is required with a drawing, and refused with the other kinds.
  [{ type: 'user', text: 'x', client_msg_id: 'e-5', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'e-6', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: '' } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'e-7', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 3 } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'e-8', epoch: 0, about: { kind: 'notification', id: 'notif-1', step: 'review' } }, false],
  [{ type: 'user', text: 'x', client_msg_id: 'e-9', epoch: 0, about: { kind: 'pr', id: 'owner-pr:j-1', step: 'review' } }, false],
  [{ type: 'user', text: ' ', client_msg_id: 'e-10', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review' } }, false],
];
const EXPLAINER_SERVER_VERDICTS: readonly (readonly [unknown, boolean])[] = [
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'How a heist gets merged', steps: 4, seq: 9 }, true],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 't'.repeat(120), steps: 1, seq: 9, at: '2026-12-20T10:00:00.000Z' }, true],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 't'.repeat(121), steps: 4, seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: '', steps: 4, seq: 9 }, false],
  [{ type: 'explainer', id: 'exp-0123456789AB', title: 'x', steps: 4, seq: 9 }, false],
  [{ type: 'explainer', id: 'exp-0123456789abc', title: 'x', steps: 4, seq: 9 }, false],
  [{ type: 'explainer', id: 'notif-1', title: 'x', steps: 4, seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', steps: 0, seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', steps: 1.5, seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', steps: '4', seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', seq: 9 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', steps: 4 }, false],
  [{ type: 'explainer', id: EXPLAINER_ID, title: 'x', steps: 4, seq: 9, at: 'now' }, false],
  [{ type: 'user', text: 'Why?', client_msg_id: 'e-1', seq: 10, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review', title: 'How a heist gets merged · Perkins reviews it' } }, true],
  // The logged form keeps the step with a drawing, and only with a drawing.
  [{ type: 'user', text: 'Why?', client_msg_id: 'e-2', seq: 10, about: { kind: 'explainer', id: EXPLAINER_ID, title: 'How a heist gets merged' } }, false],
  [{ type: 'user', text: 'Why?', client_msg_id: 'e-3', seq: 10, about: { kind: 'notification', id: 'n', step: 'review', title: 'Merge #42?' } }, false],
];

const ABOUT_CLIENT_CORPUS = [...ABOUT_CLIENT_VERDICTS, ...EXPLAINER_CLIENT_VERDICTS].map(([frame]) => frame);
const ABOUT_SERVER_CORPUS = [...ABOUT_SERVER_VERDICTS, ...EXPLAINER_SERVER_VERDICTS].map(([frame]) => frame);

const CLIENT_CORPUS: readonly unknown[] = [
  // valid exemplars
  { type: 'auth', token: 'tok' },
  { type: 'auth', token: 'tok', last_seen_seq: 0 },
  { type: 'auth', token: 'tok', last_seen_seq: 42 },
  { type: 'control', action: 'compact', request_id: 'compact-1' },
  { type: 'control', action: 'new_chat', request_id: 'new-1' },
  { type: 'user', text: 'hello', client_msg_id: 'id-1', epoch: 0 },
  // valid: SPEC ruling 19 attachment chips (both kinds, absent optional)
  {
    type: 'user',
    text: 'look',
    client_msg_id: 'id-2',
    epoch: 3,
    attachments: [
      { path: '/ws/repo/notes.md', name: 'notes.md', kind: 'file' },
      { path: '/data/uploads/1-shot.png', name: 'shot.png', kind: 'image' },
    ],
  },
  { type: 'user', text: '', client_msg_id: 'id-3', epoch: 0, attachments: [{ path: '/x.png', name: 'x.png', kind: 'image' }] },
  // valid: extra keys are ignored
  { type: 'auth', token: 'tok', extra: true },
  { type: 'user', text: 'x', client_msg_id: 'id', epoch: 4, future: 'field' },
  ...ABOUT_CLIENT_CORPUS,
  // invalid
  { type: 'auth' },
  { type: 'auth', token: '' },
  { type: 'auth', token: 7 },
  { type: 'auth', token: 'tok', last_seen_seq: -1 },
  { type: 'auth', token: 'tok', last_seen_seq: 1.5 },
  { type: 'auth', token: 'tok', last_seen_seq: Number.MAX_SAFE_INTEGER + 1 },
  { type: 'auth', token: 'tok', last_seen_seq: '7' },
  { type: 'auth', token: 'tok', last_seen_seq: null },
  { type: 'control', action: 'reset', request_id: 'bad' },
  { type: 'control', action: 'compact', request_id: '' },
  { type: 'user', text: '', client_msg_id: 'id' }, // no text AND no chips
  // invalid: SPEC ruling 19 chip shapes (empty array, bad kind, too many,
  // empty fields, oversized path)
  { type: 'user', text: 'hi', client_msg_id: 'id', attachments: [] },
  { type: 'user', text: 'hi', client_msg_id: 'id', attachments: [{ path: '/x', name: 'x', kind: 'video' }] },
  {
    type: 'user',
    text: 'hi',
    client_msg_id: 'id',
    attachments: Array.from({ length: 9 }, (_, i) => ({ path: `/f${i}`, name: `f${i}`, kind: 'file' })),
  },
  { type: 'user', text: 'hi', client_msg_id: 'id', attachments: [{ path: '', name: 'x', kind: 'file' }] },
  { type: 'user', text: 'hi', client_msg_id: 'id', attachments: [{ path: '/x', name: '', kind: 'file' }] },
  {
    type: 'user',
    text: 'hi',
    client_msg_id: 'id',
    attachments: [{ path: `/long/${'a'.repeat(1100)}`, name: 'a', kind: 'file' }],
  },
  { type: 'user', text: 'hi', client_msg_id: 'id', attachments: 'nope' },
  { type: 'user', text: 'hi' },
  { type: 'user', text: 'hi', client_msg_id: '' },
  { type: 'user', text: 'hi', client_msg_id: 3 },
  { type: 'nope' },
  { type: 42 },
  {},
  [],
  null,
  42,
  'not json at all',
  '{"type":"auth","token":"tok"}', // valid JSON string — parsed then validated
  '{"type":"user","text":"hi","client_msg_id":"id","epoch":0}',
  '{"broken json',
  true,
];

const SERVER_CORPUS: readonly unknown[] = [
  // valid exemplars
  { type: 'auth_ok', seq: 0 },
  { type: 'auth_ok', seq: 99 },
  { type: 'ack', client_msg_id: 'id-1', seq: 3 },
  { type: 'user', text: 'hi', client_msg_id: 'id-1', seq: 2 },
  // valid: the log stamp (`at`) on every logged frame type
  { type: 'ack', client_msg_id: 'id-1', seq: 3, at: '2026-12-03T14:05:07.123Z' },
  { type: 'user', text: 'hi', client_msg_id: 'id-1', epoch: 0, seq: 2, at: '2026-12-03T14:05:07.123Z' },
  { type: 'delta', text: 'x', seq: 4, at: '2026-12-03T14:05:07.123Z' },
  { type: 'tool', name: 'bash', state: 'end', seq: 5, at: '2026-12-03T14:05:07.123Z' },
  { type: 'turn', state: 'start', seq: 6, at: '1999-01-01T00:00:00.000Z' },
  { type: 'notice', text: 'For you', seq: 7, at: '2026-12-03T14:05:07.123Z' },
  { type: 'error', message: 'logged', seq: 8, at: '2026-12-03T14:05:07.123Z' },
  // invalid: a malformed stamp makes the whole frame malformed
  { type: 'turn', state: 'start', seq: 6, at: '2026-12-03T14:05:07Z' },
  { type: 'turn', state: 'start', seq: 6, at: '2026-12-03T14:05:07.123+01:00' },
  { type: 'turn', state: 'start', seq: 6, at: '2026-13-03T14:05:07.123Z' },
  { type: 'turn', state: 'start', seq: 6, at: '2026-02-30T00:00:00.000Z' },
  { type: 'turn', state: 'start', seq: 6, at: 1764770707123 },
  { type: 'turn', state: 'start', seq: 6, at: null },
  { type: 'ack', client_msg_id: 'id-1', seq: 3, at: 'now' },
  { type: 'user', text: 'hi', client_msg_id: 'id-1', seq: 2, at: '' },
  { type: 'notice', text: 'For you', seq: 7, at: ['2026-12-03T14:05:07.123Z'] },
  { type: 'error', message: 'logged', seq: 8, at: 'yesterday' },
  // valid: replays carry the SPEC ruling 19 chips
  {
    type: 'user',
    text: 'look',
    client_msg_id: 'id-2',
    seq: 15,
    attachments: [{ path: '/data/uploads/1-shot.png', name: 'shot.png', kind: 'image' }],
  },
  { type: 'user', text: '', client_msg_id: 'id-3', seq: 16, attachments: [{ path: '/x.png', name: 'x.png', kind: 'image' }] },
  ...ABOUT_SERVER_CORPUS,
  { type: 'delta', text: 'chunk', seq: 4 },
  { type: 'delta', text: '', seq: 5 }, // empty delta text is valid
  { type: 'tool', name: 'bash', state: 'start', seq: 6 },
  { type: 'tool', name: 'bash', state: 'end', seq: 7 },
  { type: 'turn', state: 'start', seq: 8 },
  { type: 'turn', state: 'end', seq: 9 },
  { type: 'notice', text: '⚠ action required: breaker tripped', seq: 12 }, // E7
  { type: 'error', message: 'boom' },
  { type: 'error', message: 'boom', fatal: true },
  { type: 'error', message: 'boom', seq: 10 },
  { type: 'error', message: 'boom', fatal: false, seq: 11 },
  {
    type: 'context',
    epoch: 2,
    replay_floor_seq: 41,
    state: 'idle',
    usage: { tokens: 10, context_window: 100, percent: 10 },
    compact_supported: true,
    session_active: true,
    writer: false,
  },
  { type: 'context', epoch: 2, replay_floor_seq: 41, state: 'busy', usage: null, compact_supported: true, session_active: true, writer: true },
  { type: 'control_result', action: 'new_chat', request_id: 'new-1', ok: true, epoch: 2 },
  { type: 'context_event', action: 'compact', ok: true },
  { type: 'context_event', action: 'compact', ok: false, message: 'provider failed' },
  {
    type: 'control_result',
    action: 'compact',
    request_id: 'compact-1',
    ok: false,
    epoch: 2,
    code: 'busy',
    message: 'chat is busy',
  },
  // invalid
  { type: 'context', epoch: -1, replay_floor_seq: 0, state: 'idle', usage: null, compact_supported: true, session_active: true, writer: true },
  { type: 'context', epoch: Number.MAX_SAFE_INTEGER + 1, replay_floor_seq: 0, state: 'idle', usage: null, compact_supported: true, session_active: true, writer: true },
  { type: 'context', epoch: 1, replay_floor_seq: Number.MAX_SAFE_INTEGER + 1, state: 'idle', usage: null, compact_supported: true, session_active: true, writer: true },
  { type: 'context', epoch: 1, replay_floor_seq: 0, state: 'working', usage: null, compact_supported: true, session_active: true, writer: true },
  { type: 'control_result', action: 'compact', request_id: 'x', ok: true, epoch: Number.MAX_SAFE_INTEGER + 1 },
  { type: 'control_result', action: 'compact', request_id: 'x', ok: false, epoch: 1 },
  { type: 'control_result', action: 'compact', request_id: 'x', ok: true, epoch: 1, code: 'failed' },
  { type: 'context_event', action: 'other', ok: true },
  { type: 'context_event', action: 'compact', ok: 'yes' },
  { type: 'context_event', action: 'compact', ok: false, message: '' },
  { type: 'notice', text: 'no seq' }, // E7: notice REQUIRES seq
  { type: 'notice', text: '', seq: 13 }, // E7: empty text is malformed
  { type: 'notice', seq: 14 }, // E7: missing text
  { type: 'auth_ok' },
  { type: 'auth_ok', seq: -1 },
  { type: 'auth_ok', seq: 1.5 },
  { type: 'auth_ok', seq: Number.MAX_SAFE_INTEGER + 1 },
  { type: 'ack', client_msg_id: '', seq: 1 },
  { type: 'ack', client_msg_id: 'id' },
  { type: 'user', text: 'hi', client_msg_id: 'id' }, // replay user needs seq
  { type: 'user', text: 'hi', client_msg_id: 'id', seq: 1, attachments: [] }, // empty chip array
  { type: 'user', text: 'hi', client_msg_id: 'id', seq: 1, attachments: [{ path: '/x', name: 'x', kind: 'folder' }] },
  { type: 'delta', seq: 1 },
  { type: 'tool', name: 'bash', state: 'middle', seq: 1 },
  { type: 'tool', name: '', state: 'start', seq: 1 },
  { type: 'turn', state: 'pause', seq: 1 },
  { type: 'error' },
  { type: 'error', message: '' },
  { type: 'error', message: 'boom', seq: -3 },
  { type: 'error', message: 'boom', fatal: 'yes' },
  { type: 'auth', token: 'tok' }, // client frames are invalid server→client
  { type: 'nope' },
  {},
  [],
  null,
  42,
  '{"type":"turn","state":"start","seq":1}',
  '{"broken',
];

function expectParity(
  label: string,
  input: unknown,
  webParse: (raw: unknown) => unknown,
  serverParse: (raw: unknown) => unknown,
): void {
  const webResult = webParse(input);
  const serverResult = serverParse(input);
  expect(serverResult, `${label}: server parser diverged from web parser`).toEqual(webResult);
}

describe('chat frame parser parity with the web contract module', () => {
  it('shares the endpoint path', () => {
    expect(WS_PATH).toBe(web.WS_PATH);
  });

  it('client-frame corpus: identical verdicts and parsed output', () => {
    for (const [index, input] of CLIENT_CORPUS.entries()) {
      expectParity(`client corpus #${index}`, input, web.parseClientFrame, parseClientFrame);
    }
  });

  it('server-frame corpus: identical verdicts and parsed output', () => {
    for (const [index, input] of SERVER_CORPUS.entries()) {
      expectParity(`server corpus #${index}`, input, web.parseServerFrame, parseServerFrame);
    }
  });

  it('about and refused frames: the stated verdicts, and the browser never supplies a title', () => {
    for (const [index, [input, valid]] of ABOUT_CLIENT_VERDICTS.entries()) {
      expect(parseClientFrame(input) !== null, `about client #${index}`).toBe(valid);
    }
    for (const [index, [input, valid]] of ABOUT_SERVER_VERDICTS.entries()) {
      expect(parseServerFrame(input) !== null, `about server #${index}`).toBe(valid);
    }
    expect(parseClientFrame(ABOUT_CLIENT_VERDICTS[2]![0])).toEqual({
      type: 'user', text: 'x', client_msg_id: 'a-3', epoch: 0, about: { kind: 'notification', id: 'n' },
    });
    // The server builds the logged form with the resolved title; it parses whole.
    const logged = withSeq({ type: 'user', text: 'Why?', client_msg_id: 'a-1', epoch: 0, about: { kind: 'notification', id: 'notif-1', title: 'Merge #42?' } }, 9);
    expect(web.parseServerFrame(logged)).toEqual(logged);
  });

  it('explainer cards and questions about a step: the stated verdicts, and the step rides only with a drawing', () => {
    for (const [index, [input, valid]] of EXPLAINER_CLIENT_VERDICTS.entries()) {
      expect(parseClientFrame(input) !== null, `explainer client #${index}`).toBe(valid);
    }
    for (const [index, [input, valid]] of EXPLAINER_SERVER_VERDICTS.entries()) {
      expect(parseServerFrame(input) !== null, `explainer server #${index}`).toBe(valid);
    }
    expect(parseClientFrame(EXPLAINER_CLIENT_VERDICTS[1]![0])).toEqual({
      type: 'user', text: 'x', client_msg_id: 'e-2', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review' },
    });
    // The server builds both durable forms; the web validator takes them whole.
    const card = withSeq({ type: 'explainer', id: EXPLAINER_ID, title: 'How a heist gets merged', steps: 4 }, 11, '2026-12-20T10:00:00.000Z');
    expect(web.parseServerFrame(card)).toEqual(card);
    const asked = withSeq({ type: 'user', text: 'Why?', client_msg_id: 'e-1', epoch: 0, about: { kind: 'explainer', id: EXPLAINER_ID, step: 'review', title: 'How a heist gets merged · Perkins reviews it' } }, 12);
    expect(web.parseServerFrame(asked)).toEqual(asked);
  });

  it('every frame the server can emit validates against the WEB validator', () => {
    const seqed: readonly UnseqedFrame[] = [
      { type: 'ack', client_msg_id: 'id-1' },
      { type: 'delta', text: 'chunk' },
      { type: 'tool', name: 'bash', state: 'start' },
      { type: 'tool', name: 'bash', state: 'end' },
      { type: 'turn', state: 'start' },
      { type: 'turn', state: 'end' },
      { type: 'error', message: 'logged error' },
      { type: 'user', text: 'hi', client_msg_id: 'id-1', epoch: 0 },
      // SPEC ruling 19: user frames with chips + attachment-only frames.
      {
        type: 'user',
        text: 'hi',
        client_msg_id: 'id-2',
        epoch: 0,
        attachments: [{ path: '/ws/repo/shot.png', name: 'shot.png', kind: 'image' }],
      },
      {
        type: 'user',
        text: '',
        client_msg_id: 'id-3',
        epoch: 0,
        attachments: [{ path: '/data/uploads/1-x.png', name: 'x.png', kind: 'image' }],
      },
    ];
    for (const frame of seqed) {
      for (const built of [withSeq(frame, 7), withSeq(frame, 7, new Date(Date.UTC(2026, 11, 3)).toISOString())]) {
        expect(
          web.parseServerFrame(built),
          `web validator rejected server-built ${frame.type}`,
        ).toEqual(built);
      }
    }
    // r2 W3': fatal is UNPERSISTABLE at the type level — the compiler
    // itself rejects the poison (this line fails typecheck if the
    // UnseqedFrame narrowing regresses).
    // @ts-expect-error fatal must never be persistable
    withSeq({ type: 'error', message: 'poison', fatal: true }, 7);
    // auth_ok + ephemeral (seq-less) errors are built inline at the server.
    expect(web.parseServerFrame({ type: 'auth_ok', seq: 0 })).toEqual({ type: 'auth_ok', seq: 0 });
    expect(web.parseServerFrame(ephemeralError('policy notice'))).toEqual(
      ephemeralError('policy notice'),
    );
    expect(web.parseServerFrame(ephemeralError('fatal notice', true))).toEqual(
      ephemeralError('fatal notice', true),
    );
  });
});

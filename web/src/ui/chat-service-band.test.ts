// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { ChatView } from './chat.js';
import { QUEUED_OWNER_MESSAGE_NOTICE, type LoggedFrame } from '../lib/protocol.js';

/**
 * Clean-chat clause (owner ruling 2026-09-23): consecutive service-context
 * frames (tool lines + product notices) render as ONE collapsed band —
 * "gear icon N service events — expand" — while conversation frames (user
 * messages, reply deltas, errors) stay visible and close the run.
 */

let seq = 0;
const turn = (state: 'start' | 'end'): LoggedFrame => ({ type: 'turn', state, seq: (seq += 1) });
const delta = (text: string): LoggedFrame => ({ type: 'delta', text, seq: (seq += 1) });
const tool = (state: 'start' | 'end', name = 'read_file'): LoggedFrame => ({
  type: 'tool',
  name,
  state,
  seq: (seq += 1),
});
const notice = (text: string): LoggedFrame => ({ type: 'notice', text, seq: (seq += 1) });
const error = (message: string): LoggedFrame => ({ type: 'error', message, seq: (seq += 1) });

function installChatDom(): void {
  document.body.replaceChildren();
  const mainMount = document.createElement('div');
  mainMount.id = 'chat-main-mount';
  const log = document.createElement('div');
  log.id = 'chat-log';
  const context = document.createElement('div');
  context.id = 'chat-context-controls';
  const contextStatus = document.createElement('span');
  contextStatus.id = 'chat-context-status';
  const contextStatusLabel = document.createElement('span');
  contextStatusLabel.id = 'chat-context-status-label';
  contextStatusLabel.textContent = 'Context unavailable';
  const contextFlavor = document.createElement('span');
  contextFlavor.id = 'chat-context-status-flavor';
  contextFlavor.setAttribute('aria-hidden', 'true');
  contextFlavor.hidden = true;
  contextStatus.append(contextStatusLabel, contextFlavor);
  const contextAnnouncement = document.createElement('span');
  contextAnnouncement.id = 'chat-context-announcement';
  const compact = document.createElement('button');
  compact.id = 'chat-compact';
  const newChat = document.createElement('button');
  newChat.id = 'chat-new';
  context.append(contextStatus, contextAnnouncement, compact, newChat);
  const form = document.createElement('form');
  form.id = 'chat-form';
  const chips = document.createElement('div');
  chips.id = 'chat-chips';
  const composeRow = document.createElement('div');
  const attachButton = document.createElement('button');
  attachButton.id = 'chat-attach';
  const input = document.createElement('textarea');
  input.id = 'chat-input';
  const send = document.createElement('button');
  send.id = 'chat-send';
  const fileInput = document.createElement('input');
  fileInput.id = 'chat-attach-file';
  composeRow.append(attachButton, input, send);
  form.append(chips, composeRow, fileInput);
  const picker = document.createElement('div');
  picker.id = 'attach-picker';
  const pickerList = document.createElement('div');
  pickerList.id = 'attach-picker-list';
  const pickerPath = document.createElement('div');
  pickerPath.id = 'attach-picker-path';
  const pickerError = document.createElement('div');
  pickerError.id = 'attach-picker-error';
  const pickerUp = document.createElement('button');
  pickerUp.id = 'attach-picker-up';
  const pickerClose = document.createElement('button');
  pickerClose.id = 'attach-picker-close';
  const pickerDevice = document.createElement('button');
  pickerDevice.id = 'attach-picker-device';
  picker.append(pickerUp, pickerPath, pickerDevice, pickerClose, pickerError, pickerList);
  const view = document.createElement('section');
  view.id = 'chat-view';
  view.append(log, context, form, picker);
  const bubble = document.createElement('button');
  bubble.id = 'chat-bubble';
  const badge = document.createElement('span');
  badge.id = 'chat-badge';
  badge.textContent = '0';
  bubble.append(badge);
  const scrim = document.createElement('button');
  scrim.id = 'chat-scrim';
  const fab = document.createElement('button');
  fab.id = 'gru-fab';
  const sheet = document.createElement('div');
  sheet.id = 'chat-sheet';
  const grip = document.createElement('div');
  grip.id = 'chat-sheet-grip';
  const sheetMount = document.createElement('div');
  sheetMount.id = 'chat-sheet-mount';
  sheet.append(grip, sheetMount);
  document.body.append(mainMount, view, bubble, scrim, fab, sheet);
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
}

function log(): HTMLElement {
  return document.getElementById('chat-log') as HTMLElement;
}

beforeEach(() => {
  seq = 0;
  installChatDom();
});

describe('service band — consecutive service frames collapse', () => {
  it('groups a run of tool lines + notices into one collapsed band', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start'), true);
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(tool('end', 'read_file'), true);
    view.addFrame(notice('wake turn opened'), true);
    view.addFrame(turn('end'), true);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(1);
    const head = bands[0]?.querySelector('.service-band__head');
    expect(head?.textContent).toContain('2 service events');
    expect(head?.textContent).toContain('expand');
    const detail = bands[0]?.querySelector<HTMLElement>('.service-band__detail');
    expect(detail?.hidden).toBe(true);
    // All three lines live inside the band, not directly in the log.
    expect(log().querySelectorAll(':scope > .tool-line')).toHaveLength(0);
    expect(bands[0]?.querySelectorAll('.tool-line')).toHaveLength(1);
    expect(bands[0]?.querySelectorAll('.notice-line')).toHaveLength(1);
  });

  it('expands and collapses on the head click (one tap to the machinery)', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'grep'), true);
    const head = log().querySelector<HTMLButtonElement>('.service-band__head');
    const detail = log().querySelector<HTMLElement>('.service-band__detail');
    expect(detail?.hidden).toBe(true);
    expect(head?.getAttribute('aria-expanded')).toBe('false');

    head?.click();
    expect(detail?.hidden).toBe(false);
    expect(head?.getAttribute('aria-expanded')).toBe('true');
    expect(head?.textContent).toContain('collapse');

    head?.click();
    expect(detail?.hidden).toBe(true);
    expect(head?.textContent).toContain('expand');
  });

  it('a reply delta closes the run; the next service frame starts a new band', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(tool('end', 'read_file'), true);
    view.addFrame(turn('start'), true);
    view.addFrame(delta('On it, boss.'), true);
    view.addFrame(turn('end'), true);
    view.addFrame(tool('start', 'write_file'), true);
    view.addFrame(tool('end', 'write_file'), true);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(2);
    expect(bands[0]?.querySelector('.service-band__head')?.textContent).toContain('1 service event —');
    expect(bands[1]?.querySelector('.service-band__head')?.textContent).toContain('1 service event —');
    // The reply stays visible as a conversation bubble between the bands.
    const order = [...log().children].map((node) => node.className);
    expect(order).toEqual([
      expect.stringContaining('service-band'),
      expect.stringContaining('msg msg--gru'),
      expect.stringContaining('service-band'),
    ]);
  });

  it('errors stay visible and close the run (fail loud, never banded away)', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(error('message delivery failed'), true);
    view.addFrame(tool('start', 'read_file'), true);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(1);
    expect(log().querySelectorAll('.service-band__head')).toHaveLength(1); // no empty replaced band
    const errorLine = log().querySelector(':scope > .tool-line');
    expect(errorLine?.textContent).toContain('message delivery failed');
  });

  it('marks a running tool in the head and drops the marker when it settles', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'long_task'), true);
    const head = log().querySelector<HTMLElement>('.service-band__head');
    expect(head?.textContent).toContain('· running');
    view.addFrame(tool('end', 'long_task'), true);
    expect(head?.textContent).not.toContain('· running');
  });

  it('settles the tool-owning band when a reply split it from the current band', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'long_task'), true);
    const head = log().querySelector<HTMLElement>('.service-band__head');
    expect(head?.textContent).toContain('· running');
    view.addFrame(delta('Working on it.'), true);
    view.addFrame(tool('end', 'long_task'), true);
    expect(head?.textContent).not.toContain('· running');
    expect(log().querySelector('.service-band .tool-line')?.textContent).toContain('· done');
  });

  it('a notice-only run (no tools) still bands', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(notice('context compacted'), true);
    const head = log().querySelector<HTMLElement>('.service-band__head');
    expect(head?.textContent).toContain('1 service event');
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(1);
  });

  it('a failed new-chat control result lands in the band, not an ephemeral note', () => {
    // r2 53: a failed reset is durable service machinery. After the view
    // rollback the notice must band (survive across newer user messages),
    // never vanish as a 6s ephemeral line.
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start'), true);
    view.addFrame(delta('older conversation'), true);
    view.addFrame(turn('end'), true);
    view.showControlResult({
      type: 'control_result',
      action: 'new_chat',
      request_id: 'control-x',
      ok: false,
      epoch: 1,
      code: 'failed',
      message: 'New chat did not complete before reconnect',
    });
    const band = log().querySelector('.service-band');
    expect(band).not.toBeNull();
    expect(band?.querySelector('.notice-line')?.textContent).toContain(
      'New chat did not complete before reconnect',
    );
    expect(log().querySelectorAll('.notice-line--ephemeral')).toHaveLength(0);
  });

  it('a status update to an already-rendered user bubble keeps the band open (#118)', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.upsertMessage({ client_msg_id: 'm1', text: 'hello', status: 'sent' }, true);
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(tool('end', 'read_file'), true);
    // queued → sent → acked: the same bubble, not a new boundary.
    view.upsertMessage({ client_msg_id: 'm1', text: 'hello', status: 'acked' }, true);
    view.addFrame(notice('wake turn opened'), true);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(1);
    expect(bands[0]?.querySelectorAll('.tool-line')).toHaveLength(1);
    expect(bands[0]?.querySelectorAll('.notice-line')).toHaveLength(1);
    expect(bands[0]?.querySelector('.service-band__head')?.textContent).toContain(
      '2 service events',
    );
  });

  it('a genuinely new user bubble still closes the service run (#118)', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(tool('end', 'read_file'), true);
    view.upsertMessage({ client_msg_id: 'm2', text: 'next', status: 'sent' }, true);
    view.addFrame(tool('start', 'write_file'), true);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(2);
    expect(bands[1]?.querySelectorAll('.tool-line')).toHaveLength(1);
  });

  it('a replayed user frame closes the run even when its bubble was pre-rendered (#118 replay)', () => {
    const view = new ChatView(() => true);
    view.reset();
    // Full replay: main.ts re-renders locally pending bubbles before the
    // replayed frames arrive, so the frame's bubble already exists.
    view.upsertMessage(
      { client_msg_id: 'pending-1', text: 'queued words', status: 'queued' },
      true,
    );
    view.addFrame(tool('start', 'read_file'), true);
    view.addFrame(tool('end', 'read_file'), true);
    // The replay reaches the logged user frame for that same message.
    view.addFrame(
      { type: 'user', client_msg_id: 'pending-1', text: 'queued words', seq: (seq += 1) },
      false,
    );
    view.addFrame(notice('replayed wake'), false);

    const bands = log().querySelectorAll('.service-band');
    expect(bands).toHaveLength(2);
    expect(bands[0]?.querySelectorAll('.tool-line')).toHaveLength(1);
    expect(bands[1]?.querySelectorAll('.notice-line')).toHaveLength(1);
  });
});

describe('service band — replayable wake context (GH-114)', () => {
  it('a replayed wake notice reconstructs a collapsed band whose expansion shows the bounded trigger', () => {
    const view = new ChatView(() => true);
    view.reset(); // fresh page load: the server replays the logged frames
    view.addFrame(turn('start'), false);
    view.addFrame(
      notice('Wake context — minions raised service events:\nAction required (unacknowledged):\n- ⚠ [n1] title="CI failed"'),
      false,
    );
    view.addFrame(delta('On it.'), false);
    view.addFrame(turn('end'), false);

    const band = log().querySelector('.service-band');
    expect(band?.querySelector('.service-band__head')?.textContent).toContain('1 service event');
    const detail = band?.querySelector<HTMLElement>('.service-band__detail');
    expect(detail?.hidden).toBe(true);
    band?.querySelector<HTMLButtonElement>('.service-band__head')?.click();
    expect(detail?.hidden).toBe(false);
    expect(detail?.textContent).toContain('Wake context');
    expect(detail?.textContent).toContain('[n1]');
    expect(detail?.querySelector('.notice-line')?.classList.contains('notice-line--multiline')).toBe(true);
    // The reply stays visible outside the band.
    expect(log().querySelector('.msg--gru')?.textContent).toContain('On it.');
  });
});

describe('service band — failed control outcome is replayable (GH-105)', () => {
  const failed = {
    type: 'control_result',
    action: 'compact',
    request_id: 'control-x',
    ok: false,
    epoch: 0,
    code: 'failed',
    message: 'provider failure',
  } as const;

  it('rebuilds the failed-control band line from the logged notice on replay', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(notice('⚠️ compact context failed: provider failure'), false);
    const lines = log().querySelectorAll('.service-band .notice-line');
    expect(lines).toHaveLength(1);
    expect(lines[0]?.textContent).toBe('⚠️ compact context failed: provider failure');
  });

  it('shows the immediate result once: the live logged echo does not duplicate the band line', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.showControlResult(failed);
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(1);
    view.addFrame(notice('⚠️ compact context failed: provider failure'), true);
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(1);
    // A second identical failure is a new event and still renders.
    view.showControlResult(failed);
    view.addFrame(notice('⚠️ compact context failed: provider failure'), true);
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(2);
  });

  it('another client (no local result) renders the live logged notice', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(notice('⚠️ compact context failed: provider failure'), true);
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(1);
  });
});

describe('an owner message sent while Gru is mid-turn', () => {
  const user = (text: string, clientMsgId: string): LoggedFrame => ({
    type: 'user',
    text,
    client_msg_id: clientMsgId,
    epoch: 1,
    seq: (seq += 1),
  });

  it('shows the queued notice right under the message, outside the collapsed band', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start'), true);
    view.addFrame(tool('start', 'bash'), true);
    view.addFrame(user('quick question: is the PR merged?', 'm2'), true);
    view.addFrame(notice(QUEUED_OWNER_MESSAGE_NOTICE), true);

    const queued = log().querySelectorAll<HTMLElement>(':scope > .notice-line--queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]?.textContent).toBe(QUEUED_OWNER_MESSAGE_NOTICE);
    // Directly after the owner's bubble, never folded into a band.
    expect(queued[0]?.previousElementSibling?.classList.contains('msg--user')).toBe(true);
    expect(queued[0]?.closest('.service-band')).toBeNull();
    // The turn's next tool line opens a fresh band below the notice.
    view.addFrame(tool('end', 'bash'), true);
    view.addFrame(tool('start', 'read_file'), true);
    expect(log().lastElementChild?.classList.contains('service-band')).toBe(true);
    expect(queued[0]?.nextElementSibling?.classList.contains('service-band')).toBe(true);
    // Other notices still join the band as before.
    view.addFrame(notice('wake turn opened'), true);
    expect(log().querySelectorAll('.service-band .notice-line')).toHaveLength(1);
  });

  it('what Gru writes after the message lands in a new bubble below it, live and on replay', () => {
    for (const live of [true, false]) {
      seq = 0;
      installChatDom();
      const view = new ChatView(() => true);
      view.reset();
      view.addFrame(turn('start'), live);
      view.addFrame(delta('Checking the lanes now.'), live);
      view.addFrame(user('quick question: is the PR merged?', 'm2'), live);
      view.addFrame(delta('Yes, it merged an hour ago.'), live);
      view.addFrame(turn('end'), live);

      const entries = [...log().children].filter((node) => node.classList.contains('msg'));
      expect(entries.map((node) => node.classList.contains('msg--user') ? 'user' : 'gru')).toEqual([
        'gru',
        'user',
        'gru',
      ]);
      expect(entries[0]?.textContent).toContain('Checking the lanes now.');
      expect(entries[0]?.textContent).not.toContain('Yes, it merged');
      expect(entries[2]?.textContent).toContain('Yes, it merged an hour ago.');
      expect(entries.some((node) => node.classList.contains('msg--streaming'))).toBe(false);
    }
  });
});

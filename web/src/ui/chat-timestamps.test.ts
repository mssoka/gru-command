// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatView } from './chat.js';
import { QUEUED_OWNER_MESSAGE_NOTICE, type LoggedFrame } from '../lib/protocol.js';
import { AGO_REFRESH_MS, formatClock } from '../lib/chat-time.js';

/**
 * Chat timestamps (owner pick 2026-12-03, "times + gap markers"): a small
 * time under every message, "· N min ago" on the newest Gru reply only, a
 * day divider where the day changes, a "47 min later" divider after a long
 * silence, and service events carrying their time. History logged before
 * the server stamped frames shows none of it.
 */

/** Local wall-clock times, so the dividers hold in any time zone. */
const local = (day: number, hour: number, minute: number, second = 0): number =>
  new Date(2026, 11, day, hour, minute, second).getTime();
const iso = (ms: number): string => new Date(ms).toISOString();
const NOW = local(3, 15, 0);

let seq = 0;
const stamp = (at?: number): { at?: string } => (at === undefined ? {} : { at: iso(at) });
const user = (text: string, at?: number): LoggedFrame =>
  ({ type: 'user', text, client_msg_id: `u${seq + 1}`, epoch: 0, seq: (seq += 1), ...stamp(at) });
const turn = (state: 'start' | 'end', at?: number): LoggedFrame => ({ type: 'turn', state, seq: (seq += 1), ...stamp(at) });
const delta = (text: string): LoggedFrame => ({ type: 'delta', text, seq: (seq += 1) });
const tool = (state: 'start' | 'end', at?: number, name = 'render'): LoggedFrame =>
  ({ type: 'tool', name, state, seq: (seq += 1), ...stamp(at) });
const notice = (text: string, at?: number): LoggedFrame => ({ type: 'notice', text, seq: (seq += 1), ...stamp(at) });

function reply(view: ChatView, text: string, start?: number, end?: number): void {
  view.addFrame(turn('start', start), false);
  view.addFrame(delta(text), false);
  view.addFrame(turn('end', end), false);
}

/** The log as a readable list: dividers by label, bubbles by side, stamps
 * by their visible text. */
function outline(): string[] {
  return [...log().children].map((node) => {
    const element = node as HTMLElement;
    if (element.classList.contains('chat-divider')) return `-- ${element.textContent} --`;
    if (element.classList.contains('msg-stamp')) return `${element.classList.contains('msg-stamp--gru') ? 'gru' : 'user'} time ${element.textContent}`;
    if (element.classList.contains('msg--user')) return `user: ${element.textContent}`;
    if (element.classList.contains('msg--gru')) return `gru: ${element.textContent}`;
    if (element.classList.contains('service-band')) return 'service band';
    return element.className;
  });
}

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
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('chat timestamps', () => {
  it('history logged before stamping shows no times and no dividers', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('old question'), false);
    view.addFrame(tool('start'), false);
    view.addFrame(tool('end'), false);
    reply(view, 'old answer');
    expect(outline()).toEqual(['user: old question', 'service band', 'gru: old answer']);
    expect(log().querySelector('[data-time]')).toBeNull();
  });

  it('puts each message\'s time under it on its own side, after the day divider', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('is the image ready?', local(3, 14, 5)), false);
    reply(view, 'Rendering now.', local(3, 14, 5, 3), local(3, 14, 6));
    expect(outline()).toEqual([
      '-- Today --',
      'user: is the image ready?',
      `user time ${formatClock(local(3, 14, 5))}`,
      'gru: Rendering now.',
      `gru time ${formatClock(local(3, 14, 6))} · 54 min ago`,
    ]);
    const time = log().querySelector('.msg-stamp--gru time');
    expect(time?.getAttribute('datetime')).toBe(iso(local(3, 14, 6)));
    // A quick reply's full form has no "took"; dividers are plain readable
    // text (a separator role would hide their words).
    expect(log().querySelector<HTMLElement>('.msg-stamp--gru')!.title).not.toContain('took');
    expect(log().querySelector('[role="separator"]')).toBeNull();
  });

  it('dates a reply by when it finished; a tap shows the full date and how long it took', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start', local(3, 14, 41)), false);
    view.addFrame(tool('start', local(3, 14, 41)), false);
    view.addFrame(tool('end', local(3, 14, 52)), false);
    view.addFrame(delta('The hero image is ready.'), false);
    view.addFrame(turn('end', local(3, 14, 53, 7)), false);
    const time = log().querySelector<HTMLButtonElement>('.msg-stamp--gru')!;
    const clock = time.querySelector('time')!;
    expect(clock.textContent).toBe(formatClock(local(3, 14, 53, 7)));
    expect(time.title).toContain('took 12 min');
    // A plain button swapping its own words: no toggle state to announce.
    expect(time.hasAttribute('aria-pressed')).toBe(false);

    time.click();
    expect(time.classList.contains('msg-stamp--open')).toBe(true);
    expect(clock.textContent).toBe(time.title);
    time.click();
    expect(time.classList.contains('msg-stamp--open')).toBe(false);
    expect(clock.textContent).toBe(formatClock(local(3, 14, 53, 7)));
  });

  it('only the newest Gru reply says how long ago, and it keeps counting', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'first', local(3, 14, 0), local(3, 14, 1));
    view.addFrame(user('and now?', local(3, 14, 54)), false);
    reply(view, 'second', local(3, 14, 54, 30), local(3, 14, 55));
    const [older, newest] = [...log().querySelectorAll<HTMLElement>('.msg-stamp--gru .msg-stamp__ago')];
    expect(older!.hidden).toBe(true);
    expect(older!.textContent).toBe('');
    expect(newest!.hidden).toBe(false);
    expect(newest!.textContent).toBe(' · 5 min ago');

    vi.setSystemTime(local(3, 15, 6));
    vi.advanceTimersByTime(AGO_REFRESH_MS);
    expect(newest!.textContent).toBe(' · 11 min ago');
    // The user's own messages never count.
    expect(log().querySelector('.msg-stamp--user .msg-stamp__ago')).toBeNull();
  });

  it('marks a new day with its name and a long silence with how long it was', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('render the hero image', local(2, 18, 2)), false);
    reply(view, 'On it.', local(2, 18, 2, 5), local(2, 18, 3));
    view.addFrame(user('morning, is it ready?', local(3, 9, 15)), false);
    reply(view, 'Not yet.', local(3, 9, 15, 5), local(3, 9, 16));
    // 47 minutes of silence, then Gru speaks up.
    reply(view, 'Ready now.', local(3, 10, 3), local(3, 10, 3, 20));
    // Ten minutes is not a silence worth marking.
    view.addFrame(user('thanks', local(3, 10, 13)), false);
    const dividers = [...log().querySelectorAll('.chat-divider')].map((node) => node.textContent);
    expect(dividers).toEqual(['Yesterday', 'Today', '47 min later']);
    expect(outline().indexOf('-- 47 min later --')).toBe(outline().indexOf('gru: Ready now.') - 1);
  });

  it('a day divider left open past midnight renames itself', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'late answer', local(3, 14, 0), local(3, 14, 1));
    expect(log().querySelector('.chat-divider')?.textContent).toBe('Today');
    vi.setSystemTime(local(4, 0, 5));
    vi.advanceTimersByTime(AGO_REFRESH_MS);
    expect(log().querySelector('.chat-divider')?.textContent).toBe('Yesterday');
  });

  it('service events carry their time; a reply settled at boot is dated by its last stamp', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start', local(3, 9, 0)), false);
    view.addFrame(tool('start', local(3, 9, 0, 1)), false);
    view.addFrame(delta('working on it'), false);
    view.addFrame(notice('For you: #839', local(3, 9, 40)), false);
    // The process died; boot closed the turn without a stamp.
    view.addFrame(tool('end'), false);
    view.addFrame(turn('end'), false);
    const lines = [...log().querySelectorAll<HTMLElement>('.service-band__detail > *')];
    expect(lines.map((line) => line.dataset.time)).toEqual([
      formatClock(local(3, 9, 0, 1)),
      formatClock(local(3, 9, 40)),
    ]);
    expect(lines[1]!.title).not.toBe('');
    expect(log().querySelector('.msg-stamp--gru time')?.textContent).toBe(formatClock(local(3, 9, 40)));
    // The notice came 40 minutes in, but a tool was still running: busy,
    // not silent, so no "39 min later" (it opens its own band after the
    // reply text, as any service line after conversation does).
    expect(outline().filter((line) => line.startsWith('--'))).toEqual(['-- Today --']);
    expect(log().querySelectorAll('.service-band')).toHaveLength(2);
  });

  it('a tool run or reply across midnight still opens the new day for what follows', () => {
    // A tool run from 23:40 to 00:20, its reply at 00:21, then a message.
    let view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('render overnight', local(2, 23, 40)), false);
    view.addFrame(turn('start', local(2, 23, 40, 1)), false);
    view.addFrame(tool('start', local(2, 23, 40, 2)), false);
    view.addFrame(tool('end', local(3, 0, 20)), false);
    view.addFrame(delta('Done.'), false);
    view.addFrame(turn('end', local(3, 0, 21)), false);
    view.addFrame(user('thanks', local(3, 0, 25)), false);
    let lines = outline();
    expect(lines.filter((line) => line.startsWith('--'))).toEqual(['-- Yesterday --', '-- Today --']);
    expect(lines[lines.indexOf('-- Today --') + 1]).toBe('gru: Done.');

    // A reply that started at 23:59 and ended at 00:01, then morning.
    installChatDom();
    view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('one more thing', local(2, 23, 59)), false);
    reply(view, 'long answer', local(2, 23, 59, 5), local(3, 0, 1));
    view.addFrame(user('morning', local(3, 9, 0)), false);
    lines = outline();
    expect(lines.filter((line) => line.startsWith('--'))).toEqual(['-- Yesterday --', '-- Today --']);
    expect(lines[lines.indexOf('-- Today --') + 1]).toBe('user: morning');
  });

  it('a notice while a tool runs is not the end of a silence', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('render', local(3, 10, 0)), false);
    view.addFrame(turn('start', local(3, 10, 0, 1)), false);
    view.addFrame(tool('start', local(3, 10, 0, 2)), false);
    view.addFrame(notice('For you: #839', local(3, 10, 35)), false);
    view.addFrame(tool('end', local(3, 10, 44)), false);
    expect(outline().filter((line) => line.startsWith('--'))).toEqual(['-- Today --']);
  });

  it('a message stamped late above newer history gets its time but no divider', () => {
    const view = new ChatView(() => true);
    view.reset();
    // Queued while offline; the reconnect replays a wake band below it.
    view.upsertMessage({ client_msg_id: 'm1', text: 'morning', status: 'queued' });
    view.addFrame(notice('For you: #839', local(3, 3, 0)), false);
    view.upsertMessage({ client_msg_id: 'm1', text: 'morning', status: 'acked', at: iso(local(3, 9, 15)) });
    expect(outline()).toEqual([
      'user: morning',
      `user time ${formatClock(local(3, 9, 15))}`,
      '-- Today --',
      'service band',
    ]);
  });

  it('the arrow keys walk the times a keyboard user cannot tab to', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('a', local(3, 14, 0)), false);
    reply(view, 'b', local(3, 14, 0, 5), local(3, 14, 1));
    view.addFrame(user('c', local(3, 14, 2)), false);
    const stamps = [...log().querySelectorAll<HTMLElement>('.msg-stamp')];
    stamps[2]!.focus();
    stamps[2]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(document.activeElement).toBe(stamps[1]);
    expect(stamps.map((stamp) => stamp.tabIndex)).toEqual([-1, 0, -1]);
    stamps[1]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(stamps[2]);
  });

  it('a message or an error while a tool runs is not the end of a silence', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('render', local(3, 10, 0)), false);
    view.addFrame(turn('start', local(3, 10, 0, 1)), false);
    view.addFrame(tool('start', local(3, 10, 0, 2)), false);
    view.addFrame(user('how is it going?', local(3, 10, 41)), false);
    view.addFrame({ type: 'error', message: 'render retried', seq: (seq += 1), at: iso(local(3, 11, 30)) }, false);
    expect(outline().filter((line) => line.startsWith('--'))).toEqual(['-- Today --']);
  });

  it('a failed control after a long pause gets the divider a reload shows', () => {
    const dividers = (): (string | null)[] =>
      [...log().querySelectorAll('.chat-divider')].map((node) => node.textContent);
    // Live: the failure shows at once, its logged echo dates it.
    let view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 13, 0), local(3, 13, 1));
    view.showControlResult({ type: 'control_result', action: 'compact', request_id: 'r1', ok: false, epoch: 0, code: 'failed' });
    const text = [...log().querySelectorAll<HTMLElement>('.notice-line')].at(-1)!.textContent!;
    view.addFrame(notice(text, local(3, 14, 30)), true);
    const live = dividers();
    // A reload replays the same frames.
    installChatDom();
    view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 13, 0), local(3, 13, 1));
    view.addFrame(notice(text, local(3, 14, 30)), false);
    expect(live).toEqual(['Today', '1 h 29 min later']);
    expect(dividers()).toEqual(live);

    // A failed New chat with nothing shown while it was pending.
    installChatDom();
    view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 13, 0), local(3, 13, 1));
    view.restorePendingNewChat();
    view.showControlResult({ type: 'control_result', action: 'new_chat', request_id: 'r2', ok: false, epoch: 0, code: 'failed' });
    const failed = [...log().querySelectorAll<HTMLElement>('.notice-line')].at(-1)!.textContent!;
    view.addFrame(notice(failed, local(3, 14, 30)), true);
    expect(dividers()).toEqual(['Today', '1 h 29 min later']);
  });

  it('a short-lived UI note under a just-sent message does not cost it its divider', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 13, 0), local(3, 13, 1));
    // Sent while Compact ran; its success note shows before the ack lands.
    view.upsertMessage({ client_msg_id: 'm1', text: 'back', status: 'sent' });
    view.showControlResult({ type: 'control_result', action: 'compact', request_id: 'r1', ok: true, epoch: 0 });
    view.upsertMessage({ client_msg_id: 'm1', text: 'back', status: 'acked', at: iso(local(3, 14, 40)) });
    const lines = outline();
    expect(lines.filter((line) => line.startsWith('--'))).toEqual(['-- Today --', '-- 1 h 39 min later --']);
    expect(lines[lines.indexOf('-- 1 h 39 min later --') + 1]).toBe('user: back');
  });

  it('a failed control\'s notice takes its time from the logged echo', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.showControlResult({ type: 'control_result', action: 'compact', request_id: 'r1', ok: false, epoch: 0, code: 'failed' });
    const line = [...log().querySelectorAll<HTMLElement>('.notice-line')].at(-1)!;
    expect(line.dataset.time).toBeUndefined();
    view.addFrame(notice(line.textContent!, local(3, 14, 30)), true);
    expect(line.dataset.time).toBe(formatClock(local(3, 14, 30)));
    // The echo itself is not shown twice.
    expect([...log().querySelectorAll('.notice-line')].filter((node) => node.textContent === line.textContent)).toHaveLength(1);
  });

  it('tool work is activity: a long tool run is not a silence', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('render the hero image', local(3, 10, 0)), false);
    view.addFrame(turn('start', local(3, 10, 0, 2)), false);
    view.addFrame(tool('start', local(3, 10, 0, 3)), false);
    view.addFrame(tool('end', local(3, 10, 44)), false);
    view.addFrame(tool('start', local(3, 10, 44, 1), 'check'), false);
    view.addFrame(tool('end', local(3, 10, 45), 'check'), false);
    view.addFrame(delta('Rendered.'), false);
    view.addFrame(turn('end', local(3, 10, 45, 5)), false);
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent)).toEqual(['Today']);
  });

  it('a wake overnight opens the new day above its own band; the morning message measures from it', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'Night, boss.', local(2, 22, 0), local(2, 22, 1));
    // A tool-only wake turn at 03:00: no reply bubble, just service events.
    view.addFrame(turn('start', local(3, 3, 0)), false);
    view.addFrame(notice('For you: #839 needs you', local(3, 3, 0, 1)), false);
    view.addFrame(tool('start', local(3, 3, 0, 2)), false);
    view.addFrame(tool('end', local(3, 3, 1)), false);
    view.addFrame(turn('end', local(3, 3, 1, 5)), false);
    view.addFrame(user('morning', local(3, 9, 15)), false);
    const lines = outline();
    expect(lines.filter((line) => line.startsWith('--'))).toEqual([
      '-- Yesterday --',
      '-- Today --',
      '-- 6 h 14 min later --',
    ]);
    expect(lines[lines.indexOf('-- Today --') + 1]).toBe('service band');
    expect(lines[lines.indexOf('-- 6 h 14 min later --') + 1]).toBe('user: morning');
  });

  it('a reply split by the owner\'s message is dated the same live and on replay', () => {
    const times = (): (string | null)[] =>
      [...log().querySelectorAll('.msg-stamp time')].map((node) => node.getAttribute('datetime'));
    // Live, in the sender's tab: the message has no stamp until its ack.
    let view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start', local(3, 14, 0)), true);
    view.addFrame(delta('Working on the render'), true);
    view.upsertMessage({ client_msg_id: 'm1', text: 'any news?', status: 'sent' });
    view.upsertMessage({ client_msg_id: 'm1', text: 'any news?', status: 'acked', at: iso(local(3, 14, 10)) });
    const live = times();
    // A reload replays the same log.
    installChatDom();
    view = new ChatView(() => true);
    view.reset();
    view.addFrame(turn('start', local(3, 14, 0)), false);
    view.addFrame(delta('Working on the render'), false);
    view.addFrame(user('any news?', local(3, 14, 10)), false);
    expect(live).toEqual([iso(local(3, 14, 0)), iso(local(3, 14, 10))]);
    expect(times()).toEqual(live);
  });

  it('a reply of only whitespace leaves no divider behind', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('ping', local(3, 9, 0)), false);
    view.addFrame(turn('start', local(3, 10, 0)), false);
    view.addFrame(delta('\n'), false);
    view.addFrame(turn('end', local(3, 10, 0, 5)), false);
    expect(log().querySelector('.msg--gru')).toBeNull();
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent)).toEqual(['Today']);
  });

  it('error lines and the queued-message notice carry their time', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame({ type: 'error', message: 'render failed', seq: (seq += 1), at: iso(local(3, 14, 0)) }, false);
    view.addFrame(notice(QUEUED_OWNER_MESSAGE_NOTICE, local(3, 14, 1)), false);
    const error = log().querySelector<HTMLElement>('.tool-line')!;
    const queued = log().querySelector<HTMLElement>('.notice-line--queued')!;
    expect(error.dataset.time).toBe(formatClock(local(3, 14, 0)));
    expect(queued.dataset.time).toBe(formatClock(local(3, 14, 1)));
    expect(outline()[0]).toBe('-- Today --');
  });

  it('a server clock stepped back dates a reply by its own turn, not the latest time ever seen', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'first', local(3, 14, 0), local(3, 14, 10));
    reply(view, 'second', local(3, 14, 5), local(3, 14, 6));
    expect([...log().querySelectorAll('.msg-stamp--gru time')].map((node) => node.getAttribute('datetime')))
      .toEqual([iso(local(3, 14, 10)), iso(local(3, 14, 6))]);
  });

  it('only the newest time is a tab stop, so a long history is not one stop per message', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('a', local(3, 14, 0)), false);
    reply(view, 'b', local(3, 14, 0, 5), local(3, 14, 1));
    view.addFrame(user('c', local(3, 14, 2)), false);
    expect([...log().querySelectorAll<HTMLElement>('.msg-stamp')].map((stamp) => stamp.tabIndex)).toEqual([-1, -1, 0]);
  });

  it('a live message takes its time from the server ack, once', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.upsertMessage({ client_msg_id: 'm1', text: 'is the image ready?', status: 'sent' });
    expect(log().querySelector('.msg-stamp')).toBeNull();
    view.upsertMessage({ client_msg_id: 'm1', text: 'is the image ready?', status: 'acked', at: iso(local(3, 14, 59)) });
    view.upsertMessage({ client_msg_id: 'm1', text: 'is the image ready?', status: 'acked', at: iso(local(3, 14, 59)) });
    expect(outline()).toEqual(['-- Today --', 'user: is the image ready?', `user time ${formatClock(local(3, 14, 59))}`]);
  });

  it('a fresh replay rebuilds the times from scratch; a failed New chat keeps them', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 14, 0), local(3, 14, 1));
    view.reset();
    reply(view, 'one', local(3, 14, 0), local(3, 14, 1));
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent)).toEqual(['Today']);

    view.restorePendingNewChat();
    expect(log().children).toHaveLength(0);
    view.showControlResult({ type: 'control_result', action: 'new_chat', request_id: 'r1', ok: false, epoch: 0, code: 'failed' });
    // The restored conversation still knows its day: no second "Today".
    reply(view, 'two', local(3, 14, 10), local(3, 14, 11));
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent)).toEqual(['Today']);
    const agos = [...log().querySelectorAll<HTMLElement>('.msg-stamp__ago')].filter((ago) => !ago.hidden);
    expect(agos.map((ago) => ago.textContent)).toEqual([' · 49 min ago']);
  });

  it('a failed New chat with a reply shown meanwhile keeps one day divider and one "ago"', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 14, 0), local(3, 14, 1));
    view.restorePendingNewChat();
    // A wake turn answers while the reset is pending, then the reset fails.
    reply(view, 'woke meanwhile', local(3, 14, 5), local(3, 14, 6));
    view.showControlResult({ type: 'control_result', action: 'new_chat', request_id: 'r1', ok: false, epoch: 0, code: 'failed' });
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent)).toEqual(['Today']);
    const agos = [...log().querySelectorAll<HTMLElement>('.msg-stamp__ago')].filter((ago) => !ago.hidden);
    expect(agos.map((ago) => ago.textContent)).toEqual([' · 54 min ago']);
  });

  it('a failed New chat after a long pause shows the gap a reload would show', () => {
    const view = new ChatView(() => true);
    view.reset();
    reply(view, 'one', local(3, 13, 0), local(3, 13, 1));
    view.restorePendingNewChat();
    view.addFrame(notice('For you: #839', local(3, 14, 30)), false);
    view.showControlResult({ type: 'control_result', action: 'new_chat', request_id: 'r1', ok: false, epoch: 0, code: 'failed' });
    expect([...log().querySelectorAll('.chat-divider')].map((node) => node.textContent))
      .toEqual(['Today', '1 h 29 min later']);
  });
});

describe("Gru's How it works card in the stream", () => {
  const drawing = (at?: number): LoggedFrame =>
    ({ type: 'explainer', id: 'exp-a1b2c3d4e5f6', title: 'How a heist gets merged', steps: 7, seq: (seq += 1), ...stamp(at) });

  function told(view: ChatView): void {
    view.addFrame(user('how does a heist get merged?', local(3, 14, 5)), false);
    view.addFrame(turn('start', local(3, 14, 5, 1)), false);
    view.addFrame(delta('Here is the road, boss.'), false);
    view.addFrame(drawing(local(3, 14, 5, 30)), false);
    view.addFrame(delta('Ask me about any step.'), false);
    view.addFrame(turn('end', local(3, 14, 6)), false);
  }

  it('sits at its place in the stream with Gru’s time under it, and a replay draws it again', () => {
    const view = new ChatView(() => true);
    view.reset();
    told(view);
    const expected = [
      '-- Today --',
      'user: how does a heist get merged?',
      `user time ${formatClock(local(3, 14, 5))}`,
      // The card splits Gru's words as a message does: each part dated.
      'gru: Here is the road, boss.',
      `gru time ${formatClock(local(3, 14, 5, 30))}`,
      // Not bound to a page's chat here, so its picture says why not.
      'gru-card is-failed',
      `gru time ${formatClock(local(3, 14, 5, 30))}`,
      'gru: Ask me about any step.',
      `gru time ${formatClock(local(3, 14, 6))} · 54 min ago`,
    ];
    expect(outline()).toEqual(expected);
    const card = log().querySelector<HTMLElement>('.gru-card')!;
    expect(card.dataset.explainer).toBe('exp-a1b2c3d4e5f6');
    expect(card.getAttribute('aria-label')).toBe('How it works: How a heist gets merged');
    view.reset();
    told(view);
    expect(outline()).toEqual(expected);
    expect(log().querySelectorAll('.gru-card')).toHaveLength(1);
  });

  /** The lead's main case: Gru says a word, posts the drawing with curl (a
   * tool run; GC logs the card at once, while the tool runs), and his
   * closing words stream after it. */
  function drawnMidTurn(view: ChatView, live: boolean): void {
    view.addFrame(user('how does a heist get merged?', local(3, 14, 5)), live);
    view.addFrame(turn('start', local(3, 14, 5, 1)), live);
    view.addFrame(delta('Let me draw that road for you, boss.'), live);
    view.addFrame(tool('start', local(3, 14, 5, 10), 'Bash'), live);
    view.addFrame(drawing(local(3, 14, 5, 12)), live);
    view.addFrame(tool('end', local(3, 14, 5, 13), 'Bash'), live);
    view.addFrame(delta('Here it is: open it, or press Play.'), live);
    view.addFrame(turn('end', local(3, 14, 6)), live);
  }

  it('arriving while Gru’s curl runs, it sits between his words without merging or breaking them, live and on replay', () => {
    const view = new ChatView(() => true);
    view.reset();
    drawnMidTurn(view, true);
    const expected = [
      '-- Today --',
      'user: how does a heist get merged?',
      `user time ${formatClock(local(3, 14, 5))}`,
      'gru: Let me draw that road for you, boss.',
      `gru time ${formatClock(local(3, 14, 5, 12))}`,
      'service band',
      'gru-card is-failed',
      `gru time ${formatClock(local(3, 14, 5, 12))}`,
      'gru: Here it is: open it, or press Play.',
      `gru time ${formatClock(local(3, 14, 6))} · 54 min ago`,
    ];
    expect(outline()).toEqual(expected);
    // The tool's line settles in its own band above the card.
    expect(log().querySelector('.service-band')!.textContent).toContain('⚙️ Bash · done');
    expect(log().querySelectorAll('.tool-line--active')).toHaveLength(0);
    // Each bubble holds only its own words; none is left streaming.
    const bubbles = [...log().querySelectorAll('.msg--gru')];
    expect(bubbles.map((node) => node.textContent)).toEqual(['Let me draw that road for you, boss.', 'Here it is: open it, or press Play.']);
    expect(log().querySelectorAll('.msg--streaming')).toHaveLength(0);
    view.reset();
    drawnMidTurn(view, false);
    expect(outline()).toEqual(expected);
    expect(log().querySelectorAll('.gru-card')).toHaveLength(1);
  });

  it('arriving with no turn running, it stands on its own after the last reply, and the next turn starts below it', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.addFrame(user('show me the heist road later', local(3, 14, 0)), false);
    reply(view, 'Will do.', local(3, 14, 0, 1), local(3, 14, 0, 2));
    view.addFrame(drawing(local(3, 14, 5)), false);
    reply(view, 'There it is.', local(3, 14, 5, 1), local(3, 14, 6));
    expect(outline()).toEqual([
      '-- Today --',
      'user: show me the heist road later',
      `user time ${formatClock(local(3, 14, 0))}`,
      'gru: Will do.',
      `gru time ${formatClock(local(3, 14, 0, 2))}`,
      'gru-card is-failed',
      `gru time ${formatClock(local(3, 14, 5))}`,
      'gru: There it is.',
      `gru time ${formatClock(local(3, 14, 6))} · 54 min ago`,
    ]);
  });

  it('a live card counts as unread while the chat is away', () => {
    const view = new ChatView(() => true);
    view.reset();
    view.setPaneCollapsed(true);
    view.addFrame(drawing(local(3, 14, 5)), true);
    expect(document.getElementById('chat-badge')!.textContent).toBe('1');
  });
});

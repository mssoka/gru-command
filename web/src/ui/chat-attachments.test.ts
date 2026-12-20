// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowseResult, UploadedFile } from '../lib/attach-client.js';
import { parseServerFrame, type ContextFrame } from '../lib/protocol.js';
import { ChatView, type AttachSurface } from './chat.js';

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
  contextStatus.setAttribute('role', 'status');
  contextStatus.setAttribute('aria-live', 'polite');
  const announcement = document.createElement('span');
  announcement.id = 'chat-context-announcement';
  announcement.setAttribute('role', 'status');
  announcement.setAttribute('aria-live', 'polite');
  const compact = document.createElement('button');
  compact.id = 'chat-compact';
  compact.type = 'button';
  compact.disabled = true;
  const newChat = document.createElement('button');
  newChat.id = 'chat-new';
  newChat.type = 'button';
  newChat.disabled = true;
  context.append(contextStatus, announcement, compact, newChat);
  const form = document.createElement('form');
  form.id = 'chat-form';
  const chips = document.createElement('div');
  chips.id = 'chat-chips';
  chips.hidden = true;
  const composeRow = document.createElement('div');
  const attach = document.createElement('button');
  attach.id = 'chat-attach';
  attach.type = 'button';
  const input = document.createElement('textarea');
  input.id = 'chat-input';
  const send = document.createElement('button');
  send.id = 'chat-send';
  send.type = 'submit';
  const fileInput = document.createElement('input');
  fileInput.id = 'chat-attach-file';
  fileInput.type = 'file';
  fileInput.multiple = true;
  composeRow.append(attach, input, send);
  form.append(chips, composeRow, fileInput);

  const picker = document.createElement('div');
  picker.id = 'attach-picker';
  picker.hidden = true;
  const pickerList = document.createElement('div');
  pickerList.id = 'attach-picker-list';
  const pickerPath = document.createElement('div');
  pickerPath.id = 'attach-picker-path';
  const pickerError = document.createElement('div');
  pickerError.id = 'attach-picker-error';
  const up = document.createElement('button');
  up.id = 'attach-picker-up';
  const close = document.createElement('button');
  close.id = 'attach-picker-close';
  const device = document.createElement('button');
  device.id = 'attach-picker-device';
  picker.append(up, pickerPath, device, close, pickerError, pickerList);

  const view = document.createElement('section');
  view.id = 'chat-view';
  view.append(log, context, form, picker);
  const fab = document.createElement('button');
  fab.id = 'gru-fab';
  const badge = document.createElement('span');
  badge.id = 'chat-badge';
  fab.append(badge);
  const scrim = document.createElement('div');
  scrim.id = 'chat-scrim';
  scrim.hidden = true;
  const sheet = document.createElement('div');
  sheet.id = 'chat-sheet';
  const grip = document.createElement('div');
  grip.id = 'chat-sheet-grip';
  const sheetMount = document.createElement('div');
  sheetMount.id = 'chat-sheet-mount';
  sheet.append(grip, sheetMount);
  document.body.append(mainMount, view, fab, scrim, sheet);
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
}

function result(
  path: string,
  entries: BrowseResult['entries'] = [],
  truncated = false,
): BrowseResult {
  return {
    root: '/workspace',
    path,
    parent: path === '' ? null : '',
    entries,
    truncated,
  } as BrowseResult;
}

function surface(overrides: Partial<AttachSurface> = {}): AttachSurface {
  return {
    browse: async () => result(''),
    upload: async (file) => ({ path: `/uploads/${file.name}`, name: file.name, bytes: file.size }),
    ...overrides,
  };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** New chat asks through the themed Gru modal: click the button, then
 * accept the dialog, then let the async confirm continuation run. */
async function clickThroughNewChatConfirm(): Promise<void> {
  document.getElementById('chat-new')!.click();
  const confirm = document.querySelector<HTMLButtonElement>('.gru-modal__confirm');
  if (confirm === null) throw new Error('new chat confirm dialog did not render');
  confirm.click();
  await settle();
}

beforeEach(() => installChatDom());

describe('chat context control rendering', () => {
  it('disables controls from authoritative reader, busy, inactive, unsupported, and disconnected state', () => {
    const view = new ChatView(() => true);
    view.bindControls(() => true);
    view.setControlsConnected(true);
    const set = (overrides: Partial<ContextFrame> = {}) =>
      view.setContext({
        type: 'context',
        epoch: 1,
        replay_floor_seq: 0,
        state: 'idle',
        usage: null,
        compact_supported: true,
        session_active: true,
        writer: true,
        ...overrides,
      });
    const compact = document.getElementById('chat-compact') as HTMLButtonElement;
    const fresh = document.getElementById('chat-new') as HTMLButtonElement;

    set({ writer: false });
    expect([compact.disabled, fresh.disabled]).toEqual([true, true]);
    set({ state: 'busy' });
    expect([compact.disabled, fresh.disabled]).toEqual([true, true]);
    set({ session_active: false });
    expect([compact.disabled, fresh.disabled]).toEqual([true, false]);
    set({ compact_supported: false });
    expect([compact.disabled, fresh.disabled]).toEqual([true, false]);
    set();
    view.setControlsConnected(false);
    expect([compact.disabled, fresh.disabled]).toEqual([true, true]);
  });

  it('renders a claude-code measurement as a rounded percentage (#461)', () => {
    const view = new ChatView(() => true);
    view.bindControls(vi.fn(() => true));
    view.setControlsConnected(true);
    const snapshot = parseServerFrame(JSON.stringify({
      type: 'context',
      epoch: 0,
      replay_floor_seq: 0,
      state: 'idle',
      usage: { tokens: 77_909, context_window: 1_000_000, percent: 7.7909 },
      compact_supported: true,
      session_active: true,
      writer: true,
    }));
    if (snapshot?.type !== 'context') throw new Error('claude context did not parse');
    view.setContext(snapshot);
    const status = document.getElementById('chat-context-status')!;
    expect(status.textContent).toBe('8% context');
    expect(status.getAttribute('title')).toBe('77,909 of 1,000,000 tokens');
  });

  it('renders authoritative usage and announces optimistic New chat progress accessibly', async () => {
    const view = new ChatView(() => true);
    const request = vi.fn(() => true);
    view.bindControls(request);
    view.setControlsConnected(true);
    const wireSnapshot = parseServerFrame(JSON.stringify({
      type: 'context',
      epoch: 3,
      replay_floor_seq: 41,
      state: 'idle',
      usage: { tokens: 370, context_window: 1_000, percent: 37 },
      compact_supported: true,
      session_active: true,
      writer: true,
    }));
    expect(wireSnapshot?.type).toBe('context');
    if (wireSnapshot?.type !== 'context') throw new Error('provider context did not parse');
    view.setContext(wireSnapshot);
    const status = document.getElementById('chat-context-status')!;
    expect(status.textContent).toBe('37% context');
    expect(status.getAttribute('title')).toContain('370 of 1,000 tokens');
    expect(status.getAttribute('aria-label')).toContain('37 percent context used');
    expect(status.getAttribute('role')).toBe('status');
    expect(status.getAttribute('aria-live')).toBe('polite');

    await clickThroughNewChatConfirm();
    expect(request).toHaveBeenCalledWith('new_chat');
    expect(status.textContent).toBe('Starting new chat…');
    expect(status.hasAttribute('aria-busy')).toBe(true);
    expect((document.getElementById('chat-compact') as HTMLButtonElement).disabled).toBe(true);
    expect((document.getElementById('chat-new') as HTMLButtonElement).disabled).toBe(true);
  });

  it('announces compact success and failure in a persistent live region', () => {
    const view = new ChatView(() => true);
    const announcement = document.getElementById('chat-context-announcement')!;
    expect(announcement.getAttribute('role')).toBe('status');
    expect(announcement.getAttribute('aria-live')).toBe('polite');

    view.showControlResult({
      type: 'control_result',
      action: 'compact',
      request_id: 'compact-ok',
      ok: true,
      epoch: 1,
    });
    expect(announcement.textContent).toBe('Context compacted successfully');
    view.showControlResult({
      type: 'control_result',
      action: 'compact',
      request_id: 'compact-failed',
      ok: false,
      epoch: 1,
      code: 'failed',
      message: 'provider refused',
    });
    expect(announcement.textContent).toContain('compact context failed: provider refused');
    // An idle usage refresh updates only the usage chip, not the terminal
    // announcement users of assistive technology are still consuming.
    view.setContext({
      type: 'context',
      epoch: 1,
      replay_floor_seq: 0,
      state: 'idle',
      usage: null,
      compact_supported: true,
      session_active: true,
      writer: true,
    });
    expect(announcement.textContent).toContain('provider refused');

    view.showContextEvent({ type: 'context_event', action: 'compact', ok: true });
    expect(announcement.textContent).toBe('Context compacted successfully');
    view.showContextEvent({
      type: 'context_event',
      action: 'new_chat',
      ok: false,
      message: 'New chat started, but supervision is degraded',
    });
    expect(announcement.textContent).toContain('supervision is degraded');
  });

  it('clears the active view immediately for New chat and restores it on rejection', async () => {
    const view = new ChatView(() => true);
    view.bindControls(() => true);
    view.setControlsConnected(true);
    view.setContext({
      type: 'context',
      epoch: 4,
      replay_floor_seq: 10,
      state: 'idle',
      usage: null,
      compact_supported: true,
      session_active: true,
      writer: true,
    });
    view.addFrame({ type: 'notice', text: 'retired transcript', seq: 11 }, false);
    expect(document.getElementById('chat-log')?.textContent).toContain('retired transcript');

    await clickThroughNewChatConfirm();
    expect(document.getElementById('chat-log')?.textContent).not.toContain('retired transcript');
    view.upsertMessage({
      client_msg_id: 'pending-after-reset',
      text: 'typed into pending view',
      status: 'queued',
    });

    view.showControlResult({
      type: 'control_result',
      action: 'new_chat',
      request_id: 'new-failed',
      ok: false,
      epoch: 4,
      code: 'failed',
      message: 'fresh spawn failed',
    });
    expect(document.getElementById('chat-log')?.textContent).toContain('retired transcript');
    expect(document.getElementById('chat-log')?.textContent).toContain('fresh spawn failed');
    expect(
      [...document.querySelectorAll('.msg--user')].filter((node) =>
        node.textContent?.includes('typed into pending view'),
      ),
    ).toHaveLength(1);
    view.addFrame({ type: 'notice', text: 'after rejected reset', seq: 12 }, true);
    const children = [...document.getElementById('chat-log')!.children];
    expect(children.at(-1)?.textContent).toContain('after rejected reset');
    expect(children.findIndex((node) => node.textContent?.includes('typed into pending view')))
      .toBeLessThan(children.findIndex((node) => node.textContent?.includes('after rejected reset')));
  });
});

describe('composer attach consumer paths', () => {
  it('keeps typed text and chips after a failed send; remove and Escape remain live', async () => {
    const onSend = vi.fn(() => false);
    const view = new ChatView(onSend);
    view.bindAttach(
      surface({
        browse: async () =>
          result('', [
            { name: 'keep.md', kind: 'file', size: 1, image: false, pickable: true },
          ] as BrowseResult['entries']),
      }),
    );
    document.getElementById('chat-attach')!.click();
    await settle();
    (document.querySelector('.attach-row--file') as HTMLButtonElement).click();
    const input = document.getElementById('chat-input') as HTMLTextAreaElement;
    input.value = 'do not lose me';
    document.getElementById('chat-form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(input.value).toBe('do not lose me');
    expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(1);

    (document.querySelector('.attach-chip__remove') as HTMLButtonElement).click();
    expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);

    document.getElementById('chat-attach')!.click();
    await settle();
    expect((document.getElementById('attach-picker') as HTMLElement).hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect((document.getElementById('attach-picker') as HTMLElement).hidden).toBe(true);
  });

  it('holds send until ALL same-name concurrent uploads settle', async () => {
    const resolvers: Array<(uploaded: UploadedFile) => void> = [];
    const onSend = vi.fn(() => true);
    const view = new ChatView(onSend);
    view.bindAttach(
      surface({
        upload: async () => new Promise<UploadedFile>((resolve) => resolvers.push(resolve)),
      }),
    );
    const first = new File(['one'], 'same.png', { type: 'image/png' });
    const second = new File(['two'], 'same.png', { type: 'image/png' });
    const fileInput = document.getElementById('chat-attach-file') as HTMLInputElement;
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [first, second] });
    document.getElementById('chat-attach')!.click(); document.getElementById('attach-picker-device')!.click();
    fileInput.dispatchEvent(new Event('change'));
    expect(resolvers).toHaveLength(2);
    expect(document.querySelectorAll('.attach-chip--busy')).toHaveLength(2);

    resolvers[0]!({ path: '/uploads/one-same.png', name: 'same.png', bytes: 3 });
    await settle();
    (document.getElementById('chat-input') as HTMLTextAreaElement).value = 'wait for both';
    document.getElementById('chat-form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(onSend).not.toHaveBeenCalled();
    expect(document.querySelectorAll('.attach-chip--busy')).toHaveLength(1);

    resolvers[1]!({ path: '/uploads/two-same.png', name: 'same.png', bytes: 3 });
    await settle();
    document.getElementById('chat-form')!.dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    expect(onSend).toHaveBeenCalledTimes(1);
  });

  it('ignores a late browse response after newer navigation has rendered', async () => {
    let releaseSlow!: (value: BrowseResult) => void;
    const slow = new Promise<BrowseResult>((resolve) => {
      releaseSlow = resolve;
    });
    const view = new ChatView(() => true);
    view.bindAttach(
      surface({
        browse: async (path) => {
          if (path === 'slow') return slow;
          return result('', [
            { name: 'slow', kind: 'dir', size: null, image: false, pickable: true },
          ] as BrowseResult['entries']);
        },
      }),
    );
    document.getElementById('chat-attach')!.click();
    await settle();
    (document.querySelector('.attach-row--dir') as HTMLButtonElement).click();
    document.getElementById('attach-picker-up')!.click();
    await settle();
    expect(document.getElementById('attach-picker-path')!.textContent).toBe('/');

    releaseSlow(result('slow'));
    await settle();
    expect(document.getElementById('attach-picker-path')!.textContent).toBe('/');
  });

  it('ignores a stale rejected browse after newer navigation has rendered', async () => {
    let rejectSlow!: (reason: Error) => void;
    const slow = new Promise<BrowseResult>((_resolve, reject) => {
      rejectSlow = reject;
    });
    const view = new ChatView(() => true);
    view.bindAttach(
      surface({
        browse: async (path) => {
          if (path === 'slow') return slow;
          return result('', [
            { name: 'slow', kind: 'dir', size: null, image: false, pickable: true },
            { name: 'current.md', kind: 'file', size: 4, image: false, pickable: true },
          ] as BrowseResult['entries']);
        },
      }),
    );
    document.getElementById('chat-attach')!.click();
    await settle();
    (document.querySelector('.attach-row--dir') as HTMLButtonElement).click();
    document.getElementById('attach-picker-up')!.click();
    await settle();

    rejectSlow(new Error('stale browse failed'));
    await settle();
    expect(document.getElementById('attach-picker-path')!.textContent).toBe('/');
    expect(document.querySelector('.attach-row--file')?.textContent).toContain('current.md');
    expect((document.getElementById('attach-picker-error') as HTMLElement).hidden).toBe(true);
  });

  it('ignores a pending browse rejection after the picker closes', async () => {
    let rejectBrowse!: (reason: Error) => void;
    const pending = new Promise<BrowseResult>((_resolve, reject) => {
      rejectBrowse = reject;
    });
    const view = new ChatView(() => true);
    view.bindAttach(surface({ browse: async () => pending }));
    document.getElementById('chat-attach')!.click();
    document.getElementById('attach-picker-close')!.click();
    rejectBrowse(new Error('closed request failed'));
    await settle();

    expect((document.getElementById('attach-picker') as HTMLElement).hidden).toBe(true);
    expect((document.getElementById('attach-picker-error') as HTMLElement).hidden).toBe(true);
  });

  it('shows capped-listing state and disables out-of-workspace symlink targets', async () => {
    const view = new ChatView(() => true);
    view.bindAttach(
      surface({
        browse: async () =>
          result(
            '',
            [
              { name: 'outside.md', kind: 'file', size: 4, image: false, pickable: false },
            ] as BrowseResult['entries'],
            true,
          ),
      }),
    );
    document.getElementById('chat-attach')!.click();
    await settle();
    const row = document.querySelector('.attach-row--file') as HTMLButtonElement;
    expect(row.disabled).toBe(true);
    expect(row.title).toMatch(/outside the workspace/i);
    expect(document.querySelector('.attach-picker__truncated')?.textContent).toMatch(/first 500/i);
    row.click();
    expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
  });

  it('the ninth unique pick is rejected by a fresh, exact cap signal', async () => {
    const entries = Array.from({ length: 9 }, (_, index) => ({
      name: `f${index}.txt`,
      kind: 'file' as const,
      size: 1,
      image: false,
      pickable: true,
    }));
    const view = new ChatView(() => true);
    view.bindAttach(surface({ browse: async () => result('', entries as BrowseResult['entries']) }));
    for (let index = 0; index < 9; index += 1) {
      document.getElementById('chat-attach')!.click();
      await settle();
      const row = [...document.querySelectorAll<HTMLButtonElement>('.attach-row--file')]
        .find((candidate) => candidate.dataset.name === `f${index}.txt`)!;
      row.click();
    }
    expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(8);
    const notices = [...document.querySelectorAll('.notice-line--ephemeral')];
    expect(notices.at(-1)?.textContent).toBe('⚠️ attachment cap reached (8)');
  });
});

it('keeps intake progress out of the composer and permits chat during the captured upload', async () => {
  const onSend = vi.fn(() => true), view = new ChatView(onSend);
  let release!: (uploaded: UploadedFile) => void;
  view.bindAttach(surface({ upload: () => new Promise((resolve) => { release = resolve; }) }));
  const picked = vi.fn(), batch = vi.fn(); view.pickIntakeFile(picked, '/workspace/app', 8, batch); await settle();
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['source'], 'intake-only.md')] });
  document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  expect(batch).toHaveBeenLastCalledWith(true); expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
  (document.getElementById('chat-input') as HTMLTextAreaElement).value = 'ordinary chat remains independent';
  document.getElementById('chat-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  expect(onSend).toHaveBeenCalledWith('ordinary chat remains independent', undefined); expect(picked).not.toHaveBeenCalled();
  release({ path: '/uploads/intake-only.md', name: 'intake-only.md', bytes: 6 });
  await vi.waitFor(() => expect(picked).toHaveBeenCalledOnce()); expect(batch).toHaveBeenLastCalledWith(false);
});

it('publishes intake device uploads in chooser order despite reversed completion, without composer chips', async () => {
  const view = new ChatView(() => true);
  const resolves = new Map<string, (value: UploadedFile) => void>();
  view.bindAttach(surface({ upload: (file) => new Promise((resolve) => resolves.set(file.name, resolve)) }));
  const picked = vi.fn(); view.pickIntakeFile(picked);
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['primary'], 'primary.md'), new File(['support'], 'support.md')] });
  document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  resolves.get('support.md')!({ path: '/uploads/support.md', name: 'support.md', bytes: 7 });
  await settle(); expect(picked).not.toHaveBeenCalled();
  resolves.get('primary.md')!({ path: '/uploads/primary.md', name: 'primary.md', bytes: 7 });
  await vi.waitFor(() => expect(picked).toHaveBeenCalledTimes(2));
  expect(picked.mock.calls.map(([chip]) => chip.name)).toEqual(['primary.md', 'support.md']);
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
});

it.each(['primary.md', 'support.md'])('refuses an incomplete intake upload selection when %s fails', async (failed) => {
  const view = new ChatView(() => true);
  view.bindAttach(surface({ upload: async (file) => {
    if (file.name === failed) throw new Error('upload unavailable');
    return { path: `/uploads/${file.name}`, name: file.name, bytes: file.size };
  } }));
  const picked = vi.fn(), batch = vi.fn(); view.pickIntakeFile(picked, '/workspace/app', 8, batch);
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['primary'], 'primary.md'), new File(['support'], 'support.md')] });
  document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(batch).toHaveBeenLastCalledWith(false, 'Intake documents were not selected: an upload failed. Retry the complete selection.'));
  expect(picked).not.toHaveBeenCalled();
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
  expect(document.getElementById('chat-log')!.textContent).toContain('Intake documents were not selected: an upload failed. Retry the complete selection.');
});

it('disables files outside the selected intake repository while ordinary workspace browsing still picks them', async () => {
  const view = new ChatView(() => true);
  view.bindAttach(surface({ browse: async (path) => path === 'app' ? result('app', [{ name: 'inside.md', kind: 'file', size: 1, image: false, pickable: true }]) : result('', [{ name: 'outside.md', kind: 'file', size: 1, image: false, pickable: true }, { name: 'app', kind: 'dir', size: null, image: false, pickable: true }]) }));
  const picked = vi.fn(); view.pickIntakeFile(picked, '/workspace/app'); await settle();
  const outside = document.querySelector<HTMLButtonElement>('[data-name="outside.md"]')!;
  expect(outside.disabled).toBe(true); expect(outside.title).toContain('selected intake repository'); outside.click(); expect(picked).not.toHaveBeenCalled();
  document.querySelector<HTMLButtonElement>('[data-name="app"]')!.click(); await settle();
  document.querySelector<HTMLButtonElement>('[data-name="inside.md"]')!.click();
  expect(picked).toHaveBeenCalledWith(expect.objectContaining({ path: '/workspace/app/inside.md' }), false);
  document.getElementById('chat-attach')!.click(); await settle();
  document.querySelector<HTMLButtonElement>('[data-name="outside.md"]')!.click();
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(1);
});

it('repository intake picker offers only configured roots, not siblings or nested folders', async () => {
  const entries = (name: string) => ({ name, kind: 'dir' as const, size: null, image: false, pickable: true });
  const browse = vi.fn(async (path: string) => {
    if (path === '') return result('', [entries('managed'), entries('sibling')]);
    if (path === 'managed') return result(path, [entries('nested')]);
    return { ...result(path), parent: path === 'managed/nested' ? 'managed' : '' };
  });
  const view = new ChatView(() => true);
  view.setManagedRepositoryNames(['managed']);
  view.bindAttach(surface({ browse }));
  const picked = vi.fn();
  view.pickIntakeRepository(picked);
  await settle();

  const useRepository = (): HTMLButtonElement | undefined =>
    [...document.querySelectorAll<HTMLButtonElement>('#attach-picker-list button')]
      .find((button) => button.textContent === 'Use this repository');
  document.querySelector<HTMLButtonElement>('#attach-picker-list [data-name="sibling"]')!.click();
  await settle();
  expect(useRepository()).toBeUndefined();
  expect(document.getElementById('attach-picker-list')?.textContent).toContain(
    'Only configured managed repository roots can be selected.',
  );

  (document.getElementById('attach-picker-up') as HTMLButtonElement).click();
  await settle();
  document.querySelector<HTMLButtonElement>('#attach-picker-list [data-name="managed"]')!.click();
  await settle();
  expect(useRepository()).toBeDefined();
  document.querySelector<HTMLButtonElement>('#attach-picker-list [data-name="nested"]')!.click();
  await settle();
  expect(useRepository()).toBeUndefined();
  (document.getElementById('attach-picker-up') as HTMLButtonElement).click();
  await settle();
  useRepository()!.click();
  expect(picked).toHaveBeenCalledWith('/workspace/managed');
});

it('repository picker forbids device and stale file-input uploads, then restores normal/document consumers', async () => {
  const view = new ChatView(() => true), upload = vi.fn(async (file: File) => ({ path: `/uploads/${file.name}`, name: file.name, bytes: file.size }));
  view.bindAttach(surface({ upload }));
  const repository = vi.fn(), documentPick = vi.fn(); view.pickIntakeRepository(repository); await settle();
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  const click = vi.spyOn(input, 'click');
  const device = document.getElementById('attach-picker-device') as HTMLButtonElement;
  expect(device.disabled).toBe(true); expect(device.hidden).toBe(true);
  device.dispatchEvent(new Event('click'));
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['bytes'], 'source.md')] });
  input.dispatchEvent(new Event('change'));
  document.getElementById('attach-picker-close')!.click(); input.dispatchEvent(new Event('change'));
  expect(click).not.toHaveBeenCalled(); expect(upload).not.toHaveBeenCalled(); expect(repository).not.toHaveBeenCalled();
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
  document.getElementById('chat-attach')!.click(); await settle(); device.click(); input.dispatchEvent(new Event('change')); await settle();
  expect(upload).toHaveBeenCalledOnce();
  view.pickIntakeFile(documentPick, '/workspace/app'); await settle(); device.click(); input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(documentPick).toHaveBeenCalledOnce());
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(1);
});

it('admits eight ordered intake documents independently of a ready composer chip and refuses an oversized intake batch atomically', async () => {
  const view = new ChatView(() => true), upload = vi.fn(async (file: File) => ({ path: `/uploads/${file.name}`, name: file.name, bytes: file.size }));
  view.bindAttach(surface({ upload }));
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['chat'], 'chat.md')] }); document.getElementById('chat-attach')!.click(); document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change')); await settle();
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(1);
  const picked = vi.fn(); view.pickIntakeFile(picked, '/workspace/app', 8); await settle();
  const files = Array.from({ length: 8 }, (_, index) => new File(['intake'], `document-${index}.md`));
  Object.defineProperty(input, 'files', { configurable: true, value: files }); document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(picked).toHaveBeenCalledTimes(8));
  expect(picked.mock.calls.map(([chip]) => chip.name)).toEqual(files.map(({ name }) => name));
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(1);
  view.pickIntakeFile(picked, '/workspace/app', 0); await settle(); document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  await settle(); expect(upload).toHaveBeenCalledTimes(9); expect(picked).toHaveBeenCalledTimes(8);
});

it.each(['pairing', 'repository', 'intake', 'chat'])('rejects late device chooser change across %s target changes', async (target) => {
  const view = new ChatView(() => true), upload = vi.fn(async (file: File) => ({ path: `/uploads/${file.name}`, name: file.name, bytes: file.size }));
  view.bindAttach(surface({ upload }));
  const old = vi.fn(), current = vi.fn(); view.pickIntakeFile(old, '/workspace/app'); await settle();
  document.getElementById('attach-picker-device')!.click();
  if (target === 'pairing') view.bindAttach(surface({ upload }));
  if (target === 'repository') view.pickIntakeRepository(current);
  if (target === 'intake') view.pickIntakeFile(current, '/workspace/other');
  if (target === 'chat') document.getElementById('chat-attach')!.click();
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['stale'], 'stale.md')] }); input.dispatchEvent(new Event('change')); await settle();
  expect(upload).not.toHaveBeenCalled(); expect(old).not.toHaveBeenCalled(); expect(current).not.toHaveBeenCalled(); expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
});

it('retains a captured intake upload batch while the ordinary chat picker remains usable', async () => {
  const view = new ChatView(() => true);
  const releases = new Map<string, (file: UploadedFile) => void>();
  view.bindAttach(surface({ upload: (file) => new Promise((resolve) => { releases.set(file.name, resolve); }) }));
  const picked = vi.fn(), batch = vi.fn();
  view.pickIntakeFile(picked, '/workspace/app', 8, batch); await settle();
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['primary'], 'primary.md'), new File(['support'], 'support.md')] });
  document.getElementById('attach-picker-device')!.click(); input.dispatchEvent(new Event('change'));
  expect(batch).toHaveBeenLastCalledWith(true);
  document.getElementById('chat-attach')!.click(); await settle();
  expect(document.getElementById('attach-picker')!.hidden).toBe(false);
  releases.get('support.md')!({ path: '/uploads/support.md', name: 'support.md', bytes: 7 });
  releases.get('primary.md')!({ path: '/uploads/primary.md', name: 'primary.md', bytes: 7 });
  await vi.waitFor(() => expect(picked).toHaveBeenCalledTimes(2));
  expect(picked.mock.calls.map(([chip]) => chip.name)).toEqual(['primary.md', 'support.md']);
  expect(batch).toHaveBeenLastCalledWith(false);
  expect(document.querySelectorAll('#chat-chips .attach-chip')).toHaveLength(0);
});

it('does not replace an outstanding chooser target and accepts a fresh chooser after explicit OS cancellation', async () => {
  const view = new ChatView(() => true), upload = vi.fn(async (file: File) => ({ path: `/uploads/${file.name}`, name: file.name, bytes: file.size })); view.bindAttach(surface({ upload }));
  const old = vi.fn(), current = vi.fn(); view.pickIntakeFile(old); await settle();
  const device = document.getElementById('attach-picker-device')!; device.click(); view.pickIntakeFile(current); await settle(); device.click();
  const input = document.getElementById('chat-attach-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['bytes'], 'source.md')] }); input.dispatchEvent(new Event('change')); await settle();
  expect(upload).not.toHaveBeenCalled(); expect(old).not.toHaveBeenCalled(); expect(current).not.toHaveBeenCalled();
  device.click(); input.dispatchEvent(new Event('cancel')); device.click(); input.dispatchEvent(new Event('change'));
  await vi.waitFor(() => expect(current).toHaveBeenCalledOnce()); expect(upload).toHaveBeenCalledOnce();
});

describe('FOR YOU "Ask Gru": the bubble names the card it is about', () => {
  it('draws an About chip from the message and from a replayed frame, and says plainly when the server refused it', () => {
    const view = new ChatView(() => true);
    const about = { kind: 'notification', id: 'n-7', title: 'Merge the payment retry fix?' } as const;
    view.upsertMessage({ client_msg_id: 'm1', text: 'Is the retry path covered?', about, status: 'sent' });
    const bubble = document.querySelector<HTMLElement>('#chat-log .msg--user')!;
    const chip = bubble.querySelector<HTMLElement>('.about-chip')!;
    expect(chip.textContent).toBe('🔔About: Merge the payment retry fix?');
    expect(chip.dataset.aboutId).toBe('n-7');
    expect(chip.querySelector('.about-chip__icon')?.getAttribute('aria-hidden')).toBe('true');
    // The chip leads, then the words.
    expect(bubble.firstElementChild).toBe(chip);
    expect(bubble.querySelector('.msg__text')?.textContent).toBe('Is the retry path covered?');
    // Refused: the words stay readable and the bubble says it was not sent.
    view.upsertMessage({ client_msg_id: 'm1', text: 'Is the retry path covered?', about, status: 'refused', refusal: 'This card is closed, so nothing was sent' });
    expect(bubble.classList.contains('msg--refused')).toBe(true);
    expect(bubble.querySelector('.msg__meta')?.textContent).toBe('not sent — This card is closed, so nothing was sent');
    // A replayed frame (another page, or a reload) carries the server's title.
    const frame = parseServerFrame(JSON.stringify({
      type: 'user', text: 'What did Perkins check?', client_msg_id: 'm2', seq: 4,
      about: { kind: 'pr', id: 'owner-pr:job-ready', title: 'Fix the payment retry loop' },
    }));
    if (frame === null || frame.type !== 'user') throw new Error('fixture frame did not parse');
    view.addFrame(frame, false);
    const replayed = [...document.querySelectorAll<HTMLElement>('#chat-log .about-chip')].at(-1)!;
    expect(replayed.textContent).toBe('🔀About: Fix the payment retry loop');
  });
});

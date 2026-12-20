// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from 'vitest';
import type { BoardClient } from '../lib/board-client.js';
import type { TranscriptInfo } from '../lib/board-protocol.js';
import { TranscriptView } from './transcript.js';

/**
 * The TRANSCRIPTS tab's list in the crew rail shows its first rows by
 * count, with "Show all N" for the rest: no scrollbar inside the rail
 * (owner, 2026-12-20: "what am I scrolling?").
 */

function mountDrawer(): HTMLElement {
  document.body.replaceChildren();
  const list = document.createElement('div');
  list.id = 'board-transcripts';
  const drawer = document.createElement('div');
  drawer.id = 'transcript-drawer';
  for (const [tag, id] of [['strong', 'transcript-title'], ['div', 'transcript-body'], ['input', 'transcript-search'], ['div', 'transcript-search-results'], ['div', 'transcript-loader'], ['button', 'transcript-older'], ['button', 'transcript-close'], ['button', 'transcript-wrap']] as const) {
    const node = document.createElement(tag);
    node.id = id;
    drawer.append(node);
  }
  document.body.append(list, drawer);
  return list;
}

function info(n: number, agentId: string | null = null): TranscriptInfo {
  return { file: `gru/session-${n}.jsonl`, role: 'gru', sizeBytes: 1024, modifiedAt: '2026-12-20T00:00:00.000Z', agentId, agentLabel: `session ${n}` };
}

describe('transcript list: first rows by count, "Show all N" for the rest', () => {
  let list: HTMLElement;
  let view: TranscriptView;
  const labels = (): string[] => [...list.querySelectorAll('.board-agent .board-agent__name')].map((node) => node.textContent ?? '');

  beforeEach(() => {
    list = mountDrawer();
    view = new TranscriptView({} as BoardClient, list);
  });

  it('eleven sessions all show: folding one row away saves nothing', () => {
    view.renderList(Array.from({ length: 11 }, (_, index) => info(index + 1)));
    expect(labels()).toHaveLength(11);
    expect(list.querySelector('[data-section="transcripts-all"]')).toBeNull();
  });

  it('thirty sessions show ten and "Show all 30", then the disposed band behind its own toggle; opened, all thirty and "Show fewer"', () => {
    const infos = [...Array.from({ length: 30 }, (_, index) => info(index + 1)), info(99, 'gone')];
    view.renderList(infos, new Set(['gone']));
    expect(labels()).toEqual(Array.from({ length: 10 }, (_, index) => `session ${index + 1}`));
    const order = [...list.children].map((node) => (node as HTMLElement).dataset.section ?? node.className);
    expect(order.slice(10)).toEqual(['transcripts-all', 'board-agent-toggle']);
    let toggle = list.querySelector<HTMLButtonElement>('[data-section="transcripts-all"]')!;
    expect(toggle.textContent).toBe('Show all 30');
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    toggle.click();
    expect(labels()).toHaveLength(30);
    toggle = list.querySelector<HTMLButtonElement>('[data-section="transcripts-all"]')!;
    expect(toggle.textContent).toBe('Show fewer');
    expect(document.activeElement).toBe(toggle);
    toggle.click();
    expect(labels()).toHaveLength(10);
    expect(document.activeElement).toBe(list.querySelector('[data-section="transcripts-all"]'));
  });
});

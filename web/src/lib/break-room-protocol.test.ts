import { describe, expect, it } from 'vitest';
import { isValidSnapshot, parseBoardServerFrame, withoutMalformedBreakRoom, type BoardSnapshot } from './board-protocol.js';

function snapshot(): BoardSnapshot {
  return {
    repos: [{ name: 'demo', jobs: [] }],
    agents: [],
    notifications: [],
    decisions: {
      enabled: false, status: 'disabled', reason: 'disabled', model: 'm', endpoint: 'https://example.test', credentialPresent: false,
      credentialSource: 'none', checkedAt: null, incarnation: 'i', generation: 0,
    },
    unackedActionRequired: 0,
    unackedNeedsOwner: 0,
    wakes: { count: 0, lastAt: null, deferred: { count: 0, reasons: {}, truncated: false } },
  };
}

const lesson = {
  chapter: 'ops', chapterTitle: 'Ops chapter', slug: 'retry-bounded',
  text: 'Keep retries bounded.',
};

describe('Break Room snapshot block', () => {
  it('tolerates absent and null, and accepts a lesson with or without a GIPHY key', () => {
    expect(isValidSnapshot(snapshot())).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), breakRoom: null })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), breakRoom: { date: '2026-12-19', lesson, giphyApiKey: 'key' } })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), breakRoom: { date: '2026-12-19', lesson: null, giphyApiKey: null } })).toBe(true);
  });

  it('refuses malformed blocks so a bad key or lesson never renders as a card', () => {
    const valid = { date: '2026-12-19', lesson, giphyApiKey: 'key' };
    for (const broken of [
      { ...valid, date: '19/12/2026' },
      { ...valid, lesson: { ...lesson, chapter: 'Bad Slug' } },
      { ...valid, lesson: { ...lesson, text: ' ' } },
      { ...valid, lesson: { ...lesson, text: 'x'.repeat(8193) } },
      { ...valid, giphyApiKey: '' },
      { ...valid, giphyApiKey: 'x'.repeat(257) },
      { ...valid, giphyApiKey: 7 },
      'break-room',
    ]) {
      expect(isValidSnapshot({ ...snapshot(), breakRoom: broken } as unknown), JSON.stringify(broken)).toBe(false);
    }
  });

  it('drops a malformed block from a pushed frame and keeps the snapshot, so a bad lesson never blanks the board', () => {
    const broken = { date: '2026-12-19', lesson: { ...lesson, chapterTitle: '' }, giphyApiKey: 'key' };
    const frame = parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), breakRoom: broken } });
    expect(frame?.type).toBe('board');
    expect(frame?.type === 'board' ? frame.snapshot.breakRoom : 'no frame').toBeNull();
    // A valid block passes through untouched; anything else about the snapshot is still checked.
    const valid = { date: '2026-12-19', lesson, giphyApiKey: 'key' };
    const kept = parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), breakRoom: valid } });
    expect(kept?.type === 'board' ? kept.snapshot.breakRoom : null).toEqual(valid);
    expect(parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), repos: 'nope', breakRoom: broken } })).toBeNull();
    expect(withoutMalformedBreakRoom('not a snapshot')).toBe('not a snapshot');
  });

  it('takes the daily card, and drops only a malformed card, so the lesson still shows', () => {
    const card = { adage: 'Knocking harder will not open a door that is locked until morning.', source: 'gru', gif: ['waiting', 'sleepy', 'oops'] };
    const valid = { date: '2026-12-19', lesson, giphyApiKey: 'key', card };
    expect(isValidSnapshot({ ...snapshot(), breakRoom: valid })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), breakRoom: { ...valid, card: null } })).toBe(true);
    expect(isValidSnapshot({ ...snapshot(), breakRoom: { ...valid, card: { ...card, source: 'code', gif: [] } } })).toBe(true);
    for (const broken of [
      { ...card, adage: ' ' },
      { ...card, adage: 'x'.repeat(141) },
      { ...card, source: 'bob' },
      { ...card, gif: ['minions'] },
      { ...card, gif: ['two words'] },
      { ...card, gif: ['oops', 'oops', 'oops', 'oops'] },
      { ...card, gif: 'oops' },
      'card',
    ]) {
      const block = { ...valid, card: broken };
      expect(isValidSnapshot({ ...snapshot(), breakRoom: block } as unknown), JSON.stringify(broken)).toBe(false);
      const frame = parseBoardServerFrame({ type: 'board', snapshot: { ...snapshot(), breakRoom: block } });
      expect(frame?.type === 'board' ? frame.snapshot.breakRoom : 'no frame', JSON.stringify(broken)).toEqual({ ...valid, card: null });
    }
  });
});

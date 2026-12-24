// @vitest-environment jsdom
// Older mail from the server: an empty answer is the end only when the server says the start was reached.
import { beforeEach, describe, expect, it, vi } from 'vitest';

let reachedStart = false;
let asked = 0;
(window as unknown as { api: unknown }).api = {
  invoke: vi.fn(async (channel: string) => {
    if (channel !== 'sync.loadOlder') return undefined;
    asked++;
    return { fetched: 0, reachedStart };
  }),
  on: () => () => undefined,
};

const { useList } = await import('../../src/renderer/src/store/list');

beforeEach(() => {
  asked = 0;
  useList.setState({
    scope: { kind: 'folder', folderId: 1 },
    items: [],
    nextCursor: null,
    canLoadOlder: true,
    endReached: false,
    olderPaused: false,
    loading: false,
    loadingMore: false,
    error: null,
  });
});

describe('load older from the server', () => {
  it('nothing came but the start is not reached: not the end, and not asked again by itself', async () => {
    reachedStart = false;
    await useList.getState().loadMore();
    expect(useList.getState().endReached).toBe(false);
    expect(useList.getState().olderPaused).toBe(true);
    expect(useList.getState().loadingMore).toBe(false);
    await useList.getState().loadMore();
    await useList.getState().loadMore();
    expect(asked).toBe(1);
    await useList.getState().loadOlderAgain();
    expect(asked).toBe(2);
  });

  it('nothing came and the start is reached: the end', async () => {
    reachedStart = true;
    await useList.getState().loadMore();
    expect(useList.getState().endReached).toBe(true);
    expect(useList.getState().olderPaused).toBe(false);
  });
});

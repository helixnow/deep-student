import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Block } from '../../types/block';
import { createChatStore } from '../createChatStore';

function block(id: string, overrides: Partial<Block> = {}): Block {
  return { id, type: 'content', status: 'pending', messageId: 'message', ...overrides };
}

function withBlocks(...blocks: Block[]) {
  const store = createChatStore('stream');
  store.setState({ blocks: new Map(blocks.map(item => [item.id, item])) });
  return store;
}

describe('streamed block updates', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reuses frozen history without rechecking it on each single or batched flush', () => {
    // Object.isFrozen checks extensibility even for an already frozen object.
    const inspect = vi.fn(Reflect.isExtensible);
    const history = new Proxy(block('history', {
      status: 'success', content: 'old', toolInput: { query: 'old' },
    }), { isExtensible: inspect });
    const store = withBlocks(history, block('live'));
    const initial = store.getState();
    initial.updateBlockContent('live', 'a');
    const first = store.getState();
    expect(Object.isFrozen(history)).toBe(true);
    expect(Object.isFrozen(history.toolInput)).toBe(true);
    expect(inspect).toHaveBeenCalled();
    inspect.mockClear();

    first.updateBlockContent('live', 'b');
    first.batchUpdateBlockContent([{ blockId: 'live', content: 'c' }]);
    const last = store.getState();
    expect(inspect).not.toHaveBeenCalled();
    expect(initial.blocks.get('live')?.content).toBeUndefined();
    expect(first.blocks.get('live')?.content).toBe('a');
    expect(last.blocks.get('live')?.content).toBe('abc');
    expect(last.blocks.get('history')).toBe(history);
    expect(last.blocks).not.toBe(first.blocks);
    expect(Object.isFrozen(last.blocks.get('live'))).toBe(true);
    expect(() => last.blocks.delete('history')).toThrow();
  });

  it('does not publish a new snapshot for absent blocks or an unchanged flush', () => {
    const store = withBlocks(block('live', { status: 'running', content: 'kept' }));
    const previous = store.getState();
    const notify = vi.fn();
    store.subscribe(notify);
    previous.updateBlockContent('missing', 'late');
    previous.batchUpdateBlockContent([]);
    previous.batchUpdateBlockContent([{ blockId: 'missing', content: 'late' }]);
    previous.updateBlockContent('live', '');
    expect(notify).not.toHaveBeenCalled();
    expect(store.getState()).toBe(previous);
  });

  it('applies duplicate IDs in order and timestamps the first nonempty chunks once per flush', () => {
    const store = withBlocks(block('content'), block('thinking', { type: 'thinking' }));
    const actions = store.getState();
    actions.updateBlockContent('content', '');
    const previous = store.getState();
    expect(previous.blocks.get('content')).toMatchObject({ content: '', status: 'running' });
    expect(previous.blocks.get('content')?.firstChunkAt).toBeUndefined();

    const notify = vi.fn();
    store.subscribe(notify);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
    actions.batchUpdateBlockContent([
      { blockId: 'content', content: 'a' },
      { blockId: 'missing', content: 'late' },
      { blockId: 'thinking', content: 'idea' },
      { blockId: 'content', content: 'b' },
    ]);
    const next = store.getState();
    expect(notify).toHaveBeenCalledTimes(1);
    expect([...next.blocks.keys()]).toEqual(['content', 'thinking']);
    expect(next.blocks.get('content')).toMatchObject({ content: 'ab', firstChunkAt: 100 });
    expect(next.blocks.get('thinking')).toMatchObject({ content: 'idea', status: 'running', firstChunkAt: 100 });
    expect(previous.blocks.get('content')?.content).toBe('');
    clock.mockReturnValue(200);
    actions.updateBlockContent('content', 'c');
    expect(store.getState().blocks.get('content')).toMatchObject({ content: 'abc', firstChunkAt: 100 });
  });

  it.each(['success', 'error'] as const)('appends late text without reopening a %s block', status => {
    const finished = block('done', { status, content: 'partial', endedAt: 300, firstChunkAt: 100 });
    const store = withBlocks(finished);
    const actions = store.getState();
    actions.updateBlockContent('done', ' tail');
    actions.batchUpdateBlockContent([{ blockId: 'done', content: '!' }]);
    expect(store.getState().blocks.get('done')).toEqual({ ...finished, content: 'partial tail!' });
    expect(store.getState().activeBlockIds).toBe(actions.activeBlockIds);
  });
});

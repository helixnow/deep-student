import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { createChatStore } from '../../../core/store/createChatStore';
import { autoSave, streamingBlockSaver } from '../../../core/middleware/autoSave';
import { chunkBuffer } from '../../../core/middleware/chunkBuffer';
import { handleBackendEventWithSequence, resetBridgeState, type BackendEvent } from '../../../core/middleware/eventBridge';
import type { BackendBlockForRestore, BackendVariantForRestore } from '../../../core/types/store';
import '../../../plugins/blocks/content';
import '../../../plugins/events/content';
import { MessageItem } from '../../MessageItem';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('../../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));

const messageId = 'msg_parallel_actions';
const sessionId = 'sess_parallel_actions';
const alpha: BackendVariantForRestore = {
  id: 'a', modelId: 'Alpha', createdAt: 1, status: 'success', blockIds: ['one'],
};
const beta: BackendVariantForRestore = {
  id: 'b', modelId: 'Beta', createdAt: 2, status: 'success', blockIds: ['two'],
};
const content = (id: string, text: string): BackendBlockForRestore =>
  ({ id, type: 'content', messageId, content: text, status: 'success' });

function restore(variants = [alpha, beta], extra: BackendBlockForRestore[] = [], activeVariantId = 'b') {
  const store = createChatStore(sessionId);
  store.getState().restoreFromBackend({
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [
      { id: 'other', sessionId, role: 'user', timestamp: 1, blockIds: ['foreign'] },
      { id: messageId, sessionId, role: 'assistant', timestamp: 2, blockIds: ['one'], variants, activeVariantId },
    ],
    blocks: [
      { ...content('foreign', 'another message'), messageId: 'other' },
      content('one', 'first reply'), content('two', 'second reply'), ...extra,
    ],
  });
  return store;
}

function row(store: ReturnType<typeof restore>, width = 360) {
  return (
    <ContainerSizeProvider width={width}>
      <MessageItem store={store} messageId={messageId} isLatest />
    </ContainerSizeProvider>
  );
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const messageCopy = () => button('复制');
const cardCopy = (model: string) => button(new RegExp('复制.*' + model));
const clipboard = vi.mocked(writeText);
const writes = () => clipboard.mock.calls.map(([text]) => text);
function holdWrite() {
  let finish!: () => void;
  clipboard.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
  return async () => act(async () => { finish(); });
}

beforeEach(() => {
  vi.clearAllMocks();
  clipboard.mockReset();
  vi.mocked(invoke).mockReset();
});

afterEach(() => {
  chunkBuffer.flushAndCleanupSession(sessionId);
  autoSave.cleanup(sessionId);
  streamingBlockSaver.cleanup(sessionId);
  resetBridgeState(sessionId);
  vi.unstubAllGlobals();
});

describe('parallel message and card clipboard targets', () => {
  it.each([360, 1024])('copies the latest selection again before the previous check expires at %dpx', async width => {
    const store = restore();
    const user = userEvent.setup();
    render(row(store, width));
    const copy = messageCopy();
    await user.click(copy);
    await user.click(button('切换到 Alpha'));
    expect(store.getState().getDisplayBlockIds(messageId)).toEqual(['one']);
    expect(messageCopy()).toBe(copy);
    await user.click(copy);
    await user.click(button('切换到 Beta'));
    await user.click(copy);
    await user.click(copy);
    expect(writes()).toEqual(['second reply', 'first reply', 'second reply', 'second reply']);
  });

  it('copies inactive cards independently, even immediately after copying a different card', async () => {
    const store = restore();
    const user = userEvent.setup();
    render(row(store, 430));
    for (const model of ['Alpha', 'Beta', 'Alpha', 'Alpha']) await user.click(cardCopy(model));
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('b');
    expect(writes()).toEqual(['first reply', 'second reply', 'first reply', 'first reply']);
  });

  it('uses a selection changed before the click reaches React', async () => {
    const store = restore();
    render(row(store));
    const copy = messageCopy();
    copy.addEventListener('click', () => { void store.getState().switchVariant(messageId, 'a'); }, { once: true });
    await userEvent.setup().click(copy);
    expect(writes()).toEqual(['first reply']);
  });

  it('copies exactly the same Markdown from the card and the selected answer, excluding empty and foreign blocks', async () => {
    const store = restore([alpha, { ...beta, blockIds: ['two', 'blank', 'private', 'foreign', 'tail'] }], [
      content('blank', ''), { ...content('private', 'internal'), type: 'thinking' }, content('tail', '  结尾🙂  '),
    ]);
    render(row(store));
    const user = userEvent.setup();
    await user.click(cardCopy('Beta'));
    await user.click(messageCopy());
    expect(writes()).toEqual(['second reply\n  结尾🙂  ', 'second reply\n  结尾🙂  ']);
  });

  it('keeps the card copy control disabled until a public body exists', () => {
    const store = restore([alpha, { ...beta, blockIds: ['blank', 'foreign'] }], [content('blank', ' \n\t ')]);
    render(row(store));
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    expect(cardCopy('Beta')).toBeDisabled();
    act(() => store.getState().updateBlock('blank', { content: 'ready' }));
    expect(cardCopy('Beta')).toBeEnabled();
    expect(messageCopy()).toBeEnabled();
  });
});

describe('clipboard acknowledgements', () => {
  it.each(['card', 'message'])('ignores duplicate presses only while the same %s write is pending', async source => {
    const finish = holdWrite();
    const store = restore();
    render(row(store));
    const trigger = source === 'card' ? cardCopy('Beta') : messageCopy();
    fireEvent.click(trigger);
    // Publishing the same answer with new array references is not a new copy target.
    const message = store.getState().getMessage(messageId)!;
    const variants = message.variants!.map(v => ({ ...v, blockIds: [...v.blockIds] }));
    act(() => store.setState(s => ({ messageMap: new Map(s.messageMap).set(messageId, { ...message, variants }) })));
    fireEvent.click(trigger);
    expect(writes()).toEqual(['second reply']);
    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(trigger).toHaveAttribute('aria-disabled', 'true');
    expect(showGlobalNotification).not.toHaveBeenCalled();
    await finish();
    expect(trigger).toHaveAttribute('aria-busy', 'false');
    await userEvent.setup().click(trigger);
    expect(writes()).toEqual(['second reply', 'second reply']);
  });

  it.each([360, 1024])('invalidates a delayed receipt even if two variants reference the same block at %dpx', async width => {
    const finish = holdWrite();
    render(row(restore([alpha, { ...beta, blockIds: ['one'] }]), width));
    fireEvent.click(messageCopy());
    fireEvent.click(button('切换到 Alpha'));
    await finish();
    expect(messageCopy().querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'a');
    expect(showGlobalNotification).not.toHaveBeenCalled();
    await userEvent.setup().click(messageCopy());
    expect(writes()).toEqual(['first reply', 'first reply']);
  });

  it('observes a stream flush that happens while the clipboard write starts', async () => {
    const store = restore();
    render(row(store));
    let finish!: () => void;
    clipboard.mockImplementationOnce(async () => {
      store.getState().updateBlock('two', { content: 'second reply plus a token' });
      await new Promise<void>(resolve => { finish = resolve; });
    });
    const trigger = cardCopy('Beta');
    fireEvent.click(trigger);
    await userEvent.setup().click(trigger);
    await act(async () => { finish(); });
    expect(writes()).toEqual(['second reply', 'second reply plus a token']);
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
  });

  it.each(['card', 'message'])('reports permission denial once and retains keyboard focus for %s retry', async source => {
    const user = userEvent.setup();
    const denied = new Error('denied');
    const web = vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(denied);
    const previous = document.execCommand;
    document.execCommand = vi.fn(() => false);
    try {
      render(row(restore()));
      clipboard.mockRejectedValueOnce(denied);
      vi.mocked(invoke).mockRejectedValueOnce(denied);
      const trigger = source === 'card' ? cardCopy('Alpha') : messageCopy();
      trigger.focus();
      await user.keyboard('{Enter}');
      expect(showGlobalNotification).toHaveBeenCalledTimes(1);
      expect(showGlobalNotification).toHaveBeenCalledWith('error', '复制失败，请重试');
      expect(trigger).toHaveFocus();
      await user.keyboard(' ');
      expect(showGlobalNotification).toHaveBeenLastCalledWith('success', '已复制到剪贴板');
      expect(writes()).toEqual(Array(2).fill(source === 'card' ? 'first reply' : 'second reply'));
    } finally {
      web.mockRestore();
      document.execCommand = previous;
    }
  });
});

describe('parallel selection and content changes', () => {
  it('follows a growing answer, the authoritative terminal text and final block order', async () => {
    const store = createChatStore(sessionId);
    const user = userEvent.setup();
    let sequenceId = 0;
    function emit(...events: BackendEvent[]) {
      act(() => {
        for (const event of events) {
          handleBackendEventWithSequence(store.getState(), { messageId, sequenceId: sequenceId++, ...event });
        }
        chunkBuffer.flushSession(sessionId);
      });
    }
    emit(
      { type: 'variant_start', variantId: 'a', modelId: 'Alpha', phase: 'start' },
      { type: 'variant_start', variantId: 'b', modelId: 'Beta', phase: 'start' },
      { type: 'content', variantId: 'b', blockId: 'tail', phase: 'start' },
      { type: 'content', variantId: 'a', blockId: 'one', phase: 'start' },
      { type: 'content', variantId: 'a', blockId: 'one', phase: 'chunk', chunk: 'A' },
    );
    render(row(store));
    expect(cardCopy('Beta')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '复制' })).toBeNull();
    emit({ type: 'content', variantId: 'b', blockId: 'tail', phase: 'chunk', chunk: 'B' });
    const trigger = cardCopy('Beta');
    const finish = holdWrite();
    fireEvent.click(trigger);
    emit({ type: 'content', variantId: 'a', blockId: 'one', phase: 'chunk', chunk: ' sibling' });
    expect(trigger).toHaveAttribute('aria-busy', 'true');
    emit({ type: 'content', variantId: 'b', blockId: 'tail', phase: 'chunk', chunk: ' tail' });
    expect(trigger).toHaveAttribute('aria-busy', 'false');
    await user.click(trigger);
    await finish();
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    emit(
      { type: 'content', variantId: 'b', blockId: 'tail', phase: 'end', result: { content: 'B 末尾  ' } },
      { type: 'content', variantId: 'b', blockId: 'head', phase: 'start' },
      { type: 'content', variantId: 'b', blockId: 'head', phase: 'end', result: { content: '开头' } },
      { type: 'variant_end', variantId: 'b', phase: 'end', status: 'success' },
      { type: 'variant_end', variantId: 'a', phase: 'end', status: 'error', error: 'offline' },
    );
    expect(store.getState().getDisplayBlockIds(messageId)).toEqual(['tail', 'head']);
    await user.click(trigger);
    trigger.addEventListener('click', () => {
      // A replayed block arrives at the end but has an earlier first token.
      store.getState().updateBlock('tail', { firstChunkAt: 200 });
      store.getState().updateBlock('head', { firstChunkAt: 100 });
      store.getState().completeStream('success');
    }, { once: true });
    await user.keyboard('{Enter}');
    expect(store.getState().getDisplayBlockIds(messageId)).toEqual(['head', 'tail']);
    expect(cardCopy('Beta')).toBe(trigger);
    expect(trigger).toHaveFocus();
    await user.click(messageCopy());
    expect(writes()).toEqual(['B', 'B tail', 'B 末尾  \n开头', '开头\nB 末尾  ', '开头\nB 末尾  ']);
  });

  it.each([360, 1024])('allows a corrected answer through while the old write settles late at %dpx', async width => {
    const store = restore();
    const finishBefore = holdWrite();
    const finishAfter = holdWrite();
    render(row(store, width));
    const trigger = messageCopy();
    fireEvent.click(trigger);
    act(() => store.getState().updateBlock('two', { content: 'SECOND REPLY' }));
    fireEvent.click(trigger);
    await finishBefore();
    expect(trigger).toHaveAttribute('aria-busy', 'true');
    expect(showGlobalNotification).not.toHaveBeenCalled();
    await finishAfter();
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    expect(writes()).toEqual(['second reply', 'SECOND REPLY']);
  });

  function restoreWithFailedPreview() {
    return restore([alpha, { ...beta, status: 'error', error: 'offline' },
      { ...beta, id: 'c', modelId: 'Gamma', blockIds: ['three'] }], [content('three', 'third reply')], 'a');
  }

  it('keeps a failed preview chosen before the initial alignment frame', async () => {
    const store = restoreWithFailedPreview();
    render(row(store));
    const next = button('下一个变体');
    fireEvent.click(next);
    await act(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('a');
    expect(screen.getByRole('button', { name: /Beta/, current: true })).toBeVisible();
    fireEvent.click(next);
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('c');
  });

  it('keeps the selected action separate from a failed preview and a failed selection save', async () => {
    const store = restoreWithFailedPreview();
    let rejectSave!: (error: Error) => void;
    const save = vi.fn(() => new Promise<void>((_, reject) => { rejectSave = reject; }));
    store.getState().setSwitchVariantCallback(save);
    const user = userEvent.setup();
    render(row(store));
    await user.click(button('下一个变体'));
    await user.click(cardCopy('Beta'));
    await user.click(messageCopy());
    await user.click(button('下一个变体'));
    await waitFor(() => expect(save).toHaveBeenCalledWith(messageId, 'c'));
    expect(button('切换到 Gamma')).toHaveAttribute('aria-pressed', 'true');
    await user.click(messageCopy());
    await act(async () => { rejectSave(new Error('offline')); });
    await waitFor(() => expect(button('切换到 Alpha')).toHaveAttribute('aria-pressed', 'true'));
    await user.click(messageCopy());
    expect(writes()).toEqual(['second reply', 'first reply', 'third reply', 'first reply']);
  });

  it('does not attach a receipt to a card that was removed before the write completed', async () => {
    const store = restore();
    const finish = holdWrite();
    render(row(store));
    fireEvent.click(cardCopy('Beta'));
    act(() => store.getState().handleVariantDeleted(messageId, 'b', 'a'));
    await finish();
    expect(showGlobalNotification).not.toHaveBeenCalled();
    expect(messageCopy().querySelector('.t-icon-swap')).toHaveAttribute('data-state', 'a');
    await userEvent.setup().click(messageCopy());
    expect(writes()).toEqual(['second reply', 'first reply']);
  });
});

describe('multimodel action ownership', () => {
  it.each([360, 1024])('continues the final tool limit on its own answer and allows retry after denial at %dpx', async width => {
    const store = restore([{ ...alpha, blockIds: ['one', 'limit'] }, beta], [
      { ...content('limit', ''), type: 'tool_limit' },
    ]);
    const resume = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    store.getState().setContinueMessageCallback(resume);
    const user = userEvent.setup();
    render(row(store, width));
    await user.click(button('继续执行'));
    expect(resume).toHaveBeenCalledWith(messageId, 'a');
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('b');
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    await user.click(button('继续执行'));
    expect(resume).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: '继续执行' })).toBeNull();
  });

  it('does not offer to resume an old tool limit followed by the answer body', () => {
    const store = restore([alpha, { ...beta, blockIds: ['limit', 'two'] }], [
      { ...content('limit', ''), type: 'tool_limit' },
    ]);
    render(row(store, 1024));
    expect(screen.queryByRole('button', { name: '继续执行' })).toBeNull();
  });

  it('lets the user dismiss a desktop whole-message deletion before dispatching it', async () => {
    const store = restore();
    const remove = vi.fn(async () => {});
    store.getState().setDeleteCallback(remove);
    const user = userEvent.setup();
    render(row(store, 1024));
    const trigger = button('删除');
    trigger.focus();
    await user.keyboard('{Enter}');
    expect(remove).not.toHaveBeenCalled();
    expect(await screen.findByRole('menuitem', { name: '删除整个消息' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
    await user.click(trigger);
    await user.click(await screen.findByRole('menuitem', { name: '删除整个消息' }));
    expect(remove).toHaveBeenCalledWith(messageId);
    expect(store.getState().getMessage(messageId)).toBeUndefined();
  });

  it.each([360, 1024])('blocks a competing whole-answer deletion while a card is being deleted at %dpx', async width => {
    const store = restore();
    let finish!: () => void;
    store.getState().setDeleteVariantCallback(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { variantDeleted: true };
    });
    const user = userEvent.setup();
    render(row(store, width));
    await user.click(button(/删除.*Alpha/));
    await user.click(button(/确认删除.*Alpha/));
    expect(button('全部重试')).toBeDisabled();
    if (width < 768) {
      await user.click(button('更多'));
      expect(await screen.findByRole('menuitem', { name: '删除整个消息' })).toBeDisabled();
      await user.keyboard('{Escape}');
    } else {
      expect(button('删除')).toBeDisabled();
    }
    await user.click(messageCopy());
    await act(async () => { finish(); });
    expect(writes()).toEqual(['second reply']);
    expect(store.getState().getVariants(messageId).map(v => v.id)).toEqual(['b']);
    expect(showGlobalNotification).not.toHaveBeenCalledWith('success', '消息已删除');
  });

  it('reports a denied whole-message delete once and keeps both variants', async () => {
    const store = restore();
    store.getState().setDeleteCallback(async () => { throw new Error('offline'); });
    const user = userEvent.setup();
    render(row(store));
    await user.click(button('更多'));
    await user.click(await screen.findByRole('menuitem', { name: '删除整个消息' }));
    await user.click(screen.getByRole('menuitem', { name: '确认删除' }));
    expect(store.getState().getVariants(messageId)).toHaveLength(2);
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    expect(showGlobalNotification).toHaveBeenCalledWith('error', expect.stringContaining('offline'));
  });

  it('keeps the original selection read-only when previewing another card', async () => {
    const store = restore();
    store.setState({ sessionMetadata: { is_subagent: true } });
    const user = userEvent.setup();
    render(row(store));
    await user.click(button('上一个变体'));
    await user.click(cardCopy('Alpha'));
    await user.click(messageCopy());
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('b');
    expect(writes()).toEqual(['first reply', 'second reply']);
    expect(screen.queryByRole('button', { name: /重试|删除|切换到 Alpha/ })).toBeNull();
  });

  it('reads only the retained answer after collapse and stops when parallel history returns', async () => {
    class Utterance {
      constructor(public text: string) {}
    }
    const engine = { speak: vi.fn(), cancel: vi.fn() };
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
    vi.stubGlobal('speechSynthesis', engine);
    const store = restore();
    const original = store.getState();
    const user = userEvent.setup();
    render(row(store));
    await user.click(button('切换到 Alpha'));
    await user.click(cardCopy('Beta'));
    act(() => store.getState().handleVariantDeleted(messageId, 'b', 'a'));
    await user.click(button('更多'));
    await user.click(await screen.findByRole('menuitem', { name: '朗读' }));
    expect(writes()).toEqual(['second reply']);
    expect(engine.speak).toHaveBeenCalledWith(expect.objectContaining({ text: 'first reply' }));
    engine.cancel.mockClear();
    act(() => store.setState({ messageMap: original.messageMap, blocks: original.blocks }));
    expect(engine.cancel).toHaveBeenCalledOnce();
    expect(button('切换到 Beta')).toHaveAttribute('aria-pressed', 'true');
    await user.click(messageCopy());
    expect(writes()).toEqual(['second reply', 'second reply']);
  });
});

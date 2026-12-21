import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { executeRetryAllVariants } from '../../adapters/tauri/variantOperations';
import type { TauriAdapterHost } from '../../adapters/tauri/adapterHost';
import { createChatStore } from '../../core/store/createChatStore';
import type { BackendMessageForRestore, LoadSessionResponseType } from '../../core/types/store';
import '../../plugins/blocks/content';
import { MessageItem } from '../MessageItem';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('@/utils/lazyStyles', () => ({ ensureKatexStyles: vi.fn() }));

const sessionId = 'sess_materials';
const id = 'msg_materials';
const source = { title: '共享讲义', snippet: '共享段落', metadata: { source_id: 'file_shared', type_index: 1 } };

function data(sharedContext: BackendMessageForRestore['sharedContext']): LoadSessionResponseType {
  return {
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '', updatedAt: '' },
    messages: [{
      sessionId, id, role: 'assistant', timestamp: 1, blockIds: ['a', 'b'], activeVariantId: 'b',
      sharedContext, variants: [
        { id: 'first', modelId: 'first', status: 'success', createdAt: 1, blockIds: ['a'] },
        { id: 'last', modelId: 'last', status: 'cancelled', createdAt: 2, blockIds: ['b'] },
      ],
    }],
    blocks: [
      { id: 'a', type: 'content', messageId: id, content: '甲 [知识库-1]', status: 'success' },
      { id: 'b', type: 'content', messageId: id, content: '乙', status: 'success' },
    ],
  };
}

function show(payload: LoadSessionResponseType, width = 1024) {
  const store = createChatStore(sessionId);
  store.getState().restoreFromBackend(payload);
  store.getState().setDeleteVariantCallback(async (_, removed) => ({
    variantDeleted: true, newActiveId: removed === 'last' ? 'first' : undefined,
  }));
  render(<ContainerSizeProvider width={width}>
    <MessageItem store={store} messageId={id} isLatest />
  </ContainerSizeProvider>);
  return store;
}

afterEach(cleanup);

describe('shared sources on parallel and single answers', () => {
  it.each([360, 430, 844, 1024])('keeps shared-only citations and an expandable source panel when the second answer is removed at %dpx', async width => {
    const store = show(data({ ragSources: [source] }), width);
    expect(screen.getAllByTestId('btn-toggle-source-panel')).toHaveLength(1);
    await act(() => store.getState().deleteVariant(id, 'last'));
    expect(document.querySelector('[data-citation-anchor] button')).toHaveAccessibleName(/共享讲义/);
    const toggles = screen.queryAllByTestId('btn-toggle-source-panel');
    expect(toggles).toHaveLength(1);
    const user = userEvent.setup();
    const toggle = toggles[0]!;
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    if (width < 500) {
      await user.pointer({ keys: '[TouchA]', target: toggle });
    } else {
      toggle.focus();
      await user.keyboard('{Enter}');
      expect(toggle).toHaveFocus();
    }
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('共享段落')).toBeInTheDocument();
  });

  it('resolves an ID-only shared reference from a stored retrieval block outside both answers', () => {
    const payload = data({ ragBlockId: 'shared' });
    payload.blocks.push({ id: 'shared', type: 'rag', messageId: id, status: 'success', toolOutput: { sources: [source] } });
    show(payload);
    expect(document.querySelector('[data-citation-anchor] button')).toHaveAccessibleName(/共享讲义/);
    const toggles = screen.queryAllByTestId('btn-toggle-source-panel');
    expect(toggles).toHaveLength(1);
    fireEvent.click(toggles[0]!);
    expect(screen.getByText('共享段落')).toBeInTheDocument();
  });

  it('keeps a failed shared retrieval visible once when its only referring answer is removed', async () => {
    const payload = data({ ragBlockId: 'failed' });
    payload.blocks.push({ id: 'failed', type: 'rag', messageId: id, status: 'error', error: 'retrieval offline' });
    payload.messages[0]!.variants![1]!.blockIds.unshift('failed');
    const store = show(payload, 360);
    expect(screen.getAllByTestId('btn-toggle-source-panel')).toHaveLength(1);
    await act(() => store.getState().deleteVariant(id, 'last'));
    const toggle = screen.getByTestId('btn-toggle-source-panel');
    expect(toggle).toHaveTextContent('部分来源检索失败');
    fireEvent.click(toggle);
    expect(screen.getByTitle('retrieval offline')).toHaveAttribute('role', 'status');
    expect(document.querySelector('[data-citation-anchor] button')).toBeNull();
  });
});

describe('mixed shared and private retrievals', () => {
  it('shows a shared retrieval once even if its ID is also in one answer', () => {
    const payload = data({ ragBlockId: 'shared' });
    payload.blocks.push({ id: 'shared', type: 'rag', messageId: id, status: 'success', toolOutput: { sources: [source] } });
    payload.messages[0]!.blockIds.unshift('shared');
    payload.messages[0]!.variants![0]!.blockIds.unshift('shared');
    show(payload);
    expect(screen.queryAllByTestId('btn-toggle-source-panel')).toHaveLength(1);
    expect(document.querySelector('[data-citation-anchor] button')).toHaveAccessibleName(/共享讲义/);
  });

  it('resolves shared citations alongside private results of a different type', () => {
    const payload = data({ ragSources: [source] });
    payload.blocks.push({
      id: 'memory', type: 'memory', messageId: id, status: 'success',
      toolOutput: { sources: [{ title: '私有记忆', snippet: '私有段落', metadata: { type_index: 1 } }] },
    });
    payload.messages[0]!.variants![0]!.blockIds.unshift('memory');
    show(payload);
    expect(screen.queryAllByTestId('btn-toggle-source-panel')).toHaveLength(2);
    expect(document.querySelector('[data-citation-anchor] button')).toHaveAccessibleName(/共享讲义/);
  });
});

it('never binds a shared body to the first answer’s private source, before or after deletion', async () => {
  const payload = data({ ragSources: [source] });
  const other = { ...source, title: '仅第一版', snippet: '私有段落', metadata: { source_id: 'file_private', type_index: 1 } };
  payload.blocks.push({
    id: 'private', type: 'rag', messageId: id, status: 'success', toolOutput: { sources: [other] },
  });
  payload.messages[0]!.variants![0]!.blockIds = ['private', 'a'];
  payload.messages[0]!.variants![1]!.blockIds = ['a', 'b'];
  const store = show(payload);
  const badges = () => [...document.querySelectorAll('[data-citation-anchor] button')];
  expect(badges()).toHaveLength(2);
  for (const badge of badges()) expect(badge).toHaveAccessibleName(/共享讲义/);
  await act(() => store.getState().deleteVariant(id, 'first'));
  expect(badges()).toHaveLength(1);
  expect(badges()[0]).toHaveAccessibleName(/共享讲义/);
});

it('does not silently replace conflicting private hits with an unrelated shared hit', () => {
  const payload = data({ ragSources: [source] });
  payload.blocks.push({
    id: 'private', type: 'rag', messageId: id, status: 'success', toolOutput: { sources: [
      { title: '冲突甲', sourceId: 'file_left', typeIndex: 1 },
      { title: '冲突乙', sourceId: 'file_right', typeIndex: 1 },
    ] },
  });
  payload.messages[0]!.variants![0]!.blockIds.unshift('private');
  show(payload);
  expect(document.querySelector('[data-citation-anchor] button')).toBeNull();
  expect(document.querySelector('[data-citation-orphan]')).toHaveTextContent('1');
});

it('keeps an unsaved reply copyable and retryable alongside a saved sibling and shared citations', async () => {
  const payload = data({ ragSources: [source] });
  payload.messages[0]!.variants![0]!.status = 'error';
  const store = show(payload, 430);
  const state = store.getState;
  const host: Partial<TauriAdapterHost> = {
    sessionId, store: state(), getCurrentState: state, historyWindowStartOffset: 40, setupGeneration: 1,
    isSessionRuntimeOwner: () => true, ensureModelMetadataReady: async () => {},
    buildSendOptions: async () => ({}), applyOriginalReplaySkillState: (_, options) => options,
    applyRuntimeModelSelection: async () => ({ modelId: 'first', effectiveModelId: 'first' }),
  };
  state().setRetryAllVariantsCallback((message, ids) => executeRetryAllVariants(host as TauriAdapterHost, message, ids));
  const error = JSON.stringify({ code: 'DATABASE_ERROR', message: 'late refusal' });
  vi.mocked(invoke).mockImplementationOnce(async () => {
    for (const variantId of ['first', 'last']) {
      const blockId = 'new-' + variantId;
      state().handleVariantStart({ type: 'variant_start', messageId: id, variantId, modelId: variantId });
      state().createBlockWithId(id, 'content', blockId);
      state().addBlockToVariant(id, variantId, blockId);
      state().updateBlockContent(blockId, 'answer ' + variantId + ' [知识库-1]');
      state().handleVariantEnd({ type: 'variant_end', messageId: id, variantId, status: 'success' });
    }
    throw error;
  }).mockResolvedValueOnce({ messages: [{
    id, sessionId, role: 'assistant', activeVariantId: 'first', variants: [
      { id: 'first', status: 'success', blockIds: ['new-first'] },
      { id: 'last', status: 'error', blockIds: [] },
    ],
  }] });
  await act(async () => {
    await expect(state().retryAllVariants(id)).rejects.toBe(error);
  });
  expect(invoke).toHaveBeenCalledWith('chat_v2_load_messages_page', { sessionId, offset: 40, limit: 1 });
  expect(state().getActiveVariant(id)?.id).toBe('first');
  expect(screen.getByText('保存失败')).toBeVisible();
  expect(screen.getByText(/answer last/)).toBeVisible();
  expect(screen.getByRole('button', { name: /复制.*last/ })).toBeEnabled();
  expect(screen.getByRole('button', { name: /重试.*last/ })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /重试.*first/ })).toBeNull();
  expect(screen.getAllByTestId('btn-toggle-source-panel')).toHaveLength(1);
  expect(document.querySelectorAll('[data-citation-anchor] button')).toHaveLength(2);
});

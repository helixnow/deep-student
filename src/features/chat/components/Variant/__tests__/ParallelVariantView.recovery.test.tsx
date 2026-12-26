import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { createChatStore } from '../../../core/store/createChatStore';
import { clearVariantDebounceTimersForSession } from '../../../core/store/variantActions';
import type { Block } from '../../../core/types/block';
import type { LoadSessionResponseType } from '../../../core/types/store';
import '../../../plugins/blocks/content';
import { MessageItem } from '../../MessageItem';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('../../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));

const sessionId = 'sess_synced_variants';
const messageId = 'msg_synced_reply';
const partial = '尚未写完 ' + 'long-unbroken-text'.repeat(16);
const button = (name: string | RegExp) => screen.getByRole('button', { name });

function history(status: 'pending' | 'streaming' | 'cancelled'): LoadSessionResponseType {
  const hasText = status !== 'pending';
  return {
    session: { id: sessionId, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [{
      id: messageId, sessionId, role: 'assistant', timestamp: 10, activeVariantId: 'b',
      blockIds: hasText ? ['first', 'partial'] : ['first'],
      variants: [
        { id: 'a', modelId: 'Alpha', status: 'success', createdAt: 1, blockIds: ['first'] },
        { id: 'b', modelId: 'Beta', status, createdAt: 2, blockIds: hasText ? ['partial'] : [] },
        { id: 'c', modelId: 'Gamma', status: 'error', createdAt: 3, blockIds: [], error: 'offline' },
      ],
    }],
    blocks: [
      { id: 'first', type: 'content', status: 'success', messageId, content: 'finished' },
      ...(hasText ? [{
        id: 'partial', type: 'content', status: status === 'streaming' ? 'running' : 'success',
        messageId, content: partial,
      }] : []),
    ],
  };
}

function open(status: 'pending' | 'streaming', width: number, paged = false) {
  const store = createChatStore(sessionId);
  const data = history(status);
  if (paged) {
    store.getState().restoreFromBackend({ session: data.session, messages: [], blocks: [] });
    store.getState().prependHistoryFromBackend(data);
  } else {
    store.getState().restoreFromBackend(data);
  }
  render(
    <ContainerSizeProvider width={width}>
      <MessageItem store={store} messageId={messageId} isLatest={!paged} />
    </ContainerSizeProvider>,
  );
  return store;
}

afterEach(() => {
  clearVariantDebounceTimersForSession(sessionId);
  vi.clearAllMocks();
});

describe('parallel history without a local stream', () => {
  it.each([
    [360, 'pending', false],
    [430, 'streaming', true],
    [844, 'pending', true],
    [1024, 'streaming', false],
  ] as const)('shows no false retry, stop or busy state at %ipx (%s, paged=%s)', async (width, status, paged) => {
    const user = userEvent.setup();
    const store = open(status, width, paged);
    expect(store.getState().getVariants(messageId)[1]?.status).toBe(status);
    expect(store.getState().sessionStatus).toBe('idle');
    expect(screen.getByText(/无法确认/)).toBeVisible();
    expect(screen.queryByText(/已停止生成|已取消|生成中\.\.\.|等待中\.\.\./)).toBeNull();
    expect(screen.queryByRole('button', { name: /取消.*Beta|重试.*Beta|删除.*Alpha/ })).toBeNull();
    expect(button(/重试.*Gamma/)).toBeDisabled();
    expect(button('全部重试')).toBeDisabled();
    if (width >= 768) {
      expect(button('删除')).toBeDisabled();
      expect(button('从此处分支')).toBeEnabled();
    }
    if (status === 'streaming') {
      expect(screen.getByText(partial)).toBeVisible();
      await user.click(button(/复制.*Beta/));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(partial));
    }
  });

  it('persists keyboard selection on a history page without waiting for a local end event', async () => {
    const user = userEvent.setup();
    const store = open('pending', 844, true);
    const save = vi.fn(async () => {});
    store.getState().setSwitchVariantCallback(save);
    const alpha = button('切换到 Alpha');
    alpha.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(save).toHaveBeenCalledWith(messageId, 'a'));
    expect(alpha).toHaveFocus();
    expect(alpha).toHaveAttribute('aria-pressed', 'true');
    expect(store.getState().getVariants(messageId)[1]?.status).toBe('pending');
  });

  it('blocks a sibling retry and a batch until a terminal snapshot restores the controls', async () => {
    const user = userEvent.setup();
    const store = open('pending', 360, true);
    const retry = vi.fn(async () => {});
    const batch = vi.fn(async () => {});
    store.getState().setRetryVariantCallback(retry);
    store.getState().setRetryAllVariantsCallback(batch);
    await act(async () => {
      await store.getState().retryVariant(messageId, 'c');
      await store.getState().retryAllVariants(messageId);
    });
    expect(retry).not.toHaveBeenCalled();
    expect(batch).not.toHaveBeenCalled();
    expect(store.getState().sessionStatus).toBe('idle');
    act(() => store.getState().restoreFromBackend(history('cancelled')));
    expect(screen.queryByText(/无法确认/)).toBeNull();
    expect(button('全部重试')).toBeEnabled();
    await user.click(button(/重试.*Beta/));
    expect(retry).toHaveBeenCalledWith(messageId, 'b', undefined);
  });
});

describe('parallel tool progress', () => {
  function cards(ids: string[], blocks: Block[], streaming: boolean) {
    const store = createChatStore(sessionId);
    store.setState({
      sessionStatus: streaming ? 'streaming' : 'idle',
      currentStreamingMessageId: streaming ? messageId : null,
      streamingVariantIds: new Set(streaming ? ['b'] : []),
      messageOrder: [messageId],
      messageMap: new Map([[messageId, {
        id: messageId, role: 'assistant', timestamp: 1, activeVariantId: 'a', blockIds: ['first', ...ids],
        variants: [
          { id: 'a', modelId: 'Alpha', status: 'success', createdAt: 1, blockIds: ['first'] },
          { id: 'b', modelId: 'Beta', status: streaming ? 'streaming' : 'success', createdAt: 2, blockIds: ids },
        ],
      }]]),
      blocks: new Map<string, Block>([
        ['first', { id: 'first', messageId, type: 'content', status: 'success', content: 'finished' }],
        ...blocks.map(block => [block.id, block] as const),
      ]),
    });
    render(
      <ContainerSizeProvider width={360}>
        <MessageItem store={store} messageId={messageId} isLatest />
      </ContainerSizeProvider>,
    );
    return { store, card: within(screen.getByRole('group', { name: '2 · Beta' })) };
  }

  it('mounts a late tool on its inactive card and follows the real progress without switching answers', () => {
    const { store, card } = cards(['late'], [], true);
    expect(card.getByRole('status')).toHaveTextContent('正在思考');
    const tool: Block = {
      id: 'late', messageId, type: 'mcp_tool', toolName: 'builtin-chatanki_start',
      toolInput: { deckName: '概率复习' }, status: 'running', content: '',
    };
    act(() => store.setState(state => ({
      blocks: new Map(state.blocks).set(tool.id, tool),
      activeBlockIds: new Set([tool.id]),
    })));
    const trigger = card.getByRole('button', { name: /制作闪卡/ });
    expect(trigger).toHaveTextContent('进行中');
    expect(card.queryByText('正在思考')).toBeNull();
    expect(card.queryByText(/概率复习/)).toBeNull();
    act(() => store.getState().updateBlock(tool.id, { status: 'error', error: '模板不可用' }));
    expect(card.getByText(/模板不可用/)).toBeVisible();
    expect(card.queryByText('进行中')).toBeNull();
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('a');
  });

  it('keeps the final tool limit reachable through an empty tail until text actually arrives', () => {
    const { store, card } = cards(['limit', 'tail'], [
      { id: 'limit', messageId, type: 'tool_limit', status: 'success', content: '' },
      { id: 'tail', messageId, type: 'content', status: 'success', content: '  ' },
    ], false);
    expect(card.getByRole('button', { name: '继续执行' })).toBeEnabled();
    act(() => store.getState().updateBlock('tail', { content: '补充答案' }));
    expect(card.getByText('补充答案')).toBeVisible();
    expect(card.queryByRole('button', { name: '继续执行' })).toBeNull();
  });
});

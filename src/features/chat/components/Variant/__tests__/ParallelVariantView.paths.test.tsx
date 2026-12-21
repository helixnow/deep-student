import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { createChatStore } from '../../../core/store/createChatStore';
import { useVariantUI } from '../../../hooks/useVariantUI';
import { resolveSingleVariantDisplayMeta } from '../../message/variantMetaResolver';
import { ParallelVariantView } from '../ParallelVariantView';
import type { Variant } from '../../../core/types/message';
import type { Block } from '../../../core/types/block';

vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));
vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('../../ActivityTimeline', () => ({ isTimelineBlockType: () => false }));
vi.mock('../../panels', () => ({ hasSourcesInBlocks: () => false }));
vi.mock('../../../hooks/useAvailableModels', () => ({ getCachedModels: () => [] }));
const copy = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/utils/clipboardUtils', () => ({ copyTextToClipboard: copy }));

const text = '中文 English ' + 'very-long-word'.repeat(20);
const messageId = 'msg_cards';
function seed() {
  const store = createChatStore('sess_cards');
  const variants: Variant[] = [
    { id: 'a', modelId: 'Alpha', createdAt: 1, blockIds: ['one'], status: 'success' },
    { id: 'b', modelId: 'Beta', createdAt: 2, blockIds: ['two'], status: 'error', error: 'failed after partial content' },
    { id: 'c', modelId: 'Gamma', createdAt: 3, blockIds: [], status: 'cancelled' },
  ];
  const blocks: Block[] = [
    { id: 'one', messageId, type: 'content', content: 'First reply', status: 'success' },
    { id: 'two', messageId, type: 'content', content: text, status: 'error' },
  ];
  store.setState({
    blocks: new Map(blocks.map(b => [b.id, b])),
    messageMap: new Map([[messageId, {
      id: messageId, role: 'assistant', blockIds: ['one', 'two'], timestamp: 1, variants, activeVariantId: 'a',
    }]]),
    messageOrder: [messageId],
  });
  return store;
}

function Cards({ store, width = 360 }: { store: ReturnType<typeof seed>; width?: number }) {
  const ui = useVariantUI({ store, messageId });
  return (
    <ContainerSizeProvider width={width}>
      <ParallelVariantView
        store={store}
        messageId={messageId}
        variants={ui.variants}
        activeVariantId={ui.activeVariantId}
        onSwitchVariant={ui.switchVariant}
        onCancelVariant={ui.cancelVariant}
        onDeleteVariant={ui.deleteVariant}
        onRetryVariant={ui.retryVariant}
        isLocked={ui.streamingCount > 0}
      />
    </ContainerSizeProvider>
  );
}

describe('parallel card browsing and response history', () => {
  it('shows partial text alongside the failure, scopes copying, and never copies an empty cancellation', async () => {
    const store = seed();
    render(<Cards store={store} />);
    expect(screen.getByText(text)).toBeVisible();
    expect(screen.getByText('failed after partial content')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /复制.*Beta/ }));
    await waitFor(() => expect(copy).toHaveBeenCalledWith(text));
    expect(screen.getByRole('button', { name: /复制.*Gamma/ })).toBeDisabled();
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('a');
  });

  it('can browse past a failed answer on a narrow screen without trying to activate it', () => {
    const store = seed();
    const select = vi.spyOn(store.getState(), 'switchVariant');
    render(<Cards store={store} width={430} />);
    const next = screen.getByRole('button', { name: '下一个变体' });
    fireEvent.click(next);
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(next);
    expect(select).toHaveBeenCalledWith(messageId, 'c');
    expect(next).toBeDisabled();
    expect(store.getState().getActiveVariant(messageId)?.id).toBe('c');
  });

  it('keeps focus on an independently named model control and requires a fresh confirmation after blur', async () => {
    const user = userEvent.setup();
    const store = seed();
    const remove = vi.fn(async () => ({ variantDeleted: true }));
    store.getState().setDeleteVariantCallback(remove);
    render(<Cards store={store} width={960} />);
    const button = screen.getByRole('button', { name: '切换到 Gamma' });
    button.focus();
    await user.keyboard('{Enter}');
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute('aria-pressed', 'true');
    const action = screen.getByRole('button', { name: /删除.*Gamma/ });
    await user.click(action);
    expect(remove).not.toHaveBeenCalled();
    expect(action).toHaveAccessibleName(/确认删除.*Gamma/);
    await user.tab();
    await user.click(action);
    expect(remove).not.toHaveBeenCalled();
    await user.click(action);
    expect(remove).toHaveBeenCalledWith(messageId, 'c');
  });

  it('keeps scoped Stop accessible for the duration of an awaited retry and disables competing actions', async () => {
    const store = seed();
    let finish!: () => void;
    const cancel = vi.fn(async () => {});
    store.getState().setCancelVariantCallback(cancel);
    store.getState().setRetryVariantCallback(async () => {
      store.getState().handleVariantStart({ type: 'variant_start', messageId, variantId: 'b', modelId: 'Beta' });
      await new Promise<void>(resolve => { finish = resolve; });
    });
    render(<Cards store={store} width={740} />);
    fireEvent.click(screen.getByRole('button', { name: /重试.*Beta/ }));
    const stop = screen.getByRole('button', { name: /取消.*Beta/ });
    expect(stop).toBeEnabled();
    expect(screen.getByRole('button', { name: /重试.*Gamma/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /删除.*Beta/ })).toBeNull();
    fireEvent.click(stop);
    await waitFor(() => expect(cancel).toHaveBeenCalledWith('b'));
    await act(async () => { finish(); });
    expect(store.getState().getVariants(messageId)[1]?.status).toBe('cancelled');
  });

  it('uses a single recoverable version for content, index, model and usage after a legacy reload', () => {
    const store = seed();
    const original = store.getState().getMessage(messageId)!;
    const versions = original.variants!.map(v => ({ ...v, meta: { versioned: true } }));
    versions[2] = { ...versions[2], blockIds: ['two'] };
    store.setState({ messageMap: new Map([[messageId, {
      ...original, activeVariantId: 'missing', variants: versions,
      _meta: { usage: { source: 'api', promptTokens: 3, completionTokens: 4, totalTokens: 7 } },
    }]]) });
    const { result } = renderHook(() => useVariantUI({ store, messageId }));
    expect(result.current.isVersioned).toBe(true);
    expect(result.current.isMultiVariant).toBe(false);
    expect(result.current.activeVersionIndex).toBe(2);
    expect(result.current.activeVariantId).toBe('c');
    expect(result.current.displayBlockIds).toEqual(['two']);
    expect(resolveSingleVariantDisplayMeta(result.current.message, versions)).toEqual({
      resolvedModelId: 'Gamma', resolvedUsage: undefined,
    });
    act(() => result.current.switchToPrevVersion());
    expect(result.current.activeVersionIndex).toBe(0);
    expect(result.current.displayBlockIds).toEqual(['one']);
  });
});

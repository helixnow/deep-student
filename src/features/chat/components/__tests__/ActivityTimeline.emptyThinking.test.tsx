import React from 'react';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerSizeProvider } from '@/hooks/useBreakpoint';
import { autoSave, streamingBlockSaver } from '../../core/middleware/autoSave';
import { chunkBuffer } from '../../core/middleware/chunkBuffer';
import { handleBackendEventWithSequence, resetBridgeState, type BackendEvent } from '../../core/middleware/eventBridge';
import { createChatStore } from '../../core/store/createChatStore';
import { clearAllVariantDebounceTimers } from '../../core/store/variantActions';
import type { Block } from '../../core/types/block';
import { useBlocksSegmentMeta } from '../../hooks/useChatStore';
import '../../plugins/blocks/content';
import '../../plugins/events/content';
import '../../plugins/events/thinking';
import { ActivityTimeline, ActivityTimelineWithStore } from '../ActivityTimeline';
import { MessageItem } from '../MessageItem';

vi.mock('@/components/ui/ProviderIcon', () => ({ ProviderIcon: () => null }));
vi.mock('../message/MemoryKernelAttributionPill', () => ({ MemoryKernelAttributionPill: () => null }));

const sessionId = 'session-thinking';
const messageId = 'reply';
const thinking: Block = { id: 'thought', type: 'thinking', messageId, status: 'success' };

function conversation() {
  const store = createChatStore(sessionId);
  let sequenceId = 0;
  const emit = (...events: BackendEvent[]) => act(() => {
    for (const event of events) {
      handleBackendEventWithSequence(store.getState(), { messageId, sequenceId: sequenceId++, ...event });
    }
  });
  const show = (width = 1024) => render(
    <ContainerSizeProvider width={width}>
      <MessageItem store={store} messageId={messageId} isLatest />
    </ContainerSizeProvider>,
  );
  return { store, state: store.getState, emit, show };
}

afterEach(() => {
  chunkBuffer.flushAndCleanupSession(sessionId);
  autoSave.cleanup(sessionId);
  streamingBlockSaver.cleanup(sessionId);
  resetBridgeState(sessionId);
  clearAllVariantDebounceTimers();
  vi.unstubAllGlobals();
});

describe('empty thinking in the activity timeline', () => {
  it('keeps the answer and the original version when a retry returns only whitespace for reasoning', async () => {
    const { state, emit, show } = conversation();
    await state().sendMessageWithIds('question', [], 'user', messageId);
    state().createBlockWithId(messageId, 'thinking', 'original');
    state().updateBlockContent('original', 'original reasoning');
    state().createBlockWithId(messageId, 'content', 'first');
    state().updateBlockContent('first', 'original answer');
    state().completeStream('success');
    state().setRetryCallback(async () => ({ success: true, messageId, newVariantId: 'retry' }));
    await state().retryMessage(messageId);
    show();

    const thought = { type: 'thinking', blockId: 'thought' };
    const answer = { type: 'content', blockId: 'answer' };
    emit({ ...thought, phase: 'start' }, { ...thought, phase: 'chunk', chunk: ' \n\t' });
    expect(screen.getByRole('button', { name: /正在思考/ })).toBeInTheDocument();
    emit({ ...thought, phase: 'end', result: null }, { ...answer, phase: 'start' });
    expect(screen.queryByTestId('activity-timeline')).toBeNull();
    expect(screen.getByRole('status', { name: '正在思考' })).toBeInTheDocument();

    emit(
      { ...answer, phase: 'chunk', chunk: 'second' },
      { ...answer, phase: 'end', result: { content: 'second answer' } },
    );
    act(() => state().completeStream('success'));
    expect(screen.getByText('second answer')).toBeInTheDocument();
    expect(screen.queryByTestId('activity-timeline')).toBeNull();
    expect(state().blocks.get('thought')).toMatchObject({ content: ' \n\t', status: 'success' });
    await act(() => state().switchVariant(messageId, 'var_v1_reply'));
    fireEvent.click(screen.getByRole('button', { name: /已用时/ }));
    expect(screen.getByText('original reasoning')).toBeInTheDocument();
    expect(screen.getByText('original answer')).toBeInTheDocument();
    await act(() => state().switchVariant(messageId, 'retry'));
    expect(screen.getByText('second answer')).toBeInTheDocument();
    expect(screen.queryByTestId('activity-timeline')).toBeNull();
  });

  it('shows progress from start without opening an empty detail region', () => {
    const { emit, show } = conversation();
    const thought = { type: 'thinking', blockId: 'thought' };
    emit({ ...thought, phase: 'start' });
    show();
    const button = screen.getByRole('button', { name: /正在思考/ });
    emit({ ...thought, phase: 'chunk', chunk: '  ' });
    expect(screen.getByRole('button', { name: /正在思考/ })).toBe(button);
    expect(screen.queryByRole('region', { name: '推理详情' })).toBeNull();
    emit({ ...thought, phase: 'chunk', chunk: 'reasoning' }, { ...thought, phase: 'end' });
    expect(screen.getByRole('button', { name: /已用时/ })).toBe(button);
    fireEvent.click(button);
    expect(screen.getByText('reasoning')).toBeInTheDocument();
  });

  it.each(['desktop', 'narrow'])('enables disclosure only after visible reasoning arrives on %s screens', async viewport => {
    const narrow = viewport === 'narrow';
    const matchMedia = window.matchMedia.bind(window);
    vi.stubGlobal('matchMedia', (query: string) => ({
      ...matchMedia(query), matches: narrow && query.includes('max-width'),
    }));
    const user = userEvent.setup();
    const { emit, show } = conversation();
    const thought = { type: 'thinking', blockId: 'thought' };
    emit({ ...thought, phase: 'start' });
    show(narrow ? 360 : 1024);
    const button = screen.getByRole('button', { name: /正在思考/ });
    const expectPlaceholder = () => {
      expect(screen.getByRole('button', { name: /正在思考/ })).toBe(button);
      expect(button).toBeDisabled();
      button.focus();
      expect(button).not.toHaveFocus();
      fireEvent.click(button);
      expect(button).not.toHaveAttribute('aria-expanded');
      expect(button).not.toHaveAttribute('aria-controls');
      expect(button.parentElement).not.toHaveClass('thinking-summary-row--pinned');
      expect(screen.queryByRole('region', { name: '推理详情' })).toBeNull();
    };
    expectPlaceholder();
    emit({ ...thought, phase: 'chunk', chunk: ' \n\t' });
    expectPlaceholder();

    emit({ ...thought, phase: 'chunk', chunk: 'first paragraph' });
    act(() => { chunkBuffer.flushSession(sessionId); });
    expect(screen.getByRole('button', { name: /正在思考/ })).toBe(button);
    expect(button).toBeEnabled();
    expect(button).toHaveAttribute('aria-expanded', String(!narrow));
    button.focus();
    if (narrow) {
      expect(button).not.toHaveAttribute('aria-controls');
      expect(screen.queryByText('first paragraph')).toBeNull();
      await user.keyboard('{Enter}');
    }
    const region = screen.getByRole('region', { name: '推理详情' });
    expect(region).toHaveTextContent('first paragraph');
    expect(button).toHaveAttribute('aria-controls', region.id);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard(' ');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls');
    expect(button).toHaveFocus();
  });

  it('restores a pending placeholder after a refused stop and retains text on cancellation', async () => {
    const { state, emit, show } = conversation();
    emit({ type: 'thinking', blockId: 'thought', phase: 'start' });
    show();
    let refuse!: () => void;
    state().setAbortCallback(() => new Promise<false>(resolve => { refuse = () => resolve(false); }));
    let stop!: Promise<void>;
    act(() => { stop = state().abortStream(); });
    expect(screen.queryByTestId('activity-timeline')).toBeNull();
    expect(screen.getByRole('status', { name: '正在停止...' })).toBeInTheDocument();
    await act(async () => { refuse(); await stop; });
    expect(screen.getByRole('button', { name: /正在思考/ })).toBeInTheDocument();

    emit({ type: 'thinking', blockId: 'thought', phase: 'chunk', chunk: 'still useful' });
    state().setAbortCallback(null);
    await act(() => state().abortStream());
    expect(screen.getByRole('button', { name: '已停止思考' })).toBeInTheDocument();
    expect(screen.getByText('still useful')).toBeInTheDocument();
  });

  it('keeps the segment subscription stable while visible reasoning grows', () => {
    const { store, state } = conversation();
    state().createBlockWithId(messageId, 'thinking', 'thought');
    state().updateBlockContent('thought', 'first');
    const { result } = renderHook(() => useBlocksSegmentMeta(store, ['thought']));
    const initial = result.current;
    act(() => state().updateBlockContent('thought', ' next'));
    expect(result.current).toBe(initial);
    act(() => { state().createBlockWithId(messageId, 'content', 'answer'); });
    expect(result.current).toBe(initial);
  });

  it('keeps parallel reasoning isolated when another variant ends without a chunk', () => {
    const { emit, show } = conversation();
    const left = { type: 'thinking', variantId: 'a', blockId: 'left' };
    const right = { type: 'thinking', variantId: 'b', blockId: 'right' };
    emit(
      { type: 'variant_start', phase: 'start', variantId: 'a', modelId: 'Alpha' },
      { type: 'variant_start', phase: 'start', variantId: 'b', modelId: 'Beta' },
      { ...left, phase: 'start' }, { ...right, phase: 'start' },
      { ...right, phase: 'chunk', chunk: 'kept' },
      { ...right, phase: 'chunk', chunk: ' reasoning' },
      { ...left, phase: 'end' },
      { type: 'variant_end', phase: 'end', variantId: 'a', status: 'success' },
    );
    show(360);
    expect(screen.getByText('空消息')).toBeInTheDocument();
    expect(screen.getAllByTestId('activity-timeline')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /正在思考/ })).toBeInTheDocument();
    emit({ ...right, phase: 'end' }, { type: 'variant_end', phase: 'end', variantId: 'b', status: 'success' });
    fireEvent.click(screen.getByRole('button', { name: /已用时/ }));
    expect(screen.getByText('kept reasoning')).toBeInTheDocument();
  });

  it('omits empty historical, failed and stopped rows without hiding text or the last tool action', () => {
    const blanks: Block[] = [
      thinking,
      { ...thinking, id: 'blank', content: '\n\u3000' },
      { ...thinking, id: 'error', status: 'error', error: 'interrupted' },
      { ...thinking, id: 'stopped', aborted: true, content: '' },
      { ...thinking, id: 'restored', status: 'running' },
    ];
    const { rerender } = render(<ActivityTimeline blocks={blanks} />);
    expect(screen.queryByTestId('activity-timeline')).toBeNull();
    const kept = { ...thinking, id: 'text', content: 'kept', startedAt: 1000, endedAt: 3000 };
    const limit = { ...thinking, id: 'limit', type: 'tool_limit' };
    rerender(<ActivityTimeline blocks={[kept, limit, ...blanks]} onContinue={vi.fn()} />);
    expect(screen.getByRole('button', { name: '已用时 2 秒' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '继续执行' })).toBeInTheDocument();
  });

  it('does not count a blank thought toward the live window for a pending question', () => {
    const steps = Array.from({ length: 6 }, (_, index) => ({ ...thinking, id: String(index), content: 'step' }));
    const question: Block = { ...thinking, id: 'question', type: 'ask_user', status: 'running', content: 'choose' };
    render(<ActivityTimeline blocks={[...steps, thinking, question]} isStreaming />);
    expect(screen.queryByText('choose')).toBeNull();
    expect(screen.queryByTestId('activity-window-expand-all')).toBeNull();
    expect(screen.getAllByRole('button', { name: /已用时/ })).toHaveLength(steps.length);
  });

  it('does not revive an inactive placeholder when a sibling is streaming', () => {
    const { store } = conversation();
    const restored: Block = { ...thinking, status: 'pending' };
    const live: Block = { ...thinking, id: 'live', status: 'running' };
    store.setState({
      blocks: new Map([[restored.id, restored], [live.id, live]]),
      activeBlockIds: new Set([live.id]),
    });
    render(<ActivityTimelineWithStore store={store} blockIds={[restored.id, live.id]} />);
    expect(screen.getAllByRole('button', { name: /正在思考|已用时|已思考/ })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /正在思考/ })).toBeInTheDocument();
  });

  it('preserves the tool control when an empty leading placeholder settles', () => {
    const { state, show } = conversation();
    state().createBlockWithId(messageId, 'thinking', 'thought');
    state().createBlockWithId(messageId, 'mcp_tool', 'tool');
    state().updateBlock('tool', { toolName: 'builtin-chatanki_list_templates', toolInput: { limit: 2 } });
    state().updateBlockStatus('tool', 'success');
    show();
    const tool = screen.getByRole('button', { name: /模板/ });
    fireEvent.click(tool);
    expect(tool).toHaveAttribute('aria-expanded', 'true');
    act(() => state().updateBlockStatus('thought', 'success'));
    expect(screen.getByRole('button', { name: /模板/ })).toBe(tool);
    expect(tool).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByRole('button', { name: /正在思考|已用时|已思考/ })).toBeNull();
  });
});

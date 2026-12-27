import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { MessageItem } from '../MessageItem';
import { createChatStore } from '../../core/store/createChatStore';
import type { Block } from '../../core/types/block';
import type { Message } from '../../core/types/message';

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('../BlockRenderer', () => ({
  BlockRendererWithStore: ({ store, blockId }: { store: any; blockId: string }) => {
    const block = store.getState().blocks.get(blockId);
    if (!block) return null;
    return <div data-testid={`block-${blockId}`}>{block.content}</div>;
  },
}));

vi.mock('../ActivityTimeline', async () => {
  const actual = await vi.importActual<typeof import('../ActivityTimeline')>('../ActivityTimeline');
  return {
    ...actual,
    ActivityTimelineWithStore: ({ blockIds }: { blockIds: string[] }) => (
      <div data-testid={`timeline-${blockIds.join(',')}`} />
    ),
  };
});

vi.mock('../ThinkingIndicator', () => ({
  ThinkingIndicator: () => <div data-testid="thinking-indicator">thinking</div>,
}));

vi.mock('../ui/ThreadContentShell', () => ({
  ThreadContentShell: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock('../panels/SourcePanelV2', () => ({
  SourcePanelV2: () => null,
  hasSourcesInBlocks: () => false,
}));

vi.mock('../Variant', () => ({
  ParallelVariantView: () => null,
}));

vi.mock('../ContextRefsDisplay', () => ({
  ContextRefsDisplay: () => null,
  hasContextRefs: () => false,
  CONTEXT_REFS_VISIBLE_COUNT: 8,
}));

vi.mock('../message', async () => {
  const actual = await vi.importActual<typeof import('../message')>('../message');
  return {
    ...actual,
    MemoryKernelAttributionPill: () => null,
    MessageActions: () => <div data-testid="mock-message-actions" />,
  };
});

vi.mock('../message/SkillAttributionPill', () => ({
  SkillAttributionPill: () => null,
}));

describe('MessageItem mid-stream interruption banner and in-place continue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows interruption banner and triggers continueMessage on partial output with terminalError', async () => {
    const store = createChatStore('sess_mid_cut');
    const continueCallback = vi.fn().mockResolvedValue(undefined);
    const msg: Message = {
      id: 'msg_cut',
      role: 'assistant',
      blockIds: ['blk_partial'],
      timestamp: 1000,
      _meta: { modelId: 'gpt-5', terminalError: 'upstream TCP connection reset' },
    };
    const blk: Block = {
      id: 'blk_partial',
      messageId: 'msg_cut',
      type: 'content',
      status: 'error',
      error: 'upstream TCP connection reset',
      content: 'The proof proceeds in three steps.',
    };

    store.setState({
      sessionStatus: 'idle',
      messageOrder: ['msg_cut'],
      messageMap: new Map([['msg_cut', msg]]),
      blocks: new Map([['blk_partial', blk]]),
      _continueMessageCallback: continueCallback,
    } as never);

    render(
      <MessageItem
        store={store as unknown as React.ComponentProps<typeof MessageItem>['store']}
        messageId="msg_cut"
        isLatest
      />,
    );

    const banner = screen.getByTestId('chat-truncated-banner');
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveAttribute('role', 'alert');
    expect(banner.textContent).toContain('连接中途中断');

    const continueBtn = screen.getByTestId('chat-continue-generation');
    fireEvent.click(continueBtn);

    await waitFor(() => {
      expect(continueCallback).toHaveBeenCalledWith('msg_cut', undefined);
    });
  });

  it.each([true, false])('reports a rejected continuation only while it is current (stopped: %s)', async stopped => {
    const store = createChatStore('sess_continue');
    const state = store.getState();
    await state.sendMessageWithIds('question', [], 'question', 'answer');
    state.createBlockWithId('answer', 'content', 'partial');
    state.updateBlock('partial', { content: 'Partial answer', status: 'running' });
    state.completeStream('error', 'Interrupted');
    let reject!: (error: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    state.setContinueMessageCallback(() => pending);
    render(<MessageItem store={store} messageId="answer" isLatest />);
    fireEvent.click(screen.getByTestId('chat-continue-generation'));
    expect(store.getState().continuation?.phase).toBe('requested');
    if (stopped) {
      await act(async () => { await state.stopAndPauseQueue(); });
      expect(store.getState().lastStreamOutcome).toBe('cancelled');
    }
    await act(async () => { reject(new Error('Continuation failed')); });
    expect(showGlobalNotification).toHaveBeenCalledTimes(stopped ? 0 : 1);
    if (!stopped) expect(showGlobalNotification).toHaveBeenCalledWith('error', 'Continuation failed', expect.any(String));
  });

  it('shows one reconnect status while an empty block receives its first text', () => {
    const store = createChatStore('sess_reconnect');
    const msg: Message = {
      id: 'reconnect', role: 'assistant', blockIds: ['body'], timestamp: 1,
      _meta: { streamReconnect: { retryAttempt: 1, retryMax: 3 } },
    };
    const body: Block = {
      id: 'body', messageId: msg.id, type: 'content', status: 'running', content: '  ',
    };
    store.setState({
      sessionStatus: 'streaming',
      currentStreamingMessageId: msg.id,
      messageMap: new Map([[msg.id, msg]]),
      blocks: new Map([[body.id, body]]),
    });
    render(<MessageItem store={store} messageId={msg.id} isLatest />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('正在重试 1/3');
    expect(screen.queryByTestId('thinking-indicator')).toBeNull();
    act(() => store.getState().updateBlock(body.id, { content: 'First text' }));
    expect(screen.getByText('First text')).toBeVisible();
    expect(screen.getByRole('status')).toBe(status);
    act(() => store.setState({ sessionStatus: 'idle', currentStreamingMessageId: null }));
    expect(screen.queryByText('正在重试 1/3')).toBeNull();
  });

  it('does not show interruption banner for a completed reply whose earlier tool call errored and recovered', () => {
    const store = createChatStore('sess_tool_recovered');
    const msg: Message = {
      id: 'msg_recovered',
      role: 'assistant',
      blockIds: ['blk_tool_err', 'blk_ok'],
      timestamp: 1000,
      _meta: { modelId: 'gpt-5' },
    };
    const toolBlock: Block = {
      id: 'blk_tool_err',
      messageId: 'msg_recovered',
      type: 'mcp_tool',
      status: 'error',
      toolName: 'builtin-web_search',
      error: 'timeout',
    };
    const contentBlock: Block = {
      id: 'blk_ok',
      messageId: 'msg_recovered',
      type: 'content',
      status: 'success',
      content: 'Completed answer after recovering from tool timeout.',
    };

    store.setState({
      sessionStatus: 'streaming',
      currentStreamingMessageId: msg.id,
      messageOrder: ['msg_recovered'],
      messageMap: new Map([['msg_recovered', msg]]),
      blocks: new Map([
        ['blk_tool_err', toolBlock],
        ['blk_ok', { ...contentBlock, status: 'running', content: '' }],
      ]),
    });

    render(
      <MessageItem
        store={store as unknown as React.ComponentProps<typeof MessageItem>['store']}
        messageId="msg_recovered"
        isLatest
      />,
    );

    expect(screen.getByTestId('timeline-blk_tool_err')).toBeInTheDocument();
    expect(screen.queryByText('timeout')).toBeNull();
    act(() => store.setState(state => ({
      sessionStatus: 'idle', currentStreamingMessageId: null,
      blocks: new Map(state.blocks).set(contentBlock.id, contentBlock),
    })));
    expect(screen.getByText(contentBlock.content!)).toBeVisible();
    expect(screen.getByTestId('chat-message-model-label')).toBeInTheDocument();
    expect(screen.queryByTitle('点击选择模型重试')).toBeNull();
    expect(screen.queryByTestId('chat-truncated-banner')).toBeNull();
    expect(screen.queryByTestId('chat-continue-generation')).toBeNull();
  });

  it('keeps zero-output failure rendering separate from the mid-stream interruption continue banner', () => {
    const store = createChatStore('sess_zero_fail');
    const msg: Message = {
      id: 'msg_zero',
      role: 'assistant',
      blockIds: ['blk_zero'],
      timestamp: 1000,
      _meta: { modelId: 'gpt-5', terminalError: 'HTTP 502 Bad Gateway' },
    };
    const blk: Block = {
      id: 'blk_zero',
      messageId: 'msg_zero',
      type: 'content',
      status: 'error',
      error: 'HTTP 502 Bad Gateway',
      content: '',
    };

    store.setState({
      sessionStatus: 'idle',
      messageOrder: ['msg_zero'],
      messageMap: new Map([['msg_zero', msg]]),
      blocks: new Map([['blk_zero', blk]]),
    });

    render(
      <MessageItem
        store={store as unknown as React.ComponentProps<typeof MessageItem>['store']}
        messageId="msg_zero"
        isLatest
      />,
    );

    expect(screen.getByText('HTTP 502 Bad Gateway')).toBeInTheDocument();
    expect(screen.queryByTestId('chat-truncated-banner')).toBeNull();
    expect(screen.queryByTestId('chat-continue-generation')).toBeNull();
  });
});

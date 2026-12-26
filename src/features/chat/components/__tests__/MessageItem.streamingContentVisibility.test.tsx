import React from 'react';
import { createStore, type StoreApi } from 'zustand';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from 'zustand';
import { MessageItem } from '../MessageItem';

const displayBlockIds = ['blk_thinking', 'blk_content'];

vi.mock('react-i18next', async () => {
  const actual = await vi.importActual<typeof import('react-i18next')>('react-i18next');
  return {
    ...actual,
    initReactI18next: {
      type: '3rdParty',
      init: () => undefined,
    },
    useTranslation: () => ({
      t: (_key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? _key,
      i18n: { resolvedLanguage: 'en', language: 'en' },
    }),
  };
});

vi.mock('@/hooks/useBreakpoint', () => ({
  useBreakpoint: () => ({ isSmallScreen: false }),
}));

vi.mock('@/features/chat/hooks/useVariantUI', () => ({
  useVariantUI: () => ({
    message: {
      id: 'msg_test',
      role: 'assistant',
      blockIds: displayBlockIds,
      timestamp: Date.now(),
      _meta: {},
      variants: [],
    },
    variants: [],
    activeVariant: undefined,
    activeVariantId: undefined,
    isMultiVariant: false,
    streamingCount: 0,
    displayBlockIds,
    sharedContext: undefined,
    getVariantBlocks: () => [],
    switchVariant: vi.fn(),
    cancelVariant: vi.fn(),
    retryVariant: vi.fn(),
    deleteVariant: vi.fn(),
    stopAllVariants: vi.fn(),
    retryAllVariants: vi.fn(),
    canSwitchTo: () => false,
    canRetry: () => false,
    canCancel: () => false,
    canDelete: () => false,
  }),
}));

vi.mock('../BlockRenderer', () => ({
  BlockRendererWithStore: ({
    store,
    blockId,
  }: {
    store: StoreApi<any>;
    blockId: string;
  }) => {
    const block = useStore(store, (state) => state.blocks.get(blockId));
    if (!block) return null;
    return <div data-testid={`block-${blockId}`}>{block.content}</div>;
  },
}));

vi.mock('../ui/ThreadContentShell', () => ({
  ThreadContentShell: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock('../message', () => ({
  MemoryKernelAttributionPill: () => null,
  MessageActions: () => <div data-testid="message-actions">message-actions</div>,
  MessageInlineEdit: () => null,
  MessageTouchActionBar: () => null,
  UserMessageBubble: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock('../Variant', () => ({
  ParallelVariantView: () => null,
}));

vi.mock('../ContextRefsDisplay', () => ({
  ContextRefsDisplay: () => null,
  hasContextRefs: () => false,
  CONTEXT_REFS_VISIBLE_COUNT: 8,
}));

vi.mock('../panels', () => ({
  SourcePanelV2: () => null,
  hasSourcesInBlocks: () => false,
}));

vi.mock('../TokenUsageDisplay', () => ({
  TokenUsageDisplay: () => null,
}));

vi.mock('../ActivityTimeline', () => ({
  ActivityTimelineWithStore: () => null,
  isTimelineBlockType: () => false,
}));

vi.mock('@/features/chat/hooks/useImagePreviewsFromRefs', () => ({
  useImagePreviewsFromRefs: () => ({ imagePreviews: [], isLoading: false }),
}));

vi.mock('@/features/chat/hooks/useFilePreviewsFromRefs', () => ({
  useFilePreviewsFromRefs: () => ({ filePreviews: [], isLoading: false }),
}));

vi.mock('@/features/chat/hooks/useTextSelection', () => ({
  useTextSelection: () => ({
    selectedText: '',
    selectionRect: null,
    contextBefore: '',
    contextAfter: '',
    clearSelection: vi.fn(),
  }),
}));

vi.mock('../SelectionToolbar', () => ({
  SelectionToolbar: ({ onTranslate }: { onTranslate: (text: string) => void }) =>
    <button onClick={() => onTranslate('原文')}>打开译文</button>,
}));

vi.mock('../TranslationPopover', () => ({
  TranslationPopover: ({ isVisible, onAddToInput }: { isVisible: boolean; onAddToInput?: (text: string) => void }) =>
    isVisible && onAddToInput ? <button onClick={() => onAddToInput('译文')}>添加译文</button> : null,
}));

vi.mock('../ExplainPopover', () => ({
  ExplainPopover: () => null,
}));

vi.mock('@/components/shared/AiContentLabel', () => ({
  AiContentLabel: () => null,
}));

vi.mock('@/components/ui/PulseDot', () => ({
  PulseDot: () => null,
}));

vi.mock('@/components/ui/DsButton', () => ({
  DsButton: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock('@/features/chat/debug/chatV2Logger', () => ({
  logChatV2: vi.fn(),
}));

vi.mock('@/features/chat/debug/exportSessionDebug', () => ({
  copyDebugInfoToClipboard: vi.fn(),
}));

vi.mock('@/features/chat/hooks/useDevShowRawRequest', () => ({
  useDevShowRawRequest: () => false,
  useCopyFilterConfig: () => ({ images: 'remove', tools: 'remove', messages: 'summary', thinking: 'remove', messageTruncateLength: 200 }),
}));

vi.mock('@/features/chat/utils/contextRefPreview', () => ({
  dispatchContextRefPreview: vi.fn(),
}));

vi.mock('@/dstu/adapters/notesDstuAdapter', () => ({
  notesDstuAdapter: { createNote: vi.fn() },
}));

vi.mock('@/utils/fileManager', () => ({
  fileManager: { saveTextFile: vi.fn() },
}));

vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: vi.fn(),
}));

vi.mock('./message/variantMetaResolver', () => ({
  resolveSingleVariantDisplayMeta: () => ({ resolvedUsage: undefined, resolvedModelId: undefined }),
}));

vi.mock('@/utils/formatUtils', () => ({
  getModelDisplayName: () => '',
  formatMessageTime: () => '17:21',
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: vi.fn(),
}));

vi.mock('@/utils/errorUtils', () => ({
  getErrorMessage: (error: unknown) => String(error),
}));

vi.mock('@/features/chat/debug/sessionSwitchPerf', () => ({
  sessionSwitchPerf: {
    mark: vi.fn(),
  },
}));

interface TestBlock {
  id: string;
  type: 'thinking' | 'content';
  content: string;
  status: 'success' | 'running' | 'pending' | 'error';
  error?: string;
  messageId: string;
}

interface TestState {
  sessionStatus: 'idle' | 'streaming' | 'sending' | 'aborting';
  activeBlockIds: Set<string>;
  blocks: Map<string, TestBlock>;
}

function createMessageItemStore() {
  return createStore<TestState>(() => ({
    sessionStatus: 'idle',
    activeBlockIds: new Set(),
    blocks: new Map<string, TestBlock>([
      [
        'blk_thinking',
        {
          id: 'blk_thinking',
          type: 'thinking',
          content: 'thinking text',
          status: 'success',
          messageId: 'msg_test',
        },
      ],
      [
        'blk_content',
        {
          id: 'blk_content',
          type: 'content',
          content: '',
          status: 'success',
          messageId: 'msg_test',
        },
      ],
    ]),
  }));
}

describe('MessageItem streaming content visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps one wait through missing, pending and whitespace blocks until the first visible token', () => {
    const store = createMessageItemStore();
    const body = { ...store.getState().blocks.get('blk_content')!, status: 'pending' as const };
    store.setState({ sessionStatus: 'streaming', blocks: new Map() });
    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} isLatest />);

    const waiting = screen.getByRole('status', { name: 'messageList.waitingLabel' });
    act(() => store.setState({ blocks: new Map([[body.id, body]]) }));
    expect(screen.getByRole('status', { name: 'messageList.waitingLabel' })).toBe(waiting);
    const write = (content: string) => act(() => store.setState({
      blocks: new Map([[body.id, { ...body, content, status: 'running' }]]),
    }));
    write('  \n');
    expect(screen.getByRole('status', { name: 'messageList.waitingLabel' })).toBe(waiting);
    write('开');
    expect(waiting).not.toBeInTheDocument();
    const answer = screen.getByTestId('block-blk_content');
    write('开始回答');
    expect(answer).toHaveTextContent('开始回答');
    expect(screen.queryByTestId('message-actions')).toBeNull();
  });

  it('replaces thinking with the stop in progress, then the terminal result', () => {
    const store = createMessageItemStore();
    const body = store.getState().blocks.get('blk_content')!;
    store.setState({ sessionStatus: 'aborting', blocks: new Map() });
    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} isLatest />);
    expect(screen.getByRole('status')).toHaveTextContent('inputBar.stopping');
    act(() => store.setState({
      sessionStatus: 'idle',
      blocks: new Map([[body.id, { ...body, status: 'error', error: 'aborted' }]]),
    }));
    expect(screen.getByRole('status')).toHaveTextContent('messageItem.stoppedByUser');
    expect(screen.queryByText('messageItem.failure.retry')).toBeNull();
  });

  it('adds a translation to the latest draft of the window that opened the popover', () => {
    const store = createMessageItemStore();
    const setInputValue = vi.fn();
    store.setState((state) => ({ ...state, sessionId: 'second', inputValue: '初稿', setInputValue }));
    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} />);
    fireEvent.click(screen.getByText('打开译文'));
    act(() => store.setState((state) => ({ ...state, inputValue: '还在写的草稿' })));
    fireEvent.click(screen.getByText('添加译文'));
    expect(setInputValue).toHaveBeenCalledWith('还在写的草稿\n\n译文');
  });

  it('renders late-arriving content when only the block content changes', async () => {
    const store = createMessageItemStore();

    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} />);

    expect(screen.getByText('thinking text')).toBeInTheDocument();
    expect(screen.queryByText('final answer')).toBeNull();

    store.setState((state) => ({
      ...state,
      blocks: new Map(state.blocks).set('blk_content', {
        ...state.blocks.get('blk_content')!,
        content: 'final answer',
      }),
    }));

    await waitFor(() => {
      expect(screen.getByText('final answer')).toBeInTheDocument();
    });
  });

  it('keeps partial output actions after an initially empty response fails', () => {
    const store = createMessageItemStore();
    store.setState((state) => ({
      blocks: new Map(state.blocks)
        .set('blk_thinking', { ...state.blocks.get('blk_thinking')!, content: '' })
        .set('blk_content', { ...state.blocks.get('blk_content')!, status: 'running' }),
    }));
    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} />);

    act(() => {
      store.setState((state) => ({
        blocks: new Map(state.blocks).set('blk_content', {
          ...state.blocks.get('blk_content')!,
          content: 'partial answer',
          status: 'error',
          error: 'connection lost',
        }),
      }));
    });

    expect(screen.getByText('partial answer')).toBeInTheDocument();
    expect(screen.getByTestId('message-actions')).toBeInTheDocument();
    expect(screen.queryByText('messageItem.failure.retry')).toBeNull();
  });

  it('updates the visible failure detail when a block error changes', () => {
    const store = createMessageItemStore();
    store.setState((state) => ({
      blocks: new Map(state.blocks)
        .set('blk_thinking', { ...state.blocks.get('blk_thinking')!, content: '' })
        .set('blk_content', { ...state.blocks.get('blk_content')!, status: 'error', error: 'initial error' }),
    }));
    render(<MessageItem messageId="msg_test" store={store as unknown as StoreApi<any>} />);
    expect(screen.getByText('initial error')).toBeInTheDocument();

    act(() => {
      store.setState((state) => ({
        blocks: new Map(state.blocks).set('blk_content', {
          ...state.blocks.get('blk_content')!, error: 'updated error detail',
        }),
      }));
    });

    expect(screen.getByText('updated error detail')).toBeInTheDocument();
    expect(screen.queryByText('initial error')).toBeNull();
  });

  it('keeps the latest assistant footer hidden while streaming and reveals it after completion', async () => {
    const store = createMessageItemStore();

    store.setState((state) => ({
      ...state,
      sessionStatus: 'streaming',
      activeBlockIds: new Set(['blk_content']),
      blocks: new Map(state.blocks).set('blk_content', {
        ...state.blocks.get('blk_content')!,
        content: 'partial answer',
      }),
    }));

    const { rerender } = render(
      <MessageItem
        messageId="msg_test"
        store={store as unknown as StoreApi<any>}
        isLatest
      />
    );

    expect(screen.getByText('partial answer')).toBeInTheDocument();
    expect(screen.queryByTestId('message-actions')).toBeNull();
    expect(screen.queryByText('17:21')).toBeNull();

    store.setState((state) => ({
      ...state,
      sessionStatus: 'idle',
      activeBlockIds: new Set(),
    }));

    rerender(
      <MessageItem
        messageId="msg_test"
        store={store as unknown as StoreApi<any>}
        isLatest
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId('message-actions')).toBeInTheDocument();
    });
    expect(screen.getByText('17:21')).toBeInTheDocument();
  });
});

/**
 * Chat V2 - AnkiCardsBlock 单元测试（当前实现）
 *
 * 目标：
 * - 确保 blockRegistry 注册正常
 * - 预览组件接收正确的 status/cards
 * - 有卡片时渲染操作按钮，并在流式时禁用
 * - 点击预览/编辑会展开内联编辑器
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import React from 'react';
import { addTypedEventListener } from '@/events';
import type { Block } from '@/features/chat/core/types';
import type { AnkiCardsBlockData } from '@/features/chat/plugins/blocks/ankiCardsBlock';
import { formatChatAnkiError } from '@/features/chat/utils/chatAnkiError';
import { blockRegistry } from '@/features/chat/registry';

// Mock i18n（仅覆盖本组件使用的 key）
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      const dict: Record<string, string> = {
        'blocks.ankiCards.edit': 'Edit',
        'blocks.ankiCards.errors.startFailed': 'Card generation failed to start.',
        'blocks.ankiCards.progress.messages.generating': 'Still generating cards',
        'blocks.ankiCards.warnings.generationRecovered': 'Recovered {{count}} cards',
        'blocks.ankiCards.save': 'Save',
        'blocks.ankiCards.addToLibrary': 'Add to card library',
        'blocks.ankiCards.addedToLibrary': 'Added to card library',
        'chatBlock.exportApkg': 'Export APKG',
        'blocks.ankiCards.syncToAnki': 'Sync to Anki',
        'blocks.ankiCards.moreActions': 'More card actions',
        'blocks.ankiCards.reviewNow': 'Review now',
        'blocks.ankiCards.reviewBatchNeedsRealIds': 'Save every card to get real IDs before reviewing',
        'blocks.ankiCards.retryFailedSegments': 'Retry failed segments',
        'blocks.ankiCards.progress.segments.completedWithErrors': 'Completed with some failed segments',
        'blocks.ankiCards.progress.ankiConnect.refresh': 'Refresh AnkiConnect status',
        'blocks.ankiCards.progress.ankiConnect.checking': 'checking',
        'blocks.ankiCards.progress.ankiConnect.notConnected': 'not connected',
        'blocks.ankiCards.summaryCount': '{{count}} cards',
        'blocks.ankiCards.progress.metrics.cardsValue': 'Cards: {{count}}',
        'blocks.ankiCards.progress.metrics.segmentsValue': 'Segments: {{completed}}/{{total}}',
      };
      if (dict[key]) {
        // 简易 {{var}} 插值，贴近真实 i18n 行为
        return dict[key].replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
          String((options as Record<string, unknown> | undefined)?.[name] ?? ''),
        );
      }
      if (options?.defaultValue) return options.defaultValue;
      return key;
    },
  }),
  // Some modules initialize i18n in test environment and expect this export.
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

const mockNotify = vi.hoisted(() => vi.fn());
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: mockNotify }));

const mockSaveCardsToLibrary = vi.fn(async (..._args: unknown[]): Promise<any> => undefined);
const mockExportCardsAsApkg = vi.fn(async (): Promise<unknown> => undefined);
const mockImportCardsViaAnkiConnect = vi.fn(async () => undefined);
const mockLogChatAnkiEvent = vi.fn();
const mockInvoke = vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined);
const mockWorkbenchActivate = vi.fn(async () => ({ delivered: true, result: { handled: true } }));
const mobileReview = vi.hoisted(() => ({
  isMobile: vi.fn(() => false),
  startBatchSession: vi.fn(async () => true),
}));
vi.mock('@/utils/platform', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/platform')>()),
  isMobilePlatform: mobileReview.isMobile,
}));
vi.mock('@/features/flashcards', () => ({
  useFsrsReviewStore: { getState: () => ({ startBatchSession: mobileReview.startBatchSession }) },
}));

vi.mock('@/features/chat/anki', () => ({
  saveCardsToLibrary: (...args: unknown[]) => mockSaveCardsToLibrary(...args),
  exportCardsAsApkg: (...args: unknown[]) => mockExportCardsAsApkg(...args),
  importCardsViaAnkiConnect: (...args: unknown[]) => mockImportCardsViaAnkiConnect(...args),
  logChatAnkiEvent: (...args: unknown[]) => mockLogChatAnkiEvent(...args),
  AnkiCardStackPreview: ({ status, cards, onClick, errorMessage }: any) => (
    <div>
      <button
        type="button"
        data-testid="anki-preview"
        data-status={status}
        data-count={cards?.length ?? 0}
        onClick={onClick}
      >
        preview
      </button>
      {errorMessage && <span data-testid="anki-preview-error">{errorMessage}</span>}
    </div>
  ),
  FullWidthCardWrapper: ({ children, className }: any) => (
    <div className={className}>{children}</div>
  ),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}));

vi.mock('@/features/workbench/core/workbenchBus', () => ({
  workbenchBus: {
    activate: (...args: unknown[]) => mockWorkbenchActivate(...args),
  },
}));

// 在 mocks 之后导入（触发注册）
import {
  AnkiCardsBlock,
  resolveZombieCompletionState,
} from '@/features/chat/plugins/blocks/ankiCardsBlock';
import { resetAnkiBlockUiState } from '@/features/chat/plugins/blocks/components/ankiCardsBlockState';

function createBlock(overrides?: Partial<Block>): Block {
  return {
    id: 'anki-block-1',
    type: 'anki_cards',
    status: 'pending',
    messageId: 'msg-1',
    ...overrides,
  };
}

function createData(overrides?: Partial<AnkiCardsBlockData>): AnkiCardsBlockData {
  return {
    cards: [
      { id: 'card-1', front: 'Q1', back: 'A1' } as any,
      { id: 'card-2', front: 'Q2', back: 'A2' } as any,
    ],
    syncStatus: 'pending',
    templateId: undefined,
    businessSessionId: 'sess-1',
    messageStableId: 'stable-1',
    ...overrides,
  };
}

function openCardActions() {
  fireEvent.click(screen.getByRole('button', { name: 'More card actions' }));
}

describe('AnkiCardsBlock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSaveCardsToLibrary.mockReset();
    mockSaveCardsToLibrary.mockResolvedValue(undefined);
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue(undefined);
    // UI 状态（展开/编辑/多选）挂在模块级 Map（按 blockId），
    // 用例间复用同一 blockId，必须重置避免串状态。
    resetAnkiBlockUiState();
  });

  it('should be registered in blockRegistry', async () => {
    await import('@/features/chat/plugins/blocks/ankiCardsBlock');
    expect(blockRegistry.has('anki_cards')).toBe(true);
    expect(blockRegistry.get('anki_cards')?.onAbort).toBe('keep-content');
  });

  it('keeps watchdog partial completion as a successful block with an error-aware final status', () => {
    expect(resolveZombieCompletionState(['completed', 'failed', 'truncated'], [{}])).toEqual({
      finalStatus: 'completed_with_errors',
      blockStatus: 'success',
    });
    expect(resolveZombieCompletionState(['completed', 'completed'], [{}])).toEqual({
      finalStatus: 'completed',
      blockStatus: 'success',
    });
    expect(resolveZombieCompletionState(['failed', 'truncated'], [
      {},
      { is_error_card: true },
    ])).toEqual({
      finalStatus: 'completed_with_errors',
      blockStatus: 'success',
    });
  });

  it('keeps watchdog zero-card failure, cancellation, and unknown states as errors', () => {
    expect(resolveZombieCompletionState(['failed', 'truncated'])).toEqual({
      finalStatus: 'error',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogFailedWithoutCards',
    });
    expect(resolveZombieCompletionState(['cancelled'])).toEqual({
      finalStatus: 'cancelled',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogCancelledWithoutCards',
    });
    expect(resolveZombieCompletionState(['mystery'])).toEqual({
      finalStatus: 'error',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogUnknownWithoutCards',
    });
    expect(resolveZombieCompletionState(['completed'])).toEqual({
      finalStatus: 'error',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogCompletedWithoutCards',
    });
    expect(resolveZombieCompletionState(['completed'], [
      { is_error_card: true },
      { isErrorCard: true },
    ])).toEqual({
      finalStatus: 'error',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogCompletedWithoutCards',
    });
    expect(resolveZombieCompletionState(['failed'], [
      { is_error_card: true },
      { isErrorCard: true },
    ])).toEqual({
      finalStatus: 'error',
      blockStatus: 'error',
      errorKey: 'blocks.ankiCards.errors.watchdogFailedWithoutCards',
    });
  });

  it('should pass preview status "parsing" when pending', () => {
    const block = createBlock({ status: 'pending' });
    const data = createData({ cards: [] });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'parsing');
    expect(preview).toHaveAttribute('data-count', '0');
  });

  it('should pass preview status "ready" when running with cards', () => {
    const block = createBlock({ status: 'running' });
    const data = createData();

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} isStreaming={true} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'ready');
    expect(preview).toHaveAttribute('data-count', '2');
  });

  it('should pass preview status "stored" when synced', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ syncStatus: 'synced' });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'stored');
  });

  it('should pass preview status "ready" when success but not synced', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ syncStatus: 'pending' });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'ready');
  });

  it('should pass preview status "error" when syncStatus is error (even if block is success)', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ syncStatus: 'error', syncError: 'Sync failed' });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'error');
  });

  it('should pass preview status "cancelled" when finalStatus is cancelled', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ finalStatus: 'cancelled' });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'cancelled');
  });

  it('should pass preview status "error" when block status is error and keep action buttons enabled', () => {
    const block = createBlock({ status: 'error', error: 'Generation failed' });
    const data = createData({ syncStatus: 'pending' });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const preview = screen.getByTestId('anki-preview');
    expect(preview).toHaveAttribute('data-status', 'error');

    const review = screen.getByRole('button', { name: 'Review now' });
    expect(preview).toAppearBefore(review);
    expect(review).toBeEnabled();
    openCardActions();
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: 'Add to card library' })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: 'Export APKG' })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: 'Sync to Anki' })).toBeEnabled();
  });

  it('should keep browsing unlocked while streaming but gate batch delivery actions', () => {
    const block = createBlock({ status: 'running' });
    const data = createData();

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} isStreaming={true} />);

    expect(screen.getByRole('button', { name: 'Review now' })).toBeDisabled();
    openCardActions();
    expect(screen.getByRole('menuitem', { name: 'Edit' })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: 'Add to card library' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Export APKG' })).toBeDisabled();
    expect(screen.getByRole('menuitem', { name: 'Sync to Anki' })).toBeDisabled();
  });

  it.each([undefined, 'anki_synthetic_msg-1-0', 'chat-batch-anki-block-1-0'])(
    'saves before review and keeps the batch closed if ID %s remains unresolved',
    async (id) => {
      const block = createBlock({ status: 'success' });
      const data = createData({
        cards: [{ id: 'card-1', front: 'Q1', back: 'A1' }, { id, front: 'Q2', back: 'A2' }],
      });
      mockSaveCardsToLibrary.mockResolvedValue({ success: true, savedCount: 0, cardIdMappings: [] });
      render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

      const reviewButton = screen.getByRole('button', { name: 'Review now' });
      fireEvent.click(reviewButton);
      expect(mockSaveCardsToLibrary).toHaveBeenCalledWith(expect.objectContaining({ cards: [data.cards[1]] }));
      await waitFor(() => expect(reviewButton).toBeEnabled());
      expect(mockWorkbenchActivate).not.toHaveBeenCalled();
    },
  );

  it('opens this exact batch in the mobile review page without a desktop workbench', async () => {
    mobileReview.isMobile.mockReturnValue(true);
    const onNavigate = vi.fn();
    const unsubscribe = addTypedEventListener('NAVIGATE_TO_VIEW', onNavigate);
    try {
      const data = createData({
        cards: [
          { id: 'card-miss', front: '漏检率', back: '8/40' } as any,
          { id: 'card-hit', front: '命中率', back: '32/80' } as any,
        ],
      });
      render(<AnkiCardsBlock block={{ ...createBlock({ status: 'success' }), toolOutput: data }} />);
      const review = screen.getByRole('button', { name: 'Review now' });
      expect(review).toAppearBefore(screen.getByTestId('anki-preview'));
      fireEvent.click(review);
      await waitFor(() => expect(onNavigate).toHaveBeenCalledTimes(1));
      expect(onNavigate.mock.calls[0][0]).toEqual({ view: 'flashcards' });
      expect(mobileReview.startBatchSession).toHaveBeenCalledWith(
        ['card-miss', 'card-hit'],
        [
          expect.objectContaining({ ankiCardId: 'card-miss', front: '漏检率' }),
          expect.objectContaining({ ankiCardId: 'card-hit', back: '32/80' }),
        ],
      );
      expect(mockWorkbenchActivate).not.toHaveBeenCalled();
    } finally {
      mobileReview.isMobile.mockReturnValue(false);
      unsubscribe();
    }
  });

  it('should activate batch review only with the cards real ids', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({
      cards: [
        { id: 'card-1', front: 'Q1', back: 'A1' } as any,
        { id: 'card-2', front: 'Q2', back: 'A2' } as any,
      ],
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const reviewButton = screen.getByRole('button', { name: 'Review now' });
    expect(reviewButton).toBeEnabled();
    fireEvent.click(reviewButton);

    expect(mockWorkbenchActivate).toHaveBeenCalledWith(
      expect.objectContaining({
        typeId: 'flashcards',
        action: 'startReview',
        payload: {
          screen: 'session',
          mode: 'batch',
          cardIds: ['card-1', 'card-2'],
          cards: [
            {
              id: 'card-1',
              ankiCardId: 'card-1',
              front: 'Q1',
              back: 'A1',
              tags: undefined,
            },
            {
              id: 'card-2',
              ankiCardId: 'card-2',
              front: 'Q2',
              back: 'A2',
              tags: undefined,
            },
          ],
        },
      }),
    );
    expect(JSON.stringify(mockWorkbenchActivate.mock.calls[0])).not.toContain('chat-batch-');
  });

  it('maps selection indices back to message order and reports partial saves', async () => {
    const block = createBlock({ status: 'success', toolOutput: createData({
      cards: [...createData().cards, { id: 'card-3', front: 'Q3', back: 'A3' } as any],
    }) });
    const updateBlock = vi.fn();
    const store = { getState: () => ({ blocks: new Map([[block.id, block]]), updateBlock }) } as any;
    mockSaveCardsToLibrary.mockResolvedValue({
      success: true, savedCount: 1,
      cardIdMappings: [{ inputIndex: 0, inputId: null, persistedId: 'second-in-library' }],
      warning: { code: 'anki_save_partial', details: { saved: 1, duplicated: 0, skipped: 1, failed: 0 } },
    });
    render(<AnkiCardsBlock block={block} store={store} />);
    fireEvent.click(screen.getByTestId('anki-preview'));
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    fireEvent.click(screen.getAllByRole('checkbox')[3]);
    expect(screen.queryByRole('button', { name: 'Review now' })).toBeNull();
    fireEvent.click(screen.getByText('blocks.ankiCards.saveSelected'));
    await waitFor(() => expect(updateBlock).toHaveBeenCalledTimes(1));
    expect(updateBlock.mock.calls[0][1].toolOutput.cards.map((card: { id: string }) => card.id))
      .toEqual(['card-1', 'second-in-library', 'card-3']);
    expect(mockNotify).toHaveBeenCalledWith('warning', 'blocks.ankiCards.action.savePartialTitle', expect.any(String));
  });

  it('warns on missing APKG media and clears selection without changing the cards', async () => {
    mockExportCardsAsApkg.mockResolvedValueOnce({ success: true, filePath: 'deck.apkg', missingMedia: ['pic.jpg'] });
    render(<AnkiCardsBlock block={createBlock({ status: 'success', toolOutput: createData() })} />);
    fireEvent.click(screen.getByTestId('anki-preview'));
    fireEvent.click(screen.getAllByRole('checkbox')[2]);
    fireEvent.click(screen.getByText('blocks.ankiCards.exportSelected'));
    await waitFor(() => expect(mockNotify).toHaveBeenCalledWith(
      'warning', 'blocks.ankiCards.action.exportIncomplete',
    ));
    fireEvent.click(screen.getByRole('button', { name: 'blocks.ankiCards.clearSelection' }));
    expect(screen.queryByTestId('chatanki-batch-bar')).toBeNull();
    expect(screen.getByRole('button', { name: 'Review now' })).toBeInTheDocument();
  });

  it('keeps library edits intact and reviews each new cloze sibling, including after reopening', async () => {
    const original = { id: 'edited-in-library', front: 'Question', back: 'Old answer', tags: [], images: [] };
    const diagnostic = { ...original, id: 'chat-batch-error', is_error_card: true };
    const note = { ...original, id: 'anki_synthetic_note', front: '{{c1::A}} and {{c3::B}}', back: '' };
    const data = createData({ cards: [original, diagnostic, note] });
    const block = createBlock({ status: 'success', toolOutput: data });
    // Another card arrived before the save returned. Keep it in the chat, outside this review.
    let current = { ...block, toolOutput: { ...data, cards: [{ ...original, id: 'later' }, ...data.cards] } };
    const updateBlock = vi.fn((_id, patch) => { current = { ...current, ...patch }; });
    const store = { getState: () => ({ blocks: new Map([[block.id, current]]), updateBlock }) } as any;
    mockSaveCardsToLibrary.mockResolvedValue({
      success: true, savedCount: 2,
      cardIdMappings: [
        { inputIndex: 0, inputId: note.id, persistedId: 'first' },
        { inputIndex: 0, inputId: null, persistedId: 'third' },
      ],
    });
    mockInvoke.mockImplementation(async (command, args) => {
      if (command !== 'get_anki_library_card_content') return;
      const id = (args as { cardId: string }).cardId;
      const front = id === 'first' ? '{{c1::A}} and B' : 'A and {{c3::B}}';
      return { ...note, id, front, text: front, extra_fields: {
        Text: note.front, AnkiCardOrd: id === 'first' ? '0' : '2', _note_key: 'shared',
      } };
    });
    const view = render(<AnkiCardsBlock block={block} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review now' }));
    await waitFor(() => expect(mockWorkbenchActivate).toHaveBeenCalledTimes(1));
    expect(mockSaveCardsToLibrary).toHaveBeenCalledWith(expect.objectContaining({ cards: [note] }));
    expect(mockWorkbenchActivate).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({
        cardIds: [original.id, 'first', 'third'],
        cards: [
          expect.objectContaining({ id: original.id }),
          expect.objectContaining({ id: 'first', front: '{{c1::A}} and B', extraFields: expect.objectContaining({ AnkiCardOrd: '0' }) }),
          expect.objectContaining({ id: 'third', front: 'A and {{c3::B}}', extraFields: expect.objectContaining({ AnkiCardOrd: '2' }) }),
        ],
      }),
    }));
    expect(current.toolOutput.cards.map((card) => card.id)).toEqual(['later', original.id, diagnostic.id, 'first', 'third']);
    const write = mockInvoke.mock.calls.find(([command]) => command === 'chat_v2_update_block_tool_output');
    const persisted = JSON.parse((write?.[1] as { toolOutputJson: string }).toolOutputJson);
    expect(persisted.cards.slice(-2).map((card: any) => card.fields.AnkiCardOrd)).toEqual(['0', '2']);
    view.unmount();
    render(<AnkiCardsBlock block={{ ...block, toolOutput: persisted }} store={store} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review now' }));
    expect(mockSaveCardsToLibrary).toHaveBeenCalledTimes(1);
    expect(mockWorkbenchActivate).toHaveBeenLastCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ cardIds: ['later', original.id, 'first', 'third'] }),
    }));
  });

  it('does not start an incomplete review when a sibling cannot be loaded', async () => {
    const note = { id: 'anki_synthetic_note', front: '{{c1::A}} and {{c2::B}}', back: '', tags: [], images: [] };
    const block = createBlock({ status: 'success', toolOutput: createData({ cards: [note] }) });
    mockSaveCardsToLibrary.mockResolvedValue({
      success: true, savedCount: 2,
      cardIdMappings: [
        { inputIndex: 0, inputId: note.id, persistedId: 'one' },
        { inputIndex: 0, inputId: null, persistedId: 'two' },
      ],
    });
    mockInvoke.mockResolvedValueOnce({ ...note, id: 'one' }).mockResolvedValueOnce(null);
    render(<AnkiCardsBlock block={block} />);
    fireEvent.click(screen.getByRole('button', { name: 'Review now' }));
    await waitFor(() => expect(mockNotify).toHaveBeenCalledWith(
      'error', 'blocks.ankiCards.action.saveFailedWithHint', expect.any(String),
    ));
    expect(mockWorkbenchActivate).not.toHaveBeenCalled();
  });

  it('persists durable ids after save and reviews the updated batch', async () => {
    const staleData = createData({
      cards: [
        { id: 'anki_synthetic_msg-1-0', front: 'Q1', back: 'A1' } as any,
        { front: 'Q2', back: 'A2' } as any,
      ],
    });
    const latestData = createData({
      ...staleData,
      cards: [
        ...staleData.cards,
        { id: 'streamed-real-id', front: 'Q3-streamed', back: 'A3-streamed' } as any,
      ],
      progress: { cardsGenerated: 3, stage: 'completed' } as any,
    });
    const block = createBlock({ status: 'success' });
    let storeBlock: Block = { ...block, toolOutput: latestData };
    const updateBlock = vi.fn((blockId: string, patch: Partial<Block>) => {
      expect(blockId).toBe(block.id);
      storeBlock = { ...storeBlock, ...patch };
    });
    const store = {
      getState: () => ({
        blocks: new Map([[block.id, storeBlock]]),
        updateBlock,
      }),
    } as any;
    mockSaveCardsToLibrary.mockResolvedValue({
      success: true,
      savedCount: 2,
      savedIds: ['durable-1', 'durable-2'],
      cardIdMappings: [
        {
          inputIndex: 0,
          inputId: 'anki_synthetic_msg-1-0',
          persistedId: 'durable-1',
        },
        { inputIndex: 1, inputId: null, persistedId: 'durable-2' },
      ],
    });

    const view = render(
      <AnkiCardsBlock block={{ ...block, toolOutput: staleData }} store={store} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Review now' }));
    await waitFor(() => expect(updateBlock).toHaveBeenCalledTimes(1));

    await waitFor(() => expect(mockWorkbenchActivate).toHaveBeenCalledWith(expect.objectContaining({
      action: 'startReview',
      payload: expect.objectContaining({ cardIds: ['durable-1', 'durable-2'] }),
    })));
    const persistedData = storeBlock.toolOutput as AnkiCardsBlockData;
    expect(persistedData.cards).toEqual([
      expect.objectContaining({ id: 'durable-1', front: 'Q1' }),
      expect.objectContaining({ id: 'durable-2', front: 'Q2' }),
      expect.objectContaining({ id: 'streamed-real-id', front: 'Q3-streamed' }),
    ]);
    expect(persistedData.progress).toEqual(
      expect.objectContaining({ cardsGenerated: 3, stage: 'completed' }),
    );

    const persistenceCall = mockInvoke.mock.calls.find(
      ([command]) => command === 'chat_v2_update_block_tool_output',
    );
    expect(persistenceCall).toBeDefined();
    const serialized = (persistenceCall?.[1] as { toolOutputJson: string }).toolOutputJson;
    expect(serialized).not.toContain('anki_synthetic_');
    expect(serialized).not.toContain('chat-batch-');
    expect(JSON.parse(serialized).cards.map((card: { id: string }) => card.id)).toEqual([
      'durable-1',
      'durable-2',
      'streamed-real-id',
    ]);

    view.rerender(<AnkiCardsBlock block={storeBlock} store={store} />);
    const reviewButton = screen.getByRole('button', { name: 'Review now' });
    expect(reviewButton).toBeEnabled();
    fireEvent.click(reviewButton);

    expect(mockWorkbenchActivate).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'startReview',
        payload: expect.objectContaining({
          cardIds: ['durable-1', 'durable-2', 'streamed-real-id'],
        }),
      }),
    );
    expect(JSON.stringify(mockWorkbenchActivate.mock.calls.at(-1))).not.toContain('anki_synthetic_');
    expect(JSON.stringify(mockWorkbenchActivate.mock.calls.at(-1))).not.toContain('chat-batch-');
  });

  it('keeps synthetic ids and allows retry without opening review when persistence fails', async () => {
    const staleData = createData({
      cards: [{ id: 'anki_synthetic_msg-1-0', front: 'Q1', back: 'A1' } as any],
    });
    const block = createBlock({ status: 'success' });
    let storeBlock: Block = { ...block, toolOutput: staleData };
    const updateBlock = vi.fn((blockId: string, patch: Partial<Block>) => {
      storeBlock = { ...storeBlock, ...patch };
    });
    const store = {
      getState: () => ({
        blocks: new Map([[block.id, storeBlock]]),
        updateBlock,
      }),
    } as any;
    mockSaveCardsToLibrary.mockResolvedValue({
      success: true,
      savedCount: 1,
      savedIds: ['durable-1'],
      cardIdMappings: [
        {
          inputIndex: 0,
          inputId: 'anki_synthetic_msg-1-0',
          persistedId: 'durable-1',
        },
      ],
    });
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'chat_v2_update_block_tool_output') {
        throw new Error('synthetic persistence failure');
      }
      return undefined;
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: staleData }} store={store} />);
    const reviewButton = screen.getByRole('button', { name: 'Review now' });
    fireEvent.click(reviewButton);

    await waitFor(() =>
      expect(mockInvoke).toHaveBeenCalledWith(
        'chat_v2_update_block_tool_output',
        expect.objectContaining({ blockId: block.id }),
      ),
    );
    expect(updateBlock).not.toHaveBeenCalled();
    expect((storeBlock.toolOutput as AnkiCardsBlockData).cards[0].id).toBe(
      'anki_synthetic_msg-1-0',
    );

    await waitFor(() => expect(reviewButton).toBeEnabled());
    expect(mockWorkbenchActivate).not.toHaveBeenCalled();
  });

  it('should expand inline editor when preview clicked', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ cards: [{ id: 'card-1', front: 'Q1', back: 'A1' } as any] });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    fireEvent.click(screen.getByTestId('anki-preview'));

    expect(screen.queryByTestId('anki-preview')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'blocks.ankiCards.collapse' }).length).toBeGreaterThan(0);
  });

  it('renders generation progress independently of stored AnkiConnect status', () => {
    const block = createBlock({ status: 'running' });
    const data = createData({
      cards: [],
      progress: { message: 'Routing...', completedRatio: 0.25, cardsGenerated: 10 } as any,
      ankiConnect: { available: false } as any,
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    expect(screen.getByTestId('chatanki-progress')).toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-anki-connect')).not.toBeInTheDocument();
    expect(screen.getByTestId('chatanki-progress-percent')).toHaveTextContent('25%');
    expect(screen.getByTestId('chatanki-progress-metrics')).toHaveTextContent('10');
    expect(screen.getByTestId('chatanki-progress-message')).toHaveTextContent('Routing...');
    expect(
      screen.queryByRole('button', { name: 'Refresh AnkiConnect status' }),
    ).not.toBeInTheDocument();
  });

  it('only shows importing when the selected route uses an import phase', () => {
    const block = createBlock({ status: 'running' });
    const simpleData = createData({
      cards: [],
      progress: { stage: 'generating', route: 'simple_text' },
    });
    const view = render(<AnkiCardsBlock block={{ ...block, toolOutput: simpleData }} />);

    expect(screen.queryByTestId('chatanki-progress-step-importing')).not.toBeInTheDocument();
    expect(screen.getByTestId('chatanki-progress-step-generating')).toBeInTheDocument();

    const visionData = createData({
      cards: [],
      progress: { stage: 'generating', route: 'vlm_light' },
    });
    view.rerender(<AnkiCardsBlock block={{ ...block, toolOutput: visionData }} />);

    expect(screen.getByTestId('chatanki-progress-step-importing')).toBeInTheDocument();
  });

  it('replaces stale generation text with an error, then shows the delivered preview after add_cards', () => {
    const block = createBlock({ status: 'error', error: 'blocks.ankiCards.errors.startFailed' });
    const failed = createData({
      cards: [], documentId: 'doc-recovered', deliveryStatus: 'empty', finalStatus: 'error',
      progress: { stage: 'generating', messageKey: 'blocks.ankiCards.progress.messages.generating' },
    });
    const view = render(<AnkiCardsBlock block={{ ...block, toolOutput: failed }} />);
    expect(screen.getByTestId('chatanki-progress-error')).toHaveTextContent('Card generation failed to start.');
    expect(screen.queryByText('Still generating cards')).toBeNull();
    expect(screen.getByTestId('anki-preview')).toHaveAttribute('data-status', 'error');
    const delivered = { ...failed, cards: createData().cards };
    view.rerender(<AnkiCardsBlock block={{ ...block, toolOutput: delivered }} />);
    expect(screen.getByTestId('anki-preview')).toHaveAttribute('data-status', 'ready');
    expect(screen.getByTestId('anki-preview')).toHaveAttribute('data-count', '2');
    expect(screen.getByText('Recovered 2 cards')).toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-error')).toBeNull();
    expect(screen.queryByText('Still generating cards')).toBeNull();
    view.rerender(<AnkiCardsBlock block={{ ...block, toolOutput: { ...delivered, deliveryStatus: 'ready',
      syncStatus: 'error', syncError: 'Cannot connect to Anki' } }} />);
    expect(screen.getByText('Cannot connect to Anki')).toBeInTheDocument();
  });

  it.each([
    { id: 'anki_synthetic_1' },
    { id: 'card-err', is_error_card: true },
    { id: 'card-err', isErrorCard: true },
  ])('keeps a real failure visible with only placeholder/error cards %j', (card) => {
    const data = createData({ documentId: 'doc-error', finalStatus: 'error', cards: [card as any] });
    render(<AnkiCardsBlock block={createBlock({ status: 'error', error: 'Card failed', toolOutput: data })} />);
    expect(screen.getByTestId('anki-preview')).toHaveAttribute('data-status', 'error');
    expect(screen.getByText('Card failed')).toBeInTheDocument();
  });

  it('translates only the ChatAnki key prefix and keeps native error details intact', () => {
    const key = 'blocks.ankiCards.errors.startFailed';
    const translate = vi.fn(() => 'Failed to start');
    expect(formatChatAnkiError(key, translate)).toBe('Failed to start');
    expect(formatChatAnkiError(key + ': HTTP 400: template', translate)).toBe('Failed to start: HTTP 400: template');
    expect(formatChatAnkiError('native error: 403', translate)).toBe('native error: 403');
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('does not mark or render unreached phases after an early failure', () => {
    const block = createBlock({ status: 'error', error: 'Routing failed' });
    const data = createData({
      cards: [],
      progress: { stage: 'failed', route: 'simple_text', completedRatio: 0 },
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    expect(screen.getByTestId('chatanki-progress-step-routing')).toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-step-generating')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-step-completed')).not.toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-step-failed')).not.toBeInTheDocument();
  });

  it('renders a workflow error once when the progress summary is visible', () => {
    const block = createBlock({ status: 'error', error: 'Generation failed' });
    const data = createData({
      cards: [{ id: 'card-1', front: 'Q1', back: 'A1' } as any],
      progress: { stage: 'failed', completedRatio: 0.5 },
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    expect(screen.getByTestId('chatanki-progress-error')).toHaveTextContent('Generation failed');
    expect(screen.queryByTestId('anki-preview-error')).not.toBeInTheDocument();
    expect(screen.getAllByText('Generation failed')).toHaveLength(1);
  });

  it('should render warnings when progress is available', () => {
    const block = createBlock({ status: 'running' });
    const data = createData({
      cards: [],
      progress: { message: 'Generating...' } as any,
      warnings: [{ code: 'truncated', message: 'Some cards were truncated.' }],
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    expect(screen.getByTestId('chatanki-progress-warnings')).toHaveTextContent('Some cards were truncated.');
  });

  it('should not render progress widget when no progress or AnkiConnect data', () => {
    const block = createBlock({ status: 'success' });
    const data = createData({ cards: [], documentId: 'doc-123', progress: undefined, ankiConnect: undefined });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    expect(screen.queryByTestId('chatanki-progress')).not.toBeInTheDocument();
  });

  it('should inspect document tasks only after a document enters a terminal or error state', async () => {
    const runningBlock = createBlock({ status: 'running' });
    const runningData = createData({
      cards: [],
      documentId: 'doc-running',
      progress: {
        stage: 'generating',
        counts: { total: 2, processing: 2, failed: 0, truncated: 0 },
      },
    });

    const { unmount } = render(
      <AnkiCardsBlock block={{ ...runningBlock, toolOutput: runningData }} />,
    );

    await waitFor(() => {
      expect(mockInvoke).not.toHaveBeenCalledWith('get_document_tasks', expect.anything());
    });
    unmount();

    render(
      <AnkiCardsBlock
        block={{
          ...createBlock({ status: 'error' }),
          toolOutput: createData({ cards: [], documentId: undefined, progress: { stage: 'failed' } }),
        }}
      />,
    );

    await waitFor(() => {
      expect(mockInvoke).not.toHaveBeenCalledWith('get_document_tasks', expect.anything());
    });
  });

  it('should not show retry when the terminal document has no failed or truncated tasks', async () => {
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'get_document_tasks') {
        return [{ id: 'task-completed', status: 'Completed' }];
      }
      return undefined;
    });
    const block = createBlock({ status: 'success' });
    const data = createData({
      cards: [],
      documentId: 'doc-completed',
      progress: { stage: 'completed' },
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('get_document_tasks', {
        documentId: 'doc-completed',
      });
    });
    expect(
      screen.queryByRole('button', { name: 'Retry failed segments' }),
    ).not.toBeInTheDocument();
  });

  it('should retry real failed task ids once and keep completed_with_errors on the completed step', async () => {
    let releaseRetries: () => void = () => undefined;
    const retryGate = new Promise<void>((resolve) => {
      releaseRetries = resolve;
    });
    mockInvoke.mockImplementation(async (command: unknown) => {
      if (command === 'get_document_tasks') {
        return [
          { id: 'task-failed', status: 'Failed' },
          { id: 'task-completed', status: 'Completed' },
          { id: 'task-truncated', status: 'Truncated' },
        ];
      }
      if (command === 'trigger_task_processing') {
        return retryGate;
      }
      return undefined;
    });
    const block = createBlock({ status: 'error' });
    const data = createData({
      cards: [],
      documentId: 'doc-partial',
      finalStatus: 'error',
      progress: {
        stage: 'completed_with_errors',
        completedRatio: 0.5,
        counts: { total: 2, completed: 1, failed: 1, truncated: 1 },
      },
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const retryButton = await screen.findByRole('button', { name: 'Retry failed segments' });
    expect(screen.getByTestId('chatanki-progress-step-completed')).toBeInTheDocument();
    expect(screen.queryByTestId('chatanki-progress-step-failed')).not.toBeInTheDocument();
    expect(screen.getByTestId('chatanki-progress-completed-with-errors')).toHaveTextContent(
      'Completed with some failed segments',
    );

    fireEvent.click(retryButton);
    fireEvent.click(retryButton);

    await waitFor(() => {
      const triggerCalls = mockInvoke.mock.calls.filter(
        ([command]) => command === 'trigger_task_processing',
      );
      expect(triggerCalls).toEqual([
        ['trigger_task_processing', { taskId: 'task-failed' }],
        ['trigger_task_processing', { taskId: 'task-truncated' }],
      ]);
    });
    expect(retryButton).toBeDisabled();

    releaseRetries();
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: 'Retry failed segments' }),
      ).not.toBeInTheDocument();
    });
  });

  it('should keep only retry submissions that failed in an actionable error state', async () => {
    mockInvoke.mockImplementation(async (command: unknown, args?: unknown) => {
      if (command === 'get_document_tasks') {
        return [
          { id: 'task-failed', status: 'Failed' },
          { id: 'task-truncated', status: 'Truncated' },
        ];
      }
      if (command === 'trigger_task_processing') {
        const taskId = (args as { taskId?: string } | undefined)?.taskId;
        if (taskId === 'task-truncated') throw new Error('queue unavailable');
      }
      return undefined;
    });
    const block = createBlock({ status: 'error' });
    const data = createData({
      cards: [],
      documentId: 'doc-partial-retry',
      progress: { stage: 'completed_with_errors' },
    });

    render(<AnkiCardsBlock block={{ ...block, toolOutput: data }} />);

    const retryButton = await screen.findByRole('button', { name: 'Retry failed segments' });
    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(screen.getByTestId('chatanki-retry-failed-segments-error')).toHaveTextContent(
        'queue unavailable',
      );
    });
    expect(retryButton).toBeEnabled();

    fireEvent.click(retryButton);
    await waitFor(() => {
      const retriedTaskIds = mockInvoke.mock.calls
        .filter(([command]) => command === 'trigger_task_processing')
        .map(([, args]) => (args as { taskId: string }).taskId);
      expect(retriedTaskIds).toEqual([
        'task-failed',
        'task-truncated',
        'task-truncated',
      ]);
    });
  });

  it('should render editable fields from card.fields and persist field edits', async () => {
    const updateBlock = vi.fn();
    const block = createBlock({ status: 'success' });
    const data = createData({
      cards: [
        {
          id: 'card-1',
          front: '{"Question":"旧问题","optiona":"A","optionb":"B","correct":"B"}',
          back: 'A. A\nB. B',
          fields: {
            Question: '旧问题',
            optiona: 'A',
            optionb: 'B',
            correct: 'B',
          },
          tags: ['biology'],
        } as any,
      ],
    });
    const blockWithOutput = { ...block, toolOutput: data };
    const store = {
      getState: () => ({
        blocks: new Map([[block.id, blockWithOutput]]),
        updateBlock,
      }),
    } as any;

    render(<AnkiCardsBlock block={blockWithOutput} store={store} />);

    openCardActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByText('{"Question":"旧问题","optiona":"A","optionb":"B","correct":"B"}'));

    expect(screen.getByDisplayValue('旧问题')).toBeInTheDocument();
    expect(screen.getByDisplayValue('A')).toBeInTheDocument();
    expect(screen.getAllByDisplayValue('B').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByDisplayValue('旧问题'), {
      target: { value: '新问题' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'chatV2.saveEdit' }));

    await waitFor(() => {
      expect(updateBlock).toHaveBeenCalledWith(
        'anki-block-1',
        expect.objectContaining({
          toolOutput: expect.objectContaining({
            cards: [
              expect.objectContaining({
                fields: expect.objectContaining({
                  Question: '新问题',
                  optiona: 'A',
                  optionb: 'B',
                }),
              }),
            ],
          }),
        })
      );
    });
    expect(mockInvoke).toHaveBeenCalledWith('update_anki_card', expect.objectContaining({
      card: expect.objectContaining({ id: 'card-1' }),
    }));
  });

  it('should merge card edits from latest store cards so streaming new cards are not overwritten', async () => {
    const updateBlock = vi.fn();
    // Use success so action buttons are enabled; store still holds fresher streamed cards
    // than the stale render closure (simulates race with concurrent store updates).
    const block = createBlock({ status: 'success' });
    const staleData = createData({
      cards: [{ id: 'card-1', front: 'Q1', back: 'A1' } as any],
    });
    const fresherData = createData({
      cards: [
        { id: 'card-1', front: 'Q1', back: 'A1' } as any,
        { id: 'card-2', front: 'Q2-streamed', back: 'A2-streamed' } as any,
      ],
      progress: { cardsGenerated: 2, stage: 'generating' } as any,
    });

    // Mutable store: render sees stale props/closure, but getState returns fresher cards
    let storeBlock: Block = { ...block, toolOutput: staleData };
    const store = {
      getState: () => ({
        blocks: new Map([[block.id, storeBlock]]),
        updateBlock,
      }),
    } as any;

    render(<AnkiCardsBlock block={{ ...block, toolOutput: staleData }} store={store} />);

    // Expand + enter edit on the only card visible from stale props
    openCardActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByText('Q1'));

    // Simulate streaming update landing in store while editor still holds stale closure
    storeBlock = { ...block, toolOutput: fresherData };

    fireEvent.change(screen.getByDisplayValue('Q1'), {
      target: { value: 'Q1-edited' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'chatV2.saveEdit' }));

    await waitFor(() => {
      expect(updateBlock).toHaveBeenCalled();
    });

    const [, payload] = updateBlock.mock.calls[0];
    expect(payload.toolOutput.cards).toHaveLength(2);
    expect(payload.toolOutput.cards[0]).toEqual(
      expect.objectContaining({ id: 'card-1', front: 'Q1-edited', back: 'A1' })
    );
    expect(payload.toolOutput.cards[1]).toEqual(
      expect.objectContaining({ id: 'card-2', front: 'Q2-streamed', back: 'A2-streamed' })
    );
    // Preserve non-card fields from latest store (not stale closure)
    expect(payload.toolOutput.progress).toEqual(
      expect.objectContaining({ cardsGenerated: 2, stage: 'generating' })
    );
    expect(mockInvoke).toHaveBeenCalledWith('update_anki_card', expect.any(Object));
  });

  it('should not update store projection when DB sync fails on card edit', async () => {
    mockInvoke.mockImplementation(async (cmd: unknown) => {
      if (cmd === 'update_anki_card') {
        throw new Error('db unavailable');
      }
      return undefined;
    });

    const updateBlock = vi.fn();
    const block = createBlock({ status: 'success' });
    const data = createData({
      cards: [{ id: 'card-1', front: 'Q1', back: 'A1' } as any],
    });
    const blockWithOutput = { ...block, toolOutput: data };
    const store = {
      getState: () => ({
        blocks: new Map([[block.id, blockWithOutput]]),
        updateBlock,
      }),
    } as any;

    render(<AnkiCardsBlock block={blockWithOutput} store={store} />);

    openCardActions();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    fireEvent.click(screen.getByText('Q1'));
    fireEvent.change(screen.getByDisplayValue('Q1'), {
      target: { value: 'Q1-edited' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'chatV2.saveEdit' }));

    await waitFor(() => {
      expect(mockInvoke).toHaveBeenCalledWith('update_anki_card', expect.any(Object));
    });
    expect(updateBlock).not.toHaveBeenCalled();
  });
});

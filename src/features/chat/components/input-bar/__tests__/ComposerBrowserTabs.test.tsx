import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { ComposerPlusMenu } from '../ComposerPlusMenu';
import { ModelMentionPopover } from '../ModelMentionPopover';
import {
  useModelMentionAutocomplete,
  type BrowserTabMentionItem,
} from '../useModelMentionAutocomplete';
import { useBrowserTabsAttachment } from '../useBrowserTabsAttachment';
import type { ChatStore } from '../../../core/types/store';
import type { ContextRef } from '../../../resources/types';
import type { StoreApi } from 'zustand';

const mockShareTab = vi.fn().mockResolvedValue(null);
const mockListTabs = vi.fn().mockResolvedValue([]);
const mockGetState = vi.fn().mockResolvedValue(null);
const mockExtractContent = vi.fn().mockResolvedValue({
  url: 'https://arxiv.org/abs/1706.03762',
  title: 'Attention Is All You Need',
  markdown: '# Attention Is All You Need\nTransformer architecture summary.',
  totalChars: 62,
  truncated: false,
});
const mockCreateOrReuse = vi.fn();
const mockNotify = vi.fn();

const mockBrowserStore = {
  sessionId: 'bs-42' as string | null,
  activeTabId: 'tab-1' as string | null,
  currentUrl: 'https://arxiv.org/abs/1706.03762',
  title: 'Attention Is All You Need',
  tabs: [
    {
      tabId: 'tab-1',
      title: 'Attention Is All You Need',
      url: 'https://arxiv.org/abs/1706.03762',
      active: true,
    },
    {
      tabId: 'tab-2',
      title: 'FlashAttention-3',
      url: 'https://tridao.me/blog/2024/flash3/',
      active: false,
    },
  ],
};

vi.mock('@/features/browser', () => ({
  browserApi: {
    extractContent: (...args: unknown[]) => mockExtractContent(...args),
  },
  getBrowserStateApi: (...args: unknown[]) => mockGetState(...args),
  listBrowserTabsApi: (...args: unknown[]) => mockListTabs(...args),
  shareBrowserTabApi: (...args: unknown[]) => mockShareTab(...args),
  useBrowserSessionStore: {
    getState: () => mockBrowserStore,
    subscribe: () => () => undefined,
  },
}));

vi.mock('../../../resources', () => ({
  resourceStoreApi: {
    createOrReuse: (...args: unknown[]) => mockCreateOrReuse(...args),
  },
}));

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: (...args: unknown[]) => mockNotify(...args),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts && typeof opts.count === 'number') return `${key}:${opts.count}`;
      if (opts && typeof opts.title === 'string') return `${key}:${opts.title}`;
      return key;
    },
    i18n: { language: 'zh-CN' },
  }),
}));

beforeEach(() => {
  vi.clearAllMocks();
  let counter = 0;
  mockCreateOrReuse.mockImplementation(async () => {
    counter += 1;
    return {
      resourceId: `res-tab-${counter}`,
      hash: `hash-${counter}`,
    };
  });
});

afterEach(() => cleanup());

describe('Composer multi-tab browser attachment (GAP-4)', () => {
  it('renders open browser tabs in ComposerPlusMenu and supports single-tab and attach-all actions', () => {
    const onAttachTab = vi.fn();
    const onAttachAll = vi.fn();
    const onOpenChange = vi.fn();

    render(
      <ComposerPlusMenu
        open={true}
        onOpenChange={onOpenChange}
        attachmentCount={0}
        iconButtonClass="h-8 w-8"
        onAddAttachment={vi.fn()}
        browserTabs={[
          {
            id: 'tab-1',
            title: 'Attention Is All You Need',
            url: 'https://arxiv.org/abs/1706.03762',
            host: 'arxiv.org',
            active: true,
            attached: false,
          },
          {
            id: 'tab-2',
            title: 'FlashAttention-3',
            url: 'https://tridao.me/blog/2024/flash3/',
            host: 'tridao.me',
            active: false,
            attached: true,
          },
        ]}
        onAttachBrowserTab={onAttachTab}
        onAttachAllBrowserTabs={onAttachAll}
      />,
    );

    const subTrigger = screen.getByTestId('plus-menu-browser-tabs');
    expect(subTrigger).toBeTruthy();
    fireEvent.click(subTrigger);

    const attachAllItem = screen.getByTestId('plus-menu-browser-tabs-attach-all');
    expect(attachAllItem.textContent).toContain('chatV2:inputBar.plusMenu.browserTabsAttachAll:2');

    fireEvent.click(screen.getByTestId('plus-menu-browser-tab-tab-1'));
    expect(onAttachTab).toHaveBeenCalledWith('tab-1');

    fireEvent.click(attachAllItem);
    expect(onAttachAll).toHaveBeenCalledTimes(1);
  });

  it('supports @tab and @domain autocomplete in useModelMentionAutocomplete + ModelMentionPopover', () => {
    const onSelectBrowserTab = vi.fn();
    const onSelectModel = vi.fn();
    const tabCandidates: BrowserTabMentionItem[] = [
      {
        id: 'browser-tab:tab-1',
        name: 'Attention Is All You Need',
        model: '@tab',
        aliases: ['tab', 'tabs', 'arxiv.org'],
        mentionKind: 'browser_tab',
        tabId: 'tab-1',
        tabUrl: 'https://arxiv.org/abs/1706.03762',
        tabHost: 'arxiv.org',
        isActiveTab: true,
      },
      {
        id: 'browser-tab:tab-2',
        name: 'FlashAttention-3',
        model: '@tab',
        aliases: ['tab', 'tabs', 'tridao.me'],
        mentionKind: 'browser_tab',
        tabId: 'tab-2',
        tabUrl: 'https://tridao.me/blog/2024/flash3/',
        tabHost: 'tridao.me',
      },
    ];

    const { result } = renderHook(() =>
      useModelMentionAutocomplete({
        availableModels: [{ id: 'gpt-5', name: 'GPT-5', model: 'gpt-5' }],
        availableBrowserTabs: tabCandidates,
        inputValue: '请对比这两篇论文 @tab',
        selectedModels: [],
        onSelectModel,
        onSelectBrowserTab,
        onDeselectModel: vi.fn(),
        onRemoveLastModel: vi.fn(),
      }),
    );

    act(() => {
      result.current.actions?.updateCursorPosition('请对比这两篇论文 @tab'.length);
    });

    expect(result.current.state?.showAutoComplete).toBe(true);
    expect(result.current.state?.suggestions[0]?.id).toBe('browser-tab:tab-1');

    render(
      <ModelMentionPopover
        open={true}
        suggestions={result.current.state?.suggestions ?? []}
        selectedIndex={0}
        query="tab"
        onSelect={(item) => result.current.actions?.selectSuggestion(item)}
        onSelectedIndexChange={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId('mention-section-browser-tabs')).toBeTruthy();
    const firstOption = screen.getByTestId('mention-browser-tab-option-tab-1');
    expect(firstOption.textContent).toContain('Attention Is All You Need');
    expect(firstOption.textContent).toContain('arxiv.org');

    let applied: { value: string; caret: number } | null = null;
    act(() => {
      applied = result.current.actions?.confirmSelection() ?? null;
    });

    expect(applied).toEqual({
      value: '请对比这两篇论文 ',
      caret: '请对比这两篇论文 '.length,
    });
    expect(onSelectBrowserTab).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-1', tabUrl: 'https://arxiv.org/abs/1706.03762' }),
    );
  });

  it('attaches multiple open browser tabs as structured ContextRefs via useBrowserTabsAttachment', async () => {
    const addedRefs: ContextRef[] = [];
    const mockChatStore = {
      getState: () => ({
        addContextRef: (ref: ContextRef) => {
          addedRefs.push(ref);
        },
      }),
    } as unknown as StoreApi<ChatStore>;

    const { result } = renderHook(() =>
      useBrowserTabsAttachment({
        chatSessionId: 'chat-session-1',
        store: mockChatStore,
        pendingContextRefs: [],
      }),
    );

    expect(result.current.openTabs).toHaveLength(2);

    let count = 0;
    await act(async () => {
      count = await result.current.attachAllBrowserTabs();
    });

    expect(count).toBe(2);
    expect(mockShareTab).toHaveBeenCalledTimes(1);
    expect(mockShareTab).toHaveBeenCalledWith({
      sessionId: 'bs-42',
      chatSessionId: 'chat-session-1',
      tabIds: ['tab-1', 'tab-2'],
    });
    expect(mockExtractContent).toHaveBeenCalledWith('bs-42', { maxChars: 12000 });
    expect(addedRefs).toHaveLength(2);
    expect(addedRefs[0]).toMatchObject({
      typeId: 'selection',
      displayName: 'Attention Is All You Need · arxiv.org',
    });
    expect(addedRefs[1]).toMatchObject({
      typeId: 'selection',
      displayName: 'FlashAttention-3 · tridao.me',
    });

    await waitFor(() => {
      expect(mockCreateOrReuse).toHaveBeenCalledTimes(2);
    });
  });
});

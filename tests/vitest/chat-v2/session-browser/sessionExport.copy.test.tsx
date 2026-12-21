import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { invoke } from '@tauri-apps/api/core';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { createChatStore } from '@/features/chat/core/store/createChatStore';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { useChatPageEvents } from '@/features/chat/pages/useChatPageEvents';

vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ writeText: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: vi.fn() }));

const text = '    const x = 42;\n\n$$\\frac{1}{2}$$\n\n' + '题🙂'.repeat(1000) + '  ';

function setup(withAnswer: boolean, staleReference = false) {
  const id = 'sess_copy';
  const store = createChatStore(id);
  const selectedIds = withAnswer ? ['think', 'tool', 'selected'] : ['think', 'tool'];
  store.getState().restoreFromBackend({
    session: { id, mode: 'chat', persistStatus: 'active', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
    messages: [{
      id: 'msg', sessionId: id, role: 'assistant', blockIds: ['old'], activeVariantId: 'v2', timestamp: 1,
      variants: [
        { id: 'v1', modelId: 'first', blockIds: ['old'], status: 'success', createdAt: 1 },
        { id: 'v2', modelId: 'second', blockIds: selectedIds, status: 'success', createdAt: 2 },
      ],
    }],
    blocks: [
      { id: 'old', messageId: 'msg', type: 'content', status: 'success', content: 'earlier answer' },
      { id: 'think', messageId: 'msg', type: 'thinking', status: 'success', content: 'private reasoning' },
      { id: 'tool', messageId: 'msg', type: 'mcp_tool', status: 'success', content: 'private tool arguments' },
      { id: 'selected', messageId: 'msg', type: 'content', status: 'success', content: text },
    ],
  });
  expect(store.getState().getDisplayBlockIds('msg')).toEqual(selectedIds);
  if (staleReference) {
    // A late block update can disagree with the ids kept by a displayed variant.
    const blocks = new Map(store.getState().blocks);
    blocks.set('selected', { ...blocks.get('selected')!, messageId: 'user', content: 'user question' });
    store.setState({ blocks });
  }
  vi.spyOn(sessionManager, 'get').mockImplementation(key => key === id ? store : undefined);
  renderHook(() => useChatPageEvents({
    t: ((key: string) => key) as unknown as TFunction, notesContext: null,
    isInitialLoading: true, currentSessionId: id, canvasSidebarOpen: false, isSmallScreen: false,
    sidebarCollapsed: false, loadSessions: async () => {}, createSession: vi.fn(), createAnalysisSession: vi.fn(),
    setSessions: vi.fn(), setCurrentSessionId: vi.fn(), toggleCanvasSidebar: vi.fn(), setPendingOpenResource: vi.fn(),
    setOpenApp: vi.fn(), setMobileResourcePanelOpen: vi.fn(), toggleRightPanel: vi.fn(), showAttachment: vi.fn(),
    handleSidebarCollapsedChange: vi.fn(),
  }));
  return () => act(() => { window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_COPY_LAST_RESPONSE)); });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it('copies only the visible variant verbatim, including indented Markdown and line breaks', async () => {
  const copy = setup(true);
  copy();
  await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith('success', 'messageItem.actions.copySuccess'));
  expect(vi.mocked(writeText).mock.calls[0]?.[0] === text).toBe(true);
});

it('does not send reasoning or raw tool content to the clipboard when there is no public answer', async () => {
  const copy = setup(false);
  copy();
  expect(writeText).not.toHaveBeenCalled();
  expect(showGlobalNotification).toHaveBeenCalledWith('info', 'commands.copyLastEmpty');
});

it('does not copy a content block that now belongs to a different message', () => {
  const copy = setup(true, true);
  copy();
  expect(writeText).not.toHaveBeenCalled();
  expect(showGlobalNotification).toHaveBeenCalledWith('info', 'commands.copyLastEmpty');
});

it('reports a rejected clipboard write and allows a successful retry', async () => {
  const copy = setup(true);
  vi.mocked(writeText).mockRejectedValueOnce(new Error('denied'));
  vi.mocked(invoke).mockRejectedValueOnce(new Error('denied'));
  const previous = document.execCommand;
  document.execCommand = vi.fn(() => false);
  try {
    copy();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenCalledWith(
      'error', 'common:copy_failed', 'messageItem.actions.copyFailed'));
    expect(showGlobalNotification).toHaveBeenCalledTimes(1);
    copy();
    await waitFor(() => expect(showGlobalNotification).toHaveBeenLastCalledWith('success', 'messageItem.actions.copySuccess'));
  } finally {
    document.execCommand = previous;
  }
});

import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSidebarFilterPrefs } from '@/features/chat/hooks/useSidebarFilterPrefs';
import { GLOBAL_SEARCH_DEBOUNCE_MS } from '@/features/workbench/search/globalSearchProviders';
import {
  peekPendingChatNavigation, requestChatSessionNavigation, resetChatNavigationHandshakeForTest,
} from '@/shared/pendingChatNavigation';
import { CommandPalette } from '../CommandPalette';
import { CommandPaletteProvider, useCommandPalette } from '../CommandPaletteProvider';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('@/dstu/api', () => ({ search: vi.fn(async () => ({ ok: true, value: [] })) }));
vi.mock('@/features/chat/core/session', () => ({ sessionManager: { getCurrentSessionId: () => 'sess_draft' } }));

const ipc = vi.mocked(invoke);
const navigate = vi.fn();
const hit = (sessionId: string, messageId = 'msg_' + sessionId) => ({
  sessionId, sessionTitle: sessionId, messageId, blockId: 'blk_' + messageId,
  snippet: 'preview <mark>词</mark> &lt;img&gt;',
});
function Trigger() {
  const { openSessionSearch } = useCommandPalette();
  return <button type="button" onClick={openSessionSearch}>history</button>;
}
function openHistory() {
  render(<CommandPaletteProvider currentView="chat-v2" navigate={navigate} isDarkMode={false}
    toggleTheme={vi.fn()} switchLanguage={vi.fn()}>
    <Trigger />
    <CommandPalette />
  </CommandPaletteProvider>);
  fireEvent.click(screen.getByText('history'));
  return screen.getByRole('combobox');
}
async function search(input: HTMLElement, value = '词') {
  fireEvent.change(input, { target: { value } });
  await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
}
function readSession(args: unknown) {
  const { sessionId: id } = args as { sessionId: string };
  return { id, mode: 'chat', metadata: id === 'sess_draft' ? { chatV2Draft: { hidden: true } } : {} };
}

describe('CommandPalette history search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useSidebarFilterPrefs.setState({ showSubagentSessions: false });
    ipc.mockReset().mockImplementation(async (command, args) => {
      if (command === 'chat_v2_get_session') return readSession(args);
      return command === 'chat_v2_search_content' ? [hit('sess_first')] : [];
    });
    navigate.mockClear();
  });
  afterEach(() => {
    cleanup();
    resetChatNavigationHandshakeForTest();
    vi.useRealTimers();
  });

  it('withdraws archived hits before Enter and refreshes the same query', async () => {
    const input = openHistory();
    await search(input);
    expect(screen.getByRole('option')).toHaveTextContent('sess_first');
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_get_session') return readSession(args);
      return command === 'chat_v2_search_sessions' ? [{ id: 'sess_second', title: '词典' }] : [];
    });
    act(() => { window.dispatchEvent(new Event('chat-v2:sessions-updated')); });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('option')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
    fireEvent.click(screen.getByRole('option', { name: '词典' }));
    expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'sess_second' });
  });

  it('rejects a delayed response after a group change, even when the query is unchanged', async () => {
    let release!: (rows: unknown[]) => void;
    const delayed = new Promise<unknown[]>((resolve) => { release = resolve; });
    ipc.mockImplementationOnce(() => delayed);
    const input = openHistory();
    await search(input);
    act(() => { window.dispatchEvent(new Event('chat-v2:groups-updated')); });
    await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
    await act(async () => { release([hit('sess_stale')]); });
    expect(screen.getByRole('option')).toHaveTextContent('sess_first');
  });

  it('never turns the in-memory cold-start draft into an untitled result', async () => {
    ipc.mockImplementation(async (command, args) => command === 'chat_v2_get_session' ? readSession(args) : []);
    const input = openHistory();
    await search(input, '未命名');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.getByTestId('command-palette-empty')).not.toHaveTextContent('命令');
    expect(screen.getByTestId('command-palette-empty')).not.toHaveTextContent('AI');
  });

  it('distinguishes a failed visibility check from zero results and retries without clearing input', async () => {
    let offline = true;
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_get_session') {
        if (offline) throw new Error('busy');
        return readSession(args);
      }
      return command === 'chat_v2_search_content' ? [hit('sess_first')] : [];
    });
    const input = openHistory();
    await search(input);
    expect(screen.queryByRole('option')).toBeNull();
    expect(screen.queryByTestId('command-palette-result-status')).toBeNull();
    expect(screen.queryByTestId('command-palette-empty')).toBeNull();
    offline = false;
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue('词');
    await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
    expect(screen.getByRole('option')).toHaveTextContent('sess_first');
    expect(screen.getByTestId('command-palette-result-status')).toBeInTheDocument();
  });

  it('respects the sidebar preference for metadata-only workers, including off-page hits', async () => {
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_search_content') return [hit('sess_child'), hit('sess_visible')];
      if (command === 'chat_v2_get_session') {
        const row = readSession(args);
        return row.id === 'sess_child' ? { ...row, metadata: { is_subagent: true } } : row;
      }
      return [];
    });
    const input = openHistory();
    await search(input);
    expect(screen.getByRole('option')).toHaveTextContent('sess_visible');
    act(() => useSidebarFilterPrefs.getState().setShowSubagentSessions(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
    expect(screen.getAllByRole('option')).toHaveLength(2);
  });

  it('does not let hidden candidates consume all five places in the sidebar', async () => {
    const workers = Array.from({ length: 5 }, (_, i) => hit('sess_worker_' + i));
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_search_content') return [...workers, hit('sess_ok'), hit('sess_ok', 'msg_other')];
      if (command === 'chat_v2_get_session') {
        const row = readSession(args);
        return row.id === 'sess_ok' ? row : { ...row, mode: 'subagent' };
      }
      return [];
    });
    const input = openHistory();
    await search(input);
    expect(screen.getAllByRole('option')).toHaveLength(2);
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_session')).toHaveLength(6);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(peekPendingChatNavigation()).toEqual({
      kind: 'session', sessionId: 'sess_ok', target: { messageId: 'msg_other', query: '词' },
    });
  });

  it('does not re-open session-only mode with the general Ctrl+K shortcut', async () => {
    const input = openHistory();
    fireEvent.keyDown(input, { key: 'Escape' });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(screen.getByTestId('command-palette-scopes')).toBeInTheDocument();
  });

  it('keeps IME confirmation and a held Enter from opening the previous result', async () => {
    const input = openHistory();
    await search(input);
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '词典' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    await act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(navigate).not.toHaveBeenCalled();
  });

  it('publishes the chosen message immediately so a later navigation remains authoritative', async () => {
    const input = openHistory();
    await search(input);
    const option = screen.getByRole('option');
    expect(option).toHaveTextContent('preview 词 <img>');
    expect(option.querySelector('img')).toBeNull();
    expect(input).toHaveAttribute('aria-activedescendant', option.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(peekPendingChatNavigation()).toEqual({
      kind: 'session', sessionId: 'sess_first', target: { messageId: 'msg_sess_first', query: '词' },
    });
    requestChatSessionNavigation('sess_later');
    await vi.dynamicImportSettled();
    expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'sess_later' });
  });
});

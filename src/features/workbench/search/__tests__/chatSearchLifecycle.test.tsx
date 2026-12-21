import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppsPanel } from '../../components/AppsPanel';
import { closeAppsPanel, isAppsPanelOpen, openAppsPanel } from '../../components/appsPanelStore';
import { createChatProvider, GLOBAL_SEARCH_DEBOUNCE_MS } from '../globalSearchProviders';

const { ipc, files, openChat, listeners } = vi.hoisted(() => ({
  ipc: vi.fn(),
  files: vi.fn(),
  openChat: vi.fn(),
  listeners: new Map<string, (event: { payload: unknown }) => void>(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: ipc }));
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  },
}));
vi.mock('@/dstu/api', () => ({ search: files }));
vi.mock('@/features/chat/core/session', () => ({
  sessionManager: { getCurrentSessionId: () => 'sess_draft' },
}));
vi.mock('../../apps/chat/newSession', () => ({ openChatSession: openChat, CHAT_APP_TYPE_ID: 'chat' }));

const hit = (id: string) => ({
  sessionId: 'sess_' + id, sessionTitle: '讲义', messageId: 'msg_' + id, snippet: '新<mark>词典</mark>例句',
});
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(GLOBAL_SEARCH_DEBOUNCE_MS); });
async function search(query = '词典') {
  render(<AppsPanel />);
  act(openAppsPanel);
  const input = screen.getByTestId('wb-apps-search');
  fireEvent.change(input, { target: { value: query } });
  await tick();
  return input;
}

describe('workbench chat result lifetime', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ipc.mockReset().mockImplementation(async (cmd) => cmd === 'chat_v2_search_content' ? [hit('one')] : []);
    files.mockReset().mockResolvedValue({ ok: true, value: [] });
    openChat.mockReset();
  });
  afterEach(() => {
    cleanup();
    closeAppsPanel();
    listeners.clear();
    vi.useRealTimers();
  });

  it('does not manufacture a session when both visible lists are empty, in either search scope', async () => {
    ipc.mockImplementation(async (cmd) => cmd === 'chat_v2_get_session'
      ? { id: 'sess_draft', metadata: { chatV2Draft: { hidden: true } } }
      : []);
    await search('未命名');
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryByTestId('wb-apps-chat-sess_draft')).toBeNull();
    expect(screen.getByTestId('wb-apps-empty')).toBeVisible();
    const provider = createChatProvider({
      listLaunchableApps: () => [], appName: app => app.typeId, searchCommands: () => [],
      openApp: vi.fn(), openCommand: vi.fn(), openDstu: vi.fn(), openChat,
    });
    expect(await provider.search('Untitled', new AbortController().signal)).toEqual([]);
  });

  it('withdraws completed rows immediately, coalesces mutations and opens only the refreshed message', async () => {
    const input = await search();
    const oldRow = screen.getByRole('option');
    ipc.mockImplementation(async (cmd) => cmd === 'chat_v2_search_content' ? [hit('two')] : []);
    act(() => {
      window.dispatchEvent(new Event('chat-v2:sessions-updated'));
      window.dispatchEvent(new Event('chat-v2:groups-updated'));
    });
    fireEvent.click(oldRow);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(openChat).not.toHaveBeenCalled();
    expect(oldRow).not.toBeInTheDocument();
    expect(screen.getByTestId('wb-apps-loading')).toBeVisible();
    await tick();
    expect(files).toHaveBeenCalledTimes(1);
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'chat_v2_search_content')).toHaveLength(2);
    fireEvent.click(screen.getByRole('option', { name: '讲义 新词典例句' }));
    expect(openChat).toHaveBeenCalledWith('sess_two', 'command', { messageId: 'msg_two', query: '词典' });
  });

  it('drops an in-flight read after a host group change, including on rapid A → B → A input', async () => {
    let release!: (value: unknown[]) => void;
    const slow = new Promise<unknown[]>(resolve => { release = resolve; });
    let first = true;
    ipc.mockImplementation(async (cmd) => {
      if (cmd !== 'chat_v2_search_content') return [];
      if (!first) return [hit('one')];
      first = false;
      return slow;
    });
    const input = await search();
    act(() => listeners.get('chat-v2:groups-updated')?.({ payload: 'group' }));
    await tick();
    expect(screen.getByTestId('wb-apps-chat-sess_one:msg_one')).toBeVisible();
    fireEvent.change(input, { target: { value: '课本' } });
    expect(screen.queryByRole('option')).toBeNull();
    fireEvent.change(input, { target: { value: '词典' } });
    await tick();
    await act(async () => { release([hit('stale')]); });
    expect(screen.queryByTestId('wb-apps-chat-sess_stale:msg_stale')).toBeNull();
    expect(screen.getByTestId('wb-apps-chat-sess_one:msg_one')).toBeVisible();
  });

  it('ignores sync progress and clears imported deletions on partial sync, then sees restores on focus', async () => {
    await search();
    act(() => listeners.get('data-governance-sync-progress')?.({ payload: { phase: 'downloading' } }));
    expect(screen.getByRole('option')).toBeVisible();
    ipc.mockResolvedValue([]);
    act(() => listeners.get('data-governance-sync-progress')?.({ payload: { phase: 'failed', outcome: 'partial' } }));
    expect(screen.queryByRole('option')).toBeNull();
    await tick();
    expect(screen.getByTestId('wb-apps-empty')).toBeVisible();
    ipc.mockImplementation(async (cmd) => cmd === 'chat_v2_search_sessions' ? [{ id: 'sess_back', title: '词典' }] : []);
    act(() => window.dispatchEvent(new Event('focus')));
    await tick();
    expect(screen.getByTestId('wb-apps-chat-sess_back')).toBeVisible();
    expect(files).toHaveBeenCalledTimes(3);
  });

  it('does not switch Enter to another source if the selected chat is deleted', async () => {
    files.mockResolvedValue({ ok: true, value: [{ id: 'note_1', type: 'note', name: '词典' }] });
    const input = await search();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('wb-apps-chat-sess_one:msg_one')).toHaveAttribute('aria-selected', 'true');
    ipc.mockResolvedValue([]);
    act(() => window.dispatchEvent(new Event('chat-v2:sessions-updated')));
    await tick();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(isAppsPanelOpen()).toBe(true);
    expect(input).not.toHaveAttribute('aria-activedescendant');
    expect(screen.getByTestId('wb-apps-dstu-note_1')).toBeVisible();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByTestId('wb-apps-dstu-note_1')).toHaveAttribute('aria-selected', 'true');
  });

  it('restores focus on removal and stops refreshing after closing the launcher', async () => {
    const input = await search();
    const row = screen.getByRole('option');
    act(() => { row.focus(); });
    ipc.mockResolvedValue([]);
    act(() => { window.dispatchEvent(new Event('chat-v2:sessions-updated')); });
    expect(input).toHaveFocus();
    act(closeAppsPanel);
    await tick();
    expect(listeners.size).toBe(0);
    act(() => { window.dispatchEvent(new Event('chat-v2:groups-updated')); });
    await tick();
    expect(ipc.mock.calls.filter(([cmd]) => cmd === 'chat_v2_search_content')).toHaveLength(1);
    act(openAppsPanel);
    expect(screen.getByTestId('wb-apps-search')).toHaveValue('');
    expect(screen.queryByTestId('wb-apps-chat-sess_one:msg_one')).toBeNull();
  });

  it('does not report zero matches on failure and retries in place', async () => {
    ipc.mockRejectedValue(new Error('maintenance'));
    const input = await search();
    expect(screen.queryByTestId('wb-apps-empty')).toBeNull();
    expect(screen.queryByTestId('wb-apps-footer-count')).toBeNull();
    expect(screen.queryByTestId('wb-apps-result-count')).toBeNull();
    ipc.mockImplementation(async (cmd) => cmd === 'chat_v2_search_content' ? [hit('one')] : []);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(input).toHaveValue('词典');
    expect(input).toHaveFocus();
    await tick();
    expect(screen.getByRole('option')).toBeVisible();
  });

  it('leaves composition and key repeat to the input, including when the WebView omits isComposing', async () => {
    const input = await search();
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(openChat).not.toHaveBeenCalled();
    expect(isAppsPanelOpen()).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(openChat).toHaveBeenCalledTimes(1);
  });
});

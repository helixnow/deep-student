import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { useSidebarFilterPrefs } from '../../../hooks/useSidebarFilterPrefs';
import { __resetSessionListStoreForTests, useSessionListStore } from '../../../stores/sessionListStore';
import { SessionBrowser } from '../SessionBrowser';
import type { ChatSession } from '../../../types/session';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));
vi.mock('../sessionExport', () => ({ exportSessionToFile: vi.fn(), importConversationSnapshotFromFile: vi.fn() }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
}));

const ipc = vi.mocked(invoke);
const chat = (id: string, overrides: Partial<ChatSession> = {}): ChatSession => ({
  id, title: id, mode: 'chat', createdAt: '2026-11-01', updatedAt: '2026-11-01', ...overrides,
});
const hit = (sessionId: string, blockId = sessionId) => ({
  sessionId, sessionTitle: sessionId, messageId: 'msg_' + sessionId, blockId,
  role: 'user', snippet: 'snippet_' + blockId, updatedAt: '2026-11-01',
});
const props = {
  onSelectSession: vi.fn(), onDeleteSession: vi.fn(), onCreateSession: vi.fn(), onRenameSession: vi.fn(),
};
const query = (value: string) => fireEvent.change(screen.getByRole('searchbox'), { target: { value } });

beforeEach(() => {
  __resetSessionListStoreForTests();
  useSidebarFilterPrefs.setState({ showSubagentSessions: false });
  vi.clearAllMocks();
  ipc.mockReset().mockResolvedValue([]);
});

describe('session history', () => {
  it('loads older pages, retains rows when offline and retries the same offset', async () => {
    const store = useSessionListStore.getState();
    store.setSnapshot([chat('first')], true);
    let offline = true;
    ipc.mockImplementation(async (command) => {
      if (command !== 'chat_v2_list_sessions') return [];
      if (offline) throw new Error('busy');
      return [chat('older')];
    });
    function Browser() {
      const sessions = useSessionListStore((state) => state.sessions);
      return <SessionBrowser {...props} sessions={sessions} embeddedMode />;
    }
    render(<Browser />);
    fireEvent.click(screen.getByRole('button', { name: 'page.loadMore' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('page.loadMoreSessionsFailed');
    expect(screen.getByText('first')).toBeVisible();
    offline = false;
    fireEvent.click(screen.getByRole('button', { name: 'page.loadMore' }));
    expect(await screen.findByText('older')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ipc.mock.calls.filter(([name]) => name === 'chat_v2_list_sessions').map(([, args]) => args))
      .toEqual([expect.objectContaining({ offset: 1 }), expect.objectContaining({ offset: 1 })]);
    expect(screen.queryByRole('button', { name: 'page.loadMore' })).toBeNull();
  });

  it('filters metadata hits and local rows using visibility preferences, preserving valid off-page results', async () => {
    const rows = [chat('match-child', { mode: 'subagent' }), chat('match-public')];
    ipc.mockImplementation(async (command) => command === 'chat_v2_search_sessions'
      ? [chat('match-older'), chat('match-secret', { metadata: { is_subagent: true } })] : []);
    render(<SessionBrowser {...props} sessions={rows} />);
    query('match');
    expect(await screen.findByText('match-older')).toBeVisible();
    expect(screen.queryByText('match-child')).toBeNull();
    expect(screen.queryByText('match-secret')).toBeNull();
    act(() => useSidebarFilterPrefs.getState().setShowSubagentSessions(true));
    expect(screen.getByText('match-child')).toBeVisible();
    expect(screen.getByText('match-secret')).toBeVisible();
  });

  it('discards cached backend matches on mutation so a deleted result cannot be reopened', async () => {
    let removed = false;
    ipc.mockImplementation(async (command) =>
      command === 'chat_v2_search_sessions' && !removed ? [chat('earlier')] : []);
    render(<SessionBrowser {...props} sessions={[]} />);
    query('earlier');
    expect(await screen.findByText('earlier')).toBeVisible();
    removed = true;
    act(() => { window.dispatchEvent(new Event('chat-v2:sessions-updated')); });
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(props.onSelectSession).not.toHaveBeenCalled();
    expect(await screen.findByText('browser.noResults')).toBeVisible();
  });

  it('checks unseen content hits once per session before exposing snippets or keyboard navigation', async () => {
    const rows = [chat('worker', { metadata: { is_subagent: true } })];
    const offPage = new Map([
      ['private', chat('private', { metadata: { chatV2Draft: { hidden: true, scope: 'chat:ungrouped' } } })],
      ['gone', chat('gone', { persistStatus: 'archived' })],
      ['valid', chat('valid')],
    ]);
    ipc.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_search_content') {
        return [hit('worker'), hit('private'), hit('gone'), hit('valid'), hit('valid', 'another')];
      }
      if (command === 'chat_v2_get_session') return offPage.get((args as { sessionId: string }).sessionId);
      return [];
    });
    render(<SessionBrowser {...props} sessions={rows} embeddedMode />);
    fireEvent.click(screen.getByRole('button', { name: 'search.contentMode' }));
    query('内容');
    expect(await screen.findByText('snippet_valid')).toBeVisible();
    expect(screen.queryByText('snippet_private')).toBeNull();
    expect(screen.queryByText('snippet_worker')).toBeNull();
    expect(screen.queryByText('snippet_gone')).toBeNull();
    expect(ipc.mock.calls.filter(([name]) => name === 'chat_v2_get_session')).toHaveLength(3);
    fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    expect(props.onSelectSession).toHaveBeenCalledWith('valid', { messageId: 'msg_valid', query: '内容' });
  });

  it('keeps the title draft editable after failure even across grouping changes', async () => {
    props.onRenameSession.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(true);
    render(<SessionBrowser {...props} sessions={[chat('initial')]} embeddedMode />);
    fireEvent.click(screen.getByRole('button', { name: 'page.renameSession' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '中文 draft' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(props.onRenameSession).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByRole('alert')).toHaveTextContent('page.renameFailed');
    expect(input).toHaveValue('中文 draft');
    fireEvent.click(screen.getByRole('button', { name: 'browser.groupByWorkspace' }));
    expect(screen.getByRole('textbox')).toHaveValue('中文 draft');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
    expect(screen.getByRole('button', { name: 'initial' })).toHaveFocus();
  });
});

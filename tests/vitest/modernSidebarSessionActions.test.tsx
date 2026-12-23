import React from 'react';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModernSidebar } from '@/components/ModernSidebar';
import { addAppEventListener } from '@/events';
import { ChatSessionArchiveTab } from '@/features/settings/components/data-governance/ChatSessionArchiveTab';
import { officialUiRender } from '@/ui-plugins/testing/render';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { replaceRemovedSession } from '@/features/chat/pages/replaceRemovedSession';
import { readUnsentDrafts } from '@/features/chat/core/store/queueDraftStorage';
import { globalSessionDraftLru } from '@/features/chat/components/input-bar/composerDraftAndPaste';
import { useSessionListStore, __resetSessionListStoreForTests } from '@/features/chat/stores/sessionListStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { peekPendingChatNavigation, resetChatNavigationHandshakeForTest } from '@/shared/pendingChatNavigation';
import { markChatGroupActionReady, resetPendingChatGroupActionForTest } from '@/shared/study-space/pendingGroupAction';
import { readComposerDraft, writeComposerDraft } from '@/shared/chat/composerDraftStorage';
import { LAST_ACTIVE_SESSION_KEY } from '@/shared/chat/sessionStorage';
import type { ChatSession } from '@/features/chat/types/session';

const render = officialUiRender();
const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));
vi.mock('@/command-palette/CommandPaletteProvider', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/command-palette/CommandPaletteProvider')>(),
  useCommandPalette: () => ({ openSessionSearch: vi.fn() }),
}));

const exportFile = vi.hoisted(() => vi.fn());
vi.mock('@/features/chat/components/session-browser/sessionExport', () => ({ exportSessionToFile: exportFile }));

const stamp = '2026-12-20T10:00:00Z';
const chat = (id: string, groupId?: string): ChatSession => ({
  id, groupId, title: id, mode: 'chat', createdAt: stamp, updatedAt: stamp,
});
const groups = ['math', 'art'].map((id, sortOrder) => ({
  id, name: id, sortOrder, persistStatus: 'active', createdAt: stamp, updatedAt: stamp,
  defaultSkillIds: [], pinnedResourceIds: [],
}));

let chats: ChatSession[];
const remove = vi.fn();
const archiveSession = vi.fn();
const move = vi.fn();
const renderSidebar = () => render(<ModernSidebar currentView="chat-v2" onViewChange={vi.fn()} />);

beforeEach(() => {
  __resetSessionListStoreForTests();
  useStudySpaceStore.getState().resetForTests();
  resetChatNavigationHandshakeForTest();
  resetPendingChatGroupActionForTest();
  chats = [chat('sess_a'), chat('sess_b'), chat('sess_c')];
  sessionManager.setCurrentSessionId('sess_a');
  notify.mockReset();
  remove.mockReset().mockResolvedValue(undefined);
  archiveSession.mockReset().mockResolvedValue(undefined);
  move.mockReset().mockResolvedValue(undefined);
  invoke.mockReset().mockImplementation(async (command, args) => {
    switch (command) {
      case 'chat_v2_list_sessions':
        return chats.filter(row => args.status === 'archived'
          ? row.persistStatus === 'archived'
          : row.persistStatus !== 'archived' && (args.groupId === '*' ? row.groupId : !row.groupId));
      case 'chat_v2_list_groups': return args.status === 'active' ? groups : [];
      case 'chat_v2_archive_session':
        await archiveSession(args.sessionId);
        chats = chats.map(row => row.id === args.sessionId ? { ...row, persistStatus: 'archived' } : row);
        break;
      case 'chat_v2_restore_session':
        chats = chats.map(row => row.id === args.sessionId ? { ...row, persistStatus: 'active' } : row);
        break;
      case 'chat_v2_delete_session':
        await remove(args.sessionId);
        chats = chats.filter(row => row.id !== args.sessionId);
        break;
      case 'chat_v2_move_session_to_group':
        await move(args.sessionId, args.groupId);
        chats = chats.map(row => row.id === args.sessionId ? { ...row, groupId: args.groupId ?? undefined } : row);
        break;
      default: return [];
    }
  });
});

afterEach(async () => {
  cleanup();
  sessionManager.setCurrentSessionId(null);
  await sessionManager.destroyAll();
  globalSessionDraftLru.clear();
  localStorage.clear();
  sessionStorage.clear();
});

async function confirmRemoval(id: string) {
  const row = await screen.findByRole('button', { name: id });
  row.focus();
  fireEvent.contextMenu(row, { clientX: 25, clientY: 25 });
  fireEvent.click(await screen.findByRole('menuitem', { name: '删除会话' }));
  return within(await screen.findByRole('alertdialog'));
}

function dropOn(sessionId: string, group: string) {
  const row = screen.getByRole('button', { name: sessionId });
  const target = screen.getByRole('button', { name: group });
  const data = new Map<string, string>();
  const dataTransfer = { setData: data.set.bind(data), getData: data.get.bind(data) };
  fireEvent.dragStart(row, { dataTransfer });
  fireEvent.dragOver(target, { dataTransfer });
  fireEvent.drop(target, { dataTransfer });
  fireEvent.dragEnd(row, { dataTransfer });
}

describe('mounted sidebar session actions', () => {
  it('places focus on cancel, names the target and returns to the row on Escape', async () => {
    renderSidebar();
    const dialog = await confirmRemoval('sess_a');
    const cancel = dialog.getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    const row = screen.getByRole('alertdialog').parentElement!;
    expect(within(row).queryByRole('button', { name: '置顶会话' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: '归档会话' })).not.toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toHaveAccessibleName(/sess_a/);
    fireEvent.keyDown(cancel, { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'sess_a' })).toHaveFocus();
    expect(remove).not.toHaveBeenCalled();
  });

  it('keeps a rejected streaming deletion intact, then releases only the confirmed session', async () => {
    const store = sessionManager.getOrCreate('sess_a');
    store.setState({ isDataLoaded: true });
    localStorage.setItem(LAST_ACTIVE_SESSION_KEY, 'sess_a');
    writeComposerDraft('sess_a', 'waiting');
    writeComposerDraft('draft_local_other', 'not persisted');
    remove.mockRejectedValueOnce(new Error('Cannot delete session while streaming.'));
    renderSidebar();
    const first = await confirmRemoval('sess_a');
    fireEvent.click(first.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', 'Cannot delete session while streaming.'));
    expect(sessionManager.get('sess_a')).toBe(store);
    expect(store.getState().isDataLoaded).toBe(true);
    expect(readComposerDraft('sess_a')).toEqual('waiting');
    expect(localStorage.getItem(LAST_ACTIVE_SESSION_KEY)).toBe('sess_a');
    expect(peekPendingChatNavigation()).toBeNull();

    const retry = await confirmRemoval('sess_a');
    fireEvent.click(retry.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(sessionManager.has('sess_a')).toBe(false));
    expect(remove).toHaveBeenCalledTimes(2);
    expect(readComposerDraft('sess_a')).toBeNull();
    expect(readComposerDraft('draft_local_other')).toBe('not persisted');
    expect(localStorage.getItem(LAST_ACTIVE_SESSION_KEY)).toBeNull();
    expect(peekPendingChatNavigation()).toMatchObject({ sessionId: 'sess_b' });
    expect(screen.getByRole('button', { name: 'sess_b' })).toHaveAttribute('aria-current', 'page');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'sess_a' })).toBeNull());
    expect(screen.getByRole('button', { name: 'sess_b' })).toHaveFocus();
  });

  it.each(['resolve', 'reject'])('retiring a deleted chat discards its preparing item even on late %s', async outcome => {
    const store = sessionManager.getOrCreate('sess_a');
    const other = sessionManager.getOrCreate('sess_c');
    other.getState().retainUnsentDraft('keep', [], []);
    const state = store.getState();
    let finish!: () => void;
    state.setSendCallback(() => new Promise<void>((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve() : reject(new Error('late'));
    }));
    const preparing = store.getState().sendMessage('preparing', []);
    store.getState().retainUnsentDraft('unsent', [], []);
    store.getState().enqueueMessage('next', [], []);
    store.setState({ inputValue: 'editor text' });
    expect(readUnsentDrafts('sess_a').map(row => row.content)).toEqual(['unsent', 'preparing', 'next']);
    renderSidebar();
    const dialog = await confirmRemoval('sess_a');
    fireEvent.click(dialog.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(sessionManager.has('sess_a')).toBe(false));
    finish();
    if (outcome === 'reject') await expect(preparing).rejects.toThrow('late');
    else await preparing;
    // A detached editor may still have its own recovery/error handler.
    store.getState().retainUnsentDraft('too late', [], []);
    expect(readUnsentDrafts('sess_a')).toEqual([]);
    expect(sessionStorage.getItem('dstu.chatv2.draft.sess_a.queue')).toBeNull();
    expect(store.getState().inputValue).toBe('');
    expect(readUnsentDrafts('sess_c').map(row => row.content)).toEqual(['keep']);
  });

  it('honors a later click even if the previous chat is still current during a refresh', async () => {
    let finish!: () => void;
    remove.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    renderSidebar();
    const dialog = await confirmRemoval('sess_a');
    fireEvent.click(dialog.getByRole('button', { name: '删除' }));
    const laterChoice = screen.getByRole('button', { name: 'sess_c' });
    laterChoice.focus();
    fireEvent.click(laterChoice);
    fireEvent(window, new CustomEvent('chat-v2:sessions-updated'));
    await act(async () => finish());
    expect(peekPendingChatNavigation()).toMatchObject({ sessionId: 'sess_c' });
    expect(screen.getByRole('button', { name: 'sess_c' })).toHaveAttribute('aria-current', 'page');
    expect(laterChoice).toHaveFocus();
  });

  it('requires an explicit archive confirmation, coalesces repeats and resets the action on rejection', async () => {
    let fail!: (error: Error) => void;
    archiveSession.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    renderSidebar();
    const [button] = await screen.findAllByRole('button', { name: '归档会话' });
    button.focus();
    fireEvent.click(button);
    expect(archiveSession).not.toHaveBeenCalled();
    expect(button).toHaveAccessibleName('确认归档会话');
    fireEvent.click(button);
    fireEvent.click(button);
    expect(archiveSession.mock.calls).toEqual([['sess_a']]);
    await act(async () => fail(new Error('busy')));
    expect(notify).toHaveBeenCalledWith('error', 'busy');
    expect(button).toHaveAccessibleName('归档会话');
    expect(button).toHaveFocus();
    fireEvent.click(button);
    expect(archiveSession).toHaveBeenCalledTimes(1);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'sess_a' })).toBeNull());
    expect(archiveSession.mock.calls).toEqual([['sess_a'], ['sess_a']]);
    expect(screen.getByRole('button', { name: 'sess_b' })).toHaveFocus();
  });

  it('ignores duplicate deletes and keeps a separately rejected row and its draft', async () => {
    let finish!: () => void;
    let fail!: (error: Error) => void;
    remove.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }))
      .mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    writeComposerDraft('sess_a', 'delete');
    writeComposerDraft('sess_b', 'keep');
    renderSidebar();
    const first = await confirmRemoval('sess_a');
    expect(remove).not.toHaveBeenCalled();
    fireEvent.click(first.getByRole('button', { name: '删除' }));
    const again = await confirmRemoval('sess_a');
    fireEvent.click(again.getByRole('button', { name: '删除' }));
    expect(remove.mock.calls).toEqual([['sess_a']]);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    const second = await confirmRemoval('sess_b');
    fireEvent.click(second.getByRole('button', { name: '删除' }));
    expect(remove.mock.calls).toEqual([['sess_a'], ['sess_b']]);
    await act(async () => finish());
    expect(peekPendingChatNavigation()).toMatchObject({ sessionId: 'sess_c' });
    await act(async () => fail(new Error('busy')));
    expect(notify).toHaveBeenCalledWith('error', 'busy');
    expect(screen.getByRole('button', { name: 'sess_b' })).toHaveFocus();
    expect(readComposerDraft('sess_b')).toBe('keep');
    expect(readComposerDraft('sess_a')).toBeNull();
    expect(screen.getByRole('button', { name: 'sess_c' })).toHaveAttribute('aria-current', 'page');
  });

  it('queues a return to the original folder before the first drop completes', async () => {
    chats = [chat('sess_a', 'math')];
    let finish!: () => void;
    move.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }));
    renderSidebar();
    await screen.findByRole('button', { name: 'sess_a' });
    dropOn('sess_a', 'art');
    dropOn('sess_a', 'math');
    expect(move.mock.calls).toEqual([['sess_a', 'art']]);
    await act(async () => finish());
    expect(move.mock.calls).toEqual([['sess_a', 'art'], ['sess_a', 'math']]);
    expect(useSessionListStore.getState().sessions[0].groupId).toBe('math');
  });

  it('continues after a rejected move and lets another row move independently', async () => {
    chats = [chat('sess_a', 'math'), chat('sess_b', 'math')];
    let fail!: (error: Error) => void;
    move.mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    renderSidebar();
    await screen.findByRole('button', { name: 'sess_a' });
    dropOn('sess_a', 'art');
    dropOn('sess_a', 'math');
    dropOn('sess_b', 'art');
    expect(move.mock.calls).toEqual([['sess_a', 'art'], ['sess_b', 'art']]);
    await act(async () => fail(new Error('destination busy')));
    expect(notify).toHaveBeenCalledWith('error', 'destination busy');
    expect(move.mock.calls).toEqual([['sess_a', 'art'], ['sess_b', 'art'], ['sess_a', 'math']]);
    expect(useSessionListStore.getState().sessions.map(row => [row.id, row.groupId])).toEqual([
      ['sess_a', 'math'], ['sess_b', 'art'],
    ]);
  });

  it('focuses new chat when only a hidden draft and a different space remain', async () => {
    const draft = { ...chat('sess_draft'), metadata: { chatV2Draft: { hidden: true, version: 1 } } };
    chats = [chat('sess_a'), chat('sess_b', 'art')];
    writeComposerDraft(draft.id, 'hidden');
    writeComposerDraft('draft_local_keep', 'local');
    renderSidebar();
    const first = await confirmRemoval('sess_a');
    // By-id navigation can add an older record with no draft scope to the list.
    act(() => useSessionListStore.getState().setSessions(rows => [draft, ...rows]));
    expect(screen.queryByRole('button', { name: draft.id })).toBeNull();
    fireEvent.click(first.getByRole('button', { name: '删除' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'sess_a' })).toBeNull());
    expect(screen.getByRole('button', { name: '新会话' })).toHaveFocus();
    expect(peekPendingChatNavigation()).toBeNull();
    expect(readComposerDraft('draft_local_keep')).toBe('local');
    expect(readComposerDraft(draft.id)).toBe('hidden');
    const groupAction = vi.fn();
    const stop = addAppEventListener('modern-sidebar:group-action', groupAction, { once: true });
    const release = markChatGroupActionReady();
    release();
    stop();
    expect(groupAction).toHaveBeenCalledWith(
      { action: 'create-session', groupId: null, replacingSessionId: 'sess_a' }, expect.any(CustomEvent),
    );
  });

  it('keeps the last pending removal out of the chat page replacement after replay', async () => {
    chats = [chat('sess_a'), chat('sess_b')];
    let finish!: () => void;
    let fail!: (error: Error) => void;
    remove.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve; }))
      .mockReturnValueOnce(new Promise<void>((_, reject) => { fail = reject; }));
    renderSidebar();
    for (const id of ['sess_a', 'sess_b']) {
      const dialog = await confirmRemoval(id);
      fireEvent.click(dialog.getByRole('button', { name: '删除' }));
    }
    await act(async () => finish());
    const groupAction = vi.fn();
    const stop = addAppEventListener('modern-sidebar:group-action', groupAction, { once: true });
    const release = markChatGroupActionReady();
    release();
    stop();
    const { replacingSessionId, pendingRemovalIds } = groupAction.mock.calls[0][0];
    const select = vi.fn();
    await replaceRemovedSession({
      isCurrent: () => replacingSessionId === 'sess_a',
      sessions: () => useSessionListStore.getState().sessions,
      pendingRemoval: new Set([replacingSessionId, ...(pendingRemovalIds ?? [])]),
      getDraft: async () => chat('draft_local_new'),
      select,
    });
    await act(async () => fail(new Error('busy')));
    expect(select.mock.calls).toEqual([['draft_local_new']]);
    expect(screen.getByRole('button', { name: 'sess_b' })).toBeInTheDocument();
    expect(notify).toHaveBeenCalledWith('error', 'busy');
  });

  it('exports the right-clicked thread even when another thread is active', async () => {
    renderSidebar();
    const row = await screen.findByRole('button', { name: 'sess_b' });
    fireEvent.contextMenu(row, { clientX: 25, clientY: 25 });
    fireEvent.click(await screen.findByText('导出会话'));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Markdown' }));
    expect(exportFile).toHaveBeenCalledWith({ sessionId: 'sess_b', title: 'sess_b', format: 'markdown' });
  });

  it('restores an archive with the draft intact, and releases the cache on settings deletion', async () => {
    const store = sessionManager.getOrCreate('sess_a');
    writeComposerDraft('sess_a', 'remember this');
    globalSessionDraftLru.setDraft('sess_a', { text: 'remember this' });
    const sidebar = renderSidebar();
    const archive = async () => {
      const row = await screen.findByRole('button', { name: 'sess_a' });
      fireEvent.contextMenu(row, { clientX: 25, clientY: 25 });
      fireEvent.click(await screen.findByRole('menuitem', { name: '归档线程' }));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'sess_a' })).not.toBeInTheDocument());
    };
    await archive();
    expect(sessionManager.get('sess_a')).toBe(store);
    expect(readComposerDraft('sess_a')).toEqual('remember this');
    const settings = render(<ChatSessionArchiveTab />);
    fireEvent.click(await screen.findByRole('button', { name: '恢复' }));
    await screen.findByRole('button', { name: 'sess_a' });
    expect(globalSessionDraftLru.getDraft('sess_a')?.text).toBe('remember this');
    settings.unmount();
    await archive();
    sidebar.unmount();
    render(<ChatSessionArchiveTab />);
    fireEvent.click(await screen.findByRole('button', { name: '永久删除' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(sessionManager.has('sess_a')).toBe(false));
    expect(readComposerDraft('sess_a')).toBeNull();
    expect(globalSessionDraftLru.getDraft('sess_a')).toBeNull();
  });
});

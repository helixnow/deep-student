import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatSessionArchiveTab } from '@/features/settings/components/data-governance/ChatSessionArchiveTab';

const { invoke, notify } = vi.hoisted(() => ({ invoke: vi.fn(), notify: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notify }));

const remote = vi.hoisted(() => new Map<string, () => void>());
vi.mock('@tauri-apps/api/event', () => ({
  listen: async (event: string, callback: () => void) => {
    remote.set(event, callback);
    return () => remote.delete(event);
  },
}));

const makeSession = (id: string) => ({
  id, mode: 'chat', title: id, persistStatus: 'archived', updatedAt: '2026-12-20T08:00:00Z',
});

const first = makeSession('sess_alpha');
const second = makeSession('sess_beta');
const group = {
  id: 'group_1', name: '课程一', sortOrder: 1, persistStatus: 'archived', updatedAt: first.updatedAt,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const list = vi.fn();
const groups = vi.fn();
const action = vi.fn();

beforeEach(() => {
  notify.mockReset();
  list.mockReset().mockResolvedValue([first, second]);
  groups.mockReset().mockResolvedValue([]);
  action.mockReset().mockResolvedValue(undefined);
  invoke.mockReset().mockImplementation((command, args) => {
    if (command === 'chat_v2_list_sessions') return list(args);
    if (command === 'chat_v2_list_groups') return groups(args);
    return action(command, args);
  });
});

afterEach(() => {
  sessionStorage.clear();
  localStorage.clear();
});

describe('archived chat actions', () => {
  it('keeps the other device’s restore when a local action completes during a refresh', async () => {
    const pending = deferred<void>();
    const read = deferred<unknown[]>();
    list.mockResolvedValueOnce([first, second]).mockReturnValueOnce(read.promise).mockResolvedValue([]);
    action.mockReturnValueOnce(pending.promise);
    render(<ChatSessionArchiveTab />);
    fireEvent.click((await screen.findAllByRole('button', { name: '恢复' }))[0]);
    await act(async () => { remote.get('chat-v2:sessions-updated')!(); });
    await act(async () => pending.resolve());
    await act(async () => read.resolve([first]));
    expect(await screen.findByText('暂无归档会话')).toBeInTheDocument();
  });

  it('clears a pending delete confirmation on reconnect and remote changes', async () => {
    list.mockResolvedValue([first]);
    render(<ChatSessionArchiveTab />);
    const button = await screen.findByRole('button', { name: '永久删除' });
    fireEvent.click(button);
    expect(button).toHaveAccessibleName('确认删除');
    await act(async () => { window.dispatchEvent(new Event('ds-webui-reconnected')); });
    expect(button).toHaveAccessibleName('永久删除');
    fireEvent.click(button);
    await act(async () => { remote.get('chat-v2:sessions-updated')!(); });
    expect(button).toHaveAccessibleName('永久删除');
    expect(action).not.toHaveBeenCalled();
  });

  it('updates an open archive after a restore on another device', async () => {
    render(<ChatSessionArchiveTab />);
    expect(await screen.findByText(first.title)).toBeInTheDocument();
    list.mockResolvedValueOnce([second]);
    await act(async () => { remote.get('chat-v2:sessions-updated')!(); });
    expect(screen.queryByText(first.title)).not.toBeInTheDocument();
    expect(screen.getByText(second.title)).toBeInTheDocument();
  });

  it('ignores an older window refresh and its failure after a later return', async () => {
    const old = deferred<unknown[]>();
    list.mockReturnValueOnce(old.promise).mockResolvedValueOnce([second]);
    render(<ChatSessionArchiveTab />);
    fireEvent.focus(window);
    expect(await screen.findByText(second.title)).toBeInTheDocument();
    await act(async () => old.reject(new Error('late network error')));
    expect(notify).not.toHaveBeenCalled();
    expect(screen.queryByText('加载归档会话失败')).not.toBeInTheDocument();
    expect(screen.getByText(second.title)).toBeInTheDocument();
  });

  it('never brings back a restored session when the earlier archive list arrives late', async () => {
    const stale = deferred<unknown[]>();
    list.mockResolvedValueOnce([first]).mockReturnValueOnce(stale.promise).mockResolvedValue([]);
    render(<ChatSessionArchiveTab />);
    const restore = await screen.findByRole('button', { name: '恢复' });
    fireEvent.focus(window);
    expect(list).toHaveBeenCalledTimes(2);
    fireEvent.click(restore);
    await screen.findByText('暂无归档会话');
    await act(async () => stale.resolve([first]));
    expect(screen.queryByText(first.title)).not.toBeInTheDocument();
    expect(screen.getByText('暂无归档会话')).toBeInTheDocument();
  });

  it('keeps each session locked until its own write settles and retries only the failed one', async () => {
    const pending = deferred<void>();
    action.mockReturnValueOnce(pending.promise);
    render(<ChatSessionArchiveTab />);
    const [restoreFirst, restoreSecond] = await screen.findAllByRole('button', { name: '恢复' });
    fireEvent.click(restoreFirst);
    fireEvent.click(restoreSecond);
    await waitFor(() => expect(screen.queryByText(second.title)).not.toBeInTheDocument());
    expect(restoreFirst).toBeDisabled();
    fireEvent.click(restoreFirst);
    expect(action).toHaveBeenCalledTimes(2);
    await act(async () => pending.reject(new Error('offline')));
    expect(restoreFirst).toBeEnabled();
    expect(notify).toHaveBeenCalledWith('error', '恢复会话失败', 'offline');
    fireEvent.click(restoreFirst);
    await screen.findByText('暂无归档会话');
    expect(action).toHaveBeenCalledTimes(3);
    expect(action).toHaveBeenLastCalledWith('chat_v2_restore_session', { sessionId: first.id });
  });

  it('keeps the archive out of the empty state on a group error and retries in place', async () => {
    list.mockResolvedValue([]);
    let offline = true;
    groups.mockImplementation(async ({ status }) => {
      if (status !== 'archived') return [];
      if (offline) throw new Error('offline');
      return [group];
    });
    render(<ChatSessionArchiveTab />);
    const alert = await screen.findByRole('alert');
    expect(screen.queryByText('暂无归档会话')).not.toBeInTheDocument();
    offline = false;
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    await screen.findByText(group.name);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(groups.mock.calls.filter(([args]) => args.status === 'archived')).toHaveLength(2);
  });

  it('does not restore or delete a child independently during a group action', async () => {
    list.mockResolvedValue([{ ...first, groupId: group.id }]);
    groups.mockImplementation(async ({ status }) => status === 'archived' ? [group] : []);
    const pending = deferred<void>();
    action.mockReturnValueOnce(pending.promise);
    render(<ChatSessionArchiveTab />);
    const restore = await screen.findAllByRole('button', { name: '恢复课题' });
    fireEvent.click(restore[1]);
    const remove = screen.getByRole('button', { name: '永久删除' });
    expect(remove).toBeDisabled();
    expect(restore[0]).toBeDisabled();
    expect(action).toHaveBeenCalledWith('chat_v2_restore_group', { groupId: group.id });
    await act(async () => pending.reject(new Error('busy')));
    expect(remove).toBeEnabled();
  });

  it('cleans up only locally held children confirmed gone after a group deletion', async () => {
    const rows = [first, second, makeSession('sess_unknown'), makeSession('sess_no_local_data')];
    list.mockResolvedValueOnce(rows.map(row => ({ ...row, groupId: group.id }))).mockResolvedValue([]);
    groups.mockImplementation(async ({ status }) => status === 'archived' && !action.mock.calls.length ? [group] : []);
    for (const row of rows.slice(0, 3)) sessionStorage.setItem('dstu.chatv2.draft.' + row.id, row.id);
    action.mockImplementation(async (command, args) => {
      if (command === 'chat_v2_delete_group') return null;
      if (command !== 'chat_v2_get_session') throw new Error(command);
      if (args.sessionId === first.id) return null;
      if (args.sessionId === second.id) return { ...second, groupId: 'another' };
      throw new Error('offline');
    });
    render(<ChatSessionArchiveTab />);
    fireEvent.click(await screen.findByRole('button', { name: '永久删除课题' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除课题' }));
    await screen.findByText('暂无归档会话');
    expect(sessionStorage.getItem('dstu.chatv2.draft.' + first.id)).toBeNull();
    expect(sessionStorage.getItem('dstu.chatv2.draft.' + second.id)).toBe(second.id);
    expect(sessionStorage.getItem('dstu.chatv2.draft.sess_unknown')).toBe('sess_unknown');
    expect(action.mock.calls.filter(([cmd]) => cmd === 'chat_v2_get_session')).toHaveLength(3);
    expect(notify).toHaveBeenCalledWith('success', '课题及其归档会话已永久删除');
  });

  it('requires fresh confirmation after Escape and after a rejection, clearing only the deleted draft', async () => {
    list.mockResolvedValue([first]);
    const key = 'dstu.chatv2.draft.' + first.id;
    const unrelated = 'dstu.chatv2.draft.draft_local_keep';
    sessionStorage.setItem(key, '草稿');
    sessionStorage.setItem(key + '.pastes', '["copy"]');
    sessionStorage.setItem(key + '.queue', '["pending"]');
    sessionStorage.setItem(unrelated, '未落库');
    localStorage.setItem('chat-v2-last-session-id', first.id);
    action.mockRejectedValueOnce(new Error('busy'));
    render(<ChatSessionArchiveTab />);
    const remove = await screen.findByRole('button', { name: '永久删除' });
    remove.focus();
    fireEvent.click(remove);
    fireEvent.keyDown(remove, { key: 'Escape' });
    expect(remove).toHaveAccessibleName('永久删除');
    expect(remove).toHaveFocus();
    expect(action).not.toHaveBeenCalled();
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', '永久删除失败', 'busy'));
    expect(remove).toHaveAccessibleName('永久删除');
    expect(sessionStorage.getItem(key)).toBe('草稿');
    expect(sessionStorage.getItem(key + '.queue')).toBe('["pending"]');
    expect(localStorage.getItem('chat-v2-last-session-id')).toBe(first.id);
    fireEvent.click(remove);
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await screen.findByText('暂无归档会话');
    expect(sessionStorage.getItem(key)).toBeNull();
    expect(sessionStorage.getItem(key + '.pastes')).toBeNull();
    expect(sessionStorage.getItem(key + '.queue')).toBeNull();
    expect(sessionStorage.getItem(unrelated)).toBe('未落库');
    expect(localStorage.getItem('chat-v2-last-session-id')).toBeNull();
    expect(action).toHaveBeenCalledTimes(2);
  });
});

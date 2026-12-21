import React from 'react';
import { flushSync } from 'react-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { emitDstuFolderChange } from '@/dstu/folderEvents';
import { QuickAssistantWindow } from '../QuickAssistantWindow';
import {
  initializeQuickAssistantMainBridge,
  QUICK_ASSISTANT_OPEN_TARGET_EVENT,
  QUICK_ASSISTANT_SHOWN_EVENT,
} from '../window';

type Handler = (event: { payload: unknown }) => void;
const { messages, files, events, send, save, focusHandlers, hide } = vi.hoisted(() => ({
  messages: vi.fn(),
  files: vi.fn(),
  events: new Map<string, Set<Handler>>(),
  send: vi.fn(),
  save: vi.fn(),
  focusHandlers: new Set<Handler>(),
  hide: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: async (cmd: string, args: unknown) => {
    if (cmd === 'chat_v2_search_content') return messages(args);
    if (cmd === 'quick_assistant_hide') return hide();
    if (cmd === 'get_setting') return 'false';
    return [];
  },
}));
vi.mock('@tauri-apps/api/event', () => ({
  emitTo: send,
  listen: async (name: string, handler: Handler) => {
    const group = events.get(name) ?? new Set();
    group.add(handler);
    events.set(name, group);
    return () => group.delete(handler);
  },
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({
    onFocusChanged: async (handler: Handler) => {
      focusHandlers.add(handler);
      return () => focusHandlers.delete(handler);
    },
  }),
}));
vi.mock('@tauri-apps/api/webviewWindow', () => ({
  WebviewWindow: { getByLabel: async () => null },
}));
vi.mock('@tauri-apps/plugin-clipboard-manager', () => ({ readText: async () => '', writeText: vi.fn() }));
vi.mock('@/utils/shared', () => ({ isTauriRuntime: true }));
vi.mock('@/hooks/useTheme', () => ({ default: () => ({ isDarkMode: false }) }));
vi.mock('@/hooks/useAppInitialization', () => ({ initializeFontSetting: vi.fn() }));
vi.mock('@/utils/sidebarTranslucency', () => ({ syncNativeWindowAppearance: vi.fn() }));
vi.mock('@/dstu/api', () => ({ dstu: { search: files } }));
vi.mock('@/features/todo/api', () => ({ ensureInbox: save, getActiveTodoSummary: async () => null }));
vi.mock('@/services/ankiApiAdapter', () => ({ ankiApiAdapter: {} }));
vi.mock('@/features/flashcards/store/fsrsReviewStore', () => ({ mapFsrsRow: vi.fn() }));
vi.mock('../QuickMarkdown', () => ({ default: () => null }));

function emit(name: string, payload: unknown = null) {
  act(() => events.get(name)?.forEach(handler => handler({ payload })));
}
const hit = (id: number) => ({
  sessionId: 'sess_study', messageId: 'm' + id, blockId: 'b' + id, sessionTitle: '例句',
  snippet: '第' + id + '条 <mark>词典</mark> &lt;img&gt; &amp; 语法',
});
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(280); });

async function search(inline = false) {
  render(<QuickAssistantWindow />);
  if (!inline) fireEvent.click(screen.getAllByRole('option')[0]);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: ' 词典 ' } });
  await tick();
  return input;
}

describe('assistant learning record search', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    send.mockReset().mockResolvedValue(undefined);
    save.mockReset();
    hide.mockReset();
    messages.mockReset().mockResolvedValue([hit(1), hit(2)]);
    files.mockReset().mockResolvedValue({ ok: true, value: [] });
  });
  afterEach(async () => {
    await vi.dynamicImportSettled();
    cleanup();
    events.clear();
    focusHandlers.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reads a plain-text preview and opens the exact selected message once', async () => {
    const input = await search();
    const row = screen.getAllByRole('option')[1];
    expect(row).toHaveTextContent('第2条 词典 <img> & 语法');
    expect(row.querySelector('img')).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(row).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Enter', repeat: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, {
      kind: 'session', id: 'sess_study', target: { messageId: 'm2', query: '词典' },
    });
  });

  it('withdraws the full list in a pinned window and does not substitute another message after a deletion', async () => {
    const input = await search();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    messages.mockResolvedValue([hit(1)]);
    emit('chat-v2:sessions-updated');
    expect(screen.queryByRole('option')).toBeNull();
    await tick();
    expect(screen.getAllByRole('option')).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm1', query: '词典' },
    }));
  });

  it('refreshes on re-show and never retargets an inline selection to a save action', async () => {
    const input = await search(true);
    const record = screen.getByText(/第2条/).closest('[role=option]')!;
    fireEvent.mouseMove(record);
    expect(record).toHaveAttribute('aria-selected', 'true');
    messages.mockResolvedValue([]);
    emit(QUICK_ASSISTANT_SHOWN_EVENT);
    expect(screen.queryByText(/第2条/)).toBeNull();
    await tick();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(save).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(messages).toHaveBeenCalledTimes(2);
  });

  it('guards IME conversion in full search, including code 229 and incomplete browser composition flags', async () => {
    const input = await search();
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.compositionEnd(input);
    expect(send).not.toHaveBeenCalled();
    expect(input).toBeInTheDocument();
  });

  it('keeps IME confirmation from opening a hovered inline record', async () => {
    const input = await search(true);
    fireEvent.mouseMove(screen.getByText(/第1条/));
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.compositionEnd(input);
    expect(send).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('offers in-place retry on inline history failure and keeps the file and query', async () => {
    files.mockResolvedValue({ ok: true, value: [{ id: 'note_1', name: '讲义', path: '/课本/note_1', type: 'note' }] });
    messages.mockRejectedValue(new Error('offline'));
    const input = await search(true);
    expect(screen.getByText('讲义')).toBeVisible();
    messages.mockResolvedValue([hit(1)]);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue(' 词典 ');
    expect(screen.getByText('讲义')).toBeVisible();
    await tick();
    expect(screen.getByText(/第1条/)).toBeVisible();
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
  });

  it('ignores a delayed old query and keeps the sixth block selected across an in-place refresh', async () => {
    let release!: (rows: unknown[]) => void;
    messages.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const input = await search();
    const rows = Array.from({ length: 12 }, (_, i) => hit(i + 1));
    messages.mockResolvedValue(rows);
    fireEvent.change(input, { target: { value: '语法' } });
    await tick();
    await act(async () => { release([hit(99)]); });
    expect(screen.getAllByRole('option')).toHaveLength(12);
    for (let i = 0; i < 5; i++) fireEvent.keyDown(input, { key: 'ArrowDown' });
    messages.mockResolvedValue(rows.slice(1));
    emit('data-governance-sync-progress', { phase: 'completed' });
    await tick();
    expect(screen.getAllByRole('option')[4]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm6', query: '语法' },
    }));
  });

  it('keeps a failed jump recoverable and clears the error on the next query', async () => {
    const input = await search();
    send.mockRejectedValueOnce(new Error('window unavailable'));
    await act(async () => { fireEvent.click(screen.getAllByRole('option')[1]); });
    expect(screen.getByRole('alert')).toHaveTextContent('操作失败');
    expect(input).toHaveValue(' 词典 ');
    send.mockRejectedValueOnce(new Error('window still unavailable'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    expect(send).toHaveBeenLastCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm2', query: '词典' },
    }));
    expect(input).toHaveFocus();
    expect(screen.getByRole('alert')).toBeVisible();
    fireEvent.change(input, { target: { value: '例句' } });
    expect(screen.queryByRole('alert')).toBeNull();
    await tick();
    fireEvent.click(screen.getAllByRole('option')[0]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('forwards main-window mutations to the assistant without any session data, until disposed', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const stop = await initializeQuickAssistantMainBridge();
    try {
      window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated', { detail: { id: 'sess_private' } }));
      expect(send).toHaveBeenCalledWith('quick-assistant', 'chat-v2:sessions-updated', null);
    } finally {
      stop();
    }
    window.dispatchEvent(new Event('chat-v2:sessions-updated'));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('revokes a moved file before Enter and opens only its new path after a refresh', async () => {
    const file = { id: 'note_1', name: '词典', type: 'note', path: '/before/note_1' };
    files.mockResolvedValue({ ok: true, value: [file] });
    const input = await search();
    const old = screen.getAllByRole('option')[0];
    files.mockResolvedValue({ ok: true, value: [{ ...file, path: '/after/note_1' }] });
    emit('dstu:change', { type: 'moved', path: '/after/note_1' });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.click(old);
    expect(send).not.toHaveBeenCalled();
    expect(old).not.toBeInTheDocument();
    await tick();
    expect(input).toHaveFocus();
    const fresh = screen.getAllByRole('option')[0];
    fireEvent.touchStart(fresh);
    fireEvent.touchEnd(fresh);
    fireEvent.click(fresh);
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, {
      kind: 'resource', id: 'note_1', path: '/after/note_1',
    });
  });

  it('drops an outdated inline hit when a rebuild ends, ignoring per-chunk progress', async () => {
    files.mockResolvedValue({ ok: true, value: [{ id: 'file_1', name: 'old.pdf', type: 'file' }] });
    const input = await search(true);
    fireEvent.mouseMove(screen.getByText('old.pdf'));
    emit('vfs-index-progress', { type: 'agent_rebuild_progress', progress: 100 });
    await tick();
    expect(files).toHaveBeenCalledTimes(1);
    files.mockResolvedValue({ ok: true, value: [] });
    emit('vfs-index-progress', { type: 'agent_rebuild_completed' });
    expect(screen.queryByText('old.pdf')).toBeNull();
    await tick();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(files).toHaveBeenCalledTimes(2);
  });

  it('forwards folder changes across windows without exposing names or ids', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const stop = await initializeQuickAssistantMainBridge();
    try {
      emitDstuFolderChange({ kind: 'folder-renamed', folderId: 'folder_private' });
      expect(send).toHaveBeenCalledWith('quick-assistant', expect.any(String), null);
    } finally {
      stop();
    }
    emitDstuFolderChange({ kind: 'folder-deleted', folderId: 'folder_private' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('returns keyboard focus to the query when a focused result disappears', async () => {
    const input = await search();
    const row = screen.getAllByRole('option')[1];
    act(() => row.focus());
    expect(row).toHaveFocus();
    messages.mockResolvedValue([hit(1)]);
    emit('chat-v2:sessions-updated');
    expect(input).toHaveFocus();
    await tick();
    expect(input).not.toHaveAttribute('aria-activedescendant');
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([true, false])('activates a directly focused record without a preceding mouse move (inline=%s)', async inline => {
    const input = await search(inline);
    const row = screen.getByText(/第2条/).closest<HTMLElement>('[role="option"]')!;
    act(() => row.focus());
    expect(row).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', row.id);
    fireEvent.keyDown(row, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm2', query: '词典' },
    }));
  });

  it('does not execute a previous match by touch while a new Chinese query is composing', async () => {
    const input = await search();
    const row = screen.getAllByRole('option')[0];
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '词典翻译' } });
    fireEvent.click(row);
    expect(send).not.toHaveBeenCalled();
    fireEvent.compositionEnd(input);
    await tick();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm1', query: '词典翻译' },
    }));
  });

  it('keeps arrow selection and Enter on the same result when leaving toolbar controls', async () => {
    const input = await search();
    const pin = screen.getByRole('button', { name: 'window.pin' });
    pin.focus();
    fireEvent.keyDown(pin, { key: 'ArrowDown' });
    expect(input).toHaveFocus();
    expect(screen.getAllByRole('option')[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(document.activeElement!, { key: 'Enter' });
    expect(send).toHaveBeenCalledWith('main', QUICK_ASSISTANT_OPEN_TARGET_EVENT, expect.objectContaining({
      target: { messageId: 'm2', query: '词典' },
    }));
  });

  it('disposes late subscriptions when a window closes before installation resolves', async () => {
    const { unmount } = render(<QuickAssistantWindow />);
    unmount();
    await tick();
    expect(events.get(QUICK_ASSISTANT_SHOWN_EVENT)?.size).toBe(0);
    expect(focusHandlers.size).toBe(0);
  });

  it('does not let a previous focus listener hide a newly pinned assistant', async () => {
    render(<QuickAssistantWindow />);
    fireEvent.click(screen.getByRole('button', { name: 'window.pin' }));
    await tick();
    await tick();
    act(() => focusHandlers.forEach(handler => handler({ payload: false })));
    expect(hide).not.toHaveBeenCalled();
    expect(focusHandlers.size).toBe(1);
  });

  it('does not take focus back from a control selected after opening search', async () => {
    render(<QuickAssistantWindow />);
    fireEvent.click(screen.getAllByRole('option')[0]);
    const pin = screen.getByRole('button', { name: 'window.pin' });
    pin.focus();
    await tick();
    expect(pin).toHaveFocus();
  });

  it('never revives completed rows when a cleared term is retyped before the next paint', async () => {
    const input = await search();
    messages.mockResolvedValue([hit(3)]);
    // Two discrete input commits can precede React's passive state cleanup.
    act(() => {
      flushSync(() => fireEvent.change(input, { target: { value: '' } }));
      expect(screen.queryByRole('option')).toBeNull();
      flushSync(() => fireEvent.change(input, { target: { value: '词典' } }));
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(screen.queryByRole('option')).toBeNull();
    });
    expect(send).not.toHaveBeenCalled();
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-busy', 'true');
    await tick();
    expect(screen.getByRole('option')).toHaveTextContent('第3条');
    expect(messages).toHaveBeenCalledTimes(2);
  });
});

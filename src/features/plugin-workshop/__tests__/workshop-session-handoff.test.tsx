import '@testing-library/jest-dom/vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import type { ChatToolResultProps } from '@/ui-kernel/contracts/chat';
import { createChatStore } from '@/features/chat/core/store/createChatStore';
import { workshopSessions } from '@/features/chat/workshop';
import { writeComposerDraft, writePastedContents } from '@/shared/chat/composerDraftStorage';
import { globalSessionDraftLru } from '@/features/chat/components/input-bar/composerDraftAndPaste';
import { createWorkshopIntegration } from '../integration';
import { WorkshopComposer } from '../WorkshopComposer';
import type { WorkshopAdapter, WorkshopItem } from '../types';

const chat = vi.hoisted(() => ({
  invoke: vi.fn(), getStore: vi.fn(), acquire: vi.fn(), getAdapter: vi.fn(), wait: vi.fn(), release: vi.fn(),
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: chat.invoke, convertFileSrc: (s: string) => s }));
vi.mock('@/features/chat/core/session/sessionManager', () => ({ sessionManager: { getOrCreate: chat.getStore } }));
vi.mock('@/features/chat/adapters/AdapterManager', () => ({
  adapterManager: { getOrCreate: chat.acquire, get: chat.getAdapter, waitForListenersReady: chat.wait, release: chat.release },
}));
vi.mock('react-i18next', async () => (await import('../../plugin-manager/__tests__/i18nMock')).i18nMock());

const id = 'sess_workshop';
const item: WorkshopItem = {
  id: 'workshop.calendar', name: '日历', phase: 'installed', proposalId: 'p1', revision: 4,
  version: '2', sessionId: id, capabilities: [], changes: [], trust: 'full',
};

function entrance() {
  const adapter: WorkshopAdapter = {
    list: vi.fn().mockResolvedValue([item]), get: vi.fn(), act: vi.fn(), subscribe: () => vi.fn(),
  };
  const reportError = vi.fn();
  const sessions = {
    ...workshopSessions, create: vi.fn().mockResolvedValue({ id }), activateSkill: vi.fn().mockResolvedValue(true),
    bindSession: vi.fn(), prefill: vi.fn(), submit: vi.fn(), navigate: vi.fn(), setEditing: vi.fn(), focus: vi.fn(),
  };
  const { workshop, toolResult } = createWorkshopIntegration({ adapter, sessions, reportError });
  return { workshop, toolResult, sessions, reportError, adapter };
}

describe('workshop request and editable starter', () => {
  it('submits only the explicit request, without staging a second sendable copy in chat', async () => {
    const { workshop, sessions } = entrance();
    await workshop.onSubmit!('  给日历添加节假日  ');
    expect(sessions.submit).toHaveBeenCalledExactlyOnceWith(id, '给日历添加节假日');
    expect(sessions.prefill).not.toHaveBeenCalled();
    expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ title: '给日历添加节假日' }));
    expect(sessions.navigate).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('creates a named starter, leaves it editable and never calls submit', async () => {
    const { workshop, sessions } = entrance();
    workshop.onCreate('  「给日历添加节假日！」  ');
    await waitFor(() => expect(sessions.navigate).toHaveBeenCalledWith(id));
    expect(sessions.create).toHaveBeenCalledWith(expect.objectContaining({ title: '给日历添加节假日' }));
    expect(sessions.prefill).toHaveBeenCalledExactlyOnceWith(id, '「给日历添加节假日！」');
    expect(sessions.submit).not.toHaveBeenCalled();
  });

  it('does not assume the owner is gone on a failed lookup', async () => {
    const { workshop, sessions, reportError } = entrance();
    chat.invoke.mockRejectedValueOnce(new Error('offline'));
    workshop.onModify(item.id);
    await waitFor(() => expect(reportError.mock.calls.length + sessions.create.mock.calls.length).toBe(1));
    expect(reportError).toHaveBeenCalledWith('offline');
    expect(sessions.bindSession).not.toHaveBeenCalled();
    expect(sessions.create).not.toHaveBeenCalled();
  });

  it('does not mark the owner as editing after a failed restore', async () => {
    const { workshop, sessions, reportError } = entrance();
    chat.invoke.mockResolvedValueOnce({ id });
    sessions.prefill.mockRejectedValueOnce(new Error('unavailable'));
    workshop.onModify(item.id);
    await waitFor(() => expect(reportError).toHaveBeenCalledWith('unavailable'));
    expect(sessions.setEditing).not.toHaveBeenCalled();
    expect(sessions.navigate).not.toHaveBeenCalled();
  });

  it.each(['modify', 'bind'])('respects a later focus change during %s on a chat card', async kind => {
    const { toolResult, sessions, adapter } = entrance();
    const Body = toolResult.component;
    const props = {
      block: { id: 'tool-1' }, store: { getState: () => ({ sessionId: 'new-chat' }) },
      toolOutput: { kind: 'dstu-plugin-workshop', id: item.proposalId, bindRequired: kind === 'bind' },
    } as unknown as ChatToolResultProps;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    if (kind === 'bind') vi.mocked(adapter.act).mockImplementationOnce(async () => {
      await pending;
      return { item: { ...item, sessionId: 'new-chat' } };
    });
    else sessions.prefill.mockReturnValueOnce(pending);
    render(<><Body {...props} /><input aria-label="Search" /></>);
    const button = await screen.findByTestId(kind === 'bind' ? 'workshop-bind-here' : 'workshop-modify');
    button.focus();
    fireEvent.click(button);
    screen.getByLabelText('Search').focus();
    await act(async () => { finish(); });
    expect(sessions.prefill).toHaveBeenCalledExactlyOnceWith('new-chat', expect.any(String));
    expect(sessions.focus).not.toHaveBeenCalled();
  });

  it('renders the retained failure in the active language', async () => {
    const { workshop, sessions } = entrance();
    let locale = 'en';
    workshop.describeError = raw => locale === 'en' ? `Failed: ${raw}` : `失败：${raw}`;
    sessions.submit.mockRejectedValueOnce(new Error('offline'));
    const view = render(<WorkshopComposer workshop={workshop} />);
    fireEvent.change(screen.getByTestId('workshop-request'), { target: { value: 'calendar' } });
    fireEvent.click(screen.getByTestId('workshop-submit'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed: offline');
    locale = 'zh';
    view.rerender(<WorkshopComposer workshop={workshop} />);
    expect(screen.getByRole('alert')).toHaveTextContent('失败：offline');
    expect(screen.getByTestId('workshop-request')).toHaveValue('calendar');
  });

  it('retains the request on failure and requires a fresh shortcut to retry', async () => {
    const { workshop, sessions } = entrance();
    sessions.submit.mockRejectedValueOnce(new Error('offline'));
    render(<WorkshopComposer workshop={workshop} />);
    const field = screen.getByTestId('workshop-request');
    fireEvent.change(field, { target: { value: '生成日历' } });
    const shortcut = { key: 'Enter', ctrlKey: true };
    fireEvent.keyDown(field, shortcut);
    await screen.findByRole('alert');
    expect(field).toHaveValue('生成日历');
    await act(async () => { fireEvent.keyDown(field, { ...shortcut, repeat: true }); });
    expect(sessions.submit).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.keyDown(field, shortcut); });
    expect(sessions.submit).toHaveBeenCalledTimes(2);
    expect(field).toHaveValue('');
  });
});

describe('chat handoff after the adapter restores the session', () => {
  let store: ReturnType<typeof createChatStore>;
  beforeEach(() => {
    store = createChatStore(id);
    store.setState({ title: '手工标题', isDataLoaded: true });
    chat.getStore.mockReturnValue(store);
    const entry = { isReady: true, error: null, store, adapter: { initialized: true } };
    chat.acquire.mockResolvedValue({ entry, lease: 'lease-1' });
    chat.getAdapter.mockReturnValue(entry);
  });
  afterEach(() => {
    store.getState().disposeRuntimeTimers();
    globalSessionDraftLru.deleteDraft(id);
    writeComposerDraft(id, '');
    writePastedContents(id, []);
  });

  it('fills an empty composer without renaming the conversation', async () => {
    await workshopSessions.prefill(id, '把『日历』改成：');
    expect(store.getState().inputValue).toBe('把『日历』改成：');
    expect(store.getState().title).toBe('手工标题');
    expect(chat.invoke).not.toHaveBeenCalledWith('chat_v2_update_session_settings', expect.anything());
  });

  it.each(['live', 'session', 'lru', 'paste', 'ref'])('protects the %s draft when prefill resolves', async kind => {
    chat.wait.mockImplementationOnce(async () => {
      if (kind === 'live') store.getState().setInputValue('先写下一条');
      if (kind === 'session') writeComposerDraft(id, '本地未保存');
      if (kind === 'lru') globalSessionDraftLru.saveDraft(id, { text: '分屏里的输入' });
      if (kind === 'paste') writePastedContents(id, ['粘贴的材料']);
      if (kind === 'ref') store.setState({ pendingContextRefs: [{ resourceId: 'r1', hash: 'h1', typeId: 'image' }] });
    });
    await workshopSessions.prefill(id, '把『日历』改成：');
    expect(store.getState().inputValue).toBe(kind === 'live' ? '先写下一条' : '');
    expect(store.getState().title).toBe('手工标题');
    expect(chat.release).toHaveBeenCalledWith(id, 'lease-1');
  });

  it('submits through the adapter with its own empty context and leaves the live draft alone', async () => {
    const refs = [{ resourceId: 'r1', hash: 'h1', typeId: 'image' }];
    store.setState({ pendingContextRefs: refs, inputValue: '先写下一条' });
    const send = vi.fn(async (content, files, user, assistant, turnRefs) => {
      await store.getState().sendMessageWithIds(content, files, user, assistant, turnRefs);
    });
    store.getState().setSendCallback(send);
    await workshopSessions.submit(id, '生成日历');
    expect(send).toHaveBeenCalledExactlyOnceWith('生成日历', [], expect.any(String), expect.any(String), []);
    expect(store.getState().inputValue).toBe('先写下一条');
    expect(store.getState().pendingContextRefs).toEqual(refs);
    expect(store.getState().messageOrder).toHaveLength(2);
  });

  it.each(['prefill', 'submit'] as const)('rejects %s if the acquired adapter was replaced', async action => {
    const send = vi.fn();
    store.getState().setSendCallback(send);
    chat.wait.mockImplementationOnce(async () => { chat.getAdapter.mockReturnValue({ generation: 2 }); });
    await expect(workshopSessions[action](id, '原操作')).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    expect(store.getState().inputValue).toBe('');
    expect(chat.release).toHaveBeenCalledWith(id, 'lease-1');
  });

  it.each(['read-only', 'no callback'])('does not acknowledge a %s submission', async reason => {
    if (reason === 'read-only') {
      store.getState().setSendCallback(vi.fn());
      store.setState({ mode: 'subagent' });
    }
    await expect(workshopSessions.submit(id, '新请求')).rejects.toThrow();
    expect(store.getState().messageOrder).toHaveLength(0);
    expect(store.getState().sessionStatus).toBe('idle');
  });

  it('protects an uncommitted IME value in the target split and ignores the other split', async () => {
    const field = (sid: string) => (
      <div data-wb-chat-session={sid} data-wb-window-id={sid} data-focused="true">
        <div data-slot="composer-text-viewport"><textarea aria-label={sid} defaultValue="候选词" /></div>
      </div>
    );
    const view = render(<>{field('elsewhere')}{field(id)}</>);
    await workshopSessions.prefill(id, '新提示');
    expect(store.getState().inputValue).toBe('');
    view.rerender(field('elsewhere'));
    await workshopSessions.prefill(id, '新提示');
    expect(store.getState().inputValue).toBe('新提示');
  });

  it('does not replace input present at click time if it clears while the adapter settles', async () => {
    render(<div data-wb-chat-session={id}>
      <div data-slot="composer-text-viewport"><textarea defaultValue="待提交" /></div>
    </div>);
    const input = screen.getByRole<HTMLTextAreaElement>('textbox');
    chat.wait.mockImplementationOnce(async () => { input.value = ''; });
    await workshopSessions.prefill(id, '新提示');
    expect(store.getState().inputValue).toBe('');
  });

  it('waits for a cold input, then emits focus once to the foreground window only', () => {
    vi.useFakeTimers();
    const events: unknown[] = [];
    const listener = (event: Event) => { events.push((event as CustomEvent).detail); };
    const dispose = registerEventEntries([{ target: 'window', type: 'CHAT_V2_FOCUS_INPUT', listener }]);
    try {
      workshopSessions.focus(id);
      vi.advanceTimersByTime(500);
      expect(events).toEqual([]);
      render(<div data-wb-chat-session={id} data-wb-window-id="win-1" data-focused="true">
        <div data-slot="composer-text-viewport"><textarea /></div>
      </div>);
      vi.advanceTimersByTime(2000);
      expect(events).toEqual([{ sessionId: id, windowId: 'win-1' }]);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });
});

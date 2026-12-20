/**
 * chat-session multi 实例应用测试（会话右键「在新窗口打开」）
 *
 * 覆盖：
 * - 注册元数据契约（multi / 不进启动器 / 渲染与激活函数就位）
 * - openChatSessionInNewWindow：workbench 启用时按 instanceKey 开窗，
 *   同一会话重复打开去重聚焦；未启用（legacy）时返回 null 不动作
 * - handleChatSessionActivation：目标会话固定为 instanceKey，
 *   不回落全局 currentSessionId（多窗隔离）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createStore, type StoreApi } from 'zustand/vanilla';

interface FakeChatState {
  sessionId: string;
  title: string;
  setInputValue: (value: string) => void;
}

const fakeSessions = new Map<string, StoreApi<FakeChatState>>();

function makeFakeStore(sessionId: string): StoreApi<FakeChatState> {
  const store = createStore<FakeChatState>(() => ({
    sessionId,
    title: '',
    setInputValue: vi.fn(),
  }));
  fakeSessions.set(sessionId, store);
  return store;
}

// 全局 currentSessionId 固定指向另一个会话，验证 chat-session 激活不受其影响
vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    get: (sessionId: string) => fakeSessions.get(sessionId),
    getOrCreate: (sessionId: string) =>
      fakeSessions.get(sessionId) ?? makeFakeStore(sessionId),
    setCurrentSessionId: vi.fn(),
    getCurrentSessionId: () => 'sess_global_current',
    subscribe: () => () => {},
    has: (sessionId: string) => fakeSessions.has(sessionId),
  },
}));

// newSession.ts 静态依赖会话创建链；本测试只走 openChatSessionInNewWindow，mock 掉避免拖入 Tauri
vi.mock('@/features/chat/core/session/createSessionWithDefaults', () => ({
  createSessionWithDefaults: vi.fn(),
}));
vi.mock('@/features/chat/navigation/pendingChatNavigation', () => ({
  requestChatSessionNavigation: vi.fn(),
}));

import { appRegistry } from '../../../core/appRegistry';
import { useWindowStore, resetWindowStoreForTests } from '../../../core/windowStore';
import { markWindowActivationPending, markWindowActivationReady, workbenchBus } from '../../../core/workbenchBus';
import {
  chatSessionAppDefinition,
  handleChatSessionActivation,
  registerChatApp,
  CHAT_SESSION_APP_TYPE_ID,
} from '../register';
import { openChatSessionInNewWindow } from '../newSession';

describe('workbench chat-session app', () => {
  beforeEach(() => {
    fakeSessions.clear();
    resetWindowStoreForTests({ w: 1600, h: 1000 });
    workbenchBus.setEnabled(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    workbenchBus.setEnabled(false);
    resetWindowStoreForTests();
  });

  it('registers the chat-session app as multi-instance and hidden from the launcher', () => {
    registerChatApp();
    const def = appRegistry.get(CHAT_SESSION_APP_TYPE_ID);
    expect(def).toBe(chatSessionAppDefinition);
    expect(def?.instanceMode).toBe('multi');
    expect(def?.showInLauncher).toBe(false);
    expect(def?.nameKey).toBe('apps.chatSession.name');
    expect(def?.render).toBeDefined();
    expect(def?.onActivation).toBeTypeOf('function');
  });

  it('opens a window keyed by sessionId and dedupes on repeat open', () => {
    const first = openChatSessionInNewWindow('sess_multi_1');
    expect(first).toBeTruthy();

    const win = useWindowStore.getState().windows[first as string];
    expect(win?.typeId).toBe(CHAT_SESSION_APP_TYPE_ID);
    expect(win?.instanceKey).toBe('sess_multi_1');

    // 同一会话再次打开：聚焦已有窗口而非新建
    const again = openChatSessionInNewWindow('sess_multi_1');
    expect(again).toBe(first);
    expect(
      Object.values(useWindowStore.getState().windows).filter(
        (candidate) => candidate.typeId === CHAT_SESSION_APP_TYPE_ID,
      ),
    ).toHaveLength(1);

    // 不同会话打开：独立第二窗
    const second = openChatSessionInNewWindow('sess_multi_2');
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(
      Object.values(useWindowStore.getState().windows).filter(
        (candidate) => candidate.typeId === CHAT_SESSION_APP_TYPE_ID,
      ),
    ).toHaveLength(2);
  });

  it('returns null and opens nothing when workbench mode is disabled (legacy)', () => {
    workbenchBus.setEnabled(false);
    const result = openChatSessionInNewWindow('sess_legacy');
    expect(result).toBeNull();
    expect(Object.keys(useWindowStore.getState().windows)).toHaveLength(0);
  });

  it('activation targets the window instanceKey, not the global current session', async () => {
    const windowStore = makeFakeStore('sess_window');
    const globalStore = makeFakeStore('sess_global_current');

    const result = await handleChatSessionActivation({
      windowId: 'w-session',
      instanceKey: 'sess_window',
      action: 'setInput',
      payload: { content: 'scoped to this window' },
    });

    expect(result).toEqual({ handled: true, acknowledged: true });
    expect(windowStore.getState().setInputValue).toHaveBeenCalledWith('scoped to this window');
    expect(globalStore.getState().setInputValue).not.toHaveBeenCalled();
  });

  it('activation without a bound session returns a structured failure', async () => {
    await expect(
      handleChatSessionActivation({
        windowId: 'w-none',
        instanceKey: null,
        action: 'setInput',
        payload: { content: 'x' },
      }),
    ).resolves.toMatchObject({ handled: false, code: 'SESSION_ID_REQUIRED' });
  });

  it('rejects a conflicting payload instead of overwriting another session draft', async () => {
    openChatSessionInNewWindow('bound');
    const bound = makeFakeStore('bound');
    const other = makeFakeStore('other');

    const { result } = await workbenchBus.activateDetailed({
      typeId: CHAT_SESSION_APP_TYPE_ID,
      instanceKey: 'bound',
      action: 'setInput',
      payload: { sessionId: 'other', content: 'wrong target' },
    });
    expect(result).toMatchObject({ handled: false, code: 'INVALID_ARGS' });
    expect(bound.getState().setInputValue).not.toHaveBeenCalled();
    expect(other.getState().setInputValue).not.toHaveBeenCalled();
  });

  it('rejects a fallback launch bound to a different session', async () => {
    const requested = makeFakeStore('requested');
    const { result } = await workbenchBus.activateDetailed({
      typeId: CHAT_SESSION_APP_TYPE_ID,
      instanceKey: 'requested',
      action: 'setInput',
      payload: 'wrong fallback',
      fallbackLaunch: { typeId: CHAT_SESSION_APP_TYPE_ID, instanceKey: 'other', reason: 'api' },
    });
    expect(result).toMatchObject({ handled: false, code: 'INVALID_ARGS' });
    expect(requested.getState().setInputValue).not.toHaveBeenCalled();
  });

  it('drops a pending draft when the original window closes and the session reopens', async () => {
    vi.useFakeTimers();
    const windowId = openChatSessionInNewWindow('cold')!;
    const pending = handleChatSessionActivation({
      windowId, instanceKey: 'cold', action: 'setInput', payload: 'stale',
    });
    await vi.advanceTimersByTimeAsync(50);
    useWindowStore.getState().closeWindow(windowId);
    const reopened = openChatSessionInNewWindow('cold')!;
    const store = makeFakeStore('cold');
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ handled: false });
    expect(store.getState().setInputValue).not.toHaveBeenCalled();
    await expect(handleChatSessionActivation({
      windowId: reopened, instanceKey: 'cold', action: 'setInput',
      payload: { sessionId: 'cold', content: 'fresh' },
    })).resolves.toMatchObject({ handled: true });
    expect(store.getState().setInputValue).toHaveBeenCalledWith('fresh');
  });

  it('does not route a queued command to the reopened window after a late ready signal', async () => {
    const windowId = openChatSessionInNewWindow('queued')!;
    markWindowActivationPending(windowId);
    const pending = workbenchBus.activateDetailed({
      typeId: CHAT_SESSION_APP_TYPE_ID, instanceKey: 'queued', action: 'setInput', payload: 'stale',
    });
    markWindowActivationReady(windowId);
    useWindowStore.getState().closeWindow(windowId);
    openChatSessionInNewWindow('queued');
    const store = makeFakeStore('queued');
    const { result } = await pending;
    expect(result).toMatchObject({ handled: false, code: 'WINDOW_NOT_FOUND' });
    expect(store.getState().setInputValue).not.toHaveBeenCalled();
  });

  it('waits for its own composer even if the main window already displays that session', async () => {
    vi.useFakeTimers();
    const windowId = openChatSessionInNewWindow('shared')!;
    makeFakeStore('shared');
    document.body.innerHTML = `
      <div data-wb-window-id="main"><div data-wb-chat-session="shared">
        <textarea data-testid="input-bar-v2-textarea"></textarea>
      </div></div>
      <div data-wb-window-id="${windowId}"><div data-wb-chat-session="shared"></div></div>`;
    const main = document.querySelector('textarea')!;
    const pending = handleChatSessionActivation({
      windowId, instanceKey: 'shared', action: 'setInput', payload: { content: 'draft', focus: true },
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(main).not.toHaveFocus();
    const input = main.cloneNode() as HTMLTextAreaElement;
    document.querySelector(`[data-wb-window-id="${windowId}"] [data-wb-chat-session]`)!.append(input);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ handled: true });
    expect(input).toHaveFocus();
  });

  it('does not let a cold-start retry overwrite a newer draft for the same session', async () => {
    vi.useFakeTimers();
    const windowId = openChatSessionInNewWindow('cold')!;
    const ctx = { windowId, instanceKey: 'cold', action: 'setInput' };
    const first = handleChatSessionActivation({ ...ctx, payload: 'old' });
    await vi.advanceTimersByTimeAsync(50);
    const store = makeFakeStore('cold');
    await expect(handleChatSessionActivation({ ...ctx, payload: 'new' })).resolves.toMatchObject({
      handled: true,
    });
    await vi.runAllTimersAsync();
    await expect(first).resolves.toMatchObject({ handled: false });
    expect(store.getState().setInputValue).toHaveBeenCalledTimes(1);
    expect(store.getState().setInputValue).toHaveBeenCalledWith('new');
  });

  it('does not take focus back from a newly selected window when a composer mounts late', async () => {
    vi.useFakeTimers();
    const windowId = openChatSessionInNewWindow('cold')!;
    makeFakeStore('cold');
    const first = handleChatSessionActivation({ windowId, instanceKey: 'cold', action: 'focusInput' });
    await vi.advanceTimersByTimeAsync(50);
    openChatSessionInNewWindow('other');
    document.body.innerHTML = `
      <div data-wb-window-id="${windowId}"><div data-wb-chat-session="cold">
        <textarea data-testid="input-bar-v2-textarea"></textarea>
      </div></div>`;
    await vi.runAllTimersAsync();
    await expect(first).resolves.toMatchObject({ handled: false });
    expect(document.querySelector('textarea')).not.toHaveFocus();
  });
});

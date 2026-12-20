import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore, type StoreApi } from 'zustand/vanilla';
import type { AppWindowProps } from '../../../core/types';

interface FakeChatState {
  title: string;
}

const fakeSessions = new Map<string, StoreApi<FakeChatState>>();
const managerListeners = new Set<(event: { type: string; sessionId: string }) => void>();
let currentSessionId: string | null = null;

function makeFakeStore(sessionId: string, title = ''): StoreApi<FakeChatState> {
  const store = createStore<FakeChatState>(() => ({ title }));
  fakeSessions.set(sessionId, store);
  return store;
}

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    get: (sessionId: string) => fakeSessions.get(sessionId),
    getCurrentSessionId: () => currentSessionId,
    subscribe: (listener: (event: { type: string; sessionId: string }) => void) => {
      managerListeners.add(listener);
      return () => managerListeners.delete(listener);
    },
  },
}));

vi.mock('@/components/ModernSidebar', () => ({
  ModernSidebar: ({ navigationScope }: { navigationScope?: string }) => (
    <div data-testid="chat-sidebar" data-navigation-scope={navigationScope} />
  ),
}));

vi.mock('@/features/chat/pages', () => ({
  ChatV2Page: ({ streamPreset, isSuspended, titlebarTarget }: {
    streamPreset?: string;
    isSuspended?: boolean;
    titlebarTarget?: HTMLElement | null;
  }) => (
    <div
      data-testid="chat-v2-page"
      data-titlebar-window={titlebarTarget?.dataset.windowId}
      data-stream-preset={streamPreset ?? ''}
      data-suspended={isSuspended ? 'true' : 'false'}
    />
  ),
}));

vi.mock('../../system/useWbSysSize', () => ({
  useWbSysSize: () => ({ ref: { current: null }, sizeClass: 'wide', heightClass: 'tall' }),
}));

vi.mock('../../system/SystemWindowShared', () => ({
  WorkbenchSidebarLayout: ({ sidebar, children, sidebarCollapsed }: { sidebar: React.ReactNode; children: React.ReactNode; sidebarCollapsed?: boolean }) => (
    <div data-testid="sidebar-layout" data-sidebar-collapsed={sidebarCollapsed ? 'true' : 'false'}><aside>{sidebar}</aside><main>{children}</main></div>
  ),
  WbSysSkeleton: () => <div data-testid="chat-skeleton" />,
}));

import { addTypedEventListener } from '@/events';
import { ChatAppWindow } from '../ChatAppWindow';
import { STREAM_PRESET_DOWNSHIFT_DELAY_MS } from '../useDeferredStreamPreset';
import {
  markChatPageReady,
  requestChatSessionNavigation,
  peekPendingChatNavigation,
  resetChatNavigationHandshakeForTest,
} from '@/features/chat/navigation/pendingChatNavigation';

function makeProps(overrides: Partial<AppWindowProps> = {}): AppWindowProps {
  return {
    windowId: 'chat-window',
    instanceKey: null,
    launchPayload: undefined,
    isActive: true,
    isVisible: true,
    onTitleChange: vi.fn(),
    requestClose: vi.fn(),
    ...overrides,
  };
}

describe('ChatAppWindow', () => {
  beforeEach(() => {
    fakeSessions.clear();
    managerListeners.clear();
    currentSessionId = null;
    resetChatNavigationHandshakeForTest();
    document.querySelectorAll('[data-wb-titlebar-slot]').forEach((element) => element.remove());
  });

  it('renders the complete Chat page with the conversation-only original sidebar', async () => {
    render(<ChatAppWindow {...makeProps()} />);

    expect(await screen.findByTestId('chat-v2-page')).toBeInTheDocument();
    expect(screen.getByTestId('chat-sidebar')).toHaveAttribute('data-navigation-scope', 'chat');
  });

  it('toggles the OS window sidebar from its titlebar control', async () => {
    const titlebarSlot = document.createElement('div');
    titlebarSlot.dataset.wbTitlebarSlot = '';
    titlebarSlot.dataset.windowId = 'chat-window';
    document.body.appendChild(titlebarSlot);

    render(<ChatAppWindow {...makeProps()} />);

    expect(await screen.findByTestId('chat-v2-page')).toHaveAttribute('data-titlebar-window', 'chat-window');
    const toggle = await screen.findByRole('button', { name: '切换边栏' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('sidebar-layout')).toHaveAttribute('data-sidebar-collapsed', 'false');

    fireEvent.click(toggle);

    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('sidebar-layout')).toHaveAttribute('data-sidebar-collapsed', 'true');

    act(() => {
      window.dispatchEvent(new CustomEvent('CHAT_TOGGLE_SIDEBAR'));
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('sidebar-layout')).toHaveAttribute('data-sidebar-collapsed', 'false');
  });

  it('disconnects the titlebar observer as soon as its slot is found', async () => {
    const observers: Array<{
      callback: MutationCallback;
      disconnect: ReturnType<typeof vi.fn>;
      options?: MutationObserverInit;
    }> = [];
    const MockMutationObserver = vi.fn(function (this: MutationObserver, cb: MutationCallback) {
      const record = {
        callback: cb,
        disconnect: vi.fn(),
        options: undefined as MutationObserverInit | undefined,
      };
      observers.push(record);
      Object.assign(this, {
        observe: vi.fn((_target: Node, options?: MutationObserverInit) => {
          record.options = options;
        }),
        disconnect: record.disconnect,
        takeRecords: () => [],
      });
    });
    vi.stubGlobal('MutationObserver', MockMutationObserver);

    try {
      render(<ChatAppWindow {...makeProps()} />);
      const titlebarObserver = observers.find((observer) => observer.options?.childList);
      expect(titlebarObserver).toBeDefined();

      const titlebarSlot = document.createElement('div');
      titlebarSlot.dataset.wbTitlebarSlot = '';
      titlebarSlot.dataset.windowId = 'chat-window';
      document.body.appendChild(titlebarSlot);
      act(() => {
        titlebarObserver?.callback([], {} as MutationObserver);
      });

      expect(await screen.findByRole('button', { name: '切换边栏' })).toBeInTheDocument();
      expect(titlebarObserver?.disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('tracks the selected session title inside the singleton window', () => {
    makeFakeStore('sess_a', '会话 A');
    const storeB = makeFakeStore('sess_b', '会话 B');
    currentSessionId = 'sess_a';
    const onTitleChange = vi.fn();
    render(<ChatAppWindow {...makeProps({ onTitleChange })} />);

    expect(onTitleChange).toHaveBeenLastCalledWith('会话 A');
    act(() => {
      currentSessionId = 'sess_b';
      managerListeners.forEach((listener) => listener({
        type: 'current-session-changed',
        sessionId: 'sess_b',
      }));
    });
    expect(onTitleChange).toHaveBeenLastCalledWith('会话 B');

    act(() => storeB.setState({ title: '会话 B 新标题' }));
    expect(onTitleChange).toHaveBeenLastCalledWith('会话 B 新标题');
  });

  it('keeps the focused window on balanced full-speed streaming (parity with legacy)', async () => {
    render(<ChatAppWindow {...makeProps()} />);
    const page = await screen.findByTestId('chat-v2-page');
    expect(page).toHaveAttribute('data-stream-preset', 'balanced');
    expect(page).toHaveAttribute('data-suspended', 'false');
  });

  it('downshifts to silky after sustained invisibility and restores immediately on return', async () => {
    const { rerender } = render(<ChatAppWindow {...makeProps()} />);
    const page = await screen.findByTestId('chat-v2-page');

    vi.useFakeTimers();
    try {
      rerender(<ChatAppWindow {...makeProps({ isVisible: false })} />);
      // 瞬时失去可见性：宽限期内仍保持全速档
      expect(page).toHaveAttribute('data-stream-preset', 'balanced');

      act(() => {
        vi.advanceTimersByTime(STREAM_PRESET_DOWNSHIFT_DELAY_MS + 50);
      });
      expect(page).toHaveAttribute('data-stream-preset', 'silky');

      rerender(<ChatAppWindow {...makeProps({ isVisible: true })} />);
      expect(page).toHaveAttribute('data-stream-preset', 'balanced');
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards the shell suspension signal to the chat page', async () => {
    render(
      <ChatAppWindow {...makeProps({ isActive: false, isVisible: false, isSuspended: true })} />,
    );
    const page = await screen.findByTestId('chat-v2-page');
    expect(page).toHaveAttribute('data-suspended', 'true');
    // 挂载即不可见（background 恢复）：直接从 silky 起步
    expect(page).toHaveAttribute('data-stream-preset', 'silky');
  });

  it('keeps the selected message across the initial window launch', () => {
    const target = { messageId: 'msg_17', query: 'nadph' };
    requestChatSessionNavigation('sess_history', target);
    render(<ChatAppWindow {...makeProps({ instanceKey: 'sess_history' })} />);
    expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'sess_history', target });
    const listener = vi.fn();
    const unsubscribe = addTypedEventListener('navigate-to-session', listener);
    const release = markChatPageReady();
    try {
      expect(listener.mock.calls[0][0]).toEqual({ sessionId: 'sess_history', target });
    } finally {
      release();
      unsubscribe();
    }
  });

  it('hands an initial history-session target to the navigation handshake on cold launch', () => {
    const received: string[] = [];
    const listener = (event: Event) => {
      received.push((event as CustomEvent<{ sessionId: string }>).detail.sessionId);
    };
    window.addEventListener('navigate-to-session', listener);
    try {
      render(<ChatAppWindow {...makeProps({ instanceKey: 'sess_history' })} />);

      // 页面未就绪：标准事件先派发给壳层开窗，同时保留意图等待页面完成初始加载
      expect(received).toEqual(['sess_history']);
      expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'sess_history' });

      // ChatV2Page 就绪（初始加载完成）：意图被消费并向页面重放一次标准事件
      act(() => { markChatPageReady(); });
      expect(received).toEqual(['sess_history', 'sess_history']);
      expect(peekPendingChatNavigation()).toBeNull();
    } finally {
      window.removeEventListener('navigate-to-session', listener);
    }
  });

  it('preserves a pending search target on cold mount', () => {
    const target = { messageId: 'msg_1', query: 'history' };
    requestChatSessionNavigation('sess_history', target);
    render(<ChatAppWindow {...makeProps({ instanceKey: 'sess_history' })} />);
    expect(peekPendingChatNavigation()).toEqual({ kind: 'session', sessionId: 'sess_history', target });
  });

  it('skips the handshake when a current session already exists (warm focus)', () => {
    makeFakeStore('sess_current', '当前会话');
    currentSessionId = 'sess_current';
    render(<ChatAppWindow {...makeProps({ instanceKey: 'sess_history' })} />);
    expect(peekPendingChatNavigation()).toBeNull();
  });
});

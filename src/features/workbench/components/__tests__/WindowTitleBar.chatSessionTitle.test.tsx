import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { WindowTitleBar } from '../WindowTitleBar';
import { ChatSessionWindow } from '../../apps/chat/ChatSessionWindow';
import { openWorkshopSession } from '@/features/plugin-workshop';

const mocks = vi.hoisted(() => ({
  storeTitle: '新对话',
  storeMetadata: undefined as Record<string, unknown> | undefined,
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async () => null),
}));

vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: {
    get: () => ({
      getState: () => ({
        title: mocks.storeTitle,
        sessionMetadata: mocks.storeMetadata,
      }),
      subscribe: () => vi.fn(),
      setState: vi.fn(),
    }),
    subscribe: () => vi.fn(),
  },
}));

vi.mock('../../apps/chat/ChatSessionSurface', () => ({
  ChatSessionSurface: () => <div data-testid="mock-chat-session-surface" />,
}));

describe('WindowTitleBar & ChatSessionWindow workshop/named session title visibility', () => {
  afterEach(() => {
    cleanup();
    mocks.storeTitle = '新对话';
    mocks.storeMetadata = undefined;
  });

  it.each(['chat', 'chat-session'])(
    '%s renders visible centered title text when title is non-default (e.g. 插件工坊) while preserving seamless chrome',
    (appTypeId) => {
      const { container } = render(
        <WindowTitleBar
          windowId="w-workshop"
          appTypeId={appTypeId}
          title="插件工坊"
          focused
          displayMode="floating"
          onClose={vi.fn()}
          onMinimize={vi.fn()}
          onZoom={vi.fn()}
          onTileAction={vi.fn()}
        />,
      );

      expect(container.querySelector('[data-wb-title-draggable]')).toHaveAttribute('data-wb-title-seamless');
      const titleEl = container.querySelector('.wb-title-center .wb-title-text[data-wb-window-title]');
      expect(titleEl).not.toBeNull();
      expect(titleEl?.textContent).toBe('插件工坊');
    },
  );

  it('prefers remembered workshop session title over generic untitled "新对话" store title in ChatSessionWindow', async () => {
    const onTitleChange = vi.fn();
    await openWorkshopSession({
      create: vi.fn(async () => ({ id: 'ws-session-title-1' })),
      bindSession: vi.fn(async () => undefined),
      activateSkill: vi.fn(async () => true),
      navigate: vi.fn(),
    });
    mocks.storeTitle = '新对话';

    render(
      <ChatSessionWindow
        windowId="w-ws-1"
        instanceKey="ws-session-title-1"
        isActive
        isVisible
        onTitleChange={onTitleChange}
        requestClose={vi.fn()}
      />,
    );

    expect(onTitleChange).toHaveBeenLastCalledWith('插件工坊');
  });
});

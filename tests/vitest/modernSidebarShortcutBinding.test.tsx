import React from 'react';
import { act, cleanup, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getChatCommands } from '@/command-palette/modules/chat.commands';
import { useCommandShortcut } from '@/command-palette/CommandPaletteProvider';
import { commandRegistry } from '@/command-palette/registry/commandRegistry';
import { shortcutManager } from '@/command-palette/registry/shortcutManager';
import { ModernSidebar } from '@/components/ModernSidebar';
import type { CommonTooltipProps } from '@/components/shared/CommonTooltip';
import { officialUiRender } from '@/ui-plugins/testing/render';

vi.mock('@/command-palette/CommandPaletteProvider', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/command-palette/CommandPaletteProvider')>(),
  useCommandPalette: () => ({ openSessionSearch: vi.fn() }),
}));
vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: { getCurrentSessionId: () => null, getAllSessionIds: () => [] },
}));
vi.mock('@tauri-apps/api/core', () => ({ invoke: async () => [] }));
vi.mock('@/components/shared/CommonTooltip', () => ({
  CommonTooltip: (props: CommonTooltipProps) => (
    <span data-shortcut={'shortcut' in props ? String(props.shortcut) : undefined}>
      {props.children}
    </span>
  ),
}));

const render = officialUiRender();
const commandId = 'chat.new-session';
const newSession = getChatCommands().find((command) => command.id === commandId)!;
const matchMedia = window.matchMedia;

function renderSidebar() {
  return render(<ModernSidebar currentView="chat-v2" onViewChange={vi.fn()} />);
}

function expectShortcut(label?: string) {
  const row = screen.getByRole('button', { name: '新会话' });
  const action = document.querySelector('[data-sidebar-section-action="create-conversation"]');
  expect(action?.querySelector('button')).toBeInTheDocument();
  if (label) {
    expect(row.querySelector('kbd')).toHaveTextContent(label);
    expect(action?.querySelector('[data-shortcut]')).toHaveAttribute('data-shortcut', label);
  } else {
    expect(row.querySelector('kbd')).toBeNull();
    expect(action?.querySelector('[data-shortcut]')).toBeNull();
  }
}

describe('ModernSidebar new-session shortcut', () => {
  beforeEach(() => {
    vi.stubGlobal('__DS_PLATFORM__', { kind: 'desktop', os: 'macos' });
    window.matchMedia = (query) => ({ ...matchMedia(query), matches: query === '(pointer: fine)' });
    commandRegistry.register(newSession);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    window.matchMedia = matchMedia;
    shortcutManager.resetShortcut(commandId);
    commandRegistry.unregister(commandId);
  });

  it('updates the hint and tooltip together on rebind, disable and reset', () => {
    renderSidebar();
    expectShortcut('⌘N');
    act(() => { shortcutManager.setShortcut(commandId, 'mod+shift+j'); });
    expectShortcut('⌘⇧J');
    act(() => shortcutManager.disableShortcut(commandId));
    expectShortcut();
    act(() => shortcutManager.resetShortcut(commandId));
    expectShortcut('⌘N');
  });

  it('omits both hints while unbound or cleared, including before command registration', () => {
    commandRegistry.unregister(commandId);
    renderSidebar();
    expectShortcut();
    act(() => { commandRegistry.register(newSession); });
    expectShortcut('⌘N');
    act(() => { shortcutManager.setShortcut(commandId, ''); });
    expectShortcut();
    act(() => { shortcutManager.setShortcut(commandId, '   '); });
    expectShortcut();
  });

  it('only uses a fallback for an unregistered command without a user override', () => {
    commandRegistry.unregister(commandId);
    const { result } = renderHook(() => useCommandShortcut(commandId, 'mod+h'));
    expect(result.current).toBe('mod+h');
    act(() => shortcutManager.disableShortcut(commandId));
    expect(result.current).toBeUndefined();
    act(() => { shortcutManager.setShortcut(commandId, 'mod+j'); });
    expect(result.current).toBe('mod+j');
    act(() => {
      shortcutManager.resetShortcut(commandId);
      commandRegistry.register({ ...newSession, shortcut: undefined });
    });
    expect(result.current).toBeUndefined();
  });

  it('stops reading the binding on settings and registry changes after unmount', () => {
    const getShortcut = vi.spyOn(shortcutManager, 'getShortcut');
    const { unmount } = renderSidebar();
    expect(getShortcut).toHaveBeenCalledWith(commandId);
    unmount();
    getShortcut.mockClear();
    shortcutManager.disableShortcut(commandId);
    commandRegistry.unregister(commandId);
    expect(getShortcut).not.toHaveBeenCalled();
  });
});

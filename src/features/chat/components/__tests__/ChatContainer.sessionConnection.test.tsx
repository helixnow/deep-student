import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createStore } from 'zustand';
import { adapterManager } from '../../adapters/AdapterManager';
import { ChatContainer } from '../ChatContainer';

// Exercise the real manager, connection hooks and container without starting a host.
const connection = vi.hoisted(() => ({
  getOrCreate: vi.fn(),
  setup: vi.fn<() => Promise<void>>(),
}));
vi.mock('../../adapters/TauriAdapter', () => ({
  ChatV2TauriAdapter: class {
    setup = connection.setup;
    cleanup = async () => {};
  },
}));
vi.mock('../../core/session/sessionManager', () => ({
  sessionManager: { getOrCreate: connection.getOrCreate, subscribe: () => () => {} },
}));
vi.mock('../../debug/sessionSwitchPerf', () => ({
  sessionSwitchPerf: { mark: vi.fn(), startTrace: vi.fn() },
}));
vi.mock('../../init', () => ({}));
vi.mock('../../registry', () => ({ modeRegistry: { getResolved: () => null } }));
vi.mock('../../workspace/hooks', () => ({ useWorkspaceRestore: vi.fn() }));
vi.mock('../../hooks/useAvailableModels', () => ({ useAvailableModels: () => ({ models: [] }) }));
vi.mock('../../core/store/groupCache', () => ({ groupCache: new Map() }));
vi.mock('../../superSession/SuperInboxPausedBanner', () => ({ SuperInboxPausedBanner: () => null }));
vi.mock('../AgentTaskPanel', () => ({ AgentTaskPanel: () => null }));
vi.mock('../MessageList', () => ({
  MessageList: ({ store }: { store: TestStore }) => <button>history-{store.getState().sessionId}</button>,
}));
vi.mock('../input-bar', () => ({
  InputBarV2: ({ store }: { store: TestStore }) => <textarea aria-label={store.getState().sessionId} />,
}));
vi.mock('@/features/learning-today', () => ({ useTodayReviewHintAvailability: () => ({}) }));
vi.mock('@/components/layout/MobileLayoutContext', () => ({ useMobileLayoutSafe: () => null }));
vi.mock('@/components/custom-scroll-area', () => ({ CustomScrollArea: () => null }));
vi.mock('@/components/ui/DsButton', () => ({
  DsButton: ({ children, onClick }: React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    <button onClick={onClick}>{children}</button>,
}));
vi.mock('@/logging/errorReporter', () => ({ reportFrontendError: vi.fn() }));
vi.mock('@/utils/platform', () => ({ supportsDesktopControl: () => false }));
vi.mock('@/hooks/useBreakpoint', () => ({ useBreakpoint: () => ({ isSmallScreen: false }) }));
vi.mock('@/stores/viewStore', () => ({ useViewStore: () => 'chat-v2' }));

function createSession(sessionId: string) {
  return createStore(() => ({ sessionId, mode: 'chat', isDataLoaded: false, messageOrder: ['one'] }));
}
type TestStore = ReturnType<typeof createSession>;

afterEach(async () => {
  cleanup();
  await adapterManager.destroyAll();
  connection.getOrCreate.mockReset();
  connection.setup.mockReset();
});

it.each([false, true])('shows a retry after setup fails with history restored = %s', async restored => {
  const store = createSession('failed');
  connection.getOrCreate.mockReturnValue(store);
  // The manager retries setup once before publishing an error.
  connection.setup.mockImplementationOnce(async () => {
    if (restored) store.setState({ isDataLoaded: true });
    throw new Error('session connection failed');
  }).mockRejectedValueOnce(new Error('session connection failed')).mockResolvedValueOnce(undefined);
  await act(async () => { render(<ChatContainer sessionId="failed" />); });

  expect(screen.getByText('session connection failed')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  await act(async () => { fireEvent.click(screen.getByRole('button')); });
  expect(connection.setup).toHaveBeenCalledTimes(3);
  expect(screen.getByRole('textbox', { name: 'failed' })).toBeTruthy();
  expect(adapterManager.get('failed')?.refCount).toBe(1);
});

it('keeps the old history and editor inert while an uncached session is loading', async () => {
  const first = createSession('first');
  const next = createSession('next');
  let finish!: () => void;
  connection.getOrCreate.mockImplementation(id => id === 'first' ? first : next);
  connection.setup.mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  const view = render(<ChatContainer sessionId="first" />);
  const editor = await screen.findByRole('textbox', { name: 'first' });
  view.rerender(<ChatContainer sessionId="next" />);

  expect(screen.getByRole('textbox', { name: 'first' })).toBe(editor);
  expect(editor.closest('[inert]')).toBeTruthy();
  expect(screen.getByText('history-first').closest('[inert]')).toBeTruthy();
  await act(async () => { finish(); });
  expect(screen.getByRole('textbox', { name: 'next' }).closest('[inert]')).toBeNull();
  expect(screen.getByText('history-next').closest('[inert]')).toBeNull();
});

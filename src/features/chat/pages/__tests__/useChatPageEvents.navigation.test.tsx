import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import {
  invalidatePendingChatNavigation,
  requestChatNewSession,
  requestChatPrefill,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
} from '../../navigation/pendingChatNavigation';
import {
  useChatPageEvents,
  type UseChatPageEventsDeps,
} from '../useChatPageEvents';
import { recordComposerEdit } from '@/shared/chat/composerEdits';
import { addTypedEventListener } from '@/events';
import { reserveDraft } from '@/features/workbench/apps/chat/agentManifest';
import { handleChatActivation } from '@/features/workbench/apps/chat/register';
import { WorkbenchEventBridge } from '@/features/workbench/components/WorkbenchEventBridge';
import { translateLegacyNavigation } from '@/features/workbench/core/legacyNavigationMap';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { registerChatMessageListScrollHandle } from '../../components/messageListScrollRegistry';
import { sessionManager } from '../../core/session/sessionManager';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { INBOX_SPACE_ID } from '@/shared/study-space/types';
import { clearPendingMediaFocus, dispatchOpenMediaRef, takePendingMediaFocus } from '@/features/learning-hub/apps/views/media/mediaRefEvents';
import { clearAdapterErrorFlag, reportAdapterError } from '../../adapters/errors/adapterErrorChannel';
import {
  buildHiddenDraftSessionMetadata,
  clearHiddenDraftSessionId,
  getDraftSessionScope,
  persistHiddenDraftSessionId,
} from '../draftSession';

const { invokeMock, notifyMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  notifyMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: notifyMock }));

function Harness({ deps }: { deps: UseChatPageEventsDeps }) {
  useChatPageEvents(deps);
  return null;
}

function makeDeps(
  overrides: Partial<UseChatPageEventsDeps> = {},
): UseChatPageEventsDeps {
  return {
    notesContext: null,
    t: ((key: string) => key) as unknown as TFunction,
    loadSessions: vi.fn().mockResolvedValue(undefined),
    isInitialLoading: true,
    currentSessionId: 'sess_current',
    createSession: vi.fn().mockResolvedValue(undefined),
    createAnalysisSession: vi.fn().mockResolvedValue(undefined),
    setSessions: vi.fn(),
    setCurrentSessionId: vi.fn(),
    canvasSidebarOpen: false,
    toggleCanvasSidebar: vi.fn(),
    setPendingOpenResource: vi.fn(),
    setOpenApp: vi.fn(),
    isSmallScreen: false,
    setMobileResourcePanelOpen: vi.fn(),
    toggleRightPanel: vi.fn(),
    showAttachment: vi.fn(),
    sidebarCollapsed: false,
    handleSidebarCollapsedChange: vi.fn(),
    ...overrides,
  };
}

describe('useChatPageEvents navigation handshake', () => {
  it('toggles the triggering session once and suppresses its toast after navigation', async () => {
    const deps = makeDeps();
    const view = render(<Harness deps={deps} />);
    let finish!: (session: object) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const refreshed = vi.fn();
    window.addEventListener('chat-v2:sessions-updated', refreshed, { once: true });
    window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_BOOKMARK_SESSION));
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_update_session_settings', {
      sessionId: 'sess_current', settings: { togglePinned: true },
    });
    view.rerender(<Harness deps={{ ...deps, currentSessionId: 'sess_other' }} />);
    await act(async () => finish({ metadata: { pinned: true } }));
    expect(refreshed).toHaveBeenCalledOnce();
    expect(notifyMock).not.toHaveBeenCalled();
    invokeMock.mockResolvedValueOnce({ metadata: { pinned: false } });
    await act(async () => { window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_BOOKMARK_SESSION)); });
    expect(notifyMock).toHaveBeenCalledWith('success', 'sidebar.unpinned');
  });

  it('routes the panel shortcut to the same toggle as the title bar', () => {
    const deps = makeDeps();
    render(<Harness deps={deps} />);
    window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_TOGGLE_PANEL));
    expect(deps.toggleRightPanel).toHaveBeenCalledOnce();
    expect(deps.toggleCanvasSidebar).not.toHaveBeenCalled();
  });

  afterEach(() => {
    resetChatNavigationHandshakeForTest();
    invokeMock.mockReset();
    notifyMock.mockReset();
  });

  it('ignores the shell-opening event during load and consumes its replay after ready', async () => {
    invokeMock.mockResolvedValue({ id: 'sess_target', title: 'T' });
    const setCurrentSessionId = vi.fn();
    const base = makeDeps({ setCurrentSessionId });
    const { rerender } = render(<Harness deps={base} />);

    act(() => {
      requestChatSessionNavigation('sess_target');
    });
    expect(setCurrentSessionId).not.toHaveBeenCalled();

    rerender(<Harness deps={{ ...base, isInitialLoading: false }} />);
    await waitFor(() => {
      expect(setCurrentSessionId).toHaveBeenCalledWith('sess_target');
    });
    expect(setCurrentSessionId).toHaveBeenCalledTimes(1);
  });

  it('waits for the latest target list and preserves the search term when the message is gone', async () => {
    invokeMock.mockResolvedValue({ id: 'sess_current', title: 'T' });
    const base = makeDeps();
    const { rerender } = render(<Harness deps={base} />);
    act(() => {
      requestChatSessionNavigation('sess_old', { query: 'before', messageId: 'm1' });
      requestChatSessionNavigation('sess_current', { query: 'after', messageId: 'm2' });
    });
    rerender(<Harness deps={{ ...base, isInitialLoading: false }} />);
    await waitFor(() => expect(base.setCurrentSessionId).toHaveBeenCalledWith('sess_current'));
    const scrollToMessage = vi.fn(async () => ({ status: 'message_not_found' as const }));
    const openSearch = vi.fn();
    const unregister = registerChatMessageListScrollHandle('sess_current', { scrollToMessage, openSearch });
    try {
      await waitFor(() => expect(openSearch).toHaveBeenCalledWith('after'));
      expect(scrollToMessage).toHaveBeenCalledWith('m2', expect.any(AbortSignal));
      expect(scrollToMessage).toHaveBeenCalledTimes(1);
      expect(notifyMock).toHaveBeenCalledWith('warning', 'chatV2:searchTarget.missing');
    } finally {
      unregister();
    }
  });

  it('flashes only the matched message in the list that finished scrolling', async () => {
    invokeMock.mockResolvedValue({ id: 'sess_current', title: 'T' });
    const deps = makeDeps();
    const view = render(<Harness deps={deps} />);
    const lists = render(<>
      <section><div data-agent-entity="chat:m2" /></section>
      <section><div data-agent-entity="chat:m2" /></section>
    </>);
    const [other, current] = lists.container.querySelectorAll<HTMLElement>('[data-agent-entity]');
    current.scrollIntoView = vi.fn();
    const unregister = registerChatMessageListScrollHandle('sess_current', {
      scrollToMessage: async () => ({ status: 'scrolled', element: current }),
    });
    try {
      act(() => requestChatSessionNavigation('sess_current', { query: 'after', messageId: 'm2' }));
      view.rerender(<Harness deps={{ ...deps, isInitialLoading: false }} />);
      await waitFor(() => expect(current).toHaveAttribute('data-agent-flash'));
      expect(other).not.toHaveAttribute('data-agent-flash');
      expect(current.scrollIntoView).not.toHaveBeenCalled();
      current.dispatchEvent(new Event('animationend'));
    } finally {
      unregister();
    }
  });

  it('does not create early and creates exactly once from the ready replay', async () => {
    const createSession = vi.fn().mockResolvedValue(undefined);
    const base = makeDeps({ createSession });
    const { rerender } = render(<Harness deps={base} />);

    act(() => {
      requestChatNewSession();
    });
    expect(createSession).not.toHaveBeenCalled();

    rerender(<Harness deps={{ ...base, isInitialLoading: false }} />);
    await waitFor(() => {
      expect(createSession).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps the requested message after verifying the session', async () => {
    invokeMock.mockResolvedValue({ id: 'sess_history', title: '讲义' });
    const setCurrentSessionId = vi.fn();
    render(<Harness deps={makeDeps({ isInitialLoading: false, setCurrentSessionId })} />);
    const target = { messageId: 'msg_17', query: 'nadph' };
    act(() => {
      window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: 'sess_history', target } }));
    });
    await waitFor(() => expect(setCurrentSessionId).toHaveBeenCalledWith('sess_history', target));
  });

  it('does not switch to a session that no longer exists and tells the user', async () => {
    invokeMock.mockResolvedValue(null);
    const setCurrentSessionId = vi.fn();
    const setSessions = vi.fn();
    render(<Harness deps={makeDeps({ isInitialLoading: false, setCurrentSessionId, setSessions })} />);

    act(() => {
      window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: 'sess_deleted' } }));
    });

    await waitFor(() => {
      expect(notifyMock).toHaveBeenCalledWith('warning', expect.any(String));
    });
    expect(invokeMock).toHaveBeenCalledWith('chat_v2_get_session', { sessionId: 'sess_deleted' });
    expect(setCurrentSessionId).not.toHaveBeenCalled();
    expect(setSessions).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'archived', 'mismatch', 'offline'])('does not open a cached %s target or leak its material to the previous conversation', async (status) => {
    const id = 'sess_cached';
    const previous = sessionManager.getOrCreate('sess_origin');
    previous.setState({ isDataLoaded: true, inputValue: '先保留这份草稿' });
    const cached = sessionManager.getOrCreate(id);
    cached.setState({ isDataLoaded: true, inputValue: '旧正文' });
    sessionManager.setCurrentSessionId('sess_origin');
    const deps = makeDeps({ isInitialLoading: false, currentSessionId: 'sess_origin' });
    const view = render(<Harness deps={deps} />);
    try {
      invokeMock.mockImplementationOnce(async () => {
        if (status === 'offline') throw new Error('database unavailable');
        if (status === 'deleted') return null;
        if (status === 'mismatch') return { id: 'sess_other' };
        return { id, persistStatus: status };
      });
      await act(async () => {
        requestChatSessionNavigation(id);
        requestChatPrefill('引用的私密资料', false, { appendToDraft: true });
      });
      expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
      expect(deps.setSessions).not.toHaveBeenCalled();
      expect(notifyMock).toHaveBeenCalledOnce();
      expect(previous.getState().inputValue).toBe('先保留这份草稿');
      expect(cached.getState().inputValue).toBe('旧正文');
      if (status === 'archived') {
        expect(notifyMock).toHaveBeenCalledWith('info', 'page.sessionAlreadyArchived', undefined,
          expect.objectContaining({ action: expect.objectContaining({ onClick: expect.any(Function) }) }));
      }
    } finally {
      view.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy('sess_origin');
    }
  });

  it.each([
    ['validated', 'private', 'fresh'],
    ['cold replacement', 'private', 'fresh'],
    ['cold append', 'private', 'initial\n\ntail'],
    ['replace and append', 'private', 'fresh\n\ntail'],
    ['edit during restore', 'private', 'mine'],
    ['replace after commit', 'private', 'mine'],
    ['repeat', 'private', 'fresh'],
    ['back before commit', 'fresh', 'initial'],
    ['manager switched', 'private', 'initial'],
    ['sync only', 'private', 'older'],
    ['sync then edit', 'private', 'mine'],
    ['other window', 'fresh', 'initial'],
  ])('routes input across the session commit boundary (%s)', async (scenario, expectedOrigin, expectedTarget) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const from = 'sess_origin';
    const to = 'sess_destination';
    const cold = scenario.startsWith('cold');
    const sync = scenario.startsWith('sync');
    const origin = sessionManager.getOrCreate(from);
    origin.setState({ inputValue: 'private', isDataLoaded: true });
    if (!cold) sessionManager.getOrCreate(to).setState({ inputValue: 'initial', isDataLoaded: false });
    sessionManager.setCurrentSessionId(from);
    let committed: string | null = null;
    let select!: (id: string) => void;
    function Page() {
      const [selected, setSelected] = React.useState(from);
      const selectionEpochRef = React.useRef(0);
      React.useLayoutEffect(() => { committed = selected; }, [selected]);
      select = id => {
        selectionEpochRef.current++;
        sessionManager.setCurrentSessionId(id);
        setSelected(id);
      };
      return <Harness deps={makeDeps({
        currentSessionId: selected, selectionEpochRef, isInitialLoading: false,
        setCurrentSessionId: next => { if (typeof next === 'string') select(next); },
      })} />;
    }
    const navigate = async () => {
      let finish!: (session: unknown) => void;
      invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      requestChatSessionNavigation(to);
      if (!cold) requestChatPrefill('older');
      if (sync) {
        sessionManager.setCurrentSessionId(to);
        window.dispatchEvent(new CustomEvent('navigate-to-session', {
          detail: { sessionId: to, syncOnly: true },
        }));
      }
      finish({ id: to, mode: 'chat' });
      await Promise.resolve();
    };
    const view = render(<Page />);
    try {
      await act(async () => {
        if (scenario === 'other window') sessionManager.setCurrentSessionId(to);
        else await navigate();
        if (scenario === 'repeat') await navigate();
        expect(sessionManager.getCurrentSessionId()).toBe(to);
        expect(committed).toBe(from);
        if (scenario === 'back before commit') select(from);
        if (cold) expect(sessionManager.has(to)).toBe(false);
        if (!sync && scenario !== 'cold append' && scenario !== 'replace after commit') requestChatPrefill('fresh');
        if (scenario === 'replace and append' || scenario === 'cold append') {
          requestChatPrefill('tail', false, { appendToDraft: true });
        }
      });
      const target = sessionManager.peek(to)!;
      if (scenario === 'replace after commit') act(() => requestChatPrefill('fresh'));
      expect(target.getState().inputValue).toBe(cold ? '' : 'initial');
      act(() => {
        if (scenario === 'manager switched') {
          sessionManager.setCurrentSessionId(from);
          sessionManager.setCurrentSessionId(to);
        }
        if (scenario === 'edit during restore' || scenario === 'sync then edit' || scenario === 'replace after commit') {
          recordComposerEdit(to);
          target.getState().setInputValue('mine');
        }
        target.setState({ isDataLoaded: true, ...(cold ? { inputValue: 'initial' } : {}) });
      });
      expect(origin.getState().inputValue).toBe(expectedOrigin);
      expect(target.getState().inputValue).toBe(expectedTarget);
      expect(target.getState().messageOrder).toHaveLength(0);
    } finally {
      view.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(from);
      await sessionManager.destroy(to);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['navigation', 'workbench\n\ntail'],
    ['restoration', 'workbench\n\ntail'],
    ['workbench clears', 'tail'],
    ['other session', 'page\n\ntail'],
    ['invalid payload', 'page\n\ntail'],
    ['page requested last', 'page\n\ntail'],
    ['page delivered first', 'page\n\ntail'],
    ['workbench requested last', 'workbench'],
  ])('orders page and workbench replacements by request (%s)', async (scenario, expected) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_page_order';
    const other = 'sess_other_order';
    const store = sessionManager.getOrCreate(id);
    const sibling = sessionManager.getOrCreate(other);
    sessionManager.setCurrentSessionId(id);
    store.setState({ inputValue: '', isDataLoaded: false });
    let finish!: (session: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const view = render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
    const target = scenario === 'other session' ? other : id;
    const content = scenario === 'invalid payload' ? 42 : scenario === 'workbench clears' ? '' : 'workbench';
    const request = { windowId: 'main', instanceKey: target, action: 'setInput', payload: { sessionId: target, content } };
    let release: (() => void) | undefined;
    const validate = () => act(async () => { finish({ id, mode: 'chat' }); });
    const restore = () => act(() => store.setState({ isDataLoaded: true }));
    try {
      // The bus reserves a write before waiting for a window to become ready.
      if (scenario.startsWith('page ')) release = reserveDraft('chat', request);
      act(() => {
        requestChatSessionNavigation(id);
        requestChatPrefill('page');
      });
      release ??= reserveDraft('chat', request);
      if (scenario !== 'navigation') await validate();
      act(() => {
        store.getState().setInputValue('restored');
        requestChatPrefill('tail', false, { appendToDraft: true });
      });
      expect(store.getState().inputValue).toBe('restored');
      const pageFirst = scenario === 'page delivered first' || scenario === 'workbench requested last';
      if (pageFirst) restore();
      const result = await handleChatActivation(request);
      expect(result.handled).toBe(scenario !== 'page delivered first' && scenario !== 'invalid payload');
      if (result.handled) expect(result.acknowledged).toBe(true);
      if (scenario === 'navigation') await validate();
      if (!pageFirst) restore();
      expect(store.getState().inputValue).toBe(expected);
      expect(sibling.getState().inputValue).toBe(target === other ? 'workbench' : '');
      expect(store.getState().messageOrder).toHaveLength(0);
    } finally {
      release?.();
      view.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy(other);
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['bridge first', 'accepted'],
    ['bridge first', 'rejected'],
    ['page first', 'accepted'],
    ['page first', 'rejected'],
    ['cold', 'accepted'],
    ['cold', 'rejected'],
    ['loading', 'accepted'],
    ['loading', 'rejected'],
    ['raw cold', 'accepted'],
    ['raw cold', 'rejected'],
  ])('keeps a workbench prefill off the previous chat while verifying (%s, %s)', async (order, outcome) => {
    const origin = 'sess_recalled';
    const destination = 'sess_pending_check';
    const a = sessionManager.getOrCreate(origin);
    const b = sessionManager.getOrCreate(destination);
    a.setState({ inputValue: 'recalled A', isDataLoaded: true });
    b.setState({ inputValue: 'previous B', isDataLoaded: true });
    sessionManager.setCurrentSessionId(origin);
    const launch = vi.spyOn(workbenchBus, 'launch').mockReturnValue('chat');
    const activate = vi.spyOn(workbenchBus, 'activate').mockResolvedValue(true);
    let finish!: (session: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const deps = makeDeps({
      currentSessionId: origin, isInitialLoading: false,
      setCurrentSessionId: id => { if (typeof id === 'string') sessionManager.setCurrentSessionId(id); },
    });
    const cold = order === 'cold' || order === 'raw cold';
    const page = <Harness deps={deps} />;
    const bridge = <WorkbenchEventBridge />;
    const view = render(<>
      {order === 'page first' ? page : bridge}
      {order === 'page first' ? bridge : cold ? null
        : order === 'loading' ? <Harness deps={{ ...deps, isInitialLoading: true }} /> : page}
    </>);
    try {
      act(() => {
        if (order === 'raw cold') {
          window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: destination } }));
          window.dispatchEvent(new CustomEvent('CHAT_V2_SET_INPUT', { detail: { content: 'fresh B' } }));
        } else {
          requestChatSessionNavigation(destination);
          requestChatPrefill('fresh B');
        }
      });
      if (cold || order === 'loading') view.rerender(<>{bridge}{page}</>);
      expect(typeof finish).toBe('function');
      expect(activate.mock.calls).toHaveLength(0);
      expect(a.getState().inputValue).toBe('recalled A');
      expect(b.getState().inputValue).toBe('previous B');
      await act(async () => { finish(outcome === 'accepted' ? { id: destination } : null); });
      expect(a.getState().inputValue).toBe('recalled A');
      expect(b.getState().inputValue).toBe(outcome === 'accepted' ? 'fresh B' : 'previous B');
      expect(activate.mock.calls).toHaveLength(0);
    } finally {
      view.unmount();
      launch.mockRestore();
      activate.mockRestore();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(origin);
      await sessionManager.destroy(destination);
    }
  });

  it.each([
    ['typed', 'typed B'],
    ['typed with tail', 'typed B\n\ntail'],
    ['workbench', 'workbench B'],
    ['workbench with tail', 'workbench B\n\ntail'],
    ['other', 'old B\n\ntail'],
    ['late workbench', 'workbench B'],
    ['restored', 'old B\n\ntail'],
  ])('preserves the original replacement order before page mount (%s)', async (action, expected) => {
    const id = 'sess_cold_replacement';
    const other = 'sess_cold_control';
    const store = sessionManager.getOrCreate(id);
    sessionManager.getOrCreate(other);
    sessionManager.setCurrentSessionId(id);
    store.setState({ inputValue: 'initial', isDataLoaded: true });
    requestChatSessionNavigation(id);
    requestChatPrefill('old B');
    if (action.endsWith('tail') || action === 'other' || action === 'restored') {
      requestChatPrefill('tail', false, { appendToDraft: true });
    }
    const sessionId = action === 'other' ? other : id;
    const request = {
      windowId: 'main', instanceKey: sessionId, action: 'setInput', payload: { sessionId, content: 'workbench B' },
    };
    const release = reserveDraft('chat', request);
    let view: ReturnType<typeof render> | undefined;
    let finish!: (session: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    try {
      if (action.startsWith('typed')) recordComposerEdit(id);
      if (action.startsWith('typed') || action === 'restored') store.getState().setInputValue('typed B');
      if (action.startsWith('workbench') || action === 'other') expect((await handleChatActivation(request)).handled).toBe(true);
      view = render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
      await act(async () => { finish({ id }); });
      if (action === 'late workbench') expect((await handleChatActivation(request)).handled).toBe(true);
      expect(store.getState().inputValue).toBe(expected);
    } finally {
      view?.unmount();
      release?.();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy(other);
    }
  });

  it.each([
    ['typed', 'typed A'],
    ['typed with tail', 'typed A\n\ntail'],
    ['workbench', 'workbench A'],
    ['other session', 'old A'],
    ['restored', 'old A'],
    ['invalid payload', 'old A'],
    ['with tail', 'old A\n\ntail'],
  ])('checks the receiving session when a cold prefill has no instance key (%s)', async (action, expected) => {
    const id = 'sess_implicit';
    const store = sessionManager.getOrCreate(id);
    sessionManager.setCurrentSessionId(id);
    store.setState({ inputValue: 'before', isDataLoaded: true });
    let view: ReturnType<typeof render> | undefined;
    try {
      translateLegacyNavigation({ typeId: 'chat', instanceKey: '', action: 'setInput', payload: { content: 'old A' } }, 'activate');
      if (action.endsWith('tail')) requestChatPrefill('tail', false, { appendToDraft: true });
      if (action.startsWith('typed')) recordComposerEdit(id);
      if (action.startsWith('typed') || action === 'restored') store.getState().setInputValue('typed A');
      if (action === 'other session') recordComposerEdit('other');
      if (action === 'invalid payload') {
        translateLegacyNavigation({ typeId: 'chat', instanceKey: '', action: 'setInput', payload: { content: 42 } }, 'activate');
      }
      if (action === 'workbench') {
        const result = await handleChatActivation({
          windowId: 'main', instanceKey: null, action: 'setInput', payload: 'workbench A',
        });
        expect(result.acknowledged).toBe(true);
      }
      view = render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
      expect(store.getState().inputValue).toBe(expected);
      expect(store.getState().messageOrder).toHaveLength(0);
    } finally {
      view?.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
    }
  });

  it.each([
    ['append', 'before\n\ntail'],
    ['append twice', 'before\n\ntail\n\nsecond'],
    ['empty', 'workbench'],
    ['invalid', 'workbench'],
    ['unchanged', 'workbench'],
    ['other session', 'before\n\ntail'],
    ['cold earlier', 'before\n\ntail'],
    ['cold later', 'workbench'],
    ['restore earlier', 'before\n\ntail'],
    ['restore later', 'workbench'],
  ])('orders a workbench replacement against a pure append (%s)', async (action, expected) => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_append_order';
    const other = 'sess_append_control';
    const store = sessionManager.getOrCreate(id);
    const sibling = sessionManager.getOrCreate(other);
    sessionManager.setCurrentSessionId(id);
    const restoring = action.startsWith('restore');
    store.setState({ inputValue: 'before', isDataLoaded: !restoring });
    const target = action === 'other session' ? other : id;
    const request = { windowId: 'main', instanceKey: target, action: 'setInput', payload: { sessionId: target, content: 'workbench' } };
    const mount = () => render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
    let view: ReturnType<typeof render> | undefined;
    let release: (() => void) | undefined;
    try {
      if (!action.startsWith('cold')) view = mount();
      if (!action.endsWith('later')) release = reserveDraft('chat', request);
      act(() => {
        if (action === 'invalid' || action === 'empty') {
          window.dispatchEvent(new CustomEvent('CHAT_V2_SET_INPUT', {
            detail: { appendToDraft: true, content: action === 'empty' ? '' : 42 },
          }));
        } else {
          requestChatPrefill(action === 'unchanged' ? 'before' : 'tail', false, { appendToDraft: true });
          if (action === 'append twice') requestChatPrefill('second', false, { appendToDraft: true });
        }
      });
      release ??= reserveDraft('chat', request);
      view ??= mount();
      if (restoring) act(() => store.setState({ isDataLoaded: true }));
      const result = await handleChatActivation(request);
      expect(result.handled).toBe(target === other || expected === 'workbench');
      expect(store.getState().inputValue).toBe(expected);
      expect(sibling.getState().inputValue).toBe(target === other ? 'workbench' : '');
      expect(store.getState().messageOrder).toHaveLength(0);
    } finally {
      release?.();
      view?.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy(other);
      vi.unstubAllGlobals();
    }
  });

  describe.each(['navigation', 'restoration'])('pending replacement during %s', (stage) => {
    it.each([
      ['edit', 'mine'],
      ['clear', ''],
      ['other session', 'older'],
      ['new replacement', 'fresh'],
      ['append after edit', 'mine\n\none\n\ntwo'],
      ['edit after append', 'mine\n\none'],
    ])('respects %s before delivery', async (action, expected) => {
      vi.stubGlobal('__TAURI_INTERNALS__', {});
      const id = 'sess_pending_replacement';
      const store = sessionManager.getOrCreate(id);
      sessionManager.setCurrentSessionId(id);
      store.setState({ inputValue: '', isDataLoaded: stage === 'navigation' });
      let finish!: (session: unknown) => void;
      invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const view = render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
      const validate = () => act(async () => { finish({ id, mode: 'chat' }); });
      try {
        act(() => {
          requestChatSessionNavigation(id);
          requestChatPrefill('older');
        });
        if (stage === 'restoration') await validate();
        expect(store.getState().inputValue).toBe('');
        act(() => {
          if (action === 'edit after append') requestChatPrefill('one', false, { appendToDraft: true });
          recordComposerEdit(action === 'other session' ? 'sess_other' : id);
          if (action !== 'other session') store.getState().setInputValue('mine');
          if (action === 'clear') store.getState().setInputValue('');
          if (action === 'new replacement') requestChatPrefill('fresh');
          if (action === 'append after edit') {
            requestChatPrefill('one', false, { appendToDraft: true });
            requestChatPrefill('two', false, { appendToDraft: true });
          }
        });
        if (stage === 'navigation') await validate();
        else act(() => store.setState({ isDataLoaded: true }));
        expect(store.getState().inputValue).toBe(expected);
        expect(store.getState().messageOrder).toHaveLength(0);
      } finally {
        view.unmount();
        sessionManager.setCurrentSessionId(null);
        await sessionManager.destroy(id);
        vi.unstubAllGlobals();
      }
    });
  });

  it('waits for both destination validation and restored text before delivering ordered excerpts', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_pending';
    const origin = sessionManager.getOrCreate('sess_a');
    origin.setState({ inputValue: '文科草稿', isDataLoaded: true });
    sessionManager.setCurrentSessionId('sess_a');
    let finish!: (session: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const deps = makeDeps({
      currentSessionId: 'sess_a',
      isInitialLoading: false,
      setCurrentSessionId: (next) => {
        if (typeof next === 'string') sessionManager.setCurrentSessionId(next);
      },
    });
    const view = render(<Harness deps={deps} />);
    try {
      act(() => {
        requestChatSessionNavigation(id);
        requestChatPrefill('求导', false, { appendToDraft: true });
        requestChatPrefill('代入 x = 3', false, { appendToDraft: true });
      });
      expect(origin.getState().inputValue).toBe('文科草稿');
      expect(sessionManager.has(id)).toBe(false);
      await act(async () => { finish({ id, mode: 'chat' }); });
      view.rerender(<Harness deps={{ ...deps, currentSessionId: id }} />);
      const target = sessionManager.peek(id)!;
      expect(target.getState().inputValue).toBe('');
      act(() => target.setState({ inputValue: '微积分', isDataLoaded: true }));
      expect(target.getState().inputValue).toBe('微积分\n\n求导\n\n代入 x = 3');
      expect(origin.getState().inputValue).toBe('文科草稿');
    } finally {
      view.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy('sess_a');
      vi.unstubAllGlobals();
    }
  });

  it.each(['manual selection', 'unmount'])('discards a late navigation reply after %s', async (action) => {
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const selectionEpochRef = { current: 0 };
    const deps = makeDeps({ isInitialLoading: false, selectionEpochRef });
    const page = render(<Harness deps={deps} />);
    act(() => requestChatSessionNavigation('sess_busy'));
    if (action === 'unmount') {
      page.unmount();
    } else {
      // ChatV2Page increments the selection epoch even if the user reselects the same row.
      selectionEpochRef.current++;
    }
    await act(async () => { finish({ id: 'sess_busy', title: 'Delayed' }); });
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
    expect(deps.setSessions).not.toHaveBeenCalled();
  });

  it.each(['session-deleted', 'session-archived'])('closes the old editor on %s while checking the next session', async action => {
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const selectionEpochRef = { current: 0 };
    const setCurrentSessionId = vi.fn((id: Parameters<UseChatPageEventsDeps['setCurrentSessionId']>[0]) => {
      selectionEpochRef.current++;
      if (typeof id !== 'function') sessionManager.setCurrentSessionId(id);
    });
    sessionManager.setCurrentSessionId('sess_current');
    const deps = makeDeps({ isInitialLoading: false, setCurrentSessionId, selectionEpochRef });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => {
        requestChatSessionNavigation('sess_next');
        window.dispatchEvent(new CustomEvent('modern-sidebar:session-action', {
          detail: { action, sessionId: 'sess_current' },
        }));
      });
      expect(sessionManager.getCurrentSessionId()).toBeNull();
      await act(async () => { finish({ id: 'sess_next', persistStatus: 'active' }); });
      expect(sessionManager.getCurrentSessionId()).toBe('sess_next');
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
    }
  });

  it('ignores a read that predates the deletion of its destination', async () => {
    let finish!: (value: unknown) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const deps = makeDeps({ isInitialLoading: false });
    render(<Harness deps={deps} />);
    act(() => {
      requestChatSessionNavigation('sess_gone');
      window.dispatchEvent(new CustomEvent('modern-sidebar:session-action', {
        detail: { action: 'session-deleted', sessionId: 'sess_gone' },
      }));
    });
    await act(async () => { finish({ id: 'sess_gone', persistStatus: 'active' }); });
    expect(deps.setCurrentSessionId).not.toHaveBeenCalled();
    expect(deps.setSessions).not.toHaveBeenCalled();
  });

  it('lets only the latest of overlapping navigations win', async () => {
    let resolveFirst: (value: unknown) => void = () => {};
    invokeMock
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }))
      .mockResolvedValueOnce({ id: 'sess_second', title: 'B' });
    const setCurrentSessionId = vi.fn();
    render(<Harness deps={makeDeps({ isInitialLoading: false, setCurrentSessionId })} />);

    act(() => {
      window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: 'sess_first' } }));
      window.dispatchEvent(new CustomEvent('navigate-to-session', { detail: { sessionId: 'sess_second' } }));
    });
    await waitFor(() => {
      expect(setCurrentSessionId).toHaveBeenCalledWith('sess_second');
    });
    await act(async () => {
      resolveFirst({ id: 'sess_first', title: 'A' });
    });
    expect(setCurrentSessionId).toHaveBeenCalledTimes(1);
  });

  it('leaves PDF selection preview to the workbench without opening a hidden chat panel', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(true);
    const preview = vi.fn();
    const offPreview = addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview);
    try {
      invokeMock.mockResolvedValue({ data: { text: 'NADPH', source: { kind: 'pdf', sourceId: 'file_lecture', locator: 'page:17' } } });
      render(<Harness deps={makeDeps({ isInitialLoading: false })} />);
      await act(async () => {
        document.dispatchEvent(new CustomEvent('context-ref:preview', { detail: { resourceId: 'res_pdf', typeId: 'selection' } }));
      });
      expect(invokeMock).toHaveBeenCalledWith('vfs_get_resource', { resourceId: 'res_pdf' });
      expect(preview).not.toHaveBeenCalled();
    } finally {
      enabled.mockRestore();
      offPreview();
    }
  });

  it('defers known-resource pdf-ref:open to WorkbenchEventBridge in workbench mode without spawning duplicate preview', async () => {
    const isEnabledSpy = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(true);
    const previewDetails: Array<{ id?: string; type?: string }> = [];
    const offPreview = addTypedEventListener<{ id?: string; type?: string }>(
      'CHAT_OPEN_ATTACHMENT_PREVIEW',
      (detail) => { previewDetails.push(detail); },
    );
    try {
      render(<Harness deps={makeDeps({ isInitialLoading: false })} />);
      await act(async () => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: { sourceId: 'att_pdf1', pageNumber: 3 },
        }));
      });
      expect(previewDetails).toHaveLength(0);
    } finally {
      offPreview();
      isEnabledSpy.mockRestore();
    }
  });

  it('still opens file preview on pdf-ref:open in classic shell mode', async () => {
    invokeMock.mockResolvedValueOnce({ status: 'active' });
    const isEnabledSpy = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const previewDetails: Array<{ id?: string; type?: string }> = [];
    const offPreview = addTypedEventListener<{ id?: string; type?: string }>(
      'CHAT_OPEN_ATTACHMENT_PREVIEW',
      (detail) => { previewDetails.push(detail); },
    );
    const focus = vi.fn((event: Event) => {
      (event as CustomEvent).detail.acknowledge(true);
    });
    const offFocus = addTypedEventListener<{ sourceId: string; pageNumber: number; acknowledge: (ok: boolean) => void }>(
      'pdf-ref:focus',
      (_detail, event) => { focus(event); },
      undefined,
      'document',
    );
    try {
      render(<Harness deps={makeDeps({ isInitialLoading: false })} />);
      await act(async () => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: { sourceId: 'file_pdf1', pageNumber: 76 },
        }));
      });
      await waitFor(() => {
        expect(previewDetails).toHaveLength(1);
        expect(focus.mock.calls[0]?.[0]).toMatchObject({
          detail: { sourceId: 'file_pdf1', pageNumber: 76 },
        });
      });
      expect(previewDetails[0]).toMatchObject({ id: 'file_pdf1', type: 'file' });
    } finally {
      offFocus();
      offPreview();
      isEnabledSpy.mockRestore();
    }
  });

  it('transfers pending material only to the same space after draft creation recovers', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'draft_local_wait';
    const scope = getDraftSessionScope('chat', 'space_physics');
    const placeholder = sessionManager.getOrCreate(id);
    placeholder.setState({ sessionMetadata: buildHiddenDraftSessionMetadata(null, scope) });
    const target = sessionManager.getOrCreate('sess_physics_retry');
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id, isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => requestChatPrefill('动量', false, { appendToDraft: true }));
      act(() => requestChatPrefill('冲量', false, { appendToDraft: true }));
      expect(placeholder.getState().inputValue).toBe('');
      persistHiddenDraftSessionId(scope, 'sess_physics_retry');
      sessionManager.setCurrentSessionId('sess_physics_retry');
      page.rerender(<Harness deps={{ ...deps, currentSessionId: 'sess_physics_retry' }} />);
      act(() => target.setState({ isDataLoaded: true, inputValue: '原稿' }));
      expect(target.getState().inputValue).toBe('原稿\n\n动量\n\n冲量');
    } finally {
      page.unmount();
      clearHiddenDraftSessionId(scope);
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      await sessionManager.destroy('sess_physics_retry');
      vi.unstubAllGlobals();
    }
  });

  it('keeps requested material until a failed history read actually recovers', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_append_retry';
    const store = sessionManager.getOrCreate(id);
    sessionManager.setCurrentSessionId(id);
    const page = render(<Harness deps={makeDeps({ currentSessionId: id, isInitialLoading: false })} />);
    try {
      reportAdapterError({
        code: 'session_load_failed', level: 'user', sessionId: id, message: 'unavailable', notify: false,
      });
      act(() => requestChatPrefill('热力学', false, { appendToDraft: true }));
      act(() => store.setState({ isDataLoaded: true, inputValue: '原稿' }));
      expect(store.getState().inputValue).toBe('原稿');
      act(() => clearAdapterErrorFlag(id, store, ['session_load_failed']));
      expect(store.getState().inputValue).toBe('原稿\n\n热力学');
    } finally {
      page.unmount();
      clearAdapterErrorFlag(id);
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      vi.unstubAllGlobals();
    }
  });

  it('resolves a PDF resource without substituting an unrelated earlier attachment', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const id = 'sess_indexed_pdf';
    const store = sessionManager.getOrCreate(id);
    const preview = vi.fn();
    const off = addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview);
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id, isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      store.setState({
        messageOrder: ['m'],
        messageMap: new Map([['m', {
          id: 'm', role: 'user', blockIds: [], timestamp: 0,
          attachments: ['first', 'second'].map((key) => ({
            id: key, sourceId: `file_${key}`, resourceId: `res_${key}`, name: `${key}.pdf`,
            type: 'document' as const, mimeType: 'application/pdf', size: 200, status: 'ready' as const,
          })),
        }]]),
      });
      invokeMock.mockImplementation(async (cmd, args) => {
        if (cmd === 'vfs_get_file') return { status: 'active' };
        return args.resourceId === 'res_search'
          ? { type: 'file', sourceId: 'file_search', metadata: { name: 'search.pdf' } }
          : null;
      });
      const click = (sourceId?: string) => document.dispatchEvent(new CustomEvent('pdf-ref:open', {
        detail: { sourceId, pageNumber: 7 },
      }));
      act(() => { click('res_search'); });
      await waitFor(() => expect(preview.mock.calls[0]?.[0]).toMatchObject({ id: 'file_search' }));
      act(() => { click('res_second'); });
      await waitFor(() => expect(preview.mock.calls[1]?.[0]).toMatchObject({ id: 'file_second' }));
      expect(invokeMock.mock.calls.filter(([cmd]) => cmd === 'vfs_get_resource')).toHaveLength(1);
      act(() => { click('res_missing'); });
      await waitFor(() => expect(notifyMock).toHaveBeenCalledOnce());
      act(() => { click(); });
      await waitFor(() => expect(notifyMock).toHaveBeenCalledTimes(2));
      expect(preview).toHaveBeenCalledTimes(2);
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      off();
      enabled.mockRestore();
    }
  });

  it('leaves every artifact preview to the workbench bridge when it is enabled', () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(true);
    const deps = makeDeps({ isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      for (const type of ['exam', 'essay', 'translation', 'file']) {
        act(() => {
          window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
            detail: { id: type + '_1', type, title: type },
          }));
        });
      }
      expect(deps.setOpenApp).not.toHaveBeenCalled();
      expect(deps.showAttachment).not.toHaveBeenCalled();
    } finally {
      page.unmount();
      enabled.mockRestore();
    }
  });

  it('hands the resolved PDF and original window to the workbench without a hidden chat preview', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(true);
    const deps = makeDeps({ isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    const opened = vi.fn();
    const off = addTypedEventListener('pdf-ref:open', opened, undefined, 'document');
    try {
      invokeMock.mockResolvedValueOnce({ type: 'textbook', sourceId: 'tb_book' });
      act(() => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: { sourceId: 'res_book', pageNumber: 31, quote: 'vector', sourceWindowId: 'win_notes' },
        }));
      });
      await waitFor(() => expect(opened.mock.calls[1]?.[0]).toMatchObject({
        sourceId: 'tb_book', pageNumber: 31, quote: 'vector', sourceWindowId: 'win_notes',
      }));
      expect(deps.showAttachment).not.toHaveBeenCalled();
    } finally {
      page.unmount();
      off();
      enabled.mockRestore();
    }
  });

  it('keeps the last media citation when two title lookups finish out of order', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const opened: string[] = [];
    const off = addTypedEventListener<{ id: string }>('CHAT_OPEN_ATTACHMENT_PREVIEW', d => { opened.push(d.id); });
    let finish!: (value: { name: string }) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce({ name: 'B' })
      .mockResolvedValueOnce({ status: 'active' });
    const page = render(<Harness deps={makeDeps({ isInitialLoading: false })} />);
    try {
      await act(async () => {
        dispatchOpenMediaRef('file_media_first', 12);
        dispatchOpenMediaRef('file_media_last', 89);
      });
      await act(async () => { finish({ name: 'A' }); });
      expect(opened).toEqual(['file_media_last']);
      page.unmount();
      expect(takePendingMediaFocus(id => id === 'file_media_last')).toBeNull();
    } finally {
      page.unmount();
      clearPendingMediaFocus('file_media_last');
      off();
      enabled.mockRestore();
    }
  });

  it.each(['media', 'pdf'])('discards a direct %s citation after a space round trip and allow retry', async kind => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const sourceId = 'file_delayed';
    const deps = makeDeps({ isInitialLoading: false, isSmallScreen: true });
    const page = render(<Harness deps={deps} />);
    const click = () => {
      if (kind === 'media') dispatchOpenMediaRef('/course/' + sourceId, 14);
      else document.dispatchEvent(new CustomEvent('pdf-ref:open', { detail: { sourceId, pageNumber: 4 } }));
    };
    let finish!: (file: unknown) => void;
    const delayed = new Promise(resolve => { finish = resolve; });
    let first = true;
    invokeMock.mockImplementation(async command => {
      if (command === 'dstu_get') return { name: 'Physics' };
      if (first) {
        first = false;
        return delayed;
      }
      return { status: 'active' };
    });
    try {
      act(click);
      await waitFor(() => expect(invokeMock).toHaveBeenCalledWith('vfs_get_file', { fileId: sourceId }));
      const { activeSpaceId, setActiveSpace } = useStudySpaceStore.getState();
      setActiveSpace('space_other');
      setActiveSpace(activeSpaceId);
      await act(async () => { finish(kind === 'media' ? { status: 'active' } : null); });
      expect(deps.setOpenApp).not.toHaveBeenCalled();
      expect(notifyMock).not.toHaveBeenCalled();
      expect(takePendingMediaFocus(() => true)).toBeNull();
      act(click);
      await waitFor(() => expect(deps.setMobileResourcePanelOpen).toHaveBeenCalledExactlyOnceWith(true));
      if (kind === 'media') {
        expect(takePendingMediaFocus(() => true, 'background')).toBeNull();
        expect(takePendingMediaFocus(id => id === sourceId, 'chat-attachment-panel')).toBe(14);
      }
    } finally {
      page.unmount();
      clearPendingMediaFocus(sourceId);
      enabled.mockRestore();
    }
  });

  it('keeps a trashed recording and a failed PDF read out of the classic preview', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const deps = makeDeps({ isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    invokeMock.mockResolvedValueOnce({ name: 'Physics' })
      .mockResolvedValueOnce({ deletedAt: '2026-12-20' })
      .mockRejectedValueOnce(new Error('offline /private/physics.pdf'));
    try {
      await act(async () => { dispatchOpenMediaRef('file_old_audio', 12); });
      expect(notifyMock).toHaveBeenCalledExactlyOnceWith('warning', 'pdfRef.fileDeletedOrMissing');
      expect(takePendingMediaFocus(() => true)).toBeNull();
      document.dispatchEvent(new CustomEvent('pdf-ref:open', {
        detail: { sourceId: 'file_unavailable', pageNumber: 2 },
      }));
      await waitFor(() => expect(notifyMock).toHaveBeenLastCalledWith('error', 'filePreview.loadFailed'));
      expect(deps.setOpenApp).not.toHaveBeenCalled();
    } finally {
      page.unmount();
      enabled.mockRestore();
    }
  });

  it('ignores a media lookup that finishes in a different chat', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    let finish!: (value: { name: string }) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const deps = makeDeps({ isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => dispatchOpenMediaRef('file_late_media', 40));
      page.rerender(<Harness deps={{ ...deps, currentSessionId: 'sess_next' }} />);
      await act(async () => { finish({ name: 'old lecture' }); });
      expect(deps.showAttachment).not.toHaveBeenCalled();
      expect(takePendingMediaFocus(id => id === 'file_late_media')).toBeNull();
    } finally {
      clearPendingMediaFocus('file_late_media');
      enabled.mockRestore();
      page.unmount();
    }
  });

  it('keeps a direct preview when an older context lookup resolves', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    let finish!: (value: { sourceId: string }) => void;
    invokeMock.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const deps = makeDeps({ isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => {
        document.dispatchEvent(new CustomEvent('context-ref:preview', { detail: { resourceId: 'res_slow', typeId: 'note' } }));
        window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', { detail: { id: 'note_fast', type: 'note' } }));
      });
      await act(async () => { finish({ sourceId: 'note_slow' }); });
      expect(deps.showAttachment).toHaveBeenCalledOnce();
    } finally {
      enabled.mockRestore();
      page.unmount();
    }
  });

  it('opens an ordinary PDF selection as a file and cancels the stale page when another panel opens', async () => {
    const enabled = vi.spyOn(workbenchBus, 'isEnabled').mockReturnValue(false);
    const preview = vi.fn();
    const focus = vi.fn();
    const off = addTypedEventListener('CHAT_OPEN_ATTACHMENT_PREVIEW', preview);
    const offFocus = addTypedEventListener('pdf-ref:focus', focus, undefined, 'document');
    invokeMock.mockResolvedValueOnce({ data: { text: 'x', source: { kind: 'pdf', sourceId: 'file_paper', locator: 'page:8' } } })
      .mockResolvedValueOnce({ status: 'active' });
    const page = render(<Harness deps={makeDeps({ isInitialLoading: false })} />);
    vi.useFakeTimers();
    try {
      await act(async () => {
        document.dispatchEvent(new CustomEvent('context-ref:preview', { detail: { resourceId: 'res_file', typeId: 'selection' } }));
      });
      expect(preview.mock.calls[0]?.[0]).toMatchObject({ id: 'file_paper', type: 'file' });
      act(() => window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', { detail: { id: 'note_fast', type: 'note' } })));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(focus).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      page.unmount();
      offFocus();
      off();
      enabled.mockRestore();
    }
  });

  it('adds study material after restoring a cold draft and preserves later edits', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_study_material';
    const store = sessionManager.getOrCreate(id);
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => requestChatPrefill('教材原文', false, { appendToDraft: true }));
      page.rerender(<Harness deps={{ ...deps, isInitialLoading: false }} />);
      expect(store.getState().inputValue).toBe('');
      act(() => store.setState({ inputValue: '之前的草稿', isDataLoaded: true }));
      expect(store.getState().inputValue).toBe('之前的草稿\n\n教材原文');
      act(() => store.getState().setInputValue('我的解题思路'));
      act(() => requestChatPrefill('第二段', false, { appendToDraft: true }));
      expect(store.getState().inputValue).toBe('我的解题思路\n\n第二段');
      // An explicit set-input command still replaces the field.
      act(() => requestChatPrefill('/quiz'));
      expect(store.getState().inputValue).toBe('/quiz');
      expect(store.getState().messageOrder).toHaveLength(0);
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      vi.unstubAllGlobals();
    }
  });

  it('appends multiple passages in order across cold startup and draft hydration', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_passages';
    const store = sessionManager.getOrCreate(id);
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id });
    const page = render(<Harness deps={deps} />);
    try {
      const add = (text: string) => act(() => requestChatPrefill(text, false, { appendToDraft: true }));
      add('第一段');
      add('第二段');
      page.rerender(<Harness deps={{ ...deps, isInitialLoading: false }} />);
      add('第三段');
      expect(store.getState().inputValue).toBe('');
      act(() => store.setState({ inputValue: '我的草稿', isDataLoaded: true }));
      expect(store.getState().inputValue).toBe('我的草稿\n\n第一段\n\n第二段\n\n第三段');
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      vi.unstubAllGlobals();
    }
  });

  it('discards an unclaimed cold prefill on an explicit manual switch', async () => {
    const id = 'sess_handpicked';
    const store = sessionManager.getOrCreate(id);
    store.setState({ inputValue: '原来的内容', isDataLoaded: true });
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => requestChatPrefill('上一会话的材料', false, { appendToDraft: true }));
      invalidatePendingChatNavigation();
      page.rerender(<Harness deps={{ ...deps, isInitialLoading: false }} />);
      expect(store.getState().inputValue).toBe('原来的内容');
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
    }
  });

  it('abandons study material when the user switches away during restore', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    const id = 'sess_abandoned';
    const store = sessionManager.getOrCreate(id);
    sessionManager.setCurrentSessionId(id);
    const deps = makeDeps({ currentSessionId: id, isInitialLoading: false });
    const page = render(<Harness deps={deps} />);
    try {
      act(() => requestChatPrefill('第二段', false, { appendToDraft: true }));
      page.rerender(<Harness deps={{ ...deps, currentSessionId: 'sess_other' }} />);
      act(() => store.setState({ inputValue: '原有内容', isDataLoaded: true }));
      expect(store.getState().inputValue).toBe('原有内容');
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy(id);
      vi.unstubAllGlobals();
    }
  });

  it('puts card instructions in the session selected for the reference before React commits the switch', async () => {
    const origin = sessionManager.getOrCreate('sess_origin');
    const target = sessionManager.getOrCreate('sess_physics');
    origin.setState({ inputValue: '我的化学笔记', isDataLoaded: true });
    target.setState({ inputValue: '力学', isDataLoaded: true });
    sessionManager.setCurrentSessionId('sess_origin');
    const deps = makeDeps({
      currentSessionId: 'sess_origin', isInitialLoading: false,
      setCurrentSessionId: (id) => {
        if (typeof id === 'string') sessionManager.setCurrentSessionId(id);
      },
    });
    invokeMock.mockResolvedValueOnce({ id: 'sess_physics' });
    const page = render(<Harness deps={deps} />);
    try {
      await act(async () => {
        requestChatSessionNavigation('sess_physics');
        requestChatPrefill('用这份资料生成闪卡', false, { appendToDraft: true });
      });
      page.rerender(<Harness deps={{ ...deps, currentSessionId: 'sess_physics' }} />);
      expect(origin.getState().inputValue).toBe('我的化学笔记');
      expect(target.getState().inputValue).toBe('力学\n\n用这份资料生成闪卡');
    } finally {
      page.unmount();
      sessionManager.setCurrentSessionId(null);
      await sessionManager.destroy('sess_origin');
      await sessionManager.destroy('sess_physics');
    }
  });

  it('claims a cold prefill before fallback creation and cancels it on page exit', () => {
    const result = vi.fn();
    const createSession = vi.fn().mockResolvedValue(undefined);
    requestChatNewSession({ content: 'A', onPrefillResult: result });
    const view = render(<Harness deps={makeDeps({ isInitialLoading: false, currentSessionId: null, createSession })} />);
    expect(createSession).toHaveBeenCalledOnce();
    const request = createSession.mock.calls[0][1];
    expect(request.content).toBe('A');
    expect(request.signal.aborted).toBe(false);
    expect(result).not.toHaveBeenCalled();
    view.unmount();
    expect(request.signal.aborted).toBe(true);
    expect(result.mock.calls).toEqual([[false]]);
  });

  it('uses the active space when a different group is cached in the current session', async () => {
    useStudySpaceStore.getState().resetForTests();
    useStudySpaceStore.getState().setActiveSpace('grp_physics');
    const createSession = vi.fn().mockResolvedValue(undefined);
    const onBeforeSessionReveal = vi.fn();
    const peek = vi.spyOn(sessionManager, 'get').mockReturnValue({
      getState: () => ({ groupId: 'grp_background' }),
    } as ReturnType<typeof sessionManager.get>);

    render(
      <Harness
        deps={makeDeps({
          isInitialLoading: false,
          currentSessionId: 'sess_background',
          createSession,
          onBeforeSessionReveal,
        })}
      />,
    );

    act(() => {
      window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_NEW_SESSION));
    });

    expect(onBeforeSessionReveal).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledWith('grp_physics');

    // In Inbox, passes undefined
    createSession.mockClear();
    useStudySpaceStore.getState().setActiveSpace(INBOX_SPACE_ID);
    act(() => {
      window.dispatchEvent(new CustomEvent(COMMAND_EVENTS.CHAT_NEW_SESSION));
    });
    expect(createSession).toHaveBeenCalledWith(undefined);
    peek.mockRestore();
    useStudySpaceStore.getState().resetForTests();
  });
});

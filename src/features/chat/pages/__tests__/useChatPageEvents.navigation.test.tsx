import React from 'react';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import {
  requestChatNewSession,
  requestChatSessionNavigation,
  resetChatNavigationHandshakeForTest,
} from '../../navigation/pendingChatNavigation';
import {
  useChatPageEvents,
  type UseChatPageEventsDeps,
} from '../useChatPageEvents';
import { addTypedEventListener } from '@/events';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { COMMAND_EVENTS } from '@/command-palette/hooks/useCommandEvents';
import { sessionManager } from '../../core/session/sessionManager';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { INBOX_SPACE_ID } from '@/shared/study-space/types';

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
    attachmentPreviewOpen: false,
    setAttachmentPreviewOpen: vi.fn(),
    sidebarCollapsed: false,
    handleSidebarCollapsedChange: vi.fn(),
    setSessionSheetOpen: vi.fn(),
    ...overrides,
  };
}

describe('useChatPageEvents navigation handshake', () => {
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

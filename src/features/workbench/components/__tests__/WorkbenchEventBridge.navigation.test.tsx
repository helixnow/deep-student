import React from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const sourceWindows = vi.hoisted(() => ({} as Record<string, { typeId: string }>));

const { invokeMock, showGlobalNotificationMock, launch, activate, isEnabled, getApp, getCurrentSessionId, openChatSessionMock, launchNewChatSessionMock, resourceTypeToAppTypeIdMock } = vi.hoisted(() => ({
  invokeMock: vi.fn().mockResolvedValue({ status: 'active' }),
  showGlobalNotificationMock: vi.fn(),
  launch: vi.fn(() => 'win_reader'),
  activate: vi.fn(async () => true),
  isEnabled: vi.fn(() => true),
  getApp: vi.fn((typeId: string) =>
    typeId === 'flashcards' || typeId === 'chat' || typeId === 'files' ? { typeId } : undefined,
  ),
  getCurrentSessionId: vi.fn<() => string | null>(() => null),
  openChatSessionMock: vi.fn(),
  launchNewChatSessionMock: vi.fn(async () => ({ sessionId: 'sess_new', windowId: 'win-chat-new' })),
  resourceTypeToAppTypeIdMock: vi.fn<(type: string) => string | null>((type: string) => type),
}));

vi.mock('@tauri-apps/api/core', () => ({ invoke: invokeMock }));
vi.mock('../../core/workbenchBus', () => ({ workbenchBus: { launch, activate, isEnabled } }));
vi.mock('../../core/appRegistry', () => ({ appRegistry: { get: getApp } }));
vi.mock('../../core/windowStore', () => ({
  useWindowStore: { getState: () => ({
    windows: { ...sourceWindows, win_reader: { typeId: 'file-preview' } },
    focusStack: ['win_reader'], focusWindow: vi.fn(),
  }) },
}));
vi.mock('../../apps/notes/workspaceRegistry', () => ({ requestWorkspaceResource: vi.fn(async () => 'w') }));
vi.mock('../../apps/content/typeMap', () => ({
  isNotesWorkspaceResourceType: (type: string) => type === 'note' || type === 'mindmap',
  resourceTypeToAppTypeId: resourceTypeToAppTypeIdMock,
}));
vi.mock('../../apps/chat/newSession', () => ({
  launchNewChatSession: launchNewChatSessionMock,
  openChatSession: openChatSessionMock,
}));
vi.mock('../../apps/chat/register', () => ({ CHAT_APP_TYPE_ID: 'chat', CHAT_SESSION_APP_TYPE_ID: 'chat-session' }));
vi.mock('@/features/chat/core/session/sessionManager', () => ({
  sessionManager: { subscribe: () => () => {}, getCurrentSessionId },
}));
vi.mock('../../hooks/useWorkbenchA11y', () => ({ announceWorkbench: vi.fn() }));
vi.mock('@/components/UnifiedNotification', () => ({ showGlobalNotification: showGlobalNotificationMock }));

import { notifyWorkbenchHostChanged } from '@/shared/workbenchHost';
import { addTypedEventListener } from '@/events';
import WorkbenchEventBridge from '../WorkbenchEventBridge';

afterEach(() => {
  cleanup();
  invokeMock.mockReset().mockResolvedValue({ status: 'active' });
  showGlobalNotificationMock.mockReset();
  launch.mockReset();
  activate.mockClear();
  isEnabled.mockReset().mockReturnValue(true);
  getApp.mockReset().mockImplementation((typeId: string) =>
    typeId === 'flashcards' || typeId === 'chat' || typeId === 'files' ? { typeId } : undefined,
  );
  getCurrentSessionId.mockReset().mockReturnValue(null);
  openChatSessionMock.mockReset();
  launchNewChatSessionMock.mockReset().mockResolvedValue({ sessionId: 'sess_new', windowId: 'win-chat-new' });
  resourceTypeToAppTypeIdMock.mockReset().mockImplementation((type: string) => type);
  window.history.replaceState(null, '', '/');
});

const fire = (type: string, detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent(type, { detail })); });

describe('WorkbenchEventBridge classic navigation events (previously dead in workbench)', () => {
  it('opens the question set window for navigateToExamSheet', () => {
    render(<WorkbenchEventBridge />);
    fire('navigateToExamSheet', { sessionId: 'exam_1' });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'exam', instanceKey: 'exam_1' }));
  });

  it('opens the settings window for SETTINGS_NAVIGATE_TAB and NAVIGATE_TO_VIEW{view:"settings"}', () => {
    render(<WorkbenchEventBridge />);
    fire('SETTINGS_NAVIGATE_TAB', { tab: 'apis' });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'settings' }));
    launch.mockReset();
    fire('NAVIGATE_TO_VIEW', { view: 'settings' });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'settings' }));
  });

  it('opens the resource window for NAVIGATE_TO_VIEW{openResource} and ignores plain view switches', async () => {
    render(<WorkbenchEventBridge />);
    fire('NAVIGATE_TO_VIEW', { view: 'learning-hub' });
    expect(launch).not.toHaveBeenCalled();
    await act(async () => { fire('NAVIGATE_TO_VIEW', { view: 'learning-hub', openResource: '/tb_42' }); });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ instanceKey: 'tb_42' }));
  });

  it('routes knowledge-base locate to the document and memory locate to the Files memory view', async () => {
    render(<WorkbenchEventBridge />);
    fire('DSTU_NAVIGATE_TO_KNOWLEDGE_BASE', { preferTab: 'manage', locator: { sourceId: 'file_9', resourceType: 'file', title: 'Doc' } });
    await waitFor(() => {
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'file', instanceKey: 'file_9' }));
    });
    fire('DSTU_NAVIGATE_TO_KNOWLEDGE_BASE', { preferTab: 'memory', locator: { sourceId: 'note_m' } });
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({
      typeId: 'files', action: 'openQuickAccess', payload: { type: 'memory' },
      fallbackLaunch: expect.objectContaining({ typeId: 'files' }),
    }));
  });

  it('announces a warning instead of silent no-op when opening a deleted file or textbook across preview entry points', async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: { fileId?: string; resourceId?: string }) => {
      if (cmd === 'vfs_get_file') {
        if (args?.fileId === 'file_deleted') return { id: 'file_deleted', status: 'deleted' };
        if (args?.fileId === 'tb_deleted') return null;
      }
      if (cmd === 'vfs_get_resource' && args?.resourceId === 'res_del') {
        return { sourceId: 'file_deleted', metadata: { title: 'Gone.pdf' } };
      }
      return undefined;
    });
    render(<WorkbenchEventBridge />);
    fire('DSTU_NAVIGATE_TO_KNOWLEDGE_BASE', { preferTab: 'manage', locator: { sourceId: 'file_deleted', resourceType: 'file', title: 'Gone.pdf' } });
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('warning', expect.any(String));
    });
    showGlobalNotificationMock.mockClear();

    fire('CHAT_OPEN_ATTACHMENT_PREVIEW', { id: 'tb_deleted', type: 'textbook', title: 'DeletedTextbook.pdf' });
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('warning', expect.any(String));
    });
    showGlobalNotificationMock.mockClear();

    act(() => {
      document.dispatchEvent(new CustomEvent('context-ref:preview', { detail: { resourceId: 'res_del', typeId: 'file' } }));
    });
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('warning', expect.any(String));
    });
    expect(launch).not.toHaveBeenCalled();
  });

  it.each([null, 'sess_existing'])('leaves append-to-draft delivery to the chat page (current %s)', (sessionId) => {
    getCurrentSessionId.mockReturnValue(sessionId);
    render(<WorkbenchEventBridge />);
    fire('CHAT_V2_SET_INPUT', { content: '教材原文', appendToDraft: true });
    expect(activate).not.toHaveBeenCalled();
    expect(openChatSessionMock).not.toHaveBeenCalled();
    expect(launchNewChatSessionMock).not.toHaveBeenCalled();
  });

  it('opens the chat window with fallbackLaunch when CHAT_V2_SET_INPUT arrives with a closed chat window', () => {
    getCurrentSessionId.mockReturnValue('sess_existing');
    render(<WorkbenchEventBridge />);
    fire('CHAT_V2_SET_INPUT', { content: '请帮我深入讲解这处作文批注' });
    expect(openChatSessionMock).toHaveBeenCalledWith('sess_existing', 'api');
    expect(activate).toHaveBeenCalledWith(expect.objectContaining({
      typeId: 'chat',
      instanceKey: 'sess_existing',
      action: 'setInput',
      payload: { content: '请帮我深入讲解这处作文批注', focus: true, sessionId: 'sess_existing' },
      fallbackLaunch: expect.objectContaining({ typeId: 'chat', instanceKey: 'sess_existing' }),
    }));
  });
});

describe('WorkbenchEventBridge pdf-ref:open (sole handler for known resource ids on the desktop)', () => {
  it('passes the selected passage to the foreground reader even with a serialized snapshot', async () => {
    const text = 'NADPH 为卡尔文循环提供还原力。';
    const source = { kind: 'pdf', sourceId: 'file_lecture', locator: 'page:17' };
    invokeMock.mockResolvedValueOnce({ data: JSON.stringify({ text, source }) });
    const focus = vi.fn((event: Event) => (event as CustomEvent).detail.acknowledge(true));
    const offFocus = addTypedEventListener('pdf-ref:focus', (_detail, event) => focus(event), undefined, 'document');
    try {
      render(<WorkbenchEventBridge />);
      act(() => {
        document.dispatchEvent(new CustomEvent('context-ref:preview', { detail: { resourceId: 'res_pdf', typeId: 'selection' } }));
      });
      await waitFor(() => expect(focus).toHaveBeenCalledWith(expect.objectContaining({
        detail: expect.objectContaining({ sourceId: source.sourceId, pageNumber: 17, quote: text }),
      })));
      expect(launch).toHaveBeenCalledTimes(1);
    } finally {
      offFocus();
    }
  });

  it('opens one reader window and re-sends the page jump until the reader acknowledges it', async () => {
    vi.useFakeTimers();
    try {
      const focuses: Array<{ sourceId?: string; pageNumber?: number; quote?: string; acknowledge?: (ok: boolean) => void }> = [];
      const documentDispatch = document.dispatchEvent.bind(document);
      const dispatchSpy = vi.spyOn(document, 'dispatchEvent').mockImplementation((event) => {
        if (event.type === 'pdf-ref:focus') focuses.push((event as CustomEvent).detail);
        return documentDispatch(event);
      });
      render(<WorkbenchEventBridge />);

      await act(async () => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', { detail: { sourceId: 'tb_42', pageNumber: 12, quote: '特征值' } }));
      });
      act(() => { vi.advanceTimersByTime(0); });
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({ typeId: 'textbook', instanceKey: 'tb_42' }));

      // 资源窗冷开：前几次派发没有阅读器接（旧的 0/250/800ms 三连发到这里就全部落空了）
      act(() => { vi.advanceTimersByTime(1000); });
      expect(focuses).toHaveLength(3);
      // 阅读器挂上后的下一次重发被接住并确认
      act(() => { vi.advanceTimersByTime(700); });
      expect(focuses).toHaveLength(4);
      expect(focuses[3]).toEqual(expect.objectContaining({ sourceId: 'tb_42', pageNumber: 12, quote: '特征值', path: '/tb_42' }));
      focuses[3]!.acknowledge?.(true);
      // 确认之后不再重发
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(focuses).toHaveLength(4);
      dispatchSpy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits until workbenchBus is enabled before consuming ?shortcut=review', () => {
    window.history.replaceState(null, '', '/?shortcut=review');
    isEnabled.mockReturnValue(false);
    launch.mockReturnValue('win-flashcards-1');

    render(<WorkbenchEventBridge />);
    expect(launch).not.toHaveBeenCalled();
    expect(new URLSearchParams(window.location.search).get('shortcut')).toBe('review');

    isEnabled.mockReturnValue(true);
    act(() => {
      notifyWorkbenchHostChanged();
    });

    expect(launch).toHaveBeenCalledWith({ typeId: 'flashcards', reason: 'api' });
    expect(new URLSearchParams(window.location.search).has('shortcut')).toBe(false);
  });

  it('leaves legacy refs (no sourceId, or an id without a resource prefix) to the chat page', () => {
    render(<WorkbenchEventBridge />);
    act(() => {
      document.dispatchEvent(new CustomEvent('pdf-ref:open', { detail: { pageNumber: 3 } }));
      document.dispatchEvent(new CustomEvent('pdf-ref:open', { detail: { sourceId: 'sha256:abcdef', pageNumber: 7 } }));
    });
    // 对话页从会话附件里解析这类引用；桌面这边不另开一扇（打不开的）'file' 窗
    expect(launch).not.toHaveBeenCalled();
  });

  it('launches file-preview (not legacy file) with beside placement for att_* PDF citations', () => {
    vi.useFakeTimers();
    sourceWindows.win_chat = { typeId: 'chat' };
    try {
      resourceTypeToAppTypeIdMock.mockImplementation((type: string) =>
        type === 'file' || type === 'textbook' || type === 'image' ? 'file-preview' : null,
      );
      render(<WorkbenchEventBridge />);

      act(() => {
        document.dispatchEvent(new CustomEvent('pdf-ref:open', {
          detail: { sourceId: 'att_pdf1', pageNumber: 5, sourceWindowId: 'win_chat' },
        }));
      });

      act(() => { vi.advanceTimersByTime(0); });
      expect(resourceTypeToAppTypeIdMock).toHaveBeenCalledWith('file');
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledWith(expect.objectContaining({
        typeId: 'file-preview',
        instanceKey: 'att_pdf1',
        placement: { mode: 'beside', anchorWindowId: 'win_chat' },
      }));
    } finally {
      delete sourceWindows.win_chat;
      vi.useRealTimers();
    }
  });

  it('falls back to file-preview when resourceTypeToAppTypeId returns null', () => {
    resourceTypeToAppTypeIdMock.mockReturnValue(null);
    render(<WorkbenchEventBridge />);

    fire('CHAT_OPEN_ATTACHMENT_PREVIEW', { id: 'att_unknown', type: 'attachment', title: 'Doc.pdf' });

    expect(launch).toHaveBeenCalledWith(expect.objectContaining({
      typeId: 'file-preview',
      instanceKey: 'att_unknown',
    }));
  });
});

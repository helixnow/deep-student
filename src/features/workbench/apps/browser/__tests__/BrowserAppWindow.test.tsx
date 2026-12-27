import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useBrowserSessionStore } from '@/features/browser';
import {
  __resetBrowserChatHandoffForTests,
  peekPendingBrowserChatHandoffs,
  registerBrowserChatHandoffConsumer,
} from '@/shared/browserChatHandoff';

const mockSession = vi.hoisted(() => ({
  sessionId: 'bs_1' as string | null,
  currentUrl: 'https://example.com',
  title: 'Example',
  canGoBack: true,
  canGoForward: false,
  controlMode: 'user' as 'user' | 'agent',
  userTakeover: false,
  takeoverReason: null as string | null,
  sharedTab: null as {
    kind: 'user_tab' | 'agent_session';
    chatSessionId: string;
    browserSessionId: string;
    tabId: string;
    origin: string;
    title: string;
    sharedAt: string;
  } | null,
  pendingHandoff: null as {
    handoffId: string;
    chatSessionId: string | null;
    messageId: string | null;
    variantId: string | null;
    blockId: string | null;
    toolCallId: string | null;
    tabId: string;
    origin: string | null;
    reason: string;
    createdAt: string;
  } | null,
  endedHandoffNotice: false,
  handbackBusy: false,
  remoteDisconnected: false,
  remoteDisconnectReason: null as string | null,
  loading: false,
  lastError: null as string | null,
  addressDraft: 'https://example.com',
  contentVisible: true,
  tabs: [{ tabId: 't1', url: 'https://example.com', title: 'Example', active: true }],
  activeTabId: 't1' as string | null,
  screencastFrame: null as {
    data: string;
    mimeType: 'image/jpeg' | 'image/png';
    width: number;
    height: number;
    timestamp: number;
  } | null,
  navigate: vi.fn(async () => undefined),
  back: vi.fn(async () => undefined),
  forward: vi.fn(async () => undefined),
  reload: vi.fn(async () => undefined),
  stopLoading: vi.fn(),
  takeOver: vi.fn(async () => undefined),
  shareTab: vi.fn(async () => ({
    sessionId: 'bs_1',
    currentUrl: 'https://example.com',
    title: 'Example',
    canGoBack: true,
    canGoForward: false,
    controlMode: 'user' as const,
    loading: false,
    history: [],
    historyIndex: 0,
    agentAutomationSupported: true,
    error: null,
  })),
  resumeAgentControl: vi.fn(async () => ({
    resumed: true,
    cancelled: false,
    handoffId: 'bs_1:handoff:1',
    chatSessionId: 'chat_1',
    messageId: 'msg_1',
    variantId: null,
    blockId: 'blk_1',
    toolCallId: 'call_1',
    tabId: 't1',
    origin: 'https://example.com',
    title: 'Example',
    snapshot: '<untrusted_web_content>ok</untrusted_web_content>',
    state: {
      sessionId: 'bs_1',
      currentUrl: 'https://example.com',
      title: 'Example',
      canGoBack: true,
      canGoForward: false,
      controlMode: 'agent' as const,
      loading: false,
      history: [],
      historyIndex: 0,
      agentAutomationSupported: true,
      error: null,
    },
  })),
  cancelHandback: vi.fn(async () => ({
    resumed: false,
    cancelled: true,
    handoffId: 'bs_1:handoff:1',
    chatSessionId: 'chat_1',
    messageId: 'msg_1',
    variantId: null,
    blockId: 'blk_1',
    toolCallId: 'call_1',
    tabId: 't1',
    origin: 'https://example.com',
    title: 'Example',
    snapshot: null,
    state: {
      sessionId: 'bs_1',
      currentUrl: 'https://example.com',
      title: 'Example',
      canGoBack: true,
      canGoForward: false,
      controlMode: 'user' as const,
      loading: false,
      history: [],
      historyIndex: 0,
      agentAutomationSupported: true,
      error: null,
    },
  })),
  dismissEndedHandoffNotice: vi.fn(),
  showContent: vi.fn(async () => true),
  setAddressDraft: vi.fn(),
  closeSession: vi.fn(async () => undefined),
  refreshTabs: vi.fn(async () => undefined),
  createTab: vi.fn(async () => undefined),
  switchTab: vi.fn(async () => undefined),
  closeTab: vi.fn(async () => undefined),
  sendRemoteInput: vi.fn(async () => undefined),
  reconnectRemote: vi.fn(async () => undefined),
  promoteToInteractive: vi.fn(async () => 'embedded' as const),
  clearError: vi.fn(),
  dismissDownloadNotice: vi.fn(),
  dismissLocalOriginPrompt: vi.fn(),
  pendingDownloadNotice: null as {
    downloadId: string;
    filename: string;
    extension: string;
  } | null,
  pendingLocalOriginPrompt: null as {
    origin: string;
    url: string;
    reason: string;
  } | null,
  hydrateFromRust: vi.fn(async () => undefined),
}));

const mockBrowserApi = vi.hoisted(() => ({
  getSurfaceHostMode: vi.fn(async () => 'embedded'),
  setSurfaceBounds: vi.fn(async () => 'embedded'),
  setSurfaceVisibility: vi.fn(async () => 'embedded'),
  promoteToInteractive: vi.fn(async () => 'embedded'),
  releaseSurfaceFocus: vi.fn(async () => undefined),
  extractContent: vi.fn(async () => ({
    url: 'https://example.com',
    title: 'Example',
    markdown: '# Extracted\n\nHello',
    totalChars: 18,
    truncated: false,
  })),
  savePageToVfs: vi.fn(async () => ({
    ok: true,
    resourceId: 'res_1',
    fileId: 'file_1',
    vectorIndexQueued: true,
  })),
  importDownloadToVfs: vi.fn(async () => ({
    ok: true,
    resourceId: 'res_dl_1',
    path: '/Downloads/paper.pdf',
  })),
  listDownloads: vi.fn(),
  grantLocalAccess: vi.fn(async (origin: string, scope: 'session' | 'once') => ({
    ok: true,
    origin,
    scope,
  })),
  captureViewportSnapshot: vi.fn(async () => ({
    ok: true,
    dataUrl: 'data:image/png;base64,AA==',
    mimeType: 'image/png',
    width: 1000,
    height: 600,
  })),
  captureRegion: vi.fn(async () => ({
    ok: true,
    dataUrl: 'data:image/png;base64,CROPPED==',
    mimeType: 'image/png',
    width: 300,
    height: 150,
    semanticMarkdown: '$$E = mc^2$$',
  })),
  videoControl: vi.fn(async () => ({
    hasVideo: false,
    currentTime: 0,
    duration: 0,
    paused: true,
    playbackRate: 1,
    activeCaptionText: null,
    rect: null,
  })),
  captureVideoMoment: vi.fn(async () => ({
    ok: true,
    imageDataUrl: 'data:image/jpeg;base64,VID==',
    currentTime: 95,
    duration: 600,
    pageUrl: 'https://www.bilibili.com/video/BV1test',
    pageTitle: '高等数学公开课',
    activeCaptionText: '链式法则推导',
  })),
  ackScreencastFrame: vi.fn(async () => undefined),
  reconnectRemote: vi.fn(async () => undefined),
}));

const showGlobalNotificationMock = vi.hoisted(() => vi.fn());
const copyTextToClipboardMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-i18next')>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown>) =>
        opts?.error ? `${key}:${String(opts.error)}` : key,
    }),
  };
});

vi.mock('@/features/browser/hooks/useBrowserSession', () => ({
  useBrowserSession: () => mockSession,
}));

vi.mock('@/features/browser/browserApi', () => ({
  browserApi: mockBrowserApi,
  localizeBrowserGateMessage: (msg: string) => msg,
}));

const mockGates = vi.hoisted(() => ({
  resolveBrowserLaunchability: vi.fn(async () => ({ open: true, closeMessage: null })),
  resolveEffectiveBrowserCapability: vi.fn(async () => ({
    status: 'available' as const,
    workbenchModeEnabled: true,
    browserEnabled: true,
    browserFeatureFlagEnabled: true,
    agentControlEnabled: true,
    agentFeatureFlagEnabled: true,
    hostMode: 'embedded',
    agentAutomationSupported: true,
    closeMessage: null,
  })),
  activateBrowserCoVision: vi.fn(async () => ({
    ok: true,
    capability: {
      status: 'available' as const,
      workbenchModeEnabled: true,
      browserEnabled: true,
      browserFeatureFlagEnabled: true,
      agentControlEnabled: true,
      agentFeatureFlagEnabled: true,
      hostMode: 'embedded',
      agentAutomationSupported: true,
      closeMessage: null,
    },
  })),
}));

vi.mock('@/features/browser/gates', () => mockGates);

vi.mock('@/components/UnifiedNotification', () => ({
  showGlobalNotification: showGlobalNotificationMock,
}));

vi.mock('@/utils/clipboardUtils', () => ({
  copyTextToClipboard: copyTextToClipboardMock,
}));

vi.mock('../../core/shortcuts', () => ({
  useWorkbenchOverlay: () => false,
}));

const mockWindowStoreState = vi.hoisted(() => ({
  windows: { w1: { minimized: false } } as Record<string, { minimized?: boolean; typeId?: string; instanceKey?: string }>,
  focusStack: ['w1'] as string[],
  focusWindow: vi.fn(),
}));

vi.mock('../../../core/windowStore', () => ({
  useWindowStore: { getState: () => mockWindowStoreState },
  useWindowTransientPhase: () => null,
}));

vi.mock('../../components/appsPanelStore', () => ({
  useAppsPanelOpen: () => false,
}));

vi.mock('../system/useWbSysSize', () => ({
  useWbSysSize: () => ({ ref: { current: null } }),
}));

import BrowserAppWindow from '../BrowserAppWindow';

const baseProps = {
  windowId: 'w1',
  instanceKey: null,
  launchPayload: undefined,
  onTitleChange: vi.fn(),
  requestClose: vi.fn(),
  isActive: true,
  isVisible: true,
};

describe('BrowserAppWindow chrome & host modes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockBrowserApi.listDownloads.mockReset();
    mockSession.sessionId = 'bs_1';
    mockSession.currentUrl = 'https://example.com';
    mockSession.title = 'Example';
    mockSession.canGoBack = true;
    mockSession.canGoForward = false;
    mockSession.controlMode = 'user';
    mockSession.userTakeover = false;
    mockSession.takeoverReason = null;
    mockSession.sharedTab = null;
    mockSession.pendingHandoff = null;
    mockSession.endedHandoffNotice = false;
    mockSession.handbackBusy = false;
    mockSession.remoteDisconnected = false;
    mockSession.remoteDisconnectReason = null;
    mockSession.loading = false;
    mockSession.lastError = null;
    mockSession.addressDraft = 'https://example.com';
    mockSession.contentVisible = true;
    mockSession.tabs = [
      { tabId: 't1', url: 'https://example.com', title: 'Example', active: true },
    ];
    mockSession.activeTabId = 't1';
    mockSession.screencastFrame = null;
    mockBrowserApi.getSurfaceHostMode.mockResolvedValue('embedded');
    copyTextToClipboardMock.mockResolvedValue(true);
    mockWindowStoreState.windows = { w1: { minimized: false } };
    mockWindowStoreState.focusStack = ['w1'];
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    __resetBrowserChatHandoffForTests();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    __resetBrowserChatHandoffForTests();
    useBrowserSessionStore.setState({
      pendingAnchorReveal: null,
      pendingDownloadNotice: null,
      pendingLocalOriginPrompt: null,
      activeVideo: null,
      cachedSurfaceSnapshotUrl: null,
    });
  });

  it('renders single-row toolbar with reload, extract, new-tab and preserves data-control-mode', async () => {
    const { container } = render(<BrowserAppWindow {...baseProps} />);

    // No separate stacked AgentBar banner row
    expect(container.querySelector('.wb-browser-agent')).toBeNull();
    expect(container.querySelector('[data-control-mode="user"]')).toBeTruthy();

    // Reload button is shown when idle with an active session
    const reloadBtn = screen.getByRole('button', { name: 'browser.reload' });
    fireEvent.click(reloadBtn);
    expect(mockSession.reload).toHaveBeenCalledTimes(1);

    // Single active tab renders in TabStrip alongside its single new-tab button
    expect(container.querySelector('[data-wb-browser-tab-strip]')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Example' })).toHaveAttribute('aria-selected', 'true');
    const newTabBtn = screen.getByRole('button', { name: 'browser.newTab' });
    fireEvent.click(newTabBtn);
    expect(mockSession.createTab).toHaveBeenCalledTimes(1);

    // Authoritative save-to-learning-space button waits for honest receipt before notifying
    const saveBtn = screen.getByRole('button', { name: 'browser.saveToLearningSpace' });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(mockBrowserApi.savePageToVfs).toHaveBeenCalledWith('bs_1', undefined, expect.any(Function));
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('success', 'browser.savePageSuccess');
    });

    // Copy Markdown lives inside the More AppMenu and reports real clipboard errors
    showGlobalNotificationMock.mockClear();
    fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
    const copyMenuItem = await screen.findByText('browser.copyMarkdown');
    fireEvent.click(copyMenuItem);
    await waitFor(() => {
      expect(mockBrowserApi.extractContent).toHaveBeenCalledWith('bs_1');
      expect(copyTextToClipboardMock).toHaveBeenCalledWith('# Extracted\n\nHello');
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('success', 'browser.extractSuccess');
    });

    showGlobalNotificationMock.mockClear();
    copyTextToClipboardMock.mockRejectedValueOnce(new Error('Clipboard unavailable'));
    fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
    fireEvent.click(await screen.findByText('browser.copyMarkdown'));
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith(
        'error',
        'browser.extractFailed:Clipboard unavailable',
      );
    });
  });

  it('names each close action, moves keyboard focus between tabs and restores it on close', async () => {
    const second = { tabId: 't2', url: 'https://lesson.example/two', title: '第二章', active: false };
    mockSession.tabs.push(second);
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    const firstTab = screen.getByRole('tab', { name: 'Example' });
    const secondTab = screen.getByRole('tab', { name: '第二章' });
    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: 'ArrowRight' });
    expect(secondTab).toHaveFocus();
    expect(mockSession.switchTab).toHaveBeenCalledWith('t2');
    const close = screen.getByRole('button', { name: /browser.closeTab.*第二章/ });
    close.focus();
    fireEvent.click(close);
    mockSession.tabs = mockSession.tabs.slice(0, 1);
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(firstTab).toHaveFocus();
    firstTab.focus();
    fireEvent.keyDown(firstTab, { key: 'Delete' });
    expect(mockSession.closeTab).toHaveBeenCalledWith('t1');
    mockSession.sessionId = null;
    mockSession.tabs = [];
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByRole('textbox')).toHaveFocus();
  });

  it('rechecks a provisional title and distinguishes reordered tabs with equal first and last segments', async () => {
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('remote');
    const course = (letter: string) => '热力学实验手记 · 第四章 · 课次 ' + letter + ' · 本科讲义';
    const x = { tabId: 'x', title: course('X'), url: 'https://example.com/X', active: false };
    const y = { tabId: 'y', title: 'example.com/Y', url: 'https://example.com/Y', active: true };
    mockSession.tabs = [x, y];
    mockSession.activeTabId = 'y';
    mockSession.currentUrl = y.url;
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByRole('tab', { name: y.title })).toHaveAttribute('aria-selected', 'true');
    await waitFor(() => expect(mockSession.refreshTabs.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 1800 });
    mockSession.tabs = [{ ...y, title: course('Y') }, x];
    rerender(<BrowserAppWindow {...baseProps} />);
    const active = screen.getByRole('tab', { name: course('Y') });
    expect(active).toHaveAttribute('aria-selected', 'true');
    expect(active).toHaveTextContent('课次 Y');
    expect(screen.getByRole('tab', { name: course('X') })).toHaveTextContent('课次 X');
  });

  it('focuses the address of the new blank tab and keeps the localized title', async () => {
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    const add = screen.getByRole('button', { name: 'browser.newTab' });
    add.focus();
    fireEvent.click(add);
    mockSession.tabs.push({ tabId: 't2', url: 'about:blank', title: '', active: true });
    mockSession.currentUrl = 'about:blank';
    mockSession.addressDraft = '';
    mockSession.activeTabId = 't2';
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByRole('textbox')).toHaveFocus();
    expect(screen.getByRole('tab', { name: 'browser.tabs.untitled' })).toHaveAttribute('aria-selected', 'true');
  });

  it.each([[360, 640], [430, 860], [844, 390], [540, 600]])(
    'keeps navigation and copy controls available at %d × %d with a long address',
    async (width, height) => {
      const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
        .mockReturnValue(new DOMRect(0, 0, width, height));
      vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
      try {
        mockSession.addressDraft = 'https://lesson.example/' + '章节-title-'.repeat(80);
        const { container, unmount } = render(<BrowserAppWindow {...baseProps} />);
        await waitFor(() => expect(container.querySelector('[data-wb-browser-app]'))
          .toHaveAttribute('data-toolbar-layout', width < 760 ? 'compact' : 'wide'));
        expect(screen.getByRole('textbox')).toHaveValue(mockSession.addressDraft);
        fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
        expect(await screen.findByText('browser.copyMarkdown')).toBeTruthy();
        if (width < 760) expect(screen.getByText('browser.reload')).toBeTruthy();
        else expect(screen.getByLabelText('browser.reload')).toBeTruthy();
        unmount();
      } finally {
        rect.mockRestore();
        vi.unstubAllGlobals();
      }
    },
  );

  it('does not write an empty extraction to the clipboard or report success', async () => {
    mockBrowserApi.extractContent.mockResolvedValueOnce({
      url: mockSession.currentUrl, title: 'Empty', markdown: '   ', totalChars: 0, truncated: false,
    });
    render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
    fireEvent.click(await screen.findByText('browser.copyMarkdown'));
    await act(async () => {});
    expect(copyTextToClipboardMock).not.toHaveBeenCalled();
    expect(showGlobalNotificationMock).toHaveBeenCalledWith('error', expect.stringContaining('browser.extractFailed'));
  });

  it('does not copy a previous tab after switching to a second tab at the same URL', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof mockBrowserApi.extractContent>>) => void;
    mockBrowserApi.extractContent.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
    fireEvent.click(await screen.findByText('browser.copyMarkdown'));
    mockSession.activeTabId = 't2';
    rerender(<BrowserAppWindow {...baseProps} />);
    await act(async () => resolve({
      url: mockSession.currentUrl, title: 'Old tab', markdown: 'stale', totalChars: 5, truncated: false,
    }));
    expect(copyTextToClipboardMock).not.toHaveBeenCalled();
  });

  it('leaves the second download available when the first import finishes', async () => {
    let resolve!: (value: Awaited<ReturnType<typeof mockBrowserApi.importDownloadToVfs>>) => void;
    mockBrowserApi.importDownloadToVfs.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const notice = { downloadId: 'd1', filename: 'a.pdf', extension: '.pdf' };
    useBrowserSessionStore.setState({ pendingDownloadNotice: notice });
    render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByTestId('wb-browser-import-download-btn'));
    const second = { ...notice, downloadId: 'd2', filename: 'b.pdf' };
    act(() => useBrowserSessionStore.setState({ pendingDownloadNotice: second }));
    await act(async () => resolve({ ok: true, resourceId: 'res_1', path: '/a.pdf' }));
    expect(useBrowserSessionStore.getState().pendingDownloadNotice).toEqual(second);
  });

  it('does not close the new single-instance window when its predecessor finishes unmounting', async () => {
    const { unmount } = render(<BrowserAppWindow {...baseProps} />);
    mockWindowStoreState.windows = { w2: { minimized: false, typeId: 'browser' } };
    unmount();
    await act(async () => {});
    expect(mockSession.closeSession).not.toHaveBeenCalled();
  });

  it('only auto-imports the requested paper, leaving unrelated PDFs for manual import', async () => {
    const pdfUrl = 'https://papers.example/requested.pdf';
    mockBrowserApi.savePageToVfs.mockResolvedValueOnce({
      ok: true, resourceId: 'paper', fileId: 'file', vectorIndexQueued: true, pdfUrl,
    });
    render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.saveToLearningSpace' }));
    await act(async () => {});
    const action = showGlobalNotificationMock.mock.calls.find((call) =>
      call[3]?.action?.label === 'browser.fetchPaperPdf')?.[3].action;
    expect(action).toBeTruthy();
    await act(async () => action.onClick());
    const first = { downloadId: 'unrelated', browserSessionId: 'bs_1', url: 'https://other.example/x.pdf', filename: 'x.pdf', extension: '.pdf' };
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: first }));
    expect(mockBrowserApi.importDownloadToVfs).not.toHaveBeenCalled();
    mockBrowserApi.listDownloads.mockResolvedValueOnce([{
      id: 'requested', browserSessionId: 'bs_1', url: pdfUrl, state: 'completed', startedAt: new Date().toISOString(),
    }]);
    await act(async () => useBrowserSessionStore.setState({
      pendingDownloadNotice: { ...first, downloadId: 'requested', url: pdfUrl, filename: 'requested.pdf' },
    }));
    expect(mockBrowserApi.importDownloadToVfs).toHaveBeenCalledWith('requested');
  });

  async function requestPaperEdition(url = 'https://papers.example/paper.pdf?edition=2') {
    mockBrowserApi.savePageToVfs.mockResolvedValueOnce({
      ok: true, resourceId: 'paper', fileId: 'file', vectorIndexQueued: true, pdfUrl: url,
    });
    const view = render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.saveToLearningSpace' }));
    await act(async () => {});
    const action = showGlobalNotificationMock.mock.calls.find((call) =>
      call[3]?.action?.label === 'browser.fetchPaperPdf')?.[3].action;
    await act(async () => action.onClick());
    const notice = { downloadId: 'paper', browserSessionId: 'bs_1', filename: 'paper.pdf', extension: '.pdf' };
    const row = { id: notice.downloadId, browserSessionId: 'bs_1', state: 'completed', url, startedAt: new Date().toISOString() };
    return { ...view, notice, row };
  }

  it('rejects an older transfer of the same public PDF and a notice without a session', async () => {
    const { notice, row } = await requestPaperEdition('https://papers.example/paper.pdf');
    const completion = { ...notice, url: row.url };
    mockBrowserApi.listDownloads.mockResolvedValueOnce([{ ...row, startedAt: new Date(0).toISOString() }]);
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: { ...completion, browserSessionId: null } }));
    expect(mockBrowserApi.listDownloads).not.toHaveBeenCalled();
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: completion }));
    expect(mockBrowserApi.listDownloads).toHaveBeenCalledTimes(1);
    expect(mockBrowserApi.importDownloadToVfs).not.toHaveBeenCalled();
  });

  it.each(['page', 'focus', 'download navigation'] as const)('checks the requesting window across %s before completion', async change => {
    const { notice, row, rerender } = await requestPaperEdition();
    if (change === 'page') mockSession.currentUrl = 'https://other.example/';
    if (change === 'download navigation') mockSession.currentUrl = `${row.url}#__ds_download=1`;
    rerender(<BrowserAppWindow {...baseProps} isActive={change !== 'focus'} />);
    rerender(<BrowserAppWindow {...baseProps} />);
    mockBrowserApi.listDownloads.mockResolvedValue([row]);
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: notice }));
    const count = change === 'download navigation' ? 1 : 0;
    expect(mockBrowserApi.listDownloads).toHaveBeenCalledTimes(count);
    expect(mockBrowserApi.importDownloadToVfs).toHaveBeenCalledTimes(count);
  });

  it('resolves a private PDF address only from the requesting session and exact completed ID', async () => {
    const { notice, row } = await requestPaperEdition();
    mockBrowserApi.listDownloads.mockResolvedValueOnce([{ ...row, url: `${row.url}#page=3` }]);
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: { ...notice, browserSessionId: 'other' } }));
    expect(mockBrowserApi.listDownloads).not.toHaveBeenCalled();
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: notice }));
    expect(mockBrowserApi.listDownloads).toHaveBeenCalledWith('bs_1');
    expect(mockBrowserApi.importDownloadToVfs).toHaveBeenCalledExactlyOnceWith('paper');
  });

  it.each(['unavailable', 'different edition', 'stale', 'duplicate', 'concurrent', 'wrong session', 'processing'] as const)(
    'leaves the file available for manual import on a %s manifest result',
    async outcome => {
      const { notice, row } = await requestPaperEdition();
      if (outcome === 'unavailable') mockBrowserApi.listDownloads.mockRejectedValueOnce(new Error('unavailable'));
      else {
        if (outcome === 'different edition') row.url = row.url.replace('edition=2', 'edition=3');
        if (outcome === 'stale') row.startedAt = new Date(0).toISOString();
        if (outcome === 'wrong session') row.browserSessionId = 'other';
        if (outcome === 'processing') row.state = 'processing';
        const rows = [row];
        if (outcome === 'duplicate') rows.push(row);
        if (outcome === 'concurrent') rows.push({ ...row, id: 'another', state: 'started' });
        mockBrowserApi.listDownloads.mockResolvedValueOnce(rows);
      }
      await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: notice }));
      await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: { ...notice } }));
      expect(mockBrowserApi.listDownloads).toHaveBeenCalledTimes(1);
      expect(mockBrowserApi.importDownloadToVfs).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('wb-browser-import-download-btn'));
      await act(async () => {});
      expect(mockBrowserApi.importDownloadToVfs).toHaveBeenCalledExactlyOnceWith('paper');
    },
  );

  it.each(['tab', 'session', 'window', 'notice'] as const)('drops a late manifest after a changed %s', async change => {
    const { notice, row, rerender } = await requestPaperEdition();
    let resolve!: (rows: unknown[]) => void;
    mockBrowserApi.listDownloads.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: notice }));
    if (change === 'tab') mockSession.activeTabId = 'other';
    if (change === 'session') mockSession.sessionId = 'bs_2';
    if (change === 'notice') act(() => useBrowserSessionStore.setState({ pendingDownloadNotice: null }));
    rerender(<BrowserAppWindow {...baseProps} isActive={change !== 'window'} />);
    await act(async () => resolve([row]));
    if (change === 'notice') {
      await act(async () => useBrowserSessionStore.setState({ pendingDownloadNotice: { ...notice } }));
      expect(mockBrowserApi.listDownloads).toHaveBeenCalledTimes(1);
    }
    expect(mockBrowserApi.importDownloadToVfs).not.toHaveBeenCalled();
  });

  it('does not steal focus when a background browser receives a focus payload', () => {
    const { getByRole } = render(
      <BrowserAppWindow {...baseProps} isActive={false} launchPayload={{ focusAddress: true }} />,
    );
    expect(getByRole('textbox')).not.toHaveFocus();
  });

  it('shows inline agent control pill and takeOver button in agent mode', () => {
    mockSession.controlMode = 'agent';
    const { container } = render(<BrowserAppWindow {...baseProps} />);

    const control = container.querySelector('.wb-browser-toolbar [data-control-mode="agent"]');
    expect(control).toBeTruthy();
    const takeOverBtn = screen.getByRole('button', { name: 'browser.takeOver' });
    fireEvent.click(takeOverBtn);
    expect(mockSession.takeOver).toHaveBeenCalledTimes(1);
  });

  it('renders dedicated headless and unsupported hostMode views', async () => {
    mockBrowserApi.getSurfaceHostMode
      .mockResolvedValueOnce('headless')
      .mockResolvedValueOnce('embedded');
    const { container, unmount } = render(<BrowserAppWindow {...baseProps} />);

    await waitFor(() => {
      expect(container.querySelector('[data-wb-browser-headless]')).toBeTruthy();
    });
    const promoteBtn = screen.getByRole('button', { name: 'browser.promoteForeground' });
    fireEvent.click(promoteBtn);
    await waitFor(() => {
      expect(mockSession.promoteToInteractive).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-wb-browser-headless]')).toBeNull();
    });
    unmount();

    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('unsupported');
    const { container: unsupportedContainer } = render(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => {
      expect(unsupportedContainer.querySelector('[data-wb-browser-unsupported]')).toBeTruthy();
    });
  });

  it('does not reveal an embedded surface during a pending probe or overwrite a newer remote session', async () => {
    let finish!: (mode: string) => void;
    const firstMode = new Promise<string>(resolve => { finish = resolve; });
    mockBrowserApi.getSurfaceHostMode.mockImplementationOnce(() => firstMode).mockResolvedValueOnce('remote');
    const { container, rerender } = render(<BrowserAppWindow {...baseProps} />);
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await act(nextFrame);
    expect(mockBrowserApi.setSurfaceBounds).not.toHaveBeenCalled();
    expect(mockBrowserApi.setSurfaceVisibility).not.toHaveBeenCalled();
    mockSession.sessionId = 'bs_2';
    rerender(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => expect(container.querySelector('[data-wb-browser-remote-viewport]')).toBeTruthy());
    await act(async () => {
      finish('embedded');
      window.dispatchEvent(new Event('resize'));
      await nextFrame();
    });
    expect(container.querySelector('[data-wb-browser-remote-viewport]')).toBeTruthy();
    expect(mockBrowserApi.setSurfaceBounds).not.toHaveBeenCalled();
    expect(mockBrowserApi.setSurfaceVisibility).not.toHaveBeenCalled();
  });

  it('hides the old embedded session and never borrows its mode while a new headless session is pending', async () => {
    let finish!: (mode: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('embedded').mockImplementationOnce(() => pending);
    const { container, rerender } = render(<BrowserAppWindow {...baseProps} />);
    const slot = container.querySelector('[data-wb-browser-page-slot]') as HTMLElement;
    vi.spyOn(slot, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 50, 600, 400));
    await waitFor(() => expect(mockBrowserApi.setSurfaceVisibility).toHaveBeenCalledWith('bs_1', true, false));
    mockBrowserApi.setSurfaceVisibility.mockClear();
    mockBrowserApi.setSurfaceBounds.mockClear();

    mockSession.sessionId = 'bs_2';
    rerender(<BrowserAppWindow {...baseProps} />);
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    });
    expect(mockBrowserApi.setSurfaceVisibility.mock.calls).toEqual([['bs_1', false, false]]);
    expect(mockBrowserApi.setSurfaceBounds).not.toHaveBeenCalled();
    await act(async () => { finish('headless'); });
    await waitFor(() => expect(container.querySelector('[data-wb-browser-headless]')).toBeTruthy());
    expect(mockBrowserApi.setSurfaceVisibility).not.toHaveBeenCalledWith('bs_2', true, false);
  });

  it('hides a session that is already occluded when its native mode becomes known', async () => {
    let finish!: (mode: string) => void;
    const pending = new Promise<string>(resolve => { finish = resolve; });
    mockBrowserApi.getSurfaceHostMode.mockImplementationOnce(() => pending);
    render(<BrowserAppWindow {...baseProps} isVisible={false} />);
    await act(async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      finish('embedded');
    });
    await waitFor(() => expect(mockBrowserApi.setSurfaceVisibility).toHaveBeenCalledWith('bs_1', false, false));
    expect(mockBrowserApi.setSurfaceBounds).not.toHaveBeenCalled();
  });

  it('drops the rest of a drag after a same-address document replacement', async () => {
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('remote');
    mockSession.screencastFrame = { data: 'AA==', mimeType: 'image/png', width: 500, height: 250, timestamp: 1 };
    const previous = useBrowserSessionStore.getState();
    useBrowserSessionStore.setState({
      sessionId: mockSession.sessionId, currentUrl: mockSession.currentUrl,
      activeTabId: mockSession.activeTabId, documentRevision: 1,
    });
    const { container, unmount } = render(<BrowserAppWindow {...baseProps} />);
    try {
      await waitFor(() => expect(container.querySelector('[data-wb-browser-remote-canvas]')).toBeTruthy());
      const canvas = container.querySelector('[data-wb-browser-remote-canvas]')!;
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 500, 250));
      const pointer = (type: string, x: number) => fireEvent(canvas,
        new MouseEvent(type, { bubbles: true, clientX: x, clientY: 25, button: 0, buttons: type === 'pointerup' ? 0 : 1 }));
      pointer('pointerdown', 40);
      expect(mockSession.sendRemoteInput).toHaveBeenCalledWith(expect.objectContaining({ type: 'mousePressed' }));
      act(() => useBrowserSessionStore.setState({ documentRevision: 2 }));
      await act(async () => {
        pointer('pointermove', 100);
        pointer('pointerup', 140);
      });
      expect(mockSession.sendRemoteInput).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      useBrowserSessionStore.setState(previous);
    }
  });

  it('forwards throttled pointerMove and CJK IME compositionEnd in RemoteScreencastViewport', async () => {
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('remote');
    mockSession.screencastFrame = {
      data: 'AA==',
      mimeType: 'image/png',
      width: 1000,
      height: 500,
      timestamp: 1,
    };

    const { container } = render(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => {
      expect(container.querySelector('[data-wb-browser-remote-viewport]')).toBeTruthy();
    });

    const viewport = container.querySelector('[data-wb-browser-remote-viewport]') as HTMLElement;
    const img = container.querySelector('.wb-browser-remote-image') as HTMLImageElement;
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 250,
      right: 500,
      bottom: 250,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(1000);
    fireEvent(viewport, new MouseEvent('pointermove', { bubbles: true, clientX: 250, clientY: 125 }));
    expect(mockSession.sendRemoteInput).toHaveBeenCalledWith({
      type: 'mouseMoved',
      x: 500,
      y: 250,
      modifiers: [],
    });

    // Within 60ms throttle window -> skipped
    nowSpy.mockReturnValue(1030);
    fireEvent(viewport, new MouseEvent('pointermove', { bubbles: true, clientX: 300, clientY: 150 }));
    expect(mockSession.sendRemoteInput).toHaveBeenCalledTimes(1);

    // After 60ms -> forwarded
    nowSpy.mockReturnValue(1070);
    fireEvent(viewport, new MouseEvent('pointermove', { bubbles: true, clientX: 300, clientY: 150 }));
    expect(mockSession.sendRemoteInput).toHaveBeenCalledTimes(2);

    // Chinese IME composition: keyDown ignored during composition, compositionEnd emits insertText
    const imeInput = container.querySelector('.wb-browser-ime-input') as HTMLInputElement;
    act(() => {
      fireEvent.compositionStart(imeInput);
      fireEvent.keyDown(imeInput, { key: 'n' });
      fireEvent.compositionEnd(imeInput, { data: '你好' });
    });

    expect(mockSession.sendRemoteInput).toHaveBeenLastCalledWith({
      type: 'insertText',
      text: '你好',
    });
    nowSpy.mockRestore();
  });

  it('maps object-fit:contain letterbox coords, prevents default on pointerDown/wheel, and keeps IME focused', async () => {
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('remote');
    mockSession.screencastFrame = {
      data: 'AA==',
      mimeType: 'image/png',
      width: 1000,
      height: 500,
      timestamp: 2,
    };

    const { container } = render(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => {
      expect(container.querySelector('[data-wb-browser-remote-viewport]')).toBeTruthy();
    });

    const viewport = container.querySelector('[data-wb-browser-remote-viewport]') as HTMLElement;
    const img = container.querySelector('.wb-browser-remote-image') as HTMLImageElement;
    const imeInput = container.querySelector('.wb-browser-ime-input') as HTMLInputElement;

    // 500x500 container holding a 1000x500 (2:1) frame:
    // rendered box is 500x250 centered vertically -> y in [125, 375], x in [0, 500].
    vi.spyOn(img, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 500,
      right: 500,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    // Click inside top letterbox (y=50 < 125): must preventDefault, focus IME, and emit NO remote click
    const letterboxDown = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: 250,
      clientY: 50,
      button: 0,
    });
    act(() => {
      viewport.dispatchEvent(letterboxDown);
    });
    expect(letterboxDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(imeInput);
    expect(mockSession.sendRemoteInput).not.toHaveBeenCalled();

    // Click at rendered frame center (250, 250) -> maps to (500, 250)
    const centerDown = new MouseEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      clientX: 250,
      clientY: 250,
      button: 0,
    });
    act(() => {
      viewport.dispatchEvent(centerDown);
    });
    expect(centerDown.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(imeInput);
    expect(mockSession.sendRemoteInput).toHaveBeenCalledWith({
      type: 'mousePressed',
      x: 500,
      y: 250,
      button: 'left',
      buttons: 0,
      clickCount: 1,
      modifiers: [],
    });

    // Non-passive native wheel listener calls preventDefault and maps coords inside rendered box
    const wheelEvent = new WheelEvent('wheel', {
      bubbles: true,
      cancelable: true,
      clientX: 125,
      clientY: 187.5,
      deltaX: 0,
      deltaY: 120,
    });
    act(() => {
      viewport.dispatchEvent(wheelEvent);
    });
    expect(wheelEvent.defaultPrevented).toBe(true);
    expect(mockSession.sendRemoteInput).toHaveBeenLastCalledWith({
      type: 'mouseWheel',
      x: 250,
      y: 125,
      deltaX: 0,
      deltaY: 120,
      modifiers: [],
    });
  });

  it('renders takeover handback bar with resume and cancel DsButton controls, auto-promotes headless mode, and notifies only after honest receipt', async () => {
    mockSession.userTakeover = true;
    mockSession.takeoverReason = 'password_blocked';
    mockSession.pendingHandoff = {
      handoffId: 'bs_1:handoff:1',
      chatSessionId: 'chat_1',
      messageId: 'msg_1',
      variantId: null,
      blockId: 'blk_1',
      toolCallId: 'call_1',
      tabId: 't1',
      origin: 'https://example.com',
      reason: 'password_blocked',
      createdAt: '2026-11-30T00:00:00.000Z',
    };
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('headless');

    render(<BrowserAppWindow {...baseProps} />);

    const bar = await screen.findByTestId('wb-browser-handback');
    expect(bar).toBeTruthy();
    // Auto-promotes headless surface to visible interactive surface during pending login
    await waitFor(() => {
      expect(mockSession.promoteToInteractive).toHaveBeenCalledTimes(1);
    });

    const resumeBtn = screen.getByRole('button', { name: 'browser.resumeAgentControl' });
    fireEvent.click(resumeBtn);

    await waitFor(() => {
      expect(mockSession.resumeAgentControl).toHaveBeenCalledTimes(1);
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('success', 'browser.handbackResumed');
    });

    const cancelBtn = screen.getByRole('button', { name: 'browser.cancelHandback' });
    fireEvent.click(cancelBtn);
    await waitFor(() => {
      expect(mockSession.cancelHandback).toHaveBeenCalledTimes(1);
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('info', 'browser.handbackCancelled');
    });
  });

  it('hides handback banner during normal userTakeover without pendingHandoff and collapses after cancelHandback', () => {
    mockSession.userTakeover = true;
    mockSession.pendingHandoff = null;
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    expect(screen.queryByTestId('wb-browser-handback')).toBeNull();

    mockSession.pendingHandoff = {
      handoffId: 'bs_1:handoff:2',
      chatSessionId: 'chat_1',
      messageId: 'msg_1',
      variantId: null,
      blockId: 'blk_1',
      toolCallId: 'call_1',
      tabId: 't1',
      origin: 'https://example.com',
      reason: 'user_takeover',
      createdAt: '2026-11-30T00:00:00.000Z',
    };
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-handback')).toBeTruthy();

    // After cancelHandback clears pendingHandoff while keeping userTakeover=true, banner collapses
    mockSession.pendingHandoff = null;
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.queryByTestId('wb-browser-handback')).toBeNull();
  });

  it('shares and stops sharing the live tab with the active chat session, activating co-vision honestly when needed', async () => {
    mockWindowStoreState.windows = {
      w1: { minimized: false, typeId: 'browser' },
      wChat: { minimized: false, typeId: 'chat', instanceKey: 'chat_share_1' },
    };
    mockWindowStoreState.focusStack = ['w1', 'wChat'];
    mockGates.resolveEffectiveBrowserCapability.mockResolvedValueOnce({
      status: 'needs_activation' as unknown as 'available',
      workbenchModeEnabled: true,
      browserEnabled: true,
      browserFeatureFlagEnabled: true,
      agentControlEnabled: false,
      agentFeatureFlagEnabled: false,
      hostMode: 'embedded',
      agentAutomationSupported: true,
      closeMessage: 'disabled',
    });

    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    const shareBtn = screen.getByRole('button', { name: 'browser.shareCurrentTab' });
    fireEvent.click(shareBtn);

    await waitFor(() => {
      expect(mockGates.activateBrowserCoVision).toHaveBeenCalledTimes(1);
      expect(mockSession.shareTab).toHaveBeenCalledWith('chat_share_1', false);
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('success', 'browser.shareTabSuccess');
    });

    mockSession.sharedTab = {
      kind: 'user_tab',
      chatSessionId: 'chat_share_1',
      browserSessionId: 'bs_1',
      tabId: 't1',
      origin: 'https://example.com',
      title: 'Example',
      sharedAt: '2026-11-30T00:00:00.000Z',
    };
    rerender(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.stopSharingTab' }));

    await waitFor(() => {
      expect(mockSession.shareTab).toHaveBeenCalledWith('chat_share_1', true);
      expect(showGlobalNotificationMock).toHaveBeenCalledWith('success', 'browser.shareTabRevoked');
    });
  });

  it('renders ended-session cold-reload notice and dismisses cleanly, while keeping share-tab and new-tab accessible on empty session', async () => {
    mockSession.sessionId = null;
    mockSession.currentUrl = '';
    mockSession.tabs = [];
    mockSession.endedHandoffNotice = true;

    render(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-session-ended-notice')).toBeTruthy();

    const shareBtn = screen.getByRole('button', { name: 'browser.shareCurrentTab' });
    expect(shareBtn).toBeDisabled();

    fireEvent.click(screen.getByTestId('wb-browser-more-menu'));
    fireEvent.click(await screen.findByText('browser.newTab'));
    expect(mockSession.createTab).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'browser.dismissEndedBanner' }));
    expect(mockSession.dismissEndedHandoffNotice).toHaveBeenCalledTimes(1);
  });

  it('activates browser from gated empty state with single DsButton, dismisses error banner, and handles remote reconnect + auto-takeOver', async () => {
    mockSession.sessionId = null;
    mockGates.resolveBrowserLaunchability.mockResolvedValueOnce({
      open: false,
      closeMessage: 'browser.needBrowserEnabled',
    });

    const { unmount } = render(<BrowserAppWindow {...baseProps} />);
    const activateBtn = await screen.findByTestId('wb-browser-activate-btn');
    fireEvent.click(activateBtn);
    await waitFor(() => {
      expect(mockGates.activateBrowserCoVision).toHaveBeenCalledTimes(1);
    });
    unmount();

    mockSession.sessionId = 'bs_1';
    mockSession.lastError = 'Network timeout';
    mockSession.controlMode = 'agent';
    mockSession.remoteDisconnected = true;
    mockSession.remoteDisconnectReason = 'Remote disconnected';
    mockSession.pendingHandoff = {
      handoffId: 'bs_1:handoff:arb',
      chatSessionId: 'chat_1',
      messageId: 'msg_1',
      variantId: null,
      blockId: 'blk_1',
      toolCallId: 'call_1',
      tabId: 't1',
      origin: 'https://example.com',
      reason: 'user_takeover',
      createdAt: '2026-11-30T00:00:00.000Z',
    };
    useBrowserSessionStore.setState({
      pendingDownloadNotice: {
        downloadId: 'dl_arb_1',
        filename: 'lecture.pdf',
        extension: '.pdf',
      },
    });
    mockSession.screencastFrame = {
      data: 'AA==',
      mimeType: 'image/png',
      width: 1000,
      height: 500,
      timestamp: 3,
    };
    mockBrowserApi.getSurfaceHostMode.mockResolvedValue('remote');

    const { container, rerender } = render(<BrowserAppWindow {...baseProps} />);

    // Single-slot banner priority 1: error wins over reconnect, handback, and download
    await waitFor(() => {
      expect(screen.getByTestId('wb-browser-error')).toBeTruthy();
    });
    expect(screen.queryByTestId('wb-browser-remote-reconnect')).toBeNull();
    expect(screen.queryByTestId('wb-browser-handback')).toBeNull();
    expect(screen.queryByTestId('wb-browser-download-notice')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'browser.dismissError' }));
    expect(mockSession.clearError).toHaveBeenCalledTimes(1);

    // Priority 2: once error clears, reconnect takes the single slot
    mockSession.lastError = null;
    rerender(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => {
      expect(screen.getByTestId('wb-browser-remote-reconnect')).toBeTruthy();
    });
    expect(screen.queryByTestId('wb-browser-handback')).toBeNull();
    expect(screen.queryByTestId('wb-browser-download-notice')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'browser.remoteReconnectAction' }));
    expect(mockSession.reconnectRemote).toHaveBeenCalledTimes(1);

    // Priority 3: once reconnect clears, handback takes the single slot
    mockSession.remoteDisconnected = false;
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-handback')).toBeTruthy();
    expect(screen.queryByTestId('wb-browser-download-notice')).toBeNull();

    // Priority 4: once handback clears, download notice takes the single slot
    mockSession.pendingHandoff = null;
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-download-notice')).toBeTruthy();

    const viewport = container.querySelector('[data-wb-browser-remote-viewport]') as HTMLElement;
    const canvas = container.querySelector('[data-wb-browser-remote-canvas]') as HTMLCanvasElement;
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 250,
      right: 500,
      bottom: 250,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    act(() => {
      viewport.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 250, clientY: 125 }),
      );
    });
    expect(mockSession.takeOver).toHaveBeenCalledTimes(1);
  });

  it('opens frozen-frame region picker overlay via button and closes on Escape', async () => {
    render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.regionPicker.trigger' }));

    await waitFor(() => {
      expect(mockBrowserApi.captureViewportSnapshot).toHaveBeenCalledWith('bs_1');
      expect(screen.getByTestId('wb-browser-region-picker')).toBeTruthy();
    });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await waitFor(() => {
      expect(screen.queryByTestId('wb-browser-region-picker')).toBeNull();
    });
  });

  it('discards an in-flight screenshot when another tab shows the same URL', async () => {
    let finish!: (shot: Awaited<ReturnType<typeof mockBrowserApi.captureViewportSnapshot>>) => void;
    mockBrowserApi.captureViewportSnapshot.mockImplementationOnce(() =>
      new Promise((resolve) => { finish = resolve; }),
    );
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.regionPicker.trigger' }));
    mockSession.activeTabId = 't2';
    rerender(<BrowserAppWindow {...baseProps} />);
    await act(async () => {
      finish({ ok: true, dataUrl: 'data:image/png;base64,OLD', mimeType: 'image/png', width: 640, height: 480 });
    });
    expect(screen.queryByTestId('wb-browser-region-picker')).toBeNull();
    expect(useBrowserSessionStore.getState().cachedSurfaceSnapshotUrl).toBeNull();
  });

  it('never applies an open region selection to a new page in the same tab', async () => {
    const { rerender } = render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.regionPicker.trigger' }));
    await screen.findByTestId('wb-browser-region-picker');
    mockSession.currentUrl = 'https://another.example/';
    rerender(<BrowserAppWindow {...baseProps} />);
    expect(screen.queryByTestId('wb-browser-region-picker')).toBeNull();
    expect(useBrowserSessionStore.getState().cachedSurfaceSnapshotUrl).toBeNull();
  });

  it('shows one-click import banner for completed PDF download and imports into VFS', async () => {
    useBrowserSessionStore.setState({
      pendingDownloadNotice: {
        downloadId: 'dl_pdf_9',
        filename: 'attention.pdf',
        extension: '.pdf',
      },
    });
    render(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-download-notice')).toBeTruthy();

    fireEvent.click(screen.getByTestId('wb-browser-import-download-btn'));
    await waitFor(() => {
      expect(mockBrowserApi.importDownloadToVfs).toHaveBeenCalledWith('dl_pdf_9');
      expect(useBrowserSessionStore.getState().pendingDownloadNotice).toBeNull();
      expect(showGlobalNotificationMock).toHaveBeenCalledWith(
        'success',
        'browser.importDownloadSuccessWithPath',
      );
    });
  });

  it('shows LocalhostOriginGrantDialog and grants session access on click', async () => {
    useBrowserSessionStore.setState({
      pendingLocalOriginPrompt: {
        origin: 'http://localhost:8888',
        url: 'http://localhost:8888/lab',
        reason: 'local_network_blocked',
      },
    });
    render(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-local-origin-dialog')).toBeTruthy();

    fireEvent.click(screen.getByTestId('wb-browser-grant-session-btn'));
    await waitFor(() => {
      expect(mockBrowserApi.grantLocalAccess).toHaveBeenCalledWith(
        'http://localhost:8888',
        'session',
      );
      expect(useBrowserSessionStore.getState().pendingLocalOriginPrompt).toBeNull();
    });
  });

  it('routes native context-menu learning action events to chat/note/flashcard channels without leaking browser sessionId as chat sessionId (P0-6)', async () => {
    const received: Array<{ event: string; detail: unknown }> = [];
    const onAsk = (e: Event) => {
      const detail = (e as CustomEvent<{ acknowledge?: (ok: boolean) => void }>).detail;
      detail.acknowledge?.(true);
      received.push({ event: 'ask_ai', detail });
    };
    const eventTarget: EventTarget = window;
    eventTarget.addEventListener('browser:context-menu-ask-ai', onAsk);
    try {
      render(<BrowserAppWindow {...baseProps} />);
      act(() => {
        window.dispatchEvent(
          new CustomEvent('dstu-browser://context-menu-learning-action', {
            detail: {
              action: 'ask_ai',
              sessionId: 'bs_1',
              selectionText: 'Attention(Q, K, V)',
              selectionMarkdown: '$$\\text{Attention}(Q, K, V)$$',
              url: 'https://arxiv.org/abs/1706.03762',
              title: 'Attention Is All You Need',
            },
          }),
        );
      });
      await waitFor(() => {
        expect(received).toHaveLength(1);
        expect(received[0].detail).toMatchObject({
          action: 'ask_ai',
          browserSessionId: 'bs_1',
          selectionText: 'Attention(Q, K, V)',
          semanticMarkdown: '$$\\text{Attention}(Q, K, V)$$',
          selectionMarkdown: '$$\\text{Attention}(Q, K, V)$$',
          pageUrl: 'https://arxiv.org/abs/1706.03762',
          pageTitle: 'Attention Is All You Need',
        });
        expect((received[0].detail as { sessionId?: unknown }).sessionId).toBeUndefined();
      });
    } finally {
      eventTarget.removeEventListener('browser:context-menu-ask-ai', onAsk);
    }
  });

  it('maps object-fit:contain letterbox coords, preserves narrow single-line formula regions, and keeps picker open on save failure (P1-4/P1-6)', async () => {
    mockBrowserApi.captureViewportSnapshot.mockResolvedValueOnce({
      ok: true,
      dataUrl: 'data:image/png;base64,AA==',
      mimeType: 'image/png',
      width: 1280,
      height: 720,
    });

    const dispatchedPayloads: unknown[] = [];
    const onPrompt = (e: Event) => {
      const detail = (e as CustomEvent<{ acknowledge?: (ok: boolean) => void }>).detail;
      detail.acknowledge?.(true);
      dispatchedPayloads.push(detail);
    };
    window.addEventListener('browser:point-prompt-selected', onPrompt);

    try {
      render(<BrowserAppWindow {...baseProps} />);
      fireEvent.click(screen.getByRole('button', { name: 'browser.regionPicker.trigger' }));

      const canvas = (await screen.findByTestId(
        'wb-browser-region-picker-canvas',
      )) as HTMLCanvasElement;

      // Viewport is 1280x720 (16:9), container is 640x460 -> rendered box is 640x360 with 50px top/bottom letterbox
      vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        top: 0,
        width: 640,
        height: 460,
        right: 640,
        bottom: 460,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      // Drag a narrow single-line formula: width=100 CSS px (200 viewport px >= 8), height=2 CSS px (4 viewport px < 8)
      act(() => {
        canvas.dispatchEvent(
          new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 64, clientY: 150 }),
        );
        canvas.dispatchEvent(
          new MouseEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: 164, clientY: 152 }),
        );
        canvas.dispatchEvent(
          new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 164, clientY: 152 }),
        );
      });

      await waitFor(() => {
        expect((screen.getByTestId('wb-browser-picker-save-note') as HTMLButtonElement).disabled).toBe(false);
      });

      // Saving note without Notes backend fails -> MUST NOT close picker or drop selection
      fireEvent.click(screen.getByTestId('wb-browser-picker-save-note'));
      await waitFor(() => {
        expect(showGlobalNotificationMock).toHaveBeenCalled();
        expect(screen.getByTestId('wb-browser-region-picker')).toBeTruthy();
        expect((screen.getByTestId('wb-browser-picker-ask-ai') as HTMLButtonElement).disabled).toBe(false);
      });

      // Confirm Ask AI -> verifies narrow formula stayed kind='region' and mapped letterbox Y (150 - 50) * 2 = 200
      fireEvent.click(screen.getByTestId('wb-browser-picker-ask-ai'));
      await waitFor(() => {
        expect(dispatchedPayloads).toHaveLength(1);
        expect(dispatchedPayloads[0]).toMatchObject({
          kind: 'region',
          rect: {
            x: 128,
            y: 200,
            width: 200,
            height: 4,
          },
        });
      });
    } finally {
      window.removeEventListener('browser:point-prompt-selected', onPrompt);
    }
  });

  it('includes BibTeX copy action in save-page notification when bibtex is returned', async () => {
    mockBrowserApi.savePageToVfs.mockResolvedValueOnce({
      ok: true,
      resourceId: 'res_paper',
      fileId: 'file_paper',
      path: '/Papers/attention.md',
      bibtex: '@article{vaswani2017}',
      vectorIndexQueued: true,
    });
    render(<BrowserAppWindow {...baseProps} />);
    fireEvent.click(screen.getByRole('button', { name: 'browser.saveToLearningSpace' }));
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith(
        'success',
        'browser.savePageSuccessWithPath',
        undefined,
        expect.objectContaining({
          action: expect.objectContaining({
            label: 'browser.copyBibtex',
          }),
        }),
      );
    });
  });

  it('shows and clears the video bar from inspect results and ignores a late result after hiding', async () => {
    vi.useFakeTimers();
    try {
      const video = {
        hasVideo: true,
        currentTime: 252.4,
        duration: 1800,
        paused: false,
        playbackRate: 1.5,
        activeCaptionText: '我们来看分部积分法的核心定理',
        rect: null,
      };
      mockBrowserApi.videoControl.mockResolvedValueOnce(video);
      const view = render(<BrowserAppWindow {...baseProps} />);
      expect(screen.queryByTestId('wb-browser-video-bar')).toBeNull();
      await act(async () => { await Promise.resolve(); });
      expect(mockBrowserApi.videoControl).toHaveBeenCalledWith('bs_1', { action: 'inspect' });
      expect(useBrowserSessionStore.getState().activeVideo).toMatchObject(video);
      expect(screen.getByTestId('wb-browser-video-bar')).toBeTruthy();

      mockBrowserApi.videoControl.mockResolvedValueOnce({ ...video, hasVideo: false });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(useBrowserSessionStore.getState().activeVideo).toBeNull();
      expect(screen.queryByTestId('wb-browser-video-bar')).toBeNull();

      let finish!: (value: typeof video) => void;
      mockBrowserApi.videoControl.mockReturnValueOnce(new Promise<typeof video>((resolve) => {
        finish = resolve;
      }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(mockBrowserApi.videoControl).toHaveBeenCalledTimes(3);
      view.rerender(<BrowserAppWindow {...baseProps} isVisible={false} />);
      await act(async () => { finish(video); });
      expect(useBrowserSessionStore.getState().activeVideo).toBeNull();
      expect(screen.queryByTestId('wb-browser-video-bar')).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers Fetch Paper PDF action when savePageToVfs returns pdfUrl, renders video companion bar, and mounts zero-flicker standin on occlusion', async () => {
    mockBrowserApi.savePageToVfs.mockResolvedValueOnce({
      ok: true,
      resourceId: 'res_paper_2',
      fileId: 'file_paper_2',
      path: '/Papers/transformer.md',
      pdfUrl: 'https://arxiv.org/pdf/1706.03762.pdf',
      vectorIndexQueued: true,
    });
    useBrowserSessionStore.setState({
      activeVideo: {
        hasVideo: true,
        currentTime: 252,
        duration: 1800,
        paused: false,
        playbackRate: 1.5,
      },
      cachedSurfaceSnapshotUrl: 'data:image/png;base64,STANDIN==',
      pendingLocalOriginPrompt: {
        origin: 'http://localhost:8888',
        url: 'http://localhost:8888/lab',
        reason: 'local_network_blocked',
      },
    });
    mockBrowserApi.videoControl.mockResolvedValue({
      hasVideo: true,
      currentTime: 252,
      duration: 1800,
      paused: false,
      playbackRate: 1.5,
    });

    render(<BrowserAppWindow {...baseProps} />);
    expect(screen.getByTestId('wb-browser-video-bar')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByTestId('wb-browser-occlusion-standin')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: 'browser.saveToLearningSpace' }));
    await waitFor(() => {
      expect(showGlobalNotificationMock).toHaveBeenCalledWith(
        'success',
        'browser.savePageSuccessWithPath',
        undefined,
        expect.objectContaining({
          action: expect.objectContaining({
            label: 'browser.fetchPaperPdf',
          }),
        }),
      );
    });
    useBrowserSessionStore.setState({
      activeVideo: null,
      cachedSurfaceSnapshotUrl: null,
      pendingLocalOriginPrompt: null,
    });
  });

  it('guards AddressBar and RemoteScreencastViewport against CJK IME composition and macOS 120Hz trailing Enter', async () => {
    mockBrowserApi.getSurfaceHostMode.mockResolvedValueOnce('remote');
    mockSession.screencastFrame = {
      data: 'AA==',
      mimeType: 'image/png',
      width: 1000,
      height: 500,
      timestamp: 5,
    };
    mockSession.addressDraft = 'https://arxiv.org';

    const nowSpy = vi.spyOn(Date, 'now');
    nowSpy.mockReturnValue(10_000);

    const { container } = render(<BrowserAppWindow {...baseProps} />);
    await waitFor(() => {
      expect(container.querySelector('[data-wb-browser-remote-viewport]')).toBeTruthy();
    });

    const addressInput = container.querySelector('[data-wb-browser-address]') as HTMLInputElement;
    const addressForm = addressInput.closest('form') as HTMLFormElement;

    // 1. AddressBar: Enter during composition and within 80ms after compositionEnd MUST NOT submit
    act(() => {
      fireEvent.compositionStart(addressInput);
      fireEvent.keyDown(addressInput, { key: 'Enter' });
      fireEvent.submit(addressForm);
    });
    expect(mockSession.navigate).not.toHaveBeenCalled();

    act(() => {
      nowSpy.mockReturnValue(10_100);
      fireEvent.compositionEnd(addressInput, { data: '注意力机制' });
      nowSpy.mockReturnValue(10_130); // +30ms < 80ms trailing Enter window
      const trailingEnter = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      addressInput.dispatchEvent(trailingEnter);
      expect(trailingEnter.defaultPrevented).toBe(true);
      fireEvent.submit(addressForm);
    });
    expect(mockSession.navigate).not.toHaveBeenCalled();

    // After >= 80ms window, deliberate Enter submits normally
    act(() => {
      nowSpy.mockReturnValue(10_200);
      fireEvent.submit(addressForm);
    });
    expect(mockSession.navigate).toHaveBeenCalledWith('https://arxiv.org');

    // 2. RemoteScreencastViewport: trailing Enter within 80ms of compositionEnd MUST NOT send extra Enter
    mockSession.sendRemoteInput.mockClear();
    const imeInput = container.querySelector('.wb-browser-ime-input') as HTMLInputElement;
    const viewport = container.querySelector('[data-wb-browser-remote-viewport]') as HTMLElement;

    act(() => {
      nowSpy.mockReturnValue(20_000);
      fireEvent.compositionStart(imeInput);
      fireEvent.compositionEnd(imeInput, { data: '线性代数' });
    });
    expect(mockSession.sendRemoteInput).toHaveBeenCalledTimes(1);
    expect(mockSession.sendRemoteInput).toHaveBeenCalledWith({
      type: 'insertText',
      text: '线性代数',
    });

    act(() => {
      nowSpy.mockReturnValue(20_040); // +40ms < 80ms trailing Enter guard
      fireEvent.keyDown(viewport, { key: 'Enter' });
      fireEvent.keyUp(viewport, { key: 'Enter' });
    });
    expect(mockSession.sendRemoteInput).toHaveBeenCalledTimes(1);

    act(() => {
      nowSpy.mockReturnValue(20_120); // +120ms >= 80ms -> real Enter forwarded
      fireEvent.keyDown(viewport, { key: 'Enter' });
    });
    expect(mockSession.sendRemoteInput).toHaveBeenLastCalledWith({
      type: 'keyDown',
      key: 'Enter',
      modifiers: [],
    });

    nowSpy.mockRestore();
  });

  it('queues cold-start context-menu Ask AI into persistent browserChatHandoff without setTimeout and drains on consumer mount', () => {
    render(<BrowserAppWindow {...baseProps} />);
    act(() => {
      window.dispatchEvent(
        new CustomEvent('dstu-browser://context-menu-learning-action', {
          detail: {
            action: 'explain',
            sessionId: 'bs_1',
            selectionText: 'Eigenvalue decomposition',
            selectionMarkdown: '$$A v = \\lambda v$$',
            url: 'https://ocw.mit.edu/18-06',
            title: 'MIT 18.06',
          },
        }),
      );
    });

    expect(peekPendingBrowserChatHandoffs()).toHaveLength(1);
    expect(peekPendingBrowserChatHandoffs()[0]).toMatchObject({
      kind: 'context_menu',
      action: 'explain',
      pageUrl: 'https://ocw.mit.edu/18-06',
      pageTitle: 'MIT 18.06',
      semanticMarkdown: '$$A v = \\lambda v$$',
    });

    const drained: unknown[] = [];
    const unregister = registerBrowserChatHandoffConsumer((item) => {
      drained.push(item);
      return true;
    });
    unregister();

    expect(drained).toHaveLength(1);
    expect(peekPendingBrowserChatHandoffs()).toHaveLength(0);
  });

  it('retries pendingAnchorReveal video seek until player is ready and notifies honestly when no video exists', async () => {
    vi.useFakeTimers();
    try {
      mockSession.currentUrl = 'https://www.bilibili.com/video/BV1course?p=1';
      let seekCall = 0;
      mockBrowserApi.videoControl.mockImplementation(async (_sid: string, opts?: { action?: string }) => {
        if (opts?.action === 'seek') {
          seekCall += 1;
          if (seekCall < 3) {
            return {
              hasVideo: false,
              currentTime: 0,
              duration: 0,
              paused: true,
              playbackRate: 1,
              activeCaptionText: null,
              rect: null,
            };
          }
          return {
            hasVideo: true,
            currentTime: 128,
            duration: 900,
            paused: false,
            playbackRate: 1,
            activeCaptionText: null,
            rect: null,
          };
        }
        return {
          hasVideo: false,
          currentTime: 0,
          duration: 0,
          paused: true,
          playbackRate: 1,
          activeCaptionText: null,
          rect: null,
        };
      });

      useBrowserSessionStore.setState({
        pendingAnchorReveal: {
          mode: 'video',
          url: 'https://www.bilibili.com/video/BV1course?p=1&t=128',
          timeSec: 128,
          createdAt: Date.now(),
        },
      });

      const { unmount } = render(<BrowserAppWindow {...baseProps} />);

      // First attempt returns hasVideo=false -> pendingAnchorReveal MUST NOT be cleared prematurely
      await act(async () => {
        await Promise.resolve();
      });
      expect(seekCall).toBe(1);
      expect(useBrowserSessionStore.getState().pendingAnchorReveal).not.toBeNull();

      // Advance 250ms x 2 -> 3rd attempt returns hasVideo=true -> clears pendingAnchorReveal
      await act(async () => {
        await vi.advanceTimersByTimeAsync(600);
      });
      expect(seekCall).toBe(3);
      expect(useBrowserSessionStore.getState().pendingAnchorReveal).toBeNull();
      expect(useBrowserSessionStore.getState().activeVideo).toMatchObject({
        hasVideo: true,
        currentTime: 128,
      });
      unmount();

      // Now simulate a page where <video> never mounts within budget -> honest warning notice
      showGlobalNotificationMock.mockClear();
      mockBrowserApi.videoControl.mockResolvedValue({
        hasVideo: false,
        currentTime: 0,
        duration: 0,
        paused: true,
        playbackRate: 1,
        activeCaptionText: null,
        rect: null,
      });
      useBrowserSessionStore.setState({
        pendingAnchorReveal: {
          mode: 'video',
          url: 'https://www.bilibili.com/video/BV1course?p=1&t=60',
          timeSec: 60,
          createdAt: Date.now(),
        },
      });

      render(<BrowserAppWindow {...baseProps} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_500);
      });
      expect(useBrowserSessionStore.getState().pendingAnchorReveal).toBeNull();
      expect(showGlobalNotificationMock).toHaveBeenCalledWith(
        'warning',
        'browser.videoCompanion.seekVideoNotFound',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

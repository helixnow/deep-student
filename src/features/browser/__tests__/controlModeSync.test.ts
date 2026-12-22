/**
 * ACR R2-10 — browser ControlMode 前端镜像与 Rust 权威事件对齐
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listenMock = vi.hoisted(() =>
  vi.fn(async (_name: string, _listener: (event: { payload: unknown }) => void) => () => {}),
);
const getBrowserStateMock = vi.hoisted(() => vi.fn());
const listDownloadsMock = vi.hoisted(() => vi.fn());
const navigateMock = vi.hoisted(() => vi.fn());

vi.mock('@tauri-apps/api/event', () => ({
  listen: listenMock,
}));

vi.mock('../browserApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../browserApi')>();
  return {
    ...actual,
    getState: getBrowserStateMock,
    navigate: navigateMock,
    listDownloads: listDownloadsMock,
  };
});

import {
  __applyControlModePayloadForTest,
  __applyDownloadFinishedPayloadForTest,
  __applyLocalAccessRequiredPayloadForTest,
  __applyNavigatedPayloadForTest,
  __applyNavigationBlockedPayloadForTest,
  __applyScreencastFramePayloadForTest,
  __applyTitlePayloadForTest,
  __applyClosedPayloadForTest,
  __applyVideoStateChangedPayloadForTest,
  __resetControlModeSyncForTest,
  BROWSER_CLOSED_EVENT,
  BROWSER_DOWNLOAD_FINISHED_EVENT,
  BROWSER_HANDOFF_UPDATED_EVENT,
  BROWSER_LOCAL_ACCESS_REQUIRED_EVENT,
  BROWSER_NATIVE_DOWNLOAD_FINISHED_EVENT,
  BROWSER_NATIVE_VIDEO_STATE_CHANGED_EVENT,
  BROWSER_NAVIGATED_EVENT,
  BROWSER_NAVIGATION_BLOCKED_EVENT,
  BROWSER_SCREENCAST_FRAME_EVENT,
  BROWSER_SURFACE_DISCONNECTED_EVENT,
  BROWSER_TAB_SHARE_CHANGED_EVENT,
  BROWSER_TAB_OPENED_EVENT,
  BROWSER_TITLE_CHANGED_EVENT,
  BROWSER_VIDEO_STATE_CHANGED_EVENT,
  ensureBrowserControlModeSync,
} from '../controlModeSync';
import {
  INITIAL_BROWSER_SESSION_STATE,
  useBrowserSessionStore,
} from '../sessionStore';

describe('browser controlModeSync R2-10', () => {
  beforeEach(() => {
    __resetControlModeSyncForTest();
    listenMock.mockReset();
    listenMock.mockResolvedValue(() => {});
    getBrowserStateMock.mockReset();
    navigateMock.mockReset();
    listDownloadsMock.mockReset();
    getBrowserStateMock.mockResolvedValue({
      sessionId: 'sess-br-1',
      currentUrl: 'https://example.com/final',
      title: 'Final',
      canGoBack: true,
      canGoForward: false,
      controlMode: 'agent',
      loading: false,
      history: [
        { url: 'https://example.com', title: 'Example', visitedAt: '2026-07-11T00:00:00Z' },
        { url: 'https://example.com/final', title: 'Final', visitedAt: '2026-07-11T00:01:00Z' },
      ],
      historyIndex: 1,
      agentAutomationSupported: true,
      error: null,
    });
    useBrowserSessionStore.setState({
      ...INITIAL_BROWSER_SESSION_STATE,
      sessionId: 'sess-br-1',
      controlMode: 'agent',
    });
  });

  it('单入口引用计数订阅 control/navigation/title/closed/screencast 权威事件', () => {
    const dispose = ensureBrowserControlModeSync();
    expect(listenMock.mock.calls.map(([event]) => event)).toEqual([
      'browser:control-mode-changed',
      BROWSER_NAVIGATED_EVENT,
      BROWSER_NAVIGATION_BLOCKED_EVENT,
      BROWSER_TITLE_CHANGED_EVENT,
      BROWSER_CLOSED_EVENT,
      BROWSER_SCREENCAST_FRAME_EVENT,
      BROWSER_SURFACE_DISCONNECTED_EVENT,
      BROWSER_HANDOFF_UPDATED_EVENT,
      BROWSER_TAB_SHARE_CHANGED_EVENT,
      BROWSER_TAB_OPENED_EVENT,
      BROWSER_DOWNLOAD_FINISHED_EVENT,
      BROWSER_NATIVE_DOWNLOAD_FINISHED_EVENT,
      BROWSER_LOCAL_ACCESS_REQUIRED_EVENT,
      BROWSER_VIDEO_STATE_CHANGED_EVENT,
      BROWSER_NATIVE_VIDEO_STATE_CHANGED_EVENT,
    ]);
    dispose();
  });

  it('refreshes page-opened tabs only for the current session', () => {
    const dispose = ensureBrowserControlModeSync();
    const refresh = vi.spyOn(useBrowserSessionStore.getState(), 'refreshTabs').mockResolvedValue(undefined);
    try {
      const opened = listenMock.mock.calls.find(([name]) => name === BROWSER_TAB_OPENED_EVENT)![1];
      opened({ payload: { sessionId: 'old-session', tabId: 'old' } });
      expect(refresh).not.toHaveBeenCalled();
      opened({ payload: { sessionId: 'sess-br-1', tabId: 'new' } });
      expect(refresh).toHaveBeenCalledOnce();
    } finally {
      refresh.mockRestore();
      dispose();
    }
  });

  it('video-state-changed 同步更新 activeVideo，无视频时归零', () => {
    __applyVideoStateChangedPayloadForTest({
      sessionId: 'sess-br-1',
      hasVideo: true,
      currentTime: 252.4,
      duration: 1800,
      paused: false,
      playbackRate: 1.5,
      activeCaptionText: '我们来看分部积分法的核心定理',
    });
    expect(useBrowserSessionStore.getState().activeVideo).toMatchObject({
      hasVideo: true,
      currentTime: 252.4,
      playbackRate: 1.5,
      activeCaptionText: '我们来看分部积分法的核心定理',
    });

    __applyVideoStateChangedPayloadForTest({
      sessionId: 'sess-br-1',
      hasVideo: false,
    });
    expect(useBrowserSessionStore.getState().activeVideo).toBeNull();
  });

  it('download-finished 仅对安全学习文档触发一键入库通知，忽略可执行文件', () => {
    __applyDownloadFinishedPayloadForTest({
      downloadId: 'dl_exe',
      sessionId: 'sess-br-1',
      filename: 'installer.exe',
      state: 'completed',
    });
    expect(useBrowserSessionStore.getState().pendingDownloadNotice).toBeNull();

    __applyDownloadFinishedPayloadForTest({
      downloadId: 'dl_pdf_1',
      sessionId: 'sess-br-1',
      filename: 'attention-is-all-you-need.pdf',
      state: 'completed',
      sizeBytes: 204800,
    });
    expect(useBrowserSessionStore.getState().pendingDownloadNotice).toMatchObject({
      downloadId: 'dl_pdf_1',
      filename: 'attention-is-all-you-need.pdf',
      extension: '.pdf',
    });
  });

  it('resolves the native completion without an ID only after the host finishes processing', async () => {
    const url = 'https://study.example/doc.pdf';
    const download = {
      id: 'bd_1', browserSessionId: 'sess-br-1', url, sizeBytes: 1024, filename: '1234abcd-doc.pdf',
      finishedAt: new Date().toISOString(), state: 'completed',
    };
    listDownloadsMock.mockResolvedValueOnce([{ ...download, state: 'processing' }])
      .mockResolvedValueOnce([{ ...download, id: 'other', browserSessionId: 'different' }, download]);
    vi.useFakeTimers();
    try {
      __applyDownloadFinishedPayloadForTest({
        url, filename: 'doc.pdf', success: true, state: 'completed', receivedBytes: 1024,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(useBrowserSessionStore.getState().pendingDownloadNotice).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      expect(listDownloadsMock).toHaveBeenCalledWith('sess-br-1');
      expect(useBrowserSessionStore.getState().pendingDownloadNotice).toMatchObject({
        downloadId: 'bd_1', filename: 'doc.pdf', extension: '.pdf', url, sizeBytes: 1024,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a late native lookup replace a newer completed download', async () => {
    const url = 'https://study.example/old.pdf';
    listDownloadsMock.mockResolvedValueOnce([{
      id: 'old', browserSessionId: 'sess-br-1', url, filename: 'old.pdf', state: 'completed',
      finishedAt: new Date().toISOString(),
    }]);
    __applyDownloadFinishedPayloadForTest({ url, filename: 'old.pdf', success: true, state: 'completed' });
    __applyDownloadFinishedPayloadForTest({ id: 'new', filename: 'new.pdf', state: 'completed' });
    await Promise.resolve();
    expect(useBrowserSessionStore.getState().pendingDownloadNotice?.downloadId).toBe('new');
  });

  it('ignores a failed download even if the transport supplied a filename and id', () => {
    __applyDownloadFinishedPayloadForTest({ id: 'failed', filename: 'bad.pdf', success: false });
    expect(useBrowserSessionStore.getState().pendingDownloadNotice).toBeNull();
  });

  it('本地/内网导航被拦截时自动生成精确 origin 按需授权请求', () => {
    __applyNavigationBlockedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'http://localhost:8888/lab/tree/calculus.ipynb',
      reason: 'local_network_blocked',
    });
    expect(useBrowserSessionStore.getState().pendingLocalOriginPrompt).toMatchObject({
      origin: 'http://localhost:8888',
      url: 'http://localhost:8888/lab/tree/calculus.ipynb',
    });

    useBrowserSessionStore.getState().dismissLocalOriginPrompt();
    expect(useBrowserSessionStore.getState().pendingLocalOriginPrompt).toBeNull();

    __applyLocalAccessRequiredPayloadForTest({
      sessionId: 'sess-br-1',
      origin: 'http://192.168.1.20:8080',
      url: 'http://192.168.1.20:8080/courses',
      reason: 'campus_intranet',
    });
    expect(useBrowserSessionStore.getState().pendingLocalOriginPrompt).toMatchObject({
      origin: 'http://192.168.1.20:8080',
      reason: 'campus_intranet',
    });
  });

  it('invalidates a delayed selection when a new document commits at the same URL', () => {
    const state = useBrowserSessionStore.getState();
    __applyNavigatedPayloadForTest({ sessionId: 'sess-br-1', url: state.currentUrl, loading: false });
    expect(useBrowserSessionStore.getState().documentRevision).toBe((state.documentRevision ?? 0) + 1);
  });

  it('screencast-frame 事件更新最新远程画面帧', () => {
    __applyScreencastFramePayloadForTest({
      data: '/9j/4AAQSkZJRg==',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 720,
      timestamp: 1700000123,
    });
    expect(useBrowserSessionStore.getState().screencastFrame).toEqual({
      data: '/9j/4AAQSkZJRg==',
      mimeType: 'image/jpeg',
      width: 1280,
      height: 720,
      timestamp: 1700000123,
    });
  });

  it('权威事件 user_takeover → 镜像 controlMode=user', () => {
    __applyControlModePayloadForTest({
      sessionId: 'sess-br-1',
      controlMode: 'user',
      reason: 'user_takeover',
    });
    expect(useBrowserSessionStore.getState().controlMode).toBe('user');
  });

  it('权威事件 agent_claim → 镜像 controlMode=agent 并复位 userTakeover=false', () => {
    useBrowserSessionStore.setState({
      controlMode: 'user',
      userTakeover: true,
      takeoverReason: 'user_takeover',
      pendingHandoff: {
        handoffId: 'h1',
        browserSessionId: 'sess-br-1',
        chatSessionId: 'chat-1',
        messageId: 'm1',
        variantId: null,
        blockId: null,
        toolCallId: null,
        tabId: 't1',
        origin: 'https://example.com',
        reason: 'user_takeover',
        createdAt: '2026-12-06T00:00:00.000Z',
      },
    });
    __applyControlModePayloadForTest({
      session_id: 'sess-br-1',
      control_mode: 'Agent',
      reason: 'agent_claim',
    });
    expect(useBrowserSessionStore.getState()).toMatchObject({
      controlMode: 'agent',
      userTakeover: false,
      takeoverReason: null,
      pendingHandoff: null,
    });
  });

  it('在途旧 refreshRuntimeSnapshot 被 sessionStore 新世代作废，不回滚新状态', async () => {
    let resolveSlowRefresh!: (val: unknown) => void;
    getBrowserStateMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolveSlowRefresh = resolve; }),
    );

    __applyNavigatedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'https://example.com/step1',
      loading: false,
    });

    useBrowserSessionStore.setState({ loading: true });
    useBrowserSessionStore.getState().stopLoading();
    useBrowserSessionStore.setState({
      controlMode: 'user',
      userTakeover: true,
      currentUrl: 'https://example.com/manual',
    });

    resolveSlowRefresh({
      sessionId: 'sess-br-1',
      currentUrl: 'https://example.com/stale-old',
      title: 'Stale',
      canGoBack: false,
      canGoForward: false,
      controlMode: 'agent',
      userTakeover: false,
      loading: false,
      history: [],
      historyIndex: 0,
      agentAutomationSupported: true,
      error: null,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(useBrowserSessionStore.getState()).toMatchObject({
      controlMode: 'user',
      userTakeover: true,
      currentUrl: 'https://example.com/manual',
    });
  });

  it('异 sessionId 的事件不污染当前镜像', () => {
    __applyControlModePayloadForTest({
      sessionId: 'other-sess',
      controlMode: 'user',
      reason: 'user_takeover',
    });
    expect(useBrowserSessionStore.getState().controlMode).toBe('agent');
  });

  it('navigated 立即同步 URL，再以 get_state 回执补齐 history', async () => {
    useBrowserSessionStore.setState({
      currentUrl: 'https://example.com',
      addressDraft: 'https://example.com',
      history: [],
      historyIndex: -1,
    });
    __applyNavigatedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'https://example.com/final',
      title: 'Loading',
      canGoBack: true,
      canGoForward: false,
      loading: false,
    });
    expect(useBrowserSessionStore.getState().currentUrl).toBe('https://example.com/final');
    expect(useBrowserSessionStore.getState().addressDraft).toBe('https://example.com/final');

    await vi.waitFor(() => {
      expect(useBrowserSessionStore.getState().history).toHaveLength(2);
      expect(useBrowserSessionStore.getState().historyIndex).toBe(1);
    });
  });

  it('navigation-blocked 结束 loading 并显示明确错误', () => {
    useBrowserSessionStore.setState({
      loading: true,
      lastError: null,
      error: null,
    });

    __applyNavigationBlockedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'http://example.com/',
      reason: 'http navigation is limited to loopback hosts',
    });

    expect(useBrowserSessionStore.getState()).toMatchObject({
      sessionId: 'sess-br-1',
      loading: false,
      lastError: '导航被阻止：http navigation is limited to loopback hosts',
      error: '导航被阻止：http navigation is limited to loopback hosts',
    });
  });

  it('navigation-blocked 使迟到的成功命令回执失效并恢复权威 URL/历史', async () => {
    let resolveNavigate!: (snapshot: ReturnType<typeof getBrowserStateMock>) => void;
    const commandResponse = new Promise((resolve) => {
      resolveNavigate = resolve;
    });
    navigateMock.mockReturnValue(commandResponse);
    const rollbackSnapshot = {
      sessionId: 'sess-br-1',
      currentUrl: 'https://allowed.example/',
      title: 'Allowed',
      canGoBack: false,
      canGoForward: true,
      controlMode: 'user',
      loading: false,
      history: [
        { url: 'https://allowed.example/', title: 'Allowed', visitedAt: null },
        { url: 'https://forward.example/', title: 'Forward', visitedAt: null },
      ],
      historyIndex: 0,
      agentAutomationSupported: true,
      error: null,
    };
    getBrowserStateMock.mockResolvedValue(rollbackSnapshot);
    useBrowserSessionStore.setState({
      currentUrl: rollbackSnapshot.currentUrl,
      addressDraft: 'http://blocked.example/',
      title: rollbackSnapshot.title,
      history: rollbackSnapshot.history,
      historyIndex: rollbackSnapshot.historyIndex,
      canGoForward: true,
      loading: false,
    });

    const navigation = useBrowserSessionStore.getState().navigate('http://blocked.example/', {
      forceUserControl: false,
    });
    __applyNavigationBlockedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'http://blocked.example/',
      reason: 'blocked redirect',
      currentUrl: rollbackSnapshot.currentUrl,
      title: rollbackSnapshot.title,
      canGoBack: false,
      canGoForward: true,
      historyIndex: 0,
    });
    resolveNavigate({
      ...rollbackSnapshot,
      currentUrl: 'http://blocked.example/',
      history: [
        ...rollbackSnapshot.history,
        { url: 'http://blocked.example/', title: 'Blocked', visitedAt: null },
      ],
      historyIndex: 2,
    });
    await navigation;

    await vi.waitFor(() => {
      expect(useBrowserSessionStore.getState()).toMatchObject({
        currentUrl: 'https://allowed.example/',
        addressDraft: 'https://allowed.example/',
        historyIndex: 0,
        canGoForward: true,
      });
    });
    expect(useBrowserSessionStore.getState().history).toHaveLength(2);
  });

  it('忽略异 session 与已关闭 session 的 navigation-blocked 事件', () => {
    useBrowserSessionStore.setState({ loading: true, lastError: null, error: null });
    __applyNavigationBlockedPayloadForTest({
      sessionId: 'other-sess',
      reason: 'blocked other session',
    });
    expect(useBrowserSessionStore.getState()).toMatchObject({
      loading: true,
      lastError: null,
      error: null,
    });

    __applyClosedPayloadForTest({ sessionId: 'sess-br-1', reason: 'destroyed' });
    __applyNavigationBlockedPayloadForTest({
      sessionId: 'sess-br-1',
      reason: 'late block',
    });
    expect(useBrowserSessionStore.getState()).toMatchObject({
      sessionId: null,
      loading: false,
      lastError: null,
      error: null,
    });
  });

  it('title/closed 事件同步标题并清空已销毁 session', () => {
    useBrowserSessionStore.setState({
      history: [{ url: 'https://example.com', title: 'Old title' }],
      historyIndex: 0,
    });
    __applyTitlePayloadForTest({ sessionId: 'sess-br-1', title: 'Updated title' });
    expect(useBrowserSessionStore.getState().title).toBe('Updated title');
    expect(useBrowserSessionStore.getState().history[0]?.title).toBe('Updated title');
    expect(getBrowserStateMock).not.toHaveBeenCalled();

    __applyClosedPayloadForTest({ sessionId: 'sess-br-1', reason: 'destroyed' });
    expect(useBrowserSessionStore.getState().sessionId).toBeNull();
    expect(useBrowserSessionStore.getState().contentVisible).toBe(false);
  });

  it('closed 后忽略同一 session 迟到的 navigation/title 事件', () => {
    __applyClosedPayloadForTest({ sessionId: 'sess-br-1', reason: 'destroyed' });
    __applyNavigatedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'https://example.com/late',
    });
    __applyTitlePayloadForTest({ sessionId: 'sess-br-1', title: 'Late title' });

    const state = useBrowserSessionStore.getState();
    expect(state.sessionId).toBeNull();
    expect(state.currentUrl).toBe('');
    expect(state.title).toBe('');
  });

  it('连续关闭 A/B 后仍忽略迟到的 A navigation/title/control 事件', () => {
    __applyClosedPayloadForTest({ sessionId: 'sess-br-1', reason: 'destroyed' });
    useBrowserSessionStore.setState({
      ...INITIAL_BROWSER_SESSION_STATE,
      sessionId: 'sess-br-2',
      currentUrl: 'https://b.example',
      title: 'B',
      controlMode: 'agent',
    });
    __applyClosedPayloadForTest({ sessionId: 'sess-br-2', reason: 'destroyed' });

    __applyNavigatedPayloadForTest({
      sessionId: 'sess-br-1',
      url: 'https://a.example/late',
      title: 'Late A',
    });
    __applyTitlePayloadForTest({ sessionId: 'sess-br-1', title: 'Later A' });
    __applyControlModePayloadForTest({ sessionId: 'sess-br-1', controlMode: 'agent' });

    expect(useBrowserSessionStore.getState()).toMatchObject({
      sessionId: null,
      currentUrl: '',
      title: '',
      controlMode: 'user',
      contentVisible: false,
    });
    expect(getBrowserStateMock).not.toHaveBeenCalled();
  });
});

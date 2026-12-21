import { beforeEach, describe, expect, it, vi } from 'vitest';

const invokeMock = vi.hoisted(() => vi.fn());
const assertGatesMock = vi.hoisted(() => vi.fn(async () => ({ open: true })));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));
vi.mock('../gates', async () => {
  const actual = await vi.importActual<typeof import('../gates')>('../gates');
  return {
    ...actual,
    assertBrowserGatesOpen: assertGatesMock,
    assertBrowserLaunchable: assertGatesMock,
  };
});

import {
  BrowserApiError,
  captureRegion,
  captureVideoMoment,
  captureViewportSnapshot,
  closeTab,
  extractContent,
  getHostFacts,
  grantLocalAccess,
  handleDialog,
  importDownloadToVfs,
  listTabs,
  localizeBrowserGateMessage,
  newTab,
  normalizeNavigationInput,
  openSession,
  parseBrowserExtractedContent,
  parseBrowserHostFacts,
  parseBrowserSurfaceHostMode,
  parseBrowserSessionSnapshot,
  promoteToInteractive,
  releaseSurfaceFocus,
  remoteInput,
  savePageToVfs,
  setSurfaceBounds,
  setSurfaceVisibility,
  switchTab,
  toBrowserApiError,
  videoControl,
} from '../browserApi';

describe('browserApi contracts', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    assertGatesMock.mockReset();
    assertGatesMock.mockResolvedValue({
      workbenchModeEnabled: true,
      browserEnabled: true,
      open: true,
    });
  });

  it('forwards Agent origin when opening a new session', async () => {
    invokeMock.mockResolvedValueOnce(null);

    await openSession('example.com/path', { fromAgent: true });

    expect(assertGatesMock).toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith('browser_open_session', {
      url: 'https://example.com/path',
      fromAgent: true,
    });
  });

  it('parses flattened Rust history and platform capability fields', () => {
    const snapshot = parseBrowserSessionSnapshot({
      id: 'bs_1',
      url: 'https://example.com/final',
      title: 'Final',
      canGoBack: true,
      canGoForward: false,
      controlMode: 'Agent',
      loading: false,
      historyIndex: 1,
      history: [
        {
          url: 'https://example.com/start',
          title: 'Start',
          visitedAt: '2026-07-11T00:00:00Z',
        },
        {
          url: 'https://example.com/final',
          title: 'Final',
          visited_at: '2026-07-11T00:01:00Z',
        },
      ],
      agentAutomationSupported: true,
    });

    expect(snapshot).toMatchObject({
      sessionId: 'bs_1',
      currentUrl: 'https://example.com/final',
      controlMode: 'agent',
      historyIndex: 1,
      agentAutomationSupported: true,
    });
    expect(snapshot.history.map((entry) => entry.url)).toEqual([
      'https://example.com/start',
      'https://example.com/final',
    ]);
    expect(snapshot.history[1]?.visitedAt).toBe('2026-07-11T00:01:00Z');
  });

  it('preserves structured backend error prefixes as BrowserApiError codes', () => {
    const error = toBrowserApiError(
      'browser_navigate',
      new Error('NAVIGATION_BLOCKED: private/internal target'),
    );

    expect(error).toBeInstanceOf(BrowserApiError);
    expect(error.code).toBe('NAVIGATION_BLOCKED');
    expect(error.command).toBe('browser_navigate');
  });

  it('forwards logical surface bounds and visibility to Rust', async () => {
    invokeMock.mockResolvedValueOnce('embedded').mockResolvedValueOnce('embedded');

    await setSurfaceBounds(
      'bs_1',
      {
        x: 10,
        y: 20,
        width: 800,
        height: 600,
        viewportWidth: 1440,
        viewportHeight: 900,
        occlusions: [{ x: 20, y: 30, width: 100, height: 40 }],
        inputOcclusions: [{ x: 10, y: 20, width: 800, height: 600 }],
      },
      42,
    );
    await setSurfaceVisibility('bs_1', false);

    expect(invokeMock).toHaveBeenNthCalledWith(1, 'browser_set_surface_bounds', {
      sessionId: 'bs_1',
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      viewportWidth: 1440,
      viewportHeight: 900,
      occlusions: [{ x: 20, y: 30, width: 100, height: 40 }],
      inputOcclusions: [{ x: 10, y: 20, width: 800, height: 600 }],
      sequence: 42,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_set_surface_visibility', {
      sessionId: 'bs_1',
      visible: false,
      focus: false,
    });
  });

  it('returns native browser keyboard focus to the React shell', async () => {
    invokeMock.mockResolvedValueOnce(null);

    await releaseSurfaceFocus('bs_1');

    expect(invokeMock).toHaveBeenCalledWith('browser_release_surface_focus', {
      sessionId: 'bs_1',
    });
  });

  it('parses host mode conservatively', () => {
    expect(parseBrowserSurfaceHostMode('embedded')).toBe('embedded');
    expect(parseBrowserSurfaceHostMode({ host_mode: 'embedded' })).toBe('embedded');
    expect(parseBrowserSurfaceHostMode('remote')).toBe('remote');
    expect(parseBrowserSurfaceHostMode('headless')).toBe('headless');
    expect(parseBrowserSurfaceHostMode('unsupported')).toBe('unsupported');
    expect(parseBrowserSurfaceHostMode('unknown')).toBe('detached');
    expect(parseBrowserSurfaceHostMode(null)).toBe('detached');
  });

  it('forwards tab management and remote input commands to IPC', async () => {
    invokeMock
      .mockResolvedValueOnce([
        { tabId: 't1', url: 'https://a.example', title: 'A', active: true },
        { tabId: 't2', url: 'https://b.example', title: 'B', active: false },
      ])
      .mockResolvedValueOnce({ tabId: 't3', url: 'https://c.example', title: 'C', active: true })
      .mockResolvedValueOnce({ tabId: 't2', url: 'https://b.example', title: 'B', active: true })
      .mockResolvedValueOnce({ closed: true })
      .mockResolvedValueOnce(null);

    const tabs = await listTabs('bs_1');
    expect(tabs).toHaveLength(2);
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'browser_list_tabs', { sessionId: 'bs_1' });

    const created = await newTab('bs_1', 'c.example');
    expect(created.tabId).toBe('t3');
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_new_tab', {
      sessionId: 'bs_1',
      url: 'https://c.example',
    });

    const switched = await switchTab('bs_1', 't2');
    expect(switched.tabId).toBe('t2');
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'browser_switch_tab', {
      sessionId: 'bs_1',
      tabId: 't2',
    });

    await closeTab('bs_1', 't3');
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'browser_close_tab', {
      sessionId: 'bs_1',
      tabId: 't3',
    });

    await remoteInput('bs_1', { type: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 });
    expect(invokeMock).toHaveBeenNthCalledWith(5, 'browser_remote_input', {
      sessionId: 'bs_1',
      event: { type: 'mousePressed', x: 100, y: 200, button: 'left', clickCount: 1 },
    });
  });

  it('forwards extractContent and getHostFacts to IPC and normalizes payloads', async () => {
    invokeMock
      .mockResolvedValueOnce({
        url: 'https://example.com/article',
        title: 'Example Article',
        markdown: '# Heading\n\nBody text',
        total_chars: 20,
        truncated: false,
      })
      .mockResolvedValueOnce({
        session_id: 'bs_1',
        mode: 'remote',
        visited_origins: ['https://example.com'],
        blocked_navigations: [
          { url: 'http://127.0.0.1/', reason: 'private_network', at: '2026-11-27T00:00:00Z' },
        ],
        latest_screenshot: {
          path: 'artifacts/shot.png',
          locator: 'artifacts://shot.png',
          width: 1280,
          height: 720,
          captured_at: '2026-11-27T00:01:00Z',
        },
        downloads_count: 1,
        user_takeover_count: 2,
        action_count: 5,
        final_url: 'https://example.com/article',
      });

    const extracted = await extractContent('bs_1', { maxChars: 4000, startIndex: 0 });
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'browser_extract_content', {
      sessionId: 'bs_1',
      maxChars: 4000,
      startIndex: 0,
    });
    expect(extracted).toEqual({
      url: 'https://example.com/article',
      title: 'Example Article',
      markdown: '# Heading\n\nBody text',
      totalChars: 20,
      truncated: false,
    });

    const facts = await getHostFacts('bs_1');
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_get_host_facts', {
      sessionId: 'bs_1',
    });
    expect(facts).toEqual({
      sessionId: 'bs_1',
      mode: 'remote',
      visitedOrigins: ['https://example.com'],
      blockedNavigations: [
        { url: 'http://127.0.0.1/', reason: 'private_network', at: '2026-11-27T00:00:00Z' },
      ],
      latestScreenshot: {
        path: 'artifacts/shot.png',
        locator: 'artifacts://shot.png',
        width: 1280,
        height: 720,
        capturedAt: '2026-11-27T00:01:00Z',
      },
      downloadsCount: 1,
      userTakeoverCount: 2,
      actionCount: 5,
      finalUrl: 'https://example.com/article',
    });

    expect(parseBrowserExtractedContent('plain text')).toEqual({
      url: '',
      title: '',
      markdown: 'plain text',
      totalChars: 10,
      truncated: false,
    });
    expect(parseBrowserHostFacts(null)).toMatchObject({
      sessionId: '',
      mode: 'interactive',
      visitedOrigins: [],
      blockedNavigations: [],
      latestScreenshot: null,
    });
  });

  it('promotes headless session via browser_promote_to_interactive with fallback when command missing', async () => {
    invokeMock
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('embedded');

    const promotedMode = await promoteToInteractive('bs_1');
    expect(promotedMode).toBe('embedded');
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'browser_promote_to_interactive', {
      sessionId: 'bs_1',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_get_surface_host_mode');

    invokeMock.mockReset();
    invokeMock
      .mockRejectedValueOnce(new Error('Command browser_promote_to_interactive not found'))
      .mockResolvedValueOnce('detached');

    const fallbackMode = await promoteToInteractive('bs_1');
    expect(fallbackMode).toBe('detached');
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_set_surface_visibility', {
      sessionId: 'bs_1',
      visible: true,
      focus: true,
    });
  });

  it('dual-routes URLs/localhost vs natural-language search queries in normalizeNavigationInput', () => {
    expect(normalizeNavigationInput('https://arxiv.org/abs/2401.00001')).toBe('https://arxiv.org/abs/2401.00001');
    expect(normalizeNavigationInput('arxiv.org/list/cs.AI/recent')).toBe('https://arxiv.org/list/cs.AI/recent');
    expect(normalizeNavigationInput('localhost:5173/demo')).toBe('http://localhost:5173/demo');
    expect(normalizeNavigationInput('127.0.0.1:8888')).toBe('http://127.0.0.1:8888');
    expect(normalizeNavigationInput('微积分 分部积分法')).toBe(
      `https://www.bing.com/search?q=${encodeURIComponent('微积分 分部积分法')}`,
    );
    expect(normalizeNavigationInput('linear algebra eigenvalues')).toBe(
      `https://www.bing.com/search?q=${encodeURIComponent('linear algebra eigenvalues')}`,
    );
  });

  it('preserves actionable Remote CDP setup hints in localizeBrowserGateMessage instead of swallowing them', () => {
    const detailed =
      'Remote CDP browser is not configured for WebUI mode. Set DS_BROWSER_CDP_URL (http://127.0.0.1:9222) or enable DS_BROWSER_AUTO_LAUNCH=1.';
    expect(localizeBrowserGateMessage(detailed)).toBe(detailed);
  });

  it('captureViewportSnapshot calls browser_screenshot directly and captureRegion sends rect', async () => {
    invokeMock
      .mockResolvedValueOnce({
        dataBase64: 'iVBORw0KGgo=',
        mimeType: 'image/png',
        width: 1280,
        height: 720,
      })
      .mockResolvedValueOnce({
        dataUrl: 'data:image/png;base64,AABB',
        mimeType: 'image/png',
        width: 240,
        height: 160,
      });

    const viewport = await captureViewportSnapshot('bs_1');
    expect(invokeMock).toHaveBeenNthCalledWith(1, 'browser_screenshot', {
      sessionId: 'bs_1',
      fullPage: false,
      annotate: false,
    });
    expect(viewport).toMatchObject({
      ok: true,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 1280,
      height: 720,
    });

    const region = await captureRegion('bs_1', { x: 10, y: 20, width: 240, height: 160 });
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_capture_region', {
      sessionId: 'bs_1',
      rect: { x: 10, y: 20, width: 240, height: 160 },
    });
    expect(region).toMatchObject({
      ok: true,
      dataUrl: 'data:image/png;base64,AABB',
      width: 240,
      height: 160,
    });
  });

  it('cancels a save if its tab changed during the launchability check', async () => {
    let isCurrent = true;
    assertGatesMock.mockImplementationOnce(async () => {
      isCurrent = false;
      return { open: true };
    });
    await expect(savePageToVfs('bs_1', undefined, () => isCurrent))
      .rejects.toMatchObject({ code: 'BROWSER_PAGE_CHANGED' });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('supports savePageToVfs path+bibtex, importDownloadToVfs, grantLocalAccess, and handleDialog', async () => {
    invokeMock
      .mockResolvedValueOnce({
        ok: true,
        resourceId: 'res_paper',
        path: '/Papers/attention.md',
        academicMetadata: { bibtex: '@article{vaswani2017attention}', doi: '10.48550/arXiv.1706.03762' },
      })
      .mockResolvedValueOnce({
        ok: true,
        resourceId: 'res_pdf',
        path: '/Downloads/lecture01.pdf',
      })
      .mockResolvedValueOnce({
        ok: true,
        origin: 'http://localhost:8888',
        scope: 'session',
      })
      .mockResolvedValueOnce({
        ok: true,
        handled: true,
      });

    const saved = await savePageToVfs('bs_1');
    expect(saved).toMatchObject({
      ok: true,
      resourceId: 'res_paper',
      path: '/Papers/attention.md',
      bibtex: '@article{vaswani2017attention}',
      doi: '10.48550/arXiv.1706.03762',
    });

    const imported = await importDownloadToVfs('dl_1', 'folder_math');
    expect(invokeMock).toHaveBeenNthCalledWith(2, 'browser_import_download_to_vfs', {
      downloadId: 'dl_1',
      folderId: 'folder_math',
    });
    expect(imported).toMatchObject({ ok: true, resourceId: 'res_pdf', path: '/Downloads/lecture01.pdf' });

    const granted = await grantLocalAccess('http://localhost:8888', 'session');
    expect(invokeMock).toHaveBeenNthCalledWith(3, 'browser_grant_local_access', {
      origin: 'http://localhost:8888',
      scope: 'session',
    });
    expect(granted).toMatchObject({ ok: true, origin: 'http://localhost:8888', scope: 'session' });

    const dialog = await handleDialog('bs_1', true, 'ok');
    expect(invokeMock).toHaveBeenNthCalledWith(4, 'browser_handle_dialog', {
      sessionId: 'bs_1',
      accept: true,
      promptText: 'ok',
    });
    expect(dialog).toMatchObject({ ok: true, handled: true });
  });

  it('normalizes imageDataUrl + semanticMarkdown in captureRegion, pdfUrl in savePageToVfs, and videoControl/captureVideoMoment', async () => {
    invokeMock
      .mockResolvedValueOnce({
        ok: true,
        imageDataUrl: 'data:image/png;base64,FORMULA',
        semanticMarkdown: '$$\\int u\\,dv = uv - \\int v\\,du$$',
        rawTexList: ['\\int u\\,dv = uv - \\int v\\,du'],
        nodeSummary: '<span class="katex-display">',
        snappedRect: { x: 12, y: 24, width: 320, height: 64 },
      })
      .mockResolvedValueOnce({
        ok: true,
        resourceId: 'res_arxiv',
        path: '/Papers/arxiv.md',
        academicMetadata: {
          pdfUrl: 'https://arxiv.org/pdf/1706.03762.pdf',
          bibtex: '@article{vaswani2017}',
        },
      })
      .mockResolvedValueOnce({
        has_video: true,
        current_time: 125.5,
        duration: 900,
        paused: false,
        playback_rate: 1.25,
        active_caption_text: 'Attention weights sum to 1',
      })
      .mockResolvedValueOnce({
        ok: true,
        imageDataUrl: 'data:image/jpeg;base64,FRAME',
        currentTime: 128,
        duration: 900,
        pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
        pageTitle: '线性代数第2讲',
        activeCaptionText: '矩阵乘法不满足交换律',
      });

    const region = await captureRegion('bs_1', { x: 10, y: 20, width: 300, height: 60 });
    expect(region).toMatchObject({
      ok: true,
      dataUrl: 'data:image/png;base64,FORMULA',
      semanticMarkdown: '$$\\int u\\,dv = uv - \\int v\\,du$$',
      rawTexList: ['\\int u\\,dv = uv - \\int v\\,du'],
      nodeSummary: '<span class="katex-display">',
      snappedRect: { x: 12, y: 24, width: 320, height: 64 },
    });

    const saved = await savePageToVfs('bs_1');
    expect(saved.pdfUrl).toBe('https://arxiv.org/pdf/1706.03762.pdf');

    const vState = await videoControl('bs_1', { action: 'inspect' });
    expect(vState).toMatchObject({
      hasVideo: true,
      currentTime: 125.5,
      playbackRate: 1.25,
      activeCaptionText: 'Attention weights sum to 1',
    });

    const moment = await captureVideoMoment('bs_1', { hideOverlayChrome: true });
    expect(moment).toMatchObject({
      ok: true,
      imageDataUrl: 'data:image/jpeg;base64,FRAME',
      currentTime: 128,
      pageUrl: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2',
      activeCaptionText: '矩阵乘法不满足交换律',
    });
  });
});

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const electronMocks = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  class MiniEmitter {
    private readonly listeners = new Map<string, Listener[]>();
    on(event: string, fn: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }
    once(event: string, fn: Listener): this {
      const wrapper: Listener = (...args) => {
        this.off(event, wrapper);
        fn(...args);
      };
      return this.on(event, wrapper);
    }
    off(event: string, fn: Listener): this {
      const list = this.listeners.get(event);
      if (!list) return this;
      this.listeners.set(event, list.filter((item) => item !== fn));
      return this;
    }
    emit(event: string, ...args: unknown[]): boolean {
      const list = this.listeners.get(event);
      if (!list || list.length === 0) return false;
      for (const fn of [...list]) fn(...args);
      return true;
    }
  }

  const menuTemplates: unknown[] = [];
  const menuPopupSpy = vi.fn();
  const createdViews: Array<Record<string, unknown>> = [];
  const createdWindows: Array<Record<string, unknown>> = [];
  const createdSessions: Array<Record<string, unknown>> = [];

  function makeWebContents(initialUrl = 'https://example.edu/course') {
    const emitter = new MiniEmitter();
    let currentUrl = initialUrl;
    let currentTitle = 'Linear Algebra';
    let userAgent =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) DeepStudent/0.20.22 Chrome/138.0.7204.50 Electron/37.1.0 Safari/537.36';
    let windowOpenHandler: ((details: Record<string, unknown>) => unknown) | null = null;
    const webrtcPolicies: string[] = [];
    const insertedCss: string[] = [];
    const removedCss: string[] = [];

    const wc = Object.assign(emitter, {
      id: Math.floor(Math.random() * 100_000) + 1,
      isDestroyed: vi.fn(() => false),
      isLoading: vi.fn(() => false),
      getURL: vi.fn(() => currentUrl),
      getTitle: vi.fn(() => currentTitle),
      getUserAgent: vi.fn(() => userAgent),
      setUserAgent: vi.fn((ua: string) => {
        userAgent = ua;
      }),
      setWebRTCIPHandlingPolicy: vi.fn((policy: string) => {
        webrtcPolicies.push(policy);
      }),
      setWindowOpenHandler: vi.fn((handler: (details: Record<string, unknown>) => unknown) => {
        windowOpenHandler = handler;
      }),
      getWindowOpenHandler: () => windowOpenHandler,
      loadURL: vi.fn(async (url: string) => {
        currentUrl = url;
      }),
      downloadURL: vi.fn(),
      close: vi.fn(),
      focus: vi.fn(),
      getZoomFactor: vi.fn(() => 1),
      executeJavaScript: vi.fn(async () => ({ ok: true, applied: true })),
      insertCSS: vi.fn(async (css: string) => {
        insertedCss.push(css);
        return `css-key-${insertedCss.length}`;
      }),
      removeInsertedCSS: vi.fn(async (key: string) => {
        removedCss.push(key);
      }),
      capturePage: vi.fn(async () => ({
        isEmpty: () => false,
        getSize: () => ({ width: 800, height: 600 }),
        toPNG: () => Buffer.from('png-bytes'),
      })),
      debugger: {
        attach: vi.fn(),
        detach: vi.fn(),
        isAttached: vi.fn(() => false),
        sendCommand: vi.fn(
          async (_method: string, _params?: Record<string, unknown>, _sessionId?: string): Promise<unknown> => ({}),
        ),
        on: vi.fn(),
        off: vi.fn(),
      },
      _webrtcPolicies: webrtcPolicies,
      _insertedCss: insertedCss,
      _removedCss: removedCss,
      _setMeta: (url: string, title: string) => {
        currentUrl = url;
        currentTitle = title;
      },
    });
    return wc;
  }

  function makeSession() {
    const emitter = new MiniEmitter();
    let permReqHandler: ((wc: unknown, perm: string, cb: (ok: boolean) => void, details: Record<string, unknown>) => void) | null = null;
    let permCheckHandler: ((wc: unknown, perm: string) => boolean) | null = null;
    const ses = Object.assign(emitter, {
      webRequest: {
        onBeforeRequest: vi.fn(),
        onHeadersReceived: vi.fn(),
      },
      setPermissionRequestHandler: vi.fn((fn: typeof permReqHandler) => {
        permReqHandler = fn;
      }),
      setPermissionCheckHandler: vi.fn((fn: typeof permCheckHandler) => {
        permCheckHandler = fn;
      }),
      getPermissionRequestHandler: () => permReqHandler,
      getPermissionCheckHandler: () => permCheckHandler,
      resolveHost: vi.fn(async () => ({ endpoints: [{ address: '93.184.216.34' }] })),
      resolveProxy: vi.fn(async () => 'DIRECT'),
      clearStorageData: vi.fn(async () => undefined),
    });
    createdSessions.push(ses as unknown as Record<string, unknown>);
    return ses;
  }

  class MockWebContentsView {
    readonly webContents = makeWebContents();
    visible = false;
    backgroundColor = '#ffffff';
    bounds = { x: 0, y: 0, width: 800, height: 600 };
    constructor(_opts?: unknown) {
      createdViews.push(this as unknown as Record<string, unknown>);
    }
    setBackgroundColor = vi.fn((color: string) => {
      this.backgroundColor = color;
    });
    setBounds = vi.fn((rect: { x: number; y: number; width: number; height: number }) => {
      this.bounds = rect;
    });
    getBounds = vi.fn(() => this.bounds);
    setVisible = vi.fn((v: boolean) => {
      this.visible = v;
    });
  }

  class MockBrowserWindow extends MiniEmitter {
    readonly webContents = makeWebContents();
    destroyed = false;
    focused = false;
    constructor(_opts?: unknown) {
      super();
      createdWindows.push(this as unknown as Record<string, unknown>);
    }
    isDestroyed = vi.fn(() => this.destroyed);
    isFocused = vi.fn(() => this.focused);
    loadURL = vi.fn((url: string) => this.webContents.loadURL(url));
    show = vi.fn();
    showInactive = vi.fn();
    hide = vi.fn();
    focus = vi.fn(() => {
      this.focused = true;
    });
    close = vi.fn(() => {
      this.destroyed = true;
    });
    getTitle = vi.fn(() => this.webContents.getTitle());
    getBounds = vi.fn(() => ({ x: 0, y: 0, width: 1280, height: 800 }));
    getContentSize = vi.fn(() => [1280, 800]);
    contentView = {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    };
  }

  return {
    menuTemplates,
    menuPopupSpy,
    createdViews,
    createdWindows,
    createdSessions,
    makeWebContents,
    makeSession,
    MockWebContentsView,
    MockBrowserWindow,
  };
});

vi.mock('electron', () => ({
  BrowserWindow: electronMocks.MockBrowserWindow,
  WebContentsView: electronMocks.MockWebContentsView,
  Menu: {
    buildFromTemplate: vi.fn((template: unknown[]) => {
      electronMocks.menuTemplates.push(template);
      return { popup: electronMocks.menuPopupSpy };
    }),
  },
  screen: {
    getDisplayMatching: vi.fn(() => ({ scaleFactor: 2 })),
  },
  nativeImage: {
    createFromBuffer: vi.fn((buffer: Buffer) => ({
      isEmpty: () => buffer.length === 0,
      getSize: () => ({ width: 100, height: 50 }),
      resize: () => ({
        isEmpty: () => buffer.length === 0,
        getSize: () => ({ width: 100, height: 50 }),
        toPNG: () => buffer,
        toJPEG: () => buffer,
      }),
      toPNG: () => buffer,
      toJPEG: () => buffer,
    })),
  },
  session: {
    fromPath: vi.fn(() => electronMocks.makeSession()),
    fromPartition: vi.fn(() => electronMocks.makeSession()),
  },
}));

vi.mock('../browser-occlusion.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../browser-occlusion.ts')>();
  return {
    ...actual,
    MacInputOcclusionHost: {
      install: vi.fn(() => ({
        scaleFactor: () => 2,
        beginSync: () => 1,
        commitInputOcclusions: vi.fn(() => true),
        clearInputOcclusions: vi.fn(),
        setInputOcclusions: vi.fn(),
        raise: vi.fn(),
        remove: vi.fn(),
      })),
    },
  };
});

import { AgentNavigationGuard } from '../browser-agent-guard.ts';
import { OcclusionSyncCoordinator } from '../browser-occlusion.ts';
import {
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  TAB_OPENED_EVENT,
  buildEarlyOcclusionCss,
  buildLearningContextMenuPayload,
  buildNativeChromeUserAgent,
  classifyWindowOpenMode,
  handleBrowserShellRequest,
  isBrowserPermissionAllowed,
  type BrowserModalPlaceholderOptions,
  type BrowserModalPlaceholderResult,
  type BrowserSurfaceLike,
} from '../browser-protocol.ts';
import { BrowserContentSurface } from '../browser-surface.ts';

describe('browser-protocol pure helpers', () => {
  it('builds unified native Chrome UA across platforms without Safari 26.0 spoofing', () => {
    const macUa = buildNativeChromeUserAgent('darwin', '138.0.7204.50');
    const winUa = buildNativeChromeUserAgent('win32', '138.0.7204.50');
    const linuxUa = buildNativeChromeUserAgent('linux', undefined, 'Mozilla/5.0 Chrome/139.1.2.3 Electron/38.0.0 Safari/537.36');

    expect(macUa).toBe(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.7204.50 Safari/537.36',
    );
    expect(macUa).not.toContain('Version/26.0');
    expect(macUa).not.toContain('Electron/');
    expect(winUa).toContain('Windows NT 10.0; Win64; x64');
    expect(winUa).toContain('Chrome/138.0.7204.50');
    expect(linuxUa).toContain('X11; Linux x86_64');
    expect(linuxUa).toContain('Chrome/139.1.2.3');
    expect(linuxUa).not.toContain('Electron/');
  });

  it('classifies ordinary _blank links as managed_tab and OAuth/POST/opener popups as preserve_opener', () => {
    expect(classifyWindowOpenMode({ url: 'https://arxiv.org/abs/2501.00001', frameName: '_blank' })).toBe('managed_tab');
    expect(classifyWindowOpenMode({ url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc' })).toBe('preserve_opener');
    expect(classifyWindowOpenMode({ url: 'https://sso.university.edu/cas/login?service=https://lms.edu' })).toBe('preserve_opener');
    expect(classifyWindowOpenMode({ url: 'https://app.example.com/submit', postBody: { contentType: 'application/x-www-form-urlencoded' } })).toBe('preserve_opener');
    expect(classifyWindowOpenMode({ url: 'https://example.com/login', features: 'width=500,height=600' })).toBe('preserve_opener');
    expect(classifyWindowOpenMode({ url: 'https://example.com/login', frameName: 'sso_popup' })).toBe('preserve_opener');
    expect(classifyWindowOpenMode({ url: 'about:blank' })).toBe('preserve_opener');
  });

  it('hard-denies media, display-capture, and local-fonts in Agent mode while allowing fullscreen/clipboard', () => {
    expect(isBrowserPermissionAllowed('media', true)).toBe(false);
    expect(isBrowserPermissionAllowed('display-capture', true)).toBe(false);
    expect(isBrowserPermissionAllowed('local-fonts', true)).toBe(false);
    expect(isBrowserPermissionAllowed('fullscreen', true)).toBe(true);
    expect(isBrowserPermissionAllowed('clipboard-sanitized-write', true)).toBe(true);
    expect(isBrowserPermissionAllowed('geolocation', false)).toBe(false);
  });

  it('builds sanitized learning context menu payload and early occlusion CSS', () => {
    const payload = buildLearningContextMenuPayload('ask_ai', '  Cauchy-Schwarz inequality  ', ' https://example.edu/ch1 ', '  Chapter 1  ');
    expect(payload).toEqual({
      action: 'ask_ai',
      selectionText: 'Cauchy-Schwarz inequality',
      pageUrl: 'https://example.edu/ch1',
      pageTitle: 'Chapter 1',
    });

    const css = buildEarlyOcclusionCss(800, 600, [{ x: 10, y: 20, width: 100, height: 50 }]);
    expect(css).toContain('background: transparent !important');
    expect(css).toContain('clip-path: path(evenodd,');
    expect(buildEarlyOcclusionCss(800, 600, [])).toBe('');
  });

  it('dispatches browser.setModalPlaceholder through handleBrowserShellRequest', async () => {
    const calls: BrowserModalPlaceholderOptions[] = [];
    const stub = {
      setModalPlaceholder: async (opts: BrowserModalPlaceholderOptions): Promise<BrowserModalPlaceholderResult> => {
        calls.push(opts);
        return { active: opts.active, applied: true };
      },
    } as unknown as BrowserSurfaceLike;

    const res = await handleBrowserShellRequest(stub, 'browser.setModalPlaceholder', {
      active: true,
      modalOnly: true,
    });
    expect(res).toEqual({ active: true, applied: true });
    expect(calls).toEqual([{ active: true, modalOnly: true }]);

    await expect(
      handleBrowserShellRequest(stub, 'browser.setModalPlaceholder', { active: 'yes' }),
    ).rejects.toThrow('browser shell op argument active must be a boolean');
  });
});

describe('OcclusionSyncCoordinator race-free synchronization', () => {
  it('applies visual occlusion before committing input occlusions and drops stale revisions', async () => {
    const coordinator = new OcclusionSyncCoordinator();
    const events: string[] = [];
    let releaseFirstVisual!: () => void;

    const first = coordinator.sync(
      [{ x: 0, y: 0, width: 100, height: 100 }],
      [{ x: 0, y: 0, width: 100, height: 100 }],
      {
        applyVisual: async () => {
          events.push('visual-1-start');
          await new Promise<void>((resolve) => {
            releaseFirstVisual = resolve;
          });
          events.push('visual-1-end');
        },
        commitInput: () => {
          events.push('input-1-commit');
        },
      },
    );

    const second = coordinator.sync(
      [{ x: 10, y: 10, width: 200, height: 200 }],
      [{ x: 10, y: 10, width: 200, height: 200 }],
      {
        applyVisual: async () => {
          events.push('visual-2');
        },
        commitInput: () => {
          events.push('input-2-commit');
        },
      },
    );

    const res2 = await second;
    releaseFirstVisual();
    const res1 = await first;

    expect(res2.committed).toBe(true);
    expect(res1.committed).toBe(false);
    expect(events).toEqual(['visual-1-start', 'visual-2', 'input-2-commit', 'visual-1-end']);
  });

  it('clears input occlusions immediately when restoring empty occlusions', async () => {
    const coordinator = new OcclusionSyncCoordinator();
    const events: string[] = [];
    await coordinator.sync([], [], {
      applyVisual: async () => {
        events.push('visual-clear');
      },
      commitInput: (rects) => {
        events.push(`input-clear:${rects.length}`);
      },
    });
    expect(events).toEqual(['input-clear:0', 'visual-clear']);
  });
});

describe('BrowserContentSurface Electron integration', () => {
  beforeEach(() => {
    electronMocks.menuTemplates.length = 0;
    electronMocks.menuPopupSpy.mockClear();
    electronMocks.createdViews.length = 0;
    electronMocks.createdWindows.length = 0;
    electronMocks.createdSessions.length = 0;
  });

  function createSurface(platform: 'darwin' | 'win32' | 'linux', dnsLookup?: (host: string) => Promise<string[]>) {
    const mainWin = new electronMocks.MockBrowserWindow();
    const nativeEvents: Array<{ windowLabel: string; event: string; payload: Record<string, unknown> }> = [];
    const guard = new AgentNavigationGuard({
      lookup: dnsLookup ?? (async () => ['93.184.216.34']),
    });
    guard.setPolicy({ agentPrivateNetworkGuard: true, agentAllowInsecureHttp: false });

    const surface = new BrowserContentSurface({
      platform,
      preloadPath: '/mock/preload.js',
      getMainWindow: () => mainWin as unknown as import('electron').BrowserWindow,
      registerWebview: vi.fn(),
      unregisterWebview: vi.fn(),
      appWindowExists: () => false,
      agentGuard: guard,
      emitNativeEvent: (windowLabel, event, payload) => {
        nativeEvents.push({ windowLabel, event, payload });
      },
      log: vi.fn(),
    });
    return { surface, guard, mainWin, nativeEvents };
  }

  it.each(['before-ready', 'after-replacement'])('keeps the opening session on download receipts (%s)', async (timing) => {
    const { surface, nativeEvents } = createSurface('win32');
    const url = 'https://example.edu/paper.pdf';
    const open = (browserSessionId: string) => handleBrowserShellRequest(surface, 'browser.createContentWindow', {
      browserSessionId, url, profileDir: '/tmp/ds-test-profile', ephemeral: true,
    });
    const opening = open('first');
    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    const session = electronMocks.createdSessions[0] as unknown as ReturnType<typeof electronMocks.makeSession>;
    const item = Object.assign(new EventEmitter(), {
      getURL: () => url, getFilename: () => 'paper.pdf', getMimeType: () => 'application/pdf',
      getSavePath: () => '', getTotalBytes: () => 42, getReceivedBytes: () => 42,
    });
    session.emit('will-download', {}, item, view.webContents);
    if (timing === 'before-ready') item.emit('done', {}, 'completed');
    await opening;
    if (timing === 'after-replacement') {
      await surface.destroyContentWindow();
      await open('second');
      item.emit('done', {}, 'completed');
    }

    const receipts = nativeEvents.filter(({ event }) => event === DOWNLOAD_STARTED_EVENT || event === DOWNLOAD_FINISHED_EVENT);
    expect(receipts.map(({ event }) => event)).toEqual([DOWNLOAD_STARTED_EVENT, DOWNLOAD_FINISHED_EVENT]);
    const id = receipts[0]?.payload.nativeDownloadId;
    expect(id).toEqual(expect.any(String));
    expect(receipts.map(({ payload }) => [payload.browserSessionId, payload.nativeDownloadId]))
      .toEqual([['first', id], ['first', id]]);
    await surface.destroyContentWindow();
  });

  it('applies native Chrome UA, WebRTC policy, will-prevent-unload, and session permission hard-denial', async () => {
    const { surface } = createSurface('darwin');
    await surface.createContentWindow({
      url: 'https://example.edu/lecture',
      title: 'Lecture',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: '/tmp/ds-test-profile',
      initializationScript: '',
      ephemeral: true,
    });

    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    const wc = view.webContents;
    expect(wc.getUserAgent()).toContain('Chrome/138.0.7204.50');
    expect(wc.getUserAgent()).not.toContain('Version/26.0');
    expect(wc.getUserAgent()).not.toContain('Electron/');
    expect(wc._webrtcPolicies).toEqual(['disable_non_proxied_udp']);

    const preventDefault = vi.fn();
    wc.emit('will-prevent-unload', { preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(1);

    const ses = electronMocks.createdSessions[0] as unknown as ReturnType<typeof electronMocks.makeSession>;
    const reqHandler = ses.getPermissionRequestHandler()!;
    const mediaCb = vi.fn();
    const displayCb = vi.fn();
    const fontsCb = vi.fn();
    const fsCb = vi.fn();
    reqHandler(wc, 'media', mediaCb, { requestingUrl: 'https://example.edu' });
    reqHandler(wc, 'display-capture', displayCb, { requestingUrl: 'https://example.edu' });
    reqHandler(wc, 'local-fonts', fontsCb, { requestingUrl: 'https://example.edu' });
    reqHandler(wc, 'fullscreen', fsCb, { requestingUrl: 'https://example.edu' });
    expect(mediaCb).toHaveBeenCalledWith(false);
    expect(displayCb).toHaveBeenCalledWith(false);
    expect(fontsCb).toHaveBeenCalledWith(false);
    expect(fsCb).toHaveBeenCalledWith(true);
  });

  it('handles dual-mode window.open: DNS precheck for _blank and preserve_opener adoption for OAuth', async () => {
    const { surface, nativeEvents } = createSurface('darwin', async (host) =>
      host === 'internal.evil' ? ['10.0.0.5'] : ['93.184.216.34'],
    );
    await surface.createContentWindow({
      url: 'https://example.edu/home',
      title: 'Home',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: '/tmp/ds-test-profile',
      initializationScript: '',
      ephemeral: true,
    });

    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    const handler = view.webContents.getWindowOpenHandler()!;

    const blockedRes = handler({ url: 'https://internal.evil/admin', frameName: '_blank' });
    expect(blockedRes).toEqual({ action: 'deny' });
    await new Promise((r) => setTimeout(r, 20));
    expect((await surface.listTabs()).length).toBe(1);
    expect(nativeEvents.some((e) => e.event === 'dstu-browser://navigation-blocked')).toBe(true);

    const managedRes = handler({ url: 'https://arxiv.org/abs/2501.00001', frameName: '_blank' });
    expect(managedRes).toEqual({ action: 'deny' });
    await new Promise((r) => setTimeout(r, 20));
    expect((await surface.listTabs()).length).toBe(2);
    expect(
      nativeEvents.some(
        (e) => e.event === TAB_OPENED_EVENT && e.payload.mode === 'managed_tab' && e.payload.hasOpener === false,
      ),
    ).toBe(true);

    const oauthRes = handler({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123',
      features: 'width=500,height=600',
    }) as { action: string; overrideBrowserWindowOptions?: Record<string, unknown> };
    expect(oauthRes.action).toBe('allow');
    expect(oauthRes.overrideBrowserWindowOptions).toBeDefined();

    const popupWin = new electronMocks.MockBrowserWindow();
    view.webContents.emit('did-create-window', popupWin, {
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123',
    });
    expect((await surface.listTabs()).length).toBe(3);
    expect(popupWin.webContents._webrtcPolicies).toEqual(['disable_non_proxied_udp']);
    expect(
      nativeEvents.some(
        (e) => e.event === TAB_OPENED_EVENT && e.payload.mode === 'preserve_opener' && e.payload.hasOpener === true,
      ),
    ).toBe(true);
  });

  it.each(['unique', 'ambiguous', 'unavailable'])('emits trusted native context-menu learning actions with zero Emoji for %s selections', async mode => {
    const { surface, nativeEvents } = createSurface('darwin');
    await surface.createContentWindow({
      url: 'https://example.edu/notes',
      title: 'Notes',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: '/tmp/ds-test-profile',
      initializationScript: '',
      ephemeral: true,
    });

    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    view.webContents._setMeta('https://example.edu/notes', 'Topology Notes');

    view.webContents.emit('context-menu', {}, { selectionText: '   ' });
    expect(electronMocks.menuTemplates.length).toBe(0);

    view.webContents.executeJavaScript.mockResolvedValueOnce((mode === 'unavailable' ? null : {
      exactText: 'Compactness theorem', pageOnly: mode === 'ambiguous',
    }) as never);
    view.webContents.emit('context-menu', {}, { selectionText: 'Compactness theorem' });
    expect(electronMocks.menuTemplates.length).toBe(1);
    expect(electronMocks.menuPopupSpy).toHaveBeenCalledTimes(1);

    const template = electronMocks.menuTemplates[0] as Array<{ label?: string; click?: () => void }>;
    const labels = template.map((item) => item.label).filter(Boolean);
    expect(labels).toEqual(['问 AI', '记入学习笔记', '制作闪卡', '复制']);

    template[0]!.click!();
    template[1]!.click!();
    template[2]!.click!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const expectedFrag = mode === 'unique'
      ? 'https://example.edu/notes#:~:text=Compactness%20theorem'
      : 'https://example.edu/notes';
    expect(nativeEvents.filter((e) => e.event === CONTEXT_MENU_LEARNING_ACTION_EVENT).map((e) => e.payload)).toEqual([
      {
        action: 'ask_ai',
        selectionText: 'Compactness theorem',
        selectionMarkdown: 'Compactness theorem',
        highlightUrl: expectedFrag,
        pageUrl: 'https://example.edu/notes',
        pageTitle: 'Topology Notes',
      },
      {
        action: 'save_to_note',
        selectionText: 'Compactness theorem',
        selectionMarkdown: 'Compactness theorem',
        highlightUrl: expectedFrag,
        pageUrl: 'https://example.edu/notes',
        pageTitle: 'Topology Notes',
      },
      {
        action: 'create_flashcard',
        selectionText: 'Compactness theorem',
        selectionMarkdown: 'Compactness theorem',
        highlightUrl: expectedFrag,
        pageUrl: 'https://example.edu/notes',
        pageTitle: 'Topology Notes',
      },
    ]);
  });

  it('restricts Windows modal placeholder strictly to modalOnly=true and restores visibility cleanly', async () => {
    const { surface } = createSurface('win32');
    await surface.createContentWindow({
      url: 'https://example.edu/win',
      title: 'Win',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: '/tmp/ds-test-profile',
      initializationScript: '',
      ephemeral: true,
    });
    await surface.setContentVisibility(true, false);

    const refused = await surface.setModalPlaceholder({ active: true, modalOnly: false });
    expect(refused.applied).toBe(false);
    expect(refused.reason).toContain('modalOnly');

    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    const activated = await surface.setModalPlaceholder({ active: true, modalOnly: true });
    expect(activated.applied).toBe(true);
    expect(activated.active).toBe(true);
    expect(activated.width).toBe(800);
    expect(activated.dataBase64).toBe(Buffer.from('png-bytes').toString('base64'));
    expect(view.visible).toBe(false);

    const restored = await surface.setModalPlaceholder({ active: false, modalOnly: true });
    expect(restored).toEqual({ active: false, applied: true });
    expect(view.visible).toBe(true);
  });

  it('forwards CDP interaction ops and local access grant ops end-to-end through handleBrowserShellRequest', async () => {
    const { surface } = createSurface('darwin');
    await surface.createContentWindow({
      url: 'https://example.edu/cross-lane',
      title: 'Cross Lane',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: '/tmp/ds-test-profile',
      initializationScript: '',
      ephemeral: true,
    });

    // Local access grants: grantLocalAccess / listLocalAccessGrants / revokeLocalAccess
    const grant = (await handleBrowserShellRequest(surface, 'browser.grantLocalAccess', {
      origin: 'http://localhost:5173',
      scope: 'loopback',
    })) as { origin: string; scope: string };
    expect(grant.origin).toBe('http://localhost:5173');
    expect(grant.scope).toBe('loopback');

    const grants = (await handleBrowserShellRequest(surface, 'browser.listLocalAccessGrants', {})) as Array<{ origin: string }>;
    expect(grants.map((g) => g.origin)).toEqual(['http://localhost:5173']);

    const revoked = await handleBrowserShellRequest(surface, 'browser.revokeLocalAccess', {
      origin: 'http://localhost:5173',
    });
    expect(revoked).toBe(true);
    expect(await handleBrowserShellRequest(surface, 'browser.listLocalAccessGrants', {})).toEqual([]);

    const sessionLoopback = await handleBrowserShellRequest(surface, 'browser.grantLocalAccess', {
      origin: 'http://localhost:5173',
      scope: 'session',
    });
    expect(sessionLoopback).toMatchObject({ scope: 'loopback' });
    await handleBrowserShellRequest(surface, 'browser.revokeLocalAccess', { origin: 'http://localhost:5173' });

    const onceLocal = await handleBrowserShellRequest(surface, 'browser.grantLocalAccess', {
      origin: 'https://intranet.example.com',
      scope: 'once',
    });
    expect(onceLocal).toMatchObject({ scope: 'local' });
    await handleBrowserShellRequest(surface, 'browser.revokeLocalAccess', { origin: 'https://intranet.example.com' });

    await expect(
      handleBrowserShellRequest(surface, 'browser.grantLocalAccess', { origin: 'http://localhost:5173', scope: 'wildcard' }),
    ).rejects.toThrow('browser shell op argument scope must be loopback, local, session, or once');

    // CDP interaction ops: handleDialog / hideHighlight / hasNewModalDialog / captureRegion / getNodeForLocation / extractContent(mode)
    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    const sendCmd = view.webContents.debugger.sendCommand;
    sendCmd.mockImplementation(async (method: string) => {
      if (method === 'Page.handleJavaScriptDialog') return {};
      if (method === 'Overlay.hideHighlight') return {};
      if (method === 'Runtime.evaluate') return { result: { value: [{ role: 'dialog', label: 'Confirm' }] } };
      if (method === 'Page.captureScreenshot') return { data: Buffer.from('region-png').toString('base64') };
      if (method === 'DOM.getNodeForLocation') return { backendNodeId: 42, nodeId: 7 };
      if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON', attributes: ['role', 'button', 'aria-label', 'Submit'] } };
      if (method === 'Accessibility.getPartialAXTree') {
        return { nodes: [{ nodeId: '1', backendDOMNodeId: 42, role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Submit' } }] };
      }
      if (method === 'DOM.getBoxModel') return { model: { border: [10, 20, 110, 20, 110, 60, 10, 60] } };
      return {};
    });

    const dialogRes = (await handleBrowserShellRequest(surface, 'browser.handleDialog', {
      accept: true,
      promptText: 'ok',
    })) as { handled: boolean; accept: boolean };
    expect(dialogRes.handled).toBe(true);
    expect(dialogRes.accept).toBe(true);

    expect(await handleBrowserShellRequest(surface, 'browser.hideHighlight', {})).toBeNull();

    const modalRes = (await handleBrowserShellRequest(surface, 'browser.hasNewModalDialog', {
      prevDialogCount: 0,
    })) as { hasNewModal: boolean; currentCount: number };
    expect(modalRes.hasNewModal).toBe(true);
    expect(modalRes.currentCount).toBe(1);

    const regionRes = (await handleBrowserShellRequest(surface, 'browser.captureRegion', {
      rect: { x: 10, y: 20, width: 100, height: 50 },
      quality: 100,
    })) as { available: boolean; dataBase64?: string };
    expect(regionRes.available).toBe(true);
    expect(regionRes.dataBase64).toBe(Buffer.from('region-png').toString('base64'));

    const locRes = (await handleBrowserShellRequest(surface, 'browser.getNodeForLocation', {
      x: 50,
      y: 30,
    })) as { found: boolean; backendDOMNodeId?: number; role?: string; name?: string };
    expect(locRes.found).toBe(true);
    expect(locRes.backendDOMNodeId).toBe(42);
    expect(locRes.role).toBe('button');
    expect(locRes.name).toBe('Submit');

    // highlightRef and verifyRefSemantics require a known ref (STALE_REF confirms forwarding reaches BrowserCdpSession)
    await expect(
      handleBrowserShellRequest(surface, 'browser.highlightRef', { ref: 'e999' }),
    ).rejects.toThrow('STALE_REF');
    await expect(
      handleBrowserShellRequest(surface, 'browser.verifyRefSemantics', {
        ref: 'e999',
        expectedRole: 'button',
        expectedName: 'Next',
      }),
    ).rejects.toThrow('STALE_REF');
  });

  it('encodes W3C Text Fragments, emits lossless formula context-menu payload, releases focus on win32/linux, and routes video ops', async () => {
    const {
      buildSelectionContextScript,
      buildW3cTextFragmentUrl,
      encodeTextFragmentComponent,
    } = await import('../browser-surface.ts');

    const encoded = encodeTextFragmentComponent('x-1, y & z');
    expect(encoded).toContain('x%2D1');
    expect(encoded).toContain('%2C');
    expect(encoded).toContain('%26');

    const deepUrl = buildW3cTextFragmentUrl(
      'https://example.com/lecture',
      'a-b, c & d',
      '12345678901234cutword alpha beta gamma ',
      ' delta epsilon zeta cuttail12345678901234',
    );
    const fragPart = deepUrl.split('=')[1] ?? '';
    expect(fragPart).not.toContain('cutword');
    expect(fragPart).not.toContain('cuttail');
    expect(decodeURIComponent(fragPart)).toBe('alpha beta gamma-,a-b, c & d,-delta epsilon zeta');

    const selectionScript = buildSelectionContextScript();
    expect(selectionScript).toContain('getMathItemsWithin');
    expect(selectionScript).toContain('.katex-html, mjx-assistive-mml');
    expect(selectionScript).toContain('annotation[encoding="application/x-tex"]');

    const { surface: macSurface, nativeEvents } = createSurface('darwin');
    await macSurface.createContentWindow({
      url: 'https://example.com/physics',
      title: 'Physics',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: 'mock-profile-dir',
      initializationScript: '',
      ephemeral: true,
    });
    const macView = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    macView.webContents.executeJavaScript.mockResolvedValueOnce({
      selectionMarkdown: 'Relation $E = mc^2$ holds',
      exactText: 'Relation E=mc2 holds',
      prefix: 'In modern physics, ',
      suffix: ' for rest mass m.',
    } as never);
    electronMocks.menuTemplates.length = 0;
    macView.webContents.emit('context-menu', {}, { selectionText: 'Relation E=mc2 holds' });
    const tpl = electronMocks.menuTemplates[0] as Array<{ click?: () => void }>;
    tpl[1]!.click!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const savedEvt = nativeEvents.find((e) => e.event === CONTEXT_MENU_LEARNING_ACTION_EVENT)?.payload as Record<string, unknown>;
    expect(savedEvt.selectionMarkdown).toBe('Relation $E = mc^2$ holds');
    expect(decodeURIComponent(String(savedEvt.highlightUrl))).toContain('In modern physics,-,Relation E=mc2 holds,-for rest mass m.');

    for (const platform of ['win32', 'linux'] as const) {
      const { surface: platSurface, mainWin } = createSurface(platform);
      await platSurface.releaseContentFocus();
      expect(mainWin.webContents.focus).toHaveBeenCalledTimes(1);
    }

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64');
    macView.webContents.debugger.sendCommand.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr.includes('__dstu_video_clean_shot_style')) return { result: { value: true } };
        return {
          result: {
            value: {
              hasVideo: true,
              score: 10500000,
              currentTime: 42.5,
              duration: 600,
              paused: false,
              playbackRate: 1.5,
              muted: false,
              videoWidth: 1920,
              videoHeight: 1080,
              rect: { x: 10, y: 20, width: 960, height: 540 },
              activeCaptionText: 'Let A be a symmetric matrix.',
              pageUrl: 'https://example.com/video-5',
              pageTitle: 'Linear Algebra Lec 5',
            },
          },
        };
      }
      if (method === 'Page.captureScreenshot') return { data: fakeJpeg };
      return {};
    });

    const vcRes = (await handleBrowserShellRequest(macSurface, 'browser.videoControl', {
      action: 'set_rate',
      playbackRate: 1.5,
    })) as Record<string, unknown>;
    expect(vcRes).toMatchObject({
      ok: true,
      found: true,
      action: 'set_rate',
      currentTime: 42.5,
      playbackRate: 1.5,
      activeCaptionText: 'Let A be a symmetric matrix.',
    });

    const momentRes = (await handleBrowserShellRequest(macSurface, 'browser.captureVideoMoment', {
      quality: 85,
    })) as Record<string, unknown>;
    expect(momentRes).toMatchObject({
      ok: true,
      currentTime: 42.5,
      duration: 600,
      activeCaptionText: 'Let A be a symmetric matrix.',
    });
    expect(String(momentRes.imageDataUrl).startsWith('data:image/jpeg')).toBe(true);
  });

  it('F3-1: triggers direct downloadURL for #__ds_download=1, localizes context menu, extracts subframe/table/pre selection, hides Win32 modal view, cleans crashed views, and preserves popup focus', async () => {
    const {
      buildSelectionContextScript,
      extractDirectDownloadUrl,
      resolveContextMenuLabels,
    } = await import('../browser-surface.ts');

    expect(extractDirectDownloadUrl('https://arxiv.org/pdf/2501.00001.pdf#__ds_download=1')).toBe(
      'https://arxiv.org/pdf/2501.00001.pdf',
    );
    expect(extractDirectDownloadUrl('https://arxiv.org/pdf/2501.00001.pdf#page=2&__ds_download=1')).toBe(
      'https://arxiv.org/pdf/2501.00001.pdf#page=2',
    );
    expect(extractDirectDownloadUrl('https://arxiv.org/abs/2501.00001')).toBeNull();

    expect(resolveContextMenuLabels('en-US')).toEqual({
      askAi: 'Ask AI',
      saveToNote: 'Save to Study Note',
      createFlashcard: 'Create Flashcard',
      copy: 'Copy',
    });
    expect(resolveContextMenuLabels('zh-CN').askAi).toBe('问 AI');

    const selScript = buildSelectionContextScript();
    expect(selScript).toContain('createTreeWalker');
    expect(selScript).not.toContain('preRange.toString()');
    expect(selScript).toContain('renderTable');
    expect(selScript).toContain('renderPre');
    expect(selScript).toContain('wrapInlineCode');
    expect(selScript).toContain("tagLower === 'math'");

    const unregisterSpy = vi.fn();
    const mainWin = new electronMocks.MockBrowserWindow();
    const nativeEvents: Array<{ windowLabel: string; event: string; payload: Record<string, unknown> }> = [];
    const guard = new AgentNavigationGuard({ lookup: async () => ['93.184.216.34'] });
    guard.setPolicy({ agentPrivateNetworkGuard: false, agentAllowInsecureHttp: false });
    const winSurface = new BrowserContentSurface({
      platform: 'win32',
      preloadPath: '/mock/preload.js',
      getMainWindow: () => mainWin as unknown as import('electron').BrowserWindow,
      registerWebview: vi.fn(),
      unregisterWebview: unregisterSpy,
      appWindowExists: () => false,
      agentGuard: guard,
      getLocale: () => 'en-US',
      emitNativeEvent: (windowLabel, event, payload) => {
        nativeEvents.push({ windowLabel, event, payload });
      },
      log: vi.fn(),
    });

    await winSurface.createContentWindow({
      url: 'https://arxiv.org/abs/2501.00001',
      title: 'Paper',
      width: 1000,
      height: 700,
      focused: true,
      profileDir: 'mock-profile',
      initializationScript: '',
      ephemeral: true,
    });
    await winSurface.setContentBounds({ x: 0, y: 80, width: 1000, height: 620 });
    await winSurface.setContentVisibility(true, false);

    const view = electronMocks.createdViews[0] as unknown as InstanceType<typeof electronMocks.MockWebContentsView>;
    view.webContents._setMeta('https://arxiv.org/abs/2501.00001', 'Paper');

    await winSurface.navigate('https://arxiv.org/pdf/2501.00001.pdf#__ds_download=1');
    expect(view.webContents.downloadURL).toHaveBeenCalledWith('https://arxiv.org/pdf/2501.00001.pdf');
    expect((await winSurface.listTabs())[0]?.url).toBe('https://arxiv.org/abs/2501.00001');

    await winSurface.setContentOcclusions(
      [{ x: 10, y: 90, width: 180, height: 220 }],
      [{ x: 0, y: 80, width: 1000, height: 620 }],
    );
    expect(view.visible).toBe(true);

    await winSurface.setContentOcclusions(
      [{ x: 0, y: 80, width: 1000, height: 620 }],
      [{ x: 0, y: 80, width: 1000, height: 620 }],
    );
    expect(view.visible).toBe(false);

    await winSurface.setContentOcclusions([], []);
    expect(view.visible).toBe(true);

    electronMocks.menuTemplates.length = 0;
    const subframeExec = vi.fn(async () => ({
      selectionMarkdown: '| col | val |\n| --- | --- |\n| x | `` `a` `` |',
      exactText: 'col val x `a`',
      prefix: 'Table 1: ',
      suffix: ' end',
    }));
    view.webContents.emit('context-menu', {}, {
      selectionText: 'col val x `a`',
      frame: { executeJavaScript: subframeExec },
    });
    const enTemplate = electronMocks.menuTemplates[0] as Array<{ label?: string; click?: () => void }>;
    expect(enTemplate.map((item) => item.label).filter(Boolean)).toEqual([
      'Ask AI',
      'Save to Study Note',
      'Create Flashcard',
      'Copy',
    ]);
    enTemplate[0]!.click!();
    await new Promise((r) => setTimeout(r, 0));
    expect(subframeExec).toHaveBeenCalledTimes(1);
    const ctxEvt = nativeEvents.find((e) => e.event === CONTEXT_MENU_LEARNING_ACTION_EVENT)?.payload;
    expect(ctxEvt?.selectionMarkdown).toContain('| --- | --- |');
    expect(ctxEvt?.selectionMarkdown).toContain('`` `a` ``');

    const popupWin = new electronMocks.MockBrowserWindow();
    popupWin.focused = true;
    view.webContents.emit('did-create-window', popupWin, { url: 'https://sso.example.edu/portal' });
    mainWin.webContents.focus.mockClear();
    await winSurface.releaseContentFocus();
    expect(mainWin.webContents.focus).not.toHaveBeenCalled();

    popupWin.focused = false;
    await winSurface.releaseContentFocus();
    expect(mainWin.webContents.focus).toHaveBeenCalledTimes(1);

    view.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    expect(mainWin.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(unregisterSpy).toHaveBeenCalledWith(view.webContents, 'window-closed');
  });
});

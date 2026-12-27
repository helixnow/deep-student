/**
 * dstu-browser 的原生窗口面编排器（Electron 实现）。
 *
 * 对应 Rust：
 * - `crates/dstu-browser/src/browser/window.rs`：`browser-content` 创建/销毁/焦点/尺寸/可见性/遮挡
 * - `crates/dstu-browser/src/browser/bridge.rs`：把 `__dsBrowserBridge` 方法调用送到 content 页并解析信封
 * - `crates/dstu-browser/src/browser/window/macos_surface_clip.rs`：macOS 输入遮挡（见 browser-occlusion.ts）
 *
 * macOS / Windows：`WebContentsView` 嵌入主窗口，固定 label `browser-content`。
 * Linux：独立 `BrowserWindow` fallback（Rust `SURFACE_HOST_DETACHED`）。
 * Headless：隐藏 `BrowserWindow({ show: false, webPreferences: { offscreen: true } })`，可随时
 * `promoteToInteractive()` 切换到可见交互窗口。
 *
 * 各正交子职责已拆分至 `electron/shell/browser/`：
 * - `download-controller.ts`：下载策略、隔离落盘、高危可执行物拦截与大小熔断
 * - `session-manager.ts`：持久化/临时会话、Chromium 权限硬拒与原生 Chrome UA
 * - `occlusion-controller.ts`：bounds、macOS 视觉/输入遮挡与 Windows 模态静帧占位
 * - `contents-guard.ts`：WebContents 安全守卫、上下文学习菜单与双模式弹窗收养
 * - `tab-factory.ts`：嵌入/独立/无头 Tab 工厂与销毁清理
 * - `surface-bridge-eval.ts`：截屏回退与旧版 AX-lite 桥求值
 */
import type { WebContents } from 'electron';
import type {
  AgentHostAnswer,
  LocalAccessGrant,
  LocalAccessScope,
} from './browser-agent-guard.ts';
import { BrowserCdpSession } from './browser-cdp.ts';
import {
  BROWSER_CONTENT_LABEL,
  BrowserBridgeError,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_FILE_ACTION_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  SURFACE_HOST_HEADLESS,
  SURFACE_HOST_UNSUPPORTED,
  buildSetInputFilesScript,
  buildTypeScript,
  extractBase64FilePayloads,
  extractCanonicalFilePaths,
  extractDirectDownloadUrl,
  messageOf,
  translateAxLiteScrollOptions,
  type BrowserCaptureVideoMomentOptions,
  type BrowserCaptureVideoMomentResult,
  type BrowserClickOptions,
  type BrowserCloseTabResult,
  type BrowserConsoleEntry,
  type BrowserCreateOptions,
  type BrowserDownloadPolicy,
  type BrowserExtractOptions,
  type BrowserHoverOptions,
  type BrowserModalPlaceholderOptions,
  type BrowserModalPlaceholderResult,
  type BrowserNetworkEntry,
  type BrowserPageStabilityOptions,
  type BrowserPageStabilityResult,
  type BrowserPressKeyOptions,
  type BrowserRemoteInputOptions,
  type BrowserScreenshotOptions,
  type BrowserScreenshotResult,
  type BrowserSelectOptionOptions,
  type BrowserSnapshotOptions,
  type BrowserSurfaceLike,
  type BrowserTabInfo,
  type BrowserTypeOptions,
  type BrowserVideoControlOptions,
  type BrowserVideoControlResult,
  type BrowserWaitOptions,
  type LogicalRect,
  type PhysicalRect,
} from './browser-protocol.ts';
import { BrowserContentsGuard } from './browser/contents-guard.ts';
import { BrowserDownloadController } from './browser/download-controller.ts';
import { BrowserOcclusionController } from './browser/occlusion-controller.ts';
import type { BrowserDownloadCancelOptions } from './browser/protocol-types.ts';
import { BrowserSessionManager } from './browser/session-manager.ts';
import {
  callAxLiteBridge,
  captureWebContentsWithRetry,
  evalBridgeScript,
  evalBridgeScriptWithReadyRetry,
  resizeCapturedImage,
} from './browser/surface-bridge-eval.ts';
import { BrowserTabFactory } from './browser/tab-factory.ts';
import {
  isTabAlive,
  tabInfoOf,
  windowScale,
  type BrowserSurfaceOptions,
  type TabState,
} from './browser/tab-types.ts';

export {
  DOWNLOAD_FINISHED_EVENT,
  DOWNLOAD_STARTED_EVENT,
};

export {
  BROWSER_CONTENT_LABEL,
  BRIDGE_GLOBAL,
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  DEFAULT_ACTION_TIMEOUT_MS,
  DEFAULT_EVAL_TIMEOUT_MS,
  DEFAULT_FILE_ACTION_TIMEOUT_MS,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_SNAPSHOT_TIMEOUT_MS,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  SURFACE_HOST_HEADLESS,
  SURFACE_HOST_UNSUPPORTED,
  TAB_OPENED_EVENT,
  buildNativeChromeUserAgent,
  buildW3cTextFragmentUrl,
  classifyWindowOpenMode,
  encodeTextFragmentComponent,
  extractDirectDownloadUrl,
  handleBrowserShellRequest,
  isBrowserPermissionAllowed,
  resolveContextMenuLabels,
} from './browser-protocol.ts';
export type {
  BrowserCaptureVideoMomentOptions,
  BrowserCaptureVideoMomentResult,
  BrowserClickOptions,
  BrowserCloseTabResult,
  BrowserConsoleEntry,
  BrowserContextMenuLabels,
  BrowserCreateOptions,
  BrowserDownloadPolicy,
  BrowserExtractOptions,
  BrowserHoverOptions,
  BrowserLearningAction,
  BrowserLearningActionPayload,
  BrowserModalPlaceholderOptions,
  BrowserModalPlaceholderResult,
  BrowserNetworkEntry,
  BrowserPressKeyOptions,
  BrowserRemoteInputOptions,
  BrowserScreenshotOptions,
  BrowserScreenshotResult,
  BrowserSelectOptionOptions,
  BrowserSnapshotOptions,
  BrowserTabInfo,
  BrowserTypeOptions,
  BrowserVideoControlOptions,
  BrowserVideoControlResult,
  BrowserWaitOptions,
  LogicalRect,
  PhysicalRect,
  WindowOpenMode,
} from './browser-protocol.ts';

export {
  buildSelectionContextScript,
  type SelectionContextSnapshot,
} from './browser/selection-context-script.ts';
export type { BrowserSurfaceOptions } from './browser/tab-types.ts';

export class BrowserContentSurface implements BrowserSurfaceLike {
  private readonly options: BrowserSurfaceOptions;
  private readonly tabs = new Map<string, TabState>();
  private activeTabId: string | null = null;
  private tabSequence = 0;
  private headless = false;
  private lastCreateOptions: (BrowserCreateOptions & { browserSessionId?: string }) | null = null;
  private contentVisible = false;
  private sessionGeneration = 0;
  private promoteInFlight: Promise<{ promoted: boolean; headless: boolean }> | null = null;

  private readonly downloads: BrowserDownloadController;
  private readonly sessions: BrowserSessionManager;
  private readonly occlusion: BrowserOcclusionController;
  private readonly contentsGuard: BrowserContentsGuard;
  private readonly tabFactory: BrowserTabFactory;

  constructor(options: BrowserSurfaceOptions) {
    this.options = options;

    this.downloads = new BrowserDownloadController({
      hasActiveTabs: () => this.tabs.size > 0,
      ownsWebContents: (contents) => [...this.tabs.values()].some((tab) => tab.webContents === contents),
      eventWindowLabel: () => this.eventWindowLabel(),
      getBrowserSessionId: () => this.lastCreateOptions?.browserSessionId,
      emitNativeEvent: options.emitNativeEvent,
      log: options.log,
    });

    this.sessions = new BrowserSessionManager({
      platform: options.platform,
      agentGuard: options.agentGuard,
      downloads: this.downloads,
      log: options.log,
    });

    this.occlusion = new BrowserOcclusionController({
      platform: options.platform,
      getMainWindow: () => options.getMainWindow(),
      isHeadless: () => this.headless,
      hasContentWindow: () => this.hasContentWindow(),
      getActiveTab: (error) => this.activeTab(error),
      isContentVisible: () => this.contentVisible,
      log: options.log,
    });

    this.contentsGuard = new BrowserContentsGuard({
      preloadPath: options.preloadPath,
      getMainWindow: () => options.getMainWindow(),
      registerWebview: options.registerWebview,
      unregisterWebview: options.unregisterWebview,
      agentGuard: options.agentGuard,
      sessions: this.sessions,
      tabs: this.tabs,
      getActiveTabId: () => this.activeTabId,
      setActiveTabId: (id) => {
        this.activeTabId = id;
      },
      nextTabId: () => this.nextTabId(),
      createCdpSession: (contents, tabId) => this.createCdpSession(contents, tabId),
      isHeadless: () => this.headless,
      hasContentWindow: () => this.hasContentWindow(),
      getSessionGeneration: () => this.sessionGeneration,
      getInitializationScript: () => this.lastCreateOptions?.initializationScript ?? '',
      eventWindowLabel: () => this.eventWindowLabel(),
      openNewTab: (tabOptions) => this.newTab(tabOptions),
      syncActiveTabPresentation: (tab, focus) => this.syncActiveTabPresentation(tab, focus),
      onAllTabsClosed: () => this.resetPresentationState(),
      emitNativeEvent: options.emitNativeEvent,
      getLocale: options.getLocale,
      log: options.log,
    });

    this.tabFactory = new BrowserTabFactory({
      platform: options.platform,
      preloadPath: options.preloadPath,
      getMainWindow: () => options.getMainWindow(),
      registerWebview: options.registerWebview,
      unregisterWebview: options.unregisterWebview,
      agentGuard: options.agentGuard,
      sessions: this.sessions,
      occlusion: this.occlusion,
      contentsGuard: this.contentsGuard,
      tabs: this.tabs,
      getActiveTabId: () => this.activeTabId,
      setActiveTabId: (id) => {
        this.activeTabId = id;
      },
      nextTabId: () => this.nextTabId(),
      createCdpSession: (contents, tabId) => this.createCdpSession(contents, tabId),
      eventWindowLabel: () => this.eventWindowLabel(),
      setContentVisible: (visible) => {
        this.contentVisible = visible;
      },
      onAllTabsDestroyed: () => this.resetPresentationState(),
      log: options.log,
    });
  }

  private platformHostMode(): string {
    if (this.options.platform === 'darwin' || this.options.platform === 'win32') return SURFACE_HOST_EMBEDDED;
    if (this.options.platform === 'linux') return SURFACE_HOST_DETACHED;
    return SURFACE_HOST_UNSUPPORTED;
  }

  private eventWindowLabel(): string {
    return this.platformHostMode() === SURFACE_HOST_DETACHED ? BROWSER_CONTENT_LABEL : MAIN_WINDOW_LABEL;
  }

  private nextTabId(): string {
    this.tabSequence += 1;
    return `tab-${this.tabSequence}`;
  }

  private resetPresentationState(): void {
    this.occlusion.resetAll();
    this.contentVisible = false;
  }

  private createCdpSession(contents: WebContents, tabId?: string): BrowserCdpSession {
    return new BrowserCdpSession({
      webContents: contents,
      platform: this.options.platform,
      log: this.options.log,
      resizeImage: resizeCapturedImage,
      onDialog: (dialog) => {
        this.options.emitNativeEvent?.(this.eventWindowLabel(), 'dstu-browser://javascript-dialog', {
          ...(tabId !== undefined ? { tabId } : {}),
          ...dialog,
        });
      },
    });
  }

  private activeTab(error = 'browser-content webview not found'): TabState {
    if (this.activeTabId !== null) {
      const active = this.tabs.get(this.activeTabId);
      if (active !== undefined && isTabAlive(active)) return active;
    }
    for (const tab of this.tabs.values()) {
      if (isTabAlive(tab)) {
        this.activeTabId = tab.id;
        return tab;
      }
    }
    throw new Error(error);
  }

  private contents(error = 'browser-content webview not found'): WebContents {
    return this.activeTab(error).webContents;
  }

  hostMode(): string {
    if (this.headless && this.hasContentWindow()) return SURFACE_HOST_HEADLESS;
    return this.platformHostMode();
  }

  hasContentWindow(): boolean {
    for (const tab of this.tabs.values()) {
      if (isTabAlive(tab)) return true;
    }
    return false;
  }

  isActiveWebContents(contents: WebContents): boolean {
    if (this.activeTabId === null) return false;
    const active = this.tabs.get(this.activeTabId);
    if (active === undefined || !isTabAlive(active)) return false;
    return active.webContents === contents;
  }

  setDownloadPolicy(policy: BrowserDownloadPolicy): void {
    this.downloads.setPolicy(policy);
  }

  cancelDownload(options: BrowserDownloadCancelOptions): boolean {
    return this.downloads.cancel(options);
  }

  preRegisterPopupContents(contents: WebContents): void {
    this.contentsGuard.preRegisterPopupContents(contents);
  }

  handleWindowOpen(source: WebContents, url: string): boolean {
    return this.contentsGuard.handleWindowOpen(source, url);
  }

  async createContentWindow(options: BrowserCreateOptions): Promise<void> {
    if (this.hasContentWindow()) return;
    this.sessionGeneration += 1;
    this.sessions.beginWindowSession({
      ephemeral: options.ephemeral,
      profileDir: options.profileDir,
    });
    // RUST-FIX(RF-W06-browser-content-label-taken)：Rust 会把这个窗口当作已有的 browser-content 交给 Agent
    // （dstu-browser window.rs:413），这里按 Tauri 建 webview / 窗口撞 label 的报错拒绝（tauri-2.11.5 error.rs:38-42）。
    if (this.options.appWindowExists(BROWSER_CONTENT_LABEL)) {
      throw new Error(
        this.platformHostMode() === SURFACE_HOST_DETACHED
          ? `failed to create detached browser-content window: a window with label \`${BROWSER_CONTENT_LABEL}\` already exists`
          : `failed to create embedded browser-content webview: a webview with label \`${BROWSER_CONTENT_LABEL}\` already exists`,
      );
    }
    this.lastCreateOptions = { ...options };
    this.headless = options.headless === true;
    const tab = this.headless
      ? this.tabFactory.createHeadlessTab(options)
      : this.platformHostMode() === SURFACE_HOST_DETACHED
        ? this.tabFactory.createDetachedTab(options, options.focused)
        : this.tabFactory.createEmbeddedTab(options, false);
    this.tabs.set(tab.id, tab);
    this.activeTabId = tab.id;
    if (tab.initialReady !== undefined && options.url.trim().toLowerCase() !== 'about:blank') {
      await tab.initialReady;
    }
  }

  async destroyContentWindow(): Promise<boolean> {
    this.sessionGeneration += 1;
    const existing = [...this.tabs.values()];
    this.tabs.clear();
    this.activeTabId = null;
    this.headless = false;
    this.resetPresentationState();

    for (const tab of existing) {
      this.tabFactory.disposeTab(tab);
    }
    this.sessions.clearEphemeralSession();
    this.options.log(`[browser] destroyed content host ${BROWSER_CONTENT_LABEL}`);
    return true;
  }

  async navigate(url: string): Promise<void> {
    const tab = this.activeTab();
    const directDownloadUrl = extractDirectDownloadUrl(url);
    if (directDownloadUrl !== null) {
      if (this.options.agentGuard.enabled) {
        const verdict = this.options.agentGuard.precheck(directDownloadUrl);
        if ('block' in verdict) {
          this.contentsGuard.emitNavigationBlocked(directDownloadUrl, verdict.block);
          throw new Error(`navigate failed: ${verdict.block}`);
        }
        if ('resolve' in verdict) {
          const dnsDeny = await this.options.agentGuard.check(directDownloadUrl);
          if (dnsDeny !== null) {
            this.contentsGuard.emitNavigationBlocked(directDownloadUrl, dnsDeny);
            throw new Error(`navigate failed: ${dnsDeny}`);
          }
        }
      }
      try {
        if (typeof tab.webContents.downloadURL === 'function') {
          tab.webContents.downloadURL(directDownloadUrl);
        } else {
          void tab.webContents.loadURL(directDownloadUrl).catch((error: unknown) => {
            this.options.log(
              `[browser] fallback download navigation failed for ${directDownloadUrl}: ${messageOf(error)}`,
            );
          });
        }
      } catch (error) {
        throw new Error(`navigate failed: ${messageOf(error)}`);
      }
      return;
    }

    tab.url = url;
    try {
      void this.tabFactory.startTabLoad(tab, url, 'navigation failed for');
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async goBack(): Promise<void> {
    const contents = this.contents();
    try {
      contents.navigationHistory.goBack();
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async goForward(): Promise<void> {
    const contents = this.contents();
    try {
      contents.navigationHistory.goForward();
    } catch (error) {
      throw new Error(`navigate failed: ${messageOf(error)}`);
    }
  }

  async reload(): Promise<void> {
    const contents = this.contents();
    try {
      contents.reload();
    } catch (error) {
      throw new Error(`reload failed: ${messageOf(error)}`);
    }
  }

  async focusContentWindow(): Promise<void> {
    const tab = this.activeTab();
    if (tab.mode === 'headless') return;
    if (tab.window !== null) {
      if (tab.window.isDestroyed()) throw new Error('browser-content window not found');
      try {
        tab.window.focus();
      } catch (error) {
        throw new Error(`failed to focus browser-content: ${messageOf(error)}`);
      }
      return;
    }
    try {
      tab.webContents.focus();
    } catch (error) {
      throw new Error(`failed to focus browser-content: ${messageOf(error)}`);
    }
  }

  async releaseContentFocus(): Promise<void> {
    const main = this.options.getMainWindow();
    if (main === null) throw new Error(`main React webview ${MAIN_WINDOW_LABEL} not found`);
    // 若当前已有受管 OAuth / preserve_opener 子弹窗获得系统焦点，禁止将焦点强抢回主窗口打断用户登录输入。
    for (const tab of this.tabs.values()) {
      if (
        tab.hasOpener === true &&
        tab.window !== null &&
        !tab.window.isDestroyed() &&
        typeof tab.window.isFocused === 'function' &&
        tab.window.isFocused()
      ) {
        return;
      }
    }
    try {
      main.webContents.focus();
    } catch (error) {
      throw new Error(`failed to focus main React webview: ${messageOf(error)}`);
    }
  }

  async mainViewportSize(): Promise<{ width: number; height: number }> {
    const main = this.options.getMainWindow();
    if (main === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const size = main.getContentSize();
    const width = size[0] ?? 0;
    const height = size[1] ?? 0;
    const scale = windowScale(main);
    return {
      width: Math.round(width * scale),
      height: Math.round(height * scale),
    };
  }

  async setContentBounds(bounds: PhysicalRect): Promise<void> {
    await this.occlusion.setContentBounds(bounds, this.platformHostMode() === SURFACE_HOST_EMBEDDED);
  }

  async setContentOcclusions(
    occlusions: readonly PhysicalRect[],
    inputOcclusions: readonly PhysicalRect[],
  ): Promise<void> {
    await this.occlusion.setContentOcclusions(occlusions, inputOcclusions);
  }

  async setModalPlaceholder(options: BrowserModalPlaceholderOptions): Promise<BrowserModalPlaceholderResult> {
    return this.occlusion.setModalPlaceholder(options);
  }

  async setContentVisibility(visible: boolean, focus: boolean): Promise<void> {
    this.contentVisible = visible;
    if (!visible) {
      this.occlusion.clearModalFlags();
    }
    if (this.headless) return;
    const tab = this.activeTab('browser-content webview not found');
    if (tab.window !== null) {
      if (tab.window.isDestroyed()) throw new Error('browser-content window not found');
      try {
        if (visible) {
          tab.window.show();
          if (focus) tab.window.focus();
        } else {
          tab.window.hide();
        }
      } catch (error) {
        throw new Error(`failed to ${visible ? 'show' : 'hide'} browser-content: ${messageOf(error)}`);
      }
      return;
    }
    if (tab.view === null) throw new Error('browser-content webview not found');
    try {
      const effectiveVisible = this.occlusion.isEffectiveViewVisible(visible);
      tab.view.setVisible(effectiveVisible);
      if (effectiveVisible) {
        this.occlusion.raiseInputHost();
        if (focus) tab.view.webContents.focus();
      }
    } catch (error) {
      throw new Error(`failed to ${visible ? 'show' : 'hide'} browser-content: ${messageOf(error)}`);
    }
  }

  async screenshot(options?: BrowserScreenshotOptions): Promise<BrowserScreenshotResult> {
    const tab = this.activeTab('webview not found: browser-content');
    // Use CDP screenshot when options are specified or headless; fall back cleanly to capturePage() if CDP fails.
    try {
      const cdpShot = await tab.cdp.screenshot(options ?? { quality: 100 });
      if (cdpShot.available) return cdpShot;
    } catch (error) {
      this.options.log(`[browser.cdp] screenshot failed, falling back to capturePage: ${messageOf(error)}`);
    }
    return captureWebContentsWithRetry(tab.webContents);
  }

  private async runCdpWithAxLiteFallback(
    op: string,
    runCdp: (tab: TabState) => Promise<unknown>,
    fallback: () => Promise<unknown>,
  ): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    try {
      return await runCdp(tab);
    } catch (error) {
      if (error instanceof BrowserBridgeError) throw error;
      this.options.log(`[browser.cdp] ${op} failed, falling back to ax-lite bridge: ${messageOf(error)}`);
      return fallback();
    }
  }

  async snapshot(options: BrowserSnapshotOptions): Promise<unknown> {
    return this.runCdpWithAxLiteFallback(
      'snapshot',
      (tab) => tab.cdp.snapshot(options),
      () =>
        callAxLiteBridge(
          (msg) => this.activeTab(msg),
          this.options.log,
          'snapshot',
          JSON.stringify(options),
          DEFAULT_SNAPSHOT_TIMEOUT_MS,
        ),
    );
  }

  async click(target: string | BrowserClickOptions): Promise<unknown> {
    const normalized: BrowserClickOptions = typeof target === 'string' ? { ref: target } : target;
    return this.runCdpWithAxLiteFallback(
      'click',
      (tab) => tab.cdp.click(normalized),
      () =>
        callAxLiteBridge(
          (msg) => this.activeTab(msg),
          this.options.log,
          'click',
          JSON.stringify(normalized),
          DEFAULT_ACTION_TIMEOUT_MS,
        ),
    );
  }

  async typeText(ref: string, text: string, options?: BrowserTypeOptions): Promise<unknown> {
    const clear = options?.clear ?? false;
    const submit = options?.submit ?? false;
    const args = JSON.stringify([ref, text, { clear, ...(submit ? { submit: true } : {}) }]);
    return this.runCdpWithAxLiteFallback(
      'typeText',
      (tab) => tab.cdp.typeText({ ref, text, clear, submit }),
      () =>
        evalBridgeScriptWithReadyRetry(
          (msg) => this.activeTab(msg),
          buildTypeScript(args),
          DEFAULT_ACTION_TIMEOUT_MS,
        ),
    );
  }

  async setInputFiles(ref: string, files: unknown): Promise<unknown> {
    const tab = this.activeTab('webview not found: browser-content');
    if (tab.cdp.hasRef(ref)) {
      const filePaths = extractCanonicalFilePaths(files);
      const base64Files = filePaths === null ? extractBase64FilePayloads(files) : null;
      const cdpFiles = filePaths ?? base64Files;
      if (cdpFiles !== null) {
        try {
          return await tab.cdp.setInputFiles(ref, cdpFiles);
        } catch (error) {
          if (error instanceof BrowserBridgeError) throw error;
          this.options.log(`[browser.cdp] setInputFiles failed, falling back to ax-lite bridge: ${messageOf(error)}`);
        }
      }
    }
    const args = JSON.stringify([ref, files]);
    return evalBridgeScript(
      this.contents('webview not found: browser-content'),
      buildSetInputFilesScript(args),
      DEFAULT_FILE_ACTION_TIMEOUT_MS,
    );
  }

  async scroll(options: { direction: string | null; amount: number | null; ref: string | null }): Promise<unknown> {
    return this.runCdpWithAxLiteFallback(
      'scroll',
      (tab) => tab.cdp.scroll(options),
      () =>
        callAxLiteBridge(
          (msg) => this.activeTab(msg),
          this.options.log,
          'scroll',
          JSON.stringify(translateAxLiteScrollOptions(options)),
          DEFAULT_ACTION_TIMEOUT_MS,
        ),
    );
  }

  async hover(options: BrowserHoverOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.hover(options);
  }

  async pressKey(options: BrowserPressKeyOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.pressKey(options);
  }

  async selectOption(options: BrowserSelectOptionOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.selectOption(options);
  }

  async waitFor(options: BrowserWaitOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.waitFor(options);
  }

  async extractContent(options: BrowserExtractOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.extractContent(options);
  }

  async consoleLogs(options: { level?: string; limit?: number }): Promise<BrowserConsoleEntry[]> {
    return this.activeTab('webview not found: browser-content').cdp.consoleLogs(options);
  }

  async networkLogs(options: { statusMin?: number; limit?: number }): Promise<BrowserNetworkEntry[]> {
    return this.activeTab('webview not found: browser-content').cdp.networkLogs(options);
  }

  async remoteInput(options: BrowserRemoteInputOptions): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.remoteInput(options);
  }

  async handleDialog(options: { accept: boolean; promptText?: string }): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.handleDialog(options.accept, options.promptText);
  }

  async highlightRef(ref: string): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.highlightRef(ref);
  }

  async hideHighlight(sessionId?: string): Promise<void> {
    await this.activeTab('webview not found: browser-content').cdp.hideHighlight(sessionId);
  }

  async verifyRefSemantics(options: {
    ref: string;
    expectedRole: string;
    expectedName: string;
  }): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.verifyRefSemantics(
      options.ref,
      options.expectedRole,
      options.expectedName,
    );
  }

  async hasNewModalDialog(prevDialogCount = 0): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.hasNewModalDialog(prevDialogCount);
  }

  async captureRegion(
    rect: LogicalRect,
    options?: { quality?: number; maxWidth?: number },
  ): Promise<BrowserScreenshotResult> {
    return this.activeTab('webview not found: browser-content').cdp.captureRegion(rect, options);
  }

  async getNodeForLocation(x: number, y: number): Promise<unknown> {
    return this.activeTab('webview not found: browser-content').cdp.getNodeForLocation(x, y);
  }

  async waitForStability(options?: BrowserPageStabilityOptions): Promise<BrowserPageStabilityResult> {
    return this.activeTab('webview not found: browser-content').cdp.waitForStability(options);
  }

  async videoControl(options: BrowserVideoControlOptions = {}): Promise<BrowserVideoControlResult> {
    return this.activeTab('webview not found: browser-content').cdp.videoControl(options);
  }

  async captureVideoMoment(
    options: BrowserCaptureVideoMomentOptions = {},
  ): Promise<BrowserCaptureVideoMomentResult> {
    return this.activeTab('webview not found: browser-content').cdp.captureVideoMoment(options);
  }

  async listTabs(): Promise<BrowserTabInfo[]> {
    const list: BrowserTabInfo[] = [];
    for (const tab of this.tabs.values()) {
      if (isTabAlive(tab)) list.push(tabInfoOf(tab, this.activeTabId));
    }
    return list;
  }

  async newTab(options: { url?: string; active?: boolean } = {}): Promise<BrowserTabInfo> {
    if (this.lastCreateOptions === null || !this.hasContentWindow()) {
      throw new Error('browser-content webview not found');
    }
    const targetUrl = options.url ?? 'about:blank';
    const activate = options.active !== false;
    const createOpts: BrowserCreateOptions = {
      ...this.lastCreateOptions,
      url: targetUrl,
      focused: activate && this.contentVisible,
    };

    const previous = this.activeTabId !== null ? this.tabs.get(this.activeTabId) ?? null : null;
    const tab = this.headless
      ? this.tabFactory.createHeadlessTab(createOpts)
      : this.platformHostMode() === SURFACE_HOST_DETACHED
        ? this.tabFactory.createDetachedTab(createOpts, activate, activate && this.contentVisible)
        : this.tabFactory.createEmbeddedTab(createOpts, activate && this.contentVisible);

    this.tabs.set(tab.id, tab);
    if (activate) {
      if (previous !== null && previous.id !== tab.id) {
        this.tabFactory.hideTabVisual(previous);
      }
      this.activeTabId = tab.id;
      await this.syncActiveTabPresentation(tab, false);
    }
    return tabInfoOf(tab, this.activeTabId);
  }

  async switchTab(tabId: string): Promise<BrowserTabInfo> {
    const target = this.tabs.get(tabId);
    if (target === undefined || !isTabAlive(target)) {
      throw new Error(`browser tab not found: ${tabId}`);
    }
    if (this.activeTabId !== tabId) {
      const previous = this.activeTabId !== null ? this.tabs.get(this.activeTabId) ?? null : null;
      if (previous !== null) this.tabFactory.hideTabVisual(previous);
      this.activeTabId = tabId;
      await this.syncActiveTabPresentation(target, false);
    }
    return tabInfoOf(target, this.activeTabId);
  }

  private async buildCloseTabResult(closed: boolean): Promise<BrowserCloseTabResult> {
    const remaining = await this.listTabs();
    const current = this.activeTabId !== null ? this.tabs.get(this.activeTabId) : undefined;
    const activeTab = current !== undefined && isTabAlive(current) ? tabInfoOf(current, this.activeTabId) : null;
    return {
      closed,
      activeTabId: activeTab?.tabId ?? null,
      remainingCount: remaining.length,
      activeTab,
    };
  }

  async closeTab(tabId: string): Promise<BrowserCloseTabResult> {
    const target = this.tabs.get(tabId);
    if (target === undefined) {
      return this.buildCloseTabResult(false);
    }
    if (this.tabs.size <= 1) {
      await this.destroyContentWindow();
      return {
        closed: true,
        activeTabId: null,
        remainingCount: 0,
        activeTab: null,
      };
    }
    const wasActive = this.activeTabId === tabId;
    this.tabFactory.disposeTab(target);
    if (wasActive) {
      const next = [...this.tabs.values()].find((candidate) => isTabAlive(candidate));
      if (next !== undefined) {
        this.activeTabId = next.id;
        await this.syncActiveTabPresentation(next, false);
      }
    }
    return this.buildCloseTabResult(true);
  }

  async promoteToInteractive(): Promise<{ promoted: boolean; headless: boolean }> {
    if (this.promoteInFlight !== null) {
      return this.promoteInFlight;
    }
    const run = this.promoteToInteractiveInternal().finally(() => {
      if (this.promoteInFlight === run) {
        this.promoteInFlight = null;
      }
    });
    this.promoteInFlight = run;
    return run;
  }

  private async promoteToInteractiveInternal(): Promise<{ promoted: boolean; headless: boolean }> {
    if (!this.headless) {
      return { promoted: false, headless: false };
    }
    if (this.lastCreateOptions === null || !this.hasContentWindow()) {
      throw new Error('browser-content webview not found');
    }

    const existingTabs = [...this.tabs.values()];
    const capturedTabs = existingTabs
      .filter((tab) => isTabAlive(tab))
      .map((tab) => ({
        url: tab.webContents.getURL() || tab.url,
        title: tab.webContents.getTitle() || tab.title,
        active: tab.id === this.activeTabId,
      }));
    const baseOptions = { ...this.lastCreateOptions, headless: false };
    const targetMode = this.platformHostMode();

    // Create and register new interactive tabs BEFORE disposing old headless tabs so
    // `browserLabelInUse('browser-content')` never drops to null mid-promotion.
    const promotedTabs: TabState[] = [];
    let promotedActive: TabState | null = null;
    try {
      for (const item of capturedTabs) {
        const opts: BrowserCreateOptions = {
          ...baseOptions,
          url: item.url,
          title: item.title,
          focused: item.active,
        };
        const tab =
          targetMode === SURFACE_HOST_DETACHED
            ? this.tabFactory.createDetachedTab(opts, item.active, item.active)
            : this.tabFactory.createEmbeddedTab(opts, item.active);
        this.tabs.set(tab.id, tab);
        promotedTabs.push(tab);
        if (item.active || promotedActive === null) {
          promotedActive = tab;
        }
      }
    } catch (error) {
      for (const tab of promotedTabs) {
        this.tabFactory.disposeTab(tab);
      }
      throw error;
    }

    this.headless = false;
    this.lastCreateOptions = baseOptions;
    this.contentVisible = true;
    if (promotedActive !== null) {
      this.activeTabId = promotedActive.id;
    }

    for (const oldTab of existingTabs) {
      this.tabFactory.disposeTab(oldTab);
    }

    if (promotedActive !== null) {
      await this.syncActiveTabPresentation(promotedActive, true);
    }

    this.options.log('[browser] promoted headless browser session to interactive mode');
    return { promoted: true, headless: false };
  }

  private async syncActiveTabPresentation(tab: TabState, focus: boolean): Promise<void> {
    if (tab.mode === 'headless' || !isTabAlive(tab)) return;
    if (tab.view !== null) {
      this.occlusion.syncBoundsToViewIfKnown(tab.view);
      const effectiveVisible = this.occlusion.isEffectiveViewVisible(this.contentVisible);
      tab.view.setVisible(effectiveVisible);
      if (effectiveVisible) {
        this.occlusion.raiseInputHost();
        if (focus) tab.view.webContents.focus();
        this.occlusion.syncOcclusionsOnTabSwitch(tab);
      }
      return;
    }
    if (tab.window !== null) {
      if (this.contentVisible) {
        if (focus) {
          tab.window.show();
          tab.window.focus();
        } else {
          tab.window.showInactive();
        }
      } else {
        tab.window.hide();
      }
    }
  }

  setAgentNavigationPolicy(policy: unknown): void {
    this.options.agentGuard.setPolicy(policy);
    this.options.log(`[browser] agent navigation policy ${JSON.stringify(this.options.agentGuard.policy)}`);
  }

  resolveAgentHost(host: string): Promise<AgentHostAnswer> {
    return this.options.agentGuard.resolveHost(host);
  }

  grantLocalAccess(origin: string, scope: LocalAccessScope): LocalAccessGrant {
    const grant = this.options.agentGuard.grantLocalAccess(origin, scope);
    this.options.log(`[browser] granted local access origin=${grant.origin} scope=${grant.scope}`);
    return grant;
  }

  revokeLocalAccess(origin: string): boolean {
    const revoked = this.options.agentGuard.revokeLocalAccess(origin);
    this.options.log(`[browser] revoked local access origin=${origin} revoked=${String(revoked)}`);
    return revoked;
  }

  listLocalAccessGrants(): LocalAccessGrant[] {
    return this.options.agentGuard.listLocalAccessGrants();
  }
}

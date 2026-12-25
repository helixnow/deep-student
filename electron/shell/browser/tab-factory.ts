/**
 * Embedded `WebContentsView`, detached `BrowserWindow`, and headless offscreen `BrowserWindow`
 * tab lifecycle factory, navigation kick-off, visibility helpers, and disposal.
 */
import { BrowserWindow, WebContentsView, type WebContents } from 'electron';
import type { AgentNavigationGuard } from '../browser-agent-guard.ts';
import type { BrowserCdpSession } from '../browser-cdp.ts';
import type { ShellPlatform } from '../tauri-config.ts';
import { messageOf } from './bridge-protocol.ts';
import type { BrowserContentsGuard } from './contents-guard.ts';
import type { BrowserOcclusionController } from './occlusion-controller.ts';
import {
  BROWSER_CONTENT_LABEL,
  DEFAULT_READY_TIMEOUT_MS,
  MAIN_WINDOW_LABEL,
  SURFACE_HOST_DETACHED,
  SURFACE_HOST_EMBEDDED,
  type BrowserCreateOptions,
} from './protocol-types.ts';
import type { BrowserSessionManager } from './session-manager.ts';
import {
  buildBrowserWebPreferences,
  isTabAlive,
  type BrowserSurfaceOptions,
  type TabState,
} from './tab-types.ts';

export interface BrowserTabFactoryDeps {
  platform: ShellPlatform;
  preloadPath: string;
  getMainWindow(): BrowserWindow | null;
  registerWebview: BrowserSurfaceOptions['registerWebview'];
  unregisterWebview: BrowserSurfaceOptions['unregisterWebview'];
  agentGuard: AgentNavigationGuard;
  sessions: BrowserSessionManager;
  occlusion: BrowserOcclusionController;
  contentsGuard: BrowserContentsGuard;
  tabs: Map<string, TabState>;
  getActiveTabId(): string | null;
  setActiveTabId(id: string | null): void;
  nextTabId(): string;
  createCdpSession(contents: WebContents, tabId?: string): BrowserCdpSession;
  eventWindowLabel(): string;
  setContentVisible(visible: boolean): void;
  onAllTabsDestroyed(): void;
  log(message: string): void;
}

export class BrowserTabFactory {
  private readonly deps: BrowserTabFactoryDeps;

  constructor(deps: BrowserTabFactoryDeps) {
    this.deps = deps;
  }

  startTabLoad(tab: TabState, url: string, logPrefix: string): Promise<void> {
    const target =
      tab.window !== null && tab.mode !== 'headless' && typeof tab.window.loadURL === 'function'
        ? tab.window
        : tab.webContents;
    let resolveReady!: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const readyBudgetMs = Math.max(200, Math.min(DEFAULT_READY_TIMEOUT_MS, 2_000));
    let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      timer = null;
      resolveReady();
    }, readyBudgetMs);
    timer.unref?.();

    const finishReady = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolveReady();
    };

    const onDomReady = () => {
      finishReady();
    };
    tab.webContents.once('dom-ready', onDomReady);

    let loadTask: Promise<void>;
    try {
      if (typeof tab.webContents.id === 'number') {
        this.deps.agentGuard.allowHostInitiatedNavigation?.(tab.webContents.id, url);
      }
      loadTask = Promise.resolve(target.loadURL(url))
        .then(() => undefined)
        .catch((error: unknown) => {
          this.deps.log(`[browser] ${logPrefix} ${url}: ${messageOf(error)}`);
        })
        .finally(() => {
          tab.webContents.off('dom-ready', onDomReady);
          if (tab.pendingLoad === loadTask) {
            tab.pendingLoad = null;
          }
          finishReady();
        });
    } catch (error) {
      tab.webContents.off('dom-ready', onDomReady);
      finishReady();
      throw error;
    }

    tab.pendingLoad = loadTask;
    tab.initialReady = readyPromise;
    return readyPromise;
  }

  createEmbeddedTab(options: BrowserCreateOptions, visible: boolean): TabState {
    const mainWindow = this.deps.getMainWindow();
    if (mainWindow === null) throw new Error(`parent window ${MAIN_WINDOW_LABEL} not found`);
    const browserSession = this.deps.sessions.prepareSession(
      options.profileDir,
      'embedded browser-content webview',
      options.ephemeral === true,
    );
    let view: WebContentsView;
    try {
      view = new WebContentsView({
        webPreferences: buildBrowserWebPreferences(browserSession, this.deps.preloadPath),
      });
    } catch (error) {
      throw new Error(`failed to create embedded browser-content webview: ${messageOf(error)}`);
    }
    this.deps.registerWebview(
      view.webContents,
      BROWSER_CONTENT_LABEL,
      MAIN_WINDOW_LABEL,
      options.initializationScript,
    );
    try {
      view.setBackgroundColor('#ffffff');
      mainWindow.contentView.addChildView(view);
      this.deps.occlusion.applyInitialBoundsToView(view, mainWindow);
      view.setVisible(visible);
    } catch (error) {
      this.disposeFailedEmbeddedView(view);
      throw new Error(`failed to initialize embedded browser-content webview visibility: ${messageOf(error)}`);
    }

    if (this.deps.platform === 'darwin') {
      try {
        this.deps.occlusion.ensureMacOcclusionHost(mainWindow);
      } catch (error) {
        this.disposeFailedEmbeddedView(view);
        throw new Error(`failed to install browser-content native occlusion host: ${messageOf(error)}`);
      }
    }

    const tabId = this.deps.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'embedded',
      view,
      window: null,
      webContents: view.webContents,
      cdp: this.deps.createCdpSession(view.webContents),
      occlusionCssKey: null,
      visualOcclusionApplied: false,
      pendingLoad: null,
      url: options.url,
      title: options.title,
    };

    this.deps.agentGuard.attachContents(view.webContents);
    this.deps.contentsGuard.installContentsGuards(view.webContents, browserSession, tab);
    view.webContents.on('did-navigate', () => {
      if (
        this.deps.platform !== 'darwin' ||
        this.deps.getActiveTabId() !== tab.id ||
        !this.deps.occlusion.hasVisualOcclusions()
      ) {
        return;
      }
      void this.deps.occlusion.applyEarlyVisualOcclusion(tab).catch((error: unknown) => {
        this.deps.log(`[browser] failed to apply early commit occlusion: ${messageOf(error)}`);
      });
    });
    view.webContents.on('dom-ready', () => {
      if (
        this.deps.platform !== 'darwin' ||
        this.deps.getActiveTabId() !== tab.id ||
        !this.deps.occlusion.hasVisualOcclusions()
      ) {
        return;
      }
      void this.deps.occlusion.applyEarlyVisualOcclusion(tab).catch((error: unknown) => {
        this.deps.log(`[browser] failed to apply dom-ready occlusion: ${messageOf(error)}`);
      });
    });
    view.webContents.on('did-finish-load', () => {
      if (!view.webContents.isDestroyed()) {
        tab.url = view.webContents.getURL() || tab.url;
        tab.title = view.webContents.getTitle() || tab.title;
      }
      if (this.deps.getActiveTabId() !== tab.id || !this.deps.occlusion.hasVisualOcclusions()) return;
      void this.deps.occlusion.applyVisualOcclusions(tab).catch((error: unknown) => {
        this.deps.log(`[browser] failed to reapply browser-content occlusions: ${messageOf(error)}`);
      });
    });
    view.webContents.once('destroyed', () => {
      this.handleTabDestroyed(tab, true);
    });
    void this.startTabLoad(tab, options.url, 'failed to load browser-content url');
    this.deps.log(
      `[browser] created ${SURFACE_HOST_EMBEDDED} content host label=${BROWSER_CONTENT_LABEL} tab=${tabId} url=${options.url} profile=${options.profileDir}`,
    );
    return tab;
  }

  createDetachedTab(options: BrowserCreateOptions, showFocused: boolean, show = true): TabState {
    return this.createWindowTab('detached', options, showFocused, show);
  }

  createHeadlessTab(options: BrowserCreateOptions): TabState {
    return this.createWindowTab('headless', options, false, false);
  }

  disposeTab(tab: TabState): void {
    tab.cdp.detach();
    this.deps.tabs.delete(tab.id);
    if (this.deps.getActiveTabId() === tab.id) {
      this.deps.setActiveTabId(null);
    }
    this.deps.unregisterWebview(tab.webContents, 'window-closed');
    if (tab.window !== null) {
      try {
        if (!tab.window.isDestroyed()) tab.window.close();
      } catch (error) {
        throw new Error(`failed to close browser-content: ${messageOf(error)}`);
      }
      return;
    }
    if (tab.view !== null) {
      try {
        this.deps.getMainWindow()?.contentView.removeChildView(tab.view);
      } catch (error) {
        this.deps.log(`[browser] failed to remove browser-content view: ${messageOf(error)}`);
      }
      try {
        if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
      } catch (error) {
        throw new Error(`failed to close browser-content: ${messageOf(error)}`);
      }
    }
  }

  hideTabVisual(tab: TabState): void {
    if (tab.mode === 'headless' || !isTabAlive(tab)) return;
    if (tab.view !== null) {
      tab.view.setVisible(false);
    } else if (tab.window !== null) {
      tab.window.hide();
    }
  }

  private createWindowTab(
    mode: 'detached' | 'headless',
    options: BrowserCreateOptions,
    showFocused: boolean,
    show: boolean,
  ): TabState {
    const isHeadless = mode === 'headless';
    const contextLabel = isHeadless ? 'headless browser-content window' : 'detached browser-content window';
    const browserSession = this.deps.sessions.prepareSession(
      options.profileDir,
      contextLabel,
      options.ephemeral === true,
    );
    let window: BrowserWindow;
    try {
      window = new BrowserWindow({
        title: options.title,
        // dstu-browser window.rs:523 `inner_size`：客户区尺寸。
        useContentSize: true,
        width: options.width,
        height: options.height,
        ...(isHeadless ? {} : { resizable: true }),
        show: false,
        webPreferences: buildBrowserWebPreferences(
          browserSession,
          this.deps.preloadPath,
          isHeadless ? { offscreen: true } : undefined,
        ),
      });
    } catch (error) {
      throw new Error(`failed to create ${contextLabel}: ${messageOf(error)}`);
    }

    this.deps.registerWebview(
      window.webContents,
      BROWSER_CONTENT_LABEL,
      isHeadless ? this.deps.eventWindowLabel() : BROWSER_CONTENT_LABEL,
      options.initializationScript,
    );

    const tabId = this.deps.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode,
      view: null,
      window,
      webContents: window.webContents,
      cdp: this.deps.createCdpSession(window.webContents),
      pendingLoad: null,
      url: options.url,
      title: options.title,
    };

    this.deps.agentGuard.attachContents(window.webContents);
    this.deps.contentsGuard.installContentsGuards(window.webContents, browserSession, tab);
    window.webContents.on('did-finish-load', () => {
      if (!window.webContents.isDestroyed()) {
        tab.url = window.webContents.getURL() || tab.url;
        tab.title = window.webContents.getTitle() || tab.title;
      }
    });
    window.webContents.once('destroyed', () => {
      this.handleTabDestroyed(tab, false);
    });
    if (!isHeadless && show) {
      if (showFocused) window.show();
      else window.showInactive();
      this.deps.setContentVisible(true);
    }
    void this.startTabLoad(
      tab,
      options.url,
      isHeadless ? 'failed to load headless browser-content url' : 'failed to load browser-content url',
    );
    this.deps.log(
      `[browser] created ${isHeadless ? 'headless' : SURFACE_HOST_DETACHED} content host label=${BROWSER_CONTENT_LABEL} tab=${tabId} url=${options.url} profile=${options.profileDir}`,
    );
    return tab;
  }

  private handleTabDestroyed(tab: TabState, resetOcclusionWhenEmpty: boolean): void {
    tab.cdp.detach();
    this.deps.tabs.delete(tab.id);
    this.deps.unregisterWebview(tab.webContents, 'window-closed');
    if (this.deps.getActiveTabId() === tab.id) {
      this.deps.setActiveTabId(this.deps.tabs.keys().next().value ?? null);
    }
    if (resetOcclusionWhenEmpty && this.deps.tabs.size === 0) {
      this.deps.onAllTabsDestroyed();
    }
  }

  private disposeFailedEmbeddedView(view: WebContentsView): void {
    this.deps.unregisterWebview(view.webContents, 'window-closed');
    if (this.deps.tabs.size === 0) {
      this.deps.occlusion.cleanupOcclusionHost();
    }
    try {
      this.deps.getMainWindow()?.contentView.removeChildView(view);
    } catch (error) {
      this.deps.log(`[browser] failed to clean up unacknowledged content host: ${messageOf(error)}`);
    }
    try {
      view.webContents.close();
    } catch (error) {
      this.deps.log(`[browser] failed to clean up unacknowledged content host: ${messageOf(error)}`);
    }
  }
}

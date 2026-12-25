/**
 * Per-WebContents security & UX guards for the browser surface:
 * - Native Chrome UA & WebRTC non-proxied UDP hardening
 * - `will-prevent-unload`, `render-process-gone` teardown, and `unresponsive` forwarding
 * - Localized native learning context-menu with subframe-aware lossless formula selection snapshot
 * - Dual-mode `window.open` (DNS-prechecked managed tabs + `preserve_opener` OAuth popup adoption)
 */
import {
  Menu,
  type BrowserWindow,
  type HandlerDetails,
  type Session,
  type WebContents,
} from 'electron';
import type { AgentNavigationGuard } from '../browser-agent-guard.ts';
import type { BrowserCdpSession } from '../browser-cdp.ts';
import { describeUrl } from '../web-security.ts';
import { messageOf } from './bridge-protocol.ts';
import { classifyWindowOpenMode, isHttpOrHttpsUrl } from './browser-policy.ts';
import {
  BROWSER_CONTENT_LABEL,
  CONTEXT_MENU_LEARNING_ACTION_EVENT,
  TAB_OPENED_EVENT,
  type BrowserLearningAction,
  type BrowserTabInfo,
} from './protocol-types.ts';
import {
  buildSelectionContextScript,
  buildSelectionLearningActionPayload,
  parseSelectionContextSnapshot,
  type SelectionContextSnapshot,
} from './selection-context-script.ts';
import type { BrowserSessionManager } from './session-manager.ts';
import {
  buildBrowserWebPreferences,
  isTabAlive,
  type BrowserSurfaceOptions,
  type TabState,
} from './tab-types.ts';
import { resolveContextMenuLabels } from './text-fragment.ts';

const MAX_POPUP_TABS_PER_SESSION = 4;
const POPUP_ALLOWANCE_TTL_MS = 5_000;
const CONTEXT_MENU_SNAPSHOT_TIMEOUT_MS = 250;

export interface BrowserContentsGuardDeps {
  preloadPath: string;
  getMainWindow(): BrowserWindow | null;
  registerWebview: BrowserSurfaceOptions['registerWebview'];
  unregisterWebview: BrowserSurfaceOptions['unregisterWebview'];
  agentGuard: AgentNavigationGuard;
  sessions: BrowserSessionManager;
  tabs: Map<string, TabState>;
  getActiveTabId(): string | null;
  setActiveTabId(id: string | null): void;
  nextTabId(): string;
  createCdpSession(contents: WebContents, tabId?: string): BrowserCdpSession;
  isHeadless(): boolean;
  hasContentWindow(): boolean;
  getSessionGeneration(): number;
  getInitializationScript(): string;
  eventWindowLabel(): string;
  openNewTab(options: { url?: string; active?: boolean }): Promise<BrowserTabInfo>;
  syncActiveTabPresentation(tab: TabState, focus: boolean): Promise<void>;
  onAllTabsClosed(): void;
  emitNativeEvent?: BrowserSurfaceOptions['emitNativeEvent'];
  getLocale?: BrowserSurfaceOptions['getLocale'];
  log(message: string): void;
}

export class BrowserContentsGuard {
  private readonly deps: BrowserContentsGuardDeps;
  private pendingPopupAllowanceCount = 0;

  constructor(deps: BrowserContentsGuardDeps) {
    this.deps = deps;
  }

  emitNavigationBlocked(url: string, reason: string): void {
    this.deps.emitNativeEvent?.(this.deps.eventWindowLabel(), 'dstu-browser://navigation-blocked', {
      url,
      reason,
    });
  }

  /**
   * 在 `app.on('web-contents-created')` 同步阶段预注册即将被 `did-create-window` 接管的 `preserve_opener` 弹窗，
   * 确保其 Preload 同步发送 `IPC_CHANNEL_INIT` 时不会因晚注册报 `unknown webContents`。
   */
  preRegisterPopupContents(contents: WebContents): void {
    if (this.pendingPopupAllowanceCount <= 0) return;
    const contentsSession = (contents as { session?: Session }).session;
    if (contentsSession !== undefined && !this.deps.sessions.isManagedSession(contentsSession)) {
      return;
    }
    this.deps.registerWebview(
      contents,
      `${BROWSER_CONTENT_LABEL}-popup-pending-${contents.id}`,
      this.deps.eventWindowLabel(),
      this.deps.getInitializationScript(),
    );
  }

  /**
   * Controlled `window.open` / `target="_blank"` callback from `web-security.ts`.
   * Runs domain/private-network precheck before opening a managed tab and notifies listeners.
   */
  handleWindowOpen(source: WebContents, url: string): boolean {
    const owned = [...this.deps.tabs.values()].some((tab) => tab.webContents === source);
    if (!owned) return false;
    if (!isHttpOrHttpsUrl(url)) return false;
    const verdict = this.deps.agentGuard.precheck(url);
    if ('block' in verdict) {
      this.deps.log(`[browser] refused window.open tab for ${url}: ${verdict.block}`);
      this.emitNavigationBlocked(url, verdict.block);
      return false;
    }
    this.openManagedTabWithPrecheck(url);
    return true;
  }

  installContentsGuards(contents: WebContents, browserSession: Session, tab: TabState): void {
    this.deps.sessions.applyNativeChromeUserAgent(contents);
    if (typeof contents.setWebRTCIPHandlingPolicy === 'function') {
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    }
    contents.on('will-prevent-unload', (event) => {
      event.preventDefault();
      this.deps.log(
        `[browser] bypassed beforeunload prompt for ${contents.isDestroyed() ? '(destroyed)' : contents.getURL()}`,
      );
    });
    this.installRenderProcessGoneHandler(contents, tab);
    contents.on('unresponsive', () => {
      this.deps.log(`[browser] renderer unresponsive tab=${tab.id} url=${tab.url}`);
      this.deps.emitNativeEvent?.(this.deps.eventWindowLabel(), 'dstu-browser://unresponsive', {
        tabId: tab.id,
        url: tab.url,
      });
    });
    this.installContextMenuHandler(contents, tab);
    this.installWindowOpenHandler(contents, browserSession);
    contents.on('did-create-window', (childWindow, details) => {
      this.adoptOpenerPopupWindow(childWindow, browserSession, details.url, tab.id);
    });
  }

  private openManagedTabWithPrecheck(url: string): void {
    if (!isHttpOrHttpsUrl(url)) {
      this.deps.log(`[security] browser: blocked new window for ${describeUrl(url)}`);
      this.deps.log(`[browser] refused window.open tab for non-http(s) url ${url}`);
      return;
    }
    const syncVerdict = this.deps.agentGuard.precheck(url);
    if ('block' in syncVerdict) {
      this.deps.log(`[security] browser: blocked new window for ${describeUrl(url)}`);
      this.deps.log(`[browser] refused window.open tab for ${url}: ${syncVerdict.block}`);
      this.emitNavigationBlocked(url, syncVerdict.block);
      return;
    }
    const capturedGeneration = this.deps.getSessionGeneration();
    const launch = async (): Promise<void> => {
      if ('resolve' in syncVerdict) {
        const dnsBlock = await this.deps.agentGuard.check(url);
        if (dnsBlock !== null) {
          this.deps.log(`[browser] refused window.open tab after DNS precheck for ${url}: ${dnsBlock}`);
          this.emitNavigationBlocked(url, dnsBlock);
          return;
        }
      }
      if (capturedGeneration !== this.deps.getSessionGeneration() || !this.deps.hasContentWindow()) {
        this.deps.log(
          `[browser] dropped stale window.open tab for ${url} (session generation ${capturedGeneration} != ${this.deps.getSessionGeneration()})`,
        );
        return;
      }
      const created = await this.deps.openNewTab({ url, active: true });
      this.deps.emitNativeEvent?.(this.deps.eventWindowLabel(), TAB_OPENED_EVENT, {
        tabId: created.tabId,
        url: created.url,
        title: created.title,
        active: created.active,
        mode: 'managed_tab',
        hasOpener: false,
      });
    };
    void launch().catch((error: unknown) => {
      this.deps.log(`[browser] failed to open managed tab for ${url}: ${messageOf(error)}`);
    });
  }

  private countActivePopupTabs(): number {
    let count = 0;
    for (const candidate of this.deps.tabs.values()) {
      if (candidate.hasOpener && isTabAlive(candidate)) {
        count += 1;
      }
    }
    return count;
  }

  private adoptOpenerPopupWindow(
    childWindow: BrowserWindow,
    browserSession: Session,
    initialUrl: string,
    openerTabId: string,
  ): TabState | null {
    this.pendingPopupAllowanceCount = Math.max(0, this.pendingPopupAllowanceCount - 1);
    if (this.countActivePopupTabs() >= MAX_POPUP_TABS_PER_SESSION) {
      this.deps.log(
        `[security] browser: closed popup exceeding max per-session popup limit (${MAX_POPUP_TABS_PER_SESSION}) from opener=${openerTabId}`,
      );
      try {
        if (!childWindow.isDestroyed()) childWindow.destroy();
      } catch (destroyErr) {
        this.deps.log(`[browser] failed to destroy excess popup window: ${messageOf(destroyErr)}`);
      }
      return null;
    }
    const openerTab = this.deps.tabs.get(openerTabId);
    const tabId = this.deps.nextTabId();
    const tab: TabState = {
      id: tabId,
      mode: 'detached',
      view: null,
      window: childWindow,
      webContents: childWindow.webContents,
      cdp: this.deps.createCdpSession(childWindow.webContents, tabId),
      hasOpener: true,
      openerTabId,
      url: initialUrl,
      title: childWindow.getTitle() || '',
    };

    this.deps.registerWebview(
      childWindow.webContents,
      `${BROWSER_CONTENT_LABEL}-popup-${tab.id}`,
      this.deps.eventWindowLabel(),
      this.deps.getInitializationScript(),
    );
    this.deps.tabs.set(tab.id, tab);
    this.deps.setActiveTabId(tab.id);
    this.deps.agentGuard.attachContents(childWindow.webContents);
    if (typeof childWindow.webContents.id === 'number') {
      this.deps.agentGuard.inheritCommittedOrigin?.(
        childWindow.webContents.id,
        openerTab?.webContents.id ?? null,
        openerTab?.url ?? null,
      );
    }
    this.installContentsGuards(childWindow.webContents, browserSession, tab);

    childWindow.webContents.on('did-navigate', (_event, navUrl) => {
      if (typeof navUrl === 'string' && navUrl !== '') {
        tab.url = navUrl;
      }
    });
    childWindow.webContents.on('did-navigate-in-page', (_event, navUrl) => {
      if (typeof navUrl === 'string' && navUrl !== '') {
        tab.url = navUrl;
      }
    });
    childWindow.webContents.on('did-finish-load', () => {
      if (!childWindow.webContents.isDestroyed()) {
        tab.url = childWindow.webContents.getURL() || tab.url;
        tab.title = childWindow.webContents.getTitle() || tab.title;
      }
    });
    childWindow.webContents.once('destroyed', () => {
      tab.cdp.detach();
      this.deps.tabs.delete(tab.id);
      this.deps.unregisterWebview(childWindow.webContents, 'window-closed');
      if (this.deps.getActiveTabId() === tab.id) {
        const opener = tab.openerTabId ? this.deps.tabs.get(tab.openerTabId) : undefined;
        const fallback =
          opener !== undefined && isTabAlive(opener)
            ? opener
            : [...this.deps.tabs.values()].find((candidate) => isTabAlive(candidate));
        this.deps.setActiveTabId(fallback?.id ?? null);
        if (fallback !== undefined) {
          void this.deps.syncActiveTabPresentation(fallback, true).catch((error: unknown) => {
            this.deps.log(
              `[browser] failed to restore opener presentation after popup close: ${messageOf(error)}`,
            );
          });
        }
      }
    });

    this.deps.emitNativeEvent?.(this.deps.eventWindowLabel(), TAB_OPENED_EVENT, {
      tabId: tab.id,
      url: tab.url,
      title: tab.title,
      active: true,
      mode: 'preserve_opener',
      hasOpener: true,
    });
    this.deps.log(
      `[browser] adopted preserve-opener popup window tab=${tab.id} opener=${openerTabId} url=${initialUrl}`,
    );
    return tab;
  }

  private installRenderProcessGoneHandler(contents: WebContents, tab: TabState): void {
    contents.on('render-process-gone', (_event, details) => {
      const reason = typeof details?.reason === 'string' ? details.reason : 'crashed';
      const exitCode = typeof details?.exitCode === 'number' ? details.exitCode : -1;
      this.deps.log(`[browser] render-process-gone tab=${tab.id} reason=${reason} exitCode=${exitCode}`);
      const wasActive = this.deps.getActiveTabId() === tab.id;
      tab.cdp.detach();
      this.deps.tabs.delete(tab.id);
      this.deps.unregisterWebview(contents, 'window-closed');
      if (tab.view !== null) {
        try {
          this.deps.getMainWindow()?.contentView.removeChildView(tab.view);
        } catch (error) {
          this.deps.log(`[browser] failed to remove crashed browser-content view: ${messageOf(error)}`);
        }
        try {
          if (!tab.view.webContents.isDestroyed()) tab.view.webContents.close();
        } catch (closeErr) {
          this.deps.log(`[browser] failed to close crashed view webContents: ${messageOf(closeErr)}`);
        }
      } else if (tab.window !== null) {
        try {
          if (!tab.window.isDestroyed()) tab.window.close();
        } catch (closeErr) {
          this.deps.log(`[browser] failed to close crashed tab window: ${messageOf(closeErr)}`);
        }
      }
      if (wasActive) {
        const fallback = [...this.deps.tabs.values()].find((candidate) => isTabAlive(candidate));
        this.deps.setActiveTabId(fallback?.id ?? null);
        if (fallback !== undefined) {
          void this.deps.syncActiveTabPresentation(fallback, false).catch((error: unknown) => {
            this.deps.log(`[browser] failed to restore fallback tab after crash: ${messageOf(error)}`);
          });
        }
      }
      if (this.deps.tabs.size === 0) {
        this.deps.onAllTabsClosed();
      }
      this.deps.emitNativeEvent?.(this.deps.eventWindowLabel(), 'dstu-browser://render-process-gone', {
        tabId: tab.id,
        url: tab.url,
        reason,
        exitCode,
      });
    });
  }

  private installContextMenuHandler(contents: WebContents, tab: TabState): void {
    contents.on('context-menu', (_event, params) => {
      const selectionText = typeof params.selectionText === 'string' ? params.selectionText.trim() : '';
      if (selectionText === '') return;
      const pageUrl = contents.isDestroyed() ? tab.url : (contents.getURL() || tab.url);
      const pageTitle = contents.isDestroyed() ? tab.title : (contents.getTitle() || tab.title);

      let selectionSnapshot: SelectionContextSnapshot | null = null;
      let snapshotSettled = contents.isDestroyed();
      const scriptSource = buildSelectionContextScript();
      const targetFrame = (
        params as { frame?: { executeJavaScript?: (code: string) => Promise<unknown> } }
      ).frame;

      const inspectSelection = async (): Promise<SelectionContextSnapshot | null> => {
        if (contents.isDestroyed()) return null;
        if (targetFrame && typeof targetFrame.executeJavaScript === 'function') {
          try {
            const frameRaw = await targetFrame.executeJavaScript(scriptSource);
            const parsedFrame = parseSelectionContextSnapshot(frameRaw);
            if (parsedFrame !== null) return parsedFrame;
          } catch (frameErr) {
            this.deps.log(`[browser] context-menu subframe selection fallback: ${messageOf(frameErr)}`);
          }
        }
        const mainRaw: unknown = await contents.executeJavaScript(scriptSource);
        return parseSelectionContextSnapshot(mainRaw);
      };

      const selectionPromise: Promise<SelectionContextSnapshot | null> = !contents.isDestroyed()
        ? inspectSelection()
            .then((parsed) => {
              selectionSnapshot = parsed;
              snapshotSettled = true;
              return selectionSnapshot;
            })
            .catch((error: unknown) => {
              snapshotSettled = true;
              this.deps.log(`[browser] context-menu selection inspection fallback: ${messageOf(error)}`);
              return null;
            })
        : Promise.resolve(null);

      const dispatchPayload = (action: BrowserLearningAction, snap: SelectionContextSnapshot | null) => {
        const payload = buildSelectionLearningActionPayload(action, selectionText, pageUrl, pageTitle, snap);
        this.deps.emitNativeEvent?.(
          this.deps.eventWindowLabel(),
          CONTEXT_MENU_LEARNING_ACTION_EVENT,
          payload as unknown as Record<string, unknown>,
        );
      };

      const emitLearningAction = (action: BrowserLearningAction) => {
        if (snapshotSettled) {
          dispatchPayload(action, selectionSnapshot);
          return;
        }
        let timer: ReturnType<typeof setTimeout> | null = null;
        const timeout = new Promise<SelectionContextSnapshot | null>((resolve) => {
          timer = setTimeout(() => resolve(null), CONTEXT_MENU_SNAPSHOT_TIMEOUT_MS);
        });
        void Promise.race([selectionPromise, timeout])
          .then((snap) => {
            dispatchPayload(action, snap);
          })
          .finally(() => {
            if (timer !== null) clearTimeout(timer);
          });
      };

      const rawLocale = this.deps.getLocale?.() ?? 'zh-CN';
      const labels = resolveContextMenuLabels(rawLocale);
      const menu = Menu.buildFromTemplate([
        { label: labels.askAi, click: () => emitLearningAction('ask_ai') },
        { label: labels.saveToNote, click: () => emitLearningAction('save_to_note') },
        { label: labels.createFlashcard, click: () => emitLearningAction('create_flashcard') },
        { type: 'separator' },
        { role: 'copy', label: labels.copy },
      ]);
      const ownerWindow = tab.window ?? this.deps.getMainWindow() ?? undefined;
      menu.popup(ownerWindow ? { window: ownerWindow } : undefined);
    });
  }

  private installWindowOpenHandler(contents: WebContents, browserSession: Session): void {
    contents.setWindowOpenHandler((details: HandlerDetails) => {
      const mode = classifyWindowOpenMode({
        url: details.url,
        disposition: details.disposition,
        frameName: details.frameName,
        features: details.features,
        postBody: details.postBody,
      });
      if (mode === 'preserve_opener') {
        if (this.countActivePopupTabs() + this.pendingPopupAllowanceCount >= MAX_POPUP_TABS_PER_SESSION) {
          this.deps.log(
            `[security] browser: denied popup exceeding max per-session popup limit (${MAX_POPUP_TABS_PER_SESSION}) for ${describeUrl(details.url)}`,
          );
          return { action: 'deny' };
        }
        const trimmedUrl = details.url.trim();
        const isBlankPopup = trimmedUrl === '' || trimmedUrl.toLowerCase() === 'about:blank';
        if (!isBlankPopup) {
          if (!isHttpOrHttpsUrl(trimmedUrl)) {
            this.deps.log(`[security] browser: blocked new window for ${describeUrl(trimmedUrl)}`);
            this.deps.log(`[browser] blocked preserve-opener popup for non-http(s) url ${trimmedUrl}`);
            return { action: 'deny' };
          }
          const syncVerdict = this.deps.agentGuard.precheck(trimmedUrl);
          if ('block' in syncVerdict) {
            this.deps.log(`[security] browser: blocked new window for ${describeUrl(trimmedUrl)}`);
            this.deps.log(`[browser] blocked preserve-opener popup for ${trimmedUrl}: ${syncVerdict.block}`);
            this.emitNavigationBlocked(trimmedUrl, syncVerdict.block);
            return { action: 'deny' };
          }
        }
        this.pendingPopupAllowanceCount += 1;
        const stalePopupTimer = setTimeout(() => {
          this.pendingPopupAllowanceCount = Math.max(0, this.pendingPopupAllowanceCount - 1);
        }, POPUP_ALLOWANCE_TTL_MS);
        stalePopupTimer.unref?.();
        const parentWindow = this.deps.getMainWindow();
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            ...(parentWindow !== null ? { parent: parentWindow } : {}),
            show: !this.deps.isHeadless(),
            width: 520,
            height: 680,
            autoHideMenuBar: true,
            webPreferences: buildBrowserWebPreferences(browserSession, this.deps.preloadPath),
          },
        };
      }
      this.openManagedTabWithPrecheck(details.url);
      return { action: 'deny' };
    });
  }
}

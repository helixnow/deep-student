/**
 * Shared Electron runtime types and small window/tab helpers for `BrowserContentSurface` collaborators.
 */
import {
  screen,
  type BrowserWindow,
  type Session,
  type WebContents,
  type WebContentsView,
  type WebPreferences,
} from 'electron';
import type { AgentNavigationGuard } from '../browser-agent-guard.ts';
import type { BrowserCdpSession } from '../browser-cdp.ts';
import type { BrowserTabInfo } from './protocol-types.ts';
import type { ShellPlatform } from '../tauri-config.ts';

export interface BrowserSurfaceOptions {
  platform: ShellPlatform;
  preloadPath: string;
  getMainWindow(): BrowserWindow | null;
  registerWebview(
    contents: WebContents,
    label: string,
    windowLabel: string,
    initializationScript: string,
  ): void;
  unregisterWebview(contents: WebContents, reason: 'window-closed' | 'reloaded'): void;
  /** 页面建的应用窗口是否占用了该 label。 */
  appWindowExists(label: string): boolean;
  /** Agent 控制时的私网防护；装在每个 browser-content 会话与 webContents 上。 */
  agentGuard: AgentNavigationGuard;
  /** 可选：发送 native 事件给 Host（如下载开始/完成）。 */
  emitNativeEvent?: (windowLabel: string, event: string, payload: Record<string, unknown>) => void;
  /** 可选：覆写宿主语言区域（默认读取 Electron `app.getLocale()`）。 */
  getLocale?(): string;
  log(message: string): void;
}

export type TabHostMode = 'embedded' | 'detached' | 'headless';

export interface TabState {
  readonly id: string;
  readonly mode: TabHostMode;
  readonly view: WebContentsView | null;
  readonly window: BrowserWindow | null;
  readonly webContents: WebContents;
  readonly cdp: BrowserCdpSession;
  readonly hasOpener?: boolean;
  readonly openerTabId?: string | null;
  occlusionCssKey?: string | null;
  visualOcclusionApplied?: boolean;
  initialReady?: Promise<void>;
  pendingLoad?: Promise<void> | null;
  url: string;
  title: string;
}

export function isTabAlive(tab: TabState): boolean {
  if (tab.window !== null && tab.window.isDestroyed()) return false;
  return !tab.webContents.isDestroyed();
}

export function tabInfoOf(tab: TabState, activeTabId: string | null): BrowserTabInfo {
  const destroyed = tab.webContents.isDestroyed();
  const url = destroyed ? tab.url : (tab.webContents.getURL() || tab.url);
  const title = destroyed ? tab.title : (tab.webContents.getTitle() || tab.title);
  return {
    tabId: tab.id,
    url,
    title,
    active: tab.id === activeTabId,
    isLoading: destroyed ? false : tab.webContents.isLoading(),
  };
}

export function windowScale(window: BrowserWindow): number {
  const factor = screen.getDisplayMatching(window.getBounds()).scaleFactor;
  return Number.isFinite(factor) && factor > 0 ? factor : 1;
}

/**
 * 统一的沙箱化 Chromium `webPreferences` 构造器，确保嵌入视图、独立窗口、无头窗口与 OAuth 子弹窗共享同一安全基线。
 */
export function buildBrowserWebPreferences(
  browserSession: Session,
  preloadPath: string,
  extra?: { offscreen?: boolean },
): WebPreferences {
  return {
    ...(extra?.offscreen === true ? { offscreen: true } : {}),
    session: browserSession,
    preload: preloadPath,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webSecurity: true,
  };
}

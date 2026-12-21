/**
 * 内置浏览器 Workbench 应用注册（BROWSER · B2b）
 *
 * instanceMode=single：一期全局 0..1 session（design §1.1）。
 * 不钉 DEFAULT_DOCK_PINNED；发现走 AppsPanel / Agent launch。
 * 默认提供 920×600 的 chrome + native page surface。
 */
import React from 'react';
import { AppIconImage } from '../../icons/appIcons';
import {
  BrowserApiError,
  browserMessages,
  getBrowserSessionState,
} from '@/features/browser';
import { contributeWorkbenchApp } from '../../core/appContributions';
import type { ActivationContext, ActivationResult } from '../../core/types';
import {
  BROWSER_FOCUS_ADDRESS_EVENT,
  type BrowserFocusAddressEventDetail,
} from './browserChromeEvents';
import { createBrowserAgentManifest } from './agentManifest';
import { ensureBrowserFallbackAnchorHandler } from './browserStudyActions';

export const BROWSER_APP_TYPE_ID = 'browser';
export { BROWSER_FOCUS_ADDRESS_EVENT };

function payloadUrl(payload: unknown): string | null {
  if (typeof payload === 'string' && payload.trim()) return payload.trim();
  if (payload && typeof payload === 'object') {
    const url = (payload as { url?: unknown }).url;
    if (typeof url === 'string' && url.trim()) return url.trim();
  }
  return null;
}

function payloadString(payload: unknown, key: string): string | null {
  if (payload && typeof payload === 'object') {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function payloadFiniteNumber(payload: unknown, key: string): number | undefined {
  if (payload && typeof payload === 'object') {
    const value = (payload as Record<string, unknown>)[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

function activationError(err: unknown): ActivationResult {
  const message = err instanceof Error ? err.message : String(err);
  return {
    handled: false,
    code: err instanceof BrowserApiError ? err.code : 'BROWSER_ACTION_FAILED',
    message,
    hint: message,
  };
}

/** onActivation：await navigate / focusAddress / takeOver / showContent 的真实结果 */
export async function handleBrowserActivation(ctx: ActivationContext): Promise<ActivationResult> {
  const api = getBrowserSessionState();
  // Generic Workbench browser actions must observe persistent USER_TAKEOVER handoff
  // on both reads (`extractContent`) and writes (`navigate`, `goBack`, `newTab`, etc.).
  if (
    Boolean(api.userTakeover || api.pendingHandoff) &&
    ctx.action !== 'takeOver' &&
    ctx.action !== 'showContent' &&
    ctx.action !== 'focusAddress'
  ) {
    const blockedMsg = browserMessages.userTakeoverBlocked();
    return {
      handled: false,
      code: 'USER_TAKEOVER',
      message: blockedMsg,
      hint: blockedMsg,
    };
  }
  if (
    (ctx.action === 'goBack' && !api.canGoBack) ||
    (ctx.action === 'goForward' && !api.canGoForward) ||
    (!api.sessionId && ['goBack', 'goForward', 'reload', 'switchTab', 'closeTab'].includes(ctx.action))
  ) {
    return { handled: false, code: 'ACTION_UNAVAILABLE', message: browserMessages.operationFailed() };
  }
  try {
    switch (ctx.action) {
      case 'navigate': {
        const url = payloadUrl(ctx.payload);
        if (!url) {
          return {
            handled: false,
            code: 'INVALID_ARGS',
            message: 'browser navigate 缺少 url',
          };
        }
        // Agent app_command：不打 user_takeover 闩锁，同时必须保留来源供 Rust 私网硬拦。
        await api.navigate(url, { forceUserControl: false, fromAgent: true });
        return { handled: true, acknowledged: true };
      }
      case 'goBack':
        await api.back();
        return { handled: true, acknowledged: true };
      case 'goForward':
        await api.forward();
        return { handled: true, acknowledged: true };
      case 'reload':
        await api.reload();
        return { handled: true, acknowledged: true };
      case 'focusAddress': {
        if (typeof window === 'undefined') {
          return { handled: false, code: 'WINDOW_UNAVAILABLE' };
        }
        const focused = await new Promise<boolean>((resolve) => {
          let settled = false;
          const finish = (value: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timeout);
            resolve(value);
          };
          const timeout = window.setTimeout(() => finish(false), 500);
          const detail: BrowserFocusAddressEventDetail = {
            windowId: ctx.windowId,
            acknowledge: finish,
          };
          window.dispatchEvent(new CustomEvent(BROWSER_FOCUS_ADDRESS_EVENT, { detail }));
        });
        return focused
          ? { handled: true, acknowledged: true }
          : {
              handled: false,
              code: 'ACTION_UNAVAILABLE',
              message: '浏览器地址栏未挂载或无法获得焦点',
            };
      }
      case 'takeOver':
        await api.takeOver();
        return { handled: true, acknowledged: true };
      case 'showContent': {
        const shown = await api.showContent();
        return shown
          ? { handled: true, acknowledged: true }
          : {
              handled: false,
              code: 'CONTENT_WINDOW_NOT_FOUND',
              message: '浏览器页面窗口不存在',
            };
      }
      case 'hideContent':
        await api.hideContent();
        return { handled: true, acknowledged: true };
      case 'newTab': {
        const url = payloadUrl(ctx.payload) ?? undefined;
        if (!api.sessionId && (!url || url === 'about:blank')) {
          return { handled: false, code: 'ACTION_UNAVAILABLE', message: browserMessages.operationFailed() };
        }
        await api.createTab(url, { fromAgent: true });
        return { handled: true, acknowledged: true };
      }
      case 'switchTab': {
        const tabId = payloadString(ctx.payload, 'tabId');
        if (!tabId) {
          return {
            handled: false,
            code: 'INVALID_ARGS',
            message: 'browser switchTab 缺少 tabId',
          };
        }
        await api.switchTab(tabId);
        return { handled: true, acknowledged: true };
      }
      case 'closeTab': {
        const tabId = payloadString(ctx.payload, 'tabId');
        if (!tabId) {
          return {
            handled: false,
            code: 'INVALID_ARGS',
            message: 'browser closeTab 缺少 tabId',
          };
        }
        await api.closeTab(tabId);
        return { handled: true, acknowledged: true };
      }
      case 'extractContent': {
        const maxChars = payloadFiniteNumber(ctx.payload, 'maxChars');
        const startIndex = payloadFiniteNumber(ctx.payload, 'startIndex');
        const extracted = await api.extractCurrentPage({
          ...(maxChars != null ? { maxChars } : {}),
          ...(startIndex != null ? { startIndex } : {}),
        });
        return {
          handled: true,
          acknowledged: true,
          message: extracted.markdown,
        };
      }
      default:
        return {
          handled: false,
          code: 'UNKNOWN_ACTION',
          message: `未知 browser action: ${ctx.action}`,
        };
    }
  } catch (err) {
    console.warn(`[workbench:browser] ${ctx.action} failed:`, err);
    return activationError(err);
  }
}

/** Native content is closed after the shell's closing animation unmounts. */
async function canCloseBrowser(_instanceKey: string | null): Promise<boolean> {
  return true;
}

let registered = false;

/** 幂等注册内置浏览器应用（不钉 Dock） */
export function registerBrowserApp(): void {
  if (registered) return;
  registered = true;

  ensureBrowserFallbackAnchorHandler();

  contributeWorkbenchApp({
    typeId: BROWSER_APP_TYPE_ID,
    nameKey: 'workbench:apps.browser',
    icon: <AppIconImage typeId="browser" className="h-8 w-8" />,
    instanceMode: 'single',
    memoryWeight: 2,
    keepAliveWhenOccluded: true,
    defaultFrame: { w: 920, h: 600 },
    minSize: { w: 460, h: 420 },
    render: React.lazy(() => import('./BrowserAppWindow')),
    onActivation: handleBrowserActivation,
    agentManifest: createBrowserAgentManifest(handleBrowserActivation),
    canClose: canCloseBrowser,
  });
}

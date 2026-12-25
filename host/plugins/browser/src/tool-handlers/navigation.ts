// Navigation, session lifecycle, and tab-management browser tool handlers:
// `browser_open`, `browser_navigate`, `browser_back`, `browser_close`, `browser_tabs`.

import type { BrowserSessionState } from '../../../../../contracts/ipc/generated/L19-mcp-browser.ts';
import type { JsonValue } from '../command-result.ts';
import type { BrowserTabInfo } from '../remote-cdp-surface.ts';
import { boundSharedTitle, sanitizeSharedOrigin } from '../session.ts';
import {
  authorizedUserSharedTabs, errorText, exposedStateUrl, formatToolError, mapAnyError,
  optionalBoolean, optionalNonEmptyString, requireServiceMethod, requireUrl, snapshotArgs,
  type BrowserToolHandler, type BrowserToolHandlerContext, type BrowserToolHandlerInvocation,
  type BrowserToolService,
} from './context.ts';

function formatExposedTab(
  tab: BrowserTabInfo,
  isUserTab: boolean,
  fallbackOrigin: string | null,
): Record<string, JsonValue> {
  const origin = sanitizeSharedOrigin(tab.url) ?? (isUserTab ? fallbackOrigin : null);
  return {
    ...tab,
    url: isUserTab ? (origin ?? '') : tab.url,
    title: boundSharedTitle(tab.title),
    origin,
  } as unknown as Record<string, JsonValue>;
}

async function handleOpen(
  runtime: BrowserToolHandlerContext,
  { args, ctx }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const url = requireUrl(args);
  const newContext = optionalBoolean(args, 'new_context', false);
  const ephemeral = optionalBoolean(args, 'ephemeral', false) || newContext;
  const headless = optionalBoolean(args, 'headless', false);
  const service = runtime.service();
  if (newContext) {
    try { await service.closeSession(); }
    catch (error) { runtime.log('warn', `[BrowserToolExecutor] close before open failed: ${errorText(error)}`); }
  }
  const state = await service.openSession({
    url, displayName: null, chatSessionId: ctx.ids.sessionId, width: null, height: null,
    focused: !headless, reuseExisting: !newContext, fromAgent: true, headless,
    ...(ephemeral ? { ephemeral: true } : {}),
  });
  const exposedSession = state.sharedTab?.kind === 'user_tab' ? { ...state, url: exposedStateUrl(state) } : state;
  try {
    const snapshot = await runtime.takeSnapshot(service, state, snapshotArgs({}));
    return { ...snapshot, opened: true, session: exposedSession as unknown as JsonValue };
  } catch (error) {
    return {
      ok: true, opened: true, session: exposedSession as unknown as JsonValue,
      snapshot: null, bridge_warning: mapAnyError(error),
    };
  }
}

async function handleNavigate(
  runtime: BrowserToolHandlerContext,
  { args }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const rawAction = typeof args.action === 'string' ? args.action.trim().toLowerCase() : 'goto';
  if (!['goto', 'back', 'forward', 'reload'].includes(rawAction)) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'action 必须为 goto、back、forward 或 reload');
  }
  const { service, state: active } = runtime.requireActiveSession();
  let state: BrowserSessionState;
  if (rawAction === 'back') state = await service.back(active.id);
  else if (rawAction === 'forward') state = await requireServiceMethod(service, 'forward', '当前浏览器面不支持前进操作')(active.id);
  else if (rawAction === 'reload') state = await requireServiceMethod(service, 'reload', '当前浏览器面不支持刷新操作')(active.id);
  else state = await service.navigate(active.id, requireUrl(args), false, true);
  try {
    return await runtime.takeSnapshot(service, state, snapshotArgs({}));
  } catch (error) {
    return {
      ok: true, url: exposedStateUrl(state), title: state.title, session_id: state.id,
      snapshot: null, bridge_warning: mapAnyError(error),
    };
  }
}

async function handleClose(runtime: BrowserToolHandlerContext): Promise<Record<string, JsonValue>> {
  const service = runtime.service();
  const active = service.getActiveState();
  if (active !== null) runtime.clearLastSnapshotPage(active.id);
  await service.closeSession();
  return { ok: true, closed: true };
}

async function listTabsForUserSharedSession(
  runtime: BrowserToolHandlerContext,
  service: BrowserToolService,
  state: BrowserSessionState,
  initialGeneration?: number,
): Promise<Record<string, JsonValue>> {
  const sharedTab = state.sharedTab!;
  const authorizedMap = new Map(authorizedUserSharedTabs(state).map(item => [item.tabId, item]));
  if (authorizedMap.size === 0) authorizedMap.set(sharedTab.tabId, sharedTab);
  const live = typeof service.resolveLiveTab === 'function'
    ? await service.resolveLiveTab(state.id)
    : { tabId: sharedTab.tabId, url: state.url, title: state.title, tabs: [] };
  runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);

  const tabs = live.tabs.length > 0
    ? live.tabs
        .filter((tab) => {
          const grant = authorizedMap.get(tab.tabId);
          if (grant === undefined) return false;
          const tabOrigin = sanitizeSharedOrigin(tab.url);
          return tabOrigin !== null && tabOrigin === grant.origin;
        })
        .map((tab) => formatExposedTab(tab, true, authorizedMap.get(tab.tabId)!.origin))
    : [formatExposedTab({ tabId: live.tabId, url: live.url, title: live.title, active: true }, true, sharedTab.origin)];

  return { ok: true, action: 'tabs', tab_action: 'list', tabs, session_id: state.id };
}

async function handleTabs(
  runtime: BrowserToolHandlerContext,
  { args, initialGeneration }: BrowserToolHandlerInvocation,
): Promise<Record<string, JsonValue>> {
  const action = typeof args.action === 'string' ? args.action.trim().toLowerCase() : '';
  if (!['list', 'new', 'switch', 'close'].includes(action)) {
    throw formatToolError('BROWSER_INVALID_ARGS', 'action 必须为 list、new、switch 或 close');
  }
  const { service, state } = runtime.requireActiveSession();
  runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);

  if (action === 'list') {
    if (state.sharedTab?.kind === 'user_tab') {
      return listTabsForUserSharedSession(runtime, service, state, initialGeneration);
    }
    const tabs = await requireServiceMethod(service, 'listTabs', '当前浏览器面不支持标签页查询')(state.id);
    runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);
    const latest = service.getActiveState() ?? state;
    const authorized = new Map(authorizedUserSharedTabs(latest).map(item => [item.tabId, item]));
    const isUserTab = latest.sharedTab?.kind === 'user_tab';
    const visibleTabs = isUserTab ? tabs.filter(tab => authorized.has(tab.tabId)) : tabs;
    const sanitizedTabs = visibleTabs.map(tab => (
      formatExposedTab(tab, isUserTab, authorized.get(tab.tabId)?.origin ?? latest.sharedTab?.origin ?? null)
    ));
    return { ok: true, action: 'tabs', tab_action: 'list', tabs: sanitizedTabs, session_id: state.id };
  }

  if (action === 'new') {
    const tab = await requireServiceMethod(service, 'newTab', '当前浏览器面不支持新建标签页')(state.id, requireUrl(args), true);
    runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);
    runtime.clearLastSnapshotPage(state.id);
    return { ok: true, action: 'tabs', tab_action: 'new', tab: formatExposedTab(tab, false, null), session_id: state.id };
  }

  const tabId = optionalNonEmptyString(args, 'tab_id');
  if (tabId === null) throw formatToolError('BROWSER_INVALID_ARGS', 'switch/close 操作缺少 tab_id 参数');

  if (action === 'switch') {
    const tab = await requireServiceMethod(service, 'switchTab', '当前浏览器面不支持切换标签页')(state.id, tabId);
    runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);
    runtime.clearLastSnapshotPage(state.id);
    const latest = service.getActiveState() ?? state;
    const isUserTab = latest.sharedTab?.kind === 'user_tab';
    return {
      ok: true, action: 'tabs', tab_action: 'switch',
      tab: formatExposedTab(tab, isUserTab, latest.sharedTab?.origin ?? null),
      session_id: state.id,
    };
  }

  if (state.sharedTab?.kind === 'user_tab') {
    throw formatToolError('BROWSER_UNAUTHORIZED', '当前仅授权协作查看与操作该用户共享标签页，禁止由智能体关闭用户标签页');
  }
  const result = await requireServiceMethod(service, 'closeTab', '当前浏览器面不支持关闭标签页')(state.id, tabId);
  runtime.assertNotTakenOver(service, 'browser_tabs', initialGeneration);
  return { ok: true, action: 'tabs', tab_action: 'close', tab_id: tabId, result, session_id: state.id };
}

export const NAVIGATION_HANDLERS: Readonly<Record<string, BrowserToolHandler>> = {
  browser_open: handleOpen,
  browser_navigate: handleNavigate,
  browser_back: (runtime, inv) => handleNavigate(runtime, { ...inv, args: { action: 'back' } }),
  browser_close: handleClose,
  browser_tabs: handleTabs,
};

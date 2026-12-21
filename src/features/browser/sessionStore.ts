/**
 * Browser session zustand store（B2a）
 *
 * - 历史权威在 Rust；本 store 仅为 chrome 镜像
 * - navigate / back / forward / takeOver 均先 invoke，再以回执 hydrate
 * - forceUserControl 路径同步调 browser_take_over（ACR R1-05 ControlMode 闭环）
 * - 禁止本地权威改写 history 栈
 */
import { create } from 'zustand';

import { dispatchTypedEvent } from '@/events';
import * as browserApi from './browserApi';
import { BrowserApiError } from './browserApi';
import { browserMessages } from './browserMessages';
import {
  closeBrowserContentWindow,
  ensureBrowserContentWindow,
  hideBrowserContentWindow,
  showBrowserContentWindow,
} from './contentWindow';
import type {
  BrowserControlMode,
  BrowserExtractContentOptions,
  BrowserExtractedContent,
  BrowserHistoryEntry,
  BrowserLaunchPayload,
  BrowserPendingAnchorReveal,
  BrowserPendingHandoffInfo,
  BrowserRemoteInputEvent,
  BrowserResumeAgentControlResult,
  BrowserScreencastFrame,
  BrowserSessionSnapshot,
  BrowserSessionState,
  BrowserSurfaceHostMode,
  BrowserTabInfo,
  BrowserVideoState,
} from './types';

export const PENDING_HANDOFF_STORAGE_KEY = 'ds.browser.pendingHandoff.v1';
export const BROWSER_HANDBACK_RESUME_CHAT_EVENT = 'browser:handback-resume-chat';

export interface BrowserSessionStore extends BrowserSessionState {
  hydrateFromRust: (snapshot?: BrowserSessionSnapshot | unknown) => Promise<void>;
  applyLaunchPayload: (payload: unknown) => void;
  openSession: (url?: string, opts?: { fromAgent?: boolean }) => Promise<void>;
  closeSession: () => Promise<void>;
  /**
   * @param opts.forceUserControl 默认 true（地址栏/用户手势）；
   *   agent app_command 应传 false，避免误打 user_takeover 闩锁（R2-10）
   */
  navigate: (
    url: string,
    opts?: { forceUserControl?: boolean; fromAgent?: boolean },
  ) => Promise<void>;
  back: () => Promise<void>;
  forward: () => Promise<void>;
  reload: () => Promise<void>;
  /**
   * 停止（放弃）进行中的导航命令：作废在途回执并立即解除 chrome 忙碌态
   * （地址栏 ✕ 停止钮 / loading 期再导航的前置动作）。
   * 原生页面可能仍在加载，后续 browser:navigated 事件会继续收敛镜像；
   * 这里只保证 chrome 立即恢复可交互（对齐常规浏览器的停止语义）。
   */
  stopLoading: () => void;
  takeOver: () => Promise<void>;
  shareTab: (chatSessionId: string, revoke?: boolean) => Promise<BrowserSessionSnapshot>;
  resumeAgentControl: (chatSessionId?: string | null) => Promise<BrowserResumeAgentControlResult>;
  cancelHandback: (chatSessionId?: string | null) => Promise<BrowserResumeAgentControlResult>;
  dismissEndedHandoffNotice: () => void;
  setControlMode: (mode: BrowserControlMode) => void;
  setAddressDraft: (draft: string) => void;
  setLoading: (loading: boolean) => void;
  refreshTabs: () => Promise<void>;
  createTab: (url?: string, opts?: { fromAgent?: boolean }) => Promise<void>;
  switchTab: (tabId: string) => Promise<void>;
  closeTab: (tabId: string) => Promise<void>;
  sendRemoteInput: (event: BrowserRemoteInputEvent) => Promise<void>;
  reconnectRemote: () => Promise<void>;
  extractCurrentPage: (options?: BrowserExtractContentOptions) => Promise<BrowserExtractedContent>;
  promoteToInteractive: () => Promise<BrowserSurfaceHostMode | null>;
  setScreencastFrame: (frame: BrowserScreencastFrame | null) => void;
  showContent: () => Promise<boolean>;
  hideContent: () => Promise<void>;
  ensureContent: () => Promise<boolean>;
  clearError: () => void;
  dismissDownloadNotice: () => void;
  dismissLocalOriginPrompt: () => void;
  setActiveVideo: (video: BrowserVideoState | null) => void;
  setPendingAnchorReveal: (reveal: BrowserPendingAnchorReveal | null) => void;
  setCachedSurfaceSnapshotUrl: (dataUrl: string | null) => void;
  reset: () => void;
}

const EMPTY_HISTORY: BrowserHistoryEntry[] = [];
const EMPTY_TABS: BrowserTabInfo[] = [];

interface PendingNavigation {
  key: string;
  promise: Promise<void>;
}

let pendingNavigation: PendingNavigation | null = null;
let snapshotGeneration = 0;
let runningNavGeneration: number | null = null;
let tabCommandGeneration = 0;
let tabListGeneration = 0;
const CLOSED_SESSION_LIMIT = 512;
const closedSessionIds = new Set<string>();
const closedSessionOrder: string[] = [];

export function markBrowserSessionClosed(sessionId: string): void {
  if (!sessionId || closedSessionIds.has(sessionId)) return;
  closedSessionIds.add(sessionId);
  closedSessionOrder.push(sessionId);
  while (closedSessionOrder.length > CLOSED_SESSION_LIMIT) {
    const expired = closedSessionOrder.shift();
    if (expired) closedSessionIds.delete(expired);
  }
}

export function isBrowserSessionClosed(sessionId: string | null | undefined): boolean {
  return !!sessionId && closedSessionIds.has(sessionId);
}

export function hasPendingBrowserNavigation(): boolean {
  // Back/forward/reload also await takeOver. Its synchronous host event must
  // not invalidate the very command that requested it.
  return pendingNavigation !== null || runningNavGeneration === snapshotGeneration;
}

/** Reject stale command snapshots after a native policy callback rolls navigation back. */
export function invalidateBrowserNavigationSnapshot(): void {
  snapshotGeneration += 1;
  pendingNavigation = null;
}

export function nextBrowserSnapshotGeneration(): number {
  snapshotGeneration += 1;
  return snapshotGeneration;
}

export function getBrowserSnapshotGeneration(): number {
  return snapshotGeneration;
}

export function __resetClosedBrowserSessionsForTest(): void {
  snapshotGeneration = 0;
  runningNavGeneration = null;
  pendingNavigation = null;
  closedSessionIds.clear();
  closedSessionOrder.length = 0;
}

export function readPersistedPendingHandoff(): BrowserPendingHandoffInfo | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PENDING_HANDOFF_STORAGE_KEY);
    if (!raw) return null;
    return browserApi.parsePendingHandoffInfo(JSON.parse(raw));
  } catch {
    return null;
  }
}

export function writePersistedPendingHandoff(handoff: BrowserPendingHandoffInfo | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (handoff === null) {
      localStorage.removeItem(PENDING_HANDOFF_STORAGE_KEY);
      return;
    }
    localStorage.setItem(PENDING_HANDOFF_STORAGE_KEY, JSON.stringify(handoff));
  } catch {
    // Storage may be unavailable in restricted sandboxes; runtime memory stays authoritative.
  }
}

export const INITIAL_BROWSER_SESSION_STATE: BrowserSessionState = {
  sessionId: null,
  currentUrl: '',
  title: '',
  canGoBack: false,
  canGoForward: false,
  controlMode: 'user',
  loading: false,
  history: EMPTY_HISTORY,
  historyIndex: -1,
  agentAutomationSupported: false,
  error: null,
  contentVisible: false,
  addressDraft: '',
  inactiveAddressDrafts: new Map(),
  lastError: null,
  tabs: EMPTY_TABS,
  activeTabId: null,
  screencastFrame: null,
  userTakeover: false,
  takeoverReason: null,
  sharedTab: null,
  pendingHandoff: null,
  endedHandoffNotice: false,
  handbackBusy: false,
  remoteDisconnected: false,
  remoteDisconnectReason: null,
  pendingDownloadNotice: null,
  pendingLocalOriginPrompt: null,
  activeVideo: null,
  pendingAnchorReveal: null,
  cachedSurfaceSnapshotUrl: null,
};

function parseLaunchPayload(payload: unknown): BrowserLaunchPayload | null {
  if (!payload || typeof payload !== 'object') return null;
  return payload as BrowserLaunchPayload;
}

function navigationKey(url: string, forceUserControl: boolean, fromAgent: boolean): string {
  return `${forceUserControl ? 'user' : 'agent'}:${fromAgent}:${browserApi.normalizeNavigationInput(url)}`;
}

function applySnapshot(
  snapshot: BrowserSessionSnapshot,
  patch?: Partial<BrowserSessionState>,
): Partial<BrowserSessionStore> {
  const pendingHandoff = snapshot.pendingHandoff ?? null;
  if (pendingHandoff !== null) {
    writePersistedPendingHandoff(pendingHandoff);
  }
  const localizedError = snapshot.error
    ? browserApi.localizeBrowserGateMessage(snapshot.error)
    : null;
  return {
    sessionId: snapshot.sessionId,
    currentUrl: snapshot.currentUrl,
    title: snapshot.title,
    canGoBack: snapshot.canGoBack,
    canGoForward: snapshot.canGoForward,
    controlMode: snapshot.controlMode,
    loading: snapshot.loading,
    // 历史镜像：整表替换，不在前端 push/pop
    history: snapshot.history,
    historyIndex: snapshot.historyIndex,
    agentAutomationSupported: snapshot.agentAutomationSupported,
    error: localizedError,
    addressDraft: snapshot.currentUrl === 'about:blank' ? '' : snapshot.currentUrl,
    lastError: localizedError,
    userTakeover: snapshot.userTakeover ?? false,
    takeoverReason: snapshot.takeoverReason ?? null,
    ...(snapshot.activeTabId !== undefined ? { activeTabId: snapshot.activeTabId } : {}),
    sharedTab: snapshot.sharedTab ?? null,
    pendingHandoff,
    ...patch,
  };
}

function errorMessage(err: unknown): string {
  if (err instanceof BrowserApiError) return err.message;
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  return browserMessages.operationFailed();
}

async function runNav(
  set: (partial: Partial<BrowserSessionStore>) => void,
  get: () => BrowserSessionStore,
  action: () => Promise<BrowserSessionSnapshot>,
  opts?: { forceUserControl?: boolean },
): Promise<boolean> {
  if (get().loading) {
    throw new BrowserApiError('browser_navigate', browserMessages.busy(), 'BROWSER_BUSY');
  }
  const generation = ++snapshotGeneration;
  runningNavGeneration = generation;
  // 导航期间用户可能继续编辑地址：记录起飞时草稿，回执时若草稿已变则保留输入
  const draftAtStart = get().addressDraft;
  set({ loading: true, lastError: null, error: null });
  try {
    // ACR R1-05：用户导航硬打断 agent — 同步权威侧 take_over（打 user_takeover_at）
    if (opts?.forceUserControl) {
      try {
        await browserApi.takeOver();
      } catch {
        /* 无 session / 命令未就绪时仍继续导航，本地强制 user */
      }
    }
    // Stop/reset/close may run while takeOver is awaiting its RPC. Do not
    // dispatch the abandoned navigation (discarding its reply is too late).
    if (generation !== snapshotGeneration) return false;
    const snapshot = await action();
    if (generation !== snapshotGeneration) return false;
    snapshotGeneration += 1;
    if (isBrowserSessionClosed(snapshot.sessionId)) {
      set({ ...INITIAL_BROWSER_SESSION_STATE });
      return false;
    }
    const draftNow = get().addressDraft;
    const userEditedInFlight = draftNow !== draftAtStart;
    set(
      applySnapshot(snapshot, {
        // Rust owns the page lifecycle: command completion only means the
        // native WebView accepted the navigation. Keep snapshot.loading=true
        // until browser:navigated reports PageLoadEvent::Finished (or the
        // user explicitly stops/redirects), otherwise the stop control
        // disappears as soon as invoke returns.
        ...(userEditedInFlight ? { addressDraft: draftNow } : {}),
        ...(opts?.forceUserControl ? { controlMode: 'user' as const } : {}),
      }),
    );
    return true;
  } catch (err) {
    if (generation === snapshotGeneration) {
      const message = errorMessage(err);
      set({
        loading: false,
        lastError: message,
        error: message,
        ...(opts?.forceUserControl ? { controlMode: 'user' as const } : {}),
      });
    }
    throw err;
  } finally {
    if (runningNavGeneration === generation) runningNavGeneration = null;
  }
}

async function selectTab(
  set: (partial: Partial<BrowserSessionStore>) => void,
  get: () => BrowserSessionStore,
  active: BrowserTabInfo,
  tabs: BrowserTabInfo[],
): Promise<void> {
  const state = get();
  const drafts = new Map(state.inactiveAddressDrafts);
  for (const id of drafts.keys()) {
    if (!tabs.some((tab) => tab.tabId === id)) drafts.delete(id);
  }
  if (active.tabId === state.activeTabId) {
    set({ tabs, inactiveAddressDrafts: drafts });
    return;
  }
  if (state.activeTabId && state.addressDraft && state.addressDraft !== state.currentUrl &&
      tabs.some((tab) => tab.tabId === state.activeTabId)) {
    drafts.set(state.activeTabId, { url: state.currentUrl, draft: state.addressDraft });
  }
  const saved = drafts.get(active.tabId);
  drafts.delete(active.tabId);
  // A tab owns its URL, page-derived data and navigation lock. A late
  // navigation or runtime snapshot from the previous tab cannot update it.
  const generation = ++snapshotGeneration;
  tabListGeneration += 1;
  pendingNavigation = null;
  set({
    tabs,
    activeTabId: active.tabId,
    currentUrl: active.url,
    title: active.title,
    inactiveAddressDrafts: drafts,
    addressDraft: saved?.url === active.url ? saved.draft : active.url === 'about:blank' ? '' : active.url,
    loading: active.loading ?? false,
    canGoBack: false,
    canGoForward: false,
    history: EMPTY_HISTORY,
    historyIndex: -1,
    cachedSurfaceSnapshotUrl: null,
    activeVideo: null,
    screencastFrame: null,
    pendingLocalOriginPrompt: null,
    pendingAnchorReveal: null,
    sharedTab: state.sharedTab?.tabId === active.tabId ? state.sharedTab : null,
    lastError: null,
    error: null,
  });
  try {
    const snapshot = await browserApi.getState(state.sessionId);
    if (generation !== snapshotGeneration || snapshot?.sessionId !== state.sessionId ||
        snapshot.activeTabId !== active.tabId || get().activeTabId !== active.tabId ||
        snapshot.currentUrl !== get().currentUrl) return;
    // The list/command response has no history. Only accept the host's
    // matching stack, leaving live title, loading and address edits alone.
    set({
      history: snapshot.history,
      historyIndex: snapshot.historyIndex,
      canGoBack: snapshot.canGoBack,
      canGoForward: snapshot.canGoForward,
      sharedTab: snapshot.sharedTab ?? null,
    });
  } catch {
    // The new tab remains usable if the optional history read failed.
  }
}

export const useBrowserSessionStore = create<BrowserSessionStore>((set, get) => ({
  ...INITIAL_BROWSER_SESSION_STATE,

  hydrateFromRust: async (snapshot) => {
    // The mount gate can resolve after the launch payload has started opening a page.
    if (snapshot == null && hasPendingBrowserNavigation()) return;
    const generation = ++snapshotGeneration;
    if (snapshot !== undefined && snapshot !== null) {
      const parsed = browserApi.parseBrowserSessionSnapshot(snapshot);
      if (isBrowserSessionClosed(parsed.sessionId)) {
        set({ ...INITIAL_BROWSER_SESSION_STATE });
        return;
      }
      set({
        ...(get().sessionId !== parsed.sessionId ? INITIAL_BROWSER_SESSION_STATE : {}),
        ...applySnapshot(parsed),
      });
      return;
    }
    // Hydration must not claim the navigation busy flag: a freshly mounted
    // fallbackLaunch can otherwise race its own app_command and fail as busy.
    set({ lastError: null });
    const persistedHandoff = readPersistedPendingHandoff();
    const initial = get();
    // The mount gate and get_state can both resolve after the first keystroke.
    const keepDraft = () => {
      const { addressDraft, currentUrl } = get();
      return addressDraft !== initial.addressDraft || (addressDraft && addressDraft !== currentUrl)
        ? { addressDraft }
        : {};
    };
    try {
      const state = await browserApi.getState();
      if (generation !== snapshotGeneration) return;
      if (isBrowserSessionClosed(state.sessionId)) {
        set({
          ...INITIAL_BROWSER_SESSION_STATE,
          endedHandoffNotice: persistedHandoff !== null,
        });
        return;
      }
      if (!state.sessionId) {
        set({
          ...INITIAL_BROWSER_SESSION_STATE,
          ...(!initial.sessionId ? keepDraft() : {}),
          loading: false,
          endedHandoffNotice: persistedHandoff !== null,
        });
        return;
      }
      const sameSession =
        persistedHandoff !== null && persistedHandoff.browserSessionId === state.sessionId;
      const mergedHandoff = state.pendingHandoff
        ? (sameSession
            ? {
                ...persistedHandoff,
                ...state.pendingHandoff,
                messageId: state.pendingHandoff.messageId ?? persistedHandoff.messageId,
                variantId: state.pendingHandoff.variantId ?? persistedHandoff.variantId,
                blockId: state.pendingHandoff.blockId ?? persistedHandoff.blockId,
                toolCallId: state.pendingHandoff.toolCallId ?? persistedHandoff.toolCallId,
              }
            : state.pendingHandoff)
        : sameSession && state.userTakeover
          ? persistedHandoff
          : null;
      const endedFromPriorSession = persistedHandoff !== null && !sameSession && mergedHandoff === null;
      set({
        ...(initial.sessionId && initial.sessionId !== state.sessionId ? INITIAL_BROWSER_SESSION_STATE : {}),
        ...applySnapshot(
          { ...state, pendingHandoff: mergedHandoff },
          {
            // Restoring a live session should allow its visible workbench slot
            // to lay out the page. Respect an explicit hide on the same session.
            ...(initial.sessionId !== state.sessionId ? { contentVisible: true } : {}),
            ...(!initial.sessionId || initial.sessionId === state.sessionId ? keepDraft() : {}),
            endedHandoffNotice: endedFromPriorSession,
          },
        ),
      });
    } catch (err) {
      if (generation !== snapshotGeneration) return;
      const message = errorMessage(err);
      // 无 session / 命令未就绪：保持空镜像，记录友好错误；若冷重载前存在待交回接管则如实告知会话已结束
      set({
        ...INITIAL_BROWSER_SESSION_STATE,
        ...keepDraft(),
        loading: false,
        lastError: message,
        error: message,
        endedHandoffNotice: persistedHandoff !== null,
      });
    }
  },

  applyLaunchPayload: (payload) => {
    const parsed = parseLaunchPayload(payload);
    if (!parsed) return;
    void (async () => {
      const url = typeof parsed.url === 'string' ? parsed.url.trim() : '';
      const fromAgent = parsed.fromAgent ?? !parsed.takeOver;
      if (parsed.takeOver && (!url || fromAgent)) {
        await get().takeOver();
      }
      if (url) {
        // Workbench 带 URL 的 launch 主要来自 Agent open_app/fallbackLaunch。
        // 来源缺失时 fail-safe 按 Agent 导航，避免私网策略被静默绕过。
        if (!fromAgent) {
          // A user opening the source of another document can redirect an
          // existing load, just like submitting the address bar.
          const key = navigationKey(url, true, false);
          if (get().loading && pendingNavigation?.key !== key) get().stopLoading();
          if (!get().sessionId) set({ addressDraft: url });
        }
        await get().navigate(url, {
          forceUserControl: !fromAgent,
          fromAgent,
        });
      }
      if (parsed.showContent) {
        await get().showContent();
      }
    })().catch((err) => {
      console.warn('[BrowserSession] launch payload failed:', err);
    });
    if (parsed.focusAddress) {
      set({ addressDraft: get().currentUrl || parsed.url || get().addressDraft });
    }
  },

  openSession: async (url, opts) => {
    const applied = await runNav(set, get, () =>
      browserApi.openSession(url, { fromAgent: opts?.fromAgent ?? false }),
    );
    if (!applied) return;
    await get().ensureContent();
  },

  closeSession: async () => {
    const originalSession = get().sessionId;
    const inFlightNavigation = pendingNavigation?.promise;
    if (inFlightNavigation) {
      try {
        await inFlightNavigation;
      } catch {
        // Failed navigation may still have created a native window; cleanup continues.
      }
    }
    const sessionId = get().sessionId;
    if ((originalSession && originalSession !== sessionId) ||
        (pendingNavigation && pendingNavigation.promise !== inFlightNavigation)) return;
    const generation = ++snapshotGeneration;
    pendingNavigation = null;
    set({ loading: true, lastError: null, error: null });
    let closeError: unknown = null;
    try {
      await browserApi.closeSession(sessionId);
      if (sessionId) markBrowserSessionClosed(sessionId);
    } catch (err) {
      if (generation !== snapshotGeneration || get().sessionId !== sessionId) return;
      const message = errorMessage(err);
      // NOT_FOUND = 后端早已无此 session（幂等关闭），不算失败也不留横幅
      if (!message.startsWith('NOT_FOUND')) {
        // 仍尝试直接关闭 native content window，但保留失败供 canClose 决策。
        set({ lastError: message, error: message });
        closeError = err;
      }
    }
    // The host can emit closed and the workbench can reopen before invoke
    // resolves. The legacy content window label is shared across sessions.
    if (generation !== snapshotGeneration || get().sessionId !== sessionId) return;
    try {
      await closeBrowserContentWindow();
    } catch {
      /* ignore */
    }
    if (generation !== snapshotGeneration || get().sessionId !== sessionId) return;
    set({
      ...INITIAL_BROWSER_SESSION_STATE,
      loading: false,
      lastError: get().lastError,
      error: get().error,
    });
    if (closeError) throw closeError;
  },

  navigate: async (url, opts) => {
    const trimmed = url.trim();
    if (!trimmed) return;
    const forceUserControl = opts?.forceUserControl !== false;
    const fromAgent = opts?.fromAgent ?? false;
    const key = navigationKey(trimmed, forceUserControl, fromAgent);
    if (pendingNavigation) {
      if (pendingNavigation.key === key) return pendingNavigation.promise;
      throw new BrowserApiError('browser_navigate', browserMessages.busy(), 'BROWSER_BUSY');
    }

    const promise = (async () => {
      const sessionId = get().sessionId;
      // 无 session 时先 open（建库 + content 窗）；已有则 navigate
      if (!sessionId) {
        const applied = await runNav(
          set,
          get,
          () => browserApi.openSession(trimmed, { fromAgent }),
          { forceUserControl },
        );
        if (!applied) return;
        await get().ensureContent();
        return;
      }
      // 用户导航硬打断 agent（design §2 UX）；agent app_command 传 forceUserControl:false
      await runNav(
        set,
        get,
        () => browserApi.navigate(trimmed, sessionId, { fromAgent }),
        { forceUserControl },
      );
    })();
    pendingNavigation = { key, promise };
    try {
      await promise;
    } finally {
      if (pendingNavigation?.promise === promise) pendingNavigation = null;
    }
  },

  back: async () => {
    if (!get().canGoBack) return;
    const sessionId = get().sessionId;
    if (!sessionId) return;
    await runNav(set, get, () => browserApi.goBack(sessionId), { forceUserControl: true });
  },

  forward: async () => {
    if (!get().canGoForward) return;
    const sessionId = get().sessionId;
    if (!sessionId) return;
    await runNav(set, get, () => browserApi.goForward(sessionId), {
      forceUserControl: true,
    });
  },

  reload: async () => {
    const sessionId = get().sessionId;
    if (!sessionId) return;
    await runNav(set, get, () => browserApi.reload(sessionId), { forceUserControl: true });
  },

  stopLoading: () => {
    if (!get().loading) return;
    // 作废在途 runNav 回执（generation 不匹配即丢弃），并释放导航去重锁，
    // 让停止后的下一次 back/forward/navigate 立即可用
    snapshotGeneration += 1;
    pendingNavigation = null;
    set({ loading: false, pendingAnchorReveal: null });
  },

  takeOver: async () => {
    const generation = ++snapshotGeneration;
    set({ loading: true, lastError: null, error: null });
    try {
      const snapshot = await browserApi.takeOver();
      if (generation !== snapshotGeneration) return;
      snapshotGeneration += 1;
      if (isBrowserSessionClosed(snapshot.sessionId)) {
        set({ ...INITIAL_BROWSER_SESSION_STATE });
        return;
      }
      // 权威回执优先；本地强制 user 仅作兜底（与 Rust take_over 一致）
      set(
        applySnapshot(snapshot, {
          loading: false,
          controlMode: snapshot.controlMode || 'user',
          userTakeover: snapshot.userTakeover ?? true,
          endedHandoffNotice: false,
        }),
      );
    } catch (err) {
      if (generation !== snapshotGeneration) throw err;
      // 命令未就绪时仍本地切到 user，保证 UX「接管」可点
      const message = errorMessage(err);
      set({
        loading: false,
        controlMode: 'user',
        userTakeover: true,
        lastError: message,
        error: message,
      });
      throw err;
    }
  },

  shareTab: async (chatSessionId, revoke = false) => {
    const trimmedChatId = chatSessionId.trim();
    if (!trimmedChatId) {
      throw new BrowserApiError(
        'browser_share_tab',
        browserMessages.operationFailed(),
        'INVALID_ARGS',
      );
    }
    const snapshot = await browserApi.shareTab({
      sessionId: get().sessionId,
      chatSessionId: trimmedChatId,
      tabId: get().activeTabId,
      revoke,
    });
    snapshotGeneration += 1;
    if (revoke) {
      set(
        applySnapshot(snapshot, {
          loading: false,
          sharedTab: null,
        }),
      );
      return snapshot;
    }
    writePersistedPendingHandoff(snapshot.pendingHandoff ?? null);
    set(
      applySnapshot(snapshot, {
        loading: false,
        endedHandoffNotice: false,
      }),
    );
    return snapshot;
  },

  resumeAgentControl: async (chatSessionId) => {
    if (get().handbackBusy) {
      throw new BrowserApiError(
        'browser_resume_agent_control',
        browserMessages.busy(),
        'BROWSER_BUSY',
      );
    }
    snapshotGeneration += 1;
    set({ handbackBusy: true, lastError: null, error: null });
    try {
      const current = get();
      const result = await browserApi.resumeAgentControl({
        sessionId: current.sessionId,
        handoffId: current.pendingHandoff?.handoffId ?? null,
        chatSessionId: chatSessionId ?? current.pendingHandoff?.chatSessionId ?? null,
        tabId: current.activeTabId,
        cancel: false,
      });
      snapshotGeneration += 1;
      writePersistedPendingHandoff(null);
      set(
        applySnapshot(result.state, {
          loading: false,
          controlMode: result.state.controlMode || 'agent',
          userTakeover: false,
          takeoverReason: null,
          pendingHandoff: null,
          endedHandoffNotice: false,
          handbackBusy: false,
        }),
      );
      if (
        result.resumed &&
        result.chatSessionId &&
        result.messageId &&
        result.snapshot
      ) {
        dispatchTypedEvent(BROWSER_HANDBACK_RESUME_CHAT_EVENT, {
          handoffId: result.handoffId,
          browserSessionId: result.state.sessionId ?? current.sessionId ?? '',
          chatSessionId: result.chatSessionId,
          messageId: result.messageId,
          variantId: result.variantId,
          blockId: result.blockId,
          toolCallId: result.toolCallId,
          tabId: result.tabId,
          origin: result.origin,
          title: result.title,
          snapshot: result.snapshot,
        });
      }
      return result;
    } catch (err) {
      const message = errorMessage(err);
      set({
        handbackBusy: false,
        lastError: message,
        error: message,
      });
      throw err;
    }
  },

  cancelHandback: async (chatSessionId) => {
    if (get().handbackBusy) {
      throw new BrowserApiError(
        'browser_resume_agent_control',
        browserMessages.busy(),
        'BROWSER_BUSY',
      );
    }
    snapshotGeneration += 1;
    set({ handbackBusy: true, lastError: null, error: null });
    try {
      const current = get();
      const result = await browserApi.resumeAgentControl({
        sessionId: current.sessionId,
        handoffId: current.pendingHandoff?.handoffId ?? null,
        chatSessionId: chatSessionId ?? current.pendingHandoff?.chatSessionId ?? null,
        cancel: true,
      });
      snapshotGeneration += 1;
      writePersistedPendingHandoff(null);
      set(
        applySnapshot(result.state, {
          loading: false,
          controlMode: 'user',
          pendingHandoff: null,
          endedHandoffNotice: false,
          handbackBusy: false,
        }),
      );
      return result;
    } catch (err) {
      const message = errorMessage(err);
      set({
        handbackBusy: false,
        lastError: message,
        error: message,
      });
      throw err;
    }
  },

  dismissEndedHandoffNotice: () => {
    writePersistedPendingHandoff(null);
    set({ endedHandoffNotice: false });
  },

  /**
   * 仅供权威事件 / 测试写入镜像。业务路径应走 takeOver / navigate(forceUserControl)
   * 或等待 browser:control-mode-changed，勿把前端当权威。
   */
  setControlMode: (mode) => set({ controlMode: mode }),

  setAddressDraft: (draft) => set({ addressDraft: draft }),

  setLoading: (loading) => set({ loading }),

  refreshTabs: async () => {
    const generation = ++tabListGeneration;
    const sessionId = get().sessionId;
    if (!sessionId) {
      set({ tabs: EMPTY_TABS, activeTabId: null });
      return;
    }
    try {
      const tabs = await browserApi.listTabs(sessionId);
      if (get().sessionId !== sessionId || generation !== tabListGeneration) return;
      const active = tabs.find((tab) => tab.active) ?? tabs[0] ?? null;
      if (active && get().activeTabId && active.tabId !== get().activeTabId) {
        await selectTab(set, get, active, tabs);
      } else {
        set({ tabs, activeTabId: active?.tabId ?? null });
      }
    } catch {
      // Multi-tab API may be unsupported on legacy/single-view backends.
    }
  },

  createTab: async (url = 'about:blank', opts) => {
    const sessionId = get().sessionId;
    if (!sessionId) {
      // The empty shell already is a blank page. Opening without a URL would
      // navigate to the host's sample website before the user typed anything.
      if (url !== 'about:blank') await get().openSession(url, opts);
      return;
    }
    const command = ++tabCommandGeneration;
    try {
      const created = await browserApi.newTab(sessionId, url, opts);
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) return;
      const tabs = get().tabs.filter((tab) => tab.tabId !== created.tabId)
        .map((tab) => ({ ...tab, active: false }));
      await selectTab(set, get, created, [...tabs, created]);
      if (command === tabCommandGeneration) await get().refreshTabs();
    } catch (err) {
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) throw err;
      const message = errorMessage(err);
      set({ lastError: message, error: message });
      throw err;
    }
  },

  switchTab: async (tabId) => {
    const sessionId = get().sessionId;
    if (!sessionId || !tabId) return;
    const command = ++tabCommandGeneration;
    try {
      const active = await browserApi.switchTab(sessionId, tabId);
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) return;
      const tabs = get().tabs.map((tab) => tab.tabId === active.tabId ? active : { ...tab, active: false });
      await selectTab(set, get, active, tabs);
      if (command === tabCommandGeneration) await get().refreshTabs();
    } catch (err) {
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) throw err;
      const message = errorMessage(err);
      set({ lastError: message, error: message });
      throw err;
    }
  },

  closeTab: async (tabId) => {
    const sessionId = get().sessionId;
    if (!sessionId || !tabId) return;
    const command = ++tabCommandGeneration;
    try {
      const result = await browserApi.closeTab(sessionId, tabId);
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) return;
      const resultObj =
        result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      const remainingCount =
        typeof resultObj?.remainingCount === 'number'
          ? resultObj.remainingCount
          : typeof resultObj?.remaining_count === 'number'
            ? resultObj.remaining_count
            : undefined;
      const closed = resultObj?.closed === true;
      if (result === false || resultObj?.closed === false) {
        throw new BrowserApiError('browser_close_tab', browserMessages.commandFailed('browser_close_tab'));
      }
      if (remainingCount === 0) {
        get().reset();
        return;
      }
      const active = browserApi.parseBrowserTabInfo(resultObj?.activeTab ?? resultObj?.active_tab);
      if (closed && active) {
        const tabs = get().tabs.filter((tab) => tab.tabId !== tabId)
          .map((tab) => tab.tabId === active.tabId ? active : { ...tab, active: false });
        if (!tabs.some((tab) => tab.tabId === active.tabId)) tabs.push(active);
        await selectTab(set, get, active, tabs);
      }
      if (command === tabCommandGeneration) await get().refreshTabs();
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) return;
      if (closed && get().tabs.length === 0 && remainingCount == null) get().reset();
    } catch (err) {
      if (get().sessionId !== sessionId || command !== tabCommandGeneration) throw err;
      const message = errorMessage(err);
      set({ lastError: message, error: message });
      throw err;
    }
  },

  sendRemoteInput: async (event) => {
    const sessionId = get().sessionId;
    if (!sessionId) return;
    await browserApi.remoteInput(sessionId, event);
  },

  reconnectRemote: async () => {
    const current = get();
    const sessionId = current.sessionId;
    if (!sessionId) return;
    const generation = ++snapshotGeneration;
    set({ loading: true, lastError: null, error: null });
    try {
      const snapshot = await browserApi.reconnectRemote(sessionId, current.currentUrl || undefined);
      if (generation !== snapshotGeneration || get().sessionId !== sessionId) return;
      set(
        applySnapshot(snapshot, {
          loading: false,
          remoteDisconnected: false,
          remoteDisconnectReason: null,
        }),
      );
    } catch (err) {
      if (generation !== snapshotGeneration || get().sessionId !== sessionId) throw err;
      const message = errorMessage(err);
      set({
        loading: false,
        lastError: message,
        error: message,
      });
      throw err;
    }
  },

  extractCurrentPage: async (options) => {
    const sessionId = get().sessionId;
    if (!sessionId) {
      throw new BrowserApiError(
        'browser_extract_content',
        browserMessages.operationFailed(),
        'BROWSER_NO_SESSION',
      );
    }
    return browserApi.extractContent(sessionId, options);
  },

  promoteToInteractive: async () => {
    const sessionId = get().sessionId;
    if (!sessionId) return null;
    try {
      const mode = await browserApi.promoteToInteractive(sessionId);
      if (get().sessionId !== sessionId) return mode;
      set({ contentVisible: true, lastError: null, error: null });
      return mode;
    } catch (err) {
      const message = errorMessage(err);
      set({ lastError: message, error: message });
      throw err;
    }
  },

  setScreencastFrame: (frame) => set({ screencastFrame: frame }),

  showContent: async () => {
    const sessionId = get().sessionId;
    const ok = await showBrowserContentWindow(sessionId);
    if (get().sessionId !== sessionId) return false;
    set({ contentVisible: ok });
    return ok;
  },

  hideContent: async () => {
    const sessionId = get().sessionId;
    await hideBrowserContentWindow(sessionId);
    if (get().sessionId === sessionId) set({ contentVisible: false });
  },

  ensureContent: async () => {
    const sessionId = get().sessionId;
    const ok = await ensureBrowserContentWindow(sessionId);
    if (get().sessionId !== sessionId) return false;
    set({ contentVisible: ok });
    return ok;
  },

  clearError: () => set({ lastError: null, error: null }),

  dismissDownloadNotice: () => set({ pendingDownloadNotice: null }),

  dismissLocalOriginPrompt: () => set({ pendingLocalOriginPrompt: null }),

  setActiveVideo: (video) => set({ activeVideo: video }),

  setPendingAnchorReveal: (reveal) => set({ pendingAnchorReveal: reveal }),

  setCachedSurfaceSnapshotUrl: (dataUrl) => set({ cachedSurfaceSnapshotUrl: dataUrl }),

  reset: () => {
    snapshotGeneration += 1;
    tabCommandGeneration += 1;
    tabListGeneration += 1;
    pendingNavigation = null;
    set({ ...INITIAL_BROWSER_SESSION_STATE });
  },
}));

/** 非 hook 访问（register / canClose） */
export function getBrowserSessionState(): BrowserSessionStore {
  return useBrowserSessionStore.getState();
}

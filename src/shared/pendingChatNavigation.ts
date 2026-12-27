/**
 * Chat 导航握手 —— navigate-to-session / CHAT_NEW_SESSION 与 ChatV2Page 挂载时序解耦。
 *
 * 旧方案在 ChatAppWindow / openChatSession / legacyNavigationMap 三处按
 * [0, 400, 1200]ms 三连发 navigate-to-session，赌 ChatV2Page 在窗口期内完成
 * 冷启动（loadSessions 末尾会把当前会话重置为启动 draft，早到的导航会被覆盖）。
 * 三连发有 1.2s 的硬上限，且晚到的重发会把用户手动切换的会话再拽回去。
 *
 * 新方案（握手）：
 * - 页面未就绪（未挂载或初始加载未完成）时，导航意图挂起在这里（只保留最新一条），
 *   同时仍派发标准事件让 WorkbenchEventBridge 打开/聚焦 Chat 壳；
 * - ChatV2Page 初始加载完成后调用 markChatPageReady()，消费挂起意图；
 * - 就绪后请求直接走原有 CustomEvent 链路（navigate-to-session / CHAT_NEW_SESSION），
 *   ModernSidebar 高亮同步、WorkbenchEventBridge 等既有监听者不受影响；
 * - 用户手动切会话（或页面直接消费了一次导航事件）时调用 invalidate 作废挂起意图。
 *
 * legacyNavigationMap 也引用本模块，依赖仅限共享状态，勿引入页面或工作台运行时。
 */

import { reserveComposerWrite, watchComposerEdits } from '@/shared/chat/composerEdits';
import {
  invalidatePendingChatGroupAction,
  markChatGroupActionReady,
  requestChatGroupAction,
  resetPendingChatGroupActionForTest,
  type PendingChatGroupAction,
} from '@/shared/study-space/pendingGroupAction';

export {
  invalidatePendingChatGroupAction,
  requestChatGroupAction,
  type PendingChatGroupAction,
};

export interface ChatSearchTarget {
  messageId: string;
  query: string;
}

export type PendingChatNavigation =
  | { kind: 'session'; sessionId: string; target?: ChatSearchTarget }
  | { kind: 'new-session' };

export interface PendingChatPrefill {
  content: string;
  autoSend?: boolean;
  appendToDraft?: boolean;
}

export interface NewSessionPrefill {
  signal?: AbortSignal;
  content: string;
  /** 仅附资料时复用空草稿，不需要靠改变输入框的文字来触发确认。 */
  attachmentOnly?: boolean;
  onPrefillResult?: (ok: boolean, sessionId?: string) => void;
}

// 题目和回调只在本地握手中传递，不广播给 CHAT_NEW_SESSION 的其他监听方。
// 取走请求后仍保留所有权，直到输入框确认、导航取消或超时。
let activePrefill: NewSessionPrefill | null = null;
let claimed = false;
let confirmingSessionId: string | null = null;

function cancelNewSessionPrefill(): void {
  activePrefill?.onPrefillResult?.(false);
}

function beginNewSessionPrefill(prefill: NewSessionPrefill): void {
  const controller = new AbortController();
  const cancel = () => finish(false);
  // 壳层开窗失败或输入框始终未挂载时只报告失败，绝不改投当前会话。
  const timeout = setTimeout(cancel, 30_000);
  const finish = (ok: boolean) => {
    if (activePrefill !== request) return;
    clearTimeout(timeout);
    prefill.signal?.removeEventListener('abort', cancel);
    if (!claimed && pending?.kind === 'new-session') pending = null;
    const target = confirmingSessionId;
    activePrefill = null;
    confirmingSessionId = null;
    if (ok && target) {
      prefill.onPrefillResult?.(true, target);
    } else {
      controller.abort();
      prefill.onPrefillResult?.(false);
    }
  };
  const request = {
    content: prefill.content,
    attachmentOnly: prefill.attachmentOnly,
    signal: controller.signal,
    onPrefillResult: finish,
  };
  claimed = false;
  activePrefill = request;
  prefill.signal?.addEventListener('abort', cancel, { once: true });
}

export function takeNewSessionPrefill(): NewSessionPrefill | null {
  if (!activePrefill || claimed) return null;
  claimed = true;
  pending = null;
  return activePrefill;
}

export function awaitChatPrefillRender(sessionId: string, request: NewSessionPrefill, onCancel?: () => void): void {
  if (request !== activePrefill) return;
  confirmingSessionId = sessionId;
  if (request.attachmentOnly && !request.content) {
    request.onPrefillResult?.(true);
  } else if (onCancel) {
    request.signal?.addEventListener('abort', onCancel, { once: true });
  }
}

export function isAwaitingChatPrefill(sessionId: string | undefined, value: string): boolean {
  return confirmingSessionId === sessionId && activePrefill?.content === value;
}

export function confirmChatPrefillRender(sessionId: string | undefined, value: string): void {
  if (!activePrefill || !isAwaitingChatPrefill(sessionId, value)) return;
  activePrefill.onPrefillResult?.(true);
}

let pending: PendingChatNavigation | null = null;
let readyCount = 0;

// The page captures events that already belong to a navigation. The workbench
// must not also write them to the session still visible during verification.
type ComposerWrite = ReturnType<typeof reserveComposerWrite> & {
  wasEdited?: (sessionId: string) => boolean;
};
const navigationPrefills = new WeakMap<Event, ComposerWrite | undefined>();

export function claimNavigationPrefill(event: Event): void {
  if (!navigationPrefills.has(event)) navigationPrefills.set(event, undefined);
}

export function getNavigationPrefillWrite(event?: Event): ComposerWrite | undefined {
  return event && navigationPrefills.get(event);
}

// A cold replacement can outlive both a manual edit and a workbench write.
// Keep its original order through replay, separately from any later excerpts.
let pendingExcerpts: { prefill: PendingChatPrefill; write: ComposerWrite } | undefined;
let replacement: {
  prefill: PendingChatPrefill;
  write: ComposerWrite;
  edits: ReturnType<typeof watchComposerEdits>;
} | undefined;

function rememberPrefill(prefill: PendingChatPrefill): void {
  if (prefill.appendToDraft) {
    pendingExcerpts = { prefill, write: replacement?.write ?? reserveComposerWrite() };
    return;
  }
  pendingExcerpts = undefined;
  replacement?.edits.dispose();
  const write = reserveComposerWrite();
  replacement = { prefill, write, edits: watchComposerEdits(write) };
}

export function deferPrefillToChatPage(event: Event, prefill: PendingChatPrefill): boolean {
  if (navigationPrefills.has(event) || typeof prefill.content !== 'string' || !prefill.content) return true;
  if (pending?.kind !== 'session') return false;
  // Before mount the navigation handshake owns the replay, including raw events.
  rememberPrefill(prefill);
  return true;
}

function dispatchPrefill(prefill: PendingChatPrefill, write?: ComposerWrite): void {
  if (typeof window === 'undefined') return;
  const event = new CustomEvent('CHAT_V2_SET_INPUT', { detail: { ...prefill } });
  if (write) navigationPrefills.set(event, write);
  window.dispatchEvent(event);
}

function dispatchNavigation(nav: PendingChatNavigation): void {
  if (typeof window === 'undefined') return;
  if (nav.kind === 'session') {
    window.dispatchEvent(new CustomEvent('navigate-to-session', {
      detail: { sessionId: nav.sessionId, ...(nav.target && { target: nav.target }) },
    }));
  } else {
    window.dispatchEvent(new CustomEvent('CHAT_NEW_SESSION'));
  }
}

/** ChatV2Page 是否已挂载且完成初始加载（可安全消费导航事件）。 */
export function isChatPageReady(): boolean {
  return readyCount > 0;
}

/**
 * 请求切换到指定会话。
 * 未就绪时挂起，后写覆盖（最新意图生效）；标准事件始终派发一次，让壳层可以
 * 打开/聚焦 Chat。加载中的 ChatV2Page 会忽略这次早到事件，待 ready 后重放。
 */
export function requestChatSessionNavigation(sessionId: string, target?: ChatSearchTarget): void {
  cancelNewSessionPrefill();
  dispatchNavigation(retainChatSessionNavigation(sessionId, target));
}

/** Raw shell events may arrive during cold startup without going through the request helper. */
export function retainChatSessionNavigation(sessionId: string, target?: ChatSearchTarget): PendingChatNavigation {
  const nav: PendingChatNavigation = { kind: 'session', sessionId, ...(target && { target }) };
  if (!isChatPageReady()) {
    // A later search in the same chat can keep its material. A different chat
    // must not inherit an earlier, still unclaimed draft.
    if (pending?.kind !== 'session' || pending.sessionId !== sessionId) invalidatePendingChatPrefill();
    pending = nav;
  }
  return nav;
}

/**
 * 请求新建会话（CHAT_NEW_SESSION）。
 * 未就绪时事件仍然照发 —— 壳层监听者（legacy App 视图切换 / WorkbenchEventBridge
 * 开窗）依赖它打开聊天页面；加载中的 ChatV2Page 忽略早到事件，ready 后再消费
 * 挂起意图，避免会话创建被初始 loadSessions 覆盖。
 */
export function requestChatNewSession(prefill?: NewSessionPrefill): void {
  if (prefill && ((!prefill.content && !prefill.attachmentOnly) || prefill.signal?.aborted)) {
    prefill.onPrefillResult?.(false);
    return;
  }
  cancelNewSessionPrefill();
  if (prefill) beginNewSessionPrefill(prefill);
  invalidatePendingChatPrefill();
  if (!isChatPageReady()) {
    pending = { kind: 'new-session' };
  }
  dispatchNavigation({ kind: 'new-session' });
}

/**
 * 请求预填聊天输入框（CHAT_V2_SET_INPUT）。
 * 未就绪时挂起待 markChatPageReady() 消费，同时仍派发标准事件供壳层/已挂载页响应；
 * 若已挂载页直接消费，会调用 invalidatePendingChatPrefill() 避免重复填充。
 */
export function requestChatPrefill(
  content: string,
  autoSend?: boolean,
  options?: { appendToDraft: boolean },
): void {
  if (typeof content !== 'string' || !content) return;
  cancelNewSessionPrefill();
  const prefill = {
    content: options?.appendToDraft && pendingExcerpts
      ? `${pendingExcerpts.prefill.content}\n\n${content}`
      : content,
    autoSend,
    ...options,
  };
  if (!isChatPageReady()) {
    rememberPrefill(prefill);
  }
  // An untargeted initial event may still need the shell to open Chat.
  dispatchPrefill(prefill, pending?.kind === 'session' && replacement?.prefill === prefill ? replacement.write : undefined);
}

/** 页面已直接消费预填事件或主动取消：作废挂起的预填意图。 */
export function invalidatePendingChatPrefill(): void {
  replacement?.edits.dispose();
  replacement = undefined;
  pendingExcerpts = undefined;
}

/** 用户手动切会话 / 页面已直接消费导航事件：作废挂起的导航意图。 */
export function invalidatePendingChatNavigation(): void {
  pending = null;
  invalidatePendingChatPrefill();
  cancelNewSessionPrefill();
}

/**
 * ChatV2Page 初始加载完成后调用：进入就绪态并消费挂起意图（重放为标准事件）。
 * 返回解除函数（页面卸载时调用），幂等。
 */
export function markChatPageReady(): () => void {
  readyCount += 1;
  const nav = pending;
  const excerpts = pendingExcerpts;
  const deferred = replacement;
  pending = null;
  pendingExcerpts = undefined;
  replacement = undefined;
  if (nav) dispatchNavigation(nav);
  if (deferred) {
    deferred.edits.dispose();
    if (nav?.kind !== 'session') {
      // An implicit target is only known once the page resolves its store.
      dispatchPrefill(deferred.prefill, { ...deferred.write, wasEdited: deferred.edits.has });
    } else if (!deferred.edits.has(nav.sessionId)) {
      dispatchPrefill(deferred.prefill, deferred.write);
    }
  }
  if (excerpts) dispatchPrefill(excerpts.prefill, excerpts.write);
  const releaseGroupAction = markChatGroupActionReady();

  let released = false;
  return () => {
    if (released) return;
    released = true;
    readyCount = Math.max(0, readyCount - 1);
    if (!readyCount && claimed) cancelNewSessionPrefill();
    releaseGroupAction();
  };
}

/** 冷启动挂载时检查是否已有更具体的导航目标，避免窗口默认实例覆盖消息位置。 */
export function peekPendingChatNavigation(): PendingChatNavigation | null {
  return pending;
}

/** 测试辅助：查看当前挂起预填意图。 */
export function peekPendingChatPrefill(): PendingChatPrefill | null {
  return pendingExcerpts?.prefill ?? replacement?.prefill ?? null;
}

/** 测试辅助：重置模块状态。 */
export function resetChatNavigationHandshakeForTest(): void {
  cancelNewSessionPrefill();
  claimed = false;
  pending = null;
  invalidatePendingChatPrefill();
  resetPendingChatGroupActionForTest();
  readyCount = 0;
}

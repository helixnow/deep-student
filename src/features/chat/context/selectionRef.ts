/**
 * 选区即上下文（P0）——把用户划选的内容片段作为结构化 contextRef 注入聊天。
 *
 * 对标 Cursor Design Mode 的「元素身份 + 截图」双信号：我们的内容全部自己渲染，
 * 引用 id + locator 即精确坐标，选区文本快照即视觉状态，无需 fiber 树逆向。
 *
 * 存储策略（零 Rust 改动）：复用 retrieval 资源类型做快照存储（虚拟类型、无领域表、
 * 不污染资源库列表——retrieval 在 dstu list/search/收藏/回收站/FTS 中均被排除），
 * 前端注册 selection typeId 走快照模式 formatToBlocks（见 definitions/selection.ts）。
 *
 * 注意：locator 必须放在 data 内（而非仅 metadata）——createOrReuse 按 data hash
 * 去重，locator 不进 hash 会把「同一文本、不同位置」的选区错误合并。
 *
 * 设计文档：docs/plans/2026-09-06-canvas-patterns-absorption.md P0
 */

import { t } from '@/utils/i18n';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { ensureActiveChatSession } from '@/features/chat/pages/ensureActiveChatSession';
import { requestChatSessionNavigation } from '../navigation/pendingChatNavigation';
import type { SelectionRefData } from '@/shared/selection/selectionRefData';
import type { ContextRef } from '@/features/chat/resources/types';
import { appendToChatDraft } from '../utils/appendToChatDraft';
import { getErrorMessage } from '@/utils/errorUtils';
import { useViewStore } from '@/stores/viewStore';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { workbenchBus } from '@/features/workbench/core/workbenchBus';
import { useWindowStore } from '@/features/workbench/core/windowStore';
import { useChatPreviewOrigins } from '@/shared/selection/chatPreviewOrigin';
import { createSelectionRef } from './selectionSnapshot';

export {
  buildSelectionDisplayName,
  createSelectionRef,
  describeSelectionLocator,
  MAX_SELECTION_TEXT_CHARS,
  serializeSelectionRefData,
} from './selectionSnapshot';

// ============================================================================
// 类型
// ============================================================================

export type { SelectionRefData, SelectionSourceKind } from '@/shared/selection/selectionRefData';

export interface SelectionToChatParams {
  /** 选区文本 */
  text: string;
  source: SelectionRefData['source'];
  /** A selection inside a chat window belongs to that window's session. */
  targetSessionId?: string;
  /** An explicit action may suggest a question. Never submit it or replace the current draft. */
  draftText?: string;
  /** 静默挂载（如发送消息时将「选择此页」自动注入上下文，不额外弹通知） */
  silent?: boolean;
}

export interface SelectionToChatResult {
  success: boolean;
  sessionId?: string;
  contextRef?: ContextRef;
  error?: string;
}

// ============================================================================
// 常量
// ============================================================================

const LOG_PREFIX = '[selectionToChat]';

/** 学习桌面里最前面的窗口是不是对话窗口 */
function isChatWindowFocused(): boolean {
  const { windows, focusStack } = useWindowStore.getState();
  const topId = focusStack[focusStack.length - 1];
  const typeId = topId ? windows[topId]?.typeId : undefined;
  return typeId === 'chat' || typeId === 'chat-session';
}

/** Capture the reader before awaiting storage. A toast can outlive focus or the reader itself. */
export function captureChatReturn(sessionId?: string) {
  if (!sessionId || !workbenchBus.isEnabled()) return null;
  const readerId = useWindowStore.getState().focusStack.at(-1);
  const origin = readerId && useChatPreviewOrigins.getState()[readerId];
  if (!readerId || !origin || origin.sessionId !== sessionId) return null;
  return () => {
    if (useChatPreviewOrigins.getState()[readerId] !== origin) return false;
    origin.returnToChat();
    return true;
  };
}

/** 通过就绪握手打开指定会话，避免延迟重发覆盖用户后续选择。 */
export function openChatSession(sessionId: string, returnToReader = captureChatReturn(sessionId)): void {
  if (returnToReader?.()) return;
  if (workbenchBus.isEnabled()) {
    workbenchBus.launch({ typeId: 'chat', placement: { mode: 'beside' }, reason: 'command' });
  } else {
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_VIEW, { view: 'chat-v2' });
  }
  requestChatSessionNavigation(sessionId);
}

/**
 * 「已引用到对话」提示。从学习资源等页面引用时，引用进的是当前会话或隐藏草稿——
 * 提示里给「去对话」直达那一个会话；否则用户从侧栏点进别的会话找不到这条引用，
 * 它过后又冒在不相干的新会话里。
 */
export function notifyAddedToChat(
  sessionId: string, _description: string, detached = false, returnToReader = captureChatReturn(sessionId),
): void {
  // 学习桌面：视图恒为 chat-v2，按「对话窗口是否在最前」判断（PDF 等窗口里引用时要给「去对话」）
  const notInChat = workbenchBus.isEnabled()
    ? !isChatWindowFocused()
    : useViewStore.getState().currentView !== 'chat-v2';
  showGlobalNotification(
    'success',
    t('selectionRef.added', { defaultValue: '已引用到对话' }, 'chatV2'),
    // Full source names and excerpts live in the composer, not in a transient action label.
    undefined,
    notInChat || detached || returnToReader
      ? {
          action: {
            label: t('selectionRef.goToChat', { defaultValue: '去对话' }, 'chatV2'),
            onClick: () => openChatSession(sessionId, returnToReader),
          },
        }
      : undefined,
  );
}

// ============================================================================
// 主入口
// ============================================================================

/**
 * 把选区作为结构化 contextRef 注入当前会话的 pendingContextRefs。
 *
 * 骨架仿 useReferenceToChat（ensureActiveChatSession → createOrReuse → addContextRef），
 * 有意差异：不做 getResourceRefsV2 后端解析（快照自足）、不创建伪附件、不开附件面板。
 * 直接拿 sessionManager，经典壳 / workbench 壳通用（不走事件通道）。
 */
export async function selectionToChat(
  params: SelectionToChatParams,
): Promise<SelectionToChatResult> {
  const { text, source } = params;

  if (!text.trim()) {
    return { success: false, error: 'empty selection' };
  }

  // A reader outside chat can collect excerpts in its space's draft without switching the visible conversation.
  const deferActivation = !params.targetSessionId && (source.kind === 'pdf' || source.kind === 'document' || source.kind === 'note');
  const returnToReader = captureChatReturn(params.targetSessionId);
  const activeSessionId = params.targetSessionId ?? await ensureActiveChatSession(
    source.kind === 'message' ? { preferFreshDraft: false } : deferActivation ? { deferActivation: true } : undefined,
  );
  if (!activeSessionId || !sessionManager.has(activeSessionId)) {
    const errorMsg = t('selectionRef.noSession', { defaultValue: '没有可用的会话' }, 'chatV2');
    showGlobalNotification('warning', errorMsg);
    return { success: false, error: errorMsg };
  }

  const store = sessionManager.get(activeSessionId);
  if (!store) {
    const errorMsg = t('selectionRef.noSession', { defaultValue: '没有可用的会话' }, 'chatV2');
    showGlobalNotification('error', errorMsg);
    return { success: false, error: errorMsg };
  }

  try {
    const contextRef = await createSelectionRef({ text, source });
    if (!sessionManager.has(activeSessionId) || sessionManager.get(activeSessionId) !== store) {
      const errorMsg = t('selectionRef.noSession', { defaultValue: '没有可用的会话' }, 'chatV2');
      showGlobalNotification('warning', errorMsg);
      return { success: false, error: errorMsg };
    }
    store.getState().addContextRef(contextRef);
    if (params.draftText?.trim()) appendToChatDraft(store.getState(), params.draftText);
    if (!params.silent) {
      notifyAddedToChat(activeSessionId, '', deferActivation, returnToReader);
    }

    return { success: true, sessionId: activeSessionId, contextRef };
  } catch (error) {
    const errorMsg = getErrorMessage(error);
    console.error(LOG_PREFIX, 'failed:', error);
    showGlobalNotification(
      'error',
      t('selectionRef.failed', { defaultValue: '引用失败' }, 'chatV2'),
      errorMsg,
    );
    return { success: false, error: errorMsg };
  }
}

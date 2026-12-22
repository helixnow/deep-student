/**
 * 事件来源所在的学习桌面窗口 id（WindowShell 根节点带 data-window-id）。
 * 引用跳转（pdf-ref:open / media-ref:open）把它带给 WorkbenchEventBridge，
 * 资源窗才能开在来源窗旁边而不是盖住它（UX 审计 L1）。经典壳 / 不在窗口内 → undefined。
 */
export function resolveSourceWindowId(target: EventTarget | null | undefined): string | undefined {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return undefined;
  const owner = target.closest('[data-window-id], [data-wb-window-id]');
  const id = owner?.getAttribute('data-window-id') || owner?.getAttribute('data-wb-window-id');
  return id || undefined;
}

export interface ChatPreviewSource {
  sourceWindowId?: string;
  sourceSessionId?: string;
  sourceMessageId?: string;
}

/** Resolve before awaiting a file lookup. A session can be mounted in several windows. */
export function resolveChatPreviewSource(target: EventTarget | null | undefined): ChatPreviewSource {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return {};
  const sourceWindowId = resolveSourceWindowId(target);
  const sourceSessionId = target.closest('[data-wb-chat-session]')?.getAttribute('data-wb-chat-session');
  const sourceMessageId = target.closest('[data-chat-message-id]')?.getAttribute('data-chat-message-id');
  return {
    ...(sourceWindowId && { sourceWindowId }),
    ...(sourceSessionId && { sourceSessionId }),
    ...(sourceMessageId && { sourceMessageId }),
  };
}

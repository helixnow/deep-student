import { useLayoutEffect } from 'react';
import { subscribePreviewRemoval } from '@/events/previewLifetime';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import { useViewStore } from '@/stores/viewStore';
import type { MindmapEmbedHost } from '@/shared/mindmap/embedHost';
import { cancelMindmapInstanceTarget, publishMindmapNodeTarget } from '@/features/mindmap/nodeTargetBridge';
import type { MindMapViewType } from '@/features/mindmap/types';

export const MOBILE_MINDMAP_HOST_ID = 'chat-mindmap';

/** 仅移动端聊天正文提供编辑器宿主，其他复用 Markdown 的页面仍只显示原有预览。 */
export const mobileMindmapHost: MindmapEmbedHost = {
  id: MOBILE_MINDMAP_HOST_ID,
  open: ({ id, title, nodeHint, view }) => openChatMindmap(id, title, nodeHint, MOBILE_MINDMAP_HOST_ID, view),
};

/** 由右屏持有请求生命周期，避免虚拟列表回收引用卡片时中断正在打开的导图。 */
export function useMobileMindmapTargetLifetime(sessionId: string | null, openId?: string) {
  useLayoutEffect(() => {
    if (!openId) return;
    const cancel = () => cancelMindmapInstanceTarget(`${MOBILE_MINDMAP_HOST_ID}:${openId}`);
    // 保活右屏会在同一会话内沿用同一个 ID。只取消未兑现的目标，新的点击仍可重新定位。
    const offSpace = useStudySpaceStore.subscribe((next, prev) => {
      if (next.activeSpaceId !== prev.activeSpaceId) cancel();
    });
    const offView = useViewStore.subscribe((next, prev) => {
      if (next.currentView !== prev.currentView) cancel();
    });
    const offRemove = subscribePreviewRemoval(openId, cancel);
    return () => {
      offSpace();
      offView();
      offRemove();
      cancel();
    };
  }, [sessionId, openId]);
}

export function openChatMindmap(id: string, title?: string, text?: string, host?: string | null, view?: MindMapViewType) {
  if (text || view) {
    publishMindmapNodeTarget({
      mindmapId: id,
      text,
      ...(host && { storeInstanceId: `${host}:${id}`, view }),
    });
  }
  window.dispatchEvent(new CustomEvent('CHAT_OPEN_ATTACHMENT_PREVIEW', {
    detail: { id, type: 'mindmap', title },
  }));
}

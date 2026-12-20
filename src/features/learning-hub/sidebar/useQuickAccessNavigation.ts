import { useCallback, useEffect } from 'react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import type { QuickAccessType } from '../stores/finderStore';
import type { LearningHubSidebarProps } from '../types';
import { LEARNING_HUB_QUICK_ACCESS_EVENT, takePendingLearningHubQuickAccess } from '../navigation/quickAccessRequest';
import type { SidebarT } from './sidebarConstants';

/** 快捷入口导航（点击「AI 记忆」直接打开 MemoryView 应用视图）+ 消费外部快捷入口请求 */
export function useQuickAccessNavigation({
  quickAccessNavigate,
  onNotesRequest,
  mode,
  sessionActive,
}: {
  enterFolder?: (folderId: string, folderName?: string, folderPath?: string) => Promise<void>;
  quickAccessNavigate: (type: QuickAccessType) => void;
  onNotesRequest?: (dueOnly: boolean) => void;
  t?: SidebarT;
  mode: LearningHubSidebarProps['mode'];
  sessionActive: boolean | undefined;
}) {
  const handleQuickAccessNavigate = useCallback(async (type: QuickAccessType, dueNotesOnly = false) => {
    if (type === 'notes') onNotesRequest?.(dueNotesOnly);
    quickAccessNavigate(type);
  }, [quickAccessNavigate, onNotesRequest]);

  // 外部请求打开某个快捷入口：只由全屏访达在本桶执行（同上面注册「活跃访达」的条件）
  const handlesQuickAccessRequests = mode !== 'canvas' && sessionActive !== false;
  const consumeRequest = useCallback(() => {
    const requested = takePendingLearningHubQuickAccess();
    if (requested) void handleQuickAccessNavigate(requested.type, requested.dueNotesOnly);
  }, [handleQuickAccessNavigate]);
  useEffect(() => {
    if (handlesQuickAccessRequests) consumeRequest();
  }, [handlesQuickAccessRequests, consumeRequest]);
  useEventRegistry(handlesQuickAccessRequests ? [{
    target: 'window',
    type: LEARNING_HUB_QUICK_ACCESS_EVENT,
    listener: consumeRequest,
  }] : [], [handlesQuickAccessRequests, consumeRequest]);

  return handleQuickAccessNavigate;
}

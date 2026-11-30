import { useCallback, useEffect } from 'react';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import type { QuickAccessType } from '../stores/finderStore';
import type { LearningHubSidebarProps } from '../types';
import { LEARNING_HUB_QUICK_ACCESS_EVENT, takePendingLearningHubQuickAccess } from '../navigation/quickAccessRequest';
import type { SidebarT } from './sidebarConstants';

/** 快捷入口导航（点击「AI 记忆」直接打开 MemoryView 应用视图）+ 消费外部快捷入口请求 */
export function useQuickAccessNavigation({
  quickAccessNavigate,
  mode,
  sessionActive,
}: {
  enterFolder?: (folderId: string, folderName?: string, folderPath?: string) => Promise<void>;
  quickAccessNavigate: (type: QuickAccessType) => void;
  t?: SidebarT;
  mode: LearningHubSidebarProps['mode'];
  sessionActive: boolean | undefined;
}) {
  const handleQuickAccessNavigate = useCallback(async (type: QuickAccessType) => {
    quickAccessNavigate(type);
  }, [quickAccessNavigate]);

  // 外部请求打开某个快捷入口：只由全屏访达在本桶执行（同上面注册「活跃访达」的条件）
  const handlesQuickAccessRequests = mode !== 'canvas' && sessionActive !== false;
  useEffect(() => {
    if (!handlesQuickAccessRequests) return;
    const requested = takePendingLearningHubQuickAccess();
    if (requested) void handleQuickAccessNavigate(requested);
    // 只在成为全屏访达时消费一次挂起请求；之后的请求走事件
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [handlesQuickAccessRequests]);
  useEventRegistry(handlesQuickAccessRequests ? [{
    target: 'window',
    type: LEARNING_HUB_QUICK_ACCESS_EVENT,
    listener: () => {
      const requested = takePendingLearningHubQuickAccess();
      if (requested) void handleQuickAccessNavigate(requested);
    },
  }] : [], [handlesQuickAccessRequests, handleQuickAccessNavigate]);

  return handleQuickAccessNavigate;
}

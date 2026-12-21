import { useState, useLayoutEffect, useCallback } from 'react';
import type {
  GlobalNotificationAction,
  GlobalNotificationBorderTone,
  GlobalNotificationIconMode,
  GlobalNotificationPayload,
  GlobalNotificationProgressMode,
  GlobalNotificationType,
} from '../components/UnifiedNotification';

// 扩展为支持多个通知
export interface UnifiedNotificationItem {
  id: string;
  type: 'success' | 'error' | 'info' | 'warning';
  message: string;
  title?: string;
  action?: GlobalNotificationAction;
  borderTone?: GlobalNotificationBorderTone;
  icon?: GlobalNotificationIconMode;
  progress?: GlobalNotificationProgressMode;
  count: number;
  updatedAt: number;
  dedupeKey: string;
  replaceKey?: string;
}

/**
 * 同屏最多保留的通知条数。
 * 批量操作失败等场景可能瞬间产生大量通知，无上限堆叠会在移动端小屏
 * 占满整个视口（甚至盖住统一顶栏与输入栏）。超出上限时淘汰最旧的一条；
 * 相同内容已经由 dedupeKey 聚合为 count 计数，不受此上限影响。
 */
const MAX_STACKED_NOTIFICATIONS = 4;

const createNotificationDedupeKey = (
  type: GlobalNotificationType,
  message: string,
  title?: string,
  action?: GlobalNotificationAction,
  borderTone?: GlobalNotificationBorderTone,
  icon?: GlobalNotificationIconMode,
  progress?: GlobalNotificationProgressMode
): string => JSON.stringify({
  type,
  message,
  title: title || '',
  action: action?.label || '',
  borderTone: borderTone || 'status',
  icon: icon ?? 'auto',
  progress: progress === true ? true : 'auto',
});

export const useUnifiedNotification = () => {
  const [notifications, setNotifications] = useState<UnifiedNotificationItem[]>([]);

  // 显示通知 → 新增到队列（带 replaceKey 时原子替换同键的在途/旧状态通知）
  const showNotification = useCallback((
    type: GlobalNotificationType,
    message: string,
    title?: string,
    action?: GlobalNotificationAction,
    borderTone?: GlobalNotificationBorderTone,
    icon?: GlobalNotificationIconMode,
    progress?: GlobalNotificationProgressMode,
    replaceKey?: string
  ) => {
    const updatedAt = Date.now();
    const dedupeKey = createNotificationDedupeKey(type, message, title, action, borderTone, icon, progress);
    const normalizedReplaceKey = replaceKey?.trim() || undefined;
    const id = `un-${Date.now()}-${Math.random().toString(36).substr(2, 8)}`;
    setNotifications(prev => {
      // 同文案的撤销/重试可能属于不同资源。仅同一替换范围和同一操作才能合并。
      const existing = prev.find(n =>
        n.replaceKey === normalizedReplaceKey &&
        n.dedupeKey === dedupeKey &&
        n.action?.onClick === action?.onClick
      );
      if (existing) {
        return prev.map(n => n === existing
          ? { ...n, action, borderTone, icon, progress, count: n.count + 1, updatedAt }
          : n);
      }

      const remaining = normalizedReplaceKey
        ? prev.filter(n => n.replaceKey !== normalizedReplaceKey)
        : prev;
      const next = [
        {
          id, type, message, title, action, borderTone, icon, progress, count: 1, updatedAt,
          dedupeKey, replaceKey: normalizedReplaceKey,
        },
        ...remaining,
      ];
      // 超出堆叠上限时淘汰最旧的通知（数组尾部）
      return next.length > MAX_STACKED_NOTIFICATIONS
        ? next.slice(0, MAX_STACKED_NOTIFICATIONS)
        : next;
    });
    return id;
  }, []);

  // 旧动作可在同一次 React 批处理中重发通知并结束。只移除触发关闭的那一版。
  const removeNotification = useCallback((id: string, count?: number) => {
    setNotifications(prev => prev.filter(n => n.id !== id || (count != null && n.count !== count)));
  }, []);

  // 便捷方法
  const showSuccess = useCallback((message: string, title?: string) => {
    showNotification('success', message, title);
  }, [showNotification]);

  const showError = useCallback((message: string, title?: string) => {
    showNotification('error', message, title);
  }, [showNotification]);

  const showInfo = useCallback((message: string, title?: string) => {
    showNotification('info', message, title);
  }, [showNotification]);

  const showWarning = useCallback((message: string, title?: string) => {
    showNotification('warning', message, title);
  }, [showNotification]);

  // 容器挂在视图之后，需在视图的首轮 useEffect 发布通知之前就绪。
  useLayoutEffect(() => {
    const handleGlobalNotification = (event: CustomEvent<GlobalNotificationPayload>) => {
      if (!event.detail) return;
      const { type, message, title, action, borderTone, icon, progress, replaceKey } = event.detail;
      showNotification(type, message, title, action, borderTone, icon, progress, replaceKey);
    };

    window.addEventListener('showGlobalNotification', handleGlobalNotification as EventListener);

    return () => {
      window.removeEventListener('showGlobalNotification', handleGlobalNotification as EventListener);
    };
  }, [showNotification]);

  return {
    notifications,
    showNotification,
    removeNotification,
    showSuccess,
    showError,
    showInfo,
    showWarning
  };
};

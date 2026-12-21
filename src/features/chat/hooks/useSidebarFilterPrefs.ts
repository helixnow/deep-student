import { isSubagentSession } from '@/shared/chat/sessionVisibility';
import { DEFAULT_SIDEBAR_FILTER_PREFS, type SidebarFilterPrefs } from '@/stores/sidebarFilterPrefs';
import type { ChatSession } from '../types/session';

export { isVisibleHistorySession } from '@/shared/chat/sessionVisibility';
export { DEFAULT_SIDEBAR_FILTER_PREFS, useSidebarFilterPrefs, type SidebarFilterPrefs } from '@/stores/sidebarFilterPrefs';

/** 当前偏好是否偏离默认配置（用于过滤按钮的激活态指示） */
export function isSidebarFilterModified(prefs: SidebarFilterPrefs): boolean {
  return prefs.showSubagentSessions !== DEFAULT_SIDEBAR_FILTER_PREFS.showSubagentSessions;
}

/**
 * 按过滤偏好筛选侧栏会话列表（SSOT）。
 * 注意：不过滤「当前会话」本身——子代理会话被打开时主区只读视图不受影响，
 * 仅列表不再展示。
 */
export function filterSidebarSessions(
  sessions: ChatSession[],
  prefs: SidebarFilterPrefs,
): ChatSession[] {
  if (prefs.showSubagentSessions) {
    return sessions;
  }
  return sessions.filter(
    (session) =>
      !isSubagentSession({
        sessionId: session.id,
        mode: session.mode,
        metadata: session.metadata ?? null,
      }),
  );
}

/**
 * 学习空间分组操作跨壳握手（foundation 层，供侧栏 UI 与聊天页共同引用）。
 *
 * 当用户在侧边栏其他视图下点击「新建学习空间」「编辑分组」等动作时：
 * - 若 ChatV2Page 尚未挂载或初始加载尚未完成，先挂起最新一条意图并派发标准事件；
 * - ChatV2Page 完成初始加载后通过 replayPendingChatGroupAction() 重放；
 * - 若已挂载的 ChatV2Page 直接消费了即时事件，调用 invalidatePendingChatGroupAction() 防止重复执行。
 */

export interface PendingChatGroupAction {
  action: 'create-group' | 'create-session' | 'rename-group' | 'edit-group' | 'archive-group';
  groupId?: string | null;
  /** Only a confirmed removal may replace the corresponding active chat. */
  replacingSessionId?: string;
  /** Other rows with pending removal commands must not become the replacement. */
  pendingRemovalIds?: string[];
  group?: unknown;
}

let pendingGroupAction: PendingChatGroupAction | null = null;
let groupActionReadyCount = 0;

export function dispatchChatGroupActionEvent(detail: PendingChatGroupAction): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent('modern-sidebar:group-action', { detail }));
}

export function requestChatGroupAction(detail: PendingChatGroupAction): void {
  if (groupActionReadyCount <= 0) {
    pendingGroupAction = detail;
  }
  dispatchChatGroupActionEvent(detail);
}

export function invalidatePendingChatGroupAction(): void {
  pendingGroupAction = null;
}

export function markChatGroupActionReady(): () => void {
  groupActionReadyCount += 1;
  const action = pendingGroupAction;
  pendingGroupAction = null;
  if (action) {
    dispatchChatGroupActionEvent(action);
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    groupActionReadyCount = Math.max(0, groupActionReadyCount - 1);
  };
}

export function resetPendingChatGroupActionForTest(): void {
  pendingGroupAction = null;
  groupActionReadyCount = 0;
}

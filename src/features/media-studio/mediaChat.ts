/** 在用户确认发送前，将课程和问题交给同一个新对话。 */
import i18n from 'i18next';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import type { ReferenceToChatParams, ReferenceToChatResult } from '@/features/learning-hub/useReferenceToChat';
import { isChatPageReady, requestChatNewSession } from '@/shared/pendingChatNavigation';
import { isWorkbenchHostEnabled, launchWorkbenchApp } from '@/shared/workbenchHost';
import { useViewStore } from '@/stores/viewStore';
import { setChatHandoffReturnView } from '@/utils/chatHandoffReturn';

export interface StartMediaChatOptions {
  resourceId: string;
  name: string;
  mimeType?: string;
  size?: number;
  /** 预填指令；缺省只开新对话并附上引用 */
  prompt?: string;
  referenceToChat: (params: ReferenceToChatParams) => Promise<ReferenceToChatResult>;
}

let pending: {
  resourceId: string;
  content: string;
  controller: AbortController;
  result: Promise<boolean>;
} | undefined;

export function startMediaChat(options: StartMediaChatOptions): Promise<boolean> {
  // textarea.value 会把多行字幕的 CRLF/CR 统一成 LF，预填确认与草稿比较也用同一格式。
  const content = options.prompt?.trim() ? options.prompt.replace(/\r\n?/g, '\n') : '';
  // 练习、问答和字幕选段可从不同组件进入。同一操作只投递一次，新的操作取代旧的。
  if (pending?.resourceId === options.resourceId && pending.content === content) return pending.result;
  pending?.controller.abort();
  const controller = new AbortController();
  const result = deliverMediaChat(options, content, controller.signal).finally(() => {
    if (pending?.controller === controller) pending = undefined;
  });
  pending = { resourceId: options.resourceId, content, controller, result };
  return result;
}

async function deliverMediaChat(
  options: StartMediaChatOptions,
  content: string,
  signal: AbortSignal,
): Promise<boolean> {
  const origin = useViewStore.getState().currentView;
  if (origin !== 'chat-v2') setChatHandoffReturnView(origin);
  // 同 useCrossFeatureHandoffs 先打开单例壳。否则无窗口时工作台会另建会话并覆盖预填。
  const workbench = isWorkbenchHostEnabled();
  if (workbench) launchWorkbenchApp({ typeId: 'chat', reason: 'api' });

  const interrupted = () => {
    if (!signal.aborted) showGlobalNotification('warning', i18n.t('notes:reference.to_chat_failed'), options.name);
    return false;
  };

  // 同步绑定确认时的会话，异步加载聊天能力前就开始观察切换。
  async function attachToDraft(sessionId: string): Promise<boolean> {
    const store = sessionManager.peek(sessionId);
    if (!store) return interrupted();

    let left = false;
    const unsubscribe = sessionManager.subscribe((event) => {
      // 重开聊天页可能选中同一个缓存草稿，初始化期间的选择不属于之前的投递。
      if (event.type === 'current-session-changed' && (event.sessionId !== sessionId || !isChatPageReady())) {
        left = true;
      }
    });
    // 经典壳离开聊天后会保活同一个页面和会话，不能只检查 store 是否还存在。
    const unsubscribeView = useViewStore.subscribe((next, previous) => {
      if (!workbench && previous.currentView === 'chat-v2' && next.currentView !== 'chat-v2') left = true;
    });
    const ownsSession = () => !signal.aborted && !left && isChatPageReady()
      && workbench === isWorkbenchHostEnabled()
      && sessionManager.getCurrentSessionId() === sessionId && sessionManager.peek(sessionId) === store;
    try {
      if (!ownsSession()) return interrupted();
      const { restoreDraftSession, isChatDraftReady, skillRegistry, COURSE_STUDY_SKILL_ID } =
        await import('@/features/chat');
      if (!ownsSession()) return interrupted();
      const canAttach = () => {
        const state = store.getState();
        return ownsSession() && isChatDraftReady(store)
          && state.sessionStatus === 'idle' && !state.activeBlockIds.size && !state.messageOrder.length
          && state.inputValue === content
          && !state.attachments.length && !state.unsentDrafts?.length
          && !state.pendingContextRefs.some(ref => !ref.isSticky && !ref.autoLoaded);
      };

      // 仅附课程时可能在聊天组件挂载之前确认，必须先恢复指定草稿，不能另建或改投。
      if (!store.getState().isDataLoaded) await restoreDraftSession(store, signal);
      if (!canAttach()) return interrupted();

      if (!skillRegistry.isSkillsLoaded()) {
        await skillRegistry.waitForSkillsLoaded();
        if (!canAttach()) return interrupted();
      }
      try {
        await store.getState().activateSkill(COURSE_STUDY_SKILL_ID);
      } catch (error: unknown) {
        console.warn('[media-studio] activate course-study skill failed:', error);
      }
      if (!canAttach()) return interrupted();
      const result = await options.referenceToChat({
        sourceType: 'file',
        sourceId: options.resourceId,
        target: { sessionId, canAttach },
        metadata: {
          title: options.name,
          ...(options.mimeType ? { mimeType: options.mimeType } : {}),
          ...(typeof options.size === 'number' ? { size: options.size } : {}),
        },
      });
      // VFS 错误由引用入口报告。只有目标失效时由这里提示，避免重复通知。
      if (!result.success && !result.error) return interrupted();
      return result.success;
    } finally {
      unsubscribe();
      unsubscribeView();
    }
  }

  return new Promise<boolean>((resolve) => {
    requestChatNewSession({
      content,
      attachmentOnly: !content,
      signal,
      onPrefillResult: (ok, id) => resolve(ok && id ? attachToDraft(id) : interrupted()),
    });
  });
}

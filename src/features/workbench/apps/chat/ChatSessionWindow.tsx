/**
 * ChatSessionWindow — 单会话 multi 实例窗口
 *
 * instanceKey = sessionId，一会话一窗（workbenchBus 按 instanceKey 去重聚焦）。
 * 渲染面复用 ChatSessionSurface（P7/O16：store 按 sessionId 隔离、
 * adapter 引用计数、隐藏窗口流式暂停与拖缩暂停都在 surface 内），
 * 因此与 Chat 单例窗口（全局 currentSessionId）互不干扰——
 * 同一会话同时出现在两个窗口时共享同一 store，消息流实时同步。
 *
 * 标题从会话 store 同步；store 未建立（surface 冷启动、ChatContainer
 * 尚未 getOrCreate）时监听 session-created 再绑定。
 */
import React, { useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { useEventRegistry } from '@/hooks/useEventRegistry';
import type { AppWindowProps } from '../../core/types';
import { sessionManager } from '@/features/chat/core/session/sessionManager';
import { getSessionTitleText } from '@/features/chat/utils/sessionTitle';
import {
  getRememberedWorkshopSessionTitle,
  WORKSHOP_SESSION_TITLE_READY_EVENT,
} from '@/features/plugin-workshop';
import { ChatSessionSurface } from './ChatSessionSurface';
import { useChatTitlebarSlot } from './useChatTitlebarSlot';

function extractPayloadTitle(payload: unknown): string {
  if (!payload || typeof payload !== 'object') return '';
  const raw = (payload as Record<string, unknown>).title;
  return typeof raw === 'string' ? raw.trim() : '';
}

function extractWorkshopMetadataTitle(
  metadata: Record<string, unknown> | null | undefined,
  t: (key: string, opts?: Record<string, unknown>) => string,
  isZh: boolean,
): string {
  const rawWorkshop = metadata?.dstuWorkshop;
  if (!rawWorkshop || typeof rawWorkshop !== 'object') return '';
  const kind = (rawWorkshop as Record<string, unknown>).kind;
  if (kind === 'modify') {
    const fallback = isZh ? '修改插件' : 'Modify Plugin';
    const key = 'plugin_manager:workshop.sessionTitle.modify';
    const translated = t(key, { defaultValue: fallback }).trim();
    return translated && translated !== key ? translated : fallback;
  }
  const fallback = isZh ? '插件工坊' : 'Plugin Workshop';
  const key = 'plugin_manager:workshop.sessionTitle.create';
  const translated = t(key, { defaultValue: fallback }).trim();
  return translated && translated !== key ? translated : fallback;
}

function isGenericUntitledChatTitle(title: string, fallback: string): boolean {
  const normalized = title.trim();
  if (!normalized) return true;
  if (normalized === fallback) return true;
  return normalized === '新对话' || normalized.toLowerCase() === 'new chat';
}

export const ChatSessionWindow: React.FC<AppWindowProps> = ({
  windowId,
  instanceKey,
  launchPayload,
  isActive,
  isVisible,
  isSuspended = false,
  renderThrottleMs = 0,
  onTitleChange,
}) => {
  const { t, i18n } = useTranslation(['workbench', 'plugin_manager']);
  const titlebarTarget = useChatTitlebarSlot(windowId);
  const sessionId = instanceKey;
  const resolvedLanguage = i18n?.resolvedLanguage ?? i18n?.language;
  const isZh = (resolvedLanguage ?? 'zh-CN').toLowerCase().startsWith('zh');
  const defaultUntitled = isZh ? '新对话' : 'New Chat';
  const rawFallback = t('workbench:apps.chat.untitledSession', { defaultValue: defaultUntitled }).trim();
  const fallback =
    rawFallback && rawFallback !== 'workbench:apps.chat.untitledSession'
      ? rawFallback
      : defaultUntitled;

  useEffect(() => {
    const payloadTitle = extractPayloadTitle(launchPayload);

    if (!sessionId) {
      onTitleChange(payloadTitle || fallback);
      return;
    }

    let disposed = false;
    let storeUnsubscribe: (() => void) | null = null;
    let managerUnsubscribe: (() => void) | null = null;

    const resolveFallbackTitle = (metadata?: Record<string, unknown> | null): string => {
      const remembered = getRememberedWorkshopSessionTitle(sessionId);
      if (remembered) return remembered;
      const metaTitle = extractWorkshopMetadataTitle(metadata, t, isZh);
      if (metaTitle) return metaTitle;
      return payloadTitle || fallback;
    };

    const bindTitle = (): boolean => {
      const store = sessionManager.get(sessionId);
      if (!store) return false;
      const applyTitle = () => {
        const state = store.getState();
        const storeTitle = getSessionTitleText(state.title, '');
        if (!isGenericUntitledChatTitle(storeTitle, fallback)) {
          onTitleChange(storeTitle);
        } else {
          onTitleChange(resolveFallbackTitle(state.sessionMetadata));
        }
      };
      applyTitle();
      storeUnsubscribe = store.subscribe((state, previousState) => {
        if (state.title !== previousState.title || state.sessionMetadata !== previousState.sessionMetadata) {
          applyTitle();
        }
      });
      return true;
    };

    onTitleChange(resolveFallbackTitle());
    const bound = bindTitle();
    if (!bound) {
      managerUnsubscribe = sessionManager.subscribe((event) => {
        if (event.type === 'session-created' && event.sessionId === sessionId) {
          if (bindTitle()) {
            managerUnsubscribe?.();
            managerUnsubscribe = null;
          }
        }
      });
    }

    // 若内存 store 尚未同步真实会话标题（例如插件工坊刚创建会话、尚未走完历史加载），主动从宿主读取一次标题
    const currentStore = sessionManager.get(sessionId);
    const currentStoreTitle = currentStore ? getSessionTitleText(currentStore.getState().title, '') : '';
    const hasRealStoreTitle = !isGenericUntitledChatTitle(currentStoreTitle, fallback);
    if (!hasRealStoreTitle && typeof invoke === 'function') {
      void Promise.resolve(
        invoke<{ title?: string | null } | null>('chat_v2_get_session', { sessionId }),
      )
        .then((session) => {
          if (disposed || !session) return;
          const persistedTitle = getSessionTitleText(session.title, '');
          if (isGenericUntitledChatTitle(persistedTitle, fallback)) return;
          const liveStore = sessionManager.get(sessionId);
          const liveTitle = liveStore ? getSessionTitleText(liveStore.getState().title, '') : '';
          if (liveStore && isGenericUntitledChatTitle(liveTitle, fallback)) {
            liveStore.setState({ title: persistedTitle });
          } else if (!liveStore) {
            onTitleChange(persistedTitle);
          }
        })
        .catch(() => {
          // 离线/单测无 Tauri IPC 桥时静默忽略，保留回退标题
        });
    }

    return () => {
      disposed = true;
      storeUnsubscribe?.();
      managerUnsubscribe?.();
    };
  }, [sessionId, launchPayload, onTitleChange, t, isZh, fallback]);

  const handleWorkshopTitleReady = useCallback(
    (event: Event) => {
      if (!sessionId) return;
      const detail = (event as CustomEvent<{ sessionId?: string; title?: string }>).detail;
      if (!detail || detail.sessionId !== sessionId || !detail.title?.trim()) return;
      const store = sessionManager.get(sessionId);
      const existing = store ? getSessionTitleText(store.getState().title, '') : '';
      if (isGenericUntitledChatTitle(existing, fallback)) {
        onTitleChange(detail.title.trim());
      }
    },
    [sessionId, onTitleChange, fallback],
  );

  useEventRegistry(
    sessionId
      ? [
          {
            target: 'window',
            type: WORKSHOP_SESSION_TITLE_READY_EVENT,
            listener: handleWorkshopTitleReady,
          },
        ]
      : [],
    [sessionId, handleWorkshopTitleReady],
  );

  // multi 应用无 instanceKey 不应发生（showInLauncher: false，入口都带会话）；
  // 防御性兜底给出可读空态而非白屏
  if (!sessionId) {
    return (
      <div
        className="flex h-full w-full items-center justify-center bg-background text-sm text-muted-foreground"
        data-wb-chat-session-window-empty
      >
        {t('workbench:apps.chatSession.missingSession')}
      </div>
    );
  }

  return (
    <div
      className="h-full min-h-0 w-full min-w-0 overflow-hidden bg-background"
      data-wb-chat-session-window={sessionId}
    >
      <ChatSessionSurface
        sessionId={sessionId}
        titlebarTarget={titlebarTarget}
        isActive={isActive}
        isVisible={isVisible}
        isSuspended={isSuspended}
        renderThrottleMs={renderThrottleMs}
        className="h-full"
      />
    </div>
  );
};

export default ChatSessionWindow;

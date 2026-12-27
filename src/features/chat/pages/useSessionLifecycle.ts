import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { CHAT_EVENTS, dispatchChatEvent } from '@/events/chat';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { invoke } from '@tauri-apps/api/core';
import { buildFileAccept } from '@/utils/fileAccept';
import { pickWebViewFiles } from '@/utils/pickWebViewFiles';
import { queueChatInputFiles } from '../context/chatInputInbox';
import {
  ATTACHMENT_IMAGE_EXTENSIONS,
  ATTACHMENT_IMAGE_MAX_SIZE,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_MAX_COUNT,
  formatFileSize,
  isAttachmentImageName,
} from '../core/constants';
import { sessionManager } from '../core/session/sessionManager';
import { restoreDraftSession } from '../adapters/restoreDraftSession';
import { getAdapterErrorFlag } from '../adapters/errors/adapterErrorChannel';
import { globalSessionDraftLru } from '../components/input-bar/composerDraftAndPaste';
import { readComposerDraft, readPastedContents, writeComposerDraft } from '@/shared/chat/composerDraftStorage';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import type { ChatSession } from '../types/session';
import { retainSessionListStore, useSessionListStore } from '../stores/sessionListStore';
import { debugLog } from '@/debug-panel/debugMasterSwitch';
import { getSuperAgentSessionId, useSuperAgentEnabledStore } from '@/stores/superAgentEnabledStore';
import { useStudySpaceStore } from '@/stores/studySpaceStore';
import type { TFunction } from 'i18next';
import {
  buildHiddenDraftSessionMetadata,
  getDraftSessionScope,
  getHiddenDraftSessionScope,
  getStoredDraftSessionId,
  clearHiddenDraftSessionId,
  DRAFT_SESSION_METADATA_KEY,
  isLocalDraftPlaceholder,
} from './draftSession';
import { getOrCreateHiddenDraftSession } from './ensureActiveChatSession';
import { replaceRemovedSession } from './replaceRemovedSession';
import { commitSessionRemoval } from '../utils/sessionRemoval';
import {
  clearLastActiveSessionId,
  clearLastActiveSessionIdIfMatches,
  readLastActiveSessionId,
} from '@/shared/chat/sessionStorage';
import {
  persistLastActiveSessionId,
  pickFallbackResumableSessionId,
  pickPendingDraftSessionId,
  pickStartupHistorySessionId,
  isResumableSession,
} from './lastActiveSession';
import { awaitChatPrefillRender, peekPendingChatNavigation, type NewSessionPrefill } from '../navigation/pendingChatNavigation';

const console = debugLog as Pick<typeof debugLog, 'log' | 'warn' | 'error' | 'info' | 'debug'>;
const STARTUP_DRAFT_FALLBACK_TIMEOUT_MS = 4_000;

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Startup draft timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

const emitSessionListUpdated = () => {
  window.dispatchEvent(new CustomEvent('chat-v2:sessions-updated'));
};

export interface UseSessionLifecycleDeps {
  currentSessionId: string | null;
  currentSessionIdRef?: React.MutableRefObject<string | null>;
  selectionEpochRef?: React.MutableRefObject<number>;
  earlyNewSessionIntentRef?: React.MutableRefObject<boolean>;
  setSessions: React.Dispatch<React.SetStateAction<ChatSession[]>>;
  setCurrentSessionId: (id: string | null | ((prev: string | null) => string | null)) => void;
  setIsLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setTotalSessionCount: React.Dispatch<React.SetStateAction<number | null>>;
  setUngroupedSessionCount: React.Dispatch<React.SetStateAction<number | null>>;
  setIsInitialLoading: React.Dispatch<React.SetStateAction<boolean>>;
  sessionsRef: React.MutableRefObject<ChatSession[]>;
  t: TFunction<any, any>;
  LAST_SESSION_KEY: string;
}

export function useSessionLifecycle(deps: UseSessionLifecycleDeps) {
  const {
    currentSessionId,
    setSessions, setCurrentSessionId, setIsLoading, setTotalSessionCount,
    setUngroupedSessionCount, setIsInitialLoading, sessionsRef,
    t, LAST_SESSION_KEY,
  } = deps;

  const fallbackCurrentSessionIdRef = useRef<string | null>(currentSessionId);
  fallbackCurrentSessionIdRef.current = currentSessionId;
  const currentSessionIdRef = deps.currentSessionIdRef ?? fallbackCurrentSessionIdRef;

  const fallbackSelectionEpochRef = useRef(0);
  const selectionEpochRef = deps.selectionEpochRef ?? fallbackSelectionEpochRef;

  const fallbackEarlyNewSessionIntentRef = useRef(false);
  const earlyNewSessionIntentRef = deps.earlyNewSessionIntentRef ?? fallbackEarlyNewSessionIntentRef;

  const pendingFocus = useRef<{ sessionId?: string; cancel: () => void } | null>(null);
  useLayoutEffect(() => {
    const request = pendingFocus.current;
    if (request?.sessionId && request.sessionId !== currentSessionId) request.cancel();
  }, [currentSessionId]);
  useLayoutEffect(() => () => pendingFocus.current?.cancel(), []);

  const prepareInputFocus = useCallback((signal?: AbortSignal) => {
    pendingFocus.current?.cancel();
    // ChatV2Page owns the main chat surface. A detached window may show the very same session.
    const main = document.querySelector('[data-wb-chat-app]');
    const active = document.querySelector('[data-wb-window-id][data-focused="true"] [data-wb-chat-session]');
    const surface = main ?? (active?.closest('[data-wb-chat-session-window]') ? null : active);
    const shell = surface?.closest<HTMLElement>('[data-wb-window-id]');
    let frame: number | undefined;
    let timer: number | undefined;
    const cancel = () => {
      if (pendingFocus.current !== request) return;
      pendingFocus.current = null;
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      unregisterListeners();
    };
    // WindowShell moves focus to its root on activation. Any other focus change wins,
    // including the first successful attempt and a control subsequently dismissed.
    const onFocus = (event: FocusEvent) => {
      if (event.target !== shell) cancel();
    };
    const request: { sessionId?: string; cancel: () => void } = { cancel };
    const unregisterListeners = registerEventEntries([
      { target: 'document', type: 'focusin', listener: onFocus as EventListener, options: true },
      { target: 'document', type: 'pointerdown', listener: cancel, options: true },
      { target: 'document', type: 'keydown', listener: cancel, options: true },
    ]);
    pendingFocus.current = request;
    signal?.addEventListener('abort', cancel, { once: true });

    return {
      schedule(sessionId: string) {
        if (pendingFocus.current !== request) return;
        request.sessionId = sessionId;
        // Selecting the new draft itself advances the epoch.
        const epoch = selectionEpochRef.current;
        const attempt = () => {
          if (pendingFocus.current !== request) return;
          if (signal?.aborted || selectionEpochRef.current !== epoch || sessionManager.getCurrentSessionId() !== sessionId
            || (main && !main.isConnected) || (shell && (!shell.isConnected || shell.dataset.minimized === 'true'))) {
            cancel();
            return;
          }
          if (shell && shell.dataset.focused !== 'true') return;
          dispatchChatEvent(CHAT_EVENTS.FOCUS_INPUT, { sessionId, windowId: shell?.dataset.wbWindowId, immediate: true });
        };
        frame = requestAnimationFrame(attempt);
        timer = window.setTimeout(() => {
          if (pendingFocus.current !== request) return;
          if (frame !== undefined) cancelAnimationFrame(frame);
          // A shell can still be inert on the timeout tick. Recheck ownership on the next paint.
          frame = requestAnimationFrame(() => {
            attempt();
            cancel();
          });
        }, 120);
      },
      discardIfUnused() {
        if (!request.sessionId) cancel();
      },
    };
  }, [selectionEpochRef]);

  const countRequest = useRef(0);
  const deleting = useRef(new Set<string>());
  useEffect(() => {
    const release = retainSessionListStore();
    const pending = deleting.current;
    const epoch = selectionEpochRef;
    return () => {
      epoch.current++;
      countRequest.current++;
      pending.clear();
      release();
    };
  }, [selectionEpochRef]);

  const loadUngroupedCount = useCallback(async () => {
    const request = ++countRequest.current;
    try {
      const count = await invoke<number>('chat_v2_count_sessions', {
        status: 'active',
        groupId: '',
      });
      if (request === countRequest.current) setUngroupedSessionCount(count);
    } catch (error) {
      if (request !== countRequest.current) return;
      console.error('[ChatV2Page] Failed to load ungrouped count:', getErrorMessage(error));
    }
  }, [setUngroupedSessionCount]);

  const promotions = useRef(new Map<string, Promise<boolean>>());
  const promoteHiddenDraftSession = useCallback(async (
    sessionId: string,
    metadata: Record<string, unknown> | null | undefined,
    keepActive = true,
  ) => {
    const draftScope = getHiddenDraftSessionScope(metadata);
    if (!draftScope) return false;
    const existing = promotions.current.get(sessionId);
    if (existing) return existing;

    const promotion = (async () => {
      try {
        const promotedSession = await invoke<ChatSession>('chat_v2_update_session_settings', {
          sessionId,
          settings: { metadataPatch: { [DRAFT_SESSION_METADATA_KEY]: null } },
        });

        sessionManager.get(sessionId)?.setState({
          sessionMetadata: promotedSession.metadata ?? null,
        });
        clearHiddenDraftSessionId(draftScope, sessionId);
        if (keepActive && currentSessionIdRef.current === sessionId) {
          persistLastActiveSessionId(sessionId, LAST_SESSION_KEY, {
            mode: promotedSession.mode,
            metadata: promotedSession.metadata,
          });
        }
        setSessions((prev) => [promotedSession, ...prev.filter((session) => session.id !== sessionId)]);
        setTotalSessionCount((prev) => (prev !== null ? prev + 1 : null));
        if (!promotedSession.groupId) {
          void loadUngroupedCount();
        }
        emitSessionListUpdated();
        return true;
      } catch (error) {
        console.warn('[ChatV2Page] Failed to promote hidden draft session:', getErrorMessage(error));
        return false;
      }
    })().finally(() => promotions.current.delete(sessionId));
    promotions.current.set(sessionId, promotion);
    return promotion;
  }, [LAST_SESSION_KEY, currentSessionIdRef, loadUngroupedCount, setSessions, setTotalSessionCount]);

  // 创建新会话（使用全局科目）- 提前定义用于 useMobileHeader
  const createSession = useCallback(async (
    groupId?: string,
    prefill?: NewSessionPrefill & { files?: File[] },
  ) => {
    // 显式「新会话」意图：递增选择纪元以阻止尚未完成的 loadSessions 覆盖本次操作，
    // 同时清理 lastActiveSessionId，确保刷新时不会违背用户意愿强行跳回旧会话。
    const focus = prepareInputFocus(prefill?.signal);
    const epoch = ++selectionEpochRef.current;
    clearLastActiveSessionId(LAST_SESSION_KEY);

    const initialSpace = useStudySpaceStore.getState().activeSpaceId;
    const targetGroupId = groupId ?? initialSpace ?? undefined;
    const targetScope = getDraftSessionScope('chat', targetGroupId ?? null);
    const activeId = currentSessionIdRef.current;
    const active = activeId ? sessionManager.peek(activeId)?.getState() : undefined;
    const localPlaceholder = isLocalDraftPlaceholder(activeId);
    const sameDraft = !localPlaceholder && getHiddenDraftSessionScope(active?.sessionMetadata) === targetScope;
    const draftId = sameDraft ? activeId : getStoredDraftSessionId(targetScope);
    let delivered = false;
    let loading = false;
    const stale = () => epoch !== selectionEpochRef.current || prefill?.signal?.aborted
      || useStudySpaceStore.getState().activeSpaceId !== initialSpace;
    const occupied = (id: string) => {
      const state = sessionManager.peek(id)?.getState();
      const local = prefill && globalSessionDraftLru.getDraft(id);
      return Boolean(state?.inputValue || state?.attachments.length || state?.unsentDrafts?.length
        || state?.pendingContextRefs.some((ref) => !ref.isSticky && !ref.autoLoaded)
        || (prefill && (local?.text || local?.attachments.length || local?.pastedPills.length
          || readComposerDraft(id) || readPastedContents(id).length)));
    };
    const canFill = (id: string) => {
      const state = sessionManager.getOrCreate(id).getState();
      return !prefill?.signal?.aborted && !occupied(id) && !state.messageOrder.length
        && state.sessionStatus === 'idle' && !state.activeBlockIds.size
        && getAdapterErrorFlag(id)?.code !== 'session_load_failed';
    };
    const fill = (id: string) => {
      if (!prefill || !canFill(id)) return;
      const store = sessionManager.getOrCreate(id);
      awaitChatPrefillRender(id, prefill, () => {
        // 输入框未确认前取消，只撤回这次写进空草稿的原文。用户的编辑和发送优先。
        const state = store.getState();
        if (sessionManager.peek(id) !== store || state.inputValue !== prefill.content
          || state.sessionStatus !== 'idle' || state.messageOrder.length || state.attachments.length
          || state.unsentDrafts?.length || state.pendingContextRefs.some((ref) => !ref.isSticky && !ref.autoLoaded)) return;
        const local = globalSessionDraftLru.getDraft(id);
        if (local?.text === prefill.content && !local.pastedPills.length && !local.attachments.length) {
          globalSessionDraftLru.deleteDraft(id);
        }
        if (readComposerDraft(id) === prefill.content) writeComposerDraft(id, '');
        state.setInputValue('');
      });
      if (prefill.content) store.getState().setInputValue(prefill.content);
      if (prefill.files?.length) queueChatInputFiles(id, prefill.files);
      delivered = true;
    };
    try {
      if (stale()) return;
      // 恢复结束后再次核对草稿归属，避免覆盖已变更的会话。
      if (prefill && draftId) {
        if (isLocalDraftPlaceholder(draftId)) return;
        const store = sessionManager.getOrCreate(draftId);
        if (!store.getState().isDataLoaded) {
          await restoreDraftSession(store, prefill.signal);
        }
        if (stale() || sessionManager.peek(draftId) !== store || !store.getState().isDataLoaded
          || getAdapterErrorFlag(draftId)?.code === 'session_load_failed'
          || getHiddenDraftSessionScope(store.getState().sessionMetadata) !== targetScope) return;
      }
      const draft = draftId ? sessionManager.peek(draftId)?.getState() : undefined;
      const hasDraft = draftId && occupied(draftId);
      if (sameDraft && !hasDraft && activeId) {
        fill(activeId);
        return;
      }

      loading = true;
      setIsLoading(true);
      if (draftId && draft && hasDraft && getHiddenDraftSessionScope(draft.sessionMetadata) === targetScope) {
        const existing = promotions.current.get(draftId);
        if (!existing) await draft.saveSession();
        if (stale()) return;
        const promoted = await (existing ?? promoteHiddenDraftSession(draftId, draft.sessionMetadata, false));
        if (stale()) return;
        if (!promoted) {
          if (!prefill?.files) showGlobalNotification('error', t('page.createSessionFailed'));
          return;
        }
      }
      const request = getOrCreateHiddenDraftSession(targetGroupId);
      const session = localPlaceholder
        ? await awaitWithTimeout(request, STARTUP_DRAFT_FALLBACK_TIMEOUT_MS)
        : await request;
      if (stale()) return;
      // 查询期间用户可能添加了附件、引用或输入。拒绝时保持当前选择。
      if (prefill && !canFill(session.id)) return;
      setCurrentSessionId(session.id);
      if (currentSessionIdRef.current === session.id) fill(session.id);
      focus.schedule(session.id);
    } catch (error) {
      console.error('[ChatV2Page] Failed to create session:', getErrorMessage(error));
      if (!prefill?.files) showGlobalNotification('error', t('page.createSessionFailed'));
    } finally {
      focus.discardIfUnused();
      if (!delivered && prefill?.files && !stale()) {
        showGlobalNotification('error', t('page.createAnalysisSessionFailed'));
      }
      if (loading) setIsLoading(false);
      if (!delivered) prefill?.onPrefillResult?.(false);
    }
  }, [
    LAST_SESSION_KEY,
    currentSessionIdRef,
    prepareInputFocus,
    promoteHiddenDraftSession,
    selectionEpochRef,
    setCurrentSessionId,
    setIsLoading,
    t,
  ]);

  // 分析插件已退役。把原图交给指定会话的输入框，沿用附件上传、重试和草稿恢复。
  const analysisPicker = useRef<AbortController | null>(null);
  useEffect(() => () => analysisPicker.current?.abort(), []);
  const createAnalysisSession = useCallback(async () => {
    if (analysisPicker.current) return;
    const controller = new AbortController();
    analysisPicker.current = controller;
    const epoch = selectionEpochRef.current;
    const sourceId = currentSessionIdRef.current;
    const space = useStudySpaceStore.getState().activeSpaceId;
    try {
      const files = await pickWebViewFiles(
        true,
        buildFileAccept(ATTACHMENT_IMAGE_TYPES, ATTACHMENT_IMAGE_EXTENSIONS),
        { signal: controller.signal },
      );
      if (!files.length || controller.signal.aborted || epoch !== selectionEpochRef.current
        || sourceId !== currentSessionIdRef.current || space !== useStudySpaceStore.getState().activeSpaceId) return;
      if (files.length > ATTACHMENT_MAX_COUNT || files.some((file) =>
        !file.size || file.size > ATTACHMENT_IMAGE_MAX_SIZE
        || !(ATTACHMENT_IMAGE_TYPES.includes(file.type)
          || ((!file.type || file.type === 'application/octet-stream') && isAttachmentImageName(file.name))))) {
        showGlobalNotification('warning', t('page.analysisImagesInvalid', {
          count: ATTACHMENT_MAX_COUNT,
          size: formatFileSize(ATTACHMENT_IMAGE_MAX_SIZE),
        }));
        return;
      }

      await createSession(space ?? undefined, {
        content: t('page.analysisPrompt'),
        files,
        signal: controller.signal,
      });
    } catch (error) {
      console.error('[ChatV2Page] Failed to select images:', getErrorMessage(error));
      if (!controller.signal.aborted) showGlobalNotification('error', t('page.createAnalysisSessionFailed'));
    } finally {
      analysisPicker.current = null;
    }
  }, [createSession, currentSessionIdRef, selectionEpochRef, t]);

  // ========== 移动端状态 ==========
  // 🚀 性能优化：使用 useDeferredValue 实现乐观更新
  // - currentSessionId 立即更新（侧边栏高亮立即响应）
  // - deferredSessionId 延迟更新（ChatContainer 重渲染在后台进行）
  const loadSessions = useCallback(async () => {
    const startSelectionEpoch = selectionEpochRef.current;
    const storedLastSessionId = readLastActiveSessionId(LAST_SESSION_KEY);
    const pendingNavAtStart = peekPendingChatNavigation();
    const shouldEagerlyPrepareDraft =
      !storedLastSessionId
      || earlyNewSessionIntentRef.current
      || pendingNavAtStart !== null;

    const initialSpaceId = useStudySpaceStore.getState().activeSpaceId;

    // ★ 性能（首屏瀑布消除）：无待恢复历史会话（或已有显式新会话/导航意图）时，
    // 启动 draft 获取与列表加载并行发起；有待恢复会话时延迟到确实回退时再创建，
    // 避免每次刷新恢复历史会话都多发一次后端 draft IPC。
    const draftSessionPromise: Promise<ChatSession> | null = shouldEagerlyPrepareDraft
      ? getOrCreateHiddenDraftSession(initialSpaceId)
      : null;
    // 列表加载失败走 catch 分支时，这里的错误由下方 await 统一处理；
    // 提前挂一个空 catch 防止 unhandled rejection 噪音
    draftSessionPromise?.catch(() => {});

    const hasActiveUserChoice = () =>
      selectionEpochRef.current !== startSelectionEpoch
      || currentSessionIdRef.current !== null;

    // 会话列表失败和正常启动共用一次草稿请求。选择空间不会改变会话选择纪元，
    // 因此每次跨过 IPC 都要重新确认归属，旧空间返回的草稿只留在它自己的缓存里。
    const openStartupDraft = async (preferRecent: boolean, explicitNew: boolean) => {
      while (!hasActiveUserChoice()) {
        const groupId = useStudySpaceStore.getState().activeSpaceId;
        if (preferRecent && !explicitNew) {
          const fallback = pickFallbackResumableSessionId(useSessionListStore.getState().sessions, groupId);
          if (fallback) {
            setCurrentSessionId(fallback);
            return;
          }
        }
        const request = draftSessionPromise && groupId === initialSpaceId
          ? draftSessionPromise
          : getOrCreateHiddenDraftSession(groupId);
        let draft: ChatSession | undefined;
        try {
          draft = await awaitWithTimeout(request, STARTUP_DRAFT_FALLBACK_TIMEOUT_MS);
        } catch (error) {
          console.warn('[ChatV2Page] Failed to create startup draft session:', getErrorMessage(error));
        }
        if (hasActiveUserChoice()) return;
        if (useStudySpaceStore.getState().activeSpaceId !== groupId) {
          preferRecent = true;
          continue;
        }
        const target = draft?.id ?? pickFallbackResumableSessionId(useSessionListStore.getState().sessions, groupId);
        if (target) {
          setCurrentSessionId(target);
          return;
        }

        const placeholderId = `draft_local_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const placeholder = sessionManager.getOrCreate(placeholderId, { mode: 'chat' });
        placeholder.setState({
          groupId,
          sessionMetadata: buildHiddenDraftSessionMetadata(null, getDraftSessionScope('chat', groupId)),
        });
        setCurrentSessionId(placeholderId);
        // 超时请求晚到时，只可替换原空间里尚未被编辑的占位会话。
        request.then((resolved) => {
          const state = placeholder.getState();
          if (currentSessionIdRef.current === placeholderId && useStudySpaceStore.getState().activeSpaceId === groupId
            && !state.messageOrder.length && !state.inputValue && !state.attachments.length
            && !state.pendingContextRefs.length && !state.unsentDrafts?.length) {
            setCurrentSessionId(resolved.id);
          }
        }).catch(() => {});
        return;
      }
    };

    try {
      // Sidebar and page join one cached/in-flight list request. Counts are
      // independent: a failed count must not discard an otherwise usable list.
      const [listResult, totalCount] = await Promise.allSettled([
        useSessionListStore.getState().ensureLoaded(),
        invoke<number>('chat_v2_count_sessions', { status: 'active' }),
        loadUngroupedCount(),
      ]);
      if (listResult.status === 'rejected') throw listResult.reason;
      const allSessions = useSessionListStore.getState().sessions;
      if (totalCount.status === 'fulfilled') setTotalSessionCount(totalCount.value);

      // 竞态保护：异步列表加载期间用户已主动切换会话或点击「新会话」时，绝不覆盖用户选择
      if (hasActiveUserChoice()) {
        return;
      }

      const pendingNav = peekPendingChatNavigation();
      const hasExplicitNewSessionIntent =
        earlyNewSessionIntentRef.current || pendingNav?.kind === 'new-session';
      const explicitNavigation = hasExplicitNewSessionIntent || pendingNav?.kind === 'session';

      if (hasExplicitNewSessionIntent) {
        earlyNewSessionIntentRef.current = false;
        clearLastActiveSessionId(LAST_SESSION_KEY);
      }

      // Explicit navigation takes precedence over an externally prepared draft.
      const currentId = sessionManager.getCurrentSessionId();
      let sessionToSelect = explicitNavigation ? null : pickPendingDraftSessionId(
        currentId ? sessionManager.peek(currentId)?.getState() : undefined,
        useStudySpaceStore.getState().activeSpaceId,
      );

      // A valid last session can be outside the first page. Verify it before
      // falling back, then read the selected space again after the lookup.
      if (!explicitNavigation && !sessionToSelect) {
        const storedId = readLastActiveSessionId(LAST_SESSION_KEY);
        let stored = allSessions.find((session) => session.id === storedId);
        if (storedId && !stored) {
          try {
            const fetched = await invoke<ChatSession | null>('chat_v2_get_session', { sessionId: storedId });
            if (hasActiveUserChoice()) return;
            if (fetched?.id === storedId && isResumableSession(fetched)) {
              stored = fetched;
              setSessions((prev) => (prev.some((item) => item.id === fetched.id) ? prev : [fetched, ...prev]));
            } else {
              clearLastActiveSessionIdIfMatches(storedId, LAST_SESSION_KEY);
            }
          } catch (error) {
            // 暂时读不到历史记录不能证明它已删除，保留下次启动的恢复机会。
            console.warn('[ChatV2Page] Failed to verify last session:', getErrorMessage(error));
            if (hasActiveUserChoice()) return;
          }
        } else if (stored && !isResumableSession(stored)) {
          clearLastActiveSessionIdIfMatches(storedId, LAST_SESSION_KEY);
          stored = undefined;
        }
        sessionToSelect = pickStartupHistorySessionId(
          useSessionListStore.getState().sessions,
          stored,
          initialSpaceId,
          useStudySpaceStore.getState().activeSpaceId,
        );
      }

      if (sessionToSelect) {
        setCurrentSessionId(sessionToSelect);
      } else {
        await openStartupDraft(false, explicitNavigation);
      }
    } catch (error) {
      console.error('[ChatV2Page] Failed to load sessions:', getErrorMessage(error));
      showGlobalNotification('error', t('page.loadSessionsFailed'));
      await openStartupDraft(true, earlyNewSessionIntentRef.current || peekPendingChatNavigation() !== null);
    } finally {
      setIsInitialLoading(false);
    }
  }, [
    LAST_SESSION_KEY,
    currentSessionIdRef,
    earlyNewSessionIntentRef,
    selectionEpochRef,
    setCurrentSessionId,
    setIsInitialLoading,
    setTotalSessionCount,
    loadUngroupedCount,
    t,
  ]);

  // The page and sidebar share pagination and its in-flight guard as well.
  const loadMoreSessions = useCallback(async () => {
    try {
      await useSessionListStore.getState().loadMoreUngrouped();
    } catch {
      showGlobalNotification('warning', t('page.loadMoreSessionsFailed'));
    }
  }, [t]);

  const beginSessionReplacement = useCallback(() => {
    const removed = currentSessionIdRef.current;
    setCurrentSessionId(null);
    const epoch = selectionEpochRef.current;
    // With a standalone React state setter the render can still be pending.
    return () => selectionEpochRef.current === epoch &&
      (currentSessionIdRef.current === null || currentSessionIdRef.current === removed);
  }, [currentSessionIdRef, selectionEpochRef, setCurrentSessionId]);

  const deleteSession = useCallback(
    async (sessionId: string) => {
      if (deleting.current.has(sessionId)) return;
      deleting.current.add(sessionId);
      const isDeletingSuperSession = sessionId === getSuperAgentSessionId();
      const epoch = selectionEpochRef.current;
      const canReplace = () => deleting.current.has(sessionId)
        && currentSessionIdRef.current === sessionId && selectionEpochRef.current === epoch;
      try {
        await invoke('chat_v2_delete_session', { sessionId });
        // A second deletion can resolve before React commits the first list update.
        sessionsRef.current = sessionsRef.current.filter(item => item.id !== sessionId);
        commitSessionRemoval(sessionId, 'delete', setSessions, LAST_SESSION_KEY);
        emitSessionListUpdated();
        setTotalSessionCount(prev => prev === null ? null : Math.max(0, prev - 1));
        void loadUngroupedCount();

        const stillSelected = isDeletingSuperSession && canReplace() ? beginSessionReplacement() : canReplace;
        const selectReplacement = (id: string | null) =>
          setCurrentSessionId(previous => previous === sessionId || previous === null ? id : previous);
        const replacementId = isDeletingSuperSession
          ? (await useSuperAgentEnabledStore.getState().refresh())?.sessionId
          : null;
        if (!stillSelected()) return;
        if (replacementId && replacementId !== sessionId) {
          selectReplacement(replacementId);
          return;
        }
        await replaceRemovedSession({
          isCurrent: stillSelected,
          beginWaiting: isDeletingSuperSession ? undefined : beginSessionReplacement,
          sessions: () => sessionsRef.current,
          pendingRemoval: deleting.current,
          getDraft: getOrCreateHiddenDraftSession,
          select: selectReplacement,
        });
      } catch (error) {
        console.error('[ChatV2Page] Failed to delete session:', getErrorMessage(error));
        showGlobalNotification('error', t('page.deleteSessionFailed'));
      } finally {
        deleting.current.delete(sessionId);
      }
    },
    [
      loadUngroupedCount, LAST_SESSION_KEY, sessionsRef, currentSessionIdRef, selectionEpochRef, beginSessionReplacement,
      setCurrentSessionId, setSessions, setTotalSessionCount, t,
    ]
  );

  // 🆕 2026-01-20: 点击 Worker Agent 查看输出 - 切换到对应会话
  const handleViewAgentSession = useCallback((agentSessionId: string) => {
    console.log('[ChatV2Page] Switching to agent session:', agentSessionId);
    setCurrentSessionId(agentSessionId);
  }, [setCurrentSessionId]);

  return {
    loadUngroupedCount,
    createSession,
    createAnalysisSession,
    loadSessions,
    loadMoreSessions,
    deleteSession,
    beginSessionReplacement,
    getOrCreateHiddenDraftSession,
    promoteHiddenDraftSession,
    handleViewAgentSession,
  };
}

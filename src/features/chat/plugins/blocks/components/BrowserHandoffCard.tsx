/**
 * Chat V2 - 浏览器人机交接（Handoff）原位联动卡片
 *
 * 当浏览器工具返回 `waiting_user`（密码/验证码/登录墙/人工接管）时，
 * 在聊天流原位呈现克制的单层引导条，提供：
 * 1. 「切到浏览器窗口」— 唤起/聚焦内置学习浏览器；
 * 2. 「我已完成，继续」— 调用会话级 `resumeAgentControl`（或底层恢复接口兜底）并派发原地续跑事件。
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, CheckCircle, CircleNotch, HandPalm } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { dispatchTypedEvent } from '@/events';
import { useEventRegistry, type EventRegistryEntry } from '@/hooks/useEventRegistry';
import {
  BROWSER_APP_TYPE_ID,
  BROWSER_HANDBACK_RESUME_CHAT_EVENT,
  focusBrowserContentApi,
  resumeBrowserAgentControlApi,
  showBrowserContentWindow,
  useBrowserSessionStore,
} from '@/features/browser';
import * as workbenchHost from '@/shared/workbenchHost';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import { isMobilePlatform } from '@/utils/platform';
import { openUrl } from '@/utils/urlOpener';

function safeIsWorkbenchHostEnabled(): boolean {
  try {
    return typeof workbenchHost.isWorkbenchHostEnabled === 'function'
      ? workbenchHost.isWorkbenchHostEnabled()
      : true;
  } catch {
    return true;
  }
}

export type BrowserHandoffReasonKind = 'password' | 'captcha' | 'login' | 'default';

export interface BrowserHandoffFallbackContext {
  chatSessionId?: string;
  messageId?: string;
  variantId?: string | null;
  blockId?: string;
  toolCallId?: string;
  url?: string;
}

export interface BrowserHandoffData {
  reasonKind: BrowserHandoffReasonKind;
  message?: string;
  url?: string;
  urlHost?: string;
  sessionId?: string;
  handoffId?: string | null;
  chatSessionId?: string;
  messageId?: string;
  variantId?: string | null;
  blockId?: string | null;
  toolCallId?: string | null;
  tabId?: string | null;
  origin?: string | null;
  handbackResumed?: boolean;
}

export interface BrowserHandoffCardProps {
  data: BrowserHandoffData;
  /** 可选覆盖：切换到浏览器窗口 */
  onSwitchToBrowser?: () => void | Promise<void>;
  /** 可选覆盖：用户完成手动操作后交回助手继续 */
  onResume?: () => void | Promise<void>;
  className?: string;
}

const FALLBACK_HANDBACK_RESUME_EVENT = 'browser:handback-resume-chat';

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

function stripLeadingErrorCode(rawMessage: string): string {
  return rawMessage
    .replace(/^(?:USER_TAKEOVER|BROWSER_PASSWORD_BLOCKED|BROWSER_WAITING_USER)\s*:\s*/i, '')
    .trim();
}

function classifyReasonKind(
  code: string,
  reason: string,
  message: string,
): BrowserHandoffReasonKind {
  const combined = `${code} ${reason} ${message}`.toLowerCase();
  if (combined.includes('password') || combined.includes('otp') || combined.includes('密码')) {
    return 'password';
  }
  if (combined.includes('captcha') || combined.includes('verify') || combined.includes('验证码')) {
    return 'captcha';
  }
  if (combined.includes('login') || combined.includes('auth') || combined.includes('sso') || combined.includes('登录')) {
    return 'login';
  }
  return 'default';
}

/**
 * 从工具输出载荷或流式错误文本中识别浏览器 `waiting_user` / `USER_TAKEOVER` / 密码拦截与恢复状态。
 */
export function extractBrowserHandoffData(
  output: unknown,
  fallbackError?: string,
  fallbackContext?: BrowserHandoffFallbackContext,
): BrowserHandoffData | null {
  const outer = asRecord(output);
  const data = outer ? (asRecord(outer.result) ?? outer) : null;
  const waitingReason = data
    ? (asRecord(data.waiting_user_reason) ?? asRecord(data.waitingUserReason))
    : null;

  const status = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
  const errorPrefixMatch = typeof fallbackError === 'string'
    ? /^(USER_TAKEOVER|BROWSER_PASSWORD_BLOCKED|BROWSER_WAITING_USER)\b/i.exec(fallbackError.trim())
    : null;

  const reasonCode = firstNonEmptyString(
    data?.reason_code,
    data?.reasonCode,
    data?.error_code,
    data?.errorCode,
    data?.code,
    outer?.reason_code,
    outer?.error_code,
    waitingReason?.kind === 'browser_takeover' ? 'USER_TAKEOVER' : undefined,
    errorPrefixMatch?.[1],
  ) ?? '';

  const upperCode = reasonCode.toUpperCase();
  const handbackResumed =
    data?.handback_resumed === true
    || data?.handbackResumed === true
    || status === 'resumed_after_user_takeover';

  const isHandoff =
    handbackResumed
    || status === 'waiting_user'
    || data?.waiting_user === true
    || data?.handoff_required === true
    || waitingReason?.kind === 'browser_takeover'
    || upperCode === 'USER_TAKEOVER'
    || upperCode === 'BROWSER_PASSWORD_BLOCKED'
    || upperCode === 'BROWSER_WAITING_USER'
    || Boolean(errorPrefixMatch);

  if (!isHandoff) return null;

  const rawReason = typeof data?.reason === 'string' ? data.reason.trim() : '';
  const rawMessage = firstNonEmptyString(
    data?.message,
    waitingReason?.message,
    fallbackError,
  ) ?? '';
  const cleanedMessage = stripLeadingErrorCode(rawMessage) || stripLeadingErrorCode(rawReason) || undefined;

  const origin = firstNonEmptyString(data?.origin, waitingReason?.origin);
  const url = firstNonEmptyString(
    data?.url,
    waitingReason?.url,
    origin,
    fallbackContext?.url,
  );
  const sessionId = firstNonEmptyString(
    data?.session_id,
    data?.sessionId,
    data?.browser_session_id,
    data?.browserSessionId,
    waitingReason?.browserSessionId,
    waitingReason?.sessionId,
  );
  const handoffId = firstNonEmptyString(
    data?.handoff_id,
    data?.handoffId,
    waitingReason?.handoffId,
  );
  const chatSessionId = firstNonEmptyString(
    data?.chat_session_id,
    data?.chatSessionId,
    fallbackContext?.chatSessionId,
  );
  const messageId = firstNonEmptyString(
    data?.message_id,
    data?.messageId,
    fallbackContext?.messageId,
  );
  const variantId = firstNonEmptyString(
    data?.variant_id,
    data?.variantId,
    fallbackContext?.variantId ?? undefined,
  );
  const blockId = firstNonEmptyString(
    data?.block_id,
    data?.blockId,
    fallbackContext?.blockId,
  );
  const toolCallId = firstNonEmptyString(
    data?.tool_call_id,
    data?.toolCallId,
    fallbackContext?.toolCallId,
  );
  const tabId = firstNonEmptyString(
    data?.tab_id,
    data?.tabId,
    waitingReason?.tabId,
  );

  const result: BrowserHandoffData = {
    reasonKind: classifyReasonKind(reasonCode, rawReason, rawMessage),
    message: handbackResumed ? undefined : cleanedMessage,
    url,
    urlHost: url ? extractUrlHost(url) : undefined,
    sessionId,
  };

  if (handoffId !== undefined) result.handoffId = handoffId;
  if (chatSessionId !== undefined) result.chatSessionId = chatSessionId;
  if (messageId !== undefined) result.messageId = messageId;
  if (variantId !== undefined) result.variantId = variantId;
  if (blockId !== undefined) result.blockId = blockId;
  if (toolCallId !== undefined) result.toolCallId = toolCallId;
  if (tabId !== undefined) result.tabId = tabId;
  if (origin !== undefined) result.origin = origin;
  if (handbackResumed) result.handbackResumed = true;

  return result;
}

export const BrowserHandoffCard: React.FC<BrowserHandoffCardProps> = ({
  data,
  onSwitchToBrowser,
  onResume,
  className,
}) => {
  const { t } = useTranslation('chatV2');
  const [switching, setSwitching] = useState(false);
  const [resuming, setResuming] = useState(false);
  const [resumed, setResumed] = useState(() => Boolean(data.handbackResumed));
  const resumeLockRef = useRef(false);
  const handbackEventName = BROWSER_HANDBACK_RESUME_CHAT_EVENT || FALLBACK_HANDBACK_RESUME_EVENT;

  useEffect(() => {
    if (data.handbackResumed) {
      setResumed(true);
    }
  }, [data.handbackResumed]);

  // 订阅浏览器侧顶栏「交回 AI 继续」派发的续跑事件，保持聊天卡与浏览器窗口双向同步
  const eventEntries = useMemo<EventRegistryEntry[]>(() => [
    {
      target: 'window',
      type: handbackEventName,
      listener: (event: Event) => {
        const detail = (event as CustomEvent<Record<string, unknown> | undefined>).detail;
        if (!detail) return;
        const eventHandoffId = firstNonEmptyString(detail.handoffId);
        const eventBlockId = firstNonEmptyString(detail.blockId);
        const eventChatSessionId = firstNonEmptyString(detail.chatSessionId);
        if (data.handoffId && eventHandoffId) {
          if (data.handoffId === eventHandoffId) setResumed(true);
          return;
        }
        if (data.blockId && eventBlockId) {
          if (data.blockId === eventBlockId) setResumed(true);
          return;
        }
        if (!data.handoffId && !data.blockId && data.chatSessionId && eventChatSessionId && data.chatSessionId === eventChatSessionId) {
          setResumed(true);
        }
      },
    },
  ], [data.blockId, data.chatSessionId, data.handoffId, handbackEventName]);
  useEventRegistry(eventEntries, [eventEntries]);

  // 订阅 useBrowserSessionStore.pendingHandoff 状态变化（兼容单测部分 mock 场景）
  useEffect(() => {
    if (typeof useBrowserSessionStore?.subscribe !== 'function' || typeof useBrowserSessionStore?.getState !== 'function') {
      return undefined;
    }
    const matchesPending = (pending: { handoffId?: string | null; chatSessionId?: string | null } | null | undefined) => {
      if (!pending) return false;
      if (data.handoffId && pending.handoffId) return data.handoffId === pending.handoffId;
      if (data.chatSessionId && pending.chatSessionId) return data.chatSessionId === pending.chatSessionId;
      return false;
    };
    let sawMatchingPending = matchesPending(useBrowserSessionStore.getState().pendingHandoff);
    return useBrowserSessionStore.subscribe((nextState) => {
      if (matchesPending(nextState.pendingHandoff)) {
        sawMatchingPending = true;
      } else if (
        sawMatchingPending &&
        Boolean(nextState.sessionId) &&
        (!data.sessionId || nextState.sessionId === data.sessionId) &&
        nextState.controlMode === 'agent' &&
        !nextState.userTakeover &&
        !nextState.pendingHandoff &&
        !nextState.endedHandoffNotice
      ) {
        setResumed(true);
      }
    });
  }, [data.chatSessionId, data.handoffId]);

  const workbenchHostEnabled = safeIsWorkbenchHostEnabled();
  const hasDesktopBrowserSurface = !isMobilePlatform() && workbenchHostEnabled;
  const canSwitchInShell = Boolean(onSwitchToBrowser) || hasDesktopBrowserSurface;
  const canResumeInShell = Boolean(onResume) || hasDesktopBrowserSurface;

  const externalHttpUrl = useMemo(() => {
    const candidate = (data.url ?? '').trim();
    if (!candidate || !/^https?:\/\//i.test(candidate)) return null;
    try {
      const parsed = new URL(candidate);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : null;
    } catch {
      return null;
    }
  }, [data.url]);

  const promptText = (() => {
    if (!canSwitchInShell && !canResumeInShell) {
      return t('blocks.mcpTool.browserHandoff.unsupportedShellPrompt');
    }
    const customMsg = (data.message ?? '').trim();
    const looksLikeRawErrorCode =
      customMsg === ''
      || /^[A-Z0-9_]+:/u.test(customMsg)
      || /\b(?:USER_TAKEOVER|BROWSER_PASSWORD_BLOCKED|BridgeError|takeover)\b/i.test(customMsg);
    if (!looksLikeRawErrorCode) return customMsg;
    switch (data.reasonKind) {
      case 'password':
        return t('blocks.mcpTool.browserHandoff.passwordPrompt');
      case 'captcha':
        return t('blocks.mcpTool.browserHandoff.captchaPrompt');
      case 'login':
        return t('blocks.mcpTool.browserHandoff.loginPrompt');
      default:
        return t('blocks.mcpTool.browserHandoff.defaultPrompt');
    }
  })();

  const handleSwitchToBrowser = useCallback(async () => {
    if (switching) return;
    setSwitching(true);
    try {
      if (onSwitchToBrowser) {
        await onSwitchToBrowser();
      } else if (hasDesktopBrowserSurface) {
        workbenchHost.launchWorkbenchApp({ typeId: BROWSER_APP_TYPE_ID, reason: 'api' });
        await Promise.allSettled([showBrowserContentWindow(), focusBrowserContentApi()]);
      } else if (externalHttpUrl) {
        await openUrl(externalHttpUrl);
      }
    } catch (error: unknown) {
      showGlobalNotification(
        'error',
        t('blocks.mcpTool.browserHandoff.switchFailed', { error: getErrorMessage(error) }),
      );
    } finally {
      setSwitching(false);
    }
  }, [externalHttpUrl, hasDesktopBrowserSurface, onSwitchToBrowser, switching, t]);

  const handleResume = useCallback(async () => {
    if (resumeLockRef.current || resumed) return;
    resumeLockRef.current = true;
    setResuming(true);
    try {
      if (onResume) {
        await onResume();
      } else {
        if (!hasDesktopBrowserSurface) {
          return;
        }
        const storeState =
          typeof useBrowserSessionStore?.getState === 'function'
            ? useBrowserSessionStore.getState()
            : null;

        const dispatchResumeContinuationIfNeeded = (
          rawResult: unknown,
          alreadyDispatchedByStore: boolean,
        ) => {
          if (alreadyDispatchedByStore) return;
          const record = asRecord(rawResult);
          if (record?.resumed === false) return;

          const resolvedChatSessionId = firstNonEmptyString(
            record?.chatSessionId,
            record?.chat_session_id,
            data.chatSessionId,
          );
          const resolvedMessageId = firstNonEmptyString(
            record?.messageId,
            record?.message_id,
            data.messageId,
          );
          const resolvedSnapshot = typeof record?.snapshot === 'string' ? record.snapshot : '';
          if (!resolvedChatSessionId || !resolvedMessageId || !resolvedSnapshot) return;

          dispatchTypedEvent(handbackEventName as typeof BROWSER_HANDBACK_RESUME_CHAT_EVENT, {
            handoffId: firstNonEmptyString(record?.handoffId, record?.handoff_id, data.handoffId ?? undefined) ?? null,
            browserSessionId:
              firstNonEmptyString(
                record?.sessionId,
                record?.browserSessionId,
                data.sessionId,
                storeState?.sessionId ?? undefined,
              ) ?? '',
            chatSessionId: resolvedChatSessionId,
            messageId: resolvedMessageId,
            variantId: firstNonEmptyString(record?.variantId, record?.variant_id, data.variantId ?? undefined) ?? null,
            blockId: firstNonEmptyString(record?.blockId, record?.block_id, data.blockId ?? undefined) ?? null,
            toolCallId: firstNonEmptyString(record?.toolCallId, record?.tool_call_id, data.toolCallId ?? undefined) ?? null,
            tabId: firstNonEmptyString(record?.tabId, record?.tab_id, data.tabId ?? undefined) ?? null,
            origin: firstNonEmptyString(record?.origin, data.origin ?? undefined) ?? null,
            title: firstNonEmptyString(record?.title) ?? null,
            snapshot: resolvedSnapshot,
          });
        };

        const canUseStoreResume = Boolean(
          storeState?.sessionId
          && typeof storeState.resumeAgentControl === 'function'
          && (!data.sessionId || storeState.sessionId === data.sessionId),
        );

        if (canUseStoreResume && storeState) {
          const storeResult = await storeState.resumeAgentControl(data.chatSessionId ?? null);
          const latestStoreError = useBrowserSessionStore.getState().lastError;
          if (!storeResult && latestStoreError) {
            throw new Error(latestStoreError);
          }
          if (storeResult && storeResult.resumed === false) {
            throw new Error(latestStoreError ?? t('blocks.mcpTool.browserHandoff.defaultPrompt'));
          }
          const storeAlreadyDispatched = Boolean(
            storeResult?.resumed
            && storeResult.chatSessionId
            && storeResult.messageId
            && storeResult.snapshot,
          );
          dispatchResumeContinuationIfNeeded(storeResult, storeAlreadyDispatched);
        } else {
          const hasExplicitOptions = Boolean(
            data.sessionId || data.handoffId || data.chatSessionId || data.tabId,
          );
          const apiResult = hasExplicitOptions
            ? await resumeBrowserAgentControlApi({
                sessionId: data.sessionId ?? null,
                handoffId: data.handoffId ?? null,
                chatSessionId: data.chatSessionId ?? null,
                tabId: data.tabId ?? null,
                cancel: false,
              })
            : await resumeBrowserAgentControlApi();
          const apiRecord = asRecord(apiResult);
          if (apiRecord?.resumed === false) {
            throw new Error(
              firstNonEmptyString(apiRecord?.error, apiRecord?.reason)
                ?? t('blocks.mcpTool.browserHandoff.defaultPrompt'),
            );
          }
          dispatchResumeContinuationIfNeeded(apiResult, false);
        }
      }
      setResumed(true);
    } catch (error: unknown) {
      showGlobalNotification(
        'error',
        t('blocks.mcpTool.browserHandoff.resumeFailed', { error: getErrorMessage(error) }),
      );
    } finally {
      resumeLockRef.current = false;
      setResuming(false);
    }
  }, [data, handbackEventName, hasDesktopBrowserSurface, onResume, resumed, t]);

  return (
    <div
      data-testid="browser-handoff-card"
      role="status"
      aria-live="polite"
      className={cn(
        'rounded-lg border border-border/55 bg-muted/25 px-3 py-2.5 text-xs',
        className,
      )}
    >
      <div className="flex items-start gap-2">
        {resumed ? (
          <CheckCircle size={15} className="mt-0.5 shrink-0 text-success" />
        ) : (
          <HandPalm size={15} className="mt-0.5 shrink-0 text-foreground/80" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="font-medium text-foreground">
              {resumed
                ? t('blocks.mcpTool.browserHandoff.resumed')
                : t('blocks.mcpTool.browserHandoff.title')}
            </span>
            {data.urlHost && (
              <span
                className="min-w-0 max-w-[220px] truncate font-mono text-2xs text-muted-foreground"
                title={data.url ?? data.urlHost}
              >
                {data.urlHost}
              </span>
            )}
          </div>
          {!resumed && (
            <p className="m-0 leading-relaxed text-muted-foreground break-words">
              {promptText}
            </p>
          )}
        </div>
      </div>

      {!resumed && (canSwitchInShell || canResumeInShell || externalHttpUrl) && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-6">
          {canSwitchInShell ? (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={switching}
              onClick={() => void handleSwitchToBrowser()}
              className="gap-1.5 bg-background/70 text-foreground hover:bg-[var(--interactive-hover)]"
              data-testid="browser-handoff-switch-btn"
            >
              <ArrowSquareOut size={13} className="shrink-0" />
              <span className="min-w-0 truncate">
                {t('blocks.mcpTool.browserHandoff.switchToBrowser')}
              </span>
            </DsButton>
          ) : externalHttpUrl ? (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => void openUrl(externalHttpUrl)}
              className="gap-1.5 bg-background/70 text-foreground hover:bg-[var(--interactive-hover)]"
              data-testid="browser-handoff-open-external-btn"
            >
              <ArrowSquareOut size={13} className="shrink-0" />
              <span className="min-w-0 truncate">
                {t('blocks.mcpTool.browserHandoff.openInSystemBrowser')}
              </span>
            </DsButton>
          ) : null}

          {canResumeInShell && (
            <DsButton
              variant="ghost"
              size="sm"
              disabled={resuming}
              onClick={() => void handleResume()}
              className="gap-1.5 border border-border/60 bg-background text-foreground hover:bg-[var(--interactive-hover)]"
              data-testid="browser-handoff-resume-btn"
            >
              {resuming ? (
                <CircleNotch size={13} className="shrink-0 animate-spin" />
              ) : (
                <CheckCircle size={13} className="shrink-0" />
              )}
              <span className="min-w-0 truncate">
                {resuming
                  ? t('blocks.mcpTool.browserHandoff.resuming')
                  : t('blocks.mcpTool.browserHandoff.resumeContinue')}
              </span>
            </DsButton>
          )}
        </div>
      )}
    </div>
  );
};

export default BrowserHandoffCard;

/**
 * Chat V2 - 浏览器人机交接（Handoff）原位联动卡片
 *
 * 当浏览器工具返回 `waiting_user`（密码/验证码/登录墙/人工接管）时，
 * 在聊天流原位呈现克制的单层引导条，提供：
 * 1. 「切到浏览器窗口」— 唤起/聚焦内置学习浏览器；
 * 2. 「我已完成，继续」— 真实调用 resumeAgentControl 并回传结果。
 */

import React, { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowSquareOut, CheckCircle, CircleNotch, HandPalm } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  BROWSER_APP_TYPE_ID,
  focusBrowserContentApi,
  resumeBrowserAgentControlApi,
  showBrowserContentWindow,
} from '@/features/browser';
import { launchWorkbenchApp } from '@/shared/workbenchHost';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';

export type BrowserHandoffReasonKind = 'password' | 'captcha' | 'login' | 'default';

export interface BrowserHandoffData {
  reasonKind: BrowserHandoffReasonKind;
  message?: string;
  url?: string;
  urlHost?: string;
  sessionId?: string;
}

export interface BrowserHandoffCardProps {
  data: BrowserHandoffData;
  /** 可选覆盖：切换到浏览器窗口 */
  onSwitchToBrowser?: () => void | Promise<void>;
  /** 可选覆盖：用户完成手动操作后交回助手继续 */
  onResume?: () => void | Promise<void>;
  className?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function extractUrlHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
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
 * 从工具输出载荷中识别浏览器 `waiting_user` / `USER_TAKEOVER` / 密码拦截状态。
 */
export function extractBrowserHandoffData(output: unknown): BrowserHandoffData | null {
  const outer = asRecord(output);
  if (!outer) return null;
  const data = asRecord(outer.result) ?? outer;

  const status = typeof data.status === 'string' ? data.status.toLowerCase() : '';
  const reasonCode = [
    data.reason_code,
    data.reasonCode,
    data.error_code,
    data.errorCode,
    data.code,
    outer.reason_code,
    outer.error_code,
  ].find((item): item is string => typeof item === 'string' && item.trim().length > 0) ?? '';

  const upperCode = reasonCode.toUpperCase();
  const isHandoff =
    status === 'waiting_user'
    || data.waiting_user === true
    || data.handoff_required === true
    || upperCode === 'USER_TAKEOVER'
    || upperCode === 'BROWSER_PASSWORD_BLOCKED'
    || upperCode === 'BROWSER_WAITING_USER';

  if (!isHandoff) return null;

  const rawReason = typeof data.reason === 'string' ? data.reason.trim() : '';
  const rawMessage = typeof data.message === 'string' ? data.message.trim() : '';
  const url = typeof data.url === 'string' && data.url.trim() ? data.url.trim() : undefined;
  const sessionId =
    typeof data.session_id === 'string' && data.session_id.trim()
      ? data.session_id.trim()
      : typeof data.sessionId === 'string' && data.sessionId.trim()
        ? data.sessionId.trim()
        : undefined;

  return {
    reasonKind: classifyReasonKind(reasonCode, rawReason, rawMessage),
    message: rawMessage || rawReason || undefined,
    url,
    urlHost: url ? extractUrlHost(url) : undefined,
    sessionId,
  };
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
  const [resumed, setResumed] = useState(false);
  const resumeLockRef = useRef(false);

  const promptText = (() => {
    if (data.message) return data.message;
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
      } else {
        launchWorkbenchApp({ typeId: BROWSER_APP_TYPE_ID, reason: 'api' });
        await Promise.allSettled([showBrowserContentWindow(), focusBrowserContentApi()]);
      }
    } catch (error: unknown) {
      showGlobalNotification(
        'error',
        t('blocks.mcpTool.browserHandoff.switchFailed', { error: getErrorMessage(error) }),
      );
    } finally {
      setSwitching(false);
    }
  }, [onSwitchToBrowser, switching, t]);

  const handleResume = useCallback(async () => {
    if (resumeLockRef.current || resumed) return;
    resumeLockRef.current = true;
    setResuming(true);
    try {
      if (onResume) {
        await onResume();
      } else {
        await resumeBrowserAgentControlApi();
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
  }, [onResume, resumed, t]);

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

      {!resumed && (
        <div className="mt-2 flex flex-wrap items-center gap-2 pl-6">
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
        </div>
      )}
    </div>
  );
};

export default BrowserHandoffCard;

/**
 * 工具审批卡片组件（遗留）
 *
 * @deprecated 生产审批路径已收敛到 `input-bar/BlockingApprovalBar`（输入栏内联审批栏）。
 * 本组件不再挂载于任何生产渲染路径，仅因类型复用（`ApprovalRequestData` 被
 * `input-bar/types.ts` 引用）与既有测试保留。新特性请只加在 BlockingApprovalBar；
 * 待类型迁移到 core/types 后可整体删除本文件（需消息渲染/输入栏分区配合改
 * `components/index.ts` 与测试）。
 *
 * 超时语义已与 BlockingApprovalBar 对齐：后端是超时权威（emit approval_timeout），
 * 前端倒计时归零只进入禁用等待态，不再代发 reject。
 *
 * 设计文档：src/features/chat/docs/29-ChatV2-Agent能力增强改造方案.md 第 4.6 节
 */

import React, { useState, useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Check, X, Clock, Warning } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ApprovalArguments, ApprovalCommandTargets } from './ApprovalArguments';
import { useApprovalCountdown } from './useApprovalCountdown';
import { useApprovalInput } from '@/hooks/useApprovalInput';
import { approvalViewKey, useApprovalSubmission } from '@/hooks/useApprovalSubmission';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/shad/Card';
import { Badge } from '@/components/ui/shad/Badge';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  getExternalToolProviderName,
  getReadableToolName,
} from '@/features/chat/utils/toolDisplayName';
import { destructiveApprovalLabel, getLocalizedApprovalDescription } from '@/features/chat/utils/approvalDescription';
import type { PermissionPreset, ShellRuntimeApprovalScope } from '@/features/chat/core/types/store';

// ============================================================================
// 类型定义
// ============================================================================

export interface ApprovalRequestData {
  toolCallId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  sensitivity: 'low' | 'medium' | 'high';
  permissionPreset?: PermissionPreset;
  description: string;
  timeoutSeconds: number;
  expiresAt?: number;
  resolvedStatus?: 'approved' | 'rejected' | 'timeout' | 'expired' | 'error';
  resolvedReason?: string;
  runtimeScope?: ShellRuntimeApprovalScope;
}

export interface ToolApprovalCardProps {
  request: ApprovalRequestData;
  sessionId: string;
  className?: string;
}

// ============================================================================
// 组件实现
// ============================================================================

const decisionButton = '!h-auto min-h-8 min-w-[var(--touch-target-size)] !shrink !whitespace-normal !gap-1 !px-1.5 py-1 leading-tight [overflow-wrap:anywhere] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]';

export const ToolApprovalCard: React.FC<ToolApprovalCardProps> = props => {
  const { toolCallId, toolName, arguments: args, runtimeScope, expiresAt } = props.request;
  const key = approvalViewKey(props.sessionId, toolCallId, toolName, expiresAt, args, runtimeScope);
  return <ApprovalCardBody key={key} {...props} />;
};

function ApprovalCardBody({
  request,
  sessionId,
  className,
}: ToolApprovalCardProps) {
  const { t } = useTranslation(['chatV2', 'common']);
  const { phase, submission } = useApprovalSubmission(request, sessionId);
  const isResponding = phase === 'sending';
  const hasResponded = phase === 'sent';
  const remainingSeconds = useApprovalCountdown(
    request.toolCallId,
    request.resolvedStatus || hasResponded ? 0 : request.timeoutSeconds,
    request.expiresAt,
  );
  const destructiveLabel = destructiveApprovalLabel(request.toolName);
  const focusReject = request.sensitivity === 'high' || Boolean(destructiveLabel);
  const [isReasonOpen, setIsReasonOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const resolvedStatus = request.resolvedStatus;
  const isResolved = Boolean(resolvedStatus);
  // 倒计时归零：后端权威超时已（或即将）触发，前端只展示等待态
  const isTimedOutLocally = !isResolved && !hasResponded && request.timeoutSeconds > 0 && remainingSeconds <= 0;

  // 获取工具的国际化显示名称
  const source = request.runtimeScope?.toolSource;
  const displayToolName = useMemo(
    () => getReadableToolName(request.toolName, t, {
      providerName: source?.startsWith('mcp:') ? source.slice(4) : getExternalToolProviderName(request.arguments),
      source: source?.startsWith('mcp:') || source === 'mcp' ? 'external' : 'auto',
    }),
    [request.toolName, request.arguments, source, t]
  );
  const localizedDescription = useMemo(
    () => getLocalizedApprovalDescription(
      request.toolName,
      request.arguments,
      request.description,
      t,
      undefined,
      displayToolName,
    ),
    [request.toolName, request.arguments, request.description, t, displayToolName],
  );

  const shellScope = request.runtimeScope?.kind === 'shell' ? request.runtimeScope : null;
  const shellRootLabel = useMemo(() => {
    if (!shellScope) return '';
    if (shellScope.rootId === 'workspace') {
      return t('approval.workspaceRootLabel', { defaultValue: '默认学习文件夹' });
    }
    if (/^(fld|file)_[A-Za-z0-9_-]+$/i.test(shellScope.rootId)) {
      return t('approval.localFolderLabel', { defaultValue: '本地资料文件夹' });
    }
    return shellScope.rootId;
  }, [shellScope, t]);
  const shellCommandLabel = useMemo(() => {
    if (!shellScope) return '';
    if (shellScope.hasShellOperators || shellScope.usesScriptRunner) {
      return shellScope.commandPrefix || t('approval.complexCommand', { defaultValue: '复合脚本命令' });
    }
    return shellScope.commandPrefix;
  }, [shellScope, t]);
  const shellFlags = useMemo(() => {
    if (!shellScope) return [] as string[];
    const flags: string[] = [];
    if (shellScope.networkAllowed) flags.push(t('approval.shellFlagNet', { defaultValue: '允许联网' }));
    if (shellScope.hasShellOperators) flags.push(t('approval.shellFlagOps', { defaultValue: '多步命令' }));
    if (shellScope.usesScriptRunner) flags.push(t('approval.shellFlagRunner', { defaultValue: '运行脚本' }));
    return flags;
  }, [shellScope, t]);

  const rememberDisabled = Boolean(request.runtimeScope?.rememberDisabled)
    || request.permissionPreset !== 'relaxed'
    || request.sensitivity !== 'medium';

  const handleResponse = useCallback(
    async (approved: boolean, reason?: string, rememberSession = false) => {
      if (isResolved || isTimedOutLocally) return;
      if (request.expiresAt !== undefined && Date.now() >= request.expiresAt) return;

      if (!submission.start()) return;
      try {
        await invoke('chat_v2_tool_approval_respond', {
          sessionId,
          toolCallId: request.toolCallId,
          toolName: request.toolName,
          approved,
          reason: reason ?? null,
          remember: false,
          rememberSession,
          arguments: request.arguments,
        });
        submission.finish(true);
        setIsReasonOpen(false);
      } catch (error: unknown) {
        submission.finish(false);
        if (!submission.isVisible()) return;
        const errorMessage = getErrorMessage(error);
        console.error('[ToolApprovalCard] Failed to send response:', errorMessage);
        if (errorMessage.toLowerCase().includes('approval_expired')) {
          showGlobalNotification(
            'warning',
            t('approval.notification.expiredTitle'),
            t('approval.notification.expiredDetail')
          );
        } else {
          showGlobalNotification(
            'error',
            t('approval.notification.responseFailedTitle'),
            t('approval.notification.responseFailedDetail')
          );
        }
      }
    },
    [sessionId, request, submission, isResolved, isTimedOutLocally, t]
  );

  // 带理由拒绝（Enter/「发送」按钮）；'user_rejected' 为无理由哨兵值
  const handleRejectWithReason = useCallback(() => {
    const trimmed = rejectReason.trim();
    handleResponse(false, trimmed || 'user_rejected');
  }, [handleResponse, rejectReason]);

  // 直接拒绝（Esc/「直接拒绝」按钮，不带理由）
  const handleRejectImmediately = useCallback(() => {
    handleResponse(false, 'user_rejected');
  }, [handleResponse]);
  const inputHandlers = useApprovalInput(handleRejectImmediately, handleRejectWithReason);

  // 已决态展示用户填写的拒绝理由（过滤哨兵值）
  const resolvedUserReason = useMemo(() => {
    if (resolvedStatus !== 'rejected') return null;
    const reason = request.resolvedReason?.trim();
    if (!reason || reason === 'user_rejected' || reason === 'timeout') return null;
    return reason;
  }, [resolvedStatus, request.resolvedReason]);

  const resolution = useMemo(() => {
    if (!resolvedStatus) return null;
    if (resolvedStatus === 'approved') {
      return {
        label: t('approval.resolution.approved'),
        icon: Check,
        className: 'text-success',
      };
    }
    if (resolvedStatus === 'rejected') {
      return {
        label: t('approval.resolution.rejected'),
        icon: X,
        className: 'text-danger',
      };
    }
    if (resolvedStatus === 'timeout') {
      return {
        label: t('approval.resolution.timeout'),
        icon: Clock,
        className: 'text-warning',
      };
    }
    if (resolvedStatus === 'expired') {
      return {
        label: t('approval.resolution.expired'),
        icon: Warning,
        className: 'text-warning',
      };
    }
    return {
      label: t('approval.resolution.error'),
      icon: Warning,
      className: 'text-danger',
    };
  }, [resolvedStatus, t]);

  // 敏感等级颜色映射
  const sensitivityColors: Record<string, string> = {
    low: 'bg-success/10 text-success',
    medium: 'bg-warning/10 text-warning',
    high: 'bg-danger/10 text-danger',
  };

  // 卡片仍处于等待用户操作的状态（已决/已发送后不再显示倒计时）
  const isAwaitingDecision = !isResolved && !hasResponded;

  const details = (
    <>
      <CardHeader className="pb-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <CardTitle className="flex items-center gap-2 text-base">
            {t('approval.title')}
          </CardTitle>
          <div className="flex items-center gap-2">
            <Badge className={sensitivityColors[request.sensitivity]}>
              {t(`approval.sensitivity.${request.sensitivity}`)}
            </Badge>
            {isAwaitingDecision && request.timeoutSeconds > 0 && (
              isTimedOutLocally ? (
                <div className="flex items-center gap-1 text-sm text-warning" role="status">
                  <Clock size={16} />
                  <span>{t('approval.timedOutWaiting')}</span>
                </div>
              ) : (
                <div
                  className="flex items-center gap-1 text-sm text-muted-foreground"
                  role="timer"
                  aria-label={t('approval.aria.autoRejectCountdown', { seconds: remainingSeconds })}
                >
                  <Clock size={16} />
                  <span>{remainingSeconds}s</span>
                </div>
              )
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-3">
        {/* 工具名称 */}
        <div>
          <span className="text-sm font-medium text-muted-foreground">
            {t('approval.toolName', { ns: 'chatV2' })}:
          </span>
          <code className="ml-2 rounded bg-muted px-2 py-0.5 text-sm font-mono">
            {displayToolName}
          </code>
        </div>

        {/* 描述 */}
        <div>
          <span className="text-sm font-medium text-muted-foreground">
            {t('approval.description')}:
          </span>
          <p className="mt-1 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{localizedDescription}</p>
          <ApprovalCommandTargets args={request.arguments} description={localizedDescription} />
        </div>

        {shellScope && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground [&>span]:max-w-full [&>span]:whitespace-pre-wrap">
            {shellScope.executionLocation?.startsWith('external') ? (
              <span className="text-destructive">{t('approval.scope.externalMcpUnenforced')}</span>
            ) : (
              <>
                <span className="rounded bg-muted px-1.5 py-0.5" title={t('approval.runtimeRoot')}>
                  {shellRootLabel}
                </span>
                {shellScope.rootPath && <span className="font-mono">{shellScope.rootPath}</span>}
                {shellScope.cwd && shellScope.cwd !== '.' && (
                  <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={t('approval.runtimeCwd')}>
                    {shellScope.cwd}
                  </span>
                )}
              </>
            )}
            <span
              className="rounded bg-muted px-1.5 py-0.5 font-mono"
              title={shellScope.commandPrefix}
            >
              {shellCommandLabel}
            </span>
            {shellFlags.map((flag) => (
              <span
                key={flag}
                className="rounded bg-warning/10 px-1.5 py-0.5 text-warning"
              >
                {flag}
              </span>
            ))}
          </div>
        )}

        <ApprovalArguments args={request.arguments} inline />
      </CardContent>
    </>
  );

  return (
    <Card
      {...(isAwaitingDecision ? inputHandlers : {})}
      role="region"
      aria-label={t('approval.title') + ' · ' + displayToolName}
      aria-busy={isResponding || undefined}
      data-slot="tool-approval"
      data-wb-blur-surface
      className={cn(
        'flex min-h-0 max-h-[85dvh] flex-col border-2 backdrop-blur-md supports-[backdrop-filter]:backdrop-blur-md [overflow-wrap:anywhere]',
        // 高风险操作用醒目的红色边框区分（低/中风险保持黄色警示）
        request.sensitivity === 'high'
          ? 'border-danger/50 bg-warning/10'
          : 'border-warning/50 bg-warning/10',
        className
      )}
    >
      <div className="min-h-0 overflow-y-auto overscroll-contain" tabIndex={0} role="group" aria-label={t('approval.description')}>
        {details}
      </div>

      <CardFooter className="flex shrink-0 flex-wrap justify-end gap-2 px-2 py-2">
        {resolution ? (
          <div className="flex w-full flex-col items-end gap-1">
            <div className={cn('flex items-center gap-2 text-sm font-medium', resolution.className)}>
              <resolution.icon size={16} />
              <span>{resolution.label}</span>
            </div>
            {resolvedUserReason && (
              <p className="max-h-16 max-w-full overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground" tabIndex={0}>
                {t('approval.userReasonLabel')}: {resolvedUserReason}
              </p>
            )}
          </div>
        ) : hasResponded ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Clock size={16} />
            <span>{t('approval.resolution.pending')}</span>
          </div>
        ) : (
          <>
            <div className="flex w-full min-w-0 items-stretch justify-end gap-1">

              {/* 拒绝按钮：首次点击展开理由输入行，不立即发送 */}
              <DsButton
                variant="outline"
                size="sm"
                autoFocus={focusReject}
                aria-expanded={isReasonOpen}
                onClick={() => setIsReasonOpen((prev) => !prev)}
                disabled={isResponding || isTimedOutLocally}
                className={decisionButton}
              >
                <X size={16} aria-hidden="true" />
                {t('approval.reject')}
              </DsButton>

              {!rememberDisabled && (
                <DsButton
                  variant="outline"
                  size="sm"
                  onClick={() => handleResponse(true, undefined, true)}
                  disabled={isResponding || isTimedOutLocally}
                  className={cn(decisionButton, 'text-success hover:text-success/80')}
                >
                  {shellScope
                    ? t('approval.allowScope')
                    : t('approval.allowSession')}
                </DsButton>
              )}

              {/* 批准按钮（仅此次） */}
              <DsButton
                size="sm"
                onClick={() => handleResponse(true)}
                disabled={isResponding || isTimedOutLocally}
                autoFocus={!focusReject}
                variant={destructiveLabel ? 'danger' : 'default'}
                className={cn(!destructiveLabel && 'bg-success text-success-foreground', decisionButton)}
              >
                <Check size={16} aria-hidden="true" />
                {t(destructiveLabel ?? 'approval.approve')}
              </DsButton>

            </div>

            {/* 拒绝理由输入（内联展开，非模态） */}
            {isReasonOpen && (
              <div className="flex w-full min-w-0 flex-wrap items-center justify-end gap-1.5 [@media(max-height:300px)]:flex-nowrap">
                <input
                  type="text"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  aria-label={t('approval.rejectReasonPlaceholder')}
                  placeholder={t('approval.rejectReasonPlaceholder')}
                  autoFocus
                  readOnly={isResponding}
                  disabled={isTimedOutLocally}
                  className={cn(
                    'flex-[1_1_12rem] min-w-0 px-2 py-1 text-xs rounded-md border border-border/50 [@media(pointer:coarse)]:text-lg [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]',
                    'bg-background placeholder:text-muted-foreground/50',
                    'focus:outline-none focus:ring-1 focus:ring-[color:var(--input-shell-focus)]',
                    isResponding && 'opacity-50 cursor-not-allowed'
                  )}
                />
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={handleRejectImmediately}
                  disabled={isResponding || isTimedOutLocally}
                  className={cn(decisionButton, 'text-xs text-muted-foreground hover:text-danger')}
                >
                  {t('approval.rejectDirectly')}
                </DsButton>
                <DsButton
                  variant="outline"
                  size="sm"
                  onClick={handleRejectWithReason}
                  disabled={isResponding || isTimedOutLocally}
                  className={cn(decisionButton, 'text-xs text-danger hover:text-danger')}
                >
                  {t('approval.rejectSend')}
                </DsButton>
              </div>
            )}
          </>
        )}
      </CardFooter>
    </Card>
  );
}

export default ToolApprovalCard;

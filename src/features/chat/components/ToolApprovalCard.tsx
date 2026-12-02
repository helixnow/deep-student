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

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { Check, X, Clock, Warning, CaretDown, CaretUp } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/shad/Card';
import { Badge } from '@/components/ui/shad/Badge';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  getExternalToolProviderName,
  getReadableToolName,
} from '@/features/chat/utils/toolDisplayName';
import { getLocalizedApprovalDescription } from '@/features/chat/utils/approvalDescription';
import type { PermissionPreset, ShellRuntimeApprovalScope } from '@/features/chat/core/types/store';
import { isComposingKeyEvent } from '@/utils/isComposingKeyEvent';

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
// 子组件
// ============================================================================

/** ★ L-023: 参数 JSON 超过此字符数时自动截断，用户可手动展开 */
const ARGS_TRUNCATE_THRESHOLD = 300;

/** 参数预览组件 - 大 JSON 自动截断，提供展开/收起切换 */
const ArgumentsPreview: React.FC<{
  arguments: Record<string, unknown>;
  isExpanded: boolean;
  onToggle: () => void;
  t: (key: string) => string;
}> = React.memo(({ arguments: args, isExpanded, onToggle, t }) => {
  const fullText = useMemo(() => JSON.stringify(args, null, 2), [args]);
  const needsTruncation = fullText.length > ARGS_TRUNCATE_THRESHOLD;
  const displayText = isExpanded || !needsTruncation
    ? fullText
    : fullText.slice(0, ARGS_TRUNCATE_THRESHOLD) + ' …';

  return (
    <>
      <CustomScrollArea
        orientation="both"
        fullHeight={false}
        className={cn('mt-1 rounded bg-muted', isExpanded ? 'max-h-64' : 'max-h-32')}
        viewportClassName={isExpanded ? 'max-h-64' : 'max-h-32'}
      >
        <pre className="p-2 text-xs">{displayText}</pre>
      </CustomScrollArea>
      {needsTruncation && (
        <DsButton variant="ghost" size="sm" onClick={onToggle} className="mt-1 text-primary hover:underline [@media(pointer:coarse)]:!min-h-11">
          {isExpanded ? (
            <>
              <CaretUp size={12} />
              {t('approval.collapseArgs')}
            </>
          ) : (
            <>
              <CaretDown size={12} />
              {t('approval.expandArgs')}
            </>
          )}
        </DsButton>
      )}
    </>
  );
});
ArgumentsPreview.displayName = 'ArgumentsPreview';

// ============================================================================
// 组件实现
// ============================================================================

export const ToolApprovalCard: React.FC<ToolApprovalCardProps> = ({
  request,
  sessionId,
  className,
}) => {
  const { t } = useTranslation(['chatV2', 'common']);
  const [remainingSeconds, setRemainingSeconds] = useState(request.timeoutSeconds);
  const [isResponding, setIsResponding] = useState(false);
  const [hasResponded, setHasResponded] = useState(false);
  const [isArgsExpanded, setIsArgsExpanded] = useState(false);
  const [isReasonOpen, setIsReasonOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  // 同步互斥锁：state 更新是异步的，快速双击会让两次点击都读到 isResponding=false，
  // 用 ref 在同一事件循环内立即拦截第二次提交
  const respondingRef = useRef(false);
  const resolvedStatus = request.resolvedStatus;
  const isResolved = Boolean(resolvedStatus);
  // 倒计时归零：后端权威超时已（或即将）触发，前端只展示等待态
  const isTimedOutLocally = !isResolved && request.timeoutSeconds > 0 && remainingSeconds <= 0;

  // 获取工具的国际化显示名称
  const displayToolName = useMemo(
    () => getReadableToolName(request.toolName, t, {
      providerName: getExternalToolProviderName(request.arguments),
    }),
    [request.toolName, request.arguments, t]
  );
  const localizedDescription = useMemo(
    () => getLocalizedApprovalDescription(
      request.toolName,
      request.arguments,
      request.description,
      t,
    ),
    [request.toolName, request.arguments, request.description, t],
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

  // 发送响应到后端（必须在 useEffect 之前定义）

  // 新的审批请求到达时重置本地状态，避免上一条请求残留导致卡片不显示
  useEffect(() => {
    setRemainingSeconds(request.timeoutSeconds);
    setHasResponded(false);
    setIsResponding(false);
    setIsReasonOpen(false);
    setRejectReason('');
    respondingRef.current = false;
  }, [request.toolCallId, request.timeoutSeconds]);

  const rememberDisabled = Boolean(request.runtimeScope?.rememberDisabled)
    || request.permissionPreset !== 'relaxed'
    || request.sensitivity !== 'medium';

  const handleResponse = useCallback(
    async (approved: boolean, reason?: string, rememberSession = false) => {
      if (respondingRef.current || hasResponded || isResponding || isResolved || isTimedOutLocally) return;

      respondingRef.current = true;
      setIsResponding(true);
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
        setHasResponded(true);
        setIsReasonOpen(false);
      } catch (error: unknown) {
        // 发送失败允许用户重试
        respondingRef.current = false;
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
      } finally {
        setIsResponding(false);
      }
    },
    [sessionId, request.toolCallId, request.toolName, request.arguments, hasResponded, isResponding, isResolved, isTimedOutLocally, t]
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

  // 已决态展示用户填写的拒绝理由（过滤哨兵值）
  const resolvedUserReason = useMemo(() => {
    if (resolvedStatus !== 'rejected') return null;
    const reason = request.resolvedReason?.trim();
    if (!reason || reason === 'user_rejected' || reason === 'timeout') return null;
    return reason;
  }, [resolvedStatus, request.resolvedReason]);

  // 倒计时逻辑（每秒递减；归零后不代发 reject——后端超时权威会 emit approval_timeout，
  // 由事件处理器解析成 resolvedStatus='timeout'，与 BlockingApprovalBar 语义一致）
  useEffect(() => {
    if (hasResponded || isResolved || request.timeoutSeconds <= 0 || remainingSeconds <= 0) return;

    const timer = setTimeout(() => {
      setRemainingSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);

    return () => clearTimeout(timer);
  }, [remainingSeconds, hasResponded, isResolved, request.timeoutSeconds]);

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

  return (
    <Card
      data-wb-blur-surface
      className={cn(
        'border-2 backdrop-blur-md supports-[backdrop-filter]:backdrop-blur-md',
        // 高风险操作用醒目的红色边框区分（低/中风险保持黄色警示）
        request.sensitivity === 'high'
          ? 'border-danger/50 bg-warning/10'
          : 'border-warning/50 bg-warning/10',
        className
      )}
    >
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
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
          <p className="mt-1 text-sm">{localizedDescription}</p>
        </div>

        {shellScope && (
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
            <span className="rounded bg-muted px-1.5 py-0.5" title={t('approval.runtimeRoot')}>
              {shellRootLabel}
            </span>
            {shellScope.cwd && shellScope.cwd !== '.' && (
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={t('approval.runtimeCwd')}>
                {shellScope.cwd}
              </span>
            )}
            <span
              className="max-w-[14rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono"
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

        {/* 参数预览 - ★ L-023: 大内容截断显示，可手动展开 */}
        <div>
          <span className="text-sm font-medium text-muted-foreground">
            {t('approval.arguments')}:
          </span>
          <ArgumentsPreview
            arguments={request.arguments}
            isExpanded={isArgsExpanded}
            onToggle={() => setIsArgsExpanded(prev => !prev)}
            t={t}
          />
        </div>
      </CardContent>

      <CardFooter className="flex flex-wrap justify-end gap-2 pt-2">
        {resolution ? (
          <div className="flex w-full flex-col items-end gap-1">
            <div className={cn('flex items-center gap-2 text-sm font-medium', resolution.className)}>
              <resolution.icon size={16} />
              <span>{resolution.label}</span>
            </div>
            {resolvedUserReason && (
              <p className="max-w-full truncate text-xs text-muted-foreground" title={resolvedUserReason}>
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
            <div className="flex-1" />

            {/* 拒绝按钮：首次点击展开理由输入行，不立即发送 */}
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => setIsReasonOpen((prev) => !prev)}
              disabled={isResponding || isTimedOutLocally}
              className="text-danger hover:text-danger [@media(pointer:coarse)]:!min-h-11"
            >
              <X size={16} className="mr-1" />
              {t('approval.reject')}
            </DsButton>

            {!rememberDisabled && (
              <DsButton
                variant="outline"
                size="sm"
                onClick={() => handleResponse(true, undefined, true)}
                disabled={isResponding || isTimedOutLocally}
                className="text-success hover:text-success/80 [@media(pointer:coarse)]:!min-h-11"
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
              autoFocus
              className="bg-success text-success-foreground [@media(pointer:coarse)]:!min-h-11"
            >
              <Check size={16} className="mr-1" />
              {t('approval.approve')}
            </DsButton>

            {/* 拒绝理由输入（内联展开，非模态） */}
            {isReasonOpen && (
              <div className="flex w-full items-center gap-1.5">
                <input
                  type="text"
                  value={rejectReason}
                  onChange={(e) => setRejectReason(e.target.value)}
                  onKeyDown={(e) => {
                    if (isComposingKeyEvent(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleRejectWithReason();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      handleRejectImmediately();
                    }
                  }}
                  placeholder={t('approval.rejectReasonPlaceholder')}
                  autoFocus
                  disabled={isResponding || isTimedOutLocally}
                  className={cn(
                    'flex-1 min-w-0 px-2 py-1 text-xs rounded-md border border-border/50',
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
                  className="shrink-0 text-xs text-muted-foreground hover:text-danger [@media(pointer:coarse)]:!min-h-11"
                >
                  {t('approval.rejectDirectly')}
                </DsButton>
                <DsButton
                  variant="outline"
                  size="sm"
                  onClick={handleRejectWithReason}
                  disabled={isResponding || isTimedOutLocally}
                  className="shrink-0 text-xs text-danger hover:text-danger [@media(pointer:coarse)]:!min-h-11"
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
};

export default ToolApprovalCard;

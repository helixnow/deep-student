/**
 * Chat V2 - BlockingApprovalBar
 *
 * 紧凑型工具审批栏：嵌入输入栏框架内，替换 textarea 区域。
 * 无外边框/阴影，继承 inputContainerRef 外壳样式。
 */

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { ShieldCheck, ShieldWarning, Clock, CaretDown, CaretUp, ChatCircleText, Check, X, Warning, Pause, Play } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { CustomScrollArea } from '@/components/custom-scroll-area';
import { Badge } from '@/components/ui/shad/Badge';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  getExternalToolProviderName,
  getReadableToolName,
} from '@/features/chat/utils/toolDisplayName';
import { getLocalizedApprovalDescription } from '@/features/chat/utils/approvalDescription';
import { AnkiCardUpdateDiff } from './AnkiCardUpdateDiff';
import { sessionManager } from '../../core/session/sessionManager';
import { resolveApprovalLocally } from '../../plugins/events/approval';
import type { BlockingInteraction } from '../../core/types/store';
import type { PlaygroundToolApprovalInteraction } from '../../dev/playground/blockingRuntime';

// ============================================================================
// 类型定义
// ============================================================================

type ToolApprovalInteraction = (
  | Extract<BlockingInteraction, { kind: 'tool_approval' }>
  | PlaygroundToolApprovalInteraction
) & {
  confidentialityTaint?: string;
  batchSteps?: string[];
};

function deriveFallbackBatchSteps(
  normalizedToolShort: string,
  args: Record<string, unknown>,
): string[] {
  if (normalizedToolShort !== 'browser_batch') return [];
  const rawSteps = Array.isArray(args.actions)
    ? args.actions
    : Array.isArray(args.steps)
      ? args.steps
      : null;
  if (!rawSteps || rawSteps.length === 0) return [];
  return rawSteps.map((raw, index) => {
    const stepNo = index + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return `${stepNo}. ${String(raw)}`;
    }
    const record = raw as Record<string, unknown>;
    const action = typeof record.action === 'string'
      ? record.action
      : typeof record.type === 'string'
        ? record.type
        : 'step';
    const parts: string[] = [action];
    const ref = typeof record.ref === 'string' ? record.ref.trim() : '';
    if (ref) parts.push(`ref=${ref}`);
    const targetName = [
      record.expected_name,
      record.element,
      record.target_name,
      record.name,
      record.label,
    ].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (targetName) parts.push(`"${targetName.trim().slice(0, 40)}"`);
    if (typeof record.key === 'string' && record.key.trim()) parts.push(`key=${record.key.trim()}`);
    if (record.submit === true) parts.push('submit=true');
    return `${stepNo}. ${parts.join(' ')}`;
  });
}

interface BlockingApprovalBarProps {
  interaction: ToolApprovalInteraction;
  sessionId: string;
}

// ============================================================================
// 常量
// ============================================================================

const ARGS_TRUNCATE_THRESHOLD = 120;
const HASH_PREVIEW_LENGTH = 8;

const SENSITIVITY_COLORS: Record<string, string> = {
  low: 'bg-success/10 text-success',
  medium: 'bg-warning/10 text-warning',
  high: 'bg-destructive/10 text-destructive',
};

// ============================================================================
// 组件实现
// ============================================================================

export const BlockingApprovalBar: React.FC<BlockingApprovalBarProps> = React.memo(({
  interaction,
  sessionId,
}) => {
  const { t } = useTranslation(['chatV2', 'common']);
  const [remainingSeconds, setRemainingSeconds] = useState(interaction.timeoutSeconds);
  const [isResponding, setIsResponding] = useState(false);
  const [hasResponded, setHasResponded] = useState(false);
  const [isArgsExpanded, setIsArgsExpanded] = useState(false);
  const [isReasonOpen, setIsReasonOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  // runtime scope 徽章墙对普通用户不可读，所有设备统一默认折叠为一行决策摘要
  // （沙箱状态 + rootId + cwd + 命令 + 风险 flags）+「详情」展开审计信息。
  const [isScopeExpanded, setIsScopeExpanded] = useState(false);
  // a11y：倒计时暂停（WCAG 2.2.1 Timing Adjustable）——
  // hover 暂停服务鼠标用户；键盘交互暂停服务键盘/屏幕阅读器用户（焦点离开审批栏后恢复）
  const [hoverPaused, setHoverPaused] = useState(false);
  const [interactPaused, setInteractPaused] = useState(false);
  const [manualPaused, setManualPaused] = useState(false);
  // a11y：sr-only live region 播报内容（出现/临近超时/暂停）
  const [liveMessage, setLiveMessage] = useState('');
  // 同步互斥锁：state 更新是异步的，快速双击会让两次点击都读到 isResponding=false，
  // 用 ref 在同一事件循环内立即拦截第二次提交（从遗留 ToolApprovalCard 收敛而来）
  const respondingRef = useRef(false);
  // ★ L6：触屏没有 hover/键盘路径，触摸交互也能暂停倒计时；
  // 触摸没有可靠的"离开"信号，用定时器兜底恢复
  const touchPauseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (touchPauseTimerRef.current !== null) {
        clearTimeout(touchPauseTimerRef.current);
      }
    };
  }, []);
  const isCountdownPaused = manualPaused || hoverPaused || interactPaused;

  const handleToggleCountdownPause = useCallback(() => {
    if (isCountdownPaused) {
      setManualPaused(false);
      setHoverPaused(false);
      setInteractPaused(false);
      if (touchPauseTimerRef.current !== null) {
        clearTimeout(touchPauseTimerRef.current);
        touchPauseTimerRef.current = null;
      }
    } else {
      setManualPaused(true);
    }
  }, [isCountdownPaused]);

  const isResolved = Boolean(interaction.resolvedStatus);
  // 倒计时归零 = 后端权威超时已经（或即将）触发。前端不代发拒绝（否则超时会被
  // 误报为「用户拒绝」），只进入禁用等待态，由 tool_approval_request 的
  // onEnd/onError（reason=timeout / approval_timeout）解析出已决态并出队。
  const isTimedOutLocally = !isResolved && interaction.timeoutSeconds > 0 && remainingSeconds <= 0;
  const shellScope = interaction.runtimeScope?.kind === 'shell' ? interaction.runtimeScope : null;
  const normalizedToolShort = interaction.toolName.replace(/^builtin[-:]/, '');
  const desktopAction = normalizedToolShort === 'desktop_act';
  const [desktopLabels, setDesktopLabels] = useState<{ observation: unknown; window: string; control: string }>();
  const { target, observation, control } = interaction.arguments;
  useEffect(() => {
    if (!desktopAction || !sessionId || !observation || isResolved) return;
    let live = true;
    void invoke<{ window: string; control: string }>('desktop_control', {
      sessionId, request: { op: 'describe', ref: target, observation, control },
    }).then(labels => { if (live) setDesktopLabels({ ...labels, observation }); }).catch(() => undefined);
    return () => { live = false; };
  }, [desktopAction, sessionId, observation, target, control, isResolved]);
  const isSkillTrustRequest =
    normalizedToolShort === 'skill_trust_request' ||
    (interaction.runtimeScope?.kind === 'skill_lifecycle' &&
      interaction.runtimeScope.toolName === 'skill_trust_request');
  const rawSkillApprovalScope =
    interaction.runtimeScope?.kind === 'skill_install' ||
    interaction.runtimeScope?.kind === 'skill_workshop' ||
    interaction.runtimeScope?.kind === 'skill_lifecycle'
      ? interaction.runtimeScope
      : null;
  const fallbackSkillArgs = isSkillTrustRequest ? interaction.arguments : null;
  const fallbackSkillId = typeof (fallbackSkillArgs?.skill_id ?? fallbackSkillArgs?.skillId) === 'string'
    ? String(fallbackSkillArgs?.skill_id ?? fallbackSkillArgs?.skillId).trim()
    : undefined;
  const fallbackReason = typeof fallbackSkillArgs?.reason === 'string'
    ? fallbackSkillArgs.reason.trim()
    : undefined;
  const fallbackSha = typeof (fallbackSkillArgs?.expected_package_sha256 ?? fallbackSkillArgs?.expectedPackageSha256) === 'string'
    ? String(fallbackSkillArgs?.expected_package_sha256 ?? fallbackSkillArgs?.expectedPackageSha256).trim().slice(0, 12)
    : undefined;
  const fallbackRisk = typeof (fallbackSkillArgs?.declared_risk_level ?? fallbackSkillArgs?.declaredRiskLevel) === 'string'
    ? String(fallbackSkillArgs?.declared_risk_level ?? fallbackSkillArgs?.declaredRiskLevel).trim().toLowerCase()
    : undefined;
  const skillApprovalScope = rawSkillApprovalScope ?? (isSkillTrustRequest ? {
    kind: 'skill_lifecycle' as const,
    toolSource: 'builtin',
    toolName: 'skill_trust_request',
    rootId: '-',
    cwd: '-',
    commandPrefix: '-',
    commandHash: '-',
    envPlanHash: '-',
    timeoutMs: 0,
    maxOutputBytes: 0,
    trackFileChanges: false,
    riskLevel: fallbackRisk ?? interaction.sensitivity,
    networkAllowed: false,
    hasShellOperators: false,
    usesScriptRunner: false,
    firstToken: null,
    skillRootId: null,
    rememberDisabled: true,
    ...(fallbackReason ? { sourceSummary: fallbackReason } : {}),
    ...(fallbackSha ? { expectedSha256Prefix: fallbackSha } : {}),
    ...(fallbackRisk ? { declaredRiskLevel: fallbackRisk } : {}),
    ...(fallbackSkillId ? { skillId: fallbackSkillId } : {}),
  } : null);
  const skillApprovalRisk =
    skillApprovalScope?.kind === 'skill_install' || skillApprovalScope?.kind === 'skill_lifecycle'
      ? (skillApprovalScope.declaredRiskLevel ?? skillApprovalScope.riskLevel)
      : skillApprovalScope?.riskLevel;
  // Craft+Relaxed Medium only; privilege / High / rememberDisabled stay one-shot.
  // Product deliberately omits always/global persistent remember.
  const rememberDisabled = Boolean(interaction.runtimeScope?.rememberDisabled)
    || isSkillTrustRequest
    || interaction.permissionPreset !== 'relaxed'
    || interaction.sensitivity !== 'medium';
  // 工具显示名称
  const displayToolName = useMemo(
    () => getReadableToolName(interaction.toolName, t, {
      providerName: getExternalToolProviderName(interaction.arguments),
    }),
    [interaction.toolName, interaction.arguments, t]
  );
  const localizedDescription = useMemo(
    () => getLocalizedApprovalDescription(
      interaction.toolName,
      interaction.arguments,
      interaction.description,
      t,
      desktopAction && !isResolved && desktopLabels?.observation === observation ? desktopLabels : undefined,
    ),
    [interaction.toolName, interaction.arguments, interaction.description, t, desktopAction, isResolved, desktopLabels, observation],
  );
  const confidentialityTaint = useMemo(() => {
    const raw = interaction.confidentialityTaint;
    return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  }, [interaction.confidentialityTaint]);
  const batchSteps = useMemo(() => {
    if (Array.isArray(interaction.batchSteps) && interaction.batchSteps.length > 0) {
      return interaction.batchSteps
        .filter((step): step is string => typeof step === 'string' && step.trim().length > 0)
        .map((step) => step.trim());
    }
    return deriveFallbackBatchSteps(normalizedToolShort, interaction.arguments);
  }, [interaction.batchSteps, interaction.arguments, normalizedToolShort]);

  // 参数 JSON 预览
  const argsText = useMemo(
    () => JSON.stringify(interaction.arguments, null, 2),
    [interaction.arguments]
  );
  const needsTruncation = argsText.length > ARGS_TRUNCATE_THRESHOLD;
  const shellCommandLabel = useMemo(() => {
    if (!shellScope) return null;
    if (shellScope.commandPrefix?.startsWith('raw:')) {
      return `hash:${shellScope.commandHash.slice(0, HASH_PREVIEW_LENGTH)}`;
    }
    return shellScope.commandPrefix || `hash:${shellScope.commandHash.slice(0, HASH_PREVIEW_LENGTH)}`;
  }, [shellScope]);
  const shellFlags = useMemo(() => {
    if (!shellScope) return [];
    return [
      shellScope.networkAllowed ? 'net' : null,
      shellScope.hasShellOperators ? 'ops' : null,
      shellScope.usesScriptRunner ? 'runner' : null,
    ].filter((value): value is string => Boolean(value));
  }, [shellScope]);
  const rootBindingLabel = shellScope?.rootBinding
    ? `bind:${shellScope.rootBinding.slice(0, HASH_PREVIEW_LENGTH)}`
    : null;
  const isExternalMcpExecution = shellScope?.executionLocation?.startsWith('external') ?? false;
  // RUST-FIX(RF-W09-external-mcp-approval-warning-localized): Rust 把外部 MCP 执行的风险徽标写死为英文，中文界面看不懂这条警示
  const externalMcpWarning = t('approval.scope.externalMcpUnenforced', 'external MCP / local sandbox not enforced');
  // 📱 coarse 折叠态只保留一行核心摘要（rootId + 命令 + 风险 flags），
  // 其余 scope 徽章由「详情」按钮展开；fine 指针（桌面）恒为 true，布局零影响
  // 技术细节（执行位置/root 路径/env 清单/绑定指纹/编码等审计信息）统一默认
  // 折叠——桌面端此前恒展开导致审批卡被一长串用户读不懂的 chip 淹没。
  // 默认视图只保留决策所需：命令、风险标记、沙箱是否强制。
  const showScopeDetails = isScopeExpanded;

  // 新请求到达时重置状态
  useEffect(() => {
    setRemainingSeconds(interaction.timeoutSeconds);
    setHasResponded(false);
    setIsResponding(false);
    setIsReasonOpen(false);
    setRejectReason('');
    setHoverPaused(false);
    setInteractPaused(false);
    setManualPaused(false);
    setIsScopeExpanded(false);
    respondingRef.current = false;
  }, [interaction.toolCallId, interaction.timeoutSeconds]);

  // 发送审批响应
  // customReason：用户在内联输入框填写的拒绝理由（仅拒绝路径使用）。
  // 显式传参而非读 state，避免倒计时自动拒绝把输入到一半的文本发出去。
  const handleResponse = useCallback(
    async (
      decision: 'approve' | 'allow_session' | 'reject',
      customReason?: string
    ) => {
      if (respondingRef.current || hasResponded || isResponding || isResolved) return;

      respondingRef.current = true;
      setIsResponding(true);
      try {
        const approved = decision === 'approve' || decision === 'allow_session';
        // 本次允许：remember=false；本会话允许：rememberSession=true（无 always/global）
        const rememberSession = decision === 'allow_session';
        const trimmedReason = customReason?.trim();
        // 'user_rejected' 为无理由拒绝的哨兵值，后端据此保持笼统文案（向后兼容）
        const reason = approved ? undefined : (trimmedReason || 'user_rejected');

        if ('respond' in interaction && typeof interaction.respond === 'function') {
          await interaction.respond({
            approved,
            remember: false,
            rememberSession,
            reason,
          });
        } else {
          await invoke('chat_v2_tool_approval_respond', {
            sessionId,
            toolCallId: interaction.toolCallId,
            toolName: interaction.toolName,
            approved,
            reason: reason ?? null,
            remember: false,
            rememberSession,
            arguments: interaction.arguments,
          });
        }
        setHasResponded(true);
        setIsReasonOpen(false);
      } catch (error: unknown) {
        // 发送失败允许用户重试
        respondingRef.current = false;
        const errorMessage = getErrorMessage(error);
        console.error('[BlockingApprovalBar] Failed to send response:', errorMessage);
        if (errorMessage.toLowerCase().includes('approval_expired')) {
          showGlobalNotification(
            'warning',
            t('approval.notification.expiredTitle'),
            t('approval.notification.expiredDetail')
          );
          // 后端已权威告知该审批的等待者不存在（超时/取消/管线消亡）。
          // 审批终止事件是无 messageId 的虚拟块事件，流结束后会被事件桥
          // 静默丢弃——不能只等事件投递，这里直接本地收摊（resolve 为
          // expired 并推进队列），否则审批栏永久占位、每点一次弹一次通知。
          const storeApi = sessionManager.get(sessionId);
          if (storeApi) {
            resolveApprovalLocally(storeApi.getState(), interaction.toolCallId, 'expired');
          }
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
    [sessionId, interaction.toolCallId, interaction.toolName, interaction.arguments, hasResponded, isResponding, isResolved, t]
  );

  // 带理由拒绝（Enter/「发送」按钮）
  const handleRejectWithReason = useCallback(() => {
    handleResponse('reject', rejectReason);
  }, [handleResponse, rejectReason]);

  // 直接拒绝（Esc/「直接拒绝」按钮，不带理由）
  const handleRejectImmediately = useCallback(() => {
    handleResponse('reject');
  }, [handleResponse]);

  // 倒计时（用户与审批栏交互时暂停，见 isCountdownPaused）
  // 归零后不在前端发送拒绝——后端 tokio timeout 是超时权威，会 emit
  // approval_timeout，前端只负责展示「已超时」等待态（语义收敛，避免双通道竞态）
  useEffect(() => {
    if (hasResponded || isResolved || isCountdownPaused || remainingSeconds <= 0) return;

    const timer = setTimeout(() => {
      setRemainingSeconds(remainingSeconds - 1);
    }, 1000);

    return () => clearTimeout(timer);
  }, [hasResponded, isResolved, isCountdownPaused, remainingSeconds]);

  // a11y 播报：审批请求出现时
  useEffect(() => {
    setLiveMessage(
      t('approval.aria.requested', {
        tool: displayToolName,
        seconds: interaction.timeoutSeconds,
      })
    );
    // 仅在新审批请求到达时播报一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interaction.toolCallId]);

  // a11y 播报：剩余 10 秒警告
  useEffect(() => {
    if (remainingSeconds === 10 && !isCountdownPaused && !hasResponded && !isResolved) {
      setLiveMessage(t('approval.aria.countdownWarning', { seconds: remainingSeconds }));
    }
  }, [remainingSeconds, isCountdownPaused, hasResponded, isResolved, t]);

  // a11y 播报：键盘交互或手动触发的暂停（hover 暂停不播报，避免鼠标划过刷屏）
  useEffect(() => {
    if (interactPaused || manualPaused) {
      setLiveMessage(t('approval.aria.countdownPaused'));
    }
  }, [interactPaused, manualPaused, t]);

  // a11y 播报：本地倒计时归零，等待后端超时判定
  useEffect(() => {
    if (isTimedOutLocally) {
      setLiveMessage(t('approval.timedOutWaiting'));
    }
  }, [isTimedOutLocally, t]);

  const disabled = isResponding || hasResponded || isResolved || isTimedOutLocally;

  // 已决态反馈（收敛自遗留 ToolApprovalCard）。生产路径已取消固定的 1s 展示窗口
  // （APPROVAL_RESOLUTION_DISPLAY_MS=0，后端确认后立即出队消失），此 UI 仅在
  // dev playground（900ms 窗口）与状态恢复等边缘场景下可见。
  const resolution = useMemo(() => {
    const status = interaction.resolvedStatus;
    if (!status) return null;
    switch (status) {
      case 'approved':
        return { label: t('approval.resolution.approved'), Icon: Check, className: 'text-success' };
      case 'rejected':
        return { label: t('approval.resolution.rejected'), Icon: X, className: 'text-destructive' };
      case 'timeout':
        return { label: t('approval.resolution.timeout'), Icon: Clock, className: 'text-warning' };
      case 'expired':
        return { label: t('approval.resolution.expired'), Icon: Warning, className: 'text-warning' };
      default:
        return { label: t('approval.resolution.error'), Icon: Warning, className: 'text-destructive' };
    }
  }, [interaction.resolvedStatus, t]);

  // 已决态展示用户填写的拒绝理由（过滤哨兵值）
  const resolvedUserReason = useMemo(() => {
    if (interaction.resolvedStatus !== 'rejected') return null;
    const reason = interaction.resolvedReason?.trim();
    if (!reason || reason === 'user_rejected' || reason === 'timeout') return null;
    return reason;
  }, [interaction.resolvedStatus, interaction.resolvedReason]);

  return (
    <div
      className="flex flex-col gap-1.5 px-3 py-2"
      onMouseEnter={() => setHoverPaused(true)}
      onMouseLeave={() => setHoverPaused(false)}
      onKeyDownCapture={() => setInteractPaused(true)}
      // ★ L6：触摸按下暂停倒计时（WCAG 2.2.1），15s 后自动恢复
      onPointerDownCapture={(event) => {
        if (event.pointerType !== 'touch') return;
        setInteractPaused(true);
        if (touchPauseTimerRef.current !== null) {
          clearTimeout(touchPauseTimerRef.current);
        }
        touchPauseTimerRef.current = setTimeout(() => {
          setInteractPaused(false);
          touchPauseTimerRef.current = null;
        }, 15000);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setInteractPaused(false);
        }
      }}
    >
      {/* a11y：sr-only 状态播报区（出现 / 剩余 10 秒 / 已暂停） */}
      <span className="sr-only" role="status" aria-live="polite">
        {liveMessage}
      </span>

      {/* Row 1: 工具名 + 敏感度 + 倒计时 */}
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck size={16} className="shrink-0 text-warning" />
        <span className="text-sm font-medium truncate">{displayToolName}</span>
        <Badge className={cn('text-2xs px-1.5 py-0', SENSITIVITY_COLORS[interaction.sensitivity])}>
          {t(`approval.sensitivity.${interaction.sensitivity}`, interaction.sensitivity)}
        </Badge>
        {resolution ? (
          <div className={cn('ml-auto flex items-center gap-1 text-xs font-medium shrink-0', resolution.className)}>
            <resolution.Icon size={14} aria-hidden="true" />
            <span>{resolution.label}</span>
          </div>
        ) : isTimedOutLocally ? (
          <div className="ml-auto flex items-center gap-1 text-xs text-warning shrink-0" role="status">
            <Clock size={14} aria-hidden="true" />
            <span>{t('approval.timedOutWaiting')}</span>
          </div>
        ) : (
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            <div
              role="timer"
              className={cn(
                'flex items-center gap-1 text-xs shrink-0 transition-colors duration-150',
                remainingSeconds <= 10 && !isCountdownPaused
                  ? 'font-medium text-warning'
                  : 'text-muted-foreground',
              )}
              aria-label={
                isCountdownPaused
                  ? t('approval.aria.countdownPaused')
                  : t('approval.aria.autoRejectCountdown', { seconds: remainingSeconds })
              }
            >
              <Clock size={14} aria-hidden="true" />
              <span aria-hidden="true" className="tabular-nums">{remainingSeconds}s</span>
              {isCountdownPaused && (
                <span aria-hidden="true" className="text-2xs">
                  {t('approval.countdownPaused')}
                </span>
              )}
            </div>
            {interaction.timeoutSeconds > 0 && !hasResponded && (
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="approval-countdown-toggle"
                disabled={isResponding}
                aria-pressed={isCountdownPaused}
                aria-label={
                  isCountdownPaused
                    ? t('approval.resumeCountdown')
                    : t('approval.pauseCountdown')
                }
                onClick={handleToggleCountdownPause}
                className="!h-auto gap-0.5 rounded border border-border/50 bg-background/70 px-1.5 py-0.5 text-2xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
              >
                {isCountdownPaused ? (
                  <>
                    <Play size={10} weight="fill" aria-hidden="true" />
                    <span>{t('approval.resumeShort')}</span>
                  </>
                ) : (
                  <>
                    <Pause size={10} weight="fill" aria-hidden="true" />
                    <span>{t('approval.pauseShort')}</span>
                  </>
                )}
              </DsButton>
            )}
          </div>
        )}
      </div>

      <p className={cn('text-xs leading-relaxed text-foreground/90 whitespace-pre-line',
        desktopAction && 'max-h-36 overflow-auto whitespace-pre-wrap break-words text-ui')}>
        {localizedDescription}
      </p>

      {/* SEC-03：高密出站警示（本轮或本会话已读取本地私密资料） */}
      {confidentialityTaint && (
        <div
          data-testid="approval-confidentiality-taint"
          role="alert"
          className="flex min-w-0 items-center gap-1.5 rounded-md border border-destructive/35 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          <ShieldWarning size={14} className="shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            {t('approval.confidentialityWarning', { source: confidentialityTaint })}
          </span>
        </div>
      )}

      {/* SEC-04：浏览器批处理逐行步骤透出 */}
      {batchSteps.length > 0 && (
        <div
          data-testid="approval-batch-steps"
          className="space-y-1 rounded-md border border-border/50 bg-muted/25 px-2.5 py-2 text-xs"
        >
          <div className="text-2xs font-medium text-muted-foreground">
            {t('approval.batchStepsHeader', { count: batchSteps.length })}
          </div>
          <ol className="m-0 list-none space-y-1 p-0 font-mono text-xs text-foreground/90">
            {batchSteps.map((step, index) => (
              <li key={`${index}:${step}`} className="min-w-0 break-words leading-snug">
                {step}
              </li>
            ))}
          </ol>
        </div>
      )}

      {/* Row 2: Runtime scope——默认只显示决策信息（沙箱状态+命令+风险标记），
          路径/env/绑定等审计细节收进「详情」折叠 */}
      {shellScope && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {isExternalMcpExecution ? (
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-destructive">
              {externalMcpWarning}
            </span>
          ) : (
            <>
              {!showScopeDetails && shellScope.sandboxEnforced !== undefined && (
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 font-mono',
                    shellScope.sandboxEnforced
                      ? 'bg-muted text-muted-foreground'
                      : 'bg-destructive/10 text-destructive',
                  )}
                >
                  {shellScope.sandboxEnforced
                    ? t('approval.scope.sandboxOn', '沙箱内执行')
                    : t('approval.scope.sandboxOff', '无沙箱（宿主机直执）')}
                </span>
              )}
              {showScopeDetails && shellScope.executionLocation && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                  {shellScope.executionLocation}
                </span>
              )}
              {showScopeDetails && shellScope.sandboxEnforced !== undefined && (
                <span
                  className={cn(
                    'rounded px-1.5 py-0.5 font-mono',
                    shellScope.sandboxEnforced
                      ? 'bg-muted text-muted-foreground'
                      : 'bg-destructive/10 text-destructive',
                  )}
                >
                  sandbox:{shellScope.sandboxEnforced ? 'enforced' : 'unenforced'}
                </span>
              )}
              <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={shellScope.rootPath ?? shellScope.toolSource}>
                {shellScope.rootId}
              </span>
              {showScopeDetails && shellScope.rootPath && (
                <span
                  className="max-w-[18rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono"
                  title={shellScope.rootPath}
                >
                  {shellScope.rootPath}
                </span>
              )}
              {showScopeDetails && shellScope.rootAccess && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                  {shellScope.rootAccess}
                </span>
              )}
              {showScopeDetails && shellScope.rootSessionScoped !== undefined && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
                  {shellScope.rootSessionScoped ? 'session-root' : 'persistent-root'}
                </span>
              )}
              {shellScope.cwd && (
                <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={shellScope.cwd}>
                  {shellScope.cwd}
                </span>
              )}
            </>
          )}
          <span className="max-w-[14rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono" title={shellScope.commandPrefix}>
            {shellCommandLabel}
          </span>
          {shellFlags.map((flag) => (
            <span key={flag} className="rounded bg-warning/10 px-1.5 py-0.5 text-warning">
              {flag}
            </span>
          ))}
          {showScopeDetails && !isExternalMcpExecution && shellScope.sandboxBackend && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
              sandbox:{shellScope.sandboxBackend}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.shellKind && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
              shell:{shellScope.shellKind}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.outputEncoding && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">
              encoding:{shellScope.outputEncoding}
            </span>
          )}
          {shellScope.containsPotentialSecret && (
            <span className="rounded bg-warning/10 px-1.5 py-0.5 font-mono text-warning">
              command:redacted
            </span>
          )}
          {!isExternalMcpExecution && shellScope.inheritEnv === true && (
            <span className="rounded bg-warning/10 px-1.5 py-0.5 font-mono text-warning">
              parent-env
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.inheritedEnvKeys && (
            <span
              className="max-w-[18rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono"
              title={shellScope.inheritedEnvKeys.join(', ') || 'none'}
            >
              inherited:{shellScope.inheritedEnvKeys.length}
              {shellScope.inheritedEnvKeys.length > 0 ? ` [${shellScope.inheritedEnvKeys.join(', ')}]` : ''}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.explicitEnvKeys && (
            <span
              className="max-w-[18rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono"
              title={shellScope.explicitEnvKeys.join(', ') || 'none'}
            >
              explicit-env:{shellScope.explicitEnvKeys.length}
              {shellScope.explicitEnvKeys.length > 0 ? ` [${shellScope.explicitEnvKeys.join(', ')}]` : ''}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && rootBindingLabel && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={shellScope.rootBinding}>
              {rootBindingLabel}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.readableRoots?.map((path) => (
            <span
              key={path}
              className="max-w-[18rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono"
              title={path}
            >
              read:{path}
            </span>
          ))}
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => setIsScopeExpanded((prev) => !prev)}
            aria-expanded={isScopeExpanded}
            className="ml-auto flex items-center gap-0.5 text-[11px] text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {isScopeExpanded ? (
              <>
                <CaretUp size={10} />
                {t('approval.scopeCollapse')}
              </>
            ) : (
              <>
                <CaretDown size={10} />
                {t('approval.scopeExpand')}
              </>
            )}
          </DsButton>
        </div>
      )}

      {skillApprovalScope && (
        <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
          {skillApprovalScope.sourceSummary && (
            <span className="max-w-[16rem] truncate rounded bg-muted px-1.5 py-0.5 font-mono" title={skillApprovalScope.sourceSummary}>
              {skillApprovalScope.sourceSummary}
            </span>
          )}
          {skillApprovalScope.expectedSha256Prefix && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={t('skillInstall.approval.sha256Prefix')}>
              sha:{skillApprovalScope.expectedSha256Prefix}
            </span>
          )}
          {skillApprovalScope.skillId && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{skillApprovalScope.skillId}</span>
          )}
          {'overwriteExisting' in skillApprovalScope && skillApprovalScope.overwriteExisting && (
            <span className="rounded bg-destructive/10 px-1.5 py-0.5 font-mono text-destructive">
              overwrite
            </span>
          )}
          {skillApprovalRisk && (
            <Badge
              className={cn(
                'text-2xs px-1.5 py-0',
                SENSITIVITY_COLORS[skillApprovalRisk],
              )}
            >
              {t(
                `skillInstall.approval.risk.${skillApprovalRisk}`,
                skillApprovalRisk,
              )}
            </Badge>
          )}
        </div>
      )}

      {/* P2 人机双写：anki 库卡更新的字段级 diff 预览（非 anki 工具时组件返回 null） */}
      <AnkiCardUpdateDiff toolName={interaction.toolName} arguments={interaction.arguments} />

      {/* Row 2: 参数预览（可折叠） */}
      {argsText !== '{}' && (
        <div>
          {(!desktopAction || isArgsExpanded) && <CustomScrollArea
            orientation="both"
            fullHeight={false}
            className={cn('rounded bg-muted', isArgsExpanded ? 'max-h-40' : 'max-h-16')}
            viewportClassName={isArgsExpanded ? 'max-h-40' : 'max-h-16'}
          >
            <pre className="px-2 py-1 text-xs font-mono text-muted-foreground">
              {isArgsExpanded || !needsTruncation
                ? argsText
                : argsText.slice(0, ARGS_TRUNCATE_THRESHOLD) + ' …'}
            </pre>
          </CustomScrollArea>}
          {(desktopAction || needsTruncation) && (
            <DsButton
              variant="ghost"
              size="sm"
              onClick={() => setIsArgsExpanded((prev) => !prev)}
              className="mt-0.5 flex items-center gap-0.5 text-[11px] text-primary hover:underline [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
            >
              {isArgsExpanded ? (
                <>
                  <CaretUp size={10} />
                  {t('approval.collapseArgs')}
                </>
              ) : (
                <>
                  <CaretDown size={10} />
                  {t('approval.expandArgs')}
                </>
              )}
            </DsButton>
          )}
        </div>
      )}

      {/* Row 3: 操作按钮 / 已决态反馈 */}
      {resolution ? (
        resolvedUserReason && (
          <p className="truncate text-xs text-muted-foreground" title={resolvedUserReason}>
            {t('approval.userReasonLabel')}: {resolvedUserReason}
          </p>
        )
      ) : hasResponded ? (
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
          <Clock size={13} aria-hidden="true" />
          <span>{t('approval.resolution.pending')}</span>
        </div>
      ) : (
      <div className="flex items-center gap-2">
        <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          {/* 拒绝：首次点击展开理由输入行，不立即发送 */}
          <DsButton
            variant="outline"
            size="sm"
            onClick={() => setIsReasonOpen((prev) => !prev)}
            disabled={disabled}
            data-testid={isSkillTrustRequest ? 'skill-trust-reject-btn' : undefined}
            className="text-destructive hover:text-destructive/80 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {isSkillTrustRequest ? t('approval.skillTrustReject') : t('approval.reject')}
          </DsButton>

          {/* 本会话允许（session only；无始终允许 / global persistent） */}
          {!rememberDisabled && (
            <DsButton
              variant="outline"
              size="sm"
              onClick={() => handleResponse('allow_session')}
              disabled={disabled}
              className="text-success hover:text-success/80 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
            >
              {shellScope
                ? t('approval.allowScope')
                : t('approval.allowSession')}
            </DsButton>
          )}

          {/* 本次允许 */}
          <DsButton
            size="sm"
            onClick={() => handleResponse('approve')}
            disabled={disabled}
            autoFocus
            data-testid={isSkillTrustRequest ? 'skill-trust-approve-btn' : undefined}
            className="bg-success text-success-foreground [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {isSkillTrustRequest ? t('approval.skillTrustApprove') : t('approval.approve')}
          </DsButton>
        </div>
      </div>
      )}

      {/* Row 4: 拒绝理由输入（内联展开，非模态） */}
      {isReasonOpen && !disabled && (
        // 📱 flex-wrap + 输入框 coarse 最小宽度：360px 窄屏下两个按钮下沉第二行，
        // 不再挤压输入框；桌面 fine 指针 min-w-0 可收缩，保持单行不变
        <div className="flex flex-wrap items-center gap-1.5">
          <ChatCircleText size={14} className="shrink-0 text-muted-foreground" />
          <input
            type="text"
            value={rejectReason}
            onChange={(e) => setRejectReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                handleRejectWithReason();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                handleRejectImmediately();
              }
            }}
            placeholder={t('approval.rejectReasonPlaceholder')}
            autoFocus
            className={cn(
              'flex-1 min-w-0 px-2 py-1 text-xs rounded-md border border-border/50',
              'bg-background placeholder:text-muted-foreground/50',
              'focus:outline-none focus:ring-1 focus:ring-[color:var(--input-shell-focus)]',
              // 📱 16px 防 iOS 聚焦放大；最小宽度保证窄屏下按钮换行而非挤压输入框
              '[@media(pointer:coarse)]:text-[16px] [@media(pointer:coarse)]:min-w-[12rem]'
            )}
          />
          <DsButton
            variant="ghost"
            size="sm"
            onClick={handleRejectImmediately}
            disabled={disabled}
            className="shrink-0 text-xs text-muted-foreground hover:text-destructive [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {t('approval.rejectDirectly')}
          </DsButton>
          <DsButton
            variant="outline"
            size="sm"
            onClick={handleRejectWithReason}
            disabled={disabled}
            className="shrink-0 text-xs text-destructive hover:text-destructive/80 [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {t('approval.rejectSend')}
          </DsButton>
        </div>
      )}
    </div>
  );
});

BlockingApprovalBar.displayName = 'BlockingApprovalBar';

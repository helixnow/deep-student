/**
 * Chat V2 - BlockingApprovalBar
 *
 * 紧凑型工具审批栏：嵌入输入栏框架内，替换 textarea 区域。
 * 无外边框/阴影，继承 inputContainerRef 外壳样式。
 */

import { useApprovalCountdown } from '../useApprovalCountdown';
import { useApprovalInput } from '@/hooks/useApprovalInput';
import { approvalViewKey, useApprovalSubmission } from '@/hooks/useApprovalSubmission';
import React, { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import { ShieldCheck, ShieldWarning, Clock, CaretDown, CaretUp, ChatCircleText, Check, X, Warning } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ApprovalArguments, ApprovalCommandTargets } from '../ApprovalArguments';
import './BlockingApprovalBar.css';
import { Badge } from '@/components/ui/shad/Badge';
import { registerEventEntries } from '@/hooks/useEventRegistry';
import { cn } from '@/lib/utils';
import { getErrorMessage } from '@/utils/errorUtils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  getExternalToolProviderName,
  getReadableToolName,
} from '@/features/chat/utils/toolDisplayName';
import { destructiveApprovalLabel, getLocalizedApprovalDescription } from '@/features/chat/utils/approvalDescription';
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
  expiresAt?: number;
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

const HASH_PREVIEW_LENGTH = 8;
const decisionButton = '!h-auto min-h-8 min-w-[var(--touch-target-size)] !shrink !whitespace-normal !px-2 py-1 leading-tight [overflow-wrap:anywhere] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]';

const SENSITIVITY_COLORS: Record<string, string> = {
  low: 'bg-success/10 text-success',
  medium: 'bg-warning/10 text-warning',
  high: 'bg-destructive/10 text-destructive',
};

// ============================================================================
// 组件实现
// ============================================================================

export const BlockingApprovalBar: React.FC<BlockingApprovalBarProps> = React.memo(props => {
  const { toolCallId, toolName, arguments: args, runtimeScope, expiresAt } = props.interaction;
  const key = approvalViewKey(props.sessionId, toolCallId, toolName, expiresAt, args, runtimeScope);
  return <ToolApproval key={key} {...props} />;
});

function ToolApproval({
  interaction,
  sessionId,
}: BlockingApprovalBarProps) {
  const { t } = useTranslation(['chatV2', 'common']);
  const remainingSeconds = useApprovalCountdown(interaction.toolCallId, interaction.timeoutSeconds, interaction.expiresAt);
  const { phase, submission } = useApprovalSubmission(interaction, sessionId);
  const isResponding = phase === 'sending';
  const hasResponded = phase === 'sent';
  const destructiveLabel = destructiveApprovalLabel(interaction.toolName);
  const focusReject = interaction.sensitivity === 'high' || Boolean(destructiveLabel);
  const [isReasonOpen, setIsReasonOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  // runtime scope 徽章墙对普通用户不可读，所有设备统一默认折叠为一行决策摘要
  // （沙箱状态 + rootId + cwd + 命令 + 风险 flags）+「详情」展开审计信息。
  const [isScopeExpanded, setIsScopeExpanded] = useState(false);
  const [liveMessage, setLiveMessage] = useState('');
  const cardRef = useRef<HTMLDivElement>(null);
  const initialButtonRef = useRef<HTMLButtonElement>(null);
  const isResolved = Boolean(interaction.resolvedStatus);
  // 倒计时归零 = 后端权威超时已经（或即将）触发。前端不代发拒绝（否则超时会被
  // 误报为「用户拒绝」），只进入禁用等待态，由 tool_approval_request 的
  // onEnd/onError（reason=timeout / approval_timeout）解析出已决态并出队。
  const isTimedOutLocally = !isResolved && !hasResponded && interaction.timeoutSeconds > 0 && remainingSeconds <= 0;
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
  // Runtime scopes keep the provider namespace even when the payload is redacted.
  const source = interaction.runtimeScope?.toolSource;
  const displayToolName = useMemo(
    () => getReadableToolName(interaction.toolName, t, {
      providerName: source?.startsWith('mcp:') ? source.slice(4) : getExternalToolProviderName(interaction.arguments),
      source: source?.startsWith('mcp:') || source === 'mcp' ? 'external' : 'auto',
    }),
    [interaction.toolName, interaction.arguments, source, t]
  );
  const localizedDescription = useMemo(
    () => getLocalizedApprovalDescription(
      interaction.toolName,
      interaction.arguments,
      interaction.description,
      t,
      desktopAction && !isResolved && desktopLabels?.observation === observation ? desktopLabels : undefined,
      displayToolName,
    ),
    [interaction.toolName, interaction.arguments, interaction.description, t, desktopAction, isResolved, desktopLabels, observation, displayToolName],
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
      shellScope.networkAllowed ? t('approval.shellFlagNet', { defaultValue: 'net' }) : null,
      shellScope.hasShellOperators ? t('approval.shellFlagOps', { defaultValue: 'ops' }) : null,
      shellScope.usesScriptRunner ? t('approval.shellFlagRunner', { defaultValue: 'runner' }) : null,
    ].filter((value): value is string => Boolean(value));
  }, [shellScope, t]);
  const rootBindingLabel = shellScope?.rootBinding
    ? `bind:${shellScope.rootBinding.slice(0, HASH_PREVIEW_LENGTH)}`
    : null;
  const isExternalMcpExecution = shellScope?.executionLocation?.startsWith('external') ?? false;
  // RUST-FIX(RF-W09-external-mcp-approval-warning-localized): Rust 把外部 MCP 执行的风险徽标写死为英文，中文界面看不懂这条警示
  const externalMcpWarning = t('approval.scope.externalMcpUnenforced', 'external MCP / local sandbox not enforced');
  const showScopeDetails = isScopeExpanded;

  // 发送审批响应
  // customReason：用户在内联输入框填写的拒绝理由（仅拒绝路径使用）。
  // 显式传参而非读 state，避免倒计时自动拒绝把输入到一半的文本发出去。
  const handleResponse = useCallback(
    async (
      decision: 'approve' | 'allow_session' | 'reject',
      customReason?: string
    ) => {
      // Re-check the absolute deadline when returning from a throttled tab.
      if (isResolved || isTimedOutLocally || (interaction.expiresAt !== undefined && Date.now() >= interaction.expiresAt)) return;
      const playground = 'respond' in interaction && typeof interaction.respond === 'function';
      const current = playground ? undefined : sessionManager.get(sessionId)?.getState().pendingBlockingInteraction;
      if (current !== undefined && current !== interaction) return;
      if (!submission.start()) return;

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
        submission.finish(true);
        setIsReasonOpen(false);
      } catch (error: unknown) {
        submission.finish(false);
        // A later stream can reuse both IDs. Only settle the exact request
        // that the store still owns, even if the old view has been closed.
        const state = playground ? undefined : sessionManager.get(sessionId)?.getState();
        if (state?.pendingBlockingInteraction !== undefined && state.pendingBlockingInteraction !== interaction) return;
        const errorMessage = getErrorMessage(error);
        console.error('[BlockingApprovalBar] Failed to send response:', errorMessage);
        if (errorMessage.toLowerCase().includes('approval_expired')) {
          if (submission.isVisible()) showGlobalNotification(
            'warning',
            t('approval.notification.expiredTitle'),
            t('approval.notification.expiredDetail')
          );
          // 后端已权威告知该审批的等待者不存在（超时/取消/管线消亡）。
          // 审批终止事件是无 messageId 的虚拟块事件，流结束后会被事件桥
          // 静默丢弃——不能只等事件投递，这里直接本地收摊（resolve 为
          // expired 并推进队列），否则审批栏永久占位、每点一次弹一次通知。
          if (state) resolveApprovalLocally(state, interaction.toolCallId, 'expired');
        } else if (submission.isVisible()) {
          showGlobalNotification(
            'error',
            t('approval.notification.responseFailedTitle'),
            t('approval.notification.responseFailedDetail')
          );
        }
      }
    },
    [sessionId, interaction, submission, isResolved, isTimedOutLocally, t]
  );

  // 带理由拒绝（Enter/「发送」按钮）
  const handleRejectWithReason = useCallback(() => {
    handleResponse('reject', rejectReason);
  }, [handleResponse, rejectReason]);

  // 直接拒绝（Esc/「直接拒绝」按钮，不带理由）
  const handleRejectImmediately = useCallback(() => {
    handleResponse('reject');
  }, [handleResponse]);
  const inputHandlers = useApprovalInput(handleRejectImmediately, handleRejectWithReason);
  const { onCompositionEnd } = inputHandlers;

  useLayoutEffect(() => {
    const card = cardRef.current;
    const panel = card?.closest('[data-composer-panel-anchor]');
    const editor = panel?.querySelector<HTMLTextAreaElement>('[data-slot="composer-text-viewport"] textarea');
    const draft = editor?.value;
    const active = document.activeElement;
    // A CLI prompt can already own focus inside this same composer.
    if (active && active !== document.body && active !== editor) return;
    const owner = editor && sessionManager.get(sessionId);
    // Moving focus can commit an in-progress draft before its Enter arrives.
    const dispose = editor && registerEventEntries([
      { target: editor, type: 'compositionend', listener: onCompositionEnd, options: { once: true } },
    ]);
    initialButtonRef.current?.focus({ preventScroll: true });
    return () => {
      dispose?.();
      // InputBarUI keeps the same native editor (and selection) behind the prompt.
      // Do not steal focus from another window, an edited draft or the next prompt.
      if (!editor || (document.activeElement !== document.body && !card?.contains(document.activeElement))) return;
      queueMicrotask(() => {
        if (owner?.getState().pendingBlockingInteraction
          || !editor.isConnected || editor.value !== draft || document.activeElement !== document.body
          || panel?.querySelector('[data-slot="blocking-interaction"]')) return;
        editor.focus({ preventScroll: true });
      });
    };
  }, [sessionId, onCompositionEnd]);

  // a11y 播报：审批请求出现时
  useEffect(() => {
    setLiveMessage(interaction.timeoutSeconds > 0
      ? t('approval.aria.requested', {
        tool: displayToolName,
        seconds: remainingSeconds,
      })
      : t('approval.awaitingApproval') + ' · ' + displayToolName);
    // 仅在新审批请求到达时播报一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [interaction.toolCallId]);

  // a11y 播报：剩余 10 秒警告
  useEffect(() => {
    if (remainingSeconds === 10 && !hasResponded && !isResolved) {
      setLiveMessage(t('approval.aria.countdownWarning', { seconds: remainingSeconds }));
    }
  }, [remainingSeconds, hasResponded, isResolved, t]);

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

  const details = (
    <>
      {/* Row 1: 工具名 + 敏感度 + 倒计时 */}
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck size={16} className="shrink-0 text-warning" aria-hidden="true" />
        <span className="min-w-0 text-sm font-medium">{displayToolName}</span>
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
        ) : !hasResponded && interaction.timeoutSeconds > 0 && (
          <div className="ml-auto flex items-center gap-1.5 shrink-0">
            <div
              role="timer"
              className={cn(
                'flex items-center gap-1 text-xs shrink-0 transition-colors duration-150',
                remainingSeconds <= 10
                  ? 'font-medium text-warning'
                  : 'text-muted-foreground',
              )}
              aria-label={t('approval.aria.autoRejectCountdown', { seconds: remainingSeconds })}
            >
              <Clock size={14} aria-hidden="true" />
              <span aria-hidden="true" className="tabular-nums">{remainingSeconds}s</span>
            </div>
          </div>
        )}
      </div>

      <p className="min-w-0 text-ui leading-relaxed text-foreground whitespace-pre-wrap">
        {localizedDescription}
      </p>
      <ApprovalCommandTargets args={interaction.arguments} description={localizedDescription} />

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
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground [@media(pointer:coarse)]:text-caption [&>span]:max-w-full [&>span]:whitespace-pre-wrap">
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
                  className="rounded bg-muted px-1.5 py-0.5 font-mono"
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
          <span className="rounded bg-muted px-1.5 py-0.5 font-mono" title={shellScope.commandPrefix}>
            {shellCommandLabel}
          </span>
          {showScopeDetails && shellScope.toolSource && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{shellScope.toolSource}</span>
          )}
          {showScopeDetails && isExternalMcpExecution && (
            <span className="rounded bg-muted px-1.5 py-0.5 font-mono">{shellScope.executionLocation}</span>
          )}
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
              className="rounded bg-muted px-1.5 py-0.5 font-mono"
              title={shellScope.inheritedEnvKeys.join(', ') || 'none'}
            >
              inherited:{shellScope.inheritedEnvKeys.length}
              {shellScope.inheritedEnvKeys.length > 0 ? ` [${shellScope.inheritedEnvKeys.join(', ')}]` : ''}
            </span>
          )}
          {showScopeDetails && !isExternalMcpExecution && shellScope.explicitEnvKeys && (
            <span
              className="rounded bg-muted px-1.5 py-0.5 font-mono"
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
              className="rounded bg-muted px-1.5 py-0.5 font-mono"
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
            className="ml-auto flex max-w-full items-center gap-0.5 !whitespace-normal text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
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
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-muted-foreground [@media(pointer:coarse)]:text-caption [&>span]:max-w-full">
          {skillApprovalScope.sourceSummary && (
            <span className="whitespace-pre-wrap rounded bg-muted px-1.5 py-0.5 font-mono" title={skillApprovalScope.sourceSummary}>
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

      <ApprovalArguments args={interaction.arguments} inline />
      {resolvedUserReason && (
        <p className="whitespace-pre-wrap text-xs text-muted-foreground">
          {t('approval.userReasonLabel')}: {resolvedUserReason}
        </p>
      )}
    </>
  );

  return (
    <div
      ref={cardRef}
      {...inputHandlers}
      role="region"
      aria-label={t('approval.title') + ' · ' + displayToolName}
      aria-busy={isResponding || undefined}
      data-slot="tool-approval"
      className="flex min-h-0 min-w-0 max-h-[min(32rem,70dvh)] flex-col gap-2 px-1 py-2 [@media(max-height:300px)]:max-h-none"
    >
      {/* a11y：sr-only 状态播报区（出现 / 剩余 10 秒 / 已到期） */}
      <span className="sr-only" role="status" aria-live="polite">
        {resolution?.label ?? (hasResponded ? t('approval.resolution.pending') : liveMessage)}
      </span>

      <div
        data-slot="tool-approval-details"
        className="min-h-0 min-w-0 space-y-2 overflow-y-auto overscroll-contain px-1 [overflow-wrap:anywhere]"
        role="group"
        aria-label={t('approval.description')}
        tabIndex={0}
      >
        {details}
      </div>

      {/* Actions stay outside the scrolling details, even in short split panes. */}
      {!resolution && (
        hasResponded ? (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            <Clock size={13} aria-hidden="true" />
            <span>{t('approval.resolution.pending')}</span>
          </div>
        ) : (
          <div className="flex min-w-0 shrink-0 items-stretch justify-end gap-1">
            {/* 拒绝：首次点击展开理由输入行，不立即发送 */}
            <DsButton
              variant="outline"
              size="sm"
              ref={focusReject ? initialButtonRef : undefined}
              aria-expanded={isReasonOpen}
              onClick={() => setIsReasonOpen((prev) => !prev)}
              disabled={disabled}
              data-testid={isSkillTrustRequest ? 'skill-trust-reject-btn' : undefined}
              className={decisionButton}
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
                className={cn(decisionButton, 'text-success hover:text-success/80')}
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
              variant={destructiveLabel ? 'danger' : 'default'}
              ref={!focusReject ? initialButtonRef : undefined}
              data-testid={isSkillTrustRequest ? 'skill-trust-approve-btn' : undefined}
              className={cn(
                !destructiveLabel && 'bg-success text-success-foreground',
                decisionButton,
              )}
            >
              {isSkillTrustRequest ? t('approval.skillTrustApprove') : t(destructiveLabel ?? 'approval.approve')}
            </DsButton>
          </div>
        )
      )}

      {/* Row 4: 拒绝理由输入（内联展开，非模态） */}
      {isReasonOpen && !hasResponded && !isResolved && !isTimedOutLocally && (
        <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-1.5 [@media(max-height:300px)]:flex-nowrap">
          <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-1.5">
            <ChatCircleText size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            <input
              type="text"
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              readOnly={isResponding}
              aria-label={t('approval.rejectReasonPlaceholder')}
              placeholder={t('approval.rejectReasonPlaceholder')}
              autoFocus
              className={cn(
                'flex-1 min-w-0 px-2 py-1 text-xs rounded-md border border-border/50',
                'bg-background placeholder:text-muted-foreground/50',
                'focus:outline-none focus:ring-1 focus:ring-[color:var(--input-shell-focus)]',
                // 📱 触屏输入字号和高度跟随系统令牌，避免聚焦时页面放大
                '[@media(pointer:coarse)]:text-lg [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]'
              )}
            />
          </div>
          <div className="flex min-w-0 items-stretch gap-1">
            <DsButton
              variant="ghost"
              size="sm"
              onClick={handleRejectImmediately}
              disabled={disabled}
              className={cn(decisionButton, 'text-xs text-muted-foreground hover:text-destructive')}
            >
              {t('approval.rejectDirectly')}
            </DsButton>
            <DsButton
              variant="outline"
              size="sm"
              onClick={handleRejectWithReason}
              disabled={disabled}
              className={cn(decisionButton, 'text-xs text-destructive hover:text-destructive/80')}
            >
              {t('approval.rejectSend')}
            </DsButton>
          </div>
        </div>
      )}
    </div>
  );
}

BlockingApprovalBar.displayName = 'BlockingApprovalBar';

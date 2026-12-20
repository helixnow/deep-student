/**
 * ExternalCliApprovalBar - 外部编程 CLI 工具调用 Composer 内联审批栏
 *
 * 在外部 CLI 线程处于待审批状态时展示于 Composer 壳体内部上方，
 * 使用原生 Composer 语义 Token 与 DsButton 原语。
 */

import React, { useCallback, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldWarning, TerminalWindow } from '@phosphor-icons/react';
import { cn } from '@/lib/utils';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  ApprovalTargetDetails,
  agentMeshHost,
  resolveAgentDisplayName,
  type MeshApprovalDecision,
  type MeshPendingApproval,
  type MeshThreadState,
} from '@/features/agent-mesh';

export interface ExternalCliApprovalBarProps {
  thread: MeshThreadState;
  approval?: MeshPendingApproval | null;
  className?: string;
}

export const ExternalCliApprovalBar: React.FC<ExternalCliApprovalBarProps> = ({
  thread,
  approval,
  className,
}) => {
  const { t } = useTranslation(['agentMesh', 'common']);
  const [submitting, setSubmitting] = useState(false);

  const effectiveApproval = approval ?? thread.pendingApproval;
  const agentDisplayName = useMemo(
    () => resolveAgentDisplayName(thread.agentId, thread.agentName),
    [thread.agentId, thread.agentName],
  );

  const handleDecision = useCallback(
    async (decision: MeshApprovalDecision) => {
      if (!effectiveApproval || submitting) return;
      setSubmitting(true);
      try {
        const delivered = await agentMeshHost.respondApproval({
          threadId: thread.threadId,
          requestId: effectiveApproval.requestId,
          decision,
        });
        if (!delivered) showGlobalNotification('error', t('agentMesh:approvalBar.notDelivered'));
      } catch (err) {
        showGlobalNotification('error', getErrorMessage(err));
      } finally {
        setSubmitting(false);
      }
    },
    [effectiveApproval, submitting, t, thread.threadId],
  );

  if (!effectiveApproval) {
    return null;
  }

  return (
    <div
      role="region"
      aria-label={t('agentMesh:approvalBar.title', {
        agent: agentDisplayName,
        tool: effectiveApproval.toolName,
      })}
      data-testid="external-cli-approval-bar"
      data-slot="external-approval"
      className={cn(
        'flex min-h-0 min-w-0 flex-col gap-2 rounded-xl border border-border/45 bg-muted/40 px-3 py-2.5 text-xs',
        className,
      )}
    >
      <div className="min-h-0 space-y-2 overflow-y-auto overscroll-contain">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-1">
          <span className="flex min-w-0 max-w-full items-center gap-1.5">
            <ShieldWarning size={14} weight="duotone" className="shrink-0 text-warning" aria-hidden="true" />
            <TerminalWindow size={13} weight="duotone" className="shrink-0 text-primary" aria-hidden="true" />
            <span className="truncate font-medium text-foreground">{agentDisplayName}</span>
          </span>
          <span
            data-testid="external-cli-approval-tool"
            className="min-w-0 rounded border border-border/45 bg-background/60 px-1.5 py-0.5 font-mono text-2xs font-medium text-foreground [overflow-wrap:anywhere]"
          >
            {effectiveApproval.toolName}
          </span>
        </div>

        <ApprovalTargetDetails approval={effectiveApproval} />
      </div>
        <div className="flex min-w-0 max-w-full shrink-0 items-stretch justify-end gap-1">
          <DsButton
            variant="primary"
            size="sm"
            disabled={submitting}
            data-testid="external-cli-approval-allow-once"
            onClick={() => void handleDecision('allow_once')}
            className="!h-auto min-h-7 min-w-[var(--touch-target-size)] !shrink !whitespace-normal !px-1.5 py-1 !text-xs leading-tight [overflow-wrap:anywhere]"
          >
            {t('agentMesh:approvalBar.allowOnce')}
          </DsButton>
          <DsButton
            variant="outline"
            size="sm"
            disabled={submitting}
            data-testid="external-cli-approval-allow-session"
            onClick={() => void handleDecision('allow_session')}
            className="!h-auto min-h-7 min-w-[var(--touch-target-size)] !shrink !whitespace-normal !px-1.5 py-1 !text-xs leading-tight [overflow-wrap:anywhere]"
          >
            {t('agentMesh:approvalBar.allowSession', { defaultValue: '本会话允许' })}
          </DsButton>
          <DsButton
            variant="ghost"
            size="sm"
            disabled={submitting}
            data-testid="external-cli-approval-deny"
            onClick={() => void handleDecision('deny')}
            className="!h-auto min-h-7 min-w-[var(--touch-target-size)] !px-1 py-1 !text-xs leading-tight text-muted-foreground hover:text-destructive"
          >
            {t('agentMesh:approvalBar.deny')}
          </DsButton>
        </div>
    </div>
  );
};

ExternalCliApprovalBar.displayName = 'ExternalCliApprovalBar';

export default ExternalCliApprovalBar;

/**
 * agent-task/PlanSteps — 计划步骤列表
 *
 * - 状态点（pending/running/completed/failed/skipped）
 * - completed/running/failed 且带 result 的步骤可展开查看结果全文
 */

import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, X, CircleNotch, SkipForward, CaretDown, CaretUp } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import type { Step, StepStatus } from './types';

// ============================================================================
// StatusDot
// ============================================================================

const StatusDot: React.FC<{ status: StepStatus; index: number }> = ({ status, index }) => {
  switch (status) {
    case 'running':
      return (
        <span className="inline-flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full bg-[color:hsl(var(--primary))] text-2xs font-bold text-[color:hsl(var(--primary-foreground))]">
          {index + 1}
        </span>
      );
    case 'completed':
      return (
        <span className="inline-flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full text-[color:hsl(var(--success))]">
          <Check size={14} weight="bold" />
        </span>
      );
    case 'failed':
      return (
        <span className="inline-flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full text-[color:hsl(var(--destructive))]">
          <X size={13} weight="bold" />
        </span>
      );
    case 'skipped':
      return (
        <span className="inline-flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full text-[color:var(--text-muted)]">
          <SkipForward size={12} />
        </span>
      );
    default:
      return (
        <span className="inline-flex h-[18px] w-[18px] flex-shrink-0 items-center justify-center rounded-full border border-[color:var(--border-soft)]" />
      );
  }
};

// ============================================================================
// PlanSteps
// ============================================================================

const EXPANDABLE_STATUSES: ReadonlySet<StepStatus> = new Set(['completed', 'failed', 'running']);

export interface PlanStepsProps {
  steps: Step[];
}

export const PlanSteps: React.FC<PlanStepsProps> = ({ steps }) => {
  const { t } = useTranslation('chatV2');
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(new Set());

  const toggleStep = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  return (
    <div className="py-1">
      {steps.map((step, idx) => {
        const key = step.id || String(idx);
        const hasDetail = !!step.result?.trim() && EXPANDABLE_STATUSES.has(step.status);
        const isExpanded = hasDetail && expandedKeys.has(key);

        return (
          <div
            key={key}
            className={cn(
              'mx-1 rounded-[10px] px-3 py-[7px]',
              'transition-colors duration-100',
              'hover:bg-[color:var(--interactive-hover)]',
            )}
          >
            <div className="flex items-start gap-2.5">
              <StatusDot status={step.status} index={idx} />
              <div className="min-w-0 flex-1">
                <span
                  className={cn(
                    'block text-ui leading-snug',
                    step.status === 'completed' && 'line-through text-[color:hsl(var(--success))] opacity-70',
                    step.status === 'running' && 'font-medium text-[color:var(--text-primary)]',
                    step.status === 'failed' && 'text-[color:hsl(var(--destructive))]',
                    step.status === 'skipped' && 'line-through text-[color:var(--text-muted)]',
                    step.status === 'pending' && 'text-[color:var(--text-muted)]',
                  )}
                >
                  {step.description}
                </span>
                {step.status === 'failed' && step.result && !isExpanded && (
                  <span className="mt-0.5 block truncate text-xs text-[color:hsl(var(--destructive))] opacity-60">
                    {step.result}
                  </span>
                )}
              </div>
              {step.status === 'running' && (
                <CircleNotch size={13} className="mt-[3px] flex-shrink-0 animate-spin text-[color:hsl(var(--primary))]" />
              )}
              {hasDetail && (
                <DsButton
                  variant="ghost"
                  size="sm"
                  onClick={() => toggleStep(key)}
                  aria-expanded={isExpanded}
                  aria-label={isExpanded ? t('agentPanel.stepDetailCollapse') : t('agentPanel.stepDetailExpand')}
                  title={isExpanded ? t('agentPanel.stepDetailCollapse') : t('agentPanel.stepDetailExpand')}
                  className={cn(
                    'mt-[2px] !h-auto !min-w-0 flex-shrink-0 !gap-0 !rounded-[5px] !border-none !bg-transparent !p-0.5 !shadow-none',
                    'text-[color:var(--text-muted)] hover:!bg-[color:var(--interactive-hover)] hover:text-[color:var(--text-primary)]',
                    "relative [@media(pointer:coarse)]:after:absolute [@media(pointer:coarse)]:after:-inset-3.5 [@media(pointer:coarse)]:after:content-['']",
                  )}
                >
                  {isExpanded ? <CaretUp size={10} /> : <CaretDown size={10} />}
                </DsButton>
              )}
            </div>
            {isExpanded && (
              <div
                className={cn(
                  'mt-1 ml-[28px] border-l-2 py-0.5 pl-2.5',
                  'text-xs leading-relaxed whitespace-pre-wrap break-words',
                  step.status === 'failed'
                    ? 'border-[color:hsl(var(--destructive)/0.35)] text-[color:hsl(var(--destructive))]'
                    : 'border-[color:var(--border-soft)] text-[color:var(--text-secondary)]',
                )}
              >
                {step.result}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};

export default PlanSteps;

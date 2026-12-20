import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/scroll-area';

interface ApprovalArgumentsProps {
  args: Record<string, unknown>;
  children?: React.ReactNode;
}

/** Keep the host's display-safe payload out of the decision view until requested. */
export function ApprovalArguments({ args, children }: ApprovalArgumentsProps) {
  const { t } = useTranslation('chatV2');
  const [expanded, setExpanded] = useState(false);
  const hasArgs = Object.keys(args).length > 0;
  if (!hasArgs && !children) return null;

  return (
    <>
      {hasArgs && expanded && (
        <ScrollArea
          orientation="vertical"
          className="max-h-40 rounded-md border border-border/60"
          viewportClassName="max-h-40"
        >
          <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] px-2 py-1.5 text-xs font-mono">
            {JSON.stringify(args, null, 2)}
          </pre>
        </ScrollArea>
      )}
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {hasArgs && (
          <DsButton
            variant="ghost"
            size="sm"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="gap-1 px-1 text-xs text-muted-foreground hover:text-foreground [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          >
            {expanded ? <CaretUp size={12} /> : <CaretDown size={12} />}
            {expanded ? t('approval.hideParams') : t('approval.showParams')}
          </DsButton>
        )}
        {children}
      </div>
    </>
  );
}

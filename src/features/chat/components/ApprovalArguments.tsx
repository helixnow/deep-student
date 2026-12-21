import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretUp } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { ScrollArea } from '@/components/ui/scroll-area';

interface ApprovalArgumentsProps {
  args: Record<string, unknown>;
  /** The containing approval details already have a keyboard-scrollable viewport. */
  inline?: boolean;
}

/** A command summary can otherwise hide the file or working directory it targets. */
export function ApprovalCommandTargets({ args, description }: {
  args: Record<string, unknown>;
  description: string;
}) {
  if (typeof args.command !== 'string' || !args.command.trim()) return null;
  const fields = ['path', 'file_path', 'filepath', 'targetPath', 'target_path', 'cwd']
    .filter(key => typeof args[key] === 'string' && args[key].trim());
  if (!description.includes(args.command)) fields.push('command');
  if (!fields.length) return null;

  return (
    <dl className="min-w-0 space-y-1 font-mono text-xs [overflow-wrap:anywhere] [@media(pointer:coarse)]:text-caption">
      {fields.map(key => (
        <div key={key} className="flex flex-wrap gap-x-2">
          <dt className="text-muted-foreground">{key}</dt>
          <dd className="min-w-0 whitespace-pre-wrap">{String(args[key])}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Keep the host's display-safe payload out of the decision view until requested. */
export function ApprovalArguments({ args, inline }: ApprovalArgumentsProps) {
  const { t } = useTranslation('chatV2');
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (expanded) toggle.current?.scrollIntoView({ block: 'start' });
  }, [expanded]);
  if (!Object.keys(args).length) return null;

  const contents = expanded && (
    <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] px-2 py-1.5 text-xs font-mono [@media(pointer:coarse)]:text-caption">
      {JSON.stringify(args, null, 2)}
    </pre>
  );
  return (
    <div className="min-w-0">
      <DsButton
        ref={toggle}
        variant="ghost"
        size="sm"
        onClick={() => setExpanded(prev => !prev)}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
        className="!h-auto min-h-8 max-w-full !whitespace-normal gap-1 px-1 text-xs text-muted-foreground hover:text-foreground [overflow-wrap:anywhere] [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
      >
        {expanded ? <CaretUp size={12} aria-hidden="true" /> : <CaretDown size={12} aria-hidden="true" />}
        {expanded ? t('approval.hideParams') : t('approval.showParams')}
      </DsButton>
      {expanded && (
        <div id={detailsId} className="min-w-0 rounded-md border border-border/60">
          {inline ? (
            <div role="region" aria-label={t('approval.arguments')} tabIndex={0}>{contents}</div>
          ) : (
            <ScrollArea
              orientation="vertical"
              className="max-h-40"
              viewportClassName="max-h-40"
              viewportProps={{ role: 'region', 'aria-label': t('approval.arguments'), tabIndex: 0 }}
            >
              {contents}
            </ScrollArea>
          )}
        </div>
      )}
    </div>
  );
}

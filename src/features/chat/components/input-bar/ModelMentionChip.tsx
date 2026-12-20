/**
 * ModelMentionChip - 统一 `@agent` / `@model` 提及芯片组件（h-7 rounded-lg text-xs）
 */

import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { Robot, TerminalWindow, UsersThree, X } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import {
  WorkspaceFolderPill,
  formatCompactCliModelName,
  resolveAgentDisplayName,
} from '@/features/agent-mesh';
import type { ModelInfo } from '../../utils/parseModelMentions';
import {
  agentMentionLabel,
  isAgentMentionItem,
  isExternalCliMentionItem,
} from './useModelMentionAutocomplete';

export interface ModelMentionChipProps {
  model: ModelInfo;
  onRemove: (modelId: string) => void;
  disabled?: boolean;
  className?: string;
}

function simplifyModelName(name: string, modelId?: string): string {
  let simplified = name || modelId || '';
  const dashIndex = simplified.indexOf(' - ');
  if (dashIndex !== -1) {
    simplified = simplified.slice(dashIndex + 3);
  }

  const trimmed = simplified.trim();
  const looksLikeHumanLabel = /[\s（()\u4e00-\u9fff]/.test(trimmed);

  if (looksLikeHumanLabel) {
    simplified = trimmed.replace(/[（(].*?[）)]/g, '').trim();
  } else {
    const parts = trimmed.split('/');
    if (parts.length > 1) {
      simplified = parts[parts.length - 1];
    } else {
      simplified = trimmed;
    }
  }

  if (!simplified) {
    simplified = modelId || name;
  }

  return simplified;
}

export const ModelMentionChip: React.FC<ModelMentionChipProps> = ({
  model,
  onRemove,
  disabled = false,
  className,
}) => {
  const { t } = useTranslation(['common', 'chatV2']);
  const handleRemove = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!disabled) {
        onRemove(model.id);
      }
    },
    [model.id, onRemove, disabled],
  );

  if (isAgentMentionItem(model)) {
    const AgentIcon =
      model.driverKind === 'swarm_broadcast'
        ? UsersThree
        : model.driverKind === 'builtin'
          ? Robot
          : TerminalWindow;

    return (
      <span
        className={cn(
          'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5',
          'border border-border/45 bg-foreground/[0.035] text-xs font-medium text-foreground',
          'select-none cursor-default transition-colors duration-150',
          disabled && 'opacity-60',
          !disabled && 'hover:bg-foreground/[0.06]',
          className,
        )}
        style={{ WebkitTextSizeAdjust: '100%', textSizeAdjust: '100%' } as React.CSSProperties}
        title={model.name}
        data-testid={`agent-mention-chip-${model.agentHandle}`}
        data-model-id={model.id}
        data-agent-handle={model.agentHandle}
      >
        <AgentIcon size={12} weight="duotone" className="shrink-0 text-primary/85" />
        <span className="max-w-[110px] truncate">@{agentMentionLabel(model)}</span>
        {!disabled && (
          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            onClick={handleRemove}
            className={cn(
              'ml-0.5 -mr-1 h-4 w-4 rounded p-0 opacity-60 hover:bg-[var(--interactive-hover)] hover:opacity-100 relative',
              coarseHitClassForBadge16,
            )}
            aria-label={t('chatV2:common.removeNamed', { name: model.name })}
          >
            <X size={10} weight="bold" />
          </DsButton>
        )}
      </span>
    );
  }

  const simplifiedName = simplifyModelName(model.name, model.model);
  const displayName =
    simplifiedName.length > 30 ? simplifiedName.slice(0, 27) + '...' : simplifiedName;

  return (
    <span
      className={cn(
        'inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5',
        'border border-border/40 bg-muted/70 text-xs font-medium text-foreground',
        'select-none cursor-default transition-colors duration-150',
        disabled && 'opacity-60',
        !disabled && 'hover:bg-muted',
        className,
      )}
      style={{ WebkitTextSizeAdjust: '100%', textSizeAdjust: '100%' } as React.CSSProperties}
      title={model.name}
      data-model-id={model.id}
    >
      <span className="text-xs leading-none text-primary/70">@</span>
      <span className="max-w-[96px] truncate">{displayName}</span>
      {!disabled && (
        <DsButton
          variant="ghost"
          size="icon"
          iconOnly
          onClick={handleRemove}
          className={cn(
            'ml-0.5 -mr-1 h-4 w-4 rounded p-0 opacity-60 hover:bg-[var(--interactive-hover)] hover:opacity-100 relative',
            coarseHitClassForBadge16,
          )}
          aria-label={t('chatV2:common.removeNamed', { name: model.name })}
        >
          <X size={10} weight="bold" />
        </DsButton>
      )}
    </span>
  );
};

export interface ModelMentionChipsProps {
  models: ModelInfo[];
  onRemove: (modelId: string) => void;
  disabled?: boolean;
  sessionId?: string | null;
  sessionCliAgent?: { id: string; name: string; selectedModel?: string | null } | null;
  hasBoundWorkspace?: boolean;
  onClearSessionCli?: () => void;
  className?: string;
}

export const ModelMentionChips: React.FC<ModelMentionChipsProps> = ({
  models,
  onRemove,
  disabled = false,
  sessionId,
  sessionCliAgent,
  hasBoundWorkspace = false,
  onClearSessionCli,
  className,
}) => {
  const { t } = useTranslation(['common', 'chatV2', 'agentMesh']);
  const firstExternalAgent = models.find(isExternalCliMentionItem);
  const showWorkspacePill =
    Boolean(firstExternalAgent) || Boolean(sessionCliAgent) || Boolean(hasBoundWorkspace);

  if (models.length === 0 && !sessionCliAgent && !hasBoundWorkspace) {
    return null;
  }

  const effectiveSessionId = sessionId ?? firstExternalAgent?.sessionId;
  const sessionCliDisplayName = sessionCliAgent
    ? resolveAgentDisplayName(sessionCliAgent.id, sessionCliAgent.name)
    : '';
  const sessionCliBadgeLabel =
    sessionCliAgent?.selectedModel?.trim()
      ? `${sessionCliDisplayName} · ${formatCompactCliModelName(sessionCliAgent.selectedModel)}`
      : sessionCliDisplayName;

  return (
    <div
      data-testid={
        models.length === 0 && (sessionCliAgent || hasBoundWorkspace)
          ? 'session-cli-workspace-bar'
          : undefined
      }
      className={cn('contents', className)}
    >
      {models.length === 0 && sessionCliAgent && (
        <span
          data-testid={`session-cli-engine-badge-${sessionCliAgent.id}`}
          title={
            sessionCliAgent.selectedModel
              ? `${sessionCliDisplayName} (${sessionCliAgent.selectedModel})`
              : sessionCliDisplayName
          }
          className={cn(
            'inline-flex h-7 items-center gap-1.5 rounded-lg border border-border/45 bg-muted/40 px-2.5 text-xs font-medium text-foreground select-none',
            disabled && 'opacity-60',
          )}
        >
          <TerminalWindow size={12} weight="duotone" className="shrink-0 text-primary" />
          <span className="max-w-[200px] truncate">{sessionCliBadgeLabel}</span>
          {!disabled && onClearSessionCli && (
            <DsButton
              variant="ghost"
              size="icon"
              iconOnly
              onClick={(e) => {
                e.preventDefault();
                e.stopPropagation();
                onClearSessionCli();
              }}
              className={cn(
                'ml-0.5 -mr-1 h-4 w-4 rounded p-0 opacity-60 hover:bg-[var(--interactive-hover)] hover:opacity-100 relative',
                coarseHitClassForBadge16,
              )}
              aria-label={t('chatV2:common.removeNamed', {
                name: sessionCliDisplayName,
                defaultValue: `移除 ${sessionCliDisplayName}`,
              })}
            >
              <X size={10} weight="bold" />
            </DsButton>
          )}
        </span>
      )}
      {models.map((model) => (
        <ModelMentionChip
          key={model.id}
          model={model}
          onRemove={onRemove}
          disabled={disabled}
        />
      ))}
      {showWorkspacePill && (
        <WorkspaceFolderPill
          sessionId={effectiveSessionId}
          disabled={disabled}
        />
      )}
    </div>
  );
};

export default ModelMentionChip;

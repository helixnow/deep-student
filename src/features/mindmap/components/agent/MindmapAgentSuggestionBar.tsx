import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  ArrowBendUpRight,
  ArrowCounterClockwise,
  CaretDown,
  Check,
  Crosshair,
  GitBranch,
  PencilSimple,
  Plus,
  Trash,
  X,
} from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { DsButton } from '@/components/ui/DsButton';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { cn } from '@/utils/cn';
import { getErrorMessage } from '@/utils/errorUtils';
import {
  acceptMindmapSuggestion,
  acceptMindmapSuggestionBranch,
  dismissMindmapSuggestion,
  rejectMindmapSuggestionBranch,
  revertLastAcceptedMindmapSuggestion,
  CHECKPOINT_TTL_MS,
  clearAcceptedMindmapCheckpoint,
  getAcceptedMindmapCheckpoint,
  getMindmapSuggestion,
  subscribeMindmapSuggestions,
  summarizeSuggestionOps,
  type GhostBranchKind,
  type MindmapAgentSuggestion,
  type MindmapSuggestionApplyResult,
} from '@/stores/mindmapSuggestionStore';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import { requestGhostProposalCameraFocus } from './MindMapGhostProposalLayer';
import '../../styles/ghost-proposal.css';

// ============================================================================
// Props 定义
// ============================================================================

export interface MindmapAgentSuggestionBarProps {
  mindmapId: string;
}

function renderBranchKindIcon(kind: GhostBranchKind): React.ReactNode {
  switch (kind) {
    case 'add_branch':
      return <Plus size={11} weight="bold" className="shrink-0" aria-hidden="true" />;
    case 'remove_subtree':
      return <Trash size={11} weight="bold" className="shrink-0" aria-hidden="true" />;
    case 'move_branch':
      return <ArrowBendUpRight size={11} weight="bold" className="shrink-0" aria-hidden="true" />;
    case 'modify_node':
    default:
      return <PencilSimple size={11} weight="bold" className="shrink-0" aria-hidden="true" />;
  }
}

// ============================================================================
// 组件实现
// ============================================================================

export const MindmapAgentSuggestionBar: React.FC<MindmapAgentSuggestionBarProps> = ({
  mindmapId,
}) => {
  const { t } = useTranslation(['mindmap', 'graph_conflict']);
  const storeApi = useMindMapStoreApi();
  const branchListDomId = useId();
  const branchListRef = useRef<HTMLDivElement>(null);

  const [, setVersion] = useState(0);
  const [applying, setApplying] = useState(false);
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);

  const currentView = useMindMapStore((s) => s.currentView);
  const storeMindmapId = useMindMapStore((s) => s.mindmapId);
  const docVersion = useMindMapStore((s) => s._documentVersion);

  useEffect(() => {
    return subscribeMindmapSuggestions((changed) => {
      if (changed === mindmapId) setVersion((v) => v + 1);
    });
  }, [mindmapId]);

  const suggestion: MindmapAgentSuggestion | null = getMindmapSuggestion(mindmapId);
  const rawCheckpoint = getAcceptedMindmapCheckpoint(mindmapId);

  const hasSubsequentManualEdit =
    rawCheckpoint !== null &&
    storeMindmapId === mindmapId &&
    docVersion !== rawCheckpoint.postAcceptDocVersion;

  useEffect(() => {
    if (hasSubsequentManualEdit) {
      clearAcceptedMindmapCheckpoint(mindmapId);
    }
  }, [hasSubsequentManualEdit, mindmapId]);

  useEffect(() => {
    if (!rawCheckpoint || hasSubsequentManualEdit) return undefined;
    const remainingMs = Math.max(0, CHECKPOINT_TTL_MS - (Date.now() - rawCheckpoint.acceptedAt));
    const timer = setTimeout(() => {
      clearAcceptedMindmapCheckpoint(mindmapId);
    }, remainingMs + 10);
    return () => clearTimeout(timer);
  }, [rawCheckpoint, hasSubsequentManualEdit, mindmapId]);

  useEffect(() => {
    setManualExpanded(null);
  }, [suggestion?.id, currentView]);

  const activeCheckpoint = hasSubsequentManualEdit ? null : rawCheckpoint;

  const notifyApplyResult = useCallback(
    (result: MindmapSuggestionApplyResult, options?: { showSuccess?: boolean }) => {
      if (result.failed.length > 0) {
        showGlobalNotification(
          'warning',
          result.applied === 0
            ? result.failed[0]
            : t('mindmap:agent.suggestion_bar.accept_partial', {
                applied: result.applied,
                failed: result.failed.length,
              }),
          result.applied === 0 && result.failed.length <= 1
            ? undefined
            : result.failed.slice(0, 3).join('\n'),
        );
      } else if (options?.showSuccess) {
        showGlobalNotification(
          'success',
          t('mindmap:agent.suggestion_bar.accepted', {
            count: result.applied,
          }),
        );
      }
      if (result.applied > 0 && !result.saved) {
        showGlobalNotification('warning', t('mindmap:agent.suggestion_bar.save_failed'));
      }
    },
    [t],
  );

  const handleAcceptAll = useCallback(async () => {
    if (!suggestion || applying) return;
    setApplying(true);
    try {
      const result = await acceptMindmapSuggestion(suggestion.id, mindmapId);
      if (!result) return;
      notifyApplyResult(result, { showSuccess: true });
    } finally {
      setApplying(false);
    }
  }, [suggestion, applying, mindmapId, notifyApplyResult]);

  const handleDismissPending = useCallback(() => {
    dismissMindmapSuggestion(mindmapId);
  }, [mindmapId]);

  const handleAcceptBranch = useCallback(
    async (branchId: string) => {
      if (!suggestion || applying) return;
      setApplying(true);
      try {
        const result = await acceptMindmapSuggestionBranch(suggestion.id, mindmapId, branchId);
        if (!result) return;
        notifyApplyResult(result, { showSuccess: true });
      } finally {
        setApplying(false);
      }
    },
    [suggestion, applying, mindmapId, notifyApplyResult],
  );

  const handleRejectBranch = useCallback(
    (branchId: string) => {
      if (!suggestion || applying) return;
      rejectMindmapSuggestionBranch(suggestion.id, mindmapId, branchId);
      showGlobalNotification(
        'info',
        t('mindmap:agent.suggestion_bar.branch_rejected', {
          defaultValue: '已放弃该分支建议',
        }),
      );
    },
    [suggestion, applying, mindmapId, t],
  );

  const handleLocateProposal = useCallback(
    (branchId?: string | null) => {
      if (!suggestion) return;
      if (storeApi.getState().currentView !== 'mindmap') {
        storeApi.getState().setCurrentView('mindmap');
      }
      requestGhostProposalCameraFocus(mindmapId, branchId ?? null);
    },
    [suggestion, mindmapId, storeApi],
  );

  const handleBranchListKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.key === 'Escape' && currentView === 'mindmap') {
        e.preventDefault();
        e.stopPropagation();
        setManualExpanded(false);
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      const listEl = branchListRef.current;
      if (!listEl) return;
      const focusables = Array.from(
        listEl.querySelectorAll<HTMLButtonElement>(
          'button[data-ghost-row-primary="true"]:not(:disabled)',
        ),
      );
      if (focusables.length === 0) return;
      const activeEl = document.activeElement;
      const currentRow =
        activeEl instanceof HTMLElement ? activeEl.closest('[data-branch-id]') : null;
      const currentPrimary = currentRow?.querySelector<HTMLButtonElement>(
        'button[data-ghost-row-primary="true"]',
      );
      const currentIdx = currentPrimary ? focusables.indexOf(currentPrimary) : -1;
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const nextIdx =
        currentIdx < 0
          ? delta > 0
            ? 0
            : focusables.length - 1
          : (currentIdx + delta + focusables.length) % focusables.length;
      focusables[nextIdx]?.focus();
    },
    [currentView],
  );

  const handleRevertCheckpoint = useCallback(async () => {
    if (applying) return;
    setApplying(true);
    try {
      const ok = await revertLastAcceptedMindmapSuggestion(mindmapId);
      if (ok) {
        showGlobalNotification('success', t('graph_conflict:mindmapGhost.revertedToast'));
      } else {
        showGlobalNotification(
          'warning',
          t('graph_conflict:mindmapGhost.revertFailedToast', {
            error: t('mindmap:versions.restoreFailed'),
          }),
        );
      }
    } catch (error) {
      showGlobalNotification(
        'warning',
        t('graph_conflict:mindmapGhost.revertFailedToast', {
          error: getErrorMessage(error),
        }),
      );
    } finally {
      setApplying(false);
    }
  }, [applying, mindmapId, t]);

  const handleDismissCheckpoint = useCallback(() => {
    clearAcceptedMindmapCheckpoint(mindmapId);
  }, [mindmapId]);

  const formatBranchKind = (kind: GhostBranchKind): string => {
    switch (kind) {
      case 'add_branch':
        return t('graph_conflict:mindmapGhost.branchAddKind');
      case 'remove_subtree':
        return t('graph_conflict:mindmapGhost.branchRemoveKind');
      case 'move_branch':
        return t('graph_conflict:mindmapGhost.branchMoveKind');
      case 'modify_node':
      default:
        return t('graph_conflict:mindmapGhost.branchModifyKind');
    }
  };

  if (suggestion) {
    const summary = summarizeSuggestionOps(suggestion.ops);
    const statItems: Array<{ key: string; text: string; tone: 'add' | 'remove' | 'neutral' }> = [];
    if (summary.added > 0) {
      statItems.push({
        key: 'added',
        text: t('mindmap:agent.suggestion_bar.added', { count: summary.added }),
        tone: 'add',
      });
    }
    if (summary.updated > 0) {
      statItems.push({
        key: 'updated',
        text: t('mindmap:agent.suggestion_bar.updated', { count: summary.updated }),
        tone: 'neutral',
      });
    }
    if (summary.removed > 0) {
      statItems.push({
        key: 'removed',
        text: t('mindmap:agent.suggestion_bar.removed', { count: summary.removed }),
        tone: 'remove',
      });
    }
    if (summary.moved > 0) {
      statItems.push({
        key: 'moved',
        text: t('mindmap:agent.suggestion_bar.moved', { count: summary.moved }),
        tone: 'neutral',
      });
    }

    const isBranchListExpanded =
      manualExpanded !== null ? manualExpanded : currentView === 'outline';

    const locateProposalLabel = t('graph_conflict:mindmapGhost.locateProposal', {
      defaultValue: '定位预览',
    });
    const locateBranchLabel = t('graph_conflict:mindmapGhost.locateBranch', {
      defaultValue: '定位分支',
    });

    return (
      <div
        className="mm-inline-banner border-b border-border/35 bg-[var(--mm-ghost-bar-bg)] text-[var(--mm-text)]"
        role="alert"
        aria-live="polite"
      >
        <div className="flex flex-wrap items-center gap-2 px-3.5 py-1.5">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium shrink-0">
            <GitBranch
              size={13}
              weight="bold"
              className="shrink-0 text-[var(--mm-ghost-accent)]"
              aria-hidden="true"
            />
            <span>{t('mindmap:agent.suggestion_bar.title')}</span>
          </span>

          {statItems.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 min-w-0">
              {statItems.map((item) => (
                <span
                  key={item.key}
                  className={cn(
                    'inline-flex items-center rounded-full border px-1.5 py-0.5 font-mono tabular-nums text-2xs leading-none',
                    item.tone === 'add' &&
                      'border-[var(--mm-celadon-border)] bg-[var(--mm-celadon-pill-bg)] text-[var(--mm-ghost-accent)]',
                    item.tone === 'remove' &&
                      'border-[var(--mm-ghost-remove-border)] bg-[var(--mm-ghost-remove-bg)] text-[var(--mm-ghost-remove-fg)]',
                    item.tone === 'neutral' &&
                      'border-border/40 bg-transparent text-[var(--mm-text-secondary)]',
                  )}
                >
                  {item.text}
                </span>
              ))}
            </div>
          )}

          {suggestion.branches.length > 0 && (
            <DsButton
              variant="ghost"
              size="sm"
              className="h-auto rounded-full border border-border/35 px-2 py-0.5 text-2xs font-mono tabular-nums text-[var(--mm-text-secondary)] hover:bg-[var(--mm-celadon-pill-bg)] transition-colors motion-reduce:transition-none"
              aria-expanded={isBranchListExpanded}
              aria-controls={isBranchListExpanded ? branchListDomId : undefined}
              onClick={() => setManualExpanded(!isBranchListExpanded)}
            >
              <span>
                {t('graph_conflict:mindmapGhost.toggleBranchList', {
                  count: suggestion.branches.length,
                })}
              </span>
              <CaretDown
                size={12}
                aria-hidden="true"
                className={cn(
                  'shrink-0 transition-transform duration-150 motion-reduce:transition-none',
                  isBranchListExpanded && 'rotate-180',
                )}
              />
            </DsButton>
          )}

          <DsButton
            variant="ghost"
            size="sm"
            data-testid="mindmap-ghost-locate-btn"
            className="h-auto rounded-full border border-border/35 px-2 py-0.5 text-2xs text-[var(--mm-text-secondary)] hover:text-[var(--mm-primary)] hover:bg-[var(--mm-celadon-pill-bg)] transition-colors motion-reduce:transition-none"
            disabled={applying}
            onClick={() => handleLocateProposal(null)}
            aria-label={locateProposalLabel}
            title={locateProposalLabel}
          >
            <Crosshair size={12} weight="bold" className="mr-1 shrink-0" aria-hidden="true" />
            <span>{locateProposalLabel}</span>
          </DsButton>

          <div className="ml-auto flex shrink-0 items-center gap-1">
            <DsButton
              variant="ghost"
              className="ds-btn h-6 px-2 text-xs shrink-0 text-[var(--mm-primary)] hover:bg-[var(--mm-celadon-pill-bg-hover)] transition-colors motion-reduce:transition-none"
              disabled={applying}
              onClick={() => {
                void handleAcceptAll();
              }}
            >
              <Check size={13} className="mr-1 shrink-0" aria-hidden="true" />
              <span>{t('graph_conflict:mindmapGhost.acceptAll')}</span>
            </DsButton>
            <DsButton
              variant="ghost"
              className="ds-btn h-6 px-2 text-xs shrink-0 text-[var(--mm-text-secondary)] hover:bg-[var(--mm-celadon-pill-bg)] transition-colors motion-reduce:transition-none"
              disabled={applying}
              onClick={handleDismissPending}
              aria-label={t('graph_conflict:mindmapGhost.revertAll')}
            >
              <X size={13} className="mr-1 shrink-0" aria-hidden="true" />
              <span>{t('graph_conflict:mindmapGhost.revertAll')}</span>
            </DsButton>
          </div>
        </div>

        {isBranchListExpanded && suggestion.branches.length > 0 && (
          <div
            id={branchListDomId}
            ref={branchListRef}
            role="list"
            onKeyDown={handleBranchListKeyDown}
            className="border-t border-border/35 divide-y divide-border/35 px-3.5 py-1"
            data-testid="mindmap-ghost-branch-list"
          >
            {suggestion.branches.map((branch) => (
              <div
                key={branch.branchId}
                role="listitem"
                data-branch-id={branch.branchId}
                className="flex items-center gap-2 py-1 text-xs"
              >
                <span
                  className={cn(
                    'inline-flex shrink-0 items-center gap-1 text-2xs font-medium',
                    branch.kind === 'remove_subtree'
                      ? 'text-[var(--mm-ghost-remove-fg)]'
                      : 'text-[var(--mm-ghost-accent)]',
                  )}
                >
                  {renderBranchKindIcon(branch.kind)}
                  <span>{formatBranchKind(branch.kind)}</span>
                </span>
                <span className="min-w-0 flex-1 truncate text-[var(--mm-text)]">
                  {branch.summaryLabel}
                </span>
                {branch.affectedNodeCount > 1 && (
                  <span className="shrink-0 font-mono tabular-nums text-2xs text-[var(--mm-text-secondary)]">
                    {branch.kind === 'remove_subtree'
                      ? `-${branch.affectedNodeCount}`
                      : `+${branch.affectedNodeCount}`}
                  </span>
                )}
                <div className="flex shrink-0 items-center gap-1 [@media(pointer:coarse)]:gap-2">
                  <DsButton
                    variant="ghost"
                    size="sm"
                    data-ghost-row-primary="true"
                    data-testid={`mindmap-ghost-locate-branch-${branch.branchId}`}
                    className="mm-ghost-action-btn mm-ghost-action-btn--reject motion-reduce:transition-none motion-reduce:transform-none"
                    disabled={applying}
                    onClick={() => handleLocateProposal(branch.branchId)}
                    aria-label={`${locateBranchLabel}: ${branch.summaryLabel}`}
                    title={locateBranchLabel}
                  >
                    <Crosshair size={11} weight="bold" className="shrink-0" aria-hidden="true" />
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="mm-ghost-action-btn motion-reduce:transition-none motion-reduce:transform-none"
                    disabled={applying}
                    onClick={() => {
                      void handleAcceptBranch(branch.branchId);
                    }}
                  >
                    <Check size={12} weight="bold" className="shrink-0" aria-hidden="true" />
                    <span>{t('graph_conflict:mindmapGhost.acceptBranch')}</span>
                  </DsButton>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    className="mm-ghost-action-btn mm-ghost-action-btn--reject motion-reduce:transition-none motion-reduce:transform-none"
                    disabled={applying}
                    onClick={() => handleRejectBranch(branch.branchId)}
                  >
                    <X size={12} weight="bold" className="shrink-0" aria-hidden="true" />
                    <span>{t('graph_conflict:mindmapGhost.rejectBranch')}</span>
                  </DsButton>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (activeCheckpoint) {
    return (
      <div
        className="mm-inline-banner flex flex-wrap items-center gap-2 border-b border-border/35 bg-[var(--mm-ghost-bar-bg)] px-3.5 py-1.5 text-[var(--mm-text)]"
        role="status"
        aria-live="polite"
        data-testid="mindmap-ghost-checkpoint-bar"
      >
        <Check size={13} className="shrink-0 text-[var(--mm-primary)]" aria-hidden="true" />
        <span className="font-mono tabular-nums text-xs">
          {t('graph_conflict:mindmapGhost.checkpointBanner', {
            count: activeCheckpoint.appliedCount,
          })}
        </span>
        <span className="text-xs text-[var(--mm-text-secondary)]">
          {`(${t('graph_conflict:mindmapGhost.checkpointSavedHint')})`}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <DsButton
            variant="ghost"
            className="ds-btn h-6 px-2 text-xs shrink-0 text-[var(--mm-primary)] hover:bg-[var(--mm-celadon-pill-bg-hover)] transition-colors motion-reduce:transition-none"
            disabled={applying}
            onClick={() => {
              void handleRevertCheckpoint();
            }}
          >
            <ArrowCounterClockwise size={13} className="mr-1 shrink-0" aria-hidden="true" />
            <span>{t('graph_conflict:mindmapGhost.revertAll')}</span>
          </DsButton>
          <DsButton
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-full text-[var(--mm-text-secondary)] hover:bg-[var(--mm-celadon-pill-bg)] transition-colors motion-reduce:transition-none"
            disabled={applying}
            onClick={handleDismissCheckpoint}
            aria-label={t('graph_conflict:mindmapGhost.dismissCheckpoint')}
          >
            <X size={13} />
          </DsButton>
        </div>
      </div>
    );
  }

  return null;
};

export default MindmapAgentSuggestionBar;

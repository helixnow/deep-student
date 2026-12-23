/**
 * MemoryKernelPanel — 学习偏好与目标折叠栏
 *
 * 采用纸墨轻分割线融入记忆列表页面流：
 * 1. 当尚无自定义规则与学习目标时默认收起为简洁单行摘要条，不抢占记忆列表主视觉；
 * 2. 展开态提供直白自然的学习偏好要求、薄弱环节与当前学习目标管理；
 * 3. 保留完整增删改、5 秒撤销、梳理建议、注入内容预览与 10 版历史快照回滚能力。
 */
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { invoke } from '@tauri-apps/api/core';
import {
  ArrowUUpLeft,
  CaretDown,
  CaretRight,
  ClockCounterClockwise,
  Eye,
  ListChecks,
  Plus,
  PushPin,
  Trash,
  WarningCircle,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { StudyRecords } from './StudyRecords';
import { DsButton } from '@/components/ui/DsButton';
import { Input } from '@/components/ui/shad/Input';
import { Checkbox } from '@/components/ui/shad/Checkbox';
import { AppSelect } from '@/components/ui/app-menu';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import {
  getMemoryAuditLogs,
  inspectMemoryKernel,
  invalidateMemoryKernelAttributionCache,
  listStudySpaceBindingChoices,
  mutateMemoryKernel,
  reflectMemoryKernel,
  type MemoryAuditLogItem,
  type MemoryDialecticReflectionReport,
  type MemoryHardRule,
  type MemoryHardRuleOrigin,
  type MemoryInspectionScope,
  type MemoryInspectionView,
  type LearnerWeakPoint,
  type MemoryScopeBinding,
  type StudySpaceBindingChoice,
} from '@/api/memoryApi';
import { formatMemoryBindingLabel, localizeMemorySubjectLabel } from '../memoryFolderLabels';

interface MemoryKernelPanelProps {
  /** External refresh counter bumped when `memory://changed` arrives. */
  refreshSignal?: number;
  privacyMode?: boolean;
  /** Optional explicit initial expansion override. When omitted, auto-collapses if rules & goals are empty. */
  defaultExpanded?: boolean;
}

interface DeletedRuleSnapshot {
  instruction: string;
  scope: string;
  binding?: MemoryScopeBinding;
  origin: MemoryHardRuleOrigin;
  pinned: boolean;
}

const RULE_UNDO_DURATION_MS = 5000;
const CUSTOM_SCOPE_VALUE = '__custom__';

/** Display the stored mastery snapshot without changing the text used for the model preview. */
function WeakPointDetails({ point, labelId }: { point: LearnerWeakPoint; labelId: string }) {
  const { t } = useTranslation(['learningHub', 'common']);
  const [expanded, setExpanded] = useState(false);
  const [titles, setTitles] = useState<(string | null)[] | null>(null);
  const loading = useRef(false);
  const listId = useId();
  if (point.source !== 'mastery' || !point.error_pattern.startsWith('[mastery]')) {
    return <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">{point.error_pattern}</p>;
  }
  // See profile-store.upsertWeakPointFromMastery and review.recentWrongSummary.
  const pattern = point.error_pattern;
  const summary = /^\[mastery\] score=([\d.]+) total=(\d+) wrongs=(\d+)(?: relapse=(\d+))?; /.exec(pattern);
  if (!summary) return null;
  const marker = '; recent wrongs: ';
  const offset = pattern.lastIndexOf(marker);
  const recent = offset < 0 ? '' : pattern.slice(offset + marker.length);
  const attempts = recent && recent !== '(none)' ? recent.split(', ') : [];
  const toggle = async () => {
    setExpanded(!expanded);
    if (expanded || loading.current || titles?.every(Boolean)) return;
    loading.current = true;
    try {
      const reads = new Map<string, Promise<string | null>>();
      setTitles(await Promise.all(attempts.map((attempt, index) => {
        if (titles?.[index]) return titles[index];
        const questionId = attempt.split('@')[0]!;
        if (!reads.has(questionId)) {
          reads.set(questionId, invoke<{ content: string } | null>('qbank_get_question', { questionId })
            .then(question => question?.content?.trim() || null).catch(() => null));
        }
        return reads.get(questionId)!;
      })));
    } finally {
      loading.current = false;
    }
  };
  return (
    <div className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere]">
      <p>
        {t('learningHub:memory.kernelPanel.masterySummary', {
          percent: Math.round(Number(summary[1]) * 100), total: summary[2], wrong: summary[3],
        })}
        {summary[4] && t('learningHub:memory.kernelPanel.masteryRelapse', { total: summary[4] })}
      </p>
      {attempts.length > 0 && (
        <>
          <DsButton
            variant="ghost" size="sm" type="button" className="gap-1 !px-1 text-xs text-foreground"
            aria-expanded={expanded} aria-controls={listId} aria-describedby={labelId} onClick={() => void toggle()}
          >
            {expanded ? <CaretDown size={12} /> : <CaretRight size={12} />}
            {t('learningHub:memory.kernelPanel.recentMistakes')}
          </DsButton>
          <div id={listId} hidden={!expanded} aria-live="polite">
            {titles ? (
              <ol className="list-decimal space-y-1 pl-4">
                {titles.map((title, index) => (
                  <li key={index}>{title ?? t('learningHub:memory.kernelPanel.questionUnavailable')}</li>
                ))}
              </ol>
            ) : <span role="status">{t('common:loading')}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function formatKernelDisplayTitle(rawTitle: string | null | undefined, language?: string): string {
  const trimmed = (rawTitle ?? '').trim();
  if (!trimmed) return '';
  const stripped = trimmed.replace(/^#{1,6}\s+/, '').trim();
  return sanitizeKernelDisplayCopy(stripped, language).trim();
}

function sanitizeKernelPreviewText(text: string | null | undefined, language?: string): string {
  if (!text) return '';
  const isEn = (language ?? '').toLowerCase().startsWith('en');
  return text
    .replace(/__learner_profile__/g, isEn ? 'Learner Profile' : '学习者画像')
    .replace(/__memory_hard_rules__/g, isEn ? 'Explicit Learning Rules' : '显式学习规则')
    .replace(/^(?:#{1,6}\s+)/gm, '');
}

function sanitizeKernelDisplayCopy(text: string | null | undefined, language?: string): string {
  const base = sanitizeKernelPreviewText(text, language);
  if (!base) return '';
  return base.replace(/\b(?:space|topic|subject|mode):([^\s,，。；;)\]]+)/gi, (match) =>
    localizeMemorySubjectLabel(match, language),
  );
}

export const MemoryKernelPanel: React.FC<MemoryKernelPanelProps> = ({
  refreshSignal = 0,
  privacyMode,
  defaultExpanded,
}) => {
  const { t, i18n } = useTranslation(['learningHub', 'settings', 'common', 'exam_sheet']);
  const pinCheckboxId = useId();
  const weakPointListId = useId();
  const weakPointHeading = useRef<HTMLDivElement>(null);
  const ruleInputRef = useRef<HTMLInputElement | null>(null);

  const [view, setView] = useState<MemoryInspectionView | null>(null);
  const [auditLogs, setAuditLogs] = useState<MemoryAuditLogItem[]>([]);
  const [spaceChoices, setSpaceChoices] = useState<StudySpaceBindingChoice[]>([]);
  const [selectedBindingValue, setSelectedBindingValue] = useState<string>('global');
  const [unavailable, setUnavailable] = useState(false);
  const [expanded, setExpanded] = useState<boolean>(defaultExpanded ?? false);
  const userToggledRef = useRef<boolean>(defaultExpanded !== undefined);

  const [showPreview, setShowPreview] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [reflectionReport, setReflectionReport] = useState<MemoryDialecticReflectionReport | null>(null);
  const [busy, setBusy] = useState(false);

  // Inline preference rule creation state
  const [newRuleText, setNewRuleText] = useState('');
  const [newRuleScope, setNewRuleScope] = useState<string>('global');
  const [customScopeLabel, setCustomScopeLabel] = useState('');
  const [newRulePinned, setNewRulePinned] = useState(true);

  // Inline Goal creation state
  const [newGoalText, setNewGoalText] = useState('');

  // 5-second undo state for deleted rule
  const [pendingUndoRule, setPendingUndoRule] = useState<DeletedRuleSnapshot | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const spaceLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const sp of spaceChoices) {
      map.set(sp.spaceId, sp.name);
    }
    return map;
  }, [spaceChoices]);

  const selectedSpace = spaceChoices.find(sp => `space:${sp.spaceId}` === selectedBindingValue);
  const activeInspectionScope = useMemo<MemoryInspectionScope | null>(() => selectedSpace?.spaceId ? {
    spaceId: selectedSpace.spaceId,
    memoryScope: selectedSpace.memoryScope,
    contextLabel: selectedSpace.name,
  } : null, [selectedSpace?.spaceId, selectedSpace?.memoryScope, selectedSpace?.name]);

  const bindingViewOptions = useMemo(
    () => [
      { value: 'global', label: t('learningHub:memory.kernelPanel.scopeGlobal') },
      ...spaceChoices.map((sp) => ({
        value: `space:${sp.spaceId}`,
        label: sp.name,
      })),
    ],
    [spaceChoices, t],
  );

  const scopeOptions = useMemo(
    () => [
      { value: 'global', label: t('learningHub:memory.kernelPanel.scopeGlobal') },
      ...spaceChoices.map((sp) => ({
        value: `space:${sp.spaceId}`,
        label: sp.name,
      })),
      { value: CUSTOM_SCOPE_VALUE, label: t('learningHub:memory.kernelPanel.scopeCustomOption') },
    ],
    [spaceChoices, t],
  );

  const clearUndoTimer = useCallback(() => {
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearUndoTimer();
    };
  }, [clearUndoTimer]);

  const loadSequence = useRef(0);
  // null is the global view. While no view is displayed, no write receipt
  // can be applied, even if its request predates the next inspection.
  const visibleScope = useRef<MemoryInspectionScope | null | undefined>(undefined);
  const clearScopeView = useCallback(() => {
    loadSequence.current += 1;
    visibleScope.current = undefined;
    setView(null);
    setUnavailable(false);
    clearUndoTimer();
    setPendingUndoRule(null);
    setReflectionReport(null);
  }, [clearUndoTimer]);

  const applyMutation = useCallback((updated: MemoryInspectionView) => {
    if (visibleScope.current !== activeInspectionScope) return false;
    loadSequence.current += 1;
    setView(updated);
    setUnavailable(false);
    invalidateMemoryKernelAttributionCache(activeInspectionScope ? undefined : updated);
    return true;
  }, [activeInspectionScope]);

  const load = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setUnavailable(false);
    try {
      const [next, logs, spaces] = await Promise.all([
        activeInspectionScope ? inspectMemoryKernel(activeInspectionScope) : inspectMemoryKernel(),
        typeof getMemoryAuditLogs === 'function'
          ? getMemoryAuditLogs({ limit: 50 }).catch(() => [] as MemoryAuditLogItem[])
          : Promise.resolve([] as MemoryAuditLogItem[]),
        typeof listStudySpaceBindingChoices === 'function'
          ? listStudySpaceBindingChoices().catch(() => [] as StudySpaceBindingChoice[])
          : Promise.resolve([] as StudySpaceBindingChoice[]),
      ]);
      if (sequence !== loadSequence.current) return;
      if (activeInspectionScope) {
        // A refreshed binding can redirect writes between the space and the
        // global profile. Never expose actions for the old destination.
        const choice = spaces.find(sp => sp.spaceId === activeInspectionScope.spaceId);
        if (!choice || choice.memoryScope !== activeInspectionScope.memoryScope) {
          clearScopeView();
          if (choice) setSpaceChoices(spaces);
          else setUnavailable(true);
          return;
        }
      }
      if (Array.isArray(spaces)) setSpaceChoices(spaces);
      if (next && typeof next === 'object' && next.hardRules && next.learnerProfile) {
        visibleScope.current = activeInspectionScope;
        setView(next);
        setUnavailable(false);
        if (!userToggledRef.current) {
          const hasCustomRulesOrGoals =
            next.hardRules.rules.length > 0 || next.learnerProfile.goals.length > 0;
          setExpanded(hasCustomRulesOrGoals);
        }
      } else setUnavailable(true);
      if (Array.isArray(logs)) {
        setAuditLogs(logs);
      }
    } catch {
      if (sequence === loadSequence.current) setUnavailable(true);
    }
  }, [activeInspectionScope, clearScopeView]);

  const refreshAuditLogs = useCallback(async () => {
    if (typeof getMemoryAuditLogs !== 'function') return;
    try {
      const logs = await getMemoryAuditLogs({ limit: 50 });
      if (Array.isArray(logs)) {
        setAuditLogs(logs);
      }
    } catch {
      // Ignore audit log refresh failure to preserve existing view.
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { loadSequence.current += 1; };
  }, [load, refreshSignal, privacyMode]);

  const handleToggleExpand = useCallback(() => {
    userToggledRef.current = true;
    setExpanded((prev) => !prev);
  }, []);

  const handleExpandToAdd = useCallback(() => {
    userToggledRef.current = true;
    setExpanded(true);
    requestAnimationFrame(() => {
      ruleInputRef.current?.focus();
    });
  }, []);

  const handleSelectBindingView = useCallback((nextBinding: string) => {
    if (nextBinding === selectedBindingValue || busy) return;
    clearScopeView();
    setSelectedBindingValue(nextBinding);
    setNewRuleScope(nextBinding);
    setCustomScopeLabel('');
  }, [busy, selectedBindingValue, clearScopeView]);

  const handleAddRule = useCallback(async () => {
    const instruction = newRuleText.trim();
    if (!instruction || busy) return;
    const trimmedCustom = customScopeLabel.trim();
    if (newRuleScope === CUSTOM_SCOPE_VALUE && !trimmedCustom) return;

    let resolvedScope = newRuleScope;
    let resolvedBinding: MemoryScopeBinding | undefined;
    if (newRuleScope === CUSTOM_SCOPE_VALUE) {
      resolvedScope = `topic:${trimmedCustom}`;
      resolvedBinding = { kind: 'topic', id: trimmedCustom, label: trimmedCustom };
    } else if (newRuleScope.startsWith('space:')) {
      const spaceId = newRuleScope.slice('space:'.length).trim();
      const label = spaceLabelsById.get(spaceId) ?? null;
      resolvedBinding = { kind: 'space', id: spaceId, label };
    }

    const mutation = {
      kind: 'upsert_rule' as const,
      input: {
        instruction,
        scope: resolvedScope,
        ...(resolvedBinding ? { binding: resolvedBinding } : {}),
        origin: 'user_explicit' as const,
        pinned: newRulePinned,
      },
    };
    setBusy(true);
    try {
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      setNewRuleText('');
      if (newRuleScope === CUSTOM_SCOPE_VALUE) {
        setCustomScopeLabel('');
      }
      void refreshAuditLogs();
      showGlobalNotification('success', t('settings:memory.kernel.ruleSaved'));
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.ruleSaveError'));
    } finally {
      setBusy(false);
    }
  }, [
    newRuleText,
    customScopeLabel,
    newRuleScope,
    spaceLabelsById,
    newRulePinned,
    busy,
    activeInspectionScope,
    applyMutation,
    refreshAuditLogs,
    t,
  ]);

  const handleRemoveRule = useCallback(async (rule: MemoryHardRule) => {
    if (busy) return;
    setBusy(true);
    try {
      const mutation = { kind: 'remove_rule' as const, idOrInstruction: rule.id };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      clearUndoTimer();
      setPendingUndoRule({
        instruction: rule.instruction,
        scope: rule.scope,
        binding: rule.binding,
        origin: rule.origin,
        pinned: rule.pinned,
      });
      undoTimerRef.current = setTimeout(() => {
        setPendingUndoRule(null);
        undoTimerRef.current = null;
      }, RULE_UNDO_DURATION_MS);
      void refreshAuditLogs();
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.ruleDeleteError'));
    } finally {
      setBusy(false);
    }
  }, [busy, activeInspectionScope, applyMutation, clearUndoTimer, refreshAuditLogs, t]);

  const handleUndoRemoveRule = useCallback(async () => {
    if (!pendingUndoRule || busy) return;
    const snapshot = pendingUndoRule;
    clearUndoTimer();
    setBusy(true);
    try {
      const mutation = {
        kind: 'upsert_rule' as const,
        input: {
          instruction: snapshot.instruction,
          scope: snapshot.scope,
          ...(snapshot.binding ? { binding: snapshot.binding } : {}),
          origin: snapshot.origin,
          pinned: snapshot.pinned,
        },
      };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      setPendingUndoRule(null);
      void refreshAuditLogs();
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.ruleRestoreError'));
    } finally {
      setBusy(false);
    }
  }, [pendingUndoRule, busy, activeInspectionScope, applyMutation, clearUndoTimer, refreshAuditLogs, t]);

  const handleRemoveWeakPoint = useCallback(async (
    subject: string, knowledge_point: string, trigger: HTMLButtonElement,
    expectedRetirement?: { profileVersion: number; lastSeen: string },
  ) => {
    if (busy) return;
    const restoreFocus = document.activeElement === trigger;
    setBusy(true);
    try {
      const mutation = {
        kind: 'update_profile' as const,
        ...(expectedRetirement && { expectedRetirement }),
        update: {
          weak_points_add: [],
          weak_points_remove: [{ subject, knowledge_point }],
          goals_add: [],
          goals_remove: [],
        },
      };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      if (expectedRetirement) setReflectionReport(null);
      if (restoreFocus && (document.activeElement === trigger || document.activeElement === document.body)) {
        weakPointHeading.current?.focus();
      }
      void refreshAuditLogs();
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.weakPointRemoveError'));
    } finally {
      setBusy(false);
    }
  }, [busy, activeInspectionScope, applyMutation, refreshAuditLogs, t]);

  const handleAddGoal = useCallback(async () => {
    const goal = newGoalText.trim();
    if (!goal || busy) return;
    setBusy(true);
    try {
      const mutation = {
        kind: 'update_profile' as const,
        update: {
          weak_points_add: [],
          weak_points_remove: [],
          goals_add: [{ goal, deadline: null }],
          goals_remove: [],
        },
      };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      setNewGoalText('');
      void refreshAuditLogs();
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.goalSaveError'));
    } finally {
      setBusy(false);
    }
  }, [newGoalText, busy, activeInspectionScope, applyMutation, refreshAuditLogs, t]);

  const handleRemoveGoal = useCallback(async (goal: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const mutation = {
        kind: 'update_profile' as const,
        update: {
          weak_points_add: [],
          weak_points_remove: [],
          goals_add: [],
          goals_remove: [goal],
        },
      };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      void refreshAuditLogs();
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.goalRemoveError'));
    } finally {
      setBusy(false);
    }
  }, [busy, activeInspectionScope, applyMutation, refreshAuditLogs, t]);

  const handleRollback = useCallback(async (version: number) => {
    if (busy) return;
    setBusy(true);
    try {
      const mutation = { kind: 'rollback_profile' as const, targetVersion: version };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      setShowHistory(false);
      void refreshAuditLogs();
      showGlobalNotification('success', t('settings:memory.kernel.rollbackSuccess', { version }));
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.rollbackError'));
    } finally {
      setBusy(false);
    }
  }, [busy, activeInspectionScope, applyMutation, refreshAuditLogs, t]);

  const handleToggleReflection = useCallback(async () => {
    if (reflectionReport) {
      setReflectionReport(null);
      return;
    }
    if (busy) return;
    setBusy(true);
    try {
      const report = activeInspectionScope
        ? await reflectMemoryKernel(activeInspectionScope)
        : await reflectMemoryKernel();
      setReflectionReport(report);
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.reflectionError'));
    } finally {
      setBusy(false);
    }
  }, [reflectionReport, busy, activeInspectionScope, t]);

  const handlePromoteProposal = useCallback(async (instruction: string, scope: string) => {
    if (busy) return;
    setBusy(true);
    try {
      const mutation = {
        kind: 'upsert_rule' as const,
        input: { instruction, scope, origin: 'dialectic_promoted' as const, pinned: true },
      };
      const updated = activeInspectionScope
        ? await mutateMemoryKernel(mutation, activeInspectionScope)
        : await mutateMemoryKernel(mutation);
      if (!applyMutation(updated)) return;
      setReflectionReport(
        await (activeInspectionScope
          ? reflectMemoryKernel(activeInspectionScope)
          : reflectMemoryKernel()
        ).catch(() => null),
      );
      void refreshAuditLogs();
      showGlobalNotification('success', t('settings:memory.kernel.promoteSuccess'));
    } catch (error) {
      showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.promoteError'));
    } finally {
      setBusy(false);
    }
  }, [busy, activeInspectionScope, applyMutation, refreshAuditLogs, t]);

  const rules = view?.hardRules.rules ?? [];
  const profile = view?.learnerProfile;
  // Settings and the inspection can resolve in either order. A positive
  // privacy flag on either read takes precedence over cached preview text.
  const paused = privacyMode || view?.privacyMode;
  const historyCount = (view?.profileHistory.length ?? 0) + auditLogs.length;
  const isEmptyPreferences = rules.length === 0 && !profile?.goals.length;
  const rulesOverflowCount = view?.budgets.rulesOverflowCount ?? 0;
  const omittedRuleIdsSet = new Set(view?.budgets.omittedRuleIds ?? []);

  return (
    <section
      data-memory-kernel-panel
      className="@container/kernel border-b border-border/60 pb-2"
    >
      {/* 单行纸墨折叠摘要条（无外框套娃、无 Sparkle 图章、无字符预算进度条） */}
      <div className="flex flex-wrap items-center justify-between gap-2 py-1">
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          aria-expanded={!!view && expanded}
          disabled={!view}
          onClick={handleToggleExpand}
          className="max-w-full shrink-0 @[520px]/kernel:min-w-0 @[520px]/kernel:flex-1 !justify-start gap-1.5 border-transparent px-1 text-left font-medium text-foreground hover:bg-[var(--interactive-hover)]"
        >
          {expanded ? (
            <CaretDown size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <CaretRight size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="shrink-0 text-sm font-semibold text-foreground">
            {t('learningHub:memory.kernelPanel.title')}
          </span>
          {view && (
            <span
              className={cn(
                'min-w-0 truncate text-xs font-normal text-muted-foreground',
                expanded && 'hidden @[480px]/kernel:inline',
              )}
            >
              {'· '}
              {expanded && !paused && !unavailable
                ? t('learningHub:memory.kernelPanel.subtitle')
                : isEmptyPreferences
                  ? t('learningHub:memory.kernelPanel.collapsedEmptyHint')
                  : t('learningHub:memory.kernelPanel.collapsedSummary', {
                      rules: rules.length,
                      goals: view.learnerProfile.goals.length,
                    })}
            </span>
          )}
        </DsButton>

        {paused && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-2xs bg-warning/15 text-warning">
            <WarningCircle size={11} aria-hidden="true" />
            {t('learningHub:memory.kernelPanel.privacyPaused')}
          </span>
        )}

        <div className="flex max-w-full flex-wrap items-center gap-1">
          {bindingViewOptions.length > 1 && (
            <AppSelect
              value={selectedBindingValue}
              onValueChange={handleSelectBindingView}
              options={bindingViewOptions}
              size="sm"
              disabled={busy}
              ariaLabel={t('learningHub:memory.kernelPanel.bindingScopeAria')}
              rootClassName="min-w-0 max-w-full"
              className="min-w-[6.5rem] max-w-full"
            />
          )}
          {unavailable ? (
            <>
              <span role="alert" className="text-xs text-destructive">{t('learningHub:error.loadFailed')}</span>
              <DsButton type="button" variant="ghost" size="sm" disabled={busy} onClick={() => void load()}>
                {t('common:retry')}
              </DsButton>
            </>
          ) : !view ? (
            <span role="status" className="text-xs text-muted-foreground">{t('common:loading')}</span>
          ) : !expanded ? (
            <>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="memory-kernel-expand-add"
                onClick={handleExpandToAdd}
                className="lg:h-7 gap-1 border-transparent px-2 text-xs text-primary hover:bg-primary/10"
              >
                <Plus size={12} aria-hidden="true" />
                <span>{t('learningHub:memory.kernelPanel.addShort')}</span>
              </DsButton>
              {historyCount > 0 && (
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    userToggledRef.current = true;
                    setExpanded(true);
                    setShowHistory(true);
                  }}
                  className="lg:h-7 gap-1 border-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
                  title={t('learningHub:memory.kernelPanel.historyTooltip')}
                >
                  <ClockCounterClockwise size={12} aria-hidden="true" />
                  <span>{t('learningHub:memory.kernelPanel.historyButton', { count: historyCount })}</span>
                </DsButton>
              )}
            </>
          ) : (
            <>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                data-testid="memory-kernel-reflect-btn"
                disabled={busy}
                onClick={() => {
                  void handleToggleReflection();
                }}
                className="lg:h-7 gap-1 border-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
                title={t('learningHub:memory.kernelPanel.reflectionTitle')}
              >
                <ListChecks size={13} aria-hidden="true" />
                <span>
                  {reflectionReport
                    ? t('learningHub:memory.kernelPanel.collapseSuggestions')
                    : t('learningHub:memory.kernelPanel.reflectionButton')}
                </span>
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  setShowPreview((prev) => !prev);
                }}
                className="lg:h-7 gap-1 border-transparent px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <Eye size={13} aria-hidden="true" />
                <span>
                  {showPreview
                    ? t('learningHub:memory.kernelPanel.collapsePreview')
                    : t('learningHub:memory.kernelPanel.previewButton')}
                </span>
              </DsButton>
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                disabled={historyCount === 0}
                onClick={() => {
                  if (historyCount === 0) return;
                  setShowHistory((prev) => !prev);
                }}
                className={cn(
                  'lg:h-7 gap-1 border-transparent px-2 text-xs text-muted-foreground hover:text-foreground',
                  historyCount === 0 && 'disabled:pointer-events-auto',
                )}
                title={
                  historyCount === 0
                    ? t('learningHub:memory.kernelPanel.emptyHistoryTooltip')
                    : t('learningHub:memory.kernelPanel.historyTooltip')
                }
              >
                <ClockCounterClockwise size={13} aria-hidden="true" />
                <span>{t('learningHub:memory.kernelPanel.historyButton', { count: historyCount })}</span>
              </DsButton>
            </>
          )}
        </div>
      </div>

      {view && profile && expanded && (
        <div className="space-y-3.5 pt-2">
          {!paused && <StudyRecords />}
          {reflectionReport && (
            <div
              data-testid="memory-kernel-reflection-drawer"
              className="space-y-2 border-l-2 border-primary/40 bg-primary/[0.03] px-3 py-2 text-xs"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {sanitizeKernelDisplayCopy(reflectionReport.summary, i18n.language)}
                </span>
              </div>
              {reflectionReport.proposals.length > 0 && (
                <div className="divide-y divide-border/35">
                  {reflectionReport.proposals.map((p) => (
                    <div
                      key={p.id}
                      className="flex items-start justify-between gap-2 py-1.5 first:pt-0 last:pb-0"
                    >
                      <div className="min-w-0">
                        <div className="font-medium text-foreground/90">
                          {sanitizeKernelDisplayCopy(p.title, i18n.language)}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          {sanitizeKernelDisplayCopy(p.rationale, i18n.language)}
                        </div>
                      </div>
                      {p.kind === 'promote_preference_to_rule' && typeof p.suggestedPayload?.instruction === 'string' && (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void handlePromoteProposal(
                            String(p.suggestedPayload?.instruction ?? ''),
                            String(p.suggestedPayload?.scope ?? 'global'),
                          )}
                          className="lg:h-7 shrink-0 px-2 text-xs text-primary"
                        >
                          {t('settings:memory.kernel.promoteRule')}
                        </DsButton>
                      )}
                      {p.kind === 'resolve_rule_conflict' && typeof p.suggestedPayload?.ruleBId === 'string' && (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={async () => {
                            if (busy) return;
                            setBusy(true);
                            try {
                              const mutation = {
                                kind: 'remove_rule' as const,
                                idOrInstruction: String(p.suggestedPayload?.ruleBId ?? ''),
                              };
                              const updated = activeInspectionScope
                                ? await mutateMemoryKernel(mutation, activeInspectionScope)
                                : await mutateMemoryKernel(mutation);
                              if (!applyMutation(updated)) return;
                              setReflectionReport(
                                await (activeInspectionScope
                                  ? reflectMemoryKernel(activeInspectionScope)
                                  : reflectMemoryKernel()
                                ).catch(() => null),
                              );
                              void refreshAuditLogs();
                              showGlobalNotification('success', t('settings:memory.kernel.conflictResolved'));
                            } catch (error) {
                              showGlobalNotification('error', error instanceof Error ? error.message : t('settings:memory.kernel.conflictResolveError'));
                            } finally {
                              setBusy(false);
                            }
                          }}
                          className="lg:h-7 shrink-0 px-2 text-xs text-destructive hover:bg-destructive/10"
                        >
                          {t('settings:memory.kernel.removeLatterRule')}
                        </DsButton>
                      )}
                      {p.kind === 'retire_stale_weak_point'
                        && typeof p.suggestedPayload?.subject === 'string'
                        && typeof p.suggestedPayload?.knowledge_point === 'string'
                        && p.suggestedPayload.profileVersion === profile.version
                        && typeof p.suggestedPayload.last_seen === 'string' && p.suggestedPayload.last_seen.trim() !== ''
                        && profile.weak_points.some(point => point.subject === p.suggestedPayload?.subject
                          && point.knowledge_point === p.suggestedPayload?.knowledge_point
                          && point.last_seen === p.suggestedPayload?.last_seen) && (
                        <DsButton
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={event => void handleRemoveWeakPoint(
                            String(p.suggestedPayload?.subject ?? ''),
                            String(p.suggestedPayload?.knowledge_point ?? ''),
                            event.currentTarget,
                            { profileVersion: profile.version, lastSeen: String(p.suggestedPayload?.last_seen) },
                          )}
                          className="lg:h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-foreground"
                        >
                          {t('settings:memory.kernel.markMastered')}
                        </DsButton>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 1. 回答偏好与常驻要求 */}
          <div className="space-y-2 px-1">
            <div className="flex items-center justify-between gap-2">
              <div className="text-xs font-medium text-foreground/85">
                {t('learningHub:memory.kernelPanel.rulesTitle')}
              </div>
              <span className="text-xs tabular-nums text-muted-foreground">
                {t('learningHub:memory.kernelPanel.rulesCount', { count: rules.length })}
              </span>
            </div>

            {rulesOverflowCount > 0 && (
              <div
                role="status"
                data-testid="memory-kernel-rules-overflow"
                className="flex items-center gap-1.5 rounded border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground"
              >
                <WarningCircle size={13} className="shrink-0 text-warning" aria-hidden="true" />
                <span>
                  {t('learningHub:memory.kernelPanel.rulesOverflowNotice', { count: rulesOverflowCount })}
                </span>
              </div>
            )}

            {rules.length === 0 ? (
              <p className="text-xs text-muted-foreground/75">
                {t('learningHub:memory.kernelPanel.noRulesHint')}
              </p>
            ) : (
              <div className="divide-y divide-border/35">
                {rules.map((rule) => (
                  <div
                    key={rule.id}
                    data-hard-rule-row={rule.id}
                    className="flex items-start gap-2 py-1.5 text-xs"
                  >
                    <div className="min-w-0 flex-1 leading-relaxed">
                      {rule.pinned && (
                        <span className="mr-1.5 inline-flex items-center gap-0.5 rounded bg-primary/10 px-1.5 py-0.5 text-2xs font-medium text-primary">
                          <PushPin size={10} weight="fill" aria-hidden="true" />
                          {t('learningHub:memory.kernelPanel.pinnedBadge')}
                        </span>
                      )}
                      {omittedRuleIdsSet.has(rule.id) && (
                        <span className="mr-1.5 rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning">
                          {t('learningHub:memory.kernelPanel.ruleDeferredBadge')}
                        </span>
                      )}
                      {rule.scope !== 'global' && (
                        <span className="mr-1.5 rounded bg-muted px-1.5 py-0.5 text-2xs text-muted-foreground">
                          {formatMemoryBindingLabel(rule.scope, {
                            binding: rule.binding,
                            spaceLabelsById,
                            language: i18n.language,
                          })}
                        </span>
                      )}
                      <span className="text-foreground">{rule.instruction}</span>
                    </div>
                    <DsButton
                      variant="ghost"
                      size="sm"
                      type="button"
                      iconOnly
                      disabled={busy}
                      onClick={() => void handleRemoveRule(rule)}
                      className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 shrink-0 border-transparent p-0 text-muted-foreground hover:text-destructive"
                      aria-label={t('learningHub:memory.kernelPanel.deleteRuleAria', {
                        preview: rule.instruction.slice(0, 24),
                      })}
                      title={t('learningHub:memory.kernelPanel.deleteRuleTitle')}
                    >
                      <Trash size={12} />
                    </DsButton>
                  </div>
                ))}
              </div>
            )}

            {/* 5-second inline undo banner after rule deletion */}
            {pendingUndoRule && (
              <div
                role="status"
                className="flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-2.5 py-1.5 text-xs text-foreground"
              >
                <span className="min-w-0 truncate">
                  {t('learningHub:memory.kernelPanel.deletedRuleToast', {
                    instruction: pendingUndoRule.instruction,
                  })}
                </span>
                <DsButton
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() => void handleUndoRemoveRule()}
                  data-testid="memory-kernel-undo-rule"
                  className="lg:h-7 shrink-0 gap-1 px-2 text-xs text-primary hover:text-primary"
                >
                  <ArrowUUpLeft size={12} aria-hidden="true" />
                  <span>{t('learningHub:memory.kernelPanel.undo')}</span>
                </DsButton>
              </div>
            )}

            {/* Add preference rule form: full-width input so placeholder never truncates */}
            <div className="flex flex-col gap-2 @[680px]/kernel:flex-row @[680px]/kernel:items-center">
              <Input
                ref={ruleInputRef}
                value={newRuleText}
                onChange={(e) => setNewRuleText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleAddRule();
                  }
                }}
                placeholder={t('learningHub:memory.kernelPanel.addRulePlaceholder')}
                className="lg:h-9 w-full min-w-0 text-lg md:text-sm [@media(pointer:coarse)]:text-lg @[680px]/kernel:flex-1"
                disabled={busy}
              />
              <div className="flex max-w-full flex-wrap items-center gap-2 @[680px]/kernel:max-w-[65%]">
                <AppSelect
                  value={newRuleScope}
                  onValueChange={setNewRuleScope}
                  options={scopeOptions}
                  size="sm"
                  disabled={busy}
                  ariaLabel={t('learningHub:memory.kernelPanel.scopeAria')}
                  rootClassName="min-w-0 max-w-full"
                  className="min-w-[6.5rem] max-w-full"
                />
                {newRuleScope === CUSTOM_SCOPE_VALUE && (
                  <Input
                    value={customScopeLabel}
                    onChange={(e) => setCustomScopeLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddRule();
                      }
                    }}
                    placeholder={t('learningHub:memory.kernelPanel.customScopePlaceholder')}
                    aria-label={t('learningHub:memory.kernelPanel.customScopePlaceholder')}
                    className="lg:h-8 w-36 min-w-0 text-lg md:text-sm [@media(pointer:coarse)]:text-lg"
                    disabled={busy}
                  />
                )}
                <label
                  htmlFor={pinCheckboxId}
                  className="inline-flex cursor-pointer select-none items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground"
                  title={t('learningHub:memory.kernelPanel.pinTitle')}
                >
                  <Checkbox
                    id={pinCheckboxId}
                    checked={newRulePinned}
                    onCheckedChange={(checked) => setNewRulePinned(checked === true)}
                    disabled={busy}
                  />
                  <span>{t('learningHub:memory.kernelPanel.pinnedLabel')}</span>
                </label>
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={
                    busy
                    || !newRuleText.trim()
                    || (newRuleScope === CUSTOM_SCOPE_VALUE && !customScopeLabel.trim())
                  }
                  onClick={() => void handleAddRule()}
                  className="ml-auto lg:h-8 gap-1 border border-primary/30 bg-primary/10 px-2.5 text-xs font-medium text-primary hover:bg-primary/15 @[680px]/kernel:ml-0"
                >
                  <Plus size={12} aria-hidden="true" />
                  <span>{t('learningHub:memory.kernelPanel.addRuleButton')}</span>
                </DsButton>
              </div>
            </div>
          </div>

          {/* 2. 薄弱环节 & 学习目标（窄容器自动单列排布，宽容器 3fr : 2fr 层级配平） */}
          <div className="grid grid-cols-1 gap-4 border-t border-border/40 px-1 pt-3 @[560px]/kernel:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            {/* Weak points */}
            <div className="min-w-0 space-y-1.5">
              <div ref={weakPointHeading} tabIndex={-1} aria-live="polite" className="text-xs font-medium text-foreground/85">
                {t('learningHub:memory.kernelPanel.weakPointsTitle', { count: profile.weak_points.length })}
              </div>
              {profile.weak_points.length === 0 ? (
                <p className="text-xs text-muted-foreground/75">
                  {t('learningHub:memory.kernelPanel.noWeakPoints')}
                </p>
              ) : (
                <div className="max-h-40 divide-y divide-border/35 overflow-y-auto pr-1">
                  {profile.weak_points.map((wp, index) => {
                    const labelId = `${weakPointListId}-${index}`;
                    const subject = wp.source === 'mastery' && wp.subject === '掌握度'
                      ? t('common:editor.mistakeReference.unknownSubjectShort')
                      : localizeMemorySubjectLabel(wp.subject, i18n.language);
                    const title = wp.source === 'mastery' && wp.knowledge_point.startsWith('item:q_')
                      ? `${t('exam_sheet:question_title')} ${index + 1}`
                      : wp.knowledge_point;
                    return (
                      <div
                        key={JSON.stringify([wp.binding?.kind, wp.binding?.id, wp.subject, wp.knowledge_point])}
                        className="flex items-start gap-1.5 py-1.5 text-xs"
                      >
                        <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                          <span id={labelId}>
                            <span className="mr-1.5 rounded bg-warning/15 px-1.5 py-0.5 text-2xs font-medium text-warning">
                              {subject}
                            </span>{' '}
                            <span className="font-medium text-foreground">{title}</span>
                          </span>
                          <span className="ml-1 tabular-nums text-muted-foreground">×{wp.evidence_count}</span>
                          {wp.error_pattern && (
                            <WeakPointDetails key={wp.error_pattern} point={wp} labelId={labelId} />
                          )}
                        </div>
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          iconOnly
                          disabled={busy}
                          onClick={event => void handleRemoveWeakPoint(wp.subject, wp.knowledge_point, event.currentTarget)}
                          className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 shrink-0 border-transparent p-0 text-muted-foreground hover:text-destructive"
                          aria-label={`${t('learningHub:memory.kernelPanel.removeWeakPointTitle')} · ${subject} / ${title}`}
                          title={t('learningHub:memory.kernelPanel.removeWeakPointTitle')}
                        >
                          <Trash size={11} />
                        </DsButton>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Study goals */}
            <div className="min-w-0 space-y-1.5">
              <div className="text-xs font-medium text-foreground/85">
                {t('learningHub:memory.kernelPanel.goalsTitle', { count: profile.goals.length })}
              </div>
              <div className="space-y-2">
                {profile.goals.length > 0 && (
                  <div className="divide-y divide-border/35">
                    {profile.goals.map((g) => (
                      <div
                        key={g.goal}
                        className="flex items-center gap-1.5 py-1.5 text-xs"
                      >
                        <span className="min-w-0 flex-1 truncate text-foreground">{g.goal}</span>
                        {g.deadline && (
                          <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">{g.deadline}</span>
                        )}
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          iconOnly
                          disabled={busy}
                          onClick={() => void handleRemoveGoal(g.goal)}
                          className="lg:h-6 lg:w-6 lg:min-h-6 lg:min-w-6 shrink-0 border-transparent p-0 text-muted-foreground hover:text-destructive"
                          aria-label={t('learningHub:memory.kernelPanel.removeGoalTitle')}
                          title={t('learningHub:memory.kernelPanel.removeGoalTitle')}
                        >
                          <Trash size={11} />
                        </DsButton>
                      </div>
                    ))}
                  </div>
                )}
                <div className="flex items-center gap-1.5">
                  <Input
                    value={newGoalText}
                    onChange={(e) => setNewGoalText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleAddGoal();
                      }
                    }}
                    placeholder={t('learningHub:memory.kernelPanel.addGoalPlaceholder')}
                    className="lg:h-8 min-w-0 flex-1 text-lg md:text-sm [@media(pointer:coarse)]:text-lg"
                    disabled={busy}
                  />
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={busy || !newGoalText.trim()}
                    onClick={() => void handleAddGoal()}
                    className="lg:h-8 shrink-0 gap-1 px-2 text-xs"
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>{t('learningHub:memory.kernelPanel.addGoalButton')}</span>
                  </DsButton>
                </div>
              </div>
            </div>
          </div>

          {/* 3. 注入内容预览 */}
          {showPreview && !unavailable && (
            <div className="space-y-1.5 border-t border-border/40 px-1 pt-2.5">
              {paused ? (
                <p role="status" className="text-xs text-muted-foreground">
                  {t('learningHub:memory.kernelPanel.previewPaused')}
                </p>
              ) : (
                <>
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('learningHub:memory.kernelPanel.previewHeading', {
                      scope: selectedSpace?.name ?? t('learningHub:memory.kernelPanel.scopeGlobal'),
                    })}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t('learningHub:memory.kernelPanel.previewScopeHint')}
                  </p>
                  <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted/35 p-2 font-mono text-xs text-foreground/90">
                    {sanitizeKernelPreviewText(view.renderedKernelPreview, i18n.language)
                      || t('learningHub:memory.kernelPanel.previewEmpty')}
                  </pre>
                </>
              )}
            </div>
          )}

          {/* 4. 审计变更历史 & 10 版画像快照回滚抽屉 */}
          {showHistory && historyCount > 0 && (
            <div className="space-y-2.5 border-t border-border/40 px-1 pt-2.5" data-testid="memory-kernel-history-drawer">
              {auditLogs.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('settings:memory.kernel.auditHeading', { count: auditLogs.length })}
                  </div>
                  <div className="max-h-44 space-y-1 overflow-y-auto">
                    {auditLogs.map((entry) => {
                      const opUpper = (entry.event ?? entry.operation ?? '').toUpperCase();
                      const opBadge = opUpper.includes('ADD') || opUpper.includes('CREATE')
                        ? t('settings:memory.kernel.auditOpAdd')
                        : opUpper.includes('DELETE') || opUpper.includes('REMOVE')
                          ? t('settings:memory.kernel.auditOpDelete')
                          : t('settings:memory.kernel.auditOpUpdate');
                      return (
                        <div
                          key={entry.id}
                          className="flex items-start justify-between gap-2 rounded bg-muted/25 px-2 py-1 text-xs"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="shrink-0 rounded bg-primary/10 px-1 py-0.5 text-2xs font-medium text-primary">
                                {opBadge}
                              </span>
                              <span className="truncate font-medium text-foreground">
                                {formatKernelDisplayTitle(entry.title, i18n.language)
                                  || sanitizeKernelDisplayCopy(entry.operation, i18n.language)}
                              </span>
                            </div>
                            {(entry.contentPreview || entry.reason) && (
                              <div className="truncate text-2xs text-muted-foreground">
                                {sanitizeKernelDisplayCopy(entry.contentPreview || entry.reason, i18n.language)}
                              </div>
                            )}
                          </div>
                          {entry.timestamp && (
                            <span className="shrink-0 tabular-nums text-2xs text-muted-foreground">
                              {entry.timestamp.slice(0, 16).replace('T', ' ')}
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {view.profileHistory.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('settings:memory.kernel.historyHeading')}
                  </div>
                  <div className="max-h-40 space-y-1 overflow-y-auto">
                    {view.profileHistory.map((snap) => (
                      <div
                        key={snap.version}
                        className="flex items-center justify-between gap-2 rounded bg-muted/25 px-2 py-1 text-xs"
                      >
                        <span className="min-w-0 truncate text-foreground">
                          {t('settings:memory.kernel.snapshotSummary', {
                            version: snap.version,
                            weakCount: snap.weak_points.length,
                            goalCount: snap.goals.length,
                          })}
                          {snap.updated_at ? ` · ${snap.updated_at.slice(0, 16).replace('T', ' ')}` : ''}
                        </span>
                        <DsButton
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={busy || snap.version === profile.version}
                          onClick={() => void handleRollback(snap.version)}
                          className="lg:h-7 shrink-0 px-2 text-xs"
                        >
                          {snap.version === profile.version
                            ? t('settings:memory.kernel.currentVersion')
                            : t('settings:memory.kernel.rollback')}
                        </DsButton>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
};

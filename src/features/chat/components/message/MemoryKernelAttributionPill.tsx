import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { Brain, Lightning, SlidersHorizontal, Trash, X } from '@phosphor-icons/react';
import {
  getMemoryKernelSummarySnapshot,
  inspectMemoryKernel,
  invalidateMemoryKernelAttributionCache,
  isMemoryKernelSummaryFresh,
  mutateMemoryKernel,
  subscribeMemoryKernelSummary,
  type MemoryHardRule,
  type MemoryInspectionView,
} from '@/api/memoryApi';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { APP_EVENTS, dispatchAppEvent } from '@/events/app';
import { setPendingSettingsRoute } from '@/utils/pendingSettingsTab';
import { cn } from '@/utils/cn';
import {
  buildMemorySnapshotKey,
  clearPersistedMessageMemorySnapshots,
  extractMessageMemorySnapshotFromMeta,
  getPersistedMessageMemorySnapshot,
  hasNonEmptyFrozenSnapshot,
  parseFrozenMemorySnapshot,
  savePersistedMessageMemorySnapshot,
  snapshotFromInspectionView,
  snapshotFromSessionFrozen,
  type MessageMemoryAttributionSnapshot,
} from './memoryAttributionSnapshot';
import {
  SkillAttributionItemsList,
  useResolvedSkillAttribution,
  type MessageSkillAttributionSnapshot,
} from './SkillAttributionPill';

export { invalidateMemoryKernelAttributionCache, clearPersistedMessageMemorySnapshots };
export type { MessageMemoryAttributionSnapshot };

let inflight: Promise<MemoryInspectionView | null> | null = null;
let memoryChangedSubscribed = false;

async function ensureMemoryKernelSummary(force = false): Promise<MemoryInspectionView | null> {
  if (!force && isMemoryKernelSummaryFresh()) return getMemoryKernelSummarySnapshot();
  if (inflight) return inflight;
  inflight = inspectMemoryKernel()
    .then((view) => {
      if (view && typeof view === 'object' && view.hardRules && view.learnerProfile) {
        invalidateMemoryKernelAttributionCache(view);
        return view;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

function ensureMemoryChangedListener(): void {
  if (memoryChangedSubscribed || typeof window === 'undefined') return;
  memoryChangedSubscribed = true;
  void import('@tauri-apps/api/event')
    .then(({ listen }) =>
      listen('memory://changed', () => {
        invalidateMemoryKernelAttributionCache();
        void ensureMemoryKernelSummary(true);
      }),
    )
    .catch(() => {
      memoryChangedSubscribed = false;
    });
}

export interface MergedSkillAttributionConfig {
  variantMeta?: Record<string, unknown> | null;
  sessionActiveSkillIds?: string[];
  sessionSkillStateJson?: string | null;
  messageSnapshot?: MessageSkillAttributionSnapshot | null;
}

export interface MemoryKernelAttributionPillProps {
  className?: string;
  /** Compact icon-only presentation for narrow mobile footers (keeps accessible sr-only summary). */
  compact?: boolean;
  /** Message ID for per-message immutable snapshot capture & persistence. */
  messageId?: string;
  /** Session ID paired with messageId for snapshot keying. */
  sessionId?: string | null;
  /** Active variant ID so regenerated versions keep independent attribution snapshots. */
  variantId?: string | null;
  /** Message-level metadata (reads `memoryAttributionSnapshot` / `memoryKernelSnapshot` when present). */
  messageMeta?: Record<string, unknown> | null;
  /** Explicit per-message snapshot override (highest priority, immutable). */
  messageSnapshot?: MessageMemoryAttributionSnapshot | null;
  sessionMetadata?: Record<string, unknown> | null;
  /** Whether this assistant reply is Turn 1 of the session (baseline snapshot) vs Turn 2+ (delta-synced). */
  isFirstAssistantTurn?: boolean;
  /** Mounts invisibly while Turn 1 is streaming so kernel summary is prefetched before settle. */
  prefetchOnly?: boolean;
  /** Optional skill attribution merged into a single unified attribution pill & popover. */
  skillAttribution?: MergedSkillAttributionConfig;
}

interface AttributionRuleEntry {
  id: string;
  instruction: string;
  scope: string;
  pinned: boolean;
  inLive: boolean;
  replacedInLive: boolean;
}

interface AttributionWeakPointEntry {
  subject: string;
  knowledge_point: string;
  inLive: boolean;
}

const ATTRIBUTION_SUBJECT_LABELS_ZH: Readonly<Record<string, string>> = {
  global: '全局',
  general: '通用',
  math: '数学',
  mathematics: '数学',
  english: '英语',
  chinese: '语文',
  physics: '物理',
  chemistry: '化学',
  biology: '生物',
  cs: '计算机',
  computer_science: '计算机',
  coding: '编程',
  programming: '编程',
  politics: '政治',
  history: '历史',
  geography: '地理',
  economics: '经济',
  finance: '金融',
  law: '法学',
  medicine: '医学',
  psychology: '心理学',
  philosophy: '哲学',
  art: '艺术',
  music: '音乐',
  essay: '作文批改',
  writing: '写作',
  translate: '翻译',
  translation: '翻译',
  exam: '测验',
  quiz: '测验',
};

const ATTRIBUTION_SUBJECT_LABELS_EN: Readonly<Record<string, string>> = {
  global: 'Global',
  general: 'General',
  math: 'Math',
  mathematics: 'Math',
  english: 'English',
  chinese: 'Chinese',
  physics: 'Physics',
  chemistry: 'Chemistry',
  biology: 'Biology',
  cs: 'Computer Science',
  computer_science: 'Computer Science',
  coding: 'Coding',
  programming: 'Programming',
  politics: 'Politics',
  history: 'History',
  geography: 'Geography',
  economics: 'Economics',
  finance: 'Finance',
  law: 'Law',
  medicine: 'Medicine',
  psychology: 'Psychology',
  philosophy: 'Philosophy',
  art: 'Art',
  music: 'Music',
  essay: 'Essay grading',
  writing: 'Writing',
  translate: 'Translation',
  translation: 'Translation',
  exam: 'Quiz',
  quiz: 'Quiz',
};

function formatAttributionSubject(raw: string | null | undefined, language?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const isEn = (language ?? '').toLowerCase().startsWith('en');
  const dict = isEn ? ATTRIBUTION_SUBJECT_LABELS_EN : ATTRIBUTION_SUBJECT_LABELS_ZH;
  const prefixMatch = trimmed.match(/^(?:subject|mode)\s*:\s*(.+)$/i);
  if (prefixMatch) {
    const slug = prefixMatch[1]!.trim();
    const mapped = dict[slug.toLowerCase()];
    if (mapped) return mapped;
    const normalized = slug.replace(/[_-]+/g, ' ').trim();
    if (!normalized) return slug;
    return isEn ? normalized.replace(/\b[a-z]/g, (ch) => ch.toUpperCase()) : normalized;
  }
  return dict[trimmed.toLowerCase()] ?? trimmed;
}

export const MemoryKernelAttributionPill: React.FC<MemoryKernelAttributionPillProps> = ({
  className,
  compact = false,
  messageId,
  sessionId,
  variantId,
  messageMeta,
  messageSnapshot,
  sessionMetadata,
  isFirstAssistantTurn,
  prefetchOnly = false,
  skillAttribution,
}) => {
  const { t, i18n } = useTranslation('common');
  const view = useSyncExternalStore(
    subscribeMemoryKernelSummary,
    getMemoryKernelSummarySnapshot,
    getMemoryKernelSummarySnapshot,
  );
  const [open, setOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [lastRemovedRule, setLastRemovedRule] = useState<{
    id: string;
    instruction: string;
    scope: string;
    binding?: MemoryHardRule['binding'];
    origin: MemoryHardRule['origin'];
    pinned: boolean;
    expiresAt?: string | null;
  } | null>(null);
  const prevPrefetchOnlyRef = useRef(prefetchOnly);

  const { skills, pillSummary: skillSummary, formatSourceLabel, tSkills } =
    useResolvedSkillAttribution({
      disabled: prefetchOnly || !skillAttribution,
      messageId,
      sessionId,
      variantId,
      messageMeta,
      variantMeta: skillAttribution?.variantMeta,
      sessionActiveSkillIds: skillAttribution?.sessionActiveSkillIds,
      sessionSkillStateJson: skillAttribution?.sessionSkillStateJson,
      messageSnapshot: skillAttribution?.messageSnapshot,
    });

  const snapshotKey = useMemo(
    () => buildMemorySnapshotKey({ sessionId, messageId, variantId }),
    [sessionId, messageId, variantId],
  );

  const explicitSnapshot = useMemo(
    () => messageSnapshot ?? extractMessageMemorySnapshotFromMeta(messageMeta),
    [messageSnapshot, messageMeta],
  );

  const frozenSessionSnapshot = useMemo(
    () => parseFrozenMemorySnapshot(sessionMetadata),
    [sessionMetadata],
  );

  const hasNonEmptySessionBaseline = hasNonEmptyFrozenSnapshot(frozenSessionSnapshot);
  const useTurnOneSessionBaseline = hasNonEmptySessionBaseline && isFirstAssistantTurn !== false;

  const [persistedSnapshot, setPersistedSnapshot] = useState<MessageMemoryAttributionSnapshot | null>(
    () => (snapshotKey ? getPersistedMessageMemorySnapshot(snapshotKey) : null),
  );

  useEffect(() => {
    setPersistedSnapshot(snapshotKey ? getPersistedMessageMemorySnapshot(snapshotKey) : null);
    setLastRemovedRule(null);
  }, [snapshotKey]);

  // Freeze Turn-1 session baseline into per-message persisted store as soon as Turn 1 settles.
  useEffect(() => {
    if (prefetchOnly || explicitSnapshot || persistedSnapshot) return;
    if (!snapshotKey || !useTurnOneSessionBaseline || !frozenSessionSnapshot) return;
    const saved = savePersistedMessageMemorySnapshot(
      snapshotKey,
      snapshotFromSessionFrozen(frozenSessionSnapshot),
    );
    setPersistedSnapshot(saved);
  }, [
    prefetchOnly,
    explicitSnapshot,
    persistedSnapshot,
    snapshotKey,
    useTurnOneSessionBaseline,
    frozenSessionSnapshot,
  ]);

  useEffect(() => {
    let cancelled = false;
    ensureMemoryChangedListener();
    const shouldForceRefresh = prevPrefetchOnlyRef.current && !prefetchOnly;
    prevPrefetchOnlyRef.current = prefetchOnly;

    void ensureMemoryKernelSummary(shouldForceRefresh).then((freshView) => {
      if (cancelled || prefetchOnly || !freshView || freshView.privacyMode) return;
      if (explicitSnapshot || !snapshotKey) return;
      if (getPersistedMessageMemorySnapshot(snapshotKey)) return;
      if (useTurnOneSessionBaseline && frozenSessionSnapshot) {
        const saved = savePersistedMessageMemorySnapshot(
          snapshotKey,
          snapshotFromSessionFrozen(frozenSessionSnapshot),
        );
        setPersistedSnapshot(saved);
        return;
      }
      const saved = savePersistedMessageMemorySnapshot(
        snapshotKey,
        snapshotFromInspectionView(freshView),
      );
      setPersistedSnapshot(saved);
    });

    if (!prefetchOnly) {
      return () => {
        cancelled = true;
      };
    }
    return () => {
      cancelled = true;
      invalidateMemoryKernelAttributionCache();
    };
  }, [prefetchOnly, explicitSnapshot, snapshotKey, useTurnOneSessionBaseline, frozenSessionSnapshot]);

  if (prefetchOnly) return null;

  const effectiveSnapshot: MessageMemoryAttributionSnapshot | null = (() => {
    if (view?.privacyMode) return null;
    if (explicitSnapshot) return explicitSnapshot;
    if (persistedSnapshot) return persistedSnapshot;
    if (useTurnOneSessionBaseline && frozenSessionSnapshot) {
      return snapshotFromSessionFrozen(frozenSessionSnapshot);
    }
    if (snapshotKey && !isMemoryKernelSummaryFresh()) return null;
    if (!view) return null;
    return snapshotFromInspectionView(view);
  })();

  const liveRules = view?.hardRules?.rules ?? [];
  const liveWeakPoints = view?.learnerProfile?.weak_points ?? [];

  const liveRulesById = new Map(liveRules.map((rule) => [rule.id, rule]));
  const rules: AttributionRuleEntry[] = (effectiveSnapshot?.rules ?? []).map((rule) => {
    const liveRule = liveRulesById.get(rule.id);
    const exactMatch = Boolean(
      liveRule && liveRule.instruction.trim() === rule.instruction.trim(),
    );
    return {
      id: rule.id,
      instruction: rule.instruction,
      scope: rule.scope,
      pinned: exactMatch && liveRule ? liveRule.pinned : rule.pinned,
      inLive: exactMatch,
      replacedInLive: Boolean(liveRule && !exactMatch),
    };
  });

  const liveWeakPointKeys = new Set(
    liveWeakPoints.map((wp) => `${wp.subject}:${wp.knowledge_point}`),
  );
  const weakPoints: AttributionWeakPointEntry[] = (effectiveSnapshot?.weakPoints ?? []).map((wp) => ({
    subject: wp.subject,
    knowledge_point: wp.knowledge_point,
    inLive: liveWeakPointKeys.has(`${wp.subject}:${wp.knowledge_point}`),
  }));

  const snapshotGoals = effectiveSnapshot?.goals ?? [];

  const snapshotDriftedFromLive = Boolean(
    effectiveSnapshot &&
      view && (
        (effectiveSnapshot.rulesVersion > 0 && effectiveSnapshot.rulesVersion !== view.hardRules.version) ||
        liveRules.length !== effectiveSnapshot.rules.length ||
        liveRules.some((liveRule, idx) => {
          const snapRule = effectiveSnapshot.rules[idx];
          return (
            !snapRule ||
            snapRule.id !== liveRule.id ||
            snapRule.instruction.trim() !== liveRule.instruction.trim()
          );
        })
      ),
  );

  const sessionBaselineDriftedFromLive = Boolean(
    effectiveSnapshot &&
      view &&
      frozenSessionSnapshot && (
        frozenSessionSnapshot.rulesVersion !== view.hardRules.version ||
        liveRules.length !== frozenSessionSnapshot.includedRuleIds.length ||
        liveRules.some((rule, idx) => frozenSessionSnapshot.includedRuleIds[idx] !== rule.id)
      ),
  );

  const hasGlobalDrift = snapshotDriftedFromLive || sessionBaselineDriftedFromLive;

  const structuredCount = rules.length + weakPoints.length + snapshotGoals.length;
  const hasMemorySection = structuredCount > 0 || Boolean(lastRemovedRule);
  const hasSkillSection = skills.length > 0;

  if (!hasMemorySection && !hasSkillSection) return null;

  const memorySummaryLabel =
    structuredCount > 0
      ? t('memoryAttribution.appliedPreferences', { count: structuredCount })
      : t('memoryAttribution.preferencesUpdated');
  const skillPillLabel = `${tSkills('skills:title', { defaultValue: '技能' })} · ${skillSummary}`;
  const combinedLabel = hasMemorySection
    ? hasSkillSection
      ? `${memorySummaryLabel} · ${skillSummary}`
      : memorySummaryLabel
    : skillPillLabel;

  const handleRemoveRule = async (id: string) => {
    const liveRule = liveRulesById.get(id);
    const targetRule = rules.find((r) => r.id === id);
    const ruleToSnapshot = liveRule
      ? {
          id: liveRule.id,
          instruction: liveRule.instruction,
          scope: liveRule.scope,
          binding: liveRule.binding,
          origin: liveRule.origin,
          pinned: liveRule.pinned,
          expiresAt: liveRule.expiresAt ?? null,
        }
      : targetRule
        ? {
            id: targetRule.id,
            instruction: targetRule.instruction,
            scope: targetRule.scope,
            origin: 'user_explicit' as const,
            pinned: targetRule.pinned,
            expiresAt: null,
          }
        : null;
    setBusyKey(`rule:${id}`);
    try {
      const updated = await mutateMemoryKernel({ kind: 'remove_rule', idOrInstruction: id });
      invalidateMemoryKernelAttributionCache(updated);
      if (ruleToSnapshot) {
        setLastRemovedRule(ruleToSnapshot);
      }
      showGlobalNotification('success', t('memoryAttribution.ruleRemovedSuccess'));
    } catch {
      showGlobalNotification('error', t('memoryAttribution.ruleRemovedError'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleUndoRemovedRule = async () => {
    if (!lastRemovedRule) return;
    setBusyKey('rule:undo');
    try {
      const updated = await mutateMemoryKernel({
        kind: 'upsert_rule',
        input: {
          id: lastRemovedRule.id,
          instruction: lastRemovedRule.instruction,
          scope: lastRemovedRule.scope,
          ...(lastRemovedRule.binding !== undefined ? { binding: lastRemovedRule.binding } : {}),
          origin: lastRemovedRule.origin,
          pinned: lastRemovedRule.pinned,
          ...(lastRemovedRule.expiresAt !== undefined ? { expiresAt: lastRemovedRule.expiresAt } : {}),
        },
      });
      invalidateMemoryKernelAttributionCache(updated);
      setLastRemovedRule(null);
      showGlobalNotification('success', t('memoryAttribution.ruleRestoredSuccess'));
    } catch {
      showGlobalNotification('error', t('memoryAttribution.ruleRestoredError'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveWeakPoint = async (subject: string, knowledgePoint: string) => {
    setBusyKey(`wp:${subject}:${knowledgePoint}`);
    try {
      const updated = await mutateMemoryKernel({
        kind: 'update_profile',
        update: {
          weak_points_add: [],
          weak_points_remove: [{ subject, knowledge_point: knowledgePoint }],
          goals_add: [],
          goals_remove: [],
        },
      });
      invalidateMemoryKernelAttributionCache(updated);
      showGlobalNotification('success', t('memoryAttribution.weakPointRemovedSuccess', { knowledgePoint }));
    } catch {
      showGlobalNotification('error', t('memoryAttribution.weakPointRemovedError'));
    } finally {
      setBusyKey(null);
    }
  };

  const handleOpenMemorySettings = () => {
    setOpen(false);
    setPendingSettingsRoute({ tab: 'memory' });
    dispatchAppEvent(APP_EVENTS.NAVIGATE_TO_TAB, { tabName: 'settings' });
    dispatchAppEvent(APP_EVENTS.SETTINGS_NAVIGATE_TAB, { tab: 'memory' });
  };

  return (
    <div className={cn('relative inline-flex shrink-0 items-center', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            type="button"
            data-testid={hasMemorySection ? 'memory-kernel-attribution-pill' : 'skill-attribution-pill'}
            aria-haspopup="dialog"
            className={cn(
              'pointer-events-auto h-7 shrink-0 gap-1 whitespace-nowrap rounded-md text-xs font-normal text-muted-foreground/75 hover:bg-muted/50 hover:text-foreground',
              compact ? 'px-1.5' : 'px-2',
              open && 'bg-muted/70 text-foreground',
            )}
            title={
              hasMemorySection
                ? t('memoryAttribution.pillTitle')
                : tSkills('skills:attribution.pillTitle', {
                    defaultValue: '查看生成本条回复时使用的技能快照',
                  })
            }
          >
            {hasMemorySection ? <Brain className="h-3.5 w-3.5 shrink-0 opacity-75" /> : null}
            {hasSkillSection ? <Lightning className="h-3.5 w-3.5 shrink-0 opacity-75" /> : null}
            <span className={compact ? 'sr-only' : 'max-w-[220px] truncate whitespace-nowrap'}>
              {combinedLabel}
            </span>
          </DsButton>
        </PopoverTrigger>

        <PopoverContent
          data-testid={hasMemorySection ? 'memory-kernel-attribution-popover' : 'skill-attribution-popover'}
          side="top"
          align="start"
          sideOffset={6}
          className="w-80 max-w-[90vw] p-3 text-xs text-popover-foreground"
        >
          {hasMemorySection ? (
            <>
              <div className="mb-2 flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex items-center gap-1.5 font-medium">
                    <Brain className="h-3.5 w-3.5 shrink-0 text-primary" />
                    <span>{t('memoryAttribution.panelTitle')}</span>
                  </div>
                  <p
                    data-testid="memory-kernel-attribution-subtitle"
                    className="text-xs leading-snug text-muted-foreground"
                  >
                    {t('memoryAttribution.panelSubtitle')}
                  </p>
                </div>
                <DsButton
                  variant="ghost"
                  size="icon"
                  iconOnly
                  type="button"
                  onClick={() => setOpen(false)}
                  className="h-6 w-6 rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                  aria-label={t('actions.close')}
                >
                  <X className="h-3.5 w-3.5" />
                </DsButton>
              </div>

              {hasGlobalDrift && (
                <div
                  data-testid="memory-kernel-frozen-drift-hint"
                  className="mb-2 rounded-md border border-border/50 bg-muted/40 px-2 py-1.5 text-xs leading-snug text-muted-foreground"
                >
                  {t('memoryAttribution.deltaDriftHint', { liveCount: liveRules.length })}
                </div>
              )}

              {rules.length > 0 && (
                <div className="mb-2 space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('memoryAttribution.hardRulesHeading')}
                  </div>
                  {rules.map((rule) => (
                    <div
                      key={rule.id}
                      className="flex items-start justify-between gap-2 rounded-md border border-border/40 bg-muted/30 px-2 py-1.5"
                    >
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <span className="leading-snug text-foreground/90">{rule.instruction}</span>
                        {!rule.inLive && (
                          <div className="text-xs text-muted-foreground">
                            {rule.replacedInLive
                              ? t('memoryAttribution.updatedInGlobal', {
                                  defaultValue: '已更新（新规则自后续轮次生效）',
                                })
                              : t('memoryAttribution.removedFromGlobal')}
                          </div>
                        )}
                      </div>
                      {rule.inLive ? (
                        <DsButton
                          variant="ghost"
                          size="icon"
                          iconOnly
                          type="button"
                          disabled={busyKey === `rule:${rule.id}`}
                          onClick={() => void handleRemoveRule(rule.id)}
                          className="h-6 w-6 shrink-0 rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          aria-label={t('memoryAttribution.forgetRuleAria', {
                            preview: rule.instruction.slice(0, 24),
                          })}
                          title={t('memoryAttribution.forgetRule')}
                        >
                          <Trash className="h-3 w-3" />
                        </DsButton>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}

              {lastRemovedRule && (
                <div className="mb-2 flex items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/10 px-2 py-1.5 text-xs">
                  <span className="truncate">
                    {t('memoryAttribution.removedRuleBanner', {
                      instruction: lastRemovedRule.instruction,
                    })}
                  </span>
                  <DsButton
                    variant="ghost"
                    size="sm"
                    type="button"
                    disabled={busyKey === 'rule:undo'}
                    onClick={() => void handleUndoRemovedRule()}
                    className="h-6 shrink-0 px-1.5 text-xs font-medium text-primary hover:underline"
                  >
                    {t('memoryAttribution.undo')}
                  </DsButton>
                </div>
              )}

              {weakPoints.length > 0 && (
                <div className="mb-2 space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('memoryAttribution.weakPointsHeading')}
                  </div>
                  {weakPoints.slice(0, 5).map((wp) => {
                    const key = `${wp.subject}:${wp.knowledge_point}`;
                    return (
                      <div
                        key={key}
                        className="flex items-center justify-between gap-2 rounded-md border border-border/40 bg-muted/30 px-2 py-1"
                      >
                        <span className="truncate">
                          {wp.subject ? (
                            <span className="text-muted-foreground">
                              [{formatAttributionSubject(wp.subject, i18n.language)}]{' '}
                            </span>
                          ) : null}
                          {wp.knowledge_point}
                        </span>
                        {wp.inLive ? (
                          <DsButton
                            variant="ghost"
                            size="icon"
                            iconOnly
                            type="button"
                            disabled={busyKey === `wp:${key}`}
                            onClick={() => void handleRemoveWeakPoint(wp.subject, wp.knowledge_point)}
                            className="h-6 w-6 shrink-0 rounded text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            aria-label={t('memoryAttribution.markMasteredTitle')}
                            title={t('memoryAttribution.markMasteredTitle')}
                          >
                            <Trash className="h-3 w-3" />
                          </DsButton>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}

              {rules.length === 0 && weakPoints.length === 0 && snapshotGoals.length > 0 && (
                <div className="mb-2 space-y-1">
                  <div className="text-xs font-medium text-muted-foreground">
                    {t('memoryAttribution.goalsHeading')}
                  </div>
                  {snapshotGoals.slice(0, 3).map((goalItem) => (
                    <div
                      key={goalItem.goal}
                      className="rounded-md border border-border/40 bg-muted/30 px-2 py-1 text-foreground/90"
                    >
                      {goalItem.goal}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div className="mb-2 flex items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <div className="flex items-center gap-1.5 font-medium">
                  <Lightning className="h-3.5 w-3.5 shrink-0 text-primary" />
                  <span>
                    {tSkills('skills:attribution.panelTitle', { defaultValue: '本轮已使用技能' })}
                  </span>
                </div>
                <p className="text-xs leading-snug text-muted-foreground">
                  {tSkills('skills:attribution.panelSubtitle', {
                    defaultValue: '此快照固定记录本条回复生效的技能，后续解绑或切换不会改变历史记录。',
                  })}
                </p>
              </div>
              <DsButton
                variant="ghost"
                size="icon"
                iconOnly
                type="button"
                onClick={() => setOpen(false)}
                className="h-6 w-6 rounded text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={t('actions.close')}
              >
                <X className="h-3.5 w-3.5" />
              </DsButton>
            </div>
          )}

          {hasSkillSection && (
            <div
              data-testid="skill-attribution-section"
              className={cn(hasMemorySection && 'mt-2 border-t border-border/40 pt-2')}
            >
              {hasMemorySection && (
                <div className="mb-1.5 flex items-center gap-1 text-xs font-medium text-muted-foreground">
                  <Lightning className="h-3 w-3 shrink-0 text-primary" />
                  <span>
                    {tSkills('skills:attribution.panelTitle', { defaultValue: '本轮已使用技能' })}
                  </span>
                </div>
              )}
              <SkillAttributionItemsList skills={skills} formatSourceLabel={formatSourceLabel} />
            </div>
          )}

          {hasMemorySection && (
            <div className="mt-2 border-t border-border/40 pt-2">
              <DsButton
                variant="ghost"
                size="sm"
                type="button"
                data-testid="memory-kernel-open-settings"
                onClick={handleOpenMemorySettings}
                className="h-7 w-full justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-primary hover:bg-primary/10"
              >
                <SlidersHorizontal className="h-3 w-3 shrink-0" />
                <span>{t('memoryAttribution.openSettings')}</span>
              </DsButton>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </div>
  );
};

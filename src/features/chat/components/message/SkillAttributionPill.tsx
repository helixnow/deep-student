import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Lightning, X } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/shad/Popover';
import { cn } from '@/utils/cn';
import { skillRegistry } from '../../skills/registry';
import { getLocalizedSkillName } from '../../skills/utils';
import {
  buildSkillSnapshotKey,
  clearPersistedMessageSkillSnapshots,
  extractBoundSkillIdsFromSession,
  extractMessageSkillSnapshotFromMeta,
  getPersistedMessageSkillSnapshot,
  savePersistedMessageSkillSnapshot,
  snapshotFromSkillIds,
  type MessageSkillAttributionSnapshot,
  type SnapshotSkillEntry as SkillAttributionEntry,
  type SkillAttributionSource,
} from './skillAttributionSnapshot';

export { clearPersistedMessageSkillSnapshots };
export type { MessageSkillAttributionSnapshot, SkillAttributionEntry, SkillAttributionSource };

export interface SkillAttributionInputProps {
  messageId?: string;
  sessionId?: string | null;
  variantId?: string | null;
  messageMeta?: Record<string, unknown> | null;
  variantMeta?: Record<string, unknown> | null;
  /** Session-level active skill IDs (used only once to capture snapshot if metadata lacks one). */
  sessionActiveSkillIds?: string[];
  /** Session-level structured skillStateJson (preferred over sessionActiveSkillIds for initial capture). */
  sessionSkillStateJson?: string | null;
  /** Explicit per-message snapshot override (immutable). */
  messageSnapshot?: MessageSkillAttributionSnapshot | null;
  disabled?: boolean;
}

export interface SkillAttributionPillProps extends SkillAttributionInputProps {
  className?: string;
  /** Compact icon-only presentation for narrow mobile footers (keeps accessible sr-only summary). */
  compact?: boolean;
}

export function useResolvedSkillAttribution({
  messageId,
  sessionId,
  variantId,
  messageMeta,
  variantMeta,
  sessionActiveSkillIds,
  sessionSkillStateJson,
  messageSnapshot,
  disabled = false,
}: SkillAttributionInputProps) {
  const { t } = useTranslation(['skills', 'common']);

  const resolveLocalizedName = useCallback(
    (skillId: string): string => {
      const skill = skillRegistry.get(skillId);
      if (skill) {
        return getLocalizedSkillName(skill.id, skill.name, t);
      }
      return getLocalizedSkillName(skillId, skillId, t);
    },
    [t],
  );

  const snapshotKey = useMemo(
    () => (disabled ? null : buildSkillSnapshotKey({ sessionId, messageId, variantId })),
    [disabled, sessionId, messageId, variantId],
  );

  const metaSnapshot = useMemo(
    () =>
      disabled
        ? null
        : (messageSnapshot ??
          extractMessageSkillSnapshotFromMeta(messageMeta, variantMeta, resolveLocalizedName)),
    [disabled, messageSnapshot, messageMeta, variantMeta, resolveLocalizedName],
  );

  const [persistedSnapshot, setPersistedSnapshot] = useState<MessageSkillAttributionSnapshot | null>(
    () => (snapshotKey ? getPersistedMessageSkillSnapshot(snapshotKey) : null),
  );

  useEffect(() => {
    setPersistedSnapshot(snapshotKey ? getPersistedMessageSkillSnapshot(snapshotKey) : null);
  }, [snapshotKey]);

  const initialBoundIds = useMemo(
    () =>
      disabled
        ? []
        : extractBoundSkillIdsFromSession(sessionSkillStateJson, sessionActiveSkillIds),
    [disabled, sessionSkillStateJson, sessionActiveSkillIds],
  );

  // Capture & freeze write-once snapshot on settle so later composer unbind/rebind never mutates old turns.
  useEffect(() => {
    if (disabled || !snapshotKey || persistedSnapshot) return;
    if (metaSnapshot) {
      const saved = savePersistedMessageSkillSnapshot(snapshotKey, metaSnapshot);
      setPersistedSnapshot(saved);
      return;
    }
    const captured = snapshotFromSkillIds(initialBoundIds, resolveLocalizedName, 'pinned');
    const saved = savePersistedMessageSkillSnapshot(snapshotKey, captured);
    setPersistedSnapshot(saved);
  }, [disabled, snapshotKey, persistedSnapshot, metaSnapshot, initialBoundIds, resolveLocalizedName]);

  const effectiveSnapshot: MessageSkillAttributionSnapshot | null = useMemo(() => {
    if (disabled) return null;
    if (metaSnapshot) return metaSnapshot;
    if (persistedSnapshot) return persistedSnapshot;
    if (initialBoundIds.length > 0) {
      return snapshotFromSkillIds(initialBoundIds, resolveLocalizedName, 'pinned');
    }
    return null;
  }, [disabled, metaSnapshot, persistedSnapshot, initialBoundIds, resolveLocalizedName]);

  const skills = effectiveSnapshot?.skills ?? [];
  const primarySkill = skills[0];
  const pillSummary = primarySkill
    ? skills.length === 1
      ? primarySkill.name
      : `${primarySkill.name} +${skills.length - 1}`
    : '';

  const formatSourceLabel = useCallback(
    (source: SkillAttributionSource): string => {
      if (source === 'agentic') {
        return t('skills:status.toolLoadedBadge', { defaultValue: '工具已加载' });
      }
      if (source === 'runtime') {
        return t('skills:attribution.runtimeSource', { defaultValue: '本轮注入' });
      }
      return t('skills:status.manualActivated', { defaultValue: '手动激活' });
    },
    [t],
  );

  return {
    skills,
    pillSummary,
    formatSourceLabel,
    tSkills: t,
  };
}

export const SkillAttributionItemsList: React.FC<{
  skills: SkillAttributionEntry[];
  formatSourceLabel: (source: SkillAttributionSource) => string;
}> = ({ skills, formatSourceLabel }) => (
  <div className="space-y-1.5">
    {skills.map((skill) => (
      <div
        key={skill.id}
        data-testid={`skill-attribution-item-${skill.id}`}
        className="flex items-center justify-between gap-2 rounded-md border border-border/40 bg-muted/30 px-2 py-1.5"
      >
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium text-foreground/90">{skill.name}</div>
          <div className="truncate font-mono text-xs text-muted-foreground">/{skill.id}</div>
        </div>
        <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
          {formatSourceLabel(skill.source)}
        </span>
      </div>
    ))}
  </div>
);

export const SkillAttributionPill: React.FC<SkillAttributionPillProps> = ({
  className,
  compact = false,
  ...inputProps
}) => {
  const [open, setOpen] = useState(false);
  const { skills, pillSummary, formatSourceLabel, tSkills } =
    useResolvedSkillAttribution(inputProps);

  if (skills.length === 0) return null;

  return (
    <div className={cn('relative inline-flex shrink-0 items-center', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <DsButton
            variant="ghost"
            size="sm"
            type="button"
            data-testid="skill-attribution-pill"
            aria-haspopup="dialog"
            className={cn(
              'pointer-events-auto h-7 shrink-0 gap-1 whitespace-nowrap rounded-md text-xs font-normal text-muted-foreground/75 hover:bg-muted/50 hover:text-foreground',
              compact ? 'px-1.5' : 'px-2',
              open && 'bg-muted/70 text-foreground',
            )}
            title={tSkills('skills:attribution.pillTitle', {
              defaultValue: '查看生成本条回复时使用的技能快照',
            })}
          >
            <Lightning className="h-3.5 w-3.5 shrink-0 opacity-75" />
            <span className={compact ? 'sr-only' : 'max-w-[160px] truncate whitespace-nowrap'}>
              {tSkills('skills:title', { defaultValue: '技能' })} · {pillSummary}
            </span>
          </DsButton>
        </PopoverTrigger>

        <PopoverContent
          data-testid="skill-attribution-popover"
          side="top"
          align="start"
          sideOffset={6}
          className="w-72 max-w-[90vw] p-3 text-xs text-popover-foreground"
        >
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
              aria-label={tSkills('common:actions.close', { defaultValue: '关闭' })}
            >
              <X className="h-3.5 w-3.5" />
            </DsButton>
          </div>

          <SkillAttributionItemsList skills={skills} formatSourceLabel={formatSourceLabel} />
        </PopoverContent>
      </Popover>
    </div>
  );
};

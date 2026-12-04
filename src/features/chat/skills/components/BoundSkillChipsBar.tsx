/**
 * BoundSkillChipsBar - Chat 侧已绑定技能芯片条（统一 h-7 rounded-lg text-xs 单槽位芯片）
 */

import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Lightning, X } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { coarseHitClassForBadge16 } from '@/components/ui/coarseHit';
import { skillRegistry, subscribeToSkillRegistry } from '../registry';
import { getLocalizedSkillName } from '../utils';

export interface BoundSkillChipsBarProps {
  skillIds: string[];
  onUnbindSkill: (skillId: string) => void;
  onClearAll?: () => void;
  onOpenSelector?: () => void;
  disabled?: boolean;
  className?: string;
}

export const BoundSkillChipsBar: React.FC<BoundSkillChipsBarProps> = ({
  skillIds,
  onUnbindSkill,
  onClearAll,
  onOpenSelector,
  disabled = false,
  className,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const [registryVersion, setRegistryVersion] = useState(0);

  useEffect(() => {
    return subscribeToSkillRegistry(() => {
      setRegistryVersion((v) => v + 1);
    });
  }, []);

  const items = useMemo(() => {
    const seen = new Set<string>();
    const resolved: Array<{ id: string; name: string }> = [];
    for (const rawId of skillIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const skill = skillRegistry.get(id);
      const name = skill
        ? getLocalizedSkillName(skill.id, skill.name, t)
        : getLocalizedSkillName(id, id, t);
      resolved.push({ id, name });
    }
    return resolved;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [skillIds, registryVersion, t]);

  if (items.length === 0) return null;

  return (
    <div
      data-testid="bound-skill-chips-bar"
      role="region"
      aria-label={t('skills:active', { defaultValue: 'Skill activated' })}
      className={cn('flex flex-wrap items-center gap-1.5', className)}
    >
      {items.map((item) => (
        <div
          key={item.id}
          data-testid={`bound-skill-chip-${item.id}`}
          className={cn(
            'inline-flex h-7 max-w-full items-center gap-1 rounded-lg border border-primary/25 bg-primary/10 pl-2.5 pr-1 text-xs font-medium text-primary transition-colors',
            disabled && 'opacity-60',
          )}
        >
          {onOpenSelector ? (
            <DsButton
              variant="ghost"
              size="sm"
              type="button"
              disabled={disabled}
              onClick={onOpenSelector}
              className="h-6 min-w-0 gap-1 px-0 text-left text-xs font-medium text-primary hover:bg-transparent hover:opacity-80"
              title={`${item.name} (/${item.id})`}
            >
              <Lightning size={12} weight="fill" className="shrink-0" aria-hidden="true" />
              <span className="max-w-[160px] truncate">{item.name}</span>
            </DsButton>
          ) : (
            <span
              className="inline-flex min-w-0 items-center gap-1"
              title={`${item.name} (/${item.id})`}
            >
              <Lightning size={12} weight="fill" className="shrink-0" aria-hidden="true" />
              <span className="max-w-[160px] truncate">{item.name}</span>
            </span>
          )}

          <DsButton
            variant="ghost"
            size="icon"
            iconOnly
            disabled={disabled}
            data-testid={`unbind-skill-${item.id}`}
            onClick={(e) => {
              e.stopPropagation();
              onUnbindSkill(item.id);
            }}
            aria-label={t('skills:badge.unbindNamed', {
              defaultValue: 'Unbind skill: {{name}}',
              name: item.name,
            })}
            title={t('skills:deactivate', { defaultValue: 'Deactivate' })}
            className={cn(
              'h-4 w-4 rounded p-0 text-primary/75 hover:bg-primary/15 hover:text-primary relative',
              coarseHitClassForBadge16,
            )}
          >
            <X size={10} weight="bold" aria-hidden="true" />
          </DsButton>
        </div>
      ))}

      {items.length > 1 && onClearAll && !disabled && (
        <DsButton
          variant="ghost"
          size="sm"
          data-testid="unbind-all-skills"
          onClick={onClearAll}
          className="h-7 rounded-lg px-2 text-xs text-muted-foreground hover:bg-destructive/10 hover:text-destructive [@media(pointer:coarse)]:min-h-[var(--touch-target-size)]"
          title={t('common:actions.clear_all', { defaultValue: 'Clear All' })}
        >
          {t('common:actions.clear_all', { defaultValue: 'Clear All' })}
        </DsButton>
      )}
    </div>
  );
};

export default BoundSkillChipsBar;

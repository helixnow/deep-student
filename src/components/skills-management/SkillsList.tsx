/**
 * Skills Management - 技能列表组件
 *
 * 按行展示技能信息、来源和操作按钮
 */

import React, { type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { motion } from 'framer-motion';
import { MagnifyingGlass, Lightning, Pencil, Trash, Check, ArrowCounterClockwise, Download, Star, DotsThree, Copy, CircleNotch, Power, PushPin } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuTrigger,
  AppMenuContent,
  AppMenuItem,
  AppMenuSeparator,
} from '@/components/ui/app-menu';
import { cn } from '@/lib/utils';
import { showGlobalNotification } from '@/components/UnifiedNotification';
import { copyTextToClipboard } from '@/utils/clipboardUtils';
import { getErrorMessage } from '@/utils/errorUtils';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import type { SkillDefinition } from '@/features/chat/skills/types';
import { useSkillFavorites } from '@/features/chat/skills/hooks/useSkillFavorites';
import { getLocalizedSkillDescription, getLocalizedSkillName } from '@/features/chat/skills/utils';
import {
  isSkillDisabled,
  setSkillDisabled,
  SKILL_ENABLED_CHANGED_EVENT,
} from '@/features/chat/skills/skillEnableStorage';
import {
  resolveEffectiveTrustStatus,
  SKILL_TRUST_CHANGED_EVENT,
} from '@/features/chat/skills/skillTrustStorage';
import { SkillPackageSummary } from './SkillPackageSummary';

// ============================================================================
// 类型定义
// ============================================================================

export interface SkillsListProps {
  /** 技能列表 */
  skills: SkillDefinition[];
  /** 当前选中的技能 ID（用于列表高亮） */
  selectedSkillId?: string | null;
  /** 当前默认启用的技能 ID 列表（支持多选） */
  defaultSkillIds: string[];
  /** 编辑回调 */
  onEdit: (skill: SkillDefinition, cardRect?: DOMRect) => void;
  /** 删除回调 */
  onDelete: (skill: SkillDefinition) => void;
  /** 切换默认启用状态回调 */
  onToggleDefault: (skill: SkillDefinition) => void;
  /** 恢复默认设置回调（仅内置技能） */
  onResetToOriginal?: (skill: SkillDefinition) => void;
  /** 导出回调 */
  onExport?: (skill: SkillDefinition) => void;
  /** 选中技能回调（点击卡片时触发） */
  onSelectSkill?: (skill: SkillDefinition) => void;
  /** 是否禁用操作 */
  disabled?: boolean;
  /** 自定义类名 */
  className?: string;
  /** 卡片 refs Map（用于全屏编辑器动画） */
  cardRefsMap?: MutableRefObject<Map<string, HTMLDivElement>>;
  /** 当前正在编辑的技能 ID（用于隐藏卡片） */
  editingSkillId?: string | null;
  /** 是否正在加载技能列表 */
  isLoading?: boolean;
  onClearFilter?: () => void;
}

// ============================================================================
// 辅助组件
// ============================================================================

// ============================================================================
// 辅助函数
// ============================================================================

/** 位置图标映射 */
// ============================================================================
// 组件
// ============================================================================

export const SkillsList: React.FC<SkillsListProps> = ({
  skills,
  selectedSkillId,
  defaultSkillIds,
  onEdit,
  onDelete,
  onToggleDefault,
  onResetToOriginal,
  onExport,
  onSelectSkill,
  disabled = false,
  className,
  cardRefsMap,
  editingSkillId,
  isLoading = false,
  onClearFilter,
}) => {
  const { t } = useTranslation(['skills', 'common']);
  const cardRefs = React.useRef<Record<string, HTMLDivElement | null>>({});

  // 技能收藏
  const { isFavorite, toggleFavorite } = useSkillFavorites();
  // Keep the same touch target for every row action, including fine-pointer WebViews.
  const isTouchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const touchIcon = isTouchPrimary && 'min-h-[var(--touch-target-size)] min-w-[var(--touch-target-size)] border-0 !bg-transparent';

  // 停用/信任覆盖存在 localStorage，变更后靠 tick 强制重算 isSkillDisabled / resolveEffectiveTrustStatus
  const [, setEnableTick] = React.useState(0);
  React.useEffect(() => {
    const handleOverrideChanged = () => setEnableTick((v) => v + 1);
    window.addEventListener(SKILL_ENABLED_CHANGED_EVENT, handleOverrideChanged);
    window.addEventListener(SKILL_TRUST_CHANGED_EVENT, handleOverrideChanged);
    return () => {
      window.removeEventListener(SKILL_ENABLED_CHANGED_EVENT, handleOverrideChanged);
      window.removeEventListener(SKILL_TRUST_CHANGED_EVENT, handleOverrideChanged);
    };
  }, []);

  // 选中卡片时自动滚动到可视区域
  React.useEffect(() => {
    if (!selectedSkillId) return;
    const el = cardRefs.current[selectedSkillId];
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [selectedSkillId]);

  if (skills.length === 0) {
    if (isLoading) {
      return (
        <div className={cn('space-y-4', className)} role="status" data-testid="skills-list-loading">
          <div className="study-shell-empty-state">
            <div className="study-shell-empty-state__icon">
              <CircleNotch size={30} className="animate-spin text-muted-foreground/70" />
            </div>
            <p className="study-shell-empty-state__title">
              {t('skills:selector.loading')}
            </p>
          </div>
          <div className="study-shell-secondary-card divide-y divide-border/40" aria-hidden="true">
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className="animate-pulse p-3 space-y-2"
              >
                <div className="h-4 w-2/5 rounded bg-muted/60" />
                <div className="h-3 w-4/5 rounded bg-muted/50" />
                <div className="h-3 w-3/5 rounded bg-muted/40" />
              </div>
            ))}
          </div>
        </div>
      );
    }
    if (onClearFilter) {
      return (
        <div className={cn('study-shell-empty-state', className)}>
          <div className="study-shell-empty-state__icon" aria-hidden="true">
            <MagnifyingGlass size={40} weight="duotone" className="text-muted-foreground/60" />
          </div>
          <p className="study-shell-empty-state__title" role="status" aria-live="polite">
            {t('skills:selector.noResults')}
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">{t('skills:management.filters.hint')}</p>
          <DsButton variant="outline" onClick={onClearFilter}>{t('skills:selector.clearFilters')}</DsButton>
        </div>
      );
    }
    return (
      <div className={cn('study-shell-empty-state', className)}>
        <div className="study-shell-empty-state__icon">
          <Lightning size={32} className="text-muted-foreground/50" />
        </div>
        <p className="study-shell-empty-state__title">
          {t('skills:selector.empty')}
        </p>
        <p className="study-shell-empty-state__description">
          {t('skills:selector.emptyHint')}
        </p>
      </div>
    );
  }

  return (
    <div className={cn('@container/skills-list flex min-w-0 flex-col', className)}>
      {skills.map((skill) => {
        const isDefaultEnabled = defaultSkillIds.includes(skill.id);
        const isSelected = selectedSkillId === skill.id;
        const isBuiltin = skill.isBuiltin === true || skill.location === 'builtin';
        const isCustomized = skill.isCustomized === true;
        const isDisabledSkill = isSkillDisabled(skill.id);
        const trustStatus = resolveEffectiveTrustStatus(skill);
        const isUntrustedExternal = !isBuiltin && trustStatus === 'untrusted';
        const canToggleDefault = isDefaultEnabled || (!isUntrustedExternal && !isDisabledSkill);
        const pluginReadOnly = skill.sourcePath?.startsWith('plugin://');
        const canDelete = !isBuiltin && !pluginReadOnly && !disabled;
        const canToggle = !disabled && !isUntrustedExternal;
        const name = getLocalizedSkillName(skill.id, skill.name, t);
        const defaultLabel = isDefaultEnabled ? t('skills:management.unset_default') : t('skills:management.set_default');
        const toggleEnabled = () => {
          if (!canToggle) return;
          try {
            setSkillDisabled(skill.id, !isDisabledSkill);
            showGlobalNotification(
              'success',
              t(isDisabledSkill ? 'skills:management.filters.enabled_notice' : 'skills:management.filters.disabled_notice', { name }),
              undefined,
              {
                replaceKey: `skill-enabled-${skill.id}`,
                action: {
                  label: t('skills:management.filters.undo'),
                  onClick: () => {
                    if (isSkillDisabled(skill.id) !== isDisabledSkill) setSkillDisabled(skill.id, isDisabledSkill);
                  },
                },
              },
            );
          } catch (error) {
            showGlobalNotification('error', getErrorMessage(error));
          }
        };

        // 当前卡片是否正在编辑（用于隐藏）
        const isEditing = editingSkillId === skill.id;

        const menu = (
          <AppMenuContent align="end" width={180} aria-label={name}>
            <AppMenuItem
              icon={isTouchPrimary ? <PushPin size={16} weight={isDefaultEnabled ? 'fill' : 'regular'} /> : <Check size={16} />}
              disabled={!canToggleDefault || disabled}
              onClick={() => onToggleDefault(skill)}
            >
              {isDefaultEnabled ? t('skills:management.unset_default') : t('skills:management.set_default')}
            </AppMenuItem>
            <AppMenuItem
              icon={
                <Star
                  size={16}
                  className={cn(isFavorite(skill.id) && 'fill-current text-[color:hsl(var(--warning))]')}
                />
              }
              onClick={() => toggleFavorite(skill.id)}
            >
              {isFavorite(skill.id) ? t('skills:favorite.remove') : t('skills:favorite.add')}
            </AppMenuItem>
            {onExport && (
              <AppMenuItem
                icon={<Download size={16} />}
                onClick={() => onExport(skill)}
              >
                {t('skills:management.export')}
              </AppMenuItem>
            )}
            <AppMenuItem
              icon={<Copy size={16} />}
              onClick={() => {
                void (async () => {
                  try {
                    const copied = await copyTextToClipboard(skill.id);
                    if (copied) {
                      showGlobalNotification('success', t('common:copied'));
                    } else {
                      showGlobalNotification('error', t('common:copy_failed'));
                    }
                  } catch (error: unknown) {
                    showGlobalNotification('error', getErrorMessage(error));
                  }
                })();
              }}
            >
              {t('skills:management.copy_id')}
            </AppMenuItem>
            {isBuiltin && isCustomized && onResetToOriginal && (
              <>
                <AppMenuSeparator />
                <AppMenuItem
                  icon={<ArrowCounterClockwise size={16} />}
                  onClick={() => onResetToOriginal(skill)}
                >
                  {t('skills:management.reset_to_default')}
                </AppMenuItem>
              </>
            )}
            {!isBuiltin && !pluginReadOnly && (
              <>
                <AppMenuSeparator />
                <AppMenuItem
                  icon={<Trash size={16} />}
                  destructive
                  disabled={disabled}
                  data-testid={`skill-card-delete-${skill.id}`}
                  onClick={() => onDelete(skill)}
                >
                  {t('common:actions.delete')}
                </AppMenuItem>
              </>
            )}
          </AppMenuContent>
        );

        const card = (
          <motion.div
            key={skill.id}
            data-agent-entity={`skills:${skill.id}`}
            layoutId={`skill-card-${skill.id}`}
            ref={(el) => {
              cardRefs.current[skill.id] = el;
              // 同步到外部 cardRefsMap
              if (cardRefsMap && el) {
                cardRefsMap.current.set(skill.id, el);
              } else if (cardRefsMap) {
                cardRefsMap.current.delete(skill.id);
              }
            }}
            className={cn(
              'group relative flex min-w-0 cursor-pointer flex-col gap-1 border-b border-border/40 px-1 py-2 transition-colors hover:bg-muted/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary @[720px]/skills-list:flex-row @[720px]/skills-list:items-center @[720px]/skills-list:gap-4 @[720px]/skills-list:px-3 @[720px]/skills-list:py-3',
              isTouchPrimary && 'w-full select-none',
              isSelected && 'bg-[color:var(--button-primary-surface)]',
              isEditing && 'opacity-0 pointer-events-none'
            )}
            style={{ willChange: isEditing ? 'transform' : 'auto' }}
            onClick={() => onSelectSkill?.(skill)}
            onKeyDown={(e) => {
              // 只消费卡片本体上的按键，不劫持卡片内部按钮/菜单的键盘事件
              if (e.target !== e.currentTarget || e.defaultPrevented || e.nativeEvent.isComposing || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onSelectSkill?.(skill);
              } else if ((e.key === 'e' || e.key === 'E') && canToggle) {
                // 启用/停用快捷键：仅已信任或内置技能可直接切换启停
                e.preventDefault();
                toggleEnabled();
              } else if ((e.key === 'Delete' || e.key === 'Backspace') && canDelete) {
                // 删除仍走列表顶部行内确认横幅（风险操作二次确认）
                e.preventDefault();
                onDelete(skill);
              }
            }}
            role="button"
            tabIndex={0}
            aria-label={name}
            aria-keyshortcuts={['Enter', isTouchPrimary && 'Shift+F10', canToggle && 'E', canDelete && 'Delete'].filter(Boolean).join(' ')}
            layout
            transition={{
              layout: { type: 'spring', stiffness: 350, damping: 28 }
            }}
          >
            <div className="min-w-0 flex-1">
              <div className={cn('flex min-w-0 items-center', isTouchPrimary ? 'gap-1' : 'gap-1.5')}>
                <h3 className="line-clamp-2 min-w-0 break-words text-base font-medium leading-snug sm:text-sm">
                  {name}
                </h3>
                <DsButton
                  variant="ghost" size="icon" iconOnly
                  onClick={(e) => { e.stopPropagation(); toggleFavorite(skill.id); }}
                  className={cn(
                    'shrink-0 !p-0 transition-opacity',
                    isTouchPrimary ? [touchIcon, 'ml-auto'] : '[@media(pointer:fine)]:!size-6',
                    isFavorite(skill.id)
                      ? 'text-[color:hsl(var(--warning))]'
                      : cn(!isTouchPrimary && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100', 'text-muted-foreground/60'),
                  )}
                  aria-pressed={isFavorite(skill.id)}
                  title={isFavorite(skill.id) ? t('skills:favorite.remove') : t('skills:favorite.add')}
                  aria-label={isFavorite(skill.id) ? t('skills:favorite.remove') : t('skills:favorite.add')}
                >
                  <Star size={15} weight={isFavorite(skill.id) ? 'fill' : 'regular'} />
                </DsButton>
                {canToggleDefault && (
                  <DsButton
                    variant="ghost"
                    size={isTouchPrimary ? 'icon' : 'sm'}
                    disabled={disabled}
                    aria-pressed={isDefaultEnabled}
                    onClick={(e) => { e.stopPropagation(); onToggleDefault(skill); }}
                    title={defaultLabel}
                    aria-label={defaultLabel}
                    className={cn(
                      isTouchPrimary ? touchIcon : 'shrink-0 !px-1.5 text-xs max-sm:ml-auto',
                      isDefaultEnabled ? 'text-primary' : 'text-muted-foreground',
                      !isDefaultEnabled && !isTouchPrimary && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
                    )}
                  >
                    {isTouchPrimary
                      ? <PushPin size={20} weight={isDefaultEnabled ? 'fill' : 'regular'} aria-hidden />
                      : isDefaultEnabled ? t('skills:management.default_abbr') : defaultLabel}
                  </DsButton>
                )}
              </div>
              <p className="line-clamp-2 break-words text-sm leading-relaxed text-muted-foreground sm:text-xs">
                {getLocalizedSkillDescription(skill.id, skill.description, t) || t('skills:management.no_description')}
              </p>
              {(skill.version || skill.author) && (
                <p className="mt-1 truncate text-xs text-muted-foreground/80">
                  {[skill.author, skill.version && `v${skill.version}`].filter(Boolean).join(' · ')}
                </p>
              )}
            </div>
            <div className="flex min-w-0 items-center justify-between gap-1 @[720px]/skills-list:gap-3">
              <div className="flex min-w-0 items-center gap-1.5">
                {isDisabledSkill && !isUntrustedExternal ? (
                  <div
                    className="study-shell-badge study-shell-badge--borderless text-2xs"
                    title={t('skills:package.disabled_hint')}
                  >
                    {t('skills:package.disabled_badge')}
                  </div>
                ) : isBuiltin && isCustomized ? (
                  <div className="study-shell-badge study-shell-badge--warning study-shell-badge--borderless text-2xs">
                    {t('skills:management.customized')}
                  </div>
                ) : (
                  <SkillPackageSummary skill={skill} variant="card" reviewIconOnly={isTouchPrimary} onReview={onSelectSkill ? () => onSelectSkill(skill) : undefined} />
                )}
              </div>

              {/* 右下角操作按钮 */}
              <div className="flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
                {!isUntrustedExternal && (
                  <DsButton
                    variant="ghost"
                    size={isTouchPrimary ? 'icon' : 'sm'}
                    data-testid={`skill-card-toggle-${skill.id}`}
                    className={isTouchPrimary ? cn(touchIcon, isDisabledSkill && 'text-muted-foreground/60') : cn(
                      'lg:h-7 rounded-lg px-2.5 text-xs font-medium',
                      isDisabledSkill
                        ? 'border-primary/35 bg-primary/10 text-primary hover:bg-primary/20'
                        : 'border-border/60 bg-background/40 text-muted-foreground hover:text-foreground',
                    )}
                    onClick={toggleEnabled}
                    disabled={!canToggle}
                    title={
                      isDisabledSkill
                        ? t('skills:package.enable')
                        : t('skills:package.disable')
                    }
                    aria-label={
                      isDisabledSkill
                        ? t('skills:package.enable')
                        : t('skills:package.disable')
                    }
                  >
                    {isTouchPrimary
                      ? <Power size={20} aria-hidden />
                      : isDisabledSkill ? t('skills:package.enable') : t('skills:package.disable')}
                  </DsButton>
                )}
                <DsButton variant="ghost" size="icon" iconOnly disabled={disabled} className={isTouchPrimary ? touchIcon : 'lg:h-7 lg:w-7 p-1.5 text-muted-foreground/70 hover:text-foreground'} data-skill-edit="" onClick={() => { const cardEl = cardRefs.current[skill.id]; const rect = cardEl?.getBoundingClientRect(); onEdit(skill, rect); }} title={t('common:actions.edit')} aria-label={t('common:actions.edit')}>
                  <Pencil size={15} />
                </DsButton>

                {!isTouchPrimary && (
                  <AppMenu>
                    <AppMenuTrigger asChild>
                      <DsButton variant="ghost" size="icon" iconOnly data-testid={`skill-card-more-${skill.id}`} className="lg:h-7 lg:w-7 p-1.5 text-muted-foreground/70 hover:text-foreground" title={t('common:more')} aria-label={t('common:more')}>
                        <DotsThree size={16} />
                      </DsButton>
                    </AppMenuTrigger>
                    {menu}
                  </AppMenu>
                )}
              </div>
            </div>
          </motion.div>
        );

        return isTouchPrimary ? (
          <AppMenu key={skill.id} mode="context" className="min-w-0">
            <AppMenuTrigger longPress asChild>{card}</AppMenuTrigger>
            {menu}
          </AppMenu>
        ) : card;
      })}
    </div>
  );
};

export default SkillsList;

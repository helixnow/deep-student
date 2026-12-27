/**
 * 卡片库「牌组」树形筛选下拉：
 * - 基于 AppMenu 外壳（统一主题令牌、视口避让、Android 返回键与外点关闭）；
 * - 复用 buildDeckTree 按 `::` 构造层级，默认全部父牌组折叠；
 * - 父牌组左侧提供独立折叠/展开按钮（点击不关闭菜单、不改变当前筛选），点击牌组主体选中该牌组（含子牌组）。
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CaretDown, CaretRight, Check } from '@phosphor-icons/react';
import { DsButton } from '@/components/ui/DsButton';
import {
  AppMenu,
  AppMenuContent,
  AppMenuSeparator,
  AppMenuTrigger,
} from '@/components/ui/app-menu/AppMenu';
import type { AnkiLibraryDeckCount } from '@/types';
import { cn } from '@/utils/cn';
import {
  buildDeckTree,
  collectVisibleDeckNodes,
  DECK_SEPARATOR,
  flattenDeckTree,
  getDeckAncestorPaths,
} from './deckTree';

export interface LibraryDeckFilterProps {
  id?: string;
  value: string | null;
  decks: readonly AnkiLibraryDeckCount[] | null;
  onChange: (nextDeck: string | null) => void;
  'data-testid'?: string;
}

function formatSelectedDeckPath(path: string, ungroupedLabel: string): string {
  if (!path) return ungroupedLabel;
  return path.split(DECK_SEPARATOR).map((part) => part.trim()).filter(Boolean).join(' › ') || path;
}

export const LibraryDeckFilter: React.FC<LibraryDeckFilterProps> = ({
  id,
  value,
  decks,
  onChange,
  'data-testid': dataTestId = 'fc-lib-deck-select',
}) => {
  const { t } = useTranslation('flashcards');
  const [open, setOpen] = useState(false);
  // 默认所有父牌组折叠；仅当已选中某个深层子牌组时自动展开其祖先路径便于定位
  const [expandedPaths, setExpandedPaths] = useState<ReadonlySet<string>>(
    () => new Set(getDeckAncestorPaths(value)),
  );

  useEffect(() => {
    const ancestors = getDeckAncestorPaths(value);
    if (ancestors.length === 0) return;
    setExpandedPaths((prev) => {
      if (ancestors.every((ancestor) => prev.has(ancestor))) return prev;
      const next = new Set(prev);
      for (const ancestor of ancestors) next.add(ancestor);
      return next;
    });
  }, [value]);

  // Hidden filters still receive updates from the card list. Only an active
  // selection needs the rolled-up count before the menu is opened.
  const needsTree = open || value !== null;
  const tree = useMemo(() => needsTree ? buildDeckTree(decks ?? []) : [], [decks, needsTree]);
  const selectedNode = useMemo(
    () => value === null ? undefined : flattenDeckTree(tree).find((node) => node.path === value),
    [tree, value],
  );
  const visibleNodes = useMemo(
    () => open ? collectVisibleDeckNodes(tree, expandedPaths) : [],
    [open, tree, expandedPaths],
  );
  const hasHierarchy = useMemo(
    () => tree.some((node) => node.children.length > 0),
    [tree],
  );
  const totalCardCount = useMemo(
    () => (decks ?? []).reduce((sum, deck) => sum + deck.all, 0),
    [decks],
  );

  const ungroupedLabel = t('library.deck.ungrouped');
  const allDecksLabel = t('library.deck.all');
  const missingSelectedDeck = value !== null && !selectedNode;

  const triggerLabel = value === null
    ? allDecksLabel
    : formatSelectedDeckPath(value, ungroupedLabel);
  const triggerCount = selectedNode?.all;

  const togglePath = useCallback((path: string) => {
    setExpandedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const handleSelect = useCallback(
    (nextDeck: string | null) => {
      onChange(nextDeck);
      setOpen(false);
    },
    [onChange],
  );

  return (
    <AppMenu open={open} onOpenChange={setOpen} className="fc-lib-deck-select-wrap">
      <AppMenuTrigger asChild>
        <DsButton
          type="button"
          variant="ghost"
          size="sm"
          id={id}
          data-testid={dataTestId}
          data-active={value !== null ? 'true' : undefined}
          data-value={value ?? '::all'}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label={t('library.deck.label')}
          className={cn(
            'fc-lib-deck-select !inline-flex w-auto max-w-[240px] !justify-between !gap-1.5 !rounded-md border px-2',
            value !== null
              ? 'border-foreground/45 bg-foreground/[0.09] font-medium text-foreground'
              : 'border-border/60 bg-transparent font-normal text-muted-foreground hover:text-foreground',
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate" title={triggerLabel}>
            <span className="min-w-0 truncate">{triggerLabel}</span>
            {typeof triggerCount === 'number' ? (
              <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                ({triggerCount})
              </span>
            ) : null}
          </span>
          <CaretDown size={12} className="shrink-0 opacity-50" aria-hidden="true" />
        </DsButton>
      </AppMenuTrigger>

      <AppMenuContent
        align="start"
        maxHeight={360}
        className="fc-lib-deck-menu"
        aria-label={t('library.deck.label')}
      >
        <div className="fc-lib-deck-tree">
          <div className="fc-lib-deck-row fc-lib-deck-row-all">
            <DsButton
              type="button"
              variant="ghost"
              size="sm"
              role="menuitem"
              tabIndex={-1}
              aria-checked={value === null}
              data-testid="fc-lib-deck-option-all"
              data-selected={value === null ? 'true' : undefined}
              onClick={() => handleSelect(null)}
              className={cn(
                'fc-lib-deck-item',
                value === null && 'fc-lib-deck-item-selected app-menu-item-checked',
              )}
            >
              <span className="min-w-0 flex-1 truncate text-left">{allDecksLabel}</span>
              {totalCardCount > 0 ? (
                <span className="fc-lib-deck-count font-mono tabular-nums">{totalCardCount}</span>
              ) : null}
              <span className="fc-lib-deck-check" aria-hidden="true">
                {value === null ? <Check size={15} weight="bold" /> : null}
              </span>
            </DsButton>
          </div>

          {visibleNodes.length > 0 ? <AppMenuSeparator /> : null}

          {visibleNodes.map((node) => {
            const displayName = node.path ? node.label : ungroupedLabel;
            const hasChildren = node.children.length > 0;
            const isExpanded = hasChildren && expandedPaths.has(node.path);
            const isSelected = value === node.path;

            return (
              <div
                key={node.path || '::ungrouped'}
                className="fc-lib-deck-row"
                style={{ '--deck-depth': node.depth } as React.CSSProperties}
              >
                {hasChildren ? (
                  <DsButton
                    type="button"
                    variant="ghost"
                    size="sm"
                    iconOnly
                    data-testid={`fc-lib-deck-toggle-${node.path}`}
                    aria-expanded={isExpanded}
                    aria-label={t(isExpanded ? 'library.deck.collapse' : 'library.deck.expand', {
                      name: displayName,
                    })}
                    onClick={(event) => {
                      event.stopPropagation();
                      togglePath(node.path);
                    }}
                    className="fc-lib-deck-toggle"
                  >
                    {isExpanded ? (
                      <CaretDown size={13} aria-hidden="true" />
                    ) : (
                      <CaretRight size={13} aria-hidden="true" />
                    )}
                  </DsButton>
                ) : hasHierarchy ? (
                  <span className="fc-lib-deck-toggle-spacer" aria-hidden="true" />
                ) : null}
                <DsButton
                  type="button"
                  variant="ghost"
                  size="sm"
                  role="menuitem"
                  tabIndex={-1}
                  aria-checked={isSelected}
                  data-testid={
                    node.path ? `fc-lib-deck-option-${node.path}` : 'fc-lib-deck-option-ungrouped'
                  }
                  data-selected={isSelected ? 'true' : undefined}
                  onClick={() => handleSelect(node.path)}
                  onKeyDown={(event) => {
                    if (event.key === 'ArrowRight' && hasChildren && !isExpanded) {
                      event.preventDefault();
                      event.stopPropagation();
                      togglePath(node.path);
                    } else if (event.key === 'ArrowLeft' && hasChildren && isExpanded) {
                      event.preventDefault();
                      event.stopPropagation();
                      togglePath(node.path);
                    }
                  }}
                  className={cn(
                    'fc-lib-deck-item',
                    isSelected && 'fc-lib-deck-item-selected app-menu-item-checked',
                  )}
                >
                  <span className="min-w-0 flex-1 truncate text-left" title={node.path || displayName}>
                    {displayName}
                  </span>
                  <span className="fc-lib-deck-count font-mono tabular-nums">{node.all}</span>
                  <span className="fc-lib-deck-check" aria-hidden="true">
                    {isSelected ? <Check size={15} weight="bold" /> : null}
                  </span>
                </DsButton>
              </div>
            );
          })}

          {missingSelectedDeck ? (
            <div className="fc-lib-deck-row">
              {hasHierarchy ? <span className="fc-lib-deck-toggle-spacer" aria-hidden="true" /> : null}
              <DsButton
                type="button"
                variant="ghost"
                size="sm"
                role="menuitem"
                tabIndex={-1}
                aria-checked
                data-selected="true"
                onClick={() => handleSelect(value)}
                className="fc-lib-deck-item fc-lib-deck-item-selected app-menu-item-checked"
              >
                <span className="min-w-0 flex-1 truncate text-left" title={triggerLabel}>
                  {triggerLabel}
                </span>
                <span className="fc-lib-deck-check" aria-hidden="true">
                  <Check size={15} weight="bold" />
                </span>
              </DsButton>
            </div>
          ) : null}
        </div>
      </AppMenuContent>
    </AppMenu>
  );
};

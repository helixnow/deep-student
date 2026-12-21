/**
 * Crepe 桌面端浮动块操作菜单（Portal）与目标块高亮层
 *
 * 承载块菜单的动作元信息（Turn into / 块操作 / 页面布局）、图标与文案映射，
 * 以及挂载到 document.body 的浮动菜单与目标块浅底高亮覆盖层。
 */

import React from 'react';
import { createPortal } from 'react-dom';
import i18next from 'i18next';
import {
  TextT,
  TextHOne,
  TextHTwo,
  TextHThree,
  ListBullets,
  ListNumbers,
  CheckSquare,
  Quotes,
  Code,
  Info,
  CaretRight,
  Copy,
  Trash,
  LinkSimple,
  ArrowBendUpRight,
  Columns,
  type Icon,
} from '@phosphor-icons/react';
import { AppMenuSub, AppMenuSubContent, AppMenuSubLevelProvider, AppMenuSubTrigger } from '@/components/ui/app-menu/AppMenu';
import { canExecuteCrepeCommand, LAYOUT_COMMANDS, isLayoutCommand } from './commandRegistry';
import { layoutCommandLabel } from './commandMenus';
import { officialBlockMenuEntries, type BlockMenuContributionRow } from './blockMenuContributions';
import type { CrepeBlockTurnInto } from './blockMenuCommands';
import { currentCrepeBlockKind, findCrepeBlockMenuTypeaheadIndex } from './blockMenuState';
import type { BlockTarget } from './blockTarget';
import type { CrepeBlockActionsHost } from './types';

export type BlockMenuState = {
  target: BlockTarget;
  noteId: string | undefined;
  x: number;
  y: number;
  /** Screen coordinates when opened using the gutter. Keyboard and pointer
   * share geometry but only a pointer-opened root suppresses the focus ring. */
  grip?: { left: number; pointer: boolean };
  /** Merged official/community rows of this open; the target is fixed while the menu stays open. */
  rows?: readonly BlockMenuContributionRow[];
} | null;

export type BlockMenuHighlight = {
  alreadySelected?: boolean;
  pos: number;
  left: number;
  top: number;
  width: number;
  height: number;
};

export type BlockMenuAction =
  | CrepeBlockTurnInto
  | typeof LAYOUT_COMMANDS[number]
  | 'duplicate'
  | 'delete'
  | 'copy-block-link'
  | 'move-to-note';

export type BlockTransferState = {
  noteId: string;
  blockIds: string[];
  host: CrepeBlockActionsHost;
} | null;

/** turn-into 目标（渲染顺序即键盘导航顺序） */
export const BLOCK_MENU_TURN_INTO_ACTIONS: readonly CrepeBlockTurnInto[] = [
  'paragraph',
  'heading-1',
  'heading-2',
  'heading-3',
  'bullet-list',
  'ordered-list',
  'task-list',
  'quote',
  'code-block',
  'callout',
  'toggle',
];

export const BLOCK_MENU_ICONS: Partial<Record<BlockMenuAction, Icon>> = {
  paragraph: TextT,
  'heading-1': TextHOne,
  'heading-2': TextHTwo,
  'heading-3': TextHThree,
  'bullet-list': ListBullets,
  'ordered-list': ListNumbers,
  'task-list': CheckSquare,
  quote: Quotes,
  'code-block': Code,
  callout: Info,
  toggle: CaretRight,
  duplicate: Copy,
  delete: Trash,
  'copy-block-link': LinkSimple,
  'move-to-note': ArrowBendUpRight,
};

export function getBlockMenuActionLabel(action: BlockMenuAction): string {
  if (isLayoutCommand(action)) return layoutCommandLabel(action);
  switch (action) {
    case 'paragraph': return i18next.t('notes:blockMenu.paragraph', 'Text');
    case 'heading-1': return i18next.t('notes:blockMenu.heading1', 'Heading 1');
    case 'heading-2': return i18next.t('notes:blockMenu.heading2', 'Heading 2');
    case 'heading-3': return i18next.t('notes:blockMenu.heading3', 'Heading 3');
    case 'heading-4': return i18next.t('notes:blockMenu.heading4', 'Heading 4');
    case 'heading-5': return i18next.t('notes:blockMenu.heading5', 'Heading 5');
    case 'heading-6': return i18next.t('notes:blockMenu.heading6', 'Heading 6');
    case 'bullet-list': return i18next.t('notes:blockMenu.bulletList', 'Bulleted list');
    case 'ordered-list': return i18next.t('notes:blockMenu.orderedList', 'Numbered list');
    case 'task-list': return i18next.t('notes:slashMenu.listGroup.taskList', 'To-do list');
    case 'quote': return i18next.t('notes:blockMenu.quote', 'Quote');
    case 'code-block': return i18next.t('notes:slashMenu.advancedGroup.codeBlock', 'Code block');
    case 'callout': return i18next.t('notes:slashMenu.advancedGroup.callout', 'Callout');
    case 'toggle': return i18next.t('notes:toggle.slashLabel', 'Toggle list');
    case 'duplicate': return i18next.t('notes:blockMenu.duplicate', 'Duplicate');
    case 'delete': return i18next.t('notes:blockMenu.delete', 'Delete');
    case 'copy-block-link': return i18next.t('notes:blockMenu.copyBlockLink', '复制块链接');
    case 'move-to-note': return i18next.t('notes:blockMenu.moveToNote', '移动到其他笔记…');
  }
}

// RUST-FIX(RF-W18-block-menu-contributions): official segments and community rows share slot order.
export function desktopBlockEntries(
  view: BlockTarget['view'],
  target: BlockTarget,
  run: (action: BlockMenuAction) => void,
  blocked: (action: BlockMenuAction, target: BlockTarget) => string | undefined,
) {
  return officialBlockMenuEntries((segment) => {
    const actions = segment === 'insert'
      ? []
      : segment === 'turn-into'
        ? BLOCK_MENU_TURN_INTO_ACTIONS
        : segment === 'actions'
          ? (['duplicate', 'delete', 'copy-block-link', 'move-to-note'] as const)
          : LAYOUT_COMMANDS;
    return actions.map((action) => ({
      id: action,
      label: getBlockMenuActionLabel(action),
      disabled:
        Boolean(blocked(action, target))
        || (action !== 'copy-block-link'
          && action !== 'move-to-note'
          && !canExecuteCrepeCommand(view, action, { target })),
      run: () => run(action),
    }));
  });
}

export interface CrepeBlockMenuProps {
  blockMenu: BlockMenuState;
  blockMenuElRef: React.RefObject<HTMLDivElement | null>;
  blockMenuActive: number;
  blockMenuHighlights: readonly BlockMenuHighlight[];
  identityActionBlockedReason: (action: BlockMenuAction, target: BlockTarget) => string | undefined;
  onActiveIndexChange: (index: number) => void;
  onRunContributedRow: (item: BlockMenuContributionRow) => void;
}

// 只按官方槽位分段。社区命令沿用自己的顺序和回调，即使 id 与内置命令相同。
function groupDesktopBlockRows(rows: readonly BlockMenuContributionRow[]) {
  const groups: { id: string; items: BlockMenuContributionRow[] }[] = [];
  for (const item of rows) {
    const { entry } = item;
    const id = entry.origin === 'builtin' ? entry.id : '';
    const previous = groups.at(-1);
    if ((id === 'block:turn-into' || id === 'block:layout') && previous?.id === id) {
      previous.items.push(item);
    } else {
      groups.push({ id, items: [item] });
    }
  }
  return groups;
}

function handleSubmenuTypeahead(event: React.KeyboardEvent<HTMLDivElement>) {
  if (event.key.length !== 1 || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
  const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-block-command]:enabled'));
  const index = findCrepeBlockMenuTypeaheadIndex(
    buttons.map((button) => button.textContent ?? ''), event.key, buttons.indexOf(document.activeElement as HTMLButtonElement),
  );
  if (index === null) return;
  event.preventDefault();
  event.stopPropagation();
  buttons[index].focus();
}

/**
 * Portal 到 body：编辑器可能位于带 transform 的移动端滑动轨道内，
 * position:fixed 会相对轨道定位导致菜单错位（外点关闭仍按 .crepe-block-menu 类判定，不受影响）。
 */
export const CrepeBlockMenu: React.FC<CrepeBlockMenuProps> = ({
  blockMenu,
  blockMenuElRef,
  blockMenuActive,
  blockMenuHighlights,
  identityActionBlockedReason,
  onActiveIndexChange,
  onRunContributedRow,
}) => {
  if (!blockMenu) return null;
  const currentKind = currentCrepeBlockKind(blockMenu.target);
  const groups = groupDesktopBlockRows(blockMenu.rows ?? []);
  const renderAction = ({ entry, row }: BlockMenuContributionRow, rootIndex?: number) => {
    const action = row.id as BlockMenuAction;
    const builtin = entry.origin === 'builtin';
    const blockedReason = builtin ? identityActionBlockedReason(action, blockMenu.target) : undefined;
    const disabled = row.disabled || Boolean(blockedReason);
    const ActionIcon = BLOCK_MENU_ICONS[action] ?? Columns;
    const RowIcon = row.icon;
    const isActive = blockMenuActive === rootIndex;
    return (
      <button
        key={row.id}
        type="button"
        role="menuitem"
        tabIndex={isActive ? 0 : -1}
        data-active={isActive || undefined}
        aria-current={(builtin && currentKind === action) || undefined}
        data-block-command={builtin ? action : undefined}
        data-command={builtin ? undefined : row.id}
        data-destructive={(builtin ? action === 'delete' : row.destructive) || undefined}
        disabled={disabled}
        title={blockedReason}
        onMouseMove={(event) => {
          // 键盘滚动下方的静止指针不应改变待执行命令。
          if (disabled || isActive) return;
          if (rootIndex !== undefined) onActiveIndexChange(rootIndex);
          else event.currentTarget.focus({ preventScroll: true });
        }}
        onClick={() => {
          if (disabled) return;
          if (builtin) row.run(blockMenu.target.view);
          else onRunContributedRow({ entry, row });
        }}
      >
        {builtin ? <ActionIcon className="crepe-block-menu__icon" size={16} aria-hidden="true" /> : (
          <span className="crepe-block-menu__icon" aria-hidden="true">
            {RowIcon && <RowIcon size={16} />}
          </span>
        )}
        <span className="crepe-block-menu__text">{builtin ? getBlockMenuActionLabel(action) : row.label}</span>
      </button>
    );
  };

  return (
    <>
      {createPortal(
        <div
          ref={blockMenuElRef}
          data-pointer-opened={blockMenu.grip?.pointer || undefined}
          className="crepe-block-menu"
          role="menu"
          tabIndex={-1}
          aria-label={i18next.t('notes:blockMenu.label', 'Block actions')}
          style={{ left: blockMenu.x, top: blockMenu.y }}
        >
          <AppMenuSubLevelProvider hoverDelay={220}>
            {groups.map(({ id, items }, index) => {
              const { entry, row } = items[0];
              const layout = id === 'block:layout';
              const group = layout || id === 'block:turn-into';
              const title = layout
                ? i18next.t('notes:layout.label', 'Page layout')
                : i18next.t('notes:blockMenu.turnInto', 'Turn into');
              const Icon = layout ? Columns : BLOCK_MENU_ICONS[currentKind as BlockMenuAction] ?? TextT;
              const active = blockMenuActive === index;
              return (
                <React.Fragment key={`${entry.owner}:${entry.id}:${row.id}:${index}`}>
                  {(layout || row.id === 'duplicate' || entry.origin !== 'builtin') && (
                    <div className="crepe-block-menu__separator" role="separator" />
                  )}
                  {group ? (
                    <AppMenuSub>
                      <AppMenuSubTrigger
                        className="crepe-block-menu__group"
                        data-block-group={id}
                        data-active={active || undefined}
                        tabIndex={active ? 0 : -1}
                        icon={<Icon className="crepe-block-menu__icon" size={16} aria-hidden="true" />}
                        onFocus={() => { if (!active) onActiveIndexChange(index); }}
                        onMouseMove={() => { if (!active) onActiveIndexChange(index); }}
                      >
                        {title}
                      </AppMenuSubTrigger>
                      <AppMenuSubContent
                        className="crepe-block-menu"
                        aria-label={title}
                        backLabel={i18next.t('common:back', 'Back')}
                        onKeyDown={handleSubmenuTypeahead}
                      >
                        <div className="crepe-block-menu__label">{title}</div>
                        {items.map((item) => renderAction(item))}
                      </AppMenuSubContent>
                    </AppMenuSub>
                  ) : renderAction(items[0], index)}
                </React.Fragment>
              );
            })}
          </AppMenuSubLevelProvider>
        </div>,
        document.body,
      )}
      {createPortal(
        <div aria-hidden="true" data-block-menu-range="true" style={{ pointerEvents: 'none' }}>
          {blockMenuHighlights.map((rect) => (
            <div
              key={rect.pos}
              data-block-menu-target-pos={rect.pos}
              style={{
                position: 'fixed',
                pointerEvents: 'none',
                zIndex: 'calc(var(--z-popover, 1200) - 1)',
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                background: rect.alreadySelected ? 'transparent' : 'var(--ds-selection-wash, hsl(var(--primary) / 10%))',
                borderRadius: 4,
              }}
            />
          ))}
        </div>,
        document.body,
      )}
    </>
  );
};

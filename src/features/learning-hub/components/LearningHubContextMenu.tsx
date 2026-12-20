/** 学习资源管理器 - 统一右键菜单组件。条目由 resource.contextMenu 提供。 */
import React, { useCallback, useEffect, useState } from 'react';
import { FinderContextMenuSurface } from './FinderContextMenuSurface';
import { useTranslation } from 'react-i18next';
import {
  FolderPlus, FileText, ArrowClockwise, Pencil, Trash, ArrowSquareOut, Chat, FolderOpen,
  Copy, Clipboard, ArrowCounterClockwise, Warning, Star, StarHalf, CheckCircle, Cards,
} from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { useShallow } from 'zustand/react/shallow';
import { useDesktopStore } from '../stores/desktopStore';
import { useOptionalSlot } from '@/ui-kernel/react';
import type { ContentMenuContext, ContentMenuContribution } from '@/ui-kernel/contracts/content';
import { menuTargetContext } from '@/ui-plugins/official/content/menu';
import { CommunityContentBoundary } from '@/ui-plugins/official/content/CommunityContentBoundary';
import { officialMenuEntries } from '@/ui-plugins/official/content/entries';
import type { LearningHubContextMenuProps } from './LearningHubContextMenu.types';

export type { ContextMenuTarget, LearningHubContextMenuProps } from './LearningHubContextMenu.types';

interface MenuItemProps {
  icon?: React.ReactNode;
  disabled?: boolean;
  danger?: boolean;
  onClick?: () => void;
  children: React.ReactNode;
}

const MenuItem: React.FC<MenuItemProps> = ({ icon, disabled, danger, onClick, children }) => (
  <button
    type="button"
    role="menuitem"
    className={cn('wb-desk-menu-item', danger && 'wb-desk-menu-item--danger')}
    disabled={disabled}
    onClick={onClick}
  >
    <span className="wb-desk-menu-item-icon" aria-hidden="true" data-empty={icon ? undefined : 'true'}>{icon}</span>
    <span className="wb-desk-menu-item-label">{children}</span>
  </button>
);
const MenuSeparator: React.FC = () => <div className="wb-desk-menu-sep" role="separator" />;
const MENU_EXIT_MS = 180;
const menuIcons = { FolderPlus, FileText, ArrowClockwise, Pencil, Trash, ArrowSquareOut, Chat, FolderOpen,
  Copy, Clipboard, ArrowCounterClockwise, Warning, Star, StarHalf, CheckCircle, Cards };

function ContributedMenuRow({ item, context, t }: {
  item: ContentMenuContribution;
  context: ContentMenuContext;
  t: ReturnType<typeof useTranslation>['t'];
}) {
  if (!item.visible(context)) return null;
  if (item.separator) return <MenuSeparator />;
  const iconName = typeof item.icon === 'function' ? item.icon(context) : item.icon;
  const Icon = iconName ? menuIcons[iconName] : undefined;
  const labelKey = typeof item.labelKey === 'function' ? item.labelKey(context) : item.labelKey!;
  const iconClassName = item.iconClassName?.(context);
  return (
    <MenuItem
      icon={Icon ? <Icon size={15} weight="duotone" className={iconClassName} /> : undefined}
      disabled={item.disabled?.(context)}
      danger={item.danger}
      onClick={() => item.run?.(context)}
    >
      {t(labelKey, item.labelParams?.(context) ?? {})}
    </MenuItem>
  );
}

export const LearningHubContextMenu: React.FC<LearningHubContextMenuProps> = (props) => {
  const { open, onOpenChange, position, target, isTrashView = false, canCreate = true,
    canDelete = true, canMove = true, canAddToChat = true, pasteCount = 0 } = props;
  const { t } = useTranslation('learningHub');
  const entries = useOptionalSlot<ContentMenuContribution>('resource.contextMenu') ?? officialMenuEntries;
  const [retained, setRetained] = useState(open);
  useEffect(() => {
    if (open) {
      setRetained(true);
      return;
    }
    if (!retained) return;
    const timer = window.setTimeout(() => setRetained(false), MENU_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, retained]);
  const closeMenu = useCallback(() => { onOpenChange(false); }, [onOpenChange]);
  const { addResourceShortcut, addFolderShortcut, hasResourceShortcut, hasFolderShortcut } = useDesktopStore(
    useShallow((state) => ({
      addResourceShortcut: state.addResourceShortcut,
      addFolderShortcut: state.addFolderShortcut,
      hasResourceShortcut: state.hasResourceShortcut,
      hasFolderShortcut: state.hasFolderShortcut,
    }))
  );
  if (!open && !retained) return null;

  const targetContext = menuTargetContext(target, isTrashView);
  const { resourceItem, isFolder } = targetContext;
  const context: ContentMenuContext = {
    ...props, isTrashView, canCreate, canDelete, canMove, canAddToChat, pasteCount,
    ...targetContext, closeMenu, addResourceShortcut, addFolderShortcut,
    isAddedToDesktop: targetContext.scope === 'resource'
      ? isFolder ? hasFolderShortcut(resourceItem?.id || '') : hasResourceShortcut(resourceItem?.id || '')
      : false,
  };
  const targetTitle = target.type === 'folder' ? target.folder.folder.title : target.type === 'resource' ? target.resource.title : null;
  const rawTargetMeta =
    target.type === 'resource'
      ? (target.resource as unknown as { metadata?: { isMounted?: boolean; mountId?: string } }).metadata
      : target.type === 'folder'
        ? ((target.folder as unknown as { metadata?: { isMounted?: boolean; mountId?: string } }).metadata ??
           (target.folder.folder as unknown as { metadata?: { isMounted?: boolean; mountId?: string } }).metadata)
        : undefined;
  const resolvedMountId =
    props.activeMountId ??
    (rawTargetMeta?.isMounted && typeof rawTargetMeta.mountId === 'string'
      ? rawTargetMeta.mountId
      : null);
  const canShowSpaceMountRow =
    !isTrashView &&
    (target.type === 'resource' || target.type === 'folder') &&
    typeof props.onMountToSpace === 'function';

  return (
    <FinderContextMenuSurface
      position={position}
      onClose={closeMenu}
      closing={!open}
      title={targetTitle}
      className="wb-desk-menu-sparse-icons"
    >
      {entries.map(entry => entry.origin === 'builtin' ? (
        <ContributedMenuRow key={`${entry.owner}:${entry.id}`} item={entry.value} context={context} t={t} />
      ) : (
        <CommunityContentBoundary key={`${entry.owner}:${entry.id}`}>
          <ContributedMenuRow item={entry.value} context={context} t={t} />
        </CommunityContentBoundary>
      ))}
      {canShowSpaceMountRow ? (
        <>
          <div className="my-1 border-t border-border/35" role="separator" />
          <MenuItem
            icon={<FolderPlus size={15} weight="duotone" />}
            onClick={() => {
              closeMenu();
              props.onMountToSpace?.(target);
            }}
          >
            {t('spaceMount.menuMountToSpace')}
          </MenuItem>
          {resolvedMountId && props.onUnmountFromCurrentFolder ? (
            <MenuItem
              icon={<ArrowCounterClockwise size={15} weight="duotone" />}
              onClick={() => {
                closeMenu();
                props.onUnmountFromCurrentFolder?.(resolvedMountId);
              }}
            >
              {t('spaceMount.menuUnmountFromSpace')}
            </MenuItem>
          ) : null}
        </>
      ) : null}
    </FinderContextMenuSurface>
  );
};

export default LearningHubContextMenu;

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  DndContext,
  DragOverlay,
  MeasuringStrategy,
  closestCenter,
  defaultDropAnimationSideEffects,
  useDroppable,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
  type DropAnimation,
  type Modifier,
  type UniqueIdentifier,
} from '@dnd-kit/core';
import {
  SortableContext,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { useVirtualizer } from '@tanstack/react-virtual';
import { FileText, FolderSimple, TreeStructure } from '@phosphor-icons/react';
import { useTranslation } from 'react-i18next';
import { ScrollArea } from '@/components/ui/scroll-area';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import { isMobilePlatform } from '@/utils/platform';
import { useTouchFriendlyDndSensors, SHELL_SAFE_AUTO_SCROLL } from '@/hooks/useTouchFriendlyDndSensors';
import { cn } from '@/utils/cn';
import { calculateDropPosition, isInvalidFolderDrop } from './dropPosition';
import { animateTreeRowsExit, collectVisibleSubtreeRowIds } from './collapseMotion';
import {
  collectDescendantIds,
  excludeNestedIds,
  flattenVisibleTree,
  indexParentFolderIds,
  indexTreeItemsById,
  isFolderItem,
  toExpandedSet,
} from './flatten';
import {
  resolveRangeSelection,
  resolveTreeKeyboardNav,
  resolveTypeaheadTarget,
} from './keyboard';
import { TreeContextMenu } from './TreeContextMenu';
import { TreeRow } from './TreeRow';
import {
  AUTO_EXPAND_DELAY_MS,
  BASE_INDENT_PX,
  DROP_INDICATOR_SIDE_GAP_PX,
  LEVEL_INDENT_PX,
  NOTES_WORKSPACE_TREE_ROOT_ID,
  ROW_HEIGHT_PX,
  TYPEAHEAD_TTL_MS,
  type ContextMenuState,
  type NotesWorkspaceDropPosition,
  type NotesWorkspaceTreeItem,
  type NotesWorkspaceTreeProps,
} from './types';
import './NotesWorkspaceTree.css';

const EMPTY_SORTABLE_IDS: string[] = [];

const dropAnimationConfig: DropAnimation = {
  sideEffects: defaultDropAnimationSideEffects({
    styles: { active: { opacity: '0.5' } },
  }),
};

const restrictToVerticalAxis: Modifier = ({ transform }) => {
  if (!transform) return transform;
  return { ...transform, x: 0 };
};

// Half of .nwt-caret (14px) so each indent guide aligns to its ancestor folder's caret center.
const CARET_CENTER_OFFSET_PX = 7;
// Matches `.nwt-tree { padding: 1px 6px 12px; }` left inset so drop indicator aligns with row content.
const TREE_HORIZONTAL_PADDING_PX = 6;

function renderIndentGuides(depth: number, showRoot: boolean) {
  const startLevel = showRoot ? 1 : 0;
  if (depth <= startLevel) return null;
  return Array.from({ length: depth - startLevel }, (_, index) => {
    const level = startLevel + index;
    return (
      <span
        key={level}
        className="nwt-indent-guide"
        aria-hidden="true"
        style={{ left: `${BASE_INDENT_PX + level * LEVEL_INDENT_PX + CARET_CENTER_OFFSET_PX - 0.5}px` }}
      />
    );
  });
}

function collectExpandableFolderIds(
  items: readonly NotesWorkspaceTreeItem[],
): string[] {
  const ids: string[] = [];
  const visit = (nodes: readonly NotesWorkspaceTreeItem[]) => {
    for (const node of nodes) {
      if (isFolderItem(node) && node.children?.length) {
        ids.push(node.id);
        visit(node.children);
      }
    }
  };
  visit(items);
  return ids;
}

export function NotesWorkspaceTree({
  items,
  expandedIds,
  selectedId,
  selectedIds: controlledSelectedIds,
  activeId = null,
  renamingId = null,
  showRoot = true,
  rootLabel,
  disableDrag = false,
  allowSiblingReorder = true,
  className,
  'aria-label': ariaLabel,
  'aria-busy': ariaBusy,
  onToggleExpand,
  onToggleExpandMany,
  onSelect,
  onSelectionChange,
  onOpen,
  onMove,
  onMoveMany,
  onRename,
  onDelete,
  onDeleteMany,
  onRenameStart,
  onRenameEnd,
  getMenuItems,
  onContextMenuOpen,
  onExpand,
}: NotesWorkspaceTreeProps) {
  const { t } = useTranslation('workbench');
  const sensors = useTouchFriendlyDndSensors();
  const touchPrimary = useMediaQuery('(pointer: coarse)') || isMobilePlatform();
  const treeRef = useRef<HTMLDivElement | null>(null);
  const dropIndicatorRef = useRef<HTMLDivElement | null>(null);
  const autoExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const autoExpandCandidateRef = useRef<string | null>(null);
  const dropPositionRef = useRef<NotesWorkspaceDropPosition>('inside');
  const dropInvalidRef = useRef(false);
  const effectiveDropTargetRef = useRef<string | null>(null);
  const draggedIdsRef = useRef<string[]>([]);
  const draggedDescendantsRef = useRef<ReadonlySet<string>>(new Set());
  const selectionAnchorRef = useRef<string | null>(selectedId);
  const lastLeadRef = useRef<string | null>(selectedId);
  const pendingScrollIdRef = useRef<string | null>(null);
  const typeaheadBufferRef = useRef('');
  const typeaheadDeadlineRef = useRef(0);

  const [activeDragId, setActiveDragId] = useState<UniqueIdentifier | null>(null);
  const [draggedIds, setDraggedIds] = useState<string[]>([]);
  const [overId, setOverId] = useState<UniqueIdentifier | null>(null);
  const [dropPosition, setDropPosition] = useState<NotesWorkspaceDropPosition>('inside');
  const [dropInvalid, setDropInvalid] = useState(false);
  const [internalRenamingId, setInternalRenamingId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [internalSelectedIds, setInternalSelectedIds] = useState<ReadonlySet<string> | null>(null);

  const itemsById = useMemo(() => indexTreeItemsById(items), [items]);
  const parentById = useMemo(() => indexParentFolderIds(items), [items]);

  const expandedSet = useMemo(() => toExpandedSet(expandedIds), [expandedIds]);
  const expandedRef = useRef(expandedSet);
  expandedRef.current = expandedSet;

  const rows = useMemo(
    () => flattenVisibleTree(items, expandedSet),
    [items, expandedSet],
  );
  const visibleIds = useMemo(() => rows.map((row) => row.id), [rows]);
  const rowsById = useMemo(() => new Map(rows.map((row) => [row.id, row])), [rows]);
  const rowIndexById = useMemo(() => new Map(rows.map((row, idx) => [row.id, idx])), [rows]);
  // 长树虚拟化：仅挂载视口行，压低笔记窗常驻 DOM（拖窗每帧税 ∝ 节点数）
  const TREE_VIRTUALIZE_THRESHOLD = 40;
  const shouldVirtualizeTree = rows.length > TREE_VIRTUALIZE_THRESHOLD;
  const [treeScrollMargin, setTreeScrollMargin] = useState(0);
  const virtualRowsHostRef = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!shouldVirtualizeTree) return;
    const host = virtualRowsHostRef.current;
    const scrollEl = treeRef.current;
    if (!host || !scrollEl) return;
    setTreeScrollMargin(
      host.getBoundingClientRect().top
        - scrollEl.getBoundingClientRect().top
        + scrollEl.scrollTop,
    );
  }, [shouldVirtualizeTree, showRoot, rows.length]);
  const treeVirtualizer = useVirtualizer({
    count: shouldVirtualizeTree ? rows.length : 0,
    getScrollElement: () => treeRef.current,
    getItemKey: (index) => rows[index]?.id ?? index,
    estimateSize: () => touchPrimary ? 44 : ROW_HEIGHT_PX,
    overscan: 8,
    scrollMargin: treeScrollMargin,
  });

  const effectiveRenamingId = renamingId ?? internalRenamingId;

  // Effective multi-selection: controlled prop wins; otherwise the internal
  // set once a multi interaction happened; otherwise mirror `selectedId`.
  const selectionSet = useMemo<ReadonlySet<string>>(() => {
    if (controlledSelectedIds) return toExpandedSet(controlledSelectedIds);
    if (internalSelectedIds) return internalSelectedIds;
    return selectedId ? new Set([selectedId]) : new Set();
  }, [controlledSelectedIds, internalSelectedIds, selectedId]);
  const selectionRef = useRef(selectionSet);
  selectionRef.current = selectionSet;

  // Host-driven selectedId changes (not echoes of our own onSelect calls)
  // collapse the internal multi-selection back to the single row and scroll
  // the newly selected row into view once present.
  useEffect(() => {
    if (selectedId === lastLeadRef.current) return;
    lastLeadRef.current = selectedId;
    selectionAnchorRef.current = selectedId;
    setInternalSelectedIds(null);
    setFocusedId(selectedId);
    pendingScrollIdRef.current = selectedId;
  }, [selectedId]);

  useEffect(() => {
    const targetId = pendingScrollIdRef.current;
    if (!targetId || targetId !== selectedId) return;
    const rowIndex = rowIndexById.get(targetId) ?? -1;
    if (rowIndex < 0) return;
    const frame = window.requestAnimationFrame(() => {
      if (pendingScrollIdRef.current === targetId) {
        pendingScrollIdRef.current = null;
      }
      if (shouldVirtualizeTree) {
        treeVirtualizer.scrollToIndex(rowIndex, { align: 'auto' });
      } else {
        const escaped = typeof globalThis.CSS?.escape === 'function'
          ? globalThis.CSS.escape(targetId)
          : targetId.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        treeRef.current
          ?.querySelector<HTMLElement>(`[data-nwt-id="${escaped}"]`)
          ?.scrollIntoView?.({ block: 'nearest' });
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [rowIndexById, selectedId, shouldVirtualizeTree, treeVirtualizer]);

  const applySelection = useCallback((ids: readonly string[], anchor: string | null) => {
    selectionAnchorRef.current = anchor;
    setInternalSelectedIds(new Set(ids));
    onSelectionChange?.([...ids]);
  }, [onSelectionChange]);

  const notifyLead = useCallback((id: string | null) => {
    lastLeadRef.current = id;
    onSelect(id);
  }, [onSelect]);

  const handleRowSelect = useCallback((id: string) => {
    applySelection([id], id);
    setFocusedId(id);
    notifyLead(id);
  }, [applySelection, notifyLead]);

  const cancelAutoExpand = useCallback(() => {
    if (autoExpandTimerRef.current) {
      clearTimeout(autoExpandTimerRef.current);
      autoExpandTimerRef.current = null;
    }
    autoExpandCandidateRef.current = null;
  }, []);

  useEffect(() => cancelAutoExpand, [cancelAutoExpand]);

  const expandFolder = useCallback((id: string) => {
    if (expandedRef.current.has(id)) return;
    if (onExpand) onExpand(id);
    else onToggleExpand(id);
  }, [onExpand, onToggleExpand]);

  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  /**
   * 折叠动画版 toggle：折叠展开中的文件夹时，先对其可见后代行播
   * 高度收拢退场（WAAPI，见 collapseMotion.ts），动画结束再提交给宿主；
   * 展开路径立即提交，行入场沿用 CSS 的 nwt-row-reveal 淡入。
   * 批量展开/折叠（toggleExpandAll）不走此路径——嵌套子树会重复动画。
   */
  const toggleExpandAnimated = useCallback((id: string) => {
    if (expandedRef.current.has(id)) {
      const item = itemsById.get(id);
      if (item && isFolderItem(item)) {
        animateTreeRowsExit(
          treeRef.current,
          collectVisibleSubtreeRowIds(rowsRef.current, id),
          () => onToggleExpand(id),
        );
        return;
      }
    }
    onToggleExpand(id);
  }, [itemsById, onToggleExpand]);

  const scheduleAutoExpand = useCallback((targetId: string) => {
    if (expandedRef.current.has(targetId)) {
      cancelAutoExpand();
      return;
    }
    if (autoExpandCandidateRef.current === targetId) return;
    if (autoExpandTimerRef.current) clearTimeout(autoExpandTimerRef.current);
    autoExpandCandidateRef.current = targetId;
    autoExpandTimerRef.current = setTimeout(() => {
      autoExpandTimerRef.current = null;
      autoExpandCandidateRef.current = null;
      if (!expandedRef.current.has(targetId)) {
        expandFolder(targetId);
      }
    }, AUTO_EXPAND_DELAY_MS);
  }, [cancelAutoExpand, expandFolder]);

  const hideDropIndicator = useCallback(() => {
    const indicator = dropIndicatorRef.current;
    if (!indicator) return;
    indicator.style.display = 'none';
    indicator.dataset.invalid = 'false';
  }, []);

  const updateDropIndicator = useCallback((
    overRect: { top: number; height: number } | null | undefined,
    position: NotesWorkspaceDropPosition,
    targetId: string,
    depth: number,
    invalid: boolean,
  ) => {
    const indicator = dropIndicatorRef.current;
    const tree = treeRef.current;
    if (!indicator || !tree || !overRect) {
      hideDropIndicator();
      return;
    }
    if (position === 'inside') {
      hideDropIndicator();
      return;
    }
    const containerTop = tree.getBoundingClientRect().top;
    indicator.style.display = 'block';
    indicator.style.top = position === 'before'
      ? `${overRect.top - containerTop + tree.scrollTop}px`
      : `${overRect.top + overRect.height - containerTop + tree.scrollTop}px`;
    const indentLeft = Math.max(
      TREE_HORIZONTAL_PADDING_PX + BASE_INDENT_PX + depth * LEVEL_INDENT_PX,
      DROP_INDICATOR_SIDE_GAP_PX,
    );
    indicator.style.left = `${indentLeft}px`;
    indicator.style.right = `${DROP_INDICATOR_SIDE_GAP_PX}px`;
    indicator.dataset.targetId = targetId;
    indicator.dataset.invalid = invalid ? 'true' : 'false';
  }, [hideDropIndicator]);

  const resolvePointerY = (event: DragOverEvent): number => {
    const activeRect = event.active.rect.current;
    const translated = (activeRect as { translated?: { top?: number; height?: number } } | null)?.translated
      ?? (activeRect as { top?: number; height?: number } | null);
    const top = translated?.top ?? 0;
    const height = translated?.height ?? 0;
    return top + height / 2;
  };

  const handleDragStart = (event: DragStartEvent) => {
    if (disableDrag) return;
    const dragId = String(event.active.id);
    setActiveDragId(event.active.id);
    setOverId(null);
    setDropPosition('inside');
    dropPositionRef.current = 'inside';
    setDropInvalid(false);
    dropInvalidRef.current = false;
    effectiveDropTargetRef.current = null;
    hideDropIndicator();
    cancelAutoExpand();

    const selection = selectionRef.current;
    let dragged: string[];
    if (selection.has(dragId) && selection.size > 1) {
      dragged = excludeNestedIds(items, selection);
    } else {
      dragged = [dragId];
      applySelection([dragId], dragId);
      notifyLead(dragId);
    }
    draggedIdsRef.current = dragged;
    setDraggedIds(dragged);

    const descendants = new Set<string>();
    for (const id of dragged) {
      const item = itemsById.get(id);
      if (item && isFolderItem(item)) {
        for (const childId of collectDescendantIds(items, id, itemsById)) {
          descendants.add(childId);
        }
      }
    }
    draggedDescendantsRef.current = descendants;
  };

  const isInvalidDropTarget = useCallback((
    targetId: string,
    position: NotesWorkspaceDropPosition,
  ): boolean => {
    if (targetId === NOTES_WORKSPACE_TREE_ROOT_ID) return false;
    const dragged = draggedIdsRef.current;
    if (dragged.includes(targetId)) return true;
    if (dragged.length === 1) {
      const dragItem = itemsById.get(dragged[0]);
      if (dragItem && isFolderItem(dragItem)) {
        return isInvalidFolderDrop(
          dragged[0],
          targetId,
          position,
          draggedDescendantsRef.current,
        );
      }
      return false;
    }
    return draggedDescendantsRef.current.has(targetId);
  }, [itemsById]);

  const handleDragOver = (event: DragOverEvent) => {
    const { over } = event;
    if (!over) {
      setOverId(null);
      setDropPosition('inside');
      dropPositionRef.current = 'inside';
      setDropInvalid(false);
      dropInvalidRef.current = false;
      effectiveDropTargetRef.current = null;
      cancelAutoExpand();
      hideDropIndicator();
      return;
    }

    const rawTargetId = String(over.id);

    if (!allowSiblingReorder) {
      const rawTargetItem = rawTargetId === NOTES_WORKSPACE_TREE_ROOT_ID
        ? null
        : itemsById.get(rawTargetId) ?? null;
      if (rawTargetId !== NOTES_WORKSPACE_TREE_ROOT_ID && !rawTargetItem) return;

      const resolvedTargetId = rawTargetId === NOTES_WORKSPACE_TREE_ROOT_ID
        ? NOTES_WORKSPACE_TREE_ROOT_ID
        : rawTargetItem && isFolderItem(rawTargetItem)
          ? rawTargetId
          : (parentById.get(rawTargetId) ?? NOTES_WORKSPACE_TREE_ROOT_ID);
      const destinationFolderId = resolvedTargetId === NOTES_WORKSPACE_TREE_ROOT_ID
        ? null
        : resolvedTargetId;
      const sameFolderNoOp = draggedIdsRef.current.length > 0
        && draggedIdsRef.current.every((id) => (parentById.get(id) ?? null) === destinationFolderId);

      if (sameFolderNoOp) {
        setOverId(null);
        setDropPosition('inside');
        dropPositionRef.current = 'inside';
        setDropInvalid(false);
        dropInvalidRef.current = false;
        effectiveDropTargetRef.current = null;
        cancelAutoExpand();
        hideDropIndicator();
        return;
      }

      effectiveDropTargetRef.current = resolvedTargetId;
      setOverId(resolvedTargetId);
      setDropPosition('inside');
      dropPositionRef.current = 'inside';
      const invalid = isInvalidDropTarget(resolvedTargetId, 'inside');
      setDropInvalid(invalid);
      dropInvalidRef.current = invalid;
      hideDropIndicator();

      if (resolvedTargetId !== NOTES_WORKSPACE_TREE_ROOT_ID && !invalid) {
        scheduleAutoExpand(resolvedTargetId);
      } else {
        cancelAutoExpand();
      }
      return;
    }

    effectiveDropTargetRef.current = rawTargetId;
    setOverId(over.id);

    if (rawTargetId === NOTES_WORKSPACE_TREE_ROOT_ID) {
      setDropPosition('inside');
      dropPositionRef.current = 'inside';
      setDropInvalid(false);
      dropInvalidRef.current = false;
      cancelAutoExpand();
      hideDropIndicator();
      return;
    }

    const targetItem = itemsById.get(rawTargetId);
    if (!targetItem) return;

    const isFolder = isFolderItem(targetItem);
    const position = calculateDropPosition({
      isFolder,
      isExpanded: expandedSet.has(rawTargetId),
      hasChildren: Boolean(targetItem.children?.length),
      overTop: over.rect.top,
      overHeight: over.rect.height,
      pointerY: resolvePointerY(event),
    });
    setDropPosition(position);
    dropPositionRef.current = position;

    const invalid = isInvalidDropTarget(rawTargetId, position);
    setDropInvalid(invalid);
    dropInvalidRef.current = invalid;

    if (isFolder && position === 'inside' && !invalid) {
      scheduleAutoExpand(rawTargetId);
    } else {
      cancelAutoExpand();
    }

    const row = rowsById.get(rawTargetId);
    const indicatorDepth = row ? (showRoot ? row.depth + 1 : row.depth) : 0;
    updateDropIndicator(over.rect, position, rawTargetId, indicatorDepth, invalid);
  };

  const resetDragState = () => {
    setActiveDragId(null);
    setDraggedIds([]);
    setOverId(null);
    setDropPosition('inside');
    dropPositionRef.current = 'inside';
    setDropInvalid(false);
    effectiveDropTargetRef.current = null;
    cancelAutoExpand();
    hideDropIndicator();
    draggedIdsRef.current = [];
    draggedDescendantsRef.current = new Set();
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    const position = allowSiblingReorder ? dropPositionRef.current : 'inside';
    const targetId = allowSiblingReorder
      ? (over ? String(over.id) : null)
      : effectiveDropTargetRef.current;
    const invalid = dropInvalidRef.current
      || (targetId !== null && isInvalidDropTarget(targetId, position));
    const dragged = draggedIdsRef.current.length
      ? [...draggedIdsRef.current]
      : [String(active.id)];
    resetDragState();
    dropInvalidRef.current = false;

    if (targetId === null || invalid) return;
    if (dragged.includes(targetId)) return;

    if (onMoveMany) {
      onMoveMany(dragged, targetId, position);
      return;
    }
    // `after` inserts each id right after the target, so iterate in reverse
    // to keep the original visual order in the destination.
    const ordered = position === 'after' ? [...dragged].reverse() : dragged;
    for (const dragId of ordered) {
      onMove(dragId, targetId, position);
    }
  };

  const handleDragCancel = () => {
    resetDragState();
    dropInvalidRef.current = false;
  };

  const beginRename = useCallback((id: string) => {
    const item = itemsById.get(id);
    if (!item || item.canRename === false) return;
    if (onRenameStart) onRenameStart(id);
    else setInternalRenamingId(id);
  }, [itemsById, onRenameStart]);

  const endRename = useCallback(() => {
    if (onRenameEnd) onRenameEnd();
    setInternalRenamingId(null);
  }, [onRenameEnd]);

  const commitRename = useCallback((id: string, name: string) => {
    onRename(id, name);
    endRename();
  }, [endRename, onRename]);

  const focusRowDom = useCallback((id: string) => {
    requestAnimationFrame(() => {
      const el = treeRef.current?.querySelector<HTMLElement>(`[data-nwt-id="${id}"]`);
      el?.focus();
    });
  }, []);

  const resolveContextSelectedItems = useCallback((
    targetItem: NotesWorkspaceTreeItem,
    selection: ReadonlySet<string>,
  ): NotesWorkspaceTreeItem[] => {
    if (selection.has(targetItem.id) && selection.size > 1) {
      return visibleIds
        .filter((id) => selection.has(id))
        .map((id) => itemsById.get(id))
        .filter((entry): entry is NotesWorkspaceTreeItem => Boolean(entry));
    }
    return [targetItem];
  }, [itemsById, visibleIds]);

  const openMenu = useCallback((
    item: NotesWorkspaceTreeItem,
    event: { clientX: number; clientY: number; preventDefault?: () => void },
  ) => {
    event.preventDefault?.();
    const currentSelection = selectionRef.current;
    if (!(currentSelection.has(item.id) && currentSelection.size > 1)) {
      if (!currentSelection.has(item.id) || currentSelection.size !== 1) {
        applySelection([item.id], item.id);
        setFocusedId(item.id);
        notifyLead(item.id);
      }
    }
    const selectedItems = resolveContextSelectedItems(item, selectionRef.current);
    onContextMenuOpen?.(item, event);
    if (!getMenuItems) return;
    const menuItems = getMenuItems(item, {
      beginRename: () => beginRename(item.id),
      selectedItems,
    });
    if (!menuItems.length) return;
    // 视口限制交给 TreeContextMenu 按实测尺寸处理（此处原先按固定 160px 估高，菜单项一多下半截就被裁掉）
    setContextMenu({ item, x: event.clientX, y: event.clientY });
  }, [applySelection, beginRename, getMenuItems, notifyLead, onContextMenuOpen, resolveContextSelectedItems]);

  const restoreFocusAfterMenu = useCallback((id: string) => {
    requestAnimationFrame(() => {
      // 只在焦点随菜单卸载落回 body 时还给树节点。菜单动作已把焦点交给别处（如「新建文件夹」的
      // 行内输入框）时不抢：抢回会触发对方 onBlur，空输入框随即被当作取消关掉。
      const active = document.activeElement;
      if (active && active !== document.body) return;
      treeRef.current?.querySelector<HTMLElement>(`[data-nwt-id="${id}"]`)?.focus();
    });
  }, []);

  const closeMenu = useCallback(() => {
    setContextMenu((current) => {
      if (current) restoreFocusAfterMenu(current.item.id);
      return null;
    });
  }, [restoreFocusAfterMenu]);

  const focusRow = useCallback((id: string) => {
    const lead = id === NOTES_WORKSPACE_TREE_ROOT_ID ? null : id;
    applySelection(lead ? [lead] : [], lead);
    setFocusedId(lead);
    notifyLead(lead);
    focusRowDom(id);
  }, [applySelection, focusRowDom, notifyLead]);

  const handleRowClick = useCallback((
    item: NotesWorkspaceTreeItem,
    event: React.MouseEvent,
  ) => {
    if (event.shiftKey) {
      const anchor = selectionAnchorRef.current ?? selectedId ?? item.id;
      const range = resolveRangeSelection(rows, anchor, item.id);
      applySelection(range, anchor);
      setFocusedId(item.id);
      notifyLead(item.id);
      return;
    }
    if (event.metaKey || event.ctrlKey) {
      const next = new Set(selectionRef.current);
      if (next.has(item.id)) next.delete(item.id);
      else next.add(item.id);
      const ordered = visibleIds.filter((id) => next.has(id));
      applySelection(ordered, item.id);
      setFocusedId(item.id);
      if (next.has(item.id)) notifyLead(item.id);
      return;
    }
    applySelection([item.id], item.id);
    setFocusedId(item.id);
    notifyLead(item.id);
    if (isFolderItem(item)) toggleExpandAnimated(item.id);
    else onOpen(item.id);
  }, [applySelection, notifyLead, onOpen, toggleExpandAnimated, rows, selectedId, visibleIds]);

  const handleRootSelect = useCallback(() => {
    applySelection([], null);
    setFocusedId(null);
    notifyLead(null);
  }, [applySelection, notifyLead]);

  const deleteSelection = useCallback((currentId: string) => {
    if (!onDelete && !onDeleteMany) return false;
    const selection = selectionRef.current;
    const batchIds = selection.has(currentId) && selection.size > 1
      ? visibleIds.filter((id) => selection.has(id))
      : [currentId];
    const batchItems = batchIds
      .map((id) => itemsById.get(id) ?? null)
      .filter((item): item is NotesWorkspaceTreeItem => item !== null);
    if (!batchItems.length) return false;
    if (batchItems.length > 1 && onDeleteMany) {
      onDeleteMany(batchItems);
      return true;
    }
    if (!onDelete) {
      onDeleteMany?.(batchItems);
      return true;
    }
    for (const item of batchItems) {
      onDelete(item);
    }
    return true;
  }, [itemsById, onDelete, onDeleteMany, visibleIds]);

  const extendSelectionTo = useCallback((currentId: string, targetIndex: number) => {
    const clamped = Math.max(0, Math.min(visibleIds.length - 1, targetIndex));
    const targetId = visibleIds[clamped];
    if (!targetId) return;
    const anchor = selectionAnchorRef.current
      ?? (currentId !== NOTES_WORKSPACE_TREE_ROOT_ID ? currentId : targetId);
    const range = resolveRangeSelection(rows, anchor, targetId);
    applySelection(range, anchor);
    setFocusedId(targetId);
    notifyLead(targetId);
    focusRowDom(targetId);
  }, [applySelection, focusRowDom, notifyLead, rows, visibleIds]);

  const toggleExpandAll = useCallback(() => {
    const folderIds = collectExpandableFolderIds(items);
    if (!folderIds.length) return;
    const collapsed = folderIds.filter((id) => !expandedRef.current.has(id));
    const shouldExpand = collapsed.length > 0;
    const targetIds = shouldExpand
      ? collapsed
      : folderIds.filter((id) => expandedRef.current.has(id));
    if (!targetIds.length) return;
    if (onToggleExpandMany) {
      onToggleExpandMany(targetIds, shouldExpand);
      return;
    }
    React.startTransition(() => {
      if (shouldExpand) {
        for (const id of targetIds) expandFolder(id);
      } else {
        for (const id of targetIds) onToggleExpand(id);
      }
    });
  }, [expandFolder, items, onToggleExpand, onToggleExpandMany]);

  const handleTypeahead = useCallback((currentId: string, char: string): boolean => {
    const now = Date.now();
    typeaheadBufferRef.current = now <= typeaheadDeadlineRef.current
      ? typeaheadBufferRef.current + char
      : char;
    typeaheadDeadlineRef.current = now + TYPEAHEAD_TTL_MS;
    const target = resolveTypeaheadTarget({
      query: typeaheadBufferRef.current,
      currentId,
      rows,
    });
    if (target && target !== currentId) {
      focusRow(target);
    }
    return target !== null;
  }, [focusRow, rows]);

  const handleTreeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (effectiveRenamingId) return;
    const target = event.target instanceof HTMLElement
      ? event.target.closest<HTMLElement>('[data-nwt-item]')
      : null;
    if (!target) return;
    const currentId = target.dataset.nwtId;
    if (!currentId) return;

    if ((event.key === 'Delete' || event.key === 'Backspace') && currentId !== NOTES_WORKSPACE_TREE_ROOT_ID) {
      if (deleteSelection(currentId)) {
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }

    if (event.shiftKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End')) {
      const index = rowIndexById.get(currentId) ?? -1;
      let targetIndex: number;
      if (event.key === 'Home') targetIndex = 0;
      else if (event.key === 'End') targetIndex = visibleIds.length - 1;
      else if (index === -1) targetIndex = event.key === 'ArrowDown' ? 0 : visibleIds.length - 1;
      else targetIndex = event.key === 'ArrowDown' ? index + 1 : index - 1;
      event.preventDefault();
      extendSelectionTo(currentId, targetIndex);
      return;
    }

    const wantsMenuKey = event.key === 'ContextMenu'
      || (event.key === 'Enter' && event.altKey)
      || (event.key === 'F10' && event.shiftKey);
    if (wantsMenuKey && currentId !== NOTES_WORKSPACE_TREE_ROOT_ID) {
      const item = itemsById.get(currentId);
      if (item) {
        event.preventDefault();
        const rect = target.getBoundingClientRect();
        openMenu(item, {
          clientX: rect.left + Math.min(rect.width / 2, 160),
          clientY: rect.bottom,
          preventDefault: () => {},
        });
      }
      return;
    }

    if (event.key === '*' && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      toggleExpandAll();
      return;
    }

    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      handleTypeahead(currentId, event.key);
      return;
    }

    const result = resolveTreeKeyboardNav({
      key: event.key,
      currentId,
      rows,
      expandedIds: expandedSet,
      includeRoot: showRoot,
    });

    if (result.type === 'noop') return;
    event.preventDefault();

    if (result.type === 'focus') {
      focusRow(result.id);
      return;
    }
    if (result.type === 'toggle') {
      applySelection([result.id], result.id);
      setFocusedId(result.id);
      notifyLead(result.id);
      toggleExpandAnimated(result.id);
      return;
    }
    if (result.type === 'open') {
      applySelection([result.id], result.id);
      setFocusedId(result.id);
      notifyLead(result.id);
      onOpen(result.id);
      return;
    }
    if (result.type === 'rename') {
      beginRename(result.id);
    }
  };

  const activeDragItem = activeDragId ? (itemsById.get(String(activeDragId)) ?? null) : null;
  const draggedIdSet = useMemo(() => new Set(draggedIds), [draggedIds]);
  const virtualItems = shouldVirtualizeTree ? treeVirtualizer.getVirtualItems() : null;
  const sortableIds = useMemo(() => {
    if (disableDrag || activeDragId === null) return EMPTY_SORTABLE_IDS;
    if (!shouldVirtualizeTree || !virtualItems) return visibleIds;
    const activeKey = String(activeDragId);
    const ids: string[] = [];
    let hasActive = false;
    for (const virtualRow of virtualItems) {
      const row = rows[virtualRow.index];
      if (!row) continue;
      ids.push(row.id);
      if (row.id === activeKey) hasActive = true;
    }
    if (!hasActive && rowsById.has(activeKey)) {
      ids.push(activeKey);
    }
    return ids;
  }, [activeDragId, disableDrag, rows, rowsById, shouldVirtualizeTree, virtualItems, visibleIds]);

  const resolvedRootLabel = rootLabel
    ?? t('workbench:notesWorkspace.tree.root');

  const rootDropInside = overId === NOTES_WORKSPACE_TREE_ROOT_ID && dropPosition === 'inside';
  const focusTargetId = focusedId ?? selectedId;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragStart={handleDragStart}
      onDragOver={handleDragOver}
      onDragEnd={handleDragEnd}
      onDragCancel={handleDragCancel}
      // WhileDragging：空闲/窗口拖拽时不做全树 droppable 测量，减 pointerdown 强制布局
      measuring={{ droppable: { strategy: MeasuringStrategy.WhileDragging } }}
      modifiers={[restrictToVerticalAxis]}
      autoScroll={{ enabled: true, threshold: { x: 1, y: 0.25 }, ...SHELL_SAFE_AUTO_SCROLL }}
    >
      <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
        <ScrollArea
          className={cn('nwt-scroll', className)}
          viewportRef={treeRef}
          viewportClassName="nwt-tree"
          viewportProps={{
            role: 'tree',
            'aria-label': ariaLabel ?? t('workbench:notesWorkspace.tree.aria'),
            'aria-busy': ariaBusy,
            'aria-multiselectable': true,
            onKeyDown: handleTreeKeyDown,
            onClick: (event) => {
              if (event.target === event.currentTarget) {
                handleRootSelect();
              }
            },
          }}
          trackOffset={{ top: 2, bottom: 8, right: 1 }}
        >
          <div ref={dropIndicatorRef} className="nwt-drop-indicator" style={{ display: 'none' }} />

          {showRoot ? (
            <RootDropRow
              selected={selectedId === null}
              dropInside={rootDropInside}
              label={resolvedRootLabel}
              onSelect={handleRootSelect}
            />
          ) : null}

          {shouldVirtualizeTree ? (
            <div
              ref={virtualRowsHostRef}
              className="relative w-full"
              style={{ height: treeVirtualizer.getTotalSize() }}
              data-nwt-virtualized
            >
              {(virtualItems ?? []).map((virtualRow) => {
                const row = rows[virtualRow.index];
                if (!row) return null;
                const isOver = overId === row.id;
                const dropInside = Boolean(
                  isOver && isFolderItem(row.item) && dropPosition === 'inside' && !dropInvalid,
                );
                const depth = showRoot ? row.depth + 1 : row.depth;
                return (
                  <div
                    key={row.id}
                    ref={treeVirtualizer.measureElement}
                    data-index={virtualRow.index}
                    role="none"
                    className="absolute left-0 top-0 w-full"
                    style={{ transform: `translateY(${virtualRow.start - treeScrollMargin}px)` }}
                  >
                    {renderIndentGuides(depth, showRoot)}
                    <TreeRow
                      item={row.item}
                      depth={depth}
                      expanded={expandedSet.has(row.id)}
                      selected={selectionSet.has(row.id)}
                      active={activeId === row.id}
                      renaming={effectiveRenamingId === row.id}
                      dropInside={dropInside}
                      dropPosition={isOver ? dropPosition : null}
                      dropInvalid={isOver && dropInvalid}
                      touchPrimary={touchPrimary}
                      disableDrag={disableDrag}
                      dragMember={activeDragId !== null && draggedIdSet.has(row.id)}
                      focusable={focusTargetId === row.id}
                      siblingCount={row.siblingCount}
                      indexAmongSiblings={row.indexAmongSiblings}
                      onSelect={handleRowSelect}
                      onRowClick={handleRowClick}
                      onOpen={onOpen}
                      onToggleExpand={toggleExpandAnimated}
                      onRenameCommit={commitRename}
                      onRenameCancel={endRename}
                      onRenameStart={beginRename}
                      onContextMenu={openMenu}
                    />
                  </div>
                );
              })}
            </div>
          ) : rows.map((row) => {
            const isOver = overId === row.id;
            const dropInside = Boolean(
              isOver && isFolderItem(row.item) && dropPosition === 'inside' && !dropInvalid,
            );
            // When the library-root row is shown, offset depth so aria-level /
            // indent treat root as level 1 and first real items as level 2.
            const depth = showRoot ? row.depth + 1 : row.depth;
            return (
              <div key={row.id} className="nwt-row-slot" role="none">
                {renderIndentGuides(depth, showRoot)}
                <TreeRow
                  item={row.item}
                  depth={depth}
                  expanded={expandedSet.has(row.id)}
                  selected={selectionSet.has(row.id)}
                  active={activeId === row.id}
                  renaming={effectiveRenamingId === row.id}
                  dropInside={dropInside}
                  dropPosition={isOver ? dropPosition : null}
                  dropInvalid={isOver && dropInvalid}
                  touchPrimary={touchPrimary}
                  disableDrag={disableDrag}
                  dragMember={activeDragId !== null && draggedIdSet.has(row.id)}
                  focusable={focusTargetId === row.id}
                  siblingCount={row.siblingCount}
                  indexAmongSiblings={row.indexAmongSiblings}
                  onSelect={handleRowSelect}
                  onRowClick={handleRowClick}
                  onOpen={onOpen}
                  onToggleExpand={toggleExpandAnimated}
                  onRenameCommit={commitRename}
                  onRenameCancel={endRename}
                  onRenameStart={beginRename}
                  onContextMenu={openMenu}
                />
              </div>
            );
          })}

          {!showRoot && activeDragId !== null ? (
            <RootEmptyDropZone dropInside={rootDropInside} label={resolvedRootLabel} />
          ) : null}
        </ScrollArea>
      </SortableContext>

      {typeof document !== 'undefined'
        ? createPortal(
          <DragOverlay dropAnimation={dropAnimationConfig}>
            {activeDragItem ? (
              <div className="nwt-drag-overlay" data-invalid={dropInvalid ? 'true' : undefined}>
                <span className="nwt-icon" aria-hidden>
                  {isFolderItem(activeDragItem) ? (
                    <FolderSimple size={15} weight="fill" />
                  ) : activeDragItem.kind === 'mindmap' ? (
                    <TreeStructure size={15} />
                  ) : (
                    <FileText size={15} />
                  )}
                </span>
                <span className="nwt-drag-overlay-title">
                  {activeDragItem.displayNameKey
                    ? String(t(activeDragItem.displayNameKey, { defaultValue: activeDragItem.name }))
                    : activeDragItem.name}
                </span>
                {draggedIds.length > 1 ? (
                  <span className="nwt-drag-overlay-badge">{draggedIds.length}</span>
                ) : null}
              </div>
            ) : null}
          </DragOverlay>,
          document.body,
        )
        : null}

      {contextMenu && getMenuItems ? (
        <TreeContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={getMenuItems(contextMenu.item, {
            beginRename: () => beginRename(contextMenu.item.id),
            selectedItems: resolveContextSelectedItems(contextMenu.item, selectionSet),
          })}
          onClose={closeMenu}
        />
      ) : null}
    </DndContext>
  );
}

function RootDropRow({
  selected,
  dropInside,
  label,
  onSelect,
}: {
  selected: boolean;
  dropInside: boolean;
  label: string;
  onSelect: () => void;
}) {
  const { setNodeRef } = useDroppable({
    id: NOTES_WORKSPACE_TREE_ROOT_ID,
    data: { isRoot: true },
  });

  return (
    <button
      ref={setNodeRef}
      type="button"
      className="nwt-root"
      role="treeitem"
      tabIndex={selected ? 0 : -1}
      data-nwt-item
      data-nwt-id={NOTES_WORKSPACE_TREE_ROOT_ID}
      data-depth={1}
      data-selected={selected ? 'true' : 'false'}
      data-drop-inside={dropInside ? 'true' : 'false'}
      aria-selected={selected}
      aria-level={1}
      onClick={onSelect}
    >
      <FolderSimple size={14} weight="fill" aria-hidden />
      <span>{label}</span>
    </button>
  );
}

function RootEmptyDropZone({
  dropInside,
  label,
}: {
  dropInside: boolean;
  label: string;
}) {
  const { setNodeRef } = useDroppable({
    id: NOTES_WORKSPACE_TREE_ROOT_ID,
    data: { isRoot: true },
  });

  return (
    <div
      ref={setNodeRef}
      className="nwt-root-drop-zone"
      data-nwt-root-drop-zone
      data-drop-inside={dropInside ? 'true' : 'false'}
    >
      <span>{label}</span>
    </div>
  );
}

export default NotesWorkspaceTree;

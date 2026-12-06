/**
 * 大纲可排序行组件（从 OutlineView 拆出）。
 *
 * 性能契约：
 * - React.memo + 自定义比较器：flatNode 按字段比较（node 引用依赖 store 的
 *   结构共享），其余 props 要求父组件传稳定引用/原始值；
 * - dnd-kit 仅挂载轻量 useDraggable + useDroppable（无 SortableContext 全量数组切片）；
 * - OutlineView 下通过 OutlineRowEnvContext 共享 reciteMode / coarsePointer / excerpt / caret，
 *   每行仅保留 isFocused 与本节点 revealedBlanks 两个细粒度 store 订阅；
 * - 行操作菜单采用双层懒挂载壳，未打开时 0 订阅、0 菜单项 JSX 分配。
 */

import React, { useRef, useEffect, useCallback, useState, useMemo, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { motion } from 'framer-motion';
import TextareaAutosize from 'react-textarea-autosize';
import { DotsSixVertical, MagnifyingGlassPlus, Plus } from '@phosphor-icons/react';
import { cn } from '@/utils/cn';
import { DsButton } from '@/components/ui/DsButton';
import { motionSafe } from '@/styles/motion-springs';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import type { BlankRange } from '../../types';
import type { MindMapDescriptionPreview, MindMapKeymap } from '../../utils/mindmapPreferences';
import { NodeRefList } from '../../components/shared/NodeRefCard';
import { NodeSourcePills } from '../../components/shared/NodeSourcePills';
import { BlankedText } from '../../components/shared/BlankedText';
import { InlineLatex } from '../../components/shared/InlineLatex';
import { containsLatex } from '../../utils/renderLatex';
import { findNodeById } from '../../utils/node/find';
import { getAncestors } from '../../utils/node/traverse';
import { shouldHideCompletedNode } from '../../utils/hideCompleted';
import { openNodeRef } from '../../utils/openNodeRef';
import { useTextSelectionBubble } from '../../hooks/useTextSelectionBubble';
import {
  createOutlineCaretController,
  getOutlineElementFont,
  measureOutlineTextWidth,
  shouldNavigateAcrossOutlineNode,
  isOutlineCompositionActive,
  countDescendants,
} from '../../utils/outlineCaret';
import {
  htmlOutlineToMarkdown,
  looksLikeMarkdownList,
} from '../../utils/pasteMarkdown';
import {
  BASE_PADDING,
  LEVEL_INDENT,
  OutlineRowEnvContext,
  SearchHighlightedText,
  useOutlineCoarsePointer,
  useOutlineNodeExcerpt,
  useOutlineReciteMode,
  useOutlineStoreActions,
  type DropPosition,
  type FlatNode,
} from './outlineShared';
import { OutlineNodeMenu } from './OutlineNodeMenu';
import { canOutdentOutlineNode, runOutlineStructureAction } from './outlineStructureActions';
import {
  animateOutlineCollapse,
  animateOutlineRowsExit,
  collectVisibleSubtreeIds,
} from './collapseMotion';

export type OutlineNavigateDirection = 'up' | 'down' | 'prevEnd' | 'nextStart';

export interface SortableOutlineNodeProps {
  flatNode: FlatNode;
  isRoot: boolean;
  /** 当前节点是否为拖拽悬停目标（父组件由 overId 换算成布尔，利于 memo） */
  isDropTarget: boolean;
  dropPosition: DropPosition;
  isBeingDragged: boolean;
  projectedLevel: number | null;
  isEntering: boolean;
  /** ACR 4.0 A4：Agent delete 退场动画（driver 删除前短暂标记） */
  isExiting?: boolean;
  /** ACR 4.0 A4：Agent update 内容更新高亮（背景一次渐隐 flash） */
  isUpdated?: boolean;
  isSelected: boolean;
  /** 批量态（多选 >=2 或触屏多选模式）：阻止行内编辑，键盘走批量 handler */
  isMultiSelectActive: boolean;
  /** 触屏多选模式：单击切换选中，不进入编辑、不显示行操作栏 */
  isSelectMode?: boolean;
  isSearchMatch: boolean;
  isCurrentSearchMatch: boolean;
  searchQuery: string;
  nextVisibleNodeId: string | null;
  /** 可见列表中的上一行（行首 Backspace 合并目标；null=本行是首行） */
  prevVisibleNodeId: string | null;
  /** 焦点节点子树内的行：需要高亮的缩进线序号（=焦点节点 level），其余 null */
  focusGuideIndex: number | null;
  keymap: MindMapKeymap;
  descriptionPreview: MindMapDescriptionPreview;
  onRowSelect: (nodeId: string, e: React.MouseEvent) => void;
  onNavigate: (nodeId: string, direction: OutlineNavigateDirection, caretHint?: number) => void;
  onZoomIn: (nodeId: string) => void;
  onZoomOut: () => void;
  onOpenResourcePicker: (nodeId: string) => void;
  onBatchIndent: () => void;
  onBatchOutdent: () => void;
  onBatchDelete: () => void;
  /** 从「⋯」菜单进入触屏多选模式（以本行为首个选中项） */
  onEnterSelectMode?: (nodeId: string) => void;
}

const SortableOutlineNodeImpl: React.FC<SortableOutlineNodeProps> = ({
  flatNode,
  isRoot,
  isDropTarget,
  dropPosition,
  isBeingDragged,
  projectedLevel,
  isEntering,
  isExiting = false,
  isUpdated = false,
  isSelected,
  isMultiSelectActive,
  isSelectMode = false,
  isSearchMatch,
  isCurrentSearchMatch,
  searchQuery,
  nextVisibleNodeId,
  prevVisibleNodeId,
  focusGuideIndex,
  keymap,
  descriptionPreview,
  onRowSelect,
  onNavigate,
  onZoomIn,
  onZoomOut,
  onOpenResourcePicker,
  onBatchIndent,
  onBatchOutdent,
  onBatchDelete,
  onEnterSelectMode,
}) => {
  const { t } = useTranslation('mindmap');
  const { node, level, parentId, indexInParent } = flatNode;

  const storeApi = useMindMapStoreApi();
  const rowEnv = useContext(OutlineRowEnvContext);
  // E01 B1：优先复用 OutlineView 实例级 caret 控制器，单测独立渲染时回退创建
  const fallbackCaret = useMemo(
    () => (rowEnv ? null : createOutlineCaretController(storeApi)),
    [rowEnv, storeApi],
  );
  const {
    requestOutlineCaret,
    takeOutlineCaret,
    setOutlineGoalColumn,
    getOutlineGoalColumn,
    setOutlineGoalVisual,
    clearOutlineGoalColumn,
  } = rowEnv?.caret ?? fallbackCaret!;

  const {
    updateNode,
    addNode,
    deleteNode,
    toggleCollapse,
    collapseAll,
    expandAll,
    collapseSubtree,
    expandSubtree,
    setFocusedNodeId,
    indentNode,
    outdentNode,
    splitNode,
    mergeWithPrevious,
    mergeNextIntoCurrent,
    revealBlank,
    markBlanksPresented,
    addBlankRange,
    removeBlankRange,
    removeNodeRef,
    removeNodeAnchor,
    removeNodeExcerptSlot,
    setNodeCardNote,
    toggleNodeExpandedCard,
    toggleNodeFlashcard,
    pasteMarkdownChildren,
  } = useOutlineStoreActions();

  // 细粒度订阅：OutlineView 下每行仅保留 2 个 store 监听器
  const isFocused = useMindMapStore((state) => state.focusedNodeId === node.id);
  const revealedForNode = useMindMapStore((state) => state.revealedBlanks[node.id]);
  const reciteMode = useOutlineReciteMode(storeApi, rowEnv);
  const excerpt = useOutlineNodeExcerpt(storeApi, node.id, rowEnv);

  const toggleBold = useCallback(() => {
    updateNode(node.id, {
      style: {
        ...node.style,
        fontWeight: node.style?.fontWeight === 'bold' ? undefined : 'bold',
      },
    });
  }, [node.id, node.style, updateNode]);

  const inputRef = useRef<HTMLTextAreaElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);
  const [localText, setLocalText] = useState(node.text || '');
  const [localNote, setLocalNote] = useState(node.note || '');
  const [isEditing, setIsEditing] = useState(false);
  const [isEditingNote, setIsEditingNote] = useState(false);
  /** Esc 后的「行聚焦但不编辑」态（两段式 Esc） */
  const [isEscaped, setIsEscaped] = useState(false);
  const localTextRef = useRef(localText);
  localTextRef.current = localText;
  const skipNextBlurCommitRef = useRef(false);
  /** IME 护栏：compositionend 后延一帧复位，挡住 Safari 尾随的确认 keydown */
  const composingRef = useRef(false);

  const handleCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);
  const handleCompositionEnd = useCallback(() => {
    requestAnimationFrame(() => {
      composingRef.current = false;
    });
  }, []);

  const handleCommitLiveText = useCallback(
    (text: string) => {
      localTextRef.current = text;
      setLocalText(text);
      if (text !== (node.text || '')) {
        updateNode(node.id, { text }, { preserveBlankedRanges: true, skipHistory: true });
      }
    },
    [node.id, node.text, updateNode],
  );
  const handleAddBlank = useCallback(
    (range: BlankRange) => addBlankRange(node.id, range),
    [addBlankRange, node.id],
  );
  const handleRemoveBlank = useCallback(
    (rangeIndex: number) => removeBlankRange(node.id, rangeIndex),
    [node.id, removeBlankRange],
  );
  const handleOpenEditNote = useCallback(() => {
    setIsEditingNote(true);
  }, []);

  const editBubbleEnabled = isEditing && !reciteMode;
  const { handleMouseUp: handleEditSelectionMouseUp, bubble: editSelectionBubble } =
    useTextSelectionBubble({
      blankedRanges: node.blankedRanges,
      isBold: node.style?.fontWeight === 'bold',
      onCommitLiveText: editBubbleEnabled ? handleCommitLiveText : undefined,
      onAddBlank: editBubbleEnabled ? handleAddBlank : undefined,
      onRemoveBlank: editBubbleEnabled ? handleRemoveBlank : undefined,
      onToggleBold: editBubbleEnabled ? toggleBold : undefined,
    });

  const hasChildren = Boolean(node.children && node.children.length > 0);
  const isCollapsed = node.collapsed;
  const showTextHighlight = isSearchMatch && !!searchQuery.trim() && !reciteMode;
  const multiSelectBlocksEdit = !!isMultiSelectActive;

  const dndDisabled = isRoot || reciteMode;
  const {
    attributes,
    listeners,
    setNodeRef: setDraggableNodeRef,
    setActivatorNodeRef,
    isDragging,
  } = useDraggable({
    id: node.id,
    disabled: dndDisabled,
  });

  const { setNodeRef: setDroppableNodeRef } = useDroppable({
    id: node.id,
    disabled: dndDisabled || isBeingDragged,
  });

  const measureRowRef = rowEnv?.measureRowRef;
  const setRowNodeRef = useCallback(
    (el: HTMLDivElement | null) => {
      setDroppableNodeRef(el);
      setDraggableNodeRef(el);
      measureRowRef?.(node.id, el);
    },
    [setDroppableNodeRef, setDraggableNodeRef, measureRowRef, node.id],
  );

  const rowStyle: React.CSSProperties | undefined =
    isDragging || isBeingDragged ? { opacity: 0.4 } : undefined;

  // 触屏没有 hover 手柄，保留 bullet 作为拖拽表面（长按激活）；经共享存储避免每行挂 matchMedia
  const isCoarsePointer = useOutlineCoarsePointer(rowEnv);

  useEffect(() => {
    if (isFocused && !isEditingNote && !reciteMode && !multiSelectBlocksEdit && !isEscaped) {
      if (inputRef.current) {
        inputRef.current.focus();
        const caret = takeOutlineCaret(node.id);
        if (caret !== null) {
          const el = inputRef.current;
          const pos = Math.max(0, Math.min(caret, el.value.length));
          el.setSelectionRange(pos, pos);
        } else {
          // 非 ↑↓/←→ 导航进入（点击等）：重置 goal column
          clearOutlineGoalColumn();
        }
        // 空间锚定：确保焦点节点在可视区域内
        const prefersReduced =
          typeof window !== 'undefined' &&
          !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        inputRef.current.scrollIntoView({
          block: 'nearest',
          behavior: prefersReduced ? 'auto' : 'smooth',
        });
      } else if (!isEditing) {
        // 非编辑态渲染为静态 div（纯文本/LaTeX 均无 input 可聚焦）。
        // 进入编辑态让 input 挂载，下一轮 effect 完成聚焦。
        const active = globalThis.document.activeElement as HTMLElement | null;
        const isOtherInputFocused =
          !!active &&
          active !== globalThis.document.body &&
          (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable) &&
          active.dataset.mmOutlineInput !== 'true';
        if (!isOtherInputFocused) {
          setIsEditing(true);
        }
      }
    }
  }, [isFocused, isEditingNote, isEditing, reciteMode, multiSelectBlocksEdit, isEscaped, node.id, takeOutlineCaret, clearOutlineGoalColumn]);

  // 焦点离开本行时退出「Esc 保持焦点」态
  useEffect(() => {
    if (!isFocused && isEscaped) setIsEscaped(false);
  }, [isFocused, isEscaped]);

  // Esc 保持焦点态：Enter 恢复编辑、再 Esc 清焦点、↑↓ 继续行间导航
  useEffect(() => {
    if (!isEscaped || !isFocused || reciteMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (globalThis.document.querySelector('[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsEscaped(false);
        setFocusedNodeId(null);
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        requestOutlineCaret(node.id, (node.text || '').length);
        setIsEscaped(false);
        return;
      }
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setIsEscaped(false);
        onNavigate(node.id, e.key === 'ArrowUp' ? 'up' : 'down');
      }
    };
    globalThis.document.addEventListener('keydown', onKeyDown);
    return () => globalThis.document.removeEventListener('keydown', onKeyDown);
  }, [isEscaped, isFocused, reciteMode, node.id, node.text, setFocusedNodeId, onNavigate, requestOutlineCaret]);

  useEffect(() => {
    if (isEditingNote && noteRef.current) {
      noteRef.current.focus();
      noteRef.current.style.height = 'auto';
      noteRef.current.style.height = noteRef.current.scrollHeight + 'px';
    }
  }, [isEditingNote]);

  useEffect(() => {
    if (!isEditing && localText !== (node.text || '')) {
      setLocalText(node.text || '');
    }
  }, [node.text, isEditing, localText]);

  useEffect(() => {
    if (!isEditingNote && localNote !== (node.note || '')) {
      setLocalNote(node.note || '');
    }
  }, [node.note, isEditingNote, localNote]);

  const commitText = useCallback((nextText?: string) => {
    // 用 ref：拆分后 blur 时闭包里的 localText 可能仍是拆分前全文
    const value = nextText ?? localTextRef.current ?? '';
    // 仅纯空白按空行处理；用户显式输入的首尾空格保留
    const committed = value.trim() === '' ? '' : value;
    if (committed !== (node.text || '')) {
      updateNode(node.id, { text: committed });
    }
  }, [node.id, node.text, updateNode]);

  const commitNote = useCallback((nextNote?: string) => {
    const val = nextNote ?? localNote;
    if (val !== (node.note || '')) {
      updateNode(node.id, { note: val });
    }
  }, [localNote, node.id, node.note, updateNode]);

  // 多选时退出标题/备注编辑，避免与批量快捷键冲突
  useEffect(() => {
    if (multiSelectBlocksEdit && isEditing) {
      commitText();
      setIsEditing(false);
    }
    if (multiSelectBlocksEdit && isEditingNote) {
      commitNote();
      setIsEditingNote(false);
    }
  }, [multiSelectBlocksEdit, isEditing, isEditingNote, commitText, commitNote]);

  const handleRowMouseDown = useCallback((e: React.MouseEvent) => {
    // 修饰键多选在行容器上处理；编辑态内普通点击不劫持文本选区
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
    }
  }, []);

  const handleRowClick = useCallback((e: React.MouseEvent) => {
    if (e.shiftKey || e.metaKey || e.ctrlKey) {
      e.preventDefault();
      e.stopPropagation();
      onRowSelect(node.id, e);
      return;
    }
    const target = e.target as HTMLElement;
    if (target.closest('textarea, input, [contenteditable="true"]')) {
      return;
    }
    onRowSelect(node.id, e);
  }, [node.id, onRowSelect]);

  /**
   * 统一合并后的 caret 恢复：目标即本节点且输入框仍挂载时就地恢复；
   * 否则写入 pending caret 交给目标行的聚焦 effect 消费。
   */
  const restoreCaretAfterMerge = useCallback((targetId: string, offset: number) => {
    requestOutlineCaret(targetId, offset);
    if (targetId === node.id && inputRef.current) {
      setFocusedNodeId(targetId);
      requestAnimationFrame(() => {
        const el = inputRef.current;
        if (!el) return;
        const pos = Math.max(0, Math.min(offset, el.value.length));
        el.focus();
        el.setSelectionRange(pos, pos);
        takeOutlineCaret(targetId);
      });
    } else {
      setTimeout(() => setFocusedNodeId(targetId), 0);
    }
  }, [node.id, setFocusedNodeId, requestOutlineCaret, takeOutlineCaret]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.defaultPrevented) return;
    // IME 组字期间 Enter/Backspace/方向键等必须完全交给输入法。
    if (composingRef.current || isOutlineCompositionActive(e.nativeEvent)) return;

    const isMod = e.metaKey || e.ctrlKey;
    // Cmd/Ctrl+K 留给全局命令面板，大纲输入态不消费、不改动任何节点
    if (isMod && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'k' || e.code === 'KeyK')) {
      return;
    }
    const undoKey = e.key.toLowerCase() === 'z';
    const redoKey = (undoKey && e.shiftKey) || e.key.toLowerCase() === 'y';
    if (isMod && (undoKey || redoKey)) {
      e.preventDefault();
      e.stopPropagation();
      clearOutlineGoalColumn();
      const caret = e.currentTarget.selectionStart ?? localText.length;
      const committedDraft = localText.trim() === '' ? '' : localText;
      const hasUncommittedText = committedDraft !== (node.text || '');
      if (hasUncommittedText) {
        commitText(localText);
      }
      skipNextBlurCommitRef.current = true;
      setIsEditing(false);
      const store = storeApi.getState();
      if (redoKey) {
        if (store.canRedo()) store.redo();
      } else if (store.canUndo()) {
        store.undo();
      }
      requestOutlineCaret(node.id, caret);
      setTimeout(() => setFocusedNodeId(node.id), 0);
      return;
    }

    // 多选时：批量删 / 缩进 / 反缩进
    if (multiSelectBlocksEdit) {
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        onBatchIndent();
        return;
      }
      if (e.key === 'Tab' && e.shiftKey) {
        e.preventDefault();
        onBatchOutdent();
        return;
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault();
        onBatchDelete();
        return;
      }
    }

    // DS: Mod+Shift+Enter opens description. Classic: it creates a child.
    if (e.shiftKey && isMod && e.key === 'Enter') {
      e.preventDefault();
      clearOutlineGoalColumn();
      if (keymap === 'classic') {
        commitText();
        const newId = addNode(node.id, 0);
        if (newId) setTimeout(() => setFocusedNodeId(newId), 0);
      } else {
        setIsEditingNote(true);
      }
      return;
    }

    // Classic: Shift+Enter opens description. DS: insert an internal newline.
    if (e.shiftKey && e.key === 'Enter') {
      clearOutlineGoalColumn();
      if (keymap === 'classic') {
        e.preventDefault();
        setIsEditingNote(true);
      }
      return;
    }

    // Classic: Mod+Enter toggles completion. DS: add child.
    if (isMod && e.key === 'Enter') {
      e.preventDefault();
      clearOutlineGoalColumn();
      if (keymap === 'classic') {
        updateNode(node.id, { completed: !node.completed });
        return;
      }
      commitText();
      const newId = addNode(node.id, 0);
      if (newId) setTimeout(() => setFocusedNodeId(newId), 0);
      return;
    }

    // Enter（无 mod/shift）：行中拆分 / 行末新建同级 / 行首拆出上方空节点
    if (e.key === 'Enter') {
      e.preventDefault();
      clearOutlineGoalColumn();
      const target = e.currentTarget;
      const start = target.selectionStart ?? localText.length;
      const end = target.selectionEnd ?? start;
      // E01 B11：非空选区先删除选中文本，再在选区起点拆分（标准编辑器语义）
      const effectiveText =
        start === end ? localText : localText.slice(0, start) + localText.slice(end);
      const offset = start;
      const textLen = effectiveText.length;

      // 末尾：新建下方同级
      if (offset >= textLen) {
        if (effectiveText !== localText) {
          localTextRef.current = effectiveText;
          setLocalText(effectiveText);
        }
        commitText(effectiveText);
        if (isRoot) {
          const newId = addNode(node.id, 0);
          setTimeout(() => setFocusedNodeId(newId), 0);
        } else if (parentId) {
          const newId = addNode(parentId, indexInParent + 1);
          setTimeout(() => setFocusedNodeId(newId), 0);
        }
        return;
      }

      // 行首（非根）：上方插入空同级，本行文本与子树原地不动
      if (offset === 0 && !isRoot && parentId) {
        if (effectiveText !== localText) {
          localTextRef.current = effectiveText;
          setLocalText(effectiveText);
        }
        commitText(effectiveText);
        addNode(parentId, indexInParent);
        setFocusedNodeId(node.id);
        return;
      }

      // 行中 / 根行首：splitNode（传 effectiveText 避免未 commit 丢字）
      const leftText = effectiveText.slice(0, offset);
      localTextRef.current = leftText;
      setLocalText(leftText);
      skipNextBlurCommitRef.current = true;
      setIsEditing(false);
      const newId = splitNode(node.id, offset, effectiveText);
      if (!newId) return;

      if (offset === 0) {
        requestOutlineCaret(node.id, 0);
        setFocusedNodeId(node.id);
        setIsEditing(true);
        requestAnimationFrame(() => {
          const el = inputRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(0, 0);
          takeOutlineCaret(node.id);
        });
      } else {
        requestOutlineCaret(newId, 0);
        setTimeout(() => setFocusedNodeId(newId), 0);
      }
      return;
    }

    // Indent: Tab
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      clearOutlineGoalColumn();
      commitText();
      if (!isRoot) indentNode(node.id);
      return;
    }

    // Outdent: Shift + Tab（遵守 viewRootId 专注边界，防止逃逸出当前专注视图）
    if (e.key === 'Tab' && e.shiftKey) {
      e.preventDefault();
      clearOutlineGoalColumn();
      commitText();
      if (!isRoot) {
        const liveState = storeApi.getState();
        if (canOutdentOutlineNode(liveState.document.root, node.id, liveState.viewRootId)) {
          outdentNode(node.id);
        }
      }
      return;
    }

    // Delete: empty non-root nodes are removed; line boundaries merge nodes.
    if (e.key === 'Backspace' || e.key === 'Delete') {
      const target = e.currentTarget;
      const start = target.selectionStart ?? 0;
      const end = target.selectionEnd ?? start;
      if (!isRoot && localText === '') {
        e.preventDefault();
        clearOutlineGoalColumn();
        const continuityTargetId =
          e.key === 'Backspace'
            ? prevVisibleNodeId
            : nextVisibleNodeId ?? prevVisibleNodeId;
        deleteNode(node.id);
        if (continuityTargetId) {
          const targetNode = findNodeById(
            storeApi.getState().document.root,
            continuityTargetId,
          );
          if (targetNode) {
            requestOutlineCaret(
              continuityTargetId,
              e.key === 'Backspace' ? (targetNode.text || '').length : 0,
            );
            setFocusedNodeId(continuityTargetId);
          }
        }
        return;
      }
      if (!isRoot && e.key === 'Backspace' && start === 0 && end === 0) {
        e.preventDefault();
        clearOutlineGoalColumn();
        skipNextBlurCommitRef.current = true;
        setIsEditing(false);
        const result = mergeWithPrevious(
          node.id,
          localText,
          storeApi.getState().viewRootId ?? undefined,
          prevVisibleNodeId,
        );
        if (!result) return;
        restoreCaretAfterMerge(result.mergedIntoId, result.cursorOffset);
        return;
      }
      if (e.key === 'Delete' && start === localText.length && end === start) {
        e.preventDefault();
        clearOutlineGoalColumn();
        const result = mergeNextIntoCurrent(node.id, localText, nextVisibleNodeId);
        if (!result) return;
        const mergedText = findNodeById(storeApi.getState().document.root, node.id)?.text ?? localText;
        localTextRef.current = mergedText;
        setLocalText(mergedText);
        restoreCaretAfterMerge(result.mergedIntoId, result.cursorOffset);
        return;
      }
    }

    // Move Up: Mod + ArrowUp
    if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowUp') {
      e.preventDefault();
      clearOutlineGoalColumn();
      const state = storeApi.getState();
      runOutlineStructureAction(state, 'moveUp', {
        nodeId: node.id,
        parentId,
        indexInParent,
        viewRootId: state.viewRootId,
      });
      return;
    }

    // Move Down: Mod + ArrowDown
    if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowDown') {
      e.preventDefault();
      clearOutlineGoalColumn();
      const state = storeApi.getState();
      runOutlineStructureAction(state, 'moveDown', {
        nodeId: node.id,
        parentId,
        indexInParent,
        viewRootId: state.viewRootId,
      });
      return;
    }

    // Classic reserves Mod+[/] for zoom. Alt+[/] is the independent fold shortcut.
    if (keymap === 'classic' && isMod && e.key === '[') {
      e.preventDefault();
      onZoomOut();
      return;
    }
    if (keymap === 'classic' && isMod && e.key === ']') {
      e.preventDefault();
      onZoomIn(node.id);
      return;
    }

    // Collapse all / single. DS retains Mod+[/]; both modes support Alt+[/].
    if (((keymap === 'deep-student' && isMod) || e.altKey) && e.key === '[') {
      e.preventDefault();
      if (e.shiftKey) {
        const { document: doc, viewRootId } = storeApi.getState();
        if (!viewRootId || viewRootId === doc.root.id) {
          collapseAll();
        } else {
          collapseSubtree(viewRootId);
          const liveRoot = findNodeById(storeApi.getState().document.root, viewRootId);
          if (liveRoot?.collapsed) {
            toggleCollapse(viewRootId, { skipHistory: true });
          }
        }
        return;
      }
      if (!node.collapsed && hasChildren) {
        const rowEl = inputRef.current?.closest<HTMLElement>('[data-node-id]') ?? null;
        animateOutlineCollapse(rowEl, node, () => toggleCollapse(node.id));
      }
      return;
    }

    // Expand all / single: Mod+]
    if (((keymap === 'deep-student' && isMod) || e.altKey) && e.key === ']') {
      e.preventDefault();
      if (e.shiftKey) {
        const { document: doc, viewRootId } = storeApi.getState();
        if (!viewRootId || viewRootId === doc.root.id) {
          expandAll();
        } else {
          expandSubtree(viewRootId);
        }
        return;
      }
      if (node.collapsed && hasChildren) toggleCollapse(node.id);
      return;
    }

    // ← 行首 → 上一节点末尾
    if (e.key === 'ArrowLeft' && !(e.metaKey || e.ctrlKey || e.altKey)) {
      const target = e.currentTarget;
      const start = target.selectionStart ?? 0;
      const end = target.selectionEnd ?? start;
      if (start === 0 && end === 0) {
        e.preventDefault();
        clearOutlineGoalColumn();
        commitText();
        onNavigate(node.id, 'prevEnd');
        return;
      }
      clearOutlineGoalColumn();
      return;
    }

    // → 行尾 → 下一节点行首
    if (e.key === 'ArrowRight' && !(e.metaKey || e.ctrlKey || e.altKey)) {
      const target = e.currentTarget;
      const start = target.selectionStart ?? 0;
      const end = target.selectionEnd ?? start;
      const len = target.value.length;
      if (start === len && end === len) {
        e.preventDefault();
        clearOutlineGoalColumn();
        commitText();
        onNavigate(node.id, 'nextStart');
        return;
      }
      clearOutlineGoalColumn();
      return;
    }

    // Navigate Up（保持 goal column；视觉列对 CJK 混排更准）
    if (e.key === 'ArrowUp' && !(e.metaKey || e.ctrlKey)) {
      const start = e.currentTarget.selectionStart ?? 0;
      if (!shouldNavigateAcrossOutlineNode(localText, start, 'up')) return;
      const target = e.currentTarget;
      requestAnimationFrame(() => {
        if (!target.isConnected || globalThis.document.activeElement !== target) return;
        if ((target.selectionStart ?? 0) !== start) return;
        commitText();
        let goal = getOutlineGoalColumn();
        if (goal === null) {
          const lineStart = start === 0 ? 0 : localText.lastIndexOf('\n', start - 1) + 1;
          goal = start - lineStart;
          setOutlineGoalColumn(goal);
          const font = getOutlineElementFont(target);
          setOutlineGoalVisual(
            measureOutlineTextWidth(localText.slice(lineStart, start), font),
            font,
          );
        }
        onNavigate(node.id, 'up', goal);
      });
      return;
    }

    // Navigate Down
    if (e.key === 'ArrowDown' && !(e.metaKey || e.ctrlKey)) {
      const start = e.currentTarget.selectionStart ?? 0;
      if (!shouldNavigateAcrossOutlineNode(localText, start, 'down')) return;
      const target = e.currentTarget;
      requestAnimationFrame(() => {
        if (!target.isConnected || globalThis.document.activeElement !== target) return;
        if ((target.selectionStart ?? 0) !== start) return;
        commitText();
        let goal = getOutlineGoalColumn();
        if (goal === null) {
          const lineStart = start === 0 ? 0 : localText.lastIndexOf('\n', start - 1) + 1;
          goal = start - lineStart;
          setOutlineGoalColumn(goal);
          const font = getOutlineElementFont(target);
          setOutlineGoalVisual(
            measureOutlineTextWidth(localText.slice(lineStart, start), font),
            font,
          );
        }
        onNavigate(node.id, 'down', goal);
      });
      return;
    }

    if (e.key === 'Escape') {
      e.preventDefault();
      clearOutlineGoalColumn();
      setLocalText(node.text || '');
      localTextRef.current = node.text || '';
      skipNextBlurCommitRef.current = true;
      setIsEscaped(true);
      setIsEditing(false);
      inputRef.current?.blur();
      return;
    }

    if (
      e.key === 'ArrowLeft' ||
      e.key === 'ArrowRight' ||
      e.key === 'Home' ||
      e.key === 'End'
    ) {
      clearOutlineGoalColumn();
      return;
    }

    if (e.key.length === 1 || e.key === 'Backspace' || e.key === 'Delete') {
      clearOutlineGoalColumn();
    }
  }, [isRoot, parentId, indexInParent, node, hasChildren, localText, addNode, setFocusedNodeId, indentNode, outdentNode, deleteNode, commitText, toggleCollapse, collapseAll, expandAll, collapseSubtree, expandSubtree, onNavigate, onZoomIn, onZoomOut, multiSelectBlocksEdit, onBatchIndent, onBatchOutdent, onBatchDelete, nextVisibleNodeId, prevVisibleNodeId, splitNode, mergeWithPrevious, mergeNextIntoCurrent, restoreCaretAfterMerge, storeApi, keymap, updateNode, clearOutlineGoalColumn, requestOutlineCaret, takeOutlineCaret, getOutlineGoalColumn, setOutlineGoalColumn, setOutlineGoalVisual]);

  /**
   * 粘贴语义（E01 C0.2）：
   * - 结构化列表：光标处拆分当前行（选区被替换），森林以同级插到当前节点之后；
   * - 无结构多行文本：首行并入光标处，其余行按「每行一同级节点」粘贴；
   * - 单行普通文本：走 textarea 原生粘贴；
   * - 「粘贴为子节点」保留在 ⋯ 菜单（内部剪贴板 pasteNodes）。
   */
  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const plainText = e.clipboardData.getData('text/plain');
    const htmlText = e.clipboardData.getData('text/html');
    const structuredText = looksLikeMarkdownList(plainText)
      ? plainText
      : htmlOutlineToMarkdown(htmlText);

    const target = e.currentTarget;
    const start = target.selectionStart ?? localText.length;
    const end = target.selectionEnd ?? start;
    const left = localText.slice(0, start);
    const right = localText.slice(end);

    let forestMarkdown = structuredText;
    let currentTextOverride: string | null = null;
    if (!structuredText) {
      const lines = plainText.replace(/\r\n?/g, '\n').split('\n');
      const nonEmpty = lines.filter((l) => l.trim().length > 0);
      if (nonEmpty.length <= 1) return;
      currentTextOverride = left + nonEmpty[0];
      forestMarkdown = nonEmpty
        .slice(1)
        .map((l) => l.trim())
        .join('\n');
    }
    if (!forestMarkdown) return;

    e.preventDefault();
    clearOutlineGoalColumn();
    skipNextBlurCommitRef.current = true;
    setIsEditing(false);

    if (right.length > 0) {
      const leftPart = currentTextOverride ?? left;
      const baseText = leftPart + right;
      localTextRef.current = leftPart;
      setLocalText(leftPart);
      splitNode(node.id, leftPart.length, baseText);
      pasteMarkdownChildren(node.id, forestMarkdown, { position: 'sibling-after' });
    } else {
      const committed = currentTextOverride ?? left;
      localTextRef.current = committed;
      setLocalText(committed);
      pasteMarkdownChildren(node.id, forestMarkdown, {
        position: 'sibling-after',
        currentText: committed,
      });
    }
  }, [localText, node.id, pasteMarkdownChildren, splitNode, clearOutlineGoalColumn]);

  const handleNoteKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || isOutlineCompositionActive(e.nativeEvent)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      setIsEditingNote(false);
      inputRef.current?.focus();
      return;
    }

    if (e.key === 'Backspace' && localNote === '') {
      e.preventDefault();
      setIsEditingNote(false);
      updateNode(node.id, { note: undefined });
      inputRef.current?.focus();
      return;
    }

    if (e.key === 'ArrowUp' && noteRef.current?.selectionStart === 0) {
      e.preventDefault();
      inputRef.current?.focus();
    }
  };

  const indentLevel = isRoot ? 0 : level;
  const paddingLeft = BASE_PADDING + indentLevel * LEVEL_INDENT;
  const isTaskNode = Boolean(node.style?.showCheckbox) || node.completed !== undefined;
  const collapsedDescendantCount =
    !isRoot && hasChildren && isCollapsed ? countDescendants(node) : 0;
  const hasBlankRanges = Boolean(node.blankedRanges && node.blankedRanges.length > 0);

  const textStyle = {
    color: node.style?.textColor,
    fontWeight: node.style?.fontWeight === 'bold' ? 'bold' : 'normal',
    fontStyle: node.style?.fontStyle === 'italic' ? 'italic' : undefined,
    textDecoration: node.style?.textDecoration && node.style.textDecoration !== 'none' ? node.style.textDecoration : undefined,
    fontSize: node.style?.headingLevel === 'h1' ? '22px' : node.style?.headingLevel === 'h2' ? '18px' : node.style?.headingLevel === 'h3' ? '16px' : undefined,
  } satisfies React.CSSProperties;

  const textHighlightBg =
    node.style?.bgColor && node.style.bgColor !== 'transparent'
      ? node.style.bgColor
      : undefined;

  return (
    <div
      ref={setRowNodeRef}
      style={rowStyle}
      data-node-id={node.id}
      data-outline-node-id={node.id}
      className={cn(
        "outline-node-row group",
        isFocused && "focused",
        isSelected && "selected",
        isSearchMatch && "search-match",
        isCurrentSearchMatch && "search-match-current",
        isRoot && "root",
        (isDragging || isBeingDragged) && "is-dragging",
        isEntering && "entering",
        isExiting && "agent-exiting",
        isUpdated && "agent-updated"
      )}
      onMouseDown={handleRowMouseDown}
      onClick={handleRowClick}
    >
      {/* 缩进参考线 - 常驻弱显示，悬停加深；焦点节点子树的那条参考线高亮成焦点路径 */}
      {!isRoot && indentLevel > 0 && Array.from({ length: indentLevel }).map((_, i) => {
        return (
          <div
            key={i}
            className={cn('indent-guide', focusGuideIndex === i && 'focus-path')}
            style={{ left: `${BASE_PADDING + i * LEVEL_INDENT + 9}px` }}
          />
        );
      })}

      {/* 拖拽指示器 */}
      {isDropTarget && dropPosition === 'before' && !isBeingDragged && (
        <>
          <div
            className="drop-indicator"
            style={{
              left: `${BASE_PADDING + (projectedLevel ?? level) * LEVEL_INDENT + 9}px`
            }}
          >
            {projectedLevel !== null && (
              <span className="drop-indicator-level" aria-hidden="true">
                {t('outline.dropLevelBadge', {
                  level: projectedLevel,
                  defaultValue: 'L{{level}}',
                })}
              </span>
            )}
          </div>
          {projectedLevel !== null && projectedLevel > level && (
            <div
              className="drop-indicator-vertical"
              style={{
                left: `${BASE_PADDING + (projectedLevel) * LEVEL_INDENT + 9}px`,
                bottom: '0',
                height: '100%',
              }}
            />
          )}
        </>
      )}

      {/* 左侧控制区容器 - 六点拖拽手柄 + 展开三角 + Bullet */}
      <div
        className="node-left-controls"
        style={{ paddingLeft: `${paddingLeft}px` }}
      >
        {/* 独立拖拽手柄（hover 淡入）：与 zoom/选中彻底解耦 */}
        {!isRoot && !reciteMode && (
          <div className="w-[18px] h-[18px] -ml-[36px] flex items-center justify-center">
            <button
              type="button"
              ref={setActivatorNodeRef}
              className="outline-drag-handle"
              {...attributes}
              {...listeners}
              tabIndex={-1}
              aria-label={t('outline.dragToMove')}
              title={t('outline.dragToMove')}
              onClick={(e) => e.stopPropagation()}
            >
              <DotsSixVertical size={14} weight="bold" />
            </button>
          </div>
        )}
        <div
          className={cn(
            "w-[18px] h-[18px] flex items-center justify-center",
            (isRoot || reciteMode) && "-ml-[18px]"
          )}
        >
          {/* 展开/折叠三角：单击切换；⌥ 整个子树；⌘ 全图折叠到此层级 */}
          {!isRoot && hasChildren && (
            <button
              type="button"
              className={cn(
                "collapse-toggle",
                isCollapsed && "is-collapsed"
              )}
              tabIndex={-1}
              aria-expanded={!isCollapsed}
              aria-label={isCollapsed ? t('actions.expand') : t('actions.collapse')}
              onClick={(e) => {
                e.stopPropagation();
                const rowEl = (e.currentTarget as HTMLElement).closest<HTMLElement>('[data-node-id]');
                if (e.metaKey || e.ctrlKey) {
                  const state = storeApi.getState();
                  const depth = getAncestors(state.document.root, node.id).length;
                  state.collapseToDepth(depth);
                  return;
                }
                if (e.altKey) {
                  if (isCollapsed) {
                    expandSubtree(node.id);
                  } else {
                    animateOutlineCollapse(rowEl, node, () => collapseSubtree(node.id));
                  }
                  return;
                }
                if (isCollapsed) {
                  toggleCollapse(node.id);
                } else {
                  animateOutlineCollapse(rowEl, node, () => toggleCollapse(node.id));
                }
              }}
              title={`${isCollapsed ? t('actions.expand') : t('actions.collapse')} · ${t('outlineV2.collapseToggleHint', { defaultValue: '⌥ 子树 · ⌘ 折叠到此层级' })}`}
            >
              <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" className="transition-transform">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
            </button>
          )}
        </div>

        {/* 节点 Bullet / 任务 checkbox：单击=选中聚焦，Mod+单击=聚焦缩放 */}
        {!isRoot && (
          <div
            className="node-bullet-container"
            {...(!reciteMode && isCoarsePointer ? { ...attributes, ...listeners } : {})}
            onClick={(e) => {
              e.stopPropagation();
              if (reciteMode) return;
              if ((e.metaKey || e.ctrlKey) && !e.shiftKey) {
                onZoomIn(node.id);
                return;
              }
              onRowSelect(node.id, e);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              if (reciteMode) return;
              onZoomIn(node.id);
            }}
            title={t('mindmap:outline.bulletHint', {
              defaultValue: '单击选中 · 双击聚焦 · ⌘单击聚焦',
            })}
          >
            {isTaskNode ? (
              <motion.span
                className="inline-flex items-center justify-center"
                animate={node.completed ? { scale: [1, 1.3, 1] } : { scale: 1 }}
                transition={motionSafe({ type: 'tween', duration: 0.25, ease: [0.22, 1, 0.36, 1] })}
              >
                <input
                  type="checkbox"
                  className="outline-task-checkbox"
                  checked={!!node.completed}
                  aria-checked={!!node.completed}
                  aria-label={
                    node.completed
                      ? t('contextMenu.unmarkComplete', { defaultValue: '取消完成' })
                      : t('contextMenu.markComplete', { defaultValue: '标记完成' })
                  }
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation();
                  }}
                  onChange={(e) => {
                    e.stopPropagation();
                    if (reciteMode) return;
                    const checked = e.target.checked;
                    const state = storeApi.getState();
                    const searchFilterActive =
                      state.searchFilterMode && !!state.searchQuery.trim();
                    const willHide =
                      checked &&
                      state.hideCompleted &&
                      !searchFilterActive &&
                      shouldHideCompletedNode({ ...node, completed: true });
                    if (willHide) {
                      const rowEl =
                        e.currentTarget.closest<HTMLElement>('[data-node-id]');
                      animateOutlineRowsExit(
                        rowEl?.parentElement ?? null,
                        collectVisibleSubtreeIds(node, { includeSelf: true }),
                        () => updateNode(node.id, { completed: true }),
                      );
                      return;
                    }
                    updateNode(node.id, { completed: checked });
                  }}
                />
              </motion.span>
            ) : (
              <div className={cn(
                "node-bullet",
                hasChildren && "has-children",
                hasChildren && isCollapsed && "collapsed"
              )} />
            )}
          </div>
        )}
        {!isRoot && hasChildren && isCollapsed && collapsedDescendantCount > 0 && (
          <span
            className="outline-collapse-count"
            role="button"
            tabIndex={0}
            title={t('actions.expand', { defaultValue: '展开' })}
            onClick={(e) => {
              e.stopPropagation();
              toggleCollapse(node.id);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                e.stopPropagation();
                toggleCollapse(node.id);
              }
            }}
          >
            +{collapsedDescendantCount}
          </span>
        )}
      </div>

      {/* 节点图标 */}
      {node.style?.icon && (
        <span className="flex-shrink-0 text-base leading-none pt-[5px]">{node.style.icon}</span>
      )}

      {/* 内容区域 */}
      <div
        className="flex-1 flex flex-col min-w-0 pr-2 pl-1.5 justify-center"
        onClick={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey) return;
          if (isSelectMode) return;
          setIsEscaped(false);
          setIsEditing(true);
          setFocusedNodeId(node.id);
        }}
      >
        {reciteMode ? (
          <BlankedText
            text={node.text || (isRoot ? t('placeholder.root') : t('placeholder.node'))}
            blankedRanges={node.blankedRanges || []}
            revealedIndices={revealedForNode}
            reciteMode={reciteMode}
            onRevealBlank={(rangeIndex) => revealBlank(node.id, rangeIndex)}
            onBlanksPresented={(rangeIndices) => markBlanksPresented(node.id, rangeIndices)}
            onAddBlank={handleAddBlank}
            onRemoveBlank={handleRemoveBlank}
            className={cn(
              "node-input cursor-default select-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={textStyle}
          />
        ) : isEditing ? (
          <>
            <TextareaAutosize
              ref={inputRef}
              data-mm-outline-input="true"
              className={cn(
                "node-input resize-none overflow-hidden block w-full",
                isRoot && "root",
                "transition-colors duration-200",
                node.completed && "line-through text-muted-foreground"
              )}
              style={textStyle}
              minRows={1}
              value={localText}
              onChange={(e) => {
                clearOutlineGoalColumn();
                setLocalText(e.target.value);
              }}
              placeholder={isRoot ? t('placeholder.root') : t('placeholder.node')}
              onKeyDown={handleKeyDown}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onPaste={handlePaste}
              onFocus={() => setIsEditing(true)}
              onMouseDown={() => {
                clearOutlineGoalColumn();
              }}
              onMouseUp={handleEditSelectionMouseUp}
              onTouchEnd={handleEditSelectionMouseUp}
              onBlur={() => {
                setIsEditing(false);
                if (skipNextBlurCommitRef.current) {
                  skipNextBlurCommitRef.current = false;
                  return;
                }
                commitText();
              }}
            />
            {editSelectionBubble}
          </>
        ) : !containsLatex(localText || '') && !showTextHighlight ? (
          <div
            className={cn(
              "node-input cursor-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={textStyle}
            onClick={(e) => {
              if (e.shiftKey || e.metaKey || e.ctrlKey) return;
              e.stopPropagation();
              onRowSelect(node.id, e);
              if (!isMultiSelectActive) {
                setIsEscaped(false);
                setIsEditing(true);
                requestAnimationFrame(() => inputRef.current?.focus());
              }
            }}
          >
            {hasBlankRanges ? (
              <BlankedText
                text={localText || (isRoot ? t('placeholder.root') : t('placeholder.node'))}
                blankedRanges={node.blankedRanges || []}
                revealedIndices={revealedForNode}
                reciteMode={false}
                allowSelectionActions
                isBold={node.style?.fontWeight === 'bold'}
                onAddBlank={handleAddBlank}
                onRemoveBlank={handleRemoveBlank}
                onToggleBold={toggleBold}
                className="select-text"
                style={{ backgroundColor: textHighlightBg }}
              />
            ) : localText ? (
              <span
                className="outline-text-highlight select-text whitespace-pre-wrap break-words"
                style={{ backgroundColor: textHighlightBg }}
              >
                {localText}
              </span>
            ) : (
              <span className="text-[var(--mm-text-muted)] opacity-60">
                {isRoot ? t('placeholder.root') : t('placeholder.node')}
              </span>
            )}
          </div>
        ) : (
          <div
            className={cn(
              "node-input cursor-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={textStyle}
            onClick={(e) => {
              if (e.shiftKey || e.metaKey || e.ctrlKey) return;
              e.stopPropagation();
              onRowSelect(node.id, e);
              if (!isMultiSelectActive) {
                setIsEscaped(false);
                setIsEditing(true);
                requestAnimationFrame(() => inputRef.current?.focus());
              }
            }}
          >
            <span
              className="outline-text-highlight"
              style={{ backgroundColor: textHighlightBg }}
            >
              {containsLatex(localText) ? (
                <InlineLatex text={localText || (isRoot ? t('placeholder.root') : t('placeholder.node'))} />
              ) : localText ? (
                <SearchHighlightedText text={localText} query={searchQuery} enabled={showTextHighlight} />
              ) : (
                <span className="text-[var(--mm-text-muted)] opacity-60">{isRoot ? t('placeholder.root') : t('placeholder.node')}</span>
              )}
            </span>
          </div>
        )}
        {node.note && !isEditingNote && (
          <div
            className={cn(
              "node-note px-[6px] pb-1 text-[13px] text-[var(--mm-text-secondary)] whitespace-pre-wrap cursor-text",
              descriptionPreview === 'first-line' && 'node-note-first-line',
            )}
            onClick={() => !reciteMode && !isSelectMode && setIsEditingNote(true)}
            title={descriptionPreview === 'first-line' ? node.note : undefined}
          >
            {containsLatex(node.note) || !showTextHighlight ? (
              <InlineLatex text={node.note} />
            ) : (
              <SearchHighlightedText text={node.note} query={searchQuery} enabled />
            )}
          </div>
        )}
        {isEditingNote && !reciteMode && (
          <TextareaAutosize
            ref={noteRef}
            className="node-note-input"
            value={localNote}
            onChange={(e) => setLocalNote(e.target.value)}
            onKeyDown={handleNoteKeyDown}
            onCompositionStart={handleCompositionStart}
            onCompositionEnd={handleCompositionEnd}
            onBlur={() => {
              commitNote();
              setIsEditingNote(false);
            }}
            placeholder={t('placeholder.note')}
            minRows={1}
          />
        )}
        {node.images && node.images.length > 0 && (
          <div className="flex flex-wrap gap-1 px-[6px] pb-1" data-testid="outline-node-images">
            {node.images.map((image, index) => (
              <img
                key={index}
                src={image.src}
                alt={image.name || t('node.imageAlt', { defaultValue: '节点图片' })}
                title={image.name}
                loading="lazy"
                draggable={false}
                className="max-h-12 max-w-[96px] rounded border border-[var(--mm-border)] object-contain select-none"
              />
            ))}
          </div>
        )}
        {excerpt && (
          <NodeSourcePills
            anchors={excerpt.anchors}
            excerptQuote={excerpt.excerptQuote}
            excerpts={excerpt.excerpts}
            cardNote={excerpt.cardNote}
            isExpandedCard={excerpt.isExpandedCard}
            isFlashcard={excerpt.isFlashcard}
            readonly={reciteMode}
            selected={isFocused}
            onRemoveAnchor={(anchorUri) => removeNodeAnchor(node.id, anchorUri)}
            onRemoveExcerptSlot={(slotId) => removeNodeExcerptSlot(node.id, slotId)}
            onCardNoteChange={(cardNote) => setNodeCardNote(node.id, cardNote)}
            onToggleExpandedCard={() => toggleNodeExpandedCard(node.id)}
            onToggleFlashcard={() => toggleNodeFlashcard(node.id)}
            className="px-[6px] pb-1"
          />
        )}
        {node.refs && node.refs.length > 0 && (
          <NodeRefList
            refs={node.refs}
            onRemove={reciteMode ? undefined : (sourceId) => removeNodeRef(node.id, sourceId)}
            onClick={(sourceId) => {
              const ref = node.refs?.find((r) => r.sourceId === sourceId);
              void openNodeRef(sourceId, { type: ref?.type, name: ref?.name });
            }}
            readonly={reciteMode}
          />
        )}
      </div>

      {/* 悬停操作栏 - hidden in recite mode / touch select mode */}
      {!reciteMode && !isSelectMode && (
        <div className="node-actions">
          {!isRoot && (
            <>
              <DsButton variant="ghost"
                className="action-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  const newNodeId = addNode(node.id, 0);
                  setFocusedNodeId(newNodeId);
                }}
                title={t('actions.addChild')}
              >
                <Plus className="w-4 h-4" />
              </DsButton>
              <DsButton variant="ghost"
                className="action-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  onZoomIn(node.id);
                }}
                title={t('outline.enterFocusMode')}
              >
                <MagnifyingGlassPlus size={16} />
              </DsButton>
              <OutlineNodeMenu
                node={node}
                isRoot={isRoot}
                parentId={parentId}
                indexInParent={indexInParent}
                keymap={keymap}
                onEditNote={handleOpenEditNote}
                onOpenResourcePicker={onOpenResourcePicker}
                onEnterSelectModeForNode={onEnterSelectMode}
              />
            </>
          )}
        </div>
      )}

      {/* 下方拖拽指示器 */}
      {isDropTarget && dropPosition === 'after' && !isBeingDragged && (
        <>
          <div
            className="drop-indicator"
            style={{
              bottom: 0,
              top: 'auto',
              left: `${BASE_PADDING + (projectedLevel ?? level) * LEVEL_INDENT + 9}px`
            }}
          >
            {projectedLevel !== null && (
              <span className="drop-indicator-level" aria-hidden="true">
                {t('outline.dropLevelBadge', {
                  level: projectedLevel,
                  defaultValue: 'L{{level}}',
                })}
              </span>
            )}
          </div>
          {projectedLevel !== null && projectedLevel > level && (
            <div
              className="drop-indicator-vertical"
              style={{
                left: `${BASE_PADDING + (projectedLevel) * LEVEL_INDENT + 9}px`,
                bottom: '0',
                height: '100%',
              }}
            />
          )}
        </>
      )}
    </div>
  );
};

/**
 * flatNode 每次 flatten 都是新包装对象，按字段比较；
 * node 引用依赖 store immer 的结构共享，未变更子树保持同一引用。
 * dropPosition 仅在拖拽悬停到本行时才有意义，其余情况忽略其抖动。
 */
function areRowPropsEqual(
  prev: Readonly<SortableOutlineNodeProps>,
  next: Readonly<SortableOutlineNodeProps>,
): boolean {
  const a = prev.flatNode;
  const b = next.flatNode;
  if (
    a.node !== b.node ||
    a.level !== b.level ||
    a.parentId !== b.parentId ||
    a.indexInParent !== b.indexInParent
  ) {
    return false;
  }
  for (const key of Object.keys(next) as (keyof SortableOutlineNodeProps)[]) {
    if (key === 'flatNode') continue;
    if (key === 'dropPosition' && !prev.isDropTarget && !next.isDropTarget) continue;
    if (!Object.is(prev[key], next[key])) return false;
  }
  return true;
}

export const SortableOutlineNode = React.memo(SortableOutlineNodeImpl, areRowPropsEqual);
SortableOutlineNode.displayName = 'SortableOutlineNode';

/**
 * 大纲可排序行组件（Flyweight 单一活跃编辑器架构）。
 *
 * 性能契约：
 * - Single-Active-Editor：非活跃/非编辑行仅渲染与 <textarea> 排版属性 100% 像素对齐的
 *   轻量 Flyweight 文本层（0px 激活高度跳变），完全跳过挂载 <TextareaAutosize> 与
 *   浮动选区气泡 useTextSelectionBubble（避免非活跃行常驻监听与阴影测量节点）；
 * - 点击精确落点：点击非聚焦行进入编辑时，经 caretPositionFromPoint / caretRangeFromPoint
 *   换算精确 UTF-16 字符偏移并同步还原光标；
 * - 键盘大师流：支持 Alt+Shift+↑/↓ 原子兄弟子树调序（保持焦点与选区偏移）及 Alt+0..5 层级折叠，
 *   全链路严守中文 IME 组合态护栏（isComposing || keyCode === 229）。
 */

import React, {
  useRef,
  useEffect,
  useLayoutEffect,
  useCallback,
  useState,
  useMemo,
  useContext,
} from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useDraggable, useDroppable } from '@dnd-kit/core';
import { motion } from 'framer-motion';
import TextareaAutosize from 'react-textarea-autosize';
import { Check, CheckCircle, Circle, DotsSixVertical, MagnifyingGlassPlus, Plus, TextIndent, TextOutdent } from '@phosphor-icons/react';
import { clsx } from 'clsx';
import { cn } from '@/utils/cn';
import { isMacOS } from '@/utils/platform';
import { DsButton } from '@/components/ui/DsButton';
import { motionSafe } from '@/styles/motion-springs';
import { useMindMapStore, useMindMapStoreApi } from '../../store';
import type { MindMapStoreApi } from '../../store/mindmapStore';
import type { MindMapStoreState } from '../../store/mindmapStoreTypes';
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
import { ensureOutlineFocusTargetVisible } from '../../utils/viewContinuity';
import { useImeCompositionGuard } from '../../hooks/useImeCompositionGuard';
import { useTextSelectionBubble } from '../../hooks/useTextSelectionBubble';
import {
  createOutlineCaretController,
  getOutlineElementFont,
  measureOutlineTextWidth,
  shouldNavigateAcrossOutlineNode,
  isOutlineCompositionActive,
  parseOutlineAltCollapseLevel,
  resolveOutlineCaretOffsetFromPoint,
  countDescendants,
  type OutlineSelectionRange,
} from '../../utils/outlineCaret';
import {
  htmlOutlineToMarkdown,
  looksLikeMarkdownList,
} from '../../utils/pasteMarkdown';
import {
  BASE_PADDING,
  LEVEL_INDENT,
  MAX_VISUAL_OUTLINE_LEVEL,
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

/**
 * 与 <textarea className="node-input"> 100% 像素级对齐的换行盒模型属性，
 * 确保 Flyweight 展示层切换到活跃 <textarea> 前后行高 0px 跳变。
 */
const FLYWEIGHT_TEXT_LAYOUT_STYLE = {
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-word',
  overflowWrap: 'break-word',
} as const satisfies React.CSSProperties;

function revealOutlineEditor(input: HTMLTextAreaElement | null) {
  if (!input || input !== globalThis.document.activeElement) return;
  const viewport = input.closest<HTMLElement>('.mm-outline-touch .mm-outline-list');
  if (!viewport) {
    input.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    return;
  }
  // Android WebView 可能忽略聚焦输入框的 scroll-margin。只移动大纲本身，并留出半行。
  const visible = viewport.getBoundingClientRect();
  const box = input.getBoundingClientRect();
  const gap = Math.max(0, Math.min(22, (visible.height - box.height) / 2));
  const bottom = box.bottom + gap - visible.bottom;
  const top = box.top - gap - visible.top;
  if (bottom > 0) viewport.scrollTop += bottom;
  else if (top < 0) viewport.scrollTop += top;
  // 软键盘重新弹出后，浏览器会保留选区却丢失 textarea 的内部滚动位置。
  if (input.scrollHeight <= input.clientHeight) return;
  if (input.selectionEnd === input.value.length) {
    input.scrollTop = input.scrollHeight;
    return;
  }
  // 只有超长标题且光标在文中时才测量前缀，保持原输入框和正在进行的输入法组合。
  const prefix = input.cloneNode(false) as HTMLTextAreaElement;
  Object.assign(prefix.style, {
    position: 'absolute', visibility: 'hidden', height: '0px', maxHeight: 'none',
    width: `${box.width}px`,
  });
  prefix.value = input.value.slice(0, input.selectionEnd);
  input.after(prefix);
  const lineBottom = prefix.scrollHeight;
  prefix.remove();
  const style = getComputedStyle(input);
  const lineTop = lineBottom - parseFloat(style.lineHeight) - parseFloat(style.paddingBlockStart) - parseFloat(style.paddingBlockEnd);
  if (lineTop < input.scrollTop) input.scrollTop = lineTop;
  else if (lineBottom > input.scrollTop + input.clientHeight) input.scrollTop = lineBottom - input.clientHeight;
}

function executeOutlineLevelFold(storeApi: MindMapStoreApi, level: number): void {
  const state = storeApi.getState() as MindMapStoreState & {
    collapseToLevel?: (targetLevel: number) => void;
  };
  if (level === 0) {
    state.expandAll();
    return;
  }
  if (typeof state.collapseToLevel === 'function') {
    state.collapseToLevel(level);
  } else {
    state.collapseToDepth(level);
  }
  const focusedId = storeApi.getState().focusedNodeId;
  if (focusedId) {
    ensureOutlineFocusTargetVisible(storeApi, focusedId, {
      expandCollapsedAncestors: false,
    });
  }
}

type OutlineAutosizeCompatibleStyle = Omit<
  React.CSSProperties,
  'height' | 'minHeight' | 'maxHeight'
>;

interface ActiveOutlineTitleEditorProps {
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  isCoarsePointer: boolean;
  nodeId: string;
  isRoot: boolean;
  isFocused: boolean;
  completed?: boolean;
  isBold: boolean;
  blankedRanges?: BlankRange[];
  textStyle: OutlineAutosizeCompatibleStyle;
  value: string;
  placeholder: string;
  takePendingSelection: (nodeId: string) => OutlineSelectionRange | null;
  clearOutlineGoalColumn: () => void;
  onChangeText: (next: string) => void;
  onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onPaste: (e: React.ClipboardEvent<HTMLTextAreaElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
  onCommitLiveText: (text: string) => void;
  onAddBlank: (range: BlankRange) => void;
  onRemoveBlank: (rangeIndex: number) => void;
  onToggleBold: () => void;
}

/**
 * 单一活跃行标题编辑器：仅在当前正在编辑的那 1 行挂载，
 * 非活跃行完全跳过挂载 useTextSelectionBubble 与 TextareaAutosize。
 */
const ActiveOutlineTitleEditor: React.FC<ActiveOutlineTitleEditorProps> = ({
  inputRef,
  isCoarsePointer,
  nodeId,
  isRoot,
  isFocused,
  completed,
  isBold,
  blankedRanges,
  textStyle,
  value,
  placeholder,
  takePendingSelection,
  clearOutlineGoalColumn,
  onChangeText,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onPaste,
  onFocus,
  onBlur,
  onCommitLiveText,
  onAddBlank,
  onRemoveBlank,
  onToggleBold,
}) => {
  const { handleMouseUp, bubble } = useTextSelectionBubble({
    blankedRanges,
    isBold,
    onCommitLiveText,
    onAddBlank,
    onRemoveBlank,
    onToggleBold,
  });

  // 同步聚焦并恢复精确光标/选区偏移（消除首帧闪烁并保证点击字符落点瞬时就位）
  useLayoutEffect(() => {
    if (!isFocused) return;
    const el = inputRef.current;
    if (!el) return;
    if (globalThis.document.activeElement !== el) {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }
    const pending = takePendingSelection(nodeId);
    if (pending !== null) {
      const len = el.value.length;
      const start = Math.max(0, Math.min(pending.start, len));
      const end = Math.max(start, Math.min(pending.end, len));
      el.setSelectionRange(start, end);
    } else {
      clearOutlineGoalColumn();
    }
    // 触屏编辑工具条与输入框同时挂载，按实际排版后的高度滚动。正文换行时也需重新避让。
    if (isCoarsePointer && typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => revealOutlineEditor(el));
      observer.observe(el);
      const viewport = el.closest('.mm-outline-list');
      if (viewport) observer.observe(viewport);
      return () => observer.disconnect();
    }
    const prefersReduced =
      typeof window !== 'undefined' &&
      !!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView?.({
      block: 'nearest',
      behavior: prefersReduced ? 'auto' : 'smooth',
    });
  }, [isFocused, nodeId, inputRef, takePendingSelection, clearOutlineGoalColumn, isCoarsePointer]);

  return (
    <>
      <TextareaAutosize
        ref={inputRef}
        data-mm-outline-input="true"
        className={cn(
          'node-input resize-none overflow-hidden block w-full',
          isRoot && 'root',
          'transition-colors duration-200',
          completed && 'line-through text-muted-foreground',
        )}
        style={{
          ...FLYWEIGHT_TEXT_LAYOUT_STYLE,
          ...textStyle,
        }}
        minRows={1}
        value={value}
        onChange={(e) => {
          clearOutlineGoalColumn();
          onChangeText(e.target.value);
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        onKeyDown={onKeyDown}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onPaste={onPaste}
        onFocus={onFocus}
        onMouseDown={clearOutlineGoalColumn}
        onMouseUp={handleMouseUp}
        onTouchEnd={handleMouseUp}
        onBlur={onBlur}
      />
      {bubble}
    </>
  );
};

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
  const fallbackCaret = useMemo(
    () => (rowEnv ? null : createOutlineCaretController(storeApi)),
    [rowEnv, storeApi],
  );
  const {
    requestOutlineCaret,
    requestOutlineSelection,
    takeOutlineCaret,
    takeOutlineSelection,
    setOutlineGoalColumn,
    getOutlineGoalColumn,
    setOutlineGoalVisual,
    clearOutlineGoalColumn,
  } = rowEnv?.caret ?? fallbackCaret!;

  const {
    updateNode,
    addNode: insertNode,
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

  const addNode = rowEnv?.addNode ?? insertNode;
  const requestEdit = rowEnv?.requestEdit ?? requestOutlineCaret;
  const takeEditRequest = rowEnv?.takeEditRequest;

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
  const localNoteRef = useRef(localNote);
  localNoteRef.current = localNote;
  const isEditingRef = useRef(isEditing);
  isEditingRef.current = isEditing;
  const isEditingNoteRef = useRef(isEditingNote);
  isEditingNoteRef.current = isEditingNote;
  const skipNextBlurCommitRef = useRef(false);
  /** 兄弟调序 DOM 移动期间锁住编辑态，防止浏览器在重排 DOM 时触发瞬态 blur 卸载编辑器 */
  const preserveEditingAcrossMoveRef = useRef(false);
  /** 统一 100ms 尾随 Enter + rAF IME 组合输入守卫（防 120Hz WebKit 选词回车误拆行） */
  const imeGuard = useImeCompositionGuard();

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
  const enterNoteEditing = useCallback(() => {
    setIsEscaped(false);
    setFocusedNodeId(node.id);
    storeApi.getState().setEditingNoteNodeId(node.id);
    isEditingNoteRef.current = true;
    setIsEditingNote(true);
  }, [node.id, setFocusedNodeId, storeApi]);
  const handleOpenEditNote = enterNoteEditing;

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

  const isCoarsePointer = useOutlineCoarsePointer(rowEnv);

  // 触屏选中行只用于阅读与定位，点击文字会直接进入编辑。
  useLayoutEffect(() => {
    if (!isFocused) return;
    const editRequested = takeEditRequest?.(node.id);
    if (isCoarsePointer && !editRequested) return;
    if (
      !isEditing &&
      !isEditingNote &&
      !reciteMode &&
      !multiSelectBlocksEdit &&
      !isEscaped
    ) {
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
  }, [isFocused, isEditing, isEditingNote, reciteMode, multiSelectBlocksEdit, isEscaped, isCoarsePointer, node.id, takeEditRequest]);

  const commitText = useCallback((nextText?: string) => {
    const value = nextText ?? localTextRef.current ?? '';
    const committed = value.trim() === '' ? '' : value;
    if (committed !== (node.text || '')) {
      updateNode(node.id, { text: committed });
    }
  }, [node.id, node.text, updateNode]);

  const commitNote = useCallback((nextNote?: string) => {
    const val = nextNote ?? localNoteRef.current ?? '';
    if (val !== (node.note || '')) {
      updateNode(node.id, { note: val });
    }
  }, [node.id, node.note, updateNode]);

  const closeNoteEditing = useCallback((shouldCommit: boolean) => {
    if (shouldCommit) {
      commitNote(localNoteRef.current);
    }
    isEditingNoteRef.current = false;
    setIsEditingNote(false);
    if (storeApi.getState().editingNoteNodeId === node.id) {
      storeApi.getState().setEditingNoteNodeId(null);
    }
  }, [commitNote, node.id, storeApi]);

  // 显式保存和离开页面时读取本地输入。整图被替换或丢弃时，旧编辑器失效，不能重新写回。
  useLayoutEffect(() => {
    if (!isEditing && !isEditingNote) return;
    const targetNodeId = node.id;
    const commit = (finish = false) => {
      const state = storeApi.getState();
      if (isEditingRef.current && !skipNextBlurCommitRef.current) {
        const raw = localTextRef.current ?? '';
        const committed = raw.trim() === '' ? '' : raw;
        const liveNode = findNodeById(state.document.root, targetNodeId);
        if (liveNode && committed !== (liveNode.text || '')) {
          state.updateNode(targetNodeId, { text: committed });
        }
      }
      if (isEditingNoteRef.current) {
        const val = localNoteRef.current ?? '';
        const liveNode = findNodeById(storeApi.getState().document.root, targetNodeId);
        if (liveNode && val !== (liveNode.note || '')) {
          storeApi.getState().updateNode(targetNodeId, { note: val });
        }
      }
      if (finish) {
        // 撤销/重做后该行仍可能留在原位，不能让旧输入框在下次失焦时复写历史。
        isEditingRef.current = false;
        isEditingNoteRef.current = false;
        setIsEditing(false);
        setIsEditingNote(false);
      }
    };
    const unregister = storeApi.getState().registerInlineEditor(commit);
    return () => {
      if (!unregister()) return;
      // 筛选隐藏 / 父级折叠可能卸载输入框而没有 DOM blur。
      commit();
      const state = storeApi.getState();
      if (isEditing && state.editingNodeId === targetNodeId) state.setEditingNodeId(null);
      if (isEditingNote && state.editingNoteNodeId === targetNodeId) state.setEditingNoteNodeId(null);
    };
  }, [isEditing, isEditingNote, node.id, storeApi]);

  // 严格维持 Single-Active-Editor 不变量：焦点离开本行时立即卸载本行活跃编辑器回到 Flyweight
  useEffect(() => {
    if (!isFocused) {
      if (isEscaped) setIsEscaped(false);
      if (isEditing && !preserveEditingAcrossMoveRef.current) {
        if (!skipNextBlurCommitRef.current) {
          commitText();
        }
        skipNextBlurCommitRef.current = false;
        isEditingRef.current = false;
        setIsEditing(false);
      }
    }
  }, [isFocused, isEscaped, isEditing, commitText]);

  // Esc 保持焦点态：Enter 恢复编辑、再 Esc 清焦点、↑↓ 继续行间导航
  useEffect(() => {
    if (!isEscaped || !isFocused || reciteMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isOutlineCompositionActive(e)) return;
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
        requestEdit(node.id, (node.text || '').length);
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
  }, [isEscaped, isFocused, reciteMode, node.id, node.text, setFocusedNodeId, onNavigate, requestEdit]);

  useLayoutEffect(() => {
    const editor = noteRef.current;
    if (!isEditingNote || !editor) return;
    editor.style.height = 'auto';
    editor.style.height = editor.scrollHeight + 'px';
    // 预览可能含排版过的公式，无法把触点可靠地映射到源码。首次进入默认续写。
    editor.setSelectionRange(editor.value.length, editor.value.length);
    editor.focus();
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

  // 多选时退出标题/备注编辑，避免与批量快捷键冲突
  useEffect(() => {
    if (multiSelectBlocksEdit && isEditing) {
      commitText();
      isEditingRef.current = false;
      setIsEditing(false);
    }
    if (multiSelectBlocksEdit && isEditingNote) {
      closeNoteEditing(true);
    }
  }, [multiSelectBlocksEdit, isEditing, isEditingNote, commitText, closeNoteEditing]);

  const handleRowMouseDown = useCallback((e: React.MouseEvent) => {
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
   * 点击 Flyweight 文本层进入编辑：通过几何坐标命中计算精确字符偏移，
   * 同步挂载 <textarea> 并将光标落到用户点击的那一个字上。
   */
  const handleFlyweightTextClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (e.shiftKey || e.metaKey || e.ctrlKey) return;
      e.stopPropagation();
      const caretOffset = resolveOutlineCaretOffsetFromPoint(
        e.currentTarget,
        localTextRef.current,
        e.clientX,
        e.clientY,
      );
      requestOutlineCaret(node.id, caretOffset);
      onRowSelect(node.id, e);
      if (!isMultiSelectActive && !isSelectMode) {
        setIsEscaped(false);
        setIsEditing(true);
      }
    },
    [isMultiSelectActive, isSelectMode, node.id, onRowSelect, requestOutlineCaret],
  );

  /**
   * 统一合并后的 caret 恢复：目标即本节点且输入框仍挂载时就地恢复；
   * 否则写入 pending caret 交给目标行的聚焦 effect 消费。
   */
  const restoreCaretAfterMerge = useCallback((targetId: string, offset: number) => {
    if (targetId === node.id && inputRef.current) {
      requestOutlineCaret(targetId, offset);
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
      requestEdit(targetId, offset);
    }
  }, [node.id, setFocusedNodeId, requestEdit, requestOutlineCaret, takeOutlineCaret]);

  // 触控工具条与 Tab 走同一条提交路径。行保留同一 textarea，原生选区不随树层级重置。
  const changeIndent = useCallback((outdent: boolean) => {
    clearOutlineGoalColumn();
    // 触控按键不会打断输入法。正在组词的拼音仍留在输入框，避免写进撤销栈。
    if (!imeGuard.isComposingKeyEvent({})) commitText();
    if (isRoot) return;
    if (outdent) {
      const state = storeApi.getState();
      if (!canOutdentOutlineNode(state.document.root, node.id, state.viewRootId)) return;
      outdentNode(node.id);
    } else {
      indentNode(node.id);
    }
    requestAnimationFrame(() => revealOutlineEditor(inputRef.current));
  }, [clearOutlineGoalColumn, commitText, imeGuard, isRoot, storeApi, node.id, indentNode, outdentNode]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.defaultPrevented) return;
    // 中文 IME 组字期间及 compositionend 后 100ms 尾随 Enter 保护窗内严密放行
    if (imeGuard.isComposingKeyEvent(e) || isOutlineCompositionActive(e.nativeEvent)) return;

    const isMod = e.metaKey || e.ctrlKey;
    // Cmd/Ctrl+K 留给全局命令面板
    if (isMod && !e.altKey && !e.shiftKey && (e.key.toLowerCase() === 'k' || e.code === 'KeyK')) {
      return;
    }

    // Alt + Shift + ArrowUp / ArrowDown：调用 Store 原子移动当前兄弟子树，保持焦点与原选区偏移不丢失
    if (
      !isMod &&
      e.altKey &&
      e.shiftKey &&
      (e.key === 'ArrowUp' || e.key === 'ArrowDown')
    ) {
      e.preventDefault();
      e.stopPropagation();
      clearOutlineGoalColumn();
      if (isRoot) return;

      const target = e.currentTarget;
      const selStart = target.selectionStart ?? localText.length;
      const selEnd = target.selectionEnd ?? selStart;
      const committedDraft = localText.trim() === '' ? '' : localText;
      if (committedDraft !== (node.text || '')) {
        commitText(localText);
      }

      const siblingOffset: -1 | 1 = e.key === 'ArrowUp' ? -1 : 1;
      preserveEditingAcrossMoveRef.current = true;
      requestOutlineSelection(node.id, selStart, selEnd);

      const moved = storeApi.getState().moveNodeBySiblingOffset(node.id, siblingOffset);
      if (moved) {
        setFocusedNodeId(node.id);
        setIsEditing(true);
        const restoreSelection = () => {
          const liveInput = inputRef.current;
          if (!liveInput) return;
          if (globalThis.document.activeElement !== liveInput) {
            try {
              liveInput.focus({ preventScroll: true });
            } catch {
              liveInput.focus();
            }
          }
          const len = liveInput.value.length;
          const clampedStart = Math.max(0, Math.min(selStart, len));
          const clampedEnd = Math.max(clampedStart, Math.min(selEnd, len));
          liveInput.setSelectionRange(clampedStart, clampedEnd);
          takeOutlineSelection(node.id);
        };
        restoreSelection();
        requestAnimationFrame(() => {
          preserveEditingAcrossMoveRef.current = false;
          restoreSelection();
        });
      } else {
        preserveEditingAcrossMoveRef.current = false;
        takeOutlineSelection(node.id);
      }
      return;
    }

    // Alt + 1..5 按层级深度整齐收起全树 / Alt + 0 全部展开
    const altCollapseLevel = parseOutlineAltCollapseLevel(e.nativeEvent);
    if (altCollapseLevel !== null) {
      e.preventDefault();
      e.stopPropagation();
      clearOutlineGoalColumn();
      commitText(localText);
      executeOutlineLevelFold(storeApi, altCollapseLevel);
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
      // 结构撤销可能已移除本行。尊重历史快照的焦点，避免异步回跳到旧 ID。
      if (storeApi.getState().focusedNodeId === node.id) requestOutlineCaret(node.id, caret);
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
        addNode(node.id, 0);
      } else {
        enterNoteEditing();
      }
      return;
    }

    // Classic: Shift+Enter opens description. DS: insert an internal newline.
    if (e.shiftKey && e.key === 'Enter') {
      clearOutlineGoalColumn();
      if (keymap === 'classic') {
        e.preventDefault();
        enterNoteEditing();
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
      addNode(node.id, 0);
      return;
    }

    // Enter（无 mod/shift）：行中拆分 / 行末新建同级 / 行首拆出上方空节点
    if (e.key === 'Enter') {
      e.preventDefault();
      clearOutlineGoalColumn();
      const target = e.currentTarget;
      const start = target.selectionStart ?? localText.length;
      const end = target.selectionEnd ?? start;
      const effectiveText =
        start === end ? localText : localText.slice(0, start) + localText.slice(end);
      const offset = start;
      const textLen = effectiveText.length;

      if (offset >= textLen) {
        if (effectiveText !== localText) {
          localTextRef.current = effectiveText;
          setLocalText(effectiveText);
        }
        commitText(effectiveText);
        if (isRoot) {
          addNode(node.id, 0);
        } else if (parentId) {
          addNode(parentId, indexInParent + 1);
        }
        return;
      }

      if (offset === 0 && !isRoot && parentId) {
        if (effectiveText !== localText) {
          localTextRef.current = effectiveText;
          setLocalText(effectiveText);
        }
        commitText(effectiveText);
        if (insertNode(parentId, indexInParent)) {
          storeApi.setState({ focusedNodeId: node.id, selection: [node.id], selectionAnchorId: node.id });
          // 行首插入时复用当前输入框，高度没有改变，但整行已下移。
          requestAnimationFrame(() => revealOutlineEditor(inputRef.current));
        }
        return;
      }

      const newId = splitNode(node.id, offset, effectiveText);
      if (!newId) return;
      const leftText = effectiveText.slice(0, offset);
      localTextRef.current = leftText;
      setLocalText(leftText);
      skipNextBlurCommitRef.current = true;
      setIsEditing(false);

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
        requestEdit(newId, 0);
      }
      return;
    }

    if (e.key === 'Tab') {
      e.preventDefault();
      changeIndent(e.shiftKey);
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
            requestEdit(
              continuityTargetId,
              e.key === 'Backspace' ? (targetNode.text || '').length : 0,
            );
            storeApi.setState({
              focusedNodeId: continuityTargetId, selection: [continuityTargetId], selectionAnchorId: continuityTargetId,
            });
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

    // 单行输入框的原生 ↑↓ 会先跳到行首/末，导致第一次按键无法跨行且丢失目标列。
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !(e.metaKey || e.ctrlKey || e.altKey || e.shiftKey)) {
      const direction = e.key === 'ArrowUp' ? 'up' : 'down';
      const target = e.currentTarget;
      const start = target.selectionStart;
      if (start !== target.selectionEnd || !(direction === 'up' ? prevVisibleNodeId : nextVisibleNodeId)) return;
      if (!shouldNavigateAcrossOutlineNode(localText, start, direction)) return;

      const navigate = () => {
        if (!target.isConnected || globalThis.document.activeElement !== target) return;
        if (target.selectionStart !== start || target.selectionEnd !== start) return;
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
        onNavigate(node.id, direction, goal);
      };

      const style = window.getComputedStyle(target);
      const singleLineHeight =
        parseFloat(style.lineHeight) + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const height = target.scrollHeight;
      if (height > 0 && height <= Math.ceil(singleLineHeight)) {
        e.preventDefault();
        navigate();
      } else {
        // 软换行或多行先交给浏览器，光标未移动再跨节点。
        requestAnimationFrame(navigate);
      }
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
  }, [
    isRoot,
    parentId,
    indexInParent,
    node,
    hasChildren,
    localText,
    insertNode,
    addNode,
    setFocusedNodeId,
    changeIndent,
    deleteNode,
    commitText,
    toggleCollapse,
    collapseAll,
    expandAll,
    collapseSubtree,
    expandSubtree,
    onNavigate,
    onZoomIn,
    onZoomOut,
    multiSelectBlocksEdit,
    onBatchIndent,
    onBatchOutdent,
    onBatchDelete,
    nextVisibleNodeId,
    prevVisibleNodeId,
    splitNode,
    mergeWithPrevious,
    mergeNextIntoCurrent,
    restoreCaretAfterMerge,
    storeApi,
    keymap,
    updateNode,
    clearOutlineGoalColumn,
    requestOutlineCaret,
    requestEdit,
    requestOutlineSelection,
    takeOutlineCaret,
    takeOutlineSelection,
    getOutlineGoalColumn,
    setOutlineGoalColumn,
    setOutlineGoalVisual,
    enterNoteEditing,
    imeGuard,
  ]);

  /**
   * 粘贴语义（E01 C0.2）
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

  const returnToTitle = () => {
    if (inputRef.current) inputRef.current.focus();
    else requestEdit(node.id, localTextRef.current.length);
  };

  const handleNoteKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (imeGuard.isComposingKeyEvent(e) || isOutlineCompositionActive(e.nativeEvent)) return;

    if (e.key === 'Escape') {
      e.preventDefault();
      closeNoteEditing(true);
      returnToTitle();
      return;
    }

    if (e.key === 'Backspace' && localNote === '') {
      e.preventDefault();
      closeNoteEditing(false);
      updateNode(node.id, { note: undefined });
      returnToTitle();
      return;
    }

    if (e.key === 'ArrowUp' && noteRef.current?.selectionStart === 0) {
      e.preventDefault();
      closeNoteEditing(true);
      returnToTitle();
    }
  };

  const handleEditorChangeText = useCallback((next: string) => {
    localTextRef.current = next;
    setLocalText(next);
    // 桌面阅读时也会聚焦标题。只有真正输入后才需要拦住外部刷新。
    const state = storeApi.getState();
    if (state.editingNodeId !== node.id) state.setEditingNodeId(node.id);
  }, [node.id, storeApi]);

  const handleEditorFocus = useCallback(() => {
    // 撤销、拆分等卸载旧输入框时可能不会派发 blur，跳过提交仅对旧编辑会话有效。
    skipNextBlurCommitRef.current = false;
    isEditingRef.current = true;
    setIsEditing(true);
  }, []);

  const handleEditorBlur = useCallback(() => {
    if (preserveEditingAcrossMoveRef.current) {
      return;
    }
    // 部分移动输入法失焦时不再发送 compositionend，避免下一次编辑一直被拦截。
    if (imeGuard.isComposingKeyEvent({})) imeGuard.onCompositionEnd();
    isEditingRef.current = false;
    setIsEditing(false);
    if (skipNextBlurCommitRef.current) {
      skipNextBlurCommitRef.current = false;
      return;
    }
    commitText();
  }, [commitText, imeGuard]);

  const indentLevel = isRoot ? 0 : level;
  const visualIndentLevel = Math.min(indentLevel, MAX_VISUAL_OUTLINE_LEVEL);
  const calcIndentOffset = (lvl: number, extraPx = 0): string => {
    const capped = Math.min(Math.max(0, lvl), MAX_VISUAL_OUTLINE_LEVEL);
    return `calc(var(--mm-outline-base-pad, ${BASE_PADDING}px) + ${capped} * var(--mm-indent-width, ${LEVEL_INDENT}px)${extraPx > 0 ? ` + ${extraPx}px` : ''})`;
  };
  const paddingLeftCss = calcIndentOffset(isCoarsePointer ? indentLevel - 1 : indentLevel);
  const isTaskNode = Boolean(node.style?.showCheckbox) || node.completed !== undefined;
  const collapsedDescendantCount =
    !isRoot && hasChildren && isCollapsed ? countDescendants(node) : 0;
  const hasBlankRanges = Boolean(node.blankedRanges && node.blankedRanges.length > 0);
  const placeholderText = isRoot ? t('placeholder.root') : t('placeholder.node');
  const hasTrailingNewline = localText.endsWith('\n');

  const textStyle = useMemo<OutlineAutosizeCompatibleStyle>(
    () => ({
      color: node.style?.textColor,
      fontWeight: node.style?.fontWeight === 'bold' ? 'bold' : 'normal',
      fontStyle: node.style?.fontStyle === 'italic' ? 'italic' : undefined,
      textDecoration:
        node.style?.textDecoration && node.style.textDecoration !== 'none'
          ? node.style.textDecoration
          : undefined,
      fontSize:
        node.style?.headingLevel === 'h1'
          ? '22px'
          : node.style?.headingLevel === 'h2'
            ? '18px'
            : node.style?.headingLevel === 'h3'
              ? '16px'
              : undefined,
    }),
    [
      node.style?.textColor,
      node.style?.fontWeight,
      node.style?.fontStyle,
      node.style?.textDecoration,
      node.style?.headingLevel,
    ],
  );

  const flyweightStyle = useMemo<React.CSSProperties>(
    () => ({
      ...FLYWEIGHT_TEXT_LAYOUT_STYLE,
      ...textStyle,
    }),
    [textStyle],
  );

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
      data-outline-escaped={isEscaped || undefined}
      className={clsx(
        // Both outline-* classes are semantic. Tailwind's merger drops the row layout.
        "outline-node-row group",
        isCoarsePointer && !isRoot && "outline-touch-row",
        isFocused && "focused",
        isSelected && "selected",
        isDropTarget && dropPosition === 'inside' && 'drop-inside',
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
      {/* 缩进参考线 */}
      {!isRoot && visualIndentLevel > 0 && Array.from({ length: visualIndentLevel }).map((_, i) => {
        return (
          <div
            key={i}
            className={cn('indent-guide', focusGuideIndex === i && 'focus-path')}
            style={{ left: calcIndentOffset(i, 9) }}
          />
        );
      })}

      {/* 拖拽指示器 */}
      {isDropTarget && dropPosition === 'before' && !isBeingDragged && (
        <>
          <div
            className="drop-indicator"
            style={{
              top: 0,
              left: calcIndentOffset(projectedLevel ?? level, 9)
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
                left: calcIndentOffset(projectedLevel, 9),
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
        style={{ paddingLeft: paddingLeftCss }}
      >
        {!isRoot && indentLevel > MAX_VISUAL_OUTLINE_LEVEL && (
          <span
            className="outline-deep-level-badge"
            data-testid="outline-deep-level-badge"
            aria-hidden="true"
          >
            {t('outline.dropLevelBadge', {
              level: indentLevel,
              defaultValue: 'L{{level}}',
            })}
          </span>
        )}
        {!isRoot && !reciteMode && !isCoarsePointer && (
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
            "outline-fold-slot w-[18px] h-[18px] flex items-center justify-center",
            (isRoot || reciteMode) && "-ml-[18px]",
            isCoarsePointer && !hasChildren && "hidden"
          )}
        >
          {!isRoot && hasChildren && (
            <button
              type="button"
              {...(isCoarsePointer && !reciteMode ? { ...attributes, ...listeners, ref: setActivatorNodeRef } : {})}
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
              title={`${isCollapsed ? t('actions.expand') : t('actions.collapse')} · ${
                isMacOS()
                  ? t('outlineV2.collapseToggleHint', { defaultValue: '⌥ 子树 · ⌘ 折叠到此层级' })
                  : t('outlineV2.collapseToggleHintWin', { defaultValue: 'Alt 子树 · Ctrl 折叠到此层级' })
              }`}
            >
              <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round" className="transition-transform">
                <polyline points="9 18 15 12 9 6"></polyline>
              </svg>
              {isCoarsePointer && isCollapsed && collapsedDescendantCount > 0 && (
                <span className="text-xs tabular-nums">{collapsedDescendantCount}</span>
              )}
            </button>
          )}
        </div>

        {/* 节点 Bullet / 任务 checkbox */}
        {!isRoot && (!isCoarsePointer || !hasChildren || isTaskNode) && (
          <div
            className="node-bullet-container"
            {...(!reciteMode && isCoarsePointer && !hasChildren ? { ...attributes, ...listeners, ref: setActivatorNodeRef } : {})}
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
        {!isRoot && !isCoarsePointer && hasChildren && isCollapsed && collapsedDescendantCount > 0 && (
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
        <span className={clsx('flex-shrink-0 text-base leading-none',
          isCoarsePointer ? 'flex h-[var(--touch-target-size,44px)] items-center' : 'pt-[5px]',
        )}>
          {node.style.icon}
        </span>
      )}

      {/* 内容区域：仅当前正在编辑的行挂载 ActiveOutlineTitleEditor，其余走 Flyweight 零开销展示 */}
      <div
        className="flex-1 flex flex-col min-w-0 pr-2 pl-1.5 justify-center"
        onClick={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey) return;
          if (isSelectMode || isMultiSelectActive || reciteMode) return;
          requestOutlineCaret(node.id, localTextRef.current.length);
          setIsEscaped(false);
          setIsEditing(true);
          setFocusedNodeId(node.id);
        }}
      >
        {reciteMode ? (
          <BlankedText
            text={node.text || placeholderText}
            blankedRanges={node.blankedRanges || []}
            revealedIndices={revealedForNode}
            reciteMode={reciteMode}
            onRevealBlank={(rangeIndex) => revealBlank(node.id, rangeIndex)}
            onBlanksPresented={(rangeIndices) => markBlanksPresented(node.id, rangeIndices)}
            onAddBlank={handleAddBlank}
            onRemoveBlank={handleRemoveBlank}
            className={cn(
              "node-input block w-full cursor-default select-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={flyweightStyle}
          />
        ) : isEditing ? (
          <ActiveOutlineTitleEditor
            inputRef={inputRef}
            isCoarsePointer={isCoarsePointer}
            nodeId={node.id}
            isRoot={isRoot}
            isFocused={isFocused}
            completed={node.completed}
            isBold={node.style?.fontWeight === 'bold'}
            blankedRanges={node.blankedRanges}
            textStyle={textStyle}
            value={localText}
            placeholder={placeholderText}
            takePendingSelection={takeOutlineSelection}
            clearOutlineGoalColumn={clearOutlineGoalColumn}
            onChangeText={handleEditorChangeText}
            onKeyDown={handleKeyDown}
            onCompositionStart={imeGuard.onCompositionStart}
            onCompositionEnd={imeGuard.onCompositionEnd}
            onPaste={handlePaste}
            onFocus={handleEditorFocus}
            onBlur={handleEditorBlur}
            onCommitLiveText={handleCommitLiveText}
            onAddBlank={handleAddBlank}
            onRemoveBlank={handleRemoveBlank}
            onToggleBold={toggleBold}
          />
        ) : !containsLatex(localText || '') && !showTextHighlight ? (
          <div
            data-outline-flyweight="true"
            className={cn(
              "node-input block w-full cursor-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={flyweightStyle}
            onClick={handleFlyweightTextClick}
          >
            {hasBlankRanges ? (
              <BlankedText
                text={localText || placeholderText}
                blankedRanges={node.blankedRanges || []}
                revealedIndices={revealedForNode}
                reciteMode={false}
                allowSelectionActions={false}
                isBold={node.style?.fontWeight === 'bold'}
                className="select-text"
                style={{ backgroundColor: textHighlightBg }}
              />
            ) : localText ? (
              <>
                <span
                  className="outline-text-highlight select-text"
                  style={{ backgroundColor: textHighlightBg }}
                >
                  {localText}
                </span>
                {hasTrailingNewline && <br aria-hidden="true" data-trailing-newline="true" />}
              </>
            ) : (
              <span className="text-[var(--mm-text-muted)] opacity-60 select-none">
                {placeholderText}
              </span>
            )}
          </div>
        ) : (
          <div
            data-outline-flyweight="true"
            className={cn(
              "node-input block w-full cursor-text",
              isRoot && "root",
              "transition-colors duration-200",
              node.completed && "line-through text-muted-foreground"
            )}
            style={flyweightStyle}
            onClick={handleFlyweightTextClick}
          >
            <span
              className="outline-text-highlight"
              style={{ backgroundColor: textHighlightBg }}
            >
              {containsLatex(localText) ? (
                <InlineLatex text={localText || placeholderText} />
              ) : localText ? (
                <SearchHighlightedText text={localText} query={searchQuery} enabled={showTextHighlight} />
              ) : (
                <span className="text-[var(--mm-text-muted)] opacity-60 select-none">{placeholderText}</span>
              )}
            </span>
          </div>
        )}
        {node.note && !isEditingNote && (
          <div
            className={cn(
              "node-note px-[6px] pb-1 text-ui text-[var(--mm-text-secondary)] whitespace-pre-wrap cursor-text",
              descriptionPreview === 'first-line' && 'node-note-first-line',
            )}
            onClick={(e) => {
              e.stopPropagation();
              if (!reciteMode && !isSelectMode) enterNoteEditing();
            }}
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
            aria-label={t('placeholder.note')}
            value={localNote}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => {
              localNoteRef.current = e.target.value;
              setLocalNote(e.target.value);
            }}
            onKeyDown={handleNoteKeyDown}
            onCompositionStart={imeGuard.onCompositionStart}
            onCompositionEnd={imeGuard.onCompositionEnd}
            onBlur={() => {
              if (imeGuard.isComposingKeyEvent({})) imeGuard.onCompositionEnd();
              closeNoteEditing(true);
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

      {isEditing && isFocused && isCoarsePointer && !multiSelectBlocksEdit && !reciteMode &&
        rowEnv?.touchEditHostRef?.current && createPortal(
          <div
            className="outline-touch-edit-bar"
            role="group"
            aria-label={t('touchEdit.title')}
            onPointerDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); }}
            onClick={(e) => e.stopPropagation()}
          >
            <DsButton variant="ghost" disabled={level < 2} onClick={() => changeIndent(true)}>
              <TextOutdent size={18} />{t('outline.outdent')}
            </DsButton>
            <DsButton variant="ghost" disabled={isRoot || indexInParent < 1} onClick={() => changeIndent(false)}>
              <TextIndent size={18} />{t('outline.indent')}
            </DsButton>
            <DsButton variant="ghost" onClick={() => inputRef.current?.blur()}>
              <Check size={18} weight="bold" />{t('touchEdit.done')}
            </DsButton>
          </div>,
          rowEnv.touchEditHostRef.current,
        )}

      {/* 多选复用「更多」的触控位置，保持标题和备注原有换行。点击由行统一处理。 */}
      {!isRoot && !reciteMode && isSelectMode && (
        <DsButton
          variant="ghost"
          size="icon"
          role="checkbox"
          aria-label={node.text || placeholderText}
          aria-checked={isSelected}
          className="outline-select-toggle"
        >
          {isSelected ? <CheckCircle size={22} weight="fill" /> : <Circle size={22} />}
        </DsButton>
      )}

      {/* 悬停操作栏 */}
      {!isRoot && !reciteMode && !isSelectMode && (
        <div className="node-actions">
          {!isCoarsePointer && (
            <>
              <DsButton variant="ghost"
                className="action-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  addNode(node.id, 0);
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
            </>
          )}
          <OutlineNodeMenu
            node={node}
            isRoot={isRoot}
            parentId={parentId}
            indexInParent={indexInParent}
            keymap={keymap}
            onZoomIn={onZoomIn}
            onEditNote={handleOpenEditNote}
            onOpenResourcePicker={onOpenResourcePicker}
            onEnterSelectModeForNode={onEnterSelectMode}
          />
        </div>
      )}

      {/* 下方拖拽指示器 */}
      {isDropTarget && dropPosition !== 'before' && !isBeingDragged && (
        <>
          <div
            className="drop-indicator"
            style={{
              bottom: 0,
              top: 'auto',
              left: calcIndentOffset(projectedLevel ?? level, 9)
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
                left: calcIndentOffset(projectedLevel, 9),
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

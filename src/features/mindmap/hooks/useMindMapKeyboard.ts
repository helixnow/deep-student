/**
 * 思维导图画布键盘导航与操作 Hook
 *
 * 当节点被选中（focusedNodeId != null）且不在编辑模式时，
 * 处理方向键导航、节点增删、折叠展开等快捷键。
 */

import { useEffect, useCallback, useRef, type RefObject } from 'react';
import { useMindMapStore } from '../store';
import { useMindMapIsActive } from '../MindMapActiveContext';
import { collectTopLevelNodeIds, flattenVisibleNodes } from '../utils/node/traverse';
import { findNodeById, findParentNode } from '../utils/node/find';
import type { MindMapNode, NodeStyle } from '../types';
import { findNextUnrevealedBlank } from '../utils/reciteNavigation';
import {
  findSpatialMindMapNeighbor,
  getMindMapPreferences,
} from '../utils/mindmapPreferences';
import { eventMatchesShortcut } from '../constants/shortcuts';

// ============================================================================
// Type-to-Edit 一次性同步队列（消除 rAF 吞字与误写 document.activeElement）
// ============================================================================

const TYPE_TO_EDIT_TTL_MS = 2000;

interface PendingTypeToEdit {
  nodeId: string;
  text: string;
  updatedAt: number;
}

let pendingTypeToEdit: PendingTypeToEdit | null = null;

function enqueuePendingTypeToEditChar(nodeId: string, char: string): void {
  const now = Date.now();
  if (
    pendingTypeToEdit &&
    pendingTypeToEdit.nodeId === nodeId &&
    now - pendingTypeToEdit.updatedAt < TYPE_TO_EDIT_TTL_MS
  ) {
    pendingTypeToEdit = {
      nodeId,
      text: pendingTypeToEdit.text + char,
      updatedAt: now,
    };
  } else {
    pendingTypeToEdit = { nodeId, text: char, updatedAt: now };
  }
}

/**
 * 消费目标节点暂存的 Type-to-Edit 初始字符（支持 16ms 内快打累积多字符）。
 * 由 NodeContent 进入编辑态时同步调用，避免 rAF 延迟竞态与跨组件篡改 activeElement。
 */
export function consumePendingTypeToEditChar(nodeId: string): string | null {
  if (!pendingTypeToEdit) return null;
  if (Date.now() - pendingTypeToEdit.updatedAt >= TYPE_TO_EDIT_TTL_MS) {
    pendingTypeToEdit = null;
    return null;
  }
  if (pendingTypeToEdit.nodeId !== nodeId) return null;
  const text = pendingTypeToEdit.text;
  pendingTypeToEdit = null;
  return text;
}

/** 清空未消费的 Type-to-Edit 队列 */
export function clearPendingTypeToEditChar(nodeId?: string): void {
  if (!pendingTypeToEdit) return;
  if (nodeId === undefined || pendingTypeToEdit.nodeId === nodeId) {
    pendingTypeToEdit = null;
  }
}

const ESCAPE_OVERLAY_TARGET_SELECTOR =
  '[role="menu"], [role="dialog"], .mm-settings-popover, [data-testid="mm-context-menu"], [data-testid="mm-image-lightbox"]';

const ESCAPE_OPEN_OVERLAY_SELECTOR =
  '[role="menu"][data-state="open"], .mm-settings-popover, [data-testid="mm-context-menu"], [data-testid="mm-image-lightbox"], [role="dialog"][aria-modal="true"]';

const GLOBAL_BLOCKING_OVERLAY_SELECTOR =
  '[data-wb-apps-open="true"], [role="dialog"][aria-modal="true"]';

function isBlockedByGlobalOverlay(target: HTMLElement | null): boolean {
  if (target?.closest?.(GLOBAL_BLOCKING_OVERLAY_SELECTOR)) {
    return true;
  }
  const doc = typeof window !== 'undefined' ? window.document : null;
  if (doc?.querySelector(GLOBAL_BLOCKING_OVERLAY_SELECTOR)) {
    return true;
  }
  return false;
}

function isEscapeBlockedByOverlay(target: HTMLElement | null): boolean {
  if (target?.closest?.(ESCAPE_OVERLAY_TARGET_SELECTOR)) {
    return true;
  }
  const doc = typeof window !== 'undefined' ? window.document : null;
  if (doc?.querySelector(ESCAPE_OPEN_OVERLAY_SELECTOR)) {
    return true;
  }
  return false;
}

// ============================================================================
// Hook
// ============================================================================

export interface UseMindMapKeyboardOptions {
  /**
   * 空间导航的 DOM 查询范围。分屏/多实例同时挂载多套画布时，
   * 必须限定在本实例容器内，否则 `.react-flow__node` 全局查询会把
   * 相邻画布的节点当成空间邻居（跨实例串扰）。
   */
  containerRef?: RefObject<HTMLElement | null>;
}

export function useMindMapKeyboard(options?: UseMindMapKeyboardOptions): void {
  const containerRef = options?.containerRef;
  // ★ 标签页保活：非活跃实例不得响应全局按键，否则每个挂载实例都会处理一次。
  const isActive = useMindMapIsActive();
  const focusedNodeId = useMindMapStore(s => s.focusedNodeId);
  const editingNodeId = useMindMapStore(s => s.editingNodeId);
  const editingNoteNodeId = useMindMapStore(s => s.editingNoteNodeId);
  const selection = useMindMapStore(s => s.selection);
  const document = useMindMapStore(s => s.document);
  const setFocusedNodeId = useMindMapStore(s => s.setFocusedNodeId);
  const setEditingNodeId = useMindMapStore(s => s.setEditingNodeId);
  const setSelection = useMindMapStore(s => s.setSelection);
  const addNode = useMindMapStore(s => s.addNode);
  const deleteNodes = useMindMapStore(s => s.deleteNodes);
  // moveNode 单节点版已由 moveNodes 批量版覆盖（Cmd+↑↓ 支持整选中集移动）
  const moveNodes = useMindMapStore(s => s.moveNodes);
  const indentNodes = useMindMapStore(s => s.indentNodes);
  const outdentNodes = useMindMapStore(s => s.outdentNodes);
  // store 并行迭代中的新 action：存在则优先使用，不存在则本地回退计算
  const selectAllVisible = useMindMapStore(
    s => (s as unknown as { selectAllVisible?: () => void }).selectAllVisible,
  );
  // store 并行迭代中的新 action（W01）：duplicateNodes(nodeIds) → 新节点 id 数组 | null
  const duplicateNodes = useMindMapStore(
    s => (s as unknown as { duplicateNodes?: (nodeIds: string[]) => string[] | null }).duplicateNodes,
  );
  const toggleCollapse = useMindMapStore(s => s.toggleCollapse);
  const collapseAll = useMindMapStore(s => s.collapseAll);
  const expandAll = useMindMapStore(s => s.expandAll);
  const updateNode = useMindMapStore(s => s.updateNode);
  const setEditingNoteNodeId = useMindMapStore(s => s.setEditingNoteNodeId);
  const undo = useMindMapStore(s => s.undo);
  const redo = useMindMapStore(s => s.redo);
  const save = useMindMapStore(s => s.save);
  const reciteMode = useMindMapStore(s => s.reciteMode);
  const revealedBlanks = useMindMapStore(s => s.revealedBlanks);
  const revealBlank = useMindMapStore(s => s.revealBlank);
  const setReciteMode = useMindMapStore(s => s.setReciteMode);
  const viewRootId = useMindMapStore(s => s.viewRootId);
  const setViewRootId = useMindMapStore(s => s.setViewRootId);

  const lastCompositionEndAtRef = useRef<number>(0);

  useEffect(() => {
    if (!isActive || !editingNodeId) {
      clearPendingTypeToEditChar();
    }
  }, [isActive, editingNodeId]);

  useEffect(() => () => clearPendingTypeToEditChar(), []);

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    const tagName = target?.tagName ?? '';
    const isMod = e.metaKey || e.ctrlKey;
    const lowerKey = e.key.toLowerCase();
    // Cmd/Ctrl+K 始终留给全局命令面板/应用搜索，导图画布绝不消费或产生副作用
    if (isMod && !e.altKey && !e.shiftKey && (lowerKey === 'k' || e.code === 'KeyK')) {
      return;
    }
    // 全局命令面板 / AppsPanel / 模态框打开期间屏蔽全部画布键盘操作（含 Delete/Backspace/Ctrl+A）
    if (isBlockedByGlobalOverlay(target)) {
      return;
    }
    const isTextInputContext =
      tagName === 'INPUT' || tagName === 'TEXTAREA' || Boolean(target?.isContentEditable);

    // 中文等 IME 组字键：在「选中节点 + 非编辑态 + 非输入控件 + 非背诵」时放行进入编辑，
    // 让 NodeContent 的 textarea 立即挂载聚焦承接后续组字；其它场景严格忽略，避免误触发快捷键。
    const isImeComposing = e.isComposing || e.key === 'Process' || e.keyCode === 229;
    if (isImeComposing) {
      if (
        focusedNodeId &&
        !editingNodeId &&
        !editingNoteNodeId &&
        !reciteMode &&
        !isTextInputContext &&
        !isMod &&
        !e.altKey
      ) {
        setEditingNodeId(focusedNodeId);
      }
      return;
    }

    // Safari / WKWebView 在 compositionend 同帧内可能补发 Enter/Tab/Escape keydown，做 100ms 守卫
    if (
      (e.key === 'Enter' || e.key === 'Tab' || e.key === 'Escape') &&
      Date.now() - lastCompositionEndAtRef.current < 100
    ) {
      return;
    }

    // 辅助：处理快捷键后阻止冒泡，防止命令系统重复处理
    const handled = () => { e.stopPropagation(); };

    // ── 全局快捷键（即使在编辑模式也生效） ──

    // Cmd+S → 保存（用 lowerKey，避免 Caps Lock 下失效）
    if (isMod && lowerKey === 's') {
      e.preventDefault();
      handled();
      void save();
      return;
    }

    // Cmd/Ctrl+Z / Shift+Z / Y → 全局撤销重做（不依赖节点焦点）
    if (isMod && lowerKey === 'z') {
      if (isTextInputContext || editingNodeId || editingNoteNodeId) {
        return;
      }
      e.preventDefault();
      handled();
      if (e.shiftKey) {
        redo();
      } else {
        undo();
      }
      return;
    }

    if (isMod && lowerKey === 'y') {
      if (isTextInputContext || editingNodeId || editingNoteNodeId) {
        return;
      }
      e.preventDefault();
      handled();
      redo();
      return;
    }

    // Escape → 退出编辑 / 退出背诵 / 取消选中
    // 搜索栏 Esc 由 MindMapContentView 在 window capture 阶段优先处理并 stopPropagation，
    // 本 listener 挂在 document 冒泡，搜索打开时不会走到这里。
    // 节点编辑态的 Esc 由 NodeContent 的 textarea 就地处理（恢复 draft + stopPropagation），
    // 正常不会冒泡到 document；下面的 editingNodeId 分支仅是兜底
    // （编辑态残留但焦点已不在 textarea 的异常场景），不会抢跑吞掉 draft。
    if (e.key === 'Escape') {
      // 编辑态 Esc：交给 NodeContent / 备注 textarea 就地恢复 draft（capture 下
      // 本 listener 先于 target，不得在此清 editingNodeId 抢跑）。
      if (isTextInputContext || editingNodeId || editingNoteNodeId) return;
      // 浮层/菜单/弹窗/灯箱处于打开状态时放行 Escape，优先收起浮层而非先清节点选中态
      if (isEscapeBlockedByOverlay(target)) return;
      // 无背诵/选中/焦点时导图对 Esc 无事可做：放行给外层
      // （工作台窗口、命令系统等），不得 preventDefault/stopPropagation 吞掉。
      // 背诵 Esc 优先由 MindMapContentView window capture 处理；此处作兜底。
      const hasEscapeTarget =
        reciteMode || !!focusedNodeId || selection.length > 0;
      if (!hasEscapeTarget) return;
      e.preventDefault();
      handled();
      if (reciteMode) {
        setReciteMode(false);
      } else {
        setFocusedNodeId(null);
        setSelection([]);
      }
      return;
    }

    // Type-to-Edit 快打保护：编辑态刚激活但 textarea 尚未消费首字符时，把紧随字符并入队列，避免吞字
    if (
      editingNodeId &&
      !editingNoteNodeId &&
      !isTextInputContext &&
      pendingTypeToEdit &&
      pendingTypeToEdit.nodeId === editingNodeId &&
      e.key.length === 1 &&
      e.key !== ' ' &&
      !e.altKey &&
      !isMod
    ) {
      e.preventDefault();
      handled();
      enqueuePendingTypeToEditChar(editingNodeId, e.key);
      return;
    }

    // ── 编辑模式下，其余快捷键交给 input/textarea 处理 ──
    if (editingNodeId || editingNoteNodeId) return;

    // ── 如果焦点在输入控件上，跳过 ──
    if (isTextInputContext) return;

    // Cmd+A → 全选可见节点（不依赖焦点；背诵模式下禁用编辑类选择）
    if (isMod && lowerKey === 'a' && !reciteMode) {
      e.preventDefault();
      handled();
      if (typeof selectAllVisible === 'function') {
        // store 新增的 selectAllVisible（并行迭代中），存在则直接使用
        selectAllVisible();
      } else {
        // 回退：本地展平可见节点（不含根，与 cut/delete 的根保护语义一致）
        const visibleIds = flattenVisibleNodes(document.root)
          .map((entry) => entry.node.id)
          .filter((id) => id !== document.root.id);
        if (visibleIds.length > 0) {
          setSelection(visibleIds);
          if (!focusedNodeId) setFocusedNodeId(visibleIds[0]);
        }
      }
      return;
    }

    // ── 无选中节点时，跳过 ──
    if (!focusedNodeId) return;

    // ── 背诵模式下：仅允许导航和折叠/展开，屏蔽所有编辑操作 ──
    if (reciteMode) {
      const root = document.root;
      const visibleNodes = flattenVisibleNodes(root);
      const currentIndex = visibleNodes.findIndex(n => n.node.id === focusedNodeId);

      switch (e.key) {
        case 'ArrowUp': {
          e.preventDefault();
          handled();
          if (currentIndex > 0) {
            setFocusedNodeId(visibleNodes[currentIndex - 1].node.id);
          }
          return;
        }
        case 'ArrowDown': {
          e.preventDefault();
          handled();
          if (currentIndex < visibleNodes.length - 1) {
            setFocusedNodeId(visibleNodes[currentIndex + 1].node.id);
          }
          return;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          handled();
          const node = findNodeById(root, focusedNodeId);
          if (node && node.children.length > 0 && !node.collapsed) {
            toggleCollapse(focusedNodeId);
          } else {
            const parent = findParentNode(root, focusedNodeId);
            if (parent) setFocusedNodeId(parent.id);
          }
          return;
        }
        case 'ArrowRight': {
          e.preventDefault();
          handled();
          const node = findNodeById(root, focusedNodeId);
          if (node && node.collapsed) {
            toggleCollapse(focusedNodeId);
          } else if (node && node.children.length > 0) {
            setFocusedNodeId(node.children[0].id);
          }
          return;
        }
        case 'Enter':
        case ' ': {
          e.preventDefault();
          handled();
          const target = findNextUnrevealedBlank(
            visibleNodes.map((entry) => entry.node),
            focusedNodeId,
            revealedBlanks,
          );
          if (target) {
            setFocusedNodeId(target.nodeId);
            revealBlank(target.nodeId, target.rangeIndex);
          }
          return;
        }
        default:
          // 背诵模式下屏蔽其他所有按键（Tab、Delete、F2 等）
          return;
      }
    }

    const root = document.root;
    const visibleNodes = flattenVisibleNodes(root);
    const currentIndex = visibleNodes.findIndex(n => n.node.id === focusedNodeId);
    const preferences = getMindMapPreferences();

    const focusSpatialNeighbor = (direction: 'up' | 'down' | 'left' | 'right'): boolean => {
      if (preferences.canvasNavigation !== 'spatial') return false;
      // ★ 查询范围限定本实例容器：分屏双画布下全局查询会把另一实例的
      // 节点当成候选邻居，导致焦点跳进别的导图。
      const queryRoot: ParentNode = containerRef?.current ?? globalThis.document;
      const escaped = typeof CSS?.escape === 'function' ? CSS.escape(focusedNodeId) : focusedNodeId;
      const current = queryRoot.querySelector<HTMLElement>(`.react-flow__node[data-id="${escaped}"]`);
      if (!current) return false;
      const candidates = Array.from(queryRoot.querySelectorAll<HTMLElement>('.react-flow__node[data-id]'))
        .filter((element) => element !== current && !!element.dataset.id)
        .map((element) => ({ id: element.dataset.id!, rect: element.getBoundingClientRect() }));
      const nextId = findSpatialMindMapNeighbor(current.getBoundingClientRect(), candidates, direction);
      if (!nextId) return false;
      setFocusedNodeId(nextId);
      return true;
    };

    /**
     * Cmd/Alt+↑/↓ 批量上移/下移：作用于整个选中集（无多选时只动焦点节点）。
     * 选中集须同父才做块移动（非连续选中会被聚拢成块）；
     * 跨父级多选时退化为仅移动焦点节点。
     */
    const moveFocusedOrSelection = (direction: 'up' | 'down') => {
      const targetIds = selection.length > 0 ? selection : [focusedNodeId];
      let ids = collectTopLevelNodeIds(root, targetIds, { excludeRoot: true });
      if (ids.length === 0) return;
      let parent = findParentNode(root, ids[0]);
      if (!parent) return;
      let indices = ids.map((id) => parent!.children.findIndex((c) => c.id === id));
      if (indices.some((i) => i < 0)) {
        parent = findParentNode(root, focusedNodeId);
        if (!parent) return;
        const idx = parent.children.findIndex((c) => c.id === focusedNodeId);
        if (idx < 0) return;
        ids = [focusedNodeId];
        indices = [idx];
      }
      const ordered = ids
        .map((id, i) => ({ id, index: indices[i] }))
        .sort((a, b) => a.index - b.index);
      const sortedIds = ordered.map((entry) => entry.id);
      const minIdx = ordered[0].index;
      const maxIdx = ordered[ordered.length - 1].index;
      if (direction === 'up') {
        if (minIdx > 0) moveNodes(sortedIds, parent.id, minIdx - 1);
      } else if (maxIdx < parent.children.length - 1) {
        moveNodes(sortedIds, parent.id, maxIdx + 2);
      }
    };

    // Fold is independent from zoom in both keymaps.
    if (e.altKey && (e.key === '[' || e.key === ']')) {
      e.preventDefault();
      handled();
      if (e.shiftKey) {
        if (e.key === '[') collapseAll();
        else expandAll();
        return;
      }
      const node = findNodeById(root, focusedNodeId);
      if (node?.children.length && ((e.key === '[' && !node.collapsed) || (e.key === ']' && node.collapsed))) {
        toggleCollapse(focusedNodeId);
      }
      return;
    }

    // ── Alt+方向键（常见导图软件惯例，两种键位方案共用；C4） ──
    // Alt+↑/↓ 同级上移/下移；Alt+←/→ 反缩进/缩进（画布侧 outdent/indent 等价，
    // 大纲语义由 OutlineView 自行处理编辑态）
    if (!isMod && e.altKey && !e.shiftKey) {
      if (eventMatchesShortcut(e, 'alt+ArrowUp') || eventMatchesShortcut(e, 'alt+ArrowDown')) {
        e.preventDefault();
        handled();
        moveFocusedOrSelection(e.key === 'ArrowUp' ? 'up' : 'down');
        return;
      }
      if (eventMatchesShortcut(e, 'alt+ArrowLeft')) {
        e.preventDefault();
        handled();
        outdentNodes(selection.length > 0 ? selection : [focusedNodeId]);
        return;
      }
      if (eventMatchesShortcut(e, 'alt+ArrowRight')) {
        e.preventDefault();
        handled();
        indentNodes(selection.length > 0 ? selection : [focusedNodeId]);
        return;
      }
    }

    // ── Cmd 组合键 ──
    if (isMod) {
      // Cmd+D → duplicate 选中集（store 新 action，W01 并行实现；C5）
      if (eventMatchesShortcut(e, 'mod+d')) {
        e.preventDefault();
        handled();
        if (typeof duplicateNodes === 'function') {
          const targetIds = selection.length > 0 ? selection : [focusedNodeId];
          const newIds = duplicateNodes(
            collectTopLevelNodeIds(root, targetIds, { excludeRoot: true }),
          );
          if (newIds && newIds.length > 0) {
            setSelection(newIds);
            setFocusedNodeId(newIds[newIds.length - 1]);
          }
        }
        return;
      }

      // Cmd+B / Cmd+I / Cmd+U → 文本样式，作用于整个选中集（单次 undo）
      if (lowerKey === 'b' || lowerKey === 'i' || lowerKey === 'u') {
        e.preventDefault();
        handled();
        const targetIds = selection.length > 0 ? selection : [focusedNodeId];
        const nodes = Array.from(new Set(targetIds))
          .map((id) => findNodeById(root, id))
          .filter((node): node is MindMapNode => !!node);
        if (nodes.length === 0) return;
        // 统一切换：只要有一个未生效则全部生效，否则全部取消
        const isOn = (style: NodeStyle | undefined): boolean =>
          lowerKey === 'b'
            ? style?.fontWeight === 'bold'
            : lowerKey === 'i'
              ? style?.fontStyle === 'italic'
              : style?.textDecoration === 'underline';
        const enable = nodes.some((node) => !isOn(node.style));
        nodes.forEach((node, index) => {
          const style: NodeStyle = { ...node.style };
          if (lowerKey === 'b') style.fontWeight = enable ? 'bold' : undefined;
          else if (lowerKey === 'i') style.fontStyle = enable ? 'italic' : undefined;
          else style.textDecoration = enable ? 'underline' : undefined;
          // 首个节点记录独立历史快照（不合并到前一次样式操作），其余跳过 → 一次 undo 还原整批
          updateNode(node.id, { style }, index === 0 ? { coalesceKey: null } : { skipHistory: true });
        });
        return;
      }

      switch (e.key) {
        case 'ArrowUp': {
          e.preventDefault();
          handled();
          moveFocusedOrSelection('up');
          return;
        }
        case 'ArrowDown': {
          e.preventDefault();
          handled();
          moveFocusedOrSelection('down');
          return;
        }
        case '[': {
          e.preventDefault();
          handled();
          if (preferences.keymap === 'classic') {
            const parent = viewRootId ? findParentNode(root, viewRootId) : null;
            setViewRootId(parent && parent.id !== root.id ? parent.id : null);
            return;
          }
          if (e.shiftKey) {
            collapseAll();
            return;
          }
          const node = findNodeById(root, focusedNodeId);
          if (node && node.children.length > 0 && !node.collapsed) {
            toggleCollapse(focusedNodeId);
          }
          return;
        }
        case ']': {
          e.preventDefault();
          handled();
          if (preferences.keymap === 'classic') {
            setViewRootId(focusedNodeId === root.id ? null : focusedNodeId);
            return;
          }
          if (e.shiftKey) {
            expandAll();
            return;
          }
          const node = findNodeById(root, focusedNodeId);
          if (node && node.collapsed) {
            toggleCollapse(focusedNodeId);
          }
          return;
        }
        case '/': {
          if (e.altKey || e.shiftKey) break;
          e.preventDefault();
          handled();
          const node = findNodeById(root, focusedNodeId);
          if (node && node.children.length > 0) {
            toggleCollapse(focusedNodeId);
          }
          return;
        }
        case 'Enter': {
          e.preventDefault();
          handled();
          if (preferences.keymap === 'classic' && !e.shiftKey) {
            const node = findNodeById(root, focusedNodeId);
            if (node) updateNode(focusedNodeId, { completed: !node.completed });
            return;
          }
          const newId = addNode(focusedNodeId);
          if (newId) {
            setFocusedNodeId(newId);
            setEditingNodeId(newId);
          }
          return;
        }
        default:
          break;
      }
      return;
    }

    // ── 普通键 ──
    switch (e.key) {
      case 'ArrowUp': {
        e.preventDefault();
        handled();
        if (focusSpatialNeighbor('up')) return;
        if (currentIndex > 0) {
          setFocusedNodeId(visibleNodes[currentIndex - 1].node.id);
        }
        return;
      }
      case 'ArrowDown': {
        e.preventDefault();
        handled();
        if (focusSpatialNeighbor('down')) return;
        if (currentIndex < visibleNodes.length - 1) {
          setFocusedNodeId(visibleNodes[currentIndex + 1].node.id);
        }
        return;
      }
      case 'ArrowLeft': {
        e.preventDefault();
        handled();
        if (focusSpatialNeighbor('left')) return;
        const node = findNodeById(root, focusedNodeId);
        if (node && node.children.length > 0 && !node.collapsed) {
          // 有展开的子节点 → 折叠
          toggleCollapse(focusedNodeId);
        } else {
          // 否则 → 跳到父节点
          const parent = findParentNode(root, focusedNodeId);
          if (parent) {
            setFocusedNodeId(parent.id);
          }
        }
        return;
      }
      case 'ArrowRight': {
        e.preventDefault();
        handled();
        if (focusSpatialNeighbor('right')) return;
        const node = findNodeById(root, focusedNodeId);
        if (node && node.collapsed) {
          // 折叠状态 → 展开
          toggleCollapse(focusedNodeId);
        } else if (node && node.children.length > 0) {
          // 有子节点 → 跳到第一个子节点
          setFocusedNodeId(node.children[0].id);
        }
        return;
      }
      case 'Enter': {
        if (e.shiftKey) {
          e.preventDefault();
          handled();
          setEditingNoteNodeId(focusedNodeId);
          return;
        }
        e.preventDefault();
        handled();
        if (root.id === focusedNodeId) {
          // 根节点 → 添加子节点
          const newId = addNode(focusedNodeId);
          if (newId) {
            setFocusedNodeId(newId);
            setEditingNodeId(newId);
          }
        } else {
          const parent = findParentNode(root, focusedNodeId);
          if (parent) {
            const idx = parent.children.findIndex(c => c.id === focusedNodeId);
            const newId = addNode(parent.id, idx + 1);
            if (newId) {
              setFocusedNodeId(newId);
              setEditingNodeId(newId);
            }
          }
        }
        return;
      }
      case 'Tab': {
        e.preventDefault();
        handled();
        // Shift+Tab → 反缩进（作用于整个选中集，与大纲对齐）
        if (e.shiftKey) {
          handled();
          outdentNodes(selection.length > 0 ? selection : [focusedNodeId]);
          return;
        }
        // 多选时 Tab 批量缩进；单选保持画布语义：添加子节点
        if (selection.length > 1) {
          handled();
          indentNodes(selection);
          return;
        }
        const newId = addNode(focusedNodeId);
        if (newId) {
          setFocusedNodeId(newId);
          setEditingNodeId(newId);
        }
        return;
      }
      case 'Delete':
      case 'Backspace': {
        // 删除节点（支持多选，且不能删根节点）
        // Delete/Backspace 在 SPECIAL_KEYS 中，需 stopPropagation 防止命令系统拦截
        e.preventDefault();
        handled();
        const targetIds = selection.length > 0 ? selection : [focusedNodeId];
        deleteNodes(targetIds);
        return;
      }
      case 'F2': {
        // F2 在 SPECIAL_KEYS 中，需 stopPropagation；
        // Space 在非背诵态放行给画布专职「空格抓手平移」，避免长按空格误触发编辑覆盖正文。
        e.preventDefault();
        handled();
        setEditingNodeId(focusedNodeId);
        return;
      }
      default: {
        // 选中节点直接打字即进入编辑（Type-to-edit）：
        // 拦截单字符可打印键（排除 Space，保留空格抓手），通过模块级一次性同步队列交给
        // NodeContent 在 commit 阶段直接初始化 editValue 并将光标置末（彻底去 rAF 竞态，
        // 绝不篡改无关 document.activeElement，且 Escape 仍可恢复原节点文本）。
        if (e.key.length === 1 && e.key !== ' ' && !e.altKey && !isMod) {
          e.preventDefault();
          handled();
          enqueuePendingTypeToEditChar(focusedNodeId, e.key);
          setEditingNodeId(focusedNodeId);
          return;
        }
        break;
      }
    }
  }, [
    focusedNodeId, editingNodeId, editingNoteNodeId, selection, document,
    setFocusedNodeId, setEditingNodeId, setEditingNoteNodeId, setSelection,
    addNode, deleteNodes, moveNodes, indentNodes, outdentNodes, selectAllVisible, duplicateNodes,
    toggleCollapse, collapseAll, expandAll, updateNode,
    undo, redo, save, reciteMode, revealedBlanks, revealBlank, setReciteMode,
    viewRootId, setViewRootId, containerRef,
  ]);

  useEffect(() => {
    if (!isActive) return;
    const handleCompositionEnd = () => {
      lastCompositionEndAtRef.current = Date.now();
    };
    // capture：抢在节点 a11y / 其它 bubble 监听之前；editing 时提前 return，
    // 仍把 Enter/Tab 交给 NodeContent textarea。handled() stopPropagation
    // 阻止事件继续冒泡到 window 层命令系统 / 笔记工作区。
    window.document.addEventListener('keydown', handleKeyDown, true);
    window.document.addEventListener('compositionend', handleCompositionEnd, true);
    return () => {
      window.document.removeEventListener('keydown', handleKeyDown, true);
      window.document.removeEventListener('compositionend', handleCompositionEnd, true);
    };
  }, [handleKeyDown, isActive]);
}

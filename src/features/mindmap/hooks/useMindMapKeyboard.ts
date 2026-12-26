/**
 * 思维导图画布键盘导航与操作 Hook
 *
 * 当节点被选中（focusedNodeId != null）且不在编辑模式时，
 * 处理方向键导航、节点增删、折叠展开等快捷键。
 */

import { useEffect, useRef, type RefObject } from 'react';
import { useMindMapStoreApi } from '../store';
import { getCachedNodeIndex } from '../store/mindmapStoreHelpers';
import type { MindMapBatchNodeUpdate } from '../store/mindmapStoreTypes';
import { useMindMapIsActive } from '../MindMapActiveContext';
import { collectTopLevelNodeIds, flattenVisibleNodeRefs } from '../utils/node/traverse';
import type { MindMapNode, NodeStyle } from '../types';
import { flattenOutlineTree, resolveSearchPathIds } from '../utils/searchFilter';
import { findNextUnrevealedBlank } from '../utils/reciteNavigation';
import {
  findSpatialMindMapNeighbor,
  getMindMapPreferences,
} from '../utils/mindmapPreferences';
import { filterOutdentableNodeIds } from '../views/outline/outlineStructureActions';
import { eventMatchesShortcut, isMobileToolbarTarget } from '../constants/shortcuts';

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
  '[role="menu"], [role="dialog"], .mm-settings-popover:not([data-state="closed"]), [data-testid="mm-context-menu"]:not([data-state="closed"]), [data-testid="mm-image-lightbox"]';

const ESCAPE_OPEN_OVERLAY_SELECTOR =
  '[role="menu"][data-state="open"], .mm-settings-popover:not([data-state="closed"]), [data-testid="mm-context-menu"]:not([data-state="closed"]), [data-testid="mm-image-lightbox"], [role="dialog"][aria-modal="true"]';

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

function canvasNodeSelector(id: string): string {
  const escaped = globalThis.CSS?.escape?.(id) ?? id.replace(/["\\]/g, '\\$&');
  return `.react-flow__node[data-id="${escaped}"]`;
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

function createSyntheticDomRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    x,
    y,
    toJSON: () => ({}),
  } as DOMRect;
}

function resolveAltDigitKey(e: KeyboardEvent): number | null {
  if (/^[0-5]$/.test(e.key)) {
    return Number(e.key);
  }
  if (/^Digit[0-5]$/.test(e.code)) {
    return Number(e.code.slice(5));
  }
  return null;
}

export function useMindMapKeyboard(options?: UseMindMapKeyboardOptions): void {
  const containerRefRef = useRef(options?.containerRef);
  containerRefRef.current = options?.containerRef;
  // 标签页保活：非活跃实例不得响应全局按键；顶层零 Store 字段订阅，彻底切断无关状态变更引发的画布重渲染与监听器拆装
  const isActive = useMindMapIsActive();
  const storeApi = useMindMapStoreApi();
  const lastCompositionEndAtRef = useRef<number>(0);

  useEffect(() => () => clearPendingTypeToEditChar(), []);

  useEffect(() => {
    if (!isActive) {
      clearPendingTypeToEditChar();
      return;
    }

    // 画布布局可异步挂载新节点。只有键盘仍归当前画布时才恢复原生焦点。
    let pendingFocus: MutationObserver | undefined;
    const unsubscribeEditingReset = storeApi.subscribe((state, prev) => {
      if (prev.editingNodeId && !state.editingNodeId) {
        clearPendingTypeToEditChar();
      }
      const nodeChanged = state.focusedNodeId !== prev.focusedNodeId || state.editingNodeId !== prev.editingNodeId ||
        state.editingNoteNodeId !== prev.editingNoteNodeId;
      const actionsChanged = state.touchMultiSelectMode !== prev.touchMultiSelectMode ||
        state.touchMoveTargetPending !== prev.touchMoveTargetPending;
      if (!nodeChanged && !actionsChanged) return;
      pendingFocus?.disconnect();
      const canvas = containerRefRef.current?.current;
      const id = state.focusedNodeId;
      if (!canvas || state.editingNodeId || state.editingNoteNodeId || state.mindmapId !== prev.mindmapId) return;
      // 进入多选或切换移动目标会替换持焦按钮。只跟随本次替换，归焦末尾的退出或取消按钮。
      const previous = actionsChanged && state.touchMultiSelectMode ? canvas.ownerDocument.activeElement : null;
      const followToolbar = previous && canvas.contains(previous) && isMobileToolbarTarget(previous);
      const selector = followToolbar
        ? '.mm-mobile-selection-toolbar button:last-of-type'
        : nodeChanged && id ? `${canvasNodeSelector(id)} [role="treeitem"]` : null;
      if (!selector) return;
      const restoreFocus = () => {
        const active = canvas.ownerDocument.activeElement as HTMLElement | null;
        if (followToolbar) {
          if (active === previous) return false;
          if (previous.isConnected || active !== canvas.ownerDocument.body) return true;
        }
        if (active && active !== document.body && active !== canvas && active !== canvas.closest('.mindmap-container') &&
            !(canvas.contains(active) && active.matches('.react-flow__node, [role="treeitem"]'))) return true;
        if (isBlockedByGlobalOverlay(active)) return true;
        const item = canvas.querySelector<HTMLElement>(selector);
        if (!item) return false;
        if (active !== item) item.focus({ preventScroll: true });
        return true;
      };
      if (!restoreFocus()) {
        pendingFocus = new MutationObserver(() => {
          if (restoreFocus()) pendingFocus?.disconnect();
        });
        pendingFocus.observe(canvas, { childList: true, subtree: true });
      }
    });

    const handleCompositionEnd = () => {
      lastCompositionEndAtRef.current = Date.now();
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      // A selected node survives a tab switch. It must not take keystrokes
      // from the workspace tab strip, another editor or another canvas.
      const canvas = containerRefRef.current?.current;
      const isMod = e.metaKey || e.ctrlKey;
      const lowerKey = e.key.toLowerCase();
      if (canvas && target instanceof Element && target !== canvas.ownerDocument.body && !canvas.contains(target)) {
        // 空白点击或平移后焦点在文档外壳。Esc 关闭结构菜单后焦点回到工具栏按钮，
        // 此时只允许本实例的保存快捷键，避免删除、输入等操作影响仍选中的节点。
        const shell = canvas.closest('.mindmap-container');
        const toolbarSave = isMod && lowerKey === 's' && !e.shiftKey && !e.altKey &&
          shell && target.matches('.mm-toolbar button') && !target.isContentEditable &&
          target.closest('.mindmap-container') === shell;
        if (target !== shell && !toolbarSave) return;
      }
      const tagName = target?.tagName ?? '';
      // 捕获阶段让原生按钮自行处理激活和焦点移动，避免 Enter、Tab 误建节点。
      if (tagName === 'BUTTON' && !isMod && !e.altKey &&
          (e.key === 'Enter' || e.key === ' ' || e.key === 'Tab') &&
          target?.closest('.mm-canvas-touch-actions, .mm-canvas-breadcrumb, .mm-touch-location')) return;
      // Cmd/Ctrl+K 始终留给全局命令面板/应用搜索，导图画布绝不消费或产生副作用
      if (isMod && !e.altKey && !e.shiftKey && (lowerKey === 'k' || e.code === 'KeyK')) {
        return;
      }
      // 全局命令面板 / AppsPanel / 模态框打开期间屏蔽全部画布键盘操作（含 Delete/Backspace/Ctrl+A）
      if (isBlockedByGlobalOverlay(target)) {
        return;
      }
      // 触屏底栏和可滚动面板在画布内。保留文档级命令与 Escape，其他键交还控件。
      const mobileToolbar = isMobileToolbarTarget(target);
      const isTextInputContext =
        tagName === 'INPUT' || tagName === 'TEXTAREA' || Boolean(target?.isContentEditable);

      const storeState = storeApi.getState();
      const {
        focusedNodeId: activeNodeId,
        editingNodeId,
        editingNoteNodeId,
        selection,
        document,
        reciteMode,
        revealedBlanks,
        viewRootId,
      } = storeState;
      // 从空白处全选后无单节点焦点，以选区首项作为快捷键目标。
      const focusedNodeId = activeNodeId ?? selection[0] ?? null;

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
          !mobileToolbar &&
          !isMod &&
          !e.altKey
        ) {
          storeState.setEditingNodeId(focusedNodeId);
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
      const handled = () => {
        e.stopPropagation();
      };

      // 全局快捷键（即使在编辑模式也生效）
      if (isMod && lowerKey === 's') {
        e.preventDefault();
        handled();
        void storeState.save();
        return;
      }

      // Cmd/Ctrl+Z / Shift+Z / Y -> 全局撤销重做（不依赖节点焦点）
      if (isMod && lowerKey === 'z') {
        if (isTextInputContext || editingNodeId || editingNoteNodeId) {
          return;
        }
        e.preventDefault();
        handled();
        if (e.shiftKey) {
          storeState.redo();
        } else {
          storeState.undo();
        }
        return;
      }

      if (isMod && lowerKey === 'y') {
        if (isTextInputContext || editingNodeId || editingNoteNodeId) {
          return;
        }
        e.preventDefault();
        handled();
        storeState.redo();
        return;
      }

      // Escape -> 退出背诵 / 取消选中（编辑态与打开浮层优先放行）
      if (e.key === 'Escape') {
        if (isTextInputContext || editingNodeId || editingNoteNodeId) return;
        if (isEscapeBlockedByOverlay(target)) return;
        const hasEscapeTarget = reciteMode || storeState.touchMultiSelectMode || !!focusedNodeId || selection.length > 0;
        if (!hasEscapeTarget) return;
        e.preventDefault();
        handled();
        if (mobileToolbar && !storeState.touchMoveTargetPending && target === canvas?.ownerDocument.activeElement) {
          canvas?.closest<HTMLElement>('.mindmap-container')?.focus({ preventScroll: true });
        }
        if (reciteMode) {
          storeState.setReciteMode(false);
        } else if (storeState.touchMoveTargetPending) {
          storeState.setTouchMoveTargetPending(false);
        } else if (storeState.touchMultiSelectMode) {
          storeState.setTouchMultiSelectMode(false);
        } else {
          storeState.setFocusedNodeId(null);
          storeState.setSelection([]);
        }
        return;
      }

      if (mobileToolbar) return;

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

      // 编辑模式或焦点在输入控件上时跳过
      if (editingNodeId || editingNoteNodeId || isTextInputContext) return;

      // Cmd+A -> 全选可见节点（不依赖焦点；背诵模式下禁用编辑类选择）
      if (isMod && lowerKey === 'a' && !reciteMode) {
        e.preventDefault();
        handled();
        const maybeSelectAll = (
          storeState as unknown as { selectAllVisible?: () => void }
        ).selectAllVisible;
        if (typeof maybeSelectAll === 'function') {
          maybeSelectAll();
        } else {
          const visibleIds = flattenVisibleNodeRefs(document.root)
            .map((node) => node.id)
            .filter((id) => id !== document.root.id);
          if (visibleIds.length > 0) {
            storeState.setSelection(visibleIds);
            if (!focusedNodeId) storeState.setFocusedNodeId(visibleIds[0]);
          }
        }
        return;
      }

      // Alt+1..5 -> 按层级一键折叠；Alt+0 -> 展开全部（兼容 macOS Option 符号键码 e.code）
      if (!isMod && e.altKey && !e.shiftKey && !reciteMode) {
        const altDigit = resolveAltDigitKey(e);
        if (altDigit !== null) {
          e.preventDefault();
          handled();
          if (altDigit === 0) {
            storeState.expandAll();
          } else {
            const collapseFn =
              (storeState as unknown as { collapseToLevel?: (level: number) => void })
                .collapseToLevel ?? storeState.collapseToDepth;
            collapseFn(altDigit);
          }
          return;
        }
      }

      // Shift+F -> 切换聚光灯专注模式（优先于单字符 Type-to-Edit，避免误覆盖节点正文）
      if (
        !isMod &&
        !e.altKey &&
        e.shiftKey &&
        !reciteMode &&
        (lowerKey === 'f' || e.code === 'KeyF')
      ) {
        e.preventDefault();
        handled();
        storeState.setSpotlightMode(!storeState.spotlightMode);
        return;
      }

      // 无选中节点时跳过
      if (!focusedNodeId) return;

      const root = (storeState.viewRootId && getCachedNodeIndex(document.root).nodeById.get(storeState.viewRootId)) || document.root;
      const filtered = storeState.hideCompleted || (storeState.searchFilterMode && !!storeState.searchQuery.trim());
      const getVisibleNodes = () => {
        if (!filtered) return flattenVisibleNodeRefs(root);
        const pathIds = resolveSearchPathIds(root, {
          enabled: storeState.searchFilterMode, query: storeState.searchQuery, matchIds: storeState.searchResults,
        });
        return flattenOutlineTree(root, { hideCompleted: storeState.hideCompleted, pathIds }).map(row => row.node);
      };
      const enterChild = (node: MindMapNode) => {
        const child = filtered ? getVisibleNodes().find(item => getCachedNodeIndex(root).parentById.get(item.id)?.id === node.id)
          : node.children[0];
        if (child) navigateTo(child.id);
      };
      const navigateTo = (id: string) => {
        storeApi.setState({ focusedNodeId: id, selection: [id], selectionAnchorId: id });
      };
      const outdentSelection = () => {
        const ids = filterOutdentableNodeIds(document.root, selection.length ? selection : [focusedNodeId], storeState.viewRootId);
        if (ids.length) storeState.outdentNodes(ids);
      };

      // 背诵模式下：仅允许导航和折叠/展开，屏蔽所有编辑操作
      if (reciteMode) {
        switch (e.key) {
          case 'ArrowUp':
          case 'ArrowDown': {
            e.preventDefault();
            handled();
            const visibleNodes = getVisibleNodes();
            const currentIndex = visibleNodes.findIndex((n) => n.id === focusedNodeId);
            if (e.key === 'ArrowUp' && currentIndex > 0) {
              navigateTo(visibleNodes[currentIndex - 1].id);
            } else if (
              e.key === 'ArrowDown' &&
              currentIndex >= 0 &&
              currentIndex < visibleNodes.length - 1
            ) {
              navigateTo(visibleNodes[currentIndex + 1].id);
            }
            return;
          }
          case 'ArrowLeft': {
            e.preventDefault();
            handled();
            const treeIndex = getCachedNodeIndex(root);
            const node = treeIndex.nodeById.get(focusedNodeId);
            if (node && node.children.length > 0 && !node.collapsed) {
              storeState.toggleCollapse(focusedNodeId);
            } else {
              const parent = treeIndex.parentById.get(focusedNodeId);
              if (parent) navigateTo(parent.id);
            }
            return;
          }
          case 'ArrowRight': {
            e.preventDefault();
            handled();
            const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
            if (node && node.collapsed) {
              storeState.toggleCollapse(focusedNodeId);
            } else if (node && node.children.length > 0) {
              enterChild(node);
            }
            return;
          }
          case 'Enter':
          case ' ': {
            e.preventDefault();
            handled();
            const visibleNodes = getVisibleNodes();
            const targetBlank = findNextUnrevealedBlank(
              visibleNodes,
              focusedNodeId,
              revealedBlanks,
            );
            if (targetBlank) {
              navigateTo(targetBlank.nodeId);
              storeState.revealBlank(targetBlank.nodeId, targetBlank.rangeIndex);
            }
            return;
          }
          default:
            return;
        }
      }

      const preferences = getMindMapPreferences();

      const focusSpatialNeighbor = (direction: 'up' | 'down' | 'left' | 'right'): boolean => {
        if (preferences.canvasNavigation !== 'spatial') return false;

        // 零回流路径：优先直接读取 ReactFlow 实例内存中的节点坐标与尺寸，支持跳向刚滑出视口边缘的邻居节点
        const rfNodes = storeState._reactFlowGetter?.()?.getNodes?.();
        if (Array.isArray(rfNodes) && rfNodes.length > 0) {
          let currentRect: DOMRect | null = null;
          const candidates: Array<{ id: string; rect: DOMRect }> = [];
          for (let i = 0; i < rfNodes.length; i += 1) {
            const rfNode = rfNodes[i] as {
              id?: unknown;
              hidden?: boolean;
              position?: { x?: unknown; y?: unknown };
              measured?: { width?: unknown; height?: unknown };
              width?: unknown;
              height?: unknown;
            };
            if (!rfNode || typeof rfNode.id !== 'string' || rfNode.hidden) continue;
            const x = rfNode.position?.x;
            const y = rfNode.position?.y;
            if (
              typeof x !== 'number' ||
              !Number.isFinite(x) ||
              typeof y !== 'number' ||
              !Number.isFinite(y)
            ) {
              continue;
            }
            const width =
              typeof rfNode.measured?.width === 'number' && rfNode.measured.width > 0
                ? rfNode.measured.width
                : typeof rfNode.width === 'number' && rfNode.width > 0
                  ? rfNode.width
                  : 120;
            const height =
              typeof rfNode.measured?.height === 'number' && rfNode.measured.height > 0
                ? rfNode.measured.height
                : typeof rfNode.height === 'number' && rfNode.height > 0
                  ? rfNode.height
                  : 38;
            const rect = createSyntheticDomRect(x, y, width, height);
            if (rfNode.id === focusedNodeId) {
              currentRect = rect;
            } else {
              candidates.push({ id: rfNode.id, rect });
            }
          }
          if (currentRect) {
            const nextId = findSpatialMindMapNeighbor(currentRect, candidates, direction);
            if (!nextId) return false;
            navigateTo(nextId);
            return true;
          }
        }

        // 测试环境无 ReactFlow 实例时安全回退限域 DOM 查找
        const queryRoot: ParentNode = containerRefRef.current?.current ?? globalThis.document;
        const current = queryRoot.querySelector<HTMLElement>(canvasNodeSelector(focusedNodeId));
        if (!current) return false;
        const candidates = Array.from(
          queryRoot.querySelectorAll<HTMLElement>('.react-flow__node[data-id]'),
        )
          .filter((element) => element !== current && !!element.dataset.id)
          .map((element) => ({ id: element.dataset.id!, rect: element.getBoundingClientRect() }));
        const nextId = findSpatialMindMapNeighbor(
          current.getBoundingClientRect(),
          candidates,
          direction,
        );
        if (!nextId) return false;
        navigateTo(nextId);
        return true;
      };

      const moveFocusedOrSelection = (direction: 'up' | 'down') => {
        const targetIds = selection.length > 0 ? selection : [focusedNodeId];
        let ids = collectTopLevelNodeIds(root, targetIds, { excludeRoot: true });
        if (ids.length === 0) return;
        const treeIndex = getCachedNodeIndex(root);
        let parent = treeIndex.parentById.get(ids[0]) ?? null;
        if (!parent) return;
        let indices = ids.map((id) =>
          treeIndex.parentById.get(id)?.id === parent!.id
            ? (treeIndex.indexById.get(id) ?? -1)
            : -1,
        );
        if (indices.some((i) => i < 0)) {
          parent = treeIndex.parentById.get(focusedNodeId) ?? null;
          if (!parent) return;
          const idx = treeIndex.indexById.get(focusedNodeId) ?? -1;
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
          if (minIdx > 0) storeState.moveNodes(sortedIds, parent.id, minIdx - 1);
        } else if (maxIdx < parent.children.length - 1) {
          storeState.moveNodes(sortedIds, parent.id, maxIdx + 2);
        }
      };

      // Fold is independent from zoom in both keymaps.
      if (e.altKey && (e.key === '[' || e.key === ']')) {
        e.preventDefault();
        handled();
        if (e.shiftKey) {
          if (e.key === '[') storeState.collapseAll();
          else storeState.expandAll();
          return;
        }
        const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
        if (
          node?.children.length &&
          ((e.key === '[' && !node.collapsed) || (e.key === ']' && node.collapsed))
        ) {
          storeState.toggleCollapse(focusedNodeId);
        }
        return;
      }

      // Alt+Shift+ArrowUp/Down -> 对当前单选节点执行原子同级兄弟移位
      if (
        !isMod &&
        e.altKey &&
        e.shiftKey &&
        (e.key === 'ArrowUp' || e.key === 'ArrowDown')
      ) {
        e.preventDefault();
        handled();
        const singleNodeId =
          selection.length === 1
            ? selection[0]
            : selection.length === 0
              ? focusedNodeId
              : null;
        if (singleNodeId && singleNodeId !== root.id) {
          const offset: -1 | 1 = e.key === 'ArrowUp' ? -1 : 1;
          if (typeof storeState.moveNodeBySiblingOffset === 'function') {
            storeState.moveNodeBySiblingOffset(singleNodeId, offset);
          } else {
            moveFocusedOrSelection(offset < 0 ? 'up' : 'down');
          }
        }
        return;
      }

      // Alt+方向键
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
          outdentSelection();
          return;
        }
        if (eventMatchesShortcut(e, 'alt+ArrowRight')) {
          e.preventDefault();
          handled();
          storeState.indentNodes(selection.length > 0 ? selection : [focusedNodeId]);
          return;
        }
      }

      // Cmd 组合键
      if (isMod) {
        if (eventMatchesShortcut(e, 'mod+d')) {
          e.preventDefault();
          handled();
          const maybeDuplicate = (
            storeState as unknown as { duplicateNodes?: (nodeIds: string[]) => string[] | null }
          ).duplicateNodes;
          if (typeof maybeDuplicate === 'function') {
            const targetIds = selection.length > 0 ? selection : [focusedNodeId];
            maybeDuplicate(collectTopLevelNodeIds(root, targetIds, { excludeRoot: true }));
          }
          return;
        }

        // Cmd+B / Cmd+I / Cmd+U -> 单事务批量文本样式（单次 undo）
        if (lowerKey === 'b' || lowerKey === 'i' || lowerKey === 'u') {
          e.preventDefault();
          handled();
          const targetIds = selection.length > 0 ? selection : [focusedNodeId];
          const { nodeById } = getCachedNodeIndex(root);
          const nodes = Array.from(new Set(targetIds))
            .map((id) => nodeById.get(id))
            .filter((node): node is MindMapNode => !!node);
          if (nodes.length === 0) return;
          const isOn = (style: NodeStyle | undefined): boolean =>
            lowerKey === 'b'
              ? style?.fontWeight === 'bold'
              : lowerKey === 'i'
                ? style?.fontStyle === 'italic'
                : style?.textDecoration === 'underline';
          const enable = nodes.some((node) => !isOn(node.style));
          const updates: MindMapBatchNodeUpdate[] = nodes.map((node) => {
            const style: NodeStyle = { ...node.style };
            if (lowerKey === 'b') style.fontWeight = enable ? 'bold' : undefined;
            else if (lowerKey === 'i') style.fontStyle = enable ? 'italic' : undefined;
            else style.textDecoration = enable ? 'underline' : undefined;
            return { nodeId: node.id, patch: { style } };
          });
          if (typeof storeState.updateNodesBatch === 'function') {
            storeState.updateNodesBatch(updates, { coalesceKey: null });
          } else {
            updates.forEach(({ nodeId, patch }, index) => {
              storeState.updateNode(
                nodeId,
                patch,
                index === 0 ? { coalesceKey: null } : { skipHistory: true },
              );
            });
          }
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
              // 当前分支的父节点只在完整文档的索引中。
              if (viewRootId) {
                const parent = getCachedNodeIndex(document.root).parentById.get(viewRootId);
                storeState.setViewRootId(parent?.id ?? null);
              }
              return;
            }
            if (e.shiftKey) {
              storeState.collapseAll();
              return;
            }
            const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
            if (node && node.children.length > 0 && !node.collapsed) {
              storeState.toggleCollapse(focusedNodeId);
            }
            return;
          }
          case ']': {
            e.preventDefault();
            handled();
            if (preferences.keymap === 'classic') {
              if (focusedNodeId !== root.id) storeState.setViewRootId(focusedNodeId);
              return;
            }
            if (e.shiftKey) {
              storeState.expandAll();
              return;
            }
            const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
            if (node && node.collapsed) {
              storeState.toggleCollapse(focusedNodeId);
            }
            return;
          }
          case '/': {
            if (e.altKey || e.shiftKey) break;
            e.preventDefault();
            handled();
            const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
            if (node && node.children.length > 0) {
              storeState.toggleCollapse(focusedNodeId);
            }
            return;
          }
          case 'Enter': {
            e.preventDefault();
            handled();
            if (preferences.keymap === 'classic' && !e.shiftKey) {
              const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
              if (node) storeState.updateNode(focusedNodeId, { completed: !node.completed });
              return;
            }
            const newId = storeState.addNode(focusedNodeId);
            if (newId) {
              storeState.setFocusedNodeId(newId);
              storeState.setEditingNodeId(newId);
            }
            return;
          }
          default:
            break;
        }
        return;
      }

      // 普通键
      switch (e.key) {
        case 'ArrowUp': {
          e.preventDefault();
          handled();
          if (focusSpatialNeighbor('up')) return;
          const visibleNodes = getVisibleNodes();
          const currentIndex = visibleNodes.findIndex((n) => n.id === focusedNodeId);
          if (currentIndex > 0) {
            navigateTo(visibleNodes[currentIndex - 1].id);
          }
          return;
        }
        case 'ArrowDown': {
          e.preventDefault();
          handled();
          if (focusSpatialNeighbor('down')) return;
          const visibleNodes = getVisibleNodes();
          const currentIndex = visibleNodes.findIndex((n) => n.id === focusedNodeId);
          if (currentIndex >= 0 && currentIndex < visibleNodes.length - 1) {
            navigateTo(visibleNodes[currentIndex + 1].id);
          }
          return;
        }
        case 'ArrowLeft': {
          e.preventDefault();
          handled();
          if (focusSpatialNeighbor('left')) return;
          const treeIndex = getCachedNodeIndex(root);
          const node = treeIndex.nodeById.get(focusedNodeId);
          if (node && node.children.length > 0 && !node.collapsed) {
            storeState.toggleCollapse(focusedNodeId);
          } else {
            const parent = treeIndex.parentById.get(focusedNodeId);
            if (parent) {
              navigateTo(parent.id);
            }
          }
          return;
        }
        case 'ArrowRight': {
          e.preventDefault();
          handled();
          if (focusSpatialNeighbor('right')) return;
          const node = getCachedNodeIndex(root).nodeById.get(focusedNodeId);
          if (node && node.collapsed) {
            storeState.toggleCollapse(focusedNodeId);
          } else if (node && node.children.length > 0) {
            enterChild(node);
          }
          return;
        }
        case 'Enter': {
          if (e.shiftKey) {
            e.preventDefault();
            handled();
            storeState.setEditingNoteNodeId(focusedNodeId);
            return;
          }
          e.preventDefault();
          handled();
          if (root.id === focusedNodeId) {
            const newId = storeState.addNode(focusedNodeId);
            if (newId) {
              storeState.setFocusedNodeId(newId);
              storeState.setEditingNodeId(newId);
            }
          } else {
            const treeIndex = getCachedNodeIndex(root);
            const parent = treeIndex.parentById.get(focusedNodeId);
            if (parent) {
              const idx =
                treeIndex.indexById.get(focusedNodeId) ??
                parent.children.findIndex((c) => c.id === focusedNodeId);
              const newId = storeState.addNode(parent.id, idx + 1);
              if (newId) {
                storeState.setFocusedNodeId(newId);
                storeState.setEditingNodeId(newId);
              }
            }
          }
          return;
        }
        case 'Tab': {
          e.preventDefault();
          handled();
          if (e.shiftKey) {
            outdentSelection();
            return;
          }
          if (selection.length > 1) {
            storeState.indentNodes(selection);
            return;
          }
          const newId = storeState.addNode(focusedNodeId);
          if (newId) {
            storeState.setFocusedNodeId(newId);
            storeState.setEditingNodeId(newId);
          }
          return;
        }
        case 'Delete':
        case 'Backspace': {
          e.preventDefault();
          handled();
          const targetIds = selection.length > 0 ? selection : [focusedNodeId];
          if (viewRootId && targetIds.some(id => !getCachedNodeIndex(root).nodeById.has(id))) return;
          // 搜索定位可能早于异步布局和镜头平移。仅凭焦点删除前，确认该主题已出现在当前画布。
          // 显式多选可以跨屏（例如全选），不要求整组选区同时挂载。
          if (!selection.length && canvas) {
            const node = canvas.querySelector<HTMLElement>(canvasNodeSelector(focusedNodeId));
            if (!node) return;
            const item = node.getBoundingClientRect();
            const viewport = canvas.getBoundingClientRect();
            if (item.right <= viewport.left || item.left >= viewport.right ||
                item.bottom <= viewport.top || item.top >= viewport.bottom) return;
          }
          storeState.deleteNodes(targetIds);
          return;
        }
        case 'F2': {
          e.preventDefault();
          handled();
          storeState.setEditingNodeId(focusedNodeId);
          return;
        }
        default: {
          if (e.key.length === 1 && e.key !== ' ' && !e.altKey && !isMod) {
            e.preventDefault();
            handled();
            enqueuePendingTypeToEditChar(focusedNodeId, e.key);
            storeState.setEditingNodeId(focusedNodeId);
            return;
          }
          break;
        }
      }
    };

    window.document.addEventListener('keydown', handleKeyDown, true);
    window.document.addEventListener('compositionend', handleCompositionEnd, true);
    return () => {
      pendingFocus?.disconnect();
      unsubscribeEditingReset();
      window.document.removeEventListener('keydown', handleKeyDown, true);
      window.document.removeEventListener('compositionend', handleCompositionEnd, true);
    };
  }, [isActive, storeApi]);
}

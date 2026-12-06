/**
 * 大纲 <-> 画布切换时的焦点、光标/选区与祖先展开连续性保障。
 *
 * 1. requestOutlineSelection 不带 scope（写入默认 scope）：MindMapContentView 跨边界写入，
 *    大纲行以 store 为 scope 消费时未命中会自动回落默认 scope；
 * 2. 当目标聚焦节点因祖先 collapsed=true 或位于 viewRootId 范围外而不在可见扁平列表时，
 *    支持自动无痕展开祖先链（skipHistory: true）或回退定位至最近可见祖先，彻底消除切视图丢焦点。
 */

import type { MindMapStoreApi } from '../store/mindmapStore';
import type { MindMapNode } from '../types';
import { resolveVisibleFocusId } from './hideCompleted';
import { findNodeById } from './node/find';
import { requestOutlineSelection } from './outlineCaret';

export interface OutlineResumePoint {
  nodeId: string;
  caret: number;
  selectionEnd?: number;
}

export function captureOutlineResumePoint(active: Element | null): OutlineResumePoint | null {
  if (!(active instanceof HTMLTextAreaElement) || active.dataset.mmOutlineInput !== 'true') {
    return null;
  }
  const nodeId = active.closest<HTMLElement>('[data-node-id]')?.dataset.nodeId;
  if (!nodeId) return null;
  const caret = active.selectionStart ?? active.value.length;
  const selectionEnd = active.selectionEnd ?? caret;
  return selectionEnd !== caret
    ? { nodeId, caret, selectionEnd }
    : { nodeId, caret };
}

let pendingResumeTargetId: string | null = null;

export function prepareOutlineResume(
  focusedNodeId: string | null,
  resume: OutlineResumePoint | null,
): string | null {
  const targetId = focusedNodeId ?? resume?.nodeId ?? null;
  pendingResumeTargetId = targetId;
  if (targetId && resume?.nodeId === targetId) {
    requestOutlineSelection(targetId, resume.caret, resume.selectionEnd ?? resume.caret);
  }
  return targetId;
}

export function consumeOutlineResumeIntent(targetId: string | null): boolean {
  if (!targetId || pendingResumeTargetId !== targetId) return false;
  pendingResumeTargetId = null;
  return true;
}

/**
 * 查找从 root 到 targetId 的路径（含 root，不含 targetId 自身）。
 * 若 targetId 不存在于子树中则返回 null。
 */
function findAncestorChain(root: MindMapNode, targetId: string): MindMapNode[] | null {
  if (root.id === targetId) return [];
  const path: MindMapNode[] = [];

  const dfs = (current: MindMapNode): boolean => {
    const children = current.children ?? [];
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i]!;
      if (child.id === targetId) {
        path.push(current);
        return true;
      }
      path.push(current);
      if (dfs(child)) return true;
      path.pop();
    }
    return false;
  };

  return dfs(root) ? path : null;
}

export interface OutlineContinuityResolution {
  /** 最终应当聚焦并滚入视口的可见节点 ID */
  resolvedTargetId: string | null;
  /** 遮挡目标节点的已折叠祖先 ID 列表（从浅到深） */
  collapsedAncestorIds: string[];
  /** 若不展开祖先时，当前最深层的可见祖先 ID */
  nearestVisibleAncestorId: string | null;
  /** 目标节点是否位于当前 viewRootId 分支专注范围之外 */
  shouldExitViewRoot: boolean;
}

/**
 * 解析大纲视图中目标焦点节点的可见性连续性方案。
 */
export function resolveOutlineContinuityTarget(params: {
  root: MindMapNode;
  targetId: string | null;
  viewRootId?: string | null;
  hideCompleted?: boolean;
  expandCollapsedAncestors?: boolean;
}): OutlineContinuityResolution {
  const {
    root,
    targetId,
    viewRootId = null,
    hideCompleted = false,
    expandCollapsedAncestors = true,
  } = params;

  if (!targetId) {
    return {
      resolvedTargetId: null,
      collapsedAncestorIds: [],
      nearestVisibleAncestorId: null,
      shouldExitViewRoot: false,
    };
  }

  const effectiveId = hideCompleted
    ? (resolveVisibleFocusId(root, targetId, true) ?? targetId)
    : targetId;

  if (!findNodeById(root, effectiveId)) {
    return {
      resolvedTargetId: null,
      collapsedAncestorIds: [],
      nearestVisibleAncestorId: null,
      shouldExitViewRoot: false,
    };
  }

  let scopeRoot = root;
  let shouldExitViewRoot = false;
  if (viewRootId && viewRootId !== root.id) {
    const candidateScope = findNodeById(root, viewRootId);
    if (candidateScope) {
      const inScopeChain = findAncestorChain(candidateScope, effectiveId);
      if (inScopeChain !== null) {
        scopeRoot = candidateScope;
      } else {
        shouldExitViewRoot = true;
      }
    }
  }

  const ancestors = findAncestorChain(scopeRoot, effectiveId) ?? [];
  const collapsedAncestorIds: string[] = [];
  let nearestVisibleAncestorId: string | null = null;

  for (let i = 0; i < ancestors.length; i += 1) {
    const anc = ancestors[i]!;
    if (anc.collapsed) {
      if (nearestVisibleAncestorId === null) {
        nearestVisibleAncestorId = anc.id;
      }
      collapsedAncestorIds.push(anc.id);
    }
  }

  if (!expandCollapsedAncestors && nearestVisibleAncestorId !== null) {
    return {
      resolvedTargetId: nearestVisibleAncestorId,
      collapsedAncestorIds,
      nearestVisibleAncestorId,
      shouldExitViewRoot,
    };
  }

  return {
    resolvedTargetId: effectiveId,
    collapsedAncestorIds,
    nearestVisibleAncestorId,
    shouldExitViewRoot,
  };
}

/**
 * 在 Store 上执行目标节点可见性收敛：
 * - 若允许展开折叠祖先（如双模切入大纲、外部定位跳转），以 skipHistory 单事务批量展开遮挡祖先；
 * - 若不允许展开祖先（如用户主动按 Alt+1..5 或折叠父分支），将焦点安全上移至最近可见祖先。
 */
export function ensureOutlineFocusTargetVisible(
  storeApi: Pick<MindMapStoreApi, 'getState'>,
  targetId: string | null,
  options?: { expandCollapsedAncestors?: boolean },
): string | null {
  const expandCollapsedAncestors = options?.expandCollapsedAncestors ?? true;
  const state = storeApi.getState();
  const resolution = resolveOutlineContinuityTarget({
    root: state.document.root,
    targetId,
    viewRootId: state.viewRootId,
    hideCompleted: state.hideCompleted,
    expandCollapsedAncestors,
  });

  if (!resolution.resolvedTargetId) return null;

  if (resolution.shouldExitViewRoot) {
    state.setViewRootId(null);
  }

  if (expandCollapsedAncestors && resolution.collapsedAncestorIds.length > 0) {
    state.updateNodesBatch(
      resolution.collapsedAncestorIds,
      { collapsed: false },
      { skipHistory: true },
    );
  }

  const liveFocus = storeApi.getState().focusedNodeId;
  if (liveFocus !== resolution.resolvedTargetId) {
    storeApi.getState().setFocusedNodeId(resolution.resolvedTargetId);
  }

  return resolution.resolvedTargetId;
}

/**
 * 节点更新工具（不可变更新）
 */

import type { MindMapNode, NodeId, UpdateNodeParams } from '../../types';
import { findNodeWithParent } from './find';

/** 将 patch 应用到节点；显式 undefined 的键从副本中删除 */
function applyNodePatch(node: MindMapNode, updates: UpdateNodeParams): MindMapNode {
  const next: MindMapNode = { ...node };
  const record = next as unknown as Record<string, unknown>;
  for (const key of Object.keys(updates) as Array<keyof UpdateNodeParams>) {
    const value = updates[key];
    if (value === undefined) {
      delete record[key];
    } else {
      record[key] = value;
    }
  }
  return next;
}

/** 更新节点（返回新的树） */
export function updateNode(
  root: MindMapNode,
  nodeId: NodeId,
  updates: UpdateNodeParams
): MindMapNode {
  if (root.id === nodeId) {
    return applyNodePatch(root, updates);
  }
  
  return {
    ...root,
    children: root.children.map(child => updateNode(child, nodeId, updates)),
  };
}

/** 更新节点文本 */
export function updateNodeText(
  root: MindMapNode,
  nodeId: NodeId,
  text: string
): MindMapNode {
  return updateNode(root, nodeId, { text });
}

/** 切换折叠状态 */
export function toggleCollapse(
  root: MindMapNode,
  nodeId: NodeId
): MindMapNode {
  const node = findNodeWithParent(root, nodeId)?.node;
  if (!node) return root;
  
  return updateNode(root, nodeId, { collapsed: !node.collapsed });
}

/** 切换完成状态 */
export function toggleComplete(
  root: MindMapNode,
  nodeId: NodeId
): MindMapNode {
  const node = findNodeWithParent(root, nodeId)?.node;
  if (!node) return root;
  
  return updateNode(root, nodeId, { completed: !node.completed });
}

/** 展开到指定节点（展开所有祖先） */
export function expandToNode(
  root: MindMapNode,
  nodeId: NodeId
): MindMapNode {
  const info = findNodeWithParent(root, nodeId);
  if (!info) return root;
  
  let result = root;
  
  // 展开路径上的所有节点（除了目标节点本身）
  for (let i = 0; i < info.path.length - 1; i++) {
    result = updateNode(result, info.path[i], { collapsed: false });
  }
  
  return result;
}

function mapChildrenPreservingSharing(
  children: MindMapNode[],
  mapper: (child: MindMapNode) => MindMapNode,
): MindMapNode[] {
  let nextChildren: MindMapNode[] | null = null;
  for (let i = 0; i < children.length; i++) {
    const prevChild = children[i];
    const nextChild = mapper(prevChild);
    if (nextChild !== prevChild) {
      if (!nextChildren) {
        nextChildren = children.slice(0, i);
      }
    }
    if (nextChildren) {
      nextChildren.push(nextChild);
    }
  }
  return nextChildren ?? children;
}

/** 折叠所有节点（保留叶子与未变更节点的结构共享，不向叶子写入 collapsed:false） */
export function collapseAll(root: MindMapNode): MindMapNode {
  const nextChildren = mapChildrenPreservingSharing(root.children, collapseAllRecursive);
  const rootNeedsExpand = root.collapsed === true;
  if (!rootNeedsExpand && nextChildren === root.children) {
    return root;
  }
  return {
    ...root,
    ...(rootNeedsExpand ? { collapsed: false } : {}),
    children: nextChildren,
  };
}

function collapseAllRecursive(node: MindMapNode): MindMapNode {
  if (node.children.length === 0) {
    if (node.collapsed === true) {
      return { ...node, collapsed: false };
    }
    return node;
  }
  const nextChildren = mapChildrenPreservingSharing(node.children, collapseAllRecursive);
  const needsCollapse = node.collapsed !== true;
  if (!needsCollapse && nextChildren === node.children) {
    return node;
  }
  return {
    ...node,
    collapsed: true,
    children: nextChildren,
  };
}

/** 展开所有节点（仅修改确为折叠的节点，不向未折叠节点或叶子写入 collapsed:false） */
export function expandAll(root: MindMapNode): MindMapNode {
  return expandAllRecursive(root);
}

function expandAllRecursive(node: MindMapNode): MindMapNode {
  const nextChildren =
    node.children.length > 0
      ? mapChildrenPreservingSharing(node.children, expandAllRecursive)
      : node.children;
  const needsExpand = node.collapsed === true;
  if (!needsExpand && nextChildren === node.children) {
    return node;
  }
  return {
    ...node,
    ...(needsExpand ? { collapsed: false } : {}),
    children: nextChildren,
  };
}

/** 展开到指定深度（更深节点折叠，保留未变更节点与叶子的对象身份） */
export function expandToDepth(root: MindMapNode, depth: number): MindMapNode {
  const targetDepth = Math.max(0, Math.floor(depth));
  function expand(node: MindMapNode, currentDepth: number): MindMapNode {
    const hasChildren = node.children.length > 0;
    const shouldCollapse = currentDepth >= targetDepth && hasChildren;
    const nextChildren = hasChildren
      ? mapChildrenPreservingSharing(node.children, (child) => expand(child, currentDepth + 1))
      : node.children;
    const needsCollapseChange = shouldCollapse
      ? node.collapsed !== true
      : node.collapsed === true;
    if (!needsCollapseChange && nextChildren === node.children) {
      return node;
    }
    return {
      ...node,
      collapsed: shouldCollapse,
      children: nextChildren,
    };
  }

  return expand(root, 0);
}

/**
 * 折叠到指定深度（与 expandToDepth 同语义）。
 * maxDepth=1：根展开，直接子可见，更深全折叠。
 */
export function collapseToDepth(root: MindMapNode, maxDepth: number): MindMapNode {
  return expandToDepth(root, maxDepth);
}
